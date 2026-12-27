/**
 * D221, THE PAYOUT RULE: "Freigeben und künftig automatisch" (and "Als Regel speichern") on a processor payout's
 * bank line.
 *
 * A payout's bank line books with all its parts (`payoutBreakdown.ts`, D212 phase B): each member through the
 * source's booking template, with the VAT the processor states. D212 rejected "a fixed rule per processor" because
 * a payout's composition differs every time, so a payout rule is NOT a Buchungsregel with legs. It says, for ONE
 * settlement source (system and processor, as the feed names them):
 *
 *  1. later payouts of this source keep being booked with all their parts, exactly as the plan books them (the
 *     amounts, the legs, the stated VAT and the MWST codes are the plan's, re-planned and digest-checked at booking);
 *  2. the ACCOUNT changes the person made on a part (D218, `payoutLegOverrides.ts`) are kept, per part KIND and the
 *     account the template books it on: "a fee the template books on 6940 goes to 6570". A later payout's part of
 *     that kind on that account gets the same per-call override, through the same chokepoint (`applyLegOverrides`)
 *     with every refusal it has (VAT, bank, clearing and archived accounts, input VAT on equity, the Saldo Tätigkeit);
 *  3. the proposal is `sure` (bookable by "Alle sicheren buchen") while `settlement.payout_rule_mode` is `like_rules`
 *     (the default) and `bank.buchungsregel_mode` is `bulk` (the setting every Buchungsregel follows), and the plan is
 *     clean: the members explain the payout to the Rappen (`basis` refs, no residual), no member of the plan needs a
 *     person (`needs_attention`, `refused`), and every kept account change applies and reaches its parts. Anything
 *     else stays `check` and says why (`reasonParams.payoutRuleCheck`, `payoutRuleEffect`).
 *
 * A payout rule never posts by itself: N04's autobook books only a Buchungsregel's own proposal (`standard`,
 * `rule_computed`), never `payout_breakdown`. A template change wins over a kept change: an override names the
 * account the template booked the part on, so once the template books that kind elsewhere it no longer matches.
 *
 * WHERE IT IS SAVED: `set_bank_standard { outcome: 'payout', fromBankTxnId }` (the verb the star already calls),
 * from a line BOOKED as a payout breakdown by a live decision. The kept changes are read off that booking's own
 * append-only records (`settlement_payout_leg_override` of the live link), so the rule holds exactly what was
 * booked, never a re-read of a later state. A save that runs as the replay of an approved Vorschlag must name them
 * (`payoutOverrides`), so a Vorschlag saves what it showed (D162, the N03 `legs_required` precedent).
 * `list_bank_standards` lists it (`outcome: 'payout'`, `payout: {...}`), `clear_bank_standard` clears it.
 *
 * APPEND-ONLY (`settlement_payout_rule`, `schema.ts`): one live row per source; a new save supersedes it in the same
 * transaction, a clear only stamps the supersession; every column but the stamp is frozen by trigger. Idempotent on
 * the caller's key (the store's memo). §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { readActiveLink, readBankTxn, readBankTxnDetail } from '../banking/bankLines.js';
import { standsIn } from './bookings.js';
import { NOT_TAKEN_BACK } from './clearingMoney.js';
import { lineCounterpartyOf, counterpartyKeyOf } from '../banking/bankProposals.js';
import { VAT_ACCOUNT_NUMBERS } from '../banking/bankStandards.js';
import type { BankStandard } from '../banking/bankStandards.js';
import { latestStatedOf } from './restated.js';
import { clearingListOf } from './clearingDays.js';
import { readStoredTemplate } from './template.js';
import { getSetting } from '../settings/settings.js';
import type { PayoutPlan } from './payoutBreakdown.js';
import { applyLegOverrides } from './payoutLegOverrides.js';
import type { PayoutLegOverrideInput } from './payoutLegOverrides.js';

/** One kept account change: a part of `kind` the template books on `fromAccountId` is booked on `accountId`. */
export interface PayoutRuleOverride {
  kind: string;
  fromAccountId: string;
  accountId: string;
}

/** A kept change as `list_bank_standards` answers it, with both accounts' numbers and names. */
export type PayoutRuleOverrideView = PayoutRuleOverride & {
  fromAccountNumber: string;
  fromAccountName: string;
  accountNumber: string;
  accountName: string;
};

