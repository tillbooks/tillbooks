/**
 * What a table column's content measures, for the resize handle of the shared `DataTable`.
 *
 *  - `columnContentMin`: the narrowest the column may be dragged to so nothing overlaps: its head (the name, the sort
 *    arrow, the funnel; an active filter's text does not count, it shortens with an ellipsis), a fill column's own
 *    minimum (its `fill` length, 16ch by default, measured in the font of its cells), and for a money column every
 *    figure (K-18: a figure is never cut). Never the cell's computed `min-width`: on a sized column that is the
 *    person's own width, and it would hold the column from ever being narrowed again.
 *  - `columnFitWidth`: the width a double-click fits the column to: the widest of its head and its cells.
 *
 * Read from the rendered DOM at the moment of the drag, the key or the double-click, never on every render. A text
 * node is measured with a Range (its own run, not the cell's box); an element child that clips its content adds what
 * it hides (`scrollWidth - clientWidth`). jsdom lays nothing out and measures 0: the store's floor applies there.
 */

/** Children that are not the column's content: the handle itself and an active head filter's text. */
const NOT_CONTENT = '.data-table-resize, .hf-active';

function px(value: string | null | undefined): number {
  const n = Number.parseFloat(value ?? '');
  return Number.isFinite(n) ? n : 0;
}

function sidesOf(el: Element): number {
  const style = getComputedStyle(el);
  return px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth);
}

function textWidth(node: Node): number {
  if (typeof document.createRange !== 'function') return 0;
  const range = document.createRange();
  range.selectNodeContents(node);
  const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  return rect?.width ?? 0;
}

/** The width an element's content asks for on one line, its padding included. */
export function intrinsicWidth(el: Element): number {
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') return 0;
  const inline = style.display.startsWith('inline') && style.display !== 'inline-flex' && style.display !== 'inline-grid';
  if (inline || el.childNodes.length === 0) {
    const own = el.getBoundingClientRect().width;
    return own + Math.max(0, (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth);
  }
  // A flex row lays its children side by side (plus the gap); any other box is as wide as its widest line.
  const row = (style.display === 'flex' || style.display === 'inline-flex') && !style.flexDirection.startsWith('column');
  const widths: number[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? '').trim() !== '') widths.push(textWidth(child));
    } else if (child.nodeType === Node.ELEMENT_NODE && !(child as Element).matches(NOT_CONTENT)) {
      const w = intrinsicWidth(child as Element);
      if (w > 0) widths.push(w);
    }
  }
  const gap = px(style.columnGap);
  const content = row ? widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1) : Math.max(0, ...widths);
  return content + sidesOf(el);
}

/** The cells of one column: every row whose cells line up with the head row's (group and detail rows do not). */
function bodyCells(th: HTMLTableCellElement): HTMLTableCellElement[] {
  const table = th.closest('table');
  const headRow = th.parentElement as HTMLTableRowElement | null;
  if (table === null || headRow === null) return [];
  const count = headRow.cells.length;
  const out: HTMLTableCellElement[] = [];
  for (const section of Array.from(table.tBodies)) {
    for (const row of Array.from(section.rows)) {
      if (row.cells.length !== count) continue;
      const cell = row.cells[th.cellIndex];
      if (cell !== undefined) out.push(cell);
    }
  }
  // The words of a total may run over several columns; the sum after them still stands in its own.
  for (const row of Array.from(table.tFoot?.rows ?? [])) {
    let at = 0;
    for (const cell of Array.from(row.cells)) {
      if (at === th.cellIndex && cell.colSpan === 1) out.push(cell);
      at += cell.colSpan;
    }
  }
  return out;
}

/** A CSS length (`16ch`, `12rem`) in px, as laid out inside `host` (its font sets `ch` and `em`), padding added. */
function lengthIn(host: HTMLElement, length: string): number {
  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = `position:absolute;visibility:hidden;display:block;inline-size:${length};block-size:0;padding:0;border:0`;
  host.appendChild(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width > 0 ? width + sidesOf(host) : 0;
}

/**
 * Reads with all the air a table can have (`--data-table-air`): a width set where the row is short of room holds where it
 * is not.
 */
function withAir<T>(th: HTMLTableCellElement, read: () => T): T {
  const table = th.closest('table');
  const air = table?.style.getPropertyValue('--data-table-air') ?? '';
  if (table === null || air === '') return read();
  table.style.setProperty('--data-table-air', '1');
  try {
    return read();
  } finally {
    table.style.setProperty('--data-table-air', air);
  }
}

/**
 * The narrowest the column may be dragged to. `numeric`: a money column keeps every figure whole. `fillMin`: a fill
 * column's own minimum, a CSS length.
 */
export function columnContentMin(th: HTMLTableCellElement, numeric: boolean, fillMin?: string): number {
  const cells = bodyCells(th);
  return withAir(th, () => {
    let min = intrinsicWidth(th);
    if (fillMin !== undefined) min = Math.max(min, lengthIn(cells[0] ?? th, fillMin));
    if (numeric) for (const cell of cells) min = Math.max(min, intrinsicWidth(cell));
    return Math.ceil(min);
  });
}

/** The width that shows the column's head and every one of its cells whole. */
export function columnFitWidth(th: HTMLTableCellElement): number {
  // A name that wraps is read on one line.
  const table = th.closest('table');
  table?.setAttribute('data-fitting', '');
  const width = withAir(th, () => bodyCells(th).reduce((most, cell) => Math.max(most, intrinsicWidth(cell)), intrinsicWidth(th)));
  table?.removeAttribute('data-fitting');
  return Math.ceil(width);
}
