// @ts-nocheck
/**
 * DOES THIS BOOKING HAVE ITS RECEIPT: one answer (`src/core/files/entryReceipts.ts`) for the Journal, the MWST period
 * check, the review and the Bank list. The defect of 23.12.2026: a posted vendor bill with its PDF attached read
 * «attached» on `list_journal` and `needsReceipt: true` on `vat_period_checks`.
 *
 * A book invented here; no real data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, importLines, must, secondWorkspace } from '../banking/bank-inbox-support.mjs';
import { addVendor, billInput } from '../purchase/support.mjs';
import { issueInvoice } from '../payments/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { correctVendorBillVat, recordExpense, voidVendorBill } from '../../dist/core/purchase/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { bankInboxAttention, receiptCoverage } from '../../dist/core/banking/bankInbox.js';
import { receiptRateFigure } from '../../dist/core/dashboards/kpis.js';
import { postEntry, reverseEntry, listJournal, getEntry } from '../../dist/core/ledger/index.js';
import { makeContext } from '../../dist/core/context.js';
import { uploadFile, linkFile } from '../../dist/core/files/index.js';
import { reviewChecks } from '../../dist/core/review/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { vatPeriodChecks, entriesNeedingReceipt, receiptStatesOf } from '../../dist/core/vat/index.js';

let n = 0;
const key = (s) => `rr-${s}-${(n += 1)}`;
const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };
const JULY = { from: '2026-07-01', to: '2026-07-31' };

const upload = (t, ctx = t.ctx, content = key('content')) => {
  const up = must(uploadFile(ctx, { title: 'Beleg', filename: `${key('f')}.txt`, contentBase64: Buffer.from(content).toString('base64'), mime: 'text/plain', idempotencyKey: key('u') }), 'upload');
  return up.fileId ?? up.file.id;
};
const attach = (t, entityKind, entityId, ctx = t.ctx) => {
  const fileId = upload(t, ctx);
  must(linkFile(ctx, { fileId, entityKind, entityId, idempotencyKey: key('l') }), 'link');
  return fileId;
};
const bill = (t, vendor, over = {}, ctx = t.ctx) => {
  const id = must(recordExpense(ctx, billInput(t, vendor, { billDate: '2026-07-03', dueDate: '2026-07-31', idempotencyKey: key('b'), ...over })), 'bill').vendorBillId;
  return { id, entryId: t.store.db.prepare('SELECT entry_id AS e FROM vendor_bill WHERE id = ?').get(id).e };
};
/** A booking typed by hand that the MWST return draws on. */
const typed = (t, date = '2026-07-04', ctx = t.ctx, acc = t.acc) =>
  must(
    postEntry(ctx, {
      date,
      description: 'Von Hand',
      source: 'manual',
      lines: [
        { account: acc('6500'), debit: 10000, taxCode: 'VST-M', taxBaseMinor: 10000, taxAmountMinor: 810 },
        { account: acc('1171'), debit: 810 },
        { account: acc('1000'), credit: 10810 },
      ],
      idempotencyKey: key('h'),
    }),
    'typed',
  ).entryId;
const set = (t, value) => must(settingsSet(t.ctx, { key: 'ledger.receipt_without_file', value, idempotencyKey: key('set') }), 'setting');

const run = (t, name, input) => must(getAction(name).run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, ...input }), name);
/** The files the Studio's panels show for a booking: those listed on the places `get_entry` names. */
const listed = (t, entryId) => [
  ...new Set(must(getEntry(t.ctx, { entryId }), 'entry').receiptRecords.flatMap((p) => run(t, 'files_list_linked', { entityKind: p.kind, entityId: p.id }).files.map((f) => f.id))),
];
const newVersion = (t, fileId) => {
  const res = run(t, 'files_new_version', { fileId, contentBase64: Buffer.from(key('v')).toString('base64'), bookAgain: true, overrideReason: 'Neue Fassung', idempotencyKey: key('nv') });
  return res.file?.id ?? res.fileId;
};
const undo = (t, entryId, date) => {
  must(reverseEntry(t.ctx, { entryId, date, idempotencyKey: key('r') }), 'reverse');
  return t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(entryId).id;
};
/** Rows no verb would write (another workspace's, a record behind an entry): planted with the guards of the table off. */
function plant(t, table, row, from) {
  const { db } = t.store;
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table);
  for (const g of triggers) db.exec(`DROP TRIGGER "${g.name}"`);
  const base = from === undefined ? {} : db.prepare(`SELECT * FROM ${table} WHERE ${from.where} = ?`).get(from.id);
  const full = {};
  for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (c.name in row) full[c.name] = row[c.name];
    else if (base[c.name] != null) full[c.name] = /idempotency|number/.test(c.name) && typeof base[c.name] === 'string' ? key('x') : base[c.name];
    else if (c.notnull && c.dflt_value === null) full[c.name] = c.type === 'INTEGER' ? 1 : key('x');
  }
  const names = Object.keys(full);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(full));
  for (const g of triggers) db.exec(g.sql);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
}
/** A file of `ctx`'s workspace hanging on a record, whatever a verb would say to it. */
const hang = (t, entityKind, entityId, ctx = t.ctx) => {
  const id = upload(t, ctx);
  t.store.db.prepare('UPDATE stored_file SET entity_kind = ?, entity_id = ? WHERE id = ?').run(entityKind, entityId, id);
  return id;
};
const receiptOf = (t, entryId, opts) => receiptStatesOf(t.ctx, [entryId], opts).get(entryId);

