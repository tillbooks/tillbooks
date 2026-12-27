/**
 * A38, Abgrenzungen (OR Art. 958b Abs. 1): the accrual with its automatic reversal.
 *
 * ## The shape: a DRAFT, then a PAIR, then (maybe) a second pair
 *
 * An accrual is human-entered and has to survive across days and across the agent-proposes /
 * human-approves loop, so it is a persisted DRAFT (the H04 depreciation-run shape, design doc §7.7),
 * never a pure read: `accrualCreate` stores the row, `accrualGet` / `accrualList` render its lines
 * from the same `accrualLinesOf` the post uses, and `accrualPost` posts them. What the editor shows
 * IS what posts, because one function produces both.
 *
 * The post writes TWO entries in ONE transaction (the A22 `postFxRevaluation` precedent): A, the
 * accrual dated `periodEnd` (`source='accrual'`), and B = `reverseEntry(A)` dated the first day
 * after (`source='reversal'`, linked by `reverses_entry_id`). A locked next period rolls the whole
 * pair back: the books never carry an accrual without the Rückbuchung that backs it out, so 1300 and
 * 2300 read zero after the 1.1. without anyone remembering.
 *
 * A revert cannot call `reverseEntry(A)` again (A already carries B: `already_reversed`), so
 * `accrualReverse` posts the MIRROR PAIR: C, the mirror lines of A dated `periodEnd`
 * (`source='accrual'`, `ref = A`), and D = `reverseEntry(C)` dated the reversal date. Four entries,
 * each with exactly one reversal, every account netting to zero in both periods, nothing edited
 * (§H-AUDIT, design doc §7.8).
 *
 * ## Atomicity, the A22 lesson
 *
 * A better-sqlite3 `db.transaction(fn)()` commits unless `fn` THROWS. A plain `return err(...)` from
 * inside the tx would commit whatever was written before the failure (and memoise the failure under
 * the entry's idempotency key). `AccrualAbort` is the ONLY abort that rolls a half-written pair back.
 *
 * ## Idempotency, on the row and on the rows
 *
 * The create key is unique per workspace; the post and the Storno keep their own key on the row.
 * The same key replays the stored result and writes nothing; a different key on an already posted
 * accrual is `already_posted` (never a second pair). The conformance gate's double call proves it
 * against every row of every table, and `test/accruals/a38-accruals.test.mjs` counts the journal.
 */

import { fingerprintOf, movedSince, seenGuard } from './seen.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result, Err } from '../result.js';
import { requireString, requireDate, optionalText, optionalId } from '../ledger/inputGuards.js';
import type { LineInput } from '../ledger/postEntry.js';
import { carryCostCentre } from '../ledger/postEntry.js';
import { bookMirrorWithEntry, reverseOwnedEntry } from '../ledger/reverseEntry.js';
import { applySavedView } from '../customization/views.js';
import { baseCurrencyOf } from '../fx/rates.js';
import {
  ACCRUAL_KINDS,
  ACCRUAL_KIND_RULES,
  ACCRUAL_SOURCE,
  ACCRUAL_STATUSES,
  DISPOSAL_SOURCE_REF_PREFIX,
  isDisposalSourceRef,
  accountByNumber,
  accrualLinesOf,
  describeLines,
  findAccount,
  firstDayAfter,
  isAccrualKind,
  isPositiveMinor,
  mirrorLinesOf,
  reservedBalanceAccountReason,
} from './lines.js';
import type { AccountRef, AccrualKind, AccrualStatus, LineView } from './lines.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

/**
 * The owner of every `accrual` entry and its mirrors in `OWNED_REVERSAL_SOURCES`. The token names the
 * verb an OUTSIDE caller must use (the raw `reverse_entry` answers `owned_by accrual_reverse`), so the
 * pair's own automatic Rückbuchung is minted under it as well: B and D exist only as halves of a pair.
 */
const ACCRUAL_OWNER = 'accrual_reverse';

/** The abort that rolls a half-written pair back. Thrown inside the tx, translated outside it. */
class AccrualAbort {
  constructor(public readonly result: Err) {}
}

function runGuarded<T extends Result>(body: () => T): T | Err {
  try {
    return body();
  } catch (e) {
    if (e instanceof AccrualAbort) return e.result;
    throw e;
  }
}

/** The G00 saved-view entity kind the list verb resolves views against. */
const ACCRUAL_ENTITY_KIND = 'accrual';

/** Every column the pair is made of. */
const draftFingerprint = (r: AccrualRow): string =>
  fingerprintOf(['accrual', r.id, r.kind, r.period_end, r.reversal_date, r.amount_minor, r.balance_account_id, r.contra_account_id, r.cost_center_id, r.description, r.source_ref]);

interface AccrualRow {
  id: string;
  workspace_id: string;
  kind: AccrualKind;
  period_end: string;
  reversal_date: string;
  amount_minor: number;
  balance_account_id: string;
  contra_account_id: string;
  cost_center_id: string | null;
  description: string;
  source_ref: string | null;
  status: AccrualStatus;
  entry_id: string | null;
  reversal_entry_id: string | null;
  storno_entry_id: string | null;
  storno_reversal_entry_id: string | null;
  idempotency_key: string;
  post_idempotency_key: string | null;
  reverse_idempotency_key: string | null;
  created_by: string;
  created_at: string;
  posted_at: string | null;
  posted_by: string | null;
  reversed_at: string | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  discarded_at: string | null;
  discard_reason: string | null;
  updated_at: string;
}

