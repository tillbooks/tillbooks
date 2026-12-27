/**
 * A18, creditor payments (`/creditor-payments`): select open A17 bills, generate a pain.001.001.09
 * credit-transfer file, and mark them paid once the bank confirms.
 *
 * The five states: loading (skeleton rows on the payable list AND the batch bar), empty ("Nichts zu
 * bezahlen", never a bare "No data", with a link back to Bills), error (banner plus retry), success
 * (the validity confirmation and the download, or the paid confirmation), permission-denied (the
 * padlock; the two write actions are pre-disabled with a tooltip, never shown then rejected).
 *
 * ONE RUN PER CURRENCY (kr-pay-mixed-total). A batch is one currency (one PmtInf, CH1) and the engine
 * refuses a mixed one (`mixed_currency`), so the selection is split by currency: each currency shows
 * its own total and its own debit account, and Generate makes one `create_payment_batch` per currency.
 * A CHF and a EUR amount are never added into one figure. A selection in one currency looks exactly as
 * it always did: one Belastungskonto, one total.
 *
 * THE EARLIER RUNS (kr-pay-batches). Under the run sits the list of every run (`list_payment_batches`),
 * newest first, as layout A (the owner's pick for Aufträge and Wiederkehrend): a row opens in place to
 * show its payments and its acts. A generated run can be downloaded again (`generate_pain001`
 * reproduces the identical file), marked paid through the same confirm as a fresh one
 * (`mark_batch_paid`), or discarded (`discard_payment_batch`, asked first, and for a generated run the
 * question names the file that may already be at the bank), so a bill never stays "in a run" for ever.
 *
 * D118 modernisation: the payable list is the shared `DataTable` (frame, sticky header, density and
 * `.t-num` money, `rowClassName` for a blocked row), the header is `SurfaceHeader`, and the inline
 * confirms (the F8 IBAN capture, the mark-paid question, the discard question) are the shared `Modal`.
 * The mark-paid and discard Modals are alertdialogs: money leaving the workspace, or a run the bank may
 * hold, is a consequential question a stray scrim click must not answer. Figures still render VERBATIM
 * from the read verbs; the only sum here is the one-currency running total of the ticked bills.
 *
 * D152 rule 5 (a list never opens itself), on the money path: NOTHING is ticked on load. The
 * payment file holds exactly the bills the person ticked, one by one or through the explicit
 * "Fällige auswählen" act on the suggestion line, which only NAMES the bills due by the execution
 * date (the F-03 / J3.4 pre-selection used to tick them, so a person could generate a file holding a
 * payment they never chose). A `?focus=<billId>` deep link marks its row current without ticking it.
 * A workspace switch remounts the run view (keyed by the workspace), so no tick, batch, dialog or
 * idempotency key survives into the next workspace, and a write still in flight completes where it
 * was made and speaks nowhere.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';


import { useAddressState } from '../../lib/addressState';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, useTRich, formatMoney, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable } from '../../components/DataTable';
import { TableGear, useJustAdded, useTableList, useTablePick, type TableColumn, type TableList } from '../../components/TableList';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { Provenance } from '../../components/Provenance';
import { Status, type StatusKind } from '../../components/Status';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { BankGlyph, CompareGlyph } from '../../components/icons';
import { MailGlyph } from '../../components/icons/marks';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { useUndoToast } from '../../components/UndoToast';
import { Tabs } from '../../components/Tabs';
import { RunSelection, ruleOfFilter, useRunSelection } from './RunSelection';
import { WithoutBillForm } from './WithoutBillForm';
import { Tooltip } from '../../components/Tooltip';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { useCan, CAP } from '../../lib/capabilities';
import {
  asArray,
  adviceOpen,
  batchCurrency,
  canDiscard,
  debtorEligible,
  selectedTotalMinor,
  selectionByCurrency,
  standingSetOffs,
  tellSuppliers,
  withoutTransfer,
  dueHidden,
  dueLeft,
  dueProposal,
  runRefusalOf,
  payableNow,
  matchHeld,
  defaultDebitAccountId,
  xmlDownloadHref,
  passesPayableFilter,
  dueNowMinor,
  parsePart,
  withParts,
  executionDays,
  minorToField,
  IBAN_BLOCKS,
  DUE_WINDOWS,
  type DueWindow,
  type PayableFilter,
  type CurrencyGroup,
  type DraftBill,
  type DueCurrencies,
  type PayableItem,
  type BatchView,
  type DebtorAccountOption,
} from './model';
import { PaymentPlanning } from './PaymentPlanning';
import { payErrorMessage, runFileState } from './runFile';
import { StatusReport } from './StatusReport';
import { AdviceList, Remittance } from './Remittance';
import { CreditsFigure, useRunPreview } from './RunCredits';
import { AdviceStep, RunStep } from './RunSteps';
import './CreditorPayments.css';
import { bookDayOf, bookToday } from '../../lib/bookDay';
import { PageExplain } from '../../components/PageExplain';

// The alertdialog role travels to the shared Modal as a prop, never as a literal attribute on the
// component, so the modal-role guard reads a bare `<Modal>` and the role lands on the div Modal owns.
const ALERT_DIALOG = 'alertdialog' as const;

/** What a run is called: one its credits settled whole is «Verrechnet», and taken back it is «Aufgehoben». */
function runWord(run: BatchView): string {
  return `pay.status.${run.status === 'discarded' && withoutTransfer(run) ? 'taken_back' : run.status}`;
}

/** The credits moved since the bar was read: nothing was written, and the bar reads them again. */
const CREDITS_MOVED: ReadonlySet<string> = new Set(['credits_do_not_cover', 'nothing_to_transfer', 'preview_stale']);

/** A run list that stays the same object while the runs are not read. */
const NO_RUNS: BatchView[] = [];

/** The generate refusals that mean the batch this act created is dead (discarded elsewhere, or gone). */
const STALE_BATCH: ReadonlySet<string> = new Set(['batch_discarded', 'not_found']);

function todayIso(): string {
  return bookToday();
}

function newKey(): string {
  return crypto.randomUUID();
}

/** The Status kind for a batch (K-22): the glyph carries the state, the word is translated. */
function batchStatusKind(status: BatchView['status']): StatusKind {
  switch (status) {
    case 'paid':
      return 'success';
    case 'generated':
      return 'pending';
    case 'set_off':
      return 'neutral';
    case 'discarded':
      return 'inactive';
    default:
      return 'neutral';
  }
}

/**
 * A row that cannot join a batch: no creditor profile, an unsupported currency, already batched, or held by
 * the match gate (D236 ek-use-pay-gate; the engine refuses it with `match_variance_held` either way).
 */
function isBlocked(item: PayableItem): boolean {
  return !payableNow(item);
}

/** D236 ek-use-pay-gate: a match mark as the one Status word (K-22); `none` (no order) shows nothing. */
const MATCH_MARK_KIND: Record<string, StatusKind> = {
  matched: 'success',
  in_tolerance: 'success',
  partial: 'warn',
  overridden: 'warn',
  variance: 'danger',
  nothing_received: 'pending',
};


/** The causes of the proposal that are no refusal of a run. */
const DUE_CAUSES: ReadonlySet<string> = new Set(['other_currency', 'not_approved', 'approval_rejected', 'draft', 'undated', 'filtered']);

/** The words of a cause: the proposal's own, else the run's refusal as Zahlungsplanung names it (`pay.plan.notDrafted`). */
function refusalWord(reason: string): string {
  return DUE_CAUSES.has(reason) ? `pay.suggest.cause.${reason}` : `pay.plan.notDrafted.${reason}`;
}

/** The `blockedBy` codes the payable row names in its own words; any other reads "nicht zahlbar". */
const BLOCK_WORDS: ReadonlySet<string> = new Set(['bill_on_hold', 'direct_debit_supplier', 'vendor_on_hold']);

/** One run this act made: its batch, its file, and what happens to the file (A36). */
interface RunResult {
  batch: BatchView;
  download: { filename: string; base64: string } | null;
  transmitReason: string | null;
  /** US-A18.8: the execution date the engine moved to the next banking day, or null. */
  moved: { from: string; to: string } | null;
}

/** A generated file read back from `generate_pain001`: the run it belongs to, its name and bytes. */
interface FileAnswer {
  batch: BatchView;
  filename: string;
  base64: string;
  reason: string | null;
}

function fileAnswerOf(body: Record<string, unknown>): FileAnswer {
  return {
    batch: body.batch as BatchView,
    filename: body.filename as string,
    base64: body.xmlBase64 as string,
    reason: typeof body.reason === 'string' ? body.reason : null,
  };
}

/**
 * The route element. Keyed by the workspace, so a switch starts the run view from nothing: list
 * surfaces are not remounted by the shell, and a tick, a generated batch or an open confirm from the
 * workspace just left must never be acted on under the new one.
 */
export function CreditorPayments() {
  const workspaceId = useWorkspaceId();
  return <CreditorPaymentsView key={workspaceId ?? ''} />;
}

