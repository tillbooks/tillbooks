// @ts-nocheck
/**
 * Four benchmark rows of the Journal (`journal-reference.md`): fix-reverse-early, use-receipt-after-draft, act-locked-year,
 * act-warning-seen (its engine half; the notices are `JournalActs.test.tsx`). Every name and amount is invented here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { nextOpenDate } from '../../dist/core/ledger/periods.js';
import { reverseEntryInternal, reverseOwnedEntry } from '../../dist/core/ledger/reverseEntry.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { fixture } from '../api/conformance-contract.mjs';
import { book as yearBook } from '../support/year-end-book.mjs';

const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500));
  return r;
};
function book() {
  const fx = fixture();
  const { db } = fx.deps.store;
  let n = 0;
  const as = (actor) => (verb, input = {}) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  const S = as('studio');
  const accIn = (workspaceId, number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const acc = (number) => accIn(fx.workspaceId, number);
  const key = () => `je-${(n += 1)}`;
  const content = (date, extra = {}) => ({ date, description: 'Büromaterial', lines: [{ account: acc('6500'), debit: 5000 }, { account: acc('1020'), credit: 5000 }], idempotencyKey: key(), ...extra });
  const post = (date) => ok(S('post_entry', content(date, { source: 'manual' }))).entryId;
  const dayOf = (id) => db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(id).date;
  /** Every entry and line of every workspace: what a refusal may not touch and a correction may only add to. */
  const rows = () => db.prepare('SELECT e.*, l.id AS line_id, l.account_id, l.base_debit_minor, l.base_credit_minor FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id ORDER BY e.rowid, l.rowid').all().map((r) => JSON.stringify(r));
  const drafted = () => db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const set = (name, value) => ok(S('settings_set', { key: name, value, idempotencyKey: key() }));
  const today = fx.deps.clock.now().slice(0, 10);
  return { fx, db, S, A: as('agent'), as, acc, accIn, key, content, post, dayOf, rows, drafted, set, today };
}

// --- fix-reverse-early ------------------------------------------------------------------------------------------

test('fix-reverse-early: without a day a reversal takes the later of today and the day of the entry, and only adds rows', () => {
  const { S, key, post, dayOf, rows, today } = book();
  const past = post('2020-02-03');
  assert.equal(dayOf(ok(S('reverse_entry', { entryId: past, idempotencyKey: key() })).reversalId), today, 'a past entry is taken back today');
  const ahead = post('2099-12-31');
  const before = rows();
  const call = { entryId: ahead, idempotencyKey: key() };
  const { reversalId } = ok(S('reverse_entry', call));
  assert.equal(dayOf(reversalId), '2099-12-31', 'one dated ahead on its own day');
  const after = rows();
  assert.deepEqual(after.slice(0, before.length), before, 'append-only: what stood before stays as it was');
  assert.equal(after.length, before.length + 2);
  assert.equal(ok(S('reverse_entry', call)).reversalId, reversalId);
  assert.deepEqual(rows(), after, 'the same key adds no row');
});

test('fix-reverse-early: a typed day before the entry is refused and writes nothing; `allow` takes it; a retry keeps its answer', () => {
  const { S, key, post, dayOf, rows, set } = book();
  const e = post('2026-03-10');
  const before = rows();
  const early = { entryId: e, date: '2026-03-09', idempotencyKey: key() };
  const refused = S('reverse_entry', early);
  assert.deepEqual(
    [refused.error, refused.field, refused.entryId, refused.entryDate, refused.setting],
    ['reversal_before_entry', 'date', e, '2026-03-10', 'ledger.reverse_before_entry'],
  );
  assert.deepEqual(rows(), before, 'nothing was booked');
  set('ledger.reverse_before_entry', 'allow');
  const made = ok(S('reverse_entry', early)).reversalId;
  assert.equal(dayOf(made), '2026-03-09', 'the refusal did not spend the key');
  set('ledger.reverse_before_entry', 'refuse');
  const after = rows();
  assert.equal(ok(S('reverse_entry', early)).reversalId, made, 'a retry answers what it answered');
  assert.equal(S('reverse_entry', { ...early, idempotencyKey: key() }).error, 'already_reversed', 'and another key names the reversal that stands');
  assert.deepEqual(rows(), after);
  const same = post('2026-03-10');
  assert.equal(dayOf(ok(S('reverse_entry', { entryId: same, date: '2026-03-10', idempotencyKey: key() })).reversalId), '2026-03-10', 'the day itself stands');
});

