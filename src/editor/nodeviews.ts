import type { Node as PMNode } from 'prosemirror-model';
import { paragraphAtBoundary } from './paragraph-boundary';
import type { DecorationSource, EditorView, NodeView } from 'prosemirror-view';
import { codeSearchHits } from './code-editor-state';
import { renderFlowPreview, cancelFlowPreview } from '../flow/preview';
import { mountCodeEditor, type CodeEditorHandle } from './CodeMirrorEditor';
import { loadFolds, saveFolds } from './folding';
import { extractHeadings } from './markdown';

const CODE_LANGUAGES: [string, string][] = [
  ['typescript', 'TypeScript'], ['javascript', 'JavaScript'], ['python', 'Python'], ['java', 'Java'],
  ['json', 'JSON'], ['css', 'CSS'], ['xml', 'HTML'], ['bash', 'Shell'], ['sql', 'SQL'],
  ['rust', 'Rust'], ['go', 'Go'], ['markdown', 'Markdown'], ['plaintext', '纯文本'],
];

interface KatexGlobal { render(tex: string, el: HTMLElement, opts: Record<string, unknown>): void }
let katexPromise: Promise<KatexGlobal> | undefined;

function loadKatex(): Promise<KatexGlobal> {
  if (!katexPromise) {
    katexPromise = new Promise((resolve, reject) => {
      const win = window as unknown as { katex?: KatexGlobal };
      if (win.katex?.render) return resolve(win.katex);
      if (!document.getElementById('tp-katex-css')) {
        const l = Object.assign(document.createElement('link'), { id: 'tp-katex-css', rel: 'stylesheet', href: '/vendor/katex/katex.min.css' });
        document.head.append(l);
      }
      const s = Object.assign(document.createElement('script'), { src: '/vendor/katex/katex.min.js', async: true });
      s.onload = () => win.katex?.render ? resolve(win.katex) : (katexPromise = undefined, reject(new Error('KaTeX 加载失败')));
      s.onerror = () => (katexPromise = undefined, reject(new Error('KaTeX 加载失败')));
      document.head.append(s);
    });
  }
  return katexPromise;
}

export function sanitizeHtmlFragment(raw: string): DocumentFragment {
  const parsed = new DOMParser().parseFromString(`<div>${raw}</div>`, 'text/html');
  const root = parsed.body.firstElementChild || parsed.body;
  root.querySelectorAll('script,iframe,object,embed,link,meta,base,form,style,svg').forEach((n) => n.remove());
  for (const node of root.querySelectorAll('*')) {
    for (const a of [...node.attributes]) {
      const name = a.name.toLowerCase();
      if (name.startsWith('on') || ((name === 'href' || name === 'src' || name === 'action') && /^\s*javascript:/i.test(a.value))) {
        node.removeAttribute(a.name);
      }
    }
  }
  const frag = document.createDocumentFragment();
  for (const child of Array.from(root.childNodes)) frag.append(document.importNode(child, true));
  return frag;
}

