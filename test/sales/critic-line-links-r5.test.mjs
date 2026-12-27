// @ts-nocheck
/**
 * The line link critic, round 5, 22.12.2026 (head c9c15d3c0, not the author): `placeLinks`, `order_reduced` and `certain`.
 * Every probe asserts the RIGHT result; a finding was marked `todo` and is live since its repair (22.12.2026). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, hoursDraft, key, orderDraft } from './critic-line-links-support.mjs';
import { book, confirmedOrder } from './so-w0-support.mjs';
import { placeLinks } from '../../dist/core/sales/orderInvoiceLink.js';

const L = (q, unitPriceMinor, description) => ({ quantityMilli: q * 1000, unitPriceMinor, ...(description ? { description } : {}) });
const call = (b, verb, input) => (b.w.run ?? b.w.call)(verb, input);
const save = (b, lines, idempotencyKey = key('u')) => call(b, 'update_document', { documentId: b.invoiceId, patch: { lines }, idempotencyKey });
const codes = (r) => (r.warnings ?? []).map((x) => x.code);
const findings = (b) => call(b, 'billing_link_check', {}).findings.map((f) => [f.kind, f.certainty]);
const dump = (b) => {
  const { db } = b.w.store;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
};
const links = (b) => b.w.store.db.prepare('SELECT id, so_line_id AS so, invoice_line_id AS line, qty FROM so_line_invoice WHERE invoice_id = ? ORDER BY rowid').all(b.invoiceId);
const invoiced = (b) => new Map(b.w.store.db.prepare('SELECT id, invoiced_qty AS q FROM so_line').all().map((r) => [r.id, r.q]));
const sumOf = (rows) => rows.reduce((m, r) => m.set(r.so, (m.get(r.so) ?? 0) + r.qty), new Map());
const rng = (seed) => {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
};
const pick = (r, list) => list[Math.floor(r() * list.length)];
const mix = (r, list) => list.map((x) => [r(), x]).sort((a, c) => a[0] - c[0]).map((x) => x[1]);

/** An order of two goods codes and one charge: the charge is one order line on two lines of the draft (900 and 100). */
function splitDraft(extra = []) {
  const w = book();
  const lines = [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' },
    { description: 'Fachbuch', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' },
    { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 10000, ancillary: true },
    ...extra,
  ];
  const orderId = confirmedOrder(w, lines);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') });
  const read = () => w.must('get_document', { documentId: invoiceId }).lines;
  const so = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(orderId).map((x) => x.id);
  return { w, orderId, invoiceId, read, so };
}

/** The law of a save that went through, from the rows before and after alone. */
function judge(b, before, sent, answer, at) {
  const after = links(b);
  const now = b.read();
  const [was, is] = [sumOf(before), sumOf(after)];
  const released = new Set((answer.warnings ?? []).filter((x) => x.code === 'order_released').flatMap((x) => x.soLineIds));
  const reduced = new Map((answer.warnings ?? []).filter((x) => x.code === 'order_reduced').flatMap((x) => x.lines).map((x) => [x.soLineId, x]));
  for (const [so, qty] of was) {
    if ((is.get(so) ?? 0) < qty) assert.ok(released.has(so) || reduced.has(so), `${at}: ${so} fell ${qty} -> ${is.get(so) ?? 0} without a word`);
  }
  for (const [so, x] of reduced) assert.deepEqual([x.fromMilli, x.toMilli, x.toMilli < x.fromMilli], [was.get(so), is.get(so), true], `${at}: order_reduced is false`);
  for (const so of released) assert.ok(before.filter((l) => l.so === so).length > after.filter((l) => l.so === so).length, `${at}: order_released is false`);
  for (const so of is.keys()) assert.ok(was.has(so), `${at}: a link appeared`);
  for (const l of after) assert.equal(l.qty, now.find((x) => x.id === l.line)?.quantityMilli, `${at}: a link bills what its line says`);
  const cache = invoiced(b);
  for (const so of was.keys()) assert.equal(cache.get(so) - (b.elsewhere?.get(so) ?? 0), is.get(so) ?? 0, `${at}: the order knows`);
  sent.forEach((x, i) => {
    if (x.soLineId !== undefined) assert.ok(after.some((l) => l.line === now[i].id && l.so === x.soLineId), `${at}: a line naming an order line bills it`);
    else for (const l of before.filter((k) => k.line === now[i].id)) assert.ok(after.some((k) => k.id === l.id && k.line === l.line), `${at}: a line that stays keeps its link`);
  });
}

const QTY = [0, 100, 400, 900, 1000, 2000, 5000];

test('P1 600 random saves naming order lines (own, another, twice), ids kept, left out, null, unknown, repeated, split charges, a part billed elsewhere: every fall is told exactly, nothing else is', () => {
  const count = { ok: 0, line_ids_needed: 0, invalid_input: 0, line_id_unknown: 0, reduced: 0, released: 0, swapped: 0 };
  for (const kind of ['split', 'plain', 'elsewhere', 'units']) {
    const r = rng(kind.length * 7919 + 5);
    for (let round = 0; round < 30; round += 1) {
      let b;
      if (kind === 'split') b = splitDraft([{ description: 'Montage', quantityMilli: 5000, unitPriceMinor: 7000, taxCode: 'UST81' }]);
      else b = orderDraft([L(2, 9000), L(1, 9000), L(5, 7000, 'Erde')], [L(1, 9000)]);
      if (kind === 'elsewhere') {
        b.read().filter((l) => l.description === 'Erde').forEach((l) => call(b, 'update_document', { documentId: b.invoiceId, patch: { lines: b.read().map((x) => ({ ...full(x), ...(x.id === l.id ? { quantityMilli: 2000 } : {}) })) }, idempotencyKey: key('e') }));
        assert.equal(typeof b.invoice(), 'string');
        b.elsewhere = new Map(b.w.store.db.prepare('SELECT so_line_id AS so, SUM(qty) AS q FROM so_line_invoice WHERE invoice_id <> ? GROUP BY so_line_id').all(b.invoiceId).map((x) => [x.so, x.q]));
      }
      if (kind === 'units') b.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: key('s') });
      for (let s = 0; s < 5; s += 1) {
        const stored = b.read();
        const before = links(b);
        const billed = [...new Set(before.map((l) => l.so))];
        if (billed.length === 0) break;
        const naming = r() < 0.6;
        const swap = naming && r() < 0.35;
        const plan = stored.filter(() => r() < 0.85).map((l) => {
          const m = r();
          return {
            ...bare(l),
            ...(m < 0.7 ? { id: l.id } : m < 0.85 ? {} : { id: m < 0.92 ? null : kind === 'units' ? l.id : 'docline_unbekannt' }),
            ...(r() < 0.4 ? { quantityMilli: pick(r, QTY) } : {}),
            ...(naming && r() < (swap ? 1 : 0.35) ? { soLineId: pick(r, billed) } : {}),
          };
        });
        if (r() < 0.35) plan.push({ ...bare(pick(r, stored)), id: null, quantityMilli: pick(r, QTY), ...(naming ? { soLineId: pick(r, billed) } : {}) });
        if (r() < 0.1) plan.push(full(pick(r, stored)));
        if (plan.length === 0) continue;
        if (swap) { // a full permutation: every line names one link's order line
          const ring = mix(r, before.map((l) => l.so));
          plan.forEach((x, i) => { if (ring[i] === undefined) delete x.soLineId; else x.soLineId = ring[i]; });
        }
        const sent = mix(r, plan);
        const was = dump(b);
        const u = save(b, sent);
        const at = `${kind} ${round}/${s}`;
        if (!u.ok) {
          assert.ok(['line_ids_needed', 'invalid_input', 'line_id_unknown'].includes(u.error), `${at}: ${JSON.stringify(u)}`);
          count[u.error] += 1;
          assert.equal(dump(b), was, `${at}: a refusal writes nothing`);
          if (sent.every((x) => x.id === null || stored.some((l) => l.id === x.id)) && new Set(sent.map((x) => x.id).filter(Boolean)).size === sent.filter((x) => x.id).length) {
            assert.equal(u.error, 'invalid_input', `${at}: ids say it all`);
            assert.ok(sent.some((x) => x.soLineId !== undefined), `${at}: refused though nothing is named`);
          }
          continue;
        }
        count.ok += 1;
        if (swap) count.swapped += 1;
        if (codes(u).includes('order_reduced')) count.reduced += 1;
        if (codes(u).includes('order_released')) count.released += 1;
        judge(b, before, sent, u, at);
      }
    }
  }
  assert.ok(count.ok > 150 && count.reduced > 30 && count.released > 30 && count.swapped > 15 && count.invalid_input > 30, JSON.stringify(count));
});

