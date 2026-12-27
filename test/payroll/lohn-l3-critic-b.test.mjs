// @ts-nocheck
// Independent code critic of Lohn slice L3, part b: what a restore, a restart, a second process, another workspace and
// the agent seat do with the new tables. Report: `docs/specs/critic/lohn-l3-code-critic.md`.
//
// SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN, wage, insurer and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import Database from 'better-sqlite3';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace } from '../api/support.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { rest, tableChecksums, checksumDiff } from './guard-support.mjs';
import { key, person, setup } from './lohn-l3-critic-support.mjs';

/** A file-backed book with one workspace that holds one row of every L3 kind, corrections and a carried waiver. */
function world(t, { live = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l3cb-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const clock = fixedClock('2027-01-04T08:00:00.000Z');
  const store = new SqliteStore({ location: bookPath, clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  const on = (ws) => (verb, input) => {
    const r = getAction(verb).run(deps, { workspaceId: ws, idempotencyKey: key(), ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const a = on(wa);
  if (live) {
    store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(wa);
    recordPromotion(store.db, wa);
  }
  const e = a('hr_employee_upsert', { employee: person(1) }).employeeId;
  a('payroll_profile_set', { employeeId: e, profile: { birthDate: '1960-03-02', sex: 'm', residenceCanton: 'BE', workCanton: 'BE' } });
  const kst = a('create_cost_center', { code: 'KST-31', name: 'Werkstatt' }).costCenterId;
  const c = a('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2027-01-01' });
  a('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: 2027, rates: [{ part: 'total', employeePct: '5' }] });
  const link = a('payroll_insurer_set', { record: 'link', contractId: c.contractId, employeeId: e, code: 'K1', validFrom: '2027-01-01' });
  a('payroll_insurer_set', { record: 'link', replaces: link.insurerRowId, code: 'K2', reason: 'Falscher Code' });
  const pay = (input) => a('payroll_person_pay_set', { employeeId: e, ...input });
  const base = pay({ kind: 'basis', basis: 'monthly', amountMinor: 250000, validFrom: '2027-01-01', costCenterId: kst });
  pay({ replaces: base.personPayId, amountMinor: 260000, reason: 'Vertrag falsch erfasst' });
  pay({ kind: 'recurring', direction: 'deduction', label: 'Parkplatz', accountNumber: '3600', amountMinor: 5000, validFrom: '2027-01-01' });
  pay({ kind: 'bvg_plan', plan: 'Kader', contractId: c.contractId, validFrom: '2027-01-01' });
  pay({ kind: 'ahv_waiver' });
  a('payroll_year_open', { year: 2028, confirm: true });
  return { dir, deps, store, wa, on, e, bookPath };
}

const IDS = ['personPayId', 'insurerRowId', 'employeeId', 'replaces', 'carriedFrom', 'contractId', 'itemId', 'costCenterId'];
const blank = (v) => JSON.stringify(v, (k, x) => (IDS.includes(k) ? null : x));
/** The history as a set: its order is the claim of C27. */
const sorted = (r) => ({ ...r, history: [...r.history].sort((x, y) => (blank(x) < blank(y) ? -1 : 1)) });

/** What a workspace reads about its person and its insurers, without the ids a restore may re-mint. */
function meaning(on, ws, employeeId) {
  const names = new Map();
  const strip = (v) =>
    JSON.parse(
      JSON.stringify(v, (k, x) => {
        if (IDS.includes(k) && typeof x === 'string') {
          if (!names.has(x)) names.set(x, `id${names.size}`);
          return names.get(x);
        }
        return x;
      }),
    );
  const out = [];
  for (const asOf of ['2027-06-01', '2028-06-01']) {
    out.push(strip(sorted(on(ws)('payroll_person_pay_get', { employeeId, asOf, history: true }))), strip(sorted(on(ws)('list_payroll_insurers', { asOf, history: true }))));
  }
  return out;
}

for (const live of [false, true]) {
  test(`C${live ? 20 : 19} a restore into a new workspace keeps every L3 row's meaning in the ${live ? 'live' : 'shadow'} realm: person, contract, replaced row, carried waiver, confirmed year`, (t) => {
    const w = world(t, { live });
    const before = meaning(w.on, w.wa, w.e);
    assert.equal(JSON.stringify(before).includes('reference_missing'), false);
    const backup = w.on(w.wa)('create_backup', {});
    const wb = w.on(w.wa)('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Muster Lohn AG Kopie', confirmed: true }).workspaceId;
    if (live && w.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_promotions WHERE workspace_id = ?').get(wb).n === 0) recordPromotion(w.store.db, wb);
    const eb = w.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ?').get(wb).id;
    assert.notEqual(eb, w.e);
    assert.deepEqual(meaning(w.on, wb, eb), before);
    assert.deepEqual(meaning(w.on, w.wa, w.e), before, 'the source is untouched');
    assert.equal(w.on(wb)('payroll_year_open', { year: 2028, confirm: true }).unchanged, true, 'the confirmed year is known in the restored workspace');
    // A correction in the restored workspace names its own rows only.
    const row = w.on(wb)('payroll_person_pay_get', { employeeId: eb, asOf: '2027-06-01' }).employments[0];
    w.on(wb)('payroll_person_pay_set', { employeeId: eb, replaces: row.personPayId, amountMinor: 270000, reason: 'Kopie' });
    assert.deepEqual(meaning(w.on, w.wa, w.e), before);
  });
}

test('C21 idempotency across a restart: the same key answers the same row after the book is closed and opened, changed arguments are refused, one row stands', (t) => {
  const w = world(t);
  const input = { workspaceId: w.wa, employeeId: w.e, kind: 'other_jobs', pct: '40', validFrom: '2027-01-01', idempotencyKey: 'l3c-restart' };
  const first = getAction('payroll_person_pay_set').run(w.deps, input);
  assert.equal(first.ok, true);
  const again = new SqliteStore({ location: w.bookPath, clock: w.deps.clock });
  t.after(() => again.close());
  const deps = { ...w.deps, store: again, ids: sequenceIdGen('r') };
  assert.deepEqual(getAction('payroll_person_pay_set').run(deps, input), first);
  assert.deepEqual(getAction('payroll_person_pay_set').run(deps, { ...input, pct: '60' }).fields, ['pct']);
  assert.equal(getAction('payroll_person_pay_get').run(deps, { workspaceId: w.wa, employeeId: w.e, asOf: '2027-02-01', history: true }).history.filter((r) => r.kind === 'other_jobs').length, 1);
});

test('C22 two processes write the same twelve statements at once: exactly one row stands, the other is person_pay_overlap', async (t) => {
  const w = world(t);
  const dist = new URL('../../dist/', import.meta.url).href;
  const child = (k) =>
    new Promise((resolve, reject) => {
      const code = `
        const { SqliteStore } = await import('${dist}core/store/sqlite-store.js');
        const { fixedClock } = await import('${dist}core/clock.js');
        const { getAction } = await import('${dist}api/registry.js');
        const clock = fixedClock('2027-01-04T08:00:00.000Z');
        const store = new SqliteStore({ location: ${JSON.stringify(w.bookPath)}, clock });
        let n = 0;
        const deps = { store, clock, ids: { next: (p) => p + '_${k}' + (n += 1) }, actor: 'studio', embedder: true, identitySource: 'local_client' };
        const out = [];
        for (let m = 1; m <= 12; m += 1) {
          const day = '2029-' + String(m).padStart(2, '0') + '-01';
          const r = getAction('payroll_person_pay_set').run(deps, { workspaceId: ${JSON.stringify(w.wa)}, employeeId: ${JSON.stringify(w.e)}, kind: 'other_jobs', pct: '1', validFrom: day, idempotencyKey: '${k}-' + m });
          out.push(r.ok ? 'ok' : r.error);
        }
        store.close();
        process.stdout.write(JSON.stringify(out));`;
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      let bad = '';
      p.stdout.on('data', (d) => (text += d));
      p.stderr.on('data', (d) => (bad += d));
      p.on('close', (c) => (c === 0 ? resolve(JSON.parse(text)) : reject(new Error(bad))));
    });
  const [x, y] = await Promise.all([child('x'), child('y')]);
  for (let i = 0; i < 12; i += 1) assert.deepEqual([x[i], y[i]].sort(), ['ok', 'person_pay_overlap'], `month ${i + 1}`);
  const rows = w.on(w.wa)('payroll_person_pay_get', { employeeId: w.e, asOf: '2029-12-31', history: true }).history.filter((r) => r.kind === 'other_jobs');
  assert.equal(rows.length, 12);
});

test("C23 another person's row, another record and a withdrawn row in replaces are refused and write nothing", (t) => {
  const w = setup(t, { file: true });
  const { p1, p2 } = w.fx.people;
  const mine = w.basis(p1, 600000, '2026-01-01');
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: p2, replaces: mine.personPayId, amountMinor: 1, reason: 'x' }).body.error, 'not_found');
  const gone = w.pay({ employeeId: p1, replaces: mine.personPayId, withdraw: true, reason: 'Irrtum' });
  for (const id of [mine.personPayId, gone.personPayId]) assert.equal(w.raw('payroll_person_pay_set', { employeeId: p1, replaces: id, amountMinor: 1, reason: 'x' }).body.error, 'row_already_replaced');
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster', validFrom: '2026-01-01' });
  assert.equal(w.raw('payroll_insurer_set', { record: 'link', replaces: c.insurerRowId, withdraw: true, reason: 'x' }).body.field, 'record');
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: p1, replaces: c.insurerRowId, withdraw: true, reason: 'x' }).body.error, 'not_found');
  assert.deepEqual([w.rows('person_pay').length, w.rows('insurers').length], [2, 1]);
});

