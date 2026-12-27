// @ts-check
/**
 * M01 R1, the repairs after the non-author critic (`docs/planning/critics/instance-roles-r1-code-critic.md`): L1 an
 * address in both homes, L2 an agent under `close` (lane I72), L3 a field a write does not know, L4 what nobody sees.
 * Synthetic: every company, address and person is invented here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { undeclaredField } from '../../dist/api/input-boundary.js';
import { INSTANCE_VERBS } from '../../dist/api/instance-actions.js';
import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { hasInvisible, visibleText } from '../../dist/core/instance/text.js';
import { assign, call, day, FULL, instanceState, k, must, NONE, plantEntry, refused, role, rolesWorld, seat, served, unassign, withoutHostGrant } from './support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';
const mail = (/** @type {string} */ name) => `${name}@muster.example`;
const set = (/** @type {any} */ deps, /** @type {string} */ key, /** @type {unknown} */ value) => call(deps, 'instance_settings_set', { key, value, idempotencyKey: k() });
/** @returns {any[]} */
const entries = (/** @type {any} */ deps, roleId = ADMIN) => must(deps, 'instance_role_get', { roleId }).role.entries;
const of = (/** @type {any} */ deps, /** @type {string} */ name) => entries(deps).filter((e) => e.value === mail(name)).map((e) => [e.home, e.until]);
/** @returns {any[]} */
const log = (/** @type {any} */ deps, roleId = ADMIN) => must(deps, 'instance_role_history', { roleId }).changes;
const full = (/** @type {any} */ deps) => call(deps, 'instance_whoami').fullAdmin;

// --- L1: an address in both homes ------------------------------------------------------------------------------------

/** What a TILL from before the roles writes when a person adds `name` to the list: the value and its log. */
function olderTillLists(/** @type {any} */ host, /** @type {any} */ by, /** @type {string} */ name) {
  const list = JSON.stringify([...must(host, 'instance_settings_get', { key: ADMINS }).setting.value, mail(name)]);
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(list, ADMINS);
  host.store.db
    .prepare("INSERT INTO instance_setting_change (id, key, kind, new_value_json, actor, admin_by, agents_json, at) VALUES (?, ?, 'set', ?, ?, 'instance_admins', '[]', '2026-08-01')")
    .run(k(), ADMINS, list, by.actor);
}

/** ivo in both homes, the dated row first or the list line first. */
function bothHomes(/** @type {'row' | 'line'} */ first) {
  const w = rolesWorld();
  const until = day(30);
  if (first === 'row') {
    must(w.anna, 'instance_role_assign', { roleId: ADMIN, match: { by: 'email', value: mail('ivo') }, until, idempotencyKey: k() });
    olderTillLists(w.host, w.beat, 'ivo');
  } else {
    assert.equal(set(w.beat, ADMINS, [mail('anna'), mail('beat'), mail('ivo')]).ok, true);
    plantEntry(w.host, { id: 'irole_a_alt', roleId: ADMIN, by: 'email', value: mail('ivo'), until, assignedBy: w.anna.actor });
  }
  const row = entries(w.anna).find((e) => e.home === 'assignment').id;
  assert.deepEqual(of(w.anna, 'ivo'), [['admins', null], ['assignment', until]]);
  assert.equal(full(w.ivo), true, 'the stronger of the two is in force');
  return { ...w, until, row };
}

test('L1: an assign leaves exactly the entry it asks for, whichever home came first, and logs each entry it ends', () => {
  // Mutants: close one half only -> UNIQUE or two entries; answer changed: false because one half already fits.
  for (const first of /** @type {const} */ (['row', 'line'])) {
    for (const ask of ['shorter', 'the same day', 'open-ended']) {
      const { anna, ivo, until, row } = bothHomes(first);
      const at = `${first} first, ${ask}`;
      const want = ask === 'shorter' ? day(10) : ask === 'the same day' ? until : null;
      const seen = log(anna).length;
      const r = assign(anna, ADMIN, mail('ivo'), want === null ? {} : { until: want });
      assert.equal(r.ok, true, `${at}: ${JSON.stringify(r)}`);
      assert.deepEqual([r.changed, r.until], [true, want], at);
      assert.deepEqual(of(anna, 'ivo'), [[want === null ? 'admins' : 'assignment', want]], at);
      assert.deepEqual([full(ivo), call(ivo, 'instance_role_list').ok], [want === null, true], at);
      const wrote = log(anna).slice(0, log(anna).length - seen);
      assert.deepEqual(wrote.flatMap((c) => (c.before === null ? [] : [c.before.home])).sort(), want === null ? ['assignment'] : ['admins', 'assignment'], `${at}: ${JSON.stringify(wrote)}`);
      assert.equal(r.replaced, want === null ? row : `admins:${mail('ivo')}`, at);
      // Said again, it is the entry in force: nothing is written.
      const settled = [entries(anna), log(anna)];
      assert.equal(assign(anna, ADMIN, mail('ivo'), want === null ? {} : { until: want }).changed, false, at);
      assert.deepEqual([entries(anna), log(anna)], settled, at);
    }
  }
});

