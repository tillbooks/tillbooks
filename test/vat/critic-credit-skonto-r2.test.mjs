// @ts-nocheck
/**
 * Critic round 2 of N37 (US-A13.10), by a non-author: whoever asks whether an invoice line was given back reads the Skonto.
 * A test named PINNED (repaired since) was red until its repair. Report: docs/critics/credit-skonto-r2.md. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';
import { w0World, approvedEntry, mandat } from '../retainers/w0-support.mjs';
import { accountId } from '../sales/line-fill-support.mjs';
import { book as orderBook, stockItem, confirmedOrder, deliver, invoiceLines, lineRows } from '../sales/so-w0-support.mjs';
import { issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { world as assetWorld, PROCEEDS_BOOKING } from '../assets/proceeds-support.mjs';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/payment.js';
import { createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { ceilingBilled } from '../../dist/core/projects/index.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { getAction } from '../../dist/api/registry.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { fixedClock } from '../../dist/core/clock.js';

const TWO = [['3400', 100_000], ['3200', 100_000]];
const sum = (w, n) => w.store.db.prepare('SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?').pluck().get(w.workspaceId, w.acc(n));
const stands = (w) => [sum(w, '1100'), sum(w, '2200'), w.payable(Q2)];
const draft = (w, id, more = { mode: 'full' }) => w.try('create_credit_note', { fromInvoiceId: id, reason: 'Retour', ...more });
const issue = (w, id) => w.try('issue_credit_note', { creditNoteId: id });
const credit = (w, id, more) => {
  const made = must(draft(w, id, more));
  must(issue(w, made.document.id));
  return made.document.id;
};
const kept = (w, id) => w.store.db.prepare('SELECT skonto_minor FROM document_line WHERE document_id = ? ORDER BY position').pluck().all(id);
const nets = (w, id) => w.store.db.prepare('SELECT line_total_minor FROM document_line WHERE document_id = ? ORDER BY position').pluck().all(id);
const itemNets = (w) => Object.values(must(w.try('item_sales_summary', {})).items).map((i) => i.byCurrency[0].netMinor);

// --- a disposal and its proceeds invoice (`src/core/assets/proceedsLink.ts`, creditedGross < total_minor) -------------------

/** An invoice of 1'000.00 net for a fixed asset, paid (with 20.00 net Skonto or none), credited whole, the payment refunded. */
function unwoundSale(skontoMinor, { disposeFirst, booking } = {}) {
  const w = assetWorld();
  if (booking !== undefined) must(settingsSet(w.ctx, { key: PROCEEDS_BOOKING, value: booking, reason: 'Muster', idempotencyKey: 'bk' }));
  const invoiceId = issueInvoice(w.ctx, { contactId: w.customerId, key: 'verkauf' }).id;
  const paid = GROSS_MINOR - (skontoMinor ? 2_162 : 0);
  const pay = (direction, documentId, date, more = {}) =>
    must(recordPayment(w.ctx, { direction, date, amountMinor: paid, currency: 'CHF', bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customerId, allocations: [{ documentId, amountMinor: paid, ...more }], intent: PAYMENT_INTENTS.record, idempotencyKey: direction }));
  pay('incoming', invoiceId, '2026-07-16', skontoMinor ? { skontoMinor } : {});
  const assetId = w.activeAsset();
  const disposal = disposeFirst ? must(w.dispose(assetId, { proceedsInvoiceId: invoiceId })) : null;
  const note = must(createCreditNote(w.ctx, { fromInvoiceId: invoiceId, mode: 'full', idempotencyKey: 'cn' })).document;
  must(issueCreditNote(w.ctx, { creditNoteId: note.id, idempotencyKey: 'cni' }));
  pay('outgoing', note.id, '2026-07-17');
  return { w, invoiceId, assetId, disposal };
}

test('CONFIRMED: without a Skonto the disposal of a sale credited whole and refunded can be reversed', () => {
  const { w, assetId, disposal } = unwoundSale(0, { disposeFirst: true });
  assert.equal(w.reverse(assetId, disposal.transaction.id).ok, true);
});

test('PINNED (repaired since) 1: after a Skonto the disposal of a sale credited whole and refunded is refused (proceeds_settled, «credit it in full first»)', () => {
  const { w, assetId, disposal } = unwoundSale(2_000, { disposeFirst: true });
  const r = w.reverse(assetId, disposal.transaction.id);
  assert.deepEqual([r.ok, r.error, r.invoiceStands], [true, undefined, undefined]);
});

