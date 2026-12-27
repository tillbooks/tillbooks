// A43 §2c, the four books of the critic of 24.12.2026 in which one sale was turnover twice and the check before filing was empty.
// Two of the ways into them are gone: taking a whole file back, and the answer «a sale of its own» for every sale without a
// number. Each book is built again here as far as the product still goes. [INVARIANT] marks what the non-author critic judges.
//
// SYNTHETIC BY CONSTRUCTION: see one-sale-support.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CARD, entryOf, feed, findings, importSettlement, invoice, key, must, net, netOf, pair, pairKinds, reasons, reversalOf, sale, saleKinds, say, set, setSettlementTemplate, settlementPairQuestions, SHOP, undo, world,
} from './one-sale-support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { getAction } from '../../dist/api/registry.js';
import { settlementFromTable, settlementReadings, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { secondWorkspace } from './support.mjs';

const Q2 = ['2026-04-01', '2026-06-30'];
const ONCE = netOf(5000);
const why = (t) => must(settlementPairQuestions(t.ctx, {})).waiting.flatMap((w) => w.list.map((e) => [e.eventId, e.why]));
const mapping = (id, more = {}) => ({ columns: { day: 'Tag', amount: 'Betrag', id, ...more }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } });
const file = (t, rows, m, ctx = t.ctx) => {
  const content = `Tag,Betrag,Beleg,Bestellung\n${rows.map((r) => r.join(',')).join('\n')}\n`;
  return must(importSettlement(ctx, { settlement: must(settlementFromTable(ctx, { ...SHOP, content, mapping: m })).settlement, idempotencyKey: key() }), 'file');
};
const theFile = (t) => must(settlementReadings(t.ctx, { ...SHOP })).sources[0].readings.find((r) => r.door === 'table').reading;
const answerFile = (t, answer, more = {}) => must(stateSettlementReading(t.ctx, { ...SHOP, reading: theFile(t), answer, ...more, idempotencyKey: key() }));

test('the two ways are gone: no verb takes a file back, and no statement makes the sales without a number turnover', () => {
  assert.equal(getAction('take_back_settlement_reading'), undefined);
  assert.equal(getAction('state_settlement_pair').inputSchema.properties.rest, undefined);
});

test('[INVARIANT] book 1: an order known by its id alone, reversed and read again under another day: its payment waits', () => {
  const t = world();
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('1002', 5000, undefined, { day: '2026-08-07' })]);
  undo(t, entryOf(t, '1002'));
  assert.deepEqual(reasons(feed(t, SHOP, [sale('1002', 5000, undefined, { day: '2026-07-08' })])), ['event_amended']);
  undo(t, reversalOf(t, entryOf(t, '1002')));
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-2', 5000, '1002')])), ['pair_waits']);
  assert.deepEqual([net(t), why(t)], [ONCE, [['c-2', 'number_is_id']]]);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'waits', 1, 5000]]);
});

test('[INVARIANT] book 1, by two readings: the file\'s id text is held by the feed and stored with an ending; the payment knows it all the same', () => {
  for (const setting of ['hold', 'book']) {
    const t = world();
    must(pair(t, CARD, 'both', SHOP));
    feed(t, SHOP, [sale('1002', 9000, 'F-1', { day: '2026-07-02' })]);
    file(t, [['2026-08-10', '50.00', '1002', '']], mapping('Beleg'));
    answerFile(t, 'days', { from: '2026-08-01' });
    assert.match(t.store.db.prepare("SELECT event_id AS id FROM settlement_event WHERE day = '2026-08-10'").get().id, /^1002~[0-9a-f]{4}$/);
    set(t, 'settlement.same_event_again', setting);
    feed(t, CARD, [sale('c-2', 5000, '1002', { day: '2026-08-11' })]);
    if (setting === 'hold') assert.deepEqual([net(t), why(t)], [netOf(9000, 5000), [['c-2', 'number_is_id']]]);
    else assert.deepEqual([net(t), pairKinds(t)], [netOf(9000, 5000, 5000), [['kurswerk', 'booked_unplaced', 1, 5000]]]);
  }
});

test('[INVARIANT] book 2: read, reversed, the reversal reversed, read again: on the books once', () => {
  for (const order of [['undo', 'redo', 'read'], ['undo', 'read', 'redo'], ['read', 'undo', 'redo']]) {
    const t = world();
    feed(t, SHOP, [sale('o-1', 5000)]);
    const act = { undo: () => undo(t, entryOf(t, 'o-1')), redo: () => undo(t, reversalOf(t, entryOf(t, 'o-1'))), read: () => feed(t, SHOP, [sale('o-1', 5000)]) };
    for (const a of order) act[a]();
    assert.deepEqual([net(t), findings(t).hasFindings], [ONCE, false], order.join());
  }
});

