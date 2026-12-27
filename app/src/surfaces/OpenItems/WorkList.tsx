/**
 * «Arbeitsliste» (US-A16.20): what to do next, one row per customer, in the engine's groups and order
 * (`list_open_items { worklist: true }`, `src/core/debtors/worklist.ts`); or one row per invoice, the longest late first.
 *
 * Above the list the open amounts by age, as chips, as one bar, or not at all; one pressed shows only its rows.
 *
 * ONE TABLE, so the columns line up across the groups. What is not due is nobody's work today: that group starts folded.
 */
import { useCallback, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';

import { dunningRunHref } from '../../lib/addresses';
import { formatMoney, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Segmented } from '../../components/Segmented';
import { ClockGlyph, DoneCheckGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';
import { InvoiceTable } from './InvoiceTable';
import { MailGlyph } from '../../components/icons/marks';
import { aheadText } from './closed';
import { Marks, markValues } from './change/marks';
import { PayBlock } from './PayBlock';
import { foldingGroup, invoicesText, reminderText, useFolded, useRoomFor, type ViewProps } from './shared';
import { ageOf, customerInScope, invoiceInScope, invoiceRows, type CustomerRow, type InvoiceRow } from './views';
import { amountText } from './paySelection';

const OpenGlyph = VOCABULARY.open.glyph;
const AddGlyph = VOCABULARY.add.glyph;

const STEP_GLYPHS: Record<CustomerRow['step'], React.ReactNode> = {
  // Something waits for the person: amber, never red (nothing is wrong).
  run: <MailGlyph size={16} className="oi-wait" />,
  overdue: <WarnTriangleGlyph size={16} className="oi-wait" />,
  reminded: <ClockGlyph size={16} />,
  credit: <AddGlyph size={16} />,
  upcoming: <DoneCheckGlyph size={16} />,
};
const groupKeyOf = (c: CustomerRow): string => (c.runId === null ? c.step : `run:${c.runId}`);

export interface WorkListProps extends ViewProps {
  age: number | null;
  onAge: (age: number | null) => void;
}

export function WorkList({ customers, scope, age, onAge, ...rest }: WorkListProps) {
  const t = useT();
  const [by, setBy] = usePref<string>('open_items.rows_by');
  const { view, onOpen } = rest;
  const boundaries = view.boundariesDays;

  const scoped = useMemo(() => invoiceRows(customers).filter((r) => invoiceInScope(r, scope)), [customers, scope]);
  const invoices = useMemo(() => scoped.filter((r) => age === null || ageOf(r.days, boundaries) === age).sort((a, b) => b.days - a.days || a.number.localeCompare(b.number)), [scoped, age, boundaries]);
  const rows = useMemo(
    () => customers.filter((c) => customerInScope(c, scope) && (age === null || c.invoices.some((i) => ageOf(i.days, boundaries) === age))),
    [customers, scope, age, boundaries],
  );

  return (
    <>
      <div className="oi-toolbar">
        <Segmented
          label={t('openItems.view.rowsBy')}
          value={by}
          options={[
            { value: 'customer', label: t('openItems.view.customersN', { n: rows.length }) },
            { value: 'invoice', label: t('openItems.view.invoicesN', { n: invoices.length }) },
          ]}
          onChange={(next) => {
            onOpen(null);
            void setBy(next);
          }}
        />
        <AgeGroups rows={scoped} boundaries={boundaries} base={view.baseCurrency} age={age} onAge={onAge} />
      </div>
      {by === 'invoice' ? (
        <InvoiceTable {...rest} id="open-items-by-invoice" caption={t('openItems.view.worklist')} rows={invoices} about="reminder" />
      ) : (
        <CustomerList {...rest} rows={rows} />
      )}
    </>
  );
}

/** What is owed by days late. Every group shows, the empty ones too, so the row never changes its shape. */
function AgeGroups({ rows, boundaries, base, age, onAge }: { rows: readonly InvoiceRow[]; boundaries: readonly number[]; base: string; age: number | null; onAge: (age: number | null) => void }) {
  const t = useT();
  const [shape] = usePref<string>('open_items.aging_view');
  if (shape === 'off') return null;
  const sums = Array.from({ length: boundaries.length + 2 }, () => 0);
  for (const r of rows) sums[ageOf(r.days, boundaries)]! += r.baseMinor;
  const total = sums.reduce((a, b) => a + b, 0) || 1;
  const nameOf = (i: number): string =>
    i === 0 ? t('openItems.age.notDue') : i > boundaries.length ? t('openItems.age.over', { days: boundaries[boundaries.length - 1] ?? 0 }) : t('openItems.age.between', { from: (boundaries[i - 2] ?? 0) + 1, to: boundaries[i - 1] ?? 0 });
  const press = (i: number) => onAge(age === i ? null : i);
  return (
    <div className={shape === 'bar' ? 'oi-age-bar' : 'oi-ages'} role="group" aria-label={t('openItems.tiles.label')}>
      {sums.map((minor, i) =>
        shape === 'bar' ? (
          <Tooltip key={nameOf(i)} content={`${nameOf(i)}: ${base} ${amountText(minor)}`}>
            <button type="button" className="t-num" style={{ flex: `${Math.max(minor / total, 0.02).toFixed(3)} 1 0` }} aria-pressed={age === i} onClick={() => press(i)}>
              {nameOf(i)} {amountText(minor)}
            </button>
          </Tooltip>
        ) : (
          <button key={nameOf(i)} type="button" className="oi-chip-button t-num" aria-pressed={age === i} onClick={() => press(i)}>
            <span className="oi-dim">{nameOf(i)}</span> {amountText(minor)}
          </button>
        ),
      )}
    </div>
  );
}

function CustomerList({ rows, workspaceId, view, phone, open, onOpen, onShown, letterOf, onBooked, onAssigned, onStale }: Omit<ViewProps, 'customers' | 'scope'> & { rows: readonly CustomerRow[] }) {
  const t = useT();
  const roomFor = useRoomFor();
  const base = view.baseCurrency;
  const [folded, turn] = useFolded(['upcoming']);
  const foreign = useMemo(() => view.items.some((i) => i.currency !== base), [view.items, base]);

  const marks = useMemo(() => new Map(view.standing.map((m) => [m.customerId, m])), [view.standing]);
  const columns = useMemo<TableColumn<CustomerRow>[]>(() => {
    const markOf = (c: CustomerRow) => (c.customerId === null ? undefined : marks.get(c.customerId));
    const all: TableColumn<CustomerRow>[] = [
      { key: 'customer', header: t('openItems.column.customer'), name: true, fill: phone ? '7rem' : true, value: (c) => c.customerName ?? t('openItems.noCustomer'), ...(phone ? { render: (c: CustomerRow) => <>{c.customerName ?? t('openItems.noCustomer')}<span className="oi-phone-marks"><Marks customer={c} mark={markOf(c)} base={base} /></span></> } : {}) },
      // On a phone the marks stand on the second line, under the name.
      ...(phone ? [] : [{ key: 'standing', header: t('openItems.change.marks.column'), value: (c) => markValues(t, markOf(c)), render: (c) => <Marks customer={c} mark={markOf(c)} base={base} /> } satisfies TableColumn<CustomerRow>]),
      {
        key: 'document',
        header: t('openItems.pay.column.invoice'),
        value: (c) => c.invoices.map((i) => i.number),
        render: (c) => (c.invoices.length === 0 ? null : c.invoices.length === 1 ? c.invoices[0]!.number : invoicesText(t, c.invoices.length)),
      },
      { key: 'dueDate', header: t('openItems.column.dueDate'), kind: 'date', value: (c) => c.dueDate },
      { key: 'days', header: t('openItems.pay.column.days'), kind: 'number', value: (c) => (c.days > 0 ? c.days : null) },
      {
        key: 'reminder',
        header: t('openItems.pay.column.reminder'),
        value: (c) => (c.step === 'credit' ? null : c.invoices.length > 0 && c.invoices.every((i) => i.ahead !== null && i.ahead.minor >= i.dueMinor) ? aheadText(t, c.invoices.reduce((last, i) => (i.ahead!.date > last.ahead!.date ? i : last)).ahead!, 0) : reminderText(t, c.reminder)),
      },
      ...(foreign
        ? [
            {
              key: 'foreign',
              header: t('openItems.view.foreign'),
              align: 'end' as const,
              value: (c: CustomerRow) => c.dueByCurrency.filter((d) => d.currency !== base).map((d) => d.currency),
              render: (c: CustomerRow) => <span className="t-num">{c.dueByCurrency.filter((d) => d.currency !== base).map((d) => formatMoney(d.minor, d.currency)).join(' + ')}</span>,
            },
          ]
        : []),
      { key: 'open', header: t('openItems.column.open'), kind: 'amount', name: true, value: (c) => ({ minor: c.baseMinor, currency: base }) },
    ];
    return all.filter((c) => roomFor(c.key));
  }, [t, base, foreign, phone, roomFor, marks]);

  const order = useMemo(() => [...new Set(view.worklist?.map((g) => (g.runId === null ? g.step : `run:${g.runId}`)) ?? [])], [view.worklist]);
  const group = useCallback(
    (shown: readonly CustomerRow[]): DataTableGroup<CustomerRow>[] =>
      order.flatMap((key) => {
        const mine = shown.filter((c) => groupKeyOf(c) === key);
        if (mine.length === 0) return [];
        const { step, runId } = mine[0]!;
        return [
          foldingGroup({
            key,
            name: t(`openItems.work.step.${step}`),
            glyph: STEP_GLYPHS[step],
            rows: mine,
            open: !folded.has(key),
            onToggle: () => turn(key),
            act:
              step === 'run' && !phone ? (
                <Link className="btn btn--secondary btn--sm" to={dunningRunHref(runId ?? '')}>
                  {t('openItems.work.review')}
                  <OpenGlyph size={16} />
                </Link>
              ) : undefined,
          }),
        ];
      }),
    [order, folded, turn, phone, t],
  );
  const list = useTableList<CustomerRow>({ id: 'open-items-today', columns, rows, rowKey: (c) => c.key, loads: 'all', sortOnly: phone, group });
  useEffect(() => onShown(list.rows.flatMap((c) => c.invoices)), [onShown, list.rows]);

  /** An opened row: the customer's invoices, one payment line and their credits. */
  const detail = (c: CustomerRow) => {
    const ids = new Set(c.invoices.map((i) => i.documentId));
    const own = c.customerId === null ? view.items.filter((i) => (c.invoices.length === 0 ? (i.documentId ?? i.paymentId) === c.key : ids.has(i.documentId ?? ''))) : view.items.filter((i) => i.customerId === c.customerId);
    return (
      <PayBlock
        key={c.key}
        workspaceId={workspaceId}
        customerId={c.customerId}
        items={own}
        base={base}
        unassigned={c.unassigned}
        reminders={c.invoices}
        phone={phone}
        onLetter={letterOf(c.customerId) ?? undefined}
        onBooked={onBooked}
        onAssigned={onAssigned}
        onStale={onStale}
      />
    );
  };

  return (
    <div className="oi-card oi-work">
      <DataTable emptyState={<p className="oi-done">{t('openItems.view.nothing')}</p>} list={list} caption={t('openItems.view.worklist')} expand={{ render: detail, label: (c) => c.customerName ?? t('openItems.noCustomer'), openKey: open, onOpenChange: onOpen, lead: !phone }} />
    </div>
  );
}

