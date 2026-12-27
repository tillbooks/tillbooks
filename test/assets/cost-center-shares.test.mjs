/**
 * anlagen-4 (US-H01.27, US-H01.28, US-H04.20): one asset serves several cost centres, each with a share, from a day on.
 * The design: docs/planning/design/asset-cost-centre-shares-paper.md.
 *
 * The asset of these tests costs 24'000.00 over 24 months: 1'000.00 a month, bought on 10 February 2026.
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import * as A from '../../dist/core/assets/index.js';
import { divideByWeights } from '../../dist/core/assets/costCenterShares.js';
import { createCostCenter, archiveCostCenter } from '../../dist/core/accounts/costCenters.js';
import { setup, splitOff } from './lib/asset-book.mjs';

function book({ on = true } = {}) {
  const b = setup();
  if (on) b.set('assets.cost_center_shares', true);
  b.cc = (code) => b.good(createCostCenter(b.ctx, { code, name: `Abteilung ${code}`, idempotencyKey: b.key('cc') })).costCenterId;
  b.shares = (assetId, validFrom, shares, over = {}) =>
    A.assetCostCenterSharesSet(b.ctx, { assetId, validFrom, shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })), idempotencyKey: b.key('sh'), ...over });
  b.draft = (period, extra = {}) => b.good(A.assetDepreciationRunCreate(b.ctx, { period, idempotencyKey: b.key('c'), ...extra }));
  b.post = (runId) => A.assetDepreciationRunPost(b.ctx, { runId, idempotencyKey: b.key('p') });
  /** The entry of a run as [account number, cost centre, debit, credit], sorted. */
  b.entry = (entryId) =>
    b.store.db
      .prepare('SELECT a.number n, l.cost_center_id cc, l.debit_minor d, l.credit_minor c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, l.cost_center_id, l.debit_minor, l.credit_minor')
      .all(entryId)
      .map((r) => [r.n, r.cc, r.d, r.c]);
  /** What every cost centre carries on the expense account, over all entries. */
  b.byCenter = () =>
    Object.fromEntries(
      b.store.db
        .prepare("SELECT COALESCE(l.cost_center_id, '-') cc, SUM(l.debit_minor - l.credit_minor) s FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '6800' GROUP BY 1")
        .all(b.workspaceId)
        .map((r) => [r.cc, r.s]),
    );
  b.runOf = (runId) => b.good(A.assetDepreciationRunGet(b.ctx, { runId }));
  return b;
}

const parts = (line) => (line.costCenterParts ?? []).map((p) => [p.costCenterId, p.amountRappen]);

test('off (the default): the verb refuses, and a run books what it always booked', () => {
  const b = book({ on: false });
  const x = b.cc('A');
  const id = b.asset(2_400_000);
  const r = b.shares(id, '2026-01-01', [[x, 100]]);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'setting_off');
  assert.equal(r.setting, 'assets.cost_center_shares');
  assert.equal(b.count('asset_cost_center_share'), 0);
  const d = b.draft('2026-02');
  assert.equal('costCenterParts' in d.lines[0], false);
  b.good(b.post(d.run.id));
  assert.equal(b.count('asset_depreciation_line_part'), 0);
});

test('without shares a run is the same run, setting on or off: signature, lines and entry', () => {
  const made = [false, true].map((on) => {
    const b = book({ on });
    const own = b.cc('A');
    b.asset(2_400_000, 'straight_line', { costCenterId: own });
    b.asset(1_800_000, 'declining_balance');
    const d = b.draft('2026-03');
    const posted = b.good(b.post(d.run.id));
    return { hash: d.run.selectionHash, lines: d.lines, entry: b.entry(posted.run.journalEntryId), parts: b.count('asset_depreciation_line_part') };
  });
  assert.deepEqual(made[0], made[1]);
  assert.equal(made[0].parts, 0);
});

test('60 and 40: the preview says it, the run keeps the parts, the entry carries each on its cost centre', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  const set = b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]], { reason: 'Halle geteilt' })).set;
  assert.deepEqual(set.shares.map((s) => [s.code, s.percent]), [['A', 60], ['B', 40]]);
  assert.equal(set.reason, 'Halle geteilt');
  const preview = b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' }));
  assert.deepEqual(parts(preview.lines[0]), [[x, 60_000], [y, 40_000]]);
  const d = b.draft('2026-02');
  assert.deepEqual(parts(d.lines[0]), [[x, 60_000], [y, 40_000]]);
  const posted = b.good(b.post(d.run.id));
  assert.deepEqual(b.entry(posted.run.journalEntryId), [
    ['1510', x, 0, 60_000],
    ['1510', y, 0, 40_000],
    ['6800', x, 60_000, 0],
    ['6800', y, 40_000, 0],
  ]);
  assert.deepEqual(parts(b.runOf(d.run.id).lines[0]), [[x, 60_000], [y, 40_000]]);
  assert.deepEqual(b.byCenter(), { [x]: 60_000, [y]: 40_000 });
  b.balanced();
});

