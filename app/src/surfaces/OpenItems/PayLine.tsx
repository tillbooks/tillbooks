/**
 * Recording a payment where the debt is: the line inside an opened row of «Offene Posten» (`open-items-2`).
 *
 * THE ENGINE DECIDES EVERY FIGURE. `suggest_payment_matches { documentIds }` answers the exact allocations (oldest due
 * first, a booked Mahngebühr with its invoice, open credit notes taken off, Skonto netted), `preview_payment` answers
 * what would be booked and refuses what may not be, and the button sends exactly the request that was previewed. The
 * browser parses what was typed; ticks and amount follow each other in `paySelection.ts`. An agent makes the same calls.
 *
 * ONE PRESS BOOKS (`open_items.post_mode`, the owner's pick of 22.12.2026): what it does stands beside the button before the
 * press, and the page's message offers «Stornieren», a reversing entry. «Zuerst fragen» asks in the line itself.
 *
 * A LOST ANSWER NEVER BOOKS TWICE. The key is held per intent (`payIntent.ts`), and after silence the engine is asked
 * what the key booked (`list_payments { idempotencyKey }`) before the button works again: booked, the row says so;
 * nothing booked, the figures are read again and the same key is used for the next press; no answer, only «Nochmals
 * prüfen» is offered.
 *
 * NOTHING IS BOOKED ON OLD FIGURES, and the page does not guess whether its own are old: every request says what the screen
 * shows as open (`seen`), and the engine compares it in the transaction that posts. A difference books nothing and goes back
 * to the caller (`onMoved`), like an invoice that takes no money any more (`onClosed`); what was typed stays, and only a new
 * press sends again. What is missing, what stays owed and what becomes a Guthaben is `after`, one answer of the preview.
 *
 * A PRESS BELONGS TO THE LINE IT BEGAN ON. The second click of a double click, a key held down and a pointer that went
 * down before this line stood there book nothing.
 *
 * MONEY THAT GOES OUT (`direction: 'outgoing'`, the opened row of Kreditoren) is the same line on one supplier bill. The
 * engine proposes a settlement and compares `seenOpen` for money received only, so here the amount typed goes to the one
 * bill as it is, `preview_payment` judges it (more than is open is refused) and says what is owed after it, and the
 * caller reads the bill again right before the press (`before`). The key, the lost answer and the press are the same.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { formatDate, formatMoney, useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err, type RestResponse } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { DateField } from '../../components/DateField';
import { Field } from '../../components/Field';
import { RowLine } from '../../components/RowLines';
import { Select } from '../../components/Select';
import { ArrowAnGlyph, KIND_GLYPHS } from '../../components/icons';
import { usePref } from '../../lib/prefs';
import { parseAmountToMinor } from '../Payments/amount';
import { previewPaymentRequest, recordPaymentRequest, type AllocationRequest, type RecordPaymentFields, type SeenOpen } from '../Payments/intent';
import { asArray, type AfterPayment, type BankAccountLink, type BankAccountOption, type PaymentPreview } from '../Payments/model';
import { blockerAsErr, PaymentError } from '../Payments/PaymentError';
import { closedOf, closedWords, movedOf, movedWords, type Closed, type Moved } from './closed';
import { OffButton } from './OffButton';
import { forgetIntent, heldIntent, markNothingBooked, markSent } from './payIntent';
import { amountText } from './paySelection';
import { rateText } from './rateText';
import '../Payments/Payments.css';
import './PayLine.css';

/** What a missing part of one invoice is. The engine says which of them it can book (`restOptions`). */
type Rest = 'open' | 'skonto' | 'bank_fee' | 'write_off';

interface Settlement {
  allocations: (AllocationRequest & { paymentAmountMinor?: number })[];
  dueMinor: number;
  onAccountMinor: number;
  restMinor: number;
  rest: Rest;
  restOptions: Rest[];
}

export interface BookedPayment {
  paymentId: string;
  amountMinor: number;
  currency: string;
  /** The answer had been lost and the payment was found afterwards. */
  late: boolean;
  /** It was booked before these figures may have been read (another tab, a page loaded again), not by the press just made. */
  earlier?: true;
  /** What the customer owes after it, and the Guthaben, by the booking's own answer; absent for a payment found by its key. */
  owedAfterMinor?: number;
  creditMinor?: number;
  /** The currency of these two when it is not the payment's. */
  owedCurrency?: string;
  /** The rate it was booked at, as the preview before the press said it; absent for one in the book's own currency. */
  fx?: { rate: string; baseCurrency: string; baseAmountMinor: number; diffMinor: number };
}

/** The words that differ when the money goes out to a supplier. */
const OUTGOING_WORDS: Readonly<Record<string, string>> = {
  owedAfter: 'bills.lines.owedAfter',
  owedAfterName: 'bills.lines.owedAfterName',
  received: 'bills.lines.paidIn',
  'missing.received': 'bills.lines.paidInMissing',
  crossSingle: 'bills.lines.crossSingle',
};

