// @ts-nocheck
// D343 (C00 §2d, Erasure), seventh independent look. Every probe goes through the served door (`handleRest`, `callTool`).
// Written against 8c04854c15. The tests marked `todo` are red there: B1 and S1 to S3 of
// `docs/planning/critics/erp-open-guard-r7.md`. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const LINE = { description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81' };

function served() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let keys = 0;
  const as = (actor) => (name, input = {}) => handleRest(name, { workspaceId, idempotencyKey: `k${(keys += 1)}`, ...input }, { ...deps, actor }).body;
  const agent = (name, input) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `m${(keys += 1)}`, ...input }).content[0].text);
  const person = as('studio');
  const must = (name, input) => {
    const r = person(name, input);
    assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const db = deps.store.db;
  /** Every cell of the whole database that says it, as `table.column`. */
  const where = (re) =>
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
      db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && re.test(v)).map(([c]) => `${name}.${c}`)));
  return {
    db, deps, person, agent, must, where,
    customer: (name) => must('create_contact', { partyRole: 'customer', name }).contact.id,
    block: (contactId, blockReason) => must('contacts_set_standing', { contactId, blockScope: 'orders', blockReason }),
    erase: (contactId) => must('contacts_anonymise', { contactId }),
  };
}
const saidPlaces = (answer) => answer.typedWordsLeft.map((l) => `${l.table}.${l.columns[0]}`);

const S = 'Hat seine Stelle wegen Alkohol verloren';
const LIKE_S = /Stelle wegen Alkohol/;
/** Every place that still says it is named in the answer. */
const allSaid = (b, answer, re = LIKE_S) => assert.deepEqual([...new Set(saidPlaces(answer))].sort(), [...new Set(b.where(re))].sort());
const noteOf = (b, contactId) => b.db.prepare("SELECT body FROM contact_activity WHERE contact_id = ? AND kind = 'note' ORDER BY rowid").all(contactId).map((r) => r.body);

// B1: the words stand in the agent's call about the person, but not as a text under one of the known names.
for (const [what, input] of [
  ['a field the act does not know, beside a block that was accepted', { blockReason: 'Zahlungsverzug', comment: S }],
  ['a field the act does not know, in a refused call', { comment: S }],
  ['a list of reasons, refused', { blockReason: ['Zahlt nicht mehr', S] }],
  ['a record as the reason, refused', { blockReason: { text: S } }],
]) {
  test(`what an agent typed about the person in a block goes or is said: ${what}`, () => {
    const b = served();
    const gone = b.customer('Zita Baumgartner');
    b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', ...input });
    allSaid(b, b.erase(gone));
  });
}
test('the same beside a document made anyway: the reason under a name the act does not know', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, 'Zahlungsverzug');
  const refused = b.agent('sales_order_create', { contactId: gone, lines: [LINE], reason: S });
  assert.equal(refused.error, 'customer_blocked');
  allSaid(b, b.erase(gone));
});

test('a sentence that only begins like somebody else\'s is no trace of the person', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, 'Der Kunde hat mir am Telefon gesagt, dass er krank ist und nicht zahlen kann');
  b.must('contacts_log_activity', { contactId: other, kind: 'note', body: 'Der Kunde hat mir am Telefon gesagt, dass er die Tische am Montag abholt' });
  assert.deepEqual(b.erase(gone).typedWordsLeft, []);
});
test('a long address as the second word does not leave one common word to look for', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, 'Siehe https://handelsregister.example.ch/publikationen/2026/12/konkursamt-zuerich/verfahren/eroeffnung-1234567890 Verfahren ist eröffnet');
  b.must('post_entry', { date: '2026-07-01', source: 'manual', description: 'Siehe Beleg 12', lines: [{ account: '1020', debit: 100, credit: 0 }, { account: '3000', debit: 0, credit: 100 }] });
  assert.deepEqual(b.erase(gone).typedWordsLeft, []);
});
test('«50» is not «50%» either: somebody else\'s note stays', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, 'Zahlt immer nur noch 50');
  const notes = ['Zahlt immer nur noch 50% Anzahlung', 'Zahlt immer nur noch 50 % Anzahlung'];
  for (const body of notes) b.must('contacts_log_activity', { contactId: other, kind: 'note', body });
  b.erase(gone);
  assert.deepEqual(noteOf(b, other), notes);
});
test('a reason that is only a number and a sign does not take the discount out of an item', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, '5 %');
  const note = 'Rabatt 5 % ab 10 Stück';
  b.must('create_item', { name: 'Tisch', defaultUnitPriceMinor: 100, note });
  b.erase(gone);
  assert.equal(b.db.prepare('SELECT note FROM item').get().note, note);
});

test('holds: the same words sent again under the right name take the first call along', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', comment: S });
  assert.equal(b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', blockReason: S }).ok, true);
  b.erase(gone);
  assert.deepEqual(b.where(LIKE_S), []);
});
test('holds: a refused reason with one word of 600 signs in its middle is found on both sides of it', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  const text = `Der Kunde lebt seit dem Sommer in Trennung und zahlt nichts ${'x'.repeat(600)} und trinkt seither auch noch jeden Tag sehr viel ${'mit allen Leuten aus dem Dorf und dem Verein '.repeat(12)}`.trim();
  assert.equal(b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', blockReason: text }).error, 'invalid_input');
  b.must('contacts_log_activity', { contactId: other, kind: 'note', body: text });
  b.erase(gone);
  assert.deepEqual(b.where(/in Trennung|trinkt seither/), []);
});
test('holds: a call nested a thousand deep does not stop the erasure', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  let deep = S;
  for (let i = 0; i < 1000; i += 1) deep = [deep];
  b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', blockReason: deep });
  assert.equal(b.erase(gone).ok, true);
});
