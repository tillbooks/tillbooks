/**
 * D243 R06: SEVERAL KASSEN. Create, change, archive and bring back a Kasse (ka-multi-registers), each on its
 * own ledger asset account (never a sub-ledger beside the chart: the Kasse IS the chart account), with its
 * kind (`till`, or `safe` for the Tresor: ka-multi-safe), currency (ka-use-fx), cost centre
 * (ka-multi-location) and change float (ka-multi-float).
 *
 * THE SETTINGS DECIDE WHAT IS OFFERED (D172):
 *  - `cash.registers=one` (k2, default): the book keeps its one Kasse; a second one, or a Tresor, is refused
 *    `module_disabled` naming the setting until it reads `several`.
 *  - `cash.foreign_currency=off`: a Kasse in another currency than the base currency is refused the same way.
 *  - `cash.register_cost_center`: `none` refuses a cost centre, `optional` checks it, `required` demands it.
 *  - `cash.float_minor`: the float a new Kasse takes when the call names none.
 *
 * THE DEFAULT KASSE COMES FIRST. A create first materialises the implicit default on 1000 (`ensureRegister`),
 * so the first stored Kasse is always the default one and the book's existing cash keeps its Kasse.
 *
 * A KASSE WITH MONEY CANNOT DISAPPEAR. An archive refuses `register_not_empty` while its posted balance (in
 * its own currency, and in base currency for a foreign Kasse) is not zero, and the default Kasse is never
 * archived. An archived Kasse keeps its row, its account and its history; it leaves the live list and the
 * money-account rule, and `unarchive_cash_register` brings it back.
 *
 * Every write memoises under its own verb scope with the caller's key; a refusal found inside the write
 * rolls the whole write back (the default Kasse included) and is never memoised. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { isCurrencyCode } from '../../fx/rateMath.js';
import { cashSetting } from '../settings.js';
import { ensureRegister, isRegisterRejection, listRegisters, resolveRegister } from '../registers.js';
import type { CashRegister, CashRegisterKind } from '../registers.js';
import { ensureCashAccount, findAccountByNumber, isAccountRejection } from '../accounts.js';

const NAME_MAX = 80;
const KINDS: readonly CashRegisterKind[] = ['till', 'safe'];
/** The first account number TILL suggests for a further Kasse (practice: 1000 Kasse, then 1001, 1002, ...). */
const FIRST_FURTHER_NUMBER = 1001;
const LAST_FURTHER_NUMBER = 1009;

/** A refusal found inside a write: thrown to roll the transaction back, caught by `memoWrite`. */
class WriteAbort extends Error {
  constructor(readonly result: Result) {
    super('cash admin write refused');
  }
}

/**
 * Run `write` once per `(workspace, verb, key)`: a replay answers the first result, and a refusal returned
 * from inside `write` rolls every row of the write back and is not memoised.
 */
export function memoWrite(ctx: WorkspaceContext, verb: string, key: string, write: () => Result): Result {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
  if (replayed !== undefined) return replayed;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const result = write();
      if (!result.ok) throw new WriteAbort(result);
      return result;
    });
  } catch (e) {
    if (e instanceof WriteAbort) return e.result;
    throw e;
  }
}

export function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { base_currency: string }
    | undefined;
  return row?.base_currency ?? 'CHF';
}

export interface RegisterBalance {
  /** The posted balance in the Kasse's own currency (Rappen or cents). */
  readonly balanceMinor: number;
  /** The posted balance in base currency (equal to `balanceMinor` for a base-currency Kasse). */
  readonly baseBalanceMinor: number;
}

