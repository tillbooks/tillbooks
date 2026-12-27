// D341 (bills-due, A17 US-A17.30): the due date of a booked bill changes in the open, and nothing else does.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput } from './support.mjs';
import { setCreditorBankProfile, createPaymentBatch, generatePain001, markBatchPaid } from '../../dist/core/banking/index.js';
import { world, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import {
  changeVendorBillDueDate, createVendorBill, exportVendorBills, getVendorBill, getVendorBillHistory, listVendorBills, recordExpense,
  vendorStatement, voidVendorBill,
} from '../../dist/core/purchase/index.js';
import { applyAdditiveSchema } from '../../dist/core/store/sqlite-store.js';

const allow = (L, value = 'reason') => assert.equal(settingsSet(L.ctx, { key: 'bills.due_change', value, idempotencyKey: `due-${value}` }).ok, true);
const book = (L, extra = {}) => {
  const vendorId = extra.vendorId ?? addVendor(L.ctx, 'Seilerei Morgentau GmbH');
  const r = recordExpense(L.ctx, billInput(L, vendorId, { billDate: '2026-06-01', dueDate: '2026-07-01', ...extra }));
  assert.equal(r.ok, true, JSON.stringify(r));
  return { id: r.vendorBillId, vendorId };
};
const change = (L, id, dueDate, extra = {}) => changeVendorBillDueDate(L.ctx, { vendorBillId: id, dueDate, reason: 'Frist verlängert', idempotencyKey: `c-${dueDate}`, ...extra });
const rows = (L, t) => L.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

test('off by default: a booked bill keeps its due date and nothing offers the change', () => {
  const L = setup();
  const { id } = book(L);
  const r = change(L, id, '2026-08-31');
  assert.equal(r.error, 'due_change_off');
  assert.equal(getVendorBill(L.ctx, { vendorBillId: id }).vendorBill.dueDate, '2026-07-01');
  assert.equal(getVendorBill(L.ctx, { vendorBillId: id }).vendorBill.dueChange, undefined);
});

test('the date moves, the ledger does not, and the history names both days and the reason', () => {
  const L = setup();
  allow(L);
  const { id } = book(L);
  const before = { lines: rows(L, 'journal_line'), entries: rows(L, 'journal_entry') };
  assert.equal(getVendorBill(L.ctx, { vendorBillId: id }).vendorBill.dueChange, 'reason');
  assert.equal(change(L, id, '2026-08-31', { reason: ' ' }).error, 'needs_reason');
  const r = change(L, id, '2026-08-31');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.before.dueDate, '2026-07-01');
  assert.equal(r.vendorBill.dueDate, '2026-08-31');
  assert.equal(r.vendorBill.daysOverdue, 0);
  assert.deepEqual({ lines: rows(L, 'journal_line'), entries: rows(L, 'journal_entry') }, before);
  const event = getVendorBillHistory(L.ctx, { vendorBillId: id }).events.find((e) => e.kind === 'change_due_date');
  assert.deepEqual(event.detail, { fromDueDate: '2026-07-01', toDueDate: '2026-08-31', reason: 'Frist verlängert' });
  // The same call again answers the same and writes nothing twice.
  assert.deepEqual(change(L, id, '2026-08-31'), r);
  assert.equal(rows(L, 'vendor_bill_due_change'), 1);
});