test('fix-reverse-early: an agent whose reversal is drafted hears the refusal at once, nothing is queued; an allowed day is queued, not booked', () => {
  const { db, S, A, key, post, dayOf, rows, drafted, set, today } = book();
  const e = post('2026-03-10');
  const before = rows();
  assert.equal(A('reverse_entry', { entryId: e, date: '2026-03-09', idempotencyKey: key() }).error, 'reversal_before_entry');
  assert.equal(drafted(), 0, 'no Vorschlag that nobody could approve');
  const filed = A('reverse_entry', { entryId: e, idempotencyKey: key() });
  assert.equal(filed.drafted, true, JSON.stringify(filed).slice(0, 300));
  assert.equal(drafted(), 1);
  assert.deepEqual(rows(), before, 'under the default dial an agent books nothing');
  ok(S('approve_drafted_action', { actionId: filed.actionId }));
  assert.equal(db.prepare('SELECT date FROM journal_entry WHERE reverses_entry_id = ?').get(e).date, today);
  // An entry that is reversed already is the verb's to answer, not a day to argue about.
  assert.notEqual(A('reverse_entry', { entryId: e, date: '2026-03-09', idempotencyKey: key() }).error, 'reversal_before_entry');
  // Released by the dial it books itself, under the same rule.
  for (const capability of ['post', 'cancel']) ok(S('set_agent_dial', { capability, level: 'auto', idempotencyKey: key() }));
  const next = post('2026-03-12');
  const stood = rows();
  assert.equal(A('reverse_entry', { entryId: next, date: '2026-03-01', idempotencyKey: key() }).error, 'reversal_before_entry');
  assert.deepEqual(rows(), stood);
  set('ledger.reverse_before_entry', 'allow');
  assert.equal(dayOf(ok(A('reverse_entry', { entryId: next, date: '2026-03-01', idempotencyKey: key() })).reversalId), '2026-03-01');
});

test('fix-reverse-early: a verb that owns the entry keeps its own day; without one it takes the later day too', () => {
  const b = yearBook({ at: '2026-06-15' });
  const dayOf = (id) => b.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(id).date;
  const own = (date, more) => reverseOwnedEntry(b.context(), { entryId: b.post(date, '6500', '1020', 12).entryId, idempotencyKey: `own-${date}`, ...more }, 'void_vendor_bill');
  assert.equal(dayOf(ok(own('2026-07-20', { date: '2026-06-15' })).reversalId), '2026-06-15', 'its record says which day');
  assert.equal(dayOf(ok(own('2026-08-20')).reversalId), '2026-08-20');
  const inside = reverseEntryInternal(b.context(), { entryId: b.post('2027-01-01', '1020', '2800', 100).entryId, idempotencyKey: 'in' }, 'migration_rollback_step_internal');
  assert.equal(dayOf(ok(inside).reversalId), '2027-01-01', 'an opening taken over ahead of its day');
});

