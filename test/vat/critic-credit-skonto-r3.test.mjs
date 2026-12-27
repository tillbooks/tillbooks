// @ts-nocheck
/**
 * Critic round 3 of N37 (US-A13.10), by a non-author: does an invoice credited whole after a Skonto still «stand» for the disposal of
 * its asset (`proceedsLink.ts`), in every form a Skonto takes. Report: docs/critics/credit-skonto-r3.md. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';
import { issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { world as assetWorld, PROCEEDS_BOOKING } from '../assets/proceeds-support.mjs';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/payment.js';
import { createCreditNote, issueCreditNote, transitionDocument } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { standingProceedsDocument } from '../../dist/core/assets/proceedsLink.js';
import { assetLedgerGet } from '../../dist/core/assets/index.js';

const WORLDS = [['effektiv', () => book().sales()], ['Saldo', () => velowerk()]];
const sum = (w, n, of = '') => w.store.db.prepare(`SELECT COALESCE(SUM(l.${of}debit_minor - l.${of}credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?`).pluck().get(w.workspaceId, w.acc(n));
/** Whether the invoice itself still stands, payments left aside: what `not_standing` and `proceeds_settled` ask. */
const stands = (w, id) => standingProceedsDocument({ ...w.deps('studio'), workspaceId: w.workspaceId }, 'invoice', id)?.invoiceStands ?? false;
const draft = (w, id, more = { mode: 'full' }) => w.try('create_credit_note', { fromInvoiceId: id, reason: 'Retour', ...more });
const credit = (w, id, more) => {
  const note = must(draft(w, id, more)).document.id;
  must(w.try('issue_credit_note', { creditNoteId: note }), 'issue');
  return note;
};
const left = (w, id) => draft(w, id, { mode: 'partial', amountMinor: 99_999_999 }).remainingNetMinor;
const rest = (w, id) => credit(w, id, { mode: 'partial', amountMinor: left(w, id) });
const reverse = (w, paid) => w.do('reverse_payment', { paymentId: paid.payment?.id ?? paid.paymentId, intent: 'reverse_payment' });
const eur = (w, rate, then) => {
  for (const [asOf, r] of [['2026-05-17', rate], ['2026-05-25', then], ['2026-06-20', then]]) w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
};
/** What each invoice line has back: money and the kept Skonto together. */
const back = (w, id) =>
  w.store.db
    .prepare(
      `SELECT il.line_total_minor - (SELECT COALESCE(SUM(cl.line_total_minor + COALESCE(cl.skonto_minor, 0)), 0) FROM document_line cl JOIN document c ON c.id = cl.document_id
          WHERE c.credited_document_id = il.document_id AND c.status NOT IN ('draft', 'cancelled') AND cl.credited_line_position = il.position)
         FROM document_line il WHERE il.document_id = ? ORDER BY il.position`,
    )
    .pluck()
    .all(id);

/** A small repeatable generator, so a red case can be found again. */
const dice = (seed) => () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;

