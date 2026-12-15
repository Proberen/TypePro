import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ArrowDownUp, BookOpen, Check, CheckCircle2, Code2, Eye, FileText, FolderOpen, GitBranch,
  Home as HomeIcon, Info, Keyboard, ListTree, MoreHorizontal, Palette, PanelLeft,
  Pencil, Plus, Puzzle, Search, Trash2, Upload, X,
} from 'lucide-react';
import Sidebar from './Sidebar';
import Outline from './Outline';
import Modal from './Modal';
import Home from './Home';
import CoverPicker, { NotebookCover } from './CoverPicker';
import ThemeSettings, { useAppearance } from './ThemeSettings';
import { useAppUpdates } from './updates/useAppUpdates';
import AppUpdateNotice from './updates/AppUpdateNotice';
import { commitSyncedWorkspace, useGithubSync } from './sync/useGithubSync';
import Shortcuts, { APP_SHORTCUTS, shortcutHint } from './Shortcuts';
import type { EditorHandle, EditorHeading } from './editor/MarkdownEditor';
import { EDITOR_SHORTCUTS, matchesEditorShortcut } from './editor/commands';
import { createIMEGuard, isIMEConfirmEvent } from './editor/ime-guard';
import { countVisibleWords, extractDocumentTitle, renameDocumentTitle } from './lib/markdown-meta';
import { PluginHost, type PluginView } from './plugins/PluginHost';
import { PluginActions, PluginSurface } from './plugins/PluginSurface';
import PluginSidebar, { PluginSidebarActions, readPluginSidebarState, savePluginSidebarState } from './plugins/PluginSidebar';
import { usePluginDialogs } from './plugins/PluginDialogs';
import { PluginError } from './plugins/contracts';
import { getPluginData, listPluginData, putPluginData, recordInstallation, removePluginData } from './plugins/state';
import {
  command, importBundle, loadWorkspace, native, openLink, pickFile, resolveAssetUrl,
  saveAsset, saveWorkspace, searchDocuments, setNotebookLocation, uuid, writeTransfer,
} from './lib/bridge';
import { useVault } from './lib/useVault';
import { useDocumentSearch } from './lib/useDocumentSearch';
import { exportSelection, headingForFragment } from './lib/navigation';
import { recordRecentDocument } from './lib/recent';
import NotebookLocations, { directoryError, NotebookDirectoryField } from './NotebookLocations';
import type { EditorMode, JsonValue, NoteDocument, SearchHit, TransferFile, Workspace } from './lib/types';

const MarkdownEditor = lazy(() => import('./editor/MarkdownEditor'));
const About = lazy(() => import('./About'));
const GithubSync = lazy(() => import('./sync/GithubSync'));
const PluginManager = lazy(() => import('./plugins/PluginManager').then((m) => ({ default: m.PluginManager })));

type Dialog =
  | null
  | { type: 'theme' | 'plugins' | 'shortcuts' | 'quick-open' | 'about' | 'github' }
  | { type: 'transfer'; bookId?: string; docId?: string }
  | { type: 'name'; kind: 'book' | 'document' | 'rename-book' | 'rename-document'; bookId?: string; docId?: string; value: string }
  | { type: 'cover'; bookId: string }
  | { type: 'delete'; bookId: string; docId?: string }
  | { type: 'move'; bookId: string; docId: string };
type Context = { kind: 'home' | 'book' | 'doc' | 'books'; bookId?: string; docId?: string; x: number; y: number };

const MODES: [EditorMode, string, string, typeof Pencil][] = [
  ['edit', '编辑', '编辑 · ⌘ /', Pencil], ['read', '阅读', '阅读 · ⌘ /', Eye], ['source', '源码', '源码 · ⌘ ⌥ /', Code2],
];
const STATIC_TITLES: Record<string, string> = {
  github: 'GitHub 同步', theme: '外观', plugins: '插件', shortcuts: '键盘快捷键',
  'quick-open': '快速打开', about: '关于 TypePro', transfer: '导入 / 导出', cover: '设置封面', move: '移动文档',
};
const WIDE_DIALOGS = new Set(['theme', 'plugins', 'transfer', 'shortcuts', 'about', 'github']);
const initialWidth = () => { try { return Math.max(210, Math.min(380, Number(localStorage.getItem('typepro.sidebar.width')) || 264)); } catch { return 264; } };
const dialogTitle = (d: NonNullable<Dialog>) =>
  STATIC_TITLES[d.type] ?? (d.type === 'delete' ? `删除${d.docId ? '文档' : '笔记'}` : d.type === 'name' ? (d.kind.includes('rename') ? '重命名' : d.kind === 'book' ? '新建笔记' : '新建文档') : '');