/** The posted balance of a Kasse's ledger account, on `asOf` (inclusive) or overall. A read. */
export function registerBalance(ctx: WorkspaceContext, register: CashRegister, asOf?: string): RegisterBalance {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN l.currency = ? THEN l.debit_minor - l.credit_minor ELSE 0 END), 0) AS bal,
              COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS base
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? ${asOf === undefined ? '' : 'AND e.date <= ?'}`,
    )
    .get(...[register.currency, ctx.workspaceId, register.ledgerAccountId, ...(asOf === undefined ? [] : [asOf])]) as {
    bal: number;
    base: number;
  };
  return { balanceMinor: row.bal, baseBalanceMinor: row.base };
}

function needKey(key: unknown): Result | null {
  return typeof key === 'string' && key.length > 0 ? null : err('invalid_input', { field: 'idempotencyKey' });
}

function nameProblem(name: unknown, field = 'name'): Result | null {
  if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > NAME_MAX) {
    return err('invalid_input', { field, max: NAME_MAX });
  }
  return null;
}

function floatProblem(value: unknown): Result | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000_000) {
    return err('invalid_input', { field: 'floatMinor' });
  }
  return null;
}

/** A live cost centre of THIS workspace (§H-TENANT: another tenant's id answers as not found). */
function liveCostCenter(ctx: WorkspaceContext, id: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT 1 FROM cost_center WHERE workspace_id = ? AND id = ? AND archived = 0')
    .get(ctx.workspaceId, id);
  return row !== undefined;
}

/** The cost-centre rule of `cash.register_cost_center`, for a create (`creating`) or a change. */
function costCenterProblem(ctx: WorkspaceContext, value: unknown, creating: boolean): Result | null {
  const mode = cashSetting<string>(ctx, 'cash.register_cost_center');
  if (value === undefined || value === null) {
    if (creating && mode === 'required') return err('invalid_input', { field: 'costCenterId', setting: 'cash.register_cost_center' });
    if (!creating && value === null && mode === 'required') {
      return err('invalid_input', { field: 'costCenterId', setting: 'cash.register_cost_center' });
    }
    return null;
  }
  if (typeof value !== 'string' || value.length === 0) return err('invalid_input', { field: 'costCenterId' });
  if (mode === 'none') return err('module_disabled', { setting: 'cash.register_cost_center', field: 'costCenterId' });
  if (!liveCostCenter(ctx, value)) return err('cost_center_not_found', { costCenterId: value });
  return null;
}

/** Is this ledger account already the account of a Kasse or a Bankkonto of this workspace? */
function accountInUse(ctx: WorkspaceContext, accountId: string): boolean {
  const reg = ctx.store.db
    .prepare('SELECT 1 FROM cash_register WHERE workspace_id = ? AND ledger_account_id = ?')
    .get(ctx.workspaceId, accountId);
  if (reg !== undefined) return true;
  const bank = ctx.store.db
    .prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ?')
    .get(ctx.workspaceId, accountId);
  return bank !== undefined;
}

function storedRegister(ctx: WorkspaceContext, id: string): CashRegister | Result {
  return resolveRegister(ctx, id);
}

function auditRegister(ctx: WorkspaceContext, id: string, action: string): void {
  ctx.audit.record({ entityKind: 'cash_register', entityId: id, action, actor: ctx.actor, at: ctx.clock.now() });
}

export interface CreateCashRegisterInput {
  name?: unknown;
  kind?: unknown;
  currency?: unknown;
  /** An existing live asset account no Kasse or Bankkonto uses. */
  ledgerAccountId?: unknown;
  /** The number of the account to take or create (asset). Without either, the next free 1001 to 1009. */
  accountNumber?: unknown;
  costCenterId?: unknown;
  floatMinor?: unknown;
  idempotencyKey?: unknown;
}

export function createCashRegister(ctx: WorkspaceContext, input: CreateCashRegisterInput): Result {
  const guard =
    needKey(input.idempotencyKey) ??
    nameProblem(input.name) ??
    floatProblem(input.floatMinor) ??
    (input.kind !== undefined && !KINDS.includes(input.kind as CashRegisterKind) ? err('invalid_input', { field: 'kind' }) : null) ??
    (input.currency !== undefined && !isCurrencyCode(input.currency) ? err('invalid_input', { field: 'currency' }) : null) ??
    (input.ledgerAccountId !== undefined && input.accountNumber !== undefined
      ? err('invalid_input', { field: 'accountNumber', reason: 'ledgerAccountId_or_accountNumber' })
      : null);
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'create_cash_register');
  if (replayed !== undefined) return replayed;

  const name = (input.name as string).trim();
  const kind = (input.kind as CashRegisterKind | undefined) ?? 'till';
  const base = baseCurrency(ctx);
  const currency = (input.currency as string | undefined) ?? base;

  // The settings decide what is offered (ka-multi-registers, ka-multi-safe, ka-use-fx, ka-multi-location).
  const several = cashSetting<string>(ctx, 'cash.registers') === 'several';
  const existing = listRegisters(ctx);
  if (!several && (existing.length > 0 || kind === 'safe')) {
    return err('module_disabled', { setting: 'cash.registers', value: 'one' });
  }
  if (currency !== base && cashSetting<string>(ctx, 'cash.foreign_currency') !== 'on') {
    return err('module_disabled', { setting: 'cash.foreign_currency', currency });
  }
  const cc = costCenterProblem(ctx, input.costCenterId, true);
  if (cc) return cc;
  const floatMinor = (input.floatMinor as number | undefined) ?? cashSetting<number>(ctx, 'cash.float_minor');

  return memoWrite(ctx, 'create_cash_register', key, () => {
    // The implicit default on 1000 is stored first, so the first stored Kasse is the default one.
    const def = ensureRegister(ctx, undefined);
    const hasDefault = !isRegisterRejection(def);

    let account: { id: string; number: string; created: boolean };
    if (typeof input.ledgerAccountId === 'string') {
      const row = ctx.store.db
        .prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, input.ledgerAccountId) as { id: string; number: string; type: string; archived: number } | undefined;
      if (row === undefined || row.archived === 1) return err('account_not_found', { ledgerAccountId: input.ledgerAccountId });
      if (row.type !== 'asset') return err('account_type_mismatch', { ledgerAccountId: row.id, expected: 'asset', actual: row.type });
      account = { id: row.id, number: row.number, created: false };
    } else if (input.accountNumber !== undefined) {
      if (typeof input.accountNumber !== 'string') return err('invalid_input', { field: 'accountNumber' });
      const made = ensureCashAccount(ctx, input.accountNumber, name, 'asset');
      if (isAccountRejection(made)) return made;
      account = made;
    } else {
      let free: string | undefined;
      for (let n = FIRST_FURTHER_NUMBER; n <= LAST_FURTHER_NUMBER; n++) {
        if (findAccountByNumber(ctx, String(n)) === undefined) {
          free = String(n);
          break;
        }
      }
      if (free === undefined) return err('needs_account', { reason: 'no_free_number', from: String(FIRST_FURTHER_NUMBER), to: String(LAST_FURTHER_NUMBER) });
      const made = ensureCashAccount(ctx, free, name, 'asset');
      if (isAccountRejection(made)) return made;
      account = made;
    }
    if (!account.created && accountInUse(ctx, account.id)) return err('account_in_use', { ledgerAccountId: account.id, number: account.number });

    const id = ctx.ids.next('cashreg');
    ctx.store.db
      .prepare(
        `INSERT INTO cash_register (id, workspace_id, name, kind, currency, ledger_account_id, cost_center_id, float_minor,
                                    is_default, archived, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        name,
        kind,
        currency,
        account.id,
        typeof input.costCenterId === 'string' ? input.costCenterId : null,
        floatMinor,
        // A chart without 1000 has no default to store: the first Kasse made is then the default one.
        hasDefault || kind === 'safe' ? 0 : 1,
        ctx.clock.now(),
        ctx.actor,
      );
    auditRegister(ctx, id, 'create');
    const register = storedRegister(ctx, id);
    if (isRegisterRejection(register)) return register;
    return ok({ registerId: id, register, accountCreated: account.created });
  });
}

