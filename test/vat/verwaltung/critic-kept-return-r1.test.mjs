/**
 * Non-author critic of US-A07.33, build 0, round 1. Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../../dist/api/registry.js';
import { makeApiDeps } from '../../../dist/api/mcp.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { systemIdGen } from '../../../dist/core/ids.js';
import { envCopy, envCreate } from '../../../dist/core/landscape/index.js';
import { SqliteStore } from '../../../dist/core/store/sqlite-store.js';
import { takeOverSealedPeriods } from '../../../dist/core/vat/keptTakeOver.js';
import { markVatPeriodFiled } from '../../../dist/core/vat/abrechnung.js';
import { makeContext } from '../../../dist/core/context.js';
import { withMaskedCopiesOn } from '../../landscape/masked-copies-support.mjs';
import { world, must } from '../paid-world.mjs';

const rows = (db, ws) => db.prepare(`SELECT * FROM vat_return_kept ${ws ? 'WHERE workspace_id = ?' : ''} ORDER BY rowid`).all(...(ws ? [ws] : []));
const seals = (db) => db.prepare("SELECT COUNT(*) AS n FROM period_lock WHERE kind = 'hard' AND reason = 'vat_filed'").get().n;
const run = (store) => takeOverSealedPeriods(store, { clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen });
const mark = (w, period, key, more = {}, actor = 'studio') => w.call('vat_mark_filed', { period, idempotencyKey: key, ...more }, actor);
/** The answer without the ids of the bookings, which every copy mints anew. */
/** What the computation answers today: of a kept period `vat_return` shows it beside the kept form. */
const computation = (answer) => answer.computed ?? answer;
const figures = (r) => [r.period, r.origin, r.answer_json.replace(/"entryIds":\[[^\]]*\]/g, '')];
/** An answer with the bookings of each line as a set: TILL lists those of one day by id, and a copy mints new ids. */
const asSet = (answer) => JSON.parse(JSON.stringify(answer), (key, v) => (key === 'entryIds' ? [...v].sort() : v));
const span = (r) => ({ periodStart: r.period_start, periodEnd: r.period_end });

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-ckept-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function book(options) {
  const w = world(options);
  // Several bookings of one day on one Ziffer: a copy with new ids lists the same ones.
  for (const net of [100000, 1000, 2000, 3000, 4000]) w.sale('2026-02-10', net);
  w.buy('2026-02-20', 20000);
  w.sale('2026-05-10', 250000);
  w.sale('2026-08-10', 90000);
  return w;
}
/** Leave the seals and take the rows away, as a build before the table left a book. */
function forget(db) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vat_return_kept_no_delete'").get();
  db.exec('DROP TRIGGER vat_return_kept_no_delete; DELETE FROM vat_return_kept;');
  db.exec(sql);
}
const liftLocks = (db) => {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'period_lock'").all()) db.exec(`DROP TRIGGER "${name}"`);
};

test('a mark inside an outer act that fails afterwards leaves neither seal nor row; one that commits leaves both', () => {
  const w = book();
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', ids: w.ids, clock: fixedClock(w.now) });
  const seal = () => must(markVatPeriodFiled(ctx, { period: '2026-Q1', idempotencyKey: 'x' }, 'cutover'));
  assert.throws(() => w.store.tx(() => { seal(); throw new Error('the outer act fails'); }), /outer act/);
  assert.deepEqual([seals(w.store.db), rows(w.store.db).length], [0, 0]);
  w.store.tx(seal);
  assert.deepEqual([seals(w.store.db), rows(w.store.db).map((r) => r.origin)], [3, ['cutover']]);
});

test('every rhythm is kept at the mark and at the take-over alike: monthly, half-yearly, annual, a year without a method', () => {
  const cases = [
    [{}, 'monthly', '2026-M02', 'monthly', 1],
    [{ method: 'saldo' }, null, '2026-H1', 'half_yearly', 6],
    [{ at: '2027-01-20T09:00:00.000Z' }, 'annual', '2026-Y', 'annual', 12],
  ];
  for (const [options, granted, period, rhythm, months] of cases) {
    const w = world(options);
    if (granted) must(w.call('vat_filing_rhythm_set', { validFrom: '2026-01-01', rhythm: granted, idempotencyKey: 'r' }), period);
    must(mark(w, period, 'a'), period);
    const [filed] = rows(w.store.db);
    assert.deepEqual([filed.rhythm, seals(w.store.db)], [rhythm, months]);
    assert.deepEqual(JSON.parse(filed.answer_json), computation(must(w.call('vat_return', span(filed)))));
    forget(w.store.db);
    assert.equal(run(w.store), 1, period);
    const [taken] = rows(w.store.db);
    assert.deepEqual([taken.period, taken.period_start, taken.period_end, taken.rhythm, taken.origin, taken.answer_json], [filed.period, filed.period_start, filed.period_end, rhythm, 'upgrade', filed.answer_json]);
  }
  const none = world({ method: 'none' });
  must(mark(none, '2026-Q1', 'a'));
  assert.deepEqual(rows(none.store.db).map((r) => [r.rhythm, r.outcome, r.refusal_code]), [['quarterly', 'no_figures', none.call('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-03-31' }).error]]);
});

