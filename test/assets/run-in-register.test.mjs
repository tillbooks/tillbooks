// assets-3 (H04 US-H04.16 to .19): the run in the register. What a person sees before booking, an asset left out,
// the booking text, and what was typed for a run that is not booked yet.
//
// MONEY PATH. The load-bearing assertions, each on ROWS and on this file's OWN SQL, never on the verb's own answer:
//   (a) the preview writes NOTHING and answers what the create then stores, to the Rappen;
//   (b) an asset left out is booked later in the same month, exactly once, and the assets already booked are not again;
//   (c) register, run, movements, journal and account balances agree;
//   (d) a repeated create or post adds no row; (e) no other workspace can read, leave out or change anything.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts, lockPeriod } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { assetDepreciationRunPrepare as prepare } from '../../dist/core/assets/autoRun.js';
import { createCostCenter, deleteCostCenter } from '../../dist/core/accounts/index.js';
import {
  assetAcquire,
  assetExtraDepreciation,
  updateAssetCategory,
  assetDepreciationRunCreate as create,
  assetDepreciationRunGet,
  assetDepreciationRunInputSave as saveInput,
  assetDepreciationRunList,
  assetDepreciationRunPost as post,
  assetDepreciationRunPreview as preview,
  assetDepreciationRunReverse as reverse,
  createAsset,
  createAssetCategory,
  listAsset,
} from '../../dist/core/assets/index.js';

const AT = '2026-08-07T00:00:00.000Z';
let k = 0;
const key = () => `k-${(k += 1)}`;
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

/** An invented company: a machine, a van, a printer written off by units, land, a draft asset, a later purchase. */
function book(shared) {
  const clock = shared?.clock ?? fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Musterwerk AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const db = store.db;
  const acc = (n) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
  const category = (code, over = {}) =>
    must(
      createAssetCategory(ctx, {
        code, name: `Kategorie ${code}`, depreciationMethod: 'straight_line', usefulLifeMonths: 36,
        glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: key(), ...over,
      }),
    ).category.id;
  const asset = (categoryId, name, cost, { date = '2026-02-10', acquire = true, ...over } = {}) => {
    const a = must(createAsset(ctx, { categoryId, name, acquisitionDate: date, acquisitionCostRappen: cost, idempotencyKey: key(), ...over })).asset;
    if (acquire) must(assetAcquire(ctx, { assetId: a.id, date, acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: key() }));
    return a.id;
  };
  const mach = category('MACH');
  const vehi = category('FAHR', { usefulLifeMonths: 60 });
  const a = {
    machine: asset(mach, 'Fräsmaschine', 1_000_001),
    van: asset(vehi, 'Lieferwagen', 4_890_000),
    printer: asset(category('PROD', { depreciationMethod: 'units_of_production', usefulLifeMonths: 60 }), 'Drucker', 2_345_678, { totalEstimatedUnits: 7_000 }),
    land: asset(category('BODEN', { depreciationMethod: 'none', usefulLifeMonths: undefined }), 'Lagerplatz', 9_000_000),
    draft: asset(mach, 'Entwurf', 500_000, { acquire: false }),
    later: asset(mach, 'Spätkauf', 777_777, { date: '2026-05-04' }),
  };
  const rows = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  // Every row of every table of this workspace that has one, plus the journal's lines: "nothing written" means nothing.
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((t) => t.name)
    .filter((t) => db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'workspace_id'));
  const all = () => ({
    ...Object.fromEntries(tables.map((t) => [t, rows(t)])),
    journal_line: db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(workspaceId).n,
    assets: JSON.stringify(db.prepare('SELECT * FROM asset WHERE workspace_id = ? ORDER BY id').all(workspaceId)),
  });
  return { ctx, store, db, clock, ids, workspaceId, acc, a, mach, vehi, rows, all };
}
const centre = (b, code) => { const r = must(createCostCenter(b.ctx, { code, name: code })); return r.costCenter?.id ?? r.costCenterId; };
const bySeq = (lines) => [...lines].map((l) => [l.assetId, l.amountRappen, l.nbvAfterRappen, l.months]).sort();

