import MarkdownIt from 'markdown-it';
import { Fragment, Mark, Slice, type Node as PMNode, type ResolvedPos } from 'prosemirror-model';
import { safeCodeFence } from './code-editor-state.ts';
import { CALLOUT_TYPES, INDENT_STEP_PX, clampIndent, editorSchema as S, parseInlineStyle, sanitizeLinkHref, styleToCSS } from './schema.ts';

export interface EditorHeading { id: string; text: string; level: number }

const mdParser = new MarkdownIt({ html: true, linkify: true, typographer: false, breaks: false });
// Relax CommonMark strict flanking for `**...**` so CJK punctuation (`**词（注）**后`)
// and accidental inner spaces (`**workflow（prompt chaining） **：`) still render bold,
// while preserving escaped `\*\*` (not in delimiters) and lone `x ** y`.
mdParser.inline.ruler2.before('balance_pairs', 'cjk_strong_delims', (state) => {
  const delims = state.delimiters;
  const runs: typeof delims[] = [];
  for (let i = 0; i < delims.length;) {
    const d = delims[i], len = d.length || 0;
    if (d.marker === 0x2a && len >= 2) {
      const run: typeof delims = [];
      for (let k = 0; k < len && i + k < delims.length; k++) run.push(delims[i + k]);
      runs.push(run);
      i += len;
    } else i++;
  }
  const active = runs.length % 2 === 1
    ? runs.filter((r) => {
      const prev = state.tokens[r[0].token - 1]?.content.slice(-1) || '';
      const next = state.tokens[r[r.length - 1].token + 1]?.content[0] || '';
      return !(/\s/.test(prev) && /\s/.test(next));
    })
    : runs;
  if (active.length < 2) return false;
  let opened = false;
  for (const run of active) {
    if (!opened) {
      if (!run[0].open) run.forEach((x) => { x.open = true; });
      opened = true;
    } else {
      if (!run[0].close) run.forEach((x) => { x.close = true; });
      opened = false;
    }
  }
  return false;
});
type Token = ReturnType<typeof mdParser.parse>[number];

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
};
const unescapeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const escapeHtmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const parseInlineMd = (src: string) => convertInlineTokens(mdParser.parseInline(src, {})[0]?.children ?? null);

function parseInlineText(text: string, marks: readonly Mark[], out: PMNode[]): void {
  let i = 0, plain = '';
  const flush = () => { if (plain) { out.push(S.text(plain, marks)); plain = ''; } };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '$' && text[i + 1] !== '$' && text[i - 1] !== '\\') {
      const end = text.indexOf('$', i + 1);
      if (end > i + 1 && text[i + 1] !== ' ' && text[end - 1] !== ' ' && !text.slice(i + 1, end).includes('\n')) {
        flush(); out.push(S.nodes.math_inline.create({ content: text.slice(i + 1, end) })); i = end + 1; continue;
      }
    }
    if (ch === '[' && text[i + 1] === '^') {
      const m = text.slice(i).match(/^\[\^([^\s\]]+)\]/);
      if (m) { flush(); out.push(S.nodes.footnote_ref.create({ label: m[1] })); i += m[0].length; continue; }
    }
    if (ch === '=' && text[i + 1] === '=') {
      const end = text.indexOf('==', i + 2);
      if (end > i + 2) { flush(); parseInlineText(text.slice(i + 2, end), S.marks.mark.create().addToSet(marks), out); i = end + 2; continue; }
    }
    if (ch === '^' && text[i - 1] !== '\\') {
      const end = text.indexOf('^', i + 1);
      if (end > i + 1 && !/\s/.test(text.slice(i + 1, end))) { flush(); parseInlineText(text.slice(i + 1, end), S.marks.sup.create().addToSet(marks), out); i = end + 1; continue; }
    }
    if (ch === '~' && text[i + 1] !== '~' && text[i - 1] !== '~' && text[i - 1] !== '\\') {
      const end = text.indexOf('~', i + 1);
      if (end > i + 1 && text[end + 1] !== '~' && !/\s/.test(text.slice(i + 1, end))) { flush(); parseInlineText(text.slice(i + 1, end), S.marks.sub.create().addToSet(marks), out); i = end + 1; continue; }
    }
    plain += text[i++];
  }
  flush();
}

function parseImgTag(tag: string): PMNode | null {
  const src = attr(tag, 'src');
  if (!src) return null;
  const wAttr = attr(tag, 'width') || attr(tag, 'style')?.match(/width\s*:\s*(\d+)px/i)?.[1];
  const title = attr(tag, 'title');
  return S.nodes.image.create({
    src: unescapeHtml(src), alt: unescapeHtml(attr(tag, 'alt') || ''),
    title: title ? unescapeHtml(title) : null,
    width: wAttr && Number(wAttr) > 0 ? Math.round(Number(wAttr)) : null,
  });
}

