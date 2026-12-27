// @ts-nocheck
/** Critic probes for the screen of option C (G04 item 18), written against 898d2d6e1f by a non-author. A `todo` is a standing finding. SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS, actionInputRequiredGap, getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { reopenBankLine } from '../../dist/core/banking/bankBooking.js';
import { INNER_WRITE_COMPOSITES, SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { AGENT_POWER_LANDING, landAgentPower } from '../../dist/core/settings/agentPowerSettings.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { settingDef, SETTINGS } from '../../dist/core/settings/registry.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { AT, backup, company, copyOf, install, key, member, must, of, RULE } from './restored-powers-support.mjs';
import { at, autopilot, bookAsProposed, debits, decisionOf, ruleWorld } from '../banking/n04-autobook-support.mjs';
import { world } from '../banking/bank-inbox-support.mjs';

const reopen = (c, ids, idempotencyKey = key(), as) => c.run('reopen_restored_agent_powers', { ids, idempotencyKey }, as);
const why = (r) => must(r, 'reopen').items.map((x) => (x.ok ? (x.alreadyOpen ? 'open' : 'ok') : x.refusal.error));
const outcome = (r) => must(r, 'apply').items.map((x) => (x.ok ? x.as : x.refusal.error));
const leave = (c, ids, k = key()) => c.w('leave_restored_agent_powers_off', { ids, idempotencyKey: k }).leftOff;
const QUEUE = 'restored_agent_powers';

/** Rewrites the books of a bundle and its manifest, as somebody with an editor would. */
function edit(bundle, table, change) {
  const file = join(bundle, 'data.sqlite');
  const db = new Database(file);
  for (const o of db.prepare("SELECT type, name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%restored_agent_power%'").all()) db.exec(`DROP TRIGGER "${o.name}"`);
  change(db);
  const rows = db.prepare(`SELECT * FROM "${table}"`).all();
  db.close();
  const m = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const bytes = readFileSync(file);
  m.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  m.tables[table].sha256 = createHash('sha256').update(JSON.stringify(rows.map((r) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]]))))).digest('hex');
  delete m.schemaShape;
  delete m.schemaFingerprint;
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(m, null, 2));
}

/** A rule that a restore had switched off, switched on again by a person, and that has booked one line since. */
function bookedAgain(ordered) {
  const t = ruleWorld();
  at(t, '2026-06-01T08:00:00.000Z');
  for (const id of debits(t, [1000, 1000, 1000])) bookAsProposed(t, id);
  const run = (verb, input = {}) => must(getAction(verb).run({ ...t.deps, actor: 'studio', embedder: true, identitySource: 'local_client' }, { workspaceId: t.workspaceId, idempotencyKey: key(), ...input }), verb);
  must(getAction('grant_rule_autobook').run({ ...t.deps, actor: 'studio', embedder: true, identitySource: 'local_client' }, { workspaceId: t.workspaceId, standardId: t.ruleId, idempotencyKey: key() }), 'grant');
  const had = t.store.db.prepare('SELECT id FROM rule_autobook_grant WHERE workspace_id = ?').pluck().get(t.workspaceId);
  run('revoke_rule_autobook', { standardId: t.ruleId });
  t.store.db.prepare("INSERT INTO restored_agent_power (id, workspace_id, kind, ref, created_at) VALUES ('rap_beispiel', ?, 'autobook', ?, ?)").run(t.workspaceId, had, AT);
  run('switch_on_restored_autobook', { id: 'rap_beispiel' });
  at(t, '2026-06-02T08:00:00.000Z');
  const [line] = debits(t, [1000]);
  autopilot(t).tick();
  const decision = decisionOf(t, line);
  assert.match(String(decision?.channel), /^autobook/, 'the rule booked it alone');
  at(t, '2026-06-03T08:00:00.000Z');
  const steps = {
    revoke: () => run('revoke_rule_autobook', { standardId: t.ruleId }),
    undo: () => must(reopenBankLine(t.ctx, { bankTxnId: line, idempotencyKey: key() }), 'undo'),
    open: () => run('reopen_restored_agent_powers', { ids: ['rap_beispiel'] }),
  };
  const answers = ordered.map((s) => steps[s]());
  const list = run('list_restored_agent_powers').powers.filter((p) => p.kind === 'autobook');
  const earned = getAction('grant_rule_autobook').run({ ...t.deps, actor: 'studio', embedder: true, identitySource: 'local_client' }, { workspaceId: t.workspaceId, standardId: t.ruleId, idempotencyKey: key() });
  return { answers, list, earned };
}

test('S-A control: the booking undone first, then the rule switched off: it does not come back', () => {
  const r = bookedAgain(['undo', 'revoke', 'open']);
  assert.deepEqual([r.list.length, r.earned.error], [0, 'autobook_not_earned']);
});
test('S-A the rule switched off first, then its booking undone: it does not come back either', () => {
  const r = bookedAgain(['revoke', 'undo', 'open']);
  assert.equal(r.earned.error, 'autobook_not_earned');
  assert.equal(r.list.length, 0, JSON.stringify(r.list));
});
test('S-A a rule taken back and opened again leaves the list when its booking is undone', () => {
  const r = bookedAgain(['revoke', 'open', 'undo']);
  assert.equal(r.earned.error, 'autobook_not_earned');
  assert.equal(r.list.length, 0, JSON.stringify(r.list));
});

