/**
 * US-H02.13 to US-H02.15: the supplier gives money back after the asset was bought. The setup is the AN4 suite's.
 *
 * What «at once» has to be is asserted against a second asset, bought at the lower price from the first day and charged by the
 * same runs: the two must hold the same depreciation, on the day of the refund and in every month after it.
 *
 * Fixtures are synthetic by construction (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { lockPeriod, reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill, createVendorCredit, postVendorCredit, voidVendorCredit } from '../../dist/core/purchase/index.js';
import { AGENT_ACTOR } from '../../dist/core/access/index.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { createCostCenter } from '../../dist/core/accounts/costCenters.js';
import { evaluateValidation } from '../../dist/core/checklists/validations.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import * as A from '../../dist/core/assets/index.js';
import { assetScheduleReport } from '../../dist/core/assets/reports.js';
import { all, changeTerms, extra, months, near, rowOf, setup, splitOff } from './lib/asset-book.mjs';

const MONTHS = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04'];

for (const [method, cat, over] of [
  ['straight_line', {}, {}],
  ['straight_line', {}, { residualValueRappen: 100_000 }],
  ['declining_balance', {}, {}],
  ['units_of_production', {}, {}],
]) {
  for (const at of [2, 9, 11]) {
    test(`at once = as if it had cost less from the first day: ${method}${over.residualValueRappen ? ' with a residual' : ''}, refunded after ${at} months`, () => {
      const b = setup();
      const dear = b.asset(2_400_000, method, over, cat);
      const cheap = b.asset(1_800_000, method, over, cat);
      const units = method === 'units_of_production' ? { unitsByAsset: { [dear]: 300, [cheap]: 300 } } : {};
      MONTHS.forEach((m, i) => {
        if (i === at) {
          const r = b.good(b.refund(dear, 600_000, { date: `${MONTHS[i - 1]}-28`, treatment: 'at_once' }));
          near(r.accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 12, 'on the day');
        }
        b.run(m, units);
        if (i >= at) near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 20, m);
      });
      b.balanced();
    });
  }
}

/** Two assets, 24'000.00 and 18'000.00, that live through the same: the dear one gets its 6'000.00 back after month `at`. */
function twins(b, method, over, at, meanwhile = () => {}) {
  const dear = b.asset(2_400_000, method, over);
  const cheap = b.asset(1_800_000, method, over);
  MONTHS.forEach((m, i) => {
    if (i === at) {
      b.good(b.refund(dear, 600_000, { date: `${MONTHS[i - 1]}-28`, treatment: 'at_once' }));
      near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 20, 'on the day');
    }
    meanwhile(m, dear, cheap);
    b.run(m);
    if (i >= at) near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 25, m);
  });
  b.balanced();
}

for (const at of [3, 7, 12]) {
  test(`at once in a business year from 1 July, degressive, after ${at} months`, () => {
    const b = setup();
    b.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(b.workspaceId);
    twins(b, 'declining_balance', {}, at);
  });
  test(`at once after a corrected life and a change of method, after ${at} months`, () => {
    const b = setup();
    b.set('assets.method_change', true);
    const change = (id, effectivePeriod, over) => b.good(A.assetMethodChange(b.ctx, { assetId: id, effectivePeriod, reason: 'Testfall', idempotencyKey: b.key('mc'), ...over }));
    twins(b, 'straight_line', {}, at, (m, ...both) => {
      if (m === '2026-05') for (const id of both) change(id, m, { usefulLifeMonths: 36 });
      if (m === '2026-09') for (const id of both) change(id, m, { depreciationMethod: 'declining_balance', decliningRateBp: 3000 });
    });
  });
  test(`at once on a Sofortabschreibung, after ${at} months`, () => {
    const b = setup();
    b.good(A.setMethodEnabled(b.ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: 'on' }));
    b.set('assets.immediate_pct_bp', 8000);
    twins(b, 'immediate', { decliningRateBp: 4000 }, at);
  });
}

test('two refunds at once are one of their sum', () => {
  const b = setup();
  const [twice, once] = [b.asset(2_400_000), b.asset(2_400_000)];
  for (const m of MONTHS.slice(0, 3)) b.run(m);
  b.good(b.refund(twice, 200_000, { treatment: 'at_once' }));
  for (const m of MONTHS.slice(3, 6)) b.run(m);
  b.good(b.refund(twice, 400_000, { date: '2026-08-31', treatment: 'at_once' }));
  b.good(b.refund(once, 600_000, { date: '2026-08-31', treatment: 'at_once' }));
  near(b.get(twice).accumulatedDeprRappen, b.get(once).accumulatedDeprRappen, 3, 'accumulated');
});

test('an asset taken over with depreciation, and a part split off, carry their share', () => {
  const b = setup();
  b.set('assets.split', true);
  const id = b.asset(2_400_000);
  for (const m of MONTHS.slice(0, 5)) b.run(m); // 6 of 24 months
  const part = b.good(A.assetSplit(b.ctx, { assetId: id, date: '2026-07-31', costRappen: 1_200_000, reason: 'Testfall', idempotencyKey: 's' })).created.assetId;
  assert.equal(b.good(b.refund(part, 600_000, { date: '2026-07-31', treatment: 'at_once' })).correctedRappen, 150_000);
  assert.equal(b.good(b.refund(id, 600_000, { date: '2026-07-31', treatment: 'at_once' })).correctedRappen, 150_000);
  b.run('2026-08');
  assert.equal(b.get(part).accumulatedDeprRappen, 175_000);
  assert.equal(b.get(id).accumulatedDeprRappen, 175_000);
  b.balanced();
});

test('spread: posted months stay, and the lower rest is gone in the same last month', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of MONTHS.slice(0, 4)) b.run(m);
  const before = b.get(id).accumulatedDeprRappen;
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-06-30', amountRappen: 600_000, debitAccountId: b.acc('1020') }));
  assert.equal(p.question, true);
  assert.equal(p.treatment, null);
  const r = b.good(b.refund(id, 600_000, { treatment: 'spread' }));
  assert.equal(r.correctionEntryId, null);
  assert.equal(b.get(id).accumulatedDeprRappen, before);
  b.run('2026-07');
  assert.equal(b.get(id).accumulatedDeprRappen - before, p.spread.nextMonthRappen);
  assert.equal(p.spread.nextMonthRappen, Math.round((1_800_000 - before) / 19));
  assert.equal(p.spread.lastPeriod, p.atOnce.lastPeriod);
  b.balanced();
});

test('the question: nothing is booked until a person says which, and only where the two differ', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  const fresh = b.asset(2_400_000);
  b.run('2026-03', { assetIds: [id] });
  const [entries, rows] = [b.count('journal_entry'), b.count('asset_transaction')];
  const asked = b.refund(id, 600_000);
  assert.equal(asked.error, 'refund_treatment_needed');
  assert.equal(asked.atOnce.correctedRappen, 50_000);
  assert.equal(asked.spread.correctedRappen, 0);
  assert.equal(asked.setting, 'ask');
  assert.deepEqual([b.count('journal_entry'), b.count('asset_transaction')], [entries, rows]);
  assert.equal(b.refund(id, 600_000, { treatment: 'later' }).error, 'invalid_input');
  const r = b.good(b.refund(fresh, 600_000));
  assert.equal(r.treatment, 'same');
});

