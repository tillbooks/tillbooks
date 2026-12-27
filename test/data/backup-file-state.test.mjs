// G04 §0d item 6 (errors O2 and O4 of the walk of 23.12.2026): a backup whose file is gone or cannot be read says so and
// counts nowhere as a way back, the last way back is named before anybody deletes it, and a removal that did not work is
// no removal. Every name and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { withVorschlagFacts } from '../../dist/api/vorschlag-facts.js';
import { lastWayBackSaid } from '../../dist/core/agent/approving.js';
import { ruleOrigin, scheduledOrigin, seatOrigin } from '../../dist/core/origin.js';
import { makeContext } from '../../dist/core/context.js';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

/** A book of its own whose clock moves on by a day when told. */
function book() {
  const fx = fixture();
  let at = Date.parse('2026-07-01T08:00:00.000Z');
  let n = 0;
  const deps = { ...fx.deps, clock: { now: () => new Date(at).toISOString() } };
  const as = (actor, workspaceId = fx.workspaceId) => (verb, input = {}) => {
    const key = getAction(verb).inputSchema.required?.includes('idempotencyKey') && input.idempotencyKey === undefined ? { idempotencyKey: `fs-${++n}` } : {};
    return getAction(verb).run({ ...deps, actor }, { workspaceId, ...key, ...input });
  };
  as.deps = deps;
  const S = as('studio');
  const account = (number) => ok(S('list_accounts')).accounts.find((a) => a.number === number).id;
  const entry = (description) =>
    ok(S('post_entry', { date: '2026-06-30', source: 'manual', description, lines: [{ account: account('6500'), debit: 4590 }, { account: account('1020'), credit: 4590 }] }));
  const list = (input = {}) => ok(S('list_backups', input));
  const row = (backupId) => list().backups.find((b) => b.backupId === backupId);
  const step = (id) => ok(S('setup_status', { show: 'all' })).steps.find((x) => x.id === id);
  return { fx, deps, as, S, entry, list, row, step, db: fx.deps.store.db, nextDay: () => (at += 86_400_000) };
}
const gone = (b) => rmSync(b.artifactRef, { recursive: true, force: true });

