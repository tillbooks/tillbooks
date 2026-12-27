/**
 * A03, period locks (§H-PERIOD). This spec CREATES and MANAGES the locks; A02 HONOURS them through the
 * `PeriodPort` seam.
 *
 * A soft close is a reversible guardrail (a freelancer stops accidentally editing settled books). A
 * hard lock is a legal seal: a filed MWST period (A07, `reason='vat_filed'`) or a closed fiscal year
 * (`reason='year_close'`) refuses casual reopening (`hard_lock_sealed`). `assertPeriodOpen` resolves a
 * date to its month and its fiscal year and blocks a post into either if locked.
 *
 * Every write here takes an `idempotency_key` (§H-IDEMPOTENT) and is gated by the `manage_periods`
 * capability (pre-RBAC: the permissive stub grants it; A24 formalises owner/Treuhänder only). Unlocking
 * a hard lock additionally needs `unlock_period`.
 */

import type { SqliteStore } from '../store/sqlite-store.js';
import type { WorkspaceContext } from '../context.js';
import type { PeriodPort } from '../ports.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';

/** D327 (A03 §3a): what a filed VAT return locks. `closing_entries`: what touches VAT. `all`: every booking. */
export const VAT_FILED_LOCK_KEY = 'periods.vat_filed_lock';

/** `period_lock.kind`, single-sourced (§H-ENUM). A third kind would break assertPeriodOpen's semantics. */
export const PERIOD_LOCK_KINDS: ReadonlySet<string> = new Set(['soft', 'hard']);

/**
 * Hard locks carrying one of these reasons are legally final (a filed return, a closed year) and cannot
 * be casually reopened (`hard_lock_sealed`). Single-sourced so A07's filing flow and the year-close
 * agree with `unlockPeriod` on exactly what "sealed" means.
 */
export const SEALED_LOCK_REASONS: ReadonlySet<string> = new Set(['vat_filed', 'year_close']);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;

export interface PeriodDeps {
  store: SqliteStore;
  workspaceId: string;
}

/**
 * The fiscal year a date belongs to, as a `YYYY` label = the calendar year in which the fiscal year
 * STARTS. With `fiscalYearStart='01-01'` this is just the calendar year; with `'04-01'`, 2027-02 falls
 * in fiscal year 2026 (Apr 2026 .. Mar 2027). `MM-DD` strings compare correctly lexicographically
 * because both are zero-padded.
 */
export function fiscalYearOf(date: string, fiscalYearStart: string): string {
  const year = Number(date.slice(0, 4));
  const monthDay = date.slice(5); // 'MM-DD'
  return String(monthDay >= fiscalYearStart ? year : year - 1);
}

