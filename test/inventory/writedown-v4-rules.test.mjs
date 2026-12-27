// The rules of the fourth write-down beside its 25 cases (docs/specs/critic/writedown-v4.md): one field per item, at cost ends
// everything, a takeover above an earlier answer, the proof that the question was seen, who else asks, who only reads, the agent
// and the rule engine, rows once, the workspace as the wall. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { freshCtx, must, refused, rest, seedItem, setWorkspaceSetting } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { poSend, poUpsert } from '../../dist/core/purchase/purchaseOrders.js';
import {
  goodsReceiptCreate, goodsReceiptGet, goodsReceiptPost, goodsReceiptUpsertLines, landedCostAllocateConfirm, landedCostReverse, landedCostVoucherCreate,
} from '../../dist/core/procurement/index.js';
import { F, W, answer, ask, back, booked, buy, create, key, ledger, lock, move, oldRun, post, release, run, set, shown, world } from './writedown-v4-helpers.mjs';

const NOV = '2026-11-30';
const D = '2026-12-31';
const JAN = '2027-01-31';
const asked = (out) => refused(out, 'old_write_downs_open');
const acts = (w) => w.ctx.store.db.prepare('SELECT location_id AS at, kind, unit_value_rappen AS v, carried_from_run_id AS old FROM inventory_writedown WHERE workspace_id = ? ORDER BY seq').all(w.workspaceId);
const take = (w, input) => rest(w, 'inventory_writedown_takeover', { idempotencyKey: key('t'), ...input });

test('binding 1: one field per item, recorded for the item and under FIFO for every place with stock', () => {
  const w = world('fifo');
  buy(w, w.A, 100, 1000, '2025-03-02');
  const old = oldRun(w, D, 600);
  buy(w, w.B, 100, 200, '2027-01-10');
  must(answer(w, JAN, 600), '6.00 confirmed');
  const [first, ...places] = acts(w);
  assert.deepEqual(first, { at: null, kind: 'set', v: 600, old: old.id }, 'the item first, so its places count beside it');
  assert.deepEqual(places.map((a) => [a.at, a.v, a.old]).sort(), [w.A, w.B].map((at) => [at, 600, old.id]).sort());
  assert.deepEqual(booked(w, JAN), [80000, 20000], 'cheaper goods bought for another place do not average the write-down away (finding 1: 1200.00)');
  const C = must(upsertStockLocation(w.ctx, { name: 'Halle C', idempotencyKey: key('l') }), 'C').location.id;
  move(w, w.A, C, 100, '2027-02-02');
  assert.deepEqual(booked(w, '2027-02-28'), [80000, 0], 'moved to a third place later: it stays at 6.00');
  assert.equal(must(run(w, '2027-03-31'), 'hints').writeDownHints.filter((h) => h.kind === 'goods_elsewhere').length, 0, 'and nobody is sent looking: the item says it all');

  const average = W();
  oldRun(average, D, 600);
  must(answer(average, D, 600), '6.00');
  assert.deepEqual(acts(average).map((a) => a.at), [null], 'other methods compare the item');
});

test('binding 1: «at cost» ends every statement of the item, also one for a place or a lot', () => {
  for (const make of [W, F]) {
    const w = make();
    must(set(w, 300, '2026-10-31', { locationId: w.A }), 'A 3.00 before the first old mark');
    oldRun(w, D, 600);
    const [item] = must(ask(w, D, [{ itemId: w.itemId, atCost: true }]), 'question').items;
    assert.deepEqual(item.standing.map((s) => [s.locationId, s.unitValueRappen]), [[w.A, 300]], 'it is shown before it ends');
    must(answer(w, D, 'cost'), 'at cost');
    const cost = make === W ? 100000 : 120000;
    assert.equal(shown(w, D), cost);
    assert.equal(shown(w, JAN), cost);
    assert.ok(shown(w, NOV) < cost, 'an earlier day keeps what was said for it');
    must(set(w, 500, JAN, { locationId: w.A }), 'a new statement counts again');
    assert.equal(shown(w, JAN), cost - 50000);
  }
});

