// D241 an-rep-export + an-io-export: `assetReportExport`, every asset report as a CSV or PDF artifact. The
// load-bearing claims: the file carries the SAME figures the read verb returns (one computation, two
// renderings); the CSV is semicolon/CRLF/BOM with CHF amounts and survives CSV injection; the PDF places
// every row on a page; a refused report is refused, never rendered empty; nothing is written.
// Every figure below is synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createAssetCategory, createAsset, assetAcquire, assetDepreciationRunCreate, assetDepreciationRunPost } from '../../dist/core/assets/index.js';
import { assetScheduleReport } from '../../dist/core/assets/reports.js';
import { assetReportExport, ASSET_EXPORT_REPORTS, chf } from '../../dist/core/assets/importExport.js';

const AT = '2026-08-16T00:00:00.000Z';

function world(assetCount = 3) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Export Muster AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (n) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
  const cat = createAssetCategory(ctx, {
    code: 'MASCH',
    name: 'Maschinen und Geräte',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 12,
    glAssetAccountId: acc('1500'),
    glAccumDeprAccountId: acc('1510'),
    glDeprExpenseAccountId: acc('6800'),
    idempotencyKey: 'cat',
  }).category.id;
  const assets = [];
  for (let i = 1; i <= assetCount; i += 1) {
    const name = i === 1 ? '=HYPERLINK("x")' : `Gerät ${i}`;
    const a = createAsset(ctx, { categoryId: cat, name, acquisitionDate: '2026-01-05', acquisitionCostRappen: 120_000 * i + 55, idempotencyKey: `a${i}` });
    assert.equal(a.ok, true, JSON.stringify(a));
    assetAcquire(ctx, { assetId: a.asset.id, date: '2026-01-05', acquisitionCostRappen: 120_000 * i + 55, creditAccountId: acc('1020'), idempotencyKey: `q${i}` });
    assets.push(a.asset.id);
  }
  const run = assetDepreciationRunCreate(ctx, { period: '2026-01', idempotencyKey: 'r1' });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(assetDepreciationRunPost(ctx, { runId: run.run.id, idempotencyKey: 'p1' }).ok, true);
  return { ctx, store, workspaceId, assets };
}

const decode = (r) => Buffer.from(r.artifact.base64, 'base64');
const csvRows = (buf) => {
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
  const text = buf.subarray(3).toString('utf8');
  assert.ok(text.endsWith('\r\n'));
  return text.trimEnd().split('\r\n').map((l) => l.split(';'));
};

test('the Anlagespiegel CSV carries exactly the figures of the read, in CHF, with a Total row', () => {
  const w = world();
  const read = assetScheduleReport(w.ctx, { year: '2026' });
  const r = assetReportExport(w.ctx, { report: 'schedule', format: 'csv', params: { year: '2026' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.artifact.mediaType, 'text/csv; charset=utf-8');
  assert.match(r.artifact.filename, /^anlagespiegel-2026-08-16\.csv$/);
  const rows = csvRows(decode(r));
  assert.equal(rows[0][0], 'Klasse');
  assert.equal(rows[0][3], 'Zugänge');
  assert.equal(rows.length, 1 + read.categories.length + 1);
  const total = rows.at(-1);
  assert.equal(total[0], 'Total');
  assert.equal(total[3], chf(read.total.additionsRappen));
  assert.equal(total[14], chf(read.total.closingNbvRappen));
  assert.equal(r.artifact.byteLength, decode(r).byteLength);
});

test('the register CSV is the whole register, CSV injection defused, amounts as plain CHF', () => {
  const w = world(3);
  const r = assetReportExport(w.ctx, { report: 'register', format: 'csv' });
  const rows = csvRows(decode(r));
  assert.equal(rows.length, 1 + 3 + 1);
  const evil = rows.find((x) => x[1].includes('HYPERLINK'));
  assert.ok(evil[1].startsWith('"\''), `defused: ${evil[1]}`);
  assert.equal(rows[1][7], '1200.55');
  assert.equal(chf(-123_455), '-1234.55');
  const en = assetReportExport(w.ctx, { report: 'register', format: 'csv', locale: 'en' });
  assert.equal(csvRows(decode(en))[0][1], 'Name');
});

test('the PDF places every row on a page and numbers the pages', () => {
  const w = world(70);
  const r = assetReportExport(w.ctx, { report: 'register', format: 'pdf' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const pdf = decode(r).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  const pages = Number(/\/Count (\d+)/.exec(pdf)[1]);
  assert.ok(pages >= 2, `${pages} pages for 70 assets`);
  assert.ok(pdf.includes(`Seite ${pages} von ${pages}`));
  for (let i = 2; i <= 70; i += 1) assert.ok(pdf.includes(`Ger\xe4t ${i}`), `row ${i} drawn`);
  // Every baseline is inside the MediaBox (a row above the paper is a row nobody sees).
  for (const m of pdf.matchAll(/1 0 0 1 \d+ (-?\d+) Tm/g)) {
    const y = Number(m[1]);
    assert.ok(y > 0 && y < 595, `y=${y}`);
  }
  assert.equal(r.artifact.pdfaProfile, null);
});

test('every report exports in both formats, and a refused report is refused, not rendered', () => {
  const w = world();
  for (const key of ['assets.tax_schedule_report', 'assets.tax_allowable_report', 'assets.anhang_report', 'assets.insurance_list']) {
    const off = assetReportExport(w.ctx, { report: key === 'assets.insurance_list' ? 'insurance' : key === 'assets.anhang_report' ? 'anhang' : key === 'assets.tax_schedule_report' ? 'tax_schedule' : 'tax_allowable', format: 'csv', params: { year: '2026' } });
    assert.equal(off.error, 'report_disabled');
    assert.equal(settingsSet(w.ctx, { key, value: true, idempotencyKey: `s-${key}` }).ok, true);
  }
  const params = {
    register: {},
    forecast: { fromPeriod: '2026-02', toPeriod: '2026-06' },
    disposals: { fromDate: '2026-01-01', toDate: '2026-12-31' },
    acquisitions: { fromDate: '2026-01-01', toDate: '2026-12-31' },
    nbv: { groupBy: 'status' },
    end_of_life: {},
    schedule: { year: '2026' },
    tax_schedule: { year: '2026' },
    tax_allowable: { year: '2026' },
    anhang: { asOf: '2026-12-31' },
    insurance: {},
  };
  const before = w.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM asset_transaction) + (SELECT COUNT(*) FROM asset) AS n').get().n;
  for (const report of ASSET_EXPORT_REPORTS) {
    for (const format of ['csv', 'pdf']) {
      const r = assetReportExport(w.ctx, { report, format, params: params[report] });
      assert.equal(r.ok, true, `${report}/${format}: ${JSON.stringify(r)}`);
      assert.ok(r.artifact.byteLength > 0);
    }
  }
  const after = w.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM asset_transaction) + (SELECT COUNT(*) FROM asset) AS n').get().n;
  assert.equal(after, before, 'an export writes nothing');
  assert.equal(assetReportExport(w.ctx, { report: 'forecast', format: 'csv', params: { fromPeriod: '2026-06', toPeriod: '2026-01' } }).error, 'invalid_period_range');
  assert.equal(assetReportExport(w.ctx, { report: 'nope', format: 'csv' }).error, 'invalid_input');
  assert.equal(assetReportExport(w.ctx, { report: 'register', format: 'xlsx' }).error, 'invalid_input');
});
