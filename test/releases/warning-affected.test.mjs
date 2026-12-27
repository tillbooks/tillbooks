// @ts-check
/**
 * O01 §2d, the pick of 25.12.2026: how grave a warning is, whether it touches THIS company, who may read the records it
 * found, and what TILL says after the update. Nothing leaves: npm is an injected recorder. Every text, name and address
 * is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VERSION_LIST_URL, channelOf, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { splitWarningMark, warningFor } from '../../dist/core/releases/versionWarning.js';
import { WARNING_CHECKS, shownWarningOf, warningAftermath } from '../../dist/core/releases/warningChecks.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const TEXT = 'Beispiel: Regeln von anderen Personen lesen zu viel. Schalte sie aus, bis die nächste Version da ist.';
const OLD = '0.9.0';

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-affected-'));
  /** @type {{ calls: string[], warned: Record<string, string> }} */
  const npm = { calls: [], warned: {} };
  const releaseFeed = {
    async getJson(/** @type {string} */ url) {
      npm.calls.push(url);
      if (url !== VERSION_LIST_URL) return { till: { bookGeneration: 1 } };
      const versions = Object.fromEntries([TILL_PACKAGE_VERSION, ...Object.keys(npm.warned)].map((v) => [v, { version: v, ...(v in npm.warned ? { deprecated: npm.warned[v] } : {}) }]));
      return { 'dist-tags': { [channelOf(TILL_PACKAGE_VERSION)]: TILL_PACKAGE_VERSION }, versions };
    },
  };
  /** @type {any} */
  const deps = { ...freshDeps(T0), supportDir: dir, releaseFeed, actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps);
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const run = (name, input = {}, actor = 'studio') => /** @type {any} */ (getAction(name)?.run({ ...deps, actor }, { workspaceId, ...input }));
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const must = (name, input = {}, actor = 'studio') => {
    const r = run(name, input, actor);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  let n = 0;
  let rules = 0;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => must('settings_set', { key, value, reason: 'Test', idempotencyKey: `${key}-${(n += 1)}` });
  set('releases.update_check', 'on');
  return {
    dir, deps, npm, workspaceId, run, must, set,
    warn: (/** @type {string} */ text) => { npm.warned = { [TILL_PACKAGE_VERSION]: text }; writeUpdateCache(dir, { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: TILL_PACKAGE_VERSION, bookGeneration: null, securityVersion: null, warnings: npm.warned, warningsCheckedAt: T0 }); },
    status: (actor = 'studio') => must('get_update_status', {}, actor),
    /** Past the flip: `agent` holds `role`, and a second person has accepted an invitation. */
    people: (/** @type {string} */ role) => {
      const invited = must('invite_member', { email: 'lea.muster@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'inv-1' });
      must('accept_invite', { token: invited.token }, 'person:lea');
      const seat = must('list_members').members.find((/** @type {any} */ m) => m.actorId === 'agent');
      must('set_role', { memberId: seat.memberId, role });
    },
    /** A rule `actor` wrote; a person switches it on (a rule an agent writes starts switched off). */
    rule: (/** @type {string} */ name, /** @type {string} */ actor, /** @type {string} */ key) => {
      const amount = 2500 + 100 * (rules += 1);
      const template = { date: '2026-03-01', source: 'manual', lines: [{ account: accId('6500'), debit: amount }, { account: accId('1000'), credit: amount }] };
      const ruleId = must('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: 'post_entry', inputTemplate: template }, idempotencyKey: key }, actor).rule.ruleId;
      run('enable_automation_rule', { ruleId });
      assert.equal(deps.store.db.prepare('SELECT enabled FROM automation_rule WHERE id = ?').get(ruleId).enabled, 1, 'the rule runs');
      return ruleId;
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the mark at the end of a text: level and check are read, cut from the words, and nothing in it can take a red back', () => {
  const plain = { security: false, fix: null };
  assert.deepEqual(splitWarningMark(`${TEXT} [till level=red check=rules_by_others]`), { text: TEXT, level: 'red', check: 'rules_by_others', ...plain });
  assert.deepEqual(splitWarningMark(TEXT), { text: TEXT, level: 'amber', check: null, ...plain });
  assert.deepEqual(splitWarningMark(`${TEXT} [TILL check=several_people]`), { text: TEXT, level: 'amber', check: 'several_people', ...plain });
  assert.equal(splitWarningMark(`${TEXT} [till level=purple]`).level, 'amber', 'an unknown level is amber');
  assert.deepEqual(splitWarningMark(`${TEXT} [till level=red level=amber check=a check=b]`), { text: TEXT, level: 'red', check: 'a', ...plain });
  // A mark is only a mark at the very end; anything else stays text a person reads.
  assert.equal(splitWarningMark(`[till level=red] ${TEXT}`).text, `[till level=red] ${TEXT}`);
  assert.equal(splitWarningMark('[till level=red]').text, '[till level=red]', 'a text that is only a mark stays readable');
  assert.equal(splitWarningMark(`${TEXT} [till check=../../etc]`).text, `${TEXT} [till check=../../etc]`, 'a value with other characters is no mark');
  const a = warningFor({ '1.0.0': `${TEXT} [till level=red]` }, '1.0.0');
  const b = warningFor({ '1.0.0': `${TEXT} [till level=amber]` }, '1.0.0');
  assert.notEqual(a?.id, b?.id, 'a changed mark is a changed warning: it is unread again');
});

test('no condition, or one this TILL does not carry: cannot tell, never «not affected», and the agent still hears of it', () => {
  const w = world();
  try {
    for (const text of [TEXT, `${TEXT} [till check=something_from_the_future]`]) {
      w.warn(text);
      const r = w.status();
      assert.deepEqual([r.warning.text, r.warning.affected, r.warning.count, r.warning.records, r.warning.level], [TEXT, 'unknown', null, null, 'amber']);
      assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.affected, 'unknown');
    }
    assert.equal(w.status().warning.check, 'something_from_the_future', 'the name the publisher gave is passed on');
  } finally { w.done(); }
});

test('rules_by_others: a book with one seat is not touched; a rule a non-owner set up is, and switching it off ends it', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till level=red check=rules_by_others]`);
    w.rule('Eigene Regel', 'studio', 'r-own-0');
    assert.deepEqual([w.status().warning.affected, w.status().warning.count], ['no', 0], 'nobody was invited: there is no somebody else');
    assert.equal('tillWarning' in w.run('workspace_brief', {}, 'agent'), false, 'not affected: the agent is told nothing');

    // The agent writes a rule while it sits in the owner's seat; then people are invited and its seat is narrowed.
    const ruleId = w.rule('Mahnungen vorbereiten', 'agent', 'r-other');
    assert.equal(w.status().warning.affected, 'no', 'still one seat');
    w.people('bookkeeper');
    const r = w.status();
    assert.deepEqual([r.warning.affected, r.warning.level, r.warning.count, r.warning.withheld], ['yes', 'red', 1, null]);
    // The pick of 26.12.2026: this condition names no record a person knows, so no row, no rule and no person travels.
    assert.deepEqual([r.warning.records, r.warning.hit, r.warning.todo, 'rows' in r.warning, 'rowKind' in r.warning], [[], null, null, false, false]);
    assert.equal(JSON.stringify(r.warning).includes('Mahnungen vorbereiten') || JSON.stringify(r.warning).includes(ruleId), false, 'no rule is named, also to who may list rules');
    assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.affected, 'yes');

    w.must('disable_automation_rule', { ruleId });
    assert.deepEqual([w.status().warning.affected, w.status().warning.count], ['no', 0]);
  } finally { w.done(); }
});

test('who reads what: everybody learns that the company is touched; the rules only who may list rules', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till check=rules_by_others]`);
    w.rule('Spesen verbuchen', 'agent', 'r-1');
    w.people('bookkeeper');
    // A role without the right to read rules: built here from `viewer`'s place in the product, by taking the right away.
    const role = w.must('define_role', { name: 'Ohne Regeln', capabilities: ['read_books', 'read_master_data'], idempotencyKey: 'role-1' });
    const seat = w.must('list_members').members.find((/** @type {any} */ m) => m.actorId === 'person:lea');
    w.must('set_role', { memberId: seat.memberId, role: role.role?.id ?? role.roleId });
    assert.equal(w.run('list_automation_rules', {}, 'person:lea').ok, false, 'this person cannot list rules');
    const r = w.status('person:lea');
    assert.deepEqual([r.warning.affected, r.warning.count, r.warning.records, r.warning.withheld], ['yes', null, null, 'read_automations']);
    assert.equal(JSON.stringify(r).includes('Spesen verbuchen'), false, 'no rule name reaches a person who cannot list rules');
  } finally { w.done(); }
});

