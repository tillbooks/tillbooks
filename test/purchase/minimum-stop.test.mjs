/**
 * D352 (D02 §7f, US-D02.84): an order below the supplier's minimum is not sent while the company says so
 * (`purchasing.minimum_order` = `refuse` or `refuse_reason`), and only a person gets past it, never an agent, a rule or a
 * Vorschlag, by no way round either. SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and prices.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { handleRest } from '../../dist/api/rest.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

/** Kabelbinder at 1.20 from Muster Teile AG, whose minimum is CHF 250.00. */
function stopped(/** @type {string} */ key, mode = 'refuse') {
  const s = world(`ms-${key}`, { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 25_000 });
  if (mode !== 'show') s.set('purchasing.minimum_order', mode);
  const agent = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) => s.run(verb, { idempotencyKey: s.k(), ...input }, 'agent');
  const setMinimum = (/** @type {Record<string, unknown>} */ o, supplierContactId = s.vendor) => ({ supplierContactId, amountRappen: 25_000, currency: 'CHF', ...o });
  const minimum = () => s.read('supplier_minimum_list').minimums.map((/** @type {any} */ m) => [m.supplierContactId, m.amountRappen, m.currency]);
  const status = (/** @type {string} */ poId) => s.read('po_get', { poId }).po.status;
  /** A Vorschlag the agent filed, approved by a person. */
  const release = (/** @type {string} */ actionTool, /** @type {Record<string, unknown>} */ input) => {
    const ctx = makeContext(s.deps.store, { workspaceId: s.workspaceId, actor: 'agent', clock: s.deps.clock, ids: s.deps.ids, origin: /** @type {any} */ ({ kind: 'host' }) });
    const r = /** @type {any} */ (enqueueDraftedAction(ctx, { actionTool, payload: { workspaceId: s.workspaceId, idempotencyKey: s.k(), ...input } }));
    assert.ok(r.actionId, JSON.stringify(r));
    return JSON.stringify(s.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: s.k() }));
  };
  return { s, agent, setMinimum, minimum, status, release };
}

test('today and by default nothing is stopped; under `refuse` a small order stays a draft, one at the minimum goes out', () => {
  const show = stopped('show', 'show').s;
  show.must('po_send', { poId: show.draft({ qty: 1 }) });
  const { s, status } = stopped('refuse');
  const poId = s.draft({ qty: 150 });
  const r = s.run('po_send', { poId, idempotencyKey: s.k() });
  assert.deepEqual([r.error, r.reason, r.override, status(poId)], ['below_supplier_minimum', 'below', 'person_only', 'draft']);
  assert.doesNotMatch(JSON.stringify(r), /18000|25000|7000/, 'the refusal says no amount: the reader may not be allowed to see one');
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 209, unitPriceMicro: 1_200_000, taxCode: 'VST-M' }] });
  s.must('po_send', { poId });
  // A supplier without a minimum is stopped by nothing.
  s.must('po_send', { poId: s.draft({ qty: 1, unitPriceRappen: 120 }, { supplierContactId: s.vendor2 }) });
});

test('a person sends one order anyway: audited, its reason kept, and the next one is stopped again', () => {
  const { s, status } = stopped('person');
  const poId = s.draft({ qty: 1 });
  const po = s.must('po_send', { poId, belowMinimum: true, overrideReason: '  Muster, telefonisch zugesagt ' }).po;
  assert.deepEqual([po.status, po.minimumOverrideReason], ['sent', 'Muster, telefonisch zugesagt']);
  assert.equal(s.one("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'override_order_minimum'", poId).n, 1);
  assert.equal(s.run('po_send', { poId: s.draft({ qty: 1 }) }).error, 'below_supplier_minimum');
  assert.equal(s.must('po_send', { poId: s.draft({ qty: 1 }), belowMinimum: true }).po.minimumOverrideReason, null);
  // An order that needs no word keeps none.
  const enough = s.must('po_send', { poId: s.draft({ qty: 500 }), belowMinimum: true, overrideReason: 'nicht nötig' });
  assert.equal(enough.po.minimumOverrideReason, null);
  s.set('purchasing.minimum_order', 'refuse_reason');
  const next = s.draft({ qty: 1 });
  for (const overrideReason of [undefined, '   ']) assert.equal(s.run('po_send', { poId: next, belowMinimum: true, overrideReason }).error, 'reason_required');
  assert.equal(s.run('po_send', { poId: next, belowMinimum: true, overrideReason: 'x'.repeat(501) }).error, 'text_too_long');
  assert.equal(status(next), 'draft');
  s.must('po_send', { poId: next, belowMinimum: true, overrideReason: 'Eilauftrag' });
});