test('a seal an older version set on a running quarter is taken over once, and stays what vat_return answers', () => {
  const w = book();
  must(mark(w, '2026-Q3', 'a'));
  liftLocks(w.store.db);
  w.store.db.exec("UPDATE period_lock SET period = replace(replace(replace(period, '-07', '-10'), '-08', '-11'), '-09', '-12')");
  forget(w.store.db);
  assert.deepEqual([run(w.store), run(w.store)], [1, 0]);
  const [r] = rows(w.store.db);
  assert.deepEqual([r.period, r.answer_json], ['2026-Q4', JSON.stringify(computation(must(w.call('vat_return', span(r)))))]);
});

test('two companies: the take-over keeps each with its own figures, and a company that fails holds nobody else back', () => {
  const a = book();
  const b = world({ ids: a.ids, store: a.store, name: 'Muster Zwei GmbH' });
  b.sale('2026-02-11', 700000);
  must(mark(a, '2026-Q1', 'a'));
  must(mark(b, '2026-Q1', 'a'));
  const want = [a, b].map((w) => rows(a.store.db, w.workspaceId)[0].answer_json);
  assert.notEqual(want[0], want[1]);
  forget(a.store.db);
  a.store.db.exec(`CREATE TRIGGER t_a BEFORE INSERT ON vat_return_kept WHEN NEW.workspace_id = '${a.workspaceId}' BEGIN SELECT RAISE(ABORT, 'x'); END`);
  assert.equal(run(a.store), 1);
  assert.deepEqual([a, b].map((w) => rows(a.store.db, w.workspaceId).length), [0, 1]);
  a.store.db.exec('DROP TRIGGER t_a');
  assert.equal(run(a.store), 1);
  assert.deepEqual([a, b].map((w) => rows(a.store.db, w.workspaceId)[0].answer_json), want);
  for (const w of [a, b]) assert.equal(must(w.call('get_audit_log')).ok, true);
});

test('the take-over reads seals, way and last audit line of its own company only', () => {
  const a = book();
  const b = world({ ids: a.ids, store: a.store, name: 'Muster Zwei GmbH' });
  b.sale('2026-02-11', 700000);
  const c = world({ ids: a.ids, store: a.store, name: 'Muster Drei GmbH' });
  for (const period of ['2026-Q1', '2026-Q2']) must(mark(a, period, period, { reductionsLine: 'own_line' }));
  must(mark(b, '2026-Q1', 'b', { reductionsLine: 'in_200' }));
  forget(a.store.db);
  a.store.db.exec('ALTER TABLE tax_code RENAME TO tax_code_away');
  for (let i = 0; i < 3; i += 1) assert.equal(run(a.store), 0);
  a.store.db.exec('ALTER TABLE tax_code_away RENAME TO tax_code');
  const lines = (w) => a.store.db.prepare("SELECT entity_id AS l FROM audit_log WHERE entity_kind = 'vat_return_kept' AND workspace_id = ?").all(w.workspaceId).map((r) => r.l);
  assert.deepEqual([a, b, c].map(lines), [['0 kept; 2026-Q1:takeover_failed, 2026-Q2:takeover_failed'], ['0 kept; 2026-Q1:takeover_failed'], []]);
  assert.equal(run(a.store), 3);
  assert.deepEqual([a, b, c].map((w) => rows(a.store.db, w.workspaceId).map((r) => [r.period, r.reductions_line])), [[['2026-Q1', 'own_line'], ['2026-Q2', 'own_line']], [['2026-Q1', 'in_200']], []]);
});

