// A book from before TILL kept the clearing account of each booking (`settlement_clearing_entry`): reading its payouts asks
// the database the same number of times however many payouts it holds, and says what the kept rows say.
// SYNTHETIC BY CONSTRUCTION: see `equal-payouts-support.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { clearingAccountsNoted } from '../../dist/core/settlement/clearingMoney.js';
import { payoutEntriesOf } from '../../dist/core/settlement/payoutParts.js';
import { bookOf, bookWith } from './equal-payouts-support.mjs';
import { must } from './support.mjs';

/** How many questions `work` puts to the database. */
function countOf(db, work) {
  const prepare = db.prepare;
  let asked = 0;
  db.prepare = (sql) => {
    asked += 1;
    return prepare.call(db, sql);
  };
  try {
    work();
  } finally {
    db.prepare = prepare;
  }
  return asked;
}

function readOld(n) {
  const days = Array.from({ length: n }, (_, i) => ({ day: `2026-10-${String(i * 2 + 5).padStart(2, '0')}`, amountMinor: 10000 + i * 100 }));
  const { t, lines } = bookOf({ payouts: days, lines: days });
  lines.forEach((line, i) => must(bookWith(t, line, `p${i}`), `payout ${i}`));
  const db = t.store.db;
  const read = () => payoutEntriesOf(t.ctx, '2026-10-01', '2026-12-31');
  const kept = read();
  const rows = db.prepare('SELECT entry_id AS entryId, source_system AS system, source_processor AS processor, account_id AS accountId FROM settlement_clearing_entry').all();
  const ids = rows.map((r) => r.entryId);
  const accounts = () => {
    const noted = clearingAccountsNoted(t.ctx, ids);
    return rows.map((r) => noted(r, r.entryId));
  };
  assert.ok(rows.length >= n);
  assert.deepEqual(accounts(), rows.map((r) => r.accountId));
  assert.equal(countOf(db, accounts), 1, 'entries with a kept row never read the old bookings');
  assert.equal(kept.length, n);
  db.exec('DROP TRIGGER settlement_clearing_entry_no_delete; DELETE FROM settlement_clearing_entry');
  assert.deepEqual(accounts(), rows.map((r) => r.accountId), 'the template history names the account each kept row held');
  let old;
  const asked = countOf(db, () => {
    old = read();
  });
  assert.deepEqual(old, kept);
  return asked;
}

test('an old book with ten payouts is read with as many questions as one with two, and reads the same', () => {
  const [two, ten] = [readOld(2), readOld(10)];
  assert.equal(ten, two);
});
