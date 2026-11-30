export type TableAction =
  | 'row-above'
  | 'row-below'
  | 'col-left'
  | 'col-right'
  | 'align-left'
  | 'align-center'
  | 'align-right'
  | 'delete-row'
  | 'delete-col'
  | 'delete-table';

export interface TableControlOptions {
  host: HTMLElement;
  field: HTMLElement;
  isEnabled: () => boolean;
  /** 在 MarkdownEditor 的 runIRTransaction 中包一层执行 mutate，返回聚焦目标元素 */
  onMutate: (mutate: (field: HTMLElement) => HTMLElement | null) => void;
}

function createEmptyCell(doc: Document, tag: 'th' | 'td', align?: string | null): HTMLTableCellElement {
  const cell = doc.createElement(tag);
  cell.append(doc.createElement('br'));
  if (align === 'left' || align === 'center' || align === 'right') {
    cell.setAttribute('align', align);
    cell.style.textAlign = align;
  }
  return cell;
}

function getColumnCount(table: HTMLTableElement): number {
  const firstRow = table.rows[0];
  return firstRow ? firstRow.cells.length : 0;
}

function getColumnAlign(table: HTMLTableElement, colIndex: number): string | null {
  const headerCell = table.tHead?.rows[0]?.cells[colIndex] ?? table.rows[0]?.cells[colIndex];
  if (!headerCell) return null;
  const align = headerCell.getAttribute('align') || headerCell.style.textAlign;
  return align === 'left' || align === 'center' || align === 'right' ? align : null;
}

function replaceTableWithParagraph(doc: Document, table: HTMLTableElement): HTMLElement {
  const p = doc.createElement('p');
  p.setAttribute('data-block', '0');
  p.append(doc.createElement('br'));
  table.replaceWith(p);
  return p;
}

export function applyTableAction(
  field: HTMLElement,
  cell: HTMLTableCellElement,
  action: TableAction,
): HTMLElement | null {
  const doc = field.ownerDocument;
  const table = cell.closest('table');
  const row = cell.closest('tr');
  if (!table || !row || !field.contains(table) || table.closest('[data-render]')) {
    return null;
  }

  const colIndex = cell.cellIndex;
  const colCount = getColumnCount(table);

  if (action === 'delete-table') {
    return replaceTableWithParagraph(doc, table);
  }

  if (action === 'row-above' || action === 'row-below') {
    const newRow = doc.createElement('tr');
    for (let i = 0; i < colCount; i += 1) {
      newRow.append(createEmptyCell(doc, 'td', getColumnAlign(table, i)));
    }
    const inThead = row.parentElement?.tagName === 'THEAD';
    if (inThead) {
      let tbody = table.tBodies[0];
      if (!tbody) {
        tbody = doc.createElement('tbody');
        table.append(tbody);
      }
      tbody.insertBefore(newRow, tbody.firstChild);
    } else {
      const parent = row.parentElement || table;
      const ref = action === 'row-above' ? row : row.nextSibling;
      parent.insertBefore(newRow, ref);
    }
    return (newRow.cells[colIndex] as HTMLElement) || (newRow.cells[0] as HTMLElement) || null;
  }

  if (action === 'col-left' || action === 'col-right') {
    const insertIndex = action === 'col-left' ? colIndex : colIndex + 1;
    let focusTarget: HTMLElement | null = null;
    for (const r of Array.from(table.rows)) {
      const tag = r.parentElement?.tagName === 'THEAD' ? 'th' : 'td';
      const newCell = createEmptyCell(doc, tag);
      const ref = r.cells[insertIndex] || null;
      r.insertBefore(newCell, ref);
      if (r === row) {
        focusTarget = newCell;
      }
    }
    return focusTarget;
  }

  if (action === 'align-left' || action === 'align-center' || action === 'align-right') {
    const align = action.slice(6) as 'left' | 'center' | 'right';
    for (const r of Array.from(table.rows)) {
      const target = r.cells[colIndex];
      if (target) {
        target.setAttribute('align', align);
        target.style.textAlign = align;
      }
    }
    return cell;
  }

  if (action === 'delete-row') {
    const inThead = row.parentElement?.tagName === 'THEAD';
    const tbody = table.tBodies[0];
    if (inThead || !tbody || tbody.rows.length <= 1) {
      return replaceTableWithParagraph(doc, table);
    }
    const nextRow = (row.nextElementSibling as HTMLTableRowElement | null)
      || (row.previousElementSibling as HTMLTableRowElement | null);
    row.remove();
    if (!nextRow) return null;
    return (nextRow.cells[Math.min(colIndex, nextRow.cells.length - 1)] as HTMLElement) || null;
  }

  if (action === 'delete-col') {
    if (colCount <= 1) {
      return replaceTableWithParagraph(doc, table);
    }
    for (const r of Array.from(table.rows)) {
      r.cells[colIndex]?.remove();
    }
    const nextIndex = Math.min(colIndex, row.cells.length - 1);
    return (row.cells[nextIndex] as HTMLElement) || null;
  }

  return null;
}

interface ButtonSpec {
  action: TableAction;
  label: string;
  text: string;
}

