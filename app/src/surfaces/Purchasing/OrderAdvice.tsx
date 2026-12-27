/**
 * D352 (D02 §7f): what the buyer wants to know before the order goes out, read from `po_advice` and said where it is
 * needed: the last day to order and the supplier's minimum under the head of the order, the next price step under its
 * line. The engine decides and counts; this file only words it. Nothing to say renders nothing.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { formatDate, formatMoney, useT } from '../../i18n';
import { formatQtyMilli, formatUnitPriceMicro } from '../../lib/decimalInput';
import { Status } from '../../components/Status';
import './Purchasing.css';

/** An amount inside a sentence stays on one line with its currency. */
const whole = (amount: string): string => amount.replace(/ /g, '\u00a0');

export interface OrderByAdvice {
  neededOn: string | null;
  leadTimeDays: number | null;
  orderBy: string | null;
  late: boolean;
}

export interface NextStepAdvice {
  stepQtyMilli: number;
  missingQtyMilli: number;
  purchaseUnit: string | null;
  purchaseFactor: number;
  stepUnitPriceMicro: number | null;
  stepTotalRappen: number | null;
  lineTotalRappen: number | null;
}

export interface Advice {
  orderBy: OrderByAdvice | null;
  minimum: { minimumRappen: number | null; minimumCurrency: string; below: boolean | null; missingRappen: number | null; reason: string | null } | null;
  lines: { position: number; nextStep: NextStepAdvice | null; agreedLocationName?: string | null; agreedPlaceDiffers?: boolean | null }[];
  /** The question this answers, in the words it was asked. */
  asked?: string;
}

/**
 * The advice for `input` (a `poId`, a `requisitionId` or lines not saved yet); null: nothing to ask, or not answered yet.
 * A refusal is an answer with nothing in it.
 * `fresh`: the stored thing as it was last read, so a saved change asks again.
 */
const NOTHING_SAID: Advice = { orderBy: null, minimum: null, lines: [] };
export function useOrderAdvice(workspaceId: string | null, input: Record<string, unknown> | null, { waitMs = 0, fresh }: { waitMs?: number; fresh?: unknown } = {}): Advice | null {
  const client = useClient();
  const [advice, setAdvice] = useState<Advice | null>(null);
  // The words of the question are its identity: the same lines typed again ask nothing new.
  const asked = input === null ? null : JSON.stringify(input);
  useEffect(() => {
    if (workspaceId === null || asked === null) {
      setAdvice(null);
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      void client.call('po_advice', { workspaceId, ...(JSON.parse(asked) as Record<string, unknown>) }).then(
        ({ body }) => {
          const a = body as unknown as Advice | null;
          if (live) setAdvice({ ...(isErr(body) || a === null || !Array.isArray(a.lines) ? NOTHING_SAID : a), asked });
        },
        () => {
          if (live) setAdvice({ ...NOTHING_SAID, asked });
        },
      );
    }, waitMs);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, workspaceId, asked, waitMs, fresh]);
  // While typing the last answer stays until the next one; of a stored order or request another's is never shown.
  return waitMs === 0 && advice?.asked !== (asked ?? undefined) ? null : advice;
}

/** What the answer says of line `index`, while the answer still speaks of that very line (a line taken out moves the others up). */
export function adviceOfLine(advice: Advice | null, input: Record<string, unknown> | null, index: number): Advice['lines'][number] | null {
  if (advice?.asked === undefined || input === null) return null;
  const was = JSON.parse(advice.asked) as Record<string, unknown>;
  const line = (of: Record<string, unknown>) => JSON.stringify([of.supplierContactId, of.currency, of.locationId, of.deliverToKind, (of.lines as unknown[] | undefined)?.[index]]);
  return line(was) === line(input) ? (advice.lines[index] ?? null) : null;
}

export const stepOfLine = (advice: Advice | null, input: Record<string, unknown> | null, index: number): NextStepAdvice | null => adviceOfLine(advice, input, index)?.nextStep ?? null;

/** One sentence of advice: a warning with its mark, or plain words. */
function Said({ warn, children }: { warn: boolean; children: string }) {
  return warn ? <Status kind="warn" label={children} /> : <span>{children}</span>;
}

/** The last day to order, in words: coming, or passed. */
function OrderByStatus({ orderBy }: { orderBy: OrderByAdvice | null }) {
  const t = useT();
  if (orderBy === null || orderBy.orderBy === null || orderBy.neededOn === null) return null;
  return <Said warn={orderBy.late}>{t(orderBy.late ? 'po.advice.orderByLate' : 'po.advice.orderBy', { day: formatDate(orderBy.orderBy) })}</Said>;
}

/** What the head of the order says: the last day to order, then the supplier's minimum. */
export function OrderAdviceHead({ advice }: { advice: Advice | null }) {
  const t = useT();
  if (advice === null) return null;
  const m = advice.minimum;
  const minimum: { warn: boolean; label: string } | null =
    m === null || m.minimumRappen === null
      ? null
      : m.below === true && m.missingRappen !== null
        ? { warn: true, label: t('po.advice.below', { missing: whole(formatMoney(m.missingRappen, m.minimumCurrency)), minimum: whole(formatMoney(m.minimumRappen, m.minimumCurrency)) }) }
        : m.reason === 'other_currency'
          ? { warn: false, label: t('po.advice.otherCurrency', { minimum: whole(formatMoney(m.minimumRappen, m.minimumCurrency)) }) }
          : null;
  if (minimum === null && (advice.orderBy?.orderBy ?? null) === null) return null;
  return (
    <ul className="po-advice" role="status">
      {(advice.orderBy?.orderBy ?? null) !== null && (
        <li>
          <OrderByStatus orderBy={advice.orderBy} />
        </li>
      )}
      {minimum !== null && (
        <li>
          <Said warn={minimum.warn}>{minimum.label}</Said>
        </li>
      )}
    </ul>
  );
}

/** The next price step of one line; `unit` is the item's main unit, `onTake` sets the line to the step. */
export function NextStep({ step, currency, unit = '', onTake }: { step: NextStepAdvice | null; currency: string; unit?: string; onTake?: (step: NextStepAdvice) => void }) {
  const t = useT();
  if (step === null || step.stepUnitPriceMicro === null || step.stepTotalRappen === null || step.lineTotalRappen === null) return null;
  const qty = formatQtyMilli(step.stepQtyMilli);
  return (
    <span className="po-advice__step">
      <span>
        {t('po.advice.step', {
          qty: whole(`${qty} ${step.purchaseUnit ?? unit}`.trim()),
          price: whole(`${currency} ${formatUnitPriceMicro(step.stepUnitPriceMicro)}`),
          next: whole(formatMoney(step.stepTotalRappen, currency)),
          now: whole(formatMoney(step.lineTotalRappen, currency)),
        })}
      </span>
      {onTake !== undefined && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => onTake(step)}>
          {t('po.advice.take', { qty })}
        </button>
      )}
    </span>
  );
}

/** The step of the line in place `index` of a stored order: the engine counts them as the order lists them. */
export const stepAt = (advice: Advice | null | undefined, index: number): NextStepAdvice | null => advice?.lines.find((l) => l.position === index + 1)?.nextStep ?? null;