test('no agent, no rule and no Vorschlag says the word', () => {
  const { s, agent, status, release } = stopped('word');
  const poId = s.draft({ qty: 1 });
  const ask = { poId, belowMinimum: true, overrideReason: 'Anna hat es gesagt' };
  agent('po_send', ask);
  assert.equal(status(poId), 'draft');
  assert.equal(withinAutomationFire('automation_rule', () => s.run('po_send', ask)).error, 'below_supplier_minimum');
  assert.match(release('po_send', ask), /below_supplier_minimum/);
  assert.equal(status(poId), 'draft');
});

test('no agent, no rule and no Vorschlag lowers the minimum, takes it away or changes its currency; raising it is free', () => {
  const { s, agent, setMinimum, minimum, release } = stopped('lower');
  const before = [[s.vendor, 25_000, 'CHF']];
  for (const o of [{ amountRappen: 1 }, { amountRappen: 24_999 }, { amountRappen: null }, { currency: 'EUR' }, { amountRappen: 90_000, currency: 'EUR' }]) {
    assert.equal(agent('supplier_minimum_set', setMinimum(o)).error, 'person_only', JSON.stringify(o));
    assert.equal(withinAutomationFire('automation_rule', () => s.run('supplier_minimum_set', setMinimum(o))).error, 'person_only');
    assert.match(release('supplier_minimum_set', setMinimum(o)), /person_only/);
    assert.deepEqual(minimum(), before);
  }
  assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: 30_000 })).ok, true);
  assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: 5_000 }, s.vendor2)).ok, true, 'a first minimum opens nothing');
  s.must('supplier_minimum_set', setMinimum({ amountRappen: 10_000 }));
  assert.deepEqual(minimum().find((/** @type {any} */ m) => m[0] === s.vendor), [s.vendor, 10_000, 'CHF'], 'a person lowers it');
  assert.equal(agent('settings_set', { key: 'purchasing.minimum_order', value: 'show', reason: 'Testfall' }).drafted, true, 'the setting waits for a person');
  assert.equal(s.read('settings_get', { key: 'purchasing.minimum_order' }).setting.value, 'refuse');
});

test('while nothing is stopped everybody who may edit suppliers sets a minimum, as before', () => {
  const { agent, setMinimum, minimum } = stopped('free', 'show');
  assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: 100 })).ok, true);
  assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: null })).ok, true);
  assert.deepEqual(minimum(), []);
});

test('a merge lowers nothing: of the merged contacts the highest minimum in the order\'s currency counts', () => {
  const { s, agent, setMinimum, minimum } = stopped('merge');
  agent('supplier_minimum_set', setMinimum({ amountRappen: 100 }, s.vendor2));
  s.must('contacts_merge', { sourceId: s.vendor, targetId: s.vendor2 });
  assert.deepEqual(minimum(), [[s.vendor2, 25_000, 'CHF']]);
  const poId = s.draft({ qty: 10, unitPriceRappen: 120 }, { supplierContactId: s.vendor2 });
  assert.equal(s.run('po_send', { poId }).error, 'below_supplier_minimum');
  assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: 200 }, s.vendor2)).error, 'person_only');
  s.must('supplier_minimum_set', setMinimum({ amountRappen: 200 }, s.vendor2));
  assert.deepEqual(minimum(), [[s.vendor2, 200, 'CHF']], 'a person\'s word replaces them all');
  s.must('po_send', { poId });
});

