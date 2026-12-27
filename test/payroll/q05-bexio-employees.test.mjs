// Q05 (D242), lo-imp-bexio: employees from a bexio Lohn export, through E02's own upsert.
//
//   - off by default (source_disabled); preview writes nothing; confirm creates through E02; replay and re-import
//     create nobody twice; the AHV number only with hr.sensitive and the answer says so
//   - dates in ISO or Swiss form, a mapped start column, semicolon files; refusals name the row
//   All data is synthetic by construction (invented names, an AHV number with a valid check digit).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { importBexioEmployees, isoDate } from '../../dist/core/payroll/bexioEmployees.js';
import { uploadFile } from '../../dist/core/files/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, capCtx, secondWorkspace } from './support.mjs';

const AHV = '756.1234.5678.97';

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

function file(ctx, csv, name = 'bexio.csv') {
  return must(uploadFile(ctx, { contentBase64: Buffer.from(csv, 'utf8').toString('base64'), mime: 'text/csv', filename: name, title: name }), 'upload').file.id;
}

const on = (ctx) => must(settingsSet(ctx, { key: 'migration.bexio_payroll', value: 'on', idempotencyKey: 'bx-on' }), 'setting');
const employees = (t) => t.store.db.prepare('SELECT first_name, last_name, starts_on, ends_on, employment_pct, ahv_nr FROM employee WHERE workspace_id = ? ORDER BY last_name').all(t.ctx.workspaceId);

const CSV = `first_name,last_name,ahv_number,personal_number,date_of_birth,email\nLena,Beispiel,${AHV},17,1990-04-02,lena@example.ch\nJon,Muster,,18,1985-11-30,jon@example.ch\n`;

test('Q05 lo-imp-bexio: off by default', () => {
  const t = setup();
  const res = importBexioEmployees(t.ctx, { fileRef: file(t.ctx, CSV), startsOn: '2026-01-01', idempotencyKey: 'b0' });
  assert.equal(res.error, 'source_disabled');
});

test('Q05 lo-imp-bexio: preview writes nothing, confirm creates through E02, replay and re-import create nobody twice', () => {
  const t = setup();
  on(t.ctx);
  const ref = file(t.ctx, CSV);
  const pv = must(importBexioEmployees(t.ctx, { fileRef: ref, startsOn: '01.02.2026', employmentPct: 80, idempotencyKey: 'b1' }));
  assert.equal(pv.preview.create, 2);
  assert.equal(pv.preview.rows[0].startsOn, '2026-02-01');
  assert.equal(pv.preview.rows[0].ahvNr, undefined, 'the preview never echoes an AHV number');
  assert.equal(employees(t).length, 0, 'the preview wrote nothing');

  const done = must(importBexioEmployees(t.ctx, { fileRef: ref, startsOn: '01.02.2026', employmentPct: 80, confirm: true, idempotencyKey: 'b1' }));
  assert.equal(done.created, 2);
  assert.equal(done.ahvIncluded, true);
  const rows = employees(t);
  assert.deepEqual(rows.map((r) => [r.first_name, r.last_name, r.starts_on, r.employment_pct]), [
    ['Lena', 'Beispiel', '2026-02-01', 80],
    ['Jon', 'Muster', '2026-02-01', 80],
  ]);
  assert.equal(rows[0].ahv_nr, AHV);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_kind = 'employee' AND action = 'create'").get().n, 2, 'E02 audited each create');

  must(importBexioEmployees(t.ctx, { fileRef: ref, startsOn: '01.02.2026', employmentPct: 80, confirm: true, idempotencyKey: 'b1' }));
  assert.equal(employees(t).length, 2, 'the replay created nobody');
  const again = must(importBexioEmployees(t.ctx, { fileRef: ref, startsOn: '2026-02-01', confirm: true, idempotencyKey: 'b2' }));
  assert.equal(again.created, 0);
  assert.equal(again.skipped, 2);
  assert.equal(again.rows[0].reason, 'exists');
  assert.equal(employees(t).length, 2, 'a re-import under a new key created nobody');
});