export interface NodeViewContext {
  getDocumentId: () => string;
  getTheme: () => 'light' | 'dark';
  resolveAssetUrl: (src: string) => string | Promise<string>;
  onOpenFlow: (source: string, commit: (next: string) => void) => void;
  onError?: (msg: string) => void;
  onEditableChange?: (cb: (editable: boolean) => void) => () => void;
  onDocChange?: (cb: (doc: PMNode) => void) => () => void;
  scrollToHeading?: (index: number) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const iconBtn = (title: string, svg: string, onClick: () => void, cls?: string) => {
  const b = el('button', cls);
  b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.innerHTML = svg;
  b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
  return b;
};

const SVG_CHEVRON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m8 10 4 4 4-4"/></svg>';
const SVG_COPY = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="8" width="12" height="13" rx="2"/><path d="M6 16H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2"/></svg>';
const SVG_FMT = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H6a2 2 0 0 0-2 2v4a3 3 0 0 1-2 3 3 3 0 0 1 2 3v4a2 2 0 0 0 2 2h2m8-18h2a2 2 0 0 1 2 2v4a3 3 0 0 0 2 3 3 3 0 0 0-2 3v4a2 2 0 0 1-2 2h-2M10 8h4m-4 4h4m-4 4h4"/></svg>';

function createCodeBlockView(node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext, inner: DecorationSource): NodeView {
  let current = node, cm: CodeEditorHandle | null = null, syncing = false;
  const dom = el('div', 'note-codebox'); dom.dataset.tpBlock = 'code_block';
  const header = el('div', 'note-codehead');
  const foldKey = node.attrs.foldId || `${ctx.getDocumentId()}:${node.textContent.slice(0, 40)}`;
  let collapsed = loadFolds(ctx.getDocumentId()).some((f) => f.id === foldKey && f.collapsed);

  let revealHit = false;
  const applyFold = () => {
    const hidden = collapsed && !revealHit;
    dom.classList.toggle('note-code-collapsed', hidden);
    foldBtn.setAttribute('aria-expanded', String(!hidden));
  };
  const foldBtn = iconBtn('折叠代码块', SVG_CHEVRON, () => {
    collapsed = !collapsed || revealHit; revealHit = false; applyFold();
    const list = loadFolds(ctx.getDocumentId()).filter((f) => f.id !== foldKey);
    list.push({ id: foldKey, code: current.textContent, collapsed });
    try { saveFolds(ctx.getDocumentId(), list); } catch { /* ignore */ }
  }, 'note-code-fold');

  const select = el('select'); select.setAttribute('aria-label', '代码语言');
  const addLang = (id: string, label: string) => { const o = el('option', undefined, label); o.value = id; select.append(o); };
  const lang = current.attrs.language || 'plaintext';
  for (const [id, label] of CODE_LANGUAGES) addLang(id, label);
  if (!CODE_LANGUAGES.some(([id]) => id === lang)) addLang(lang, lang);
  select.value = lang; select.disabled = !view.editable;
  select.addEventListener('change', () => {
    const pos = getPos();
    if (pos === undefined || !view.editable) return;
    cm?.setLanguage(select.value);
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, language: select.value === 'plaintext' ? '' : select.value }));
  });

  const lineCount = el('span', 'note-code-lines');
  const setLines = (t: string) => { lineCount.textContent = `${t.replace(/\n$/, '').split('\n').length} 行`; };
  setLines(current.textContent);

  const fmtBtn = iconBtn('格式化代码 · ⌥ ⇧ F', SVG_FMT, () => void cm?.format());
  const copyBtn = iconBtn('复制代码', SVG_COPY, () => {
    void navigator.clipboard?.writeText(current.textContent).then(() => {
      copyBtn.classList.add('is-copied'); setTimeout(() => copyBtn.classList.remove('is-copied'), 1200);
    });
  });
  fmtBtn.hidden = !view.editable;
  header.append(foldBtn, select, lineCount, fmtBtn, copyBtn);

  const host = el('div', 'note-code-content');
  dom.append(header, host);
  applyFold();

  cm = mountCodeEditor(host, {
    value: current.textContent, language: lang, readOnly: !view.editable, onFormatError: ctx.onError,
    onExit(side) {
      const pos = getPos();
      if (pos === undefined || !view.editable) return false;
      const tr = paragraphAtBoundary(view.state, side < 0 ? pos : pos + current.nodeSize, side);
      if (!tr) return false;
      view.dispatch(tr);
      view.focus();
      return true;
    },
    onChange(next) {
      if (syncing || !view.editable) return;
      const pos = getPos();
      if (pos === undefined || next === current.textContent) return;
      syncing = true;
      try {
        setLines(next);
        view.dispatch(view.state.tr.replaceWith(pos + 1, pos + 1 + current.content.size, next ? view.state.schema.text(next) : []));
      } finally { syncing = false; }
    },
  });
  const syncEditable = (editable: boolean) => {
    select.disabled = !editable;
    fmtBtn.hidden = !editable;
    cm?.setReadOnly(!editable);
  };
  const offEditable = ctx.onEditableChange?.(syncEditable);
  let hasHits = false;
  const showMatches = (source: DecorationSource) => {
    const hits = codeSearchHits(source);
    if (!hits.length && !hasHits) return;
    hasHits = hits.length > 0;
    revealHit = hits.some(hit => hit.current);
    applyFold();
    // A code edit dispatches into ProseMirror during CodeMirror's update.
    if (syncing) queueMicrotask(() => cm?.highlight(hits));
    else cm?.highlight(hits);
  };
  showMatches(inner);

  return {
    dom, stopEvent: () => true, ignoreMutation: () => true,
    update(next, _outer, inner) {
      if (next.type !== current.type) return false;
      current = next;
      const nextLang = next.attrs.language || 'plaintext';
      if (select.value !== nextLang) {
        if (![...select.options].some((o) => o.value === nextLang)) addLang(nextLang, nextLang);
        select.value = nextLang; cm?.setLanguage(nextLang);
      }
      syncEditable(view.editable);
      if (!syncing && cm && cm.getValue() !== next.textContent) { syncing = true; cm.setValue(next.textContent); syncing = false; }
      showMatches(inner);
      setLines(next.textContent);
      return true;
    },
    destroy() { offEditable?.(); cm?.destroy(); cm = null; },
  };
}

