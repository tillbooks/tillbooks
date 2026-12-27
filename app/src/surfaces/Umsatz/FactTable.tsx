/**
 * The small tables of facts beside a question (the pick «Row on the page», 23.12.2026): two sides compared, a sum per month,
 * a list that folds. Not a list of records: there is nothing to filter, and a click on a head only turns the order.
 * On a phone the name of a row stands on a line of its own above its figures.
 */
import { Fragment, useState, type ReactNode } from 'react';

import { ChevronDownGlyph, SortDownGlyph, SortUpGlyph } from '../../components/icons';

export interface FactColumn {
  head: ReactNode;
  /** Figures sit at the end of their column. */
  text?: boolean;
  /** The first column of a group: a wider gap before it. */
  starts?: boolean;
}
export interface FactRow {
  id: string;
  cells: ReactNode[];
  /** What the row is ordered by, per column; a row without it keeps its place. */
  by?: (string | number)[];
  /** A row that opens: its first cell is the button. */
  open?: boolean;
  onOpen?: () => void;
  below?: ReactNode;
}

export function FactTable({ caption, columns, groups, rows, total, phone = false, sortable = false }: { caption: string; columns: FactColumn[]; groups?: { head: ReactNode; span: number }[]; rows: FactRow[]; total?: ReactNode[]; phone?: boolean; sortable?: boolean }) {
  const [sort, setSort] = useState<{ k: number; down: boolean } | null>(null);
  const stacked = phone && columns.length > 3;
  const canSort = sortable && rows.some((r) => r.by !== undefined);
  const shown =
    sort === null
      ? rows
      : [...rows.filter((r) => r.by !== undefined)].sort((a, b) => {
          const [x, y] = [a.by?.[sort.k] ?? '', b.by?.[sort.k] ?? ''];
          return (x < y ? -1 : x > y ? 1 : 0) * (sort.down ? -1 : 1);
        }).concat(rows.filter((r) => r.by === undefined));
  const turn = (k: number) => setSort((s) => (s === null || s.k !== k ? { k, down: false } : s.down ? null : { k, down: true }));
  const cls = (i: number): string | undefined => [i > 0 && columns[i]?.text !== true ? 'is-figure' : '', columns[i]?.starts === true ? 'is-start' : ''].filter(Boolean).join(' ') || undefined;
  const head = (c: FactColumn, i: number) =>
    canSort && c.head !== '' ? (
      <button type="button" className="umsatz-facts__sort" onClick={() => turn(i)}>
        {c.head}
        {sort?.k === i ? sort.down ? <SortDownGlyph size={12} /> : <SortUpGlyph size={12} /> : null}
      </button>
    ) : (
      c.head
    );
  const order = (i: number) => (sort?.k === i ? (sort.down ? ('descending' as const) : ('ascending' as const)) : undefined);
  const name = (r: FactRow) =>
    r.onOpen === undefined ? (
      r.cells[0]
    ) : (
      <button type="button" className="umsatz-facts__fold" aria-expanded={r.open === true} onClick={r.onOpen}>
        {r.cells[0]}
        <ChevronDownGlyph size={12} />
      </button>
    );
  // The columns before its first figure stand empty: the name takes them, on the same line.
  const empty = (cells: ReactNode[]): number => cells.slice(1).findIndex((c) => c !== '');
  const line = (id: string, cells: ReactNode[], first: ReactNode, total_: boolean) =>
    stacked && empty(cells) >= 2 ? (
      <tr key={id} className={total_ ? 'is-total' : undefined}>
        <th scope="row" colSpan={empty(cells)}>
          {first}
        </th>
        {cells.slice(1 + empty(cells)).map((c, i) => (
          <td key={i} className={cls(i + 1 + empty(cells))}>
            {c}
          </td>
        ))}
      </tr>
    ) : stacked ? (
      <Fragment key={id}>
        <tr className={total_ ? 'is-total is-name' : 'is-name'}>
          <th scope="row" colSpan={columns.length - 1}>
            {first}
          </th>
        </tr>
        <tr className={total_ ? 'is-total' : undefined}>
          {cells.slice(1).map((c, i) => (
            <td key={i} className={cls(i + 1)}>
              {c}
            </td>
          ))}
        </tr>
      </Fragment>
    ) : (
      <tr key={id} className={total_ ? 'is-total' : undefined}>
        <th scope="row">{first}</th>
        {cells.slice(1).map((c, i) => (
          <td key={i} className={cls(i + 1)}>
            {c}
          </td>
        ))}
      </tr>
    );
  return (
    <div className="umsatz-facts">
      <table>
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          {stacked && canSort && columns[0]?.head !== '' ? (
            <tr>
              <th scope="col" colSpan={columns.length - 1} aria-sort={order(0)}>
                {head(columns[0] as FactColumn, 0)}
              </th>
            </tr>
          ) : null}
          {groups === undefined ? null : (
            <tr className="umsatz-facts__groups">
              {stacked ? null : <td />}
              {groups.map((g, i) => (
                <th key={i} scope="colgroup" colSpan={g.span}>
                  {g.head}
                </th>
              ))}
            </tr>
          )}
          <tr>
            {columns.map((c, i) =>
              stacked && i === 0 ? null : c.head === '' ? (
                <td key={i} />
              ) : (
                <th key={i} scope="col" className={cls(i)} aria-sort={order(i)}>
                  {head(c, i)}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <Fragment key={r.id}>
              {line(r.id, r.cells, name(r), false)}
              {r.open === true && r.below !== undefined ? (
                <tr>
                  <td colSpan={stacked ? columns.length - 1 : columns.length}>{r.below}</td>
                </tr>
              ) : null}
            </Fragment>
          ))}
          {total === undefined ? null : line('total', total, total[0], true)}
        </tbody>
      </table>
    </div>
  );
}
