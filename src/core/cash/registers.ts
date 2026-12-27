/**
 * D243, cluster R (Kasse), R01 ka-use-register-cash: THE KASSE AS A MONEY ACCOUNT, and the one rule for which
 * ledger accounts are money.
 *
 * A Kasse is a `cash_register` row on a ledger asset account (1000 Kasse by default), without an IBAN. Every
 * book has ONE Kasse without asking (D243 k2, `cash.registers=one`): until a person or a write stores a
 * register, the IMPLICIT default is the live asset account numbered 1000, answered with `implicit: true` and
 * the ref `default`. The first write that needs a register (a cash entry, a count) materialises it through
 * `ensureRegister`; a read never writes.
 *
 * `moneyLedgerAccountIds` is the single answer to "is this account money?": the ledger accounts of the live A19
 * Bankkonten plus those of the live Kassen (the implicit default included). The payment resolver (A14,
 * ka-use-pay-account), the liquidity tile (F00, ka-use-liquid-tile) and the Studio's account pickers read it,
 * so the person and the agent share one rule. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

export const DEFAULT_REGISTER_REF = 'default';
/** The KMU seed's Kasse account (`kmuSeed.ts`), the implicit default register's ledger account. */
export const DEFAULT_CASH_ACCOUNT_NUMBER = '1000';

export type CashRegisterKind = 'till' | 'safe';

export interface CashRegister {
  /** The stored id, or `default` for the implicit register that is not stored yet. */
  readonly id: string;
  readonly implicit: boolean;
  readonly name: string;
  readonly kind: CashRegisterKind;
  readonly currency: string;
  readonly ledgerAccountId: string;
  readonly ledgerAccountNumber: string;
  readonly ledgerAccountName: string;
  readonly costCenterId: string | null;
  readonly floatMinor: number;
  readonly isDefault: boolean;
  readonly archived: boolean;
}

interface RegisterRow {
  id: string;
  name: string;
  kind: CashRegisterKind;
  currency: string;
  ledger_account_id: string;
  cost_center_id: string | null;
  float_minor: number;
  is_default: number;
  archived: number;
  number: string;
  account_name: string;
}

/** The currency the book is kept in: the takings and the counter sale are answered in it on every Kasse. */
export function bookCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { base_currency: string }
    | undefined;
  return row?.base_currency ?? 'CHF';
}

function toRegister(row: RegisterRow): CashRegister {
  return {
    id: row.id,
    implicit: false,
    name: row.name,
    kind: row.kind,
    currency: row.currency,
    ledgerAccountId: row.ledger_account_id,
    ledgerAccountNumber: row.number,
    ledgerAccountName: row.account_name,
    costCenterId: row.cost_center_id,
    floatMinor: row.float_minor,
    isDefault: row.is_default === 1,
    archived: row.archived === 1,
  };
}

