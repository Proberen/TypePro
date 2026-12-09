import { useEffect, useRef, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, Replace, X } from 'lucide-react';
import { createIMEGuard } from './ime-guard';

export interface FindBarProps {
  open: boolean;
  showReplace: boolean;
  canReplace: boolean;
  query: string;
  replacement: string;
  caseSensitive: boolean;
  currentIndex: number;
  total: number;
  onQueryChange: (value: string) => void;
  onReplacementChange: (value: string) => void;
  onToggleCase: () => void;
  onToggleReplace: () => void;
  onStep: (delta: 1 | -1) => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export default function FindBar(p: FindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const ime = useRef(createIMEGuard());

  useEffect(() => {
    if (!p.open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [p.open]);

  if (!p.open) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLElement>, src: 'query' | 'replace' | 'box') => {
    if (ime.current.handleKeyDown(e.nativeEvent) !== 'allow') return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.onClose(); }
    else if (e.key === 'Enter' && src === 'query') { e.preventDefault(); e.stopPropagation(); p.onStep(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Enter' && src === 'replace' && p.canReplace) { e.preventDefault(); e.stopPropagation(); p.onReplaceCurrent(); }
  };

  const imeProps = {
    onCompositionStart: () => ime.current.onCompositionStart(),
    onCompositionEnd: (e: React.CompositionEvent) => ime.current.onCompositionEnd(e.timeStamp),
    onKeyUp: (e: KeyboardEvent) => ime.current.onKeyUp(e.nativeEvent),
    onBlur: () => ime.current.onBlur(),
  };

  const count = !p.query ? '0 / 0' : p.total === 0 ? '无结果' : `${p.currentIndex >= 0 ? p.currentIndex + 1 : 0} / ${p.total}`;

  return (
    <div className="note-find-bar" role="search" aria-label="页内查找与替换" onKeyDown={(e) => onKeyDown(e, 'box')}>
      <div className="note-find-row">
        {p.canReplace && (
          <button type="button" className={`note-find-icon-btn ${p.showReplace ? 'is-active' : ''}`}
            title={p.showReplace ? '收起替换' : '展开替换'} aria-label={p.showReplace ? '收起替换' : '展开替换'}
            aria-expanded={p.showReplace} onClick={p.onToggleReplace}><Replace size={15} /></button>
        )}
        <input ref={inputRef} type="text" className="note-find-input" aria-label="查找内容" placeholder="查找…"
          value={p.query} onChange={(e) => p.onQueryChange(e.target.value)} {...imeProps} onKeyDown={(e) => onKeyDown(e, 'query')} />
        <span className="note-find-count" aria-live="polite">{count}</span>
        <button type="button" className={`note-find-case-btn ${p.caseSensitive ? 'is-active' : ''}`}
          title="区分大小写" aria-label="区分大小写" aria-pressed={p.caseSensitive} onClick={p.onToggleCase}>Aa</button>
        <button type="button" className="note-find-icon-btn" title="上一个 (Shift+Enter)" aria-label="上一个匹配"
          disabled={p.total === 0} onClick={() => p.onStep(-1)}><ChevronUp size={16} /></button>
        <button type="button" className="note-find-icon-btn" title="下一个 (Enter)" aria-label="下一个匹配"
          disabled={p.total === 0} onClick={() => p.onStep(1)}><ChevronDown size={16} /></button>
        <button type="button" className="note-find-icon-btn" title="关闭 (Esc)" aria-label="关闭查找栏" onClick={p.onClose}><X size={16} /></button>
      </div>
      {p.canReplace && p.showReplace && (
        <div className="note-find-row note-replace-row">
          <input type="text" className="note-find-input" aria-label="替换为" placeholder="替换为…"
            value={p.replacement} onChange={(e) => p.onReplacementChange(e.target.value)} {...imeProps} onKeyDown={(e) => onKeyDown(e, 'replace')} />
          <button type="button" className="note-find-action-btn" disabled={p.total === 0 || p.currentIndex < 0} onClick={p.onReplaceCurrent}>替换</button>
          <button type="button" className="note-find-action-btn" disabled={p.total === 0} onClick={p.onReplaceAll}>全部替换</button>
        </div>
      )}
    </div>
  );
}
