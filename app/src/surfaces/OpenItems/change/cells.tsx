/**
 * The values of an open invoice that are changed where they stand (the owner's pick «In der Tabelle», 25.12.2026; stories
 * O1 to O3 of `docs/ux/offene-posten-3-frame.md`): the due day, the payments on it, and what the customer held back.
 *
 * Every list is one choice per line with what follows from it at the right; a choice is stored at once and the toast
 * takes it back. Words, order, ticks and glyphs are those of the picked page (`docs/planning/artifacts/offene-posten-3-options.html`, view `grid`). The engine decides: a refusal stands in the list in its own words and nothing is shown as changed.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n } from '../../../i18n';
import { addDays } from '../../../lib/bookDay';
import { CAP, useCan } from '../../../lib/capabilities';
import { ChoiceAmount } from '../../../components/ChoiceAmount';
import { ChoiceCard, ChoiceCell, type Choice } from '../../../components/ChoiceCell';
import { ChoiceDay } from '../../../components/ChoiceDay';
import { IconButton } from '../../../components/IconButton';
import { ClockGlyph, FileGlyph, UndoGlyph } from '../../../components/icons';
import { HandGlyph } from '../../../components/icons/marks';
import { OverflowMenu } from '../../../components/OverflowMenu';
import { Tooltip } from '../../../components/Tooltip';
import type { Err } from '../../../lib/client';
import type { OpenItem } from '../model';
import { todayIso } from '../model';
import { amountText } from '../paySelection';
import { refusalWords, type HeldRecord, type PaymentOnInvoice } from './acts';
import { useChanges } from './Changes';
import { DEFAULT_OFFERS } from './offers';

/** One store at a time, and what the engine said to the last one. */
function useStore(of: Parameters<typeof refusalWords>[2]) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const running = useRef(false);
  const run = useCallback(
    async <A extends { ok: boolean; error?: Err }>(send: () => Promise<A>): Promise<A | null> => {
      if (running.current) return null;
      running.current = true;
      setBusy(true);
      setRefusal(null);
      const answer = await send();
      running.current = false;
      setBusy(false);
      if (!answer.ok && answer.error !== undefined) setRefusal(refusalWords(t, locale, of, answer.error));
      return answer;
    },
    [t, locale, of],
  );
  return { busy, refusal, run, forget: useCallback(() => setRefusal(null), []) };
}

/** May this invoice get more time: an invoice with a printed due day and something to pay. */
const hasDueDay = (i: OpenItem): boolean => i.kind === 'document' && i.documentId !== null && i.originalDueDate != null && i.dueDate !== null && i.openMinor - i.creditedOpenMinor > 0;

