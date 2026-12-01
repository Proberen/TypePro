function stripInlineDecorations(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~|==|\*|_)/g, '')
    .trim();
}

function parseFrontMatter(lines: string[]): { endIndex: number; titleLineIndex: number; titleValue: string } {
  if (!lines.length || lines[0].trim() !== '---') {
    return { endIndex: 0, titleLineIndex: -1, titleValue: '' };
  }
  let titleLineIndex = -1;
  let titleValue = '';
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      return { endIndex: i + 1, titleLineIndex, titleValue };
    }
    const match = lines[i].match(/^\s*title\s*:\s*(.+?)\s*$/);
    if (match && titleLineIndex === -1) {
      titleLineIndex = i;
      titleValue = match[1].replace(/^(['"])(.*)\1$/, '$2').trim();
    }
  }
  return { endIndex: 0, titleLineIndex: -1, titleValue: '' };
}

function fenceDelimiter(line: string): { char: string; len: number } | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  return { char: match[1][0], len: match[1].length };
}

export function extractDocumentTitle(markdown: string, fallback: string): string {
  const lines = markdown.split(/\r?\n/);
  const fm = parseFrontMatter(lines);
  let fence: { char: string; len: number } | null = null;

  for (let i = fm.endIndex; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const open = fenceDelimiter(line);
    if (open) {
      fence = open;
      continue;
    }

    const atx = line.match(/^ {0,3}#\s+([^\r\n]+)$/);
    if (atx) {
      const cleaned = stripInlineDecorations(atx[1].replace(/\s+#+\s*$/, ''));
      if (cleaned) return cleaned;
    }

    if (i + 1 < lines.length && /^ {0,3}=+\s*$/.test(lines[i + 1])) {
      const candidate = stripInlineDecorations(line);
      if (candidate && !/^ {0,3}[#>*-]/.test(line)) {
        return candidate;
      }
    }
  }

  return fm.titleValue || fallback;
}

export function renameDocumentTitle(markdown: string, previousTitle: string, nextTitle: string): string {
  const prev = previousTitle.trim();
  const next = nextTitle.trim();
  if (!next) return markdown;

  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  const fm = parseFrontMatter(lines);
  let changed = false;

  if (fm.titleLineIndex !== -1 && fm.titleValue === prev) {
    lines[fm.titleLineIndex] = lines[fm.titleLineIndex].replace(
      /^(\s*title\s*:\s*)(.+?)(\s*)$/,
      `$1${next}$3`,
    );
    changed = true;
  }

  let fence: { char: string; len: number } | null = null;
  for (let i = fm.endIndex; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const open = fenceDelimiter(line);
    if (open) {
      fence = open;
      continue;
    }

    const atx = line.match(/^ {0,3}#\s+([^\r\n]+)$/);
    if (atx) {
      const cleaned = stripInlineDecorations(atx[1].replace(/\s+#+\s*$/, ''));
      if (cleaned === prev) {
        lines[i] = `# ${next}`;
        changed = true;
      }
      break;
    }
  }

  return changed ? lines.join(eol) : markdown;
}

export function plainTextFromMarkdown(markdown: string): string {
  if (!markdown) return '';
  const lines = markdown.split(/\r?\n/);
  const fm = parseFrontMatter(lines);
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;

  for (let i = fm.endIndex; i < lines.length; i++) {
    let line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
        continue;
      }
      out.push(line);
      continue;
    }

    const open = fenceDelimiter(line);
    if (open) {
      fence = open;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) continue;
    if (/^\[TOC\]$/i.test(trimmed)) continue;
    if (/^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)) continue;

    line = line
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^ {0,3}#{1,6}\s+/, '')
      .replace(/\s+#+\s*$/, '')
      .replace(/^(?: {0,3}>\s*)+/, '')
      .replace(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gi, '')
      .replace(/^\s*(?:[-*+]|\d+[.)]|[a-zA-Z][.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^\s*\[[ xX]\]\s+/, '')
      .replace(/<[^>]+>/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\|/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      // Underscore delimiters inside a word are literal text in Markdown.
      .replace(/([\p{L}\p{N}\p{M}]_+)(?=[\p{L}\p{N}\p{M}])|_+|\*+|~~|==/gu, '$1')
      .trim();

    if (line) out.push(line);
  }

  return out.join('\n');
}

export function countVisibleWords(markdown: string): number {
  const plain = plainTextFromMarkdown(markdown);
  return plain.replace(/[\s\u200b\ufeff]+/g, '').length;
}
