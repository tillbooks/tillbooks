/**
 * What an order teaches the supplier's price list (`purchasing.learn_supplier_price = on_send`): only a price a person or a
 * paper of the supplier stated (`docs/planning/design/stated-price-paper.md`; the numbers in the titles are its tests).
 * His list says CHF 500.00 a piece and the euro stands at 0.948, so TILL proposes EUR 527.43.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), people, papers, items, prices and rates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { approveDraftedAction, enqueueDraftedAction, listDraftedActions } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const TERM = { kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31' };
const SELF = { priceStatement: { by: 'person' } };
const ANNA = { priceStatement: { by: 'person', who: 'Anna Muster, im Chat', on: '2026-07-14' } };
const OFFER = { priceStatement: { by: 'paper', ref: 'Offerte 2211', on: '2026-07-10' } };
const at = (/** @type {string} */ day) => ({ now: () => `${day}T09:00:00.000Z` });

function learning(/** @type {string} */ name, /** @type {Record<string, unknown>} */ settings = {}, price = 50_000) {
  const s = world(name, { factor: 1, price, settings: { 'purchasing.learn_supplier_price': 'on_send', 'purchasing.price_units': true, ...settings } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const words = (/** @type {any[]} */ rows) => rows.map((r) => `${r.i === s.item ? '' : 'andere '}${r.c} ${r.p}${r.f > 1 ? ` je ${r.f}` : ''}`);
  const list = (supplier = s.vendor) => words(s.all("SELECT currency AS c, price_rappen AS p, purchase_factor AS f, item_id AS i FROM supplier_item_price WHERE source = 'learned' AND supplier_contact_id = ? ORDER BY rowid", supplier));
  const line = (/** @type {string} */ poId, n = 0) => s.read('po_get', { poId }).lines[n];
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const edit = (/** @type {string} */ poId, /** @type {Record<string, unknown>} */ l, header = {}) => s.must('po_upsert', { poId, ...header, lines: [{ itemId: s.item, qty: 4, ...VAT, ...l }] });
  const send = (/** @type {string} */ poId) => s.must('po_send', { poId });
  const reasons = (/** @type {any} */ sent) => sent.learnedPricesSkipped.map((/** @type {any} */ r) => r.reason);
  const warned = (/** @type {any} */ saved) => (saved.warnings ?? []).map((/** @type {any} */ w) => w.code).filter((/** @type {string} */ c) => c.startsWith('price_'));
  const suggest = (o = {}) => s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'EUR', qty: 4, ...o });
  const agree = (/** @type {Record<string, unknown>} */ l, currency = 'EUR') => {
    const a = s.must('po_upsert', { supplierContactId: s.vendor, currency, ...TERM, lines: [{ itemId: s.item, qty: 100, ...VAT, ...l }] });
    send(a.poId);
    return a;
  };
  const statements = () => s.all('SELECT said_by AS b, unit_price_micro AS m, currency AS c, who, ref, said_on AS d, seat, own_seat AS own, released_by AS r FROM po_price_statement ORDER BY rowid');
  const ctx = (actor = 'studio') => makeContext(s.deps.store, { workspaceId: s.workspaceId, actor, clock: s.deps.clock, ids: s.deps.ids, origin: /** @type {any} */ ({ kind: 'host' }) });
  return { s, list, line, other, edit, send, reasons, warned, suggest, agree, statements, ctx };
}

/** An agent's `verb` as a Vorschlag, and its approval by a person. */
function filed(/** @type {any} */ w, /** @type {string} */ verb, /** @type {Record<string, unknown>} */ input, actor = 'agent') {
  const payload = { workspaceId: w.s.workspaceId, idempotencyKey: w.s.k(), ...input };
  const refused = getAction(verb).prevalidate?.({ ...w.s.deps, actor }, payload);
  if (refused !== undefined) return { refused, actionId: '', approve: () => refused };
  const r = /** @type {any} */ (enqueueDraftedAction(w.ctx(actor), { actionTool: verb, payload }));
  assert.equal(r.ok, true, JSON.stringify(r));
  /** The answer of the released verb itself, or the refusal of the release. */
  const approve = () => {
    const a = w.s.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: w.s.k() });
    return a.ok === true && a.result !== undefined ? a.result : a;
  };
  return { refused: undefined, actionId: r.actionId, approve };
}

test('1 an agent writes the proposal of TILL into a new order and sends it: nothing is learned, and the send says why', () => {
  const { s, list, suggest, send, reasons } = learning('one');
  const p = suggest();
  assert.equal(p.unitPriceMicro, 527_430_000);
  assert.equal('priceStatement' in p, false);
  const r = s.run('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: p.unitPriceMicro, ...VAT }], idempotencyKey: s.k() }, 'agent');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([reasons(send(r.poId)), list()], [['not_stated'], []]);
});

test('2 the same as a form nobody typed in, a file TILL exported, a rule and an approved Vorschlag: never learned', () => {
  const w = learning('two', { 'purchasing.po_import': 'on' });
  const { s, list, send, line } = w;
  const same = { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: 527_430_000, ...VAT }] };
  send(s.must('po_upsert', same).poId);
  const filled = s.draft({ qty: 4 }, { currency: 'EUR' });
  const { csv } = s.read('po_export', { table: 'lines' });
  assert.doesNotMatch(csv.split('\n')[0], /genannt|Offerte/, 'what TILL wrote names no source');
  for (const o of s.must('po_import', { csv, mode: 'apply' }).orders) send(o.poId);
  send(filled);
  s.must('create_automation_rule', { name: 'Bestellen', trigger: { event: 'contact.created' }, action: { tool: 'po_upsert', inputTemplate: same } });
  const before = s.count('purchase_order');
  s.must('create_contact', { partyRole: 'customer', name: 'Auslöser AG' });
  assert.equal(s.count('purchase_order'), before + 1, 'the rule wrote an order');
  send(s.one("SELECT id FROM purchase_order WHERE status = 'draft' ORDER BY rowid DESC").id);
  const approved = filed(w, 'po_upsert', same).approve();
  assert.equal(approved.ok, true, JSON.stringify(approved));
  send(approved.poId);
  assert.equal(line(approved.poId).priceStatedBy, null);
  assert.deepEqual(list(), []);
});