for (const booking of ['book_proceeds', 'clear_via_document']) {
  const attempt = (skonto) => {
    const { w, invoiceId, assetId } = unwoundSale(skonto, { booking });
    const own = booking === 'book_proceeds' ? {} : { proceedsRappen: undefined, proceedsAccountId: undefined };
    const r = w.dispose(assetId, { proceedsInvoiceId: invoiceId, ...own });
    const revenue = w.store.db.prepare("SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND a.number = '3200'").pluck().get(w.workspaceId);
    return [r.reason ?? r.error ?? 'booked', revenue];
  };
  test(`CONFIRMED ${booking}: a disposal that names an invoice credited whole is refused`, () => assert.deepEqual(attempt(0), ['not_standing', 0]));
  test(`PINNED (repaired since) 2 ${booking}: after a Skonto a disposal that names an invoice credited whole is booked`, () => assert.equal(attempt(2_000)[0], 'not_standing'));
}

// --- hours, ceiling, project revenue --------------------------------------------------------------------------

function hours({ skontoMinor = 960, mode = {}, setting = 'ask' } = {}) {
  const w = w0World({ tag: `r2-${JSON.stringify(mode)}-${setting}-${skontoMinor}` });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  let n = 0;
  const call = (verb, input) => must(w.call(verb, { ...input, idempotencyKey: `${verb}-${(n += 1)}` }), verb);
  call('settings_set', { key: 'billing.credit_note_time', value: setting });
  const entryId = approvedEntry(w, 180);
  const { invoiceId } = call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [entryId] });
  call('issue_invoice', { invoiceId });
  const paid = call('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 20_000, bankAccountId: accountId(w.ctx, '1020'), counterpartyKind: 'customer', counterpartyId: w.contactId, intent: 'post_payment', allocations: [{ documentId: invoiceId, amountMinor: 20_000, ...(skontoMinor ? { skontoMinor } : {}) }] });
  const notes = (Array.isArray(mode) ? mode : [mode]).map((m) => {
    const id = call('create_credit_note', { fromInvoiceId: invoiceId, ...m }).document.id;
    call('issue_credit_note', { creditNoteId: id });
    return id;
  });
  return {
    w, call, notes, invoiceId, paymentId: paid.paymentId ?? paid.payment?.id,
    status: () => w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').pluck().get(entryId),
    billed: () => ceilingBilled(w.ctx, { id: w.projectId, currency: 'CHF' }).billedMinor,
    revenue: () => call('costing_project_pl', { projectId: w.projectId }),
  };
}

test('CONFIRMED: hours come free by a credit of the last Rappen by amount too, the ceiling and the project revenue go to 0', () => {
  for (const mode of [{}, { mode: 'partial', amountMinor: 47_040 }]) {
    const b = hours({ mode });
    assert.equal(b.billed(), 0);
    assert.match(JSON.stringify(b.revenue()), /"revenueMinor":0\b|"revenueRappen":0\b|"revenue":0\b/);
    assert.equal(b.call('billing_release_credited_time', { creditNoteId: b.notes[0] }).releasedCount, 1);
    assert.equal(b.status(), 'approved');
  }
});

test('CONFIRMED: one Rappen less by amount keeps the hours billed', () => {
  const b = hours({ mode: { mode: 'partial', amountMinor: 47_039 } });
  assert.equal(b.call('billing_release_credited_time', { creditNoteId: b.notes[0] }).releasedCount, 0);
  assert.equal(b.billed(), 961);
});

test('CONFIRMED: one hour, then the last two: the ceiling counts nothing as billed', () => {
  const part = (quantityMilli) => ({ mode: 'partial', lines: [{ position: 1, quantityMilli }] });
  const b = hours({ mode: [part(1_000), part(2_000)] });
  assert.equal(b.billed(), 0);
  assert.deepEqual(b.notes.map((id) => kept(b.w, id)), [[null], [960]]);
});

test('LOW, pinned as it is: the payment reversed after the credit note, the rest credited: the ceiling stays at 0', () => {
  const b = hours();
  b.call('reverse_payment', { paymentId: b.paymentId, intent: 'reverse_payment' });
  const rest = b.call('create_credit_note', { fromInvoiceId: b.invoiceId, mode: 'partial', amountMinor: 960 });
  b.call('issue_credit_note', { creditNoteId: rest.document.id });
  assert.equal(b.billed(), 0);
});

