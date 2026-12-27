/**
 * D285 KR2 (US-A01.K31 rg-required, US-A01.K32 rg-missing): the cost-centre rule per account, and the list of booked
 * lines that lack the cost centre their account's rule asks for.
 *
 * ONE CARRIER (KR-17). The rule is master data on the account (`account.cost_center_rule`: `free`, `required`,
 * `never`, `fixed` with `account.cost_center_fixed_id`) and it DERIVES the built switch `account.cost_center_allowed`
 * (`never` gives 0, the other three 1), written in the same UPDATE, so «never» has one carrier. A NULL rule reads the
 * switch as it was (1 `free`, 0 `never`): a book written before KR2 needs no migration. `update_account`'s
 * `costCenterAllowed` keeps the two in step (off sets a set rule to `never`; on lifts a `never` rule to `free`).
 *
 * The settings: `costing.account_rules` (off by default) only shows the rule column and admits the two new values
 * `required` and `fixed` (off: refused `feature_off`; the two built values `free` and `never` are always settable, they
 * are today's switch). Lowering it to off changes no rule already set. `costing.rule_on_balance_accounts` (`refuse` by
 * default, `allow`) keeps `required` and `fixed` to income and expense accounts (else `rule_not_on_balance_account`,
 * KR2-C5); lowering it to refuse changes no rule already set. `costing.missing_axis` (`warn` by default,
 * `refuse`) decides what a posting does with a line that lacks its cost centre; the check itself lives in `postEntry`
 * (`missingAxisLines`), the one door every posting passes. `costing.account_switch` keeps deciding where «never» holds
 * (US-A01.K30, built).
 *
 * «ohne Kostenstelle» (`axisMissingList`): the POSTED lines with no cost centre on an account whose rule is now
 * `required` or `fixed`, never a line of an exempt source (`CC_RULE_EXEMPT_SOURCES`: the year close, FX, the VAT
 * settlement, a reversal, depreciation and disposal), never a line the engine marked as a difference
 * (`journal_line.axis_exempt`), never a line of an entry whose whole reversal chain nets to zero (`chainNetsToZero`:
 * the posted chain members dated within the list's `from` and `to` and in the line's own fiscal year, each storno
 * counting against the member it reverses; a storno of a storno revives the line, KR2-C1, KR2-R2-1). A line booked
 * before the rule was set is listed too: an account switched to required touches no posted line (US-A01.K31 Boundary).
 *
 * §H-TENANT (KR-15): every id is resolved with `workspace_id = ?` in the same query; another workspace's account or
 * cost centre answers `not_found`, and the list reads only entries of the caller's workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalDate } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { CC_RULE_EXEMPT_SOURCES } from '../ledger/postEntry.js';
import { fiscalYearOf } from '../ledger/periods.js';
import { reversalChainOf } from '../ledger/reversalChain.js';

/** The four rules, in the order the Studio offers them (frei, Pflicht, nie, fix). */
export const ACCOUNT_AXIS_RULES = ['free', 'required', 'never', 'fixed'] as const;
export type AccountAxisRule = (typeof ACCOUNT_AXIS_RULES)[number];

/** The rules a line must carry a cost centre under. */
export const AXIS_REQUIRING_RULES: ReadonlySet<string> = new Set(['required', 'fixed']);

/** The setting that admits `required` and `fixed` and shows the column (off by default). */
export const ACCOUNT_RULES_KEY = 'costing.account_rules';
/** The setting that decides what a posting does with a missing cost centre (`warn` by default). */
export const MISSING_AXIS_KEY = 'costing.missing_axis';
/** KR2-C5: whether `required` and `fixed` may be set on a balance-sheet account (`refuse` by default). */
export const RULE_ON_BALANCE_ACCOUNTS_KEY = 'costing.rule_on_balance_accounts';
/** The account types a cost centre belongs on: the P&L (as the project on the line, KR1). */
export const AXIS_RULE_PNL_TYPES: ReadonlySet<string> = new Set(['income', 'expense']);

