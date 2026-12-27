/**
 * Non-author money critic of the stated price at 5602c04439 (report: critic20-report.md). Belongs in `test/purchase/`.
 * Every probe that names a finding was red on that head. The author repaired B-1b to B-1d by the critic's second way: who only passes a
 * price on names its currency, so those three say first that the call without one is refused, then that the card is right with it.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), people, papers, prices and rates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { enqueueDraftedAction, listDraftedActions } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const SELF = { priceStatement: { by: 'person' } };
const ANNA = { priceStatement: { by: 'person', who: 'Anna Muster, im Chat', on: '2026-07-14' } };
const OFFER = { priceStatement: { by: 'paper', ref: 'Offerte 2211', on: '2026-07-10' } };
const at = (/** @type {string} */ day) => ({ now: () => `${day}T09:00:00.000Z` });

function learning(/** @type {string} */ name, /** @type {Record<string, unknown>} */ settings = {}) {
  const s = world(`c20-${name}`, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send', ...settings } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const ctx = (/** @type {string} */ actor) => makeContext(s.deps.store, { workspaceId: s.workspaceId, actor, clock: s.deps.clock, ids: s.deps.ids, origin: /** @type {any} */ ({ kind: 'host' }) });
  const list = (supplier = s.vendor) => s.all("SELECT currency AS c, price_rappen AS p FROM supplier_item_price WHERE source = 'learned' AND supplier_contact_id = ? ORDER BY rowid", supplier).map((r) => `${r.c} ${r.p}`);
  const send = (/** @type {string} */ poId) => s.must('po_send', { poId });
  const reasons = (/** @type {any} */ r) => r.learnedPricesSkipped.map((/** @type {any} */ x) => x.reason);
  /** An agent's waiting po_upsert: what its card says, and its approval by a person. */
  const file = (/** @type {Record<string, unknown>} */ input) => {
    const r = /** @type {any} */ (enqueueDraftedAction(ctx('agent'), { actionTool: 'po_upsert', payload: { workspaceId: s.workspaceId, idempotencyKey: s.k(), ...input } }));
    const card = () => /** @type {any} */ (listDraftedActions(ctx('studio'), {})).actions.find((/** @type {any} */ a) => a.actionId === r.actionId);
    const run = () => s.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: s.k() });
    return { card, says: card().taughtPrices ?? [], run, approve: () => s.must('approve_drafted_action', { actionId: r.actionId }).result };
  };
  const rows = () => s.count('po_price_statement');
  /** Refused when it is filed, and when one that was filed all the same is approved: no order, no word. */
  const needsCurrency = (/** @type {Record<string, unknown>} */ input) => {
    const before = [rows(), s.count('purchase_order')];
    const filed = getAction('po_upsert').prevalidate?.({ ...s.deps, actor: 'agent' }, { workspaceId: s.workspaceId, ...input });
    const late = file(input).run();
    for (const refused of [filed, late.result ?? late]) assert.deepEqual([refused.ok, refused.error, refused.reason, refused.needs], [false, 'invalid_input', 'currency_missing', ['currency']], JSON.stringify(refused));
    assert.deepEqual([rows(), s.count('purchase_order')], before);
  };
  return { s, needsCurrency, list, send, reasons, file, rows };
}
const line = (/** @type {any} */ s, /** @type {number} */ p, mark = /** @type {any} */ (OFFER)) => ({ itemId: s.item, qty: 4, unitPriceRappen: p, ...mark, ...VAT });

test('B-1a the card of an edit names the supplier of the order, not the one of the call, which the save ignores', () => {
  const { s, file, send, list } = learning('b1a');
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000 }, { currency: 'CHF' });
  const f = file({ poId, supplierContactId: s.vendor2, currency: 'CHF', lines: [line(s, 46_000)] });
  f.approve();
  send(poId);
  assert.deepEqual([list(), list(s.vendor2)], [['CHF 46000'], []], 'written: the price of Muster Teile AG');
  assert.equal(f.says[0].supplier, 'Muster Teile AG', 'the card said Beispiel Draht AG');
});

