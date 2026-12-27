/**
 * The records below a step on the shared table (DESIGN.md «Every table, every option»): the heads sort and filter, the
 * column widths are the person's, and the one act of a line stands at its end. `Facts` is for a handful of named figures,
 * which are no list: nothing in them is sorted or picked.
 */
import type { ReactNode } from 'react';

import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { useT } from '../../i18n';
import { useHeaderFilter } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import type { HeaderKind, HeaderValue } from '../../lib/headerQuery';
import { useHasRoom } from '../Journal/usePhone';
import { useFolded } from './usePhone';

export interface RecordColumn<R> {
  key: string;
  label: string;
  kind: HeaderKind;
  value: (row: R) => HeaderValue;
  render: (row: R) => ReactNode;
  /** The one text column that takes the room. */
  fill?: boolean;
  numeric?: boolean;
  /** Left out where the page is folded. */
  wide?: boolean;
  /** Stands below the row's text where the list has less than `ROOM` px. */
  under?: boolean;
  /**
   * A person may take it off in the gear. Every other column stays: beside an act that books or approves with one click stand what it books, how much,
   * and why it was refused. So a new column stays until somebody says here that the row can be judged without it.
   */
  spare?: boolean;
}

export interface RecordsProps<R> {
  id: string;
  caption: string;
  rows: readonly R[];
  rowKey: (row: R) => string;
  columns: RecordColumn<R>[];
  act?: { label: string; render: (row: R) => ReactNode };
  footer?: DataTableFooterCell[];
  /** What stands below the list and depends on it: the rows on screen, and whether a filter chose them. */
  below?: (shown: readonly R[], filtered: boolean) => ReactNode;
}

/** What the widest list needs for its booking to stand beside the text. */
const ROOM = 840;

export function Records<R>({ id, caption, rows, rowKey, columns, act, footer, below }: RecordsProps<R>) {
  const t = useT();
  const narrow = useFolded();
  const [frame, room] = useHasRoom(ROOM);
  const kept = columns.filter((c) => !narrow || c.wide !== true);
  // The row's name never leaves, and it is the column the others can stand below.
  const texts = kept.filter((c) => c.kind === 'text');
  const names = kept.find((c) => c.fill === true && c.under !== true) ?? texts.find((c) => c.under !== true) ?? texts[0];
  const chosen = useColumnChoice({ id, name: caption, columns: kept, rowNames: kept.filter((c) => c === names || c.spare !== true).map((c) => c.key), off: narrow, listed: kept.some((c) => c.spare === true) });
  const picked = chosen.of(kept);
  const under = room ? [] : picked.filter((c) => c.under === true);
  const shown = picked.filter((c) => !under.includes(c));
  const host = shown.find((c) => c.fill === true) ?? names;
  // A folded page shows no filter, so one set in a wider window must not hide a line there.
  const head = useHeaderFilter(rows, shown.map((c) => ({ key: c.key, label: c.label, kind: c.kind, value: c.value, ...(c.numeric === true ? { align: 'end' as const } : {}) })), { id, sortOnly: narrow, clears: (key) => shown.some((c) => c.key === key) });
  const table: DataTableColumn<R>[] = [
    ...shown.map((c) => ({ key: c.key, header: c.label, render: c === host && under.length > 0 ? (row: R) => <div className="clo-stack">{c.render(row)}{under.filter((u) => (u.value(row) ?? '') !== '').map((u) => <span key={u.key} className="clo-under clo-dim" data-under={u.key}>{u.render(row)}</span>)}</div> : c.render, numeric: c.numeric, fill: c.fill === true || (c === host && under.length > 0) })),
    // Without an act the last column stays, empty: the list of signs stands in its head, and a row's rule reaches the edge.
    { key: 'act', header: act?.label ?? t('closing.rec.act'), headerHidden: true, align: 'end' as const, render: act?.render ?? (() => null) },
  ];
  return (
    <>
      <div className="clo-records" ref={frame}>
        <DataTable<R> columns={table} rows={head.rows} rowKey={rowKey} caption={caption} headerFilter={head.view} tableId={id} footer={footer === undefined ? undefined : chosen.foot(footer).filter((f) => table.some((c) => c.key === f.key))} />
      </div>
      {below?.(head.rows, !narrow && head.view.activeCount > 0)}
    </>
  );
}

export interface Fact {
  key: string;
  label: string;
  value: ReactNode;
  /** Worked out from the lines above it. */
  sum?: boolean;
}

export function Facts({ of }: { of: readonly Fact[] }) {
  return (
    <dl className="clo-facts">
      {of.map((f) => (
        <div key={f.key} className={f.sum === true ? 'clo-fact clo-fact--sum' : 'clo-fact'}>
          <dt>{f.label}</dt>
          <dd className="t-num t-money">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}
