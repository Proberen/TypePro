function stripInlineDecorations(text: string): string {
  // Keep code intact while dropping HTML, images and link destinations.
  return text
    .replace(/(`[^`]+`)|<!--[\s\S]*?-->|<[^>]+>|!\[[^\]]*\]\([^)]*\)|\[([^\]]+)\]\([^)]*\)/g, '$1$2')
    .replace(/`([^`]+)`|\\([_*~=`])|([\p{L}\p{N}\p{M}]_+)(?=[\p{L}\p{N}\p{M}])|((?:^|\s)\*(?=\s|$))|_+|\*+|~~|==/gu, '$1$2$3$4')
    .trim();
}

function parseFrontMatter(lines: string[]) {
  if (!lines.length || lines[0].trim() !== '---') return { endIndex: 0, titleLineIndex: -1, titleValue: '' };
  let titleLineIndex = -1, titleValue = '';
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') return { endIndex: i + 1, titleLineIndex, titleValue };
    const m = titleLineIndex === -1 ? lines[i].match(/^\s*title\s*:\s*(.+?)\s*$/) : null;
    if (m) { titleLineIndex = i; titleValue = m[1].replace(/^(['"])(.*)\1$/, '$2').trim(); }
  }
  return { endIndex: 0, titleLineIndex: -1, titleValue: '' };
}

function nextFence(line: string, open: string | null): string | null {
  if (!open) return /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
  return /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1]?.startsWith(open) ? null : open;
}

function headingTitle(line: string): string | undefined {
  const m = /^ {0,3}#\s+([^\r\n]+)$/.exec(line);
  return m ? stripInlineDecorations(m[1].replace(/\s+#+\s*$/, '')) : undefined;
}

function findDocumentHeading(lines: string[], start: number) {
  let fence: string | null = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i], prev = fence;
    fence = nextFence(line, fence);
    if (prev || fence) continue;
    const title = headingTitle(line);
    if (title) return { index: i, title, setext: false };
    if (!/^ {0,3}=+\s*$/.test(lines[i + 1] ?? '')) continue;
    // A Setext underline can only promote paragraph text, not code or another block.
    const text = line.replace(/^ {0,3}/, '');
    if (/^(?:[ \t#>]|(?:[-*+]|\d{1,9}[.)])(?:\s|$)|-{3,}\s*$)/.test(text)) continue;
    const candidate = stripInlineDecorations(text);
    if (candidate) return { index: i, title: candidate, setext: true };
  }
}

export function extractDocumentTitle(markdown: string, fallback: string): string {
  const nl = markdown.indexOf('\n');
  const first = headingTitle(nl === -1 ? markdown : markdown.slice(0, nl).replace(/\r$/, ''));
  if (first) return first;
  const lines = markdown.split(/\r?\n/), fm = parseFrontMatter(lines);
  return findDocumentHeading(lines, fm.endIndex)?.title || fm.titleValue || fallback;
}

export function renameDocumentTitle(markdown: string, previousTitle: string, nextTitle: string): string {
  const prev = previousTitle.trim(), next = nextTitle.trim();
  if (!next) return markdown;
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n', lines = markdown.split(/\r?\n/), fm = parseFrontMatter(lines);
  let changed = false;
  if (fm.titleLineIndex !== -1 && fm.titleValue === prev) {
    lines[fm.titleLineIndex] = lines[fm.titleLineIndex].replace(/^(\s*title\s*:\s*).+?(\s*)$/, (_, prefix, suffix) => prefix + next + suffix);
    changed = true;
  }
  const heading = findDocumentHeading(lines, fm.endIndex);
  if (heading?.title === prev) {
    const line = lines[heading.index];
    lines[heading.index] = heading.setext ? line.replace(line.trim(), () => next) : `# ${next}`;
    changed = true;
  }
  return changed ? lines.join(eol) : markdown;
}

export function plainTextFromMarkdown(markdown: string): string {
  if (!markdown) return '';
  const lines = markdown.split(/\r?\n/), fm = parseFrontMatter(lines), out: string[] = [];
  let fence: string | null = null;
  for (let i = fm.endIndex; i < lines.length; i++) {
    let line = lines[i];
    const prev = fence;
    fence = nextFence(line, fence);
    if (prev || fence) { if (prev && fence) out.push(line); continue; }
    const trimmed = line.trim();
    if (!trimmed || /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line) || /^\[TOC\]$/i.test(trimmed) || /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)) continue;
    line = stripInlineDecorations(line
      .replace(/^ {0,3}#{1,6}\s+|\s+#+\s*$|^(?: {0,3}>\s*)+|\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gi, '')
      .replace(/^\s*(?:[-*+]|\d+[.)]|[a-zA-Z][.)])\s+(?:\[[ xX]\]\s+)?|^\s*\[[ xX]\]\s+/, '')
      .replace(/\|/g, ' '));
    if (line) out.push(line);
  }
  return out.join('\n');
}

export const countVisibleWords = (markdown: string): number =>
  plainTextFromMarkdown(markdown).replace(/[\s\u200b\ufeff]+/g, '').length;
