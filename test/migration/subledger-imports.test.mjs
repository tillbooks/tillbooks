/**
 * G09 `inventory` and `fixed_assets` (owner 02.12.2026): the sub-ledger opening classes. THE MONEY PATH.
 * Every item, asset, quantity and figure below is synthetic, invented for this file.
 *
 * The invariants (drafted by the capability author; a NON-AUTHOR critic must confirm each bites):
 *   I1 NOTHING POSTS: a committed stock or asset step adds no journal entry; the GL half is A04's one entry.
 *   I2 ZERO TOLERANCE: a sub-ledger one Rappen off the A04 control-account line refuses the commit
 *      (`check_failed`, reason stock_value_mismatch / asset_value_mismatch) and writes nothing.
 *   I3 IDEMPOTENT ON ROWS: the same key replays; a second plan over the same file creates nothing.
 *   I4 THE TRIAL IS DISCARDED: preview, trial load and check leave no sub-ledger row behind.
 *   I5 §H-TENANT: another workspace's items and assets neither match nor move.
 * Plus: item_unmapped, needs_opening_balance, rollback by compensating rows (re-commit does not double),
 * and asset_transaction_reverse refusing a migrated opening.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { grantRealBackup } from './backup-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { postEntryInternalChecked } from '../../dist/core/ledger/innerPosting.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};
const count = (deps, wid, table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(wid).n;

function ws(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Lager Test AG', `${seed}-ws`);
  return { deps, wid: workspaceId };
}

function item(deps, wid, sku, name) {
  return must(
    call(deps, 'create_item', { workspaceId: wid, name, sku, kind: 'product', trackStock: true, defaultUnitPriceMinor: 900, idempotencyKey: `item-${sku}` }),
    'create_item',
  );
}

function category(deps, wid, code) {
  const acc = (n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(wid, n).id;
  return must(
    call(deps, 'asset_category_create', {
      workspaceId: wid,
      code,
      name: code,
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'),
      glAccumDeprAccountId: acc('1510'),
      glDeprExpenseAccountId: acc('6800'),
      idempotencyKey: `cat-${code}`,
    }),
    'asset_category_create',
  );
}

/** A04's opening entry, set directly (the opening-balance step is another agent's). */
function opening(deps, wid, lines, key = 'ob') {
  return must(call(deps, 'set_opening_balances', { workspaceId: wid, asOf: '2026-01-01', lines, idempotencyKey: key }), 'set_opening_balances');
}

function seedStep(deps, wid, seed, dataClass, csv) {
  const up = must(
    call(deps, 'files_upload', { workspaceId: wid, title: `Bestand ${seed}`, filename: `${seed}.csv`, mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: `${seed}-up` }),
    'files_upload',
  );
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: `${seed}-plan` }), 'plan').planId;
  const discovered = must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass, include: true }], idempotencyKey: `${seed}-scope` }), 'scope');
  return { planId, stepId: scope.steps[0].stepId, discovered };
}

const trial = (deps, wid, s, key) => must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key }), 'trial');

/** The money-path commit: the first call stages, then approval bound to the check hash and a backup. */
function commitGated(deps, wid, s, key) {
  const first = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key });
  if (first.ok !== true || first.staged !== true) return first;
  grantRealBackup(deps, s.planId);
  must(call({ ...deps, actor: 'studio' }, 'migration_record_approval', { workspaceId: wid, planId: s.planId, stepId: s.stepId, checkHash: first.checkHash, idempotencyKey: `${key}-appr` }), 'approval');
  return call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key });
}

const STOCK_CSV = 'Artikelnummer,Menge,Einstandspreis,Lagerwert\nSCR-1,100,2.50,\nMUT-1,30,,120.00\n';
// 100 x 2.50 = 250.00 plus a line value of 120.00 = 370.00 = 37000 Rappen.
const STOCK_TOTAL = 37000;

const ASSET_CSV =
  'Nr,Bezeichnung,Kategorie,Anschaffungsdatum,Anschaffungswert,Kumulierte Abschreibung\n' +
  'MIG-1,Fräsmaschine,MASCH,2022-04-01,48000.00,19200.00\n' +
  'MIG-2,Kopierer,MASCH,2020-02-15,5000.00,5000.00\n';
const ASSET_COST = 5_300_000;
const ASSET_ACCUM = 2_420_000;

const subledgerRows = (deps, wid) => ({
  stock: count(deps, wid, 'stock_movement'),
  asset: count(deps, wid, 'asset'),
  atxn: count(deps, wid, 'asset_transaction'),
  journal: count(deps, wid, 'journal_entry'),
});

const onHand = (deps, wid, sku) =>
  deps.store.db
    .prepare('SELECT COALESCE(SUM(m.qty), 0) AS q FROM stock_movement m JOIN item i ON i.id = m.item_id AND i.workspace_id = m.workspace_id WHERE m.workspace_id = ? AND i.item_sku = ?')
    .get(wid, sku).q;

