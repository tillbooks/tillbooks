// @ts-nocheck
/**
 * US-B00.14, US-B00.15, US-B02.35: the ways round a Kostendach a non-author critic found (24.12.2026), one test each:
 * another currency, a draft changed by hand, a second process, a cancelled credit note, a used-up project beside
 * another one, time edited to billable, `warn` in another currency, an agent, the lock of the first figures.
 * Written by the critic, not by the author of the code. Invented book, 2026.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixture } from '../api/conformance-contract.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

let n = 0;
const key = () => `k-${++n}`;
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const must = (w, v, i) => ok(w.call(v, { idempotencyKey: key(), ...i }));
function world(ceilingMinor, opts = {}) {
  const w = w0World({ tag: `r${++n}`, ...opts });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  if (ceilingMinor !== null) must(w, 'project_update', { projectId: w.projectId, patch: { ceilingMinor } });
  return w;
}
const bill = (w, extra = {}) => w.call('billing_generate_invoice', { contactId: w.contactId, selection: 'all_open', idempotencyKey: key(), ...extra });
const net = (w, id) => w.store.db.prepare('SELECT SUM(line_total_minor) AS n FROM document_line WHERE document_id = ?').get(id).n;
const status = (w, projectId = w.projectId) => ok(w.call('billing_ceiling_status', { projectId })).ceilings[0];

test('F1 euros billed on the project are not francs of its ceiling', () => {
  const w = world(null);
  must(w, 'rate_card_upsert', { scope: 'project', scopeRef: w.projectId, rateMinor: 16000, currency: 'EUR', validFrom: '2026-06-01' });
  approvedEntry(w, 600);
  assert.equal(ok(bill(w)).currency, 'EUR'); // EUR 1'600
  must(w, 'project_update', { projectId: w.projectId, patch: { ceilingMinor: 160000 } }); // CHF 1'600
  const s = status(w);
  assert.equal(s.currency, 'CHF');
  assert.equal(s.billedMinor, 0, "EUR 1'600 stand as CHF 1'600 billed");
});

test('F2 a draft edited past the ceiling is not issued without a word', () => {
  const w = world(100000);
  approvedEntry(w, 600);
  const b = ok(bill(w)); // cut to 1'000
  const line = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(b.invoiceId);
  const u = must(w, 'update_document', { documentId: b.invoiceId, patch: { lines: [{ id: line.id, description: line.description, quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor, taxCode: line.tax_code, discount: null }] } });
  const i = w.call('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: key() });
  const said = [...(u.warnings ?? []), ...(i.warnings ?? [])].some((x) => /ceiling/.test(x.code)) || i.ok === false;
  assert.ok(said || net(w, b.invoiceId) <= 100000, `issued net ${net(w, b.invoiceId)} on a ceiling of 100000, text still: ${line.description}`);
});

test('F3 a ceiling agreed by another process between read and write holds', () => {
  const location = join(mkdtempSync(join(tmpdir(), 'crit-')), 'book.db');
  const clock = { now: () => '2026-07-16T09:00:00.000Z' };
  const w = world(null, { store: new SqliteStore({ location, clock }), ids: systemIdGen });
  const sb = new SqliteStore({ location, clock });
  const cb = makeContext(sb, { workspaceId: w.workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store: sb, workspaceId: w.workspaceId, ids: systemIdGen }) });
  approvedEntry(w, 600);
  const orig = w.store.rememberIdempotent.bind(w.store);
  let armed = true;
  w.store.rememberIdempotent = (...a) => {
    if (armed) { armed = false; ok(getAction('project_update').run(cb, { workspaceId: w.workspaceId, projectId: w.projectId, patch: { ceilingMinor: 100000 }, idempotencyKey: key() })); }
    return orig(...a);
  };
  const r = bill(w);
  assert.equal(r.error, 'ceiling_changed_meanwhile', `drafted ${r.ok && net(w, r.invoiceId)} without a warning`);
});

test('F4 an invoice whose credit note was cancelled counts against the ceiling again', () => {
  const w = world(160000);
  approvedEntry(w, 600);
  const b = ok(bill(w));
  must(w, 'issue_invoice', { invoiceId: b.invoiceId });
  const c = must(w, 'create_credit_note', { fromInvoiceId: b.invoiceId, reason: 'x' });
  const creditNoteId = c.document?.id ?? c.creditNoteId;
  must(w, 'issue_credit_note', { creditNoteId });
  must(w, 'billing_release_credited_time', { creditNoteId });
  must(w, 'transition_document', { documentId: creditNoteId, to: 'cancelled' });
  assert.equal(status(w).billedMinor, 160000, 'the issued invoice stands in full, the ceiling reads 0');
});

test('F5 hours of a used-up project are not written off because another project is billed with them', () => {
  const w = world(160000);
  approvedEntry(w, 600);
  ok(bill(w));
  const e = approvedEntry(w, 300, '2026-06-12');
  assert.equal(bill(w, { projectId: w.projectId }).error, 'ceiling_reached');
  const other = must(w, 'project_create', { name: 'Zweites', contactId: w.contactId }).project.id;
  approvedEntry({ ...w, projectId: other, tag: `r${++n}` }, 60, '2026-06-13');
  bill(w);
  assert.equal(w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(e).status, 'approved', '5 hours claimed on a line of CHF 0.00');
});

test('F6 ceiling_entry block: time made billable, or longer, needs the reason too', () => {
  const w = world(160000);
  approvedEntry(w, 600);
  must(w, 'settings_set', { key: 'projects.ceiling_entry', value: 'block' });
  const e = must(w, 'time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-22T09:00:00.000Z', minutes: 480, billable: false }).entry.id;
  assert.equal(w.call('time_update', { entryId: e, patch: { billable: true }, idempotencyKey: key() }).error, 'ceiling_used_up');
});

test('F7 warn over hours in another currency says so and keeps the reason', () => {
  const w = world(10000);
  must(w, 'rate_card_upsert', { scope: 'project', scopeRef: w.projectId, rateMinor: 16000, currency: 'EUR', validFrom: '2026-06-01' });
  approvedEntry(w, 600);
  assert.equal(bill(w).error, 'ceiling_other_currency');
  const b = ok(bill(w, { ceilingMode: 'warn', ceilingReason: 'mit der Kundin besprochen' }));
  assert.ok((b.warnings ?? []).some((x) => /ceiling/.test(x.code)), 'no warning');
  assert.equal(status(w).overrides.length, 1, 'the reason is lost');
});

test('F8 an agent does not go round the human-only billing.project_ceiling', () => {
  const fx = fixture();
  const ws = fx.workspaceId;
  const h = (v, i) => ok(getAction(v).run({ ...fx.deps, actor: 'studio' }, { workspaceId: ws, idempotencyKey: key(), ...i }));
  fx.deps.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(ws);
  const contactId = h('create_contact', { partyRole: 'customer', name: 'Muster Garten' }).contact.id;
  const projectId = h('project_create', { name: 'X', contactId, ceilingMinor: 100000 }).project.id;
  h('rate_card_upsert', { scope: 'default', rateMinor: 16000, validFrom: '2023-01-01' });
  const e = h('time_log', { userId: 'studio', projectId, startedAt: '2026-06-10T08:00:00.000Z', minutes: 600 }).entry.id;
  h('time_submit', { period: '2026-06', allUsers: true });
  h('time_approve', { entryIds: [e] });
  const agent = (v, i) => handleRest(v, { workspaceId: ws, idempotencyKey: key(), ...i }, { ...fx.deps, actor: 'agent' }).body;
  assert.equal(agent('settings_set', { key: 'billing.project_ceiling', value: 'warn' }).reason, 'person_only');
  const r = agent('billing_generate_invoice', { contactId, selection: 'all_open', ceilingMode: 'warn', ceilingReason: 'agent decided' });
  assert.ok(r.drafted === true || r.ok === false, `the agent billed ${r.totalRappen} on a ceiling of 100000 at once`);
});

test('F9 first_budget_lock: 1\'000 francs do not become 1\'000 euros', () => {
  const w = world(100000);
  must(w, 'project_update', { projectId: w.projectId, patch: { budgetMinor: 100000 } });
  must(w, 'settings_set', { key: 'projects.first_budget_lock', value: 'on' });
  must(w, 'project_set_status', { projectId: w.projectId, status: 'active' });
  assert.equal(w.call('project_update', { projectId: w.projectId, patch: { currency: 'EUR', fxRate: '0.95' }, idempotencyKey: key() }).error, 'first_budget_locked');
});

test('a draft changed by hand: the sentence on the line follows its discount, and goes with it', () => {
  const w = world(100000);
  approvedEntry(w, 600);
  const b = ok(bill(w));
  const read = () => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(b.invoiceId);
  const send = (discount) => {
    const line = read();
    return must(w, 'update_document', { documentId: b.invoiceId, patch: { lines: [{ id: line.id, description: line.description, quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor, taxCode: line.tax_code, discount }] } });
  };
  assert.match(read().description, /600\.00 nicht verrechnet/);
  const more = send({ amountMinor: 70000 });
  assert.deepEqual(more.warnings.find((x) => x.code === 'ceiling_note_differs'), { code: 'ceiling_note_differs', lineId: read().id, position: 1, says: 'CHF 600.00', leftOutMinor: 70000, currency: 'CHF' });
  assert.equal((more.warnings ?? []).some((x) => x.code === 'past_ceiling'), false);
  const none = send(null);
  assert.match(read().description, /CHF 600\.00 nicht verrechnet/); // the person's text, never edited
  const said = none.warnings.find((x) => x.code === 'past_ceiling');
  assert.deepEqual([said.ceilingMinor, said.billedMinor, said.pastMinor], [100000, 160000, 60000]);
  const issued = must(w, 'issue_invoice', { invoiceId: b.invoiceId });
  assert.ok(issued.warnings.some((x) => x.code === 'past_ceiling'));
});

test('hours given back by hand while their line stands on the draft cannot be billed a second time', () => {
  const w = world(160000);
  approvedEntry(w, 600);
  const b = ok(bill(w));
  must(w, 'billing_release_time', { invoiceId: b.invoiceId });
  assert.equal(status(w).billedMinor, 160000);
  assert.equal(bill(w).error, 'ceiling_reached');
  must(w, 'transition_document', { documentId: b.invoiceId, to: 'cancelled' });
  assert.equal(status(w).billedMinor, 0);
  ok(bill(w));
});

test('the preview names the hours the ceiling leaves in the pile', () => {
  const w = world(160000);
  approvedEntry(w, 600);
  ok(bill(w));
  const late = approvedEntry(w, 60, '2026-06-12');
  assert.deepEqual(ok(w.call('billing_unbilled_preview', { contactId: w.contactId })).heldEntryIds, [late]);
});

// Round 2 of the same critic: hours given back from a line that stands, then moved, deleted or edited.
const second = (w, ceilingMinor) => must(w, 'project_create', { name: 'Zweites', contactId: w.contactId, ceilingMinor }).project.id;
function move(w, e, projectId) {
  must(w, 'settings_set', { key: 'time.reopen_approval', value: 'on' });
  must(w, 'time_reopen', { entryIds: [e], reason: 'falsches Projekt' });
  must(w, 'time_update', { entryId: e, patch: { projectId } });
}

test('G1a hours given back and moved to the right project do not carry the old line to its ceiling', () => {
  const w = world(500000);
  const e = approvedEntry(w, 600); // CHF 1'600
  approvedEntry(w, 300, '2026-06-11'); // CHF 800
  const b = bill(w); // one line of CHF 2'400 on the first project
  const B = second(w, 300000);
  must(w, 'billing_release_time', { invoiceId: b.invoiceId });
  move(w, e, B);
  assert.equal(status(w).billedMinor, 240000);
  assert.equal(status(w, B).billedMinor, 0, "the first project's line counts on both ceilings");
});

test('G1b ... and can be billed there', () => {
  const w = world(null);
  const e = approvedEntry(w, 600);
  const b = bill(w);
  const B = second(w, 160000); // nothing was ever billed on it
  must(w, 'billing_release_time', { invoiceId: b.invoiceId });
  move(w, e, B);
  must(w, 'time_submit', { period: '2026-06' });
  must(w, 'time_approve', { entryIds: [e] });
  const r = bill(w, { projectId: B });
  assert.equal(r.ok, true, `${r.error}: ${JSON.stringify(r.ceilings)}`);
});

test('G1c a cancelled credit note: refused while the hours stand on another project (US-B02.37), else the invoice counts where it billed', () => {
  const w = world(500000);
  const e = approvedEntry(w, 600);
  const b = bill(w);
  const B = second(w, 300000);
  must(w, 'issue_invoice', { invoiceId: b.invoiceId });
  const c = must(w, 'create_credit_note', { fromInvoiceId: b.invoiceId, reason: 'x' });
  const creditNoteId = c.document?.id ?? c.creditNoteId;
  must(w, 'issue_credit_note', { creditNoteId });
  must(w, 'billing_release_credited_time', { creditNoteId });
  move(w, e, B);
  const cancel = () => w.call('transition_document', { documentId: creditNoteId, to: 'cancelled', idempotencyKey: key() });
  assert.equal(cancel().error, 'changed_since_credit', 'the invoice would stand again while its hours are open on another project');
  must(w, 'time_update', { entryId: e, patch: { projectId: w.projectId } });
  must(w, 'time_submit', { period: '2026-06' });
  must(w, 'time_approve', { entryIds: [e] });
  ok(cancel());
  assert.deepEqual([status(w).billedMinor, status(w, B).billedMinor], [160000, 0]);
});

test('G1d a line whose given-back entry was deleted still counts', () => {
  const w = world(500000);
  const e = approvedEntry(w, 600);
  ok(bill(w));
  const line = w.store.db.prepare('SELECT document_id FROM document_line').get();
  must(w, 'billing_release_time', { invoiceId: line.document_id });
  must(w, 'settings_set', { key: 'time.reopen_approval', value: 'on' });
  must(w, 'time_reopen', { entryIds: [e], reason: 'doppelt' });
  must(w, 'time_delete', { entryId: e });
  assert.equal(status(w).billedMinor, 160000);
});

test('G2 a draft whose hours were given back is changed past the ceiling: said, and the sentence follows', () => {
  const w = world(100000);
  approvedEntry(w, 600);
  const b = bill(w); // cut to 1'000
  must(w, 'billing_release_time', { invoiceId: b.invoiceId });
  const read = () => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(b.invoiceId);
  const l = read();
  const u = must(w, 'update_document', { documentId: b.invoiceId, patch: { lines: [{ id: l.id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, discount: null }] } });
  const i = must(w, 'issue_invoice', { invoiceId: b.invoiceId });
  assert.equal(status(w).billedMinor, 160000);
  const said = (r) => (r.warnings ?? []).some((x) => x.code === 'past_ceiling');
  assert.deepEqual({ save: said(u), issue: said(i), note: u.warnings.some((x) => x.code === 'ceiling_note_differs') && i.warnings.some((x) => x.code === 'ceiling_note_differs') }, { save: true, issue: true, note: true });
});

const SENTENCE = "Kostendach CHF 1'000.00: CHF 600.00 nicht verrechnet";
function cutDraft() {
  const w = world(100000);
  approvedEntry(w, 600);
  const id = ok(bill(w)).invoiceId;
  const text = () => w.store.db.prepare('SELECT description FROM document_line WHERE document_id = ?').get(id).description;
  assert.ok(text().endsWith(SENTENCE));
  return { w, id, text };
}
const codes = (r) => (r.warnings ?? []).map((x) => x.code);

for (const way of ['undo', 'restore']) {
  test(`${way} of a currency change brings back the draft as it stood, sentence included`, () => {
    const { w, id, text } = cutDraft();
    const before = text();
    const eur = must(w, 'update_document', { documentId: id, patch: { currency: 'EUR' } });
    assert.ok(codes(eur).includes('ceiling_note_differs'));
    assert.deepEqual([status(w).billedMinor, status(w).billedElsewhere], [0, [{ currency: 'EUR', billedMinor: 100000 }]]);
    const h = must(w, 'document_history', { documentId: id });
    const r = way === 'undo' ? must(w, 'document_undo', { documentId: id, revisionId: h.undoable }) : must(w, 'document_restore', { documentId: id, revisionId: h.revisions.at(-1).revisionId });
    assert.equal(text(), before);
    assert.equal(codes(r).includes('ceiling_note_differs'), false);
    assert.equal(status(w).billedMinor, 100000);
    assert.equal(codes(must(w, 'issue_invoice', { invoiceId: id })).includes('ceiling_note_differs'), false);
  });
}

test('lines and another currency in one save: judged once, on what stands afterwards', () => {
  const { w, id } = cutDraft();
  const l = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(id);
  const r = must(w, 'update_document', { documentId: id, patch: { currency: 'EUR', lines: [{ id: l.id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, discount: null }] } });
  assert.equal(codes(r).includes('past_ceiling'), false);
  assert.equal(codes(r).filter((c) => c === 'ceiling_note_differs').length, 1);
});

test('a sentence somebody reworded is theirs: nothing is said', () => {
  const { w, id, text } = cutDraft();
  const l = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(id);
  const r = must(w, 'update_document', { documentId: id, patch: { lines: [{ id: l.id, description: 'Arbeit, Rest geschenkt', quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, discount: { amountMinor: 70000 } }] } });
  assert.equal(text(), 'Arbeit, Rest geschenkt');
  assert.equal(codes(r).includes('ceiling_note_differs'), false);
});

test('the sentence alone on its line, or between others, is still the engine\'s: said when it no longer fits', () => {
  for (const description of [SENTENCE, `${SENTENCE}\nDanke`, `Arbeit\n${SENTENCE}\nDanke`, `Arbeit\n ${SENTENCE} `, `Arbeit\r\n${SENTENCE}\r\nDanke`, `Arbeit, ${SENTENCE}. Danke`, SENTENCE.replaceAll(' ', '  '), `${SENTENCE.replace('600', '250')}, ${SENTENCE.replace('600', '350')}`]) {
    const { w, id } = cutDraft();
    const l = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(id);
    const save = (amountMinor) => must(w, 'update_document', { documentId: id, patch: { lines: [{ id: l.id, description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, discount: { amountMinor } }] } });
    assert.equal(codes(save(60000)).includes('ceiling_note_differs'), false);
    assert.ok(codes(save(70000)).includes('ceiling_note_differs'), description);
    assert.ok(codes(must(w, 'issue_invoice', { invoiceId: id })).includes('ceiling_note_differs'));
  }
});
