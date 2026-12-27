/**
 * TICK BOXES OF A LIST THAT FILTERS (D311). A person ticks rows, then filters: the ticked rows the filter hides stay ticked,
 * a line above the rows says how many («3 ausgewählt, ausgeblendet»), and an act takes `picked.rows`, the ticked rows a filter
 * leaves, never the hidden ones. A page that acts on anything else acts on rows nobody looked at.
 *
 * GROUPS. Closing a group is no filter: its ticked rows stay in `picked.rows`, its head says how many they are, and the act's
 * own words say all of them: put `picked.words` («40 ausgewählt») beside the button, or its number on it.
 */
import { useCallback, useMemo, useState } from 'react';

import { useT } from '../../i18n';
import type { DataTableSelection } from '../DataTable';
import type { TableList } from './useTableList';

export interface TablePick<Row> {
  /** The ticked rows of the list as it is filtered, those of a closed group too: what a bulk act takes. */
  rows: readonly Row[];
  /** Their keys. */
  keys: readonly string[];
  /** What an act says it takes, every one of `rows`: «40 ausgewählt». '' without a tick. */
  words: string;
  /** Ticked rows a filter hides, or that stand on another page of the engine's answer: no act reaches them. */
  hidden: number;
  clear: () => void;
  /** Replaces the ticks (after an act: the rows that failed). */
  set: (keys: readonly string[]) => void;
  /** For `DataTable`, which reads it from `pick`. */
  selection: DataTableSelection<Row>;
}

export interface TablePickOptions<Row> {
  /** A row's box: «Rechnung RE-001 auswählen». */
  label: (row: Row) => string;
  /** The box in the head: «Alle auswählen». */
  allLabel: string;
  isDisabled?: (row: Row) => boolean;
  /** The ticks when the page keeps them itself. */
  ticked?: readonly string[];
  onTicked?: (keys: readonly string[]) => void;
}

export function useTablePick<Row>(list: TableList<Row>, options: TablePickOptions<Row>): TablePick<Row> {
  const t = useT();
  const { label, allLabel, isDisabled, onTicked } = options;
  const [own, setOwn] = useState<readonly string[]>([]);
  const ticked = options.ticked ?? own;
  const set = useCallback(
    (keys: readonly string[]) => {
      setOwn(keys);
      onTicked?.(keys);
    },
    [onTicked],
  );
  const { rows, rowKey, every } = list;
  const { asked } = list.loads;
  const on = useMemo(() => new Set(ticked), [ticked]);
  const shown = useMemo(() => rows.filter((row) => on.has(rowKey(row)) && isDisabled?.(row) !== true), [rows, rowKey, on, isDisabled]);
  // A ticked row that is gone (booked, deleted) is not hidden, it is nowhere.
  const hidden = useMemo(() => {
    if (on.size === 0) return 0;
    const visible = new Set(rows.map(rowKey));
    // The engine sends one page at a time: a tick of another page is not among the rows here, and it is said all the same.
    if (asked) return ticked.filter((key) => !visible.has(key)).length;
    return every.filter((row) => on.has(rowKey(row)) && !visible.has(rowKey(row))).length;
  }, [every, rows, rowKey, on, asked, ticked]);
  const selection: DataTableSelection<Row> = {
    isSelected: (row) => on.has(rowKey(row)),
    onToggle: (row) => {
      const key = rowKey(row);
      set(on.has(key) ? ticked.filter((k) => k !== key) : [...ticked, key]);
    },
    // The head's box ticks and clears the rows on screen only.
    onToggleAll: (next) => {
      const visible = rows.filter((row) => isDisabled?.(row) !== true).map(rowKey);
      if (next) set([...new Set([...ticked, ...visible])]);
      else {
        const off = new Set(visible);
        set(ticked.filter((k) => !off.has(k)));
      }
    },
    label,
    allLabel,
    ...(isDisabled !== undefined ? { isDisabled } : {}),
  };
  return { rows: shown, keys: shown.map(rowKey), words: shown.length === 0 ? '' : t('dataTable.picked', { count: shown.length }), hidden, clear: () => set([]), set, selection };
}
