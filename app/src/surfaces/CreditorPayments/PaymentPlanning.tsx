/**
 * A40, Zahlungsplanung: the second tab of `/creditor-payments`.
 *
 * Top to bottom: the question (floor, horizon), the liquidity chart with its table twin, the proposal
 * (Skonto possible, default interest, lowest balance, proof status) and its per-bill table with the
 * reason in words, the draft step into A18 runs (each run can then produce its pain.001 through A18's
 * own verb), and the two inputs the forecast cannot read off the books: Skonto conditions and
 * planned flows.
 *
 * NOTHING HERE COMPUTES MONEY. Every figure is rendered verbatim from `liquidity_forecast` and
 * `liquidity_plan_*`; the only arithmetic is the chart's geometry. The five states: loading (a
 * skeleton the shape of the chart and table), empty (no bank account: a way to add one; no open bill:
 * the forecast still renders and the proposal says there is nothing to schedule), error (banner with
 * the refusal in words, retry), success (the updated state is the confirmation), permission-denied
 * (the padlock; propose and draft disabled without `pay`, the editors without their rights, each with
 * a visible reason).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useAddressState } from '../../lib/addressState';
import { billHref, documentHref, paymentHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { SizedBox, SizedBoxes } from '../../components/SizedBoxes';
import { Status, type StatusKind } from '../../components/Status';
import { Tooltip } from '../../components/Tooltip';
import { BankGlyph, CalendarGlyph, KIND_GLYPHS, type GlyphProps } from '../../components/icons';
import { EmptyState, ErrorBanner, PermissionDenied, Skeleton } from '../../components/states';
import { refusalText } from '../../components/states/refusalText';
import { useCan, CAP } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { OffButton } from '../OpenItems/OffButton';
import { LiquidityChart } from './LiquidityChart';
import { payErrorMessage, runFileState } from './runFile';
import { asArray, debtorEligible, defaultDebitAccountId, xmlDownloadHref, type DebtorAccountOption } from './model';
import {
  unknownReceiptsOf,
  type UnknownReceiptsView,
  ACCOUNT_UNKNOWN_KINDS,
  PLAN_HORIZONS,
  PLANNED_FLOW_DIRECTIONS,
  PLANNED_FLOW_RECURRENCES,
  bpToPercent,
  excludedReasonKeys,
  minorToInput,
  notDraftedKey,
  parseAmountToMinor,
  percentToBp,
  type ConservativeLine,
  type DraftResult,
  type ForecastView,
  type PlanLine,
  type PlanLineReason,
  type PlanView,
  type PlannedFlowView,
  type SkontoTermView,
} from './planning-model';

/** The choice of every account at once, in the picker and in the address (`forecastHref`). */
/** The chart has the whole line until its corner is pulled; under 400 px its days cannot be read. */
const CHART_BOX = [{ id: 'liquidity', own: 'row' as const }];
const ALL_ACCOUNTS = 'all';

function newKey(): string {
  return crypto.randomUUID();
}

function reasonKind(reason: PlanLineReason): StatusKind {
  switch (reason) {
    case 'skonto_captured':
      return 'success';
    case 'late_floor':
    case 'deferred_floor':
      return 'warn';
    case 'skonto_forgone_floor':
    case 'skonto_forgone_search_limit':
      return 'pending';
    default:
      return 'neutral';
  }
}