test('«at cost» for an earlier day does not move a later day that was answered before it, and says what counts there', () => {
  const w = world('weighted_average');
  buy(w, w.A, 100, 1000, '2025-03-02');
  buy(w, w.B, 100, 1000, '2025-03-02');
  must(set(w, 100, '2026-10-31', { locationId: w.B }), 'B 1.00');
  oldRun(w, NOV, 600);
  must(answer(w, D, 600), 'December 6.00');
  assert.equal(shown(w, D), 70000);
  const out = must(answer(w, NOV, 'cost'), 'November at cost, said later');
  assert.deepEqual([shown(w, NOV), shown(w, D), shown(w, JAN)], [200000, 70000, 70000]);
  assert.deepEqual(out.items[0].laterStatements.map((s) => [s.locationId, s.unitValueRappen]).sort(), [[null, 600], [w.B, 100]].sort());
});

// The old program booked October at cost, a person spoke for January, then the old program was used once more for September.
// December is open, January is answered: what is said for December may not move January (critic of 122780c27, finding 1).
function januaryAnswered(january) {
  const w = world('fifo');
  must(settingsSet(w.ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }), 'setting');
  buy(w, w.A, 100, 1000, '2026-01-05');
  buy(w, w.B, 100, 50, '2026-01-06');
  oldRun(w, '2026-10-31');
  january(w);
  oldRun(w, '2026-09-30', 400);
  assert.deepEqual([D, JAN].map((d) => must(ask(w, d), d).openCount), [1, 0], 'December asks, January was answered');
  return { w, before: shown(w, JAN) };
}
for (const [what, january, value] of [
  ['a value for the item, the answer higher', (w) => must(set(w, 200, JAN), '2.00'), 400],
  ['a value for the item, the answer lower', (w) => must(set(w, 430, JAN), '4.30'), 10],
  ['a value for the item over a lower place, the answer at cost', (w) => { must(set(w, 10, NOV, { locationId: w.B }), 'B 0.10'); must(set(w, 200, JAN), '2.00'); }, 'cost'],
  ['a value for the item, then at cost again on that day', (w) => { must(set(w, 200, JAN), '2.00'); must(release(w, JAN), 'at cost'); }, 10],
]) {
  test(`FIFO, a takeover does not move a later day that was answered on its own: ${what}`, () => {
    const { w, before } = januaryAnswered(january);
    const out = must(answer(w, D, value), 'December');
    assert.equal(shown(w, JAN), before, 'January keeps its figure');
    assert.equal(shown(w, D), out.items[0].valueRappen);
    assert.equal(run(w, JAN).value, before, 'and the run books it');
  });
}

test('binding 4: a takeover above an earlier answer, without allowIncrease, and what it does not reach', () => {
  for (const make of [W, F]) {
    const w = make();
    oldRun(w, NOV, 500);
    oldRun(w, D, 600);
    must(answer(w, NOV, 300), 'November 3.00');
    const before = shown(w, NOV);
    const [item] = must(ask(w, D, [{ itemId: w.itemId, netRealisableValueMinor: 600 }]), 'question').items;
    assert.deepEqual([...new Set(item.standing.map((s) => s.unitValueRappen))], [300], 'the earlier answer is shown');
    const out = must(answer(w, D, 600), 'December 6.00');
    assert.equal(out.items[0].raised, true, 'and the answer says that it went up');
    assert.deepEqual([shown(w, NOV), shown(w, D)], [before, make === W ? 60000 : 80000]);
    refused(set(w, 700, D), make === W ? 'write_down_stands' : 'narrower_write_down_stands');
  }
  const w = F();
  must(set(w, 100, '2026-10-31', { locationId: w.B }), 'B 1.00, said for B');
  oldRun(w, D, 600);
  const out = must(answer(w, D, 600), '6.00');
  assert.deepEqual(out.items[0].notReached.map((s) => [s.locationId, s.unitValueRappen]), [[w.B, 100]]);
  assert.equal(shown(w, D), 60000 + 10000, 'the lower statement for exactly that place stays');
  assert.ok(!acts(w).slice(1).some((a) => a.at === w.B), 'no place row is written over it');
});