/** What the pages say of one entry: the MWST check (count, needs), the Journal's state, the review's count. */
function said(t, entryId, period = Q3, ctx = t.ctx) {
  const checks = must(vatPeriodChecks(ctx, period), 'vat_period_checks');
  const code = Object.keys(checks.ziffern).find((z) => checks.ziffern[z].includes(entryId));
  assert.ok(code !== undefined, 'the return draws on this booking');
  const row = must(vatPeriodChecks(ctx, { ...period, code, limit: 200 }), code).drill.rows.find((r) => r.id === entryId);
  assert.equal(checks.withoutReceipt.entryIds.includes(entryId), row.needsReceipt, 'the count and the row are one answer');
  const only = must(vatPeriodChecks(ctx, { ...period, code, limit: 200, withoutReceiptOnly: true }), 'only').drill.rows.map((r) => r.id);
  assert.equal(only.includes(entryId), row.needsReceipt, 'and so is the filter');
  const journal = must(listJournal(ctx, { facts: true }), 'journal').entries.find((e) => e.id === entryId).receipt;
  assert.equal(journal.count, row.receiptCount, 'the Journal counts the same files');
  if (ctx === t.ctx) assert.equal(listed(t, entryId).length, row.receiptCount, 'and every one of them can be opened where the booking says');
  return { count: row.receiptCount, needs: row.needsReceipt, journal: journal.state };
}

test('a vendor bill posted with its PDF attached has its receipt, on every page and for the agent', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const fileId = upload(t);
  const run = (name, input) => must(getAction(name).run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, ...input }), name);
  const res = run('record_expense', billInput(t, v, { billDate: '2026-07-03', taxCode: 'VST-I', idempotencyKey: key('b'), attach: [{ fileId }] }));
  const { entry_id: entryId } = t.store.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(res.vendorBillId);
  assert.deepEqual([run('files_list_linked', { entityKind: 'vendor_bill', entityId: res.vendorBillId }).files.length, run('files_list_linked', { entityKind: 'journal_entry', entityId: entryId }).files.length], [1, 0], 'the file hangs on the bill');
  const answer = run('vat_period_checks', { ...Q3, code: '405' });
  assert.deepEqual(answer.drill.rows.map((r) => [r.id, r.receiptCount, r.needsReceipt]), [[entryId, 1, false]]);
  assert.deepEqual(answer.withoutReceipt, { count: 0, entryIds: [] });
  assert.deepEqual(said(t, entryId), { count: 1, needs: false, journal: 'attached' });
  const review = must(reviewChecks(t.ctx, { period: '2026-07' }), 'review').entries.find((e) => e.entryId === entryId);
  assert.deepEqual(review.receipt, { count: 1, needed: true, fileIds: [fileId] });
  // Where to open it: the Studio's panels read the places here.
  assert.deepEqual(must(getEntry(t.ctx, { entryId }), 'entry').receiptRecords, [{ kind: 'journal_entry', id: entryId }, { kind: 'vendor_bill', id: res.vendorBillId }]);
});

test('a bill without a file needs one; a file on the entry itself settles it, and a new version is not a second one', () => {
  const t = world();
  const { entryId } = bill(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')));
  assert.deepEqual(said(t, entryId), { count: 0, needs: true, journal: 'missing' });
  const fileId = attach(t, 'journal_entry', entryId);
  assert.deepEqual(said(t, entryId), { count: 1, needs: false, journal: 'attached' });
  must(getAction('files_new_version').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, fileId, contentBase64: Buffer.from('zweite Fassung').toString('base64'), bookAgain: true, overrideReason: 'Neue Fassung', idempotencyKey: key('v2') }), 'version');
  assert.equal(said(t, entryId).count, 1);
});

test('a receipt a bill only names (before links were written) counts once, whatever else holds the paper', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const named = bill(t, v);
  const fileId = upload(t);
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(fileId, named.id);
  assert.deepEqual(said(t, named.entryId), { count: 1, needs: false, journal: 'attached' });
  must(linkFile(t.ctx, { fileId, entityKind: 'vendor_bill', entityId: named.id, idempotencyKey: key('l') }), 'link');
  assert.equal(said(t, named.entryId).count, 1, 'linked and named is one paper');
  must(getAction('files_new_version').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, fileId, contentBase64: Buffer.from('neu').toString('base64'), bookAgain: true, overrideReason: 'Neue Fassung', idempotencyKey: key('v2') }), 'version');
  assert.equal(said(t, named.entryId).count, 1, 'and so is its new version');
  // A paper archive number names no stored file: nothing is there to open.
  const paper = bill(t, v, { receiptRef: 'Ordner 3, Register 7', billDate: '2026-07-09' });
  assert.deepEqual(said(t, paper.entryId), { count: 0, needs: true, journal: 'missing' });
});

