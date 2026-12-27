/**
 * D353 (A55, US-A55.8): the supplier's answer to a return before it is sent. The engine decides what may be sent and what
 * the agreed credit is; this file words the answer and offers `supplier_return_ask`, `_agree` and `_decline`.
 */
import { useState } from 'react';

import type { Err } from '../../lib/client';
import { formatDate, useT } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { formatUnitPriceMicro, parseUnitPriceMicro } from '../../lib/decimalInput';
import { DetailDrawer } from '../../components/DetailDrawer';
import { ErrorBanner } from '../../components/states';
import { Field } from '../../components/Field';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';

export interface Agreement {
  state: string;
  supplierRef: string | null;
  note: string | null;
  at: string | null;
}

export interface AgreementLine {
  grLineId: string;
  label: string;
  qty: number;
  unit: string;
}

export function parseAgreement(v: unknown): Agreement | null {
  const a = v as Partial<Agreement> | null | undefined;
  if (a === null || a === undefined || typeof a.state !== 'string') return null;
  return { state: a.state, supplierRef: a.supplierRef ?? null, note: a.note ?? null, at: a.at ?? null };
}

/** What the supplier said, in one line; nothing while nobody asked. */
export function AgreementNotice({ agreement }: { agreement: Agreement | null }) {
  const t = useT();
  if (agreement === null || !['asked', 'agreed', 'declined'].includes(agreement.state)) return null;
  const said = t(`supplierReturns.agreement.${agreement.state}`, { day: agreement.at === null ? '' : formatDate(bookDayOf(agreement.at)) });
  const more = [agreement.supplierRef, agreement.note].filter((s) => s !== null).join(', ');
  return <Status kind={agreement.state === 'agreed' ? 'success' : agreement.state === 'declined' ? 'warn' : 'neutral'} label={more === '' ? said : `${said}: ${more}`} />;
}

/** The supplier's answer to a draft, behind one word; only what the engine still takes is offered. */
export function AgreementActions({ state, number, disabled, onAsk, onAgree, onDecline }: { state: string | null; number: string; disabled: boolean; onAsk: () => void; onAgree: () => void; onDecline: () => void }) {
  const t = useT();
  const items = [
    ...(state === 'asked' ? [] : [{ key: 'ask', label: t('supplierReturns.agreement.ask'), onSelect: onAsk }]),
    ...(state === 'agreed' ? [] : [{ key: 'agree', label: t('supplierReturns.agreement.agree'), onSelect: onAgree }]),
    ...(state === 'agreed' || state === 'declined' ? [] : [{ key: 'decline', label: t('supplierReturns.agreement.decline'), onSelect: onDecline }]),
  ];
  return <OverflowMenu label={`${t('supplierReturns.agreement.record')}, ${number}`} triggerLabel={t('supplierReturns.agreement.record')} triggerClassName="btn btn--secondary btn--sm" items={items} disabled={disabled} />;
}

/** `supplier_return_send` waits for the supplier's yes: a person may send this one anyway. */
export function agreementRefused(error: Err | null, returnId: string): boolean {
  const e = error as (Err & { returnId?: unknown; setting?: unknown }) | null;
  return e !== null && e.returnId === returnId && (e.error === 'agreement_required' || e.error === 'return_declined' || (e.error === 'reason_required' && e.setting === 'supplier_returns.agreement'));
}

/** An act with its optional reason, asked in place. */
export function ReasonForm({ label, onSubmit, onClose }: { label: string; onSubmit: (reason: string | undefined) => void; onClose: () => void }) {
  const t = useT();
  const [reason, setReason] = useState('');
  return (
    <form
      className="srt-reason"
      aria-label={label}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(reason.trim() === '' ? undefined : reason.trim());
      }}
    >
      <Field label={t('supplierReturns.form.reason')} size="full">
        <input className="field" type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
        {t('supplierReturns.close')}
      </button>
      <button type="submit" className="btn btn--primary btn--sm">
        {label}
      </button>
    </form>
  );
}

/** What the supplier agreed to: their number, and per line a smaller quantity or a price of its own. */
export function AgreeDrawer({ lines, currency, busy, error, message, onSave, onClose }: { lines: AgreementLine[]; currency: string; busy: boolean; error: Err | null; message: string | undefined; onSave: (input: Record<string, unknown>) => void; onClose: () => void }) {
  const t = useT();
  const [ref, setRef] = useState('');
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [prices, setPrices] = useState<Record<string, string>>({});
  const read = lines.map((l) => {
    const qty = qtys[l.grLineId]?.trim() ?? String(l.qty);
    const price = prices[l.grLineId]?.trim() ?? '';
    return { grLineId: l.grLineId, qty: /^\d+$/.test(qty) ? Number(qty) : null, micro: price === '' ? undefined : parseUnitPriceMicro(price) };
  });
  const readable = read.every((l) => l.qty !== null && l.micro !== null);
  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('supplierReturns.agreement.title')}
      closeLabel={t('supplierReturns.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('supplierReturns.close')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || !readable}
            onClick={() =>
              onSave({
                ...(ref.trim() === '' ? {} : { supplierRef: ref.trim() }),
                lines: read.map((l) => ({ grLineId: l.grLineId, qty: l.qty, ...(l.micro === undefined ? {} : { unitPriceMicro: l.micro }) })),
              })
            }
          >
            {t('supplierReturns.agreement.agree')}
          </button>
        </>
      }
    >
      {error !== null && <ErrorBanner error={error} message={message} />}
      <div className="form-stack">
        <Field label={t('supplierReturns.agreement.ref')} size="short">
          <input className="field" maxLength={60} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
        {lines.map((l) => (
          <fieldset key={l.grLineId} className="srt-agreed">
            <legend>{l.label}</legend>
            <Field label={l.unit === '' ? t('supplierReturns.agreement.qty') : `${t('supplierReturns.agreement.qty')} (${l.unit})`} size="short">
              <input className="field t-num" inputMode="numeric" value={qtys[l.grLineId] ?? String(l.qty)} onChange={(e) => setQtys({ ...qtys, [l.grLineId]: e.target.value })} />
            </Field>
            <Field label={t('supplierReturns.agreement.price', { currency })} size="short">
              <input className="field t-num" inputMode="decimal" placeholder={t('supplierReturns.agreement.asOrdered')} value={prices[l.grLineId] ?? ''} onChange={(e) => setPrices({ ...prices, [l.grLineId]: e.target.value })} />
            </Field>
          </fieldset>
        ))}
      </div>
    </DetailDrawer>
  );
}

/** The agreed price of a line beside its quantity; nothing when the order's price counts. */
export function agreedPriceText(micro: number | null): string {
  return micro === null ? '' : formatUnitPriceMicro(micro);
}
