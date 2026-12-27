// @ts-nocheck
// Non-author code critic of payroll slice L2, third batch of probes (tenancy of a bundle, replay, real processes).
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf, verifyShadowAudit, SHADOW_BUNDLE_NAME } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { buildHandoffFixture, rest, CANARY } from './guard-support.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = (p) => `critc-${p}-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-critc-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  const as = (ws) => (verb, input) => getAction(verb).run(deps, { workspaceId: ws, ...input });
  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, bookPath, store, deps, wa, as };
}

test('critic 16: a replay of payroll_statutory_set answers the first answer after its file was deleted from the book', (t) => {
  const { fx } = buildHandoffFixture({});
  const input = { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Merkblatt 2.01', fileId: fx.refs.fileId, idempotencyKey: 'critc-file' };
  const first = rest(fx, 'payroll_statutory_set', input).body;
  assert.equal(first.ok, true, JSON.stringify(first));
  const del = rest(fx, 'files_delete', { fileId: fx.refs.fileId, confirm: true, confirmed: true, reason: 'Probe', idempotencyKey: 'critc-del' }).body;
  t.diagnostic(JSON.stringify(del).slice(0, 300));
  if (del.ok !== true) fx.db.prepare('PRAGMA foreign_keys = OFF').run(), fx.db.prepare('DELETE FROM stored_file WHERE id = ?').run(fx.refs.fileId);
  assert.deepEqual(rest(fx, 'payroll_statutory_set', input).body, first);
});

test('critic 17: a bundle of W-A that carries the payroll file of W-B is refused (§H-TENANT)', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b').workspaceId;
  must(w.as(w.wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A', idempotencyKey: key('a') }), 'A');
  must(w.as(wb)('payroll_wagetype_set', { number: '1000', name: 'Lohn B', idempotencyKey: key('b') }), 'B');
  const a = must(w.as(w.wa)('create_backup', { idempotencyKey: key('ba') }), 'backup A').artifactRef;
  const b = must(w.as(wb)('create_backup', { idempotencyKey: key('bb') }), 'backup B').artifactRef;
  const bytes = readFileSync(join(b, SHADOW_BUNDLE_NAME));
  writeFileSync(join(a, SHADOW_BUNDLE_NAME), bytes);
  const m = JSON.parse(readFileSync(join(a, 'manifest.json'), 'utf8'));
  m.files[SHADOW_BUNDLE_NAME] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(join(a, 'manifest.json'), JSON.stringify(m));
  const res = w.as(w.wa)('restore_backup', { source: a, newWorkspaceName: 'Gemischt', confirmed: true, idempotencyKey: key('r') });
  const name = res.ok ? w.as(res.workspaceId)('list_payroll_wagetypes', { number: '1000' }).wagetypes[0].name : null;
  t.diagnostic(JSON.stringify({ ok: res.ok, error: res.error, name }));
  assert.equal(res.ok, false, `W-A's copy now holds ${name}`);
});

test('critic 18: a restore follows a re-minted cost centre in the rows and in the stored replay answers', (t) => {
  const w = world(t);
  const cc = must(w.as(w.wa)('create_cost_center', { code: 'KST-1', name: 'Lager', idempotencyKey: key('cc') }), 'cc').costCenterId;
  const input = { number: '1000', name: CANARY.name, costCenterId: cc, idempotencyKey: 'critc-cc' };
  must(w.as(w.wa)('payroll_wagetype_set', input), 'A');
  const ref = must(w.as(w.wa)('create_backup', { idempotencyKey: key('b') }), 'backup').artifactRef;
  const wa2 = must(w.as(w.wa)('restore_backup', { source: ref, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: key('r') }), 'restore').workspaceId;
  const cc2 = w.store.db.prepare("SELECT id FROM cost_center WHERE workspace_id = ? AND code = 'KST-1'").get(wa2).id;
  assert.notEqual(cc2, cc);
  const listed = must(w.as(wa2)('list_payroll_wagetypes', { number: '1000' }), 'list');
  assert.equal(listed.wagetypes[0].costCenterId, cc2);
  assert.equal(listed.warnings, undefined);
  assert.equal(must(w.as(wa2)('payroll_wagetype_set', input), 'replay').wagetype.costCenterId, cc2);
});

test('critic 19: six real processes write a first row each at once; no row is lost, one seed, one chain, no leftover', async (t) => {
  const w = world(t);
  const child = `
    const [,, book, ws, n] = process.argv;
    const { getAction } = await import(${JSON.stringify(new URL('../../dist/api/registry.js', import.meta.url).href)});
    const { SqliteStore } = await import(${JSON.stringify(new URL('../../dist/core/store/sqlite-store.js', import.meta.url).href)});
    const { fixedClock } = await import(${JSON.stringify(new URL('../../dist/core/clock.js', import.meta.url).href)});
    const { randomUUID } = await import('node:crypto');
    const store = new SqliteStore({ location: book, clock: fixedClock(${JSON.stringify(AT)}) });
    const ids = { next: (p) => p + '_' + randomUUID() };
    const at = Number(process.env.GO_AT); while (Date.now() < at) {}
    const r = getAction('payroll_wagetype_set').run({ store, clock: fixedClock(${JSON.stringify(AT)}), ids, actor: 'studio', identitySource: 'local_client' }, { workspaceId: ws, number: '1000', name: 'Prozess ' + n, idempotencyKey: 'p-' + n });
    process.stdout.write(JSON.stringify({ ok: r.ok, error: r.error }));
    store.close();`;
  const script = join(w.dir, 'child.mjs');
  writeFileSync(script, child.replace("const [,, book", 'const [,, book'));
  const go = Date.now() + 9000;
  const outs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => new Promise((done) => {
    const p = spawn(process.execPath, [script, w.bookPath, w.wa, String(n)], { env: { ...process.env, GO_AT: String(go) } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => done(out));
  })));
  t.diagnostic(outs.join(' ').slice(0, 600));
  assert.ok(outs.every((o) => o === '{"ok":true}'), outs.join(' ').slice(0, 600));
  const db = new Database(shadowPathOf(w.bookPath, w.wa), { readonly: true });
  try {
    const names = db.prepare("SELECT name FROM payroll_shadow_wagetypes WHERE number = '1000' AND seeded = 0 ORDER BY version").all().map((r) => r.name).sort();
    assert.deepEqual(names, [1, 2, 3, 4, 5, 6].map((n) => `Prozess ${n}`));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_shadow_wagetypes WHERE seeded = 1').get().n, 16);
    assert.equal(verifyShadowAudit(db, w.wa).ok, true);
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(join(w.dir, 'main')).filter((f) => f.endsWith('.tmp') || f.endsWith('.staging')), []);
});

test('critic 20: in the live realm two workspaces share one table and never read or version each other (§H-TENANT)', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b').workspaceId;
  for (const ws of [w.wa, wb]) {
    w.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(ws);
    recordPromotion(w.store.db, ws);
  }
  assert.equal(must(w.as(w.wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A', idempotencyKey: key('a') }), 'A').realm, 'live');
  must(w.as(w.wa)('payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '9.9', note: 'Probe', idempotencyKey: key('sa') }), 'stat A');
  must(w.as(wb)('payroll_wagetype_set', { number: '1100', name: 'Lohn B', idempotencyKey: key('b') }), 'B');
  const listB = must(w.as(wb)('list_payroll_wagetypes', {}), 'list B').wagetypes;
  assert.equal(listB.length, 15, 'the seed of W-B, once (the flat allowance is hidden by its setting)');
  assert.ok(listB.every((x) => x.name !== 'Lohn A'));
  assert.equal(must(w.as(wb)('list_payroll_statutory', { key: 'ahv.rate_total_pct', year: 2026 }), 'stat B').values[0].value, '8.7');
  assert.equal(listB.find((x) => x.number === '1000').version, 1, 'W-A never versions W-B');
});

test('critic 21: a replay of payroll_wagetype_set answers the first answer after its cost centre was deleted from the book', (t) => {
  const w = world(t);
  const cc = must(w.as(w.wa)('create_cost_center', { code: 'KST-1', name: 'Lager', idempotencyKey: key('cc') }), 'cc').costCenterId;
  const input = { number: '1000', name: 'Lohn', costCenterId: cc, idempotencyKey: 'critc-wt-cc' };
  const first = must(w.as(w.wa)('payroll_wagetype_set', input), 'first');
  must(w.as(w.wa)('delete_cost_center', { costCenterId: cc, confirmed: true, idempotencyKey: key('del') }), 'delete');
  assert.deepEqual(w.as(w.wa)('payroll_wagetype_set', input), first);
});

test('critic 22: payroll.shadow_in_backup is not widened by config_apply or config_revert by a seat without hr.sensitive', (t) => {
  const { fx } = buildHandoffFixture({});
  const good = (r, what) => must(r.body, what);
  const pkg = good(rest(fx, 'config_export', {}), 'export').package;
  good(rest(fx, 'settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: 'c22-never' }), 'never');
  const sets = good(rest(fx, 'config_history', { limit: 5 }), 'history');
  t.diagnostic(JSON.stringify(sets).slice(0, 600));
  const changeSet = JSON.stringify(sets).match(/"changeSet":"([^"]+)"/)?.[1];
  assert.ok(changeSet);
  good(rest(fx, 'invite_member', { email: 'k.b@muster.example', role: 'viewer', idempotencyKey: 'c22-inv' }), 'invite');
  const ownerRole = fx.db.prepare("SELECT m.role FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE u.actor_id = 'studio' AND m.workspace_id = ?").get(fx.workspaceId).role;
  t.diagnostic(`role before: ${ownerRole}`);
  const roleId = good(rest(fx, 'define_role', { name: 'OhneSensibel', capabilities: ['manage_settings', 'read_members', 'read_master_data', 'post', 'hr.payroll'], idempotencyKey: 'c22-role' }), 'role').roleId;
  fixtureDb(fx.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, fx.workspaceId);
  const stored = () => fx.db.prepare("SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.shadow_in_backup'").get(fx.workspaceId)?.v;
  const revert = rest(fx, 'config_revert', { changeSet, idempotencyKey: 'c22-rev' }).body;
  t.diagnostic(`revert ${JSON.stringify(revert).slice(0, 400)}`);
  assert.equal(stored(), '"never"', 'config_revert');
  const wide = structuredClone(pkg);
  wide.layers.settings['payroll.shadow_in_backup'] = 'with_payroll_right';
  const preview = rest(fx, 'config_diff', { package: wide }).body;
  t.diagnostic(`diff ${JSON.stringify(preview).slice(0, 700)}`);
  assert.match(JSON.stringify(preview), /payroll\.shadow_in_backup/);
  const applied = rest(fx, 'config_apply', { package: wide, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'c22-apply' }).body;
  t.diagnostic(`apply ${JSON.stringify(applied).slice(0, 500)}`);
  assert.equal(stored(), '"never"', 'config_apply');
});

test('critic 23: under payroll.mode = off every shadow write answers payroll_mode_off, whatever its references name', () => {
  const { fx } = buildHandoffFixture({ mode: 'off' });
  const res = rest(fx, 'payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Probe', fileId: 'file_none', idempotencyKey: 'c23' }).body;
  assert.equal(res.error, 'payroll_mode_off');
});
