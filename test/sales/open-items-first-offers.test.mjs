// @ts-nocheck
// D172 (26.12.2026): the three first offers of the open items line are the company's settings, with the values the
// screen had fixed as their defaults. They shape an offer only: the engine's own acts are judged as before, which the
// last test pins (a block of every reach is still accepted, whatever the setting says). Invented names only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './customer-standing-support.mjs';

const read = (w, key) => w.must('settings_get', { key }).setting.value;

test('each offer has the value the screen had fixed as its default', () => {
  const w = world();
  assert.equal(read(w, 'open_items.more_time_days'), '14, 30, 60');
  assert.equal(read(w, 'contacts.pause_until'), 'end_of_next_month');
  assert.equal(read(w, 'contacts.block_scope'), 'all');
});

test('a company sets its own, and a value outside the choices is refused', () => {
  const w = world();
  w.set('open_items.more_time_days', '7, 21');
  w.set('contacts.pause_until', 'days_30');
  w.set('contacts.block_scope', 'orders');
  assert.deepEqual(['open_items.more_time_days', 'contacts.pause_until', 'contacts.block_scope'].map((k) => read(w, k)), ['7, 21', 'days_30', 'orders']);
  for (const [key, value] of [['contacts.pause_until', 'forever'], ['contacts.block_scope', 'nothing'], ['open_items.more_time_days', 14]]) {
    const refused = w.run('settings_set', { key, value, idempotencyKey: `bad-${key}` });
    assert.equal(refused.ok, false, `${key} = ${JSON.stringify(value)} must be refused`);
  }
  assert.equal(read(w, 'contacts.block_scope'), 'orders');
});

test('the setting offers and decides nothing: a block of any reach is accepted as before', () => {
  const w = world();
  w.set('contacts.block_scope', 'orders');
  const contactId = w.customer();
  w.block(contactId, 'all');
  assert.equal(w.must('contacts_standing', { contactId }).block.scope, 'all');
});

test('what a block from the line stops is a person\'s to change: an agent is refused and the value stays', () => {
  const w = world();
  const refused = w.as('agent')('settings_set', { key: 'contacts.block_scope', value: 'orders', idempotencyKey: 'agent-1' });
  assert.deepEqual([refused.ok, refused.error], [false, 'human_only'], JSON.stringify(refused));
  assert.equal(read(w, 'contacts.block_scope'), 'all');
  // The other two offers stop nothing, so an agent may shape them like any setting of their kind.
  assert.notEqual(w.as('agent')('settings_set', { key: 'contacts.pause_until', value: 'days_30', idempotencyKey: 'agent-2' }).error, 'human_only');
  // A person still sets it.
  w.set('contacts.block_scope', 'orders');
  assert.equal(read(w, 'contacts.block_scope'), 'orders');
});
