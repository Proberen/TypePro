import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Trash2, X } from 'lucide-react';
import { Slice } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { EditorMode } from '../lib/types';
import { mountCodeEditor, type CodeEditorHandle } from './CodeMirrorEditor';
import EditorToolbar, { TableDialog, trapDialogKeys, type ToolbarActiveState } from './EditorToolbar';
import FindBar from './FindBar';
import SlashMenu from './SlashMenu';
import { changeSourceFormat, headingSourceOffsets, type EditorCommand } from './commands';
import { docPlainText, extractHeadings, parseClipboardText, parseMarkdown, serializeMarkdown, serializeSliceMarkdown, type EditorHeading } from './markdown';
import { buildNodeViews } from './nodeviews';
import { buildEditorPlugins, deleteBlockAt, executeEditorCommand, findPluginKey, inspectToolbarState, moveBlockByStep, moveBlockToIndex } from './plugins';
import { sanitizeLinkHref } from './schema';
import './editor.css';

const FlowDesigner = lazy(() => import('../flow/FlowDesigner'));

export type { EditorHeading };
export interface EditorHandle {
  insertText(text: string): void;
  focus(): void;
  prepareModeChange(): void;
  getValue(): string;
  getSelection(): string;
  executeCommand(id: string): void;
  findBodyText(query: string): void;
  getHeadings(): EditorHeading[];
  scrollToHeading(id: string): void;
}

export interface MarkdownEditorProps {
  documentId: string;
  markdown: string;
  mode: EditorMode;
  theme?: 'light' | 'dark';
  onChange: (markdown: string, edit?: { beforePlain: string; afterPlain: string; history?: 'undo' | 'redo' }) => void;
  onReady?: (api: EditorHandle) => void;
  onRequestFindSource?: () => void;
  onHeadingsChange?: (headings: EditorHeading[]) => void;
  onActiveHeadingChange?: (id: string) => void;
  onError?: (error: string) => void;
  saveAsset: (file: File) => Promise<{ path: string; url: string }>;
  resolveAsset: (path: string) => string | Promise<string>;
  documentTools?: ReactNode;
  documentOutline?: ReactNode;
  trackEdits?: boolean;
}

const DEFAULT_ACTIVE: ToolbarActiveState = { heading: 'paragraph', fontFamily: '', bold: false, italic: false, strike: false, list: '' };
const TABLE_ACTIONS: ([string, string, boolean?] | null)[] = [
  ['table-row-before', '上方插行'], ['table-row-after', '下方插行'], ['table-row-del', '删行'], null,
  ['table-col-before', '左侧插列'], ['table-col-after', '右侧插列'], ['table-col-del', '删列'], null,
  ['table-align-left', '左'], ['table-align-center', '中'], ['table-align-right', '右'], null,
  ['table-del', '删表', true],
];