test('§H-TENANT: another company\'s rules and people never count', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till check=rules_by_others]`);
    w.rule('Mahnungen vorbereiten', 'agent', 'r-t');
    w.people('bookkeeper');
    const { workspaceId: other } = mintWorkspace(w.deps, 'Beispiel AG', 'ws-other');
    assert.equal(w.run('settings_set', { workspaceId: other, key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 'o-1' }).ok, true);
    const there = w.must('get_update_status', { workspaceId: other });
    assert.deepEqual([there.warning.affected, there.warning.count], ['no', 0]);
    w.warn(`${TEXT} [till check=several_people]`);
    assert.equal(w.must('get_update_status', { workspaceId: other }).warning.affected, 'no');
    assert.equal(w.status().warning.affected, 'yes');
  } finally { w.done(); }
});

test('several_people and vat_method_changed_in_year answer from the book, and a check reads only', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till check=several_people]`);
    assert.equal(w.status().warning.affected, 'no');
    w.warn(`${TEXT} [till check=vat_method_changed_in_year]`);
    assert.deepEqual([w.status().warning.affected, w.status().warning.count], ['no', 0]);
    // A correction of the method on record, as `vat_configure` keeps it (the row is written here: the test is about the read).
    w.deps.store.db
      .prepare(`INSERT INTO vat_method_correction (id, workspace_id, counts_from, from_method, from_timing, to_method, to_timing, reason, replaced_json, idempotency_key, actor, recorded_at)
                VALUES ('vmc-1', ?, '2026-01-01', 'effektiv', 'soll', 'saldo', 'soll', 'Beispiel', '{}', 'vmc-1', 'studio', '2026-12-14T09:00:00.000Z')`)
      .run(w.workspaceId);
    const before = w.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
    const r = w.status();
    assert.deepEqual([r.warning.affected, r.warning.count], ['yes', 1]);
    assert.deepEqual(r.warning.records, [], 'a method change is no record a person opens: no row');
    assert.equal(JSON.stringify(r.warning).includes('vmc-1'), false);
    assert.equal(w.deps.store.db.prepare('SELECT total_changes() AS n').get().n, before, 'looking writes nothing');
    assert.deepEqual(w.npm.calls, [], 'and asks nothing outside');
    w.people('bookkeeper');
    w.warn(`${TEXT} [till check=several_people]`);
    assert.deepEqual([w.status().warning.affected, w.status().warning.records], ['yes', []]);
    assert.equal(JSON.stringify(w.status().warning).includes('lea'), false, 'no person is named');
    assert.deepEqual([...WARNING_CHECKS].sort(), ['rules_by_others', 'several_people', 'vat_method_changed_in_year', 'vat_returns']);
  } finally { w.done(); }
});

