// D241 an-io-import: `assetImport`, the register of a previous program taken over at a cutover date. THE
// MONEY PATH: every committed row is an asset plus one balanced opening journal and one append-only
// opening sub-ledger row, written by the H07 verb. Every figure below is synthetic by construction.
//
// The three invariants this file asserts (drafted by the capability author: CLAUDE.md wants a non-author
// to confirm they bite before this lands):
//   1. APPEND-ONLY: the opening rows the import writes can be neither updated nor deleted.
//   2. IDEMPOTENT ON ROWS: a replay under the same key posts no second journal and appends no second row,
//      and a re-import of the same numbers under a NEW key creates nothing (per-row idempotency).
//   3. §H-TENANT: a category code of another workspace is unknown here, and the other workspace's
//      counts never move.
// Plus: the dry run writes nothing at all (not even an idempotency record), it carries the engine's own
// refusals (a locked period), and a commit is atomic (a failing row rolls every row back).

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { lockPeriod } from '../../dist/core/ledger/periods.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createAssetCategory, createAssetLocation } from '../../dist/core/assets/index.js';
import { assetImport, assetImportCheck, parseChf, parseImportCsv } from '../../dist/core/assets/importExport.js';
import { assetScheduleReport } from '../../dist/core/assets/reports.js';

const AT = '2026-08-16T00:00:00.000Z';