test('L1: an unassign takes the entry its id names, in either order, and the other half is its own to take', () => {
  for (const first of /** @type {const} */ (['row', 'line'])) {
    for (const order of ['line', 'row']) {
      const { anna, ivo, until, row } = bothHomes(first);
      const line = `admins:${mail('ivo')}`;
      const [one, two] = order === 'line' ? [line, row] : [row, line];
      assert.equal(unassign(anna, one).ok, true, `${first} ${order}`);
      assert.deepEqual(of(anna, 'ivo'), order === 'line' ? [['assignment', until]] : [['admins', null]]);
      assert.equal(full(ivo), order === 'row');
      assert.equal(unassign(anna, two).ok, true, `${first} ${order}`);
      assert.deepEqual(of(anna, 'ivo'), []);
      refused(ivo, 'instance_role_list', {}, NONE);
    }
  }
});

test('L1: nobody settles its own two halves, and the last admin rule judges the settled state', () => {
  const { anna, beat, ivo } = bothHomes('row');
  refused(ivo, 'instance_role_assign', { roleId: ADMIN, match: { by: 'email', value: mail('ivo') } }, { error: 'self_bound' });
  for (const name of ['anna', 'beat']) assert.equal(unassign(name === 'anna' ? beat : ivo, `admins:${mail(name)}`).ok, true);
  assert.equal(full(anna), false);
  refused(ivo, 'instance_role_unassign', { assignmentId: `admins:${mail('ivo')}` }, { error: 'last_instance_admin' });
});

// --- L2: an agent is no peer (lane I72) ------------------------------------------------------------------------------

