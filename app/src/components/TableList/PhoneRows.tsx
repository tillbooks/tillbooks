/**
 * A LIST ON THE PHONE (the owner's pick of 23.12.2026, `tables.phone_rows`): each row on two lines, the name and one figure, then
 * the rest of the columns. The same `list` and the same cells as the table: what is shown, sorted and filtered is the list's.
 *
 *     <ListRows list={list} picking={picking} ...what DataTable takes />
 *
 * On a wider window, with `tables.phone_rows = table`, and whenever there is no row to draw, it is the `DataTable`.
 */
import type { ReactNode } from 'react';

import { usePref } from '../../lib/prefs';
import { PHONE, useMedia } from '../../lib/useMedia';
import { DataTable, type DataTableColumn, type ListDataTableProps } from '../DataTable';
import { HeaderStrip } from '../HeaderFilter/HeaderFilter';
import { TableNote, UnreadNote } from './TableNote';
import './PhoneRows.css';

/** The second line names no more columns than a phone has room for; the item itself has them all. */
const SECOND_LINE = 4;

export type ListRowsProps<Row> = ListDataTableProps<Row> & {
  /** The phone shows its ticks: the person asked for them, or one is set. */
  picking?: boolean;
};

/** Whether this window draws the rows on two lines, for what a page puts elsewhere then. */
export function usePhoneRows(): boolean {
  const phone = useMedia(PHONE);
  const [way] = usePref<string>('tables.phone_rows');
  return phone && way !== 'table';
}

/** «8.1%» says nothing without the name of its column; a word does. */
const FIGURE = /^[\d\s.,:%'+-]+$/;

const headOf = <Row,>(column: DataTableColumn<Row>): string => (column.unit === undefined ? column.header : `${column.header} ${column.unit}`);

export function ListRows<Row>({ picking = false, ...table }: ListRowsProps<Row>): ReactNode {
  const lines = usePhoneRows();
  const { list, pick, loading, error, caption, onRowClick, rowLabel } = table;
  if (!lines || loading === true || error !== undefined || list.waiting || list.groups !== undefined || list.rows.length === 0) return <DataTable {...table} />;
  const name = list.columns.find((c) => c.rowHeader === true) ?? list.columns[0];
  const figure = list.columns.find((c) => c.numeric === true && c !== name);
  const others = list.columns.filter((c) => c !== name && c !== figure && c.control !== true).slice(0, SECOND_LINE);
  /** The cells of the second line that have something to say, and which of them holds the longest words. */
  const secondLine = (row: Row) => {
    const cells = others.flatMap((c) => {
      const cell = c.render(row);
      if (cell === null || cell === undefined || cell === '') return [];
      const value = list.values[list.columns.indexOf(c)]?.(row);
      const words = typeof value === 'string' && !FIGURE.test(value) ? value.length : 0;
      // A cell that draws a word for a blank («fehlt») needs its name as well.
      return [{ c, cell, words, named: c.numeric === true || value === null || (typeof value === 'string' && words === 0) }];
    });
    const most = Math.max(...cells.map((x) => x.words));
    const at = most === 0 ? -1 : cells.findIndex((x) => x.words === most);
    return cells.map((x, i) => ({ ...x, longest: i === at }));
  };
  const ticks = pick !== undefined && (picking || pick.keys.length > 0) ? pick.selection : undefined;
  return (
    <div className="phone-rows">
      <HeaderStrip view={list.view} />
      <TableNote loads={list.loads} rows={list.every.length} />
      <UnreadNote unread={list.unread} />
      {/* The name of the figure stands once, over all of them. A reader hears it with each. */}
      {figure !== undefined && (
        <div className="phone-rows__head" aria-hidden="true">
          {headOf(figure)}
        </div>
      )}
      <ul className="phone-rows__list" aria-label={caption}>
        {list.rows.map((row) => {
          const label = rowLabel?.(row) ?? list.rowKey(row);
          const ticked = ticks?.isSelected(row) === true;
          return (
            <li key={list.rowKey(row)} className="phone-rows__row" data-selected={ticked ? '' : undefined}>
              {ticks !== undefined ? (
                <label className="phone-rows__tick">
                  <input type="checkbox" aria-label={ticks.label(row)} checked={ticked} disabled={ticks.isDisabled?.(row) === true} onChange={() => ticks.onToggle(row)} />
                </label>
              ) : (
                onRowClick !== undefined && <button type="button" className="phone-rows__open" aria-label={label} onClick={() => onRowClick(row)} />
              )}
              <div className="phone-rows__body">
                <div className="phone-rows__first">
                  <span className="phone-rows__name">{name?.render(row)}</span>
                  {figure !== undefined && (
                    <span className="phone-rows__figure t-num">
                      <span className="visually-hidden">{headOf(figure)} </span>
                      {figure.render(row)}
                    </span>
                  )}
                </div>
                {others.length > 0 && (
                  <div className="phone-rows__second">
                    {secondLine(row).map(({ c, cell, named, longest }) => (
                      <span key={c.key} className="phone-rows__cell" data-longest={longest ? '' : undefined}>
                        <span className={named ? undefined : 'visually-hidden'}>{headOf(c)} </span>
                        {cell}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {list.footer !== undefined && list.footer.length > 0 && (
        <div className="phone-rows__sum">
          {list.footer.map((cell) => (
            <span key={cell.key} className="t-num">
              {cell.content}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
