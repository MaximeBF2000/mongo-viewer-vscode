// Text search helpers used on both sides: the host matches documents with them, and
// the webview highlights matches with them.
import { parseDocumentText } from './shell';

export type FilterKind = 'empty' | 'id' | 'query' | 'text';

/**
 * Decides what the filter box holds. Anything that starts with { is a query, so typos
 * in a query report an error instead of quietly becoming a text search. Text that
 * parses as bare fields (status: "active") is a query too. Everything else is text.
 */
export function classifyFilter(text: string): FilterKind {
  const t = text.trim();
  if (!t) return 'empty';
  if (/^["']?[0-9a-fA-F]{24}["']?$/.test(t)) return 'id';
  if (t[0] === '{') return 'query';
  try {
    return parseDocumentText(t) ? 'query' : 'empty';
  } catch {
    return 'text';
  }
}

const NON_ASCII = /[^\x00-\x7f]/;

/** Lower-cases and removes accents, so "ete" finds "Été". */
export function foldText(s: string): string {
  return (NON_ASCII.test(s) ? s.normalize('NFD').replace(/\p{M}/gu, '') : s).toLowerCase();
}

/** Splits a search into terms. All of them must match. "Double quotes" keep a phrase together. */
export function parseSearchTerms(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/"([^"]+)"|(\S+)/g)) {
    const term = foldText((m[1] ?? m[2]).trim());
    if (term) out.add(term);
  }
  return [...out];
}
