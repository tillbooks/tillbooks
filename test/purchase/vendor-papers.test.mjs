// D342 (buy-proof, A18 US-A18.25): the papers a supplier owes before it is paid. Off by default nothing changes; under
// `hold` a bill of a supplier that owes a paper stays out of a run, today and on the day a certificate runs out.
import test from 'node:test';
import assert from 'node:assert/strict';

import { billRow, secondWorkspace } from './support.mjs';
import { world as bankWorld, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { mergeContacts } from '../../dist/core/sales/contactMerge.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createPaymentBatch, listPayableOpenItems, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { dropVendorPaper, getVendorBill, listVendorBills, listVendorPapers, recordExpense, setVendorBillHold, setVendorPaper } from '../../dist/core/purchase/index.js';

let n = 0;
const key = () => `k${(n += 1)}`;
function world(rule) {
  const t = bankWorld();
  if (rule !== undefined) must(settingsSet(t.ctx, { key: 'creditor_payments.vendor_papers', value: rule, idempotencyKey: key() }));
  const { vendorId, vendorBillId: billId } = postedBill(t, { grossMinor: 100000, seed: 'papers' });
  must(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const paper = (extra = {}) => setVendorPaper(t.ctx, { vendorId, name: 'Versicherungsnachweis', idempotencyKey: key(), ...extra });
  const bill = () => getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill;
  const blocked = () => must(listPayableOpenItems(t.ctx, {})).items.find((p) => p.billId === billId)?.blockedBy ?? null;
  const papers = (extra = {}) => must(listVendorPapers(t.ctx, { vendorId, ...extra }));
  return { ...t, vendorId, billId, paper, bill, blocked, papers };
}

test('off (default): a paper is owed and holds nothing, and the bill does not mention it', () => {
  const w = world();
  must(w.paper());
  assert.deepEqual([w.papers().owed, w.papers().rule], [1, 'off']);
  assert.equal(w.bill().holdReason, null);
  assert.equal('papersOwed' in w.bill(), false);
  assert.equal(w.blocked(), null);
});

test('warn: the bill names what is owed and stays payable', () => {
  const w = world('warn');
  must(w.paper());
  assert.deepEqual(w.bill().papersOwed, [{ name: 'Versicherungsnachweis', state: 'missing', validUntil: null }]);
  assert.equal(w.bill().holdReason, null);
  assert.equal(w.blocked(), null);
});

test('hold: out of every run until the paper is there, and again once it has run out; nothing is written on the bill', () => {
  const w = world('hold');
  const before = JSON.stringify(billRow(w.store, w.workspaceId, w.billId));
  must(w.paper());
  assert.deepEqual([w.bill().holdReason, w.bill().heldByPapers, w.blocked()], ['Unterlagen fehlen: Versicherungsnachweis', true, 'bill_on_hold']);
  const run = createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [w.billId], executionDate: '2026-07-20', idempotencyKey: key() });
  assert.deepEqual([run.ok, w.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch').get().n], [false, 0]);
  must(w.paper({ name: 'versicherungsnachweis', receivedOn: '2026-07-10', validUntil: '2026-07-19' }));
  assert.equal(w.papers().papers.length, 1, 'the same name is the same paper');
  assert.deepEqual([w.bill().holdReason, w.blocked()], [null, null], 'the last day still counts');
  assert.deepEqual(w.papers({ asOf: '2026-07-20' }).papers[0].state, 'expired');
  assert.deepEqual(w.papers({ asOf: '2026-07-09' }).papers[0].state, 'missing', 'before it arrived');
  must(w.paper({ receivedOn: '2026-07-11', validUntil: '2026-07-18' }));
  assert.equal(w.bill().holdReason, 'Unterlagen fehlen: Versicherungsnachweis (abgelaufen)');
  assert.equal(w.blocked(), 'bill_on_hold');
  assert.equal(JSON.stringify(billRow(w.store, w.workspaceId, w.billId)), before);
});

test('a hold somebody set wins in words and outlives the paper; a paid bill owes nothing', () => {
  const w = world('hold');
  must(w.paper());
  must(setVendorBillHold(w.ctx, { vendorBillId: w.billId, hold: true, reason: 'Mangel offen', idempotencyKey: key() }));
  assert.deepEqual([w.bill().holdReason, w.bill().heldByPapers], ['Mangel offen', undefined]);
  must(w.paper({ validUntil: '2027-01-31' }));
  assert.equal(w.blocked(), 'bill_on_hold');
  const paid = world('hold');
  must(paid.paper());
  must(recordPayment(paid.ctx, { intent: 'post_payment', direction: 'outgoing', date: '2026-07-19', amountMinor: 100000, bankAccountId: paid.acc('1020'), allocations: [{ vendorBillId: paid.billId, amountMinor: 100000 }], idempotencyKey: key() }));
  assert.deepEqual([paid.bill().openMinor, paid.bill().holdReason, 'papersOwed' in paid.bill()], [0, null, false]);
});

test('one bill let through needs a reason where the company asks, only that bill goes, and the row stays', () => {
  const w = world('hold');
  must(settingsSet(w.ctx, { key: 'bills.hold_reason', value: 'typed', idempotencyKey: key() }));
  must(w.paper());
  const other = must(recordExpense(w.ctx, { vendorId: w.vendorId, billDate: '2026-07-02', amountMinor: 50000, taxCode: 'none', expenseAccountId: w.acc('6500'), idempotencyKey: key() })).vendorBillId;
  const free = (extra) => setVendorBillHold(w.ctx, { vendorBillId: w.billId, hold: false, idempotencyKey: 'free', ...extra });
  const refused = free();
  assert.deepEqual([refused.error, refused.because], ['needs_reason', 'vendor_papers']);
  must(free({ reason: 'Nachweis telefonisch bestätigt' }));
  must(free({ reason: 'Nachweis telefonisch bestätigt' }));
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_paper_waiver').get().n, 1);
  assert.deepEqual([w.bill().holdReason, w.bill().papersWaivedReason, w.blocked()], [null, 'Nachweis telefonisch bestätigt', null]);
  assert.equal(getVendorBill(w.ctx, { vendorBillId: other }).vendorBill.heldByPapers, true);
  assert.throws(() => w.store.db.prepare("UPDATE vendor_paper_waiver SET reason = 'x'").run(), /immutable/);
});

test('dropped, replayed, refused, and closed to another company', () => {
  const w = world('hold');
  const ask = { vendorId: w.vendorId, name: 'Bewilligung', idempotencyKey: 'same' };
  const id = must(setVendorPaper(w.ctx, ask)).paperId;
  assert.equal(must(setVendorPaper(w.ctx, ask)).paperId, id);
  const bad = [{ receivedOn: '2026-07-20' }, { receivedOn: '2026-07-10', validUntil: '2026-07-09' }, { name: ' ' }, { note: 'ohne Eingang' }, { validUntil: 'bald' }];
  for (const extra of bad) assert.equal(w.paper(extra).ok, false, JSON.stringify(extra));
  assert.equal(setVendorPaper(w.ctx, { ...ask, vendorId: 'contact_none', idempotencyKey: key() }).error, 'not_found');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_paper').get().n, 1);
  const foreign = secondWorkspace(w).ctx;
  assert.equal(must(listVendorPapers(foreign, {})).papers.length, 0);
  assert.equal(dropVendorPaper(foreign, { paperId: id, idempotencyKey: key() }).error, 'not_found');
  assert.equal(setVendorPaper(foreign, { ...ask, idempotencyKey: key() }).error, 'not_found');
  must(dropVendorPaper(w.ctx, { paperId: id, idempotencyKey: 'drop' }));
  must(dropVendorPaper(w.ctx, { paperId: id, idempotencyKey: 'drop' }));
  assert.equal(w.bill().holdReason, null);
  assert.equal(must(listVendorBills(w.ctx, {})).bills.length, 1);
});

test('a merge of two suppliers frees no bill: the survivor owes the paper, and a paper asked for after it holds the old bill', () => {
  const w = world('hold');
  must(w.paper());
  const survivor = must(createContact(w.ctx, { partyRole: 'vendor', name: 'Seilerei Abendtal AG', idempotencyKey: key() })).contact.id;
  must(mergeContacts(w.ctx, { sourceId: w.vendorId, targetId: survivor, idempotencyKey: key() }));
  assert.deepEqual([w.bill().holdReason, w.blocked()], ['Unterlagen fehlen: Versicherungsnachweis', 'bill_on_hold']);
  assert.equal(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [w.billId], executionDate: '2026-07-20', idempotencyKey: key() }).ok, false);
  // Named by the old contact, the paper lands on the one that is left, and frees the bill.
  must(w.paper({ received: true }));
  assert.deepEqual([w.bill().holdReason, w.papers({ vendorId: survivor }).papers.length], [null, 1]);
  must(w.paper({ vendorId: survivor, name: 'Bewilligung' }));
  assert.equal(w.bill().holdReason, 'Unterlagen fehlen: Bewilligung');
});