/** SQL: the effective rule of the account under alias `a` (the set rule, else the built switch). */
export function ACCOUNT_AXIS_RULE_SQL(a: string): string {
  return `COALESCE(${a}.cost_center_rule, CASE WHEN ${a}.cost_center_allowed = 1 THEN 'free' ELSE 'never' END)`;
}

/** The effective rule of one account row. */
export function effectiveAxisRule(row: { cost_center_rule?: string | null; cost_center_allowed: number }): AccountAxisRule {
  const set = row.cost_center_rule;
  if (typeof set === 'string' && (ACCOUNT_AXIS_RULES as readonly string[]).includes(set)) return set as AccountAxisRule;
  return row.cost_center_allowed === 1 ? 'free' : 'never';
}

export interface AccountAxisRuleSetInput {
  accountId: string;
  rule: string;
  /** `fixed` only: the cost centre the account always books on (a live cost centre of this workspace). */
  costCenterId?: string;
}

export type AccountAxisRuleSetOk = {
  readonly accountId: string;
  readonly accountNumber: string;
  readonly rule: AccountAxisRule;
  readonly costCenterId: string | null;
  /** The built switch as the rule derives it: false for `never`, true for the other three. */
  readonly costCenterAllowed: boolean;
  /** What the account held before this call, so a caller can put it back. */
  readonly previous: { readonly rule: AccountAxisRule; readonly costCenterId: string | null };
};

/**
 * Set an account's cost-centre rule (US-A01.K31). Writes the rule, the fixed cost centre and the derived
 * `cost_center_allowed` in one UPDATE of the account row; no posted line is touched. Setting the rule an account
 * already holds writes the same values again, so a repeated call leaves the rows as the first left them.
 */
export function accountAxisRuleSet(ctx: WorkspaceContext, input: AccountAxisRuleSetInput): Result<AccountAxisRuleSetOk> {
  const guard = requireString(input.accountId, 'accountId') ?? requireString(input.rule, 'rule');
  if (guard) return guard;
  if (!(ACCOUNT_AXIS_RULES as readonly string[]).includes(input.rule)) {
    return err('invalid_input', { field: 'rule', allowed: [...ACCOUNT_AXIS_RULES] });
  }
  const rule = input.rule as AccountAxisRule;
  if (input.costCenterId !== undefined && (typeof input.costCenterId !== 'string' || input.costCenterId.length === 0)) {
    return err('invalid_input', { field: 'costCenterId' });
  }
  if (rule === 'fixed' && input.costCenterId === undefined) {
    return err('invalid_input', { field: 'costCenterId', reason: 'the rule fixed names its cost centre' });
  }
  if (rule !== 'fixed' && input.costCenterId !== undefined) {
    return err('invalid_input', { field: 'costCenterId', reason: 'only the rule fixed names a cost centre' });
  }

  // §H-TENANT: the account of THIS workspace, else not_found (an account of another workspace is never read).
  const acc = ctx.store.db
    .prepare('SELECT id, number, type, cost_center_allowed, cost_center_rule, cost_center_fixed_id FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.accountId) as
    | { id: string; number: string; type: string; cost_center_allowed: number; cost_center_rule: string | null; cost_center_fixed_id: string | null }
    | undefined;
  if (acc === undefined) return err('not_found', { accountId: input.accountId });

  if (AXIS_REQUIRING_RULES.has(rule) && getSetting<string>(ctx, ACCOUNT_RULES_KEY) !== 'on') {
    return err('feature_off', { setting: ACCOUNT_RULES_KEY, field: 'rule', rule });
  }
  // KR2-C5: `required` or `fixed` on a balance-sheet account (1100 Debitoren «Pflicht» stops every invoice and payment
  // under refuse) only when the company allows it; `free` and `never` stay settable on any account.
  if (
    AXIS_REQUIRING_RULES.has(rule) &&
    !AXIS_RULE_PNL_TYPES.has(acc.type) &&
    getSetting<string>(ctx, RULE_ON_BALANCE_ACCOUNTS_KEY) !== 'allow'
  ) {
    return err('rule_not_on_balance_account', {
      accountId: acc.id,
      accountNumber: acc.number,
      accountType: acc.type,
      rule,
      setting: RULE_ON_BALANCE_ACCOUNTS_KEY,
      hint: 'a cost centre belongs on an income or expense account; set costing.rule_on_balance_accounts to allow to put this rule on a balance-sheet account',
    });
  }

  if (rule === 'fixed') {
    const cc = ctx.store.db
      .prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.costCenterId) as { archived: number } | undefined;
    if (cc === undefined) return err('not_found', { costCenterId: input.costCenterId });
    if (cc.archived === 1) return err('cost_center_archived', { costCenterId: input.costCenterId });
  }

  const previous = {
    rule: effectiveAxisRule(acc),
    costCenterId: acc.cost_center_rule === 'fixed' ? acc.cost_center_fixed_id : null,
  };
  const fixedId = rule === 'fixed' ? (input.costCenterId as string) : null;
  const allowed = rule === 'never' ? 0 : 1;
  ctx.store.db
    .prepare('UPDATE account SET cost_center_rule = ?, cost_center_fixed_id = ?, cost_center_allowed = ? WHERE workspace_id = ? AND id = ?')
    .run(rule, fixedId, allowed, ctx.workspaceId, acc.id);
  return ok<AccountAxisRuleSetOk>({
    accountId: acc.id,
    accountNumber: acc.number,
    rule,
    costCenterId: fixedId,
    costCenterAllowed: allowed === 1,
    previous,
  });
}

