/**
 * US-A15.20: what a customer still has with us, beside what a reminder run asks for.
 *
 * `dunning.net_credits`: `warn` (default) marks the customer in the review and changes no figure, no letter and no fee;
 * `skip` leaves a customer out when the credit covers everything the run would ask of them in that currency; `ignore`
 * looks at nothing. A run can take another value (`netCredits`): it holds for that run up to and with its issue, unless the
 * issue names one of its own, and it is on the audit trail and on the run, with its reason.
 *
 * ONE CREDIT IS COUNTED ONCE. The mark stands on the customer and the currency, never on each invoice, so 500.00 beside
 * two invoices never reads as 500.00 twice. A known prepayment is named and never counts as cover.
 *
 * WHERE IT LIVES. A proposed run works its marks out at every read, from the book as it stands: money may arrive between
 * the proposal and the issue. The issue writes them down (`dunning_credit`), so the record says what stood there when
 * the reminder went out. A customer left out is written down when that happens.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { creditKey, customerCreditsOf } from '../debtors/customerCredit.js';
import type { OpenItem } from '../debtors/openItems.js';
import { resolveContactRef } from '../sales/contact.js';

export const DUNNING_NET_CREDITS = ['warn', 'skip', 'ignore'] as const;
export type DunningNetCredits = (typeof DUNNING_NET_CREDITS)[number];
export const NET_CREDITS_SETTING_KEYS = ['dunning.net_credits'] as const;

export function netCreditsOf(ctx: WorkspaceContext): DunningNetCredits {
  return getSetting<DunningNetCredits>(ctx, 'dunning.net_credits');
}

export interface NetCreditsOverride {
  mode: DunningNetCredits;
  reason: string | null;
  recordedBy: string;
  recordedAt: string;
}

/** The value chosen for this one run, the newest, or null when the setting holds (§H-TENANT). */
export function readNetCreditsOverride(ctx: WorkspaceContext, runId: string): NetCreditsOverride | null {
  const row = ctx.store.db
    .prepare("SELECT * FROM dunning_credit WHERE workspace_id = ? AND run_id = ? AND kind = 'override' ORDER BY rowid DESC LIMIT 1")
    .get(ctx.workspaceId, runId) as { override_mode: string; override_reason: string | null; recorded_by: string; recorded_at: string } | undefined;
  return row === undefined
    ? null
    : { mode: row.override_mode as DunningNetCredits, reason: row.override_reason, recordedBy: row.recorded_by, recordedAt: row.recorded_at };
}

/** What holds for this run: its own value, else the setting. */
export function runNetCreditsOf(ctx: WorkspaceContext, runId: string): DunningNetCredits {
  return readNetCreditsOverride(ctx, runId)?.mode ?? netCreditsOf(ctx);
}

/** The shape of a one-time override on `propose_dunning_run` and `issue_dunning_run`. */
export function validateNetCreditsOverride(input: { netCredits?: unknown; overrideReason?: unknown }): Result | undefined {
  if (input.netCredits !== undefined && !(DUNNING_NET_CREDITS as readonly unknown[]).includes(input.netCredits)) {
    return err('invalid_input', { field: 'netCredits', allowed: [...DUNNING_NET_CREDITS] });
  }
  if (input.overrideReason !== undefined && (typeof input.overrideReason !== 'string' || input.netCredits === undefined)) {
    return err('invalid_input', { field: 'overrideReason', reason: 'a reason is given only with netCredits' });
  }
  return undefined;
}

/** What one line of a run asks for: the invoice's own open amount, its earlier booked fees and the new fee. */
export interface CreditAsk {
  documentId: string;
  debtorId: string;
  currency: string;
  minor: number;
}

export interface DunningCreditMark {
  debtorId: string;
  currency: string;
  /** What the run asks of this customer in this currency. */
  askedMinor: number;
  /** What is free to set off, and the known prepayments beside it. */
  creditMinor: number;
  prepaidMinor: number;
  /** True when `creditMinor` covers all of `askedMinor`. */
  covers: boolean;
  documentIds: string[];
}

