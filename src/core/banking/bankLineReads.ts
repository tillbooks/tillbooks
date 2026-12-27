/*
 * Two pure readings of a bank line that the settings also need (`onTheWay.ts`), kept apart from `bankLines.ts` so that
 * the ledger, which reads settings, does not load the receipt guard behind it.
 */

import type { BankTxnRow } from './bankLines.js';

/** The line's SIGNED amount: money in is positive, money out negative (the ledger's debit sign on a bank asset). */
export function signedAmountOf(row: Pick<BankTxnRow, 'amount_minor' | 'credit_debit'>): number {
  return row.credit_debit === 'CRDT' ? row.amount_minor : -row.amount_minor;
}

/**
 * SQL: the entry `entryExpr` (of workspace `wsExpr`) has a POSTED reversal. One definition for the
 * existing-entry guard, the proposals and the transfer guard: an entry with a Storno backs no line, and
 * neither does the Storno itself (`reverses_entry_id` set).
 */
export function HAS_REVERSAL_SQL(entryExpr: string, wsExpr: string): string {
  return `EXISTS (SELECT 1 FROM journal_entry rv WHERE rv.workspace_id = ${wsExpr} AND rv.reverses_entry_id = ${entryExpr} AND rv.status = 'posted')`;
}