test('binding 4: without having seen the question, or an outdated one, nothing is recorded', () => {
  const w = W();
  oldRun(w, D, 600);
  const lines = [{ itemId: w.itemId, netRealisableValueMinor: 600 }];
  assert.equal(refused(take(w, { asOf: D, lines }), 'invalid_input').field, 'seen');
  const { seen } = must(ask(w, D), 'question');
  buy(w, w.A, 10, 1000, '2026-12-20');
  refused(take(w, { asOf: D, lines, seen }), 'takeover_changed');
  assert.deepEqual(acts(w), []);
  must(take(w, { asOf: D, lines, seen: must(ask(w, D), 'again').seen }), 'seen now');
});

test('binding 6: age, bought since, the value booked now and the effect on the result, before anything is recorded', () => {
  const w = W();
  oldRun(w, '2025-12-31', 600);
  buy(w, w.A, 50, 1000, '2026-05-04');
  oldRun(w, NOV);
  const q = must(ask(w, D), 'nothing typed yet');
  assert.deepEqual([q.openCount, q.unanswered, q.nextRunDeltaRappen, q.items[0].valueAfterRappen], [1, 1, null, null]);
  const { items: [i], ...all } = must(ask(w, D, [{ itemId: w.itemId, netRealisableValueMinor: 600 }]), 'typed');
  assert.deepEqual(
    [i.valueFrom, i.ageDays, i.boughtSinceQty, i.qty, i.costRappen, i.bookedRappen, i.valueAfterRappen, i.effectRappen, i.effect],
    ['2025-12-31', 365, 50, 150, 150000, 150000, 90000, -60000, 'expense'],
  );
  assert.deepEqual([all.unanswered, all.effectRappen, all.nextRunDeltaRappen], [0, -60000, -60000]);
  assert.deepEqual(acts(w), [], 'a look records nothing');
  must(answer(w, D, 600), '6.00');
  assert.deepEqual(booked(w, D), [90000, all.nextRunDeltaRappen], 'the run books what the question said');
});

test('an unchanged value stays the value of its old day: the review hint is not silenced by a click', () => {
  const w = W();
  const old = oldRun(w, '2025-12-31', 600);
  must(answer(w, '2026-06-30', 600), 'confirmed in June');
  const hints = must(run(w, D), 'year end').writeDownHints.filter((h) => h.kind === 'review');
  assert.deepEqual(hints.map((h) => [h.unitValueRappen, h.valueFrom, h.fromOlderRunId]), [[600, '2025-12-31', old.id]], 'one hint per answer');
  const [s] = must(rest(w, 'inventory_writedown_list', { itemId: w.itemId }), 'list').standing;
  assert.deepEqual([s.valueFrom, s.since, typeof s.statedAt, typeof s.statedBy], ['2025-12-31', '2026-06-30', 'string', 'string']);
  const typed = W();
  oldRun(typed, '2025-12-31', 600);
  must(answer(typed, '2026-06-30', 550), 'typed anew');
  assert.equal(must(run(typed, D), 'year end').writeDownHints.length, 0);
});

