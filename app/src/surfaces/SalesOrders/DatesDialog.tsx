/**
 * D03 US-D03.37 (D349): the days of an order and nothing else (`sales_order_set_dates`), also on an order whose lines are
 * locked. The order's wish and promise on top, one promised day per line below; a line without one follows the order.
 * US-D03.38: `sales_order_propose_dates` fills in days that can be kept; a line without one says what is missing.
 *
 * Each day is stored when its field is left (S23), and a proposal in one act. A refused day stays as typed, its field marked and
 * the reason on top.
 */
import { useRef, useState } from 'react';

import { formatDate, useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { DateField } from '../../components/DateField';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Status } from '../../components/Status';
import { ErrorBanner } from '../../components/states';

/** What the engine proposes for the order and for each open line. */
export interface DatesProposal {
  day: string | null;
  lines: { soLineId: string; day: string | null; reason: 'short' | 'direct_delivery' | null; missingQty: number | null; ifOrderedToday: string | null; ifInspected: boolean }[];
}

export interface DatesDialogProps {
  orderNumber: string;
  /** undefined: the company does not keep the wish. */
  wantedOn?: string | null;
  expectedOn: string | null;
  /** The lines with their stored day; `unit` is the one the item's stock is counted in. */
  lines: { id: string; name: string; unit?: string; promisedOn: string | null }[];
  /** Each line keeps its own day; otherwise the order has one for all. */
  perLine: boolean;
  /** Asks for days that can be kept; absent when the company does not want them proposed. */
  onPropose?: () => Promise<DatesProposal | Err>;
  /** Stores the changed days and reads the order again; answers the engine's refusal, or null when it is done. */
  onStore: (changed: Record<string, unknown>) => Promise<Err | null>;
  onClose: () => void;
  errorText: (error: Err) => string;
}

export function DatesDialog({ orderNumber, wantedOn, expectedOn, lines, perLine, onPropose, onStore, onClose, errorText }: DatesDialogProps) {
  const t = useT();
  /** Days on their way to the order or refused, by field: the same day is not sent twice by leaving a field and closing. */
  const sent = useRef(new Map<string, { day: string | null; under: boolean }>());
  const closing = useRef(false);
  /** The refusal and the field it belongs to; `propose` is the act above the lines. */
  const [refused, setRefused] = useState<{ at: string; error: Err } | null>(null);
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<DatesProposal | null>(null);

  const store = async (at: string, day: string | null, changed: Record<string, unknown>) => {
    const before = sent.current.get(at);
    if (before !== undefined && before.day === day && (before.under || closing.current)) return;
    const mine = { day, under: true };
    sent.current.set(at, mine);
    setRefused((was) => (was?.at === at ? null : was));
    const error = await onStore(changed);
    mine.under = false;
    if (sent.current.get(at) !== mine) return;
    if (error === null) sent.current.delete(at);
    else setRefused({ at, error });
  };

  const propose = async () => {
    if (onPropose === undefined) return;
    setRefused(null);
    setBusy(true);
    const answer = await onPropose();
    let error: Err | null = 'error' in answer ? answer : null;
    if (!('error' in answer)) {
      setProposal(answer);
      const moved = perLine ? answer.lines.filter((l) => l.day !== null && lines.some((x) => x.id === l.soLineId && x.promisedOn !== l.day)) : [];
      const changed = {
        ...(answer.day !== null && answer.day !== expectedOn ? { expectedOn: answer.day } : {}),
        ...(moved.length > 0 ? { lines: moved.map((l) => ({ soLineId: l.soLineId, promisedOn: l.day })) } : {}),
      };
      if (Object.keys(changed).length > 0) error = await onStore(changed);
    }
    setBusy(false);
    if (error !== null) setRefused({ at: 'propose', error });
  };
  const close = () => {
    closing.current = true;
    onClose();
  };

  /** What a person has to know before promising: goods that are missing, or a day that hangs on something. */
  const said = (l: { id: string; unit?: string }) => {
    const p = proposal?.lines.find((x) => x.soLineId === l.id);
    if (p === undefined) return null;
    if (p.reason === 'direct_delivery') return t('so.dates.direct');
    if (p.reason === 'short') {
      const missing = t('so.dates.missing', { quantity: p.missingQty ?? 0, unit: l.unit ?? t('so.field.piece') });
      return <Status kind="warn" label={p.ifOrderedToday === null ? missing : `${missing}, ${t('so.dates.orderedToday', { day: formatDate(p.ifOrderedToday) })}`} />;
    }
    return p.ifInspected ? t('so.dates.ifInspected') : null;
  };
  const shown = perLine ? lines : lines.filter((l) => said(l) !== null);

  return (
    <Modal open onClose={close} title={`${t('so.dates.title')} ${orderNumber}`} closeLabel={t('so.drawer.close')}>
      {refused !== null && <ErrorBanner message={errorText(refused.error)} />}
      <div className="so-dates-order">
        {wantedOn !== undefined && (
          <Field label={t('so.field.wantedOn')} size="date">
            <DateField storesOnLeave invalid={refused?.at === 'wantedOn'} value={wantedOn} onChange={(d) => void store('wantedOn', d, { wantedOn: d })} ariaLabel={t('so.field.wantedOn')} />
          </Field>
        )}
        <Field label={t('so.field.expectedOn')} size="date">
          <DateField storesOnLeave invalid={refused?.at === 'expectedOn'} value={expectedOn} onChange={(d) => void store('expectedOn', d, { expectedOn: d })} ariaLabel={t('so.field.expectedOn')} />
        </Field>
        {onPropose !== undefined && (
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void propose()}>
            {t('so.dates.propose')}
          </button>
        )}
      </div>
      {shown.length > 0 && (
        <div className="so-dates-lines" role="group" aria-label={t('so.field.lines')}>
          {perLine && (
            <div className="so-dates-line">
              <span className="so-deliver-head">{t('so.field.item')}</span>
              <span className="so-deliver-head">{t('so.field.expectedOn')}</span>
            </div>
          )}
          {shown.map((l) => (
            <div key={l.id} className="so-dates-line">
              <span>
                {l.name}
                {said(l) !== null && <small className="so-dates-said">{said(l)}</small>}
              </span>
              {perLine && (
                <DateField
                  storesOnLeave
                  value={l.promisedOn}
                  onChange={(d) => void store(l.id, d, { lines: [{ soLineId: l.id, promisedOn: d }] })}
                  ariaLabel={t('so.dates.ofLine', { line: l.name })}
                  placeholder={t('so.dates.asOrder')}
                  invalid={refused?.at === l.id}
                />
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
