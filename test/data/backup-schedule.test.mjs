// G04 item 18 (betrieb-1): the backup that is made by itself, what it clears and what a person is told. Counted on rows and
// on files, never on a return value alone. Every name and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { instantOfHour } from '../../dist/core/time/day.js';
import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { makeContext } from '../../dist/core/context.js';
import { runBackupStep } from '../../dist/core/data/backupSchedule.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixture } from '../api/conformance-contract.mjs';

const only = { bankAutoSync: false, belegeingang: false, ruleMiner: false, autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, assetAutoRun: false, settlementPull: false, procurement: false };
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

/** A company whose clock is set by hand. Zurich is two hours ahead of UTC in July 2026. */
function book(start = '2026-07-01T08:00:00.000Z') {
  const fx = fixture();
  let at = Date.parse(start);
  let n = 0;
  const deps = { ...fx.deps, clock: { now: () => new Date(at).toISOString() } };
  const as = (actor, workspaceId = fx.workspaceId) => (verb, input = {}) => {
    const key = getAction(verb).inputSchema.required?.includes('idempotencyKey') && input.idempotencyKey === undefined ? { idempotencyKey: `bs-${++n}` } : {};
    return getAction(verb).run({ ...deps, actor }, { workspaceId, ...key, ...input });
  };
  const S = as('studio');
  const scheduler = createScheduler(deps, { ...only, now: () => new Date(at) });
  const set = (key, value) => ok(S('settings_set', { key, value }));
  const list = () => ok(S('list_backups'));
  const mine = () => list().backups.filter((b) => b.bySchedule);
  const waits = () => ok(S('attention_list')).items.filter((i) => i.queueId === 'backup_trouble');
  return { fx, deps, as, S, set, list, mine, waits, tick: () => scheduler.tickOnce(), at: (iso) => (at = Date.parse(iso)), db: fx.deps.store.db };
}

test('off by default: the clock makes no backup and says nothing', () => {
  const { tick, list, waits } = book();
  tick();
  assert.deepEqual([list().backups.length, list().schedule.mode, list().schedule.nextOn, waits().length], [0, 'off', null, 0]);
});

test('daily: once per due day at the hour of the company, however often the clock asks', () => {
  const { set, tick, mine, list, at } = book();
  set('backup.schedule', 'daily');
  tick();
  tick();
  assert.equal(mine().length, 1, 'just switched on, the last due evening is made up for at once');
  assert.equal(list().schedule.nextOn, '2026-07-01');
  at('2026-07-01T17:59:00.000Z');
  tick();
  assert.equal(mine().length, 1, '19:59 in Zurich is not yet 20 o’clock');
  at('2026-07-01T18:00:00.000Z');
  tick();
  tick();
  assert.equal(mine().length, 2);
  assert.deepEqual([list().schedule.nextOn, list().schedule.last.dueOn, list().schedule.last.error], ['2026-07-02', '2026-07-01', null]);
  at('2026-07-05T07:00:00.000Z');
  tick();
  tick();
  assert.equal(mine().length, 3, 'three evenings with the computer off are made up for by one backup');
});

test('weekly: on the chosen day only', () => {
  const { set, tick, mine, list, at } = book();
  set('backup.weekday', 'fri');
  set('backup.schedule', 'weekly');
  tick();
  assert.deepEqual([mine().length, list().schedule.last.dueOn, list().schedule.nextOn], [1, '2026-06-26', '2026-07-03']);
  at('2026-07-02T19:00:00.000Z');
  tick();
  assert.equal(mine().length, 1);
  at('2026-07-03T19:00:00.000Z');
  tick();
  assert.equal(mine().length, 2);
});

