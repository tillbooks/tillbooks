/**
 * Non-author critic probes, round 3, for the small settings re-cut c (D291 / D304, rulings S6, S14 to S19), 22.12.2026.
 * Each probe asserts the CORRECT behaviour, so a red probe is a finding (`docs/planning/critics/small-settings-c-code-critic-3.md`).
 *
 *  E-1   The history rows an agent restore writes name rows of the copy (red: O1).
 *  E-1b  Those history rows do not bar a restore of the copy's own backup (red: O1).
 *  E-2   The one owner seated, over every state an owner can be in; the prediction names the same one.
 *  E-3   A switch in any unreadable shape: off in the copy, off in the tick, and the owner can set it on.
 *  E-4   The answer names what the source replaced in a settings table of its own (red: O2).
 *  E-5   Belegnummern after the settings moved: none twice, none missing.
 *  E-6   A valuation method switched off since: the older books still value and post.
 *  E-7   The refusal names the setting that holds the row, not one with a longer id or in another book.
 *  E-8   A replay answers the same restore; a refusal leaves no row; a withdrawn grant wins over the stored answer.
 *  E-9   A bundle of a book in a copy environment: a setting that names a row names one of the copy (red: O3).
 *  E-10  The form layout follows the source or is named with a reason (red: O4).
 *  E-11  The backup of a restored copy can be restored again (red: X1, older than this unit, the same on develop).
 *
 * After the PASS (57fe465b6: O1, O2, O4 and X1 fixed, their probes above are green; O3 stays open as `todo`):
 *  F-1   A planted trail row naming another company's member, token or backup is a bare id that no reader follows.
 *  F-2   The same into a carried table, or into any other table than the trail, is refused as before.
 *  F-3   A bundle WITHOUT a carried table gets no pass for a planted trail id into it (red: P1).
 *  F-4   The trail itself is carried: a planted id of another company's trail row is refused (red: P1).
 *  F-5   A setting naming a row that is gone does not stop an honest agent restore, nor one of the copy.
 *  F-6   The tables named for an older bundle: a missing column or table, a rule set again to the same value.
 *  F-7   The local model follows the source as it stands.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { getSetting } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { createItem } from '../../dist/core/sales/index.js';
import {
  inventoryEnsureDefaultLocation,
  inventoryMove,
  inventoryValuationCreate,
  inventoryValuationSetDefault,
  inventoryValuationMethodSetEnabled,
  inventoryValuationPost,
} from '../../dist/core/inventory/index.js';
import { formDef } from '../../dist/core/customization/forms/defs.js';
import { STAYS_THE_BUNDLES } from '../../dist/core/access/accessState.js';
import { appendAuditLog } from '../../dist/core/ledger/auditLog.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { backfillOwnerBounds } from '../../dist/core/access/ownerBoundBackfill.js';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `c3-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world(ids) {
  const dir = mkdtempSync(join(tmpdir(), 'till-c3-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: ids ?? sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, b, backup: '' };
  w.call = (actor, verb, input, ws = b) => run(deps, actor, verb, { workspaceId: ws, ...input });
  w.takeBackup = (ws = b) => (w.backup = must(w.call('studio', 'create_backup', { idempotencyKey: key('bk') }, ws), 'backup').artifactRef);
  w.set = (k, value, ws = b) => must(w.call('studio', 'settings_set', { key: k, value, idempotencyKey: key('set') }, ws), `${k} = ${value}`);
  w.reset = (k) => must(w.call('studio', 'settings_reset', { key: k, idempotencyKey: key('rs') }), `${k} reset`);
  w.agentRestore = (more = {}) => run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', ...more });
  w.personRestore = (more = {}) =>
    run({ ...deps, identitySource: 'local_client', localFiles: { home: dir } }, 'studio', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, ...more });
  w.get = (ws, k) => getSetting(makeContext(store, { workspaceId: ws, actor: 'studio', clock: deps.clock, ids: deps.ids }), k);
  w.one = (sql, ...params) => store.db.prepare(sql).get(...params);
  w.all = (sql, ...params) => store.db.prepare(sql).all(...params);
  w.memberOf = (ws, actor) => w.one('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', ws, actor)?.id;
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return w;
}
const within = (fn) => () => {
  const w = world();
  try {
    fn(w);
  } finally {
    w.done();
  }
};
function priceList(w, name) {
  must(w.call('studio', 'price_lists_upsert', { name, segment: name.toLowerCase(), idempotencyKey: key('pl') }), 'price list');
  return w.one('SELECT id FROM price_list WHERE workspace_id = ? ORDER BY rowid DESC', w.b).id;
}

test('E-1: a history row of the copy names rows of the copy, never of the source book', within((w) => {
  w.set(KEY, 'on');
  const [a, b] = [priceList(w, 'Alt'), priceList(w, 'Neu')];
  w.set('shop.price.source', `price_list:${a}`);
  w.takeBackup();
  w.set('shop.price.source', `price_list:${b}`);
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const inForce = w.get(ws, 'shop.price.source');
  assert.ok(w.one('SELECT 1 AS x FROM price_list WHERE workspace_id = ? AND ? = \'price_list:\' || id', ws, inForce), `control: ${inForce}`);
  const rows = must(w.call('studio', 'settings_history', { key: 'shop.price.source' }, ws), 'history').changes;
  const last = rows.find((r) => /^agent_restore/.test(r.reason ?? ''));
  assert.deepEqual([last.newValue], [inForce], JSON.stringify(rows.map((r) => [r.oldValue, r.newValue, r.reason])));
}));

test('E-1b: the history rows of the agent restore do not bar a restore of the copy\'s own backup', within((w) => {
  w.deps.ids = realIds(); // the shape of the ids in a real book
  w.set(KEY, 'on');
  const a = priceList(w, 'Alt');
  w.set('shop.price.source', `price_list:${a}`);
  w.takeBackup();
  w.reset('shop.price.source');
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  must(w.personRestore(), 'control: the first bundle by a person');
  w.takeBackup(ws);
  // E-11 is the older bar on any such backup (`audit_log`); this one is about the history rows alone.
  assert.notEqual(w.personRestore().table, 'workspace_setting_change');
}));

const seats = (w, ws) => Object.fromEntries(w.all('SELECT u.actor_id AS a, m.role, m.expires_on AS e FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY 1', ws).map((r) => [r.a, `${r.role} ${r.e ?? 'stays'}`]));
function seatOwner(w, who) {
  const inv = must(w.call('studio', 'invite_member', { email: `${who}@muster.example`, role: 'owner', idempotencyKey: key('i') }), 'invite');
  must(run(w.deps, who, 'accept_invite', { token: inv.token, idempotencyKey: key('a') }), `${who} accepts`);
}
const explain = (w) => w.call('agent', 'explain_permission', { verb: 'restore_backup', input: { source: w.backup, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('ex') } });

test('E-2: the one owner seated, over every state an owner can be in; the prediction names the same one', within((w) => {
  const db = fixtureDb(w.store);
  for (const who of ['eva', 'ida', 'rolf']) seatOwner(w, who);
  must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'offen@muster.example', role: 'owner', idempotencyKey: key('i') }), 'an owner who never accepted');
  w.set(KEY, 'on');
  w.takeBackup();
  const order = ['studio', 'eva', 'ida', 'rolf'];
  const put = (who, state) =>
    db.prepare('UPDATE workspace_member SET expires_on = ?, suspended_at = ?, accepted_at = ? WHERE workspace_id = ? AND id = ?').run(
      state === 'dated' ? '2099-12-31' : state === 'lapsed' ? '2020-01-01' : null,
      state === 'paused' ? AT : null,
      state === 'open' ? null : `2026-01-0${order.indexOf(who) + 1}T00:00:00.000Z`,
      w.b,
      w.memberOf(w.b, who),
    );
  const cases = [
    [['stays', 'stays', 'stays', 'stays'], 'studio'],
    [['dated', 'dated', 'stays', 'stays'], 'ida'],
    [['stays', 'paused', 'lapsed', 'dated'], 'studio'],
    [['dated', 'paused', 'lapsed', 'stays'], 'rolf'],
    [['dated', 'open', 'paused', 'stays'], 'rolf'],
    [['dated', 'dated', 'paused', 'lapsed'], 'studio'],
  ];
  for (const [states, wanted] of cases) {
    order.forEach((who, i) => put(who, states[i]));
    const said = explain(w);
    assert.equal(said.verdict, 'execute', JSON.stringify(said).slice(0, 400));
    const ws = must(w.agentRestore(), states.join()).workspaceId;
    const dated = states[order.indexOf(wanted)] === 'dated';
    const got = seats(w, ws);
    assert.deepEqual(got, { agent: got.agent, [wanted]: `owner ${dated ? '2099-12-31' : 'stays'}` }, states.join());
    assert.equal(JSON.stringify(said).includes(`"actsFor":"${wanted}"`), true, `the prediction: ${JSON.stringify(said).slice(0, 400)}`);
    const chain = w.all("SELECT entity_id AS v FROM audit_log WHERE workspace_id = ? AND action = 'import' ORDER BY rowid DESC", ws)[0].v;
    assert.equal(JSON.parse(chain).agentRestore.actsFor, wanted);
  }
  // The giver of the grant has a seat but loses it: no owner is asked, the grant is off.
  order.forEach((who) => put(who, 'lapsed'));
  assert.equal(w.agentRestore().ok, false);
}));

test('E-3: a switch the source holds in any other shape: off in the copy, off in the tick, and the owner can set it on', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const db = fixtureDb(w.store);
  for (const raw of ['{', '', 'null', 'true', '"ON"', '"weekdays"', '["on"]', '"on "', '1']) {
    db.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json').run(w.b, 'automation.scheduler', raw, AT, 'studio');
    const driven = [];
    const seen = [];
    createScheduler({ ...w.deps, diagnostics: { record: (d) => seen.push(d.code) } }, { runDue: (ws) => driven.push(ws), bankAutoSync: false }).tickOnce();
    assert.equal(driven.includes(w.b), false, `${raw}: rests`);
    assert.ok(seen.includes('scheduler_switch_unreadable'), raw);
    const r = must(w.agentRestore(), raw);
    assert.equal(w.get(r.workspaceId, 'automation.scheduler'), 'off', raw);
    must(w.call('studio', 'settings_history', { key: 'automation.scheduler' }, r.workspaceId), 'history');
    assert.equal(must(w.call('studio', 'get_audit_log', {}, r.workspaceId), 'log').chainVerified, true, 'the chain');
  }
  w.set('automation.scheduler', 'on');
  assert.equal(w.get(w.b, 'automation.scheduler'), 'on');
  const driven = [];
  createScheduler(w.deps, { runDue: (ws) => driven.push(ws), bankAutoSync: false }).tickOnce();
  assert.ok(driven.includes(w.b), 'on again');
}));

test('E-4: the answer says which settings held in a table of their own the source replaced', within((w) => {
  w.set(KEY, 'on');
  const say = (v) => {
    must(w.call('studio', 'set_write_off_threshold', { thresholdMinor: v, idempotencyKey: key('w') }), 'ceiling');
    must(w.call('studio', 'set_aging_bucket_config', { boundariesDays: [v, v + 1, v + 2], idempotencyKey: key('ab') }), 'buckets');
  };
  say(50);
  w.takeBackup();
  say(10);
  const r = must(w.agentRestore(), 'agent restore');
  const history = w.all('SELECT key FROM workspace_setting_change WHERE workspace_id = ?', r.workspaceId).map((x) => x.key);
  assert.ok(JSON.stringify(r).includes('payment_config') || history.some((k) => /write_off|payment_config/.test(k)), `${JSON.stringify(r)}`);
}));

test('E-5: Belegnummern in the copy: numbering switched on or moved since the backup, no number twice, none missing after the next booking', within((w) => {
  w.set(KEY, 'on');
  const post = (ws, date = '2026-06-01') => {
    const id = (n) => w.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', ws, n).id;
    return must(w.call('studio', 'post_entry', { date, description: 'Muster', source: 'manual', idempotencyKey: key('pe'), lines: [{ account: id('1020'), debit: 1000 }, { account: id('2800'), credit: 1000 }] }, ws), 'entry');
  };
  const numbers = (ws) => w.all('SELECT display FROM journal_entry_number WHERE workspace_id = ? ORDER BY rowid', ws).map((r) => r.display);
  const posted = (ws) => w.one("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'", ws).n;
  const moves = [
    [() => w.set('ledger.belegnummer_mode', 'off'), () => w.set('ledger.belegnummer_mode', 'from_start')],
    [() => w.set('ledger.belegnummer_mode', 'per_fiscal_year'), () => w.set('ledger.belegnummer_mode', 'continue_migrated')],
    [() => w.set('ledger.belegnummer_prefix', 'B'), () => w.reset('ledger.belegnummer_prefix')],
    [() => w.set('ledger.belegnummer_start', 7), () => w.set('ledger.belegnummer_mode', 'per_fiscal_year')],
  ];
  for (const [before, since] of moves) {
    before();
    post(w.b);
    post(w.b);
    w.takeBackup();
    since();
    post(w.b);
    const ws = must(w.agentRestore(), 'agent restore').workspaceId;
    post(ws);
    post(ws, '2027-02-01');
    const got = numbers(ws);
    assert.equal(new Set(got).size, got.length, got.join());
    assert.equal(got.length, posted(ws), got.join());
  }
}));

test('E-6: a valuation method switched off since: the older books still value and post with the method they hold', within((w) => {
  w.set(KEY, 'on');
  const ctxOf = (ws) => makeContext(w.store, { workspaceId: ws, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  const itemId = must(createItem(ctxOf(w.b), { name: 'Ware', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: key('it') }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctxOf(w.b)), 'location').location.id;
  must(inventoryMove(ctxOf(w.b), { itemId, locationId, qty: 10, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: '2026-06-01', idempotencyKey: key('mv') }), 'stock');
  w.takeBackup();
  must(inventoryValuationSetDefault(ctxOf(w.b), { method: 'fifo', effectiveFrom: '2026-01-01', reason: 'Wechsel', forceRevaluation: true, idempotencyKey: key('vm') }), 'fifo');
  must(inventoryValuationMethodSetEnabled(ctxOf(w.b), { method: 'weighted_average', enabled: false, idempotencyKey: key('ve') }), 'average off');
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  assert.deepEqual(w.one('SELECT enabled_methods AS v FROM inventory_valuation_config WHERE workspace_id = ?', ws), w.one('SELECT enabled_methods AS v FROM inventory_valuation_config WHERE workspace_id = ?', w.b));
  const draft = must(inventoryValuationCreate(ctxOf(ws), { asOf: '2026-06-30', idempotencyKey: key('vc') }), 'valuation');
  must(inventoryValuationPost(ctxOf(ws), { runId: draft.run.id, idempotencyKey: key('vp') }), 'posted');
  must(inventoryValuationMethodSetEnabled(ctxOf(ws), { method: 'weighted_average', enabled: true, idempotencyKey: key('vr') }), 'a person repairs it');
}));

test('E-7: the refusal names the setting that holds the row, not one that holds a longer id or stands in another book', within((w) => {
  w.set(KEY, 'on');
  const other = mintWorkspace(w.deps, 'Fremd GmbH', 'ws-fremd').workspaceId;
  w.takeBackup();
  for (let i = 0; i < 12; i += 1) priceList(w, `L${i}`);
  const [, , ten] = w.all("SELECT id FROM price_list WHERE workspace_id = ? AND id LIKE '%\\_1_' ESCAPE '\\'", w.b).map((r) => r.id);
  const one = w.one("SELECT id FROM price_list WHERE workspace_id = ? AND id LIKE '%\\_1' ESCAPE '\\'", w.b).id;
  assert.ok(ten.startsWith(one), `${one} ${ten}`);
  // Another book holds the same text under a key that sorts first.
  const raw = fixtureDb(w.store).prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'studio')");
  raw.run(other, 'aaa.fremd', JSON.stringify(`price_list:${one}`), AT);
  w.set('shop.price.source', `price_list:${one}`);
  const r = w.agentRestore();
  assert.deepEqual([r.error, r.setting], ['restore_invariant_failed', 'shop.price.source']);
}));

test('E-8: replay, rollback and the names: one key answers the same restore, and a refusal leaves no row anywhere', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  w.set('time.four_eyes', 'on');
  const k = key('once');
  const first = must(w.agentRestore({ idempotencyKey: k, newWorkspaceName: 'Einmal' }), 'first');
  assert.ok(first.settingsFromSource.includes('time.four_eyes'));
  const again = must(w.agentRestore({ idempotencyKey: k, newWorkspaceName: 'Einmal' }), 'again');
  assert.deepEqual([again.workspaceId, again.settingsFromSource], [first.workspaceId, first.settingsFromSource]);
  const tables = w.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  const counts = () => Object.fromEntries(tables.map((t) => [t, w.one(`SELECT COUNT(*) AS n FROM "${t}"`).n]));
  const before = counts();
  const list = priceList(w, 'Später');
  w.set('shop.price.source', `price_list:${list}`);
  const with2 = counts();
  assert.notDeepEqual(with2, before);
  assert.equal(w.agentRestore({ idempotencyKey: key('n') }).error, 'restore_invariant_failed');
  assert.deepEqual(counts(), with2, 'nothing minted, no key spent');
  w.reset(KEY);
  assert.equal(w.agentRestore({ idempotencyKey: k, newWorkspaceName: 'Einmal' }).error, 'person_only', 'the withdrawn grant wins over the stored answer');
}));

/** Ids no two ledgers share, as the real generator gives them. */
const realIds = () => ({ next: (prefix) => `${prefix}_${randomUUID()}` });

