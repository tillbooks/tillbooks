/**
 * The resize handle on the edge of a `DataTable` column head (the owner's ask of 21.12.2026). The edge follows the pointer:
 * it is the right edge, or the left one for a column to the right of the one that takes the spare width. A pointer drag
 * sets the column's width, a double-click fits it to its content, and the keyboard does the same: with the handle
 * focused, ArrowLeft and ArrowRight step it (Shift: a larger step), Enter or Escape ends the adjustment and saves it at
 * once. Escape during a pointer drag puts the column back where the drag began. The column is never narrower than its
 * content-min (`columnContentMin`), so its head and a figure never overlap.
 *
 * It is the WAI-ARIA window splitter: a focusable `separator`, vertical, with its value in px, named by the column it
 * sizes, so a screen reader hears "Spaltenbreite: Betrag, 120". The handle is a quiet strip inside the head cell's
 * padding that shows a hairline on hover and the focus colour on focus; it takes no room of its own.
 *
 * A pointer-tracking drag is not motion (DESIGN.md "Motion"): it follows the pointer, never eased.
 */
import { useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

import { useT } from '../i18n';
import { COLUMN_KEY_STEP, COLUMN_KEY_STEP_LARGE, MAX_COLUMN_PX, MIN_COLUMN_PX, clampColumnWidth } from '../lib/columnWidths';
import { columnContentMin, columnFitWidth } from '../lib/columnMeasure';

export interface ColumnResizeHandleProps {
  /** The column's name in words ("Betrag"). */
  label: string;
  /** A money column: its figures count toward the minimum. */
  numeric: boolean;
  /** A fill column's own minimum (a CSS length), which a drag never goes under. */
  fillMin?: string;
  /** The width the person set, or undefined while the column takes its own. */
  width: number | undefined;
  /**
   * The edge of its column the handle is on. A column to the right of the one that takes the spare width is sized at its
   * LEFT edge: its right edge cannot move, the spare is on the other side.
   */
  side?: 'start' | 'end';
  /** How far a drag at the left edge can go: what the column before it can still give. */
  room?: () => number;
  /** Runs a measurement with every row that counts drawn (a long list draws only those on screen). */
  measured?: <T>(read: () => T) => T;
  /** The first step of a drag, a key or a fit, before the column moves. */
  onStart?: () => void;
  /** Move the column on screen. */
  /** A drag, a key or a fit is over. */
  onEnd?: () => void;
  onWidth: (width: number) => void;
  /** Save what is on screen once the pointer or the keys rest. */
  onCommit: () => void;
  /** Save what is on screen now. */
  onFlush: () => void;
  /** Put the column back to `width` (undefined: its own width), unsaved. */
  onRevert: (width: number | undefined) => void;
}

function headOf(handle: HTMLElement | null): HTMLTableCellElement | null {
  return (handle?.closest('th') as HTMLTableCellElement | null) ?? null;
}

function rendered(th: HTMLTableCellElement | null): number {
  return Math.round(th?.getBoundingClientRect().width ?? 0);
}

export function ColumnResizeHandle({ label, numeric, fillMin, width, side = 'end', room, measured = (read) => read(), onStart, onEnd, onWidth, onCommit, onFlush, onRevert }: ColumnResizeHandleProps) {
  const t = useT();
  const self = useRef<HTMLSpanElement | null>(null);
  const drag = useRef<{ startX: number; startWidth: number; min: number; max: number; before: number | undefined; pointerId: number; moved: boolean } | null>(null);
  // The bounds a screen reader hears: measured when the handle is reached, not on every render.
  const [bounds, setBounds] = useState<{ min: number; now: number }>({ min: MIN_COLUMN_PX, now: width ?? MIN_COLUMN_PX });
  const [dragging, setDragging] = useState(false);

  // Only a figure's column and a fit read the cells; a head alone needs no other rows drawn.
  const measureCells = <T,>(read: () => T): T => (numeric ? measured(read) : read());
  const minOf = (th: HTMLTableCellElement | null) => (th === null ? MIN_COLUMN_PX : clampColumnWidth(0, measureCells(() => columnContentMin(th, numeric, fillMin))));
  const measure = () => {
    const th = headOf(self.current);
    const min = minOf(th);
    setBounds({ min, now: width ?? Math.max(min, rendered(th)) });
  };

  const onPointerDown = (e: PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const th = headOf(e.currentTarget);
    const startWidth = width ?? rendered(th);
    // A column that already stands narrower (a row short of room) does not jump at the first step.
    const min = Math.min(minOf(th), startWidth);
    const max = side === 'start' && room !== undefined ? Math.max(min, startWidth + room()) : MAX_COLUMN_PX;
    drag.current = { startX: e.clientX, startWidth, min, max, before: width, pointerId: e.pointerId, moved: false };
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic pointer (a test, an old engine) cannot be captured; the drag still follows it.
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLSpanElement>) => {
    const d = drag.current;
    if (d === null) return;
    // A press that does not move sizes nothing, and neither does its double click's first half.
    if (!d.moved && e.clientX === d.startX) return;
    if (!d.moved) onStart?.();
    d.moved = true;
    onWidth(clampColumnWidth(Math.min(d.max, d.startWidth + (side === 'start' ? d.startX - e.clientX : e.clientX - d.startX)), d.min));
  };
  const endDrag = (e: PointerEvent<HTMLSpanElement>) => {
    const d = drag.current;
    if (d === null) return;
    try {
      e.currentTarget.releasePointerCapture(d.pointerId);
    } catch {
      // Nothing was captured.
    }
    drag.current = null;
    setDragging(false);
    if (d.moved) {
      onCommit();
      onEnd?.();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    if (e.key === 'Escape' && drag.current !== null) {
      e.preventDefault();
      const d = drag.current;
      drag.current = null;
      setDragging(false);
      onRevert(d.before);
      onEnd?.();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const th = headOf(e.currentTarget);
      const min = Math.min(minOf(th), width ?? rendered(th));
      const step = (e.shiftKey ? COLUMN_KEY_STEP_LARGE : COLUMN_KEY_STEP) * (e.key === 'ArrowRight' ? 1 : -1);
      const next = clampColumnWidth((width ?? rendered(th)) + step, min);
      setBounds({ min, now: next });
      onStart?.();
      onWidth(next);
      onCommit();
      onEnd?.();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      onFlush();
    }
  };

  const onDoubleClick = (e: MouseEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const th = headOf(e.currentTarget);
    if (th === null) return;
    const next = clampColumnWidth(measured(() => columnFitWidth(th)), minOf(th));
    onStart?.();
    onWidth(next);
    onFlush();
    onEnd?.();
  };

  return (
    <span
      ref={self}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('dataTable.resize', { column: label })}
      aria-valuenow={width ?? bounds.now}
      aria-valuemin={bounds.min}
      aria-valuemax={MAX_COLUMN_PX}
      tabIndex={0}
      className="data-table-resize"
      data-side={side}
      data-dragging={dragging ? '' : undefined}
      onFocus={measure}
      onPointerEnter={measure}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      onClick={(e) => e.stopPropagation()}
    />
  );
}
