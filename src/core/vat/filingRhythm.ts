/**
 * A07 US-A07.18 (vat-freq): how often a book files, when the ESTV granted something else than the method's own rhythm.
 *
 * MWSTG Art. 35 Abs. 1: quarterly, half-yearly under Saldosteuersatz. Abs. 1bis (in force since 01.01.2025), "auf Antrag der
 * steuerpflichtigen Person": monthly "bei regelmässigem Vorsteuerüberschuss", annual "bei einem Umsatz von nicht mehr als
 * 5 005 000 Franken pro Jahr aus steuerbaren Leistungen". Annual is open to every method (MWST-Info 15 Ziff. 2.1); monthly
 * is no length a Saldo return may have (eCH-0217 v2.0.0 Kap. 7.3: six months, or one year with a Bewilligung).
 *
 * TILL RECORDS WHAT WAS GRANTED AND DECIDES NOTHING. Whether the conditions hold (turnover, three years on time, the wait
 * before a second time) is the ESTV's to say, in its own records. What is refused here is only what would leave a day
 * without a return, or in two of them:
 *  - an annual return starts on 1 January and covers a whole Steuerperiode (Art. 35a Abs. 2 and 4);
 *  - a monthly one starts, and ends, with a calendar quarter. No source found names a start day for it, so this is TILL's
 *    own limit: any other day would cut a quarter that is filed whole;
 *  - nothing changes from a day on which a period was already filed.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { VAT_FILING_RHYTHMS, filingPeriodLabelOf, filingRhythmOn, type RhythmRow, type VatFilingRhythm } from './filingCalendar.js';
import { judgedWrite } from './judgedWrite.js';
import { isRealIsoDay } from './dueDate.js';
import { methodOn } from './saldoGenerations.js';
import { taxedByFlatRate } from './flatRate.js';

export { VAT_FILING_RHYTHM_SCHEMA_SQL } from './filingRhythmSchema.js';

/** MWSTG Art. 35 Abs. 1bis and Art. 35a, inserted by the BG of 16.06.2023, in force since this day. */
export const VAT_RHYTHM_FIRST_DAY = '2025-01-01';

/** The recorded rhythm as a plan: its changes in the order of their days, each one different from what stood before it. */
type Plan = readonly RhythmRow[];

const stateOn = (plan: Plan, day: string): VatFilingRhythm => plan.filter((c) => c.validFrom <= day).at(-1)?.rhythm ?? 'statutory';
const samePlan = (a: Plan, b: Plan): boolean => JSON.stringify(a) === JSON.stringify(b);

function planOf(ctx: WorkspaceContext): Plan {
  const days = ctx.store.db
    .prepare('SELECT DISTINCT valid_from AS day FROM vat_filing_rhythm WHERE workspace_id = ? ORDER BY valid_from')
    .all(ctx.workspaceId) as { day: string }[];
  const plan: RhythmRow[] = [];
  for (const { day } of days) {
    const rhythm = filingRhythmOn(ctx, day)?.rhythm ?? 'statutory';
    if (rhythm !== (plan.at(-1)?.rhythm ?? 'statutory')) plan.push({ validFrom: day, rhythm });
  }
  return plan;
}

interface Change extends RhythmRow {
  /** The first day of a recorded change this one takes the place of. */
  readonly replaces?: string;
}

/**
 * The plan after `change`. It holds until the next recorded change, so the others stay. One that changes nothing any more goes,
 * and so does one that would leave a year inside itself (Art. 35a Abs. 2: at least one whole Steuerperiode).
 */
function planAfter(plan: Plan, change: Change): Result<{ plan: Plan }> {
  if (change.replaces !== undefined && !plan.some((c) => c.validFrom === change.replaces)) return err('not_found', { replaces: change.replaces });
  const day = change.validFrom;
  const next: RhythmRow[] = [];
  const last = (): VatFilingRhythm => next.at(-1)?.rhythm ?? 'statutory';
  const rows = [...plan.filter((c) => c.validFrom !== change.replaces && c.validFrom !== day), { validFrom: day, rhythm: change.rhythm }];
  for (const row of rows.sort((x, y) => (x.validFrom < y.validFrom ? -1 : 1))) {
    const cuts = last() === 'annual' && !row.validFrom.endsWith('-01-01');
    if (cuts && row.validFrom === day) return err('invalid_input', { field: 'validFrom', reason: 'cuts_annual_period', rhythm: 'annual' });
    if (!cuts && row.rhythm !== last()) next.push({ validFrom: row.validFrom, rhythm: row.rhythm });
  }
  return ok({ plan: next });
}