/** The payout half of a listed rule (`BankStandard.payout`). */
export interface PayoutRuleView {
  system: string;
  processor: string;
  overrides: PayoutRuleOverrideView[];
}

export const PAYOUT_RULE_MAX_OVERRIDES = 40;
const KIND_MAX = 60;

/** The reason a kept change carries on the booking it shapes (`settlement_payout_leg_override.reason`). */
export const PAYOUT_RULE_OVERRIDE_REASON = 'Konto aus der Auszahlungsregel';

/** The refusals this module adds, one sentence each. */
export const PAYOUT_RULE_REFUSALS: Readonly<Record<string, string>> = {
  not_a_payout_booking: 'a payout rule is saved from a line booked as a processor payout with all its parts (book_bank_line with target.settlement); this line is not',
  payout_rule_ambiguous: 'the booking moved two parts of the same kind from the same account onto different accounts: a rule cannot say which applies, name payoutOverrides yourself',
  payout_overrides_required: 'a Vorschlag saves exactly what it names: pass payoutOverrides ([] for none), read off the booking with list_bank_inbox or the decision',
};

function refuse(code: string, extra: Record<string, unknown> = {}): Err {
  return err(code, { ...extra, reason: PAYOUT_RULE_REFUSALS[code] ?? code }) as Err;
}

interface RuleRow {
  id: string;
  source_system: string;
  source_processor: string;
  counterparty_key: string | null;
  counterparty_label: string | null;
  label: string | null;
  overrides_json: string;
  from_bank_txn_id: string;
  set_by: string | null;
  set_at: string;
  superseded_at: string | null;
}

const RULE_SELECT = `SELECT id, source_system, source_processor, counterparty_key, counterparty_label, label, overrides_json,
        from_bank_txn_id, set_by, set_at, superseded_at FROM settlement_payout_rule`;