test('an agent cannot skip the question; a settled company setting lets it book', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.run('2026-03');
  const agent = { ...b.ctx, actor: AGENT_ACTOR };
  const input = { assetId: id, date: '2026-06-30', amountRappen: 600_000, debitAccountId: b.acc('1020') };
  const no = A.assetReduceCost(agent, { ...input, treatment: 'at_once', idempotencyKey: 'a1' });
  assert.equal(no.error, 'person_only');
  assert.equal(no.atOnce.correctedRappen, 50_000);
  assert.equal(b.count('asset_cost_reduction'), 0);
  b.set('assets.refund_depreciation', 'at_once');
  assert.equal(b.good(A.assetReduceCost(agent, { ...input, idempotencyKey: 'a2' })).treatment, 'at_once');
});

test('a settled setting: one case may differ, with or without a reason, and the history says so', () => {
  const b = setup();
  const [x, y] = [b.asset(2_400_000), b.asset(2_400_000)];
  b.run('2026-03');
  b.set('assets.refund_depreciation', 'spread');
  assert.equal(b.good(b.refund(x, 600_000)).treatment, 'spread');
  const overrides = () => b.store.db.prepare("SELECT count(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'override_refund_depreciation'").get(b.workspaceId).n;
  assert.equal(overrides(), 0);
  assert.equal(b.good(b.refund(y, 600_000, { treatment: 'at_once' })).correctedRappen, 50_000);
  assert.equal(overrides(), 1);
});

test('the entries, their VAT, and a replay that books nothing twice', () => {
  const b = setup();
  const id = b.asset(2_400_000, 'straight_line', { inputTaxRappen: 194_400 });
  b.run('2026-03');
  seedTaxCodes(b.ctx);
  b.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(b.workspaceId);
  const input = { assetId: id, date: '2026-06-30', amountRappen: 600_000, debitAccountId: b.acc('1020'), taxCode: 'VST-I', inputTaxRappen: 48_600, treatment: 'at_once', idempotencyKey: 'once' };
  const r = b.good(A.assetReduceCost(b.ctx, input));
  assert.deepEqual(b.lines(r.journalEntryId), [['1020', 648_600, 0], ['1500', 0, 600_000], ['1171', 0, 48_600]]);
  assert.deepEqual(b.lines(r.correctionEntryId), [['1510', 50_000, 0], ['6800', 0, 50_000]]);
  assert.equal(b.get(id).inputTaxRappen, 145_800);
  const [entries, rows] = [b.count('journal_entry'), b.count('asset_transaction')];
  assert.deepEqual(A.assetReduceCost(b.ctx, input), r);
  assert.deepEqual([b.count('journal_entry'), b.count('asset_transaction')], [entries, rows]);
  assert.throws(() => b.store.db.prepare('UPDATE asset_cost_reduction SET refund_rappen = 1').run(), /immutable/);
  assert.throws(() => b.store.db.prepare('DELETE FROM asset_cost_reduction').run(), /immutable/);
  b.good(b.undo(id, r.transactionId));
  assert.equal(b.get(id).inputTaxRappen, 194_400);
  b.balanced();
});

for (const [method, treatment] of [['straight_line', 'spread'], ['straight_line', 'at_once'], ['declining_balance', 'at_once'], ['units_of_production', 'spread'], ['immediate', 'at_once']]) {
  test(`the undo gives the asset back as it was: ${method}, ${treatment}`, () => {
    const b = setup();
    if (method === 'immediate') b.good(A.setMethodEnabled(b.ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: 'on' }));
    const id = b.asset(2_400_000, method);
    const units = method === 'units_of_production' ? { unitsByAsset: { [id]: 300 } } : {};
    b.run('2026-03', units);
    const row = () => {
      const { updated_at: _u, ...rest } = b.store.db.prepare('SELECT * FROM asset WHERE id = ?').get(id);
      return rest;
    };
    // The basis kept before the first change of the base is a note of what is behind, not a term of its own.
    const was = row();
    const r = b.good(b.refund(id, 600_000, { treatment }));
    b.good(b.undo(id, r.transactionId));
    const now = row();
    assert.deepEqual({ ...now, units_made_before: null, charge_from: null }, { ...was, units_made_before: null, charge_from: null });
    assert.equal(b.undo(id, r.transactionId).ok, false);
    b.balanced();
  });
}

test('the way back keeps its order: a later run first, a later refund first, the purchase last', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  const march = b.run('2026-03');
  const [r1] = [b.good(b.refund(id, 200_000, { treatment: 'at_once' }))];
  const r2 = b.good(b.refund(id, 200_000, { treatment: 'at_once' }));
  const reverseRun = (runId) => A.assetDepreciationRunReverse(b.ctx, { runId, reason: 'Testfall', idempotencyKey: b.key('rr') });
  assert.equal(reverseRun(march).error, 'later_cost_reduction_exists');
  assert.equal(b.undo(id, r1.transactionId).error, 'later_cost_reduction_exists');
  assert.equal(b.undo(id, r1.correctionTransactionId).ok, false);
  const april = b.run('2026-04');
  assert.equal(b.undo(id, r2.transactionId).error, 'depreciation_posted');
  b.good(reverseRun(april));
  b.good(b.undo(id, r2.transactionId));
  const buy = A.assetLedgerGet(b.ctx, { assetId: id }).events.find((t) => t.type === 'acquisition').id;
  assert.equal(b.undo(id, buy).ok, false);
  b.good(b.undo(id, r1.transactionId));
  b.good(reverseRun(march));
  assert.equal(b.get(id).accumulatedDeprRappen, 0);
  b.good(b.undo(id, buy));
  b.balanced();
});

test('the refund never takes the book value below its floor: what goes beyond comes back at once, whoever is asked', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of MONTHS) b.run(m); // 15 of 24 months: 1'500'000 depreciated, 900'000 left
  const r = b.good(b.refund(id, 1_500_000, { date: '2027-04-30', treatment: 'spread' }));
  assert.equal(r.correctedRappen, 600_000);
  assert.equal(b.get(id).netBookValueRappen, 0);
  assert.equal(b.get(id).status, 'fully_depreciated');
  b.balanced();
});

test('a written-off asset: the whole refund is depreciation that never was, so nobody is asked', () => {
  const b = setup();
  const id = b.asset(2_400_000, 'straight_line', { usefulLifeMonths: 3 }, { usefulLifeMonths: 3 });
  for (const m of MONTHS.slice(0, 4)) b.run(m);
  assert.equal(b.get(id).status, 'fully_depreciated');
  const r = b.good(b.refund(id, 600_000));
  assert.deepEqual([r.treatment, r.correctedRappen, r.netBookValueRappen, r.status], ['same', 600_000, 0, 'fully_depreciated']);
});

