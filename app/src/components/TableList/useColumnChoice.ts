/**
 * THE COLUMN CHOICE FOR A TABLE THAT DRAWS ITS OWN ROWS (a tree, a list with a form of its own for little room, lines in a
 * fixed order). A list that can stand on `useTableList` has all of this already; this hook gives the others the same gear and
 * the same store (`lib/columnLayout.ts`), and nothing else:
 *
 *     const chosen = useColumnChoice({ id: 'umsatz.settled', columns: heads, rowNames: ['date'], off: narrow });
 *     const head = useHeaderFilter(rows, chosen.of(heads), { id: 'umsatz.settled', clears: chosen.has });
 *     <DataTable columns={chosen.of(columns)} footer={chosen.foot(footer)} headerFilter={head.view} … />
 *
 * Heads, columns and footer go through the same choice, so a hidden column neither sorts nor filters: its filter waits.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useMaySee, type Right } from '../../lib/capabilities';
import { publishList, useColumnLayout, withdrawList, type ColumnLayoutApi } from '../../lib/columnLayout';

export interface ChoiceColumn {
  key: string;
  /** Its name in the gear, already translated. */
  label: string;
  /** Not shown until the person turns it on. */
  hidden?: boolean;
  /** The right to see it (`TableColumn.needs`). Without it the column is nowhere, its name included. */
  needs?: Right;
}

/** A column whose showing is an older setting of its own (`admin.show_email`): the setting stays the store, the gear acts on it. */
export interface ColumnSwitch {
  on: boolean;
  set: (on: boolean) => void;
}

export interface ColumnsChosen {
  /**
   * The entries for the shown columns, in the person's order. An entry whose key is no column of the choice (the row's
   * buttons) stays where it stood: before the columns, or after them.
   */
  of: <T extends { key: string }>(entries: readonly T[]) => T[];
  /** The footer's cells, its words first: they move to the first free column when theirs is hidden; a sum goes with its own, and the words with the last sum. */
  foot: <T extends { key: string }>(cells: readonly T[]) => T[];
  /** Does this column show? Also what `useHeaderFilter` takes as `clears`: «clear all» leaves a hidden column's filter waiting. */
  has: (key: string) => boolean;
}

export function useColumnChoice(options: {
  /** The table's own name (its `tableId`). Never change it. */
  id: string;
  /** What the gear calls the table when a page shows several. */
  name?: string;
  /** Every column it can show now, in its default order; its heads do as they are. */
  columns: readonly ChoiceColumn[];
  /** The columns that name the row: always shown. */
  rowNames: readonly string[];
  /** The columns that had a setting of their own before the table had a choice. */
  switches?: Readonly<Record<string, ColumnSwitch>>;
  /** The table is in a form without columns to choose (a phone's line): it draws what it is given, and the gear leaves it out. */
  off?: boolean;
  /** Its heads are read here, but the table is not on screen (the other side of a switch): the gear leaves it out. */
  listed?: boolean;
}): ColumnsChosen {
  const { id, columns, rowNames, off = false, listed = true, name = '' } = options;
  const may = useMaySee();
  const barred = columns.filter((c) => !may(c.needs)).map((c) => c.key);
  const here = columns.filter((c) => !barred.includes(c.key));
  const chosen = useColumnLayout(
    id,
    here.map((c) => ({ key: c.key, label: c.label, fixed: rowNames.includes(c.key), hidden: c.hidden === true })),
  );

  const switches = options.switches;
  const entries = switches === undefined ? chosen.entries : chosen.entries.map((e) => ({ ...e, on: e.fixed || (switches[e.key]?.on ?? e.on) }));
  const layout: ColumnLayoutApi = {
    ...chosen,
    entries,
    shown: entries.filter((e) => e.on).map((e) => e.key),
    toggle: (key) => {
      const own = switches?.[key];
      if (own === undefined) chosen.toggle(key);
      else own.set(!own.on);
    },
  };

  // On screen, for the page's gear.
  const sig = JSON.stringify([layout.entries, layout.changed]);
  const latest = useRef(layout);
  latest.current = layout;
  const inGear = listed && !off;
  useEffect(() => {
    if (inGear) publishList(id, { api: latest.current, name, views: null });
  }, [id, name, inGear, sig]);
  useEffect(() => (inGear ? () => withdrawList(id) : undefined), [id, inGear]);

  const shownSig = layout.shown.join('\n');
  const barredSig = barred.join('\n');
  const knownSig = here.map((c) => c.key).join('\n');
  const of = useCallback(
    <T extends { key: string }>(entries: readonly T[]): T[] => {
      const seen = entries.filter((e) => !barredSig.split('\n').includes(e.key));
      if (off) return seen;
      const known = new Set(knownSig.split('\n'));
      const first = seen.findIndex((e) => known.has(e.key));
      const own = (e: T) => known.has(e.key);
      return [
        ...seen.filter((e, i) => !own(e) && i < first),
        ...shownSig.split('\n').flatMap((key) => seen.filter((e) => e.key === key)),
        ...seen.filter((e, i) => !own(e) && i >= first),
      ];
    },
    [off, shownSig, barredSig, knownSig],
  );
  const shown = useMemo(() => new Set(shownSig.split('\n')), [shownSig]);
  const foot = <T extends { key: string }>(cells: readonly T[]): T[] => {
    const [words, ...sums] = cells;
    if (off || words === undefined) return of(cells);
    // «Total» without a sum says nothing.
    if (sums.length > 0 && of(sums).length === 0) return [];
    if (shown.has(words.key)) return of(cells);
    const free = layout.shown.find((key) => !cells.some((c) => c.key === key));
    return [...(free === undefined ? [] : [{ ...words, key: free }]), ...of(sums)];
  };
  return { of, foot, has: (key) => (off ? !barred.includes(key) : shown.has(key)) };
}