test('3 the same number with a false mark is saved without the word, said, and never learned', () => {
  const w = learning('three', { 'purchasing.po_import': 'on' });
  const { s, list, send, warned, statements } = w;
  const order = (/** @type {Record<string, unknown>} */ l, actor = 'studio') => {
    const r = s.run('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, ...VAT, ...l }], idempotencyKey: s.k() }, actor);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const false_ = [
    order({ unitPriceMicro: 527_430_000, ...ANNA }, 'agent'),
    order({ unitPriceMicro: 527_430_000, ...OFFER }, 'agent'),
    order({ unitPriceMicro: 527_430_000, ...SELF }),
    // Twelve times the piece, and TILL's own conversion per Karton of 12.
    order({ unitPriceMicro: 6_329_160_000, purchaseUnit: 'Karton', purchaseFactor: 12, ...SELF }),
    order({ unitPriceMicro: 6_329_110_000, purchaseUnit: 'Karton', purchaseFactor: 12, ...SELF }),
    order({ unitPriceMicro: 5_274_300_000, priceUnit: 10, ...SELF }),
  ];
  for (const r of false_) {
    assert.deepEqual(warned(r), ['price_is_tills_own'], JSON.stringify(r.lines[0]));
    send(r.poId);
  }
  const csv = 'Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte;Offerte vom\nA-1;Muster Teile AG;Kabelbinder;4;527,43;EUR;VST-M;2211;10.07.2026\n';
  send(s.must('po_import', { csv, mode: 'apply' }).orders[0].poId);
  assert.deepEqual([list(), statements()], [[], []]);
});

test('3 the cost of the item is TILL\'s own number too, in the currency of the order', () => {
  const { s, list, send, warned, suggest } = learning('cost');
  s.db.prepare('UPDATE item SET cost_price_minor = 41200 WHERE id = ?').run(s.item);
  const p = suggest({ supplierContactId: s.vendor2, currency: 'CHF' });
  assert.deepEqual([p.unitPriceMicro, p.priceSource], [412_000_000, 'item_cost']);
  const typed = s.must('po_upsert', { supplierContactId: s.vendor2, lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 41_200, ...SELF, ...VAT }] });
  assert.deepEqual(warned(typed), ['price_is_tills_own']);
  send(typed.poId);
  // Filled first, marked after the cost of the item moved: the signature of the fill still stands.
  const filled = s.must('po_upsert', { supplierContactId: s.vendor2, lines: [{ itemId: s.item, qty: 4, ...VAT }] }).poId;
  s.db.prepare('UPDATE item SET cost_price_minor = 40000 WHERE id = ?').run(s.item);
  assert.deepEqual(warned(s.must('po_upsert', { poId: filled, lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 41_200, ...SELF, ...VAT }] })), ['price_is_tills_own']);
  send(filled);
  assert.deepEqual(list(s.vendor2), []);
});

test('3 a mark without a number of its own is refused, also on a call-off, and a word taken back washes no conversion clean', () => {
  const { s, list, send, warned, agree, edit } = learning('no-number');
  const refused = (/** @type {Record<string, unknown>} */ input) => {
    const before = s.count('purchase_order');
    const r = s.run('po_upsert', { idempotencyKey: s.k(), ...input });
    assert.deepEqual([r.ok, r.error, r.field, r.position, r.reason], [false, 'invalid_input', 'priceStatement', 1, 'price_missing']);
    assert.equal(s.count('purchase_order'), before);
  };
  refused({ supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, ...SELF, ...VAT }] });
  refused({ supplierContactId: s.vendor, blanketId: agree({ unitPriceRappen: 40_000 }).poId, lines: [{ itemId: s.item, qty: 4, ...SELF, ...VAT }] });
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.951', asOf: '2026-07-16', source: 'manual' });
  edit(poId, { unitPriceMicro: 527_430_000, priceStatement: { by: 'nobody' } });
  assert.deepEqual(warned(edit(poId, { unitPriceMicro: 527_430_000, ...SELF })), ['price_is_tills_own']);
  send(poId);
  assert.deepEqual(list(), []);
});

test('4 the rate moves after the fill, and an agent marks the number that stands: TILL signed it', () => {
  const { s, list, send, statements } = learning('four');
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.951', asOf: '2026-07-16', source: 'manual' });
  const r = s.run('po_upsert', { poId, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: 527_430_000, ...ANNA, ...VAT }], idempotencyKey: s.k() }, 'agent');
  assert.deepEqual([r.ok, r.warnings[0].code, r.warnings[0].enterWith], [true, 'price_is_tills_own', 'supplier_price_upsert']);
  assert.deepEqual(statements().map((x) => x.b), ['till']);
  send(poId);
  assert.deepEqual(list(), []);
});

test('5 and 6 a proposal of yesterday never replaces his newer price, and lines read from another order state nothing', () => {
  const { s, list, line, send } = learning('five');
  const stale = s.draft({ qty: 4, unitPriceRappen: 50_000 }, { currency: 'CHF' });
  const a = s.draft({ qty: 4 }, { currency: 'EUR' });
  const { itemName: _name, ...whole } = line(a);
  const b = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [whole] }).poId;
  s.addPrice({ priceRappen: 55_000, currency: 'CHF', validFrom: '2026-07-01' });
  for (const id of [stale, b]) send(id);
  assert.deepEqual(list(), []);
  assert.equal(s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'CHF' }).unitPriceMicro, 550_000_000);
  // Read and written back whole, also the word it answers: `priceStatedBy` is no input.
  const c = s.draft({ qty: 4, unitPriceRappen: 49_000, ...SELF }, { currency: 'EUR' });
  assert.equal(line(c).priceStatedBy.by, 'person');
  const { itemName: _n, ...spoken } = line(c);
  const d = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [spoken] }).poId;
  assert.equal(line(d).priceStatedBy, null);
});

