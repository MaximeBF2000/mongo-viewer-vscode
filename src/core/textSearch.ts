// Searches every value of every document for some text. MongoDB can't do this without
// a text index, so documents are scanned here in batches. Only the matches for pages the
// user has visited stay in memory, however large the collection is.
import type { Collection, Document, FindCursor } from 'mongodb';
import { FIDELITY_READ } from './bsonCodec';
import { foldText } from '../shared/textSearch';

const MAX_DEPTH = 64;
const MAX_NEAR = 200;

/** Calls `visit` with the text of each value in a document, until it returns true. */
function someValue(v: unknown, visit: (text: string) => boolean, depth = 0): boolean {
  if (typeof v === 'string') return visit(v);
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return visit(String(v));
  if (v === null || v === undefined || typeof v !== 'object' || depth > MAX_DEPTH) return false;
  if (Array.isArray(v)) {
    for (const item of v) if (someValue(item, visit, depth + 1)) return true;
    return false;
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? false : visit(v.toISOString());
  switch ((v as { _bsontype?: string })._bsontype) {
    case 'ObjectId': case 'ObjectID': return visit((v as { toHexString(): string }).toHexString());
    case 'Int32': case 'Double': return visit(String((v as { valueOf(): number }).valueOf()));
    case 'Long': case 'Decimal128': return visit(String(v));
    case 'Binary': {
      const bin = v as { sub_type: number; toUUID(): { toString(): string } };
      return bin.sub_type === 4 ? visit(bin.toUUID().toString()) : false;
    }
    case 'BSONRegExp': return visit((v as { pattern: string }).pattern);
    case 'Code': return visit(String((v as { code: unknown }).code));
    case 'BSONSymbol': return visit(String((v as { valueOf(): unknown }).valueOf()));
    case 'DBRef': return someValue((v as { oid: unknown }).oid, visit, depth + 1);
    case 'Timestamp': case 'MinKey': case 'MaxKey': return false;
  }
  for (const key of Object.keys(v)) if (someValue((v as Document)[key], visit, depth + 1)) return true;
  return false;
}

/** True when every term appears somewhere in the document's values. */
export function docMatches(doc: Document, terms: string[]): boolean {
  if (terms.length === 0) return false;
  const remaining = new Set(terms);
  return someValue(doc, (text) => {
    const folded = foldText(text);
    for (const t of remaining) if (folded.includes(t)) remaining.delete(t);
    return remaining.size === 0;
  });
}

/** Optimal string alignment distance, giving up as soon as it exceeds `max`. */
export function withinDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      if (d < best) best = d;
    }
    if (best > max) return false;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length] <= max;
}

/** How many typos a term tolerates. Short words get none, or almost everything would match. */
export function allowedTypos(term: string): number {
  if (term.includes(' ') || term.length < 4) return 0;
  return term.length < 8 ? 1 : 2;
}

/** Like docMatches, but also accepts words with a typo or two. */
export function docNearMatches(doc: Document, terms: string[]): boolean {
  if (terms.length === 0 || terms.every((t) => allowedTypos(t) === 0)) return false;
  const remaining = new Set(terms);
  return someValue(doc, (text) => {
    const folded = foldText(text);
    let words: string[] | undefined;
    for (const t of remaining) {
      if (folded.includes(t)) {
        remaining.delete(t);
        continue;
      }
      const max = allowedTypos(t);
      if (max === 0) continue;
      words ??= folded.split(/[^\p{L}\p{N}]+/u);
      if (words.some((w) => withinDistance(t, w, max))) remaining.delete(t);
    }
    return remaining.size === 0;
  });
}

export interface SearchOptions {
  terms: string[];
  sort?: Document;
  projection?: Document;
  limit?: number;
}

export interface SearchPage {
  docs: Document[];
  hasMore: boolean;
  scanned: number;
  matched: number;
  /** The whole collection was searched, so `matched` is the final total. */
  done: boolean;
  timedOut: boolean;
  /** No exact match exists, and these are close matches instead. */
  near: boolean;
}

export interface PageOptions {
  page: number;
  pageSize: number;
  signal?: AbortSignal;
  /** Stop scanning after this long and return what was found. */
  timeoutMs?: number;
  onProgress?: (p: { scanned: number; matched: number; newDocs: Document[] }) => void;
}

function abortError(): Error {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  return e;
}

/** A resumable search: the next page continues the scan instead of starting over. */
export class TextSearch {
  private cursor?: FindCursor<Document>;
  private matches: Document[] = [];
  private near: Document[] = [];
  private scanned = 0;
  private done = false;
  private controller = new AbortController();

  constructor(private coll: Collection, private opts: SearchOptions) {}

  /** Stops the scan and releases the server cursor. */
  async close(): Promise<void> {
    this.controller.abort();
    const c = this.cursor;
    this.cursor = undefined;
    await c?.close().catch(() => undefined);
  }