test('a paper moved to where it belongs leaves the bill it was first attached to without one', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const attached = (over = {}) => {
    const b = bill(t, v, over);
    const fileId = upload(t);
    run(t, 'attach_receipt', { vendorBillId: b.id, receiptRef: fileId, idempotencyKey: key('a') });
    assert.deepEqual(said(t, b.entryId), { count: 1, needs: false, journal: 'attached' });
    return { ...b, fileId };
  };
  const none = { count: 0, needs: true, journal: 'missing' };
  const wrong = attached();
  const right = bill(t, v, { billDate: '2026-07-08' });
  run(t, 'files_link', { fileId: wrong.fileId, entityKind: 'vendor_bill', entityId: right.id, bookAgain: true, overrideReason: 'Falsche Rechnung', idempotencyKey: key('m') });
  assert.deepEqual([said(t, wrong.entryId), said(t, right.entryId)], [none, { count: 1, needs: false, journal: 'attached' }]);
  assert.equal(must(reviewChecks(t.ctx, { period: '2026-07' }), 'review').entries.find((e) => e.entryId === wrong.entryId).receipt.count, 0);

  const toContact = attached({ billDate: '2026-07-09' });
  run(t, 'files_link', { fileId: toContact.fileId, entityKind: 'contact', entityId: v, idempotencyKey: key('m') });
  assert.deepEqual(said(t, toContact.entryId), none);

  const newer = attached({ billDate: '2026-07-10' });
  run(t, 'files_link', { fileId: newVersion(t, newer.fileId), entityKind: 'contact', entityId: v, idempotencyKey: key('m') });
  assert.deepEqual(said(t, newer.entryId), none, 'the replaced version is not the receipt either');

  // A paper that was only named, whose new version was then filed elsewhere.
  const olden = bill(t, v, { billDate: '2026-07-12' });
  const paper = upload(t);
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(paper, olden.id);
  const next = newVersion(t, paper);
  assert.equal(said(t, olden.entryId).count, 1, 'named only: its current version counts');
  run(t, 'files_link', { fileId: next, entityKind: 'contact', entityId: v, idempotencyKey: key('m') });
  assert.deepEqual(said(t, olden.entryId), none);

  // Filed on the bill, then let go of by the record it was moved to: the bill does not get it back.
  const loose = attached({ billDate: '2026-07-11' });
  t.store.db.prepare('UPDATE stored_file SET entity_kind = NULL, entity_id = NULL WHERE id = ?').run(loose.fileId);
  assert.deepEqual(said(t, loose.entryId), none);

  // The same, let go of after a new version came: the version the bill names was filed, so its current one is no receipt.
  const replaced = attached({ billDate: '2026-07-13' });
  const current = newVersion(t, replaced.fileId);
  t.store.db.prepare('UPDATE stored_file SET entity_kind = NULL, entity_id = NULL, linked_by = NULL WHERE id = ?').run(current);
  assert.deepEqual(said(t, replaced.entryId), none);

  // Filed on a contact by a build that did not yet keep who filed it.
  const older = bill(t, v, { billDate: '2026-07-16' });
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(hang(t, 'contact', v), older.id);
  assert.deepEqual(said(t, older.entryId), none);

  // Another record with the bill's own id is another record.
  const other = bill(t, v, { billDate: '2026-07-14' });
  hang(t, 'contact', other.id);
  assert.deepEqual(said(t, other.entryId), none);

  // The bill once held the same bytes, and that paper has moved on in a new version: the named paper still counts.
  const twice = bill(t, v, { billDate: '2026-07-15' });
  const byName = upload(t);
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(byName, twice.id);
  const copy = hang(t, 'vendor_bill', twice.id);
  t.store.db.prepare('UPDATE stored_file SET sha256 = (SELECT sha256 FROM stored_file WHERE id = ?) WHERE id = ?').run(byName, copy);
  assert.equal(said(t, twice.entryId).count, 1, 'the same bytes once');
  t.store.db.prepare("UPDATE stored_file SET entity_kind = 'contact', entity_id = ? WHERE id = ?").run(v, newVersion(t, copy));
  assert.deepEqual(listed(t, twice.entryId), [byName]);
  assert.equal(said(t, twice.entryId).count, 1);
});

