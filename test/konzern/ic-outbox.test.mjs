// A46 K3, the sender's side of the hand-over (US-A46.3, .4, .54, .81, .96, .98, .99, .100): an issued invoice or
// Gutschrift to a partner company lies in that company's inbox while `group.ic_mirror` is on, once, and nothing else
// changes in any book. Every company, contact and amount is invented; the IBAN is the published sample.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeContext } from '../../dist/core/context.js';
import { capabilityFor } from '../../dist/core/access/capability.js';
import { icOutboxSend } from '../../dist/core/intercompany/outbox.js';
import { call, seatPerson } from './fixture.mjs';
import { STUDIO, k2World, companyKey, hideFrom, setDepth, accountId, rowCount, auditLogCount } from './k2-fixture.mjs';
import { changesBy } from './two-workspace.mjs';

const studio = (w, company, verb, input = {}) => call(STUDIO(w.deps), verb, { workspaceId: company, ...input });
const must = (w, company, verb, input) => {
  const r = studio(w, company, verb, input);
  assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
};
const seat = (w, company, actor = 'studio') => makeContext(w.deps.store, { workspaceId: company, actor, clock: w.deps.clock, ids: w.deps.ids });

const link = (w, company, partner, contactId, key) =>
  call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: company, partnerCompanyId: partner, contactId, idempotencyKey: key });

const contact = (w, company, name, key) =>
  must(w, company, 'create_contact', {
    partyRole: 'customer',
    name,
    address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' },
    idempotencyKey: key,
  }).contact.id;

/** P sells to S, S is linked to the contact, the mirror is `mode`. */
function world({ mode = 'draft', linked = true, n = 3 } = {}) {
  const w = k2World({ n, depth: 'intercompany' });
  must(w, w.P, 'vat_seed_defaults', {});
  must(w, w.P, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must(w, w.P, 'set_creditor_profile', {
    creditorName: 'Muster Holding AG',
    address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  w.customer = contact(w, w.P, 'Muster Service GmbH', 'c-s');
  w.stranger = contact(w, w.P, 'Beispiel Garten GmbH', 'c-x');
  if (linked) assert.equal(link(w, w.P, w.S, w.customer, 'link').ok, true);
  if (mode !== 'off') companyKey(w.deps, w.P, 'group.ic_mirror', mode);
  return w;
}

let n = 0;
const draft = (w, contactId = w.customer) =>
  must(w, w.P, 'create_document', {
    type: 'invoice',
    contactId,
    currency: 'CHF',
    lines: [
      { description: 'Konzernleistung', unitPriceMinor: 100000, taxCode: 'UST81' },
      { description: 'Fachbuch', unitPriceMinor: 5000, taxCode: 'UST26' },
    ],
    idempotencyKey: `doc-${(n += 1)}`,
  }).document.id;
const issue = (w, id) => studio(w, w.P, 'issue_invoice', { workspaceId: w.P, invoiceId: id, idempotencyKey: `iss-${id}` });
const issued = (w, contactId) => {
  const id = draft(w, contactId);
  const r = issue(w, id);
  assert.equal(r.ok, true, JSON.stringify(r));
  return { id, answer: r };
};
const cancel = (w, id, key = `can-${id}`) => studio(w, w.P, 'transition_document', { documentId: id, to: 'cancelled', idempotencyKey: key });
const list = (w, company, direction, more = {}) => must(w, company, 'ic_mirror_status', { direction, ...more }).items;
const get = (w, company, direction, itemId, more = {}) => studio(w, company, 'ic_document_get', { direction, itemId, ...more });
const answer = (w, company, kind, itemId, payload) => icOutboxSend(seat(w, company), { kind, itemId, ...(payload ? { payload } : {}) });

test('US-A46.3: with the mirror on, an issued invoice lies in the partner inbox with lines, VAT, reference and PDF, and no other book changes', () => {
  const w = world();
  const id = draft(w);
  const { result, changes } = changesBy(w.deps, [w.S, w.H], () => issue(w, id));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(changes, [], 'nothing is written in the receiver or in a third member');
  assert.deepEqual([result.icMirror.state, result.icMirror.partnerCompanyId], ['sent', w.S]);
  const [item] = list(w, w.S, 'received');
  assert.deepEqual([item.itemId, item.kind, item.partnerCompanyId, item.state, item.currency, item.hasPdf], [result.icMirror.itemId, 'invoice', w.P, 'sent', 'CHF', true]);
  assert.equal(item.documentId, undefined, 'the id of the other book is not told');
  const read = get(w, w.S, 'received', item.itemId, { includePdf: true });
  assert.equal(read.ok, true, JSON.stringify(read));
  const d = read.document;
  assert.equal(JSON.stringify(read).includes(`"${id}"`), false, 'no internal document id leaves the sender');
  assert.equal(JSON.stringify(read).includes(`"${w.customer}"`), false, 'nor its contact id');
  assert.deepEqual(d.lines.map((l) => [l.description, l.lineTotalMinor, l.taxCode, l.rateBp]), [
    ['Konzernleistung', 100000, 'UST81', 810],
    ['Fachbuch', 5000, 'UST26', 260],
  ]);
  assert.deepEqual(d.vat, [
    { code: 'UST81', rateBp: 810, netMinor: 100000, taxMinor: 8100 },
    { code: 'UST26', rateBp: 260, netMinor: 5000, taxMinor: 130 },
  ]);
  assert.deepEqual([d.subtotalMinor, d.taxMinor, d.totalMinor], [105000, 8230, 113230]);
  // The reference is the one the sender's own payment part carries, to the character (US-A46.96).
  const own = must(w, w.P, 'get_document', { documentId: id, include: ['qr'] });
  const reference = w.deps.store.db.prepare('SELECT payload_json AS p FROM document_snapshot WHERE document_id = ?').get(id).p;
  assert.equal(d.payment.reference, JSON.parse(reference).bank.reference);
  assert.equal(d.payment.referenceType, 'QRR');
  assert.equal(d.number, own.document.number);
  assert.equal(Buffer.from(read.pdfBase64, 'base64').subarray(0, 5).toString(), '%PDF-');
});

test('off is the default and changes nothing: same answer without a word on the mirror, no item, no line in the change log', () => {
  const w = world({ mode: 'off' });
  const { answer: r, id } = issued(w);
  assert.equal('icMirror' in r, false);
  assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
  assert.equal(rowCount(w.deps, 'audit_log', "action = 'ic_send'"), 0);
  assert.equal(studio(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 's' }).reason, 'ic_mirror_off');
  assert.equal(cancel(w, id).ok, true);
});

test('an ordinary customer, and a company without a group, hear nothing of the mirror', () => {
  const w = world({ n: 4, members: 3 });
  const { answer: r, id } = issued(w, w.stranger);
  assert.equal('icMirror' in r, false);
  assert.equal(studio(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 's' }).error, 'unknown_partner');
  assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
});

test('a document is there once: by hand after the issue, twice by hand, with other keys', () => {
  const w = world({ linked: false });
  const { answer: r, id } = issued(w);
  assert.equal('icMirror' in r, false, 'the contact is not linked yet');
  assert.equal(link(w, w.P, w.S, w.customer, 'late').ok, true);
  const first = must(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 'a' });
  const audits = auditLogCount(w.deps, w.P);
  const second = must(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 'b' });
  assert.deepEqual([first.alreadySent, second.alreadySent, second.itemId], [false, true, first.itemId]);
  assert.deepEqual(must(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 'a' }), first, 'the same call answers the same');
  assert.equal(rowCount(w.deps, 'ic_outbox'), 1);
  assert.equal(auditLogCount(w.deps, w.P), audits, 'the second send changes nothing');
  const other = issued(w);
  const again = must(w, w.P, 'ic_document_send', { documentId: other.id, idempotencyKey: 'c' });
  assert.deepEqual([again.alreadySent, again.itemId], [true, other.answer.icMirror.itemId]);
  // The same document with another content is refused, never a second item and never an overwritten one.
  const forged = icOutboxSend(seat(w, w.P), { kind: 'invoice', to: w.S, subjectId: id, onDate: '2026-07-16', payload: { totalMinor: 1 }, pdf: null });
  assert.equal(forged.error, 'document_number_conflict');
  assert.equal(rowCount(w.deps, 'ic_outbox'), 2);
});