test('[INVARIANT] book 3: a shop sale with the number of an invoice leaves the pair nobody stated open, in the quarter of the payment too', () => {
  for (const [day, quarter] of [['2026-06-30', 'two quarters'], ['2026-07-01', 'one quarter']]) {
    const t = world();
    set(t, 'settlement.same_event_again', 'book');
    const number = invoice(world()).number;
    feed(t, SHOP, [sale('o-1', 5000, number, { day })]);
    feed(t, CARD, [sale('c-1', 5000, undefined, { day: '2026-07-01' })]);
    set(t, 'settlement.same_event_again', 'hold');
    assert.deepEqual(pairKinds(t), [['kurswerk', 'unstated', 1, 5000]], quarter);
    const own = net(t);
    assert.equal(invoice(t).number, number);
    assert.equal(net(t), own + 92507);
    assert.deepEqual(pairKinds(t), [['kurswerk', 'unstated', 1, 5000]], `${quarter}: still named`);
    assert.deepEqual(day < '2026-07-01' ? findings(t, ...Q2).invoiceSales.map((f) => f.what) : saleKinds(t).map((f) => f[0]), ['booked_beside']);
    // Said of the pair, the payment is named for itself until it is reversed or called a sale of its own.
    must(pair(t, CARD, 'payments', SHOP));
    assert.deepEqual(pairKinds(t), [['kurswerk', 'booked_beside', 1, 5000]], quarter);
  }
});

test('[INVARIANT] book 3 from the other side: the later source carries the number of the invoice', () => {
  const t = world();
  set(t, 'settlement.same_event_again', 'book');
  const number = invoice(world()).number;
  feed(t, SHOP, [sale('o-1', 5000)]);
  feed(t, CARD, [sale('c-1', 5000, number)]);
  invoice(t);
  assert.deepEqual(pairKinds(t), [['kurswerk', 'unstated', 1, 5000]]);
});

test('[INVARIANT] book 4: a file read only to compare: a payment whose order stands in it alone waits for a word, and is named', () => {
  const t = world();
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('g-1', 5000)]);
  file(t, [['2026-07-19', '50.00', 'B1', '1002']], mapping('Beleg', { documentNumber: 'Bestellung' }));
  feed(t, CARD, [sale('c-2', 5000, '1002')]);
  assert.deepEqual(why(t), [['c-2', 'reading_waits']]);
  answerFile(t, 'never');
  assert.deepEqual(reasons(feed(t, CARD, [sale('c-2', 5000, '1002')])), ['pair_waits']);
  assert.deepEqual([net(t), why(t), pairKinds(t)], [ONCE, [['c-2', 'no_number']], [['kurswerk', 'waits', 1, 5000]]]);
  must(say(t, 'c-2', 'payment_of', { of: SHOP }));
  assert.deepEqual([net(t), findings(t).hasFindings], [ONCE, false]);
});

test('an order whose number stands in refs.invoiceNumber and waits for its reading is found as well', () => {
  const t = world();
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('g-1', 9000, 'F-1')]);
  feed(t, SHOP, [sale('r-1', 5000, undefined, { refs: { invoiceNumber: '1002', tableIdRecipe: 'a1', tableReading: '00000000000000a1' } })]);
  feed(t, CARD, [sale('c-2', 5000, '1002')]);
  assert.deepEqual(why(t), [['c-2', 'reading_waits']]);
});

test('[INVARIANT] tenant: another company\'s waiting file and its bare ids hold nothing here', () => {
  const t = world();
  const b = secondWorkspace(t);
  must(pair(t, CARD, 'both', SHOP));
  feed(t, SHOP, [sale('o-1', 9000, 'F-1')]);
  must(createAccount(b.ctx, { number: '1096', name: 'Durchlaufkonto Laden', type: 'asset', idempotencyKey: key() }));
  must(setSettlementTemplate(b.ctx, { ...SHOP, clearingAccountId: b.acc('1096'), kinds: { sale: { action: 'book', accountId: b.acc('3400'), taxCode: null } }, idempotencyKey: key() }));
  // The other company has its own shop under the same names: 1002 waits in a file there, and 1003 is the id of a sale.
  must(importSettlement(b.ctx, { settlement: { schema: 'till-settlement/v1', source: SHOP, currency: 'CHF', events: [{ ...sale('1003', 5000), net: '50.00', vat: null }] }, idempotencyKey: key(), dryRun: false }), 'other feed');
  file(t, [['2026-07-19', '50.00', '1002', '']], mapping('Beleg'), b.ctx);
  assert.deepEqual(
    [t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_reading_row WHERE workspace_id = ?').get(b.ctx.workspaceId).n, t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_feed_event WHERE workspace_id = ?').get(b.ctx.workspaceId).n],
    [1, 1],
    'the other company holds both numbers',
  );
  feed(t, CARD, [sale('c-2', 5000, '1002'), sale('c-3', 5000, '1003')]);
  assert.deepEqual(why(t), [['c-2', 'no_number'], ['c-3', 'no_number']]);
});