/** The accrual as every verb returns it. Camel-cased, ISO dates, integer minor units (P11). */
export interface AccrualView {
  readonly id: string;
  readonly kind: AccrualKind;
  readonly periodEnd: string;
  readonly reversalDate: string;
  readonly amountMinor: number;
  readonly balanceAccountId: string;
  readonly balanceAccountNumber: string;
  readonly contraAccountId: string;
  readonly contraAccountNumber: string;
  readonly contraAccountName: string;
  readonly costCenterId: string | null;
  readonly description: string;
  readonly sourceRef: string | null;
  readonly status: AccrualStatus;
  readonly entryId: string | null;
  readonly reversalEntryId: string | null;
  readonly stornoEntryId: string | null;
  readonly stornoReversalEntryId: string | null;
  /** D192: the date the Storno C is booked on (null until reversed), so a list can say from when. */
  readonly stornoDate: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly postedAt: string | null;
  readonly postedBy: string | null;
  readonly reversedAt: string | null;
  readonly reversedBy: string | null;
  readonly reverseReason: string | null;
  readonly discardedAt: string | null;
  readonly discardReason: string | null;
  /** What a booking of this draft depends on, in one word: send it back as `seen`. Null once it is no draft. */
  readonly fingerprint: string | null;
}

const COLUMNS =
  'id, workspace_id, kind, period_end, reversal_date, amount_minor, balance_account_id, contra_account_id, cost_center_id, description, source_ref, status, entry_id, reversal_entry_id, storno_entry_id, storno_reversal_entry_id, idempotency_key, post_idempotency_key, reverse_idempotency_key, created_by, created_at, posted_at, posted_by, reversed_at, reversed_by, reverse_reason, discarded_at, discard_reason, updated_at';

function readRow(ctx: WorkspaceContext, accrualId: string): AccrualRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, accrualId) as AccrualRow | undefined;
}

function viewOf(ctx: WorkspaceContext, row: AccrualRow): AccrualView {
  const numbers = ctx.store.db
    .prepare('SELECT id, number, name FROM account WHERE workspace_id = ? AND id IN (?, ?)')
    .all(ctx.workspaceId, row.balance_account_id, row.contra_account_id) as { id: string; number: string; name: string }[];
  const byId = new Map(numbers.map((a) => [a.id, a]));
  const storno =
    row.storno_entry_id === null
      ? undefined
      : (ctx.store.db
          .prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, row.storno_entry_id) as { date: string } | undefined);
  return {
    id: row.id,
    kind: row.kind,
    periodEnd: row.period_end,
    reversalDate: row.reversal_date,
    amountMinor: row.amount_minor,
    balanceAccountId: row.balance_account_id,
    balanceAccountNumber: byId.get(row.balance_account_id)?.number ?? '',
    contraAccountId: row.contra_account_id,
    contraAccountNumber: byId.get(row.contra_account_id)?.number ?? '',
    contraAccountName: byId.get(row.contra_account_id)?.name ?? '',
    costCenterId: row.cost_center_id,
    description: row.description,
    sourceRef: row.source_ref,
    status: row.status,
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    stornoEntryId: row.storno_entry_id,
    stornoReversalEntryId: row.storno_reversal_entry_id,
    stornoDate: storno?.date ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    postedAt: row.posted_at,
    postedBy: row.posted_by,
    reversedAt: row.reversed_at,
    reversedBy: row.reversed_by,
    reverseReason: row.reverse_reason,
    discardedAt: row.discarded_at,
    discardReason: row.discard_reason,
    fingerprint: row.status === 'draft' ? draftFingerprint(row) : null,
  };
}

function linesOfRow(row: AccrualRow): LineInput[] {
  return accrualLinesOf({
    kind: row.kind,
    amountMinor: row.amount_minor,
    balanceAccountId: row.balance_account_id,
    contraAccountId: row.contra_account_id,
    costCenterId: row.cost_center_id,
  });
}

/**
 * The draft's full answer: the row, its lines dated `periodEnd`, the reversal lines dated the day
 * after, and the base currency every figure is denominated in (named on the answer that carries the
 * numbers, so no surface holds a second read open to label them: the A03 year-close precedent).
 */
function draftAnswer(ctx: WorkspaceContext, row: AccrualRow): { accrual: AccrualView; lines: LineView[]; reversalLines: LineView[]; baseCurrency: string } {
  const lines = linesOfRow(row);
  return {
    accrual: viewOf(ctx, row),
    lines: describeLines(ctx, lines, row.period_end),
    reversalLines: describeLines(ctx, mirrorLinesOf(lines), row.reversal_date),
    baseCurrency: baseCurrencyOf(ctx),
  };
}

export interface AccrualCreateInput {
  kind: string;
  periodEnd: string;
  amountMinor: number;
  /** Account NUMBER or id of the P&L account (income for the income kinds, expense for the expense kinds). */
  contraAccount: string;
  description: string;
  sourceRef?: string;
  costCenterId?: string;
  /** Base currency only in v1 (§H-FX): anything else is `invalid_currency`. */
  currency?: string;
  /**
   * D235 (D03 US-D03.34): the balance-sheet account NUMBER or id the accrual books instead of the kind's statutory
   * one (1300 or 2300). Omitted: the kind's own account, as before. Named: an active ASSET account for the kinds that
   * debit the balance side (prepaid_expense, accrued_income), an active LIABILITY account for the kinds that credit
   * it (accrued_expense, deferred_income); anything else is `invalid_account`. The sales-order year-end proposal
   * passes `sales_orders.year_end_accrual_account` through it.
   */
  balanceAccount?: string;
  idempotencyKey: string;
}

