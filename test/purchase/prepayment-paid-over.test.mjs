// @ts-nocheck
/**
 * A47, an error repair: a payment run transferred a bill in full beside an open Anzahlung, so the money left twice.
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { notAutomatableInput } from '../../dist/core/automation/denylist.js';
import { workspace } from '../automation/support.mjs';

const c = (francs) => Math.round(francs * 100);
const RUN_DAY = '2026-12-02';

function world() {
  const w = workspace('prepaid');
  const b = { db: w.deps.store.db, workspaceId: w.workspaceId, acc: w.accId };
  let n = 0;
  const context = { ...w.deps, clock: { ...w.deps.clock, now: () => '2026-12-01T09:00:00.000Z' } };
  b.callAs = (actor, verb, input = {}) => handleRest(verb, { workspaceId: b.workspaceId, idempotencyKey: `pp-${(n += 1)}`, ...input }, { ...context, actor }).body;
  b.call = (verb, input) => b.callAs('studio', verb, input);
  b.must = (verb, input) => {
    const r = b.call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  b.vendor = (name) => b.must('create_contact', { name, partyRole: 'vendor' }).contact.id;
  b.vend = b.vendor('Synthetica Lieferant AG');
  b.must('set_creditor_bank_profile', { vendorId: b.vend, iban: 'CH5604835012345678009' });
  b.bank = b.must('create_bank_account', { name: 'CHF-Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.must('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset' });
  b.prepay = (amount, more = {}) => b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: c(amount), date: '2026-07-02', bankAccountId: b.acc('1020'), ...more }).supplierPrepaymentId;
  b.final = (amount, more = {}) => {
    const { vendorBillId } = b.must('create_vendor_bill', { vendorId: b.vend, billDate: '2026-08-20', dueDate: '2026-09-20', vendorReference: `SR-${(n += 1)}`, amountMinor: c(amount), taxCode: 'none', expenseAccountId: b.acc('6500'), ...more });
    b.must('post_vendor_bill', { vendorBillId });
    return vendorBillId;
  };
  b.run = (items) => b.must('create_payment_batch', { bankAccountId: b.bank, items: items.map(([vendorBillId, amount]) => ({ vendorBillId, ...(amount === undefined ? {} : { amountMinor: c(amount) }) })), executionDate: RUN_DAY }).batchId;
  b.file = (batchId, more = {}) => b.call('generate_pain001', { batchId, ...more });
  b.statusOf = (batchId) => b.must('get_payment_batch', { batchId }).batch.status;
  b.setOff = (id, bill, amount) => b.must('apply_supplier_prepayment', { supplierPrepaymentId: id, vendorBillId: bill, amountMinor: c(amount), date: '2026-12-01' });
  b.order = () => {
    const made = b.must('po_upsert', { supplierContactId: b.vend, lines: [{ description: 'Kaffeemaschine', qty: 2, unitPriceMinor: 500000 }] });
    return made.poId ?? made.po.id;
  };
  return b;
}

const refused = (answer, code) => {
  assert.equal(answer.ok, false, `expected ${code}, got ok`);
  assert.equal(answer.error, code, JSON.stringify(answer));
  return answer;
};

test('a bill paid in full beside an open Anzahlung gives no file until a person has seen it', () => {
  const b = world();
  const id = b.prepay(4500);
  const bill = b.final(5200);
  const batchId = b.run([[bill]]);
  const said = refused(b.file(batchId), 'prepayment_open');
  assert.deepEqual(said.prepaymentIds, [id]);
  assert.deepEqual(
    said.bills.map((x) => [x.vendorBillId, x.vendorName, x.amountMinor, x.currency, x.prepayments.map((p) => [p.supplierPrepaymentId, p.openMinor, p.date])]),
    [[bill, 'Synthetica Lieferant AG', c(5200), 'CHF', [[id, c(4500), '2026-07-02']]]],
  );
  assert.equal(b.statusOf(batchId), 'draft', 'nothing went out');
  refused(b.file(batchId, { seenPrepaymentIds: ['sprep_other'] }), 'prepayment_open');
  refused(b.file(batchId, { seenPrepaymentIds: true }), 'invalid_input');

  const made = b.file(batchId, { seenPrepaymentIds: [id] });
  assert.deepEqual([made.ok, made.ctrlSumMinor], [true, c(5200)]);
  const trail = b.db.prepare("SELECT actor FROM audit_log WHERE entity_kind = 'payment_batch' AND entity_id = ? AND action = 'paid_beside_prepayment'").all(batchId);
  assert.deepEqual(trail.map((r) => r.actor), ['studio'], 'who went on is kept');
  assert.equal(b.file(batchId).ok, true, 'the same file is read again without the question');
});

test('the same key asked again with the answer is not held to the refusal', () => {
  const b = world();
  const id = b.prepay(300);
  const batchId = b.run([[b.final(500)]]);
  refused(b.file(batchId, { idempotencyKey: 'one-key' }), 'prepayment_open');
  assert.equal(b.file(batchId, { idempotencyKey: 'one-key', seenPrepaymentIds: [id] }).ok, true);
});

test('neither an agent, its proposal nor an automation rule says it for a person', () => {
  const b = world();
  const id = b.prepay(4500);
  const batchId = b.run([[b.final(5200)]]);
  const drafts = () => b.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const before = drafts();
  const said = refused(b.callAs('agent', 'generate_pain001', { batchId, seenPrepaymentIds: [id], agentReason: 'Lauf vom 2. Dezember' }), 'person_only');
  assert.equal(said.field, 'seenPrepaymentIds');
  assert.equal(drafts(), before, 'no Vorschlag carries the answer');
  const foretold = b.callAs('agent', 'explain_permission', { verb: 'generate_pain001', input: { batchId, seenPrepaymentIds: [id] } });
  assert.deepEqual([foretold.verdict, foretold.reason, foretold.field], ['refuse', 'person_only', 'seenPrepaymentIds']);
  const drafted = b.callAs('agent', 'generate_pain001', { batchId, agentReason: 'Lauf vom 2. Dezember' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.match(JSON.stringify(b.call('approve_drafted_action', { actionId: drafted.actionId })), /prepayment_open/);
  assert.equal(b.statusOf(batchId), 'draft', 'the approval sends nothing out unasked');
  assert.equal(notAutomatableInput('generate_pain001', { batchId: 'pb_1', seenPrepaymentIds: ['sprep_1'] })?.field, 'seenPrepaymentIds');
  assert.equal(notAutomatableInput('generate_pain001', { batchId: 'pb_1' }), undefined);
});

test('the way out: bill out of the run, Anzahlung set off, the rest paid without a question', () => {
  const b = world();
  const id = b.prepay(4500);
  const bill = b.final(5200);
  const batchId = b.run([[bill]]);
  refused(b.file(batchId), 'prepayment_open');
  b.must('remove_payment_batch_item', { batchId, vendorBillId: bill });
  b.setOff(id, bill, 4500);
  const made = b.file(b.run([[bill]]));
  assert.deepEqual([made.ok, made.ctrlSumMinor], [true, c(700)]);
});

test('a part that leaves the Anzahlung open on the bill asks nothing, one Rappen more does', () => {
  const b = world();
  b.prepay(4500);
  assert.equal(b.file(b.run([[b.final(5200), 700]])).ok, true);
  const over = world();
  over.prepay(4500);
  refused(over.file(over.run([[over.final(5200), 700.01]])), 'prepayment_open');
});

test('a Skonto closes the bill, so the open Anzahlung is asked about although the transfer is smaller', () => {
  const b = world();
  b.prepay(100);
  const bill = b.final(1000);
  const batchId = b.must('create_payment_batch', { bankAccountId: b.bank, items: [{ vendorBillId: bill, skontoMinor: c(100), skontoReason: 'abgemacht' }], executionDate: RUN_DAY }).batchId;
  refused(b.file(batchId), 'prepayment_open');
});

test('what was paid on the bill before counts: the last part leaves nothing open for the Anzahlung', () => {
  const b = world();
  b.prepay(300);
  const bill = b.final(1000);
  b.must('record_payment', {
    direction: 'outgoing', date: '2026-09-01', currency: 'CHF', amountMinor: c(800), bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vend,
    allocations: [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: c(800) }], intent: 'post_payment',
  });
  refused(b.file(b.run([[bill, 200]])), 'prepayment_open');
});

test('two open Anzahlungen, one recorded after the run was made: a person who saw one is asked about the other', () => {
  const b = world();
  const first = b.prepay(230);
  const batchId = b.run([[b.final(570)]]);
  assert.deepEqual(refused(b.file(batchId), 'prepayment_open').prepaymentIds, [first]);
  const second = b.prepay(130);
  assert.deepEqual([...refused(b.file(batchId, { seenPrepaymentIds: [first] }), 'prepayment_open').prepaymentIds].sort(), [first, second].sort());
  assert.equal(b.file(batchId, { seenPrepaymentIds: [first, second] }).ok, true);
});

test('used up, paid back or void: nothing is asked; a set-off taken back asks again', () => {
  const b = world();
  const used = b.prepay(230);
  const setOff = b.setOff(used, b.final(230), 230);
  b.must('refund_supplier_prepayment', { supplierPrepaymentId: b.prepay(130), amountMinor: c(130), bankAccountId: b.acc('1020'), date: '2026-08-01' });
  b.must('void_supplier_prepayment', { supplierPrepaymentId: b.prepay(50) });
  assert.equal(b.file(b.run([[b.final(570)]])).ok, true);
  b.must('reverse_entry', { entryId: setOff.entryId, reason: 'Testfall' });
  refused(b.file(b.run([[b.final(571)]])), 'prepayment_open');
});

test('orders: another order of the supplier is another matter, an order nobody named on one side is not', () => {
  const b = world();
  const [one, two] = [b.order(), b.order()];
  const billFor = (po) => {
    const bill = b.final(500);
    if (po !== null) b.db.prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, source, created_by, created_at) VALUES (?, ?, ?, 'manual', 'studio', '2026-08-20T09:00:00.000Z')").run(b.workspaceId, bill, po);
    return bill;
  };
  b.prepay(500, { purchaseOrderId: one });
  refused(b.file(b.run([[billFor(one)]])), 'prepayment_open');
  refused(b.file(b.run([[billFor(null)]])), 'prepayment_open');
  assert.equal(b.file(b.run([[billFor(two)]])).ok, true);
});

test('another supplier and another company never count; merged suppliers are one', () => {
  const b = world();
  const other = b.vendor('Synthetica Drittlieferant AG');
  b.prepay(500, { vendorId: other });
  assert.equal(b.file(b.run([[b.final(500)]])).ok, true);
  // §H-TENANT: the row of a second company, moved onto our supplier's id, is not ours.
  const batchId = b.run([[b.final(501)]]);
  const second = b.must('create_workspace', { name: 'Zweite Muster GmbH' }).workspaceId;
  b.db.exec('PRAGMA foreign_keys = OFF');
  b.db.exec('CREATE TEMP TABLE copy AS SELECT * FROM supplier_prepayment LIMIT 1');
  b.db.prepare("UPDATE copy SET id = 'sprep_foreign', workspace_id = ?, contact_id = ?, entry_id = 'je_foreign'").run(second, b.vend);
  b.db.exec('INSERT INTO supplier_prepayment SELECT * FROM copy');
  assert.equal(b.file(batchId).ok, true);
  b.must('contacts_merge', { sourceId: other, targetId: b.vend, confirmed: true, reason: 'Testfall' });
  refused(b.file(b.run([[b.final(502)]])), 'prepayment_open');
});