test('fix-reverse-early: a cancelled invoice and a cancelled credit note never leave the books before they entered them', () => {
  const b = yearBook({ at: '2026-06-15' });
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Weberei Tannfluh AG' }).contact.id;
  const id = b.must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Beratung', unitPriceMinor: 10000, taxCode: 'UST81' }] }).document.id;
  b.must('issue_invoice', { invoiceId: id });
  const credit = b.must('create_credit_note', { fromInvoiceId: id }).document.id;
  b.must('issue_credit_note', { creditNoteId: credit });
  // The book's day stands before the documents' (a corrected clock, another time zone).
  b.goTo('2026-06-14');
  for (const documentId of [credit, id]) {
    b.must('transition_document', { documentId, to: 'cancelled' });
    const pair = b.db.prepare('SELECT o.date AS booked, r.date AS undone FROM document d JOIN journal_entry o ON o.id = d.posted_entry_id JOIN journal_entry r ON r.reverses_entry_id = o.id WHERE d.id = ?').get(documentId);
    assert.deepEqual(pair, { booked: '2026-06-15', undone: '2026-06-15' });
  }
  assert.equal(b.net('1100'), 0);
});

test('§H-TENANT: the setting and the entry of one workspace say nothing about another', () => {
  const { fx, S, key, post, set, rows } = book();
  const other = createWorkspace(fx.deps, { name: 'Nachbar AG' }).workspaceId;
  set('ledger.reverse_before_entry', 'allow');
  const e = post('2026-03-10');
  const before = rows();
  const foreign = S('reverse_entry', { workspaceId: other, entryId: e, date: '2026-03-01', idempotencyKey: key() });
  assert.equal(foreign.error, 'not_found');
  assert.equal(foreign.entryDate, undefined, 'the day of a foreign entry is not told');
  assert.deepEqual(rows(), before);
});

// --- use-receipt-after-draft ------------------------------------------------------------------------------------

const PDF = Buffer.from('%PDF-1.4 erfundener Beleg').toString('base64');
function receipts(b) {
  const upload = (extra = {}) => ok(b.S('files_upload', { name: 'beleg.pdf', mime: 'application/pdf', contentBase64: PDF, idempotencyKey: b.key(), ...extra })).file.id;
  const link = (fileId, entityId, seat = b.S) => seat('files_link', { fileId, entityKind: 'journal_entry', entityId, idempotencyKey: b.key() });
  const on = (entityId) => ok(b.S('files_list_linked', { entityKind: 'journal_entry', entityId })).files.map((f) => f.id);
  return { upload, link, on };
}

test('use-receipt-after-draft: the receipt of a deleted draft holds no other booking back, in every mode of the guard', () => {
  for (const mode of ['confirm', 'refuse']) {
    const b = book();
    const { upload, link, on } = receipts(b);
    b.set('files.duplicate_beleg', mode);
    const draft = ok(b.S('save_draft', b.content('2026-03-01'))).entryId;
    ok(link(upload(), draft));
    const booked = b.post('2026-03-02');
    assert.equal(link(upload(), booked).error, 'receipt_already_booked', `${mode}: while the draft stands it holds the receipt`);
    ok(b.S('delete_draft', { entryId: draft, idempotencyKey: b.key() }));
    const again = upload();
    ok(link(again, booked));
    assert.deepEqual(on(booked), [again]);
    assert.equal(link(upload(), b.post('2026-03-03')).error, 'receipt_already_booked', `${mode}: a posted booking holds it as before`);
    // Reversed, it is free as it always was.
    ok(b.S('reverse_entry', { entryId: booked, idempotencyKey: b.key() }));
    ok(link(upload(), b.post('2026-03-04')));
  }
});

test('use-receipt-after-draft: what the undo of the Studio does puts the same file on the draft that came back', () => {
  const b = book();
  const { upload, link, on } = receipts(b);
  const draft = ok(b.S('save_draft', b.content('2026-03-01'))).entryId;
  const file = upload();
  ok(link(file, draft));
  ok(b.S('delete_draft', { entryId: draft, idempotencyKey: b.key() }));
  const back = ok(b.S('save_draft', b.content('2026-03-01'))).entryId;
  assert.deepEqual(on(draft), [file], 'the file is still found under the deleted draft');
  ok(link(file, back));
  assert.deepEqual([on(draft), on(back)], [[], [file]], 'moved, not copied');
  assert.equal(link(upload(), b.post('2026-03-02')).error, 'receipt_already_booked', 'and it holds the receipt again');
});

