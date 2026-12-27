/**
 * A07 US-A07.33, build 0: the return is kept as filed (`vat_return_kept`), at the mark and at the open of a book whose
 * periods were sealed before the table. Synthetic by construction.
 *
 * `books/generation-66.sql.gz` is a whole invented book written by the build before the table (two companies, three sealed
 * periods), as SQL text (`test/upgrade/lib/book-sql.mjs`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { getAction } from '../../../dist/api/registry.js';
import { makeApiDeps } from '../../../dist/api/mcp.js';
import { startUp } from '../../../dist/api/up.js';
import { ParentHold } from '../../../dist/core/store/hold.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { makeContext } from '../../../dist/core/context.js';
import { sequenceIdGen, systemIdGen } from '../../../dist/core/ids.js';
import { applySanitization } from '../../../dist/core/landscape/sanitize.js';
import { appendKeptReturn, KEPT_ANSWER_SHAPE, keptOutcomeOf } from '../../../dist/core/vat/keptReturn.js';
import { RETURN_READERS, vatReturnFor } from '../../../dist/core/vat/returnReaders.js';
import { VAT_KEPT_GENERATION, VAT_RETURN_REVISION } from '../../../dist/core/vat/keptReturnSchema.js';
import { takeOverSealedPeriods } from '../../../dist/core/vat/keptTakeOver.js';
import { world, must } from '../paid-world.mjs';
import { velowerk } from '../velowerk-world.mjs';
import { restoreBook } from '../../upgrade/lib/book-sql.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
const OLD_BOOK = gunzipSync(readFileSync(new URL('./books/generation-66.sql.gz', import.meta.url))).toString('utf8');

const rows = (store, workspaceId) =>
  store.db.prepare(`SELECT * FROM vat_return_kept ${workspaceId ? 'WHERE workspace_id = ?' : ''} ORDER BY rowid`).all(...(workspaceId ? [workspaceId] : []));
const seals = (store) => store.db.prepare("SELECT COUNT(*) AS n FROM period_lock WHERE reason = 'vat_filed'").get().n;
const takeOverLines = (store, workspaceId) =>
  store.db.prepare("SELECT entity_id AS line FROM audit_log WHERE entity_kind = 'vat_return_kept' AND workspace_id = ? ORDER BY rowid").all(workspaceId).map((r) => r.line);
const digest = (store, table) => createHash('sha256').update(JSON.stringify(store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())).digest('hex');
const mark = (w, period, key, more = {}, actor = 'studio') => w.call('vat_mark_filed', { period, idempotencyKey: key, ...more }, actor);

/** An invented effektiv book: sales in Q1 and Q2, a purchase in Q1. */
function atelier(options) {
  const w = world(options);
  w.sale('2026-02-10', 100000);
  w.buy('2026-02-20', 20000);
  w.sale('2026-05-10', 250000);
  return w;
}