/**
 * Describe an Abgrenzung and store it as a DRAFT. Nothing is written to the journal; the answer
 * carries the lines the post will write, from the same function.
 */
export function accrualCreate(ctx: WorkspaceContext, input: AccrualCreateInput): Result {
  return createDraft(ctx, input, false);
}

/** The accounts and the cost centre a draft names, by the rules of its kind: the one check of the create and the change. §H-TENANT. */
function draftAccounts(
  ctx: WorkspaceContext,
  input: { kind: AccrualKind; contraAccount: string; balanceAccount?: string | undefined; costCenterId?: string | undefined },
): Result<{ contra: AccountRef; balance: AccountRef }> {
  const rule = ACCRUAL_KIND_RULES[input.kind];
  const contra = findAccount(ctx, input.contraAccount);
  if (contra === undefined) {
    return err('invalid_account', { account: input.contraAccount, reason: 'contra_not_found' });
  }
  if (contra.type !== 'income' && contra.type !== 'expense') {
    return err('invalid_account', { account: contra.number, type: contra.type, reason: 'contra_must_be_income_or_expense' });
  }
  if (contra.type !== rule.contraType) {
    return err('invalid_account', {
      account: contra.number,
      type: contra.type,
      kind: input.kind,
      expected: rule.contraType,
      reason: 'kind_account_type_mismatch',
    });
  }
  if (contra.archived === 1) {
    return err('invalid_account', { account: contra.number, reason: 'archived' });
  }
  let balance: AccountRef | undefined;
  if (input.balanceAccount === undefined) {
    balance = accountByNumber(ctx, rule.balanceAccountNumber);
    if (balance === undefined) {
      return err('missing_account', { number: rule.balanceAccountNumber, reason: 'seed the statutory Rechnungsabgrenzung account (A01) before accruing' });
    }
  } else {
    // D235 (D03 US-D03.34): a chosen balance account, of the type the kind's balance side needs (§H-TENANT lookup).
    balance = findAccount(ctx, input.balanceAccount);
    const expected = rule.balanceSide === 'debit' ? 'asset' : 'liability';
    if (balance === undefined) {
      return err('invalid_account', { account: input.balanceAccount, reason: 'balance_not_found' });
    }
    if (balance.type !== expected) {
      return err('invalid_account', { account: balance.number, type: balance.type, kind: input.kind, expected, reason: 'balance_account_type_mismatch' });
    }
    if (balance.archived === 1) {
      return err('invalid_account', { account: balance.number, reason: 'archived' });
    }
    // D235 security finding: never a control, VAT, cash or bank account, the set the bank rules refuse as well.
    const reserved = reservedBalanceAccountReason(ctx, balance);
    if (reserved !== null) {
      return err('invalid_account', { account: balance.number, reason: reserved });
    }
  }
  if (input.costCenterId !== undefined) {
    const cc = ctx.store.db
      .prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.costCenterId) as { id: string } | undefined;
    if (cc === undefined) return err('not_found', { costCenterId: input.costCenterId });
  }
  return ok({ contra, balance });
}

/**
 * The ONE create body: `accrual_create` calls it with `allowDisposalRef` false, H06's
 * `postDisposalAbgrenzungWithin` with true (D192: only the disposal writes the reserved namespace).
 */