function popMark(stack: Mark[], name: string) {
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].type.name === name) { stack.splice(i, 1); return; }
}

const INLINE_HTML_MARK_NAMES: Record<string, string> = {
  strong: 'strong', b: 'strong', em: 'em', i: 'em', s: 'strike', del: 'strike', strike: 'strike',
  code: 'code', mark: 'mark', sub: 'sub', sup: 'sup',
};

function resolveMarks(stack: readonly Mark[]): readonly Mark[] {
  if (!stack.length) return Mark.none;
  if (stack.some((m) => m.type === S.marks.code)) return [S.marks.code.create()];
  let marks: readonly Mark[] = Mark.none;
  for (const m of stack) marks = m.addToSet(marks);
  return marks;
}

function convertInlineTokens(tokens: Token[] | null): PMNode[] {
  if (!tokens?.length) return [];
  const out: PMNode[] = [], stack: Mark[] = [], spanStack: boolean[] = [];
  for (const t of tokens) {
    if (t.type === 'text') {
      const marks = resolveMarks(stack);
      if (marks.some((m) => m.type === S.marks.code)) { if (t.content) out.push(S.text(t.content, marks)); }
      else parseInlineText(t.content, marks, out);
    } else if (t.type === 'code_inline' && t.content) out.push(S.text(t.content, S.marks.code.create().addToSet(resolveMarks(stack))));
    else if (t.type === 'softbreak') out.push(S.text('\n', resolveMarks(stack)));
    else if (t.type === 'hardbreak') out.push(S.nodes.hard_break.create());
    else if (t.type === 'strong_open') stack.push(S.marks.strong.create());
    else if (t.type === 'strong_close') popMark(stack, 'strong');
    else if (t.type === 'em_open') stack.push(S.marks.em.create());
    else if (t.type === 'em_close') popMark(stack, 'em');
    else if (t.type === 's_open') stack.push(S.marks.strike.create());
    else if (t.type === 's_close') popMark(stack, 'strike');
    else if (t.type === 'link_open') {
      const href = sanitizeLinkHref(String(t.attrGet('href') || ''), 'document');
      if (href) stack.push(S.marks.link.create({ href, title: t.attrGet('title') || null }));
    } else if (t.type === 'link_close') popMark(stack, 'link');
    else if (t.type === 'image') {
      const alt = t.children ? t.children.map((c) => c.content).join('') : (t.content || '');
      out.push(S.nodes.image.create({ src: String(t.attrGet('src') || ''), alt, title: t.attrGet('title') || null, width: null }, null, resolveMarks(stack)));
    } else if (t.type === 'html_inline') {
      const raw = t.content.trim(), lower = raw.toLowerCase();
      const markTag = raw.match(/^<(\/?)(strong|b|em|i|s|del|strike|code|mark|sub|sup)(?:\s[^>]*)?>$/i);
      if (/^<br\s*\/?>$/.test(lower)) out.push(S.nodes.hard_break.create());
      else if (lower.startsWith('<img')) { const img = parseImgTag(raw); if (img) out.push(img.mark(resolveMarks(stack))); }
      else if (/^<a\b/i.test(raw)) {
        const href = sanitizeLinkHref(unescapeHtml(attr(raw, 'href') || ''), 'document');
        if (href) stack.push(S.marks.link.create({ href, title: unescapeHtml(attr(raw, 'title') || '') || null }));
      } else if (/^<\/a\s*>$/i.test(raw)) popMark(stack, 'link');
      else if (/^<span\b/i.test(raw)) {
        const style = parseInlineStyle(attr(raw, 'style') || '');
        const hasStyle = Boolean(style.color || style.fontFamily);
        spanStack.push(hasStyle);
        if (hasStyle) stack.push(S.marks.textStyle.create(style));
      } else if (/^<\/span\s*>$/i.test(raw)) {
        if (spanStack.pop()) popMark(stack, 'textStyle');
      } else if (markTag) {
        const name = INLINE_HTML_MARK_NAMES[markTag[2].toLowerCase()];
        if (markTag[1]) popMark(stack, name); else stack.push(S.marks[name].create());
      } else if (raw) out.push(S.text(raw, resolveMarks(stack)));
    }
  }
  return out;
}