/** Runs `act` while this computer answers `code` to one file call under `path` (root ignores file rights, so the call is refused itself). */
function refusing(call, path, code, act) {
  const real = fs[call];
  fs[call] = (p, ...rest) => {
    if (String(p).startsWith(path)) throw Object.assign(new Error(`${code}: refused, ${call} '${path}'`), { code });
    return real(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return act();
  } finally {
    fs[call] = real;
    syncBuiltinESMExports();
  }
}
const refusingToRemove = (path, code, act) => refusing('rmSync', path, code, act);

test('O2: a backup whose file is gone says missing, is no way back, and no filter calls it complete', () => {
  const { S, list, row } = book();
  const b = ok(S('create_backup'));
  assert.deepEqual([row(b.backupId).status, row(b.backupId).restorable], ['complete', true]);
  gone(b);
  assert.deepEqual([row(b.backupId).status, row(b.backupId).restorable, row(b.backupId).lastWayBack], ['missing', false, false]);
  assert.deepEqual(list({ status: 'complete' }).backups, []);
  assert.deepEqual(list({ status: 'missing' }).backups.map((x) => x.backupId), [b.backupId]);
});

test('O2: the folder without its books is incomplete, a file cut short cannot be read; an export the same', () => {
  const { S, row } = book();
  const [one, two, exported] = [ok(S('create_backup')), ok(S('create_backup')), ok(S('export_workspace'))];
  rmSync(join(one.artifactRef, 'data.sqlite'));
  truncateSync(join(two.artifactRef, 'data.sqlite'), 100);
  writeFileSync(join(exported.artifactRef, 'manifest.json'), '{');
  assert.deepEqual([one, two, exported].map((b) => row(b.backupId).status), ['incomplete', 'unreadable', 'unreadable']);
  gone(exported);
  assert.equal(row(exported.backupId).status, 'missing');
});

test('O2: the payroll file beside the books changes nothing in the list, for nobody: the books come back without it', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  const path = join(b.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.files['payroll-shadow.sqlite'] = { sha256: '0'.repeat(64), bytes: 10 };
  writeFileSync(path, JSON.stringify(manifest));
  assert.deepEqual([row(b.backupId).status, row(b.backupId).restorable], ['complete', true]);
  assert.doesNotMatch(JSON.stringify(row(b.backupId)), /payroll|shadow/i);
});

test('O2: what is unsaved counts from the newest backup that is still there and not found damaged', () => {
  const { S, entry, list, nextDay } = book();
  entry('Davor');
  const old = ok(S('create_backup'));
  nextDay();
  entry('Büromaterial');
  const fresh = ok(S('create_backup'));
  nextDay();
  entry('Danach');
  assert.equal(list().unsaved.entries, 1);
  gone(fresh);
  assert.deepEqual(list().unsaved, { entries: 2, since: '2026-07-01T08:00:00.000Z' });
  assert.deepEqual(list({ kind: 'export' }).unsaved.entries, 2, 'whatever is filtered');
  // Same length, another content: only the check sees it, and then it is no last good backup either.
  const file = join(old.artifactRef, 'data.sqlite');
  const bytes = readFileSync(file);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(file, bytes);
  assert.equal(list().unsaved.entries, 2, 'nobody looked yet');
  assert.equal(ok(S('check_backup', { backupId: old.backupId })).intact, false);
  assert.deepEqual(list().unsaved, { entries: 3, since: null });
});

test('O2: the set-up steps «Backup» and «Backup geprüft» need a backup that is still there', () => {
  const { S, step } = book();
  const one = ok(S('create_backup'));
  ok(S('check_backup', { backupId: one.backupId }));
  assert.deepEqual([step('S1').state, step('S2').state], ['done', 'done']);
  gone(one);
  assert.deepEqual([step('S1').state, step('S2').state], ['open', 'open']);
  const two = ok(S('create_backup'));
  assert.deepEqual([step('S1').state, step('S1').evidence.count, step('S2').state], ['done', 1, 'open']);
  ok(S('check_backup', { backupId: two.backupId }));
  assert.equal(step('S2').state, 'done');
});

test('O2: the door of a fresh install does not offer a bundle whose books are gone', () => {
  const { S, deps } = book();
  const [one, two] = [ok(S('create_backup')), ok(S('create_backup'))];
  rmSync(join(one.artifactRef, 'data.sqlite'));
  const offered = ok(getAction('list_restorable_backups').run({ ...deps, actor: 'studio' }, {})).backups.map((b) => b.source);
  assert.deepEqual([offered.includes(one.artifactRef), offered.includes(two.artifactRef)], [false, true]);
});

test('O2: a file that vanishes after the list was read is refused by name everywhere, and nothing is written', () => {
  const { S, db } = book();
  const b = ok(S('create_backup'));
  gone(b);
  const books = () => db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
  const before = books();
  for (const [verb, input] of [
    ['verify_backup', { source: b.artifactRef }],
    ['restore_backup', { source: b.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true }],
    ['backup_changes', { backupId: b.backupId }],
  ])
    assert.deepEqual([S(verb, input).error, S(verb, input).reason], ['backup_corrupt', 'source_missing'], verb);
  assert.deepEqual([ok(S('check_backup', { backupId: b.backupId })).reason, books()], ['source_missing', before]);
});

test('O2: books that cannot be read are a refusal of the comparison, never a crash', () => {
  const { S } = book();
  const b = ok(S('create_backup'));
  const file = join(b.artifactRef, 'data.sqlite');
  rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual([S('backup_changes', { backupId: b.backupId }).error, S('backup_changes', { backupId: b.backupId }).reason], ['backup_corrupt', 'file_unreadable']);
});

test('O1: the one backup that can still be played back is named, whatever the list is narrowed to', () => {
  const { S, list, row, db } = book();
  const one = ok(S('create_backup'));
  const exported = ok(S('export_workspace'));
  assert.deepEqual([row(one.backupId).lastWayBack, row(exported.backupId).lastWayBack], [true, false]);
  const two = ok(S('create_backup'));
  assert.deepEqual(list({ kind: 'backup' }).backups.map((b) => b.lastWayBack), [false, false]);
  gone(two);
  assert.equal(row(one.backupId).lastWayBack, true);
  // One of an older TILL is still the last way back, but not beside one this TILL takes.
  db.prepare('UPDATE backups SET schema_version = schema_version - 1 WHERE id = ?').run(one.backupId);
  assert.deepEqual([row(one.backupId).restorable, row(one.backupId).lastWayBack], [false, true]);
  const three = ok(S('create_backup'));
  assert.deepEqual([row(one.backupId).lastWayBack, row(three.backupId).lastWayBack], [false, true]);
});

test('O1: a company sees its own last way back, never through the backups of another (§H-TENANT)', () => {
  const { S, as, row } = book();
  const one = ok(S('create_backup'));
  const other = ok(S('create_workspace', { name: 'Zweite Muster AG', legalForm: 'gmbh', idempotencyKey: 'fs-ws2' })).workspaceId;
  ok(as('studio', other)('create_backup'));
  assert.equal(row(one.backupId).lastWayBack, true);
});

test('O1: a Vorschlag to delete a backup names it: kind, time, and that it is the last; nothing without the right', () => {
  const { fx, S, deps } = book();
  const b = ok(S('create_backup'));
  const ctx = makeContext(deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const asked = (over = {}, right = true) => {
    const capabilities = { ...ctx.capabilities, assert: (c) => ({ ok: right || c !== 'manage_data_export' }) };
    return withVorschlagFacts({ ...ctx, capabilities, ...over }, { ok: true, actions: [{ actionId: 'x', actionTool: 'delete_backup', status: 'pending', payload: { backupId: b.backupId } }] }).actions[0].backup;
  };
  assert.deepEqual(asked(), { kind: 'backup', createdAt: '2026-07-01T08:00:00.000Z', status: 'complete', restorable: true, lastWayBack: true });
  assert.equal(asked({}, false), undefined);
  assert.equal(asked({ workspaceId: 'ws_other' }), undefined);
});

for (const [code, reason] of [['EACCES', 'not_permitted'], ['EPERM', 'not_permitted'], ['EBUSY', 'in_use'], ['EIO', 'failed']])
  test(`O4: a removal that does not work (${code}) is refused by name, the backup stays listed, and the same try works later`, () => {
    const { S, row } = book();
    const b = ok(S('create_backup'));
    const input = { backupId: b.backupId, idempotencyKey: 'del-1', lastWayBackSeen: true };
    const refused = refusingToRemove(b.artifactRef, code, () => S('delete_backup', input));
    assert.deepEqual([refused.ok, refused.error, refused.reason, refused.backupId], [false, 'backup_file_not_removed', reason, b.backupId]);
    assert.ok(!JSON.stringify(refused).includes(b.artifactRef), 'no path in the refusal');
    assert.equal(row(b.backupId).status, 'complete');
    assert.deepEqual([ok(S('delete_backup', input)).file, existsSync(b.artifactRef), row(b.backupId)], ['removed', false, undefined]);
  });

test('O4: a file that is not found keeps its row until somebody says that only the entry goes, and nothing calls it gone', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  gone(b);
  const input = { backupId: b.backupId, idempotencyKey: 'del-2' };
  assert.deepEqual([S('delete_backup', input).reason, row(b.backupId).status], ['not_found', 'missing']);
  const first = ok(S('delete_backup', { ...input, fileStays: true }));
  assert.deepEqual([first.deleted, first.file, row(b.backupId)], [true, 'not_found', undefined]);
  assert.deepEqual(S('delete_backup', { ...input, fileStays: true }), first);
});

test('O4: a Vorschlag whose removal does not work is not carried out: it still waits, and the second approval removes the backup', () => {
  const { S, as, row } = book();
  const b = ok(S('create_backup'));
  const drafted = handleRest('delete_backup', { workspaceId: b.manifest.workspaceId, backupId: b.backupId, idempotencyKey: 'agent-del' }, { ...as.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 400));
  const approve = () => S('approve_drafted_action', { actionId: drafted.actionId, lastWayBackSeen: true });
  const first = refusingToRemove(b.artifactRef, 'EBUSY', approve);
  assert.match(JSON.stringify(first), /backup_file_not_removed/);
  assert.deepEqual([ok(S('list_drafted_actions')).actions.find((a) => a.actionId === drafted.actionId)?.status, row(b.backupId).status], ['pending', 'complete']);
  ok(approve());
  assert.deepEqual([row(b.backupId), existsSync(b.artifactRef)], [undefined, false]);
});

const draftOf = (as, b, over = {}) => {
  const drafted = handleRest('delete_backup', { workspaceId: b.manifest.workspaceId, backupId: b.backupId, idempotencyKey: `agent-${b.backupId}`, ...over }, { ...as.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 400));
  return drafted.actionId;
};

test('O1: the last way back goes only after somebody was told that it is the last; any other goes at once', () => {
  const { S, row } = book();
  const [one, two] = [ok(S('create_backup')), ok(S('create_backup'))];
  ok(S('delete_backup', { backupId: one.backupId }));
  const input = { backupId: two.backupId, idempotencyKey: 'last-1' };
  for (const over of [{}, { lastWayBackSeen: false }]) {
    const refused = S('delete_backup', { ...input, ...over });
    assert.deepEqual([refused.error, refused.backup.lastWayBack, refused.backup.createdAt], ['last_way_back', true, '2026-07-01T08:00:00.000Z']);
    assert.deepEqual([existsSync(two.artifactRef), row(two.backupId).status], [true, 'complete']);
  }
  assert.equal(ok(S('delete_backup', { ...input, lastWayBackSeen: true })).file, 'removed');
});

test('O1: approving a Vorschlag for the last way back asks the approver; what the agent wrote into it counts for nothing', () => {
  const { S, as, row } = book();
  const b = ok(S('create_backup'));
  const actionId = draftOf(as, b, { lastWayBackSeen: true });
  const refused = S('approve_drafted_action', { actionId });
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /last_way_back/);
  assert.deepEqual([existsSync(b.artifactRef), row(b.backupId).status, ok(S('list_drafted_actions')).actions.find((a) => a.actionId === actionId)?.status], [true, 'complete', 'pending']);
  ok(S('approve_drafted_action', { actionId, lastWayBackSeen: true }));
  assert.deepEqual([existsSync(b.artifactRef), row(b.backupId)], [false, undefined]);
});

