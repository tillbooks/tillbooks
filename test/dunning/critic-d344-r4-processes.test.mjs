/**
 * Independent critic of D344 part 2, round 4: two real processes on one book, neither waiting for the other. One changes
 * proposed runs and agreements without a pause; the other proposes, issues and sends. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { handleRest } from '../../dist/api/rest.js';
import { book, must, FEE } from '../debtors/case-support.mjs';
import { tried, twoSeats } from './critic-d344-r4-support.mjs';

const url = (p) => JSON.stringify(fileURLToPath(new URL(`../../dist/${p}`, import.meta.url)));

test('two processes: every issued run books exactly what its letters ask for, with the last changes a person made', async (t) => {
  const w = book();
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 6, feeMinor: 3000 }, { daysOverdue: 7, feeMinor: 4000 }]);
  w.set('dunning.allow_level_skip', true);
  const customers = ['A', 'B', 'C', 'D', 'E', 'F'].map((c) => w.customer(c));
  const docs = customers.flatMap((c) => [1, 2, 3].map(() => w.invoice(c)));
  const p = twoSeats(t, w);
  p.a.store.db.pragma('busy_timeout = 5000');
  const other = spawn(process.execPath, ['--input-type=module', '-e', `
    import { getAction } from ${url('api/registry.js')};
    import { SqliteStore } from ${url('core/store/sqlite-store.js')};
    const clock = { now: () => '2026-06-20T12:00:00.000Z' };
    const store = new SqliteStore({ clock, location: ${JSON.stringify(p.location)} });
    const docs = ${JSON.stringify(docs)};
    let n = 0;
    const run = (verb, input) => getAction(verb).run({ store, clock, actor: 'studio', ids: { next: (x) => x + '_o' + (n += 1) } }, { workspaceId: ${JSON.stringify(w.workspaceId)}, idempotencyKey: 'o' + (n += 1), ...input });
    const did = {};
    let seed = 7;
    const r = (k) => (seed = (seed * 48271) % 2147483647) % k;
    process.on('message', () => { process.send(did); process.disconnect(); store.close(); process.exit(0); });
    const step = () => {
      const documentId = docs[r(docs.length)];
      const proposed = store.db.prepare("SELECT id FROM dunning_run WHERE status = 'proposed' LIMIT 1").get();
      const [verb, input] = proposed !== undefined && r(4) > 0
        ? [['dunning_run_edit', { runId: proposed.id, documentId, feeMinor: r(2) * 100 }], ['dunning_run_edit', { runId: proposed.id, documentId, level: 1 + r(3) }], ['dunning_run_exclude', { runId: proposed.id, documentId, putBack: r(2) === 0 }]][r(3)]
        : [['extend_invoice_due_date', { documentId, newDueDate: '2026-07-2' + r(9) }], ['extend_invoice_due_date', { documentId, takeBack: true }]][r(2)];
      let res;
      try { res = run(verb, input); } catch (e) { res = { ok: false, error: 'threw ' + (e.code ?? e.message) }; }
      const k = verb + ' ' + (res.ok ? 'ok' : res.error);
      did[k] = (did[k] ?? 0) + 1;
      setTimeout(step, r(3));
    };
    process.send('up');
    step();
  `], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  await once(other, 'message');
  const db = p.db;
  p.a.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  let issued = 0;
  let mailed = 0;
  const seen = {};
  for (let round = 0; round < 40; round += 1) {
    w.at(`2026-${round < 11 ? '06' : round < 42 ? '07' : '08'}-${String(round < 11 ? 20 + round : round - 10).padStart(2, '0')}`);
    const proposal = tried(() => p.a.run('propose_dunning_run'));
    if (proposal.ok !== true || proposal.runId === undefined || proposal.runId === null) continue;
    const { runId } = proposal;
    await new Promise((r) => setTimeout(r, 120));
    const run = tried(() => p.a.run('issue_dunning_run', { runId, confirmed: true }));
    seen[run.ok ? 'ok' : run.error] = (seen[run.ok ? 'ok' : run.error] ?? 0) + 1;
    if (!run.ok) {
      assert.ok(['nothing_to_issue'].includes(run.error), JSON.stringify(run));
      tried(() => p.a.run('discard_dunning_run', { runId }));
      continue;
    }
    issued += 1;
    const items = db.prepare('SELECT * FROM dunning_item WHERE run_id = ?').all(runId);
    const entry = db.prepare('SELECT fee_entry_id AS id FROM dunning_run WHERE id = ?').get(runId).id;
    const booked = entry === null ? 0 : db.prepare(`SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '1100'`).get(entry).n;
    assert.equal(booked, items.reduce((s, i) => s + i.demanded_fee_minor, 0), `round ${round}`);
    const out = db.prepare('SELECT DISTINCT document_id AS d FROM dunning_run_edit WHERE run_id = ?').all(runId);
    for (const { d } of out) {
      const last = (kind) => db.prepare(`SELECT kind, new_value AS v FROM dunning_run_edit WHERE run_id = ? AND document_id = ? AND kind IN (${kind}) ORDER BY seq DESC LIMIT 1`).get(runId, d);
      const item = items.find((i) => i.document_id === d);
      if (last("'taken_out', 'put_back'")?.kind === 'taken_out') assert.equal(item, undefined, 'taken out and still issued');
      const fee = last("'fee'");
      if (item !== undefined && fee !== undefined && last("'taken_out', 'put_back', 'fee'").kind === 'fee') assert.equal(item.fee_minor, Number(fee.v), 'the fee a person set');
    }
    const sent = must(p.a.run('send_dunning_run', { runId, confirmed: true }));
    mailed += sent.transmitted;
    assert.equal(must(p.a.run('list_open_items')).reconciled, true, `round ${round}`);
  }
  other.send('stop');
  const [did] = await once(other, 'message');
  t.diagnostic(JSON.stringify({ issued, mailed, seen, did }));
  assert.ok(issued >= 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE sent_at IS NOT NULL AND taken_back_on IS NOT NULL').get().n, 0);
  assert.equal(db.pragma('integrity_check')[0].integrity_check, 'ok');
});

test('an approval of the four acts whose card is looked at before the lock: what a second process can do in between', (t) => {
  const w = book();
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const nord = w.customer('Nord');
  const doc = w.invoice(nord);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: 1000, reasonCode: 'quality' })).heldBack;
  const p = twoSeats(t, w);
  let n = 0;
  const card = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `c${(n += 1)}`, ...input }, { ...p.a.deps, actor: 'agent' }).body.actionId;
  const answers = {};
  for (const [verb, input, meanwhile] of [
    ['extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-20' }, (b) => b('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-30' })],
    ['record_held_back', { heldBackId, amountMinor: 2000 }, (b) => b('settle_held_back', { heldBackId, outcome: 'paid' })],
    ['dunning_fee_reverse', { runId }, (b) => b('dunning_fee_reverse', { runId })],
  ]) {
    const actionId = card(verb, input);
    const entries = () => p.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
    let after;
    const { answer } = p.beforeLock((run) => tried(() => run('approve_drafted_action', { actionId })), (b) => {
      must(meanwhile(b), verb);
      after = entries();
    });
    answers[verb] = answer.ok ? 'acts on what stands now' : answer.error;
    assert.equal(entries(), after, `${verb} books nothing twice`);
    assert.equal(must(p.a.run('list_open_items')).reconciled, true);
  }
  t.diagnostic(JSON.stringify(answers));
});
