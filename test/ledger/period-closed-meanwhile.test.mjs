// @ts-nocheck
/**
 * Two programs on one file (the Studio beside `till mcp`): the second closes the period after the first has asked whether it is
 * open and before it holds the write lock. The first must be refused, with nothing written.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { hardCloseYear, ledgerPorts, softCloseMonth } from '../../dist/core/ledger/index.js';
import { makeContext } from '../../dist/core/context.js';
import { lockPeriodSealed } from '../../dist/core/ledger/periods.js';
import { workspace } from '../automation/support.mjs';

function book() {
  const w = workspace('meanwhile');
  const { store } = w.deps;
  const db = store.db;
  const ctx = makeContext(store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store, workspaceId: w.workspaceId, ids: w.deps.ids }) });
  let n = 0;
  const run = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `m-${(n += 1)}`, ...input }, { ...w.deps, actor: 'studio' }).body;
  const lines = [{ account: w.accId('1000'), debit: 100 }, { account: w.accId('3200'), credit: 100 }];
  const entry = (more = {}) => ({ date: '2025-03-15', description: 'Beleg', source: 'manual', lines, ...more });
  const rows = () => ['journal_entry', 'journal_line', 'idempotency', 'audit_log'].map((t) => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get());
  /** `act` runs once, in the moment between the open period and the write lock. */
  const between = (act) => {
    const tx = store.tx;
    let after;
    store.tx = function raced(fn, ...rest) {
      store.tx = tx;
      act();
      after = rows();
      return tx.call(this, fn, ...rest);
    };
    return () => after;
  };
  return { ...w, ctx, run, entry, rows, between };
}

const WAYS = {
  'a month closed': [(b) => softCloseMonth(b.ctx, { period: '2025-03', idempotencyKey: 'soft' }), { period: '2025-03', kind: 'soft' }],
  'a VAT return filed': [(b) => lockPeriodSealed(b.ctx, { period: '2025-03', reason: 'vat_filed', idempotencyKey: 'filed' }), { period: '2025-03', kind: 'hard' }],
  'a year closed': [(b) => hardCloseYear(b.ctx, { year: 2025, idempotencyKey: 'year' }), { period: '2025', kind: 'hard' }],
};

for (const [name, [close, lock]] of Object.entries(WAYS)) {
  test(`${name} by another program while a booking is on its way: the booking is refused and nothing is written`, () => {
    const b = book();
    const settled = b.between(() => assert.equal(close(b).ok, true));
    const refused = b.run('post_entry', { ...b.entry(), idempotencyKey: 'same-key' });
    assert.equal(refused.error, 'period_locked', JSON.stringify(refused));
    assert.deepEqual([refused.period, refused.kind], [lock.period, lock.kind]);
    assert.deepEqual(b.rows(), settled(), 'no entry, no line, no memo, no audit row');
  });
}

test('the refusal is not remembered: after the month is open again the same key books, once', () => {
  const b = book();
  b.between(() => softCloseMonth(b.ctx, { period: '2025-03', idempotencyKey: 'soft' }));
  const input = { ...b.entry(), idempotencyKey: 'same-key' };
  assert.equal(b.run('post_entry', input).error, 'period_locked');
  assert.equal(b.run('reopen_month', { period: '2025-03' }).ok, true);
  const posted = b.run('post_entry', input);
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.equal(b.run('post_entry', input).entryId, posted.entryId);
});
