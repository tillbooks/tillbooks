/**
 * Critic probes, round 3, for the restore repair of G04 0c item 14 as re-cut in `docs/planning/restore-recut-2212.md`.
 * One install with two companies; the bundle of the first is edited as any SQLite client can edit it, then really restored.
 *
 * `holds:` attacks that failed. `J1` to `J4`: the RIGHT behaviour for a finding, red on the reviewed head and green since the repair; listed in
 * (with `J5`, found in the re-look at 4bfa4c2c0 and green since the repair)
 * `docs/planning/critics/fix-restore-instance-tables-critic-3.md`.
 *
 * Synthetic data only: invented names, muster.example addresses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { workspaceRowsWhere } from '../../dist/core/data/portability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';

const AT = '2026-07-19T00:00:00.000Z';
let n = 0;
const key = () => `crft3-${++n}`;
const run = (deps, verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}

async function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crft3-'));
  const before = process.env.TILL_SUPPORT_DIR;
  const support = join(dir, 'support');
  mkdirSync(support);
  process.env.TILL_SUPPORT_DIR = support;
  const store = new SqliteStore({ clock: fixedClock(AT) });
  try {
    const deps = { store, clock: fixedClock(AT), ids: systemIdGen, backupDir: join(dir, 'backups'), supportDir: support, embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
    const company = (name) => {
      const { workspaceId } = must(run(deps, 'create_workspace', { name, idempotencyKey: key() }), name);
      must(run(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: `Kunde von ${name}`, idempotencyKey: key() }), 'contact');
      return workspaceId;
    };
    const source = company('Muster Garten GmbH');
    const other = company('Beispiel Velo AG');
    const backup = () => must(run(deps, 'create_backup', { workspaceId: source, idempotencyKey: key() }), 'backup').artifactRef;
    const restore = (bundle) => run(deps, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${++n}`, confirmed: true, idempotencyKey: key() });
    return await fn({ dir, support, deps, db: store.db, source, other, backup, restore });
  } finally {
    store.close();
    if (before === undefined) delete process.env.TILL_SUPPORT_DIR;
    else process.env.TILL_SUPPORT_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Edit the bundle and seal it again: the checksum is rewritten and the optional shape record left out. */
function edit(bundle, act) {
  const file = join(bundle, 'data.sqlite');
  const snap = new Database(file);
  snap.pragma('foreign_keys = OFF');
  snap.pragma('ignore_check_constraints = ON');
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  act(snap, snap.prepare('SELECT id FROM workspace').get().id);
  snap.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint;
  delete manifest.schemaShape;
  writeFileSync(path, JSON.stringify(manifest));
}

