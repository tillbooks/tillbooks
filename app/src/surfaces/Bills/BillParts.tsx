/**
 * D342 point 9 (bills-parts): the days on which a booked bill is due in parts, and the form that agrees them. The last
 * amount is what the others leave, so the parts always add up to what the bill owes.
 */
import { useState } from 'react';

import { useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { minorToInput, parseAmountToMinor, type VendorBill } from './model';

export function BillPartsTable({ bill }: { bill: VendorBill }) {
  const t = useT();
  return (
    <div className="bill-booking bill-parts" role="table" aria-label={t('bills.parts.title')}>
      <div role="row" className="bill-booking-head">
        <span role="columnheader">{t('bills.dueDate')}</span>
        <span role="columnheader" className="t-num">
          {t('bills.panel.amount')}
        </span>
        <span role="columnheader" className="t-num">
          {t('bills.column.open')}
        </span>
      </div>
      {(bill.parts ?? []).map((part) => (
        <div role="row" key={part.dueDate}>
          <span role="cell">{formatDate(part.dueDate)}</span>
          <span role="cell" className="t-num">
            {formatMoney(part.amountMinor, bill.currency)}
          </span>
          <span role="cell" className="t-num">
            {formatMoney(part.openMinor, bill.currency)}
          </span>
        </div>
      ))}
    </div>
  );
}

interface Row {
  dueDate: string | null;
  amount: string;
}

/** Two halves a month apart to start from, or the parts as agreed. */
function firstRows(bill: VendorBill): Row[] {
  if ((bill.parts ?? []).length > 0) return (bill.parts ?? []).map((p) => ({ dueDate: p.dueDate, amount: minorToInput(p.amountMinor) }));
  return [
    { dueDate: bill.dueDate, amount: minorToInput(Math.floor(bill.payableMinor / 2)) },
    { dueDate: null, amount: '' },
  ];
}

export function BillPartsForm({ bill, busy, onSave, onClose }: { bill: VendorBill; busy: boolean; onSave: (parts: { dueDate: string; amountMinor: number }[]) => void; onClose: () => void }) {
  const t = useT();
  const [rows, setRows] = useState<Row[]>(() => firstRows(bill));
  const last = rows.length - 1;
  const amounts = rows.slice(0, last).map((r) => parseAmountToMinor(r.amount));
  const rest = bill.payableMinor - amounts.reduce<number>((n, a) => n + (a ?? 0), 0);
  const floorOf = (i: number) => rows[i - 1]?.dueDate ?? bill.billDate;
  const dayOk = (i: number) => {
    const day = rows[i]?.dueDate ?? null;
    return day !== null && (i === 0 ? day >= bill.billDate : day > floorOf(i));
  };
  const ready = rest > 0 && amounts.every((a) => a !== null && a > 0) && rows.every((_, i) => dayOk(i));
  const change = (i: number, next: Partial<Row>) => setRows((prev) => prev.map((r, k) => (k === i ? { ...r, ...next } : r)));

  return (
    <form
      className="bill-parts-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onSave(rows.map((r, i) => ({ dueDate: r.dueDate as string, amountMinor: i === last ? rest : (amounts[i] as number) })));
      }}
    >
      {rows.map((row, i) => (
        <div key={i} className="bill-parts-row">
          <DateField draft autoFocus={i === 0} ariaLabel={t('bills.parts.day', { n: i + 1 })} value={row.dueDate} min={floorOf(i)} onChange={(dueDate) => change(i, { dueDate })} />
          {i === last ? (
            // The last part is what is left of the bill: worked out, so it is text and no field.
            <output className="bill-parts-rest" aria-label={t('bills.parts.amount', { n: i + 1 })} data-short={rest <= 0 || undefined}>
              {t('bills.parts.rest')} <span className="t-money">{formatMoney(rest, bill.currency)}</span>
            </output>
          ) : (
            <input
              className="field t-num"
              inputMode="decimal"
              aria-label={t('bills.parts.amount', { n: i + 1 })}
              value={row.amount}
              aria-invalid={amounts[i] === null || undefined}
              onChange={(event) => change(i, { amount: event.target.value })}
            />
          )}
          {rows.length > 2 && i !== last && (
            <IconButton icon="remove" small name={t('bills.parts.remove')} context={t('bills.parts.part', { n: i + 1 })} onClick={() => setRows((prev) => prev.filter((_, k) => k !== i))} />
          )}
        </div>
      ))}
      <div className="bill-panel-acts">
        <IconButton icon="add" small name={t('bills.parts.add')} context={t('bills.parts.title')} onClick={() => setRows((prev) => [...prev.slice(0, last), { dueDate: prev[last]?.dueDate ?? null, amount: minorToInput(Math.max(0, Math.floor(rest / 2))) }, { dueDate: null, amount: '' }])} />
        <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || !ready}>
          {t('bills.parts.save')}
        </button>
        {(bill.parts ?? []).length > 0 && (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => onSave([])}>
            {t('bills.parts.one')}
          </button>
        )}
        <IconButton icon="close" small name={t('bills.views.cancel')} context={t('bills.parts.title')} onClick={onClose} />
      </div>
    </form>
  );
}
