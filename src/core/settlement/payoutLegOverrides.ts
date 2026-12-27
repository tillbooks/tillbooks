/**
 * UI pilot unit 2 (owner, 21.11.2026; D172 per-call override): A PAYOUT PART ON ANOTHER ACCOUNT.
 *
 * A processor payout's bank line books with all its parts (`payoutBreakdown.ts`): each member of the line's MWST
 * period is one leg on the account the booking template names, with the VAT the feed states. A person (or an
 * approved agent) may book ONE such part on another ACCOUNT through
 * `book_bank_line { target: { kind: 'accounts', legs, settlement: { ..., overrides: [{ leg, accountId, reason? }] } } }`.
 *
 * THE SCOPE (the coordinator's narrowing, 22.11.2026, after three code critics and a paper critic on a VAT re-cut):
 * ONE audited account override, no VAT machinery. The part's VAT code and the VAT the processor states stand: a
 * `taxCode` in an override refuses `payout_tax_code_fixed`. Changing a part's VAT code waits for the owner's
 * decisions (the provenance of the stated VAT, the Saldo Tätigkeit, the form line sets).
 *
 *  - THE AMOUNTS AND THE VAT NEVER CHANGE. The plan is re-planned and checked against `planSha256` and the legs the
 *    caller saw BEFORE any override is applied (`bookPayoutBreakdown`). An override names a leg by its index and
 *    carries no amount; the part's net line (the first of the lines the plan put into the entry for it,
 *    `legSlotOf`) moves to the new account with its code and stated VAT, and its VAT line stays where it was.
 *  - REFUSALS, each naming `target.settlement.overrides[i]`: `invalid_input` (the shape: no accountId, a duplicate
 *    leg, a reason over 500 characters), `payout_tax_code_fixed` (a taxCode), `payout_leg_unknown`,
 *    `payout_leg_not_overridable` (the clearing leg; the bank leg is never a leg of the plan), `invalid_account`
 *    with reason `no_such_account` (another workspace's account included) | `bank_ledger` | `clearing_account` |
 *    `vat_account`, `account_archived`, `input_vat_not_deductible` (a part whose kept code is an input code, moved
 *    onto an equity or private account, class 28, where the kept code would deduct VAT), and under the Saldo method
 *    `saldo_activity_changes` (a turnover part moved onto an account of another Tätigkeit, or of none).
 *  - A part moved onto the Debitoren or Kreditoren account books and warns `control_account_leg` (`bankBooking.ts`).
 *  - AN OVERRIDE THAT CHANGES NOTHING (the plan's own account) is no override: not applied, not recorded.
 *  - THE REASON defaults to the edit ("Konto geändert in der Bankzeile"); `recordLegOverrides` writes one append-only
 *    row per applied override (`settlement_payout_leg_override`) in the booking's transaction.
 *
 * Pure reads apart from `recordLegOverrides`; §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import type { LineInput } from '../ledger/postEntry.js';
import { keepMoved, legSlotOf } from './payoutBreakdown.js';
import type { PayoutPlan } from './payoutBreakdown.js';
import { VAT_ACCOUNT_NUMBERS } from '../banking/bankStandards.js';
import { generationOn, methodOn } from '../vat/saldoGenerations.js';
import { taxedByFlatRate } from '../vat/flatRate.js';

/** One override as the caller states it: the leg's index in the plan's legs, and the account to book it on. */
export interface PayoutLegOverrideInput {
  leg: number;
  /** The account to book the part on (an id; the transport resolves a number). */
  accountId: string;
  /** Why (at most 500 characters). Absent or blank: the edit itself, in words. */
  reason?: string;
}

/** One override as it was booked: what the plan said and what the entry books, for the answer and the record. */
export interface AppliedLegOverride {
  leg: number;
  eventId: string;
  /** The part's gross in the line's direction (the plan's `amountMinor` reading of its lines): never changed. */
  grossMinor: number;
  /** The code and the VAT are the plan's on both sides: an override moves the account only. */
  from: { accountId: string; taxCode: string | null; taxAmountMinor: number };
  to: { accountId: string; taxCode: string | null; taxAmountMinor: number };
  reason: string;
}

