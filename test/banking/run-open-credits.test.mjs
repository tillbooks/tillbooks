// @ts-nocheck
// A18 US-A18.23 (owner 23.12.2026): a payment run names the open credit notes of its suppliers and still pays in full.
// A new book sets them off (`apply`, run-apply-credits.test.mjs); a book from generation 45 or 46 keeps `name`, one from before `off`. Every name is invented; the IBANs are published
// samples or constructed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { world, postedBill, must, secondWorkspace, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import {
  setCreditorBankProfile, createPaymentBatch, generatePain001, getPaymentBatch, listPaymentBatches, removePaymentBatchItem,
  discardPaymentBatch, markBatchPaid, listPayableOpenItems,
} from '../../dist/core/banking/index.js';
import { createVendorCredit, postVendorCredit, applyVendorCredit, releaseVendorCreditApplication, refundVendorCredit, voidVendorCredit } from '../../dist/core/purchase/index.js';
import { mergeContacts } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { handleRest } from '../../dist/api/rest.js';

const OTHER_IBAN = 'CH1204835123456789012';
const KEY = 'creditor_payments.open_credits';
const DAY = '2026-07-20';

/** Supplier `a` with 1'081.00 open, supplier `b` with 300.00; no credit note yet. */
function book() {
  const t = world({ realPeriods: true });
  const a = postedBill(t, { grossMinor: 108100, seed: 'a', vendorName: 'Malerei Erfunden AG' });
  const b = postedBill(t, { grossMinor: 30000, seed: 'b', vendorName: 'Zweite Lieferantin GmbH' });
  must(setCreditorBankProfile(t.ctx, { vendorId: a.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'pa' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: b.vendorId, iban: OTHER_IBAN, idempotencyKey: 'pb' }));
  let n = 0;
  const k = () => `k-${(n += 1)}`;
  must(settingsSet(t.ctx, { key: KEY, value: 'name', idempotencyKey: 'kn' }));
  return {
    t, a, b, k,
    set: (value) => must(settingsSet(t.ctx, { key: KEY, value, idempotencyKey: k() })),
    draft: (v, amountMinor, creditDate, vendorReference) =>
      must(createVendorCredit(t.ctx, { vendorId: v.vendorId, amountMinor, creditDate, vendorReference, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: k() })).vendorCreditId,
    credit(...args) {
      const id = this.draft(...args);
      must(postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: k() }));
      return id;
    },
    run: (bills, over = {}) => createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: bills.map((x) => x.vendorBillId), executionDate: DAY, idempotencyKey: k(), ...over }),
    read: (batchId) => must(getPaymentBatch(t.ctx, { batchId })).batch,
    runs: () => t.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch').get().n,
  };
}
const named = (answer) => answer.openCreditNotes.map((c) => [c.vendorCreditId, c.vendorReference, c.creditDate, c.openMinor, c.currency, c.vendorName]);

