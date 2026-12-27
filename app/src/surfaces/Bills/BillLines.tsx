/**
 * ONE BILL, OPENED, AS LINES (D362, the owner's pick of 24.12.2026 «Lines on the list's columns»; `payables.row_open`):
 * the opened row of an open bill holds exactly the lines of the picked page, on the columns of the list.
 *
 *   Zahlung       account            date        amount   «Zahlung buchen»
 *                 Wir schulden danach            amount
 *   Gutschrift    its text           its date    amount   «Verrechnen»
 *   Beleg         the file           its date             «Ansehen»
 *
 * After a press the line says so in its place: «gebucht» or «zugewiesen», with «Rückgängig».
 *
 * A BILL THAT IS NOT SIMPLY OPEN (`payables.row_states`, the pick of 26.12.2026): a draft, a hold, a payment run or a storno
 * is ONE STATE LINE with the act that ends it (`BillStateLine`), and the lines above stand again once it is ended. The
 * value `panel` opens such a bill as the overview it had before (`BillPanel`).
 *
 * WHERE THE OTHER ACTS STAND (`payables.row_acts`): with `run_and_menu` the payment run is a line, «Einplanen», and the rest
 * is behind the three dots of the bill's row in the list (`billRow`); the press there arrives here as `asked`. With
 * `document_line` a pencil and a menu stand on the Beleg line.
 *
 * EVERY FIGURE IS THE ENGINE'S and every write is a verb that existed before this form, called as it is:
 * `preview_payment` and `record_payment { direction: 'outgoing' }` for the payment (the shared `PayLine`),
 * `apply_vendor_credit` and `apply_supplier_prepayment` for a set-off, `reverse_payment` and
 * `release_vendor_credit_application` or `release_supplier_prepayment_application` for «Rückgängig». A set-off moves no
 * money. Each press has one key, kept while its answer is out, so a second press or a lost answer books once.
 *
 * NOTHING IS BOOKED ON OLD FIGURES. The engine compares what a page showed for money received only, so before a press is
 * sent the bill is read again (`get_vendor_bill`): another open amount, a hold or a payment run since then books nothing
 * and says so. What the bill does not take (more than is open) the preview refuses before the button works.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { payBillHref, paymentRunHref } from '../../lib/addresses';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { formatDate, formatMoney, useT } from '../../i18n';
import { BelegPreview } from '../../components/BelegPreview';
import { DateField } from '../../components/DateField';
import { DetailDrawer } from '../../components/DetailDrawer';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Overlay } from '../../components/Overlay';
import { RowLine, RowLines, type LineColumns } from '../../components/RowLines';
import { ErrorBanner } from '../../components/states';
import type { ToastState } from '../Agent/DecisionToast';
import { asArray, defaultDebitAccountId, type DebtorAccountOption } from '../CreditorPayments/model';
import { parseFiles } from '../Files/model';
import { OffButton } from '../OpenItems/OffButton';
import { FxDifference, PayLine, type BookedPayment } from '../OpenItems/PayLine';
import { amountText } from '../OpenItems/paySelection';
import { BillPanel, papersWords, type BillPanelProps } from './BillPanel';
import type { DockKind } from './BillDock';
import { BillPartsForm } from './BillParts';
import { billState, holdStamp, isDiscarded, rowActs, type BillRun, type BookRules, type RowAct } from './billRow';
import { Done, DraftLine, HoldLine, InRunLine, LineButton, VoidLine, WarnLine } from './BillStateLine';
import { useTypoLine } from './billTypo';
import { reversePaymentRequest } from '../Payments/intent';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { parseCredits, parsePrepayments } from './kreditorenModel';
import { parseBill, todayIso, type VendorBill } from './model';
import { usePref } from '../../lib/prefs';
import { useSetting } from '../../lib/useSetting';
import { useBillPanelActs } from './useBillPanelActs';
import { rateText } from '../OpenItems/rateText';
import '../OpenItems/PayLine.css';

export interface BillLinesProps extends Omit<BillPanelProps, 'showOriginalToggle'> {
  /** The column of the list each part of a line stands under; without it the lines keep their own grid. */
  lineColumns?: LineColumns;
  phone?: boolean;
  /** Facts the row above already shows (`vendor`, `due`, `number`). */
  shown?: ReadonlySet<string>;
  /** A payment was booked in the row: the line says so itself, the page reads its figures again. */
  onBooked: (payment: BookedPayment) => void;
  /** A set-off was booked: the line says so itself, the page reads its figures again. */
  onSetOff: (setOff: { amountMinor: number; currency: string }) => void;
  /** Nothing was booked and the figures are read again; `why` is said on the page. */
  onStale: (why?: string) => void;
  /** What the presses of this opened row booked, kept by the page: the list is read again after each and the row with it. */
  booked: readonly Booked[];
  onBookedLines: (next: Booked[]) => void;
  /** `payables.row_states = state_line`: every state of a bill is lines. */
  states: boolean;
  /** `payables.row_acts = run_and_menu`: the run is a line, the rest is behind the dots of the row. */
  dots: boolean;
  /** An entry of the dots, pressed: done here once, then taken off. `n` tells two presses of the same entry apart. */
  asked: { act: RowAct; n: number } | null;
  onAsked: () => void;
  /** «Bearbeiten», «In Teilen zahlen» and «Gutschrift erfassen» of the dots stand in the panel beside the list. */
  onDock: (kind: DockKind) => void;
  /** Grows with each credit note booked beside the list, so the open ones are read again. */
  creditsRead: number;
  /** What the company switched on; the entries of the dots follow it. */
  rules: BookRules;
  /** The payment run the bill stands in, where the page has read it. */
  run: BillRun | null;
  nameOf: (id: string | null | undefined) => string | null;
  /** Another bill takes this one's place in the list (a correction's new draft): its row opens with these lines. */
  onOpenAs: (billId: string, lines: Booked[]) => void;
  onSay: (toast: Omit<ToastState, 'id'>) => void;
  /** To another page: «Zurück» finds the row open again. */
  onLeave: (href: string) => void;
}

