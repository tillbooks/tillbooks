/**
 * A stored field the page has emptied is sent as null, and null clears it, through the same door as the Studio's own
 * calls. Left out, it stays: that is what a partial patch means.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from './support.mjs';

test('null clears an e-mail, a VAT number, an address and a city; absent keeps them', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const call = (verb, input) => {
    const { body } = handleRest(verb, { workspaceId, ...input }, deps);
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };

  const { contact } = call('create_contact', {
    partyRole: 'customer', name: 'Schreinerei Probst', email: 'alt@probst.example', vatNumber: 'CHE-123.456.788 MWST',
    address: { street: 'Dorfstrasse', houseNo: '1', zip: '9999', city: 'Musterwil', country: 'CH' }, idempotencyKey: 'c1',
  });
  const read = () => call('get_contact', { contactId: contact.id }).contact;
  call('update_contact', { contactId: contact.id, patch: { name: 'Schreinerei Probst AG' } });
  assert.equal(read().email, 'alt@probst.example');
  call('update_contact', { contactId: contact.id, patch: { email: null, vatNumber: null, address: { street: '', houseNo: '', zip: '', city: '', country: '' } } });
  assert.equal(read().email, null);
  assert.equal(read().vatNumber, null);
  assert.ok(!Object.values(read().address ?? {}).some((v) => v), 'the address is empty');

  const { warehouse } = call('warehouse_create', { code: 'M-1', name: 'Musterlager', city: 'Musterwil', description: 'Halle', idempotencyKey: 'w1' });
  const changed = call('warehouse_update', { warehouseId: warehouse.id, patch: { city: null }, idempotencyKey: 'w2' }).warehouse;
  assert.equal(changed.city, null);
  assert.equal(changed.description, 'Halle');

  const { location } = call('location_create', { warehouseId: warehouse.id, code: 'T3', name: 'Annahme', locationType: 'staging', description: 'Tor 3', idempotencyKey: 'l1' });
  const node = () => call('location_tree', { warehouseId: warehouse.id }).tree.find((n) => n.id === location.id);
  assert.equal(node().description, 'Tor 3', 'the tree the page edits from carries it');
  call('location_update', { locationId: location.id, patch: { locationType: null, description: null }, idempotencyKey: 'l2' });
  assert.deepEqual([node().locationType, node().description], [null, null]);
});