/** The first day on which two plans differ, or null. */
function firstDifference(a: Plan, b: Plan): string | null {
  const days = [...new Set([...a, ...b].map((c) => c.validFrom))].sort();
  return days.find((day) => stateOn(a, day) !== stateOn(b, day)) ?? null;
}

/** Whether `change` can be recorded, and the plan it leaves. The one judge, for the write and for the days a surface offers. */
function judge(ctx: WorkspaceContext, plan: Plan, change: Change): Result<{ plan: Plan; from: string | null }> {
  const { rhythm, validFrom } = change;
  if (validFrom < VAT_RHYTHM_FIRST_DAY) return err('invalid_input', { field: 'validFrom', reason: 'before_2025', earliest: VAT_RHYTHM_FIRST_DAY });
  if (!/-(01|04|07|10)-01$/.test(validFrom)) return err('invalid_input', { field: 'validFrom', reason: 'quarter_start' });
  if (rhythm === 'annual' && !validFrom.endsWith('-01-01')) return err('invalid_input', { field: 'validFrom', reason: 'year_start' });
  const method = methodOn(ctx, validFrom).method;
  if (method !== 'effektiv' && !taxedByFlatRate(method)) return err('needs_vat_config', { method });
  if (rhythm === 'monthly' && taxedByFlatRate(method)) return err('rhythm_not_for_method', { rhythm, method, validFrom });
  const after = planAfter(plan, change);
  if (!after.ok) return after;
  const from = firstDifference(plan, after.plan);
  // A return that was filed keeps its period (a settlement stands on a filed one, so it is covered too).
  const filed = lastFiled(ctx);
  if (from !== null && filed !== null && filed.month >= from.slice(0, 7)) return err('period_filed', { period: filed.label, validFrom: from });
  return ok({ plan: after.plan, from });
}

/** The change that takes the step from `before` to `after` back EXACTLY, or null. Tried on the plan, never guessed. */
function wayBack(ctx: WorkspaceContext, before: Plan, after: Plan, day: string): Change | null {
  const rows = [{ validFrom: day, rhythm: stateOn(before, day) }, ...before];
  for (const change of [...rows, ...rows.map((row) => ({ ...row, replaces: day }))]) {
    const back = judge(ctx, after, change);
    if (back.ok && samePlan(back.plan, before)) return change;
  }
  return null;
}

/** What the settings show: the rhythm of today, every change recorded for a later day, and the days each rhythm can start on. */
export function filingRhythmReport(
  ctx: WorkspaceContext,
  today: string,
): { filingRhythm: { rhythm: VatFilingRhythm; validFrom: string | null }; comingFilingRhythms: RhythmRow[]; filingRhythmStarts: Record<VatFilingRhythm, string[]> } {
  const plan = planOf(ctx);
  // Saldo files no months, so a monthly row recorded before the change of method says nothing there (as in `rhythmLabels`).
  const said = (day: string): VatFilingRhythm => {
    const rhythm = stateOn(plan, day);
    return rhythm === 'monthly' && taxedByFlatRate(methodOn(ctx, day).method) ? 'statutory' : rhythm;
  };
  const rhythm = said(today);
  const coming: RhythmRow[] = [];
  for (const { validFrom } of plan.filter((c) => c.validFrom > today)) {
    if (said(validFrom) !== (coming.at(-1)?.rhythm ?? rhythm)) coming.push({ validFrom, rhythm: said(validFrom) });
  }
  const current = plan.filter((c) => c.validFrom <= today).at(-1);
  const filed = lastFiled(ctx);
  const year = Number(today.slice(0, 4));
  const days = [year - 1, year, year + 1].flatMap((y) => ['01', '04', '07', '10'].map((m) => `${y}-${m}-01`)).filter((day) => filed === null || day.slice(0, 7) > filed.month);
  // The dialog moves the next change, so its days are judged as that. A day that would change nothing is only named for the rhythm of today.
  const starts = (wanted: VatFilingRhythm): string[] =>
    days.filter((validFrom) => {
      const r = judge(ctx, plan, { rhythm: wanted, validFrom, ...(coming[0] === undefined ? {} : { replaces: coming[0].validFrom }) });
      return r.ok && (r.from !== null || wanted === rhythm || (validFrom === coming[0]?.validFrom && wanted === coming[0].rhythm));
    });
  return {
    filingRhythm: { rhythm, validFrom: current?.rhythm === rhythm ? current.validFrom : null },
    comingFilingRhythms: coming,
    filingRhythmStarts: { statutory: starts('statutory'), monthly: starts('monthly'), annual: starts('annual') },
  };
}