test('Q05 lo-imp-bexio: without hr.sensitive the AHV number is left out and the answer says so', () => {
  const t = setup();
  on(t.ctx);
  const clerk = capCtx(t, 'clerk', ['hr.manage']);
  const ref = file(t.ctx, CSV);
  const res = must(importBexioEmployees(clerk, { fileRef: ref, startsOn: '2026-01-01', confirm: true, idempotencyKey: 'b3' }));
  assert.equal(res.created, 2);
  assert.equal(res.ahvIncluded, false);
  assert.equal(res.ahvExcludedReason, 'missing_hr_sensitive');
  assert.ok(employees(t).every((e) => e.ahv_nr === null), 'no AHV number was written');
  const reader = capCtx(t, 'reader', ['hr.read']);
  assert.equal(importBexioEmployees(reader, { fileRef: ref, startsOn: '2026-01-01', idempotencyKey: 'b4' }).ok, false);
});

test('Q05 lo-imp-bexio: semicolons, a mapped start column, a duplicate row and the refusals', () => {
  const t = setup();
  on(t.ctx);
  const csv = 'Vorname;Nachname;Eintritt;Pensum\nLena;Beispiel;15.03.2026;60\nLena;Beispiel;15.03.2026;60\nJon;Muster;2026-04-01;100%\nMia;Muster;2026-04-01;62,5 %\n';
  const ref = file(t.ctx, csv);
  const columnMap = { first_name: 'Vorname', last_name: 'Nachname', starts_on: 'Eintritt', employment_pct: 'Pensum' };
  const pv = must(importBexioEmployees(t.ctx, { fileRef: ref, columnMap, idempotencyKey: 'b5' }));
  assert.deepEqual(pv.preview.rows.map((r) => [r.action, r.reason ?? null, r.startsOn, r.employmentPct]), [
    ['create', null, '2026-03-15', 60],
    ['skip', 'duplicate_in_file', '2026-03-15', 60],
    ['create', null, '2026-04-01', 100],
    ['create', null, '2026-04-01', 62.5],
  ]);
  const third = importBexioEmployees(t.ctx, { fileRef: file(t.ctx, 'Vorname;Nachname;Eintritt;Pensum\nMia;Muster;2026-04-01;62.555\n', 'e.csv'), columnMap, idempotencyKey: 'b5c' });
  assert.deepEqual([third.error, third.field], ['invalid_input', 'employment_pct']);

  assert.equal(importBexioEmployees(t.ctx, { fileRef: ref, idempotencyKey: 'b6' }).error, 'missing_columns');
  assert.equal(importBexioEmployees(t.ctx, { fileRef: file(t.ctx, CSV, 'b.csv'), idempotencyKey: 'b7' }).error, 'invalid_input', 'no start date at all');
  const bad = importBexioEmployees(t.ctx, { fileRef: file(t.ctx, 'first_name,last_name,starts_on\nA,B,31.02.2026\n', 'c.csv'), idempotencyKey: 'b8' });
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.row, 1);
  assert.equal(importBexioEmployees(t.ctx, { fileRef: file(t.ctx, 'first_name,last_name\n', 'd.csv'), startsOn: '2026-01-01', idempotencyKey: 'b9' }).error, 'no_rows');
  assert.equal(employees(t).length, 0);
  assert.equal(isoDate('2026-02-29'), null);
  assert.equal(isoDate('1.2.2026'), '2026-02-01');
});

test('Q05 lo-imp-bexio §H-TENANT: another workspace cannot read the file', () => {
  const t = setup();
  on(t.ctx);
  const ref = file(t.ctx, CSV);
  const other = secondWorkspace(t);
  must(settingsSet(other.ctx, { key: 'migration.bexio_payroll', value: 'on', idempotencyKey: 'bx-on-2' }));
  const res = importBexioEmployees(other.ctx, { fileRef: ref, startsOn: '2026-01-01', confirm: true, idempotencyKey: 'b10' });
  assert.equal(res.ok, false);
  assert.equal(other.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ?').get(other.workspaceId).n, 0);
});
