/**
 * Lohn L1c (US-Q02.9), step 4 of a wage month: what an employee owes back after a negative net pay. One row per
 * person with the claim, what is still open, and «Begleichen», which opens the EXISTING person-only act
 * `payroll_claim_settle`: paid back (names the entry the repayment is already booked with), taken off a later pay
 * (names that wage journal) or written off (posts 5800 / 1140). The form previews first (nothing written, P8), then
 * confirms under the same key. The engine decides every amount, person and entry; this only offers what it takes.
 *
 * WHAT IS SHOWN IS WHAT WAS READ. After a refusal, a lost answer and on close the claims are read again before anybody
 * can act, and the refusal appears with the fresh figures. An act keeps its key until the engine has answered it
 * (`keyOf`), so the same act sent twice is recorded once, also over a closed dialog.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { ErrorBanner, refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { Status } from '../../components/Status';
import { Tooltip } from '../../components/Tooltip';
import { DateField } from '../../components/DateField';
import { bookToday } from '../../lib/bookDay';
import { chfToRappen } from './PayrollSettlements';

const newKey = () => crypto.randomUUID();
const chf = (rappen: number): string => formatMoney(rappen, 'CHF');

interface Move {
  moveId: string;
  kind: string;
  amountMinor: number;
  entryId: string;
}

/** One claim as `list_payroll_net_claims` answers it: the engine's figures, nothing recomputed here. */
export interface NetClaim {
  claimId: string;
  employeeId: string;
  claimMonth: string;
  claimedMinor: number;
  openMinor: number;
  /** What the company owes the person: more came in than the claim holds (the warning `claim_overpaid`). */
  owedMinor: number;
  /** A standing write-off beyond what is left of the claim (the warning `claim_writeoff_excess`). */
  excessMinor: number;
  /** The account the claim stands on, when it is not today's advance account (one at a time, should there be two). */
  accountNumber: string | null;
  /** The claim was booked on one account and settled on another: the transfer a person books (`claim_accounts_apart`). */
  apart?: { debit: string; credit: string; amountMinor: number; reference: string } | null;
  moves: Move[];
}

export function asClaim(x: unknown): NetClaim {
  const r = x as Record<string, unknown>;
  const said = (Array.isArray(r.warnings) ? (r.warnings as Record<string, unknown>[]) : []).find((w) => w.code === 'claim_accounts_apart');
  const transfer = said?.transfer as Record<string, unknown> | undefined;
  return {
    claimId: String(r.claimId),
    employeeId: String(r.employeeId ?? ''),
    claimMonth: String(r.claimMonth ?? ''),
    claimedMinor: Number(r.claimedMinor ?? 0),
    openMinor: Number(r.openMinor ?? 0),
    owedMinor: Number(r.owedMinor ?? 0),
    excessMinor: Number(r.excessWriteoffMinor ?? 0),
    accountNumber: Array.isArray(r.accountNumbers) ? String(r.accountNumbers[0]) : null,
    apart: transfer === undefined ? null : {
      debit: String(transfer.debitAccountNumber), credit: String(transfer.creditAccountNumber), amountMinor: Number(transfer.amountMinor ?? 0), reference: String(said?.rfReference ?? ''),
    },
    moves: (Array.isArray(r.moves) ? (r.moves as Record<string, unknown>[]) : []).map((m) => ({
      moveId: String(m.moveId), kind: String(m.kind), amountMinor: Number(m.amountMinor ?? 0), entryId: String(m.entryId ?? ''),
    })),
  };
}

/** A claim whose run was reversed holds 0.00: it is shown only while money still stands on it. */
export const isListed = (c: NetClaim): boolean => c.claimedMinor > 0 || c.owedMinor > 0 || c.excessMinor > 0 || (c.apart ?? null) !== null;

/** Reads the claims again and answers them, or null when that failed. */
export type ReadClaims = () => Promise<NetClaim[] | null>;

/**
 * The key of an act whose answer is still out, by what the act does (the reason and the date are how it is recorded, not
 * another act). It outlives the dialog and goes only once the engine has said the act is recorded.
 */