test('releases.warnings_unaffected: off by default and for a person only; on, the agent hears of a warning that does not touch the company too', () => {
  const w = world();
  try {
    const def = settingDef('releases.warnings_unaffected');
    assert.deepEqual([def?.default, def?.humanOnly], ['off', true]);
    w.warn(`${TEXT} [till check=rules_by_others]`);
    assert.equal(w.status().warningsUnaffected, 'off');
    assert.equal('tillWarning' in w.run('workspace_brief', {}, 'agent'), false);
    assert.equal(w.run('settings_set', { key: 'releases.warnings_unaffected', value: 'on', reason: 'Test', idempotencyKey: 'a-1' }, 'agent').ok, false, 'an agent does not set it');
    w.set('releases.warnings_unaffected', 'on');
    assert.equal(w.status().warningsUnaffected, 'on');
    assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.affected, 'no');
  } finally { w.done(); }
});

test('after the update: «fixed» when a newer version runs unwarned, «no longer» when the condition stopped holding, silence otherwise', () => {
  const newerThan = (/** @type {string} */ a, /** @type {string} */ b) => a > b;
  const id = 'a'.repeat(16);
  assert.deepEqual(shownWarningOf(`1.0.0 ${id}`), { version: '1.0.0', id });
  for (const bad of ['', null, undefined, '1.0.0', `1.0.0 ${id} x`, `1.0.0 ${'g'.repeat(16)}`]) assert.equal(shownWarningOf(bad), null);
  const base = { shown: `1.0.0 ${id}`, installed: '1.0.1', warning: null, looked: true, newerThan };
  assert.deepEqual(warningAftermath(base), { state: 'fixed', version: '1.0.0', installed: '1.0.1' });
  assert.equal(warningAftermath({ ...base, looked: false }), null, 'nobody looked: a missing warning says nothing');
  assert.equal(warningAftermath({ ...base, installed: '1.0.0' }), null, 'the warning was taken back: nothing to say');
  assert.equal(warningAftermath({ ...base, installed: '0.9.9' }), null, 'an older version is no repair');
  assert.equal(warningAftermath({ ...base, shown: '' }), null);
  assert.deepEqual(warningAftermath({ ...base, installed: '1.0.0', warning: { id, affected: 'no' } }), { state: 'no_longer', version: '1.0.0', installed: '1.0.0' });
  assert.equal(warningAftermath({ ...base, installed: '1.0.0', warning: { id, affected: 'unknown' } }), null, 'cannot tell is not «no longer»');
  assert.equal(warningAftermath({ ...base, installed: '1.0.0', warning: { id: 'b'.repeat(16), affected: 'no' } }), null, 'another warning is not this one');

  const w = world();
  try {
    // The person was shown a warning about an older version; the one that runs has none.
    w.npm.warned = { [OLD]: TEXT };
    writeUpdateCache(w.dir, { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: TILL_PACKAGE_VERSION, bookGeneration: null, securityVersion: null, warnings: w.npm.warned, warningsCheckedAt: T0 });
    assert.equal(w.status().aftermath, null);
    w.must('prefs_set', { key: 'releases.shown_warning', value: `${OLD} ${warningFor(w.npm.warned, OLD)?.id}` });
    assert.deepEqual(w.status().aftermath, { state: 'fixed', version: OLD, installed: TILL_PACKAGE_VERSION, repaired: { sentence: TEXT, security: false, records: null, after: null, withheld: null } });
    assert.equal(w.status('agent').aftermath, null, 'it is the person\'s own: another seat was shown nothing');
    assert.equal(w.run('prefs_set', { key: 'releases.shown_warning', value: `${OLD} ${id}`, forPerson: 'studio' }, 'agent').ok, false, 'an agent never writes it for a person');
    w.set('releases.warnings', 'off');
    assert.equal(w.status().aftermath, null, 'warnings off: nothing is said about an earlier one either');
  } finally { w.done(); }
});