test('free needs no reason; a wrong day, a draft, a void bill and another company are refused', () => {
  const L = setup();
  allow(L, 'free');
  const { id, vendorId } = book(L);
  assert.equal(change(L, id, '2026-05-31').reason, 'before_bill_date');
  assert.equal(change(L, id, '2026-07-01').reason, 'nothing_to_change');
  assert.equal(change(L, id, '31.08.2026').error, 'invalid_input');
  assert.equal(change(L, id, '2026-08-31', { reason: undefined }).ok, true);
  const draft = createVendorBill(L.ctx, billInput(L, vendorId, { billDate: '2026-06-02', idempotencyKey: 'd' }));
  assert.equal(change(L, draft.vendorBillId, '2026-08-30').error, 'not_posted');
  const gone = book(L, { vendorId, vendorReference: 'X-2' });
  assert.equal(voidVendorBill(L.ctx, { vendorBillId: gone.id, reason: 'doppelt', idempotencyKey: 'v' }).ok, true);
  assert.equal(change(L, gone.id, '2026-08-30').error, 'already_void');
  assert.equal(changeVendorBillDueDate({ ...L.ctx, workspaceId: 'ws_other' }, { vendorBillId: id, dueDate: '2026-09-30', reason: 'x', idempotencyKey: 'z' }).ok, false);
});

test('a past day keeps the due date agreed then, in the list, the statement and the export', () => {
  const L = setup();
  allow(L);
  const { id, vendorId } = book(L);
  assert.equal(change(L, id, '2026-08-31').ok, true); // the book's day is 2026-07-19
  const then = listVendorBills(L.ctx, { openAsOf: '2026-07-15' }).bills.find((b) => b.id === id);
  assert.equal(then.daysOverdueAsOf, 14);
  const now = listVendorBills(L.ctx, { openAsOf: '2026-07-19' }).bills.find((b) => b.id === id);
  assert.equal(now.daysOverdueAsOf, 0);
  assert.equal(vendorStatement(L.ctx, { vendorId, asOf: '2026-07-15' }).items[0].dueDate, '2026-07-01');
  assert.equal(vendorStatement(L.ctx, { vendorId }).items[0].dueDate, '2026-08-31');
  assert.match(exportVendorBills(L.ctx, { openAsOf: '2026-07-15' }).csv, /2026-07-01/);
  assert.match(exportVendorBills(L.ctx).csv, /2026-08-31/);
});

test('storage: the column moves only with its logged row, every other figure stays frozen, the log is append-only', () => {
  const L = setup();
  allow(L);
  const { id } = book(L);
  const db = L.store.db;
  assert.throws(() => db.prepare("UPDATE vendor_bill SET due_date = '2026-09-30' WHERE id = ?").run(id), /vendor_bill_immutable/);
  assert.throws(() => db.prepare('UPDATE vendor_bill SET due_date = NULL WHERE id = ?').run(id), /vendor_bill_immutable/);
  assert.equal(change(L, id, '2026-08-31').ok, true);
  assert.throws(() => db.prepare("UPDATE vendor_bill SET due_date = '2026-07-01' WHERE id = ?").run(id), /vendor_bill_immutable/);
  for (const col of ['bill_date', 'supply_date', 'currency', 'fx_rate', 'entry_id']) {
    assert.throws(() => db.prepare(`UPDATE vendor_bill SET ${col} = '2020-01-01' WHERE id = ?`).run(id), /vendor_bill_immutable/, col);
  }
  for (const col of ['net_minor', 'tax_amount_minor', 'gross_minor', 'payable_minor']) {
    assert.throws(() => db.prepare(`UPDATE vendor_bill SET ${col} = 1 WHERE id = ?`).run(id), /vendor_bill_immutable/, col);
  }
  assert.throws(() => db.prepare("UPDATE vendor_bill_due_change SET new_due_date = '2026-01-01'").run(), /vendor_bill_due_change_immutable/);
  assert.throws(() => db.prepare('DELETE FROM vendor_bill_due_change').run(), /vendor_bill_due_change_immutable/);
});

