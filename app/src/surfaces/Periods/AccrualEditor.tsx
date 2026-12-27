/**
 * A38, the accruals and provisions of one period end: the body of the step «Abgrenzungen» on the page «Abschluss»
 * (G22 §11), for a month and, one of the two at a time, for the fiscal year.
 *
 * The list is the posting control. A draft is a row (what, debit an credit, amount); the one brass button posts every
 * draft, one engine call each, stopping at the first refusal and saying what is booked and what waits. A row's menu
 * posts it alone, changes or discards a draft, reverses a booking behind a confirm, or releases a provision.
 * «Abgrenzung erfassen» and «Rückstellung erfassen» open the form on the right; it states the booking in one line as you
 * type (`bookingLineOf`) and writes a DRAFT, never a posting. It has no save button (D315): the draft is made once its
 * booking is complete, every later change is stored when its field is left, and both have their way back.
 *
 * No money is figured here: the amount is parsed to whole Rappen and every figure after a save is the engine's.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities, CAP } from '../../lib/capabilities';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { ErrorBanner, Skeleton, vatReturnRefusal } from '../../components/states';
import { Field } from '../../components/Field';
import { DetailDrawer } from '../../components/DetailDrawer';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Modal, type ModalRole } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { InfoGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { Select } from '../../components/Select';
import { useConsequence } from '../../lib/approval-tiers';
import './Periods.css';
import { LockGlyph } from '../../components/states/glyphs';
import { ActButton, An, dayMonth, WithReason, pressable, type Off } from '../Closing/parts';
import { Records } from '../Closing/Records';
import { useWriteKeys } from '../Closing/writeKeys';
import {
  ACCRUAL_KINDS,
  ACCRUAL_KIND_RULES,
  PROVISION_REASONS,
  accrualRowsOf,
  bookingLineOf,
  isProvisionAccount,
  parseAmountToMinor,
  pickerAccountsOf,
  previewAccrualLines,
  previewProvisionLines,
  provisionRowsOf,
  dayAfter,
  isDisposalAbgrenzung,
  type AccrualKind,
  type AccrualRow,
  type PickerAccount,
  type PreviewLine,
  type ProvisionReason,
  type ProvisionRow,
} from './accrual-model';

/** The consequential confirms are alertdialogs. A constant, so the modal-role guard reads it on Modal's own host. */
const ALERT_DIALOG: ModalRole = 'alertdialog';

export interface AccrualEditorProps {
  workspaceId: string;
  /** The ISO day the drafts are dated: the month end the checklist is closing, or a year end. */
  periodEnd: string;
  /** The month's first day: the list then holds the whole month, a draft an agent dated inside it included (D334). */
  periodStart?: string;
  /** Override for tests and embedders; defaults to A24's answer for `post` from `whoami`. */
  canPost?: boolean;
  /** Which of the two the step holds; the month's step holds both, the year has one step each. */
  only?: DrawerMode;
  /** The period is locked, in words: nothing can be booked in it, and the acts say so. Releasing a provision books later. */
  locked?: string | null;
  /** More acts of the step, beside the editor's own («Nicht nötig»). */
  extra?: ReactNode;
  /** A draft, a posting or a reversal went through: the step's count and state are read again. */
  onChanged?: () => void;
}

type ListState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | { kind: 'ok'; accruals: AccrualRow[]; provisions: ProvisionRow[] };

type DrawerMode = 'accrual' | 'provision';

/** What the drawer's fields say. `mode` is the kind of record, never a field of its own. */
interface Form {
  mode: DrawerMode;
  /** The day the draft is dated: the period's end, or the one an agent gave it. */
  day: string;
  kind: AccrualKind;
  reason: ProvisionReason;
  amount: string;
  /** The profit-and-loss account: the accrual's contra account, or the provision's expense account. */
  account: string;
  provisionAccount: string;
  description: string;
  sourceRef: string;
  /** What an agent chose and the drawer only carries: the balance account (null: the kind's own) and the cost centre. */
  balance: { id: string; number: string } | null;
  costCenterId: string | null;
}

/** The draft the open drawer writes to, none until its booking is complete. */
interface OpenDraft {
  id: string | null;
  /** What is stored, as the form that said it; the newest last. All but the last are the way back. */
  stored: Form[];
  /** The last change got no answer, so what is stored is not known: the next write says every field. */
  unclear?: boolean;
  /** The key its creation is asked with, and whether an answer to it never came. */
  creation?: { key: string; unclear: boolean } | null;
  /** The stored draft as this drawer knows it. Null once somebody else changed it too: then this drawer does not show all of it. */
  seen: string | null;
}

/** What an accrual's draft keeps when its kind changes: a balance account fits one side only. */
const keepsBalance = (from: AccrualKind, to: AccrualKind): boolean => ACCRUAL_KIND_RULES[from].balanceSide === ACCRUAL_KIND_RULES[to].balanceSide;
const UNCLEAR = new Set(['transport_error', 'unexpected_error']);
/** An amount as the list writes it, once it is stored. */
const written = (text: string): string => formatMoney(parseAmountToMinor(text) ?? 0, '').trim();

interface FieldError {
  field: 'amount' | 'account' | 'description' | 'form';
  text: string;
}

/** One pending consequential act: which verb, on which row. */
type Confirm =
  | { verb: 'accrual_reverse'; id: string; label: string }
  | { verb: 'provision_reverse'; id: string; label: string }
  | { verb: 'provision_release_reverse'; id: string; label: string };

type ActVerb = Confirm['verb'] | 'accrual_post' | 'provision_post';
type Draft = { verb: 'accrual_post' | 'provision_post'; id: string; seen: string };

/** What the engine called the draft that is shown: whoever books or discards it says so, and a draft changed elsewhere since stays (G22 §11.5). */
const seenOf = (r: { fingerprint?: string | null } | undefined): string => r?.fingerprint ?? '';

/** One release of a provision, as `provision_get` lists it; reversed when the engine names the reversing entry. */
interface ReleaseRow {
  id: string;
  date: string;
  amountMinor: number;
  targetAccountNumber: string;
  entryId: string;
  reversedByEntryId: string | null;
}

function releaseRowsOf(body: unknown): ReleaseRow[] {
  const rows = (body as { releases?: unknown }).releases;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && typeof r.id === 'string')
    .map((r) => ({
      id: r.id as string,
      date: typeof r.date === 'string' ? r.date : '',
      amountMinor: typeof r.amountMinor === 'number' ? r.amountMinor : 0,
      targetAccountNumber: typeof r.targetAccountNumber === 'string' ? r.targetAccountNumber : '',
      entryId: typeof r.entryId === 'string' ? r.entryId : '',
      reversedByEntryId: typeof r.reversedByEntryId === 'string' ? r.reversedByEntryId : null,
    }));
}

interface BatchSummary {
  posted: number;
  /** Drafts the engine answered `already_posted` for: done before the batch reached them, not refused. */
  already: number;
  refused: { id: string; code: string }[];
  remaining: number;
}