test('a draft is refused, another company\'s document is not there', () => {
  const w = world();
  const id = draft(w);
  assert.equal(studio(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 'd' }).error, 'invalid_state');
  issued(w);
  companyKey(w.deps, w.H, 'group.ic_mirror', 'draft');
  assert.equal(studio(w, w.H, 'ic_document_send', { documentId: id, idempotencyKey: 'd' }).error, 'not_found');
});

test('§H-TENANT: a third member sees no item in either direction, and each side only its own', () => {
  const w = world();
  const { answer: r } = issued(w);
  const itemId = r.icMirror.itemId;
  for (const direction of ['sent', 'received']) {
    assert.deepEqual(list(w, w.H, direction), []);
    assert.equal(get(w, w.H, direction, itemId).error, 'not_found');
  }
  assert.deepEqual(list(w, w.S, 'sent'), []);
  assert.deepEqual(list(w, w.P, 'received'), []);
  assert.equal(get(w, w.S, 'sent', itemId).error, 'not_found', 'the right asked for is the right of the side it is');
  assert.equal(get(w, w.P, 'received', itemId).error, 'not_found');
  assert.equal(list(w, w.P, 'sent')[0].itemId, itemId);
  for (const kind of ['cancel', 'reject', 'receipt_taken', 'receipt_booked']) assert.equal(answer(w, w.H, kind, itemId).error, 'not_found');
  assert.equal(answer(w, w.S, 'cancel', itemId).error, 'not_found', 'only the sender withdraws');
  assert.equal(answer(w, w.P, 'reject', itemId).error, 'not_found', 'only the receiver sends back');
});

test('US-A46.100: a cancel withdraws an item nobody took, in one step with the document', () => {
  const w = world();
  const { id, answer: r } = issued(w);
  const itemId = r.icMirror.itemId;
  const { result, changes } = changesBy(w.deps, [w.S, w.H], () => cancel(w, id));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(changes, []);
  assert.equal(list(w, w.S, 'received')[0].state, 'cancelled');
  assert.deepEqual(list(w, w.S, 'received', { state: 'sent' }), []);
  assert.deepEqual(get(w, w.S, 'received', itemId).history.map((h) => h.event), ['sent', 'cancel']);
  assert.equal(cancel(w, id, 'again').ok, false);
  assert.equal(rowCount(w.deps, 'ic_outbox'), 2);
});