test('7 a price a person types is learned once, on rows, and says whose it is', () => {
  const { s, list, line, send, statements } = learning('seven');
  const poId = s.draft({ qty: 4, unitPriceRappen: 49_000, ...SELF }, { currency: 'EUR' });
  assert.deepEqual(line(poId).priceStatedBy, { by: 'person', who: null, ref: null, on: '2026-07-16', seat: 'studio', at: s.deps.clock.now(), releasedBy: null });
  const key = s.k();
  for (let i = 0; i < 3; i += 1) assert.equal(s.run('po_send', { poId, idempotencyKey: key }).ok, true);
  assert.equal(s.run('po_send', { poId, idempotencyKey: s.k() }).ok, false);
  assert.deepEqual([list(), statements().length], [['EUR 49000'], 1]);
  const row = s.read('supplier_price_list', { itemId: s.item }).prices.find((/** @type {any} */ p) => p.source === 'learned');
  assert.deepEqual([row.learnedFrom.poId, row.learnedFrom.by, row.learnedFrom.seat], [poId, 'person', 'studio']);
  assert.equal(send(s.draft({ qty: 4, unitPriceRappen: 49_000, ...SELF }, { currency: 'EUR' })).learnedPricesSkipped.length, 0, 'his list says it already: no message');
  assert.deepEqual(list(), ['EUR 49000']);
});

test('8 an agent with a paper: one row that names the paper and the agent; a paper without its number or day, or of tomorrow, is refused', () => {
  const { s, list, send, statements } = learning('eight');
  const order = (/** @type {Record<string, unknown>} */ priceStatement) => s.run('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 49_000, priceStatement, ...VAT }], idempotencyKey: s.k() }, 'agent');
  for (const [mark, reason] of /** @type {[any, string][]} */ ([
    [{ by: 'paper', on: '2026-07-10' }, 'name_the_source'], [{ by: 'paper', ref: '2211' }, 'name_the_source'], [{ by: 'paper', ref: '2211', on: '2026-07-17' }, 'on'],
    [{ by: 'paper', ref: '2211', on: '2026-02-30' }, 'on'], [{ by: 'paper', ref: '2211', on: '2026-13-01' }, 'on'], [{ by: 'till' }, 'by'], [{}, 'by'], [{ by: 'person', who: 'A', on: '2026-07-10' }, 'who'], [{ by: 'person', who: 'x'.repeat(201), on: '2026-07-10' }, 'who'],
  ])) {
    const r = order(mark);
    assert.deepEqual([r.ok, r.error, r.reason], [false, 'invalid_input', reason], JSON.stringify([mark, r]));
  }
  assert.deepEqual([s.count('purchase_order'), statements()], [0, []]);
  const r = order(OFFER.priceStatement);
  send(r.poId);
  assert.deepEqual(list(), ['EUR 49000']);
  const { learnedFrom } = s.read('supplier_price_list', { itemId: s.item }).prices.find((/** @type {any} */ p) => p.source === 'learned');
  assert.deepEqual([learnedFrom.by, learnedFrom.ref, learnedFrom.on, learnedFrom.seat], ['paper', 'Offerte 2211', '2026-07-10', 'agent']);
});

test('9 an agent names whose word it is and of which day, directly and when its Vorschlag is filed; the seat stays its own', () => {
  const w = learning('nine');
  const { s, statements, list, send } = w;
  const input = (/** @type {Record<string, unknown>} */ l) => ({ supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 49_000, ...VAT, ...l }] });
  for (const mark of [SELF, { priceStatement: { by: 'person', who: 'Anna Muster' } }, { priceStatement: { by: 'person', on: '2026-07-14' } }]) {
    const direct = s.run('po_upsert', { ...input(mark), idempotencyKey: s.k() }, 'agent');
    assert.deepEqual([direct.ok, direct.field, direct.reason], [false, 'priceStatement', 'name_the_source']);
    const { refused } = filed(w, 'po_upsert', input(mark));
    assert.deepEqual([refused?.ok, refused?.reason], [false, 'name_the_source'], 'refused when it is filed, not after somebody approved it');
  }
  const { approve } = filed(w, 'po_upsert', input(ANNA));
  const done = approve();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(statements().map(({ m: _m, c: _c, ...x }) => x), [{ b: 'person', who: 'Anna Muster, im Chat', ref: null, d: '2026-07-14', seat: 'agent', own: 0, r: 'studio' }]);
  send(done.poId);
  assert.deepEqual(list(), ['EUR 49000']);
});

test('9 a Vorschlag that got past its filing with a bad mark is judged as the agent\'s, not as the approver\'s', () => {
  const w = learning('nine-b');
  const { s, statements } = w;
  const payload = { workspaceId: s.workspaceId, idempotencyKey: s.k(), supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 49_000, ...SELF, ...VAT }] };
  const q = /** @type {any} */ (enqueueDraftedAction(w.ctx('agent'), { actionTool: 'po_upsert', payload }));
  const r = s.run('approve_drafted_action', { actionId: q.actionId, idempotencyKey: s.k() });
  assert.match(JSON.stringify(r), /name_the_source/);
  assert.deepEqual([statements(), s.count('purchase_order')], [[], 0]);
});

test('9 a rule states nothing: refused, and no row', () => {
  const { s, statements } = learning('rule');
  for (const mark of [SELF, ANNA, OFFER, { priceStatement: { by: 'nobody' } }]) {
    s.must('create_automation_rule', { name: `Regel ${s.k()}`, trigger: { event: 'contact.created' }, action: { tool: 'po_upsert', inputTemplate: { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 49_000, ...mark, ...VAT }] } } });
  }
  s.must('create_contact', { partyRole: 'customer', name: 'Auslöser AG' });
  assert.deepEqual([s.count('purchase_order'), statements()], [0, []]);
  assert.match(JSON.stringify(s.read('list_automation_runs')), /nobody_to_name|priceStatement/);
});

test('10 a stated price converted by the header teaches nothing and says so; back in its currency the word fits again', () => {
  const { s, list, line, send, reasons } = learning('ten');
  const there = s.draft({ qty: 4, unitPriceRappen: 45_000, ...SELF }, { currency: 'CHF' });
  s.must('po_upsert', { poId: there, currency: 'EUR' });
  assert.deepEqual([line(there).unitPriceRappen, line(there).priceStatedBy], [47_468, null]);
  assert.deepEqual([reasons(send(there)), list()], [['not_as_stated'], []]);
  const back = s.draft({ qty: 4, unitPriceRappen: 45_000, ...SELF }, { currency: 'CHF' });
  s.must('po_upsert', { poId: back, currency: 'EUR' });
  s.must('po_upsert', { poId: back, currency: 'CHF' });
  send(back);
  assert.deepEqual(list(), ['CHF 45000']);
});

