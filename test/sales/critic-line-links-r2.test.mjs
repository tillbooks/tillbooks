// @ts-nocheck
/**
 * The line link critic, round 2, 22.12.2026 (head 9403698c2, not the author): what a draft's lines bill after a save.
 * Every probe asserts the RIGHT result; findings 1 to 3 were `todo` there and are repaired. Synthetic data only.
 * Since the rebuild after round 3 a save only its caller can explain is refused (`line_ids_needed`); `save` of the support file
 * then proves that nothing was written and answers the refusal, so "billed once, or told" holds with the order still billed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { bare, full, good, hoursDraft, orderDraft, savedOrRefused } from './critic-line-links-support.mjs';
import { registerRebillSource, unregisterRebillSource } from '../../dist/core/billing/index.js';

const codes = (r) => (r.warnings ?? []).map((x) => x.code);
const check = (w) => good(w.call ? w.call('billing_link_check', {}) : w.run('billing_link_check', {})).findings;

/** An order of two lines without an article, billed on one draft. */
function textOrder() {
  const w = book();
  const orderId = confirmedOrder(w, [
    { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { description: 'Planung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' },
  ]);
  const invoice = () => w.run('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const { invoiceId } = good(invoice());
  const read = () => w.must('get_document', { documentId: invoiceId }).lines;
  const save = (lines) => savedOrRefused(w.store.db, () => w.run('update_document', { documentId: invoiceId, patch: { lines }, idempotencyKey: w.key('u') }));
  return { w, invoiceId, invoice, read, save };
}

for (const [what, change] of [
  ['its quantity edited (kept its link on aa85f3080)', { quantityMilli: 2000 }],
  ['its price edited (kept its link on aa85f3080)', { unitPriceMinor: 12000 }],
  ['its words edited', { description: 'Montage vor Ort' }],
  ['unchanged', {}],
]) {
  test(`E1 an order line without an article, sent without its id beside a line with its id, ${what}: billed once, or the caller is told`, () => {
    const b = textOrder();
    const [montage, planung] = b.read();
    const r = b.save([{ ...bare(montage), ...change }, full(planung)]);
    const second = b.invoice();
    assert.ok(!second.ok || codes(r).includes('order_released'), `billed again as ${second.invoiceId}, warnings ${JSON.stringify(codes(r))}, check ${JSON.stringify(check(b.w).map((f) => f.kind))}`);
  });
}

test('E1b both invoices of finding 1 can be issued: the order bills Montage three times for one', () => {
  const b = textOrder();
  const [montage, planung] = b.read();
  b.save([{ ...bare(montage), quantityMilli: 2000 }, full(planung)]);
  const second = b.invoice();
  const issued = [b.invoiceId, second.invoiceId].map((id) => id !== undefined && b.w.run('issue_invoice', { invoiceId: id, idempotencyKey: b.w.key('iss') }).ok);
  assert.notDeepEqual(issued, [true, true]);
});

test('E1c the same edit on an order line WITH an article, and without any id: refused with the lines named, right with the ids', () => {
  // Round 2 asserted a warning here, round 3 a kept link; both were guesses.
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 4000, unitPriceMinor: 7000 }]);
  const [x, y] = b.read();
  const no = b.save([{ ...bare(x), quantityMilli: 2000 }, full(y)]);
  assert.deepEqual([no.error, no.positions, no.stored.map((l) => [l.id, l.bills])], ['line_ids_needed', [1], [[x.id, ['order']]]]);
  assert.deepEqual(codes(b.save([{ ...full(x), quantityMilli: 2000 }, full(y)])), []);
  assert.deepEqual(b.placed(), [[[1, 2000]], [[2, 4000]]]);
  const t = textOrder();
  const [m, p] = t.read();
  assert.equal(t.save([{ ...bare(m), quantityMilli: 2000 }, bare(p)]).error, 'line_ids_needed');
  assert.equal(t.invoice().error, 'nothing_to_invoice');
});