function createFlowBlockView(node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext): NodeView {
  let current = node;
  const dom = el('div', 'note-flow-block'); dom.dataset.tpBlock = 'flow_block';
  const header = el('div', 'note-codehead'); header.append(el('span', undefined, '流程图'));
  const editBtn = el('button', undefined, '编辑'); editBtn.type = 'button';
  editBtn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!view.editable) return;
    ctx.onOpenFlow(current.attrs.content || '', (src) => {
      const pos = getPos();
      if (pos !== undefined) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { content: src }));
    });
  });
  editBtn.hidden = !view.editable;
  header.append(editBtn);
  const offEditable = ctx.onEditableChange?.((editable) => { editBtn.hidden = !editable; });
  const preview = el('div', 'note-diagram');
  dom.append(header, preview);
  void renderFlowPreview(preview, current.attrs.content || '');
  return {
    dom, ignoreMutation: () => true,
    stopEvent: (e) => e.target instanceof HTMLElement && !!e.target.closest('button'),
    update(next) {
      if (next.type !== current.type) return false;
      editBtn.hidden = !view.editable;
      if (next.attrs.content !== current.attrs.content) { current = next; void renderFlowPreview(preview, current.attrs.content || ''); }
      return true;
    },
    destroy() { offEditable?.(); cancelFlowPreview(preview); },
  };
}

/** Shared preview <-> source editor NodeView for Math (block/inline) and HTML blocks. */
function createSourceBlockView(
  node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext,
  opts: { tag: 'div' | 'span'; cls: string; blockType?: string; multiline: boolean; clickToEdit?: boolean; render: (dom: HTMLElement, content: string, openEditor: () => void) => void },
): NodeView {
  let current = node, editing = false;
  const dom = el(opts.tag, opts.cls);
  if (opts.blockType) dom.dataset.tpBlock = opts.blockType;

  const showPreview = () => { editing = false; opts.render(dom, current.attrs.content || '', openEditor); };
  const openEditor = () => {
    if (!view.editable || editing) return;
    editing = true;
    const input = el(opts.multiline ? 'textarea' : 'input', 'tp-inline-source') as HTMLInputElement | HTMLTextAreaElement;
    input.value = current.attrs.content || '';
    if (opts.multiline) (input as HTMLTextAreaElement).rows = Math.max(2, Math.min(18, input.value.split('\n').length + 1));
    const commit = () => {
      const pos = getPos();
      if (pos !== undefined && input.value !== current.attrs.content) {
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { content: input.value }));
      }
      showPreview();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      const e = ev as KeyboardEvent; e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); showPreview(); view.focus(); }
      else if (e.key === 'Enter' && (!opts.multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); view.focus(); }
    });
    dom.replaceChildren(input);
    input.focus();
  };

  if (opts.clickToEdit) dom.addEventListener('click', (e) => { if (view.editable && !editing) { e.stopPropagation(); openEditor(); } });
  const offEditable = ctx.onEditableChange?.(() => { showPreview(); });
  showPreview();
  return {
    dom, ignoreMutation: () => true,
    stopEvent: (e) => editing || (e.target instanceof HTMLElement && !!e.target.closest('button')),
    update(next) { if (next.type !== current.type) return false; current = next; if (!editing) showPreview(); return true; },
    destroy() { offEditable?.(); },
  };
}

