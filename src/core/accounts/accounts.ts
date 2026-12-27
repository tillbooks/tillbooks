/**
 * A01 account management.
 *
 * Accounts are born with the KMU seed and then created, renamed, archived, or deleted. An account
 * that carries postings is never deleted or re-typed (it archives); only an account that never became
 * part of the ledger can be hard-deleted. `number` and `type` are frozen (updateAccount cannot touch
 * them), so the §H-ENUM account-type mapping the whole suite reads stays stable.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalText } from '../ledger/inputGuards.js';
import { applySavedView } from '../customization/views.js';
import { ACCOUNT_TYPES, KMU_CORE_SEED, STATEMENT_VOUCHER_SEED_NUMBERS } from './kmuSeed.js';
import { topUpChartOfAccounts } from './topUp.js';
import type { AccountType } from './kmuSeed.js';
import { groupFactsOf } from '../intercompany/groupFacts.js';
import type { GroupFacts } from '../intercompany/groupFacts.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { namedBy, TILL_CHART } from './holders.js';
import { VAT_ACCOUNTS } from '../ledger/vatTouch.js';
import { refuseArchivedProposal } from '../vat/taxCodes.js';
import { accountLookingLike, cutEnds, readAccountNumber } from './number.js';

interface AccountRow {
  id: string;
  workspace_id: string;
  number: string;
  name: string;
  type: string;
  vat_code_default: string | null;
  cost_center_allowed: number;
  archived: number;
  statement_is_voucher: number | null;
  related_party?: string | null;
  ic_account?: number;
  ic_partner_company?: string | null;
  cost_center_rule?: string | null;
  cost_center_fixed_id?: string | null;
  fx_revaluation?: string | null;
}

/**
 * D142 amendment: the account numbers whose "Beleg = Kontoauszug" is ON by default, checked against the
 * seed at load so the list can never name an account the chart does not ship.
 */
export const STATEMENT_VOUCHER_DEFAULT_NUMBERS: readonly string[] = STATEMENT_VOUCHER_SEED_NUMBERS.filter((n) =>
  KMU_CORE_SEED.some((a) => a.number === n),
);

/**
 * SQL: is the account under alias `a` one whose voucher is the bank statement? An explicit setting on
 * the account wins; NULL falls back to the seed default. The ONE predicate every reader uses.
 */
export function STATEMENT_IS_VOUCHER_SQL(a: string): string {
  const defaults = STATEMENT_VOUCHER_DEFAULT_NUMBERS.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');
  return `(COALESCE(${a}.statement_is_voucher, CASE WHEN ${a}.number IN (${defaults === '' ? "''" : defaults}) THEN 1 ELSE 0 END) = 1)`;
}

function statementIsVoucher(row: Pick<AccountRow, 'statement_is_voucher' | 'number'>): boolean {
  if (row.statement_is_voucher !== null) return row.statement_is_voucher === 1;
  return STATEMENT_VOUCHER_DEFAULT_NUMBERS.includes(row.number);
}

function mapAccount(row: AccountRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    number: row.number,
    name: row.name,
    type: row.type,
    vatCodeDefault: row.vat_code_default,
    costCenterAllowed: row.cost_center_allowed === 1,
    archived: row.archived === 1,
    /** D142 amendment: "Beleg = Kontoauszug", the effective value (the account's own, else the seed default). */
    statementIsVoucher: statementIsVoucher(row),
    /** D283 point 5 (OR Art. 959a Abs. 4): `owners`, `participations`, or null. */
    relatedParty: row.related_party ?? null,
    // A46 K2 (US-A46.84, r7): present on a Konzernkonto only, so every other answer stays byte-identical.
    ...(row.ic_account === 1 ? { icAccount: true as const } : {}),
    ...(typeof row.ic_partner_company === 'string' ? { icPartnerCompany: row.ic_partner_company } : {}),
    // D330 (A22 §4a.2): present once somebody decided; an account without it follows the rules (`auto`).
    ...(typeof row.fx_revaluation === 'string' ? { fxRevaluation: row.fx_revaluation } : {}),
    // D285 KR2 (US-A01.K31): present once a rule was set (account_axis_rule_set), so every other answer stays
    // byte-identical; an account without one reads costCenterAllowed as its rule (free or never).
    ...(typeof row.cost_center_rule === 'string'
      ? { costCenterRule: row.cost_center_rule, ...(row.cost_center_rule === 'fixed' ? { fixedCostCenterId: row.cost_center_fixed_id ?? null } : {}) }
      : {}),
  };
}