function createDraft(ctx: WorkspaceContext, input: AccrualCreateInput, allowDisposalRef: boolean): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (!allowDisposalRef && isDisposalSourceRef(input.sourceRef)) {
    return err('reserved_source_ref', {
      field: 'sourceRef',
      prefix: DISPOSAL_SOURCE_REF_PREFIX,
      hint: 'this reference is reserved for the Abgrenzung asset_dispose posts itself for a sale across a year end',
    });
  }

  const guard =
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    requireDate(input.periodEnd, 'periodEnd') ??
    requireString(input.contraAccount, 'contraAccount') ??
    requireString(input.description, 'description') ??
    optionalText(input.sourceRef, 'sourceRef') ??
    optionalId(input.costCenterId, 'costCenterId') ??
    optionalId(input.currency, 'currency') ??
    optionalId(input.balanceAccount, 'balanceAccount');
  if (guard) return guard;

  if (!isAccrualKind(input.kind)) {
    return err('invalid_kind', { kind: input.kind, allowed: [...ACCRUAL_KINDS] });
  }
  if (!isPositiveMinor(input.amountMinor)) {
    return err('invalid_amount', { amountMinor: input.amountMinor, reason: 'a positive integer of minor units' });
  }
  const base = baseCurrencyOf(ctx);
  if (input.currency !== undefined && input.currency !== base) {
    return err('invalid_currency', { currency: input.currency, baseCurrency: base, reason: 'an accrual is a base-currency posting' });
  }

  // §H-IDEMPOTENT: the same create key replays the draft it made, whatever state it is in now.
  const existing = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(ctx.workspaceId, input.idempotencyKey) as AccrualRow | undefined;
  if (existing !== undefined) return ok(draftAnswer(ctx, existing));

  const accounts = draftAccounts(ctx, { ...input, kind: input.kind });
  if (!accounts.ok) return accounts;
  const { contra, balance } = accounts;

  const id = ctx.ids.next('accrual');
  const at = ctx.clock.now();
  const reversalDate = firstDayAfter(input.periodEnd);
  ctx.store.tx(() => {
    ctx.store.db
      .prepare(
        `INSERT INTO accrual (id, workspace_id, kind, period_end, reversal_date, amount_minor, balance_account_id,
           contra_account_id, cost_center_id, description, source_ref, status, idempotency_key, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        input.kind,
        input.periodEnd,
        reversalDate,
        input.amountMinor,
        balance.id,
        contra.id,
        input.costCenterId ?? null,
        input.description,
        input.sourceRef ?? null,
        input.idempotencyKey,
        ctx.actor,
        at,
        at,
      );
    ctx.audit.record({ entityKind: 'accrual', entityId: id, action: 'create', actor: ctx.actor, at });
  });
  const row = readRow(ctx, id);
  if (row === undefined) return err('not_found', { accrualId: id });
  return ok(draftAnswer(ctx, row));
}

export interface AccrualUpdateInput {
  accrualId: string;
  kind?: string;
  periodEnd?: string;
  amountMinor?: number;
  contraAccount?: string;
  description?: string;
  /** `null` takes it away. */
  sourceRef?: string | null;
  costCenterId?: string | null;
  balanceAccount?: string;
  idempotencyKey: string;
}

const ACCRUAL_PATCH_FIELDS = ['kind', 'periodEnd', 'amountMinor', 'contraAccount', 'description', 'sourceRef', 'costCenterId', 'balanceAccount'] as const;

/**
 * Change a DRAFT (G22 §11.5): the fields named, judged as the create judges them. Nothing is posted, and a posted,
 * reversed or discarded one is refused: what is booked is changed by its reversal only (the row's own trigger holds it).
 */
export function accrualUpdate(ctx: WorkspaceContext, input: AccrualUpdateInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.accrualId, 'accrualId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (ACCRUAL_PATCH_FIELDS.every((f) => input[f] === undefined)) return err('invalid_input', { field: 'accrualId', reason: 'name at least one field to change', fields: [...ACCRUAL_PATCH_FIELDS] });
  const done = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'accrual_update');
  if (done !== undefined) return done;

  // Read and judged under the write lock: Studio and an agent's server share one file, and a draft read before the lock
  // may have been posted or changed by the other one meanwhile.
  return ctx.store.tx(() => {
    const row = readRow(ctx, input.accrualId);
    if (row === undefined) return err('not_found', { accrualId: input.accrualId });
    if (isDisposalSourceRef(row.source_ref) || isDisposalSourceRef(input.sourceRef ?? undefined)) {
      return err('reserved_source_ref', { field: 'sourceRef', prefix: DISPOSAL_SOURCE_REF_PREFIX, hint: 'an Abgrenzung of a fixed-asset disposal belongs to that disposal' });
    }
    if (row.status === 'discarded') return err('draft_discarded', { accrualId: row.id, discardedAt: row.discarded_at });
    if (row.status !== 'draft') return err('already_posted', { accrualId: row.id, entryId: row.entry_id });

    const kind = input.kind ?? row.kind;
    const periodEnd = input.periodEnd ?? row.period_end;
    const amountMinor = input.amountMinor ?? row.amount_minor;
    const description = input.description ?? row.description;
    const sourceRef = input.sourceRef === undefined ? row.source_ref : input.sourceRef;
    const costCenterId = input.costCenterId === undefined ? row.cost_center_id : input.costCenterId;
    const bad =
      requireDate(periodEnd, 'periodEnd') ??
      (input.contraAccount === undefined ? null : requireString(input.contraAccount, 'contraAccount')) ??
      requireString(description, 'description') ??
      optionalText(sourceRef ?? undefined, 'sourceRef') ??
      optionalId(costCenterId ?? undefined, 'costCenterId') ??
      optionalId(input.balanceAccount, 'balanceAccount');
    if (bad) return bad;
    if (!isAccrualKind(kind)) return err('invalid_kind', { kind, allowed: [...ACCRUAL_KINDS] });
    if (!isPositiveMinor(amountMinor)) return err('invalid_amount', { amountMinor, reason: 'a positive integer of minor units' });
    const accounts = draftAccounts(ctx, { kind, contraAccount: input.contraAccount ?? row.contra_account_id, balanceAccount: input.balanceAccount, costCenterId: costCenterId ?? undefined });
    if (!accounts.ok) return accounts;
    // An account a person or a proposal chose stays while the kind books the same side; otherwise the kind's own counts.
    const keeps = input.balanceAccount === undefined && ACCRUAL_KIND_RULES[kind].balanceSide === ACCRUAL_KIND_RULES[row.kind].balanceSide;
    const balanceId = keeps ? row.balance_account_id : accounts.balance.id;

    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'accrual_update', () => {
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `UPDATE accrual SET kind = ?, period_end = ?, reversal_date = ?, amount_minor = ?, balance_account_id = ?, contra_account_id = ?,
                  cost_center_id = ?, description = ?, source_ref = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
        )
        .run(kind, periodEnd, firstDayAfter(periodEnd), amountMinor, balanceId, accounts.contra.id, costCenterId, description, sourceRef, at, ctx.workspaceId, row.id);
      ctx.audit.record({ entityKind: 'accrual', entityId: row.id, action: 'update', actor: ctx.actor, at });
      // `changedFrom` says which draft was changed: a caller that knew another one has not seen all of this one.
      return ok({ ...draftAnswer(ctx, readRow(ctx, row.id) ?? row), changedFrom: draftFingerprint(row) });
    });
  });
}

