// Development-only browser harness; production builds require the native filesystem.
import type { VaultIndex, VaultOp, Workspace } from "./types";
import { uuid } from "./bridge.ts";

const KEY = "notebook-ui-preview-v1";
const assets = new Map<string, string>();

function readWs(): Workspace {
  return JSON.parse(localStorage.getItem(KEY) || '{"version":1,"notebooks":[],"plugins":[]}');
}
function writeWs(ws: Workspace) {
  localStorage.setItem(KEY, JSON.stringify(ws));
}
function requireById<T extends { id: string }>(items: T[], id: unknown, message: string): T {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(message);
  return item;
}
function toIndex(ws: Workspace): VaultIndex {
  return {
    version: 1,
    notebooks: ws.notebooks.map((n) => ({
      id: n.id,
      name: n.name,
      cover: n.cover,
      documents: n.documents.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
    })),
    plugins: ws.plugins,
    extensions: ws.extensions,
  };
}

export async function previewCommand(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (name === "load_workspace") return readWs();
  if (name === "save_workspace") { writeWs(args.workspace as Workspace); return; }
  if (name === "load_vault_index") return toIndex(readWs());
  if (name === "read_document") {
    const doc = readWs().notebooks.find((n) => n.id === args.notebookId)?.documents.find((d) => d.id === args.documentId);
    if (!doc) throw new Error("文档不存在");
    return doc;
  }
  if (name === "save_document") {
    const ws = readWs();
    const doc = ws.notebooks.find((n) => n.id === args.notebookId)?.documents.find((d) => d.id === args.documentId);
    if (!doc) throw new Error("文档不存在");
    doc.title = String(args.title); doc.markdown = String(args.markdown); doc.updatedAt = String(args.updatedAt);
    writeWs(ws);
    return;
  }
  if (name === "mutate_vault") {
    const ws = readWs();
    const op = args.op as VaultOp;
    if (op.op === "createNotebook") ws.notebooks.push({ id: op.id, name: op.name, cover: op.cover || undefined, documents: [] });
    else if (op.op === "renameNotebook") { const b = ws.notebooks.find((n) => n.id === op.notebookId); if (b) b.name = op.name; }
    else if (op.op === "setCover") { const b = ws.notebooks.find((n) => n.id === op.notebookId); if (b) b.cover = op.cover || undefined; }
    else if (op.op === "deleteNotebook") {
      const book = requireById(ws.notebooks, op.notebookId, "笔记本不存在");
      ws.notebooks = ws.notebooks.filter((n) => n !== book);
    } else if (op.op === "createDocument") {
      const b = ws.notebooks.find((n) => n.id === op.notebookId);
      b?.documents.push({ id: op.id, title: op.title, markdown: op.markdown, updatedAt: op.updatedAt });
    } else if (op.op === "reorderDocument") {
      const { documents } = requireById(ws.notebooks, op.notebookId, "笔记本不存在");
      const from = documents.findIndex(d => d.id === op.documentId);
      const target = documents.findIndex(d => d.id === op.targetId);
      if (from < 0) throw new Error("文档不存在");
      if (target < 0) throw new Error("目标文档不存在");
      if (typeof op.after !== "boolean") throw new Error("插入位置无效");
      const slot = target + Number(op.after);
      const to = from < slot ? slot - 1 : slot;
      if (from === to) return toIndex(ws);
      const [doc] = documents.splice(from, 1);
      documents.splice(to, 0, doc);
    } else if (op.op === "moveDocument" || op.op === "deleteDocument") {
      const moving = op.op === "moveDocument";
      if (moving && op.fromNotebookId === op.toNotebookId) return toIndex(ws);
      const from = moving
        ? requireById(ws.notebooks, op.fromNotebookId, "源笔记本不存在")
        : requireById(ws.notebooks, op.notebookId, "笔记本不存在");
      const doc = requireById(from.documents, op.documentId, "文档不存在");
      if (moving) requireById(ws.notebooks, op.toNotebookId, "目标笔记本不存在").documents.push(doc);
      from.documents = from.documents.filter((d) => d !== doc);
    } else if (op.op === "savePlugins") {
      ws.plugins = op.plugins; ws.extensions = op.extensions || undefined;
    } else if (op.op === "saveExtensions") {
      ws.extensions = op.extensions || undefined;
    } else if (op.op === "putExtensionEntry") {
      ws.extensions ||= { entries: [], installs: [] };
      ws.extensions.entries = [...ws.extensions.entries.filter((e) => !(e.pluginId === op.entry.pluginId && e.key === op.entry.key)), op.entry];
    } else if (op.op === "removeExtensionEntry") {
      ws.extensions ||= { entries: [], installs: [] };
      ws.extensions.entries = [
        ...ws.extensions.entries.filter((e) => !(e.pluginId === op.pluginId && e.key === op.key)),
        { pluginId: op.pluginId, key: op.key, value: null, updatedAt: op.updatedAt, deviceId: op.deviceId, deleted: true },
      ];
    }
    writeWs(ws);
    return toIndex(ws);
  }
  if (name === "search_documents") {
    const q = String(args.query || "").trim().toLowerCase();
    const limit = Number(args.limit || 30);
    const offset = Number(args.offset || 0);
    const hits = readWs().notebooks.flatMap((b) =>
      b.documents.flatMap((d) => {
        if (!q || d.title.toLowerCase().includes(q) || b.name.toLowerCase().includes(q)) {
          return [{ id: d.id, notebookId: b.id, notebook: b.name, title: d.title, updatedAt: d.updatedAt, snippet: "", matchInBody: false }];
        }
        const idx = d.markdown.toLowerCase().indexOf(q);
        if (idx < 0) return [];
        return [{ id: d.id, notebookId: b.id, notebook: b.name, title: d.title, updatedAt: d.updatedAt, snippet: d.markdown.slice(Math.max(0, idx - 30), idx + 90), matchInBody: true }];
      }),
    );
    return { results: hits.slice(offset, offset + limit), hasMore: offset + limit < hits.length };
  }
  if (name === "save_asset") {
    const path = `../../assets/${uuid()}.${String(args.name).split(".").pop()}`;
    const bytes = new Uint8Array(args.bytes as number[]);
    const url = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsDataURL(new Blob([bytes]));
    });
    assets.set(path, url);
    return { path, url };
  }
  if (name === "resolve_asset") return assets.get(String(args.path)) || "";
  if (name === "export_markdown") {
    const book = requireById(readWs().notebooks, args.notebookId, "笔记本不存在");
    const doc = requireById(book.documents, args.documentId, "文档不存在");
    return { name: `${doc.title}.md`, bytes: Array.from(new TextEncoder().encode(doc.markdown)) };
  }
  throw new Error("此操作需要在安装后的笔记应用中验证。");
}
