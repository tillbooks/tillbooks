/**
 * D286 (op-list): the open-items step reads the open-item list from its FILE and commits it through
 * G21's writer. Before this fix the step ended in `class_commit_unavailable`, so open items came in
 * only through the JSON verb with rows already mapped to ids and Rappen.
 *
 * What is asserted, on rows (never on `ok` alone):
 *   - a supplier OP list (names, Swiss dates, francs) lands as migrated bills that post NOTHING, and
 *     the tie-out against 2000 is green;
 *   - a re-commit under the same key adds no row (idempotent on rows);
 *   - an unknown supplier refuses the whole step and writes nothing (all or nothing);
 *   - the cost-account setting decides a row without an account;
 *   - the rollback waits while a migrated item is still open;
 *   - another workspace sees none of it (§H-TENANT).
 *
 * Synthetic by construction: invented suppliers, numbers and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { grantRealBackup } from './backup-support.mjs';
import { readDay } from '../../dist/core/migration/openItemsFile.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

const count = (deps, sql, ...args) => deps.store.db.prepare(sql).get(...args).c;

function world(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Schreinerei Muster GmbH', `${seed}-ws`);
  const vendor = (name, key) =>
    must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name, idempotencyKey: key }), 'vendor').contact.id;
  vendor('Holzhandel Beispiel AG', `${seed}-v1`);
  vendor('Beschläge Muster GmbH', `${seed}-v2`);
  must(
    call(deps, 'set_opening_balances', {
      workspaceId,
      asOf: '2026-01-01',
      lines: [
        { account: '2000', creditMinor: 172050 },
        { account: '2800', debitMinor: 172050 },
      ],
      idempotencyKey: `${seed}-opening`,
    }),
    'opening',
  );
  return { deps, wid: workspaceId };
}

const OP_LIST =
  'Kreditor;Rechnungsnummer;Belegdatum;Fällig;Offen\n' +
  'Holzhandel Beispiel AG;HB-4471;14.12.2025;13.01.2026;1\'250.50\n' +
  'Beschläge Muster GmbH;BM-88;20.12.2025;19.01.2026;470\n';

function seedStep(deps, wid, seed, csv) {
  const up = must(
    call(deps, 'files_upload', {
      workspaceId: wid,
      title: `OP-Liste ${seed}`,
      filename: `${seed}.csv`,
      mime: 'text/csv',
      contentBase64: Buffer.from(csv).toString('base64'),
      idempotencyKey: `${seed}-up`,
    }),
    'files_upload',
  );
  const planId = must(
    call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: `${seed}-plan` }),
    'create_plan',
  ).planId;
  must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(
    call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass: 'open_items_ap', include: true }], idempotencyKey: `${seed}-scope` }),
    'set_scope',
  );
  const stepId = scope.steps.find((s) => s.dataClass === 'open_items_ap')?.stepId ?? scope.steps[0].stepId;
  must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId, stepId, idempotencyKey: `${seed}-trial` }), 'trial');
  return { planId, stepId };
}

function commitMoneyPath(deps, wid, planId, stepId, key) {
  const staged = call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: key });
  if (staged.ok !== true || staged.staged !== true) return staged;
  grantRealBackup(deps, planId);
  must(call({ ...deps, actor: 'studio' }, 'migration_record_approval', { workspaceId: wid, planId, stepId, checkHash: staged.checkHash, idempotencyKey: `${key}-appr` }), 'approval');
  return call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: key });
}

test('readDay reads ISO, Swiss and Excel day numbers, and refuses an impossible date', () => {
  assert.equal(readDay('2025-12-31'), '2025-12-31');
  assert.equal(readDay('1.2.2026'), '2026-02-01');
  assert.equal(readDay('46022'), '2025-12-31');
  assert.equal(readDay('31.02.2026'), null);
  assert.equal(readDay('Dezember'), null);
});

test('a supplier OP list from a file lands as migrated bills that post nothing, tie-out green', () => {
  const { deps, wid } = world('ap');
  const { planId, stepId } = seedStep(deps, wid, 'ap', OP_LIST);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.equal(preview.willCreate, 2, JSON.stringify(preview));

  const entriesBefore = count(deps, 'SELECT COUNT(*) AS c FROM journal_entry WHERE workspace_id = ?', wid);
  const res = must(commitMoneyPath(deps, wid, planId, stepId, 'ap-commit'), 'commit');
  assert.equal(res.created.length, 2);
  assert.equal(res.control.status, 'passed', JSON.stringify(res.control));
  assert.equal(res.control.differenceMinor, 0);
  assert.equal(count(deps, 'SELECT COUNT(*) AS c FROM journal_entry WHERE workspace_id = ?', wid), entriesBefore, 'a migrated bill posts nothing');

  const bills = deps.store.db
    .prepare("SELECT vendor_reference, bill_date, due_date, gross_minor, entry_id FROM vendor_bill WHERE workspace_id = ? AND origin = 'migrated' ORDER BY vendor_reference")
    .all(wid);
  assert.deepEqual(
    bills.map((b) => [b.vendor_reference, b.bill_date, b.due_date, b.gross_minor, b.entry_id]),
    [
      ['BM-88', '2025-12-20', '2026-01-19', 47000, null],
      ['HB-4471', '2025-12-14', '2026-01-13', 125050, null],
    ],
  );

  // Idempotent on rows: the same key replays, a second commit adds nothing.
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'ap-commit' }), 'replay');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'ap-commit-2' }), 'again');
  assert.equal(count(deps, "SELECT COUNT(*) AS c FROM vendor_bill WHERE workspace_id = ? AND origin = 'migrated'", wid), 2);

  // The rollback waits while a migrated bill is still open (a second commit would carry it twice).
  const rb = call(deps, 'migration_rollback_step', { workspaceId: wid, planId, stepId, confirmed: true, idempotencyKey: 'rb' });
  assert.equal(rb.ok, false);
  assert.equal(rb.error, 'open_items_still_open');
  assert.equal(rb.open.length, 2);

  // §H-TENANT: another workspace holds none of it.
  const other = mintWorkspace(deps, 'Andere GmbH', 'ap-other').workspaceId;
  assert.equal(count(deps, "SELECT COUNT(*) AS c FROM vendor_bill WHERE workspace_id = ? AND origin = 'migrated'", other), 0);
});

test('an unknown supplier refuses the whole step and writes nothing', () => {
  const { deps, wid } = world('unk');
  const csv = OP_LIST + 'Unbekannt AG;UX-1;21.12.2025;20.01.2026;10\n';
  const { planId, stepId } = seedStep(deps, wid, 'unk', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.ok(preview.errors.some((e) => e.startsWith('row:2:contact_unmapped')), JSON.stringify(preview.errors));
  const res = commitMoneyPath(deps, wid, planId, stepId, 'unk-commit');
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'open_items_refused');
  assert.deepEqual(res.refusals, [{ ref: 'row:2', reason: 'contact_unmapped', field: 'contact' }]);
  assert.equal(count(deps, "SELECT COUNT(*) AS c FROM vendor_bill WHERE workspace_id = ? AND origin = 'migrated'", wid), 0);
});

test('migration.open_items_ap_account=refuse refuses a row without a cost account; a column wins', () => {
  const { deps, wid } = world('acct');
  must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.open_items_ap_account', value: 'refuse', idempotencyKey: 'acct-set' }), 'set');
  const { planId, stepId } = seedStep(deps, wid, 'acct', OP_LIST);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.deepEqual(preview.errors, ['row:0:expense_account_missing:expenseAccount', 'row:1:expense_account_missing:expenseAccount']);

  const { deps: d2, wid: w2 } = world('acct2');
  must(call(d2, 'settings_set', { workspaceId: w2, key: 'migration.open_items_ap_account', value: 'refuse', idempotencyKey: 'acct2-set' }), 'set');
  const expense = d2.store.db.prepare("SELECT number FROM account WHERE workspace_id = ? AND type = 'expense' AND archived = 0 ORDER BY number DESC LIMIT 1").get(w2).number;
  const withAccount = OP_LIST.replace('Offen\n', 'Offen;Aufwandkonto\n').replace("1'250.50\n", `1'250.50;${expense}\n`).replace(';470\n', `;470;${expense}\n`);
  const s2 = seedStep(d2, w2, 'acct2', withAccount);
  const p2 = must(call(d2, 'migration_preview_step', { workspaceId: w2, planId: s2.planId, stepId: s2.stepId }), 'preview');
  assert.deepEqual(p2.errors, []);
  assert.equal(p2.willCreate, 2);
});

test('a customer OP list from a file lands as migrated invoices with the open amount, tie-out green', () => {
  const deps = freshDeps();
  const wid = mintWorkspace(deps, 'Grafik Muster GmbH', 'ar-ws').workspaceId;
  must(call(deps, 'create_contact', { workspaceId: wid, partyRole: 'customer', name: 'Bäckerei Beispiel', idempotencyKey: 'c1' }), 'customer');
  must(
    call(deps, 'set_opening_balances', {
      workspaceId: wid,
      asOf: '2026-01-01',
      lines: [
        { account: '1100', debitMinor: 54000 },
        { account: '2800', creditMinor: 54000 },
      ],
      idempotencyKey: 'ar-opening',
    }),
    'opening',
  );
  const csv = 'Debitor,Belegnummer,Belegdatum,Offen\nbäckerei beispiel ,R-2025-031,2025-12-03,540.00\n';
  const up = must(
    call(deps, 'files_upload', { workspaceId: wid, title: 'OP Debitoren', filename: 'op.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: 'ar-up' }),
    'upload',
  );
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: 'ar-plan' }), 'plan').planId;
  must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const stepId = must(
    call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass: 'open_items_ar', include: true }], idempotencyKey: 'ar-scope' }),
    'scope',
  ).steps[0].stepId;
  must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'ar-trial' }), 'trial');
  const res = must(commitMoneyPath(deps, wid, planId, stepId, 'ar-commit'), 'commit');
  assert.equal(res.created.length, 1);
  assert.equal(res.control.kind, 'ar_control');
  assert.equal(res.control.status, 'passed', JSON.stringify(res.control));
  const doc = deps.store.db.prepare("SELECT number, issue_date, total_minor, posted_entry_id FROM document WHERE workspace_id = ? AND origin = 'migrated'").get(wid);
  assert.equal(doc.number, 'R-2025-031');
  assert.equal(doc.issue_date, '2025-12-03');
  assert.equal(doc.total_minor, 54000);
  assert.equal(doc.posted_entry_id, null);
});

test('critic r1: only an open amount is read; an original-amount column never stands in for it', () => {
  const { deps, wid } = world('amt');
  const csv =
    'Kreditor;Rechnungsnummer;Belegdatum;Betrag;Offen CHF\n' +
    'Holzhandel Beispiel AG;HB-1;14.12.2025;1000.00;250.00\n' +
    'Beschläge Muster GmbH;BM-2;20.12.2025;470.00;\n';
  const { planId, stepId } = seedStep(deps, wid, 'amt', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.deepEqual(preview.errors, ['row:1:invalid_row:amount'], 'an empty open amount is refused, not read from Betrag');
  assert.equal(preview.willCreate, 1);
});
