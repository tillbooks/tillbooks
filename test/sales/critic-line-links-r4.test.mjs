// @ts-nocheck
/**
 * The line link critic, round 4, 22.12.2026 (head af3a554e1, not the author): what a draft's lines bill after a save, now
 * that TILL never guesses. Every probe asserts the RIGHT result; a finding was marked `todo`. Synthetic data only.
 * Repaired since: finding 1 is refused (S1c asserted a move told twice), a lowered order quantity is told as `order_reduced`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, hoursDraft, key, orderDraft } from './critic-line-links-support.mjs';

const codes = (r) => (r.warnings ?? []).map((x) => x.code);
const L = (q, unitPriceMinor, description) => ({ quantityMilli: q * 1000, unitPriceMinor, ...(description ? { description } : {}) });
const call = (b, verb, input) => (b.w.run ?? b.w.call)(verb, input);
const save = (b, lines, idempotencyKey = key('u')) => call(b, 'update_document', { documentId: b.invoiceId, patch: { lines }, idempotencyKey });
const certain = (b) => call(b, 'billing_link_check', {}).findings.filter((f) => f.certainty === 'certain').map((f) => f.kind);
/** Every table of the book, audit rows and idempotency rows included. */
const dump = (b) => {
  const { db } = b.w.store;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
};
const rng = (seed) => {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
};
const pick = (r, list) => list[Math.floor(r() * list.length)];
const mix = (r, list) => list.map((x) => [r(), x]).sort((a, c) => a[0] - c[0]).map((x) => x[1]);
const EDITS = [{ quantityMilli: 1000 }, { quantityMilli: 2000 }, { quantityMilli: 3000 }, { unitPriceMinor: 9000 }, { unitPriceMinor: 16000 }, { description: 'Montage' }];
const spot = (b) => b.placed().map((p) => (Array.isArray(p) ? (p[0]?.[0] ?? null) : p));

// ------------------------------------------------------------------ findings


for (const [what, lines] of [
  ['the stored line by id with 6, a line with 4 that names the order line', (x, so) => [{ ...full(x), quantityMilli: 6000 }, { ...bare(x), quantityMilli: 4000, soLineId: so }]],
  ['the same, the new line with id null', (x, so) => [{ ...full(x), quantityMilli: 6000 }, { ...bare(x), id: null, quantityMilli: 4000, soLineId: so }]],
  ['no ids, the stored line unchanged', (x, so) => [bare(x), { ...bare(x), quantityMilli: 4000, soLineId: so }]],
]) {
  test(`S1 an order line of 10 split over two invoice lines, ${what}: billed once, or the caller is told`, () => {
    const b = orderDraft([L(10, 10000)]);
    const r = save(b, lines(b.read()[0], b.so[0]));
    if (r.ok === false || codes(r).includes('order_released')) return;
    const second = b.invoice();
    assert.equal(second.error, 'nothing_to_invoice', `ordered 10; ${JSON.stringify(b.read().map((l) => l.quantityMilli))} on the draft and ${typeof second === 'string' ? JSON.stringify(b.read(second).map((l) => l.quantityMilli)) : ''} on a second one`);
  });
}

test('S1b both invoices of finding 1 are issued without a reason asked: 16 billed for 10 ordered', () => {
  const b = orderDraft([L(10, 10000)]);
  const [x] = b.read();
  save(b, [{ ...full(x), quantityMilli: 6000 }, { ...bare(x), id: null, quantityMilli: 4000, soLineId: b.so[0] }]);
  const issued = [b.invoiceId, b.invoice()].map((id) => typeof id === 'string' && call(b, 'issue_invoice', { invoiceId: id, idempotencyKey: key('i') }).ok);
  assert.notDeepEqual(issued, [true, true]);
});

