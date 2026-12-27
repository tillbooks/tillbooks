/**
 * What opens below a step of a month (G22 §11): the open records of that step with their one act each, and the way to
 * the page that holds the rest. Every figure is the engine's; every act is the verb the step's own page sends.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { IconButton } from '../../components/IconButton';
import { SignedAmount } from '../../components/SignedAmount';
import { ErrorBanner, Skeleton, vatReturnRefusal } from '../../components/states';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { consequenceSentence, useConsequence } from '../../lib/approval-tiers';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { explainRefusal } from '../Bank/errors';
import { buildLookups, detailOf, EMPTY_LOOKUPS, partyOf, targetPhrase, type Lookups } from '../Bank/lookups';
import {
  bookCapability,
  bookingTargetFor,
  bookTargetOf,
  ignoreInputOf,
  lineDate,
  draftFromVorschlag, lineVorschlag,
  parseBankAccounts,
  parseBatches,
  parseBills,
  parseChart,
  parseInbox,
  parseInvoices,
  parseStandards,
  parseTaxCodes,
  parseVorschlaege,
  proposalTarget,
} from '../Bank/model';
import { bookingTextToSend, bookStateOf, takesBookingText } from '../Bank/rowState';
import { AccrualEditor } from '../Periods/AccrualEditor';
import { amountsByEntryId, parseReviewStatus, type ReviewEntry } from '../Review/reviewStatus';
import { YEAR_CLOSE_TEMPLATE_ID } from '../Checklists/model';
import type { StepProps } from './acts';
import { NOT_NEEDED_CHOICE, num, rec, reopenItemOf } from './model';
import { Difference, ActButton, dayMonth, OpenLink, type Off } from './parts';
import { Facts, Records, type RecordColumn } from './Records';
import { periodTitle } from '../../lib/vatPeriodLabel';
import { useWriteKeys } from './writeKeys';

/** Rows shown before the page that holds them all takes over. */
export const STEP_ROWS = 25;

type Load<T> = { status: 'loading' } | { status: 'error'; error: Err } | { status: 'ok'; value: T };

/** One read per step and period; a later answer to an earlier question is dropped. */
export function useRead<T>(read: () => Promise<Err | T>, isError: (x: Err | T) => x is Err): { state: Load<T>; reload: () => Promise<void> } {
  const [state, setState] = useState<Load<T>>({ status: 'loading' });
  const token = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++token.current;
    const answer = await read();
    if (mine !== token.current) return;
    setState(isError(answer) ? { status: 'error', error: answer } : { status: 'ok', value: answer });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);
  useEffect(() => {
    setState({ status: 'loading' });
    void reload();
    return () => {
      token.current += 1;
    };
  }, [reload]);
  return { state, reload };
}

export const isRefusal = <T,>(x: Err | T): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false && typeof (x as { error?: unknown }).error === 'string';
const BROKEN: Err = { ok: false, error: 'unexpected_error' } as Err;

// --- Bankzeilen ----------------------------------------------------------------------------------

interface BankAccountState {
  bankAccountId: string;
  name: string;
  status: string;
  statementDate: string | null;
  differenceMinor: number | null;
}

function accountsOf(detail: Record<string, unknown>): BankAccountState[] {
  return (Array.isArray(detail.accounts) ? detail.accounts : []).flatMap((raw) => {
    const a = rec(raw);
    if (a === null || typeof a.bankAccountId !== 'string') return [];
    return [{ bankAccountId: a.bankAccountId, name: String(a.name ?? ''), status: String(a.status ?? ''), statementDate: typeof a.statementDate === 'string' ? a.statementDate : null, differenceMinor: num(a.differenceMinor) }];
  });
}