/** One row that satisfies the table's NOT NULL columns, in company `ws` where the table has the column. */
function plant(db, table, ws, given = {}) {
  const row = { ...given };
  for (const c of db.pragma(`table_info("${table}")`)) {
    if (c.name === 'workspace_id') row[c.name] = ws;
    else if (row[c.name] === undefined && (c.notnull === 1 || c.pk > 0)) {
      row[c.name] = /INT/.test(c.type) ? 1 : /_json$/.test(c.name) ? '[]' : /_at$|date$/.test(c.name) ? '2026-01-01' : `x${++n}`;
    }
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${names.map((c) => `"${c}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((c) => row[c]));
  return row;
}

/** A rule in the bundle, made by the local person as the bundle says. */
const rule = (snap, ws, id, tool, input, event = 'contact.created') =>
  plant(snap, 'automation_rule', ws, { id: `autorule_00000000-0000-0000-0000-00000000000${id}`, name: tool, trigger_event: event, condition: 'null', action_tool: tool, action_input: JSON.stringify(input), enabled: 1, archived: 0, created_by: 'studio' });
/**
 * The AGENT adds a contact in the restored company; what the bundle's rules answered. They land switched off (G04 item 18), so
 * they are switched on past every verb first: the probe asks what stops a rule that runs.
 */
function fires({ deps, db }, copy) {
  db.prepare("UPDATE automation_rule SET enabled = 1 WHERE workspace_id = ? AND id NOT LIKE 'builtin:%'").run(copy);
  must(getAction('create_contact').run({ ...deps, actor: 'agent', clock: fixedClock('2026-07-20T00:00:00.000Z') }, { workspaceId: copy, partyRole: 'customer', name: 'Neu', idempotencyKey: key() }), 'contact by the agent');
  return db.prepare('SELECT action_tool, status, error_code FROM automation_run WHERE workspace_id = ?').all(copy);
}

/** Every file under `dir` with its text. */
const files = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name).slice(dir.length), readFileSync(join(e.parentPath, e.name), 'utf8')]));

// --- Findings ------------------------------------------------------------------------------------------------------------

test('J1: a rule the bundle brings leaves the error log of this computer, and the choice to keep one, alone', async () => {
  const touched = [];
  for (const [tool, input] of [['set_diagnostics', { capture: true }], ['set_diagnostics', { capture: false }], ['clear_diagnostics', {}], ['prepare_feedback', { subject: 'Muster', message: 'aus dem Bundle' }]]) {
    await world((w) => {
      // `capture: true` meets a computer where nobody turned it on, the others one that holds an error of the other company.
      if (input.capture !== true) {
        must(run(w.deps, 'set_diagnostics', { workspaceId: w.other, capture: true }), 'a person turns recording on');
        writeFileSync(join(w.support, 'diagnostics.jsonl'), '{"code":"fehler_der_beispiel_velo_ag"}\n');
      }
      const bundle = w.backup();
      edit(bundle, (snap, ws) => rule(snap, ws, 1, tool, input));
      const before = files(w.support);
      const copy = must(w.restore(bundle), 'restore').workspaceId;
      assert.deepEqual(files(w.support), before, 'control: the restore alone');
      const [fired] = fires(w, copy);
      assert.deepEqual([fired?.action_tool, fired?.status, fired?.error_code], [tool, 'failed', 'action_not_automatable'], 'control: the rule ran');
      const after = files(w.support);
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]);
      if (changed.length > 0) touched.push(`${tool} ${JSON.stringify(input.capture ?? '')}: ${fired.status}, ${changed.map((f) => (after[f] === undefined ? `${f} is gone` : f)).join(', ')}`);
    });
  }
  assert.deepEqual(touched, [], 'files of the install, not of the restored company');
});

test('J2: a template row of the bundle does not break the list of templates in every other company', () =>
  world((w) => {
    const list = () => run(w.deps, 'migration_list_map_templates', { workspaceId: w.other });
    must(list(), 'control: before');
    const bundle = w.backup();
    edit(bundle, (snap, ws) => plant(snap, 'migration_map_template', ws, { operator_ref: 'studio', name: 'x', source_system: 'csv', kinds: 'kein JSON', entries: '{}', created_in_workspace_id: ws }));
    const r = w.restore(bundle);
    must(list(), `the other company, after a restore that answered ok: ${r.ok}`);
  }));

test('J3: a bank row of the bundle does not end the bank round of the companies after it', async () => {
  for (const checkedAt of ['2026-07-20T05:00:00.000Z', 'kein Datum']) {
    await world(async (w) => {
      const bundle = w.backup();
      edit(bundle, (snap, ws) => {
        const connection = plant(snap, 'ebics_connection', ws, { id: 'ebicsconn_00000000-0000-4000-8000-000000000001', state: 'ini_sent', host_id: 'MUSTER', key_ref: null, auto_sync_mode: 'daily', auto_sync_at: '07:00' });
        plant(snap, 'ebics_activation_check', ws, { connection_id: connection.id, local_date: '2026-07-20', attempt: 1, retryable: 1, outcome_code: 'channel_unreachable', checked_at: checkedAt });
      });
      must(w.restore(bundle), 'restore');
      const later = must(run(w.deps, 'create_workspace', { name: 'Muster Neu AG', idempotencyKey: key() }), 'a company made later').workspaceId;
      w.db.pragma('foreign_keys = OFF');
      plant(w.db, 'ebics_connection', later, { state: 'ini_sent', host_id: 'BEISPIEL', auto_sync_mode: 'daily', auto_sync_at: '07:00' });
      const asked = [];
      const bankActivationRunner = async (_deps, job) => {
        asked.push(job.workspaceId);
        return { ok: true, report: { ok: true } };
      };
      await createScheduler({ ...w.deps, bankActivationRunner }, { now: () => new Date('2026-07-20T10:00:00.000Z') }).bankTickOnce().catch(() => []); // as `startBankTick` does
      assert.ok(asked.includes(later), `checked at "${checkedAt}": the later company's bank was never asked, and nothing says so`);
    });
  }
});