/** The reason an override carries when the caller states none (the person's edit, in the book's words). */
export const PAYOUT_LEG_OVERRIDE_DEFAULT_REASONS = {
  account: 'Konto geändert in der Bankzeile',
} as const;

/** The refusals this module adds, one sentence each. */
export const PAYOUT_LEG_OVERRIDE_REFUSALS: Readonly<Record<string, string>> = {
  payout_leg_unknown: 'the override names a leg the payout\'s plan does not have: legs are counted from 0 in target.legs',
  payout_leg_not_overridable: 'the clearing leg (what stays on the clearing account) and the bank leg are the payout\'s own and are booked as planned',
  payout_tax_code_fixed: 'the processor\'s stated VAT stands: a payout part keeps its VAT code (changing it waits for the owner\'s decisions); an override moves the account only',
  input_vat_not_deductible: 'the part keeps its input VAT code, and no input VAT is deductible on a private or equity account (class 28)',
  saldo_activity_changes: 'under the Saldo method a turnover part stays in its Tätigkeit: the account must belong to the same approved Tätigkeit as the plan\'s',
};

const MAX_REASON = 500;

/** The kinds of a turnover part's code (output, zero-rated, exempt); everything else books as a purchase. */
const TURNOVER_KINDS: ReadonlySet<string> = new Set(['output', 'zero', 'exempt']);

function refuse(code: string, extra: Record<string, unknown>): Err {
  return err(code, { ...extra, reason: PAYOUT_LEG_OVERRIDE_REFUSALS[code] ?? code }) as Err;
}

/**
 * The SHAPE of `target.settlement.overrides` (the plan is not read here): an array of at most `maxLegs` objects, each
 * with an integer `leg` from 0, an `accountId` (a non-empty string), an optional `reason` of at most 500 characters,
 * no `taxCode` (`payout_tax_code_fixed`), and no leg twice.
 */
export function readLegOverrides(raw: unknown, maxLegs: number): { overrides: PayoutLegOverrideInput[] } | { error: Err } {
  const field = 'target.settlement.overrides';
  if (!Array.isArray(raw) || raw.length > maxLegs) return { error: err('invalid_input', { field, reason: `an array of at most ${maxLegs} overrides { leg, accountId, reason? }` }) };
  const seen = new Set<number>();
  const out: PayoutLegOverrideInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const o = raw[i] as Record<string, unknown> | null;
    const at = `${field}[${i}]`;
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return { error: err('invalid_input', { field: at }) };
    if (o['taxCode'] !== undefined) return { error: refuse('payout_tax_code_fixed', { field: `${at}.taxCode` }) };
    const leg = o['leg'];
    if (!Number.isSafeInteger(leg) || (leg as number) < 0) return { error: err('invalid_input', { field: `${at}.leg`, reason: 'the leg\'s index in target.legs, from 0' }) };
    if (seen.has(leg as number)) return { error: err('invalid_input', { field: `${at}.leg`, reason: 'one override per leg' }) };
    seen.add(leg as number);
    const accountId = o['accountId'];
    const reason = o['reason'];
    if (typeof accountId !== 'string' || accountId.length === 0) return { error: err('invalid_input', { field: `${at}.accountId`, reason: 'the account to book the part on' }) };
    if (reason !== undefined && (typeof reason !== 'string' || reason.trim().length > MAX_REASON)) return { error: err('invalid_input', { field: `${at}.reason`, maxLength: MAX_REASON }) };
    out.push({ leg: leg as number, accountId, ...(typeof reason === 'string' && reason.trim() !== '' ? { reason: reason.trim() } : {}) });
  }
  return { overrides: out };
}

interface AccountRow {
  id: string;
  number: string;
  type: string;
  archived: number;
}

function accountRow(ctx: WorkspaceContext, id: string): AccountRow | undefined {
  return ctx.store.db.prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AccountRow | undefined;
}