export interface UpdateCashRegisterInput {
  registerId?: unknown;
  name?: unknown;
  floatMinor?: unknown;
  /** A cost centre id, or null to clear it. */
  costCenterId?: unknown;
  idempotencyKey?: unknown;
}

export function updateCashRegister(ctx: WorkspaceContext, input: UpdateCashRegisterInput): Result {
  const guard =
    needKey(input.idempotencyKey) ??
    (input.name !== undefined ? nameProblem(input.name) : null) ??
    floatProblem(input.floatMinor) ??
    (input.name === undefined && input.floatMinor === undefined && input.costCenterId === undefined
      ? err('invalid_input', { field: 'name', reason: 'nothing_to_change' })
      : null);
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'update_cash_register');
  if (replayed !== undefined) return replayed;

  const found = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(found)) return found;
  if (found.archived) return err('register_archived', { registerId: found.id });
  if (input.costCenterId !== undefined) {
    const cc = costCenterProblem(ctx, input.costCenterId, false);
    if (cc) return cc;
  }

  return memoWrite(ctx, 'update_cash_register', key, () => {
    const reg = ensureRegister(ctx, found.implicit ? undefined : found.id);
    if (isRegisterRejection(reg)) return reg;
    const name = input.name === undefined ? reg.name : (input.name as string).trim();
    const floatMinor = input.floatMinor === undefined ? reg.floatMinor : (input.floatMinor as number);
    const costCenterId = input.costCenterId === undefined ? reg.costCenterId : (input.costCenterId as string | null);
    const changed = name !== reg.name || floatMinor !== reg.floatMinor || costCenterId !== reg.costCenterId;
    if (changed) {
      ctx.store.db
        .prepare('UPDATE cash_register SET name = ?, float_minor = ?, cost_center_id = ? WHERE workspace_id = ? AND id = ?')
        .run(name, floatMinor, costCenterId, ctx.workspaceId, reg.id);
      auditRegister(ctx, reg.id, 'update');
    }
    const register = storedRegister(ctx, reg.id);
    if (isRegisterRejection(register)) return register;
    return ok({ registerId: reg.id, register, changed });
  });
}