test('who else asks: set, release, a stock run, a value given to a run; who only reads says so', () => {
  const w = W();
  must(set(w, 800, '2026-10-31'), '8.00 before');
  oldRun(w, D, 600);
  asked(set(w, 500, D));
  asked(release(w, D));
  asked(create(w, D, { netRealisableValues: { [w.itemId]: 500 } }));
  asked(rest(w, 'stock_run_valuation', { method: 'weighted_avg', asOf: D, idempotencyKey: key('sr') }));
  assert.equal(w.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM stock_valuation_run').get().n, 0);
  must(set(w, 700, '2026-11-01'), 'a day before the first old mark is no question');

  const p = must(rest(w, 'inventory_valuation_preview', { asOf: D, netRealisableValues: { [w.itemId]: 500 } }), 'preview');
  assert.equal(p.totalValueMinor, 100000, 'read at cost while open, no statement and no given value applied');
  assert.deepEqual([p.openWriteDowns.map((o) => o.itemId), p.givenValues[0].reason, p.givenValues[0].lowers], [[w.itemId], 'old_write_downs_open', false]);
  const r = must(rest(w, 'inventory_valuation_report', { asOf: D }), 'report');
  assert.deepEqual([r.totalValueRappen, r.openWriteDowns.length], [100000, 1]);
  const recon = must(rest(w, 'inventory_reconciliation_report', { asOf: D }), 'reconciliation');
  assert.deepEqual([recon.status, recon.reason, recon.openWriteDowns.length, recon.accounts[0].deltaRappen], ['drift', 'old_write_downs_open', 1, 40000]);
  const check = refused(rest(w, 'inventory_reconciliation_check', { period: '2026-12' }), 'reconciliation_drift');
  assert.equal(check.reason, 'old_write_downs_open');
  assert.deepEqual(must(rest(w, 'inventory_writedown_list', { asOf: D }), 'list').openWriteDowns.map((o) => o.itemId), [w.itemId]);
  must(answer(w, D, 600), '6.00');
  assert.deepEqual([shown(w, D), must(rest(w, 'inventory_valuation_preview', { asOf: D }), 'p').openWriteDowns], [60000, []]);
});

test('the post asks once more: an old program that booked between draft and post', () => {
  const w = W();
  const draft = must(create(w, D), 'draft at cost');
  oldRun(w, D, 600);
  asked(post(w, draft.run.id));
  assert.equal(ledger(w), 60000);
});

test('one open item stops the run for all, and the refusal says so', () => {
  const w = W();
  const second = seedItem(w.ctx, 'stecker');
  must(inv.inventoryMove(w.ctx, { itemId: second, locationId: w.A, qty: 10, movementType: 'receipt', unitCostMinor: 500, effectiveDate: '2025-03-02', idempotencyKey: key('in') }), 'second');
  oldRun(w, D, { [w.itemId]: 600, [second]: 200 });
  const { seen } = must(ask(w, D), 'question');
  must(take(w, { asOf: D, seen, lines: [{ itemId: second, atCost: true }] }), 'one of two');
  const no = asked(create(w, D));
  assert.deepEqual(no.items.map((i) => i.itemId), [w.itemId]);
  assert.equal(no.openCount, 1);
  refused(answer(w, D, 'cost', { itemId: second }), 'nothing_to_take_over');
  must(answer(w, D, 600), 'the other');
  assert.deepEqual(booked(w, D), [65000, 3000]);
});

test('rows once, one key space, bad input writes nothing, the workspace is the wall', () => {
  const w = F();
  oldRun(w, D, 600);
  const { seen } = must(ask(w, D), 'question');
  const input = { asOf: D, seen, lines: [{ itemId: w.itemId, netRealisableValueMinor: 600 }], idempotencyKey: 'once' };
  for (const [bad, field] of [
    [{ lines: [] }, 'lines'], [{ lines: [{ itemId: w.itemId }] }, 'lines.netRealisableValueMinor'], [{ lines: [{ itemId: w.itemId, atCost: true, netRealisableValueMinor: 600 }] }, 'lines.netRealisableValueMinor'],
    [{ lines: [{ itemId: w.itemId, netRealisableValueMinor: -1 }] }, 'lines.netRealisableValueMinor'], [{ lines: [{ itemId: w.itemId, netRealisableValueMinor: 1.5 }] }, 'lines.netRealisableValueMinor'],
    [{ lines: [...input.lines, ...input.lines] }, 'lines.itemId'], [{ asOf: '2026-02-30' }, 'asOf'], [{ idempotencyKey: '' }, 'idempotencyKey'],
  ]) assert.equal(refused(rest(w, 'inventory_writedown_takeover', { ...input, ...bad }), 'invalid_input').field, field);
  refused(rest(w, 'inventory_writedown_takeover', { ...input, lines: [{ itemId: 'item_nope', atCost: true }] }), 'not_found');
  assert.deepEqual(acts(w), []);

  const one = must(rest(w, 'inventory_writedown_takeover', input), 'first');
  assert.deepEqual(must(rest(w, 'inventory_writedown_takeover', input), 'replay'), one);
  assert.equal(acts(w).length, 3);
  refused(inv.inventoryWriteDownTakeover(w.ctx, { ...input, lines: [{ itemId: w.itemId, atCost: true }] }), 'idempotency_key_conflict');
  assert.throws(() => w.ctx.store.db.prepare('UPDATE inventory_writedown SET unit_value_rappen = 1').run(), /inventory_writedown_immutable/);

  const other = freshCtx('Andere GmbH', { deps: w.deps });
  assert.deepEqual(must(rest(other, 'inventory_writedown_takeover_preview', { asOf: D }), 'their question').items, []);
  refused(rest(other, 'inventory_writedown_takeover', { ...input, seen: must(rest(other, 'inventory_writedown_takeover_preview', { asOf: D }), 'q').seen }), 'not_found');
  lock(w, '2026-12');
  assert.deepEqual(must(inv.inventoryWriteDownTakeover(w.ctx, input), 'a replay still answers').items.length, 1);
});

test('an item with a statement is archived, never deleted: the refusal names the write-down', () => {
  const w = F();
  must(set(w, 300, D), 'set');
  const out = rest(w, 'delete_item', { itemId: w.itemId, idempotencyKey: 'del' });
  assert.equal(out.error, 'item_referenced');
  assert.ok(out.refs.includes('inventory_writedown'), out.refs.join());
});

test('the reason setting holds for a takeover too', () => {
  const w = W();
  oldRun(w, D, 600);
  setWorkspaceSetting(w.ctx, 'valuation.writedown_reason_required', 'on');
  const { seen } = must(ask(w, D), 'question');
  const input = { asOf: D, seen, lines: [{ itemId: w.itemId, netRealisableValueMinor: 600 }] };
  refused(take(w, input), 'reason_required');
  must(take(w, { ...input, reason: 'Preisliste geprüft' }), 'with a reason');
});

test('an agent waits for a person, also where stock work is automatic; a rule never answers', () => {
  const w = W();
  oldRun(w, D, 600);
  const studio = (verb, input) => getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, ...input });
  const agent = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body;
  for (const capability of ['stock', 'post']) must(studio('set_agent_dial', { capability, level: 'auto', idempotencyKey: `auto-${capability}` }), 'auto');
  asked(agent('inventory_valuation_create', { asOf: D, idempotencyKey: 'ac' }));
  asked(agent('inventory_valuation_opening', { asOf: D, lines: [{ itemId: w.itemId, qty: 100, valueRappen: 100000 }], idempotencyKey: 'ao' }));
  const { seen } = must(agent('inventory_writedown_takeover_preview', { asOf: D }), 'the agent looks');
  const waits = agent('inventory_writedown_takeover', { asOf: D, seen, lines: [{ itemId: w.itemId, atCost: true }], idempotencyKey: 'at' });
  assert.equal(waits.drafted, true, JSON.stringify(waits).slice(0, 200));
  assert.deepEqual([acts(w), ledger(w)], [[], 60000]);
  assert.deepEqual(asked(agent('inventory_valuation_create', { asOf: D, idempotencyKey: 'ac2' })).waiting, [waits.actionId], 'the refusal names what already waits');
  must(studio('approve_drafted_action', { actionId: waits.actionId }), 'a person says yes');
  assert.equal(shown(w, D), 100000);

  const late = W();
  oldRun(late, D, 600);
  const agent2 = (verb, input) => handleRest(verb, { workspaceId: late.workspaceId, ...input }, { ...late.deps, actor: 'agent' }).body;
  const q = must(agent2('inventory_writedown_takeover_preview', { asOf: D }), 'q');
  const draft = agent2('inventory_writedown_takeover', { asOf: D, seen: q.seen, lines: [{ itemId: late.itemId, atCost: true }], idempotencyKey: 'x' });
  must(answer(late, D, 600), 'a person answers meanwhile');
  assert.equal(getAction('approve_drafted_action').run({ ...late.deps, actor: 'studio' }, { workspaceId: late.workspaceId, actionId: draft.actionId }).ok, false);
  assert.equal(shown(late, D), 60000, 'the approval of the older card lifts nothing');

  for (const verb of ['inventory_writedown_takeover', 'inventory_valuation_opening', 'inventory_writedown_set', 'inventory_valuation_post']) {
    assert.ok(isNotAutomatable(verb), `${verb} is not on the denylist`);
  }
});