export interface PayLineProps {
  /** `outgoing`: a payment to a supplier on ONE bill (`documentIds` holds its id). Default: money received. */
  direction?: 'incoming' | 'outgoing';
  /** Whose settings rule the line: `<area>.post_mode` and `<area>.pay_account`. */
  area?: 'open_items' | 'payables';
  /** The form, where the caller decides it; else `open_items.pay_in_row`. */
  shape?: 'lines';
  /** Asked right before a press is sent: false sends nothing (the caller says why and reads its figures again). */
  before?: () => Promise<boolean>;
  /**
   * What it shows is known to be old: it stays as it is, its button too, and asks no preview. A press only asks `before`
   * again and never sends a payment; once that finds the figures good, the next press is one on a new preview.
   */
  frozen?: boolean;
  /** A phone: as lines, the names of the fields stand beside them. */
  phone?: boolean;
  workspaceId: string;
  /** The ticked invoices this money is for. None yet: the line says what is missing and books nothing. */
  documentIds: readonly string[];
  /** Every invoice that can be ticked here: a payment sent for any of them without an answer is asked about first. */
  watchIds?: readonly string[];
  customerId: string | null;
  currency: string;
  amount: string;
  onAmountChange: (text: string) => void;
  /** What the person typed per invoice; null: the engine splits, oldest due first. */
  split?: Readonly<Record<string, number>> | null;
  /** What the screen shows as open, per ticked document: the engine books only while it is so. */
  seen: readonly SeenOpen[];
  /** What stands beside the amount once an invoice is ticked: money received and not assigned may be this very money. */
  standing?: readonly string[];
  /** What to tick, offered while nothing is. */
  suggested?: { text: string; onTake: () => void } | null;
  /** Opens the customer's last reminder letter. */
  onLetter?: () => void;
  onBooked: (payment: BookedPayment) => void;
  /** Told the day in the date field, at the start and when it changes. */
  onDate?: (day: string | null) => void;
  /** Another word for the button («Trotzdem zahlen»). */
  verb?: string;
  /** Pay a bill that is on hold all the same. `ask`: the company asks for a reason, so the line has a field for it. */
  override?: 'plain' | 'ask';
  /** The rate the bill was booked at: with it the payment of a foreign bill has a line «Kurs» with its field, and says the difference. */
  bookedRate?: string;
  /** Nothing is open any more (a set-off settled it): the line stays, its button off, and what is owed after it is 0. */
  nothingOpen?: boolean;
  /** Named documents that take no money any more. `refused`: found out by a press, which booked nothing. */
  onClosed?: (closed: Closed[], refused: boolean) => void;
  /** Named documents whose open amount is another one than `seen`. `refused`: found out by a press, which booked nothing. */
  onMoved?: (moved: Moved[], refused: boolean) => void;
  /** The person changed something here: what was said about the figures before is answered. */
  onEdit?: () => void;
  /** The list behind the row has to be read again (a lost answer, or newer figures); `why` is said on the page. */
  onStale: (why?: string) => void;
}

interface Accounts {
  offered: BankAccountOption[];
  links: BankAccountLink[];
  baseCurrency: string;
  /** The engine's offer: last used by this person in the currency, else the only or the main one, else none. */
  start: string | null;
}

/** One answered question. `asked` is the request it answers; anything else on screen may not be booked. */
interface Plan {
  asked: string;
  settlement: Settlement | null;
  request: Omit<RecordPaymentFields, 'idempotencyKey'> | null;
  preview: PaymentPreview | null;
  error: Err | null;
}

/** The answers to one question per invoice as one; a rest is named for one invoice only. */
function joined(parts: readonly Settlement[]): Settlement {
  if (parts.length === 1) return parts[0]!;
  const add = (of: (s: Settlement) => number) => parts.reduce((n, s) => n + of(s), 0);
  return {
    allocations: parts.flatMap((s) => s.allocations),
    dueMinor: add((s) => s.dueMinor),
    onAccountMinor: add((s) => s.onAccountMinor),
    restMinor: add((s) => s.restMinor),
    rest: 'open',
    restOptions: [],
  };
}

/** What the rate of the payment makes beside the rate the bill was booked at: more francs than were owed is a loss. */
export function FxDifference({ diffMinor, bookedRate, baseCurrency, phone }: { diffMinor: number; bookedRate: string; baseCurrency: string; phone: boolean }) {
  const t = useT();
  return <RowLine tone="sum" detail={t(diffMinor > 0 ? 'bills.lines.fxLoss' : 'bills.lines.fxGain', { rate: rateText(bookedRate) })} amount={`${phone ? `${baseCurrency} ` : ''}${amountText(Math.abs(diffMinor))}`} />;
}

type Lost = 'checking' | 'unknown' | 'nothing' | null;

const LetterGlyph = KIND_GLYPHS.sales;
const NONE: readonly string[] = [];

const isLost = (r: RestResponse) => isErr(r.body) && (r.body.error === 'transport_error' || r.status >= 500);

