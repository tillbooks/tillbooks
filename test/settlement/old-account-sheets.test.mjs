/**
 * Generation 43: an account sheet filed before TILL noted payers on a file is withheld from an agent like a new one.
 * Synthetic by construction: every person, source, id and amount here is invented for this file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { getAction } from '../../dist/api/registry.js';
import { addFilingRowFor } from '../../dist/core/files/files.js';
import { fixedClock } from '../../dist/core/clock.js';
import { markOldAccountSheets } from '../../dist/core/reportbuilder/oldAccountSheets.js';
import { importSettlement, setSettlementTemplate } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { settlementWorld, secondWorkspace, templateKinds, must, PROCESSOR } from './support.mjs';

const PAYER = 'Zwirbelina Quastenfux';

function sale(t) {
  const { ctx } = t;
  must(settingsSet(ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'test world', idempotencyKey: 'payer-in-text' }));
  must(setSettlementTemplate(ctx, { system: 'Kurswerk', processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds(t), idempotencyKey: 'tpl' }));
  const event = {
    id: 'k:s1', kind: 'sale', day: '2026-07-03', currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 },
    description: 'Kauf', counterparty: PAYER, refs: { counterpartyName: PAYER, orderId: 'order-1' },
  };
  const more = Array.from({ length: 12 }, (_, i) => ({ ...event, id: `k:m${i}`, day: `2026-03-${i + 10}`, refs: { orderId: `order-m${i}` }, counterparty: null }));
  must(importSettlement(ctx, { settlement: { schema: 'till-settlement/v1', source: { system: 'Kurswerk', processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [event, ...more] }, idempotencyKey: 'imp' }));
}

const as = (t, actor) => (verb, input) => getAction(verb).run({ store: t.store, clock: t.clock, ids: t.ids, actor }, { workspaceId: t.workspaceId, ...input });
let n = 0;
const YEAR = { period: { mode: 'fixed', from: '2026-01-01', to: '2026-12-31' }, compare: 'none' };
/** Save a report and run it; an account sheet unless `source` says otherwise. */
function report(t, { retain = true, format = 'csv', source = 'general_ledger', account = '1095', ...extra } = {}) {
  n += 1;
  const statement = source === 'general_ledger' ? { statement: { ...YEAR, accountId: t.acc(account) } } : {};
  const id = must(as(t, 'user')('reports_save', { name: `Bericht ${n}`, source, format, idempotencyKey: `save-${n}`, ...statement, ...extra })).report.id;
  const key = `run-${n}`;
  const run = must(as(t, 'user')('reports_run', { reportId: id, retain, idempotencyKey: key }));
  return { report: id, key, fileId: run.documentId, runId: run.artifactRef };
}
const LIST = { source: 'ar_open_items', columns: ['customerName', 'openMinor'] };
/** Each up to a day of its own, so with a turnover of its own: the same bytes are one content, and that has one mark. */
const pnlOf = (day) => ({ source: 'income_statement', statement: { ...YEAR, period: { mode: 'fixed', from: '2026-01-01', to: `2026-03-${day}` } } });

/** The book as an older TILL left it: no mark, and the link from a file to its run refused, so neither filed nor remembered. */
function old(t) {
  const { db } = t.store;
  db.exec('UPDATE report_runs SET names_payers = 0');
  db.exec('UPDATE stored_file_blob SET names_payers = 0');
  assert.ok(db.prepare("DELETE FROM idempotency WHERE verb = 'files_link' AND key LIKE '%reportrun\\_%-link%' ESCAPE '\\'").run().changes > 0);
  db.exec("UPDATE stored_file SET entity_kind = NULL, entity_id = NULL, retention_until = NULL, retention_source = NULL, retention_statutory_until = NULL WHERE entity_kind = 'report_run'");
}
const mend = (t) => markOldAccountSheets(t.store.db);
const read = (t, fileId, actor = 'agent') => as(t, actor)('files_get_content', { fileId });
const text = (r) => Buffer.from(must(r).contentBase64, 'base64').toString('latin1');
const withheld = (t, fileId) => {
  const r = read(t, fileId);
  return r.ok ? false : r.reason === 'names_payers';
};