test('B-1b the card names the currency the order will have', () => {
  const got = ['supplier', 'convert', 'refuse'].map((rule) => {
    const { s, file, send, list, needsCurrency } = learning(`b1b-${rule}`, { 'purchasing.price_currency': rule });
    s.must('update_contact', { contactId: s.vendor, patch: { defaultCurrency: 'EUR' } });
    needsCurrency({ supplierContactId: s.vendor, lines: [line(s, 46_000)] });
    const f = file({ supplierContactId: s.vendor, currency: rule === 'convert' ? 'CHF' : 'EUR', lines: [line(s, 46_000)] });
    send(f.approve().poId);
    return [rule, `${f.says[0].currency} 46000`, ...list()];
  });
  assert.deepEqual(got.map((g) => g[2]), ['EUR 46000', 'CHF 46000', 'EUR 46000']);
  // A person need not name it: the order takes the supplier's only under `supplier`.
  const unnamed = ['supplier', 'convert', 'refuse'].map((rule) => {
    const { s } = learning(`b1b-person-${rule}`, { 'purchasing.price_currency': rule });
    s.must('update_contact', { contactId: s.vendor, patch: { defaultCurrency: 'EUR' } });
    return s.read('po_get', { poId: s.must('po_upsert', { supplierContactId: s.vendor, lines: [line(s, 46_000, SELF)] }).poId }).po.currency;
  });
  assert.deepEqual(unnamed, ['EUR', 'CHF', 'CHF']);
  for (const [rule, said, written] of got) assert.equal(said, written, `${rule}: the card said ${said}`);
});

test('B-1c the card of a call-off names the currency of its agreement (default settings), and no word that is not stored', () => {
  const { s, file, send, list, rows, needsCurrency } = learning('b1c');
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const blanketId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, qty: 100, unitPriceRappen: 400, ...VAT }] }).poId;
  send(blanketId);
  const lines = [{ ...line(s, 700), itemId: other }, line(s, 380)];
  needsCurrency({ supplierContactId: s.vendor, blanketId, lines });
  const f = file({ supplierContactId: s.vendor, blanketId, currency: 'EUR', lines });
  send(f.approve().poId);
  assert.deepEqual([list(), rows()], [['EUR 700'], 1]);
  assert.deepEqual(f.says.map((/** @type {any} */ p) => [p.item, p.currency]), [['Schraube', 'EUR']]);
});

test('B-1d a price passed on names its currency, so an order moved to another one meanwhile keeps the word as it was said', () => {
  const { s, file, needsCurrency, send, list } = learning('b1d');
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  needsCurrency({ poId, lines: [line(s, 49_000)] });
  const f = file({ poId, currency: 'EUR', lines: [line(s, 49_000)] });
  assert.equal(f.says[0].currency, 'EUR');
  s.must('po_upsert', { poId, currency: 'CHF' });
  assert.equal(f.card().taughtPrices[0].currency, 'EUR');
  f.approve();
  send(poId);
  assert.deepEqual(list(), ['EUR 49000'], 'never CHF 490.00');
});

test('the card claims no price the save keeps no word for: an agreement\'s, and one TILL made', () => {
  const { s, file, rows } = learning('leer');
  const term = { kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31' };
  const own = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'EUR', qty: 4 }).unitPriceMicro;
  for (const input of [{ currency: 'CHF', ...term, lines: [line(s, 46_000)] }, { currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: own, ...OFFER, ...VAT }] }]) {
    const f = file({ supplierContactId: s.vendor, ...input });
    f.approve();
    assert.deepEqual([f.says, s.all("SELECT 1 AS n FROM po_price_statement WHERE said_by <> 'till'")], [[], []]);
  }
  assert.equal(file({ supplierContactId: s.vendor, currency: 'CHF', lines: [line(s, 46_000)] }).says.length, 1);
  assert.equal(rows(), 0);
});