test('name: the file is over 1\'081.00 and the credit is named with number, date and open amount', () => {
  const w = book();
  assert.equal(settingDef(KEY).default, 'apply');
  assert.deepEqual(settingDef(KEY).schema.values, ['apply', 'name', 'off']);
  const c = w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  const expected = [[c, 'GS-17', '2026-07-10', 20000, 'CHF', 'Malerei Erfunden AG']];
  assert.deepEqual(named(must(listPayableOpenItems(w.t.ctx, {}))), expected, 'the proposal says it before a run exists');
  const made = must(w.run([w.a]));
  assert.equal(made.batch.openCredits, 'name');
  assert.deepEqual(named(made.batch), expected);
  assert.equal(made.batch.items[0].amountMinor, 108100);
  const file = must(generatePain001(w.t.ctx, { batchId: made.batchId, idempotencyKey: w.k() }));
  assert.match(Buffer.from(file.xmlBase64, 'base64').toString('utf8'), /<CtrlSum>1081\.00<\/CtrlSum>/);
  assert.deepEqual(named(file.batch), expected);
  assert.deepEqual(named(must(listPaymentBatches(w.t.ctx, {})).batches[0]), expected);
  assert.equal(w.t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_application').get().n, 0, 'naming sets nothing off');
  // Paid: nothing is left to decide, and the credit is as open as before.
  must(markBatchPaid(w.t.ctx, { batchId: made.batchId, confirmation: true, valueDate: DAY, idempotencyKey: w.k() }));
  assert.deepEqual([w.read(made.batchId).openCredits, named(w.read(made.batchId))], ['name', []]);
});

test('which credits: posted and open ones of the run\'s own suppliers, over a merge, of any date, oldest first', () => {
  const w = book();
  w.draft(w.a, 1000, '2026-07-02', 'Entwurf');
  must(voidVendorCredit(w.t.ctx, { vendorCreditId: w.credit(w.a, 1100, '2026-07-03', 'Storniert'), date: '2026-07-04', idempotencyKey: w.k() }));
  must(refundVendorCredit(w.t.ctx, { vendorCreditId: w.credit(w.a, 1200, '2026-07-03', 'Zurückbezahlt'), amountMinor: 1200, bankAccountId: w.t.bankId, date: '2026-07-05', idempotencyKey: w.k() }));
  const used = w.credit(w.a, 1300, '2026-07-04', 'Verrechnet');
  const app = must(applyVendorCredit(w.t.ctx, { vendorCreditId: used, applications: [{ vendorBillId: w.a.vendorBillId, amountMinor: 1300 }], date: '2026-07-06', idempotencyKey: w.k() })).applicationIds[0];
  const part = w.credit(w.a, 1400, '2026-07-05', 'Teilweise');
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: part, applications: [{ vendorBillId: w.a.vendorBillId, amountMinor: 400 }], date: '2026-07-06', idempotencyKey: w.k() }));
  const later = w.credit(w.a, 1500, '2026-08-03', 'Später');
  const foreign = w.credit(w.b, 1600, '2026-07-01', 'Andere');
  const ids = (batch) => batch.openCreditNotes.map((c) => [c.vendorCreditId, c.openMinor]);

  const run = must(w.run([w.a]));
  assert.deepEqual(ids(run.batch), [[part, 1000], [later, 1500]]);
  must(discardPaymentBatch(w.t.ctx, { batchId: run.batchId, idempotencyKey: w.k() }));
  assert.deepEqual(ids(w.read(run.batchId)), [], 'a discarded run names nothing');
  // A set-off taken back is open again and named.
  must(releaseVendorCreditApplication(w.t.ctx, { applicationId: app, date: '2026-07-07', idempotencyKey: w.k() }));
  assert.deepEqual(ids(must(w.run([w.a, w.b])).batch), [[foreign, 1600], [used, 1300], [part, 1000], [later, 1500]]);

  const m = book();
  const old = m.credit(m.b, 1700, '2026-07-02', 'Alt');
  must(mergeContacts(m.t.ctx, { sourceId: m.b.vendorId, targetId: m.a.vendorId, idempotencyKey: m.k() }));
  assert.deepEqual(named(must(m.run([m.a])).batch), [[old, 'Alt', '2026-07-02', 1700, 'CHF', 'Malerei Erfunden AG']], 'merged suppliers are one');

  const other = secondWorkspace(w.t);
  assert.deepEqual(must(listPayableOpenItems(other.ctx, {})).openCreditNotes, [], 'another book is not named');
});