test('[INVARIANT] an old account sheet names its payer to an agent until the book is mended, and to nobody but a person after', () => {
  const t = settlementWorld();
  sale(t);
  const kept = report(t);
  const bare = report(t, { retain: false });
  old(t);
  const again = () => as(t, 'agent')('reports_run', { reportId: bare.report, retain: false, idempotencyKey: bare.key });
  assert.match(text(read(t, kept.fileId)), /Quastenfux/, 'the gap, as it was');
  assert.equal(again().ok, true);

  assert.deepEqual(mend(t), { runs: 2, files: 1 });
  assert.ok(withheld(t, kept.fileId));
  assert.deepEqual([again().error, again().reason], ['permission_denied', 'names_payers']);
  assert.match(text(read(t, kept.fileId, 'user')), /Quastenfux/);
  assert.deepEqual(mend(t), { runs: 0, files: 0 }, 'a second time finds nothing');
});

test('[INVARIANT] a kept sheet is marked although its report, or only its run, was deleted since', () => {
  for (const format of ['csv', 'pdf']) {
    const t = settlementWorld();
    sale(t);
    const gone = report(t, { format });
    const runless = report(t, { format });
    old(t);
    must(as(t, 'user')('reports_delete', { reportId: gone.report, confirmed: true, idempotencyKey: `del-${format}` }));
    t.store.db.prepare('DELETE FROM report_run_artifact WHERE run_id = ?').run(runless.runId);
    assert.equal(t.store.db.prepare('DELETE FROM report_runs WHERE id = ?').run(runless.runId).changes, 1);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 0);
    assert.ok(read(t, gone.fileId).ok && read(t, runless.fileId).ok, format);
    // Another name, another folder: how the file came in decides, not what it is called.
    t.store.db.prepare("UPDATE stored_file SET filename = 'umbenannt', title = 'Umbenannt' WHERE id = ?").run(gone.fileId);
    mend(t);
    assert.deepEqual([withheld(t, gone.fileId), withheld(t, runless.fileId)], [true, true], format);
    assert.ok(read(t, gone.fileId, 'user').ok);
  }
});

test('a kind that cannot name a payer stays open while its run and report stand, and is marked once they are gone', () => {
  const t = settlementWorld();
  sale(t);
  const list = report(t, LIST);
  const pnl = report(t, pnlOf(10));
  const deleted = report(t, pnlOf(11));
  // The same bytes filed once more, as a payment does with its receipt: no upload, so nothing is remembered of it, and the
  // name goes along. The upload of the run is remembered, so the name is not asked.
  const twin = addFilingRowFor(t.ctx, pnl.fileId);
  old(t);
  must(as(t, 'user')('reports_delete', { reportId: deleted.report, confirmed: true, idempotencyKey: 'del' }));
  mend(t);
  assert.deepEqual([list.fileId, pnl.fileId, twin, deleted.fileId].map((id) => withheld(t, id)), [false, false, false, true]);
});

test('a receipt a person uploaded stays open, also under a name or a key like a report\'s', () => {
  const t = settlementWorld();
  sale(t);
  const sheet = report(t);
  const upload = (more) =>
    must(as(t, 'user')('files_upload', { filename: 'beleg.csv', mime: 'text/csv', contentBase64: Buffer.from(`Beleg ${(n += 1)}`).toString('base64'), kind: 'other', idempotencyKey: `up-${n}`, ...more })).file.id;
  const plain = upload({});
  const named = upload({ filename: `${sheet.report}-${sheet.runId}.csv` });
  const keyed = upload({ idempotencyKey: 'reportrun_999-file' });
  old(t);
  mend(t);
  assert.deepEqual([sheet.fileId, plain, named, keyed].map((id) => withheld(t, id)), [true, false, false, false]);
});