for (const [method, world] of WORLDS) {
  for (const currency of ['CHF', 'EUR']) {
    test(`CONFIRMED ${method} ${currency}: 25 invoices, one to three Skonto payments, two rate eras, credited in steps: it stands before the last credit and not after it, and every line is back whole`, () => {
      const roll = dice(currency === 'CHF' ? 7 : 11);
      const int = (from, to) => from + Math.floor(roll() * (to - from + 1));
      const w = world();
      if (currency === 'EUR') eur(w, '0.9501', '0.9377');
      for (let n = 0; n < 25; n += 1) {
        const eras = method === 'effektiv' && n % 3 === 0; // under Saldo a Skonto over an older era is refused at the payment
        const lines = Array.from({ length: int(1, 3) }, (_, i) => [i % 2 ? '3200' : '3400', int(9_999, 99_999), 'UST81', eras && i === 0 ? { supplyDate: '2023-12-20' } : {}]);
        const id = w.invoice(lines, '2026-05-17', currency === 'EUR' ? { currency } : {});
        const early = roll() < 0.3;
        if (early) credit(w, id, { mode: 'partial', amountMinor: int(1, 2_000) });
        assert.equal(stands(w, id), true, `${n}: before`);
        for (let p = int(1, 3); p > 0; p -= 1) {
          const amountMinor = int(500, 2_500);
          must(w.try('record_payment', { direction: 'incoming', date: '2026-05-25', currency, amountMinor, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: id, amountMinor, skontoMinor: int(1, 333) }] }), 'pay');
        }
        assert.equal(stands(w, id), true, `${n}: Skonto alone`);
        if (!early && roll() < 0.4) credit(w, id);
        else {
          if (roll() < 0.6) credit(w, id, { mode: 'partial', amountMinor: int(1, 3_000) });
          if (left(w, id) > 100) credit(w, id, { mode: 'partial', amountMinor: left(w, id) - 100 });
          assert.equal(stands(w, id), true, `${n}: 1.00 left`);
          rest(w, id);
        }
        assert.equal(stands(w, id), false, `${n}: credited whole ${JSON.stringify(lines)}`);
        assert.deepEqual(back(w, id), lines.map(() => 0), `${n}: lines`);
      }
      assert.equal(sum(w, '2200', currency === 'EUR' ? 'base_' : ''), 0);
      if (currency === 'CHF') assert.equal(w.payable(Q2), 0);
    });
  }

  test(`CONFIRMED ${method}: the Skonto payment reversed after the credit: it stands again, the rest is credited, and it is gone`, () => {
    const w = world();
    const id = w.invoice([['3400', 100_000], ['3200', 77_777]]);
    const [a, b] = [must(w.payIn(id, 40_000, { skontoMinor: 1_001 })), must(w.payIn(id, 30_000, { skontoMinor: 777 }))];
    const note = credit(w, id);
    assert.equal(stands(w, id), false);
    reverse(w, a);
    assert.equal(stands(w, id), true);
    rest(w, id);
    assert.equal(stands(w, id), false);
    reverse(w, b);
    assert.equal(stands(w, id), true);
    rest(w, id);
    assert.equal(stands(w, id), false);
    assert.deepEqual([sum(w, '1100'), sum(w, '2200')], [0, 0]);
    w.do('transition_document', { documentId: note, to: 'cancelled' });
    assert.equal(stands(w, id), true);
  });

  test(`CONFIRMED ${method}: a Skonto from before the stored parts, credited by the amount named`, () => {
    const w = world();
    const id = w.invoice([['3400', 33_333], ['3400', 77_777]]);
    must(w.payIn(id, 50_000, { skontoMinor: 1_777 }));
    w.store.db.exec('DROP TRIGGER payment_skonto_part_no_delete');
    w.store.db.prepare('DELETE FROM payment_skonto_part').run();
    credit(w, id, { mode: 'partial', amountMinor: left(w, id) - 100 });
    assert.equal(stands(w, id), true);
    rest(w, id);
    assert.equal(stands(w, id), false);
  });

  test(`CONFIRMED ${method}: beside a write-off the invoice goes on standing, as it did without a Skonto`, () => {
    for (const skonto of [{ skontoMinor: 2_000 }, {}]) {
      const w = world();
      const id = w.invoice([['3400', 100_000], ['3200', 50_000]]);
      must(w.payIn(id, 50_000, skonto));
      must(w.payIn(id, 10_000, { writeOffMinor: 5_000 }));
      rest(w, id);
      assert.equal(stands(w, id), true);
      assert.equal(sum(w, '2200'), 0);
    }
  });
}