test('P2 `placeLinks` over every small case, lines with two links included: a link moves only off a line that is gone or names something, a conflict only when no link can move', () => {
  const orders = ['X', 'Y'];
  const names = [undefined, ...orders];
  let cases = 0;
  const each = (n, list, f, acc = []) => (n === 0 ? f(acc) : list.forEach((x) => each(n - 1, list, f, [...acc, x])));
  each(3, orders, (sos) => each(3, ['a', 'b', 'c'], (on) => {
    const captured = sos.map((soLineId, i) => ({ id: `k${i}`, soLineId, lineId: on[i], qty: 1 }));
    if (new Set(captured.map((c) => c.soLineId + c.lineId)).size < 3) return; // the unique index
    each(3, ['a', 'b', 'c', undefined], (ids) => {
      const given = ids.filter((x) => x !== undefined);
      if (new Set(given).size !== given.length) return;
      each(3, names, (named) => {
        const has = (so) => captured.filter((c) => c.soLineId === so).length;
        if (orders.some((so) => named.filter((x) => x === so).length > has(so))) return; // validateRewriteLinks
        cases += 1;
        const { at, conflict } = placeLinks(captured, ids, named);
        const say = JSON.stringify({ captured: captured.map((c) => c.soLineId + '@' + c.lineId), ids, named, at: [...at], conflict });
        const stays = captured.filter((c) => ids.includes(c.lineId) && named[ids.indexOf(c.lineId)] === undefined);
        if (conflict !== undefined) {
          const need = named.filter((x) => x === conflict.soLineId).length;
          assert.ok(captured.filter((c) => c.soLineId === conflict.soLineId && !stays.includes(c)).length < need, `a wrong conflict ${say}`);
          assert.equal(ids[conflict.keeper] !== undefined && stays.some((c) => c.soLineId === conflict.soLineId && c.lineId === ids[conflict.keeper]), true, say);
          return;
        }
        for (const c of stays) assert.equal(at.get(c.id), ids.indexOf(c.lineId), `a link left a line that stays ${say}`);
        named.forEach((so, i) => {
          if (so === undefined) return;
          const mine = captured.filter((c) => at.get(c.id) === i);
          assert.deepEqual(mine.map((c) => c.soLineId), [so], `a naming line bills exactly that ${say}`);
        });
        // The unique index (order line, invoice line): never two links of one order line on one line, at any step of the write.
        const place = new Map(captured.map((c) => [c.id, c.lineId]));
        for (const c of captured) {
          if (!at.has(c.id)) { place.delete(c.id); continue; }
          const target = ids[at.get(c.id)] ?? `new${at.get(c.id)}`;
          assert.ok(!captured.some((o) => o.id !== c.id && o.soLineId === c.soLineId && place.get(o.id) === target), `the write would collide ${say}`);
          place.set(c.id, target);
        }
      });
    });
  }));
  assert.ok(cases > 1000);
});

