// A39: a page of bank lines reads the open bills and the invoices ONCE, not once per line (docs/planning/briefs/
// bank-repairs-2312.md, the slow bank page). What a line is answered must not change by it: each case compares the page
// with every line asked alone. SYNTHETIC DATA ONLY: every name, amount, number and statement is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { listBankInbox, suggestCamtMatches, proposalContext, proposeForLine, bookBankLine, createBankAccount } from '../../dist/core/banking/index.js';
import { readBankTxnDetail } from '../../dist/core/banking/bankLines.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { mergeContacts } from '../../dist/core/sales/index.js';
import { assertClaimInvariantHolds, world, importLines, must, secondWorkspace, rowCounts, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import { seedRate } from './support.mjs';
import { GROSS, RENT, RENT_QR, customer, vendor, invoice, bill, pay, hand, run, credit, debit, linesOf } from './bank-reference-beside-entry-support.mjs';

afterEach(assertClaimInvariantHolds);

/** Every whole-book read of bills or invoices `work` prepares, by table. */
function bookReads(t, work) {
  const { db } = t.store;
  const original = db.prepare;
  const seen = { bills: 0, invoices: 0 };
  db.prepare = function prepare(sql) {
    if (/FROM vendor_bill vb\s+WHERE workspace_id = \? AND status = 'posted' AND currency/.test(sql)) seen.bills += 1;
    else if (/FROM document d\s+LEFT JOIN contact c/.test(sql) && /d\.type = 'invoice'/.test(sql)) seen.invoices += 1;
    return original.call(this, sql);
  };
  try {
    work();
  } finally {
    delete db.prepare;
    if (db.prepare !== original) db.prepare = original;
  }
  return seen;
}

/** A book with every kind of candidate: QR credits, equal bookings, part-paid, merged, equal and run-paid bills. */
function mixedBook(lines) {
  const t = world();
  const customers = ['Hotel Bergblick Muster AG', 'Seeblick Lounge GmbH', 'Kunde Beispiel AG'].map((n) => customer(t, n));
  const vendors = ['Tannenbach Immobilien AG', 'Druckerei Muster GmbH', 'Druckerei Muster Doppel GmbH'].map((n) => vendor(t, n));
  const invoices = Array.from({ length: 6 }, (_, i) => invoice(t, customers[i % 3], `i${i}`, i % 2 ? 240000 : 90000 + i * 1000));
  const bills = Array.from({ length: 9 }, (_, i) =>
    bill(t, vendors[i % 3], `b${i}`, { number: `LR-${3000 + i}`, dueDate: `2026-07-${10 + i}`, amountMinor: i % 2 ? RENT : 30000 + i * 100, ...(i === 1 ? { qr: RENT_QR } : {}) }),
  );
  pay(t, bills[2].vendorId, 'part', { out: true, amountMinor: 10000, on: [bills[2]] });
  pay(t, bills[4].vendorId, 'whole', { out: true, amountMinor: 30400, on: [bills[4]] });
  pay(t, invoices[0].contactId, 'half', { amountMinor: 20000, on: [invoices[0]] });
  hand(t, 'eq', 'Eingang ohne Angabe', '3400');
  must(mergeContacts(t.ctx, { sourceId: vendors[2], targetId: vendors[1], idempotencyKey: 'm' }));
  const paid = run(t, [bills[7]]);
  const entries = Array.from({ length: lines }, (_, i) => {
    const inv = invoices[i % 6];
    const b = i % 9;
    return i % 2
      ? credit({ ref: `L${i}`, date: `2026-07-${10 + (i % 18)}`, qrr: inv.qrr, amountMinor: i % 3 ? GROSS : 77000 + i })
      : debit({ ref: `L${i}`, date: `2026-07-${10 + (i % 18)}`, amountMinor: [RENT, 20200, 30600, 30400, RENT][(i / 2) % 5], ustrd: `Rechnung LR-${3000 + b}`, name: 'Druckerei Muster GmbH', ...(i === 4 ? { e2e: paid.e2e(bills[7]) } : {}), ...(i === 10 ? { qrr: RENT_QR } : {}) });
  });
  const { statementId } = importLines(t, { statementId: 'S', entries });
  return { t, statementId, invoices, bills, vendors };
}

/** A context without the shared reads: each line asks the book itself, as a booking does. */
function askingAlone(t) {
  const pc = proposalContext(t.ctx);
  delete pc.lazy.openBills;
  delete pc.lazy.invoices;
  return pc;
}

const rowsOf = (t, statementId) => t.store.db.prepare('SELECT * FROM bank_txn WHERE workspace_id = ? AND statement_id = ? ORDER BY rowid').all(t.workspaceId, statementId);

test('the page answers each line as the line asked alone, and reading writes nothing', () => {
  const { t, statementId } = mixedBook(36);
  const before = rowCounts(t.store, t.workspaceId);
  const rows = rowsOf(t, statementId);
  const shared = proposalContext(t.ctx);
  const together = rows.map((r) => proposeForLine(t.ctx, shared, r, readBankTxnDetail(t.ctx, r.id)));
  // From the last line to the first: what an earlier line put in the shared read decides nothing.
  const back = proposalContext(t.ctx);
  const backwards = [...rows].reverse().map((r) => proposeForLine(t.ctx, back, r, readBankTxnDetail(t.ctx, r.id))).reverse();
  const alone = rows.map((r) => proposeForLine(t.ctx, askingAlone(t), r, readBankTxnDetail(t.ctx, r.id)));
  assert.deepEqual(together, alone);
  assert.deepEqual(backwards, alone);
  const reasons = new Set(alone.map((p) => p.reasonCode));
  for (const code of ['existing_entry_amount_date', 'qr_reference_amount_differs']) assert.ok(reasons.has(code), `${code} is in the book: ${[...reasons]}`);
  assert.ok(alone.some((p) => p.target?.kind === 'open_item'), 'a supplier bill or an invoice is proposed');
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before);
});

