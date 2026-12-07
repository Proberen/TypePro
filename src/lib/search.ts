import { plainTextFromMarkdown } from './markdown-meta.ts';
import type { NoteDocument, Notebook } from './types';

export interface DocumentSearchHit {
  book: Notebook;
  doc: NoteDocument;
  matchIn: 'title' | 'book' | 'body';
  snippet: string;
  bodyTerm?: string;
}

function buildLeadSnippet(compact: string): string {
  return compact.length > 60 ? `${compact.slice(0, 60)}…` : compact;
}

function buildMatchSnippet(compact: string, terms: string[]): Pick<DocumentSearchHit, 'snippet' | 'bodyTerm'> {
  const lower = compact.toLowerCase();
  let firstIndex = -1;
  let bodyTerm: string | undefined;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIndex === -1 || idx < firstIndex)) {
      firstIndex = idx;
      bodyTerm = term;
    }
  }
  if (firstIndex === -1) return { snippet: buildLeadSnippet(compact) };

  const start = Math.max(0, firstIndex - 24);
  const end = Math.min(compact.length, firstIndex + 56);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return { snippet: `${prefix}${compact.slice(start, end)}${suffix}`, bodyTerm };
}

// Unchanged documents retain their identity across edits and searches.
const textCache = new WeakMap<NoteDocument, { markdown: string; compact: string; lower: string }>();

function searchText(doc: NoteDocument) {
  const cached = textCache.get(doc);
  if (cached && cached.markdown === doc.markdown) return cached;
  const plain = plainTextFromMarkdown(doc.markdown);
  const text = { markdown: doc.markdown, compact: plain.replace(/\s+/g, ' ').trim(), lower: plain.toLowerCase() };
  textCache.set(doc, text);
  return text;
}

export function searchWorkspaceDocuments(notebooks: Notebook[], rawQuery: string): DocumentSearchHit[] {
  const terms = rawQuery.trim().toLowerCase().match(/\S+/g) ?? [];
  const hits: DocumentSearchHit[] = [];

  for (const book of notebooks) {
    const bookLower = book.name.toLowerCase();
    for (const doc of book.documents) {
      const { compact, lower } = searchText(doc);
      const title = doc.title.toLowerCase();
      if (!terms.every(term => title.includes(term) || bookLower.includes(term) || lower.includes(term))) continue;

      const matchIn = terms.every(term => title.includes(term)) ? 'title'
        : terms.every(term => bookLower.includes(term)) ? 'book' : 'body';
      const preview = matchIn === 'body' ? buildMatchSnippet(compact, terms) : { snippet: buildLeadSnippet(compact) };
      hits.push({ book, doc, matchIn, ...preview });
    }
  }

  const priority = { title: 0, book: 1, body: 2 } as const;
  return hits.sort((a, b) => priority[a.matchIn] - priority[b.matchIn] || b.doc.updatedAt.localeCompare(a.doc.updatedAt));
}