/**
 * A46 K2 (US-A46.88, r7): the OR 959a Abs. 4 kind a Konzernkonto's partners propose, from the seat's own group facts
 * (the holder chain, direct or indirect). A partner that holds the seat is a Beteiligter (`owners`), one the seat
 * holds is a Beteiligung (`participations`); a sister is on neither chain and gets no kind. Writes nothing.
 */
function relatedPartyProposalOf(facts: GroupFacts, style: string, partner: string | null): Record<string, unknown> {
  const kindOf = (c: string): 'owners' | 'participations' | 'neither' =>
    facts.relation[c] === 'holds' ? 'owners' : facts.relation[c] === 'held' ? 'participations' : 'neither';
  if (style === 'per_partner') {
    if (partner === null) return {};
    const kind = kindOf(partner);
    return kind === 'neither' ? { relatedPartyHint: 'sister_partner' } : { relatedPartyProposal: kind };
  }
  const counts = { owners: 0, participations: 0, neither: 0 };
  for (const m of facts.members) counts[kindOf(m)] += 1;
  const kinds = (Object.keys(counts) as (keyof typeof counts)[]).filter((k) => counts[k] > 0);
  if (kinds.length === 0) return {};
  if (kinds.length > 1) return { relatedPartyHint: 'mixed_partners', partnerKinds: counts };
  const only = kinds[0] as keyof typeof counts;
  return only === 'neither' ? { relatedPartyHint: 'sister_partner' } : { relatedPartyProposal: only };
}

