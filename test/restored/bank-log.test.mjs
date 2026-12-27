// THE BANK POINT OF A CHECKLIST COUNTS THE SAME WAITING STATEMENTS IN A COMPANY AND IN ITS RESTORED COPY.
//
// A statement that arrives over a bank connection for an account nobody registered is logged as refused; once the
// account is registered and the file imported, a later row says so. `bankCheck.ts` took the last word on a file by the
// place of the row. A company restored by 1.0.0-beta.7 to beta.11 holds that log sorted by what a row relates to, so
// an early refusal could stand behind the import that answered it: 6 statements counted as waiting where 2 are.
//
// The book was written and restored by the published beta 11 (`open.mjs`); its log rows are in the shape the release
// writes them (six files refused first, four of them imported later). Counted through the reader itself.

import test from 'node:test';
import assert from 'node:assert/strict';

import { bankPoint } from '../../dist/core/checklists/bankCheck.js';
import { monthBounds } from '../../dist/core/checklists/periods.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { openBook } from './open.mjs';

const NAME = 'beta-11-bank-log-1';

test('the log of the copy stands in another order, and the last word is still the latest one', (t) => {
  const book = openBook(NAME, t);
  const words = (ws) => book.db.prepare("SELECT order_ref, status, COALESCE(bank_reason, '') AS reason, occurred_at FROM ebics_order_log WHERE workspace_id = ? ORDER BY rowid").all(ws);
  const [original, copy] = book.companies.map(words);
  assert.equal(original.length, 16);
  assert.notDeepEqual(copy, original, 'the book does not show the old restore any more');
  const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
  assert.deepEqual(sorted(copy), sorted(original));

  const waiting = book.companies.map((ws) => {
    const ctx = makeContext(book.store, { workspaceId: ws, actor: 'studio', clock: book.deps.clock, ids: book.deps.ids, ...ledgerPorts({ store: book.store, workspaceId: ws, ids: book.deps.ids }) });
    return bankPoint(ctx, monthBounds('2032-03')).figures.unmatchedStatements;
  });
  assert.deepEqual(waiting, [2, 2]);

  // Two rows of one instant: the import is the last word whichever row stands first (an answer beats a refusal, no place).
  const [ws] = book.companies;
  const cols = book.db.prepare("SELECT name FROM pragma_table_info('ebics_order_log')").all().map((c) => c.name).filter((c) => !['id', 'order_ref', 'status', 'bank_reason', 'occurred_at'].includes(c));
  const model = "(SELECT rowid FROM ebics_order_log WHERE workspace_id = ? AND related_kind = 'member_outcome' LIMIT 1)";
  const add = (id, ref, status, reason) =>
    book.db
      .prepare(`INSERT INTO ebics_order_log (id, order_ref, status, bank_reason, occurred_at, ${cols.join(', ')}) SELECT ?, ?, ?, ?, '2032-03-02T09:00:00.000Z', ${cols.join(', ')} FROM ebics_order_log WHERE rowid = ${model}`)
      .run(id, ref, status, reason, ws);
  add('log-a1', 'member-same-a', 'ok', 'unmatched_account');
  add('log-a2', 'member-same-a', 'ok', 'imported');
  add('log-b1', 'member-same-b', 'ok', 'imported');
  add('log-b2', 'member-same-b', 'ok', 'unmatched_account');
  const ctx = makeContext(book.store, { workspaceId: ws, actor: 'studio', clock: book.deps.clock, ids: book.deps.ids, ...ledgerPorts({ store: book.store, workspaceId: ws, ids: book.deps.ids }) });
  assert.equal(bankPoint(ctx, monthBounds('2032-03')).figures.unmatchedStatements, 2);
});
