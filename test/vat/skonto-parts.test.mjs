// @ts-nocheck
/**
 * V1 of the VAT benchmark, built as the paper says (`docs/planning/vat-origin-day-design.md`, «V1 again, on paper»):
 * a customer's Skonto takes the write-off's weights (what is left of each line), stores its parts when it books
 * (`payment_skonto_part`) and is read back, never worked out again. These are the paper's tests of G7, with figures.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur 5,3 % on 3400, Handel 2,1 % on 3200) and Atelier Lindenhof GmbH
 * (effektiv). An invoice of 1'000.00 on each account at 8,1 % is 2'162.00.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, book, must } from './velowerk-world.mjs';

const parts = (w) =>
  w.store.db
    .prepare(
      `SELECT a.number AS n, p.net_minor AS net, p.tax_minor AS tax, p.base_net_minor AS bnet, p.base_tax_minor AS btax,
              p.line_positions AS pos, p.given_reason AS reason, p.journal_line_id AS line
         FROM payment_skonto_part p JOIN account a ON a.id = p.account_id WHERE p.workspace_id = ? ORDER BY p.rowid`,
    )
    .all(w.workspaceId);
const short = (w) => parts(w).map((p) => `${p.n} ${p.net}/${p.tax}`);
const credit = (w, id, position, quantityMilli) => {
  const c = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position, quantityMilli }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: c.document.id });
  return c.document.id;
};
/** A live credit note that names no line, as a book brought in from elsewhere can hold one (no verb of TILL writes it). */
const withoutPosition = (w, creditNoteId) => w.store.db.prepare('UPDATE document_line SET credited_line_position = NULL WHERE document_id = ?').run(creditNoteId);
const TWO = [['3400', 100_000], ['3200', 100_000]];

test('a credit note took half of the Handel line: the Skonto of 30.00 is 20.00 on 3400 and 10.00 on 3200', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  credit(w, id, 2, 500);
  // Left: 1'000.00 Reparatur, 500.00 Handel, open 1'621.50. Weights 2 : 1. Skonto 30.00 net and 2.43.
  const paid = must(w.payIn(id, 162_150 - 3_243, { skontoMinor: 3_000 }), 'record_payment');
  assert.equal(paid.documents[0].status, 'settled');
  assert.deepEqual(short(w), ['3400 2000/162', '3200 1000/81']);
  // Reparatur 1'081.00 less 21.62, Handel 540.50 less 10.81.
  assert.deepEqual(w.acts(), [['Reparatur', 105_938], ['Handel', 52_969]]);
});

test('a credit note and a write-off before it: the Skonto follows what both left on each line', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  credit(w, id, 1, 500);
  // Left gross: Reparatur 540.50, Handel 1'081.00. A write-off of 81.15 spreads 1 : 2 (27.05 and 54.10), as a write-off
  // always does: no write-off takes one line alone, so the paper's «write-off of the whole Handel line» cannot be made.
  must(w.payIn(id, 50_000, { writeOffMinor: 8_115 }), 'write-off');
  must(w.payIn(id, 20_000, { skontoMinor: 3_000 }), 'skonto');
  assert.deepEqual(short(w), ['3400 1000/81', '3200 2000/162']);
});

test('two Skonti of 30.00 in two part payments: each books 14.99 on 3400 and 15.01 on 3200, VAT 1.21 and 1.22', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  must(w.payIn(id, 100_000, { skontoMinor: 3_000 }), 'first');
  const second = must(w.payIn(id, 216_200 - 100_000 - 6_486, { skontoMinor: 3_000 }), 'second');
  assert.equal(second.documents[0].status, 'settled');
  // The first Skonto does not lower the weights of the second (G2). One rounding of 30.00 is 2.43; 1.22 twice would be 2.44.
  assert.deepEqual(short(w), ['3400 1499/121', '3200 1501/122', '3400 1499/121', '3200 1501/122']);
  for (const p of parts(w)) assert.notEqual(p.line, null, 'each part names the journal line it booked');
  assert.deepEqual(parts(w).map((p) => p.pos), ['[1]', '[2]', '[1]', '[2]']);
});

