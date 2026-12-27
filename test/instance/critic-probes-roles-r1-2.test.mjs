// @ts-check
/**
 * NON-AUTHOR CRITIC PROBES, ROUND 2, for the instance roles (M01 R1), branch `claude/build-instance-roles-r1-c`,
 * reviewed head `f03345ba5`. Report: `docs/planning/critics/instance-roles-r1-critic-2.md`.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 *
 * Each test asserts a guarantee of the slice. The seven named after a finding (R2-L1 to R2-L5) were red on the reviewed
 * head and are green since the repair.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { INSTANCE_VERBS } from '../../dist/api/instance-actions.js';
import { INSTANCE_SETTINGS } from '../../dist/core/instance/registry.js';
import { schemaFingerprint, schemaShapeOf } from '../../dist/core/store/schemaShape.js';
import { INSTANCE_TABLES } from '../../dist/core/instance/index.js';
import { assign, call, day, instanceState, k, must, refused, role, rolesWorld, seat, unassign } from './support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';
const mail = (/** @type {string} */ name) => `${name}@muster.example`;
const by = (/** @type {string} */ value) => ({ by: 'email', value });
const set = (/** @type {any} */ deps, /** @type {string} */ key, /** @type {unknown} */ value) => call(deps, 'instance_settings_set', { key, value, idempotencyKey: k() });
const full = (/** @type {any} */ deps) => call(deps, 'instance_whoami').fullAdmin;
/** @returns {any[]} */
const everyEntry = (/** @type {any} */ host) => must(host, 'instance_role_list').roles.flatMap((/** @type {any} */ r) => r.entries);
const summary = (/** @type {string} */ verb) => String(/** @type {any} */ (getAction(verb)).summary ?? /** @type {any} */ (getAction(verb)).description);

// --- 1 and 2: the whole state machine, driven at random -----------------------------------------------------------------

/** A seeded generator (mulberry32), so a red run names the seed that shows it. */
function random(/** @type {number} */ seed) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (/** @type {number} */ p) => next() < p, of: (/** @type {any[]} */ list) => list[Math.floor(next() * list.length)] };
}

/** What a TILL from before the roles writes over an open book: the list and its log row, the dated rows untouched. */
function olderTillLists(/** @type {any} */ host, /** @type {any} */ writer, /** @type {string} */ address) {
  const value = must(host, 'instance_settings_get', { key: ADMINS }).setting.value;
  if (value.includes(address)) return;
  const last = /** @type {any} */ (host.store.db.prepare('SELECT agents_json FROM instance_setting_change WHERE key = ? ORDER BY rowid DESC LIMIT 1').get(ADMINS));
  const list = JSON.stringify([...value, address]);
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(list, ADMINS);
  host.store.db
    .prepare("INSERT INTO instance_setting_change (id, key, kind, new_value_json, actor, admin_by, agents_json, at) VALUES (?, ?, 'set', ?, ?, 'instance_admins', ?, '2026-08-01')")
    .run(k(), ADMINS, list, writer.actor, last?.agents_json ?? '[]');
}

