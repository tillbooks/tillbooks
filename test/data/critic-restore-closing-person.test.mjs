/**
 * Independent critic (non-author) on `fix(data): a company with a person on a closing step can be restored on another install`
 * (G04 item 16, G22 §11.5). H probes held; F1 was a LOW finding and is repaired. The report: `docs/planning/critics/restore-closing-person-critic.md`.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names, muster.example addresses, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { capabilityFor } from '../../dist/core/access/capability.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { restoreLoadTables } from '../../dist/core/data/portability.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { envCopy, envCreate } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';

const AT = '2026-06-03T09:00:00.000Z';
const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05'];
let keys = 0;
const key = () => `crcp-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function install(t, at) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crcp-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = at ?? join(dir, 'main', 'till.db');
  const store = new SqliteStore({ location, clock: { now: () => AT } });
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: { now: () => AT }, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), identitySource: 'local_client', localFiles: { home: dir }, embedder: true };
  const run = (verb, input, actor = 'studio') => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = location;
    try {
      return getAction(verb).run({ ...deps, actor }, input);
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  const write = (verb, input, actor) => must(run(verb, { idempotencyKey: key(), ...input }, actor), verb);
  const people = (workspaceId) => must(run('list_members', { workspaceId }), 'list_members').members;
  const invite = (workspaceId, name) => {
    write('invite_member', { workspaceId, email: `${name}@muster.example`, role: 'bookkeeper' });
    return people(workspaceId).find((m) => m.email === `${name}@muster.example`).userId;
  };
  const assign = (workspaceId, period, stepId, more) => write('closing_assign', { workspaceId, period, stepId, ...more });
  const seen = (workspaceId, period, id) => must(run('closing_get', { workspaceId, period }), 'closing_get').steps.find((s) => s.stepId === id).assignment;
  const backup = (workspaceId) => write('create_backup', { workspaceId }).artifactRef;
  const restore = (source, more = {}, actor) => write('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, ...more }, actor);
  const rows = (workspaceId) => store.db.prepare('SELECT period, step_id, user_id, due_at, created_at, created_by FROM closing_assignment WHERE workspace_id = ? ORDER BY rowid').all(workspaceId);
  return { store, run, write, people, invite, assign, seen, backup, restore, rows, close };
}

/** Edit the bundle as any SQLite client can, and write its checksum again. */
function edit(bundle, act) {
  const path = join(bundle, 'data.sqlite');
  const snap = new Database(path);
  snap.pragma('foreign_keys = OFF');
  for (const { name } of snap.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'closing_assignment'").all()) snap.exec(`DROP TRIGGER "${name}"`);
  act(snap);
  snap.close();
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const bytes = readFileSync(path);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaShape;
  delete manifest.schemaFingerprint;
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(manifest));
}

const company = (i, name = 'Lindenhof Beispiel AG') => i.write('create_workspace', { name }).workspaceId;