test('O1: a Vorschlag for one of two asks as soon as it has become the last', () => {
  const { S, as } = book();
  const [one, two] = [ok(S('create_backup')), ok(S('create_backup'))];
  const actionId = draftOf(as, one);
  gone(two);
  assert.match(JSON.stringify(S('approve_drafted_action', { actionId })), /last_way_back/);
  assert.equal(existsSync(one.artifactRef), true);
});

test('O2: a check that could not reach the file keeps no finding: back in reach, the backup is what it was', () => {
  const { S, row, list } = book();
  const b = ok(S('create_backup'));
  ok(S('check_backup', { backupId: b.backupId }));
  const aside = `${b.artifactRef}-aside`;
  renameSync(b.artifactRef, aside);
  const seen = ok(S('check_backup', { backupId: b.backupId }));
  assert.deepEqual([seen.intact, seen.finding, seen.reason], [false, 'backup_corrupt', 'source_missing']);
  renameSync(aside, b.artifactRef);
  assert.deepEqual([row(b.backupId).lastCheck, row(b.backupId).lastWayBack, list().unsaved.since], [null, true, '2026-07-01T08:00:00.000Z']);
  // Without the right to read, the same.
  const file = join(b.artifactRef, 'data.sqlite');
  assert.equal(refusing('readFileSync', file, 'EACCES', () => ok(S('check_backup', { backupId: b.backupId }))).reason, 'file_unreadable');
  assert.deepEqual([row(b.backupId).lastCheck, row(b.backupId).lastWayBack], [null, true]);
  assert.equal(ok(S('check_backup', { backupId: b.backupId })).intact, true);
  assert.equal(row(b.backupId).lastCheck.result, 'intact');
});