test('every record a booking is made from: its file counts, and a decision that was replaced does not', () => {
  const t = world();
  const counts = (entryId) => receiptOf(t, entryId).count;
  // A claim: the file on it, and the one a line only names.
  const claimed = typed(t);
  plant(t, 'expense_claim', { id: 'cl_1', workspace_id: t.workspaceId, posted_entry_id: claimed });
  assert.equal(counts(claimed), 0);
  const named = upload(t);
  plant(t, 'expense_line', { id: 'el_1', workspace_id: t.workspaceId, claim_id: 'cl_1', receipt_document_id: named });
  plant(t, 'expense_line', { id: 'el_2', workspace_id: t.workspaceId, claim_id: 'cl_1', receipt_document_id: named });
  assert.deepEqual(said(t, claimed), { count: 1, needs: false, journal: 'attached' }, 'two lines on one paper');
  const second = newVersion(t, named);
  assert.deepEqual(listed(t, claimed), [second], 'its current version');
  hang(t, 'expense_claim', 'cl_1');
  assert.equal(said(t, claimed).count, 2);
  // The entry of a correction reads the bill's paper.
  const b = bill(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')));
  const corrected = typed(t);
  plant(t, 'vendor_bill_correction', { id: 'vc_1', workspace_id: t.workspaceId, vendor_bill_id: b.id, entry_id: corrected });
  attach(t, 'vendor_bill', b.id);
  assert.equal(said(t, corrected).count, 1);
  // The same where the bill only names its paper: a real correction, its own quarter, and one paper for the void as well.
  const early = bill(t, addVendor(t.ctx, 'Druckerei Beispiel', key('v')));
  const paper = upload(t);
  const fix = () => t.store.db.prepare('SELECT entry_id AS id FROM vendor_bill_correction WHERE vendor_bill_id = ?').get(early.id).id;
  must(correctVendorBillVat(t.ctx, { vendorBillId: early.id, taxCode: 'VST-M26', date: '2026-08-10', idempotencyKey: key('c') }), 'correct');
  assert.deepEqual([said(t, early.entryId).needs, said(t, fix()).needs], [true, true]);
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(paper, early.id);
  assert.deepEqual([said(t, early.entryId), said(t, fix())], Array(2).fill({ count: 1, needs: false, journal: 'attached' }));
  assert.deepEqual(listed(t, fix()), [paper]);
  assert.deepEqual(must(reviewChecks(t.ctx, { period: '2026-08' }), 'review').entries.find((e) => e.entryId === fix()).receipt.fileIds, [paper]);
  must(voidVendorBill(t.ctx, { vendorBillId: early.id, date: '2026-10-05', idempotencyKey: key('void') }), 'void');
  const undone = t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id IN (?, ?)').all(early.entryId, fix()).map((r) => r.id);
  assert.equal(undone.length, 2);
  assert.deepEqual(entriesNeedingReceipt(t.ctx, undone, { period: { start: '2026-10-01', end: '2026-12-31' } }), []);
  // A payment: a file on it, and one on the bank line that booked it.
  const paid = typed(t);
  plant(t, 'payment', { id: 'pay_1', workspace_id: t.workspaceId, journal_entry_id: paid });
  hang(t, 'payment', 'pay_1');
  plant(t, 'bank_line_decision', { link_id: 'bd_1', workspace_id: t.workspaceId, bank_txn_id: 'bt_1', payment_id: 'pay_1', superseded_at: null });
  hang(t, 'bank_txn', 'bt_1');
  assert.equal(counts(paid), 2);
  // A decision that booked an entry of its own speaks for that entry, not for the payment it names as well.
  const [byPayment, byEntry] = [typed(t), typed(t)];
  plant(t, 'payment', { id: 'pay_3', workspace_id: t.workspaceId, journal_entry_id: byPayment });
  plant(t, 'bank_line_decision', { link_id: 'bd_4', workspace_id: t.workspaceId, bank_txn_id: 'bt_4', entry_id: byEntry, payment_id: 'pay_3', superseded_at: null });
  hang(t, 'bank_txn', 'bt_4');
  assert.deepEqual([counts(byEntry), counts(byPayment)], [1, 0]);
  // Only the decision that stands ties a line to an entry.
  const old = typed(t);
  plant(t, 'bank_line_decision', { link_id: 'bd_2', workspace_id: t.workspaceId, bank_txn_id: 'bt_2', entry_id: old, superseded_at: '2026-07-20T08:00:00.000Z' });
  hang(t, 'bank_txn', 'bt_2');
  plant(t, 'payment', { id: 'pay_2', workspace_id: t.workspaceId, journal_entry_id: old });
  plant(t, 'bank_line_decision', { link_id: 'bd_3', workspace_id: t.workspaceId, bank_txn_id: 'bt_3', payment_id: 'pay_2', superseded_at: '2026-07-20T08:00:00.000Z' });
  hang(t, 'bank_txn', 'bt_3');
  assert.deepEqual(receiptOf(t, old), { count: 0, needsReceipt: true });
});

test('a booking from the bank: a file on the line counts, a statement that is the voucher needs none, and every Bank figure agrees', () => {
  const t = world();
  t.store.db.prepare('UPDATE account SET statement_is_voucher = 1 WHERE id = ?').run(t.acc('6900'));
  const { lines } = importLines(t, { statementId: 'RR-1', entries: [
    { ref: 'fuel', cd: 'DBIT', amountMinor: 10810, name: 'Tankstelle Moosmatt' },
    { ref: 'ink', cd: 'DBIT', amountMinor: 5405, name: 'Tinte Beispiel' },
    { ref: 'fee', cd: 'DBIT', amountMinor: 1850, name: 'Bank Beispiel' },
  ] });
  const book = (ref, account, amountMinor, taxCode) =>
    must(bookBankLine(t.ctx, { bankTxnId: lines[ref], target: { kind: 'accounts', legs: [{ accountId: t.acc(account), amountMinor, ...(taxCode ? { taxCode } : {}) }] }, idempotencyKey: key(ref) }), ref).entryId;
  const fuel = book('fuel', '6200', 10810, 'VST-M');
  const ink = book('ink', '6500', 5405, 'VST-M');
  const fee = book('fee', '6900', 1850);
  const bank = () => {
    const rows = must(listBankInbox(t.ctx, { status: 'booked' }), 'inbox').lines;
    const missing = rows.filter((l) => l.needsReceipt).map((l) => l.bankTxnId).sort();
    const facet = must(listBankInbox(t.ctx, { status: 'all', facet: 'no_receipt' }), 'facet').lines.map((l) => l.bankTxnId).sort();
    assert.deepEqual(facet, missing, 'the facet lists the lines that say so');
    const figures = [bankInboxAttention(t.ctx).total.noReceipt, receiptCoverage(t.ctx, JULY.from, JULY.to).missing, receiptRateFigure(t.ctx, JULY).missing];
    assert.deepEqual(figures, [missing.length, missing.length, missing.length], 'band, closing step and figure count them');
    return { missing, counts: Object.fromEntries(rows.map((l) => [l.bankTxnId, l.receiptCount])) };
  };
  assert.deepEqual(bank().missing, [lines.fuel, lines.ink].sort());
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [fuel, ink, fee]), [fuel, ink], 'the statement is the voucher of the fee');
  assert.deepEqual(said(t, fuel), { count: 0, needs: true, journal: 'missing' });

  attach(t, 'bank_txn', lines.fuel);
  assert.deepEqual(said(t, fuel), { count: 1, needs: false, journal: 'attached' });
  assert.deepEqual([bank().missing, bank().counts[lines.fuel]], [[lines.ink], 1]);
  newVersion(t, t.store.db.prepare("SELECT id FROM stored_file WHERE entity_kind = 'bank_txn' AND entity_id = ?").get(lines.fuel).id);
  assert.deepEqual([said(t, fuel).count, bank().counts[lines.fuel]], [1, 1], 'a new version is not a second receipt');
  const held = t.store.db.prepare("SELECT id FROM stored_file f WHERE entity_kind = 'bank_txn' AND entity_id = ? AND supersedes_id IS NOT NULL").get(lines.fuel).id;
  t.store.db.prepare("UPDATE stored_file SET entity_kind = 'contact', entity_id = 'x' WHERE id = ?").run(held);
  assert.deepEqual([said(t, fuel).needs, bank().missing.includes(lines.fuel)], [true, true], 'the version it replaced is none');
  t.store.db.prepare("UPDATE stored_file SET entity_kind = 'bank_txn', entity_id = ? WHERE id = ?").run(lines.fuel, held);

  // A record behind the booked entry (here an asset taken from it) holds the paper: the Bank list sees it too.
  t.store.db.exec('PRAGMA foreign_keys = OFF');
  t.store.db
    .prepare("INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, journal_entry_id, created_at) VALUES ('at_1', ?, 'as_1', 'acquisition', '2026-07-20', 5000, ?, '2026-07-20')")
    .run(t.workspaceId, ink);
  t.store.db.prepare("UPDATE stored_file SET entity_kind = 'asset', entity_id = 'as_1' WHERE id = ?").run(upload(t));
  t.store.db.exec('PRAGMA foreign_keys = ON');
  assert.deepEqual(said(t, ink), { count: 1, needs: false, journal: 'attached' });
  assert.deepEqual([bank().missing, bank().counts[lines.ink]], [[], 1]);

  // The statement vouches only for a line booked to accounts, and only while it still books the entry.
  const { db } = t.store;
  const guards = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'bank_line_decision'").all();
  for (const g of guards) db.exec(`DROP TRIGGER "${g.name}"`);
  const target = (kind) => db.prepare('UPDATE bank_line_decision SET target_kind = ? WHERE entry_id = ?').run(kind, fee);
  target('document');
  assert.equal(receiptOf(t, fee).needsReceipt, true, 'a line that paid a document');
  target('accounts');
  for (const g of guards) db.exec(g.sql);
  assert.equal(receiptOf(t, fee).needsReceipt, false);
  run(t, 'reopen_bank_line', { bankTxnId: lines.fee, idempotencyKey: key('open') });
  const reopened = t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_line_decision WHERE entry_id = ? AND superseded_at IS NULL').get(fee).n;
  assert.equal(reopened, 0);
  set(t, 'none');
  assert.equal(receiptOf(t, fee).needsReceipt, true);
});