/** Is this id a payout rule of the workspace (live or not)? Tenant-bound. */
export function readPayoutRuleRow(ctx: WorkspaceContext, id: string): RuleRow | undefined {
  return ctx.store.db.prepare(`${RULE_SELECT} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as RuleRow | undefined;
}

/** The live payout rule of one source, or undefined. Tenant-bound. */
function livePayoutRuleRow(ctx: WorkspaceContext, system: string, processor: string): RuleRow | undefined {
  return ctx.store.db
    .prepare(`${RULE_SELECT} WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND superseded_at IS NULL`)
    .get(ctx.workspaceId, system, processor) as RuleRow | undefined;
}

/** A stored change list, or null when the row's JSON is not one this build can read (the rule is then silent). */
function parseOverrides(json: string): PayoutRuleOverride[] | null {
  try {
    const shaped = shapeOverrides(JSON.parse(json), 'overrides_json');
    return 'overrides' in shaped ? shaped.overrides : null;
  } catch {
    return null;
  }
}

/** The canonical form a change list is stored and compared in: one entry per (kind, from), sorted. */
function canonical(overrides: readonly PayoutRuleOverride[]): string {
  const sorted = [...overrides].sort((a, b) => (a.kind === b.kind ? (a.fromAccountId < b.fromAccountId ? -1 : a.fromAccountId > b.fromAccountId ? 1 : 0) : a.kind < b.kind ? -1 : 1));
  return JSON.stringify(sorted.map((o) => ({ kind: o.kind, fromAccountId: o.fromAccountId, accountId: o.accountId })));
}

/** The SHAPE of `payoutOverrides` (no read): at most 40 of { kind, fromAccountId, accountId }, one per (kind, from). */
function shapeOverrides(raw: unknown, field: string): { overrides: PayoutRuleOverride[] } | { error: Err } {
  if (!Array.isArray(raw) || raw.length > PAYOUT_RULE_MAX_OVERRIDES) {
    return { error: err('invalid_input', { field, reason: `an array of at most ${PAYOUT_RULE_MAX_OVERRIDES} changes { kind, fromAccountId, accountId }` }) };
  }
  const out: PayoutRuleOverride[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const o = raw[i] as Record<string, unknown> | null;
    const at = `${field}[${i}]`;
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return { error: err('invalid_input', { field: at }) };
    for (const k of Object.keys(o)) {
      if (k !== 'kind' && k !== 'fromAccountId' && k !== 'accountId') {
        return { error: err('invalid_input', { field: `${at}.${k}`, reason: 'a payout rule keeps an account change only: kind, fromAccountId, accountId (never an amount, a leg or a VAT code)' }) };
      }
    }
    const { kind, fromAccountId, accountId } = o as { kind: unknown; fromAccountId: unknown; accountId: unknown };
    if (typeof kind !== 'string' || kind.trim() === '' || kind.length > KIND_MAX) return { error: err('invalid_input', { field: `${at}.kind`, reason: 'the part\'s kind as the feed states it (sale, fee, ...)' }) };
    if (typeof fromAccountId !== 'string' || fromAccountId === '') return { error: err('invalid_input', { field: `${at}.fromAccountId`, reason: 'the account the template books the part on' }) };
    if (typeof accountId !== 'string' || accountId === '') return { error: err('invalid_input', { field: `${at}.accountId`, reason: 'the account to book the part on' }) };
    const key = `${kind}\u0000${fromAccountId}`;
    if (seen.has(key)) return { error: err('invalid_input', { field: at, reason: 'one change per kind and template account' }) };
    seen.add(key);
    if (fromAccountId === accountId) continue;
    out.push({ kind, fromAccountId, accountId });
  }
  return { overrides: out };
}

interface AccountRow {
  id: string;
  number: string;
  name: string;
  archived: number;
}

function accountOf(ctx: WorkspaceContext, id: string): AccountRow | undefined {
  return ctx.store.db.prepare('SELECT id, number, name, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AccountRow | undefined;
}

/**
 * What a kept change may name at save time (the plan-dependent checks, input VAT on equity and the Saldo Tätigkeit,
 * run where a plan exists: the proposal and the booking, `applyLegOverrides`). Both accounts this workspace's; the
 * target live, never a Bankkonto's ledger, the source's clearing account or a VAT account.
 */
function checkOverrideAccounts(ctx: WorkspaceContext, overrides: readonly PayoutRuleOverride[], clearing: readonly string[]): Err | null {
  const bank = ctx.store.db.prepare('SELECT 1 AS b FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?');
  for (let i = 0; i < overrides.length; i += 1) {
    const o = overrides[i] as PayoutRuleOverride;
    const at = `payoutOverrides[${i}]`;
    if (accountOf(ctx, o.fromAccountId) === undefined) return err('invalid_account', { field: `${at}.fromAccountId`, accountId: o.fromAccountId, reason: 'no_such_account' });
    const a = accountOf(ctx, o.accountId);
    if (a === undefined) return err('invalid_account', { field: `${at}.accountId`, accountId: o.accountId, reason: 'no_such_account' });
    if (a.archived === 1) return err('account_archived', { field: `${at}.accountId`, accountId: a.id, accountNumber: a.number });
    if (bank.get(ctx.workspaceId, a.id) !== undefined) return err('invalid_account', { field: `${at}.accountId`, accountId: a.id, accountNumber: a.number, reason: 'bank_ledger' });
    if (clearing.includes(a.id)) return err('invalid_account', { field: `${at}.accountId`, accountId: a.id, accountNumber: a.number, reason: 'clearing_account' });
    if (VAT_ACCOUNT_NUMBERS.includes(a.number)) return err('invalid_account', { field: `${at}.accountId`, accountId: a.id, accountNumber: a.number, reason: 'vat_account' });
  }
  return null;
}

/**
 * The source a line's LIVE booking booked as a payout breakdown, or null: the members it marked handled outside the
 * import (`markBookedMembers`) on the booking's own entries (the line entry, and its earlier-period or member entries,
 * keyed `payout-side-<line>-`, never reversed while the decision stands). Exactly one source, else null.
 */
function payoutSourceOfBooking(ctx: WorkspaceContext, bankTxnId: string, entryId: string): { system: string; processor: string } | null {
  const prefix = `payout-side-${bankTxnId}-`.replace(/([\\%_])/g, '\\$1');
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT o.source_system AS system, o.source_processor AS processor, o.entry_id AS entryId
         FROM settlement_event_override o
        WHERE o.workspace_id = @ws AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}
          AND (o.entry_id = @entryId OR o.entry_id IN (
                SELECT e.id FROM journal_entry e
                 WHERE e.workspace_id = @ws AND e.source = 'camt' AND e.status = 'posted' AND e.idempotency_key LIKE @side ESCAPE '\\'))`,
    )
    .all({ ws: ctx.workspaceId, entryId, side: `${prefix}%` }) as { system: string; processor: string; entryId: string }[];
  // The whole chain of reversals: an entry whose reversal was reversed stands (`bookings.ts`).
  const live = new Map(rows.filter((r) => r.entryId === entryId || standsIn(ctx, r.entryId)).map((r) => [JSON.stringify([r.system, r.processor]), { system: r.system, processor: r.processor }]));
  return live.size === 1 ? ([...live.values()][0] as { system: string; processor: string }) : null;
}

