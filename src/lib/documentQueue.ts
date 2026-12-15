import type { readDocument, saveDocument } from "./bridge";
import type { NoteDocument } from "./types";

export function createDocumentQueue(
  read: typeof readDocument,
  save: typeof saveDocument,
  report: (status: "saving" | "saved" | "error", error?: string) => void,
) {
  // Keep the latest draft available during debounce, writes and failed retries.
  const drafts = new Map<string, { notebookId: string; doc: NoteDocument }>();
  const cache = new Map<string, NoteDocument>();
  let tail = Promise.resolve();
  let revision = 0;
  let snapshot = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Workspace replacements and index mutations share the document writer.
  function runWrite<T>(write: () => Promise<T>) {
    const result = tail.then(write);
    tail = result.then(() => {}, () => {});
    return result;
  }

  function remember(doc: NoteDocument) {
    cache.delete(doc.id);
    cache.set(doc.id, doc);
    if (cache.size > 24) cache.delete(cache.keys().next().value!);
  }

  async function openDocument(notebookId: string, id: string): Promise<NoteDocument> {
    const draft = drafts.get(id);
    if (draft) return draft.doc;
    const before = cache.get(id);
    const started = snapshot;
    const doc = await read(notebookId, id);
    if (started !== snapshot) return openDocument(notebookId, id);
    // Editing or a newer read may have completed while the disk read was waiting.
    const latest = drafts.get(id)?.doc ?? cache.get(id);
    if (latest && latest !== before) return latest;
    remember(doc);
    return doc;
  }

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function flush() {
    cancelTimer();
    if (!drafts.size) return tail;
    report("saving");
    return runWrite(async () => {
      let failure: Error | undefined;
      for (const [id, job] of [...drafts]) {
        const { doc, notebookId } = job;
        try {
          await save(notebookId, id, doc.title, doc.markdown, doc.updatedAt);
          if (drafts.get(id) === job) drafts.delete(id);
        } catch (e) {
          // A failed document must not prevent independent documents from saving.
          failure ??= e instanceof Error ? e : new Error(String(e));
        }
      }
      if (failure) {
        report("error", failure.message);
        throw failure;
      }
      if (!drafts.size) report("saved");
    });
  }

  // The editor can receive more keystrokes while a slow write is pending.
  async function drain(collect: () => void) {
    collect();
    do {
      await flush();
      collect();
    } while (drafts.size);
  }

  // Only acknowledge drafts after the exact revision containing them reached disk.
  function acceptSnapshot(savedRevision: number) {
    if (revision !== savedRevision) return false;
    snapshot++;
    cancelTimer();
    drafts.clear();
    cache.clear();
    report("saved");
    return true;
  }

  function enqueue(notebookId: string, doc: NoteDocument) {
    revision++;
    remember(doc);
    drafts.set(doc.id, { notebookId, doc });
    report("saving");
    // Continuous typing in B must not postpone A's existing save deadline.
    if (drafts.size > 1 && timer !== undefined) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void flush().catch(() => {}); }, 250);
  }

  return {
    cache, enqueue, flush, drain, openDocument, hasDrafts: () => drafts.size > 0, cancelTimer,
    runWrite, localRevision: () => revision, indexChanged: () => { revision++; },
    draft: (id: string) => drafts.get(id)?.doc, acceptSnapshot,
  };
}
