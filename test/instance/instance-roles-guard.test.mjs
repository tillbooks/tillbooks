// @ts-check
/**
 * M01 US-M01.46 (lanes I53, I57, I58, I61, I70): THE GUARD OVER THE INSTANCE LEVEL.
 *
 *  - The delegable list is EMPTY: every instance key and every instance write is a full admin's.
 *  - Every verb that is named `instance_*`, or whose door answers `scope: 'instance'` to a served caller with no right,
 *    has a row in the instance verb table; every write row is on the G01 denylist.
 *  - Nothing outside `src/core/instance/` asks who holds the instance level except the verbs of that table.
 *  - No statement rewrites an identity's e-mail, subject or kind without this story.
 *
 * Each rule is a function re-proved on a synthetic mutant, so no assertion concludes from silence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

import { ACTIONS } from '../../dist/api/registry.js';
import { INSTANCE_VERBS, instanceVerbProblem } from '../../dist/api/instance-actions.js';
import { INSTANCE_AREAS, INSTANCE_SETTINGS, delegationProblem } from '../../dist/core/instance/index.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { FULL, call, k, plantRole, assign, refused, rolesWorld, served } from './support.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const rel = (/** @type {string} */ p) => relative(ROOT, p).split('\\').join('/');
const read = (/** @type {string} */ p) => readFileSync(join(ROOT, p), 'utf8');

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}
/** @type {{ rel: string, source: string }[]} */
const SOURCES = walk(join(ROOT, 'src')).map((p) => ({ rel: rel(p), source: readFileSync(p, 'utf8') }));

// --- the delegable list (lanes I53, I57) -----------------------------------------------------------------------------

/** @param {readonly any[]} settings @param {Record<string, any>} verbs */
const delegable = (settings, verbs) => [...settings.filter((s) => s.delegable).map((s) => s.key), ...Object.entries(verbs).filter(([, r]) => r.delegable).map(([v]) => v)];

test('the delegable list is empty: no key and no verb (a flipped flag needs a spec and a critic of its own)', () => {
  assert.deepEqual(delegable(INSTANCE_SETTINGS, INSTANCE_VERBS), []);
});

test('bite: a flag flipped on a key or a verb is named', () => {
  assert.deepEqual(delegable([{ key: 'instance.banner', delegable: true }], { instance_x: { delegable: true } }), ['instance.banner', 'instance_x']);
});

test('the load-time assertion: an area for every key, a door kind for every verb, a reason for a delegable one, never area roles', () => {
  for (const def of INSTANCE_SETTINGS) assert.ok(INSTANCE_AREAS.includes(def.area), def.key);
  const bad = (/** @type {any} */ row) => assert.notEqual(instanceVerbProblem(row), null, JSON.stringify(row));
  bad(undefined);
  bad({ door: 'offen', access: 'read' });
  bad({ door: 'area', access: 'read' });
  bad({ door: 'area', access: 'write', area: 'operations', delegable: true });
  bad({ door: 'area', access: 'write', area: 'operations', delegable: true, delegableReason: ' ' });
  bad({ door: 'area', access: 'write', area: 'roles', delegable: true, delegableReason: 'x' });
  bad({ door: 'area', access: 'read', area: 'operations', delegable: true, delegableReason: 'x' });
  bad({ door: 'per_key', access: 'write', delegableReason: 'x' });
  assert.equal(instanceVerbProblem(/** @type {any} */ ({ door: 'area', access: 'write', area: 'operations', delegable: true, delegableReason: 'x' })), null);
  assert.notEqual(delegationProblem(undefined, { delegable: true, delegableReason: 'x' }), null);
});

// --- the verb table --------------------------------------------------------------------------------------------------

/** Verbs of the instance level without a row: by name, and by asking each door as a served caller with no right. */
function rowless(/** @type {readonly any[]} */ actions, /** @type {Record<string, unknown>} */ rows, /** @type {any} */ stranger) {
  return actions
    .filter((a) => {
      if (a.name in rows) return false;
      if (/^instance_/.test(a.name)) return true;
      const answer = a.door?.(stranger, {});
      return answer !== undefined && answer.ok === false && answer.scope === 'instance';
    })
    .map((a) => a.name);
}

