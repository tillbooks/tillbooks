/**
 * Only an account a person added and that nothing names is deleted; every other one is archived (benchmark row
 * use-delete-named, 23.12.2026). Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { handleRest } from '../../dist/api/rest.js';
import { book, c } from '../support/year-end-book.mjs';
import { namedBy, tablesOf, TILL_CHART } from '../../dist/core/accounts/holders.js';

const make = (b, number, type = 'expense') => b.must('create_account', { number, name: `Konto ${number}`, type }).accountId;
const remove = (b, number) => b.call('delete_account', { accountId: b.acc(number) });
const inUse = (b, number) => b.must('list_accounts', { includeArchived: true }).accounts.find((a) => a.number === number).inUse;
/** Refused with the reason, still there, and archiving works. */
const held = (b, number, why) => {
  const accountId = b.acc(number);
  const { ok, error, usedBy, table } = remove(b, number);
  assert.deepEqual({ ok, error, usedBy, table }, { ok: false, error: 'account_in_use', table: undefined, ...why }, number);
  assert.equal(b.acc(number), accountId);
  b.must('archive_account', { accountId });
  b.must('unarchive_account', { accountId });
};

test('no account of TILL\'s own chart is deleted, used or not, and the list says so', () => {
  const b = book();
  make(b, '9100', 'equity'); // made on demand, not seeded
  make(b, '6940');
  for (const { number, inUse: said } of b.must('list_accounts', {}).accounts) {
    assert.equal(said, true, number);
    held(b, number, { usedBy: 'till' });
  }
  b.post('2026-03-01', '1020', '3200', 7000);
  b.goTo('2027-02-15');
  b.must('close_year', { year: '2026' });
  assert.equal(b.must('balance_sheet', { asOf: '2027-01-31' }).passivenMinor, c(7000));
});

test('every account number a source file names is one of the chart', () => {
  // The wage types of the in-house payroll and the demo book name accounts they make themselves.
  const OWN = /payroll\/inhouse|onboarding\/demo/;
  const root = new URL('../../src/core/', import.meta.url);
  const bounds = new Set(['1029', '2800', '2850', '2900', '2960']); // the ends of a range of bank or equity accounts
  const unknown = [];
  for (const file of readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.ts') && !OWN.test(name))) {
    readFileSync(new URL(file, root), 'utf8').split('\n').forEach((line, at) => {
      if (/^\s*(\*|\/\/|--)/.test(line)) return;
      for (const [, number] of line.matchAll(/'([1-9]\d{3})'/g)) if (!TILL_CHART.has(number) && !bounds.has(number)) unknown.push(`${file}:${at + 1} ${number}`);
    });
  }
  assert.deepEqual(unknown, []);
});

test('an account a person added goes once; an unknown id and another book\'s account are refused', () => {
  const a = book();
  const b = book({ beside: a });
  const id = make(a, '6942');
  a.must('update_account', { accountId: id, name: 'Freies Konto' });
  a.must('archive_account', { accountId: id });
  a.must('unarchive_account', { accountId: id });
  assert.equal(inUse(a, '6942'), false);
  assert.equal(b.call('delete_account', { accountId: id }).error, 'not_found');
  assert.equal(a.must('delete_account', { accountId: id, idempotencyKey: 'weg' }).ok, true);
  assert.equal(a.must('delete_account', { accountId: id, idempotencyKey: 'weg' }).ok, true, 'the same call again answers the same');
  assert.equal(a.call('delete_account', { accountId: id }).error, 'not_found');
  assert.equal(b.call('delete_account', { accountId: 'acc_unknown' }).error, 'not_found');
});

test('what somebody decided about the account\'s own valuation does not hold it, and the record of the decision stays', () => {
  const b = book();
  const id = make(b, '1031', 'asset');
  for (const fxRevaluation of ['always', 'never', 'auto']) b.must('update_account', { accountId: id, fxRevaluation });
  const told = () => b.db.prepare("SELECT action FROM audit_log WHERE entity_kind = 'account' AND entity_id = ? ORDER BY rowid").all(id).map((r) => r.action);
  assert.deepEqual(told(), ['fx_revaluation_always', 'fx_revaluation_never', 'fx_revaluation_auto']);
  assert.equal(remove(b, '1031').ok, true);
  assert.deepEqual(told(), ['fx_revaluation_always', 'fx_revaluation_never', 'fx_revaluation_auto']);

  // Any other line of the log that names it still holds it, and so does a booking.
  const other = make(b, '1032', 'asset');
  b.must('update_account', { accountId: other, fxRevaluation: 'always' });
  b.db.prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, at, hash) VALUES ('a_x', ?, 'provision', ?, 'x', '2026-01-01', 'h')").run(b.workspaceId, other);
  held(b, '1032', { usedBy: 'record', table: 'audit_log' });
  const booked = make(b, '1033', 'asset');
  b.must('update_account', { accountId: booked, fxRevaluation: 'never' });
  b.post('2026-03-01', '1033', '3200', 10);
  assert.equal(remove(b, '1033').usedBy, 'journal');
});