test('S-M a rule of the list nobody has decided yet leaves it, too, when a booking it had made alone is undone', () => {
  const t = ruleWorld();
  at(t, '2026-06-01T08:00:00.000Z');
  for (const id of debits(t, [1000, 1000, 1000])) bookAsProposed(t, id);
  const run = (verb, input = {}) => must(getAction(verb).run({ ...t.deps, actor: 'studio', embedder: true, identitySource: 'local_client' }, { workspaceId: t.workspaceId, idempotencyKey: key(), ...input }), verb);
  run('grant_rule_autobook', { standardId: t.ruleId });
  const had = t.store.db.prepare('SELECT id FROM rule_autobook_grant WHERE workspace_id = ?').pluck().get(t.workspaceId);
  at(t, '2026-06-02T08:00:00.000Z');
  const [line] = debits(t, [1000]);
  autopilot(t).tick();
  at(t, '2026-06-03T08:00:00.000Z');
  // What the restore does to the grant.
  run('revoke_rule_autobook', { standardId: t.ruleId });
  t.store.db.prepare("INSERT INTO restored_agent_power (id, workspace_id, kind, ref, created_at) VALUES ('rap_beispiel', ?, 'autobook', ?, ?)").run(t.workspaceId, had, AT);
  const listed = () => run('list_restored_agent_powers').powers.length;
  assert.equal(listed(), 1);
  at(t, '2026-06-04T08:00:00.000Z');
  must(reopenBankLine(t.ctx, { bankTxnId: line, idempotencyKey: key() }), 'undo');
  assert.equal(listed(), 0);
  assert.equal(getAction('switch_on_restored_autobook').run({ ...t.deps, actor: 'studio', embedder: true, identitySource: 'local_client' }, { workspaceId: t.workspaceId, id: 'rap_beispiel', idempotencyKey: key() }).ok, false);
});

test('S-B an older reopening that found the row open opens nothing once a person has left it off since', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const { id } = of(c, 'dial');
  assert.deepEqual(why(reopen(c, [id], 'alt')), ['open']);
  leave(c, [id]);
  const before = c.powers().length;
  reopen(c, [id], 'alt');
  assert.equal(c.powers().length, before);
});

test('S-C every value of every setting that may come back: off, on, back, opened again', (t) => {
  const i = install(t);
  const w = company(i);
  const wide = Object.keys(AGENT_POWER_LANDING).flatMap((name) => {
    const def = settingDef(name);
    // The rule of the restore itself would bring them all back in force.
    if (def === undefined || name === RULE) return [];
    const { type, values, min, max } = def.schema;
    const all = type === 'enum' ? values : type === 'boolean' ? [true, false] : type === 'integer' ? [min, max, def.default + 1] : ['bank', ''];
    return [{ name, values: all.filter((v) => v !== undefined && landAgentPower(name, JSON.stringify(v)).off) }];
  });
  let n = 0;
  for (let round = 0; wide.some((s) => s.values.length > round); round += 1) {
    for (const { name, values } of wide) if (values.length > round) w.a.run('settings_set', { key: name, value: values[round], reason: 'Beispiel' });
    const { c } = copyOf(i, w.a);
    const listed = c.powers().filter((p) => p.kind === 'setting');
    leave(c, listed.map((p) => p.id));
    assert.deepEqual(new Set(why(reopen(c, listed.map((p) => p.id)))), new Set(['ok']), `round ${round}`);
    for (const p of c.powers().filter((x) => x.kind === 'setting')) {
      const what = `${p.ref} = ${JSON.stringify(p.was)}`;
      const [x] = must(c.apply([{ id: p.id }]), what).items;
      if (!x.ok) {
        t.diagnostic(`${what}: ${x.refusal.error}`);
        continue;
      }
      assert.deepEqual(why(reopen(c, [p.id])), ['restored_power_on'], what);
      // An empty list cannot be set (S-K): here it is reset, where that is the default.
      must(p.now === '' ? c.run('settings_reset', { key: p.ref, reason: 'Beispiel' }) : c.run('settings_set', { key: p.ref, value: p.now, reason: 'Beispiel' }), what);
      if (settingDef(p.ref).default === '' || p.now !== '') assert.deepEqual(why(reopen(c, [p.id])), ['ok'], what);
      n += 1;
    }
  }
  t.diagnostic(`${n} values of ${wide.length} settings`);
  assert.ok(n > 15, String(n));
});

for (const [name, value] of [['agent.settings_sections', 'bank'], ['agent.decide_proposals_families', 'settlement']])
  test(`S-K ${name}: the call with which the page takes it back is taken`, (t) => {
    const i = install(t);
    const w = company(i);
    w.a.w('settings_set', { key: name, value });
    const { c } = copyOf(i, w.a);
    const p = c.powers().find((x) => x.ref === name);
    assert.equal(p.now, '');
    assert.deepEqual(outcome(c.apply([{ id: p.id }])), ['on']);
    // `useAgentRights.ts`, switchOff: settings_set with the value in force before.
    const back = c.run('settings_set', { key: name, value: p.now });
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.deepEqual(why(reopen(c, [p.id])), ['ok']);
  });