/** The last period a VAT return was filed for: marked as filed, or handed in by the word of a person on its checklist. */
function lastFiled(ctx: WorkspaceContext): { month: string; label: string } | null {
  const sealed = ctx.store.db
    .prepare("SELECT MAX(period) AS month FROM period_lock WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed'")
    .get(ctx.workspaceId) as { month: string | null };
  const said = ctx.store.db
    .prepare(
      `SELECT substr(r.period_end, 1, 7) AS month, r.period_label AS label FROM checklist_run r JOIN checklist_run_item i ON i.run_id = r.id AND i.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.template_id = 'vat_period' AND r.status <> 'abandoned' AND i.item_id = 'eportal_filed' AND i.status = 'done'
        ORDER BY month DESC LIMIT 1`,
    )
    .get(ctx.workspaceId) as { month: string; label: string } | undefined;
  if (said !== undefined && (sealed.month === null || said.month > sealed.month)) return said;
  return sealed.month === null ? null : { month: sealed.month, label: filingPeriodLabelOf(ctx, `${sealed.month}-01`) };
}

export interface VatFilingRhythmInput {
  rhythm: unknown;
  validFrom: unknown;
  /** The first day of a recorded change this one takes the place of: what stood before it holds again from that day. */
  replaces?: unknown;
  idempotencyKey: unknown;
}

/** Record the rhythm the book files in from a day on. */
export function recordFilingRhythm(ctx: WorkspaceContext, input: VatFilingRhythmInput): Result {
  const key = input?.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'vat_filing_rhythm_set');
  if (replayed !== undefined) return replayed;
  const rhythm = input.rhythm as VatFilingRhythm;
  if (!VAT_FILING_RHYTHMS.includes(rhythm)) return err('invalid_input', { field: 'rhythm', expected: [...VAT_FILING_RHYTHMS] });
  const validFrom = input.validFrom;
  if (!isRealIsoDay(validFrom)) return err('invalid_input', { field: 'validFrom', expected: 'YYYY-MM-DD' });
  const replaces = input.replaces ?? undefined;
  if (replaces !== undefined && !isRealIsoDay(replaces)) return err('invalid_input', { field: 'replaces', expected: 'YYYY-MM-DD' });
  return judgedWrite(ctx, key, 'vat_filing_rhythm_set', () => {
    const before = planOf(ctx);
    const judged = judge(ctx, before, { rhythm, validFrom, ...(replaces === undefined ? {} : { replaces }) });
    if (!judged.ok) return judged;
    const { plan, from } = judged;
    if (from === null) return ok({ rhythm, validFrom, changed: false, dropped: [], undo: null });
    // The rows from the first day that differs on: the latest record of a day speaks, so the plan is written out from there.
    const at = ctx.clock.now();
    for (const row of [{ validFrom: from, rhythm: stateOn(plan, from) }, ...plan.filter((c) => c.validFrom > from)]) {
      const id = ctx.ids.next('vatrhythm');
      ctx.store.db
        .prepare('INSERT INTO vat_filing_rhythm (id, workspace_id, valid_from, rhythm, idempotency_key, actor, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, row.validFrom, row.rhythm, key, ctx.actor, at);
      ctx.audit.record({ entityKind: 'vat_filing_rhythm', entityId: id, action: 'create', actor: ctx.actor, at });
    }
    // What went with it, the replaced change aside: said, so that nobody loses one unseen.
    const dropped = before.filter((c) => c.validFrom !== replaces && !plan.some((p) => p.validFrom === c.validFrom && p.rhythm === c.rhythm));
    return ok({ rhythm, validFrom, changed: true, dropped, undo: wayBack(ctx, before, plan, validFrom) });
  });
}
