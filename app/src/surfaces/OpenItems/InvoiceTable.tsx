/**
 * One row per invoice, for the Zeitachse (with the day it will probably be paid) and the Arbeitsliste by invoice (with its
 * reminder). A row opens to that invoice's payment line, the customer's letter and their credit.
 */
import { useEffect, useMemo } from 'react';

import { formatMoney, useT } from '../../i18n';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Tooltip } from '../../components/Tooltip';
import type { LineColumns } from '../../components/RowLines';
import { usePref } from '../../lib/prefs';
import { PayBlock } from './PayBlock';
import { aheadText } from './closed';
import { creditText, dayMonth, reminderText, unknownWhy, useRoomFor, type ViewProps } from './shared';
import { unassignedOf, type InvoiceRow } from './views';


export interface InvoiceTableProps extends Omit<ViewProps, 'customers' | 'scope'> {
  id: string;
  caption: string;
  rows: readonly InvoiceRow[];
  /** The column that says what the view is about. */
  about: 'expected' | 'reminder';
  group?: (rows: readonly InvoiceRow[]) => DataTableGroup<InvoiceRow>[];
}

export function InvoiceTable({ id, caption, rows, about, group, workspaceId, view, phone, open, onOpen, onShown, letterOf, onBooked, onAssigned, onStale }: InvoiceTableProps) {
  const t = useT();
  const roomFor = useRoomFor();
  const base = view.baseCurrency;
  const quantile = view.delayQuantile;
  const [shape] = usePref<string>('open_items.pay_in_row');
  const lines = shape === 'lines';
  const foreign = useMemo(() => view.items.some((i) => i.currency !== base), [view.items, base]);

  const columns = useMemo<TableColumn<InvoiceRow>[]>(() => {
    const why = (row: InvoiceRow): string => {
      const e = row.expected;
      if (row.ahead !== null) return t('openItems.closed.until');
      if (e === null || e.date === null || e.delayDays === null) return t(unknownWhy([row]));
      if (e.source === 'no_history') return t('openItems.expected.onDue');
      return t(e.delayDays < 0 ? 'openItems.expected.early' : 'openItems.expected.late', {
        n: Math.abs(e.delayDays),
        share: Math.round((quantile ?? 80) / 20),
        whose: t(e.source === 'customer' ? 'openItems.expected.ofCustomer' : 'openItems.expected.ofAll'),
        samples: e.samples,
      });
    };
    const all: TableColumn<InvoiceRow>[] = [
      { key: 'number', header: t('openItems.pay.column.invoice'), name: true, value: (r) => (r.number === '' ? t('openItems.pay.column.payment') : r.number) },
      { key: 'customer', header: t('openItems.column.customer'), name: true, fill: phone ? '7rem' : true, value: (r) => r.customerName ?? t('openItems.noCustomer') },
      { key: 'dueDate', header: t('openItems.column.dueDate'), kind: 'date', value: (r) => r.dueDate },
      { key: 'days', header: t('openItems.pay.column.days'), kind: 'number', value: (r) => (r.days > 0 ? r.days : null) },
      about === 'expected'
        ? {
            key: 'expected',
            header: t('openItems.expected.column'),
            kind: 'date',
            value: (r) => r.expected?.date ?? null,
            blankLabel: t('openItems.expected.unknown'),
            render: (r) => r.credit !== null ? <span className="oi-nowrap t-num">{creditText(t, r.credit, base)}</span> : (
              <Tooltip content={why(r)}>
                <span className="oi-dim oi-nowrap" tabIndex={0}>{r.ahead !== null ? aheadText(t, r.ahead, r.dueMinor) : r.expected?.date == null ? t('openItems.expected.unknown') : t('openItems.expected.about', { date: dayMonth(r.expected.date) })}</span>
              </Tooltip>
            ),
          }
        : { key: 'reminder', header: t('openItems.pay.column.reminder'), value: (r) => (r.ahead !== null ? aheadText(t, r.ahead, r.dueMinor) : reminderText(t, r.reminder)) },
      ...(foreign
        ? [{ key: 'foreign', header: t('openItems.view.foreign'), align: 'end' as const, value: (r: InvoiceRow) => (r.credit !== null || r.currency === base ? null : r.currency), render: (r: InvoiceRow) => (r.credit !== null || r.currency === base ? null : <span className="t-num">{formatMoney(r.dueMinor, r.currency)}</span>) }]
        : []),
      { key: 'open', header: t('openItems.column.open'), kind: 'amount', name: true, value: (r) => ({ minor: r.baseMinor, currency: base }) },
    ];
    // As lines, the acts of an opened row take the list's last column: «Offen» stands one place to the left of it.
    const last = about === 'expected' ? 'expected' : 'reminder';
    const ordered = lines ? [...all.filter((c) => c.key !== last), ...all.filter((c) => c.key === last)] : all;
    return ordered.filter((c) => roomFor(c.key));
  }, [t, about, foreign, base, quantile, phone, roomFor, lines]);
  const lineColumns = useMemo<LineColumns>(() => ({ what: 'number', detail: 'customer', date: 'dueDate', amount: 'open', act: about === 'expected' ? 'expected' : 'reminder' }), [about]);
  const list = useTableList<InvoiceRow>({ id, columns, rows, rowKey: (r) => r.key, loads: 'all', sortOnly: phone, ...(group === undefined ? {} : { group }) });
  useEffect(() => onShown(list.rows.filter((r) => r.credit === null)), [onShown, list.rows]);

  const detail = (row: InvoiceRow) => {
    const own = view.items.filter((i) => (row.customerId !== null ? i.customerId === row.customerId : row.credit !== null ? (i.documentId ?? i.paymentId) === row.credit.customerKey : i.documentId === row.documentId));
    return (
      <PayBlock
        lineColumns={lineColumns}
        key={row.key}
        workspaceId={workspaceId}
        customerId={row.customerId}
        items={own}
        base={base}
        unassigned={unassignedOf(view, row.customerId, row.credit?.customerKey ?? row.documentId)}
        {...(row.credit === null ? { invoiceId: row.documentId } : {})}
        phone={phone}
        onLetter={letterOf(row.customerId) ?? undefined}
        onBooked={onBooked}
        onAssigned={onAssigned}
        onStale={onStale}
      />
    );
  };

  return (
    <div className="oi-card oi-work">
      <DataTable list={list} emptyState={<p className="oi-done">{t('openItems.view.nothing')}</p>} caption={caption} expand={{ render: detail, label: (r) => (r.credit === null ? r.number : (r.customerName ?? t('openItems.noCustomer'))), openKey: open, onOpenChange: onOpen, lead: !phone }} />
    </div>
  );
}