/** The account changes the live booking of a line made (its `settlement_payout_leg_override` rows), as kept changes. */
function overridesOfBooking(ctx: WorkspaceContext, linkId: string, src: { system: string; processor: string }): { overrides: PayoutRuleOverride[] } | { error: Err } {
  const rows = ctx.store.db
    .prepare(
      `SELECT event_id, plan_account_id, account_id FROM settlement_payout_leg_override
        WHERE workspace_id = ? AND link_id = ? AND source_system = ? AND source_processor = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId, linkId, src.system, src.processor) as { event_id: string; plan_account_id: string; account_id: string }[];
  const byKey = new Map<string, PayoutRuleOverride>();
  for (const r of rows) {
    if (r.plan_account_id === r.account_id) continue;
    const kind = latestStatedOf(ctx, src.system, src.processor, r.event_id)?.figures.kind;
    if (kind === undefined) continue;
    const key = `${kind}\u0000${r.plan_account_id}`;
    const held = byKey.get(key);
    if (held !== undefined && held.accountId !== r.account_id) {
      return { error: refuse('payout_rule_ambiguous', { kind, fromAccountId: r.plan_account_id, accountIds: [held.accountId, r.account_id] }) };
    }
    byKey.set(key, { kind, fromAccountId: r.plan_account_id, accountId: r.account_id });
  }
  return { overrides: [...byKey.values()] };
}

// --- set ---------------------------------------------------------------------------------------------

/** The fields of `set_bank_standard` a payout rule reads; every other rule field is refused. */
export interface SetPayoutRuleInput {
  fromBankTxnId?: unknown;
  bankTxnId?: unknown;
  payoutOverrides?: unknown;
  label?: unknown;
  expectSlotStandardId?: unknown;
  idempotencyKey?: unknown;
  [k: string]: unknown;
}

export type SetPayoutRuleOk = { standard: BankStandard; supersededId: string | null; unchanged: boolean; noteChanged: false };

/** The fields a payout rule has no use for (a Buchungsregel's recipe, a Vorlage, an ignore, a comment). */
const NOT_ON_A_PAYOUT_RULE = [
  'standardId',
  'legs',
  'accountId',
  'taxCode',
  'viaAccountId',
  'matchText',
  'ignoreReason',
  'ignoreNote',
  'followUpStandardId',
  'replaceStandardId',
  'note',
  'minedFacts',
] as const;

/**
 * `set_bank_standard { outcome: 'payout' }`. `drafted`: the save runs as the replay of an approved Vorschlag, or is
 * screened before one is drafted; it must then name its changes (`payoutOverrides`).
 */
export function setPayoutRule(ctx: WorkspaceContext, input: SetPayoutRuleInput, drafted: boolean): Result<SetPayoutRuleOk> {
  for (const field of NOT_ON_A_PAYOUT_RULE) {
    const v = input[field];
    if (v !== undefined && v !== null) return err('invalid_input', { field, reason: 'a payout rule (outcome payout) is saved from a booked payout line and keeps its account changes only' });
  }
  if (input['scope'] !== undefined && input['scope'] !== null && input['scope'] !== 'bank') return err('invalid_input', { field: 'scope', reason: 'a payout rule speaks on a bank line' });
  const from = input.fromBankTxnId ?? input.bankTxnId;
  if (typeof from !== 'string' || from.length === 0) return err('invalid_input', { field: 'fromBankTxnId', reason: 'the payout line the rule is saved from, booked with all its parts' });
  if (input.fromBankTxnId !== undefined && input.bankTxnId !== undefined && input.bankTxnId !== null && input.bankTxnId !== input.fromBankTxnId) {
    return err('invalid_input', { field: 'bankTxnId', reason: 'bankTxnId and fromBankTxnId name the same line, or only fromBankTxnId is given' });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const named = input.payoutOverrides !== undefined && input.payoutOverrides !== null;
  if (drafted && !named) return refuse('payout_overrides_required', { field: 'payoutOverrides' });
  let label: string | null = null;
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== 'string' || input.label.trim().length > 80) return err('invalid_input', { field: 'label', maxLength: 80 });
    label = input.label.trim() === '' ? null : input.label.trim();
  }
  const expected = input.expectSlotStandardId;
  if (expected !== undefined && expected !== null && (typeof expected !== 'string' || expected.length === 0)) return err('invalid_input', { field: 'expectSlotStandardId' });

  // The memo first (after the shape): a save that ran answers its own outcome on a retry, whatever changed since.
  const scopedKey = JSON.stringify(['set_bank_standard', 'payout', from, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result<SetPayoutRuleOk>>(ctx.workspaceId, scopedKey, 'set_bank_standard');
  if (replayed !== undefined) return replayed;

  const row = readBankTxn(ctx, from);
  if (row === undefined) return err('not_found', { bankTxnId: from });
  const link = readActiveLink(ctx, row.id);
  if (link === undefined || link.state !== 'booked' || link.targetKind !== 'accounts' || link.entryId === null) {
    return err('not_booked_to_accounts', {
      bankTxnId: row.id,
      state: link?.state ?? 'open',
      targetKind: link?.targetKind ?? null,
      reason: 'a payout rule is saved from a payout line booked with all its parts; this line is not booked that way',
    });
  }
  const src = payoutSourceOfBooking(ctx, row.id, link.entryId);
  if (src === null) return refuse('not_a_payout_booking', { bankTxnId: row.id });
  const list = clearingListOf(ctx, src.system, src.processor);
  // The rule books payouts of any day, so none of the source's clearing accounts can be a target.
  const clearing = (list?.rows ?? []).map((r) => r.accountId);

  let overrides: PayoutRuleOverride[];
  if (named) {
    const shaped = shapeOverrides(input.payoutOverrides, 'payoutOverrides');
    if ('error' in shaped) return shaped.error;
    overrides = shaped.overrides;
  } else {
    const read = overridesOfBooking(ctx, link.linkId, src);
    if ('error' in read) return read.error;
    overrides = read.overrides;
  }
  const refused = checkOverrideAccounts(ctx, overrides, clearing);
  if (refused !== null) return refused;

  // N03's precedent: the slot holds what the caller saw. Before the memo, so a refusal is never memoised.
  if (expected !== undefined) {
    const holder = livePayoutRuleRow(ctx, src.system, src.processor);
    if ((holder?.id ?? null) !== expected) {
      return err('rule_slot_changed', {
        expectedStandardId: expected,
        liveStandardId: holder?.id ?? null,
        reason: 'the payout rule this save would replace changed since you saw it (one was set, changed or removed): look again',
      });
    }
  }

  const detail = readBankTxnDetail(ctx, row.id);
  const counterparty = lineCounterpartyOf(ctx, row, detail);
  const key = counterpartyKeyOf(ctx, row, detail);
  const json = canonical(overrides);
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'set_bank_standard', () => {
    const live = livePayoutRuleRow(ctx, src.system, src.processor);
    if (live !== undefined && live.overrides_json === json && (live.label ?? null) === label) {
      return ok<SetPayoutRuleOk>({ standard: payoutStandardOf(ctx, live), supersededId: null, unchanged: true, noteChanged: false });
    }
    const now = ctx.clock.now();
    if (live !== undefined) {
      ctx.store.db
        .prepare('UPDATE settlement_payout_rule SET superseded_at = ?, superseded_by = ? WHERE workspace_id = ? AND id = ? AND superseded_at IS NULL')
        .run(now, ctx.actor, ctx.workspaceId, live.id);
    }
    const id = ctx.ids.next('sprule');
    ctx.store.db
      .prepare(
        `INSERT INTO settlement_payout_rule (id, workspace_id, source_system, source_processor, counterparty_key, counterparty_label, label,
                                             overrides_json, from_bank_txn_id, set_by, set_at, replaces_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, src.system, src.processor, key, counterparty?.label ?? null, label, json, row.id, ctx.actor, now, live?.id ?? null);
    ctx.audit.record({ entityKind: 'settlement_payout_rule', entityId: id, action: 'create', actor: ctx.actor, at: now });
    const written = readPayoutRuleRow(ctx, id) as RuleRow;
    return ok<SetPayoutRuleOk>({ standard: payoutStandardOf(ctx, written), supersededId: live?.id ?? null, unchanged: false, noteChanged: false });
  });
}