test('E2 a flat fee typed by hand with the day of an hour that was taken out on purpose: nothing is certain', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]], [{ description: 'Anfahrt pauschal', quantityMilli: 1000, unitPriceMinor: 16000, supplyDate: '2026-06-10', taxCode: 'UST26' }]);
  assert.deepEqual(check(b.w), []);
  b.save(b.read().slice(1).map(full));
  assert.deepEqual(b.placed(), [null, 1], 'the save itself is right');
  assert.deepEqual(check(b.w).filter((f) => f.certainty === 'certain').map((f) => f.kind), []);
});

test('E3 the hours line of 10.6. leaves, a new line of the same words and figures for 20.6. comes in, the rest by id: the hour is open again', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]]);
  const [first, second] = b.read();
  assert.equal(b.save([full(second), { ...bare(first), supplyDate: '2026-06-20' }]).error, 'line_ids_needed');
  assert.deepEqual(codes(b.save([full(second), { ...bare(first), id: null, supplyDate: '2026-06-20' }])), ['time_released']);
  assert.deepEqual(b.placed(), [null, 1]);
});

test('G1 hours, no id in the call: 120 random saves, quantity or price edited, removed, reordered, beside hand-typed lines of the same figures', () => {
  let seed = 3;
  const r = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let round = 0; round < 15; round += 1) {
    const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90], ['2026-06-12', 60]], [{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 16000 }, { description: 'Material', quantityMilli: 1500, unitPriceMinor: 16000 }]);
    b.save(b.read().map((l) => ({ ...full(l), description: `${l.description} ${l.position}` })));
    let owner = b.placed();
    for (let s = 0; s < 8; s += 1) {
      const lines = b.read();
      let plan = lines.filter(() => r() > 0.25).map((l) => ({
        from: l.position,
        sent: { ...bare(l), ...(r() < 0.3 ? { quantityMilli: 500 + Math.floor(r() * 4) * 500 } : {}), ...(r() < 0.3 ? { unitPriceMinor: r() < 0.5 ? 16000 : 15000 } : {}) },
      }));
      if (plan.length === 0) plan = [{ from: lines[0].position, sent: bare(lines[0]) }];
      plan = plan.map((x) => [r(), x]).sort((a, c) => a[0] - c[0]).map((x) => x[1]);
      if (b.save(plan.map((x) => x.sent)).ok === false) {
        assert.deepEqual(b.placed(), owner);
        continue;
      }
      owner = owner.map((p) => {
        const at = p === null ? -1 : plan.findIndex((x) => x.from === p);
        return at < 0 ? null : at + 1;
      });
      assert.deepEqual(b.placed(), owner, `round ${round}, save ${s}`);
    }
  }
});

test('G2 repeated and unknown ids are refused and write nothing (A10 US-A10.31); copies without an id leave the hours on the first line', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]]);
  const [x, y] = b.read();
  const refused = (lines) => b.w.call('update_document', { documentId: b.invoiceId, patch: { lines }, idempotencyKey: `g2-${lines.length}-${lines.map((l) => l.id).join('-')}` });
  assert.equal(refused([full(x), full(x), full(y)]).error, 'invalid_input');
  assert.equal(refused([full(x), { ...full(y), id: 'fremd' }]).error, 'line_id_unknown');
  assert.deepEqual(b.placed(), [1, 2]);
  b.save([full(x), bare(x), full(y), bare(y)]);
  assert.deepEqual(b.placed(), [1, 3]);
  assert.equal(new Set(b.read().map((l) => l.id)).size, 4);
  const c = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]]);
  const [k, l] = c.read();
  c.save([bare(l), bare(k)]);
  assert.deepEqual(c.placed(), [2, 1]);
});

test('G3 units on: reordered, two lines without ids, each link stays; an unknown id is refused and writes nothing', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 9000 }, { quantityMilli: 3000, unitPriceMinor: 8000 }]);
  b.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: b.w.key('set') });
  const [x, y, z] = b.read();
  assert.deepEqual(codes(b.save([full(z), bare(x), bare(y)])), []);
  assert.deepEqual(b.placed(), [[[2, 1000]], [[3, 2000]], [[1, 3000]]]);
  const r = b.w.run('update_document', { documentId: b.invoiceId, patch: { lines: [{ ...full(z), id: 'fremd' }] }, idempotencyKey: b.w.key('u') });
  assert.equal(r.error, 'line_id_unknown');
  assert.deepEqual(b.placed(), [[[2, 1000]], [[3, 2000]], [[1, 3000]]]);
});