function storedRegisters(ctx: WorkspaceContext, includeArchived: boolean): CashRegister[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id, r.name, r.kind, r.currency, r.ledger_account_id, r.cost_center_id, r.float_minor, r.is_default,
              r.archived, a.number, a.name AS account_name
         FROM cash_register r JOIN account a ON a.id = r.ledger_account_id AND a.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? ${includeArchived ? '' : 'AND r.archived = 0'}
        ORDER BY r.is_default DESC, r.name, r.id`,
    )
    .all(ctx.workspaceId) as RegisterRow[];
  return rows.map(toRegister);
}

/** The implicit default Kasse on the live asset account 1000, or null when the chart has none. */
function implicitDefault(ctx: WorkspaceContext): CashRegister | null {
  const acc = ctx.store.db
    .prepare("SELECT id, number, name FROM account WHERE workspace_id = ? AND number = ? AND type = 'asset' AND archived = 0")
    .get(ctx.workspaceId, DEFAULT_CASH_ACCOUNT_NUMBER) as { id: string; number: string; name: string } | undefined;
  if (acc === undefined) return null;
  return {
    id: DEFAULT_REGISTER_REF,
    implicit: true,
    name: 'Kasse',
    kind: 'till',
    currency: bookCurrency(ctx),
    ledgerAccountId: acc.id,
    ledgerAccountNumber: acc.number,
    ledgerAccountName: acc.name,
    costCenterId: null,
    floatMinor: 0,
    isDefault: true,
    archived: false,
  };
}

/**
 * Every Kasse of this workspace: the stored ones, or the implicit default when none is stored yet. A read:
 * never writes.
 */
export function listRegisters(ctx: WorkspaceContext, opts: { includeArchived?: boolean } = {}): CashRegister[] {
  const stored = storedRegisters(ctx, opts.includeArchived === true);
  if (stored.length > 0) return stored;
  const anyStored = ctx.store.db
    .prepare('SELECT 1 FROM cash_register WHERE workspace_id = ? LIMIT 1')
    .get(ctx.workspaceId);
  if (anyStored !== undefined) return stored;
  const implicit = implicitDefault(ctx);
  return implicit === null ? [] : [implicit];
}

/**
 * One Kasse by ref: a stored id, `default` (or nothing) for the default Kasse. `register_not_found` is the same
 * answer for an unknown id and another tenant's id (§H-TENANT: an id is never probeable).
 */
export function resolveRegister(ctx: WorkspaceContext, ref: unknown): CashRegister | Result {
  const all = listRegisters(ctx, { includeArchived: true });
  if (ref === undefined || ref === null || ref === '' || ref === DEFAULT_REGISTER_REF) {
    const def = all.find((r) => r.isDefault && !r.archived) ?? all.find((r) => !r.archived);
    return def ?? err('register_not_found', { ref: DEFAULT_REGISTER_REF });
  }
  if (typeof ref !== 'string') return err('invalid_input', { field: 'registerId' });
  return all.find((r) => r.id === ref) ?? err('register_not_found', { ref });
}

/** True when a register resolution came back as a rejection. */
export function isRegisterRejection(value: CashRegister | Result): value is Result {
  return 'ok' in value;
}

/**
 * The register a WRITE books on: like `resolveRegister`, and the implicit default is stored first (one row,
 * `is_default` 1), so every cash book row, count and close names a real id. Idempotent: a second call finds
 * the stored row. Run inside the caller's write transaction.
 */
export function ensureRegister(ctx: WorkspaceContext, ref: unknown): CashRegister | Result {
  const found = resolveRegister(ctx, ref);
  if (isRegisterRejection(found)) return found;
  if (!found.implicit) {
    if (found.archived) return err('register_archived', { registerId: found.id });
    return found;
  }
  const id = ctx.ids.next('cashreg');
  ctx.store.db
    .prepare(
      `INSERT INTO cash_register (id, workspace_id, name, kind, currency, ledger_account_id, cost_center_id, float_minor,
                                  is_default, archived, created_at, created_by)
       VALUES (?, ?, ?, 'till', ?, ?, NULL, 0, 1, 0, ?, ?)`,
    )
    .run(id, ctx.workspaceId, found.name, found.currency, found.ledgerAccountId, ctx.clock.now(), ctx.actor);
  return { ...found, id, implicit: false };
}

/** The ledger accounts of the live Kassen (the implicit default included). */
export function cashLedgerAccountIds(ctx: WorkspaceContext): ReadonlySet<string> {
  return new Set(listRegisters(ctx).map((r) => r.ledgerAccountId));
}

/**
 * THE MONEY-ACCOUNT RULE: the ledger accounts of the live A19 Bankkonten plus those of the live Kassen. One
 * answer for the person and the agent (ka-use-pay-account, ka-use-liquid-tile).
 */
export function moneyLedgerAccountIds(ctx: WorkspaceContext): ReadonlySet<string> {
  const ids = new Set<string>(cashLedgerAccountIds(ctx));
  const banks = ctx.store.db
    .prepare('SELECT ledger_account_id FROM bank_account WHERE workspace_id = ? AND archived = 0')
    .all(ctx.workspaceId) as { ledger_account_id: string }[];
  for (const b of banks) ids.add(b.ledger_account_id);
  return ids;
}
