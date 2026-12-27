// The rebuild of Lohn L4 (US-Q02.13, R-L66; its generation is read from the migration's name, never typed here): two payroll tables are rebuilt, because SQLite cannot alter a CHECK. A book
// from before it, with a run, its transfers, a claim and its settlements, opens with every row and rowid as it was, a
// refund of 0 on each run, its triggers and indexes back, and no dangling reference. The fixture is a real file on disk
// opened by the real store, synthetic by construction.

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
import { DEBTOR_IBAN, IBAN_A, IBAN_B } from './payout-support.mjs';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
/** The migration under test, whatever number it lands with. */
const REBUILD = DATA_MIGRATIONS.find((m) => m.name.startsWith('lohn-l4-refund-set-off'));
const RUNS = 'payroll_net_pay_runs';
const MOVES = 'payroll_net_claim_moves';

/** Take the columns of the rebuild out of a table again: its old CREATE, the same rows, its indexes and triggers. */
function oldShape(raw, table, toOld) {
  const sql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
  const attached = raw.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(table);
  const old = toOld(sql);
  assert.notEqual(old, sql, 'the fixture really is the old shape');
  raw.pragma('foreign_keys = OFF');
  raw.exec(`ALTER TABLE ${table} RENAME TO ${table}_new`);
  // The rename took the children's REFERENCES along; they must name the old table again.
  raw.exec(old);
  const columns = raw.pragma(`table_info(${table})`).map((c) => c.name).join(', ');
  raw.exec(`INSERT INTO ${table} (rowid, ${columns}) SELECT rowid * 10, ${columns} FROM ${table}_new`); // gaps, so a rebuild that renumbers shows
  raw.exec(`DROP TABLE ${table}_new`);
  for (const o of attached) raw.exec(o.sql);
}