test('the same paper of both merged suppliers is one paper: what one handed in counts, and dropping it drops both', () => {
  const w = world('hold');
  must(w.paper({ name: 'Übernahmebestätigung' }));
  const survivor = must(createContact(w.ctx, { partyRole: 'vendor', name: 'Seilerei Abendtal AG', idempotencyKey: key() })).contact.id;
  must(w.paper({ vendorId: survivor, name: 'übernahmebestätigung', received: true }));
  must(mergeContacts(w.ctx, { sourceId: w.vendorId, targetId: survivor, idempotencyKey: key() }));
  const listed = w.papers({ vendorId: survivor });
  assert.deepEqual([listed.papers.length, listed.owed, w.bill().holdReason], [1, 0, null]);
  must(dropVendorPaper(w.ctx, { paperId: listed.papers[0].paperId, idempotencyKey: key() }));
  assert.equal(w.papers({ vendorId: survivor }).papers.length, 0);
});

test('a bill let through is held again by a paper asked for later', () => {
  const w = world('hold');
  must(w.paper());
  must(setVendorBillHold(w.ctx, { vendorBillId: w.billId, hold: false, reason: 'Nachweis folgt per Post', idempotencyKey: key() }));
  assert.equal(w.bill().holdReason, null);
  const later = { ...w.ctx, clock: { ...w.ctx.clock, now: () => new Date(Date.parse(w.ctx.clock.now()) + 1000).toISOString() } };
  must(setVendorPaper(later, { vendorId: w.vendorId, name: 'Bewilligung', idempotencyKey: key() }));
  assert.equal(w.blocked(), 'bill_on_hold');
});