test('(a) the preview writes nothing and answers what the create stores', () => {
  const b = book();
  const before = b.all();
  const input = { period: '2026-04', unitsByAsset: { [b.a.printer]: 333 } };
  const p = must(preview(b.ctx, input));
  assert.deepEqual(b.all(), before, 'looking costs nothing');

  const c = must(create(b.ctx, { ...input, expectedSelectionHash: p.selectionHash, idempotencyKey: key() }));
  assert.equal(c.run.totalAmountRappen, p.totalAmountRappen);
  assert.deepEqual(bySeq(p.lines), bySeq(c.lines));
  for (const l of p.lines) {
    assert.equal(l.monthAmounts.reduce((t, m) => t + m.amountRappen, 0), l.amountRappen, l.assetNumber);
    assert.equal(l.nbvBeforeRappen - l.amountRappen, l.nbvAfterRappen, l.assetNumber);
  }
  assert.equal(must(preview(b.ctx, input)).draftRunId, c.run.id, 'the draft that already holds these lines is named');
});

test('(a) lines and notIncluded together are the register, each asset once, each absence with its reason', () => {
  const b = book();
  const p = must(preview(b.ctx, { period: '2026-04', categoryId: b.mach, excludeAssetIds: [b.a.machine] }));
  const why = Object.fromEntries(p.notIncluded.map((s) => [s.assetId, s.reason]));
  assert.deepEqual(p.lines, []);
  assert.deepEqual(why, {
    [b.a.machine]: 'left_out', [b.a.van]: 'filtered_out', [b.a.printer]: 'filtered_out',
    [b.a.land]: 'non_depreciable', [b.a.draft]: 'asset_draft', [b.a.later]: 'not_yet_in_service',
  });
  const full = must(preview(b.ctx, { period: '2026-04' }));
  assert.equal(full.notIncluded.find((s) => s.assetId === b.a.printer).reason, 'missing_production_data');
  const register = b.db.prepare("SELECT id FROM asset WHERE workspace_id = ? AND status NOT IN ('disposed','archived')").all(b.workspaceId).map((r) => r.id).sort();
  assert.deepEqual([...full.lines, ...full.notIncluded].map((x) => x.assetId).sort(), register);
});

test('a locked month still shows its figures and says why it cannot be booked', () => {
  const b = book();
  must(lockPeriod(b.ctx, { period: '2026-04', kind: 'hard', idempotencyKey: key() }));
  const p = must(preview(b.ctx, { period: '2026-04' }));
  assert.ok(p.lines.length > 0);
  const refused = create(b.ctx, { period: '2026-04', idempotencyKey: key() });
  assert.equal(refused.ok, false);
  assert.equal(p.blocked.error, refused.error);
  assert.equal(b.rows('asset_depreciation_run'), 0);
});

test('a gap under assets.period_gap = reject is the same refusal in both', () => {
  const b = book();
  must(settingsSet(b.ctx, { key: 'assets.period_gap', value: 'reject', reason: 'Test', idempotencyKey: key() }));
  const p = must(preview(b.ctx, { period: '2026-04' }));
  const c = create(b.ctx, { period: '2026-04', idempotencyKey: key() });
  assert.equal(p.blocked.error, 'period_gap');
  assert.equal(c.error, 'period_gap');
});

test('(b) an asset left out is booked later in the same month, exactly once', () => {
  const b = book();
  const first = must(create(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }));
  assert.deepEqual(first.lines.map((l) => l.assetId), [b.a.machine]);
  assert.equal(first.skipped.find((s) => s.assetId === b.a.van).reason, 'left_out');
  must(post(b.ctx, { runId: first.run.id, idempotencyKey: key() }));

  // The same month again, plainly, by nobody naming anything: exactly the one that was left out.
  const second = must(create(b.ctx, { period: '2026-04', idempotencyKey: key() }));
  assert.deepEqual(second.lines.map((l) => l.assetId), [b.a.van]);
  must(post(b.ctx, { runId: second.run.id, idempotencyKey: key() }));

  // And a third time there is nothing left.
  const third = must(create(b.ctx, { period: '2026-04', idempotencyKey: key() }));
  assert.equal(third.empty, true);

  const charged = b.db
    .prepare(
      `SELECT l.asset_id AS id, COUNT(*) AS n FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id
        WHERE r.workspace_id = ? AND r.status = 'posted' AND r.period = '2026-04' GROUP BY l.asset_id ORDER BY l.asset_id`,
    )
    .all(b.workspaceId);
  assert.deepEqual(charged.map((r) => [r.id, r.n]), [[b.a.machine, 1], [b.a.van, 1]].sort());
});

