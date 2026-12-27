// @ts-nocheck
/**
 * What a draft line bills, under random saves (22.12.2026, after three critic rounds found single cases of one class). Every
 * save mixes lines with their id, without one and said to be new, edited words, quantities, prices, days, codes and articles,
 * removed, reordered and new lines, and is judged against what the caller MEANT. There is no third way:
 *  - the save goes through and every hour and order quantity sits exactly where it was meant, or is open again and told; or
 *  - it is refused `line_ids_needed` and no row changed. A save whose every line has an id or `id: null` is never refused.
 * The one thing no program can see: a line edited until it reads exactly like another stored line IS that other line.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, hoursDraft, orderDraft } from './critic-line-links-support.mjs';

const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const seedOf = (own) => Number(process.env.TILL_TEST_SEED ?? own);
const pick = (r, list) => list[Math.floor(r() * list.length)];
const reads = (l) => JSON.stringify([l.itemId ?? null, l.description ?? '', l.quantityMilli, l.unitPriceMinor, l.taxCode ?? null, l.supplyDate ?? null, l.supplyPeriodEnd ?? null]);

function randomSave(lines, r, { items, days }) {
  const edit = (l) => ({
    ...l,
    ...(r() < 0.25 ? { quantityMilli: pick(r, [1000, 1500, 2000]) } : {}),
    ...(r() < 0.25 ? { unitPriceMinor: pick(r, [9000, 10000, 16000]) } : {}),
    ...(r() < 0.2 ? { description: pick(r, ['Arbeit', 'Montage', 'Planung']) } : {}),
    ...(r() < 0.1 && days.length > 0 ? { supplyDate: pick(r, days) } : {}),
    ...(r() < 0.1 ? { taxCode: pick(r, ['UST81', 'UST26']) } : {}),
    ...(r() < 0.08 && items.length > 0 ? { itemId: pick(r, items) } : {}),
  });
  const mode = pick(r, ['ids', 'none', 'mixed']);
  let plan = lines.filter(() => r() > 0.2).map((l) => {
    const id = mode === 'ids' || (mode === 'mixed' && r() < 0.6);
    return { from: l, id, sent: r() < 0.6 ? (id ? full(l) : bare(l)) : edit(id ? full(l) : bare(l)) };
  });
  for (let i = 0; i < 2; i += 1) {
    if (r() > 0.35) continue;
    const said = mode === 'ids' || r() < 0.5;
    plan.push({ from: null, id: said, sent: { ...(said ? { id: null } : {}), description: pick(r, ['Arbeit', 'Montage', 'Anfahrt']), quantityMilli: 1000, unitPriceMinor: pick(r, [10000, 16000]), taxCode: 'UST81', ...(days.length > 0 && r() < 0.5 ? { supplyDate: pick(r, days) } : {}) } });
  }
  if (plan.length === 0) plan = [{ from: lines[0], id: true, sent: full(lines[0]) }];
  return plan.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}

/** `before`, `after`: per thing billed the position of its line, or null. `told(thing)`: did the answer say it is open again? */
function judge(where, saved, lines, plan, before, after, now, told, count) {
  const story = `${where}\nstored ${JSON.stringify(lines.map(full))}\nsent ${JSON.stringify(plan.map((x) => x.sent))}\nbefore ${JSON.stringify(before)} after ${JSON.stringify(after)}`;
  if (saved.ok === false) {
    count.refused += 1;
    assert.ok(!plan.every((x) => x.id), `refused although every line said what it is: ${story}`);
    assert.deepEqual(after, before, story);
    return;
  }
  count.saved += 1;
  before.forEach((was, thing) => {
    const old = was === null ? undefined : lines.find((l) => l.position === was);
    const meant = old === undefined ? 0 : plan.findIndex((x) => x.from === old) + 1;
    const is = after[thing];
    if (was !== null && is === null) assert.ok(told(thing), `open again without a word: ${story}`);
    if (is === (meant || null)) return;
    // The line that took it, or the meant line, reads exactly like another stored line: it is that one.
    const exact = (position, line) => !plan[position - 1].id && reads(plan[position - 1].sent) === reads(line);
    const other = meant > 0 ? lines.find((l) => l.id === now[meant - 1].id) : undefined;
    assert.ok((is !== null && exact(is, old)) || (is === null && other !== undefined && other !== old && exact(meant, other)), `not where it was meant: ${story}`);
    count.twins += 1;
  });
}