test('H1: months, a year, superseded rows and dates: the history lands in order, and no step shows another person or date', (t) => {
  const here = install(t);
  const ws = company(here);
  const [anna, beat] = [here.invite(ws, 'anna'), here.invite(ws, 'beat')];
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: anna, dueAt: '2026-02-10' });
  here.assign(ws, '2026-02', 'accruals', { dueAt: '2026-03-09' }); // the row takes the carried person
  here.assign(ws, '2026-03', 'accruals', { assigneeUserId: beat });
  here.assign(ws, '2026-03', 'accruals', { assigneeUserId: anna });
  here.assign(ws, '2026-04', 'accruals', { assigneeUserId: null });
  here.assign(ws, '2026-01', 'entries', { assigneeUserId: beat });
  here.assign(ws, '2026-01', 'entries', { assigneeUserId: null, dueAt: '2026-02-11' });
  here.assign(ws, '2026-01', 'bank', { dueAt: '2026-02-12' });
  const source = here.backup(ws);
  const there = install(t);
  const r = there.restore(source);
  assert.equal(r.closingPeopleLeftOut, 3, 'accruals of January, February and March');
  assert.deepEqual(there.rows(r.workspaceId), here.rows(ws).map((x) => ({ ...x, user_id: null })), 'the same rows in the same order');
  for (const p of MONTHS) {
    for (const s of ['accruals', 'entries', 'bank']) {
      const [a, b] = [here.seen(ws, p, s), there.seen(r.workspaceId, p, s)];
      assert.equal(b?.userId ?? null, null, `${p} ${s}`);
      assert.equal(b?.dueAt ?? null, a?.dueAt ?? null, `${p} ${s}: the date`);
    }
  }
  assert.throws(() => there.store.db.prepare("UPDATE closing_assignment SET due_at = '2026-12-31'").run(), /append_only/);
  assert.throws(() => there.store.db.prepare('DELETE FROM closing_assignment').run(), /append_only/);
  // A person here can be named again, and the next months carry them.
  const clara = there.invite(r.workspaceId, 'clara');
  there.assign(r.workspaceId, '2026-02', 'accruals', { assigneeUserId: clara });
  assert.deepEqual([there.seen(r.workspaceId, '2026-02', 'accruals').userId, there.seen(r.workspaceId, '2026-02', 'accruals').dueAt], [clara, '2026-03-09']);
  assert.equal(there.seen(r.workspaceId, '2026-03', 'accruals')?.userId ?? null, null, 'March has its own row, with nobody');
  // The copy's own backup restores on a third install and counts Clara alone.
  assert.equal(install(t).restore(there.backup(r.workspaceId)).closingPeopleLeftOut, 1);
});

test('H2: some people known here, some not: each month shows the person it had or nobody, never the one of another month', (t) => {
  const here = install(t);
  const ws = company(here);
  const [anna, beat] = [here.invite(ws, 'anna'), here.invite(ws, 'beat')];
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: anna });
  here.assign(ws, '2026-02', 'accruals', { assigneeUserId: beat });
  here.assign(ws, '2026-04', 'accruals', { assigneeUserId: anna });
  const source = here.backup(ws);
  edit(source, (snap) => snap.prepare('UPDATE closing_assignment SET user_id = ? WHERE user_id = ?').run('user_00000000-0000-4000-8000-000000000001', beat));
  const r = here.restore(source);
  assert.equal(r.closingPeopleLeftOut, 1);
  here.invite(r.workspaceId, 'anna');
  assert.deepEqual(MONTHS.map((p) => here.seen(r.workspaceId, p, 'accruals')?.userId ?? null), [anna, null, null, anna, anna]);
});

test('H3: the local seat as the assignee: another install has its own `studio`, which is never taken for the person of the bundle', (t) => {
  const here = install(t);
  const ws = company(here);
  here.invite(ws, 'anna'); // seats studio
  const me = here.people(ws).find((m) => m.actorId === 'studio').userId;
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: me, dueAt: '2026-02-10' });
  const source = here.backup(ws);
  const there = install(t);
  there.invite(company(there), 'beat');
  const r = there.restore(source);
  assert.equal(r.closingPeopleLeftOut, 1);
  assert.deepEqual(there.seen(r.workspaceId, '2026-01', 'accruals'), { userId: null, name: null, kind: null, carried: false, dueAt: '2026-02-10' });
  const beside = here.restore(source);
  assert.equal('closingPeopleLeftOut' in beside, false);
  assert.equal(here.seen(beside.workspaceId, '2026-01', 'accruals').userId, me);
});

test('H4: a crafted bundle that names a user of this install gets no name, no mail address and no right for them', (t) => {
  const here = install(t);
  const ws = company(here);
  const anna = here.invite(ws, 'anna');
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: anna });
  const source = here.backup(ws);
  const there = install(t);
  const other = company(there, 'Nachbar Beispiel GmbH');
  const vera = there.invite(other, 'vera');
  edit(source, (snap) => snap.prepare('UPDATE closing_assignment SET user_id = ?').run(vera));
  const r = there.restore(source);
  const said = JSON.stringify([r, there.run('closing_get', { workspaceId: r.workspaceId, period: '2026-01' }), there.run('closing_overview', { workspaceId: r.workspaceId }), there.run('list_members', { workspaceId: r.workspaceId })]);
  assert.equal(/vera@|muster\.example/.test(said), false);
  assert.equal(there.seen(r.workspaceId, '2026-01', 'accruals').name, null);
  assert.equal(there.seen(r.workspaceId, '2026-02', 'accruals'), null, 'not carried on: not a member of this company');
  const actor = there.store.db.prepare('SELECT actor_id FROM user WHERE id = ?').pluck().get(vera);
  assert.equal(there.store.db.prepare('SELECT COUNT(*) FROM workspace_member WHERE workspace_id = ? AND user_id = ?').pluck().get(r.workspaceId, vera), 0);
  if (actor !== null) assert.deepEqual(CAPABILITY_IDS.filter((c) => capabilityFor(there.store, r.workspaceId, actor, c)), []);
});