test('the supplier credit note is the refund: its entry is adopted, once, and voided first', () => {
  const b = setup();
  const vendorId = b.good(createContact(b.ctx, { partyRole: 'vendor', name: 'Erfundene Maschinen AG', idempotencyKey: 'v' })).contact.id;
  const id = b.asset(2_400_000);
  const c = b.good(createVendorCredit(b.ctx, { vendorId, creditDate: '2026-06-15', amountMinor: 600_000, expenseAccountId: b.acc('1500'), taxCode: 'none', idempotencyKey: 'vc' }));
  assert.equal(b.refund(id, undefined, { debitAccountId: undefined, vendorCreditId: c.vendorCreditId }).error, 'invalid_transition');
  b.good(postVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcp' }));
  b.run('2026-03');
  const entries = b.count('journal_entry');
  const take = (over = {}) => b.refund(id, undefined, { date: undefined, debitAccountId: undefined, vendorCreditId: c.vendorCreditId, treatment: 'spread', ...over });
  assert.equal(take({ amountRappen: 700_000 }).error, 'amount_exceeds_credit_line');
  const part = b.good(take({ amountRappen: 200_000 }));
  const rest = b.good(take());
  assert.equal(rest.refundRappen, 400_000);
  assert.equal(b.count('journal_entry'), entries, 'the credit note is the one booking');
  assert.equal(take().error, 'credit_already_used');
  b.balanced();
  assert.equal(b.undo(id, rest.transactionId).error, 'adopted_from_credit');
  b.good(voidVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcv' }));
  const stuck = A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-06-30', amountRappen: 1, debitAccountId: b.acc('1020') });
  assert.equal(stuck.ok, false, 'the register does not build on a refund whose booking is gone');
  b.good(b.undo(id, rest.transactionId));
  b.good(b.undo(id, part.transactionId));
  assert.equal(b.get(id).acquisitionCostRappen, 2_400_000);
  b.balanced();
});

test('refusals write nothing', () => {
  const b = setup();
  const id = b.asset(2_400_000, 'straight_line', { residualValueRappen: 100_000 });
  const rows = b.count('asset_transaction');
  for (const [over, error, amount = 100] of [
    [{}, 'below_residual', 2_350_000],
    [{}, 'exceeds_cost', 2_500_000],
    [{}, 'invalid_input', 0],
    [{ date: '2026-02-30' }, 'invalid_input'],
    [{ date: '2026-02-01' }, 'invalid_input'],
    [{ debitAccountId: undefined }, 'invalid_debit_account'],
    [{ debitAccountId: b.acc('6800') }, 'invalid_debit_account'],
    [{ debitAccountId: b.acc('1500') }, 'invalid_debit_account'],
    [{ correctionAccountId: b.acc('1020') }, 'invalid_account_type'],
    [{ refundOf: 'atxn_nope' }, 'invalid_reference'],
    [{ vendorCreditId: 'vc_nope' }, 'not_found'],
  ]) assert.equal(b.refund(id, amount, over).error, error, JSON.stringify(over));
  assert.equal(b.count('asset_transaction'), rows);
});

test('a company sees neither the asset nor the refunds of another', () => {
  const other = setup();
  const theirs = other.asset(2_400_000);
  other.run('2026-03');
  const r = other.good(other.refund(theirs, 600_000, { treatment: 'at_once' }));
  const mine = setup({ store: other.store, ids: other.ids });
  assert.equal(mine.refund(theirs, 100).error, 'not_found');
  assert.equal(A.assetReduceCostPreview(mine.ctx, { assetId: theirs, date: '2026-06-30', amountRappen: 100, debitAccountId: mine.acc('1020') }).error, 'not_found');
  assert.equal(mine.undo(theirs, r.transactionId).ok, false);
  const own = mine.asset(2_400_000);
  assert.equal(mine.refund(own, 100, { refundOf: other.store.db.prepare("SELECT id FROM asset_transaction WHERE asset_id = ? AND type = 'acquisition'").get(theirs).id }).error, 'invalid_reference');
  assert.equal(mine.refund(own, 100, { debitAccountId: other.acc('1020') }).ok, false);
  mine.good(mine.refund(own, 600_000));
  assert.equal(mine.get(own).acquisitionCostRappen, 1_800_000);
});

test('a draft run made before the refund is not posted over it', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  const draft = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026-03', idempotencyKey: 'd' })).run.id;
  b.good(b.refund(id, 600_000));
  const post = A.assetDepreciationRunPost(b.ctx, { runId: draft, idempotencyKey: 'dp' });
  if (post.ok) assert.equal(b.get(id).accumulatedDeprRappen, 150_000);
  else assert.match(post.error, /run|draft|stale|changed/);
});

test('an agent that proposes the refund is told to ask first; once the company has settled it, a person approves the card', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const mcp = (name, args) => JSON.parse(callTool(deps, name, { workspaceId, ...args }).content[0].text);
  const person = (name, input) => {
    const r = getAction(name).run({ ...deps, actor: 'studio' }, { workspaceId, ...input });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600));
    return r;
  };
  const cat = person('asset_category_create', { code: 'M', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 24, glAssetAccountId: accId('1500'), glAccumDeprAccountId: accId('1510'), glDeprExpenseAccountId: accId('6800'), idempotencyKey: 'c' });
  const assetId = person('asset_create', { categoryId: cat.category.id, name: 'Drehbank', acquisitionDate: '2026-02-10', acquisitionCostRappen: 2_400_000, idempotencyKey: 'a' }).asset.id;
  person('asset_acquire', { assetId, date: '2026-02-10', acquisitionCostRappen: 2_400_000, creditAccountId: accId('1020'), idempotencyKey: 'q' });
  person('asset_depreciation_run_post', { runId: person('asset_depreciation_run_create', { period: '2026-03', idempotencyKey: 'r' }).run.id, idempotencyKey: 'p' });
  const input = { assetId, date: '2026-04-02', amountRappen: 600_000, debitAccountId: accId('1020') };
  const propose = (key, over = {}) => {
    const seen = mcp('asset_reduce_cost_preview', { ...input, ...over });
    return mcp('asset_reduce_cost', { ...input, ...over, expectPreviewSha256: seen.previewSha256, idempotencyKey: key });
  };
  for (const [key, over] of [['k1', {}], ['k2', { treatment: 'at_once' }]]) {
    const answer = propose(key, over);
    assert.deepEqual([answer.error, answer.reason], ['person_only', 'refund_treatment_needed']);
    assert.equal(answer.atOnce.correctedRappen, 50_000);
  }
  assert.equal(person('list_drafted_actions', {}).actions.length, 0, 'no card that hides the question');
  person('settings_set', { key: 'assets.refund_depreciation', value: 'at_once', idempotencyKey: 's' });
  const card = propose('k3');
  assert.equal(card.drafted, true, JSON.stringify(card).slice(0, 400));
  assert.equal(person('approve_drafted_action', { actionId: card.actionId }).result.correctedRappen, 50_000);
});

