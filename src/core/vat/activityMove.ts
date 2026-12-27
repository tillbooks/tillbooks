/**
 * V5 of the VAT benchmark (A06 US-A06.8): an entry that takes turnover off the revenue account of one flat-rate activity and puts it
 * on the account of another, without a VAT code. The return taxes an activity by its coded lines, so such a move changes the ledger
 * and not the tax. Judged on the lines after the VAT gate stamped them, and only for an entry somebody wrote (`post_entry`):
 * an accrual, a loss, a transfer inside one activity or between two of the same rate moves nothing the return taxes otherwise.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { generationOn, methodOn } from './saldoGenerations.js';
import { taxedByFlatRate } from './flatRate.js';

export const ACTIVITY_MOVE_KEY = 'vat.activity_move_without_code';
const REASON_MAX = 500;

export interface ActivityMoveSide {
  activityId: string;
  name: string;
  rateBp: number;
  accountNumbers: string[];
  amountMinor: number;
}

export interface ActivityMove {
  from: ActivityMoveSide[];
  to: ActivityMoveSide[];
}

interface MovedLine {
  account: string;
  debit: number;
  credit: number;
  baseDebit: number;
  baseCredit: number;
  taxCode: string | null;
  taxBase: number | null;
  taxAmount: number | null;
  supplyDate: string | null;
  costCenter: string | null;
  project: string | null;
  partner: string | null;
}

/** The move the uncoded lines of an entry make, or null: the activities they take turnover from, and the ones of another rate they give it to. */
export function activityMoveOf(ctx: WorkspaceContext, date: string, lines: readonly MovedLine[]): ActivityMove | null {
  const open = lines.filter((l) => l.taxCode === null);
  if (!open.some((l) => l.debit > 0) || !open.some((l) => l.credit > 0)) return null;
  if (!taxedByFlatRate(methodOn(ctx, date).method)) return null;
  const activities = generationOn(ctx, date)?.activities ?? [];
  if (activities.length < 2) return null;
  const sides = activities.flatMap((a) => {
    const own = open.filter((l) => a.accounts.some((x) => x.accountId === l.account));
    const net = own.reduce((n, l) => n + l.baseCredit - l.baseDebit, 0);
    if (net === 0) return [];
    const touched = new Set(own.map((l) => l.account));
    return [{ position: a.position, net, side: { activityId: a.activityId, name: a.name, rateBp: a.rateBp, accountNumbers: a.accounts.filter((x) => touched.has(x.accountId)).map((x) => x.number), amountMinor: Math.abs(net) } }];
  });
  // Two activities under one approved rate stand in one Ziffer: a move between them changes no figure.
  const byPosition = new Map<number, number>();
  for (const s of sides) byPosition.set(s.position, (byPosition.get(s.position) ?? 0) + s.net);
  const nets = [...byPosition.values()];
  if (!nets.some((n) => n < 0) || !nets.some((n) => n > 0)) return null;
  const moved = sides.filter((s) => byPosition.get(s.position) !== 0);
  return { from: moved.filter((s) => s.net < 0).map((s) => s.side), to: moved.filter((s) => s.net > 0).map((s) => s.side) };
}