test('it keeps the newest of its own, and never touches one made by hand or a damaged one in place of a sound one', () => {
  const { S, set, tick, mine, list, at } = book();
  const byHand = ok(S('create_backup'));
  set('backup.keep', 2);
  set('backup.schedule', 'daily');
  tick();
  const refs = [mine()[0].artifactRef];
  for (const day of ['02', '03', '04']) {
    at(`2026-07-${day}T19:00:00.000Z`);
    tick();
    refs.push(mine()[0].artifactRef);
  }
  assert.deepEqual(refs.map((r) => existsSync(r)), [false, false, true, true]);
  assert.deepEqual([mine().length, existsSync(byHand.artifactRef), list().backups.length], [2, true, 3]);
  // One of the two kept loses its file: it counts no more, so the sound one stays beside the next.
  rmSync(refs[3], { recursive: true });
  at('2026-07-05T19:00:00.000Z');
  tick();
  assert.equal(existsSync(refs[2]), true);
});

test('the backup a move holds as its way back is not cleared before the move is closed', () => {
  const { S, set, tick, mine, at, db } = book();
  const plan = () => db.prepare('SELECT backup_ref FROM migration_plan').get();
  const planId = ok(S('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch' })).planId;
  db.prepare("UPDATE migration_plan SET status = 'planned' WHERE id = ?").run(planId);
  set('backup.keep', 1);
  set('backup.schedule', 'daily');
  tick();
  const held = mine()[0];
  assert.equal(JSON.parse(plan().backup_ref).backupId, held.backupId);
  // The first records of the move are in the book: from here on a later backup is no way back of it.
  db.prepare("UPDATE migration_plan SET status = 'live', backup_ref = json_set(backup_ref, '$.committedAt', '2026-07-02T08:00:00.000Z') WHERE id = ?").run(planId);
  for (const day of ['02', '03', '04']) {
    at(`2026-07-${day}T19:00:00.000Z`);
    tick();
  }
  assert.equal(existsSync(held.artifactRef), true);
  assert.equal(JSON.parse(plan().backup_ref).backupId, held.backupId);
  assert.equal(mine().length, 2, 'the held one stands beside the one that is kept');
  db.prepare("UPDATE migration_plan SET status = 'closed' WHERE id = ?").run(planId);
  at('2026-07-05T19:00:00.000Z');
  tick();
  assert.equal(existsSync(held.artifactRef), false);
  assert.equal(mine().length, 1);
});

test('keep 0 clears nothing', () => {
  const { set, tick, mine, at } = book();
  set('backup.keep', 0);
  set('backup.schedule', 'daily');
  for (const day of ['02', '03', '04']) {
    at(`2026-07-${day}T19:00:00.000Z`);
    tick();
  }
  assert.equal(mine().length, 3);
});

test('a backup that fails stands in the to-dos, is tried again each hour, and goes away once one worked', () => {
  const b = book();
  const dir = b.deps.backupDir;
  b.set('backup.schedule', 'daily');
  b.tick();
  b.at('2026-07-01T19:00:00.000Z');
  // A file stands where the folder should be: nothing can be written there.
  b.deps.backupDir = '/dev/null/backups';
  b.tick();
  assert.deepEqual(b.waits().map((i) => [i.titleKey, i.titleParams.date, i.reasonCode]), [['attention.item.backupTrouble.failed', '2026-07-01', 'export_destination_unwritable']]);
  b.at('2026-07-01T19:30:00.000Z');
  b.tick();
  assert.equal(b.list().schedule.last.attempts, 1, 'not before an hour has gone by');
  b.at('2026-07-01T20:01:00.000Z');
  b.tick();
  assert.equal(b.list().schedule.last.attempts, 2);
  b.deps.backupDir = dir;
  b.at('2026-07-01T21:02:00.000Z');
  b.tick();
  assert.deepEqual([b.waits().length, b.list().schedule.last.error, b.list().schedule.last.attempts, b.mine().length], [0, null, 0, 2]);
});

test('a backup made by hand after the failure ends the line too', () => {
  const b = book();
  const dir = b.deps.backupDir;
  b.deps.backupDir = '/dev/null/backups';
  b.set('backup.schedule', 'daily');
  b.tick();
  assert.equal(b.waits().length, 1);
  b.deps.backupDir = dir;
  b.at('2026-07-01T08:05:00.000Z');
  ok(b.S('create_backup'));
  assert.equal(b.waits().length, 0);
});