// --- inventory -----------------------------------------------------------------------------------

test('inventory: discovery narrows the file to the class; the commit posts NOTHING (I1) and the trial left nothing behind (I4)', () => {
  const { deps, wid } = ws('st1');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  opening(deps, wid, [
    { account: '1200', debitMinor: STOCK_TOTAL, creditMinor: 0 },
    { account: '2800', debitMinor: 0, creditMinor: STOCK_TOTAL },
  ]);
  const s = seedStep(deps, wid, 'st1', 'inventory', STOCK_CSV);
  assert.ok(JSON.stringify(s.discovered).includes('inventory'), 'discovery must tag the file inventory');

  const before = subledgerRows(deps, wid);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
  assert.deepEqual([preview.willCreate, preview.errors], [2, []]);
  trial(deps, wid, s, 'st1-trial');
  const checked = must(call(deps, 'migration_check_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, against: 'testmandant', idempotencyKey: 'st1-check' }), 'check');
  const stock = checked.controls.filter((c) => c.kind === 'stock_control');
  assert.equal(stock.length, 1, JSON.stringify(checked.controls));
  assert.equal(stock[0].status, 'passed', JSON.stringify(stock[0]));
  assert.deepEqual(subledgerRows(deps, wid), before, 'I4: preview, trial and check must leave no sub-ledger or GL row');

  const res = commitGated(deps, wid, s, 'st1-commit');
  must(res, 'commit');
  assert.equal(res.created.length, 2);
  const after = subledgerRows(deps, wid);
  assert.equal(after.journal, before.journal, 'I1: a migrated stock row must post nothing');
  assert.equal(after.stock, before.stock + 2);
  assert.equal(onHand(deps, wid, 'SCR-1'), 100);
  const rec = must(call(deps, 'inventory_reconciliation_report', { workspaceId: wid, asOf: '2026-01-01' }), 'reconciliation');
  assert.ok(rec.accounts.every((a) => a.deltaRappen === 0), JSON.stringify(rec.accounts));
});

test('inventory: one Rappen off the A04 stock line refuses the commit and writes nothing (I2)', () => {
  const { deps, wid } = ws('st2');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  opening(deps, wid, [
    { account: '1200', debitMinor: STOCK_TOTAL + 1, creditMinor: 0 },
    { account: '2800', debitMinor: 0, creditMinor: STOCK_TOTAL + 1 },
  ]);
  const s = seedStep(deps, wid, 'st2', 'inventory', STOCK_CSV);
  trial(deps, wid, s, 'st2-trial');
  const before = subledgerRows(deps, wid);
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'st2-commit' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'check_failed');
  assert.equal(refused.kind, 'stock_control');
  assert.equal(refused.reason, 'stock_value_mismatch');
  assert.deepEqual(subledgerRows(deps, wid), before, 'a refused commit must write nothing');
});

test('inventory: same key replays, a second plan creates nothing (I3); rollback compensates and a re-commit does not double', () => {
  const { deps, wid } = ws('st3');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  opening(deps, wid, [
    { account: '1200', debitMinor: STOCK_TOTAL, creditMinor: 0 },
    { account: '2800', debitMinor: 0, creditMinor: STOCK_TOTAL },
  ]);
  const s = seedStep(deps, wid, 'st3', 'inventory', STOCK_CSV);
  trial(deps, wid, s, 'st3-trial');
  must(commitGated(deps, wid, s, 'st3-commit'), 'commit');
  const once = count(deps, wid, 'stock_movement');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'st3-commit' }), 'replay');
  assert.equal(count(deps, wid, 'stock_movement'), once, 'a same-key replay moved stock');

  const s2 = seedStep(deps, wid, 'st3b', 'inventory', STOCK_CSV);
  const p2 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId }), 'preview 2');
  assert.deepEqual([p2.willCreate, p2.willSkip], [0, 2]);
  trial(deps, wid, s2, 'st3b-trial');
  const again = must(commitGated(deps, wid, s2, 'st3b-commit'), 'recommit');
  assert.deepEqual([again.created.length, again.skipped.length], [0, 2]);
  assert.equal(count(deps, wid, 'stock_movement'), once, 'a second plan over the same file moved stock');

  // Rollback: compensating rows, nothing posted, on-hand back to zero.
  const journal = count(deps, wid, 'journal_entry');
  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'st3-rb' }), 'rollback');
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'a sub-ledger rollback posts nothing');
  assert.equal(onHand(deps, wid, 'SCR-1'), 0);
  // Re-commit after the rollback: fresh openings, never doubled.
  trial(deps, wid, s, 'st3-trial2');
  must(commitGated(deps, wid, s, 'st3-commit2'), 're-commit');
  assert.equal(onHand(deps, wid, 'SCR-1'), 100, 'a re-commit after a rollback doubled the stock');
});

