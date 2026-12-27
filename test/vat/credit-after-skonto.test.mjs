// @ts-nocheck
/**
 * N37 of the VAT benchmark (row post-credit-after-skonto, US-A06.11; story US-A13.10): a full credit note after a payment with
 * Skonto credited every line in full, so the discount was given back twice. It credits what the Skonto left.
 * Invented data only: Velowerk Sihl (Saldo, Reparatur 5,3 % on 3400, Handel 2,1 % on 3200), Atelier Lindenhof GmbH (effektiv).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';

const TWO = [['3400', 100_000], ['3200', 100_000]];
const draft = (w, id, more = { mode: 'full' }) => w.try('create_credit_note', { fromInvoiceId: id, reason: 'Retour', ...more });
const credit = (w, id, more) => {
  const noteId = must(draft(w, id, more), 'draft').document.id;
  return { noteId, ...must(w.try('issue_credit_note', { creditNoteId: noteId }), 'issue') };
};
/** What the customer has to pay (+) or to get (-). */
const owes = (w) => w.store.db.prepare(`SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?`).pluck().get(w.workspaceId, w.acc('1100'));
const ofAccount = (w, n, col = '') => w.store.db.prepare(`SELECT COALESCE(SUM(l.${col}debit_minor - l.${col}credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?`).pluck().get(w.workspaceId, w.acc(n));
const rows = (w, table) => w.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

test('effektiv: 2000.00, paid 1081.00 with a Skonto of 21.62, credited whole: Ziffer 200 and 303 end at 0, the customer gets what was paid', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  const before = [rows(w, 'journal_line'), rows(w, 'payment_skonto_part')].map((r) => JSON.stringify(r));
  const { noteId } = credit(w, id);
  const z = w.ziffern(Q2);
  assert.deepEqual([z['200'] ?? null, z['303'] ?? null], [null, null]);
  assert.equal(owes(w), -108_100);
  assert.equal(ofAccount(w, '2200'), 0);
  const note = w.do('get_document', { documentId: noteId }).document;
  assert.deepEqual([note.subtotalMinor, note.taxMinor, note.totalMinor], [197_838, 16_025, 213_863]);
  assert.deepEqual(rows(w, 'document_line').filter((l) => l.document_id === noteId).map((l) => [l.quantity_milli, l.unit_price_minor, l.line_total_minor]), [[1000, 100_000, 98_919], [1000, 100_000, 98_919]]);
  // Append only: nothing that stood before is another one now.
  assert.equal(JSON.stringify(rows(w, 'journal_line').slice(0, JSON.parse(before[0]).length)), before[0]);
  assert.equal(JSON.stringify(rows(w, 'payment_skonto_part')), before[1]);
});

for (const [name, lines] of [['one activity', [['3400', 200_000]]], ['two activities', TWO], ['unequal lines', [['3400', 99_999], ['3200', 33_333], ['3400', 7]]]]) {
  test(`Saldo, ${name}: after the full credit note every activity and the tax stand at 0`, () => {
    const w = velowerk();
    const id = w.invoice(lines);
    must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
    credit(w, id);
    assert.deepEqual(w.acts(Q2).filter(([, minor]) => minor !== 0), []);
    assert.equal(w.payable(Q2), 0);
    assert.equal(owes(w), -108_100);
  });
}

test('the same credit note issued twice with one key is one entry', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  const make = { fromInvoiceId: id, mode: 'full', reason: 'Retour', idempotencyKey: 'n37-make' };
  const noteId = w.do('create_credit_note', make).document.id;
  assert.equal(w.do('create_credit_note', make).document.id, noteId);
  const issue = { creditNoteId: noteId, idempotencyKey: 'n37-issue' };
  w.do('issue_credit_note', issue);
  const count = rows(w, 'journal_line').length;
  w.do('issue_credit_note', issue);
  assert.equal(rows(w, 'journal_line').length, count);
});

test('one line of two credited whole gives back what is left of it; the other one closes the invoice to the Rappen', () => {
  for (const world of [() => book().sales(), () => velowerk()]) {
    const w = world();
    const id = w.invoice([['3400', 99_999], ['3200', 33_333]]);
    must(w.payIn(id, 50_000, { skontoMinor: 1_777 }));
    credit(w, id, { mode: 'partial', lines: [{ position: 1 }] });
    credit(w, id, { mode: 'partial', lines: [{ position: 2 }] });
    assert.equal(owes(w), -50_000);
    assert.equal(ofAccount(w, '2200'), 0);
    assert.equal(w.payable(Q2), 0);
  }
});

test('a line in two pieces, and an amount above what is left, which is refused and named', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 100_000, 'UST81', { quantityMilli: 2000, unitPriceMinor: 50_000 }]]);
  must(w.payIn(id, 50_000, { skontoMinor: 2_000 }));
  credit(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] });
  // The last piece of a line gives back what is left of the line.
  assert.equal(must(draft(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] })).document.subtotalMinor, 48_000);
  const more = draft(w, id, { mode: 'partial', amountMinor: 48_001 });
  assert.deepEqual([more.error, more.remainingNetMinor], ['invalid_input', 48_000]);
  credit(w, id, { mode: 'partial', amountMinor: 48_000 });
  assert.deepEqual([owes(w), ofAccount(w, '2200'), w.payable(Q2)], [-50_000, 0, 0]);
});

