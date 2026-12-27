/**
 * `vat_mark_paid` (owner, 23.12.2026: «Yes, one click»): a person, or an agent's approved proposal, says that a MWST period is
 * paid. The statement is a row of `vat_paid_mark` and a line in the audit trail; it books nothing and moves no filed figure. What stands
 * is read in `./paidWords.ts`: a word ends when it is taken back or when the booking it names is reversed, and nothing else ends it.
 *
 * Any ended period can be marked, filed in TILL or not (an old system's too). At most one word speaks per period.
 * `older`: the same said for older periods in one statement, each with its row. A booking the statement
 * names is named for all of them, so its reversal ends them all. One that is marked already keeps its word.
 * A word speaks for its months: after another rhythm the periods of today are marked by it too, after another method it counts as the sum it
 * stated (`paidCover`). Marking the rest then writes a row for every period of today the old word held, so the new words speak for all its months.
 * `paid: false` takes back what is said about this one period; `takeBack` a whole statement, whatever of it still stands.
 * §H-TENANT on every query; §H-IDEMPOTENT: the key replays the stored answer, a key for another request refuses. Judged under the write lock.
 */
import type { WorkspaceContext } from '../context.js';
import { describeActor } from '../checklists/runs.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { bookToday } from '../time/day.js';
import { listVatPeriods, monthsOfVatPeriod } from './abrechnung.js';
import { VAT_DUE_EXTENSION_REASON_MAX } from './dueExtension.js';
import { VAT_PERIOD_LABEL_EXPECTED } from './filingCalendar.js';
import { netOfReturn, paidCover, paidWords, periodsOfYear, standingWords, unpaidPeriods, wordsOn } from './paidWords.js';
import type { EndedPeriod, PaidWord } from './paidWords.js';

export interface VatMarkPaidInput {
  period: unknown;
  paid?: unknown;
  entryId?: unknown;
  older?: unknown;
  takeBack?: unknown;
  reason?: unknown;
  idempotencyKey: unknown;
}

const TOOL = 'vat_mark_paid';
const OLDER_MAX = 200;

/** What the reads and the verb say about one period's payment: what somebody said, never what TILL thinks. */
function paymentOf(ctx: WorkspaceContext, p: EndedPeriod, words: ReadonlyMap<string, PaidWord>, unpaid: readonly EndedPeriod[], today: string): Record<string, unknown> {
  const cover = paidCover(ctx, words, p);
  const said = (w: PaidWord) => ({ statementId: w.statementId, entryId: w.entryId, netMinor: w.netMinor, reason: w.reason, by: w.by, who: describeActor(ctx, w.by), at: w.at });
  const own = cover.marked ? cover.words.find((w) => w.label === p.label) : undefined;
  return {
    marked: cover.marked,
    // The question stands on a filed period of these books; one not filed here can be marked all the same.
    asks: !cover.marked && p.filed && unpaid.some((u) => u.label === p.label),
    canMark: p.periodEnd < today,
    statement: own === undefined ? null : said(own),
    ...(own !== undefined || cover.words.length === 0 ? {} : { saidFor: cover.words.map((w) => ({ period: w.label, ...said(w) })) }),
    // Something is said to be paid already: only the rest is still asked for.
    ...(cover.restMinor === undefined ? {} : { restMinor: cover.restMinor }),
    olderUnmarked: unpaid.filter((u) => u.filed && u.periodEnd < p.periodStart).map((u) => u.label),
  };
}

/** `vat_periods`, with `withPaid` what somebody said about the payment of each period beside it. */
export function vatPeriodsWithPaid(ctx: WorkspaceContext, input: { year?: string; withPaid?: unknown }): Result {
  if (input.withPaid !== undefined && typeof input.withPaid !== 'boolean') return err('invalid_input', { field: 'withPaid', expected: 'boolean' });
  const listed = listVatPeriods(ctx, input);
  if (!listed.ok || input.withPaid !== true) return listed;
  const [words, unpaid, today] = [paidWords(ctx), unpaidPeriods(ctx), bookToday(ctx)];
  return ok({ ...listed, periods: (listed.periods as EndedPeriod[]).map((p) => ({ ...p, payment: paymentOf(ctx, p, words, unpaid, today) })) });
}

function periodOf(ctx: WorkspaceContext, label: string): EndedPeriod | undefined {
  return periodsOfYear(ctx, Number(label.slice(0, 4))).find((p) => p.label === label);
}

interface NewMark {
  label: string;
  method?: string;
  action: 'paid' | 'withdrawn';
  entryId?: string | null;
  netMinor?: number | null;
  saidWith?: string;
  withdraws?: string;
}