test("the company's own invoice is its own receipt, until the company asks for a file", () => {
  const t = world();
  const invoice = issueInvoice(t.ctx, { contactId: t.customerId });
  const entryId = t.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(invoice.id).e;
  // Issuing files the PDF, and that is the receipt. An invoice taken over from another program has none.
  assert.deepEqual(said(t, entryId), { count: 1, needs: false, journal: 'attached' });
  t.store.db.prepare("UPDATE stored_file SET entity_kind = NULL, entity_id = NULL WHERE entity_kind = 'document' AND entity_id = ?").run(invoice.id);
  assert.deepEqual(said(t, entryId), { count: 0, needs: false, journal: 'source' });
  set(t, 'documents');
  assert.deepEqual(said(t, entryId), { count: 0, needs: false, journal: 'source' });
  set(t, 'none');
  assert.deepEqual(said(t, entryId), { count: 0, needs: true, journal: 'none' }, 'the Journal marks what `ledger.receipt_expected` names, purchases');
  must(settingsSet(t.ctx, { key: 'ledger.receipt_expected', value: 'all', idempotencyKey: key('all') }), 'all');
  assert.equal(said(t, entryId).journal, 'missing');
  attach(t, 'document', invoice.id);
  assert.deepEqual(said(t, entryId), { count: 1, needs: false, journal: 'attached' });
});