test('a book from before D341 loses the old freeze when it opens, and is frozen all the same', () => {
  const L = setup();
  const { id } = book(L);
  const db = L.store.db;
  db.exec(`CREATE TRIGGER vendor_bill_no_accounting_update BEFORE UPDATE ON vendor_bill
    WHEN OLD.status <> 'draft' AND IFNULL(OLD.due_date,'') <> IFNULL(NEW.due_date,'') BEGIN SELECT RAISE(ABORT, 'vendor_bill_immutable'); END;`);
  allow(L);
  assert.throws(() => change(L, id, '2026-08-31'), /vendor_bill_immutable/);
  assert.equal(rows(L, 'vendor_bill_due_change'), 0, 'the refused change left no row');
  applyAdditiveSchema(db);
  assert.equal(change(L, id, '2026-08-31').ok, true);
  assert.throws(() => db.prepare('UPDATE vendor_bill SET gross_minor = 1 WHERE id = ?').run(id), /vendor_bill_immutable/);
});

test('a bill in a live run and a paid bill keep their due date', () => {
  const t = world();
  allow(t);
  const bill = postedBill(t, { grossMinor: 100000, seed: 'due' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'due-p' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill.vendorBillId }], executionDate: '2026-07-20', idempotencyKey: 'due-b' }));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.dueChange, undefined);
  const inRun = change(t, bill.vendorBillId, '2026-08-31');
  assert.equal(inRun.error, 'in_payment_run');
  assert.equal(inRun.batchId, batch.batchId);
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'due-g' }));
  must(markBatchPaid(t.ctx, { batchId: batch.batchId, confirmation: true, valueDate: '2026-07-22', idempotencyKey: 'due-m' }));
  assert.equal(change(t, bill.vendorBillId, '2026-08-31').error, 'already_settled');
  assert.equal(rows(t, 'vendor_bill_due_change'), 0);
});

test('critic 23.12.: a list of a past day names the day agreed then beside the open amount, and a void bill keeps its date for good', () => {
  const t = setup();
  allow(t);
  const { id } = book(t);
  const before = getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.dueDate;
  must(change(t, id, '2026-08-31'));
  const row = listVendorBills(t.ctx, { openAsOf: '2026-07-15' }).bills.find((b) => b.id === id);
  assert.deepEqual([row.dueDate, row.dueDateAsOf], ['2026-08-31', before]);
  must(voidVendorBill(t.ctx, { vendorBillId: id, reason: 'x', idempotencyKey: 'vv' }));
  const db = t.store.db;
  db.prepare("INSERT INTO vendor_bill_due_change (id, workspace_id, vendor_bill_id, old_due_date, new_due_date, reason, changed_on, actor, created_at) VALUES ('x1', ?, ?, '2026-08-31', '2026-09-30', NULL, '2026-07-19', 'studio', '2026-07-19')").run(t.workspaceId, id);
  assert.throws(() => db.prepare("UPDATE vendor_bill SET due_date = '2026-09-30' WHERE id = ?").run(id), /vendor_bill_immutable/);
});

test('mutation of the critic: the logged row and the bill move together or not at all', () => {
  const t = setup();
  allow(t);
  const { id } = book(t);
  t.store.db.exec("CREATE TRIGGER probe_stop BEFORE UPDATE OF due_date ON vendor_bill BEGIN SELECT RAISE(ABORT, 'probe'); END");
  assert.throws(() => change(t, id, '2026-08-20'), /probe/);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_due_change').get().n, 0);
  t.store.db.exec('DROP TRIGGER probe_stop');
  assert.equal(change(t, id, '2026-08-20').ok, true);
});

test('two changes on two later days: a past day reads the date that stood at its end', () => {
  const L = setup();
  allow(L);
  const { id } = book(L);
  must(change(L, id, '2026-08-31')); // on 2026-07-19
  const later = L.at('2026-07-25T12:00:00.000Z', { realPeriods: true });
  must(change({ ctx: later }, id, '2026-09-30'));
  const dueThen = (openAsOf) => {
    const row = listVendorBills(later, { openAsOf }).bills.find((b) => b.id === id);
    return row.dueDateAsOf ?? row.dueDate;
  };
  assert.deepEqual(['2026-07-15', '2026-07-22', '2026-07-26'].map(dueThen), ['2026-07-01', '2026-08-31', '2026-09-30']);
});
