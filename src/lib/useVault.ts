import { useCallback, useEffect, useRef, useState } from "react";
import { loadVaultIndex, mutateVault, readDocument, saveDocument } from "./bridge";
import type { NoteDocument, VaultIndex, VaultOp } from "./types";

interface PendingSave {
  notebookId: string;
  documentId: string;
  title: string;
  markdown: string;
  updatedAt: string;
}

/** O(1) vault state: keeps lightweight metadata index separate from active document body. */
export function useVault() {
  const [vault, setVault] = useState<VaultIndex | null>(null);
  const vaultRef = useRef<VaultIndex | null>(null);
  const [status, setStatus] = useState<"loading" | "saved" | "saving" | "error">("loading");
  const [error, setError] = useState("");

  const pending = useRef<PendingSave | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tail = useRef<Promise<void>>(Promise.resolve());
  const docCache = useRef<Map<string, NoteDocument>>(new Map());

  const setVaultSync = useCallback((next: VaultIndex) => {
    vaultRef.current = next;
    setVault(next);
  }, []);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const job = pending.current;
    if (!job) return tail.current;
    pending.current = null;
    setStatus("saving");
    const run = tail.current
      .catch(() => {})
      .then(() => saveDocument(job.notebookId, job.documentId, job.title, job.markdown, job.updatedAt));
    tail.current = run.then(
      () => {
        if (!pending.current) {
          setStatus("saved");
          setError("");
        }
      },
      (e) => {
        if (!pending.current) pending.current = job;
        setStatus("error");
        setError(String(e));
        throw e;
      },
    );
    return tail.current;
  }, []);

  const queueDocumentSave = useCallback(
    (notebookId: string, documentId: string, title: string, markdown: string, updatedAt: string) => {
      docCache.current.set(documentId, { id: documentId, title, markdown, updatedAt });
      // Only update React vault index if title actually changed (zero App/Sidebar re-render while typing!).
      const cur = vaultRef.current;
      const owner = cur?.notebooks.find((b) => b.id === notebookId);
      const meta = owner?.documents.find((d) => d.id === documentId);
      if (cur && meta && meta.title !== title) {
        const next: VaultIndex = {
          ...cur,
          notebooks: cur.notebooks.map((b) =>
            b.id !== notebookId
              ? b
              : { ...b, documents: b.documents.map((d) => (d.id === documentId ? { ...d, title, updatedAt } : d)) },
          ),
        };
        setVaultSync(next);
      } else if (meta) {
        meta.updatedAt = updatedAt;
      }
      pending.current = { notebookId, documentId, title, markdown, updatedAt };
      setStatus("saving");
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { void flush().catch(() => {}); }, 250);
    },
    [flush, setVaultSync],
  );

  const openDocument = useCallback(async (notebookId: string, documentId: string): Promise<NoteDocument> => {
    const cached = docCache.current.get(documentId);
    if (cached && pending.current?.documentId === documentId) return cached;
    const doc = await readDocument(notebookId, documentId);
    docCache.current.set(documentId, doc);
    if (docCache.current.size > 24) {
      const oldest = docCache.current.keys().next().value;
      if (oldest) docCache.current.delete(oldest);
    }
    return doc;
  }, []);

  const mutate = useCallback(
    async (op: VaultOp): Promise<VaultIndex> => {
      await flush();
      setStatus("saving");
      const next = await mutateVault(op);
      if (op.op === "deleteDocument") docCache.current.delete(op.documentId);
      if (op.op === "createDocument") {
        docCache.current.set(op.id, { id: op.id, title: op.title, markdown: op.markdown, updatedAt: op.updatedAt });
      }
      setVaultSync(next);
      setStatus("saved");
      setError("");
      return next;
    },
    [flush, setVaultSync],
  );

  const reload = useCallback(async (): Promise<VaultIndex> => {
    docCache.current.clear();
    const next = await loadVaultIndex();
    setVaultSync(next);
    setStatus("saved");
    setError("");
    return next;
  }, [setVaultSync]);

  useEffect(() => {
    let alive = true;
    void loadVaultIndex().then(
      (idx) => { if (alive) { setVaultSync(idx); setStatus("saved"); setError(""); } },
      (e) => { if (alive) { setStatus("error"); setError(String(e)); } },
    );
    return () => { alive = false; clearTimeout(timer.current); };
  }, [setVaultSync]);

  return { vault, vaultRef, status, error, openDocument, queueDocumentSave, flush, mutate, reload, setVaultSync, docCache };
}