test('another currency gets nobody past it: what cannot be compared waits for a person', () => {
  const { s, agent, status, setMinimum } = stopped('currency');
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const poId = s.draft({ qty: 900, unitPriceRappen: 120 }, { currency: 'EUR' });
  const r = s.run('po_send', { poId });
  assert.deepEqual([r.error, r.reason, status(poId)], ['below_supplier_minimum', 'other_currency', 'draft']);
  s.must('po_send', { poId, belowMinimum: true });
  // Two minimums after a merge: each order is measured by the one in its own currency.
  agent('supplier_minimum_set', setMinimum({ amountRappen: 1_000, currency: 'EUR' }, s.vendor2));
  s.must('contacts_merge', { sourceId: s.vendor, targetId: s.vendor2 });
  const eur = s.draft({ qty: 10, unitPriceRappen: 120 }, { currency: 'EUR', supplierContactId: s.vendor2 });
  s.must('po_send', { poId: eur });
  assert.equal(s.run('po_send', { poId: s.draft({ qty: 10, unitPriceRappen: 120 }, { currency: 'CHF', supplierContactId: s.vendor2 }) }).reason, 'below');
});

test('a second contact with a small minimum in the currency of the order, merged with the supplier, gets no agent past the stop', () => {
  for (const [name, intoFresh, alone] of /** @type {const} */ ([['a', false, true], ['b', false, false], ['c', true, false]])) {
    const { s, agent, status, setMinimum, minimum, release } = stopped(`two-${name}`);
    s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
    s.must('set_agent_dial', { capability: 'send', level: 'auto' });
    if (alone) s.must('set_agent_dial', { capability: 'erase', level: 'auto' });
    assert.equal(agent('supplier_minimum_set', setMinimum({ amountRappen: 1, currency: 'EUR' }, s.vendor2)).ok, true);
    const [sourceId, targetId] = intoFresh ? [s.vendor, s.vendor2] : [s.vendor2, s.vendor];
    if (alone) assert.equal(agent('contacts_merge', { sourceId, targetId }).ok, true);
    else release('contacts_merge', { sourceId, targetId });
    assert.deepEqual(minimum().map((/** @type {any[]} */ m) => m.slice(1)).sort(), [[1, 'EUR'], [25_000, 'CHF']], 'both are said, none hides the other');
    const poId = s.draft({ qty: 1, unitPriceRappen: 120 }, { currency: 'EUR', supplierContactId: targetId });
    const r = agent('po_send', { poId });
    assert.deepEqual([r.error, r.reason, status(poId)], ['below_supplier_minimum', 'other_currency', 'draft'], name);
    release('po_send', { poId });
    assert.equal(status(poId), 'draft', name);
    const said = agent('po_advice', { poId }).minimum;
    assert.deepEqual([said.below, said.reason, said.minimumCurrency], [null, 'other_currency', 'CHF'], 'the advice says what the send does');
    // One word of a person, and one minimum counts again, for everybody.
    s.must('supplier_minimum_set', setMinimum({ amountRappen: 100, currency: 'EUR' }, targetId));
    assert.deepEqual(minimum(), [[targetId, 100, 'EUR']]);
    assert.equal(agent('po_send', { poId }).ok, true, name);
  }
});

test('a minimum a person takes away is gone on every merged contact; an agreement may shrink, whoever does it', () => {
  const { s, setMinimum, minimum } = stopped('gone');
  s.must('supplier_minimum_set', setMinimum({ amountRappen: 9_000 }, s.vendor2));
  s.must('contacts_merge', { sourceId: s.vendor, targetId: s.vendor2 });
  s.must('supplier_minimum_set', setMinimum({ amountRappen: null }, s.vendor2));
  assert.deepEqual(minimum(), []);
  const b = stopped('agreed').s;
  const poId = b.agreement({ qty: 100 });
  const line = b.one('SELECT id FROM po_line WHERE po_id = ?', poId).id;
  const amendmentId = b.must('po_amendment_start', { poId, reason: 'Menge' }).amendment.id;
  b.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: line, qty: 10 }] });
  assert.equal(withinAutomationFire('automation_rule', () => b.run('po_amendment_apply', { amendmentId })).ok, true);
});