test('every verb of the instance level has a row, every row is a verb of its kind, every write row is never automatable', () => {
  const { ivo } = rolesWorld();
  assert.deepEqual(rowless(ACTIONS, INSTANCE_VERBS, ivo), []);
  for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
    const action = /** @type {any} */ (ACTIONS.find((a) => a.name === verb));
    assert.ok(action !== undefined, `${verb} is a verb`);
    assert.equal(action.kind, row.access, verb);
    // Every verb but a self read judges in its door, so explain_permission asks what the run asks.
    assert.equal(action.door === undefined, row.door === 'self', verb);
    if (row.door !== 'self') assert.equal(action.door(ivo, {}).scope, 'instance', `${verb}: a caller with no right`);
    if (row.access === 'write') assert.equal(isNotAutomatable(verb), true, `${verb} is on the G01 denylist`);
  }
});

test('bite: an instance verb in another file, and a verb whose door answers scope instance, are named', () => {
  const { ivo } = rolesWorld();
  const forged = [{ name: 'instance_heimlich' }, { name: 'cloud_status', door: () => ({ ok: false, error: 'permission_denied', scope: 'instance', role: null }) }, { name: 'group_x', door: () => ({ ok: false, error: 'permission_denied' }) }];
  assert.deepEqual(rowless(forged, INSTANCE_VERBS, ivo), ['instance_heimlich', 'cloud_status']);
});

test('attack 28: every key and every write verb needs a full admin, asked by a holder of each manage right and by a dated admin', () => {
  // Mutant: let a manage right, or a dated entry, through fullAdminDoor.
  const { host, anna, ivo, support } = rolesWorld();
  plantRole(host, 'irole_all', ['people_manage', 'companies_manage', 'signin_manage', 'operations_manage', 'roles_read']);
  assert.equal(assign(anna, 'irole_all', 'ivo@muster.example').ok, true);
  assert.equal(assign(anna, 'instance_admin', 'support@muster.example', { until: '2099-12-31' }).ok, true);
  for (const lesser of [ivo, support]) {
    for (const def of INSTANCE_SETTINGS) {
      refused(lesser, 'instance_settings_set', { key: def.key, value: def.schema.type === 'enum' ? def.schema.values[1] : ['ivo@muster.example'] }, FULL);
      refused(lesser, 'instance_settings_reset', { key: def.key }, FULL);
    }
    for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
      if (row.access === 'write') refused(lesser, verb, { key: 'x', value: 'x', roleId: 'irole_all', name: 'x', rights: ['roles_read'], match: { by: 'email', value: 'x@y.example' }, assignmentId: 'admins:anna@muster.example' }, FULL);
    }
  }
});

// --- who asks who holds the instance level (lane I70 L3) --------------------------------------------------------------

/**
 * Every runtime export of `src/core/instance/`, classed. `holder`: it answers who holds the instance level, or acts
 * behind that answer; only the file of the verb table may name it. `company`: asked by a company verb, and it says
 * nothing about a caller's rights beyond its own refusal. `data`: a value, a table, a pure helper, or an internal the
 * folder shares.
 * @type {Record<string, 'holder' | 'company' | 'data'>}
 */