test('an agent\'s proposal to delete the account does not hold it, another proposal does', () => {
  const b = book();
  const agent = { ...b.deps, actor: 'agent' };
  const id = make(b, '6942');
  const { actionId } = handleRest('delete_account', { workspaceId: b.workspaceId, accountId: id, idempotencyKey: 'p' }, agent).body;
  assert.equal(typeof actionId, 'string');
  const other = make(b, '6943');
  const entry = { workspaceId: b.workspaceId, date: '2026-05-04', description: 'Vorschlag', source: 'manual', idempotencyKey: 'q', lines: [{ account: other, debit: 100 }, { account: b.acc('1000'), credit: 100 }] };
  assert.equal(handleRest('post_entry', entry, agent).body.drafted, true);
  held(b, '6943', { usedBy: 'record', table: 'agent_action' });
  assert.equal(remove(b, '6942').ok, true);
});

test('what names it now or named it once holds it: a setting and its history, a cash reason, a draft invoice, a saved sheet', () => {
  const b = book();
  for (const n of ['6941', '6505', '3410']) make(b, n, n === '3410' ? 'income' : 'expense');
  make(b, '1025', 'asset');
  b.must('settings_set', { key: 'bank.fee_account', value: '6941' });
  b.must('settings_set', { key: 'bank.fee_account', value: '6940' });
  assert.equal(remove(b, '6941').usedBy, 'record', 'the history of the setting names it');
  b.must('set_cash_reason', { code: 'kleinmaterial', name: 'Kleinmaterial', direction: 'out', counterAccountNumber: '6505' });
  assert.equal(remove(b, '6505').usedBy, 'record');
  b.must('reports_save', { name: 'Zweitkonto', source: 'general_ledger', statement: { period: { mode: 'fixed', from: '2026-01-01', to: '2026-12-31' }, accountId: b.acc('1025') }, format: 'csv' });
  assert.equal(remove(b, '1025').usedBy, 'record');
  // A draft line keeps the account the hours were generated with after the setting moved on (`account_override_id`).
  b.db.prepare("INSERT INTO contact (id, workspace_id, name, party_role, created_at) VALUES ('c1', ?, 'Beispiel AG', 'customer', '2026-01-01')").run(b.workspaceId);
  b.db.prepare("INSERT INTO document (id, workspace_id, type, status, contact_id, currency, created_at) VALUES ('d1', ?, 'invoice', 'draft', 'c1', 'CHF', '2026-01-01')").run(b.workspaceId);
  b.db.prepare("INSERT INTO document_line (id, workspace_id, document_id, position, description, quantity_milli, unit_price_minor, account_override_id) VALUES ('l1', ?, 'd1', 1, 'Stunden', 1000, 16000, ?)").run(b.workspaceId, b.acc('3410'));
  held(b, '3410', { usedBy: 'record', table: 'document_line' });
  const booked = make(b, '1021', 'asset');
  b.post('2026-03-01', '1021', '3200', 10);
  assert.equal(b.call('delete_account', { accountId: booked }).usedBy, 'journal');
});