test('US-A46.100: a cancel of an item the partner took or booked is refused as a whole; sent back, it goes through', () => {
  const w = world();
  for (const [kinds, state, wayOut] of [[['receipt_taken'], 'taken', 'partner_rejects'], [['receipt_taken', 'receipt_booked'], 'booked', 'issue_credit_note']]) {
    const { id, answer: r } = issued(w);
    for (const kind of kinds) assert.equal(answer(w, w.S, kind, r.icMirror.itemId).ok, true);
    const { result, changes } = changesBy(w.deps, [w.P, w.S], () => cancel(w, id));
    assert.deepEqual([result.error, result.state, result.wayOut], ['ic_item_taken', state, wayOut]);
    // A refused call may stand in the change log of the seat; no document, posting or item moved.
    assert.deepEqual(changes.filter((c) => !['audit_log', 'audit_head'].includes(c.table)), []);
  }
  const { id, answer: r } = issued(w);
  assert.equal(answer(w, w.S, 'receipt_taken', r.icMirror.itemId).ok, true);
  assert.equal(answer(w, w.S, 'reject', r.icMirror.itemId, { reason: 'Falscher Betrag' }).ok, true);
  assert.deepEqual(get(w, w.P, 'sent', r.icMirror.itemId).history.at(-1).reason, 'Falscher Betrag');
  const done = cancel(w, id);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(list(w, w.P, 'sent')[0].state, 'rejected', 'a sent back item needs no second answer');
});

test('the cancel rule holds with the mirror switched off again, and falls with the group', () => {
  const w = world();
  const a = issued(w);
  const b = issued(w);
  const c = issued(w);
  for (const x of [b, c]) assert.equal(answer(w, w.S, 'receipt_taken', x.answer.icMirror.itemId).ok, true);
  companyKey(w.deps, w.P, 'group.ic_mirror', 'off');
  assert.equal(cancel(w, a.id).ok, true);
  assert.equal(list(w, w.S, 'received').at(-1).state, 'cancelled');
  assert.equal(cancel(w, b.id).error, 'ic_item_taken');
  setDepth(w.deps, w.g, 'view', 'down');
  assert.equal(cancel(w, c.id).ok, true, 'without the exchange nothing holds the own cancel back');
});

test('US-A46.4: a Gutschrift goes with its invoice, and stays back when the partner never got it', () => {
  const w = world();
  const { id, answer: r } = issued(w);
  const credit = (invoiceId, key) => {
    const d = must(w, w.P, 'create_credit_note', { fromInvoiceId: invoiceId, idempotencyKey: `${key}-d` });
    return must(w, w.P, 'issue_credit_note', { creditNoteId: d.creditNoteId ?? d.document?.id ?? d.creditNote?.id, idempotencyKey: `${key}-i` });
  };
  const sent = credit(id, 'g1');
  assert.equal(sent.icMirror?.state, 'sent', JSON.stringify(sent));
  const read = get(w, w.S, 'received', sent.icMirror.itemId);
  assert.deepEqual([read.item.kind, read.document.credits.itemId], ['credit_note', r.icMirror.itemId]);
  assert.equal(JSON.stringify(read).includes(`"${id}"`), false);
  companyKey(w.deps, w.P, 'group.ic_mirror', 'off');
  const quiet = issued(w);
  // The helper's key is spoken for by the first switch on.
  must(w, w.P, 'settings_set', { key: 'group.ic_mirror', value: 'draft', idempotencyKey: 'on-again' });
  assert.deepEqual(credit(quiet.id, 'g2').icMirror, { state: 'not_sent', reason: 'original_not_sent' });
});

test('containers that come back: the Gutschrift issued at once says whether the partner got it too', () => {
  const w = world();
  let n = 0;
  const act = (verb, input) => must(w, w.P, verb, { ...input, idempotencyKey: `ct-${++n}` });
  act('settings_set', { key: 'containers.deposits', value: 'on' });
  act('settings_set', { key: 'containers.return_note', value: 'issue' });
  const crate = act('create_item', { name: 'Harass 24er', defaultUnitPriceMinor: 1200 }).item.id;
  const ware = act('create_item', { name: 'Birnensaft 3 dl', defaultUnitPriceMinor: 150 }).item.id;
  act('container_set', { itemId: crate, holds: [{ itemId: ware, qty: 24 }] });
  const bill = () => {
    const { document } = act('create_document', { type: 'invoice', contactId: w.customer, lines: [{ itemId: crate, description: 'Harass 24er', quantityMilli: 3000, unitPriceMinor: 1200, taxCode: 'none' }] });
    act('issue_invoice', { invoiceId: document.id });
  };
  const back = () => act('container_return', { contactId: w.customer, lines: [{ itemId: crate, qty: 3 }] }).creditNotes;
  bill();
  assert.deepEqual(back().map((c) => c.icMirror?.state), ['sent']);
  act('settings_set', { key: 'group.ic_mirror', value: 'off' });
  bill();
  assert.deepEqual(back().map((c) => 'icMirror' in c), [false]);
  bill();
  act('settings_set', { key: 'group.ic_mirror', value: 'draft' });
  assert.deepEqual(back().map((c) => c.icMirror), [{ state: 'not_sent', reason: 'original_not_sent' }]);
});