export function fiscalYearStartOf(deps: PeriodDeps): string {
  const row = deps.store.db
    .prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?')
    .get(deps.workspaceId) as { fiscal_year_start: string } | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

/**
 * The guard A02 calls before every post (except the year-close's own sealing entry, source='close').
 * A date is blocked if its month OR its fiscal year carries any lock. The more specific (month) lock is
 * reported when both match.
 *
 * ONE LOCK LETS SOMETHING THROUGH (D327, the owner's decision of 23.12.2026): a month sealed by a FILED VAT RETURN and
 * by nothing else takes a booking that touches no VAT, while `periods.vat_filed_lock` is `closing_entries`. Nothing
 * else about a lock changes: a person's own lock on that month (`ownLockUnder`), a lock on its fiscal year, soft or
 * hard, and the year's seal each refuse as they always did. `booking.touchesVat` is decided by `postEntry` from the
 * lines (`vatTouch.ts`); without `booking` the question is whether the day can take ANY booking.
 *
 * The refusal names `nextOpenDate`, the first later day the same booking could take.
 */
export function assertPeriodOpen(deps: PeriodDeps, date: string, booking?: { readonly touchesVat: boolean }): Result {
  const month = date.slice(0, 7); // 'YYYY-MM'
  const fiscalYear = fiscalYearOf(date, fiscalYearStartOf(deps));
  const locks = deps.store.db
    .prepare(
      `SELECT period, kind, locked_at, locked_by, reason, own_kind, own_reason
         FROM period_lock WHERE workspace_id = ? AND period IN (?, ?) ORDER BY period DESC`,
    )
    .all(deps.workspaceId, month, fiscalYear) as LockRow[];
  const refusal = refusalOf(deps, locks, booking);
  if (refusal === null) return ok();
  return err('period_locked', { ...refusal, nextOpenDate: nextOpenDate(deps, date, booking) });
}

type LockRefusal = { readonly period: string; readonly kind: string; readonly reason: string | null; readonly vatFiled?: true };

/** What the locks over one day (its month's first, then its fiscal year's) say to a booking: the one that refuses, or null. */
function refusalOf(deps: PeriodDeps, locks: readonly LockRow[], booking: { readonly touchesVat: boolean } | undefined): LockRefusal | null {
  // A year_close HARD seal is the strongest legal seal and must be reported whenever it applies, even
  // when the month carries its OWN lock. It cannot be found by "highest period wins": SQLite BINARY
  // collation makes the year label 'YYYY' sort BELOW the month label 'YYYY-MM' (the year is a prefix of
  // the month), so `ORDER BY period DESC LIMIT 1` returned the MONTH row and hid the seal. postEntry's
  // close-relaxation reads `reason`, so a masked seal let a source='close' entry post INTO an
  // already year-close-sealed year, the one thing that guard's comment swears it never does. Surface the
  // seal explicitly; otherwise report the most specific (highest period, ORDER BY DESC) lock, as before.
  const lock = locks.find((l) => l.kind === 'hard' && l.reason === 'year_close') ?? locks[0];
  if (lock === undefined) return null;
  // `reason` lets a caller distinguish a year-close seal from a soft/filing lock: the source='close'
  // sealing entry (postEntry) may post over the latter but never into an already year-close-sealed year.
  const refusal: LockRefusal = { period: lock.period, kind: lock.kind, reason: lock.reason };
  if (booking?.touchesVat === true || lock.reason === 'year_close' || !locks.some(isVatFiled)) return refusal;
  if (vatFiledLockOf(deps) !== 'closing_entries') return refusal;
  // Every lock that applies has to be a filed return with nothing under it; the first other one is the one that
  // refuses, and the one the caller is told, because it is the one a person can lift.
  for (const l of locks) {
    if (!isVatFiled(l)) return { period: l.period, kind: l.kind, reason: l.reason };
    const own = ownLockUnder(deps, l);
    if (own !== null) return { period: l.period, kind: own.kind, reason: own.reason, vatFiled: true };
  }
  return null;
}

/**
 * The first day from `date` on that the period locks let THIS booking take, over every lock that follows (act-locked-year): the
 * same question `assertPeriodOpen` answers for one day, so a filed month that takes a booking without VAT is offered to one. A
 * locked year ends where the company's next business year starts, not at New Year.
 */
export function nextOpenDate(deps: PeriodDeps, date: string, booking?: { readonly touchesVat: boolean }): string {
  const start = fiscalYearStartOf(deps);
  const rows = deps.store.db
    .prepare('SELECT period, kind, locked_at, locked_by, reason, own_kind, own_reason FROM period_lock WHERE workspace_id = ?')
    .all(deps.workspaceId) as LockRow[];
  const byPeriod = new Map(rows.map((l) => [l.period, l]));
  let day = date;
  // Every round leaves the refusing period behind for good, so it ends after as many rounds as there are locks.
  for (;;) {
    const over = [byPeriod.get(day.slice(0, 7)), byPeriod.get(fiscalYearOf(day, start))].filter((l) => l !== undefined);
    const refusal = refusalOf(deps, over, booking);
    if (refusal === null) return day;
    const [year, month] = refusal.period.split('-').map(Number) as [number, number | undefined];
    if (month === undefined) day = firstDayOf(year + 1, start);
    else day = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  }
}

/** The day a business year starts; one that starts on 29.02. starts on 01.03. in a year without that day. */
export const firstDayOf = (year: number, start: string): string => (start === '02-29' && new Date(Date.UTC(year, 1, 29)).getUTCMonth() !== 1 ? `${year}-03-01` : `${year}-${start}`);

const isVatFiled = (l: Pick<LockRow, 'kind' | 'reason'>): boolean => l.kind === 'hard' && l.reason === 'vat_filed';

/** The setting, read off the store and the workspace alone: a period port is built before a context exists. */
function vatFiledLockOf(deps: PeriodDeps): string {
  return getSetting<string>(deps as unknown as WorkspaceContext, VAT_FILED_LOCK_KEY);
}

/** A person's own lock on a month whose VAT return is filed. */
export type OwnPeriodLock = { readonly kind: 'soft' | 'hard'; readonly reason: string | null };

/**
 * The lock a person holds on a filed month UNDER the filing, or null.
 *
 * `period_lock` keeps one row per period, and the filing takes that row over. A month somebody had closed before the
 * return went out must not open again because it did, so the filing keeps the earlier lock beside its own
 * (`own_kind`, `own_reason`), and a lock set afterwards lands there too. A row filed before the columns existed holds
 * NULL: the audit log then says whether the month had been locked before (each lock written or strengthened since the
 * last unlock is one `lock` row, and the filing is the last of them). It does not say soft or hard, so such a lock reads
 * as hard, the stricter of the two.
 */
function ownLockUnder(deps: PeriodDeps, l: LockRow): OwnPeriodLock | null {
  if (!isVatFiled(l) || l.own_kind === 'none') return null;
  if (l.own_kind !== null) return { kind: l.own_kind === 'soft' ? 'soft' : 'hard', reason: l.own_reason };
  const { n } = deps.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM audit_log
        WHERE workspace_id = @ws AND entity_kind = 'period_lock' AND entity_id = @period AND action = 'lock'
          AND rowid > COALESCE((SELECT MAX(rowid) FROM audit_log
                WHERE workspace_id = @ws AND entity_kind = 'period_lock' AND entity_id = @period AND action = 'unlock'), 0)`,
    )
    .get({ ws: deps.workspaceId, period: l.period }) as { n: number };
  return n > 1 ? { kind: 'hard', reason: null } : null;
}

/** Write or clear (`null`) the person's own lock under a filing. The filing itself stays as it is. */
function setOwnLock(ctx: WorkspaceContext, period: string, own: OwnPeriodLock | null): void {
  ctx.store.db
    .prepare('UPDATE period_lock SET own_kind = ?, own_reason = ? WHERE workspace_id = ? AND period = ?')
    .run(own?.kind ?? 'none', own?.reason ?? null, ctx.workspaceId, period);
  ctx.audit.record({ entityKind: 'period_lock', entityId: period, action: own === null ? 'unlock' : 'lock', actor: ctx.actor, at: ctx.clock.now() });
}

/** The real `PeriodPort` (A03). `allPeriodsOpen` (ports.ts) is the Phase-1 stub this replaces. */
export function makePeriodPort(deps: PeriodDeps): PeriodPort {
  return { assertOpen: (date, booking) => assertPeriodOpen(deps, date, booking) };
}

interface LockRow {
  period: string;
  kind: string;
  locked_at: string;
  locked_by: string | null;
  reason: string | null;
  own_kind: string | null;
  own_reason: string | null;
}

function existingLock(deps: PeriodDeps, period: string): LockRow | undefined {
  return deps.store.db
    .prepare('SELECT period, kind, locked_at, locked_by, reason, own_kind, own_reason FROM period_lock WHERE workspace_id = ? AND period = ?')
    .get(deps.workspaceId, period) as LockRow | undefined;
}

function writeLock(ctx: WorkspaceContext, period: string, kind: string, reason: string | null, vatReductionsLine: string | null = null): void {
  ctx.store.db
    .prepare(
      `INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason, own_kind, vat_reductions_line)
       VALUES (?, ?, ?, ?, ?, ?, 'none', ?)`,
    )
    .run(ctx.workspaceId, period, kind, ctx.clock.now(), ctx.actor, reason, vatReductionsLine);
  ctx.audit.record({ entityKind: 'period_lock', entityId: period, action: 'lock', actor: ctx.actor, at: ctx.clock.now() });
}

function clearLock(ctx: WorkspaceContext, period: string): void {
  ctx.store.db.prepare('DELETE FROM period_lock WHERE workspace_id = ? AND period = ?').run(ctx.workspaceId, period);
  ctx.audit.record({ entityKind: 'period_lock', entityId: period, action: 'unlock', actor: ctx.actor, at: ctx.clock.now() });
}

/**
 * Strengthen an existing lock (soft -> hard) in place, e.g. a filing/year seal over a soft-closed month. A filing keeps
 * the lock it takes the row from (`under`), so the month stays as shut as the person had left it (`ownLockUnder`).
 */
function upgradeLock(ctx: WorkspaceContext, period: string, kind: string, reason: string | null, under?: LockRow, vatReductionsLine: string | null = null): void {
  ctx.store.db
    .prepare('UPDATE period_lock SET kind = ?, reason = ?, locked_at = ?, locked_by = ?, own_kind = ?, own_reason = ?, vat_reductions_line = ? WHERE workspace_id = ? AND period = ?')
    .run(kind, reason, ctx.clock.now(), ctx.actor, under?.kind ?? 'none', under?.reason ?? null, vatReductionsLine, ctx.workspaceId, period);
  ctx.audit.record({ entityKind: 'period_lock', entityId: period, action: 'lock', actor: ctx.actor, at: ctx.clock.now() });
}

/** Soft-close a month (`YYYY-MM`). Idempotent: an already-locked month is a no-op success. */
export function softCloseMonth(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!MONTH_RE.test(input.period)) return err('invalid_period', { period: input.period, expected: 'YYYY-MM' });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'close_month', () => {
    const existing = existingLock(ctx, input.period);
    if (existing === undefined) writeLock(ctx, input.period, 'soft', null);
    // A filed month still takes the bookings that touch no VAT (D327): closing it closes those out too.
    else if (isVatFiled(existing) && ownLockUnder(ctx, existing) === null) setOwnLock(ctx, input.period, { kind: 'soft', reason: null });
    return ok({ period: input.period, kind: 'soft' });
  });
}

/** Reopen a soft-closed month. A hard-sealed month refuses (`hard_lock_sealed`). */
export function reopenMonth(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!MONTH_RE.test(input.period)) return err('invalid_period', { period: input.period, expected: 'YYYY-MM' });

  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => reopenLocked(ctx, input));
}

function reopenLocked(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  // Replay a completed reopen before the state-dependent seal guard (§H-IDEMPOTENT), so retrying an
  // already-succeeded reopen returns its result even if the month was hard-sealed in the meantime.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'reopen_month');
  if (replayed !== undefined) return replayed;

  const lock = existingLock(ctx, input.period);
  // A filed month a person had soft-closed: their own lock comes off, the filing stays (D327).
  const own = lock === undefined ? null : ownLockUnder(ctx, lock);
  if (lock !== undefined && lock.kind === 'hard' && own?.kind !== 'soft') return err('hard_lock_sealed', { period: input.period });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'reopen_month', () => {
    if (own !== null) {
      setOwnLock(ctx, input.period, null);
      return ok({ period: input.period, stillLocked: { kind: 'hard', reason: 'vat_filed' } });
    }
    if (existingLock(ctx, input.period) !== undefined) clearLock(ctx, input.period);
    return ok({ period: input.period });
  });
}

/**
 * Lock a period (`YYYY-MM` or `YYYY`), hard or soft: the PUBLIC `lock_period` verb. A hard lock over an
 * existing soft lock UPGRADES it; a same-or-weaker request over an existing lock is a no-op. Either way
 * the result reports the ACTUAL resulting state (never a claimed `kind` the row does not hold).
 *
 * THE SEAL REASONS ARE NOT A CALLER'S TO WRITE (critic R4-1 on cl-periods, D152, 04.10.2026). A hard
 * lock carrying a `SEALED_LOCK_REASONS` reason IS the seal every reader trusts: `yearSealedOf`,
 * `hardCloseYear`'s already-closed check, the `seal_on_year` probe, `unlockPeriod`'s
 * `hard_lock_sealed`, A07's filed-period reads. Stored from a wire input it sealed a year with no P&L
 * sweep and no G22 run guard, permanently (nothing unlocks a seal), and from an automation rule
 * unattended. So this verb refuses those reasons with `reserved_lock_reason`; the two acts that
 * really seal write them through their own paths (`hardCloseYear` directly, A07's filing through
 * `lockPeriodSealed`), which no registry handler hands a wire input. Ordinary soft and hard locks, with
 * any other reason, stay exactly as they were, automatable included.
 */
export function lockPeriod(
  ctx: WorkspaceContext,
  input: { period: string; kind: string; reason?: string; idempotencyKey: string },
): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.reason === 'string' && SEALED_LOCK_REASONS.has(input.reason)) {
    return err('reserved_lock_reason', { reason: input.reason, reserved: [...SEALED_LOCK_REASONS] });
  }
  return writePeriodLock(ctx, input);
}

/**
 * ENGINE-INTERNAL: write a hard lock carrying a seal reason. A07's `vat_mark_filed` is its one caller
 * (a filed MWST period); the year seal is written by `hardCloseYear` inside its own transaction. Not a
 * registry verb and never handed a wire input: `lock_period` refuses these reasons.
 *
 * A SEAL IS WRITTEN, NEVER ASSUMED (critic R5-1/R5-2 on cl-periods, D152, 04.10.2026). It used to share
 * `writePeriodLock`, whose same-or-weaker rule turned a seal over an ordinary hard lock (Review's
 * "Periode sperren", reason null or `treuhaender_review`) into a no-op that still answered ok, and it
 * shared the `lock_period` idempotency scope, so a public `lock_period` that used the filing's derived
 * per-month key first was replayed in place of the seal. Now:
 *  - any existing lock that is not already a seal (soft, or hard with another or no reason) is
 *    UPGRADED to hard plus the seal reason, the way `hardCloseYear` upserts the year seal; an existing
 *    seal is left as it stands;
 *  - the idempotency scope is its own (`lock_period_sealed`), which no public verb writes;
 *  - the answer is the lock the period ACTUALLY holds after the write, read back from the row.
 */
export function lockPeriodSealed(
  ctx: WorkspaceContext,
  input: {
    period: string;
    reason: 'vat_filed' | 'year_close';
    idempotencyKey: string;
    /** How the filed return showed its Entgeltsminderungen (A07 §15), kept on the seal. A standing seal keeps its own. */
    vatReductionsLine?: string;
  },
): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!MONTH_RE.test(input.period) && !YEAR_RE.test(input.period)) {
    return err('invalid_period', { period: input.period, expected: 'YYYY-MM or YYYY' });
  }
  if (!SEALED_LOCK_REASONS.has(input.reason)) return err('invalid_input', { field: 'reason' });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, SEALED_LOCK_IDEMPOTENCY_SCOPE, () => {
    const existing = existingLock(ctx, input.period);
    let upgraded = false;
    if (existing === undefined) {
      writeLock(ctx, input.period, 'hard', input.reason, input.vatReductionsLine ?? null);
    } else if (!(existing.kind === 'hard' && existing.reason !== null && SEALED_LOCK_REASONS.has(existing.reason))) {
      upgradeLock(ctx, input.period, 'hard', input.reason, existing, input.vatReductionsLine ?? null);
      upgraded = true;
    }
    const held = existingLock(ctx, input.period) as LockRow;
    return ok({ period: input.period, kind: held.kind, reason: held.reason, ...(upgraded ? { upgraded: true } : {}) });
  });
}

/** The idempotency scope of the internal seal writer: its own, so no public verb can pre-claim a key. */
export const SEALED_LOCK_IDEMPOTENCY_SCOPE = 'lock_period_sealed';

function writePeriodLock(
  ctx: WorkspaceContext,
  input: { period: string; kind: string; reason?: string; idempotencyKey: string },
): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!MONTH_RE.test(input.period) && !YEAR_RE.test(input.period)) {
    return err('invalid_period', { period: input.period, expected: 'YYYY-MM or YYYY' });
  }
  if (!PERIOD_LOCK_KINDS.has(input.kind)) return err('invalid_kind', { kind: input.kind });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'lock_period', () => {
    const existing = existingLock(ctx, input.period);
    if (existing === undefined) {
      writeLock(ctx, input.period, input.kind, input.reason ?? null);
      return ok({ period: input.period, kind: input.kind, reason: input.reason ?? null });
    }
    if (existing.kind === 'soft' && input.kind === 'hard') {
      upgradeLock(ctx, input.period, 'hard', input.reason ?? null);
      return ok({ period: input.period, kind: 'hard', reason: input.reason ?? null, upgraded: true });
    }
    if (isVatFiled(existing)) {
      // A filed month still takes the bookings that touch no VAT (D327): a person's lock over it closes those out, kept
      // beside the filing. Same rule as above, soft to hard only.
      const own = ownLockUnder(ctx, existing);
      if (own === null || (own.kind === 'soft' && input.kind === 'hard')) {
        setOwnLock(ctx, input.period, { kind: input.kind === 'soft' ? 'soft' : 'hard', reason: input.reason ?? null });
      }
      return ok({ period: input.period, kind: existing.kind, reason: existing.reason, ownLock: ownLockUnder(ctx, existingLock(ctx, input.period) as LockRow) });
    }
    // Same-or-weaker request over an existing lock: no-op, but report the real current state so a
    // caller can never be told a seal was applied when it was not.
    return ok({ period: input.period, kind: existing.kind, reason: existing.reason });
  });
}

/**
 * Unlock a period. A soft lock clears freely; an unsealed manual hard lock needs the `unlock_period`
 * capability; a filing/year seal refuses (`hard_lock_sealed`). Unlocking a period with no lock is a
 * no-op success.
 */
export function unlockPeriod(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // D156 critic F1: the schema requires the period; without one the unlock answered ok on nothing.
  if (typeof input.period !== 'string' || input.period.length === 0) {
    return err('invalid_input', { field: 'period' });
  }

  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => unlockLocked(ctx, input));
}

function unlockLocked(ctx: WorkspaceContext, input: { period: string; idempotencyKey: string }): Result {
  // Replay a completed unlock before the state-dependent seal/capability guards (§H-IDEMPOTENT): after a
  // successful unlock the lock is gone, so a retry must replay the stored result, not re-evaluate guards.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'unlock_period');
  if (replayed !== undefined) return replayed;

  const lock = existingLock(ctx, input.period);
  if (lock === undefined) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'unlock_period', () =>
      ok({ period: input.period }),
    );
  }
  const own = ownLockUnder(ctx, lock);
  if (lock.kind === 'hard') {
    // A person's own lock under a filing comes off; the filing itself never does (D327).
    if (own === null && lock.reason !== null && SEALED_LOCK_REASONS.has(lock.reason)) {
      return err('hard_lock_sealed', { period: input.period, reason: lock.reason });
    }
  }
  if ((own ?? lock).kind === 'hard') {
    const canUnlock = ctx.capabilities.assert('unlock_period');
    if (!canUnlock.ok) return canUnlock;
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'unlock_period', () => {
    if (own !== null) {
      setOwnLock(ctx, input.period, null);
      return ok({ period: input.period, stillLocked: { kind: lock.kind, reason: lock.reason } });
    }
    clearLock(ctx, input.period);
    return ok({ period: input.period });
  });
}

/** One row of the period-lock read model, as `list_period_locks` sends it. */
export type PeriodLockRow = {
  readonly period: string;
  readonly kind: string;
  readonly lockedAt: string;
  // NULLABLE, because the column is. A lock written by a system path (the year-close, a VAT filing)
  // can carry no actor, and a declaration that promised a `string` here would be the declared-payload
  // mechanism telling the Studio a lie with a straight face.
  readonly lockedBy: string | null;
  readonly reason: string | null;
  /**
   * D327: on a month with a filed VAT return, the lock a person holds on it as well, or null. Null there means the month
   * takes bookings that touch no VAT (while `periods.vat_filed_lock` is `closing_entries`). Always null on other rows.
   */
  readonly ownLock: OwnPeriodLock | null;
};

/**
 * What `list_period_locks` sends back: the locks, and NOTHING else.
 *
 * Named and declared because two fields the Studio read off this response have never existed.
 * `Periods.tsx` gated its soft-close control on `body.canManage !== false` and its hard-lock UNLOCK
 * control on `body.canUnlock !== false`, and `grep -rn canManage src/` finds nothing at all: this
 * verb answers `ok({ locks })` and always has. An absent field made both expressions
 * `undefined !== false`, so both gates stood open in every build that ever shipped. The engine's only
 * `canUnlock` is a local `const` inside `unlockPeriod`, three functions up, which is how a name can
 * look answered while nothing answers it.
 *
 * Declaring the payload is what turns that read into TS2339 at the Studio call site. It is the same
 * closure that caught `canPost` on `list_journal` an hour earlier, and the same defect family: "the
 * Studio assumed a shape the engine never sends".
 */
export type ListPeriodLocksOk = {
  readonly locks: readonly PeriodLockRow[];
};

/** All locks for the workspace (read model, P5). */
export function listPeriodLocks(ctx: WorkspaceContext): Result<ListPeriodLocksOk> {
  const rows = ctx.store.db
    .prepare('SELECT period, kind, locked_at, locked_by, reason, own_kind, own_reason FROM period_lock WHERE workspace_id = ? ORDER BY period')
    .all(ctx.workspaceId) as LockRow[];
  // The type argument is the pin: with it, this literal is judged against `ListPeriodLocksOk`, so a
  // renamed or dropped field is an error HERE rather than an `undefined` in the grid.
  return ok<ListPeriodLocksOk>({
    locks: rows.map((r) => ({
      period: r.period,
      kind: r.kind,
      lockedAt: r.locked_at,
      lockedBy: r.locked_by,
      reason: r.reason,
      ownLock: ownLockUnder(ctx, r),
    })),
  });
}