// --- clear -------------------------------------------------------------------------------------------

/** `clear_bank_standard` of a payout rule: stamp its supersession (the row stays). Inside the caller's memo. */
export function clearPayoutRule(ctx: WorkspaceContext, id: string): { standardId: string; cleared: true } | { standardId: string; alreadyCleared: true } {
  const changed = ctx.store.db
    .prepare('UPDATE settlement_payout_rule SET superseded_at = ?, superseded_by = ? WHERE workspace_id = ? AND id = ? AND superseded_at IS NULL')
    .run(ctx.clock.now(), ctx.actor, ctx.workspaceId, id).changes;
  if (changed === 1) {
    ctx.audit.record({ entityKind: 'settlement_payout_rule', entityId: id, action: 'archive', actor: ctx.actor, at: ctx.clock.now() });
    return { standardId: id, cleared: true };
  }
  return { standardId: id, alreadyCleared: true };
}

// --- list --------------------------------------------------------------------------------------------

/** Every live payout rule of the workspace, newest first, as `list_bank_standards` lists rules. */
export function livePayoutRules(ctx: WorkspaceContext): BankStandard[] {
  const rows = ctx.store.db.prepare(`${RULE_SELECT} WHERE workspace_id = ? AND superseded_at IS NULL ORDER BY set_at DESC, rowid DESC`).all(ctx.workspaceId) as RuleRow[];
  return rows.map((r) => payoutStandardOf(ctx, r));
}

