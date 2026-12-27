// @ts-nocheck
/**
 * D00 US-D00.37 «gilt ab», the two guards beside the factor (paper `unit-valid-from.md` section 5) and the readers that
 * are no document line: an agent's draft, the second person, the backup, the till, the promise, the Serie, the steps of a
 * price, a set. The books stand on 16.07.2026 and a box changes on 1 August. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { world as priced } from './item-price-oracle.mjs';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { posWorld } from '../cash/pos-support.mjs';
import { call, world as serieWorld, on as serieOn, setSetting, serie, tick, settled } from '../recurring/w2-support.mjs';

const AUG = '2026-08-01';

/** The priced book of the pins with one item in boxes of 12, and a way to act on another day. */
function drafts() {
  const w = priced();
  const id = w.must('create_item', { name: 'Mineral', sku: 'M', unit: 'piece', defaultUnitPriceMinor: 1200 }).item.id;
  w.must('item_unit_set', { itemId: id, unit: 'carton', num: 12 });
  w.must('update_item', { itemId: id, patch: { unitPrice: 'carton' } });
  let n = 0;
  const as = (day) => (verb, input) => getAction(verb).run({ ...w.deps, actor: 'studio', clock: fixedClock(`${day}T09:00:00.000Z`) }, { workspaceId: w.workspaceId, idempotencyKey: `d${(n += 1)}`, ...input });
  const plan = (over) => w.must('item_unit_set', { itemId: id, unit: 'carton', reason: 'neu gepackt', ...over });
  const card = (verb, input) => {
    const r = w.draft(verb, input);
    assert.equal(r.drafted, true, JSON.stringify(r).slice(0, 300));
    return (day = '2026-07-16') => as(day)('approve_drafted_action', { actionId: r.actionId });
  };
  const factors = () => [w.db.prepare("SELECT num FROM item_unit WHERE item_id = ? AND unit = 'carton'").get(id).num, ...w.db.prepare('SELECT valid_from, num FROM item_unit_change WHERE item_id = ? ORDER BY valid_from').all(id).map((c) => `${c.valid_from} ${c.num}`)];
  return { ...w, id, plan, card, factors };
}
const unitCall = (w, over) => ['item_unit_set', { itemId: w.id, unit: 'carton', reason: 'neu gepackt', ...over }];

test('a price drafted for a box of 12 asks again when a change is planned, moved, taken away, or its day has come', () => {
  const change = { itemId: null, patch: { defaultUnitPriceMinor: 2400 } };
  const moves = {
    'planned': [null, (w) => w.plan({ num: 10, validFrom: AUG })],
    'corrected': [{ num: 10, validFrom: AUG }, (w) => w.plan({ num: 8, validFrom: AUG })],
    'removed': [{ num: 10, validFrom: AUG }, (w) => w.plan({ remove: true, validFrom: AUG })],
    'the day has come': [{ num: 10, validFrom: AUG }, () => undefined, '2026-08-02'],
  };
  for (const [why, [before, move, day]] of Object.entries(moves)) {
    for (const verb of ['update_item', 'items_upsert']) {
      const w = drafts();
      if (before !== null) w.plan(before);
      const go = w.card(verb, verb === 'update_item' ? { ...change, itemId: w.id } : { items: [{ sku: 'M', defaultUnitPriceMinor: 2400 }] });
      move(w);
      assert.equal(go(day).error, 'vorschlag_stale', `${verb}, ${why}`);
      assert.equal(w.row(w.id).default_unit_price_minor, 1200);
    }
  }
});

test('and it does not ask again when nothing about its unit moved: a day passes, another item, another unit, a change of the past', () => {
  const quiet = {
    'a day passes': [() => undefined, '2026-07-30'],
    'another item is planned': [(w) => w.must('item_unit_set', { itemId: w.items.PACK, unit: 'pack', num: 7, validFrom: AUG, reason: 'neu' })],
    'a unit without a price is planned': [(w) => w.must('item_unit_set', { itemId: w.id, unit: 'tray', num: 6 }) && w.must('item_unit_set', { itemId: w.id, unit: 'tray', num: 4, validFrom: AUG })],
    'only the GTIN moves': [(w) => w.plan({ num: 12, gtin: '7610000000017' })],
  };
  for (const [why, [move, day]] of Object.entries(quiet)) {
    const w = drafts();
    w.plan({ num: 10, validFrom: AUG });
    const go = w.card('update_item', { itemId: w.id, patch: { defaultUnitPriceMinor: 2400 } });
    move(w);
    const r = go(day);
    assert.equal(r.ok, true, `${why}: ${JSON.stringify(r).slice(0, 300)}`);
  }
});