test('10 a price below 1.00 comes back from EUR per 10: the same price per main unit, so the word fits and the list takes it whole', () => {
  const { s, list, line, send } = learning('small');
  const poId = s.draft({ qty: 1000, unitPriceRappen: 50, ...SELF }, { currency: 'CHF' });
  s.must('po_upsert', { poId, currency: 'EUR' });
  s.must('po_upsert', { poId, currency: 'CHF' });
  assert.deepEqual([line(poId).unitPriceMicro, line(poId).priceUnit, line(poId).priceStatedBy?.by], [5_000_000, 10, 'person']);
  send(poId);
  assert.deepEqual(list(), ['CHF 50']);
  const odd = learning('odd');
  const id = odd.s.draft({ qty: 1000, unitPriceMicro: 46_500, priceUnit: 1, ...SELF }, { currency: 'CHF' });
  assert.deepEqual([odd.reasons(odd.send(id)), odd.list()], [['not_whole_rappen'], []]);
});

test('11 the number stays while the unit or the item becomes another: another price, no word', () => {
  const { s, list, line, other, edit, send } = learning('eleven');
  for (const change of [{ purchaseUnit: 'Karton', purchaseFactor: 12 }, { itemId: other }, { priceUnit: 10 }]) {
    const poId = s.draft({ qty: 4, unitPriceRappen: 4500, ...SELF }, { currency: 'CHF' });
    edit(poId, { unitPriceRappen: 4500, ...change });
    assert.equal(line(poId).priceStatedBy, null, JSON.stringify(change));
    send(poId);
  }
  assert.deepEqual(list(), []);
});

test('12 a mark speaks for its item alone, and for every line that says exactly its price', () => {
  const { s, list, other, send } = learning('twelve');
  const L = (/** @type {Record<string, unknown>} */ l) => ({ itemId: s.item, qty: 4, unitPriceRappen: 1000, ...VAT, ...l });
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [L(SELF)] }).poId;
  s.must('po_upsert', { poId, lines: [L({}), L({ itemId: other })] });
  send(poId);
  assert.deepEqual(list(), ['CHF 1000']);
  const two = s.must('po_upsert', { supplierContactId: s.vendor2, currency: 'CHF', lines: [L(SELF), L({ qty: 9 })] }).poId;
  send(two);
  assert.deepEqual(list(s.vendor2), ['CHF 1000'], 'two lines, one row');
});

test('13 two stated prices for one item: neither, and both are named; a free sample beside it is no price', () => {
  const { s, list, send, reasons } = learning('thirteen');
  const L = (/** @type {number} */ p) => ({ itemId: s.item, qty: 4, unitPriceRappen: p, ...SELF, ...VAT });
  const two = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [L(900), L(800)] }).poId;
  assert.deepEqual([reasons(send(two)), list()], [['two_prices', 'two_prices'], []]);
  send(s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [L(900), L(0)] }).poId);
  assert.deepEqual(list(), ['CHF 900']);
});

test('14 his list is newer than the word: entered since, or valid from after the day it was said, in any currency', () => {
  const said = (/** @type {string} */ name, /** @type {(w: ReturnType<typeof learning>) => void} */ then, mark = /** @type {Record<string, unknown>} */ (SELF), currency = 'CHF', price = 48_000) => {
    const w = learning(name);
    w.s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-16', source: 'manual' });
    w.s.deps.clock = at('2026-07-20');
    const poId = w.s.draft({ qty: 4, unitPriceRappen: price, ...mark }, { currency });
    w.s.deps.clock = at('2026-07-21');
    then(w);
    w.s.deps.clock = at('2026-07-22');
    return { w, sent: w.reasons(w.send(poId)), list: w.list() };
  };
  const entered = said('newer', ({ s }) => s.addPrice({ priceRappen: 47_000, currency: 'CHF', validFrom: '2026-07-21' }));
  assert.deepEqual([entered.sent, entered.list], [['list_is_newer'], []]);
  const old = said('before', ({ s }) => s.db.prepare("UPDATE supplier_item_price SET valid_from = '2026-07-15' WHERE workspace_id = ?").run(s.workspaceId), OFFER);
  assert.deepEqual([old.sent, old.list], [['list_is_newer'], []], 'the offer of 10.07. is older than a price valid from 15.07.');
  const abroad = said('abroad', ({ s }) => s.addPrice({ priceRappen: 55_000, currency: 'CHF', validFrom: '2026-07-21' }), SELF, 'EUR', 49_000);
  assert.deepEqual([abroad.sent, abroad.list], [['list_is_newer'], []]);
  assert.equal(abroad.w.s.read('po_line_suggest', { supplierContactId: abroad.w.s.vendor, itemId: abroad.w.s.item, currency: 'CHF' }).unitPriceMicro, 550_000_000);
  const later = said('future', ({ s }) => s.addPrice({ priceRappen: 47_000, currency: 'CHF', validFrom: '2027-01-01' }));
  assert.deepEqual(later.sent, ['list_is_newer'], 'entered since, though it starts next year');
});

test('14 two waiting orders: the younger word is his price, in either order of sending', () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { s, send, list, reasons } = learning(`waiting-${order.join('')}`);
    const ids = ['2026-07-20', '2026-07-21'].map((day, i) => {
      s.deps.clock = at(day);
      return s.draft({ qty: 4, unitPriceRappen: [48_000, 47_000][i], ...SELF }, { currency: 'CHF' });
    });
    const sent = order.map((i, n) => {
      s.deps.clock = at(['2026-07-22', '2026-07-23'][n]);
      return reasons(send(ids[i]));
    });
    assert.deepEqual([list(), sent], order[0] === 0 ? [['CHF 48000', 'CHF 47000'], [[], []]] : [['CHF 47000'], [[], ['list_is_newer']]]);
    assert.equal(s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'CHF' }).unitPriceMicro, 470_000_000);
  }
});

