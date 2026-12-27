// @ts-nocheck
/**
 * US-C00.H1 (D344): the relation itself: its shape, its refusals, what a merge and an erasure do to it, and who may set it.
 * What it lets a payment do is held in `test/payments/head-office-payment.test.mjs`. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setHeadOffice, getContact, createContact, updateContact, archiveContact, mergeContacts, anonymiseContact } from '../../dist/core/sales/index.js';
import { headOfficePaysFor } from '../../dist/core/sales/headOffice.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { DIAL_CAPABILITY_FOR_ACTION } from '../../dist/core/agent/dialMap.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { NOT_AUTOMATABLE } from '../../dist/core/automation/denylist.js';
import { setup, newWorkspace } from './support.mjs';

const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
let n = 0;
const company = (t, name, over = {}) => must(createContact(t.ctx, { partyRole: 'customer', name, idempotencyKey: `c-${name}`, ...over }), name).contact.id;
const set = (t, contactId, headOfficeId, pays = true, key = `k${(n += 1)}`) =>
  setHeadOffice(t.ctx, { contactId, headOfficeId, ...(headOfficeId === null ? {} : { headOfficePays: pays }), idempotencyKey: key });
const relations = (t) =>
  t.store.db
    .prepare('SELECT contact_id AS c, head_office_id AS h, head_office_pays AS p FROM contact_head_office WHERE workspace_id = ? ORDER BY contact_id')
    .all(t.workspaceId);
const world = () => {
  const t = setup();
  return { t, head: company(t, 'Dach AG'), north: company(t, 'Nord AG'), south: company(t, 'Süd AG') };
};

test('set, read from both sides, change and end; the same call twice writes once', () => {
  const { t, head, north, south } = world();
  const audit = [];
  const record = t.ctx.audit.record.bind(t.ctx.audit);
  t.ctx.audit = { ...t.ctx.audit, record: (e) => (audit.push([e.entityId, e.action]), record(e)) };
  const first = must(set(t, north, head, true, 'one'), 'set');
  assert.deepEqual(first.headOffice, { contactId: head, name: 'Dach AG', pays: true });
  assert.deepEqual(must(set(t, north, head, true, 'one'), 'replay'), first);
  must(set(t, north, head, true, 'two'), 'the same again under another key');
  must(set(t, south, head, false), 'south belongs only');
  assert.deepEqual(must(getContact(t.ctx, { contactId: head }), 'head').branches, [
    { contactId: north, name: 'Nord AG', headOfficePays: true },
    { contactId: south, name: 'Süd AG', headOfficePays: false },
  ]);
  assert.equal(must(getContact(t.ctx, { contactId: head }), 'head').headOffice, null);
  assert.deepEqual([headOfficePaysFor(t.ctx, head, north), headOfficePaysFor(t.ctx, head, south), headOfficePaysFor(t.ctx, north, head)], [true, false, false]);
  assert.equal(must(set(t, north, null), 'end').headOffice, null);
  must(set(t, north, null), 'ending what is not there');
  assert.deepEqual(relations(t), [{ c: south, h: head, p: 0 }]);
  assert.deepEqual(audit, [[north, 'head_office_set_paying'], [south, 'head_office_set'], [north, 'head_office_end']]);
});

test('ending is said, never read out of a missing field', () => {
  const { t, head, north } = world();
  must(set(t, north, head), 'set');
  const res = setHeadOffice(t.ctx, { contactId: north, idempotencyKey: 'x' });
  assert.deepEqual([res.error, res.field], ['invalid_input', 'headOfficeId']);
  assert.equal(setHeadOffice(t.ctx, { contactId: north, headOfficeId: null, headOfficePays: true, idempotencyKey: 'y' }).field, 'headOfficePays');
  assert.equal(relations(t).length, 1);
});

test('one level, two live companies: every other shape is refused by name', () => {
  const { t, head, north, south } = world();
  const person = company(t, 'Erika Beispiel', { kind: 'person' });
  const old = company(t, 'Alt AG');
  must(archiveContact(t.ctx, { contactId: old }), 'archive');
  const gone = company(t, 'Weg AG');
  must(anonymiseContact(t.ctx, { contactId: gone, idempotencyKey: 'an' }), 'erase');
  const dup = company(t, 'Dach AG Doppel');
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: head, idempotencyKey: 'm' }), 'merge');
  must(set(t, north, head), 'north under head');
  const why = (r) => [r.error, r.why];
  assert.deepEqual(why(set(t, head, head)), ['invalid_head_office', 'self']);
  assert.deepEqual(why(set(t, south, person)), ['invalid_head_office', 'not_company']);
  assert.deepEqual(why(set(t, person, south)), ['invalid_head_office', 'not_company']);
  assert.deepEqual(why(set(t, south, north)), ['invalid_head_office', 'is_branch']);
  assert.deepEqual(why(set(t, head, south)), ['invalid_head_office', 'has_branches']);
  assert.deepEqual(why(set(t, head, north)), ['invalid_head_office', 'is_branch'], 'no loop');
  assert.deepEqual(why(set(t, south, old)), ['invalid_head_office', 'archived']);
  assert.deepEqual(why(set(t, south, gone)), ['invalid_head_office', 'erased']);
  assert.deepEqual([set(t, south, dup).error, set(t, south, dup).survivorId], ['contact_merged', head]);
  assert.equal(set(t, south, 'contact_none').error, 'not_found');
  assert.deepEqual(relations(t), [{ c: north, h: head, p: 1 }]);
  // A company in a relation cannot become a person; without one it can.
  assert.equal(updateContact(t.ctx, { contactId: head, patch: { kind: 'person' } }).why, 'not_company');
  assert.equal(updateContact(t.ctx, { contactId: north, patch: { kind: 'person' } }).why, 'not_company');
  must(updateContact(t.ctx, { contactId: south, patch: { kind: 'person' } }), 'south');
});

test('a relation reads as no when a contact in it can no longer stand for a payment', () => {
  const { t, head, north } = world();
  must(set(t, north, head), 'set');
  t.store.db.prepare("UPDATE contact SET kind = 'person' WHERE id = ?").run(head);
  assert.equal(headOfficePaysFor(t.ctx, head, north), false);
});

test('merge: the duplicate relation moves unless the survivor has one; a loop or a second level ends and is named', () => {
  const told = (t, id, action) => t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = ?").get(t.workspaceId, id, action).n;
  const merge = (t, sourceId, targetId) => must(mergeContacts(t.ctx, { sourceId, targetId, idempotencyKey: 'm' }), 'merge').merged;
  {
    const { t, head, north, south } = world();
    must(set(t, north, head), 'set');
    assert.equal(merge(t, north, south).headOfficeRelationsEnded, undefined);
    assert.deepEqual(relations(t), [{ c: south, h: head, p: 1 }], 'the branch duplicate moves');
    assert.equal(told(t, south, 'head_office_set_paying'), 1, 'another company is paid for from here on: its own chain says so');
  }
  {
    const { t, head, north, south } = world();
    must(set(t, north, head), 'set');
    merge(t, head, south);
    assert.deepEqual(relations(t), [{ c: north, h: south, p: 1 }], 'the head office duplicate moves');
    assert.equal(told(t, north, 'head_office_set_paying'), 2, 'set by a person, then paid by another company through the merge');
  }
  {
    const { t, head, north, south } = world();
    const other = company(t, 'Anderes Dach AG');
    must(set(t, north, head), 'n');
    must(set(t, south, other, false), 's');
    assert.deepEqual(merge(t, north, south).headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head }]);
    assert.deepEqual(relations(t), [{ c: south, h: other, p: 0 }], 'the survivor keeps its own word');
  }
  {
    const { t, head, north, south } = world();
    must(set(t, north, head), 'n');
    must(set(t, south, head), 's');
    assert.deepEqual(merge(t, head, north).headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head }], 'its own head office would be itself');
    assert.deepEqual(relations(t), [{ c: south, h: north, p: 1 }], 'the other branch follows');
  }
  {
    const { t, head, north } = world();
    must(set(t, north, head), 'n');
    merge(t, north, head);
    assert.deepEqual(relations(t), []);
  }
  {
    // The survivor is a branch: the duplicate's own branches would be a second level.
    const { t, head, north, south } = world();
    const top = company(t, 'Oberstes Dach AG');
    must(set(t, north, head), 'n');
    must(set(t, south, top), 's');
    assert.deepEqual(merge(t, head, south).headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head }]);
    assert.deepEqual(relations(t), [{ c: south, h: top, p: 1 }]);
  }
  {
    // The survivor is a head office: the duplicate's own head office would be a second level.
    const { t, head, north, south } = world();
    const top = company(t, 'Oberstes Dach AG');
    must(set(t, north, head), 'n');
    must(set(t, south, top), 's');
    assert.deepEqual(merge(t, south, head).headOfficeRelationsEnded, [{ contactId: south, headOfficeId: top }]);
    assert.deepEqual(relations(t), [{ c: north, h: head, p: 1 }]);
  }
  {
    const { t, head, north } = world();
    const person = company(t, 'Erika Beispiel', { kind: 'person' });
    must(set(t, north, head), 'n');
    merge(t, north, person);
    assert.deepEqual(relations(t), [], 'a person carries no relation');
  }
});

test('merge: a link somebody ended stays ended, the answer names it, and it can be set again', () => {
  const merge = (t, sourceId, targetId, key) => must(mergeContacts(t.ctx, { sourceId, targetId, idempotencyKey: key }), 'merge').merged;
  const { t, head, north, south } = world();
  must(set(t, south, head), 's');
  must(set(t, south, null), 'end');
  must(set(t, north, head), 'n');
  assert.deepEqual(merge(t, north, south, 'm').headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head, why: 'ended_before' }]);
  assert.deepEqual(relations(t), []);
  assert.equal(headOfficePaysFor(t.ctx, head, south), false, 'nobody pays for it');
  // Said again by a person: from here on it counts, through the next merge too.
  must(set(t, south, head), 'again');
  const third = company(t, 'Filiale Dritte AG');
  assert.equal(merge(t, south, third, 'm2').headOfficeRelationsEnded, undefined);
  assert.deepEqual(relations(t), [{ c: third, h: head, p: 1 }], 'a survivor nobody said anything about takes the link');
});

test('merge: what another company\'s book says about the same id ends nothing here', () => {
  const { t, head, north, south } = world();
  must(set(t, north, head), 'n');
  const ctx = newWorkspace(t.deps, 'Andere Firma GmbH');
  ctx.audit.record({ entityKind: 'contact', entityId: south, action: 'head_office_end', actor: ctx.actor, at: ctx.clock.now() });
  assert.equal(must(mergeContacts(t.ctx, { sourceId: north, targetId: south, idempotencyKey: 'm' }), 'merge').merged.headOfficeRelationsEnded, undefined);
  assert.deepEqual(relations(t), [{ c: south, h: head, p: 1 }]);
});

test('merge: a link stays ended through a chain of merges, whichever of the merged contacts it was ended on', () => {
  const merge = (t, sourceId, targetId, key) => must(mergeContacts(t.ctx, { sourceId, targetId, idempotencyKey: key }), 'merge').merged;
  const { t, head, north, south } = world();
  const third = company(t, 'Filiale Dritte AG');
  must(set(t, south, head), 's');
  must(set(t, south, null), 'end');
  must(set(t, north, head), 'n');
  merge(t, south, third, 'm1');
  assert.deepEqual(merge(t, north, third, 'm2').headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head, why: 'ended_before' }]);
  assert.deepEqual(relations(t), []);
});

test('erasure: the erased contact leaves the relation, as head office and as branch', () => {
  const { t, head, north, south } = world();
  must(set(t, north, head), 'n');
  must(set(t, south, head), 's');
  assert.equal(must(anonymiseContact(t.ctx, { contactId: north, idempotencyKey: 'a1' }), 'branch').revoked.headOfficeRelations, 1);
  assert.deepEqual(relations(t), [{ c: south, h: head, p: 1 }]);
  assert.equal(must(anonymiseContact(t.ctx, { contactId: head, idempotencyKey: 'a2' }), 'head').revoked.headOfficeRelations, 1);
  assert.deepEqual(relations(t), []);
});

test('§H-TENANT, and who may set it: a person with master data AND payments, an agent only as a draft, a rule never', () => {
  const { t, head, north } = world();
  const ctx = newWorkspace(t.deps, 'Nachbar AG');
  assert.equal(setHeadOffice(ctx, { contactId: north, headOfficeId: head, headOfficePays: true, idempotencyKey: 'z' }).error, 'not_found');
  must(set(t, north, head), 'set');
  assert.equal(setHeadOffice(ctx, { contactId: north, headOfficeId: null, idempotencyKey: 'z2' }).error, 'not_found');
  assert.equal(relations(t).length, 1);
  assert.deepEqual(CAPABILITY_FOR_ACTION.contacts_set_head_office, ['manage_master_data', 'pay']);
  assert.equal(DIAL_CAPABILITY_FOR_ACTION.contacts_set_head_office, 'pay');
  assert.equal(NOT_AUTOMATABLE.has('contacts_set_head_office'), true);
});

test('on every face null ends it and a field that is not there is refused', () => {
  const { t, head, north } = world();
  const faces = {
    registry: (input) => getAction('contacts_set_head_office').run(t.deps, input),
    rest: (input) => handleRest('contacts_set_head_office', input, t.deps).body,
    agent: (input) => handleRest('contacts_set_head_office', input, { ...t.deps, actor: 'agent' }).body,
  };
  for (const [face, run] of Object.entries(faces)) {
    must(set(t, north, head), face);
    const call = { workspaceId: t.workspaceId, contactId: north, idempotencyKey: `end-${face}` };
    const missing = run(call);
    assert.deepEqual([missing.error, missing.field], ['invalid_input', 'headOfficeId'], face);
    assert.equal(relations(t).length, 1, face);
    const ended = must(run({ ...call, idempotencyKey: `end2-${face}`, headOfficeId: null }), face);
    if (face === 'agent') must(getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: ended.actionId }), 'approve');
    else assert.equal(ended.headOffice, null, face);
    assert.deepEqual(relations(t), [], face);
  }
});

test('a proposal holds the relation it saw: set, changed or ended since, its approval replaces nothing and asks again', () => {
  const { t, head, north, south } = world();
  const propose = (key) => must(handleRest('contacts_set_head_office', { workspaceId: t.workspaceId, contactId: north, headOfficeId: head, headOfficePays: true, idempotencyKey: key }, { ...t.deps, actor: 'agent' }).body, key);
  const approve = (d) => getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: d.actionId });
  for (const [what, before, since] of [
    ['set since', null, () => set(t, north, south, false)],
    ['paying since', [south, false], () => set(t, north, south, true)],
    ['ended since', [south, true], () => set(t, north, null)],
  ]) {
    must(before === null ? set(t, north, null) : set(t, north, ...before), what);
    const d = propose(what);
    must(since(), what);
    const stands = relations(t);
    assert.equal(approve(d).error, 'vorschlag_stale', what);
    assert.deepEqual(relations(t), stands, what);
    // Asked again under the same key: a fresh proposal on what stands now, which books.
    const again = propose(what);
    assert.notEqual(again.actionId, d.actionId, what);
    must(approve(again), what);
    assert.deepEqual(relations(t), [{ c: north, h: head, p: 1 }], what);
  }
  // Another company's relation is none of its business.
  const third = company(t, 'West AG');
  must(set(t, north, null));
  const d = propose('unrelated');
  must(set(t, third, south, true));
  must(approve(d), 'unrelated');
});