test('a drafted factor never overwrites one a person set in between, and holds the day it was drafted for', () => {
  const calls = { 'without a day': { num: 14 }, 'correct': { num: 14, correct: true }, 'with a day': { num: 14, validFrom: '2026-09-01' }, 'removal': { remove: true, validFrom: AUG } };
  for (const [why, over] of Object.entries(calls)) {
    const w = drafts();
    if (over.remove || over.correct) w.plan({ num: 10, validFrom: AUG });
    const go = w.card(...unitCall(w, over));
    const at = over.remove || over.correct ? { num: 20, validFrom: AUG } : { num: 20 };
    w.plan(at);
    const before = w.factors();
    assert.equal(go().error, 'vorschlag_stale', why);
    assert.deepEqual(w.factors(), before, `${why}: nothing written`);
  }
  // The day of a planned change comes: «correct» would now hit the other factor, a call with its own day would not.
  const correct = drafts();
  correct.plan({ num: 10, validFrom: AUG });
  assert.equal(correct.card(...unitCall(correct, { num: 14, correct: true }))('2026-08-02').error, 'vorschlag_stale');
  const own = drafts();
  own.plan({ num: 10, validFrom: AUG });
  const r = own.card(...unitCall(own, { num: 14, validFrom: '2026-09-01' }))('2026-08-02');
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.deepEqual(own.factors(), [12, `${AUG} 10`, '2026-09-01 14']);
  // The setting decides a call without a day, so a draft of one hangs on it; one that names its day does not.
  const plain = drafts();
  const [open, dated] = [plain.card(...unitCall(plain, { num: 14 })), plain.card('item_unit_set', { itemId: plain.items.PACK, unit: 'pack', num: 9, validFrom: AUG, reason: 'neu' })];
  plain.set('items.unit_change_from', 'today');
  assert.equal(open().error, 'vorschlag_stale');
  assert.equal(dated().ok, true);
  // A second approval of the same card writes no second row.
  const twice = drafts();
  const go = twice.card(...unitCall(twice, { num: 14, validFrom: AUG }));
  assert.equal(go().ok, true);
  go();
  assert.deepEqual(twice.factors(), [12, `${AUG} 14`]);
});

test('a second person: every way to move a factor of any day is refused and writes nothing; a new unit and a GTIN pass', () => {
  const w = drafts();
  w.plan({ num: 10, validFrom: AUG });
  const setId = w.must('create_item', { name: 'Korb', unit: 'piece', defaultUnitPriceMinor: 100 }).item.id;
  w.set('items.price.kit_mode', 'sum');
  w.set('items.price.approval', 'by_other');
  const before = w.factors();
  for (const over of [{ num: 9, validFrom: AUG }, { num: 9, validFrom: '2030-01-01' }, { num: 9, validFrom: '2020-01-01' }, { num: 9, correct: true }, { remove: true, validFrom: AUG }]) {
    const r = w.run(...unitCall(w, over));
    assert.equal(r.error, 'price_change_needs_approval', JSON.stringify(over));
    assert.deepEqual(w.factors(), before);
  }
  assert.equal(w.run('item_unit_set', { itemId: w.id, unit: 'tray', num: 6 }).ok, true, 'a new unit moves no price');
  assert.equal(w.run(...unitCall(w, { num: 12, gtin: '7610000000017' })).ok, true);
  // The set costs its parts' sum: a part whose box changes later moves the set only from that day on.
  const same = w.must('create_item', { name: 'Glas', unit: 'piece', defaultUnitPriceMinor: 100 }).item.id;
  const comp = (itemId, quantityMilli = 1000) => ({ itemId, quantityMilli });
  w.set('items.price.approval', 'off');
  w.must('item_components_set', { itemId: setId, components: [comp(same)] });
  w.set('items.price.approval', 'by_other');
  // Today 1 Mineral costs 1200 / 12 = 100 too, from 1 August 120.
  assert.equal(w.run('item_components_set', { itemId: setId, components: [comp(w.id)] }).error, 'price_change_needs_approval', 'the day the new part changes is asked too');
});