/** «Fällig»: the day the invoice counts from. With more time the clock stands beside it, and the day it prints on hover. */
export function DueCell({ item }: { item: OpenItem }) {
  const { t } = useI18n();
  const changes = useChanges();
  const may = useCan(CAP.dun);
  const moreDays = changes?.offers.moreDays ?? DEFAULT_OFFERS.moreDays;
  const open = useState(false);
  const store = useStore('due');
  if (item.dueDate === null) return null;
  const printed = item.originalDueDate ?? null;
  const extended = printed !== null && item.dueDate !== printed;
  const printedWords = printed === null ? '' : t('openItems.change.due.printed', { date: formatDate(printed) });
  if (changes === null || !may || !hasDueDay(item) || printed === null) {
    return (
      <span className="oi-change-due">
        {formatDate(item.dueDate)}
        {extended && (
          <Tooltip content={printedWords}>
            <span className="oi-change-mark" tabIndex={0} aria-label={printedWords}><ClockGlyph size={16} /></span>
          </Tooltip>
        )}
      </span>
    );
  }

  const documentId = item.documentId as string;
  const before = item.dueDate;
  const set = async (day: string | null) => {
    if (day === before || (day === null && !extended)) return open[1](false);
    const answer = await store.run(() => changes.acts.extend(documentId, day));
    if (answer === null || !answer.ok) return;
    open[1](false);
    changes.changed(day === null ? t('openItems.change.due.back') : t('openItems.change.due.stored', { date: formatDate(day) }), {
      of: 'due',
      run: () => changes.acts.extend(documentId, before === printed ? null : before),
    });
  };
  const today = todayIso();
  const days = moreDays.map((n) => ({ n, day: addDays(today, n) })).filter((d) => d.day > printed);
  const choices: Choice[] = [
    { key: 'printed', label: t('openItems.change.due.asPrinted'), end: formatDate(printed), checked: !extended, onPick: () => void set(null) },
    ...days.map((d) => ({ key: String(d.n), label: t('openItems.change.due.inDays', { n: d.n }), end: formatDate(d.day), checked: item.dueDate === d.day, onPick: () => void set(d.day) })),
  ];
  const other = extended && !days.some((d) => d.day === item.dueDate) ? item.dueDate : null;
  return (
    <ChoiceCell
      label={t('openItems.change.due.label', { number: item.number ?? '' })}
      value={<>{formatDate(item.dueDate)}{extended && <ClockGlyph size={16} />}</>}
      tip={extended ? printedWords : t('openItems.change.due.tip')}
      choices={choices}
      openState={open}
      onOpenChange={store.forget}
      busy={store.busy}
      refusal={store.refusal}
      typed={() => (
        <ChoiceDay label={t('openItems.change.due.otherDay')} start={other} after={printed} disabled={store.busy} onBad={(why, typed) => changes.tell(why === 'no_day' ? t('openItems.change.due.noDay', { typed }) : t('openItems.change.due.afterPrinted'))} onStore={(day) => void set(day)} />
      )}
    />
  );
}

/** «Bezahlt»: the payments on the invoice, each with the act that takes it off again. The money then waits as credit. */
export function PaidCell({ item, full = false }: { item: OpenItem; /** With its currency, where no head names it (the phone). */ full?: boolean }) {
  const { t } = useI18n();
  const changes = useChanges();
  const [mayPay, mayPost] = [useCan(CAP.pay), useCan(CAP.post)];
  const may = mayPay && mayPost;
  const open = useState(false);
  const store = useStore('release');
  const [payments, setPayments] = useState<PaymentOnInvoice[] | null | 'failed'>(null);
  const [asks, setAsks] = useState<PaymentOnInvoice | null>(null);
  const [reason, setReason] = useState('');
  const documentId = item.documentId;
  const shown = open[0];
  const acts = changes?.acts;
  useEffect(() => {
    if (!shown || acts === undefined || documentId === null) return undefined;
    let live = true;
    setPayments(null);
    setAsks(null);
    setReason('');
    void acts.paymentsOn(documentId).then((found) => { if (live) setPayments(found ?? 'failed'); });
    return () => { live = false; };
  }, [shown, acts, documentId]);
  if (item.paidMinor === 0) return null;
  const figure = full ? formatMoney(item.paidMinor, item.currency) : amountText(item.paidMinor);
  if (changes === null || !may || documentId === null || item.kind !== 'document') return <span className="t-num">{figure}</span>;

  const takeOff = async (p: PaymentOnInvoice, why: string) => {
    const answer = await store.run(() => changes.acts.release(p.allocationId, why));
    if (answer === null) return;
    if (!answer.ok) {
      if (answer.error.error === 'reason_required') setAsks(p);
      return;
    }
    open[1](false);
    changes.changed(t('openItems.change.paid.released', { amount: formatMoney(p.amountMinor, item.currency) }), { of: 'release', run: () => changes.acts.assignAgain(p, documentId) });
  };
  const line = (p: PaymentOnInvoice): ReactNode => (
    <div key={p.allocationId} className="oi-change-payment">
      <span className="t-num">{formatDate(p.date)}</span>
      <b className="t-num">{formatMoney(p.amountMinor, item.currency)}</b>
      <IconButton icon="unlink" small name={t('openItems.change.paid.release')} context={t('openItems.change.paid.releaseOf', { date: formatDate(p.date) })} disabled={store.busy} onClick={() => void takeOff(p, '')} />
    </div>
  );
  return (
    <ChoiceCell
      label={t('openItems.change.paid.label', { number: item.number ?? '' })}
      value={figure}
      tip={t('openItems.change.paid.tip')}
      numeric
      choices={[]}
      openState={open}
      onOpenChange={store.forget}
      busy={store.busy}
      refusal={asks !== null ? null : store.refusal}
      typed={() => (
        <div className="oi-change-payments">
          {payments === null ? (
            <span className="oi-dim" role="status">{t('openItems.loading')}</span>
          ) : payments === 'failed' ? (
            <span role="alert">{t('openItems.change.refused.other')}</span>
          ) : payments.length === 0 ? (
            <span className="oi-dim">{t('openItems.change.paid.none')}</span>
          ) : asks !== null ? (
            <form className="oi-change-reason" onSubmit={(event) => { event.preventDefault(); if (reason.trim() !== '') void takeOff(asks, reason); }}>
              <label htmlFor="oi-release-reason">{t('openItems.change.paid.reason', { date: formatDate(asks.date) })}</label>
              <input id="oi-release-reason" className="field" data-begin autoFocus maxLength={500} value={reason} disabled={store.busy} onChange={(event) => setReason(event.target.value)} />
            </form>
          ) : (
            payments.map(line)
          )}
        </div>
      )}
    />
  );
}