test('G4 a replay after a later save answers the first result and writes nothing', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 9000 }]);
  const y = b.read()[1];
  const input = { documentId: b.invoiceId, patch: { lines: [full(y)] }, idempotencyKey: 'r2-replay' };
  const first = b.w.must('update_document', input);
  b.save([{ ...full(y), quantityMilli: 1500 }]);
  const snap = () => JSON.stringify(['document', 'document_line', 'so_line', 'so_line_invoice'].map((t) => b.w.store.db.prepare(`SELECT * FROM ${t}`).all()));
  const before = snap();
  assert.deepEqual(b.w.must('update_document', input), first);
  assert.equal(snap(), before);
});

test('G5 orders: a removed line and a hand-typed line of the same article, with and without ids: right, and the order line that left is told', () => {
  for (const send of [full, bare]) {
    const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 9000 }], [{ quantityMilli: 3000, unitPriceMinor: 9000 }]);
    const l = b.read();
    assert.deepEqual(codes(b.save([send(l[2]), send(l[1])])), ['order_released']);
    assert.deepEqual(b.placed(), [[], [[2, 2000]]]);
    assert.deepEqual(codes(b.save([send(b.read()[0])])), ['order_released']);
    assert.deepEqual(b.placed(), [[], []]);
  }
});

test('G6 an order billed in two parts: the first draft saved again without ids stays at its part', () => {
  const b = orderDraft([{ quantityMilli: 4000, unitPriceMinor: 10000 }]);
  b.save([{ ...full(b.read()[0]), quantityMilli: 1000 }]);
  assert.deepEqual(b.read(b.invoice()).map((l) => l.quantityMilli), [3000]);
  b.save([bare(b.read()[0])]);
  assert.deepEqual(b.placed(), [[[1, 1000]]]);
  assert.deepEqual(check(b.w), []);
});

test('G7 rebilled expenses and the booking account follow the line, a removed line gives its expense back', () => {
  const items = [{ id: 'e1', line: null }, { id: 'e2', line: null }];
  const at = (id) => items.find((i) => i.id === id);
  registerRebillSource({
    name: 'critic-r2',
    list: () => [],
    claim: () => [],
    linked: (_ctx, ids) => items.filter((i) => ids.includes(i.line)).map((i) => ({ id: i.id, invoiceLineId: i.line })),
    repoint: (_ctx, id, line) => void (at(id).line = line),
    release: (_ctx, ids) => ids.map((id) => ((at(id).line = null), id)),
  });
  try {
    const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60]]);
    const [x, y] = b.read();
    at('e1').line = x.id;
    at('e2').line = y.id;
    const account = b.w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3400'").get(b.w.workspaceId).id;
    b.w.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE id IN (?, ?)').run(account, x.id, y.id);
    const where = () => items.map((i) => b.read().find((l) => l.id === i.line)?.position ?? null);
    const accounts = () => b.w.store.db.prepare('SELECT account_override_id AS a FROM document_line WHERE document_id = ? ORDER BY position').all(b.invoiceId).map((r) => r.a);
    b.save([{ description: 'Neu', quantityMilli: 1000, unitPriceMinor: 16000, taxCode: 'UST81' }, bare(y), full(x)]);
    assert.deepEqual([where(), b.placed(), accounts()], [[3, 2], [3, 2], [null, account, account]]);
    const r = b.save([bare(b.read()[1])]);
    assert.deepEqual([where(), b.placed(), accounts(), r.warnings[0].expenseIds], [[null, 1], [null, 1], [account], ['e1']]);
  } finally {
    unregisterRebillSource('critic-r2');
  }
});