test('a backup and its restore keep every change with its unit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-day-'));
  try {
    const w = drafts();
    w.plan({ num: 10, validFrom: AUG });
    const deps = { store: w.deps.store, clock: w.deps.clock, ids: w.deps.ids, actor: 'studio', backupDir: join(dir, 'b') };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.equal(backup.ok, true, JSON.stringify(backup));
    const restored = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    const itemId = w.db.prepare("SELECT id FROM item WHERE workspace_id = ? AND item_sku = 'M'").get(restored.workspaceId).id;
    assert.notEqual(itemId, w.id);
    const there = getAction('item_unit_list').run({ ...w.deps, actor: 'studio' }, { workspaceId: restored.workspaceId, itemId, at: AUG });
    assert.deepEqual(there.units, [{ unit: 'carton', num: 10, den: 1, gtin: null, version: getAction('item_unit_list').run(w.deps, { workspaceId: w.workspaceId, itemId: w.id }).units[0].version, validFrom: AUG, first: { num: 12, den: 1 }, changes: [{ validFrom: AUG, num: 10, den: 1, reason: 'neu gepackt' }] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the till, the promise and the price steps read the day they are asked for', () => {
  const t = posWorld('Kiosk am Bach GmbH');
  const c = (verb, input) => {
    const r = t.c(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  t.set('items.units', 'on');
  const itemId = c('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  c('item_unit_set', { itemId, unit: 'carton', num: 12, idempotencyKey: 'u' });
  c('update_item', { itemId, patch: { unitPrice: 'carton' } });
  // The change is in force since the first of the month: a piece costs 12000 / 10, no longer / 12.
  c('item_unit_set', { itemId, unit: 'carton', num: 10, validFrom: '2026-07-01', reason: 'neu', idempotencyKey: 'u2' });
  const asks = () => t.c('pos_sale_post', { lines: [{ itemId }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `s${Math.random()}` }).totalMinor;
  assert.equal(asks(), 1297, '12.00 and 8.1 % on top');
  c('item_unit_set', { itemId, unit: 'carton', remove: true, validFrom: '2026-07-01', reason: 'doch nicht', idempotencyKey: 'u3' });
  assert.equal(asks(), 1081);

  const w = drafts();
  w.plan({ num: 10, validFrom: AUG });
  const promise = (on) => w.run('item_can_promise', { itemId: w.id, quantityMilli: 1000, unit: 'carton', on });
  const qty = (r) => r.stockQuantityMilli ?? r.quantity ?? r.needed ?? JSON.stringify(r);
  w.must('update_item', { itemId: w.id, patch: { trackStock: true } });
  assert.notDeepEqual(qty(promise('2026-07-31')), qty(promise(AUG)));

  // A customer group's list per carton, the item per piece: what the group saves on a carton steps on the unit's day.
  w.must('update_item', { itemId: w.id, patch: { unitPrice: null, defaultUnitPriceMinor: 100 } });
  const kunde = w.must('create_contact', { name: 'Gasthaus Linde', partyRole: 'customer' }).contact.id;
  w.must('contacts_tag', { contactId: kunde, segments: ['Gastro'] });
  const list = w.must('price_lists_upsert', { name: 'Gastro', segment: 'Gastro' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: list, itemId: w.id, unit: 'carton', priceMinor: 600, validFrom: '2026-01-01' });
  const days = w.must('price_lists_list', { segmentEffects: true }).segmentEffects.changes.filter((x) => x.itemId === w.id && x.unit === 'carton' && x.quantityMilli === 1000).map((x) => [x.at, x.before.priceMinor, x.after.priceMinor]);
  assert.deepEqual(days, [['2026-07-16', 1200, 600], [AUG, 1000, 600]]);
});

test('a Serie under item_current takes the box of the day it runs, under the template the one it was written with', () => {
  for (const mode of ['template', 'item_current']) {
    const w = serieWorld(`uv-${mode}`);
    setSetting(w, 'items.units', 'on');
    setSetting(w, 'recurring.item_price', mode);
    const must = (verb, input) => {
      const r = call(w.deps, verb, { workspaceId: w.workspaceId, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    const itemId = must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
    must('item_unit_set', { itemId, unit: 'box', num: 12, idempotencyKey: 'u' });
    must('item_unit_set', { itemId, unit: 'box', num: 10, validFrom: AUG, reason: 'neu', idempotencyKey: 'u2' });
    const s = serie(w, { anchorDate: '2026-07-20', lines: [{ itemId, quantityMilli: 1000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }] });
    const billed = (day) => {
      tick(w, day);
      const id = settled(w, s.id).at(-1).document_id;
      const l = w.deps.store.db.prepare('SELECT unit_num, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id);
      return [l.unit_num, l.unit_price_minor];
    };
    assert.deepEqual(billed('2026-07-20'), [12, 1200]);
    // The run of 20 August comes late, on the 25th: the day it runs counts.
    assert.deepEqual(billed('2026-08-25'), mode === 'template' ? [12, 1200] : [10, 1000], mode);
    // A line typed into the template in August is stamped with August's box.
    const aug = call(serieOn(w, '2026-08-26'), 'create_recurring_schedule', { workspaceId: w.workspaceId, contactId: w.contactId, lines: [{ itemId, quantityMilli: 1000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-09-01', idempotencyKey: 'late' });
    assert.equal(aug.ok, false, 'the factor of July is no factor of August');
  }
});

test('no reader goes round the day: the unit tables stand in two files alone', () => {
  const root = new URL('../../src/', import.meta.url).pathname;
  const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));
  const sql = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:item_unit|item_unit_change)\b/;
  const found = files(root).filter((f) => sql.test(readFileSync(f, 'utf8'))).map((f) => f.slice(root.length)).sort();
  assert.deepEqual(found, ['core/sales/itemUnits.ts', 'core/sales/priceGuard.ts'], 'ask unitFactor with the day of the line, or knowsUnit when only the unit counts');
});