const CLASSED = {
  // admin.ts
  isInstanceFileHolder: 'holder',
  instanceAdminRight: 'holder',
  isInstanceAdmin: 'holder',
  isNamedInstanceAdmin: 'company',
  namedInstanceAdminKind: 'company',
  inviteKindProblem: 'company',
  // carry.ts
  carryInstanceTables: 'data',
  // dates.ts
  isCalendarDate: 'data',
  lastRealDay: 'data',
  // match.ts
  MATCH_IDENTIFIERS: 'data',
  MATCH_BY_IN_FORCE: 'data',
  BUILTIN_ROLE_ID: 'data',
  FILE_HOLDER_GRANTOR: 'data',
  ADMINS_ENTRY_PREFIX: 'data',
  normaliseIdentifier: 'data',
  isServedIdentity: 'data',
  Identities: 'data',
  adminEmails: 'data',
  adminsEntry: 'data',
  assignmentEntry: 'data',
  liveEntries: 'holder',
  entryNames: 'data',
  namesUnderAnyIdentifier: 'data',
  agentAdminsNever: 'data',
  entryMarks: 'data',
  callerIdentity: 'data',
  matchCaller: 'holder',
  isOpenAdmin: 'data',
  openPersonAdmins: 'holder',
  isGrantorStanding: 'holder',
  adminsGivenBy: 'data',
  everListed: 'data',
  namedKinds: 'holder',
  // registry.ts
  INSTANCE_AREAS: 'data',
  delegationProblem: 'data',
  INSTANCE_ADMINS_KEY: 'data',
  AGENT_ADMINS_KEY: 'data',
  SERVED_ADMIN_FLOOR_KEY: 'data',
  REQUIRE_REASON_KEY: 'data',
  UNASSIGN_GIVEN_KEY: 'data',
  AGENT_PRESENCE_LOCAL_KEY: 'data',
  invisibleAddress: 'data',
  misreadsAsName: 'data',
  isEmailAddress: 'data',
  INSTANCE_SETTINGS: 'data',
  instanceSettingDef: 'data',
  normaliseInstanceValue: 'data',
  instanceValueProblem: 'data',
  // rights.ts
  INSTANCE_RIGHTS: 'data',
  INSTANCE_VIEWS: 'data',
  BUILTIN_ROLE_NAME: 'data',
  ADMIN_BY_TEXT: 'data',
  readRight: 'data',
  isInstanceRight: 'data',
  areaOfRight: 'data',
  expandRights: 'data',
  BUILTIN_ROLE: 'data',
  roleDefOf: 'data',
  roleDef: 'data',
  instanceRightsOf: 'holder',
  rightsOfCaller: 'holder',
  holds: 'data',
  readDoor: 'holder',
  keyReadDoor: 'holder',
  fullAdminDoor: 'holder',
  unassignDoor: 'holder',
  entryById: 'holder',
  normaliseEntryId: 'data',
  instanceWhoami: 'holder',
  // schema.ts
  INSTANCE_SCHEMA_SQL: 'data',
  INSTANCE_TABLES: 'data',
  INSTANCE_ADDITIVE_COLUMNS: 'data',
  // text.ts
  visibleText: 'data',
  hasInvisible: 'data',
  // roleLog.ts
  logRoleChange: 'holder',
  entrySnapshot: 'data',
  // adminsList.ts
  applyAdmins: 'holder',
  // write.ts
  INSTANCE_REASON_MAX_LENGTH: 'data',
  reasonOf: 'data',
  instanceWrite: 'holder',
  // roles.ts
  ROLE_NAME_MAX_LENGTH: 'data',
  instanceRoleList: 'holder',
  instanceRoleGet: 'holder',
  instanceRoleHistory: 'holder',
  instanceRoleDefine: 'holder',
  instanceRoleRetire: 'holder',
  instanceRoleAssign: 'holder',
  instanceRoleUnassign: 'holder',
  // settings.ts
  instanceSettingsList: 'holder',
  instanceSettingsGet: 'holder',
  instanceSettingsHistory: 'holder',
  instanceSettingsSet: 'holder',
  instanceSettingsReset: 'holder',
};
/** `store.ts` is the folder's own SQL: only `instanceValue` (a key's value for a consumer) leaves the folder. */
const STORE_LEAVES = ['instanceValue'];
const VERB_FILE = 'src/api/instance-actions.ts';

const exportsOf = (/** @type {string} */ source) => [...source.matchAll(/^export (?:async )?(?:function|const|class) ([A-Za-z_$][\w$]*)/gm)].map((m) => String(m[1]));

/** Names a file imports, or re-exports, from the instance folder. */
function namesFromInstance(/** @type {string} */ source) {
  return [...source.matchAll(/(?:import|export)\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'([^']*\/instance\/[^']*)'/g)].flatMap((m) =>
    String(m[1])
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith('type '))
      .map((s) => String(s.split(/\s+as\s+/)[0])),
  );
}

