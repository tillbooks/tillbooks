/**
 * Independent critic of D344 part 2, round 4: a send while another process acts, at every write transaction the send opens.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, must, FEE } from '../debtors/case-support.mjs';
import { tried, twoSeats } from './critic-d344-r4-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000 }, { daysOverdue: 30, feeMinor: 4000 }];

/** Three letters; `held` of them wait for more time at the start. */
function world(held, fees) {
  const w = book();
  w.policy(fees ? LEVELS : LEVELS.map(({ daysOverdue }) => ({ daysOverdue })));
  const names = ['Nord', 'Ost', 'West'];
  const customers = names.map((n) => w.customer(n));
  const docs = customers.map((c) => w.invoice(c));
  const { runId } = must(w.act('propose_dunning_run'));
  const { items } = must(w.act('issue_dunning_run', { runId, confirmed: true }));
  w.at('2026-06-12');
  for (let i = 0; i < held; i += 1) must(w.act('extend_invoice_due_date', { documentId: docs[i], newDueDate: '2026-06-20' }));
  return { w, customers, docs, runId, items };
}
const AGREED = `SELECT 1 FROM invoice_due_extension x WHERE x.document_id = ? AND x.new_due_date > '2026-06-01'
   AND x.seq = (SELECT MAX(y.seq) FROM invoice_due_extension y WHERE y.document_id = x.document_id)`;

for (const [fees, held] of [[true, 0], [true, 1], [true, 3], [false, 1]]) {
  test(`a send, ${held} letters held, ${fees ? 'fees booked' : 'no fees'}: another process acts before any of its transactions`, (t) => {
    let raced = 0;
    for (const [name, act] of [
      ['more time', (b, x, i) => b('extend_invoice_due_date', { documentId: x.docs[i], newDueDate: '2026-06-25' })],
      ['withdrawn', (b, x, i) => b('extend_invoice_due_date', { documentId: x.docs[i], takeBack: true })],
      ['fee reversed', (b, x) => b('dunning_fee_reverse', { runId: x.runId })],
      ['posted', (b, x, i) => b('mark_dunning_letter_posted', { runId: x.runId, debtorId: x.customers[i], postedOn: '2026-06-11', reason: 'Ging per Post' })],
      ['sent', (b, x) => b('send_dunning_run', { runId: x.runId, confirmed: true })],
    ]) for (const i of [0, 2]) for (let nth = 1; nth < 12; nth += 1) {
      const x = world(held, fees);
      const p = twoSeats(t, x.w);
      const what = `${name}, invoice ${i}, before transaction ${nth}`;
      const sent = [];
      let claimed = null;
      const relay = {
        send: (m) => {
          assert.equal(p.db.inTransaction, false, `${what}: a mail inside a transaction`);
          const k = ['nord', 'ost', 'west'].findIndex((n) => m.to.startsWith(n));
          if (claimed === null || !claimed.has(x.customers[k])) assert.equal(p.db.prepare(AGREED).get(x.docs[k]), undefined, `${what}: mailed against an agreement`);
          sent.push(m.to);
          return { ok: true, messageId: 'm' };
        },
      };
      p.a.deps.emailRelay = relay;
      p.b.deps.emailRelay = relay;
      const { answer, did } = p.beforeLock(
        (run) => tried(() => run('send_dunning_run', { runId: x.runId, confirmed: true })),
        (b) => {
          claimed = new Set(p.db.prepare("SELECT debtor_id AS d FROM dunning_item WHERE send_error = 'dispatching'").all().map((r) => r.d));
          act(b, x, i);
        },
        nth,
      );
      if (!did) break;
      raced += 1;
      assert.equal(answer.ok, true, `${what}: ${answer.error}`);
      assert.equal(new Set(sent).size, sent.length, `${what}: a letter mailed twice`);
      const rows = p.db.prepare('SELECT * FROM dunning_item').all();
      for (const r of rows) assert.ok(!(r.sent_at !== null && r.taken_back_on !== null), `${what}: sent and taken back`);
      const list = must(p.a.run('list_open_items'));
      assert.equal(list.reconciled, true, what);
      // The fee stands on the books exactly while a letter that asked for it still counts, or nobody reversed it.
      const feeOpen = list.items.reduce((s, r) => s + r.dunningFeeMinor, 0);
      const back = rows.filter((r) => r.taken_back_on !== null && r.fee_booked === 1 && r.fee_minor > 0).length;
      if (back > 0) assert.equal(feeOpen, 0, `${what}: a fee left for a letter taken back`);
      // Sent again, it comes to rest: nothing is stuck but a letter whose shared fee stands.
      const again = must(p.a.run('send_dunning_run', { runId: x.runId, confirmed: true }), what);
      assert.equal((again.heldForMoreTime ?? []).every((h) => h.reason === 'fee_shared'), true, `${what}: ${JSON.stringify(again.heldForMoreTime)}`);
      p.a.store.close();
      p.b.store.close();
    }
    t.diagnostic(`${raced} races`);
    assert.ok(raced >= 20);
  });
}

test('after a send took letters back with their fee, the day of that reversal is found as the day of a reversal by the verb', async () => {
  const { verbFeeMirrorDay, feeReversalAsOf } = await import('../../dist/core/dunning/feeChain.js');
  const x = world(3, true);
  assert.equal(must(x.w.act('send_dunning_run', { runId: x.runId, confirmed: true })).takenBack.length, 3);
  const ctx = { store: x.w.store, workspaceId: x.w.workspaceId };
  const run = x.w.store.db.prepare('SELECT * FROM dunning_run WHERE id = ?').get(x.runId);
  assert.equal(verbFeeMirrorDay(ctx, x.runId), '2026-06-12');
  assert.equal(feeReversalAsOf(ctx, run, '2026-06-11'), null);
  assert.notEqual(feeReversalAsOf(ctx, run, '2026-06-12'), null);
  x.w.ties('2026-06-12');
});
