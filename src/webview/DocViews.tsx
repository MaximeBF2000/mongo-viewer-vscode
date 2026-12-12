// Table, JSON and Tree renderers for documents. Used by the collection viewer,
// the aggregation preview and playground results.
import type { ComponentChildren } from 'preact';
import { createContext } from 'preact';
import { useContext, useMemo, useRef, useState } from 'preact/hooks';
import { formatKey, scalarToShell, TYPE_LABELS, wireToCopyText, wireToShell, type Wire, type WireDoc } from '../shared/wire';
import { Button, Icon, IconButton, openMenu, type MenuItem } from './ui';
import { CodeInput } from './CodeInput';

export type ViewMode = 'table' | 'json' | 'tree';

/** What the viewer can do with documents. Omitted handlers hide the action. */
export interface DocActions {
  onOpen?: (doc: WireDoc) => void;
  onCopy: (text: string, label?: string) => void;
  onDuplicate?: (doc: WireDoc) => void;
  onDelete?: (doc: WireDoc) => void;
  onAddField?: (doc: WireDoc, parent: string[]) => void;
  onRemoveField?: (doc: WireDoc, path: string[]) => void;
  onFilterBy?: (path: string[], value: Wire) => void;
}

export const pathKey = (path: string[]) => path.join('\0');

export interface StagedField { path: string[]; text: string; original?: string }

/** Inline editing. Edits are staged here and only reach MongoDB when the user presses Update. */
export interface EditApi {
  start: (doc: WireDoc, path: string[], value: Wire | undefined) => void;
  editingInitial: (docId: string, path: string[]) => string | undefined;
  commit: (text: string) => string | null;
  cancelEdit: () => void;
  staged: (docId: string, path: string[]) => StagedField | undefined;
  dirtyCount: (docId: string) => number;
  update: (docId: string) => void;
  discard: (docId: string) => void;
  saving: (docId: string) => boolean;
}

export const EditContext = createContext<EditApi | null>(null);

const VALUE_CLASS: Partial<Record<Wire['t'], string>> = {
  str: 'v-string', int: 'v-number', dbl: 'v-number', long: 'v-number', dec: 'v-number', bool: 'v-bool', null: 'v-null', undef: 'v-null',
  oid: 'v-oid', date: 'v-date', uuid: 'v-oid', regex: 'v-regex', bin: 'v-special', ts: 'v-special', min: 'v-special', max: 'v-special',
  code: 'v-special', dbref: 'v-special', sym: 'v-special',
};

const summary = (w: Wire): string => {
  if (w.t === 'obj') return `{ ${w.e.length} field${w.e.length === 1 ? '' : 's'} }`;
  if (w.t === 'arr') return `[ ${w.a.length} item${w.a.length === 1 ? '' : 's'} ]`;
  return '';
};

/** Compact cell text for the table. */
function cellText(w: Wire): string {
  switch (w.t) {
    case 'str': return w.v;
    case 'oid': return w.v;
    case 'date': return w.v ? w.v.replace('T', ' ').replace(/\.000Z$|Z$/, '') : 'Invalid date';
    case 'long': case 'dec': return w.v;
    case 'bin': return `Binary (${w.size} bytes)`;
    case 'obj': case 'arr': return summary(w);
    default: return scalarToShell(w) ?? '';
  }
}

function fieldMenu(doc: WireDoc, path: string[], value: Wire, a: DocActions, edit: EditApi | null): MenuItem[] {
  const items: MenuItem[] = [
    { label: 'Copy Value', icon: 'copy', onSelect: () => a.onCopy(wireToCopyText(value), 'value') },
    { label: 'Copy as Shell Literal', onSelect: () => a.onCopy(wireToShell(value, true), 'value') },
    { label: 'Copy Field Path', onSelect: () => a.onCopy(path.join('.'), 'field path') },
  ];
  if (a.onFilterBy && value.t !== 'obj' && value.t !== 'arr') {
    items.push({ separator: true }, { label: 'Filter by This Value', icon: 'filter', onSelect: () => a.onFilterBy!(path, value) });
  }
  if (edit && doc.id && path[0] !== '_id') {
    items.push(
      { separator: true },
      { label: 'Edit Value', icon: 'edit', hint: 'Double-click', onSelect: () => edit.start(doc, path, value) },
      { label: value.t === 'obj' ? 'Add Field Here…' : 'Add Field…', icon: 'add', onSelect: () => a.onAddField?.(doc, value.t === 'obj' ? path : path.slice(0, -1)) },
      { label: 'Remove Field', icon: 'trash', danger: true, onSelect: () => a.onRemoveField?.(doc, path) },
    );
  }
  items.push({ separator: true }, ...documentMenu(doc, a));
  return items;
}

