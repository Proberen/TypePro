import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Code2, CornerDownLeft, FileText, GitFork, Highlighter, Image, Italic, Link, List, ListChecks, ListOrdered, Minus, Pilcrow, Quote, Sigma, Strikethrough, Subscript, Superscript, Table2, X } from 'lucide-react';
import { EDITOR_CATEGORIES, EDITOR_COMMANDS, EDITOR_SHORTCUTS, type EditorCommand } from './commands';
import { createIMEGuard } from './ime-guard';

const ICONS = { list: List, ordered: ListOrdered, task: ListChecks, quote: Quote, rule: Minus, code: Code2, table: Table2, link: Link, image: Image, italic: Italic, strike: Strikethrough, mark: Highlighter, sub: Subscript, sup: Superscript, math: Sigma, graph: GitFork, outline: List, file: FileText, paragraph: Pilcrow, break: CornerDownLeft, escape: ArrowDownToLine } as const;

export function CommandIcon({ symbol }: { symbol: string }) {
  const Icon = ICONS[symbol as keyof typeof ICONS];
  return Icon ? <Icon size={16} aria-hidden="true" /> : <span>{symbol}</span>;
}

export function filterSlashCommands(query: string, category = '全部'): EditorCommand[] {
  const q = query.trim().toLowerCase();
  return EDITOR_COMMANDS.filter((c) => (category === '全部' || c.category === category) && (!q || `${c.label} ${c.id} ${c.syntax}`.toLowerCase().includes(q)));
}

export interface SlashMenuProps {
  x: number;
  y: number;
  inlineQuery?: string;
  onCommand: (command: EditorCommand) => void;
  onClose: (restore: boolean) => void;
}

export default function SlashMenu({ x, y, inlineQuery, onCommand, onClose }: SlashMenuProps) {
  const isInline = inlineQuery !== undefined;
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('全部');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const ime = useRef(createIMEGuard());

  const effectiveQuery = isInline ? inlineQuery : query;
  const list = filterSlashCommands(effectiveQuery, category);
  const selected = Math.min(index, Math.max(0, list.length - 1));

  useEffect(() => {
    if (!isInline) input.current?.focus();
    const outside = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node)) onClose(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [isInline, onClose]);

  useEffect(() => { setIndex(0); }, [effectiveQuery]);
  useEffect(() => { menu.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' }); }, [selected]);

  useEffect(() => {
    if (!isInline) return;
    const onCompStart = () => ime.current.onCompositionStart();
    const onCompEnd = (e: CompositionEvent) => ime.current.onCompositionEnd(e.timeStamp);
    const onKeyUp = (e: KeyboardEvent) => ime.current.onKeyUp(e);
    const onKeyDown = (e: KeyboardEvent) => {
      if (ime.current.handleKeyDown(e) !== 'allow') return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(false); }
      else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.length) {
        e.preventDefault(); e.stopPropagation();
        setIndex((p) => (Math.min(p, list.length - 1) + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length);
      } else if (e.key === 'Enter' && list[selected]) { e.preventDefault(); e.stopPropagation(); onCommand(list[selected]); }
    };
    window.addEventListener('compositionstart', onCompStart, true);
    window.addEventListener('compositionend', onCompEnd, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('compositionstart', onCompStart, true);
      window.removeEventListener('compositionend', onCompEnd, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isInline, list, selected, onCommand, onClose]);

  return (
    <div ref={menu} className="editor-slash-menu" role="dialog" aria-label="插入语法" style={{ left: x, top: y }}
      onCompositionStart={() => ime.current.onCompositionStart()} onCompositionEnd={(e) => ime.current.onCompositionEnd(e.timeStamp)}
      onKeyUp={(e) => ime.current.onKeyUp(e.nativeEvent)} onBlur={() => ime.current.onBlur()}
      onKeyDown={(e) => {
        if (ime.current.handleKeyDown(e.nativeEvent) !== 'allow') return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(!isInline); }
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIndex((selected + (e.key === 'ArrowDown' ? 1 : -1) + Math.max(1, list.length)) % Math.max(1, list.length)); }
        else if (e.key === 'Enter' && list[selected]) { e.preventDefault(); onCommand(list[selected]); }
      }}>
      <div className="editor-slash-search">
        <b>/</b>
        <input ref={input} role="combobox" aria-expanded="true" aria-controls="editor-slash-results"
          aria-activedescendant={list[selected] ? `editor-command-${list[selected].id}` : undefined}
          aria-label="搜索语法" placeholder="搜索语法…" autoComplete="off" value={effectiveQuery} readOnly={isInline}
          onChange={(e) => { if (!isInline) { setQuery(e.target.value); setIndex(0); } }} />
        <button type="button" aria-label="关闭语法菜单" onClick={() => onClose(!isInline)}><X size={16} /></button>
      </div>
      <div className="editor-slash-categories">
        {EDITOR_CATEGORIES.map((item) => (
          <button type="button" key={item} className={category === item ? 'active' : ''}
            onMouseDown={(e) => e.preventDefault()} onClick={() => { setCategory(item); setIndex(0); }}>{item}</button>
        ))}
      </div>
      <div className="editor-slash-results" id="editor-slash-results" role="listbox">
        {list.length ? list.map((item, i) => (
          <div key={item.id}>
            {(i === 0 || list[i - 1].category !== item.category) && <div className="editor-slash-group">{item.category}</div>}
            <button type="button" id={`editor-command-${item.id}`} className={`editor-slash-item ${selected === i ? 'is-selected' : ''}`}
              role="option" aria-selected={selected === i} onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setIndex(i)} onClick={() => onCommand(item)}>
              <span className="editor-slash-symbol"><CommandIcon symbol={item.symbol} /></span>
              <span>{item.label}</span>
              <kbd title={item.syntax}>{EDITOR_SHORTCUTS.find((s) => s.id === item.id)?.keys || item.syntax}</kbd>
            </button>
          </div>
        )) : <div className="editor-slash-empty">没有匹配的语法</div>}
      </div>
      <footer className="editor-slash-footer"><span><kbd>↑↓</kbd>选择</span><span><kbd>↵</kbd>插入</span><span><kbd>Esc</kbd>关闭</span></footer>
    </div>
  );
}