test('inventory: an unknown item is refused item_unmapped, and an item of ANOTHER workspace is unknown here (I5)', () => {
  const { deps, wid } = ws('st4');
  const other = mintWorkspace(deps, 'Andere AG', 'st4-other').workspaceId;
  item(deps, other, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  const otherBefore = count(deps, other, 'stock_movement');
  const s = seedStep(deps, wid, 'st4', 'inventory', STOCK_CSV);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
  assert.ok(preview.errors.includes('row:0:item_unmapped'), JSON.stringify(preview.errors));
  trial(deps, wid, s, 'st4-trial');
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'st4-commit' });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'rows_refused', JSON.stringify(refused));
  assert.ok(String(refused.detail).includes('item_unmapped'));
  assert.equal(count(deps, wid, 'stock_movement'), 0);
  assert.equal(count(deps, other, 'stock_movement'), otherBefore);
});

// --- fixed assets --------------------------------------------------------------------------------

test('fixed_assets: commit posts NOTHING (I1), ties both control accounts, and asset_transaction_reverse refuses a migrated opening', () => {
  const { deps, wid } = ws('fa1');
  category(deps, wid, 'MASCH');
  opening(deps, wid, [
    { account: '1500', debitMinor: ASSET_COST, creditMinor: 0 },
    { account: '1510', debitMinor: 0, creditMinor: ASSET_ACCUM },
    { account: '2800', debitMinor: 0, creditMinor: ASSET_COST - ASSET_ACCUM },
  ]);
  const s = seedStep(deps, wid, 'fa1', 'fixed_assets', ASSET_CSV);
  assert.ok(JSON.stringify(s.discovered).includes('fixed_assets'), 'discovery must tag the file fixed_assets');
  const before = subledgerRows(deps, wid);
  trial(deps, wid, s, 'fa1-trial');
  const checked = must(call(deps, 'migration_check_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, against: 'testmandant', idempotencyKey: 'fa1-check' }), 'check');
  const ctl = checked.controls.filter((c) => c.kind === 'asset_control');
  assert.ok(ctl.length >= 2 && ctl.every((c) => c.status === 'passed'), JSON.stringify(ctl));
  assert.deepEqual(subledgerRows(deps, wid), before, 'I4: the check left a sub-ledger row behind');

  const res = must(commitGated(deps, wid, s, 'fa1-commit'), 'commit');
  assert.equal(res.created.length, 2);
  const after = subledgerRows(deps, wid);
  assert.equal(after.journal, before.journal, 'I1: a migrated asset must post nothing');
  assert.deepEqual([after.asset, after.atxn], [before.asset + 2, before.atxn + 2]);
  const rec = must(call(deps, 'asset_reconciliation_report', { workspaceId: wid, asOf: '2026-01-01' }), 'reconciliation');
  assert.ok(rec.accounts.length >= 2 && rec.accounts.every((a) => a.deltaRappen === 0), JSON.stringify(rec.accounts));
  // The takeover re-dates the asset; its purchase date stays, so a later correction of the life counts from it.
  const starts = deps.store.db.prepare('SELECT life_started_on AS d, acquisition_date AS a FROM asset WHERE workspace_id = ?').all(wid);
  assert.ok(starts.every((r) => typeof r.d === 'string' && r.d < r.a), JSON.stringify(starts));

  const txn = deps.store.db.prepare("SELECT id, asset_id FROM asset_transaction WHERE workspace_id = ? AND type = 'opening' LIMIT 1").get(wid);
  const reversed = call(deps, 'asset_transaction_reverse', { workspaceId: wid, assetId: txn.asset_id, transactionId: txn.id, reason: 'Test', idempotencyKey: 'fa1-rev' });
  assert.equal(reversed.ok, false);
  assert.equal(reversed.error, 'migrated_opening', JSON.stringify(reversed));
  assert.equal(count(deps, wid, 'journal_entry'), after.journal);
});

test('fixed_assets: one Rappen of accumulated depreciation off refuses the commit (I2); no A04 opening refuses needs_opening_balance', () => {
  const { deps, wid } = ws('fa2');
  category(deps, wid, 'MASCH');
  opening(deps, wid, [
    { account: '1500', debitMinor: ASSET_COST, creditMinor: 0 },
    { account: '1510', debitMinor: 0, creditMinor: ASSET_ACCUM + 1 },
    { account: '2800', debitMinor: 0, creditMinor: ASSET_COST - ASSET_ACCUM - 1 },
  ]);
  const s = seedStep(deps, wid, 'fa2', 'fixed_assets', ASSET_CSV);
  trial(deps, wid, s, 'fa2-trial');
  const before = subledgerRows(deps, wid);
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'fa2-commit' });
  assert.deepEqual([refused.ok, refused.error, refused.kind, refused.reason], [false, 'check_failed', 'asset_control', 'asset_value_mismatch'], JSON.stringify(refused));
  assert.deepEqual(subledgerRows(deps, wid), before);

  const bare = ws('fa2b');
  category(bare.deps, bare.wid, 'MASCH');
  const s2 = seedStep(bare.deps, bare.wid, 'fa2b', 'fixed_assets', ASSET_CSV);
  trial(bare.deps, bare.wid, s2, 'fa2b-trial');
  const noOpening = call(bare.deps, 'migration_commit_step', { workspaceId: bare.wid, planId: s2.planId, stepId: s2.stepId, idempotencyKey: 'fa2b-commit' });
  assert.deepEqual([noOpening.ok, noOpening.reason], [false, 'needs_opening_balance'], JSON.stringify(noOpening));
  assert.equal(count(bare.deps, bare.wid, 'asset'), 0);
});

