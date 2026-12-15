import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Trash2, X } from 'lucide-react';
import { Fragment, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, type SelectionBookmark } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { EditorMode } from '../lib/types';
import { mountCodeEditor, type CodeEditorHandle } from './CodeMirrorEditor';
import EditorToolbar, { TableDialog, trapDialogKeys, type ToolbarActiveState } from './EditorToolbar';
import FindBar from './FindBar';
import SlashMenu from './SlashMenu';
import { changeSourceFormat, parseSourceHeadings, type EditorCommand } from './commands';
import { docPlainText, extractHeadings, parseClipboardText, parseMarkdown, serializeMarkdown, serializeSliceMarkdown, type EditorHeading } from './markdown';
import { buildNodeViews } from './nodeviews';
import { buildEditorPlugins, deleteBlockAt, executeEditorCommand, findPluginKey, computeMatches, inspectToolbarState, moveBlockByStep, moveBlockToIndex, nextMatchIndex, replaceFindMatches } from './plugins';
import { paragraphAtBoundary } from './paragraph-boundary';
import { sanitizeLinkHref } from './schema';
import './editor.css';

const FlowDesigner = lazy(() => import('../flow/FlowDesigner'));

export type { EditorHeading };
export interface EditorHandle {
  readonly documentId: string;
  insertText(text: string): void;
  focus(): void;
  prepareModeChange(): void;
  loadMarkdown(markdown: string): void;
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
  onReady?: (api: EditorHandle | null) => void;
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

export default function MarkdownEditor(props: MarkdownEditorProps) {
  const propsRef = useRef(props); propsRef.current = props;
  const pmMountRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const sourceMountRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sourceCmRef = useRef<CodeEditorHandle | null>(null);
  const uploads = useRef(new Set<{ bookmark: SelectionBookmark }>());
  const sourceHits = useRef<{ from: number; to: number }[]>([]);
  const rawMarkdownRef = useRef(props.markdown);
  const loadedMarkdownRef = useRef(props.markdown);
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
  const findRef = useRef(find);
  findRef.current = find;
  const scrollRatio = useRef<number | null>(null);

  const syncHeadings = (next: EditorHeading[]) => {
    const prev = headingsRef.current;
    if (prev.length === next.length && prev.every((h, i) => h.text === next[i].text && h.level === next[i].level)) return;
    headingsRef.current = next;
    propsRef.current.onHeadingsChange?.(next);
  };

  const currentMarkdown = () => {
    if (!dirtyRef.current) return rawMarkdownRef.current;
    return viewRef.current ? serializeMarkdown(viewRef.current.state.doc) : rawMarkdownRef.current;
  };

  // A close or save can collect the editor again before React commits new props.
  const loadMarkdown = (markdown: string) => {
    const view = viewRef.current;
    if (!view || !pluginsRef.current) return;
    loadedMarkdownRef.current = markdown;
    if (markdown === currentMarkdown()) return;
    clearTimeout(changeTimer.current);
    uploads.current.clear();
    const doc = parseMarkdown(markdown);
    sourceCmRef.current?.setValue(markdown);
    rawMarkdownRef.current = markdown;
    dirtyRef.current = false;
    prevPlainRef.current = docPlainText(doc);
    view.updateState(EditorState.create({ doc, plugins: pluginsRef.current }));
    docListenersRef.current.forEach((fn) => fn(doc));
    syncHeadings(sourceCmRef.current ? parseSourceHeadings(markdown) : extractHeadings(doc));
    setBlockHandle(null); setSlash(null);
  };

  const emitChange = (view: EditorView, history?: 'undo' | 'redo') => {
    const md = serializeMarkdown(view.state.doc);
    rawMarkdownRef.current = md;
    dirtyRef.current = false;
    const edit = propsRef.current.trackEdits
      ? (() => { const afterPlain = docPlainText(view.state.doc); const e = { beforePlain: prevPlainRef.current, afterPlain, history }; prevPlainRef.current = afterPlain; return e; })()
      : undefined;
    propsRef.current.onChange(md, edit);
    syncHeadings(extractHeadings(view.state.doc));
  };

  const openFind = (replace: boolean, initialQuery?: string) => {
    setSlash(null);
    setFind((f) => ({ ...f, open: true, replace: replace && propsRef.current.mode !== 'read', query: initialQuery ?? f.query }));
  };

  const uploadImages = (v: EditorView, fileList?: FileList | null, drop?: DragEvent, useFilename = false) => {
    if (!v.editable) return false;
    const files = [...(fileList || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return false;
    const hit = drop && v.posAtCoords({ left: drop.clientX, top: drop.clientY });
    const selection = hit ? TextSelection.near(v.state.doc.resolve(hit.pos)) : v.state.selection;
    const upload = { bookmark: selection.getBookmark() };
    uploads.current.add(upload);
    void Promise.all(files.map((f) => propsRef.current.saveAsset(f)))
      .then((assets) => {
        if (!uploads.current.has(upload) || viewRef.current !== v || !v.editable || propsRef.current.mode !== 'edit') return;
        let target = upload.bookmark.resolve(v.state.doc);
        // Never replace new typing that landed inside the original selection during upload.
        if (!target.empty && !target.content().eq(selection.content())) target = TextSelection.near(target.$to);
        const images = assets.map((a, i) => v.state.schema.nodes.image.create({ src: a.path, alt: useFilename ? files[i].name : '' }));
        const tr = v.state.tr;
        const slice = new Slice(Fragment.fromArray(images), 0, 0);
        if (target.eq(v.state.selection)) tr.replaceSelection(slice);
        else tr.replaceRange(target.from, target.to, slice);
        v.dispatch(tr);
      })
      .catch((e) => { if (uploads.current.has(upload)) propsRef.current.onError?.(String(e)); })
      .finally(() => uploads.current.delete(upload));
    return true;
  };

  const runCommand = (id: string) => {
    if (id === 'find' || id === 'replace') return openFind(id === 'replace');
    if (propsRef.current.mode === 'source') {
      const cm = sourceCmRef.current;
      if (!cm) return;
      const val = cm.getValue(), { from, to } = cm.getSelectionRange();
      const changed = changeSourceFormat(val, from, to, id);
      if (changed) {
        cm.replaceRange(0, val.length, changed.text);
        cm.selectRange(changed.start, changed.end);
      }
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
        const top = info.rect.top - box.top + surfaceRef.current.scrollTop + 4;
        const left = Math.max(4, info.rect.left - box.left - 28);
        setBlockHandle((p) => p?.pos === info.pos && p.top === top && p.left === left
          ? p : { pos: info.pos, top, left, menuOpen: p?.pos === info.pos && p.menuOpen });
      },
    });
    pluginsRef.current = plugins;

    const doc = parseMarkdown(propsRef.current.markdown);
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
      handleDrop: (v, e) => uploadImages(v, e.dataTransfer?.files, e) && (e.preventDefault(), true),
      dispatchTransaction(tr) {
        const { state: nextState, transactions } = view.state.applyTransaction(tr);
        for (const upload of uploads.current) {
          for (const step of transactions) upload.bookmark = upload.bookmark.map(step.mapping);
        }
        view.updateState(nextState);
        const tb = inspectToolbarState(nextState);
        setToolbar((prev) => prev.heading === tb.heading && prev.fontFamily === tb.fontFamily && prev.bold === tb.bold &&
          prev.italic === tb.italic && prev.strike === tb.strike && prev.list === tb.list ? prev : tb);
        setInTable(tb.inTable);
        const fs = findPluginKey.getState(nextState);
        if (fs && !sourceCmRef.current) setFind((f) => (f.total === fs.matches.length && f.index === fs.index ? f : { ...f, total: fs.matches.length, index: fs.index }));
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
      documentId: propsRef.current.documentId,
      insertText(text) {
        if (propsRef.current.mode === 'source' && sourceCmRef.current) return sourceCmRef.current.insertText(text);
        if (!view.editable) return;
        const parsed = parseMarkdown(text);
        if (parsed.childCount === 1 && parsed.firstChild?.type.name === 'paragraph') {
          view.dispatch(view.state.tr.replaceSelection(new Slice(parsed.firstChild.content, 0, 0)));
        } else {
          view.dispatch(view.state.tr.replaceSelection(new Slice(parsed.content, 0, 0)));
        }
      },
      focus: () => (propsRef.current.mode === 'source' ? sourceCmRef.current?.focus() : view.focus()),
      prepareModeChange: () => {
        const surface = surfaceRef.current;
        if (surface) scrollRatio.current = surface.scrollTop / Math.max(1, surface.scrollHeight - surface.clientHeight);
        clearTimeout(changeTimer.current);
        if (dirtyRef.current) emitChange(view);
      },
      getValue: currentMarkdown,
      loadMarkdown,
      getSelection: () => propsRef.current.mode === 'source' ? (sourceCmRef.current?.getSelection() || '') : view.state.doc.textBetween(view.state.selection.from, view.state.selection.to, '\n'),
      executeCommand: runCommand,
      findBodyText: (q) => openFind(false, q),
      getHeadings: () => headingsRef.current,
      scrollToHeading: (id) => {
        const idx = Number(id.replace('heading-', ''));
        if (!Number.isInteger(idx)) return;
        const cm = sourceCmRef.current;
        if (cm) {
          const offset = parseSourceHeadings(cm.getValue())[idx]?.offset;
          if (offset !== undefined) {
            cm.selectRange(offset, offset);
            propsRef.current.onActiveHeadingChange?.(id);
          }
        } else mount.querySelectorAll('h1,h2,h3,h4,h5,h6')[idx]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    });
    return () => {
      clearTimeout(changeTimer.current);
      uploads.current.clear();
      propsRef.current.onReady?.(null);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (props.markdown !== loadedMarkdownRef.current) loadMarkdown(props.markdown);
  }, [props.markdown]);

  useEffect(() => {
    const view = viewRef.current;
    setSlash(null);
    if (props.mode !== 'edit') uploads.current.clear();
    if (view && props.mode !== 'source') {
      const editable = props.mode === 'edit';
      view.setProps({ editable: () => editable });
      editableListenersRef.current.forEach((fn) => fn(editable));
      syncHeadings(extractHeadings(view.state.doc));
      return;
    }
    const host = sourceMountRef.current;
    if (!host || !view) return;
    const initial = currentMarkdown();
    let sourceEdited = false;
    const cm = mountCodeEditor(host, {
      value: initial, language: 'markdown', lineWrapping: true, onFormatError: props.onError,
      onChange(next) {
        sourceEdited = true;
        rawMarkdownRef.current = next;
        propsRef.current.onChange(next);
        syncHeadings(parseSourceHeadings(next));
        const f = findRef.current;
        if (f.open) {
          sourceHits.current = computeMatches(next, f.query, f.caseSensitive);
          const total = sourceHits.current.length;
          setFind((prev) => ({ ...prev, total, index: Math.min(prev.index, Math.max(0, total - 1)) }));
        }
      },
    });
    sourceCmRef.current = cm;
    syncHeadings(parseSourceHeadings(initial));
    return () => {
      cm.destroy(); sourceCmRef.current = null;
      if (viewRef.current === view && sourceEdited) {
        const doc = parseMarkdown(rawMarkdownRef.current);
        prevPlainRef.current = docPlainText(doc);
        view.updateState(EditorState.create({ doc, plugins: pluginsRef.current! }));
        docListenersRef.current.forEach((fn) => fn(doc));
      }
    };
  }, [props.mode]);

  useEffect(() => {
    const surface = surfaceRef.current, ratio = scrollRatio.current;
    scrollRatio.current = null;
    if (!surface || ratio === null || (find.open && find.query)) return;
    const frame = requestAnimationFrame(() => { surface.scrollTop = ratio * (surface.scrollHeight - surface.clientHeight); });
    return () => cancelAnimationFrame(frame);
  }, [props.mode]);

  useEffect(() => {
    const view = viewRef.current, cm = sourceCmRef.current;
    const query = find.open ? find.query : '';
    if (cm) {
      const hits = computeMatches(cm.getValue(), query, find.caseSensitive);
      sourceHits.current = hits;
      setFind((f) => ({ ...f, index: 0, total: hits.length }));
      if (hits.length) cm.selectRange(hits[0].from, hits[0].to);
    } else if (view) {
      view.dispatch(view.state.tr.setMeta(findPluginKey, { query, caseSensitive: find.caseSensitive, index: 0 }));
      if (query) view.dom.querySelector('.tp-find-hit.is-current')?.scrollIntoView({ block: 'nearest' });
    }
  }, [find.open, find.query, find.caseSensitive, props.mode, props.markdown]);

  const stepFind = (delta: 1 | -1) => {
    const cm = sourceCmRef.current;
    if (cm) {
      const hits = sourceHits.current;
      if (!hits.length) return;
      const index = (find.index + delta + hits.length) % hits.length;
      cm.selectRange(hits[index].from, hits[index].to);
      setFind((f) => ({ ...f, index }));
      return;
    }
    const view = viewRef.current, fs = view && findPluginKey.getState(view.state);
    if (!view || !fs?.matches.length) return;
    const nextIdx = (fs.index + delta + fs.matches.length) % fs.matches.length, hit = fs.matches[nextIdx];
    view.dispatch(view.state.tr.setMeta(findPluginKey, { index: nextIdx }).setSelection(TextSelection.create(view.state.doc, hit.from, hit.to)).scrollIntoView());
  };

  const replaceFind = (all: boolean) => {
    if (props.mode === 'read') return;
    const cm = sourceCmRef.current;
    if (cm) {
      const hits = sourceHits.current;
      const current = hits[find.index];
      if (!current) return;
      cm.replaceMatches(all ? hits : [current], find.replacement);
      const remaining = sourceHits.current;
      if (remaining.length) {
        const end = current.from + find.replacement.length;
        const index = all ? 0 : nextMatchIndex(remaining, end);
        cm.selectRange(remaining[index].from, remaining[index].to);
        setFind((f) => ({ ...f, index }));
      }
      return;
    }
    const view = viewRef.current;
    if (!view?.editable) return;
    const tr = replaceFindMatches(view.state, find.replacement, all);
    if (!tr) return;
    view.dispatch(tr);
    view.dom.querySelector('.tp-find-hit.is-current')?.scrollIntoView({ block: 'nearest' });
  };

  const handleSlashPick = (cmd: EditorCommand) => {
    if (viewRef.current && slash?.from !== undefined && slash?.to !== undefined) {
      viewRef.current.dispatch(viewRef.current.state.tr.delete(slash.from, slash.to));
    }
    setSlash(null); runCommand(cmd.id);
  };

  const handleScroll = () => {
    if (!propsRef.current.documentOutline || sourceCmRef.current || !pmMountRef.current || !surfaceRef.current || !propsRef.current.onActiveHeadingChange) return;
    const top = surfaceRef.current.getBoundingClientRect().top + 96;
    const headings = pmMountRef.current.querySelectorAll('h1,h2,h3,h4,h5,h6');
    let low = 0, high = headings.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (headings[mid].getBoundingClientRect().top <= top) low = mid + 1;
      else high = mid;
    }
    propsRef.current.onActiveHeadingChange(low ? `heading-${low - 1}` : '');
  };