function makeWorkspace(name, env) {
  const clock = env?.clock ?? fixedClock(AT);
  const ids = env?.ids ?? sequenceIdGen();
  const store = env?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const cat = (code, over = {}) => {
    const r = createAssetCategory(ctx, {
      code,
      name: code,
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: acc('1500'),
      glAccumDeprAccountId: acc('1510'),
      glDeprExpenseAccountId: acc('6800'),
      idempotencyKey: `cat-${code}`,
      ...over,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.category.id;
  };
  return { ctx, store, clock, ids, workspaceId, acc, cat };
}

const counts = (store, ws) => ({
  journal: store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n,
  lines: store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(ws).n,
  txn: store.db.prepare('SELECT COUNT(*) AS n FROM asset_transaction WHERE workspace_id = ?').get(ws).n,
  asset: store.db.prepare('SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ?').get(ws).n,
  idem: store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?').get(ws).n,
});

const ROWS = [
  { number: 'ALT-001', name: 'Drehbank', categoryCode: 'MASCH', acquisitionDate: '2021-03-01', costRappen: 4_800_000, accumulatedDeprRappen: 2_400_000, location: 'HALLE' },
  { number: 'ALT-002', name: 'Lieferwagen', categoryCode: 'fahrz', acquisitionDate: '2023-06-15', costRappen: 3_600_000, accumulatedDeprRappen: 900_000, method: 'linear', usefulLifeMonths: 96 },
  { number: 'ALT-003', name: 'Server (voll abgeschrieben)', categoryCode: 'MASCH', acquisitionDate: '2019-01-10', costRappen: 500_000, accumulatedDeprRappen: 500_000 },
];

function setup() {
  const w = makeWorkspace('Alt Werkstatt AG');
  w.cat('MASCH');
  w.cat('FAHRZ');
  const loc = createAssetLocation(w.ctx, { code: 'HALLE', name: 'Werkhalle', idempotencyKey: 'loc' });
  assert.equal(loc.ok, true, JSON.stringify(loc));
  return { ...w, locationId: loc.location.id };
}

test('the dry run writes nothing, not even an idempotency record, and plans every row', () => {
  const w = setup();
  const before = counts(w.store, w.workspaceId);
  const r = assetImport(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-dry' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.committed, false);
  assert.deepEqual(r.rows.map((x) => x.status), ['create', 'create', 'create']);
  assert.deepEqual(r.totals, { rows: 3, create: 3, exists: 0, error: 0, costRappen: 8_900_000, accumulatedDeprRappen: 3_800_000, netBookValueRappen: 5_100_000 });
  assert.deepEqual(counts(w.store, w.workspaceId), before);
  // The same key may still commit: the dry run memoised nothing.
  const c = assetImport(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-dry', commit: true });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.committed, true);
});

test('per-row errors: unknown category, accumulated above cost, a number twice, a bad date, an unknown location', () => {
  const w = setup();
  const rows = [
    { number: 'X-1', name: 'A', categoryCode: 'NOPE', acquisitionDate: '2020-01-01', costRappen: 100_000 },
    { number: 'X-2', name: 'B', categoryCode: 'MASCH', acquisitionDate: '2020-01-01', costRappen: 100_000, accumulatedDeprRappen: 100_001 },
    { number: 'X-3', name: 'C', categoryCode: 'MASCH', acquisitionDate: '2020-01-01', costRappen: 100_000 },
    { number: 'x-3', name: 'D', categoryCode: 'MASCH', acquisitionDate: '2020-01-01', costRappen: 100_000 },
    { number: 'X-5', name: 'E', categoryCode: 'MASCH', acquisitionDate: '01/01/2020', costRappen: 100_000 },
    { number: 'X-6', name: 'F', categoryCode: 'MASCH', acquisitionDate: '2027-01-01', costRappen: 100_000 },
    { number: 'X-7', name: 'G', categoryCode: 'MASCH', acquisitionDate: '2020-01-01', costRappen: 100_000, location: 'KELLER' },
  ];
  const r = assetImport(w.ctx, { rows, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'k' });
  assert.equal(r.ok, true);
  const codes = r.rows.map((x) => x.errors.map((e) => e.code).join(','));
  assert.deepEqual(codes, ['unknown_category', 'exceeds_cost', '', 'duplicate_in_file', 'invalid_date', 'after_cutover', 'unknown_location']);
  assert.equal(r.totals.error, 6);
  // A commit of a plan with errors is refused whole and writes nothing.
  const before = counts(w.store, w.workspaceId);
  const c = assetImport(w.ctx, { rows, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'k', commit: true });
  assert.equal(c.error, 'import_has_errors');
  assert.deepEqual(counts(w.store, w.workspaceId), before);
});

test('the dry run carries the engine refusals: a locked cutover period, a missing or wrong offset account', () => {
  const w = setup();
  const lock = lockPeriod(w.ctx, { period: '2026-01', kind: 'hard', idempotencyKey: 'lk' });
  assert.equal(lock.ok, true, JSON.stringify(lock));
  const r = assetImport(w.ctx, { rows: ROWS.slice(0, 1), cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'k' });
  assert.equal(r.rows[0].status, 'error');
  assert.equal(r.rows[0].errors[0].code, 'period_locked');
  const noOffset = assetImport(w.ctx, { rows: ROWS.slice(0, 1), cutoverDate: '2025-12-31', idempotencyKey: 'k2' });
  assert.equal(noOffset.rows[0].errors[0].code, 'invalid_offset_account');
  const pnl = assetImport(w.ctx, { rows: ROWS.slice(0, 1), cutoverDate: '2025-12-31', offsetAccountId: w.acc('6800'), idempotencyKey: 'k3' });
  assert.equal(pnl.rows[0].errors[0].code, 'invalid_offset_account');
  // A fully depreciated row needs no offset account (no book value to carry).
  const full = assetImport(w.ctx, { rows: ROWS.slice(2), cutoverDate: '2025-12-31', idempotencyKey: 'k4' });
  assert.equal(full.rows[0].status, 'create');
});

test('commit: each asset is created and opened with one balanced journal and one opening row', () => {
  const w = setup();
  const before = counts(w.store, w.workspaceId);
  const r = assetImport(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-1', commit: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = counts(w.store, w.workspaceId);
  assert.equal(after.asset - before.asset, 3);
  assert.equal(after.txn - before.txn, 3);
  assert.equal(after.journal - before.journal, 3);

  for (const row of r.rows) {
    assert.ok(row.assetId && row.transactionId && row.journalEntryId, JSON.stringify(row));
    const t = w.store.db.prepare('SELECT * FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(w.workspaceId, row.transactionId);
    assert.equal(t.type, 'opening');
    assert.equal(t.date, '2026-01-01');
    assert.equal(t.delta_cost_rappen, row.costRappen);
    assert.equal(t.delta_accum_depr_rappen, row.accumulatedDeprRappen);
    assert.match(t.description, /angeschafft \d{4}-\d{2}-\d{2}/);
    const lines = w.store.db.prepare('SELECT debit_minor AS debit, credit_minor AS credit FROM journal_line WHERE entry_id = ?').all(row.journalEntryId);
    const dr = lines.reduce((s, l) => s + l.debit, 0);
    const cr = lines.reduce((s, l) => s + l.credit, 0);
    assert.equal(dr, cr, 'balanced');
    assert.equal(dr, row.costRappen);
    const a = w.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(w.workspaceId, row.assetId);
    assert.equal(a.status, 'active');
    assert.equal(a.net_book_value_rappen, row.costRappen - row.accumulatedDeprRappen);
  }
  const drehbank = w.store.db.prepare("SELECT location_id FROM asset WHERE workspace_id = ? AND number = 'ALT-001'").get(w.workspaceId);
  assert.equal(drehbank.location_id, w.locationId);
  // The category code matched case-insensitively.
  const van = w.store.db.prepare("SELECT useful_life_months, depreciation_method FROM asset WHERE workspace_id = ? AND number = 'ALT-002'").get(w.workspaceId);
  assert.equal(van.useful_life_months, 96);
  assert.equal(van.depreciation_method, 'straight_line');

  // The Anlagespiegel carries the import as Zugänge with the accumulated as a transfer in, and foots.
  const s = assetScheduleReport(w.ctx, { year: '2026' });
  assert.equal(s.total.additionsRappen, 8_900_000);
  assert.equal(s.total.accumTransferredInRappen, 3_800_000);
  assert.equal(s.total.depreciationRappen, 0);
  assert.equal(s.total.closingNbvRappen, 5_100_000);
});

test('INVARIANT idempotent on rows: a replay posts nothing; a re-import under a new key creates nothing', () => {
  const w = setup();
  const input = { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-2', commit: true };
  const first = assetImport(w.ctx, input);
  assert.equal(first.ok, true, JSON.stringify(first));
  const mid = counts(w.store, w.workspaceId);
  const replay = assetImport(w.ctx, input);
  assert.deepEqual(replay, first);
  assert.deepEqual(counts(w.store, w.workspaceId), mid);

  const again = assetImport(w.ctx, { ...input, idempotencyKey: 'imp-2-new' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(again.rows.map((x) => x.status), ['exists', 'exists', 'exists']);
  assert.equal(again.totals.create, 0);
  const end = counts(w.store, w.workspaceId);
  assert.equal(end.journal, mid.journal);
  assert.equal(end.txn, mid.txn);
  assert.equal(end.asset, mid.asset);
});

test('INVARIANT append-only: an imported opening row can be neither updated nor deleted', () => {
  const w = setup();
  const r = assetImport(w.ctx, { rows: ROWS.slice(0, 1), cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-3', commit: true });
  const id = r.rows[0].transactionId;
  assert.throws(() => w.store.db.prepare('UPDATE asset_transaction SET delta_cost_rappen = 1 WHERE id = ?').run(id), /asset_transaction_immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM asset_transaction WHERE id = ?').run(id), /asset_transaction_immutable/);
  const je = r.rows[0].journalEntryId;
  assert.throws(() => w.store.db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(je));
});

test('INVARIANT §H-TENANT: another workspace\'s category is unknown, and its counts never move', () => {
  const w = setup();
  const other = makeWorkspace('Andere GmbH', { store: w.store, clock: w.clock, ids: w.ids });
  other.cat('NURDORT');
  const otherBefore = counts(w.store, other.workspaceId);
  const r = assetImport(w.ctx, {
    rows: [{ number: 'T-1', name: 'Fremd', categoryCode: 'NURDORT', acquisitionDate: '2020-01-01', costRappen: 100_000 }],
    cutoverDate: '2026-01-01',
    offsetAccountId: w.acc('2979'),
    idempotencyKey: 'imp-t',
  });
  assert.equal(r.rows[0].errors[0].code, 'unknown_category');
  // A foreign offset account is refused by the opening verb (§H-TENANT on the account too).
  const foreign = assetImport(w.ctx, { rows: ROWS.slice(0, 1), cutoverDate: '2026-01-01', offsetAccountId: other.acc('2979'), idempotencyKey: 'imp-t2' });
  assert.equal(foreign.rows[0].errors[0].code, 'invalid_offset_account');
  const c = assetImport(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-t3', commit: true });
  assert.equal(c.ok, true);
  assert.deepEqual(counts(w.store, other.workspaceId), otherBefore);
  // The same numbers are free in the other workspace (number uniqueness is per workspace).
  other.cat('MASCH');
  const o = assetImport(other.ctx, { rows: [ROWS[2]], cutoverDate: '2026-01-01', idempotencyKey: 'imp-o', commit: true });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.rows[0].status, 'create');
});

test('the commit is atomic: a row that fails inside it rolls every row back', () => {
  const w = setup();
  const before = counts(w.store, w.workspaceId);
  // The plan passes (an offset account is only judged by the opening), the second row fails at commit:
  // an income account cannot take the book value.
  const rows = [ROWS[2], ROWS[0]];
  const r = assetImport(w.ctx, { rows, cutoverDate: '2026-01-01', offsetAccountId: w.acc('3200'), idempotencyKey: 'imp-atomic', commit: true });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'import_row_failed');
  assert.equal(r.index, 1);
  assert.deepEqual(counts(w.store, w.workspaceId), before);
  // The key was not memoised: the corrected call goes through.
  const ok = assetImport(w.ctx, { rows, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'imp-atomic', commit: true });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test('CSV: German headers, CHF amounts, Swiss dates, years and percent', () => {
  const w = setup();
  const csv = [
    'Nummer;Bezeichnung;Kategorie;Anschaffungsdatum;Anschaffungswert;Kumulierte Abschreibung;Methode;Nutzungsdauer;Standort;Notiz',
    "ALT-010;Fräse \"Typ 3\";MASCH;01.03.2021;CHF 48'000.00;24'000;linear;8;Werkhalle;egal",
    'ALT-011;Kopierer;MASCH;2022-02-01;1200,50;0;;5;;',
  ].join('\r\n');
  const parsed = parseImportCsv(csv);
  assert.equal(parsed.rows[0].costRappen, 4_800_000);
  assert.equal(parsed.rows[0].acquisitionDate, '2021-03-01');
  assert.equal(parsed.rows[0].usefulLifeMonths, 96);
  assert.equal(parsed.rows[0].name, 'Fräse Typ 3');
  assert.equal(parsed.rows[1].costRappen, 120_050);
  const r = assetImport(w.ctx, { csv, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'csv', commit: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.rows.map((x) => x.status), ['create', 'create']);
  const bad = parseImportCsv('Nummer;Anschaffungswert\nA;zwölf');
  assert.equal(bad.errors[0].errors[0].code, 'invalid_amount');
});

test('parseChf is string arithmetic: no float drift', () => {
  assert.equal(parseChf("1'234.55"), 123_455);
  assert.equal(parseChf('1234,5'), 123_450);
  assert.equal(parseChf('0.1'), 10);
  assert.equal(parseChf('-12.30'), -1230);
  assert.equal(parseChf('1.234.567,89'), 123_456_789);
  assert.equal(parseChf('CHF 900'), 90_000);
  assert.equal(parseChf('abc'), null);
});

test('assets.import_error_rows = skip takes over the good rows and lists the others (D172, default refuse)', () => {
  const w = setup();
  const rows = [ROWS[0], { number: 'BAD-1', name: 'Kaputt', categoryCode: 'NOPE', acquisitionDate: '2020-01-01', costRappen: 100 }];
  const input = { rows, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), idempotencyKey: 'skip-1', commit: true };
  const refused = assetImport(w.ctx, input);
  assert.equal(refused.error, 'import_has_errors');
  assert.equal(refused.setting, 'assets.import_error_rows');
  const set = settingsSet(w.ctx, { key: 'assets.import_error_rows', value: 'skip', idempotencyKey: 'set-skip' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const before = counts(w.store, w.workspaceId);
  const r = assetImport(w.ctx, input);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.rows.map((x) => x.status), ['create', 'error']);
  assert.ok(r.rows[0].journalEntryId);
  assert.equal(r.rows[1].journalEntryId, undefined);
  const after = counts(w.store, w.workspaceId);
  assert.equal(after.asset - before.asset, 1);
  assert.equal(after.journal - before.journal, 1);
});

test('asset_import_check, the read twin, never commits whatever the input says', () => {
  const w = setup();
  const before = counts(w.store, w.workspaceId);
  const r = assetImportCheck(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', offsetAccountId: w.acc('2979'), commit: true, idempotencyKey: 'chk' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.committed, false);
  assert.equal(r.totals.create, 3);
  assert.deepEqual(counts(w.store, w.workspaceId), before);
});

test('input guards: the cutover date, the rows, the key on a commit', () => {
  const w = setup();
  assert.equal(assetImport(w.ctx, { rows: ROWS }).error, 'invalid_input');
  assert.equal(assetImport(w.ctx, { cutoverDate: '2026-01-01' }).error, 'invalid_input');
  assert.equal(assetImport(w.ctx, { rows: [], cutoverDate: '2026-01-01' }).error, 'invalid_input');
  assert.equal(assetImport(w.ctx, { rows: ROWS, cutoverDate: '2026-01-01', commit: true }).error, 'invalid_input');
});