const openKeys = new Map<string, string>();
function keyOf(act: string): string {
  const key = openKeys.get(act) ?? newKey();
  openKeys.set(act, key);
  return key;
}

/** What a person can record here; `refunded` (the company owes the person) and `offset_by_run` are other acts. */
const KINDS = ['paid_in', 'provider_carried', 'written_off'] as const;
type SettleKind = (typeof KINDS)[number];

/** A credit on the advance account: a repayment's entry, or ONE line of a wage journal that took the claim off a pay. */
interface Credit {
  key: string;
  entryId: string;
  date: string;
  description: string;
  /** What of it no settlement has taken yet, as the engine says. */
  leftMinor: number;
  wageJournalPostId: string | null;
  journalLineId: string | null;
}

/** The entries a settlement can name. «None yet» is said only when they were really read. */
type Credits = { state: 'loading' | 'failed' | 'denied' } | { state: 'read'; list: Credit[] };

interface Preview {
  /** The open amount the engine judged it on; the confirm names it, so another one by then is refused. */
  openMinor: number;
  openAfterMinor: number;
  legs: { accountNumber: string; debitMinor: number; creditMinor: number }[];
  /** The date the write-off is booked on, as the engine will book it. */
  entryDate: string | null;
  /** The person's advances: the wage journal line may be the deduction of one of them (r5 critic N5). */
  advances: { advanceId: string; amountMinor: number; paidOn: string }[];
}

export function PayrollClaims({ claims, failed = false, onRead, onSettled }: {
  /** The month's claims, or null while they are unread or could not be read (`failed`). */
  claims: NetClaim[] | null;
  failed?: boolean;
  onRead: ReadClaims;
  onSettled: () => void;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canPost = useCan('post');
  const [names, setNames] = useState<Record<string, string>>({});
  const [settling, setSettling] = useState<NetClaim | null>(null);
  const [reading, setReading] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const closed = useRef(false);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('hr_employee_list', { workspaceId, includeArchived: true }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const list = (body as Record<string, unknown>).employees;
      setNames(
        Object.fromEntries(
          (Array.isArray(list) ? list : []).map((x) => {
            const e = x as Record<string, unknown>;
            return [String(e.id), `${String(e.firstName ?? '')} ${String(e.lastName ?? '')}`.trim()];
          }),
        ),
      );
    });
    return () => { live = false; };
  }, [client, workspaceId]);

  const read = useCallback(async () => {
    setReading(true);
    await onRead();
    setReading(false);
  }, [onRead]);

  const close = useCallback((settled: boolean) => {
    closed.current = true;
    setSettling(null);
    if (settled) onSettled();
    else void read();
  }, [onSettled, read]);

  // The button that opened the form may be gone once the claim is settled: the focus then stays with the claims.
  useEffect(() => {
    if (!closed.current || settling !== null || reading) return;
    closed.current = false;
    if (document.activeElement === null || document.activeElement === document.body) region.current?.focus();
  }, [settling, reading, claims]);

  const nameOf = (c: NetClaim) => names[c.employeeId] ?? c.employeeId;

  const apartOf = (c: NetClaim) => c.apart && (
    <Status kind="warn" label={t('netpay.claim.apart', { debit: c.apart.debit, credit: c.apart.credit, amount: chf(c.apart.amountMinor), reference: c.apart.reference })} />
  );

  const columns: DataTableColumn<NetClaim>[] = [
    { key: 'person', header: t('netpay.claim.col.person'), rowHeader: true, render: nameOf },
    { key: 'claimed', header: t('netpay.claim.col.claimed'), numeric: true, render: (c) => chf(c.claimedMinor) },
    { key: 'open', header: t('netpay.claim.col.open'), numeric: true, render: (c) => chf(c.openMinor) },
    {
      key: 'act',
      header: t('netpay.claim.settle'),
      headerHidden: true,
      align: 'end',
      render: (c) => {
        if (c.openMinor <= 0) {
          if (c.owedMinor <= 0 && c.excessMinor <= 0 && !c.apart) return <Status kind="success" label={t('netpay.claim.settled')} />;
          return (
            <span className="payroll-said">
              {c.owedMinor > 0 && <Status kind="warn" label={t('netpay.claim.owed', { amount: chf(c.owedMinor) })} />}
              {c.excessMinor > 0 && <Status kind="warn" label={t('netpay.claim.excess', { amount: chf(c.excessMinor) })} />}
              {apartOf(c)}
            </span>
          );
        }
        const words = t('netpay.claim.settle');
        const name = t('netpay.claim.settleFor', { name: nameOf(c) });
        if (canPost) {
          const settle = (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              aria-label={name}
              aria-disabled={reading || undefined}
              onClick={() => { if (!reading) setSettling(c); }}
            >
              {words}
            </button>
          );
          return c.apart ? <span className="payroll-said">{apartOf(c)}{settle}</span> : settle;
        }
        return (
          <Tooltip content={t('netpay.claim.locked')}>
            <button type="button" className="btn btn--secondary btn--sm" aria-label={name} aria-disabled="true">
              <LockGlyph size={16} /> {words}
            </button>
          </Tooltip>
        );
      },
    },
  ];

  const current = settling === null || claims === null ? null : (claims.find((c) => c.claimId === settling.claimId) ?? null);

  return (
    <div ref={region} tabIndex={-1} role="group" aria-label={t('netpay.claim.caption')} aria-busy={reading || undefined} className="payroll-step-body">
      {claims !== null ? (
        <DataTable columns={columns} rows={claims} rowKey={(c) => c.claimId} caption={t('netpay.claim.caption')} />
      ) : failed && settling === null ? (
        <ErrorBanner context="read" message={t('netpay.claim.unread')} onRetry={() => void read()} />
      ) : null}
      {settling !== null && (
        <SettleClaim
          key={settling.claimId}
          claimId={settling.claimId}
          month={settling.claimMonth}
          claim={current}
          unread={claims === null}
          name={nameOf(settling)}
          onRead={onRead}
          onClose={() => close(false)}
          onSettled={() => close(true)}
        />
      )}
    </div>
  );
}

