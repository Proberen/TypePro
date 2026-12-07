import type { IndexedNotebook, NoteDocument, Workspace } from "./types";

type CatalogListener = (books: IndexedNotebook[]) => void;
type ReadPreview = (bookId: string, docId: string) => Promise<NoteDocument>;

async function fingerprint(doc: NoteDocument) {
  const bytes = new TextEncoder().encode(doc.markdown);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return JSON.stringify([doc.title, doc.updatedAt, ...new Uint8Array(digest)]);
}

export function startWorkspaceRead(
  load: (onCatalog?: CatalogListener) => Promise<Workspace>,
  readPreview: ReadPreview,
  onCatalog: CatalogListener,
) {
  // Keep only small receipts when the user previews several large files.
  const receipts: { bookId: string; docId: string; version: Promise<string | null> }[] = [];
  let accepting = true;
  const ready = load(onCatalog).then(async workspace => {
    accepting = false;
    if (!receipts.length) return workspace;
    const matches = await Promise.all(receipts.map(async ({ bookId, docId, version }) => {
      const observed = await version;
      const doc = workspace.notebooks.find(book => book.id === bookId)?.documents.find(doc => doc.id === docId);
      return observed !== null && !!doc && observed === await fingerprint(doc).catch(() => null);
    }));
    // An external editor may have written between either pair of reads. Only a
    // fresh, validated scan after every outstanding preview can resolve that race.
    return matches.every(Boolean) ? workspace : load();
  }).finally(() => {
    accepting = false;
    receipts.length = 0;
  });

  function preview(bookId: string, docId: string) {
    if (!accepting) return Promise.resolve(null);
    const result = readPreview(bookId, docId);
    receipts.push({ bookId, docId, version: result.then(fingerprint).catch(() => null) });
    return result;
  }
  return { preview, ready };
}