// --- The findings of the first independent check (25.12.2026) ------------------------------------------------------------

const lastRow = (b, id, type) => b.store.db.prepare('SELECT id FROM asset_transaction WHERE asset_id = ? AND type = ? ORDER BY rowid DESC LIMIT 1').get(id, type).id;

test('a split divides what a refund took back of the year, and its undo joins it again', () => {
  const b = setup();
  b.set('assets.split', true);
  const [split, whole] = [b.asset(2_400_000, 'declining_balance'), b.asset(2_400_000, 'declining_balance')];
  for (const m of MONTHS.slice(0, 7)) b.run(m);
  for (const id of [split, whole]) b.good(b.refund(id, 600_000, { date: '2026-09-30', treatment: 'at_once' }));
  const before = rowOf(b, split).year_shift_rappen;
  assert.ok(before > 0);
  const part = splitOff(b, split, 600_000, '2026-09-30');
  assert.equal(rowOf(b, part).year_shift_rappen, Math.round(before / 3));
  assert.equal(rowOf(b, split).year_shift_rappen + rowOf(b, part).year_shift_rappen, before);
  b.good(b.undo(split, lastRow(b, split, 'split_out')));
  assert.equal(rowOf(b, split).year_shift_rappen, before);
  b.run('2026-10');
  assert.equal(b.get(split).accumulatedDeprRappen, b.get(whole).accumulatedDeprRappen);
  b.balanced();
});

test('a second refund on both halves of a split asset, degressive, in the same year: as if it had cost less from the start', () => {
  const b = setup();
  b.set('assets.split', true);
  const [dear, cheap] = [b.asset(2_400_000, 'declining_balance'), b.asset(1_200_000, 'declining_balance')];
  for (const m of MONTHS.slice(0, 7)) b.run(m);
  b.good(b.refund(dear, 800_000, { date: '2026-09-30', treatment: 'at_once' }));
  const part = splitOff(b, dear, 800_000, '2026-09-30');
  for (const id of [dear, part]) b.good(b.refund(id, 200_000, { date: '2026-09-30', treatment: 'at_once' }));
  for (const m of [null, '2026-10', '2026-11', '2026-12', '2027-01']) {
    if (m !== null) b.run(m);
    for (const id of [dear, part]) near(b.get(id).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen / 2, 5, String(m));
  }
  b.balanced();
});

test('an extra depreciation stays whole, on the asset, on both halves of a split and after a correction before the first charge', () => {
  const b = setup();
  for (const k of ['assets.split', 'assets.extra_depreciation', 'assets.method_change']) b.set(k, true);
  const [split, whole, cheap] = [b.asset(2_400_000), b.asset(2_400_000), b.asset(2_000_000)];
  for (const m of MONTHS.slice(0, 3)) b.run(m); // 4 of 24 months
  for (const id of [split, whole, cheap]) extra(b, id, 1_000_000, '2026-05-31');
  const part = splitOff(b, split, 1_200_000, '2026-05-31');
  for (const id of [split, part]) assert.equal(b.good(b.refund(id, 200_000, { date: '2026-05-31', treatment: 'at_once' })).correctedRappen, 33_333);
  assert.equal(b.good(b.refund(whole, 400_000, { date: '2026-05-31', treatment: 'at_once' })).correctedRappen, 66_667);
  near(b.get(whole).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 1, 'as the cheap one');
  b.balanced();

  const c = setup();
  for (const k of ['assets.extra_depreciation', 'assets.method_change']) c.set(k, true);
  const [dear, less] = [c.asset(2_400_000), c.asset(1_800_000)];
  for (const id of [dear, less]) c.good(A.assetMethodChange(c.ctx, { assetId: id, effectivePeriod: '2026-02', usefulLifeMonths: 40, reason: 'Testfall', idempotencyKey: c.key('mc') }));
  c.run('2026-02');
  for (const id of [dear, less]) extra(c, id, 900_000, '2026-02-28');
  for (const m of MONTHS.slice(0, 6)) c.run(m);
  c.good(c.refund(dear, 600_000, { date: '2026-08-31', treatment: 'at_once' }));
  near(c.get(dear).accumulatedDeprRappen, c.get(less).accumulatedDeprRappen, 1, 'a life corrected before the first charge');
});

test('at once after a refund that was spread takes the share of what was left', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.run('2026-03'); // 2 months at 1'000.00
  b.good(b.refund(id, 300_000, { treatment: 'spread' }));
  b.run('2026-05'); // 2 of 22 months of what is left
  // 3'000.00 of 24'000.00 is 250.00 for two months; the rest of it, 2'750.00, then went over 22 months: 250.00 for two more.
  assert.equal(b.good(b.refund(id, 300_000, { treatment: 'at_once' })).correctedRappen, 50_000);
  b.balanced();
});

test('by output: spread goes over the units left', () => {
  const b = setup();
  const id = b.asset(2_400_000, 'units_of_production');
  b.run('2026-03', { unitsByAsset: { [id]: 2_000 } });
  b.good(b.refund(id, 600_000, { treatment: 'spread' })); // 18'000.00 less 4'800.00 over 8'000 units
  b.run('2026-04', { unitsByAsset: { [id]: 800 } });
  assert.equal(b.get(id).accumulatedDeprRappen, 480_000 + 132_000);
  b.balanced();
});

test('each cost event gives back at most what it cost, less what it gave back before', () => {
  const b = setup();
  const id = b.asset(1_200_000);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-04-01', amountRappen: 300_000, creditAccountId: b.acc('1020'), idempotencyKey: 'cap' }));
  const addition = lastRow(b, id, 'additional_capitalisation');
  b.good(b.refund(id, 200_000, { refundOf: addition }));
  const no = b.refund(id, 100_001, { refundOf: addition });
  assert.deepEqual([no.error, no.refundedRappen], ['exceeds_cost', 200_000]);
  b.good(b.refund(id, 100_000, { refundOf: addition }));
});

test('the correction books on the cost centre the depreciation went to, and not into a closed month', () => {
  const b = setup();
  const centre = b.good(createCostCenter(b.ctx, { code: 'WERK', name: 'Werkstatt', idempotencyKey: 'cc' })).costCenterId;
  const id = b.asset(2_400_000, 'straight_line', { costCenterId: centre });
  b.run('2026-03');
  const r = b.good(b.refund(id, 600_000, { treatment: 'at_once' }));
  const on = (entryId) => b.store.db.prepare("SELECT l.* FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '6800'").get(entryId);
  const line = on(r.correctionEntryId);
  const run = on(b.store.db.prepare("SELECT journal_entry_id AS e FROM asset_transaction WHERE asset_id = ? AND type = 'depreciation'").get(id).e);
  const centreColumns = Object.keys(line).filter((k) => /cost_cent/.test(k));
  assert.ok(centreColumns.length > 0 && centreColumns.some((k) => line[k] !== null));
  for (const k of centreColumns) assert.equal(line[k], run[k], k);

  b.good(lockPeriod(b.ctx, { period: '2026-06', kind: 'hard', reason: 'Testfall', idempotencyKey: 'l' }));
  const [entries, rows] = [b.count('journal_entry'), b.count('asset_transaction')];
  assert.match(b.refund(id, 1_000, { treatment: 'at_once' }).error, /period|locked/);
  assert.deepEqual([b.count('journal_entry'), b.count('asset_transaction')], [entries, rows]);
});