test('billed hours under 400 random saves: exactly as meant, or refused with nothing moved', () => {
  const r = rng(seedOf(22122026));
  const days = ['2026-06-10', '2026-06-11', '2026-06-12'];
  const count = { saved: 0, refused: 0, twins: 0 };
  for (let round = 0; round < 80; round += 1) {
    const b = hoursDraft([[days[0], 60], [days[1], 60], [pick(r, days), 90]], [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 16000 }, { description: 'Montage', quantityMilli: 1500, unitPriceMinor: 16000, supplyDate: days[1] }]);
    for (let s = 0; s < 5; s += 1) {
      const lines = b.read();
      const before = b.placed();
      const plan = randomSave(lines, r, { items: [], days });
      const saved = b.save(plan.map((x) => x.sent));
      const after = b.placed();
      judge(`round ${round}, save ${s}`, saved, lines, plan, before, after, b.read(), () => (saved.warnings ?? []).some((w) => w.code === 'time_released'), count);
      assert.ok(!after.includes('gone'));
    }
  }
  assert.ok(count.saved > 150 && count.refused > 50 && count.twins < 20, JSON.stringify(count));
});

test('order quantities under 400 random saves: exactly as meant and the link bills what the line says, or refused with nothing moved', () => {
  const r = rng(seedOf(2212));
  const count = { saved: 0, refused: 0, twins: 0 };
  const named = { own: 0, moved: 0 };
  for (let round = 0; round < 80; round += 1) {
    const text = (description) => ({ itemId: undefined, description, quantityMilli: 1000, unitPriceMinor: 10000 });
    const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 10000 }, text('Montage'), text('Planung')], [{ quantityMilli: 1000, unitPriceMinor: 9000 }, { itemId: undefined, description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000 }]);
    if (round % 4 === 3) b.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: b.w.key('set') });
    const other = b.w.must('create_item', { kind: 'service', name: 'Zubehör', defaultUnitPriceMinor: 10000, idempotencyKey: b.w.key('it') });
    const where = () => b.placed().map((links) => (assert.ok(links.length <= 1), links[0]?.[0] ?? null));
    for (let s = 0; s < 5; s += 1) {
      const lines = b.read();
      const before = where();
      const plan = randomSave(lines, r, { items: [b.itemId, other.item?.id ?? other.itemId], days: [] });
      // Now and then a line names an order line this draft bills: its own, or another one's.
      const billed = b.so.filter((_so, i) => before[i] !== null);
      const naming = billed.length > 0 && r() < 0.3 ? pick(r, plan) : undefined;
      if (naming !== undefined) {
        naming.sent = { ...naming.sent, soLineId: pick(r, billed) };
        const thing = b.so.indexOf(naming.sent.soLineId);
        const moves = naming.from?.position !== before[thing];
        const answer = b.w.run('update_document', { documentId: b.invoiceId, patch: { lines: plan.map((x) => x.sent) }, idempotencyKey: b.w.key('n') });
        const open = new Set((answer.warnings ?? []).filter((w) => w.code === 'order_released').flatMap((w) => w.soLineIds));
        const at = where();
        if (answer.ok === false) {
          assert.ok(['line_ids_needed', 'invalid_input'].includes(answer.error), JSON.stringify(answer));
          assert.deepEqual(at, before);
        } else {
          named[moves ? 'moved' : 'own'] += 1;
          const now = b.read();
          assert.equal(at[thing], plan.indexOf(naming) + 1, 'the line that names it bills it');
          b.so.forEach((so, i) => {
            if (before[i] === null) return assert.equal(at[i], null);
            if (at[i] === null) return assert.ok(open.has(so), 'open again without a word');
            // A stored line that stays under its id never bills less than an unlinked rest: it kept its link, unless it named another.
            const old = lines.find((l) => l.position === before[i]);
            const kept = now.find((l) => l.id === old.id);
            if (kept !== undefined && plan[kept.position - 1] !== naming) assert.equal(at[i], kept.position, 'a line that stays keeps its link');
          });
        }
        continue;
      }
      const saved = b.save(plan.map((x) => x.sent));
      const after = where();
      const now = b.read();
      const open = new Set((saved.warnings ?? []).filter((w) => w.code === 'order_released').flatMap((w) => w.soLineIds));
      judge(`round ${round}, save ${s}`, saved, lines, plan, before, after, now, (thing) => open.has(b.so[thing]), count);
      if (saved.ok !== false) assert.deepEqual([...open].sort(), b.so.filter((_so, i) => before[i] !== null && after[i] === null).sort(), 'told exactly what came free');
      for (const [at, qty] of b.placed().flat()) assert.equal(qty, now[at - 1].quantityMilli, 'the link bills what the line says');
    }
  }
  assert.ok(count.saved > 100 && count.refused > 30 && count.twins < 20 && named.own > 3 && named.moved > 3, JSON.stringify({ count, named }));
});
