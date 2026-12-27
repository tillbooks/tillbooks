/**
 * The column «Stand» of Offene Posten (26.12.2026): `list_open_items { standing: true }` says, for each customer on the
 * list about whom something stands, whether they are blocked, paused or ended, over the limit, and who pays for them.
 *
 * What must hold: it is a read (no row of the book changes), bound to the book it is asked in, only there when asked for
 * (the list itself answers as before), and it names the paying head office only to somebody who may read contacts.
 * SYNTHETIC BY CONSTRUCTION: invented names and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world } from '../sales/customer-standing-support.mjs';

const everyRow = (db) =>
  JSON.stringify(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all()]),
  );
const marks = (w, input = {}) => w.must('list_open_items', { standing: true, ...input }).standing;
const of = (list, id) => list.find((m) => m.customerId === id);

test('blocked, paused, over the limit, paid by a head office: one row each, and nobody else is named', () => {
  const w = world();
  const [blocked, paused, over, branch, plain, within] = ['Sperr AG', 'Pause AG', 'Limite AG', 'Filiale AG', 'Ruhig AG', 'Rahmen AG'].map((n) => w.customer(n));
  const head = w.customer('Zentrale AG');
  for (const c of [blocked, paused, over, branch, plain, within]) w.late(c, 20, 100000);
  w.block(blocked, 'all', 'Zahlt nicht');
  w.must('contacts_set_standing', { contactId: paused, pausedFrom: '2026-07-01', pausedTo: '2026-08-31', idempotencyKey: w.key('pause') });
  w.must('contacts_set_credit_limit', { contactId: over, limitMinor: 50000, idempotencyKey: w.key('limit') });
  w.must('contacts_set_credit_limit', { contactId: within, limitMinor: 50000000, idempotencyKey: w.key('limit') });
  w.must('contacts_set_head_office', { contactId: branch, headOfficeId: head, headOfficePays: true, idempotencyKey: w.key('head') });

  const before = everyRow(w.store.db);
  const list = marks(w);
  assert.equal(everyRow(w.store.db), before, 'the read writes nothing');

  assert.deepEqual(list.map((m) => m.customerId).sort(), [blocked, paused, over, branch].sort(), 'a customer with nothing to say has no row');
  assert.deepEqual([of(list, blocked).state, typeof of(list, blocked).blockedAt, of(list, blocked).overLimit], ['blocked', 'string', false]);
  assert.deepEqual([of(list, paused).state, of(list, paused).pausedTo], ['paused', '2026-08-31']);
  assert.deepEqual([of(list, over).state, of(list, over).overLimit, of(list, over).creditLimitMinor], ['active', true, 50000]);
  assert.deepEqual([of(list, branch).state, of(list, branch).paidBy], ['active', { contactId: head, name: 'Zentrale AG' }]);
  // The same judgement as the single reads.
  assert.equal(w.must('contacts_standing', { contactId: blocked }).state, 'blocked');
  assert.ok(w.must('contacts_exposure', { contactId: over }).totalMinor > 50000);
  assert.ok(w.must('contacts_exposure', { contactId: within }).totalMinor < 50000000);
});

test('only when asked for: the list answers as before without the flag, and refuses a flag that is no yes or no', () => {
  const w = world();
  w.block(w.customer('Sperr AG'), 'all');
  const plain = w.must('list_open_items', {});
  assert.equal('standing' in plain, false);
  const { standing, standingAsOf, ...rest } = w.must('list_open_items', { standing: true });
  assert.deepEqual(rest, plain, 'everything else is the list as it was');
  assert.equal(standingAsOf, '2026-07-16');
  assert.equal('standingAsOf' in plain, false);
  assert.deepEqual(standing, [], 'a blocked customer who owes nothing is not on the list');
  assert.equal(w.run('list_open_items', { standing: 'yes' }).error, 'invalid_input');
  assert.equal('standing' in w.must('list_open_items', { standing: false }), false);
});

test('a filter narrows the marks with the list, and a pause that is over or a head office that does not pay says nothing', () => {
  const w = world();
  const [a, b, c] = ['Erste AG', 'Zweite AG', 'Dritte AG'].map((n) => w.customer(n));
  const head = w.customer('Zentrale AG');
  for (const x of [a, b, c]) w.late(x);
  w.block(a, 'orders');
  w.block(b, 'all');
  w.must('contacts_set_standing', { contactId: c, pausedFrom: '2026-06-01', pausedTo: '2026-06-30', idempotencyKey: w.key('pause') });
  w.must('contacts_set_head_office', { contactId: c, headOfficeId: head, headOfficePays: false, idempotencyKey: w.key('head') });
  assert.deepEqual(marks(w, { customerId: a }).map((m) => m.customerId), [a]);
  assert.deepEqual(marks(w).map((m) => m.customerId).sort(), [a, b].sort());
});

test('bound to its book: another book names none of these customers', () => {
  const w = world();
  const blocked = w.customer('Sperr AG');
  w.late(blocked);
  w.block(blocked, 'all');
  const other = world({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  if (other.store !== w.store) return assert.fail('the two books must share one file for this test');
  assert.notEqual(other.workspaceId, w.workspaceId);
  const theirs = other.customer('Fremd AG');
  other.late(theirs);
  assert.deepEqual(marks(other), []);
  assert.deepEqual(marks(w).map((m) => m.customerId), [blocked]);
  assert.equal(JSON.stringify(marks(other, {})).includes(blocked), false);
});

test('bound to its book: what another book wrote down about the same customer id is not read', () => {
  const w = world();
  const [free, blocked] = ['Freie AG', 'Sperr AG'].map((n) => w.customer(n));
  for (const c of [free, blocked]) w.late(c);
  const other = world({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  // The table itself allows a row per book and contact: only the binding keeps the neighbour's row out. It is written
  // first, so a read without the binding would meet it first.
  const theirs = w.store.db.prepare("INSERT INTO contact_standing (id, workspace_id, contact_id, block_scope, block_reason, blocked_at, credit_limit_minor, updated_at) VALUES (?, ?, ?, 'all', 'Nur im anderen Buch', '2026-07-01T08:00:00.000Z', 1, '2026-07-01T08:00:00.000Z')");
  for (const c of [free, blocked]) theirs.run(`cst-fremd-${c}`, other.workspaceId, c);
  w.must('contacts_set_standing', { contactId: blocked, pausedFrom: '2026-07-01', pausedTo: '2026-08-31', idempotencyKey: w.key('pause') });
  assert.deepEqual(marks(w).map((m) => [m.customerId, m.state, m.creditLimitMinor]), [[blocked, 'paused', null]], 'their own state, never the block of the other book');
});

test('the open items are collected once for all customers with a limit, not once for each', () => {
  // Counted in statements, not in time: how often the invoices of the book are read may not grow with the customers.
  const reads = (customers) => {
    const w = world();
    for (let n = 0; n < customers; n += 1) {
      const c = w.customer(`Limite ${n} AG`);
      w.late(c, 20, 100000);
      w.must('contacts_set_credit_limit', { contactId: c, limitMinor: 50000, idempotencyKey: w.key('limit') });
    }
    const real = w.store.db.prepare.bind(w.store.db);
    const seen = [];
    w.store.db.prepare = (sql) => (seen.push(sql.replace(/\s+/g, ' ')), real(sql));
    try {
      const list = marks(w);
      assert.deepEqual(list.map((m) => m.overLimit), Array(customers).fill(true));
      assert.ok(list.every((m) => w.must('contacts_exposure', { contactId: m.customerId }).totalMinor > m.creditLimitMinor));
      seen.length = 0;
      marks(w);
    } finally {
      w.store.db.prepare = real;
    }
    // Every statement over the allocations is part of collecting the open items; none of them asks about one customer.
    return seen.filter((sql) => /FROM payment_allocation/.test(sql)).length;
  };
  const [two, six] = [reads(2), reads(6)];
  assert.ok(two > 0, 'the statement this counts is really run');
  assert.equal(six, two);
});

test('a list of a past day carries the marks of today, and says so', () => {
  const w = world();
  const c = w.customer('Sperr AG');
  w.late(c, 40);
  w.block(c, 'all');
  const past = w.must('list_open_items', { standing: true, asOf: '2026-07-16' });
  const later = w.as(w.ctx.actor, '2026-09-01T08:00:00.000Z')('list_open_items', { standing: true, asOf: '2026-07-16' });
  assert.deepEqual([past.asOf, past.standingAsOf], ['2026-07-16', '2026-07-16']);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.deepEqual([later.asOf, later.standingAsOf, later.standing.map((m) => m.state)], ['2026-07-16', '2026-09-01', ['blocked']]);
  assert.match(getAction('list_open_items').summary, /standing is always of today, whatever asOf says/);
});

test('the right of the list is enough for the state and the limit; who pays is named only to a reader of contacts', () => {
  assert.equal(CAPABILITY_FOR_ACTION.list_open_items, 'read_sales');
  assert.equal(CAPABILITY_FOR_ACTION.contacts_standing, 'read_sales', 'the state and the limit are what this right already reads');
  assert.equal(CAPABILITY_FOR_ACTION.contacts_exposure, 'read_sales');
  assert.equal(CAPABILITY_FOR_ACTION.get_contact, 'read_master_data', 'the head office is a fact of the contact');
  const asked = (capabilities, tag) => {
    const deps = freshDeps();
    deps.actor = 'studio';
    const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', `st-${tag}`);
    let n = 0;
    const own = (verb, input = {}) => {
      const r = getAction(verb).run(deps, { workspaceId, idempotencyKey: `k-${tag}-${(n += 1)}`, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    own('vat_seed_defaults');
    own('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    own('set_creditor_profile', { creditorName: 'Muster Handel GmbH', address: { street: 'Werkgasse', buildingNo: '7', zip: '9876', town: 'Beispielstadt', country: 'CH' }, qrIban: 'CH4431999123000889012' });
    const address = { street: 'Lindenweg', houseNo: '4', zip: '1234', city: 'Musterdorf', country: 'CH' };
    const branch = own('create_contact', { partyRole: 'customer', kind: 'company', name: 'Filiale AG', address }).contact.id;
    const head = own('create_contact', { partyRole: 'customer', kind: 'company', name: 'Zentrale AG', address }).contact.id;
    const invoiceId = own('create_document', { type: 'invoice', contactId: branch, currency: 'CHF', dueDate: '2020-01-31', lines: [{ description: 'Montage', unitPriceMinor: 5000, taxCode: 'UST81' }] }).document.id;
    own('issue_invoice', { invoiceId });
    own('contacts_set_head_office', { contactId: branch, headOfficeId: head, headOfficePays: true });
    own('contacts_set_standing', { contactId: branch, blockScope: 'all', blockReason: 'Zahlt nicht' });
    const role = own('define_role', { name: `Rolle ${tag}`, capabilities });
    own('invite_member', { email: `${tag}@muster.example`, role: role.roleId });
    own('set_role', { memberId: own('list_members').members.find((m) => m.actorId === 'agent').memberId, role: role.roleId });
    return { answer: getAction('list_open_items').run({ ...deps, actor: 'agent' }, { workspaceId, standing: true }), branch, head };
  };
  const reader = asked(['read_sales'], 'lesen');
  assert.equal(reader.answer.ok, true, JSON.stringify(reader.answer));
  assert.deepEqual(reader.answer.standing.map((m) => [m.customerId, m.state, m.paidBy]), [[reader.branch, 'blocked', null]], 'the state, never the head office');
  assert.equal(JSON.stringify(reader.answer.standing).includes('Zentrale'), false);
  const both = asked(['read_sales', 'read_master_data'], 'beide');
  assert.deepEqual(both.answer.standing.map((m) => m.paidBy), [{ contactId: both.head, name: 'Zentrale AG' }]);
  const none = asked(['read_master_data'], 'stamm');
  assert.deepEqual([none.answer.error, 'standing' in none.answer], ['permission_denied', false]);
});