test('a reversal writes no statement and never lifts a figure, old or new', () => {
  const w = W();
  const nov = oldRun(w, NOV, 600);
  const dec = oldRun(w, D, 500);
  const before = [NOV, D, JAN].map((d) => shown(w, d));
  for (const r of [dec, nov]) must(back(w, r.id), 'back');
  assert.deepEqual([acts(w), [NOV, D, JAN].map((d) => shown(w, d))], [[], before]);
  asked(create(w, D));
});

test('the booked check: an old run by its own lines, a dropped write-down by name, an answered day by the statements', () => {
  const w = W();
  const nov = oldRun(w, NOV, 600);
  const dec = oldRun(w, D);
  const check = () => must(rest(w, 'inventory_valuation_booked_check', {}), 'check').runs.map((r) => [r.runId, r.differenceRappen, ...r.items.map((i) => i.cause)]);
  assert.deepEqual(check(), [[dec.id, 40000, 'write_down_dropped']]);
  const [i] = must(rest(w, 'inventory_valuation_booked_check', {}), 'check').runs[0].items;
  assert.deepEqual([i.bookedValueRappen, i.expectedValueRappen, i.earlierRunId, i.earlierAsOf, i.earlierUnitValueRappen], [100000, 60000, nov.id, NOV, 600]);
  must(answer(w, D, 'cost'), 'December at cost');
  assert.deepEqual(check(), [], 'answered: that run was right');
  buy(w, w.A, 10, 1000, '2026-11-15');
  assert.deepEqual(check().map((r) => r.slice(2)), [['stock_changed'], ['stock_changed']]);
});