function CreditorPaymentsView() {
  const t = useT();
  const tRich = useTRich();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  /**
   * THE PADLOCK (A24, F5 idiom). `create_payment_batch`/`generate_pain001` declare `pay` alone at
   * the engine; `mark_batch_paid` declares `['pay','post']` (it reaches `postEntry` via A14).
   * Affordances are absent without the capability; fail-open while `whoami` is unresolved, because
   * the engine decides. Both hooks unconditionally, combined after (the `Payments.tsx` shape).
   */
  const holdsPay = useCan(CAP.pay);
  const holdsPost = useCan(CAP.post);
  const holdsMasterData = useCan(CAP.manageMasterData);
  const canGenerate = holdsPay;
  const canMarkPaid = holdsPay && holdsPost;
  const canSetProfile = holdsMasterData;

  // A40: which tab is showing, in the address (`?view=plan`). The payment run is the default; planning is the second view.
  const [params, setAddress] = useAddressState();
  const view = params.get('view') === 'plan' ? 'plan' : 'run';
  // D342 point 6: something to pay without a bill, while the company has switched it on.
  const [withoutBill, setWithoutBill] = useState(false);
  const [noBillOpen, setNoBillOpen] = useState(false);
  const [items, setItems] = useState<PayableItem[]>([]);
  // US-A18.22: the due drafts the proposal names, and which currencies it offers (both the engine's answer).
  const [drafts, setDrafts] = useState<DraftBill[]>([]);
  const [dueCurrencies, setDueCurrencies] = useState<DueCurrencies>('all');
  const [accounts, setAccounts] = useState<DebtorAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);

  // The bills the person ticked, and only those: nothing is ticked for them (D152 rule 5).
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /**
   * The debit account the person picked, per currency. A currency with no pick follows the default
   * account in that currency (F-03), so the default follows the selection until the person chooses.
   */
  const [chosenAccounts, setChosenAccounts] = useState<Record<string, string>>({});
  const [executionDate, setExecutionDate] = useState(todayIso());
  // A deep link (`?focus=<billId>`) marks its row current; it never ticks it.
  const [picked, setPicked] = useState<string | null>(null);
  const focusId = params.get('focus') ?? params.get('pick') ?? picked;
  // The books' own currency, off `list_payable` (A18 answers it beside the items).
  const [baseCurrency, setBaseCurrency] = useState('CHF');

  // «In den Zahlungslauf» on one bill (`?pick=<billId>`) is the person choosing that bill, once: the first
  // answered read uses it up, ticked or not, and it leaves the address. A bill later taken out of a run, or a page
  // opened again, never ticks it by itself.
  const pickId = params.get('pick');
  const usedPick = useRef<string | null>(null);

  // The runs made on this visit (one per currency), each a line above the payable list, which stays.
  const [results, setResults] = useState<RunResult[]>([]);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<Err | null>(null);
  // Critic F2: the "run was discarded" wording belongs to a GENERATE refusal of the act's batch only;
  // a create refused `not_found` (a bill) keeps the shared sentence.
  const [genErrorStale, setGenErrorStale] = useState(false);
  // In a split selection, the currency whose run was refused (the earlier ones were made).
  const [genErrorCurrency, setGenErrorCurrency] = useState<string | null>(null);

  // The run the mark-paid question is about: a fresh one or one opened from the list.
  const [markTarget, setMarkTarget] = useState<BatchView | null>(null);
  const [valueDate, setValueDate] = useState(todayIso());
  const [paidOn, setPaidOn] = useState<Record<string, string>>({});
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<Err | null>(null);

  // F8: capturing a vendor's IBAN (set_creditor_bank_profile) so the payable flow completes from an
  // empty workspace. Without this surface every row on a fresh workspace is a dead end.
  const [profileFor, setProfileFor] = useState<PayableItem | null>(null);
  const [profileIban, setProfileIban] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<Err | null>(null);

  // kr-pay-batches: the earlier runs, the one opened in place, and its acts.
  const [runs, setRuns] = useState<BatchView[] | null>(null);
  const [runsFailed, setRunsFailed] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [runFile, setRunFile] = useState<FileAnswer | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runError, setRunError] = useState<Err | null>(null);
  const [discardTarget, setDiscardTarget] = useState<BatchView | null>(null);
  const [discardChecked, setDiscardChecked] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<Err | null>(null);

  /**
   * US-A18.12 (kr-pay-partial): the part of a ticked bill the person pays now, as typed. A bill with no
   * entry pays its open amount (the engine's proposal); an entry that does not parse holds the run.
   */
  const [parts, setParts] = useState<Record<string, string>>({});
  /**
   * A48 (kr-pay-skonto): the NET Skonto a ticked bill takes, as typed, and the reason a bill past its
   * Skonto window carries (offered once the engine refused `skonto_window_closed` for it). No entry is
   * no Skonto: the run sends the bill as before.
   */
  const [skontos, setSkontos] = useState<Record<string, string>>({});
  const [skontoReasons, setSkontoReasons] = useState<Record<string, string>>({});
  /**
   * D237 (kr-pay-date-per-bill): under `creditor_payments.date_per_bill = on` a ticked bill may name its own
   * execution date; empty takes the engine's (the bill's due date when later than the run's). Off, no column.
   */
  const [datePerBill, setDatePerBill] = useState(false);
  /** US-A18.26 (`creditor_payments.advice_reminder`): the opened run shows its steps, and a run whose suppliers wait is marked. */
  const [adviceSteps, setAdviceSteps] = useState(true);
  /** The run whose texts for every supplier are open under its steps. */
  const [adviceList, setAdviceList] = useState<string | null>(null);
  const undo = useUndoToast();
  const [itemDates, setItemDates] = useState<Record<string, string>>({});
  /**
   * US-A18.9 (kr-pay-debit-ccy): the currencies whose run the person confirmed the bank converts
   * (`confirmConversion`), after the engine refused `debit_currency_mismatch`. Per currency, per act.
   */
  const [conversion, setConversion] = useState<Record<string, boolean>>({});
  // US-A18.12 (kr-pay-item-remove): the bill being taken out of a generated run, asked first.
  const [removeTarget, setRemoveTarget] = useState<{ run: BatchView; vendorBillId: string; name: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<Err | null>(null);
  // US-A18.11 (kr-ven-iban-approve): the supplier whose waiting IBAN the person decides.
  const [ibanFor, setIbanFor] = useState<PayableItem | null>(null);
  const [ibanProfile, setIbanProfile] = useState<{ iban: string; pendingIban: string | null; confirmed: boolean } | null>(null);
  const [ibanBusy, setIbanBusy] = useState(false);
  const [ibanError, setIbanError] = useState<Err | null>(null);

  /**
   * The create act in progress per currency (see `handleGenerate`): its question and its key. A
   * currency with no entry has no act outstanding.
   */
  const createActs = useRef<Record<string, { asked: string; key: string }>>({});

  // Every payable read is numbered; only the latest may answer, so a read a retry or a re-read
  // overtook never paints over the newer one.
  const loadSeq = useRef(0);
  // `quiet` re-reads under what is on the page (after a run was made): no skeleton, so nothing leaves the screen.
  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    const mine = ++loadSeq.current;
    if (!quiet) setLoading(true);
    setError(null);
    setDenied(false);

    const [payableRes, partsRes, accountsRes] = await Promise.all([
      client.call('list_payable', { workspaceId }),
      client.call('list_vendor_bill_parts', { workspaceId }),
      client.call('list_bank_accounts', { workspaceId }),
    ]);
    if (mine !== loadSeq.current) return;

    if (isErr(payableRes.body)) {
      if (payableRes.body.error === 'permission_denied' || payableRes.status === 403) setDenied(true);
      else setError(payableRes.body);
      setLoading(false);
      return;
    }
    // Without its parts a bill would be paid in full, so the page does not go on without them.
    if (isErr(partsRes.body) && partsRes.body.error !== 'unknown_action') {
      setError(partsRes.body);
      setLoading(false);
      return;
    }
    const loadedItems = withParts(asArray<PayableItem>(payableRes.body.items), isErr(partsRes.body) ? [] : asArray(partsRes.body.bills));
    setItems(loadedItems);
    // A re-read only ever NARROWS the person's ticks: a bill that left the list or can no longer join
    // a batch drops out, so the run never carries an id the person cannot see. Nothing is added.
    // ONE EXCEPTION (critic F1): while a create act is outstanding (its answer may have been lost), a
    // bill now "already batched" may sit in THIS act's own landed batch; the same-key retry replays
    // that batch and produces its file, so the tick stays (and stays untickable, see `selection`).
    const actOutstanding = Object.keys(createActs.current).length > 0;
    setSelected((prev) => {
      const byId = new Map(loadedItems.map((i) => [i.billId, i]));
      const kept = [...prev].filter((id) => {
        const item = byId.get(id);
        if (item === undefined) return false;
        if (payableNow(item)) return true;
        return actOutstanding && item.alreadyBatchedInto !== null && item.batchable && item.hasCreditorProfile;
      });
      return kept.length === prev.size ? prev : new Set(kept);
    });
    const base = typeof payableRes.body.baseCurrency === 'string' ? payableRes.body.baseCurrency : 'CHF';
    setBaseCurrency(base);
    setDrafts(asArray<DraftBill>(payableRes.body.drafts));
    setDueCurrencies(payableRes.body.dueCurrencies === 'base' ? 'base' : 'all');

    if (!isErr(accountsRes.body)) {
      const opts = asArray<DebtorAccountOption>(accountsRes.body.bankAccounts);
      setAccounts(opts);
    }
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** kr-pay-batches: every run, newest first. A failed read says so in one quiet line with a retry. */
  const runsSeq = useRef(0);
  const loadRuns = useCallback(async () => {
    if (workspaceId === null) return;
    const mine = ++runsSeq.current;
    const response = await client.call('list_payment_batches', { workspaceId });
    if (mine !== runsSeq.current) return;
    if (isErr(response.body)) {
      setRunsFailed(true);
      return;
    }
    setRunsFailed(false);
    const read = asArray<BatchView>(response.body.batches);
    setRuns(read);
    // The lines of this visit follow the run's state: a run the bank refused, somebody discarded or that is paid
    // keeps no file, because its bills are payable again (or paid) and the old file would pay them twice.
    setResults((prev) =>
      prev.map((r) => {
        const now = read.find((run) => run.id === r.batch.id);
        return now === undefined || now.status === r.batch.status ? r : { ...r, batch: now, download: now.status === 'generated' ? r.download : null };
      }),
    );
  }, [client, workspaceId]);

  useEffect(() => {
    void loadRuns();
    // Somebody else may have discarded a run meanwhile: read the runs again when the person comes back to the page.
    const again = () => void loadRuns();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [loadRuns]);

  /**
   * A file leaves the page only for a run that still stands: the click reads the run first, and a run that is
   * discarded or paid by now, holds a supplier on payment hold, or cannot be read gives no file. The link keeps its bytes for its name and role.
   */
  const [fileRefused, setFileRefused] = useState<{ batchId: string; error: Err } | null>(null);
  const downloadFile = useCallback(
    async (batchId: string, file: { filename: string; base64: string }) => {
      if (workspaceId === null) return;
      setFileRefused(null);
      const state = await runFileState(client, workspaceId, batchId);
      if (state.kind === 'refused') {
        setFileRefused({ batchId, error: state.error });
        return;
      }
      if (state.kind === 'gone') {
        void loadRuns();
        return;
      }
      const anchor = document.createElement('a');
      anchor.href = xmlDownloadHref(file.base64);
      anchor.download = file.filename;
      anchor.click();
    },
    [client, workspaceId, loadRuns],
  );

  // The bills of a run that is discarded by now are to pay again: the list follows, without a skeleton.
  const discardedLines = results.filter((r) => r.batch.status === 'discarded').map((r) => r.batch.id).join(' ');
  useEffect(() => {
    if (discardedLines !== '') void load(true);
  }, [discardedLines, load]);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'creditor_payments.date_per_bill' }).then((response) => {
      if (!live || isErr(response.body)) return;
      setDatePerBill((response.body as { setting?: { value?: unknown } }).setting?.value === 'on');
    });
    void client.call('settings_get', { workspaceId, key: 'creditor_payments.advice_reminder' }).then((response) => {
      if (!live || isErr(response.body)) return;
      const setting = (response.body as { setting?: { key?: unknown; value?: unknown } }).setting;
      setAdviceSteps(!(setting?.key === 'creditor_payments.advice_reminder' && setting.value === 'off'));
    });
    void client.call('settings_get', { workspaceId, key: 'creditor_payments.without_bill' }).then((response) => {
      if (!live || isErr(response.body)) return;
      const setting = (response.body as { setting?: { key?: unknown; value?: unknown } }).setting;
      setWithoutBill(setting?.key === 'creditor_payments.without_bill' && setting.value === 'on');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  // US-A18.7: "Zahlungslauf öffnen" on a Kreditoren row lands here with `?run=<id>`: that run opens in
  // place once the list has it (the person's act, so the D152 rule 5 deep-link exception).
  // A link to a bill that already sits in a run opens that run: the list of what is to pay does not hold it.
  const runParam = params.get('run') ?? items.find((i) => i.billId === focusId)?.alreadyBatchedInto ?? null;
  const runOpened = useRef<string | null>(null);
  useEffect(() => {
    if (runParam === null || runs === null || runOpened.current === runParam) return;
    if (!runs.some((r) => r.id === runParam)) return;
    runOpened.current = runParam;
    runAdded(runParam);
    setOpenRun(runParam);
  }, [runParam, runs]);

  const openProfile = useCallback((item: PayableItem) => {
    setProfileFor(item);
    setProfileIban('');
    setProfileError(null);
  }, []);

  const saveProfile = useCallback(async () => {
    if (workspaceId === null || profileFor === null || profileIban.trim() === '') return;
    setSavingProfile(true);
    setProfileError(null);
    const response = await client.call('set_creditor_bank_profile', {
      workspaceId,
      vendorId: profileFor.vendorId,
      iban: profileIban.trim(),
      idempotencyKey: newKey(),
    });
    if (isErr(response.body)) {
      setProfileError(response.body);
      setSavingProfile(false);
      return;
    }
    setSavingProfile(false);
    setProfileFor(null);
    void load();
  }, [client, workspaceId, profileFor, profileIban, load]);

  /**
   * kr-list-pay-filter: narrow the payable list by due window, vendor and currency, and by a search
   * over the vendor and the bill number. Off by default (every payable bill, as before). A tick on a
   * row the filter hides is dropped, so the run never carries a bill the person cannot see.
   */
  const [payFilter, setPayFilter] = useState<PayableFilter>({ due: null, vendorId: null, currency: null });
  const [paySearch, setPaySearch] = useState('');
  // D342 point 7: the saved rule the list follows; only choosing one ticks, and only bills a run takes.
  const listRef = useRef<TableList<PayableItem> | null>(null);
  const runSelection = useRunSelection(workspaceId, items, (billIds) => {
    const payable = new Set(items.filter(payableNow).map((i) => i.billId));
    // The rule shows what it finds: the column filters go with the page's own.
    listRef.current?.view.clearAll();
    setPaySearch('');
    setPayFilter({ due: null, vendorId: null, currency: null });
    setSelected(new Set(billIds.filter((id) => payable.has(id))));
  });
  const savedFound = runSelection.found;
  const today = todayIso();
  /**
   * What is still to pay: a bill that sits in a run is that run's, so it is neither listed nor counted here (it stands in the
   * opened run). One exception (critic F1): a tick kept for an act whose answer was lost stays in sight until that act ends.
   */
  const toPay = useMemo(() => items.filter((item) => item.alreadyBatchedInto === null || selected.has(item.billId)), [items, selected]);
  /** The filter bar stands only over bills to tick: with none left it is off the page, and then it hides nothing. */
  const filterShown = toPay.length > 0;
  const passes = useCallback(
    (item: Pick<PayableItem, 'billId' | 'vendorId' | 'currency' | 'dueDate' | 'vendorName' | 'vendorReference'>) => {
      if (!filterShown) return true;
      if (savedFound !== null && !savedFound.has(item.billId)) return false;
      const needle = paySearch.trim().toLowerCase();
      return (
        passesPayableFilter(item, payFilter, today) &&
        (needle === '' || `${item.vendorName ?? ''} ${item.vendorReference ?? ''}`.toLowerCase().includes(needle))
      );
    },
    [filterShown, payFilter, paySearch, today, savedFound],
  );
  /** US-A18.11: open the supplier's waiting IBAN beside the one runs pay now (`get_creditor_bank_profile`). */
  const openIban = useCallback(
    async (item: PayableItem) => {
      if (workspaceId === null) return;
      setIbanFor(item);
      setIbanProfile(null);
      setIbanError(null);
      const response = await client.call('get_creditor_bank_profile', { workspaceId, vendorId: item.vendorId });
      if (isErr(response.body)) {
        setIbanError(response.body);
        return;
      }
      const profile = (response.body as { bankProfile?: { iban?: unknown; pendingIban?: unknown; confirmed?: unknown } | null }).bankProfile;
      if (profile !== null && profile !== undefined && typeof profile.iban === 'string') {
        setIbanProfile({
          iban: profile.iban,
          pendingIban: typeof profile.pendingIban === 'string' ? profile.pendingIban : null,
          confirmed: profile.confirmed === true,
        });
      }
    },
    [client, workspaceId],
  );

  // The payable list on the shared table. The part, Skonto and date fields stand in the rows of the ticked bills. No
  // footer total: the list may be mixed-currency, and the bar below says each currency on its own. A saved
  // rule is made of the page's own filters, never of a funnel.
  const referenceWords = useCallback(
    (item: PayableItem): string => {
      if (item.alreadyBatchedInto !== null) return t('pay.status.alreadyBatched');
      if (item.blockedBy != null && IBAN_BLOCKS.has(item.blockedBy)) return t('pay.iban.check');
      if (item.blockedBy != null) return t(`pay.blocked.${BLOCK_WORDS.has(item.blockedBy) ? item.blockedBy : 'other'}`);
      if (!item.hasCreditorProfile) return t('pay.addCreditorIban');
      if (!item.batchable) return t('pay.unsupportedCurrency');
      const refusal = runRefusalOf(item);
      if (refusal !== null && !matchHeld(item)) return t(refusalWord(refusal));
      return t(`pay.referenceKind.${item.referenceKind}`);
    },
    [t],
  );
  const columns = useMemo<TableColumn<PayableItem>[]>(
    () => [
      { key: 'vendor', name: true, header: t('pay.column.vendor'), value: (item) => item.vendorName ?? '' },
      { key: 'due', header: t('pay.column.due'), kind: 'date', value: (item) => item.dueDate },
      { key: 'amount', header: t('pay.column.amount'), kind: 'amount', value: (item) => ({ minor: item.amountMinor, currency: item.currency }) },
      {
        // D236 ek-use-pay-gate: the bill's match state; under `hold` the held word and, on hover, why.
        key: 'match',
        header: t('pay.column.match'),
        kind: 'status',
        value: (item) => {
          const gate = item.matchGate;
          if (gate === undefined || gate === null || MATCH_MARK_KIND[gate.mark] === undefined) return null;
          return gate.hold ? t('pay.match.held') : t(`pay.match.mark.${gate.mark}`);
        },
        render: (item) => {
          const gate = item.matchGate;
          if (gate === undefined || gate === null || MATCH_MARK_KIND[gate.mark] === undefined) return null;
          return gate.hold ? (
            <span className="pay-cp-match">
              <Status kind="danger" label={t('pay.match.held')} />
              <IconButton icon="info" small name={t('pay.match.heldWhy')} context={t('pay.match.heldBody')} />
            </span>
          ) : (
            <Status kind={MATCH_MARK_KIND[gate.mark] ?? 'neutral'} label={t(`pay.match.mark.${gate.mark}`)} />
          );
        },
      },
      {
        // US-A18.12 (kr-pay-partial): a ticked bill pays its open amount unless the person types a part.
        key: 'part',
        header: t('pay.column.part'),
        always: true,
        kind: 'number',
        control: true,
        render: (item) => {
          if (!selected.has(item.billId)) return '';
          const typed = parts[item.billId];
          const invalid = typed !== undefined && parsePart(typed, item.amountMinor) === null;
          return (
            <input
              className="field t-num pay-cp-part"
              inputMode="decimal"
              aria-label={t('pay.partFor', { vendor: item.vendorName ?? '' })}
              aria-invalid={invalid || undefined}
              title={invalid ? t('pay.partInvalid') : typed === undefined && dueNowMinor(item, executionDate) < item.amountMinor ? t('pay.partDue') : undefined}
              value={typed ?? minorToField(dueNowMinor(item, executionDate))}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const value = event.target.value;
                setParts((prev) => ({ ...prev, [item.billId]: value }));
              }}
            />
          );
        },
      },
      {
        // A48 (kr-pay-skonto): an optional NET Skonto per ticked bill; empty is none.
        key: 'skonto',
        header: t('pay.column.skonto'),
        always: true,
        kind: 'number',
        control: true,
        render: (item) => {
          if (!selected.has(item.billId)) return '';
          const typed = skontos[item.billId] ?? '';
          const invalid = typed.trim() !== '' && parsePart(typed, item.amountMinor) === null;
          return (
            <input
              className="field t-num pay-cp-part"
              inputMode="decimal"
              aria-label={t('pay.skonto.for', { vendor: item.vendorName ?? '' })}
              aria-invalid={invalid || undefined}
              title={invalid ? t('pay.skonto.invalid') : undefined}
              value={typed}
              placeholder="0.00"
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const value = event.target.value;
                setSkontos((prev) => ({ ...prev, [item.billId]: value }));
              }}
            />
          );
        },
      },
      ...(datePerBill
        ? [
            {
              // D237 (kr-pay-date-per-bill): the bill's own execution date; empty is the engine's choice.
              key: 'date',
              header: t('pay.column.date'),
              always: true,
              control: true,
              render: (item: PayableItem) => {
                if (!selected.has(item.billId)) return '';
                return (
                  // The row itself opens the bill; a click in its date does not.
                  <span onClick={(event) => event.stopPropagation()}>
                    <DateField
                      draft
                      ariaLabel={t('pay.dateFor', { vendor: item.vendorName ?? '' })}
                      value={itemDates[item.billId] || null}
                      onChange={(iso) => setItemDates((prev) => ({ ...prev, [item.billId]: iso ?? '' }))}
                    />
                  </span>
                );
              },
            },
          ]
        : []),
      {
        key: 'reference',
        header: t('pay.column.reference'),
        value: referenceWords,
        // The blocked reason in dim ink, or the one fix-it that unblocks the row (F8): capturing the
        // vendor's IBAN is the row's only verb, so it stays in the cell that names what is missing.
        render: (item) =>
          item.alreadyBatchedInto !== null ? (
            <span className="pay-cp-hint">{t('pay.status.alreadyBatched')}</span>
          ) : item.blockedBy != null && IBAN_BLOCKS.has(item.blockedBy) ? (
            // US-A18.11: a changed or unconfirmed IBAN pays only once a person confirms it, here.
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={!canSetProfile}
              title={canSetProfile ? undefined : t('pay.needsMasterData')}
              onClick={() => void openIban(item)}
            >
              {t('pay.iban.check')}
            </button>
          ) : item.blockedBy != null ? (
            <span className="pay-cp-hint" title={item.holdReason ?? undefined}>
              {referenceWords(item)}
            </span>
          ) : !item.hasCreditorProfile ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={!canSetProfile}
              aria-describedby={canSetProfile ? undefined : 'pay-profile-denied'}
              onClick={() => openProfile(item)}
            >
              {t('pay.addCreditorIban')}
            </button>
          ) : !item.batchable || (runRefusalOf(item) !== null && !matchHeld(item)) ? (
            // US-A18.22: any other bill the run would refuse says why, before it is ticked.
            <span className="pay-cp-hint">{referenceWords(item)}</span>
          ) : (
            referenceWords(item)
          ),
      },
    ],
    [t, referenceWords, canSetProfile, openProfile, openIban, selected, parts, skontos, datePerBill, itemDates, executionDate],
  );
  const list = useTableList<PayableItem>({ id: 'creditor-payable', headId: `creditor-payable.${workspaceId ?? ''}`, name: t('pay.tabs.run'), columns, rows: toPay, rowKey: (i) => i.billId, loads: 'all', keep: passes });
  const shownItems = list.rows;

  // The ticks of the table: a blocked row cannot be ticked, but a tick it still carries can always be taken back.
  const ticked = useMemo(() => [...selected], [selected]);
  const pick = useTablePick(list, {
    label: (item) => t('pay.selectOne', { vendor: item.vendorName ?? '' }),
    allLabel: t('pay.selectBills'),
    isDisabled: useCallback((item: PayableItem) => isBlocked(item) && !selected.has(item.billId), [selected]),
    ticked,
    onTicked: useCallback((keys: readonly string[]) => setSelected(new Set(keys)), []),
  });
  /** What the run takes and every total counts: the ticked bills on screen, never one a filter hides. */
  const tickedShown = useMemo(() => new Set(pick.rows.map((i) => i.billId)), [pick.rows]);
  // As before: a tick on a row a filter hides is dropped, not kept for later.
  useEffect(() => {
    const visible = new Set(shownItems.map((i) => i.billId));
    setSelected((prev) => {
      const kept = [...prev].filter((id) => visible.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [shownItems]);
  listRef.current = list;

  useEffect(() => {
    if (pickId === null) usedPick.current = null;
    if (pickId === null || loading || error !== null || usedPick.current === pickId) return;
    usedPick.current = pickId;
    setPicked(pickId);
    const bill = toPay.find((i) => i.billId === pickId);
    if (bill !== undefined && passes(bill) && payableNow(bill)) {
      // The person asked for this bill: a column filter kept from another day does not keep it out.
      if (!shownItems.some((i) => i.billId === pickId)) list.view.clearAll();
      setSelected((prev) => new Set(prev).add(pickId));
    }
    setAddress({ pick: null });
  }, [pickId, loading, error, toPay, passes, shownItems, list, setAddress]);

  // The row a link names is seen, once.
  const seenFocus = useRef<string | null>(null);
  useEffect(() => {
    if (loading || focusId === null || seenFocus.current === focusId) return;
    if (!toPay.some((i) => i.billId === focusId)) return;
    seenFocus.current = focusId;
    if (!shownItems.some((i) => i.billId === focusId)) list.view.clearAll();
  }, [loading, focusId, toPay, shownItems, list]);

  // kr-pay-batches: the run list. A run's amount is its own control sum in its own currency.
  const accountName = useCallback((id: string) => accounts.find((a) => a.id === id)?.name ?? '', [accounts]);
  const runColumns = useMemo<TableColumn<BatchView>[]>(
    () => [
      { key: 'execution', header: t('pay.runs.column.execution'), kind: 'date', value: (run) => run.executionDate },
      {
        key: 'account',
        name: true,
        header: t('pay.runs.column.account'),
        // A run without a transfer debits no account.
        value: (run) => (withoutTransfer(run) ? '' : accountName(run.bankAccountId)),
      },
      { key: 'count', header: t('pay.runs.column.count'), kind: 'number', value: (run) => (withoutTransfer(run) ? null : (run.nbOfTxs ?? run.items.length)) },
      {
        key: 'amount',
        header: t('pay.runs.column.amount'),
        kind: 'amount',
        value: (run) => {
          const currency = batchCurrency(run);
          return run.ctrlSumMinor === null || currency === null ? null : { minor: run.ctrlSumMinor, currency };
        },
      },
      {
        key: 'status',
        header: t('pay.runs.column.status'),
        kind: 'status',
        value: (run) => t(runWord(run)),
        render: (run) => {
          const waiting = adviceSteps && adviceOpen(run) ? tellSuppliers(run).length : 0;
          return (
            <span className="pay-cp-run-state">
              <Status kind={batchStatusKind(run.status)} label={t(runWord(run))} {...(run.status === 'set_off' ? { glyph: CompareGlyph } : {})} />
              {run.status === 'set_off' && <span className="pay-cp-dim t-money">{formatMoney(run.setOffMinor ?? 0, batchCurrency(run) ?? baseCurrency)}</span>}
              {waiting > 0 && (
                <Tooltip content={t(waiting === 1 ? 'pay.advice.openOne' : 'pay.advice.openMany', { n: waiting })}>
                  <span className="pay-cp-wait" role="img" tabIndex={0} aria-label={t(waiting === 1 ? 'pay.advice.openOne' : 'pay.advice.openMany', { n: waiting })}>
                    <MailGlyph size={16} />
                  </span>
                </Tooltip>
              )}
            </span>
          );
        },
      },
    ],
    [t, accountName, adviceSteps, baseCurrency],
  );
  const runList = useTableList<BatchView>({ id: 'creditor-runs', headId: `creditor-runs.${workspaceId ?? ''}`, name: t('pay.runs.title'), columns: runColumns, rows: runs ?? NO_RUNS, rowKey: (run) => run.id, loads: 'all' });
  // A run this page made, or a link names, is seen: a filter kept from another day does not keep it out.
  const runAdded = useJustAdded(runList);

  // kr-pay-partial: what each ticked bill pays now; a part that does not parse counts as nothing and
  // holds the run (`partsInvalid`), so no total ever shows a figure that will not be sent.
  const partOf = useCallback(
    (item: PayableItem) => {
      const typed = parts[item.billId];
      return typed === undefined ? dueNowMinor(item, executionDate) : (parsePart(typed, item.amountMinor) ?? 0);
    },
    [parts, executionDate],
  );
  /** A48: the typed net Skonto of a bill, null for none (an empty field), NaN when it does not parse. */
  const skontoOf = useCallback(
    (item: PayableItem): number | null => {
      const typed = (skontos[item.billId] ?? '').trim();
      if (typed === '') return null;
      return parsePart(typed, item.amountMinor) ?? Number.NaN;
    },
    [skontos],
  );
  const partsInvalid = [...tickedShown].some((id) => {
    const typed = parts[id];
    const item = items.find((i) => i.billId === id);
    if (item === undefined) return false;
    return (typed !== undefined && parsePart(typed, item.amountMinor) === null) || Number.isNaN(skontoOf(item) ?? 0);
  });
  // A48: a ticked bill takes a Skonto, so the run pays less than the total shown (the engine nets it).
  const anySkonto = [...tickedShown].some((id) => {
    const item = items.find((i) => i.billId === id);
    return item !== undefined && (skontoOf(item) ?? 0) > 0;
  });
  // kr-pay-mixed-total: the selection by currency, one run each, the book's currency first.
  const groups = useMemo(
    () => selectionByCurrency(items, tickedShown, baseCurrency, partOf),
    [items, tickedShown, baseCurrency, partOf],
  );
  // The currency the one-currency bar speaks: the selection's, else the book's own.
  const selectedCurrency = groups[0]?.currency ?? baseCurrency;
  const split = groups.length > 1;

  // F-03 (J3.4), a SUGGESTION: the bills due by the execution date, each currency with its own sum, and what is due
  // but not in it with its cause (US-A18.22). Nothing is ticked until the person takes it ("Fällige auswählen").
  // The proposal covers what the filters leave: the page's own, and for the bills of the table the column filters too.
  const due = useMemo(() => {
    const visible = new Set(shownItems.map((i) => i.billId));
    const columnHidden = new Set(toPay.filter((i) => passes(i) && !visible.has(i.billId)).map((i) => i.billId));
    const covered = items.filter((i) => passes(i) && !columnHidden.has(i.billId));
    const propose = (bills: readonly PayableItem[], waiting: readonly DraftBill[]) =>
      dueProposal(bills.map((i) => ({ ...i, amountMinor: dueNowMinor(i, executionDate) })), waiting, { by: executionDate, baseCurrency, currencies: dueCurrencies });
    return { ...propose(covered, drafts.filter(passes)), hidden: propose(items.filter((i) => columnHidden.has(i.billId)), []) };
  }, [items, toPay, shownItems, drafts, passes, executionDate, baseCurrency, dueCurrencies]);
  const suggestion = useMemo(() => due.currencies.flatMap((c) => c.ready.billIds), [due]);
  // A filter in a head may be one kept from another day: the due bills it hides are named, with their sum.
  const left = useMemo(() => [...dueHidden(due.hidden), ...dueLeft(due)], [due]);
  const takeSuggestion = useCallback(() => setSelected(new Set(suggestion)), [suggestion]);

  // A deep-linked row is scrolled into view once the list is on screen (current, never ticked).
  useEffect(() => {
    if (loading || focusId === null) return;
    document.querySelector('.pay-cp tr[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [loading, focusId]);

  /**
   * F-03 (J3.4): the debit account of a currency defaults to the bank account in that currency (never
   * the EUR account for CHF bills), and follows it until the person picks one for that currency.
   */
  const accountFor = useCallback(
    (currency: string) => chosenAccounts[currency] ?? defaultDebitAccountId(accounts, currency),
    [chosenAccounts, accounts],
  );

  /**
   * ONE create key per ACT and per currency (the Wave B-2 lesson). An act is "make the run for exactly
   * this question" (account, ticked ids of that currency, date). Its key is minted when the person
   * first clicks, reused only to retry that same act (a create whose answer was lost replays instead
   * of writing twice), and retired when the act completes or the question changes.
   *
   * THE STALE BATCH. A create that landed is replayed under its key for ever, so if its batch was
   * discarded (or is gone) before the generate succeeded, a same-key retry would hand back that dead
   * batch id and the person would be stuck on `batch_discarded`. When the generate refuses the batch
   * that way, the act re-mints its key and creates a fresh run once, in the same click.
   */
  /**
   * What a currency's run sends (kr-pay-partial): a bill paid in full by id (`itemIds`, the shape a run
   * always sent), and only a bill paid in part as `items:[{vendorBillId, amountMinor}]`.
   */
  const itemsOf = useCallback(
    (group: CurrencyGroup) => {
      const full: string[] = [];
      const part: { vendorBillId: string; amountMinor?: number; skontoMinor?: number; skontoReason?: string; executionDate?: string }[] = [];
      for (const id of group.ids) {
        const item = items.find((i) => i.billId === id);
        // kr-pay-date-per-bill: a bill with its own date always travels as an item.
        const ownDate = datePerBill ? (itemDates[id] ?? '').trim() : '';
        const dated = ownDate === '' ? {} : { executionDate: ownDate };
        const amount = item === undefined ? 0 : partOf(item);
        const partShown = item !== undefined && amount !== item.amountMinor;
        // A48: with a Skonto and the whole open amount in the field, the engine pays that less the Skonto and its
        // Vorsteuer. A smaller amount in the field (typed, or the part due of a bill in parts) is sent as it stands there.
        const skonto = item === undefined ? null : skontoOf(item);
        const reason = (skontoReasons[id] ?? '').trim();
        if (skonto !== null && skonto > 0) {
          part.push({
            vendorBillId: id,
            ...(partShown ? { amountMinor: amount } : {}),
            skontoMinor: skonto,
            ...(reason === '' ? {} : { skontoReason: reason }),
            ...dated,
          });
        } else if (item !== undefined && amount !== item.amountMinor) part.push({ vendorBillId: id, amountMinor: amount, ...dated });
        else if (ownDate !== '') part.push({ vendorBillId: id, ...dated });
        else full.push(id);
      }
      return { ...(full.length > 0 ? { itemIds: full } : {}), ...(part.length > 0 ? { items: part } : {}) };
    },
    [items, partOf, skontoOf, skontoReasons, datePerBill, itemDates],
  );
  // US-A18.25: what the open credits of the ticked bills settle. Set-offs are in the book's currency, so only that run has any.
  const [creditsTick, setCreditsTick] = useState(0);
  const baseGroup = partsInvalid || executionDate === '' ? undefined : groups.find((g) => g.currency === baseCurrency);
  const readAgain = useMemo(() => ({ items, creditsTick }), [items, creditsTick]);
  const baseAccount = baseGroup === undefined ? '' : accountFor(baseGroup.currency);
  const { preview, reading, seen } = useRunPreview(
    workspaceId,
    baseGroup === undefined ? null : { ...itemsOf(baseGroup), executionDate, ...(baseAccount === '' ? {} : { bankAccountId: baseAccount }) },
    readAgain,
  );
  /** The run of this currency is settled by its credits: made without a transfer and without a file. */
  const settles = useCallback((currency: string) => preview !== null && preview.coversAll && preview.currency === currency, [preview]);

  const questionOf = useCallback(
    (group: CurrencyGroup) =>
      JSON.stringify({
        bankAccountId: accountFor(group.currency),
        itemIds: [...group.ids].sort(),
        parts: itemsOf(group).items ?? [],
        executionDate,
        confirmConversion: conversion[group.currency] === true,
        setOffOnly: settles(group.currency),
      }),
    [accountFor, executionDate, itemsOf, conversion, settles],
  );
  for (const [currency, act] of Object.entries(createActs.current)) {
    const group = groups.find((g) => g.currency === currency);
    if (group === undefined || act.asked !== questionOf(group)) delete createActs.current[currency];
  }

  /** Create and generate the run of one currency. Answers the run, or the refusal and whether it is stale. */
  const runOne = useCallback(
    async (group: CurrencyGroup): Promise<{ ok: true; result: RunResult } | { ok: false; error: Err; stale: boolean }> => {
      const asked = questionOf(group);
      // At most one fresh create per click: the second pass runs only after a stale batch.
      for (let pass = 0; pass < 2; pass += 1) {
        const act = createActs.current[group.currency] ?? { asked, key: newKey() };
        createActs.current[group.currency] = act;
        const created = await client.call('create_payment_batch', {
          workspaceId,
          bankAccountId: accountFor(group.currency),
          ...itemsOf(group),
          executionDate,
          ...(conversion[group.currency] === true ? { confirmConversion: true } : {}),
          ...(settles(group.currency) ? { setOffOnly: true } : {}),
          // What the bar showed is what the run does: the engine refuses when a credit or a bill moved meanwhile.
          ...(seen !== null && group.currency === baseCurrency ? { expectPreviewSha256: seen } : {}),
          idempotencyKey: act.key,
        });
        if (isErr(created.body)) return { ok: false, error: created.body, stale: false };
        const batchId = created.body.batchId as string;
        const drafted = created.body.batch as BatchView | undefined;
        if (drafted?.status === 'set_off') {
          delete createActs.current[group.currency];
          return { ok: true, result: { batch: drafted, download: null, transmitReason: null, moved: null } };
        }
        // US-A18.8: a weekend or a closing day moved to the next banking day, said as a hint.
        const movedRaw = (created.body as { executionDateMoved?: { from?: unknown; to?: unknown } }).executionDateMoved;
        const moved =
          typeof movedRaw?.from === 'string' && typeof movedRaw.to === 'string' ? { from: movedRaw.from, to: movedRaw.to } : null;

        const generated = await client.call('generate_pain001', { workspaceId, batchId, idempotencyKey: newKey() });
        if (isErr(generated.body)) {
          const stale = STALE_BATCH.has(generated.body.error);
          if (stale) {
            // The batch this act created is dead: the act's next create must write, not replay it.
            createActs.current[group.currency] = { asked, key: newKey() };
            if (pass === 0) continue;
          }
          return { ok: false, error: generated.body, stale };
        }
        // The act is complete: an identical question asked later is a new act with a new key.
        delete createActs.current[group.currency];
        const file = fileAnswerOf(generated.body);
        return {
          ok: true,
          result: { batch: file.batch, download: { filename: file.filename, base64: file.base64 }, transmitReason: file.reason, moved },
        };
      }
      return { ok: false, error: { ok: false, error: 'batch_discarded' }, stale: true };
    },
    [client, workspaceId, accountFor, executionDate, questionOf, itemsOf, conversion, settles, seen, baseCurrency],
  );

  /** US-A18.25: a run of set-offs taken back. Its bills are payable again; `tick` puts their ticks back (the undo). */
  const takeBackSetOffs = useCallback(
    async (run: BatchView, tick: boolean): Promise<boolean> => {
      const response = await client.call('discard_payment_batch', { workspaceId, batchId: run.id, idempotencyKey: newKey() });
      void loadRuns();
      if (isErr(response.body)) {
        undo.refuse(payErrorMessage(t, response.body));
        return false;
      }
      await load(true);
      if (tick) setSelected((prev) => new Set([...prev, ...standingSetOffs(run).map((s) => s.vendorBillId)]));
      return true;
    },
    [client, workspaceId, load, loadRuns, undo, t],
  );

  const saySettled = useCallback(
    (run: BatchView) => {
      const done = standingSetOffs(run);
      const bills = new Set(done.map((s) => s.vendorBillId)).size;
      const credits = new Set(done.map((s) => s.vendorCreditId ?? s.creditReference)).size;
      undo.say(
        t('pay.settled.done', {
          bills: t(bills === 1 ? 'pay.settled.bill' : 'pay.settled.bills', { n: bills }),
          credits: t(credits === 1 ? 'pay.settled.credit' : 'pay.settled.credits', { n: credits }),
        }),
        () => takeBackSetOffs(run, true),
      );
    },
    [undo, takeBackSetOffs, t],
  );

  /** US-A18.26: a person states that the suppliers of a run have the advice, or that they do not after all. */
  const tell = useCallback(
    async (run: BatchView, sent: boolean): Promise<boolean> => {
      setRunBusy(true);
      const response = await client.call('mark_payment_advice_sent', { workspaceId, batchId: run.id, ...(sent ? {} : { sent: false }), idempotencyKey: newKey() });
      setRunBusy(false);
      void loadRuns();
      if (isErr(response.body)) {
        undo.refuse(payErrorMessage(t, response.body));
        return false;
      }
      return true;
    },
    [client, workspaceId, loadRuns, undo, t],
  );
  const tellAndSay = useCallback(
    async (run: BatchView, sent: boolean) => {
      if (!(await tell(run, sent))) return;
      const n = tellSuppliers(run).length;
      undo.say(sent ? t(n === 1 ? 'pay.advice.toldOne' : 'pay.advice.toldMany', { n }) : t('pay.advice.reopened'), () => tell(run, !sent));
    },
    [tell, undo, t],
  );

  /**
   * kr-pay-mixed-total: one run per currency, in order. A refused currency stops the act there; the
   * runs already made stay made, and their bills leave the selection so a retry makes only the rest.
   */
  const handleGenerate = useCallback(async () => {
    // No run before the credits are read for exactly this selection: every door to this act waits, not one button.
    if (reading) return;
    if (workspaceId === null || groups.length === 0 || groups.some((g) => accountFor(g.currency) === '')) return;
    setGenerating(true);
    setGenError(null);
    setGenErrorStale(false);
    setGenErrorCurrency(null);
    setMismatchCurrency(null);
    const made: RunResult[] = [];
    for (const group of groups) {
      const outcome = await runOne(group);
      if (!outcome.ok) {
        setGenError(outcome.error);
        setGenErrorStale(outcome.stale);
        setGenErrorCurrency(split ? group.currency : null);
        // US-A18.9: the debit account is in another currency; the person may confirm the bank converts.
        if (outcome.error.error === 'debit_currency_mismatch') setMismatchCurrency(group.currency);
        if (CREDITS_MOVED.has(outcome.error.error)) setCreditsTick((n) => n + 1);
        break;
      }
      made.push(outcome.result);
    }
    if (made.length > 0) {
      const done = new Set(made.flatMap((r) => [...r.batch.items, ...(r.batch.coveredBills ?? [])].map((i) => i.vendorBillId)));
      setSelected((prev) => new Set([...prev].filter((id) => !done.has(id))));
      // A run made before and not yet paid keeps its line, so its file stays one click away.
      runAdded(made[0]?.batch.id);
      const files = made.filter((r) => r.batch.status !== 'set_off');
      setResults((prev) => [...files, ...prev.filter((r) => r.batch.status === 'generated' && !files.some((m) => m.batch.id === r.batch.id))]);
      if (files.length > 0) setMadeTick((n) => n + 1);
      // What the credits settled has no file to fetch: one line says it, and takes it back.
      for (const r of made) if (r.batch.status === 'set_off') saySettled(r.batch);
      void load(true);
    }
    setGenerating(false);
    void loadRuns();
  }, [workspaceId, reading, groups, accountFor, runOne, split, load, loadRuns, saySettled]);

  // The file's line stands above the list, the button that made it below: go to the download, the act that comes next.
  const [madeTick, setMadeTick] = useState(0);
  const downloadRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (madeTick > 0) downloadRef.current?.focus();
  }, [madeTick]);

  /**
   * US-A18.9: "Bank rechnet um": the person confirms the conversion for the refused currency, and the
   * act runs again once that confirmation is in state (a new question, so a new key).
   */
  const [mismatchCurrency, setMismatchCurrency] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const generateRef = useRef(handleGenerate);
  generateRef.current = handleGenerate;
  useEffect(() => {
    if (retryTick > 0) void generateRef.current();
  }, [retryTick]);
  const confirmConversion = useCallback((currency: string) => {
    setConversion((prev) => ({ ...prev, [currency]: true }));
    setRetryTick((n) => n + 1);
  }, []);

  const openMarkPaid = useCallback(
    (target: BatchView) => {
      setMarkTarget(target);
      setMarkError(null);
      setConfirmChecked(false);
      setValueDate(target.executionDate ?? executionDate);
    },
    [executionDate],
  );

  const confirmMarkPaid = useCallback(async () => {
    if (workspaceId === null || markTarget === null || !confirmChecked) return;
    setMarking(true);
    setMarkError(null);
    const response = await client.call('mark_batch_paid', {
      workspaceId,
      batchId: markTarget.id,
      confirmation: true,
      valueDate,
      idempotencyKey: newKey(),
    });
    if (isErr(response.body)) {
      setMarkError(response.body);
      setMarking(false);
      // Refused because the run moved on meanwhile: its line follows.
      void loadRuns();
      return;
    }
    const paid = response.body.batch as BatchView;
    setResults((prev) => prev.map((r) => (r.batch.id === paid.id ? { ...r, batch: paid, download: null } : r)));
    setPaidOn((prev) => ({ ...prev, [paid.id]: valueDate }));
    setMarkTarget(null);
    setMarking(false);
    // The ticks are the next run's: only the paid run's own bills leave them.
    const paidIds = new Set(paid.items.map((i) => i.vendorBillId));
    setSelected((prev) => new Set([...prev].filter((id) => !paidIds.has(id))));
    setRunFile((prev) => (prev !== null && prev.batch.id === paid.id ? null : prev));
    void load(true);
    void loadRuns();
  }, [client, workspaceId, markTarget, valueDate, confirmChecked, load, loadRuns]);

  /** kr-pay-batches: the file of an earlier generated run, read again (identical bytes, no re-flip). */
  const fetchRunFile = useCallback(
    async (run: BatchView) => {
      if (workspaceId === null) return null;
      setRunBusy(true);
      setRunError(null);
      const response = await client.call('generate_pain001', { workspaceId, batchId: run.id, idempotencyKey: newKey() });
      setRunBusy(false);
      // Made or refused, the run may stand differently now (a draft became a run with a file, or somebody discarded it).
      void loadRuns();
      if (isErr(response.body)) {
        setRunError(response.body);
        return null;
      }
      const file = fileAnswerOf(response.body);
      setRunFile(file);
      return file;
    },
    [client, workspaceId, loadRuns],
  );

  /**
   * US-A18.18: a second person releases a run that `generate_pain001` held with `needs_release`; the
   * creator is refused `release_by_creator`. The file is then made with "Datei erzeugen".
   */
  const releaseRun = useCallback(
    async (run: BatchView) => {
      if (workspaceId === null) return;
      setRunBusy(true);
      setRunError(null);
      const response = await client.call('release_payment_batch', { workspaceId, batchId: run.id, idempotencyKey: newKey() });
      setRunBusy(false);
      if (isErr(response.body)) {
        setRunError(response.body);
        return;
      }
      void loadRuns();
    },
    [client, workspaceId, loadRuns],
  );

  const openDiscard = useCallback((run: BatchView) => {
    setDiscardTarget(run);
    setDiscardChecked(false);
    setDiscardError(null);
  }, []);

  /** kr-pay-batches: discard a draft or generated run (asked first); its bills are payable again. */
  const confirmDiscard = useCallback(async () => {
    if (workspaceId === null || discardTarget === null) return;
    if (discardTarget.status === 'generated' && !discardChecked) return;
    setDiscarding(true);
    setDiscardError(null);
    const response = await client.call('discard_payment_batch', {
      workspaceId,
      batchId: discardTarget.id,
      confirmation: true,
      idempotencyKey: newKey(),
    });
    setDiscarding(false);
    if (isErr(response.body)) {
      setDiscardError(response.body);
      void loadRuns();
      return;
    }
    const gone = discardTarget.id;
    setDiscardTarget(null);
    setResults((prev) => prev.filter((r) => r.batch.id !== gone));
    setRunFile((prev) => (prev !== null && prev.batch.id === gone ? null : prev));
    void load();
    void loadRuns();
  }, [client, workspaceId, discardTarget, discardChecked, load, loadRuns]);

  /**
   * US-A18.12 (kr-pay-item-remove): take one bill out of a run. The engine discards the run and makes a
   * new one of the rest (same amounts, account and date); a generated run's file is void afterwards, so
   * that act is asked first and sends `confirmation`. The new run opens in place.
   */
  const removeItem = useCallback(
    async (run: BatchView, vendorBillId: string) => {
      if (workspaceId === null) return;
      setRemoving(true);
      setRemoveError(null);
      const response = await client.call('remove_payment_batch_item', {
        workspaceId,
        batchId: run.id,
        vendorBillId,
        ...(run.status === 'generated' ? { confirmation: true } : {}),
        idempotencyKey: newKey(),
      });
      setRemoving(false);
      if (isErr(response.body)) {
        setRemoveError(response.body);
        void loadRuns();
        return;
      }
      setRemoveTarget(null);
      const next = (response.body as { batchId?: unknown }).batchId;
      if (typeof next === 'string') runAdded(next);
      setOpenRun(typeof next === 'string' ? next : null);
      setRunFile(null);
      setResults((prev) => prev.filter((r) => r.batch.id !== run.id));
      void load();
      void loadRuns();
    },
    [client, workspaceId, load, loadRuns],
  );

  /** US-A18.11: a person confirms or rejects the waiting IBAN (`confirm_creditor_iban`). */
  const decideIban = useCallback(
    async (confirm: boolean) => {
      if (workspaceId === null || ibanFor === null || ibanProfile === null) return;
      setIbanBusy(true);
      setIbanError(null);
      const response = await client.call('confirm_creditor_iban', {
        workspaceId,
        vendorId: ibanFor.vendorId,
        // The IBAN the person saw and decides: the waiting one, else the unconfirmed first one. Another
        // IBAN arriving meanwhile is refused `iban_changed`, never confirmed unseen.
        iban: ibanProfile.pendingIban ?? ibanProfile.iban,
        confirm,
        idempotencyKey: newKey(),
      });
      setIbanBusy(false);
      if (isErr(response.body)) {
        setIbanError(response.body);
        return;
      }
      setIbanFor(null);
      void load();
    },
    [client, workspaceId, ibanFor, ibanProfile, load],
  );

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('pay.error.permission_denied')} />;

  const eligibleAccounts = accounts.filter(debtorEligible);
  const missingAccount = groups.some((g) => accountFor(g.currency) === '');

  // US-A18.22: what is due and not in the proposal, one entry per cause, each currency on its own. It also stands on
  // a page with nothing to tick: a due draft that waits for its approval is no reason to say nothing.
  const leftOut =
    tickedShown.size === 0 && left.length > 0 ? (
      <div className="pay-cp-suggest pay-cp-left">
        <span id="pay-cp-left-title">{t('pay.suggest.left')}</span>
        <ul aria-labelledby="pay-cp-left-title">
          {left.map((l) => (
            <li key={l.reason}>
              <span className="t-money">{l.amounts.map((a) => formatMoney(a.minor, a.currency)).join(', ')}</span>{' '}
              {l.count > 1 ? `${t(refusalWord(l.reason))} (${l.count})` : t(refusalWord(l.reason))}
            </li>
          ))}
        </ul>
      </div>
    ) : null;
  // kr-list-pay-filter: a facet is offered only where it can change the list (D152 rule 2).
  const vendorChoices = [...new Map(toPay.map((i) => [i.vendorId, i.vendorName ?? i.vendorId])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1], 'de-CH'),
  );
  const currencyChoices = [...new Set(toPay.map((i) => i.currency))].sort();
  const payFacets: FilterFacet[] = [
    ...(toPay.some((i) => i.dueDate !== null) || payFilter.due !== null
      ? [
          {
            key: 'due',
            label: t('pay.filter.due'),
            options: DUE_WINDOWS.map((w) => ({ value: w, label: t(`pay.filter.dueWindow.${w}`) })),
            value: payFilter.due,
            onChange: (value: string | null) => setPayFilter((f) => ({ ...f, due: (value as DueWindow | null) ?? null })),
          },
        ]
      : []),
    ...(vendorChoices.length > 1 || payFilter.vendorId !== null
      ? [
          {
            key: 'vendor',
            label: t('pay.column.vendor'),
            options: vendorChoices.map(([id, name]) => ({ value: id, label: name })),
            value: payFilter.vendorId,
            onChange: (value: string | null) => setPayFilter((f) => ({ ...f, vendorId: value })),
          },
        ]
      : []),
    ...(currencyChoices.length > 1 || payFilter.currency !== null
      ? [
          {
            key: 'currency',
            label: t('pay.filter.currency'),
            options: currencyChoices.map((c) => ({ value: c, label: c })),
            value: payFilter.currency,
            onChange: (value: string | null) => setPayFilter((f) => ({ ...f, currency: value })),
          },
        ]
      : []),
  ];

  const noMatch = (
    <EmptyState
      title={t('pay.filter.emptyTitle')}
      hint={t('pay.filter.emptyHint')}
      filtered={{
        onClear: () => {
          runSelection.choose(null);
          list.view.clearAll();
          setPaySearch('');
          setPayFilter({ due: null, vendorId: null, currency: null });
        },
        clearLabel: t('pay.filter.clear'),
      }}
    />
  );

  /** The Belastungskonto pick for one currency; `label` names the currency when the selection is split. */
  const accountSelect = (currency: string, label: string) => {
    const value = accountFor(currency);
    return (
      <Field label={label} className="pay-cp-field">
        {/* Critic F4: no account at all, or none in the batch's currency (no silent any-currency
            default); either way the act waits for a deliberate pick. */}
        <Select
          value={value}
          onChange={(next) => setChosenAccounts((prev) => ({ ...prev, [currency]: next }))}
          disabled={eligibleAccounts.length === 0}
          options={[
            ...(eligibleAccounts.length === 0
              ? [{ value: '', label: t('pay.needsBankAccount') }]
              : value === ''
                ? [{ value: '', label: t('pay.pickAccountInCurrency', { currency }) }]
                : []),
            ...eligibleAccounts.map((a) => ({ value: a.id, label: a.name })),
          ]}
          ariaLabel={label}
        />
      </Field>
    );
  };

  /** The files the button makes: none when the credits settle all that is ticked. */
  const files = groups.length === 0 ? 1 : groups.filter((g) => !settles(g.currency)).length;
  /** What is ticked in one currency and, once credits count against it, what they take off and what is transferred. */
  const totals = (label: string, currency: string, totalMinor: number) => {
    const live = preview !== null && preview.currency === currency ? preview : null;
    return (
      <>
        <div className="pay-cp-total">
          <span>{label}</span>
          <strong className="t-money">{formatMoney(live?.selectedMinor ?? totalMinor, currency)}</strong>
          {/* A48: the run nets the Skonto and its Vorsteuer; the figure above is before it (beside credits it is after it). */}
          {!split && live === null && anySkonto && <PageExplain of="runBeforeSkonto" name={t('pay.skonto.info')} />}
        </div>
        {live !== null && (
          <>
            <CreditsFigure preview={live} />
            <div className="pay-cp-total">
              <span>{t('pay.credits.transfer')}</span>
              <strong className="t-money">{formatMoney(live.transferMinor, currency)}</strong>
            </div>
          </>
        )}
      </>
    );
  };

  const genErrorBanner =
    genError !== null ? (
      <ErrorBanner
        error={genError}
        message={
          genErrorStale
            ? t('pay.error.batchGone')
            : genError.error === 'already_batched'
              ? t('pay.error.alreadyBatched')
              : genError.error === 'match_variance_held'
                ? t('pay.match.heldBody')
                : genErrorCurrency !== null && genError.error !== 'debit_currency_mismatch'
                  ? `${t('pay.error.runRefused', { currency: genErrorCurrency })} ${payErrorMessage(t, genError)}`
                  : payErrorMessage(t, genError)
        }
      />
    ) : null;
  /**
   * A48: a Skonto past its window is refused `skonto_window_closed` for one bill; the run may still take
   * it when the supplier granted it anyway, which the person states as the reason (D172). The field
   * appears under the bar for exactly that bill, and the next Generate sends it as `skontoReason`.
   */
  const lateSkontoBill =
    genError !== null && genError.error === 'skonto_window_closed' && typeof genError.vendorBillId === 'string'
      ? items.find((i) => i.billId === genError.vendorBillId) ?? null
      : null;
  const skontoReasonOffer =
    lateSkontoBill !== null ? (
      <div className="pay-cp-suggest">
        <Field label={t('pay.skonto.reasonFor', { vendor: lateSkontoBill.vendorName ?? '' })} id="pay-skonto-reason">
          <input
            className="field"
            maxLength={500}
            value={skontoReasons[lateSkontoBill.billId] ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              setSkontoReasons((prev) => ({ ...prev, [lateSkontoBill.billId]: value }));
            }}
          />
        </Field>
      </div>
    ) : null;
  // US-A18.9: the refused currency's run may still go out from this account if the bank converts.
  const conversionOffer =
    genError !== null && genError.error === 'debit_currency_mismatch' && mismatchCurrency !== null ? (
      <p className="pay-cp-suggest">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={generating || !canGenerate || reading}
          onClick={() => confirmConversion(mismatchCurrency)}
        >
          {t('pay.conversion.confirm', { currency: mismatchCurrency })}
        </button>
      </p>
    ) : null;

  /** supplier-payments-2: one line says the file is ready (or paid), what is in it, and what comes next. */
  const runPanel = (result: RunResult, index: number) => {
    const { batch, download, transmitReason, moved } = result;
    const currency = batchCurrency(batch) ?? selectedCurrency;
    // The day the person confirmed here; a run paid elsewhere meanwhile says only that it is paid.
    const paid = batch.status === 'paid' ? paidOn[batch.id] : undefined;
    const deniedId = index === 0 ? 'pay-markpaid-denied' : `pay-markpaid-denied-${batch.id}`;
    return (
      <div key={batch.id} className="panel pay-cp-result">
        <div className="pay-cp-result-line">
          {/* The shared Status word (K-22): a glyph from the set plus the word, never colour alone. */}
          <span aria-live="polite">
            <Status
              kind={batchStatusKind(batch.status)}
              label={paid !== undefined ? t('pay.paidOn', { date: formatDate(paid) }) : t(`pay.status.${batch.status}`)}
            />
          </span>
          <p className="pay-cp-summary">
            {tRich(batch.items.length === 1 ? 'pay.summary.one' : 'pay.summary.other', {
              n: batch.items.length,
              total: (
                <span className="t-money">
                  {formatMoney(batch.ctrlSumMinor ?? batch.items.reduce((n, i) => n + i.amountMinor, 0), currency)}
                </span>
              ),
              date: executionDays(batch).map(formatDate).join(' – '),
            })}
          </p>
          {/* The bank has not seen the file yet, so getting it is the strong act and "Als bezahlt markieren" stands
              beside it. */}
          <div className="pay-cp-result-acts">
            {batch.status === 'generated' && (
              <button
                type="button"
                className={download === null ? 'btn btn--primary' : 'btn btn--secondary'}
                disabled={!canMarkPaid}
                aria-describedby={canMarkPaid ? undefined : deniedId}
                onClick={() => openMarkPaid(batch)}
              >
                {t('pay.markPaidAction')}
              </button>
            )}
            {/* A36 (D-A36.11): TILL uploads no payment file, and there is no transmit control on this surface. The person
                uploads and releases it in the bank's own eBanking; for an account routed over EBICS the words say so,
                because that channel fetches statements only. They stand on the download: hover, focus, a screen reader. */}
            {download !== null && batch.status === 'generated' && (
              <Tooltip content={transmitReason === 'upload_in_ebanking' ? t('pay.transmitNote.ebanking') : t('pay.transmitNote.manual')}>
                <a
                  {...(index === 0 ? { ref: downloadRef } : {})}
                  className="btn btn--primary"
                  href={xmlDownloadHref(download.base64)}
                  download={download.filename}
                  onClick={(event) => {
                    event.preventDefault();
                    void downloadFile(batch.id, download);
                  }}
                >
                  {t('pay.download')}
                </a>
              </Tooltip>
            )}
          </div>
        </div>
        {fileRefused?.batchId === batch.id && <ErrorBanner error={fileRefused.error} message={payErrorMessage(t, fileRefused.error)} />}
        {batch.status === 'generated' && !canMarkPaid && (
          <p id={deniedId} className="pay-cp-denied-note" role="note">
            {t('pay.needsCapability')}
          </p>
        )}
        {/* US-A18.8: a weekend or a SIC/TARGET2 closing day, moved to the next banking day: a hint,
            never an error. */}
        {moved !== null && (
          <p className="pay-cp-hint" role="status">
            {t('pay.movedHint', { date: formatDate(moved.to) })}
          </p>
        )}
        {creditLines(batch)}
      </div>
    );
  };

  /** US-A18.23 and US-A18.24: the credit notes this run set off, the Skonto that fell away beside them, and what stays open. */
  const creditLines = (batch: BatchView, withSetOffs = true) => {
    const currency = batchCurrency(batch) ?? selectedCurrency;
    const say = (c: { vendorName: string | null; reference: string | null; date: string; amountMinor: number; currency: string }) =>
      t(c.reference === null ? 'pay.openCreditNoRef' : 'pay.openCredit', {
        vendor: c.vendorName ?? '',
        ref: c.reference ?? '',
        date: formatDate(c.date),
        amount: formatMoney(c.amountMinor, c.currency),
      });
    const lines: [string, string[]][] = [
      ['pay.setOff.done', (withSetOffs ? standingSetOffs(batch) : []).map((s) => say({ ...s, reference: s.creditReference, date: s.creditDate, currency }))],
      ['pay.setOff.noSkonto', (batch.skontoNotTaken ?? []).map((s) => [s.vendorReference, formatMoney(s.skontoMinor, currency)].filter(Boolean).join(', '))],
      ['pay.openCredits', (batch.openCreditNotes ?? []).map((c) => say({ ...c, reference: c.vendorReference, date: c.creditDate, amountMinor: c.openMinor }))],
      ['pay.setOff.prepayments', (batch.openPrepayments ?? []).map((p) => say({ ...p, reference: null, amountMinor: p.openMinor }))],
    ];
    return lines.map(([key, list]) =>
      list.length === 0 ? null : (
        <p key={key} className="pay-cp-hint">
          {t(key, { list: list.join('; ') })}
        </p>
      ),
    );
  };

  /** US-A18.12: one bill out, the rest stays a run. A generated run asks first. */
  const removeButton = (run: BatchView, vendorBillId: string, vendorName: string | null) =>
    canDiscard(run) && (
      <IconButton
        icon="remove"
        small
        name={t('pay.runs.removeItem')}
        context={vendorName ?? ''}
        disabled={removing || !canGenerate}
        onClick={() => {
          setRemoveError(null);
          if (run.status === 'generated') setRemoveTarget({ run, vendorBillId, name: vendorName ?? '' });
          else void removeItem(run, vendorBillId);
        }}
      />
    );

  /** One bill of an opened run: paid by the bank or settled by credits, and which credits took how much off. */
  const runLine = (run: BatchView, line: { billId: string; vendorName: string | null; reference: string | null; amountMinor: number; currency: string; paid: boolean; marks: string[] }) => {
    const credits = standingSetOffs(run)
      .filter((s) => s.vendorBillId === line.billId)
      .map((s) => `${t('pay.settled.on', { credit: s.creditReference ?? t('pay.credits.noNumber'), date: formatDate(s.creditDate) })} ${formatMoney(-s.amountMinor, line.currency)}`);
    return (
      <li key={line.billId}>
        {line.paid ? <BankGlyph size={16} className="pay-cp-dim" /> : <CompareGlyph size={16} className="pay-cp-dim" />}
        <span>
          {line.vendorName ?? ''}{' '}
          <span className="pay-cp-dim">{[[line.reference, ...credits].filter(Boolean).join(', '), ...line.marks].filter((part) => part !== '').join(' · ')}</span>
        </span>
        <span className="t-money">{formatMoney(line.amountMinor, line.currency)}</span>
        {removeButton(run, line.billId, line.vendorName) || <span />}
      </li>
    );
  };

  /** US-A18.26: the steps of a run, each with its act (`creditor_payments.advice_reminder = step`). */
  const runSteps = (run: BatchView) => {
    if (run.status === 'discarded' || workspaceId === null) return null;
    const why = t('pay.needsCapability');
    const settled = run.status === 'set_off';
    const made = run.status !== 'draft';
    const menu: OverflowMenuItem[] = [
      ...(made ? [{ key: 'texts', label: t('pay.remittance.open'), onSelect: () => setAdviceList((prev) => (prev === run.id ? null : run.id)) }] : []),
      ...(canDiscard(run) ? [{ key: 'discard', label: t('pay.runs.discardRun'), danger: true, disabled: !canGenerate, onSelect: () => openDiscard(run) }] : []),
    ];
    const more = menu.length > 0 && <OverflowMenu label={t('pay.runs.more', { date: formatDate(run.executionDate) })} items={menu} />;
    return (
      <>
        <ol className="pay-cp-steps" aria-label={t('pay.steps.label')}>
          {settled ? (
            <RunStep name={t('pay.steps.settled')} state="done" date={run.executionDate} tools={more}>
              {settledUndo(run)}
            </RunStep>
          ) : (
            <RunStep
              name={t('pay.steps.file')}
              state={made ? 'done' : 'later'}
              date={run.generatedAt == null ? null : bookDayOf(run.generatedAt)}
              tools={
                run.status === 'generated' && (
                  <IconButton
                    icon="download"
                    small
                    name={t('pay.runs.file')}
                    context={canGenerate ? '' : why}
                    disabled={runBusy || !canGenerate}
                    onClick={() => void fetchRunFile(run).then((file) => (file === null ? undefined : downloadFile(run.id, file)))}
                  />
                )
              }
            >
              {!made && (
                <>
                  {releaseButton(run)}
                  <button type="button" className="btn btn--primary" disabled={runBusy || !canGenerate} title={canGenerate ? undefined : why} onClick={() => void fetchRunFile(run)}>
                    {t('pay.runs.fetchFile')}
                  </button>
                </>
              )}
            </RunStep>
          )}
          {standingSetOffs(run).length > 0 && (
            <AdviceStep workspaceId={workspaceId} run={run} ready={made} disabled={runBusy || !canGenerate} why={why} onTell={(sent) => void tellAndSay(run, sent)} />
          )}
          {!settled && (
            <RunStep name={t('pay.steps.paid')} state={run.status === 'paid' ? 'done' : 'later'} date={run.status === 'paid' ? (run.paidOn ?? run.executionDate) : null} tools={more}>
              {run.status === 'generated' && (
                <button type="button" className="btn btn--primary" disabled={!canMarkPaid} title={canMarkPaid ? undefined : why} onClick={() => openMarkPaid(run)}>
                  {t('pay.markPaidAction')}
                </button>
              )}
            </RunStep>
          )}
        </ol>
        {adviceList === run.id && made && <AdviceList workspaceId={workspaceId} batchId={run.id} />}
      </>
    );
  };

  /** US-A18.18: a run above the release threshold waits for a second person before its file. */
  const releaseButton = (run: BatchView) =>
    run.status === 'draft' && runError !== null && runError.error === 'needs_release' ? (
      <button type="button" className="btn btn--secondary" disabled={runBusy || !canGenerate} onClick={() => void releaseRun(run)}>
        {t('pay.runs.release')}
      </button>
    ) : null;

  /** US-A18.25: a set-off run is taken back at once: no file was ever made, so there is nothing to ask. */
  const settledUndo = (run: BatchView) => (
    <button
      type="button"
      className="btn btn--secondary"
      disabled={runBusy || !canGenerate}
      title={canGenerate ? undefined : t('pay.needsCapability')}
      onClick={() => {
        setRunBusy(true);
        void takeBackSetOffs(run, false).then((done) => {
          setRunBusy(false);
          if (done) undo.say(t('pay.settled.undone'));
        });
      }}
    >
      {t('pay.settled.undo')}
    </button>
  );

  /** The acts of a run in one row, as before its steps (`creditor_payments.advice_reminder = off`). */
  const runActs = (run: BatchView) => {
    const file = runFile !== null && runFile.batch.id === run.id ? runFile : null;
    return (
      <div className="pay-cp-run-acts">
        {releaseButton(run)}
        {(run.status === 'generated' || run.status === 'draft') &&
          (file === null ? (
            <button type="button" className="btn btn--secondary" disabled={runBusy || !canGenerate} onClick={() => void fetchRunFile(run)}>
              {t('pay.runs.fetchFile')}
            </button>
          ) : (
            <a
              className="btn btn--primary"
              href={xmlDownloadHref(file.base64)}
              download={file.filename}
              onClick={(event) => {
                event.preventDefault();
                void downloadFile(run.id, file);
              }}
            >
              {t('pay.download')}
            </a>
          ))}
        {run.status === 'generated' && (
          <button
            type="button"
            className={file === null ? 'btn btn--primary' : 'btn btn--secondary'}
            disabled={!canMarkPaid}
            title={canMarkPaid ? undefined : t('pay.needsCapability')}
            onClick={() => openMarkPaid(run)}
          >
            {t('pay.markPaidAction')}
          </button>
        )}
        {canDiscard(run) && (
          <button
            type="button"
            className="btn btn--ghost"
            disabled={!canGenerate}
            title={canGenerate ? undefined : t('pay.needsCapability')}
            onClick={() => openDiscard(run)}
          >
            {t('pay.runs.discard')}
          </button>
        )}
        {run.status === 'set_off' && settledUndo(run)}
        {/* D237 (kr-pay-remittance): the Zahlungsavis once the run has its file, or needs none. */}
        {(run.status === 'generated' || run.status === 'paid' || run.status === 'set_off') && workspaceId !== null && <Remittance workspaceId={workspaceId} batchId={run.id} />}
      </div>
    );
  };

  /** kr-pay-batches: an opened run, in place under its row: its bills, then its steps. */
  const runDetail = (run: BatchView) => {
    const currency = batchCurrency(run);
    const covered = run.status === 'discarded' ? [] : (run.coveredBills ?? []);
    return (
      <div className="pay-cp-run-detail">
        {run.items.length + covered.length > 0 && <ul className="pay-cp-run-items" aria-label={t('pay.runs.items')}>
          {run.items.map((item) =>
            runLine(run, {
              billId: item.vendorBillId,
              vendorName: item.vendorName,
              reference: item.vendorReference ?? null,
              amountMinor: item.amountMinor,
              currency: item.currency,
              paid: true,
              marks: [
                item.creditorIbanMasked,
                ...(item.newIban === true ? [t('pay.runs.newIban')] : []),
                ...(item.partial === true ? [t('pay.runs.partial')] : []),
                ...((item.skontoMinor ?? 0) > 0 ? [t('pay.runs.skonto', { amount: formatMoney(item.skontoMinor ?? 0, item.currency) })] : []),
                ...(item.executionDate !== undefined && item.executionDate !== run.executionDate ? [formatDate(item.executionDate)] : []),
              ],
            }),
          )}
          {/* US-A18.24: settled by this run without a transfer. A run taken back settled nothing. */}
          {covered.map((bill) =>
            runLine(run, {
              billId: bill.vendorBillId,
              vendorName: bill.vendorName,
              reference: bill.vendorReference,
              amountMinor: 0,
              currency: bill.currency ?? currency ?? selectedCurrency,
              paid: false,
              marks: [],
            }),
          )}
        </ul>}
        {creditLines(run, false)}
        {currency === null && <span className="pay-cp-hint">{t('pay.runs.empty')}</span>}
        {/* C3: who created this run and when, from its own header. Only when the read model carries a timestamp, so nothing
            is fabricated for a legacy row. */}
        {run.createdAt != null && <Provenance origin="human" actor={run.createdBy} timestamp={run.createdAt} />}
        {removeError !== null && removeTarget === null && <ErrorBanner error={removeError} message={payErrorMessage(t, removeError)} />}
        {runError !== null && <ErrorBanner error={runError} message={payErrorMessage(t, runError)} />}
        {fileRefused?.batchId === run.id && !results.some((r) => r.batch.id === run.id) && (
          <ErrorBanner error={fileRefused.error} message={payErrorMessage(t, fileRefused.error)} />
        )}
        {adviceSteps ? runSteps(run) : runActs(run)}
      </div>
    );
  };

  return (
    <section className="pay-cp" aria-labelledby="pay-cp-title">
      <SurfaceHeader
        title={t('pay.title')}
        titleId="pay-cp-title"
        {...(view === 'run' && !loading ? list.count : {})}
        help={<SurfaceHelp surface="CreditorPayments" />}
        actions={
          view === 'run' ? (
            <>
              {withoutBill && holdsPost && (
                <button type="button" className="btn btn--secondary" onClick={() => setNoBillOpen(true)}>
                  {t('pay.noBill.title')}
                </button>
              )}
              <TableGear />
            </>
          ) : undefined
        }
      />
      {noBillOpen && workspaceId !== null && (
        <WithoutBillForm
          workspaceId={workspaceId}
          onClose={() => setNoBillOpen(false)}
          onSaved={() => {
            setNoBillOpen(false);
            void load(true);
          }}
        />
      )}

      {/* A40: the second tab plans WHEN to pay; the first stays today's payment run, unchanged. */}
      <Tabs
        tabs={[
          { id: 'run', label: t('pay.tabs.run') },
          { id: 'plan', label: t('pay.tabs.plan') },
        ]}
        activeId={view}
        onChange={(id) => setAddress(id === 'plan' ? { view: 'plan' } : { view: null, days: null, account: null })}
        label={t('pay.tabs.label')}
      >
        {view === 'plan' ? (
          <PaymentPlanning />
        ) : (
          <>
          {error !== null && <ErrorBanner error={error} onRetry={() => void load()} />}

          {loading ? (
            <div className="pay-cp-body">
              <div className="pay-cp-bar-skeleton">
                <Skeleton rows={1} height={40} />
              </div>
              <Skeleton rows={4} />
            </div>
          ) : toPay.length === 0 && error === null && results.length === 0 ? (
            <div className="pay-cp-body">
              {leftOut}
              <EmptyState
                title={t('pay.empty.title')}
                hint={t(items.length === 0 ? 'pay.empty.hint' : 'pay.empty.inRun')}
                action={{ label: t('pay.empty.toBills'), to: '/bills' }}
              />
            </div>
          ) : (
            <div className="pay-cp-body">
              {results.map(runPanel)}
              {toPay.length === 0 ? leftOut : null}
              {toPay.length > 0 && (
                <>
                  {/* The suggestion line: it names the due bills and offers ONE explicit act to tick
                      them. Shown only while nothing is ticked; once the person is choosing, it goes. */}
                  {tickedShown.size === 0 && suggestion.length > 0 && (
                    <p className="pay-cp-suggest">
                      <span>
                        {t(suggestion.length === 1 ? 'pay.suggest.one' : 'pay.suggest.other', {
                          n: suggestion.length,
                          date: formatDate(executionDate),
                          total: due.currencies
                            .filter((c) => c.ready.count > 0)
                            .map((c) => formatMoney(c.ready.totalMinor, c.currency))
                            .join(', '),
                        })}
                      </span>
                      <button type="button" className="btn btn--ghost btn--sm" onClick={takeSuggestion}>
                        {t('pay.suggest.take')}
                      </button>
                    </p>
                  )}
                  {leftOut}
                  <FilterBar
                    searchValue={paySearch}
                    onSearchChange={setPaySearch}
                    searchLabel={t('pay.filter.search')}
                    searchPlaceholder={t('pay.filter.search')}
                    facets={payFacets}
                  >
                    <RunSelection
                      workspaceId={workspaceId}
                      state={runSelection}
                      rule={ruleOfFilter(payFilter, paySearch)}
                      // A rule is made of the page's filters only: while a column filter narrows too, none can be saved.
                      savable={!(list.view.enabled && list.view.activeCount > 0)}
                      onSaved={() => {
                        setPaySearch('');
                        setPayFilter({ due: null, vendorId: null, currency: null });
                      }}
                    />
                  </FilterBar>
                  {runSelection.failure !== null && (
                    <ErrorBanner error={runSelection.failure} message={refusalText(t, runSelection.failure)} />
                  )}
                  <DataTable
                    list={list}
                    pick={pick}
                    caption={t('pay.title')}
                    isRowCurrent={(item) => item.billId === focusId}
                    rowClassName={(item) => (isBlocked(item) ? 'pay-cp-row--blocked' : undefined)}
                    // Said under the heads: the page's own filters and the column filters can both leave nothing.
                    noMatch={noMatch}
                    emptyState={noMatch}
                  />
                  {/* f2: the per-row "Add creditor IBAN" buttons are disabled without the master-data
                      capability; the reason is stated once here as a visible note they reference by
                      aria-describedby, rather than a silent title repeated on every row. */}
                  {!canSetProfile && (
                    <p id="pay-profile-denied" className="pay-cp-denied-note" role="note">
                      {t('pay.needsMasterData')}
                    </p>
                  )}

                  {/*
                    kr-pay-mixed-total: one line per currency when the selection holds more than one,
                    each with its own account and its own total; one currency keeps the one bar.
                  */}
                  {split && (
                    <div className="pay-cp-groups">
                      {groups.map((group) => (
                        <div key={group.currency} className="pay-cp-batchbar pay-cp-group" data-currency={group.currency}>
                          {accountSelect(group.currency, t('pay.debtorAccountFor', { currency: group.currency }))}
                          <div className="pay-cp-bar-end">
                            {totals(t('pay.selectedTotalFor', { currency: group.currency, n: group.ids.length }), group.currency, group.totalMinor)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="pay-cp-batchbar">
                    {!split && accountSelect(selectedCurrency, t('pay.debtorAccount'))}
                    <Field label={t('pay.executionDate')} className="pay-cp-field pay-cp-field--date">
                      <DateField draft value={executionDate || null} min={today} onChange={(iso) => setExecutionDate(iso ?? '')} />
                    </Field>
                    <div className="pay-cp-bar-end">
                      {!split && totals(t('pay.selectedTotal'), selectedCurrency, selectedTotalMinor(items, tickedShown, selectedCurrency, partOf))}
                      <button
                        type="button"
                        // One strong act: while a file waits to be fetched above, making the next one steps back.
                        className={results.some((r) => r.download !== null) ? 'btn btn--secondary' : 'btn btn--primary'}
                        disabled={!canGenerate || generating || reading || tickedShown.size === 0 || missingAccount || partsInvalid}
                        title={partsInvalid ? t('pay.partInvalid') : undefined}
                        aria-describedby={canGenerate ? undefined : 'pay-generate-denied'}
                        onClick={() => void handleGenerate()}
                      >
                        {files === 0
                          ? t(generating ? 'pay.settled.working' : 'pay.settled.act')
                          : generating
                            ? t('pay.generating')
                            : files > 1
                              ? t('pay.generateMany', { n: files })
                              : t('pay.generate')}
                      </button>
                    </div>
                  </div>
                  {/* f2: a disabled button's title is neither shown on hover nor announced to AT, so the
                      denied reason is a VISIBLE note the button points at via aria-describedby. */}
                  {!canGenerate && (
                    <p id="pay-generate-denied" className="pay-cp-denied-note" role="note">
                      {t('pay.needsCapability')}
                    </p>
                  )}
                  {genErrorBanner}
                  {skontoReasonOffer}
                  {conversionOffer}
                </>
              )}
            </div>
          )}

          {/* kr-pay-batches: every run, newest first; a row opens in place (layout A). */}
          {!loading && error === null && (runs !== null || runsFailed) && (
            <section className="pay-cp-runs" aria-labelledby="pay-cp-runs-title">
              <h2 id="pay-cp-runs-title" className="pay-cp-runs-title">
                {t('pay.runs.title')}
                {runs !== null && <span className="pay-cp-runs-count">{runs.length}</span>}
              </h2>
              {/* US-A18.16: the bank's pain.002 answer to an uploaded file, read in here. */}
              {workspaceId !== null && (
                <StatusReport
                  workspaceId={workspaceId}
                  runs={runs ?? []}
                  canPay={canGenerate}
                  onImported={() => {
                    void loadRuns();
                    // Quiet: a skeleton would take this section down, and what the bank said with it.
                    void load(true);
                  }}
                />
              )}
              {runsFailed ? (
                <p className="pay-cp-hint" role="status">
                  {t('pay.runs.failed')}{' '}
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => void loadRuns()}>
                    {t('pay.runs.retry')}
                  </button>
                </p>
              ) : runs !== null && runs.length === 0 ? (
                <p className="pay-cp-hint">{t('pay.runs.none')}</p>
              ) : (
                <DataTable
                  list={runList}
                  caption={t('pay.runs.title')}
                  rowClassName={(run) => (run.status === 'discarded' ? 'pay-cp-row--blocked' : undefined)}
                  expand={{
                    render: runDetail,
                    label: (run) => t('pay.runs.open', { date: formatDate(run.executionDate) }),
                    openKey: openRun,
                    onOpenChange: (key) => {
                      setOpenRun(key);
                      setRunError(null);
                    },
                  }}
                />
              )}
            </section>
          )}
          </>
        )}
      </Tabs>

      {/*
        The mark-paid question moves money into the ledger (mark_batch_paid reaches postEntry via
        A14), so it is an alertdialog: a stray scrim click must not answer it, and the write still
        waits on the explicit checkbox, never the button alone. No ConsequenceLine here: mark_batch_paid
        carries no dial capability in the generated manifest, so the shared sentence would be empty.
      */}
      <Modal
        open={markTarget !== null}
        onClose={() => setMarkTarget(null)}
        role={ALERT_DIALOG}
        title={t('pay.markPaid.confirmTitle')}
        closeLabel={t('pay.markPaid.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setMarkTarget(null)}>
              {t('pay.cancel')}
            </button>
            {/* The tinted commit (K-08, D137): this is the money write, it books the payment. */}
            <button
              type="button"
              className="btn btn--accent"
              data-money-commit="mark_batch_paid"
              disabled={!confirmChecked || marking}
              onClick={() => void confirmMarkPaid()}
            >
              {marking ? t('pay.markPaid.confirming') : t('pay.markPaid.confirm')}
            </button>
          </>
        }
      >
        <div className="form-stack">
          <Field label={t('pay.valueDate')}>
            <DateField draft value={valueDate || null} onChange={(iso) => setValueDate(iso ?? '')} />
          </Field>
          <label className="pay-cp-checkline">
            <input
              type="checkbox"
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
            />
            <span>{t('pay.markPaid.confirmLabel')}</span>
          </label>
          {markError !== null && <ErrorBanner error={markError} message={payErrorMessage(t, markError)} />}
        </div>
      </Modal>

      {/*
        kr-pay-batches: discarding a run is asked first. A generated run's file may already be at the
        bank, so the question names it and the act waits on the person's own tick; a draft has no file.
      */}
      <Modal
        open={discardTarget !== null}
        onClose={() => setDiscardTarget(null)}
        role={ALERT_DIALOG}
        title={t('pay.discard.title')}
        closeLabel={t('pay.markPaid.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setDiscardTarget(null)}>
              {t('pay.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={discarding || (discardTarget?.status === 'generated' && !discardChecked)}
              onClick={() => void confirmDiscard()}
            >
              {discarding ? t('pay.discard.working') : t('pay.discard.confirm')}
            </button>
          </>
        }
      >
        <div className="form-stack">
          <p className="pay-cp-discard-body">
            {discardTarget?.status === 'generated' ? t('pay.discard.generatedBody') : t('pay.discard.draftBody')}
          </p>
          {discardTarget?.status === 'generated' && (
            <label className="pay-cp-checkline">
              <input type="checkbox" checked={discardChecked} onChange={(e) => setDiscardChecked(e.target.checked)} />
              <span>{t('pay.discard.notUploaded')}</span>
            </label>
          )}
          {discardError !== null && <ErrorBanner error={discardError} message={payErrorMessage(t, discardError)} />}
        </div>
      </Modal>

      {/*
        US-A18.12: taking a bill out of a GENERATED run voids its file (the new run's file replaces it),
        so the act is asked first, as an alertdialog: the old file may already be at the bank.
      */}
      <Modal
        open={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        role={ALERT_DIALOG}
        title={t('pay.remove.title', { vendor: removeTarget?.name ?? '' })}
        closeLabel={t('pay.markPaid.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setRemoveTarget(null)}>
              {t('pay.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={removing}
              onClick={() => {
                if (removeTarget !== null) void removeItem(removeTarget.run, removeTarget.vendorBillId);
              }}
            >
              {t('pay.remove.confirm')}
            </button>
          </>
        }
      >
        <div className="form-stack">
          <p className="pay-cp-discard-body">{t('pay.remove.generatedBody')}</p>
          {removeError !== null && <ErrorBanner error={removeError} message={payErrorMessage(t, removeError)} />}
        </div>
      </Modal>

      {/*
        US-A18.11: a changed or unconfirmed supplier IBAN pays only once a person confirms it. The dialog
        shows the IBAN runs pay now beside the waiting one; Bestätigen makes the waiting one live,
        Verwerfen keeps the old one.
      */}
      <Modal
        open={ibanFor !== null}
        onClose={() => setIbanFor(null)}
        title={t('pay.iban.title', { vendor: ibanFor?.vendorName ?? '' })}
        closeLabel={t('pay.profile.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" disabled={ibanBusy || ibanProfile === null} onClick={() => void decideIban(false)}>
              {t('pay.iban.reject')}
            </button>
            <button type="button" className="btn btn--primary" disabled={ibanBusy || ibanProfile === null} onClick={() => void decideIban(true)}>
              {t('pay.iban.confirm')}
            </button>
          </>
        }
      >
        <div className="form-stack">
          {ibanProfile === null && ibanError === null && <Skeleton rows={2} />}
          {ibanProfile !== null && (
            <dl className="pay-cp-iban">
              {ibanProfile.pendingIban !== null && (
                <>
                  <dt>{t('pay.iban.current')}</dt>
                  <dd className="t-num">{ibanProfile.iban}</dd>
                </>
              )}
              <dt>{t('pay.iban.waiting')}</dt>
              <dd className="t-num">{ibanProfile.pendingIban ?? ibanProfile.iban}</dd>
            </dl>
          )}
          {ibanError !== null && <ErrorBanner error={ibanError} message={payErrorMessage(t, ibanError)} />}
        </div>
      </Modal>

      {/* F8: capturing a vendor's IBAN so a fresh-workspace row is not a dead end. A plain dialog. */}
      <Modal
        open={profileFor !== null}
        onClose={() => setProfileFor(null)}
        title={t('pay.profile.title', { vendor: profileFor?.vendorName ?? '' })}
        closeLabel={t('pay.profile.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setProfileFor(null)}>
              {t('pay.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={savingProfile || profileIban.trim() === ''}
              onClick={() => void saveProfile()}
            >
              {savingProfile ? t('pay.profile.saving') : t('pay.profile.save')}
            </button>
          </>
        }
      >
        <div className="form-stack">
        <Field label={t('pay.profile.ibanLabel')}>
          <input
            type="text"
            className="field"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            value={profileIban}
            placeholder="CH.. / QR-IBAN"
            onChange={(e) => setProfileIban(e.target.value)}
          />
        </Field>
        {profileError !== null && <ErrorBanner error={profileError} />}
        </div>
      </Modal>

      {undo.toast}

      {view === 'run' && toPay.length > 0 && (
        <p className="pay-cp-toBills">
          <Link className="link-inline" to="/bills">{t('pay.toBillsLink')}</Link>
        </p>
      )}
    </section>
  );
}
