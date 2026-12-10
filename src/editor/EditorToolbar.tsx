import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Baseline, Bold, Code, Code2, Ellipsis, Highlighter, Image, Italic, Link, List,
  ListOrdered, MessageSquareQuote, Minus, Network, Quote, Redo2, RemoveFormatting,
  Search, Sigma, SquareCheck, Strikethrough, Subscript, Superscript, Table2, Undo2, X,
} from 'lucide-react';
import { tableMarkdown } from './schema';

export interface ToolbarActiveState {
  heading: string;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  list?: string;
}

interface ToolbarProps {
  onCommand: (id: string) => void;
  onStyle: (style: string) => void;
  active: ToolbarActiveState;
}

const moreTools: [string, string, ReactNode][] = [
  ['alpha', '字母列表', <ListOrdered size={16} />], ['image', '图片', <Image size={16} />],
  ['rule', '分隔线', <Minus size={16} />], ['inlinecode', '行内代码', <Code size={16} />],
  ['mark', '高亮', <Highlighter size={16} />], ['math', '数学公式', <Sigma size={16} />],
  ['sub', '下标', <Subscript size={16} />], ['sup', '上标', <Superscript size={16} />],
  ['callout-note', '提示块', <MessageSquareQuote size={16} />], ['find', '页内查找', <Search size={16} />],
  ['clear', '清除格式', <RemoveFormatting size={16} />], ['slash', '所有语法', <span>/</span>],
];
const colors = ['#334155', '#5287ad', '#4a927e', '#b48a42', '#a95662', '#8c6eb1'];