test('fixed_assets: a second plan skips (I3); rollback archives with a compensating row, posts nothing, and the numbers stay taken (D168)', () => {
  const { deps, wid } = ws('fa3');
  category(deps, wid, 'MASCH');
  opening(deps, wid, [
    { account: '1500', debitMinor: ASSET_COST, creditMinor: 0 },
    { account: '1510', debitMinor: 0, creditMinor: ASSET_ACCUM },
    { account: '2800', debitMinor: 0, creditMinor: ASSET_COST - ASSET_ACCUM },
  ]);
  const s = seedStep(deps, wid, 'fa3', 'fixed_assets', ASSET_CSV);
  trial(deps, wid, s, 'fa3-trial');
  must(commitGated(deps, wid, s, 'fa3-commit'), 'commit');

  const s2 = seedStep(deps, wid, 'fa3b', 'fixed_assets', ASSET_CSV);
  const p2 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId }), 'preview 2');
  assert.deepEqual([p2.willCreate, p2.willSkip], [0, 2], JSON.stringify(p2.errors));

  const journal = count(deps, wid, 'journal_entry');
  const rb = must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'fa3-rb' }), 'rollback');
  assert.equal(rb.archived.length, 2);
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'a sub-ledger rollback posts nothing');
  const statuses = deps.store.db.prepare('SELECT status FROM asset WHERE workspace_id = ?').all(wid).map((r) => r.status);
  assert.deepEqual(statuses, ['archived', 'archived']);
  // The same numbers again: refused, a corrected asset is a new record with a new number.
  const p3 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId }), 'preview 3');
  assert.ok(p3.errors.includes('row:0:asset_number_taken'), JSON.stringify(p3.errors));
});

// --- Critic B1: the A04 opening a migrated sub-ledger stands on is not reversible raw ------------

const ASSET_OPENING = [
  { account: '1500', debitMinor: ASSET_COST, creditMinor: 0 },
  { account: '1510', debitMinor: 0, creditMinor: ASSET_ACCUM },
  { account: '2800', debitMinor: 0, creditMinor: ASSET_COST - ASSET_ACCUM },
];

const assetDeltas = (deps, wid) =>
  must(call(deps, 'asset_reconciliation_report', { workspaceId: wid, asOf: '2026-12-31' }), 'reconciliation').accounts.map((a) => [a.accountNumber, a.deltaRappen]);

test('B1 fixed_assets: reverse_entry on the A04 opening a migrated asset names refuses owned_by migration_rollback_step; free again after the rollback', () => {
  const { deps, wid } = ws('b1a');
  category(deps, wid, 'MASCH');
  const ob = opening(deps, wid, ASSET_OPENING);
  const s = seedStep(deps, wid, 'b1a', 'fixed_assets', ASSET_CSV);
  trial(deps, wid, s, 'b1a-trial');
  must(commitGated(deps, wid, s, 'b1a-commit'), 'commit');
  const named = deps.store.db.prepare("SELECT DISTINCT journal_entry_id AS id FROM asset_transaction WHERE workspace_id = ? AND type = 'opening'").all(wid);
  assert.deepEqual(named.map((r) => r.id), [ob.entryId], 'every migrated opening names the A04 entry');

  const journal = count(deps, wid, 'journal_entry');
  const rev = call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob.entryId, idempotencyKey: 'b1a-rev', description: 'Storno' });
  assert.deepEqual([rev.ok, rev.error, rev.verb], [false, 'owned_by', 'migration_rollback_step'], JSON.stringify(rev));
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'a refused Storno posts nothing');
  assert.ok(assetDeltas(deps, wid).every(([, d]) => d === 0), 'the register still ties out to the GL');

  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'b1a-rb' }), 'rollback');
  const freed = must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob.entryId, idempotencyKey: 'b1a-rev2', description: 'Storno' }), 'reverse after rollback');
  assert.equal(typeof freed.reversalId, 'string');
  assert.ok(assetDeltas(deps, wid).every(([, d]) => d === 0), 'archived register and reversed GL both read zero');
});