test('every column of every table holds the account it names: by its id and, in a row of this company, by its number', () => {
  const b = book();
  const number = '6950';
  const id = make(b, number);
  const { db } = b;
  const ctx = { store: b.deps.store, workspaceId: b.workspaceId };
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
  const [missed, notPlanted, mistaken] = [[], [], []];
  const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name);
  const scanned = new Map(tablesOf(db).map((t) => [t.table, t]));
  assert.deepEqual(all.filter((t) => !scanned.has(t)), ['account', 'agent_call']);
  for (const [table, scan] of scanned) {
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
    const isOwner = (col) => /workspace_id$/.test(col.name) || (table === 'workspace' && col.name === 'id');
    const base = Object.fromEntries(cols.filter((col) => col.notnull === 1 || col.pk > 0).map((col) => [col.name, /INT|REAL|NUM/i.test(col.type) ? 987654 : `x_${col.name}`]));
    for (const col of cols.filter(isOwner)) base[col.name] = b.workspaceId;
    let [planted, tried] = [0, false];
    for (const col of cols.filter((x) => !isOwner(x) && !/BLOB|INT|REAL|NUM/i.test(x.type))) {
      const byNumber = scan.byNumber && !/zip|postal/.test(col.name) ? [JSON.stringify({ konto: number }), ...(/account/.test(col.name) ? [number, `1000,${number}`] : [])] : [];
      for (const value of [id, JSON.stringify([{ to: id }]), ...byNumber]) {
        tried = true;
        const row = { ...base, [col.name]: value };
        db.exec('SAVEPOINT p');
        try {
          db.prepare(`INSERT INTO "${table}" (${Object.keys(row).map((n) => `"${n}"`).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
          planted += 1;
          if (namedBy(ctx, { id, number }, [scan]) !== table) missed.push(`${table}.${col.name} = ${value}`);
        } catch (e) {
          if (!/SQLITE_CONSTRAINT/.test(e.code)) throw e;
          // One row a company or a store, or a seeded one: the value goes into the row that stands there.
          if (db.prepare(`UPDATE "${table}" SET "${col.name}" = ? WHERE rowid = (SELECT min(rowid) FROM "${table}")`).run(value).changes === 1) {
            planted += 1;
            if (namedBy(ctx, { id, number }, [scan]) !== table) missed.push(`${table}.${col.name} = ${value}`);
          }
        }
        db.exec('ROLLBACK TO p; RELEASE p');
      }
      // The bare number in a column that is not about accounts is an entry's, an item's, a code's or a price's.
      if (/account|rule_default/.test(col.name) || /setting/.test(table)) continue;
      const row = { ...base, [col.name]: number };
      db.exec('SAVEPOINT p');
      try {
        db.prepare(`INSERT INTO "${table}" (${Object.keys(row).map((n) => `"${n}"`).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
        if (namedBy(ctx, { id, number }, [scan]) !== null) mistaken.push(`${table}.${col.name}`);
      } catch (e) {
        if (!/SQLITE_CONSTRAINT/.test(e.code)) throw e;
      }
      db.exec('ROLLBACK TO p; RELEASE p');
    }
    if (planted === 0 && tried) notPlanted.push(table);
  }
  assert.deepEqual(missed, []);
  assert.deepEqual(mistaken, []);
  // The access gate keeps these from being written by hand; they hold people and roles.
  const gated = new Set(db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%'").all().map((t) => t.tbl_name));
  assert.deepEqual(notPlanted.filter((table) => !gated.has(table)), []);
});

test('another book\'s record holds nothing here, and neither a postcode, an amount, an entry of that number nor a longer number', () => {
  const a = book();
  const b = book({ beside: a });
  for (const w of [a, b]) make(w, '1025', 'asset');
  a.must('set_cash_reason', { code: 'zweitkonto', name: 'Zweitkonto', direction: 'out', counterAccountNumber: '1025' });
  b.must('create_contact', { name: 'Beispiel AG', partyRole: 'customer', address: { street: 'Musterweg', houseNo: '1', zip: '1025', city: 'Musterdorf', country: 'CH' } });
  b.post('2026-03-01', '1020', '3200', 1025);
  b.post('2026-03-01', '1020', '3200', 10.25);
  b.must('settings_set', { key: 'bank.fee_account', value: '10255' });
  b.db.prepare("INSERT INTO idempotency VALUES (?, 'k', 'post_entry', ?, '2026-03-01')").run(b.workspaceId, JSON.stringify({ entryId: 'e1', number: '1025' }));
  assert.equal(remove(b, '1025').ok, true);
  held(a, '1025', { usedBy: 'record', table: 'cash_reason' });
});

test('a book with more entries than the account\'s number, an item and a cost centre of that number: it can still go', () => {
  const b = book();
  for (let i = 0; i < 1030; i += 1) b.post('2026-03-01', '1020', '3200', 1);
  b.must('create_item', { name: 'Schraube', number: '1025', type: 'service', defaultUnitPriceMinor: 100 });
  b.must('create_cost_center', { code: '1025', name: 'Werkstatt' });
  make(b, '1025', 'asset');
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM journal_entry_number WHERE display = '1025'").get().n, 1);
  assert.equal(remove(b, '1025').ok, true);
});

test('a waiting proposal holds an account in a list of a setting, and the setting is named before its history', () => {
  const b = book();
  make(b, '5650');
  const input = { workspaceId: b.workspaceId, idempotencyKey: 'asked', key: 'payroll.cost_accounts', value: '5000-5099,5650' };
  assert.ok(handleRest('settings_set', input, { ...b.deps, actor: 'agent', embedder: false }).body.actionId, 'the agent only proposes it');
  held(b, '5650', { usedBy: 'record', table: 'agent_action' });
  b.must('settings_set', { key: 'payroll.cost_accounts', value: '5000-5099,5650' });
  const table = remove(b, '5650').table;
  assert.match(table, /setting/);
});