test('use-receipt-after-draft: an agent is still not let past a receipt that a standing draft or another workspace holds', () => {
  const b = book();
  const { upload, link, on } = receipts(b);
  const draft = ok(b.S('save_draft', b.content('2026-03-01'))).entryId;
  ok(link(upload(), draft));
  const booked = b.post('2026-03-02');
  const filed = link(upload(), booked, b.A);
  assert.equal(filed.drafted, true, 'a person decides on the second booking');
  assert.deepEqual(on(booked), []);
  ok(b.S('delete_draft', { entryId: draft, idempotencyKey: b.key() }));
  // The Vorschlag still names the receipt; the same bytes by the same seat for another booking stay a question.
  assert.equal(link(upload(), b.post('2026-03-05'), b.A).drafted, true);
  ok(b.S('approve_drafted_action', { actionId: filed.actionId }));
  assert.equal(on(booked).length, 1);
  // A neighbour's receipt with the same bytes was never a holder here, and still is none.
  const other = createWorkspace(b.fx.deps, { name: 'Nachbar AG' }).workspaceId;
  const lines = [{ account: b.accIn(other, '6500'), debit: 5000 }, { account: b.accIn(other, '1020'), credit: 5000 }];
  const theirs = ok(b.S('post_entry', b.content('2026-03-02', { workspaceId: other, lines, source: 'manual' }))).entryId;
  ok(b.S('files_link', { workspaceId: other, fileId: upload({ workspaceId: other }), entityKind: 'journal_entry', entityId: theirs, idempotencyKey: b.key() }));
});

// --- act-locked-year --------------------------------------------------------------------------------------------

function locks(b) {
  const lock = (period, kind = 'soft', reason = null, own = null, workspaceId = b.fx.workspaceId) =>
    b.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason, own_kind) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', 'studio', ?, ?)").run(workspaceId, period, kind, reason, own);
  const yearStarts = (day) => b.db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run(day, b.fx.workspaceId);
  const next = (date, booking) => nextOpenDate({ store: b.fx.deps.store, workspaceId: b.fx.workspaceId }, date, booking);
  return { lock, yearStarts, next };
}

test('act-locked-year: a locked day names the first day a post takes, by the business year and past every lock that follows', () => {
  const b = book();
  const { lock, yearStarts, next } = locks(b);
  yearStarts('07-01');
  lock('2024');
  const before = b.rows();
  const refused = b.S('post_entry', b.content('2025-03-01', { source: 'manual' }));
  assert.deepEqual([refused.error, refused.period, refused.nextOpenDate], ['period_locked', '2024', '2025-07-01']);
  assert.deepEqual(b.rows(), before);
  b.post(refused.nextOpenDate);
  for (const p of ['2025-07', '2025-08', '2025-12', '2026']) lock(p);
  assert.equal(next('2025-03-01'), '2025-09-01', 'locked months after it are passed too');
  assert.equal(next('2025-12-15'), '2026-01-01', 'over the turn of the calendar year');
  assert.equal(next('2026-08-01'), '2027-07-01');
  assert.equal(next('2025-10-10'), '2025-10-10', 'an open day is its own answer');
  yearStarts('01-01');
  assert.equal(next('2026-05-05'), '2027-01-01');
});

test('act-locked-year: a business year from 29.02. offers a day that exists, in every year', () => {
  const b = book();
  const { lock, yearStarts, next } = locks(b);
  yearStarts('02-29');
  lock('2025');
  const refused = b.S('post_entry', b.content('2025-06-01', { source: 'manual' }));
  assert.deepEqual([refused.error, refused.nextOpenDate], ['period_locked', '2026-03-01']);
  b.post(refused.nextOpenDate);
  lock('2027');
  assert.equal(next('2027-06-01'), '2028-02-29', 'a year that has the day starts on it');
});

