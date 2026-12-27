// @ts-nocheck
/**
 * D239 area 09, slice P0 and P1 (B02 US-B02.8 to .23): an hour reaches one invoice, once, comes back when that
 * invoice goes, and the hours invoice books right. Synthetic book (Atelier Feldmann GmbH, Gärtnerei Lindenhof,
 * invented hours). Every call runs through the registry as the person `user_1`.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - an hour billed once can never land on a second draft (a stale release of a dead draft cannot free it);
 *  - every give-back writes one audit row and restores the status the hour was billed from;
 *  - every line is the integer sum of its entries' round-once values (preview == line == WIP);
 *  - §H-TENANT: another book's entry or credit note resolves to nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, approvedEntry, linesOf, serviceItem, issueAndLines } from '../retainers/w0-support.mjs';

const KEY = { n: 0 };
const key = (p) => `${p}-${++KEY.n}`;

/** A registered book whose hours account 3400 carries UST81. */
function book(tag, opts = {}) {
  const w = w0World({ tag, ...opts });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  return w;
}

const entry = (w, id) => w.store.db.prepare('SELECT status, invoice_line_id, billed_from_status FROM time_entry WHERE id = ?').get(id);
const releases = (w, id) => w.store.db.prepare('SELECT cause, restored_status FROM time_billing_release WHERE workspace_id = ? AND time_entry_id = ? ORDER BY released_at, id').all(w.workspaceId, id);
const bill = (w, ids, extra = {}) => w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key('bill'), ...extra });

