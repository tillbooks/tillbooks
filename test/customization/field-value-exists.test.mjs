/**
 * An own field takes no value that cannot be: a day that is on no calendar, a contact the company does not have. A record
 * saved again with the contact it holds is not refused for what became of that contact.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

test('impossible days and unknown contacts are refused, real ones are kept', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const other = mintWorkspace(deps, 'Andere Firma', 'ws2').workspaceId;
  const call = (verb, input) => handleRest(verb, { workspaceId, ...input }, deps).body;
  const contact = (ws, name) => handleRest('create_contact', { workspaceId: ws, partyRole: 'customer', name, idempotencyKey: name }, deps).body.contact.id;
  const [entityId, partner, stranger] = [contact(workspaceId, 'Probst AG'), contact(workspaceId, 'Muster AG'), contact(other, 'Fremd AG')];
  const field = (key, type) => assert.equal(call('define_field', { entityKind: 'contact', key, labelI18n: { 'de-CH': key, en: key }, type }).ok, true);
  field('geprueft_am', 'date');
  field('vermittler', 'contact_ref');
  const set = (fieldKey, value) => call('set_field_value', { entityKind: 'contact', entityId, fieldKey, value });

  for (const day of ['2026-02-31', '2026-02-29', '2026-13-01', '2026-04-31']) assert.equal(set('geprueft_am', day).error, 'invalid_value', day);
  for (const day of ['2028-02-29', '2026-12-31']) assert.equal(set('geprueft_am', day).ok, true, day);

  for (const id of ['gibt_es_nicht', stranger]) assert.deepEqual([set('vermittler', id).error, set('vermittler', id).reason], ['invalid_value', 'no_such_contact'], id);
  assert.equal(set('vermittler', partner).ok, true);
  deps.store.db.prepare("UPDATE custom_field_value SET value = '\"weg\"' WHERE value = ?").run(JSON.stringify(partner));
  assert.equal(set('vermittler', 'weg').ok, true, 'the value it holds stays');
});