test('L2: under close an agent ends with the admin who named it, by every route; under keep, and for others, it stays', () => {
  // Mutants: count table entries only; ask role and until without the kind; compare the giver of the line, not of the kind.
  for (const [value, route] of [['keep', 'role'], ['close', 'role'], ['close', 'settings'], ['close', 'date']]) {
    const { host, ws, anna, beat, bot } = rolesWorld();
    const bot2 = seat(host, host, ws, mail('bot2'), 'agent', 'bookkeeper');
    if (value === 'close') assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
    assert.equal(set(anna, ADMINS, [mail('anna'), mail('beat'), mail('bot2')]).ok, true);
    assert.equal(set(beat, ADMINS, [mail('anna'), mail('beat'), mail('bot2'), mail('bot'), mail('ivo')]).ok, true);
    const without = [mail('anna'), mail('bot2'), mail('bot'), mail('ivo')];
    const r = route === 'role' ? unassign(anna, `admins:${mail('beat')}`) : route === 'date' ? assign(anna, ADMIN, mail('beat'), { until: day(3) }) : set(anna, ADMINS, without);
    assert.equal(r.ok, true, JSON.stringify(r));
    const listed = must(anna, 'instance_settings_get', { key: ADMINS }).setting.value;
    const at = `${value} ${route}`;
    assert.deepEqual(listed, value === 'keep' ? without : [mail('anna'), mail('bot2'), mail('ivo')], `${at}: ivo is a peer, bot2 is anna's`);
    assert.deepEqual([call(bot, 'instance_role_list').ok, call(bot2, 'instance_role_list').ok], [value === 'keep', true], at);
    assert.deepEqual(r.closedGiven, value === 'keep' ? undefined : [`admins:${mail('bot')}`], at);
    if (route === 'settings') assert.deepEqual(r.value, listed, 'the answer names the list as it stands');
    if (value === 'keep') assert.equal(entries(anna).find((e) => e.value === mail('bot')).grantorGone, true);
    else {
      const row = log(anna).find((c) => c.kind === 'unassign' && c.before.value === mail('bot'));
      assert.deepEqual([row.reason, row.before.kind, row.before.assignedBy], ['vergeben von Beat', 'agent', beat.actor], at);
      assert.deepEqual(must(anna, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, [mail('bot2')], 'the agent that stays is still named as one');
    }
  }
});

test('L2: the giver of an agent is the person who named it as an agent, not the one who once wrote the address', () => {
  const { host, ws, anna, beat, bot } = rolesWorld();
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  // Taken off, planted as a line that means a person (what an address nobody held yet looks like), then named by beat.
  const list = [mail('anna'), mail('beat'), mail('bot')];
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(JSON.stringify(list), ADMINS);
  host.store.db
    .prepare("INSERT INTO instance_setting_change (id, key, kind, new_value_json, actor, admin_by, agents_json, at) VALUES ('ichg_p', ?, 'set', ?, ?, 'instance_admins', '[]', '2026-08-01')")
    .run(ADMINS, JSON.stringify(list), anna.actor);
  assert.equal(entries(anna).find((e) => e.value === mail('bot')).void, 'agent_seat');
  assert.equal(set(beat, ADMINS, list).changed, true);
  assert.equal(entries(anna).find((e) => e.value === mail('bot')).assignedBy, beat.actor);
  assert.deepEqual(unassign(anna, `admins:${mail('beat')}`).closedGiven, [`admins:${mail('bot')}`]);
  assert.equal(call(bot, 'instance_role_list').ok, false);
  assert.equal(must(host, 'list_members', { workspaceId: ws }).ok, true, 'its company seat is not touched');
});

test('L2: a refused removal closes nothing, and the file holder removing everybody leaves no agent reading', () => {
  const { host, anna, beat, bot } = rolesWorld();
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  assert.equal(unassign(anna, `admins:${mail('anna')}`).ok, true);
  assert.equal(set(beat, ADMINS, [mail('beat'), mail('bot')]).ok, true);
  refused(beat, 'instance_role_unassign', { assignmentId: `admins:${mail('beat')}` }, { error: 'last_instance_admin' });
  assert.equal(call(bot, 'instance_role_list').ok, true);
  const r = unassign(host, `admins:${mail('beat')}`);
  assert.deepEqual([r.ok, r.closedGiven], [true, [`admins:${mail('bot')}`]]);
  assert.deepEqual(must(host, 'instance_settings_get', { key: ADMINS }).setting.value, []);
});

test('L2: an agent entry in the role table (what R3 will write) is no peer either, open-ended or not', () => {
  // Mutant: call every open-ended built-in entry a peer, whatever its kind.
  const { host, anna, beat, bot } = rolesWorld();
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  plantEntry(host, { id: 'p-agent', roleId: ADMIN, by: 'email', value: mail('bot'), kind: 'agent', assignedBy: beat.actor });
  assert.equal(call(bot, 'instance_role_list').ok, true);
  assert.deepEqual(unassign(anna, `admins:${mail('beat')}`).closedGiven, ['p-agent']);
  assert.equal(call(bot, 'instance_role_list').ok, false);
});

// --- L3: a field the verb does not know --------------------------------------------------------------------------------

/** One valid input per write verb of the table, for a world with the role `id` and the entry `row`. */
const inputs = (/** @type {string} */ id, /** @type {string} */ row) =>
  /** @type {Record<string, Record<string, unknown>>} */ ({
    instance_settings_set: { key: 'instance.require_reason', value: 'optional' },
    instance_settings_reset: { key: 'instance.require_reason' },
    instance_role_define: { roleId: id, name: 'Betrieb', rights: ['operations_read'] },
    instance_role_assign: { roleId: id, match: { by: 'email', value: mail('support') } },
    instance_role_unassign: { assignmentId: row },
    instance_role_retire: { roleId: id },
  });

test('L3: every instance write refuses a field it does not know, at any depth, and writes nothing', () => {
  // Mutants: check the top level only; check one verb only; warn instead of refusing.
  const { anna, ivo } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const row = assign(anna, id, mail('ivo')).assignmentId;
  const valid = inputs(id, row);
  assert.deepEqual(Object.keys(valid).sort(), Object.entries(INSTANCE_VERBS).filter(([, r]) => r.access === 'write').map(([v]) => v).sort(), 'every write is asked');
  for (const [verb, input] of Object.entries(valid)) {
    refused(anna, verb, { ...input, reasn: 'Tippfehler' }, { error: 'invalid_input', field: 'reasn', reason: 'unknown_field', didYouMean: 'reason' });
    assert.equal(handleRest(verb, { ...input, extra: 1, idempotencyKey: k() }, anna).body.error, 'invalid_input', verb);
    // The door answers first: a caller without the right learns nothing about its own mistake.
    if (verb !== 'instance_role_unassign') refused(ivo, verb, { ...input, extra: 1 }, FULL);
  }
  const who = { roleId: ADMIN, match: { by: 'email', value: mail('support') } };
  refused(anna, 'instance_role_assign', { ...who, match: { ...who.match, until: day(5) } }, { error: 'invalid_input', field: 'match.until' });
  refused(anna, 'instance_role_assign', { ...who, untill: day(5) }, { error: 'invalid_input', field: 'untill', didYouMean: 'until' });
  refused(anna, 'instance_role_assign', { ...who, Until: day(5) }, { error: 'invalid_input', field: 'Until', didYouMean: 'until' });
  refused(anna, 'instance_role_assign', { ...who, match: { ...who.match, kind: 'agent' } }, { error: 'invalid_input', field: 'match.kind' });
});

test('L3: the key is not spent by the refusal, and what the transport adds keeps working', () => {
  const { anna } = rolesWorld();
  const idempotencyKey = k();
  const input = { roleId: ADMIN, match: { by: 'email', value: mail('support') }, idempotencyKey };
  assert.equal(call(anna, 'instance_role_assign', { ...input, untill: day(5) }).ok, false);
  assert.equal(call(anna, 'instance_role_assign', { ...input, until: day(5) }).ok, true, 'the corrected call under the same key');
  // A company is no such field here (round 2, R2-L2): the write counts for every one.
  const extra = { agentReason: 'weil', until: undefined, reason: undefined };
  assert.equal(call(anna, 'instance_role_define', { name: 'A', rights: ['roles_read'], ...extra, idempotencyKey: k() }).ok, true);
  assert.equal(handleRest('instance_role_define', { name: 'B', rights: ['roles_read'], ...extra, idempotencyKey: k() }, anna).body.ok, true);
  assert.equal(runGoverned(anna, /** @type {any} */ (getAction('instance_role_define')), { name: 'C', rights: ['roles_read'], ...extra, idempotencyKey: k() }).ok, true);
});

test('L3: undeclaredField walks objects and lists by the schema, and names no field it cannot judge', () => {
  const schema = { type: 'object', properties: { a: { type: 'object' }, list: { type: 'array', items: { type: 'object', properties: { x: {} } } } } };
  assert.equal(undeclaredField(schema, { a: { anything: 1 }, list: [{ x: 1 }], workspaceId: 'w' }), null);
  assert.equal(undeclaredField(schema, { list: [{ x: 1 }, { x: 1, workspaceId: 'w' }] })?.field, 'list[1].workspaceId');
  assert.equal(undeclaredField(schema, { constructor: 1 })?.field, 'constructor');
  assert.equal(undeclaredField(schema, JSON.parse('{"__proto__": {"until": "x"}}'))?.field, '__proto__');
});

// --- L4: what nobody sees ----------------------------------------------------------------------------------------------

/** Zero width space, word joiner, Hangul filler, BOM, soft hyphen, variation selector, right-to-left mark, tag. */
const UNSEEN = ['\u200B', '\u2060', '\u3164', '\uFEFF', '\u00AD', '\uFE0F', '\u200F', '\u{E0061}'];

test('L4: a reason of only invisible characters is no reason, on every kind of write', () => {
  const { anna } = rolesWorld();
  const seen = must(anna, 'instance_role_define', { name: 'Vorher', rights: ['roles_read'], reason: ' \u200B ', idempotencyKey: k() });
  assert.equal(log(anna, seen.roleId)[0].reason, null, 'recorded as none');
  assert.equal(set(anna, 'instance.require_reason', 'all').ok, true);
  for (const c of [...UNSEEN, UNSEEN.join(''), ` ${UNSEEN[0]}\t`, '\u0001', '']) {
    refused(anna, 'instance_role_define', { name: 'X', rights: ['roles_read'], reason: c }, { error: 'reason_required' });
    refused(anna, 'instance_settings_set', { key: 'instance.unassign_given', value: 'close', reason: c }, { error: 'reason_required' });
  }
  const r = must(anna, 'instance_role_define', { name: 'X', rights: ['roles_read'], reason: ' Ferien\u200Bablösung ', idempotencyKey: k() });
  assert.equal(log(anna, r.roleId)[0].reason, 'Ferien\u200Bablösung', 'a reason somebody can read is kept as it was typed');
});

test('L4: a role name nobody can read is none, and one that reads like another is taken', () => {
  const { anna } = rolesWorld();
  const id = role(anna, 'Betrieb Süd', ['operations_read']);
  const taken = { error: 'invalid_input', field: 'name', reason: 'taken' };
  for (const c of UNSEEN) {
    refused(anna, 'instance_role_define', { name: c, rights: ['roles_read'] }, { error: 'invalid_input', field: 'name' });
    refused(anna, 'instance_role_define', { name: `Instanz-${c}Admin${c}`, rights: ['roles_read'] }, taken);
    refused(anna, 'instance_role_define', { name: `${c}betrieb ${c} Süd`, rights: ['roles_read'] }, taken);
  }
  refused(anna, 'instance_role_define', { name: 'Betrieb\u00A0Su\u034F\u0308d', rights: ['roles_read'] }, taken);
  for (const name of ['\u202Enegart', 'A\u2067B', 'Betrieb\nNord', 'Betrieb\tNord', 'A\u2028B']) {
    refused(anna, 'instance_role_define', { name, rights: ['roles_read'] }, { error: 'invalid_input', field: 'name', reason: 'invisible_character' });
  }
  for (const name of ['Team \u{1F469}\u200D\u{1F4BC}', '\u05D0\u05D1\u200F (1)', 'Bu\u0308ro']) role(anna, name, ['roles_read']);
  const other = role(anna, 'Betrieb Nord', ['operations_read']);
  refused(anna, 'instance_role_define', { roleId: other, name: 'Betrieb Süd\u200B', rights: ['operations_read'] }, taken);
  assert.equal(call(anna, 'instance_role_define', { roleId: id, name: 'Betrieb Süd', rights: ['operations_read'], idempotencyKey: k() }).changed, false, 'its own name is not taken');
});

test('L4: an address holding an invisible character is refused on both routes and the shell, never changed', () => {
  // Mutant: look after the trim -> U+FEFF at an end is dropped in silence.
  const { host, anna } = rolesWorld();
  for (const c of UNSEEN) {
    for (const value of [`neu${c}@muster.example`, `${c}neu@muster.example`, `neu@muster.example${c}`]) {
      refused(anna, 'instance_role_assign', { roleId: ADMIN, match: { by: 'email', value } }, { error: 'invalid_input', field: 'match.value', reason: 'invisible_character' });
      refused(anna, 'instance_settings_set', { key: ADMINS, value: [mail('anna'), value] }, { error: 'invalid_setting_value', reason: 'invisible_character', index: 1 });
      const state = instanceState(host);
      assert.equal(runInstanceCli(['set', ADMINS, `${mail('anna')}, ${value}`], withoutHostGrant(host)).code, 1);
      assert.equal(instanceState(host), state);
    }
  }
  assert.deepEqual(set(anna, ADMINS, [mail('anna'), `  Neu@Muster.example\n`]).value, [mail('anna'), mail('neu')], 'white space around an address is trimmed as before');
});

test('L4: a list an older TILL stored with such an address stays in force: the check judges a write, never the book', () => {
  // Mutant: put the check into the schema of the key -> the stored list is void and every admin is locked out.
  const { host, anna, beat } = rolesWorld();
  const odd = 'neu\u200B@muster.example';
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(JSON.stringify([mail('anna'), mail('beat'), odd]), ADMINS);
  assert.deepEqual([full(anna), full(beat)], [true, true]);
  assert.equal(assign(anna, ADMIN, mail('ivo')).ok, true, 'another line can still be added');
  assert.equal(full(served(host, mail('ivo'))), true);
  assert.equal(unassign(anna, `admins:${odd}`).ok, true, 'and the odd one taken away by its id');
});

test('L4: the helper judges by property: seen text is untouched, white space is one space', () => {
  assert.equal(visibleText('  Müller\u200B \t\n Söhne\u0000 '), 'Müller Söhne');
  for (const s of ['Müller', 'a b', 'a\tb', '日本', '👍', 'é']) assert.equal(hasInvisible(s), false, s);
  for (const c of [...UNSEEN, '\u0000', '\u0085']) assert.equal(hasInvisible(`a${c}b`), true, c.codePointAt(0)?.toString(16));
});