export interface AccrualIdInput {
  accrualId: string;
}

/** One accrual with its lines, reversal lines and the journal entries it has produced so far. */
export function accrualGet(ctx: WorkspaceContext, input: AccrualIdInput): Result {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const guard = requireString(input.accrualId, 'accrualId');
  if (guard) return guard;
  const row = readRow(ctx, input.accrualId);
  if (row === undefined) return err('not_found', { accrualId: input.accrualId });
  return ok({ ...draftAnswer(ctx, row), entries: entriesOf(row) });
}

/** The journal entries an accrual points at, in the order they were minted, each with its role. */
function entriesOf(row: AccrualRow): { role: 'accrual' | 'reversal' | 'storno' | 'storno_reversal'; entryId: string; date: string }[] {
  const out: { role: 'accrual' | 'reversal' | 'storno' | 'storno_reversal'; entryId: string; date: string }[] = [];
  if (row.entry_id !== null) out.push({ role: 'accrual', entryId: row.entry_id, date: row.period_end });
  if (row.reversal_entry_id !== null) out.push({ role: 'reversal', entryId: row.reversal_entry_id, date: row.reversal_date });
  if (row.storno_entry_id !== null) out.push({ role: 'storno', entryId: row.storno_entry_id, date: row.period_end });
  if (row.storno_reversal_entry_id !== null) out.push({ role: 'storno_reversal', entryId: row.storno_reversal_entry_id, date: row.reversal_date });
  return out;
}

export interface AccrualListInput {
  /** From this day on. With `periodEnd` the days between the two, both included; without it `periodEnd` is one exact day. */
  periodStart?: string;
  periodEnd?: string;
  status?: string;
  kind?: string;
  savedViewId?: string;
}

/**
 * List accruals, newest period first. `totalMinor` sums the live ones (draft and posted): what the
 * period carries or is about to carry, never the reversed or discarded.
 */
export function accrualList(ctx: WorkspaceContext, input: AccrualListInput = {}): Result {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const guard =
    optionalId(input.periodStart, 'periodStart') ??
    optionalId(input.periodEnd, 'periodEnd') ??
    optionalId(input.status, 'status') ??
    optionalId(input.kind, 'kind') ??
    optionalId(input.savedViewId, 'savedViewId');
  if (guard) return guard;
  for (const field of ['periodStart', 'periodEnd'] as const) {
    const dateGuard = input[field] === undefined ? null : requireDate(input[field], field);
    if (dateGuard) return dateGuard;
  }

  // The G00 saved-view seam: a view's stored filters sit underneath anything named explicitly.
  const viewed = applySavedView(ctx, ACCRUAL_ENTITY_KIND, input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;

  if (filter.status !== undefined && !(ACCRUAL_STATUSES as readonly string[]).includes(filter.status)) {
    return err('invalid_input', { field: 'status', allowed: [...ACCRUAL_STATUSES] });
  }
  if (filter.kind !== undefined && !isAccrualKind(filter.kind)) {
    return err('invalid_kind', { kind: filter.kind, allowed: [...ACCRUAL_KINDS] });
  }

  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (filter.periodStart !== undefined) {
    clauses.push('period_end >= ?');
    params.push(filter.periodStart);
  }
  if (filter.periodEnd !== undefined) {
    clauses.push(filter.periodStart === undefined ? 'period_end = ?' : 'period_end <= ?');
    params.push(filter.periodEnd);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.kind !== undefined) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  const rows = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE ${clauses.join(' AND ')} ORDER BY period_end DESC, created_at ASC, id ASC`)
    .all(...params) as AccrualRow[];

  const accruals = rows.map((r) => viewOf(ctx, r));
  const totalMinor = rows.filter((r) => r.status === 'draft' || r.status === 'posted').reduce((s, r) => s + r.amount_minor, 0);
  return ok({ accruals, totalMinor, baseCurrency: baseCurrencyOf(ctx) });
}

export interface AccrualDiscardInput {
  accrualId: string;
  reason?: string;
  /** The `fingerprint` the caller was shown: another draft than that is not taken away. */
  seen?: string;
  idempotencyKey: string;
}

/** Retire a draft. Never a DELETE: the row stays, `discarded`, with its reason. */
export function accrualDiscard(ctx: WorkspaceContext, input: AccrualDiscardInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.accrualId, 'accrualId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason') ??
    seenGuard(input.seen);
  if (guard) return guard;

  // Read and judged under the write lock: Studio and an agent's server share one file, and a draft read before the lock
  // may have been posted or changed by the other one meanwhile.
  return ctx.store.tx(() => {
    const row = readRow(ctx, input.accrualId);
    if (row === undefined) return err('not_found', { accrualId: input.accrualId });
    // D192: an Abgrenzung a disposal posted belongs to that disposal, whatever its status. It is created
    // and posted in one transaction (never a draft at rest), so `already_posted` below would refuse it too;
    // the namespace is refused FIRST so no future path that leaves such a row a draft can discard it.
    if (isDisposalSourceRef(row.source_ref)) {
      return err('accrual_backs_disposal', {
        accrualId: row.id,
        transactionId: (row.source_ref as string).slice(DISPOSAL_SOURCE_REF_PREFIX.length),
        hint: 'this Abgrenzung belongs to a fixed-asset disposal across a year end; reverse the disposal (asset_transaction_reverse), which takes it back with it',
      });
    }
    if (row.status === 'discarded') {
      // The discard key is kept in the reverse slot: a discarded draft never posts or reverses.
      if (row.reverse_idempotency_key === input.idempotencyKey) return ok({ accrual: viewOf(ctx, row) });
      return err('draft_discarded', { accrualId: row.id, discardedAt: row.discarded_at });
    }
    if (row.status !== 'draft') return err('already_posted', { accrualId: row.id, entryId: row.entry_id });
    if (movedSince(input.seen, draftFingerprint(row))) return err('draft_changed', { accrualId: row.id });

    const at = ctx.clock.now();
    ctx.store.tx(() => {
      ctx.store.db
        .prepare(
          `UPDATE accrual SET status = 'discarded', discarded_at = ?, discard_reason = ?, reverse_idempotency_key = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(at, input.reason ?? null, input.idempotencyKey, at, ctx.workspaceId, row.id);
      ctx.audit.record({ entityKind: 'accrual', entityId: row.id, action: 'discard', actor: ctx.actor, at });
    });
    const after = readRow(ctx, row.id);
    return ok({ accrual: after === undefined ? viewOf(ctx, row) : viewOf(ctx, after) });
  });
}