test('summarised: one leg per account and cost centre, two assets on the same centres added up', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const one = b.asset(2_400_000);
  const two = b.asset(1_200_000);
  b.good(b.shares(one, '2026-01-01', [[x, 60], [y, 40]]));
  b.good(b.shares(two, '2026-01-01', [[x, 50], [y, 50]]));
  const d = b.draft('2026-02', { postingGranularity: 'summarised' });
  const posted = b.good(b.post(d.run.id));
  assert.deepEqual(b.entry(posted.run.journalEntryId), [
    ['1510', x, 0, 85_000],
    ['1510', y, 0, 65_000],
    ['6800', x, 85_000, 0],
    ['6800', y, 65_000, 0],
  ]);
});

test('to the Rappen: three thirds of an amount that does not divide sum to the line', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_025);
  b.good(b.shares(id, '2026-01-01', [[x, 33.33], [y, 33.33], [z, 33.34]]));
  for (const m of ['2026-02', '2026-03', '2026-04']) {
    const d = b.draft(m);
    const line = d.lines[0];
    assert.equal(parts(line).reduce((t, [, a]) => t + a, 0), line.amountRappen, m);
    const posted = b.good(b.post(d.run.id));
    const e = b.entry(posted.run.journalEntryId);
    assert.equal(e.reduce((t, r) => t + r[2], 0), line.amountRappen);
    assert.equal(e.reduce((t, r) => t + r[3], 0), line.amountRappen);
  }
  b.balanced();
});

test('divideByWeights: floors, then the Rappen left to the largest remainders; never more or less than the amount', () => {
  assert.deepEqual([...divideByWeights(100, [{ key: 'a', weight: 1n }, { key: 'b', weight: 1n }, { key: 'c', weight: 1n }])], [['a', 34], ['b', 33], ['c', 33]]);
  assert.deepEqual([...divideByWeights(1, [{ key: 'a', weight: 6000n }, { key: 'b', weight: 4000n }])], [['a', 1], ['b', 0]]);
  assert.deepEqual([...divideByWeights(999_999_999_999, [{ key: 'a', weight: 3333n }, { key: 'b', weight: 6667n }])].reduce((t, [, v]) => t + v, 0), 999_999_999_999);
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 2000; i += 1) {
    const amount = rnd(5_000_000);
    const weights = Array.from({ length: 1 + rnd(6) }, (_, k) => ({ key: `k${k}`, weight: BigInt(1 + rnd(310_000)) }));
    const out = divideByWeights(amount, weights);
    assert.equal([...out.values()].reduce((t, v) => t + v, 0), amount);
    const total = weights.reduce((t, w) => t + w.weight, 0n);
    for (const w of weights) assert.ok(Math.abs(out.get(w.key) - Number((BigInt(amount) * w.weight) / total)) <= 1);
  }
});

test('the shares change inside a month: by the days each set was in force, or wholly by the last day', () => {
  for (const [rule, april] of [['by_days', [50_000, 50_000]], ['month_end', [0, 100_000]]]) {
    const b = book();
    if (rule !== 'by_days') b.set('assets.cost_center_share_month', rule);
    const [x, y] = [b.cc('A'), b.cc('B')];
    const id = b.asset(2_400_000);
    b.good(b.shares(id, '2026-01-01', [[x, 100]]));
    b.run('2026-03');
    // 30 days: 15 under A, 15 under B.
    b.good(b.shares(id, '2026-04-16', [[y, 100]]));
    const d = b.draft('2026-04');
    const got = Object.fromEntries(parts(d.lines[0]));
    assert.deepEqual([got[x] ?? 0, got[y] ?? 0], april, rule);
    b.good(b.post(d.run.id));
    const may = b.draft('2026-05');
    assert.deepEqual(parts(may.lines[0]), [[y, 100_000]], rule);
    assert.equal(b.good(A.assetCostCenterSharesList(b.ctx, { assetId: id })).monthRule, rule);
  }
});

