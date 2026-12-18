#!/usr/bin/env node
/**
 * Smoke test of an INSTALLED tillbooks package, the way a person or an agent uses it:
 *
 *   1. `till version` answers and names the expected version (optional `--expect <version>`).
 *   2. `till mcp` answers the MCP handshake on stdio, lists its tools and runs one read tool.
 *   3. `till up --no-open` serves the Studio over HTTP on a free port.
 *   4. The book file appears at TILL_DB_PATH (a real path in a temp folder, not :memory:).
 *
 *   node scripts/smoke-installed.mjs --bin <path to the installed bin/till.mjs> [--expect 1.0.0-beta.10]
 *
 * It spawns `node <bin>` directly (never a .cmd shim through a shell), so a kill reaches the real process on
 * Windows too. Written for the Windows check in .github/workflows/install-smoke.yml; it runs the same on macOS
 * and Linux. It needs nothing but Node and the installed package, and it writes only inside its own temp folder.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const bin = arg('--bin') ? resolve(arg('--bin')) : undefined;
const expect = arg('--expect');
if (!bin || !existsSync(bin)) {
  console.error(`smoke: --bin must name the installed bin/till.mjs (got ${bin ?? 'nothing'})`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), 'till-smoke-'));
const children = [];
let failed = false;
const ok = (step, detail = '') => console.log(`ok    ${step}${detail ? `: ${detail}` : ''}`);
const fail = (step, detail) => {
  failed = true;
  console.log(`FAIL  ${step}: ${detail}`);
};

function env(extra) {
  return { ...process.env, TILL_NO_OPEN: '1', HOME: root, USERPROFILE: root, ...extra };
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stepVersion() {
  const r = spawnSync(process.execPath, [bin, 'version'], { env: env({}), encoding: 'utf8', timeout: 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.status !== 0) return fail('till version', `exit ${r.status}: ${out.slice(0, 400)}`);
  if (expect && !out.includes(expect)) return fail('till version', `expected ${expect}, got "${out}"`);
  ok('till version', out);
}

async function stepMcp() {
  const db = join(root, 'mcp', 'till.db');
  const child = spawn(process.execPath, [bin, 'mcp'], {
    env: env({ TILL_DB_PATH: db }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const call = (method, params) =>
    new Promise((res, rej) => {
      const id = nextId++;
      const t = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`${method}: no answer in 60 s; stderr: ${stderr.slice(-400)}`));
      }, 60_000);
      pending.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    const init = await call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'till-smoke', version: '1' },
    });
    if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    ok('till mcp handshake', init.result?.serverInfo?.name ?? 'no server name');
    const list = await call('tools/list', {});
    const tools = list.result?.tools ?? [];
    if (tools.length < 10) throw new Error(`tools/list returned ${tools.length} tools`);
    ok('till mcp tools/list', `${tools.length} tools`);
    const name = tools.some((t) => t.name === 'get_api_catalog') ? 'get_api_catalog' : undefined;
    if (!name) throw new Error('tools/list has no get_api_catalog');
    const res = await call('tools/call', { name, arguments: {} });
    if (res.error || res.result?.isError) throw new Error(`${name}: ${JSON.stringify(res.error ?? res.result).slice(0, 400)}`);
    ok(`till mcp tools/call ${name}`);
  } catch (e) {
    fail('till mcp', e.message);
  } finally {
    child.kill();
  }
}

async function stepUp() {
  const db = join(root, 'up', 'till.db');
  const port = await freePort();
  const child = spawn(process.execPath, [bin, 'up', '--no-open'], {
    env: env({ TILL_DB_PATH: db, TILL_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  let exited = null;
  child.on('exit', (code) => (exited = code));
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 90_000;
  let last = '';
  while (Date.now() < deadline) {
    if (exited !== null) break;
    try {
      const r = await fetch(url);
      const body = await r.text();
      if (r.ok && /<html/i.test(body)) {
        ok('till up serves the Studio', url);
        break;
      }
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = e.cause?.code ?? e.message;
    }
    await sleep(1000);
  }
  if (exited !== null) fail('till up', `exited with ${exited}: ${log.slice(-600)}`);
  else if (Date.now() >= deadline) fail('till up', `no Studio at ${url} in 90 s (last: ${last}): ${log.slice(-600)}`);
  if (existsSync(db)) ok('book file created', db);
  else fail('book file created', `${db} does not exist after till up`);
  child.kill();
}

try {
  console.log(`smoke: ${process.platform} ${process.arch}, node ${process.version}, bin ${bin}`);
  await stepVersion();
  await stepMcp();
  await stepUp();
} finally {
  for (const c of children) if (c.exitCode === null) c.kill();
  await sleep(500);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // a file still held open on Windows must not turn a pass into a fail
  }
}
console.log(failed ? 'smoke: FAILED' : 'smoke: passed');
process.exit(failed ? 1 : 0);