function parseHtmlListBlock(html: string): PMNode | null {
  const trimmed = html.trim();
  const pMatch = trimmed.match(/^<p\b([^>]*)>([\s\S]*?)<\/p>$/i);
  if (pMatch && /data-typepro-indent\s*=/i.test(pMatch[1])) {
    return S.nodes.paragraph.create({ indent: clampIndent(attr(pMatch[0], 'data-typepro-indent')) }, parseInlineMd(pMatch[2].trim()));
  }
  const imgOnly = trimmed.match(/^(?:<p>\s*)?(<img\b[^>]*>)(?:\s*<\/p>)?$/i);
  if (imgOnly) { const img = parseImgTag(imgOnly[1]); if (img) return S.nodes.paragraph.create(null, [img]); }
  if (!/^<(?:ol|ul)\b/i.test(trimmed) || !/<\/(?:ol|ul)>$/i.test(trimmed) || !/(?:type\s*=\s*["']a["']|data-typepro-indent\s*=)/i.test(trimmed)) return null;
  return parseNestedHtmlList(trimmed)?.node ?? null;
}

function parseNestedHtmlList(src: string, pos = 0): { node: PMNode; next: number } | null {
  while (pos < src.length && /\s/.test(src[pos])) pos++;
  const open = src.slice(pos).match(/^<(ol|ul)\b([^>]*)>/i);
  if (!open) return null;
  const tag = open[1].toLowerCase(), isOrdered = tag === 'ol';
  const start = Math.max(1, Number(attr(open[0], 'start') || '1') || 1);
  const listType = isOrdered && attr(open[0], 'type') === 'a' ? 'alpha' : 'decimal';
  pos += open[0].length;
  const items: PMNode[] = [];

  while (pos < src.length) {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
    const closeList = src.slice(pos).match(new RegExp(`^<\\/${tag}>`, 'i'));
    if (closeList) { pos += closeList[0].length; break; }
    const liOpen = src.slice(pos).match(/^<li\b([^>]*)>/i);
    if (!liOpen) break;
    const indent = clampIndent(attr(liOpen[0], 'data-typepro-indent'));
    pos += liOpen[0].length;
    const blocks: PMNode[] = [];
    let checked: boolean | null = null, buf = '', depth = 0;

    const flushBuf = () => {
      const chunk = buf.trim(); buf = '';
      if (!chunk) return;
      const taskM = chunk.match(/^<input\b[^>]*type=["']checkbox["'][^>]*>\s*/i);
      let body = chunk;
      if (taskM) { checked = /\bchecked\b/i.test(taskM[0]); body = chunk.slice(taskM[0].length); }
      // Older versions emitted raw fenced code immediately after the list paragraph.
      if (/\n(?:`{3,}|~{3,})/.test(body)) {
        blocks.push(...convertTokens(mdParser.parse(body, {}), new Map()));
        return;
      }
      const pParts = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
      if (pParts.length && body.replace(/<p\b[^>]*>[\s\S]*?<\/p>/gi, '').trim() === '') {
        for (const p of pParts) blocks.push(S.nodes.paragraph.create(null, parseInlineMd(p[1])));
      } else {
        blocks.push(S.nodes.paragraph.create(null, parseInlineMd(body)));
      }
    };

    while (pos < src.length) {
      const rest = src.slice(pos);
      if (depth === 0 && /^<\/li>/i.test(rest)) { flushBuf(); pos += 5; break; }
      const pre = depth === 0 && rest.match(/^<pre>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/i);
      if (pre) {
        flushBuf();
        const language = unescapeHtml(attr(pre[1], 'class')?.match(/\blanguage-(\S+)/)?.[1] || '');
        const code = unescapeHtml(pre[2].replace(/&#10;/g, '\n'));
        blocks.push(codeNode(language, code));
        pos += pre[0].length;
        continue;
      }
      if (depth === 0 && /^<(?:ol|ul)\b/i.test(rest)) {
        flushBuf();
        const sub = parseNestedHtmlList(src, pos);
        if (sub) { blocks.push(sub.node); pos = sub.next; continue; }
      }
      if (/^<li\b/i.test(rest)) depth++;
      else if (/^<\/li>/i.test(rest)) depth = Math.max(0, depth - 1);
      buf += src[pos++];
    }
    if (!blocks.length || blocks[0].type.name !== 'paragraph') blocks.unshift(S.nodes.paragraph.create());
    items.push(S.nodes.list_item.create({ indent, checked }, blocks));
  }
  if (!items.length) return null;
  return { node: isOrdered ? S.nodes.ordered_list.create({ start, listType }, items) : S.nodes.bullet_list.create(null, items), next: pos };
}

function preprocessMarkdown(raw: string): { text: string; blocks: Map<string, PMNode> } {
  const blocks = new Map<string, PMNode>();
  let seq = 0;
  const stash = (node: PMNode) => { const k = `TYPEPROBLOCK${++seq}END`; blocks.set(k, node); return `\n\n${k}\n\n`; };
  let src = raw.replace(/\r\n?/g, '\n');

  const fm = src.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (fm) src = stash(S.nodes.front_matter.create(null, fm[1] ? S.text(fm[1]) : undefined)) + src.slice(fm[0].length);

  const lines = src.split('\n'), out: string[] = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fmLine = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fmLine) {
      if (!fence) fence = fmLine[1];
      else if (fmLine[1][0] === fence[0] && fmLine[1].length >= fence.length && !fmLine[2].trim()) fence = '';
      out.push(line); continue;
    }
    if (fence) { out.push(line); continue; }
    if (/^\s*\$\$\s*$/.test(line)) {
      let j = i + 1; const body: string[] = [];
      while (j < lines.length && !/^\s*\$\$\s*$/.test(lines[j])) body.push(lines[j++]);
      if (j < lines.length) { out.push(stash(S.nodes.math_block.create({ content: body.join('\n') }))); i = j; continue; }
    }
    const singleMath = line.match(/^\s*\$\$(.+)\$\$\s*$/);
    if (singleMath) { out.push(stash(S.nodes.math_block.create({ content: singleMath[1].trim() }))); continue; }
    if (/^\s*\[TOC\]\s*$/i.test(line)) { out.push(stash(S.nodes.toc.create())); continue; }
    const fnDef = line.match(/^\[\^([^\s\]]+)\]:\s*(.*)$/);
    if (fnDef) { out.push(stash(S.nodes.footnote_def.create({ label: fnDef[1] }, parseInlineMd(fnDef[2])))); continue; }
    const alphaStart = line.match(/^ {0,3}([a-z])\.\s+(.+)$/);
    if (alphaStart && (alphaStart[1] === 'a' || /^ {0,3}[a-z]\.\s+.+$/.test(lines[i + 1] || ''))) {
      const items: PMNode[] = [];
      const start = alphaStart[1].charCodeAt(0) - 96;
      let j = i;
      while (j < lines.length) {
        const m = lines[j].match(/^ {0,3}([a-z])\.\s+(.+)$/);
        if (!m) break;
        items.push(S.nodes.list_item.create({ indent: 0, checked: null }, [S.nodes.paragraph.create(null, parseInlineMd(m[2]))]));
        j++;
      }
      out.push(stash(S.nodes.ordered_list.create({ start, listType: 'alpha' }, items)));
      i = j - 1;
      continue;
    }
    out.push(line);
  }
  return { text: out.join('\n'), blocks };
}

function findClose(tokens: Token[], start: number, openType: string, closeType: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType && --depth === 0) return i;
  }
  return tokens.length - 1;
}

function codeNode(language: string, content: string) {
  return language.toLowerCase() === 'mermaid'
    ? S.nodes.flow_block.create({ content })
    : S.nodes.code_block.create({ language, foldId: '' }, content ? S.text(content) : undefined);
}

function convertTokens(tokens: Token[], blocks: Map<string, PMNode>): PMNode[] {
  const result: PMNode[] = [];
  for (let i = 0; i < tokens.length;) {
    const t = tokens[i];
    if (t.type === 'paragraph_open') {
      const inline = tokens[i + 1]; i += 3;
      const stashed = blocks.get(inline?.content.trim() || '');
      result.push(stashed ?? S.nodes.paragraph.create(null, convertInlineTokens(inline?.children ?? null)));
    } else if (t.type === 'heading_open') {
      const level = Math.max(1, Math.min(6, Number(t.tag.slice(1)) || 1)), inline = tokens[i + 1]; i += 3;
      result.push(S.nodes.heading.create({ level }, convertInlineTokens(inline?.children ?? null)));
    } else if (t.type === 'hr') { i++; result.push(S.nodes.horizontal_rule.create()); }
    else if (t.type === 'fence' || t.type === 'code_block') {
      i++;
      const lang = (t.info || '').trim().split(/\s+/)[0] || '', content = t.content.replace(/\n$/, '');
      result.push(codeNode(lang, content));
    } else if (t.type === 'html_block') {
      i++;
      const raw = t.content.trimEnd(), special = parseHtmlListBlock(raw);
      if (special) result.push(special);
      else if (raw.trim()) result.push(S.nodes.html_block.create({ content: raw }));
    } else if (t.type === 'blockquote_open') {
      const closeIdx = findClose(tokens, i, 'blockquote_open', 'blockquote_close');
      const inner = convertTokens(tokens.slice(i + 1, closeIdx), blocks); i = closeIdx + 1;
      let callout = '', calloutTitle = '';
      if (inner[0]?.type.name === 'paragraph') {
        // Keep offsets aligned with the fragment even for inline atoms and hard breaks.
        const text = inner[0].textBetween(0, inner[0].content.size, '', (n) => n.type === S.nodes.hard_break ? '\n' : '\uFFFC');
        const nl = text.indexOf('\n');
        const m = (nl < 0 ? text : text.slice(0, nl)).match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i);
        if (m && (CALLOUT_TYPES as readonly string[]).includes(m[1].toUpperCase())) {
          callout = m[1].toUpperCase(); calloutTitle = (m[2] || '').trim();
          if (nl < 0) inner.shift();
          else inner[0] = inner[0].cut(nl + 1);
        }
      }
      result.push(S.nodes.blockquote.create({ callout, calloutTitle }, inner.length ? inner : [S.nodes.paragraph.create()]));
    } else if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      const ordered = t.type === 'ordered_list_open';
      const closeIdx = findClose(tokens, i, t.type, ordered ? 'ordered_list_close' : 'bullet_list_close');
      const items = convertListItems(tokens.slice(i + 1, closeIdx), blocks); i = closeIdx + 1;
      if (items.length) {
        result.push(ordered
          ? S.nodes.ordered_list.create({ start: Math.max(1, Number(t.attrGet('start') || '1') || 1), listType: 'decimal' }, items)
          : S.nodes.bullet_list.create(null, items));
      }
    } else if (t.type === 'table_open') {
      const closeIdx = findClose(tokens, i, 'table_open', 'table_close');
      const table = convertTable(tokens.slice(i + 1, closeIdx)); i = closeIdx + 1;
      if (table) result.push(table);
    } else i++;
  }
  return result;
}

function convertListItems(tokens: Token[], blocks: Map<string, PMNode>): PMNode[] {
  const items: PMNode[] = [];
  for (let i = 0; i < tokens.length;) {
    if (tokens[i].type !== 'list_item_open') { i++; continue; }
    const closeIdx = findClose(tokens, i, 'list_item_open', 'list_item_close');
    const children = convertTokens(tokens.slice(i + 1, closeIdx), blocks); i = closeIdx + 1;
    let checked: boolean | null = null;
    const first = children[0], fc = first?.type.name === 'paragraph' ? first.firstChild : null;
    if (fc?.isText && !fc.marks.length) {
      const m = fc.text?.match(/^\[([ xX])\](\s+|$)/);
      if (m && (m[2] || first.childCount === 1)) {
        checked = m[1].toLowerCase() === 'x';
        const rest: PMNode[] = [], tail = fc.text!.slice(m[0].length);
        if (tail) rest.push(S.text(tail, fc.marks));
        for (let c = 1; c < first.childCount; c++) rest.push(first.child(c));
        children[0] = S.nodes.paragraph.create(first.attrs, rest);
      }
    }
    if (!children.length || children[0].type.name !== 'paragraph') children.unshift(S.nodes.paragraph.create());
    items.push(S.nodes.list_item.create({ indent: 0, checked }, children));
  }
  return items;
}

function convertTable(tokens: Token[]): PMNode | null {
  const rows: PMNode[] = [];
  for (let i = 0; i < tokens.length;) {
    if (tokens[i].type !== 'tr_open') { i++; continue; }
    const closeTr = findClose(tokens, i, 'tr_open', 'tr_close'), cells: PMNode[] = [];
    for (let j = i + 1; j < closeTr; j++) {
      const ct = tokens[j];
      if (ct.type === 'th_open' || ct.type === 'td_open') {
        const align = String(ct.attrGet('style') || '').match(/text-align:\s*(left|center|right)/)?.[1] || null;
        cells.push((ct.type === 'th_open' ? S.nodes.table_header : S.nodes.table_cell).create({ align }, convertInlineTokens(tokens[j + 1]?.children ?? null)));
        j += 2;
      }
    }
    if (cells.length) rows.push(S.nodes.table_row.create(null, cells));
    i = closeTr + 1;
  }
  return rows.length ? S.nodes.table.create(null, rows) : null;
}

export function parseMarkdown(markdown: string): PMNode {
  const { text, blocks } = preprocessMarkdown(markdown || '');
  const children = convertTokens(mdParser.parse(text, {}), blocks);
  return S.nodes.doc.create(null, children.length ? children : [S.nodes.paragraph.create()]);
}

const MARK_WRAP: Record<string, string> = { strong: '**', em: '*', strike: '~~', mark: '==', sub: '~', sup: '^' };
function destination(url: string, title?: string) {
  const href = /[()\s]/.test(url) ? `<${url}>` : url;
  return `(${href}${title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : ''})`;
}
const wrapLink = (label: string, mark: Mark) => `[${label}]${destination(mark.attrs.href, mark.attrs.title)}`;

function serializeInline(fragment: Fragment, hardBreak = '  \n'): string {
  let out = '';
  fragment.forEach((node) => {
    if (node.isText) {
      let text = node.text || '';
      if (node.marks.some((m) => m.type.name === 'code')) {
        const ticks = '`'.repeat(1 + (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0));
        const pad = /^`|`$|^ .* $/.test(text) && text.trim() ? ' ' : '';
        text = `${ticks}${pad}${text}${pad}${ticks}`;
      } else {
        text = text.replace(/\\(?=[\\*`_]|$)|[*`]|(?<!\w)_|_(?!\w)/g, '\\$&');
        if (S.marks.link.isInSet(node.marks)) text = text.replace(/[\[\]]/g, '\\$&');
      }
      for (const m of node.marks) {
        const wrap = MARK_WRAP[m.type.name];
        if (wrap) {
          // Delimiters like == cannot span separate Markdown tokens (e.g. ==**重点**==).
          if (m !== node.marks[0] && !wrap.startsWith('*')) {
            const tag = m.type.name === 'strike' ? 'del' : m.type.name;
            text = `<${tag}>${text}</${tag}>`;
            continue;
          }
          const lead = text.match(/^\s+/)?.[0] || '';
          const trail = text.slice(lead.length).match(/\s+$/)?.[0] || '';
          const core = text.slice(lead.length, text.length - trail.length);
          text = core ? `${lead}${wrap}${core}${wrap}${trail}` : text;
        } else if (m.type.name === 'link') text = wrapLink(text, m);
        else if (m.type.name === 'textStyle') { const css = styleToCSS(m.attrs); if (css) text = `<span style="${css}">${text}</span>`; }
      }
      out += text;
    } else if (node.type.name === 'image') {
      const { src, alt, title, width } = node.attrs;
      const image = width
        ? `<img src="${escapeHtmlAttr(src)}" alt="${escapeHtmlAttr(alt || '')}"${title ? ` title="${escapeHtmlAttr(title)}"` : ''} width="${Math.round(width)}">`
        : `![${(alt || '').replace(/[\\\[\]*`_]/g, '\\$&')}]${destination(src, title)}`;
      const link = S.marks.link.isInSet(node.marks);
      out += link ? wrapLink(image, link) : image;
    } else if (node.type.name === 'math_inline') out += `$${node.attrs.content}$`;
    else if (node.type.name === 'footnote_ref') out += `[^${node.attrs.label}]`;
    else if (node.type.name === 'hard_break') out += hardBreak;
  });
  return out;
}

// Escape block markers only in paragraph text, never in headings, code or list markers.
function serializeParagraph(content: Fragment) {
  return serializeInline(content)
    .replace(/^( {0,3})(#{1,6}(?=\s|$)|>|[-+](?=\s|$)|-{3,}(?=\s*$)|=+(?=\s*$)|\[TOC\](?=\s*$))/gim, '$1\\$2')
    .replace(/^( {0,3}(?:\d{1,9}|[a-z]))([.)])(?=\s|$)/gm, '$1\\$2');
}

function listRequiresHtml(node: PMNode): boolean {
  if (node.type.name === 'ordered_list' && node.attrs.listType === 'alpha') return true;
  let needs = false;
  node.descendants((c) => {
    if (needs) return false;
    if ((c.type.name === 'ordered_list' && c.attrs.listType === 'alpha') || (c.type.name === 'list_item' && clampIndent(c.attrs.indent) > 0)) needs = true;
    return !needs;
  });
  return needs;
}

function serializeListAsHtml(node: PMNode): string {
  const ordered = node.type.name === 'ordered_list', tag = ordered ? 'ol' : 'ul';
  const attrs = [ordered && node.attrs.listType === 'alpha' && 'type="a"', ordered && node.attrs.start !== 1 && `start="${node.attrs.start}"`].filter(Boolean);
  const items: string[] = [];
  node.forEach((li) => {
    const indent = clampIndent(li.attrs.indent);
    const liAttrs = indent > 0 ? ` data-typepro-indent="${indent}" style="margin-left:${indent * INDENT_STEP_PX}px"` : '';
    const parts: string[] = [];
    li.forEach((child, _, idx) => {
      if (child.type.name === 'bullet_list' || child.type.name === 'ordered_list') parts.push(serializeListAsHtml(child));
      else if (child.type.name === 'paragraph') {
        const cb = idx === 0 && li.attrs.checked !== null ? `<input type="checkbox"${li.attrs.checked ? ' checked' : ''} disabled> ` : '';
        const inline = serializeInline(child.content);
        parts.push(cb + (li.childCount > 1 ? `<p>${inline}</p>` : inline));
      } else if (child.type === S.nodes.code_block || child.type === S.nodes.flow_block) {
        const flow = child.type === S.nodes.flow_block;
        const lang = flow ? 'mermaid' : child.attrs.language;
        // Blank lines terminate Markdown HTML blocks. Encode newlines only inside <pre>.
        const body = escapeHtmlAttr(flow ? child.attrs.content : child.textContent).replace(/\n/g, '&#10;');
        parts.push(`<pre><code${lang ? ` class="language-${escapeHtmlAttr(lang)}"` : ''}>${body}</code></pre>`);
      } else parts.push(serializeBlock(child, ''));
    });
    items.push(`<li${liAttrs}>${parts.join('\n')}</li>`);
  });
  return `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>\n${items.join('\n')}\n</${tag}>`;
}

function serializeListMarkdown(node: PMNode, prefix: string): string {
  const ordered = node.type.name === 'ordered_list', start = ordered ? Number(node.attrs.start || 1) : 1;
  const lines: string[] = [];
  node.forEach((li, _, index) => {
    const marker = ordered ? `${start + index}. ` : '- ', task = li.attrs.checked === null ? '' : (li.attrs.checked ? '[x] ' : '[ ] ');
    const cont = prefix + ' '.repeat(marker.length);
    let itemOut = '';
    li.forEach((child, __, ci) => {
      let piece = '';
      const isSubList = child.type.name === 'bullet_list' || child.type.name === 'ordered_list';
      if (ci === 0 && child.type.name === 'paragraph') {
        const split = serializeParagraph(child.content).split('\n');
        piece = `${prefix}${marker}${task}${split[0]}`;
        for (let k = 1; k < split.length; k++) piece += `\n${cont}${split[k]}`;
      } else if (isSubList) {
        piece = serializeListMarkdown(child, cont);
      } else {
        piece = serializeBlock(child, '').split('\n').map((l) => (l ? `${cont}${l}` : '')).join('\n');
      }
      if (ci === 0) itemOut = piece;
      else {
        // A blank line after an empty marker ends the item. Ordered lists can interrupt prose only at 1.
        const previous = li.child(ci - 1);
        const placeholder = ci === 1 && !task && !previous.content.size;
        const tightList = isSubList && previous.type === S.nodes.paragraph && (child.type === S.nodes.bullet_list || child.attrs.start === 1);
        itemOut += (placeholder || tightList ? '\n' : '\n\n') + piece;
      }
    });
    lines.push(itemOut);
  });
  return lines.join('\n');
}

const serializeCell = (cell: PMNode) => serializeInline(cell.content, '<br>').replace(/\|/g, '\\|').replace(/\n/g, '<br>');

function serializeTable(node: PMNode): string {
  const rows: string[][] = [], aligns: (string | null)[] = [];
  node.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell, __, cIdx) => {
      if (!aligns[cIdx] && cell.attrs.align) aligns[cIdx] = String(cell.attrs.align);
      cells.push(serializeCell(cell));
    });
    rows.push(cells);
  });
  if (!rows.length) return '';
  const cols = rows[0].length;
  const sep = Array.from({ length: cols }, (_, c) => aligns[c] === 'center' ? ':---:' : aligns[c] === 'right' ? '---:' : aligns[c] === 'left' ? ':---' : '---');
  const fmt = (r: string[]) => `| ${Array.from({ length: cols }, (_, c) => r[c] || '').join(' | ')} |`;
  return [fmt(rows[0]), fmt(sep), ...rows.slice(1).map(fmt)].join('\n');
}

function serializeBlock(node: PMNode, prefix: string): string {
  switch (node.type.name) {
    case 'paragraph': {
      const i = clampIndent(node.attrs.indent), inline = serializeParagraph(node.content);
      return i > 0 ? `<p data-typepro-indent="${i}" style="margin-left:${i * INDENT_STEP_PX}px">${inline}</p>` : inline;
    }
    case 'heading': return `${'#'.repeat(node.attrs.level)} ${serializeInline(node.content)}`;
    case 'horizontal_rule': return '---';
    case 'code_block': { const t = node.textContent, f = safeCodeFence(t); return `${f}${node.attrs.language || ''}\n${t}\n${f}`; }
    case 'flow_block': { const t = node.attrs.content || '', f = safeCodeFence(t); return `${f}mermaid\n${t}\n${f}`; }
    case 'math_block': return `$$\n${node.attrs.content || ''}\n$$`;
    case 'html_block': return String(node.attrs.content || '').trimEnd();
    case 'front_matter': return `---\n${node.textContent}\n---`;
    case 'toc': return '[TOC]';
    case 'footnote_def': return `[^${node.attrs.label}]: ${serializeInline(node.content)}`;
    case 'table': return serializeTable(node);
    case 'blockquote': {
      const inner: string[] = [];
      if (node.attrs.callout) inner.push(`[!${node.attrs.callout}]${node.attrs.calloutTitle ? ` ${node.attrs.calloutTitle}` : ''}`);
      node.forEach((child) => inner.push(serializeBlock(child, '')));
      return inner.join('\n\n').split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
    }
    case 'bullet_list':
    case 'ordered_list': return listRequiresHtml(node) ? serializeListAsHtml(node) : serializeListMarkdown(node, prefix);
    case 'list_item': return serializeListMarkdown(S.nodes.bullet_list.create(null, [node]), prefix);
    case 'table_row': {
      const cells: string[] = [];
      node.forEach((cell) => cells.push(serializeCell(cell)));
      return `| ${cells.join(' | ')} |`;
    }
    case 'table_cell':
    case 'table_header': return serializeCell(node);
    default: return node.textContent;
  }
}

function serializeBlocks(content: Fragment): string {
  const parts: string[] = [];
  content.forEach((child) => parts.push(serializeBlock(child, '')));
  // Avoid creating a front matter pair, including a closing --- inside a later code block.
  if (content.firstChild?.type === S.nodes.horizontal_rule && parts.some((part, i) => i > 0 && /^---$/m.test(part))) parts[0] = '***';
  return parts.join('\n\n');
}

export function serializeMarkdown(doc: PMNode): string {
  const text = serializeBlocks(doc.content);
  return text ? text + '\n' : '';
}

/** Serialize a copied ProseMirror Slice as clean Markdown source for `text/plain` clipboard. */
export function serializeSliceMarkdown(slice: Slice): string {
  let { content, openStart, openEnd } = slice;
  while (openStart > 1 && openEnd > 1 && content.childCount === 1 && content.firstChild!.childCount === 1) {
    const first = content.firstChild!;
    if ((first.type.name === 'ordered_list' || first.type.name === 'bullet_list') && first.firstChild!.childCount !== 1) break;
    openStart--;
    openEnd--;
    content = first.content;
  }
  if (content.childCount === 1 && openStart === 1 && openEnd === 1) {
    const only = content.firstChild!;
    if (only.type.name === 'code_block' || only.type.name === 'front_matter') return only.textContent;
    if (only.type === S.nodes.paragraph) return serializeParagraph(only.content);
    if (only.isTextblock) return serializeInline(only.content);
  }
  return serializeBlocks(content);
}

const MARKDOWN_PASTE_RE = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|a\.\s|>\s?|```|~~~|\$\$|\[TOC\]|---\s*$|\|[^\n]+\|\s*\n\s*\|[\s:|-]+\|)|(?:\*\*|__|~~|==)[^*\s~=\n]|`[^`\n]+`|!?\[[^\]]+\]\([^)]+\)|<(?:strong|b|em|i|code|del|s|strike|mark|sub|sup|a|img|ul|ol|p)\b/i;

const ESCAPED_MARKDOWN_RE = /^ {0,3}(?:\\[#>+\-=]|\\\[TOC\]|(?:\d{1,9}|[a-z])\\[.)])|\\[\[\]]/im;

/** Parse plain-text clipboard content: Markdown syntax becomes rich nodes, ordinary text preserves context marks / line breaks. */
export function parseClipboardText(text: string, $context: ResolvedPos, plain: boolean): Slice {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!plain && (MARKDOWN_PASTE_RE.test(normalized) || ESCAPED_MARKDOWN_RE.test(normalized) || /(\*|(?<!\w)_|\$)(?!\s)[^\n]+?(?<!\s)\1|([~^])[^\s~^]+\2/.test(normalized))) {
    const parsed = parseMarkdown(normalized);
    if (parsed.childCount === 1 && parsed.firstChild?.type.name === 'paragraph' && !parsed.firstChild.attrs.indent) {
      return new Slice(parsed.firstChild.content, 0, 0);
    }
    return new Slice(parsed.content, 0, 0);
  }
  const marks = $context.marks();
  const lines = normalized.split('\n');
  if (lines.length === 1) {
    return new Slice(lines[0] ? Fragment.from(S.text(lines[0], marks)) : Fragment.empty, 0, 0);
  }
  return new Slice(Fragment.from(lines.map((line) => S.nodes.paragraph.create(null, line ? S.text(line, marks) : undefined))), 1, 1);
}

export const docPlainText = (doc: PMNode): string =>
  doc.textBetween(0, doc.content.size, '\n', ' ').replace(/[\u200b\ufeff]/gu, '');

export function extractHeadings(doc: PMNode): EditorHeading[] {
  const headings: EditorHeading[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'heading') {
      headings.push({ id: `heading-${headings.length}`, text: node.textContent.trim(), level: Number(node.attrs.level || 1) });
      return false;
    }
    return node.isBlock && node.type.name !== 'code_block';
  });
  return headings;
}