test('C24 the agent seat: an L3 write is person_only, explain_permission says so, no salary value reaches an agent table; a read is traced by field names', (t) => {
  const w = setup(t, { file: true });
  const { p1 } = w.fx.people;
  w.basis(p1, 612345, '2026-01-01');
  const agent = { ...w.fx.deps, actor: 'agent' };
  const ask = (verb, input) => handleRest(verb, { workspaceId: w.fx.workspaceId, ...input }, agent).body;
  const input = { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 765432, validFrom: '2027-01-01', reason: 'geheim 765432', idempotencyKey: 'l3c-agent' };
  const before = w.rows('person_pay').length;
  assert.equal(ask('payroll_person_pay_set', input).error, 'person_only');
  assert.equal(ask('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'geheim 765432', validFrom: '2026-01-01', idempotencyKey: 'l3c-agent-2' }).error, 'person_only');
  assert.equal(ask('payroll_year_open', { year: 2027, confirm: true, idempotencyKey: 'l3c-agent-3' }).error, 'person_only');
  const said = ask('explain_permission', { verb: 'payroll_person_pay_set', input });
  assert.deepEqual([said.verdict, JSON.stringify(said).includes('765432')], ['refuse', false], JSON.stringify(said).slice(0, 400));
  ask('payroll_person_pay_get', { employeeId: p1, asOf: '2026-06-01' });
  assert.equal(w.rows('person_pay').length, before);
  const tables = w.fx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'agent_%' OR name = 'audit_log')").all().map((r) => r.name);
  const text = tables.map((n) => JSON.stringify(w.fx.db.prepare(`SELECT * FROM "${n}"`).all())).join('\n');
  for (const needle of ['765432', '612345', 'geheim']) assert.equal(text.includes(needle), false, needle);
});

test('C25 a preview writes nothing in either realm: no row, no key, no table, no file', (t) => {
  for (const live of [false, true]) {
    const w = setup(t, live ? { live } : { file: true });
    const { p1 } = w.fx.people;
    const book = tableChecksums(w.fx.db);
    const input = { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, validFrom: '2026-01-01', idempotencyKey: 'l3c-preview' };
    assert.equal(rest(w.fx, 'payroll_person_pay_set', { ...input, preview: true }).body.preview, true);
    assert.deepEqual(checksumDiff(book, tableChecksums(w.fx.db)), []);
    if (!live) assert.throws(() => w.rows('person_pay'), /unable to open|ENOENT/i);
    // The key is still free for the real write.
    assert.equal(typeof rest(w.fx, 'payroll_person_pay_set', input).body.personPayId, 'string');
  }
});

test('C26 R-L53: the order of the employments (who takes the ceiling first) does not turn when the first one is corrected', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  const first = w.basis(p1, 800000, '2026-01-01');
  w.pay({ employeeId: p1, kind: 'basis', basis: 'hourly', amountMinor: 3500, employment: 2, validFrom: '2026-01-01' });
  const order = () => w.get(p1, '2026-06-01').employments.map((e) => e.employment);
  assert.deepEqual(order(), [1, 2]);
  w.pay({ employeeId: p1, replaces: first.personPayId, amountMinor: 810000, reason: 'Tippfehler' });
  assert.deepEqual(order(), [1, 2]);
});