test('S-D a Vorlage with another version since comes back, and the press posts the version in force (spec, item 18)', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const p = of(c, 'schedule');
  leave(c, [p.id]);
  const acc = (n) => c.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n);
  const now = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  c.w('set_bank_standard', { scope: 'manual', label: 'Miete', replaceStandardId: now, legs: [
    { accountId: acc('6570'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Miete' } },
    { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
  ] });
  assert.equal(c.one('SELECT COUNT(*) FROM bank_standard WHERE workspace_id = ? AND id = ? AND superseded_at IS NOT NULL', now), 1, 'another version');
  assert.deepEqual(why(reopen(c, [p.id])), ['ok']);
  assert.deepEqual(outcome(c.apply([{ id: of(c, 'schedule').id }])), ['on']);
  const inForce = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  assert.equal(c.one("SELECT post_version_id FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active' AND mode = 'post'"), inForce);
});

test('S-E a backup from before the columns, and one with forged ones: the restore stands, nothing is on, no other company is named', (t) => {
  const i = install(t);
  const w = company(i);
  // The other company's rows first, so a read that forgets the company finds them.
  const { c: other } = copyOf(i, w.a);
  const { c } = copyOf(i, w.a);
  for (const p of c.powers()) leave(c, [p.id]);
  const ids = c.all("SELECT id FROM restored_agent_power WHERE workspace_id = ?").map((r) => r.id);
  assert.deepEqual(new Set(why(reopen(c, ids))), new Set(['ok']));
  const [old, forged, foreign] = [backup(c), backup(c), backup(c)];
  edit(old, 'restored_agent_power', (db) => {
    db.exec('ALTER TABLE restored_agent_power DROP COLUMN reopens');
    db.exec('ALTER TABLE restored_agent_power DROP COLUMN seen_ref');
  });
  edit(forged, 'restored_agent_power', (db) => db.prepare("UPDATE restored_agent_power SET seen_ref = 'agrant_beispiel', reopens = (SELECT MIN(id) FROM restored_agent_power) WHERE settled_at IS NULL").run());
  edit(foreign, 'restored_agent_power', (db) => db.prepare('UPDATE restored_agent_power SET reopens = ? WHERE settled_at IS NULL').run(of(other, 'dial').id));
  assert.equal(i.restore(foreign).error, 'restore_invariant_failed', 'a row of another company');
  for (const [what, source] of [['old', old], ['forged', forged]]) {
    const r = must(i.restore(source), what);
    const d = i.at(r.workspaceId);
    t.diagnostic(`${what} ${JSON.stringify(d.powers().map((p) => p.kind))}`);
    assert.deepEqual(d.all('SELECT id FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL'), []);
    assert.equal(d.setting('agent.decide_proposals'), undefined);
    const feed = must(d.run('attention_list', { grouping: 'by_kind', idempotencyKey: undefined }), 'feed');
    const [row] = feed.sections.flatMap((s) => s.items).filter((x) => x.queueId === QUEUE);
    t.diagnostic(`${what} ${JSON.stringify([row?.since, row?.titleParams, feed.failed ?? null])}`);
    if (row !== undefined) assert.ok(!Number.isNaN(Date.parse(row.since)), row.since);
    for (const p of d.powers()) assert.ok(reopen(d, [p.id]).ok);
  }
  assert.equal(other.powers().length, 8);
});

test('S-F two windows: one switches on while the other opens again; and the other way round', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const second = new SqliteStore({ location: i.store.db.name, clock: i.deps.clock });
  t.after(() => second.close());
  const other = { ...i.person, store: second };
  const { id, ref } = of(c, 'autobook');
  leave(c, [id]);
  assert.deepEqual([why(reopen(c, [id], key())), why(reopen(c, [id], key(), other))], [['ok'], ['open']]);
  assert.equal(c.one("SELECT COUNT(*) FROM restored_agent_power WHERE workspace_id = ? AND kind = 'autobook' AND settled_at IS NULL"), 1);
  const now = of(c, 'autobook').id;
  assert.deepEqual(outcome(c.apply([{ id: now, value: 300 }], key(), other)), ['on']);
  assert.deepEqual(why(reopen(c, [id])), ['restored_power_on']);
  assert.deepEqual(outcome(c.apply([{ kind: 'autobook', ref, value: 900 }])), ['autobook_already_granted']);
  assert.deepEqual(c.all('SELECT amount_ceiling_minor AS m FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL').map((g) => g.m), [300]);
});