export function BankStep({ workspaceId, view, step, locked, here, acts }: StepProps) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const canPay = useCan(CAP.pay);
  const canDecide = useCan('manage_agent_dial');
  const keys = useWriteKeys();
  const { periodStart: from, periodEnd: to } = view;
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ id: string; text: string } | null>(null);

  const read = useCallback(async () => {
    const [inbox, ...rest] = await Promise.all([
      client.call('list_bank_inbox', { workspaceId, status: 'open', from, to, limit: STEP_ROWS }),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('list_open_items', { workspaceId }),
      client.call('list_vendor_bills', { workspaceId, status: 'posted' }),
      client.call('list_bank_accounts', { workspaceId }),
      client.call('list_drafted_actions', { workspaceId, status: 'pending' }),
      client.call('get_agent_dial', { workspaceId }),
      client.call('list_bank_standards', { workspaceId }),
      client.call('list_payment_batches', { workspaceId, status: 'generated' }),
    ]);
    if (isErr(inbox.body)) return inbox.body;
    const parsed = parseInbox(inbox.body);
    if (parsed === null) return BROKEN;
    // A seat may not read one of these: its words are then missing, never the whole step.
    const [chart, tax, invoices, bills, banks, vorschlaege, dial, standards, batches] = rest.map((r) => (isErr(r.body) ? null : r.body));
    let lookups: Lookups = EMPTY_LOOKUPS;
    lookups = buildLookups({
      chart: parseChart(chart),
      taxCodes: parseTaxCodes(tax),
      invoices: parseInvoices(invoices),
      bills: parseBills(bills),
      bankAccounts: parseBankAccounts(banks),
      vorschlaege: parseVorschlaege(vorschlaege),
      dial: dial as never,
      standards: parseStandards(standards, { payout: true }),
      batches: parseBatches(batches),
    });
    return { inbox: parsed, lookups };
  }, [client, workspaceId, from, to]);
  const { state, reload } = useRead(read, isRefusal);

  const accounts = accountsOf(step.detail).filter((a) => a.status === 'not_covered' || a.status === 'difference');
  const currencyFor = (id: string): string => (state.status === 'ok' ? state.value.inbox.summary.find((b) => b.bankAccountId === id)?.currency : undefined) ?? view.baseCurrency;
  const bankPage = `/bank?tab=open&from=${from}&to=${to}`;

  const decide = async (id: string, verb: string, input: Record<string, unknown>, party: string, currency: string) => {
    setBusy(id);
    setSaid(null);
    const { body } = await client.call(verb, { workspaceId, ...input, ...(verb === 'approve_drafted_action' ? {} : { idempotencyKey: keys.keyFor([verb, input]) }) });
    keys.settle([verb, input], body);
    setBusy(null);
    if (isErr(body)) {
      const vat = vatReturnRefusal(body);
      setSaid({ id, text: vat === null ? explainRefusal(t, body, { currency }).title : t(vat.key, vat.params) });
      return;
    }
    await reload();
    acts.changed(t('closing.bank.booked', { party }));
  };

  const lineRow = (line: NonNullable<ReturnType<typeof parseInbox>>['lines'][number], lookups: Lookups) => {
    const target = proposalTarget(line);
    const party = partyOf(t, line);
    const drafted = lineVorschlag(line, lookups.vorschlaege);
    // What the approval would book: shown before anybody can approve it, or it is decided on the Bank page.
    const draftedTarget = draftFromVorschlag(drafted)?.target ?? null;
    const allowed = target !== null && (bookCapability(target) === 'pay' ? canPay && canPost : canPost);
    const book = bookStateOf(t, line, target, { allowed });
    // An agent drafted this line: the person decides that draft, never a second booking beside it.
    const why = locked ?? (drafted !== undefined ? (canDecide && drafted.changedSinceProposal !== true && draftedTarget !== null ? null : t('closing.bank.decideThere')) : book.reason);
    const words = drafted !== undefined ? (draftedTarget === null ? t('closing.bank.drafted') : targetPhrase(t, lookups, line, draftedTarget)) : target === null ? '' : targetPhrase(t, lookups, line, target);
    const go = () => {
      if (drafted !== undefined) return void decide(line.bankTxnId, 'approve_drafted_action', { actionId: drafted.actionId }, party, line.currency);
      if (target === null) return;
      if (target.kind === 'ignore') return void decide(line.bankTxnId, 'ignore_bank_line', { bankTxnId: line.bankTxnId, ...ignoreInputOf(target) }, party, line.currency);
      const ruleId = String(((line.proposal?.reasonParams ?? {}) as Record<string, unknown>).standardId ?? '');
      const text = takesBookingText(target) ? bookingTextToSend(line, undefined) : undefined;
      const input = { bankTxnId: line.bankTxnId, target: bookTargetOf(bookingTargetFor(line, target, lookups.standardById.get(ruleId))), ...(text === undefined ? {} : { text }) };
      void decide(line.bankTxnId, 'book_bank_line', input, party, line.currency);
    };
    return { id: line.bankTxnId, line, party, target, drafted: drafted !== undefined, why, words, go };
  };
  type LineRow = ReturnType<typeof lineRow>;

  const columns: RecordColumn<LineRow>[] = [
    { key: 'date', label: t('closing.rec.date'), kind: 'date', spare: true, value: (r) => lineDate(r.line), render: (r) => { const day = lineDate(r.line); return day === null ? '' : dayMonth(day); } },
    { key: 'party', label: t('closing.rec.party'), kind: 'text', value: (r) => r.party, render: (r) => <span className="clo-cut clo-cut--name" title={r.party} data-line={r.id}>{r.party}</span> },
    { key: 'text', label: t('closing.rec.text'), kind: 'text', wide: true, fill: true, under: true, spare: true, value: (r) => detailOf(r.line), render: (r) => <span className="clo-dim" title={detailOf(r.line)}>{detailOf(r.line)}</span> },
    { key: 'booking', label: t('closing.bank.suggestion'), kind: 'text', under: true, value: (r) => r.words, render: (r) => (said !== null && said.id === r.id ? <span role="alert" className="clo-refused">{said.text}</span> : <span className="clo-cut clo-cut--wide" title={r.words}>{r.words}</span>) },
    { key: 'amount', label: t('closing.rec.amount'), kind: 'amount', numeric: true, value: (r) => ({ minor: r.line.amountMinor, currency: r.line.currency }), render: (r) => <SignedAmount minor={r.line.amountMinor} currency={r.line.currency} showCurrency={r.line.currency !== view.baseCurrency} spaced /> },
  ];
  const actOf = (r: LineRow) => (
    <IconButton
      icon="approve"
      name={r.drafted ? t('closing.act.approve') : r.target?.kind === 'ignore' ? t('closing.act.ignore') : t('closing.act.book')}
      context={r.why ?? (r.target === null ? r.party : (consequenceSentence('book_bank_line', locale, bookCapability(r.target)) ?? r.party))}
      small
      aria-disabled={r.why !== null || busy !== null ? true : undefined}
      onClick={() => {
        if (r.why === null && busy === null) r.go();
      }}
    />
  );

  return (
    <>
      {accounts.map((a) => (
        <p key={a.bankAccountId} className="clo-line" data-bank-account={a.bankAccountId}>
          <span>{a.name}</span>
          <span className="clo-dim">
            {a.status === 'not_covered'
              ? a.statementDate === null
                ? t('closing.bank.noStatement', { date: formatDate(to) })
                : t('closing.bank.statementUntil', { date: formatDate(a.statementDate) })
              : t('closing.bank.difference')}
          </span>
          {a.differenceMinor !== null && a.status === 'difference' && <Difference minor={a.differenceMinor} currency={currencyFor(a.bankAccountId)} />}
        </p>
      ))}
      {step.state === 'open' && state.status === 'loading' && <Skeleton rows={3} height={18} />}
      {state.status === 'error' && <ErrorBanner error={state.error} onRetry={() => void reload()} />}
      {state.status === 'ok' && state.value.inbox.lines.length > 0 && (
        <Records id="closing-bank" caption={t('closing.step.bank')} rows={state.value.inbox.lines.map((line) => lineRow(line, state.value.lookups))} rowKey={(r) => r.id} columns={columns} act={{ label: t('closing.rec.act'), render: actOf }} />
      )}
      <div className="clo-acts">
        <OpenLink to={bankPage} back={here}>
          {t('closing.open.bank')}
        </OpenLink>
      </div>
    </>
  );
}