test('P3 the refusal is no dead end: the same key, the line given the whole quantity or lowered, and the order bills the rest once', () => {
  const b = orderDraft([L(10, 10000)]);
  const [x] = b.read();
  const k = key('same');
  const no = save(b, [{ ...full(x), quantityMilli: 6000 }, { ...bare(x), id: null, quantityMilli: 4000, soLineId: b.so[0] }], k);
  assert.deepEqual([no.error, no.field, no.billedOn], ['invalid_input', 'lines[1].soLineId', { lineId: x.id, position: 1 }]);
  const yes = save(b, [{ ...full(x), quantityMilli: 6000 }], k);
  assert.deepEqual(yes.warnings, [{ code: 'order_reduced', lines: [{ soLineId: b.so[0], fromMilli: 10000, toMilli: 6000 }], count: 1 }]);
  const second = b.invoice();
  assert.deepEqual(b.read(second).map((l) => l.quantityMilli), [4000]);
  assert.deepEqual([b.invoiceId, second].map((id) => call(b, 'issue_invoice', { invoiceId: id, idempotencyKey: key('i') }).ok), [true, true]);
});

test('P4 a split charge: one part lowered, the sum over both links is told once; one raised as much, nothing', () => {
  const b = splitDraft();
  const l = b.read();
  const set = (q) => l.map((x) => ({ ...full(x), ...(x.description === 'Versand' ? { quantityMilli: q[x.taxCode] } : {}) }));
  assert.deepEqual(save(b, set({ UST81: 800, UST26: 100 })).warnings, [{ code: 'order_reduced', lines: [{ soLineId: b.so[2], fromMilli: 1000, toMilli: 900 }], count: 1 }]);
  assert.deepEqual(codes(save(b, set({ UST81: 700, UST26: 200 }))), []);
  assert.deepEqual(codes(save(b, set({ UST81: 900, UST26: 100 }))), []);
  assert.deepEqual(codes(save(b, set({ UST81: 900, UST26: 100 }))), []);
});

test('P5 a line naming its order line, its unbilled twin sent back unchanged without an id: the twin is there, so nothing is unclear', () => {
  const b = orderDraft([L(1, 10000)], [L(1, 10000)]);
  const [x, hand] = b.read();
  const u = save(b, [{ ...bare(x), quantityMilli: 3000, soLineId: b.so[0] }, bare(hand)]);
  assert.equal(u.ok, true, JSON.stringify(u));
});

