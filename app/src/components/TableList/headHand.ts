/**
 * IS THE HAND ON THE TABLE'S HEAD? While it is, no column leaves that stood there («The size decides», R5 of
 * `docs/planning/design/size-decides.md`): a filter is being emptied, or an order ended, right there.
 *
 * It is read from what is true at the moment it is asked, never counted from pairs of events: a panel that closes under the pointer
 * sends no `leave`, and a field that is taken away while it has the focus sends no `blur`. The listeners only say when to ask again.
 */

/** Where the pointer is. A finger has no place: it only taps. */
let over: EventTarget | null = null;
/** A press that has not become its click yet: nothing may move away under it, or the click is lost. */
let down = false;
let wait: ReturnType<typeof setTimeout> | undefined;
const askers = new Set<() => void>();
const ask = () => askers.forEach((again) => again());
const panels = typeof MutationObserver === 'undefined' ? null : new MutationObserver(ask);

/** After a release the click comes at once; a finger's takes a moment, and some releases have none. */
const CLICK_COMES = 60;
const letGo = (after: number) => {
  clearTimeout(wait);
  wait = setTimeout(() => {
    down = false;
    ask();
  }, after);
};
const heard: { [K in 'pointerover' | 'pointerout' | 'pointerdown' | 'pointerup' | 'pointercancel' | 'click' | 'keyup' | 'focusin' | 'focusout']: (event: DocumentEventMap[K]) => void } = {
  pointerover: (event) => {
    over = event.pointerType === 'touch' ? null : event.target;
    // A release that nobody told (outside the window): no button is down any more.
    if (down && event.pointerType === 'mouse' && event.buttons === 0) letGo(0);
    ask();
  },
  // Out of the window.
  pointerout: (event) => {
    if (event.relatedTarget !== null) return;
    over = null;
    ask();
  },
  pointerdown: () => {
    clearTimeout(wait);
    down = true;
  },
  pointerup: () => letGo(CLICK_COMES),
  pointercancel: () => letGo(0),
  // What had the focus may be gone by it, and that sends nothing (a calendar that closed).
  click: () => (down ? letGo(0) : void setTimeout(ask, 0)),
  keyup: () => void setTimeout(ask, 0),
  // The cell hears of it after this (`focusInCell`), so it is asked once both have.
  focusin: () => void setTimeout(ask, 0),
  // Nothing may get the focus next: asked once it is known who has it.
  focusout: () => void setTimeout(ask, 0),
};

export function handOn(table: HTMLTableElement | null): boolean {
  if (down) return true;
  const head = table?.tHead ?? null;
  if (head === null) return false;
  // An open panel of the head is the hand, wherever pointer and focus are.
  if (head.querySelector('[aria-haspopup][aria-expanded="true"]') !== null) return true;
  if (over instanceof Node && head.contains(over)) return true;
  const focused = document.activeElement;
  return focused !== null && head.contains(focused) && focused.matches(':focus-visible');
}

/** Where somebody types: the columns whose cell it is, and whether it is where a column without room stands (the opened part, below the name). */
export interface Typing {
  columns: ReadonlySet<string>;
  apart: boolean;
}
/** Which cells of lists have the focus, and on what: one, or one within another (a list in a dialog that a cell opened). */
let inCell: { cells: readonly Element[]; on: EventTarget } | null = null;
/**
 * At every cell of a list whose columns may leave, as `onFocusCapture`. React sends an event along its own tree, so a calendar or a list of
 * choices that a cell opened elsewhere on the page counts as that cell, whatever it is made of.
 */
export const focusInCell = (event: { currentTarget: Element; target: EventTarget }): void => {
  inCell = { cells: [...(inCell?.on === event.target ? inCell.cells.filter((cell) => cell !== event.currentTarget) : []), event.currentTarget], on: event.target };
};
/** Without the focus and still not to be drawn anew: a picker that is open, a text that was refused, one that waits for its answer. */
const PENDING = '[aria-haspopup][aria-expanded=true], [role=combobox][aria-expanded=true], [aria-invalid=true], [aria-busy=true]';

/**
 * Where somebody types in this table now. What is typed there is lost when its field is drawn elsewhere, so its column does not move.
 * While a button is down, what was typed in at the press counts too (`was`): the field was left by it, and the click has not come yet.
 */
export function typingIn(table: HTMLTableElement | null, was?: Typing): Typing | undefined {
  if (table === null) return undefined;
  const columns = new Set(down ? was?.columns : []);
  let apart = down && was?.apart === true;
  for (const field of [...(inCell !== null && inCell.on === document.activeElement ? inCell.cells.filter((cell) => table.contains(cell)) : []), ...table.querySelectorAll(PENDING)]) {
    const place = field.closest<HTMLElement>('.data-table-below, .data-table-rest, tbody [data-col]');
    // A table inside the opened row has its own columns.
    if (place === null || place.closest('table') !== table) continue;
    if (place.dataset.col === undefined) apart = true;
    else columns.add(place.dataset.col);
  }
  return apart || columns.size > 0 ? { columns, apart } : undefined;
}

/** Calls `again` whenever the answer may have changed. */
export function onHand(again: () => void): () => void {
  if (askers.size === 0) {
    for (const [name, hear] of Object.entries(heard)) document.addEventListener(name, hear as EventListener, true);
    // A panel or a picker opens or closes, a refused text is right again, an answer came.
    panels?.observe(document, { subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-invalid', 'aria-busy'] });
  }
  askers.add(again);
  return () => {
    askers.delete(again);
    if (askers.size > 0) return;
    for (const [name, hear] of Object.entries(heard)) document.removeEventListener(name, hear as EventListener, true);
    panels?.disconnect();
    clearTimeout(wait);
    over = null;
    // `inCell` stays: a list that listens again may find the focus where it was.
    down = false;
  };
}