test('a report that was an account sheet once, or whose history has a hole, proves nothing', () => {
  const t = settlementWorld();
  sale(t);
  const { db } = t.store;
  const became = report(t);
  must(as(t, 'user')('reports_update', { reportId: became.report, patch: pnlOf(12), idempotencyKey: 'turn' }));
  assert.equal(db.prepare('SELECT source FROM saved_reports WHERE id = ?').get(became.report).source, 'income_statement');
  const always = report(t, pnlOf(13));
  must(as(t, 'user')('reports_update', { reportId: always.report, patch: { name: 'Neu benannt' }, idempotencyKey: 'name' }));
  const hole = report(t, pnlOf(14));
  must(as(t, 'user')('reports_update', { reportId: hole.report, patch: { name: 'Zwei' }, idempotencyKey: 'two' }));
  db.prepare('DELETE FROM saved_report_versions WHERE report_id = ? AND version = 1').run(hole.report);
  const broken = report(t, pnlOf(15));
  must(as(t, 'user')('reports_update', { reportId: broken.report, patch: { name: 'Drei' }, idempotencyKey: 'three' }));
  db.prepare("UPDATE saved_report_versions SET state = '{' WHERE report_id = ? AND version = 1").run(broken.report);
  const unknown = report(t, pnlOf(16));
  db.prepare("UPDATE saved_reports SET source = 'something_later' WHERE id = ?").run(unknown.report);
  old(t);
  mend(t);
  assert.deepEqual([became, always, hole, broken, unknown].map((r) => withheld(t, r.fileId)), [true, false, true, true, true]);
});

test('a clean report of which no two moments are alike stays open, whether it was changed since or not', () => {
  const made = settlementWorld();
  let ticks = 0;
  const t = { ...made, clock: { ...made.clock, now: () => new Date(Date.parse('2026-10-05T08:00:00.000Z') + (ticks += 1)).toISOString() } };
  sale(t);
  const still = report(t, pnlOf(10));
  const renamed = report(t, pnlOf(11));
  const copy = must(as(t, 'user')('reports_duplicate', { reportId: still.report, idempotencyKey: 'copy' })).report.id;
  must(as(t, 'user')('reports_update', { reportId: copy, patch: pnlOf(13), idempotencyKey: 'copy-day' }));
  const copied = must(as(t, 'user')('reports_run', { reportId: copy, retain: true, idempotencyKey: 'copy-run' })).documentId;
  must(as(t, 'user')('reports_update', { reportId: renamed.report, patch: { name: 'Neu benannt' }, idempotencyKey: 'name' }));
  const { db } = t.store;
  const slip = db.prepare('SELECT COUNT(*) AS n FROM saved_reports r JOIN saved_report_versions v ON v.report_id = r.id AND v.version = 1 WHERE v.created_at <> r.created_at').get().n;
  assert.equal(slip, 3, 'the clock moves between the report and its first state');
  // A report from before the states were kept, changed then and again later: its first state was filled in, and what was before is not known.
  const filled = report(t, pnlOf(12));
  db.prepare("UPDATE saved_report_versions SET actor = NULL WHERE report_id = ?").run(filled.report);
  old(t);
  mend(t);
  assert.deepEqual([still.fileId, renamed.fileId, copied, filled.fileId].map((id) => withheld(t, id)), [false, false, false, true]);
});

test('[INVARIANT] a link somebody made under the key of a report judges nothing, and a broken memory stops no book', () => {
  const t = settlementWorld();
  sale(t);
  const sheet = report(t);
  const unread = report(t, { account: '3400' });
  old(t);
  must(as(t, 'user')('reports_delete', { reportId: unread.report, confirmed: true, idempotencyKey: 'del-unread' }));
  must(as(t, 'user')('files_link', { fileId: sheet.fileId, entityKind: 'contact', entityId: t.customerId, idempotencyKey: `${sheet.runId}-link` }));
  const { db } = t.store;
  db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, '{', 'files_link', '{', '2026-07-01'), (?, 'reportrun_77-file', 'files_upload', '{', '2026-07-01')").run(t.workspaceId, t.workspaceId);
  // A memory nobody can read says nothing: the stored name closes that file as in a restored company.
  assert.equal(db.prepare("UPDATE idempotency SET result_json = '{' WHERE verb = 'files_upload' AND key = ?").run(`${unread.runId}-file`).changes, 1);
  mend(t);
  assert.deepEqual([sheet, unread].map((r) => withheld(t, r.fileId)), [true, true]);
});