test('backup.warn_days: an old backup is named, an empty company is not, and 0 says nothing', () => {
  const b = book();
  b.set('backup.warn_days', 3);
  b.at('2026-07-20T08:00:00.000Z');
  assert.equal(b.waits().length, 0, 'no entry yet, nothing to lose');
  const account = (number) => ok(b.S('list_accounts')).accounts.find((a) => a.number === number).id;
  ok(b.S('post_entry', { date: '2026-07-20', source: 'manual', description: 'Porto', lines: [{ account: account('6500'), debit: 1250 }, { account: account('1020'), credit: 1250 }] }));
  b.at('2026-07-22T08:00:00.000Z');
  assert.equal(b.waits().length, 0);
  b.at('2026-07-23T08:00:00.000Z');
  assert.equal(b.waits()[0]?.titleKey, 'attention.item.backupTrouble.none');
  ok(b.S('create_backup'));
  assert.equal(b.waits().length, 0);
  b.at('2026-07-27T08:00:00.000Z');
  assert.deepEqual(b.waits().map((i) => [i.titleKey, i.titleParams.count]), [['attention.item.backupTrouble.late', 4]]);
  b.set('backup.warn_days', 0);
  assert.equal(b.waits().length, 0);
});

test('it runs as the person who switched it on, else as the owner seat; with neither right it fails out loud', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  const setter = (who) => b.db.prepare("UPDATE workspace_setting SET updated_by = ? WHERE key = 'backup.schedule'").run(who);
  const last = () => [b.mine()[0].createdBy, b.list().schedule.last.error];
  b.tick();
  assert.deepEqual(last(), ['studio', null]);
  // With a member list, somebody who left it may not, and an agent never does: the owner seat makes it.
  ok(b.S('invite_member', { email: 'leser@muster.example', role: 'viewer' }));
  for (const [who, day] of [['weg', '01'], ['agent', '02']]) {
    setter(who);
    b.at(`2026-07-${day}T19:00:00.000Z`);
    b.tick();
    assert.deepEqual(last(), ['studio', null], who);
    assert.equal(b.list().schedule.last.dueOn, `2026-07-${day}`);
  }
  withBothGates(b.db, 'backup_snapshot', () => b.db.prepare('UPDATE workspace_member SET accepted_at = NULL WHERE workspace_id = ?').run(b.fx.workspaceId));
  const before = b.db.prepare('SELECT COUNT(*) AS n FROM backups').get().n;
  b.at('2026-07-03T19:00:00.000Z');
  b.tick();
  assert.deepEqual([b.db.prepare('SELECT due_on, error_code FROM backup_schedule_failure').get(), b.db.prepare('SELECT COUNT(*) AS n FROM backups').get().n], [{ due_on: '2026-07-03', error_code: 'no_seat_may_back_up' }, before]);
});

test('an agent cannot switch it or what it clears without a person', () => {
  const { as } = book();
  for (const [key, value] of [['backup.schedule', 'daily'], ['backup.keep', 1], ['backup.hour', 3], ['backup.weekday', 'mon']]) assert.equal(as('agent')('settings_set', { key, value }).error, 'human_only', key);
});

test('§H-TENANT: the schedule of one company backs up, clears and reports that one only', () => {
  const b = book();
  const other = ok(getAction('create_workspace').run({ ...b.deps, actor: 'studio' }, { name: 'Zweite Muster GmbH', idempotencyKey: 'bs-second' })).workspaceId;
  const O = b.as('studio', other);
  ok(O('settings_set', { key: 'backup.schedule', value: 'daily' }));
  ok(O('settings_set', { key: 'backup.keep', value: 1 }));
  const first = ok(b.S('create_backup'));
  for (const day of ['01', '02', '03']) {
    b.at(`2026-07-${day}T19:00:00.000Z`);
    b.tick();
  }
  assert.deepEqual([b.list().backups.map((x) => x.backupId), b.list().schedule.last], [[first.backupId], null]);
  assert.equal(ok(O('list_backups')).backups.length, 1);
  assert.equal(existsSync(first.artifactRef), true);
});