test('(b) two drafts over the same asset cannot both post', () => {
  const b = book();
  const all = must(create(b.ctx, { period: '2026-04', idempotencyKey: key() }));
  const less = must(create(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }));
  must(post(b.ctx, { runId: less.run.id, idempotencyKey: key() }));
  const before = b.all();
  const refused = post(b.ctx, { runId: all.run.id, idempotencyKey: key() });
  assert.equal(refused.ok, false);
  assert.deepEqual(b.all(), before);
  const listed = Object.fromEntries(must(assetDepreciationRunList(b.ctx, {})).runs.map((r) => [r.id, r.stale]));
  assert.deepEqual(listed, { [all.run.id]: true, [less.run.id]: false });
});

test('the way back: a reversed run frees its month again, the left-out asset stays due', () => {
  const b = book();
  const r = must(create(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }));
  must(post(b.ctx, { runId: r.run.id, idempotencyKey: key() }));
  must(reverse(b.ctx, { runId: r.run.id, idempotencyKey: key() }));
  const p = must(preview(b.ctx, { period: '2026-04' }));
  assert.deepEqual(p.lines.map((l) => l.assetId).sort(), [b.a.machine, b.a.van].sort());
});

for (const postingGranularity of ['detailed', 'summarised']) {
  test(`(c) register, run, movements, journal and accounts agree to the Rappen (${postingGranularity})`, () => {
    const b = book();
    const units = { '2026-04': 333, '2026-05': 1_001, '2026-06': 0 };
    let sum = 0;
    for (const period of Object.keys(units)) {
      for (const excludeAssetIds of [[b.a.van], []]) {
        const input = { period, excludeAssetIds, postingGranularity, unitsByAsset: { [b.a.printer]: units[period] } };
        const p = must(preview(b.ctx, input));
        const c = must(create(b.ctx, { ...input, expectedSelectionHash: p.selectionHash, idempotencyKey: key() }));
        must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
        sum += p.totalAmountRappen;
      }
    }
    const one = (sql, ...args) => b.db.prepare(sql).get(b.workspaceId, ...args).v ?? 0;
    const balance = (n) =>
      one(
        `SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND l.account_id = ?`, b.acc(n));
    assert.ok(sum > 0);
    assert.equal(one("SELECT SUM(total_amount_rappen) AS v FROM asset_depreciation_run WHERE workspace_id = ? AND status = 'posted'"), sum, 'runs');
    assert.equal(one('SELECT SUM(l.amount_rappen) AS v FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE r.workspace_id = ?'), sum, 'lines');
    assert.equal(Math.abs(one("SELECT SUM(delta_accum_depr_rappen) AS v FROM asset_transaction WHERE workspace_id = ? AND type = 'depreciation'")), sum, 'movements');
    assert.equal(one('SELECT SUM(accumulated_depr_rappen) AS v FROM asset WHERE workspace_id = ?'), sum, 'register');
    assert.equal(balance('6800'), sum, 'expense account');
    assert.equal(balance('1510'), -sum, 'value adjustment account');
    assert.equal(one("SELECT SUM(net_book_value_rappen) AS v FROM asset WHERE workspace_id = ? AND status <> 'draft'"), balance('1500') + balance('1510'), 'book value = accounts');
  });
}