test('S1c a line of 1 names the order line of a line of 5 that stays by its id: refused, both links as they were', () => {
  const b = orderDraft([L(1, 10000), L(5, 7000, 'Erde')]);
  const [x, y] = b.read();
  const r = save(b, [{ ...full(x), soLineId: b.so[1] }, full(y)]);
  assert.deepEqual([r.error, r.billedOn], ['invalid_input', { lineId: y.id, position: 2 }]);
  assert.deepEqual(b.placed(), [[[1, 1000]], [[2, 5000]]]);
});

test('S2 one line per entry, one hour taken out, the day of the other corrected to the same day, by id: nothing is certain', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60]]);
  assert.deepEqual(codes(save(b, [{ ...full(b.read()[1]), supplyDate: '2026-06-10' }])), ['time_released']);
  assert.deepEqual(b.placed(), [null, 1], 'the save itself is right');
  assert.deepEqual(certain(b), []);
});

// ------------------------------------------------------------------ what held

test('T1 a refusal writes nothing at all; the same key then works with only the named lines given their ids, and replays', () => {
  const b = orderDraft([L(10, 10000), L(5, 7000, 'Erde'), L(5, 7000, 'Erde')], [L(1, 500, 'Hand')]);
  const l = b.read();
  const k = key('same');
  const sent = [{ ...bare(l[0]), quantityMilli: 9000 }, bare(l[1]), bare(l[3])];
  const before = dump(b);
  const no = save(b, sent, k);
  assert.deepEqual([no.error, no.positions, no.stored.map((x) => x.position)], ['line_ids_needed', [1, 2], [1, 2, 3]]);
  assert.equal(dump(b), before);
  sent[0].id = no.stored[0].id;
  sent[1].id = no.stored[1].id;
  const yes = save(b, sent, k);
  assert.deepEqual([yes.ok, codes(yes), b.placed()], [true, ['order_released', 'order_reduced'], [[[1, 9000]], [[2, 5000]], []]]);
  const after = dump(b);
  assert.deepEqual(save(b, sent, k), yes);
  assert.equal(dump(b), after);
});

test('T2 as the Studio saves (every line with its id or null), edited, removed, added, moved, twins, units on and off: never refused, all right, told', () => {
  for (const kind of ['order', 'units', 'hours']) {
    const r = rng(kind.length * 31);
    for (let round = 0; round < 8; round += 1) {
      const b =
        kind === 'hours'
          ? hoursDraft([['2026-06-10', 60], ['2026-06-10', 60], ['2026-06-11', 60], ['2026-06-12', 180]], [L(1, 16000, 'Montage')])
          : orderDraft([L(2, 9000), L(1, 9000), L(1, 9000), L(1, 16000, 'Montage')], [L(1, 9000)]);
      if (kind === 'units') b.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: key('s') });
      let owner = spot(b);
      for (let s = 0; s < 5; s += 1) {
        const lines = b.read();
        const plan = lines.filter(() => r() < 0.85).map((l) => ({ from: l.position, sent: { ...full(l), ...(r() < 0.4 ? pick(r, EDITS) : {}) } }));
        if (plan.length === 0) break;
        if (r() < 0.6) plan.push({ from: 0, sent: { ...bare(pick(r, lines)), id: null } });
        const sent = mix(r, plan);
        const u = save(b, sent.map((x) => x.sent));
        assert.equal(u.ok, true, JSON.stringify(u));
        const want = owner.map((p) => (p === null ? null : sent.findIndex((x) => x.from === p) + 1 || null));
        assert.deepEqual(spot(b), want, `${kind}, round ${round}, save ${s}`);
        assert.equal(codes(u).some((c) => c.endsWith('_released')), owner.some((p, i) => p !== null && want[i] === null));
        assert.deepEqual(certain(b), []);
        owner = want;
      }
    }
  }
});