export interface ArchiveCashRegisterInput {
  registerId?: unknown;
  idempotencyKey?: unknown;
}

export function archiveCashRegister(ctx: WorkspaceContext, input: ArchiveCashRegisterInput): Result {
  const guard = needKey(input.idempotencyKey);
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'archive_cash_register');
  if (replayed !== undefined) return replayed;
  const found = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(found)) return found;
  if (found.implicit || found.isDefault) return err('register_is_default', { registerId: found.id });
  if (found.archived) return ok({ registerId: found.id, register: found, changed: false });
  const balance = registerBalance(ctx, found);
  if (balance.balanceMinor !== 0 || balance.baseBalanceMinor !== 0) {
    return err('register_not_empty', { registerId: found.id, ...balance, currency: found.currency });
  }
  return memoWrite(ctx, 'archive_cash_register', key, () => {
    ctx.store.db.prepare('UPDATE cash_register SET archived = 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, found.id);
    auditRegister(ctx, found.id, 'archive');
    const register = storedRegister(ctx, found.id);
    if (isRegisterRejection(register)) return register;
    return ok({ registerId: found.id, register, changed: true });
  });
}

export function unarchiveCashRegister(ctx: WorkspaceContext, input: ArchiveCashRegisterInput): Result {
  const guard = needKey(input.idempotencyKey);
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'unarchive_cash_register');
  if (replayed !== undefined) return replayed;
  const found = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(found)) return found;
  if (!found.archived) return ok({ registerId: found.id, register: found, changed: false });
  const acc = ctx.store.db
    .prepare('SELECT archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, found.ledgerAccountId) as { archived: number } | undefined;
  if (acc === undefined || acc.archived === 1) return err('needs_account', { ledgerAccountId: found.ledgerAccountId, reason: 'archived' });
  return memoWrite(ctx, 'unarchive_cash_register', key, () => {
    ctx.store.db.prepare('UPDATE cash_register SET archived = 0 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, found.id);
    auditRegister(ctx, found.id, 'unarchive');
    const register = storedRegister(ctx, found.id);
    if (isRegisterRejection(register)) return register;
    return ok({ registerId: found.id, register, changed: true });
  });
}