test('the mirror never holds up the own issue: a partner that left the group is a word in the answer', () => {
  const w = world();
  const gone = call(STUDIO(w.deps), 'group_member_set', { groupId: w.g, companyWorkspaceId: w.S, validTo: '2020-12-31', idempotencyKey: 'rm' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  const { answer: r, id } = issued(w);
  assert.deepEqual(r.icMirror, { state: 'not_sent', reason: 'unknown_partner' });
  assert.equal(studio(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 's' }).error, 'unknown_partner');
  assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
});

// --- the findings of the first critic (25.12.2026) --------------------------------------------------------------------

test('a backup of the sender and of the receiver restores with items between them, and says what it left out', () => {
  const w = world();
  const { answer: r } = issued(w);
  answer(w, w.S, 'receipt_taken', r.icMirror.itemId);
  const deps = { ...STUDIO(w.deps), backupDir: mkdtempSync(join(tmpdir(), 'till-ic-')) };
  for (const company of [w.P, w.S, w.H]) {
    const taken = call(deps, 'create_backup', { workspaceId: company, idempotencyKey: `b-${company}` });
    assert.equal(taken.ok, true, JSON.stringify(taken));
    assert.equal(taken.partnerItemsLeftOut, company === w.H ? undefined : 1);
    assert.equal(taken.manifest.tables?.ic_outbox, undefined);
    const back = call(deps, 'restore_backup', { source: taken.artifactRef, newWorkspaceName: `Kopie ${company}`, confirmed: true, idempotencyKey: `r-${company}` });
    assert.equal(back.ok, true, JSON.stringify(back).slice(0, 400));
    assert.deepEqual(list(w, back.workspaceId, 'sent').concat(list(w, back.workspaceId, 'received')), [], 'a copy is neither side of an item');
  }
  assert.equal(list(w, w.S, 'received')[0].state, 'taken', 'the companies themselves keep it');
  const saver = must(w, w.P, 'define_role', { name: 'Sicherung', capabilities: ['manage_data_export'], idempotencyKey: 'role-b' });
  seatPerson(w.deps, w.P, 'bea', 'bea@muster.example', saver.roleId);
  const hers = call({ ...deps, actor: 'bea' }, 'create_backup', { workspaceId: w.P, idempotencyKey: 'b-bea' });
  assert.deepEqual([hers.ok, hers.partnerItemsLeftOut], [true, undefined], 'not told to a seat that may not read them');
  const half = must(w, w.P, 'define_role', { name: 'Halb', capabilities: ['manage_data_export', 'read_sales'], idempotencyKey: 'role-h' });
  seatPerson(w.deps, w.P, 'leo', 'leo@muster.example', half.roleId);
  assert.equal(call({ ...deps, actor: 'leo' }, 'create_backup', { workspaceId: w.P, idempotencyKey: 'b-leo' }).partnerItemsLeftOut, undefined, 'nor to one that may read only the invoices');
});

test('after the erasure of the customer the sender reads the paper only as a person who may export', () => {
  const w = world();
  const { id, answer: r } = issued(w);
  const seller = must(w, w.P, 'define_role', { name: 'Verkauf', capabilities: ['read_sales', 'read_master_data'], idempotencyKey: 'role' });
  seatPerson(w.deps, w.P, 'vera', 'vera@muster.example', seller.roleId);
  assert.equal(cancel(w, id).ok, true);
  const read = (actor, more = {}) => call({ ...w.deps, actor }, 'ic_document_get', { workspaceId: w.P, direction: 'sent', itemId: r.icMirror.itemId, includePdf: true, ...more });
  assert.equal(read('vera').ok, true, 'before the erasure');
  const erased = must(w, w.P, 'contacts_anonymise', { contactId: w.customer, confirmed: true, reason: 'Löschbegehren', idempotencyKey: 'er' });
  assert.match(JSON.stringify(erased), /"rows":1,"reason":"issued_document_handed_to_a_partner_company/, JSON.stringify(erased).slice(0, 900));
  for (const actor of ['vera', 'agent']) assert.deepEqual([read(actor).error, read(actor).reason], ['permission_denied', 'contact_erased'], actor);
  assert.equal(read('vera', { includePdf: false }).ok, true, 'the figures stay readable, as in the list of documents');
  assert.equal(read('studio').ok, true);
});

const line = (more) => ({ description: 'Teil', quantityMilli: 1000, unitPriceMinor: 104, taxCode: 'UST81', ...more });
const issueLines = (w, lines, more = {}) => {
  const id = must(w, w.P, 'create_document', { type: 'invoice', contactId: w.customer, currency: 'CHF', lines, ...more, idempotencyKey: `l-${(n += 1)}` }).document.id;
  const r = issue(w, id);
  assert.equal(r.icMirror?.state, 'sent', JSON.stringify(r));
  return { id, itemId: r.icMirror.itemId, document: get(w, w.S, 'received', r.icMirror.itemId).document };
};
const sums = (d) => [d.vat.reduce((a, v) => a + v.netMinor, 0), d.vat.reduce((a, v) => a + v.taxMinor, 0)];

test('VAT per code is what was booked: the last part credit carries the rate\'s last Rappen', () => {
  const w = world();
  const { id, document } = issueLines(w, [line({ quantityMilli: 3000 })]);
  assert.deepEqual(document.vat, [{ code: 'UST81', rateBp: 810, netMinor: 312, taxMinor: 25 }]);
  assert.equal(document.lines[0].taxMinor, undefined, 'no line claims a tax nothing booked');
  const taxes = [];
  for (const k of [1, 2, 3]) {
    const d = must(w, w.P, 'create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], idempotencyKey: `c${k}` });
    const credit = d.creditNoteId ?? d.document?.id ?? d.creditNote?.id;
    const r = must(w, w.P, 'issue_credit_note', { creditNoteId: credit, idempotencyKey: `ci${k}` });
    const read = get(w, w.S, 'received', r.icMirror.itemId).document;
    assert.deepEqual(sums(read), [read.subtotalMinor, read.taxMinor]);
    taxes.push(read.vat[0].taxMinor);
    const ledger = w.deps.store.db.prepare('SELECT SUM(ABS(l.tax_amount_minor)) AS t FROM journal_line l JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ?').get(credit).t;
    assert.equal(read.vat[0].taxMinor, ledger, `part ${k} against the ledger`);
  }
  assert.equal(taxes.reduce((a, b) => a + b, 0), 25);
});

const perCode = (w, documentId) =>
  w.deps.store.db
    .prepare(`SELECT l.tax_code AS code, -SUM(l.tax_base_minor) AS net, -SUM(l.tax_amount_minor) AS tax FROM journal_line l JOIN document d ON d.posted_entry_id = l.entry_id
               WHERE d.id = ? AND l.tax_code IS NOT NULL GROUP BY l.tax_code ORDER BY l.tax_code`)
    .all(documentId);
const creditLines = (w, invoiceId, lines, key) => {
  const d = must(w, w.P, 'create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines, idempotencyKey: `${key}-d` });
  const credit = d.creditNoteId ?? d.document?.id ?? d.creditNote?.id;
  const r = must(w, w.P, 'issue_credit_note', { creditNoteId: credit, idempotencyKey: `${key}-i` });
  return { credit, read: get(w, w.S, 'received', r.icMirror.itemId).document };
};

test('two codes of one rate: the closing Rappen stands under the code that booked it', () => {
  const w = world();
  must(w, w.P, 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'reg' });
  must(w, w.P, 'vat_code_upsert', { code: 'EIGEN81', kind: 'output', rateBp: 810, formLine: '303', label: 'Eigener Satz', idempotencyKey: 'own' });
  const { id } = issueLines(w, [line({ unitPriceMinor: 6000 }), line({ unitPriceMinor: 6000 }), line({ unitPriceMinor: 10000, taxCode: 'EIGEN81' }), line({ quantityMilli: 3000 })]);
  for (const k of [1, 2, 3]) creditLines(w, id, [{ position: 4, quantityMilli: 1000 }], `t${k}`);
  const { credit, read } = creditLines(w, id, [1, 2, 3].map((position) => ({ position, quantityMilli: 1000 })), 't4');
  const said = read.vat.map((v) => ({ code: v.code, net: v.netMinor, tax: v.taxMinor })).sort((a, b) => (a.code < b.code ? -1 : 1));
  assert.deepEqual(said, perCode(w, credit));
  assert.deepEqual(sums(read), [read.subtotalMinor, read.taxMinor]);
});

test('a closing Rappen of a rate the credit has no line of keeps its code', () => {
  const w = world();
  const { id } = issueLines(w, [line({ unitPriceMinor: 10000 }), line({ quantityMilli: 7000, taxCode: 'UST26' })]);
  for (let k = 1; k <= 7; k += 1) creditLines(w, id, [{ position: 2, quantityMilli: 1000 }], `s${k}`);
  const { credit, read } = creditLines(w, id, [{ position: 1, quantityMilli: 1000 }], 's8');
  assert.ok(read.vat.every((v) => v.code !== null), JSON.stringify(read.vat));
  const said = read.vat.map((v) => ({ code: v.code, net: v.netMinor, tax: v.taxMinor })).sort((a, b) => (a.code < b.code ? -1 : 1));
  assert.deepEqual(said, perCode(w, credit).filter((r) => r.net !== 0 || r.tax !== 0));
  assert.deepEqual(sums(read), [read.subtotalMinor, read.taxMinor]);
});

test('one code at two rates stays two rows: the old rate of an earlier supply beside today\'s', () => {
  const w = world();
  const { id, document } = issueLines(w, [line({ unitPriceMinor: 10000, supplyDate: '2023-12-15' }), line({ unitPriceMinor: 10000 })]);
  assert.deepEqual(document.vat.map((v) => [v.code, v.rateBp, v.netMinor, v.taxMinor]).sort(), [['UST81', 770, 10000, 770], ['UST81', 810, 10000, 810]]);
  assert.deepEqual(perCode(w, id), [{ code: 'UST81', net: -20000, tax: -1580 }]);
});

test('the paper of an erased customer is sent to nobody any more, its credit note by a person who may export', () => {
  const w = world({ mode: 'off' });
  const { id } = issued(w);
  must(w, w.P, 'record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 113230, intent: 'post_payment', bankAccountId: accountId(w.deps, w.P, '1020'), allocations: [{ targetKind: 'document', targetId: id, amountMinor: 113230 }], idempotencyKey: 'pay' });
  must(w, w.P, 'contacts_anonymise', { contactId: w.customer, confirmed: true, reason: 'Löschbegehren', idempotencyKey: 'er' });
  assert.deepEqual([link(w, w.P, w.H, w.customer, 'le').error, link(w, w.P, w.S, w.customer, 'la').unchanged, link(w, w.P, w.S, null, 'ln').ok, link(w, w.P, w.S, w.customer, 'lb').ok], ['contact_erased', true, true, true], 'no new link to it; the one that stood can go and come back');
  companyKey(w.deps, w.P, 'group.ic_mirror', 'draft');
  const seller = must(w, w.P, 'define_role', { name: 'Verkauf', capabilities: ['read_sales', 'read_master_data', 'issue'], idempotencyKey: 'role' });
  seatPerson(w.deps, w.P, 'vera', 'vera@muster.example', seller.roleId);
  const hers = call({ ...w.deps, actor: 'vera' }, 'ic_document_send', { workspaceId: w.P, documentId: id, idempotencyKey: 'v' });
  assert.deepEqual([hers.error, studio(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 's' }).error], ['contact_erased', 'contact_erased'], JSON.stringify(hers));
  assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
});

test('a credit note the seller could not hand over after the erasure is handed over by a person who may export', () => {
  const w = world();
  const { id } = issued(w);
  const paid = must(w, w.P, 'record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 113230, intent: 'post_payment', bankAccountId: accountId(w.deps, w.P, '1020'), allocations: [{ targetKind: 'document', targetId: id, amountMinor: 113230 }], idempotencyKey: 'pay' });
  must(w, w.P, 'contacts_anonymise', { contactId: w.customer, confirmed: true, reason: 'Löschbegehren', idempotencyKey: 'er' });
  must(w, w.P, 'reverse_payment', { paymentId: paid.payment?.id ?? paid.paymentId, intent: 'reverse_payment', reason: 'Rücklast', date: '2026-07-16', idempotencyKey: 'rv' });
  const seller = must(w, w.P, 'define_role', { name: 'Verkauf', capabilities: ['read_sales', 'read_master_data', 'issue', 'post'], idempotencyKey: 'role' });
  seatPerson(w.deps, w.P, 'vera', 'vera@muster.example', seller.roleId);
  const note = must(w, w.P, 'create_credit_note', { fromInvoiceId: id, idempotencyKey: 'cn' });
  const creditNoteId = note.creditNoteId ?? note.document?.id ?? note.creditNote?.id;
  const hers = call({ ...w.deps, actor: 'vera' }, 'issue_credit_note', { workspaceId: w.P, creditNoteId, idempotencyKey: 'icn' });
  assert.deepEqual(hers.icMirror, { state: 'not_sent', reason: 'permission_denied' }, JSON.stringify(hers));
  assert.equal(call({ ...w.deps, actor: 'vera' }, 'ic_document_send', { workspaceId: w.P, documentId: creditNoteId, idempotencyKey: 'v' }).error, 'permission_denied');
  must(w, w.P, 'ic_document_send', { documentId: creditNoteId, idempotencyKey: 's' });
  assert.deepEqual(list(w, w.S, 'received').map((i) => i.kind), ['credit_note', 'invoice']);
});

test('a rule does not hand a document over by itself', () => {
  const w = world();
  const rule = studio(w, w.P, 'create_automation_rule', { name: 'neu', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'ic_document_send', inputTemplate: {} }, idempotencyKey: 'rule' });
  assert.deepEqual([rule.ok, rule.error], [false, 'action_not_automatable'], JSON.stringify(rule));
});

test('uncoded and untaxed lines stand beside the taxed ones, and add up', () => {
  const w = world();
  const { document: d } = issueLines(w, [line({ unitPriceMinor: 10000 }), line({ unitPriceMinor: 500, taxCode: 'EXPORT0' }), line({ unitPriceMinor: 50, taxCode: null })]);
  assert.deepEqual(sums(d), [d.subtotalMinor, d.taxMinor]);
  assert.deepEqual(d.vat.map((v) => [v.code, v.netMinor, v.taxMinor]).sort(), [['EXPORT0', 500, 0], ['UST81', 10000, 810], [null, 50, 0]].sort());
});

test('a discount is told, prices and currency arrive as on the paper', () => {
  const w = world();
  const { document: d } = issueLines(w, [line({ quantityMilli: 2000, unitPriceMinor: 10003, discount: { percentBp: 1000 } }), line({ taxCode: 'UST26', unitPriceMinor: 333 })]);
  const [first] = d.lines;
  assert.equal(first.unitPriceMinor, 10003);
  assert.equal((first.unitPriceMinor * first.quantityMilli) / 1000 - (first.discount?.discountMinor ?? 0), first.lineTotalMinor, JSON.stringify(first));
  assert.equal(first.lineTotalMinor, 18005);
  assert.deepEqual(sums(d), [d.subtotalMinor, d.taxMinor]);
});

test('a cancelled Gutschrift withdraws its item too', () => {
  const w = world();
  const { id } = issueLines(w, [line({ quantityMilli: 3000 })]);
  const d = must(w, w.P, 'create_credit_note', { fromInvoiceId: id, idempotencyKey: 'gc' });
  const credit = d.creditNoteId ?? d.document?.id ?? d.creditNote?.id;
  const sent = must(w, w.P, 'issue_credit_note', { creditNoteId: credit, idempotencyKey: 'gi' });
  assert.equal(cancel(w, credit).ok, true);
  assert.equal(get(w, w.S, 'received', sent.icMirror.itemId).item.state, 'cancelled');
});

test('an answer is accepted only from the states of the table, and one already given is answered with itself', () => {
  const w = world();
  const fresh = () => issued(w).answer.icMirror.itemId;
  const state = (itemId) => get(w, w.P, 'sent', itemId).item.state;
  const a = fresh();
  assert.equal(answer(w, w.S, 'receipt_booked', a).error, 'already_closed', 'nothing is booked that was not taken');
  assert.equal(answer(w, w.P, 'cancel', a).ok, true);
  for (const kind of ['receipt_taken', 'receipt_booked', 'reject']) assert.equal(answer(w, w.S, kind, a).error, 'already_closed', kind);
  assert.equal(state(a), 'cancelled');
  const b = fresh();
  assert.equal(answer(w, w.S, 'receipt_taken', b).ok, true);
  assert.equal(answer(w, w.P, 'cancel', b).error, 'already_closed', 'a taken item is not withdrawn');
  assert.equal(answer(w, w.S, 'receipt_booked', b).ok, true);
  assert.equal(answer(w, w.S, 'reject', b).error, 'already_booked');
  assert.equal(answer(w, w.P, 'cancel', b).error, 'already_booked');
  assert.deepEqual([answer(w, w.S, 'receipt_taken', b).created, state(b)], [false, 'booked']);
  const c = fresh();
  assert.equal(answer(w, w.S, 'reject', c, { reason: 'Doppelt' }).ok, true);
  assert.equal(answer(w, w.S, 'receipt_taken', c).error, 'already_closed');
  for (const kind of ['receipt_taken', 'receipt_booked']) assert.equal(answer(w, w.P, kind, fresh()).error, 'not_found', 'the sender never answers for the receiver');
});

test('the writer checks the grant of exchange itself, and a cursor of the other side is not there', () => {
  const w = world();
  const itemId = issued(w).answer.icMirror.itemId;
  const send = (to, onDate = '2026-07-16') => icOutboxSend(seat(w, w.P), { kind: 'invoice', to, subjectId: 'doc-x', onDate, payload: {}, pdf: null });
  assert.equal(send(w.H).error, 'unknown_partner', 'a member without a partner row');
  assert.equal(send('ws-none').error, 'unknown_partner');
  assert.equal(studio(w, w.H, 'ic_mirror_status', { direction: 'received', before: itemId }).error, 'not_found');
  assert.equal(studio(w, w.S, 'ic_mirror_status', { direction: 'sent', before: itemId }).error, 'not_found');
  assert.equal(call(STUDIO(w.deps), 'group_member_set', { groupId: w.g, companyWorkspaceId: w.S, validTo: '2020-12-31', idempotencyKey: 'out' }).ok, true);
  assert.equal(send(w.S).error, 'unknown_partner', 'a partner that left');
});

test('an archived or a merged contact stands for nobody', () => {
  const w = world({ linked: false });
  const old = contact(w, w.P, 'Alt AG', 'c-old');
  must(w, w.P, 'archive_contact', { contactId: old, idempotencyKey: 'arch' });
  assert.equal(link(w, w.P, w.S, old, 'a1').error, 'not_found');
  const gone = contact(w, w.P, 'Doppel AG', 'c-dup');
  must(w, w.P, 'contacts_merge', { sourceId: gone, targetId: w.customer, idempotencyKey: 'mm' });
  assert.equal(link(w, w.P, w.S, gone, 'a2').error, 'not_found');
});

test('one door: only the sales side and the Belegeingang call the writer of the hand-over', () => {
  const src = fileURLToPath(new URL('../../src', import.meta.url));
  const callers = readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.ts') && readFileSync(join(src, f), 'utf8').includes('icOutboxSend(')).sort();
  assert.deepEqual(callers, ['core/intercompany/outbox.ts', 'core/purchase/capture.ts', 'core/purchase/icInbox.ts', 'core/purchase/icTake.ts', 'core/sales/icMirror.ts']);
});

test('the hand-over is append-only and names two different companies', () => {
  const w = world();
  issued(w);
  const db = w.deps.store.db;
  assert.throws(() => db.prepare("UPDATE ic_outbox SET payload_json = '{}'").run(), /append_only/);
  assert.throws(() => db.prepare('DELETE FROM ic_outbox').run(), /append_only/);
});

test('rights: sending is the right to issue; each direction asks for its own reading right', () => {
  const w = world();
  const { id, answer: r } = issued(w);
  hideFrom(w.deps, w.P, 'mia', 'mia@muster.example');
  const mia = (verb, input) => call({ ...w.deps, actor: 'mia' }, verb, { workspaceId: w.P, ...input });
  assert.equal(mia('ic_document_send', { documentId: id, idempotencyKey: 'm' }).error, 'permission_denied');
  for (const direction of ['sent', 'received']) assert.equal(mia('ic_mirror_status', { direction }).error, 'permission_denied');
  assert.equal(mia('ic_document_get', { direction: 'sent', itemId: r.icMirror.itemId }).error, 'permission_denied');
  const barred = makeContext(w.deps.store, { workspaceId: w.P, actor: 'mia', clock: w.deps.clock, ids: w.deps.ids, capabilities: { assert: (c) => (capabilityFor(w.deps.store, w.P, 'mia', c) ? { ok: true } : { ok: false, error: 'permission_denied' }) } });
  assert.equal(icOutboxSend(barred, { kind: 'cancel', itemId: r.icMirror.itemId }).error, 'permission_denied');
});

test('US-A46.81: one contact stands for one partner; null clears it; a foreign or unknown contact is refused; the id is never told', () => {
  const w = world({ linked: false });
  const set = link(w, w.P, w.S, w.customer, 'l1');
  assert.equal(set.partner.contactLinked, true, JSON.stringify(set));
  assert.equal(JSON.stringify(set).includes(`"${w.customer}"`), false);
  assert.equal(link(w, w.P, w.S, w.customer, 'l1b').unchanged, true);
  assert.equal(link(w, w.P, w.H, w.customer, 'l2').reason, 'contact_of_another_partner');
  const foreign = contact(w, w.S, 'Muster Holding AG', 'c-p');
  assert.deepEqual([link(w, w.P, w.H, foreign, 'l3').error, link(w, w.P, w.H, 'contact_none', 'l4').error], ['not_found', 'not_found']);
  // Another field keeps the contact, null clears it.
  const kept = call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: w.P, partnerCompanyId: w.S, defaultExpenseAccount: '6500', idempotencyKey: 'l5' });
  assert.equal(kept.partner.contactLinked, true);
  assert.equal(link(w, w.P, w.S, null, 'l6').partner.contactLinked, false);
  assert.equal(link(w, w.P, w.H, w.customer, 'l7').ok, true);
});

test('a merged contact: the invoice of the one merged away still finds the partner, two partners on one contact are never guessed', () => {
  const w = world({ linked: false });
  const twin = contact(w, w.P, 'Muster Service', 'c-t');
  assert.equal(link(w, w.P, w.S, w.customer, 'm1').ok, true);
  assert.equal(link(w, w.P, w.H, twin, 'm2').ok, true);
  const { id } = issued(w, twin);
  assert.equal(list(w, w.H, 'received').length, 1);
  must(w, w.P, 'contacts_merge', { sourceId: twin, targetId: w.customer, idempotencyKey: 'mrg' });
  assert.equal(must(w, w.P, 'ic_document_send', { documentId: id, idempotencyKey: 'x' }).alreadySent, true, 'what was sent stays where it went');
  const { answer: r } = issued(w);
  assert.deepEqual(r.icMirror, { state: 'not_sent', reason: 'ambiguous_partner' });
  assert.equal(link(w, w.P, w.H, null, 'm3').ok, true);
  assert.equal(issued(w).answer.icMirror.partnerCompanyId, w.S);
});

test('the lists page and filter', () => {
  const w = world();
  const ids = [issued(w), issued(w), issued(w)].map((x) => x.answer.icMirror.itemId);
  const first = must(w, w.S, 'ic_mirror_status', { direction: 'received', limit: 2 });
  assert.deepEqual(first.items.map((i) => i.itemId), [ids[2], ids[1]]);
  const second = must(w, w.S, 'ic_mirror_status', { direction: 'received', limit: 2, before: first.nextBefore });
  assert.deepEqual([second.items.map((i) => i.itemId), second.nextBefore], [[ids[0]], null]);
  assert.equal(studio(w, w.S, 'ic_mirror_status', { direction: 'received', state: 'lost' }).error, 'invalid_input');
  assert.equal(studio(w, w.S, 'ic_mirror_status', {}).ok, false);
});

test('US-C00.9: an erasure names the hand-over that still says the name, on both sides and for nobody else', () => {
  const w = world({ linked: false });
  assert.equal(link(w, w.P, w.S, w.customer, 'lp').ok, true);
  const inP = contact(w, w.P, 'Zwetschga Erfundena', 'e1');
  const inS = contact(w, w.S, 'Quittinus Erfunden', 'e2');
  const inH = contact(w, w.H, 'Quittinus Erfunden', 'e3');
  const id = must(w, w.P, 'create_document', { type: 'invoice', contactId: w.customer, currency: 'CHF', lines: [{ description: 'Beratung von Zwetschga Erfundena', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: 'd-name' }).document.id;
  const itemId = issue(w, id).icMirror.itemId;
  must(w, w.S, 'ic_document_reject', { itemId, reason: 'Gehört Quittinus Erfunden, nicht uns', idempotencyKey: 'rej' });
  const erase = (company, contactId) => must(w, company, 'contacts_anonymise', { contactId, idempotencyKey: `er-${contactId}` }).nameLeft.filter((l) => l.table === 'ic_outbox');
  const left = [{ table: 'ic_outbox', columns: ['payload_json'], rows: 1, reason: 'OR958f' }];
  assert.deepEqual(erase(w.H, inH), [], 'a third company never hears of it');
  assert.deepEqual([erase(w.P, inP), erase(w.S, inS)], [left, left]);
});
