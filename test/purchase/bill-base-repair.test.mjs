// @ts-nocheck
/**
 * Generation 67: a book from before 25.12.2026 keeps the cost of a bill with a discount, a split line or input VAT below
 * zero wrong. Every bill here is posted by today's engine, then its figures are put back to what the old rule wrote (the
 * entry's total debit, the VAT without its sign); after the step each row has to be what today's engine wrote. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setup, addVendor, secondWorkspace } from './support.mjs';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { recordExpense, voidVendorBill, correctVendorBillVat, reclassifyVendorBill } from '../../dist/core/purchase/index.js';
import { repairBillBase as step } from '../../dist/core/purchase/billBaseRepair.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { getAuditLog } from '../../dist/core/ledger/auditLog.js';

/** As the open runs it: inside one transaction. */
const repairBillBase = (db) => db.transaction(() => step(db))();
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 700)), r);

function world(opts = {}) {
  const t = setup(opts);
  const vendor = addVendor(t.ctx, 'Synthetica Werkzeug AG', 'v-rep');
  let n = 0;
  const bill = (lines, over = {}) => {
    n += 1;
    return must(recordExpense(t.ctx, { vendorId: vendor, billDate: '2026-07-01', vendorReference: `R-${n}`, amountIsGross: false, lines, idempotencyKey: `r-${n}`, ...over })).vendorBillId;
  };
  const goods = (amountMinor, taxCode = 'VST-M', over = {}) => ({ text: 'Ware', amountMinor, taxCode, accountId: t.acc('4000'), ...over });
  const off = (amountMinor, taxCode = 'VST-M', over = {}) => ({ text: 'Rabatt', kind: 'discount', amountMinor, taxCode, accountId: t.acc('4000'), ...over });
  const db = t.store.db;
  const all = () => ({
    bills: db.prepare('SELECT * FROM vendor_bill ORDER BY rowid').all().map((r) => ({ ...r })),
    corrections: db.prepare('SELECT * FROM vendor_bill_correction ORDER BY rowid').all().map((r) => ({ ...r })),
    ledger: db.prepare('SELECT * FROM journal_line ORDER BY rowid').all().map((r) => ({ ...r })),
  });
  const triggers = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all().map((r) => ({ ...r }));
  const audits = () => db.prepare("SELECT entity_id AS id FROM audit_log WHERE action = 'cost_read_again' ORDER BY rowid").all().map((r) => r.id);
  /** What the build before the fix kept for the same entries. */
  const makeOld = () => {
    const vat = (entry) => db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number IN ('1170', '1171')").get(entry).n;
    const was = triggers().filter((x) => ['vendor_bill_accounting_frozen', 'vendor_bill_correction_no_update'].includes(x.name));
    assert.equal(was.length, 2);
    for (const x of was) db.exec(`DROP TRIGGER ${x.name}`);
    for (const b of db.prepare('SELECT id, entry_id AS e FROM vendor_bill WHERE entry_id IS NOT NULL').all()) {
      const gross = db.prepare('SELECT SUM(base_debit_minor) AS n FROM journal_line WHERE entry_id = ?').get(b.e).n;
      const tax = Math.abs(vat(b.e));
      db.prepare('UPDATE vendor_bill SET base_gross_minor = ?, base_tax_minor = ?, base_net_minor = ? WHERE id = ?').run(gross, tax, gross - tax, b.id);
      let moved = vat(b.e);
      for (const c of db.prepare('SELECT id, entry_id AS e FROM vendor_bill_correction WHERE vendor_bill_id = ? ORDER BY rowid').all(b.id)) {
        moved += vat(c.e);
        db.prepare('UPDATE vendor_bill_correction SET new_base_tax_minor = ?, new_base_net_minor = ? WHERE id = ?').run(Math.abs(moved), gross - Math.abs(moved), c.id);
      }
    }
    for (const x of was) db.exec(x.sql);
  };
  return { t, db, vendor, bill, goods, off, all, triggers, audits, makeOld };
}

/** Old figures in, one step, today's figures out; `wrong` are the bills it had to touch. */
function mends(w, wrong) {
  const right = w.all();
  const guards = w.triggers();
  w.makeOld();
  const old = w.all();
  const spoiled = right.bills.filter((b, i) => JSON.stringify(b) !== JSON.stringify(old.bills[i])).map((b) => b.id);
  assert.deepEqual(spoiled.sort(), [...wrong].sort(), 'the old rule was wrong on these bills and on no other');
  const touched = new Set([...wrong, ...right.corrections.filter((c, i) => JSON.stringify(c) !== JSON.stringify(old.corrections[i])).map((c) => c.vendor_bill_id)]);
  repairBillBase(w.db);
  assert.deepEqual(w.all(), right);
  assert.deepEqual(w.triggers(), guards, 'both guards stand again');
  assert.deepEqual(w.audits().sort(), [...touched].sort(), 'one audit row per bill');
  repairBillBase(w.db);
  assert.deepEqual(w.all(), right);
  assert.equal(w.audits().length, touched.size, 'a second run writes nothing');
  return touched.size;
}

