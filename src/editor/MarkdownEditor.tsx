import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import FlowDesigner from '../flow/FlowDesigner';
import EditorToolbar, { TableDialog, trapDialogKeys } from './EditorToolbar';
import {
  applySelectedTextStyle,
  clearSelectedTextStyle,
  decorateInlineStyles,
  inspectSelectionStyle,
  PAIR_MARKERS,
  visibleBlockMarkdown,
} from './formatting';
import Vditor from 'vditor';
import type { EditorMode } from '../lib/types';
import { SourceBuffer } from './SourceBuffer';
import { installCodeUndoBridge, restoreAfterEditorLayout, runIRTransaction } from './code-editor-undo';
import { applyBlockOperation } from './block-actions';
import { installBlockControls, type BlockOperation } from './block-controls';
import { installImageResizeControls } from './image-resize';
import { installListEditing } from './list-editing.js';
import { decorateLists, hydrateListHtml, listIndent, setListIndent, stripListMetadata } from './list-markdown.js';
import { decorateResizableImages, persistImageWidth } from './image-dimensions';
import {
  codeBlockText,
  createAssetRenderer,
  disposeEditorCodeBlocks,
  EDITOR_ASSETS,
  enhanceEditor,
  formatEditorCodeBlock,
  getBlockCodeEditor,
  MARKDOWN_OPTIONS,
  renderReading,
  selectedCodeEditor,
  snapshotMarkdown,
  stripCalloutIcons,
  toggleCodeFold,
  unfoldCodeBlock,
  refreshEditorDiagrams,
  retainRemovedCodeBlocks,
} from './rendering';
import {
  changeSourceFormat,
  EDITOR_COMMANDS,
  EDITOR_SHORTCUTS,
  headingSourceOffsets,
  INLINE_MARKERS,
  matchesEditorShortcut,
  type EditorCommand,
} from './commands';
import { captureRichSelection, restoreRichSelection, type RichSelection } from './selection';
import { createIMEGuard, isIMEConfirmEvent } from './ime-guard';
import { installTableControls } from './table-controls';
import { mountCodeEditor, type CodeEditorHandle } from './CodeMirrorEditor';
import { collectDOMMatches, findTextMatches, replaceTextMatches, type DOMSearchTarget } from './find';
import FindBar from './FindBar';
import SlashMenu, { filterSlashCommands } from './SlashMenu';
import 'vditor/dist/index.css';
import './editor.css';
import './image-resize.css';

export interface EditorHeading { id: string; text: string; level: number }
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
  resolveAsset: (path: string) => Promise<string>;
  documentTools?: ReactNode;
  documentOutline?: ReactNode;
  trackEdits?: boolean;
}

const TOOLBAR_COMMANDS: Record<string, string> = { bold: 'bold', italic: 'italic', strike: 'strike', inlinecode: 'inline-code', bullet: 'list', ordered: 'ordered-list', task: 'check', quote: 'quote' };
const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6';
const CALLOUT_TYPES = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'] as const;