test('S-G the inner scope: no verb takes its name, a spent key of every kind changes nothing, and a crash between verb and memo leaves neither', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  assert.ok(INNER_WRITE_COMPOSITES.includes('apply_restored_agent_powers'));
  assert.throws(() => i.store.idempotencyScope('apply_restored_agent_powers>settings_set'));
  const tables = ['rule_autobook_grant', 'vorlage_schedule', 'agent_dial', 'workspace_setting', 'restored_agent_power', 'audit_log', 'config_change', 'idempotency'];
  const rows = () => JSON.stringify(tables.map((x) => c.all(`SELECT * FROM ${x} WHERE workspace_id = ?`)));
  const all = c.powers().map((p) => ({ id: p.id }));
  const before = rows();
  const remember = i.store.rememberIdempotent;
  i.store.rememberIdempotent = function (ws, k, verb, fn) {
    if (verb === 'apply_restored_agent_powers') throw new Error('crash');
    return remember.call(this, ws, k, verb, fn);
  };
  const broken = (() => { try { return c.apply(all, 'zweimal'); } catch (e) { return { threw: e.message }; } })();
  delete i.store.rememberIdempotent;
  t.diagnostic(JSON.stringify(broken).slice(0, 200));
  assert.equal(rows(), before, 'no verb without its memo');
  assert.deepEqual(new Set(outcome(c.apply(all, 'zweimal'))), new Set(['on']));
  const once = rows();
  assert.deepEqual(new Set(outcome(c.apply(all, 'zweimal'))), new Set(['on']));
  assert.equal(rows(), once, 'idempotent on rows');
});

test('S-H the read of the question leaves no staged copy, and an unreadable or foreign path says what it said before', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('settings_set', { key: 'access.restore_agent_powers', value: 'ask' });
  const source = backup(w.a);
  // A temp folder of its own: other suites run beside this one.
  const [own, was] = [mkdtempSync(join(tmpdir(), 'till-rpsc-')), process.env.TMPDIR];
  process.env.TMPDIR = own;
  t.after(() => {
    if (was === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = was;
    rmSync(own, { recursive: true, force: true });
  });
  const temp = () => readdirSync(own).join();
  const before = temp();
  for (const path of [source, join(source, 'data.sqlite'), '/etc', '/gibt/es/nicht']) {
    const [plain, asked] = [i.run('verify_backup', { source: path }), i.run('verify_backup', { source: path, agentPowers: true })];
    if (path !== source) assert.deepEqual(asked, plain, path);
  }
  assert.equal(temp(), before);
  const vera = { ...member(i, w.a, 'vera', ['read_master_data', 'read_sales']), embedder: false };
  for (const path of [source, '/etc', '/gibt/es/nicht']) t.diagnostic(`${path === source} ${JSON.stringify(i.run('verify_backup', { source: path, agentPowers: true }, vera)).slice(0, 160)}`);
});

test('S-I the feed names no right, and nobody but a person who may read one learns there is a line', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const said = JSON.stringify([must(c.run('attention_list', { idempotencyKey: undefined }), 'l'), must(c.run('attention_summary', { idempotencyKey: undefined }), 's')]);
  for (const name of ['Fernmeldewerk', '12500', 'decide_proposals', 'Wartung']) assert.ok(!said.includes(name), name);
  const none = member(i, c, 'nora', ['read_sales', 'post']);
  for (const verb of ['attention_list', 'attention_summary']) assert.ok(!JSON.stringify(c.run(verb, { idempotencyKey: undefined }, none)).includes(QUEUE), verb);
});

test('S-J a Dauerbuchung that proposes and has no end is added as the page sends it', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const [offer] = must(c.list({ addable: 'schedule' }), 'l').addable;
  c.w('set_vorlage_schedule', { vorlageId: offer.ref, every: 'month', anchorDay: 3, start: '2026-08-01', mode: 'propose', asks: { 0: 500 } });
  const [again] = must(c.list({ addable: 'schedule' }), 'l').addable;
  assert.deepEqual(outcome(c.apply([{ kind: 'schedule', ref: again.ref, value: { ...again.rhythm, asks: { 0: 500 } } }])), ['on']);
});

test('S-L the open rows of another company, stored first, are unknown here, and an id of the company of the backup too', (t) => {
  const i = install(t);
  const w = company(i);
  const { c: other } = copyOf(i, w.a);
  const { c } = copyOf(i, w.a);
  const theirs = other.powers().map((p) => p.id);
  const rows = () => i.store.db.prepare('SELECT * FROM restored_agent_power ORDER BY rowid').all();
  const before = rows();
  assert.deepEqual(new Set(why(reopen(c, theirs))), new Set(['restored_power_unknown']));
  assert.deepEqual(new Set(outcome(c.apply(theirs.map((id) => ({ id }))))), new Set(['restored_power_not_open']));
  assert.deepEqual(leave(c, theirs), []);
  assert.deepEqual(rows(), before);
  const { c: d } = copyOf(i, c);
  assert.deepEqual(new Set(why(reopen(d, c.powers().map((p) => p.id)))), new Set(['restored_power_unknown']));
});

// ---- Round 2, against 0c037a281f ------------------------------------------------------------------------