/** Files outside the folder that take a holder answer, or a raw store function, without being the verb table's file. */
function strayAskers(/** @type {{ rel: string, source: string }[]} */ files, /** @type {readonly string[]} */ storeExports) {
  return files
    .filter((f) => !f.rel.startsWith('src/core/instance/') && f.rel !== VERB_FILE)
    .flatMap((f) => {
      const star = /(?:import|export)\s*\*[^;]*from\s*'[^']*\/instance\/[^']*'/.test(f.source) || /import\(\s*'[^']*\/instance\/[^']*'/.test(f.source) ? [`${f.rel}: *`] : [];
      const named = namesFromInstance(f.source).filter((n) => CLASSED[n] === 'holder' || (storeExports.includes(n) && !STORE_LEAVES.includes(n)));
      return [...star, ...named.map((n) => `${f.rel}: ${n}`)];
    });
}

test('every export of src/core/instance/ is classed, so a new one cannot escape the scan', () => {
  const found = SOURCES.filter((f) => f.rel.startsWith('src/core/instance/') && !/\/(store|index)\.ts$/.test(f.rel)).flatMap((f) => exportsOf(f.source));
  assert.deepEqual(found.filter((n) => !(n in CLASSED)), [], 'class it above');
  assert.deepEqual(Object.keys(CLASSED).filter((n) => !found.includes(n)), [], 'gone from the folder: drop it above');
});

test('only the file of the verb table asks who holds the instance level', () => {
  const store = exportsOf(read('src/core/instance/store.ts'));
  assert.ok(store.includes('instanceValue'));
  assert.deepEqual(strayAskers(SOURCES, store), []);
});

test('bite: a verb elsewhere that asks isInstanceAdmin, reads the raw table or imports the folder whole is named', () => {
  const forged = [
    { rel: 'src/api/cloud-actions.ts', source: "import { isInstanceAdmin, INSTANCE_TABLES } from '../core/instance/index.js';" },
    { rel: 'src/core/x.ts', source: "import {\n  liveAssignments,\n} from './instance/store.js';" },
    { rel: 'src/core/y.ts', source: "import * as inst from './instance/index.js';" },
    { rel: 'src/core/z.ts', source: "import { inviteKindProblem, instanceValue } from './instance/admin.js';" },
  ];
  assert.deepEqual(strayAskers(forged, ['liveAssignments', 'instanceValue']), ['src/api/cloud-actions.ts: isInstanceAdmin', 'src/core/x.ts: liveAssignments', 'src/core/y.ts: *']);
});

// --- the identity columns an entry is matched by (US-M01.45, the M2 class point 3) ------------------------------------

/** Statements that rewrite a `user` row, by the columns they set. */
const userRewrites = (/** @type {{ rel: string, source: string }[]} */ files) =>
  files.flatMap((f) => [...f.source.matchAll(/UPDATE\s+"?user"?\s+SET\s+([^'"`]*?)\s+WHERE/gi)].map((m) => `${f.rel}: ${[...String(m[1]).matchAll(/(\w+)\s*=/g)].map((c) => c[1]).join(', ')}`));

test('no statement rewrites user.email, user.subject or user.kind beside the accept that binds them (US-M01.45)', () => {
  assert.deepEqual(userRewrites(SOURCES), ['src/core/access/accessWrite.ts: actor_id, subject', 'src/core/access/accessWrite.ts: actor_id'], 'a verb that rewrites an identity must re-judge the instance entries: see M01 US-M01.45');
});

test('bite: a rename verb is named', () => {
  assert.deepEqual(userRewrites([{ rel: 'src/x.ts', source: "db.prepare('UPDATE user SET email = ? WHERE id = ?')" }]), ['src/x.ts: email']);
});

test('a stranger at the door is told role null by every verb of the table but the self read', () => {
  const { host } = rolesWorld();
  const stranger = served(host, 'fremd@nirgends.example');
  for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
    if (row.door === 'self') continue;
    const r = call(stranger, verb, { key: 'instance.admins', roleId: 'instance_admin', value: [], name: 'x', rights: ['roles_read'], match: { by: 'email', value: 'x@y.example' }, assignmentId: 'admins:anna@muster.example', idempotencyKey: k() });
    assert.deepEqual([r.error, r.scope, r.role], ['permission_denied', 'instance', null], verb);
  }
});