  private openCursor(): FindCursor<Document> {
    this.cursor ??= this.coll.find({}, {
      ...FIDELITY_READ,
      sort: this.opts.sort as never,
      allowDiskUse: this.opts.sort ? true : undefined,
      batchSize: 500,
      signal: this.controller.signal,
    });
    return this.cursor;
  }

  async getPage(o: PageOptions): Promise<SearchPage> {
    const start = o.page * o.pageSize;
    const limit = this.opts.limit;
    // One extra match tells us whether there is a next page.
    const wanted = limit === undefined ? start + o.pageSize + 1 : Math.min(limit, start + o.pageSize + 1);
    const started = Date.now();
    let timedOut = false;
    let lastReport = started;
    let reported = this.matches.length;

    const onAbort = () => { void this.close(); };
    o.signal?.addEventListener('abort', onAbort);
    try {
      while (!this.done && this.matches.length < wanted) {
        if (o.signal?.aborted) throw abortError();
        const now = Date.now();
        if (o.timeoutMs !== undefined && now - started > o.timeoutMs) {
          timedOut = true;
          break;
        }
        const cursor = this.openCursor();
        const doc = await cursor.next();
        if (!doc) {
          this.done = true;
          await this.close();
          break;
        }
        this.scanned++;
        if (docMatches(doc, this.opts.terms)) this.matches.push(doc);
        // Close matches only matter while there are no exact ones.
        else if (this.matches.length === 0 && this.near.length < MAX_NEAR && docNearMatches(doc, this.opts.terms)) this.near.push(doc);

        if (this.scanned % 256 === 0) {
          // Let the extension host handle other work between batches.
          await new Promise((resolve) => setImmediate(resolve));
          const t = Date.now();
          if (t - lastReport > 150) {
            lastReport = t;
            o.onProgress?.({ scanned: this.scanned, matched: this.matches.length, newDocs: this.matches.slice(Math.max(reported, start), start + o.pageSize) });
            reported = this.matches.length;
          }
        }
      }
    } catch (err) {
      if (o.signal?.aborted || this.controller.signal.aborted) throw abortError();
      throw err;
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
    }
    if (limit !== undefined && this.matches.length >= limit) {
      this.done = true;
      await this.close();
    }

    const useNear = this.matches.length === 0 && this.near.length > 0 && (this.done || timedOut);
    const source = useNear ? this.near : this.matches;
    const docs = await this.applyProjection(source.slice(start, start + o.pageSize));
    return {
      docs,
      hasMore: source.length > start + o.pageSize,
      scanned: this.scanned,
      matched: source.length,
      done: this.done,
      timedOut,
      near: useNear,
    };
  }

  /** Matching needs whole documents, so the requested fields are fetched afterwards. */
  private async applyProjection(docs: Document[]): Promise<Document[]> {
    const projection = this.opts.projection;
    if (!projection || Object.keys(projection).length === 0 || docs.length === 0) return docs;
    return projectById(this.coll, docs, projection);
  }
}

async function projectById(coll: Collection, docs: Document[], projection: Document): Promise<Document[]> {
  const { _id: idRule, ...rest } = projection;
  const hideId = idRule === 0 || idRule === false;
  // _id is needed to put results back in order, so it's only removed at the end.
  const server = hideId ? rest : projection;
  const hasFields = Object.keys(server).length > 0;
  const withId = docs.filter((d) => d._id !== undefined);
  const found = await coll.find({ _id: { $in: withId.map((d) => d._id) } } as Document, {
    ...FIDELITY_READ,
    projection: hasFields ? server : undefined,
  }).toArray();
  const byId = new Map(found.map((d) => [String(d._id), d]));
  return withId.map((d) => {
    const p = byId.get(String(d._id));
    if (!p) return undefined;
    if (hideId) {
      const { _id, ...others } = p;
      return others;
    }
    return p;
  }).filter((d): d is Document => !!d);
}

/** All matching documents in order, for export. Holds one batch at a time. */
export async function* searchStream(coll: Collection, opts: SearchOptions): AsyncGenerator<Document> {
  const cursor = coll.find({}, { ...FIDELITY_READ, sort: opts.sort as never, allowDiskUse: opts.sort ? true : undefined, batchSize: 500 });
  let n = 0;
  let scanned = 0;
  try {
    for await (const doc of cursor) {
      if (++scanned % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
      if (!docMatches(doc, opts.terms)) continue;
      yield opts.projection && Object.keys(opts.projection).length ? (await projectById(coll, [doc], opts.projection))[0] ?? doc : doc;
      if (opts.limit !== undefined && ++n >= opts.limit) return;
    }
  } finally {
    await cursor.close().catch(() => undefined);
  }
}