test('a reversal and what it takes back cancel within one period; across periods one paper settles both', () => {
  const t = world();
  const v = addVendor(t.ctx, 'Papeterie Sonnenberg', key('v'));
  const same = bill(t, v);
  must(voidVendorBill(t.ctx, { vendorBillId: same.id, date: '2026-07-10', idempotencyKey: key('void') }), 'void');
  const storno = t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(same.entryId).id;
  assert.deepEqual([said(t, same.entryId).needs, said(t, storno).needs], [false, false]);
  assert.deepEqual([said(t, same.entryId).journal, said(t, storno).journal], ['none', 'none']);
  const lastDay = typed(t, '2026-09-15');
  const onLastDay = undo(t, lastDay, '2026-09-30');
  assert.deepEqual([said(t, lastDay).needs, said(t, onLastDay).needs], [false, false], 'the last day is in the period');
  assert.equal(said(t, undo(t, typed(t, '2026-07-01'), '2026-07-02')).needs, false, 'and so is the first');
  for (const day of [Q3.periodStart, Q3.periodEnd]) {
    const e = typed(t, day);
    assert.deepEqual([said(t, e).needs, said(t, undo(t, e, day)).needs, said(t, e).needs], [true, false, false], `booked and taken back on ${day}`);
  }

  // Taken back only in the next quarter: this quarter's return still claims the input tax, so it still asks. And the
  // reversal moves the next quarter's tax on the strength of a booking nobody has proven.
  const later = typed(t, '2026-08-20');
  const back = undo(t, later, '2026-10-01');
  const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
  assert.deepEqual([said(t, later).needs, said(t, back, Q4).needs], [true, true]);
  const paper = attach(t, 'journal_entry', later);
  assert.deepEqual([said(t, later).needs, said(t, back, Q4).needs], [false, false], 'one paper settles both');
  t.store.db.prepare('DELETE FROM stored_file WHERE id = ?').run(paper);

  set(t, 'documents');
  assert.deepEqual([said(t, same.entryId).needs, said(t, storno).needs, said(t, back, Q4).needs], [true, true, true]);
  assert.equal(said(t, same.entryId).journal, 'missing', 'the Journal follows the setting for a booking taken back');
});

test('a reversal dated before the period of its booking: both returns ask, and one paper settles both', () => {
  const t = world();
  const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
  const asks = (e, r) => [said(t, e, Q4).needs, said(t, r).needs];
  // Without a date a reversal is booked today, which is Q3 here.
  const ahead = bill(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')), { billDate: '2026-10-05' });
  must(voidVendorBill(t.ctx, { vendorBillId: ahead.id, idempotencyKey: key('void') }), 'void');
  const voided = t.store.db.prepare('SELECT id, date FROM journal_entry WHERE reverses_entry_id = ?').get(ahead.entryId);
  assert.ok(voided.date < Q4.periodStart, voided.date);
  assert.deepEqual(asks(ahead.entryId, voided.id), [true, true]);
  attach(t, 'vendor_bill', ahead.id);
  assert.deepEqual(asks(ahead.entryId, voided.id), [false, false]);

  // By hand in the Journal only where the company allows it.
  must(settingsSet(t.ctx, { key: 'ledger.reverse_before_entry', value: 'allow', idempotencyKey: key('early') }), 'setting');
  const entry = typed(t, '2026-10-01');
  const back = undo(t, entry, '2026-09-30');
  assert.deepEqual(asks(entry, back), [true, true], 'one day apart, across the edge');
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [entry, back]), [], 'without a period they cancel');
  // Taken back inside the period, and that reversal undone in an earlier one: in this period the pair still cancels.
  const inside = typed(t, '2026-10-05');
  const out = undo(t, inside, '2026-10-06');
  const undone = undo(t, out, '2026-09-29');
  assert.deepEqual([said(t, inside, Q4).needs, said(t, out, Q4).needs, said(t, undone).needs], [false, false, true]);
});

