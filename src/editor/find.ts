export interface TextMatch {
  index: number;
  start: number;
  end: number;
}

export function findTextMatches(
  haystack: string,
  needle: string,
  caseSensitive = false,
): TextMatch[] {
  if (!needle) return [];
  const source = caseSensitive ? haystack : haystack.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  const step = Math.max(1, target.length);
  const matches: TextMatch[] = [];
  let from = 0;
  let index = 0;
  while (from <= source.length - target.length) {
    const pos = source.indexOf(target, from);
    if (pos === -1) break;
    matches.push({ index, start: pos, end: pos + needle.length });
    index += 1;
    from = pos + step;
  }
  return matches;
}

export function replaceTextMatches(
  haystack: string,
  needle: string,
  replacement: string,
  options?: { caseSensitive?: boolean; targetIndex?: number },
): { text: string; count: number } {
  const caseSensitive = options?.caseSensitive ?? false;
  const matches = findTextMatches(haystack, needle, caseSensitive);
  if (matches.length === 0) {
    return { text: haystack, count: 0 };
  }
  if (options?.targetIndex !== undefined) {
    const target = matches[options.targetIndex];
    if (!target) {
      return { text: haystack, count: 0 };
    }
    return {
      text: haystack.slice(0, target.start) + replacement + haystack.slice(target.end),
      count: 1,
    };
  }
  let result = '';
  let cursor = 0;
  for (const m of matches) {
    result += haystack.slice(cursor, m.start) + replacement;
    cursor = m.end;
  }
  result += haystack.slice(cursor);
  return { text: result, count: matches.length };
}

export type DOMSearchTarget =
  | { kind: 'dom-range'; range: Range; collapsedCodeBlock?: HTMLElement }
  | { kind: 'code-widget'; block: HTMLElement; from: number; to: number; collapsedCodeBlock?: HTMLElement };

const SKIP_SELECTOR = '.vditor-ir__marker, [data-render], .vditor-ir__preview, .note-line-gutter, .note-codehead';
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'PRE', 'TD', 'TH', 'DT', 'DD', 'SUMMARY', 'FIGCAPTION',
]);

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function shouldSkipElement(el: Element): boolean {
  return el.matches(SKIP_SELECTOR);
}

function resolveOffset(segments: TextSegment[], offset: number, isEnd: boolean): { node: Text; offset: number } | null {
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (isEnd ? offset <= seg.end : offset < seg.end) {
      return { node: seg.node, offset: Math.max(0, offset - seg.start) };
    }
  }
  const last = segments[segments.length - 1];
  if (last && offset === last.end) {
    return { node: last.node, offset: last.node.data.length };
  }
  return null;
}

function flushSegments(
  doc: Document,
  segments: TextSegment[],
  buffer: string,
  query: string,
  caseSensitive: boolean,
  out: DOMSearchTarget[],
  collapsedCodeBlock?: HTMLElement,
) {
  if (segments.length === 0 || !buffer) return;
  const matches = findTextMatches(buffer, query, caseSensitive);
  for (const m of matches) {
    const startPos = resolveOffset(segments, m.start, false);
    const endPos = resolveOffset(segments, m.end, true);
    if (!startPos || !endPos) continue;
    const range = doc.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);
    out.push({ kind: 'dom-range', range, collapsedCodeBlock });
  }
}

export function collectDOMMatches(
  root: HTMLElement,
  query: string,
  caseSensitive: boolean,
  getCodeWidgetValue?: (block: HTMLElement) => string | undefined,
): DOMSearchTarget[] {
  if (!query) return [];
  const doc = root.ownerDocument;
  const results: DOMSearchTarget[] = [];

  let segments: TextSegment[] = [];
  let buffer = '';

  function flush(collapsedCodeBlock?: HTMLElement) {
    flushSegments(doc, segments, buffer, query, caseSensitive, results, collapsedCodeBlock);
    segments = [];
    buffer = '';
  }

  function walk(node: Node, collapsedCodeBlock?: HTMLElement) {
    if (node.nodeType === 3) {
      const textNode = node as Text;
      const value = textNode.data;
      if (value) {
        const start = buffer.length;
        buffer += value;
        segments.push({ node: textNode, start, end: buffer.length });
      }
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;

    if (el !== root && shouldSkipElement(el)) {
      return;
    }

    const isCodeBlock = el.matches('[data-type="code-block"], .note-codebox');
    if (isCodeBlock) {
      flush(collapsedCodeBlock);
      const collapsed = el.classList.contains('note-code-collapsed') ? el : undefined;
      const widgetValue = getCodeWidgetValue?.(el);
      if (widgetValue !== undefined) {
        const matches = findTextMatches(widgetValue, query, caseSensitive);
        for (const m of matches) {
          results.push({
            kind: 'code-widget',
            block: el,
            from: m.start,
            to: m.end,
            collapsedCodeBlock: collapsed,
          });
        }
        return;
      }
      const codeTarget = el.querySelector('pre > code') || el;
      for (const child of Array.from(codeTarget.childNodes)) {
        walk(child, collapsed);
      }
      flush(collapsed);
      return;
    }

    const isBlock = el !== root && BLOCK_TAGS.has(el.tagName);
    if (isBlock) flush(collapsedCodeBlock);

    for (const child of Array.from(el.childNodes)) {
      walk(child, collapsedCodeBlock);
    }

    if (isBlock) flush(collapsedCodeBlock);
  }

  walk(root);
  flush();
  return results;
}