/** An A16 invoice row as a reminder asks for it (linked credit notes taken off, D68), plus the fee it would add. */
export function askOf(item: OpenItem, newFeeMinor: number): number {
  return item.openMinor - item.creditedOpenMinor + newFeeMinor;
}

/** The marks of the customers a run asks something of and who have something with us. `items`: A16, unfiltered. */
export function creditMarks(ctx: WorkspaceContext, items: readonly OpenItem[], asks: readonly CreditAsk[]): DunningCreditMark[] {
  if (asks.length === 0) return [];
  const credits = customerCreditsOf(ctx, items);
  if (credits.size === 0) return [];
  const marks = new Map<string, DunningCreditMark>();
  for (const a of asks) {
    // A merge after the proposal leaves an older id on the line; the credit stands under the survivor.
    const debtorId = resolveContactRef(ctx, a.debtorId)?.id ?? a.debtorId;
    const key = creditKey(debtorId, a.currency);
    const credit = credits.get(key);
    if (credit === undefined) continue;
    const mark = marks.get(key) ?? {
      debtorId, currency: a.currency, askedMinor: 0, creditMinor: credit.creditMinor, prepaidMinor: credit.prepaidMinor, covers: false, documentIds: [],
    };
    mark.askedMinor += a.minor;
    mark.documentIds.push(a.documentId);
    mark.covers = mark.creditMinor >= mark.askedMinor;
    marks.set(key, mark);
  }
  return [...marks.values()];
}

/** `named`: the credit stood there when the reminder was issued. `left_out`: it covered everything. */
export type DunningCreditKind = 'named' | 'left_out';

export function writeCreditMarks(ctx: WorkspaceContext, runId: string, kind: DunningCreditKind, marks: readonly DunningCreditMark[]): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO dunning_credit
       (id, workspace_id, run_id, kind, debtor_id, currency, asked_minor, credit_minor, prepaid_minor, document_ids, recorded_by, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const m of marks) {
    insert.run(
      ctx.ids.next('dcr'), ctx.workspaceId, runId, kind, m.debtorId, m.currency, m.askedMinor, m.creditMinor, m.prepaidMinor,
      JSON.stringify(m.documentIds), ctx.actor, ctx.clock.now(),
    );
  }
}

/** What a run wrote down, oldest first (§H-TENANT). */
export function readCreditMarks(ctx: WorkspaceContext, runId: string, kind: DunningCreditKind): DunningCreditMark[] {
  const rows = ctx.store.db
    .prepare('SELECT * FROM dunning_credit WHERE workspace_id = ? AND run_id = ? AND kind = ? ORDER BY rowid')
    .all(ctx.workspaceId, runId, kind) as {
    debtor_id: string; currency: string; asked_minor: number; credit_minor: number; prepaid_minor: number; document_ids: string;
  }[];
  return rows.map((r) => ({
    debtorId: r.debtor_id,
    currency: r.currency,
    askedMinor: r.asked_minor,
    creditMinor: r.credit_minor,
    prepaidMinor: r.prepaid_minor,
    covers: r.credit_minor >= r.asked_minor,
    documentIds: JSON.parse(r.document_ids) as string[],
  }));
}

/** A one-time override: an audit row, and what was chosen and why. `runId` null: it left everyone out, so no run was made. */
export function recordNetCreditsOverride(ctx: WorkspaceContext, runId: string | null, mode: DunningNetCredits, reason: string | undefined): void {
  const at = ctx.clock.now();
  ctx.audit.record({ entityKind: runId === null ? 'workspace' : 'dunning_run', entityId: runId ?? ctx.workspaceId, action: `net_credits_override_${mode}`, actor: ctx.actor, at });
  ctx.store.db
    .prepare(
      `INSERT INTO dunning_credit (id, workspace_id, run_id, kind, override_mode, override_reason, recorded_by, recorded_at)
       VALUES (?, ?, ?, 'override', ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('dcr'), ctx.workspaceId, runId, mode, reason === undefined || reason.trim() === '' ? null : reason.trim(), ctx.actor, at);
}
