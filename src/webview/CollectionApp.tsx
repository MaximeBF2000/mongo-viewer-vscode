import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { client, getState, onEvent, patchState, RpcFailure } from './rpc';
import { Button, Dialog, formatCompact, formatNumber, Icon, IconButton, MenuHost, newRequestId, openMenu, type MenuItem } from './ui';
import { CodeInput, type FieldSuggestion } from './CodeInput';
import { columnsOf, DocsView, EditContext, pathKey, ViewSwitch, type DocActions, type EditApi, type StagedField, type ViewMode } from './DocViews';
import { AggregationTab, ExplainPanel, IndexesTab, SchemaTab, StatsTab } from './Tabs';
import { collectPaths, scalarToShell, wireToShell, type Wire, type WireDoc } from '../shared/wire';
import { parseDocumentText, parseShell, validateDocumentText } from '../shared/shell';
import { classifyFilter, foldText, parseSearchTerms } from '../shared/textSearch';
import type {
  AiResult, CollectionApi, CollectionEvent, CollectionInit, CollectionTab, CountResult, ExplainSummary, FindResult, QueryInput, RpcError, SavedQuery,
} from '../shared/protocol';

export const api = client<CollectionApi>();

interface Persisted {
  ref: { connectionId: string; database: string; collection: string; type: string };
  query: QueryInput;
  view: ViewMode;
  hidden: string[];
  tab: CollectionTab;
  optionsOpen: boolean;
}

const EMPTY: QueryInput = { filter: '', sort: '', project: '', limit: '' };

/** Reads a sort spec's fields for the table header. Blank or invalid text gives none. */
function sortMap(text: string): Record<string, number> {
  try {
    const node = parseDocumentText(text);
    const out: Record<string, number> = {};
    node?.entries.forEach((e) => { if (e.value.k === 'number') out[e.key] = e.value.v; });
    return out;
  } catch {
    return {};
  }
}

