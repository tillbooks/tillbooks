// The books of the reference-beside-an-equal-entry tests (docs/planning/lane-rulings/bank-reference-paper.md).
// SYNTHETIC DATA ONLY: every name, amount, number and statement is invented.

import assert from 'node:assert/strict';

import { listBankInbox, bookBankLine, setCreditorBankProfile, createPaymentBatch, generatePain001 } from '../../dist/core/banking/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/payment.js';
import { buildQrrReference } from '../../dist/core/payments/reference.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { importLines, must, issueInvoice, balanceOf, rowCounts, SAVINGS_IBAN } from './bank-inbox-support.mjs';

export const GROSS = 259440; // the walk's 2'594.40, 8.1 % on 2'400.00
export const RENT = 48000;
export const DAY = '2026-07-20';
export const RENT_QR = buildQrrReference('880011');

export const customer = (t, name, key = name) => must(createContact(t.ctx, { partyRole: 'customer', name, idempotencyKey: `c-${key}` })).contact.id;
export const vendor = (t, name, key = name) => must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: `v-${key}` })).contact.id;
export const invoice = (t, contactId, key, netMinor = 240000) => {
  const d = issueInvoice(t.ctx, { contactId, key, netMinor, taxCode: 'UST81' });
  return { id: d.id, number: d.number, contactId, qrr: buildQrrReference(d.number) };
};

/** A supplier's bill: `number` is the supplier's own, `qr` the reference printed on its QR-bill. */
export function bill(t, vendorId, key, { dueDate = DAY, number, qr, amountMinor = RENT, currency } = {}) {
  const b = must(
    createVendorBill(t.ctx, {
      ...(currency !== undefined ? { currency } : {}),
      taxCode: 'none', vendorId, billDate: '2026-06-01', dueDate, amountMinor, expenseAccountId: t.acc('6000'),
      ...(number !== undefined ? { vendorReference: number } : {}),
      ...(qr !== undefined ? { paymentReferenceKind: 'qrr', paymentReference: qr } : {}),
      idempotencyKey: `b-${key}`,
    }),
  );
  must(postVendorBill(t.ctx, { vendorBillId: b.vendorBillId, idempotencyKey: `bp-${key}` }));
  return { id: b.vendorBillId, vendorId };
}

/** A payment a person typed: the entry it posted. No `on`: money on account. */
export function pay(t, contactId, key, { on = [], amountMinor = GROSS, date = DAY, out = false, account = '1020', reference } = {}) {
  const share = on.map((d) => ({ ...(out ? { vendorBillId: d.id } : { documentId: d.id }), amountMinor: d.part ?? amountMinor }));
  const p = must(
    recordPayment(t.ctx, {
      direction: out ? 'outgoing' : 'incoming', date, amountMinor, currency: 'CHF', bankAccountId: t.acc(account),
      counterpartyKind: out ? 'supplier' : 'customer', counterpartyId: contactId, allocations: share,
      ...(reference !== undefined ? { reference } : {}),
      source: 'manual', intent: PAYMENT_INTENTS.record, idempotencyKey: `pay-${key}`,
    }),
    `payment ${key}`,
  );
  return t.store.db.prepare('SELECT journal_entry_id AS e FROM payment WHERE id = ?').get(p.paymentId ?? p.payment.id).e;
}
export const payBill = (t, b, key, more = {}) => pay(t, b.vendorId, key, { out: true, amountMinor: RENT, on: [b], ...more });

/** A booking by hand in the journal, against `counter`. */
export const hand = (t, key, description, counter, { amountMinor = GROSS, out = false, date = DAY } = {}) =>
  must(
    postEntry(t.ctx, {
      date, source: 'manual', description, idempotencyKey: `e-${key}`,
      lines: out
        ? [{ account: t.acc(counter), debit: amountMinor }, { account: t.acc('1020'), credit: amountMinor }]
        : [{ account: t.acc('1020'), debit: amountMinor }, { account: t.acc(counter), credit: amountMinor }],
    }),
    `entry ${key}`,
  ).entryId;

/** A generated payment run over `bills`: its id and the EndToEndId of each item. */
export function run(t, bills, key = 'run') {
  for (const vendorId of new Set(bills.map((b) => b.vendorId))) must(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: `cbp-${key}-${vendorId}` }));
  const { batchId } = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: bills.map((b) => b.id), executionDate: '2027-01-11', idempotencyKey: key }));
  must(generatePain001(t.ctx, { batchId, idempotencyKey: `gen-${key}` }));
  const items = t.store.db.prepare('SELECT vendor_bill_id AS bill, end_to_end_id AS e2e FROM payment_batch_item WHERE batch_id = ?').all(batchId);
  return { batchId, e2e: (b) => items.find((i) => i.bill === b.id).e2e, pmtInfId: t.store.db.prepare('SELECT pmt_inf_id AS p FROM payment_batch WHERE id = ?').get(batchId).p };
}

export const credit = (over) => ({ ref: 'X', amountMinor: GROSS, cd: 'CRDT', date: DAY, name: 'Hotel Bergblick Muster AG', ...over });
export const debit = (over) => ({ ref: 'X', amountMinor: RENT, cd: 'DBIT', date: DAY, name: 'Tannenbach Immobilien AG', ...over });
/** One line on one statement: its id. */
export const one = (t, entry) => importLines(t, { statementId: 'S', entries: [entry] }).lines[entry.ref ?? 'X'];
export const linesOf = (t) => must(listBankInbox(t.ctx, { status: 'open' })).lines;
export const lineOf = (t, id) => linesOf(t).find((l) => l.bankTxnId === id);
export const bank = (t) => balanceOf(t.store, t.workspaceId, '1020');

/** Books what the line proposes, as a click would, and answers what that posted. */
export function click(t, line) {
  const before = bank(t);
  const rows = rowCounts(t.store, t.workspaceId);
  must(bookBankLine(t.ctx, { bankTxnId: line.bankTxnId, target: line.proposal.target, idempotencyKey: `click-${line.bankTxnId}` }));
  const after = rowCounts(t.store, t.workspaceId);
  return { moved: bank(t) - before, entries: after.entries - rows.entries, payments: after.payments - rows.payments };
}

/** What a click beside a booking may post. */
export const NOTHING = { moved: 0, entries: 0, payments: 0 };

/** Never safe: no bulk booking and no rule may take the line. */
function assertNeverSafe(line) {
  assert.equal(line.proposal.certainty, 'check');
  assert.equal(line.attention, 'needs');
  assert.notEqual(line.bulkBookable, true);
}

/** ENTRY: the entry is proposed, `open` is named beside it, and the click posts nothing. */
export function assertEntry(t, id, entryId, open = null) {
  const line = lineOf(t, id);
  assert.deepEqual(line.proposal.target, { kind: 'existing_entry', entryId });
  assertNeverSafe(line);
  assert.equal(line.proposal.reasonParams.openDocumentId ?? null, open?.id ?? null, 'the document still open is named');
  assert.deepEqual(click(t, line), NOTHING);
}

/** NEITHER: nothing to click, the entry named, and `open` when a document is. */
export function assertNeither(t, id, entryId, open = null) {
  const line = lineOf(t, id);
  assert.equal(line.proposal.target, null);
  assertNeverSafe(line);
  assert.deepEqual([line.proposal.reasonCode, line.proposal.reasonParams.undecided, line.proposal.reasonParams.entryId], ['existing_entry_amount_date', true, entryId]);
  assert.equal(line.proposal.reasonParams.openDocumentId ?? null, open?.id ?? null, 'the document still open is named');
}

export const item = (d) => ({ kind: 'open_item', documentId: d.id });
