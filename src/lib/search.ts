import { plainTextFromMarkdown } from './markdown-meta.ts';
import type { NoteDocument, Notebook } from './types';

export interface DocumentSearchHit {
  book: Notebook;
  doc: NoteDocument;
  matchIn: 'title' | 'book' | 'body';
  snippet: string;
  bodyTerm?: string;
}

function buildLeadSnippet(plain: string, maxLen = 60): string {
  const compact = plain.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

function buildMatchSnippet(plain: string, terms: string[]): Pick<DocumentSearchHit, 'snippet' | 'bodyTerm'> {
  const compact = plain.replace(/\s+/g, ' ').trim();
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
  if (firstIndex === -1) return { snippet: buildLeadSnippet(compact, 60) };

  const start = Math.max(0, firstIndex - 24);
  const end = Math.min(compact.length, firstIndex + 56);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return { snippet: `${prefix}${compact.slice(start, end)}${suffix}`, bodyTerm };
}

export function searchWorkspaceDocuments(notebooks: Notebook[], rawQuery: string): DocumentSearchHit[] {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) {
    const all: DocumentSearchHit[] = [];
    for (const book of notebooks) {
      for (const doc of book.documents) {
        all.push({
          book,
          doc,
          matchIn: 'title',
          snippet: buildLeadSnippet(plainTextFromMarkdown(doc.markdown), 60),
        });
      }
    }
    all.sort((a, b) => b.doc.updatedAt.localeCompare(a.doc.updatedAt));
    return all;
  }

  const terms = trimmed.split(/\s+/).filter(Boolean);
  const hits: DocumentSearchHit[] = [];

  for (const book of notebooks) {
    const bookLower = book.name.toLowerCase();
    for (const doc of book.documents) {
      const titleLower = doc.title.toLowerCase();
      const plain = plainTextFromMarkdown(doc.markdown);
      const bodyLower = plain.toLowerCase();
      const combined = `${titleLower}\n${bookLower}\n${bodyLower}`;

      if (!terms.every(term => combined.includes(term))) continue;

      const inTitle = terms.every(term => titleLower.includes(term));
      const inBook = terms.every(term => bookLower.includes(term));
      const matchIn: DocumentSearchHit['matchIn'] = inTitle ? 'title' : inBook ? 'book' : 'body';
      const preview = matchIn === 'body' ? buildMatchSnippet(plain, terms) : { snippet: buildLeadSnippet(plain, 60) };
      hits.push({ book, doc, matchIn, ...preview });
    }
  }

  const priority = { title: 0, book: 1, body: 2 } as const;
  hits.sort((a, b) => priority[a.matchIn] - priority[b.matchIn] || b.doc.updatedAt.localeCompare(a.doc.updatedAt));
  return hits;
}