test('the undo gives back a corrected life, and refuses once the terms were changed again', () => {
  const b = setup();
  b.set('assets.method_change', true);
  const id = b.asset(2_400_000);
  b.run('2026-03');
  const change = (effectivePeriod, usefulLifeMonths) => b.good(A.assetMethodChange(b.ctx, { assetId: id, effectivePeriod, usefulLifeMonths, reason: 'Testfall', idempotencyKey: b.key('mc') }));
  change('2026-04', 36);
  const lifeFrom = rowOf(b, id).life_from;
  assert.notEqual(lifeFrom, null);
  const r = b.good(b.refund(id, 600_000, { treatment: 'spread' }));
  b.good(b.undo(id, r.transactionId));
  assert.equal(rowOf(b, id).life_from, lifeFrom);
  const again = b.good(b.refund(id, 600_000, { treatment: 'spread' }));
  change('2026-04', 48);
  assert.equal(b.undo(id, again.transactionId).error, 'later_change_exists');
});

test('a run posted while the undo waits for the write lock stops it', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.run('2026-03');
  const r = b.good(b.refund(id, 600_000, { treatment: 'at_once' }));
  const remember = b.store.rememberIdempotent.bind(b.store);
  let first = true;
  b.store.rememberIdempotent = (ws, key, verb, body) => {
    if (verb === 'asset_transaction_reverse' && first) {
      first = false;
      b.run('2026-04');
    }
    return remember(ws, key, verb, body);
  };
  assert.equal(b.undo(id, r.transactionId).error, 'depreciation_posted');
  assert.equal(b.get(id).acquisitionCostRappen, 1_800_000);
});

test('the input tax: what the credit note booked is what the asset gives back, and an edit in between stays', () => {
  for (const [method, taken] of [['effektiv', 8_100], ['saldo', 0]]) {
    const b = setup();
    seedTaxCodes(b.ctx);
    b.store.db.prepare("UPDATE workspace SET vat_method = ?, vat_accounting = 'soll' WHERE id = ?").run(method, b.workspaceId);
    const vendorId = b.good(createContact(b.ctx, { partyRole: 'vendor', name: 'Erfundene Maschinen AG', idempotencyKey: 'v' })).contact.id;
    const id = b.asset(2_400_000, 'straight_line', { inputTaxRappen: 194_400 });
    const c = b.good(createVendorCredit(b.ctx, { vendorId, creditDate: '2026-06-15', amountMinor: 108_100, expenseAccountId: b.acc('1500'), taxCode: 'VST-I', idempotencyKey: 'vc' }));
    b.good(postVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcp' }));
    const r = b.good(b.refund(id, undefined, { date: undefined, debitAccountId: undefined, vendorCreditId: c.vendorCreditId }));
    assert.equal(r.inputTaxRappen, taken, method);
    assert.equal(b.get(id).inputTaxRappen, 194_400 - taken, method);
    b.good(A.updateAsset(b.ctx, { assetId: id, patch: { inputTaxRappen: 150_000 }, idempotencyKey: 'edit' }));
    b.good(voidVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcv' }));
    b.good(b.undo(id, r.transactionId));
    assert.equal(b.get(id).inputTaxRappen, 150_000 + taken, method);
  }
});

for (const [method, treatment] of [['straight_line', 'at_once'], ['straight_line', 'spread'], ['declining_balance', 'at_once']]) {
  test(`the year-end check judges every month by the cost it was charged at: ${method}, ${treatment}`, () => {
    const b = setup();
    const id = b.asset(2_400_000, method);
    const check = (year) => evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: `${year}-01-01`, periodEnd: `${year}-12-31`, label: year });
    for (const m of MONTHS.slice(0, 6)) b.run(m);
    b.good(b.refund(id, 600_000, { date: '2026-08-31', treatment }));
    for (const m of MONTHS.slice(6)) b.run(m);
    for (const year of ['2026', '2027']) {
      const r = check(year);
      assert.equal(r.result, 'pass', `${year}: ${JSON.stringify(r.figures.assets)}`);
      const [a] = r.figures.assets;
      if (treatment === 'at_once') near(a.chargedMinor, a.limitMinor, 12, `${year} charged and allowed`);
    }
  });
}

test('under «ask» neither an agent nor a rule books a refund, with a treatment or without, also where both give the same today', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  const agent = { ...b.ctx, actor: AGENT_ACTOR };
  const input = { assetId: id, date: '2026-06-30', amountRappen: 600_000, debitAccountId: b.acc('1020') };
  assert.equal(A.assetReduceCost(agent, { ...input, treatment: 'at_once', idempotencyKey: 'a1' }).error, 'person_only');
  assert.equal(withinAutomationFire('automation_rule', () => A.assetReduceCost(b.ctx, { ...input, treatment: 'spread', idempotencyKey: 'a2' })).error, 'person_only');
  assert.equal(withinAutomationFire('automation_rule', () => A.assetReduceCost(b.ctx, { ...input, idempotencyKey: 'a3' })).error, 'person_only');
  assert.equal(A.assetReduceCost(agent, { ...input, idempotencyKey: 'a4' }).error, 'person_only');
  assert.equal(b.count('asset_cost_reduction'), 0);
  assert.equal(b.good(A.assetReduceCost(b.ctx, { ...input, idempotencyKey: 'p' })).treatment, 'same');
});

test('an agent never settles the company setting itself, whatever its dial says', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.equal(getAction('set_agent_dial').run({ ...deps, actor: 'studio' }, { workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'd' }).ok, true);
  const answer = JSON.parse(callTool(deps, 'settings_set', { workspaceId, key: 'assets.refund_depreciation', value: 'at_once', idempotencyKey: 's' }).content[0].text);
  assert.deepEqual([answer.drafted, answer.reason], [true, 'person_only']);
  assert.equal(deps.store.db.prepare("SELECT count(*) AS n FROM workspace_setting WHERE key = 'assets.refund_depreciation'").get().n, 0);
});

// --- The findings of the second independent check (25.12.2026) -----------------------------------------------------------


