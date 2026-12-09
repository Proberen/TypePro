// Development-only browser harness; production builds require the native filesystem.
import type { VaultIndex, VaultOp, Workspace } from "./types";
import { uuid } from "./bridge";

const KEY = "notebook-ui-preview-v1";
const assets = new Map<string, string>();

function readWs(): Workspace {
  return JSON.parse(localStorage.getItem(KEY) || '{"version":1,"notebooks":[],"plugins":[]}');
}
function writeWs(ws: Workspace) {
  localStorage.setItem(KEY, JSON.stringify(ws));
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
    else if (op.op === "deleteNotebook") ws.notebooks = ws.notebooks.filter((n) => n.id !== op.notebookId);
    else if (op.op === "createDocument") {
      const b = ws.notebooks.find((n) => n.id === op.notebookId);
      b?.documents.push({ id: op.id, title: op.title, markdown: op.markdown, updatedAt: op.updatedAt });
    } else if (op.op === "moveDocument") {
      const from = ws.notebooks.find((n) => n.id === op.fromNotebookId);
      const to = ws.notebooks.find((n) => n.id === op.toNotebookId);
      const doc = from?.documents.find((d) => d.id === op.documentId);
      if (from && to && doc) {
        from.documents = from.documents.filter((d) => d.id !== op.documentId);
        to.documents.push(doc);
      }
    } else if (op.op === "deleteDocument") {
      const b = ws.notebooks.find((n) => n.id === op.notebookId);
      if (b) b.documents = b.documents.filter((d) => d.id !== op.documentId);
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
    const doc = readWs().notebooks.find((n) => n.id === args.notebookId)?.documents.find((d) => d.id === args.documentId);
    if (!doc) throw new Error("文档不存在");
    return { name: `${doc.title}.md`, bytes: Array.from(new TextEncoder().encode(doc.markdown)) };
  }
  throw new Error("此操作需要在安装后的笔记应用中验证。");
}
