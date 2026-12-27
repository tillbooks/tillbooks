/**
 * THE FORMS OF A BILL'S THREE DOTS, DOCKED BESIDE THE LIST (the owner's pick of 26.12.2026, `payables.row_acts =
 * run_and_menu`): «Bearbeiten», «In Teilen zahlen» and «Gutschrift erfassen» stand in the one docked panel (S8) as the
 * picked page draws them. The list stays usable and the bill's row stays open.
 *
 *  - Bearbeiten: what the bill holds, and two fields, stored one by one as each is left (`update_vendor_bill_reference`).
 *  - In Teilen zahlen: Keine, 2, 3 or 4 equal parts a month apart, stored with the press (`set_vendor_bill_parts`).
 *  - Gutschrift erfassen: a text and an amount, created and booked in one press.
 *
 * What a form of a drawing has no room for is one press away: the head's «open» leads to the whole editor of the bill, or
 * to the whole form of a credit note. EVERY FIGURE SHOWN IS THE ENGINE'S, except the split into equal parts, which is made
 * here and checked there (the parts must add up to what the bill owes).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatDate, useT } from '../../i18n';
import { addMonths } from '../../components/DateCalendar';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import { DockedPanel } from '../../components/workspace/DockedPanel';
import { ErrorBanner } from '../../components/states';
import type { ToastState } from '../Agent/DecisionToast';
import { formatReference } from '../Bank/model';
import { amountText } from '../OpenItems/paySelection';
import { BillPartsForm } from './BillParts';
import { forgetCredit, heldCredit, holdCredit, type CreditIntent } from './creditIntent';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { parseAmountToMinor, todayIso, type BillPart, type VendorBill } from './model';

export type DockKind = 'edit' | 'parts' | 'credit';

export interface BillDockProps {
  kind: DockKind;
  bill: VendorBill;
  workspaceId: string;
  baseCurrency: string;
  canPost: boolean;
  onClose: () => void;
  /** Something was stored: the list is read again, the panel stays. */
  onChanged: () => void;
  /** The credit note is booked: the panel has done its work. */
  onCredited: () => void;
  /** A credit note of an earlier press turned out to be booked: the credits are read again, the panel stays. */
  onCreditFound: () => void;
  /** The whole editor of the bill. */
  onEditor: () => void;
  /** The whole form of a credit note, for this bill. */
  onCreditForm: () => void;
  onSay: (toast: Omit<ToastState, 'id'>) => void;
}

/** What a bill is called: the number its row in the list shows. One without a number of ours (carried forward) has the supplier's. */
export const billName = (bill: VendorBill, draft: string): string => bill.entryNumber ?? (bill.status === 'draft' ? draft : (bill.vendorReference ?? draft));

/**
 * `n` equal parts of what is still open, a month apart. The first takes the Rappen that do not divide, as drawn, and what
 * is settled already: the engine wants all the parts together to be what the bill owed at first, and settles the first
 * part first. Null where there is less than a Rappen for each.
 */
export function equalParts(bill: Pick<VendorBill, 'payableMinor' | 'openMinor' | 'dueDate' | 'billDate' | 'parts'>, n: number): { dueDate: string; amountMinor: number }[] | null {
  const each = Math.floor(bill.openMinor / n);
  if (each <= 0) return null;
  const first = bill.parts?.[0]?.dueDate ?? bill.dueDate ?? bill.billDate;
  return Array.from({ length: n }, (_, i) => ({ dueDate: addMonths(first, i), amountMinor: i === 0 ? bill.payableMinor - each * (n - 1) : each }));
}

/** Parts as `equalParts` makes them, whatever was paid since. Others were agreed by hand and are shown with their fields. */
export function areEqual(parts: readonly BillPart[], settledMinor: number): boolean {
  const [first, second] = parts;
  if (first === undefined || second === undefined || parts.length > 4) return false;
  const over = first.amountMinor - second.amountMinor;
  return over >= 0 && over < parts.length + settledMinor && parts.every((p, i) => p.dueDate === addMonths(first.dueDate, i) && (i === 0 || p.amountMinor === second.amountMinor));
}

/** The words of the kind the engine wants beside a payment reference, read from the reference itself. */
export function referenceKind(text: string): 'none' | 'scor' | 'qrr' {
  const compact = text.replace(/\s+/g, '');
  return compact === '' ? 'none' : /^RF/i.test(compact) ? 'scor' : 'qrr';
}