test('J4: the refusal of a rule action that would act outside the company says so', () =>
  world((w) => {
    const save = (tool) => run(w.deps, 'create_automation_rule', { workspaceId: w.source, name: 'neu', trigger: { event: 'contact.created' }, condition: null, action: { tool, inputTemplate: {} }, idempotencyKey: key() });
    assert.deepEqual([save('close_year').error, save('close_year').reason], ['action_not_automatable', 'irreversible_or_compliance_sensitive'], 'control');
    for (const tool of ['group_set', 'migration_save_map_template']) {
      assert.equal(save(tool).error, 'action_not_automatable');
      assert.notEqual(save(tool).reason, 'irreversible_or_compliance_sensitive', `${tool}: neither irreversible nor a matter of the law, it would act outside the company`);
    }
  }));

// --- What holds --------------------------------------------------------------------------------------------------------

test('holds: every write a rule may name, run once by its own scenario inside a firing, changes no row outside its company', async () => {
  const { SCENARIOS, fixture, seatFor } = await import('../api/conformance-contract.mjs');
  const clause = {};
  const outside = (db, ws) =>
    Object.fromEntries(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => {
        const own = (clause[name] ??= name === 'workspace' ? 'id = ?' : workspaceRowsWhere(db, name, ws).clause);
        return [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}" WHERE NOT COALESCE((${own}), 0)`).all(...(own.includes('?') ? [ws] : [])))];
      }),
    );
  const [crossed, silent] = [[], []];
  let ran = 0;
  await world(() => {
    for (const action of ACTIONS.filter((a) => a.kind === 'write' && !isNotAutomatable(a.name))) {
      const fx = fixture();
      const { db } = fx.deps.store;
      must(run(fx.deps, 'create_workspace', { name: 'Beispiel Velo AG', idempotencyKey: key() }), 'a neighbour');
      const input = SCENARIOS[action.name](fx);
      const ws = input.workspaceId ?? fx.workspaceId;
      const before = outside(db, ws);
      const r = withinAutomationFire('automation_rule', () => action.run({ ...seatFor(fx, action.name), replay: true }, input));
      const after = outside(db, ws);
      const tables = Object.keys(after).filter((t) => after[t] !== before[t]);
      if (tables.length > 0) crossed.push(`${action.name}: ${tables.join(', ')}`);
      if (r.ok) ran += 1;
      else silent.push(action.name);
      fx.deps.store.close();
    }
  });
  assert.deepEqual(crossed, []);
  assert.ok(ran > 400, `control: ${ran} ran, ${silent.join(', ')} did not`);
});

test('holds: a table or a column under another spelling carries no template and no key past its rule', () =>
  world((w) => {
    const templates = JSON.stringify(w.db.prepare('SELECT * FROM migration_map_template').all());
    for (const [table, from, to] of [['migration_map_template', 'migration_map_template', 'Migration_Map_Template'], ['ebics_connection', 'key_ref', 'Key_Ref'], ['migration_map_template', 'own_company_only', 'OWN_COMPANY_ONLY']]) {
      const bundle = w.backup();
      edit(bundle, (snap) => {
        const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        snap.exec(`DROP TABLE "${table}"`);
        snap.exec(sql.replaceAll(new RegExp(`\\b${from}\\b`, 'g'), to));
      });
      const r = w.restore(bundle);
      assert.deepEqual([r.ok, r.reason], [false, 'schema_shape_newer'], `${to}: ${JSON.stringify(r).slice(0, 200)}`);
    }
    assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM migration_map_template').all()), templates);
  }));

