// C02 slice 2: reading an offer names the version it replaced, the one that replaced it, and what it was turned into, for
// the Studio's page and for `quotes_get` alike. Only of this company, and nothing invented where there is none.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { handleRest } from '../../dist/api/rest.js';

function book(name = 'Muster Haustechnik GmbH', shared) {
  const clock = fixedClock('2026-07-16T00:00:00.000Z');
  const deps = shared ?? { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  let n = 0;
  const call = (verb, input) => handleRest(verb, { idempotencyKey: `${name}${++n}`, ...input }, deps).body;
  const workspaceId = call('create_workspace', { name }).workspaceId;
  const must = (verb, input = {}) => {
    const body = call(verb, { workspaceId, ...input });
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact.id;
  const sent = () => {
    const id = must('quotes_create', { contactId, validUntil: '2027-01-31', lines: [{ description: 'Montage', unitPriceMinor: 20000 }] }).document.id;
    must('quotes_send', { quoteId: id });
    return id;
  };
  return { deps, call, must, sent, workspaceId };
}

const ends = (v) => [v.replaces?.id ?? null, v.replacedBy?.id ?? null];

test('a single offer has no neighbours and nothing it was turned into', () => {
  const b = book();
  const id = b.sent();
  for (const v of [b.must('quotes_get', { quoteId: id }), b.must('get_document', { documentId: id })]) {
    assert.deepEqual([v.replaces, v.replacedBy, v.targets], [null, null, []]);
  }
});

test('three versions name their neighbours, a draft among them has no number yet', () => {
  const b = book();
  const one = b.sent();
  const two = b.must('quotes_revise', { quoteId: one }).document.id;
  assert.deepEqual(b.must('quotes_get', { quoteId: one }).replacedBy, { id: two, number: null, version: 2 });
  b.must('quotes_send', { quoteId: two });
  const three = b.must('quotes_revise', { quoteId: two }).document.id;
  const read = (id) => b.must('get_document', { documentId: id });
  assert.deepEqual([ends(read(one)), ends(read(two)), ends(read(three))], [[null, two], [one, three], [two, null]]);
  assert.equal(read(two).replaces.version, 1);
  assert.match(read(two).replaces.number, /^O-2026-/);
});

test('what an accepted offer was turned into is named, and only an offer carries these three', () => {
  const b = book();
  const id = b.sent();
  b.must('quotes_accept', { quoteId: id });
  const made = b.must('quotes_convert', { quoteId: id, to: 'invoice' }).document.id;
  assert.deepEqual(b.must('quotes_get', { quoteId: id }).targets.map((x) => [x.id, x.kind]), [[made, 'invoice']]);
  const invoice = b.must('get_document', { documentId: made });
  assert.deepEqual(['replaces', 'replacedBy', 'targets'].filter((k) => k in invoice), []);
});

test('§H-TENANT: another company reads neither the offer nor its neighbours, also when a row points across', () => {
  const a = book();
  const c = book('Beispiel Treuhand AG', a.deps);
  const mine = a.sent();
  const theirs = c.sent();
  assert.equal(c.call('quotes_get', { workspaceId: c.workspaceId, quoteId: mine }).ok, false);
  a.deps.store.db.prepare('UPDATE document SET supersedes_id = ? WHERE id = ?').run(mine, theirs);
  assert.deepEqual(ends(a.must('quotes_get', { quoteId: mine })), [null, null]);
  assert.deepEqual(ends(c.must('quotes_get', { quoteId: theirs })), [null, null]);
});
