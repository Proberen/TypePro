import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { EditorHeading } from './editor/markdown';

type Node = EditorHeading & { children: Node[] };

function hierarchy(headings: EditorHeading[]): Node[] {
  const roots: Node[] = [];
  const stack: Node[] = [];
  for (const h of headings) {
    if (!h.text) continue;
    const node: Node = { ...h, children: [] };
    while (stack.length && stack[stack.length - 1]!.level >= h.level) stack.pop();
    (stack[stack.length - 1]?.children || roots).push(node);
    stack.push(node);
  }
  return roots;
}

export default memo(function Outline({
  headings, activeId, onJump, onClose,
}: {
  headings: EditorHeading[]; activeId?: string; onJump: (id: string) => void; onClose: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState('');
  const navRef = useRef<HTMLElement>(null);
  const currentId = activeId || selected;
  const tree = useMemo(() => hierarchy(headings), [headings]);

  useEffect(() => {
    if (activeId) navRef.current?.querySelector<HTMLElement>('.outline-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  const branch = (nodes: Node[]) => (
    <ul>
      {nodes.map((n) => (
        <li key={n.id}>
          <div className={`outline-item ${currentId === n.id ? 'active' : ''}`}>
            <button
              className="outline-disclosure"
              aria-label={`${collapsed.has(n.id) ? '展开' : '收起'} ${n.text}`}
              aria-expanded={n.children.length ? !collapsed.has(n.id) : undefined}
              disabled={!n.children.length}
              onClick={() => setCollapsed((old) => { const next = new Set(old); next.has(n.id) ? next.delete(n.id) : next.add(n.id); return next; })}
            >
              {n.children.length ? (collapsed.has(n.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />) : <span />}
            </button>
            <button className="outline-title" title={n.text} aria-current={currentId === n.id ? 'location' : undefined} onClick={() => { setSelected(n.id); onJump(n.id); }}>
              {n.text}
            </button>
          </div>
          {n.children.length > 0 && !collapsed.has(n.id) ? branch(n.children) : null}
        </li>
      ))}
    </ul>
  );

  return (
    <aside className="document-outline" id="document-outline" aria-label="文档大纲">
      <header>
        <span>大纲</span>
        <button className="icon-button" onClick={onClose} aria-label="收起大纲"><X size={15} /></button>
      </header>
      <nav ref={navRef} aria-label="标题层级">
        {tree.length ? branch(tree) : <p>添加标题后，大纲会显示在这里。</p>}
      </nav>
    </aside>
  );
});