/** One row and one line in the audit trail. */
function writeMark(ctx: WorkspaceContext, said: { key: string; request: string; reason: string | null; now: string }, m: NewMark): string {
  const id = ctx.ids.next('vatpaid');
  ctx.store.db
    .prepare(
      `INSERT INTO vat_paid_mark (id, workspace_id, period_label, vat_method, action, entry_id, net_minor, reason, said_with, withdraws, request, idempotency_key, actor, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, m.label, m.method ?? null, m.action, m.entryId ?? null, m.netMinor ?? null, said.reason, m.saidWith ?? null, m.withdraws ?? null, said.request, said.key, ctx.actor, said.now);
  ctx.audit.record({ entityKind: 'vat_paid_mark', entityId: m.label, action: m.action === 'paid' ? 'update' : 'archive', actor: ctx.actor, at: said.now });
  return id;
}

/**
 * The words that go when somebody says a period is NOT paid, chosen by the result (`docs/planning/vat-not-paid-design.md`): those on the whole of
 * it (its own, a longer one) where that alone leaves it unmarked, and else also every word inside it. Then no word touches it any more.
 */
function wordsToTakeBack(ctx: WorkspaceContext, label: string, standing: readonly PaidWord[]): PaidWord[] {
  const months = monthsOfVatPeriod(label) as string[];
  const monthsOf = (w: PaidWord): string[] => monthsOfVatPeriod(w.label) ?? [];
  const whole = standing.filter((w) => months.every((m) => monthsOf(w).includes(m)));
  if (wordsOn(paidWords(ctx, standing), label).whole !== null) {
    const left = paidWords(ctx, standing.filter((w) => !whole.includes(w)));
    const period = periodOf(ctx, label);
    // A label that is no period of today (another rhythm since) is judged by its months alone.
    if (!(period === undefined ? wordsOn(left, label).full : paidCover(ctx, left, period).marked)) return whole;
  }
  return standing.filter((w) => whole.includes(w) || monthsOf(w).every((m) => months.includes(m)));
}

/** The table holds one row per key and label. The first withdrawn word of a label keeps the caller's key, a further one gets a key nobody used. */
function furtherKey(ctx: WorkspaceContext, wanted: string, label: string): string {
  const taken = ctx.store.db.prepare('SELECT 1 FROM vat_paid_mark WHERE workspace_id = ? AND idempotency_key = ? AND period_label = ?');
  let key = wanted;
  while (taken.get(ctx.workspaceId, key, label) !== undefined) key += '#';
  return key;
}

export function markVatPaid(ctx: WorkspaceContext, input: VatMarkPaidInput): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const label = typeof input.period === 'string' ? input.period : '';
  if (monthsOfVatPeriod(label) === null) return err('invalid_period', { field: 'period', expected: `${VAT_PERIOD_LABEL_EXPECTED}, from 1995` });
  if (input.paid !== undefined && typeof input.paid !== 'boolean') return err('invalid_input', { field: 'paid', expected: 'boolean' });
  for (const field of ['entryId', 'takeBack'] as const) {
    const v = input[field];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v === '')) return err('invalid_input', { field, expected: 'string' });
  }
  const entryId = (input.entryId as string | null | undefined) ?? null;
  const takeBack = (input.takeBack as string | null | undefined) ?? null;
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason', expected: 'string' });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (reason !== null && reason.length > VAT_DUE_EXTENSION_REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: VAT_DUE_EXTENSION_REASON_MAX });
  const older = input.older ?? [];
  if (!Array.isArray(older) || older.length > OLDER_MAX || older.some((l) => typeof l !== 'string' || monthsOfVatPeriod(l) === null) || new Set(older).size !== older.length)
    return err('invalid_input', { field: 'older', expected: `at most ${OLDER_MAX} different period labels` });
  const others = [...(older as string[])].sort();
  const back = takeBack !== null || input.paid === false;
  if (back && (entryId !== null || others.length > 0)) return err('invalid_input', { field: entryId !== null ? 'entryId' : 'older', hint: 'only with «paid»: taking a word back says nothing new' });
  if (takeBack !== null && input.paid !== undefined) return err('invalid_input', { field: 'takeBack', hint: 'takeBack withdraws a whole statement, paid: false the word of this period: send one of them' });

  const request = JSON.stringify({ period: label, paid: !back, entryId, older: others, takeBack, reason });
  return ctx.store.tx(() => {
    const used = ctx.store.db.prepare('SELECT request FROM vat_paid_mark WHERE workspace_id = ? AND idempotency_key = ? LIMIT 1').get(ctx.workspaceId, key) as { request: string } | undefined;
    if (used !== undefined && used.request !== request) return err('idempotency_key_conflict', { idempotencyKey: key, reason: 'this key already recorded another statement; a retry must repeat the same request' });
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, TOOL);
    if (replayed !== undefined) return replayed;
    // The key of a further row (`furtherKey`): no caller's statement, so nothing to replay.
    if (used !== undefined) return err('idempotency_key_conflict', { idempotencyKey: key, reason: 'this key already stands on a row of another statement' });

    const said = { key, request, reason, now: ctx.clock.now() };
    const words = paidWords(ctx);
    const answer = (statementId: string, others: string[]): Result => {
      const p = periodOf(ctx, label);
      return ok({ period: label, statementId, older: others, payment: p === undefined ? null : paymentOf(ctx, p, paidWords(ctx), unpaidPeriods(ctx), bookToday(ctx)) });
    };

    if (back) {
      const standing = standingWords(ctx);
      let gone: PaidWord[];
      if (takeBack === null) {
        gone = wordsToTakeBack(ctx, label, standing);
        if (gone.length === 0) return err('not_marked', { period: label });
      } else {
        const known = ctx.store.db
          .prepare("SELECT 1 FROM vat_paid_mark WHERE workspace_id = ? AND id = ? AND period_label = ? AND action = 'paid' AND said_with IS NULL")
          .get(ctx.workspaceId, takeBack, label);
        if (known === undefined) return err('statement_not_found', { field: 'takeBack', statementId: takeBack, period: label });
        gone = standing.filter((w) => w.statementId === takeBack);
        if (gone.length === 0) return err('already_taken_back', { statementId: takeBack, period: label });
      }
      return ctx.store.rememberIdempotent(ctx.workspaceId, key, TOOL, () => {
        const ids = gone.map((w, i) =>
          writeMark(ctx, { ...said, key: gone.findIndex((g) => g.label === w.label) === i ? key : furtherKey(ctx, `${key}#${w.id}`, w.label) }, { label: w.label, ...(w.method === null ? {} : { method: w.method }), action: 'withdrawn', withdraws: w.id }),
        );
        return answer(ids[0] as string, [...new Set(gone.map((w) => w.label))].filter((l) => l !== label).sort());
      });
    }

    const today = bookToday(ctx);
    const period = periodOf(ctx, label);
    const unknown = 'vat_periods lists no such period: the year has no MWST method, or another one';
    if (period === undefined) return err('not_a_filing_period', { period: label, reason: unknown });
    if (period.periodEnd >= today) return err('period_not_ended', { period: label, periodEnd: period.periodEnd });
    const { marked, words: speaking, settles = [] } = paidCover(ctx, words, period);
    if (marked) return err('already_marked', { period: label, saidFor: speaking.map((w) => w.label), statementId: speaking[0]!.statementId, at: speaking[0]!.at });
    if (entryId !== null) {
      const { db } = ctx.store;
      const entry = db.prepare("SELECT 1 FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'posted'").get(ctx.workspaceId, entryId);
      if (entry === undefined) return err('entry_not_found', { field: 'entryId', entryId });
      const reversed = db.prepare("SELECT 1 FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted'").get(ctx.workspaceId, entryId);
      if (reversed !== undefined) return err('entry_not_standing', { field: 'entryId', entryId, reason: 'this booking was reversed: name the one that replaced it, or none' });
    }
    const also: EndedPeriod[] = [...settles];
    for (const l of others) {
      const o = periodOf(ctx, l);
      if (o === undefined) return err('not_a_filing_period', { field: 'older', period: l, reason: unknown });
      if (o.periodEnd >= period.periodStart) return err('invalid_input', { field: 'older', period: l, hint: 'older holds periods that ended before this one' });
      const cover = paidCover(ctx, words, o);
      if (!cover.marked) also.push(...[...(cover.settles ?? []), o].filter((x) => !also.some((y) => y.label === x.label)));
    }
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, TOOL, () => {
      const id = writeMark(ctx, said, { label, method: period.method, action: 'paid', entryId, netMinor: netOfReturn(ctx, period).netMinor });
      for (const o of also) writeMark(ctx, said, { label: o.label, method: o.method, action: 'paid', entryId, netMinor: netOfReturn(ctx, o).netMinor, saidWith: id });
      return answer(id, also.map((o) => o.label));
    });
  });
}