export default function EditorToolbar({ onCommand, onStyle, active }: ToolbarProps) {
  const root = useRef<HTMLDivElement>(null);
  const [popover, setPopover] = useState<'color' | 'more' | null>(null);
  const [position, setPosition] = useState(12);

  useEffect(() => {
    if (!popover) return;
    const close = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setPopover(null); };
    const keys = (e: KeyboardEvent) => { if (e.key === 'Escape') setPopover(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', keys);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', keys); };
  }, [popover]);

  const btn = (id: string, label: string, icon: ReactNode, pressed?: boolean) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={() => { setPopover(null); onCommand(id); }}
    >{icon}</button>
  );

  const toggle = (kind: 'color' | 'more', target: HTMLButtonElement) => {
    const area = root.current!.getBoundingClientRect();
    setPosition(Math.max(8, Math.min(target.getBoundingClientRect().left - area.left, area.width - 278)));
    setPopover(popover === kind ? null : kind);
  };

  return (
    <div
      ref={root}
      className="editor-tools"
      aria-label="正文工具区"
      onMouseDown={(e) => { if ((e.target as HTMLElement).closest('button')) e.preventDefault(); }}
    >
      <div className="toolbar-strip" role="toolbar" aria-label="Markdown 工具">
        {btn('undo', '撤销 · ⌘ Z', <Undo2 size={16} />)}
        {btn('redo', '重做 · ⌘ ⇧ Z', <Redo2 size={16} />)}
        <span className="tool-separator" />
        <select
          aria-label="字体"
          title="字体"
          value={active.fontFamily}
          onChange={(e) => { if (!e.target.value) onCommand('clear-font'); else onStyle(`font-family:${e.target.value}`); }}
        >
          <option value="">默认字体</option>
          <option value="PingFang SC">苹方</option>
          <option value="Songti SC">宋体</option>
          <option value="Georgia">Georgia</option>
          <option value="Helvetica Neue">Helvetica</option>
          <option value="SFMono-Regular">等宽字体</option>
        </select>
        <select
          aria-label="正文或标题"
          title="正文或标题"
          value={active.heading}
          onChange={(e) => onCommand(e.target.value)}
        >
          <option value="paragraph">正文</option>
          {[1, 2, 3, 4, 5, 6].map((level) => <option value={`h${level}`} key={level}>标题 {level}</option>)}
        </select>
        <button type="button" aria-label="文字颜色" title="文字颜色" aria-expanded={popover === 'color'} onClick={(e) => toggle('color', e.currentTarget)}>
          <Baseline size={16} />
        </button>
        <span className="tool-separator" />
        {btn('bold', '加粗 · ⌘ B', <Bold size={16} />, active.bold)}
        {btn('italic', '斜体 · ⌘ I', <Italic size={16} />, active.italic)}
        {btn('strike', '删除线', <Strikethrough size={16} />, active.strike)}
        <span className="tool-separator" />
        {btn('code', '代码块', <Code2 size={16} />)}
        {btn('table', '插入表格', <Table2 size={16} />)}
        {btn('mermaid', '流程图', <Network size={16} />)}
        <span className="tool-separator" />
        {btn('bullet', '无序列表 · ⌘ ⌥ U', <List size={16} />, active.list === 'bullet')}
        {btn('ordered', '有序列表 · ⌘ ⌥ O', <ListOrdered size={16} />, active.list === 'ordered' || active.list === 'alpha')}
        {btn('task', '任务列表', <SquareCheck size={16} />, active.list === 'task')}
        {btn('quote', '引用', <Quote size={16} />)}
        {btn('link', '链接 · ⌘ K', <Link size={16} />)}
        <button type="button" aria-label="更多工具" title="更多工具" aria-expanded={popover === 'more'} onClick={(e) => toggle('more', e.currentTarget)}>
          <Ellipsis size={17} />
        </button>
      </div>
      {popover && (
        <div className="toolbar-popover" style={{ left: position }} role="group" aria-label={popover === 'color' ? '文字颜色' : '更多工具'}>
          {popover === 'color' ? (
            <>
              <h3>文字颜色</h3>
              <div className="text-colors">
                {colors.map((c) => (
                  <button key={c} type="button" aria-label={`文字颜色 ${c}`} style={{ '--text-color': c } as CSSProperties} onClick={() => { onStyle(`color:${c}`); setPopover(null); }} />
                ))}
              </div>
              <label className="toolbar-custom-color">
                自定义<input type="color" aria-label="自定义文字颜色" defaultValue="#5287ad" onChange={(e) => onStyle(`color:${e.target.value}`)} />
              </label>
              <button type="button" className="plain-tool" onClick={() => { onCommand('clear-color'); setPopover(null); }}>恢复默认颜色</button>
            </>
          ) : (
            <div className="more-tools">
              {moreTools.map(([id, label, icon]) => (
                <button type="button" key={id} onClick={() => { setPopover(null); onCommand(id); }}>{icon}<span>{label}</span></button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TableDialog({ onInsert, onClose }: { onInsert: (markdown: string) => void; onClose: () => void }) {
  const [rows, setRows] = useState(3);
  const [columns, setColumns] = useState(3);
  const [error, setError] = useState('');
  const gridRows = Math.min(7, Math.max(1, rows || 1));
  const gridColumns = Math.min(8, Math.max(1, columns || 1));
  return (
    <div className="editor-dialog-backdrop">
      <form
        className="editor-link-dialog table-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="插入表格"
        onSubmit={(e) => {
          e.preventDefault();
          try { onInsert(tableMarkdown(rows, columns)); } catch (err) { setError(String((err as Error).message)); }
        }}
        onKeyDown={(e) => trapDialogKeys(e, onClose)}
      >
        <header><h2>插入表格</h2><button type="button" aria-label="关闭表格设置" onClick={onClose}><X size={18} /></button></header>
        <div className="table-size">
          <label>行<input autoFocus aria-label="表格行数" type="number" min="1" max="100" value={Number.isNaN(rows) ? '' : rows} onChange={(e) => { setRows(e.target.valueAsNumber); setError(''); }} /></label>
          <span>×</span>
          <label>列<input aria-label="表格列数" type="number" min="1" max="30" value={Number.isNaN(columns) ? '' : columns} onChange={(e) => { setColumns(e.target.valueAsNumber); setError(''); }} /></label>
        </div>
        <p className="table-header-option">含 1 行表头</p>
        <div className="table-grid" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${gridColumns},1fr)` }}>
          {Array.from({ length: gridRows * gridColumns }, (_, i) => <i key={i} className={i < gridColumns ? 'th' : ''} />)}
        </div>
        <p className="table-size-label">{rows || 0} 行 × {columns || 0} 列</p>
        {error && <p role="alert">{error}</p>}
        <footer><button type="button" onClick={onClose}>取消</button><button type="submit">插入表格</button></footer>
      </form>
    </div>
  );
}

export function trapDialogKeys(event: React.KeyboardEvent<HTMLElement>, close: () => void) {
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  event.stopPropagation();
  if (event.key === 'Escape') { event.preventDefault(); close(); }
  if (event.key === 'Tab') {
    const els = [...event.currentTarget.querySelectorAll<HTMLElement>('button,input,select,textarea,[tabindex="0"]')].filter((el) => !el.hasAttribute('disabled'));
    const first = els[0], last = els[els.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }
}
