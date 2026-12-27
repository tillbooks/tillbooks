/**
 * What a value of Offene Posten sends when it is changed where it stands (the owner's pick «In der Tabelle», 25.12.2026).
 * One call per change, each under its own key, and every answer is the engine's: this file decides nothing about money.
 *
 * A REFUSAL IS SAID IN WORDS, where the value stands: the page's own words for the refusals it knows, else the sentence the
 * engine sends, else one plain line. Nothing is shown as stored that was refused.
 */
import { useCallback } from 'react';

import { useI18n } from '../../../i18n';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { PAYMENT_INTENT, allocatePaymentRequest } from '../../Payments/intent';

export type Answer = { ok: true; body: Record<string, unknown> } | { ok: false; error: Err };

/** The refusals this page has words of its own for, by verb. */
const KNOWN: Readonly<Record<string, ReadonlySet<string>>> = {
  due: new Set(['no_day', 'before_original_due_date', 'already_due_then', 'extension_too_long', 'nothing_open', 'nothing_to_take_back', 'not_issued', 'not_an_invoice']),
  held: new Set(['more_than_open', 'nothing_open', 'unknown_reason', 'already_settled', 'not_settled']),
  release: new Set(['already_released', 'already_reversed', 'reason_required']),
  standing: new Set(['block_reason_required', 'contact_merged']),
  limit: new Set(['limit_request_waiting']),
  head: new Set(['invalid_head_office']),
};

type Says = (key: string, params?: Record<string, string | number>) => string;

/** A refusal in the person's words. */
export function refusalWords(t: Says, locale: string, of: keyof typeof KNOWN, error: Err): string {
  const more = error as Err & { sentence?: Record<string, string>; maxDays?: number; why?: string };
  if (error.error === 'permission_denied') return t('openItems.change.refused.permission_denied');
  if (of === 'head' && error.error === 'invalid_head_office' && typeof more.sentence?.[locale] === 'string') return more.sentence[locale] as string;
  if (KNOWN[of]?.has(error.error) === true) return t(`openItems.change.refused.${of}.${error.error}`, { days: more.maxDays ?? '' });
  if (typeof more.sentence?.[locale] === 'string') return more.sentence[locale] as string;
  return t(error.error === 'transport_error' ? 'openItems.change.refused.lost' : 'openItems.change.refused.other');
}

const key = (): string => crypto.randomUUID();

export interface PaymentOnInvoice {
  paymentId: string;
  allocationId: string;
  date: string;
  /** In the invoice's currency. */
  amountMinor: number;
  /** What it took of the payment, in the payment's currency: differs from the amount when the two currencies differ. */
  paymentAmountMinor: number | null;
}

export interface HeldRecord {
  heldBackId: string;
  amountMinor: number;
  standingMinor: number;
  reasonCode: string;
}

export interface Standing {
  state: 'active' | 'blocked' | 'inactive' | 'paused';
  blockScope: string | null;
  blockReason: string | null;
  pausedFrom: string | null;
  pausedTo: string | null;
  activeUntil: string | null;
  creditLimitMinor: number | null;
  limitWaitingMinor: number | null | undefined;
  /** What they owe and have on order, in the book's currency; null when it could not be read. */
  exposureMinor: number | null;
  headOffice: { contactId: string; name: string; pays: boolean } | null;
  /** A company can belong to a head office; a person cannot. Null when the contact could not be read. */
  company: boolean | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

export function useChangeActs(workspaceId: string) {
  const client = useClient();
  const { locale } = useI18n();
  const call = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<Answer> => {
      const response = await client.call(verb, { workspaceId, ...input });
      return isErr(response.body) ? { ok: false, error: response.body } : { ok: true, body: response.body };
    },
    [client, workspaceId],
  );

  /** More time: the agreed day beside the invoice, or back to the day it prints. */
  const extend = useCallback((documentId: string, newDueDate: string | null) => call('extend_invoice_due_date', { documentId, ...(newDueDate === null ? { takeBack: true } : { newDueDate }), idempotencyKey: key() }), [call]);

  /** The payments that stand on one invoice, newest first. */
  const paymentsOn = useCallback(
    async (documentId: string): Promise<PaymentOnInvoice[] | null> => {
      const found = await call('list_payments', { documentId });
      if (!found.ok || !Array.isArray(found.body.payments)) return null;
      const out: PaymentOnInvoice[] = [];
      for (const p of found.body.payments as Record<string, unknown>[]) {
        if (p.status === 'reversed' || !Array.isArray(p.allocations)) continue;
        for (const a of p.allocations as Record<string, unknown>[]) {
          const amountMinor = int(a.amountMinor);
          if (a.targetKind !== 'document' || a.targetId !== documentId || a.released === true || amountMinor === null || amountMinor <= 0) continue;
          const [paymentId, allocationId, date] = [text(p.id), text(a.id), text(p.date)];
          if (paymentId !== null && allocationId !== null && date !== null) out.push({ paymentId, allocationId, date, amountMinor, paymentAmountMinor: int(a.paymentAmountMinor) });
        }
      }
      return out.sort((a, b) => b.date.localeCompare(a.date));
    },
    [call],
  );
  const release = useCallback((allocationId: string, reason: string) => call('release_payment_allocation', { allocationId, intent: PAYMENT_INTENT.release, ...(reason.trim() === '' ? {} : { reason: reason.trim() }), idempotencyKey: key() }), [call]);
  /** The way back of a release: the same money on the same invoice again. A payment in another currency names what it took of the payment too, or the engine cannot know the rate that stood. */
  const assignAgain = useCallback((p: PaymentOnInvoice, documentId: string) => call('allocate_payment', allocatePaymentRequest({ workspaceId, paymentId: p.paymentId, allocations: [{ documentId, amountMinor: p.amountMinor, ...(p.paymentAmountMinor !== null && p.paymentAmountMinor !== p.amountMinor ? { paymentAmountMinor: p.paymentAmountMinor } : {}) }], idempotencyKey: key() })), [call, workspaceId]);