/** The word for a reason: the company's own code reads as it was typed. */
export function reasonWord(t: (key: string) => string, code: string): string {
  const key = `openItems.change.held.reasons.${code}`;
  const word = t(key);
  return word === key ? code : word;
}

/**
 * What the customer held back of one invoice, as one list for both of its places (the value in «Zurückbehalten» and
 * «Betrag zurückbehalten» behind the three dots): the amount first, then the reasons with the one in force ticked, and
 * «Erledigt» once something is noted. A reason on a new invoice notes the amount typed; on a note it changes the note.
 * «Erledigt» takes the note back (`withdrawn`): nothing is booked by it, and the note stays on record.
 */
function useHeld(item: OpenItem, shown: boolean, close: () => void, atRest: boolean) {
  const { t } = useI18n();
  const changes = useChanges();
  const store = useStore('held');
  const [found, setFound] = useState<{ records: HeldRecord[]; reasons: string[] } | null>(null);
  /** What stands in the field: null untouched, -1 emptied, NaN unreadable. */
  const [typed, setTyped] = useState<number | null>(null);
  /** More than is open: the field says so with its edge until something else is typed. */
  const [over, setOver] = useState(false);
  const field = useRef<HTMLInputElement | null>(null);
  const documentId = item.kind === 'document' ? item.documentId : null;
  const acts = changes?.acts;
  const wanted = shown || atRest;
  const heldNow = item.heldBackMinor ?? 0;
  useEffect(() => {
    if (!wanted || acts === undefined || documentId === null) return undefined;
    let live = true;
    void acts.heldOn(documentId).then((got) => { if (live) setFound({ records: got?.records ?? [], reasons: got?.reasons ?? [] }); });
    return () => { live = false; };
  }, [wanted, shown, acts, documentId, heldNow]);
  useEffect(() => {
    setTyped(null);
    setOver(false);
  }, [shown]);

  const records = found?.records ?? [];
  const one = records.length === 1 ? records[0]! : null;
  const none = found !== null && records.length === 0;
  const openMinor = item.openMinor - item.creditedOpenMinor - item.dunningFeeMinor;
  // The page's own first figure: what is open once a part was paid, else nothing, and the amount is typed first.
  const start = one !== null ? one.amountMinor : none && item.paidMinor > 0 ? openMinor : null;
  const stored = (minor: number, code: string) => t('openItems.change.held.stored', { amount: formatMoney(minor, item.currency), reason: reasonWord(t, code) });
  const amountNow = (): number | null | 'bad' => (typed === null ? start : typed === -1 ? null : Number.isNaN(typed) ? 'bad' : typed);
  const unreadable = () => {
    changes?.tell(t('openItems.change.held.noAmount', { typed: field.current?.value.trim() ?? '' }));
    field.current?.focus();
  };
  const tooMuch = (amount: number): boolean => {
    if (amount <= openMinor) return false;
    setOver(true);
    changes?.tell(t('openItems.change.held.most', { amount: formatMoney(openMinor, item.currency) }));
    return true;
  };

  const pick = async (code: string) => {
    if (changes === null || documentId === null) return;
    const amount = amountNow();
    if (amount === 'bad') return unreadable();
    if (one !== null) {
      const minor = amount ?? one.amountMinor;
      if (code === one.reasonCode && minor === one.amountMinor) return close();
      if (minor !== one.amountMinor && tooMuch(minor)) return;
      const answer = await store.run(() => changes.acts.holdChange(one.heldBackId, { ...(minor === one.amountMinor ? {} : { amountMinor: minor }), ...(code === one.reasonCode ? {} : { reasonCode: code }) }));
      if (answer === null || !answer.ok) return;
      close();
      return changes.changed(stored(minor, code), { of: 'held', run: () => changes.acts.holdChange(one.heldBackId, { amountMinor: one.amountMinor, reasonCode: one.reasonCode }) });
    }
    if (amount === null) {
      changes.tell(t('openItems.change.held.first'));
      return field.current?.focus();
    }
    if (tooMuch(amount)) return;
    const answer = await store.run(() => changes.acts.hold(documentId, amount, code));
    if (answer === null || !answer.ok) return;
    const noted = (answer.body.heldBack as { heldBackId?: unknown } | undefined)?.heldBackId;
    close();
    changes.changed(stored(amount, code), typeof noted === 'string' ? { of: 'held', run: () => changes.acts.withdraw(noted) } : undefined);
  };
  /** The field of a note is left, or Enter: its amount alone. */
  const enter = async () => {
    const amount = amountNow();
    if (changes === null || amount === 'bad' || amount === null || amount === start || tooMuch(amount) || one === null) return;
    const answer = await store.run(() => changes.acts.holdChange(one.heldBackId, { amountMinor: amount }));
    if (answer === null || !answer.ok) return;
    close();
    changes.changed(stored(amount, one.reasonCode), { of: 'held', run: () => changes.acts.holdChange(one.heldBackId, { amountMinor: one.amountMinor }) });
  };
  const done = async () => {
    if (changes === null || records.length === 0) return;
    // The notes really taken back: when a later one is refused, the earlier ones are still said and can still be put back.
    const ended: HeldRecord[] = [];
    const answer = await store.run(async () => {
      for (const r of records) {
        const each = await changes.acts.withdraw(r.heldBackId);
        if (!each.ok) return each;
        ended.push(r);
      }
      return { ok: true as const, body: {} };
    });
    if (ended.length === 0) return;
    if (answer !== null && answer.ok) close();
    changes.changed(t('openItems.change.held.doneStored'), {
      of: 'held',
      run: async () => {
        for (const r of ended) {
          const each = await changes.acts.reopen(r.heldBackId);
          if (!each.ok) return each;
        }
        return { ok: true, body: {} };
      },
    });
  };

  const codes = one !== null && !found!.reasons.includes(one.reasonCode) ? [...found!.reasons, one.reasonCode] : (found?.reasons ?? []);
  const choices: Choice[] = [
    ...(one !== null || none ? codes.map((code) => ({ key: code, label: reasonWord(t, code), ...(one === null ? {} : { checked: code === one.reasonCode }), onPick: () => void pick(code) })) : []),
    ...(records.length > 0 ? [{ key: 'done', label: t('openItems.change.held.done'), glyph: <UndoGlyph size={16} />, rule: one !== null, onPick: () => void done() }] : []),
  ];
  const typedField =
    one !== null || none
      ? () => (
          <ChoiceAmount key={one?.heldBackId ?? 'new'} label={t('openItems.change.held.amount')} currency={item.currency} start={start} disabled={store.busy} live refused={over} onEdit={() => setOver(false)} inputRef={field} onBad={(what) => changes?.tell(t('openItems.change.held.noAmount', { typed: what }))} onDone={() => void enter()} onStore={setTyped} />
        )
      : undefined;
  return {
    choices,
    typed: typedField,
    busy: store.busy || (shown && found === null),
    refusal: store.refusal,
    forget: store.forget,
    /** The reasons in force, for the value at rest. */
    reasons: records.map((r) => reasonWord(t, r.reasonCode)).filter((word, at, all) => all.indexOf(word) === at).join(', '),
    openMinor,
  };
}

