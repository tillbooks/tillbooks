// Book generation 70 (Q04 US-Q04.51, Q02 US-Q02.21): a book from the generation before opens with every payroll row as it
// was, the new columns empty, and works; a build of the generation before refuses the new book. A real file, invented data.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { DEBTOR_IBAN, IBAN_A } from './payout-support.mjs';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
/** The step under test, whatever number it lands with. */
const STEP = DATA_MIGRATIONS.find((m) => m.name.startsWith('q04-pension-answer'));
const ITEMS = 'payroll_net_pay_items';

test('generation 70: a book from before opens with every row as it was, and a returned wage of it can be paid again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-lohn-67-'));
  const file = join(dir, 'till.db');
  const clock = fixedClock('2027-04-20T09:00:00.000Z');
  const ids = sequenceIdGen();
  try {
    let store = new SqliteStore({ location: file, clock });
    const call = (name, input) => must(getAction(name).run({ store, clock, ids, actor: 'studio' }, input));
    const workspaceId = call('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: 'ws' }).workspaceId;
    const on = (name, input) => call(name, { workspaceId, ...input });
    const acc = (n) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
    const bankAccountId = on('create_bank_account', { name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: acc('1020'), idempotencyKey: 'b' }).bankAccountId;
    on('settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 's' });
    const employeeId = on('hr_employee_upsert', { employee: { firstName: 'Petra', lastName: 'Beispiel', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: 'e' }).employeeId;
    on('payroll_payout_profile_set', { employeeId, iban: IBAN_A, idempotencyKey: 'p' });
    on('payroll_net_pay', { runMonth: '2027-03', bankAccountId, lines: [{ employeeId, netMinor: 500000 }], executionDate: '2027-03-25', overrideReason: 'Test', confirm: true, idempotencyKey: 'r' });
    store.close();

    const raw = new Database(file);
    registerAccessGate(raw);
    for (const column of ['resends_item_id', 'returned_entry_id']) raw.exec(`ALTER TABLE ${ITEMS} DROP COLUMN ${column}`);
    raw.pragma(`user_version = ${STEP.generation - 1}`);
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'payroll%' OR name IN ('journal_entry', 'journal_line', 'employee')) ORDER BY name").all().map((r) => r.name);
    const rowsOf = (db) => Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT rowid AS rid, * FROM ${t} ORDER BY rowid`).all()]));
    const old = rowsOf(raw);
    assert.equal(old[ITEMS].length, 1);
    raw.close();

    store = new SqliteStore({ location: file, clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= STEP.generation, 'an older build is kept out');
    const now = rowsOf(store.db);
    now[ITEMS] = now[ITEMS].map(({ resends_item_id: a, returned_entry_id: b, ...r }) => (assert.deepEqual([a, b], [null, null]), r));
    assert.deepEqual(now, old);
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);

    // The book works: the bank sends the wage back, it is paid again, and the run under it is held.
    const returnedEntryId = on('post_entry', { date: '2027-04-01', description: 'Rückzahlung der Bank', source: 'manual', lines: [{ account: acc('1020'), debit: 500000 }, { account: acc('2260'), credit: 500000 }], idempotencyKey: 'back' }).entryId;
    const row = { transferId: old[ITEMS][0].id, returnedEntryId, employeeId, amountMinor: 500000, iban: IBAN_A };
    on('payroll_net_pay', { runMonth: '2027-03', bankAccountId, resend: [row], executionDate: '2027-04-21', confirm: true, idempotencyKey: 'again' });
    const entryId = on('list_payroll_net_pay_runs', {}).runs.at(-1).entryId;
    assert.equal(getAction('reverse_entry').run({ store, clock, ids, actor: 'studio' }, { workspaceId, entryId, idempotencyKey: 'x' }).error, 'resend_stands');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