test('CONFIRMED: a Mandat invoice credited whole after a Skonto may be copied, and not before', () => {
  const w = w0World({ tag: 'r2-m' });
  let n = 0;
  const call = (verb, input) => w.call(verb, { ...input, idempotencyKey: `m-${(n += 1)}` });
  const retainerId = mandat(w);
  const g = must(call('retainer_generate_invoice', { retainerId, periodKey: '2026-06' }));
  must(call('issue_invoice', { invoiceId: g.invoiceId }));
  must(call('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 100_000, bankAccountId: accountId(w.ctx, '1020'), counterpartyKind: 'customer', counterpartyId: w.contactId, intent: 'post_payment', allocations: [{ documentId: g.invoiceId, amountMinor: 100_000, skontoMinor: 5_000 }] }));
  assert.equal(call('duplicate_document', { documentId: g.invoiceId }).uncreditedMinor, 250_000);
  const note = must(call('create_credit_note', { fromInvoiceId: g.invoiceId })).document;
  assert.equal(note.subtotalMinor, 245_000);
  must(call('issue_credit_note', { creditNoteId: note.id }));
  must(call('duplicate_document', { documentId: g.invoiceId }));
});

// --- order charges --------------------------------------------------------------------------------------------

test('CONFIRMED: a charge billed, credited after a Skonto and billed again, twice over and with a cancelled credit note, keeps 200.00', () => {
  const w = orderBook({ at: '2026-07-16T10:00:00.000Z' });
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5_000, taxCode: 'UST81' }, { description: 'Versand', quantityMilli: 1_000, unitPriceMinor: 20_000, ancillary: true }]);
  deliver(w, orderId, s.locationId, [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 10_000 }]);
  const bankAccountId = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(w.workspaceId);
  for (const skontoMinor of [1_400, 3_333, 1]) {
    const id = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('b') }).invoiceId;
    assert.deepEqual(invoiceLines(w, id).map((l) => l.line_total_minor), [50_000, 20_000]);
    w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('i') });
    w.must('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 20_000, bankAccountId, intent: 'post_payment', contactId: w.contactId, allocations: [{ documentId: id, amountMinor: 20_000, skontoMinor }], idempotencyKey: w.key('p') });
    const once = () => {
      const note = w.must('create_credit_note', { fromInvoiceId: id, orderEffect: 'bill_again', idempotencyKey: w.key('c') }).document.id;
      w.must('issue_credit_note', { creditNoteId: note, idempotencyKey: w.key('ci') });
      return note;
    };
    w.must('transition_document', { documentId: once(), to: 'cancelled', idempotencyKey: w.key('x') });
    assert.equal(w.run('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('b') }).ok, false, 'billed again while the credit is cancelled');
    once();
  }
});

// --- the column ----------------------------------------------------------------------------------------------

for (const [method, world] of [['effektiv', () => book().sales()], ['Saldo', () => velowerk()]]) {
  test(`CONFIRMED ${method}: in pieces, by amount and mixed, what was credited and kept back is exactly the invoice line, and the books close`, () => {
    const lines = [['3400', 0, 'UST81', { quantityMilli: 3_000, unitPriceMinor: 33_333, discount: { percentBp: 1_000 } }], ['3200', 45_679]];
    for (const steps of [
      [{ mode: 'partial', lines: [{ position: 1, quantityMilli: 1_000 }] }, { mode: 'partial', lines: [{ position: 1, quantityMilli: 2_000 }, { position: 2 }] }],
      [{ mode: 'partial', amountMinor: 12_345 }, { mode: 'partial', amountMinor: 1 }, 'rest'],
      [{ mode: 'partial', lines: [{ position: 2 }] }, 'rest'],
    ]) {
      const w = world();
      const id = w.invoice(lines);
      must(w.payIn(id, 20_000, { skontoMinor: 1_801 }));
      const notes = steps.map((s) => credit(w, id, s === 'rest' ? { mode: 'partial', amountMinor: draft(w, id, { mode: 'partial', amountMinor: 99_999_999 }).remainingNetMinor } : s));
      const back = w.store.db.prepare(`SELECT credited_line_position p, SUM(line_total_minor + COALESCE(skonto_minor, 0)) n, SUM(COALESCE(skonto_minor, 0)) s FROM document_line WHERE document_id IN (${notes.map(() => '?').join(', ')}) GROUP BY p ORDER BY p`).all(...notes);
      assert.deepEqual(back.map((r) => r.n), nets(w, id));
      assert.equal(back.reduce((n, r) => n + r.s, 0), 1_801);
      assert.deepEqual(stands(w), [-20_000, 0, 0]);
      assert.deepEqual(itemNets(w), itemNets(w).map(() => 0));
    }
  });

  test(`CONFIRMED ${method}: without a Skonto nothing is kept`, () => {
    const w = world();
    const id = w.invoice(TWO);
    must(w.payIn(id, 50_000));
    assert.deepEqual(kept(w, credit(w, id)), [null, null]);
    assert.deepEqual(stands(w), [-50_000, 0, 0]);
  });
}