function documentMenu(doc: WireDoc, a: DocActions): MenuItem[] {
  const items: MenuItem[] = [];
  if (a.onOpen) items.push({ label: 'Edit Document in a Tab', icon: 'go-to-file', onSelect: () => a.onOpen!(doc) });
  items.push({ label: 'Copy Document', icon: 'json', onSelect: () => a.onCopy(wireToShell(doc.value, true), 'document') });
  if (a.onDuplicate) items.push({ label: 'Duplicate Document', icon: 'files', onSelect: () => a.onDuplicate!(doc) });
  if (a.onDelete) items.push({ label: 'Delete Document', icon: 'trash', danger: true, onSelect: () => a.onDelete!(doc) });
  return items;
}

export function ScalarValue({ w }: { w: Wire }) {
  return <span class={VALUE_CLASS[w.t] ?? ''}>{scalarToShell(w)}</span>;
}

/** Double-clicking a field edits it. Where editing isn't possible, it opens the document to read. */
function useFieldDoubleClick(doc: WireDoc, path: string[], value: Wire | undefined, actions: DocActions) {
  const edit = useContext(EditContext);
  return (e: MouseEvent) => {
    e.stopPropagation();
    if (edit && doc.id) edit.start(doc, path, value);
    else actions.onOpen?.(doc);
  };
}

function InlineEditor({ initial, edit, label }: { initial: string; edit: EditApi; label: string }) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const finished = useRef(false);
  const commit = (fromBlur: boolean) => {
    if (finished.current) return;
    const problem = edit.commit(text);
    if (problem) {
      // Clicking away keeps an invalid value open, so nothing is lost silently.
      setError(problem);
      return;
    }
    finished.current = true;
    void fromBlur;
  };
  return (
    <div class="inline-editor" onClick={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}>
      <CodeInput
        value={text}
        onChange={(v) => { setText(v); setError(null); }}
        onSubmit={() => commit(false)}
        onEscape={() => { finished.current = true; edit.cancelEdit(); }}
        onBlur={() => commit(true)}
        mode="value"
        label={`Edit ${label}`}
        autoFocus
        selectAll
        invalid={!!error}
      />
      {error
        ? <div class="query-error" role="alert"><Icon name="error" /> {error}</div>
        : <div class="inline-hint">Enter to keep · Esc to cancel · nothing is saved until you press Update</div>}
    </div>
  );
}

/** A field's value: the normal rendering, its unsaved edit, or the editor. */
function EditableValue({ doc, path, children, label }: { doc: WireDoc; path: string[]; children: ComponentChildren; label?: string }) {
  const edit = useContext(EditContext);
  if (!edit || !doc.id) return <>{children}</>;
  const initial = edit.editingInitial(doc.id, path);
  if (initial !== undefined) return <InlineEditor initial={initial} edit={edit} label={label ?? path.join('.')} />;
  const staged = edit.staged(doc.id, path);
  if (staged) return <span class="staged" title="Edited, not saved yet. Press Update to save it.">{staged.text}</span>;
  return <>{children}</>;
}

// Row and card actions ----------------------------------------------------------

export interface FoldControls {
  canExpand: boolean;
  canCollapse: boolean;
  expandAll: () => void;
  collapseAll: () => void;
}