test('holds: a cadence, a chain of two rules and the retry of a stuck run ask the same list', () =>
  world((w) => {
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      rule(snap, ws, 1, 'group_set', { name: 'Fremd', parentCompanyId: `${w.other.slice(0, 8)}{{result.nichts}}${w.other.slice(8)}` }, 'schedule.daily');
      rule(snap, ws, 2, 'create_document_template', { documentKind: 'invoice', name: 'aus der Regel' });
      rule(snap, ws, 3, 'group_set', { name: 'Fremd' }, 'document_template.created');
      plant(snap, 'automation_run', ws, { id: 'arun_00000000-0000-4000-8000-000000000001', rule_id: 'autorule_00000000-0000-0000-0000-000000000003', trigger_event: 'document_template.created', event_ref: 'x', status: 'running', action_tool: 'group_set', action_input: JSON.stringify({ name: 'Fremd', parentCompanyId: 'x' }), actor: 'studio' });
    });
    const groups = () => JSON.stringify(['group_def', 'group_member', 'group_grant', 'group_audit'].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all()));
    const before = groups();
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    const stuck = w.db.prepare("SELECT id FROM automation_run WHERE workspace_id = ? AND status = 'running'").get(copy).id;
    assert.equal(run(w.deps, 'retry_automation_run', { workspaceId: copy, runId: stuck, idempotencyKey: key() }).error, 'action_not_automatable');
    // First line (G04 item 18): a rule nobody is known to have written lands switched off, so none of the three acts by itself.
    const planted = "workspace_id = ? AND action_tool IN ('group_set', 'create_document_template')";
    const enabled = () => w.db.prepare(`SELECT enabled FROM automation_rule WHERE ${planted}`).all(copy).map((r) => r.enabled);
    assert.deepEqual(enabled(), [0, 0, 0]);
    must(run(w.deps, 'run_due_automations', { workspaceId: copy }), 'tick with the rules off');
    assert.equal(w.db.prepare(`SELECT COUNT(*) AS n FROM automation_run WHERE ${planted} AND id <> ?`).get(copy, stuck).n, 0);
    // Second line, the list itself: switched on past every verb, they are still refused.
    w.db.prepare(`UPDATE automation_rule SET enabled = 1 WHERE ${planted}`).run(copy);
    const tick = must(run(w.deps, 'run_due_automations', { workspaceId: copy }), 'tick');
    assert.equal(tick.refused, 1, JSON.stringify(tick));
    const runs = fires(w, copy).map((r) => `${r.action_tool} ${r.status} ${r.error_code}`);
    assert.ok(runs.includes('create_document_template ok null'), `control: the first rule of the chain ran: ${runs}`);
    assert.equal(runs.filter((r) => r === 'group_set failed action_not_automatable').length, 3, `the stuck run, the cadence and the second rule of the chain: ${runs}`);
    assert.equal(groups(), before);
  }));

// --- Re-look after the repair of J1 to J4 --------------------------------------------------------------------------------

test('re-look, holds: an honest template of every kind, one without an entry and an edited name included, is restored whole', () =>
  world((w) => {
    const call = (verb, input) => must(run(w.deps, verb, { workspaceId: w.source, idempotencyKey: key(), ...input }), verb);
    const planId = call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch' }).planId;
    const own = "SELECT name, source_system, kinds, entries, created_at, last_used_at FROM migration_map_template WHERE created_in_workspace_id = ? ORDER BY name";
    const kinds = run(w.deps, 'migration_save_map_template', { workspaceId: w.source, planId, name: 'x', sourceSystem: 'csv', kinds: ['nichts'], idempotencyKey: key() }).allowed;
    assert.ok(kinds.length > 2, `control: ${kinds}`);
    w.db.pragma('foreign_keys = OFF');
    for (const kind of kinds) {
      w.db.prepare('DELETE FROM migration_map WHERE plan_id = ? AND kind = ?').run(planId, kind);
      plant(w.db, 'migration_map', w.source, { plan_id: planId, kind, entries: kind === kinds[0] ? '[]' : JSON.stringify([{ source: 'Zürich "1"', target: '1020', confidence: 1 }]), provenance: 'manual' });
      call('migration_save_map_template', { planId, name: `Nur ${kind}`, sourceSystem: 'csv', kinds: [kind] });
    }
    call('migration_save_map_template', { planId, name: 'Alle "Arten"\\n', sourceSystem: 'csv', kinds });
    const before = w.db.prepare(own).all(w.source);
    assert.ok(before.length > kinds.length, 'control: they were saved');
    const copy = must(w.restore(w.backup()), 'restore').workspaceId;
    assert.deepEqual(w.db.prepare(own).all(copy), before);
  }));

test('re-look, holds: a template of the right outer form and any inner content breaks no list and no proposal in another company', () =>
  world((w) => {
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      for (const [kinds, entries] of [['[null, 7, {"a": 1}]', '{"account": 7}'], ['[]', '{}'], ['[["account"]]', '{"account": [null]}'], ['null', '{}'], ['["account"]', '[]'], ['{}', '{}'], ['"account"', '{}'], ['["account"]', 'null']]) {
        plant(snap, 'migration_map_template', ws, { operator_ref: 'studio', name: `n${kinds}`, source_system: 'csv', kinds, entries, created_in_workspace_id: ws });
      }
    });
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    assert.equal(w.db.prepare('SELECT COUNT(*) AS c FROM migration_map_template WHERE created_in_workspace_id = ?').get(copy).c, 3, 'the readable ones only');
    for (const kind of [undefined, 'account']) must(run(w.deps, 'migration_list_map_templates', { workspaceId: w.other, ...(kind && { kind }) }), 'list elsewhere');
  }));