test('14 a younger word on a price no line holds any more: the older one is not news', () => {
  const { s, send, list, reasons, edit } = learning('younger');
  s.deps.clock = at('2026-07-20');
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  s.deps.clock = at('2026-07-21');
  edit(poId, { unitPriceRappen: 47_000, priceStatement: { by: 'paper', ref: '2211', on: '2026-07-21' } });
  s.deps.clock = at('2026-07-22');
  edit(poId, { unitPriceRappen: 48_000 });
  assert.deepEqual([reasons(send(poId)), list()], [['newer_word'], []]);
  // Marked once more, the older number is the younger word.
  const again = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  edit(again, { unitPriceRappen: 47_000, ...SELF });
  edit(again, { unitPriceRappen: 48_000, ...SELF });
  send(again);
  assert.deepEqual(list(), ['CHF 48000']);
});

test('15 a word taken back, and the same claim again', () => {
  const { s, send, list, edit, statements } = learning('fifteen');
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  edit(poId, { unitPriceRappen: 48_000, ...SELF });
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  assert.equal(statements().length, 1, 'the same claim again writes no row');
  edit(poId, { unitPriceRappen: 48_000, priceStatement: { by: 'nobody' } });
  edit(poId, { unitPriceRappen: 48_000, priceStatement: { by: 'nobody' } });
  assert.deepEqual(statements().map((x) => x.b), ['person', 'nobody'], 'nothing is changed or removed, one row says it does not stand');
  send(poId);
  assert.deepEqual(list(), []);
});

test('16 agreed prices teach nothing, marked or not; a marked line outside the agreement does', () => {
  const { s, list, other, send, agree, warned, statements } = learning('sixteen');
  const a = agree({ unitPriceRappen: 40_000, ...SELF });
  assert.deepEqual([warned(a), statements()], [['price_is_agreed'], []]);
  const call = (/** @type {any[]} */ lines) => s.must('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines });
  send(call([{ itemId: s.item, qty: 1, ...VAT }]).poId);
  const dearer = call([{ itemId: s.item, qty: 1, unitPriceRappen: 38_000, ...SELF, ...VAT }]);
  assert.deepEqual(warned(dearer), ['price_is_agreed']);
  assert.deepEqual(send(dearer.poId).learnedPricesSkipped, [], 'a price drawn on an agreement is no news anybody missed');
  // Even with a word on exactly this price, which only an order that became a call-off's could have.
  const worded = call([{ itemId: s.item, qty: 1, unitPriceRappen: 37_000, ...VAT }]).poId;
  s.db.prepare("INSERT INTO po_price_statement (id, workspace_id, po_id, item_id, seq, currency, unit_price_micro, price_unit, said_by, said_on, seat, own_seat, created_at) VALUES ('wort', ?, ?, ?, 9, 'EUR', 370000000, 1, 'person', '2026-07-16', 'studio', 1, '2026-07-16T09:00:00.000Z')").run(s.workspaceId, worded, s.item);
  send(worded);
  assert.deepEqual(list(), []);
  const outside = call([{ itemId: s.item, qty: 1, ...VAT }, { itemId: other, qty: 1, unitPriceRappen: 700, ...SELF, ...VAT }]);
  send(outside.poId);
  assert.deepEqual(list(), ['andere EUR 700']);
});

test('16 a call-off whose agreement line was replaced takes the one line of its item; with two it names them', () => {
  const { s, line, agree } = learning('replaced');
  const amend = (/** @type {string} */ poId, /** @type {any[]} */ changes) => {
    const { amendmentId } = s.must('po_revise', { poId, reason: 'Neue Position' });
    s.must('po_amendment_update_lines', { amendmentId, changes });
    s.must('po_amendment_submit', { amendmentId });
    s.run('po_amendment_apply', { amendmentId, idempotencyKey: s.k() });
  };
  const add = (/** @type {number} */ p) => ({ op: 'add', itemId: s.item, qty: 100, unitPriceRappen: p, ...VAT });
  for (const [added, ok] of /** @type {[number[], boolean][]} */ ([[[39_000], true], [[39_000, 38_000], false]])) {
    const a = agree({ unitPriceRappen: 40_000 });
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines: [{ itemId: s.item, qty: 1, ...VAT }] }).poId;
    amend(a.poId, [{ op: 'remove', poLineId: a.lines[0].id }, ...added.map(add)]);
    const l = line(poId);
    const r = s.run('po_upsert', { poId, note: 'Bitte anrufen', lines: [{ itemId: l.itemId, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, blanketLineId: l.blanketLineId, ...VAT }], idempotencyKey: s.k() });
    assert.equal(r.ok, ok, JSON.stringify(r));
    if (!ok) assert.deepEqual([r.error, r.candidates.length], ['invalid_reference', 2]);
  }
});

test('17 a call-off keeps the currency of its agreement; one that already stands in another takes a note and goes back', () => {
  const { s, line, agree } = learning('seventeen');
  const a = agree({ unitPriceRappen: 51_000 });
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines: [{ itemId: s.item, qty: 1, ...VAT }] }).poId;
  const before = line(poId);
  for (const lines of [{}, { lines: [{ itemId: s.item, qty: 1, ...VAT }] }]) {
    const r = s.run('po_upsert', { poId, currency: 'CHF', ...lines, idempotencyKey: s.k() });
    assert.deepEqual([r.error, r.blanketCurrency], ['currency_mismatch', 'EUR']);
  }
  assert.deepEqual(line(poId), before);
  // As an older TILL left it: the order and its line in francs.
  s.db.prepare("UPDATE purchase_order SET currency = 'CHF', fx_rate = NULL WHERE id = ?").run(poId);
  s.db.prepare('UPDATE po_line SET unit_price_micro = 483480000, unit_price_rappen = 48348 WHERE po_id = ?').run(poId);
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  const [l] = [line(poId)];
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 2, unitPriceMicro: l.unitPriceMicro, blanketLineId: l.blanketLineId, ...VAT }] });
  assert.equal(s.read('po_get', { poId }).po.currency, 'CHF');
  s.must('po_upsert', { poId, currency: 'EUR' });
  assert.deepEqual([s.read('po_get', { poId }).po.currency, line(poId).unitPriceRappen], ['EUR', 51_000], 'the agreed price, not a conversion of it');
});