/** Seal months as a build before the table left them: the mark, then no row. */
function sealWithoutRow(w, ...periods) {
  w.file(...periods);
  const trigger = w.store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vat_return_kept_no_delete'").get().sql;
  w.store.db.exec('DROP TRIGGER vat_return_kept_no_delete');
  w.store.db.exec('DELETE FROM vat_return_kept');
  w.store.db.exec(trigger);
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-kept-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The stored book in a file, and `makeApiDeps` on it with its copies in the same folder. */
function oldBook(t) {
  const dir = tempDir(t);
  const file = join(dir, 'till.db');
  const raw = new Database(file);
  restoreBook(raw, OLD_BOOK);
  raw.close();
  return { dir, file };
}
function opened(t, file, dir) {
  const before = process.env.TILL_BACKUP_DIR;
  process.env.TILL_BACKUP_DIR = join(dir, 'backups');
  try {
    const { store, deps } = makeApiDeps(file);
    t.after(() => { if (store.db.open) store.close(); });
    return { store, deps };
  } finally {
    if (before === undefined) delete process.env.TILL_BACKUP_DIR;
    else process.env.TILL_BACKUP_DIR = before;
  }
}
/** What the computation answers today: of a kept period `vat_return` shows it beside the kept form. */
const computation = (answer) => answer.computed ?? answer;
const returnOf = (deps, r) => computation(getAction('vat_return').run(deps, { workspaceId: r.workspace_id, periodStart: r.period_start, periodEnd: r.period_end }));

test('1. a mark keeps the return of that moment: one row, origin filed, the very answer of vat_return after the seal', () => {
  const w = atelier();
  must(mark(w, '2026-Q1', 'a'));
  const [row, ...more] = rows(w.store);
  assert.equal(more.length, 0);
  assert.deepEqual(
    [row.workspace_id, row.period, row.period_start, row.period_end, row.rhythm, row.seq, row.origin, row.follows_id, row.outcome, row.refusal_code],
    [w.workspaceId, '2026-Q1', '2026-01-01', '2026-03-31', 'quarterly', 1, 'filed', null, 'figures', null],
  );
  assert.deepEqual([row.idempotency_key, row.actor, row.return_revision, row.store_generation], ['a', 'studio', VAT_RETURN_REVISION, w.store.db.pragma('user_version', { simple: true })]);
  assert.equal(row.answer_json, JSON.stringify(computation(must(w.call('vat_return', Q1)))));
  assert.equal(JSON.parse(row.answer_json).payableMinor, 6480);
});

test('1b. the return is read AFTER the seal: it shows the reductions on the line the seal keeps, not the one of the setting', () => {
  const w = velowerk({ at: '2026-07-20T09:00:00.000Z' });
  const sale = w.invoice([['3400', 100000]]);
  const note = w.do('create_credit_note', { fromInvoiceId: sale, mode: 'partial', amountMinor: 25000 }).document.id;
  w.do('transition_document', { documentId: note, to: 'issued' });
  w.now = '2027-01-05T09:00:00.000Z';
  must(mark(w, '2026-H2', 'a', { reductionsLine: 'own_line' }));
  const [row] = rows(w.store);
  const line = JSON.parse(row.answer_json).lines.find((l) => l.code === '235');
  assert.equal(row.reductions_line, 'own_line');
  assert.equal(line?.baseMinor, row.reductions_base_minor);
  assert.ok(row.reductions_base_minor > 0);
});

test('2. the same key again answers ok and keeps no second row', () => {
  const w = atelier();
  must(mark(w, '2026-Q1', 'a'));
  must(mark(w, '2026-Q1', 'a'));
  assert.equal(rows(w.store).length, 1);
});

test('3. Studio, then the agent with another key, with and without a stated way: one row, the first figures', () => {
  for (const more of [{}, { reductionsLine: 'in_200' }]) {
    const w = atelier();
    must(mark(w, '2026-Q1', 'a', more));
    const first = JSON.stringify(rows(w.store));
    // The answer of the engine moves underneath the filed period (a row no verb writes there).
    w.store.db.exec('DROP TRIGGER IF EXISTS journal_line_no_update');
    const triggers = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'").all();
    for (const { name } of triggers) w.store.db.exec(`DROP TRIGGER "${name}"`);
    w.store.db.prepare('UPDATE journal_line SET credit_minor = credit_minor + 1000, base_credit_minor = base_credit_minor + 1000 WHERE tax_code = ? AND credit_minor = 100000').run('UST81');
    assert.notEqual(JSON.stringify(computation(must(w.call('vat_return', Q1)))), JSON.parse(first)[0].answer_json, 'the engine answers other figures now');
    must(mark(w, '2026-Q1', 'b', more, 'agent'));
    assert.equal(JSON.stringify(rows(w.store)), first);
  }
});

test('3b. the writer refuses to run outside a transaction', () => {
  const w = atelier();
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', ids: w.ids, clock: fixedClock(w.now) });
  const input = { period: '2026-Q1', ...Q1, origin: 'filed', outcome: keptOutcomeOf(w.call('vat_return', Q1)), reductionsLine: null, reductionsBaseMinor: 0, idempotencyKey: 'x' };
  assert.throws(() => appendKeptReturn(ctx, input), /inside the transaction/);
  assert.equal(rows(w.store).length, 0);
});

test('4. a refused mark keeps nothing and seals nothing', () => {
  const w = atelier({ at: '2026-06-20T09:00:00.000Z' });
  assert.equal(mark(w, '2026-Q2', 'a').error, 'period_not_ended');
  assert.equal(mark(w, '2026-H1', 'b').error, 'not_a_filing_period');
  w.store.db.exec("CREATE TRIGGER t_unseal AFTER INSERT ON period_lock WHEN NEW.period = '2026-03' BEGIN UPDATE period_lock SET reason = 'manual' WHERE rowid = NEW.rowid; END");
  const refused = mark(w, '2026-Q1', 'c');
  assert.equal(refused.ok, false);
  assert.deepEqual([rows(w.store).length, seals(w.store)], [0, 0]);
});

test('5. a row that cannot be written takes the seals back with it', () => {
  const w = atelier();
  w.store.db.exec("CREATE TRIGGER t_refuse BEFORE INSERT ON vat_return_kept BEGIN SELECT RAISE(ABORT, 'disk'); END");
  let answer;
  try { answer = mark(w, '2026-Q1', 'a'); } catch (e) { answer = { ok: false, thrown: String(e) }; }
  assert.equal(answer.ok, false);
  assert.deepEqual([rows(w.store).length, seals(w.store)], [0, 0]);
});

test('5b. a return that throws, or refuses, at the mark is kept as a record without figures, and the mark succeeds', () => {
  const w = atelier();
  w.store.db.exec('ALTER TABLE tax_code RENAME TO tax_code_away');
  const thrown = mark(w, '2026-Q1', 'a');
  w.store.db.exec('ALTER TABLE tax_code_away RENAME TO tax_code');
  assert.equal(thrown.ok, true, JSON.stringify(thrown));
  const [row] = rows(w.store);
  assert.deepEqual([row.outcome, row.refusal_code, row.answer_json, seals(w.store)], ['no_figures', 'compute_failed', null, 3]);
  assert.match(row.refusal_message, /tax_code/);

  const ist = world({ timing: 'ist' });
  must(mark(ist, '2026-Q1', 'a'));
  assert.deepEqual(rows(ist.store).map((r) => [r.outcome, r.refusal_code, r.answer_json]), [['no_figures', ist.call('vat_return', Q1).error, null]]);
});

test('6. a kept row is never changed and never removed', () => {
  const w = atelier();
  must(mark(w, '2026-Q1', 'a'));
  assert.throws(() => w.store.db.prepare("UPDATE vat_return_kept SET note = 'x'").run(), /append_only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM vat_return_kept').run(), /append_only/);
});

test('7. two companies in one book: each filing keeps its own row, and seq counts per company', () => {
  const ids = sequenceIdGen();
  const a = atelier({ ids });
  const b = atelier({ ids, store: a.store, name: 'Muster Zwei GmbH' });
  must(mark(a, '2026-Q1', 'a'));
  must(mark(b, '2026-Q1', 'a'));
  assert.deepEqual(rows(a.store).map((r) => [r.workspace_id, r.seq, r.follows_id]), [[a.workspaceId, 1, null], [b.workspaceId, 1, null]]);
});

test('7b. months that stand unsealed over an old row: the next mark adds seq 2, which follows the first', () => {
  const w = atelier();
  must(mark(w, '2026-Q1', 'a'));
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'period_lock'").all()) w.store.db.exec(`DROP TRIGGER "${name}"`);
  w.store.db.exec('DELETE FROM period_lock');
  must(mark(w, '2026-Q1', 'b'));
  const [one, two] = rows(w.store);
  assert.deepEqual([one.seq, two.seq, two.follows_id], [1, 2, one.id]);
});

test('8. a book from before the table: its three sealed periods are kept once at the open, and nothing else moves', (t) => {
  const { dir, file } = oldBook(t);
  const old = new Database(file, { readonly: true });
  const oldStore = { db: old };
  const tables = ['journal_entry', 'journal_line'];
  const before = tables.map((x) => digest(oldStore, x));
  const locks = old.prepare('SELECT workspace_id, period, kind, reason, vat_reductions_line FROM period_lock ORDER BY rowid').all();
  old.close();

  const first = opened(t, file, dir);
  const kept = rows(first.store);
  assert.deepEqual(kept.map((r) => [r.period, r.origin, r.seq, r.outcome, r.reductions_line, r.idempotency_key, r.actor]), [
    ['2026-Q1', 'upgrade', 1, 'figures', 'in_200', null, 'system'],
    ['2026-Q2', 'upgrade', 1, 'figures', 'in_200', null, 'system'],
    ['2026-H1', 'upgrade', 1, 'figures', 'in_200', null, 'system'],
  ]);
  for (const r of kept) assert.equal(r.answer_json, JSON.stringify(returnOf(first.deps, r)), r.period);
  assert.deepEqual(kept.map((r) => JSON.parse(r.answer_json).payableMinor), [6480, 20250, 6864]);
  const companies = [...new Set(kept.map((r) => r.workspace_id))];
  assert.deepEqual(companies.map((id) => takeOverLines(first.store, id)), [['2 kept; '], ['1 kept; ']]);
  assert.deepEqual(tables.map((x) => digest(first.store, x)), before, 'the journal is untouched');
  assert.deepEqual(first.store.db.prepare('SELECT workspace_id, period, kind, reason, vat_reductions_line FROM period_lock ORDER BY rowid').all(), locks);
  for (const id of companies) assert.equal(getAction('get_audit_log').run(first.deps, { workspaceId: id }).ok, true, 'the chain holds');
  // 13c «kept-old-shapes»: every form reader on every stored book in the tree. A build that raises KEPT_ANSWER_SHAPE adds a book here.
  assert.equal(KEPT_ANSWER_SHAPE, 1);
  for (const r of kept) {
    const ctx = makeContext(first.store, { workspaceId: r.workspace_id, actor: 'studio', ids: systemIdGen, clock: fixedClock('2026-12-24T08:00:00.000Z') });
    for (const [reader, { takes }] of Object.entries(RETURN_READERS).filter(([, x]) => x.takes !== 'computed')) {
      const answer = must(vatReturnFor(ctx, reader, { periodStart: r.period_start, periodEnd: r.period_end }), reader);
      assert.deepEqual([answer.basis, answer.payableMinor, answer.lines], ['kept', JSON.parse(r.answer_json).payableMinor, JSON.parse(r.answer_json).lines], `${reader} (${takes}) ${r.period}`);
    }
  }
  first.store.close();

  const again = opened(t, file, dir);
  assert.deepEqual(rows(again.store), kept);
  assert.deepEqual(companies.map((id) => takeOverLines(again.store, id).length), [1, 1]);
  again.store.close();

  // Test 11, first half: the copy saved before the upgrade is the old book, and opening it does the same again.
  const copy = readdirSync(join(dir, 'backups'), { recursive: true }).map(String).find((f) => f.endsWith('.db') || f.endsWith('.sqlite'));
  assert.ok(copy, 'the copy before the upgrade');
  const back = opened(t, join(dir, 'backups', copy), join(dir, 'second'));
  assert.deepEqual(rows(back.store).map((r) => [r.period, r.origin, r.answer_json]), kept.map((r) => [r.period, r.origin, r.answer_json]));
});

test('9. a period that refuses is kept as a record; one that throws gets no row, one audit line however often it is opened, and its row once it computes', () => {
  const run = (w) => takeOverSealedPeriods(w.store, { clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen });
  const ist = world({ timing: 'ist' });
  sealWithoutRow(ist, '2026-Q1');
  assert.equal(run(ist), 1);
  assert.deepEqual(rows(ist.store).map((r) => [r.origin, r.outcome, r.answer_json]), [['upgrade', 'no_figures', null]]);

  const w = atelier();
  sealWithoutRow(w, '2026-Q1', '2026-Q2');
  w.store.db.exec('ALTER TABLE tax_code RENAME TO tax_code_away');
  for (let i = 0; i < 3; i += 1) assert.equal(run(w), 0);
  assert.equal(rows(w.store).length, 0);
  assert.deepEqual(takeOverLines(w.store, w.workspaceId), ['0 kept; 2026-Q1:takeover_failed, 2026-Q2:takeover_failed']);
  w.store.db.exec('ALTER TABLE tax_code_away RENAME TO tax_code');
  assert.equal(run(w), 2);
  assert.equal(run(w), 0);
  assert.deepEqual(rows(w.store).map((r) => r.period), ['2026-Q1', '2026-Q2']);
  assert.deepEqual(takeOverLines(w.store, w.workspaceId).slice(1), ['2 kept; ']);
});

test('9b. sealed months no filing period covers whole are named once; months kept one by one are no quarter nobody filed', () => {
  const run = (w) => takeOverSealedPeriods(w.store, { clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen });
  const w = atelier();
  sealWithoutRow(w, '2026-Q1');
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'period_lock'").all()) w.store.db.exec(`DROP TRIGGER "${name}"`);
  w.store.db.exec("DELETE FROM period_lock WHERE period = '2026-03'");
  assert.deepEqual([run(w), run(w)], [0, 0]);
  assert.deepEqual(takeOverLines(w.store, w.workspaceId), ['0 kept; 2026-01:no_whole_label, 2026-02:no_whole_label']);
});

test('10. the origin is the caller\'s: an origin in the wire input is refused or ignored, never kept', () => {
  const w = atelier();
  mark(w, '2026-Q1', 'a', { origin: 'cutover' });
  must(mark(w, '2026-Q1', 'b'));
  assert.deepEqual(rows(w.store).map((r) => r.origin), ['filed']);
});

test('11. a backup carries the kept rows into the restored company, each equal to what vat_return answers there', (t) => {
  const w = velowerk({ at: '2026-12-20T09:00:00.000Z' });
  must(w.post('2026-03-10', [['1020', 162150], ['3400', -100000, 'UST81'], ['3200', -50000, 'UST81'], ['2200', -12150]]));
  must(mark(w, '2026-H1', 'a'));
  const deps = { ...w.deps('studio'), embedder: true, backupDir: tempDir(t) };
  const saved = must(getAction('create_backup').run(deps, { workspaceId: w.workspaceId, idempotencyKey: 'b' }), 'backup');
  const back = must(getAction('restore_backup').run(deps, { source: saved.artifactRef, newWorkspaceName: 'Zurück GmbH', confirmed: true, idempotencyKey: 'r' }), 'restore');
  const restored = rows(w.store, back.workspaceId);
  assert.deepEqual(restored.map((r) => [r.period, r.origin, r.seq]), [['2026-H1', 'filed', 1]]);
  assert.deepEqual(JSON.parse(restored[0].answer_json), returnOf(deps, restored[0]));
  assert.notEqual(restored[0].answer_json, rows(w.store, w.workspaceId)[0].answer_json, 'the ids inside are the restored ones');
  assert.equal(takeOverSealedPeriods(w.store, { clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen }), 0);
});

test('11b. a masked copy carries no kept row, whichever way it masks; its first open keeps what the masked book computes', () => {
  for (const maskScope of ['all_text', 'name_patterns']) {
    const w = atelier();
    must(mark(w, '2026-Q1', 'a'));
    for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) w.store.db.exec(`DROP TRIGGER "${name}"`);
    applySanitization(w.store.db, { level: 'pseudonymize', workspaceIds: [w.workspaceId], policy: { maskScope, storedFiles: 'drop', pseudonymKey: 'value', ahvNumbers: 'blank' } });
    assert.equal(rows(w.store).length, 0, maskScope);
    assert.equal(takeOverSealedPeriods(w.store, { clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen }), 1);
    assert.equal(rows(w.store)[0].answer_json, JSON.stringify(computation(must(w.call('vat_return', Q1)))));
  }
});

test('a book held by the TILL that started this one is not touched at the open; its periods are kept at the release', async (t) => {
  const { dir, file } = oldBook(t);
  const first = opened(t, file, dir);
  first.store.db.exec('DROP TRIGGER vat_return_kept_no_delete');
  first.store.db.exec('DELETE FROM vat_return_kept');
  first.store.db.exec("CREATE TRIGGER vat_return_kept_no_delete BEFORE DELETE ON vat_return_kept BEGIN SELECT RAISE(ABORT, 'vat_return_kept_append_only'); END");
  first.store.close();
  const parentHold = new ParentHold();
  const up = await startUp({ dbPath: file, port: 0, parentHold });
  try {
    assert.equal(rows(up.store).length, 0);
    up.release();
    assert.deepEqual(rows(up.store).map((r) => r.origin), ['upgrade', 'upgrade', 'upgrade']);
  } finally {
    await up.close();
  }
});

test('12. build 0 moves no figure: the revision is 0, and the generation of the table is the one the schema states', () => {
  assert.equal(VAT_RETURN_REVISION, 0);
  const migrations = readFileSync(new URL('../../../src/core/store/migrations.ts', import.meta.url), 'utf8');
  assert.match(migrations, new RegExp(`generation: ${VAT_KEPT_GENERATION},\\s+name: 'a07-kept-return`));
});

test('one file under src/ inserts into the table', async () => {
  const { execFileSync } = await import('node:child_process');
  const src = new URL('../../../src', import.meta.url).pathname;
  const files = execFileSync('grep', ['-rlE', 'INSERT INTO vat_return_kept', src], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files.map((f) => f.slice(src.length)), ['/core/vat/keptReturn.ts']);
});

test('the mark answers as before: no new key', () => {
  const w = atelier();
  assert.deepEqual(Object.keys(must(mark(w, '2026-Q2', 'a'))).sort(), ['kind', 'locks', 'months', 'ok', 'period', 'reason', 'reductionsBaseMinor', 'reductionsLine']);
  assert.equal(JSON.parse(rows(w.store)[0].answer_json).periodEnd, Q2.periodEnd);
});