test('O2: a backup whose payroll file alone is not in order stays the last way back: the books come back without it', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  const path = join(b.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.files['payroll-shadow.sqlite'] = { sha256: '0'.repeat(64), bytes: 10 };
  writeFileSync(path, JSON.stringify(manifest));
  for (const content of [null, 'x']) {
    if (content !== null) writeFileSync(join(b.artifactRef, 'payroll-shadow.sqlite'), content);
    assert.equal(ok(S('check_backup', { backupId: b.backupId })).intact, false);
    assert.deepEqual([row(b.backupId).lastCheck, row(b.backupId).lastWayBack], [null, true]);
  }
  // Both files wrong: that is a finding about the books, and it stays.
  const file = join(b.artifactRef, 'data.sqlite');
  const bytes = readFileSync(file);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(file, bytes);
  ok(S('check_backup', { backupId: b.backupId }));
  assert.deepEqual([row(b.backupId).lastCheck.result, row(b.backupId).lastWayBack], ['backup_corrupt', false]);
});

test('O2: a file nobody may read is unreadable, and trouble other than «nothing there» never says the file is gone', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  const file = join(b.artifactRef, 'data.sqlite');
  assert.equal(row(b.backupId).status, 'complete');
  assert.equal(refusing('accessSync', file, 'EACCES', () => row(b.backupId).status), 'unreadable');
  assert.equal(refusing('statSync', file, 'EACCES', () => row(b.backupId).status), 'unreadable');
  assert.equal(refusing('statSync', b.artifactRef, 'EIO', () => row(b.backupId).status), 'unreadable');
  assert.equal(row(b.backupId).status, 'complete');
});