test('a line that catches up several months divides each month by itself', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 100]]));
  // From 11 March: 10 of 31 days under A, 21 under B. February wholly A, April wholly B.
  b.good(b.shares(id, '2026-03-11', [[y, 100]]));
  const d = b.draft('2026-04');
  assert.equal(d.lines[0].amountRappen, 300_000);
  const march = [Math.floor((100_000 * 10) / 31), 100_000 - Math.floor((100_000 * 10) / 31)];
  assert.deepEqual(parts(d.lines[0]), [[x, 100_000 + march[0]], [y, march[1] + 100_000]]);
});

test('the month the asset starts in counts from that day; before the first set the asset\'s own cost centre is charged', () => {
  const b = book();
  const [own, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000, 'straight_line', { costCenterId: own });
  // In use from 10 February: 10 days (10th to 19th) on its own cost centre, 9 days (20th to 28th) on B.
  b.good(b.shares(id, '2026-02-20', [[y, 100]]));
  const d = b.draft('2026-02');
  assert.equal(d.lines[0].costCenterId, own);
  const first = Math.round((100_000 * 10) / 19);
  assert.deepEqual(parts(d.lines[0]), [[own, first], [y, 100_000 - first]]);
});

test('a set that names the asset\'s own cost centre for the whole is a line without parts', () => {
  const b = book();
  const own = b.cc('A');
  const id = b.asset(2_400_000, 'straight_line', { costCenterId: own });
  b.good(b.shares(id, '2026-01-01', [[own, 100]]));
  const d = b.draft('2026-02');
  assert.equal('costCenterParts' in d.lines[0], false);
  assert.equal(d.lines[0].costCenterId, own);
});

test('a day in a month already charged is refused; after the run is reversed it is taken', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  const runId = b.run('2026-03');
  for (const day of ['2026-03-31', '2026-03-01', '2026-02-10', '2025-01-01']) {
    const r = b.shares(id, day, [[x, 60], [y, 40]]);
    assert.equal(r.error, 'period_already_charged', day);
    assert.equal(r.lastDepreciationPeriod, '2026-03');
  }
  assert.equal(b.count('asset_cost_center_share'), 0);
  b.good(b.shares(id, '2026-04-01', [[x, 60], [y, 40]]));
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId, reason: 'Testfall', idempotencyKey: b.key('rv') }));
  b.good(b.shares(id, '2026-03-01', [[x, 100]]));
});

test('shares set after a draft make it stale: the draft is not booked with the old cost centres', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  const plain = b.draft('2026-02');
  b.good(b.shares(id, '2026-02-01', [[x, 60], [y, 40]]));
  const refused = b.post(plain.run.id);
  assert.equal(refused.error, 'stale_draft');
  assert.equal(refused.reason, 'terms_changed');
  const divided = b.draft('2026-02');
  assert.notEqual(divided.run.id, plain.run.id);
  b.good(b.shares(id, '2026-02-01', [[x, 50], [y, 50]]));
  assert.equal(b.post(divided.run.id).error, 'stale_draft');
  const again = b.draft('2026-02');
  // Switched off, the stored shares count for nothing and the divided draft is stale too.
  b.set('assets.cost_center_shares', false);
  assert.equal(b.post(again.run.id).error, 'stale_draft');
  // The first draft, made without shares, says again what a run would book: it is the run, and no second one is made.
  assert.equal(A.assetDepreciationRunCreate(b.ctx, { period: '2026-02', idempotencyKey: b.key('c') }).error, 'run_already_exists');
  b.good(b.post(plain.run.id));
  assert.deepEqual(b.byCenter(), { '-': 100_000 });
  assert.equal(b.good(A.assetCostCenterSharesList(b.ctx, { assetId: id })).used, false);
});