for (const [what, value] of [['empty text', ''], ['bytes', Buffer.from('user_00000000-0000-4000-8000-000000000002')], ['a number', 7], ['the id of an account', null]])
  test(`H5: a crafted person (${what}) lands with nobody and is counted`, (t) => {
    const here = install(t);
    const ws = company(here);
    here.assign(ws, '2026-01', 'accruals', { assigneeUserId: here.invite(ws, 'anna'), dueAt: '2026-02-10' });
    const source = here.backup(ws);
    edit(source, (snap) => snap.prepare('UPDATE closing_assignment SET user_id = ?').run(value ?? snap.prepare('SELECT id FROM account LIMIT 1').pluck().get()));
    const there = install(t);
    const r = there.restore(source);
    assert.equal(r.closingPeopleLeftOut, 1);
    assert.deepEqual(there.rows(r.workspaceId).map((x) => [x.user_id, x.due_at]), [[null, '2026-02-10']]);
  });

test('H6: a bundle without the table, and one with no person, say nothing; a refused restore leaves nothing; a replay answers the same', (t) => {
  const here = install(t);
  const ws = company(here);
  const none = here.backup(ws);
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: here.invite(ws, 'anna') });
  const old = here.backup(ws);
  edit(old, (snap) => snap.exec('DROP TABLE closing_assignment'));
  const there = install(t);
  assert.equal('closingPeopleLeftOut' in there.restore(none), false);
  assert.equal('closingPeopleLeftOut' in there.restore(old), false);
  const full = here.backup(ws);
  const once = { idempotencyKey: key(), newWorkspaceName: 'Einmal' };
  const first = there.restore(full, once);
  assert.deepEqual(there.restore(full, once), first);
  assert.equal(there.rows(first.workspaceId).length, 1);
  const count = () => there.store.db.prepare('SELECT (SELECT COUNT(*) FROM workspace) AS w, (SELECT COUNT(*) FROM closing_assignment) AS c').get();
  const before = count();
  const broken = here.backup(ws);
  edit(broken, (snap) => snap.prepare('UPDATE closing_assignment SET step_id = ?').run(first.workspaceId));
  const refused = there.run('restore_backup', { source: broken, newWorkspaceName: 'Nein', confirmed: true, idempotencyKey: key() });
  assert.equal(refused.ok, false, 'a reference to another company of this install is still refused');
  assert.equal('closingPeopleLeftOut' in refused, false);
  assert.deepEqual(count(), before);
});

test('H7: an agent restore of such a company succeeds; the owner it acts for is named on the step again', (t) => {
  const here = install(t);
  const ws = company(here);
  const anna = here.invite(ws, 'anna');
  const me = here.people(ws).find((m) => m.actorId === 'studio').userId;
  here.write('settings_set', { workspaceId: ws, key: 'access.agent_restore', value: 'on' });
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: me });
  here.assign(ws, '2026-01', 'entries', { assigneeUserId: anna });
  const r = here.restore(here.backup(ws), { reason: 'Stand prüfen' }, 'agent');
  assert.equal('closingPeopleLeftOut' in r, false);
  assert.equal(here.seen(r.workspaceId, '2026-01', 'accruals').userId, me);
  assert.equal(here.seen(r.workspaceId, '2026-02', 'accruals').carried, true);
  assert.deepEqual([here.seen(r.workspaceId, '2026-01', 'entries').userId, here.seen(r.workspaceId, '2026-01', 'entries').name], [anna, null]);
  assert.equal(here.people(r.workspaceId).some((m) => m.userId === anna), false);
});