/** The bills the draft left out, each with its reason: beside the runs, and alone when no bill could be drafted. */
function NotDrafted({ items, lines, currency }: { items: DraftResult['notDrafted']; lines: PlanLine[]; currency: string }) {
  const t = useT();
  if (items.length === 0) return null;
  return (
    <>
      <p className="pay-plan-note">{t('pay.plan.notDraftedTitle')}</p>
      <ul className="pay-plan-list">
        {items.map((n) => {
          const line = lines.find((l) => l.vendorBillId === n.vendorBillId);
          return (
            <li key={n.vendorBillId}>
              <span>{line?.vendorName ?? n.vendorBillId}</span>
              <span className="pay-cp-hint">
                {t(notDraftedKey(n), {
                  amount: formatMoney(line?.skontoMinor ?? 0, currency),
                  date: line?.detail.skontoUntil ? formatDate(line.detail.skontoUntil) : '',
                })}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** The refusal in the tab's own words where it has them, else the shared sentence. */
function useRefusal() {
  const t = useT();
  return useCallback((e: Err) => refusalText(t, e, { own: 'pay.plan.error' }), [t]);
}

/**
 * An answer belongs to the question it was asked for (the company alone, or with the account and the days): with
 * another question on screen it is not shown, and one that arrives late is dropped.
 */
function useAnswer<T>(question: string, now: RefObject<string>, none: T): [T, (value: T) => void] {
  const [held, setHeld] = useState({ question, value: none });
  // Asked again later it begins empty: what was left on its way is not still on its way.
  if (held.question !== question) setHeld({ question, value: none });
  const set = useCallback(
    (value: T) => {
      if (now.current === question) setHeld({ question, value });
    },
    [question, now],
  );
  return [held.question === question ? held.value : none, set];
}

const NO_TERMS: SkontoTermView[] = [];
const NO_FLOWS: PlannedFlowView[] = [];

export function PaymentPlanning() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const refusal = useRefusal();

  const canPay = useCan(CAP.pay);
  const canSkonto = useCan(CAP.manageMasterData);
  const canFlows = useCan(CAP.manageSettings);

  // How far it looks ahead stands in the address: «Tiefpunkt 30 Tage» opens on its 30 days, and «Zurück» finds them.
  const [address, setAddress] = useAddressState();
  const asked = Number(address.get('days'));
  const horizon = PLAN_HORIZONS.find((h) => h === asked) ?? 90;
  // Which account it looks at stands there too: «Tiefpunkt» counts all the money, so it opens on all accounts.
  const [start, , { status: startStatus }] = usePref<string>('payments.planning_start_account');
  const wanted = address.get('account') ?? (start === 'all_accounts' ? ALL_ACCOUNTS : '');
  const waits = address.get('account') === null && startStatus === 'loading';
  const company = workspaceId ?? '';
  const companyNow = useRef(company);
  companyNow.current = company;
  const [accounts, setAccounts] = useAnswer<DebtorAccountOption[] | null>(company, companyNow, null);
  const [accountsError, setAccountsError] = useAnswer<Err | null>(company, companyNow, null);
  const eligible = useMemo(() => (accounts ?? []).filter(debtorEligible), [accounts]);
  // The ONE account the plan is solved on and the runs debit (critic M4): the floor is that account's
  // floor, never a pooled balance. On all accounts there is a forecast and no plan: a payment run debits one account.
  // Read off the address each time and held nowhere else, so what is asked is always what the picker shows.
  const account =
    wanted === ALL_ACCOUNTS || eligible.some((a) => a.id === wanted) ? wanted : defaultDebitAccountId(eligible, 'CHF') || (eligible[0]?.id ?? '');
  const all = account === ALL_ACCOUNTS;
  const accountCurrency = eligible.find((a) => a.id === account)?.currency;
  // Money typed for one currency is not said of another.
  const [floor, setFloor] = useState({ text: '', currency: accountCurrency });
  const floorText = all || floor.currency === undefined || floor.currency === accountCurrency ? floor.text : '';
  const setFloorText = (text: string) => setFloor({ text, currency: accountCurrency });
  // All accounts need no list; one account that could not be looked up is not asked about under another's name.
  const ready = !waits && (accounts !== null || (accountsError !== null && all));
  const question = ready ? JSON.stringify([workspaceId, account, horizon]) : '';
  const now = useRef(question);
  now.current = question;

  const [forecast, setForecast] = useAnswer<ForecastView | null>(question, now, null);
  const [loading, setLoading] = useAnswer(question, now, true);
  const [error, setError] = useAnswer<Err | null>(question, now, null);
  const [denied, setDenied] = useAnswer(question, now, false);
  const [plan, setPlan] = useAnswer<PlanView | null>(question, now, null);
  const [proposing, setProposing] = useAnswer(question, now, false);
  const [proposeError, setProposeError] = useAnswer<Err | null>(question, now, null);
  const [drafting, setDrafting] = useAnswer(question, now, false);
  const [draftError, setDraftError] = useAnswer<Err | null>(question, now, null);
  const [terms, setTerms] = useAnswer(company, companyNow, NO_TERMS);
  const [flows, setFlows] = useAnswer(company, companyNow, NO_FLOWS);
  const loadSeq = useRef(0);
  const [downloads, setDownloads] = useState<Record<string, { filename: string; base64: string }>>({});
  const [generatingId, setGeneratingId] = useState<string | null>(null);
  const [generateError, setGenerateError] = useState<Err | null>(null);

  const [skontoFor, setSkontoFor] = useState<PlanLine | null>(null);
  const [skontoScope, setSkontoScope] = useState<'vendor' | 'bill'>('vendor');
  const [skontoRate, setSkontoRate] = useState('');
  const [skontoDays, setSkontoDays] = useState('10');
  const [skontoUntil, setSkontoUntil] = useState('');
  // The second, lower step (D342): its rate empty means none.
  const [second, setSecond] = useState({ rate: '', days: '', until: '' });
  const secondBp = percentToBp(second.rate);
  const [savingSkonto, setSavingSkonto] = useState(false);
  const [skontoError, setSkontoError] = useState<Err | null>(null);

  const [flowOpen, setFlowOpen] = useState(false);
  const [flowLabel, setFlowLabel] = useState('');
  const [flowDirection, setFlowDirection] = useState<string>('out');
  const [flowAmount, setFlowAmount] = useState('');
  const [flowFirst, setFlowFirst] = useState('');
  const [flowRecurrence, setFlowRecurrence] = useState<string>('monthly');
  // The account a planned flow moves (critic R2-M2): '' names none, so a forecast on one account
  // counts it there and says so. Opens on the debit account, visibly, and can be changed.
  const [flowAccount, setFlowAccount] = useState('');
  const [savingFlow, setSavingFlow] = useState(false);
  const [flowError, setFlowError] = useState<Err | null>(null);

  const floorMinor = parseAmountToMinor(floorText);
  // A fresh key per press, never one keyed on the question: the answer depends on the BOOKS as well
  // (a Skonto term, a new bill), so a key reused across a change would replay the old proposal, and the
  // "Neu berechnen" after a stale refusal would loop. The engine is idempotent on rows by the inputs
  // hash, so a double press still lands on one proposal.

  const readAccounts = useCallback(async () => {
    if (workspaceId === null) return;
    setAccountsError(null);
    const acc = await client.call('list_bank_accounts', { workspaceId });
    if (isErr(acc.body)) setAccountsError(acc.body);
    else setAccounts(asArray<DebtorAccountOption>(acc.body.bankAccounts));
  }, [client, workspaceId, setAccounts, setAccountsError]);
  useEffect(() => void readAccounts(), [readAccounts]);

  const load = useCallback(
    async (planId?: string) => {
      if (workspaceId === null || question === '' || now.current !== question) return;
      const seq = ++loadSeq.current;
      setLoading(true);
      setError(null);
      setDenied(false);
      const [fc, sk, fl] = await Promise.all([
        client.call('liquidity_forecast', {
          workspaceId,
          horizonDays: horizon,
          // The same question as the figure «Tiefpunkt» asks, so both are one number.
          ...(all ? { scope: 'money_at_hand' } : {}),
          ...(!all && account !== '' ? { bankAccountIds: [account], ...(accountCurrency ? { currency: accountCurrency } : {}) } : {}),
          ...(!all && planId !== undefined ? { planId } : {}),
        }),
        client.call('liquidity_skonto_list', { workspaceId }),
        client.call('liquidity_flow_list', { workspaceId }),
      ]);
      if (seq !== loadSeq.current) return;
      if (isErr(fc.body)) {
        if (fc.body.error === 'permission_denied' || fc.status === 403) setDenied(true);
        else if (fc.body.error !== 'needs_bank_account') setError(fc.body);
        setForecast(null);
      } else {
        setForecast(fc.body as unknown as ForecastView);
      }
      if (!isErr(sk.body)) setTerms(asArray<SkontoTermView>(sk.body.terms));
      if (!isErr(fl.body)) setFlows(asArray<PlannedFlowView>(fl.body.flows));
      setLoading(false);
    },
    [client, workspaceId, horizon, question, account, all, accountCurrency, setLoading, setError, setDenied, setForecast, setTerms, setFlows],
  );

  /** The question begins anew: the previous proposal no longer answers it. */
  const begin = useCallback(() => {
    setPlan(null);
    setProposeError(null);
    setDraftError(null);
    void load();
  }, [load, setPlan, setProposeError, setDraftError]);
  useEffect(begin, [begin]);
  // A write (a Skonto term, a planned flow) moves the forecast of whatever is on screen when its answer arrives.
  const beginNow = useRef(begin);
  beginNow.current = begin;

  const currency = forecast?.currency ?? accountCurrency ?? 'CHF';

  const propose = useCallback(async (opts: { floorMinor?: number; acceptLatePayments?: boolean } = {}) => {
    const floor = opts.floorMinor ?? floorMinor;
    if (workspaceId === null || floor === null || all) return;
    setProposing(true);
    setProposeError(null);
    setDraftError(null);
    const res = await client.call('liquidity_plan_propose', {
      workspaceId,
      floorMinor: floor,
      horizonDays: horizon,
      ...(account !== '' ? { bankAccountIds: [account], currency } : {}),
      ...(opts.acceptLatePayments === true ? { acceptLatePayments: true } : {}),
      idempotencyKey: newKey(),
    });
    setProposing(false);
    if (isErr(res.body)) {
      setProposeError(res.body);
      return;
    }
    const next = res.body.plan as unknown as PlanView;
    setPlan(next);
    void load(next.id);
  }, [client, workspaceId, floorMinor, horizon, currency, account, all, load, setPlan, setProposing, setProposeError, setDraftError]);

  const draft = useCallback(async () => {
    if (workspaceId === null || plan === null || all || account === '') return;
    setDrafting(true);
    setDraftError(null);
    const res = await client.call('liquidity_plan_draft_batches', {
      workspaceId,
      planId: plan.id,
      bankAccountId: account,
      idempotencyKey: newKey(),
    });
    setDrafting(false);
    if (isErr(res.body)) {
      setDraftError(res.body);
      return;
    }
    setPlan(res.body.plan as unknown as PlanView);
  }, [client, workspaceId, plan, account, all, setPlan, setDrafting, setDraftError]);

  const generate = useCallback(
    async (batchId: string) => {
      if (workspaceId === null) return;
      setGeneratingId(batchId);
      setGenerateError(null);
      const res = await client.call('generate_pain001', { workspaceId, batchId, idempotencyKey: newKey() });
      setGeneratingId(null);
      if (isErr(res.body)) {
        setGenerateError(res.body);
        return;
      }
      setDownloads((prev) => ({
        ...prev,
        [batchId]: { filename: res.body.filename as string, base64: res.body.xmlBase64 as string },
      }));
    },
    [client, workspaceId],
  );

  /** The file leaves only for a run that still stands: a discarded or paid run asks for its file anew and is refused in words. */
  const download = useCallback(
    async (batchId: string) => {
      const file = downloads[batchId];
      if (workspaceId === null || file === undefined) return;
      setGenerateError(null);
      const state = await runFileState(client, workspaceId, batchId);
      if (state.kind === 'refused') setGenerateError(state.error);
      else if (state.kind === 'gone') void generate(batchId);
      else {
        const anchor = document.createElement('a');
        anchor.href = xmlDownloadHref(file.base64);
        anchor.download = file.filename;
        anchor.click();
      }
    },
    [client, workspaceId, downloads, generate],
  );

  const openSkonto = useCallback((line: PlanLine) => {
    setSkontoFor(line);
    setSkontoScope('vendor');
    setSkontoRate('');
    setSkontoDays('10');
    setSkontoUntil(line.detail.dueDate ?? '');
    setSecond({ rate: '', days: '', until: '' });
    setSkontoError(null);
  }, []);

  const saveSkonto = useCallback(async () => {
    if (workspaceId === null || skontoFor === null) return;
    const rateBp = percentToBp(skontoRate);
    if (rateBp === null) return;
    setSavingSkonto(true);
    setSkontoError(null);
    const input =
      skontoScope === 'vendor'
        ? { vendorId: skontoFor.vendorId ?? '', rateBp, days: Number(skontoDays), ...(secondBp === null ? {} : { secondRateBp: secondBp, secondDays: Number(second.days) }) }
        : { vendorBillId: skontoFor.vendorBillId, rateBp, untilDate: skontoUntil, ...(secondBp === null ? {} : { secondRateBp: secondBp, secondUntilDate: second.until }) };
    const res = await client.call('liquidity_skonto_set', { workspaceId, ...input, idempotencyKey: newKey() });
    setSavingSkonto(false);
    if (isErr(res.body)) {
      setSkontoError(res.body);
      return;
    }
    setSkontoFor(null);
    // The terms changed the question: the proposal must be recomputed on them.
    beginNow.current();
  }, [client, workspaceId, skontoFor, skontoScope, skontoRate, skontoDays, skontoUntil, second, secondBp]);

  const saveFlow = useCallback(async () => {
    if (workspaceId === null) return;
    const amountMinor = parseAmountToMinor(flowAmount);
    if (amountMinor === null || amountMinor <= 0 || flowLabel.trim() === '' || flowFirst === '') return;
    setSavingFlow(true);
    setFlowError(null);
    const res = await client.call('liquidity_flow_set', {
      workspaceId,
      label: flowLabel.trim(),
      direction: flowDirection,
      amountMinor,
      currency,
      firstDate: flowFirst,
      recurrence: flowRecurrence,
      ...(flowAccount !== '' ? { bankAccountId: flowAccount } : {}),
      idempotencyKey: newKey(),
    });
    setSavingFlow(false);
    if (isErr(res.body)) {
      setFlowError(res.body);
      return;
    }
    setFlowOpen(false);
    beginNow.current();
  }, [client, workspaceId, flowLabel, flowDirection, flowAmount, flowFirst, flowRecurrence, flowAccount, currency]);

  const retireFlow = useCallback(
    async (f: PlannedFlowView) => {
      if (workspaceId === null) return;
      const res = await client.call('liquidity_flow_set', {
        workspaceId,
        flowId: f.id,
        label: f.label,
        direction: f.direction,
        amountMinor: f.amountMinor,
        currency: f.currency,
        firstDate: f.firstDate,
        recurrence: f.recurrence,
        ...(f.endDate !== null ? { endDate: f.endDate } : {}),
        ...(typeof f.bankAccountId === 'string' ? { bankAccountId: f.bankAccountId } : {}),
        active: false,
        idempotencyKey: newKey(),
      });
      if (isErr(res.body)) {
        setFlowError(res.body);
        return;
      }
      beginNow.current();
    },
    [client, workspaceId],
  );

  const columns: DataTableColumn<PlanLine>[] = useMemo(
    () => [
      { key: 'vendor', name: true, header: t('pay.plan.column.vendor'), render: (l) => l.vendorName ?? l.vendorReference ?? '' },
      {
        key: 'due',
        header: t('pay.plan.column.due'),
        render: (l) => (l.detail.dueDate ? formatDate(l.detail.dueDate) : ''),
      },
      {
        key: 'skonto',
        header: t('pay.plan.column.skonto'),
        render: (l) =>
          l.detail.skontoRateBp && l.detail.skontoRateBp > 0 && l.detail.skontoUntil ? (
            t('pay.plan.skontoUntil', { rate: bpToPercent(l.detail.skontoRateBp), date: formatDate(l.detail.skontoUntil) })
          ) : (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={!canSkonto}
              aria-describedby={canSkonto ? undefined : 'pay-plan-skonto-denied'}
              onClick={() => openSkonto(l)}
            >
              {t('pay.plan.addSkonto')}
            </button>
          ),
      },
      {
        key: 'date',
        header: t('pay.plan.column.payDate'),
        render: (l) => (l.payDate !== null ? formatDate(l.payDate) : t('pay.plan.notInHorizon')),
      },
      {
        key: 'amount',
        header: t('pay.plan.column.amount'),
        numeric: true,
        render: (l) => formatMoney(l.action === 'pay' ? l.cashMinor : l.openMinor, currency),
      },
      {
        key: 'reason',
        header: t('pay.plan.column.reason'),
        render: (l) => (
          <Status
            kind={reasonKind(l.reason)}
            label={t(l.reason === 'late_floor' && l.daysLate === 1 ? 'pay.plan.reason.late_floor_one' : `pay.plan.reason.${l.reason}`, {
              skonto: formatMoney(l.skontoMinor, currency),
              interest: formatMoney(l.interestMinor, currency),
              days: l.daysLate,
            })}
          />
        ),
      },
    ],
    [t, currency, canSkonto, openSkonto],
  );

  if (workspaceId === null) return null;
  if (denied) return <PermissionDenied body={t('pay.plan.denied')} />;

  if (accountsError !== null && !all) {
    return <ErrorBanner error={accountsError} context="read" onRetry={() => void readAccounts()} />;
  }
  if (!ready) {
    return (
      <div className="pay-plan" aria-busy="true">
        <Skeleton rows={1} height={200} />
        <Skeleton rows={4} />
      </div>
    );
  }

  const noBank = !loading && forecast === null && error === null && (
    <EmptyState
      title={t('pay.plan.empty.noBank')}
      hint={t('pay.plan.empty.noBankHint')}
      action={{ label: t('pay.plan.empty.toBankAccounts'), to: '/bank-accounts' }}
    />
  );
  if (noBank !== false && eligible.length === 0) return noBank;

  const dayText = (n: number): string => (n === 1 ? t('pay.plan.dayCount.one') : t('pay.plan.dayCount.other', { n }));
  const atHand = forecast?.moneyAtHand;
  const accountName = all
    ? (atHand?.accounts ?? []).map((a) => (a.foreign ? t('dashboard.atHand.foreign', { name: a.names.join(', '), currency: a.currency }) : a.names.join(', '))).join(', ')
    : (eligible.find((a) => a.id === account)?.name ?? '');
  // Any open account in the plan's currency can receive or pay a planned flow (a QR-IBAN one too).
  const flowAccounts = (accounts ?? []).filter((a) => !a.archived && (a.currency === undefined || a.currency === currency));
  const unknown = forecast?.assumptions?.accountUnknown;
  const unknownKinds = ACCOUNT_UNKNOWN_KINDS.filter((k) => unknown?.kinds.includes(k) === true);
  const draft_: DraftResult | null = plan?.draft ?? null;
  const payLines = plan?.lines.filter((l) => l.action === 'pay').length ?? 0;

  return (
    <div className="pay-plan">
      {error !== null && <ErrorBanner error={error} context="read" onRetry={() => void load(plan?.id)} />}
      {accountsError !== null && <ErrorBanner error={accountsError} context="read" onRetry={() => void readAccounts()} />}

      <div className="pay-plan-question panel">
        <Field label={t('pay.plan.account')} className="pay-cp-field">
          <Select
            value={account}
            onChange={(v) => setAddress({ account: v })}
            options={[{ value: ALL_ACCOUNTS, label: t('pay.plan.allAccounts') }, ...eligible.map((a) => ({ value: a.id, label: a.name }))]}
            ariaLabel={t('pay.plan.account')}
          />
        </Field>
        <Field label={t('pay.plan.horizon')} className="pay-cp-field">
          <Select
            value={String(horizon)}
            onChange={(v) => setAddress({ days: v })}
            options={PLAN_HORIZONS.map((h) => ({ value: String(h), label: t('pay.plan.horizonDays', { days: h }) }))}
            ariaLabel={t('pay.plan.horizon')}
          />
        </Field>
        {!all && (
          <Field label={t('pay.plan.floor', { currency })} className="pay-cp-field">
            <input
              type="text"
              className="field"
              inputMode="decimal"
              value={floorText}
              onChange={(e) => setFloorText(e.target.value)}
            />
          </Field>
        )}
        {all || (canPay && floorMinor === null && !proposing) ? (
          <OffButton label={t('pay.plan.propose')} reason={t(all ? 'pay.plan.needsOneAccount' : 'pay.plan.needsFloor')} tall />
        ) : (
          <button
            type="button"
            className={plan === null ? 'btn btn--primary' : 'btn btn--secondary'}
            disabled={!canPay || proposing || floorMinor === null}
            aria-describedby={canPay ? undefined : 'pay-plan-pay-denied'}
            onClick={() => void propose()}
          >
            {proposing ? t('pay.plan.proposing') : t('pay.plan.propose')}
          </button>
        )}
      </div>
      {!canPay && (
        <p id="pay-plan-pay-denied" className="pay-cp-denied-note" role="note">
          {t('pay.needsCapability')}
        </p>
      )}
      {loading && forecast === null && (
        <div aria-busy="true">
          <Skeleton rows={1} height={200} />
          <Skeleton rows={4} />
        </div>
      )}
      {noBank}
      {proposeError !== null && proposeError.error === 'floor_breached_by_schedule' ? (
        // THE OWNER DECISION of 30.09.2026 (critic M8): the plan stops and the person chooses. The
        // suggested floor is the low of the ON-TIME schedule (critic R2-H1), so the lower action can
        // promise on-time payment and the re-proposal keeps it. When even an empty floor overdraws the
        // account the engine suggests none (`suggestedFloorMinor: null`), and the only way on is consent.
        <div className="pay-plan-breach panel" role="alert">
          {typeof proposeError.suggestedFloorMinor === 'number' ? (
            <>
              <p className="pay-plan-breach-text">
                {t('pay.plan.floorBreach.message', {
                  date: formatDate(String(proposeError.date ?? '')),
                  shortfall: formatMoney(Number(proposeError.shortfallMinor ?? 0), currency),
                  suggested: formatMoney(proposeError.suggestedFloorMinor, currency),
                })}
              </p>
              <p className="pay-plan-breach-note">
                {t('pay.plan.floorBreach.lowerPromise', { suggested: formatMoney(proposeError.suggestedFloorMinor, currency) })}
              </p>
            </>
          ) : (
            <p className="pay-plan-breach-text">
              {proposeError.scheduleAloneOverdraws !== null && typeof proposeError.scheduleAloneOverdraws === 'object'
                ? t('pay.plan.floorBreach.overdrawsBySchedule', {
                    date: formatDate(String((proposeError.scheduleAloneOverdraws as { date?: unknown }).date ?? '')),
                    balance: formatMoney(Number((proposeError.scheduleAloneOverdraws as { balanceMinor?: unknown }).balanceMinor ?? 0), currency),
                  })
                : t(proposeError.noLateSearch === 'not_found' ? 'pay.plan.floorBreach.overdrawsNotFound' : 'pay.plan.floorBreach.overdraws', {
                    date: formatDate(String(proposeError.date ?? '')),
                    balance: formatMoney(Number(proposeError.balanceMinor ?? 0), currency),
                  })}
            </p>
          )}
          {/* D254 item 8: the receipts of unknown account this answer did not rely on. */}
          <UnknownReceiptsNote unknown={unknownReceiptsOf(proposeError.unknownReceipts)} currency={currency} />
          <div className="pay-plan-breach-actions">
            {typeof proposeError.suggestedFloorMinor === 'number' && (
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!canPay || proposing}
                onClick={() => {
                  const suggested = Number(proposeError.suggestedFloorMinor);
                  setFloorText(minorToInput(suggested));
                  void propose({ floorMinor: suggested });
                }}
              >
                {t('pay.plan.floorBreach.lower', { suggested: formatMoney(proposeError.suggestedFloorMinor, currency) })}
              </button>
            )}
            {/* When the scheduled flows alone overdraw, no payment date helps: no "accept the late payments" offer. */}
            {!(typeof proposeError.scheduleAloneOverdraws === 'object' && proposeError.scheduleAloneOverdraws !== null) && (
              <button
                type="button"
                className="btn btn--ghost"
                disabled={!canPay || proposing}
                onClick={() => void propose({ acceptLatePayments: true })}
              >
                {t('pay.plan.floorBreach.accept')}
              </button>
            )}
          </div>
        </div>
      ) : (
        proposeError !== null && <ErrorBanner error={proposeError} message={refusal(proposeError)} />
      )}

      {forecast !== null && forecast.days !== undefined && (
        <SizedBoxes page="payment_planning" boxes={CHART_BOX} min={400} alone={2} className="pay-plan-boxes">
          <SizedBox id="liquidity" name={t('pay.plan.chart.balance')} most={3} className="pay-plan-box">
            {(corner) => (
              <>
                <LiquidityChart
                  days={forecast.days ?? []}
                  currency={currency}
                  floorMinor={all ? null : (plan?.floorMinor ?? floorMinor)}
                  lowest={forecast.lowestWithPlan ?? forecast.lowest}
                />
                {corner}
              </>
            )}
          </SizedBox>
        </SizedBoxes>
      )}
      {forecast !== null && (
        <PlanBasis
          conservative={plan?.conservative ?? forecast.conservative ?? []}
          flows={forecast.flows}
          excluded={forecast.excluded}
          currency={currency}
          assumptions={
            // M9: the assumptions that can break the floor in reality, briefly and with their sums.
            <>
              {(forecast.assumptions?.noHistory?.count ?? 0) > 0 && (
                <li>
                  {t('pay.plan.assumptions.noHistory', {
                    n: forecast.assumptions?.noHistory?.count ?? 0,
                    amount: formatMoney(forecast.assumptions?.noHistory?.amountMinor ?? 0, currency),
                  })}
                </li>
              )}
              {(forecast.assumptions?.pooledHistory?.count ?? 0) > 0 && (
                <li>
                  {t('pay.plan.assumptions.pooled', {
                    n: forecast.assumptions?.pooledHistory?.count ?? 0,
                    amount: formatMoney(forecast.assumptions?.pooledHistory?.amountMinor ?? 0, currency),
                  })}
                </li>
              )}
              <li>{t('pay.plan.assumptions.ledger', { account: accountName })}</li>
              {all && (atHand?.leftOut.length ?? 0) > 0 && <li>{t('dashboard.atHand.leftOut', { accounts: (atHand?.leftOut ?? []).map((a) => a.names.join(', ')).join(', ') })}</li>}
              {unknown !== undefined && unknown.count > 0 && (
                <li>
                  {t('pay.plan.assumptions.accountUnknown', {
                    n: unknown.count,
                    account: accountName,
                    kinds: unknownKinds.map((k) => t(`pay.plan.accountKind.${k}`)).join(', '),
                    in: formatMoney(unknown.inMinor, currency),
                    out: formatMoney(unknown.outMinor, currency),
                  })}
                </li>
              )}
              {(forecast.assumptions?.vatPartial?.count ?? 0) > 0 && <li>{t('pay.plan.assumptions.vat')}</li>}
              <li>{t('pay.plan.assumptions.lastDay')}</li>
              {terms.length === 0 && <li>{t('pay.plan.noSkonto')}</li>}
            </>
          }
        />
      )}

      {plan !== null && (
        <section className="pay-plan-result panel" aria-labelledby="pay-plan-result-title">
          <h3 id="pay-plan-result-title" className="pay-plan-title">
            {t('pay.plan.resultTitle')}
          </h3>
          <dl className="pay-plan-figures">
            <div>
              <dt>{t('pay.plan.skontoCaptured')}</dt>
              <dd className="t-money">{formatMoney(plan.skontoCapturedMinor, currency)}</dd>
            </div>
            <div>
              <dt>{t('pay.plan.lateInterest')}</dt>
              <dd className="t-money">{formatMoney(plan.lateInterestMinor, currency)}</dd>
            </div>
            <div>
              <dt>{t('pay.plan.lowest')}</dt>
              <dd className="t-money">
                {t('pay.plan.lowestOn', { amount: formatMoney(plan.minBalanceMinor, currency), date: formatDate(plan.minBalanceDate) })}
              </dd>
            </div>
          </dl>
          <p className="pay-plan-note">
            {plan.optimality === 'proven'
              ? t('pay.plan.optimal')
              : t('pay.plan.heuristic', { gap: formatMoney(plan.gapMinor, currency) })}
          </p>
          {plan.optimality === 'heuristic' && (plan.lateGapDays ?? 0) > 0 && (
            // R2-L4: a heuristic plan states its gap on lateness too, never only on worth.
            <p className="pay-plan-note">
              {(plan.lateDaysLowerBound ?? 0) > 0
                ? t('pay.plan.heuristicLate', {
                    days: dayText(plan.daysLateTotal ?? 0),
                    lower: dayText(plan.lateDaysLowerBound ?? 0),
                  })
                : t('pay.plan.heuristicLateUnproven', { days: dayText(plan.daysLateTotal ?? 0) })}
            </p>
          )}
          <UnknownReceiptsNote unknown={unknownReceiptsOf(plan.unknownReceipts)} currency={currency} />
          {plan.floorBreachedByBase !== null && (
            <p className="pay-plan-warn" role="note">
              <Status
                kind="warn"
                label={t('pay.plan.baseBreach', {
                  amount: formatMoney(plan.floorBreachedByBase.balanceMinor, currency),
                  date: formatDate(plan.floorBreachedByBase.date),
                })}
              />
            </p>
          )}

          {plan.lines.length === 0 ? (
            <p className="pay-plan-note">{t('pay.plan.nothingToSchedule')}</p>
          ) : (
            <DataTable columns={columns} rows={plan.lines} rowKey={(l) => l.vendorBillId} caption={t('pay.plan.resultTitle')} />
          )}
          {!canSkonto && (
            <p id="pay-plan-skonto-denied" className="pay-cp-denied-note" role="note">
              {t('pay.needsMasterData')}
            </p>
          )}

          {plan.status === 'proposed' && payLines > 0 && (
            <div className="pay-cp-batchbar">
              <p className="pay-plan-note">
                {/* "allein" only when it is true (critic R2-M2): nothing of unknown account is counted on it. */}
                {(unknown?.count ?? 0) > 0
                  ? t('pay.plan.debitsAccountShared', { account: accountName })
                  : t('pay.plan.debitsAccount', { account: accountName })}
              </p>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!canPay || drafting || account === ''}
                aria-describedby={canPay ? undefined : 'pay-plan-pay-denied'}
                onClick={() => void draft()}
              >
                {drafting ? t('pay.plan.drafting') : t('pay.plan.draft')}
              </button>
            </div>
          )}
          {draftError !== null && (
            <div>
              <ErrorBanner error={draftError} message={refusal(draftError)} />
              {draftError.error === 'nothing_to_draft' && Array.isArray(draftError.notDrafted) && (
                <NotDrafted items={draftError.notDrafted as DraftResult['notDrafted']} lines={plan.lines} currency={currency} />
              )}
              {draftError.error === 'stale_plan' && (
                <button type="button" className="btn btn--secondary" onClick={() => void propose()}>
                  {t('pay.plan.repropose')}
                </button>
              )}
            </div>
          )}

          {draft_ !== null && (
            <div className="pay-plan-drafts">
              {draft_.batches.length > 0 && (
                <p className="pay-plan-warn" role="note">
                  {t('pay.plan.uploadBy', {
                    date: formatDate([...draft_.batches].map((b) => b.executionDate).sort()[0] as string),
                  })}
                </p>
              )}
              <ul className="pay-plan-list">
                {draft_.batches.map((b) => (
                  <li key={b.batchId}>
                    {/* The run's one mark, the same word as in the list of runs: a draft, then a file nobody has paid. */}
                    <Status
                      kind={downloads[b.batchId] !== undefined ? 'pending' : 'neutral'}
                      label={t(downloads[b.batchId] !== undefined ? 'pay.status.generated' : 'pay.status.draft')}
                    />
                    <span>
                      {t('pay.plan.batchLine', {
                        n: b.itemCount,
                        total: formatMoney(b.totalMinor, currency),
                        date: formatDate(b.executionDate),
                      })}
                    </span>
                    {downloads[b.batchId] !== undefined ? (
                      <Tooltip content={t('pay.transmitNote.manual')}>
                        <a
                          className="btn btn--secondary btn--sm"
                          href={xmlDownloadHref(downloads[b.batchId]!.base64)}
                          download={downloads[b.batchId]!.filename}
                          onClick={(event) => {
                            event.preventDefault();
                            void download(b.batchId);
                          }}
                        >
                          {t('pay.download')}
                        </a>
                      </Tooltip>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={!canPay || generatingId !== null}
                        onClick={() => void generate(b.batchId)}
                      >
                        {generatingId === b.batchId ? t('pay.generating') : t('pay.plan.generate')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <NotDrafted items={draft_.notDrafted} lines={plan.lines} currency={currency} />
              {generateError !== null && <ErrorBanner error={generateError} message={payErrorMessage(t, generateError)} />}
            </div>
          )}
        </section>
      )}

      <section className="pay-plan-inputs panel" aria-labelledby="pay-plan-inputs-title">
        <div className="pay-plan-inputs-head">
          <h3 id="pay-plan-inputs-title" className="pay-plan-title">
            {t('pay.plan.inputsTitle')}
          </h3>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={!canFlows}
            aria-describedby={canFlows ? undefined : 'pay-plan-flows-denied'}
            onClick={() => {
              // A fresh form each time: a second flow never starts from the first one's words and figures.
              setFlowLabel('');
              setFlowAmount('');
              setFlowFirst('');
              setFlowAccount(all ? '' : account);
              setFlowOpen(true);
              setFlowError(null);
            }}
          >
            {t('pay.plan.addFlow')}
          </button>
        </div>
        {!canFlows && (
          <p id="pay-plan-flows-denied" className="pay-cp-denied-note" role="note">
            {t('pay.plan.needsSettings')}
          </p>
        )}
        {terms.length > 0 && (
          <>
            <h4 className="pay-plan-subtitle">{t('pay.plan.skontoTitle')}</h4>
            <ul className="pay-plan-list">
              {terms.map((term) => (
                <li key={term.id}>
                  <span>{term.name ?? ''}</span>
                  <span>
                    {term.rateBp === 0
                      ? t('pay.plan.skontoNone')
                      : term.scope === 'vendor'
                        ? t('pay.plan.skontoVendor', { rate: bpToPercent(term.rateBp), days: term.days ?? 0 })
                        : t('pay.plan.skontoUntil', { rate: bpToPercent(term.rateBp), date: formatDate(term.untilDate ?? '') })}
                    {(term.secondRateBp ?? 0) > 0 &&
                      `, ${term.scope === 'vendor' ? t('pay.plan.skontoVendor', { rate: bpToPercent(term.secondRateBp ?? 0), days: term.secondDays ?? 0 }) : t('pay.plan.skontoUntil', { rate: bpToPercent(term.secondRateBp ?? 0), date: formatDate(term.secondUntilDate ?? '') })}`}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}

        {flows.length > 0 && (
          <>
            <h4 className="pay-plan-subtitle">{t('pay.plan.flowsTitle')}</h4>
            <ul className="pay-plan-list">
              {flows.map((f) => (
                <li key={f.id}>
                  <span>{f.label}</span>
                  <span className="t-money">
                    {formatMoney(f.direction === 'in' ? f.amountMinor : -f.amountMinor, f.currency)}
                  </span>
                  <span>{t(`pay.plan.recurrence.${f.recurrence}`, { date: formatDate(f.firstDate) })}</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={!canFlows}
                    aria-label={t('pay.plan.retireFlowNamed', { label: f.label })}
                    onClick={() => void retireFlow(f)}
                  >
                    {t('pay.plan.retireFlow')}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {flowError !== null && !flowOpen && <ErrorBanner error={flowError} message={refusal(flowError)} />}
      </section>

      <Modal
        open={skontoFor !== null}
        onClose={() => setSkontoFor(null)}
        title={t('pay.plan.skontoDialogTitle', { vendor: skontoFor?.vendorName ?? '' })}
        closeLabel={t('pay.profile.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setSkontoFor(null)}>
              {t('pay.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={
                savingSkonto ||
                percentToBp(skontoRate) === null ||
                (skontoScope === 'vendor' ? !/^\d{1,3}$/.test(skontoDays) : skontoUntil === '') ||
                (second.rate !== '' && (secondBp === null || (skontoScope === 'vendor' ? !/^\d{1,3}$/.test(second.days) : second.until === '')))
              }
              onClick={() => void saveSkonto()}
            >
              {savingSkonto ? t('pay.profile.saving') : t('pay.profile.save')}
            </button>
          </>
        }
      >
        <div className="form-stack">
        <Field label={t('pay.plan.skontoScope')} className="pay-cp-field">
          <Select
            value={skontoScope}
            onChange={(v) => setSkontoScope(v === 'bill' ? 'bill' : 'vendor')}
            options={[
              { value: 'vendor', label: t('pay.plan.skontoScopeVendor') },
              { value: 'bill', label: t('pay.plan.skontoScopeBill') },
            ]}
            ariaLabel={t('pay.plan.skontoScope')}
          />
        </Field>
        <Field label={t('pay.plan.skontoRate')} className="pay-cp-field">
          <input type="text" className="field" inputMode="decimal" value={skontoRate} placeholder="2" onChange={(e) => setSkontoRate(e.target.value)} />
        </Field>
        {skontoScope === 'vendor' ? (
          <Field label={t('pay.plan.skontoDays')} className="pay-cp-field">
            <input type="text" className="field" inputMode="numeric" value={skontoDays} onChange={(e) => setSkontoDays(e.target.value)} />
          </Field>
        ) : (
          <Field label={t('pay.plan.skontoUntilLabel')} className="pay-cp-field">
            <input type="date" className="field" value={skontoUntil} onChange={(e) => setSkontoUntil(e.target.value)} />
          </Field>
        )}
        <Field label={t('pay.plan.secondRate')} className="pay-cp-field">
          <input type="text" className="field" inputMode="decimal" value={second.rate} onChange={(e) => setSecond({ ...second, rate: e.target.value })} />
        </Field>
        {second.rate !== '' &&
          (skontoScope === 'vendor' ? (
            <Field label={t('pay.plan.secondDays')} className="pay-cp-field">
              <input type="text" className="field" inputMode="numeric" value={second.days} onChange={(e) => setSecond({ ...second, days: e.target.value })} />
            </Field>
          ) : (
            <Field label={t('pay.plan.secondUntil')} className="pay-cp-field">
              <DateField draft value={second.until || null} onChange={(iso) => setSecond({ ...second, until: iso ?? '' })} />
            </Field>
          ))}
        {skontoError !== null && <ErrorBanner error={skontoError} message={refusal(skontoError)} />}
        </div>
      </Modal>

      <Modal
        open={flowOpen}
        onClose={() => setFlowOpen(false)}
        title={t('pay.plan.flowDialogTitle')}
        closeLabel={t('pay.profile.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setFlowOpen(false)}>
              {t('pay.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={savingFlow || flowLabel.trim() === '' || flowFirst === '' || (parseAmountToMinor(flowAmount) ?? 0) <= 0}
              onClick={() => void saveFlow()}
            >
              {savingFlow ? t('pay.profile.saving') : t('pay.profile.save')}
            </button>
          </>
        }
      >
        <div className="form-stack">
        <Field label={t('pay.plan.flowLabel')} className="pay-cp-field">
          <input type="text" className="field" value={flowLabel} onChange={(e) => setFlowLabel(e.target.value)} />
        </Field>
        <Field label={t('pay.plan.flowDirection')} className="pay-cp-field">
          <Select
            value={flowDirection}
            onChange={setFlowDirection}
            options={PLANNED_FLOW_DIRECTIONS.map((d) => ({ value: d, label: t(`pay.plan.direction.${d}`) }))}
            ariaLabel={t('pay.plan.flowDirection')}
          />
        </Field>
        <Field label={t('pay.plan.flowAmount', { currency })} className="pay-cp-field">
          <input type="text" className="field" inputMode="decimal" value={flowAmount} onChange={(e) => setFlowAmount(e.target.value)} />
        </Field>
        <Field label={t('pay.plan.flowFirst')} className="pay-cp-field">
          <input type="date" className="field" value={flowFirst} onChange={(e) => setFlowFirst(e.target.value)} />
        </Field>
        <Field label={t('pay.plan.flowRecurrence')} className="pay-cp-field">
          <Select
            value={flowRecurrence}
            onChange={setFlowRecurrence}
            options={PLANNED_FLOW_RECURRENCES.map((r) => ({ value: r, label: t(`pay.plan.recurrenceName.${r}`) }))}
            ariaLabel={t('pay.plan.flowRecurrence')}
          />
        </Field>
        <Field label={t('pay.plan.flowAccount')} className="pay-cp-field">
          <Select
            value={flowAccount}
            onChange={setFlowAccount}
            options={[
              { value: '', label: t('pay.plan.flowAccountNone') },
              ...flowAccounts.map((a) => ({ value: a.id, label: a.name })),
            ]}
            ariaLabel={t('pay.plan.flowAccount')}
          />
        </Field>
        {flowError !== null && <ErrorBanner error={flowError} message={refusal(flowError)} />}
        </div>
      </Modal>
    </div>
  );
}

/**
 * What the curve leans on, on one line under it (supplier-payments-3): the MWST warning, one line for the periods it
 * names and one for what has no period, each leading to the MWST page; how many items are not in it, which opens them; and the (i) for the assumptions. What opens, opens below.
 * The amounts debited CONSERVATIVELY (owner decision 01.10.2026, critic R4-M1) are summed in the warning and stand
 * with their amount, day and reason, each on its own line, first behind the (i).
 */
function PlanBasis({
  conservative,
  flows,
  excluded,
  currency,
  assumptions,
}: {
  conservative: readonly ConservativeLine[];
  flows: ForecastView['flows'];
  excluded: ForecastView['excluded'];
  currency: string;
  assumptions: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState<'excluded' | 'assumptions' | null>(null);
  const toggle = (what: 'excluded' | 'assumptions') => setOpen((now) => (now === what ? null : what));
  // Two amounts, both read from what the curve really debits (critic 23.12.2026: a sentence built from the reason's own
  // amount said 810.00 where the curve takes 4'189.32): the periods the engine names, with their items in the curve, and
  // tax no period explains (`vat_unattributed`; its `ref` is only where it was booked, never the period that owes it).
  const isUndated = (l: ConservativeLine) => l.reason === 'vat_unattributed' || l.ref === null;
  const sum = (amounts: readonly number[]) => amounts.reduce((n, a) => n + a, 0);
  const undated = conservative.filter(isUndated);
  const named = [...new Set(conservative.filter((l) => !isUndated(l)).map((l) => l.ref))].sort();
  const debits = flows.filter((f) => f.kind === 'vat' && f.ref !== null && named.includes(f.ref));
  const datedMinor = -sum(debits.map((f) => f.amountMinor)) - sum(undated.filter((l) => l.ref !== null && named.includes(l.ref)).map((l) => l.amountMinor));
  const warnings = [
    ...(datedMinor <= 0 ? [] : [t('pay.plan.vatOpenIn', { periods: named.join(', '), amount: formatMoney(datedMinor, currency) })]),
    ...(undated.length === 0 ? [] : [t('pay.plan.vatNoPeriod', { amount: formatMoney(sum(undated.map((l) => l.amountMinor)), currency) })]),
  ];
  return (
    <div className="pay-plan-basis">
      <div className="pay-plan-basis-line">
        {warnings.length > 0 && (
          <div className="pay-plan-basis-warns">
            {warnings.map((words) => (
              <Link key={words} to="/mwst" className="pay-plan-basis-warn">
                <Status kind="warn" label={words} />
              </Link>
            ))}
          </div>
        )}
        <div className="pay-plan-basis-acts">
          {excluded.length > 0 && (
            <button type="button" className="btn btn--ghost btn--sm" aria-expanded={open === 'excluded'} onClick={() => toggle('excluded')}>
              {t('pay.plan.excluded', { n: excluded.length })}
            </button>
          )}
          <IconButton
            icon="info"
            small
            name={t('pay.plan.assumptions.title')}
            context=""
            aria-expanded={open === 'assumptions'}
            onClick={() => toggle('assumptions')}
          />
        </div>
      </div>
      {open === 'excluded' && excluded.length > 0 && (
        <ul className="pay-plan-excluded" aria-label={t('pay.plan.excluded', { n: excluded.length })}>
          {excluded.map((item, i) => {
            const words = t(`pay.plan.excludedReason.${excludedReasonKeys([item])[0] ?? 'other'}`);
            const to = excludedHref(item);
            return (
              <li key={`${item.kind}-${item.ref ?? 'none'}-${i}`}>
                {to === null ? <span>{words}</span> : <Link to={to}>{words}</Link>}
                <span className="num">{item.amountMinor === null ? '' : formatMoney(item.amountMinor, item.currency ?? currency)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {open === 'assumptions' && (
        <section aria-label={t('pay.plan.assumptions.title')}>
          <ul className="pay-plan-assumption-list">
            {conservative.map((l, i) => (
              <li key={`${l.reason}-${l.ref ?? 'none'}-${i}`}>
                {t(`pay.plan.conservative.${l.reason}`, {
                  period: l.ref ?? '',
                  amount: formatMoney(l.amountMinor, currency),
                  date: formatDate(l.date),
                })}
              </li>
            ))}
            {assumptions}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Where an item that is not in the forecast stands: its bill, its invoice, its payment, or the MWST page. */
function excludedHref(item: ForecastView['excluded'][number]): string | null {
  if (item.kind === 'vat') return '/mwst';
  if (item.ref === null) return null;
  if (item.kind === 'payable' || item.kind === 'payment_run') return billHref(item.ref);
  if (item.kind !== 'receivable') return null;
  return item.reason === 'customer_credit' ? paymentHref(item.ref) : documentHref(item.ref);
}

/**
 * D254 item 8: the receipts a plan for chosen accounts cannot place, their count and sum, and whether the plan counted
 * them (`liquidity.plan_unknown_receipts`). Nothing when there are none. Each receipt is one row (critic minor 5): its
 * kind as an icon, what it is on hover or focus (the shared `Tooltip`), its day and amount.
 */
function UnknownReceiptsNote({ unknown, currency }: { unknown: UnknownReceiptsView | null; currency: string }) {
  const t = useT();
  if (unknown === null || unknown.count === 0) return null;
  const amount = formatMoney(unknown.sumMinor, currency);
  const which = unknown.counted ? 'counted' : 'notCounted';
  const summary =
    unknown.count === 1
      ? t(`pay.plan.unknownReceipts.${which}.one`, { amount })
      : t(`pay.plan.unknownReceipts.${which}.other`, { n: unknown.count, amount });
  return (
    <div className="pay-plan-warn" role="note">
      <Status kind="warn" label={summary} />
      {unknown.receipts.length > 0 && (
        <ul className="pay-plan-unknown-receipts" aria-label={t('pay.plan.unknownReceipts.list')}>
          {unknown.receipts.map((r, i) => {
            const kind = isAccountUnknownKind(r.kind) ? t(`pay.plan.accountKind.${r.kind}`) : r.kind;
            const detail = r.label === null ? kind : t('pay.plan.unknownReceipts.detail', { kind, label: r.label });
            const Glyph = receiptGlyph(r.kind);
            return (
              <li key={`${r.ref ?? 'none'}-${r.date}-${i}`}>
                <Tooltip content={detail}>
                  <span className="pay-plan-unknown-glyph" tabIndex={0} role="img" aria-label={detail}>
                    <Glyph size={16} />
                  </span>
                </Tooltip>
                <span>{formatDate(r.date)}</span>
                <span className="num">{formatMoney(r.amountMinor, currency)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function isAccountUnknownKind(kind: string): kind is (typeof ACCOUNT_UNKNOWN_KINDS)[number] {
  return (ACCOUNT_UNKNOWN_KINDS as readonly string[]).includes(kind);
}

/** The icon of a receipt's kind: an invoice for a customer or recurring invoice, a calendar for a planned flow. */
function receiptGlyph(kind: string): (props: GlyphProps) => ReactElement {
  if (kind === 'receivable' || kind === 'recurring') return KIND_GLYPHS.sales;
  if (kind === 'planned') return CalendarGlyph;
  if (kind === 'vat') return KIND_GLYPHS.ledger;
  return BankGlyph;
}