/** An act whose answer never came: what it would have added to the claim, and what stood on it before. */
interface Unanswered {
  act: string;
  kind: SettleKind;
  amountMinor: number;
  entryId: string | null;
  before: ReadonlySet<string>;
}

function SettleClaim({ claimId, month, claim, unread, name, onRead, onClose, onSettled }: {
  claimId: string;
  month: string;
  /** The claim as last read, or null when it is gone or the claims are unread. */
  claim: NetClaim | null;
  unread: boolean;
  name: string;
  onRead: ReadClaims;
  onClose: () => void;
  onSettled: () => void;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const openMinor = claim?.openMinor ?? 0;

  const [kind, setKind] = useState<SettleKind>('paid_in');
  // Null until the person types one: the field then follows what is open and what the chosen entry still has.
  const [typed, setTyped] = useState<string | null>(null);
  const [creditKey, setCreditKey] = useState('');
  const [reason, setReason] = useState('');
  const [date, setDate] = useState<string | null>(() => bookToday());
  const [confirmed, setConfirmed] = useState(false);
  // The engine ties a repayment by its RF reference; without one it asks a person to confirm the payer.
  const [askPayer, setAskPayer] = useState(false);
  const [credits, setCredits] = useState<Credits>({ state: 'loading' });
  const [creditsRound, setCreditsRound] = useState(0);
  const [accountNames, setAccountNames] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [unanswered, setUnanswered] = useState<Unanswered | null>(null);
  const [recordedBefore, setRecordedBefore] = useState(false);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const form = useRef<HTMLDivElement>(null);
  const payer = useRef<HTMLInputElement>(null);

  const reset = () => { setPreview(null); setError(null); setRecordedBefore(false); };

  // An answer that arrives after the form was closed still reads the claims again, and closes nothing else.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // The engine's question for the payer is answered where it appears.
  useEffect(() => { if (askPayer) payer.current?.focus(); }, [askPayer]);
  // A refusal locks the act the focus sits on: it stays in the form.
  useEffect(() => { if (error !== null || recordedBefore) form.current?.focus(); }, [error, recordedBefore]);

  // The entries that credit the claim's account since the claim's month and that the engine still takes for this claim.
  const standsOn = claim?.accountNumber ?? null;
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    const give = (next: Credits) => { if (live) setCredits(next); };
    void (async () => {
      const [setting, accounts, handoffs] = await Promise.all([
        client.call('settings_get', { workspaceId, key: 'payroll.advance_account' }),
        client.call('list_accounts', { workspaceId }),
        client.call('list_payroll_handoffs', { workspaceId }),
      ]);
      const list = isErr(accounts.body) ? [] : (accounts.body as Record<string, unknown>).accounts;
      const chart = Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
      if (live) setAccountNames(Object.fromEntries(chart.map((a) => [String(a.number), String(a.name ?? '')])));
      for (const { body } of [setting, accounts, handoffs]) if (isErr(body)) { give(notRead(body)); return; }
      const number = standsOn ?? String((setting.body as { setting?: { value?: unknown } }).setting?.value ?? '');
      const account = chart.find((a) => String(a.number) === number);
      if (account === undefined) { give({ state: 'failed' }); return; }
      const id = String(account.id);
      const ledger = await client.call('general_ledger', {
        workspaceId,
        accountId: id,
        periodStart: `${month}-01`,
        periodEnd: `${Number(month.slice(0, 4)) + 1}-12-31`,
      });
      if (isErr(ledger.body)) { give(notRead(ledger.body)); return; }
      const posts = (handoffs.body as Record<string, unknown>).handoffs;
      const journalOf = new Map(
        (Array.isArray(posts) ? (posts as Record<string, unknown>[]) : [])
          .filter((p) => p.type === 'posting')
          .map((p) => [String(p.postedEntryId), String(p.id)]),
      );
      const raw = (ledger.body as Record<string, unknown>).lines;
      // One row per entry; a wage journal is then split into its own credit lines, because the act names one line.
      const byEntry = new Map<string, Credit>();
      for (const l of Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []) {
        const entryId = String(l.entryId);
        if (Number(l.creditMinor ?? 0) <= 0 || byEntry.has(entryId)) continue;
        byEntry.set(entryId, {
          key: entryId, entryId, leftMinor: 0,
          date: String(l.date ?? ''),
          description: String(l.description ?? ''),
          wageJournalPostId: journalOf.get(entryId) ?? null,
          journalLineId: null,
        });
      }
      const rows = await Promise.all([...byEntry.values()].map(async (c): Promise<Credit[] | Err> => {
        if (c.wageJournalPostId === null) return [c];
        const entry = await client.call('get_entry', { workspaceId, entryId: c.entryId });
        if (isErr(entry.body)) return entry.body;
        const lines = (entry.body as Record<string, unknown>).lines;
        return (Array.isArray(lines) ? (lines as Record<string, unknown>[]) : [])
          .filter((l) => l.account === id && Number(l.baseCredit ?? l.credit ?? 0) > 0)
          .map((l) => ({ ...c, key: String(l.id), journalLineId: String(l.id) }));
      }));
      // The engine judges each one with the act's own preview (nothing is written): what it would refuse for its own
      // sake (reversed, a reversal, used up, another record's entry) is not offered.
      const judged = await Promise.all(rows.flatMap((x) => (Array.isArray(x) ? x : [])).map(async (c): Promise<Credit | null | Err> => {
        const { body } = await client.call('payroll_claim_settle', {
          workspaceId, claimId, amountMinor: 1, idempotencyKey: newKey(),
          ...(c.wageJournalPostId === null
            ? { kind: 'paid_in', entryId: c.entryId }
            : { kind: 'provider_carried', wageJournalPostId: c.wageJournalPostId, journalLineId: c.journalLineId }),
        });
        if (isErr(body) && body.error !== 'claim_payer_unconfirmed') return body.error === 'entry_not_claim_credit' ? null : body;
        const said = (isErr(body) ? body : ((body as Record<string, unknown>).preview ?? {})) as Record<string, unknown>;
        const journal = said.wageJournal as Record<string, unknown> | undefined;
        return { ...c, leftMinor: Number(said.entryLeftMinor ?? journal?.lineLeftMinor ?? 0) };
      }));
      const refused = [...rows, ...judged].find((x): x is Err => x !== null && !Array.isArray(x) && 'ok' in x);
      if (refused !== undefined) { give(refused.error === 'claim_settled' ? { state: 'read', list: [] } : notRead(refused)); return; }
      give({ state: 'read', list: judged.filter((c): c is Credit => c !== null && !('ok' in c)) });
    })();
    return () => { live = false; };
  }, [client, workspaceId, claimId, month, standsOn, creditsRound]);

  const offered = useMemo(
    () => (credits.state === 'read' ? credits.list : []).filter((c) => (kind === 'provider_carried' ? c.wageJournalPostId !== null : c.wageJournalPostId === null)),
    [credits, kind],
  );
  const chosen = offered.find((c) => c.key === creditKey) ?? null;
  const amount = typed ?? (Math.min(chosen?.leftMinor ?? openMinor, openMinor) / 100).toFixed(2);
  const amountMinor = chfToRappen(amount);
  const needsPayer = kind === 'provider_carried' || (kind === 'paid_in' && askPayer);
  const needsReason = kind === 'written_off' || needsPayer;
  const ready =
    openMinor > 0 &&
    amountMinor !== null && amountMinor > 0 &&
    (kind === 'written_off' ? date !== null : chosen !== null) &&
    (!needsPayer || confirmed) &&
    (!needsReason || reason.trim() !== '');

  /** Reads the claims again; an act that got no answer and stands on the claim now is recorded: the form is done. */
  const readAgain = useCallback(async (open: Unanswered | null): Promise<'recorded' | 'read' | 'unread'> => {
    const fresh = await onRead();
    if (fresh === null) return 'unread';
    const moves = fresh.find((c) => c.claimId === claimId)?.moves ?? [];
    const recorded = open !== null && moves.some((m) =>
      !open.before.has(m.moveId) && m.kind === open.kind && m.amountMinor === open.amountMinor && (open.entryId === null || m.entryId === open.entryId));
    if (!recorded) return 'read';
    openKeys.delete(open.act);
    if (alive.current) onSettled();
    return 'recorded';
  }, [onRead, claimId, onSettled]);

  /** The act is in the books already: the form says so and stays, with the figures as they are; the next one is new. */
  const sayRecorded = useCallback(async (act: string) => {
    openKeys.delete(act);
    setPreview(null);
    await readAgain(null);
    setCreditsRound((n) => n + 1);
    setBusy(false);
    setRecordedBefore(true);
  }, [readAgain]);

  const send = useCallback(async (confirm: boolean) => {
    if (workspaceId === null || !ready || busy || amountMinor === null) return;
    setError(null);
    setRecordedBefore(false);
    setBusy(true);
    let which: Record<string, unknown> = { date };
    if (kind === 'paid_in') which = { entryId: chosen?.entryId };
    if (kind === 'provider_carried') which = { wageJournalPostId: chosen?.wageJournalPostId, journalLineId: chosen?.journalLineId };
    const act = JSON.stringify([workspaceId, claimId, kind, amountMinor, kind === 'written_off' ? null : chosen?.key]);
    const before = new Set((claim?.moves ?? []).map((m) => m.moveId));
    const { body } = await client.call('payroll_claim_settle', {
      workspaceId,
      claimId,
      kind,
      amountMinor,
      ...which,
      ...(needsPayer ? { payerConfirmed: true } : {}),
      ...(needsReason ? { reason: reason.trim() } : {}),
      ...(confirm ? { confirm: true, expectOpenMinor: preview?.openMinor } : {}),
      idempotencyKey: keyOf(act),
    });
    if (isErr(body)) {
      if (body.error === 'claim_payer_unconfirmed' && !needsPayer) { setBusy(false); setAskPayer(true); return; }
      // The engine spends a key only on an act it recorded: this one is, from a try whose answer never came.
      if (body.error === 'idempotency_key_conflict') { await sayRecorded(act); return; }
      const open: Unanswered | null = confirm && body.error === 'transport_error'
        ? { act, kind, amountMinor, entryId: kind === 'paid_in' ? (chosen?.entryId ?? null) : null, before }
        : null;
      // The refusal appears with the figures as they are now, never beside the old ones.
      setPreview(null);
      if ((await readAgain(open)) === 'recorded') return;
      setUnanswered(open);
      setCreditsRound((n) => n + 1);
      setBusy(false);
      setError(body);
      return;
    }
    if (confirm) {
      // The answer to an earlier try of this act, recorded before this form was filled in again.
      if (before.has(String((body as Record<string, unknown>).moveId))) { await sayRecorded(act); return; }
      openKeys.delete(act);
      await onRead();
      if (alive.current) onSettled();
      return;
    }
    const p = ((body as Record<string, unknown>).preview ?? {}) as Record<string, unknown>;
    const openNow = Number(p.openMinor ?? 0);
    if (openNow !== openMinor) {
      // Something else settled or re-opened the claim: title and list follow, the amount stays the previewed one.
      setTyped(amount);
      if ((await onRead()) === null) { setPreview(null); setBusy(false); return; }
    }
    setBusy(false);
    setPreview({
      openMinor: openNow,
      openAfterMinor: Number(p.openAfterMinor ?? 0),
      entryDate: typeof p.entryDate === 'string' ? p.entryDate : null,
      legs: (Array.isArray(p.posting) ? (p.posting as Record<string, unknown>[]) : []).map((l) => ({
        accountNumber: String(l.accountNumber ?? ''),
        debitMinor: Number(l.debitMinor ?? 0),
        creditMinor: Number(l.creditMinor ?? 0),
      })),
      advances: (Array.isArray(p.advancesOfPerson) ? (p.advancesOfPerson as Record<string, unknown>[]) : []).map((a) => ({
        advanceId: String(a.advanceId),
        amountMinor: Number(a.amountMinor ?? 0),
        paidOn: String(a.paidOn ?? ''),
      })),
    });
  }, [workspaceId, ready, busy, kind, chosen, client, claimId, claim, openMinor, amount, amountMinor, date, needsPayer, needsReason, reason, preview, readAgain, sayRecorded, onRead, onSettled]);

  const recheck = async () => {
    setBusy(true);
    const now = await readAgain(unanswered);
    if (now === 'recorded') return;
    setBusy(false);
    if (now === 'read') setCreditsRound((n) => n + 1);
  };

  const shown = preview !== null && (kind !== 'written_off' || preview.entryDate === date);
  const lost = error?.error === 'transport_error' && unanswered !== null;

  const legColumns: DataTableColumn<Preview['legs'][number]>[] = [
    { key: 'account', header: t('settle.col.account'), rowHeader: true, render: (l) => `${l.accountNumber} ${accountNames[l.accountNumber] ?? ''}`.trim() },
    { key: 'debit', header: t('settle.col.debit'), numeric: true, render: (l) => (l.debitMinor > 0 ? chf(l.debitMinor) : '') },
    { key: 'credit', header: t('settle.col.credit'), numeric: true, render: (l) => (l.creditMinor > 0 ? chf(l.creditMinor) : '') },
  ];

  return (
    <Modal
      open
      onClose={onClose}
      title={claim === null ? t('netpay.claim.titleUnread', { name }) : t('netpay.claim.title', { name, amount: chf(openMinor) })}
      closeLabel={t('settle.close')}
      footer={
        <>
          {/* While a call runs the pressed button keeps the focus: it is locked, not removed from the tab order. */}
          <button type="button" className="btn btn--secondary" disabled={!ready} aria-disabled={busy || undefined} onClick={() => void send(false)}>
            {t('settle.preview')}
          </button>
          {/* Only a write-off posts; the other two name an entry that is booked already. */}
          <button
            type="button"
            className={kind === 'written_off' ? 'btn btn--accent' : 'btn btn--primary'}
            data-money-commit={kind === 'written_off' ? 'payroll_claim_settle' : undefined}
            disabled={!ready || !shown}
            aria-disabled={busy || undefined}
            onClick={() => { if (shown) void send(true); }}
          >
            {t('netpay.claim.settle')}
          </button>
        </>
      }
    >
      <div className="form-stack" ref={form} tabIndex={-1} role="group" aria-label={t('netpay.claim.settle')} aria-busy={busy || undefined}>
        {error !== null && !(lost && unread) && (
          <ErrorBanner error={error} message={refusalText(t, error, { own: 'netpay.claim.err', keys: lost ? { transport_error: 'netpay.claim.notRecorded' } : {} })} />
        )}
        {unread && <ErrorBanner context="read" message={t(lost ? 'netpay.claim.unknown' : 'netpay.claim.unread')} onRetry={() => void recheck()} />}
        {recordedBefore && <p className="hr-hint" role="status"><Status kind="success" label={t('netpay.claim.recordedBefore')} /></p>}
        {openMinor > 0 && (
          <>
            <Field label={t('netpay.claim.how')}>
              <Select
                value={kind}
                onChange={(v) => { setKind(v as SettleKind); setCreditKey(''); setAskPayer(false); setConfirmed(false); setTyped(null); reset(); }}
                options={KINDS.map((k) => ({ value: k, label: t(`netpay.claim.kind.${k}`) }))}
                ariaLabel={t('netpay.claim.how')}
              />
            </Field>
            {kind !== 'written_off' && (
              <Field label={t('settle.entry')}>
                <Select
                  value={creditKey}
                  onChange={(v) => { setCreditKey(v); setAskPayer(false); setConfirmed(false); setTyped(null); reset(); }}
                  options={offered.map((c) => ({ value: c.key, label: `${formatCalendar(c.date)} ${c.description}`, hint: chf(c.leftMinor) }))}
                  placeholder={credits.state !== 'read' ? t(`netpay.claim.credits.${credits.state}`) : offered.length === 0 ? t(`netpay.claim.noEntry.${kind}`) : ''}
                  disabled={offered.length === 0}
                  ariaLabel={t('settle.entry')}
                />
              </Field>
            )}
            {kind !== 'written_off' && credits.state === 'failed' && (
              <IconButton icon="refresh" small context={t('settle.entry')} onClick={() => { setCredits({ state: 'loading' }); setCreditsRound((n) => n + 1); }} />
            )}
            {/* A typed date counts when the field is left, often by a click on a button below: nothing moves then, and
                only a preview of the date in the field can be booked (`shown`). */}
            {kind === 'written_off' && (
              <Field label={t('settle.col.date')}>
                <DateField draft value={date} onChange={setDate} ariaLabel={t('settle.col.date')} />
              </Field>
            )}
            <Field label={t('settle.amount.amountMinor')}>
              <input className="field t-num" inputMode="decimal" value={amount} onChange={(e) => { setTyped(e.target.value); reset(); }} aria-label={t('settle.amount.amountMinor')} />
            </Field>
            {needsPayer && (
              <label className="payroll-check">
                <input ref={payer} type="checkbox" checked={confirmed} onChange={(e) => { setConfirmed(e.target.checked); reset(); }} />
                <span>{t(`netpay.claim.confirm.${kind}`, { name })}</span>
              </label>
            )}
            {needsReason && (
              <Field label={t('netpay.claim.reason')}>
                <input className="field" value={reason} onChange={(e) => { setReason(e.target.value); reset(); }} aria-label={t('netpay.claim.reason')} />
              </Field>
            )}
          </>
        )}
        {preview !== null && (
          <>
            {preview.legs.length > 0 && <DataTable columns={legColumns} rows={preview.legs} rowKey={(l) => l.accountNumber} caption={t('settle.legs')} />}
            <dl className="payroll-recon">
              {preview.advances.map((a) => (
                <div key={a.advanceId}><dt>{t('netpay.claim.advance', { date: formatCalendar(a.paidOn) })}</dt><dd className="t-num">{chf(a.amountMinor)}</dd></div>
              ))}
              <div><dt>{t('netpay.claim.openAfter')}</dt><dd className="t-num">{chf(preview.openAfterMinor)}</dd></div>
            </dl>
            <ConsequenceLine verb="payroll_claim_settle" />
          </>
        )}
      </div>
    </Modal>
  );
}

const notRead = (refusal: Err): Credits => ({ state: refusal.error === 'permission_denied' ? 'denied' : 'failed' });

export default PayrollClaims;