test('CONFIRMED: a credit note cancelled, or its entry mirrored in the journal, no longer counts beside the Skonto', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 100_000]]);
  must(w.payIn(id, 50_000, { skontoMinor: 2_000 }));
  const note = credit(w, id);
  const entryId = w.store.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').pluck().get(note);
  assert.equal(w.try('reverse_entry', { entryId, date: '2026-06-20' }).ok, false, 'the journal does not take a credit note back by itself');
  // A book from before that guard can hold such a mirror: forged here, the smallest row the chain walk reads.
  w.store.db.exec('SAVEPOINT s');
  w.store.db.exec('PRAGMA defer_foreign_keys = ON');
  const columns = w.store.db.prepare("SELECT name FROM pragma_table_info('journal_entry')").pluck().all();
  const mine = { id: "'mirror'", reverses_entry_id: `'${entryId}'`, entry_number: '999999', entry_no: '999999', number: '999999', seq: '999999', idempotency_key: "'mirror'" };
  w.store.db.prepare(`INSERT INTO journal_entry (${columns.join(', ')}) SELECT ${columns.map((c) => mine[c] ?? c).join(', ')} FROM journal_entry WHERE id = ?`).run(entryId);
  assert.equal(stands(w, id), true);
  w.store.db.exec('ROLLBACK TO s');
  assert.equal(stands(w, id), false);
  w.do('transition_document', { documentId: note, to: 'cancelled' });
  assert.equal(stands(w, id), true);
});

test('CONFIRMED: pieces of a line that round, with a Skonto, never hold more or less than the Skonto', () => {
  for (const [net, pieces, skontoMinor] of [[10_001, [333, 333, 334], 100], [9_999, [250, 250, 250, 250], 50], [7_777, [500, 500], 333]]) {
    const w = book().sales();
    const id = w.invoice([['3400', net]]);
    must(w.payIn(id, 1_000, { skontoMinor }));
    let refused = false;
    for (const quantityMilli of pieces) {
      const made = must(draft(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli }] })).document.id;
      const r = w.try('issue_credit_note', { creditNoteId: made });
      if (!r.ok) refused = r.error;
    }
    if (left(w, id) > 0) rest(w, id);
    assert.equal(stands(w, id), false, `${net} ${pieces} ${skontoMinor} ${refused}`);
    const kept = w.store.db.prepare('SELECT COALESCE(SUM(l.skonto_minor), 0) FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.credited_document_id = ? AND d.status = ?').pluck().get(id, 'issued');
    assert.equal(kept, skontoMinor, `${net} ${pieces} ${skontoMinor} ${refused}`);
    assert.deepEqual([sum(w, '1100'), sum(w, '2200')], [-1_000, 0]);
  }
});

test('LOW, pinned as it is: a Skonto no larger than what the pieces round off is not kept: the money closes, a Rappen of the line is never back', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 10_001]]);
  must(w.payIn(id, 1_000, { skontoMinor: 1 }));
  for (const quantityMilli of [333, 333, 334]) credit(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli }] });
  assert.deepEqual([left(w, id), back(w, id), stands(w, id), sum(w, '1100'), sum(w, '2200')], [0, [1], false, -1_000, 0]);
});

test('OBSERVED, as the story says: two items, one kept and paid with 2 % Skonto, the other credited whole after it: 10.81 stay open and can be credited', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 100_000], ['3400', 100_000]]);
  must(w.payIn(id, 105_938, { skontoMinor: 2_000 }));
  credit(w, id, { mode: 'partial', lines: [{ position: 2 }] });
  assert.equal(sum(w, '1100'), 1_081);
  assert.equal(stands(w, id), true);
  credit(w, id, { mode: 'partial', amountMinor: 1_000 });
  assert.equal(sum(w, '1100'), 0);
});

// --- the disposal itself ---------------------------------------------------------------------------------------

