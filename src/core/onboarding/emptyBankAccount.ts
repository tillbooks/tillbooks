/**
 * «Rückgängig» and the cross of the first start (pick B, 23.12.2026): a Bankkonto goes back with one click only while
 * nothing hangs on it. The question and the archive are one transaction, so nothing can come in between, and the answer
 * is the book's own: every table that names a Bankkonto counts, also one a later release adds, as does an entry on its
 * verknüpftes Konto, an issued invoice, a plan, a waiting proposal and a setting that names it. In doubt the account stays; Bankkonten archives it as before.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { archiveBankAccount, createBankAccount, unarchiveBankAccount, updateBankAccount } from '../banking/index.js';
import type { CreateBankAccountInput } from '../banking/index.js';
import { tillTables } from '../store/schemaShape.js';

/** The tables that say something about a Bankkonto, by their own column. A payment names the ledger account in it. */
function namingTables(ctx: WorkspaceContext): { table: string; tenant: boolean }[] {
  const db = ctx.store.db;
  return tillTables(db).flatMap((table) => {
    const columns = new Set((db.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name));
    return columns.has('bank_account_id') ? [{ table, tenant: columns.has('workspace_id') }] : [];
  });
}

/** The first thing found on the account, or null when it is empty. */
export function heldByBankAccount(ctx: WorkspaceContext, bankAccountId: string, ledgerAccountId: string): string | null {
  const db = ctx.store.db;
  for (const { table, tenant } of namingTables(ctx)) {
    // The names come out of the schema itself, never from a caller.
    const sql = `SELECT 1 FROM "${table}" WHERE bank_account_id IN (?, ?)${tenant ? ' AND workspace_id = ?' : ''} LIMIT 1`;
    if (db.prepare(sql).get(bankAccountId, ledgerAccountId, ...(tenant ? [ctx.workspaceId] : [])) !== undefined) return table;
  }
  const line = db
    .prepare('SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ? LIMIT 1')
    .get(ctx.workspaceId, ledgerAccountId);
  if (line !== undefined) return 'journal_line';
  // Three places name it inside a stored text: an issued invoice's payment part, a payment plan, and a proposal that waits.
  const inText: readonly [string, string][] = [
    ['document_snapshot', "SELECT 1 FROM document_snapshot WHERE workspace_id = ? AND instr(payload_json, ?) > 0 LIMIT 1"],
    ['payment_plan', "SELECT 1 FROM payment_plan WHERE workspace_id = ? AND instr(params_json, ?) > 0 LIMIT 1"],
    ['agent_action', "SELECT 1 FROM agent_action WHERE workspace_id = ? AND status = 'pending' AND instr(payload_json, ?) > 0 LIMIT 1"],
  ];
  for (const [table, sql] of inText) if (db.prepare(sql).get(ctx.workspaceId, bankAccountId) !== undefined) return table;
  const named = db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND instr(value_json, ?) > 0 LIMIT 1').get(ctx.workspaceId, bankAccountId);
  return named === undefined ? null : 'workspace_setting';
}

export function archiveEmptyBankAccount(ctx: WorkspaceContext, input: { bankAccountId: string; idempotencyKey?: string }): Result {
  return ctx.store.tx(() => {
    const row = ctx.store.db
      .prepare('SELECT ledger_account_id AS ledger, opening_balance_date AS opened FROM bank_account WHERE workspace_id = ? AND id = ? AND archived = 0')
      .get(ctx.workspaceId, input.bankAccountId) as { ledger: string; opened: string | null } | undefined;
    // An opening balance of 0 books nothing, and was entered all the same.
    const held = row === undefined ? null : row.opened !== null ? 'opening_balance' : heldByBankAccount(ctx, input.bankAccountId, row.ledger);
    return held === null ? archiveBankAccount(ctx, input) : err('bank_account_not_empty', { bankAccountId: input.bankAccountId, heldBy: held });
  });
}

/**
 * `create_bank_account`. An IBAN stands once per company, archived rows included, so a Bankkonto taken back while it was empty
 * would keep its IBAN for good: neither a person nor a corrected proposal could register it again. Such a row, archived and
 * with nothing on it, is the account asked for: it comes back with every value of THIS call (name, currency, verknüpftes
 * Konto), as a new one would have them, in one transaction. Anything on it, and it stays a refusal that says it is archived.
 */
export function registerBankAccount(ctx: WorkspaceContext, input: CreateBankAccountInput): Result {
  return ctx.store.tx(() => {
    // The refusal for the IBAN is the last one, so every value of the call was judged before it, and a key sent again was answered.
    const made = createBankAccount(ctx, input);
    if (made.ok || made.error !== 'duplicate_iban') return made;
    const row = ctx.store.db
      .prepare('SELECT id, is_qr_iban AS qr, ledger_account_id AS ledger, opening_balance_date AS opened FROM bank_account WHERE workspace_id = ? AND iban = ? AND archived = 1')
      .get(ctx.workspaceId, made.iban) as { id: string; qr: number; ledger: string; opened: string | null } | undefined;
    if (row === undefined) return made;
    if (row.opened !== null || heldByBankAccount(ctx, row.id, row.ledger) !== null) return err('duplicate_iban', { iban: made.iban, archived: true, bankAccountId: row.id });
    const run = (): Result => {
      const set = updateBankAccount(ctx, { bankAccountId: row.id, name: input.name, currency: input.currency ?? 'CHF', ledgerAccountId: input.ledgerAccountId });
      if (!set.ok) return set;
      const back = unarchiveBankAccount(ctx, { bankAccountId: row.id });
      return back.ok ? ok({ bankAccountId: row.id, isQrIban: row.qr === 1, broughtBack: true }) : back;
    };
    const key = input.idempotencyKey;
    return typeof key === 'string' && key.length > 0 ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'create_bank_account', run) : run();
  });
}