export interface AccrualPostInput {
  accrualId: string;
  /** The `fingerprint` the caller was shown: a draft that says something else is not posted. */
  seen?: string;
  idempotencyKey: string;
}

/**
 * What a successful post sends back. Declared (see `src/core/result.ts`): the Studio reads
 * `reversalEntryId` and the checklist row binds `entryId`, and a rename of either must be a compile
 * error at the call site rather than an `undefined` in a row.
 */
export type AccrualPostOk = {
  readonly accrualId: string;
  /** Entry A, the accrual dated `periodEnd`. */
  readonly entryId: string;
  /** Entry B, the automatic Rückbuchung dated the first day after. */
  readonly reversalEntryId: string;
  readonly reversalDate: string;
  readonly accrual: AccrualView;
};

/**
 * Post the pair, atomically. A refused second leg (the reversal date locked) rolls the first back,
 * so the books never carry an accrual without its reversal.
 */
export function accrualPost(ctx: WorkspaceContext, input: AccrualPostInput): Result<AccrualPostOk> {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.accrualId, 'accrualId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? seenGuard(input.seen);
  if (guard) return guard;

  // Read and judged under the write lock: Studio and an agent's server share one file, and a draft read before the lock
  // may have been posted or changed by the other one meanwhile.
  return runGuarded(() =>
    ctx.store.tx((): Result<AccrualPostOk> => {
      const row = readRow(ctx, input.accrualId);
      if (row === undefined) return err('not_found', { accrualId: input.accrualId });
      if (row.status === 'discarded') return err('draft_discarded', { accrualId: row.id, discardedAt: row.discarded_at });
      if (row.status !== 'draft') {
        if (row.post_idempotency_key === input.idempotencyKey && row.entry_id !== null && row.reversal_entry_id !== null) {
          return ok<AccrualPostOk>({
            accrualId: row.id,
            entryId: row.entry_id,
            reversalEntryId: row.reversal_entry_id,
            reversalDate: row.reversal_date,
            accrual: viewOf(ctx, row),
          });
        }
        return err('already_posted', { accrualId: row.id, entryId: row.entry_id, postedAt: row.posted_at });
      }
      if (movedSince(input.seen, draftFingerprint(row))) return err('draft_changed', { accrualId: row.id });
      const posted = postPairWithin(ctx, row, input.idempotencyKey);
      // The throw is the ONLY abort that rolls the tx back (a `return` would COMMIT the partial
      // writes and memoise the failure under the entry key).
      if (!posted.ok) throw new AccrualAbort(posted);
      return posted;
    }),
  );
}

/**
 * THE ONE POST BODY (D192): entry A dated `periodEnd`, its automatic Rückbuchung B the next day, the row
 * to `posted`. It opens NO transaction of its own: the caller's must be open and must THROW on a refusal
 * (A may already be written when B is refused), which `accrual_post` and H06's dispose both do.
 */