test('O2: a backup whose manifest names no books is unreadable; a manifest that changed is read again', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  assert.equal(row(b.backupId).status, 'complete');
  const path = join(b.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const { 'data.sqlite': _books, ...others } = manifest.files;
  writeFileSync(path, JSON.stringify({ ...manifest, files: others }));
  assert.equal(row(b.backupId).status, 'unreadable');
});

test('O2: a finding that only says «another TILL» makes nothing damaged', () => {
  const { S, row, db } = book();
  const b = ok(S('create_backup'));
  const path = join(b.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, schemaVersion: manifest.schemaVersion - 1 }));
  db.prepare('UPDATE backups SET schema_version = schema_version - 1 WHERE id = ?').run(b.backupId);
  assert.equal(ok(S('check_backup', { backupId: b.backupId })).finding, 'incompatible_schema_version');
  assert.deepEqual([row(b.backupId).lastCheck.result, row(b.backupId).lastWayBack], ['incompatible_schema_version', true]);
});

// Four ways a file is not where it was, each with a book that still stands somewhere. `away` takes it there, `back` brings it back.
const OUT_OF_REACH = {
  'the folder around it was moved': (ref) => {
    const [folder, aside] = [dirname(ref), `${dirname(ref)}-aside`];
    return { away: () => renameSync(folder, aside), back: () => renameSync(aside, folder), stands: () => join(aside, basename(ref)) };
  },
  'the folder was moved and made anew': (ref) => {
    const [folder, aside] = [dirname(ref), `${dirname(ref)}-aside`];
    return { away: () => (renameSync(folder, aside), mkdirSync(folder)), back: () => (rmSync(folder, { recursive: true }), renameSync(aside, folder)), stands: () => join(aside, basename(ref)) };
  },
  'the folder is a link to a drive': (ref) => {
    const [folder, drive] = [dirname(ref), `${dirname(ref)}-drive`];
    renameSync(folder, drive);
    symlinkSync(drive, folder);
    return { away: () => renameSync(drive, `${drive}-off`), back: () => renameSync(`${drive}-off`, drive), stands: () => join(`${drive}-off`, basename(ref)) };
  },
  'the backup itself is a link to a drive': (ref) => {
    const drive = `${ref}-drive`;
    renameSync(ref, drive);
    symlinkSync(drive, ref);
    return { away: () => renameSync(drive, `${drive}-off`), back: () => renameSync(`${drive}-off`, drive), stands: () => `${drive}-off` };
  },
};
for (const [how, move] of Object.entries(OUT_OF_REACH))
  test(`O4: not found is not gone (${how}): the row stays, unless somebody says that only the entry goes`, () => {
    const { S, row } = book();
    const b = ok(S('create_backup'));
    const { away, back, stands } = move(b.artifactRef);
    away();
    assert.deepEqual([row(b.backupId).status, row(b.backupId).lastWayBack], ['missing', false]);
    const input = { backupId: b.backupId, idempotencyKey: 'away-1' };
    const refused = S('delete_backup', input);
    assert.deepEqual([refused.error, refused.reason, row(b.backupId).status], ['backup_file_not_removed', 'not_found', 'missing']);
    back();
    assert.deepEqual([row(b.backupId).status, row(b.backupId).lastWayBack], ['complete', true]);
    // Found again, the word that the file stays would leave a whole book that stands in no list.
    const within = S('delete_backup', { ...input, fileStays: true, lastWayBackSeen: true });
    assert.deepEqual([within.reason, row(b.backupId).status], ['within_reach', 'complete']);
    away();
    assert.deepEqual([ok(S('delete_backup', { ...input, fileStays: true })).file, row(b.backupId)], ['not_found', undefined]);
    assert.equal(existsSync(join(stands(), 'data.sqlite')), true);
  });

test('O1: a backup whose books changed and that nobody checked does not count as the other way back', () => {
  const { S, row } = book();
  const [a, b] = [ok(S('create_backup')), ok(S('create_backup'))];
  const file = join(b.artifactRef, 'data.sqlite');
  const bytes = readFileSync(file);
  bytes.fill(7, bytes.length - 64);
  writeFileSync(file, bytes);
  assert.equal(row(b.backupId).status, 'complete');
  const refused = S('delete_backup', { backupId: a.backupId });
  assert.deepEqual([refused.error, refused.backup.lastWayBack, existsSync(a.artifactRef)], ['last_way_back', true, true]);
  ok(S('delete_backup', { backupId: b.backupId, lastWayBackSeen: true }));
});