/** The codes the turnover of the accounts a move leaves was booked with, under the approval of that day, the largest sum first. */
function codesOfTurnover(ctx: WorkspaceContext, date: string, move: ActivityMove): string[] {
  const from = generationOn(ctx, date)?.validFrom ?? date;
  const numbers = move.from.flatMap((s) => s.accountNumbers);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.tax_code AS code FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
         JOIN tax_code t ON t.workspace_id = e.workspace_id AND t.code = l.tax_code AND t.active = 1
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND a.number IN (${numbers.map(() => '?').join(', ')})
        GROUP BY l.tax_code HAVING SUM(l.credit_minor - l.debit_minor) > 0
        ORDER BY SUM(l.credit_minor - l.debit_minor) DESC, l.tax_code`,
    )
    .all(ctx.workspaceId, from, ...numbers) as { code: string }[];
  return rows.map((r) => r.code);
}

export type MoveJudgement = { move: ActivityMove; reason: string | null } | { refused: Err } | null;

/**
 * `vat.activity_move_without_code`: `ask` (default) refuses the move and answers the same entry with its code; `accept` books it.
 * `activityMove: 'untaxed'` books this one, on the record. `taggedPasses` says whether the coded entry would book as it stands.
 */
export function judgeActivityMove<L extends MovedLine>(
  ctx: WorkspaceContext,
  input: { date: string; activityMove?: unknown; overrideReason?: unknown; lines: readonly { taxAmount?: unknown }[] },
  lines: readonly L[],
  taggedPasses: (code: string, tag: (line: L) => boolean) => boolean,
): MoveJudgement {
  if (input.activityMove !== undefined && input.activityMove !== null && input.activityMove !== 'untaxed') {
    return { refused: err('invalid_input', { field: 'activityMove', allowed: ['untaxed'] }) };
  }
  const move = activityMoveOf(ctx, input.date, lines);
  if (move === null) return null;
  if (input.activityMove === 'untaxed') {
    const reason = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
    if (reason.length > REASON_MAX) return { refused: err('invalid_input', { field: 'overrideReason', reason: `overrideReason is at most ${REASON_MAX} characters` }) };
    return { move, reason: reason === '' ? null : reason };
  }
  if (getSetting<string>(ctx, ACTIVITY_MOVE_KEY) === 'accept') return null;
  const accounts = new Set((generationOn(ctx, input.date)?.activities ?? []).filter((a) => [...move.from, ...move.to].some((s) => s.activityId === a.activityId)).flatMap((a) => a.accounts.map((x) => x.accountId)));
  const tag = (l: L): boolean => l.taxCode === null && accounts.has(l.account);
  const taxCodes = codesOfTurnover(ctx, input.date, move);
  // More than one code: which turnover is moved is the caller's to say, so none is filled in.
  const code = taxCodes.length === 1 ? (taxCodes[0] as string) : null;
  // A tax the caller stated goes back as stated; one the engine worked out is worked out again.
  const stated = (i: number): boolean => typeof input.lines[i]?.taxAmount === 'number';
  const tagged =
    code !== null && taggedPasses(code, tag)
      ? lines.map((l, i) => ({
          account: l.account,
          ...(l.debit > 0 ? { debit: l.debit } : { credit: l.credit }),
          ...(tag(l) ? { taxCode: code } : l.taxCode !== null ? { taxCode: l.taxCode, ...(l.taxAmount !== null && stated(i) ? { taxBase: l.taxBase ?? 0, taxAmount: l.taxAmount } : {}) } : {}),
          ...(l.supplyDate !== null ? { supplyDate: l.supplyDate } : {}),
          ...(l.costCenter !== null ? { costCenter: l.costCenter } : {}),
          ...(l.project !== null ? { project: l.project } : {}),
          ...(l.partner !== null ? { partner: l.partner } : {}),
        }))
      : null;
  return {
    refused: err('activity_move_needs_code', {
      date: input.date,
      ...move,
      taxCodes,
      tagged,
      ...(tagged === null ? { taggedMissing: taxCodes.length === 0 ? 'no_code_on_account' : taxCodes.length > 1 ? 'several_codes' : 'vat_lines_needed' } : {}),
      setting: ACTIVITY_MOVE_KEY,
      hint: "put the VAT code of the moved turnover on both lines (tagged is that entry when one code fits), with supplyDate when the turnover belongs to an earlier day; or send activityMove: 'untaxed' when the entry moves no turnover",
    }),
  };
}

/** Keep, with the entry, that this move was booked without a code on purpose. Runs inside the posting's transaction. */
export function recordActivityMove(ctx: WorkspaceContext, entryId: string, kept: { move: ActivityMove; reason: string | null }): void {
  const at = ctx.clock.now();
  ctx.store.db
    .prepare('INSERT INTO vat_activity_move (entry_id, workspace_id, moves, reason, actor, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(entryId, ctx.workspaceId, JSON.stringify(kept.move), kept.reason, ctx.actor ?? null, at);
  ctx.audit.record({ entityKind: 'journal_entry', entityId: entryId, action: 'activity_move_untaxed', actor: ctx.actor, at });
}
