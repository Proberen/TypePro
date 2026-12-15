import { Schema, type MarkSpec, type NodeSpec } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';

export const MAX_INDENT = 32;
export const INDENT_STEP_PX = 24;
export const CALLOUT_TYPES = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

export function clampIndent(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(n) && n >= 0 ? Math.min(MAX_INDENT, n) : 0;
}

const FONT_RE = /^[A-Za-z0-9\u4e00-\u9fa5 ,_-]{1,80}$/;
const COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

export function sanitizeTextStyle(attrs: { color?: string | null; fontFamily?: string | null }) {
  const rawColor = (attrs.color || '').trim();
  const rawFont = (attrs.fontFamily || '').replace(/['"]/g, '').trim();
  return { color: COLOR_RE.test(rawColor) ? rawColor : null, fontFamily: FONT_RE.test(rawFont) ? rawFont : null };
}

export function styleToCSS(attrs: { color?: string | null; fontFamily?: string | null }): string {
  const c = sanitizeTextStyle(attrs);
  return [c.color && `color:${c.color}`, c.fontFamily && `font-family:${c.fontFamily}`].filter(Boolean).join(';');
}

export function parseInlineStyle(style: string) {
  let color: string | null = null;
  let fontFamily: string | null = null;
  for (const decl of style.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const k = decl.slice(0, i).trim().toLowerCase(), v = decl.slice(i + 1).trim();
    if (k === 'color') color = v;
    else if (k === 'font-family') fontFamily = v;
  }
  return sanitizeTextStyle({ color, fontFamily });
}

export function sanitizeLinkHref(href: string, source: 'input' | 'document' = 'input'): string {
  const t = (href || '').trim();
  if (/[\x00-\x1f\x7f]|^[/\\]{2}/.test(t)) return '';
  if (/^(?:https?:\/\/|mailto:|#|\/|\.\.\/)/i.test(t)) return t;
  // Keep relative paths from documents and pasted content, never a scheme in the first segment.
  return source === 'document' && !/^(?:\\|[^/?#]*:)/.test(t) ? t : '';
}

export function tableMarkdown(rows: number, columns: number): string {
  if (!Number.isInteger(rows) || rows < 1 || rows > 100) throw new Error('行数应在 1 到 100 之间');
  if (!Number.isInteger(columns) || columns < 1 || columns > 30) throw new Error('列数应在 1 到 30 之间');
  const row = (fn: (i: number) => string) => `| ${Array.from({ length: columns }, (_, i) => fn(i)).join(' | ')} |`;
  return [row((i) => `列 ${i + 1}`), row(() => '---'), ...Array.from({ length: rows - 1 }, () => row(() => ''))].join('\n');
}

const attrOf = (dom: unknown, name: string) => (dom as HTMLElement).getAttribute(name) || '';
const atomBlock = (attr: string, cls: string, body?: (v: string) => string): NodeSpec => ({
  group: 'block', atom: true, selectable: true, attrs: { content: { default: '' } },
  parseDOM: [{ tag: `div[${attr}]`, getAttrs: (d) => ({ content: attrOf(d, attr) }) }],
  toDOM: (n) => body ? ['div', { class: cls, [attr]: n.attrs.content }, body(n.attrs.content)] : ['div', { class: cls, [attr]: n.attrs.content }],
});

const nodes: Record<string, NodeSpec> = {
  doc: { content: 'block+' },
  paragraph: {
    group: 'block', content: 'inline*', attrs: { indent: { default: 0 } },
    parseDOM: [{ tag: 'p', getAttrs: (d) => ({ indent: clampIndent(attrOf(d, 'data-typepro-indent')) }) }],
    toDOM(n) {
      const i = clampIndent(n.attrs.indent);
      return i > 0 ? ['p', { 'data-typepro-indent': String(i), style: `margin-left:${i * INDENT_STEP_PX}px` }, 0] : ['p', 0];
    },
  },
  heading: {
    group: 'block', content: 'inline*', attrs: { level: { default: 1 } }, defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
    toDOM: (n) => [`h${n.attrs.level}`, 0],
  },
  blockquote: {
    group: 'block', content: 'block+', defining: true, attrs: { callout: { default: '' }, calloutTitle: { default: '' } },
    parseDOM: [{
      tag: 'blockquote',
      getAttrs: (d) => {
        const raw = attrOf(d, 'data-callout').toUpperCase();
        return { callout: (CALLOUT_TYPES as readonly string[]).includes(raw) ? raw : '', calloutTitle: attrOf(d, 'data-callout-title') };
      },
    }],
    toDOM: (n) => n.attrs.callout
      ? ['blockquote', { class: `callout callout-${n.attrs.callout.toLowerCase()}`, 'data-callout': n.attrs.callout, 'data-callout-title': n.attrs.calloutTitle || n.attrs.callout }, 0]
      : ['blockquote', 0],
  },
  horizontal_rule: { group: 'block', parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'] },
  bullet_list: { group: 'block', content: 'list_item+', parseDOM: [{ tag: 'ul' }], toDOM: () => ['ul', 0] },
  ordered_list: {
    group: 'block', content: 'list_item+', attrs: { start: { default: 1 }, listType: { default: 'decimal' } },
    parseDOM: [{
      tag: 'ol',
      getAttrs: (d) => {
        const start = Number(attrOf(d, 'start') || '1');
        return { start: Number.isInteger(start) && start >= 1 ? start : 1, listType: attrOf(d, 'type') === 'a' ? 'alpha' : 'decimal' };
      },
    }],
    toDOM(n) {
      const a: Record<string, string> = {};
      if (n.attrs.start !== 1) a.start = String(n.attrs.start);
      if (n.attrs.listType === 'alpha') a.type = 'a';
      return ['ol', a, 0];
    },
  },
  list_item: {
    content: 'paragraph block*', defining: true, attrs: { indent: { default: 0 }, checked: { default: null } },
    parseDOM: [{
      tag: 'li',
      getAttrs: (d) => {
        const el = d as HTMLElement;
        const cb = el.querySelector<HTMLInputElement>(':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]');
        const task = attrOf(d, 'data-task');
        const checked = cb ? cb.checked : task === 'checked' ? true : task === 'unchecked' ? false : null;
        return { indent: clampIndent(attrOf(d, 'data-typepro-indent')), checked };
      },
    }],
    toDOM(n) {
      const a: Record<string, string> = {}, i = clampIndent(n.attrs.indent);
      if (i > 0) { a['data-typepro-indent'] = String(i); a.style = `margin-left:${i * INDENT_STEP_PX}px`; }
      if (n.attrs.checked !== null) {
        a['data-task'] = n.attrs.checked ? 'checked' : 'unchecked';
        a.class = `tp-task-item${n.attrs.checked ? ' is-checked' : ''}`;
      }
      return ['li', a, 0];
    },
  },
  code_block: {
    group: 'block', content: 'text*', marks: '', code: true, defining: true, isolating: true,
    attrs: { language: { default: '' }, foldId: { default: '' } },
    parseDOM: [{
      tag: 'pre', preserveWhitespace: 'full',
      getAttrs: (d) => ({ language: ((d as HTMLElement).querySelector('code')?.className || '').match(/language-([A-Za-z0-9_+-]+)/)?.[1] || '', foldId: '' }),
    }],
    toDOM: (n) => ['pre', { 'data-language': n.attrs.language || '' }, ['code', n.attrs.language ? { class: `language-${n.attrs.language}` } : {}, 0]],
  },
  flow_block: atomBlock('data-tp-flow', 'tp-flow-block'),
  math_block: atomBlock('data-tp-math', 'tp-math-block', (v) => v),
  html_block: atomBlock('data-tp-html', 'tp-html-block'),
  front_matter: {
    group: 'block', content: 'text*', marks: '', code: true, defining: true,
    parseDOM: [{ tag: 'pre[data-tp-frontmatter]', preserveWhitespace: 'full' }],
    toDOM: () => ['pre', { class: 'tp-frontmatter', 'data-tp-frontmatter': 'true' }, ['code', 0]],
  },
  toc: {
    group: 'block', atom: true, selectable: true, parseDOM: [{ tag: 'div[data-tp-toc]' }],
    toDOM: () => ['div', { class: 'tp-toc-placeholder', 'data-tp-toc': 'true' }, '目录（自动生成）'],
  },
  footnote_def: {
    group: 'block', content: 'inline*', attrs: { label: { default: '1' } },
    parseDOM: [{ tag: 'div[data-tp-footnote-def]', getAttrs: (d) => ({ label: attrOf(d, 'data-tp-footnote-def') || '1' }) }],
    toDOM: (n) => ['div', { class: 'tp-footnote-def', 'data-tp-footnote-def': n.attrs.label }, ['span', { class: 'tp-fn-label', contenteditable: 'false' }, `[^${n.attrs.label}]`], ['span', { class: 'tp-fn-body' }, 0]],
  },
  ...tableNodes({
    tableGroup: 'block', cellContent: 'inline*',
    cellAttributes: {
      align: {
        default: null,
        getFromDOM: (d) => (d as HTMLElement).style.textAlign || attrOf(d, 'align') || null,
        setDOMAttr: (v, a) => { if (v) a.style = `${a.style || ''}text-align:${v};`; },
      },
    },
  }),
  image: {
    group: 'inline', inline: true, draggable: true, atom: true,
    attrs: { src: { default: '' }, alt: { default: '' }, title: { default: null }, width: { default: null } },
    parseDOM: [{
      tag: 'img[src]',
      getAttrs: (d) => {
        const el = d as HTMLElement, w = Number(attrOf(d, 'width') || el.style.width?.replace(/px$/, '') || '');
        return { src: attrOf(d, 'data-canonical-src') || attrOf(d, 'src'), alt: attrOf(d, 'alt'), title: el.getAttribute('title') || null, width: Number.isFinite(w) && w > 0 ? Math.round(w) : null };
      },
    }],
    toDOM(n) {
      const a: Record<string, string> = { src: n.attrs.src, alt: n.attrs.alt || '' };
      if (n.attrs.title) a.title = n.attrs.title;
      if (n.attrs.width) a.width = String(n.attrs.width);
      return ['img', a];
    },
  },
  math_inline: {
    group: 'inline', inline: true, atom: true, attrs: { content: { default: '' } },
    parseDOM: [{ tag: 'span[data-tp-math-inline]', getAttrs: (d) => ({ content: attrOf(d, 'data-tp-math-inline') }) }],
    toDOM: (n) => ['span', { class: 'tp-math-inline', 'data-tp-math-inline': n.attrs.content }, `$${n.attrs.content}$`],
  },
  footnote_ref: {
    group: 'inline', inline: true, atom: true, attrs: { label: { default: '1' } },
    parseDOM: [{ tag: 'sup[data-tp-fn-ref]', getAttrs: (d) => ({ label: attrOf(d, 'data-tp-fn-ref') || '1' }) }],
    toDOM: (n) => ['sup', { class: 'tp-fn-ref', 'data-tp-fn-ref': n.attrs.label }, `[${n.attrs.label}]`],
  },
  hard_break: { group: 'inline', inline: true, selectable: false, parseDOM: [{ tag: 'br' }], toDOM: () => ['br'] },
  text: { group: 'inline' },
};

const simpleMark = (tag: string, extraTags: string[] = []): MarkSpec => ({
  parseDOM: [tag, ...extraTags].map((t) => ({ tag: t })),
  toDOM: () => [tag, 0],
});

const marks: Record<string, MarkSpec> = {
  strong: {
    parseDOM: [
      { tag: 'strong' },
      { tag: 'b', getAttrs: (d) => (d as HTMLElement).style.fontWeight !== 'normal' && null },
      { style: 'font-weight=400', clearMark: (m) => m.type.name === 'strong' },
      { style: 'font-weight', getAttrs: (v) => /^(bold(er)?|[6-9]\d{2,})$/.test(String(v)) && null },
    ],
    toDOM: () => ['strong', 0],
  },
  em: {
    parseDOM: [
      { tag: 'em' },
      { tag: 'i' },
      { style: 'font-style=italic' },
      { style: 'font-style=normal', clearMark: (m) => m.type.name === 'em' },
    ],
    toDOM: () => ['em', 0],
  },
  strike: {
    parseDOM: [
      { tag: 's' },
      { tag: 'del' },
      { tag: 'strike' },
      { style: 'text-decoration', getAttrs: (v) => /line-through/.test(String(v)) && null },
      { style: 'text-decoration-line', getAttrs: (v) => /line-through/.test(String(v)) && null },
    ],
    toDOM: () => ['s', 0],
  },
  code: { excludes: '_', ...simpleMark('code') },
  mark: simpleMark('mark'),
  sub: simpleMark('sub'),
  sup: { parseDOM: [{ tag: 'sup', getAttrs: (d) => ((d as HTMLElement).hasAttribute('data-tp-fn-ref') ? false : null) }], toDOM: () => ['sup', 0] },
  link: {
    inclusive: false, attrs: { href: { default: '' }, title: { default: null } },
    parseDOM: [{
      tag: 'a[href]',
      getAttrs: (d) => { const href = sanitizeLinkHref(attrOf(d, 'href'), 'document'); return href ? { href, title: (d as HTMLElement).getAttribute('title') || null } : false; },
    }],
    toDOM: (m) => ['a', { href: m.attrs.href, rel: 'noopener noreferrer', ...(m.attrs.title ? { title: m.attrs.title } : {}) }, 0],
  },
  textStyle: {
    attrs: { color: { default: null }, fontFamily: { default: null } },
    parseDOM: [{ tag: 'span[style]', getAttrs: (d) => { const c = parseInlineStyle(attrOf(d, 'style')); return c.color || c.fontFamily ? c : false; } }],
    toDOM: (m) => { const css = styleToCSS(m.attrs); return css ? ['span', { style: css }, 0] : ['span', 0]; },
  },
};

export const editorSchema = new Schema({ nodes, marks });
export const REORDERABLE_BLOCKS = new Set(['code_block', 'table', 'math_block', 'flow_block', 'html_block']);