function codeKind(ctx: WorkspaceContext, code: string | null): string | null {
  if (code === null) return null;
  return (ctx.store.db.prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ? ORDER BY valid_from DESC LIMIT 1').get(ctx.workspaceId, code) as { kind: string } | undefined)?.kind ?? null;
}

/** A turnover part of the statement: its plan code's kind when it has one, else its direction (a credit). */
function isTurnoverPart(planKind: string | null, amountMinor: number): boolean {
  if (planKind === 'input') return false;
  if (planKind !== null && TURNOVER_KINDS.has(planKind)) return true;
  return amountMinor > 0;
}

/**
 * Under the Saldo method on `day`, the approved Tätigkeit each account belongs to (`vat_configure`), or null when the
 * day is not Saldo or no Tätigkeit is recorded (one approved rate needs no split, MWSTV Art. 84 Abs. 3, so a move
 * cannot change the rate the turnover is declared at).
 */
function saldoActivitiesOn(ctx: WorkspaceContext, day: string): Map<string, string> | null {
  if (!taxedByFlatRate(methodOn(ctx, day).method)) return null;
  const generation = generationOn(ctx, day);
  if (generation === null || generation.activities.length === 0) return null;
  const byAccount = new Map<string, string>();
  for (const a of generation.activities) for (const account of a.accounts) byAccount.set(account.accountId, a.activityId);
  return byAccount;
}

/**
 * The line entry's lines with every override applied, and the overrides as booked (module header). `plan` must be the
 * plan `planPayout` assembled for THIS booking (already checked against `planSha256` and the caller's legs). Reads only.
 */
export function applyLegOverrides(
  ctx: WorkspaceContext,
  plan: PayoutPlan,
  overrides: readonly PayoutLegOverrideInput[],
): { lines: LineInput[]; applied: AppliedLegOverride[] } | { error: Err } {
  const lineEntry = plan.entries[0];
  if (lineEntry === undefined || lineEntry.role !== 'line') return { error: refuse('payout_leg_not_overridable', { reason: 'the plan has no line entry' }) };
  const activities = saldoActivitiesOn(ctx, lineEntry.date);
  const replace = new Map<LineInput, LineInput[]>();
  const applied: AppliedLegOverride[] = [];
  for (let i = 0; i < overrides.length; i += 1) {
    const o = overrides[i] as PayoutLegOverrideInput;
    const field = `target.settlement.overrides[${i}]`;
    const leg = plan.legs[o.leg];
    if (leg === undefined) return { error: refuse('payout_leg_unknown', { field: `${field}.leg`, leg: o.leg, legs: plan.legs.length }) };
    const slot = legSlotOf(leg);
    if (leg.eventId === undefined || slot === undefined || slot.lines.length === 0) {
      return { error: refuse('payout_leg_not_overridable', { field: `${field}.leg`, leg: o.leg, accountId: leg.accountId }) };
    }
    // A part that pays another source stands on that source's account because somebody said so: that word is changed, not the leg.
    if (plan.members.some((m) => m.eventId === leg.eventId && m.paymentOf !== undefined && m.paymentWord !== 'template')) {
      return { error: refuse('payout_leg_not_overridable', { field: `${field}.leg`, leg: o.leg, accountId: leg.accountId, hint: 'this part pays another source: change what the sale is (answer_settlement_sale, state_settlement_pair)' }) };
    }
    if (o.accountId === leg.accountId) continue;
    const planCode = leg.taxCode ?? null;
    const at = `${field}.accountId`;

    // The account: this workspace's, live, never a Bankkonto's ledger, the clearing account or a VAT account.
    const account = accountRow(ctx, o.accountId);
    if (account === undefined) return { error: err('invalid_account', { field: at, accountId: o.accountId, reason: 'no_such_account' }) };
    if (account.archived === 1) return { error: err('account_archived', { field: at, accountId: account.id, accountNumber: account.number }) };
    const isBank = ctx.store.db.prepare('SELECT 1 AS b FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?').get(ctx.workspaceId, account.id) !== undefined;
    if (isBank) return { error: err('invalid_account', { field: at, accountId: account.id, accountNumber: account.number, reason: 'bank_ledger' }) };
    if (account.id === plan.clearingAccountId) return { error: err('invalid_account', { field: at, accountId: account.id, accountNumber: account.number, reason: 'clearing_account' }) };
    if (VAT_ACCOUNT_NUMBERS.includes(account.number)) return { error: err('invalid_account', { field: at, accountId: account.id, accountNumber: account.number, reason: 'vat_account' }) };

    // The kept code: an input code would deduct VAT on a private or equity account.
    const planKind = codeKind(ctx, planCode);
    if (planKind === 'input' && account.type === 'equity') {
      return { error: refuse('input_vat_not_deductible', { field: at, leg: o.leg, accountId: account.id, accountNumber: account.number, taxCode: planCode }) };
    }
    // Saldo: a turnover part keeps its Tätigkeit (MWSTV Art. 88 Abs. 1 taxes each at its own approved rate).
    if (activities !== null && isTurnoverPart(planKind, leg.amountMinor)) {
      const was = activities.get(leg.accountId) ?? null;
      const now = activities.get(account.id) ?? null;
      if (now === null || now !== was) {
        return { error: refuse('saldo_activity_changes', { field: at, leg: o.leg, accountId: account.id, accountNumber: account.number, activityId: now, planActivityId: was }) };
      }
    }

    // The part's net line moves to the account with its code and stated VAT; its VAT line stays.
    const net = slot.lines[0] as LineInput;
    if (net.account !== leg.accountId) return { error: refuse('payout_leg_not_overridable', { field: `${field}.leg`, leg: o.leg, reason: 'the leg\'s lines are not the shape the plan books' }) };
    replace.set(net, [{ ...net, account: account.id }]);
    applied.push({
      leg: o.leg,
      eventId: leg.eventId,
      grossMinor: 0 - slot.lines.reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0),
      from: { accountId: leg.accountId, taxCode: planCode, taxAmountMinor: leg.taxAmountMinor ?? 0 },
      to: { accountId: account.id, taxCode: planCode, taxAmountMinor: leg.taxAmountMinor ?? 0 },
      reason: o.reason ?? PAYOUT_LEG_OVERRIDE_DEFAULT_REASONS.account,
    });
  }
  const lines = lineEntry.lines.flatMap((l) => replace.get(l) ?? [l]);
  keepMoved(plan, applied);
  return { lines, applied };
}

