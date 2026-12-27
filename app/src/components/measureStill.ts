/**
 * MEASURING A TABLE WITHOUT MOVING THE PAGE. While the columns are measured (`data-measure`) the lines that span the table are
 * hidden: the open row, the group heads, the empty space that stands for the rows of a long list. The page would be shorter
 * for that moment, the browser would pull the scroll position up to the new end, and the person would lose their place
 * (critic 23.12.2026: row 209 of 413 became row 83). So the frame keeps its height while it is read, and the scroll position
 * is what it was.
 */

/** The element that scrolls the table up and down; null: the page itself. */
export function scrollerOf(el: Element): Element | null {
  for (let at = el.parentElement; at !== null; at = at.parentElement) {
    const y = getComputedStyle(at).overflowY;
    if ((y === 'auto' || y === 'scroll') && !at.classList.contains('data-table-frame')) return at;
  }
  return null;
}

/** `settle` runs before the frame gives up its height: what puts the widths back that `read` took away. */
export function measureStill<T>(table: HTMLTableElement, read: () => T, settle?: () => void): T {
  const box = table.parentElement;
  const scroller = scrollerOf(table) ?? document.scrollingElement ?? null;
  const top = scroller?.scrollTop ?? 0;
  const height = box?.style.minHeight ?? '';
  if (box !== null) box.style.minHeight = `${box.getBoundingClientRect().height}px`;
  table.setAttribute('data-measure', '');
  try {
    const out = read();
    table.removeAttribute('data-measure');
    settle?.();
    return out;
  } finally {
    table.removeAttribute('data-measure');
    if (box !== null) box.style.minHeight = height;
    if (scroller !== null && scroller.scrollTop !== top) scroller.scrollTop = top;
  }
}