test('O1: an old finding that the books do not bear out does not take the question away', () => {
  const { S, db } = book();
  const b = ok(S('create_backup'));
  db.prepare("UPDATE backups SET check_result = 'backup_corrupt', checked_at = '2026-07-01T08:00:00.000Z' WHERE id = ?").run(b.backupId);
  assert.equal(S('delete_backup', { backupId: b.backupId }).error, 'last_way_back');
  writeFileSync(join(b.artifactRef, 'data.sqlite'), 'x'.repeat(b.byteSize ?? readFileSync(join(b.artifactRef, 'data.sqlite')).length));
  assert.equal(ok(S('delete_backup', { backupId: b.backupId })).file, 'removed');
});

test('O1: the yes counts from a seat; one that a rule, a plan or a plugin carries does not', () => {
  assert.equal(lastWayBackSaid(seatOrigin('studio', 'rest'), true), true);
  assert.equal(lastWayBackSaid(seatOrigin('studio', 'rest'), 'yes'), false);
  assert.equal(lastWayBackSaid(ruleOrigin('rule_1', 'event'), true), false);
  assert.equal(lastWayBackSaid(scheduledOrigin('timed_rules'), true), false);
});

test('O4: a backup that is a link is refused, and nothing is taken away where it leads', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  const elsewhere = `${dirname(b.artifactRef)}-elsewhere`;
  mkdirSync(elsewhere);
  renameSync(b.artifactRef, join(elsewhere, 'books'));
  symlinkSync(join(elsewhere, 'books'), b.artifactRef);
  assert.equal(row(b.backupId).status, 'complete');
  assert.equal(S('delete_backup', { backupId: b.backupId, lastWayBackSeen: true }).reason, 'linked');
  assert.deepEqual([existsSync(join(elsewhere, 'books', 'data.sqlite')), row(b.backupId).status], [true, 'complete']);
});

test('O4: a removal that says it worked and left the folder is none', () => {
  const { S, row } = book();
  const b = ok(S('create_backup'));
  const real = fs.rmSync;
  fs.rmSync = () => undefined;
  syncBuiltinESMExports();
  try {
    assert.equal(S('delete_backup', { backupId: b.backupId, lastWayBackSeen: true }).reason, 'failed');
  } finally {
    fs.rmSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(row(b.backupId).status, 'complete');
});

test('O2: another backup whose manifest names no checksum stops nothing, and is no way back', () => {
  const { S } = book();
  const [one, two] = [ok(S('create_backup')), ok(S('create_backup'))];
  const path = join(two.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.files['data.sqlite'] = null;
  writeFileSync(path, JSON.stringify(manifest));
  assert.equal(S('delete_backup', { backupId: one.backupId }).error, 'last_way_back');
});

test('every deletion of a backup stands in the audit, the last one and a file left behind by name; a refusal leaves nothing', () => {
  const { S, db } = book();
  const said = () => db.prepare("SELECT entity_id, action, actor FROM audit_log WHERE entity_kind = 'backup' ORDER BY rowid").all().map((r) => [r.entity_id, r.action, r.actor]);
  const [one, two, three] = [ok(S('create_backup')), ok(S('create_backup')), ok(S('create_backup'))];
  ok(S('delete_backup', { backupId: one.backupId }));
  ok(S('delete_backup', { backupId: two.backupId }));
  assert.equal(S('delete_backup', { backupId: three.backupId }).error, 'last_way_back');
  ok(S('delete_backup', { backupId: three.backupId, lastWayBackSeen: true }));
  const four = ok(S('create_backup'));
  renameSync(dirname(four.artifactRef), `${dirname(four.artifactRef)}-aside`);
  assert.equal(S('delete_backup', { backupId: four.backupId }).reason, 'not_found');
  ok(S('delete_backup', { backupId: four.backupId, fileStays: true, idempotencyKey: 'left' }));
  ok(S('delete_backup', { backupId: four.backupId, fileStays: true, idempotencyKey: 'left' }));
  assert.deepEqual(said(), [[one.backupId, 'delete', 'studio'], [two.backupId, 'delete', 'studio'], [three.backupId, 'delete_last', 'studio'], [four.backupId, 'delete_entry_only', 'studio']]);
});
