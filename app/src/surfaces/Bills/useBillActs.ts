/**
 * The two acts on ticked bills: book the drafts, and put open bills into a payment run (one per currency).
 *
 * WHAT WAS SEEN IS WHAT HAPPENS. A draft is booked with the stamp of the bill on the page, so a draft changed meanwhile is
 * refused; an open bill goes into a run only while it is open with the amount shown. Every complete bill is done. A refused one
 * is named with its cause, above the list, on its row and in the message, and loses its tick: pressing again would change
 * nothing.
 *
 * A LOST ANSWER SAYS NOTHING ABOUT WHAT HAPPENED. The same request goes out once more under its key, and the engine answers
 * with what it did the first time. Without an answer again, the page says that it does not know, never that nothing changed.
 *
 * A run made here is a draft: no file and no payment leaves, and «Rückgängig» discards it.
 */
import { useCallback, useRef, useState } from 'react';

import { formatMoney, useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { refusalText } from '../../components/states';
import type { ToastState } from '../Agent/DecisionToast';
import { asArray, defaultDebitAccountId, dueNowMinor, runRefusalOf, type BatchView, type DebtorAccountOption, type PayableItem } from '../CreditorPayments/model';
import { notDraftedKey } from '../CreditorPayments/planning-model';
import { payErrorMessage } from '../CreditorPayments/runFile';
import type { VendorBill } from './model';

/** A ticked bill the act did not take, and why. */
export interface LeftBill {
  bill: VendorBill;
  why: string;
  /** Nothing was asked for yet (the bills could not be read): it stays ticked. */
  again?: boolean;
  /** Asked for, and no answer came: nobody here knows whether it happened. */
  unknown?: boolean;
}

export interface Left {
  act: 'post' | 'pay';
  bills: LeftBill[];
}

/** «1 Rechnung nicht gebucht, bei 1 Rechnung fehlt die Antwort»: a lost answer is never counted as a refusal. */
export function leftText(t: ReturnType<typeof useT>, { act, bills }: Left, short = false): string {
  const unknown = bills.filter((l) => l.unknown === true).length;
  const some = bills.length - unknown;
  if (short) return [...(some === 0 ? [] : [t(`bills.work.short.${act}`, { n: some })]), ...(unknown === 0 ? [] : [t('bills.work.short.unknown', { n: unknown })])].join(', ');
  const say = (what: string, n: number) => (n === 0 ? [] : [t(`bills.work.left.${what}${n === 1 ? 'One' : ''}`, { n })]);
  const text = [...say(act, some), ...say('unknown', unknown)].join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a run made here pays of a bill: all that is open, of a bill in parts (D342) the parts due by today, else the next one. */
export const askedMinor = (bill: VendorBill): number => dueNowMinor({ amountMinor: bill.openMinor, parts: (bill.parts ?? []).filter((p) => p.openMinor > 0) }, bookToday());

/** What the ticked bills ask for, one amount per currency. */
export function openByCurrency(bills: readonly VendorBill[]): [currency: string, minor: number][] {
  const sums = new Map<string, number>();
  for (const b of bills) sums.set(b.currency, (sums.get(b.currency) ?? 0) + askedMinor(b));
  return [...sums];
}
export const amountsText = (sums: readonly (readonly [string, number])[]): string => sums.map(([currency, minor]) => formatMoney(minor, currency).replace(' ', '\u00a0')).join(' + ');

/** Why a run made here is not taken back. */
function undoRefusal(t: ReturnType<typeof useT>, refusal: Err): string {
  // Somebody took a bill out of it meanwhile: the rest stands in a run of its own.
  if (refusal.error === 'already_discarded') return t('bills.work.undoGone');
  return refusal.error === 'confirmation_required' ? t('bills.work.undoFile') : payErrorMessage(t, refusal);
}

type Client = ReturnType<typeof useClient>;

/** One write; after a lost answer once more under the same key, which books or makes nothing twice. */
async function askTwice(client: Client, action: 'post_vendor_bill' | 'discard_payment_batch' | 'create_payment_batch', input: Record<string, unknown>): Promise<{ body: Awaited<ReturnType<Client['call']>>['body']; lost: boolean }> {
  for (let turn = 1; ; turn += 1) {
    const { status, body } = await client.call(action, input);
    const lost = isErr(body) && (body.error === 'transport_error' || status >= 500);
    if (!lost || turn === 2) return { body, lost };
  }
}

export function useBillActs(workspaceId: string, onChanged: () => void, phone = false) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState<Left | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const seq = useRef(0);
  const running = useRef(false);
  const say = useCallback((next: Omit<ToastState, 'id'>) => setToast({ id: (seq.current += 1), ...next }), []);

  /** The message after an act counts what it left out too: on a phone, where it is short, nothing else may be in view. */
  const told = useCallback(
    (which: Left['act'], done: string, bills: LeftBill[]): Pick<ToastState, 'tone' | 'message'> =>
      bills.length === 0 ? { tone: 'success', message: done } : { tone: 'warn', message: t('bills.work.doneAndLeft', { done, left: leftText(t, { act: which, bills }, phone) }) },
    [t, phone],
  );

  /**
   * One key per question, held while its answer is out: a press after a lost answer repeats that write, and a definite answer
   * retires the key.
   */
  const keys = useRef(new Map<string, string>());
  const once = useCallback(
    async (action: 'post_vendor_bill' | 'discard_payment_batch', input: Record<string, unknown>) => {
      const question = JSON.stringify([action, input]);
      const idempotencyKey = keys.current.get(question) ?? crypto.randomUUID();
      keys.current.set(question, idempotencyKey);
      const answer = await askTwice(client, action, { ...input, workspaceId, idempotencyKey });
      if (!answer.lost) keys.current.delete(question);
      return answer;
    },
    [client, workspaceId],
  );

  /** One act at a time; what it leaves is told, and the page reads again whatever came of it. */
  const act = useCallback(
    async (which: Left['act'], work: () => Promise<LeftBill[]>): Promise<string[]> => {
      if (running.current) return [];
      running.current = true;
      setBusy(true);
      setLeft(null);
      setToast(null);
      const bills = await work().finally(() => {
        running.current = false;
        setBusy(false);
      });
      setLeft(bills.length === 0 ? null : { act: which, bills });
      onChanged();
      return bills.filter((l) => l.again === true).map((l) => l.bill.id);
    },
    [onChanged],
  );

  const post = useCallback(
    (bills: readonly VendorBill[]) =>
      act('post', async () => {
        const kept: LeftBill[] = [];
        let booked = 0;
        for (const bill of bills) {
          // Two bills with one number are looked at one by one, never booked in passing.
          if (bill.work?.sameNumber != null) {
            kept.push({ bill, why: t('bills.work.twinWhy', { number: bill.work.sameNumber.vendorReference ?? '' }) });
            continue;
          }
          const { body, lost } = await once('post_vendor_bill', { vendorBillId: bill.id, ...(typeof bill.approvalFingerprint === 'string' ? { expectedFingerprint: bill.approvalFingerprint } : {}) });
          if (isErr(body)) kept.push({ bill, why: lost ? t('bills.work.noAnswer.post') : body.error === 'approval_version_mismatch' ? t('bills.error.approvalVersionMismatch') : refusalText(t, body), unknown: lost });
          else booked += 1;
        }
        if (booked > 0) say(told('post', t(booked === 1 ? 'bills.work.bookedOne' : 'bills.work.booked', { n: booked }), kept));
        return kept;
      }),
    [act, once, say, t, told],
  );

  const discard = useCallback(
    async (runs: readonly BatchView[]) => {
      let failure: string | null = null;
      let gone = 0;
      for (const run of runs) {
        const { body, lost } = await once('discard_payment_batch', { batchId: run.id });
        if (isErr(body)) failure = lost ? t('bills.work.noAnswer.undo') : undoRefusal(t, body);
        else gone += 1;
      }
      say(failure === null ? { tone: 'success', message: t(runs.length > 1 ? 'bills.work.undoneRuns' : 'bills.work.undone') } : { tone: 'warn', message: gone === 0 ? failure : t('bills.work.undonePart', { n: gone, of: runs.length, why: failure }) });
      onChanged();
    },
    [once, onChanged, say, t],
  );

  const prepare = useCallback(
    (bills: readonly VendorBill[]) =>
      act('pay', async () => {
        const [payable, accounts] = await Promise.all([client.call('list_payable', { workspaceId }), client.call('list_bank_accounts', { workspaceId })]);
        const unread = isErr(payable.body) ? payable.body : isErr(accounts.body) ? accounts.body : null;
        if (unread !== null) return bills.map((bill) => ({ bill, why: refusalText(t, unread), again: unread.error === 'transport_error' }));

        const items = new Map(asArray<PayableItem>((payable.body as { items?: unknown }).items).map((i) => [i.billId, i]));
        const from = asArray<DebtorAccountOption>((accounts.body as { bankAccounts?: unknown }).bankAccounts);
        const kept: LeftBill[] = [];
        const ready = new Map<string, VendorBill[]>();
        for (const bill of bills) {
          const item = items.get(bill.id);
          const refusal = item === undefined ? 'no_longer_open' : runRefusalOf(item);
          if (refusal !== null) kept.push({ bill, why: refusal === 'unsupported_currency' ? t('bills.work.noFile', { currency: bill.currency }) : t(notDraftedKey({ reason: refusal })) });
          else if (item?.amountMinor !== bill.openMinor) kept.push({ bill, why: t('bills.work.amountMoved', { amount: formatMoney(item?.amountMinor ?? 0, bill.currency) }) });
          else if (defaultDebitAccountId(from, bill.currency) === '') kept.push({ bill, why: t('bills.work.noAccount', { currency: bill.currency }) });
          else ready.set(bill.currency, [...(ready.get(bill.currency) ?? []), bill]);
        }

        const runs: BatchView[] = [];
        const paidFrom: string[] = [];
        for (const [currency, all] of ready) {
          const bankAccountId = defaultDebitAccountId(from, currency);
          for (let mine = all; mine.length > 0; ) {
            // A new key per run: these bills were read as in no run just now, and the engine refuses a bill twice in a live
            // one. A key kept from an earlier press would answer with that run even after somebody discarded it. The amount goes
            // along: what is open by then never makes the payment larger than what was seen.
            const { body, lost } = await askTwice(client, 'create_payment_batch', { workspaceId, bankAccountId, items: mine.map((b) => ({ vendorBillId: b.id, amountMinor: askedMinor(b) })), executionDate: bookToday(), idempotencyKey: crypto.randomUUID() });
            if (!isErr(body)) {
              runs.push((body as unknown as { batch: BatchView }).batch);
              paidFrom.push(from.find((a) => a.id === bankAccountId)?.name ?? '');
              break;
            }
            // The refusal names its bill: that one stays out, the others go on.
            const named = lost ? undefined : mine.find((b) => b.id === body.vendorBillId);
            const why = lost ? t('bills.work.noAnswer.pay') : payErrorMessage(t, body);
            kept.push(...(named === undefined ? mine : [named]).map((bill) => ({ bill, why, unknown: lost })));
            mine = named === undefined ? [] : mine.filter((b) => b !== named);
          }
        }
        if (runs.length > 0) {
          const lines = runs.flatMap((r) => r.items);
          const sums = new Map<string, number>();
          for (const line of lines) sums.set(line.currency, (sums.get(line.currency) ?? 0) + line.amountMinor);
          say({
            ...told('pay', t(`bills.work.${phone ? 'short.' : ''}${runs.length > 1 ? 'preparedRuns' : lines.length === 1 ? 'preparedOne' : 'prepared'}`, { runs: runs.length, n: lines.length, amount: amountsText([...sums]), account: paidFrom.filter((name) => name !== '').join(', ') }), kept),
            undo: { label: t('bills.work.undo'), run: () => void discard(runs) },
          });
        }
        return kept;
      }),
    [act, client, discard, phone, say, t, told, workspaceId],
  );

  return { busy, left, forget: () => setLeft(null), toast, quiet: () => setToast(null), post, prepare };
}
