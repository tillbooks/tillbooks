// Q05 (D242), lo-imp-saved-mapping: the saved column mapping per payroll provider and its pure resolver.
//
//   - save, list, replace in place, archive; a live name is unique; unknown keys and shared headers refused
//   - the resolver answers the stored columns, refuses unknown, foreign and archived ids, and writes nothing
//   - the saved columns actually drive A34's parser: a provider file books through `wage_journal_post`
//   - idempotent on ROWS; `post` gates every write
//   All data is synthetic.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  savePayrollMapping,
  archivePayrollMapping,
  listPayrollMappings,
  resolveColumnMap,
  mergeColumnMap,
  PAYROLL_MAPPING_COLUMNS,
} from '../../dist/core/payroll/mappings.js';
import { wageJournalPost } from '../../dist/core/payroll/index.js';
import { uploadFile } from '../../dist/core/files/index.js';
import { setup, capCtx, secondWorkspace } from './support.mjs';

const MAP = { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben', description: 'Text' };
const rows = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_column_mapping WHERE workspace_id = ?').get(t.ctx.workspaceId).n;

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

test('Q05: save, list and resolve a mapping; a replay writes one row', () => {
  const t = setup();
  const a = must(savePayrollMapping(t.ctx, { name: 'Lohnprogramm X', provider: 'X Lohn', columnMap: MAP, idempotencyKey: 'm1' }));
  const b = must(savePayrollMapping(t.ctx, { name: 'Lohnprogramm X', provider: 'X Lohn', columnMap: MAP, idempotencyKey: 'm1' }));
  assert.equal(a.mappingId, b.mappingId, 'the replay answers the stored mapping');
  assert.equal(rows(t), 1);

  const list = must(listPayrollMappings(t.ctx, {}));
  assert.equal(list.total, 1);
  assert.deepEqual(list.mappings[0].columnMap, MAP);
  assert.equal(list.mappings[0].provider, 'X Lohn');

  const r = must(resolveColumnMap(t.ctx, a.mappingId));
  assert.deepEqual(r.columnMap, MAP);
  assert.equal(r.name, 'Lohnprogramm X');
});

test('Q05: invalid columns, a shared header and a taken name are refused before any write', () => {
  const t = setup();
  assert.equal(savePayrollMapping(t.ctx, { name: 'A', columnMap: { salary: 'Lohn' }, idempotencyKey: 'x1' }).error, 'invalid_input');
  assert.equal(savePayrollMapping(t.ctx, { name: 'A', columnMap: { debit_rappen: 'Betrag', credit_rappen: 'Betrag' }, idempotencyKey: 'x2' }).error, 'invalid_input');
  assert.equal(savePayrollMapping(t.ctx, { name: ' ', columnMap: MAP, idempotencyKey: 'x3' }).error, 'invalid_input');
  assert.equal(savePayrollMapping(t.ctx, { name: 'A', columnMap: {}, idempotencyKey: 'x4' }).error, 'invalid_input');
  assert.equal(rows(t), 0);
  must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'x5' }));
  assert.equal(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'x6' }).error, 'mapping_name_taken');
  assert.equal(rows(t), 1);
  assert.ok(PAYROLL_MAPPING_COLUMNS.includes('wage_month') && PAYROLL_MAPPING_COLUMNS.includes('date') && PAYROLL_MAPPING_COLUMNS.includes('project'));
});

test('Q05: a save with mappingId replaces the columns in place; archive hides it from list and resolver', () => {
  const t = setup();
  const a = must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'r1' }));
  must(savePayrollMapping(t.ctx, { mappingId: a.mappingId, name: 'A', columnMap: { ...MAP, cost_center: 'KST' }, idempotencyKey: 'r2' }));
  assert.equal(rows(t), 1);
  assert.equal(must(resolveColumnMap(t.ctx, a.mappingId)).columnMap.cost_center, 'KST');

  must(archivePayrollMapping(t.ctx, { mappingId: a.mappingId, idempotencyKey: 'r3' }));
  assert.equal(must(listPayrollMappings(t.ctx, {})).total, 0);
  assert.equal(must(listPayrollMappings(t.ctx, { includeArchived: true })).total, 1);
  assert.equal(resolveColumnMap(t.ctx, a.mappingId).error, 'mapping_archived');
  assert.equal(archivePayrollMapping(t.ctx, { mappingId: a.mappingId, idempotencyKey: 'r4' }).error, 'mapping_archived');
  // The name is free again once the old mapping is archived.
  must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'r5' }));
});