function sale(booking) {
  const w = assetWorld();
  if (booking) must(settingsSet(w.ctx, { key: PROCEEDS_BOOKING, value: booking, reason: 'Muster', idempotencyKey: 'bk' }));
  let n = 0;
  const key = () => `r3-${(n += 1)}`;
  const invoiceId = issueInvoice(w.ctx, { contactId: w.customerId, key: 'verkauf' }).id;
  const pay = (direction, documentId, amountMinor, more = {}) =>
    must(recordPayment(w.ctx, { direction, date: '2026-07-16', amountMinor, currency: 'CHF', bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customerId, allocations: [{ documentId, amountMinor, ...more }], intent: PAYMENT_INTENTS.record, idempotencyKey: key() })).paymentId;
  const note = (more = { mode: 'full' }) => {
    const id = must(createCreditNote(w.ctx, { fromInvoiceId: invoiceId, ...more, idempotencyKey: key() })).document.id;
    must(issueCreditNote(w.ctx, { creditNoteId: id, idempotencyKey: key() }));
    return id;
  };
  const own = booking === 'clear_via_document' ? { proceedsRappen: undefined, proceedsAccountId: undefined } : {};
  const dispose = (more = {}) => w.dispose(w.asset, { proceedsInvoiceId: invoiceId, ...own, ...more }, GROSS_MINOR, key());
  w.asset = w.activeAsset();
  const shown = () => must(assetLedgerGet(w.ctx, { assetId: w.asset })).events.filter((e) => e.sourceDocumentType === 'invoice').map((e) => e.proceedsDocumentStands);
  const take = (id) => w.reverse(w.asset, id, {}, key());
  const revenue = () => w.store.db.prepare("SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND a.number = '3200'").pluck().get(w.workspaceId);
  return { w, key, invoiceId, pay, note, dispose, shown, take, revenue };
}

for (const booking of ['clear_via_document', 'book_proceeds']) {
  test(`CONFIRMED ${booking}: disposal, Skonto in two payments, half credited: held; the rest credited and refunded: taken back, and no new disposal names the invoice`, () => {
    const s = sale(booking);
    const disposal = must(s.dispose()).transaction.id;
    s.pay('incoming', s.invoiceId, 50_000, { skontoMinor: 1_000 });
    s.pay('incoming', s.invoiceId, 55_938, { skontoMinor: 1_000 });
    const half = s.note({ mode: 'partial', amountMinor: 50_000 });
    s.pay('outgoing', half, 54_050);
    assert.deepEqual([s.take(disposal).error, s.shown()], ['proceeds_settled', [true]]);
    const other = s.note({ mode: 'partial', amountMinor: 48_000 });
    assert.deepEqual([s.take(disposal).error, s.shown()], ['proceeds_settled', [true]], 'credited whole, 518.88 not paid back yet');
    s.pay('outgoing', other, 51_888);
    assert.deepEqual(s.shown(), [false]);
    must(s.take(disposal));
    assert.equal(s.revenue(), 2_000, 'what the Skonto on 3800 stands against');
    assert.equal(s.dispose({ disposalDate: '2026-07-19' }).reason, 'not_standing');
    assert.equal(s.revenue(), 2_000);
  });

  test(`CONFIRMED ${booking}: a partial credit after the Skonto still lets a disposal name the invoice`, () => {
    const s = sale(booking);
    s.pay('incoming', s.invoiceId, 105_938, { skontoMinor: 2_000 });
    s.note({ mode: 'partial', amountMinor: 97_999 });
    must(s.dispose());
  });

  test(`CONFIRMED ${booking}: the Skonto payment reversed after the whole credit: the 20.00 left are a sale again until they are credited`, () => {
    const s = sale(booking);
    const disposal = must(s.dispose()).transaction.id;
    const paid = s.pay('incoming', s.invoiceId, 105_938, { skontoMinor: 2_000 });
    s.note();
    must(reversePayment(s.w.ctx, { paymentId: paid, intent: PAYMENT_INTENTS.reverse, idempotencyKey: s.key() }));
    assert.deepEqual([s.take(disposal).error, s.shown()], ['proceeds_settled', [true]]);
    s.note({ mode: 'partial', amountMinor: 2_000 });
    assert.deepEqual(s.shown(), [false]);
    must(s.take(disposal));
  });
}