for (const base of ['year_opening', 'book_value']) {
  for (const [pct, residualValueRappen] of [[5000, 600_000], [8000, 100_000]]) {
    test(`Sofortabschreibung ${pct / 100} % with a residual, ${base}: the months after the share charge the whole book value`, () => {
      const b = setup();
      b.good(A.setMethodEnabled(b.ctx, { methodKey: 'immediate', enabled: true, idempotencyKey: 'on' }));
      b.set('assets.immediate_pct_bp', pct);
      if (base !== 'year_opening') b.set('assets.declining_base', base);
      const [dear, cheap] = [2_400_000, 1_800_000].map((cost) => b.asset(cost, 'immediate', { decliningRateBp: 4000, residualValueRappen }));
      for (const m of months('2026-02', 17)) b.run(m);
      b.good(b.refund(dear, 600_000, { date: '2027-06-30', treatment: 'at_once' }));
      near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 8, 'on the day');
      for (const m of months('2027-07', 6)) b.run(m);
      near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 8, 'half a year later');
    });
  }
}

test('the residual counts for no degressive charge, and what reached the floor is charged whole', () => {
  const b = setup();
  const [dear, cheap] = [2_400_000, 1_800_000].map((cost) => b.asset(cost, 'declining_balance', { residualValueRappen: 1_000_000 }));
  for (const m of months('2026-02', 9)) b.run(m);
  b.good(b.refund(dear, 600_000, { date: '2026-10-31', treatment: 'at_once' }));
  near(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen, 5, 'above the residual');

  const c = setup();
  const [high, low] = [2_400_000, 1_800_000].map((cost) => c.asset(cost, 'declining_balance', { residualValueRappen: 1_700_000 }));
  for (const m of months('2026-02', 14)) c.run(m);
  assert.equal(c.get(high).status, 'fully_depreciated');
  c.good(c.refund(high, 600_000, { date: '2027-03-31' }));
  assert.equal(c.get(high).accumulatedDeprRappen, c.get(low).accumulatedDeprRappen);
});

// Each history twice, once for the dear asset and once for one bought at the lower price: the place of a change in the
// history decides which terms counted, never the month something is dated in.
for (const [name, live] of [
  ['a life corrected, then a split dated in the month before', (b, id, cost) => {
    for (const m of months('2026-02', 4)) b.run(m, { assetIds: [id] });
    changeTerms(b, id, '2026-06', { usefulLifeMonths: 36 });
    const part = splitOff(b, id, cost / 2, '2026-05-31');
    for (const x of [id, part]) extra(b, x, 400_000, '2026-06-01');
    for (const m of months('2026-06', 8)) b.run(m, { assetIds: [id, part] });
    return part;
  }],
  ['a split, then only the life of the original corrected in the month it is dated in', (b, id, cost) => {
    for (const m of months('2026-02', 4)) b.run(m, { assetIds: [id] });
    const part = splitOff(b, id, cost / 2, '2026-06-01');
    changeTerms(b, id, '2026-06', { usefulLifeMonths: 36 });
    extra(b, part, 200_000, '2026-06-02');
    for (const m of months('2026-06', 8)) b.run(m, { assetIds: [part] });
    return part;
  }],
  ['a life corrected before the first charge, an extra depreciation booked later and dated earlier, the life corrected again', (b, id) => {
    b.set('assets.pro_rata', 'next_month');
    changeTerms(b, id, '2026-03', { usefulLifeMonths: 30 });
    extra(b, id, 600_000, '2026-02-28');
    for (const m of months('2026-03', 5)) b.run(m, { assetIds: [id] });
    changeTerms(b, id, '2026-08', { usefulLifeMonths: 36 });
    for (const m of months('2026-08', 4)) b.run(m, { assetIds: [id] });
    return id;
  }],
]) {
  test(`at once: ${name}`, () => {
    const accumulated = [2_400_000, 1_800_000].map((cost) => {
      const b = setup();
      all(b);
      const id = live(b, b.asset(cost), cost);
      if (cost === 2_400_000) b.good(b.refund(id, b.get(id).acquisitionCostRappen / 4, { date: '2027-01-31', treatment: 'at_once' }));
      b.balanced();
      return b.get(id).accumulatedDeprRappen;
    });
    near(accumulated[0], accumulated[1], 5, 'as the one bought cheaper');
  });
}

test('by output: a total corrected before the first charge is no correction in use, one after it is', () => {
  for (const early of [true, false]) {
    const accumulated = [2_400_000, 1_800_000].map((cost) => {
      const b = setup();
      all(b);
      const id = b.asset(cost, 'units_of_production');
      const make = (list) => list.forEach((m) => b.run(m, { unitsByAsset: { [id]: 800 } }));
      if (!early) make(['2026-02']);
      changeTerms(b, id, '2026-03', { totalEstimatedUnits: 20_000 });
      extra(b, id, 800_000, '2026-02-28');
      make(months('2026-03', 5));
      if (cost === 2_400_000) b.good(b.refund(id, 600_000, { date: '2026-07-31', treatment: 'at_once' }));
      return b.get(id).accumulatedDeprRappen;
    });
    near(accumulated[0], accumulated[1], 5, early ? 'before' : 'in use');
  }
});

test('a refund dated before months already charged takes their depreciation back at the end of the last of them', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 12)) b.run(m);
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-12-20', amountRappen: 600_000, debitAccountId: b.acc('1020') }));
  assert.equal(p.correctionDate, '2027-01-31');
  assert.equal(p.warnings.find((w) => w.code === 'depreciated_past_refund')?.lastDepreciationPeriod, '2027-01');
  const r = b.good(b.refund(id, 600_000, { date: '2026-12-20', treatment: 'at_once' }));
  const day = (entryId) => b.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(entryId).date;
  assert.deepEqual([day(r.journalEntryId), day(r.correctionEntryId)], ['2026-12-20', '2027-01-31']);
  const rowDate = b.store.db.prepare('SELECT date FROM asset_transaction WHERE id = ?').get(r.correctionTransactionId).date;
  assert.equal(rowDate, '2027-01-31');
  // On the day of the refund nothing later is charged: the correction carries its date.
  const c = setup();
  const other = c.asset(2_400_000);
  for (const m of months('2026-02', 12)) c.run(m);
  const same = c.good(c.refund(other, 600_000, { date: '2027-01-15', treatment: 'at_once' }));
  assert.equal(same.correctionDate, '2027-01-15');
  assert.equal(same.warnings.some((w) => w.code === 'depreciated_past_refund'), false);
});

