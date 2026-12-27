/**
 * C00 US-C00.40 (row sales-tmpl): named templates for new customers. Held here:
 *
 *  1. OFF IS TODAY: a book without a template, and a book with one nobody takes, answers `create_contact` as before;
 *  2. values are COPIED at creation, what the caller states wins (null included), days and rule are one pair;
 *  3. a template never holds anything about the one party, whether typed or read from a contact;
 *  4. the setting `contacts.default_template` reaches new customers only, never a supplier, an import or an employee;
 *  5. a value that cannot be used any more is left empty and named; replays give the first answer; one company never
 *     reads the other's templates.
 *
 * Synthetic by construction: invented parties and values.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { CONTACT_TEMPLATE_FIELDS } from '../../dist/core/sales/contactTemplates.js';

const DEFAULT = 'contacts.default_template';
const WHOLESALE = { defaultCurrency: 'EUR', paymentTermsDays: 30, paymentTermsRule: 'month_end_days', lang: 'fr-CH', segments: ['Grosshandel'], roles: ['Einkauf'] };

const save = (w, input) => w.must('contact_template_save', { idempotencyKey: w.key('t'), ...input }).template;
const made = (w, input) => w.must('create_contact', { partyRole: 'customer', name: 'Neu AG', idempotencyKey: w.key('c'), ...input });
const setDefault = (w, value) => w.must('settings_set', { key: DEFAULT, value, reason: 'Neue Kunden', idempotencyKey: w.key('s') });
const noDefault = (w) => w.must('settings_reset', { key: DEFAULT, reason: 'Ohne Vorlage', idempotencyKey: w.key('s') });
const rows = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const pick = (contact) => ({
  defaultCurrency: contact.defaultCurrency,
  paymentTermsDays: contact.paymentTermsDays,
  paymentTermsRule: contact.paymentTermsRule,
  lang: contact.lang,
  segments: contact.segments,
  roles: contact.roles,
});
const PLAIN = { defaultCurrency: 'CHF', paymentTermsDays: null, paymentTermsRule: undefined, lang: null, segments: [], roles: [] };

test('off is today: without a template named or set, a new contact and its answer are what they were', () => {
  const w = book();
  const input = { partyRole: 'customer', name: 'Ohne Vorlage AG' };
  const { id: _a, createdAt: _b, ...before } = createContact(w.ctx, input).contact;
  save(w, { name: 'Grosskunde', values: WHOLESALE });
  const answer = made(w, input);
  assert.deepEqual(Object.keys(answer).sort(), ['contact', 'ok', 'warning']);
  const { id: _c, createdAt: _d, ...after } = answer.contact;
  assert.deepEqual(after, before);
  assert.deepEqual(pick(after), PLAIN);
});

test('templateId copies the values; the answer names the template and the fields it filled', () => {
  const w = book();
  const t = save(w, { name: ' Grosskunde ', values: WHOLESALE });
  assert.deepEqual([t.name, t.values, t.isDefault], ['Grosskunde', WHOLESALE, false]);
  const r = made(w, { templateId: t.id });
  assert.deepEqual(pick(r.contact), WHOLESALE);
  assert.deepEqual(r.template, { id: t.id, name: 'Grosskunde', applied: ['defaultCurrency', 'paymentTermsDays', 'paymentTermsRule', 'lang', 'roles', 'segments'] });
  // Copied, not linked: a later change and the deletion touch no contact, and the row names no template.
  save(w, { templateId: t.id, values: { defaultCurrency: 'USD' } });
  w.must('contact_template_delete', { templateId: t.id, idempotencyKey: w.key('d') });
  assert.deepEqual(pick(w.must('get_contact', { contactId: r.contact.id }).contact), WHOLESALE);
  assert.equal(Object.values(w.store.db.prepare('SELECT * FROM contact WHERE id = ?').get(r.contact.id)).includes(t.id), false);
});

test('what the caller states wins, null and an empty list included; stated days take no rule from the template', () => {
  const w = book();
  const t = save(w, { name: 'Grosskunde', values: WHOLESALE });
  const own = made(w, { templateId: t.id, defaultCurrency: 'CHF', paymentTermsDays: null, segments: [] });
  assert.deepEqual(pick(own.contact), { ...WHOLESALE, defaultCurrency: 'CHF', paymentTermsDays: null, paymentTermsRule: undefined, segments: [] });
  assert.deepEqual(own.template.applied, ['lang', 'roles']);
  assert.deepEqual(pick(made(w, { templateId: t.id, paymentTermsDays: 10 }).contact), { ...WHOLESALE, paymentTermsDays: 10, paymentTermsRule: undefined });
  // A stated rule counts the template's days.
  assert.deepEqual(pick(made(w, { templateId: t.id, paymentTermsRule: 'days' }).contact), { ...WHOLESALE, paymentTermsRule: undefined });
  // Days the free text says are the caller's too (US-A09.4).
  const read = made(w, { templateId: t.id, name: undefined, description: 'Beispiel Text AG, zahlbar 45 Tage' });
  assert.equal(read.contact.paymentTermsDays, 45);
  assert.equal('paymentTermsRule' in read.contact, false);
});

test('a template read from a contact holds its terms and never anything about the party', () => {
  const w = book();
  const source = made(w, {
    name: 'Vorbild AG', email: 'kontakt@vorbild.example', vatNumber: 'CHE-111.222.333 MWST',
    address: { street: 'Musterweg', houseNo: '1', zip: '9999', city: 'Musterstadt', country: 'CH' }, ...WHOLESALE,
  }).contact;
  w.must('archive_contact', { contactId: source.id });
  const t = save(w, { name: 'Wie Vorbild', fromContactId: source.id });
  assert.deepEqual(t.values, { kind: 'company', ...WHOLESALE });
  const stored = w.store.db.prepare('SELECT * FROM contact_template WHERE id = ?').get(t.id);
  assert.doesNotMatch(JSON.stringify(stored), /Vorbild AG|vorbild\.example|111\.222|Musterweg|Musterstadt|9999/);
  const { lang: _lang, ...withoutLang } = WHOLESALE;
  // Values beside the contact win, field by field; null takes one out.
  assert.deepEqual(save(w, { templateId: t.id, fromContactId: source.id, values: { lang: null, paymentTermsDays: 60 } }).values, { ...withoutLang, kind: 'company', paymentTermsDays: 60 });

  for (const [field, side] of Object.entries(CONTACT_TEMPLATE_FIELDS)) {
    if (side === 'template') continue;
    const r = w.run('contact_template_save', { name: `Mit ${field}`, values: { [field]: 'x' }, idempotencyKey: w.key('t') });
    assert.deepEqual([r.error, r.field, r.reason], ['invalid_input', `values.${field}`, 'not_a_template_field'], field);
  }
  assert.equal(w.run('contact_template_save', { name: 'Fremd', fromContactId: 'contact_keiner', idempotencyKey: w.key('t') }).error, 'not_found');
  assert.equal(rows(w, 'contact_template'), 1);
});

test('names are taken once whatever their case; values are judged when they are saved; a refusal stores nothing', () => {
  const w = book();
  const t = save(w, { name: 'Händler', values: { paymentTermsDays: 10 } });
  const bad = (input) => w.run('contact_template_save', { idempotencyKey: w.key('t'), ...input });
  assert.equal(bad({ name: 'HÄNDLER' }).error, 'contact_template_name_taken');
  assert.equal(bad({ name: '  ' }).field, 'name');
  assert.equal(bad({ name: 'x'.repeat(81) }).max, 80);
  assert.equal(bad({ name: 'Dollar', values: { defaultCurrency: 'XXX' } }).error, 'invalid_currency');
  assert.equal(bad({ name: 'Regel', values: { paymentTermsRule: 'month_end_days' } }).reason, 'needs_days');
  assert.equal(bad({ name: 'Tage', values: { paymentTermsDays: 366 } }).error, 'invalid_payment_terms_days');
  assert.equal(bad({ name: 'Liste', values: { segments: 'Gross' } }).field, 'segments');
  assert.equal(bad({ templateId: 'contact_template_keine', name: 'Neu' }).error, 'contact_template_not_found');
  assert.equal(rows(w, 'contact_template'), 1);
  assert.deepEqual(save(w, { templateId: t.id, values: { paymentTermsDays: 10, segments: [' Laden ', '', 'laden'], roles: [' '] } }).values, { paymentTermsDays: 10, segments: ['Laden'] });
  save(w, { templateId: t.id, values: { paymentTermsDays: 10 } });
  // A rename keeps the values; its own name in another case is no other template's.
  assert.deepEqual([save(w, { templateId: t.id, name: 'händler' }).name, save(w, { templateId: t.id }).values], ['händler', { paymentTermsDays: 10 }]);
  for (let i = 1; i < 100; i++) save(w, { name: `Vorlage ${i}` });
  assert.equal(bad({ name: 'Eine zu viel' }).error, 'contact_template_limit');
  const names = w.must('contact_templates', {}).templates.map((x) => x.name);
  assert.deepEqual([names.length, names[0]], [100, 'händler']);
});

test('the default template reaches a new customer, and only one whose caller said nothing about a template', () => {
  const w = book();
  const t = save(w, { name: 'Grosskunde', values: WHOLESALE });
  const other = save(w, { name: 'Laden', values: { paymentTermsDays: 0 } });
  assert.equal(w.run('settings_set', { key: DEFAULT, value: 'contact_template_keine', reason: 'x', idempotencyKey: w.key('s') }).error, 'contact_template_not_found');
  setDefault(w, t.id);
  assert.deepEqual(w.must('contact_templates', {}).templates.map((x) => [x.name, x.isDefault]), [['Grosskunde', true], ['Laden', false]]);

  assert.deepEqual(pick(made(w, {}).contact), WHOLESALE);
  assert.deepEqual(pick(made(w, { partyRole: 'both' }).contact), WHOLESALE);
  assert.deepEqual(pick(made(w, { templateId: other.id }).contact), { ...PLAIN, paymentTermsDays: 0 });
  const none = made(w, { templateId: null });
  assert.deepEqual([pick(none.contact), 'template' in none], [PLAIN, false]);
  const vendor = made(w, { partyRole: 'vendor' });
  assert.deepEqual([pick(vendor.contact), 'template' in vendor], [PLAIN, false]);
  const imported = w.must('contacts_import', { rows: [{ name: 'Import AG' }], idempotencyKey: w.key('i') });
  assert.deepEqual(pick(w.must('get_contact', { contactId: imported.createdIds[0] }).contact), PLAIN);

  const kept = w.run('contact_template_delete', { templateId: t.id, idempotencyKey: w.key('d') });
  assert.deepEqual([kept.error, kept.setting], ['contact_template_is_default', DEFAULT]);
  noDefault(w);
  assert.deepEqual(pick(made(w, {}).contact), PLAIN);
  w.must('contact_template_delete', { templateId: t.id, idempotencyKey: w.key('d') });
});

test('a value that can no longer be used is left empty and named, days and rule together; the contact is made', () => {
  const w = book();
  const t = save(w, { name: 'Alt', values: WHOLESALE });
  // A list that has moved on since the template was saved: an old currency, a rule no longer known.
  w.store.db.prepare('UPDATE contact_template SET values_json = ? WHERE id = ?').run(JSON.stringify({ ...WHOLESALE, defaultCurrency: 'DEM', paymentTermsRule: 'quarter_end', name: 'Nie gelesen' }), t.id);
  const r = made(w, { templateId: t.id });
  assert.deepEqual(pick(r.contact), { ...PLAIN, lang: 'fr-CH', segments: ['Grosshandel'], roles: ['Einkauf'] });
  assert.equal(r.contact.name, 'Neu AG');
  assert.deepEqual(r.template.skipped, [
    { field: 'defaultCurrency', value: 'DEM', reason: 'invalid_currency' },
    { field: 'paymentTermsDays', value: 30, reason: 'invalid_payment_terms_rule' },
    { field: 'paymentTermsRule', value: 'quarter_end', reason: 'invalid_payment_terms_rule' },
  ]);
});

test('one key makes one contact: a replay answers the first act, also when the template or the setting changed since', () => {
  const w = book();
  const t = save(w, { name: 'Grosskunde', values: WHOLESALE });
  setDefault(w, t.id);
  const before = rows(w, 'contact');
  const input = { partyRole: 'customer', name: 'Einmal AG', idempotencyKey: 'einmal' };
  const first = w.must('create_contact', input);
  save(w, { templateId: t.id, values: {} });
  assert.deepEqual(w.must('create_contact', input), first);
  noDefault(w);
  assert.deepEqual(w.must('create_contact', input), first);
  assert.equal(rows(w, 'contact'), before + 1);
  // A refusal makes nothing.
  assert.equal(w.run('create_contact', { partyRole: 'customer', name: 'Später AG', templateId: 'keine', idempotencyKey: 'laterer' }).error, 'contact_template_not_found');
  assert.equal(rows(w, 'contact'), before + 1);
});

test('one company never reads, changes, copies or defaults to the template of another', () => {
  const a = book();
  const b = book({ name: 'Nachbar AG', store: a.store, ids: a.ids });
  const t = save(a, { name: 'Grosskunde', values: WHOLESALE });
  assert.deepEqual(b.must('contact_templates', {}).templates, []);
  assert.equal(b.run('create_contact', { partyRole: 'customer', name: 'Neu AG', templateId: t.id, idempotencyKey: 'x' }).error, 'contact_template_not_found');
  assert.equal(b.run('contact_template_save', { templateId: t.id, name: 'Meine', idempotencyKey: 'y' }).error, 'contact_template_not_found');
  assert.equal(b.run('contact_template_delete', { templateId: t.id, idempotencyKey: 'z' }).error, 'contact_template_not_found');
  assert.equal(b.run('settings_set', { key: DEFAULT, value: t.id, reason: 'x', idempotencyKey: 's' }).error, 'contact_template_not_found');
  const theirs = made(a, {}).contact;
  assert.equal(b.run('contact_template_save', { name: 'Fremder Kontakt', fromContactId: theirs.id, idempotencyKey: 'q' }).error, 'not_found');
  assert.equal(save(b, { name: 'Grosskunde' }).name, 'Grosskunde', 'a name is taken per company');
  assert.deepEqual(a.must('contact_templates', {}).templates.map((x) => x.values), [WHOLESALE]);
});
