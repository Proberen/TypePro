export const PAIR_MARKERS: Record<string, [string, string]> = {
  '*': ['*', '*'],
  '`': ['`', '`'],
  '~': ['~~', '~~'],
  '=': ['==', '=='],
  '$': ['$', '$'],
};

export function tableMarkdown(rows: number, columns: number) {
  if (!Number.isInteger(rows) || !Number.isInteger(columns) || rows < 1 || rows > 100 || columns < 1 || columns > 30) throw new Error('行数为 1–100，列数为 1–30');
  const row = '| ' + Array(columns).fill(' ').join(' | ') + ' |\n';
  return row + '| ' + Array(columns).fill('---').join(' | ') + ' |\n' + row.repeat(rows - 1) + '\n';
}
export function safeTextStyle(raw: string) {
  const result: Record<string, string> = {};
  for (const declaration of raw.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const key = declaration.slice(0, colon).trim().toLowerCase(), value = declaration.slice(colon + 1).trim();
    if (key === 'color' && /^(?:#[0-9a-f]{3,8}|rgba?\([\d.,%\s]+\)|hsla?\([\d.,%\s]+\)|[a-z]{1,25})$/i.test(value)) result.color = value;
    if (key === 'font-family' && value.length <= 150 && /^[\w\s,\-"'\u4e00-\u9fff]+$/.test(value)) result['font-family'] = value;
  }
  return Object.entries(result).map(([key, value]) => `${key}:${value}`).join(';');
}
export function styledMarkdown(text: string, style: string) {
  const safe = safeTextStyle(style).replace(/"/g, '&quot;');
  return safe ? `<span style="${safe}">${text}</span>` : text;
}
/** IR retains literal HTML markers. This visual-only wrapper is ignored by serialization. */
export function decorateInlineStyles(root: HTMLElement) {
  const starts = [...root.querySelectorAll<HTMLElement>('[data-type="html-inline"]')].reverse();
  for (const start of starts) {
    const raw = start.textContent || '';
    const match = raw.match(/^<span\s+style=(?:"([^"]*)"|'([^']*)')\s*>$/i);
    const style = match && safeTextStyle(match[1] || match[2]);
    if (!style) continue;
    let sibling = start.nextSibling, depth = 0, end: Node | null = null;
    while (sibling) {
      if (sibling instanceof HTMLElement && sibling.dataset.type === 'html-inline') {
        const marker = sibling.textContent || '';
        if (/^<span(?:\s|>)/i.test(marker)) depth++;
        if (/^<\/span\s*>$/i.test(marker)) { if (!depth) { end = sibling; break; } depth--; }
      }
      sibling = sibling.nextSibling;
    }
    if (!end) continue;
    start.classList.add('note-style-marker');
    if (end instanceof HTMLElement) end.classList.add('note-style-marker');
    const existing = start.nextSibling;
    if (existing instanceof HTMLElement && existing.classList.contains('note-inline-style') && existing.nextSibling === end) {
      if (existing.getAttribute('style') !== style) existing.setAttribute('style', style);
      continue;
    }
    const range = document.createRange(); range.setStartAfter(start); range.setEndBefore(end);
    const span = document.createElement('span'); span.className = 'note-inline-style'; span.setAttribute('style', style);
    span.append(range.extractContents()); range.insertNode(span);
  }
}

/** Wrap text segments independently so formatting never joins adjacent document blocks. */
export function applySelectedTextStyle(root: HTMLElement, range: Range, style: string) {
  const safe = safeTextStyle(style);
  if (!safe || range.collapsed || !root.contains(range.commonAncestorContainer)) return false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode(node) {
    return node.parentElement?.closest('[data-render],.vditor-ir__preview,.vditor-ir__marker:not(pre),[data-type="code-block"],pre:not(.vditor-reset),code') || !range.intersectsNode(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
  } });
  const segments: { node: Text; start: number; end: number }[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (end > start) segments.push({ node, start, end });
  }
  for (const { node, start, end } of segments.reverse()) {
    const segment = document.createRange(); segment.setStart(node, start); segment.setEnd(node, end);
    const content = segment.extractContents();
    const fragment = document.createDocumentFragment(); fragment.append(createHtmlInlineMarker(root.ownerDocument, `<span style="${safe.replace(/"/g, '&quot;')}">`), content, createHtmlInlineMarker(root.ownerDocument, '</span>'));
    segment.insertNode(fragment);
  }
  return segments.length > 0;
}

function parseStyleMap(raw: string): Record<string, string> {
  const safe = safeTextStyle(raw);
  const map: Record<string, string> = {};
  if (!safe) return map;
  for (const decl of safe.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const key = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (key && val) map[key] = val;
  }
  return map;
}

function serializeStyleMap(map: Record<string, string>): string {
  return Object.entries(map)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

function createHtmlInlineMarker(doc: Document, text: string): HTMLElement {
  const span = doc.createElement('span');
  span.dataset.type = 'html-inline';
  span.className = 'vditor-ir__node';
  const code = doc.createElement('code');
  code.className = 'vditor-ir__marker';
  code.textContent = text;
  span.append(code);
  return span;
}

function findMatchingEndMarker(start: HTMLElement): HTMLElement | null {
  let sibling: Node | null = start.nextSibling;
  let depth = 0;
  while (sibling) {
    if (sibling instanceof HTMLElement && sibling.dataset.type === 'html-inline') {
      const marker = sibling.textContent || '';
      if (/^<span(?:\s|>)/i.test(marker)) depth++;
      if (/^<\/span\s*>$/i.test(marker)) {
        if (!depth) return sibling;
        depth--;
      }
    }
    sibling = sibling.nextSibling;
  }
  return null;
}

function hasMeaningfulContent(fragment: DocumentFragment): boolean {
  return Boolean(fragment.textContent) || Boolean(fragment.querySelector('img,br,input'));
}

function wrapWithStyleMarkers(doc: Document, style: string, content: DocumentFragment): DocumentFragment {
  const frag = doc.createDocumentFragment();
  if (!style) {
    frag.append(content);
    return frag;
  }
  frag.append(
    createHtmlInlineMarker(doc, `<span style="${style.replace(/"/g, '&quot;')}">`),
    content,
    createHtmlInlineMarker(doc, '</span>'),
  );
  return frag;
}

export function clearSelectedTextStyle(
  root: HTMLElement,
  range: Range,
  property?: 'color' | 'font-family',
): boolean {
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return false;

  root.querySelectorAll<HTMLElement>('.note-inline-style').forEach(span => {
    span.replaceWith(...span.childNodes);
  });

  const doc = root.ownerDocument;
  const starts = [...root.querySelectorAll<HTMLElement>('[data-type="html-inline"]')].reverse();
  let changed = false;

  for (const start of starts) {
    const raw = start.textContent || '';
    const match = raw.match(/^<span\s+style=(?:"([^"]*)"|'([^']*)')\s*>$/i);
    if (!match) continue;
    const styleMap = parseStyleMap(match[1] || match[2] || '');
    const originalStyle = serializeStyleMap(styleMap);
    if (!originalStyle) continue;
    if (property && !(property in styleMap)) continue;

    const end = findMatchingEndMarker(start);
    if (!end || start.parentNode !== end.parentNode) continue;

    const spanRange = doc.createRange();
    spanRange.setStartAfter(start);
    spanRange.setEndBefore(end);

    if (
      range.compareBoundaryPoints(Range.END_TO_START, spanRange) >= 0 ||
      range.compareBoundaryPoints(Range.START_TO_END, spanRange) <= 0
    ) {
      continue;
    }

    const remainingMap = { ...styleMap };
    if (property) delete remainingMap[property];
    else {
      delete remainingMap.color;
      delete remainingMap['font-family'];
    }
    const remainingStyle = serializeStyleMap(remainingMap);

    const beforeRange = doc.createRange();
    beforeRange.setStart(spanRange.startContainer, spanRange.startOffset);
    if (range.compareBoundaryPoints(Range.START_TO_START, spanRange) > 0) {
      beforeRange.setEnd(range.startContainer, range.startOffset);
    } else {
      beforeRange.setEnd(spanRange.startContainer, spanRange.startOffset);
    }

    const afterRange = doc.createRange();
    if (range.compareBoundaryPoints(Range.END_TO_END, spanRange) < 0) {
      afterRange.setStart(range.endContainer, range.endOffset);
    } else {
      afterRange.setStart(spanRange.endContainer, spanRange.endOffset);
    }
    afterRange.setEnd(spanRange.endContainer, spanRange.endOffset);

    const afterFrag = afterRange.extractContents();
    const middleRange = doc.createRange();
    middleRange.setStart(beforeRange.endContainer, beforeRange.endOffset);
    middleRange.setEnd(spanRange.endContainer, spanRange.endOffset);
    const middleFrag = middleRange.extractContents();
    const beforeFrag = beforeRange.extractContents();

    const replacement = doc.createDocumentFragment();
    if (hasMeaningfulContent(beforeFrag)) {
      replacement.append(wrapWithStyleMarkers(doc, originalStyle, beforeFrag));
    }
    if (hasMeaningfulContent(middleFrag)) {
      replacement.append(wrapWithStyleMarkers(doc, remainingStyle, middleFrag));
    }
    if (hasMeaningfulContent(afterFrag)) {
      replacement.append(wrapWithStyleMarkers(doc, originalStyle, afterFrag));
    }

    start.before(replacement);
    start.remove();
    end.remove();
    changed = true;
  }

  return changed;
}

export function inspectSelectionStyle(
  root: HTMLElement,
  node: Node | null,
): { fontFamily: string; color: string; heading: string } {
  const empty = { fontFamily: '', color: '', heading: 'paragraph' };
  if (!node || !root.contains(node)) return empty;

  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  const headingEl = el?.closest('h1,h2,h3,h4,h5,h6');
  const heading = headingEl && root.contains(headingEl) ? headingEl.tagName.toLowerCase() : 'paragraph';

  let fontFamily = '';
  let color = '';

  let cur: HTMLElement | null = el;
  while (cur && root.contains(cur)) {
    if (cur.classList.contains('note-inline-style')) {
      const map = parseStyleMap(cur.getAttribute('style') || '');
      if (!color && map.color) color = map.color;
      if (!fontFamily && map['font-family']) fontFamily = map['font-family'].replace(/^['"]|['"]$/g, '').trim();
    }
    if (cur === root) break;
    cur = cur.parentElement;
  }

  // Also check enclosing [data-type="html-inline"] markers in the same block
  let child: Node | null = node;
  while (child && child.parentNode && child.parentNode !== root) {
    let prev: Node | null = child.previousSibling;
    let depth = 0;
    while (prev) {
      if (prev instanceof HTMLElement && prev.dataset.type === 'html-inline') {
        const marker = prev.textContent || '';
        if (/^<\/span\s*>$/i.test(marker)) {
          depth++;
        } else {
          const match = marker.match(/^<span\s+style=(?:"([^"]*)"|'([^']*)')\s*>$/i);
          if (match) {
            if (depth === 0) {
              const map = parseStyleMap(match[1] || match[2] || '');
              if (!color && map.color) color = map.color;
              if (!fontFamily && map['font-family']) fontFamily = map['font-family'].replace(/^['"]|['"]$/g, '').trim();
            } else {
              depth--;
            }
          }
        }
      }
      prev = prev.previousSibling;
    }
    child = child.parentNode;
  }

  return { fontFamily, color, heading };
}

interface MarkdownEngine { HTML2Md: (html: string) => string; VditorIRDOM2Md: (html: string) => string }
/** Clear uses visible HTML so stale IR data-type wrappers cannot reapply formatting. */
export function visibleBlockMarkdown(block: HTMLElement, lute: MarkdownEngine, selection?: Range) {
  const clone = block.cloneNode(true) as HTMLElement;
  const selected: { node: Text; start: number; end: number }[] = [];
  if (selection) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, { acceptNode(node) {
      return node.parentElement?.closest('[data-render],.vditor-ir__preview,.vditor-ir__marker:not(pre),[data-type="code-block"],pre:not(.vditor-reset)') || !selection.intersectsNode(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    } });
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const start = node === selection.startContainer ? selection.startOffset : 0;
      const end = node === selection.endContainer ? selection.endOffset : node.length;
      if (end <= start) continue;
      const path: number[] = [];
      let original: Node = node;
      while (original !== block) {
        const parent = original.parentNode!;
        path.unshift([...parent.childNodes].indexOf(original as ChildNode)); original = parent;
      }
      let copy: Node = clone;
      for (const index of path) copy = copy.childNodes[index];
      selected.push({ node: copy as Text, start, end });
    }
  }
  const replacements: [string, string][] = [];
  function preserve(element: Element, markdown: string) {
    const token = `TYPEPROINLINE${crypto.randomUUID().replace(/-/g, '')}END`;
    element.replaceWith(document.createTextNode(token)); replacements.push([token, markdown]);
  }
  clone.querySelectorAll('[data-type="inline-node"],[data-type="math-block"][data-block]').forEach(node => preserve(node, lute.VditorIRDOM2Md(node.outerHTML).trim()));
  clone.querySelectorAll<HTMLElement>('[data-type="code-block"]').forEach(node => {
    const pre = node.querySelector(':scope > pre'); if (pre) node.replaceWith(pre);
  });
  clone.querySelectorAll<HTMLElement>('[data-type="a"]').forEach(node => {
    const label = node.querySelector('.vditor-ir__link'), url = node.querySelector('.vditor-ir__marker--link');
    if (!label || !url) return;
    const link = document.createElement('a'); link.setAttribute('href', url.textContent || ''); link.append(...label.childNodes); node.replaceWith(link);
  });
  clone.querySelectorAll<HTMLImageElement>('img[data-note-asset]').forEach(image => image.setAttribute('src', image.dataset.noteAsset!));
  clone.querySelectorAll('[data-render],.vditor-ir__preview,.vditor-ir__marker:not(pre),[data-type="html-inline"],wbr').forEach(node => node.remove());
  clone.querySelectorAll<HTMLElement>('span').forEach(span => { if (!safeTextStyle(span.getAttribute('style') || '')) span.replaceWith(...span.childNodes); });
  for (const { node, start, end } of selected.reverse()) {
    if (!clone.contains(node)) continue;
    node.splitText(end);
    let unit: Node = node.splitText(start);
    let parent = unit.parentElement;
    while (parent && parent !== clone && /^(SPAN|STRONG|B|EM|I|S|DEL|MARK|SUB|SUP|CODE|FONT|A|U)$/.test(parent.tagName)) {
      const before = parent.cloneNode(false) as HTMLElement, after = parent.cloneNode(false) as HTMLElement;
      while (parent.firstChild && parent.firstChild !== unit) before.append(parent.firstChild);
      while (unit.nextSibling) after.append(unit.nextSibling);
      let cleared = unit;
      if (parent.tagName === 'A') {
        const link = parent.cloneNode(false) as HTMLElement;
        link.removeAttribute('style'); link.removeAttribute('class'); link.append(unit); cleared = link;
      }
      const meaningful = (element: HTMLElement) => !!element.textContent || !!element.querySelector('img,br,input');
      parent.replaceWith(...(meaningful(before) ? [before] : []), cleared, ...(meaningful(after) ? [after] : []));
      unit = cleared; parent = unit.parentElement;
    }
  }
  [...clone.querySelectorAll<HTMLElement>('span[style],font')].reverse().forEach(span => {
    const style = safeTextStyle(span.getAttribute('style') || '') || safeTextStyle(`font-family:${span.getAttribute('face') || ''};color:${span.getAttribute('color') || ''}`);
    if (style) preserve(span, `<span style="${style.replace(/"/g, '&quot;')}">${span.innerHTML}</span>`);
  });
  let markdown = lute.HTML2Md(clone.outerHTML);
  for (const [token, value] of replacements.reverse()) markdown = markdown.split(token).join(value);
  return markdown;
}