// --- Unfertige Buchungen -------------------------------------------------------------------------

export function EntriesStep({ view, step, here }: StepProps) {
  const t = useT();
  const drafts = num(step.detail.drafts) ?? 0;
  const codes = num(step.detail.missingTaxCodes);
  const claims = num(step.detail.openClaims) ?? 0;
  return (
    <>
      <Facts
        of={[
          { key: 'drafts', label: t('closing.entries.drafts', { date: formatDate(view.periodEnd) }), value: drafts },
          ...(codes === null ? [] : [{ key: 'codes', label: t('closing.entries.codes'), value: codes }]),
          ...(claims > 0 ? [{ key: 'claims', label: t('closing.entries.claims', { date: formatDate(view.periodEnd) }), value: claims }] : []),
        ]}
      />
      <div className="clo-acts">
        <OpenLink to={drafts > 0 ? `/journal?status=draft&to=${view.periodEnd}` : `/journal?from=${view.periodStart}&to=${view.periodEnd}`} back={here}>
          {t('closing.open.journal')}
        </OpenLink>
        {claims > 0 && (
          <OpenLink to="/hr?tab=claims" back={here}>
            {t('closing.open.claims')}
          </OpenLink>
        )}
      </div>
    </>
  );
}

// --- Kunden- und Lieferantenrechnungen -----------------------------------------------------------

