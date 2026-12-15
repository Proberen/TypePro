export interface NoteDocument {
  id: string;
  title: string;
  markdown: string;
  updatedAt: string;
}
export interface Notebook {
  id: string;
  name: string;
  cover?: string;
  documents: NoteDocument[];
}
export type IndexedDocument = Omit<NoteDocument, "markdown">;
export type IndexedNotebook = Omit<Notebook, "documents"> & { documents: IndexedDocument[] };

export interface InstalledPlugin {
  manifest: {
    id: string;
    name: string;
    version: string;
    description?: string;
    apiVersion: 1 | 2 | 3;
    networkOrigins?: string[];
    permissions: string[];
  };
  code: string;
  files?: Record<string, string>;
  enabled: boolean;
  market?: { sha256: string; size: number; downloadUrl: string };
}
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface ExtensionEntry {
  pluginId: string;
  key: string;
  value: JsonValue;
  updatedAt: string;
  deviceId: string;
  deleted?: boolean;
}
export interface PluginInstallation {
  id: string;
  manifest: InstalledPlugin["manifest"];
  source: "market" | "local";
  code?: string;
  files?: Record<string, string>;
  sha256?: string;
  size?: number;
  downloadUrl?: string;
  updatedAt: string;
  deviceId: string;
  deleted?: boolean;
}
export interface ExtensionState {
  entries: ExtensionEntry[];
  installs: PluginInstallation[];
}
export interface Workspace {
  version: 1;
  notebooks: Notebook[];
  plugins: InstalledPlugin[];
  extensions?: ExtensionState;
}
export interface VaultIndex {
  version: 1;
  notebooks: IndexedNotebook[];
  plugins: InstalledPlugin[];
  extensions?: ExtensionState;
}
export interface SearchHit {
  id: string;
  notebookId: string;
  notebook: string;
  title: string;
  updatedAt: string;
  snippet: string;
  matchInBody: boolean;
}
export interface SearchResult {
  results: SearchHit[];
  hasMore: boolean;
}
export type VaultOp =
  | { op: "createNotebook"; id: string; name: string; cover?: string | null }
  | { op: "renameNotebook"; notebookId: string; name: string }
  | { op: "setCover"; notebookId: string; cover?: string | null }
  | { op: "deleteNotebook"; notebookId: string }
  | { op: "createDocument"; notebookId: string; id: string; title: string; markdown: string; updatedAt: string }
  | { op: "moveDocument"; fromNotebookId: string; toNotebookId: string; documentId: string }
  | { op: "reorderDocument"; notebookId: string; documentId: string; targetId: string; after: boolean }
  | { op: "deleteDocument"; notebookId: string; documentId: string }
  | { op: "savePlugins"; plugins: InstalledPlugin[]; extensions?: ExtensionState | null }
  | { op: "saveExtensions"; extensions?: ExtensionState | null }
  | { op: "putExtensionEntry"; entry: ExtensionEntry }
  | { op: "removeExtensionEntry"; pluginId: string; key: string; updatedAt: string; deviceId: string };

export type EditorMode = "edit" | "read" | "source";
export interface TransferFile {
  name: string;
  bytes: number[];
}