test('400 random acts by persons, agents and holders: a person full admin always stays, nobody extends itself, close leaves nothing of a removed admin', () => {
  let accepted = 0;
  let closed = 0;
  for (let seed = 1; seed <= 8; seed += 1) {
    const w = rolesWorld();
    const { host, ws } = w;
    const bot2 = seat(host, host, ws, mail('bot2'), 'agent', 'bookkeeper');
    const people = { anna: w.anna, beat: w.beat, ivo: w.ivo, support: w.support };
    const agents = { bot: w.bot, bot2 };
    const names = [...Object.keys(people), 'bot', 'bot2', 'niemand'];
    const roles = [ADMIN, role(host, 'Betrieb', ['operations_read']), role(host, 'Revision', ['roles_read'])];
    const r = random(seed);
    for (let step = 0; step < 50; step += 1) {
      const at = `seed ${seed}, step ${step}`;
      const machine = r.chance(0.1);
      const [who, deps] = r.of(Object.entries(machine ? agents : people));
      const before = everyEntry(host);
      const fullBefore = Object.values(people).filter(full);
      const rights = call(deps, 'instance_whoami');
      const state = instanceState(host);
      const givenBefore = new Set(before.filter((e) => e.grantorGone).map((e) => e.id));
      const closing = must(host, 'instance_settings_get', { key: 'instance.unassign_given' }).setting.value === 'close';
      const address = mail(r.of(names));
      const pick = r.of(['assign', 'assign', 'date', 'date', 'unassign', 'list', 'list', 'key', 'older', 'redefine']);
      /** @type {any} */ let answer;
      if (pick === 'older') {
        // Only what an older TILL could write: an admin adds a person.
        if (rights.fullAdmin && !address.startsWith('bot')) olderTillLists(host, deps, address);
        continue;
      } else if (pick === 'assign') answer = assign(deps, r.of(roles), address);
      else if (pick === 'date') answer = assign(deps, r.chance(0.7) ? ADMIN : r.of(roles), address, { until: day(r.of([0, 1, 30])) });
      else if (pick === 'unassign') answer = before.length === 0 ? undefined : unassign(deps, r.of(before).id);
      else if (pick === 'list') answer = set(deps, ADMINS, names.filter(() => r.chance(0.5)).map(mail));
      else if (pick === 'redefine') answer = call(deps, 'instance_role_define', { roleId: roles[1], name: 'Betrieb', rights: r.of([['operations_read'], ['operations_read', 'people_read'], ['roles_read']]), idempotencyKey: k() });
      else answer = set(deps, 'instance.unassign_given', r.of(['keep', 'close', 'close']));
      if (answer === undefined) continue;
      if (!answer.ok) {
        assert.equal(instanceState(host), state, `${at}: a refusal wrote (${pick} by ${who})`);
        continue;
      }
      accepted += 1;
      assert.equal(machine, false, `${at}: an agent wrote (${pick})`);
      const after = everyEntry(host);
      if (!rights.fullAdmin) {
        assert.equal(pick, 'unassign', `${at}: ${who} is no full admin and wrote ${pick}`);
        assert.equal(answer.match.value, mail(who), `${at}: somebody else's entry`);
      }
      assert.ok(fullBefore.length === 0 || Object.values(people).some(full), `${at}: no person full admin is left (${pick} by ${who})`);
      for (const e of after) assert.notEqual(e.assignedBy, deps.actor === people[/** @type {keyof typeof people} */ (e.value.split('@')[0])]?.actor ? deps.actor : '-', `${at}: ${who} gave itself ${JSON.stringify(e)}`);
      const now = call(deps, 'instance_whoami');
      assert.ok(rights.fullAdmin || !now.fullAdmin, `${at}: ${who} raised itself`);
      for (const right of now.rights) {
        const had = rights.rights.find((/** @type {any} */ x) => x.right === right.right);
        assert.ok(had !== undefined && (had.until === null || (right.until !== null && right.until <= had.until)), `${at}: ${who} widened ${right.right}`);
      }
      if (pick === 'assign' || pick === 'date') {
        assert.equal(after.filter((e) => e.roleId === answer.roleId && e.value === answer.match.value).length, 1, `${at}: one entry per address`);
      }
      if (closing && pick !== 'key') {
        const left = after.filter((e) => e.grantorGone && !givenBefore.has(e.id) && !(e.roleId === ADMIN && e.kind === 'human' && e.until === null));
        assert.deepEqual(left, [], `${at}: close left what a removed admin gave (${pick} by ${who})`);
        closed += answer.closedGiven?.length ?? 0;
        // Only what the admin removed NOW gave: an entry whose giver left earlier, under keep, is not swept along.
        for (const id of answer.closedGiven ?? []) assert.equal(givenBefore.has(id), false, `${at}: ${id} was given by somebody who left before`);
        for (const id of answer.closedGiven ?? []) assert.equal(after.some((e) => e.id === id), false, `${at}: ${id} is named as closed and stands`);
      }
    }
  }
  assert.ok(accepted > 80 && closed > 3, `the walk did something: ${accepted} accepted, ${closed} closed`);
});

