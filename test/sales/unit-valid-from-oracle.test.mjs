// @ts-nocheck
/**
 * D00 US-D00.37 «gilt ab», the oracle: on any day, a book whose units changed on days answers exactly what a book answers
 * where somebody overwrites the factor by hand that morning. Two books are built alike; one gets random histories, in the
 * other the factor is corrected before every question. Prices, refusals, the way a price is made, and written lines are
 * compared whole. `TILL_ORACLE_DIST` builds the second book on another build (develop's, whose factor has no day).
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const OWN = new URL('../../dist/', import.meta.url).href;
const HAND = process.env.TILL_ORACLE_DIST ? `${pathToFileURL(resolve(process.env.TILL_ORACLE_DIST)).href}/` : OWN;

/** A small generator, so a failure names its seed. */
function rng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a, b) => a + Math.floor(next() * (b - a + 1));
  return { int, pick: (list) => list[int(0, list.length - 1)], chance: (p) => next() < p };
}
const DAY0 = Date.UTC(2027, 0, 1);
const day = (n) => new Date(DAY0 + n * 86400000).toISOString().slice(0, 10);

/** What both books are built from: decided once per seed. */
function planOf(seed) {
  const r = rng(seed);
  const factor = () => r.pick([[2, 1], [5, 1], [6, 1], [8, 1], [10, 1], [12, 1], [20, 1], [24, 1], [1, 2], [5, 2]]);
  const items = ['A', 'B'].map((sku) => ({
    sku,
    price: r.pick([100, 120, 1200, 2400, 6000]),
    per: r.pick([null, 'box', 'pack']),
    units: ['box', 'pack'].map((unit) => ({ unit, first: factor(), changes: [...new Set(Array.from({ length: r.int(0, 4) }, () => r.int(1, 60)))].map((n) => ({ from: day(n), to: factor() })) })),
  }));
  const rows = Array.from({ length: r.int(1, 5) }, () => ({ item: r.int(0, 1), unit: r.pick([null, 'box', 'pack']), price: r.pick([90, 1000, 1200, 5000]), min: r.pick([null, null, 1000, 5000, 12000, 24000]), from: day(r.int(0, 30)) }));
  const group = { unit: r.pick([null, 'box', 'pack']), bp: r.pick([-500, -1000, 700]) };
  return { r, items, rows, group, kit: r.pick(['own', 'sum', 'sum_discounted']), parts: [r.int(1, 3) * 1000, r.int(1, 3) * 1000], days: Array.from({ length: 4 }, () => r.int(0, 65)) };
}

async function engine(dist) {
  const at = (path) => import(new URL(path, dist).href);
  const [{ SqliteStore }, { makeContext }, { fixedClock }, { sequenceIdGen }, { createWorkspace }, { seedTaxCodes }, { getAction }] = await Promise.all(
    ['core/store/sqlite-store.js', 'core/context.js', 'core/clock.js', 'core/ids.js', 'core/setup/index.js', 'core/vat/index.js', 'api/registry.js'].map(at),
  );
  return (plan, dated) => {
    const ids = sequenceIdGen();
    const clock = fixedClock('2027-01-01T08:00:00.000Z');
    const store = new SqliteStore({ clock });
    const { workspaceId } = createWorkspace({ store, clock, ids }, { name: 'Orakel Getränke GmbH' });
    seedTaxCodes(makeContext(store, { workspaceId, actor: 'user_1', clock, ids }));
    store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
    let n = 0;
    const runOn = (iso) => {
      const ctx = { ...makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(iso === undefined ? '2027-01-01T08:00:00.000Z' : `${iso}T08:00:00.000Z`), ids }), origin: undefined };
      return (verb, input = {}) => getAction(verb).run(ctx, { workspaceId, ...(getAction(verb).inputSchema.required?.includes('idempotencyKey') ? { idempotencyKey: `k${(n += 1)}` } : {}), ...input });
    };
    const must = (verb, input) => {
      const out = runOn()(verb, input);
      assert.ok(out.ok, `${verb}: ${JSON.stringify(out).slice(0, 300)}`);
      return out;
    };
    const set = (key, value) => must('settings_set', { key, value });
    set('items.units', 'on');
    set('items.price.kit_mode', plan.kit);
    set('items.price.credit', 'own');
    const contact = must('create_contact', { name: 'Kundin Wiesental AG', partyRole: 'customer' }).contact.id;
    must('contacts_tag', { contactId: contact, segments: ['Gastro'] });
    const items = plan.items.map((i) => {
      const id = must('create_item', { name: `Ding ${i.sku}`, unit: 'piece', defaultUnitPriceMinor: i.price, defaultTaxCode: 'UST81' }).item.id;
      for (const u of i.units) must('item_unit_set', { itemId: id, unit: u.unit, num: u.first[0], den: u.first[1] });
      must('update_item', { itemId: id, patch: { priceGroup: 'G', creditPriceMinor: 700, ...(i.per !== null ? { unitPrice: i.per } : {}) } });
      return id;
    });
    const kit = must('create_item', { name: 'Set', unit: 'piece', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81' }).item.id;
    must('item_unit_set', { itemId: kit, unit: 'box', num: 4 });
    must('item_components_set', { itemId: kit, components: items.map((itemId, i) => ({ itemId, quantityMilli: plan.parts[i] })) });
    must('update_item', { itemId: kit, patch: { kitDiscountBp: 500 } });
    const list = must('price_lists_upsert', { name: 'Kundin', contactId: contact }).priceList.id;
    for (const row of plan.rows) runOn()('price_lists_set_price', { priceListId: list, itemId: items[row.item], priceMinor: row.price, validFrom: row.from, ...(row.unit !== null ? { unit: row.unit } : {}), ...(row.min !== null ? { minQtyMilli: row.min } : {}) });
    const all = must('price_lists_upsert', { name: 'Alle', segment: 'Gastro' }).priceList.id;
    must('price_lists_set_group_price', { priceListId: all, priceGroup: 'G', adjustBp: plan.group.bp, validFrom: '2027-01-01', ...(plan.group.unit !== null ? { unit: plan.group.unit } : {}) });
    const reason = 'neu gepackt';
    if (dated) plan.items.forEach((i, k) => i.units.forEach((u) => u.changes.forEach((c) => must('item_unit_set', { itemId: items[k], unit: u.unit, num: c.to[0], den: c.to[1], validFrom: c.from, reason }))));
    /** By hand, that morning: the latest change up to the day, written over the factor. */
    const byHand = (iso) =>
      plan.items.forEach((i, k) =>
        i.units.forEach((u) => {
          const [num, den] = [...u.changes].sort((a, b) => (a.from < b.from ? -1 : 1)).filter((c) => c.from <= iso).at(-1)?.to ?? u.first;
          must('item_unit_set', { itemId: items[k], unit: u.unit, num, den, reason });
        }),
      );
    const lineOf = (documentId) => {
      const l = store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor, line_total_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(workspaceId, documentId);
      return { ...l };
    };
    return { close: () => store.db.close(), runOn, byHand, contact, items: [...items, kit], lineOf };
  };
}