test('the row on the Übersicht counts what the check of the same period counts, its reversals included', () => {
  const t = world({ at: '2026-12-12T09:00:00.000Z' });
  run(t, 'settings_set', { key: 'checklists.attention_window_days', value: 90, idempotencyKey: key('win') });
  undo(t, typed(t, '2026-08-20'), '2026-10-01');
  undo(t, typed(t, '2026-08-21'), '2026-09-30');
  const rowOf = (period) => {
    const { items } = run(t, 'checklist_start', { templateId: 'vat_period', period, idempotencyKey: key('start') });
    const mine = new Set(items.map((i) => i.runItemId));
    return run(t, 'attention_list', { queueId: 'checklist_items_due', limit: 50 }).items.find((i) => mine.has(i.entityId)).titleParams.vatWithoutReceipt;
  };
  assert.equal(must(vatPeriodChecks(t.ctx, Q3), 'Q3').withoutReceipt.count, 1);
  assert.equal(rowOf('2026-Q3'), 1);
  assert.equal(must(vatPeriodChecks(t.ctx, { periodStart: '2026-10-01', periodEnd: '2026-12-31' }), 'Q4').withoutReceipt.count, 1);
  assert.equal(rowOf('2026-Q4'), 1);
});

test('a reversal that is itself reversed: the first booking stands again, and what puts it back needs what it needs', () => {
  const t = world();
  const first = typed(t);
  const out = undo(t, first, '2026-07-06');
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [first, out]), []);
  const again = undo(t, out, '2026-07-07');
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [first, out, again]), [first, again]);
  assert.deepEqual([out, again].map((e) => said(t, e).journal), ['none', 'none'], 'the Journal marks no reversal');
  // In the next quarter's return the last one stands alone, and still reads the first one's paper.
  const other = typed(t);
  const putBack = undo(t, undo(t, other, '2026-08-01'), '2026-10-02');
  const Q4 = { period: { start: '2026-10-01', end: '2026-12-31' } };
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [putBack], Q4), [putBack]);
  assert.equal(said(t, other).needs, false, 'the quarter it was taken back in is not reopened by the next one');
  attach(t, 'journal_entry', other);
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [putBack], Q4), []);
  attach(t, 'journal_entry', first);
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [first, out, again]), [], 'one paper settles both');
  // Only a posted reversal takes anything back.
  const kept = typed(t);
  plant(t, 'journal_entry', { id: 'je_draft', reverses_entry_id: kept, status: 'draft' }, { where: 'id', id: kept });
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [kept]), [kept]);
  const taken = typed(t);
  const by = undo(t, taken, '2026-07-06');
  plant(t, 'journal_entry', { id: 'je_draft2', reverses_entry_id: by, status: 'draft' }, { where: 'id', id: by });
  assert.deepEqual(entriesNeedingReceipt(t.ctx, [taken]), [], 'a draft puts nothing back either');
});