/*
 * Added after the critic of 26.12.2026 (round 1), who took each guard out of a copy and found these tests still green:
 * the workspace filter of the rules and of the VAT corrections, the right each condition names, and a failed read.
 * Each test below fails when its guard is taken out.
 */

/** A second company in the same file, past the flip, with a rule its narrowed agent seat wrote and a VAT correction. */
function otherCompany(/** @type {ReturnType<typeof world>} */ w) {
  const { workspaceId: other, accId } = mintWorkspace(w.deps, 'Beispiel AG', 'ws-other');
  /** @param {string} name @param {Record<string, unknown>} input @param {string} [actor] */
  const must = (name, input, actor = 'studio') => w.must(name, { workspaceId: other, ...input }, actor);
  must('settings_set', { key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 'o-1' });
  const template = { date: '2026-03-01', source: 'manual', lines: [{ account: accId('6500'), debit: 9900 }, { account: accId('1000'), credit: 9900 }] };
  const ruleId = must('create_automation_rule', { name: 'Fremde Regel', trigger: { event: 'contact.created' }, action: { tool: 'post_entry', inputTemplate: template }, idempotencyKey: 'o-rule' }, 'agent').rule.ruleId;
  w.run('enable_automation_rule', { workspaceId: other, ruleId });
  const invited = must('invite_member', { email: 'noah.beispiel@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'o-inv' });
  must('accept_invite', { token: invited.token }, 'person:noah');
  const seat = must('list_members', {}).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  must('set_role', { memberId: seat.memberId, role: 'bookkeeper' });
  w.deps.store.db
    .prepare(`INSERT INTO vat_method_correction (id, workspace_id, counts_from, from_method, from_timing, to_method, to_timing, reason, replaced_json, idempotency_key, actor, recorded_at)
              VALUES ('vmc-other', ?, '2026-01-01', 'effektiv', 'soll', 'saldo', 'soll', 'Beispiel', '{}', 'vmc-other', 'studio', '2026-12-14T09:00:00.000Z')`)
    .run(other);
  return { other, ruleId };
}

test('§H-TENANT, each condition: what another company holds (a rule by somebody else, a VAT correction) never counts here', () => {
  const w = world();
  try {
    // This company is past the flip too, with only the owner's own rule: its queries run, and must find nothing.
    w.rule('Eigene Regel', 'studio', 'r-own');
    w.people('bookkeeper');
    const { other, ruleId } = otherCompany(w);

    w.warn(`${TEXT} [till check=rules_by_others]`);
    const there = w.must('get_update_status', { workspaceId: other });
    assert.equal(typeof ruleId, 'string');
    assert.deepEqual([there.warning.affected, there.warning.count], ['yes', 1], 'the other company is touched: the fixture bites');
    const here = w.status();
    assert.deepEqual([here.warning.affected, here.warning.count, here.warning.records], ['no', 0, []], 'its rule does not count here');

    w.warn(`${TEXT} [till check=vat_method_changed_in_year]`);
    assert.deepEqual([w.must('get_update_status', { workspaceId: other }).warning.affected, w.must('get_update_status', { workspaceId: other }).warning.count], ['yes', 1]);
    assert.deepEqual([w.status().warning.affected, w.status().warning.count, w.status().warning.records], ['no', 0, []], 'its VAT correction does not count here');
  } finally { w.done(); }
});

test('each condition names its own right: without it no number and no record, with exactly it the number', () => {
  const w = world();
  try {
    w.rule('Spesen verbuchen', 'agent', 'r-1');
    w.people('bookkeeper');
    w.deps.store.db
      .prepare(`INSERT INTO vat_method_correction (id, workspace_id, counts_from, from_method, from_timing, to_method, to_timing, reason, replaced_json, idempotency_key, actor, recorded_at)
                VALUES ('vmc-1', ?, '2026-01-01', 'effektiv', 'soll', 'saldo', 'soll', 'Beispiel', '{}', 'vmc-1', 'studio', '2026-12-14T09:00:00.000Z')`)
      .run(w.workspaceId);
    const seat = w.must('list_members').members.find((/** @type {any} */ m) => m.actorId === 'person:lea');
    let n = 0;
    const as = (/** @type {string[]} */ capabilities) => {
      const role = w.must('define_role', { name: `Rolle ${(n += 1)}`, capabilities, idempotencyKey: `role-n-${n}` });
      w.must('set_role', { memberId: seat.memberId, role: role.role?.id ?? role.roleId });
    };
    const NEEDS = /** @type {const} */ ([
      ['rules_by_others', 'read_automations', 'Spesen verbuchen'],
      ['vat_method_changed_in_year', 'read_vat', 'vmc-1'],
      ['several_people', 'read_members', seat.memberId],
    ]);
    for (const [check, right, secret] of NEEDS) {
      w.warn(`${TEXT} [till check=${check}]`);
      // Every OTHER right of the three, and the books: none of them opens this condition's records.
      as(['read_books', 'read_master_data', ...NEEDS.map((x) => x[1]).filter((r) => r !== right)]);
      const without = w.status('person:lea');
      assert.deepEqual([without.warning.affected, without.warning.count, without.warning.records, without.warning.hit, without.warning.todo, without.warning.withheld], ['yes', null, null, null, null, right], check);
      assert.equal(JSON.stringify(without).includes(secret), false, `${check}: a record reached a person without ${right}`);
      const brief = w.run('workspace_brief', {}, 'person:lea');
      assert.equal(JSON.stringify(brief).includes(secret), false, `${check}: a record reached workspace_brief without ${right}`);
      as(['read_books', 'read_master_data', right]);
      const withIt = w.status('person:lea');
      assert.deepEqual([withIt.warning.affected, withIt.warning.withheld, withIt.warning.count >= 1, withIt.warning.records], ['yes', null, true, []], check);
      // The pick of 26.12.2026: these three name no record at all, so the rule, the correction and the member stay unnamed.
      assert.equal(JSON.stringify(withIt.warning).includes(secret), false, `${check}: nothing is named, with ${right} too`);
    }
  } finally { w.done(); }
});

test('a read that fails is «cannot tell», never «not affected»: the warning stays, for a person and for an agent', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till level=red check=vat_method_changed_in_year]`);
    assert.equal(w.status().warning.affected, 'no');
    w.deps.store.db.exec('ALTER TABLE vat_method_correction RENAME TO vat_method_correction_gone');
    const r = w.status();
    assert.deepEqual([r.warning.affected, r.warning.count, r.warning.records, r.warning.level], ['unknown', null, null, 'red']);
    assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.affected, 'unknown', 'the agent still hears of it');
    w.must('prefs_set', { key: 'releases.shown_warning', value: `${TILL_PACKAGE_VERSION} ${r.warning.id}` });
    assert.equal(w.status().aftermath, null, 'and nothing says the problem is gone');
  } finally { w.done(); }
});

test('the turn of the year: a VAT correction of December still counts on 1 January, and is gone a year later', () => {
  const w = world();
  try {
    w.warn(`${TEXT} [till check=vat_method_changed_in_year]`);
    w.deps.store.db
      .prepare(`INSERT INTO vat_method_correction (id, workspace_id, counts_from, from_method, from_timing, to_method, to_timing, reason, replaced_json, idempotency_key, actor, recorded_at)
                VALUES ('vmc-dec', ?, '2026-01-01', 'effektiv', 'soll', 'saldo', 'soll', 'Beispiel', '{}', 'vmc-dec', 'studio', '2026-12-14T09:00:00.000Z')`)
      .run(w.workspaceId);
    const at = (/** @type {string} */ instant) => /** @type {any} */ (getAction('get_update_status')?.run({ ...w.deps, clock: fixedClock(instant) }, { workspaceId: w.workspaceId })).warning.affected;
    assert.equal(at('2026-12-31T10:00:00.000Z'), 'yes');
    assert.equal(at('2027-01-01T10:00:00.000Z'), 'yes', 'the year before is still being closed');
    assert.equal(at('2027-12-31T10:00:00.000Z'), 'yes');
    assert.equal(at('2028-01-01T10:00:00.000Z'), 'no');
  } finally { w.done(); }
});