test('the L4 rebuild: an old book with runs, transfers, claims and settlements opens with every row, rowid, trigger and index as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-lohn-l4-rebuild-'));
  const file = join(dir, 'till.db');
  const clock = fixedClock('2027-06-20T09:00:00.000Z');
  const ids = sequenceIdGen();
  try {
    let store = new SqliteStore({ location: file, clock });
    const call = (name, input) => must(getAction(name).run({ store, clock, ids, actor: 'studio' }, input));
    const workspaceId = call('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: 'ws' }).workspaceId;
    const on = (name, input) => call(name, { workspaceId, ...input });
    if (store.db.prepare("SELECT 1 FROM account WHERE workspace_id = ? AND number = '1140'").get(workspaceId) === undefined) {
      on('create_account', { number: '1140', name: 'Vorschüsse', type: 'asset', idempotencyKey: 'a' });
    }
    const acc = (n) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
    const bankAccountId = on('create_bank_account', { name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: acc('1020'), idempotencyKey: 'b' }).bankAccountId;
    for (const [key, value] of [['payroll.pay_net', 'on'], ['payroll.negative_net', 'carry_forward']]) on('settings_set', { key, value, idempotencyKey: `s-${key}` });
    const person = (firstName, iban) => {
      const id = on('hr_employee_upsert', { employee: { firstName, lastName: 'Beispiel', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: `e-${firstName}` }).employeeId;
      on('payroll_payout_profile_set', { employeeId: id, iban, idempotencyKey: `p-${firstName}` });
      return id;
    };
    const P = person('Petra', IBAN_A);
    const Q = person('Quirin', IBAN_B);
    for (const m of ['2027-03', '2027-04']) on('payroll_net_pay', { runMonth: m, bankAccountId, lines: [{ employeeId: P, netMinor: -8000 }, { employeeId: Q, netMinor: 500000 }], confirm: true, idempotencyKey: `run-${m}` });
    const claims = on('list_payroll_net_claims', {}).claims;
    for (const c of claims) on('payroll_claim_settle', { claimId: c.claimId, kind: 'written_off', amountMinor: 1000, reason: 'Test', date: '2027-05-02', confirm: true, idempotencyKey: `w-${c.claimId}` });
    store.close();

    const raw = new Database(file);
    registerAccessGate(raw);
    raw.pragma('legacy_alter_table = ON');
    oldShape(raw, RUNS, (sql) => sql.replace(/^.*total_refund_minor  .*\n/m, '').replace(/^.*payroll\.claim_overpaid = pay_with_next_run.*\n/m, '').replace(' + total_refund_minor', ''));
    oldShape(raw, MOVES, (sql) =>
      sql
        .replace(",'set_off','set_off_undo'", '')
        .replace(/^.*(from_claim_id|undoes_move_id|move_date|declared_on|account_id|R-L29\)|OR 124 Abs|Lohn L4 \(R-L89\)).*\n/gm, '')
        .replace(/entry_id( +)TEXT REFERENCES/, 'entry_id$1TEXT NOT NULL REFERENCES')
        .replace(/^.*'set_off','set_off_undo'.*\n/gm, '')
        .replace(/^.*Lohn L4 \(US-Q02\.13\).*\n/m, '')
        .replace(/^.*the day either counts from.*\n/m, '')
        .replace(/created_at( +)TEXT NOT NULL,\s*\)/, 'created_at$1TEXT NOT NULL)'),
    );
    raw.exec('ALTER TABLE payroll_net_claim_lines DROP COLUMN account_id');
    raw.pragma(`user_version = ${REBUILD.generation - 1}`);
    assert.deepEqual(raw.pragma('foreign_key_check'), []);
    assert.throws(() => raw.prepare(`SELECT total_refund_minor FROM ${RUNS}`), /no such column/);
    assert.throws(() => raw.prepare(`SELECT from_claim_id FROM ${MOVES}`), /no such column/);
    const old = Object.fromEntries([RUNS, MOVES].map((t) => [t, raw.prepare(`SELECT rowid AS rid, * FROM ${t} ORDER BY rowid`).all()]));
    const attachedOf = (db, t) => db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").all(t);
    const attached = Object.fromEntries([RUNS, MOVES].map((t) => [t, attachedOf(raw, t)]));
    const children = JSON.stringify(raw.prepare('SELECT rowid AS rid, * FROM payroll_net_pay_items ORDER BY rowid').all());
    assert.ok(old[RUNS].length === 2 && old[MOVES].length === 2 && children.length > 10);
    raw.close();

    store = new SqliteStore({ location: file, clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= REBUILD.generation, 'an older build is kept out');
    const now = (t) => store.db.prepare(`SELECT rowid AS rid, * FROM ${t} ORDER BY rowid`).all();
    assert.deepEqual(now(RUNS).map(({ total_refund_minor: refund, ...r }) => (assert.equal(refund, 0), r)), old[RUNS]);
    assert.deepEqual(
      now(MOVES).map(({ from_claim_id: a, undoes_move_id: b, move_date: c, declared_on: d, account_id: e, ...r }) => (assert.deepEqual([a, b, c, d, e], [null, null, null, null, null]), r)),
      old[MOVES],
    );
    for (const t of [RUNS, MOVES]) assert.deepEqual(attachedOf(store.db, t), attached[t], `${t}: indexes and triggers`);
    assert.equal(JSON.stringify(store.db.prepare('SELECT rowid AS rid, * FROM payroll_net_pay_items ORDER BY rowid').all()), children);
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
    assert.equal(store.db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_staging'").get().n, 0);
    assert.throws(() => store.db.prepare(`UPDATE ${RUNS} SET total_refund_minor = 1`).run(), /payroll_payout_immutable/);
    assert.throws(() => store.db.prepare(`DELETE FROM ${MOVES}`).run(), /payroll_payout_immutable/);
    // A fresh book and a migrated one hold the same tables.
    const fresh = new SqliteStore({ clock });
    const shape = (db, t) => JSON.stringify([db.pragma(`table_info(${t})`), db.pragma(`foreign_key_list(${t})`), db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(t).sql.replace(/\s+/g, ' ')]);
    for (const t of [RUNS, MOVES]) assert.equal(shape(store.db, t), shape(fresh.db, t), t);
    fresh.close();

    // The migrated book works: a run pays and a set-off is written.
    on('settings_set', { key: 'payroll.claim_set_off', value: 'same_person', idempotencyKey: 's-so' });
    must(getAction('payroll_net_pay').run({ store, clock, ids, actor: 'studio' }, { workspaceId, runMonth: '2027-05', bankAccountId, lines: [{ employeeId: Q, netMinor: 100 }], confirm: true, idempotencyKey: 'after' }));
    // R-L89: the old rows name no account. It is read from their entry, also after the setting moved.
    assert.deepEqual(now('payroll_net_claim_lines').map((l) => l.account_id), [null, null]);
    on('create_account', { number: '1145', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'a45' });
    on('settings_set', { key: 'payroll.advance_account', value: '1145', idempotencyKey: 's-aa' });
    assert.deepEqual(on('list_payroll_net_claims', {}).claims.map((c) => c.accountNumbers), [['1140'], ['1140']]);
    const off = on('payroll_claim_settle', { claimId: claims[0].claimId, kind: 'written_off', amountMinor: 7000, reason: 'Rest', date: '2027-05-03', confirm: true, idempotencyKey: 'w-rest' });
    assert.deepEqual(off.posting, [{ accountNumber: '5800', debitMinor: 7000 }, { accountNumber: '1140', creditMinor: 7000 }]);
    const before = JSON.stringify([now(RUNS), now(MOVES)]);
    REBUILD.apply(store.db);
    assert.equal(JSON.stringify([now(RUNS), now(MOVES)]), before, 'a second run changes nothing');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