export function seedChartOfAccounts(ctx: WorkspaceContext): Result {
  // The birth seed is the whole-chart case of the top-up the store migration also runs for a
  // workspace born before a seed account existed (`./topUp.ts`): one insert shape, two callers.
  ctx.store.tx(() => {
    topUpChartOfAccounts(ctx.store.db, ctx.workspaceId, ctx.ids);
  });
  const count = ctx.store.db
    .prepare('SELECT COUNT(*) AS c FROM account WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { c: number };
  return ok({ count: count.c });
}

export interface CreateAccountInput {
  number: string;
  name: string;
  type: string;
  vatCodeDefault?: string;
  costCenterAllowed?: boolean;
  idempotencyKey?: string;
}

export function createAccount(ctx: WorkspaceContext, input: CreateAccountInput): Result {
  const guard =
    requireString(input.number, 'number') ??
    requireString(input.name, 'name') ??
    optionalText(input.vatCodeDefault, 'vatCodeDefault');
  if (guard) return guard;
  if (!ACCOUNT_TYPES.has(input.type as AccountType)) {
    return err('invalid_type', { type: input.type });
  }

  // Replay a completed create BEFORE the state-dependent duplicate guard (§H-IDEMPOTENT: re-submitting
  // a key returns the ORIGINAL result). Without this the guard fires on the account the first call
  // itself wrote, so a retried request, exactly what an idempotency key exists to make safe, came back
  // as `duplicate_number`. That is the worst possible answer to a retry: the caller cannot tell its own
  // successful write from someone else's collision. Same order postEntry uses.
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'create_account');
    if (replayed !== undefined) return replayed;
  }

  const read = readAccountNumber(input.number);
  if ('ok' in read) return read;
  const { number } = read;
  const name = cutEnds(input.name);
  if (name === '') return err('invalid_input', { field: 'name', reason: 'empty' });
  const existing = accountLookingLike(ctx, number);
  if (existing !== undefined) {
    return err('duplicate_number', { number, ...(existing.number === number ? {} : { looksLike: existing.number }) });
  }

  if (input.vatCodeDefault !== undefined) {
    const archived = refuseArchivedProposal(ctx, input.vatCodeDefault, null);
    if (archived !== null) return archived;
  }

  const run = (): Result => {
    const id = ctx.ids.next('acc');
    ctx.store.db
      .prepare(
        `INSERT INTO account (id, workspace_id, number, name, type, vat_code_default, cost_center_allowed)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, number, name, input.type, input.vatCodeDefault ?? null, input.costCenterAllowed ? 1 : 0);
    return ok({ accountId: id });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_account', run);
  }
  return run();
}

/**
 * D283 point 5, OR Art. 959a Abs. 4: "Forderungen und Verbindlichkeiten gegenüber direkt oder indirekt Beteiligten und
 * Organen sowie gegenüber Unternehmen, an denen direkt oder indirekt eine Beteiligung besteht, müssen jeweils gesondert
 * in der Bilanz oder im Anhang ausgewiesen werden" (SR 220, Fedlex consolidation 01.10.2026). The two groups the
 * sentence names, each shown on its own: `owners` (Beteiligte und Organe) and `participations` (Beteiligungen).
 */
export const RELATED_PARTY_KINDS = ['owners', 'participations'] as const;
export type RelatedPartyKind = (typeof RELATED_PARTY_KINDS)[number];

/** D330 (A22 §4a.2): is a foreign balance of the account valued at the closing rate? The rules decide, always, or never. */
export const FX_REVALUATION_MODES = ['auto', 'always', 'never'] as const;
export type FxRevaluationMode = (typeof FX_REVALUATION_MODES)[number];

export function updateAccount(
  ctx: WorkspaceContext,
  input: {
    accountId: string;
    name?: string;
    vatCodeDefault?: string;
    costCenterAllowed?: boolean;
    statementIsVoucher?: boolean;
    relatedParty?: string | null;
    fxRevaluation?: string;
    icAccount?: boolean;
    icPartnerCompany?: string | null;
  },
): Result {
  const guard = requireString(input.accountId, 'accountId') ?? optionalText(input.name, 'name');
  if (guard) return guard;

  const row = ctx.store.db
    .prepare('SELECT id, number, type, vat_code_default, related_party, ic_account, ic_partner_company, fx_revaluation FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.accountId) as
    | { id: string; number: string; type: string; vat_code_default: string | null; related_party: string | null; ic_account: number; ic_partner_company: string | null; fx_revaluation: string | null }
    | undefined;
  if (row === undefined) return err('not_found', { accountId: input.accountId });

  // A46 K2 (US-A46.84, .87): the Konzernkonto flag and its one partner, set in the company's own seat. Both need the
  // group at `intercompany` or deeper (the seat's own group facts); clearing them never does.
  const needsFacts = input.icAccount === true || (input.icPartnerCompany !== undefined && input.icPartnerCompany !== null);
  const facts = needsFacts || row.ic_account === 1 ? groupFactsOf(ctx, bookToday(ctx), 'intercompany') : null;
  if (input.icAccount !== undefined && typeof input.icAccount !== 'boolean') return err('invalid_input', { field: 'icAccount' });
  if (input.icAccount === true && facts === null) return err('invalid_input', { field: 'icAccount', reason: 'group_depth', needs: 'intercompany' });
  if (input.icPartnerCompany !== undefined && input.icPartnerCompany !== null) {
    if (typeof input.icPartnerCompany !== 'string' || input.icPartnerCompany.length === 0) return err('invalid_input', { field: 'icPartnerCompany' });
    if (facts === null) return err('invalid_input', { field: 'icPartnerCompany', reason: 'group_depth', needs: 'intercompany' });
    if (!facts.members.includes(input.icPartnerCompany)) return err('unknown_partner', { field: 'icPartnerCompany' });
  }
  const flaggedAfter = input.icAccount ?? row.ic_account === 1;
  const partnerAfter = input.icPartnerCompany !== undefined ? input.icPartnerCompany : row.ic_partner_company;

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (input.name !== undefined) {
    const name = cutEnds(input.name);
    if (name === '') return err('invalid_input', { field: 'name', reason: 'empty' });
    sets.push('name = ?');
    params.push(name);
  }
  if (input.vatCodeDefault !== undefined) {
    if (input.vatCodeDefault !== null) {
      const archived = refuseArchivedProposal(ctx, input.vatCodeDefault, row.vat_code_default);
      if (archived !== null) return archived;
    }
    sets.push('vat_code_default = ?');
    params.push(input.vatCodeDefault);
  }
  if (input.costCenterAllowed !== undefined) {
    sets.push('cost_center_allowed = ?');
    params.push(input.costCenterAllowed ? 1 : 0);
    // D285 KR2 (US-A01.K31, KR-17): the switch and a set rule stay one carrier. Off sets a set rule to `never` (and
    // drops a fixed cost centre); on lifts a `never` rule to `free` and keeps `required` or `fixed`. An account with
    // no rule set (NULL) keeps none: its rule is read from the switch.
    if (input.costCenterAllowed) {
      sets.push("cost_center_rule = CASE WHEN cost_center_rule = 'never' THEN 'free' ELSE cost_center_rule END");
    } else {
      sets.push("cost_center_rule = CASE WHEN cost_center_rule IS NULL THEN NULL ELSE 'never' END", 'cost_center_fixed_id = NULL');
    }
  }
  // D142 amendment: "Beleg = Kontoauszug", set on the account with its own edit right.
  if (input.statementIsVoucher !== undefined) {
    if (typeof input.statementIsVoucher !== 'boolean') return err('invalid_input', { field: 'statementIsVoucher' });
    sets.push('statement_is_voucher = ?');
    params.push(input.statementIsVoucher ? 1 : 0);
  }
  // D283 point 5 (OR Art. 959a Abs. 4): whom the account's receivables or payables are owed by or to. null clears it.
  if (input.relatedParty !== undefined) {
    if (input.relatedParty !== null && !RELATED_PARTY_KINDS.includes(input.relatedParty as RelatedPartyKind)) {
      return err('invalid_input', { field: 'relatedParty', allowed: [...RELATED_PARTY_KINDS, null] });
    }
    // A receivable or a payable only (non-author check N3): equity, income and expense accounts are not marked.
    if (input.relatedParty !== null && row.type !== 'asset' && row.type !== 'liability') {
      return err('invalid_input', { field: 'relatedParty', reason: 'a receivable or payable account (asset or liability) only', type: row.type });
    }
    sets.push('related_party = ?');
    params.push(input.relatedParty);
  }
  // D330: what the business owes and owns can be valued, never the tax (its francs are fixed when the return is filed).
  if (input.fxRevaluation !== undefined) {
    if (!FX_REVALUATION_MODES.includes(input.fxRevaluation as FxRevaluationMode)) {
      return err('invalid_input', { field: 'fxRevaluation', allowed: [...FX_REVALUATION_MODES] });
    }
    if (row.type !== 'asset' && row.type !== 'liability') return err('invalid_input', { field: 'fxRevaluation', reason: 'asset_or_liability_only', type: row.type });
    if (VAT_ACCOUNTS.has(row.number)) return err('invalid_input', { field: 'fxRevaluation', reason: 'vat_account', number: row.number });
    sets.push('fx_revaluation = ?');
    params.push(input.fxRevaluation === 'auto' ? null : input.fxRevaluation);
  }
  if (input.icAccount !== undefined) {
    sets.push('ic_account = ?');
    params.push(input.icAccount ? 1 : 0);
  }
  if (input.icPartnerCompany !== undefined) {
    sets.push('ic_partner_company = ?');
    params.push(input.icPartnerCompany);
  }
  if (sets.length > 0) {
    ctx.store.db.prepare(`UPDATE account SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`).run(...params, ctx.workspaceId, input.accountId);
    // What the closing books on the account changes with this one: the chain says who decided it, and to what (D330).
    if (input.fxRevaluation !== undefined && input.fxRevaluation !== (row.fx_revaluation ?? 'auto')) {
      const action = input.fxRevaluation === 'always' ? 'fx_revaluation_always' : input.fxRevaluation === 'never' ? 'fx_revaluation_never' : 'fx_revaluation_auto';
      ctx.audit.record({ entityKind: 'account', entityId: input.accountId, action, actor: ctx.actor, at: ctx.clock.now() });
    }
  }
  // US-A46.88: a flagged receivable or payable with no mark yet gets the proposal; the mark stays the person's call.
  const relatedAfter = input.relatedParty !== undefined ? input.relatedParty : row.related_party;
  if (flaggedAfter && facts !== null && relatedAfter === null && (row.type === 'asset' || row.type === 'liability')) {
    return ok(relatedPartyProposalOf(facts, getSetting<string>(ctx, 'group.ic_account_style'), partnerAfter));
  }
  return ok();
}

export function archiveAccount(ctx: WorkspaceContext, input: { accountId: string }): Result {
  const guard = requireString(input.accountId, 'accountId');
  if (guard) return guard;
  const result = ctx.store.db
    .prepare('UPDATE account SET archived = 1 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.accountId);
  if (result.changes === 0) return err('not_found', { accountId: input.accountId });
  return ok();
}

export function unarchiveAccount(ctx: WorkspaceContext, input: { accountId: string }): Result {
  const guard = requireString(input.accountId, 'accountId');
  if (guard) return guard;
  // The inverse of archiveAccount: clear the soft flag. Idempotent (un-archiving an already-active
  // account is a no-op ok, since the row still matches), and an unknown id is a structured not_found.
  const result = ctx.store.db
    .prepare('UPDATE account SET archived = 0 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.accountId);
  if (result.changes === 0) return err('not_found', { accountId: input.accountId });
  return ok();
}

export function deleteAccount(
  ctx: WorkspaceContext,
  input: { accountId: string; idempotencyKey?: string },
): Result {
  const guard = requireString(input.accountId, 'accountId');
  if (guard) return guard;

  const account = ctx.store.db
    .prepare('SELECT id, number, EXISTS(SELECT 1 FROM journal_line WHERE account_id = account.id) AS booked FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.accountId) as { id: string; number: string; booked: number } | undefined;
  // Refused before the key is remembered, so the same call may be tried again.
  if (account !== undefined) {
    const held = (usedBy: string, more = {}) => err('account_in_use', { accountId: account.id, usedBy, ...more });
    if (account.booked === 1) return held('journal');
    if (TILL_CHART.has(account.number)) return held('till');
    const table = namedBy(ctx, account);
    if (table !== null) return held('record', { table });
  }

  const run = (): Result => {
    const { changes } = ctx.store.db.prepare('DELETE FROM account WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, input.accountId);
    if (changes === 0) return err('not_found', { accountId: input.accountId });
    return ok();
  };
  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delete_account', run);
    }
    return run();
  } catch (e) {
    // Any other record that names it (a bill, an asset, a bank account): the database refuses, the answer has the same name.
    if ((e as { code?: unknown }).code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return err('account_in_use', { accountId: input.accountId, usedBy: 'record' });
    throw e;
  }
}

export function listAccounts(
  ctx: WorkspaceContext,
  filter: { search?: string; includeArchived?: boolean; savedViewId?: string } = {},
): Result {
  // The G00 seam, one unconditional call, exactly as `listDocuments` makes it (F5 retrofit: the
  // `account` kind could store views that no verb applied).
  const viewed = applySavedView(ctx, 'account', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;
  const guard = optionalText(filter.search, 'search');
  if (guard) return guard;

  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (!filter.includeArchived) clauses.push('archived = 0');
  if (filter.search !== undefined && filter.search.length > 0) {
    clauses.push('(number LIKE ? OR name LIKE ?)');
    params.push(`%${filter.search}%`, `%${filter.search}%`);
  }
  // `in_use` rides the list read because the GUI decides Archive-XOR-Delete per row from it: an
  // account the journal touches archives, an untouched one deletes. Without it every row fell
  // back to "not in use" and the destructive path was always offered (found by the browser flows,
  // invisible to fixtures that hand-set the flag). EXISTS per row over the journal_line index. An account of TILL's own
  // chart (holders.ts) archives as well. Whether anything names another one is asked when somebody deletes it.
  const rows = ctx.store.db
    .prepare(
      `SELECT account.*, EXISTS(SELECT 1 FROM journal_line WHERE journal_line.account_id = account.id) AS in_use
       FROM account WHERE ${clauses.join(' AND ')} ORDER BY number`,
    )
    .all(...params) as (AccountRow & { in_use: number })[];
  return ok({ accounts: rows.map((row) => ({ ...mapAccount(row), inUse: row.in_use === 1 || TILL_CHART.has(row.number) })) });
}