test('B1 inventory: reverse_entry on the A04 opening the migrated stock ties to refuses; free again after the rollback', () => {
  const { deps, wid } = ws('b1s');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  const ob = opening(deps, wid, [
    { account: '1200', debitMinor: STOCK_TOTAL, creditMinor: 0 },
    { account: '2800', debitMinor: 0, creditMinor: STOCK_TOTAL },
  ]);
  const s = seedStep(deps, wid, 'b1s', 'inventory', STOCK_CSV);
  trial(deps, wid, s, 'b1s-trial');
  must(commitGated(deps, wid, s, 'b1s-commit'), 'commit');

  const rev = call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob.entryId, idempotencyKey: 'b1s-rev', description: 'Storno' });
  assert.deepEqual([rev.ok, rev.error, rev.verb], [false, 'owned_by', 'migration_rollback_step'], JSON.stringify(rev));
  const rec = must(call(deps, 'inventory_reconciliation_report', { workspaceId: wid, asOf: '2026-12-31' }), 'rec');
  assert.ok(rec.accounts.every((a) => a.deltaRappen === 0), JSON.stringify(rec.accounts));

  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'b1s-rb' }), 'rollback');
  must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob.entryId, idempotencyKey: 'b1s-rev2', description: 'Storno' }), 'reverse after rollback');
});

test('B1 order: the opening_balances rollback refuses while a committed fixed_assets step stands on it, and goes through once that step is back', () => {
  const { deps, wid } = ws('b1o');
  category(deps, wid, 'MASCH');
  const csv = 'account,debitMinor,creditMinor\n' + ASSET_OPENING.map((l) => `${l.account},${l.debitMinor},${l.creditMinor}`).join('\n') + '\n';
  const ob = seedStep(deps, wid, 'b1o-ob', 'opening_balances', csv);
  for (const l of ASSET_OPENING) {
    must(
      call(deps, 'migration_declare_control_total', {
        workspaceId: wid,
        planId: ob.planId,
        stepId: ob.stepId,
        kind: 'trial_balance_matches_source',
        scope: l.account,
        declaredMinor: l.debitMinor - l.creditMinor,
        idempotencyKey: `b1o-dcl-${l.account}`,
      }),
      'declare',
    );
  }
  trial(deps, wid, ob, 'b1o-ob-trial');
  must(commitGated(deps, wid, ob, 'b1o-ob-commit'), 'opening commit');
  const fa = seedStep(deps, wid, 'b1o-fa', 'fixed_assets', ASSET_CSV);
  trial(deps, wid, fa, 'b1o-fa-trial');
  must(commitGated(deps, wid, fa, 'b1o-fa-commit'), 'assets commit');

  const journal = count(deps, wid, 'journal_entry');
  const refused = call(deps, 'migration_rollback_step', { workspaceId: wid, planId: ob.planId, stepId: ob.stepId, confirmed: true, idempotencyKey: 'b1o-ob-rb' });
  assert.deepEqual([refused.ok, refused.error], [false, 'dependent_steps_committed'], JSON.stringify(refused));
  assert.deepEqual(refused.dependentStepIds, [fa.stepId]);
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'the refused rollback reversed nothing');
  assert.ok(assetDeltas(deps, wid).every(([, d]) => d === 0));
  const obStatus = deps.store.db.prepare('SELECT status FROM migration_step WHERE workspace_id = ? AND id = ?').get(wid, ob.stepId).status;
  assert.notEqual(obStatus, 'mapped', 'the opening step stays committed');

  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: fa.planId, stepId: fa.stepId, confirmed: true, idempotencyKey: 'b1o-fa-rb' }), 'assets rollback');
  // The same key, refused before and not memoised, now rolls the opening back.
  const done = must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: ob.planId, stepId: ob.stepId, confirmed: true, idempotencyKey: 'b1o-ob-rb' }), 'opening rollback');
  assert.equal(done.reversed.length, 1);
  assert.ok(assetDeltas(deps, wid).every(([, d]) => d === 0));
});

// --- Critic B1, round 2: the recorded tie-out set, never a guess by date or kind -----------------