function Fact({ name, small, value, tone, words = false }: { name: ReactNode; small?: string | undefined; value: ReactNode; tone?: 'total'; /** The value is a name that may be long: it wraps, and the label keeps its width. */ words?: boolean }) {
  return (
    <div className="bill-dock-fact" data-tone={tone} data-words={words || undefined}>
      <dt>
        {name}
        {small !== undefined && small !== '' && <> <small>{small}</small></>}
      </dt>
      <dd>{value}</dd>
    </div>
  );
}

/** Has the answer nothing to say about whether it went through? Then the same question keeps its key. */
const isLost = (response: { status: number; body: unknown }): boolean => isErr(response.body as Err) && ((response.body as Err).error === 'transport_error' || response.status >= 500);

/** Refused before the engine looked at the key (no right, sign-in, a book at rest, a busy store): no word about an earlier request. */
const AT_THE_DOOR: ReadonlySet<string> = new Set(['permission_denied', 'forbidden', 'workspace_archived', 'store_busy']);
const atTheDoor = (response: { status: number; body: unknown }): boolean => [0, 401, 403, 429].includes(response.status) || (isErr(response.body as Err) && AT_THE_DOOR.has((response.body as Err).error));

/** One field, stored when it is left and only when it says something new; Escape leaves it as it was. */
function StoredField({ label, stored, off, onStore }: { label: string; stored: string; off: string | undefined; onStore: (text: string) => Promise<string | null> }) {
  const id = useId();
  const [text, setText] = useState(stored);
  const [refused, setRefused] = useState<string | null>(null);
  /** What the engine holds, as far as this field knows: its last answer, or a newer read. */
  const holds = useRef(stored);
  const left = useRef(false);
  useEffect(() => {
    setText((now) => (now === holds.current ? stored : now));
    holds.current = stored;
  }, [stored]);
  const plain = (s: string) => s.replace(/\s+/g, ' ').trim();
  const leave = async () => {
    if (left.current || off !== undefined) return;
    if (plain(text) === plain(holds.current)) {
      setRefused(null);
      return;
    }
    const before = holds.current;
    holds.current = text;
    const why = await onStore(text.trim());
    if (why !== null) holds.current = before;
    setRefused(why);
  };
  return (
    <div className="bill-dock-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="field t-num"
        value={text}
        maxLength={200}
        readOnly={off !== undefined}
        title={off}
        aria-invalid={refused !== null || undefined}
        aria-describedby={refused === null && off === undefined ? undefined : `${id}-why`}
        onFocus={() => { left.current = false; }}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => void leave()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') left.current = true;
          if (event.key === 'Enter') void leave();
        }}
      />
      {refused !== null ? <p id={`${id}-why`} role="alert">{refused}</p> : off !== undefined && <p id={`${id}-why`} className="visually-hidden">{off}</p>}
    </div>
  );
}

interface Line {
  position: number;
  text: string | null;
  accountId: string | null;
  netMinor: number;
}

