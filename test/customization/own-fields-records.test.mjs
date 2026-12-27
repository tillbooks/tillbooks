/**
 * G00 US-G00.10: own fields on a record that is being created. What must BITE: record and values are one write; a start
 * value stands on every way a record comes to be; a wrong value stores no record; an empty compulsory field is named and,
 * under `stop`, holds back what a person or an agent asks for and nothing TILL makes by itself. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createDocument } from '../../dist/core/sales/document.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k${++n}`;

/** A book of its own, or with `beside` a second book in the same store as that one. */
function book(beside) {
  const deps = beside?.deps ?? { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = beside === undefined ? mintWorkspace(deps) : mintWorkspace(deps, 'Nachbar Beispiel GmbH', key());
  const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r)}`);
    return r;
  };
  const field = (entityKind, name, more = {}) => must('define_field', { entityKind, labelI18n: { 'de-CH': name }, type: 'text', idempotencyKey: key(), ...more }).fieldDef;
  const values = (entityKind, entityId) => Object.fromEntries(must('list_field_values', { entityKind, entityId }).values.map((v) => [v.key, v.value]));
  const missing = (r) => (r.ownFieldsMissing ?? []).map((f) => f.key);
  const contact = (more = {}) => run('create_contact', { partyRole: 'customer', name: 'Muster Holzbau AG', address: { country: 'CH' }, idempotencyKey: key(), ...more });
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const stop = () => must('settings_set', { key: 'customization.required_missing', value: 'stop', idempotencyKey: key() });
  return { deps, workspaceId, run, must, field, values, missing, contact, count, stop };
}

const branche = { type: 'select', options: ['Holzbau', 'Innenausbau'], required: true };

test('a contact is stored with its own fields, and begins with the start values', () => {
  const b = book();
  b.field('contact', 'Branche', branche);
  b.field('contact', 'Rabattgruppe', { defaultValue: 'Standard' });
  b.field('contact', 'Ladeadresse');
  const made = b.contact({ customFields: { branche: 'Holzbau' } });
  assert.deepEqual(b.values('contact', made.contact.id), { branche: 'Holzbau', rabattgruppe: 'Standard' });
  assert.equal('ownFieldsMissing' in made, false);
  // Null says: leave it empty, also over a start value.
  assert.deepEqual(b.values('contact', b.contact({ customFields: { branche: 'Holzbau', rabattgruppe: null } }).contact.id), { branche: 'Holzbau' });
});

test('an empty compulsory field is stored and named, until it is filled; emptying it names it again', () => {
  const b = book();
  b.field('contact', 'Branche', branche);
  b.field('contact', 'Newsletter', { type: 'bool', required: true });
  const made = b.contact();
  assert.deepEqual(made.ownFieldsMissing, [{ key: 'branche', labelI18n: { 'de-CH': 'Branche', en: 'Branche' } }], 'a box that is not ticked says no');
  const id = made.contact.id;
  const read = () => b.missing(b.must('list_field_values', { entityKind: 'contact', entityId: id }));
  const set = (value) => b.run('set_field_value', { entityKind: 'contact', entityId: id, fieldKey: 'branche', value, idempotencyKey: key() });
  assert.deepEqual(read(), ['branche']);
  assert.equal(set('Holzbau').ok, true);
  assert.deepEqual(read(), []);
  assert.equal(set(null).ok, true);
  assert.deepEqual(read(), ['branche']);
  assert.equal(set('Holzbau').ok, true);
  b.stop();
  assert.equal(set(null).error, 'value_required');
});

test('a value of the wrong shape, or of a field nobody defined, stores no record', () => {
  const b = book();
  b.field('contact', 'Branche', branche);
  const draft = b.field('contact', 'Region');
  b.must('archive_field', { fieldDefId: draft.fieldDefId, idempotencyKey: key() });
  const before = [b.count('contact'), b.count('custom_field_value')];
  for (const [customFields, error] of [[{ branche: 'Metallbau' }, 'invalid_value'], [{ brnche: 'Holzbau' }, 'not_found'], [{ region: 'Nord' }, 'not_found'], [{ branche: ['Holzbau'] }, 'invalid_value']]) {
    assert.equal(b.contact({ customFields }).error, error, JSON.stringify(customFields));
  }
  assert.deepEqual([b.count('contact'), b.count('custom_field_value')], before);
});

test('the same call again answers the first record, whatever became compulsory since', () => {
  const b = book();
  b.stop();
  const idempotencyKey = key();
  const first = b.contact({ idempotencyKey });
  b.field('contact', 'Branche', branche);
  assert.equal(b.contact({ idempotencyKey }).contact.id, first.contact.id);
  assert.equal(b.contact().error, 'own_fields_missing');
});

test('stop: a contact, a project and a bill wait for the field, and an import names it', () => {
  const b = book();
  const customer = b.contact().contact.id;
  for (const kind of ['contact', 'project', 'vendor_bill']) b.field(kind, 'Branche', branche);
  b.stop();
  const before = ['contact', 'project', 'vendor_bill'].map(b.count);
  const refused = b.contact();
  assert.deepEqual([refused.error, refused.fields.map((f) => f.key)], ['own_fields_missing', ['branche']]);
  assert.equal(b.run('project_create', { name: 'Umbau Probehaus', contactId: customer, idempotencyKey: key() }).error, 'own_fields_missing');
  const bill = { vendorId: customer, billDate: '2026-03-02', amountMinor: 10000, idempotencyKey: key() };
  assert.equal(b.run('create_vendor_bill', bill).error, 'own_fields_missing');
  assert.equal(b.run('record_expense', { ...bill, idempotencyKey: key() }).error, 'own_fields_missing');
  const imported = b.run('contacts_import', { rows: [{ name: 'Beispiel Furniere GmbH' }], idempotencyKey: key() });
  assert.deepEqual([imported.error, imported.detail, imported.fields?.[0].key], ['invalid_import_format', 'own_fields_missing', 'branche']);
  assert.deepEqual(['contact', 'project', 'vendor_bill'].map(b.count), before);
  assert.equal(b.run('project_create', { name: 'Umbau Probehaus', contactId: customer, customFields: { branche: 'Holzbau' }, idempotencyKey: key() }).ok, true);
});

test('stop: an offer is drafted without the field and does not go out without it', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('document', 'Baustelle', { required: true });
  b.stop();
  const made = b.must('create_document', { type: 'invoice', contactId: customer, lines: [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 10000 }], idempotencyKey: key() });
  assert.deepEqual(b.missing(made), ['baustelle']);
  const id = made.document.id;
  const issue = () => b.run('issue_invoice', { invoiceId: id, idempotencyKey: key() });
  assert.equal(issue().error, 'own_fields_missing');
  const shown = () => b.must('issue_preview', { documentId: id });
  assert.deepEqual([shown().issuable, shown().refusals[0].error], [false, 'own_fields_missing'], 'the preview says what the issue will say');
  assert.equal(b.run('transition_document', { documentId: id, to: 'issued', idempotencyKey: key() }).error, 'own_fields_missing');
  assert.equal(b.deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id).status, 'draft');
  b.must('set_field_value', { entityKind: 'document', entityId: id, fieldKey: 'baustelle', value: 'Lindenhof', idempotencyKey: key() });
  assert.ok(!shown().refusals.some((r) => r.error === 'own_fields_missing'));
  assert.notEqual(issue().error, 'own_fields_missing');
});

test('what TILL makes by itself never waits: it is stored and named', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('document', 'Baustelle', { required: true });
  b.field('document', 'Kanal', { defaultValue: 'Laden' });
  b.stop();
  const made = createDocument(makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'studio', clock: b.deps.clock, ids: b.deps.ids }), { type: 'invoice', contactId: customer, lines: [], idempotencyKey: key() });
  assert.deepEqual([made.ok, b.missing(made)], [true, ['baustelle']]);
  assert.deepEqual(b.values('document', made.document.id), { kanal: 'Laden' });
});

test('an order made from an offer keeps what the offer says', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('document', 'Baustelle', { required: true });
  b.field('document', 'Kanal', { defaultValue: 'Laden' });
  const lines = [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 10000 }];
  const offer = b.must('create_document', { type: 'quote', contactId: customer, lines, customFields: { baustelle: 'Lindenhof', kanal: null }, idempotencyKey: key() }).document.id;
  b.deps.store.db.prepare("UPDATE document SET status = 'accepted' WHERE id = ?").run(offer);
  const order = b.must('convert_document', { documentId: offer, toType: 'order', idempotencyKey: key() }).document.id;
  assert.deepEqual(b.values('document', order), { baustelle: 'Lindenhof' }, 'what the offer left empty does not come back');
  assert.deepEqual(b.values('document', offer), { baustelle: 'Lindenhof' });
});

test('a draft project that only began with start values can be deleted; one somebody typed in cannot', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('project', 'Objektart', { defaultValue: 'Neubau' });
  b.field('project', 'Region');
  const make = (more) => b.must('project_create', { name: 'Umbau Probehaus', contactId: customer, ...more, idempotencyKey: key() }).project.id;
  const [a, changed, typed] = [make(), make(), make({ customFields: { region: 'Ost' } })];
  b.must('set_field_value', { entityKind: 'project', entityId: changed, fieldKey: 'objektart', value: 'Umbau', idempotencyKey: key() });
  for (const id of [changed, typed]) assert.equal(b.run('project_delete', { projectId: id, idempotencyKey: key() }).error, 'project_referenced');
  b.must('project_delete', { projectId: a, idempotencyKey: key() });
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_value WHERE entity_id = ?').get(a).n, 0);
});

const LINES = [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 10000 }];

test('a new version, a copy of a document and a copy of a project say what the first one says, and name what it lacks', () => {
  const b = book();
  const customer = b.contact().contact.id;
  for (const kind of ['document', 'project']) {
    b.field(kind, 'Baustelle', { required: true });
    b.field(kind, 'Kanal', { defaultValue: 'Laden' });
    b.field(kind, 'Region');
  }
  const customFields = { baustelle: 'Lindenhof', kanal: 'Netz' };
  const offer = b.must('create_document', { type: 'quote', contactId: customer, lines: LINES, customFields, idempotencyKey: key() }).document.id;
  const bare = b.must('create_document', { type: 'quote', contactId: customer, lines: LINES, idempotencyKey: key() }).document.id;
  const project = b.must('project_create', { name: 'Probehaus', contactId: customer, customFields, idempotencyKey: key() }).project.id;
  const idOf = (r) => (r.document ?? r.quote ?? r.project).id;
  const copy = b.must('duplicate_document', { documentId: offer, idempotencyKey: key() });
  assert.deepEqual([b.values('document', idOf(copy)), b.missing(copy)], [customFields, []]);
  const twin = b.must('project_duplicate', { projectId: project, idempotencyKey: key() });
  assert.deepEqual([b.values('project', idOf(twin)), b.missing(twin)], [customFields, []]);
  assert.deepEqual(b.missing(b.must('duplicate_document', { documentId: bare, idempotencyKey: key() })), ['baustelle']);
  const empty = b.must('project_create', { name: 'Leer', contactId: customer, idempotencyKey: key() }).project.id;
  assert.deepEqual(b.missing(b.must('project_duplicate', { projectId: empty, idempotencyKey: key() })), ['baustelle']);
  b.deps.store.db.prepare("UPDATE document SET status = 'sent' WHERE id IN (?, ?)").run(offer, bare);
  const next = b.must('quotes_revise', { quoteId: offer, idempotencyKey: key() });
  assert.deepEqual([b.values('document', idOf(next)), b.missing(next)], [customFields, []]);
  const nextBare = b.must('quotes_revise', { quoteId: bare, idempotencyKey: key() });
  assert.deepEqual(b.missing(nextBare), ['baustelle']);
});

test('of a value the field no longer offers a copy takes nothing, of several choices the ones still offered', () => {
  const b = book();
  const customer = b.contact().contact.id;
  const options = ['Ost', 'West'];
  const region = b.field('document', 'Region', { type: 'select', options });
  const routes = b.field('document', 'Touren', { type: 'multiselect', options });
  const from = (customFields) => b.must('create_document', { type: 'invoice', contactId: customer, lines: LINES, customFields, idempotencyKey: key() }).document.id;
  const [both, one] = [from({ region: 'Ost', touren: ['Ost', 'West'] }), from({ touren: ['Ost'] })];
  for (const def of [region, routes]) b.must('update_field', { fieldDefId: def.fieldDefId, dropOptions: ['Ost'], idempotencyKey: key() });
  const copyOf = (documentId) => b.values('document', b.must('duplicate_document', { documentId, idempotencyKey: key() }).document.id);
  assert.deepEqual([copyOf(both), copyOf(one)], [{ touren: ['West'] }, {}]);
});

test('a bill and an expense are stored with their own fields, and name the empty one', () => {
  const b = book();
  const vendorId = b.contact({ partyRole: 'vendor' }).contact.id;
  b.field('vendor_bill', 'Baustelle', { required: true });
  const accountId = b.must('list_accounts').accounts.find((a) => a.number === '6500').id;
  for (const verb of ['create_vendor_bill', 'record_expense']) {
    const call = (more, amountMinor) => b.must(verb, { vendorId, billDate: '2026-03-02', amountMinor, amountIsGross: true, taxCode: 'none', expenseAccountId: accountId, ...more, idempotencyKey: key() });
    const idOf = (r) => r.vendorBillId ?? r.billId ?? r.bill?.id;
    const full = call({ customFields: { baustelle: 'Lindenhof' } }, 10000);
    assert.deepEqual([b.values('vendor_bill', idOf(full)), b.missing(full)], [{ baustelle: 'Lindenhof' }, []], verb);
    assert.deepEqual(b.missing(call({}, 20000)), ['baustelle'], verb);
  }
});

test('a value that cannot be stored takes its record back with it', () => {
  const b = book();
  const customer = b.contact().contact.id;
  for (const kind of ['contact', 'project', 'vendor_bill', 'document']) b.field(kind, 'Baustelle');
  const accountId = b.must('list_accounts').accounts.find((a) => a.number === '6500').id;
  const tables = ['contact', 'project', 'vendor_bill', 'document', 'journal_entry'];
  const before = tables.map(b.count);
  b.deps.store.db.exec("CREATE TRIGGER no_value BEFORE INSERT ON custom_field_value BEGIN SELECT RAISE(ABORT, 'full'); END");
  const customFields = { baustelle: 'Lindenhof' };
  const bill = { vendorId: customer, billDate: '2026-03-02', amountMinor: 10000, amountIsGross: true, taxCode: 'none', expenseAccountId: accountId, customFields };
  for (const [verb, input] of [
    ['create_contact', { partyRole: 'customer', name: 'Beispiel AG', customFields }],
    ['project_create', { name: 'Probehaus', contactId: customer, customFields }],
    ['create_vendor_bill', bill],
    ['record_expense', bill],
    ['create_document', { type: 'invoice', contactId: customer, lines: LINES, customFields }],
  ]) {
    for (const k of [{ idempotencyKey: key() }, {}]) {
      let done;
      try {
        done = b.run(verb, { ...input, ...k });
      } catch {
        done = { ok: false };
      }
      assert.equal(done.ok, false, verb);
      assert.deepEqual(tables.map(b.count), before, verb);
    }
  }
});

test('a refused document leaves its key free for the corrected call', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('document', 'Region', { type: 'select', options: ['Ost', 'West'] });
  const call = { type: 'invoice', contactId: customer, lines: LINES, idempotencyKey: key() };
  assert.equal(b.run('create_document', { ...call, customFields: { region: 'Nord' } }).error, 'invalid_value');
  assert.equal(b.run('create_document', { ...call, customFields: { region: 'Ost' } }).ok, true);
});

test('stop: a recurring invoice goes out by itself, a person’s own draft and an offer wait, a credit note does not', () => {
  const b = book();
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const customer = b.contact().contact.id;
  b.field('document', 'Baustelle', { required: true });
  b.stop();
  b.must('create_recurring_schedule', { contactId: customer, lines: [{ description: 'Abo', unitPriceMinor: 10000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', dueDays: 30, autoIssue: true, idempotencyKey: key() });
  const tick = b.must('run_due_recurring', { idempotencyKey: key() });
  const made = b.deps.store.db.prepare('SELECT status, number FROM document').all();
  assert.deepEqual(made.map((d) => [d.status, d.number !== null]), [['issued', true]], JSON.stringify(tick));
  const draft = (type) => b.must('create_document', { type, contactId: customer, lines: LINES, idempotencyKey: key() }).document.id;
  assert.equal(b.run('quotes_send', { quoteId: draft('quote'), idempotencyKey: key() }).error, 'own_fields_missing');
  assert.equal(b.run('issue_invoice', { invoiceId: draft('invoice'), idempotencyKey: key() }).error, 'own_fields_missing');
  // An issued one that lacks a field is told so nowhere: the same call again answers what it did.
  const issued = b.deps.store.db.prepare("SELECT id FROM document WHERE status = 'issued'").get().id;
  assert.notEqual(b.run('issue_invoice', { invoiceId: issued, idempotencyKey: key() }).error, 'own_fields_missing');
  assert.notEqual(b.run('transition_document', { documentId: draft('credit_note'), to: 'issued', idempotencyKey: key() }).error, 'own_fields_missing');
});

test('who may create a record but not read its kind learns no field: not its name, its type or that a key is one', () => {
  const b = book();
  const customer = b.contact().contact.id;
  b.field('contact', 'Branche', branche);
  const role = b.must('define_role', { name: 'Nur erfassen', capabilities: ['manage_master_data', 'projects.manage'], idempotencyKey: key() });
  b.must('invite_member', { email: 'erfassen@example.ch', role: role.roleId, idempotencyKey: key() });
  const seat = b.must('list_members').members.find((m) => m.actorId === 'agent');
  b.must('set_role', { memberId: seat.memberId, role: role.roleId });
  const asSeat = (input) => getAction('create_contact').run({ ...b.deps, actor: 'agent' }, { workspaceId: b.workspaceId, partyRole: 'customer', name: 'Beispiel AG', address: { country: 'CH' }, idempotencyKey: key(), ...input });
  const silent = (r) => assert.equal(/branche/i.test(JSON.stringify(r)), false, JSON.stringify(r));
  const made = asSeat({});
  assert.equal(made.ok, true, JSON.stringify(made));
  silent(made);
  const [known, unknown] = [asSeat({ customFields: { branche: 'Holzbau' } }), asSeat({ customFields: { anderes: 'x' } })];
  assert.equal(known.error, 'permission_denied');
  assert.deepEqual(known, unknown);
  // The stored answer of the owner's call says no more to this seat.
  const shared = { name: 'Muster Dach AG', idempotencyKey: key() };
  assert.deepEqual(b.missing(b.contact(shared)), ['branche']);
  const replay = asSeat(shared);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  silent(replay);
  // Copies answer the same way, also to the key of somebody else.
  b.field('project', 'Baustelle', { required: true });
  const project = b.must('project_create', { name: 'Probehaus', contactId: customer, idempotencyKey: key() }).project.id;
  const copy = { projectId: project, idempotencyKey: key() };
  assert.deepEqual(b.missing(b.must('project_duplicate', copy)), ['baustelle']);
  const again = getAction('project_duplicate').run({ ...b.deps, actor: 'agent' }, { workspaceId: b.workspaceId, ...copy });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(/baustelle/i.test(JSON.stringify(again)), false, JSON.stringify(again));
  b.stop();
  const refused = asSeat({});
  assert.equal(refused.error, 'own_fields_missing');
  silent(refused);
  assert.equal(b.values('contact', customer).branche, undefined);
});

test('a corrected bill: archived fields come along, `stop` does not hold the correction, and a seat that reads no books learns no field from its answer', () => {
  const b = book();
  const { accounts } = b.must('list_accounts');
  const expense = accounts.find((a) => a.number === '6500');
  const vendor = b.contact({ partyRole: 'vendor' }).contact.id;
  const old = b.field('vendor_bill', 'Lager', { defaultValue: 'Halle' });
  const id = b.must('record_expense', { vendorId: vendor, billDate: '2026-07-01', amountMinor: 5000, expenseAccountId: expense.id, idempotencyKey: key() }).vendorBillId;
  b.must('archive_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() });
  b.field('vendor_bill', 'Baustelle', { required: true });
  b.must('settings_set', { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: key() });
  b.stop();
  const call = { vendorBillId: id, idempotencyKey: key() };
  const made = b.must('correct_vendor_bill', call);
  assert.deepEqual(b.missing(made), ['baustelle']);
  const held = b.deps.store.db.prepare("SELECT value FROM custom_field_value WHERE entity_kind = 'vendor_bill' AND entity_id = ?").pluck();
  assert.deepEqual([held.all(id), held.all(made.vendorBillId)], [['"Halle"'], ['"Halle"']]);
  const role = b.must('define_role', { name: 'Nur buchen', capabilities: ['post', 'cancel_bookings'], idempotencyKey: key() });
  b.must('invite_member', { email: 'buchen@example.ch', role: role.roleId, idempotencyKey: key() });
  b.must('set_role', { memberId: b.must('list_members').members.find((m) => m.actorId === 'agent').memberId, role: role.roleId });
  const replay = getAction('correct_vendor_bill').run({ ...b.deps, actor: 'agent' }, { workspaceId: b.workspaceId, ...call });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(/baustelle/i.test(JSON.stringify(replay)), false, JSON.stringify(replay));
});

test('blanks are no value, a key is never one of the language’s own, and an id nobody has lacks nothing', () => {
  const b = book();
  b.field('contact', 'constructor', { required: true });
  const made = b.contact({ customFields: { constructor: '  ' } });
  assert.deepEqual(b.missing(made), ['constructor']);
  assert.equal('ownFieldsMissing' in b.must('list_field_values', { entityKind: 'contact', entityId: 'contact_none' }), false);
});

test('another company’s compulsory field and start value reach nobody here', () => {
  const b = book();
  const other = mintWorkspace(b.deps, 'Beispiel Treuhand AG', 'ws-2').workspaceId;
  getAction('define_field').run(b.deps, { workspaceId: other, entityKind: 'contact', labelI18n: { 'de-CH': 'Branche' }, ...branche, idempotencyKey: key() });
  getAction('define_field').run(b.deps, { workspaceId: other, entityKind: 'contact', labelI18n: { 'de-CH': 'Kanal' }, type: 'text', defaultValue: 'Laden', idempotencyKey: key() });
  b.stop();
  const made = b.contact();
  assert.deepEqual([made.ok, b.missing(made), b.values('contact', made.contact.id)], [true, [], {}]);
});

test('a field that names a contact: a start value must be one of this book, and one that is gone holds nothing back', () => {
  const b = book();
  const other = b.contact({ name: 'Beispiel Architektur AG' }).contact.id;
  const input = { entityKind: 'document', labelI18n: { 'de-CH': 'Architekt' }, type: 'contact_ref' };
  const refused = b.run('define_field', { ...input, defaultValue: 'nicht_da', idempotencyKey: key() });
  assert.deepEqual([refused.ok, refused.error, refused.reason], [false, 'invalid_default', 'no_such_contact']);
  const field = b.must('define_field', { ...input, defaultValue: other, idempotencyKey: key() }).fieldDef;
  const contactId = b.contact().contact.id;
  const invoice = (more = {}) => b.run('create_document', { type: 'invoice', contactId, lines: [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: key(), ...more });
  assert.deepEqual(b.values('document', invoice().document.id), { architekt: other });
  const before = b.count('document');
  const wrong = invoice({ customFields: { architekt: 'nicht_da' } });
  assert.deepEqual([wrong.ok, wrong.error, wrong.reason], [false, 'invalid_value', 'no_such_contact']);
  assert.equal(b.count('document'), before);
  // A book from before this rule can still hold such a start value.
  b.deps.store.db.prepare('UPDATE custom_field_def SET default_value = ? WHERE id = ?').run(JSON.stringify('nicht_da'), field.fieldDefId);
  const made = invoice();
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(b.values('document', made.document.id), {});
});

test('merge: what the contact that stays says in an own field stays, also when it equals the start value; only fields where the two differ are named', () => {
  const b = book();
  const gruppe = b.field('contact', 'Rabattgruppe', { defaultValue: 'Standard' });
  const region = b.field('contact', 'Region', { defaultValue: 'Mitte' });
  const kanal = b.field('contact', 'Kanal', { defaultValue: 'Netz' });
  b.field('contact', 'Ladeadresse');
  const idOf = (f) => f.fieldDefId ?? f.id;
  const stays = b.contact({ name: 'Muster Holzbau AG', customFields: { region: 'Ost' } }).contact.id;
  const duplicate = b.contact({ name: 'Muster Holzbau', customFields: { rabattgruppe: 'Stammkunde', region: 'West', ladeadresse: 'Rampe 2' } }).contact.id;
  // The same fields in another book: a merge here never reads or moves them.
  const other = book(b);
  other.field('contact', 'Rabattgruppe', { defaultValue: 'Standard' });
  const foreign = other.contact({ customFields: { rabattgruppe: 'Fremd' } }).contact.id;
  const merged = b.must('contacts_merge', { sourceId: duplicate, targetId: stays, idempotencyKey: key() }).merged;
  assert.deepEqual(b.values('contact', stays), { rabattgruppe: 'Standard', region: 'Ost', kanal: 'Netz', ladeadresse: 'Rampe 2' });
  assert.deepEqual([...merged.customFieldsNotMoved].sort(), [idOf(gruppe), idOf(region)].sort(), 'Kanal says the same on both and is not named');
  assert.equal(merged.customFieldsNotMoved.includes(idOf(kanal)), false);
  // Nothing is destroyed: what the duplicate said and did not move is still stored with it.
  const left = b.deps.store.db.prepare("SELECT value FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'contact' AND entity_id = ? ORDER BY value").all(b.workspaceId, duplicate).map((r) => JSON.parse(r.value));
  assert.deepEqual(left, ['Netz', 'Stammkunde', 'West']);
  assert.deepEqual(other.values('contact', foreign), { rabattgruppe: 'Fremd' });
});

test('merge: a start value changed later, or a yes set back to no, never costs the one that stays its value', () => {
  const b = book();
  const gruppe = b.field('contact', 'Rabattgruppe', { defaultValue: 'A' });
  b.field('contact', 'Newsletter', { type: 'bool', defaultValue: false });
  const duplicate = b.contact({ name: 'Muster Holzbau', customFields: { newsletter: true } }).contact.id;
  const stays = b.contact({ customFields: { rabattgruppe: 'B', newsletter: true } }).contact.id;
  b.must('set_field_value', { entityKind: 'contact', entityId: stays, fieldKey: 'newsletter', value: false, idempotencyKey: key() });
  b.must('update_field', { fieldDefId: gruppe.fieldDefId ?? gruppe.id, defaultValue: 'B', idempotencyKey: key() });
  const merged = b.must('contacts_merge', { sourceId: duplicate, targetId: stays, idempotencyKey: key() }).merged;
  assert.deepEqual(b.values('contact', stays), { rabattgruppe: 'B', newsletter: false });
  assert.equal(merged.customFieldsNotMoved.length, 2);
});

test('a released retention is the rest of the same bill: its open item says what the bill says, and nothing the bill does not say', () => {
  const b = book();
  const vendor = b.contact({ partyRole: 'vendor', name: 'Baumeister Muster AG' }).contact.id;
  b.field('vendor_bill', 'Baustelle');
  b.field('vendor_bill', 'Kanal', { defaultValue: 'Netz' });
  b.must('create_account', { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: key() });
  b.must('settings_set', { key: 'bills.retention_account', value: '2980', idempotencyKey: key() });
  const accountId = b.must('list_accounts').accounts.find((a) => a.number === '6500').id;
  const bill = b.must('create_vendor_bill', { vendorId: vendor, billDate: '2026-03-02', dueDate: '2026-04-01', amountMinor: 100000, amountIsGross: true, taxCode: 'none', expenseAccountId: accountId, retentionRateBp: 1000, customFields: { baustelle: 'Lindenhof', kanal: null }, idempotencyKey: key() }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: bill, idempotencyKey: key() });
  const call = { vendorBillId: bill, date: '2026-06-01', dueDate: '2026-06-30', idempotencyKey: key() };
  const entries = b.count('journal_entry');
  const released = b.must('release_bill_retention', call);
  assert.deepEqual(b.values('vendor_bill', released.releaseBillId), { baustelle: 'Lindenhof' }, 'the emptied field stays empty: no start value comes back');
  assert.deepEqual(b.values('vendor_bill', bill), { baustelle: 'Lindenhof' });
  // The same key again writes nothing more.
  const [bills, values] = [b.count('vendor_bill'), b.count('custom_field_value')];
  assert.equal(b.must('release_bill_retention', call).releaseBillId, released.releaseBillId);
  assert.deepEqual([b.count('vendor_bill'), b.count('custom_field_value'), b.count('journal_entry')], [bills, values, entries + 1]);
  // Another book neither releases this bill nor gets a value from it.
  const other = book(b);
  assert.equal(other.run('release_bill_retention', { vendorBillId: bill, dueDate: '2026-06-30', idempotencyKey: key() }).ok, false);
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_value WHERE workspace_id <> ?').get(b.workspaceId).n, 0);
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_value v JOIN vendor_bill vb ON vb.id = v.entity_id WHERE v.workspace_id <> vb.workspace_id').get().n, 0);
});

test('a released retention whose own fields cannot be stored releases nothing: no entry, no open item', () => {
  const b = book();
  const vendor = b.contact({ partyRole: 'vendor', name: 'Baumeister Muster AG' }).contact.id;
  b.field('vendor_bill', 'Baustelle');
  b.must('create_account', { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: key() });
  b.must('settings_set', { key: 'bills.retention_account', value: '2980', idempotencyKey: key() });
  const accountId = b.must('list_accounts').accounts.find((a) => a.number === '6500').id;
  const bill = b.must('create_vendor_bill', { vendorId: vendor, billDate: '2026-03-02', dueDate: '2026-04-01', amountMinor: 100000, amountIsGross: true, taxCode: 'none', expenseAccountId: accountId, retentionRateBp: 1000, customFields: { baustelle: 'Lindenhof' }, idempotencyKey: key() }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: bill, idempotencyKey: key() });
  const tables = ['vendor_bill', 'journal_entry', 'bill_retention_release', 'custom_field_value'];
  const before = tables.map(b.count);
  b.deps.store.db.exec("CREATE TRIGGER no_value BEFORE INSERT ON custom_field_value BEGIN SELECT RAISE(ABORT, 'full'); END");
  let done;
  try {
    done = b.run('release_bill_retention', { vendorBillId: bill, dueDate: '2026-12-30', idempotencyKey: key() });
  } catch {
    done = { ok: false };
  }
  assert.equal(done.ok, false);
  assert.deepEqual(tables.map(b.count), before);
});

test('a file of projects: marked by default with the field named once, refused under stop before anything is written', () => {
  const b = book();
  b.contact({ name: 'Baugenossenschaft Linde' });
  b.field('project', 'Bauleitung', { required: true });
  b.field('project', 'Kanal', { defaultValue: 'Netz' });
  const file = (code) => {
    const csv = `Nummer;Name;Kunde\n${code}-1;Dachsanierung;Baugenossenschaft Linde\n${code}-2;Fassade;Baugenossenschaft Linde\n`;
    return { csv, expectPreviewSha256: b.must('project_import_preview', { csv }).previewSha256, idempotencyKey: key() };
  };
  const marked = b.must('project_import_commit', file('IM'));
  assert.equal(marked.importedCount, 2);
  assert.deepEqual(b.missing(marked), ['bauleitung']);
  for (const id of marked.ids) assert.deepEqual(b.values('project', id), { kanal: 'Netz' });
  b.stop();
  const projects = b.count('project');
  const again = file('ST');
  const refused = b.run('project_import_commit', again);
  assert.deepEqual([refused.error, refused.refusal.error, refused.refusal.fields.map((f) => f.key)], ['import_line_refused', 'own_fields_missing', ['bauleitung']]);
  assert.equal(b.count('project'), projects);
  // A file of activities has no project in it and is not held back.
  const acts = 'Bezeichnung;Nummer;Stundensatz\nBaumschnitt;T-1;145.00\n';
  assert.equal(b.must('project_import_commit', { csv: acts, kind: 'activities', expectPreviewSha256: b.must('project_import_preview', { csv: acts, kind: 'activities' }).previewSha256, idempotencyKey: key() }).importedCount, 1);
  // A start value fills it: then the SAME call goes through under stop, its key was not spent on the refusal.
  b.must('update_field', { fieldDefId: b.must('list_field_defs', { entityKind: 'project' }).fieldDefs.find((d) => d.key === 'bauleitung').fieldDefId, defaultValue: 'Offen', idempotencyKey: key() });
  const done = b.must('project_import_commit', again);
  assert.equal(done.importedCount, 2);
  // And a key that wrote answers as it did, whatever is compulsory by now.
  b.field('project', 'Abnahme', { required: true });
  assert.deepEqual(b.must('project_import_commit', again).ids, done.ids);
  assert.equal(b.count('project'), projects + 2);
});