export function OpenItemsStep({ view, step, here, acts, locked }: StepProps) {
  const t = useT();
  const canManage = useCan(CAP.manageChecklists);
  const debtors = step.stepId === 'debtors';
  const money = (key: string) => {
    const minor = num(step.detail[key]);
    return minor === null ? '' : formatMoney(minor, view.baseCurrency);
  };
  const itemId = step.itemIds[0] ?? '';
  // The last month under an open year-end answers in the YEAR's run, and the year does not close over a difference.
  const yearDecides = view.kind === 'month' && view.run?.templateId === YEAR_CLOSE_TEMPLATE_ID;
  const item = view.checklist.items.find((i) => i.itemId === itemId);
  const difference = num(step.detail.differenceMinor);
  const onAccount = num(step.detail.onAccountMinor) ?? 0;
  const off: Off | null = canManage ? null : { reason: t('checklists.needsManage'), lock: true };
  return (
    <>
      {difference !== null && (
        <Facts
          of={[
            { key: 'open', label: t('closing.items.open'), value: money(debtors ? 'openItemsMinor' : 'openBillsMinor') },
            ...(!debtors && onAccount !== 0 ? [{ key: 'onAccount', label: t('closing.items.onAccount'), value: formatMoney(-onAccount, view.baseCurrency) }] : []),
            { key: 'account', label: t('closing.items.account', { number: debtors ? '1100' : '2000', date: formatDate(view.periodEnd) }), value: money(debtors ? 'ledger1100Minor' : 'ledger2000Minor') },
            ...(difference === 0 ? [] : [{ key: 'difference', label: t('closing.items.differenceFrom'), value: <Difference minor={difference} currency={view.baseCurrency} />, sum: true }]),
          ]}
        />
      )}
      <div className="clo-acts">
        <OpenLink to={debtors ? `/open-items?asOf=${view.periodEnd}` : `/bills?openAsOf=${view.periodEnd}`} back={here}>
          {debtors ? t('closing.open.items') : t('closing.open.bills')}
        </OpenLink>
        {step.code === 'differs' && item?.severity === 'warn' && !yearDecides && locked === null && (
          <ActButton look="ghost" label={t('checklists.act.acknowledge')} off={off} busy={acts.working} onClick={() => acts.complete(itemId, { kind: 'signoff' })} />
        )}
      </div>
    </>
  );
}

// --- Abgrenzungen --------------------------------------------------------------------------------