test('discounts, a split line, VAT below zero, a retention, Bezugsteuer, a euro bill and a voided one; ordinary bills stay', () => {
  const w = world();
  const { t, db, bill, goods, off } = w;
  const code = (kind) => db.prepare('SELECT code FROM tax_code WHERE workspace_id = ? AND kind = ? LIMIT 1').get(t.workspaceId, kind).code;
  const [a, b] = ['A', 'B'].map((c) => db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${c}`, t.workspaceId, c, `Kostenstelle ${c}`) && `cc-${c}`);
  must(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 's' }));
  must(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc' }));
  must(settingsSet(t.ctx, { key: 'bills.retention_account', value: '2980', idempotencyKey: 'rm' }));
  // Right under the old rule too.
  bill([goods(16_243)]);
  bill([goods(10_000), goods(5_000, 'VST-M26', { accountId: t.acc('6500') })]);
  bill([goods(10_000, code('reverse_charge'))]);
  bill([goods(9_999, 'none')], { currency: 'EUR', fxRate: '0.95123' });
  bill([goods(10_000)], { retentionMinor: 1_000 });
  const wrong = [
    bill([goods(10_000), goods(6_243), off(3_243)]),
    bill([goods(10_000, 'VST-I', { accountId: t.acc('1500') }), off(1_000, 'VST-I', { accountId: t.acc('1500') })]),
    bill([goods(10_000, 'VST-M', { splits: [{ percent: 60, costCenterId: a }, { percent: 40, costCenterId: b }] })]),
    bill([goods(100_000, 'none'), off(30_000, code('import'))]),
    bill([goods(10_000, code('reverse_charge')), off(2_000, code('reverse_charge'))]),
    bill([goods(9_999, 'VST-M'), goods(777, 'none'), off(1_111, 'VST-M')], { currency: 'EUR', fxRate: '0.95123' }),
    bill([goods(10_000), off(2_000)], { retentionMinor: 1_000 }),
  ];
  const voided = bill([goods(8_000), off(500)]);
  must(voidVendorBill(t.ctx, { vendorBillId: voided, reason: 'Testfall', idempotencyKey: 'void' }));
  mends(w, [...wrong, voided]);
  assert.equal(must(getAuditLog(t.ctx, {})).chainVerified, true);
});

test('a bill whose VAT code or account was corrected: the corrections follow, each from the entries up to it', () => {
  const w = world();
  const { t, bill, goods, off } = w;
  const one = bill([goods(10_000), off(2_000)]);
  must(correctVendorBillVat(t.ctx, { vendorBillId: one, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'c1' }));
  must(correctVendorBillVat(t.ctx, { vendorBillId: one, taxCode: 'VST-M', date: '2026-07-11', idempotencyKey: 'c2' }));
  must(reclassifyVendorBill(t.ctx, { vendorBillId: one, expenseAccountId: t.acc('6500'), date: '2026-07-12', idempotencyKey: 'c4' }));
  const plain = bill([goods(5_000)]);
  must(correctVendorBillVat(t.ctx, { vendorBillId: plain, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'c3' }));
  assert.equal(w.all().corrections.length, 4);
  mends(w, [one]);
});

test('an ordinary euro bill whose code was corrected: its VAT may end a Rappen below zero, and the correction says so', () => {
  const w = world();
  const { t, bill, goods } = w;
  for (let i = 0; i < 60; i += 1) {
    const id = bill([goods(10_000 + i * 137)], { currency: 'EUR', fxRate: `0.9${String(3 + ((i * 7919) % 9000)).padStart(4, '0')}`, amountIsGross: true });
    must(reclassifyVendorBill(t.ctx, { vendorBillId: id, expenseAccountId: t.acc('6500'), vatBox: 'name', date: '2026-07-09', idempotencyKey: `er-${i}` }));
    must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'none', date: '2026-07-10', idempotencyKey: `ec-${i}` }));
  }
  // Since 27.12.2026 a correction takes back in francs exactly what the bill booked; before, it was converted again and could
  // take one Rappen more. Such entries stand in older books: one Rappen of the credit goes from the cost to 1170.
  assert.ok(w.all().corrections.every((c) => c.new_tax_code !== 'none' || c.new_base_tax_minor === 0), 'no rest any more');
  const was = w.triggers().filter((x) => ['journal_line_no_update_posted', 'vendor_bill_correction_no_update'].includes(x.name));
  assert.equal(was.length, 2);
  for (const x of was) w.db.exec(`DROP TRIGGER ${x.name}`);
  const older = w.all().corrections.filter((c, i) => c.kind === 'vat' && i % 5 === 1);
  for (const c of older) {
    const credit = (sql) => w.db.prepare(`SELECT l.rowid AS id FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.base_credit_minor > 1 AND ${sql} LIMIT 1`).get(c.entry_id).id;
    w.db.prepare('UPDATE journal_line SET base_credit_minor = base_credit_minor + 1 WHERE rowid = ?').run(credit("a.number = '1170'"));
    w.db.prepare('UPDATE journal_line SET base_credit_minor = base_credit_minor - 1 WHERE rowid = ?').run(credit("a.number <> '1170'"));
    w.db.prepare('UPDATE vendor_bill_correction SET new_base_tax_minor = new_base_tax_minor - 1, new_base_net_minor = new_base_net_minor + 1 WHERE id = ?').run(c.id);
  }
  for (const x of was) w.db.exec(x.sql);
  assert.ok(w.all().corrections.some((c) => c.new_base_tax_minor < 0), 'the case this test is about');
  assert.ok(mends(w, []) > 0, 'only corrections were wrong');
});

test('an old file is mended when it is opened: two companies, a discount on another cost account than the goods', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-bill-base-'));
  const location = join(dir, 'till.db');
  try {
    const w = world({ location });
    const first = w.bill([w.goods(10_000), w.off(2_000, 'VST-M', { accountId: w.t.acc('6500') }), w.goods(3_000, 'VST-M', { accountId: w.t.acc('6500') })]);
    const other = secondWorkspace(w.t);
    const vendor = addVendor(other.ctx, 'Zweite Synthetica AG', 'v-two');
    const line = (amountMinor, over) => ({ text: 'Ware', amountMinor, taxCode: 'VST-M', accountId: other.acc('4000'), ...over });
    const second = must(recordExpense(other.ctx, { vendorId: vendor, billDate: '2026-07-01', vendorReference: 'Z-1', amountIsGross: false, lines: [line(7_000), line(1_000, { kind: 'discount' })], idempotencyKey: 'z-1' })).vendorBillId;
    must(correctVendorBillVat(other.ctx, { vendorBillId: second, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'z-2' }));
    const right = w.all();
    w.makeOld();
    assert.notDeepEqual(w.all(), right);
    w.db.pragma('user_version = 66');
    w.t.store.close();
    const store = new SqliteStore({ location, beforeUpgrade: () => {} });
    const all = (table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }));
    assert.deepEqual({ bills: all('vendor_bill'), corrections: all('vendor_bill_correction'), ledger: all('journal_line') }, right);
    const audits = store.db.prepare("SELECT workspace_id AS ws, entity_id AS id, actor FROM audit_log WHERE action = 'cost_read_again' ORDER BY entity_id").all().map((r) => ({ ...r }));
    assert.deepEqual(audits, [{ ws: w.t.workspaceId, id: first, actor: 'system' }, { ws: other.workspaceId, id: second, actor: 'system' }].sort((x, y) => (x.id < y.id ? -1 : 1)));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an entry with a leg nobody knows is left as it is, and the book opens', () => {
  const w = world();
  const { t, db, bill, goods, off } = w;
  const id = bill([goods(10_000), off(2_000)]);
  // Somebody renumbered the input VAT account: what the bill cost cannot be told from its legs any more.
  db.prepare("UPDATE account SET number = '1179' WHERE workspace_id = ? AND number = '1170'").run(t.workspaceId);
  const guards = w.triggers();
  db.exec('DROP TRIGGER vendor_bill_accounting_frozen');
  db.prepare('UPDATE vendor_bill SET base_gross_minor = 99999, base_net_minor = 99999, base_tax_minor = 0 WHERE id = ?').run(id);
  repairBillBase(db);
  assert.equal(db.prepare('SELECT base_gross_minor AS n FROM vendor_bill WHERE id = ?').get(id).n, 99_999);
  assert.equal(w.audits().length, 0);
  assert.deepEqual(w.triggers(), guards);
});

test('after the step a posted bill is as frozen as before, also between an empty figure and minus one Rappen', () => {
  const w = world();
  const id = w.bill([w.goods(10_000), w.off(2_000)]);
  repairBillBase(w.db);
  assert.throws(() => w.db.prepare('UPDATE vendor_bill SET base_net_minor = base_net_minor + 1 WHERE id = ?').run(id), /vendor_bill_immutable/);
  w.db.exec('DROP TRIGGER vendor_bill_accounting_frozen');
  w.db.prepare('UPDATE vendor_bill SET base_tax_minor = -1 WHERE id = ?').run(id);
  repairBillBase(w.db);
  assert.equal(w.db.prepare('SELECT base_tax_minor AS n FROM vendor_bill WHERE id = ?').get(id).n, 648);
  w.db.exec('DROP TRIGGER vendor_bill_accounting_frozen');
  w.db.prepare('UPDATE vendor_bill SET base_tax_minor = NULL, base_gross_minor = NULL WHERE id = ?').run(id);
  repairBillBase(w.db);
  assert.throws(() => w.db.prepare('UPDATE vendor_bill SET base_tax_minor = -1 WHERE id = ?').run(id), /vendor_bill_immutable/);
});