test('no order of its own calls brings an agent past the question: reversed runs, a split after them, the method changed and back', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  const agent = { ...b.ctx, actor: AGENT_ACTOR };
  const refused = (assetId, when) => {
    const no = A.assetReduceCost(agent, { assetId, date: '2026-09-30', amountRappen: 100_000, debitAccountId: b.acc('1020'), idempotencyKey: b.key('no') });
    assert.deepEqual([no.error, no.settingKey], ['person_only', 'assets.refund_depreciation'], when);
  };
  refused(id, 'nothing charged');
  const run = b.run('2026-03');
  refused(id, 'charged');
  b.good(A.assetDepreciationRunReverse(b.ctx, { runId: run, reason: 'Testfall', idempotencyKey: 'rr' }));
  refused(id, 'reversed');
  const preview = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-09-30', amountRappen: 100_000, debitAccountId: b.acc('1020') }));
  assert.deepEqual(preview.warnings.find((w) => w.code === 'charges_reversed')?.periods, ['2026-03']);
  const part = splitOff(b, id, 1_000_000, '2026-03-31');
  refused(part, 'split after the reversal');
  const ofPart = b.good(A.assetReduceCostPreview(b.ctx, { assetId: part, date: '2026-09-30', amountRappen: 100_000, debitAccountId: b.acc('1020') }));
  assert.deepEqual(ofPart.warnings.find((w) => w.code === 'charges_reversed')?.periods, ['2026-03'], 'told for the part too');
  changeTerms(b, id, '2026-02', { depreciationMethod: 'none' });
  refused(id, 'no method');
  changeTerms(b, id, '2026-08', { depreciationMethod: 'straight_line', usefulLifeMonths: 24 });
  refused(id, 'a method again');
  b.good(b.refund(id, 100_000, { date: '2026-09-30' }));
  refused(id, 'after a person booked one');
  assert.equal(b.count('asset_cost_reduction'), 1);
  for (const setting of ['spread', 'at_once']) {
    b.set('assets.refund_depreciation', setting);
    b.good(A.assetReduceCost(agent, { assetId: part, date: '2026-09-30', amountRappen: 100_000, debitAccountId: b.acc('1020'), idempotencyKey: b.key('yes') }));
  }
});

test('linear, an extra depreciation, a split, a refund on each half: the last months are those of the cheaper one', () => {
  const [dear, cheap] = [2_400_000, 1_200_000].map((cost) => {
    const b = setup();
    all(b);
    const id = b.asset(cost);
    for (const m of months('2026-02', 6)) b.run(m);
    extra(b, id, 150_000, '2026-07-31');
    const part = splitOff(b, id, cost / 2, '2026-07-31');
    for (const m of months('2026-08', 2)) b.run(m);
    const seen = [];
    if (cost === 2_400_000) {
      for (const x of [id, part]) {
        const p = b.good(b.refund(x, 600_000, { date: '2026-09-30', treatment: 'at_once' }));
        seen.push(p.atOnce.lastPeriod);
      }
    }
    const ends = months('2026-10', 15).map((m) => {
      b.run(m);
      return [id, part].map((x) => b.get(x).accumulatedDeprRappen);
    });
    if (seen.length > 0) for (const x of [id, part]) assert.equal(rowOf(b, x).last_depreciation_period, seen[0], 'the preview named the last month');
    b.balanced();
    return ends;
  });
  dear.forEach((pair, i) => pair.forEach((v, k) => near(v, cheap[i][k], 4, `month ${i}, half ${k}`)));
});

test('the year-end check after a spread refund and an addition: no false alarm, and a charge above it is still seen', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 6)) b.run(m);
  b.good(b.refund(id, 100_000, { date: '2026-07-31', treatment: 'spread' }));
  for (const m of months('2026-08', 5)) b.run(m);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-12-31', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: 'cap' }));
  for (const m of months('2027-01', 6)) b.run(m);
  const check = () => evaluateValidation(b.ctx, 'depreciation_within_limit', { periodStart: '2027-01-01', periodEnd: '2027-12-31', label: '2027' });
  assert.equal(check().result, 'pass', JSON.stringify(check().figures.assets));
  b.store.db.exec('DROP TRIGGER IF EXISTS asset_depreciation_line_no_update');
  for (const t of b.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_depreciation_line'").all()) b.store.db.exec(`DROP TRIGGER ${t.name}`);
  b.store.db.prepare("UPDATE asset_depreciation_line SET amount_rappen = amount_rappen * 2, month_amounts = NULL WHERE run_id = (SELECT id FROM asset_depreciation_run WHERE period = '2027-03')").run();
  assert.equal(check().result, 'fail');
});

test('a refund on a part goes back to the event that gave the cost, by the amount it still held', () => {
  const [dear, cheap] = [[1_800_000, 600_000], [1_350_000, 450_000]].map(([cost, added]) => {
    const b = setup();
    all(b);
    const id = b.asset(cost, 'declining_balance');
    for (const m of months('2026-02', 5)) b.run(m);
    b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-07-01', amountRappen: added, creditAccountId: b.acc('1020'), idempotencyKey: 'cap' }));
    for (const m of months('2026-07', 3)) b.run(m);
    const part = splitOff(b, id, (cost + added) / 2, '2026-09-30');
    for (const m of months('2026-10', 2)) b.run(m);
    if (cost === 1_800_000) b.good(b.refund(part, 300_000, { date: '2026-11-30', treatment: 'at_once' }));
    return b.get(part).accumulatedDeprRappen;
  });
  near(dear, cheap, 400, 'share of both events');
});

test('an addition that was taken back is no event to refund', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-04-01', amountRappen: 300_000, creditAccountId: b.acc('1020'), idempotencyKey: 'cap' }));
  const addition = lastRow(b, id, 'additional_capitalisation');
  b.good(b.undo(id, addition));
  assert.equal(b.refund(id, 100_000, { refundOf: addition }).error, 'invalid_reference');
});

test('at once never leaves the book value below its floor either', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  b.run('2026-03'); // 2 of 24 months
  extra(b, id, 1_500_000, '2026-03-31'); // 7'000.00 left
  const r = b.good(b.refund(id, 1_200_000, { treatment: 'at_once' })); // the refund caused 1'000.00, the floor asks 5'000.00
  assert.deepEqual([r.correctedRappen, r.netBookValueRappen, r.status], [500_000, 0, 'fully_depreciated']);
});

// --- The places no test noticed a change of, third independent check (25.12.2026) ----------------------------------------

test('the refund of an asset taken over carries its share of the depreciation it came with', () => {
  const b = setup();
  const c = b.good(A.createAssetCategory(b.ctx, { code: 'ALT', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 24, glAssetAccountId: b.acc('1500'), glAccumDeprAccountId: b.acc('1510'), glDeprExpenseAccountId: b.acc('6800'), idempotencyKey: 'c' })).category;
  const [dear, cheap] = [[2_400_000, 600_000], [1_800_000, 450_000]].map(([costRappen, accumulatedDeprRappen], i) => {
    const id = b.good(A.createAsset(b.ctx, { categoryId: c.id, name: `Fräse ${i}`, acquisitionDate: '2025-07-01', acquisitionCostRappen: costRappen, idempotencyKey: b.key('a') })).asset.id;
    b.good(A.assetOpeningBalance(b.ctx, { assetId: id, date: '2026-01-01', costRappen, accumulatedDeprRappen, offsetAccountId: b.acc('2979'), idempotencyKey: b.key('o') }));
    return id;
  });
  for (const m of months('2026-01', 4)) b.run(m);
  // Six months before the takeover (1'500.00) and four since (1'000.00).
  assert.equal(b.good(b.refund(dear, 600_000, { date: '2026-04-30', treatment: 'at_once' })).correctedRappen, 250_000);
  assert.equal(b.get(dear).accumulatedDeprRappen, b.get(cheap).accumulatedDeprRappen);
});

