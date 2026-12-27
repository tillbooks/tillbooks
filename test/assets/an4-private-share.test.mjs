/**
 * D241 an-ch-private-use (US-H01.25, US-H04.15): the private share of a business vehicle, per month, VAT
 * included. Money-path invariants: off by default, idempotent on ROWS (a month is never booked twice),
 * append-only (the undo is a reversing entry plus a reversal row), §H-TENANT, and the entry is owned by
 * its reverse verb so a raw reverse_entry cannot strand the rows.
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
import { ledgerPorts, reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import {
  createAssetCategory,
  createAsset,
  assetAcquire,
  assetPrivateSharePreview,
  assetPrivateSharePost,
  assetPrivateShareReverse,
  assetPrivateShareList,
  assetDispose,
} from '../../dist/core/assets/index.js';

const AT = '2026-08-07T00:00:00.000Z';

function setup(shared, { vat = false } = {}) {
  const clock = fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: shared ? 'Erfundene Zweitfirma GmbH' : 'Erfundene Kurierfirma' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  if (vat) {
    seedTaxCodes(ctx);
    store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  }
  const cat = createAssetCategory(ctx, {
    code: 'FZG', name: 'Fahrzeuge', depreciationMethod: 'declining_balance', decliningRateBp: 4000, usefulLifeMonths: 60,
    glAssetAccountId: acc('1530'), glAccumDeprAccountId: acc('1539'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: 'cat',
  }).category;
  let n = 0;
  /** A van at CHF 40'000.00 net: 0.9 % is CHF 360.00 a month. */
  const van = (over = {}) => {
    n += 1;
    const a = createAsset(ctx, { categoryId: cat.id, name: `Lieferwagen ${n}`, acquisitionDate: '2026-03-15', acquisitionCostRappen: 4_000_000, privateShareBp: 90, idempotencyKey: `van-${n}`, ...over });
    assert.equal(a.ok, true, JSON.stringify(a));
    const cost = over.acquisitionCostRappen ?? 4_000_000;
    const acq = assetAcquire(ctx, { assetId: a.asset.id, date: over.acquisitionDate ?? '2026-03-15', acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: `acq-${n}` });
    assert.equal(acq.ok, true, JSON.stringify(acq));
    return a.asset.id;
  };
  const setSetting = (key, value) => assert.equal(settingsSet(ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${String(value)}` }).ok, true);
  const lines = (entryId) =>
    store.db.prepare('SELECT a.number AS number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS taxCode FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ?').all(entryId);
  const entries = () => store.db.prepare("SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'asset_private_share'").get(workspaceId).n;
  return { ctx, store, ids, workspaceId, acc, van, setSetting, lines, entries };
}

test('an-ch-private-use: off by default, and only a flagged vehicle is charged', () => {
  const w = setup();
  w.van();
  w.van({ privateShareBp: null });
  assert.equal(assetPrivateSharePreview(w.ctx, { period: '2026-03' }).error, 'setting_off');
  w.setSetting('assets.private_use', true);
  const p = assetPrivateSharePreview(w.ctx, { period: '2026-03' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.preview.lines.length, 1);
  assert.equal(p.preview.lines[0].grossRappen, 36_000);
});

test('an-ch-private-use: the minimum of CHF 150 applies to a cheap vehicle', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  w.van({ acquisitionCostRappen: 1_000_000 }); // 0.9 % = 90.00, below the minimum
  assert.equal(assetPrivateSharePreview(w.ctx, { period: '2026-04' }).preview.lines[0].grossRappen, 15_000);
});

test('an-ch-private-use: an effektiv book splits out the VAT it contains, Dr 2850 / Cr 6200 and 2200', () => {
  const w = setup(undefined, { vat: true });
  w.setSetting('assets.private_use', true);
  w.van();
  const r = assetPrivateSharePost(w.ctx, { period: '2026-Q2', idempotencyKey: 'q2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.lines.length, 3, 'April to June');
  assert.equal(r.totalRappen, 108_000);
  // 360.00 gross contains 26.98 VAT at 8.1 % (360 x 8.1 / 108.1), three times.
  assert.equal(r.taxRappen, 3 * 2_698);
  const ls = w.lines(r.post.journalEntryId);
  assert.equal(ls.find((l) => l.number === '2850').debit, 108_000);
  assert.equal(ls.filter((l) => l.number === '6200').reduce((s, l) => s + l.credit, 0), 108_000 - 3 * 2_698);
  assert.ok(ls.filter((l) => l.number === '6200').every((l) => l.taxCode === 'UST81'));
  assert.equal(ls.find((l) => l.number === '2200').credit, 3 * 2_698);
  const date = w.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(r.post.journalEntryId).date;
  assert.equal(date, '2026-06-30');
});

test('an-ch-private-use: a month is never booked twice, by replay or by an overlapping period (idempotent on rows)', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  w.van();
  const first = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' }).post.id, first.post.id, 'replay');
  const again = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr-2' });
  assert.equal(again.ok, true);
  assert.equal(again.post, null, 'April stands, nothing new');
  const q2 = assetPrivateSharePost(w.ctx, { period: '2026-Q2', idempotencyKey: 'q2' });
  assert.deepEqual(q2.lines.map((l) => l.month), ['2026-05', '2026-06']);
  assert.equal(w.entries(), 2);
  // The March month of purchase counts (the start month).
  assert.deepEqual(assetPrivateSharePreview(w.ctx, { period: '2026-03' }).preview.lines.map((l) => l.month), ['2026-03']);
});

test('an-ch-private-use: the undo reverses the entry, keeps the rows, and frees the months; a raw reverse_entry is refused', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  w.van();
  const r = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' });
  const raw = reverseEntry(w.ctx, { entryId: r.post.journalEntryId, idempotencyKey: 'raw' });
  assert.equal(raw.ok, false, 'owned by asset_private_share_reverse');
  assert.equal(assetPrivateShareReverse(w.ctx, { postId: r.post.id, idempotencyKey: 'u0' }).error, 'invalid_input', 'a reason is required');
  const u = assetPrivateShareReverse(w.ctx, { postId: r.post.id, date: '2026-04-30', reason: 'Falscher Satz', idempotencyKey: 'u' });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(assetPrivateShareReverse(w.ctx, { postId: r.post.id, reason: 'nochmals', idempotencyKey: 'u2' }).error, 'already_reversed');
  assert.equal(w.store.db.prepare('SELECT count(*) AS n FROM asset_private_share_line WHERE workspace_id = ?').get(w.workspaceId).n, 1, 'the rows stay');
  assert.throws(() => w.store.db.prepare('DELETE FROM asset_private_share_line').run(), /immutable/);
  const rebook = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr-again' });
  assert.equal(rebook.lines.length, 1, 'April may be booked again');
});

test('an-ch-private-use: the undo of a month that has not ended lands on the posting\'s own day, never before it', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  w.van();
  const today = AT.slice(0, 10);
  const r = assetPrivateSharePost(w.ctx, { period: today.slice(0, 7), idempotencyKey: 'now' });
  const dayOf = (id) => w.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(id).date;
  const posted = dayOf(r.post.journalEntryId);
  assert.ok(posted > today, 'the share is dated at the end of its month');
  const u = assetPrivateShareReverse(w.ctx, { postId: r.post.id, reason: 'Falscher Satz', idempotencyKey: 'u' });
  assert.equal(u.ok, true, JSON.stringify(u));
  const mirror = w.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(r.post.journalEntryId).id;
  assert.equal(dayOf(mirror), posted);
});

test('an-ch-private-use: a line left out needs a reason, and another workspace sees nothing (§H-TENANT)', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  const id = w.van();
  assert.equal(assetPrivateSharePreview(w.ctx, { period: '2026-04', excludeAssetIds: [id] }).error, 'invalid_input');
  assert.equal(assetPrivateSharePreview(w.ctx, { period: '2026-04', excludeAssetIds: [id], excludeReason: 'Ferien' }).preview.lines.length, 0);
  const other = setup({ store: w.store, ids: w.ids });
  other.setSetting('assets.private_use', true);
  assert.equal(assetPrivateSharePreview(other.ctx, { period: '2026-04' }).preview.lines.length, 0);
  const r = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' });
  assert.equal(assetPrivateShareReverse(other.ctx, { postId: r.post.id, reason: 'fremd', idempotencyKey: 'x' }).error, 'not_found');
});

test('an-ch-private-use: a Saldo book books the share without a VAT leg and says so', () => {
  const w = setup();
  w.store.db.prepare("UPDATE workspace SET vat_method = 'saldo', vat_accounting = 'soll' WHERE id = ?").run(w.workspaceId);
  w.setSetting('assets.private_use', true);
  w.van();
  const r = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.warnings.some((x) => x.code === 'private_share_vat_by_hand'));
  assert.equal(r.taxRappen, 0);
  assert.ok(!w.lines(r.post.journalEntryId).some((l) => l.number === '2200'));
});

// --- an-ch-vat-zeitwert (MWSTG 31, 32): a read beside the books ----------------------------------------

test('an-ch-vat-zeitwert: the input tax falls by a fifth a year for a movable good and a twentieth for an immovable one', async () => {
  const { assetInputTaxZeitwert, zeitwertYears, zeitwertRappen } = await import('../../dist/core/assets/index.js');
  assert.equal(zeitwertYears('2024-06-15', '2026-06-14', 'full_years'), 1);
  assert.equal(zeitwertYears('2024-06-15', '2026-06-15', 'full_years'), 2);
  assert.equal(zeitwertYears('2024-06-15', '2026-03-01', 'started_years'), 3);
  assert.equal(zeitwertYears('2024-06-15', '2026-03-01', 'tax_periods'), 2);
  assert.equal(zeitwertRappen(324_000, 2, 'movable'), 194_400, 'three fifths left');
  assert.equal(zeitwertRappen(324_000, 7, 'movable'), 0, 'never below zero');
  assert.equal(zeitwertRappen(2_000_000, 5, 'immovable'), 1_500_000, 'fifteen twentieths left');
  const w = setup();
  w.van({ inputTaxRappen: 324_000, acquisitionDate: '2024-03-15' });
  assert.equal(assetInputTaxZeitwert(w.ctx, { asOfDate: '2026-06-30' }).error, 'setting_off');
  w.setSetting('assets.input_tax_tracking', true);
  const r = assetInputTaxZeitwert(w.ctx, { asOfDate: '2026-06-30' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.assets.length, 1);
  // MWSTV Art. 70 Abs. 2 (default): 2024 counts whole, 2025 counts, the running 2026 does not.
  assert.equal(r.yearsMode, 'tax_periods');
  assert.equal(r.assets[0].yearsCounted, 2);
  assert.equal(r.assets[0].zeitwertInputTaxRappen, 194_400);
  assert.equal(assetInputTaxZeitwert(w.ctx, { asOfDate: '2026-12-31' }).assets[0].yearsCounted, 3, 'a change on the last day counts that period');
  assert.equal(assetInputTaxZeitwert(w.ctx, { asOfDate: '2024-12-30' }).assets[0].yearsCounted, 0, 'the first period, still running');
  w.setSetting('assets.zeitwert_years', 'full_years');
  assert.equal(assetInputTaxZeitwert(w.ctx, { asOfDate: '2026-03-14' }).assets[0].yearsCounted, 1, 'completed twelve-month periods');
  w.setSetting('assets.zeitwert_years', 'started_years');
  assert.equal(assetInputTaxZeitwert(w.ctx, { asOfDate: '2026-06-30' }).assets[0].zeitwertInputTaxRappen, 129_600, '2024, 2025 and 2026 begun');
  const other = setup({ store: w.store, ids: w.ids });
  other.setSetting('assets.input_tax_tracking', true);
  assert.equal(assetInputTaxZeitwert(other.ctx, { asOfDate: '2026-06-30' }).assets.length, 0, '§H-TENANT');
});

test('an-ch-private-use: the list names the standing postings with their lines, a reversed one only on request', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  w.van();
  const apr = assetPrivateSharePost(w.ctx, { period: '2026-04', idempotencyKey: 'apr' });
  const may = assetPrivateSharePost(w.ctx, { period: '2026-05', idempotencyKey: 'may' });
  assert.equal(assetPrivateShareReverse(w.ctx, { postId: apr.post.id, reason: 'Testfall', idempotencyKey: 'u' }).ok, true);
  const standing = assetPrivateShareList(w.ctx, {});
  assert.deepEqual(standing.posts.map((p) => p.id), [may.post.id]);
  assert.equal(standing.posts[0].lines[0].grossRappen, 36_000);
  const all = assetPrivateShareList(w.ctx, { includeReversed: true });
  assert.deepEqual(all.posts.map((p) => [p.period, p.reversed]), [['2026-05', false], ['2026-04', true]]);
  const other = setup({ store: w.store, ids: w.ids });
  assert.equal(assetPrivateShareList(other.ctx, { includeReversed: true }).total, 0, '§H-TENANT');
});

test('an-ch-private-use: a vehicle disposed of keeps its share for the months it was held, up to the disposal month (critic 25.11 P3)', () => {
  const w = setup();
  w.setSetting('assets.private_use', true);
  const id = w.van();
  const d = assetDispose(w.ctx, { assetId: id, disposalDate: '2026-06-30', proceedsRappen: 0, reason: 'Schrott', idempotencyKey: 'dd' });
  assert.equal(d.ok, true, JSON.stringify(d));
  const q2 = assetPrivateSharePreview(w.ctx, { period: '2026-Q2' });
  assert.deepEqual(q2.preview.lines.map((l) => l.month), ['2026-04', '2026-05', '2026-06'], 'held through June');
  assert.deepEqual(assetPrivateSharePreview(w.ctx, { period: '2026-Q3' }).preview.lines, [], 'nothing after the disposal month');
  const p = assetPrivateSharePost(w.ctx, { period: '2026', idempotencyKey: 'y' });
  assert.deepEqual(p.lines.map((l) => l.month), ['2026-03', '2026-04', '2026-05', '2026-06'], 'March (bought) to June (disposed)');
  assert.equal(assetPrivateSharePost(w.ctx, { period: '2026', idempotencyKey: 'y2' }).post, null, 'a month is never booked twice');
});
