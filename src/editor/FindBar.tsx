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

export default function FindBar({
  open,
  showReplace,
  canReplace,
  query,
  replacement,
  caseSensitive,
  currentIndex,
  total,
  onQueryChange,
  onReplacementChange,
  onToggleCase,
  onToggleReplace,
  onStep,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: FindBarProps) {
  const queryInputRef = useRef<HTMLInputElement>(null);
  const imeGuard = useRef(createIMEGuard());

  useEffect(() => {
    if (!open) return;
    const input = queryInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [open]);

  if (!open) return null;

  function handleKeyDown(event: KeyboardEvent<HTMLElement>, source: 'query' | 'replace' | 'container') {
    if (imeGuard.current.handleKeyDown(event.nativeEvent) !== 'allow') return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key === 'Enter') {
      if (source === 'query') {
        event.preventDefault();
        event.stopPropagation();
        onStep(event.shiftKey ? -1 : 1);
      } else if (source === 'replace' && canReplace) {
        event.preventDefault();
        event.stopPropagation();
        onReplaceCurrent();
      }
    }
  }

  const counterText = !query
    ? '0 / 0'
    : total === 0
      ? '无结果'
      : `${currentIndex >= 0 ? currentIndex + 1 : 0} / ${total}`;

  return (
    <div
      className="note-find-bar"
      role="search"
      aria-label="页内查找与替换"
      onKeyDown={event => handleKeyDown(event, 'container')}
    >
      <div className="note-find-row">
        {canReplace ? (
          <button
            type="button"
            className={`note-find-icon-btn ${showReplace ? 'is-active' : ''}`}
            title={showReplace ? '收起替换' : '展开替换'}
            aria-label={showReplace ? '收起替换' : '展开替换'}
            aria-expanded={showReplace}
            onClick={onToggleReplace}
          >
            <Replace size={15} />
          </button>
        ) : null}

        <input
          ref={queryInputRef}
          type="text"
          className="note-find-input"
          aria-label="查找内容"
          placeholder="查找…"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          onCompositionStart={() => imeGuard.current.onCompositionStart()}
          onCompositionEnd={event => imeGuard.current.onCompositionEnd(event.timeStamp)}
          onKeyUp={event => imeGuard.current.onKeyUp(event.nativeEvent)}
          onBlur={() => imeGuard.current.onBlur()}
          onKeyDown={event => handleKeyDown(event, 'query')}
        />

        <span className="note-find-count" aria-live="polite">
          {counterText}
        </span>

        <button
          type="button"
          className={`note-find-case-btn ${caseSensitive ? 'is-active' : ''}`}
          title="区分大小写"
          aria-label="区分大小写"
          aria-pressed={caseSensitive}
          onClick={onToggleCase}
        >
          Aa
        </button>

        <button
          type="button"
          className="note-find-icon-btn"
          title="上一个 (Shift+Enter)"
          aria-label="上一个匹配"
          disabled={total === 0}
          onClick={() => onStep(-1)}
        >
          <ChevronUp size={16} />
        </button>

        <button
          type="button"
          className="note-find-icon-btn"
          title="下一个 (Enter)"
          aria-label="下一个匹配"
          disabled={total === 0}
          onClick={() => onStep(1)}
        >
          <ChevronDown size={16} />
        </button>

        <button
          type="button"
          className="note-find-icon-btn"
          title="关闭 (Esc)"
          aria-label="关闭查找栏"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>

      {canReplace && showReplace ? (
        <div className="note-find-row note-replace-row">
          <input
            type="text"
            className="note-find-input"
            aria-label="替换为"
            placeholder="替换为…"
            value={replacement}
            onChange={event => onReplacementChange(event.target.value)}
            onCompositionStart={() => imeGuard.current.onCompositionStart()}
            onCompositionEnd={event => imeGuard.current.onCompositionEnd(event.timeStamp)}
            onKeyUp={event => imeGuard.current.onKeyUp(event.nativeEvent)}
            onBlur={() => imeGuard.current.onBlur()}
            onKeyDown={event => handleKeyDown(event, 'replace')}
          />
          <button
            type="button"
            className="note-find-action-btn"
            disabled={total === 0 || currentIndex < 0}
            onClick={onReplaceCurrent}
          >
            替换
          </button>
          <button
            type="button"
            className="note-find-action-btn"
            disabled={total === 0}
            onClick={onReplaceAll}
          >
            全部替换
          </button>
        </div>
      ) : null}
    </div>
  );
}