for (const sanitize of ['raw', 'pseudonymize'])
  test(`H8: a copy of one company (${sanitize}) into an environment with its own people, twice, leaves theirs alone`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-crcp-env-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const now = () => AT;
    const made = {};
    const seed = (name, person) => (location) => {
      const i = install(t, location);
      const ws = company(i, name);
      const user = i.invite(ws, person);
      i.assign(ws, '2026-01', 'accruals', { assigneeUserId: user, dueAt: '2026-02-10' });
      made[person] = { ws, user };
      i.close();
    };
    const deps = withMaskedCopiesOn({
      supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner', now, ids: systemIdGen, clock: { now },
      seeders: { minimal: seed('Zielort Beispiel GmbH', 'zoe'), full: seed('Quelle Beispiel GmbH', 'anna') },
    });
    for (const [name, s, tierRank] of [['src', 'full', 250], ['dst', 'minimal', 40]]) must(envCreate(deps, { name, policy: 'synthetic', seed: s, tierRank, confirmed: true }), name);
    for (let n = 0; n < 2; n += 1) must(envCopy(deps, { source: 'src', target: 'dst', scope: `mandate:${made.anna.ws}`, sanitize, confirmed: true }), `copy ${n}`);
    const dst = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db'), clock: { now } });
    t.after(() => dst.close());
    const all = dst.db.prepare('SELECT workspace_id, user_id, due_at FROM closing_assignment ORDER BY rowid').all();
    assert.equal(all.length, 2);
    assert.deepEqual(all.filter((x) => x.workspace_id === made.zoe.ws), [{ workspace_id: made.zoe.ws, user_id: made.zoe.user, due_at: '2026-02-10' }]);
    assert.deepEqual(all.filter((x) => x.workspace_id !== made.zoe.ws).map((x) => [x.user_id, x.due_at]), [[null, '2026-02-10']]);
    assert.deepEqual(dst.db.pragma('foreign_key_check'), []);
    assert.throws(() => dst.db.prepare('DELETE FROM closing_assignment').run(), /append_only/);
  });

test('H9: the guard would see a new carried column that names a user, and the workspace row names no table a bundle leaves out', () => {
  const store = new SqliteStore({ location: ':memory:', clock: { now: () => AT } });
  store.db.exec('CREATE TABLE crcp_probe (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id), who TEXT REFERENCES user(id))');
  const carried = new Set(restoreLoadTables(store.db));
  const out = (table) => store.db.pragma(`foreign_key_list("${table}")`).filter((fk) => fk.table !== 'workspace' && !carried.has(fk.table)).map((fk) => fk.from);
  assert.deepEqual([out('crcp_probe'), out('workspace'), out('audit_log')], [['who'], [], []]);
  store.close();
});

test('F1 (repaired): the count leaves out a step of a closed month, for which closing_assign refuses a person', (t) => {
  const here = install(t);
  const ws = company(here);
  const anna = here.invite(ws, 'anna');
  here.assign(ws, '2026-01', 'accruals', { assigneeUserId: anna });
  here.assign(ws, '2026-02', 'accruals', { assigneeUserId: anna });
  here.write('lock_period', { workspaceId: ws, period: '2026-01', kind: 'hard' });
  const there = install(t);
  const r = there.restore(here.backup(ws));
  const clara = there.invite(r.workspaceId, 'clara');
  const open = ['2026-01', '2026-02'].filter((period) => there.run('closing_assign', { workspaceId: r.workspaceId, period, stepId: 'accruals', assigneeUserId: clara, idempotencyKey: key() }).ok);
  assert.deepEqual([r.closingPeopleLeftOut, open], [1, ['2026-02']]);
});

test('F1 (repaired): a locked year takes its own steps and those of its months out of the count, another year keeps them', (t) => {
  const here = install(t);
  const ws = company(here);
  const anna = here.invite(ws, 'anna');
  const yearStep = must(here.run('closing_get', { workspaceId: ws, period: '2025' }), 'year').steps[0].stepId;
  for (const [period, step] of [['2025-12', 'accruals'], ['2025', yearStep], ['2026-01', 'accruals'], ['2026', yearStep]]) here.assign(ws, period, step, { assigneeUserId: anna });
  here.write('lock_period', { workspaceId: ws, period: '2025', kind: 'hard' });
  assert.equal(install(t).restore(here.backup(ws)).closingPeopleLeftOut, 2);
});