test('[INVARIANT] a restored company remembers no upload: there the stored name closes a file, and never opens one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-old-sheets-bk-'));
  try {
    const t = settlementWorld();
    sale(t);
    const { db } = t.store;
    const up = (more) => must(as(t, 'user')('files_upload', { mime: 'text/csv', contentBase64: Buffer.from(`Beleg ${(n += 1)}`).toString('base64'), kind: 'other', idempotencyKey: `up-${n}`, ...more })).file.id;
    const files = {
      gone: report(t).fileId, gonePdf: report(t, { format: 'pdf' }).fileId, cleanGone: report(t, pnlOf(10)).fileId,
      cleanStands: report(t, pnlOf(11)).fileId, stands: report(t).fileId, goneThere: report(t, { account: '3400', format: 'pdf' }).fileId, runGoneThere: report(t, pnlOf(13)).fileId, lost: report(t, { account: '3400' }).fileId,
      receipt: up({ filename: 'beleg.csv' }), like: up({ filename: 'report_2026-reportrun.csv' }),
    };
    old(t);
    for (const k of ['gone', 'gonePdf', 'cleanGone', 'lost']) {
      const id = db.prepare('SELECT report_id AS id FROM report_runs WHERE document_id = ?').get(files[k]).id;
      must(as(t, 'user')('reports_delete', { reportId: id, confirmed: true, idempotencyKey: `del-${k}` }));
    }
    // No act of TILL changes a stored name; a book where one was lost has nothing left that says what the file is.
    db.prepare("UPDATE stored_file SET filename = 'auszug.csv' WHERE id = ?").run(files.lost);
    // The clean statement filed once more, and a receipt that replaces a report file and takes over its name.
    files.cleanTwin = addFilingRowFor(t.ctx, files.cleanStands);
    files.receiptAsVersion = must(as(t, 'user')('files_new_version', { fileId: files.cleanGone, contentBase64: Buffer.from('Beleg statt Bericht').toString('base64'), idempotencyKey: 'as-version' })).file.id;
    for (const [k, id] of Object.entries(files)) db.prepare('UPDATE stored_file SET title = ? WHERE id = ?').run(k, id);
    const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'user', backupDir: dir, embedder: true, identitySource: 'local_client' };
    const bundle = must(getAction('create_backup').run(deps, { workspaceId: t.workspaceId, idempotencyKey: 'bk' })).artifactRef;
    const again = must(getAction('restore_backup').run(deps, { source: bundle, newWorkspaceName: 'Wieder da', confirmed: true, idempotencyKey: 'rs' })).workspaceId;
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?').get(again).n, 0, 'the memory stays behind');
    const there = { ...t, workspaceId: again };
    const idOf = (k) => db.prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND title = ?').get(again, k).id;
    // Deleted only after the restore: it wrote the new ids of the report and the run into the stored name.
    const fileOf = (id) => db.prepare('SELECT filename AS f FROM stored_file WHERE id = ?').get(id).f;
    const runOf = (k) => db.prepare('SELECT id, report_id AS report FROM report_runs WHERE document_id = ?').get(idOf(k));
    must(as(there, 'user')('reports_delete', { reportId: runOf('goneThere').report, confirmed: true, idempotencyKey: 'del-there' }));
    const run = runOf('runGoneThere').id;
    db.prepare('DELETE FROM report_run_artifact WHERE run_id = ?').run(run);
    db.prepare('DELETE FROM report_runs WHERE id = ?').run(run);
    assert.match(fileOf(idOf('goneThere')), /^saved_reports_\d+-report_runs_\d+\.pdf$/);
    // A receipt somebody uploads there under such a name is remembered, so its name says nothing.
    const later = must(as(there, 'user')('files_upload', { filename: 'report_1-reportrun_1.csv', mime: 'text/csv', contentBase64: Buffer.from('Beleg danach').toString('base64'), kind: 'other', idempotencyKey: 'up-later' })).file.id;
    const bytes = (s) => Buffer.from(s).toString('base64');
    const newer = must(as(there, 'user')('files_new_version', { fileId: idOf('gonePdf'), contentBase64: bytes('Beleg neu'), idempotencyKey: 'newer' })).file.id;
    const { uploadId } = must(as(there, 'user')('files_upload_begin', { filename: 'report_2-reportrun_2.csv', mime: 'text/csv', sizeBytes: Buffer.byteLength('Beleg in Teilen'), idempotencyKey: 'begin' }));
    must(as(there, 'user')('files_upload_chunk', { uploadId, seq: 0, contentBase64: bytes('Beleg in Teilen'), idempotencyKey: 'chunk' }));
    const inParts = must(as(there, 'user')('files_upload_commit', { uploadId, sha256: createHash('sha256').update('Beleg in Teilen').digest('hex'), idempotencyKey: 'commit' })).file.id;
    assert.match(text(read(there, idOf('gone'))), /Quastenfux/, 'the gap, as it was');
    mend(t);
    const closed = Object.fromEntries(Object.keys(files).map((k) => [k, withheld(there, idOf(k))]));
    assert.deepEqual(closed, { gone: true, gonePdf: true, cleanGone: true, cleanStands: false, stands: true, goneThere: true, runGoneThere: true, lost: false, receipt: false, like: false, cleanTwin: false, receiptAsVersion: true });
    assert.deepEqual([later, newer, inParts].map((id) => withheld(there, id)), [false, false, false]);
    assert.ok(read(there, idOf('gone'), 'user').ok);
    // The company it came from is judged by its memory, as before.
    assert.deepEqual(['gone', 'cleanStands', 'cleanTwin', 'lost', 'receipt', 'receiptAsVersion'].map((k) => withheld(t, files[k])), [true, false, false, true, false, false]);
    assert.deepEqual(mend(t), { runs: 0, files: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a sheet drawn since the marks keeps the answer it got then', () => {
  const t = settlementWorld();
  sale(t);
  report(t);
  old(t);
  const clean = report(t, { account: '1000' });
  const naming = report(t);
  // Filed once more, then its run gone, as after the retention: the answer is remembered with the upload, so the name is not asked.
  const twin = addFilingRowFor(t.ctx, clean.fileId);
  for (const [table, id] of [['report_run_artifact', 'run_id'], ['report_runs', 'id']]) t.store.db.prepare(`DELETE FROM ${table} WHERE ${id} = ?`).run(clean.runId);
  mend(t);
  assert.deepEqual([clean.fileId, twin, naming.fileId].map((id) => withheld(t, id)), [false, false, true]);
});