test('a large order is not sent and shrunk afterwards by anybody but a person', () => {
  const { s, agent } = stopped('shrink');
  const poId = s.order({ qty: 300 });
  const line = s.one('SELECT id FROM po_line WHERE po_id = ?', poId).id;
  const change = (/** @type {number} */ qty) => {
    const id = s.must('po_amendment_start', { poId, reason: 'Menge' }).amendment.id;
    s.must('po_amendment_update_lines', { amendmentId: id, changes: [{ op: 'change', poLineId: line, qty }] });
    return id;
  };
  const small = change(10);
  assert.equal(withinAutomationFire('automation_rule', () => s.run('po_amendment_apply', { amendmentId: small })).error, 'below_supplier_minimum');
  agent('po_amendment_apply', { amendmentId: small });
  assert.equal(s.one('SELECT total_rappen AS t FROM purchase_order WHERE id = ?', poId).t, 36_000);
  s.must('po_amendment_apply', { amendmentId: small });
  assert.equal(s.one('SELECT total_rappen AS t FROM purchase_order WHERE id = ?', poId).t, 1_200);
  // Growing it is no step past anything, though it is still below.
  const more = change(20);
  assert.equal(withinAutomationFire('automation_rule', () => s.run('po_amendment_apply', { amendmentId: more })).ok, true);
});

test('an agreement is not measured, its call-off is; a repeated send writes one row, and another company decides nothing', () => {
  const { s, setMinimum } = stopped('edges');
  const blanket = s.agreement({ qty: 100 });
  const line = s.one('SELECT id FROM po_line WHERE po_id = ?', blanket).id;
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: blanket, lines: [{ itemId: s.item, qty: 10, blanketLineId: line, taxCode: 'VST-M' }] }).poId;
  assert.equal(s.read('po_get', { poId }).po.blanketNumber, s.read('po_get', { poId: blanket }).po.number, 'a call-off names its agreement');
  assert.equal('blanketNumber' in s.read('po_get', { poId: blanket }).po, false);
  assert.equal(s.run('po_send', { poId }).error, 'below_supplier_minimum');
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Beispiel Handel AG', 'ms-other').workspaceId;
  const there = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) => /** @type {any} */ (handleRest(verb, { workspaceId: other, idempotencyKey: s.k(), ...input }, { ...s.deps, actor: 'studio' }).body);
  assert.equal(there('supplier_minimum_set', setMinimum({ amountRappen: null })).error, 'invalid_reference');
  assert.equal(there('po_send', { poId, belowMinimum: true }).ok, false);
  const key = { poId, belowMinimum: true, overrideReason: 'Abruf', idempotencyKey: 'ms-once' };
  const [a, b] = [s.run('po_send', key), s.run('po_send', key)];
  assert.deepEqual([a.ok, b.ok, a.sentPoId === b.sentPoId], [true, true, true]);
  assert.equal(s.one("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'override_order_minimum'", poId).n, 1);
});

test('the order says when and by whom it was sent below the minimum', () => {
  const { s } = stopped('said');
  const said = (/** @type {string} */ poId) => s.read('po_get', { poId }).po.sentBelowMinimum;
  const poId = s.draft({ qty: 1 });
  assert.equal(said(poId), null);
  s.run('po_send', { poId });
  assert.equal(said(poId), null, 'a refused send says nothing');
  const { po } = s.must('po_send', { poId, belowMinimum: true, overrideReason: 'Muster' });
  assert.deepEqual([po.sentBelowMinimum.reason, po.sentBelowMinimum.by, Number.isNaN(Date.parse(po.sentBelowMinimum.at))], ['Muster', 'studio', false]);
  // Changed afterwards it still says how it went out; an order at the minimum, or while nothing is stopped, says nothing.
  const amendmentId = s.must('po_revise', { poId }).amendmentId;
  s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: s.one('SELECT id FROM po_line WHERE po_id = ?', poId).id, qty: 300 }] });
  s.must('po_amendment_apply', { amendmentId });
  assert.equal(said(poId).reason, 'Muster');
  assert.equal(s.must('po_send', { poId: s.draft({ qty: 300 }), belowMinimum: true }).po.sentBelowMinimum, null);
  s.set('purchasing.minimum_order', 'show');
  assert.equal(s.must('po_send', { poId: s.draft({ qty: 1 }), belowMinimum: true }).po.sentBelowMinimum, null);
});
