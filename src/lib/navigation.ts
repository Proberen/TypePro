import type { EditorHeading } from "../editor/markdown";

export function headingForFragment(href: string, headings: EditorHeading[]) {
  if (!href.startsWith("#") || href.length === 1) return;
  let anchor: string;
  try { anchor = decodeURIComponent(href.slice(1)).trim().toLowerCase(); }
  catch { return; }
  if (!anchor) return;
  const exact = headings.find(h => h.text.toLowerCase() === anchor);
  if (exact) return exact.id;
  const used = new Map<string, number>();
  for (const h of headings) {
    const base = h.text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, "").trim().replace(/\s+/g, "-");
    if (!base) continue;
    let n = used.get(base) ?? 0;
    let slug = n ? `${base}-${n}` : base;
    while (used.has(slug)) slug = `${base}-${++n}`;
    if (slug === anchor) return h.id;
    used.set(slug, 1);
    used.set(base, n + 1);
  }
  return headings.find(h => h.id === anchor)?.id;
}

export function exportSelection(scope: string, format: string, bookId?: string, docId?: string) {
  if (scope !== "all" && !bookId) throw new Error("请选择要导出的笔记");
  if (scope === "document" && !docId) throw new Error("请选择要导出的文档");
  return {
    name: scope === "document" && format === "md" ? "export_markdown" : "export_bundle",
    args: { notebookId: scope === "all" ? null : bookId, documentId: scope === "document" ? docId : null },
  };
}