test('pj-appr-lock-bill: a locked hour is billable, and a released locked hour is locked again', () => {
  const w = book('lk');
  const e = approvedEntry(w, 60);
  const locked = w.call('time_lock', { period: '2026-06', idempotencyKey: key('lock') });
  assert.equal(locked.ok, true, JSON.stringify(locked));
  assert.equal(entry(w, e).status, 'locked');
  const b = bill(w, [e]);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.deepEqual(entry(w, e), { status: 'billed', invoice_line_id: b.lineIds[0], billed_from_status: 'locked' });
  const r = w.call('billing_release_time', { invoiceId: b.invoiceId, idempotencyKey: key('rel') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(entry(w, e), { status: 'locked', invoice_line_id: null, billed_from_status: null });
  assert.deepEqual(releases(w, e), [{ cause: 'manual', restored_status: 'locked' }]);
});

test('pj-use-draft-cancel: cancelling an hours draft gives its hours back in the same transaction', () => {
  const w = book('dc');
  const e = approvedEntry(w, 90);
  const b = bill(w, [e]);
  assert.equal(b.ok, true, JSON.stringify(b));
  const c = w.call('transition_document', { documentId: b.invoiceId, to: 'cancelled', idempotencyKey: key('cancel') });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.deepEqual(entry(w, e), { status: 'approved', invoice_line_id: null, billed_from_status: null });
  assert.deepEqual(releases(w, e), [{ cause: 'draft_cancel', restored_status: 'approved' }]);
  // The hour is offered again and bills once more.
  const again = bill(w, [e]);
  assert.equal(again.ok, true, JSON.stringify(again));
});

test('pj-use-draft-cancel: a rewrite keeps an unchanged hours line linked and gives a deleted line back', () => {
  const w = book('rw');
  const p2 = w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') });
  const a = approvedEntry(w, 60);
  const logged = w.call('time_log', { userId: 'user-f', projectId: p2.project.id, startedAt: '2026-06-11T09:00:00.000Z', minutes: 120, idempotencyKey: key('log') });
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  const b = bill(w, [a, logged.entry.id]);
  assert.equal(b.ok, true, JSON.stringify(b));
  const lines = linesOf(w, b.invoiceId);
  assert.equal(lines.length, 2, 'one line per project');
  // Keep line 1 as it was, drop line 2 for a hand-written line.
  const patch = {
    lines: [
      { description: lines[0].description, quantityMilli: lines[0].quantity_milli, unitPriceMinor: lines[0].unit_price_minor, taxCode: lines[0].tax_code, supplyDate: lines[0].supply_date },
      { id: null, description: 'Pauschale Material', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
    ],
  };
  const u = w.call('update_document', { documentId: b.invoiceId, patch, idempotencyKey: key('upd') });
  assert.equal(u.ok, true, JSON.stringify(u));
  const after = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(b.invoiceId);
  assert.deepEqual(entry(w, a), { status: 'billed', invoice_line_id: after[0].id, billed_from_status: 'approved' }, 'the kept line keeps its hour');
  assert.equal(entry(w, logged.entry.id).status, 'approved', 'the dropped line gave its hours back');
  assert.equal(entry(w, logged.entry.id).invoice_line_id, null);
  assert.deepEqual(releases(w, logged.entry.id), [{ cause: 'draft_rewrite', restored_status: 'approved' }]);
});

test('billing.release_on_draft_change = refuse: a draft holding hours refuses cancel and rewrite until released', () => {
  const w = book('rf');
  const set = w.call('settings_set', { key: 'billing.release_on_draft_change', value: 'refuse', idempotencyKey: key('set') });
  assert.equal(set.ok, true, JSON.stringify(set));
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  const c = w.call('transition_document', { documentId: b.invoiceId, to: 'cancelled', idempotencyKey: key('cancel') });
  assert.equal(c.ok, false);
  assert.equal(c.error, 'time_backed_lines');
  const u = w.call('update_document', { documentId: b.invoiceId, patch: { lines: [{ description: 'x', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: key('u') });
  assert.equal(u.error, 'time_backed_lines');
  assert.equal(entry(w, e).status, 'billed', 'nothing moved');
  w.call('billing_release_time', { invoiceId: b.invoiceId, idempotencyKey: key('rel') });
  const c2 = w.call('transition_document', { documentId: b.invoiceId, to: 'cancelled', idempotencyKey: key('cancel2') });
  assert.equal(c2.ok, true, JSON.stringify(c2));
});

test('a double release never frees an hour another draft holds: the second release of a dead draft refuses or does nothing', () => {
  const w = book('dr');
  const e = approvedEntry(w, 60);
  const first = bill(w, [e]);
  const rel = w.call('billing_release_time', { lineIds: first.lineIds, idempotencyKey: key('rel') });
  assert.equal(rel.releasedCount, 1);
  const second = bill(w, [e]);
  assert.equal(second.ok, true, JSON.stringify(second));
  // Releasing the first draft's lines again: they hold no hours now, so nothing moves.
  const again = w.call('billing_release_time', { lineIds: first.lineIds, idempotencyKey: key('rel2') });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.releasedCount, 0);
  assert.equal(entry(w, e).invoice_line_id, second.lineIds[0], 'the second draft keeps its hour');
  // And the same hour cannot be billed a third time.
  const third = bill(w, [e]);
  assert.equal(third.ok, false);
  assert.equal(third.error, 'already_billed');
  assert.equal(releases(w, e).length, 1, 'one give-back, one audit row');
});

test('pj-use-duplicate: copying an hours invoice warns that its hours are billed and carries no hours', () => {
  const w = book('dp');
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  const copy = w.call('duplicate_document', { documentId: b.invoiceId, idempotencyKey: key('dup') });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  assert.equal(copy.warnings.some((x) => x.code === 'time_already_billed' && x.count === 1), true, JSON.stringify(copy.warnings));
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM time_entry te JOIN document_line dl ON dl.id = te.invoice_line_id WHERE dl.document_id = ?').get(copy.document.id).n, 0);
});

test('pj-use-credit: a full credit note gives the hours back once; never refuses; a draft credit refuses', () => {
  const w = book('cr');
  // 1.5 hours: the credit covers the line only when its own quantity is counted.
  const e = approvedEntry(w, 90);
  const b = bill(w, [e]);
  issueAndLines(w, b.invoiceId, key('iss'));
  const cn = w.call('create_credit_note', { fromInvoiceId: b.invoiceId, idempotencyKey: key('cn') });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  const cnId = cn.creditNote?.id ?? cn.document?.id;
  const early = w.call('billing_release_credited_time', { creditNoteId: cnId, idempotencyKey: key('rc0') });
  assert.equal(early.error, 'credit_note_not_issued');
  const iss = w.call('issue_credit_note', { creditNoteId: cnId, idempotencyKey: key('icn') });
  assert.equal(iss.ok, true, JSON.stringify(iss));
  const r = w.call('billing_release_credited_time', { creditNoteId: cnId, idempotencyKey: key('rc') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.releasedEntryIds, [e]);
  assert.equal(entry(w, e).status, 'approved');
  const r2 = w.call('billing_release_credited_time', { creditNoteId: cnId, idempotencyKey: key('rc2') });
  assert.equal(r2.releasedCount, 0, 'once');
  // never: the hours stay billed.
  const w2 = book('cr2');
  w2.call('settings_set', { key: 'billing.credit_note_time', value: 'never', idempotencyKey: key('s') });
  const r3 = w2.call('billing_release_credited_time', { creditNoteId: 'nope', idempotencyKey: key('rc3') });
  assert.equal(r3.error, 'credit_time_stays_billed');
});

test('pj-use-credit: a credit of one of one and a half billed hours gives no hours back, or they could be billed twice', () => {
  const w = book('cp');
  const e = approvedEntry(w, 90);
  const b = bill(w, [e]);
  issueAndLines(w, b.invoiceId, key('iss'));
  const { position } = linesOf(w, b.invoiceId)[0];
  const cn = w.call('create_credit_note', { fromInvoiceId: b.invoiceId, mode: 'partial', lines: [{ position, quantityMilli: 1000 }], idempotencyKey: key('cn') });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  const creditNoteId = cn.creditNote?.id ?? cn.document?.id;
  assert.equal(w.call('issue_credit_note', { creditNoteId, idempotencyKey: key('icn') }).ok, true);
  const r = w.call('billing_release_credited_time', { creditNoteId, idempotencyKey: key('rc') });
  assert.deepEqual([r.ok, r.releasedCount ?? 0], [r.ok, 0], JSON.stringify(r));
  assert.equal(entry(w, e).status, 'billed');
});

test('§H-TENANT: another book cannot release, bill or trace this book\'s hours', () => {
  const w = book('tn');
  const other = book('tn2');
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  const foreignRelease = other.call('billing_release_time', { lineIds: b.lineIds, idempotencyKey: key('x') });
  assert.equal(foreignRelease.error, 'not_found');
  const foreignTrail = other.call('billing_entry_trail', { entryId: e });
  assert.equal(foreignTrail.error, 'entry_not_found');
  assert.equal(entry(w, e).status, 'billed');
  const trail = w.call('billing_entry_trail', { entryId: e });
  assert.equal(trail.invoice.id, b.invoiceId);
});

test('pj-te-timezone: an hour at 00:30 in Zurich on 1 December is December\'s, in the cut and on the line', () => {
  const w = book('tz', { at: '2026-12-02T09:00:00.000Z' });
  const logged = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-11-30T23:30:00.000Z', minutes: 60, idempotencyKey: key('log') });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  const subDec = w.call('time_submit', { period: '2026-12', idempotencyKey: key('sub') });
  const subNov = w.call('time_submit', { period: '2026-11', idempotencyKey: key('sub2') });
  assert.equal(subDec.ok || subNov.ok, true);
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  const nov = w.call('billing_unbilled_preview', { contactId: w.contactId, throughDate: '2026-11-30' });
  assert.equal(nov.entryCount, 0, 'not November');
  const dec = w.call('billing_unbilled_preview', { contactId: w.contactId, fromDate: '2026-12-01', throughDate: '2026-12-01' });
  assert.equal(dec.entryCount, 1, 'December 1');
  const b = bill(w, [logged.entry.id]);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(linesOf(w, b.invoiceId)[0].supply_date, '2026-12-01');
});

test('pj-bill-group-merge: a phase or day line never mixes two projects', () => {
  const w = book('gm');
  const p2 = w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') });
  const a = approvedEntry(w, 60);
  const logged = w.call('time_log', { userId: 'user-f', projectId: p2.project.id, startedAt: '2026-06-10T10:00:00.000Z', minutes: 60, idempotencyKey: key('log') });
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  for (const groupBy of ['phase', 'day']) {
    const b = bill(w, [a, logged.entry.id], { groupBy });
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(b.lineIds.length, 2, `${groupBy}: one line per project`);
    w.call('billing_release_time', { invoiceId: b.invoiceId, idempotencyKey: key('rel') });
  }
});

test('pj-bill-currency: the preview and WIP never add francs and euros', () => {
  const w = book('cu');
  approvedEntry(w, 60);
  const eurCard = w.call('rate_card_upsert', { scope: 'client', scopeRef: w.contactId, rateMinor: 15000, currency: 'EUR', validFrom: '2026-06-11', idempotencyKey: key('eur') });
  assert.equal(eurCard.ok, true, JSON.stringify(eurCard));
  approvedEntry(w, 60, '2026-06-12');
  const p = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(p.totalRappen, null, 'no cross-currency sum');
  assert.deepEqual(p.totals.map((t) => t.currency).sort(), ['CHF', 'EUR']);
  const wip = w.call('billing_wip_report', { asOf: '2026-06-30' });
  assert.equal(wip.totalRappen, null);
  assert.equal(wip.totals.length, 2);
});

test('pj-acct-revenue, pj-bill-text, pj-bill-supply: hours book to 3400 as hours x rate with their service period', () => {
  const w = book('ac');
  const a = approvedEntry(w, 90, '2026-06-10');
  const c = approvedEntry(w, 30, '2026-06-12');
  const b = bill(w, [a, c]);
  assert.equal(b.ok, true, JSON.stringify(b));
  const [line] = w.store.db.prepare('SELECT quantity_milli, unit_price_minor, supply_date, supply_period_end, tax_code, description FROM document_line WHERE document_id = ?').all(b.invoiceId);
  assert.deepEqual(
    { q: line.quantity_milli, p: line.unit_price_minor, from: line.supply_date, to: line.supply_period_end, code: line.tax_code },
    { q: 2000, p: 16000, from: '2026-06-10', to: '2026-06-12', code: 'UST81' },
  );
  assert.equal(b.totalRappen, 32000, 'the integer sum of the entries');
  const posted = issueAndLines(w, b.invoiceId, key('iss'));
  assert.equal(posted.some((l) => l.number === '3400' && l.credit === 32000), true, JSON.stringify(posted));
  assert.equal(posted.some((l) => l.number === '3200'), false, 'never merchandise');
});

test('pj-bill-text: a line whose hours do not divide into an exact quantity stays one priced line naming hours and rate', () => {
  const w = book('tx', { rateMinor: 13333 });
  const a = approvedEntry(w, 7);
  const b = bill(w, [a]);
  const [line] = linesOf(w, b.invoiceId);
  assert.equal(line.quantity_milli, 1000);
  assert.equal(line.unit_price_minor, b.totalRappen);
  assert.match(line.description, /Std\. à CHF 133\.33/);
});

test('pj-bill-text: hours that divide, but whose rounded sum is not quantity times rate, stay one priced line', () => {
  const w = book('rd', { rateMinor: 10001 });
  const b = bill(w, [approvedEntry(w, 30, '2026-06-10'), approvedEntry(w, 30, '2026-06-12')]);
  const [line] = linesOf(w, b.invoiceId);
  // Each half hour is 5000.5 -> 5001, together 10002; one hour at the rate would bill 10001.
  assert.deepEqual([line.quantity_milli, line.unit_price_minor, b.totalRappen], [1000, 10002, 10002]);
});

test('pj-acct-vat-missing: a VAT-registered book never bills hours without a code; a book not registered does', () => {
  const w = w0World({ tag: 'vm' });
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  assert.equal(b.ok, false);
  assert.equal(b.error, 'vat_code_missing');
  assert.equal(entry(w, e).status, 'approved', 'nothing written');
  const free = w0World({ tag: 'vm2', registered: false });
  const e2 = approvedEntry(free, 60);
  const ok = free.call('billing_generate_invoice', { contactId: free.contactId, timeEntryIds: [e2], idempotencyKey: key('b') });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test('pj-acct-vat-line: each line takes its activity code and account; two activities never share a line', () => {
  const w = book('vl');
  const reduced = serviceItem(w, { name: 'Beratung reduziert', code: 'UST26', account: '3400' });
  const e1 = approvedEntry(w, 60);
  const e2 = approvedEntry(w, 60, '2026-06-11');
  try { w.store.db.exec("ALTER TABLE time_entry ADD COLUMN item_id TEXT"); } catch { /* the B01 build already added it */ }
  w.store.db.prepare('UPDATE time_entry SET item_id = ? WHERE id = ?').run(reduced, e2);
  const b = bill(w, [e1, e2]);
  assert.equal(b.ok, true, JSON.stringify(b));
  const lines = linesOf(w, b.invoiceId);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.tax_code).sort(), ['UST26', 'UST81']);
  assert.equal(lines.find((l) => l.tax_code === 'UST26').item_id, reduced);
});

test('pj-acct-vat-place: hours for a customer abroad carry AUSLAND0; keep leaves the activity code', () => {
  const w = book('vp');
  w.store.db.prepare("UPDATE contact SET address_country = 'DE' WHERE id = ?").run(w.contactId);
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(linesOf(w, b.invoiceId)[0].tax_code, 'AUSLAND0');
  w.call('billing_release_time', { invoiceId: b.invoiceId, idempotencyKey: key('rel') });
  w.call('settings_set', { key: 'billing.foreign_customer_vat', value: 'keep', idempotencyKey: key('s') });
  const b2 = bill(w, [e]);
  assert.equal(linesOf(w, b2.invoiceId)[0].tax_code, 'UST81');
  // Liechtenstein is inside the Swiss VAT territory.
  const fl = book('vp2');
  fl.store.db.prepare("UPDATE contact SET address_country = 'LI' WHERE id = ?").run(fl.contactId);
  const b3 = fl.call('billing_generate_invoice', { contactId: fl.contactId, timeEntryIds: [approvedEntry(fl, 60)], idempotencyKey: key('b3') });
  assert.equal(linesOf(fl, b3.invoiceId)[0].tax_code, 'UST81');
});

test('pj-bill-period: selection all_open bills every open hour of a period, once', () => {
  const w = book('pd');
  const june = approvedEntry(w, 60, '2026-06-10');
  approvedEntry(w, 60, '2026-07-10');
  const b = w.call('billing_generate_invoice', { contactId: w.contactId, selection: 'all_open', fromDate: '2026-06-01', throughDate: '2026-06-30', idempotencyKey: key('all') });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.deepEqual(b.billedEntryIds, [june]);
  const empty = w.call('billing_generate_invoice', { contactId: w.contactId, selection: 'all_open', throughDate: '2026-06-30', idempotencyKey: key('all2') });
  assert.equal(empty.error, 'empty_selection');
});

test('pj-bill-notes, pj-bill-lang: notes under the line and the customer\'s language, each a setting', () => {
  const w = book('nl', { lang: 'fr-CH' });
  const logged = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-10T09:00:00.000Z', minutes: 7, notes: 'Taille des haies', idempotencyKey: key('log') });
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  w.call('settings_set', { key: 'billing.line_notes', value: 'on', idempotencyKey: key('s1') });
  w.call('settings_set', { key: 'billing.line_language', value: 'customer', idempotencyKey: key('s2') });
  const b = bill(w, [logged.entry.id]);
  const [line] = linesOf(w, b.invoiceId);
  assert.match(line.description, / h à CHF /);
  assert.match(line.description, /\nTaille des haies$/);
});

test('pj-bill-fixed, pj-proj-fixed-fee: a fixed-fee project bills its fee once in parts, never more, and its hours never by the hour', () => {
  const w = book('ff');
  for (const ddl of ['ALTER TABLE project ADD COLUMN billing_method TEXT', 'ALTER TABLE project ADD COLUMN fixed_fee_minor INTEGER']) {
    try { w.store.db.exec(ddl); } catch { /* the B00 build already added it */ }
  }
  w.store.db.prepare("UPDATE project SET billing_method = 'fixed', fixed_fee_minor = 500000 WHERE id = ?").run(w.projectId);
  approvedEntry(w, 60);
  const p = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(p.entryCount, 0, 'fixed-fee hours are never offered by the hour');
  const part = w.call('billing_generate_fixed_fee', { projectId: w.projectId, mode: 'amount', amountMinor: 200000, idempotencyKey: key('f1') });
  assert.equal(part.ok, true, JSON.stringify(part));
  const over = w.call('billing_generate_fixed_fee', { projectId: w.projectId, mode: 'amount', amountMinor: 300001, idempotencyKey: key('f2') });
  assert.equal(over.error, 'fee_exceeded');
  const rest = w.call('billing_generate_fixed_fee', { projectId: w.projectId, idempotencyKey: key('f3') });
  assert.equal(rest.amountMinor, 300000);
  const done = w.call('billing_generate_fixed_fee', { projectId: w.projectId, idempotencyKey: key('f4') });
  assert.equal(done.error, 'fee_fully_billed');
  // Cancelling the rest's draft gives it back.
  w.call('transition_document', { documentId: rest.invoiceId, to: 'cancelled', idempotencyKey: key('c') });
  const again = w.call('billing_generate_fixed_fee', { projectId: w.projectId, idempotencyKey: key('f5') });
  assert.equal(again.amountMinor, 300000);
});

test('pj-bill-milestone: a done phase with a fee bills once, and only with the setting on', () => {
  const w = book('ms');
  try { w.store.db.exec('ALTER TABLE project_phase ADD COLUMN fee_minor INTEGER'); } catch { /* B00 added it */ }
  const ph = w.call('project_phase_add', { projectId: w.projectId, name: 'Konzept', milestoneOn: '2026-06-30', idempotencyKey: key('ph') });
  assert.equal(ph.ok, true, JSON.stringify(ph));
  const phaseId = ph.phase?.id ?? ph.phaseId;
  w.store.db.prepare('UPDATE project_phase SET fee_minor = 120000 WHERE id = ?').run(phaseId);
  const off = w.call('billing_generate_milestone', { phaseId, idempotencyKey: key('m0') });
  assert.equal(off.error, 'setting_off');
  w.call('settings_set', { key: 'billing.milestone_fees', value: 'on', idempotencyKey: key('s') });
  const early = w.call('billing_generate_milestone', { phaseId, idempotencyKey: key('m1') });
  assert.equal(early.error, 'milestone_not_done');
  w.call('project_phase_done', { phaseId, idempotencyKey: key('done') });
  const m = w.call('billing_generate_milestone', { phaseId, idempotencyKey: key('m2') });
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(m.amountMinor, 120000);
  const twice = w.call('billing_generate_milestone', { phaseId, idempotencyKey: key('m3') });
  assert.equal(twice.error, 'milestone_already_billed');
});

test('generation 28: an upgraded book with time keeps its hours account and never-back credit notes; a fresh book follows 3400 and ask', async () => {
  const { DATA_MIGRATIONS } = await import('../../dist/core/store/migrations.js');
  const { getSetting } = await import('../../dist/core/settings/settings.js');
  const migration = DATA_MIGRATIONS.find((m) => m.generation === 28);
  assert.ok(migration, 'generation 28 exists');
  const old = book('g27');
  approvedEntry(old, 60);
  migration.apply(old.store.db);
  assert.equal(getSetting(old.ctx, 'billing.time_revenue_account'), '3200');
  assert.equal(getSetting(old.ctx, 'billing.credit_note_time'), 'never');
  migration.apply(old.store.db); // a second run writes nothing twice
  assert.equal(old.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key LIKE 'billing.%'").get(old.workspaceId).n, 2);
  const fresh = book('g27b');
  migration.apply(fresh.store.db);
  assert.equal(getSetting(fresh.ctx, 'billing.time_revenue_account'), '3400');
  assert.equal(getSetting(fresh.ctx, 'billing.credit_note_time'), 'ask');
});

test('pj-bill-release-ui: the preview names the drafts that hold hours, and a hand release empties them', () => {
  const w = book('ru');
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  const p = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.deepEqual(p.drafts, [{ invoiceId: b.invoiceId, contactId: w.contactId, currency: 'CHF', entryCount: 1, valueRappen: 16000 }]);
  w.call('billing_release_time', { invoiceId: b.invoiceId, idempotencyKey: key('rel') });
  assert.deepEqual(w.call('billing_unbilled_preview', {}).drafts, []);
});

test('pj-use-credit: ask lists the credit note in the preview; always gives the hours back at issue', () => {
  for (const mode of ['ask', 'always']) {
    const w = book(`cm-${mode}`);
    if (mode === 'always') w.call('settings_set', { key: 'billing.credit_note_time', value: 'always', idempotencyKey: key('s') });
    const e = approvedEntry(w, 60);
    const b = bill(w, [e]);
    issueAndLines(w, b.invoiceId, key('iss'));
    const cn = w.call('create_credit_note', { fromInvoiceId: b.invoiceId, idempotencyKey: key('cn') });
    const cnId = cn.creditNote?.id ?? cn.document?.id;
    const iss = w.call('issue_credit_note', { creditNoteId: cnId, idempotencyKey: key('icn') });
    assert.equal(iss.ok, true, JSON.stringify(iss));
    const p = w.call('billing_unbilled_preview', { contactId: w.contactId });
    if (mode === 'ask') {
      assert.equal(entry(w, e).status, 'billed', 'ask waits for the person');
      assert.deepEqual(p.credited, [{ creditNoteId: cnId, invoiceId: b.invoiceId, contactId: w.contactId, entryCount: 1 }]);
    } else {
      assert.equal(entry(w, e).status, 'approved', 'always gives them back at issue');
      assert.deepEqual(releases(w, e), [{ cause: 'credit_note', restored_status: 'approved' }]);
      assert.deepEqual(p.credited, []);
    }
  }
});

// --- US-B02.37: an issued document is cancelled -------------------------------------------------------------------------

const issued = (w, documentId) => w.call('transition_document', { documentId, to: 'issued', idempotencyKey: key('iss') });
const cancelled = (w, documentId) => w.call('transition_document', { documentId, to: 'cancelled', idempotencyKey: key('can') });

test('US-B02.37: a cancelled invoice opens its hours again, in the status they were billed from', () => {
  const w = book('ci');
  const e = approvedEntry(w, 60);
  const b = bill(w, [e]);
  assert.equal(issued(w, b.invoiceId).ok, true);
  const c = cancelled(w, b.invoiceId);
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.deepEqual(entry(w, e), { status: 'approved', invoice_line_id: null, billed_from_status: null });
  assert.deepEqual(releases(w, e), [{ cause: 'invoice_cancel', restored_status: 'approved' }]);
  const again = bill(w, [e]);
  assert.equal(again.ok, true, JSON.stringify(again));
});

/** An hour of 60 minutes billed, issued and credited in full; the note gave the hour back. */
function credited(name, prepare = () => {}) {
  const w = book(name);
  w.call('settings_set', { key: 'billing.credit_note_time', value: 'always', idempotencyKey: key('s') });
  w.call('settings_set', { key: 'time.reopen_approval', value: 'on', idempotencyKey: key('s') });
  const e = approvedEntry(w, 60);
  prepare(w);
  const b = bill(w, [e]);
  issued(w, b.invoiceId);
  const note = w.call('create_credit_note', { fromInvoiceId: b.invoiceId, idempotencyKey: key('cn') });
  const noteId = note.document?.id ?? note.creditNote?.id;
  assert.equal(issued(w, noteId).ok, true);
  return { w, e, b, noteId };
}
const lockJune = (w) => assert.equal(w.call('time_lock', { period: '2026-06', idempotencyKey: key('lock') }).ok, true);
/** Reopened, edited and approved again, as a person corrects an approved hour. */
const edit = (patch) => ({ w, e }) => {
  assert.equal(w.call('time_reopen', { entryIds: [e], reason: 'Korrektur', idempotencyKey: key('ro') }).ok, true);
  const u = w.call('time_update', { entryId: e, patch: typeof patch === 'function' ? patch(w) : patch, idempotencyKey: key('tu') });
  assert.equal(u.ok, true, JSON.stringify(u));
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  assert.equal(w.call('time_approve', { entryIds: [e], idempotencyKey: key('app') }).ok, true);
};
const otherProject = (w) => w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') }).project.id;

test('US-B02.37: a cancelled credit note takes its hours back only while they are what was billed', () => {
  const since = {
    nothing: [() => {}, null],
    'its text was corrected': [edit({ notes: 'Hecke geschnitten' }), null],
    'billed again': [({ w, e }) => assert.equal(bill(w, [e]).ok, true), 'billed_again'],
    'reopened and left open': [({ w, e }) => w.call('time_reopen', { entryIds: [e], reason: 'Korrektur', idempotencyKey: key('ro') }), 'changed_since_credit'],
    'three hours now': [edit({ minutes: 180 }), 'changed_since_credit'],
    'half of it billable': [edit({ billableMinutes: 30 }), 'changed_since_credit'],
    'not billable now': [edit({ billable: false }), 'changed_since_credit'],
    'another project': [edit((w) => ({ projectId: otherProject(w) })), 'changed_since_credit'],
    'another day': [edit({ startedAt: '2026-06-17T07:00:00.000Z' }), 'changed_since_credit'],
    'changed and changed back': [(c) => { edit({ minutes: 180 })(c); edit({ minutes: 60 })(c); }, null],
  };
  for (const [name, [change, refusal]] of Object.entries(since)) {
    const c = credited(`cc-${name.replaceAll(' ', '-')}`);
    const { w, e, b, noteId } = c;
    assert.equal(entry(w, e).status, 'approved', name);
    change(c);
    const was = entry(w, e);
    const r = cancelled(w, noteId);
    if (refusal === null) {
      assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
      assert.deepEqual(entry(w, e), { status: 'billed', invoice_line_id: b.lineIds[0], billed_from_status: 'approved' }, name);
      assert.equal(bill(w, [e]).ok, false, 'an hour is billed once');
    } else {
      assert.deepEqual([r.error, r.entryIds], [refusal, [e]], name);
      assert.deepEqual(entry(w, e), was, name);
      assert.equal(w.store.db.prepare('SELECT status FROM document WHERE id = ?').pluck().get(noteId), 'issued', name);
    }
  }
});

test('US-B02.37: an hour locked with its month goes back on its line, and is locked again when it is freed', () => {
  for (const [name, before, after] of [['locked since the credit', () => {}, lockJune], ['locked when it was billed', lockJune, () => {}]]) {
    const { w, e, b, noteId } = credited(`lk-${name.replaceAll(' ', '-')}`, before);
    after(w);
    assert.equal(entry(w, e).status, 'locked', name);
    const r = cancelled(w, noteId);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(entry(w, e), { status: 'billed', invoice_line_id: b.lineIds[0], billed_from_status: 'locked' }, name);
    assert.equal(cancelled(w, b.invoiceId).ok, true);
    assert.equal(entry(w, e).status, 'locked', `${name}: freed`);
  }
});

test('US-B02.37: a give-back from before the entry was kept with it asks the history of the entry', () => {
  for (const [name, change, refusal] of [['untouched', () => {}, null], ['locked', ({ w }) => lockJune(w), null], ['text', edit({ notes: 'Hecke' }), null], ['minutes', edit({ minutes: 180 }), 'changed_since_credit'], ['back again', (c) => { edit({ minutes: 180 })(c); edit({ minutes: 60 })(c); }, 'changed_since_credit']]) {
    const c = credited(`old-${name.replaceAll(' ', '-')}`);
    // As a book of an earlier build holds it: no verb writes this any more.
    c.w.store.db.exec('DROP TRIGGER time_billing_release_no_update; UPDATE time_billing_release SET billed_as = NULL');
    change(c);
    const r = cancelled(c.w, c.noteId);
    assert.equal(r.ok ? null : r.error, refusal, `${name}: ${JSON.stringify(r)}`);
  }
});