export default function App() {
  const { vault, vaultRef, status, error, openDocument, queueDocumentSave, queue, flush, mutate, reload, setVaultSync, docCache } = useVault();
  const appUpdates = useAppUpdates(!!vault);
  const { settings, updateSettings, resetSettings, resolvedTheme } = useAppearance();

  const [view, setView] = useState<'home' | 'editor' | 'plugin'>('home');
  const [bookId, setBookId] = useState<string | null>(null);
  const [docId, setDocId] = useState<string | null>(null);
  const [loadedDoc, setActiveDoc] = useState<NoteDocument | null>(null);
  const activeDoc = loadedDoc?.id === docId ? loadedDoc : null;
  const [failedDoc, setFailedDoc] = useState<string | null>(null);
  const [visibleWords, setVisibleWords] = useState(0);
  const [mode, setMode] = useState<EditorMode>('edit');
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [width, setWidth] = useState(initialWidth);
  const [mobile, setMobile] = useState(() => matchMedia('(max-width:700px)').matches);
  const [compact, setCompact] = useState(() => matchMedia('(max-width:1100px)').matches);
  const [headings, setHeadings] = useState<EditorHeading[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | undefined>(undefined);
  const [pluginPage, setPluginPage] = useState<PluginView | null>(null);
  const [pluginSidebar, setPluginSidebar] = useState(readPluginSidebarState);
  const [pluginVersion, setPluginVersion] = useState(0);
  const { showDialog: showPluginDialog, cancelDialogs, element: pluginDialog } = usePluginDialogs();

  const [dialog, setDialog] = useState<Dialog>(null);
  const [context, setContext] = useState<Context | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [cover, setCover] = useState('preset:0');
  const [uploadingCover, setUploadingCover] = useState(false);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [newLocation, setNewLocation] = useState<string | null>(null);
  const [transferState, setTransferState] = useState<{ tab: 'import' | 'export'; scope: string; format: string; file: { name: string; bytes: Uint8Array } | null }>({ tab: 'import', scope: 'all', format: 'zip', file: null });
  const [quick, setQuick] = useState({ query: '', index: 0 });
  const search = useCallback(async (query: string, limit = 30) => {
    await flush();
    return searchDocuments(query, limit);
  }, [flush]);
  const quickSearch = useDocumentSearch(dialog?.type === 'quick-open' ? quick.query.trim() : null, 30, search);
  const selectedResult = useRef<HTMLButtonElement>(null);

  const allowLocations = !/Android|iPhone|iPad/i.test(navigator.userAgent) && (!mobile || native);
  const editor = useRef<EditorHandle | null>(null), host = useRef<PluginHost | null>(null);
  const activeDocRef = useRef<NoteDocument | null>(null), activeBookRef = useRef<string | null>(null), activeIdRef = useRef<string | null>(null);
  const modeRef = useRef<EditorMode>('edit'), viewRef = useRef(view), pluginPageRef = useRef<PluginView | null>(null);
  const pluginSidebarRef = useRef(pluginSidebar), pluginContext = useRef<string | null>(null);
  const programmaticEdit = useRef(false), changingPlugins = useRef(false);
  const openingBodyTerm = useRef<{ id: string; query: string } | null>(null);
  const syncWorkspaceRef = useRef<Workspace | null>(null), wordTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const appearanceRef = useRef({ mode: resolvedTheme, accent: settings.accent });
  const dialogIme = useRef(createIMEGuard()), contextRef = useRef<HTMLDivElement>(null), outlineToggleRef = useRef<HTMLButtonElement>(null);
  const keyStateRef = useRef({ view, dialog, locationId, busy, compact, mobileOpen, outlineOpen, sidebarVisible: false });

  modeRef.current = mode; viewRef.current = view; pluginPageRef.current = pluginPage; pluginSidebarRef.current = pluginSidebar;
  activeBookRef.current = bookId; activeIdRef.current = view === 'editor' ? docId : view === 'plugin' ? pluginContext.current : null;
  appearanceRef.current = { mode: resolvedTheme, accent: settings.accent };

  const report = useCallback((e: unknown) => setMessage(e instanceof Error ? e.message : String(e)), []);

  useEffect(() => {
    if (view !== 'editor' || !bookId || !docId || !vault) {
      setActiveDoc(null); activeDocRef.current = null; setVisibleWords(0);
      return;
    }
    if (failedDoc === docId) return;
    let alive = true;
    activeDocRef.current = null;
    setActiveDoc(null);
    setActiveHeadingId(undefined);
    clearTimeout(wordTimer.current);
    setVisibleWords(0);
    void openDocument(bookId, docId).then(
      (doc) => { if (!alive) return; recordRecentDocument(doc.id); activeDocRef.current = doc; setActiveDoc(doc); setVisibleWords(countVisibleWords(doc.markdown)); },
      (e) => { if (alive) { setFailedDoc(docId); report(e); } },
    );
    return () => { alive = false; };
  }, [view, bookId, docId, !!vault, failedDoc, openDocument, report]);

  const writeDocument = useCallback((id: string, markdown: string, edit?: { beforePlain: string; afterPlain: string; history?: 'undo' | 'redo' }) => {
    const owner = vaultRef.current?.notebooks.find((b) => b.documents.some((d) => d.id === id));
    const meta = owner?.documents.find((d) => d.id === id);
    if (!owner || !meta) return;
    const prevMd = activeDocRef.current?.id === id ? activeDocRef.current.markdown : docCache.current.get(id)?.markdown ?? '';
    if (prevMd === markdown) return;
    const timestamp = new Date().toISOString(), title = extractDocumentTitle(markdown, meta.title);
    if (activeDocRef.current?.id === id) activeDocRef.current = { id, title, markdown, updatedAt: timestamp };
    queueDocumentSave(owner.id, id, title, markdown, timestamp);
    if (activeIdRef.current === id) {
      clearTimeout(wordTimer.current);
      wordTimer.current = setTimeout(() => setVisibleWords(countVisibleWords(markdown)), 250);
    }
    host.current?.notifyDocumentChange({
      documentId: id, title, beforeMarkdown: prevMd, afterMarkdown: markdown, ...edit,
      origin: edit && !programmaticEdit.current ? 'human' : 'plugin', timestamp, transactionId: uuid(),
    });
  }, [vaultRef, docCache, queueDocumentSave]);

  const collect = useCallback(() => {
    const api = editor.current;
    if (api && api.documentId === activeIdRef.current) writeDocument(api.documentId, api.getValue());
  }, [writeDocument]);
  const persist = useCallback(async () => { collect(); await flush(); }, [collect, flush]);
  const changeMode = useCallback((next: EditorMode) => { if (next === modeRef.current) return; editor.current?.prepareModeChange(); collect(); setMode(next); }, [collect]);

  const replaceActiveDocument = useCallback((doc: NoteDocument) => {
    if (editor.current?.documentId === doc.id) editor.current.loadMarkdown(doc.markdown);
    activeDocRef.current = doc;
    setActiveDoc(doc);
    clearTimeout(wordTimer.current);
    setVisibleWords(countVisibleWords(doc.markdown));
  }, []);

  const installSynced = useCallback((nextWs: Workspace) => {
    syncWorkspaceRef.current = nextWs;
    const { notebooks } = nextWs;
    setVaultSync({ ...nextWs, notebooks: notebooks.map(book => ({
      ...book, documents: book.documents.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
    })) });
    const id = activeIdRef.current;
    if (id && viewRef.current === 'editor') {
      const book = notebooks.find((b) => b.documents.some((d) => d.id === id));
      if (book) {
        setBookId(book.id);
        replaceActiveDocument(book.documents.find((d) => d.id === id)!);
      } else {
        activeIdRef.current = null; activeDocRef.current = null;
        setView('home'); setBookId(null); setDocId(null); setActiveDoc(null); setHeadings([]);
      }
    }
    host.current?.notifyStorage();
  }, [replaceActiveDocument, setVaultSync]);

  const github = useGithubSync({
    current: syncWorkspaceRef, ready: !!vault, collect, flush, loadFull: loadWorkspace, localRevision: queue.localRevision,
    apply: (notebooks, extensions, revision) => {
      const local = syncWorkspaceRef.current;
      if (!local || revision === undefined) throw new Error('笔记尚未加载');
      return commitSyncedWorkspace(queue, revision, local, { ...local, notebooks, extensions }, collect, saveWorkspace, installSynced);
    },
  });
  const syncLabel = github.state.status === 'syncing' ? '同步中…' : github.state.status === 'offline' ? '离线' : github.state.status === 'error' ? '同步失败' : 'GitHub 同步';

  useEffect(() => {
    const phone = matchMedia('(max-width:700px)'), small = matchMedia('(max-width:1100px)');
    const change = () => { setMobile(phone.matches); setCompact(small.matches); };
    phone.addEventListener('change', change); small.addEventListener('change', change);
    return () => { phone.removeEventListener('change', change); small.removeEventListener('change', change); };
  }, []);
  useEffect(() => { try { localStorage.setItem('typepro.sidebar.width', String(width)); } catch {} }, [width]);
  useEffect(() => savePluginSidebarState(pluginSidebar), [pluginSidebar]);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(''), 2600); return () => clearTimeout(t); }, [notice]);

  useEffect(() => {
    selectedResult.current?.scrollIntoView({ block: 'nearest' });
  }, [quick.index, quickSearch.hits]);

  const setPluginData = useCallback(async (pluginId: string, key: string, value: unknown, remove = false) => {
    if (!host.current?.hasPermission(pluginId, 'storage')) throw new Error('插件已停用或没有存储权限');
    const cur = vaultRef.current;
    if (!cur) return;
    const nextExt = remove ? removePluginData(cur.extensions, pluginId, key) : putPluginData(cur.extensions, pluginId, key, value as JsonValue);
    const entry = nextExt.entries.find((e) => e.pluginId === pluginId && e.key === key);
    if (!entry) return;
    await mutate(remove
      ? { op: 'removeExtensionEntry', pluginId, key, updatedAt: entry.updatedAt, deviceId: entry.deviceId }
      : { op: 'putExtensionEntry', entry });
  }, [vaultRef, mutate]);

  const openPluginView = useCallback((page: PluginView) => {
    if (page.slot === 'editor.sidebar') {
      if (viewRef.current !== 'editor') throw new PluginError('NOT_FOUND', '请先打开笔记');
      setPluginSidebar((p) => ({ ...p, viewId: page.id, open: true })); setContext(null); setMobileOpen(false); return;
    }
    collect(); pluginContext.current = activeIdRef.current; editor.current = null;
    setPluginPage(page); setView('plugin'); setDialog(null); setContext(null); setMobileOpen(false);
  }, [collect]);

  const closePluginSidebar = useCallback(() => {
    const id = pluginSidebarRef.current.viewId;
    setPluginSidebar((p) => ({ ...p, open: false }));
    requestAnimationFrame(() => { if (id) document.querySelector<HTMLButtonElement>(`[data-plugin-sidebar-toggle="${CSS.escape(id)}"]`)?.focus(); });
  }, []);

  const closePluginView = useCallback((viewId: string) => {
    if (pluginSidebarRef.current.viewId === viewId) return closePluginSidebar();
    if (pluginPageRef.current?.id !== viewId) return;
    pluginPageRef.current = null; setPluginPage(null); editor.current = null; setHeadings([]); setContext(null);
    const id = pluginContext.current, book = vaultRef.current?.notebooks.find((b) => b.documents.some((d) => d.id === id));
    if (book && id) { setBookId(book.id); setDocId(id); setView('editor'); }
    else { setView('home'); activeIdRef.current = null; }
  }, [vaultRef, closePluginSidebar]);

  const select = useCallback((b: string, d?: string, bodyTerm?: string) => {
    const target = vaultRef.current?.notebooks.find((n) => n.id === b);
    if (!target || (d && !target.documents.some(doc => doc.id === d))) {
      setNotice('笔记或文档已变更，请重新选择');
      return;
    }
    const next = d || target.documents[0]?.id || null;
    if (next && next === editor.current?.documentId && viewRef.current === 'editor') {
      setMobileOpen(false); setContext(null);
      if (bodyTerm) editor.current.findBodyText(bodyTerm);
      return;
    }
    collect();
    setFailedDoc(null);
    openingBodyTerm.current = next && bodyTerm ? { id: next, query: bodyTerm } : null;
    setBookId(b); setDocId(next); setMode('edit'); setView('editor'); setMobileOpen(false); setContext(null);
    if (next !== activeIdRef.current) setHeadings([]);
  }, [vaultRef, collect]);

  useEffect(() => {
    const runtime = new PluginHost({
      getVault: () => vaultRef.current || { version: 1, notebooks: [], plugins: [] },
      readDocument: async (id) => {
        if (activeDocRef.current?.id === id) { collect(); return activeDocRef.current; }
        const owner = vaultRef.current?.notebooks.find((b) => b.documents.some((d) => d.id === id));
        return owner ? openDocument(owner.id, id) : null;
      },
      searchDocuments: (q, limit, offset) => searchDocuments(q, limit, offset),
      getActiveDocumentId: () => activeIdRef.current,
      getTheme: () => appearanceRef.current,
      replaceDocument: async (id, markdown, expectedMarkdown) => {
        collect();
        const owner = vaultRef.current?.notebooks.find((b) => b.documents.some((d) => d.id === id));
        if (!owner) throw new PluginError('NOT_FOUND', '文档不存在');
        const curDoc = activeDocRef.current?.id === id ? activeDocRef.current : await openDocument(owner.id, id);
        if (expectedMarkdown !== undefined && curDoc.markdown !== expectedMarkdown) throw new PluginError('CONFLICT', '文档已发生变化，请重新读取并确认');
        writeDocument(id, markdown);
        if (activeDocRef.current?.id === id) replaceActiveDocument(activeDocRef.current);
        await flush();
      },
      createDocument: async (notebookId, title, markdown) => {
        if (!vaultRef.current?.notebooks.some((b) => b.id === notebookId)) throw new PluginError('NOT_FOUND', '笔记不存在');
        const doc: NoteDocument = { id: uuid(), title, markdown, updatedAt: new Date().toISOString() };
        await mutate({ op: 'createDocument', notebookId, ...doc });
        return doc;
      },
      openDocument: (id) => { const book = vaultRef.current?.notebooks.find((b) => b.documents.some((d) => d.id === id)); if (book) select(book.id, id); },
      insertText: (text) => {
        if (!activeIdRef.current || !editor.current || modeRef.current !== 'edit') throw new PluginError('NOT_FOUND', '请先打开可编辑文档');
        programmaticEdit.current = true;
        try { editor.current.insertText(text); } finally { programmaticEdit.current = false; }
      },
      getSelection: () => ({ documentId: activeIdRef.current, text: editor.current?.getSelection() || '' }),
      getPluginData: (pluginId, key) => getPluginData(vaultRef.current?.extensions, pluginId, key),
      listPluginData: (pluginId, prefix) => listPluginData(vaultRef.current?.extensions, pluginId, prefix),
      setPluginData, onOpenView: openPluginView, onCloseView: closePluginView,
      showDialog: showPluginDialog, cancelDialogs, notify: setNotice,
      reservedShortcuts: [...APP_SHORTCUTS.map((i) => i.binding), ...EDITOR_SHORTCUTS.map((i) => i.binding)],
      onStateChange: () => setPluginVersion((v) => v + 1), onError: report,
      onPluginStopped: (id) => {
        const cur = vaultRef.current;
        if (cur) void mutate({ op: 'savePlugins', plugins: cur.plugins.map((p) => (p.manifest.id === id ? { ...p, enabled: false } : p)), extensions: cur.extensions });
      },
    });
    host.current = runtime;
    return () => { runtime.dispose(); host.current = null; };
  }, [vaultRef, openDocument, collect, writeDocument, replaceActiveDocument, flush, mutate, select, setPluginData, openPluginView, closePluginView, showPluginDialog, cancelDialogs, report]);

  useEffect(() => host.current?.notifyTheme(), [resolvedTheme, settings.accent]);
  useEffect(() => { if (github.state.lastSyncedAt) host.current?.notifySync(); }, [github.state.lastSyncedAt]);
  useEffect(() => { if (!changingPlugins.current) host.current?.setPlugins(vault?.plugins || []); }, [vault?.plugins]);
  useEffect(() => host.current?.notifyDocumentChange(), [docId, view]);

  const installSig = useMemo(() => (vault?.extensions?.installs?.length ? JSON.stringify(vault.extensions.installs) : ''), [vault?.extensions?.installs]);
  useEffect(() => {
    if (!vault || !installSig || changingPlugins.current) return;
    let cancelled = false;
    void import('./plugins/restore').then(({ restoreSyncedPlugins }) =>
      restoreSyncedPlugins({ getWorkspace: () => vaultRef.current, isCancelled: () => cancelled, apply: (plugins) => changePlugins(plugins, false), onError: report }),
    ).catch(report);
    return () => { cancelled = true; };
  }, [installSig, !!vault, github.state.lastSyncedAt]);

  useEffect(() => {
    if (view === 'plugin' && (!pluginPage || !host.current?.getViews().some((p) => p.id === pluginPage.id))) { setPluginPage(null); setView('home'); }
  }, [pluginVersion, view, pluginPage]);

  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') void persist().catch(report); };
    const leave = () => void persist().catch(report);
    document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', leave);
    return () => { document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', leave); };
  }, [persist, report]);

  useEffect(() => {
    if (!native || /Android/i.test(navigator.userAgent)) return;
    let disposed = false, closing = false, cleanup: (() => void) | undefined;
    void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      const off = await win.onCloseRequested(async (event) => {
        event.preventDefault();
        if (closing || disposed) return;
        closing = true;
        try { await queue.drain(collect); await win.destroy(); }
        catch (e) { closing = false; report(e); }
      });
      if (disposed) off(); else cleanup = off;
    }).catch(report);
    return () => { disposed = true; cleanup?.(); };
  }, [queue, collect, report]);

  useEffect(() => {
    if (!context) return;
    const dismiss = (e: PointerEvent) => { if (!contextRef.current?.contains(e.target as Node)) setContext(null); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [context]);

  const commands = useMemo(() => host.current?.getCommands() || [], [pluginVersion]);
  const homeWidgets = useMemo(() => host.current?.getViews('home.widget') || [], [pluginVersion]);
  const sidebarViews = useMemo(() => host.current?.getViews('editor.sidebar') || [], [pluginVersion]);
  const sidebarVisible = view === 'editor' && pluginSidebar.open && sidebarViews.some((s) => s.id === pluginSidebar.viewId);
  keyStateRef.current = { view, dialog, locationId, busy, compact, mobileOpen, outlineOpen, sidebarVisible };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isIMEConfirmEvent(e) || e.defaultPrevented || !(e.target instanceof Element) || e.target.closest('dialog,.editor-slash-menu,.editor-dialog-backdrop,.flow-overlay,.tool-overlay')) return;
      const ks = keyStateRef.current;
      if (ks.dialog || ks.locationId) return;
      if (e.key === 'Escape') {
        if (document.querySelector('.tree [data-dragging]')) return;
        if (contextRef.current) setContext(null);
        else if (e.target.closest('.note-find-bar') || document.querySelector('dialog[open],.editor-slash-menu')) return;
        else if (ks.compact && ks.mobileOpen) setMobileOpen(false);
        else if (ks.sidebarVisible) closePluginSidebar();
        else if (ks.view === 'editor' && ks.outlineOpen) { setOutlineOpen(false); requestAnimationFrame(() => outlineToggleRef.current?.focus()); }
        else return;
        e.preventDefault(); e.stopPropagation();
        return;
      }
      if (ks.busy) return;
      if (ks.view === 'editor' && editor.current) {
        if (matchesEditorShortcut(e, 'Mod+KeyF')) { e.preventDefault(); e.stopPropagation(); editor.current?.executeCommand('find'); return; }
        if (matchesEditorShortcut(e, 'Mod+Alt+KeyF')) { e.preventDefault(); e.stopPropagation(); editor.current?.executeCommand('replace'); return; }
      }
      const action = APP_SHORTCUTS.find((s) => matchesEditorShortcut(e, s.binding));
      if (!action || (['save', 'toggle-mode', 'toggle-source', 'sidebar', 'outline', 'documents'].includes(action.id) && ks.view !== 'editor')) return;
      if (['toggle-mode', 'toggle-source', 'outline'].includes(action.id) && !editor.current) return;
      e.preventDefault(); e.stopPropagation();
      if (action.id === 'new') openDialog({ type: 'name', kind: ks.view === 'home' ? 'book' : 'document', bookId: activeBookRef.current || undefined, value: '' });
      else if (action.id === 'save') void persist().catch(report);
      else if (action.id === 'toggle-mode') changeMode(modeRef.current === 'read' ? 'edit' : 'read');
      else if (action.id === 'toggle-source') changeMode(modeRef.current === 'source' ? 'edit' : 'source');
      else if (action.id === 'sidebar') ks.compact ? setMobileOpen((v) => !v) : setCollapsed((v) => !v);
      else if (action.id === 'outline') setOutlineOpen((v) => !v);
      else if (action.id === 'documents') { setCollapsed(false); setMobileOpen(ks.compact); }
      else openDialog({ type: action.id as 'theme' | 'quick-open' | 'shortcuts' });
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [closePluginSidebar, persist, report, changeMode]);

  function openDialog(next: Dialog) {
    collect(); setContext(null); setMessage(''); setQuick({ query: '', index: 0 });
    if (next?.type === 'name' && next.kind === 'book') setNewLocation(null);
    if (next?.type === 'name') setCover(next.kind === 'book' ? 'preset:0' : vaultRef.current?.notebooks.find((b) => b.id === next.bookId)?.cover || '');
    if (next?.type === 'cover') setCover(vaultRef.current?.notebooks.find((b) => b.id === next.bookId)?.cover || '');
    setDialog(next);
  }
  const transfer = useCallback((tab: 'import' | 'export' = 'import', targetBook?: string, targetDoc?: string) => {
    const useCurrent = !targetBook && viewRef.current === 'editor';
    const bookId = useCurrent ? activeBookRef.current || undefined : targetBook;
    const docId = useCurrent ? activeIdRef.current || undefined : targetDoc;
    setTransferState({ tab, scope: targetDoc ? 'document' : bookId ? 'book' : 'all', format: 'zip', file: null });
    openDialog({ type: 'transfer', bookId, docId });
  }, []);
  const showContext = useCallback((kind: Context['kind'], anchor: HTMLElement, b?: string, d?: string) => {
    collect();
    const r = anchor.getBoundingClientRect();
    setContext({ kind, bookId: b, docId: d, x: Math.max(10, Math.min(r.right - 246, innerWidth - 256)), y: Math.max(10, Math.min(r.bottom + 6, innerHeight - 390)) });
  }, [collect]);
  const goHome = useCallback(() => {
    collect(); setView('home'); setBookId(null); setDocId(null); setMobileOpen(false); setContext(null);
    editor.current = null; activeIdRef.current = null;
  }, [collect]);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setMessage(''); try { await fn(); } catch (e) { report(e); } finally { setBusy(false); } };

  async function changePlugins(plugins: Workspace['plugins'], syncInstallations = true) {
    if (changingPlugins.current) throw new Error('插件正在保存，请稍候');
    changingPlugins.current = true; setBusy(true);
    try {
      collect();
      const cur = vaultRef.current;
      if (!cur) throw new Error('笔记尚未加载');
      host.current?.setPlugins(cur.plugins.filter((p) => plugins.includes(p)));
      let extensions = cur.extensions;
      if (syncInstallations) {
        for (const p of cur.plugins) if (!extensions?.installs.some((r) => r.id === p.manifest.id)) extensions = recordInstallation(extensions, p);
        for (const p of plugins) extensions = recordInstallation(extensions, p);
        for (const p of cur.plugins) if (!plugins.some((n) => n.manifest.id === p.manifest.id)) extensions = recordInstallation(extensions, null, p.manifest.id);
      }
      await mutate({ op: 'savePlugins', plugins, extensions: extensions || null });
    } finally { changingPlugins.current = false; host.current?.setPlugins(vaultRef.current?.plugins || []); setBusy(false); }
  }

  async function migrateLocation(path: string | null) {
    if (!locationId) throw new Error('笔记不存在');
    setBusy(true); host.current?.setPlugins([]);
    try {
      await persist();
      return await queue.runWrite(async () => {
        const next = await setNotebookLocation(locationId, path);
        await reload();
        return next;
      });
    }
    finally { setBusy(false); host.current?.setPlugins(vaultRef.current?.plugins || []); }
  }

  const uploadCover = () => new Promise<string | null>((resolve, reject) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
    input.oncancel = () => resolve(null);
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      setUploadingCover(true);
      try {
        if (f.size > 32 * 1024 * 1024) throw new Error('封面图片不能超过 32 MB');
        const img = new Image();
        img.src = URL.createObjectURL(f);
        try { await img.decode(); }
        catch { throw new Error('无法读取这张图片，请更换封面'); }
        finally { URL.revokeObjectURL(img.src); }
        resolve((await saveAsset(f)).path);
      } catch (e) { reject(e); }
      finally { setUploadingCover(false); }
    };
    input.click();
  });

  async function submitName(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (dialog?.type !== 'name' || busy || (dialog.kind === 'book' && uploadingCover)) return;
    const name = String(new FormData(e.currentTarget).get('name') || '').trim();
    if (!name) return;
    if (dialog.kind === 'book' && allowLocations) { const issue = directoryError(newLocation); if (issue) return setMessage(issue); }
    const target = dialog;
    await run(async () => {
      await persist();
      if (target.kind === 'book') {
        const id = uuid();
        await mutate({ op: 'createNotebook', id, name, cover: cover || null });
        setBookId(id); setDocId(null); setActiveDoc(null); setView('editor');
        if (allowLocations && newLocation !== null) {
          try { await setNotebookLocation(id, newLocation.trim()); }
          catch (err) { setDialog(null); setLocationId(id); setNotice('笔记已创建，请重新设置目录'); throw err; }
        }
      } else if (target.kind === 'document' && target.bookId) {
        const id = uuid();
        await mutate({ op: 'createDocument', notebookId: target.bookId, id, title: name, markdown: `# ${name}\n\n`, updatedAt: new Date().toISOString() });
        select(target.bookId, id);
      } else if (target.kind === 'rename-book' && target.bookId) {
        await mutate({ op: 'renameNotebook', notebookId: target.bookId, name });
      } else if (target.kind === 'rename-document' && target.bookId && target.docId) {
        const doc = await openDocument(target.bookId, target.docId), nextMd = renameDocumentTitle(doc.markdown, doc.title, name);
        queueDocumentSave(target.bookId, target.docId, name, nextMd, new Date().toISOString());
        await flush();
        if (activeDocRef.current?.id === target.docId) replaceActiveDocument({ ...doc, title: name, markdown: nextMd });
      }
      setDialog(null);
    });
  }

  async function remove() {
    if (dialog?.type !== 'delete') return;
    const target = dialog;
    await run(async () => {
      await persist();
      if (target.docId) {
        const next = await mutate({ op: 'deleteDocument', notebookId: target.bookId, documentId: target.docId });
        if (target.docId === docId) { setDocId(next.notebooks.find((b) => b.id === bookId)?.documents[0]?.id || null); setHeadings([]); }
      } else {
        await mutate({ op: 'deleteNotebook', notebookId: target.bookId });
        if (target.bookId === bookId) { setView('home'); setBookId(null); setDocId(null); setActiveDoc(null); }
      }
      setDialog(null); setNotice('已删除');
    });
  }

  async function move(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (dialog?.type !== 'move') return;
    const target = String(new FormData(e.currentTarget).get('notebook') || ''), from = dialog;
    await run(async () => {
      if (!target) throw new Error('请选择目标笔记');
      await persist();
      await mutate({ op: 'moveDocument', fromNotebookId: from.bookId, toNotebookId: target, documentId: from.docId });
      if (docId === from.docId) setBookId(target);
      setDialog(null); setNotice('已移动');
    });
  }

  async function importNotes() {
    if (!transferState.file || dialog?.type !== 'transfer') return;
    await run(async () => {
      host.current?.setPlugins([]);
      try {
        await persist();
        await queue.runWrite(async () => setVaultSync(await importBundle(transferState.file!.name, transferState.file!.bytes, dialog.bookId ?? null)));
        setDialog(null); setNotice('已导入');
      }
      finally { host.current?.setPlugins(vaultRef.current?.plugins || []); }
    });
  }

  async function exportNotes() {
    if (dialog?.type !== 'transfer') return;
    await run(async () => {
      await persist();
      const { name, args } = exportSelection(transferState.scope, transferState.format, dialog.bookId, dialog.docId);
      const file = await command<TransferFile>(name, args);
      if (await writeTransfer(file)) { setDialog(null); setNotice('已导出'); }
    });
  }

  function followLink(e: React.MouseEvent) {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if (!a) return;
    const url = a.getAttribute('href') || '';
    e.preventDefault();
    if (mode !== 'read' && !e.metaKey && !e.ctrlKey) return;
    if (/^(?:https?:\/\/|mailto:[^\s<>]+$)/i.test(url)) void openLink(url).catch(report);
    else if (url.startsWith('#') && editor.current) {
      const id = headingForFragment(url, editor.current.getHeadings());
      if (id) editor.current.scrollToHeading(id);
      else setNotice('没有找到对应的标题');
    }
  }

  const togglePluginSidebar = (s: PluginView) =>
    pluginSidebar.open && pluginSidebar.viewId === s.id ? closePluginSidebar() : (setPluginSidebar((p) => ({ ...p, viewId: s.id, open: true })), setMobileOpen(false), setContext(null));
  const openPluginSettings = (id: string) => {
    const p = host.current?.getViews('plugin.settings').find((v) => v.pluginId === id);
    if (p) host.current?.openView(p.id); else setNotice('请先启用插件，或该插件未提供设置页面');
  };

  const books = vault?.notebooks, activeBook = books?.find((b) => b.id === bookId);
  const currentTitle = activeBook?.documents.find((d) => d.id === docId)?.title || activeDoc?.title;
  const targetBook = dialog && 'bookId' in dialog ? books?.find((b) => b.id === dialog.bookId) : undefined;
  const targetDoc = dialog && 'docId' in dialog ? targetBook?.documents.find((d) => d.id === dialog.docId) : undefined;
  const close = () => { if (!busy) { setDialog(null); setMessage(''); } };
  const openResult = (hit?: SearchHit) => {
    if (!hit) return;
    setDialog(null);
    select(hit.notebookId, hit.id, hit.matchInBody ? quick.query.trim() : undefined);
  };
  const menuBtn = (label: string, fn: () => void, Icon = FileText, hint = '', danger = false) => (
    <button key={label} className={danger ? 'danger-text' : ''} onClick={() => { setContext(null); fn(); }}>
      <Icon size={15} /><span>{label}</span>{hint && <kbd>{hint}</kbd>}
    </button>
  );

  const onHomeCreate = useCallback(() => openDialog({ type: 'name', kind: 'book', value: '' }), []);
  const onDocCreate = useCallback(() => openDialog({ type: 'name', kind: 'document', bookId: activeBookRef.current || undefined, value: '' }), []);
  const onTheme = useCallback(() => openDialog({ type: 'theme' }), []);
  const onSync = useCallback(() => openDialog({ type: 'github' }), []);
  const onPlugins = useCallback(() => openDialog({ type: 'plugins' }), []);
  const onTransferOpen = useCallback(() => transfer(), [transfer]);
  const onCollapse = useCallback(() => (compact ? setMobileOpen(false) : setCollapsed(true)), [compact]);
  const onSwitchBooks = useCallback((a: HTMLElement) => showContext('books', a), [showContext]);
  const onHomeMore = useCallback((a: HTMLElement) => showContext('home', a), [showContext]);
  const onBookMenu = useCallback((b: string, a: HTMLElement) => showContext('book', a, b), [showContext]);
  const onDocMenu = useCallback((b: string, d: string | undefined, a: HTMLElement) => showContext('doc', a, b, d), [showContext]);
  const onReorder = useCallback((notebookId: string, documentId: string, targetId: string, after: boolean) => {
    collect();
    setMessage('');
    void mutate({ op: 'reorderDocument', notebookId, documentId, targetId, after }).catch(report);
  }, [collect, mutate, report]);

  if (!books) {
    return (
      <main className="startup">
        <img src="/typepro-logo.png" alt="TypePro" />
        {error ? (<><p role="alert">{error}</p><button className="btn outline" onClick={() => location.reload()}>重新加载</button></>) : <p>正在打开…</p>}
      </main>
    );
  }

  return (
    <div className={`app ${native && !/Android/i.test(navigator.userAgent) ? 'native-mac' : ''} ${view === 'home' ? 'home-view' : ''}`}
      style={{ '--sidebar-w': `${width}px`, '--plugin-sidebar-preferred-w': `${pluginSidebar.width}px` } as CSSProperties}>
      {view === 'plugin' && pluginPage ? (
        <PluginSurface host={host.current} view={pluginPage} page onBack={() => closePluginView(pluginPage.id)} />
      ) : view !== 'editor' ? (
        <Home actions={<PluginActions host={host.current} commands={commands} location="home.toolbar" onError={report} />}
          extensions={homeWidgets.map((w) => <PluginSurface key={w.id} host={host.current} view={w} />)}
          notebooks={books} onOpen={select} onSearch={search} onCreate={onHomeCreate} onMenu={onBookMenu} onTheme={onTheme}
          onTransfer={onTransferOpen} onSync={onSync} syncLabel={syncLabel} onMore={onHomeMore} />
      ) : (
        <div className={`workspace ${collapsed ? 'collapsed' : ''} ${mobileOpen ? 'mobile-open' : ''} ${sidebarVisible ? 'plugin-sidebar-open' : ''}`}>
          <button className="mobile-scrim" aria-label="关闭目录" onClick={() => setMobileOpen(false)} />
          <Sidebar notebooks={books} bookId={bookId} documentId={docId} hidden={(mobile && sidebarVisible) || (compact ? !mobileOpen : collapsed)}
            width={width} onHome={goHome} onCollapse={onCollapse} onSelect={select} onCreate={onDocCreate} onSwitch={onSwitchBooks}
            onMenu={onDocMenu} onReorder={onReorder} onTransfer={onTransferOpen} onPlugins={onPlugins} onSync={onSync} syncLabel={syncLabel} onResize={setWidth} />
          <main className="editor-main" inert={mobile && sidebarVisible} onClick={followLink}>
            <header className="editor-header" data-tauri-drag-region>
              <button className="icon-button open-sidebar" aria-label="展开目录" title="展开目录 · ⌘ ⇧ L" onClick={() => (compact ? setMobileOpen(true) : setCollapsed(false))}><PanelLeft size={18} /></button>
              <div className="breadcrumb" data-tauri-drag-region>
                {(compact || collapsed) && activeBook && <NotebookCover cover={activeBook.cover} className="tp-book-avatar" />}
                {currentTitle && <><span className="book-crumb" title={activeBook?.name}>{activeBook?.name}</span><span className="sep">/</span></>}
                <b title={currentTitle || activeBook?.name}>{currentTitle || activeBook?.name}</b>
              </div>
              {activeDoc && (
                <div className="mode-switcher" role="group" aria-label="编辑模式">
                  {MODES.map(([m, label, title, Icon]) => (
                    <button key={m} type="button" className={`mode-switch-btn ${mode === m ? 'is-active' : ''}`} aria-pressed={mode === m} title={title} onClick={() => changeMode(m)}>
                      <Icon size={14} /><span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="header-actions">
                <PluginSidebarActions views={sidebarViews} state={pluginSidebar} onToggle={togglePluginSidebar} />
                {activeDoc && <PluginActions host={host.current} commands={commands} location="editor.toolbar" onError={report} />}
                <button className="icon-button theme-top" aria-label="外观" onClick={onTheme}><Palette size={18} /></button>
                <button className="icon-button" aria-label={docId ? '文档操作' : '笔记操作'} onClick={(e) => showContext('doc', e.currentTarget, bookId || undefined, docId || undefined)}><MoreHorizontal size={19} /></button>
              </div>
            </header>
            <div className="editor-and-panels">
              {activeDoc ? (
                <Suspense fallback={<section className="empty-state"><p role="status">正在打开编辑器…</p></section>}>
                  <MarkdownEditor key={activeDoc.id} documentId={activeDoc.id} markdown={activeDoc.markdown} mode={mode} theme={resolvedTheme}
                    documentTools={
                      <div className={`document-tools ${outlineOpen ? 'outline-open' : ''}`}>
                        <button ref={outlineToggleRef} className={`icon-button outline-toggle ${outlineOpen ? 'is-active' : ''}`} aria-label={outlineOpen ? '收起大纲' : '展开大纲'} title={outlineOpen ? '收起大纲 · ⌘ ⌃ 1' : '展开大纲 · ⌘ ⌃ 1'} aria-controls="document-outline" aria-expanded={outlineOpen} onClick={() => setOutlineOpen((v) => !v)}><ListTree size={17} /></button>
                      </div>
                    }
                    documentOutline={outlineOpen ? <Outline key={activeDoc.id} headings={headings} activeId={activeHeadingId} onJump={(id) => editor.current?.scrollToHeading(id)} /> : null}
                    trackEdits={host.current?.hasDocumentSubscribers() || false}
                    onChange={(md, edit) => writeDocument(activeDoc.id, md, edit)}
                    onReady={(api) => {
                      editor.current = api;
                      if (!api) return;
                      setHeadings(api.getHeadings());
                      const pending = openingBodyTerm.current;
                      openingBodyTerm.current = null;
                      if (pending?.id === api.documentId) api.findBodyText(pending.query);
                    }}
                    onHeadingsChange={setHeadings} onActiveHeadingChange={setActiveHeadingId} onError={report} saveAsset={saveAsset} resolveAsset={resolveAssetUrl} />
                </Suspense>
              ) : docId && failedDoc === docId ? (
                <section className="empty-state"><p role="alert">文档读取失败</p><button className="btn outline" onClick={() => { setMessage(''); setFailedDoc(null); }}>重试</button></section>
              ) : docId ? (
                <section className="empty-state"><p role="status">正在读取文档…</p></section>
              ) : (
                <section className="empty-state">
                  <div className="empty-mark"><FileText size={28} /></div>
                  <h2>还没有文档</h2><p>写下这一页的第一句话。</p>
                  <button className="btn primary" onClick={onDocCreate}><Plus size={16} />新建文档</button>
                </section>
              )}
            </div>
            <footer className={`editor-status ${status === 'error' ? 'error' : ''}`} role="status">
              {activeDoc && status === 'saved' && <><CheckCircle2 size={13} /><span>已保存</span></>}
              {status === 'saving' && <span>保存中…</span>}
              {status === 'error' && <span>保存失败</span>}
              {status === 'error' && <button className="retry" onClick={() => void persist().catch(report)}>重试</button>}
              <button className="retry" onClick={onSync} title="GitHub 同步">{syncLabel}</button>
              {activeDoc && <span className="word-count">{visibleWords} 字</span>}
            </footer>
          </main>
          <PluginSidebar host={host.current} views={sidebarViews} state={pluginSidebar} mobile={mobile} onClose={closePluginSidebar} onResize={(w) => setPluginSidebar((p) => ({ ...p, width: w }))} />
        </div>
      )}

      {context && (
        <div className="context-menu" ref={contextRef} role="menu" style={{ left: context.x, top: context.y, maxHeight: innerHeight - context.y - 10 }}>
          {context.kind === 'home' ? (
            <>
              {menuBtn('快速打开', () => openDialog({ type: 'quick-open' }), Search, shortcutHint('quick-open'))}
              {menuBtn('外观', onTheme, Palette, shortcutHint('theme'))}
              {menuBtn('插件', onPlugins, Puzzle)}
              {menuBtn('GitHub 同步', onSync, GitBranch)}
              {menuBtn('导入 / 导出', onTransferOpen, ArrowDownUp)}
              {menuBtn('键盘快捷键', () => openDialog({ type: 'shortcuts' }), Keyboard, shortcutHint('shortcuts'))}
              {commands.filter((c) => c.locations.includes('app.menu')).map((c) => menuBtn(c.label, () => void host.current?.runCommand(c.id).catch(report), Puzzle))}
              {menuBtn('关于 TypePro', () => openDialog({ type: 'about' }), Info)}
            </>
          ) : context.kind === 'books' ? (
            <>
              {books.map((b) => (
                <button key={b.id} title={b.name} aria-current={b.id === bookId || undefined}
                  onClick={() => b.id === bookId ? setContext(null) : select(b.id)}>
                  <NotebookCover cover={b.cover} className="tp-book-avatar" /><span>{b.name}</span>{b.id === bookId && <Check size={15} />}
                </button>
              ))}
              {allowLocations && bookId && menuBtn('当前笔记存储目录', () => { collect(); setLocationId(bookId); }, FolderOpen)}
              <hr />
              {menuBtn('全部笔记', goHome, HomeIcon)}
            </>
          ) : (
            <>
              {context.kind === 'book'
                ? menuBtn('打开笔记', () => select(context.bookId!), BookOpen)
                : menuBtn('新建文档', () => openDialog({ type: 'name', kind: 'document', bookId: context.bookId, value: '' }), Plus, shortcutHint('new'))}
              {menuBtn('重命名', () => {
                const b = books.find((n) => n.id === context.bookId);
                openDialog({ type: 'name', kind: context.docId ? 'rename-document' : 'rename-book', bookId: context.bookId, docId: context.docId, value: context.docId ? b?.documents.find((d) => d.id === context.docId)?.title || '' : b?.name || '' });
              })}
              {!context.docId && allowLocations && context.bookId && menuBtn('存储目录', () => { collect(); setLocationId(context.bookId!); }, FolderOpen)}
              {!context.docId && menuBtn('设置封面', () => openDialog({ type: 'cover', bookId: context.bookId! }), BookOpen)}
              {context.docId && books.length > 1 && menuBtn('移动到…', () => openDialog({ type: 'move', bookId: context.bookId!, docId: context.docId! }), FolderOpen)}
              {menuBtn(context.docId ? '导出文档' : '导出笔记', () => transfer('export', context.bookId, context.docId), Upload)}
              {context.kind === 'doc' && (
                <>
                  <hr />
                  {activeDoc && context.docId === activeDoc.id && (
                    <>
                      {menuBtn('页内查找', () => editor.current?.executeCommand('find'), Search, '⌘ F')}
                      {menuBtn(mode === 'source' ? '返回编辑视图' : 'Markdown 源码', () => changeMode(modeRef.current === 'source' ? 'edit' : 'source'), Code2, shortcutHint('toggle-source'))}
                    </>
                  )}
                  {menuBtn('快速打开', () => openDialog({ type: 'quick-open' }), Search, shortcutHint('quick-open'))}
                  {menuBtn('外观', onTheme, Palette, shortcutHint('theme'))}
                  {menuBtn('键盘快捷键', () => openDialog({ type: 'shortcuts' }), Keyboard, shortcutHint('shortcuts'))}
                  {menuBtn('关于 TypePro', () => openDialog({ type: 'about' }), Info)}
                  {activeDoc && context.docId === activeDoc.id && commands.map((c) => menuBtn(c.label, () => void host.current?.runCommand(c.id).catch(report), Puzzle))}
                </>
              )}
              <hr />
              {menuBtn(context.docId ? '删除文档' : '删除笔记', () => openDialog({ type: 'delete', bookId: context.bookId!, docId: context.docId }), Trash2, '', true)}
            </>
          )}
        </div>
      )}

      <AppUpdateNotice updates={appUpdates} onDetails={() => openDialog({ type: 'about' })} />
      {!dialog && (message || error) && (
        <div className="error-toast" role="alert">
          <span>{message || error}</span>
          {message && <button className="icon-button" aria-label="关闭错误提示" onClick={() => setMessage('')}><X size={16} /></button>}
        </div>
      )}
      {notice && <div className="toast" role="status"><CheckCircle2 size={15} />{notice}</div>}

      {dialog && (
        <Modal title={dialogTitle(dialog)} onClose={close} wide={WIDE_DIALOGS.has(dialog.type)}>
          {(message || error) && <p className="tp-field-error" role="alert">{message || error}</p>}
          <Suspense fallback={<p className="muted">载入中…</p>}>
            {dialog.type === 'theme' && <ThemeSettings settings={settings} onChange={updateSettings} onReset={resetSettings} onClose={close} />}
            {dialog.type === 'github' && <GithubSync state={github.state} {...github.callbacks} onClose={close} />}
            {dialog.type === 'about' && <About onClose={close} updates={appUpdates} />}
            {dialog.type === 'shortcuts' && <><Shortcuts /><div className="form-actions"><button className="btn primary" onClick={close}>完成</button></div></>}
            {dialog.type === 'plugins' && <PluginManager plugins={vault.plugins} onChange={(next) => changePlugins(next)} onOpenSettings={(id) => { setDialog(null); openPluginSettings(id); }} onImport={() => pickFile(true)} />}
          </Suspense>

          {dialog.type === 'quick-open' && (
            <>
              <label className="search-box">
                <Search size={16} />
                <input autoFocus aria-label="搜索文档" placeholder="搜索文档标题或正文…" value={quick.query}
                  onChange={(e) => setQuick({ query: e.target.value, index: 0 })}
                  onCompositionStart={() => dialogIme.current.onCompositionStart()} onCompositionEnd={(e) => dialogIme.current.onCompositionEnd(e.timeStamp)}
                  onKeyUp={(e) => dialogIme.current.onKeyUp(e.nativeEvent)} onBlur={() => { dialogIme.current.onBlur(); quickSearch.cancelSubmit(); }}
                  onKeyDown={(e) => {
                    if (dialogIme.current.handleKeyDown(e.nativeEvent) !== 'allow') return;
                    const count = quickSearch.hits.length;
                    if (count && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                      e.preventDefault();
                      const step = e.key === 'ArrowDown' ? 1 : -1;
                      setQuick((q) => ({ ...q, index: (q.index + step + count) % count }));
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      quickSearch.submit(hits => openResult(hits[quick.index]));
                    }
                  }} />
              </label>
              <div className="quick-results">
                {quickSearch.hits.length ? quickSearch.hits.map((hit, idx) => (
                  <button className={`quick-result ${idx === quick.index ? 'is-selected' : ''}`} key={hit.id}
                    ref={idx === quick.index ? selectedResult : null} onClick={() => openResult(hit)}>
                    <FileText size={16} />
                    <span><strong>{hit.title}</strong><small>{hit.notebook}{hit.snippet ? ` · ${hit.snippet}` : ''}</small></span>
                  </button>
                )) : <p className="muted" role="status">{quickSearch.pending ? '正在搜索…' : quickSearch.error ? `搜索失败，${quickSearch.error}` : '没有找到文档'}</p>}
              </div>
            </>
          )}

          {dialog.type === 'name' && (
            <form onSubmit={submitName}>
              <label className="field" htmlFor="name-input">{dialog.kind.includes('book') ? '笔记名称' : '文档名称'}</label>
              <input className="field-input" id="name-input" name="name" defaultValue={dialog.value} autoFocus required maxLength={120} autoComplete="off" placeholder={dialog.kind.includes('book') ? '给笔记起个名字' : '文档标题'} />
              {dialog.kind === 'book' && (<><CoverPicker uploading={busy || uploadingCover} value={cover} onChange={setCover} onUpload={uploadCover} />{allowLocations && <NotebookDirectoryField value={newLocation} onChange={setNewLocation} disabled={busy} />}</>)}
              <div className="form-actions"><button className="btn outline" type="button" onClick={close} disabled={busy}>取消</button><button className="btn primary" disabled={busy || (dialog.kind === 'book' && uploadingCover)}>{dialog.kind.includes('rename') ? '保存' : '创建'}</button></div>
            </form>
          )}

          {dialog.type === 'cover' && (
            <>
              <CoverPicker key={dialog.bookId} uploading={busy || uploadingCover} value={cover} onChange={setCover} onUpload={uploadCover} />
              <div className="form-actions"><button className="btn outline" disabled={busy} onClick={close}>取消</button><button className="btn primary" disabled={busy || uploadingCover} onClick={() => void run(async () => { await mutate({ op: 'setCover', notebookId: dialog.bookId, cover: cover || null }); setDialog(null); })}>保存</button></div>
            </>
          )}

          {dialog.type === 'delete' && (
            <>
              <div className="delete-icon"><Trash2 size={20} /></div>
              <p className="dialog-copy">删除「{targetDoc?.title || targetBook?.name}」？</p>
              <p className="muted">{dialog.docId ? '删除后无法恢复。' : `其中 ${targetBook?.documents.length || 0} 篇文档将一并删除。`}</p>
              <div className="form-actions"><button className="btn outline" disabled={busy} onClick={close}>取消</button><button className="btn danger" disabled={busy} onClick={() => void remove()}>删除</button></div>
            </>
          )}

          {dialog.type === 'move' && (
            <form onSubmit={move}>
              <label className="field">选择目标笔记</label>
              {books.filter((b) => b.id !== dialog.bookId).map((b, i) => (
                <label className="move-option" key={b.id}><input type="radio" name="notebook" value={b.id} defaultChecked={i === 0} /><NotebookCover cover={b.cover} className="tp-book-avatar" />{b.name}</label>
              ))}
              <div className="form-actions"><button className="btn outline" type="button" disabled={busy} onClick={close}>取消</button><button className="btn primary" disabled={busy}>移动</button></div>
            </form>
          )}

          {dialog.type === 'transfer' && (
            <>
              <div className="dialog-tabs">
                <button disabled={busy} className={transferState.tab === 'import' ? 'active' : ''} onClick={() => setTransferState((s) => ({ ...s, tab: 'import' }))}>导入</button>
                <button disabled={busy} className={transferState.tab === 'export' ? 'active' : ''} onClick={() => setTransferState((s) => ({ ...s, tab: 'export' }))}>导出</button>
              </div>
              {transferState.tab === 'import' ? (
                <div className="transfer-pane">
                  {targetBook && <p className="muted">Markdown 文档将导入「{targetBook.name}」</p>}
                  <button className="btn outline" type="button" disabled={busy} onClick={() => void pickFile(false).then((file) => { if (file) setTransferState((s) => ({ ...s, file })); }).catch(report)}>选择 .md 或笔记 .zip 文件</button>
                  {transferState.file && <p className="muted">已选择：{transferState.file.name}</p>}
                  <div className="form-actions"><button className="btn outline" onClick={close} disabled={busy}>取消</button><button className="btn primary" disabled={busy || !transferState.file} onClick={() => void importNotes()}>开始导入</button></div>
                </div>
              ) : (
                <div className="transfer-pane">
                  <label className="field">导出范围</label>
                  <select className="field-input" disabled={busy} value={transferState.scope} onChange={(e) => setTransferState((s) => ({ ...s, scope: e.target.value, format: 'zip' }))}>
                    <option value="all">全部笔记</option>
                    {targetBook && <option value="book">笔记 · {targetBook.name}</option>}
                    {targetDoc && <option value="document">文档 · {targetDoc.title}</option>}
                  </select>
                  <label className="field">格式</label>
                  <select className="field-input" disabled={busy} value={transferState.format} onChange={(e) => setTransferState((s) => ({ ...s, format: e.target.value }))}>
                    <option value="zip">便携 ZIP（含图片附件）</option>
                    {transferState.scope === 'document' && <option value="md">纯 Markdown (.md)</option>}
                  </select>
                  <div className="form-actions"><button className="btn outline" onClick={close} disabled={busy}>取消</button><button className="btn primary" disabled={busy} onClick={() => void exportNotes()}>导出</button></div>
                </div>
              )}
            </>
          )}
        </Modal>
      )}

      {locationId && books.find((b) => b.id === locationId) && (
        <NotebookLocations notebook={books.find((b) => b.id === locationId)!} onClose={() => setLocationId(null)} onMigrate={migrateLocation} />
      )}
      {pluginDialog}
    </div>
  );
}