const createMathView = (node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext, displayMode: boolean) =>
  createSourceBlockView(node, view, getPos, ctx, {
    tag: displayMode ? 'div' : 'span', cls: displayMode ? 'tp-math-block' : 'tp-math-inline',
    blockType: displayMode ? 'math_block' : undefined, multiline: displayMode, clickToEdit: true,
    render(dom, raw) {
      dom.replaceChildren();
      const tex = raw.trim();
      if (!tex) { dom.textContent = displayMode ? '点击输入数学公式 (LaTeX)' : '$公式$'; return; }
      void loadKatex()
        .then((k) => { if (dom.isConnected && !dom.querySelector('.tp-inline-source')) k.render(tex, dom, { displayMode, throwOnError: false, strict: 'ignore' }); })
        .catch(() => { if (!dom.querySelector('.tp-inline-source')) dom.textContent = tex; });
    },
  });

const createHtmlBlockView = (node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext) =>
  createSourceBlockView(node, view, getPos, ctx, {
    tag: 'div', cls: 'tp-html-block', blockType: 'html_block', multiline: true,
    render(dom, raw, openEditor) {
      const preview = el('div', 'tp-html-preview');
      preview.replaceChildren(sanitizeHtmlFragment(raw));
      dom.replaceChildren();
      if (view.editable) {
        const bar = el('div', 'tp-html-bar'), btn = el('button', undefined, 'HTML 源码');
        btn.type = 'button'; btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openEditor(); });
        bar.append(btn); dom.append(bar);
      }
      dom.append(preview);
    },
  });

function createTocView(_node: PMNode, view: EditorView, ctx: NodeViewContext): NodeView {
  const dom = el('nav', 'tp-toc');
  dom.setAttribute('aria-label', '文档目录');
  dom.dataset.tpBlock = 'toc';
  let lastKey = '';

  const render = (doc: PMNode) => {
    const headings = extractHeadings(doc);
    const key = headings.map((h) => `${h.level}:${h.text}`).join('\n');
    if (key === lastKey && dom.childNodes.length) return;
    lastKey = key;
    const title = el('div', 'tp-toc-title', '目录');
    if (!headings.length) {
      dom.replaceChildren(title, el('div', 'tp-toc-empty', '暂无标题'));
      return;
    }
    const minLevel = Math.min(...headings.map((h) => h.level));
    const list = el('ul', 'tp-toc-list');
    headings.forEach((h, idx) => {
      const li = el('li', 'tp-toc-item');
      li.style.paddingLeft = `${Math.max(0, h.level - minLevel) * 14}px`;
      const btn = el('button', 'tp-toc-link', h.text);
      btn.type = 'button';
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); ctx.scrollToHeading?.(idx); });
      li.append(btn);
      list.append(li);
    });
    dom.replaceChildren(title, list);
  };

  render(view.state.doc);
  const offDoc = ctx.onDocChange?.(render);
  return {
    dom, ignoreMutation: () => true, stopEvent: () => true,
    update(next) { if (next.type.name !== 'toc') return false; render(view.state.doc); return true; },
    destroy() { offDoc?.(); },
  };
}