  useEffect(() => {
    if (!props.documentOutline) return;
    const frame = requestAnimationFrame(handleScroll);
    return () => cancelAnimationFrame(frame);
  }, [!!props.documentOutline, props.mode]);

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

  const handleSurfaceDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const view = viewRef.current;
    if (propsRef.current.mode !== 'edit' || !view?.editable) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const pmRoot = pmMountRef.current?.querySelector('.ProseMirror') as HTMLElement | null;
    if (target !== surfaceRef.current && target !== pmMountRef.current && target !== pmRoot) return;
    e.preventDefault();
    const doc = view.state.doc;
    let insertPos = doc.content.size;
    if (pmRoot) {
      const children = Array.from(pmRoot.children) as HTMLElement[];
      let docOffset = 0;
      for (let i = 0; i < children.length && i < doc.childCount; i++) {
        const child = doc.child(i);
        const rect = children[i].getBoundingClientRect();
        if (e.clientY < rect.top) { insertPos = docOffset; break; }
        if (e.clientY <= rect.bottom) return;
        docOffset += child.nodeSize;
      }
    }
    const prev = doc.resolve(insertPos).nodeBefore;
    const tr = paragraphAtBoundary(view.state, insertPos, prev?.type.name === 'paragraph' && !prev.content.size ? -1 : 1, true);
    if (!tr) return;
    view.dispatch(tr);
    view.focus();
  };

  return (
    <section className={`markdown-editor mode-${props.mode}`}>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => {
        if (viewRef.current) uploadImages(viewRef.current, e.target.files, undefined, true);
        e.target.value = '';
      }} />
      {props.mode === 'edit' && (
        <EditorToolbar active={toolbar} onCommand={runCommand} onStyle={(style) => { if (viewRef.current) { executeEditorCommand(viewRef.current, 'style', { style }); viewRef.current.focus(); } }} />
      )}
      <FindBar open={find.open} showReplace={find.replace} canReplace={props.mode !== 'read'} query={find.query} replacement={find.replacement}
        caseSensitive={find.caseSensitive} currentIndex={find.index} total={find.total}
        onQueryChange={(query) => setFind((f) => ({ ...f, query }))} onReplacementChange={(replacement) => setFind((f) => ({ ...f, replacement }))}
        onToggleCase={() => setFind((f) => ({ ...f, caseSensitive: !f.caseSensitive }))} onToggleReplace={() => setFind((f) => ({ ...f, replace: !f.replace }))}
        onStep={stepFind} onReplaceCurrent={() => replaceFind(false)} onReplaceAll={() => replaceFind(true)}
        onClose={() => { setFind((f) => ({ ...f, open: false })); (sourceCmRef.current ?? viewRef.current)?.focus(); }} />
      <div className="editor-body-flex">
        {props.documentTools}
        {props.documentOutline}
        <div ref={surfaceRef} className="editor-surface" onScroll={handleScroll} onDoubleClick={handleSurfaceDoubleClick} onMouseLeave={() => setBlockHandle((p) => (p?.menuOpen ? p : null))}>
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
