/**
 * D215 point 9 (owner pick A, `overview.item_height = row_filled`): the cards of one grid row are equally tall,
 * and a card that is shorter than its row fills the room with MORE OF ITS OWN CONTENT, never an empty stretch:
 * a key figure its detail and its twelve-month line, the bank card its balance line, a list more rows.
 *
 * HOW IT NEVER MAKES A ROW TALLER. The fill region is a flex child with no basis and size containment
 * (`.uebersicht-fill`): it adds nothing to the card's own height, so the tallest card's real content decides the
 * row, and the region only takes the room that is left. What it holds are whole units (a line of detail, a
 * chart, a list row); after every resize the units that do not fit completely are taken out (`data-fill-out`),
 * so a row is never cut through its middle. Without a ResizeObserver (a test runner, an old engine) every unit
 * stays and the region clips.
 *
 * An opened unit (a list row opened into its editor) lifts the containment (`open`): the card then grows with it,
 * as it would anywhere else.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** Take out every direct child that does not fit inside `el` completely; put back the ones that do. */
export function fitUnits(el: HTMLElement): void {
  const kids = [...el.children] as HTMLElement[];
  for (const kid of kids) kid.removeAttribute('data-fill-out');
  const box = el.getBoundingClientRect();
  // Measure every unit first, then hide: hiding one never moves the others (the region is anchored at one edge).
  const out = kids.filter((kid) => {
    const r = kid.getBoundingClientRect();
    return r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5;
  });
  for (const kid of out) kid.setAttribute('data-fill-out', '');
}

/** Keep the units of `ref` fitted to its box while it is resized. */
export function useFitUnits(ref: { current: HTMLElement | null }, key: unknown): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    fitUnits(el);
    const observer = new ResizeObserver(() => fitUnits(el));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, key]);
}

/**
 * The fill region of a card. `align` is where its units gather: at the card's foot (`end`, a key figure's line,
 * the bank's balance) or straight under the content (`start`, a list's further rows).
 */
export function Fill({
  children,
  as: Tag = 'span',
  align = 'end',
  open = false,
  className,
  label,
  data,
}: {
  children: ReactNode;
  as?: 'span' | 'div' | 'ul';
  align?: 'start' | 'end';
  open?: boolean;
  className?: string;
  /** The accessible name of a list region. */
  label?: string;
  /** Data attributes the host's own rules read (a list's `data-row-actions`). */
  data?: Readonly<Record<`data-${string}`, string>>;
}) {
  const ref = useRef<HTMLElement | null>(null);
  useFitUnits(ref, children);
  const classes = ['uebersicht-fill', `uebersicht-fill--${align}`, open ? 'is-open' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <Tag ref={ref as never} className={classes} data-fill="" aria-label={label} {...data}>
      {children}
    </Tag>
  );
}