test('a company told to do nothing by itself is not backed up, and an archived one neither', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  b.set('automation.scheduler', 'off');
  b.tick();
  assert.equal(b.list().backups.length, 0);
  b.set('automation.scheduler', 'on');
  b.db.prepare('UPDATE workspace SET archived = 1 WHERE id = ?').run(b.fx.workspaceId);
  b.tick();
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM backups').get().n, 0);
});

test('a clock that once ran ahead: the backups dated in the future push no later one out, and none of them counts as young', () => {
  const b = book('2030-07-01T19:00:00.000Z');
  b.set('backup.keep', 1);
  b.set('backup.schedule', 'daily');
  b.tick();
  const ahead = b.mine()[0].artifactRef;
  // The clock is put right.
  for (const day of ['02', '03']) {
    b.at(`2026-07-${day}T19:00:00.000Z`);
    b.tick();
  }
  assert.deepEqual([b.mine().map((x) => x.createdAt.slice(0, 10)), existsSync(ahead)], [['2026-07-03'], false]);
  assert.equal(b.list().schedule.last.dueOn, '2026-07-03');
  // Only the one from the future is left: it says nothing about its age.
  const c = book('2030-07-01T19:00:00.000Z');
  ok(c.S('create_backup'));
  c.at('2026-07-01T08:00:00.000Z');
  c.set('backup.warn_days', 2);
  const account = (number) => ok(c.S('list_accounts')).accounts.find((a) => a.number === number).id;
  ok(c.S('post_entry', { date: '2026-07-01', source: 'manual', description: 'Porto', lines: [{ account: account('6500'), debit: 1250 }, { account: account('1020'), credit: 1250 }] }));
  c.at('2026-07-04T08:00:00.000Z');
  assert.equal(c.waits()[0]?.titleKey, 'attention.item.backupTrouble.none');
});

test('a schedule in a company where nothing runs by itself is said, with no next day', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  b.set('automation.scheduler', 'off');
  b.tick();
  assert.deepEqual(b.waits().map((i) => i.titleKey), ['attention.item.backupTrouble.stopped']);
  assert.equal(b.list().schedule.nextOn, null);
  b.set('backup.schedule', 'off');
  assert.equal(b.waits().length, 0);
});

test('no input marks a day: a backup an agent asks for is its own, whatever it sends along, and the day gets its backup', () => {
  const b = book();
  for (const more of [{ idempotencyKey: 'backup-schedule:2026-07-02' }, { backupDueOn: '2026-07-02', dueOn: '2026-07-02', due_on: '2026-07-02' }]) b.as('agent')('create_backup', more);
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM backups WHERE due_on IS NOT NULL').get().n, 0);
  b.set('backup.schedule', 'daily');
  b.at('2026-07-02T19:00:00.000Z');
  b.tick();
  assert.deepEqual([b.mine().length, b.mine()[0].createdAt], [1, '2026-07-02T19:00:00.000Z']);
});

test('a day whose backup was deleted by hand gets one more, one whose file is gone gets none and is told', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  b.tick();
  const [first] = b.mine();
  ok(b.S('create_backup'));
  ok(b.S('delete_backup', { backupId: first.backupId }));
  b.tick();
  b.tick();
  assert.equal(b.mine().length, 1);
  for (const row of b.list().backups) rmSync(row.artifactRef, { recursive: true });
  b.at('2026-07-01T10:30:00.000Z');
  b.tick();
  b.tick();
  assert.deepEqual([b.list().backups.length, b.waits().map((i) => i.titleKey)], [2, ['attention.item.backupTrouble.missing']]);
});