const accId = (deps, wid, n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(wid, n).id;

test('B1 R7 fixed_assets: the register lines sit in an OLDER A04 opening while a newer one exists; that older entry is held', () => {
  const { deps, wid } = ws('b1r7');
  category(deps, wid, 'MASCH');
  const ob25 = must(call(deps, 'set_opening_balances', { workspaceId: wid, asOf: '2025-01-01', lines: ASSET_OPENING, idempotencyKey: 'ob25' }), 'ob 2025');
  const ob26 = must(
    call(deps, 'set_opening_balances', { workspaceId: wid, asOf: '2026-01-01', lines: [{ account: '1000', debitMinor: 10_000, creditMinor: 0 }, { account: '2000', debitMinor: 0, creditMinor: 10_000 }], idempotencyKey: 'ob26' }),
    'ob 2026',
  );
  const s = seedStep(deps, wid, 'b1r7', 'fixed_assets', ASSET_CSV);
  trial(deps, wid, s, 'b1r7-trial');
  must(commitGated(deps, wid, s, 'b1r7-commit'), 'commit');

  const rev = call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob25.entryId, idempotencyKey: 'b1r7-rev', description: 'Storno' });
  assert.deepEqual([rev.ok, rev.error, rev.verb, rev.stepIds], [false, 'owned_by', 'migration_rollback_step', [s.stepId]], JSON.stringify(rev));
  assert.ok(assetDeltas(deps, wid).every(([, d]) => d === 0), 'the register still ties out');
  // The newer opening carries no control-account line: it was not part of the tie-out and stays reversible.
  must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob26.entryId, idempotencyKey: 'b1r7-rev26', description: 'Storno' }), 'unrelated A04 reverses');

  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'b1r7-rb' }), 'rollback');
  must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: ob25.entryId, idempotencyKey: 'b1r7-rev2', description: 'Storno' }), 'reversible after rollback');
});

test('B1 R8 inventory: stock tied out against a manual 1200 posting (no A04 at all); that posting is held, an unrelated one is not', () => {
  const { deps, wid } = ws('b1r8');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  const posted = must(
    call(deps, 'post_entry', {
      workspaceId: wid,
      date: '2025-12-31',
      source: 'manual',
      description: 'Lager per Ende Jahr',
      lines: [{ account: accId(deps, wid, '1200'), debit: STOCK_TOTAL }, { account: accId(deps, wid, '2800'), credit: STOCK_TOTAL }],
      idempotencyKey: 'b1r8-post',
    }),
    'post_entry',
  );
  const unrelated = must(
    call(deps, 'post_entry', {
      workspaceId: wid,
      date: '2025-12-31',
      source: 'manual',
      description: 'Kasse',
      lines: [{ account: accId(deps, wid, '1000'), debit: 5000 }, { account: accId(deps, wid, '2800'), credit: 5000 }],
      idempotencyKey: 'b1r8-unrelated',
    }),
    'post_entry unrelated',
  );
  const s = seedStep(deps, wid, 'b1r8', 'inventory', STOCK_CSV);
  trial(deps, wid, s, 'b1r8-trial');
  must(commitGated(deps, wid, s, 'b1r8-commit'), 'commit');

  const rev = call(deps, 'reverse_entry', { workspaceId: wid, entryId: posted.entryId, idempotencyKey: 'b1r8-rev', description: 'Storno' });
  assert.deepEqual([rev.ok, rev.error, rev.verb], [false, 'owned_by', 'migration_rollback_step'], JSON.stringify(rev));
  const rec = must(call(deps, 'inventory_reconciliation_report', { workspaceId: wid, asOf: '2026-12-31' }), 'rec');
  assert.ok(rec.accounts.every((a) => a.deltaRappen === 0), JSON.stringify(rec.accounts));
  // No line on the stock control account: not part of the tie-out, reversible.
  must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: unrelated.entryId, idempotencyKey: 'b1r8-rev-unrel', description: 'Storno' }), 'unrelated reverses');

  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'b1r8-rb' }), 'rollback');
  must(call(deps, 'reverse_entry', { workspaceId: wid, entryId: posted.entryId, idempotencyKey: 'b1r8-rev2', description: 'Storno' }), 'reversible after rollback');
});

// --- Critic round 3: one chokepoint, and the person's audited override (D172) --------------------

/** Stock tied out against one manual 1200 posting: that posting is held. */
function heldStock(seed) {
  const { deps, wid } = ws(seed);
  item(deps, wid, 'SCR-1', 'Schraube M8');
  item(deps, wid, 'MUT-1', 'Mutter M8');
  const posted = must(
    call(deps, 'post_entry', {
      workspaceId: wid,
      date: '2025-12-31',
      source: 'manual',
      description: 'Lager per Ende Jahr',
      lines: [{ account: accId(deps, wid, '1200'), debit: STOCK_TOTAL }, { account: accId(deps, wid, '2800'), credit: STOCK_TOTAL }],
      idempotencyKey: `${seed}-post`,
    }),
    'post_entry',
  );
  const s = seedStep(deps, wid, seed, 'inventory', STOCK_CSV);
  trial(deps, wid, s, `${seed}-trial`);
  must(commitGated(deps, wid, s, `${seed}-commit`), 'commit');
  return { deps, wid, s, entryId: posted.entryId };
}

const stockDeltas = (deps, wid) => must(call(deps, 'inventory_reconciliation_report', { workspaceId: wid, asOf: '2026-12-31' }), 'rec').accounts.map((a) => a.deltaRappen);
const auditRows = (deps, wid, entryId) =>
  deps.store.db
    .prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'journal_entry' AND entity_id = ? AND action = 'override_migration_tieout_hold'")
    .all(wid, entryId)
    .map((r) => ({ ...r }));