  const heldOn = useCallback(
    async (documentId: string): Promise<{ records: HeldRecord[]; reasons: string[]; openMinor: number | null } | null> => {
      const found = await call('list_held_back', { documentId, state: 'open' });
      if (!found.ok || !Array.isArray(found.body.heldBack)) return null;
      const records = (found.body.heldBack as Record<string, unknown>[]).flatMap((r): HeldRecord[] => {
        const [heldBackId, amountMinor, standingMinor, reasonCode] = [text(r.heldBackId), int(r.amountMinor), int(r.standingMinor), text(r.reasonCode)];
        return heldBackId === null || amountMinor === null || standingMinor === null || reasonCode === null ? [] : [{ heldBackId, amountMinor, standingMinor, reasonCode }];
      });
      const reasons = Array.isArray(found.body.reasons) ? (found.body.reasons as unknown[]).flatMap((r) => (typeof r === 'string' ? [r] : typeof (r as { code?: unknown } | null)?.code === 'string' ? [(r as { code: string }).code] : [])) : [];
      return { records, reasons, openMinor: int(found.body.openMinor) };
    },
    [call],
  );
  const hold = useCallback((documentId: string, amountMinor: number, reasonCode: string) => call('record_held_back', { documentId, amountMinor, reasonCode, idempotencyKey: key() }), [call]);
  /** Change an open note: its amount, its reason, or both in one call. */
  const holdChange = useCallback((heldBackId: string, fields: { amountMinor?: number; reasonCode?: string }) => call('record_held_back', { heldBackId, ...fields, idempotencyKey: key() }), [call]);
  /** The note is done, or was noted by mistake: taken back. The note and its taking back both stay on record. */
  const withdraw = useCallback((heldBackId: string) => call('settle_held_back', { heldBackId, outcome: 'withdrawn', idempotencyKey: key() }), [call]);
  const reopen = useCallback((heldBackId: string) => call('record_held_back', { heldBackId, reopen: true, idempotencyKey: key() }), [call]);

  /** What stands about a customer: block, pause, limit, what they owe and have on order, and who pays. */
  const standingOf = useCallback(
    async (contactId: string): Promise<Standing | null> => {
      const [standing, exposure, contact] = await Promise.all([call('contacts_standing', { contactId }), call('contacts_exposure', { contactId }), call('get_contact', { contactId })]);
      if (!standing.ok) return null;
      const s = standing.body;
      const block = s.block as { scope?: unknown; reason?: unknown } | null | undefined;
      const state = s.state === 'blocked' || s.state === 'inactive' || s.state === 'paused' ? s.state : 'active';
      const waiting = s.limitWaiting as { limitMinor?: unknown } | null | undefined;
      const person = contact.ok ? ((contact.body.contact ?? contact.body) as Record<string, unknown>) : null;
      const head = contact.ok ? ((contact.body.headOffice ?? person?.headOffice) as { contactId?: unknown; name?: unknown; pays?: unknown } | null | undefined) : null;
      return {
        state,
        blockScope: text(block?.scope),
        blockReason: text(block?.reason),
        pausedFrom: text(s.pausedFrom),
        pausedTo: text(s.pausedTo),
        activeUntil: text(s.activeUntil),
        creditLimitMinor: int(s.creditLimitMinor),
        limitWaitingMinor: waiting == null ? undefined : int(waiting.limitMinor),
        exposureMinor: exposure.ok && exposure.body.complete !== false ? int(exposure.body.totalMinor) : null,
        headOffice: head != null && typeof head.contactId === 'string' ? { contactId: head.contactId, name: text(head.name) ?? '', pays: head.pays === true } : null,
        company: person === null ? null : person.kind === 'company',
      };
    },
    [call],
  );
  const setStanding = useCallback((contactId: string, fields: { blockScope?: string | null; blockReason?: string | null; pausedFrom?: string | null; pausedTo?: string | null }) => call('contacts_set_standing', { contactId, ...fields, idempotencyKey: key() }), [call]);
  const setLimit = useCallback((contactId: string, limitMinor: number | null) => call('contacts_set_credit_limit', { contactId, limitMinor, idempotencyKey: key() }), [call]);
  const setHeadOffice = useCallback((contactId: string, headOfficeId: string | null, pays = true) => call('contacts_set_head_office', { contactId, headOfficeId, ...(headOfficeId === null ? {} : { headOfficePays: pays }), idempotencyKey: key() }), [call]);
  /** The companies a customer can belong to. */
  const companies = useCallback(
    async (): Promise<{ id: string; name: string }[] | null> => {
      const found = await call('list_contacts', {});
      if (!found.ok || !Array.isArray(found.body.contacts)) return null;
      return (found.body.contacts as Record<string, unknown>[]).flatMap((c) => (c.kind === 'company' && typeof c.id === 'string' && typeof c.name === 'string' ? [{ id: c.id, name: c.name }] : [])).sort((a, b) => a.name.localeCompare(b.name, locale));
    },
    [call, locale],
  );

  return { extend, paymentsOn, release, assignAgain, heldOn, hold, holdChange, withdraw, reopen, standingOf, setStanding, setLimit, setHeadOffice, companies };
}

export type ChangeActs = ReturnType<typeof useChangeActs>;