function postPairWithin(ctx: WorkspaceContext, row: AccrualRow, postKey: string): Result<AccrualPostOk> {
  const lines = linesOfRow(row);
  const posted = postEventInternalChecked(ctx, 'accrual posted', {
    date: row.period_end,
    source: ACCRUAL_SOURCE,
    idempotencyKey: `accrual:${row.id}`,
    description: row.description,
    ...(row.source_ref !== null ? { ref: row.source_ref } : {}),
    lines,
  }, 'accrual_post_internal');
  if (!posted.ok) return err(posted.error, { ...posted, date: row.period_end, leg: 'accrual' });

  const reversal = bookMirrorWithEntry(
    ctx,
    {
      entryId: posted.entryId,
      date: row.reversal_date,
      idempotencyKey: `accrual-rev:${row.id}`,
      description: `Rückbuchung: ${row.description}`,
    },
    ACCRUAL_OWNER,
  );
  // A reversal blocked by a locked next period rolls the accrual entry back TOO (the caller throws).
  if (!reversal.ok) return err(reversal.error, { ...reversal, date: row.reversal_date, leg: 'reversal' });

  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `UPDATE accrual SET status = 'posted', entry_id = ?, reversal_entry_id = ?, post_idempotency_key = ?,
         posted_at = ?, posted_by = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(posted.entryId, reversal.reversalId, postKey, at, ctx.actor, at, ctx.workspaceId, row.id);
  ctx.audit.record({ entityKind: 'accrual', entityId: row.id, action: 'post', actor: ctx.actor, at });

  const after = readRow(ctx, row.id);
  if (after === undefined) return err('not_found', { accrualId: row.id });
  return ok<AccrualPostOk>({
    accrualId: row.id,
    entryId: posted.entryId,
    reversalEntryId: reversal.reversalId,
    reversalDate: row.reversal_date,
    accrual: viewOf(ctx, after),
  });
}

/** What H06 asks A38 to post for a sale across a year end (D192 point 11). */
export interface DisposalAbgrenzungInput {
  kind: 'accrued_income' | 'deferred_income';
  periodEnd: string;
  amountMinor: number;
  /** The sale line's account (an income account), by id. */
  contraAccountId: string;
  costCenterId: string | null;
  description: string;
  /** The disposal row's id: the accrual's `source_ref` becomes `asset_transaction:<id>`. */
  disposalTransactionId: string;
}

/**
 * D192 (owner option b, 10.11.2026): create AND post the Abgrenzung of a disposal, inside the
 * disposal's open transaction, through the same create and post bodies the `accrual_*` verbs run. The
 * caller THROWS on a refusal. Keys are minted from the disposal row id, so a replay of the dispose
 * (answered before this runs) can never post a second one, and the schema's `accrual_one_per_disposal`
 * stops any other writer.
 */
export function postDisposalAbgrenzungWithin(ctx: WorkspaceContext, input: DisposalAbgrenzungInput): Result<AccrualPostOk> {
  const sourceRef = `${DISPOSAL_SOURCE_REF_PREFIX}${input.disposalTransactionId}`;
  // MINTED (K1): `accrual_create` replays any draft stored under the same key, so a key a caller could
  // compute (`<prefix>:<txnId>`) could be claimed first and its draft posted as the disposal's. The
  // minted suffix makes the key unknowable; the read-back below is the proof the row is this call's own.
  const createKey = `asset_disposal_abgrenzung:${input.disposalTransactionId}:${ctx.ids.next('abg')}`;
  const created = createDraft(
    ctx,
    {
      kind: input.kind,
      periodEnd: input.periodEnd,
      amountMinor: input.amountMinor,
      contraAccount: input.contraAccountId,
      description: input.description,
      sourceRef,
      ...(input.costCenterId !== null ? { costCenterId: input.costCenterId } : {}),
      idempotencyKey: createKey,
    },
    true,
  );
  if (!created.ok) return err(created.error, { ...created, leg: 'abgrenzung' });
  const row = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(ctx.workspaceId, createKey) as AccrualRow | undefined;
  if (row === undefined || row.source_ref !== sourceRef || row.status !== 'draft' || row.amount_minor !== input.amountMinor) {
    return err('inner_write_not_own', { inner: 'accrual_create', expected: { sourceRef, amountMinor: input.amountMinor }, found: row === undefined ? null : { sourceRef: row.source_ref, status: row.status } });
  }
  return postPairWithin(ctx, row, createKey);
}

/** The accrual a disposal posted, or undefined (§H-TENANT: this workspace only). */
export function disposalAbgrenzungOf(ctx: WorkspaceContext, disposalTransactionId: string): AccrualView | undefined {
  const row = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE workspace_id = ? AND source_ref = ?`)
    .get(ctx.workspaceId, `${DISPOSAL_SOURCE_REF_PREFIX}${disposalTransactionId}`) as AccrualRow | undefined;
  return row === undefined ? undefined : viewOf(ctx, row);
}

export interface AccrualReverseInput {
  accrualId: string;
  reason?: string;
  idempotencyKey: string;
}

/** What a successful Storno sends back: the ids of the MIRROR pair, never A or B. Declared. */
export type AccrualReverseOk = {
  readonly accrualId: string;
  /** Entry C, the mirror of A dated `periodEnd`. */
  readonly stornoEntryId: string;
  /** Entry D, the reversal of C dated the reversal date. */
  readonly stornoReversalEntryId: string;
  readonly accrual: AccrualView;
};

/**
 * Revert a posted accrual without editing history: the mirror pair C + D, in one transaction. After
 * it, every account nets to zero in both periods and each of the four entries carries exactly one
 * reversal.
 */
export function accrualReverse(ctx: WorkspaceContext, input: AccrualReverseInput): Result<AccrualReverseOk> {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.accrualId, 'accrualId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => reverseLocked(ctx, input));
}

function reverseLocked(ctx: WorkspaceContext, input: AccrualReverseInput): Result<AccrualReverseOk> {
  const row = readRow(ctx, input.accrualId);
  if (row === undefined) return err('not_found', { accrualId: input.accrualId });
  if (row.status === 'draft' || row.status === 'discarded') return err('not_posted', { accrualId: row.id, status: row.status });
  if (row.status === 'reversed') {
    if (row.reverse_idempotency_key === input.idempotencyKey && row.storno_entry_id !== null && row.storno_reversal_entry_id !== null) {
      return ok<AccrualReverseOk>({
        accrualId: row.id,
        stornoEntryId: row.storno_entry_id,
        stornoReversalEntryId: row.storno_reversal_entry_id,
        accrual: viewOf(ctx, row),
      });
    }
    return err('already_reversed', { accrualId: row.id, stornoEntryId: row.storno_entry_id, reversedAt: row.reversed_at });
  }
  if (row.entry_id === null) return err('not_posted', { accrualId: row.id, status: row.status });
  // D192: an Abgrenzung a disposal posted belongs to that disposal; only its reverse takes it back.
  if (isDisposalSourceRef(row.source_ref)) {
    return err('accrual_backs_disposal', {
      accrualId: row.id,
      transactionId: (row.source_ref as string).slice(DISPOSAL_SOURCE_REF_PREFIX.length),
      hint: 'this Abgrenzung was posted by a fixed-asset disposal across a year end; reverse the disposal (asset_transaction_reverse), which takes it back with it',
    });
  }

  return runGuarded(() =>
    ctx.store.tx(() => {
      const reversed = reversePairWithin(ctx, row, {
        reverseKey: input.idempotencyKey,
        reason: input.reason ?? null,
        stornoDate: row.period_end,
        stornoReversalDate: row.reversal_date,
      });
      if (!reversed.ok) throw new AccrualAbort(reversed);
      return reversed;
    }),
  );
}