test('E-9: a bundle of a book in a copy environment: a setting that names a row names the copy\'s own row, or the restore refuses', { todo: 'O3, LOW, left open by name: a refusal would bar every such restore, and the default would push other prices; as it is the shop pushes none (price_list_missing)' }, () => {
  const w = world(realIds());
  let env;
  try {
    w.set(KEY, 'on');
    const list = priceList(w, 'Shop');
    w.set('shop.price.source', `price_list:${list}`);
    must(w.call('studio', 'env_create', { name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'env');
    const path = join(w.deps.supportDir, 'environments', 'cp', 'till.db');
    env = new SqliteStore({ location: path, clock: fixedClock(AT) });
    process.env.TILL_DB_PATH = path;
    const deps = { ...w.deps, store: env };
    const book = env.db.prepare('SELECT id FROM workspace').get().id;
    const source = must(run(deps, 'studio', 'create_backup', { workspaceId: book, idempotencyKey: key('bk') }), 'backup in the environment').artifactRef;
    const r = run(deps, 'agent', 'restore_backup', { source, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Stand prüfen' });
    if (r.ok) {
      const value = env.db.prepare("SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = 'shop.price.source'").get(r.workspaceId)?.v;
      const lists = env.db.prepare('SELECT id FROM price_list WHERE workspace_id = ?').all(r.workspaceId).map((x) => JSON.stringify(`price_list:${x.id}`));
      assert.ok(lists.includes(value), `${value} is none of ${lists.join()}; the answer: ${JSON.stringify(r)}`);
    } else assert.equal(r.error, 'restore_invariant_failed', JSON.stringify(r));
  } finally {
    env?.close();
    w.done();
  }
});

test('E-10: the form layout, one row of rules per record kind (which fields a form requires), follows the source or is named', within((w) => {
  w.set(KEY, 'on');
  const layout = (required) => must(w.call('studio', 'forms_set', { entityKind: 'item', layout: { required }, idempotencyKey: key('f') }), 'layout');
  const field = formDef('item').groups.flatMap((g) => g.fields).find((f) => f.requirable && !f.alwaysRequired).key;
  w.takeBackup();
  layout([field]);
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const of = (id) => w.one("SELECT layout_json AS v FROM form_layout WHERE workspace_id = ? AND entity_kind = 'item'", id)?.v;
  assert.ok(of(w.b), 'control');
  assert.ok(of(ws) === of(w.b) || 'form_layout' in STAYS_THE_BUNDLES, `source ${of(w.b)}, copy ${of(ws)}`);
}));

test('E-11 (on develop too, not this unit): the backup of a copy a person restored can be restored again on the same install', within((w) => {
  w.deps.ids = realIds();
  w.takeBackup();
  const ws = must(w.personRestore(), 'a person restores').workspaceId;
  w.takeBackup(ws);
  must(w.personRestore(), 'the backup of the copy');
}));

// --- After the PASS: the change of 57fe465b6 (X1, O1, O2, O4) ----------------------------------------------------------

/** Edit the backup as anyone holding the file can, and make its manifest agree. */
function tamper(w, edit) {
  const file = join(w.backup, 'data.sqlite');
  const snap = new Database(file);
  for (const t of snap.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) snap.exec(`DROP TRIGGER "${t.name}"`);
  snap.pragma('foreign_keys = OFF');
  edit(snap);
  snap.close();
  const at = join(w.backup, 'manifest.json');
  const manifest = JSON.parse(readFileSync(at, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint; // an older bundle has none
  writeFileSync(at, JSON.stringify(manifest, null, 2));
}
/** An older bundle as this book recorded it: the agent restores only a recorded one (D258), so an edited one is a person's alone. */
function older(w, sql) {
  tamper(w, (snap) => snap.exec(sql));
  const { sha256 } = JSON.parse(readFileSync(join(w.backup, 'manifest.json'), 'utf8')).files['data.sqlite'];
  assert.equal(fixtureDb(w.store).prepare('UPDATE backups SET sha256 = ? WHERE storage_ref = ?').run(sha256, w.backup).changes, 1);
}
/** A trail row put into the backup by hand, sealed so that its chain verifies. */
const trail = (w, more) => (snap) => {
  const workspaceId = snap.prepare('SELECT id FROM workspace').get().id;
  appendAuditLog({ store: { db: snap, tx: (f) => f() }, workspaceId, ids: realIds() }, { entityKind: 'workspace_member', entityId: 'x', action: 'set_role', actor: 'studio', at: AT, ...more });
};
/** Another company on the install, with a member, an open invite, a token, a backup and a price list. */
function company(w) {
  w.deps.ids = realIds();
  const ws = mintWorkspace(w.deps, 'Fremd GmbH', 'ws-fremd').workspaceId;
  must(w.call('studio', 'invite_member', { email: 'geheim@muster.example', role: 'viewer', idempotencyKey: key('i') }, ws), 'invite');
  must(w.call('studio', 'create_backup', { idempotencyKey: key('b') }, ws), 'backup');
  must(w.call('studio', 'price_lists_upsert', { name: 'Fremd', segment: 'f', idempotencyKey: key('pl') }, ws), 'list');
  const db = fixtureDb(w.store);
  const user = w.one('SELECT user_id AS v FROM workspace_member WHERE workspace_id = ?', ws).v;
  db.prepare("INSERT INTO api_token (id, workspace_id, user_id, label, secret_hash, created_at, expires_at) VALUES (?, ?, ?, 'x', ?, ?, '2099-01-01')").run(`apitok_${randomUUID()}`, ws, user, randomUUID(), AT);
  const id = (table) => w.one(`SELECT id FROM "${table}" WHERE workspace_id = ? ORDER BY rowid DESC`, ws).id;
  return { ws, id };
}

test('F-1 (X1): a planted trail row that names another company\'s member, token or backup is a bare id: no reader follows it, no answer tells whether it exists', within((w) => {
  const other = company(w);
  const planted = [
    ['workspace_member', 'set_role', other.id('workspace_member')],
    ['workspace_member', 'suspend', other.id('workspace_member')],
    ['workspace_member', 'revoke', other.id('workspace_member')],
    ['api_token', 'revoke', other.id('api_token')],
    ['backup', 'delete', other.id('backups')],
  ];
  w.takeBackup();
  tamper(w, (snap) => {
    for (const [entityKind, action, entityId] of planted) trail(w, { entityKind, action, entityId })(snap);
    trail(w, { entityId: 'member_x', actor: `token:${other.id('api_token')}` })(snap);
  });
  const snapshot = () => JSON.stringify(w.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name)
    .filter((t) => w.all(`PRAGMA table_info("${t}")`).some((c) => c.name === 'workspace_id')).map((t) => [t, w.all(`SELECT * FROM "${t}" WHERE workspace_id = ?`, other.ws)]));
  const before = snapshot();
  const real = must(w.personRestore(), 'restored');
  // The same bundle with ids that exist nowhere answers the same way.
  w.takeBackup();
  tamper(w, (snap) => {
    for (const [entityKind, action, entityId] of planted) trail(w, { entityKind, action, entityId: entityId.replace(/_.*/, `_${randomUUID()}`) })(snap);
    trail(w, { entityId: 'member_x', actor: `token:apitok_${randomUUID()}` })(snap);
  });
  const none = must(w.personRestore(), 'restored, ids of nothing');
  // The proposed name counts the companies on this computer, so it moves with the second copy.
  const shape = (r) => JSON.stringify({ ...r, workspaceId: 0, name: String(r.name).replace(/ \d+$/, ''), auditChain: { ...r.auditChain, sourceHeadHash: 0, rows: 0 } });
  assert.equal(shape(real), shape(none));
  const log = must(w.call('studio', 'get_audit_log', {}, real.workspaceId), 'log');
  assert.equal(log.chainVerified, true);
  assert.doesNotMatch(JSON.stringify(log), /geheim|Fremd/);
  // The backfill of the owner bounds, on the copy with a seated owner.
  const db = fixtureDb(w.store);
  const user = w.one("SELECT id FROM user WHERE actor_id = 'studio'").id;
  db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES (?, ?, ?, 'owner', ?, ?, 'studio')").run(`member_${randomUUID()}`, real.workspaceId, user, AT, AT);
  {
    // Its three outcomes, read without the gate's guard: the copy's own trail holds no row of its own member.
    withBothGates(w.store, 'test_fixture', () => backfillOwnerBounds(w.store.db));
    const of = (t) => w.all(`SELECT * FROM "${t}" WHERE workspace_id = ?`, real.workspaceId);
    assert.deepEqual([of('member_owner_bound'), of('member_revocation')], [[], []]);
    const members = must(w.call('studio', 'list_members', {}, real.workspaceId), 'members');
    assert.doesNotMatch(JSON.stringify(members), /geheim/);
  }
  // An export and a copy environment of the install.
  must(w.call('studio', 'export_workspace', { idempotencyKey: key('ex') }, real.workspaceId), 'export');
  must(w.call('studio', 'env_create', { name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'env');
  assert.equal(snapshot(), before, 'no row of the other company moved');
}));

test('F-2 (X1): a planted trail id into a table a restore carries is refused as before, in each trail column; so is another company\'s member in any other table', within((w) => {
  const other = company(w);
  const list = other.id('price_list');
  for (const more of [{ entityId: list }, { entityId: JSON.stringify({ a: [list] }) }, { actor: `token:${list}` }, { entityId: other.ws }]) {
    w.takeBackup();
    tamper(w, trail(w, more));
    const r = w.personRestore();
    assert.deepEqual([r.error, r.table], ['restore_invariant_failed', 'audit_log'], JSON.stringify([Object.keys(more), r]));
    assert.equal(JSON.stringify(r).includes(list), false);
  }
  w.set('time.four_eyes', 'on');
  w.takeBackup();
  tamper(w, (snap) => assert.equal(snap.prepare("UPDATE workspace_setting SET value_json = ? WHERE key = 'time.four_eyes'").run(JSON.stringify(other.id('workspace_member'))).changes, 1));
  assert.equal(w.personRestore().references, 'workspace_member');
}));

test('F-3 (X1): a bundle without a table a restore does carry gets no pass for a planted trail id into it', within((w) => {
  const other = company(w);
  w.takeBackup();
  tamper(w, (snap) => {
    snap.exec('DROP TABLE price_list');
    trail(w, { entityKind: 'price_list', entityId: other.id('price_list') })(snap);
  });
  const r = w.personRestore();
  assert.deepEqual([r.ok, r.references], [false, 'price_list'], JSON.stringify(r));
}));

test('F-4 (X1): the trail itself is carried, so a planted id of another company\'s trail row is refused', within((w) => {
  const other = company(w);
  w.takeBackup();
  tamper(w, trail(w, { entityKind: 'audit_log', entityId: other.id('audit_log') }));
  const r = w.personRestore();
  assert.deepEqual([r.ok, r.references], [false, 'audit_log'], JSON.stringify(r));
}));

test('F-5 (O1): a setting of the bundle that names a row gone before or after the backup does not stop an honest agent restore', within((w) => {
  w.deps.ids = realIds();
  w.set(KEY, 'on');
  const db = fixtureDb(w.store);
  const list = priceList(w, 'Weg');
  w.set('shop.price.source', `price_list:${list}`);
  w.takeBackup();
  w.set('shop.price.source', 'base');
  db.prepare('DELETE FROM price_list WHERE id = ?').run(list);
  must(w.agentRestore(), 'the list went after the backup');
  w.set('shop.price.source', `price_list:price_list_${randomUUID()}`);
  w.takeBackup();
  w.reset('shop.price.source');
  const ws = must(w.agentRestore(), 'the list was gone at the backup').workspaceId;
  // And the copy of that copy, by the agent again and by a person.
  w.set(KEY, 'on', ws);
  w.takeBackup(ws);
  must(w.agentRestore(), 'the agent restores the copy');
  must(w.personRestore(), 'a person restores the copy');
}));

test('F-6 (O2): the tables named for an older bundle: a missing column or table, and a rule set again to the same value', within((w) => {
  w.set(KEY, 'on');
  const buckets = (v) => must(w.call('studio', 'set_aging_bucket_config', { boundariesDays: [v, v + 1, v + 2], idempotencyKey: key('ab') }), 'buckets');
  must(w.call('studio', 'set_write_off_threshold', { thresholdMinor: 50, idempotencyKey: key('w') }), 'ceiling');
  buckets(10);
  const named = () => must(w.agentRestore(), 'agent restore').tablesFromSource;
  w.takeBackup();
  assert.deepEqual(named(), []);
  buckets(20);
  buckets(10);
  assert.deepEqual(named(), [], 'the same rule again');
  older(w, 'ALTER TABLE aging_bucket_config DROP COLUMN idempotency_key');
  assert.deepEqual(named(), [], 'a column nobody asks about');
  older(w, 'DROP TABLE aging_bucket_config');
  assert.deepEqual(named(), ['aging_bucket_config'], 'the bundle holds no such rule');
}));

test('F-7 (O4): the local model follows the source as it stands: its file by the same path, and none where the source chose none', within((w) => {
  w.deps.ids = realIds();
  w.set(KEY, 'on');
  const db = fixtureDb(w.store);
  const choose = (path) => db.prepare("INSERT INTO runtime_selection VALUES (?, ?, 'byo', ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET model_ref = excluded.model_ref, gguf_path = excluded.gguf_path").run(w.b, path, path, AT, AT);
  const of = (ws) => w.one('SELECT model_ref, source, gguf_path FROM runtime_selection WHERE workspace_id = ?', ws);
  choose('/modelle/alt.gguf');
  w.takeBackup();
  choose('/modelle/neu_2.gguf');
  let r = must(w.agentRestore(), 'moved');
  assert.deepEqual([of(r.workspaceId), r.tablesFromSource], [of(w.b), ['runtime_selection']]);
  db.prepare('DELETE FROM runtime_selection WHERE workspace_id = ?').run(w.b);
  r = must(w.agentRestore(), 'none now');
  assert.deepEqual([of(r.workspaceId), r.tablesFromSource], [undefined, ['runtime_selection']]);
}));