test('a credit row of another workspace on the very same contact id is never named (§H-TENANT)', () => {
  const w = book();
  const own = w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  const other = secondWorkspace(w.t);
  // No verb can write this row: it stands in for a broken import, so that only the workspace filter keeps it out.
  const { db } = w.t.store;
  db.pragma('foreign_keys = OFF');
  const row = db.prepare('SELECT * FROM vendor_credit WHERE id = ?').get(own);
  const alien = { ...row, id: 'credit-of-another-book', workspace_id: other.ctx.workspaceId, vendor_reference: 'GS-FREMD', number: null, journal_entry_id: null, idempotency_key: 'alien' };
  const cols = Object.keys(alien).filter((c) => c in row);
  db.prepare(`INSERT INTO vendor_credit (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(Object.fromEntries(cols.map((c) => [c, alien[c]])));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vendor_credit WHERE contact_id = ? AND status = 'posted'").get(w.a.vendorId).n, 2);
  assert.deepEqual(must(listPayableOpenItems(w.t.ctx, {})).openCreditNotes.map((c) => c.vendorCreditId), [own]);
  assert.deepEqual(must(w.run([w.a])).batch.openCreditNotes.map((c) => c.vendorCreditId), [own]);
});

test('off: nothing is named, not in the proposal and not in the run', () => {
  const w = book();
  w.set('off');
  w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  assert.deepEqual(must(listPayableOpenItems(w.t.ctx, {})).openCreditNotes, []);
  const { batch } = must(w.run([w.a]));
  assert.deepEqual([batch.openCredits, batch.openCreditNotes, batch.items[0].amountMinor], ['off', [], 108100]);
});

test('one run chooses otherwise, keeps its value when the setting moves, and hands it to the run rebuilt from it', () => {
  const w = book();
  const c = w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  const quiet = must(w.run([w.a, w.b], { openCredits: 'off' }));
  assert.deepEqual([quiet.batch.openCredits, quiet.batch.openCreditNotes], ['off', []]);
  const rest = must(removePaymentBatchItem(w.t.ctx, { batchId: quiet.batchId, vendorBillId: w.b.vendorBillId, idempotencyKey: w.k() }));
  assert.deepEqual([rest.batch.openCredits, rest.batch.openCreditNotes], ['off', []], 'the setting says name, the first run said off');

  w.set('off');
  const loud = book();
  loud.set('off');
  const d = loud.credit(loud.a, 20000, '2026-07-10', 'GS-18');
  const run = must(loud.run([loud.a, loud.b], { openCredits: 'name' }));
  assert.deepEqual(run.batch.openCreditNotes.map((x) => x.vendorCreditId), [d]);
  const kept = must(removePaymentBatchItem(loud.t.ctx, { batchId: run.batchId, vendorBillId: loud.b.vendorBillId, idempotencyKey: loud.k() }));
  assert.deepEqual([kept.batch.openCredits, kept.batch.openCreditNotes.map((x) => x.vendorCreditId)], ['name', [d]]);
  assert.ok(c);
});

test('an unknown value is refused; a repeated key answers the first run and makes no second', () => {
  const w = book();
  w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  for (const value of ['Apply', 'on', '', null, true]) {
    const res = w.run([w.a], { openCredits: value });
    assert.deepEqual([res.error, res.field, res.allowed], ['invalid_input', 'openCredits', ['apply', 'name', 'off']], String(value));
  }
  assert.equal(w.runs(), 0);
  const input = { bankAccountId: w.t.bankAccountId, itemIds: [w.a.vendorBillId], executionDate: DAY, idempotencyKey: 'same', openCredits: 'name' };
  const first = must(createPaymentBatch(w.t.ctx, input));
  assert.deepEqual(createPaymentBatch(w.t.ctx, input), first);
  assert.deepEqual(createPaymentBatch(w.t.ctx, { ...input, openCredits: 'off' }), first, 'the engine answers the first run');
  assert.equal(w.runs(), 1);

  // Over REST a key repeated with another argument is a conflict, as for every other argument of every verb.
  const v = book();
  const deps = { store: v.t.store, clock: v.t.clock, ids: v.t.ids, actor: 'studio' };
  const call = (openCredits) => handleRest('create_payment_batch', { workspaceId: v.t.workspaceId, bankAccountId: v.t.bankAccountId, itemIds: [v.a.vendorBillId], executionDate: DAY, idempotencyKey: 'rest', openCredits }, deps).body;
  const rest = must(call('name'));
  assert.deepEqual(call('name'), rest);
  assert.equal(call('off').error, 'idempotency_key_conflict');
  assert.equal(v.runs(), 1);
});

test('a run from before the setting names nothing and says it holds no value', () => {
  const w = book();
  w.credit(w.a, 20000, '2026-07-10', 'GS-17');
  const { batchId } = must(w.run([w.a]));
  const row = w.t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'payment_batch'").pluck().all();
  for (const name of row) w.t.store.db.exec(`DROP TRIGGER "${name}"`);
  w.t.store.db.prepare('UPDATE payment_batch SET open_credits = NULL WHERE id = ?').run(batchId);
  assert.deepEqual([w.read(batchId).openCredits, w.read(batchId).openCreditNotes], [null, []]);
});

test('generation 45: an existing book stands on off, a stored choice stays, a replay changes nothing', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
  assert.deepEqual([change.from, change.to, change.generation], ['off', 'name', 45]);
  const step = DATA_MIGRATIONS.find((m) => m.generation === change.generation);
  assert.ok(step.name.startsWith(`u3-default-pin-${KEY}`));
  assert.ok(SCHEMA_GENERATION >= change.generation);
  const dir = mkdtempSync(join(tmpdir(), 'till-open-credits-'));
  const file = join(dir, 'till.db');
  try {
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    const ws = raw.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-07-19T00:00:00.000Z')");
    ws.run('ws_follow', 'Schreinerei Lindenhalde GmbH');
    ws.run('ws_chosen', 'Atelier Rebberg');
    raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', ?, '\"name\"', '2026-07-19T00:00:00.000Z', 'owner')").run(KEY);
    raw.pragma(`user_version = ${change.generation - 1}`);
    raw.close();
    const store = new SqliteStore({ location: file });
    try {
      const rows = () => JSON.stringify(store.db.prepare('SELECT workspace_id, value_json FROM workspace_setting WHERE key = ? ORDER BY workspace_id').all(KEY));
      const once = rows();
      assert.equal(once, JSON.stringify([{ workspace_id: 'ws_chosen', value_json: '"name"' }, { workspace_id: 'ws_follow', value_json: '"off"' }]));
      step.apply(store.db);
      assert.equal(rows(), once);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generation 54: a book that stood on name without a word of its own keeps it, every stored value stays, a replay changes nothing', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY && c.to === 'apply');
  assert.deepEqual([change.from, change.generation], ['name', 54]);
  const step = DATA_MIGRATIONS.find((m) => m.generation === 54 && m.name.startsWith(`u3-default-pin-${KEY}`));
  const store = new SqliteStore({ location: ':memory:' });
  try {
    registerAccessGate(store.db);
    const ws = store.db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-07-19T00:00:00.000Z')");
    const own = store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-07-19T00:00:00.000Z', 'owner')");
    for (const [id, value] of [['ws_a', null], ['ws_b', '"off"'], ['ws_c', '"apply"']]) {
      ws.run(id, `Erfunden ${id}`);
      if (value !== null) own.run(id, KEY, value);
    }
    const rows = () => store.db.prepare('SELECT value_json FROM workspace_setting WHERE key = ? ORDER BY workspace_id').pluck().all(KEY);
    step.apply(store.db);
    assert.deepEqual(rows(), ['"name"', '"off"', '"apply"']);
    step.apply(store.db);
    assert.deepEqual(rows(), ['"name"', '"off"', '"apply"']);
  } finally {
    store.close();
  }
});