const BUTTON_GROUPS: ButtonSpec[][] = [
  [
    { action: 'row-above', label: '上方插行', text: '↑行' },
    { action: 'row-below', label: '下方插行', text: '↓行' },
  ],
  [
    { action: 'col-left', label: '左插列', text: '←列' },
    { action: 'col-right', label: '右插列', text: '→列' },
  ],
  [
    { action: 'align-left', label: '左对齐', text: '左' },
    { action: 'align-center', label: '居中对齐', text: '中' },
    { action: 'align-right', label: '右对齐', text: '右' },
  ],
  [
    { action: 'delete-row', label: '删除行', text: '删行' },
    { action: 'delete-col', label: '删除列', text: '删列' },
  ],
];

export function installTableControls({ host, field, isEnabled, onMutate }: TableControlOptions) {
  const doc = field.ownerDocument;
  const view = doc.defaultView!;
  const bar = doc.createElement('div');
  bar.className = 'note-table-controls';
  bar.dataset.typeproTableControls = '';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '表格操作');
  bar.hidden = true;

  let activeCell: HTMLTableCellElement | null = null;
  let destroyed = false;
  let frame = 0;

  const buttons = new Map<TableAction, HTMLButtonElement>();

  BUTTON_GROUPS.forEach((group, groupIndex) => {
    if (groupIndex > 0) {
      const sep = doc.createElement('span');
      sep.className = 'note-table-controls-sep';
      sep.setAttribute('aria-hidden', 'true');
      bar.append(sep);
    }
    for (const spec of group) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.textContent = spec.text;
      btn.title = spec.label;
      btn.setAttribute('aria-label', spec.label);
      btn.addEventListener('mousedown', event => {
        event.preventDefault();
      });
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const targetCell = activeCell;
        if (!targetCell || !field.contains(targetCell)) return;
        onMutate(currentField => {
          if (!currentField.contains(targetCell)) return null;
          return applyTableAction(currentField, targetCell, spec.action);
        });
        scheduleRefresh();
      });
      buttons.set(spec.action, btn);
      bar.append(btn);
    }
  });

  host.append(bar);

  function findActiveCell(): HTMLTableCellElement | null {
    if (destroyed || !isEnabled() || !field.isConnected) return null;
    const selection = doc.getSelection();
    if (!selection || !selection.anchorNode) return null;
    const anchorEl = selection.anchorNode.nodeType === 1
      ? (selection.anchorNode as Element)
      : selection.anchorNode.parentElement;
    if (!anchorEl || !field.contains(anchorEl) || anchorEl.closest('[data-render]')) return null;
    const cell = anchorEl.closest('td, th') as HTMLTableCellElement | null;
    if (!cell || !field.contains(cell) || cell.closest('[data-render]')) return null;
    return cell;
  }

  function updateAlignState(cell: HTMLTableCellElement) {
    const table = cell.closest('table');
    const align = table ? getColumnAlign(table, cell.cellIndex) : null;
    for (const key of ['left', 'center', 'right'] as const) {
      const btn = buttons.get(`align-${key}` as TableAction);
      btn?.classList.toggle('is-active', align === key);
      btn?.setAttribute('aria-pressed', String(align === key));
    }
  }

  function refresh() {
    frame = 0;
    const cell = findActiveCell();
    activeCell = cell;
    if (!cell) {
      bar.hidden = true;
      return;
    }
    const table = cell.closest('table');
    if (!table) {
      bar.hidden = true;
      return;
    }

    const tableRect = table.getBoundingClientRect();
    const portRect = (field.parentElement || host).getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const bounds = {
      top: Math.max(portRect.top, hostRect.top, 0),
      bottom: Math.min(portRect.bottom, hostRect.bottom, view.innerHeight),
      left: Math.max(portRect.left, hostRect.left, 0),
      right: Math.min(portRect.right, hostRect.right, view.innerWidth),
    };
    if (tableRect.bottom <= bounds.top + 4 || tableRect.top >= bounds.bottom - 4) {
      bar.hidden = true;
      return;
    }

    updateAlignState(cell);
    bar.hidden = false;

    const barRect = bar.getBoundingClientRect();
    const barHeight = barRect.height || 32;
    const barWidth = barRect.width || 280;

    const placeBelow = tableRect.top - bounds.top < barHeight + 10;
    const rawTop = placeBelow ? tableRect.bottom + 6 : tableRect.top - barHeight - 6;
    const top = Math.max(bounds.top + 4, Math.min(bounds.bottom - barHeight - 4, rawTop));

    const left = Math.max(
      bounds.left + 8,
      Math.min(bounds.right - barWidth - 8, tableRect.left),
    );

    bar.style.top = `${Math.round(top)}px`;
    bar.style.left = `${Math.round(left)}px`;
  }

  function scheduleRefresh() {
    if (!frame && !destroyed) {
      frame = view.requestAnimationFrame(refresh);
    }
  }

  doc.addEventListener('selectionchange', scheduleRefresh);
  doc.addEventListener('scroll', scheduleRefresh, true);
  view.addEventListener('resize', scheduleRefresh);

  return {
    refresh,
    destroy() {
      destroyed = true;
      if (frame) view.cancelAnimationFrame(frame);
      doc.removeEventListener('selectionchange', scheduleRefresh);
      doc.removeEventListener('scroll', scheduleRefresh, true);
      view.removeEventListener('resize', scheduleRefresh);
      bar.remove();
    },
  };
}