/** «Zurückbehalten»: what the customer held back. Its reason on hover; the list changes the amount or the reason, or ends the note. */
export function HeldCell({ item, full = false }: { item: OpenItem; full?: boolean }) {
  const { t } = useI18n();
  const changes = useChanges();
  const may = useCan(CAP.dun);
  const open = useState(false);
  const amount = item.heldBackMinor ?? 0;
  const editable = changes !== null && may && item.documentId !== null && amount !== 0;
  const held = useHeld(item, open[0], () => open[1](false), editable);
  if (amount === 0) return null;
  const figure = full ? formatMoney(amount, item.currency) : amountText(amount);
  if (!editable) return <span className="t-num">{figure}</span>;
  return (
    <ChoiceCell
      label={t('openItems.change.held.label', { number: item.number ?? '' })}
      value={figure}
      tip={held.reasons}
      numeric
      openState={open}
      onOpenChange={held.forget}
      busy={held.busy}
      refusal={held.refusal}
      choices={held.choices}
      typed={held.typed}
      typedFirst
    />
  );
}

/** The three dots of an invoice: what is rare. «Betrag zurückbehalten» opens its list right there. */
export function InvoiceMenu({ item, onOpenInvoice }: { item: OpenItem; onOpenInvoice: () => void }) {
  const { t } = useI18n();
  const changes = useChanges();
  const may = useCan(CAP.dun);
  const [mayPay, mayPost] = [useCan(CAP.pay), useCan(CAP.post)];
  const anchor = useRef<HTMLSpanElement | null>(null);
  const [holding, setHolding] = useState(false);
  const held = useHeld(item, holding, () => setHolding(false), false);
  // An amount stored on leaving and then refused: the list comes back with the words.
  useEffect(() => {
    if (held.refusal !== null) setHolding(true);
  }, [held.refusal]);
  if (item.documentId === null || item.kind !== 'document') return null;
  // Who may change nothing on a row has no three dots on it: the number itself opens the invoice.
  if (!may && !(mayPay && mayPost)) return null;
  // Offered where the engine takes it: something is open on the invoice itself, or a note stands that can be changed.
  const canHold = changes !== null && may && (held.openMinor > 0 || (item.heldBackMinor ?? 0) > 0);
  return (
    <span ref={anchor} className="oi-change-menu">
      <OverflowMenu
        label={t('openItems.change.more', { number: item.number ?? '' })}
        dense
        align="start"
        items={[
          ...(canHold ? [{ key: 'hold', label: t('openItems.change.held.act'), glyph: <HandGlyph size={16} />, onSelect: () => { held.forget(); setHolding(true); } }] : []),
          { key: 'open', label: t('openItems.change.openInvoice'), glyph: <FileGlyph size={16} />, onSelect: onOpenInvoice },
        ]}
      />
      <ChoiceCard
        open={holding}
        anchorRef={anchor}
        label={t('openItems.change.held.act')}
        busy={held.busy}
        refusal={held.refusal}
        choices={held.choices}
        typedFirst
        typed={held.typed}
        onClose={() => setHolding(false)}
      />
    </span>
  );
}
