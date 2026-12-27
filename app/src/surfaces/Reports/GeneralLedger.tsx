/**
 * The Kontoblatt (A08 §11): opening balance, every booking with the running balance, closing balance. A booking opens
 * its own lines below itself, and the whole entry from there.
 *
 * IT SORTS, FILTERS AND HAS ITS OWN COLUMNS like every list (D262, D311). A sorted or filtered list is no longer the
 * account's course, so opening and closing step out and the foot counts the bookings on show; the running balance
 * stays each booking's own, as the engine answered it.
 *
 * On a phone the last bookings show with the date, the text and the amount over its balance; the earlier ones are one
 * tap away, and their line carries the balance they lead to. The heads sort and filter once every booking is there.
 */
import { useMemo, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList/useTableList';
import { ChevronDownGlyph } from '../../components/icons';
import { EntryLegs, lineAmount, type AccountNames } from './Bookings';
import { Amount, figure, shortDay, signedFigure } from './parts';
import { sourceLabelKey, type GeneralLedgerView, type LedgerLine } from './model';

/** How many bookings a phone shows before the earlier ones are asked for. */
const PHONE_LAST = 20;

export interface GeneralLedgerProps {
  view: GeneralLedgerView;
  phone: boolean;
  names: AccountNames;
  onOpenEntry: (entryId: string) => void;
}

interface Row extends LedgerLine {
  key: string;
}

export function GeneralLedger({ view, phone, names, onOpenEntry }: GeneralLedgerProps) {
  const t = useT();
  const currency = view.baseCurrency;
  const [all, setAll] = useState(false);

  const every = useMemo<Row[]>(() => view.lines.map((line, index) => ({ ...line, key: `${line.entryId}-${String(index)}` })), [view.lines]);
  const cut = phone && !all ? Math.max(0, every.length - PHONE_LAST) : 0;
  const rows = useMemo(() => (cut === 0 ? every : every.slice(cut)), [every, cut]);
  const year = view.period.end.slice(0, 4);

  const columns = useMemo<TableColumn<Row>[]>(() => {
    const wordsOf = (r: Row) => r.description ?? r.ref ?? r.number ?? t('reports.booking');
    const date: TableColumn<Row> = { key: 'date', header: t('reports.column.date'), kind: 'date', value: (r) => r.date };
    const text: TableColumn<Row> = { key: 'text', header: t('reports.column.description'), name: true, fill: true, value: wordsOf };
    const balance = (r: Row) => <Amount text={figure(r.runningMinor, currency)} />;
    if (phone) {
      return [
        { ...date, render: (r) => shortDay(r.date, year) },
        text,
        {
          key: 'balance',
          // Below each amount its balance; the short name leaves the text its room.
          header: t('reports.column.amount'),
          tip: `${t('reports.column.amount')} / ${t('reports.column.balance')}`,
          kind: 'amount',
          value: (r) => ({ minor: lineAmount(r), currency }),
          render: (r) => (
            <>
              <Amount text={signedFigure(lineAmount(r), currency)} />
              <small className="rp-under">{balance(r)}</small>
            </>
          ),
        },
      ];
    }
    const side = (key: string, header: string, of: (r: Row) => number): TableColumn<Row> => ({
      key,
      header,
      kind: 'amount',
      value: (r) => (of(r) === 0 ? null : { minor: of(r), currency }),
      render: (r) => (of(r) === 0 ? null : figure(of(r), currency)),
    });
    return [
      date,
      { key: 'ref', header: t('reports.column.ref'), value: (r) => r.ref ?? r.number ?? '' },
      text,
      {
        key: 'source',
        header: t('reports.column.source'),
        kind: 'category',
        value: (r) => {
          const key = sourceLabelKey(r.source);
          return key === null ? null : t(key);
        },
      },
      side('debit', t('reports.column.debit'), (r) => r.debitMinor),
      side('credit', t('reports.column.credit'), (r) => r.creditMinor),
      // Each booking's own balance, also in another order: so it neither sorts nor filters, and still shows.
      { key: 'balance', header: t('reports.column.balance'), kind: 'amount', sortable: false, filterable: false, value: (r) => ({ minor: r.runningMinor, currency }), render: balance },
    ];
  }, [t, phone, currency, year]);

  const list = useTableList<Row>({
    id: phone ? 'reports.ledger.phone' : 'reports.ledger',
    columns,
    rows,
    rowKey: (r) => r.key,
    loads: 'all',
    // The last bookings of the account are no list to sort or to look through.
    sortable: cut === 0,
    filterable: cut === 0,
    fixed: ({ rows: shown, narrowed, sorted }) => {
      // An account that did not move has only its balances, whatever sort or filter is remembered.
      if (every.length > 0 && (narrowed || sorted)) return { foot: { words: t(shown.length === 1 ? 'reports.bookingCountOne' : 'reports.bookingCount', { n: shown.length }), figures: {} } };
      const at = (minor: number) => ({ balance: <Amount text={figure(minor, currency)} /> });
      return {
        first: [
          { key: 'opening', words: t('reports.openingBalance'), figures: at(view.openingMinor) },
          ...(cut === 0
            ? []
            : [{
                key: 'earlier',
                words: (
                  <button type="button" className="rp-link" onClick={() => setAll(true)}>
                    {t(cut === 1 ? 'reports.earlierOne' : 'reports.earlier', { n: cut })} <ChevronDownGlyph size={16} />
                  </button>
                ),
                figures: at(every[cut - 1]?.runningMinor ?? view.openingMinor),
              }]),
        ],
        ...(every.length === 0 ? { last: [{ key: 'still', words: t('reports.empty.ledgerNoMovement'), figures: {} }] } : {}),
        foot: { words: t('reports.closingBalance'), figures: at(view.closingMinor) },
      };
    },
  });

  return (
    <DataTable
      list={list}
      caption={t('reports.heading.generalLedger', { account: `${view.account.number} ${view.account.name}`, from: formatDate(view.period.start), to: formatDate(view.period.end) })}
      // On a phone the whole row opens, without a column for its arrow.
      plain={phone}
      expand={{
        label: (r) => r.description ?? r.ref ?? r.number ?? t('reports.booking'),
        render: (r) => <EntryLegs line={r} names={names} currency={currency} onOpenEntry={onOpenEntry} />,
      }}
    />
  );
}