/** The dates and the key of one Storno pair (D192: the caller chooses the dates). */
interface ReversePairOptions {
  reverseKey: string;
  reason: string | null;
  /** C, the mirror of A. `accrual_reverse` passes `periodEnd`. */
  stornoDate: string;
  /** D, the reversal of C. `accrual_reverse` passes the reversal date. */
  stornoReversalDate: string;
}

/**
 * THE ONE REVERSE BODY (D192): the mirror pair C and D and the row to `reversed`. `accrual_reverse`
 * dates C at `periodEnd` and D at the reversal date (its standalone Storno, unchanged); H06's
 * disposal reverse dates both TODAY, beside its own mirror (D170, OR 957a), because the disposal stays
 * booked in the earlier year and a C on `periodEnd` would misstate both years by the sale price. No
 * transaction of its own: the caller's must be open and must THROW on a refusal.
 */
function reversePairWithin(ctx: WorkspaceContext, row: AccrualRow, opts: ReversePairOptions): Result<AccrualReverseOk> {
  if (row.entry_id === null) return err('not_posted', { accrualId: row.id, status: row.status });
  const originalEntryId = row.entry_id;
  // D285 B2: the Storno mirrors the posted accrual, so its cost centres are carried, never chosen anew.
  const stornoLines = mirrorLinesOf(linesOfRow(row)).map((l) => (l.costCenter !== undefined ? carryCostCentre(l, l.account) : l));
  const description = opts.reason === null ? `Storno: ${row.description}` : `Storno: ${row.description} (${opts.reason})`;
  const storno = postEventInternalChecked(ctx, 'accrual reversed', {
    date: opts.stornoDate,
    source: ACCRUAL_SOURCE,
    idempotencyKey: `accrual-storno:${row.id}`,
    description,
    // The journal carries no storno column; `ref` names the entry this one mirrors.
    ref: originalEntryId,
    lines: stornoLines,
  }, 'accrual_reverse_internal');
  if (!storno.ok) return err(storno.error, { ...storno, date: opts.stornoDate, leg: 'storno' });

  const stornoReversal = reverseOwnedEntry(
    ctx,
    {
      entryId: storno.entryId,
      date: opts.stornoReversalDate,
      idempotencyKey: `accrual-storno-rev:${row.id}`,
      description: `Rückbuchung: ${description}`,
    },
    ACCRUAL_OWNER,
  );
  if (!stornoReversal.ok) return err(stornoReversal.error, { ...stornoReversal, date: opts.stornoReversalDate, leg: 'storno_reversal' });

  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `UPDATE accrual SET status = 'reversed', storno_entry_id = ?, storno_reversal_entry_id = ?, reverse_idempotency_key = ?,
         reversed_at = ?, reversed_by = ?, reverse_reason = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(storno.entryId, stornoReversal.reversalId, opts.reverseKey, at, ctx.actor, opts.reason, at, ctx.workspaceId, row.id);
  ctx.audit.record({ entityKind: 'accrual', entityId: row.id, action: 'reverse', actor: ctx.actor, at });

  const after = readRow(ctx, row.id);
  if (after === undefined) return err('not_found', { accrualId: row.id });
  return ok<AccrualReverseOk>({
    accrualId: row.id,
    stornoEntryId: storno.entryId,
    stornoReversalEntryId: stornoReversal.reversalId,
    accrual: viewOf(ctx, after),
  });
}

/**
 * D192: take back the Abgrenzung a disposal posted, inside the disposal reverse's open transaction,
 * both Storno legs dated `date` (the reverse's own date). Answers ok with null when the disposal posted
 * none, or when it is already reversed (nothing to take back). The caller THROWS on a refusal.
 */
export function reverseDisposalAbgrenzungWithin(
  ctx: WorkspaceContext,
  input: { disposalTransactionId: string; date: string; reason: string | null; idempotencyKey: string },
): Result<{ reversed: AccrualReverseOk | null }> {
  const row = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM accrual WHERE workspace_id = ? AND source_ref = ?`)
    .get(ctx.workspaceId, `${DISPOSAL_SOURCE_REF_PREFIX}${input.disposalTransactionId}`) as AccrualRow | undefined;
  if (row === undefined || row.status !== 'posted') return ok({ reversed: null });
  const reversed = reversePairWithin(ctx, row, {
    reverseKey: input.idempotencyKey,
    reason: input.reason,
    stornoDate: input.date,
    stornoReversalDate: input.date,
  });
  if (!reversed.ok) return err(reversed.error, { ...reversed, leg: 'abgrenzung' });
  return ok({ reversed });
}
