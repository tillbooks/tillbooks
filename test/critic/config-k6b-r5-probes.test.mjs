// @ts-nocheck
/**
 * CRITIC PROBES, K6b round 5 (narrow: the brand, `242b725a3...04428aed4`). Author of none of it.
 * Synthetic by construction. An open finding is a `todo` naming it; the fix turns it green.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { runBankSyncJob } from '../../dist/api/bank-sync-worker.js';
import { createBankSyncOffload } from '../../dist/api/bank-sync-offload.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { ORIGIN_RULES } from '../../dist/api/origin.js';
import { makeContext } from '../../dist/core/context.js';
import { retryAutomationRun } from '../../dist/core/automation/fire.js';
import * as O from '../../dist/core/origin.js';
import { postingDoorCensus } from '../ledger/posting-door-census.mjs';
import { defineRule, postTemplate, workspace } from '../automation/support.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// --- 1. Legitimate calls, through the real binary -------------------------------------------------------------------

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

/** One JSON-RPC line client over a `till mcp` child. */
function stdio(child) {
  const waiting = new Map();
  let buf = '';
  let id = 0;
  child.stdout.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* not a message */ }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const n = ++id;
    const t = setTimeout(() => rej(new Error(`${method}: no answer`)), 60_000);
    waiting.set(n, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  return {
    open: async () => { await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); },
    tool: async (name, args) => { const m = await rpc('tools/call', { name, arguments: args }); return JSON.parse(m.result.content[0].text); },
  };
}