/** An answer without what the second book numbers differently: its ids and its written days. */
const plain = (r) => JSON.parse(JSON.stringify(r, (k, v) => (['priceTraceId', 'traceId', 'createdAt', 'updatedAt'].includes(k) ? undefined : v)));

test('on every day a dated factor answers what a factor changed by hand that morning answers', async () => {
  const [mine, theirs] = await Promise.all([engine(OWN), engine(HAND)]);
  let cells = 0;
  let moved = 0;
  let refused = 0;
  for (let seed = 1; seed <= Number(process.env.TILL_ORACLE_SEEDS ?? 12); seed += 1) {
    const plan = planOf(seed);
    const a = mine(plan, true);
    const b = theirs(plan, false);
    assert.deepEqual(a.items, b.items);
    for (const n of plan.days) {
      const at = day(n);
      b.byHand(at);
      const [x, y] = [a.runOn('2027-01-05'), b.runOn('2027-01-05')];
      if (plan.items.some((i) => i.units.some((u) => u.changes.some((c) => c.from <= at)))) moved += 1;
      for (const itemId of a.items) {
        for (const unit of [undefined, 'box', 'pack']) {
          for (const quantityMilli of [1000, 5000, 12000]) {
            for (const more of [{}, { contactId: a.contact }, { forCredit: true }]) {
              const ask = { itemId, at, quantityMilli, ...(unit !== undefined ? { unit } : {}), ...more };
              for (const verb of ['price_resolve', 'price_explain']) {
                const [p, q] = [x(verb, ask), y(verb, ask)];
                assert.deepEqual(plain(p), plain(q), `seed ${seed} ${verb} ${JSON.stringify(ask)}`);
                cells += 1;
                if (!p.ok) refused += 1;
              }
            }
          }
          // A line, written today for that day: the decider and the filler read the same one.
          const line = { itemId, quantityMilli: 2000, fillFromItem: true, supplyDate: at, ...(unit !== undefined ? { unit } : {}) };
          const [p, q] = [x, y].map((run, i) => run('create_document', { type: 'invoice', contactId: a.contact, lines: [line], idempotencyKey: `l${seed}-${n}-${itemId}-${unit}-${i}-${cells}` }));
          assert.equal(p.ok, q.ok, `seed ${seed} line ${at} ${unit}: ${JSON.stringify(p).slice(0, 300)}`);
          if (p.ok) assert.deepEqual(a.lineOf(p.document.id), b.lineOf(q.document.id), `seed ${seed} line ${at} ${unit}`);
          else assert.equal(p.error, q.error);
        }
      }
    }
    a.close();
    b.close();
  }
  assert.ok(moved > 20 && refused > 50 && refused < cells / 2, `the books are worth asking: ${JSON.stringify({ cells, moved, refused })}`);
  if (process.env.TILL_ORACLE_SAY) console.log(JSON.stringify({ cells, moved, refused }));
});