/** Money of ours that lies with the supplier and can go to this bill: a credit note or an Anzahlung. */
interface Standing {
  kind: 'credit' | 'prepayment';
  id: string;
  text: string | null;
  date: string;
  openMinor: number;
}

/** What a press in this opened row booked: it stands in the place of its line, with «Rückgängig». */
export type Booked =
  | {
      kind: 'payment';
      id: string;
      amountMinor: number;
      date: string;
      /** What was open before it: until the list is read again the figures are still the old ones. */
      before: number;
      /** Paid although the bill was on hold. */
      despite?: true;
      fx?: BookedPayment['fx'];
      /** Why it is not taken back here (a bank line holds it, it paid other bills too). */
      fixed?: string;
      /**
       * Money parked with the supplier first and assigned to this bill later: taking the payment back would take the whole
       * booking, and the engine releases no assignment of a supplier's money. The line has no way back.
       */
      noUndo?: true;
    }
  | { kind: 'credit' | 'prepayment'; id: string; /** The set-off itself, where the engine can release it. */ applicationId: string | null; amountMinor: number; date: string; /** Where its line stood among the credits, so it stays there. */ at: number }
  | {
      kind: 'act';
      act: 'post' | 'release' | 'out' | 'discard' | 'fix';
      date: string;
      amountMinor: number | null;
      /** `release`: the hold's reason, or null where it had none. Absent: papers were waived, and no hold comes back. */
      reason?: string | null;
      /** `release`: the hold it lifted (`holdStamp`). Another one in its place stands as a line of its own. */
      lifted?: string | null;
      /** `fix`: what books the untouched copy again, and why that is not offered (the key of its words). */
      again?: { fingerprint: string | null; blocked?: string };
    };

type Payment = Extract<Booked, { kind: 'payment' }>;
type SetOff = Extract<Booked, { kind: 'credit' | 'prepayment' }>;
type Act = Extract<Booked, { kind: 'act' }>;

/** The open credit notes and Anzahlungen of the bill's supplier in its currency, oldest first. Null while unread. */
function useStanding(workspaceId: string, bill: VendorBill, enabled: boolean, creditsRead: number): Standing[] | null {
  const client = useClient();
  const [held, setHeld] = useState<{ of: string; list: Standing[] } | null>(null);
  // The bill's own figures are in the key: after a set-off or a payment the list is read again.
  const of = `${bill.id}:${bill.openMinor}:${bill.paidMinor}:${creditsRead}`;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void Promise.all([
      client.call('list_vendor_credits', { workspaceId, vendorId: bill.vendorId, status: 'posted', openOnly: true }),
      client.call('list_supplier_prepayments', { workspaceId, vendorId: bill.vendorId, openOnly: true }),
    ]).then(([credits, prepayments]) => {
      if (!live) return;
      const notes = isErr(credits.body) ? [] : (parseCredits(credits.body) ?? []);
      const paid = isErr(prepayments.body) ? [] : (parsePrepayments(prepayments.body)?.prepayments ?? []);
      const list: Standing[] = [
        ...notes.filter((c) => c.status === 'posted' && c.openMinor > 0 && c.currency === bill.currency).map((c): Standing => ({ kind: 'credit', id: c.id, text: c.text ?? c.vendorReference, date: c.creditDate, openMinor: c.openMinor })),
        ...paid.filter((p) => p.status !== 'void' && p.openMinor > 0 && p.currency === bill.currency).map((p): Standing => ({ kind: 'prepayment', id: p.id, text: p.text, date: p.date, openMinor: p.openMinor })),
      ].sort((a, b) => a.date.localeCompare(b.date));
      setHeld({ of, list });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, bill.vendorId, bill.currency, of, enabled]);
  return held !== null && held.of === of ? held.list : null;
}