test('a book that is always busy: no attempt leaves a reason, and after two hours the missing backup is told', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  const ctx = makeContext(b.deps.store, { workspaceId: b.fx.workspaceId, actor: 'system', clock: b.deps.clock, ids: b.deps.ids });
  for (const error of ['store_busy', 'book_held']) assert.equal(runBackupStep(ctx, () => ({ ok: false, error })), null);
  b.at('2026-07-01T09:59:00.000Z');
  assert.equal(b.waits().length, 0);
  b.at('2026-07-01T10:00:00.000Z');
  assert.deepEqual(b.waits().map((i) => [i.titleKey, i.titleParams.date]), [['attention.item.backupTrouble.missing', '2026-06-30']]);
  b.tick();
  assert.equal(b.waits().length, 0);
});

test('the next seat is asked when the first may not', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  ok(b.S('invite_member', { email: 'leser@muster.example', role: 'viewer' }));
  withBothGates(b.db, 'backup_snapshot', () => {
    b.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-a', 'anna', 'anna@example.test', 'Anna', 'human', '2026-01-01')").run();
    b.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES ('m-a', ?, 'u-a', 'owner', '2026-01-01', '2026-01-01', 'studio')").run(b.fx.workspaceId);
  });
  b.db.prepare("UPDATE workspace_setting SET updated_by = 'anna' WHERE key = 'backup.schedule'").run();
  const asked = [];
  const ctx = makeContext(b.deps.store, { workspaceId: b.fx.workspaceId, actor: 'system', clock: b.deps.clock, ids: b.deps.ids });
  runBackupStep(ctx, (verb, actor, _input, dueOn) => (asked.push([verb, actor, dueOn]), { ok: false, error: 'permission_denied' }));
  assert.deepEqual(asked, [['create_backup', 'anna', '2026-06-30'], ['create_backup', 'studio', '2026-06-30']]);
  // The clock was put back since: the next attempt does not wait for the time of the last one.
  b.at('2026-07-01T07:30:00.000Z');
  b.tick();
  assert.equal(b.mine().length, 1);
});

test('two processes on one book at the same moment make one backup for the day, whichever comes first', { timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-two-'));
  const file = join(dir, 'book.db');
  const at = '2026-07-01T19:00:00.000Z';
  const store = new SqliteStore({ location: file });
  let n = 0;
  const deps = { ...freshDeps(), store, clock: { now: () => at }, ids: { next: (p) => `${p}_a${++n}` }, backupDir: join(dir, 'backups') };
  const { workspaceId } = mintWorkspace(deps, 'Muster Velo AG', 'ws-two');
  ok(getAction('settings_set').run({ ...deps, actor: 'studio' }, { workspaceId, key: 'backup.schedule', value: 'daily', idempotencyKey: 'two' }));
  store.db.close();
  const worker = fileURLToPath(new URL('./backup-schedule-worker.mjs', import.meta.url));
  const start = Date.now() + 1500;
  const run = (wait) => new Promise((done) => execFile(process.execPath, [worker, file, deps.backupDir, String(start + wait), at], (e, out, errOut) => done(e === null ? out : `${e.message}${errOut}`)));
  const said = await Promise.all([run(0), run(5)]);
  const after = new SqliteStore({ location: file });
  const rows = after.db.prepare('SELECT storage_ref, due_on FROM backups').all();
  assert.deepEqual(rows.map((r) => r.due_on), ['2026-07-01'], said.join('\n'));
  assert.deepEqual(readdirSync(deps.backupDir).map((f) => join(deps.backupDir, f)), [rows[0].storage_ref], 'and no copy without a row is left');
  assert.equal(after.db.prepare('SELECT COUNT(*) AS n FROM backup_schedule_failure').get().n, 0);
  after.db.close();
});

