/**
 * Makes room below a trigger before its list opens: a dropdown opens below its trigger (brand/DESIGN.md, "Dropdowns"),
 * so near the bottom edge the page moves up by what the list is short of. Every scroller around the trigger is asked,
 * from the inside out, and none moves the trigger out of its own top edge. A trigger that does not travel with a
 * scroller (the foot of the rail) leaves that scroller where it was.
 *
 * A page that is at its end has nothing left to scroll: it is lent the space it lacks for a USEFUL list, and only that.
 * The answer takes the loan back, so the page is as it was once the list closes.
 */

/** The air kept above the trigger, so a page's sticky head never lies over it. */
const HEAD_ROOM = 64;

const SCROLLS = /^(auto|scroll|overlay)$/;

/** `short`: px missing for the whole list; `useful`: px missing for the least that is still a list (0 or less: none). */
export function scrollForRoom(trigger: HTMLElement, short: number, useful = 0): () => void {
  const page = document.scrollingElement ?? document.documentElement;
  const around: HTMLElement[] = [];
  for (let node = trigger.parentElement; node !== null; node = node.parentElement) {
    if (node === page || SCROLLS.test(getComputedStyle(node).overflowY)) around.push(node);
  }
  let moved = 0;
  /** Moves one scroller by at most `want`; true when the trigger came along. */
  const move = (node: HTMLElement, want: number): boolean => {
    const top = trigger.getBoundingClientRect().top;
    const edge = node === page ? 0 : Math.max(0, node.getBoundingClientRect().top);
    const by = Math.min(Math.ceil(want), node.scrollHeight - node.clientHeight - node.scrollTop, Math.floor(top - edge - HEAD_ROOM));
    if (by <= 0) return false;
    const before = node.scrollTop;
    node.scrollTop = before + by;
    const came = top - trigger.getBoundingClientRect().top;
    if (came <= 0) node.scrollTop = before;
    else moved += came;
    return came > 0;
  };
  for (const node of around) if (moved < short) move(node, short - moved);
  for (const node of around) {
    const lack = Math.ceil(useful - moved);
    if (lack <= 0) break;
    const own = node.style.paddingBottom;
    node.style.paddingBottom = `${(parseFloat(getComputedStyle(node).paddingBottom) || 0) + lack}px`;
    if (move(node, lack)) return () => void (node.style.paddingBottom = own);
    node.style.paddingBottom = own;
  }
  return () => undefined;
}