test('C27 a restore of live rows keeps the write order the engine reads by (ORDER BY rowid)', (t) => {
  const w = world(t, { live: true });
  const kinds = (ws, e) => w.on(ws)('payroll_person_pay_get', { employeeId: e, asOf: '2027-06-01', history: true }).history.map((r) => [r.kind, r.amountMinor ?? null]);
  const backup = w.on(w.wa)('create_backup', {});
  const wb = w.on(w.wa)('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Muster Lohn AG Kopie', confirmed: true }).workspaceId;
  if (w.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_promotions WHERE workspace_id = ?').get(wb).n === 0) recordPromotion(w.store.db, wb);
  assert.deepEqual(kinds(wb, w.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ?').get(wb).id), kinds(w.wa, w.e));
});

test('C28 US-Q04.32: a month settled by the run with a negative net carried forward is not re-opened by a small-wage request', (t) => {
  const w = setup(t);
  const a = w.older(8, '1990-04-04');
  w.setting('payroll.negative_net', 'carry_forward');
  w.payWage(a, '2027-09', '2027-09-24');
  w.at('2027-10-25');
  w.call('payroll_net_pay', {
    runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true,
    lines: [{ employeeId: a, netMinor: -8000 }, { employeeId: w.fx.people.p1, netMinor: 423133 }],
  });
  w.at('2027-11-10');
  assert.equal(w.pay({ employeeId: a, kind: 'small_wage' }).validFrom, '2027-11-01');
});

test('C29 a backup whose shadow file is of generation 1 is restored, reads empty L3 tables and takes L3 writes', (t) => {
  const w = world(t);
  const file = shadowPathOf(w.bookPath, w.wa);
  const db = new Database(file);
  for (const n of ['insurers', 'person_pay', 'years']) db.exec(`DROP TABLE payroll_shadow_${n}`);
  db.pragma('user_version = 1');
  db.close();
  const backup = w.on(w.wa)('create_backup', {});
  const restored = w.on(w.wa)('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Muster Lohn AG Kopie', confirmed: true });
  assert.equal(restored.shadowCarried, true);
  const e = w.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ?').get(restored.workspaceId).id;
  const on = w.on(restored.workspaceId);
  assert.deepEqual(on('payroll_person_pay_get', { employeeId: e, asOf: '2027-06-01', history: true }).history, []);
  on('payroll_person_pay_set', { employeeId: e, kind: 'other_jobs', pct: '20', validFrom: '2027-01-01' });
  assert.equal(on('payroll_person_pay_get', { employeeId: e, asOf: '2027-06-01' }).otherJobs.pct, '20');
});

test('C30 L3 row (r3 R1, R2): under payroll.export_fields = all the next export of a book with pay, waiver, insurers and an opened year equals its twin without them, CSV and JSON', (t) => {
  const export_ = (busy) => {
    const w = setup(t);
    const a = w.older(9, '1960-03-02');
    w.setting('payroll.export_fields', 'all');
    w.at('2027-02-28');
    const files = [];
    // The probe's own keys are pinned, so both books spend the same ones.
    const take = (month, format) => {
      const { body } = rest(w.fx, 'payroll_handoff_export', { month, format, idempotencyKey: `x-${month}-${format}` });
      const file = rest(w.fx, 'files_get_content', { fileId: body.artifactDocumentId }).body;
      files.push({ ...body, text: Buffer.from(file.contentBase64, 'base64').toString('utf8') });
    };
    for (const format of ['csv', 'json']) take('2027-02', format);
    if (busy) {
      for (const [p, amount] of [['p1', 600000], ['p2', 520000], ['p3', 433333]]) w.basis(w.fx.people[p], amount, '2027-01-01');
      w.pay({ employeeId: a, kind: 'ahv_waiver' });
      const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster', validFrom: '2027-01-01' });
      w.call('payroll_insurer_set', { record: 'link', contractId: c.contractId, employeeId: a, code: 'A1', validFrom: '2027-01-01' });
      w.at('2027-03-02');
      assert.equal(w.call('payroll_year_open', { year: 2028, confirm: true }).waiversCarried, 1);
    }
    w.at('2027-03-31');
    for (const format of ['csv', 'json']) take('2027-03', format);
    return files;
  };
  const quiet = export_(false);
  assert.ok(quiet.every((r) => r.ok === true), JSON.stringify(quiet).slice(0, 300));
  assert.ok(quiet.every((r) => r.text.includes('Probenhalder')), 'the file bytes are compared');
  assert.equal(JSON.stringify(export_(true)), JSON.stringify(quiet));
});

test('C31 a raw environment copy carries the L3 rows: the person re-minted, the replaced rows, the contract and the carried waiver still resolve', (t) => {
  const w = world(t);
  const a = w.on(w.wa);
  a('settings_set', { key: 'environments.masked_copies', value: 'on' });
  a('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true });
  const target = join(w.deps.supportDir, 'environments', 'dst', 'till.db');
  const ids = (sql) => {
    const db = new Database(target, { readonly: true });
    try {
      return db.prepare(sql).all().map((r) => r.id);
    } finally {
      db.close();
    }
  };
  const before = ids('SELECT id FROM workspace');
  assert.equal(a('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true }).shadowCarried, true);
  const ws = ids('SELECT id FROM workspace').find((id) => !before.includes(id));
  const file = new Database(shadowPathOf(target, ws), { readonly: true });
  const rows = (n) => file.prepare(`SELECT * FROM payroll_shadow_${n} ORDER BY rowid`).all();
  const pay = rows('person_pay');
  const insurers = rows('insurers');
  const people = ids('SELECT id FROM employee');
  file.close();
  assert.equal(pay.length, 6);
  assert.ok(pay.every((r) => people.includes(r.employee_id) && r.workspace_id === ws));
  for (const list of [pay, insurers]) for (const r of list) if (r.replaces_id !== null) assert.ok(list.some((o) => o.id === r.replaces_id), r.id);
  assert.ok(pay.some((r) => r.carried_from !== null && pay.some((o) => o.id === r.carried_from)));
  assert.ok(insurers.some((r) => r.record === 'contract' && r.contract_id === pay.find((o) => o.kind === 'bvg_plan').contract_id));
});

test('C32 explain_permission does not promise a salary write to a seat without hr.sensitive: it refuses, or says that the verb still checks', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.withoutSensitive();
  const input = { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 1000, validFrom: '2026-05-01' };
  assert.equal(w.raw('payroll_person_pay_set', input).body.error, 'permission_denied');
  const said = w.read('explain_permission', { verb: 'payroll_person_pay_set', input });
  assert.ok(said.verdict === 'refuse' || said.beforeVerbChecks === true, JSON.stringify(said).slice(0, 500));
});

test('C33 R-L52: a wage taken whole by an advance is a paid wage, and it decides the small-wage request (mutant M7)', (t) => {
  const w = setup(t);
  const a = w.older(6, '1990-04-04');
  w.payWage(a, '2027-09', '2027-09-24');
  w.at('2027-10-05');
  w.call('payroll_advance_post', { employeeId: a, amountMinor: 180000, bankAccountId: w.fx.bankAccountId, date: '2027-10-05', confirm: true });
  w.at('2027-10-25');
  w.call('payroll_net_pay', {
    runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true,
    lines: [{ employeeId: a, netMinor: 180000 }, { employeeId: w.fx.people.p1, netMinor: 423133 }],
  });
  assert.equal(w.fx.db.prepare("SELECT COUNT(*) AS n FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id WHERE i.employee_id = ? AND r.run_month = '2027-10'").get(a).n, 0, 'nothing was wired to the person');
  w.at('2027-11-10');
  assert.equal(w.pay({ employeeId: a, kind: 'small_wage' }).validFrom, '2027-11-01');
});

test('C34 every L3 write leaves one row in the shadow audit chain, naming the row and the act (mutant M29)', (t) => {
  const w = setup(t, { file: true });
  const { p1 } = w.fx.people;
  const set = w.basis(p1, 600000, '2026-01-01').personPayId;
  const fixed = w.pay({ employeeId: p1, replaces: set, amountMinor: 610000, reason: 'Tippfehler' }).personPayId;
  const gone = w.pay({ employeeId: p1, replaces: fixed, withdraw: true, reason: 'Irrtum' }).personPayId;
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster', validFrom: '2026-01-01' }).insurerRowId;
  const y = w.call('payroll_year_open', { year: 2027, confirm: true }).yearId;
  const seen = w.rows('audit').filter((r) => /person_pay|insurer|year/.test(r.entity_kind)).map((r) => [r.entity_kind, r.entity_id, r.action]);
  assert.deepEqual(seen, [
    ['payroll_person_pay', set, 'set'], ['payroll_person_pay', fixed, 'correct'], ['payroll_person_pay', gone, 'withdraw'],
    ['payroll_insurer', c, 'contract'], ['payroll_year', y, 'open'],
  ]);
});