function landscape(t) {
  const dir = tempDir(t);
  const seeders = {
    minimal: (p) => new SqliteStore({ location: p }).close(),
    filed: (p) => {
      const store = new SqliteStore({ location: p });
      const w = book({ store, ids: systemIdGen });
      must(mark(w, '2026-Q1', 'a'));
      must(mark(w, '2026-Q2', 'b'));
      store.close();
    },
  };
  const deps = withMaskedCopiesOn({
    supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner',
    now: () => '2026-12-24T08:00:00.000Z', clock: fixedClock('2026-12-24T08:00:00.000Z'), ids: systemIdGen, seeders,
  });
  return { dir, deps, path: (name) => join(dir, 'environments', name, 'till.db') };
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

test('a real environment copy: raw carries the rows as filed, twice over; masked carries none and its first open keeps its own', (t) => {
  const { dir, deps, path } = landscape(t);
  must(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'filed', tierRank: 250, confirmed: true }), 'src');
  must(envCreate(deps, { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }), 'dst');
  const src = new Database(path('src'), { readonly: true });
  const filed = rows(src).map(figures);
  const ws = src.prepare('SELECT id FROM workspace').get().id;
  src.close();
  assert.equal(filed.length, 2);
  for (const [sanitize, scope] of [['raw', 'instance'], ['raw', `mandate:${ws}`], ['raw', `mandate:${ws}`], ['pseudonymize', 'instance'], ['pseudonymize', `mandate:${ws}`], ['structure_synthetic', 'instance']]) {
    must(envCopy(deps, { source: 'src', target: 'dst', sanitize, scope, confirmed: true }), `${sanitize} ${scope}`);
    const at = new Database(path('dst'), { readonly: true });
    assert.deepEqual(rows(at).map(figures), sanitize === 'raw' ? filed : [], `${sanitize} ${scope}`);
    assert.equal(seals(at), 6);
    at.close();
    const o = opened(t, path('dst'), dir);
    const kept = rows(o.store.db);
    assert.deepEqual(kept.map((r) => [r.period, r.origin]), ['2026-Q1', '2026-Q2'].map((p) => [p, sanitize === 'raw' ? 'filed' : 'upgrade']), `${sanitize} ${scope}`);
    for (const r of kept) assert.deepEqual(asSet(JSON.parse(r.answer_json)), asSet(computation(must(getAction('vat_return').run(o.deps, { workspaceId: r.workspace_id, ...span(r) })))), `${sanitize} ${scope}`);
    assert.throws(() => o.store.db.exec('DELETE FROM vat_return_kept'), /append_only/);
    o.store.close();
  }
});

test('a restored company: a chain of two rows travels with its own ids, and the take-over adds nothing', (t) => {
  const w = book();
  must(mark(w, '2026-Q1', 'a'));
  liftLocks(w.store.db);
  w.store.db.exec('DELETE FROM period_lock');
  must(mark(w, '2026-Q1', 'b'));
  const deps = { ...w.deps('studio'), embedder: true, backupDir: tempDir(t) };
  const saved = must(getAction('create_backup').run(deps, { workspaceId: w.workspaceId, idempotencyKey: 'b' }), 'backup');
  const back = must(getAction('restore_backup').run(deps, { source: saved.artifactRef, newWorkspaceName: 'Zurück GmbH', confirmed: true, idempotencyKey: 'r' }), 'restore');
  const [one, two] = rows(w.store.db, back.workspaceId);
  assert.deepEqual([one.seq, two.seq, two.follows_id], [1, 2, one.id]);
  assert.equal(rows(w.store.db, w.workspaceId).some((r) => r.id === one.id), false);
  assert.deepEqual(asSet(JSON.parse(two.answer_json)), asSet(computation(must(getAction('vat_return').run(deps, { workspaceId: back.workspaceId, ...span(two) })))));
  assert.equal(run(w.store), 0);
});

test('a book held by another writer opens: nothing is kept half, and the next run keeps it', (t) => {
  const file = join(tempDir(t), 'till.db');
  const store = new SqliteStore({ location: file });
  const w = book({ store });
  must(mark(w, '2026-Q1', 'a'));
  forget(store.db);
  store.db.pragma('busy_timeout = 50');
  const other = new Database(file);
  other.exec('BEGIN IMMEDIATE');
  assert.equal(run(store), 0);
  other.exec('ROLLBACK');
  other.close();
  assert.deepEqual([run(store), run(store)], [1, 0]);
  store.close();
});

// The Studio's own guard (app/src/surfaces/Periods/audit-vocabulary.test.ts) reads the kind out of `keptTakeOver.ts` and asks for it.
test('the audit line of the take-over has its words in the Studio, so the audit list shows no raw key', () => {
  const vocabulary = readFileSync(new URL('../../../app/src/surfaces/Periods/audit-vocabulary.ts', import.meta.url), 'utf8');
  assert.deepEqual(["'vat_return_kept'", "'take_over'"].filter((word) => !vocabulary.includes(word)), []);
});