test('case 25: freight on an old book asks before it reaches the books, and at 6.00 nothing of it stays on the stock', () => {
  const w = world('weighted_average');
  const { ctx } = w;
  const acc = (number) => ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant', idempotencyKey: key() }), 'vendor').contact.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId: w.itemId, qty: 100, unitPriceRappen: 1000 }], idempotencyKey: key() }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: key() }), 'send');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(w.workspaceId, po.poId).id;
  const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: '2026-10-05', defaultLocationId: w.A, idempotencyKey: key() }), 'gr').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty: 100 }], idempotencyKey: key() }), 'lines');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: key() }), 'receive');
  const line = must(goodsReceiptGet(ctx, { grId: gr.id }), 'get').goodsReceipt.lines[0].id;
  oldRun(w, D, 600);
  const voucher = must(landedCostVoucherCreate(ctx, {
    costLines: [{ componentType: 'freight', amountMinor: 5000 }], targetGrLineIds: [line], effectiveDate: '2027-01-10', allocationMethod: 'by_value',
    inventoryAccountId: acc('1200'), clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(),
  }), 'voucher').voucher;
  const no = asked(landedCostAllocateConfirm(ctx, { voucherId: voucher.id, idempotencyKey: 'same' }));
  assert.deepEqual([no.asOf, ledger(w)], ['2027-01-10', 60000]);
  must(answer(w, no.asOf, 600), 'on the day it names');
  must(landedCostAllocateConfirm(ctx, { voucherId: voucher.id, idempotencyKey: 'same' }), 'the same call again');
  assert.equal(ledger(w), 60000, 'the freight is an expense');
  assert.deepEqual(booked(w, JAN), [60000, 0]);
  must(landedCostReverse(ctx, { voucherId: voucher.id, idempotencyKey: key() }), 'reversal asks nothing');
  assert.equal(ledger(w), 60000);
});

test('the texts: the refusal carries the way, in both languages', async () => {
  const { readFileSync } = await import('node:fs');
  for (const [lang, what] of [['de-CH', /Bestätige/], ['en', /Confirm/]]) {
    const { errors } = JSON.parse(readFileSync(new URL(`../../app/src/i18n/${lang}.json`, import.meta.url), 'utf8'));
    assert.match(errors.old_write_downs_open, what);
    for (const code of ['takeover_changed', 'nothing_to_take_over', 'quantity_needs_place']) assert.equal(typeof errors[code], 'string', `${lang} ${code}`);
  }
});
