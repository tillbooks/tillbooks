/**
 * Where the payroll file (Lohn L2) meets an agent's restore (D291, ruling S6): whose rights decide whether wages come along?
 *
 * The AGENT'S OWN, in the source book as it stands now: never the owner's it acts for, never what the bundle says about roles.
 * Without `hr.payroll` and `hr.sensitive` the file stays out, and the answer keeps quiet about it, because a seat that may not
 * read wages is not told there are some. The bundle here was taken by the owner, so the file IS in it.
 *
 * And where the restore repair meets both: the row check after the last table, asked of the merged load.
 *
 * Synthetic by construction: invented names, muster.example addresses, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SHADOW_BUNDLE_NAME, shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `arpf-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

/** One company with a payroll test file, its backup taken by the owner, and agent restores switched on. */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-arpf-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const run = (actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
  const ws = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  must(run('studio', 'invite_member', { workspaceId: ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key() }), 'provision');
  must(run('studio', 'payroll_wagetype_set', { workspaceId: ws, number: '1000', name: 'Monatslohn Muster', idempotencyKey: key() }), 'a payroll test file');
  must(run('studio', 'settings_set', { workspaceId: ws, key: 'access.agent_restore', value: 'on', idempotencyKey: key() }), 'agent restore on');
  const bundle = must(run('studio', 'create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup').artifactRef;
  assert.ok(existsSync(join(bundle, SHADOW_BUNDLE_NAME)), 'control: the owner took the file along');
  const seatAgent = (name, capabilities) => {
    const { roleId } = must(run('studio', 'define_role', { workspaceId: ws, name, capabilities, idempotencyKey: key() }), name);
    const { id } = store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'agent'").get(ws);
    must(run('studio', 'set_role', { workspaceId: ws, memberId: id, role: roleId }), `agent as ${name}`);
  };
  const restore = (actor, more = {}) => run(actor, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', idempotencyKey: key(), ...more });
  const file = (id) => existsSync(shadowPathOf(bookPath, id));
  return { deps, store, run, ws, bundle, seatAgent, restore, file };
}

const BASE = ['read_master_data', 'manage_data_export'];

test('an agent without the payroll rights restores the book without the wages, and is told nothing of them', (t) => {
  const w = world(t);
  for (const [name, rights] of [['Sicherung', BASE], ['Lohn ohne Sensibel', [...BASE, 'hr.payroll']], ['Sensibel ohne Lohn', [...BASE, 'hr.sensitive']]]) {
    w.seatAgent(name, rights);
    const input = { idempotencyKey: key(), newWorkspaceName: `Kopie ${++keys}` }; // the answer names the copy, so its name says nothing of wages here
    const r = must(w.restore('agent', input), name);
    assert.equal(w.file(r.workspaceId), false, `${name}: no payroll file beside the copy`);
    assert.doesNotMatch(JSON.stringify(r), /shadow|payroll|Lohn|wage/i, `${name}: the answer keeps quiet`);
    // A retry of the same call says no more than the first.
    assert.deepEqual(must(w.restore('agent', input), `${name}, again`), r);
  }
});

test('an agent a person gave both payroll rights restores the wages with the book; a person as before', (t) => {
  const w = world(t);
  w.seatAgent('Lohnbüro', [...BASE, 'hr.payroll', 'hr.sensitive']);
  const byAgent = must(w.restore('agent'), 'agent with both rights');
  assert.deepEqual([w.file(byAgent.workspaceId), byAgent.shadowCarried], [true, true]);
  const byPerson = must(w.restore('studio'), 'the owner');
  assert.deepEqual([w.file(byPerson.workspaceId), byPerson.shadowCarried], [true, true]);
  // Rights taken away since the backup count as they stand NOW, whatever the bundle says of the role.
  w.seatAgent('Nur Sicherung', BASE);
  assert.equal(w.file(must(w.restore('agent'), 'narrowed since').workspaceId), false);
});

test('a row outside the new company refuses the merged load whole: no copy and no payroll file', (t) => {
  const w = world(t);
  const other = mintWorkspace(w.deps, 'Beispiel Velo AG', 'ws-b').workspaceId;
  const foreign = w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ?').get(other).id;
  const path = join(w.bundle, 'data.sqlite');
  const snap = new Database(path);
  snap.pragma('foreign_keys = OFF');
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  // `journal_line` has no workspace column: the bundle fences it through a column of its own choice.
  const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'journal_line'").get();
  snap.exec(`DROP TABLE journal_line; ${sql.replace(/\)\s*$/, ', FOREIGN KEY (axis_exempt) REFERENCES workspace(id))')}`);
  const row = { account_id: foreign, axis_exempt: w.ws };
  for (const c of snap.pragma('table_info(journal_line)')) if (row[c.name] === undefined && (c.notnull === 1 || c.pk > 0)) row[c.name] = /INT/.test(c.type) ? 1 : `x-${c.name}`;
  snap.prepare(`INSERT INTO journal_line (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  snap.close();
  const manifest = JSON.parse(readFileSync(join(w.bundle, 'manifest.json'), 'utf8'));
  const bytes = readFileSync(path);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint;
  delete manifest.schemaShape;
  writeFileSync(join(w.bundle, 'manifest.json'), JSON.stringify(manifest));
  const books = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
  const before = books();
  const r = w.restore('studio');
  assert.deepEqual([r.ok, r.reason, r.table], [false, 'row_outside_workspace', 'journal_line'], JSON.stringify(r));
  assert.equal(books(), before);
});

/** Change one byte of the payroll file, or whatever `act` does to it; `seal` writes its checksum again. */
function touch(bundle, act, seal) {
  const path = join(bundle, SHADOW_BUNDLE_NAME);
  act(path);
  if (!seal) return;
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const bytes = readFileSync(path);
  manifest.files[SHADOW_BUNDLE_NAME] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(manifest));
}
const renamed = (path) => {
  const file = new Database(path);
  for (const name of file.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").pluck().all()) file.exec(`DROP TRIGGER "${name}"`);
  assert.ok(file.prepare("UPDATE payroll_shadow_wagetypes SET name = 'Anders' WHERE number = '1000'").run().changes > 0);
  file.close();
};
const flipped = (path) => {
  const bytes = readFileSync(path);
  bytes[bytes.length - 5] ^= 0xff;
  writeFileSync(path, bytes);
};

test('a payroll file changed after the backup stays out of an agent restore, which says so to a seat with the rights; a person takes the sealed file', (t) => {
  const w = world(t);
  touch(w.bundle, renamed, true);
  w.seatAgent('Lohnbüro', [...BASE, 'hr.payroll', 'hr.sensitive']);
  const input = { idempotencyKey: key(), newWorkspaceName: 'Kopie Lohnbüro' };
  const r = must(w.restore('agent', input), 'agent');
  assert.deepEqual([w.file(r.workspaceId), r.shadowCarried, r.warnings[0].code], [false, false, 'shadow_not_carried']);
  const again = must(w.restore('agent', input), 'agent, again');
  assert.deepEqual([again.shadowCarried, again.warnings], [r.shadowCarried, r.warnings], 'a retry says the same');
  const byPerson = must(w.restore('studio'), 'the owner');
  assert.deepEqual([w.file(byPerson.workspaceId), byPerson.shadowCarried], [true, true], 'holding the file is the boundary for a person');
});

test('a backup from before the record: an agent gets the books without the wages, a person both', (t) => {
  const w = world(t);
  w.store.db.prepare('UPDATE backups SET payroll_sha256 = NULL').run();
  w.seatAgent('Lohnbüro', [...BASE, 'hr.payroll', 'hr.sensitive']);
  assert.equal(must(w.restore('agent'), 'agent').shadowCarried, false);
  assert.equal(must(w.restore('studio'), 'the owner').shadowCarried, true);
});

test('whatever is wrong with the payroll file, the books come back, and only a seat with the rights hears of it', (t) => {
  const harm = {
    damaged: (b) => touch(b, flipped, false),
    missing: (b) => rmSync(join(b, SHADOW_BUNDLE_NAME)),
    'under no manifest': (b) => {
      const manifest = JSON.parse(readFileSync(join(b, 'manifest.json'), 'utf8'));
      delete manifest.files[SHADOW_BUNDLE_NAME];
      writeFileSync(join(b, 'manifest.json'), JSON.stringify(manifest));
    },
  };
  for (const [what, act] of Object.entries(harm)) {
    const w = world(t);
    act(w.bundle);
    writeFileSync(join(w.bundle, `${SHADOW_BUNDLE_NAME}-wal`), 'beside it');
    const byPerson = must(w.restore('studio'), `${what}: the owner`);
    assert.deepEqual([w.file(byPerson.workspaceId), byPerson.shadowCarried], [false, false], what);
    w.seatAgent('Nur Sicherung', BASE);
    const quiet = must(w.restore('agent'), `${what}: agent`);
    assert.doesNotMatch(JSON.stringify(quiet), /shadow|payroll|Lohn|wage/i, what);
  }
});

test('verify_backup still says a bundle is damaged, and which file only to a seat that may know of it', (t) => {
  const w = world(t);
  touch(w.bundle, flipped, false);
  w.seatAgent('Nur Sicherung', BASE);
  assert.deepEqual(w.run('agent', 'verify_backup', { source: w.bundle }), { ok: false, error: 'backup_corrupt', reason: 'checksum_mismatch' });
  assert.equal(w.run('studio', 'verify_backup', { source: w.bundle }).file, SHADOW_BUNDLE_NAME);
  w.seatAgent('Lohnbüro', [...BASE, 'hr.payroll', 'hr.sensitive']);
  assert.equal(w.run('agent', 'verify_backup', { source: w.bundle }).file, SHADOW_BUNDLE_NAME);
});

test('a remembered backup says nothing of the payroll file to a seat that lost the rights, its warning included', (t) => {
  const w = world(t);
  writeFileSync(shadowPathOf(process.env.TILL_DB_PATH, w.ws), 'kein SQLite');
  w.seatAgent('Lohnbüro', [...BASE, 'hr.payroll', 'hr.sensitive']);
  const input = { workspaceId: w.ws, idempotencyKey: key() };
  assert.equal(must(w.run('agent', 'create_backup', input), 'with the rights').warnings[0].code, 'shadow_not_carried');
  w.seatAgent('Nur Sicherung', BASE);
  const again = must(w.run('agent', 'create_backup', input), 'again');
  assert.deepEqual(['warnings' in again, 'payrollShadow' in again.manifest, Object.keys(again.manifest.files)], [false, false, ['data.sqlite']]);
});

test('verify_backup of a book that is not on this computer: a person hears which file is damaged, an agent only that one is', (t) => {
  const w = world(t);
  touch(w.bundle, flipped, false);
  const manifest = JSON.parse(readFileSync(join(w.bundle, 'manifest.json'), 'utf8'));
  writeFileSync(join(w.bundle, 'manifest.json'), JSON.stringify({ ...manifest, workspaceId: 'ws_anderswo' }));
  assert.equal(w.run('studio', 'verify_backup', { source: w.bundle }).file, SHADOW_BUNDLE_NAME);
  assert.equal('file' in w.run('agent', 'verify_backup', { source: w.bundle }), false);
});