test('Q05 §H-TENANT: another workspace cannot resolve, replace or archive a mapping', () => {
  const t = setup();
  const a = must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 't1' }));
  const other = secondWorkspace(t);
  assert.equal(resolveColumnMap(other.ctx, a.mappingId).error, 'unknown_mapping');
  assert.equal(savePayrollMapping(other.ctx, { mappingId: a.mappingId, name: 'B', columnMap: MAP, idempotencyKey: 't2' }).error, 'not_found');
  assert.equal(archivePayrollMapping(other.ctx, { mappingId: a.mappingId, idempotencyKey: 't3' }).error, 'not_found');
  assert.equal(must(listPayrollMappings(other.ctx, {})).total, 0);
});

test('Q05: the resolver writes nothing', () => {
  const t = setup();
  const a = must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'p1' }));
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  resolveColumnMap(t.ctx, a.mappingId);
  resolveColumnMap(t.ctx, 'pcm_missing');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, before);
  assert.equal(resolveColumnMap(t.ctx, 'pcm_missing').error, 'unknown_mapping');
});

test('Q05: the explicit columnMap wins key by key over the saved one', () => {
  assert.deepEqual(mergeColumnMap(MAP, { description: 'Buchungstext' }), { ...MAP, description: 'Buchungstext' });
  assert.deepEqual(mergeColumnMap(MAP, undefined), MAP);
});

test('Q05: the saved columns drive the A34 parser: a provider file previews balanced through wage_journal_post', async () => {
  const t = setup();
  const { settingsSet } = await import('../../dist/core/settings/index.js');
  must(settingsSet(t.ctx, { key: 'payroll.line_text', value: 'entry_description', reason: 'Testfall', idempotencyKey: 'lt-ed' }));
  const a = must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'w1' }));
  const csv = 'Konto,Soll,Haben,Text\n5000,500000,0,Bruttolohn\n2260,0,500000,Nettolohn\n';
  const up = must(uploadFile(t.ctx, { contentBase64: Buffer.from(csv).toString('base64'), mime: 'text/csv', filename: 'lohn.csv', title: 'Lohn' }));
  const columnMap = must(resolveColumnMap(t.ctx, a.mappingId)).columnMap;
  const pv = must(wageJournalPost(t.ctx, { fileRef: up.file.id, columnMap, mappingId: a.mappingId, entryDate: '2026-07-05', idempotencyKey: 'w2' }));
  assert.equal(pv.preview.balanced, true);
  assert.equal(pv.preview.lines[0].description, 'Bruttolohn');
  // Without the map the same file is refused for its missing columns.
  assert.equal(wageJournalPost(t.ctx, { fileRef: up.file.id, entryDate: '2026-07-05', idempotencyKey: 'w3' }).error, 'missing_columns');
});

test('Q05: post gates every mapping write; hr.read alone may list', () => {
  const t = setup();
  const reader = capCtx(t, 'reader', ['hr.read']);
  assert.equal(savePayrollMapping(reader, { name: 'A', columnMap: MAP, idempotencyKey: 'g1' }).ok, false);
  assert.equal(rows(t), 0);
  const a = must(savePayrollMapping(t.ctx, { name: 'A', columnMap: MAP, idempotencyKey: 'g2' }));
  assert.equal(archivePayrollMapping(reader, { mappingId: a.mappingId, idempotencyKey: 'g3' }).ok, false);
});
