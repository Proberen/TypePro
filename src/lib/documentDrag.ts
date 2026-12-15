/** Track the insertion gap without re-rendering the entire directory on pointer moves. */
export function bindDocumentDrag(tree: HTMLElement, reorder: (source: string, target: string, after: boolean) => void) {
  // Keep hit testing in sync with the visible rows if a sync changes the list mid-drag.
  const labels = tree.getElementsByClassName('tree-label');
  let cancel: (() => void) | undefined;
  let suppressClick = false;

  function start(down: PointerEvent) {
    if (!down.isPrimary || down.button !== 0 || cancel) return;
    suppressClick = false;
    const hit = down.target as Element;
    const label = hit.closest<HTMLButtonElement>('.tree-label');
    if (!label || (down.pointerType === 'touch' && !hit.closest('.doc-handle'))) return;
    const source = label.parentElement!;
    const pointer = down.pointerId;
    label.setPointerCapture(pointer);
    const endEvents = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
    let target: HTMLElement | undefined;
    let frame = 0;

    function mark(next?: HTMLElement, after = false) {
      if (target && target !== next) delete target.dataset.drop;
      target = next;
      const side = after ? 'after' : 'before';
      if (target && target.dataset.drop !== side) target.dataset.drop = side;
    }

    function update(event: PointerEvent) {
      cancelAnimationFrame(frame);
      const { clientX: x, clientY: y } = event;
      const rect = tree.getBoundingClientRect();
      if (source.parentElement !== tree || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return mark();

      // The first midpoint below the pointer identifies the gap, including between rows.
      let lo = 0, hi = labels.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const row = labels[mid].getBoundingClientRect();
        if (y < row.top + row.height / 2) hi = mid;
        else lo = mid + 1;
      }
      const next = labels[lo], previous = labels[lo - 1];
      if (next === label || previous === label) mark();
      else mark((next ?? previous).parentElement!, !next);

      const edge = Math.min(32, rect.height / 4);
      const step = y < rect.top + edge ? -8 : y > rect.bottom - edge ? 8 : 0;
      if (step) frame = requestAnimationFrame(() => {
        const previousTop = tree.scrollTop;
        tree.scrollTop += step;
        if (tree.scrollTop !== previousTop) update(event);
      });
    }

    function move(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      if (!suppressClick) {
        if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 5) return;
        source.dataset.dragging = '';
        suppressClick = true;
      }
      update(event);
    }

    const finish = () => {
      window.removeEventListener('pointermove', move);
      for (const type of endEvents) window.removeEventListener(type, end);
      window.removeEventListener('blur', finish);
      window.removeEventListener('keydown', key, true);
      cancelAnimationFrame(frame);
      delete source.dataset.dragging;
      if (target) delete target.dataset.drop;
      if (label.hasPointerCapture(pointer)) label.releasePointerCapture(pointer);
      cancel = undefined;
    };
    function end(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      const drop = event.type === 'pointerup' && suppressClick;
      if (drop) update(event);
      const after = target?.dataset.drop === 'after';
      finish();
      if (drop && target) reorder(source.dataset.docId!, target.dataset.docId!, after);
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') finish();
    }
    cancel = finish;
    window.addEventListener('pointermove', move);
    for (const type of endEvents) window.addEventListener(type, end);
    window.addEventListener('blur', finish);
    window.addEventListener('keydown', key, true);
  }

  function click(event: MouseEvent) {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  tree.addEventListener('pointerdown', start);
  tree.addEventListener('click', click, true);
  return () => {
    cancel?.();
    tree.removeEventListener('pointerdown', start);
    tree.removeEventListener('click', click, true);
  };
}