test('a line with 0.05 left: the Skonto does not push its activity below zero', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 100_000], ['3200', 99_995], ['3200', 5]]);
  credit(w, id, 2, 1000);
  assert.deepEqual(w.acts(), [['Reparatur', 108_100], ['Handel', 5]]);
  must(w.payIn(id, 50_000, { skontoMinor: 3_000 }), 'skonto');
  const handel = parts(w).filter((p) => p.n === '3200').reduce((n, p) => n + p.net, 0);
  assert.ok(handel <= 5, `Handel carries ${handel}`);
  const [, [, base]] = w.acts();
  assert.ok(base >= 0, `Handel stands at ${base}`);
});

test('a credit note that names no line: asked where the Skonto follows lines on two accounts, and only there', () => {
  // Effektiv, default: whole on 3800 as before, no question.
  const e = book().sales();
  const ie = e.invoice(TWO);
  withoutPosition(e, credit(e, ie, 2, 500));
  must(e.payIn(ie, 100_000, { skontoMinor: 3_000 }), 'effektiv');
  assert.deepEqual(short(e), ['3800 3000/243']);
  // Saldo, both lines on one account: nothing to tell apart, no question.
  const one = velowerk();
  const io = one.invoice([['3400', 100_000], ['3400', 100_000]]);
  withoutPosition(one, credit(one, io, 2, 500));
  must(one.payIn(io, 100_000, { skontoMinor: 3_000 }), 'one account');
  assert.deepEqual(short(one), ['3400 3000/243']);
  // Saldo, two accounts: TILL cannot say what is left of each, so it asks, and the proposal offers no Skonto.
  const w = velowerk();
  const id = w.invoice(TWO);
  withoutPosition(w, credit(w, id, 2, 500));
  const refused = w.payIn(id, 100_000, { skontoMinor: 3_000 });
  assert.deepEqual([refused.ok, refused.error, refused.why], [false, 'skonto_account_needs_decision', ['credit_unattributed']]);
  const proposal = must(w.call('suggest_payment_matches', { documentIds: [id], amountMinor: 162_150 - 3_243, rest: 'skonto', counterpartyId: w.customer, date: '2026-05-25' }), 'suggest').settlement;
  assert.equal(proposal.restOptions.includes('skonto'), false);
  assert.deepEqual(short(w), []);
});

test('the answer of the call: skontoAccountId with its reason books the whole Skonto there, checked as the write-off\'s account is', () => {
  const w = velowerk();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  const id = w.invoice([['3400', 200_000]]);
  const asked = w.payIn(id, 100_000, { skontoMinor: 3_000 });
  assert.deepEqual([asked.error, asked.overrideField], ['skonto_account_needs_decision', 'allocations[0].skontoAccountId']);
  const bare = w.payIn(id, 100_000, { skontoMinor: 3_000, skontoAccountId: w.acc('3400') });
  assert.deepEqual([bare.error, bare.field, bare.reason], ['invalid_input', 'allocations[0].skontoReason', 'override_needs_reason']);
  const bank = w.payIn(id, 100_000, { skontoMinor: 3_000, skontoAccountId: w.acc('1020'), skontoReason: 'Irrtum' });
  assert.deepEqual([bank.error, bank.field], ['invalid_input', 'allocations[0].skontoAccountId']);
  const alone = w.payIn(id, 100_000, { skontoAccountId: w.acc('3400'), skontoReason: 'ohne Skonto' });
  assert.deepEqual([alone.error, alone.reason], ['invalid_input', 'override_needs_a_skonto']);
  const audits = () => w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'skonto_account_override'").get().n;
  const before = audits();
  must(w.payIn(id, 100_000, { skontoMinor: 3_000, skontoAccountId: w.acc('3400'), skontoReason: 'Skonto gehört zur Reparatur' }), 'given');
  assert.deepEqual(parts(w).map((p) => [p.n, p.net, p.tax, p.reason]), [['3400', 3_000, 243, 'Skonto gehört zur Reparatur']]);
  assert.equal(audits(), before + 1, 'the override is in the audit log');
  // 2'162.00 less 32.43.
  assert.deepEqual(w.acts(), [['Reparatur', 212_957], ['Handel', 0]]);
});