test('re-look, holds: a company whose round breaks is recorded by name of the round, and every other company is asked once', () =>
  world(async (w) => {
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      const connection = plant(snap, 'ebics_connection', ws, { id: 'ebicsconn_00000000-0000-4000-8000-000000000001', state: 'ini_sent', host_id: 'MUSTER', key_ref: null, auto_sync_mode: 'daily', auto_sync_at: '07:00' });
      plant(snap, 'ebics_activation_check', ws, { connection_id: connection.id, local_date: '2026-07-20', attempt: 1, retryable: 1, outcome_code: 'channel_unreachable', checked_at: 'kein Datum' });
    });
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    const later = must(run(w.deps, 'create_workspace', { name: 'Muster Neu AG', idempotencyKey: key() }), 'later').workspaceId;
    w.db.pragma('foreign_keys = OFF');
    w.db.prepare("UPDATE ebics_connection SET auto_sync_mode = 'daily' WHERE workspace_id = ?").run(copy); // Repair: a restore leaves the bank fetch off (S36); a person turned it on
    for (const ws of [w.source, w.other, later]) plant(w.db, 'ebics_connection', ws, { state: 'ini_sent', host_id: `B${ws}`, auto_sync_mode: 'daily', auto_sync_at: '07:00' });
    const [asked, recorded] = [[], []];
    const deps = {
      ...w.deps,
      diagnostics: { record: (e) => recorded.push(e.code) },
      bankActivationRunner: async (_deps, job) => {
        asked.push(job.workspaceId);
        if (job.workspaceId === w.other) throw new Error('the worker died');
        return { ok: true, report: { ok: true } };
      },
    };
    const reports = await createScheduler(deps, { now: () => new Date('2026-07-20T10:00:00.000Z') }).bankTickOnce();
    assert.deepEqual(asked.toSorted(), [w.source, w.other, later].toSorted());
    assert.deepEqual(reports.map((r) => r.workspaceId).toSorted(), [w.source, later].toSorted(), 'the reports of the others are kept');
    assert.deepEqual(recorded.toSorted(), ['bank_activation_check_failed', 'bank_round_failed']);
    assert.ok(!asked.includes(copy));
  }));

test('J5: a bank row of the bundle does not push the errors of the other companies out of the log of this computer', async () => {
  const { recordDiagnostic, supportPaths, readJournal } = await import('../../dist/core/support/index.js');
  for (const checkedAt of ['2026-07-20T09:59:00.000Z', 'kein Datum']) {
    await world(async (w) => {
      must(run(w.deps, 'set_diagnostics', { workspaceId: w.other, capture: true }), 'a person keeps the log');
      const paths = supportPaths(w.support);
      const diagnostics = { record: (e) => recordDiagnostic({ paths, installRoot: w.dir }, e) };
      diagnostics.record({ kind: 'verb_error', at: '2026-07-20T08:00:00.000Z', code: 'unexpected_error', action: 'create_contact', error: new Error('beispiel') });
      const kept = () => readJournal(paths).entries.some((e) => e.action === 'create_contact');
      assert.ok(kept(), 'control: the entry is there');
      const bundle = w.backup();
      edit(bundle, (snap, ws) => {
        const connection = plant(snap, 'ebics_connection', ws, { id: 'ebicsconn_00000000-0000-4000-8000-000000000001', state: 'ini_sent', host_id: 'MUSTER', key_ref: null, auto_sync_mode: 'daily', auto_sync_at: '07:00' });
        plant(snap, 'ebics_activation_check', ws, { connection_id: connection.id, local_date: '2026-07-20', attempt: 1, retryable: 1, outcome_code: 'channel_unreachable', checked_at: checkedAt });
      });
      const copy = must(w.restore(bundle), 'restore').workspaceId;
      w.db.prepare("UPDATE ebics_connection SET auto_sync_mode = 'daily' WHERE workspace_id = ?").run(copy); // Repair: as above, a person turned it on
      let minute = 0;
      const scheduler = createScheduler({ ...w.deps, diagnostics, bankActivationRunner: async () => ({ ok: true, report: { ok: true } }) }, { now: () => new Date(Date.UTC(2026, 6, 20, 10, minute)) });
      for (; minute < 45; minute += 1) await scheduler.bankTickOnce().catch(() => []);
      assert.ok(kept(), `checked at "${checkedAt}": after 45 minutes the log holds ${JSON.stringify([...new Set(readJournal(paths).entries.map((e) => e.code))])} only`);
    });
  }
});