test('close in one save that removes two admins ends the agents of both, answers each once, and the list is the one that stands', () => {
  const { host, ws, anna, beat, support, bot } = rolesWorld();
  const bot2 = seat(host, host, ws, mail('bot2'), 'agent', 'bookkeeper');
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  assert.equal(set(anna, ADMINS, [mail('anna'), mail('beat'), mail('support')]).ok, true);
  assert.equal(set(beat, ADMINS, [mail('anna'), mail('beat'), mail('support'), mail('bot')]).ok, true);
  assert.equal(set(support, ADMINS, [mail('anna'), mail('beat'), mail('support'), mail('bot'), mail('bot2')]).ok, true);
  const input = { key: ADMINS, value: [mail('anna'), mail('bot'), mail('bot2')], idempotencyKey: k() };
  const r = must(anna, 'instance_settings_set', input);
  assert.deepEqual([r.value, [...r.closedGiven].sort()], [[mail('anna')], [`admins:${mail('bot')}`, `admins:${mail('bot2')}`].sort()]);
  assert.deepEqual([bot, bot2].map((a) => call(a, 'instance_role_list').ok), [false, false]);
  const state = instanceState(host);
  assert.deepEqual(must(anna, 'instance_settings_set', input), r, 'a replay answers the same and ends nothing again');
  assert.equal(instanceState(host), state);
  // A person who wants an agent back names it itself, and is then the one who gave it.
  assert.equal(set(anna, ADMINS, [mail('anna'), mail('bot')]).ok, true);
  assert.deepEqual([call(bot, 'instance_role_list').ok, everyEntry(host).find((e) => e.value === mail('bot')).assignedBy], [true, anna.actor]);
});

test('R2-L1: under close, an admin who names an agent and takes itself off in ONE save leaves no agent behind', () => {
  // In two saves, or when the leaving admin had given anything before, the agent ends with it; in one save it stays.
  for (const how of ['two saves', 'one save, a role given before', 'one save']) {
    const { anna, beat, bot } = rolesWorld();
    const roleId = role(anna, 'Betrieb', ['operations_read']);
    assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
    if (how === 'one save, a role given before') assert.equal(assign(beat, roleId, mail('ivo')).ok, true);
    if (how === 'two saves') assert.equal(set(beat, ADMINS, [mail('anna'), mail('beat'), mail('bot')]).ok, true);
    const r = set(beat, ADMINS, [mail('anna'), mail('bot')]);
    assert.deepEqual([r.ok, full(beat)], [true, false]);
    assert.deepEqual([how, call(bot, 'instance_role_list').ok, r.closedGiven?.includes(`admins:${mail('bot')}`)], [how, false, true]);
  }
});

// --- H1: no restore gives anybody an instance role ----------------------------------------------------------------------