test('LOW, pinned as it is: a payment reversed after the credit was drafted or issued leaves the kept figure; money and VAT stay right, item turnover ends 20.00 below 0', () => {
  for (const when of ['drafted', 'issued']) {
    const w = book().sales();
    const id = w.invoice(TWO);
    const paid = must(w.payIn(id, 108_100, { skontoMinor: 2_000 }));
    const note = must(draft(w, id)).document.id;
    const back = () => w.do('reverse_payment', { paymentId: paid.payment?.id ?? paid.paymentId, intent: 'reverse_payment' });
    if (when === 'drafted') back();
    must(issue(w, note));
    if (when === 'issued') back();
    assert.deepEqual(kept(w, note), [1_000, 1_000]);
    assert.deepEqual(stands(w), [2_162, -162, 162]);
    credit(w, id, { mode: 'partial', amountMinor: 2_000 });
    assert.deepEqual(stands(w), [0, 0, 0]);
    assert.deepEqual(itemNets(w), [-1_000, -1_000]);
  }
});

test('PINNED (repaired since): three thirds of one piece whose rounded prices come to a Rappen less: the kept figure is the whole Skonto, the money closes', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 10_001]]);
  must(w.payIn(id, 1_000, { skontoMinor: 100 }));
  const notes = [333, 333, 334].map((quantityMilli) => credit(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli }] }));
  assert.deepEqual(notes.map((n) => [nets(w, n)[0], kept(w, n)[0]]), [[3_330, null], [3_330, null], [3_241, 100]]);
  assert.deepEqual(stands(w), [-1_000, 0, 0]);
});

test('CONFIRMED: the open amount, the document and the return show the money, never the Skonto; the copy of a credit note keeps nothing', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_000 }));
  const note = credit(w, id);
  const doc = must(w.try('get_document', { documentId: note })).document;
  assert.deepEqual([doc.subtotalMinor, doc.totalMinor], [198_000, 214_038]);
  assert.deepEqual([stands(w), w.ziffern(Q2)], [[-108_100, 0, 0], {}]);
  const copy = w.try('duplicate_document', { documentId: note });
  if (copy.ok) assert.deepEqual(kept(w, copy.document?.id ?? copy.documentId), [null, null]);
});

test('CONFIRMED: a note on a draft credit keeps its figure', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_000 }));
  const note = must(draft(w, id)).document.id;
  must(w.try('update_document', { documentId: note, patch: { notes: 'Retour vom 20. Juni' } }));
  assert.deepEqual(kept(w, note), [1_000, 1_000]);
});

test('CONFIRMED: a waiting proposal digests a line without the figure as before the column, and one with it apart', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_000 }));
  const note = must(draft(w, id)).document.id;
  const digest = () => pinFor({ ...w.deps('agent'), workspaceId: w.workspaceId }, 'issue_credit_note', { workspaceId: w.workspaceId, creditNoteId: note }).digest;
  const withIt = digest();
  w.store.db.prepare('UPDATE document_line SET skonto_minor = NULL WHERE document_id = ?').run(note);
  assert.notEqual(digest(), withIt);
});

test('CONFIRMED: a book from before the column opens, reads and credits; its backup restores with the figure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n37-r2-'));
  try {
    const location = join(dir, 'book.sqlite');
    const clock = fixedClock('2026-01-05T08:00:00.000Z');
    const old = new SqliteStore({ location, clock });
    const w = book({ store: old }).sales();
    const id = w.invoice(TWO);
    must(w.payIn(id, 108_100, { skontoMinor: 2_000 }));
    old.db.exec('ALTER TABLE document_line DROP COLUMN skonto_minor');
    old.close();
    const store = new SqliteStore({ location, clock });
    const act = (verb, input) => must(getAction(verb).run({ store, clock: fixedClock('2026-06-21T09:00:00.000Z'), ids: w.ids, actor: 'studio' }, { workspaceId: w.workspaceId, idempotencyKey: `alt-${verb}`, ...input }), verb);
    assert.equal(store.db.prepare("SELECT COUNT(*) FROM pragma_table_info('document_line') WHERE name = 'skonto_minor'").pluck().get(), 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) FROM document_line WHERE skonto_minor IS NOT NULL').pluck().get(), 0);
    const note = act('create_credit_note', { fromInvoiceId: id }).document;
    act('issue_credit_note', { creditNoteId: note.id });
    assert.equal(note.subtotalMinor, 198_000);
    const deps = { store, clock: fixedClock('2026-06-21T09:00:00.000Z'), ids: w.ids, actor: 'studio', backupDir: join(dir, 'b'), copyAuthority: RESTORE_OR_IMPORT };
    const backup = must(createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' }));
    const restored = must(restoreBackup(deps, { source: backup.artifactRef, newWorkspaceName: 'Kopie', confirmed: true }));
    assert.deepEqual(store.db.prepare('SELECT skonto_minor FROM document_line WHERE workspace_id = ? AND skonto_minor IS NOT NULL').pluck().all(restored.workspaceId), [1_000, 1_000]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
