/**
 * A name is found the way a person types it: capital umlauts, umlauts without dots or with an e, letters stored in two
 * signs (a file from a Mac). Asked through the door the pages use, in the search and in the lists that search by name.
 * And a cut is never silent: above 200 hits of a kind the answer names the kind, and the name typed whole stays in.
 *
 * Invented people in invented towns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from './support.mjs';

function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const call = (verb, input) => {
    const body = handleRest(verb, { workspaceId, ...input }, deps).body;
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  let n = 0;
  const contact = (name, more = {}) => call('create_contact', { partyRole: 'customer', name, idempotencyKey: `c${(n += 1)}`, ...more }).contact;
  const titles = (q, kinds) => call('search_global', { q, ...(kinds === undefined ? {} : { entityKinds: kinds }) }).results.map((r) => r.title);
  return { deps, workspaceId, call, contact, titles };
}

const SPELLINGS = ['Müller', 'müller', 'MÜLLER', 'Muller', 'MULLER', 'Mueller', 'Mu\u0308ller'];

test('a contact is found by every spelling, in the search and in the list', () => {
  const { call, contact, titles } = book();
  contact('Müller Schreinerei AG');
  contact('Ärzte Zentrum AG');
  const list = (query) => call('list_contacts', { query }).contacts.map((c) => c.name);
  for (const q of SPELLINGS) {
    assert.deepEqual(titles(q), ['Müller Schreinerei AG'], q);
    assert.deepEqual(list(q), ['Müller Schreinerei AG'], q);
  }
  for (const q of ['ärzte', 'Ärzte', 'arzte', 'AERZTE', 'zentrum ärzte']) assert.deepEqual(titles(q), ['Ärzte Zentrum AG'], q);
  // Another letter is another name; only the forgiving search (`typos`) finds it.
  assert.deepEqual(call('search_global', { q: 'Moller', typos: 'off' }).results, []);
  assert.deepEqual(titles('Moller'), ['Müller Schreinerei AG']);
});

test('the signs % and _ are taken as written', () => {
  const { call, contact, titles } = book();
  contact('Rabatt 10% Muster');
  contact('Gartenbau Muster');
  for (const q of ['%', '_', '10%']) assert.deepEqual(call('list_contacts', { query: q }).contacts.map((c) => c.name), q === '_' ? [] : ['Rabatt 10% Muster'], q);
  assert.deepEqual(titles('0%'), ['Rabatt 10% Muster']);
});

test('items, projects and deals are found the same way', () => {
  const { call, contact } = book();
  const { id } = contact('Müller Schreinerei AG');
  call('create_item', { name: 'Ölkännchen', defaultUnitPriceMinor: 1000, idempotencyKey: 'i' });
  call('project_create', { name: 'Übergang', contactId: id, idempotencyKey: 'p' });
  call('deals_create', { title: 'Büromöbel', contactId: id, valueMinor: 0, idempotencyKey: 'd' });
  for (const q of ['ölkännchen', 'OELKAENNCHEN', 'Olkannchen']) assert.equal(call('list_items', { query: q }).items.length, 1, q);
  for (const q of ['übergang', 'uebergang']) assert.equal(call('project_list', { query: q }).projects.length, 1, q);
  for (const q of ['BÜROMÖBEL', 'bueromoebel', 'MUELLER']) assert.equal(call('deals_list', { q }).deals.length, 1, q);
});

test('a part of a number or an address is found from any letter, also from the e of ae, oe and ue', () => {
  const { call, contact, titles } = book();
  contact('Bauer Holz AG', { email: 'post@bauer-holz.example' });
  call('create_item', { name: 'Muster', sku: 'AE-100', defaultUnitPriceMinor: 1000, idempotencyKey: 'i' });
  for (const q of ['er Holz', 'er-holz.ex', 'bauer', 'BAUER-HOLZ']) assert.deepEqual(call('list_contacts', { query: q }).contacts.map((c) => c.name), ['Bauer Holz AG'], q);
  for (const q of ['E-100', 'ae-100', 'AE-1']) assert.deepEqual([call('list_items', { query: q }).items.length, titles(q, ['item'])], [1, ['Muster']], q);
});

test('above 200 hits the kind is named, and the name typed whole is still the first hit', () => {
  const { call, contact } = book();
  contact('Zeta');
  for (let i = 0; i < 200; i += 1) contact(`Zeta Kunde ${i}`);
  const all = call('search_global', { q: 'zeta', limit: 50 });
  assert.deepEqual([all.results[0].title, all.total, all.truncatedKinds], ['Zeta', 200, ['contact']]);
  const some = call('search_global', { q: 'zeta kunde 19' });
  assert.deepEqual([some.total, some.truncatedKinds], [12, []]);
});

test('above 200 hits the names that start with what was typed stay in, its own signs taken as written', () => {
  const { call, contact } = book();
  for (let i = 0; i < 20; i += 1) contact(`%zeta ${i}`);
  for (let i = 0; i < 260; i += 1) contact(`Kunde %zeta ${i}`);
  const first = call('search_global', { q: '%zeta', limit: 20 }).results.map((r) => r.title);
  assert.deepEqual(first.filter((title) => !title.startsWith('%')), []);
});

test('a file is found by every spelling of its title, name and tag; a tag filter takes the whole tag; brackets find brackets', () => {
  const { call } = book();
  const file = (filename, title, tags) => call('files_upload', { filename, mime: 'text/plain', contentBase64: Buffer.from(`${filename} ${title}`).toString('base64'), title, tags, idempotencyKey: filename }).file;
  file('miete.txt', 'Übersicht Miete', ['Öl', '2026']);
  file('Vertra\u0308ge.txt', 'Ablage', ['2026-01']);
  const found = (filter) => call('files_search', filter).files.map((f) => f.title);
  for (const q of ['Übersicht', 'übersicht', 'uebersicht', 'bersicht', 'Öl', 'öl']) assert.deepEqual(found({ q }), ['Übersicht Miete'], q);
  for (const q of ['Verträge', 'vertraege']) assert.deepEqual(found({ q }), ['Ablage'], q);
  for (const q of ['[', '"', '","']) assert.deepEqual(found({ q }), [], q);
  assert.deepEqual([found({ tag: 'öl' }), found({ tag: '2026' })], [['Übersicht Miete'], ['Übersicht Miete']]);
});

test('the books are searched the same way: entries, accounts and own fields, a word inside a word included', () => {
  const { call, contact, titles } = book();
  const texts = ['Kontoeröffnung Musterbank', 'Kontoeinzahlung', 'Neueinkauf Geräte', 'Bauelement Lieferung', 'Rechnung AE-100', 'Miete Rüegg'];
  texts.forEach((description, i) =>
    call('post_entry', {
      date: '2026-11-15',
      description,
      source: 'manual',
      lines: [
        { account: '1020', debit: 1000 + i },
        { account: '2800', credit: 1000 + i },
      ],
      idempotencyKey: `e${i}`,
    }),
  );
  const journal = (q) => call('list_journal', { q }).entries.map((e) => e.description);
  const cases = { Eröffnung: 0, eroeffnung: 0, Einzahlung: 1, Einkauf: 2, 'geraete einkauf': 2, Element: 3, 'E-100': 4, Ruegg: 5, rueegg: 5, RÜEGG: 5 };
  for (const [q, i] of Object.entries(cases)) assert.deepEqual([titles(q, ['journal_entry']), journal(q)], [[texts[i]], [texts[i]]], q);
  assert.ok(titles('elle', ['account']).some((t) => t.includes('Quellensteuer')));

  const { id } = contact('Zebra AG');
  const { fieldDef } = call('define_field', { entityKind: 'contact', key: 'was', labelI18n: { 'de-CH': 'Was', en: 'What' }, type: 'text', idempotencyKey: 'f' });
  call('confirm_field', { fieldDefId: fieldDef.fieldDefId, idempotencyKey: 'fc' });
  call('set_field_value', { entityKind: 'contact', entityId: id, fieldKey: 'was', value: 'Bauelement Mauer', idempotencyKey: 'fv' });
  for (const q of ['Element Mauer', 'BAUELEMENT', 'mauer']) assert.deepEqual(titles(q, ['contact']), ['Zebra AG'], q);
  contact('Bauelement Mauer Handel');
  assert.deepEqual(titles('Bauelement Mauer', ['contact']), ['Bauelement Mauer Handel', 'Zebra AG'], 'the name before the own field');
});

test('a column with nothing in it is not found by «null», nor by an empty mark, and two letters mean themselves', () => {
  const { call, contact, titles } = book();
  contact('Hans Muster');
  contact('Rüegg Treuhand');
  const list = (query) => call('list_contacts', { query }).contacts.map((c) => c.name);
  for (const q of ['null', 'undefined', '\\', '\u0308\u0308']) assert.deepEqual(list(q), [], q);
  for (const q of ['Ruegg', 'ruegg', 'Rueegg']) assert.deepEqual([list(q), titles(q)], [['Rüegg Treuhand'], ['Rüegg Treuhand']], q);
  assert.deepEqual(list('ae'), []);
});

test('a name that starts with what was typed comes before one that holds it, and a project template is no hit', () => {
  const { call, contact } = book();
  const { id } = contact('Alt Übermorgen');
  call('project_create', { name: 'Übermorgen', contactId: id, idempotencyKey: 'p' });
  const results = (q) => call('search_global', { q, entityKinds: ['contact', 'project'] }).results.map((r) => r.title);
  assert.deepEqual(results('ueber'), ['Übermorgen', 'Alt Übermorgen']);
  call('settings_set', { key: 'projects.templates', value: 'on', idempotencyKey: 's' });
  call('project_create', { name: 'Vorlage Umbau', contactId: id, isTemplate: true, idempotencyKey: 't' });
  assert.deepEqual(results('Vorlage'), []);
});

test('above 400 own fields that hold the word the kind is named as cut', () => {
  const { call, contact } = book();
  const { fieldDef } = call('define_field', { entityKind: 'contact', key: 'was', labelI18n: { 'de-CH': 'Was', en: 'What' }, type: 'text', idempotencyKey: 'f' });
  call('confirm_field', { fieldDefId: fieldDef.fieldDefId, idempotencyKey: 'fc' });
  const mark = (i) => call('set_field_value', { entityKind: 'contact', entityId: contact(`Kunde ${i}`).id, fieldKey: 'was', value: 'Zebrastreifen', idempotencyKey: `v${i}` });
  for (let i = 0; i < 400; i += 1) mark(i);
  const answer = () => call('search_global', { q: 'zebra' });
  assert.deepEqual([answer().total, answer().truncatedKinds], [400, []]);
  mark(400);
  assert.deepEqual([answer().total, answer().truncatedKinds], [400, ['contact']]);
});