test('nothing holds the bill: letting it through writes no waiver, and a later paper holds it', () => {
  const w = world('hold');
  must(setVendorBillHold(w.ctx, { vendorBillId: w.billId, hold: false, reason: 'vorsorglich', idempotencyKey: key() }));
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_paper_waiver').get().n, 0);
  must(w.paper());
  assert.equal(w.bill().heldByPapers, true);
});

test('asking for a paper and dropping one take the right to pay', () => {
  for (const action of ['set_vendor_paper', 'drop_vendor_paper']) assert.equal(CAPABILITY_FOR_ACTION[action], 'pay', action);
  // The engine asks too, whoever calls it: a person who may book but not pay writes nothing.
  const w = world('hold');
  const { paperId } = must(w.paper());
  const books = { ...w.ctx, capabilities: { ...w.ctx.capabilities, assert: (c) => (c === 'pay' ? { ok: false, error: 'forbidden', capability: c } : { ok: true }) } };
  assert.equal(setVendorPaper(books, { vendorId: w.vendorId, name: 'Bewilligung', idempotencyKey: key() }).error, 'forbidden');
  assert.equal(dropVendorPaper(books, { paperId, idempotencyKey: key() }).error, 'forbidden');
  assert.equal(w.papers().papers.length, 1);
});
