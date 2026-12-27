/**
 * `expected` on `update_contact`, through the door the Studio uses: two people change one contact. Different fields
 * both stand; the same field is refused by name, nothing written, until the second person has seen the first one's
 * value. An erased contact takes no change, so a form that was open before cannot write the person back.
 *
 * Invented people in invented towns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from './support.mjs';

const HOME = { street: 'Dorfstrasse', houseNo: '1', zip: '9999', city: 'Musterwil', country: 'CH' };

function book() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const ask = (verb, input) => handleRest(verb, { workspaceId, ...input }, deps).body;
  const call = (verb, input) => {
    const body = ask(verb, input);
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const { contact } = call('create_contact', { partyRole: 'customer', name: 'Schreinerei Probst', email: 'alt@probst.example', address: HOME, idempotencyKey: 'c1' });
  const read = () => call('get_contact', { contactId: contact.id }).contact;
  const change = (patch, expected, contactId = contact.id) => ask('update_contact', { contactId, patch, ...(expected === undefined ? {} : { expected }) });
  return { deps, workspaceId, ask, call, contact, read, change };
}

test('two people change different fields: both stand', () => {
  const { read, change } = book();
  assert.equal(change({ name: 'Schreinerei Probst AG' }, { name: 'Schreinerei Probst' }).ok, true);
  assert.equal(change({ email: 'neu@probst.example' }, { email: 'alt@probst.example' }).ok, true);
  assert.deepEqual([read().name, read().email], ['Schreinerei Probst AG', 'neu@probst.example']);
});

test('the same field: refused with what stands now, nothing written; said again after seeing it, it goes', () => {
  const { contact, read, change } = book();
  change({ name: 'Probst Holzbau' }, { name: 'Schreinerei Probst' });
  const before = read();
  const refused = change({ name: 'Schreinerei Probst AG', email: null }, { name: 'Schreinerei Probst', email: 'alt@probst.example' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'value_changed');
  assert.deepEqual([refused.contactId, refused.changed], [contact.id, [{ field: 'name', expected: 'Schreinerei Probst', now: 'Probst Holzbau' }]]);
  assert.deepEqual(read(), before, 'the e-mail was not cleared either');
  assert.equal(change({ name: 'Schreinerei Probst AG' }, { name: 'Probst Holzbau' }).ok, true);
  assert.equal(read().name, 'Schreinerei Probst AG');
});

test('the same change sent twice, after a lost answer, is no conflict', () => {
  const { change } = book();
  for (let i = 0; i < 2; i += 1) assert.equal(change({ name: 'Schreinerei Probst AG', email: null, address: {} }, { name: 'Schreinerei Probst', email: 'alt@probst.example', address: HOME }).ok, true);
});

test('the address is one value; blanks are none; without `expected` a caller writes as before', () => {
  const { read, change } = book();
  assert.equal(change({ address: { ...HOME, houseNo: '2' } }, { address: { ...HOME, street: ' Dorfstrasse ' } }).ok, true, 'compared as stored');
  const moved = change({ address: { ...HOME, houseNo: '3' } }, { address: HOME });
  assert.equal(moved.error, 'value_changed');
  assert.deepEqual(moved.changed.map((c) => [c.field, c.now.houseNo]), [['address', '2']]);
  assert.equal(change({ address: null }).ok, true, 'null clears it too');
  assert.equal(read().address, null);
  assert.equal(change({ address: HOME }, { address: null }).ok, true);
  assert.equal(change({ address: {} }, { address: { street: 'Dorfstrasse', houseNo: '1', zip: '9999', city: 'Musterwil', country: 'CH' }, vatNumber: '' }).ok, true);
  assert.equal(change({ roles: ['b', 'a'] }, { roles: [] }).ok, true);
  assert.equal(change({ email: 'x@probst.example' }, { roles: ['a', 'b'] }).ok, true, 'the order of roles does not count');
});

test('how the days are counted is a value of its own: plain days are none, and cleared days take it along', () => {
  const { read, change } = book();
  assert.equal(change({ paymentTermsDays: 30, paymentTermsRule: 'month_end_days' }, { paymentTermsDays: null, paymentTermsRule: 'days' }).ok, true);
  const refused = change({ paymentTermsDays: 45, paymentTermsRule: 'days' }, { paymentTermsDays: 30, paymentTermsRule: null });
  assert.deepEqual([refused.error, refused.changed], ['value_changed', [{ field: 'paymentTermsDays', expected: 30, now: 30 }, { field: 'paymentTermsRule', expected: null, now: 'month_end_days' }]]);
  assert.deepEqual([read().paymentTermsDays, read().paymentTermsRule], [30, 'month_end_days']);
  for (let i = 0; i < 2; i += 1) assert.equal(change({ paymentTermsDays: null }, { paymentTermsDays: 30, paymentTermsRule: 'month_end_days' }).ok, true, 'sent twice');
  assert.deepEqual([read().paymentTermsDays, read().paymentTermsRule], [null, undefined]);
  assert.equal(change({ name: 'Anders' }, { paymentTermsRule: 'Monatsende' }).error, 'invalid_input');
  // Half of what stands is what I write: still another answer than the one I saw, and it is said whole.
  const terms = (paymentTermsDays, paymentTermsRule) => ({ paymentTermsDays, paymentTermsRule });
  for (const [stood, theirs, mine] of [
    [terms(30, 'month_end_days'), terms(10, 'days'), terms(45, 'days')],
    [terms(30, 'days'), terms(45, 'month_end_days'), terms(45, 'days_month_end')],
    [terms(30, 'days'), terms(30, 'month_end_days'), terms(45, 'month_end_days')],
    [terms(30, 'month_end_days'), terms(null, 'days'), terms(45, 'days')],
  ]) {
    change(stood);
    change(theirs);
    const { error, changed } = change(mine, stood);
    assert.deepEqual([error, changed.map((c) => [c.field, c.now ?? null])], ['value_changed', [['paymentTermsDays', theirs.paymentTermsDays], ['paymentTermsRule', theirs.paymentTermsRule === 'days' ? null : theirs.paymentTermsRule]]]);
    assert.equal(change(mine, theirs).ok, true);
    assert.equal(change(mine, theirs).ok, true, 'sent twice');
  }
});

test('an expectation nobody could have is refused by name, never dropped', () => {
  const { read, change } = book();
  const before = read();
  for (const [expected, field] of [[{ nmae: 'x' }, 'nmae'], [{ name: 5 }, 'name'], [{ address: 'Dorfstrasse 1' }, 'address'], [{ address: { zip: 9999 } }, 'address'], [[], 'expected'], ['x', 'expected']]) {
    const refused = change({ name: 'Anders' }, expected);
    assert.equal(refused.ok, false, JSON.stringify(expected));
    if (refused.error === 'invalid_input' && refused.field !== undefined) assert.equal(refused.field, field, JSON.stringify(refused));
  }
  assert.deepEqual(read(), before);
});

test('an erased contact takes no change, with `expected` or without', () => {
  const { deps, workspaceId, contact, read, change } = book();
  // An erasure is a person's act: an agent's would only be a proposal.
  const erased = handleRest('contacts_anonymise', { workspaceId, contactId: contact.id, idempotencyKey: 'x' }, { ...deps, actor: 'studio' }).body;
  assert.equal(erased.ok, true, JSON.stringify(erased));
  const before = read();
  assert.equal(before.name, 'Anonymisiert');
  // A form that holds something typed about the person learns it from the read, and lets it go.
  assert.equal(handleRest('get_contact', { workspaceId, contactId: contact.id }, deps).body.erased, true);
  const { contact: other } = handleRest('create_contact', { workspaceId, partyRole: 'customer', name: 'Gartenbau Muster', idempotencyKey: 'c2' }, deps).body;
  assert.equal('erased' in handleRest('get_contact', { workspaceId, contactId: other.id }, deps).body, false);
  for (const expected of [undefined, { name: 'Schreinerei Probst' }, { name: 'Anonymisiert' }]) {
    const refused = change({ name: 'Schreinerei Probst AG', email: 'alt@probst.example' }, expected);
    assert.deepEqual([refused.ok, refused.error, refused.contactId], [false, 'contact_erased', contact.id]);
  }
  assert.deepEqual(read(), before);
});

test('a change that would only become a Vorschlag is refused before it is filed: an outdated value, a merged contact, an erased one', () => {
  const { deps, workspaceId, contact, change } = book();
  // A segment with a price list decides what the customer pays: an agent's change of it is a proposal.
  const person = (verb, input) => {
    const body = handleRest(verb, { workspaceId, ...input }, { ...deps, actor: 'studio' }).body;
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const { item } = person('create_item', { name: 'Musterbrett', defaultUnitPriceMinor: 1000, idempotencyKey: 'i1' });
  const { priceList } = person('price_lists_upsert', { name: 'Grosskunden', segment: 'Grosskunde', idempotencyKey: 'l1' });
  person('price_lists_set_price', { priceListId: priceList.id, itemId: item.id, priceMinor: 900, validFrom: '2026-01-01', idempotencyKey: 'p1' });
  const filed = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'update_contact'").get(workspaceId).n;
  assert.equal(change({ segments: ['Grosskunde'] }, { segments: ['Stammkunde'] }).error, 'value_changed');
  assert.equal(filed(), 0);
  assert.equal(change({ segments: ['Grosskunde'] }, { segments: [] }).drafted, true);
  assert.equal(filed(), 1, 'with the value that stands it is filed, so the refusal above came first');
  const { contact: twin } = person('create_contact', { partyRole: 'customer', name: 'Schreinerei Probst', idempotencyKey: 'c2' });
  person('contacts_merge', { sourceId: twin.id, targetId: contact.id, idempotencyKey: 'm1' });
  const retired = change({ segments: ['Grosskunde'] }, undefined, twin.id);
  assert.deepEqual([retired.error, retired.survivorId, filed()], ['contact_merged', contact.id, 1]);
  handleRest('contacts_anonymise', { workspaceId, contactId: contact.id, idempotencyKey: 'x' }, { ...deps, actor: 'studio' });
  assert.equal(change({ segments: ['Grosskunde'] }).error, 'contact_erased');
  assert.equal(filed(), 1);
});

test('the comparison and the write see one state of the book: no other writer comes between them', () => {
  const { deps, contact, change } = book();
  const { db } = deps.store;
  const prepare = db.prepare.bind(db);
  const seen = [];
  db.prepare = (sql) => {
    if (/FROM contact WHERE|UPDATE contact SET/.test(sql)) seen.push([/^UPDATE/.test(sql.trim()) ? 'write' : 'read', db.inTransaction]);
    return prepare(sql);
  };
  assert.equal(change({ name: 'Schreinerei Probst AG' }, { name: 'Schreinerei Probst' }).ok, true, contact.id);
  db.prepare = prepare;
  const write = seen.findIndex(([what]) => what === 'write');
  assert.ok(write > 0, 'the write was seen');
  // From the last read before the write back to the first inside the transaction: the comparison is among them.
  const inside = seen.slice(0, write).filter(([, tx]) => tx);
  assert.ok(inside.length > 0 && seen[write][1], JSON.stringify(seen));
});

test('one key, one write: a copy of a send that arrives late, with its own number, changes nothing', () => {
  const { contact, read, ask } = book();
  const send = (name, expected, idempotencyKey, attempt) => ask('update_contact', { contactId: contact.id, patch: { name }, expected: { name: expected }, idempotencyKey, attempt });
  assert.equal(send('Probst X', 'Schreinerei Probst', 'save-1', 2).ok, true);
  assert.equal(send('Schreinerei Probst', 'Probst X', 'save-2', 3).ok, true);
  assert.equal(send('Probst X', 'Schreinerei Probst', 'save-1', 1).error, 'idempotency_key_conflict');
  assert.equal(read().name, 'Schreinerei Probst');
});

test('only the erasure makes a contact erased, not its name', () => {
  const { read, change } = book();
  assert.equal(change({ name: 'Anonymisiert', email: null, address: null }).ok, true);
  assert.equal(change({ name: 'Schreinerei Probst' }).ok, true);
  assert.equal(read().name, 'Schreinerei Probst');
});

test('another company sees neither the contact nor what stands in it', () => {
  const { deps, contact } = book();
  const other = mintWorkspace(deps, 'Gartenbau Muster', 'ws-2');
  const refused = handleRest('update_contact', { workspaceId: other.workspaceId, contactId: contact.id, patch: { name: 'X' }, expected: { name: 'Y' } }, deps).body;
  assert.equal(refused.error, 'not_found');
  assert.ok(!JSON.stringify(refused).includes('Probst'));
});