const openHolds = (deps, wid, entryId) =>
  deps.store.db.prepare('SELECT COUNT(*) AS n FROM migration_tieout_entry WHERE workspace_id = ? AND entry_id = ? AND released_at IS NULL').get(wid, entryId).n;

test('round 3 item 2: a landed-cost-style internal reversal (postEntryInternalChecked with reversesEntryId) of a held entry is refused at postEntry', () => {
  const { deps, wid, entryId } = heldStock('r3c');
  const ctx = makeContext(deps.store, { workspaceId: wid, actor: 'agent', clock: deps.clock, ids: deps.ids, ...ledgerPorts({ store: deps.store, workspaceId: wid, ids: deps.ids }) });
  const journal = count(deps, wid, 'journal_entry');
  const res = postEntryInternalChecked(
    ctx,
    {
      date: '2026-03-01',
      source: 'reversal',
      reversesEntryId: entryId,
      description: 'Storno',
      lines: [{ account: accId(deps, wid, '1200'), credit: STOCK_TOTAL }, { account: accId(deps, wid, '2800'), debit: STOCK_TOTAL }],
      idempotencyKey: 'r3c-lc',
    },
    'landed_cost_reverse_internal',
  );
  assert.deepEqual([res.ok, res.error, res.verb, res.override], [false, 'owned_by', 'migration_rollback_step', 'overrideReason'], JSON.stringify(res));
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'the refused reversal posted nothing');
  assert.equal(openHolds(deps, wid, entryId), 1, 'the hold stands');
  assert.ok(stockDeltas(deps, wid).every((d) => d === 0), 'the register still ties out');
});