/** «Nicht nötig»: a named person answers the step's question, and the step says who did. */
export function NotNeeded({ step, acts, locked }: Pick<StepProps, 'step' | 'acts' | 'locked'>) {
  const t = useT();
  const canManage = useCan(CAP.manageChecklists);
  const itemId = NOT_NEEDED_CHOICE[step.stepId];
  // A locked period answers no question any more.
  if (itemId === undefined || step.state !== 'open' || locked !== null) return null;
  return <ActButton label={t('closing.act.notNeeded')} off={canManage ? null : { reason: t('checklists.needsManage'), lock: true }} busy={acts.working} onClick={() => acts.complete(itemId, { kind: 'choice', ref: 'no' })} />;
}

export function AccrualsStep({ workspaceId, view, step, locked, acts }: StepProps) {
  // A draft always keeps the step open (engine), so «Nicht nötig» would change nothing while one waits.
  const drafts = num(step.detail.drafts) ?? 0;
  return <AccrualEditor workspaceId={workspaceId} periodStart={view.periodStart} periodEnd={view.periodEnd} locked={locked} onChanged={() => acts.changed()} extra={drafts > 0 ? null : <NotNeeded step={step} acts={acts} locked={locked} />} />;
}

// --- MWST ----------------------------------------------------------------------------------------

export function VatStep({ step, here }: StepProps) {
  const t = useT();
  const period = typeof step.detail.period === 'string' ? step.detail.period : null;
  const due = typeof step.detail.dueAt === 'string' ? step.detail.dueAt : null;
  if (step.code === 'not_registered') return null;
  return (
    <>
      {period !== null && due !== null && (
        <p className="clo-line">
          <span>{t(step.detail.filed === true ? 'closing.vat.period' : 'closing.vat.periodDue', { period: vatPeriodName(t, period), date: formatDate(due) })}</span>
        </p>
      )}
      <div className="clo-acts">
        <OpenLink to={period === null ? '/mwst' : `/mwst?period=${encodeURIComponent(period)}`} back={here}>
          {t('closing.open.vat')}
        </OpenLink>
      </div>
    </>
  );
}

function vatPeriodName(t: (k: string, p?: Record<string, string>) => string, label: string): string {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(label);
  if (quarter !== null) return t('closing.vat.quarter', { n: quarter[2] ?? '', year: quarter[1] ?? '' });
  const half = /^(\d{4})-(?:H|S)([12])$/.exec(label);
  if (half !== null) return t('closing.vat.half', { n: half[2] ?? '', year: half[1] ?? '' });
  return periodTitle(label);
}

// --- Prüfung -------------------------------------------------------------------------------------