test('[INVARIANT] the same bytes in two companies: each file has the mark of its own company', () => {
  const t = settlementWorld();
  sale(t);
  const other = { ...t, ...secondWorkspace(t) };
  const sheet = report(t);
  const list = report(other, LIST);
  old(t);
  const { db } = t.store;
  const sha = db.prepare('SELECT storage_ref AS s FROM stored_file WHERE id = ?').get(sheet.fileId).s;
  const cols = db.prepare('PRAGMA table_info(stored_file_blob)').all().map((c) => c.name).filter((c) => c !== 'workspace_id').join(', ');
  db.prepare(`INSERT INTO stored_file_blob (workspace_id, ${cols}) SELECT ?, ${cols} FROM stored_file_blob WHERE workspace_id = ? AND sha256 = ?`).run(other.workspaceId, t.workspaceId, sha);
  db.prepare('UPDATE stored_file SET storage_ref = ? WHERE id = ?').run(sha, list.fileId);
  mend(t);
  const marked = db.prepare('SELECT workspace_id AS ws FROM stored_file_blob WHERE names_payers = 1').all().map((r) => r.ws);
  assert.deepEqual(marked, [t.workspaceId]);
  assert.deepEqual(db.prepare('SELECT workspace_id AS ws FROM report_runs WHERE names_payers = 1').all().map((r) => r.ws), [t.workspaceId]);
});

test('opening a book of generation 42 mends it once and raises its generation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-old-sheets-'));
  try {
    const location = join(dir, 'till.db');
    const clock = fixedClock('2026-10-05T07:00:00.000Z');
    const t = settlementWorld();
    sale(t);
    report(t);
    old(t);
    t.store.db.pragma('user_version = 42');
    writeFileSync(location, t.store.db.serialize());
    const store = new SqliteStore({ location, clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= 43);
    assert.deepEqual(store.db.prepare('SELECT names_payers AS n FROM report_runs').all(), [{ n: 1 }]);
    assert.equal(store.db.prepare('SELECT SUM(names_payers) AS n FROM stored_file_blob').get().n, 1);
    store.close();
    assert.equal(new Database(location, { readonly: true }).pragma('user_version', { simple: true }), SCHEMA_GENERATION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