/** A company whose rule has booked a line alone, backed up and restored for real. `before` acts in it ahead of the backup; `c` is the copy. */
function realCopy(t, before = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rpsc2-'));
  mkdirSync(join(dir, 'main'));
  const file = join(dir, 'main', 'till.db');
  const w = world({ location: file });
  t.after(() => {
    w.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const [first] = debits(w, [1000]);
  const ruleId = must(setBankStandard(w.ctx, { bankTxnId: first, accountId: w.acc('6570'), taxCode: null, idempotencyKey: key() }), 'rule').standard.id;
  must(settingsSet(w.ctx, { key: 'rules.autobook_offer_after', value: 3, reason: 'Beispiel', idempotencyKey: key() }), 'threshold');
  const deps = { ...w.deps, ids: systemIdGen, actor: 'studio', embedder: true, identitySource: 'local_client', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups') };
  const call = (verb, input) => {
    const was = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = file;
    try {
      return getAction(verb).run(deps, input);
    } finally {
      if (was === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = was;
    }
  };
  const on = (ws) => {
    const run = (verb, input = {}) => call(verb, { workspaceId: ws, idempotencyKey: key(), ...input });
    const one = (sql, ...args) => w.store.db.prepare(sql).pluck().get(ws, ...args);
    return {
      run,
      one,
      w: (verb, input) => must(run(verb, input), verb),
      rule: () => one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'bank' AND superseded_at IS NULL"),
      booked: () => one("SELECT r.bank_txn_id FROM autobook_run r JOIN bank_txn b ON b.id = r.bank_txn_id WHERE r.workspace_id = ? AND r.outcome = 'booked' ORDER BY r.rowid"),
      line: (amount) => one('SELECT id FROM bank_txn WHERE workspace_id = ? AND amount_minor = ?', amount),
      target(id) {
        return must(run('list_bank_inbox', { bankTxnId: id, status: 'all' }), 'inbox').lines[0].proposal.target;
      },
      /** Books the line another way than the rule proposes. */
      change(id) {
        const target = this.target(id);
        const accountId = one("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'");
        must(run('book_bank_line', { bankTxnId: id, target: { ...target, legs: target.legs.map((l) => ({ ...l, accountId })) } }), 'changed booking');
      },
      rules: () => must(run('list_restored_agent_powers'), 'list').powers.filter((p) => p.kind === 'autobook'),
    };
  };
  const src = on(w.workspaceId);
  at(w, '2026-06-01T08:00:00.000Z');
  for (const id of debits(w, [1000, 1000, 1000])) bookAsProposed(w, id);
  src.w('grant_rule_autobook', { standardId: ruleId });
  at(w, '2026-06-02T08:00:00.000Z');
  debits(w, [1000]);
  autopilot(w).tick();
  debits(w, [900, 800]);
  before({ w, src, ruleId });
  at(w, '2026-06-03T08:00:00.000Z');
  const restore = (from) => on(must(call('restore_backup', { source: from.w('create_backup').artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: key() }), 'restore').workspaceId);
  return { w, src, c: restore(src), restore, call };
}

test('S-N after a real restore: the undo of a booking the rule made before the backup counts, in this company only, and no name brings the rule back', (t) => {
  const { w, src, c, restore } = realCopy(t);
  const [{ id }] = c.rules();
  at(w, '2026-06-04T08:00:00.000Z');
  src.w('reopen_bank_line', { bankTxnId: src.booked() });
  assert.equal(c.rules().length, 1, 'undone in the other company');
  // A booking of a person, undone, is no correction of the rule.
  c.w('book_bank_line', { bankTxnId: c.line(900), target: c.target(c.line(900)) });
  at(w, '2026-06-04T09:00:00.000Z');
  c.w('reopen_bank_line', { bankTxnId: c.line(900) });
  assert.equal(c.rules().length, 1, 'a booking of a person undone');
  const line = c.booked();
  c.w('reopen_bank_line', { bankTxnId: line });
  assert.equal(c.rules().length, 0);
  // Booked again the same: it stays a correction, as a paused grant stays paused.
  c.w('book_bank_line', { bankTxnId: line, target: c.target(line) });
  assert.equal(c.rules().length, 0);
  assert.deepEqual(why(c.run('reopen_restored_agent_powers', { ids: [id] })), ['restored_power_changed']);
  assert.equal(c.run('switch_on_restored_autobook', { id }).error, 'restored_power_not_open');
  const [byName] = must(c.run('apply_restored_agent_powers', { choices: [{ kind: 'autobook', ref: c.rule(), value: 500 }] }), 'by name').items;
  assert.equal(byName.ok, false, JSON.stringify(byName));
  assert.equal(c.one('SELECT COUNT(*) FROM rule_autobook_grant WHERE workspace_id = ? AND suspended_at IS NULL AND revoked_at IS NULL'), 0);
  // Nor does another round through a backup.
  at(w, '2026-06-05T08:00:00.000Z');
  assert.equal(restore(c).rules().length, 0);
});

test('S-N what was corrected before the restore does not count: the rule was on all the same', (t) => {
  const { c } = realCopy(t, ({ w, src }) => {
    src.w('settings_set', { key: 'rules.autobook_suspend_on_change', value: 'off', reason: 'Beispiel' });
    at(w, '2026-06-02T09:00:00.000Z');
    src.change(src.line(800));
  });
  assert.equal(c.one('SELECT COUNT(*) FROM bank_line_decision WHERE workspace_id = ? AND rule_changed = 1'), 1);
  assert.equal(c.rules().length, 1);
});

test('S-N nor does what was undone before the restore, after which the rule earned its right again', (t) => {
  const { c } = realCopy(t, ({ w, src, ruleId }) => {
    at(w, '2026-06-02T09:00:00.000Z');
    src.w('reopen_bank_line', { bankTxnId: src.booked() });
    at(w, '2026-06-02T10:00:00.000Z');
    for (const id of debits(w, [1000, 1000, 1000])) bookAsProposed(w, id);
    src.w('grant_rule_autobook', { standardId: ruleId });
  });
  assert.equal(c.rules().length, 1);
});

test('S-N the way back on the rule\'s own page is open after a correction', (t) => {
  const { w, c } = realCopy(t);
  at(w, '2026-06-04T08:00:00.000Z');
  c.w('reopen_bank_line', { bankTxnId: c.booked() });
  c.w('settings_set', { key: 'rules.autobook_offer_after', value: 3, reason: 'Beispiel' });
  assert.equal(c.run('grant_rule_autobook', { standardId: c.rule() }).error, 'autobook_not_earned');
  at(w, '2026-06-05T08:00:00.000Z');
  for (const id of [c.booked(), c.line(900), c.line(800)]) c.w('book_bank_line', { bankTxnId: id, target: c.target(id) });
  assert.equal(c.w('grant_rule_autobook', { standardId: c.rule() }).alreadyGranted, false);
});

test('S-O a changed booking ends the way back only while rules.autobook_suspend_on_change is on', (t) => {
  const { w, c } = realCopy(t);
  c.w('settings_set', { key: 'rules.autobook_suspend_on_change', value: 'off', reason: 'Beispiel' });
  const [{ id }] = c.rules();
  c.w('switch_on_restored_autobook', { id });
  at(w, '2026-06-04T08:00:00.000Z');
  c.change(c.line(900));
  assert.equal(c.one('SELECT COUNT(*) FROM rule_autobook_grant WHERE workspace_id = ? AND suspended_at IS NULL AND revoked_at IS NULL'), 1, 'TILL lets it book on');
  c.w('revoke_rule_autobook', { standardId: c.rule() });
  assert.deepEqual(why(c.run('reopen_restored_agent_powers', { ids: [id] })), ['ok']);
});

test('S-O the undo of a booking of an earlier grant, which pauses no later one, leaves the row in the list', (t) => {
  const { w, c } = realCopy(t, ({ w, src, ruleId }) => {
    at(w, '2026-06-02T09:00:00.000Z');
    src.w('revoke_rule_autobook', { standardId: ruleId });
    at(w, '2026-06-02T10:00:00.000Z');
    for (const id of debits(w, [1000, 1000, 1000])) bookAsProposed(w, id);
    src.w('grant_rule_autobook', { standardId: ruleId });
  });
  assert.equal(c.rules().length, 1);
  at(w, '2026-06-04T08:00:00.000Z');
  c.w('reopen_bank_line', { bankTxnId: c.booked() });
  assert.equal(c.rules().length, 1);
});

test('S-P the empty text: a value for settings_set alone, the same at every door, and it names nothing', (t) => {
  const takes = ACTIONS.flatMap((a) => (a.inputSchema.required ?? []).filter((f) => actionInputRequiredGap({ ...a.inputSchema, required: [f] }, { [f]: '' }) === undefined).map((f) => `${a.name}.${f}`));
  assert.deepEqual(takes, ['settings_set.value']);
  const i = install(t);
  const { a } = company(i);
  const doors = {
    registry: (d, input) => getAction('settings_set').run(d, input),
    rest: (d, input) => handleRest('settings_set', input, d).body,
    mcp: (d, input) => JSON.parse(callTool(d, 'settings_set', input).content[0].text),
  };
  const input = (name, value) => ({ workspaceId: a.workspaceId, key: name, value, reason: 'Beispiel', idempotencyKey: key() });
  for (const [door, set] of Object.entries(doors)) {
    for (const def of SETTINGS.filter((s) => s.schema.type !== 'string')) assert.equal(set(i.person, input(def.key, '')).error, 'invalid_setting_value', `${door} ${def.key}`);
    for (const missing of [undefined, null]) assert.deepEqual([set(i.person, input('agent.settings_sections', missing))].map((r) => [r.error, r.field]), [['invalid_input', 'value']], door);
    a.w('settings_set', { key: 'agent.settings_sections', value: 'bank' });
    assert.equal(set(i.person, input('agent.settings_sections', '')).ok, true, door);
    assert.ok(must(a.run('settings_list'), 'l').areas.every((x) => x.agentMayChange === false), door);
  }
  // The agent never applies it: it waits for a person, or is refused.
  a.w('settings_set', { key: 'agent.settings_sections', value: 'bank' });
  for (const door of ['rest', 'mcp']) for (const name of ['agent.settings_sections', 'agent.owner_word_excluded', 'access.sod_rules', 'requisitions.approvers', 'files.source_roots']) {
    const before = a.setting(name);
    const r = doors[door](i.agent, input(name, ''));
    assert.equal(a.setting(name), before, `${door} ${name} ${JSON.stringify(r).slice(0, 200)}`);
  }
});

test('S-Q the memo of a reopening: one key is one act, also after the state moved, and with other arguments it is refused', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const [x, y] = [of(c, 'dial').id, of(c, 'grounding').id];
  const first = must(reopen(c, [x], 'eins'), 'first').items;
  leave(c, [x, y]);
  const rows = () => JSON.stringify(c.all('SELECT * FROM restored_agent_power WHERE workspace_id = ? ORDER BY rowid'));
  const before = rows();
  assert.deepEqual(must(reopen(c, [x], 'eins'), 'again').items, first);
  assert.equal(reopen(c, [x, y], 'eins').error, 'idempotency_key_conflict');
  assert.equal(rows(), before);
  assert.equal(of(c, 'dial'), undefined, 'left off stays the last word');
  assert.deepEqual(why(reopen(c, [x, y], 'zwei')), ['ok', 'ok']);
  // Append-only: the settled rows stand as they stood, two new ones name them.
  const now = c.all('SELECT * FROM restored_agent_power WHERE workspace_id = ? ORDER BY rowid');
  assert.deepEqual(now.slice(0, -2), JSON.parse(before));
  assert.deepEqual(now.slice(-2).map((r) => r.reopens), [x, y]);
});

test('S-R an amount typed for one cost is not posted as another, after the Vorlage asks for something else in its place', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const acc = (n) => c.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n);
  const now = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  c.w('set_bank_standard', { scope: 'manual', label: 'Miete', replaceStandardId: now, legs: [
    { accountId: acc('6500'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Reinigung' } },
    { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
  ] });
  const p = of(c, 'schedule');
  // The page draws the name and the rhythm; whoever presses must be told what it posts, or be refused.
  const [x] = p === undefined ? [{ ok: false }] : must(c.apply([{ id: p.id }]), 'apply').items;
  t.diagnostic(JSON.stringify([p?.rhythm, p?.asks, x]).slice(0, 300));
  assert.ok(!x.ok || p.asks !== undefined, 'the rent of the backup is posted as cleaning, and the row did not say an amount');
});

// Round 3, the join with develop de8418f08a.

const renamed = (c, label, account = '6500') => {
  const acc = (n) => c.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n);
  const now = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  c.w('set_bank_standard', { scope: 'manual', label: 'Miete', replaceStandardId: now, legs: [
    { accountId: acc(account), taxCode: null, side: 'debit', amount: { kind: 'ask', label } },
    { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
  ] });
};

test('S-T a Vorlage that asks for something else: gone from every door and from the next copy, the other company keeps its right, the Vorlage\'s own page gives it', (t) => {
  const i = install(t);
  const { a } = company(i);
  const { c } = copyOf(i, a);
  const { c: other } = copyOf(i, a);
  const { id, ref } = of(c, 'schedule');
  renamed(c, 'Reinigung');
  assert.equal(of(c, 'schedule'), undefined);
  assert.equal(of(other, 'schedule') !== undefined, true, 'the other copy');
  assert.deepEqual(outcome(c.apply([{ id }])), ['restored_power_not_open']);
  assert.notDeepEqual(outcome(c.apply([{ kind: 'schedule', ref }])), ['on']);
  assert.deepEqual(why(reopen(c, [id])), ['restored_power_changed']);
  assert.equal(of(copyOf(i, c).c, 'schedule'), undefined, 'the next copy');
  // Back to the old words: it stays gone, and nothing posts by itself.
  renamed(c, 'Miete', '6000');
  assert.equal(of(c, 'schedule'), undefined);
  assert.equal(c.one("SELECT COUNT(*) FROM vorlage_schedule WHERE workspace_id = ? AND mode = 'post' AND status = 'active'"), 0);
  const live = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  assert.equal(c.w('set_vorlage_schedule', { vorlageId: live, every: 'month', anchorDay: 5, start: '2026-08-01', mode: 'post', asks: { 0: 250000 } }).schedule.mode, 'post');
});

for (const [what, change] of Object.entries({
  'an empty leg': (db) => db.prepare("UPDATE bank_standard SET legs_json = '[null]' WHERE scope = 'manual' AND label = 'Miete'").run(),
  'no legs_json': (db) => db.exec('ALTER TABLE bank_standard DROP COLUMN legs_json'),
}))
  test(`S-U a backup of a restored company with ${what} is read and restored, or refused in words`, (t) => {
    const i = install(t);
    const { c } = copyOf(i, company(i).a);
    const b = backup(c);
    edit(b, 'bank_standard', (db) => {
      for (const o of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) db.exec(`DROP TRIGGER "${o.name}"`);
      db.pragma('ignore_check_constraints = ON');
      change(db);
    });
    const companies = i.count('workspace');
    const answers = [i.run('verify_backup', { source: b, agentPowers: true, workspaceId: c.workspaceId }), i.restore(b)];
    t.diagnostic(answers.map((r) => JSON.stringify([r.error, r.message]).slice(0, 160)).join(' | '));
    if (!answers[1].ok) assert.equal(i.count('workspace'), companies, 'nothing half restored');
    for (const r of answers) assert.notEqual(r.error, 'unexpected_error');
  });

test('S-V a corrected rule can be allowed again once a person switches the setting that pauses off: today\'s setting decides (spec, item 18)', (t) => {
  const { w, c } = realCopy(t);
  const [{ id }] = c.rules();
  at(w, '2026-06-04T08:00:00.000Z');
  c.change(c.line(900));
  assert.equal(c.rules().length, 0, 'control: corrected while the setting is on');
  const items = outcome(c.run('apply_restored_agent_powers', { choices: [{ kind: 'setting', ref: 'rules.autobook_suspend_on_change', value: 'off' }, { id }] }));
  t.diagnostic(JSON.stringify([items, c.one('SELECT COUNT(*) FROM rule_autobook_grant WHERE workspace_id = ? AND suspended_at IS NULL AND revoked_at IS NULL')]));
  assert.deepEqual(items, ['on', 'on']);
});

test('S-W a Vorlage changed before the backup, at a moment the clock of the restore has not passed: the restored right is still named', { todo: 'T10, LOW' }, (t) => {
  const i = install(t);
  const { a } = company(i);
  // The clock of this harness stands still: changed, scheduled, saved and restored in the same instant.
  renamed(a, 'Reinigung');
  const live = a.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND scope = 'manual' AND label = 'Miete' AND superseded_at IS NULL");
  a.w('set_vorlage_schedule', { vorlageId: live, every: 'month', anchorDay: 5, start: '2026-08-01', mode: 'post', asks: { 0: 90000 } });
  const freeze = i.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'vorlage_schedule'").all();
  for (const f of freeze) i.store.db.exec(`DROP TRIGGER ${f.name}`);
  i.store.db.prepare('UPDATE vorlage_schedule SET content_by = NULL WHERE workspace_id = ?').run(a.workspaceId);
  for (const f of freeze) i.store.db.exec(f.sql);
  const { c } = copyOf(i, a);
  assert.equal(c.one("SELECT mode FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active'"), 'propose', 'control: switched off');
  assert.notEqual(of(c, 'schedule'), undefined, 'switched off, and nobody is told');
});

test('S-X the one-off lines of a Serie: what an agent wrote into them, also in a planned change and as an answer, is not a person\'s', (t) => {
  const i = install(t);
  const { a, contact } = company(i);
  const made = (name) => a.w('create_recurring_schedule', { contactId: contact, name, lines: [{ description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2026-08-01', autoIssue: true }).schedule.id;
  const by = (id) => a.one('SELECT content_by FROM recurring_schedule WHERE workspace_id = ? AND id = ?', id);
  const extra = [{ description: 'Einmalig', unitPriceMinor: 5000 }];
  const ids = Object.fromEntries(['Zeile', 'Geplant', 'Antwort', 'Freigabe', 'Person', 'Unberührt'].map((n) => [n, made(n)]));
  for (const id of Object.values(ids)) assert.equal(by(id), 'person');
  a.w('update_recurring_schedule', { scheduleId: ids.Zeile, patch: {}, nextOnly: extra }, i.agent);
  a.w('update_recurring_schedule', { scheduleId: ids.Geplant, patch: { notes: 'Neu' }, effectiveFrom: '2026-10-01', nextOnly: extra }, i.agent);
  const ask = (id) => i.store.db.prepare('UPDATE recurring_schedule SET next_only = ? WHERE id = ?').run(JSON.stringify([{ id: `rtline_${id}`, ...extra[0], open: { reason: 'older_draft', documentId: 'doc_weg', currency: 'CHF' } }]), id);
  // An open question needs a document that still stands.
  const doc = a.w('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Alt', unitPriceMinor: 100 }] }).document.id;
  for (const id of [ids.Antwort, ids.Person]) {
    ask(id);
    i.store.db.prepare("UPDATE recurring_schedule SET next_only = replace(next_only, 'doc_weg', ?) WHERE id = ?").run(doc, id);
  }
  a.w('update_recurring_schedule', { scheduleId: ids.Antwort, patch: {}, oneOffOpen: [{ id: `rtline_${ids.Antwort}`, billed: false }] }, i.agent);
  a.w('update_recurring_schedule', { scheduleId: ids.Person, patch: {}, oneOffOpen: [{ id: `rtline_${ids.Person}`, billed: false }] });
  const drafted = i.within(() => handleRest('update_recurring_schedule', { workspaceId: a.workspaceId, scheduleId: ids.Freigabe, patch: {}, nextOnly: extra, idempotencyKey: key() }, i.agent).body);
  assert.equal(typeof drafted.actionId, 'string', JSON.stringify(drafted).slice(0, 300));
  a.w('approve_drafted_action', { actionId: drafted.actionId });
  assert.deepEqual(Object.fromEntries(Object.entries(ids).map(([n, id]) => [n, by(id)])), { Zeile: 'agent', Geplant: 'agent', Antwort: 'agent', Freigabe: 'agent', Person: 'person', Unberührt: 'person' });
  // A refused answer and a repeated call write nobody down.
  const k = key();
  const own = { scheduleId: ids.Unberührt, patch: { notes: 'Von mir' }, idempotencyKey: k };
  a.w('update_recurring_schedule', own);
  a.w('update_recurring_schedule', own, i.agent);
  assert.equal(a.run('update_recurring_schedule', { scheduleId: ids.Unberührt, patch: {}, oneOffOpen: [{ id: 'unbekannt', billed: true }] }, i.agent).ok, false);
  assert.equal(by(ids.Unberührt), 'person');
  const { c } = copyOf(i, a);
  assert.deepEqual(c.powers().filter((p) => p.kind === 'series').map((p) => p.name).sort(), ['Antwort', 'Freigabe', 'Geplant', 'Wartung', 'Zeile']);
  const [serie] = c.powers().filter((p) => p.name === 'Geplant');
  assert.deepEqual(outcome(c.apply([{ id: serie.id }])), ['on']);
  assert.equal(c.one("SELECT next_only FROM recurring_schedule WHERE workspace_id = ? AND name = 'Geplant'").includes('Einmalig'), true, 'the line came along');
});