test('§H-TENANT: a file, a record or a reversal of another workspace settles nothing here', () => {
  const t = world();
  const b = secondWorkspace(t);
  const { id, entryId } = bill(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')));
  const mine = typed(t);
  const foreign = (entityKind, entityId) => {
    const f = upload(t, b.ctx);
    t.store.db.prepare('UPDATE stored_file SET entity_kind = ?, entity_id = ? WHERE id = ?').run(entityKind, entityId, f);
    return f;
  };
  foreign('vendor_bill', id);
  foreign('journal_entry', entryId);
  foreign('journal_entry', mine);
  // And a record of the other workspace that points at this entry, with a file of its own.
  t.store.db.exec('PRAGMA foreign_keys = OFF');
  t.store.db
    .prepare("INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, journal_entry_id, created_at) VALUES ('at_f', ?, 'as_f', 'acquisition', '2026-07-20', 1, ?, '2026-07-20')")
    .run(b.workspaceId, mine);
  t.store.db.exec('PRAGMA foreign_keys = ON');
  foreign('asset', 'as_f');
  // A pointer at a file of the other workspace names nothing here.
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(upload(t, b.ctx), id);
  assert.deepEqual(said(t, entryId), { count: 0, needs: true, journal: 'missing' });
  assert.deepEqual(said(t, mine), { count: 0, needs: true, journal: 'missing' });

  // Reversals: of my booking, and of my own reversal of one.
  const theirs = { workspace_id: b.workspaceId, date: '2026-07-06' };
  plant(t, 'journal_entry', { ...theirs, id: 'je_f1', reverses_entry_id: mine }, { where: 'id', id: mine });
  assert.equal(receiptOf(t, mine).needsReceipt, true, 'a foreign reversal takes nothing back');
  const undone = typed(t);
  const storno = undo(t, undone, '2026-07-06');
  plant(t, 'journal_entry', { ...theirs, id: 'je_f2', reverses_entry_id: storno }, { where: 'id', id: storno });
  assert.equal(receiptOf(t, undone).needsReceipt, false, 'and puts nothing back');
  // Records of the other workspace that name my entry: an invoice, an asset with my own file on it, a bill naming my file.
  const invoice = issueInvoice(t.ctx, { contactId: t.customerId });
  plant(t, 'document', { id: 'doc_f', workspace_id: b.workspaceId, posted_entry_id: mine }, { where: 'id', id: invoice.id });
  assert.equal(receiptOf(t, mine).needsReceipt, true, 'a foreign invoice is no receipt');
  hang(t, 'asset', 'as_f');
  assert.equal(receiptOf(t, mine).count, 0, 'my file on a foreign record is none of this booking');
  plant(t, 'vendor_bill', { id: 'vb_f', workspace_id: b.workspaceId, entry_id: mine, receipt_ref: upload(t) }, { where: 'id', id });
  assert.equal(receiptOf(t, mine).count, 0, 'nor is my file named by a foreign bill');
  assert.deepEqual(must(getEntry(t.ctx, { entryId: mine }), 'entry').receiptRecords, [{ kind: 'journal_entry', id: mine }], 'and no foreign record is named');
  plant(t, 'vendor_bill', { id: 'vb_g', workspace_id: b.workspaceId, entry_id: mine, receipt_ref: upload(t, b.ctx) }, { where: 'id', id });
  assert.equal(receiptOf(t, mine).count, 0, 'nor a foreign file named by it');
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(upload(t, b.ctx), id);
  assert.deepEqual([receiptOf(t, entryId).count, listed(t, entryId)], [0, []], 'nor a foreign file my own bill names');
  // A foreign bank line that names my entry: its statement is not my voucher.
  plant(t, 'bank_txn', { id: 'bt_f', workspace_id: b.workspaceId });
  plant(t, 'bank_line_decision', { link_id: 'bd_f', workspace_id: b.workspaceId, bank_txn_id: 'bt_f', entry_id: mine, target_kind: 'accounts', superseded_at: null });
  assert.equal(receiptOf(t, mine).needsReceipt, true, 'a foreign statement covers nothing');
  // A foreign file with the same bytes on my bill does not hide the paper my bill names, nor a foreign version replace it.
  const own = upload(t);
  t.store.db.prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE id = ?').run(own, id);
  const twin = foreign('vendor_bill', id);
  t.store.db.prepare('UPDATE stored_file SET sha256 = (SELECT sha256 FROM stored_file WHERE id = ?) WHERE id = ?').run(own, twin);
  t.store.db.prepare('UPDATE stored_file SET supersedes_id = ? WHERE id = ?').run(own, upload(t, b.ctx));
  assert.deepEqual(said(t, entryId), { count: 1, needs: false, journal: 'attached' });

  plant(t, 'vendor_bill_correction', { id: 'vc_f', workspace_id: b.workspaceId, vendor_bill_id: id, entry_id: mine });
  assert.equal(receiptOf(t, mine).count, 0, 'a foreign correction of my bill hands its paper to no entry');

  // The Bank list reads the same places in SQL of its own shape: a foreign file on the line or on its entry is none.
  const { lines } = importLines(t, { statementId: 'RR-3', entries: [{ ref: 'fuel', cd: 'DBIT', amountMinor: 10810, name: 'Tankstelle Moosmatt' }] });
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lines.fuel, target: { kind: 'accounts', legs: [{ accountId: t.acc('6200'), amountMinor: 10810, taxCode: 'VST-M' }] }, idempotencyKey: key('fuel') }), 'fuel').entryId;
  foreign('bank_txn', lines.fuel);
  foreign('journal_entry', booked);
  assert.deepEqual(said(t, booked), { count: 0, needs: true, journal: 'missing' });
  const [line] = must(listBankInbox(t.ctx, { status: 'all', facet: 'no_receipt' }), 'facet').lines;
  assert.deepEqual([line.bankTxnId, line.receiptCount, line.needsReceipt], [lines.fuel, 0, true]);
  assert.deepEqual([bankInboxAttention(t.ctx).total.noReceipt, receiptCoverage(t.ctx, JULY.from, JULY.to).missing, receiptRateFigure(t.ctx, JULY).missing], [1, 1, 1]);
});

test('that a receipt is there is said to whoever reads the booking, where it hangs only by the right to read that record', () => {
  const t = world();
  const { lines } = importLines(t, { statementId: 'RR-2', entries: [{ ref: 'fuel', cd: 'DBIT', amountMinor: 10810, name: 'Tankstelle Moosmatt' }] });
  const entryId = must(bookBankLine(t.ctx, { bankTxnId: lines.fuel, target: { kind: 'accounts', legs: [{ accountId: t.acc('6200'), amountMinor: 10810, taxCode: 'VST-M' }] }, idempotencyKey: key('fuel') }), 'fuel').entryId;
  attach(t, 'bank_txn', lines.fuel);
  const booksOnly = makeContext(t.store, {
    workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids,
    capabilities: { assert: (cap) => (cap === 'read_sales' ? { ok: false, error: 'permission_denied' } : { ok: true }) },
  });
  assert.deepEqual(said(t, entryId, Q3, booksOnly), { count: 1, needs: false, journal: 'attached' });
  assert.deepEqual(must(getEntry(booksOnly, { entryId }), 'entry').receiptRecords, [{ kind: 'journal_entry', id: entryId }]);
  assert.deepEqual(must(getEntry(t.ctx, { entryId }), 'entry').receiptRecords, [{ kind: 'journal_entry', id: entryId }, { kind: 'bank_txn', id: lines.fuel }]);
});