test('(d) a repeated create and a repeated post add no row, and do not change the text', () => {
  const b = book();
  const ck = key();
  const c = must(create(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: ck }));
  must(create(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: ck }));
  assert.equal(b.rows('asset_depreciation_run'), 1);
  const pk = key();
  must(post(b.ctx, { runId: c.run.id, description: 'Erster Text', idempotencyKey: pk }));
  const after = b.all();
  must(post(b.ctx, { runId: c.run.id, description: 'Erster Text', idempotencyKey: pk }));
  must(post(b.ctx, { runId: c.run.id, description: 'Zweiter Text', idempotencyKey: key() }));
  assert.deepEqual(b.all(), after);
  assert.equal(must(assetDepreciationRunGet(b.ctx, { runId: c.run.id })).run.description, 'Erster Text');
});

test('the booking text stands on the entry and on every movement; none or blanks keep today\'s text', () => {
  const b = book();
  const texts = (runId) => {
    const run = b.db.prepare('SELECT journal_entry_id AS e FROM asset_depreciation_run WHERE id = ?').get(runId);
    return [
      b.db.prepare('SELECT description AS d FROM journal_entry WHERE id = ?').get(run.e).d,
      ...b.db.prepare("SELECT description AS d FROM asset_transaction WHERE journal_entry_id = ? AND type = 'depreciation'").all(run.e).map((r) => r.d),
    ];
  };
  const go = (period, description) => {
    const c = must(create(b.ctx, { period, idempotencyKey: key() }));
    must(post(b.ctx, { runId: c.run.id, ...(description === undefined ? {} : { description }), idempotencyKey: key() }));
    return new Set(texts(c.run.id));
  };
  assert.deepEqual(go('2026-02', '  Büro & Werkstatt, Februar '), new Set(['Büro & Werkstatt, Februar']));
  assert.deepEqual(go('2026-03', '   '), new Set(['Abschreibung 2026-03']));
  assert.deepEqual(go('2026-04', undefined), new Set(['Abschreibung 2026-04']));
  const c = must(create(b.ctx, { period: '2026-05', idempotencyKey: key() }));
  assert.equal(post(b.ctx, { runId: c.run.id, description: 'x'.repeat(501), idempotencyKey: key() }).error, 'invalid_input');
  assert.equal(must(assetDepreciationRunGet(b.ctx, { runId: c.run.id })).run.status, 'draft');
});

test('the company text assets.run_text: filled in, shown before booking, and one run can still carry its own', () => {
  const b = book();
  must(settingsSet(b.ctx, { key: 'assets.run_text', value: 'AfA {period}, Werkstatt', idempotencyKey: key() }));
  assert.equal(must(preview(b.ctx, { period: '2026-02' })).defaultText, 'AfA 2026-02, Werkstatt');
  const text = (period, over) => {
    const c = must(create(b.ctx, { period, idempotencyKey: key() }));
    must(post(b.ctx, { runId: c.run.id, ...over, idempotencyKey: key() }));
    return must(assetDepreciationRunGet(b.ctx, { runId: c.run.id })).run.description;
  };
  assert.equal(text('2026-02', {}), 'AfA 2026-02, Werkstatt');
  assert.equal(text('2026-03', { description: 'Einmalig' }), 'Einmalig');
  must(settingsSet(b.ctx, { key: 'assets.run_text', value: '  ', idempotencyKey: key() }));
  assert.equal(text('2026-04', {}), 'Abschreibung 2026-04');
});