export function PayLine({ direction = 'incoming', area = 'open_items', shape: shapeGiven, before, workspaceId, documentIds, watchIds = NONE, customerId, currency, amount, onAmountChange, split = null, seen, standing = NONE, suggested = null, phone = false, onLetter, onBooked, onDate, nothingOpen = false, frozen = false, verb: verbGiven, override, bookedRate, onClosed, onMoved, onEdit, onStale }: PayLineProps) {
  const t = useT();
  const client = useClient();
  const holdsPay = useCan(CAP.pay);
  const holdsPost = useCan(CAP.post);
  const allowed = holdsPay && holdsPost;
  const [postMode] = usePref<string>(`${area}.post_mode`);
  const [shapeOwn] = usePref<string>('open_items.pay_in_row');
  const shape = shapeGiven ?? shapeOwn;
  const [startWith] = usePref<string>(`${area}.pay_account`);
  const out = direction === 'outgoing';
  /** As lines to a supplier the fields stay without the right, only the button is locked: what would be booked may be read. */
  const reads = allowed || (out && shape === 'lines');
  /** The key of a word of this line: a payment to a supplier has a few of its own. */
  const w = (key: string): string => (out ? OUTGOING_WORDS[key] : undefined) ?? `openItems.pay.${key}`;

  const [date, setDate] = useState<string | null>(() => bookToday());
  const tellDate = useRef(onDate);
  tellDate.current = onDate;
  useEffect(() => {
    tellDate.current?.(date);
  }, [date]);
  const [received, setReceived] = useState('');
  /** The rate the person typed; null: the engine's own rate of the day. */
  const [rateTyped, setRateTyped] = useState<string | null>(null);
  const [why, setWhy] = useState('');
  const [rest, setRest] = useState<Rest>('open');
  const [accounts, setAccounts] = useState<Accounts | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [refusal, setRefusal] = useState<Err | null>(null);
  const [lost, setLost] = useState<Lost>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(0);
  /** The guard against a double click: state is a render behind, a ref is not. */
  const sending = useRef(false);
  /** The key this line pressed without an answer, on the figures it still shows. */
  const unanswered = useRef<string | null>(null);
  /** The pointer went down on this line's own button. */
  const pressed = useRef(false);
  /**
   * Booked: this line never sends again. Until the list behind it is read again its figures are the old ones, and a second
   * press would be refused. The caller gives the next payment a new line (`key`) once the figures are read again.
   */
  const [done, setDone] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The accounts money can arrive on: the engine's own rule, the one `record_payment` enforces.
  useEffect(() => {
    if (!reads) return undefined;
    let live = true;
    setAccountsFailed(false);
    void (async () => {
      const [chart, money, banks, profile, offer] = await Promise.all([
        client.call('list_accounts', { workspaceId }),
        client.call('list_money_accounts', { workspaceId }),
        client.call('list_bank_accounts', { workspaceId }),
        client.call('get_company_profile', { workspaceId }),
        client.call('suggest_payment_matches', { workspaceId, direction, currency, bankAccount: true }),
      ]);
      if (!live) return;
      if (isErr(chart.body)) {
        setAccountsFailed(true);
        return;
      }
      const ids = isErr(money.body) ? null : new Set(asArray<{ id: string }>(money.body.accounts).map((a) => a.id));
      const base = isErr(profile.body) ? undefined : (profile.body.profile as { baseCurrency?: unknown } | undefined)?.baseCurrency;
      const offered = asArray<BankAccountOption>(chart.body.accounts).filter((a) => !a.archived && (ids === null ? /^10[0-2]/.test(a.number) : ids.has(a.id)));
      const start = isErr(offer.body) ? null : ((offer.body.bankAccount as { id?: string } | null | undefined)?.id ?? null);
      setAccounts({
        offered,
        start: offered.some((a) => a.id === start) ? start : null,
        links: isErr(banks.body) ? [] : asArray<BankAccountLink>(banks.body.bankAccounts),
        baseCurrency: typeof base === 'string' ? base : 'CHF',
      });
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, reading, reads, currency, direction]);

  const accountId = chosen ?? (startWith === 'ask' ? null : (accounts?.start ?? null));
  // An account carries its Bankkonto's currency; without a Bankkonto (the till) it is kept in the book's own.
  const linked = accounts === null ? [] : accounts.links.filter((l) => l.ledgerAccountId === accountId && !l.archived).map((l) => l.currency);
  const accountCurrency = linked.length === 0 ? (accounts?.baseCurrency ?? currency) : linked.includes(currency) ? currency : linked[0]!;
  const cross = accountId !== null && accountCurrency !== currency;

  const rates = bookedRate !== undefined && !cross && currency !== (accounts?.baseCurrency ?? currency);
  // As typed, with a decimal point: the engine reads and judges it.
  const fxRate = !rates || rateTyped === null || rateTyped.trim() === '' ? null : rateTyped.trim().replace(',', '.');
  const amountMinor = parseAmountToMinor(amount);
  const receivedMinor = parseAmountToMinor(received);
  const ready = documentIds.length > 0 && date !== null && accountId !== null && amountMinor !== null && amountMinor > 0 && (!cross || (receivedMinor !== null && receivedMinor > 0));
  const asked = JSON.stringify([workspaceId, documentIds, customerId, currency, date, amountMinor, accountId, cross ? receivedMinor : null, rest, split, seen, reading, direction, fxRate, override ?? null, override === 'ask' ? why.trim() : '']);

  // One question at a time; an answer to an older one never lands (`live`) and never enables the button (`asked`).
  useEffect(() => {
    if (!ready || !reads || frozen) return;
    let live = true;
    const timer = setTimeout(() => {
      void (async () => {
        const propose = async (ids: readonly string[], minor: number): Promise<Settlement | Err> => {
          // To a supplier: the amount as typed on the one bill. The preview refuses what the bill does not take.
          if (out) return { allocations: ids.map((id) => ({ documentId: id, targetKind: 'vendor_bill', amountMinor: minor })), dueMinor: 0, onAccountMinor: 0, restMinor: 0, rest: 'open', restOptions: [] };
          const found = await client.call('suggest_payment_matches', {
            workspaceId,
            direction: 'incoming',
            currency,
            amountMinor: minor,
            documentIds: [...ids],
            rest: ids.length === 1 ? rest : 'open',
            // The proposal of the form's own day: which Skonto can be booked depends on it (US-A14.30).
            date: date as string,
            ...(customerId === null ? {} : { counterpartyId: customerId }),
          });
          if (isErr(found.body)) return found.body;
          return (found.body.settlement as Settlement | undefined) ?? { ok: false, error: 'invalid_input' };
        };
        // The person's own split is asked invoice by invoice, so each one keeps the engine's rules (its Mahngebühr, its
        // credit note); the preview then judges the whole.
        const answered =
          split !== null && documentIds.length > 1
            ? await Promise.all(documentIds.map((id) => propose([id], split[id] ?? 0)))
            : [await propose(documentIds, amountMinor as number)];
        if (!live) return;
        const refusals = answered.filter((a): a is Err => 'error' in a);
        if (refusals.length > 0) {
          const closed = refusals.flatMap((r) => closedOf(r) ?? []);
          const refused: Err = closed.length > 0 ? { ok: false, error: 'documents_not_payable', documents: closed } : refusals[0]!;
          setPlan({ asked, settlement: null, request: null, preview: null, error: refused });
          return;
        }
        const settlement = joined(answered as Settlement[]);
        // The bank received another currency: the engine wants both figures of the one item, and splits none of them.
        const single = settlement.allocations.length === 1 && settlement.onAccountMinor === 0;
        if (cross && !single) {
          setPlan({ asked, settlement, request: null, preview: null, error: null });
          return;
        }
        const request: Omit<RecordPaymentFields, 'idempotencyKey'> = {
          workspaceId,
          direction,
          date: date as string,
          currency: cross ? accountCurrency : currency,
          amountMinor: (cross ? receivedMinor : amountMinor) as number,
          bankAccountId: accountId as string,
          counterpartyId: customerId,
          ...(out ? { counterpartyKind: 'supplier' } : {}),
          allocations: cross ? settlement.allocations.map((a) => ({ ...a, paymentAmountMinor: receivedMinor as number })) : settlement.allocations,
          // The engine compares what was seen for money received only; to a supplier it would be an input error.
          ...(out ? {} : { seenOpen: seen }),
          ...(fxRate === null ? {} : { fxRate }),
          ...(override === undefined ? {} : { overrideHold: true as const }),
          ...(override === 'ask' && why.trim() !== '' ? { overrideHoldReason: why.trim() } : {}),
        };
        const answer = await client.call('preview_payment', previewPaymentRequest(request));
        if (!live) return;
        const preview = isErr(answer.body) ? null : (answer.body as unknown as PaymentPreview);
        setPlan({ asked, settlement, request, preview, error: isErr(answer.body) ? answer.body : preview?.error ? blockerAsErr(preview.error) : null });
      })();
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `asked` holds every value the request is built from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, asked, ready, reads, frozen]);

  const finish = useCallback(
    (payment: BookedPayment) => {
      // An earlier payment may be in these figures already, so the line stays usable: `seenOpen` refuses it if they are old.
      if (alive.current && payment.earlier !== true) setDone(true);
      if (alive.current && payment.earlier === true) setReading((n) => n + 1);
      onBooked(payment);
    },
    [onBooked],
  );
  /** What did this key book? The one question after a lost answer, asked before anything else may be pressed. */
  const check = useCallback(
    async (key: string) => {
      setLost('checking');
      const response = await client.call('list_payments', { workspaceId, idempotencyKey: key });
      if (isErr(response.body)) {
        if (alive.current) setLost('unknown');
        return;
      }
      const booked = asArray<{ id: string; amountMinor: number; currency: string; status: string }>(response.body.payments)[0];
      if (booked !== undefined) {
        forgetIntent(workspaceId, key);
        if (alive.current) setLost(null);
        // Booked, and taken back since: nothing stands, and the next press is a payment of its own.
        if (booked.status === 'reversed') {
          if (alive.current) setReading((n) => n + 1);
          onStale(t('openItems.pay.bookedReversed', { amount: formatMoney(booked.amountMinor, booked.currency) }));
          return;
        }
        finish({ paymentId: booked.id, amountMinor: booked.amountMinor, currency: booked.currency, late: true, ...(unanswered.current === key ? {} : { earlier: true as const }) });
        return;
      }
      markNothingBooked(workspaceId, key);
      unanswered.current = null;
      if (!alive.current) return;
      setLost('nothing');
      setReading((n) => n + 1);
      onStale();
    },
    [client, workspaceId, finish, onStale, t],
  );
  const checkNow = useRef(check);
  checkNow.current = check;

  // A row opened (or a page loaded) over an unanswered payment asks first, whatever is ticked in it.
  const items = [...new Set([...watchIds, ...documentIds])].join(' ');
  useEffect(() => {
    const held = heldIntent(workspaceId, items.split(' '));
    if (held !== null && held.pending) void checkNow.current(held.key);
  }, [workspaceId, items]);

  const answers = plan !== null && plan.asked === asked ? plan : null;
  const canPost = allowed && !frozen && ready && !busy && !done && lost !== 'checking' && lost !== 'unknown' && answers !== null && answers.request !== null && answers.preview !== null && answers.error === null;

  /** The button of a line that is known to be old: it works, and what it does is ask again. */
  const canAsk = allowed && frozen && before !== undefined && ready && !busy && !done && lost !== 'checking' && lost !== 'unknown';

  // What the engine knows better than the list: named once per answer, and the list is read again.
  const told = useRef<string | null>(null);
  const closed = closedOf(answers?.error ?? null);
  const moved = movedOf(answers?.error ?? null);
  /** The refused press the next answer still belongs to. */
  const pressRefused = useRef(false);
  useEffect(() => {
    if (told.current === asked || (closed === null && moved === null)) return;
    told.current = asked;
    if (closed !== null) {
      const words = closedWords(t, closed);
      onStale(pressRefused.current ? t('openItems.pay.nothingBooked', { what: words }) : words);
      onClosed?.(closed, pressRefused.current);
      return;
    }
    onMoved?.(moved!, pressRefused.current);
    onStale();
  });

  const askAgain = async () => {
    if (!canAsk || sending.current) return;
    sending.current = true;
    setBusy(true);
    setAsking(false);
    const good = await before();
    sending.current = false;
    if (!alive.current) return;
    setBusy(false);
    if (good) setReading((n) => n + 1);
  };

  const post = async () => {
    if (frozen) return askAgain();
    if (!canPost || sending.current || answers?.request == null) return;
    const request = answers.request;
    // Another tab sent one meanwhile and has no answer: find out before anything is sent.
    const open = heldIntent(workspaceId, items.split(' '));
    if (open !== null && open.pending) {
      setAsking(false);
      void check(open.key);
      return;
    }
    const earlier = heldIntent(workspaceId, documentIds)?.key ?? null;
    const key = earlier ?? crypto.randomUUID();
    sending.current = true;
    setBusy(true);
    setAsking(false);
    setRefusal(null);
    setLost(null);
    // The trace is left at the press, before anything is awaited: a row closed and opened again while `before` reads
    // finds this intent and its key, so the two presses are one payment to the engine and never two.
    markSent(workspaceId, documentIds, key);
    if (before !== undefined && !(await before())) {
      sending.current = false;
      if (alive.current) setBusy(false);
      // A key that was held before this press may have booked late (a page that died over its answer): the engine says
      // whether it did, so the changed bill is never explained as "nothing booked" when that payment is the change.
      if (earlier !== null) {
        await check(key);
        return;
      }
      markNothingBooked(workspaceId, key);
      if (alive.current) setReading((n) => n + 1);
      return;
    }
    const response = await client.call('record_payment', recordPaymentRequest({ ...request, idempotencyKey: key }));
    sending.current = false;
    if (alive.current) setBusy(false);
    if (!isErr(response.body)) {
      forgetIntent(workspaceId, key);
      const after = response.body.after as AfterPayment | undefined;
      finish({
        paymentId: String(response.body.paymentId ?? ''),
        amountMinor: request.amountMinor,
        currency: request.currency ?? currency,
        late: false,
        ...(after === undefined ? {} : { owedAfterMinor: after.owedMinor, creditMinor: after.surplusMinor }),
        ...(request.currency === currency ? {} : { owedCurrency: currency }),
        ...(answers.preview?.fx == null ? {} : { fx: { rate: answers.preview.fx.rate, baseCurrency: answers.preview.fx.baseCurrency, baseAmountMinor: answers.preview.fx.baseAmountMinor, diffMinor: answers.preview.fx.realisedDiffMinor } }),
      });
      return;
    }
    // Silence, or this key has already booked something else: the engine knows which payment it is.
    if (isLost(response) || response.body.error === 'idempotency_key_conflict') {
      unanswered.current = isLost(response) ? key : null;
      await check(key);
      return;
    }
    markNothingBooked(workspaceId, key);
    if (!alive.current) return;
    pressRefused.current = true;
    const now = movedOf(response.body);
    if (now === null) setRefusal(response.body);
    else {
      onMoved?.(now, true);
      // An invoice that wants nothing any more may leave with its row, so the page says it.
      onStale(now.some((m) => m.openMinor === 0) ? t('openItems.pay.nothingBooked', { what: movedWords(t, now) }) : undefined);
    }
    if (now === null && response.body.error === 'open_amount_changed') onStale();
    setReading((n) => n + 1);
  };

  const verb = verbGiven ?? t('openItems.pay.post');
  // Who may not book reads what it would be, and no refusal of a press that cannot happen.
  const error = allowed ? (refusal ?? answers?.error ?? null) : null;
  const named = closedOf(error);
  // An open amount that changed stands beside the invoice (`onMoved`).
  const words = named !== null ? closedWords(t, named) : null;
  // The last answer stays on screen while the next one is read, so nothing jumps while typing.
  const last = plan !== null && plan.error === null && documentIds.length > 0 ? plan : null;
  const settlement = last?.settlement ?? null;
  const shown = last?.preview ?? null;
  /** What is missing, what stays owed and what becomes a Guthaben: one answer, so no two of them can disagree. */
  // To a supplier the preview's own row says what the bill still wants after this money.
  const after = shown?.after ?? (out && shown !== null && shown.rows.length > 0 ? { missingMinor: 0, surplusMinor: 0, owedMinor: shown.rows.reduce((n, row) => n + row.resultingOpenMinor, 0) } : null);
  const effect: string[] = [];
  if (settlement !== null && shown !== null && after !== null && (answers === null || answers.error === null)) {
    effect.push(t(w('owedAfter'), { amount: amountText(after.owedMinor) }));
    if (after.surplusMinor > 0) effect.push(t('openItems.pay.credit', { amount: amountText(after.surplusMinor) }));
    const vat = shown.rows[0]?.skontoVatMinor ?? 0;
    if (settlement.rest === 'skonto' && vat > 0) effect.push(t('openItems.pay.skontoVat', { amount: formatMoney(vat, currency) }));
    // Money in another currency than the bill's, with no rate of its own: what the typed amount books beside the bill
    // is a difference on an account of its own, so every line of the booking is named before the press.
    if (out && shown.fx === null && shown.legs.length > 2) {
      effect.push(shown.legs.map((leg) => `${leg.accountNumber} ${t(leg.debitMinor > 0 ? 'bills.lines.legDebit' : 'bills.lines.legCredit')} ${formatMoney(leg.debitMinor > 0 ? leg.debitMinor : leg.creditMinor, accounts?.baseCurrency ?? currency)}`).join(', '));
    }
    // With a line of its own the rate and the difference are said there.
    if (shown.fx !== null && !rates) {
      effect.push(t('openItems.pay.rate', { rate: shown.fx.rate, amount: formatMoney(shown.fx.baseAmountMinor, shown.fx.baseCurrency) }));
      const diff = shown.fx.realisedDiffMinor;
      if (diff !== 0) effect.push(t('openItems.pay.fxDiff', { amount: formatMoney(diff, shown.fx.baseCurrency) }));
    }
  }

  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    setRefusal(null);
    setAsking(false);
    pressRefused.current = false;
    if (lost === 'nothing') setLost(null);
    onEdit?.();
    set(value);
  };
  // A tick is an edit too, made outside this line. Asking and a refusal were about the figures before it.
  const question = [items, documentIds.join(' '), amount, JSON.stringify(seen)].join('|');
  const was = useRef(question);
  useEffect(() => {
    if (was.current === question) return;
    was.current = question;
    // A press that went down over the figures of before is not one on these.
    pressed.current = false;
    pressRefused.current = false;
    setAsking(false);
    setRefusal(null);
    setLost((now) => (now === 'nothing' ? null : now));
  }, [question]);
  // What a missing part is was said of one invoice; another one starts at «bleibt offen» again.
  const only = documentIds.join(' ');
  const wasOnly = useRef(only);
  useEffect(() => {
    if (wasOnly.current !== only) setRest('open');
    wasOnly.current = only;
  }, [only]);

  const lostText = lost === 'checking' ? t('openItems.pay.lost.checking') : lost === 'unknown' ? t('openItems.pay.lost.unknown') : lost === 'nothing' ? t('openItems.pay.lost.nothing') : null;
  const restOptions = documentIds.length === 1 ? (settlement?.restOptions ?? []) : [];
  const missing =
    documentIds.length === 0
      ? t('openItems.pay.missing.invoice')
      : amountMinor === null || amountMinor === 0
        ? t('openItems.pay.missing.amount')
        : date === null
          ? t('openItems.pay.missing.date')
          : accounts !== null && accountId === null
            ? t('openItems.pay.missing.account')
            : cross && (receivedMinor === null || receivedMinor === 0)
              ? t(w('missing.received'))
              : override === 'ask' && why.trim() === ''
                ? t('bills.panel.reasonFirst')
                : null;
  /** Not the click of this line: a second click of the last one, or a press that began before it stood here. */
  const strays = (event: { detail: number }): boolean => {
    const began = pressed.current;
    pressed.current = false;
    return event.detail >= 2 || (event.detail === 1 && !began);
  };
  const press = { onPointerDown: () => { pressed.current = true; } };
  const debit = shown?.legs.find((leg) => leg.debitMinor > 0);
  const credit = shown?.legs.find((leg) => leg.creditMinor > 0);

  const letter = onLetter === undefined ? null : (
    <button type="button" className="btn btn--secondary btn--sm" onClick={onLetter}>
      <LetterGlyph size={16} />
      {t('openItems.pay.letter')}
    </button>
  );
  const lines = shape === 'lines';
  if (!allowed && !reads) {
    if (lines) return <RowLine tone="main" what={t('openItems.pay.what')} act={<OffButton label={verb} reason={t('openItems.pay.noRight')} lock tall />} />;
    return (
      <div className="pay-line">
        <span className="pay-line-acts">
          {letter}
          <OffButton label={verb} reason={t('openItems.pay.noRight')} lock />
        </span>
      </div>
    );
  }

  const size = lines ? '' : ' btn--sm';
  const button = (
    <>
          {!allowed ? (
            <OffButton label={verb} reason={t('openItems.pay.noRight')} lock tall={lines} />
          ) : nothingOpen && out ? (
            <OffButton label={verb} reason={t('bills.lines.nothingOpen')} tall={lines} />
          ) : missing !== null ? (
            <OffButton label={verb} reason={missing} tall={lines} />
          ) : asking ? (
            <>
              <span>{t('openItems.pay.ask')}</span>
              <button type="button" className={`btn btn--secondary${size}`} autoFocus onClick={() => setAsking(false)}>{t('openItems.pay.askNo')}</button>
              {/* The second click of a double click on the first button lands here and is not an answer. */}
              <button type="button" className={`btn btn--primary${size}`} disabled={!canPost && !canAsk} {...press} onClick={(event) => { if (!strays(event)) void post(); }}>{verb}</button>
            </>
          ) : (
            <button type="submit" className={`btn btn--primary${size}`} disabled={!canPost && !canAsk} {...press} onClick={(event) => { if (strays(event)) event.preventDefault(); }} data-reading={(answers === null && ready) || undefined} aria-busy={busy || undefined}>{verb}</button>
          )}
    </>
  );
  const notes = (
    <>
      {cross && settlement !== null && answers?.request === null && answers.error === null && (
        <p className="pay-line-note" role="alert">{t(w('crossSingle'), { currency: accountCurrency })}</p>
      )}
      {lostText !== null && (
        <p className="pay-line-note" role={lost === 'checking' ? 'status' : 'alert'}>
          <span>{lostText}</span>
          {lost === 'unknown' && (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => { const held = heldIntent(workspaceId, items.split(' ')); if (held !== null) void check(held.key); }}>
              {t('openItems.pay.lost.again')}
            </button>
          )}
        </p>
      )}
      {accountsFailed && <PaymentError error={{ ok: false, error: 'transport_error' }} onRetry={() => setReading((n) => n + 1)} />}
      {error !== null && movedOf(error) === null && lost !== 'unknown' && (words !== null ? (
        <p className="pay-line-note" role="alert">{words}</p>
      ) : (
        <PaymentError error={error} currency={currency} onRetry={error.error === 'transport_error' ? () => setReading((n) => n + 1) : undefined} />
      ))}
    </>
  );

  const form = {
    'data-shape': shape,
    'aria-label': verb,
    onKeyDown: (event: KeyboardEvent<HTMLFormElement>) => {
      // A key held down is one press.
      if (event.key === 'Enter' && event.repeat) event.preventDefault();
    },
    onSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (canAsk) return void askAgain();
      if (!canPost || asking) return;
      if (postMode === 'ask') setAsking(true);
      else void post();
    },
  };

  /**
   * As lines on the list's columns (the owner's pick of 24.12.2026): the payment is the first line, account under the
   * list's names, date under its dates, amount under its amounts, the one button in its last column. What the customer
   * owes after it is the line below, its amount under the same amounts. Everything else it has to say is a line too.
   */
  if (lines) {
    /** What they owe after it: only while the fields make a question the engine answered. An emptied amount says nothing. */
    const owed = effect.length === 0 || after === null || missing !== null ? null : after.owedMinor;
    const more = owed === null ? [] : effect.slice(1);
    /** A phone, and an amount in another currency than the list's, name it. */
    const named = phone || rates ? `${currency} ` : '';
    const diff = rates && owed !== null ? (shown?.fx?.realisedDiffMinor ?? 0) : 0;
    return (
      <form className="pay-lines" {...form}>
        {rates && (
          <RowLine
            className="pay-lines-rate"
            what={t('bills.lines.rate')}
            detail={
              <span className="pay-lines-rate-field">
                {t('bills.lines.rateOne', { currency, base: accounts!.baseCurrency })}
                <input className="field t-num" inputMode="decimal" autoComplete="off" aria-label={t('bills.lines.rate')} value={rateTyped ?? rateText(shown?.fx?.rate ?? '')} onChange={(event) => edit(setRateTyped)(event.target.value)} />
              </span>
            }
            date={date === null ? null : formatDate(date)}
            amount={shown?.fx == null ? null : `${phone ? `${shown.fx.baseCurrency} ` : ''}${amountText(shown.fx.baseAmountMinor)}`}
          />
        )}
        {override === 'ask' && (
          <RowLine
            what={t('bills.panel.dueReason')}
            detail={<input className="field pay-lines-why" aria-label={t('bills.panel.dueReason')} maxLength={500} value={why} onChange={(event) => edit(setWhy)(event.target.value)} />}
          />
        )}
        <RowLine
          tone="main"
          what={t('openItems.pay.what')}
          detail={
            <>
              {phone && <span className="pay-lines-name">{t('openItems.pay.account')}</span>}
              <Select
                ariaLabel={t('openItems.pay.account')}
                value={accountId ?? ''}
                disabled={accounts === null}
                placeholder={t('openItems.pay.chooseAccount')}
                onChange={edit(setChosen)}
                options={(accounts?.offered ?? []).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
              />
            </>
          }
          date={
            <>
              {phone && <span className="pay-lines-name">{t('openItems.pay.date')}</span>}
              <DateField ariaLabel={t('openItems.pay.date')} value={date} onChange={edit(setDate)} />
            </>
          }
          amount={
            <>
              {phone && <span className="pay-lines-name">{t('openItems.pay.amount', { currency })}</span>}
              {rates ? (
                <span className="pay-lines-money" data-currency={currency}>
                  <input className="field t-num" inputMode="decimal" autoComplete="off" aria-label={t('openItems.pay.amount', { currency })} value={amount} onChange={(event) => edit(onAmountChange)(event.target.value)} />
                </span>
              ) : (
                <input className="field t-num" inputMode="decimal" autoComplete="off" aria-label={t('openItems.pay.amount', { currency })} value={amount} onChange={(event) => edit(onAmountChange)(event.target.value)} />
              )}
            </>
          }
          act={button}
        />
        {restOptions.length > 1 && (
          <RowLine
            what={t('openItems.pay.restWhat')}
            detail={<Select ariaLabel={t('openItems.pay.rest', { amount: formatMoney(after?.missingMinor ?? settlement!.restMinor, currency) })} value={settlement!.rest} onChange={(value) => edit(setRest)(value as Rest)} options={restOptions.map((value) => ({ value, label: t(`openItems.pay.restAs.${value}`) }))} />}
            amount={amountText(after?.missingMinor ?? settlement!.restMinor)}
          />
        )}
        {cross && (
          <RowLine
            detail={t(w('received'), { currency: accountCurrency })}
            amount={<input className="field t-num" inputMode="decimal" autoComplete="off" aria-label={t(w('received'), { currency: accountCurrency })} value={received} onChange={(event) => edit(setReceived)(event.target.value)} />}
          />
        )}
        <RowLine
          tone="sum"
          detail={
            <>
              <span aria-hidden="true">{t(w('owedAfterName'))}</span>
              {/* The whole sentence for a reader, as the other forms say it. */}
              <span className="visually-hidden" role="status" aria-busy={answers === null && last !== null ? true : undefined}>{owed === null ? '' : effect[0]}</span>
            </>
          }
          // On a phone the line stands alone, so its amount names the currency (the picked page).
          amount={owed === null ? (nothingOpen ? <span aria-hidden="true">{named}{amountText(0)}</span> : null) : <span aria-hidden="true" data-negative={owed < 0 || undefined}>{named}{amountText(owed)}</span>}
          below={
            <>
              {more.length > 0 && <p className="pay-lines-more t-num">{more.map((part) => <span key={part}>{part}</span>)}</p>}
              {notes}
            </>
          }
        />
        {diff !== 0 && <FxDifference diffMinor={diff} bookedRate={bookedRate as string} baseCurrency={shown!.fx!.baseCurrency} phone={phone} />}
        {suggested !== null && <RowLine detail={suggested.text} act={<button type="button" className="btn btn--secondary" onClick={suggested.onTake}>{t('openItems.pay.take')}</button>} />}
        {documentIds.length > 0 && standing.map((text) => <RowLine key={text} detail={<span className="pay-line-unassigned t-num">{text}</span>} />)}
      </form>
    );
  }

  return (
    <form className="pay-line" {...form}>
      <Field label={t('openItems.pay.date')} size="full" className="pay-line-field">
        <DateField value={date} onChange={edit(setDate)} />
      </Field>
      <Field label={t('openItems.pay.amount', { currency })} size="full" className="pay-line-field pay-line-amount">
        <input className="field t-num" inputMode="decimal" autoComplete="off" value={amount} onChange={(event) => edit(onAmountChange)(event.target.value)} />
      </Field>
      {documentIds.length > 0 && standing.map((text) => <span key={text} className="pay-line-unassigned t-num">{text}</span>)}
      {restOptions.length > 1 && (
        <Field label={t('openItems.pay.rest', { amount: formatMoney(after?.missingMinor ?? settlement!.restMinor, currency) })} size="full" className="pay-line-field">
          <Select value={settlement!.rest} onChange={(value) => edit(setRest)(value as Rest)} options={restOptions.map((value) => ({ value, label: t(`openItems.pay.restAs.${value}`) }))} />
        </Field>
      )}
      <Field label={t('openItems.pay.account')} size="full" className="pay-line-field pay-line-account">
        <Select
          value={accountId ?? ''}
          disabled={accounts === null}
          placeholder={t('openItems.pay.chooseAccount')}
          onChange={edit(setChosen)}
          options={(accounts?.offered ?? []).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
        />
      </Field>
      {cross && (
        <Field label={t('openItems.pay.received', { currency: accountCurrency })} size="full" className="pay-line-field pay-line-amount">
          <input className="field t-num" inputMode="decimal" autoComplete="off" value={received} onChange={(event) => edit(setReceived)(event.target.value)} />
        </Field>
      )}
      {shape === 'form' && debit !== undefined && credit !== undefined && (
        <span className="pay-line-legs t-num">
          {debit.accountNumber} <ArrowAnGlyph size={14} role="img" aria-hidden={undefined} aria-label={t('openItems.pay.to')} /> {credit.accountNumber} {credit.accountLabel}
        </span>
      )}

      {/* What it does, beside the button that does it, and always there: its words change, nothing moves. */}
      <span className="pay-line-end">
        <span className="pay-line-effect t-num" role="status" aria-busy={answers === null && last !== null ? true : undefined}>
          {suggested !== null ? (
            <span>
              {suggested.text} · <button type="button" className="pay-line-take" onClick={suggested.onTake}>{t('openItems.pay.take')}</button>
            </span>
          ) : (
            effect.map((part) => <span key={part}>{part}</span>)
          )}
        </span>
        <span className="pay-line-acts">
          {letter}
          {button}
        </span>
      </span>

      {notes}
    </form>
  );
}