test('a posted run never changes when the shares change later, and its reversal takes back exactly its parts', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]]));
  const feb = b.draft('2026-02');
  const posted = b.good(b.post(feb.run.id));
  const before = { run: b.runOf(feb.run.id), entry: b.entry(posted.run.journalEntryId) };
  b.good(b.shares(id, '2026-03-01', [[z, 100]]));
  b.run('2026-03');
  assert.deepEqual({ run: b.runOf(feb.run.id), entry: b.entry(posted.run.journalEntryId) }, before);
  assert.deepEqual(b.byCenter(), { [x]: 60_000, [y]: 40_000, [z]: 100_000 });
  // The later run goes first (a run is not reversed under a later one), then February.
  const march = b.store.db.prepare("SELECT id FROM asset_depreciation_run WHERE workspace_id = ? AND period = '2026-03'").get(b.workspaceId).id;
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId: march, reason: 'Testfall', idempotencyKey: b.key('rv') }));
  assert.deepEqual(b.byCenter(), { [x]: 60_000, [y]: 40_000, [z]: 0 });
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId: feb.run.id, reason: 'Testfall', idempotencyKey: b.key('rv') }));
  assert.deepEqual(b.byCenter(), { [x]: 0, [y]: 0, [z]: 0 });
  assert.equal(b.get(id).accumulatedDeprRappen, 0);
  // The reversed run still says what it had booked.
  assert.deepEqual(parts(b.runOf(feb.run.id).lines[0]), [[x, 60_000], [y, 40_000]]);
  b.balanced();
});

test('idempotent on rows: a set, a draft and a post sent twice write once', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  const input = { assetId: id, validFrom: '2026-01-01', shares: [{ costCenterId: x, percent: 60 }, { costCenterId: y, percent: 40 }], idempotencyKey: 'same' };
  const first = b.good(A.assetCostCenterSharesSet(b.ctx, input));
  assert.deepEqual(A.assetCostCenterSharesSet(b.ctx, input), first);
  assert.equal(b.count('asset_cost_center_share'), 2);
  const c1 = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026-02', idempotencyKey: 'c' }));
  const c2 = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026-02', idempotencyKey: 'c' }));
  assert.equal(c2.run.id, c1.run.id);
  // Another key over the same selection is the same draft, not a second one.
  const other = A.assetDepreciationRunCreate(b.ctx, { period: '2026-02', idempotencyKey: 'c-other' });
  assert.equal(other.error, 'run_already_exists');
  assert.equal(other.runId, c1.run.id);
  assert.equal(b.count('asset_depreciation_line_part'), 2);
  const p1 = b.good(A.assetDepreciationRunPost(b.ctx, { runId: c1.run.id, idempotencyKey: 'p' }));
  const p2 = b.good(A.assetDepreciationRunPost(b.ctx, { runId: c1.run.id, idempotencyKey: 'p' }));
  assert.equal(p2.run.journalEntryId, p1.run.journalEntryId);
  assert.equal(b.count('asset_depreciation_line_part'), 2);
  assert.deepEqual(b.byCenter(), { [x]: 60_000, [y]: 40_000 });
});

test('what a set must be: a real day, none to twenty live cost centres of this company, each once, 100 percent', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const gone = b.cc('Z');
  b.good(archiveCostCenter(b.ctx, { costCenterId: gone }));
  const id = b.asset(2_400_000);
  const bad = (validFrom, shares, error) => {
    const r = b.shares(id, validFrom, shares);
    assert.equal(r.ok, false, JSON.stringify(shares));
    assert.equal(r.error, error, JSON.stringify(r));
  };
  bad('2026-02-30', [[x, 100]], 'invalid_input');
  bad('1.3.2026', [[x, 100]], 'invalid_input');
  bad('2026-03-01', [[x, 60], [y, 30]], 'invalid_input');
  bad('2026-03-01', [[x, 60], [y, 40.001]], 'invalid_input');
  bad('2026-03-01', [[x, 60], [x, 40]], 'invalid_input');
  bad('2026-03-01', [[x, 0], [y, 100]], 'invalid_input');
  bad('2026-03-01', [[x, -10], [y, 110]], 'invalid_input');
  bad('2026-03-01', [[x, 60], ['cc_nobody', 40]], 'not_found');
  bad('2026-03-01', [[x, 60], [gone, 40]], 'cost_center_archived');
  bad('2026-03-01', Array.from({ length: 21 }, () => [x, 1]), 'invalid_input');
  assert.equal(A.assetCostCenterSharesSet(b.ctx, { assetId: id, validFrom: '2026-03-01', shares: [{ costCenterId: x, percent: 100 }] }).error, 'invalid_input');
  assert.equal(A.assetCostCenterSharesSet(b.ctx, { assetId: 'asset_nobody', validFrom: '2026-03-01', shares: [], idempotencyKey: 'n' }).error, 'not_found');
  assert.equal(A.assetCostCenterSharesSet(b.ctx, { assetId: id, validFrom: '2026-03-01', shares: 'alle', idempotencyKey: 'n2' }).error, 'invalid_input');
  assert.equal(b.count('asset_cost_center_share'), 0);
});