test('T3 orders with twins: ids, none, null, unknown and repeated ids, edits: a link stays on its line or one that reads the same, or it is told', () => {
  let accepted = 0;
  for (const seed of [97, 194, 291]) {
    const r = rng(seed);
    for (let round = 0; round < 10; round += 1) {
      const b = orderDraft([L(2, 9000), L(1, 9000), L(1, 10000, 'Montage'), L(1, 9000)], [L(1, 10000, 'Montage'), L(1, 9000), L(3, 9000)]);
      for (let s = 0; s < 5; s += 1) {
        const lines = b.read();
        const plan = lines
          .filter(() => r() < 0.85)
          .map((l) => {
            const m = r();
            return { ...bare(l), ...(m < 0.35 ? { id: l.id } : m < 0.85 ? {} : { id: m < 0.92 ? null : 'docline_unbekannt' }), ...(r() < 0.35 ? pick(r, EDITS) : {}) };
          });
        if (r() < 0.3) plan.push({ ...bare(pick(r, lines)), ...(r() < 0.5 ? { id: null } : {}) });
        if (r() < 0.15) plan.push(full(pick(r, lines)));
        if (plan.length === 0) break;
        const sent = mix(r, plan);
        const was = b.placed();
        const before = dump(b);
        const u = save(b, sent);
        if (!u.ok) {
          // A10 US-A10.31: an unknown id and one used twice are refused by name; everything else is asked for.
          const ids = sent.map((x) => x.id).filter((id) => typeof id === 'string');
          const wrong = ids.some((id) => !lines.some((l) => l.id === id)) ? ['line_id_unknown', 'invalid_input'] : new Set(ids).size < ids.length ? ['invalid_input'] : ['line_ids_needed'];
          assert.ok(wrong.includes(u.error), JSON.stringify(u));
          assert.equal(dump(b), before);
          continue;
        }
        accepted += 1;
        const told = new Set((u.warnings ?? []).flatMap((x) => x.soLineIds ?? []));
        b.placed().forEach((p, i) => {
          if (was[i].length === 0) return;
          assert.equal(p.length === 0, told.has(b.so[i]), `round ${round}, save ${s}`);
          if (p.length === 0) return;
          const old = lines.find((l) => l.position === was[i][0][0]);
          const now = sent[p[0][0] - 1];
          assert.equal(p[0][1], now.quantityMilli);
          assert.ok(now.id === old.id || ['description', 'quantityMilli', 'unitPriceMinor'].every((f) => now[f] === old[f]));
        });
      }
    }
  }
  assert.ok(accepted >= 30, `${accepted} saves went through`);
});

test('T4 fields left out: a fill that says the same keeps the line; a day or a VAT code left out is asked for', () => {
  const b = orderDraft([L(1, 10000), L(2, 9000)]);
  const [x, y] = b.read();
  assert.deepEqual(codes(save(b, [{ itemId: b.itemId, quantityMilli: 1000, fillFromItem: true }, full(y)])), []);
  assert.deepEqual(b.placed(), [[[1, 1000]], [[2, 2000]]]);
  assert.equal(save(b, [{ ...bare(x), taxCode: undefined }, bare(y)]).error, 'line_ids_needed');
  const h = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60]]);
  assert.deepEqual(save(h, h.read().map((l) => ({ ...bare(l), supplyDate: undefined }))).positions, [1, 2]);
});

test('T5 the stated limit: told when something leaves; silent, and nothing more on offer, when two lines trade their figures', () => {
  const a = orderDraft([L(5, 9000)], [L(2, 9000)]);
  assert.deepEqual(codes(save(a, [{ ...bare(a.read()[0]), quantityMilli: 2000 }])), ['order_released']);
  const b = orderDraft([L(5, 9000)], [L(2, 9000)]);
  const [x, hand] = b.read();
  assert.deepEqual(codes(save(b, [{ ...bare(x), quantityMilli: 7000 }, { ...bare(hand), quantityMilli: 5000 }])), []);
  assert.deepEqual([b.placed(), b.invoice().error], [[[[2, 5000]]], 'nothing_to_invoice']);
});