test('asset_list sums what is in use, equal to own SQL before and after a run; a draft and other companies stay out', () => {
  const b = book();
  const own = () => ({ ...b.db.prepare("SELECT sum(acquisition_cost_rappen) AS acquisitionCostRappen, sum(net_book_value_rappen) AS netBookValueRappen FROM asset WHERE workspace_id = ? AND status IN ('active','fully_depreciated')").get(b.ctx.workspaceId) });
  const before = must(listAsset(b.ctx));
  assert.deepEqual(before.totals, own());
  assert.ok(before.assets.some((a) => a.status === 'draft'), 'a draft is listed and not summed');
  const c = must(create(b.ctx, { period: '2026-02', idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  const after = must(listAsset(b.ctx));
  assert.deepEqual(after.totals, own());
  assert.equal(before.totals.netBookValueRappen - after.totals.netBookValueRappen, c.run.totalAmountRappen);
});

test('run_changed: nobody books a figure they did not see', () => {
  const b = book();
  const p = must(preview(b.ctx, { period: '2026-04' }));
  const other = must(create(b.ctx, { period: '2026-03', idempotencyKey: key() }));
  must(post(b.ctx, { runId: other.run.id, idempotencyKey: key() }));
  const before = b.all();
  const refused = create(b.ctx, { period: '2026-04', expectedSelectionHash: p.selectionHash, idempotencyKey: key() });
  assert.equal(refused.error, 'run_changed');
  assert.deepEqual(b.all(), before);
});

test('what was typed is kept per period, replaced as a whole, and cleared when the run posts', () => {
  const b = book();
  const typed = { period: '2026-04', excludeAssetIds: [b.a.van], unitsByAsset: { [b.a.printer]: 12 }, description: ' Mein Text ', categoryId: b.mach, postingGranularity: 'summarised' };
  must(saveInput(b.ctx, { ...typed, idempotencyKey: key() }));
  const got = must(preview(b.ctx, { period: '2026-04' }));
  assert.deepEqual({ ...got.input, updatedAt: null }, {
    excludeAssetIds: [b.a.van], unitsByAsset: { [b.a.printer]: 12 }, description: 'Mein Text', categoryId: b.mach, costCenterId: null, postingGranularity: 'summarised', updatedAt: null,
  });
  assert.ok(got.lines.some((l) => l.assetId === b.a.van), 'typed material decides nothing by itself');
  assert.deepEqual(must(preview(b.ctx, { period: '2026-05' })).input.excludeAssetIds, []);

  must(saveInput(b.ctx, { period: '2026-04', description: 'Nur Text', idempotencyKey: key() }));
  assert.deepEqual(must(preview(b.ctx, { period: '2026-04' })).input.excludeAssetIds, []);
  assert.equal(b.rows('asset_depreciation_run_input'), 1);

  const c = must(create(b.ctx, { period: '2026-04', idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  assert.equal(b.rows('asset_depreciation_run_input'), 0);

  for (const bad of [{ unitsByAsset: { [b.a.printer]: 1.5 } }, { excludeAssetIds: 'x' }, { postingGranularity: 'other' }, { description: 'x'.repeat(501) }]) {
    assert.equal(saveInput(b.ctx, { period: '2026-05', ...bad, idempotencyKey: key() }).ok, false, JSON.stringify(bad));
  }
});

test('(e) §H-TENANT: another workspace sees nothing, leaves nothing out and changes nothing', () => {
  const b = book();
  const o = book(b);
  must(saveInput(b.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }));
  const foreignCentre = centre(b, 'FREMD');
  const mine = b.all();
  for (const r of [
    preview(o.ctx, { period: '2026-04', excludeAssetIds: [b.a.van] }),
    preview(o.ctx, { period: '2026-04', assetIds: [b.a.van] }),
    create(o.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }),
    saveInput(o.ctx, { period: '2026-04', excludeAssetIds: [b.a.van], idempotencyKey: key() }),
    saveInput(o.ctx, { period: '2026-04', unitsByAsset: { [b.a.printer]: 1 }, idempotencyKey: key() }),
    saveInput(o.ctx, { period: '2026-04', categoryId: b.mach, idempotencyKey: key() }),
    saveInput(o.ctx, { period: '2026-04', costCenterId: foreignCentre, idempotencyKey: key() }),
  ]) assert.equal(r.error, 'not_found', JSON.stringify(r));
  const p = must(preview(o.ctx, { period: '2026-04' }));
  const foreign = new Set(Object.values(b.a));
  assert.ok([...p.lines, ...p.notIncluded].every((x) => !foreign.has(x.assetId)));
  assert.deepEqual(p.input.excludeAssetIds, []);
  const c = must(create(o.ctx, { period: '2026-04', idempotencyKey: key() }));
  must(post(o.ctx, { runId: c.run.id, idempotencyKey: key() }));
  assert.deepEqual(b.all(), mine, 'a booking next door does not clear what was typed here either');
});

test('booked through, and who is behind', () => {
  const b = book();
  assert.equal(must(preview(b.ctx, { period: '2026-04' })).bookedThrough, null);
  const c = must(create(b.ctx, { period: '2026-05', excludeAssetIds: [b.a.van], idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  const p = must(preview(b.ctx, { period: '2026-06' }));
  assert.equal(p.bookedThrough, '2026-05');
  assert.deepEqual([...p.behindAssetIds].sort(), [b.a.printer, b.a.van].sort());
});

// --- The critic's sequences (round 1): each one booked wrong, or could never book, before its fix ------------------

/** Register against ledger, own SQL: accumulated depreciation of every asset, and the credit balance of 1510. */
const agree = (b) => {
  const reg = b.db.prepare('SELECT COALESCE(SUM(accumulated_depr_rappen), 0) AS n FROM asset WHERE workspace_id = ?').get(b.workspaceId).n;
  const gl = b.db
    .prepare('SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?')
    .get(b.workspaceId, b.acc('1510')).n;
  assert.equal(reg, gl, 'register and ledger');
};
/** Months of an asset charged by posted runs, own SQL: none may appear twice. */
const chargedMonths = (b, assetId) =>
  b.db
    .prepare("SELECT l.month_amounts AS m FROM asset_depreciation_line l JOIN asset_depreciation_run r ON r.id = l.run_id WHERE r.workspace_id = ? AND r.status = 'posted' AND l.asset_id = ?")
    .all(b.workspaceId, assetId)
    .flatMap((x) => Object.keys(JSON.parse(x.m)))
    .sort();
const bookRun = (b, input) => {
  const c = must(create(b.ctx, { ...input, idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  return c.run.id;
};

test('a waiting draft that can no longer post never stands in the way: the same month books', () => {
  const b = book();
  const only = { assetIds: [b.a.printer] };
  const april = { period: '2026-04', ...only, unitsByAsset: { [b.a.printer]: 50 } };
  const old = must(create(b.ctx, { ...april, idempotencyKey: key() })).run.id;
  bookRun(b, { period: '2026-03', ...only, unitsByAsset: { [b.a.printer]: 30 } });
  const p = must(preview(b.ctx, april));
  assert.equal(p.draftRunId, null, 'the old draft would not book what is shown');
  const c = must(create(b.ctx, { ...april, expectedSelectionHash: p.selectionHash, idempotencyKey: key() }));
  assert.notEqual(c.run.id, old);
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  assert.equal(post(b.ctx, { runId: old, idempotencyKey: key() }).error, 'stale_draft');
  agree(b);
});

test('the same for a yearly amount that did not change: an extra depreciation in between', () => {
  const b = book();
  const only = { period: '2026-02', assetIds: [b.a.machine] };
  must(settingsSet(b.ctx, { key: 'assets.extra_depreciation', value: true, idempotencyKey: key() }));
  const old = must(create(b.ctx, { ...only, idempotencyKey: key() }));
  must(assetExtraDepreciation(b.ctx, { assetId: b.a.machine, date: '2026-02-20', amountRappen: 10_000, reason: 'Schaden', idempotencyKey: key() }));
  const p = must(preview(b.ctx, only));
  assert.equal(p.totalAmountRappen, old.run.totalAmountRappen, 'the amount alone does not tell them apart');
  const c = must(create(b.ctx, { ...only, expectedSelectionHash: p.selectionHash, idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  agree(b);
});

test('no month twice: a draft from before a reversal cannot book the month another run booked since', () => {
  const b = book();
  const units = { assetIds: [b.a.printer], unitsByAsset: { [b.a.printer]: 50 } };
  const feb = bookRun(b, { period: '2026-02', ...units });
  const old = must(create(b.ctx, { period: '2026-03', ...units, idempotencyKey: key() })).run.id;
  must(reverse(b.ctx, { runId: feb, idempotencyKey: key() }));
  bookRun(b, { period: '2026-03', ...units, postingGranularity: 'summarised' });
  const before = b.all();
  const again = post(b.ctx, { runId: old, idempotencyKey: key() });
  assert.deepEqual([again.error, again.reason], ['stale_draft', 'period_moved']);
  assert.deepEqual(b.all(), before);
  assert.equal(must(assetDepreciationRunGet(b.ctx, { runId: old })).staleReason, 'period_moved');
  const months = chargedMonths(b, b.a.printer);
  assert.equal(new Set(months).size, months.length, months.join());
  agree(b);
});

test('an asset named twice is one asset: one line, and register and ledger agree', () => {
  const b = book();
  const c = must(create(b.ctx, { period: '2026-02', assetIds: [b.a.machine, b.a.machine], idempotencyKey: key() }));
  assert.equal(c.lines.length, 1);
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  agree(b);
});

test('the run books the cost centre that was shown, not the one an older draft carries', () => {
  const b = book();
  const [one, two] = [centre(b, 'A'), centre(b, 'B')];
  const only = { period: '2026-02', assetIds: [b.a.van] };
  const set = (id) => must(updateAssetCategory(b.ctx, { categoryId: b.vehi, patch: { defaultCostCenterId: id }, idempotencyKey: key() }));
  set(one);
  must(create(b.ctx, { ...only, idempotencyKey: key() }));
  set(two);
  const p = must(preview(b.ctx, only));
  assert.equal(p.lines[0].costCenterId, two);
  const c = must(create(b.ctx, { ...only, expectedSelectionHash: p.selectionHash, idempotencyKey: key() }));
  must(post(b.ctx, { runId: c.run.id, idempotencyKey: key() }));
  const booked = b.db.prepare("SELECT DISTINCT l.cost_center_id AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.source = 'asset_depreciation'").all(b.workspaceId);
  assert.deepEqual(booked.map((x) => x.c), [two]);
});

test('what is typed is no use of a cost centre: it deletes, and the kept filter is gone with it', () => {
  const b = book();
  const cc = centre(b, 'A');
  must(saveInput(b.ctx, { period: '2026-04', costCenterId: cc, description: 'Text', idempotencyKey: key() }));
  assert.equal(must(preview(b.ctx, { period: '2026-04' })).input.costCenterId, cc);
  must(deleteCostCenter(b.ctx, { costCenterId: cc }));
  const kept = must(preview(b.ctx, { period: '2026-04' })).input;
  assert.deepEqual([kept.costCenterId, kept.description], [null, 'Text']);
});

test('booking keeps the units of an asset the run did not hold; a damaged row reads as nothing typed', () => {
  const b = book();
  must(saveInput(b.ctx, { period: '2026-04', unitsByAsset: { [b.a.printer]: 12 }, categoryId: b.mach, description: 'Text', idempotencyKey: key() }));
  bookRun(b, { period: '2026-04', categoryId: b.mach });
  const kept = must(preview(b.ctx, { period: '2026-04' })).input;
  assert.deepEqual([kept.unitsByAsset, kept.categoryId, kept.description], [{ [b.a.printer]: 12 }, null, null]);
  b.db.prepare("UPDATE asset_depreciation_run_input SET units_by_asset = 'x', exclude_asset_ids = '{}' WHERE workspace_id = ?").run(b.workspaceId);
  const damaged = must(preview(b.ctx, { period: '2026-04' })).input;
  assert.deepEqual([damaged.unitsByAsset, damaged.excludeAssetIds], [{}, []]);
});

test('a draft that can never post does not keep the month from being prepared', () => {
  const b = book();
  must(settingsSet(b.ctx, { key: 'assets.auto_run', value: true, idempotencyKey: key() }));
  const old = must(create(b.ctx, { period: '2026-07', assetIds: [b.a.machine], idempotencyKey: key() })).run.id;
  bookRun(b, { period: '2026-06', assetIds: [b.a.machine] });
  const p = must(prepare(b.ctx, { idempotencyKey: key() }));
  assert.equal(p.period, '2026-07');
  assert.equal(p.prepared, true);
  assert.notEqual(p.runId, old);
});