export function ReviewStep({ workspaceId, view, step, here, acts }: StepProps) {
  const t = useT();
  const client = useClient();
  const canReview = useCan(CAP.review);
  const keys = useWriteKeys();
  const tip = useConsequence('approve_entry');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Err | null>(null);
  const read = useCallback(async () => {
    const [status, journal] = await Promise.all([
      client.call('review_status', { workspaceId, period: view.period }),
      client.call('list_journal', { workspaceId, from: view.periodStart, to: view.periodEnd, status: 'posted' }),
    ]);
    if (isErr(status.body)) return status.body;
    return parseReviewStatus(status.body, isErr(journal.body) ? new Map() : amountsByEntryId(journal.body)) ?? BROKEN;
  }, [client, workspaceId, view.period, view.periodStart, view.periodEnd]);
  const { state, reload } = useRead(read, isRefusal);
  const waiting: ReviewEntry[] = state.status === 'ok' ? state.value.entries.filter((e) => e.status !== 'approved') : [];
  const open = waiting.filter((e) => e.status === 'open');
  const off: Off | null = canReview ? null : { reason: t('closing.review.needsReview'), lock: true };

  const approve = async (list: readonly ReviewEntry[]) => {
    setBusy(true);
    setRefused(null);
    let done = 0;
    for (const e of list) {
      const { body } = await client.call('approve_entry', { workspaceId, entryId: e.entryId, idempotencyKey: keys.keyFor(['approve', e.entryId, e.lastEventAt]) });
      keys.settle(['approve', e.entryId, e.lastEventAt], body);
      if (isErr(body)) {
        setRefused(body);
        break;
      }
      done += 1;
    }
    setBusy(false);
    await reload();
    if (done > 0) acts.changed(t('closing.review.approved', { count: done }));
  };

  const ownRef = (e: ReviewEntry): string => (e.ref === null || ` ${e.description ?? ''} `.includes(` ${e.ref} `) ? '' : e.ref);
  const actsFor = (all: readonly ReviewEntry[]) => (
    <div className="clo-acts">
      {all.length > 1 && <ActButton label={t('closing.review.approveAll', { count: all.length })} off={off} tip={tip} busy={busy} onClick={() => void approve(all)} />}
      <OpenLink to={`/review?period=${view.period}`} back={here}>
        {t('closing.open.review')}
      </OpenLink>
    </div>
  );

  return (
    <>
      {step.state === 'open' && state.status === 'loading' && <Skeleton rows={3} height={18} />}
      {state.status === 'error' && <ErrorBanner error={state.error} onRetry={() => void reload()} />}
      {refused !== null && <ErrorBanner error={refused} />}
      {waiting.length > 0 && (
        <Records
          id="closing-review"
          caption={t('closing.step.review')}
          rows={waiting.slice(0, STEP_ROWS)}
          rowKey={(e) => e.entryId}
          columns={[
            { key: 'date', label: t('closing.rec.date'), kind: 'date', spare: true, value: (e) => e.date, render: (e) => <span data-entry={e.entryId}>{dayMonth(e.date)}</span> },
            // «Rechnung R-2026-0045» already carries its number; the column stands for the ones that do not.
            ...(waiting.some((e) => ownRef(e) !== '') ? [{ key: 'ref', label: t('closing.rec.ref'), kind: 'text' as const, wide: true, spare: waiting.every((e) => (e.description ?? '') !== ''), value: ownRef, render: ownRef }] : []),
            { key: 'text', label: t('closing.rec.text'), kind: 'text', fill: true, value: (e) => e.description, render: (e) => <span>{e.description ?? ''}</span> },
            ...(waiting.some((e) => e.status === 'flagged') ? [{ key: 'state', label: t('closing.col.state'), kind: 'text' as const, wide: true, value: (e: ReviewEntry) => (e.status === 'flagged' ? t('closing.review.flagged') : null), render: (e: ReviewEntry) => (e.status === 'flagged' ? t('closing.review.flagged') : '') }] : []),
            { key: 'amount', label: t('closing.rec.amount'), kind: 'amount', numeric: true, value: (e) => (e.amountMinor === null ? null : { minor: e.amountMinor, currency: view.baseCurrency }), render: (e) => (e.amountMinor === null ? '' : formatMoney(e.amountMinor, view.baseCurrency)) },
          ]}
          // A filter chose them: «Alle freigeben» means those, never a booking that is off the screen because of it.
          below={(shown, filtered) => actsFor(filtered ? shown.filter((e) => e.status === 'open') : open)}
          act={{
            label: t('closing.rec.act'),
            render: (e) =>
              e.status !== 'open' ? null : (
                <IconButton
                  icon="approve"
                  context={off?.reason ?? e.description ?? e.ref ?? ''}
                  small
                  aria-disabled={off !== null || busy ? true : undefined}
                  onClick={() => {
                    if (off === null && !busy) void approve([e]);
                  }}
                />
              ),
          }}
        />
      )}
      {waiting.length === 0 && actsFor(open)}
    </>
  );
}

// --- a step somebody answered --------------------------------------------------------------------

/** «Wieder öffnen»: a skip, an answer or an acknowledgement a person gave is taken back; the books' own state is not. */
export function Reopen({ view, step, acts }: Pick<StepProps, 'view' | 'step' | 'acts'>) {
  const t = useT();
  const canManage = useCan(CAP.manageChecklists);
  const answered = step.code === 'skipped' || step.code === 'answered_no' || step.code === 'acknowledged';
  const itemId = answered ? reopenItemOf(step, view.checklist) : null;
  if (itemId === null) return null;
  return (
    <div className="clo-acts">
      <ActButton label={t('closing.act.reopen')} off={canManage ? null : { reason: t('checklists.needsManage'), lock: true }} busy={acts.working} onClick={() => acts.reopen(itemId)} />
    </div>
  );
}