/** The payments booked on this bill before this row was opened, oldest first; the ones of other bills too stay whole. */
function useEarlierPayments(workspaceId: string, bill: VendorBill, enabled: boolean): Payment[] {
  const client = useClient();
  const [read, setRead] = useState<{ of: string; list: Payment[] } | null>(null);
  const of = `${bill.id}:${bill.paidMinor}`;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void client.call('list_payments', { workspaceId, documentId: bill.id, status: 'posted' }).then((response) => {
      if (!live) return;
      const list = isErr(response.body) ? [] : asArray<{ id: string; date: string; status: string; bankLineId?: string | null; assignedLater?: boolean; allocations?: { targetId: string; amountMinor: number }[]; onAccountMinor?: number }>(response.body.payments);
      setRead({
        of,
        list: list
          .filter((p) => p.status === 'posted' && Array.isArray(p.allocations))
          .map((p): Payment => {
            const mine = (p.allocations ?? []).filter((a) => a.targetId === bill.id);
            const alone = mine.length === (p.allocations ?? []).length && (p.onAccountMinor ?? 0) === 0;
            return { kind: 'payment', id: p.id, date: p.date, before: -1, amountMinor: mine.reduce((n, a) => n + a.amountMinor, 0), ...(p.assignedLater === true ? { noUndo: true as const } : p.bankLineId != null ? { fixed: 'bills.lines.byBank' } : alone ? {} : { fixed: 'bills.lines.withOthers' }) };
          })
          .reverse(),
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, bill.id, of, enabled]);
  return read !== null && read.of === of ? read.list : NO_PAYMENTS;
}
const NO_PAYMENTS: Payment[] = [];

/** The account a new payment run would pay this currency from, in the words of the page that makes it; null: none. */
function useRunAccount(workspaceId: string, currency: string, enabled: boolean): string | null {
  const client = useClient();
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void client.call('list_bank_accounts', { workspaceId }).then((response) => {
      if (!live) return;
      const all = isErr(response.body) ? [] : asArray<DebtorAccountOption & { ledgerAccountNumber?: string | null }>(response.body.bankAccounts);
      const chosen = all.find((a) => a.id === defaultDebitAccountId(all, currency));
      setAccount(chosen === undefined ? null : [chosen.ledgerAccountNumber, chosen.name].filter(Boolean).join(' '));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, currency, enabled]);
  return account;
}

/** The files linked to the bill, with the day each was filed. Null while unread. */
function useBelege(workspaceId: string, billId: string, replaces: string | undefined): { fileId: string; filename: string; date: string }[] | null {
  const client = useClient();
  const [files, setFiles] = useState<{ billId: string; list: { fileId: string; filename: string; date: string }[] } | null>(null);
  useEffect(() => {
    let live = true;
    const read = (id: string) => client.call('files_list_linked', { workspaceId, entityKind: 'vendor_bill', entityId: id }).then((response) => (isErr(response.body) ? [] : (parseFiles(response.body) ?? [])));
    // A correction files the same paper again beside its copy: it keeps the day it came in.
    void Promise.all([read(billId), replaces === undefined ? [] : read(replaces)]).then(([own, before]) => {
      if (!live) return;
      const day = (f: { sha256: string; createdAt: string }) => before.reduce((first, b) => (b.sha256 === f.sha256 && b.createdAt < first ? b.createdAt : first), f.createdAt);
      setFiles({ billId, list: own.map((f) => ({ fileId: f.id, filename: f.filename, date: bookDayOf(day(f)) })) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, billId, replaces]);
  return files !== null && files.billId === billId ? files.list : null;
}

/**
 * One credit note or Anzahlung, set off against the bill: as much of it as the bill still wants. It moves no money. One
 * key per question: a press after a lost answer asks the same question again and cannot set off twice.
 */
function SetOffLine({ workspaceId, bill, standing, allowed, blocked, before, onSetOff, onStale }: { workspaceId: string; bill: VendorBill; standing: Standing; allowed: boolean; /** Why the bill takes no set-off now, or null. */ blocked: string | null; /** Is the bill still as the row shows it? Says so itself when not. */ before: () => Promise<boolean>; onSetOff: (booked: Omit<SetOff, 'at'>) => void; onStale: BillLinesProps['onStale'] }) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [refused, setRefused] = useState<Err | null>(null);
  const sending = useRef(false);
  /** `payables.post_mode = ask`: the first press asks, the second sets off. */
  const [postMode] = usePref<string>('payables.post_mode');
  const [asking, setAsking] = useState(false);
  const held = useRef<{ question: string; key: string } | null>(null);
  const givesMinor = Math.min(standing.openMinor, bill.openMinor);
  const word = t('bills.credit.apply');

  const apply = async () => {
    if (sending.current || done || givesMinor <= 0) return;
    sending.current = true;
    setBusy(true);
    setAsking(false);
    setRefused(null);
    if (!(await before())) {
      sending.current = false;
      setBusy(false);
      return;
    }
    const question = JSON.stringify([standing.kind, standing.id, bill.id, givesMinor]);
    if (held.current?.question !== question) held.current = { question, key: crypto.randomUUID() };
    const idempotencyKey = held.current.key;
    const response =
      standing.kind === 'credit'
        ? await client.call('apply_vendor_credit', { workspaceId, vendorCreditId: standing.id, applications: [{ vendorBillId: bill.id, amountMinor: givesMinor }], idempotencyKey })
        : // No day: the engine takes the bill's own where the Anzahlung carries input VAT, so none stands claimed twice.
          await client.call('apply_supplier_prepayment', { workspaceId, supplierPrepaymentId: standing.id, vendorBillId: bill.id, amountMinor: givesMinor, idempotencyKey });
    setBusy(false);
    if (isErr(response.body)) {
      sending.current = false;
      setRefused(response.body);
      // It may have been set off all the same, or the figures are old: the list says which.
      onStale();
      return;
    }
    // Stays locked: the line goes with its old figures once the list is read again.
    setDone(true);
    // A credit goes to several bills in one call and names each set-off, an Anzahlung to one.
    const { applicationIds, applicationId } = response.body as { applicationIds?: unknown; applicationId?: unknown };
    const setOffId = standing.kind === 'prepayment' ? applicationId : Array.isArray(applicationIds) ? applicationIds[0] : null;
    onSetOff({ kind: standing.kind, id: standing.id, applicationId: typeof setOffId === 'string' ? setOffId : null, amountMinor: givesMinor, date: standing.date });
  };

  return (
    <RowLine
      what={t(standing.kind === 'credit' ? 'bills.lines.credit' : 'bills.lines.prepayment')}
      detail={[standing.text, givesMinor > 0 && givesMinor < standing.openMinor ? t('bills.lines.partOf', { amount: amountText(givesMinor) }) : null].filter((x) => x !== null && x !== '').join(', ')}
      date={formatDate(standing.date)}
      amount={amountText(standing.openMinor)}
      act={
        !allowed ? (
          <OffButton label={word} reason={t('bills.lines.noRightSetOff')} lock tall />
        ) : blocked !== null ? (
          <OffButton label={word} reason={blocked} tall />
        ) : (
          asking ? (
            <>
              <button type="button" className="btn btn--secondary" autoFocus onClick={() => setAsking(false)}>{t('openItems.pay.askNo')}</button>
              <button type="button" className="btn btn--secondary" disabled={busy || done} aria-label={t('bills.lines.applyAmount', { amount: amountText(givesMinor) })} onClick={(event) => { if (event.detail <= 1) void apply(); }}>{word}</button>
            </>
          ) : (
            <button type="button" className="btn btn--secondary" disabled={busy || done} aria-busy={busy || undefined} aria-label={t(postMode === 'ask' ? 'bills.lines.applyAsk' : 'bills.lines.applyAmount', { amount: amountText(givesMinor) })} onClick={() => { if (postMode === 'ask') setAsking(true); else void apply(); }}>
              {word}
            </button>
          )
        )
      }
      below={refused !== null && <ErrorBanner error={refused} message={kreditorenErrorMessage(t, refused)} />}
    />
  );
}

/** A line a press of this row booked: what it was, «gebucht» or «zugewiesen», its day and amount, and the way back. */
function BookedLine({ workspaceId, booked, currency = null, allowed = true, onUndone }: { workspaceId: string; booked: Payment | SetOff; /** Named with the amount, where it is not the list's. */ currency?: string | null; allowed?: boolean; onUndone: () => void }) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const sending = useRef(false);
  /** One key for the way back: a second press or a lost answer takes it back once. */
  const key = useRef<string>(crypto.randomUUID());
  const payment = booked.kind === 'payment';
  const canUndo = payment ? booked.noUndo !== true : booked.applicationId !== null;

  const undo = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setRefused(null);
    const response = payment
      ? await client.call('reverse_payment', reversePaymentRequest({ workspaceId, paymentId: booked.id, idempotencyKey: key.current }))
      : await client.call(booked.kind === 'credit' ? 'release_vendor_credit_application' : 'release_supplier_prepayment_application', { workspaceId, applicationId: booked.applicationId, idempotencyKey: key.current });
    sending.current = false;
    setBusy(false);
    if (!isErr(response.body) || response.body.error === 'already_reversed') {
      onUndone();
      return;
    }
    const lost = response.body.error === 'transport_error' || response.status >= 500;
    setRefused(payment ? t(lost ? 'openItems.pay.reversalUnknown' : response.body.error === 'owned_by' ? 'openItems.pay.notReversedBank' : 'openItems.pay.notReversed') : lost ? t('bills.lines.undoUnknown') : kreditorenErrorMessage(t, response.body));
  };

  return (
    <RowLine
      what={t(payment ? 'openItems.pay.what' : booked.kind === 'credit' ? 'bills.lines.credit' : 'bills.lines.prepayment')}
      detail={
        <Done>{t(!payment ? 'bills.lines.assigned' : booked.despite === true ? 'bills.lines.bookedOver' : 'bills.lines.booked')}</Done>
      }
      date={formatDate(booked.date)}
      amount={`${currency === null ? '' : `${currency} `}${amountText(booked.amountMinor)}`}
      act={
        canUndo && (!allowed || (payment && booked.fixed !== undefined) ? (
          <OffButton label={t('bills.lines.undo')} reason={t(!allowed ? 'bills.lines.noRightSetOff' : (booked as Payment).fixed as string)} lock={!allowed} tall />
        ) : (
          <button type="button" className="btn btn--secondary" disabled={busy} aria-busy={busy || undefined} onClick={(event) => { if (event.detail <= 1) void undo(); }}>
            {t('bills.lines.undo')}
          </button>
        ))
      }
      below={refused !== null && <p className="row-line-refused" role="alert">{refused}</p>}
    />
  );
}

/** What a press in this row did to the bill: «✓ gebucht», «✓ aufgehoben», and the way back where there is one. */
function ActLine({ line, bill, baseCurrency, undo, off, busy }: { line: Act; bill: VendorBill; baseCurrency: string; undo: (() => void) | null; /** Why the way back is off. */ off?: string | undefined; busy: boolean }) {
  const t = useT();
  const what = { post: 'bills.lines.bill', fix: 'bills.lines.bill', release: 'bills.lines.hold', out: 'bills.lines.run', discard: 'bills.lines.draft' }[line.act];
  const done = { post: 'bills.lines.booked', fix: 'bills.lines.fixed', release: 'bills.lines.released', out: 'bills.lines.takenOut', discard: 'bills.lines.discarded' }[line.act];
  return (
    <RowLine
      what={t(what)}
      detail={<Done>{t(done)}</Done>}
      date={formatDate(line.date)}
      amount={line.amountMinor === null ? null : `${bill.currency === baseCurrency ? '' : `${bill.currency} `}${amountText(line.amountMinor)}`}
      act={(undo !== null || off !== undefined) && <LineButton words={t('bills.lines.undo')} busy={busy} off={off} onPress={undo ?? (() => undefined)} />}
    />
  );
}

/** «Fälligkeit ändern»: the day in place, under the day of the row; stored once it is left, Escape leaves it as it was. */
function DueBox({ bill, onStore, onClose }: { bill: VendorBill; onStore: (day: string) => void; onClose: () => void }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const day = useRef(bill.dueDate);
  const leave = () => {
    if (day.current !== null && day.current !== bill.dueDate && day.current >= bill.billDate) onStore(day.current);
    onClose();
  };
  const leaving = useRef(leave);
  leaving.current = leave;
  useEffect(() => {
    // A press outside leaves it; one in the field's own calendar, which stands in the overlay layer, does not.
    const onDown = (event: PointerEvent) => {
      const at = event.target as Element | null;
      if (box.current?.contains(at) === true || at?.closest?.('.date-calendar') != null) return;
      // The field hands its day on as it is left; the store follows it.
      (document.activeElement as HTMLElement | null)?.blur?.();
      leaving.current();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);
  return (
    <div className="bill-due">
      <div
        ref={box}
        className="bill-due-box"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            (document.activeElement as HTMLElement | null)?.blur?.();
            leaving.current();
          }
        }}
      >
        <span aria-hidden="true">{t('bills.act.due')}</span>
        <DateField draft autoFocus ariaLabel={t('bills.panel.newDue')} value={bill.dueDate} min={bill.billDate} onChange={(next) => { day.current = next; }} />
      </div>
    </div>
  );
}

/**
 * The opened row. Under `state_line` every bill is its lines. Under `panel` only a simply open one is (booked, something
 * open, in the book's currency, no hold, in no payment run), every other the overview it was before; a bill this row just
 * settled stays as lines, so what was booked can be read and taken back where it was pressed.
 */
export function BillLines(props: BillLinesProps) {
  const { bill, workspaceId, baseCurrency, booked, states, dots, onDock, asked, onAsked, onBookedLines, onOpenAs, onSay, onLeave, canPost, canPay, onEdit, onPay, onCredit, onChanged } = props;
  const t = useT();
  /** «Korrigieren» leaves its line on the new draft; «Rückgängig» after «Buchen» just shows the draft again. */
  const correcting = useRef(false);
  const acts = useBillPanelActs({
    bill, workspaceId, baseCurrency, canPost, canPay, onEdit, onPay, onCredit, onChanged,
    keepsShown: states,
    onCorrected: (draft, answer) => onOpenAs(draft.id, correcting.current ? [{ kind: 'act', act: 'fix', date: todayIso(), amountMinor: bill.grossMinor, again: { fingerprint: draft.approvalFingerprint ?? null, ...againBlocked(answer) } }] : []),
  });
  const [payOver, setPayOver] = useState(false);
  const [dueOpen, setDueOpen] = useState(false);
  const { call, openHold, openDue, openParts } = acts;

  const correct = (leavesLine: boolean) => {
    correcting.current = leavesLine;
    void call('correct_vendor_bill', {});
  };
  const storeDue = (day: string, before: string | null) =>
    void call('change_vendor_bill_due_date', { dueDate: day }, () =>
      onSay({ tone: 'success', message: t('bills.act.dueDone', { day: formatDate(day) }), ...(before === null ? {} : { undo: { label: t('bills.lines.undo'), run: () => storeDueNow.current(before, null) } }) }),
    );
  const storeDueNow = useRef(storeDue);
  storeDueNow.current = storeDue;

  const perform = (act: RowAct) => {
    switch (act) {
      case 'edit':
        return dots ? onDock('edit') : onEdit(bill);
      case 'payover':
        return setPayOver(true);
      case 'hold':
        onBookedLines(booked.filter((b) => b.kind !== 'act'));
        return openHold();
      case 'due':
        // The company wants a reason with a new day: the form with its field, as before.
        return bill.dueChange === 'reason' ? openDue() : setDueOpen(true);
      case 'parts':
        return dots ? onDock('parts') : openParts();
      case 'fix':
        return correct(true);
      case 'credit':
        return dots ? onDock('credit') : onCredit(bill.id);
      case 'discard':
        return void call('void_vendor_bill', {}, () => onBookedLines([{ kind: 'act', act: 'discard', date: todayIso(), amountMinor: null }]));
      case 'run':
        return onLeave(paymentRunHref(bill.liveBatchId as string));
    }
  };
  const seen = useRef(0);
  const doNow = useRef(perform);
  doNow.current = perform;
  useEffect(() => {
    if (asked === null || asked.n === seen.current) return;
    seen.current = asked.n;
    onAsked();
    doNow.current(asked.act);
  }, [asked, onAsked]);

  const state = billState(bill);
  // Paying past a hold is asked for once: a hold set later stands on its own again.
  useEffect(() => {
    if (state !== 'held') setPayOver(false);
  }, [state]);
  const drawn = states || (bill.status === 'posted' && (bill.openMinor > 0 || booked.length > 0) && (state === 'open' || (state === 'held' && bill.vendorHoldReason !== undefined && !acts.held)) && (baseCurrency === null || bill.currency === baseCurrency));
  const due = dueOpen && <DueBox bill={bill} onStore={(day) => storeDue(day, bill.dueDate)} onClose={() => setDueOpen(false)} />;
  const dueWasOpen = useRef(false);
  useEffect(() => {
    // The field is gone and nothing else took the focus: it goes back to the three dots it was asked from.
    if (dueWasOpen.current && !dueOpen && (document.activeElement === null || document.activeElement === document.body)) document.querySelector<HTMLElement>(`[data-dots="${CSS.escape(bill.id)}"] button`)?.focus({ preventScroll: true });
    dueWasOpen.current = dueOpen;
  }, [dueOpen, bill.id]);
  const forms = (
    <>
      {/* The parts beside the list, in the page's drawer; a hold's reason or a dated reason, where the company asks for one, in place. */}
      {acts.partsOpen && drawn && states ? (
        // In the overlay layer: inside the row, the page's own head would stand over it.
        <Overlay>
          <DetailDrawer open onClose={acts.closeForms} title={t((bill.parts ?? []).length > 0 ? 'bills.parts.change' : 'bills.parts.title')} closeLabel={t('bills.voidConfirm.cancel')}>
            <BillPartsForm key={bill.id} bill={bill} busy={acts.busy} onClose={acts.closeForms} onSave={(parts) => void call('set_vendor_bill_parts', { parts })} />
          </DetailDrawer>
        </Overlay>
      ) : (
        acts.forms
      )}
    </>
  );
  if (!drawn) {
    const { lineColumns: _columns, phone: _phone, shown: _shown, onBooked: _onBooked, onSetOff: _onSetOff, onStale: _onStale, booked: _booked, onBookedLines: _onBookedLines, states: _states, dots: _dots, asked: _asked, onAsked: _onAsked, onDock: _onDock, creditsRead: _creditsRead, rules: _rules, run: _run, nameOf: _nameOf, onOpenAs: _onOpenAs, onSay: _onSay, onLeave: _onLeave, ...panel } = props;
    return (
      <>
        {due}
        {forms}
        {acts.failure !== null && <ErrorBanner error={acts.failure} message={refusedWords(t, acts.failure)} />}
        <BillPanel {...panel} />
      </>
    );
  }
  return <OpenedLines {...props} acts={acts} forms={forms} due={due} payOver={payOver} perform={perform} onUndoPost={() => correct(false)} />;
}

/**
 * Booking the untouched copy again puts everything back only where the storno, the bill and the copy stand on one day: on
 * another one the sum of a VAT period would stay changed.
 */
function againBlocked(answer: Record<string, unknown>): { blocked?: string } {
  if (answer.bookingDayLocked !== undefined) return { blocked: 'bills.lines.againLocked' };
  return typeof answer.bookedOn === 'string' && answer.reversedOn === answer.bookedOn && answer.booksOn === answer.bookedOn ? {} : { blocked: 'bills.lines.againOtherDay' };
}

type Words = (key: string, vars?: Record<string, string | number>) => string;
const refusedWords = (t: Words, failure: Err): string =>
  failure.error === 'approval_version_mismatch' ? t('bills.error.approvalVersionMismatch') : failure.reason === 'bill_of_an_order' ? t('bills.kerr.billOfOrder') : kreditorenErrorMessage(t, failure);

function OpenedLines({ bill, workspaceId, baseCurrency, canPost, canPay, onEdit, lineColumns, phone = false, onBooked, onSetOff, onStale, booked, onBookedLines, states, dots, creditsRead, rules, run, nameOf, onLeave, acts, forms, due, payOver: wantsOver, perform, onUndoPost }: BillLinesProps & { acts: ReturnType<typeof useBillPanelActs>; forms: React.ReactNode; due: React.ReactNode; payOver: boolean; perform: (act: RowAct) => void; onUndoPost: () => void }) {
  const t = useT();
  const client = useClient();
  const typoLine = useTypoLine();
  const mayBook = useCan(CAP.pay);
  const { failure, busy, call } = acts;
  const [belegOpen, setBelegOpen] = useState(false);
  const files = useBelege(workspaceId, bill.id, bill.replacesBillId);
  /** A press found the bill changed: the lines stay as they were read, and one line says so until the bill is read again. */
  const [stale, setStale] = useState<{ text: string; was: VendorBill; payOver: boolean } | null>(null);
  const shown = stale?.was ?? bill;
  const payOver = stale?.payOver ?? wantsOver;
  const state = billState(shown);
  /** A hold on the supplier that counts in this book: the engine refuses the payment with the run's word. */
  const vendorHeld = shown.vendorHoldReason !== undefined;
  /** `bills.hold_stops`: whether a hold stops a set-off too (the default) or only money going out. */
  const holdStopsSetOff = useSetting(workspaceId, 'bills.hold_stops') !== 'payment';
  const payable = shown.openMinor > 0;
  const foreign = shown.currency !== baseCurrency;
  const lines = {
    acts: booked.filter((b): b is Act => b.kind === 'act'),
    payments: booked.filter((b): b is Payment => b.kind === 'payment'),
    setOffs: booked.filter((b): b is SetOff => b.kind === 'credit' || b.kind === 'prepayment'),
  };
  const posted = shown.status === 'posted';
  const showsCredits = state === 'open' || (state === 'held' && !holdStopsSetOff) || !states;
  const standing = useStanding(workspaceId, shown, posted && showsCredits, creditsRead);
  const earlier = useEarlierPayments(workspaceId, shown, states && posted && shown.paidMinor > 0).filter((p) => !lines.payments.some((b) => b.id === p.id));
  const planned = dots && posted && state === 'open';
  const account = useRunAccount(workspaceId, shown.currency, planned && shown.directDebit !== true);

  /** What stands in the amount field: the open amount until the person types another one. A new open amount starts anew. */
  const [typed, setTyped] = useState<{ open: number; text: string } | null>(null);
  // Due in parts: the next part is what is asked for.
  const nextPart = states ? (shown.parts?.find((p) => p.openMinor > 0)?.openMinor ?? shown.openMinor) : shown.openMinor;
  const amount = typed !== null && typed.open === shown.openMinor ? typed.text : amountText(Math.min(nextPart, shown.openMinor));
  const documentIds = useRef<readonly string[]>([bill.id]);
  if (documentIds.current[0] !== bill.id) documentIds.current = [bill.id];
  /** The day in the date field of the payment line, for the line that says it was booked. */
  const payDay = useRef<string>(todayIso());

  /** The bill is not what the row shows: said in the row (its lines stay until it is read again), or by the page's message. */
  const changed = useCallback(
    (text: string) => {
      if (states) {
        setStale((s) => ({ text, was: s?.was ?? bill, payOver: s?.payOver ?? wantsOver }));
        onStale();
      } else onStale(text);
    },
    [states, bill, wantsOver, onStale],
  );

  /** Asked right before a press goes out: is the bill still as this row shows it? */
  const before = useCallback(async (): Promise<boolean> => {
    const response = await client.call('get_vendor_bill', { workspaceId, vendorBillId: shown.id });
    const now = isErr(response.body) ? null : parseBill((response.body as { vendorBill?: unknown }).vendorBill);
    if (now === null) {
      changed(t('bills.lines.notRead'));
      return false;
    }
    const heldOf = (b: VendorBill) => holdStamp(b) !== null;
    const inRun = (now.liveBatchId ?? null) !== null;
    // The hold the row shows is no change: the engine refuses that payment in the line, or it is paid all the same. Another
    // one (its reason, its day, papers, the supplier's own) was never looked at, so nothing passes it.
    if (now.status === 'posted' && now.openMinor === shown.openMinor && holdStamp(now) === holdStamp(shown) && !inRun) {
      // The bill is again what the lines say: the warning goes, and the list behind it is read again.
      if (stale !== null) {
        setStale(null);
        onStale();
      }
      return true;
    }
    changed(
      states && now.status === 'posted' && inRun
        ? t('bills.lines.nowInRun')
        : now.status === 'posted' && heldOf(now) && heldOf(shown) && holdStamp(now) !== holdStamp(shown)
          ? t('bills.lines.nowOtherHold')
        : states && now.status === 'posted' && heldOf(now) && !heldOf(shown)
          ? t('bills.lines.nowHeld')
          : t('bills.lines.nothingBooked', {
              what: now.status !== 'posted' ? t(`bills.status.${now.status}`) : heldOf(now) && !heldOf(shown) ? t('bills.tabs.held') : inRun ? t('bills.lines.inRun') : t('bills.lines.openNow', { amount: formatMoney(now.openMinor, now.currency) }),
            }),
    );
    return false;
  }, [client, workspaceId, shown, states, changed, stale, onStale, t]);

  // As on the Beleg line before the dots: the same acts, in a menu beside the pencil.
  const more: OverflowMenuItem[] = dots
    ? []
    : state === 'open' && !states
      ? [
          ...(payable ? [{ key: 'run', label: t('bills.panel.toRun'), onSelect: () => onLeave(payBillHref(bill.id)) }, { key: 'hold', label: t('bills.panel.hold'), onSelect: acts.openHold, disabled: !canPay }] : []),
          ...acts.more.filter((item) => item.key !== 'pay'),
        ]
      : [
          ...(state === 'open' && payable && shown.directDebit !== true ? [{ key: 'plan', label: t('bills.panel.toRun'), onSelect: () => onLeave(payBillHref(bill.id)) }] : []),
          ...rowActs(shown, { canPost, canPay }, rules)
            .filter((i) => i.act !== 'edit' && !(i.act === 'payover' && payOver))
            .map((i): OverflowMenuItem => ({ key: i.act, label: t(i.label), cause: i.cause === undefined ? undefined : t(i.cause), onSelect: () => perform(i.act) })),
        ];
  const first = files?.[0] ?? null;
  const taken = new Set(lines.setOffs.map((b) => `${b.kind}:${b.id}`));
  // A line that was set off stays where it stood: the open ones keep their order, the booked ones their place among them.
  const credits: ({ standing: Standing } | { booked: SetOff })[] = (standing ?? []).filter((s) => !taken.has(`${s.kind}:${s.id}`)).map((s) => ({ standing: s }));
  for (const b of [...lines.setOffs].sort((x, y) => x.at - y.at)) credits.splice(Math.min(b.at, credits.length), 0, { booked: b });
  const undone = (line: Booked) => {
    onBookedLines(booked.filter((b) => b !== line));
    onStale();
  };
  const did = (act: Act['act']) => lines.acts.some((a) => a.act === act);

  /** After «Korrigieren»: why the untouched copy cannot simply be booked again, or null. */
  const againOff = (line: Act): string | null =>
    line.again === undefined || line.again.fingerprint === null || line.again.blocked !== undefined
      ? t(line.again?.blocked ?? 'bills.lines.againChanged')
      : shown.status !== 'draft'
        ? t('bills.lines.againBooked')
        : shown.approvalFingerprint !== line.again.fingerprint
          ? t('bills.lines.againChanged')
          : canPost
            ? null
            : t('bills.lines.noRightPost');
  const fixed = lines.acts.find((a) => a.act === 'fix');
  /** The copy waits untouched behind «Rückgängig»; once that is off, the draft has its own line and act again. */
  const untouched = fixed !== undefined && againOff(fixed) === null;

  /** The way back of an act, where the engine has one and nothing was booked since. */
  const undoOf = (line: Act): (() => void) | null => {
    switch (line.act) {
      case 'post':
        // A booked bill is never unbooked: a storno and a new draft, where the company allows that.
        return rules.correct && canPost && lines.payments.length + lines.setOffs.length === 0 && shown.paidMinor === 0 ? onUndoPost : null;
      case 'discard':
        return rules.correct && canPost ? onUndoPost : null;
      case 'release':
        return line.reason === undefined || !canPay || !payable || lines.payments.length > 0
          ? null
          : () => void call('set_vendor_bill_hold', { hold: true, ...(line.reason === null ? {} : { reason: line.reason }) }, () => onBookedLines(booked.filter((b) => b !== line)));
      case 'fix':
        // A storno is final: the copy is booked again as it was, on the day the bill stood on.
        return againOff(line) !== null ? null : () => void call('post_vendor_bill', { expectedFingerprint: line.again?.fingerprint }, () => onBookedLines([]));
      default:
        // The engine cannot put a bill back into the run it left; «Einplanen» stands below.
        return null;
    }
  };

  /** The payment that was just booked, until the list has its new figures: neither the old question nor the old rest stands. */
  const settling = lines.payments.some((p) => p.before === shown.openMinor);
  const last = lines.payments.at(-1) ?? null;
  const payments = [...earlier, ...lines.payments];
  const paysHere = state === 'open' || !states || (state === 'held' && (payOver || !payable || lines.payments.length > 0));
  const asksToPay = states ? payable && !settling && (state !== 'held' || payOver) : lines.payments.length === 0;
  const rest = `${phone || (foreign && states) ? `${shown.currency} ` : ''}${amountText(shown.openMinor)}`;
  const lineProps = { bill: shown, baseCurrency, canPost, canPay, busy: busy || stale !== null, nameOf, onLeave };
  const warnings: string[] = !states
    ? []
    : [
        ...(shown.status === 'posted' && payable && shown.accountAbroad !== undefined ? [t('bills.panel.accountAbroad', { country: shown.accountAbroad })] : []),
        ...(shown.status === 'posted' && payable && shown.heldByPapers !== true && (shown.papersOwed ?? []).length > 0 ? [t('bills.panel.papersOwed', { papers: papersWords(t, shown.papersOwed ?? []) })] : []),
        ...(shown.status === 'posted' && payable && shown.rejectedReason ? [t('bills.panel.rejected', { reason: shown.rejectedReason })] : []),
        ...(shown.unusualValues ?? []).map((u) => typoLine(u)),
      ];

  return (
    <div className="bill-lines" data-bill={bill.id} data-states={states || undefined}>
      {failure !== null && !states && <ErrorBanner error={failure} message={refusedWords(t, failure)} />}
      {forms}

      <RowLines columns={lineColumns} phone={phone} amountRoom={104} className="bill-lines-rows">
        {due}
        {states && (stale !== null || failure !== null) && (
          <WarnLine
            text={stale?.text ?? (fixed !== undefined && failure?.noAnswer === 'post_vendor_bill' ? t('bills.lines.againUnknown') : refusedWords(t, failure as Err))}
            act={
              <LineButton
                words={t('bills.lines.reload')}
                onPress={() => {
                  setStale(null);
                  acts.clear();
                  onStale();
                }}
              />
            }
          />
        )}
        {warnings.map((text) => <WarnLine key={text} text={text} />)}

        {lines.acts.map((line, at) => <ActLine key={`${line.act}:${at}`} line={line} bill={shown} baseCurrency={baseCurrency} busy={busy || stale !== null} undo={undoOf(line)} {...(line.act === 'fix' && shown.status !== 'void' ? { off: againOff(line) ?? undefined } : {})} />)}
        {states && state === 'draft' && !did('post') && !did('discard') && !untouched && (
          <DraftLine {...lineProps} onEdit={() => onEdit(shown)} onPost={() => acts.post(() => onBookedLines([{ kind: 'act', act: 'post', date: todayIso(), amountMinor: shown.grossMinor }]))} />
        )}
        {states && state === 'void' && !did('discard') && <VoidLine {...lineProps} />}
        {states && state === 'held' && !lines.acts.some((a) => a.act === 'release' && a.lifted === holdStamp(shown)) && (
          <HoldLine {...lineProps} onRelease={() => acts.release(() => onBookedLines([...lines.acts.filter((a) => a.act === 'release'), { kind: 'act', act: 'release', date: todayIso(), amountMinor: null, lifted: holdStamp(shown), ...(shown.heldByPapers === true ? {} : { reason: shown.holdReasonGiven === false ? null : (shown.holdReason ?? null) }) }]))} />
        )}
        {states && state === 'run' && !did('out') && (
          <InRunLine {...lineProps} run={run} onTakeOut={(from) => void call('remove_payment_batch_item', { batchId: from.id }, () => onBookedLines([{ kind: 'act', act: 'out', date: todayIso(), amountMinor: null }]))} />
        )}

        {posted && paysHere && (
          <>
            {last?.fx !== undefined && !asksToPay && (
              <RowLine what={t('bills.lines.rate')} detail={`${t('bills.lines.rateOne', { currency: shown.currency, base: last.fx.baseCurrency })} ${rateText(last.fx.rate)}`} date={formatDate(last.date)} amount={`${phone ? `${last.fx.baseCurrency} ` : ''}${amountText(last.fx.baseAmountMinor)}`} />
            )}
            {payments.map((p) => <BookedLine key={p.id} workspaceId={workspaceId} booked={p} currency={foreign ? shown.currency : null} allowed={mayBook && canPay} onUndone={() => undone(p)} />)}
            {!asksToPay && (payments.length > 0 || states) && !settling && <RowLine tone="sum" detail={t('bills.lines.owedAfterName')} amount={rest} />}
            {last?.fx !== undefined && !asksToPay && last.fx.diffMinor !== 0 && shown.fxRate !== null && <FxDifference diffMinor={last.fx.diffMinor} bookedRate={shown.fxRate} baseCurrency={last.fx.baseCurrency} phone={phone} />}
            {asksToPay && (
              <PayLine
                // A new open amount is a new payment: the line that booked stays locked until then.
                key={`${shown.id}:${shown.openMinor}:${shown.paidMinor}`}
                direction="outgoing"
                area="payables"
                shape="lines"
                before={before}
                frozen={stale !== null}
                workspaceId={workspaceId}
                documentIds={documentIds.current}
                customerId={shown.vendorId}
                currency={shown.currency}
                amount={amount}
                onAmountChange={(text) => setTyped({ open: shown.openMinor, text })}
                nothingOpen={!payable}
                {...(states && foreign && shown.fxRate !== null ? { bookedRate: shown.fxRate } : {})}
                {...(state === 'held' && payOver ? { verb: t('bills.lines.payOver'), override: acts.asksReason ? ('ask' as const) : ('plain' as const) } : {})}
                onDate={(day) => {
                  payDay.current = day ?? todayIso();
                }}
                seen={[]}
                phone={phone}
                onBooked={(payment) => {
                  const line: Payment = { kind: 'payment', id: payment.paymentId, amountMinor: payment.amountMinor, date: payDay.current, before: payment.earlier === true ? -1 : shown.openMinor, ...(state === 'held' && payOver ? { despite: true as const } : {}), ...(payment.fx === undefined ? {} : { fx: payment.fx }) };
                  onBookedLines([...booked.filter((b) => states || b.kind !== 'payment'), line]);
                  onBooked(payment);
                }}
                onStale={onStale}
              />
            )}
          </>
        )}

        {planned && (
          <RowLine
            what={t('bills.lines.run')}
            detail={shown.directDebit === true ? t('bills.lines.debits') : account === null ? t('bills.lines.runNew') : t('bills.lines.runFrom', { account })}
            date={shown.directDebit === true ? null : formatDate(todayIso())}
            amount={shown.directDebit === true ? null : `${foreign ? `${shown.currency} ` : ''}${amountText(shown.openMinor)}`}
            // The engine has no step that puts a bill into a run: the page that makes one opens with this bill ticked.
            act={shown.directDebit !== true && <LineButton words={t('bills.lines.plan')} noRight={canPay ? undefined : t('bills.lines.noRightSetOff')} off={payable ? undefined : t('bills.lines.nothingOpen')} onPress={() => onLeave(payBillHref(bill.id))} />}
          />
        )}

        {posted && showsCredits && credits.map((line, at) =>
          'standing' in line ? (
            <SetOffLine
              key={`${line.standing.kind}:${line.standing.id}:${line.standing.openMinor}:${shown.openMinor}`}
              workspaceId={workspaceId}
              bill={shown}
              standing={line.standing}
              allowed={canPay}
              blocked={!payable ? t('bills.lines.nothingOpen') : vendorHeld && holdStopsSetOff ? t('bills.lines.heldNoSetOff') : null}
              before={before}
              onSetOff={(setOff) => {
                onBookedLines([...booked, { ...setOff, at }]);
                onSetOff({ amountMinor: setOff.amountMinor, currency: shown.currency });
              }}
              onStale={onStale}
            />
          ) : (
            <BookedLine key={`${line.booked.kind}:${line.booked.id}`} workspaceId={workspaceId} booked={line.booked} onUndone={() => undone(line.booked)} />
          ),
        )}

        {!isDiscarded(shown) && !did('discard') && (
          <RowLine
            what={t('bills.lines.beleg')}
            detail={files === null ? '' : first === null ? t('bills.lines.noBeleg') : files.length === 1 ? first.filename : t('bills.lines.belegMore', { name: first.filename, n: files.length - 1 })}
            date={first === null ? null : formatDate(first.date)}
            // The pencil and the menu stand where the Beleg has no amount, so the buttons of the lines stay one column.
            amount={
              !dots && (
                <span className="bill-lines-more">
                  <IconButton icon="edit" small name={t('bills.panel.edit')} context="" onClick={() => onEdit(shown)} />
                  {more.length > 0 && <OverflowMenu label={t('bills.rowActionsFor', { row: shown.vendorReference ?? t('bills.noReference') })} items={more} />}
                </span>
              )
            }
            act={
              first !== null && (
                <button type="button" className="btn btn--secondary" aria-expanded={belegOpen} onClick={() => setBelegOpen((v) => !v)}>
                  {t(belegOpen ? 'bills.lines.hide' : 'bills.lines.view')}
                </button>
              )
            }
            below={belegOpen && files !== null && files.length > 0 && <BelegPreview workspaceId={workspaceId} files={files} title={t('bills.panel.original')} compact bare />}
          />
        )}
      </RowLines>
    </div>
  );
}