test('G8 the check writes nothing: every table of the book is the same afterwards', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]]);
  const { db } = b.w.store;
  const dump = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => db.prepare(`SELECT * FROM "${t.name}"`).all()));
  const before = [dump(), db.prepare('SELECT total_changes() AS n').get().n];
  check(b.w);
  assert.deepEqual([dump(), db.prepare('SELECT total_changes() AS n').get().n], before);
});

// ------------------------------------------------------------------ added by the author

test('A1 every order line a save takes off the draft is told; one that stays is not', () => {
  const t = textOrder();
  const [montage, planung] = t.read();
  const r = t.save([full(planung)]);
  const so = (l) => t.w.store.db.prepare("SELECT id FROM so_line WHERE workspace_id = ? AND description = ?").get(t.w.workspaceId, l.description).id;
  assert.deepEqual(r.warnings, [{ code: 'order_released', soLineIds: [so(montage)], count: 1 }]);
  assert.deepEqual(codes(t.save([{ ...full(planung), description: 'Planung und Bau' }])), []);
  assert.equal(t.invoice().ok, true);
});

test('A2 an article picked on a stored order line, as the Studio sends it (its id, the item, a fill): the order quantity stays on it', () => {
  for (const units of ['off', 'on']) {
    const t = textOrder();
    if (units === 'on') t.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: t.w.key('set') });
    const item = t.w.must('create_item', { kind: 'service', name: 'Montage', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: t.w.key('it') });
    const [m, p] = t.read();
    const r = t.save([{ id: m.id, itemId: item.item?.id ?? item.itemId, quantityMilli: 1000, fillFromItem: true }, full(p)]);
    assert.deepEqual([codes(r), r.lines[0].id, r.lines[0].unitPriceMinor], [[], m.id, 12000]);
    assert.equal(t.invoice().error, 'nothing_to_invoice');
    // The issue judges the difference to the order, as for every edited line.
    assert.equal(t.w.run('issue_invoice', { invoiceId: t.invoiceId, idempotencyKey: t.w.key('i') }).error, 'order_line_differs');
  }
});

test('A3 a line that names another line\'s order line while that one stays is refused; when that one swaps or leaves it goes through, told', () => {
  const u = textOrder();
  const [x, y] = u.read();
  const so = (l) => u.w.store.db.prepare('SELECT so_line_id AS id FROM so_line_invoice WHERE invoice_line_id = ?').get(l.id).id;
  const [first, second] = [so(x), so(y)];
  const no = u.w.run('update_document', { documentId: u.invoiceId, patch: { lines: [{ ...full(x), soLineId: second }, full(y)] }, idempotencyKey: u.w.key('u') });
  assert.deepEqual([no.error, no.field, no.soLineId, no.billedOn], ['invalid_input', 'lines[0].soLineId', second, { lineId: y.id, position: 2 }]);
  assert.deepEqual([so(x), so(y)], [first, second], 'nothing moved');
  const [q1, q2] = [x.quantityMilli, y.quantityMilli];
  u.save([{ ...full(x), soLineId: second, quantityMilli: q2 }, { ...full(y), soLineId: first, quantityMilli: q1 }]);
  assert.deepEqual([so(x), so(y)], [second, first], 'both said so: they trade');
  assert.deepEqual(u.save([{ ...full(x), soLineId: first, quantityMilli: q1 }]).warnings, [{ code: 'order_released', soLineIds: [second], count: 1 }]);
  assert.equal(so(x), first);
});

test('A4 an order line billed with less than before is told, with more it is not', () => {
  const u = textOrder();
  const [x, y] = u.read();
  const so = u.w.store.db.prepare('SELECT so_line_id AS id FROM so_line_invoice WHERE invoice_line_id = ?').get(x.id).id;
  assert.deepEqual(u.save([{ ...full(x), quantityMilli: 400 }, full(y)]).warnings, [{ code: 'order_reduced', lines: [{ soLineId: so, fromMilli: 1000, toMilli: 400 }], count: 1 }]);
  assert.deepEqual(codes(u.save([{ ...full(x), quantityMilli: 1000 }, full(y)])), []);
});
