/**
 * The edge of a column in the table's head: drag it to size the column, double click to fit the content again, arrow
 * keys with the edge focused. Kept per person at once (`tables.column_widths`, `useColumnWidths`).
 */
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { useT } from '../../../i18n';
import { COLUMN_KEY_STEP, COLUMN_KEY_STEP_LARGE, MAX_COLUMN_PX, type ColumnWidthsApi } from '../../../lib/columnWidths';

export const EDITOR_TABLE_ID = 'documents.editor';
export const MIN_EDITOR_COLUMN = 40;

const hold = (px: number) => Math.min(MAX_COLUMN_PX, Math.max(MIN_EDITOR_COLUMN, Math.round(px)));

export function ColumnEdge({ column, label, api }: { column: string; label: string; api: ColumnWidthsApi }) {
  const t = useT();
  const self = useRef<HTMLSpanElement | null>(null);
  const from = useRef<{ x: number; width: number; before: number | undefined; moved: boolean } | null>(null);
  const [now, setNow] = useState(0);
  const width = () => self.current?.parentElement?.getBoundingClientRect().width ?? MIN_EDITOR_COLUMN;
  if (!api.enabled) return null;

  const down = (e: PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    from.current = { x: e.clientX, width: width(), before: api.widths[column], moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLSpanElement>) => {
    const f = from.current;
    if (f === null) return;
    f.moved = f.moved || Math.abs(e.clientX - f.x) > 2;
    if (f.moved) api.setWidth(column, hold(f.width + e.clientX - f.x));
  };
  const up = () => {
    if (from.current?.moved === true) api.commit();
    from.current = null;
  };
  const fit = () => {
    api.revert(column, undefined);
    api.flush();
  };
  const keys = (e: KeyboardEvent<HTMLSpanElement>) => {
    const step = e.shiftKey ? COLUMN_KEY_STEP_LARGE : COLUMN_KEY_STEP;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = hold((api.widths[column] ?? width()) + (e.key === 'ArrowRight' ? step : -step));
      api.setWidth(column, next);
      setNow(next);
      api.commit();
    } else if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      if (e.key === 'Escape' && from.current !== null) {
        api.revert(column, from.current.before);
        from.current = null;
      }
      api.flush();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      fit();
    }
  };
  return (
    <span
      ref={self}
      role="separator"
      aria-orientation="vertical"
      tabIndex={0}
      className="beleg-edge"
      data-edge={column}
      aria-label={t('beleg.columnWidth', { column: label })}
      aria-valuemin={MIN_EDITOR_COLUMN}
      aria-valuemax={MAX_COLUMN_PX}
      aria-valuenow={api.widths[column] ?? (now === 0 ? MIN_EDITOR_COLUMN : now)}
      onFocus={() => setNow(Math.round(width()))}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={fit}
      onKeyDown={keys}
    />
  );
}