test('three splits in a row with an extra depreciation: every part refunded at once ends when a cheaper one does', () => {
  const [dear, cheap] = [2_400_000, 1_200_000].map((cost) => {
    const b = setup();
    all(b);
    b.set('assets.pro_rata', 'actual_days');
    const ids = [b.asset(cost)];
    b.run('2026-02');
    b.run('2026-03');
    extra(b, ids[0], 110_000, '2026-03-31');
    ids.push(splitOff(b, ids[0], cost / 2, '2026-03-31'));
    b.run('2026-04');
    ids.push(splitOff(b, ids[1], cost / 4, '2026-04-30'));
    b.run('2026-05');
    ids.push(splitOff(b, ids[2], cost / 8, '2026-05-31'));
    b.run('2026-06');
    if (cost === 2_400_000) for (const id of ids) b.good(b.refund(id, b.get(id).acquisitionCostRappen / 2, { date: '2026-06-30', treatment: 'at_once' }));
    return months('2026-07', 20).map((m) => {
      b.run(m);
      return ids.map((id) => b.get(id).accumulatedDeprRappen);
    });
  });
  dear.forEach((row, i) => row.forEach((v, k) => near(v, cheap[i][k], 4, `month ${i}, part ${k}`)));
});

test('while the credit note behind a refund is voided, neither a run nor a sale builds on the asset', () => {
  const b = setup();
  const vendorId = b.good(createContact(b.ctx, { partyRole: 'vendor', name: 'Erfundene Maschinen AG', idempotencyKey: 'v' })).contact.id;
  const id = b.asset(2_400_000);
  const c = b.good(createVendorCredit(b.ctx, { vendorId, creditDate: '2026-06-15', amountMinor: 600_000, expenseAccountId: b.acc('1500'), taxCode: 'none', idempotencyKey: 'vc' }));
  b.good(postVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcp' }));
  const take = (over) => b.refund(id, undefined, { debitAccountId: undefined, vendorCreditId: c.vendorCreditId, ...over });
  assert.deepEqual([take({ date: '2026-06-14' }).reason, take({ date: '2026-06-14' }).from], ['before_the_credit_note', '2026-06-15']);
  const r = b.good(take({ date: '2026-06-20' }));
  b.good(voidVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcv' }));
  const run = b.good(A.assetDepreciationRunCreate(b.ctx, { period: '2026-07', idempotencyKey: 'c' }));
  assert.equal(run.run, null, 'nothing to charge');
  const sale = A.assetDispose(b.ctx, { assetId: id, disposalDate: '2026-07-15', proceedsRappen: 1_000_000, proceedsAccountId: b.acc('1020'), gainLossAccountId: b.acc('6900'), idempotencyKey: 'd' });
  assert.equal(sale.error, 'asset_posting_reversed');
  b.good(b.undo(id, r.transactionId));
  assert.ok(b.run('2026-07'));
});

test('a credit note from before the purchase is no refund of it', () => {
  const b = setup();
  const vendorId = b.good(createContact(b.ctx, { partyRole: 'vendor', name: 'Erfundene Maschinen AG', idempotencyKey: 'v' })).contact.id;
  const id = b.asset(2_400_000);
  const c = b.good(createVendorCredit(b.ctx, { vendorId, creditDate: '2026-02-01', amountMinor: 600_000, expenseAccountId: b.acc('1500'), taxCode: 'none', idempotencyKey: 'vc' }));
  b.good(postVendorCredit(b.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'vcp' }));
  const no = b.refund(id, undefined, { date: '2026-06-30', debitAccountId: undefined, vendorCreditId: c.vendorCreditId });
  assert.deepEqual([no.error, no.field, no.reason], ['invalid_input', 'vendorCreditId', 'before_the_cost_event']);
});

test('neither entry of a refund is reversed on its own, and the Anlagespiegel shows both in their columns', () => {
  const b = setup();
  const id = b.asset(2_400_000);
  for (const m of months('2026-02', 6)) b.run(m);
  const report = () => b.good(assetScheduleReport(b.ctx, { year: '2026' })).total;
  const before = report();
  const r = b.good(b.refund(id, 600_000, { date: '2026-07-31', treatment: 'at_once' }));
  for (const entryId of [r.journalEntryId, r.correctionEntryId]) assert.equal(reverseEntry(b.ctx, { entryId, idempotencyKey: b.key('raw') }).error, 'owned_by');
  const after = report();
  const moved = Object.fromEntries(Object.keys(before).filter((k) => typeof before[k] === 'number' && before[k] !== after[k]).map((k) => [k, after[k] - before[k]]));
  assert.deepEqual(moved, {
    additionsRappen: -600_000, closingCostRappen: -600_000, plannedDepreciationRappen: -150_000, depreciationRappen: -150_000, closingAccumRappen: -150_000, closingNbvRappen: -450_000,
  });
});

test('an extra depreciation is not taken back under a refund that already took part of it', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  b.run('2026-02');
  const x = extra(b, id, 2_200_000, '2026-02-28');
  b.good(b.refund(id, 600_000, { date: '2026-03-31', treatment: 'at_once' }));
  const xid = x.transactionId ?? b.store.db.prepare("SELECT id FROM asset_transaction WHERE type = 'extra_depreciation'").get().id;
  assert.equal(b.undo(id, xid).error, 'later_cost_reduction_exists');
});

test('taken over with depreciation and a residual value: a degressive one had used up its share of the whole cost', () => {
  for (const [method, right] of [['declining_balance', 75_000], ['straight_line', 83_333]]) {
    const b = setup();
    const id = b.asset(2_400_000, method, { residualValueRappen: 240_000, acquisitionDate: '2024-07-01' }, {}, 600_000);
    const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-01-31', amountRappen: 300_000, debitAccountId: b.acc('1020') }));
    near(p.atOnce.correctedRappen, right, 1, method);
  }
});

test('charged down to the floor, then an addition: the first cost is used up whole', () => {
  const b = setup();
  all(b);
  const id = b.asset(2_400_000);
  b.run('2026-02');
  extra(b, id, 2_200_000, '2026-02-28');
  b.run('2026-03');
  assert.equal(rowOf(b, id).net_book_value_rappen, 0);
  b.good(A.assetAddCapitalisation(b.ctx, { assetId: id, date: '2026-04-30', amountRappen: 600_000, creditAccountId: b.acc('1020'), idempotencyKey: b.key('c') }));
  const event = b.store.db.prepare("SELECT id FROM asset_transaction WHERE type = 'acquisition'").get().id;
  const p = b.good(A.assetReduceCostPreview(b.ctx, { assetId: id, date: '2026-04-30', refundOf: event, amountRappen: 300_000, debitAccountId: b.acc('1020') }));
  assert.equal(p.atOnce.correctedRappen, 300_000);
});