test('18 the estimate of a request teaches nothing; marked in the order it does, unless TILL made it', () => {
  const { s, list, send, warned, statements, line } = learning('eighteen');
  const ordered = (/** @type {any} */ r) => {
    s.submit(r);
    if (s.get(r.id).status !== 'approved') s.approve(r);
    const c = s.convert(s.get(r.id));
    assert.equal(c.ok, true, JSON.stringify(c));
    return c.purchaseOrderId ?? c.poId;
  };
  send(ordered(s.ask(4, { estimatedUnitCostRappen: 8000 })));
  assert.deepEqual(list(), []);
  const marked = ordered(s.ask(4, { estimatedUnitCostRappen: 8000 }));
  assert.deepEqual(statements(), [], 'a typed estimate is not TILL\'s number');
  s.must('po_upsert', { poId: marked, lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 8000, ...SELF, ...VAT }] });
  send(marked);
  assert.deepEqual(list(), ['CHF 8000']);
  // A price TILL found in francs and turned into the euro of the request is signed on the order.
  const r = s.must('requisition_upsert', { neededBy: '2026-12-31', description: 'Bedarf', currency: 'EUR', lines: [{ description: 'Fracht', qtyMilli: 1000, estimatedUnitCostRappen: 700 }, { itemId: s.item, description: 'Kabelbinder', qtyMilli: 4000, preferredSupplierId: s.vendor }] }).requisition;
  s.submit(r);
  if (s.get(r.id).status !== 'approved') s.approve(r);
  const c = s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes: Object.fromEntries(r.lines.map((/** @type {any} */ l) => [l.id, 'VST-M'])), lines: r.lines.map((/** @type {any} */ l) => ({ lineId: l.id, qtyMilli: l.qtyMilli })), createAs: 'draft' });
  const poId = c.purchaseOrderId ?? c.poId;
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.951', asOf: '2026-07-16', source: 'manual' });
  const l = line(poId, 1);
  const said = s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 4, unitPriceMicro: l.unitPriceMicro, priceUnit: l.priceUnit, ...SELF, ...VAT }] });
  assert.deepEqual(warned(said), ['price_is_tills_own']);
  send(poId);
  assert.deepEqual(list(), ['CHF 8000']);
});

test('19 a draft from before, and a copy: nobody stated their price', () => {
  const { s, list, send, reasons, line } = learning('nineteen');
  const old = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'CHF' });
  assert.deepEqual([reasons(send(old)), list()], [['not_stated'], []]);
  const stated = s.draft({ qty: 4, unitPriceRappen: 45_000, ...SELF }, { currency: 'CHF' });
  const copy = s.must('po_duplicate', { poId: stated }).poId;
  assert.equal(line(copy).priceStatedBy, null);
  send(copy);
  assert.deepEqual(list(), []);
});

test('20 whose word teaches is a setting: own takes no agent\'s word, also not one a person approved; off writes and says nothing', () => {
  const w = learning('twenty', { 'purchasing.learn_price_word': 'own' });
  const { s, list, send, reasons } = w;
  const input = (/** @type {number} */ p, mark = ANNA) => ({ supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: p, ...mark, ...VAT }] });
  const direct = s.run('po_upsert', { ...input(49_000), idempotencyKey: s.k() }, 'agent');
  assert.deepEqual(reasons(send(direct.poId)), ['word_not_admitted']);
  const approved = filed(w, 'po_upsert', input(48_000)).approve();
  assert.deepEqual([reasons(send(approved.poId)), list()], [['word_not_admitted'], []]);
  // The person confirms the same words with their own seat: now it is their word.
  const confirmed = s.run('po_upsert', { ...input(47_000), idempotencyKey: s.k() }, 'agent');
  s.must('po_upsert', { poId: confirmed.poId, lines: input(47_000).lines });
  send(confirmed.poId);
  assert.deepEqual(list(), ['EUR 47000']);
  s.set('purchasing.learn_supplier_price', 'off');
  const sent = send(s.must('po_upsert', input(46_000, SELF)).poId);
  assert.deepEqual([sent.learnedPricesSkipped, sent.learnedPrices, list()], [[], 0, ['EUR 47000']]);
});

test('20 with learning off nobody loses anything by a word that is not kept, so nothing is said', () => {
  const { s, warned } = learning('off');
  const save = () => warned(s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: 527_430_000, ...SELF, ...VAT }] }));
  assert.deepEqual(save(), ['price_is_tills_own']);
  s.set('purchasing.learn_supplier_price', 'off');
  assert.deepEqual(save(), []);
});

test('21 the card of a waiting send says what it teaches, and goes stale when a word or a setting changes after it was drawn', () => {
  const w = learning('card');
  const { s, edit, statements } = w;
  s.must('update_item', { itemId: s.item, patch: { name: 'Akkuschrauber' } });
  const cards = () => /** @type {any} */ (listDraftedActions(w.ctx(), {})).actions;
  const upsert = filed(w, 'po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 49_000, purchaseUnit: 'Karton', purchaseFactor: 12, ...OFFER, ...VAT }] });
  assert.deepEqual(cards()[0].taughtPrices, [{ kind: 'claimed', supplier: 'Muster Teile AG', item: 'Akkuschrauber', currency: 'EUR', unitPriceMicro: 490_000_000, priceUnit: 1, unit: 'Karton', factor: 12, by: 'paper', who: null, ref: 'Offerte 2211', on: '2026-07-10' }]);
  const poId = upsert.approve().poId;
  const send = filed(w, 'po_send', { poId });
  assert.deepEqual(cards()[0].taughtPrices.map((/** @type {any} */ p) => [p.kind, p.unit, p.factor, p.unitPriceMicro, p.ref]), [['taught', 'Karton', 12, 490_000_000, 'Offerte 2211']]);
  edit(poId, { unitPriceRappen: 49_000, purchaseUnit: 'Karton', purchaseFactor: 12, priceStatement: { by: 'nobody' } });
  assert.equal(statements().at(-1).b, 'nobody');
  assert.equal(cards()[0].changedSinceProposal, true);
  assert.equal(send.approve().ok, false);
  const plain = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'EUR' });
  const second = filed(w, 'po_send', { poId: plain });
  s.set('purchasing.learn_price_word', 'own');
  assert.equal(second.approve().ok, false, 'whose word teaches changed since');
});