/**
 * Write one `settlement_payout_leg_override` row per applied override, in the caller's (the booking's) transaction.
 * Answers the row ids, in the order of `applied`.
 */
export function recordLegOverrides(
  ctx: WorkspaceContext,
  plan: PayoutPlan,
  at: { bankTxnId: string; linkId: string; entryId: string },
  applied: readonly AppliedLegOverride[],
): string[] {
  const insert = ctx.store.db.prepare(
    `INSERT INTO settlement_payout_leg_override
       (id, workspace_id, bank_txn_id, link_id, entry_id, source_system, source_processor, payout_event_id, plan_sha256,
        leg_index, event_id, gross_minor, plan_account_id, plan_tax_code, plan_tax_minor, account_id, tax_code, tax_minor,
        reason, actor, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  const ids: string[] = [];
  for (const a of applied) {
    const id = ctx.ids.next('plo');
    insert.run(
      id,
      ctx.workspaceId,
      at.bankTxnId,
      at.linkId,
      at.entryId,
      plan.system,
      plan.processor,
      plan.payoutEventId ?? '',
      plan.planSha256,
      a.leg,
      a.eventId,
      a.grossMinor,
      a.from.accountId,
      a.from.taxCode,
      a.from.taxAmountMinor,
      a.to.accountId,
      a.to.taxCode,
      a.to.taxAmountMinor,
      a.reason,
      ctx.actor,
      now,
    );
    ids.push(id);
  }
  return ids;
}