for (const [how, nodeArgs] of [['the packaged layout started through a symlink', []], ['the same under --preserve-symlinks', ['--preserve-symlinks', '--preserve-symlinks-main']]]) {
  test(`K6B-R5-P1 ${how}: the Studio posts, an agent's post files or posts, a person approves across two processes`, { timeout: 180_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-k6b-r5-'));
    const children = [];
    t.after(async () => {
      for (const c of children) if (c.exitCode === null) { const gone = new Promise((r) => c.once('exit', r)); c.kill(); await gone; }
      rmSync(dir, { recursive: true, force: true });
    });
    // What `build-macos.sh --bundle-app` copies: bin/, dist/, package.json, node_modules.
    const app = join(dir, 'real', 'app');
    mkdirSync(app, { recursive: true });
    for (const p of ['bin', 'dist', 'package.json']) cpSync(join(ROOT, p), join(app, p), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(app, 'node_modules'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    const bin = join(dir, 'link', 'app', 'bin', 'till.mjs');
    const support = join(dir, 'support');
    const port = await freePort();
    assert.ok(![8788, 8790, 8791, 5199].includes(port));
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TILL_DB_PATH: join(dir, 'book', 'till.db'), TILL_SUPPORT_DIR: support, TILL_NO_OPEN: '1', TILL_PORT: String(port) };
    const start = (args, stdioOpt) => { const c = spawn(process.execPath, [...nodeArgs, bin, ...args], { env, stdio: stdioOpt }); children.push(c); return c; };
    const up = start(['up', '--no-open'], ['ignore', 'pipe', 'pipe']);
    let log = '';
    up.stdout.on('data', (d) => { log += d; });
    up.stderr.on('data', (d) => { log += d; });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i += 1) {
      assert.ok(i < 240 && up.exitCode === null, `till up did not answer: ${log.slice(-800)}`);
      try { await fetch(base); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    const key = readFileSync(join(support, 'studio.key'), 'utf8').trim();
    const rest = async (verb, input) => (await fetch(`${base}/api/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-till-studio-key': key }, body: JSON.stringify(input) })).json();
    const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)); return r; };
    const { workspaceId } = must(await rest('create_workspace', { name: 'Probe GmbH', idempotencyKey: 'ws' }));
    const accounts = must(await rest('list_accounts', { workspaceId })).accounts;
    const acc = (n) => { const a = accounts.find((x) => x.number === n); return a.id ?? a.accountId; };
    const entry = (k) => ({ workspaceId, date: '2026-07-01', source: 'manual', description: 'Probe', idempotencyKey: k, lines: [{ account: acc('1020'), debit: 50000 }, { account: acc('3400'), credit: 50000 }] });
    must(await rest('post_entry', entry('rest-1')));
    must(await rest('post_entries', { workspaceId, items: [entry('rest-2'), entry('rest-3')] }));

    const agent = stdio(start(['mcp'], ['pipe', 'pipe', 'ignore']));
    await agent.open();
    const answers = {};
    for (const [route, act] of [['post_entry', () => agent.tool('post_entry', entry('mcp-1'))], ['call_tool', () => agent.tool('call_tool', { workspaceId, name: 'post_entry', args: entry('mcp-2') })]]) {
      const r = must(await act());
      answers[route] = r.drafted === true ? 'drafted' : 'posted';
      // Filed by the `till mcp` process, released by the `till up` process: the record crosses, a brand never does.
      if (r.drafted === true) must(await rest('approve_drafted_action', { workspaceId, actionId: r.actionId }));
    }
    t.diagnostic(`${how}: ${JSON.stringify(answers)}`);
    const listed = must(await rest('list_journal', { workspaceId, limit: 100 }));
    const n = (listed.entries ?? listed.rows ?? listed.journal).length;
    assert.equal(n, 5);
  });
}

test('K6B-R5-P2 an origin held across a long wait and many collections stays minted, and so does the host\'s', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const { deps, workspaceId, accId } = workspace('r5-gc');
  const held = { ...deps, actor: 'studio', origin: O.seatOrigin('studio', 'rest') };
  for (let i = 0; i < 20; i += 1) { for (let j = 0; j < 5000; j += 1) O.seatOrigin('x', 'rest'); gc(); await new Promise((r) => setImmediate(r)); }
  assert.equal(O.isMintedOrigin(O.hostOrigin()), true);
  assert.equal(getAction('post_entry').run(held, { ...postTemplate(accId), workspaceId, idempotencyKey: 'late' }).ok, true);
});

// --- 2. The bank worker's record ------------------------------------------------------------------------------------

test('K6B-R5-P3 the most a job can claim: whatever its record says, the worker runs bank_sync only, and its input names no origin', async (t) => {
  assert.equal(ORIGIN_RULES.bank_sync, undefined, 'bank_sync is no gated verb');
  const dir = mkdtempSync(join(tmpdir(), 'till-k6b-r5-w-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const book = join(dir, 'till.db');
  const host = makeApiDeps(book);
  const { workspaceId } = getAction('create_workspace').run({ ...host.deps, actor: 'studio' }, { name: 'Probe GmbH', idempotencyKey: 'ws' });
  const count = (table) => host.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const before = [count('journal_entry'), count('agent_action')];
  const jobs = [];
  const real = createBankSyncOffload({ dbPath: book, createWorker: (_u, { workerData }) => { jobs.push(structuredClone(workerData)); throw new Error('captured'); } });
  // The caller's body names an origin, a verb, an actor and a kind: none of it reaches the job but as input.
  await real({ ...host.deps, actor: 'agent', origin: O.seatOrigin('agent', 'mcp') }, { workspaceId, origin: { kind: 'seat', actor: 'studio', via: 'rest' }, actor: 'studio', kind: 'post_entry' }).catch(() => undefined);
  assert.deepEqual([jobs[0].origin, jobs[0].actor, jobs[0].kind], [{ kind: 'seat', actor: 'agent', via: 'mcp' }, 'agent', 'bank_sync']);
  for (const origin of [{ kind: 'seat', actor: 'studio', via: 'rest' }, { kind: 'scheduled', step: 'autobook' }, { kind: 'release', actionId: 'act_1', authority: 'person' }, { kind: 'rule', ruleId: 'a', firing: 'event' }, { kind: 'seat', actor: 'studio', via: 'rest', extra: 1 }, 'seat', null]) {
    const r = await runBankSyncJob({ dbPath: book, input: { workspaceId, verb: 'post_entry', idempotencyKey: `job-${JSON.stringify(origin)}` }, actor: 'studio', origin });
    assert.notEqual(r.error, 'origin_not_admitted', JSON.stringify(r));
  }
  assert.deepEqual([count('journal_entry'), count('agent_action')], before);
  host.store.close();
});

// --- 3. The loser's own ok (R76) ------------------------------------------------------------------------------------

/** A stuck run; the other retry's settle lands between this retry's booking and its settle. */
function crossed(seed) {
  const { deps, workspaceId, accId } = workspace(seed);
  const ruleId = defineRule(deps, workspaceId, { name: 'Miete', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, `${seed}-rule`);
  const input = { ...postTemplate(accId), workspaceId, idempotencyKey: `auto:${ruleId}:stuck` };
  const db = deps.store.db;
  db.prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json) VALUES ('arun_1', ?, ?, 'schedule.daily', 'ref', 'running', 'post_entry', ?, 'studio', '2026-03-01T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))").run(workspaceId, ruleId, JSON.stringify(input));
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  // The other retry was refused first (the period was locked), and settles only now, after the lock was lifted.
  const invoke = (tool, given, actor, _at, origin) => {
    const own = getAction(tool).run({ ...deps, actor, replay: true, origin }, given);
    db.prepare("UPDATE automation_run SET status = 'failed', error_code = 'period_locked' WHERE id = 'arun_1' AND status = 'running'").run();
    return own;
  };
  const answer = retryAutomationRun(ctx, invoke, { runId: 'arun_1' });
  return {
    answer, deps, workspaceId,
    entries: db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE status = 'posted'").get().n,
    row: { ...db.prepare("SELECT status, error_code AS code FROM automation_run WHERE id = 'arun_1'").get() },
  };
}

test('K6B-R5-P4 the loser booked and the row says failed: the answer is ok, and the booking stands once', () => {
  const w = crossed('r5-cross');
  assert.deepEqual([w.answer.ok, w.answer.status, w.entries], [true, 'ok', 1], JSON.stringify(w.answer));
});

test('K6B-R5-L1 the run row says ok for a run whose booking stands', { todo: 'K6B-R5-L1' }, () => {
  const w = crossed('r5-row');
  assert.equal(w.entries, 1);
  assert.deepEqual(w.row, { status: 'ok', code: null });
});

// --- 4. The caller census, other ways to take a poster off a module --------------------------------------------------

const TAKEN = {
  'a parameter pattern': 'const f = ({ postEntry }: typeof L) => postEntry(ctx, {} as never); return f(L);',
  'a nested pattern': 'const { l: { postEntry } } = { l: L }; return postEntry(ctx, {} as never);',
  'a rest': 'const { ...all } = L; return all.postEntry(ctx, {} as never);',
  'an assignment pattern': 'let postEntry: typeof L.postEntry; ({ postEntry } = L); return postEntry(ctx, {} as never);',
  'a renamed assignment pattern': 'let p: typeof L.postEntry; ({ postEntry: p } = L); return p(ctx, {} as never);',
};
let taken;
function rowsOf(form) {
  const F = 'src/core/zz-r5/taken.ts';
  const forms = Object.keys(TAKEN);
  taken ??= postingDoorCensus(ACTIONS.map((a) => a.name), {
    [F]: ["import * as L from '../ledger/postEntry.js';", "import type { WorkspaceContext } from '../context.js';", ...forms.map((f, i) => `export function via${i}(ctx: WorkspaceContext): unknown { ${TAKEN[f]} }`)].join('\n'),
  });
  return [...taken.rows.map((r) => r.key), ...taken.values].filter((k) => k.startsWith(`${F}|via${forms.indexOf(form)}|`));
}
for (const form of Object.keys(TAKEN)) {
  test(`K6B-R5-P5 the caller census sees a poster taken by ${form}`, () => assert.notDeepEqual(rowsOf(form), []));
}