/** A payout rule in the `BankStandard` shape: no legs, `outcome: 'payout'`, its source and kept changes in `payout`. */
function payoutStandardOf(ctx: WorkspaceContext, r: RuleRow): BankStandard {
  const overrides = parseOverrides(r.overrides_json);
  const named = (id: string) => accountOf(ctx, id);
  let invalid: BankStandard['invalidReason'] = overrides === null ? 'recipe_unreadable' : null;
  const views: PayoutRuleOverrideView[] = (overrides ?? []).map((o) => {
    const from = named(o.fromAccountId);
    const to = named(o.accountId);
    if (invalid === null && (to === undefined || to.archived === 1)) invalid = 'account_archived';
    return { ...o, fromAccountNumber: from?.number ?? '', fromAccountName: from?.name ?? '', accountNumber: to?.number ?? '', accountName: to?.name ?? '' };
  });
  return {
    id: r.id,
    scope: 'bank',
    outcome: 'payout',
    counterpartyKey: r.counterparty_key,
    counterpartyLabel: r.counterparty_label,
    direction: 'in',
    label: r.label,
    matchText: null,
    viaAccountId: null,
    viaAccountNumber: null,
    viaAccountName: null,
    legs: [],
    invalidReason: invalid,
    ignoreReason: null,
    ignoreNote: null,
    followUpStandardId: null,
    followUpLabel: null,
    accountId: null,
    accountNumber: null,
    accountName: null,
    taxCode: null,
    setBy: r.set_by,
    setAt: r.set_at,
    note: null,
    noteSetBy: null,
    noteSetAt: null,
    noteHistory: [],
    payout: { system: r.source_system, processor: r.source_processor, overrides: views },
  };
}

// --- the proposal ------------------------------------------------------------------------------------

/** Why a payout rule's proposal stays `check` (`reasonParams.payoutRuleCheck`), or absent when it is `sure`. */
export const PAYOUT_RULE_CHECK_REASONS = [
  'override_refused',
  'override_unreachable',
  'rule_mode_suggest',
  'payout_rule_mode_check',
  'residual',
  'member_needs_you',
  'rule_unreadable',
] as const;
export type PayoutRuleCheckReason = (typeof PAYOUT_RULE_CHECK_REASONS)[number];

/** `settlement.payout_rule_mode` (the registry entry is the schema): `like_rules` (default) or `check`. */
export function payoutRuleModeOf(ctx: WorkspaceContext): 'like_rules' | 'check' {
  return getSetting<string>(ctx, 'settlement.payout_rule_mode') === 'check' ? 'check' : 'like_rules';
}