/** The lines of the bill and the names of their accounts. Null while unread. */
function useBillLines(workspaceId: string, billId: string, stamp: string): { lines: Line[]; accounts: Map<string, string> } | null {
  const client = useClient();
  const [read, setRead] = useState<{ lines: Line[]; accounts: Map<string, string> } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([client.call('get_vendor_bill', { workspaceId, vendorBillId: billId }), client.call('list_accounts', { workspaceId })]).then(([bill, chart]) => {
      if (!live) return;
      const rawLines = isErr(bill.body) ? [] : (bill.body as { lines?: unknown }).lines;
      const rawAccounts = isErr(chart.body) ? [] : (chart.body as { accounts?: unknown }).accounts;
      setRead({
        lines: (Array.isArray(rawLines) ? rawLines : []).flatMap((raw) => {
          const l = raw as { position?: unknown; text?: unknown; accountId?: unknown; netMinor?: unknown };
          return typeof l.netMinor === 'number' && typeof l.position === 'number' ? [{ position: l.position, text: typeof l.text === 'string' && l.text !== '' ? l.text : null, accountId: typeof l.accountId === 'string' ? l.accountId : null, netMinor: l.netMinor }] : [];
        }),
        accounts: new Map((Array.isArray(rawAccounts) ? rawAccounts : []).map((a: { id?: unknown; number?: unknown; name?: unknown }) => [String(a.id ?? ''), `${String(a.number ?? '')} ${String(a.name ?? '')}`.trim()])),
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, billId, stamp]);
  return read;
}

function EditForm({ bill, workspaceId, canPost, onChanged, onSay }: BillDockProps) {
  const t = useT();
  const client = useClient();
  const read = useBillLines(workspaceId, bill.id, `${bill.grossMinor}:${bill.expenseAccountId}`);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  /** One key per question while its answer is out, so a lost answer asks the same again. */
  const keys = useRef(new Map<string, string>());
  /** The two fields go out one after the other, each with only its own value. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const store = (input: Record<string, unknown>): Promise<string | null> => {
    const send = async (): Promise<string | null> => {
      const question = JSON.stringify(input);
      const idempotencyKey = keys.current.get(question) ?? crypto.randomUUID();
      keys.current.set(question, idempotencyKey);
      const response = await client.call('update_vendor_bill_reference', { workspaceId, vendorBillId: bill.id, ...input, idempotencyKey });
      if (!isLost(response)) keys.current.delete(question);
      if (isErr(response.body)) {
        const why = kreditorenErrorMessage(t, response.body);
        // The panel is closed already: a value that was not stored is never lost without a word.
        if (!live.current) onSay({ tone: 'warn', message: why, stays: true });
        return why;
      }
      const twins = (response.body as { possibleDuplicateOf?: unknown }).possibleDuplicateOf;
      if (Array.isArray(twins) && twins.length > 0) onSay({ tone: 'warn', message: t('bills.dock.sameNumber'), stays: true });
      onChanged();
      return null;
    };
    const next = line.current.then(send);
    line.current = next;
    return next;
  };
  const known = (read?.lines ?? []).filter((l) => l.netMinor !== 0 || l.text !== null);
  const accountOf = (id: string | null) => (id === null ? undefined : read?.accounts.get(id));
  const headAccount = [bill.expenseAccountNumber, bill.expenseAccountName].filter(Boolean).join(' ');
  const netMinor = known.length > 0 ? known.reduce((n, l) => n + l.netMinor, 0) : bill.netMinor;
  const off = !canPost ? t('bills.lines.noRightPost') : (bill.liveBatchId ?? null) !== null ? t('bills.kerr.inPaymentRun') : bill.status === 'void' ? t('bills.kerr.alreadyVoid') : undefined;
  const reference = bill.paymentReference ?? '';
  return (
    <>
      <dl className="bill-dock-facts">
        <Fact name={t('bills.vendor')} value={bill.vendorName ?? t('bills.unknownVendor')} words />
        <Fact name={t('bills.dock.day')} value={formatDate(bill.billDate)} />
        <Fact name={t('bills.dueDate')} value={bill.dueDate === null ? '' : formatDate(bill.dueDate)} />
        {read !== null && (known.length === 0
          ? <Fact name={bill.title ?? headAccount} small={bill.title === null ? undefined : headAccount} value={amountText(bill.netMinor)} />
          : known.map((l) => <Fact key={l.position} name={l.text ?? accountOf(l.accountId) ?? headAccount} small={l.text === null ? undefined : accountOf(l.accountId)} value={amountText(l.netMinor)} />))}
        {read !== null && bill.grossMinor !== netMinor && <Fact name={t('bills.dock.vat')} value={amountText(bill.grossMinor - netMinor)} />}
        <Fact name={t('bills.dock.total', { currency: bill.currency })} value={amountText(bill.grossMinor)} tone="total" />
      </dl>
      <StoredField label={t('bills.dock.number')} stored={bill.vendorReference ?? ''} off={off} onStore={(text) => store({ vendorReference: text })} />
      <StoredField
        label={t('bills.panel.paymentReference')}
        stored={reference === '' ? '' : formatReference(bill.paymentReferenceKind === 'scor' ? 'SCOR' : 'QRR', reference)}
        off={off}
        onStore={(text) => {
          const kind = referenceKind(text);
          return store({ paymentReferenceKind: kind, paymentReference: kind === 'none' ? null : text });
        }}
      />
    </>
  );
}

function PartsForm({ bill, workspaceId, onChanged, onClose }: BillDockProps) {
  const t = useT();
  const client = useClient();
  const parts = bill.parts ?? [];
  const [failure, setFailure] = useState<Err | null>(null);
  /** The pressed number, until the list has it. */
  const [pressed, setPressed] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const held = useRef<{ question: string; key: string } | null>(null);
  useEffect(() => setPressed(null), [bill]);

  const store = async (next: { dueDate: string; amountMinor: number }[]) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    setPressed(next.length);
    const question = JSON.stringify(next);
    if (held.current?.question !== question) held.current = { question, key: crypto.randomUUID() };
    const response = await client.call('set_vendor_bill_parts', { workspaceId, vendorBillId: bill.id, parts: next, idempotencyKey: held.current.key });
    if (!isLost(response)) held.current = null;
    sending.current = false;
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      setPressed(null);
    }
    // After a refusal too: the figures it was made with may be old.
    onChanged();
  };

  const now = pressed ?? parts.length;
  const counts = [0, 2, 3, 4, ...(parts.length > 4 ? [parts.length] : [])];
  const byHand = parts.length > 0 && !areEqual(parts, bill.payableMinor - bill.openMinor);
  const rows = pressed !== null && pressed !== parts.length ? (pressed === 0 ? [] : (equalParts(bill, pressed) ?? []).map((p, i) => ({ ...p, openMinor: i === 0 ? p.amountMinor - (bill.payableMinor - bill.openMinor) : p.amountMinor }))) : parts;
  return (
    <>
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
      <div className="bill-dock-count">
        <Segmented
          label={t('bills.dock.parts')}
          disabled={busy}
          value={String(now)}
          options={counts.map((n) => ({ value: String(n), label: n === 0 ? t('bills.dock.none') : String(n), ...(n > 0 && n !== parts.length && equalParts(bill, n) === null ? { disabled: true, reason: t('bills.dock.tooSmall') } : {}) }))}
          onChange={(value) => void store(value === '0' ? [] : (equalParts(bill, Number(value)) ?? []))}
        />
      </div>
      {byHand && pressed === null ? (
        // Agreed by hand: with their days and amounts, never made equal unasked.
        <BillPartsForm key={JSON.stringify(parts)} bill={bill} busy={busy} onClose={onClose} onSave={(next) => void store(next)} />
      ) : (
        <dl className="bill-dock-facts">
          {rows.map((p, i) => <Fact key={p.dueDate} name={t('bills.parts.part', { n: i + 1 })} small={formatDate(p.dueDate)} value={amountText(p.openMinor)} />)}
          <Fact name={`${t('bills.column.open')} ${bill.currency}`} value={amountText(bill.openMinor)} tone="total" />
        </dl>
      )}
    </>
  );
}