/** What the last successful post said, rendered under the list as the success state. */
interface Posted {
  kind: DrawerMode;
  entryId: string;
  reversalEntryId?: string;
  reversalDate?: string;
}

/**
 * The (i) beside a picker option (D152 rule 4: words on demand). The shared real tooltip holds the
 * sentence and describes its own trigger; `describedById` renders a hidden copy of the same words so
 * the control the sentence is ABOUT (a kind's radio, the reason picker) can point `aria-describedby`
 * at it too, exactly as the composer's (i) beside Buchen does (`ConsequenceLine` variant `tooltip`).
 */
function Hint({ text, label, describedById }: { text: string; label: string; describedById: string }) {
  return (
    <span className="accrual-hint">
      {/* Below the trigger: the drawer body scrolls, and a bubble above the first option would be
          cut by its top edge. */}
      <Tooltip content={text} placement="bottom">
        <button type="button" className="btn btn--ghost btn--icon btn--sm accrual-hint-trigger" aria-label={label}>
          <InfoGlyph size={16} />
        </button>
      </Tooltip>
      <span id={describedById} hidden>
        {text}
      </span>
    </span>
  );
}

export function AccrualEditor({ workspaceId, periodStart, periodEnd, canPost, only, locked = null, extra, onChanged }: AccrualEditorProps) {
  const t = useT();
  const client = useClient();
  const capabilities = useCapabilities();
  const right = canPost ?? capabilities.can(CAP.post);
  const mayCancel = right && capabilities.can(CAP.cancelBookings);
  const allowed = right && locked === null;
  const off: Off | null = right ? (locked === null ? null : { reason: locked, lock: true }) : { reason: t('accruals.noPost'), lock: true };
  const postTip = useConsequence(only === 'provision' ? 'provision_post' : 'accrual_post');
  const previewId = useId();

  const keys = useWriteKeys();
  const [state, setState] = useState<ListState>({ kind: 'loading' });
  const [accounts, setAccounts] = useState<PickerAccount[] | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [currency, setCurrency] = useState('CHF');
  const [shown, setShown] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [release, setRelease] = useState<ProvisionRow | null>(null);
  /** The releases of one provision, listed for their undo (`provision_release_reverse`, D129 leg 2). */
  const [releases, setReleases] = useState<{ provision: ProvisionRow; rows: ReleaseRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [posted, setPosted] = useState<Posted | null>(null);
  const [batch, setBatch] = useState<BatchSummary | null>(null);
  /** Per-row quiet notes (an `already_posted` badge, a refusal code) keyed by row id. */
  const [rowNotes, setRowNotes] = useState<Record<string, string>>({});

  // The form. Nobody is asked to save it (D315): it stores itself once its booking is complete, and on every change after.
  const [form, setForm] = useState<Form | null>(null);
  const [draft, setDraft] = useState<OpenDraft>({ id: null, stored: [], seen: null });
  const [fieldError, setFieldError] = useState<FieldError | null>(null);
  /** The drawer's draft ahead of the next render, its writes one after another, and the key its creation is asked with. */
  const open = useRef<OpenDraft>({ id: null, stored: [], seen: null });
  const writing = useRef<Promise<boolean>>(Promise.resolve(true));
  const pending = useRef(0);
  /** Ahead of the next render: is the drawer there to say what was refused, what it says, and what closing it already said. */
  const visible = useRef(false);
  const now = useRef<Form | null>(null);
  const warned = useRef<Form | null>(null);
  /** The last discarded draft, for its way back, and the one key that makes it again. */
  const [discarded, setDiscarded] = useState<{ words: Form; key: string } | null>(null);
  const drawer = shown ? (form?.mode ?? null) : null;
  now.current = form;

  // The release form.
  const [releaseAmountText, setReleaseAmountText] = useState('');
  const [releaseDate, setReleaseDate] = useState(dayAfter(periodEnd));
  const [releaseTargetId, setReleaseTargetId] = useState('');
  const [releaseError, setReleaseError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const dated = periodStart === undefined ? { periodEnd } : { periodStart, periodEnd };
    const [accruals, provisions] = await Promise.all([
      client.call('accrual_list', { workspaceId, ...dated }),
      client.call('provision_list', { workspaceId, ...dated }),
    ]);
    if (isErr(accruals.body)) {
      setState({ kind: 'error', error: accruals.body });
      return;
    }
    if (isErr(provisions.body)) {
      setState({ kind: 'error', error: provisions.body });
      return;
    }
    // The unit rides the answer that carries the figures (`baseCurrency` on `accrual_list`), never
    // a second read: a figure under a guessed CHF is the defect the base-currency suites exist for.
    const named = (accruals.body as { baseCurrency?: unknown }).baseCurrency;
    if (typeof named === 'string' && named !== '') setCurrency(named);
    setState({ kind: 'ok', accruals: accrualRowsOf(accruals.body), provisions: provisionRowsOf(provisions.body) });
  }, [client, workspaceId, periodStart, periodEnd]);

  useEffect(() => {
    setState({ kind: 'loading' });
    void load();
  }, [load]);

  const settled = useCallback(async () => {
    setBusy(false);
    await load();
    onChanged?.();
  }, [load, onChanged]);

  // The chart, once per workspace. A failed chart read leaves the list usable and the drawer says
  // the picker could not be read; it never invents an account.
  useEffect(() => {
    let live = true;
    void client.call('list_accounts', { workspaceId }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) {
        setAccountsFailed(true);
        return;
      }
      setAccounts(pickerAccountsOf(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const money = useCallback((minor: number) => formatMoney(minor, currency), [currency]);

  /** The accounts the current picker offers: P&L of the kind's type, or the provision / expense lists. */
  const contraOptions = useMemo(() => {
    if (accounts === null) return [];
    if (form?.mode === 'accrual') return accounts.filter((a) => a.type === ACCRUAL_KIND_RULES[form.kind].contraType);
    return accounts.filter((a) => a.type === 'income' || a.type === 'expense');
  }, [accounts, form?.mode, form?.kind]);
  const provisionOptions = useMemo(() => (accounts === null ? [] : accounts.filter(isProvisionAccount)), [accounts]);
  const byId = useCallback((id: string) => accounts?.find((a) => a.id === id) ?? null, [accounts]);

  // The live preview lines (the kind rule over the picked accounts), stated as one booking line below.
  const preview = useMemo((): { lines: PreviewLine[]; reversalLines: PreviewLine[] } => {
    if (form === null) return { lines: [], reversalLines: [] };
    const amount = parseAmountToMinor(form.amount) ?? 0;
    if (form.mode === 'accrual') {
      const number = form.balance?.number ?? ACCRUAL_KIND_RULES[form.kind].balanceNumber;
      const balance = accounts?.find((a) => a.number === number) ?? (form.balance === null ? null : { number, name: '' });
      return previewAccrualLines(form.kind, amount, byId(form.account), balance, form.day);
    }
    return { lines: previewProvisionLines(amount, byId(form.provisionAccount), byId(form.account), form.day), reversalLines: [] };
  }, [form, accounts, byId]);

  const show = useCallback((next: Form, of: OpenDraft) => {
    open.current = of;
    visible.current = true;
    setDraft(of);
    setForm(next);
    setFieldError(null);
    setShown(true);
  }, []);

  const openDrawer = useCallback(
    (mode: DrawerMode) => {
      setDiscarded(null);
      // What was begun and not complete yet waits where it was left; what is being stored right now is a draft of the list.
      if (form !== null && form.mode === mode && open.current.id === null && pending.current === 0) {
        setFieldError(null);
        setForm({ ...form, day: periodEnd });
        visible.current = true;
        return setShown(true);
      }
      // 2330 is the seeded default for a short-term provision; the picker still offers every 23xx/26xx.
      const shortTerm = accounts?.find((a) => a.number === '2330');
      show({ mode, day: periodEnd, kind: 'accrued_expense', reason: 'garantie', amount: '', account: '', provisionAccount: shortTerm?.id ?? '', description: '', sourceRef: '', balance: null, costCenterId: null }, { id: null, stored: [], seen: null });
    },
    [accounts, form, show, periodEnd],
  );

  /** A draft of the list, back in its fields. */
  const editDraft = (row: { mode: 'accrual'; of: AccrualRow } | { mode: 'provision'; of: ProvisionRow }) => {
    setDiscarded(null);
    // Its last change is still being stored and the list does not know it yet: the drawer opens as it was left.
    if (pending.current > 0 && open.current.id === row.of.id && form !== null) {
      visible.current = true;
      return setShown(true);
    }
    const next = formOf(row);
    show(next, { id: row.of.id, stored: [next], seen: seenOf(row.of) });
  };
  const formOf = (row: { mode: 'accrual'; of: AccrualRow } | { mode: 'provision'; of: ProvisionRow }): Form => {
    const account = (number: string): string => accounts?.find((a) => a.number === number)?.id ?? '';
    const base = { mode: row.mode, day: row.of.periodEnd, amount: formatMoney(row.of.amountMinor, '').trim(), description: row.of.description };
    return row.mode === 'accrual'
      ? { ...base, kind: row.of.kind, reason: 'garantie', account: account(row.of.contraAccountNumber), provisionAccount: '', sourceRef: row.of.sourceRef ?? '', balance: typeof row.of.balanceAccountId === 'string' && row.of.balanceAccountNumber !== ACCRUAL_KIND_RULES[row.of.kind].balanceNumber ? { id: row.of.balanceAccountId, number: row.of.balanceAccountNumber } : null, costCenterId: row.of.costCenterId ?? null }
      : { ...base, kind: 'accrued_expense', reason: row.of.reason, account: account(row.of.expenseAccountNumber), provisionAccount: account(row.of.provisionAccountNumber), sourceRef: '', balance: null, costCenterId: null };
  };

  /** Map an engine refusal on the draft save to the field it belongs to, or to the form. */
  const explainSave = useCallback(
    (err: Err): FieldError => {
      const vat = vatReturnRefusal(err);
      if (vat !== null) return { field: 'form', text: t(vat.key, vat.params) };
      switch (err.error) {
        case 'invalid_account': {
          const reasonKey = typeof err.reason === 'string' ? err.reason : 'generic';
          return { field: 'account', text: t(`accruals.error.invalid_account.${reasonKey}`) };
        }
        case 'invalid_amount':
          return { field: 'amount', text: t('accruals.error.invalid_amount') };
        case 'invalid_input':
          if (err.field === 'description') return { field: 'description', text: t('provisions.error.sonstige') };
          return { field: 'form', text: t('accruals.error.generic') };
        case 'missing_account':
          return { field: 'account', text: t('accruals.error.missing_account', { number: String(err.number ?? '') }) };
        case 'already_posted':
          return { field: 'form', text: t('accruals.error.already_posted') };
        case 'draft_discarded':
          return { field: 'form', text: t('accruals.error.draft_discarded') };
        case 'period_locked':
          return { field: 'form', text: t('accruals.error.period_locked', { date: typeof err.date === 'string' ? formatDate(err.date) : formatDate(periodEnd) }) };
        case 'permission_denied':
          return { field: 'form', text: t('accruals.noPost') };
        default:
          return { field: 'form', text: t('accruals.error.generic') };
      }
    },
    [t, periodEnd],
  );

  /** What the verbs take, or null while the booking is not complete: nothing is stored before both accounts, the amount and the text are there. */
  const inputOf = useCallback(
    (f: Form): Record<string, unknown> | null => {
      const amountMinor = parseAmountToMinor(f.amount);
      const description = f.description.trim();
      if (amountMinor === null || f.account === '' || description === '') return null;
      if (f.mode === 'accrual') return { kind: f.kind, periodEnd: f.day, amountMinor, contraAccount: f.account, description, ...(f.sourceRef.trim() === '' ? {} : { sourceRef: f.sourceRef.trim() }), ...(f.balance === null ? {} : { balanceAccount: f.balance.id }), ...(f.costCenterId === null ? {} : { costCenterId: f.costCenterId }) };
      return f.provisionAccount === '' ? null : { reason: f.reason, periodEnd: f.day, amountMinor, provisionAccount: f.provisionAccount, expenseAccount: f.account, description };
    },
    [],
  );

  /** Stores what the form says into ITS draft, if that is a change; the drawer may show another one by now. False: refused, or no answer came. */
  const write = useCallback(
    async (of: OpenDraft, f: Form, base?: Form[]): Promise<boolean> => {
      const here = (): boolean => open.current === of;
      const input = inputOf(f);
      if (input === null) return true;
      const last = of.unclear === true ? undefined : of.stored[of.stored.length - 1];
      const before = last === undefined ? null : inputOf(last);
      if (before !== null && JSON.stringify(before) === JSON.stringify(input)) return true;
      // Only what changed is sent: a field somebody else changed meanwhile keeps their value. An emptied receipt is taken away.
      const says: Record<string, unknown> = f.mode === 'accrual' ? { ...input, sourceRef: input.sourceRef ?? null } : input;
      const patch = Object.fromEntries(Object.entries(says).filter(([k, v]) => k !== 'periodEnd' && (before === null || (before[k] ?? null) !== v)));
      const change = async (id: string, fields: Record<string, unknown>) => {
        const target = { [f.mode === 'accrual' ? 'accrualId' : 'provisionId']: id, ...fields };
        const verb = f.mode === 'accrual' ? 'accrual_update' : 'provision_update';
        const { body } = await client.call(verb, { workspaceId, ...target, idempotencyKey: keys.keyFor([verb, target]) });
        keys.settle([verb, target], body);
        if (!isErr(body)) of.seen = (body as { changedFrom?: unknown }).changedFrom === of.seen ? seenOf(rowIn(body)) : null;
        return body;
      };
      const rowIn = (body: unknown) => (body as Record<string, { id?: unknown; fingerprint?: string | null } | undefined>)[f.mode];
      let id = of.id;
      let answer;
      if (id !== null) answer = await change(id, patch);
      else {
        // One drawer makes one draft: asked again after an answer that never came, its creation carries the same key,
        // and the draft that may have been made then takes what the fields say now.
        const asked = of.creation ?? { key: crypto.randomUUID(), unclear: false };
        of.creation = asked;
        const { body } = await client.call(f.mode === 'accrual' ? 'accrual_create' : 'provision_create', { workspaceId, ...input, idempotencyKey: asked.key });
        answer = body;
        if (isErr(body)) {
          if (UNCLEAR.has(body.error)) asked.unclear = true;
          else of.creation = null;
        } else {
          id = String(rowIn(body)?.id);
          of.id = id;
          of.seen = asked.unclear ? null : seenOf(rowIn(body));
          of.stored = [];
          of.creation = null;
          if (asked.unclear) answer = await change(id, patch);
        }
      }
      if (isErr(answer)) {
        if (of.id !== null && UNCLEAR.has(answer.error)) of.unclear = true;
        if (here()) setDraft({ ...of });
        const said = explainSave(answer);
        // A drawer that is closed, or that shows another draft by now, says nothing of it: then the list does.
        if (visible.current && here()) setFieldError(said);
        else setFeedback(said.text);
        if (UNCLEAR.has(answer.error) || answer.error === 'already_posted' || answer.error === 'draft_discarded') await settled();
        return false;
      }
      // What was said beside a field meanwhile belongs to that field, not to this write.
      of.id = id;
      of.stored = [...(base ?? of.stored), f];
      of.unclear = false;
      if (here()) {
        setFieldError((e) => (e?.field === 'form' ? null : e));
        setDraft({ ...of });
        setForm((cur) => (cur !== null && cur.mode === f.mode && cur.amount === f.amount ? { ...cur, amount: written(f.amount) } : cur));
      }
      setPosted(null);
      await settled();
      return true;
    },
    [client, workspaceId, inputOf, explainSave, settled, keys],
  );

  /** One write after another: each reads what the one before it stored. */
  const queue = useCallback((act: () => Promise<boolean>): Promise<boolean> => {
    pending.current += 1;
    writing.current = writing.current.then(act).finally(() => {
      pending.current -= 1;
    });
    return writing.current;
  }, []);
  const store = useCallback(
    (f: Form): Promise<boolean> => {
      const of = open.current;
      return queue(() => write(of, f));
    },
    [queue, write],
  );

  const noAccount = (f: Form): FieldError => ({ field: 'account', text: t(f.mode === 'accrual' ? 'accruals.error.invalid_account.contra_not_found' : 'accruals.error.invalid_account.expense_not_found') });

  /** A choice is stored when it is made; a kind with other accounts empties the account first. */
  const choose = (change: Partial<Form>) => {
    if (form === null) return;
    const next = { ...form, ...change };
    if (change.kind !== undefined && ACCRUAL_KIND_RULES[change.kind].contraType !== ACCRUAL_KIND_RULES[form.kind].contraType) next.account = '';
    if (change.kind !== undefined && !keepsBalance(form.kind, change.kind)) next.balance = null;
    setForm(next);
    setFieldError(next.account === '' && open.current.id !== null ? noAccount(next) : null);
    void store(next);
  };

  /** A field is stored when it is left. What it says and cannot be is said beside it; what is missing is said once a draft stands. */
  const leave = (field: 'amount' | 'description' | 'sourceRef') => {
    if (form === null) return;
    const text = form[field].trim();
    if (field === 'amount' && parseAmountToMinor(text) === null && (text !== '' || open.current.id !== null)) return setFieldError({ field, text: t('accruals.error.invalid_amount') });
    if (field === 'description' && text === '' && open.current.id !== null) return setFieldError({ field, text: t('accruals.error.description') });
    setFieldError((e) => (e !== null && e.field === field ? null : e));
    void store(form);
  };

  /** Escape closes without leaving the field first, so closing stores what the fields say. What cannot be stored is said once before it goes. */
  const closeDrawer = () => {
    if (form !== null && open.current.id !== null && warned.current !== form) {
      const wrong: FieldError | null =
        form.account === '' ? noAccount(form) : parseAmountToMinor(form.amount) === null ? { field: 'amount', text: t('accruals.error.invalid_amount') } : form.description.trim() === '' ? { field: 'description', text: t('accruals.error.description') } : null;
      if (wrong !== null) {
        warned.current = form;
        return setFieldError(wrong);
      }
    }
    visible.current = false;
    if (form !== null) void store(form);
    setShown(false);
  };

  /** One change back. What was typed and is not stored is the last change; leaving its field stores it first, so this waits for it. */
  const undoChange = () => {
    const of = open.current;
    void queue(async () => {
      if (open.current !== of) return true;
      const { stored } = of;
      const last = stored[stored.length - 1];
      const said = now.current;
      if (last === undefined || said === null) return true;
      const back = JSON.stringify(inputOf(said)) === JSON.stringify(inputOf(last)) ? stored[stored.length - 2] : last;
      if (back === undefined) return true;
      setForm({ ...back, amount: written(back.amount) });
      setFieldError(null);
      // An answer that never came may have stored what is taken back here: then everything is sent again.
      if (back === last) return of.unclear === true ? write(of, back, stored.slice(0, -1)) : true;
      return write(of, back, stored.slice(0, -2));
    });
  };

  /** «Verwerfen»: a draft posted nothing, so nothing is reversed. The way back makes it again with the same words. */
  const discard = async (mode: DrawerMode, id: string, shownWords: Form, listed: string | null) => {
    visible.current = false;
    setShown(false);
    setBusy(true);
    setFeedback(null);
    setPosted(null);
    const storing = pending.current > 0;
    await writing.current;
    const mine = open.current.id === id ? open.current : null;
    // The drawer, or a row whose change was still being stored, shows the drawer's draft; any other row what the list said.
    const own = mine !== null && (listed === null || storing);
    const words = own ? (mine.stored[mine.stored.length - 1] ?? shownWords) : shownWords;
    const seen = (own ? mine.seen : listed) ?? '';
    const verb = mode === 'accrual' ? 'accrual_discard' : 'provision_discard';
    const target = mode === 'accrual' ? { accrualId: id } : { provisionId: id };
    const { body } = await client.call(verb, { workspaceId, ...target, seen, idempotencyKey: keys.keyFor([verb, id, seen]) });
    keys.settle([verb, id, seen], body);
    if (mine !== null && open.current === mine) {
      open.current = { id: null, stored: [], seen: null };
      setForm(null);
    }
    if (isErr(body)) setFeedback(explainAct(body));
    else setDiscarded({ words, key: crypto.randomUUID() });
    await settled();
  };

  /** Makes the discarded draft again. Without an answer the line stays, and the next click asks with the same key. */
  const takeBack = async (gone: { words: Form; key: string }) => {
    // Its account is not in the list (archived meanwhile, or the list did not load): nothing can be sent, so the line stays.
    if (inputOf(gone.words) === null) return setFeedback(t('accruals.error.noAccount'));
    setFeedback(null);
    setBusy(true);
    if (await queue(() => write({ id: null, stored: [], seen: null, creation: { key: gone.key, unclear: false } }, gone.words))) setDiscarded(null);
    setBusy(false);
  };

  /** Explain a refusal on a post, a Storno or a release, as a banner sentence. */
  const explainAct = useCallback(
    (err: Err): string => {
      const vat = vatReturnRefusal(err);
      if (vat !== null) return t(vat.key, vat.params);
      switch (err.error) {
        case 'period_locked':
          return t('accruals.error.period_locked', { date: typeof err.date === 'string' ? formatDate(err.date) : String(err.period ?? '') });
        case 'draft_changed':
          return t('accruals.error.draft_changed');
        case 'release_exceeds_balance':
          return t('provisions.error.release_exceeds_balance', { open: money(typeof err.openBalanceMinor === 'number' ? err.openBalanceMinor : 0) });
        case 'release_blocked':
          return t('provisions.error.release_blocked');
        case 'permission_denied':
          return t('accruals.noPost');
        default:
          return t('accruals.error.generic');
      }
    },
    [t, money],
  );

  /** Run one governed write on one row: the confirm has already been given. */
  const act = useCallback(
    async (verb: ActVerb, id: string, extra: Record<string, unknown> = {}): Promise<{ ok: boolean; code?: string }> => {
      const idField = verb === 'provision_release_reverse' ? 'releaseId' : verb.startsWith('accrual') ? 'accrualId' : 'provisionId';
      const { body } = await client.call(verb, { workspaceId, [idField]: id, idempotencyKey: keys.keyFor([verb, id, extra]), ...extra });
      keys.settle([verb, id, extra], body);
      if (isErr(body)) {
        if (body.error === 'already_posted' || body.error === 'already_reversed') {
          // Quiet: the row already is what the act wanted it to be. A badge, not a banner.
          setRowNotes((n) => ({ ...n, [id]: t(`accruals.badge.${body.error}`) }));
        } else {
          setFeedback(explainAct(body));
        }
        return { ok: false, code: body.error };
      }
      const b = body as Record<string, unknown>;
      if (verb === 'accrual_post') {
        setPosted({
          kind: 'accrual',
          entryId: String(b.entryId),
          reversalEntryId: String(b.reversalEntryId),
          reversalDate: String(b.reversalDate),
        });
      } else if (verb === 'provision_post') {
        setPosted({ kind: 'provision', entryId: String(b.entryId) });
      } else if (verb === 'accrual_reverse') {
        setPosted({ kind: 'accrual', entryId: String(b.stornoEntryId), reversalEntryId: String(b.stornoReversalEntryId) });
      } else if (verb === 'provision_reverse') {
        setPosted({ kind: 'provision', entryId: String(b.reversalEntryId) });
      } else if (verb === 'provision_release_reverse') {
        setPosted({ kind: 'provision', entryId: String(b.reversalEntryId ?? b.entryId ?? '') });
      }
      return { ok: true };
    },
    [client, workspaceId, explainAct, t],
  );

  const runConfirm = useCallback(async () => {
    if (confirm === null) return;
    setConfirm(null);
    setBusy(true);
    setFeedback(null);
    await act(confirm.verb, confirm.id);
    if (confirm.verb === 'provision_release_reverse') setReleases(null);
    await settled();
  }, [confirm, act, settled]);

  /** Posts the drafts one after another; a refusal stops the batch and the summary says what is done and what waits. */
  const postDrafts = useCallback(
    async (list: readonly Draft[]) => {
      setBusy(true);
      setFeedback(null);
      setPosted(null);
      setBatch(null);
      // The drawer closed a moment ago may still be storing: its amount is booked, never the one before it, and a change that was refused is read first.
      const drawn = pending.current > 0 ? open.current : null;
      if (drawn !== null && !(await writing.current)) return setBusy(false);
      const summary: BatchSummary = { posted: 0, already: 0, refused: [], remaining: list.length };
      for (const d of list) {
        const shown = { seen: drawn?.id === d.id ? (drawn.seen ?? '') : d.seen };
        const r = await (d.verb === 'accrual_post' ? act('accrual_post', d.id, shown) : act('provision_post', d.id, shown));
        if (r.ok) summary.posted += 1;
        // Done before the batch reached it (a stale list, a second tab): the row already is what the batch wanted.
        else if (r.code === 'already_posted') summary.already += 1;
        else {
          summary.refused.push({ id: d.id, code: r.code ?? 'error' });
          summary.remaining -= 1;
          break;
        }
        summary.remaining -= 1;
      }
      if (list.length > 1) setBatch(summary);
      await settled();
    },
    [act, settled],
  );

  /** List a provision's releases (a read), each with its undo through the owner verb. */
  const openReleases = useCallback(
    async (row: ProvisionRow) => {
      setFeedback(null);
      const { body } = await client.call('provision_get', { workspaceId, provisionId: row.id });
      if (isErr(body)) {
        setFeedback(explainAct(body));
        return;
      }
      setReleases({ provision: row, rows: releaseRowsOf(body) });
    },
    [client, workspaceId, explainAct],
  );

  const runRelease = useCallback(async () => {
    if (release === null) return;
    const amount = parseAmountToMinor(releaseAmountText);
    if (amount === null) {
      setReleaseError(t('accruals.error.invalid_amount'));
      return;
    }
    if (releaseTargetId === '') {
      setReleaseError(t('accruals.error.invalid_account.target_not_found'));
      return;
    }
    setBusy(true);
    setReleaseError(null);
    const input = { provisionId: release.id, date: releaseDate, amountMinor: amount, targetAccount: releaseTargetId };
    // The same release asked again after an answer that never came is one release, not two.
    const { body } = await client.call('provision_release', { workspaceId, ...input, idempotencyKey: keys.keyFor(['provision_release', input]) });
    keys.settle(['provision_release', input], body);
    setBusy(false);
    if (isErr(body)) {
      setReleaseError(explainAct(body));
      return;
    }
    setRelease(null);
    setPosted({ kind: 'provision', entryId: String((body as Record<string, unknown>).entryId) });
    await settled();
  }, [release, releaseAmountText, releaseTargetId, releaseDate, client, workspaceId, explainAct, settled, t]);

  const accruals = state.kind === 'ok' && only !== 'provision' ? state.accruals.filter((r) => r.status !== 'discarded') : [];
  const provisions = state.kind === 'ok' && only !== 'accrual' ? state.provisions.filter((r) => r.status !== 'discarded') : [];
  const drafts: Draft[] = [
    ...accruals.filter((r) => r.status === 'draft').map((r) => ({ verb: 'accrual_post' as const, id: r.id, seen: seenOf(r) })),
    ...provisions.filter((r) => r.status === 'draft').map((r) => ({ verb: 'provision_post' as const, id: r.id, seen: seenOf(r) })),
  ];

  /**
   * An accrual row's acts: a draft is booked, a booked one is reversed (never one an asset disposal booked itself). A lock
   * stops what books or changes, never the discard: nothing was booked, and a draft left in a sealed year holds the next one (D334).
   */
  const accrualActions = (r: AccrualRow): OverflowMenuItem[] => {
    if (r.status === 'draft') {
      return [
        { key: 'post', label: t('accruals.post'), disabled: !allowed || busy, onSelect: () => void postDrafts([{ verb: 'accrual_post', id: r.id, seen: seenOf(r) }]) },
        { key: 'edit', label: t('accruals.edit'), disabled: !allowed || busy || accounts === null, onSelect: () => editDraft({ mode: 'accrual', of: r }) },
        { key: 'discard', label: t('accruals.discard'), disabled: !right || busy, onSelect: () => void discard('accrual', r.id, formOf({ mode: 'accrual', of: r }), seenOf(r)) },
      ];
    }
    if (r.status !== 'posted' || isDisposalAbgrenzung(r)) return [];
    return [{ key: 'reverse', label: t('accruals.confirmAction.accrual_reverse'), disabled: !allowed || !mayCancel || busy, onSelect: () => setConfirm({ verb: 'accrual_reverse', id: r.id, label: r.description }) }];
  };

  /**
   * A provision row's verbs, behind its ONE overflow (K-21, D137): a posted provision offered up to
   * three buttons side by side (release, reverse, the release history). Nothing about the verbs
   * changes, only where they sit; each still opens its own confirm or dialog before any write.
   */
  const provisionActions = (r: ProvisionRow): OverflowMenuItem[] => {
    if (r.status === 'draft') {
      return [
        {
          key: 'post',
          label: t('accruals.post'),
          disabled: !allowed || busy,
          onSelect: () => void postDrafts([{ verb: 'provision_post', id: r.id, seen: seenOf(r) }]),
        },
        { key: 'edit', label: t('accruals.edit'), disabled: !allowed || busy || accounts === null, onSelect: () => editDraft({ mode: 'provision', of: r }) },
        { key: 'discard', label: t('accruals.discard'), disabled: !right || busy, onSelect: () => void discard('provision', r.id, formOf({ mode: 'provision', of: r }), seenOf(r)) },
      ];
    }
    if (r.status !== 'posted' && r.status !== 'released') return [];
    const items: OverflowMenuItem[] = [];
    if (r.openBalanceMinor > 0) {
      items.push({
        key: 'release',
        label: t('provisions.release'),
        // Booked on its own day in the running year, so the lock of the year it was formed in does not hold it.
        disabled: !right || busy,
        onSelect: () => {
          setReleaseError(null);
          setReleaseAmountText('');
          setReleaseDate(dayAfter(periodEnd));
          setReleaseTargetId(accounts?.find((a) => a.number === r.expenseAccountNumber)?.id ?? '');
          setRelease(r);
        },
      });
    }
    if (r.openBalanceMinor < r.amountMinor) {
      items.push({ key: 'releases', label: t('provisions.releases'), disabled: busy, onSelect: () => void openReleases(r) });
    }
    if (r.status === 'posted') {
      items.push({
        key: 'reverse',
        label: t('accruals.confirmAction.provision_reverse'),
        disabled: !allowed || !mayCancel || busy,
        onSelect: () => setConfirm({ verb: 'provision_reverse', id: r.id, label: r.description }),
      });
    }
    return items;
  };

  /** "6500 Verwaltungsaufwand", or the picker's "Konto wählen" while none is picked: what the table's account cell said. */
  const accountText = (l: PreviewLine): string => (l.accountNumber === '' ? t('accruals.lines.pick') : `${l.accountNumber} ${l.accountName}`.trim());

  const booking = bookingLineOf(preview.lines, drawer === 'accrual' ? preview.reversalLines : []);

  /** One line: what, from which account to which, how much, and its acts. The state is said once it is no draft. */
  interface BookingRow { id: string; day: string; text: string; sub: string; debit: string; credit: string; minor: number; state: string; status: string; actions: OverflowMenuItem[] }
  const stateOf = (r: BookingRow): string => [r.status === 'draft' ? '' : r.state, rowNotes[r.id] ?? ''].filter((x) => x !== '').join(' ');
  const bookingRows: BookingRow[] = [
    ...accruals.map((r) => {
      const contra = `${r.contraAccountNumber} ${r.contraAccountName}`;
      const debitFirst = ACCRUAL_KIND_RULES[r.kind].balanceSide === 'debit';
      return { id: r.id, day: r.periodEnd, text: r.description, sub: t(`accruals.kind.${r.kind}`), debit: debitFirst ? r.balanceAccountNumber : contra, credit: debitFirst ? contra : r.balanceAccountNumber, minor: r.amountMinor, state: r.status === 'reversed' && typeof r.stornoDate === 'string' ? t('accruals.status.reversedOn', { date: formatDate(r.stornoDate) }) : t(`accruals.status.${r.status}`), status: r.status, actions: accrualActions(r) };
    }),
    ...provisions.map((r) => ({
      id: r.id,
      day: r.periodEnd,
      text: r.description,
      sub: t(`provisions.reason.${r.reason}`),
      debit: `${r.expenseAccountNumber} ${r.expenseAccountName}`,
      credit: r.provisionAccountNumber,
      minor: r.amountMinor,
      state: r.status !== 'draft' && r.openBalanceMinor < r.amountMinor && r.openBalanceMinor > 0 ? `${t(`provisions.status.${r.status}`)}, ${t('provisions.openBalance')} ${money(r.openBalanceMinor)}` : t(`provisions.status.${r.status}`),
      status: r.status,
      actions: provisionActions(r),
    })),
  ];

  const accountFieldId = `${previewId}-account`;
  const amountFieldId = `${previewId}-amount`;
  const descriptionFieldId = `${previewId}-description`;
  const errorId = `${previewId}-error`;
  const hintId = (key: string) => `${previewId}-hint-${key}`;

  return (
    <section className="accrual-editor" aria-label={t('accruals.title', { date: formatDate(periodEnd) })} data-period-end={periodEnd}>
      {state.kind === 'loading' && <Skeleton rows={2} height={18} />}
      {state.kind === 'error' && <ErrorBanner error={state.error} onRetry={() => { setState({ kind: 'loading' }); void load(); }} />}
      {bookingRows.length > 0 && (
        <div data-testid="accrual-list">
          <Records<BookingRow>
            id={`closing-${only ?? 'accruals'}`}
            caption={t('accruals.title', { date: formatDate(periodEnd) })}
            rows={bookingRows}
            rowKey={(r) => r.id}
            columns={[
              // The period's end is said once, in the title; the days stand from the first line that is dated inside it.
              ...(bookingRows.some((r) => r.day !== periodEnd) ? [{ key: 'date', label: t('closing.rec.date'), kind: 'date' as const, under: true, spare: true, value: (r: BookingRow) => r.day, render: (r: BookingRow) => dayMonth(r.day) }] : []),
              { key: 'text', label: t('closing.rec.text'), kind: 'text', fill: true, value: (r) => r.text, render: (r) => <span title={r.sub} data-accrual={r.id} data-status={r.status}>{r.text}</span> },
              { key: 'booking', label: t('closing.rec.booking'), kind: 'text', under: true, value: (r) => `${r.debit} ${r.credit}`, render: (r) => <span className="clo-booking">{r.debit}<An />{r.credit}</span> },
              // A list of drafts says nothing here, so the column stands from the first line that is more than one.
              ...(bookingRows.some((r) => stateOf(r) !== '') ? [{ key: 'state', label: t('closing.col.state'), kind: 'text' as const, under: true, value: (r: BookingRow) => stateOf(r) || null, render: (r: BookingRow) => <span className="clo-dim">{stateOf(r)}</span> }] : []),
              { key: 'amount', label: t('closing.rec.amount'), kind: 'amount', numeric: true, value: (r) => ({ minor: r.minor, currency }), render: (r) => money(r.minor) },
            ]}
            act={{ label: t('closing.rec.act'), render: (r) => (r.actions.length > 0 ? <OverflowMenu label={t('provisions.rowActionsFor', { label: r.text })} items={r.actions} /> : null) }}
          />
        </div>
      )}

      {feedback !== null && (
        <p className="accrual-feedback accrual-feedback--error" role="alert">
          {feedback}
        </p>
      )}
      {discarded !== null && (
        <p className="accrual-feedback" role="status" data-testid="accrual-discarded">
          {t('accruals.discarded', { label: discarded.words.description })}{' '}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void takeBack(discarded)}>
            {t('closing.undo')}
          </button>
        </p>
      )}
      {posted !== null && batch === null && (
        <p className="accrual-feedback accrual-feedback--ok" role="status" data-testid="accrual-posted">
          {posted.reversalDate !== undefined ? t('closing.accruals.postedUntil', { date: formatDate(posted.reversalDate) }) : posted.reversalEntryId !== undefined ? t('closing.accruals.reversed') : t('closing.accruals.done')}
        </p>
      )}
      {batch !== null && (
        <p className="accrual-feedback" role="status" data-testid="accrual-batch">
          {t('accruals.batch.summary', { posted: batch.posted, refused: batch.refused.length, remaining: batch.remaining })}
          {batch.already > 0 && ` ${t('accruals.batch.already', { count: batch.already })}`}
          {batch.refused.length > 0 && ` ${t('accruals.batch.refused', { codes: batch.refused.map((r) => r.code).join(', ') })}`}
        </p>
      )}

      {state.kind === 'ok' && (
        <div className="clo-acts">
          {drafts.length > 0 && (
            <WithReason off={off} tip={postTip}>
              <button {...pressable(off, busy, () => void postDrafts(drafts))} className={off === null ? 'btn btn--accent' : 'btn btn--secondary'} data-money-commit={off === null ? 'accrual_post provision_post' : undefined}>
                {off?.lock === true && <LockGlyph size={16} />}
                {t(drafts.length === 1 ? 'closing.accruals.postOne' : 'closing.accruals.post', { count: drafts.length })}
              </button>
            </WithReason>
          )}
          {only !== 'provision' && <ActButton label={t('accruals.new')} off={off} busy={busy} onClick={() => openDrawer('accrual')} />}
          {only !== 'accrual' && <ActButton label={t('provisions.new')} off={off} busy={busy} onClick={() => openDrawer('provision')} />}
          {extra}
        </div>
      )}

      {drawer !== null && form !== null && (
        <DetailDrawer
          open
          title={drawer === 'accrual' ? t('accruals.drawerTitle') : t('provisions.drawerTitle')}
          onClose={closeDrawer}
          closeLabel={t('accruals.close')}
          describedById={fieldError?.field === 'form' ? errorId : undefined}
          trapActive={confirm === null}
          footer={draft.id === null ? undefined : (
            <>
              <span className="accrual-stored" role="status">
                {draft.stored.length > 0 && inputOf(form) !== null && JSON.stringify(inputOf(draft.stored[draft.stored.length - 1] as Form)) === JSON.stringify(inputOf(form)) ? t('accruals.stored') : ''}
              </span>
              {draft.stored.length > 1 && (
                <button type="button" className="btn btn--ghost" onClick={undoChange}>
                  {t('closing.undo')}
                </button>
              )}
              <button type="button" className="btn btn--secondary" onClick={() => void discard(form.mode, draft.id as string, draft.stored[draft.stored.length - 1] ?? form, null)}>
                {t('accruals.discard')}
              </button>
            </>
          )}
        >
          <form
            className="accrual-form"
            onSubmit={(e) => {
              e.preventDefault();
              void store(form);
            }}
          >
            {drawer === 'accrual' ? (
              <fieldset className="accrual-picker">
                <legend>{t('accruals.kindLabel')}</legend>
                {ACCRUAL_KINDS.map((k) => (
                  <div key={k} className="accrual-picker-option">
                    <label className="accrual-picker-label">
                      <input type="radio" name="accrual-kind" value={k} checked={form.kind === k} onChange={() => choose({ kind: k })} aria-describedby={hintId(k)} />
                      <span className="accrual-picker-name">{t(`accruals.kind.${k}`)}</span>
                    </label>
                    <Hint text={t(`accruals.kindHint.${k}`)} label={t('accruals.hintFor', { name: t(`accruals.kind.${k}`) })} describedById={hintId(k)} />
                  </div>
                ))}
              </fieldset>
            ) : (
              <div className="period-field">
                {t('provisions.reasonLabel')}
                <span className="accrual-reason">
                  <Select
                    value={form.reason}
                    onChange={(value) => choose({ reason: value as ProvisionReason })}
                    options={PROVISION_REASONS.map((r) => ({ value: r, label: t(`provisions.reason.${r}`) }))}
                    ariaLabel={t('provisions.reasonLabel')}
                    describedBy={hintId('reason')}
                  />
                  <Hint text={t(`provisions.reasonHint.${form.reason}`)} label={t('accruals.hintFor', { name: t(`provisions.reason.${form.reason}`) })} describedById={hintId('reason')} />
                </span>
              </div>
            )}

            <Field
              label={`${t('accruals.amount')} (${currency})`}
              id={amountFieldId}
              className="period-field"
              error={fieldError?.field === 'amount' ? fieldError.text : undefined}
            >
              <input
                className="field"
                inputMode="decimal"
                value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })}
                onBlur={() => leave('amount')}
              />
            </Field>

            {drawer === 'provision' && (
              <div className="period-field">
                {t('provisions.account')}
                <Select
                  value={form.provisionAccount}
                  onChange={(value) => choose({ provisionAccount: value })}
                  options={[
                    { value: '', label: t('accruals.lines.pick') },
                    ...provisionOptions.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
                  ]}
                  ariaLabel={t('provisions.account')}
                />
              </div>
            )}

            <label className="period-field" htmlFor={accountFieldId}>
              {drawer === 'accrual' ? t('accruals.contraAccount') : t('provisions.expenseAccount')}
            </label>
            <Select
              id={accountFieldId}
              value={form.account}
              onChange={(value) => choose({ account: value })}
              options={[
                {
                  value: '',
                  label: accountsFailed
                    ? t('accruals.accountsFailed')
                    : accounts === null
                      ? t('accruals.accountsLoading')
                      : t('accruals.lines.pick'),
                },
                ...contraOptions.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ]}
              invalid={fieldError?.field === 'account'}
              describedBy={fieldError?.field === 'account' ? errorId : undefined}
              disabled={accounts === null}
              ariaLabel={drawer === 'accrual' ? t('accruals.contraAccount') : t('provisions.expenseAccount')}
            />
            {fieldError?.field === 'account' && (
              <p id={errorId} className="accrual-field-error" role="alert">
                {fieldError.text}
              </p>
            )}

            <Field
              label={t('accruals.description')}
              id={descriptionFieldId}
              className="period-field"
              error={fieldError?.field === 'description' ? fieldError.text : undefined}
            >
              <input
                className="field"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                onBlur={() => leave('description')}
              />
            </Field>

            {drawer === 'accrual' && (
              <Field label={t('accruals.sourceRef')} className="period-field">
                <input className="field" value={form.sourceRef} onChange={(e) => setForm({ ...form, sourceRef: e.target.value })} onBlur={() => leave('sourceRef')} />
              </Field>
            )}

            {fieldError?.field === 'form' && (
              <p id={errorId} className="accrual-field-error" role="alert">
                {fieldError.text}
              </p>
            )}
          </form>

          {/* The booking in one line (D152 rule 4), not a table of what the fields above already say. */}
          {booking !== null && booking.amountMinor > 0 && booking.debit.accountNumber !== '' && booking.credit.accountNumber !== '' && (
            <p className="accrual-booking" data-testid="accrual-preview">
              {t('accruals.booking', { date: formatDate(booking.date), debit: accountText(booking.debit), credit: accountText(booking.credit) })}
              {booking.amountMinor > 0 && (
                <>
                  {' · '}
                  <span className="t-money">{money(booking.amountMinor)}</span>
                </>
              )}
              {booking.reversalDate !== null && <>{' · '}{t('accruals.reversalOn', { date: formatDate(booking.reversalDate) })}</>}
            </p>
          )}
        </DetailDrawer>
      )}

      {confirm !== null && (
        <Modal
          open
          role={ALERT_DIALOG}
          title={t(`accruals.confirm.${confirm.verb}`)}
          onClose={() => setConfirm(null)}
          closeLabel={t('accruals.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setConfirm(null)}>
                {t('accruals.cancel')}
              </button>
              <button type="button" className="btn btn--danger" onClick={() => void runConfirm()}>
                {t(`accruals.confirmAction.${confirm.verb}`)}
              </button>
            </>
          }
        >
          <p className="period-confirm-message">
            {confirm.label}
          </p>
          <ConsequenceLine verb={confirm.verb} />
        </Modal>
      )}

      {releases !== null && (
        <Modal open title={t('provisions.releasesTitle', { description: releases.provision.description })} onClose={() => setReleases(null)} closeLabel={t('accruals.close')} trapActive={confirm === null}>
          {releases.rows.length === 0 ? (
            <p className="period-confirm-message">{t('provisions.noReleases')}</p>
          ) : (
            <div className="accrual-lines-wrap">
              <table className="accrual-lines">
                <caption className="accrual-lines-caption">{t('provisions.releases')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('provisions.releaseDate')}</th>
                    <th scope="col" className="t-num">{t('accruals.amount')}</th>
                    <th scope="col">{t('provisions.targetAccount')}</th>
                    <th scope="col">{t('accruals.col.status')}</th>
                    <th scope="col" className="accrual-lines-actions">{t('accruals.col.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {releases.rows.map((rel) => (
                    <tr key={rel.id} data-release={rel.id}>
                      <td>{formatDate(rel.date)}</td>
                      <td className="t-num">{money(rel.amountMinor)}</td>
                      <td>{rel.targetAccountNumber}</td>
                      <td>{rel.reversedByEntryId === null ? rel.entryId : t('provisions.releaseReversed', { entryId: rel.reversedByEntryId })}</td>
                      <td>
                        {rel.reversedByEntryId === null && (
                          <button type="button" className="btn btn--secondary btn--sm" disabled={!mayCancel || busy} onClick={() => setConfirm({ verb: 'provision_release_reverse', id: rel.id, label: t('provisions.releaseLabel', { date: formatDate(rel.date), amount: money(rel.amountMinor) }) })}>
                            {t('provisions.releaseReverse')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Modal>
      )}

      {release !== null && (
        <Modal
          open
          role={ALERT_DIALOG}
          title={t('provisions.releaseTitle')}
          onClose={() => setRelease(null)}
          closeLabel={t('accruals.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setRelease(null)}>
                {t('accruals.cancel')}
              </button>
              <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void runRelease()}>
                {t('provisions.release')}
              </button>
            </>
          }
        >
          <p className="period-confirm-message">{t('provisions.releaseMessage', { open: money(release.openBalanceMinor) })}</p>
          <label className="period-field">
            {t('accruals.amount')} ({currency})
            <input className="field" inputMode="decimal" value={releaseAmountText} onChange={(e) => setReleaseAmountText(e.target.value)} />
          </label>
          <Field label={t('provisions.releaseDate')} className="period-field">
            <DateField draft value={releaseDate || null} onChange={(iso) => setReleaseDate(iso ?? '')} />
          </Field>
          <div className="period-field">
            {t('provisions.targetAccount')}
            <Select
              value={releaseTargetId}
              onChange={(value) => setReleaseTargetId(value)}
              options={[
                { value: '', label: t('accruals.lines.pick') },
                ...(accounts ?? [])
                  .filter((a) => a.type === 'income' || a.type === 'expense')
                  .map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ]}
              ariaLabel={t('provisions.targetAccount')}
            />
          </div>
          {releaseError !== null && (
            <p className="accrual-field-error" role="alert">
              {releaseError}
            </p>
          )}
          <ConsequenceLine verb="provision_release" />
        </Modal>
      )}
    </section>
  );
}
