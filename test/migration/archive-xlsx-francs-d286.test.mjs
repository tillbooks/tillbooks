/**
 * D286 point 4 (his-amounts, 17.12.2026): whole francs from an Excel workbook stay francs in the GL archive. A number
 * cell 1234.00 reads «1234» from the grid; the archive read that as 12.34 francs, balanced and silent. A text file
 * keeps its rule (a whole number is Rappen), and a workbook column named as Rappen (`DebitMinor`) stays Rappen.
 * SYNTHETIC by construction: the workbook, accounts and figures are invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { XLSX_PARTS } from '../../dist/core/migration/adapters/fixtures/index.js';
import { writeXlsx } from './zipWrite.mjs';

function call(deps, name, input) {
  return getAction(name).run(deps, input);
}
function must(res, what) {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

const inline = (ref, text) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const num = (ref, v) => `<c r="${ref}"><v>${v}</v></c>`;

/** A one-sheet workbook: Datum, BelegNr, Konto, then the two amount columns as numbers. */
function workbook(debitHeader, creditHeader, rows) {
  const header = `<row r="1">${inline('A1', 'Datum')}${inline('B1', 'BelegNr')}${inline('C1', 'Konto')}${inline('D1', debitHeader)}${inline('E1', creditHeader)}</row>`;
  const body = rows
    .map(([date, beleg, konto, d, c], i) => {
      const r = i + 2;
      return `<row r="${r}">${inline(`A${r}`, date)}${inline(`B${r}`, beleg)}${inline(`C${r}`, konto)}${num(`D${r}`, d)}${num(`E${r}`, c)}</row>`;
    })
    .join('');
  return writeXlsx({
    '[Content_Types].xml': XLSX_PARTS['[Content_Types].xml'],
    '_rels/.rels': XLSX_PARTS['_rels/.rels'],
    'xl/workbook.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Journal" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${header}${body}</sheetData></worksheet>`,
  });
}

function importWorkbook(seed, bytes) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, `Xlsx ${seed}`, `${seed}-ws`);
  const uploaded = must(
    call(deps, 'files_upload', {
      workspaceId,
      contentBase64: Buffer.from(bytes).toString('base64'),
      filename: `${seed}.xlsx`,
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      idempotencyKey: `${seed}-file`,
    }),
    'files_upload',
  );
  const planId = must(
    call(deps, 'migration_create_plan', { workspaceId, sourceSystem: 'abacus', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: `${seed}-plan` }),
    'migration_create_plan',
  ).planId;
  must(call(deps, 'migration_discover_source', { workspaceId, planId, fileIds: [uploaded.file.id] }), 'discover');
  must(
    call(deps, 'migration_set_map', {
      workspaceId,
      planId,
      kind: 'account',
      entries: [
        { source: '10', sourceName: 'Kasse (alt)', target: '1000' },
        { source: '34', sourceName: 'Ertrag (alt)', target: '3400' },
      ],
      idempotencyKey: `${seed}-map`,
    }),
    'migration_set_map',
  );
  const scoped = must(
    call(deps, 'migration_set_scope', { workspaceId, planId, classes: [{ dataClass: 'gl_history', include: true }], idempotencyKey: `${seed}-scope` }),
    'migration_set_scope',
  );
  const stepId = scoped.steps.find((s) => s.dataClass === 'gl_history').stepId;
  const imported = call(deps, 'gl_archive_import', { workspaceId, planId, stepId, idempotencyKey: `${seed}-imp` });
  const sums = deps.store.db
    .prepare('SELECT SUM(debit_minor) AS d, SUM(credit_minor) AS c FROM gl_archive_line WHERE workspace_id = ? AND target_account_id = ?')
    .get(workspaceId, accId('1000'));
  return { imported, sums };
}

test('his-amounts: a whole-franc number cell of a workbook lands as francs, never as Rappen', () => {
  const bytes = workbook('Soll', 'Haben', [
    ['2024-03-05', 'B-1', '10', 1234, 0],
    ['2024-03-05', 'B-1', '34', 0, 1234],
    ['2024-04-10', 'B-2', '10', 12.5, 0],
    ['2024-04-10', 'B-2', '34', 0, 12.5],
  ]);
  const { imported, sums } = importWorkbook('xf', bytes);
  must(imported, 'gl_archive_import');
  assert.equal(sums.d, 123400 + 1250, 'CHF 1234 is 123400 Rappen; CHF 12.50 is 1250 Rappen');
});

test('his-amounts: a workbook column named as Rappen keeps the integer as Rappen', () => {
  const bytes = workbook('DebitMinor', 'CreditMinor', [
    ['2024-03-05', 'B-1', '10', 1234, 0],
    ['2024-03-05', 'B-1', '34', 0, 1234],
  ]);
  const { imported, sums } = importWorkbook('xm', bytes);
  must(imported, 'gl_archive_import');
  assert.equal(sums.d, 1234);
});