function UpdateButtons({ docId, edit }: { docId: string; edit: EditApi }) {
  const count = edit.dirtyCount(docId);
  const saving = edit.saving(docId);
  return (
    <span class="update-buttons" onDblClick={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <Button primary small disabled={saving} title={`Save ${count} edited field${count === 1 ? '' : 's'} to the database`} onClick={() => edit.update(docId)}>
        <Icon name="check" /> Update
      </Button>
      <Button small disabled={saving} title="Discard the edits on this document" onClick={() => edit.discard(docId)}>Cancel</Button>
    </span>
  );
}

function RowActions({ doc, actions, fold }: { doc: WireDoc; actions: DocActions; fold?: FoldControls }) {
  const edit = useContext(EditContext);
  const dirty = !!(edit && doc.id && edit.dirtyCount(doc.id) > 0);
  return (
    <span class={`row-actions${dirty ? ' dirty' : ''}`} onDblClick={(e) => e.stopPropagation()}>
      {dirty && <UpdateButtons docId={doc.id!} edit={edit!} />}
      {!dirty && (
        <>
          {fold?.canExpand && <IconButton icon="expand-all" title="Expand all fields" onClick={fold.expandAll} />}
          {fold?.canCollapse && <IconButton icon="collapse-all" title="Collapse all fields" onClick={fold.collapseAll} />}
          {actions.onOpen && <IconButton icon="edit" title="Edit document in a tab" onClick={() => actions.onOpen!(doc)} />}
          <IconButton icon="copy" title="Copy document" onClick={() => actions.onCopy(wireToShell(doc.value, true), 'document')} />
          {actions.onDuplicate && <IconButton icon="files" title="Duplicate document" onClick={() => actions.onDuplicate!(doc)} />}
          {actions.onDelete && <IconButton icon="trash" title="Delete document" onClick={() => actions.onDelete!(doc)} />}
        </>
      )}
    </span>
  );
}

// Table -------------------------------------------------------------------------

export interface TableProps {
  docs: WireDoc[];
  actions: DocActions;
  hiddenColumns?: Set<string>;
  sort?: Record<string, number>;
  onSort?: (field: string, additive: boolean) => void;
  selected?: Set<string>;
  onToggleSelect?: (id: string, range: boolean) => void;
  onToggleAll?: () => void;
  cursor?: number;
  onCursor?: (index: number) => void;
}

export function columnsOf(docs: WireDoc[]): string[] {
  const seen = new Set<string>();
  for (const d of docs) if (d.value.t === 'obj') for (const [k] of d.value.e) seen.add(k);
  return [...seen];
}

function TableCell({ doc, column, value, actions, width }: { doc: WireDoc; column: string; value: Wire | undefined; actions: DocActions; width?: number }) {
  const edit = useContext(EditContext);
  const onDblClick = useFieldDoubleClick(doc, [column], value, actions);
  const isEditing = !!(edit && doc.id && edit.editingInitial(doc.id, [column]) !== undefined);
  const isStaged = !!(edit && doc.id && edit.staged(doc.id, [column]));
  const idClass = column === '_id' ? 'col-id' : '';
  const style = width && !isEditing ? { maxWidth: `${width}px`, minWidth: `${width}px` } : undefined;
  if (!value && !isEditing && !isStaged) {
    return <td class={`cell-missing ${idClass}`} style={style} onDblClick={onDblClick} title="This document has no such field. Double-click to add it." />;
  }
  const text = value ? cellText(value) : '';
  const cls = isEditing ? 'cell-editing' : isStaged ? 'cell-staged' : value ? (VALUE_CLASS[value.t] ?? 'v-container') : '';
  return (
    <td
      class={`${cls} ${idClass}`}
      style={style}
      title={value && !isEditing && !isStaged ? `${TYPE_LABELS[value.t]}\n${value.t === 'obj' || value.t === 'arr' ? wireToShell(value, true).slice(0, 1000) : wireToCopyText(value).slice(0, 1000)}` : undefined}
      onDblClick={onDblClick}
      onContextMenu={value ? (e) => openMenu(e, fieldMenu(doc, [column], value, actions, edit)) : undefined}
    >
      <EditableValue doc={doc} path={[column]} label={column}>{text.length > 300 ? `${text.slice(0, 300)}…` : text}</EditableValue>
    </td>
  );
}

export function TableView(props: TableProps) {
  const { docs, actions, selected } = props;
  const edit = useContext(EditContext);
  const columns = useMemo(() => columnsOf(docs).filter((c) => !props.hiddenColumns?.has(c)), [docs, props.hiddenColumns]);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const resizing = useRef<{ col: string; x: number; w: number } | null>(null);

  const startResize = (e: MouseEvent, col: string) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.currentTarget as HTMLElement).parentElement!;
    resizing.current = { col, x: e.clientX, w: th.getBoundingClientRect().width };
    const move = (ev: MouseEvent) => {
      const r = resizing.current;
      if (r) setWidths((w) => ({ ...w, [r.col]: Math.max(50, r.w + ev.clientX - r.x) }));
    };
    const up = () => {
      resizing.current = null;
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const canSelect = !!props.onToggleSelect;
  const allSelected = canSelect && docs.length > 0 && docs.every((d) => d.id && selected?.has(d.id));

  return (
    <div class="table-wrap" role="region" aria-label="Documents" tabIndex={-1}>
      <table class="doc-table">
        <thead>
          <tr>
            {canSelect && (
              <th class="col-check" title="Select all documents on this page">
                <input type="checkbox" aria-label="Select all on this page" checked={allSelected} onChange={() => props.onToggleAll?.()} />
              </th>
            )}
            {columns.map((c) => {
              const dir = props.sort?.[c];
              return (
                <th
                  key={c}
                  class={`${c === '_id' ? 'col-id' : ''}${props.onSort ? ' sortable' : ''}`}
                  style={widths[c] ? { width: `${widths[c]}px`, maxWidth: `${widths[c]}px`, minWidth: `${widths[c]}px` } : undefined}
                  title={props.onSort ? `Sort by ${c}. Shift-click to add to the sort.` : c}
                  aria-sort={dir ? (dir > 0 ? 'ascending' : 'descending') : undefined}
                  onClick={(e) => props.onSort?.(c, e.shiftKey)}
                >
                  <span class="th-label">{c}</span>
                  {dir ? <Icon name={dir > 0 ? 'arrow-up' : 'arrow-down'} /> : null}
                  <span class="resizer" title="Drag to resize this column" onMouseDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} />
                </th>
              );
            })}
            {(actions.onOpen || actions.onDelete) && <th class="col-actions" aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {docs.map((doc, i) => {
            const map = doc.value.t === 'obj' ? new Map(doc.value.e) : new Map<string, Wire>();
            const isSelected = !!(doc.id && selected?.has(doc.id));
            const dirty = !!(edit && doc.id && edit.dirtyCount(doc.id) > 0);
            return (
              <tr
                key={doc.id ?? i}
                class={`${isSelected ? 'selected' : ''}${props.cursor === i ? ' cursor' : ''}${dirty ? ' dirty' : ''}`}
                onClick={() => props.onCursor?.(i)}
                onContextMenu={(e) => openMenu(e, documentMenu(doc, actions))}
              >
                {canSelect && (
                  <td class="col-check" onClick={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label="Select document"
                      title="Select this document"
                      checked={isSelected}
                      disabled={!doc.id}
                      onClick={(e) => { if (doc.id) { e.preventDefault(); props.onToggleSelect!(doc.id, e.shiftKey); } }}
                    />
                  </td>
                )}
                {columns.map((c) => <TableCell key={c} doc={doc} column={c} value={map.get(c)} actions={actions} width={widths[c]} />)}
                {(actions.onOpen || actions.onDelete) && <td class="col-actions"><RowActions doc={doc} actions={actions} /></td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Expand and collapse -----------------------------------------------------------

interface Fold extends FoldControls {
  isOpen: (path: string[]) => boolean;
  toggle: (path: string[]) => void;
}

/** Arrays short enough to stay on one line in JSON view have nothing to expand. */
function isInlineArray(w: Wire): boolean {
  return w.t === 'arr' && w.a.length <= 8 && w.a.every((x) => x.t !== 'obj' && x.t !== 'arr') && wireToShell(w, false).length < 70;
}

function foldablePaths(root: Wire, skipInline: boolean): { path: string[]; depth: number; count: number }[] {
  const out: { path: string[]; depth: number; count: number }[] = [];
  const walk = (w: Wire, path: string[], depth: number) => {
    if (w.t === 'obj') {
      if (depth > 0 && w.e.length) out.push({ path, depth, count: w.e.length });
      for (const [k, v] of w.e) walk(v, [...path, k], depth + 1);
    } else if (w.t === 'arr') {
      if (skipInline && isInlineArray(w)) return;
      if (depth > 0 && w.a.length) out.push({ path, depth, count: w.a.length });
      w.a.forEach((v, i) => walk(v, [...path, String(i)], depth + 1));
    }
  };
  walk(root, [], 0);
  return out;
}

function useFold(doc: WireDoc, skipInline: boolean, openByDefault: (depth: number, count: number) => boolean): Fold {
  const all = useMemo(() => foldablePaths(doc.value, skipInline), [doc.value, skipInline]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(all.filter((p) => openByDefault(p.depth, p.count)).map((p) => pathKey(p.path))));
  const keys = all.map((p) => pathKey(p.path));
  return {
    isOpen: (path) => path.length === 0 || open.has(pathKey(path)),
    toggle: (path) => setOpen((prev) => {
      const next = new Set(prev);
      const key = pathKey(path);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    }),
    canExpand: keys.some((k) => !open.has(k)),
    canCollapse: keys.some((k) => open.has(k)),
    expandAll: () => setOpen(new Set(keys)),
    collapseAll: () => setOpen(new Set()),
  };
}

// JSON --------------------------------------------------------------------------

function JsonNode({ k, w, doc, path, actions, fold, comma }: {
  k?: string; w: Wire; doc: WireDoc; path: string[]; actions: DocActions; fold: Fold; comma: boolean;
}) {
  const edit = useContext(EditContext);
  const onDblClick = useFieldDoubleClick(doc, path, w, actions);
  const isRoot = path.length === 0;
  const isContainer = w.t === 'obj' || w.t === 'arr';
  const count = w.t === 'obj' ? w.e.length : w.t === 'arr' ? w.a.length : 0;
  const keyEl = k !== undefined ? (
    <>
      <span class="j-key">{formatKey(k)}</span>
      <span class="j-punct">: </span>
    </>
  ) : null;
  const menu = (e: MouseEvent) => {
    if (!isRoot) openMenu(e, fieldMenu(doc, path, w, actions, edit));
    else openMenu(e, documentMenu(doc, actions));
  };
  const lineDbl = isRoot ? undefined : onDblClick;
  const stagedOrEditing = !!(edit && doc.id && (edit.staged(doc.id, path) || edit.editingInitial(doc.id, path) !== undefined));

  if (stagedOrEditing || !isContainer || count === 0) {
    return (
      <div class="j-line" onContextMenu={menu} onDblClick={lineDbl}>
        <span class="j-chevron" />
        {keyEl}
        <EditableValue doc={doc} path={path} label={k}>
          {isContainer ? <span class="j-punct">{w.t === 'obj' ? '{}' : '[]'}</span> : <ScalarValue w={w} />}
        </EditableValue>
        {comma && <span class="j-punct">,</span>}
      </div>
    );
  }
  const [o, c] = w.t === 'obj' ? ['{', '}'] : ['[', ']'];
  if (w.t === 'arr' && isInlineArray(w)) {
    return (
      <div class="j-line" onContextMenu={menu} onDblClick={lineDbl}>
        <span class="j-chevron" />
        {keyEl}
        <span class="j-punct">[</span>
        {w.a.map((x, i) => (
          <>
            <InlineArrayItem doc={doc} path={[...path, String(i)]} value={x} actions={actions} />
            {i < count - 1 && <span class="j-punct">, </span>}
          </>
        ))}
        <span class="j-punct">]</span>
        {comma && <span class="j-punct">,</span>}
      </div>
    );
  }
  const open = fold.isOpen(path);
  const noun = w.t === 'obj' ? (count === 1 ? 'field' : 'fields') : (count === 1 ? 'item' : 'items');
  return (
    <div>
      <div class="j-line" onContextMenu={menu} onDblClick={lineDbl}>
        {isRoot ? <span class="j-chevron" /> : (
          <button type="button" class="j-chevron toggle" aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'} title={open ? 'Collapse' : 'Expand'} onClick={(e) => { e.stopPropagation(); fold.toggle(path); }} onDblClick={(e) => e.stopPropagation()}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} />
          </button>
        )}
        {keyEl}
        <span class="j-punct">{o}</span>
        {!open && (
          <>
            <button type="button" class="j-summary" title={`Expand ${count} ${noun}`} onClick={(e) => { e.stopPropagation(); fold.toggle(path); }} onDblClick={(e) => e.stopPropagation()}>{count} {noun}</button>
            <span class="j-punct">{c}</span>
            {comma && <span class="j-punct">,</span>}
          </>
        )}
      </div>
      {open && (
        <>
          <div class="j-children">
            {w.t === 'obj'
              ? w.e.map(([ck, cv], i) => <JsonNode key={ck} k={ck} w={cv} doc={doc} path={[...path, ck]} actions={actions} fold={fold} comma={i < count - 1} />)
              : w.t === 'arr' ? w.a.map((cv, i) => <JsonNode key={i} w={cv} doc={doc} path={[...path, String(i)]} actions={actions} fold={fold} comma={i < count - 1} />) : null}
          </div>
          <div class="j-line"><span class="j-chevron" /><span class="j-punct">{c}</span>{comma && <span class="j-punct">,</span>}</div>
        </>
      )}
    </div>
  );
}

function InlineArrayItem({ doc, path, value, actions }: { doc: WireDoc; path: string[]; value: Wire; actions: DocActions }) {
  const onDblClick = useFieldDoubleClick(doc, path, value, actions);
  return (
    <span class="j-item" onDblClick={onDblClick}>
      <EditableValue doc={doc} path={path}><ScalarValue w={value} /></EditableValue>
    </span>
  );
}

const JSON_OPEN_BY_DEFAULT = (depth: number, count: number) => depth < 3 && count < 60;

function JsonCard({ doc, actions, isCursor, isSelected, onCursor, onToggleSelect }: {
  doc: WireDoc; actions: DocActions; isCursor: boolean; isSelected: boolean; onCursor?: () => void; onToggleSelect?: (id: string, range: boolean) => void;
}) {
  const fold = useFold(doc, true, JSON_OPEN_BY_DEFAULT);
  const edit = useContext(EditContext);
  const dirty = !!(edit && doc.id && edit.dirtyCount(doc.id) > 0);
  return (
    <div class={`doc-card${isCursor ? ' cursor' : ''}${isSelected ? ' selected' : ''}${dirty ? ' dirty' : ''}`} onClick={onCursor}>
      <div class="card-tools" onDblClick={(e) => e.stopPropagation()}>
        <RowActions doc={doc} actions={actions} fold={fold} />
        {onToggleSelect && doc.id && (
          <input type="checkbox" aria-label="Select document" title="Select this document" checked={isSelected} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggleSelect(doc.id!, e.shiftKey); }} />
        )}
      </div>
      <JsonNode w={doc.value} doc={doc} path={[]} actions={actions} fold={fold} comma={false} />
    </div>
  );
}

export function JsonView({ docs, actions, cursor, onCursor, selected, onToggleSelect }: {
  docs: WireDoc[]; actions: DocActions; cursor?: number; onCursor?: (i: number) => void; selected?: Set<string>; onToggleSelect?: (id: string, range: boolean) => void;
}) {
  return (
    <div class="doc-list json-view">
      {docs.map((doc, i) => (
        <JsonCard key={doc.id ?? i} doc={doc} actions={actions} isCursor={cursor === i} isSelected={!!(doc.id && selected?.has(doc.id))} onCursor={onCursor ? () => onCursor(i) : undefined} onToggleSelect={onToggleSelect} />
      ))}
    </div>
  );
}

// Tree --------------------------------------------------------------------------

function TreeRow({ k, w, doc, path, actions, depth, fold }: { k: string; w: Wire; doc: WireDoc; path: string[]; actions: DocActions; depth: number; fold: Fold }) {
  const edit = useContext(EditContext);
  const onDblClick = useFieldDoubleClick(doc, path, w, actions);
  const stagedOrEditing = !!(edit && doc.id && (edit.staged(doc.id, path) || edit.editingInitial(doc.id, path) !== undefined));
  const isContainer = !stagedOrEditing && ((w.t === 'obj' && w.e.length > 0) || (w.t === 'arr' && w.a.length > 0));
  const open = isContainer && fold.isOpen(path);
  return (
    <>
      <div
        class="t-row"
        style={{ paddingLeft: `${depth * 16 + 4}px` }}
        onClick={() => { if (isContainer) fold.toggle(path); }}
        onDblClick={onDblClick}
        onContextMenu={(e) => openMenu(e, fieldMenu(doc, path, w, actions, edit))}
      >
        <span class="t-chevron">{isContainer && <Icon name={open ? 'chevron-down' : 'chevron-right'} />}</span>
        <span class="t-key">{k}</span>
        <span class="t-value">
          <EditableValue doc={doc} path={path} label={k}>
            {w.t === 'obj' || w.t === 'arr' ? <span class="v-container">{summary(w)}</span> : <ScalarValue w={w} />}
          </EditableValue>
        </span>
        <span class="t-type">{TYPE_LABELS[w.t]}</span>
      </div>
      {open && (w.t === 'obj'
        ? w.e.map(([ck, cv]) => <TreeRow key={ck} k={ck} w={cv} doc={doc} path={[...path, ck]} actions={actions} depth={depth + 1} fold={fold} />)
        : w.t === 'arr'
          ? w.a.map((cv, i) => <TreeRow key={i} k={String(i)} w={cv} doc={doc} path={[...path, String(i)]} actions={actions} depth={depth + 1} fold={fold} />)
          : null)}
    </>
  );
}

const TREE_OPEN_BY_DEFAULT = () => false;

function TreeCard({ doc, index, actions, isCursor, isSelected, onCursor, onToggleSelect }: {
  doc: WireDoc; index: number; actions: DocActions; isCursor: boolean; isSelected: boolean; onCursor?: () => void; onToggleSelect?: (id: string, range: boolean) => void;
}) {
  const fold = useFold(doc, false, TREE_OPEN_BY_DEFAULT);
  const edit = useContext(EditContext);
  const dirty = !!(edit && doc.id && edit.dirtyCount(doc.id) > 0);
  const fields = doc.value.t === 'obj' ? doc.value.e : [];
  const idField = fields.find(([k]) => k === '_id')?.[1];
  return (
    <div class={`doc-card${isCursor ? ' cursor' : ''}${isSelected ? ' selected' : ''}${dirty ? ' dirty' : ''}`} onClick={onCursor}>
      <div class="tree-head" onContextMenu={(e) => openMenu(e, documentMenu(doc, actions))}>
        <Icon name="symbol-object" />
        <span class="tree-title">{idField ? cellText(idField) : `Document ${index + 1}`}</span>
        <span class="tree-count">{fields.length} fields</span>
        <div class="card-tools" onDblClick={(e) => e.stopPropagation()}>
          <RowActions doc={doc} actions={actions} fold={fold} />
          {onToggleSelect && doc.id && (
            <input type="checkbox" aria-label="Select document" title="Select this document" checked={isSelected} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggleSelect(doc.id!, e.shiftKey); }} />
          )}
        </div>
      </div>
      {fields.map(([k, v]) => <TreeRow key={k} k={k} w={v} doc={doc} path={[k]} actions={actions} depth={0} fold={fold} />)}
    </div>
  );
}

export function TreeView({ docs, actions, cursor, onCursor, selected, onToggleSelect }: {
  docs: WireDoc[]; actions: DocActions; cursor?: number; onCursor?: (i: number) => void; selected?: Set<string>; onToggleSelect?: (id: string, range: boolean) => void;
}) {
  return (
    <div class="doc-list tree-view">
      {docs.map((doc, i) => (
        <TreeCard key={doc.id ?? i} doc={doc} index={i} actions={actions} isCursor={cursor === i} isSelected={!!(doc.id && selected?.has(doc.id))} onCursor={onCursor ? () => onCursor(i) : undefined} onToggleSelect={onToggleSelect} />
      ))}
    </div>
  );
}

export function DocsView(props: TableProps & { view: ViewMode }) {
  const { view, docs, actions, cursor, onCursor, selected, onToggleSelect } = props;
  if (view === 'json') return <JsonView docs={docs} actions={actions} cursor={cursor} onCursor={onCursor} selected={selected} onToggleSelect={onToggleSelect} />;
  if (view === 'tree') return <TreeView docs={docs} actions={actions} cursor={cursor} onCursor={onCursor} selected={selected} onToggleSelect={onToggleSelect} />;
  return <TableView {...props} />;
}

export function ViewSwitch({ view, onChange }: { view: ViewMode; onChange: (v: ViewMode) => void }) {
  const opts: [ViewMode, string, string][] = [['table', 'table', 'Table view (1)'], ['json', 'json', 'JSON view (2)'], ['tree', 'list-tree', 'Tree view (3)']];
  return (
    <div class="segmented" role="radiogroup" aria-label="Display mode">
      {opts.map(([v, icon, title]) => (
        <button key={v} type="button" role="radio" aria-checked={view === v} class={view === v ? 'active' : ''} title={title} aria-label={title} onClick={() => onChange(v)}>
          <Icon name={icon} />
        </button>
      ))}
    </div>
  );
}