/** What a live payout rule makes of one plan (the proposal's `settlement.overrides` and its certainty). */
export interface PayoutRuleEffect {
  ruleId: string;
  /** The per-call overrides the rule's kept changes give on THIS plan: every one the booking would take. */
  overrides: PayoutLegOverrideInput[];
  sure: boolean;
  check: PayoutRuleCheckReason | null;
  /** The refusal of `applyLegOverrides` for the first kept change this plan refuses (that change alone is left out). */
  refused: string | null;
}

/**
 * The live rule of a plan's source, applied to the plan: each leg of a member of a kept change's kind, planned on
 * its `fromAccountId`, becomes a per-call override to its `accountId` (`PAYOUT_RULE_OVERRIDE_REASON`), checked by the
 * booking's own chokepoint (`applyLegOverrides`), one by one and then together: a change the plan refuses is left out
 * alone (critic r1 CR-6). `sure` only when nothing needs a person (critic r1 CR-3, CR-4, CR-5):
 *  - every kept change applies, and none matches a booked member OUTSIDE the line entry (an earlier MWST period's
 *    entry, or each member its own entry under `members_via_clearing`), where no per-call override reaches;
 *  - `settlement.payout_rule_mode` is `like_rules` and `bank.buchungsregel_mode` (`ruleMode`) is `bulk`;
 *  - the members explain the payout to the Rappen (`basis` refs, no residual);
 *  - no member of the plan, the payout's own or another open event it books, needs a person or was refused.
 * Undefined when the source has no live rule. Reads only.
 */
export function payoutRuleEffect(ctx: WorkspaceContext, plan: PayoutPlan, ruleMode: 'bulk' | 'suggest'): PayoutRuleEffect | undefined {
  const rule = livePayoutRuleRow(ctx, plan.system, plan.processor);
  if (rule === undefined) return undefined;
  const kept = parseOverrides(rule.overrides_json);
  if (kept === null) return { ruleId: rule.id, overrides: [], sure: false, check: 'rule_unreadable', refused: null };
  const kindOf = new Map(plan.members.map((m) => [m.eventId, m.kind]));
  const candidates: PayoutLegOverrideInput[] = [];
  plan.legs.forEach((leg, i) => {
    if (leg.eventId === undefined) return;
    const kind = kindOf.get(leg.eventId);
    const change = kept.find((o) => o.kind === kind && o.fromAccountId === leg.accountId);
    if (change !== undefined) candidates.push({ leg: i, accountId: change.accountId, reason: PAYOUT_RULE_OVERRIDE_REASON });
  });
  let refused: string | null = null;
  let overrides: PayoutLegOverrideInput[] = [];
  for (const o of candidates) {
    const one = applyLegOverrides(ctx, plan, [o]);
    if ('error' in one) refused ??= one.error.error;
    else overrides.push(o);
  }
  if (overrides.length > 0) {
    const together = applyLegOverrides(ctx, plan, overrides);
    if ('error' in together) {
      refused ??= together.error.error;
      overrides = [];
    }
  }
  // A booked member of a kept change's kind and template account that rides no leg of the line entry: the change
  // cannot reach it, so the person looks (it books on the template's account).
  const template = readStoredTemplate(ctx, plan.system, plan.processor)?.template;
  const onLine = new Set(plan.legs.flatMap((l) => (l.eventId === undefined ? [] : [l.eventId])));
  const unreachable = plan.members.some((m) => {
    if (m.outcome !== 'booked' || onLine.has(m.eventId)) return false;
    const from = (template?.kinds[m.kind as keyof typeof template.kinds] as { accountId?: string } | undefined)?.accountId;
    return from !== undefined && kept.some((o) => o.kind === m.kind && o.fromAccountId === from);
  });
  const check: PayoutRuleCheckReason | null =
    refused !== null
      ? 'override_refused'
      : unreachable
        ? 'override_unreachable'
        : payoutRuleModeOf(ctx) === 'check'
          ? 'payout_rule_mode_check'
          : ruleMode === 'suggest'
            ? 'rule_mode_suggest'
            : plan.basis !== 'refs' || plan.residualMinor !== 0
              ? 'residual'
              : plan.members.some((m) => m.outcome === 'needs_attention' || m.outcome === 'refused')
                ? 'member_needs_you'
                : null;
  return { ruleId: rule.id, overrides, sure: check === null, check, refused };
}