test('two sets of one day: the later one counts and the list says which; giving the shares up brings the own cost centre back', () => {
  const b = book();
  const [own, x, y] = [b.cc('O'), b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000, 'straight_line', { costCenterId: own });
  b.good(b.shares(id, '2026-02-01', [[x, 100]]));
  b.good(b.shares(id, '2026-02-01', [[x, 25], [y, 75]]));
  const feb = b.draft('2026-02');
  assert.deepEqual(parts(feb.lines[0]), [[x, 25_000], [y, 75_000]]);
  b.good(b.post(feb.run.id));
  b.good(b.shares(id, '2026-03-01', []));
  const d = b.draft('2026-03');
  assert.equal('costCenterParts' in d.lines[0], false);
  b.good(b.post(d.run.id));
  assert.deepEqual(b.byCenter(), { [x]: 25_000, [y]: 75_000, [own]: 100_000 });
  const list = b.good(A.assetCostCenterSharesList(b.ctx, { assetId: id }));
  assert.deepEqual(
    list.sets.map((s) => [s.validFrom, s.validUntil, s.replaced, s.inForce, s.shares.map((p) => [p.costCenterId, p.percent])]),
    [
      ['2026-03-01', null, false, true, [[null, 100]]],
      ['2026-02-01', '2026-02-28', false, false, [[x, 25], [y, 75]]],
      ['2026-02-01', null, true, false, [[x, 100]]],
    ],
  );
  assert.equal(list.sets[0].setBy, 'user_1');
});

test('a run for one cost centre takes an asset that serves it by a share, and charges it whole', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_000);
  const other = b.asset(1_200_000, 'straight_line', { costCenterId: z });
  b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]]));
  const d = b.draft('2026-02', { costCenterId: y });
  assert.deepEqual(d.lines.map((l) => l.assetId), [id]);
  assert.deepEqual(parts(d.lines[0]), [[x, 60_000], [y, 40_000]]);
  assert.deepEqual(b.draft('2026-02', { costCenterId: z }).lines.map((l) => l.assetId), [other]);
});