/** Rewrite one table of a bundle's snapshot, plant rows, and write the checksum, the shape and its fingerprint again. */
function craft(/** @type {string} */ bundle, /** @type {string} */ table, /** @type {(ddl: string) => string} */ reshape, /** @type {(db: any, ws: string) => void} */ plant) {
  const file = join(bundle, 'data.sqlite');
  const db = new Database(file);
  db.pragma('foreign_keys = OFF');
  const ws = /** @type {any} */ (db.prepare('SELECT id FROM workspace').get()).id;
  const ddl = /** @type {any} */ (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).sql;
  const next = reshape(ddl);
  assert.notEqual(next, ddl, `${table}: the declaration was changed`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(next);
  plant(db, ws);
  const shape = schemaShapeOf(db);
  db.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { ...manifest.files['data.sqlite'], sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  manifest.schemaShape = shape;
  manifest.schemaFingerprint = schemaFingerprint(shape);
  writeFileSync(path, JSON.stringify(manifest));
}

/** A row for each instance table, `scope` in the column that claims it. */
const PLANTED = /** @type {Record<string, { claim: string, row: (scope: string) => Record<string, unknown> }>} */ ({
  instance_setting: { claim: 'updated_by', row: (s) => ({ key: ADMINS, value_json: JSON.stringify([mail('ivo')]), updated_at: 'x', updated_by: s }) },
  instance_setting_change: { claim: 'actor', row: (s) => ({ id: 'x', key: ADMINS, kind: 'set', new_value_json: JSON.stringify([mail('ivo')]), actor: s, admin_by: 'file_holder', at: 'x' }) },
  instance_idempotency: { claim: 'seat', row: (s) => ({ seat: s, verb: 'instance_role_assign', key: 'x', args_hash: 'x', answer_json: '{}', at: 'x' }) },
  instance_role: { claim: 'created_by', row: (s) => ({ id: 'x', name: 'X', rights_json: '["roles_read"]', created_at: 'x', created_by: s, updated_at: 'x', updated_by: 'x' }) },
  instance_role_assignment: { claim: 'assigned_by', row: (s) => ({ id: 'x', role_id: ADMIN, match_by: 'email', match_value: mail('ivo'), kind: 'human', assigned_at: 'x', assigned_by: s }) },
  instance_role_change: { claim: 'actor', row: (s) => ({ id: 'x', kind: 'assign', role_id: ADMIN, actor: s, admin_by: 'file_holder', at: 'x' }) },
});

test('H1: a crafted bundle claims each of the six instance tables, directly, through a company table or under another spelling: none is written', () => {
  assert.deepEqual(Object.keys(PLANTED).sort(), [...INSTANCE_TABLES].sort());
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r1-2-'));
  const was = process.env.TILL_BACKUP_DIR;
  process.env.TILL_BACKUP_DIR = dir;
  try {
    const { host, ws, ivo } = rolesWorld();
    const account = /** @type {any} */ (host.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? LIMIT 1').get(ws)).id;
    const state = instanceState(host);
    for (const [table, { claim, row }] of Object.entries(PLANTED)) {
      for (const how of ['workspace', 'account', 'spelling']) {
        const bundle = must(host, 'create_backup', { workspaceId: ws, idempotencyKey: k() }).artifactRef;
        const parent = how === 'account' ? 'account' : 'workspace';
        const named = how === 'spelling' ? table.toUpperCase() : table;
        craft(
          bundle,
          table,
          (ddl) => ddl.replace(new RegExp(`(\\n\\s*${claim}\\s+TEXT NOT NULL)`), `$1 REFERENCES ${parent}(id)`).replace(table, named),
          (db, id) => {
            const r = row(how === 'account' ? account : id);
            db.prepare(`INSERT INTO ${named} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
          },
        );
        const answer = call(host, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${table} ${how}`, confirmed: true, idempotencyKey: k() });
        assert.equal(answer.ok, false, `${table} ${how}: ${JSON.stringify(answer)}`);
        assert.equal(instanceState(host), state, `${table} ${how}`);
        assert.equal(full(ivo), false, `${table} ${how}`);
      }
    }
  } finally {
    if (was === undefined) delete process.env.TILL_BACKUP_DIR;
    else process.env.TILL_BACKUP_DIR = was;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- L3: a field the verb does not know -----------------------------------------------------------------------------------

test('L3: over REST a prototype-like name, a wrapped list and a transport field out of its place are refused, never dropped', () => {
  const { host, anna } = rolesWorld();
  const state = instanceState(host);
  const who = '"by":"email","value":"neu@muster.example"';
  for (const [text, field] of /** @type {const} */ ([
    [`{"match":{${who},"__proto__":{"until":"2027-01-01"}}}`, 'match.__proto__'],
    [`{"match":{${who}},"__proto__":{"until":"2027-01-01"}}`, '__proto__'],
    [`{"match":{${who},"constructor":{}}}`, 'match.constructor'],
    [`{"match":{${who}},"toString":1}`, 'toString'],
    [`{"match":[{${who},"until":"2027-01-01"}]}`, 'match'],
    [`{"match":{${who},"workspaceId":"ws-roles"}}`, 'match.workspaceId'],
    [`{"match":{${who}},"until":{"date":"2027-01-01"}}`, 'until'],
    [`{"match":{${who}},"until":null,"untill":null}`, 'untill'],
    [`{"match":{${who}},"confirmed":true}`, 'confirmed'],
  ])) {
    const { body } = handleRest('instance_role_assign', { ...JSON.parse(text), roleId: ADMIN, idempotencyKey: k() }, anna);
    // A name nobody knows inside `match` is told as such (`mcp.unknown_nested_fields`, refuse by default); the rest is the verb's own refusal.
    const inside = field.startsWith('match.');
    assert.deepEqual([body.ok, body.error, body.field], [false, inside ? 'unknown_field' : 'invalid_input', field], text);
  }
  for (const value of [[{ email: mail('neu'), until: '2027-01-01' }], [mail('anna'), [mail('neu')]], { 0: mail('neu') }]) assert.equal(set(anna, ADMINS, value).error, 'invalid_setting_value');
  assert.equal(instanceState(host), state);
});

test('R2-L2: a company named beside an instance write is not dropped in silence: the role would reach every company', () => {
  const { ws, anna, support } = rolesWorld();
  const r = call(anna, 'instance_role_assign', { workspaceId: ws, roleId: ADMIN, match: by(mail('support')), idempotencyKey: k() });
  assert.ok(r.ok === false || r.warnings !== undefined, `support administers every company, and nothing was said about ${ws}: ${JSON.stringify([full(support), r])}`);
});

// --- L4: what nobody sees ------------------------------------------------------------------------------------------------

test('L4: the admins of a list that holds an odd address stay in charge on every route that does not send the odd one again', () => {
  const { host, anna, beat, ivo } = rolesWorld();
  const odd = 'neu\u200B@muster.example';
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(JSON.stringify([mail('anna'), mail('beat'), odd]), ADMINS);
  assert.deepEqual([full(anna), full(beat)], [true, true]);
  assert.equal(assign(anna, ADMIN, mail('ivo')).ok, true);
  assert.equal(assign(anna, ADMIN, mail('beat'), { until: day(5) }).ok, true, 'a line moves to the table past the odd one');
  assert.deepEqual([full(beat), full(ivo)], [false, true]);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: [mail('anna'), odd] }, { error: 'invalid_setting_value', reason: 'invisible_character', index: 1 });
  assert.equal(set(anna, ADMINS, [mail('anna'), mail('ivo')]).ok, true, 'and the list is saved without it');
});

test('R2-L3: a blank Braille cell is no reason, no role name and no second address either', () => {
  const { anna } = rolesWorld();
  const name = call(anna, 'instance_role_define', { name: 'Instanz-Admin\u2800', rights: ['roles_read'], idempotencyKey: k() });
  const address = assign(anna, ADMIN, 'ivo\u2800@muster.example');
  assert.equal(set(anna, 'instance.require_reason', 'all').ok, true);
  const reason = call(anna, 'instance_role_define', { name: 'Ohne Grund', rights: ['roles_read'], reason: '\u2800', idempotencyKey: k() });
  assert.deepEqual([name.ok, address.ok, reason.ok], [false, false, false]);
});

test('R2-L3: a role name with a direction override or a control character inside is refused', () => {
  const { anna } = rolesWorld();
  for (const name of ['\u202EnimdA-znatsnI', 'Betrieb\n\u0001Instanz-Admin']) {
    assert.equal(call(anna, 'instance_role_define', { name, rights: ['roles_read'], idempotencyKey: k() }).ok, false, JSON.stringify(name));
  }
});

test('RL-L1 (red at 010368999, green since adc44bf56): honest names pass: emoji, right-to-left scripts with and without their marks, joiners, umlauts typed as two characters', () => {
  const { anna } = rolesWorld();
  const names = ['Team \u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u2764\uFE0F Pflege', '\u05E0\u05D9\u05D4\u05D5\u05DC (IT)', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645', 'Bu\u0308ro Su\u0308d', '\u05E0\u05D9\u05D4\u05D5\u05DC (HR)\u200F'];
  const refusals = names.filter((name) => !call(anna, 'instance_role_define', { name, rights: ['roles_read'], idempotencyKey: k() }).ok);
  assert.deepEqual(refusals, []);
  // A mark opens no twin: beside its plain spelling the name is taken.
  for (const mark of ['\u200E', '\u200F', '\u061C']) refused(anna, 'instance_role_define', { name: `Instanz-${mark}Admin`, rights: ['roles_read'] }, { error: 'invalid_input', field: 'name', reason: 'taken' });
});

// --- texts -----------------------------------------------------------------------------------------------------------------

test('R2-L4: every verb whose answer can carry closedGiven says that it ends other entries', () => {
  const { anna, beat, bot } = rolesWorld();
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  assert.equal(set(beat, ADMINS, [mail('anna'), mail('beat'), mail('bot')]).ok, true);
  const dated = assign(anna, ADMIN, mail('beat'), { until: day(9) });
  assert.deepEqual([dated.closedGiven, call(bot, 'instance_role_list').ok], [[`admins:${mail('bot')}`], false], 'the assign did it');
  for (const verb of ['instance_role_unassign', 'instance_role_assign', 'instance_settings_set', 'instance_settings_reset']) assert.match(summary(verb), /closedGiven/, verb);
});

test('R2-L4: the text of instance.require_reason says that a holder giving up its own role needs a reason too', () => {
  const { anna, ivo } = rolesWorld();
  const row = assign(anna, role(anna, 'Betrieb', ['operations_read']), mail('ivo')).assignmentId;
  assert.equal(set(anna, 'instance.require_reason', 'roles').ok, true);
  assert.equal(unassign(ivo, row).error, 'reason_required');
  const text = INSTANCE_SETTINGS.find((d) => d.key === 'instance.require_reason')?.description;
  assert.match(String(text?.en), /own/);
  assert.match(String(text?.['de-CH']), /eigene/);
});

test('R2-L5: the published schema of a write that refuses an unknown field says so', () => {
  for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
    if (row.access === 'write') assert.equal(/** @type {any} */ (getAction(verb)).inputSchema.additionalProperties, false, verb);
  }
});