test('round 3 item 3: reverse_entry on a held entry without a reason is refused, and the refusal names the override', () => {
  const { deps, wid, entryId } = heldStock('r3n');
  const person = { ...deps, actor: 'studio' };
  for (const overrideReason of [undefined, '', '   ']) {
    const res = call(person, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r3n-rev', description: 'Storno', ...(overrideReason !== undefined ? { overrideReason } : {}) });
    assert.deepEqual([res.ok, res.error, res.verb, res.override], [false, 'owned_by', 'migration_rollback_step', 'overrideReason'], JSON.stringify(res));
    assert.match(res.reason, /overrideReason/);
  }
  assert.equal(openHolds(deps, wid, entryId), 1);
  assert.equal(auditRows(deps, wid, entryId).length, 0);
});

test('round 3 item 3: an agent seat passing overrideReason is refused human_only; the hold stands', () => {
  const { deps, wid, s, entryId } = heldStock('r3a');
  const journal = count(deps, wid, 'journal_entry');
  const res = call(deps, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r3a-rev', description: 'Storno', overrideReason: 'Bestand doppelt erfasst' });
  assert.deepEqual([res.ok, res.error], [false, 'human_only'], JSON.stringify(res));
  assert.equal(count(deps, wid, 'journal_entry'), journal);
  const held = deps.store.db.prepare('SELECT step_id FROM migration_tieout_entry WHERE workspace_id = ? AND entry_id = ? AND released_at IS NULL').all(wid, entryId);
  assert.deepEqual(held.map((r) => r.step_id), [s.stepId]);
  assert.equal(auditRows(deps, wid, entryId).length, 0);
});

test('round 3 item 3: a person with a reason reverses the held entry; the hold is released with who and why, audited, and the reconciliation shows the difference', () => {
  const { deps, wid, s, entryId } = heldStock('r3p');
  const person = { ...deps, actor: 'studio' };
  const rev = must(
    call(person, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r3p-rev', description: 'Storno', overrideReason: '  Bestand doppelt erfasst  ' }),
    'override reversal',
  );
  assert.equal(typeof rev.reversalId, 'string');
  const rows = deps.store.db.prepare('SELECT step_id, released_at, released_by, release_reason FROM migration_tieout_entry WHERE workspace_id = ? AND entry_id = ?').all(wid, entryId);
  assert.deepEqual(rows.map((r) => [r.step_id, r.released_by, r.release_reason, r.released_at !== null]), [[s.stepId, 'studio', 'Bestand doppelt erfasst', true]]);
  assert.deepEqual(auditRows(deps, wid, entryId), [{ action: 'override_migration_tieout_hold', actor: 'studio' }]);
  // Warn, don't block: the register keeps its value, the GL moved, and the reconciliation says so.
  assert.ok(stockDeltas(deps, wid).some((d) => d !== 0), 'the reconciliation shows the difference');
  // The same key replays the same reversal; nothing posts twice and no second audit row is written.
  const again = must(call(person, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r3p-rev', description: 'Storno', overrideReason: '  Bestand doppelt erfasst  ' }), 'replay');
  assert.equal(again.reversalId, rev.reversalId);
  assert.equal(auditRows(deps, wid, entryId).length, 1);
});

test('round 3 item 3: a refused post under the override rolls the release back (all or nothing)', () => {
  const { deps, wid, entryId } = heldStock('r3r');
  const person = { ...deps, actor: 'studio' };
  must(call(person, 'lock_period', { workspaceId: wid, period: '2026-03', kind: 'hard', idempotencyKey: 'r3r-lock' }), 'lock');
  const journal = count(deps, wid, 'journal_entry');
  const res = call(person, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r3r-rev', date: '2026-03-15', description: 'Storno', overrideReason: 'Bestand doppelt erfasst' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.notEqual(res.error, 'owned_by', 'the override passed the hold; the post itself was refused');
  assert.equal(count(deps, wid, 'journal_entry'), journal);
  assert.equal(openHolds(deps, wid, entryId), 1, 'the release rolled back with the refused post');
  assert.equal(auditRows(deps, wid, entryId).length, 0);
});

// --- Critic round 4: the override is a person's act, never a stored rule's or the system's -------

const ruleRuns = (deps, wid) =>
  deps.store.db.prepare('SELECT status, error_code, action_tool FROM automation_run WHERE workspace_id = ? ORDER BY started_at, id').all(wid).map((r) => ({ ...r }));

test('R11 round 4: a person-authored rule may not carry overrideReason on reverse_entry, at save or at fire time; the hold stands', () => {
  const { deps, wid, entryId } = heldStock('r11');
  const person = { ...deps, actor: 'studio' };
  // Save time: the template carrying the override is refused outright.
  const saved = call(person, 'create_automation_rule', {
    workspaceId: wid,
    name: 'Storno',
    trigger: { event: 'journal.posted' },
    action: { tool: 'reverse_entry', inputTemplate: { entryId, overrideReason: 'Regel', idempotencyKey: 'rule-rev' } },
    idempotencyKey: 'r11-rule',
  });
  assert.deepEqual([saved.ok, saved.error, saved.field], [false, 'template_not_automatable', 'overrideReason'], JSON.stringify(saved));
  // Fire time: a stored row carrying it (saved legally, then rewritten, as a row from before the denylist
  // entry or a restored backup would hold it) fires nothing and records why.
  const legal = must(
    call(person, 'create_automation_rule', {
      workspaceId: wid,
      name: 'Storno ohne Grund',
      trigger: { event: 'journal.posted' },
      action: { tool: 'reverse_entry', inputTemplate: { entryId, idempotencyKey: 'rule-rev' } },
      idempotencyKey: 'r11-rule-legal',
    }),
    'legal rule',
  );
  const ruleId = legal.rule.ruleId;
  deps.store.db
    .prepare('UPDATE automation_rule SET action_input = ? WHERE workspace_id = ? AND id = ?')
    .run(JSON.stringify({ entryId, overrideReason: 'Regel', idempotencyKey: 'rule-rev' }), wid, ruleId);
  call(person, 'enable_automation_rule', { workspaceId: wid, ruleId });
  const journal = count(deps, wid, 'journal_entry');
  must(
    call(deps, 'post_entry', {
      workspaceId: wid,
      date: '2026-02-01',
      source: 'manual',
      description: 'Auslöser',
      lines: [{ account: accId(deps, wid, '1000'), debit: 100 }, { account: accId(deps, wid, '2000'), credit: 100 }],
      idempotencyKey: 'r11-trigger',
    }),
    'trigger',
  );
  const runs = ruleRuns(deps, wid);
  assert.ok(runs.length >= 1, `the rule fired at all: ${JSON.stringify(runs)}`);
  assert.ok(runs.every((r) => r.status === 'failed' && r.error_code === 'template_not_automatable'), JSON.stringify(runs));
  assert.equal(count(deps, wid, 'journal_entry'), journal + 1, 'only the trigger posted; the rule reversed nothing');
  assert.equal(openHolds(deps, wid, entryId), 1, 'a stored rule released the hold unattended');
  assert.equal(auditRows(deps, wid, entryId).length, 0);
});

test('round 4: the system actor passing overrideReason is refused human_only; the hold stands', () => {
  const { deps, wid, entryId } = heldStock('r4s');
  const journal = count(deps, wid, 'journal_entry');
  const res = call({ ...deps, actor: 'system' }, 'reverse_entry', { workspaceId: wid, entryId, idempotencyKey: 'r4s-rev', description: 'Storno', overrideReason: 'Bestand doppelt erfasst' });
  assert.deepEqual([res.ok, res.error], [false, 'human_only'], JSON.stringify(res));
  assert.equal(count(deps, wid, 'journal_entry'), journal);
  assert.equal(openHolds(deps, wid, entryId), 1);
  assert.equal(auditRows(deps, wid, entryId).length, 0);
});