test('a piece that is not the last and costs more than is left of its line is refused and names what is left', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 0, 'UST81', { quantityMilli: 3000, unitPriceMinor: 10_000 }], ['3200', 100_000]]);
  must(w.payIn(id, 1_000, { skontoMinor: 78_000 }));
  // Line 1: 300.00 less 180.00 of the Skonto.
  const noteId = must(draft(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli: 2000 }] })).document.id;
  const r = w.try('issue_credit_note', { creditNoteId: noteId });
  assert.deepEqual([r.error, r.reason, r.remainingLineNetMinor], ['over_credit', 'line_over_credit', 12_000]);
});

test('a draft made before the Skonto was taken is refused at its issue and names what is left', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 100_000]]);
  const noteId = must(draft(w, id)).document.id;
  must(w.payIn(id, 50_000, { skontoMinor: 2_000 }));
  const r = w.try('issue_credit_note', { creditNoteId: noteId });
  assert.deepEqual([r.error, r.remainingLineNetMinor ?? r.remainingCreditableMinor], ['over_credit', 105_938]);
});

test('a reversed payment takes its Skonto back: the full credit note is the whole invoice again', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  const paid = must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  w.do('reverse_payment', { paymentId: paid.payment?.id ?? paid.paymentId, intent: 'reverse_payment' });
  credit(w, id);
  assert.deepEqual([owes(w), ofAccount(w, '2200'), w.payable(Q2)], [0, 0, 0]);
});

test('a Skonto from before its lines were kept: a whole credit asks for the amount, and that amount closes the invoice', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  w.store.db.exec('DROP TRIGGER payment_skonto_part_no_delete');
  w.store.db.prepare('DELETE FROM payment_skonto_part').run();
  const r = draft(w, id);
  assert.deepEqual([r.error, r.reason, r.skontoNetMinor, r.remainingNetMinor], ['invoice_not_creditable', 'skonto_without_lines', 2_162, 197_838]);
  assert.equal(draft(w, id, { mode: 'partial', amountMinor: 197_839 }).error, 'invalid_input');
  credit(w, id, { mode: 'partial', amountMinor: 197_838 });
  assert.deepEqual([owes(w), ofAccount(w, '2200'), w.payable(Q2)], [-108_100, 0, 0]);
});

test('EUR: the full credit note closes 3400, 3200, 3800 and 2200 to the Rappen in francs too', () => {
  for (const [rate, then, skonto] of [['0.9501', '0.9377', 2_001], ['1.0713', '1.0713', 37], ['0.9367', '1.0299', 3_333]]) {
    const w = book().sales();
    for (const [asOf, r] of [['2026-05-17', rate], ['2026-05-25', then], ['2026-06-20', then]]) w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
    const id = w.invoice([['3400', 99_999], ['3200', 77_777]], '2026-05-17', { currency: 'EUR' });
    must(w.try('record_payment', { direction: 'incoming', date: '2026-05-25', currency: 'EUR', amountMinor: 50_000, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor: 50_000, skontoMinor: skonto }] }));
    credit(w, id);
    assert.ok(owes(w) < 0);
    assert.equal(ofAccount(w, '2200', 'base_'), 0, `2200 at ${rate} and ${then}`);
    assert.equal(['3400', '3200', '3800'].reduce((n, a) => n + ofAccount(w, a, 'base_'), 0), 0, `revenue at ${rate} and ${then}`);
    assert.deepEqual([w.ziffern(Q2)['200'], w.payable(Q2)], [undefined, 0]);
  }
});

test('payments.credit_after_skonto = refuse: no credit note while the Skonto stands, neither made nor issued', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  const early = must(draft(w, id)).document.id;
  w.do('settings_set', { key: 'payments.credit_after_skonto', value: 'refuse' });
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  for (const r of [draft(w, id), w.try('issue_credit_note', { creditNoteId: early })]) assert.deepEqual([r.error, r.reason, r.setting], ['invoice_not_creditable', 'skonto_taken', 'payments.credit_after_skonto']);
});

test('60 random invoices, Skonto, credits of whole lines in any order: all credited, so the VAT is 0 and the customer gets what was paid', () => {
  let seed = 4711;
  const next = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647);
  const pick = (n) => Math.floor(next() * n);
  for (let run = 0; run < 60; run += 1) {
    const w = run % 2 ? velowerk() : book().sales();
    const lines = Array.from({ length: 1 + pick(4) }, () => [pick(2) ? '3400' : '3200', 500 + pick(90_000), 'UST81', { quantityMilli: 1000 * (1 + pick(3)) }]);
    const id = w.invoice(lines);
    const net = w.do('get_document', { documentId: id }).document.subtotalMinor;
    let paid = 0;
    for (let i = 0; i <= pick(2); i += 1) {
      const cash = 100 + pick(Math.floor(net / 8));
      must(w.payIn(id, cash, { skontoMinor: 1 + pick(Math.floor(net / 30)) }));
      paid += cash;
    }
    const positions = lines.map((_, i) => i + 1);
    if (pick(2)) credit(w, id);
    else while (positions.length > 0) credit(w, id, { mode: 'partial', lines: positions.splice(0, 1 + pick(positions.length)).map((position) => ({ position })) });
    const told = `run ${run}: ${JSON.stringify(lines)} paid ${paid}`;
    assert.deepEqual([owes(w), ofAccount(w, '2200')], [-paid, 0], told);
    assert.equal(w.payable(Q2), 0, told);
    if (run % 2) assert.deepEqual(w.acts(Q2).filter(([, minor]) => minor !== 0), [], told);
    else assert.equal(w.ziffern(Q2)['200'], undefined, told);
  }
});