test('fix-reverse-early: the refusal is the Journal\'s own, and the text of the setting says so', () => {
  const said = settingDef('ledger.reverse_before_entry').description;
  assert.match(said.en, /entry reversed in the Journal/);
  assert.match(said.en, /cancelled where it was made follows the day chosen there/);
  assert.match(said['de-CH'], /im Journal storniert/);
});

test('act-locked-year: a month and its year locked together end with the later of the two; a sealed year too', () => {
  const b = book();
  const { lock, next } = locks(b);
  lock('2025-12');
  lock('2025', 'hard', 'year_close');
  lock('2026-01');
  assert.equal(next('2025-12-31'), '2026-02-01');
  const refused = b.S('post_entry', b.content('2025-12-31', { source: 'manual' }));
  assert.deepEqual([refused.reason, refused.nextOpenDate], ['year_close', '2026-02-01']);
  // A reversal into a locked month names the day as well.
  const e = b.post('2026-03-03');
  lock('2026-03');
  const back = b.S('reverse_entry', { entryId: e, date: '2026-03-31', idempotencyKey: b.key() });
  assert.deepEqual([back.error, back.nextOpenDate], ['period_locked', '2026-04-01']);
});

test('act-locked-year: a month that is only filed is offered to a booking without VAT, and passed by one with VAT', () => {
  const b = book();
  const { lock, next } = locks(b);
  lock('2026-03');
  lock('2026-04', 'hard', 'vat_filed', 'none');
  const plain = b.S('post_entry', b.content('2026-03-10', { source: 'manual' }));
  assert.equal(plain.nextOpenDate, '2026-04-01');
  b.post(plain.nextOpenDate);
  const turnover = { source: 'manual', lines: [{ account: b.acc('1020'), debit: 5000 }, { account: b.acc('3200'), credit: 5000 }] };
  const inFiled = b.S('post_entry', b.content('2026-04-10', turnover));
  assert.deepEqual([inFiled.reason, inFiled.nextOpenDate], ['vat_filed', '2026-05-01']);
  ok(b.S('post_entry', b.content(inFiled.nextOpenDate, turnover)));
  // The offered day is always one the same booking is let into, also under the stricter setting.
  b.set('periods.vat_filed_lock', 'all');
  assert.equal(b.S('post_entry', b.content('2026-03-10', { source: 'manual' })).nextOpenDate, '2026-05-01');
  b.set('periods.vat_filed_lock', 'closing_entries');
  // A person's own lock under the filing closes the month to everybody.
  b.db.prepare("UPDATE period_lock SET own_kind = 'soft' WHERE period = '2026-04'").run();
  assert.equal(next('2026-03-10', { touchesVat: false }), '2026-05-01');
});

test('§H-TENANT: the locks of another workspace move no day here', () => {
  const b = book();
  const { lock, next } = locks(b);
  const other = createWorkspace(b.fx.deps, { name: 'Nachbar AG' }).workspaceId;
  lock('2026-03');
  lock('2026-04', 'soft', null, null, other);
  assert.equal(next('2026-03-10'), '2026-04-01');
});

// --- act-warning-seen (the engine half) -------------------------------------------------------------------------

test('act-warning-seen: a booking that lacks a cost centre is taken and says which account, once more under the same key', () => {
  const b = book();
  ok(b.S('create_cost_center', { code: 'WERK', name: 'Werkstatt', idempotencyKey: b.key() }));
  b.db.prepare("UPDATE account SET cost_center_rule = 'required' WHERE id = ?").run(b.acc('6500'));
  const call = b.content('2026-03-04', { source: 'manual' });
  const said = ok(b.S('post_entry', call));
  assert.deepEqual(said.missingCostCentre?.map((l) => l.accountNumber), ['6500']);
  const after = b.rows();
  assert.deepEqual(ok(b.S('post_entry', call)).missingCostCentre, said.missingCostCentre);
  assert.deepEqual(b.rows(), after, 'the same key adds no row');
});
