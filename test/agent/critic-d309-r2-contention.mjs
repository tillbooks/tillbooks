/**
 * D309 critic, round 2: approvals while another process (a second Studio tab, the scheduler, the bank worker) writes
 * without a pause on the same file. `node test/agent/critic-d309-r2-contention.mjs` prints what each side was told, how
 * long the approval held the write lock, and whether anything was lost or booked twice. Invented data only.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';
import { ONE_TRANSACTION_APPROVALS } from '../../dist/core/agent/draftedActions.js';

const ids = { next: (kind) => `${kind}_${randomUUID()}` };
const [mode, location, workspaceId, outFile] = process.argv.slice(2);
if (mode === 'peer') {
  const fx = fixture();
  const deps = { ...fx.deps, ids, store: new SqliteStore({ location, clock: fx.deps.clock, holdFile: null }), actor: 'studio' };
  const said = { ok: 0, max: 0, refused: {} };
  const acc = (n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
  const [a, b] = [acc('6500'), acc('1000')];
  let stop = false;
  process.on('SIGTERM', () => { stop = true; });
  process.stdout.write('ready\n');
  const step = (n) => {
    if (stop) { writeFileSync(outFile, JSON.stringify(said)); process.exit(0); }
    const calls = [
      ['post_entry', { date: '2026-07-02', source: 'manual', description: `Gegenseite ${n}`, lines: [{ account: a, debit: 100 }, { account: b, credit: 100 }], idempotencyKey: `peer-${n}` }],
      ['run_due_automations', { idempotencyKey: `tick-${n}` }],
      ['run_due_recurring', { idempotencyKey: `rec-${n}` }],
    ];
    for (const [verb, input] of calls) {
      const t = performance.now();
      const r = getAction(verb).run(deps, { workspaceId, ...input });
      said.max = Math.max(said.max, performance.now() - t);
      if (verb === 'post_entry' && r.ok) said.ok += 1;
      if (!r.ok) said.refused[`${verb}:${r.error}`] = (said.refused[`${verb}:${r.error}`] ?? 0) + 1;
    }
    setImmediate(step, n + 1);
  };
  step(0);
} else {
  // The time the write lock is held, per verb, in memory.
  const held = {};
  const hold = (store, sink) => {
    const real = store.tx.bind(store);
    store.tx = (fn) => {
      if (store.db.inTransaction) return real(fn);
      const t = performance.now();
      try { return real(fn); } finally { sink(performance.now() - t); }
    };
  };
  for (const verb of ONE_TRANSACTION_APPROVALS) {
    const fx = fixture();
    const input = SCENARIOS[verb](fx);
    const S = (v, i = {}) => getAction(v).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...i });
    if (['post_cash_takings', 'sell_voucher', 'correct_vendor_bill_vat'].includes(verb)) { S('vat_seed_defaults'); S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }); S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }); fx.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1').run(); }
    const d = handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body;
    let max = 0;
    hold(fx.deps.store, (ms) => { max = Math.max(max, ms); });
    const r = S('approve_drafted_action', { actionId: d.actionId });
    held[verb] = `${max.toFixed(1)}${r.ok ? '' : ` ${r.error}`}`;
    fx.deps.store.close();
  }
  console.log('HELD ms', JSON.stringify(held));

  const dir = mkdtempSync(join(tmpdir(), 'till-crit-r2-'));
  try {
    const file = join(dir, 'book.db');
    const fx = fixture();
    fx.deps.store = new SqliteStore({ location: file, clock: fx.deps.clock, holdFile: null });
    fx.deps.ids = ids;
    const db = fx.deps.store.db;
    const ws = getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Zwei Prozesse GmbH', idempotencyKey: 'ws' }).workspaceId;
    const S = (v, i = {}) => getAction(v).run({ ...fx.deps, actor: 'studio' }, { workspaceId: ws, ...i });
    const A = (v, i = {}) => handleRest(v, { workspaceId: ws, ...i }, { ...fx.deps, actor: 'agent' }).body;
    const acc = (n) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, n).id;
    S('vat_seed_defaults'); S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendorId = S('create_contact', { partyRole: 'vendor', name: 'Synthetica Druck', idempotencyKey: 'v' }).contact.id;
    S('create_automation_rule', { name: 'Folge', trigger: { event: 'vendor_bill.posted' }, action: { tool: 'create_item', inputTemplate: { name: 'Folge', defaultUnitPriceMinor: 0 } }, idempotencyKey: 'rule' });
    const cards = [];
    for (let i = 0; i < 60; i += 1) {
      const lines = i % 10 === 0 ? { lines: Array.from({ length: 100 }, (_x, k) => ({ text: `Position ${k}`, amountMinor: 1081, taxCode: 'VST-M', accountId: acc('6500') })) } : { amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: acc('6500') };
      const b = S('create_vendor_bill', { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', ...lines, idempotencyKey: `b-${i}` });
      if (!b.ok) throw new Error(JSON.stringify(b));
      cards.push(A('post_vendor_bill', { vendorBillId: b.vendorBillId, idempotencyKey: `c-${i}` }).actionId);
    }
    const out = join(dir, 'peer.json');
    const peer = spawn(process.execPath, [fileURLToPath(import.meta.url), 'peer', file, ws, out], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => peer.stdout.once('data', r));
    const said = { ok: 0, refused: {}, max: 0 };
    let heldMax = 0;
    hold(fx.deps.store, (ms) => { heldMax = Math.max(heldMax, ms); });
    for (const actionId of cards) {
      const t = performance.now();
      const r = S('approve_drafted_action', { actionId });
      said.max = Math.max(said.max, performance.now() - t);
      if (r.ok) said.ok += 1;
      else said.refused[r.error] = (said.refused[r.error] ?? 0) + 1;
      // A person's clicks leave the other process room (without this the approvals starve it).
      await new Promise((go) => setTimeout(go, 5 + Math.random() * 25));
    }
    // One long approval: a wage journal of 1'000 lines.
    const long = Array.from({ length: 1000 }, (_x, k) => (k % 2 === 0 ? { accountNumber: '5000', debitMinor: 100 + k } : { accountNumber: '2260', creditMinor: 99 + k }));
    const w = A('wage_journal_post', { lines: long, entryDate: '2026-07-05', confirm: true, idempotencyKey: 'lohn' });
    const t0 = performance.now();
    const lohn = S('approve_drafted_action', { actionId: w.actionId });
    console.log('LONG wage journal, 1000 lines', lohn.ok, lohn.error ?? '', (performance.now() - t0).toFixed(0), 'ms');
    peer.kill('SIGTERM');
    await new Promise((r) => peer.once('exit', r));
    const them = JSON.parse(readFileSync(out, 'utf8'));
    const count = (sql) => db.prepare(sql).get().n;
    console.log('APPROVALS', JSON.stringify(said), 'longest wait and hold of an outermost transaction', heldMax.toFixed(1));
    console.log('PEER', JSON.stringify(them));
    console.log('ROWS', JSON.stringify({
      bills: count("SELECT COUNT(*) AS n FROM vendor_bill WHERE status = 'posted'"),
      billEntries: count('SELECT COUNT(DISTINCT entry_id) AS n FROM vendor_bill WHERE entry_id IS NOT NULL'),
      peerEntries: count("SELECT COUNT(*) AS n FROM journal_entry WHERE description LIKE 'Gegenseite%'"),
      allEntries: count('SELECT COUNT(*) AS n FROM journal_entry'),
      rules: count("SELECT COUNT(*) AS n FROM item WHERE name = 'Folge'"),
      waiting: count("SELECT COUNT(*) AS n FROM agent_action WHERE status = 'pending'"),
    }));
    console.log('CHAIN', JSON.stringify((({ entries: _e, rows: _r, events: _v, ...head }) => head)(S('get_audit_log', { limit: 1 }))).slice(0, 300));
    fx.deps.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