export interface AxisMissingListInput {
  from?: string;
  to?: string;
  accountId?: string;
  limit?: number;
}

export type AxisMissingLine = {
  readonly entryId: string;
  readonly lineId: string;
  readonly date: string;
  readonly description: string | null;
  readonly source: string;
  readonly accountId: string;
  readonly accountNumber: string;
  readonly accountName: string;
  readonly rule: AccountAxisRule;
  readonly debitMinor: number;
  readonly creditMinor: number;
};

export type AxisMissingListOk = {
  /** How many lines are «ohne Kostenstelle» under the filter, whatever the limit. */
  readonly count: number;
  /** The lines, oldest first, at most `limit` of them. */
  readonly lines: readonly AxisMissingLine[];
  /** The setting a posting is judged by now (`warn` or `refuse`). */
  readonly missingAxis: string;
};

/** `workspace.fiscal_year_start` as `MM-DD`, `01-01` when unset (the A03 default). */
function workspaceFiscalYearStart(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { fiscal_year_start: string | null }
    | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

/**
 * Does the reversal chain of `entryId` net to zero for the range (KR2-R2-1, L-30)? The chain is the shared walk
 * (`reversalChainOf`: the entry, its posted reversal, the reversal of that, ..., §H-TENANT). Its signed count is read
 * over the members dated inside the range (`from` to `to`) AND in the entry's own fiscal year (A03 `fiscalYearOf`):
 * +1 for the entry and every even depth, -1 for every odd depth. Zero closes the gap; anything else (a Storno of a
 * Storno that revived the line, a reversal after `to` or in another fiscal year) leaves it open. Never a parity
 * test and never one hop: a reversal dated before its target and before `from` (KR2-R2-4) does not count either.
 */
function chainNetsToZero(ctx: WorkspaceContext, entryId: string, from: string, to: string, fiscalYearStart: string): boolean {
  const chain = reversalChainOf(ctx, entryId);
  const root = chain[0];
  if (root === undefined) return false;
  const year = fiscalYearOf(root.date, fiscalYearStart);
  let sum = 0;
  for (const m of chain) {
    if (m.date < from || m.date > to || fiscalYearOf(m.date, fiscalYearStart) !== year) continue;
    sum += m.depth % 2 === 0 ? 1 : -1;
  }
  return sum === 0;
}

/**
 * «ohne Kostenstelle» (US-A01.K32): the posted lines without a cost centre on accounts whose rule is `required` or
 * `fixed`. Reads only; the exemptions are the posting check's own (the source set, the difference mark), plus an entry
 * whose reversal chain nets to zero for the range (`chainNetsToZero`). §H-TENANT: an `accountId` of another workspace
 * answers `not_found`; the rows come only from entries of the caller's workspace, and the chain walk names it too.
 */
export function axisMissingList(ctx: WorkspaceContext, input: AxisMissingListInput = {}): Result<AxisMissingListOk> {
  const guard = optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to');
  if (guard) return guard;
  if (input.accountId !== undefined && (typeof input.accountId !== 'string' || input.accountId.length === 0)) {
    return err('invalid_input', { field: 'accountId' });
  }
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT)) {
    return err('invalid_input', { field: 'limit', min: 1, max: MAX_LIMIT });
  }
  if (input.accountId !== undefined) {
    const acc = ctx.store.db.prepare('SELECT 1 AS x FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.accountId);
    if (acc === undefined) return err('not_found', { accountId: input.accountId });
  }

  const exempt = [...CC_RULE_EXEMPT_SOURCES];
  const clauses = [
    'e.workspace_id = ?',
    "e.status = 'posted'",
    'l.cost_center_id IS NULL',
    'l.axis_exempt IS NULL',
    "a.cost_center_rule IN ('required', 'fixed')",
    `e.source NOT IN (${exempt.map(() => '?').join(', ')})`,
  ];
  const params: (string | number)[] = [ctx.workspaceId, ...exempt];
  if (input.from !== undefined) {
    clauses.push('e.date >= ?');
    params.push(input.from);
  }
  if (input.to !== undefined) {
    clauses.push('e.date <= ?');
    params.push(input.to);
  }
  if (input.accountId !== undefined) {
    clauses.push('a.id = ?');
    params.push(input.accountId);
  }
  // A reversed entry nets to zero with its storno only where the WHOLE chain does (KR2-C1, KR2-R2-1): read it for every
  // candidate entry that has a posted reversal of this workspace, then leave out the entries whose chain nets to zero.
  const fys = workspaceFiscalYearStart(ctx);
  const reversed = ctx.store.db
    .prepare(
      `SELECT DISTINCT e.id AS id
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE ${clauses.join(' AND ')}
          AND EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.status = 'posted')`,
    )
    .all(...params) as { id: string }[];
  const closed = reversed
    .map((r) => r.id)
    .filter((id) => chainNetsToZero(ctx, id, input.from ?? '0000-01-01', input.to ?? '9999-12-31', fys));
  if (closed.length > 0) {
    clauses.push('e.id NOT IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(closed));
  }
  // The account is joined under the entry's workspace, so a line can never borrow another workspace's rule.
  const from = `FROM journal_line l
      JOIN journal_entry e ON e.id = l.entry_id
      JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
     WHERE ${clauses.join(' AND ')}`;
  const count = (ctx.store.db.prepare(`SELECT COUNT(*) AS c ${from}`).get(...params) as { c: number }).c;
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS entryId, l.id AS lineId, e.date AS date, e.description AS description, e.source AS source,
              a.id AS accountId, a.number AS accountNumber, a.name AS accountName, a.cost_center_rule AS rule,
              l.debit_minor AS debitMinor, l.credit_minor AS creditMinor
         ${from}
        ORDER BY e.date, e.created_at, e.id, l.rowid
        LIMIT ?`,
    )
    .all(...params, input.limit ?? DEFAULT_LIMIT) as AxisMissingLine[];
  const textFor = entryTextFor(ctx);
  return ok<AxisMissingListOk>({
    count,
    lines: rows.map((r) => ({ ...r, description: textFor(r.entryId, r.description) })),
    missingAxis: String(getSetting<string>(ctx, MISSING_AXIS_KEY)),
  });
}