const sortText = (m: Record<string, number>) => {
  const parts = Object.entries(m).map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${v}`);
  return parts.length ? `{ ${parts.join(', ')} }` : '';
};

/** Lets people paste a bare id into the filter box to search by _id. */
function normalizeFilter(text: string): string {
  const m = text.trim().match(/^["']?([0-9a-fA-F]{24})["']?$/);
  return m ? `{ _id: ObjectId("${m[1]}") }` : text;
}

function localError(text: string, field: string): string | null {
  const err = validateDocumentText(text);
  if (!err) return null;
  const where = text.includes('\n') ? ` (line ${err.line})` : '';
  return `${field}: ${err.message}${where}`;
}

/** Marks every match of the search terms in the results, using the CSS Highlight API. */
function useSearchHighlight(terms: string[] | undefined, container: { current: HTMLElement | null }): void {
  useEffect(() => {
    const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const HighlightClass = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!highlights || !HighlightClass) return;
    const el = container.current;
    if (!terms?.length || !el) {
      highlights.delete('mv-search');
      return;
    }
    const paint = () => {
      const ranges: Range[] = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node && ranges.length < 5000; node = walker.nextNode()) {
        const raw = node.nodeValue ?? '';
        if (!raw.trim() || (node.parentElement?.closest('.row-actions, .inline-editor, thead'))) continue;
        // Fold one character at a time, so positions still line up with the original text.
        const map: number[] = [];
        let folded = '';
        for (let i = 0; i < raw.length; i++) {
          const f = foldText(raw[i]);
          for (let j = 0; j < f.length; j++) map.push(i);
          folded += f;
        }
        map.push(raw.length);
        for (const term of terms) {
          for (let at = folded.indexOf(term); at >= 0; at = folded.indexOf(term, at + term.length)) {
            const range = new Range();
            range.setStart(node, map[at]);
            range.setEnd(node, map[at + term.length - 1] + 1);
            ranges.push(range);
          }
        }
      }
      highlights.set('mv-search', new HighlightClass(...ranges));
    };
    paint();
    // Expanding a field or switching views adds new text.
    let pending = 0;
    const observer = new MutationObserver(() => {
      window.clearTimeout(pending);
      pending = window.setTimeout(paint, 60);
    });
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      window.clearTimeout(pending);
      highlights.delete('mv-search');
    };
  }, [terms?.join('\0')]);
}

const ENV_LABEL: Record<string, string> = { production: 'PRODUCTION', staging: 'Staging', development: 'Dev', local: 'Local' };

export function CollectionApp() {
  const [init, setInit] = useState<CollectionInit | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  useEffect(() => {
    api('init').then(setInit).catch((e: Error) => setInitError(e.message));
  }, []);
  if (initError) return <div class="center-message"><Icon name="error" /> {initError}</div>;
  if (!init) return <div class="center-message"><Icon name="loading" spin /> Loading…</div>;
  return (
    <>
      <Viewer init={init} />
      <MenuHost />
    </>
  );
}

function Viewer({ init }: { init: CollectionInit }) {
  const saved = useMemo(() => getState<Persisted>(), []);
  const [tab, setTab] = useState<CollectionTab>(init.restored ? saved.tab ?? 'documents' : init.tab);
  const [query, setQuery] = useState<QueryInput>(saved.query ?? EMPTY);
  const [optionsOpen, setOptionsOpen] = useState(saved.optionsOpen ?? !!(saved.query?.sort || saved.query?.project || saved.query?.limit));
  const [view, setView] = useState<ViewMode>(saved.view ?? init.defaultView);
  const [hidden, setHidden] = useState<Set<string>>(new Set(saved.hidden ?? []));
  const [pageSize, setPageSize] = useState(init.pageSize);
  const [result, setResult] = useState<FindResult | null>(null);
  const [applied, setApplied] = useState<QueryInput | null>(null);
  const [count, setCount] = useState<CountResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<RpcError | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState(-1);
  const [fields, setFields] = useState<FieldSuggestion[]>([]);
  const [explain, setExplain] = useState<ExplainSummary | null>(null);
  const [explaining, setExplaining] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [staged, setStaged] = useState<Record<string, Record<string, StagedField>>>({});
  const [editing, setEditing] = useState<{ docId: string; path: string[]; initial: string; original?: string; wasString: boolean } | null>(null);
  const [savingDocs, setSavingDocs] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ scanned: number; matched: number; total: number | null } | null>(null);
  const resultsRef = useRef<HTMLElement>(null);

  const running = useRef<string | null>(null);
  const fieldsRequested = useRef(false);
  const lastAnchor = useRef<number | null>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    patchState({
      ref: { connectionId: init.connectionId, database: init.database, collection: init.collection, type: init.collectionType },
      query, view, hidden: [...hidden], tab, optionsOpen,
    });
  }, [query, view, hidden, tab, optionsOpen]);

  const showToast = useCallback((text: string) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2500);
  }, []);

  const filterKind = classifyFilter(query.filter);
  const isTextSearch = filterKind === 'text';
  const filterError = filterKind === 'query' ? localError(query.filter, 'Filter') : null;
  const sortError = localError(query.sort, 'Sort');
  const projectError = localError(query.project, 'Project');
  const limitError = query.limit.trim() && !/^\d+$/.test(query.limit.trim()) ? 'Limit: must be a whole number.' : null;
  const inputError = filterError ?? sortError ?? projectError ?? limitError;

  const run = useCallback(async (q: QueryInput, page: number, size: number, opts: { record?: boolean; keepCount?: boolean; fresh?: boolean } = {}) => {
    const requestId = newRequestId();
    if (running.current) void api('cancel', { requestId: running.current });
    running.current = requestId;
    setLoading(true);
    setSlow(false);
    setError(null);
    setExplain(null);
    setProgress(null);
    pageRef.current = { page, size };
    const slowTimer = window.setTimeout(() => setSlow(true), 400);
    const normalized = { ...q, filter: normalizeFilter(q.filter) };
    try {
      const res = await api('find', { ...normalized, requestId, page, pageSize: size, fresh: opts.fresh });
      if (running.current !== requestId) return;
      setResult(res);
      setApplied(normalized);
      setCursor(-1);
      setSelected(new Set());
      if (normalized.filter !== q.filter) setQuery(normalized);
      if (opts.record && (q.filter || q.sort || q.project || q.limit)) void api('recordHistory', normalized);
      if (res.search) {
        // A search knows its total only once it has scanned everything.
        setCount(res.search.done ? { count: res.search.matched, exact: !res.search.near } : null);
      } else if (!opts.keepCount || classifyFilter(q.filter) === 'text') {
        setCount(null);
        api('count', { filter: normalized.filter })
          .then((c) => { if (running.current === requestId || !running.current) setCount(c); })
          .catch(() => setCount({ count: null, exact: false }));
      }
      const paths = new Set<string>();
      res.docs.slice(0, 20).forEach((d) => collectPaths(d.value, '', paths));
      setFields((prev) => {
        const known = new Set(prev.map((f) => f.path));
        const added = [...paths].filter((p) => !known.has(p)).map((path) => ({ path }));
        return added.length ? [...prev, ...added] : prev;
      });
    } catch (e) {
      if (running.current !== requestId) return;
      const err = e as RpcFailure;
      if (!err.cancelled) setError(err);
      else setError({ message: 'Query cancelled.' });
    } finally {
      window.clearTimeout(slowTimer);
      if (running.current === requestId) {
        running.current = null;
        setLoading(false);
        setSlow(false);
      }
    }
  }, []);

  const execute = useCallback(() => {
    setQuery((q) => {
      void run(q, 0, pageSize, { record: true, fresh: true });
      return q;
    });
  }, [run, pageSize]);

  const refresh = useCallback(() => {
    if (applied) void run(applied, result?.page ?? 0, pageSize, { fresh: true });
    else void run(query, 0, pageSize, { fresh: true });
  }, [applied, result, pageSize, query, run]);

  const firstRun = useRef(false);
  useEffect(() => {
    if (firstRun.current || tab !== 'documents') return;
    firstRun.current = true;
    // A restored panel with a custom query waits for the user. Nothing runs by itself.
    if (init.restored && (query.filter || query.sort || query.project || query.limit)) return;
    void run(query, 0, pageSize);
  }, [tab]);

  const pageRef = useRef({ page: 0, size: pageSize });
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => onEvent<CollectionEvent>((event) => {
    if (event.name === 'refresh') refreshRef.current();
    else if (event.name === 'setTab') setTab(event.tab);
    else if (event.name === 'searchProgress' && event.requestId === running.current) {
      setProgress({ scanned: event.scanned, matched: event.matched, total: event.total });
      // Show matches as they're found, instead of waiting for the whole page.
      if (event.docs.length) {
        setResult((prev) => {
          const base = prev?.search?.scanned === -1 ? prev.docs : [];
          return {
            docs: [...base, ...event.docs],
            hasMore: false,
            ms: 0,
            page: pageRef.current.page,
            pageSize: pageRef.current.size,
            search: { terms: [], scanned: -1, matched: event.matched, done: false, timedOut: false, near: false },
          };
        });
      }
    }
  }), []);

  const needFields = useCallback(() => {
    if (fieldsRequested.current) return;
    fieldsRequested.current = true;
    api('suggestFields').then((list) => {
      setFields((prev) => {
        const typed = new Map(list.map((f) => [f.path, f.type]));
        const merged: FieldSuggestion[] = list.map((f) => ({ path: f.path, type: f.type }));
        prev.forEach((p) => { if (!typed.has(p.path)) merged.push(p); });
        return merged;
      });
    }).catch(() => undefined);
  }, []);

  const update = (patch: Partial<QueryInput>) => setQuery((q) => ({ ...q, ...patch }));
  const docs = result?.docs ?? [];

  const onSort = (field: string, additive: boolean) => {
    const current = sortMap(query.sort);
    const dir = current[field];
    const next: Record<string, number> = additive ? { ...current } : {};
    if (dir === undefined) next[field] = 1;
    else if (dir > 0) next[field] = -1;
    else delete next[field];
    const q = { ...query, sort: sortText(next) };
    setQuery(q);
    if (q.sort) setOptionsOpen(true);
    void run(q, 0, pageSize, { keepCount: true, fresh: true });
  };

  const toggleSelect = (id: string, range: boolean) => {
    const idx = docs.findIndex((d) => d.id === id);
    setSelected((prev) => {
      const next = new Set(prev);
      if (range && lastAnchor.current !== null) {
        const [a, b] = [Math.min(lastAnchor.current, idx), Math.max(lastAnchor.current, idx)];
        for (let i = a; i <= b; i++) { const d = docs[i].id; if (d) next.add(d); }
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    lastAnchor.current = idx;
  };

  const filterByValue = (path: string[], value: Wire) => {
    const key = path.filter((p) => !/^\d+$/.test(p)).join('.');
    const lit = scalarToShell(value) ?? '';
    const keyText = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
    let filter = `{ ${keyText}: ${lit} }`;
    const current = query.filter.trim();
    if (current && !validateDocumentText(current)) {
      const inner = current.replace(/^\{\s*/, '').replace(/\s*\}$/, '');
      if (inner) filter = `{ ${inner}, ${keyText}: ${lit} }`;
    }
    const q = { ...query, filter };
    setQuery(q);
    void run(q, 0, pageSize, { record: true });
  };

  const reportError = (e: unknown) => {
    const err = e as RpcFailure;
    if (err.cancelled || err.message === 'Cancelled') return;
    setError(err);
  };

  const actions: DocActions = {
    onCopy: (text, label) => { void api('copyText', { text, label }); showToast(`Copied ${label ?? ''}`.trim()); },
    onOpen: init.collectionType === 'view' && !init.canWrite
      ? (doc) => { if (doc.id) void api('openDocument', { id: doc.id }).catch(reportError); }
      : (doc) => {
        if (doc.id) void api('openDocument', { id: doc.id }).catch(reportError);
        else showToast('This result has no _id, so it cannot be opened. Remove the _id: 0 projection.');
      },
    onFilterBy: filterByValue,
    ...(init.canWrite ? {
      onDuplicate: (doc: WireDoc) => { if (doc.id) void api('duplicateDocument', { id: doc.id }).catch(reportError); },
      onDelete: (doc: WireDoc) => {
        if (doc.id) void api('deleteDocuments', { ids: [doc.id] }).then((n) => { if (n) showToast('Document deleted'); }).catch(reportError);
      },
      onAddField: (doc: WireDoc, parent: string[]) => {
        if (doc.id) setDialog({ kind: 'addField', doc, parent, name: '', text: '' });
      },
      onRemoveField: (doc: WireDoc, path: string[]) => {
        if (doc.id) void api('removeField', { id: doc.id, path }).then((ok) => { if (ok) showToast('Field removed'); }).catch(reportError);
      },
    } : {}),
  };

  const removeStaged = (docId: string, key: string) => setStaged((prev) => {
    const fields = { ...prev[docId] };
    delete fields[key];
    const next = { ...prev };
    if (Object.keys(fields).length) next[docId] = fields;
    else delete next[docId];
    return next;
  });

  const editApi: EditApi | null = init.canWrite ? {
    start: (doc, path, value) => {
      if (!doc.id) return;
      if (path[0] === '_id') {
        showToast('The _id of a document cannot be changed.');
        return;
      }
      const bad = path.find((seg) => seg.includes('.') || seg.startsWith('$'));
      if (bad) {
        showToast(`"${bad}" can't be edited in place. Use the edit button to open the document.`);
        return;
      }
      const existing = staged[doc.id]?.[pathKey(path)];
      const original = value ? wireToShell(value, true) : undefined;
      setEditing({
        docId: doc.id,
        path,
        initial: existing?.text ?? original ?? '',
        original: existing ? existing.original : original,
        wasString: !value || value.t === 'str',
      });
    },
    editingInitial: (docId, path) => (editing && editing.docId === docId && pathKey(editing.path) === pathKey(path) ? editing.initial : undefined),
    commit: (rawText) => {
      if (!editing) return null;
      const key = pathKey(editing.path);
      let text = rawText.trim();
      if (!text) {
        if (editing.original === undefined) {
          removeStaged(editing.docId, key);
          setEditing(null);
          return null;
        }
        if (text === editing.initial.trim()) {
          setEditing(null);
          return null;
        }
        return 'Enter a value. For an empty string, type "".';
      }
      if (text === editing.initial.trim() && !staged[editing.docId]?.[key]) {
        setEditing(null);
        return null;
      }
      try {
        parseShell(text);
      } catch (err) {
        // In a text field, plain words clearly mean a string, so the quotes are optional.
        if (!editing.wasString) return (err as Error).message;
        text = JSON.stringify(rawText.trim());
      }
      if (text === editing.original) removeStaged(editing.docId, key);
      else {
        setStaged((prev) => ({
          ...prev,
          [editing.docId]: { ...prev[editing.docId], [key]: { path: editing.path, text, original: editing.original } },
        }));
      }
      setEditing(null);
      return null;
    },
    cancelEdit: () => setEditing(null),
    staged: (docId, path) => staged[docId]?.[pathKey(path)],
    dirtyCount: (docId) => Object.keys(staged[docId] ?? {}).length,
    saving: (docId) => savingDocs.has(docId),
    discard: (docId) => {
      setStaged((prev) => {
        const next = { ...prev };
        delete next[docId];
        return next;
      });
      if (editing?.docId === docId) setEditing(null);
    },
    update: (docId) => void saveDoc(docId),
  } : null;

  const saveDoc = async (docId: string): Promise<boolean> => {
    const fields = Object.values(staged[docId] ?? {});
    if (!fields.length || savingDocs.has(docId)) return false;
    setSavingDocs((s) => new Set(s).add(docId));
    setError(null);
    try {
      const ok = await api('updateFields', { id: docId, sets: fields.map((f) => ({ path: f.path, value: f.text, expected: f.original })) });
      if (!ok) return false;
      setStaged((prev) => {
        const next = { ...prev };
        delete next[docId];
        return next;
      });
      showToast('Document updated');
      return true;
    } catch (e) {
      reportError(e);
      return false;
    } finally {
      setSavingDocs((s) => {
        const n = new Set(s);
        n.delete(docId);
        return n;
      });
    }
  };

  const stagedDocIds = Object.keys(staged);
  const stagedFieldCount = stagedDocIds.reduce((n, id) => n + Object.keys(staged[id]).length, 0);

  useSearchHighlight(result?.search && !result.search.near && result.search.terms.length ? result.search.terms : applied && classifyFilter(applied.filter) === 'text' ? parseSearchTerms(applied.filter) : undefined, resultsRef);

  // Keyboard shortcuts when focus isn't in a text field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (tab !== 'documents' || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || dialog || target.closest('.menu')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const canNext = result?.hasMore;
      const page = result?.page ?? 0;
      switch (e.key) {
        case '/': e.preventDefault(); filterRef.current?.querySelector('textarea')?.focus(); break;
        case 'r': refresh(); break;
        case '1': setView('table'); break;
        case '2': setView('json'); break;
        case '3': setView('tree'); break;
        case 'n': case ']': if (canNext && applied) void run(applied, page + 1, pageSize, { keepCount: true }); break;
        case 'p': case '[': if (page > 0 && applied) void run(applied, page - 1, pageSize, { keepCount: true }); break;
        case 'ArrowDown': case 'j': e.preventDefault(); setCursor((c) => Math.min(c + 1, docs.length - 1)); break;
        case 'ArrowUp': case 'k': e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); break;
        case 'Enter': if (docs[cursor]) actions.onOpen?.(docs[cursor]); break;
        case ' ': if (docs[cursor]?.id && init.canWrite) { e.preventDefault(); toggleSelect(docs[cursor].id!, false); } break;
        case 'Delete': case 'Backspace':
          if (docs[cursor] && actions.onDelete) actions.onDelete(docs[cursor]);
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    document.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const doExplain = async () => {
    if (inputError) return;
    setExplaining(true);
    setError(null);
    try {
      setExplain(await api('explain', { ...query, filter: normalizeFilter(query.filter), requestId: newRequestId() }));
    } catch (e) {
      reportError(e);
    } finally {
      setExplaining(false);
    }
  };

  const applyQuery = (q: QueryInput) => {
    const next = { filter: q.filter, sort: q.sort, project: q.project, limit: q.limit };
    setQuery(next);
    if (next.sort || next.project || next.limit) setOptionsOpen(true);
    void run(next, 0, pageSize, { record: true });
  };

  const openHistory = async (e: MouseEvent) => {
    const anchor = { currentTarget: e.currentTarget, clientX: e.clientX, clientY: e.clientY, type: 'click', preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent;
    const { history, saved: savedList } = await api('history');
    const label = (s: SavedQuery) => [s.filter || '{}', s.sort && `sort ${s.sort}`, s.project && `project ${s.project}`, s.limit && `limit ${s.limit}`].filter(Boolean).join('  ·  ');
    const items: MenuItem[] = [];
    if (savedList.length) {
      items.push({ label: 'Saved', disabled: true, icon: 'star-full' });
      savedList.forEach((s) => items.push({ label: s.name, hint: label(s).slice(0, 40), onSelect: () => applyQuery(s) }));
      items.push({ separator: true }, ...savedList.map((s): MenuItem => ({ label: `Delete "${s.name}"`, icon: 'trash', onSelect: () => void api('deleteSaved', { id: s.id }) })), { separator: true });
    }
    items.push({ label: 'Recent', disabled: true, icon: 'history' });
    if (!history.length) items.push({ label: 'No queries yet', disabled: true });
    history.slice(0, 15).forEach((s) => items.push({ label: label(s).slice(0, 90), onSelect: () => applyQuery(s) }));
    openMenu(anchor, items);
  };

  const allColumns = useMemo(() => columnsOf(docs), [docs]);
  const columnMenu = (e: MouseEvent) => {
    const items: MenuItem[] = allColumns.map((c) => ({
      label: c,
      icon: hidden.has(c) ? undefined : 'check',
      onSelect: () => setHidden((h) => {
        const n = new Set(h);
        if (n.has(c)) n.delete(c);
        else n.add(c);
        return n;
      }),
    }));
    if (hidden.size) items.push({ separator: true }, { label: 'Show All Columns', onSelect: () => setHidden(new Set()) });
    openMenu(e, items);
  };

  const currentQuery = applied ?? query;
  const exportMenu = (e: MouseEvent) => {
    const page = result?.page ?? 0;
    const scoped = (scopeLabel: string, scope: Parameters<typeof api<'exportDocs'>>[1]['scope']): MenuItem[] => [
      { label: `${scopeLabel} as JSON`, icon: 'json', onSelect: () => void api('exportDocs', { scope, format: 'json' }).catch(reportError) },
      { label: `${scopeLabel} as CSV`, icon: 'table', onSelect: () => void api('exportDocs', { scope, format: 'csv' }).catch(reportError) },
    ];
    openMenu(e, [
      ...(selected.size ? [...scoped(`Export ${selected.size} Selected`, { kind: 'selected', ids: [...selected] }), { separator: true }] : []),
      ...scoped('Export This Page', { kind: 'page', query: currentQuery, page, pageSize }),
      { separator: true },
      ...scoped('Export All Results', { kind: 'query', query: currentQuery }),
      { separator: true },
      { label: 'Copy This Page as JSON', icon: 'copy', onSelect: () => actions.onCopy(`[\n${docs.map((d) => wireToShell(d.value)).join(',\n')}\n]`, `${docs.length} documents`) },
    ]);
  };

  const page = result?.page ?? 0;
  const rangeStart = docs.length ? page * pageSize + 1 : 0;
  const rangeEnd = page * pageSize + docs.length;
  const envLabel = ENV_LABEL[init.environment];
  const isProd = init.environment === 'production';

  return (
    <div class={`app${isProd ? ' env-production' : ''}`}>
      <header class="topbar">
        <div class="crumbs" title={init.hostLabel}>
          {envLabel && <span class={`env-badge env-${init.environment}`}>{envLabel}</span>}
          <span class="crumb">{init.connectionName}</span>
          <Icon name="chevron-right" />
          <span class="crumb">{init.database}</span>
          <Icon name="chevron-right" />
          <span class="crumb current">{init.collection}</span>
          {init.collectionType !== 'collection' && <span class="tag">{init.collectionType}</span>}
          {init.readOnly && <span class="tag" title="Writes are blocked on this connection"><Icon name="lock" /> read-only</span>}
        </div>
        <nav class="tabs" role="tablist">
          {([['documents', 'Documents'], ['aggregation', 'Aggregation'], ['schema', 'Schema'], ['indexes', 'Indexes'], ['stats', 'Stats']] as [CollectionTab, string][]).map(([t, label]) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} class={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{label}</button>
          ))}
        </nav>
        <div class="topbar-tools">
          <IconButton icon="terminal" title="Open mongosh" onClick={() => void api('openShell').catch(reportError)} />
        </div>
      </header>

      <div class={tab === 'documents' ? 'tab-body' : 'tab-body hidden'}>
        <section class="querybar" aria-label="Query">
          {aiOpen && init.aiEnabled && (
            <AiBar
              model={init.aiModel}
              onClose={() => setAiOpen(false)}
              onResult={(r) => {
                const q = { filter: r.filter, sort: r.sort, project: r.project, limit: r.limit };
                setQuery(q);
                if (q.sort || q.project || q.limit) setOptionsOpen(true);
                if (r.autoRun) void run(q, 0, pageSize, { record: true });
                else filterRef.current?.querySelector('textarea')?.focus();
              }}
            />
          )}
          <div class="query-row">
            {init.aiEnabled && <IconButton icon="sparkle" title="Describe what you're looking for in plain language" active={aiOpen} onClick={() => setAiOpen(!aiOpen)} />}
            {isTextSearch
              ? <span class="field-label search-mode" title="Searching for this text in every field. Start with { to write a MongoDB query."><Icon name="search" /> Search</span>
              : <span class="field-label">Filter</span>}
            <div class="grow" ref={filterRef}>
              <CodeInput
                label="Filter"
                value={query.filter}
                onChange={(filter) => update({ filter })}
                onSubmit={execute}
                placeholder='Search any text, or write a query: { status: "active", age: { $gte: 18 } }'
                plainText={isTextSearch}
                mode="filter"
                fields={fields}
                onNeedFields={needFields}
                invalid={!!filterError}
              />
            </div>
            {loading && slow
              ? <Button onClick={() => { if (running.current) void api('cancel', { requestId: running.current }); }} title="Cancel this query"><Icon name="debug-stop" /> Cancel</Button>
              : <Button primary onClick={execute} disabled={!!inputError} title="Run query (Enter)"><Icon name="play" /> Run</Button>}
            <IconButton icon="clear-all" title="Clear the filter, sort, project and limit" aria-label="Reset query" onClick={() => applyQuery(EMPTY)} disabled={!query.filter && !query.sort && !query.project && !query.limit} />
            <IconButton icon="history" title="Recent and saved queries" aria-label="Recent and saved queries" onClick={openHistory} />
            <IconButton icon="star-empty" title="Save this query with a name" aria-label="Save this query" onClick={() => void api('saveQuery', query).then((s) => { if (s) showToast(`Saved "${s.name}"`); })} disabled={!query.filter && !query.sort && !query.project} />
            <IconButton icon={optionsOpen ? 'chevron-up' : 'settings'} title="Sort, project and limit" active={optionsOpen || !!(query.sort || query.project || query.limit)} onClick={() => setOptionsOpen(!optionsOpen)} />
          </div>
          {optionsOpen && (
            <div class="query-row options">
              <span class="field-label">Sort</span>
              <div class="grow"><CodeInput label="Sort" value={query.sort} onChange={(sort) => update({ sort })} onSubmit={execute} placeholder="{ createdAt: -1 }" mode="sort" fields={fields} onNeedFields={needFields} invalid={!!sortError} /></div>
              <span class="field-label">Project</span>
              <div class="grow"><CodeInput label="Project" value={query.project} onChange={(project) => update({ project })} onSubmit={execute} placeholder="{ name: 1, email: 1, _id: 0 }" mode="project" fields={fields} onNeedFields={needFields} invalid={!!projectError} /></div>
              <span class="field-label">Limit</span>
              <input
                class={`input limit${limitError ? ' invalid' : ''}`}
                aria-label="Limit"
                inputMode="numeric"
                placeholder="None"
                value={query.limit}
                onInput={(e) => update({ limit: e.currentTarget.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') execute(); }}
              />
            </div>
          )}
          {inputError && <div class="query-error" role="alert"><Icon name="error" /> {inputError}</div>}
        </section>

        <div class="toolbar">
          <ViewSwitch view={view} onChange={setView} />
          {view === 'table' && <IconButton icon="eye" title="Choose which columns to show" aria-label="Choose columns" onClick={columnMenu} disabled={!allColumns.length} />}
          <span class="toolbar-sep" />
          {init.canWrite && <IconButton icon="add" label="Insert" title="Insert a document" onClick={() => void api('insertDocument').catch(reportError)} />}
          {init.canWrite && <IconButton icon="cloud-upload" title="Import documents from a JSON file" aria-label="Import documents from a JSON file" onClick={() => void api('importDocs').catch(reportError)} />}
          <IconButton icon="cloud-download" title="Export or copy results as JSON or CSV" aria-label="Export or copy results" onClick={exportMenu} />
          <IconButton icon="dashboard" title={isTextSearch ? 'Explain this query (not available for text searches, which scan the collection)' : 'Explain this query: show the plan, indexes used and how to speed it up'} aria-label="Explain this query" onClick={() => void doExplain()} disabled={explaining || !!inputError || isTextSearch} />
          <IconButton icon="notebook" title={isTextSearch ? 'Open this query in a playground (not available for text searches)' : 'Open this query in a playground'} aria-label="Open this query in a playground" onClick={() => void api('toPlayground', currentQuery).catch(reportError)} disabled={classifyFilter(currentQuery.filter) === 'text'} />
          {selected.size > 0 && (
            <div class="selection" role="status">
              <span>{selected.size} selected</span>
              <IconButton icon="edit" title="Update selected documents" onClick={() => void api('promptBulkUpdate', { scope: { ids: [...selected] }, count: selected.size }).then((n) => { if (n) showToast(`Updated ${n} documents`); }).catch(reportError)} />
              <IconButton icon="trash" title="Delete selected documents" danger onClick={() => void api('deleteDocuments', { ids: [...selected] }).then((n) => { if (n) showToast(`Deleted ${n} documents`); }).catch(reportError)} />
              <IconButton icon="close" title="Clear selection" onClick={() => setSelected(new Set())} />
            </div>
          )}
          {stagedFieldCount > 0 && (
            <div class="pending-edits" role="status">
              <span>{stagedFieldCount} unsaved edit{stagedFieldCount === 1 ? '' : 's'}{stagedDocIds.length > 1 ? ` in ${stagedDocIds.length} documents` : ''}</span>
              <Button small primary title="Save all edited fields to the database" onClick={() => { for (const id of stagedDocIds) void saveDoc(id); }}>Update All</Button>
              <Button small title="Discard all edits" onClick={() => { setStaged({}); setEditing(null); }}>Discard</Button>
            </div>
          )}
          <div class="grow" />
          <span class="exec-stats" role="status">
            {result && !loading && `${formatNumber(docs.length)} doc${docs.length === 1 ? '' : 's'} · ${result.ms} ms${result.search ? ` · searched ${formatNumber(result.search.scanned)}` : ''}`}
          </span>
          <IconButton icon="refresh" title="Refresh results (r)" onClick={refresh} />
          <label class="page-size">
            <span class="sr-only">Page size</span>
            <select
              class="select"
              value={pageSize}
              onChange={(e) => {
                const size = Number(e.currentTarget.value);
                setPageSize(size);
                void api('setPageSize', { pageSize: size });
                void run(applied ?? query, 0, size, { keepCount: true });
              }}
            >
              {[20, 50, 100].map((n) => <option key={n} value={n}>{n} / page</option>)}
            </select>
          </label>
          <span class="page-range" title={count && !count.exact ? 'Estimated total from collection metadata' : undefined}>
            {rangeStart}–{rangeEnd}
            {count?.count !== null && count?.count !== undefined && <> of {count.exact ? '' : '~'}{formatCompact(count.count)}</>}
            {count?.timedOut && ' of many'}
            {result?.search && !result.search.done && result.search.scanned !== -1 && <> of {formatNumber(result.search.matched)}+</>}
          </span>
          <IconButton icon="chevron-left" title="Previous page (p)" disabled={page === 0 || loading} onClick={() => applied && void run(applied, page - 1, pageSize, { keepCount: true })} />
          <IconButton icon="chevron-right" title="Next page (n)" disabled={!result?.hasMore || loading} onClick={() => applied && void run(applied, page + 1, pageSize, { keepCount: true })} />
        </div>

        {loading && <div class="progress" role="progressbar" aria-label="Running query" />}
        {error && (
          <div class="banner error" role="alert">
            <Icon name="error" />
            <span class="grow">{error.field ? `${error.field[0].toUpperCase()}${error.field.slice(1)}: ` : ''}{error.message}</span>
            <IconButton icon="close" title="Dismiss" onClick={() => setError(null)} />
          </div>
        )}
        {loading && progress && (
          <div class="search-status" role="status">
            <Icon name="search" />
            Searching: {formatNumber(progress.scanned)}{progress.total ? ` of ~${formatCompact(progress.total)}` : ''} documents, {formatNumber(progress.matched)} match{progress.matched === 1 ? '' : 'es'} so far
          </div>
        )}
        {!loading && result?.search?.near && (
          <div class="search-status warn" role="status"><Icon name="info" /> No exact matches. Showing close matches instead.</div>
        )}
        {!loading && result?.search?.timedOut && (
          <div class="search-status warn" role="status"><Icon name="warning" /> The search stopped at its time limit after {formatNumber(result.search.scanned)} documents, so there may be more. Press Next to continue, or raise "mongoViewer.textSearchTimeoutMs".</div>
        )}
        {explain && <ExplainPanel explain={explain} canCreate={init.canWrite} onClose={() => setExplain(null)} onCopy={actions.onCopy} onChanged={() => void doExplain()} />}

        <main class="results" ref={resultsRef}>
          {docs.length > 0 ? (
            <EditContext.Provider value={editApi}>
            <DocsView
              view={view}
              docs={docs}
              actions={actions}
              hiddenColumns={hidden}
              sort={sortMap(query.sort)}
              onSort={onSort}
              selected={init.canWrite || selected.size ? selected : undefined}
              onToggleSelect={init.canWrite ? toggleSelect : undefined}
              onToggleAll={() => setSelected((s) => (docs.every((d) => d.id && s.has(d.id)) ? new Set() : new Set(docs.map((d) => d.id).filter((x): x is string => !!x))))}
              cursor={cursor}
              onCursor={setCursor}
            />
            </EditContext.Provider>
          ) : !loading && result ? (
            <div class="center-message">
              <Icon name="search" />
              <div>{result.search ? `No documents contain "${applied?.filter}".` : applied && (applied.filter || applied.limit) ? 'No documents match this query.' : 'This collection is empty.'}</div>
              {init.canWrite && !(applied?.filter) && <Button onClick={() => void api('insertDocument').catch(reportError)}>Insert a document</Button>}
            </div>
          ) : !loading && !result && !error ? (
            <div class="center-message"><div>Press Run to execute this query.</div></div>
          ) : null}
        </main>
      </div>

      {tab === 'aggregation' && <AggregationTab init={init} fields={fields} needFields={needFields} onCopy={actions.onCopy} />}
      {tab === 'schema' && <SchemaTab onFilter={(path) => { update({ filter: `{ ${/^[A-Za-z_$][\w$]*$/.test(path) ? path : JSON.stringify(path)}: { $exists: true } }` }); setTab('documents'); }} />}
      {tab === 'indexes' && <IndexesTab init={init} fields={fields} needFields={needFields} onCopy={actions.onCopy} />}
      {tab === 'stats' && <StatsTab />}

      {dialog && (
        <FieldDialog
          state={dialog}
          fields={fields}
          onClose={() => setDialog(null)}
          onSaved={(msg) => { setDialog(null); showToast(msg); }}
        />
      )}
      {toast && <div class="toast" role="status"><Icon name="check" /> {toast}</div>}
    </div>
  );
}

type DialogState = { kind: 'addField'; doc: WireDoc; parent: string[]; name: string; text: string };

function FieldDialog({ state, onClose, onSaved }: { state: DialogState; fields: FieldSuggestion[]; onClose: () => void; onSaved: (msg: string) => void }) {
  const [text, setText] = useState(state.text);
  const [name, setName] = useState(state.name);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const path = [...state.parent, ...name.trim().split('.')];
    if (!name.trim()) {
      setError('Enter a field name.');
      return;
    }
    if (!text.trim()) {
      setError('Enter a value. Strings need quotes: "text".');
      return;
    }
    try {
      await api('updateField', { id: state.doc.id!, path, value: text });
      onSaved('Field added');
    } catch (e) {
      const err = e as RpcFailure;
      if (err.message !== 'Cancelled') setError(err.message);
    }
  };

  return (
    <Dialog title="Add Field" onClose={onClose} width={520}>
      <label class="form-field">
        <span>Field name</span>
        <input class="input" value={name} placeholder="address.city" onInput={(e) => setName(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} />
      </label>
      <label class="form-field">
        <span>Value</span>
        <CodeInput value={text} onChange={setText} onSubmit={() => void submit()} mode="value" minRows={2} label="Value" invalid={!!error} placeholder='"text", 42, true, ISODate("2024-01-01"), Decimal128("9.99")' />
      </label>
      <div class="hint">Types are kept exactly as written: 5 is an Int32, 5.0 is a Double, and NumberLong("5") is a Long.</div>
      {error && <div class="query-error" role="alert"><Icon name="error" /> {error}</div>}
      <div class="dialog-buttons">
        <Button onClick={onClose}>Cancel</Button>
        <Button primary onClick={() => void submit()}>Save</Button>
      </div>
    </Dialog>
  );
}

function AiBar({ model: initialModel, onResult, onClose }: { model: string; onResult: (r: AiResult) => void; onClose: () => void }) {
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [model, setModel] = useState(initialModel);
  const requestId = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => onEvent<CollectionEvent>((event) => {
    if (event.name === 'aiProgress' && event.requestId === requestId.current) setStatus(event.status);
  }), []);

  const submit = async () => {
    if (!prompt.trim() || busy) return;
    const id = newRequestId();
    requestId.current = id;
    setBusy(true);
    setNote(null);
    setStatus('Starting…');
    try {
      const r = await api('ai', { prompt, requestId: id });
      onResult(r);
      setModel(r.model);
      setNote({ text: `${r.explanation || 'Query ready.'} ${r.autoRun ? '' : 'Press Enter to run it.'} (${(r.ms / 1000).toFixed(1)} s)` });
    } catch (e) {
      const err = e as RpcFailure;
      if (!err.cancelled) setNote({ text: err.message, error: true });
    } finally {
      setBusy(false);
      requestId.current = null;
    }
  };

  return (
    <div class="ai-bar">
      <div class="query-row">
        <Icon name="sparkle" />
        <input
          ref={inputRef}
          class="input grow"
          aria-label="Describe your query"
          placeholder="Describe what you're looking for: active users in Paris, newest first"
          value={prompt}
          onInput={(e) => setPrompt(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
            if (e.key === 'Escape') onClose();
          }}
        />
        <button
          type="button"
          class="model-chip"
          title="Choose AI model"
          onClick={() => void api('chooseAiModel').then(setModel)}
        >
          <Icon name="chip" /> {model}
        </button>
        {busy
          ? <Button onClick={() => { if (requestId.current) void api('cancel', { requestId: requestId.current }); }}><Icon name="debug-stop" /> Stop</Button>
          : <Button onClick={() => void submit()} disabled={!prompt.trim()}>Generate</Button>}
        <IconButton icon="close" title="Close" onClick={onClose} />
      </div>
      {busy && <div class="ai-note"><Icon name="loading" spin /> {status}</div>}
      {note && <div class={`ai-note${note.error ? ' error' : ''}`} role="status">{note.error && <Icon name="error" />} {note.text}</div>}
    </div>
  );
}