function parseSourceHeadings(markdown: string): EditorHeading[] {
  const offsets = headingSourceOffsets(markdown);
  return offsets.map((offset, index) => {
    const lineEnd = markdown.indexOf('\n', offset);
    const line = markdown.slice(offset, lineEnd === -1 ? undefined : lineEnd).trim();
    const atx = line.match(/^#{1,6}\s+(.+?)(?:\s+#+\s*)?$/);
    if (atx) {
      return {
        id: `heading-${index}`,
        text: atx[1].trim(),
        level: line.match(/^#+/)![0].length,
      };
    }
    const nextLineStart = lineEnd === -1 ? markdown.length : lineEnd + 1;
    const nextLineEnd = markdown.indexOf('\n', nextLineStart);
    const nextLine = markdown.slice(nextLineStart, nextLineEnd === -1 ? undefined : nextLineEnd).trim();
    return {
      id: `heading-${index}`,
      text: line,
      level: /^=+/.test(nextLine) ? 1 : 2,
    };
  });
}

export default function MarkdownEditor(props: MarkdownEditorProps) {
  const propsRef = useRef(props);
  propsRef.current = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const sourceMountRef = useRef<HTMLDivElement>(null);
  const sourceEditorRef = useRef<CodeEditorHandle | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Vditor | null>(null);
  const buffer = useRef(new SourceBuffer(props.markdown));
  const alive = useRef(true);
  const imeGuard = useRef(createIMEGuard());
  const historyIntent = useRef<'undo' | 'redo' | undefined>(undefined);
  const previousSource = useRef(props.markdown);
  const plainCache = useRef<{ source: string; text: string } | null>(null);
  const codeCollectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const codeHistoryDirty = useRef(false);
  const blockControls = useRef<ReturnType<typeof installBlockControls> | null>(null);
  const imageControls = useRef<ReturnType<typeof installImageResizeControls> | null>(null);
  const tableControls = useRef<ReturnType<typeof installTableControls> | null>(null);
  const savedSelection = useRef<RichSelection | null>(null);
  const headingsRef = useRef<EditorHeading[]>([]);
  const scrollRatioRef = useRef(0);
  const layoutScroll = useRef<{ purpose: 'mode' | 'find'; cancel(): void } | null>(null);
  const prevModeRef = useRef<EditorMode>(props.mode);
  const slashAnchorRef = useRef<{ block: HTMLElement; node: Text; offset: number } | null>(null);
  const composingIndentRef = useRef<number>(0);
  const scrollSpyFrame = useRef(0);
  const [value, setValue] = useState(props.markdown);
  const [ready, setReady] = useState(false);
  const [readingPage, setReadingPage] = useState<HTMLDivElement | null>(null);
  const [activeStyle, setActiveStyle] = useState<{ fontFamily: string; heading: string }>({ fontFamily: '', heading: 'paragraph' });
  const [slash, setSlash] = useState<{ x: number; y: number; inlineQuery?: string } | null>(null);
  const [linkDialog, setLinkDialog] = useState<{ kind: 'link' | 'image'; label: string; url: string; error: string } | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const [flow, setFlow] = useState<{ source?: string; block: HTMLElement | null } | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findShowReplace, setFindShowReplace] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findReplacement, setFindReplacement] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  const findTargetsRef = useRef<DOMSearchTarget[]>([]);
  const revealedFind = useRef<{ query: string; caseSensitive: boolean } | null>(null);
  const openingFind = useRef<string | undefined>(undefined);

  function getHeadings() {
    const field = editorRef.current?.vditor.ir?.element;
    const headings = (field && !buffer.current.needsRender && propsRef.current.mode !== 'source')
      ? [...field.querySelectorAll<HTMLElement>(HEADING_SELECTOR)].filter(node => !node.closest('[data-render]')).map((node, index) => {
          const clone = node.cloneNode(true) as HTMLElement;
          clone.querySelectorAll('.vditor-ir__marker').forEach(marker => marker.remove());
          return { id: `heading-${index}`, text: (clone.textContent || '').replace(/\u200b/g, '').trim(), level: Number(node.tagName[1]) };
        })
      : parseSourceHeadings(buffer.current.value);
    if (JSON.stringify(headings) !== JSON.stringify(headingsRef.current)) {
      headingsRef.current = headings;
      propsRef.current.onHeadingsChange?.(headings);
    }
    return headingsRef.current;
  }
  function publish() {
    setValue(buffer.current.value);
    const plain = (markdown: string) => {
      if (plainCache.current?.source === markdown) return plainCache.current.text;
      const template = document.createElement('template');
      template.innerHTML = editorRef.current!.vditor.lute.Md2HTML(markdown);
      template.content.querySelectorAll('script,style').forEach(node => node.remove());
      const text = (template.content.textContent || '').replace(/[\u200b\ufeff]/gu, '');
      plainCache.current = { source: markdown, text };
      return text;
    };
    const before = previousSource.current;
    previousSource.current = buffer.current.value;
    propsRef.current.onChange(buffer.current.value, editorRef.current && propsRef.current.trackEdits ? { beforePlain: plain(before), afterPlain: plain(buffer.current.value), history: historyIntent.current } : undefined);
    historyIntent.current = undefined;
    getHeadings();
  }
  function collect(inputMarkdown?: string) {
    clearTimeout(codeCollectTimer.current);
    const editor = editorRef.current;
    if (!imeGuard.current.isComposing && editor && propsRef.current.mode === 'edit') {
      const preparedLists = prepareLists(editor);
      // Vditor already serialized ordinary IR images and code from their source markers.
      // Raw HTML, TypePro decorations and unwrapped images need the canonical snapshot.
      const markdown = inputMarkdown !== undefined && !preparedLists && !inputMarkdown.includes('data:image/')
        && !editor.vditor.ir!.element.querySelector('blockquote.callout,.note-inline-style,.note-image-preview,.note-code-preview:not([data-render="1"]),img[data-note-asset]:not([data-type="img"] > img)')
        ? inputMarkdown : snapshotMarkdown(editor);
      if (buffer.current.accept(markdown)) publish();
    }
    return buffer.current.value;
  }
  function prepareLists(editor: Vditor) {
    const field = editor.vditor.ir!.element;
    if (!field.querySelector('ol[type="a"],[data-typepro-indent],[data-type="html-inline"],[data-type="html-block"],.note-list-marker')) return false;
    hydrateListHtml(field, editor.vditor.lute);
    decorateLists(field);
    return true;
  }
  function commitCodeHistory() {
    const editor = editorRef.current;
    if (!codeHistoryDirty.current || !editor) return;
    codeHistoryDirty.current = false;
    editor.vditor.undo?.addToUndoStack(editor.vditor);
  }
  function updateActiveStyle() {
    const field = editorRef.current?.vditor.ir?.element;
    if (!field || propsRef.current.mode !== 'edit') return;
    const sel = window.getSelection();
    const anchor = sel?.anchorNode ?? null;
    if (anchor && field.contains(anchor)) {
      const next = inspectSelectionStyle(field, anchor);
      setActiveStyle(prev => (prev.fontFamily === next.fontFamily && prev.heading === next.heading)
        ? prev
        : { fontFamily: next.fontFamily, heading: next.heading });
    }
  }
  function documentTransaction(mutate: (field: HTMLElement) => HTMLElement | null) {
    const editor = editorRef.current;
    if (!editor || propsRef.current.mode !== 'edit' || imeGuard.current.isComposing) return;
    codeHistoryDirty.current = false;
    runIRTransaction(editor.vditor, () => {
      const field = editor.vditor.ir!.element;
      const focus = mutate(field);
      if (!focus) return false;
      // Keep document undo distinct from the independently selected code editor.
      const caret = field.ownerDocument.createRange();
      if (focus.tagName === 'TD' || focus.tagName === 'TH') {
        caret.selectNodeContents(focus);
      } else {
        caret.setStartBefore(focus);
      }
      caret.collapse(true);
      const selection = field.ownerDocument.defaultView!.getSelection()!;
      selection.removeAllRanges(); selection.addRange(caret);
      field.focus({ preventScroll: true });
      decorateResizableImages(field);
      decorateInlineStyles(field);
      enhanceEditor(mountRef.current!, propsRef.current.documentId);
      savedSelection.current = captureRichSelection(field);
      collect(); blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh();
      updateActiveStyle();
      return true;
    });
  }
  function operateBlock(operation: BlockOperation) {
    documentTransaction(field => {
      if (operation.type === 'delete' && field.contains(operation.block)) retainRemovedCodeBlocks(mountRef.current!, operation.block);
      return applyBlockOperation(field, operation);
    });
  }
  function replaceSource(next: string) {
    buffer.current.replace(next);
    const editor = editorRef.current;
    if (editor) {
      editor.setValue(next);
      prepareLists(editor);
      buffer.current.baseline(snapshotMarkdown(editor));
    }
    publish();
  }
  function rememberSelection() {
    const field = editorRef.current?.vditor.ir?.element;
    const activeControl = document.activeElement?.closest('.editor-tools,[role=dialog],.editor-slash-menu,.cm-editor');
    if (field && !activeControl) savedSelection.current = captureRichSelection(field) || savedSelection.current;
  }
  function restoreSelection() {
    const field = editorRef.current?.vditor.ir?.element;
    if (field) restoreRichSelection(field, savedSelection.current);
  }
  function focusInsertedBlock(field: HTMLElement, insertedNodes: HTMLElement[]) {
    const first = insertedNodes[0];
    if (!first) return;
    if (first.matches('[data-type="code-block"]')) {
      const cm = mountRef.current ? getBlockCodeEditor(mountRef.current, first) : undefined;
      if (cm) {
        cm.focus();
        return;
      }
    }
    const target = first.matches('table')
      ? (first.querySelector<HTMLElement>('th,td') || first)
      : first.matches('[data-type="math-block"]')
        ? (first.querySelector<HTMLElement>('code,pre') || first)
        : first;
    const range = field.ownerDocument.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    const sel = field.ownerDocument.defaultView?.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    field.focus({ preventScroll: true });
  }

  function insertText(text: string) {
    if (propsRef.current.mode === 'source') {
      sourceEditorRef.current?.insertText(text);
      return;
    }
    commitCodeHistory();
    rememberSelection();
    if (editorRef.current && propsRef.current.mode === 'edit') {
      restoreSelection();
      const field = editorRef.current.vditor.ir!.element;
      const fragment = document.createElement('div');
      fragment.innerHTML = editorRef.current.vditor.lute.Md2VditorIRDOM(text);
      const inline = fragment.childNodes.length === 1 && fragment.firstElementChild?.tagName === 'P';
      if (!inline && fragment.firstElementChild?.getAttribute('data-block') === '0') {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (range) {
          range.deleteContents();
          const parent = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer as HTMLElement : range.startContainer.parentElement;
          const block = parent?.closest<HTMLElement>('p,h1,h2,h3,h4,h5,h6');
          if (block && field.contains(block)) {
            const leading = range.cloneRange(); leading.selectNodeContents(block); leading.setEnd(range.startContainer, range.startOffset);
            const prefix = leading.cloneContents(); prefix.querySelectorAll('.vditor-ir__marker,[data-render]').forEach(node => node.remove());
            if (!prefix.textContent?.replace(/\u200b/g, '').trim() && !prefix.querySelector('img,input')) {
              const insertedNodes = [...fragment.children].filter((el): el is HTMLElement => el instanceof HTMLElement);
              runIRTransaction(editorRef.current.vditor, () => {
                const inserted = document.createDocumentFragment();
                inserted.append(...fragment.childNodes);
                const blockEmpty = !block.textContent?.replace(/\u200b/g, '').trim() && !block.querySelector('img,input');
                if (blockEmpty) block.replaceWith(inserted);
                else block.before(inserted);
                enhanceEditor(mountRef.current!, propsRef.current.documentId);
                focusInsertedBlock(field, insertedNodes);
                savedSelection.current = captureRichSelection(field);
                collect(); blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh();
                return true;
              });
              rememberSelection();
              return;
            }
            const tail = range.cloneRange();
            tail.setEnd(block, block.childNodes.length);
            const right = document.createElement('p');
            right.dataset.block = '0';
            right.append(tail.extractContents());
            if (right.textContent || right.querySelector('img')) block.after(right);
            range.selectNodeContents(block); range.collapse(false);
          } else if (range.startContainer === field) {
            const anchor = document.createElement('p'); anchor.dataset.block = '0';
            range.insertNode(anchor); range.selectNodeContents(anchor); range.collapse(false);
          }
          selection?.removeAllRanges(); selection?.addRange(range);
        }
      }
      editorRef.current.insertMD(text);
      collect();
      rememberSelection();
    }
  }
  function updateActiveHeading() {
    cancelAnimationFrame(scrollSpyFrame.current);
    scrollSpyFrame.current = requestAnimationFrame(() => {
      const mode = propsRef.current.mode;
      if (mode === 'source') {
        const offsets = headingSourceOffsets(buffer.current.value);
        if (!offsets.length) return;
        const ratio = sourceEditorRef.current?.getScrollRatio() ?? 0;
        const approxPos = Math.floor(ratio * buffer.current.value.length);
        let activeIdx = 0;
        for (let i = 0; i < offsets.length; i += 1) {
          if (offsets[i] <= approxPos) activeIdx = i;
          else break;
        }
        propsRef.current.onActiveHeadingChange?.(`heading-${activeIdx}`);
        return;
      }
      const container = mode === 'read' ? readingRef.current : editorRef.current?.vditor.ir?.element;
      if (!container) return;
      const headings = [...container.querySelectorAll<HTMLElement>(HEADING_SELECTOR)].filter(node => !node.closest('[data-render]'));
      if (!headings.length) return;
      const topThreshold = container.getBoundingClientRect().top + 96;
      let activeIdx = 0;
      for (let i = 0; i < headings.length; i += 1) {
        if (headings[i].getBoundingClientRect().top <= topThreshold) activeIdx = i;
        else break;
      }
      propsRef.current.onActiveHeadingChange?.(`heading-${activeIdx}`);
    });
  }
  function scrollToHeading(id: string) {
    layoutScroll.current?.cancel();
    const index = Number(id.replace('heading-', ''));
    if (!Number.isInteger(index) || index < 0) return;
    if (propsRef.current.mode === 'source') {
      const offsets = headingSourceOffsets(buffer.current.value);
      const offset = offsets[index];
      if (offset !== undefined) {
        sourceEditorRef.current?.selectRange(offset, offset, true);
        propsRef.current.onActiveHeadingChange?.(id);
      }
      return;
    }
    const root = propsRef.current.mode === 'read' ? readingRef.current : editorRef.current?.vditor.ir?.element;
    const headings = [...root?.querySelectorAll<HTMLElement>(HEADING_SELECTOR) || []].filter(node => !node.closest('[data-render]'));
    headings[index]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    propsRef.current.onActiveHeadingChange?.(id);
  }
  function openSlash(inlineQuery?: string) {
    if (propsRef.current.mode === 'read' || imeGuard.current.isComposing) return;
    rememberSelection();
    const area = rootRef.current?.getBoundingClientRect();
    if (!area) return;
    const caret = savedSelection.current?.range.getBoundingClientRect();
    const x = (caret?.left || area.left + 40) - area.left;
    const y = (caret?.bottom || area.top + 60) - area.top + 10;
    setSlash({ x: Math.max(10, Math.min(x, area.width - 354)), y: Math.max(8, Math.min(y, area.height - 450)), inlineQuery });
  }
  function closeSlash(restore: boolean) {
    setSlash(null);
    slashAnchorRef.current = null;
    if (restore) restoreSelection();
  }
  function selectedText() {
    if (propsRef.current.mode === 'source') {
      return sourceEditorRef.current?.getSelection() || '';
    }
    const range = savedSelection.current?.range;
    if (!range) return '';
    const fragment = range.cloneContents(); fragment.querySelectorAll('.vditor-ir__marker,[data-render]').forEach(node => node.remove());
    return fragment.textContent || '';
  }
  function openLink(kind: 'link' | 'image') {
    rememberSelection();
    setLinkDialog({ kind, label: selectedText() || (kind === 'image' ? '图片' : '链接文字'), url: '', error: '' });
  }
  function removeInlineSlashToken() {
    const anchor = slashAnchorRef.current;
    const editor = editorRef.current;
    if (!anchor || !editor || !anchor.node.isConnected) {
      slashAnchorRef.current = null;
      return;
    }
    const sel = window.getSelection();
    const field = editor.vditor.ir!.element;
    if (sel && sel.rangeCount && field.contains(sel.anchorNode)) {
      const cur = sel.getRangeAt(0);
      const del = document.createRange();
      del.setStart(anchor.node, anchor.offset);
      del.setEnd(cur.startContainer, cur.startOffset);
      runIRTransaction(editor.vditor, () => {
        del.deleteContents();
        del.collapse(true);
        sel.removeAllRanges();
        sel.addRange(del);
        savedSelection.current = captureRichSelection(field);
        collect();
        return true;
      });
    }
    slashAnchorRef.current = null;
  }
  function insertCommand(command: EditorCommand) {
    if (slash?.inlineQuery !== undefined) {
      removeInlineSlashToken();
    }
    setSlash(null);
    if (command.id === 'link' || command.id === 'image') { openLink(command.id); return; }
    if (command.id === 'break' && propsRef.current.mode === 'edit') {
      restoreSelection(); document.execCommand('insertLineBreak'); collect(); rememberSelection(); return;
    }
    if (command.id === 'table') { setTableOpen(true); return; }
    if (command.id === 'mermaid') { openFlow(); return; }
    const snippet = command.snippet;
    insertText(snippet);
  }
  function openFind(replaceMode: boolean) {
    const prefill = selectedText().trim();
    if (prefill && prefill.length <= 80 && !prefill.includes('\n')) {
      setFindQuery(prefill);
    }
    setFindShowReplace(replaceMode && propsRef.current.mode !== 'read');
    setFindOpen(true);
  }
  function executeCommand(id: string) {
    if (id === 'find') { openFind(false); return; }
    if (id === 'replace') { openFind(true); return; }
    if (id === 'slash') { openSlash(); return; }
    if (propsRef.current.mode === 'read' || imeGuard.current.isComposing) return;
    if (propsRef.current.mode === 'source') {
      const cm = sourceEditorRef.current;
      if (!cm) return;
      if (id === 'undo' || id === 'redo') {
        cm.focus();
        cm[id]();
        return;
      }
      const { from, to } = cm.getSelectionRange();
      const val = cm.getValue();
      const changed = changeSourceFormat(val, from, to, id);
      if (changed) {
        cm.replaceRange(0, val.length, changed.text);
        cm.selectRange(changed.start, changed.end, true);
      } else {
        const cmd = EDITOR_COMMANDS.find(item => item.id === id);
        if (cmd?.snippet) cm.insertText(cmd.snippet);
      }
      return;
    }
    if (id === 'undo' || id === 'redo') {
      historyIntent.current = id;
      const code = mountRef.current && selectedCodeEditor(mountRef.current);
      if (code) { code.focus(); code[id](); collect(); historyIntent.current = undefined; return; }
      rememberSelection(); restoreSelection(); editorRef.current?.vditor.toolbar?.elements?.[id]?.querySelector<HTMLButtonElement>('button')?.click(); collect(); historyIntent.current = undefined; return;
    }
    commitCodeHistory();
    if (id === 'clear-color' || id === 'clear-font') {
      clearTextStyle(id === 'clear-color' ? 'color' : 'font-family');
      return;
    }
    if (id === 'clear') { clearFormatting(); return; }
    const command = EDITOR_COMMANDS.find(item => item.id === id);
    if (!command) return;
    rememberSelection();
    setSlash(null);
    if (id === 'link' || id === 'image') { openLink(id); return; }
    const selected = selectedText();
    const insertion = selected && (id === 'code' || id === 'math') ? { ...command, snippet: id === 'code' ? `\`\`\`\n${selected}\n\`\`\`\n` : `$$\n${selected}\n$$\n` } : command;
    restoreSelection();
    const controls = editorRef.current?.vditor.toolbar?.elements;
    let button: HTMLButtonElement | null | undefined;
    if (/^h[1-6]$/.test(id)) button = controls?.headings?.querySelector<HTMLButtonElement>(`[data-tag="${id}"]`);
    else if (id === 'paragraph') {
      const editor = editorRef.current;
      const field = editor?.vditor.ir?.element;
      if (!editor || !field) return;
      const sel = window.getSelection();
      const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
      const headings = [...field.querySelectorAll<HTMLElement>(HEADING_SELECTOR)].filter(h =>
        range ? range.intersectsNode(h) : Boolean(sel?.anchorNode && h.contains(sel.anchorNode)),
      );
      if (!headings.length) return;
      runIRTransaction(editor.vditor, () => {
        let lastP: HTMLElement | null = null;
        for (const h of headings) {
          const p = field.ownerDocument.createElement('p');
          p.setAttribute('data-block', '0');
          h.querySelectorAll('.vditor-ir__marker--heading').forEach(m => m.remove());
          p.append(...h.childNodes);
          if (!p.childNodes.length) p.append(field.ownerDocument.createElement('br'));
          h.replaceWith(p);
          lastP = p;
        }
        if (lastP) {
          const caret = field.ownerDocument.createRange();
          caret.selectNodeContents(lastP);
          caret.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(caret);
        }
        savedSelection.current = captureRichSelection(field);
        collect();
        updateActiveStyle();
        return true;
      });
      rememberSelection();
      return;
    } else if (TOOLBAR_COMMANDS[id]) button = controls?.[TOOLBAR_COMMANDS[id]]?.querySelector<HTMLButtonElement>('button');
    if (button) { button.click(); collect(); rememberSelection(); updateActiveStyle(); }
    else if (INLINE_MARKERS[id] && selectedText()) insertText(INLINE_MARKERS[id] + selectedText() + INLINE_MARKERS[id]);
    else insertCommand(insertion);
  }
  function clearTextStyle(property: 'color' | 'font-family') {
    rememberSelection(); restoreSelection();
    const editor = editorRef.current, range = savedSelection.current?.range;
    if (!editor || !range || range.collapsed) return;
    const field = editor.vditor.ir!.element;
    const offsets = { start: savedSelection.current!.start, end: savedSelection.current!.end };
    runIRTransaction(editor.vditor, () => {
      if (!clearSelectedTextStyle(field, range, property)) return false;
      decorateInlineStyles(field);
      savedSelection.current = { range: document.createRange(), ...offsets };
      restoreSelection();
      collect();
      updateActiveStyle();
      return true;
    });
    rememberSelection();
  }
  function clearFormatting() {
    rememberSelection(); restoreSelection();
    const editor = editorRef.current, saved = savedSelection.current;
    if (!editor || !saved || saved.range.collapsed) return;
    const field = editor.vditor.ir!.element;
    const blocks = [...field.children].filter((node): node is HTMLElement => node instanceof HTMLElement && saved.range.intersectsNode(node));
    const offsets = { start: saved.start, end: saved.end };
    const changed = blocks.filter(block => !block.matches('[data-type="code-block"],[data-type="math-block"]')).map(block => ({ block, markdown: visibleBlockMarkdown(block, editor.vditor.lute, saved.range) }));
    if (!changed.length) return;
    runIRTransaction(editor.vditor, () => {
      for (const { block, markdown } of changed) {
        const fragment = document.createElement('template');
        fragment.innerHTML = editor.vditor.lute.Md2VditorIRDOM(markdown);
        block.replaceWith(fragment.content);
      }
      enhanceEditor(mountRef.current!, propsRef.current.documentId);
      savedSelection.current = { range: document.createRange(), ...offsets };
      restoreSelection();
      collect();
      updateActiveStyle();
      return true;
    });
    rememberSelection();
  }
  function styleSelection(style: string) {
    rememberSelection(); restoreSelection();
    const editor = editorRef.current, range = savedSelection.current?.range;
    if (!editor || !range || range.collapsed) { propsRef.current.onError?.('请先选中需要设置的文字'); return; }
    const field = editor.vditor.ir!.element;
    const offsets = { start: savedSelection.current!.start, end: savedSelection.current!.end };
    const targetProp = style.startsWith('color:') ? 'color' : style.startsWith('font-family:') ? 'font-family' : undefined;
    runIRTransaction(editor.vditor, () => {
      if (targetProp) {
        clearSelectedTextStyle(field, range, targetProp);
        savedSelection.current = { range: document.createRange(), ...offsets };
        restoreSelection();
      }
      const nextRange = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : range;
      if (!applySelectedTextStyle(field, nextRange, style)) return false;
      decorateInlineStyles(field);
      savedSelection.current = { range: document.createRange(), ...offsets };
      restoreSelection();
      collect();
      updateActiveStyle();
      return true;
    });
    rememberSelection();
  }
  function openFlow(block: HTMLElement | null = null) {
    rememberSelection(); setSlash(null);
    const source = block ? block.querySelector(':scope > pre > code')?.textContent || '' : undefined;
    setFlow({ source, block });
  }
  function saveFlow(source: string) {
    const editor = editorRef.current;
    if (!editor) return;
    if (flow?.block?.isConnected) {
      const code = flow.block.querySelector(':scope > pre > code');
      if (code) {
        runIRTransaction(editor.vditor, () => {
          code.textContent = source;
          enhanceEditor(mountRef.current!, propsRef.current.documentId);
          collect();
          return true;
        });
      }
    } else {
      const longest = Math.max(2, ...[...source.matchAll(/`+/g)].map(match => match[0].length));
      const fence = '`'.repeat(longest + 1); insertText(`${fence}mermaid\n${source}\n${fence}\n`);
    }
  }
  const apiRef = useRef<EditorHandle>({
    insertText,
    prepareModeChange,
    focus: () => {
      if (propsRef.current.mode === 'source') sourceEditorRef.current?.focus();
      else restoreSelection();
    },
    getValue: () => {
      if (propsRef.current.mode === 'edit') return collect();
      if (propsRef.current.mode === 'source') return sourceEditorRef.current?.getValue() ?? buffer.current.value;
      return buffer.current.value;
    },
    getSelection: () => selectedText(),
    executeCommand,
    findBodyText: query => {
      openingFind.current = query;
      setFindQuery(query);
      setFindCaseSensitive(false);
      setFindShowReplace(false);
      setFindOpen(true);
    },
    getHeadings,
    scrollToHeading,
  });

  async function addImages(files: File[]) {
    setLinkDialog(null);
    for (const file of files.filter(file => file.type.startsWith('image/'))) {
      try {
        const asset = await propsRef.current.saveAsset(file);
        if (!alive.current) return;
        const alt = file.name.replace(/[\[\]\\\r\n]/g, ' ').replace(/\.[^.]+$/, '');
        insertText(`![${alt}](${asset.path})`);
      } catch (error) { if (alive.current) propsRef.current.onError?.(`图片保存失败：${String(error)}`); }
    }
  }
  function canOpenSlash() {
    if (propsRef.current.mode === 'read' || imeGuard.current.isComposing) return false;
    const selection = window.getSelection();
    const node = selection?.anchorNode;
    const field = editorRef.current?.vditor.ir?.element;
    if (!node || !field?.contains(node) || !field.contains(document.activeElement)) return false;
    const parent = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement;
    if (parent?.closest('[data-type="code-block"],pre:not(.vditor-reset),code,[data-type="code"]')) return false;
    const prefix = node.textContent?.slice(0, selection?.anchorOffset || 0) || '';
    return !prefix || /\s$/.test(prefix);
  }

  useEffect(() => {
    alive.current = true;
    propsRef.current.onReady?.(apiRef.current);
    const root = rootRef.current!;
    const mount = mountRef.current!;
    if (!document.getElementById('note-editor-icons')) {
      const icons = document.createElement('script'); icons.id = 'note-editor-icons'; icons.src = `${EDITOR_ASSETS}/dist/js/icons/ant.js`; document.head.appendChild(icons);
    }
    let disposed = false;
    let frame = 0;
    let endScrollFrame = 0;
    let restoreUndo: (() => void) | undefined;
    let removeInputViewport: (() => void) | undefined;
    let removeListEditing: (() => void) | undefined;
    let removeListClipboard: (() => void) | undefined;
    const assets = createAssetRenderer(path => propsRef.current.resolveAsset(path));
    const enhance = () => { if (!disposed && !imeGuard.current.isComposing) {
      if (editorRef.current) prepareLists(editorRef.current);
      decorateResizableImages(mount); const renderedAssets = assets(root); enhanceEditor(mount, propsRef.current.documentId, {
        onChange: () => { codeHistoryDirty.current = true; clearTimeout(codeCollectTimer.current); codeCollectTimer.current = setTimeout(() => { if (!disposed) collect(); }, 180); },
        onError: message => propsRef.current.onError?.(message),
      });
      blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh();
      return renderedAssets;
    } };
    const observer = new MutationObserver(records => {
      // CodeMirror paints its own DOM and updates only its canonical raw code.
      // Neither mutation needs the document-wide decoration pass while typing.
      if (records.every(record => {
        const element = record.target instanceof Element ? record.target : record.target.parentElement;
        return element?.closest('.note-code-editable .note-code-preview,.note-code-editable > pre.vditor-ir__marker--pre,[data-typepro-block-controls],[data-typepro-image-resize],[data-typepro-table-controls],.note-find-bar,.markdown-source');
      })) return;
      cancelAnimationFrame(frame); frame = requestAnimationFrame(enhance);
    });
    const themeObserver = new MutationObserver(() => refreshEditorDiagrams(root));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme'] });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    const timeout = window.setTimeout(() => { if (!editorRef.current && !disposed) propsRef.current.onError?.('编辑组件加载失败，请重新打开文档'); }, 15_000);
    const instance = new Vditor(mount, {
      // The async after hook loads the latest buffer and records the initial undo snapshot.
      cdn: EDITOR_ASSETS, lang: 'zh_CN', mode: 'ir', icon: undefined,
      height: '100%', minHeight: 240, placeholder: '输入 / 插入内容', cache: { enable: false }, undoDelay: 150,
      toolbar: ['bold', 'headings', 'check', 'link', 'italic', 'strike', 'inline-code', 'list', 'ordered-list', 'quote', 'code', 'table', 'undo', 'redo'],
      toolbarConfig: { hide: true }, resize: { enable: false }, counter: { enable: false }, outline: { enable: false, position: 'right' },
      hint: { emoji: {}, emojiPath: `${EDITOR_ASSETS}/dist/images/emoji` }, link: { isOpen: false }, image: { isPreview: false },
      preview: { delay: 150, maxWidth: 720, markdown: MARKDOWN_OPTIONS, math: { engine: 'KaTeX', inlineDigit: true }, hljs: { enable: true, style: 'github' }, theme: { current: 'light', path: `${EDITOR_ASSETS}/dist/css/content-theme` }, render: { media: { enable: false } }, actions: [] },
      input: markdown => {
        if (!disposed && !imeGuard.current.isComposing) {
          collect(markdown);
          checkOrSyncInlineSlash();
        }
      },
      blur: markdown => { if (!disposed) collect(markdown); },
      after: () => {
        clearTimeout(timeout);
        if (disposed) { instance.destroy(); return; }
        editorRef.current = instance;
        restoreUndo = installCodeUndoBridge(instance.vditor, () => {
          if (disposed) return;
          prepareLists(instance);
          decorateResizableImages(mount); const restoredAssets = assets(root);
          enhanceEditor(mount, propsRef.current.documentId, undefined, true);
          savedSelection.current = captureRichSelection(instance.vditor.ir!.element);
          blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh(); collect();
          return restoredAssets;
        });
        instance.setValue(buffer.current.value); prepareLists(instance); buffer.current.baseline(snapshotMarkdown(instance));
        const field = instance.vditor.ir!.element;
        if (field.closest('.native-mac')) {
          let bookmark: { block: Element; top: number } | undefined;
          let cancelRestore = () => {};
          const capture = (event: Event) => {
            bookmark = undefined;
            if (event.target !== field || event instanceof InputEvent && (event.isComposing || !['insertText', 'insertFromComposition', 'insertReplacementText'].includes(event.inputType))) return;
            const selection = field.ownerDocument.getSelection();
            const node = selection?.focusNode;
            if (!selection?.rangeCount || !selection.isCollapsed || !node) return;
            const block = (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement)?.closest('.vditor-reset > *');
            if (!block?.querySelector('img')) return;
            const caret = selection.getRangeAt(0).getBoundingClientRect();
            const viewport = field.getBoundingClientRect();
            if (caret.height && caret.top >= viewport.top && caret.bottom <= viewport.bottom) bookmark = { block, top: caret.top };
          };
          const restore = () => {
            const previous = bookmark;
            bookmark = undefined;
            // Ordinary typing can replace an entire list, briefly losing its image heights.
            if (!previous || previous.block.isConnected) return;
            const rendered = enhance();
            const align = () => {
              const selection = field.ownerDocument.getSelection();
              if (!selection?.rangeCount || !selection.isCollapsed || !field.contains(selection.focusNode) || field !== field.ownerDocument.activeElement) return;
              const caret = selection.getRangeAt(0).getBoundingClientRect();
              if (caret.height && Math.abs(caret.top - previous.top) > 0.5) field.scrollTop += caret.top - previous.top;
            };
            cancelRestore();
            queueMicrotask(align);
            cancelRestore = restoreAfterEditorLayout(field, align, rendered);
          };
          for (const type of ['input', 'compositionend']) {
            field.addEventListener(type, capture, true);
            field.addEventListener(type, restore);
          }
          removeInputViewport = () => {
            cancelRestore();
            for (const type of ['input', 'compositionend']) {
              field.removeEventListener(type, capture, true);
              field.removeEventListener(type, restore);
            }
          };
        }
        field.setAttribute('role', 'textbox'); field.setAttribute('aria-label', 'Markdown 正文'); field.setAttribute('aria-multiline', 'true'); field.setAttribute('spellcheck', 'false');
        field.addEventListener('scroll', updateActiveHeading, { passive: true });
        removeListEditing = installListEditing({ field, transact: mutate => {
          if (propsRef.current.mode !== 'edit' || imeGuard.current.isComposing) return false;
          commitCodeHistory();
          const changed = runIRTransaction(instance.vditor, () => {
            if (!mutate()) return false;
            prepareLists(instance);
            return true;
          });
          if (changed) {
            savedSelection.current = captureRichSelection(field);
            collect(); blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh();
          }
          return changed;
        } });
        // Vditor owns copying/cutting; strip reserved metadata after its handler.
        const listCopies = new WeakSet<Event>();
        const captureCopy = (event: ClipboardEvent) => {
          const selection = field.ownerDocument.getSelection();
          if (!selection?.rangeCount) return;
          const range = selection.getRangeAt(0);
          if (field.contains(range.commonAncestorContainer) && range.cloneContents().querySelector('.note-list-marker')) listCopies.add(event);
        };
        const cleanCopy = (event: ClipboardEvent) => {
          if (!listCopies.has(event) || !event.defaultPrevented || !event.clipboardData) return;
          const text = event.clipboardData.getData('text/plain');
          event.clipboardData.setData('text/plain', stripListMetadata(text));
        };
        for (const type of ['copy', 'cut'] as const) {
          field.addEventListener(type, captureCopy, true); field.addEventListener(type, cleanCopy);
        }
        removeListClipboard = () => {
          field.removeEventListener('scroll', updateActiveHeading);
          for (const type of ['copy', 'cut'] as const) {
            field.removeEventListener(type, captureCopy, true); field.removeEventListener(type, cleanCopy);
          }
        };
        blockControls.current = installBlockControls({ host: root, field, isEnabled: () => propsRef.current.mode === 'edit', onOperation: operateBlock });
        imageControls.current = installImageResizeControls({ host: root, field, isEnabled: () => propsRef.current.mode === 'edit', onResize: ({ image, width }) => {
          documentTransaction(current => {
            if (!current.contains(image)) return null;
            const block = image.closest<HTMLElement>('[data-block],li');
            return block && persistImageWidth(image, width) ? block : null;
          });
        } });
        tableControls.current = installTableControls({
          host: root,
          field,
          isEnabled: () => propsRef.current.mode === 'edit',
          onMutate: mutate => documentTransaction(mutate),
        });
        getHeadings(); enhance(); setReady(true);
      },
    });
    function checkOrSyncInlineSlash() {
      if (slashAnchorRef.current) {
        syncInlineSlash();
        return;
      }
      if (propsRef.current.mode !== 'edit' || imeGuard.current.isComposing) return;
      const field = editorRef.current?.vditor.ir?.element;
      const sel = window.getSelection();
      if (!field || !sel || !sel.rangeCount || !sel.isCollapsed || !field.contains(sel.anchorNode)) return;
      const curNode = sel.anchorNode!;
      if (curNode.nodeType !== Node.TEXT_NODE) return;
      const parent = curNode.parentElement;
      if (parent?.closest('[data-type="code-block"],pre:not(.vditor-reset),code,[data-type="code"]')) return;
      const textNode = curNode as Text;
      const curOffset = sel.anchorOffset;
      const before = textNode.data.slice(0, curOffset);
      if (!/(?:^|\s)\/$/.test(before)) return;
      const curBlock = parent?.closest<HTMLElement>('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th');
      if (!curBlock) return;
      slashAnchorRef.current = { block: curBlock, node: textNode, offset: curOffset - 1 };
      openSlash('');
    }
    function syncInlineSlash() {
      const anchor = slashAnchorRef.current;
      const field = editorRef.current?.vditor.ir?.element;
      if (!anchor || !field || propsRef.current.mode !== 'edit') {
        if (anchor) closeSlash(false);
        return;
      }
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed || !field.contains(sel.anchorNode)) {
        closeSlash(false);
        return;
      }
      const curNode = sel.anchorNode!;
      const curOffset = sel.anchorOffset;
      const curBlock = (curNode.nodeType === Node.ELEMENT_NODE ? curNode as HTMLElement : curNode.parentElement)?.closest<HTMLElement>('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th');
      if (!curBlock || curNode.nodeType !== Node.TEXT_NODE) {
        closeSlash(false);
        return;
      }
      const textNode = curNode as Text;
      const before = textNode.data.slice(0, curOffset);
      const match = /(?:^|\s)(\/[^\s/]*)$/.exec(before);
      if (!match) {
        closeSlash(false);
        return;
      }
      const raw = match[1];
      const slashOffset = curOffset - raw.length;
      slashAnchorRef.current = { block: curBlock, node: textNode, offset: slashOffset };
      const query = raw.slice(1);
      setSlash(prev => prev ? { ...prev, inlineQuery: query } : prev);
    }
    const selectionChange = () => {
      rememberSelection();
      updateActiveStyle();
      if (slashAnchorRef.current) syncInlineSlash();
    };
    // WKWebView can defer revealing successive empty paragraphs and then jump several lines.
    function followFinalReturn(target: EventTarget | null) {
      const field = instance.vditor.ir?.element;
      if (!field || target !== field || !field.closest('.native-mac') || endScrollFrame) return;
      const previousHeight = field.scrollHeight;
      const previousTop = field.scrollTop;
      if (previousHeight - field.clientHeight - previousTop > 1) return;
      const selection = field.ownerDocument.getSelection();
      const anchor = selection?.anchorNode;
      if (!selection?.rangeCount || !selection.isCollapsed || !anchor || !field.lastElementChild?.contains(anchor)) return;
      const block = (anchor.nodeType === Node.ELEMENT_NODE ? anchor as Element : anchor.parentElement)?.closest('p,li,h1,h2,h3,h4,h5,h6');
      if (!block) return;
      for (let node: Element | null = block; node && node !== field; node = node.parentElement) {
        if (node.nextElementSibling) return;
      }
      const tail = selection.getRangeAt(0).cloneRange();
      tail.setEnd(block, block.childNodes.length);
      if (/[^\n\u200b]/u.test(tail.toString())) return;
      endScrollFrame = requestAnimationFrame(() => {
        endScrollFrame = 0;
        if (field === field.ownerDocument.activeElement && field.scrollHeight > previousHeight && field.scrollTop >= previousTop - 1) {
          field.scrollTop = field.scrollHeight - field.clientHeight;
        }
      });
    }
    const nativeKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || target.closest('.cm-editor,.editor-slash-menu,.editor-link-dialog,.editor-tools,.note-find-bar,[role=dialog]')) {
        return;
      }
      const imeState = imeGuard.current.handleKeyDown(event);
      if (imeState === 'composing' || imeState === 'swallow') {
        return;
      }
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) followFinalReturn(event.target);
    };
    const focusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.cm-editor') && !codeHistoryDirty.current && editorRef.current && propsRef.current.mode === 'edit') {
        editorRef.current.vditor.undo?.addToUndoStack(editorRef.current.vditor);
      }
    };
    const beforeInput = (event: InputEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.cm-editor') && imeGuard.current.shouldSuppressBeforeInput(event)) {
        return;
      }
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') followFinalReturn(event.target);
      historyIntent.current = event.inputType === 'historyUndo' ? 'undo' : event.inputType === 'historyRedo' ? 'redo' : undefined;
      if (!target?.closest('.cm-editor') && !/^history(?:Undo|Redo)$/.test(event.inputType)) commitCodeHistory();

      if (
        propsRef.current.mode === 'edit'
        && !target?.closest('.cm-editor,.note-find-bar,[role=dialog]')
        && event.inputType === 'insertText'
        && !imeGuard.current.isComposing
      ) {
        const sel = window.getSelection();
        const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
        if (range && !range.collapsed && event.data && event.data in PAIR_MARKERS) {
          const parent = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer as HTMLElement : range.startContainer.parentElement;
          if (!parent?.closest('[data-type="code-block"],pre:not(.vditor-reset),code,[data-type="code"]')) {
            const selected = selectedText();
            if (selected && !selected.includes('\n')) {
              const [open, close] = PAIR_MARKERS[event.data];
              event.preventDefault();
              event.stopPropagation();
              insertText(`${open}${selected}${close}`);
              return;
            }
          }
        }
      }
    };
    const languageChange = (event: Event) => { if (event.target instanceof HTMLSelectElement && event.target.matches('[data-code-language]')) { event.stopPropagation(); changeCodeLanguage(event.target); } };
    const codeControlInput = (event: Event) => { if (event.target instanceof HTMLSelectElement && event.target.matches('[data-code-language]')) event.stopPropagation(); };
    root.addEventListener('input', codeControlInput, true);
    root.addEventListener('change', languageChange, true);
    root.addEventListener('keydown', nativeKeyDown, true);
    root.addEventListener('beforeinput', beforeInput, true);
    root.addEventListener('focusin', focusIn, true);
    document.addEventListener('selectionchange', selectionChange);
    return () => {
      clearTimeout(codeCollectTimer.current);
      layoutScroll.current?.cancel();
      cancelAnimationFrame(endScrollFrame);
      cancelAnimationFrame(scrollSpyFrame.current);
      disposed = true; alive.current = false; clearTimeout(timeout); cancelAnimationFrame(frame); observer.disconnect(); themeObserver.disconnect();
      document.removeEventListener('selectionchange', selectionChange);
      root.removeEventListener('focusin', focusIn, true);
      root.removeEventListener('beforeinput', beforeInput, true);
      root.removeEventListener('keydown', nativeKeyDown, true);
      root.removeEventListener('change', languageChange, true);
      root.removeEventListener('input', codeControlInput, true);
      blockControls.current?.destroy(); blockControls.current = null;
      imageControls.current?.destroy(); imageControls.current = null;
      tableControls.current?.destroy(); tableControls.current = null;
      sourceEditorRef.current?.destroy(); sourceEditorRef.current = null;
      disposeEditorCodeBlocks(mount);
      removeListEditing?.();
      removeInputViewport?.();
      removeListClipboard?.();
      restoreUndo?.();
      if (editorRef.current === instance) { clearTimeout(instance.vditor.ir?.processTimeoutId); clearTimeout(instance.vditor.ir?.hlToolbarTimeoutId); instance.destroy(); editorRef.current = null; }
    };
  }, []);

  useLayoutEffect(() => {
    if (props.markdown === buffer.current.value) return;
    previousSource.current = props.markdown;
    buffer.current.replace(props.markdown); setValue(props.markdown);
    if (editorRef.current) { editorRef.current.setValue(props.markdown); prepareLists(editorRef.current); buffer.current.baseline(snapshotMarkdown(editorRef.current)); getHeadings(); }
    if (sourceEditorRef.current) { sourceEditorRef.current.setValue(props.markdown); }
  }, [props.markdown]);

  function modeViewport(mode: EditorMode) {
    if (mode === 'read') return readingRef.current;
    if (mode === 'source') return sourceMountRef.current?.querySelector<HTMLElement>('.cm-scroller');
    return editorRef.current?.vditor.ir?.element;
  }

  function prepareModeChange() {
    // The switch buttons and shortcuts call this while the old pane is still visible.
    // A second switch during layout carries the original requested position forward.
    const port = modeViewport(propsRef.current.mode);
    if (!port?.clientHeight || layoutScroll.current?.purpose === 'mode') return;
    const max = port.scrollHeight - port.clientHeight;
    if (max <= 0) scrollRatioRef.current = 0;
    else scrollRatioRef.current = max - port.scrollTop <= 1 ? 1 : Math.max(0, port.scrollTop / max);
  }

  function followLayout(port: HTMLElement, content: Iterable<Element>, purpose: 'mode' | 'find', align: () => void) {
    layoutScroll.current?.cancel();
    let lastTop = 0, lastHeight = 0;
    function position() {
      if (events.signal.aborted || !port.clientHeight) return;
      align();
      lastHeight = port.scrollHeight;
      lastTop = port.scrollTop;
    }
    const observer = new ResizeObserver(position);
    const events = new AbortController();
    function cancel() {
      events.abort();
      observer.disconnect();
      if (layoutScroll.current?.cancel === cancel) layoutScroll.current = null;
    }
    layoutScroll.current = { purpose, cancel };
    const options = { capture: true, passive: true, signal: events.signal };
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforeinput']) port.addEventListener(type, cancel, options);
    port.addEventListener('scroll', () => {
      // An outline jump or accessibility scroll can move the pane without a pointer event.
      if (port.scrollHeight === lastHeight && Math.abs(port.scrollTop - lastTop) > 1) cancel();
    }, { passive: true, signal: events.signal });
    port.addEventListener('load', position, options);
    observer.observe(port);
    for (const element of content) observer.observe(element);
    position();
    return cancel;
  }

  function restoreModeScroll(port: HTMLElement, content: Iterable<Element>) {
    const ratio = scrollRatioRef.current;
    const cancel = followLayout(port, content, 'mode', () => {
      port.scrollTop = ratio * (port.scrollHeight - port.clientHeight);
    });
    updateActiveHeading();
    return cancel;
  }

  useLayoutEffect(() => {
    const switched = prevModeRef.current !== props.mode;
    if (props.mode === 'edit' && buffer.current.needsRender && editorRef.current) {
      const editor = editorRef.current;
      editor.setValue(buffer.current.value);
      prepareLists(editor);
      buffer.current.baseline(snapshotMarkdown(editor));
      savedSelection.current = null;
      enhanceEditor(mountRef.current!, propsRef.current.documentId);
      getHeadings();
    }

    if (props.mode === 'source' && sourceMountRef.current) {
      if (!sourceEditorRef.current) {
        sourceEditorRef.current = mountCodeEditor(sourceMountRef.current, {
          value: buffer.current.value,
          language: 'markdown',
          ariaLabel: 'Markdown 源码',
          lineWrapping: true,
          placeholder: '输入 Markdown 源码…',
          onScroll: updateActiveHeading,
          onChange: next => {
            buffer.current.replace(next);
            publish();
          },
        });
      } else {
        sourceEditorRef.current.setValue(buffer.current.value);
      }
    }
    const port = modeViewport(props.mode);
    if (!switched) return;
    layoutScroll.current?.cancel();
    if (!port) return;
    prevModeRef.current = props.mode;
    if (props.mode === 'read') return;
    const resizable = props.mode === 'source' ? '.cm-content' : 'img,[data-type="code-block"],[data-type="html-block"],[data-type="math-block"]';
    restoreModeScroll(port, port.querySelectorAll(resizable));
  }, [props.mode, ready]);

  useEffect(() => {
    setSlash(null); setLinkDialog(null); setTableOpen(false); setFlow(null);
    slashAnchorRef.current = null;
    blockControls.current?.refresh(); imageControls.current?.refresh(); tableControls.current?.refresh();
  }, [props.mode]);
  useEffect(() => {
    if (props.mode !== 'read' || !readingRef.current) return;
    const port = readingRef.current, page = document.createElement('div');
    page.className = 'vditor-reset note-reading-content';
    port.replaceChildren(page);
    const cancel = restoreModeScroll(port, [page]);
    void renderReading(page, value, props.documentId, props.resolveAsset)
      .then(() => {
        if (propsRef.current.mode !== 'read' || port.firstElementChild !== page || !page.isConnected) return;
        setReadingPage(page);
        updateActiveHeading();
      })
      .catch(error => { if (page.isConnected) propsRef.current.onError?.(`预览失败：${String(error)}`); });
    return () => {
      if (propsRef.current.mode === 'read') prepareModeChange();
      cancel();
    };
  }, [props.mode, value, ready]);

  function clearFindHighlights() {
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
      CSS.highlights.delete('typepro-find');
      CSS.highlights.delete('typepro-find-current');
    }
  }

  function applyFindHighlights(targets: DOMSearchTarget[], activeIdx: number) {
    if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return;
    const allRanges: Range[] = [];
    const curRanges: Range[] = [];
    targets.forEach((t, idx) => {
      if (t.kind === 'dom-range') {
        allRanges.push(t.range);
        if (idx === activeIdx) curRanges.push(t.range);
      }
    });
    if (allRanges.length) CSS.highlights.set('typepro-find', new Highlight(...allRanges));
    else CSS.highlights.delete('typepro-find');
    if (curRanges.length) CSS.highlights.set('typepro-find-current', new Highlight(...curRanges));
    else CSS.highlights.delete('typepro-find-current');
  }

  function revealFindMatch(index: number) {
    layoutScroll.current?.cancel();
    if (props.mode === 'source') {
      const match = findTextMatches(buffer.current.value, findQuery, findCaseSensitive)[index];
      if (match) sourceEditorRef.current?.selectRange(match.start, match.end);
      return;
    }
    const target = findTargetsRef.current[index];
    if (!target) return;
    if (target.collapsedCodeBlock) unfoldCodeBlock(target.collapsedCodeBlock, props.documentId);
    const scroller = modeViewport(props.mode);
    if (!scroller) return;
    const align = () => {
      if (target.kind === 'code-widget') {
        if (mountRef.current) getBlockCodeEditor(mountRef.current, target.block)?.selectRange(target.from, target.to);
        return;
      }
      const hit = [...target.range.getClientRects()].find(rect => rect.width && rect.height);
      if (!hit) return;
      const view = scroller.getBoundingClientRect();
      const bar = rootRef.current?.querySelector('.note-find-bar')?.getBoundingClientRect();
      const top = bar && hit.right > bar.left && hit.left < bar.right ? Math.max(view.top, bar.bottom) : view.top;
      if (hit.top < top || hit.bottom > view.bottom) scroller.scrollTop += (hit.top + hit.bottom - top - view.bottom) / 2;
    };
    const images = scroller.querySelectorAll('img');
    if (images.length) followLayout(scroller, images, 'find', align);
    else align();
  }

  useEffect(() => {
    if (!findOpen || !findQuery) {
      if (layoutScroll.current?.purpose === 'find') layoutScroll.current.cancel();
      revealedFind.current = null;
      findTargetsRef.current = [];
      setFindTotal(0);
      setFindIndex(0);
      clearFindHighlights();
      return;
    }
    if (props.mode === 'edit' && !ready) return;
    if (props.mode === 'read' && (!readingPage || readingPage !== readingRef.current?.firstElementChild)) return;
    const container = props.mode === 'read' ? readingPage : editorRef.current?.vditor.ir?.element;
    const targets = props.mode !== 'source' && container ? collectDOMMatches(
      container, findQuery, findCaseSensitive,
      props.mode === 'edit' && mountRef.current ? block => getBlockCodeEditor(mountRef.current!, block)?.getValue() : undefined,
    ) : [];
    findTargetsRef.current = targets;
    const total = props.mode === 'source' ? findTextMatches(buffer.current.value, findQuery, findCaseSensitive).length : targets.length;
    const firstReveal = revealedFind.current?.query !== findQuery || revealedFind.current?.caseSensitive !== findCaseSensitive;
    const index = firstReveal || !total ? 0 : Math.min(findIndex, total - 1);
    setFindTotal(total);
    setFindIndex(index);
    applyFindHighlights(targets, index);
    const fromHome = openingFind.current === findQuery && props.mode === 'edit';
    if (fromHome) {
      openingFind.current = undefined;
      if (!total && findTextMatches(buffer.current.value, findQuery).length) {
        props.onRequestFindSource?.();
        return;
      }
    }
    if (!total) {
      if (layoutScroll.current?.purpose === 'find') layoutScroll.current.cancel();
      revealedFind.current = null;
    } else if (firstReveal) {
      revealedFind.current = { query: findQuery, caseSensitive: findCaseSensitive };
      revealFindMatch(index);
    }
  }, [findOpen, findQuery, findCaseSensitive, props.mode, value, ready, readingPage]);

  function stepFind(delta: 1 | -1) {
    if (!findTotal) return;
    const index = (findIndex + delta + findTotal) % findTotal;
    setFindIndex(index);
    applyFindHighlights(findTargetsRef.current, index);
    revealFindMatch(index);
  }

  function replaceCurrentFind() {
    if (!findQuery || !findTotal || props.mode === 'read') return;
    if (props.mode === 'source') {
      const cm = sourceEditorRef.current;
      if (!cm) return;
      const matches = findTextMatches(cm.getValue(), findQuery, findCaseSensitive);
      const m = matches[findIndex];
      if (!m) return;
      cm.replaceRange(m.start, m.end, findReplacement, true);
      return;
    }
    const target = findTargetsRef.current[findIndex];
    const editor = editorRef.current;
    if (!target || !editor) return;
    if (target.kind === 'code-widget' && mountRef.current) {
      const cm = getBlockCodeEditor(mountRef.current, target.block);
      cm?.replaceRange(target.from, target.to, findReplacement);
      collect();
      return;
    }
    if (target.kind === 'dom-range') {
      runIRTransaction(editor.vditor, () => {
        target.range.deleteContents();
        target.range.insertNode(document.createTextNode(findReplacement));
        collect();
        return true;
      });
    }
  }

  function replaceAllFind() {
    if (!findQuery || !findTotal || props.mode === 'read') return;
    if (props.mode === 'source') {
      const cm = sourceEditorRef.current;
      if (!cm) return;
      const cur = cm.getValue();
      const res = replaceTextMatches(cur, findQuery, findReplacement, { caseSensitive: findCaseSensitive });
      if (res.count > 0) cm.replaceRange(0, cur.length, res.text);
      return;
    }
    const editor = editorRef.current;
    if (!editor) return;
    const targets = [...findTargetsRef.current].reverse();
    runIRTransaction(editor.vditor, () => {
      for (const t of targets) {
        if (t.kind === 'code-widget' && mountRef.current) {
          getBlockCodeEditor(mountRef.current, t.block)?.replaceRange(t.from, t.to, findReplacement);
        } else if (t.kind === 'dom-range') {
          t.range.deleteContents();
          t.range.insertNode(document.createTextNode(findReplacement));
        }
      }
      collect();
      return true;
    });
  }

  function jumpToAnchorOrFootnote(target: HTMLElement, container: HTMLElement): boolean {
    const tocTarget = target.closest<HTMLElement>('[data-target-id]')?.dataset.targetId;
    if (tocTarget) {
      container.querySelector(`#${CSS.escape(tocTarget)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
    const fnRef = target.closest<HTMLElement>('sup[data-type="footnotes-ref"]');
    if (fnRef) {
      const label = fnRef.getAttribute('data-footnotes-label') || fnRef.textContent?.replace(/[\[\]]/g, '').trim();
      const def = [...container.querySelectorAll<HTMLElement>('[data-type="footnotes-def"]')].find(el =>
        (el.getAttribute('data-footnotes-label') || el.textContent || '').includes(label || ''),
      );
      def?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return true;
    }
    const fnDef = target.closest<HTMLElement>('[data-type="footnotes-def"]');
    if (fnDef && target.closest('a, .vditor-ir__marker')) {
      const label = fnDef.getAttribute('data-footnotes-label');
      const ref = [...container.querySelectorAll<HTMLElement>('sup[data-type="footnotes-ref"]')].find(el =>
        !label || (el.getAttribute('data-footnotes-label') || el.textContent || '').includes(label),
      );
      ref?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return true;
    }
    const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
    if (anchor) {
      const hash = anchor.getAttribute('href') || '';
      const rawId = decodeURIComponent(hash.slice(1));
      if (!rawId) return false;
      const byId = container.querySelector<HTMLElement>(`#${CSS.escape(rawId)}`);
      if (byId) {
        byId.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return true;
      }
      const norm = rawId.toLowerCase().replace(/\s+/g, '-');
      const headings = [...container.querySelectorAll<HTMLElement>(HEADING_SELECTOR)];
      const matched = headings.find(h => {
        const txt = (h.textContent || '').replace(/\u200b/g, '').trim().toLowerCase();
        return txt === rawId.toLowerCase() || txt.replace(/\s+/g, '-') === norm;
      });
      if (matched) {
        matched.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return true;
      }
    }
    return false;
  }

  function changeCodeLanguage(select: HTMLSelectElement) {
    const editor = editorRef.current;
    const block = select.closest('[data-type="code-block"]');
    const code = block?.querySelector(':scope > pre > code');
    const info = block?.querySelector('[data-type="code-block-info"]');
    if (!editor || !code || !info) return;
    runIRTransaction(editor.vditor, () => {
      code.className = select.value === 'plaintext' ? '' : `language-${select.value}`;
      info.textContent = '\u200b' + (select.value === 'plaintext' ? '' : select.value);
      enhanceEditor(mountRef.current!, propsRef.current.documentId);
      collect();
      return true;
    });
  }

  return <div ref={rootRef} className={`markdown-editor mode-${props.mode}`} data-theme={props.theme || 'light'} data-document-id={props.documentId}
    onCompositionStartCapture={event => {
      if ((event.target as HTMLElement).closest('.cm-editor')) return;
      commitCodeHistory();
      imeGuard.current.onCompositionStart();
      const field = editorRef.current?.vditor.ir?.element;
      const sel = window.getSelection();
      const anchor = sel?.anchorNode;
      const item = anchor && field?.contains(anchor)
        ? (anchor.nodeType === Node.ELEMENT_NODE ? anchor as HTMLElement : anchor.parentElement)?.closest<HTMLElement>('li,p[data-block]')
        : null;
      composingIndentRef.current = item ? listIndent(item) : 0;
    }}
    onCompositionEndCapture={event => {
      if ((event.target as HTMLElement).closest('.cm-editor')) return;
      imeGuard.current.onCompositionEnd(event.timeStamp);
      const savedIndent = composingIndentRef.current;
      composingIndentRef.current = 0;
      requestAnimationFrame(() => {
        if (!alive.current || propsRef.current.mode !== 'edit') return;
        const field = editorRef.current?.vditor.ir?.element;
        if (field && savedIndent > 0) {
          const sel = window.getSelection();
          const anchor = sel?.anchorNode;
          const item = anchor && field.contains(anchor)
            ? (anchor.nodeType === Node.ELEMENT_NODE ? anchor as HTMLElement : anchor.parentElement)?.closest<HTMLElement>('li,p[data-block]')
            : null;
          if (item && listIndent(item) < savedIndent) {
            setListIndent(item, savedIndent);
          }
        }
        collect();
      });
    }}
    onKeyUpCapture={event => { if (!(event.target as HTMLElement).closest('.cm-editor')) imeGuard.current.onKeyUp(event.nativeEvent); }}
    onPointerDownCapture={() => { imeGuard.current.onPointerDown(); }}
    onBlurCapture={event => { if (!rootRef.current?.contains(event.relatedTarget as Node | null)) imeGuard.current.onBlur(); }}
    onKeyDownCapture={event => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && (event.code === 'KeyZ' || event.code === 'KeyY')) historyIntent.current = event.code === 'KeyY' || event.shiftKey ? 'redo' : 'undo';
      if (imeGuard.current.isComposing || isIMEConfirmEvent(event) || (event.target as HTMLElement).closest('.editor-slash-menu,.editor-link-dialog,.editor-tools,.note-find-bar,.cm-editor,[role=dialog]')) return;
      const target = event.target as HTMLElement;
      const control = target.closest('[data-typepro-block-controls],[data-typepro-image-resize],[data-typepro-table-controls]');
      const isEditor = mountRef.current?.contains(target) || control;
      if (!isEditor || propsRef.current.mode === 'read') return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && (event.code === 'KeyZ' || event.code === 'KeyY')) {
        event.preventDefault(); event.stopPropagation(); executeCommand(event.code === 'KeyY' || event.shiftKey ? 'redo' : 'undo'); return;
      }
      if (control) return;
      if (['Backspace', 'Delete', 'Enter', 'Tab'].includes(event.key)) commitCodeHistory();
      const shortcut = EDITOR_SHORTCUTS.find(item => matchesEditorShortcut(event.nativeEvent, item.binding));
      if (shortcut) { event.preventDefault(); event.stopPropagation(); executeCommand(shortcut.id); }
    }}
    onClickCapture={event => {
      const target = event.target as HTMLElement;
      const fold = target.closest<HTMLButtonElement>('[data-fold-code]');
      if (fold) { event.preventDefault(); event.stopPropagation(); toggleCodeFold(fold, propsRef.current.documentId, propsRef.current.onError); return; }
      const editFlow = target.closest<HTMLButtonElement>('[data-edit-flow]');
      if (editFlow) { event.preventDefault(); event.stopPropagation(); openFlow(editFlow.closest('[data-type="code-block"]')); return; }
      const format = target.closest<HTMLButtonElement>('[data-format-code]');
      if (format && mountRef.current) { event.preventDefault(); event.stopPropagation(); formatEditorCodeBlock(format, mountRef.current); return; }
      const copy = target.closest<HTMLButtonElement>('[data-copy-code]');
      if (copy) {
        event.preventDefault(); event.stopPropagation();
        const text = codeBlockText(copy);
        void navigator.clipboard.writeText(text).then(() => { if (copy.isConnected) { copy.dataset.copied = 'true'; copy.title = '已复制'; window.setTimeout(() => { if (copy.isConnected) { delete copy.dataset.copied; copy.title = '复制代码'; } }, 1400); } }).catch(() => propsRef.current.onError?.('复制失败'));
        return;
      }
      if (target.closest('[data-code-language]')) { event.stopPropagation(); return; }

      if (propsRef.current.mode === 'edit' && editorRef.current) {
        const checkbox = target.closest<HTMLInputElement>('li.vditor-task > input[type="checkbox"]');
        if (checkbox && mountRef.current?.contains(checkbox)) {
          // Native activation has already toggled checked. Vditor expects the click and its ensuing input.
          runIRTransaction(editorRef.current.vditor, () => {
            if (checkbox.checked) checkbox.setAttribute('checked', 'checked');
            else checkbox.removeAttribute('checked');
            checkbox.parentElement!.classList.toggle('vditor-task--done', checkbox.checked);
            collect();
            return true;
          });
          return;
        }
        const calloutInfo = target.closest<HTMLElement>('blockquote.callout > .callout-info');
        if (calloutInfo && mountRef.current?.contains(calloutInfo) && (event.altKey || event.clientX - calloutInfo.getBoundingClientRect().left <= 30)) {
          const callout = calloutInfo.closest<HTMLElement>('blockquote.callout');
          if (callout) {
            event.preventDefault();
            event.stopPropagation();
            const current = (callout.getAttribute('data-subtype') || 'NOTE').toUpperCase();
            const idx = CALLOUT_TYPES.indexOf(current as typeof CALLOUT_TYPES[number]);
            const nextType = CALLOUT_TYPES[(idx + 1) % CALLOUT_TYPES.length];
            const lute = editorRef.current.vditor.lute;
            runIRTransaction(editorRef.current.vditor, () => {
              const copy = callout.cloneNode(true) as HTMLElement;
              stripCalloutIcons(copy);
              const nextMd = lute.VditorIRDOM2Md(copy.outerHTML).replace(/^(\s*>\s*)\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i, `$1[!${nextType}]`);
              const spun = document.createElement('template');
              spun.innerHTML = lute.Md2VditorIRDOM(nextMd);
              if (spun.content.firstElementChild) callout.replaceWith(spun.content.firstElementChild);
              collect();
              return true;
            });
            return;
          }
        }
        const field = editorRef.current.vditor.ir?.element;
        if (field && field.contains(target) && jumpToAnchorOrFootnote(target, field)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
    }}
    onPasteCapture={event => {
      if ((event.target as HTMLElement).closest('.cm-editor')) return;
      commitCodeHistory();
      const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
      if (props.mode !== 'read' && files.length) { event.preventDefault(); event.stopPropagation(); rememberSelection(); void addImages(files); return; }
      if (props.mode === 'edit' && !imeGuard.current.isComposing) {
        const plain = event.clipboardData.getData('text/plain').trim();
        if (/^(?:https?:\/\/\S+|mailto:[^\s<>]+)$/i.test(plain)) {
          rememberSelection();
          const selected = selectedText();
          if (selected && !selected.includes('\n')) {
            event.preventDefault();
            event.stopPropagation();
            const escapedLabel = selected.replace(/[\[\]\\]/g, '\\$&');
            insertText(`[${escapedLabel}](<${plain.replace(/[<>]/g, '')}>)`);
          }
        }
      }
    }}
    onDragOver={event => { if (!(event.target as HTMLElement).closest('.cm-editor') && props.mode !== 'read' && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDropCapture={event => {
      if (props.mode === 'read' || (event.target as HTMLElement).closest('.cm-editor')) return;
      commitCodeHistory();
      const files = [...event.dataTransfer.files].filter(file => file.type.startsWith('image/'));
      if (files.length) { event.preventDefault(); event.stopPropagation(); rememberSelection(); void addImages(files); }
    }}>
    {props.mode === 'edit' ? <EditorToolbar onCommand={executeCommand} onStyle={styleSelection} rememberSelection={rememberSelection} activeFont={activeStyle.fontFamily} activeHeading={activeStyle.heading} /> : null}
    {props.documentTools}
    <div className="editor-body-flex">
      {props.documentOutline}
      <div className="editor-surface">
        <FindBar
          open={findOpen}
          showReplace={findShowReplace}
          canReplace={props.mode !== 'read'}
          query={findQuery}
          replacement={findReplacement}
          caseSensitive={findCaseSensitive}
          currentIndex={findIndex}
          total={findTotal}
          onQueryChange={setFindQuery}
          onReplacementChange={setFindReplacement}
          onToggleCase={() => setFindCaseSensitive(v => !v)}
          onToggleReplace={() => setFindShowReplace(v => !v)}
          onStep={stepFind}
          onReplaceCurrent={replaceCurrentFind}
          onReplaceAll={replaceAllFind}
          onClose={() => { setFindOpen(false); clearFindHighlights(); if (props.mode === 'source') sourceEditorRef.current?.focus(); else if (props.mode === 'edit') restoreSelection(); }}
        />
        <div ref={mountRef} className="markdown-visual" hidden={props.mode !== 'edit'} aria-busy={!ready} />
        <div ref={readingRef} className="markdown-reading" hidden={props.mode !== 'read'} onScroll={updateActiveHeading} onClick={event => {
          if (readingRef.current && jumpToAnchorOrFootnote(event.target as HTMLElement, readingRef.current)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }} />
        <div ref={sourceMountRef} className="markdown-source" hidden={props.mode !== 'source'} />
      </div>
    </div>
    {tableOpen ? <TableDialog onInsert={markdown => { setTableOpen(false); insertText(markdown); }} onClose={() => { setTableOpen(false); restoreSelection(); }} /> : null}
    {flow ? <FlowDesigner source={flow.source} onSave={saveFlow} onClose={() => { setFlow(null); restoreSelection(); }} /> : null}
    {slash ? <SlashMenu {...slash} onCommand={insertCommand} onClose={closeSlash} /> : null}
    {linkDialog ? <div className="editor-dialog-backdrop"><form className="editor-link-dialog" role="dialog" aria-modal="true" aria-label={linkDialog.kind === 'image' ? '插入图片' : '插入链接'} onSubmit={event => {
      event.preventDefault();
      const url = linkDialog.url.trim();
      if (!url || /^(?:javascript|data|vbscript|file):/i.test(url) || /[\r\n]/.test(url)) { setLinkDialog({ ...linkDialog, error: '请输入有效地址' }); return; }
      const label = linkDialog.label.replace(/[\[\]\\]/g, '\\$&');
      setLinkDialog(null); insertText(`${linkDialog.kind === 'image' ? '!' : ''}[${label}](<${url.replace(/[<>]/g, '')}>)`);
    }} onKeyDown={event => { if (isIMEConfirmEvent(event)) return; trapDialogKeys(event, () => { setLinkDialog(null); restoreSelection(); }); }}>
      <header><h2>{linkDialog.kind === 'image' ? '插入图片' : '插入链接'}</h2><button type="button" aria-label="关闭" onClick={() => { setLinkDialog(null); restoreSelection(); }}><X size={18} /></button></header>
      <label>{linkDialog.kind === 'image' ? '图片说明' : '显示文字'}<input autoFocus value={linkDialog.label} onChange={event => setLinkDialog({ ...linkDialog, label: event.target.value })} /></label>
      <label>{linkDialog.kind === 'image' ? '图片地址' : '链接地址'}<input placeholder="https://" value={linkDialog.url} onChange={event => setLinkDialog({ ...linkDialog, url: event.target.value, error: '' })} /></label>
      {linkDialog.error ? <p role="alert">{linkDialog.error}</p> : null}
      {linkDialog.kind === 'image' ? <button type="button" className="editor-local-image" onClick={() => fileRef.current?.click()}>选择本地图片</button> : null}
      <footer><button type="button" onClick={() => { setLinkDialog(null); restoreSelection(); }}>取消</button><button type="submit">插入</button></footer>
    </form></div> : null}
    <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={event => { void addImages([...event.target.files || []]); event.target.value = ''; }} />
  </div>;
}