test('which set counts and the order of its rows hold when the table is written again in another order (a restored book)', () => {
  const b = book();
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-02-01', [[z, 55], [x, 45]]));
  b.good(b.shares(id, '2026-02-01', [[y, 70], [x, 30]]));
  const before = { list: b.good(A.assetCostCenterSharesList(b.ctx, { assetId: id })).sets, parts: parts(b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' })).lines[0]) };
  assert.deepEqual(before.list[0].shares.map((s) => s.costCenterId), [y, x]);
  const db = b.store.db;
  const rows = db.prepare('SELECT * FROM asset_cost_center_share ORDER BY cost_center_id DESC, set_no DESC').all();
  db.exec('DROP TRIGGER asset_cost_center_share_no_delete; DELETE FROM asset_cost_center_share;');
  const cols = Object.keys(rows[0]);
  const ins = db.prepare(`INSERT INTO asset_cost_center_share (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  rows.forEach((r, i) => ins.run(...cols.map((c) => (c === 'id' ? `zz_${9 - i}` : c === 'created_at' ? `2020-01-0${3 - i}T00:00:00.000Z` : r[c]))));
  assert.deepEqual(b.good(A.assetCostCenterSharesList(b.ctx, { assetId: id })).sets.map((s) => ({ ...s, setAt: null })), before.list.map((s) => ({ ...s, setAt: null })));
  assert.deepEqual(parts(b.good(A.assetDepreciationRunPreview(b.ctx, { period: '2026-02' })).lines[0]), before.parts);
  assert.deepEqual(before.parts, [[x, 30_000], [y, 70_000]]);
});

test('nothing stored is changed or deleted', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]]));
  b.run('2026-02');
  for (const sql of [
    'UPDATE asset_cost_center_share SET share_bp = 1',
    'DELETE FROM asset_cost_center_share',
    'UPDATE asset_depreciation_line_part SET amount_rappen = 1',
    'DELETE FROM asset_depreciation_line_part',
  ]) {
    assert.throws(() => b.store.db.prepare(sql).run(), /immutable/, sql);
  }
});

test('another company sees none of it and cannot set it (tenant)', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]]));
  const o = setup({ store: b.store, clock: b.ctx.clock, ids: b.ids });
  o.set('assets.cost_center_shares', true);
  const theirs = o.good(createCostCenter(o.ctx, { code: 'A', name: 'Abteilung A', idempotencyKey: 'occ' })).costCenterId;
  assert.equal(A.assetCostCenterSharesList(o.ctx, { assetId: id }).error, 'not_found');
  assert.equal(A.assetCostCenterSharesSet(o.ctx, { assetId: id, validFrom: '2026-04-01', shares: [{ costCenterId: theirs, percent: 100 }], idempotencyKey: 'o1' }).error, 'not_found');
  // A cost centre of the other company is no cost centre here.
  assert.equal(b.shares(id, '2026-04-01', [[theirs, 100]]).error, 'not_found');
  const mine = o.asset(2_400_000);
  assert.equal(A.assetCostCenterSharesSet(o.ctx, { assetId: mine, validFrom: '2026-01-01', shares: [{ costCenterId: x, percent: 100 }], idempotencyKey: 'o2' }).error, 'not_found');
  const d = o.good(A.assetDepreciationRunCreate(o.ctx, { period: '2026-02', idempotencyKey: 'oc' }));
  assert.equal('costCenterParts' in d.lines[0], false);
  assert.equal(o.count('asset_cost_center_share'), 0);
  assert.equal(b.count('asset_cost_center_share'), 2);
});

test('a disposed asset takes no shares', () => {
  const b = book();
  const x = b.cc('A');
  const id = b.asset(2_400_000);
  b.store.db.prepare("UPDATE asset SET status = 'archived' WHERE id = ?").run(id);
  assert.equal(b.shares(id, '2026-03-01', [[x, 100]]).error, 'asset_terminal');
});

test('a supplier refund corrected at once gives each cost centre its share back, and its undo takes that away again', () => {
  const b = book();
  const [x, y] = [b.cc('A'), b.cc('B')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 60], [y, 40]]));
  for (const m of ['2026-02', '2026-03', '2026-04', '2026-05', '2026-06']) b.run(m);
  assert.deepEqual(b.byCenter(), { [x]: 300_000, [y]: 200_000 });
  // 6'000.00 of 24'000.00 back: a quarter of the 5'000.00 booked so far was too much, 1'250.00.
  const r = b.good(b.refund(id, 600_000, { date: '2026-06-30', treatment: 'at_once', correctionAccountId: b.acc('6800') }));
  assert.equal(r.correctedRappen, 125_000);
  assert.deepEqual(b.byCenter(), { [x]: 300_000 - 75_000, [y]: 200_000 - 50_000 });
  b.good(b.undo(id, r.transactionId));
  assert.deepEqual(b.byCenter(), { [x]: 300_000, [y]: 200_000 });
  b.run('2026-07');
  b.balanced();
});

test('a split: the part serves the cost centres of the asset it came out of, from the same days', () => {
  const b = book();
  b.set('assets.split', true);
  const [x, y, z] = [b.cc('A'), b.cc('B'), b.cc('C')];
  const id = b.asset(2_400_000);
  b.good(b.shares(id, '2026-01-01', [[x, 100]]));
  b.good(b.shares(id, '2026-02-01', [[x, 60], [y, 40]]));
  b.run('2026-03');
  b.good(b.shares(id, '2026-06-01', [[z, 100]]));
  const part = splitOff(b, id, 600_000, '2026-04-15');
  const sets = (assetId) => b.good(A.assetCostCenterSharesList(b.ctx, { assetId })).sets.map((s) => [s.validFrom, s.shares.map((p) => [p.costCenterId, p.percent])]);
  assert.deepEqual(sets(part), [['2026-06-01', [[z, 100]]], ['2026-02-01', [[x, 60], [y, 40]]]]);
  assert.equal(sets(id).length, 3);
  const before = b.byCenter();
  const d = b.draft('2026-04');
  for (const line of d.lines) {
    const got = Object.fromEntries(parts(line));
    assert.equal(got[x] + got[y], line.amountRappen);
    assert.ok(Math.abs(got[x] - line.amountRappen * 0.6) <= 1);
  }
  b.good(b.post(d.run.id));
  const total = d.lines.reduce((t, l) => t + l.amountRappen, 0);
  assert.equal(b.byCenter()[x] + b.byCenter()[y] - before[x] - before[y], total);
  b.run('2026-05');
  const june = b.draft('2026-06');
  for (const line of june.lines) assert.deepEqual(parts(line), [[z, line.amountRappen]]);
  b.balanced();
});