type CreditLost = 'asked' | 'denied' | 'checking' | 'unknown' | 'draft' | null;

/**
 * A credit note for this bill, recorded and booked in one press. Its two keys and its draft are held (`creditIntent`) until
 * the engine said how it ended, also while the panel is closed: a lost answer never makes a second one, and the form never
 * says «nothing changed» where it does not know. What was asked stays locked until then.
 */
function CreditForm({ bill, workspaceId, canPost, onCredited, onCreditFound, onSay }: BillDockProps) {
  const t = useT();
  const client = useClient();
  const name = billName(bill, t('bills.lines.bill'));
  const [start] = useState(() => heldCredit(workspaceId, bill.id));
  const intent = useRef<CreditIntent | null>(start);
  const [text, setText] = useState(() => (start === null ? t('bills.dock.creditText', { number: name }) : (start.input?.text ?? '')));
  const [amount, setAmount] = useState(() => (start?.input === undefined ? '' : amountText(start.input.amountMinor)));
  /** A bill on several accounts does not say which one the credit reduces: the engine names them. */
  const [accounts, setAccounts] = useState<{ accountId: string; number: string | null }[]>([]);
  const [accountId, setAccountId] = useState(start?.input?.expenseAccountId ?? '');
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  /** Something was asked and is not settled: the fields are what was asked, so they are read only. */
  const [locked, setLocked] = useState(start !== null);
  const [lost, setLost] = useState<CreditLost>(start === null ? null : start.draftId === null ? 'asked' : 'checking');
  const sending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const textId = useId();
  const amountId = useId();
  const amountMinor = parseAmountToMinor(amount);
  const ready = canPost && amountMinor !== null && amountMinor > 0 && (accounts.length === 0 || accountId !== '') && lost !== 'checking' && lost !== 'unknown';

  const hold = (next: CreditIntent) => {
    intent.current = next;
    holdCredit(workspaceId, next);
  };
  const forget = () => {
    if (intent.current !== null) forgetCredit(workspaceId, intent.current);
    intent.current = null;
  };
  /** It ended without a credit note, or its draft is gone: the form is free again. */
  const release = () => {
    forget();
    if (!alive.current) return;
    setLocked(false);
    setLost(null);
  };
  /** Booked: the panel has done its work. One closed meanwhile takes nothing else with it. */
  const booked = () => {
    forget();
    if (alive.current) onCredited();
    else onCreditFound();
  };

  /** How does the draft stand at the engine? `found`: asked as the panel opened, not after a press of this form. */
  const check = async (draftId: string, found: boolean): Promise<'booked' | 'draft' | 'gone' | 'unknown'> => {
    setLost('checking');
    const response = await client.call('get_vendor_credit', { workspaceId, vendorCreditId: draftId });
    const credit = isErr(response.body) ? null : ((response.body as { vendorCredit?: unknown }).vendorCredit as { status?: unknown; text?: unknown; grossMinor?: unknown } | undefined);
    if (credit === null || credit === undefined) {
      if (isErr(response.body) && response.body.error === 'not_found') {
        release();
        return 'gone';
      }
      if (alive.current) setLost('unknown');
      return 'unknown';
    }
    if (credit.status === 'draft') {
      if (alive.current) {
        setText(typeof credit.text === 'string' ? credit.text : '');
        if (typeof credit.grossMinor === 'number') setAmount(amountText(credit.grossMinor));
        setLost('draft');
      }
      return 'draft';
    }
    if (credit.status !== 'posted') {
      release();
      return 'gone';
    }
    if (!found) {
      booked();
      return 'booked';
    }
    release();
    onCreditFound();
    if (alive.current) {
      setText(t('bills.dock.creditText', { number: name }));
      setAmount('');
      setAccountId('');
    }
    onSay({ tone: 'success', message: t('bills.dock.creditWasBooked') });
    return 'booked';
  };
  const checkOnce = useRef(check);
  checkOnce.current = check;
  useEffect(() => {
    const draftId = intent.current?.draftId ?? null;
    if (draftId !== null) void checkOnce.current(draftId, true);
  }, []);

  /** One this form did not know of (another tab's, or an older one of this page): the form becomes that one, and nothing is sent. */
  const adopt = async (held: CreditIntent) => {
    intent.current = held;
    setLocked(true);
    if (held.draftId !== null) {
      await check(held.draftId, true);
      return;
    }
    setText(held.input?.text ?? '');
    setAmount(held.input === undefined ? '' : amountText(held.input.amountMinor));
    setAccountId(held.input?.expenseAccountId ?? '');
    setLost('asked');
  };
  const unknownYet = (): CreditIntent | null => {
    const held = heldCredit(workspaceId, bill.id);
    return held === null || held.createKey === intent.current?.createKey ? null : held;
  };

  const book = async () => {
    if (sending.current || !ready || amountMinor === null) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    setLost(null);
    setLocked(true);
    const stop = (failed: Err | null) => {
      sending.current = false;
      if (!alive.current) return;
      setBusy(false);
      setFailure(failed);
    };
    const meanwhile = unknownYet();
    if (meanwhile !== null) {
      await adopt(meanwhile);
      return stop(null);
    }
    const now = intent.current ?? {
      billId: bill.id,
      createKey: crypto.randomUUID(),
      postKey: crypto.randomUUID(),
      draftId: null,
      input: { correctsBillId: bill.id, amountMinor, creditDate: todayIso(), ...(text.trim() === '' ? {} : { text: text.trim() }), ...(accountId === '' ? {} : { expenseAccountId: accountId }) },
    };
    hold(now);
    let draftId = now.draftId;
    if (draftId === null) {
      const response = await client.call('create_vendor_credit', { workspaceId, ...now.input, idempotencyKey: now.createKey });
      if (isErr(response.body)) {
        if (isLost(response)) {
          hold({ ...now, unanswered: true });
          if (alive.current) setLost('asked');
          return stop(null);
        }
        // Refused at the door: whether the first one arrived is as unknown as before, so its key and its fields stay.
        if (now.unanswered === true && atTheDoor(response)) {
          if (alive.current) setLost(response.status === 403 ? 'denied' : 'asked');
          return stop(null);
        }
        release();
        const named = (response.body as { accounts?: unknown }).accounts;
        if (response.body.error === 'needs_account' && Array.isArray(named)) {
          setAccounts(named as { accountId: string; number: string | null }[]);
          const chart = await client.call('list_accounts', { workspaceId });
          const all = isErr(chart.body) ? [] : (chart.body as { accounts?: unknown }).accounts;
          setNames(new Map((Array.isArray(all) ? all : []).map((a: { id?: unknown; number?: unknown; name?: unknown }) => [String(a.id ?? ''), `${String(a.number ?? '')} ${String(a.name ?? '')}`.trim()])));
        }
        return stop(response.body);
      }
      draftId = String((response.body as { vendorCreditId?: unknown }).vendorCreditId);
      hold({ ...now, draftId });
      // Two tabs pressed at once: the other one's draft is settled first, this one stays held as a draft.
      const other = unknownYet();
      if (other !== null) {
        await adopt(other);
        return stop(null);
      }
    }
    const posted = await client.call('post_vendor_credit', { workspaceId, vendorCreditId: draftId, idempotencyKey: now.postKey });
    if (!isErr(posted.body)) {
      sending.current = false;
      return booked();
    }
    // Silence, or a draft that is none any more: the engine says how it stands before anything is said here.
    if (isLost(posted) || posted.body.error === 'not_a_draft' || posted.body.error === 'not_found') {
      const now = await check(draftId, false);
      return stop(now === 'gone' ? posted.body : null);
    }
    if (alive.current) setLost('draft');
    return stop(posted.body);
  };

  const words = { asked: 'bills.dock.creditAsked', denied: 'bills.dock.creditDenied', checking: 'bills.dock.creditChecking', unknown: 'bills.dock.creditUnknown', draft: 'bills.dock.creditStillDraft' };
  return (
    <form
      className="bill-dock-form"
      onSubmit={(event) => {
        event.preventDefault();
        void book();
      }}
    >
      {failure !== null && <ErrorBanner error={failure} message={`${kreditorenErrorMessage(t, failure)}${lost === 'draft' ? ` ${t('bills.dock.creditDraft')}` : ''}`} />}
      {failure === null && lost !== null && (
        <div className="bill-dock-lost" role={lost === 'checking' ? 'status' : 'alert'}>
          <span>{t(words[lost])}</span>
          {lost === 'unknown' && (
            <button type="button" className="btn btn--secondary" onClick={() => { if (intent.current?.draftId != null) void check(intent.current.draftId, false); }}>
              {t('bills.dock.creditCheck')}
            </button>
          )}
        </div>
      )}
      <dl className="bill-dock-facts">
        <Fact name={t('bills.vendor')} value={bill.vendorName ?? t('bills.unknownVendor')} words />
        <Fact name={t('bills.lines.bill')} value={name} words />
      </dl>
      <div className="bill-dock-field">
        <label htmlFor={textId}>{t('bills.credit.text')}</label>
        <input id={textId} className="field" value={text} maxLength={200} readOnly={locked} onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="bill-dock-field">
        <label htmlFor={amountId}>{t('bills.dock.amount', { currency: bill.currency })}</label>
        <input id={amountId} className="field t-num" inputMode="decimal" value={amount} readOnly={locked} aria-invalid={(amount.trim() !== '' && (amountMinor === null || amountMinor <= 0)) || undefined} onChange={(event) => setAmount(event.target.value)} />
      </div>
      {accounts.length > 0 && (
        <div className="bill-dock-field">
          <span>{t('bills.dock.account')}</span>
          <Select value={accountId} onChange={setAccountId} disabled={locked} ariaLabel={t('bills.dock.account')} placeholder={t('bills.dock.account')} options={accounts.map((a) => ({ value: a.accountId, label: names.get(a.accountId) ?? a.number ?? a.accountId }))} />
        </div>
      )}
      <button type="submit" className="btn btn--primary" disabled={busy || !ready} aria-busy={busy || undefined}>
        {t('bills.dock.creditBook')}
      </button>
    </form>
  );
}

export function BillDock(props: BillDockProps) {
  const { kind, bill, onClose, onEditor, onCreditForm } = props;
  const t = useT();
  const title = kind === 'edit' ? billName(bill, t('bills.lines.draft')) : t(kind === 'parts' ? 'bills.parts.title' : 'bills.credit.fromBill');
  return (
    <DockedPanel
      title={title}
      onClose={onClose}
      {...(kind === 'parts' ? {} : { act: { icon: 'open' as const, name: t(kind === 'edit' ? 'bills.dock.editor' : 'bills.dock.creditForm'), onPress: kind === 'edit' ? onEditor : onCreditForm } })}
    >
      <div className="bill-dock" data-kind={kind}>
        {kind === 'edit' ? <EditForm {...props} /> : kind === 'parts' ? <PartsForm {...props} /> : <CreditForm {...props} />}
      </div>
    </DockedPanel>
  );
}