test('ten times the lines, the same number of bill and invoice reads (the inbox page and suggest_matches)', () => {
  const [few, many] = [6, 60].map((n) => {
    const { t, statementId } = mixedBook(n);
    const inbox = bookReads(t, () => assert.equal(must(listBankInbox(t.ctx, { status: 'open', limit: 200 })).lines.length, n));
    const matches = bookReads(t, () => assert.equal(must(suggestCamtMatches(t.ctx, { statementId })).txns.length, n));
    return { inbox, matches };
  });
  assert.equal(few.inbox.bills, 1);
  assert.equal(many.inbox.bills, 1);
  assert.equal(many.matches.bills, 1);
  for (const read of ['inbox', 'matches']) {
    assert.ok(few[read].invoices === 1 && few[read].invoices === many[read].invoices, `${read}: ${JSON.stringify([few[read], many[read]])}`);
  }
});

test('a bill in EUR is never named for a line in CHF of the same amount, nor the other way round', () => {
  const t = world();
  must(createAccount(t.ctx, { number: '1025', name: 'Bankkonto EUR', type: 'asset', idempotencyKey: 'acc-1025' }));
  const { bankAccountId } = must(createBankAccount(t.ctx, { name: 'EUR-Konto', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId: t.acc('1025'), idempotencyKey: 'eur' }));
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-06-01', key: 'fx' });
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const chf = bill(t, landlord, 'chf', { number: 'LR-1' });
  const eur = bill(t, landlord, 'eur', { number: 'LR-2', currency: 'EUR' });
  importLines(t, { statementId: 'S1', entries: [debit({ ref: 'A' })] });
  importLines(t, { statementId: 'S2', iban: SAVINGS_IBAN, currency: 'EUR', entries: [debit({ ref: 'B' })] }, { bankAccountId });
  const named = Object.fromEntries(linesOf(t).map((l) => [l.currency, l.proposal.target?.documentId ?? null]));
  assert.deepEqual(named, { CHF: chf.id, EUR: eur.id });
});

test('nothing is kept from one read to the next: an invoice paid between two reads', () => {
  const t = world();
  const inv = invoice(t, customer(t, 'Seeblick Lounge GmbH'), 'i', GROSS);
  const { lines } = importLines(t, { statementId: 'S', entries: [credit({ ref: 'A', qrr: inv.qrr }), credit({ ref: 'B', qrr: inv.qrr, date: '2026-07-22' })] });
  const codes = () => Object.fromEntries(linesOf(t).map((l) => [l.bankTxnId, JSON.stringify(l.proposal)]));
  const first = codes();
  assert.match(first[lines.B], new RegExp(inv.id));
  must(bookBankLine(t.ctx, { bankTxnId: lines.A, target: { kind: 'open_item', documentId: inv.id }, idempotencyKey: 'a' }));
  assert.notEqual(codes()[lines.B], first[lines.B], 'the paid invoice is read as paid');
});

test('nothing is kept from one read to the next: a bill posted, then paid, between two reads', () => {
  const t = world();
  const landlord = vendor(t, 'Tannenbach Immobilien AG');
  const { lines } = importLines(t, { statementId: 'S', entries: [debit({ ref: 'A' }), debit({ ref: 'B', date: '2026-07-21' })] });
  const targets = () => Object.fromEntries(linesOf(t).map((l) => [l.bankTxnId, l.proposal.target?.documentId ?? null]));
  assert.deepEqual(targets(), { [lines.A]: null, [lines.B]: null });
  const rent = bill(t, landlord, 'rent');
  assert.deepEqual(targets(), { [lines.A]: rent.id, [lines.B]: rent.id }, 'two lines may both name the one open bill, a person decides');
  must(bookBankLine(t.ctx, { bankTxnId: lines.A, target: { kind: 'open_item', documentId: rent.id }, idempotencyKey: 'a' }));
  assert.deepEqual(targets(), { [lines.B]: null }, 'the paid bill is gone for the other line');
});

test('§H-TENANT: another workspace\'s bill and invoice are never in the read', () => {
  const t = world();
  const b = secondWorkspace(t);
  const other = { ...t, ...b };
  bill(other, vendor(other, 'Tannenbach Immobilien AG'), 'rent');
  const theirs = invoice(other, b.customerId, 'inv');
  const { statementId } = importLines(t, { statementId: 'S', entries: [debit({ ref: 'A' }), credit({ ref: 'B', qrr: theirs.qrr })] });
  assert.deepEqual(linesOf(t).map((l) => l.proposal.target), [null, null]);
  assert.deepEqual(must(suggestCamtMatches(t.ctx, { statementId })).txns.map((x) => x.proposal), [null, null]);
});