test('days ticked off while the clock ran ahead still get their backup when they come', () => {
  for (const [mode, ahead, back, later] of [['daily', '2026-07-11', '2026-07-05', '2026-07-11'], ['weekly', '2026-07-10', '2026-07-04', '2026-07-10']]) {
    const b = book(`${ahead}T19:00:00.000Z`);
    b.set('backup.schedule', mode);
    b.tick();
    b.at(`${back}T08:00:00.000Z`);
    b.tick();
    const before = b.mine().length;
    b.at(`${later}T19:00:00.000Z`);
    b.tick();
    b.tick();
    assert.deepEqual([b.mine().length, b.list().schedule.last.dueOn], [before + 1, later], mode);
  }
});

test('list_backups counts what no believable backup holds', () => {
  const b = book('2030-07-01T19:00:00.000Z');
  ok(b.S('create_backup'));
  b.at('2026-07-01T08:00:00.000Z');
  const account = (number) => ok(b.S('list_accounts')).accounts.find((a) => a.number === number).id;
  ok(b.S('post_entry', { date: '2026-07-01', source: 'manual', description: 'Porto', lines: [{ account: account('6500'), debit: 1250 }, { account: account('1020'), credit: 1250 }] }));
  assert.deepEqual(b.list().unsaved, { entries: 1, since: null });
});

test('a day that has its backup is never told as missing: not after the clocks go back, not after its hour was moved', () => {
  const b = book('2026-10-23T08:00:00.000Z');
  b.set('backup.schedule', 'weekly');
  b.at('2026-10-23T18:00:30.000Z');
  b.tick();
  for (const at of ['2026-10-25T09:45:00.000Z', '2026-10-27T09:00:00.000Z', '2026-10-30T18:30:00.000Z']) {
    b.at(at);
    assert.equal(b.waits().length, 0, at);
  }
  const c = book('2026-07-03T06:01:00.000Z');
  c.set('backup.hour', 8);
  c.set('backup.schedule', 'weekly');
  c.tick();
  c.at('2026-07-03T09:00:00.000Z');
  c.set('backup.hour', 12);
  assert.equal(ok(c.S('list_backups')).schedule.nextOn, '2026-07-10', 'today is done');
  c.at('2026-07-06T14:05:00.000Z');
  assert.equal(c.waits().length, 0);
});

test('the clocks go back, nothing runs by itself: a backup made by hand just after the hour still ends the line', () => {
  const b = book('2026-10-24T17:00:00.000Z');
  b.set('backup.schedule', 'daily');
  b.set('automation.scheduler', 'off');
  assert.equal(b.waits().length, 1);
  b.at('2026-10-24T18:01:00.000Z');
  assert.equal(b.waits().length, 1);
  ok(b.S('create_backup'));
  b.at('2026-10-25T18:59:00.000Z');
  assert.equal(b.waits().length, 0, '19:59 in Zurich, winter time');
  b.at('2026-10-25T19:00:00.000Z');
  assert.equal(b.waits().length, 1);
});

test('the engine makes no second backup for a day that has one, whoever asks', () => {
  const b = book();
  const make = (day) => getAction('create_backup').run({ ...b.deps, actor: 'studio', backupDueOn: day }, { workspaceId: b.fx.workspaceId, idempotencyKey: `twice-${Math.random()}` });
  ok(make('2026-07-01'));
  assert.equal(make('2026-07-01').error, 'day_already_backed_up');
  ok(make('2026-07-02'));
  assert.deepEqual([b.mine().length, readdirSync(b.deps.backupDir).length], [2, 2]);
});

test('the hour of a due day as an instant, on the days the clocks change', () => {
  const b = book();
  const at = (day, hour) => new Date(instantOfHour(makeContext(b.deps.store, { workspaceId: b.fx.workspaceId, actor: 'system', clock: b.deps.clock, ids: b.deps.ids }), day, hour)).toISOString();
  assert.deepEqual(
    [at('2026-03-29', 1), at('2026-03-29', 2), at('2026-03-29', 3), at('2026-10-25', 2), at('2026-10-25', 3), at('2026-07-01', 20)],
    ['2026-03-29T00:00:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:00:00.000Z', '2026-10-25T00:00:00.000Z', '2026-10-25T02:00:00.000Z', '2026-07-01T18:00:00.000Z'],
  );
});