test('22 a book with a learned row from before is backed up and restored, and so are the words of its orders', () => {
  const { s, send } = learning('backup');
  s.deps.backupDir = mkdtempSync(join(tmpdir(), 'till-stated-'));
  send(s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' }));
  // As develop wrote it: learned, and no word anywhere.
  s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, source, created_at) VALUES ('sip_old', ?, ?, ?, 47000, 'CHF', '2026-01-05', 'learned', '2026-01-05T09:00:00.000Z')").run(s.workspaceId, s.vendor, s.item);
  s.draft({ qty: 4, unitPriceRappen: 46_000, ...SELF }, { currency: 'CHF' });
  const made = s.must('create_backup');
  const restored = s.must('restore_backup', { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Testfall' });
  const of = (/** @type {string} */ table) => s.all(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY rowid`, restored.workspaceId);
  assert.deepEqual(of('po_price_statement').map((r) => [r.unit_price_micro, r.said_by]), [[480_000_000, 'person'], [460_000_000, 'person']]);
  const learned = of('supplier_item_price').filter((r) => r.source === 'learned');
  assert.deepEqual(learned.map((r) => [r.price_rappen, r.statement_id === null]), [[48_000, false], [47_000, true]]);
  assert.ok(of('po_price_statement').some((r) => r.id === learned[0].statement_id), 'the row still names its word in the copy');
});

test('23 another company sees no word and no order of this one', () => {
  const { s, send, statements } = learning('tenant');
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  const { workspaceId } = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Beispiel Handel AG', 'zweite');
  s.run('settings_set', { workspaceId, key: 'purchasing.learn_supplier_price', value: 'on_send', reason: 'Testfall', idempotencyKey: s.k() });
  assert.equal(s.run('po_get', { workspaceId, poId }).ok, false);
  assert.equal(s.run('po_upsert', { workspaceId, poId, lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 47_000, ...SELF, ...VAT }], idempotencyKey: s.k() }).ok, false);
  assert.equal(s.run('po_send', { workspaceId, poId, idempotencyKey: s.k() }).ok, false);
  assert.equal(s.run('po_delete', { workspaceId, poId, idempotencyKey: s.k() }).ok, false);
  assert.deepEqual([statements().length, s.one('SELECT COUNT(*) AS n FROM supplier_item_price WHERE workspace_id = ?', workspaceId).n], [1, 0]);
  // A row of the other company under this order's id is read by nobody here.
  s.db.pragma('foreign_keys = OFF');
  s.db.prepare("INSERT INTO po_price_statement (id, workspace_id, po_id, item_id, seq, currency, unit_price_micro, price_unit, said_by, seat, created_at) VALUES ('fremd', ?, ?, ?, 9, 'CHF', 480000000, 1, 'nobody', 'studio', '2026-07-16T09:00:00.000Z')").run(workspaceId, poId, s.item);
  // Nor is a price the other company entered since news about this supplier here.
  s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, created_at) VALUES ('fremder_preis', ?, ?, ?, 1, 'CHF', '2026-07-16', '2030-01-01T09:00:00.000Z')").run(workspaceId, s.vendor, s.item);
  s.db.pragma('foreign_keys = ON');
  send(poId);
  s.db.prepare("DELETE FROM supplier_item_price WHERE id = 'fremder_preis'").run();
  assert.equal(s.count('supplier_item_price'), 2, 'the foreign «nobody» took nothing back');
});

test('a draft is deleted with its words, and an item only an order\'s word still names is not deleted', () => {
  const { s, other, edit, statements } = learning('delete', { 'purchasing.allow_delete_draft': true });
  const poId = s.draft({ qty: 4, itemId: other, unitPriceRappen: 700, ...SELF }, { currency: 'CHF' });
  edit(poId, { unitPriceRappen: 48_000, ...SELF });
  const r = s.run('delete_item', { itemId: other, idempotencyKey: s.k() });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(JSON.stringify(r), /po_price_statement/);
  assert.equal(statements().length, 2);
  s.must('po_delete', { poId });
  assert.deepEqual([statements(), s.count('purchase_order')], [[], 0]);
});

test('an erased person is gone from the words, which stay', () => {
  const { s, statements } = learning('erase');
  s.draft({ qty: 4, unitPriceRappen: 48_000, priceStatement: { by: 'person', who: 'Muster Teile AG, Einkauf', on: '2026-07-10' } }, { currency: 'CHF' });
  s.must('contacts_anonymise', { contactId: s.vendor });
  const [w] = statements();
  assert.doesNotMatch(w.who, /Muster/);
  assert.deepEqual([w.b, w.m, w.d], ['person', 480_000_000, '2026-07-10']);
});

test('writing into his list by hand stays open and says when the number is TILL\'s own', () => {
  const { s } = learning('by-hand');
  const r = s.must('supplier_price_upsert', { supplierContactId: s.vendor, itemId: s.item, priceRappen: 52_743, currency: 'EUR', validFrom: '2026-07-16' });
  assert.deepEqual((r.warnings ?? []).map((/** @type {any} */ x) => x.code), ['price_is_tills_own']);
  const fine = s.must('supplier_price_upsert', { supplierContactId: s.vendor, itemId: s.item, priceRappen: 49_000, currency: 'EUR', validFrom: '2026-07-16' });
  assert.equal(fine.warnings?.length ?? 0, 0);
  assert.equal(s.count('supplier_item_price'), 3);
  // A price file is the same order by hand, and names the line.
  const csv = 'Lieferant;Artikel;Preis;Währung;Gültig ab\nMuster Teile AG;Kabelbinder;439,53;EUR;2026-07-16\n';
  const other = learning('by-file', {}, 41_667).s;
  const file = other.read('supplier_price_import', { csv, mode: 'preview' });
  assert.deepEqual([file.counts.new, (file.warnings ?? []).map((/** @type {any} */ x) => [x.code, x.line])], [1, [['price_is_tills_own', 1]]], JSON.stringify(file));
});

test('a file states a price only by naming its paper, both halves or neither', () => {
  const { s, list, send } = learning('file', { 'purchasing.po_import': 'on' });
  const file = (/** @type {string} */ ref, /** @type {string} */ day) => `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte;Offerte vom\nA-1;Muster Teile AG;Kabelbinder;4;440,00;EUR;VST-M;${ref};${day}\n`;
  for (const [ref, day] of [['2211', ''], ['', '10.07.2026'], ['2211', '31.12.2030'], ['2211', 'gestern']]) {
    assert.equal(s.read('po_import', { csv: file(ref, day) }).counts.refused, 1, `${ref}/${day}`);
  }
  send(s.must('po_import', { csv: file('', ''), mode: 'apply' }).orders[0].poId);
  assert.deepEqual(list(), []);
  send(s.must('po_import', { csv: file('2211', '10.07.2026'), mode: 'apply' }).orders[0].poId);
  assert.deepEqual(list(), ['EUR 44000']);
  // An agent's file names the currency of a price it passes on.
  const bare = file('2212', '10.07.2026').replace(';EUR;', ';;');
  const { orders } = s.run('po_import', { csv: bare, idempotencyKey: s.k() }, 'agent');
  assert.deepEqual(orders[0].problems.map((/** @type {any} */ p) => p.field), ['currency']);
  assert.equal(s.read('po_import', { csv: bare }).counts.refused, 0, 'a person sees the order it becomes');
});

test('24 a random walk: nothing is learned that nobody stated last, and what stands and may be learned is learned', () => {
  // mulberry32: the same walk every run.
  let seed = 20261224;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (/** @type {any[]} */ a) => a[Math.floor(rnd() * a.length)];
  const { s, line, other, send } = learning('walk');
  let learned = 0;
  let quiet = 0;
  for (let n = 0; n < 300; n += 1) {
    let [currency, item, factor] = [pick(['CHF', 'EUR']), s.item, 1];
    /** The words that stand per item, the youngest last: `currency|micro per main unit`, as the caller said it. */
    const words = new Map();
    const say = (/** @type {string} */ of, /** @type {string} */ k, stands = true) => words.set(of, [...(words.get(of) ?? []).filter((/** @type {string} */ w) => w !== k), ...(stands ? [k] : [])]);
    const key = (/** @type {any} */ l) => `${currency}|${l.unitPriceMicro / l.priceUnit / (l.purchaseFactor ?? 1)}`;
    // Numbers nobody uses twice and TILL never makes.
    const price = () => (30_000 + n * 60 + Math.floor(rnd() * 60)) * 10_000;
    const first = pick([null, price()]);
    let poId = s.must('po_upsert', { supplierContactId: s.vendor, currency, lines: [{ itemId: item, qty: 4, ...VAT, ...(first === null ? {} : { unitPriceMicro: first, ...SELF }) }] }).poId;
    if (first !== null) say(item, key(line(poId)));
    for (let step = 0; step < 5; step += 1) {
      const l = line(poId);
      factor = l.purchaseFactor ?? 1;
      const back = { itemId: item, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, priceUnit: l.priceUnit, purchaseUnit: l.purchaseUnit ?? undefined, purchaseFactor: l.purchaseFactor ?? undefined, ...VAT };
      const put = (/** @type {any} */ over, header = {}) => s.must('po_upsert', { poId, ...header, lines: [{ ...back, ...over }] });
      const act = pick(['currency', 'currency-with-lines', 'note', 'quantity', 'unit', 'item', 'price', 'price-unmarked', 'mark', 'take-back', 'copy', 'whole']);
      if (act === 'currency' || act === 'currency-with-lines') {
        currency = currency === 'CHF' ? 'EUR' : 'CHF';
        if (act === 'currency') s.must('po_upsert', { poId, currency });
        else put({}, { currency });
      } else if (act === 'note') s.must('po_upsert', { poId, note: `Notiz ${step}` });
      else if (act === 'whole') put({});
      else if (act === 'quantity') put({ qtyMilli: 1000 * (2 + Math.floor(rnd() * 8)) });
      else if (act === 'unit') put(factor > 1 ? { purchaseUnit: undefined, purchaseFactor: 1 } : { purchaseUnit: 'Karton', purchaseFactor: 12 });
      else if (act === 'item') {
        item = item === s.item ? other : s.item;
        put({ itemId: item });
      } else if (act === 'price' || act === 'mark') {
        const r = put({ ...(act === 'price' ? { unitPriceMicro: price(), priceUnit: 1 } : {}), ...SELF });
        // TILL's own number takes no word; the answer says so, and the model believes the line.
        if (!(r.warnings ?? []).some((/** @type {any} */ w) => w.code === 'price_is_tills_own')) say(item, key(r.lines[0]));
        else assert.equal(r.lines[0].priceStatedBy, null);
      } else if (act === 'price-unmarked') put({ unitPriceMicro: price(), priceUnit: 1 });
      else if (act === 'take-back') {
        put({ priceStatement: { by: 'nobody' } });
        say(item, key(l), false);
      } else if (act === 'copy') {
        poId = s.must('po_upsert', { supplierContactId: s.vendor, currency, lines: [back] }).poId;
        words.clear();
      }
    }
    const end = line(poId);
    const before = s.count('supplier_item_price');
    const sent = send(poId);
    const news = s.all('SELECT * FROM supplier_item_price ORDER BY rowid').slice(before);
    const said = words.get(item)?.at(-1) === key(end);
    const why = JSON.stringify([n, end, [...words], sent.learnedPricesSkipped, news]);
    if (news.length > 0) {
      learned += 1;
      assert.ok(said && news.length === 1 && news[0].item_id === item && news[0].currency === currency, why);
      assert.equal((news[0].price_rappen * 10_000) / (news[0].purchase_factor ?? 1), end.unitPriceMicro / end.priceUnit / (end.purchaseFactor ?? 1), why);
      assert.equal(news[0].statement_id !== null, true);
    } else {
      quiet += 1;
      // His list says it already, or the number is no whole Rappen: the only two reasons in this walk.
      if (said) assert.ok(sent.learnedPricesSkipped.every((/** @type {any} */ x) => x.reason === 'not_whole_rappen') , why);
    }
  }
  assert.ok(learned > 60 && quiet > 60, `${learned} learned, ${quiet} not`);
});