/** Delta reading of the repaired count: it equals the steps `closing_assign` still takes a person for, whatever the lock and the year. */
for (const start of ['01-01', '04-01', '07-01', '12-01', '02-29'])
  test(`D1: fiscal year from ${start}: the count is what closing_assign accepts, soft and hard, month and year; a replay answers the same`, (t) => {
    const here = install(t);
    const ws = company(here);
    const anna = here.invite(ws, 'anna');
    here.store.db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run(start, ws);
    const yearStep = must(here.run('closing_get', { workspaceId: ws, period: '2025' }), 'year').steps[0].stepId;
    const all = [];
    for (let y = 2024; y <= 2026; y += 1) all.push([String(y), yearStep], ...['01', '02', '03', '06', '07', '11', '12'].map((m) => [`${y}-${m}`, 'accruals']));
    for (const [period, step] of all) here.assign(ws, period, step, { assigneeUserId: anna });
    for (const [period, kind] of [['2024', 'soft'], ['2025', 'hard'], ['2026-06', 'soft'], ['2026-07', 'hard']]) here.write('lock_period', { workspaceId: ws, period, kind });
    const there = install(t);
    there.write('lock_period', { workspaceId: company(there, 'Nachbar Beispiel GmbH'), period: '2026', kind: 'hard' }); // another company's lock says nothing
    const once = { idempotencyKey: key(), newWorkspaceName: 'Einmal' };
    const source = here.backup(ws);
    const r = there.restore(source, once);
    const clara = there.invite(r.workspaceId, 'clara');
    const takes = all.filter(([period, stepId]) => there.run('closing_assign', { workspaceId: r.workspaceId, period, stepId, assigneeUserId: clara, idempotencyKey: key() }).ok);
    assert.ok(takes.length > 0 && takes.length < all.length);
    // D-F1 (LOW, today's behaviour): a year from 29 February. `closing_assign` asks for the month's real last day (28.02.2026, the
    // locked year before), the count for a 31st; one step too many. With the real last day in both this is `takes.length` too.
    assert.equal(r.closingPeopleLeftOut, takes.length + (start === '02-29' ? 1 : 0), takes.map(([p]) => p).join(' '));
    there.write('unlock_period', { workspaceId: r.workspaceId, period: '2026-06' });
    assert.deepEqual(there.restore(source, once), r, 'the replay');
  });

test('D2: crafted period and fiscal year texts neither break the restore nor hide an open step', (t) => {
  const here = install(t);
  const ws = company(here);
  const anna = here.invite(ws, 'anna');
  for (const period of ['2026-01', '2026-02', '2026-03', '2026-04']) here.assign(ws, period, 'accruals', { assigneeUserId: anna });
  here.write('lock_period', { workspaceId: ws, period: '2025', kind: 'hard' });
  const there = install(t);
  for (const [texts, start] of [[['', '2025', '0000-00'], '01-01'], [['2025-12-31', '["2025"]', '2025-12\n'], '01-01'], [[Buffer.from('2025-12'), "'; DROP TABLE x; --", '9999-99'], ''], [['\u0000', 'ganz und gar kein Monat', '2025-13'], 'kein Tag']]) {
    const source = here.backup(ws);
    edit(source, (snap) => {
      const ids = snap.prepare('SELECT id FROM closing_assignment ORDER BY rowid').pluck().all();
      texts.forEach((x, n) => snap.prepare('UPDATE closing_assignment SET period = ? WHERE id = ?').run(x, ids[n]));
      snap.prepare('UPDATE workspace SET fiscal_year_start = ?').run(start);
    });
    const r = there.run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key() });
    assert.equal(r.ok, true, `${JSON.stringify(texts)}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.ok(r.closingPeopleLeftOut >= 1 && r.closingPeopleLeftOut <= 4, JSON.stringify([texts, r.closingPeopleLeftOut]));
    t.diagnostic(`${JSON.stringify(texts)} start ${JSON.stringify(start)}: ${r.closingPeopleLeftOut}`);
  }
});