test('P6 both parts of a split charge put on one line of the same quantity: the order offers nothing, so nothing is told as open', () => {
  const b = splitDraft();
  const l = b.read();
  const u = save(b, l.filter((x) => !(x.description === 'Versand' && x.taxCode === 'UST26')).map((x) => ({ ...full(x), ...(x.description === 'Versand' ? { quantityMilli: 1000 } : {}) })));
  assert.equal(u.ok, true);
  assert.equal(sumOf(links(b)).get(b.so[2]), 1000);
  assert.deepEqual(codes(u), []);
});

/** What the old release left behind: the hours of `gone` are open, those of `kept` sit on the line that bills `gone`. */
function oldLoss(entries) {
  const b = hoursDraft(entries);
  const [first, second] = b.read();
  save(b, [full(second)]);
  const { db } = b.w.store;
  // The line that stayed was the first one's: its words, day, quantity and price, with the second one's hours on it.
  db.prepare('UPDATE document_line SET description = ?, supply_date = ?, supply_period_end = ?, quantity_milli = ?, unit_price_minor = ?, line_total_minor = ? WHERE id = ?')
    .run(first.description, first.supplyDate, first.supplyPeriodEnd ?? null, first.quantityMilli, first.unitPriceMinor, first.lineTotalMinor, second.id);
  return b;
}

test('P7 the old release\'s loss: another day and another length is certain, equal lengths are still listed, as look', () => {
  assert.deepEqual(findings(oldLoss([['2026-06-10', 60], ['2026-06-11', 120]]))[0], ['hours_open_again', 'certain']);
  const equal = findings(oldLoss([['2026-06-10', 60], ['2026-06-11', 60]]));
  assert.ok(equal.some(([k, c]) => k === 'hours_open_again' && c === 'look'), JSON.stringify(equal));
});

test('P8 ordinary edits of an hours draft by id (one taken out; day, length, price or words of the other changed): never certain', () => {
  const edits = [{ supplyDate: '2026-06-10' }, { quantityMilli: 1000 }, { unitPriceMinor: 9000 }, { description: 'Beratung' }, { supplyDate: '2026-06-12' }, { quantityMilli: 1000, unitPriceMinor: 9000 }];
  for (const minutes of [60, 120]) {
    for (const e of edits) {
      const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', minutes]]);
      assert.deepEqual(codes(save(b, [{ ...full(b.read()[1]), ...e }])), ['time_released']);
      assert.deepEqual(findings(b).filter(([, c]) => c === 'certain'), [], JSON.stringify([minutes, e]));
    }
  }
});

test('P9 an order in boxes, units on, saved back as the Studio reads it: no warning, the link as it was; fewer boxes are told in boxes', () => {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const item = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  const orderId = confirmedOrder(w, [{ itemId, description: 'Mineral', quantityMilli: 5000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }]);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') });
  const b = { w, invoiceId };
  const [x] = w.must('get_document', { documentId: invoiceId }).lines;
  assert.deepEqual([x.unit, x.quantityMilli], ['box', 5000]);
  const sent = { ...full(x), unit: x.unit, unitNum: x.unitNum, unitDen: x.unitDen };
  const was = links(b);
  assert.deepEqual([codes(save(b, [sent])), links(b)], [[], was]);
  assert.deepEqual(save(b, [{ ...sent, quantityMilli: 3000 }]).warnings, [{ code: 'order_reduced', lines: [{ soLineId: was[0].so, fromMilli: 5000, toMilli: 3000 }], count: 1 }]);
});

test('P10 two order lines that read alike, one named and changed, the other sent back unchanged without an id', () => {
  const b = orderDraft([L(1, 10000), L(1, 10000)]);
  const [x, y] = b.read();
  const u = save(b, [{ ...bare(x), quantityMilli: 3000, soLineId: b.so[0] }, bare(y)]);
  assert.equal(u.ok, true, JSON.stringify(u));
});

test('P11 24 pieces ordered, the draft line changed to 2 boxes of 12: the same goods, so the order has nothing left', () => {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const item = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  const orderId = confirmedOrder(w, [{ itemId, description: 'Mineral', quantityMilli: 24000, unitPriceMinor: 100, taxCode: 'UST81' }]);
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') });
  const [x] = w.must('get_document', { documentId: invoiceId }).lines;
  const u = save({ w, invoiceId }, [{ ...full(x), quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200 }]);
  assert.equal(u.ok, true, JSON.stringify(u));
  const issued = w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
  // Changed 22.12.2026 (A10 US-A10.29): 12.00 a box is the order's 1.00 a piece, so nothing differs and no reason is asked.
  assert.equal(issued.ok, true, JSON.stringify(issued));
  assert.deepEqual([codes(u), w.run('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i2') }).error], [[], 'nothing_to_invoice']);
});
