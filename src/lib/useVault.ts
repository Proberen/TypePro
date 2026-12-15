import { useCallback, useEffect, useRef, useState } from "react";
import { loadVaultIndex, mutateVault, readDocument, saveDocument } from "./bridge";
import { createDocumentQueue } from "./documentQueue.ts";
import type { VaultIndex, VaultOp } from "./types";

/** O(1) vault state: keeps lightweight metadata index separate from active document body. */
export function useVault() {
  const [vault, setVault] = useState<VaultIndex | null>(null);
  const vaultRef = useRef<VaultIndex | null>(null);
  const [status, setStatus] = useState<"loading" | "saved" | "saving" | "error">("loading");
  const [error, setError] = useState("");

  const [queue] = useState(() => createDocumentQueue(readDocument, saveDocument, (next, message) => {
    setStatus(next);
    setError(message ?? "");
  }));
  const { flush, openDocument } = queue;
  const docCache = useRef(queue.cache);

  const setVaultSync = useCallback((next: VaultIndex) => {
    queue.indexChanged();
    vaultRef.current = next;
    setVault(next);
  }, [queue]);

  const queueDocumentSave = useCallback(
    (notebookId: string, documentId: string, title: string, markdown: string, updatedAt: string) => {
      queue.enqueue(notebookId, { id: documentId, title, markdown, updatedAt });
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
    },
    [queue, setVaultSync],
  );

  const mutate = useCallback(
    async (op: VaultOp): Promise<VaultIndex> => {
      await flush();
      return queue.runWrite(async () => {
        setStatus("saving");
        try {
          const next = await mutateVault(op);
          if (op.op === "deleteDocument") docCache.current.delete(op.documentId);
          if (op.op === "createDocument") {
            docCache.current.set(op.id, { id: op.id, title: op.title, markdown: op.markdown, updatedAt: op.updatedAt });
          }
          setVaultSync(next);
          return next;
        } finally {
          if (!queue.hasDrafts()) setStatus("saved");
        }
      });
    },
    [flush, queue, setVaultSync],
  );

  const reload = useCallback(async (): Promise<VaultIndex> => {
    docCache.current.clear();
    const next = await loadVaultIndex();
    setVaultSync(next);
    if (!queue.hasDrafts()) { setStatus("saved"); setError(""); }
    return next;
  }, [queue, setVaultSync]);

  useEffect(() => {
    let alive = true;
    void loadVaultIndex().then(
      (idx) => { if (alive) { setVaultSync(idx); setStatus("saved"); setError(""); } },
      (e) => { if (alive) { setStatus("error"); setError(String(e)); } },
    );
    return () => { alive = false; queue.cancelTimer(); };
  }, [queue, setVaultSync]);

  return { vault, vaultRef, status, error, openDocument, queueDocumentSave, queue, flush, mutate, reload, setVaultSync, docCache };
}