function createImageView(node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext): NodeView {
  let current = node;
  const dom = el('span', 'tp-image-wrap'); dom.dataset.tpBlock = 'image';
  const img = el('img'); img.draggable = false; dom.append(img);

  const apply = (n: PMNode) => {
    img.alt = n.attrs.alt || '';
    if (n.attrs.title) img.title = n.attrs.title; else img.removeAttribute('title');
    if (n.attrs.width) img.style.width = `${n.attrs.width}px`; else img.style.removeProperty('width');
    const src = String(n.attrs.src || '');
    if (src.startsWith('../../assets/')) {
      const r = ctx.resolveAssetUrl(src);
      if (typeof r === 'string') img.src = r;
      else void r.then((u) => { if (dom.isConnected) img.src = u; }).catch(() => {});
    } else img.src = src;
  };

  const handles: HTMLSpanElement[] = [];
  for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
    const h = el('span', `tp-img-handle tp-img-handle-${corner}`);
    h.hidden = !view.editable;
    h.addEventListener('pointerdown', (e) => {
      if (!view.editable) return;
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, startW = img.getBoundingClientRect().width || Number(current.attrs.width) || 320;
      const maxW = dom.parentElement?.clientWidth || 760, dir = corner.endsWith('e') ? 1 : -1;
      let nextW = Math.round(startW);
      const onMove = (ev: PointerEvent) => { nextW = Math.max(48, Math.min(maxW, Math.round(startW + (ev.clientX - startX) * dir))); img.style.width = `${nextW}px`; };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp);
        const pos = getPos();
        if (pos !== undefined && nextW !== current.attrs.width) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, width: nextW }));
      };
      window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
    });
    handles.push(h);
    dom.append(h);
  }
  const offEditable = ctx.onEditableChange?.((editable) => { handles.forEach((h) => { h.hidden = !editable; }); });
  apply(current);
  return {
    dom, ignoreMutation: () => true,
    stopEvent: (e) => e.target instanceof HTMLElement && e.target.classList.contains('tp-img-handle'),
    update(next) { if (next.type !== current.type) return false; current = next; handles.forEach((h) => { h.hidden = !view.editable; }); apply(next); return true; },
    destroy() { offEditable?.(); },
  };
}

function createListItemView(node: PMNode, view: EditorView, getPos: () => number | undefined, ctx: NodeViewContext): NodeView {
  let current = node, checkbox: HTMLInputElement | null = null;
  const dom = el('li'), contentDOM = el('div', 'tp-li-body');
  const sync = (n: PMNode) => {
    const i = Number(n.attrs.indent || 0);
    if (i > 0) { dom.setAttribute('data-typepro-indent', String(i)); dom.style.setProperty('--tp-indent', String(i)); dom.style.marginLeft = `${i * 24}px`; }
    else { dom.removeAttribute('data-typepro-indent'); dom.style.removeProperty('--tp-indent'); dom.style.removeProperty('margin-left'); }
    if (n.attrs.checked !== null) {
      dom.className = `tp-task-item${n.attrs.checked ? ' is-checked' : ''}`;
      if (!checkbox) {
        checkbox = el('input', 'tp-task-checkbox'); checkbox.type = 'checkbox';
        checkbox.addEventListener('change', () => {
          if (!view.editable) { checkbox!.checked = !!current.attrs.checked; return; }
          const pos = getPos();
          if (pos !== undefined) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, checked: checkbox!.checked }));
        });
        dom.prepend(checkbox);
      }
      checkbox.checked = !!n.attrs.checked; checkbox.disabled = !view.editable;
    } else { dom.className = ''; checkbox?.remove(); checkbox = null; }
  };
  const offEditable = ctx.onEditableChange?.((editable) => { if (checkbox) checkbox.disabled = !editable; });
  dom.append(contentDOM); sync(current);
  return {
    dom, contentDOM,
    update(next) { if (next.type !== current.type) return false; current = next; sync(next); return true; },
    destroy() { offEditable?.(); },
  };
}

export function buildNodeViews(ctx: NodeViewContext) {
  return {
    code_block: (n: PMNode, v: EditorView, g: () => number | undefined, _outer: unknown, inner: DecorationSource) => createCodeBlockView(n, v, g, ctx, inner),
    flow_block: (n: PMNode, v: EditorView, g: () => number | undefined) => createFlowBlockView(n, v, g, ctx),
    math_block: (n: PMNode, v: EditorView, g: () => number | undefined) => createMathView(n, v, g, ctx, true),
    math_inline: (n: PMNode, v: EditorView, g: () => number | undefined) => createMathView(n, v, g, ctx, false),
    html_block: (n: PMNode, v: EditorView, g: () => number | undefined) => createHtmlBlockView(n, v, g, ctx),
    toc: (n: PMNode, v: EditorView) => createTocView(n, v, ctx),
    image: (n: PMNode, v: EditorView, g: () => number | undefined) => createImageView(n, v, g, ctx),
    list_item: (n: PMNode, v: EditorView, g: () => number | undefined) => createListItemView(n, v, g, ctx),
  };
}