test('M-1 a price of his list that ended is not newer than a word: only one valid today is', () => {
  const { s, send, reasons, list } = learning('m1', { 'purchasing.price_valid_to': 'on' });
  s.deps.clock = at('2026-07-20');
  s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, valid_to, created_at) VALUES ('aktion', ?, ?, ?, 45000, 'CHF', '2026-07-12', '2026-07-15', '2026-07-01T09:00:00.000Z')").run(s.workspaceId, s.vendor, s.item);
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...OFFER }, { currency: 'CHF' });
  assert.equal(s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'CHF', qty: 4 }).unitPriceMicro, 500_000_000, 'the action price has ended');
  assert.deepEqual([reasons(send(poId)), list()], [[], ['CHF 48000']]);
  // With the setting off no price ends, for his list as for the word.
  const off = learning('m1-off');
  off.s.deps.clock = at('2026-07-20');
  off.s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, valid_to, created_at) VALUES ('aktion', ?, ?, ?, 45000, 'CHF', '2026-07-12', '2026-07-15', '2026-07-01T09:00:00.000Z')").run(off.s.workspaceId, off.s.vendor, off.s.item);
  assert.deepEqual([off.reasons(off.send(off.s.draft({ qty: 4, unitPriceRappen: 48_000, ...OFFER }, { currency: 'CHF' }))), off.list()], [['list_is_newer'], []]);
});

test('M-2 with `own`, an agent that repeats the price does not take the word of the person away', () => {
  const { s, send, reasons, list } = learning('m2', { 'purchasing.learn_price_word': 'own' });
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  assert.equal(s.run('po_upsert', { poId, currency: 'CHF', lines: [{ ...line(s, 48_000, ANNA), qty: 5 }], idempotencyKey: s.k() }, 'agent').ok, true);
  assert.deepEqual([reasons(send(poId)), list()], [[], ['CHF 48000']]);
});

test('M-3 the same two claims sent again write no row', () => {
  const { s, rows } = learning('m3');
  const lines = [line(s, 48_000, ANNA), line(s, 48_000, OFFER)];
  const { poId } = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines });
  for (let i = 0; i < 3; i += 1) s.must('po_upsert', { poId, lines });
  assert.equal(rows(), 2);
});

test('M-4 with learning off a book works as on develop: a file with a column «Offerte», an item TILL once priced', () => {
  const { s } = learning('m4', { 'purchasing.learn_supplier_price': 'off', 'purchasing.po_import': 'on' });
  const csv = 'Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte\nA-1;Muster Teile AG;Kabelbinder;4;450,00;CHF;VST-M;OF-77\n';
  const { refused } = s.read('po_import', { csv }).counts;
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  s.must('po_upsert', { poId, lines: [{ itemId: other, qty: 4, unitPriceRappen: 700, ...VAT }] });
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 4, ...VAT }] });
  assert.deepEqual([refused, s.run('delete_item', { itemId: other, idempotencyKey: s.k() }).ok], [0, true]);
  // The same for an item whose price TILL converted, so that it signed it, before the line moved on.
  const signed = s.must('create_item', { name: 'Mutter', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const moved = s.draft({ itemId: signed, qty: 4, unitPriceRappen: 700 }, { currency: 'CHF' });
  s.must('po_upsert', { poId: moved, currency: 'EUR' });
  const signatures = () => s.all("SELECT said_by AS b FROM po_price_statement WHERE item_id = ?", signed).map((r) => r.b);
  assert.deepEqual(signatures(), ['till']);
  s.must('po_upsert', { poId: moved, lines: [{ itemId: s.item, qty: 4, ...VAT }] });
  assert.deepEqual([s.run('delete_item', { itemId: signed, idempotencyKey: s.k() }).ok, signatures()], [true, []]);
});

test('green: a merge of the supplier carries a waiting word to the one he became, and one key writes once', () => {
  const { s, send, list, rows } = learning('merge');
  const input = { supplierContactId: s.vendor, currency: 'CHF', lines: [line(s, 48_000, SELF)], idempotencyKey: 'gleich' };
  const [a, b] = [s.run('po_upsert', input), s.run('po_upsert', input)];
  assert.deepEqual([a.poId === b.poId, rows()], [true, 1]);
  s.must('contacts_merge', { sourceId: s.vendor, targetId: s.vendor2, confirmed: true, reason: 'Testfall' });
  send(a.poId);
  assert.deepEqual([list(), list(s.vendor2)], [[], ['CHF 48000']]);
});

test('green: an offer of one supplier says nothing on the order an alternative makes for another', () => {
  const { s, send, list } = learning('alternative');
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  const alt = s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }).alternativePoId;
  s.must('po_upsert', { poId: alt, lines: [line(s, 48_000, {})] });
  assert.equal(s.read('po_get', { poId: alt }).lines[0].priceStatedBy, null);
  s.must('po_alternative_choose', { poId: alt });
  send(alt);
  assert.deepEqual([list(), list(s.vendor2)], [[], []]);
});
