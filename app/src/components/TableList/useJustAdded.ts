/**
 * The row an act just made must be seen: a filter of the heads (kept from another day) could hide it, and the person books a second
 * time. `const added = useJustAdded(list)`, then `added(id)` before the rows are read again: when the row is there and a filter
 * hides it, the filters go.
 */
import { useCallback, useEffect, useRef } from 'react';

import type { TableList } from './useTableList';

export function useJustAdded<Row>(list: TableList<Row>): (key: string | null | undefined) => void {
  const added = useRef<string | null>(null);
  useEffect(() => {
    const key = added.current;
    if (key === null || !list.every.some((row) => list.rowKey(row) === key)) return;
    added.current = null;
    if (!list.rows.some((row) => list.rowKey(row) === key)) list.view.clearAll();
  }, [list]);
  return useCallback((key) => {
    added.current = key ?? null;
  }, []);
}
