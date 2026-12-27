/**
 * The shared table as the item's tabs use it: the figures of the total carry their unit, a table inside a row is part of
 * that row, and on a phone every row stands as its words and figures one below the other (the approved page), drawn from the
 * same list: the same rows, columns, order and total, and the same opener.
 */
import { useMemo, useState, type ComponentProps, type ReactNode } from 'react';

import { DataTable } from '../../../../components/DataTable';
import { ChevronRightGlyph } from '../../../../components/icons';
import type { TableList } from '../../../../components/TableList';
import { useT } from '../../../../i18n';
import { useNarrow } from './TabRoom';
import './card.css';

interface Expand<Row> {
  render: (row: Row) => ReactNode;
  label: (row: Row) => string;
  openKey?: string | null;
  onOpenChange?: (key: string | null) => void;
}

type Props<Row> = Omit<ComponentProps<typeof DataTable<Row>>, 'list' | 'footer' | 'expand'> & {
  list: TableList<Row>;
  rowKey: (row: Row) => string;
  expand?: Expand<Row>;
  /** Written behind every figure of the total row. */
  unit?: string;
  inner?: boolean;
};

export function ItemTable<Row>({ list, unit, inner, rowKey, expand, ...rest }: Props<Row>) {
  const phone = useNarrow();
  const footer = useMemo(
    () => list.footer?.map((cell, i) => (i === 0 || unit === undefined || typeof cell.content !== 'string' ? cell : { ...cell, content: `${cell.content} ${unit}` })),
    [list.footer, unit],
  );
  const table =
    phone && rest.loading !== true && list.rows.length > 0 ? (
      <Stacked list={list} rowKey={rowKey} caption={rest.caption} footer={footer} rowClassName={rest.rowClassName} {...(expand === undefined ? {} : { expand })} />
    ) : (
      <DataTable<Row> list={list} {...(footer === undefined ? {} : { footer })} {...(expand === undefined ? {} : { expand })} {...(rest as object)} caption={rest.caption} />
    );
  return inner === true ? <div className="ip-inner">{table}</div> : table;
}

function Stacked<Row>({ list, rowKey, caption, footer, expand, rowClassName }: { list: TableList<Row>; rowKey: (row: Row) => string; caption: ReactNode; footer: TableList<Row>['footer']; expand?: Expand<Row>; rowClassName?: Props<Row>['rowClassName'] }) {
  const t = useT();
  const [own, setOwn] = useState<string | null>(null);
  const openKey = expand?.openKey === undefined ? own : expand.openKey;
  const [head, ...others] = list.columns;
  if (head === undefined) return null;
  // Every row repeats the names of its columns, each with its own figure: that is the form, not one label with two values.
  return (
    <ul className="ip-stack" data-sc-ok="figures" aria-label={typeof caption === 'string' ? caption : undefined}>
      {list.rows.map((row, i) => {
        const key = rowKey(row);
        const open = openKey === key;
        return (
          <li key={key} className={rowClassName?.(row, i)} data-open={open || undefined}>
            <div className="ip-stack__head">
              <strong>{head.render(row)}</strong>
              {expand === undefined ? null : (
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => {
                    setOwn(open ? null : key);
                    expand.onOpenChange?.(open ? null : key);
                  }}
                >
                  <ChevronRightGlyph size={16} />
                  <span className="visually-hidden">{`${expand.label(row)}: ${open ? t('calm.rowClose') : t('calm.rowOpen')}`}</span>
                </button>
              )}
            </div>
            <dl>
              {others.map((column) => {
                const cell = column.render(row);
                return cell === null || cell === '' || cell === undefined ? null : (
                  <div key={column.key}>
                    <dt>{column.unit === undefined ? column.header : `${column.header} ${column.unit}`}</dt>
                    <dd className={column.numeric === true ? 't-num' : undefined}>{cell}</dd>
                  </div>
                );
              })}
            </dl>
            {open && expand !== undefined ? <div className="ip-stack__detail">{expand.render(row)}</div> : null}
          </li>
        );
      })}
      {footer === undefined ? null : (
        <li className="ip-stack__total">
          <div className="ip-stack__head">
            <strong>{footer[0]?.content}</strong>
          </div>
          <dl>
            {footer.slice(1).map((cell) => (
              <div key={cell.key}>
                <dt>{list.columns.find((c) => c.key === cell.key)?.header}</dt>
                <dd className="t-num">{cell.content}</dd>
              </div>
            ))}
          </dl>
        </li>
      )}
    </ul>
  );
}