test('the return\'s reductions line (Ziffer 235) holds the whole of a split Skonto', () => {
  const w = book().sales();
  w.do('settings_set', { key: 'payments.skonto_account', value: 'revenue_account' });
  w.do('settings_set', { key: 'vat.reductions_line', value: 'own_line' });
  const id = w.invoice(TWO);
  must(w.payIn(id, 216_200 - 3_243, { skontoMinor: 3_000 }), 'skonto');
  assert.deepEqual(short(w), ['3400 1499/121', '3200 1501/122']);
  assert.equal(w.ziffern()['235']?.[0], 3_000, JSON.stringify(w.ziffern()));
});

test('booked, then read: a setting changed afterwards moves nothing, and the rows cannot be rewritten', () => {
  const w = velowerk();
  w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9512', asOf: '2026-06-20', source: 'manual', method: 'daily', provenance: 'invented' });
  const id = w.invoice(TWO, '2026-05-17', { currency: 'EUR' });
  const open = () => must(w.call('get_document', { documentId: id }), 'get_document');
  must(w.try('record_payment', { direction: 'incoming', date: '2026-06-20', currency: 'EUR', amountMinor: 100_000, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 100_000, skontoMinor: 3_000 }] }), 'part payment');
  const stored = JSON.stringify(parts(w));
  const receivable = () => w.store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '1100'").get(w.workspaceId).b;
  const before = [receivable(), JSON.stringify(open().openMinor ?? null)];
  w.do('settings_set', { key: 'payments.skonto_account', value: 'discount_account' });
  assert.equal(JSON.stringify(parts(w)), stored);
  assert.deepEqual([receivable(), JSON.stringify(open().openMinor ?? null)], before);
  // The rest settles to the Rappen whatever the setting says now: 1100 ends at 0.00.
  w.do('settings_set', { key: 'payments.skonto_account', value: 'auto' });
  const rest = must(w.try('record_payment', { direction: 'incoming', date: '2026-06-20', currency: 'EUR', amountMinor: 216_200 - 100_000 - 3_243, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 216_200 - 100_000 - 3_243 }] }), 'rest');
  assert.equal(rest.documents[0].status, 'settled');
  assert.equal(receivable(), 0);
  assert.throws(() => w.store.db.prepare('UPDATE payment_skonto_part SET net_minor = 1').run(), /payment_skonto_part_immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM payment_skonto_part').run(), /payment_skonto_part_immutable/);
});

test('idempotent on rows, and the reversal gives the activities back: no part is written twice, none is rewritten', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  const input = { direction: 'incoming', date: '2026-05-25', amountMinor: 216_200 - 3_243, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 216_200 - 3_243, skontoMinor: 3_000 }], idempotencyKey: 'same-key' };
  const first = must(w.call('record_payment', input), 'first');
  const again = must(w.call('record_payment', input), 'replay');
  assert.equal(again.paymentId, first.paymentId);
  assert.equal(parts(w).length, 2);
  const reversed = w.try('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', date: '2026-05-26' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed).slice(0, 300));
  assert.equal(parts(w).length, 2, 'the rows stay; the payment\'s status says they are no longer live');
  assert.deepEqual(w.acts(), [['Reparatur', 108_100], ['Handel', 108_100]]);
});

test('§H-TENANT: a part is written and read under its own book only', () => {
  const a = velowerk();
  // A second book in the SAME store, so an id of the first is a real row of another book.
  const b = velowerk({ name: 'Velowerk Limmat', store: a.store, ids: a.ids });
  const ia = a.invoice(TWO);
  must(a.payIn(ia, 100_000, { skontoMinor: 3_000 }), 'a');
  assert.equal(parts(a).length, 2);
  assert.equal(parts(b).length, 0);
  const foreign = b.payIn(b.invoice([['3400', 200_000]]), 100_000, { skontoMinor: 3_000, skontoAccountId: a.acc('3400'), skontoReason: 'fremd' });
  assert.equal(foreign.ok, false, 'an account of another book is no account here');
});