function parseSourceHeadings(markdown: string): EditorHeading[] {
  return headingSourceOffsets(markdown).map((offset, index) => {
    const end = markdown.indexOf('\n', offset);
    const line = markdown.slice(offset, end === -1 ? undefined : end).trim();
    const atx = line.match(/^#{1,6}\s+(.+?)(?:\s+#+\s*)?$/);
    if (atx) return { id: `heading-${index}`, text: atx[1].trim(), level: line.match(/^#+/)![0].length };
    const nextStart = end === -1 ? markdown.length : end + 1;
    const nextEnd = markdown.indexOf('\n', nextStart);
    const nextLine = markdown.slice(nextStart, nextEnd === -1 ? undefined : nextEnd).trim();
    return { id: `heading-${index}`, text: line, level: /^=+/.test(nextLine) ? 1 : 2 };
  });
}

export default function MarkdownEditor(props: MarkdownEditorProps) {
  const propsRef = useRef(props); propsRef.current = props;
  const pmMountRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const sourceMountRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sourceCmRef = useRef<CodeEditorHandle | null>(null);
  const loadedDocId = useRef('');
  const rawMarkdownRef = useRef(props.markdown);
  const dirtyRef = useRef(false);
  const prevPlainRef = useRef('');
  const headingsRef = useRef<EditorHeading[]>([]);
  const changeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pluginsRef = useRef<ReturnType<typeof buildEditorPlugins> | null>(null);
  const editableListenersRef = useRef(new Set<(editable: boolean) => void>());
  const docListenersRef = useRef(new Set<(doc: ReturnType<typeof parseMarkdown>) => void>());
  const dragSuppressClickRef = useRef(false);

  const [toolbar, setToolbar] = useState<ToolbarActiveState>(DEFAULT_ACTIVE);
  const [inTable, setInTable] = useState(false);
  const [slash, setSlash] = useState<{ x: number; y: number; query?: string; from?: number; to?: number } | null>(null);
  const [blockHandle, setBlockHandle] = useState<{ pos: number; top: number; left: number; menuOpen: boolean } | null>(null);
  const [dropGuide, setDropGuide] = useState<{ top: number; index: number } | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const [linkDialog, setLinkDialog] = useState<{ label: string; url: string; error: string } | null>(null);
  const [flow, setFlow] = useState<{ source: string; commit: (next: string) => void } | null>(null);
  const [find, setFind] = useState({ open: false, replace: false, query: '', replacement: '', caseSensitive: false, index: 0, total: 0 });

  const syncHeadings = (next: EditorHeading[]) => {
    const prev = headingsRef.current;
    if (prev.length === next.length && prev.every((h, i) => h.text === next[i].text && h.level === next[i].level)) return;
    headingsRef.current = next;
    propsRef.current.onHeadingsChange?.(next);
  };

  const currentMarkdown = () => {
    if (propsRef.current.mode === 'source' && sourceCmRef.current) return sourceCmRef.current.getValue();
    if (!dirtyRef.current) return rawMarkdownRef.current;
    return viewRef.current ? serializeMarkdown(viewRef.current.state.doc) : rawMarkdownRef.current;
  };

  const emitChange = (view: EditorView, history?: 'undo' | 'redo') => {
    const md = serializeMarkdown(view.state.doc);
    rawMarkdownRef.current = md;
    const edit = propsRef.current.trackEdits
      ? (() => { const afterPlain = docPlainText(view.state.doc); const e = { beforePlain: prevPlainRef.current, afterPlain, history }; prevPlainRef.current = afterPlain; return e; })()
      : undefined;
    propsRef.current.onChange(md, edit);
    syncHeadings(extractHeadings(view.state.doc));
  };

  const openFind = (replace: boolean, initialQuery?: string) =>
    setFind((f) => ({ ...f, open: true, replace: replace && propsRef.current.mode !== 'read', query: initialQuery ?? f.query }));

  const uploadImages = (v: EditorView, fileList?: FileList | null) => {
    if (!v.editable) return false;
    const files = [...(fileList || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return false;
    void Promise.all(files.map((f) => propsRef.current.saveAsset(f)))
      .then((assets) => { for (const a of assets) executeEditorCommand(v, 'image-insert', { url: a.path, label: '' }); })
      .catch((e) => propsRef.current.onError?.(String(e)));
    return true;
  };

  const runCommand = (id: string) => {
    if (id === 'find' || id === 'replace') return openFind(id === 'replace');
    if (propsRef.current.mode === 'source') {
      const cm = sourceCmRef.current;
      if (!cm) return;
      const val = cm.getValue(), sel = cm.getSelection(), idx = val.indexOf(sel);
      const changed = changeSourceFormat(val, idx >= 0 ? idx : val.length, idx >= 0 ? idx + sel.length : val.length, id);
      if (changed) cm.setValue(changed.text);
      return;
    }
    const view = viewRef.current;
    if (!view?.editable) return;
    if (id === 'table') return setTableOpen(true);
    if (id === 'link') return setLinkDialog({ label: view.state.doc.textBetween(view.state.selection.from, view.state.selection.to), url: '', error: '' });
    if (id === 'image') return fileRef.current?.click();
    if (id === 'slash') { const c = view.coordsAtPos(view.state.selection.from); return setSlash({ x: c.left, y: c.bottom + 8 }); }
    executeEditorCommand(view, id);
    view.focus();
  };

  useEffect(() => {
    const mount = pmMountRef.current;
    if (!mount) return;
    const plugins = buildEditorPlugins({
      onShortcutCommand: runCommand,
      onSlashTrigger: (info) => setSlash(info ? { x: info.x, y: info.y, query: info.query, from: info.from, to: info.to } : null),
      onBlockHover: (info) => {
        if (!info || !surfaceRef.current) return;
        const box = surfaceRef.current.getBoundingClientRect();
        setBlockHandle((p) => ({ pos: info.pos, top: info.rect.top - box.top + surfaceRef.current!.scrollTop + 4, left: Math.max(4, info.rect.left - box.left - 28), menuOpen: p?.pos === info.pos ? p.menuOpen : false }));
      },
    });
    pluginsRef.current = plugins;

    const doc = parseMarkdown(propsRef.current.markdown);
    loadedDocId.current = propsRef.current.documentId;
    rawMarkdownRef.current = propsRef.current.markdown;
    dirtyRef.current = false;
    prevPlainRef.current = docPlainText(doc);
    syncHeadings(extractHeadings(doc));

    const view = new EditorView(mount, {
      state: EditorState.create({ doc, plugins }),
      editable: () => propsRef.current.mode === 'edit',
      nodeViews: buildNodeViews({
        getDocumentId: () => propsRef.current.documentId,
        getTheme: () => propsRef.current.theme || 'light',
        resolveAssetUrl: (src) => propsRef.current.resolveAsset(src),
        onOpenFlow: (source, commit) => setFlow({ source, commit }),
        onError: (msg) => propsRef.current.onError?.(msg),
        onEditableChange: (cb) => { editableListenersRef.current.add(cb); return () => editableListenersRef.current.delete(cb); },
        onDocChange: (cb) => { docListenersRef.current.add(cb); return () => docListenersRef.current.delete(cb); },
        scrollToHeading: (idx) => { mount.querySelectorAll('h1,h2,h3,h4,h5,h6')[idx]?.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
      }),
      clipboardTextSerializer: (slice) => serializeSliceMarkdown(slice),
      clipboardTextParser: (text, $context, plain) => parseClipboardText(text, $context, plain),
      handlePaste: (v, e) => uploadImages(v, e.clipboardData?.files) && (e.preventDefault(), true),
      handleDrop: (v, e) => uploadImages(v, e.dataTransfer?.files) && (e.preventDefault(), true),
      dispatchTransaction(tr) {
        const nextState = view.state.apply(tr);
        view.updateState(nextState);
        const tb = inspectToolbarState(nextState);
        setToolbar({ heading: tb.heading, fontFamily: tb.fontFamily, bold: tb.bold, italic: tb.italic, strike: tb.strike, list: tb.list });
        setInTable(tb.inTable);
        const fs = findPluginKey.getState(nextState);
        if (fs) setFind((f) => (f.total === fs.matches.length && f.index === fs.index ? f : { ...f, total: fs.matches.length, index: fs.index }));
        if (tr.docChanged) {
          docListenersRef.current.forEach((fn) => fn(nextState.doc));
          dirtyRef.current = true;
          clearTimeout(changeTimer.current);
          changeTimer.current = setTimeout(() => emitChange(view), 80);
        }
      },
    });
    viewRef.current = view;

    propsRef.current.onReady?.({
      insertText(text) {
        if (propsRef.current.mode === 'source' && sourceCmRef.current) return sourceCmRef.current.setValue(sourceCmRef.current.getValue() + text);
        if (!view.editable) return;
        const parsed = parseMarkdown(text);
        if (parsed.childCount === 1 && parsed.firstChild?.type.name === 'paragraph') {
          view.dispatch(view.state.tr.replaceSelection(new Slice(parsed.firstChild.content, 0, 0)));
        } else {
          view.dispatch(view.state.tr.replaceSelection(new Slice(parsed.content, 0, 0)));
        }
      },
      focus: () => (propsRef.current.mode === 'source' ? sourceCmRef.current?.focus() : view.focus()),
      prepareModeChange: () => { clearTimeout(changeTimer.current); if (dirtyRef.current && propsRef.current.mode !== 'source') emitChange(view); },
      getValue: currentMarkdown,
      getSelection: () => propsRef.current.mode === 'source' ? (sourceCmRef.current?.getSelection() || '') : view.state.doc.textBetween(view.state.selection.from, view.state.selection.to, '\n'),
      executeCommand: runCommand,
      findBodyText: (q) => openFind(false, q),
      getHeadings: () => headingsRef.current,
      scrollToHeading: (id) => {
        const idx = Number(id.replace('heading-', ''));
        if (Number.isInteger(idx)) mount.querySelectorAll('h1,h2,h3,h4,h5,h6')[idx]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    });
    return () => { clearTimeout(changeTimer.current); view.destroy(); viewRef.current = null; };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !pluginsRef.current) return;
    const isNewDoc = loadedDocId.current !== props.documentId;
    if (!isNewDoc && props.markdown === rawMarkdownRef.current) return;
    clearTimeout(changeTimer.current);
    const doc = parseMarkdown(props.markdown);
    loadedDocId.current = props.documentId;
    rawMarkdownRef.current = props.markdown;
    dirtyRef.current = false;
    prevPlainRef.current = docPlainText(doc);
    view.updateState(EditorState.create({ doc, plugins: pluginsRef.current }));
    docListenersRef.current.forEach((fn) => fn(doc));
    syncHeadings(extractHeadings(doc));
    setBlockHandle(null); setSlash(null);
    if (surfaceRef.current && isNewDoc) surfaceRef.current.scrollTop = 0;
  }, [props.documentId, props.markdown]);

  useEffect(() => {
    const view = viewRef.current;
    if (view && props.mode !== 'source') {
      const editable = props.mode === 'edit';
      view.setProps({ editable: () => editable });
      view.updateState(view.state);
      editableListenersRef.current.forEach((fn) => fn(editable));
    }
    if (props.mode !== 'source') { sourceCmRef.current?.destroy(); sourceCmRef.current = null; return; }
    const host = sourceMountRef.current;
    if (!host) return;
    const initial = currentMarkdown();
    const cm = mountCodeEditor(host, {
      value: initial, language: 'markdown', lineWrapping: true, onFormatError: props.onError,
      onChange(next) { rawMarkdownRef.current = next; dirtyRef.current = true; propsRef.current.onChange(next); syncHeadings(parseSourceHeadings(next)); },
    });
    sourceCmRef.current = cm;
    syncHeadings(parseSourceHeadings(initial));
    return () => {
      const latest = cm.getValue();
      cm.destroy(); sourceCmRef.current = null;
      if (view && latest !== serializeMarkdown(view.state.doc)) {
        rawMarkdownRef.current = latest;
        view.updateState(EditorState.create({ doc: parseMarkdown(latest), plugins: pluginsRef.current! }));
      }
    };
  }, [props.mode]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) view.dispatch(view.state.tr.setMeta(findPluginKey, { query: find.open ? find.query : '', caseSensitive: find.caseSensitive, index: 0 }));
  }, [find.open, find.query, find.caseSensitive]);

  const stepFind = (delta: 1 | -1) => {
    const view = viewRef.current, fs = view && findPluginKey.getState(view.state);
    if (!view || !fs?.matches.length) return;
    const nextIdx = (fs.index + delta + fs.matches.length) % fs.matches.length, hit = fs.matches[nextIdx];
    view.dispatch(view.state.tr.setMeta(findPluginKey, { index: nextIdx }).setSelection(TextSelection.create(view.state.doc, hit.from, hit.to)).scrollIntoView());
  };

  const replaceFind = (all: boolean) => {
    const view = viewRef.current, fs = view?.editable ? findPluginKey.getState(view.state) : null;
    if (!view || !fs?.matches.length) return;
    let tr = view.state.tr;
    if (all) for (let i = fs.matches.length - 1; i >= 0; i--) tr = tr.insertText(find.replacement, fs.matches[i].from, fs.matches[i].to);
    else if (fs.matches[fs.index]) tr = tr.insertText(find.replacement, fs.matches[fs.index].from, fs.matches[fs.index].to);
    view.dispatch(tr.scrollIntoView());
  };

  const handleSlashPick = (cmd: EditorCommand) => {
    if (viewRef.current && slash?.from !== undefined && slash?.to !== undefined) {
      viewRef.current.dispatch(viewRef.current.state.tr.delete(slash.from, slash.to));
    }
    setSlash(null); runCommand(cmd.id);
  };

  const handleScroll = () => {
    if (!pmMountRef.current || !surfaceRef.current || !propsRef.current.onActiveHeadingChange) return;
    const top = surfaceRef.current.getBoundingClientRect().top + 96;
    let active = '';
    pmMountRef.current.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((el, i) => { if (el.getBoundingClientRect().top <= top) active = `heading-${i}`; });
    if (active) propsRef.current.onActiveHeadingChange(active);
  };

  const runBlockOp = (op: (state: EditorState, pos: number) => ReturnType<typeof deleteBlockAt>) => {
    const v = viewRef.current;
    if (v && blockHandle) { const tr = op(v.state, blockHandle.pos); if (tr) v.dispatch(tr); }
    setBlockHandle(null);
  };

  const startBlockDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !blockHandle || !viewRef.current || !surfaceRef.current || !pmMountRef.current) return;
    const sourcePos = blockHandle.pos, startY = e.clientY;
    const surface = surfaceRef.current, pmRoot = pmMountRef.current.querySelector('.ProseMirror');
    if (!pmRoot) return;
    let dragging = false;
    let targetIndex = -1;

    const computeDrop = (clientY: number) => {
      const box = surface.getBoundingClientRect();
      const children = Array.from(pmRoot.children) as HTMLElement[];
      if (!children.length) return null;
      for (let i = 0; i < children.length; i++) {
        const r = children[i].getBoundingClientRect();
        if (clientY < r.top + r.height / 2) return { index: i, top: r.top - box.top + surface.scrollTop - 2 };
      }
      const last = children[children.length - 1].getBoundingClientRect();
      return { index: children.length, top: last.bottom - box.top + surface.scrollTop + 2 };
    };

    const onMove = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientY - startY) < 5) return;
      if (!dragging) {
        dragging = true;
        dragSuppressClickRef.current = true;
        setBlockHandle((p) => (p ? { ...p, menuOpen: false } : null));
      }
      const drop = computeDrop(ev.clientY);
      if (drop) { targetIndex = drop.index; setDropGuide(drop); }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDropGuide(null);
      if (dragging && targetIndex >= 0 && viewRef.current) {
        const tr = moveBlockToIndex(viewRef.current.state, sourcePos, targetIndex);
        if (tr) viewRef.current.dispatch(tr.scrollIntoView());
        setBlockHandle(null);
      }
      setTimeout(() => { dragSuppressClickRef.current = false; }, 0);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <section className={`markdown-editor mode-${props.mode}`}>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => {
        const file = e.target.files?.[0]; e.target.value = '';
        if (file && viewRef.current) {
          void props.saveAsset(file).then((a) => viewRef.current && executeEditorCommand(viewRef.current, 'image-insert', { url: a.path, label: file.name })).catch((err) => props.onError?.(String(err)));
        }
      }} />
      {props.mode === 'edit' && (
        <EditorToolbar active={toolbar} onCommand={runCommand} onStyle={(style) => { if (viewRef.current) { executeEditorCommand(viewRef.current, 'style', { style }); viewRef.current.focus(); } }} />
      )}
      <FindBar open={find.open} showReplace={find.replace} canReplace={props.mode === 'edit'} query={find.query} replacement={find.replacement}
        caseSensitive={find.caseSensitive} currentIndex={find.index} total={find.total}
        onQueryChange={(query) => setFind((f) => ({ ...f, query }))} onReplacementChange={(replacement) => setFind((f) => ({ ...f, replacement }))}
        onToggleCase={() => setFind((f) => ({ ...f, caseSensitive: !f.caseSensitive }))} onToggleReplace={() => setFind((f) => ({ ...f, replace: !f.replace }))}
        onStep={stepFind} onReplaceCurrent={() => replaceFind(false)} onReplaceAll={() => replaceFind(true)}
        onClose={() => { setFind((f) => ({ ...f, open: false })); viewRef.current?.focus(); }} />
      <div className="editor-body-flex">
        {props.documentTools}
        {props.documentOutline}
        <div ref={surfaceRef} className="editor-surface" onScroll={handleScroll} onMouseLeave={() => setBlockHandle((p) => (p?.menuOpen ? p : null))}>
          {props.mode === 'edit' && inTable && (
            <div className="tp-table-bar" role="toolbar" aria-label="表格操作" onMouseDown={(e) => e.preventDefault()}>
              {TABLE_ACTIONS.map((a, i) => a ? <button key={a[0]} type="button" className={a[2] ? 'danger-text' : undefined} onClick={() => runCommand(a[0])}>{a[1]}</button> : <span key={i} className="tool-separator" />)}
            </div>
          )}
          {dropGuide && <div className="tp-drop-indicator" style={{ top: dropGuide.top }} />}
          {props.mode === 'edit' && blockHandle && (
            <div className="tp-block-handle" style={{ top: blockHandle.top, left: blockHandle.left }}>
              <button type="button" aria-label="组件操作（点击展开菜单，按住拖动排序）" title="拖动排序，点击打开菜单"
                onPointerDown={startBlockDrag}
                onClick={() => { if (dragSuppressClickRef.current) return; setBlockHandle((p) => (p ? { ...p, menuOpen: !p.menuOpen } : null)); }}><GripVertical size={15} /></button>
              {blockHandle.menuOpen && (
                <div className="tp-block-menu" role="menu">
                  <button type="button" onClick={() => runBlockOp((s, pos) => moveBlockByStep(s, pos, -1))}><ArrowUp size={14} />上移</button>
                  <button type="button" onClick={() => runBlockOp((s, pos) => moveBlockByStep(s, pos, 1))}><ArrowDown size={14} />下移</button>
                  <button type="button" className="danger-text" onClick={() => runBlockOp(deleteBlockAt)}><Trash2 size={14} />删除</button>
                </div>
              )}
            </div>
          )}
          <div ref={pmMountRef} className={`markdown-visual tp-prosemirror-host${props.mode === 'source' ? ' is-hidden' : ''}`} />
          {props.mode === 'source' && <div ref={sourceMountRef} className="markdown-source-host" />}
        </div>
      </div>
      {slash && <SlashMenu x={slash.x} y={slash.y} inlineQuery={slash.query} onCommand={handleSlashPick} onClose={(r) => { setSlash(null); if (r) viewRef.current?.focus(); }} />}
      {tableOpen && <TableDialog onInsert={(tableMd) => { setTableOpen(false); if (viewRef.current) { executeEditorCommand(viewRef.current, 'table-insert', { tableMd }); viewRef.current.focus(); } }} onClose={() => { setTableOpen(false); viewRef.current?.focus(); }} />}
      {linkDialog && (
        <div className="editor-dialog-backdrop">
          <form className="editor-link-dialog" role="dialog" aria-modal="true" aria-label="插入链接"
            onKeyDown={(e) => trapDialogKeys(e, () => setLinkDialog(null))}
            onSubmit={(e) => {
              e.preventDefault();
              const clean = sanitizeLinkHref(linkDialog.url);
              if (!clean) return setLinkDialog({ ...linkDialog, error: '请输入有效的 http/https/mailto 链接' });
              if (viewRef.current) { executeEditorCommand(viewRef.current, 'link-insert', { url: clean, label: linkDialog.label || clean }); viewRef.current.focus(); }
              setLinkDialog(null);
            }}>
            <header><h2>插入链接</h2><button type="button" aria-label="关闭" onClick={() => setLinkDialog(null)}><X size={18} /></button></header>
            <label>显示文字<input autoFocus value={linkDialog.label} onChange={(e) => setLinkDialog({ ...linkDialog, label: e.target.value })} placeholder="链接文字" /></label>
            <label>链接地址<input value={linkDialog.url} onChange={(e) => setLinkDialog({ ...linkDialog, url: e.target.value, error: '' })} placeholder="https://..." /></label>
            {linkDialog.error && <p role="alert">{linkDialog.error}</p>}
            <footer><button type="button" onClick={() => setLinkDialog(null)}>取消</button><button type="submit">插入</button></footer>
          </form>
        </div>
      )}
      {flow && <Suspense fallback={null}><FlowDesigner source={flow.source} onClose={() => setFlow(null)} onSave={(next) => { flow.commit(next); setFlow(null); }} /></Suspense>}
    </section>
  );
}
