/**
 * Independent critic of D344 part 2, round 3: the money of a run while somebody else changes it, and over random
 * histories. A test whose name starts with FINDING asserts what I think the rule must be; it is red on 4f148d6de3.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000, showInterest: true }, { daysOverdue: 30, feeMinor: 4000 }];

const debit1100 = (db, entryId) =>
  db.prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
               WHERE l.entry_id = ? AND a.number = '1100'`).get(entryId).n;

/**
 * Another process does `act` in the moment between what the issue read and the write lock it then takes (the reads stand
 * before `rememberIdempotent`). Two stores on one file, as the Studio and an MCP server have it.
 */
function whileIssuing(act, check) {
  const w = book();
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  const docs = ['Nord', 'Ost'].map((c) => w.invoice(w.customer(c)));
  const { runId } = must(w.act('propose_dunning_run'));
  const dir = mkdtempSync(join(tmpdir(), 'critic-r3-'));
  const location = join(dir, 'book.db');
  writeFileSync(location, w.store.db.serialize());
  const clock = { now: () => '2026-06-10T12:00:00.000Z' };
  let id = 0;
  const seat = (tag) => ({ store: new SqliteStore({ clock, location, busyTimeoutMs: 20 }), clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` } });
  const [a, b] = [seat('a'), seat('b')];
  let done = null;
  const locked = a.store.rememberIdempotent.bind(a.store);
  a.store.rememberIdempotent = (ws, key, verb, run) => {
    if (verb === 'issue_dunning_run' && done === null) {
      done = act((v, input) => getAction(v).run(b, { workspaceId: w.workspaceId, idempotencyKey: `b-${v}`, ...input }), runId, docs);
    }
    return locked(ws, key, verb, run);
  };
  const answer = getAction('issue_dunning_run').run(a, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'a' });
  must(done, 'the change of the other process');
  const problem = check({ db: a.store.db, answer, docs, runId, list: getAction('list_open_items').run(a, { workspaceId: w.workspaceId }) });
  a.store.close();
  b.store.close();
  rmSync(dir, { recursive: true, force: true });
  return problem === null ? [] : [problem];
}

test('FINDING: an invoice taken out by another process while the run is issued: no fee is booked for a letter that is not there', () => {
  const seen = whileIssuing(
    (call, runId, docs) => call('dunning_run_exclude', { runId, documentId: docs[0] }),
    ({ db, answer, runId, list }) => {
      if (!answer.ok) return null;
      const items = db.prepare('SELECT COALESCE(SUM(fee_minor), 0) AS n FROM dunning_item WHERE run_id = ? AND fee_booked = 1').get(runId).n;
      const booked = answer.feeEntryId === null ? 0 : debit1100(db, answer.feeEntryId);
      return items === booked && list.reconciled ? null : `entry on 1100 ${booked}, fees on the letters ${items}, list reconciled ${list.reconciled}`;
    },
  );
  assert.deepEqual(seen, []);
});

test('FINDING: a level or a fee changed by another process while the run is issued is what goes out, or the issue is refused', () => {
  const seen = whileIssuing(
    (call, runId, docs) => call('dunning_run_edit', { runId, documentId: docs[0], level: 2, feeMinor: 0 }),
    ({ db, answer, runId, docs }) => {
      if (!answer.ok) return null;
      const i = db.prepare('SELECT level, fee_minor AS fee, demanded_fee_minor AS demanded, deadline_days AS d FROM dunning_item WHERE run_id = ? AND document_id = ?').get(runId, docs[0]);
      return i.level === 2 && i.fee === 0 ? null : `accepted the change, then issued level ${i.level} with a fee of ${i.demanded}`;
    },
  );
  assert.deepEqual(seen, []);
});

test('FINDING: more time agreed by another process while the run is issued: no fee is booked for it', () => {
  const seen = whileIssuing(
    (call, _runId, docs) => call('extend_invoice_due_date', { documentId: docs[0], newDueDate: '2026-07-30' }),
    ({ db, answer, runId, docs }) => {
      if (!answer.ok) return null;
      const i = db.prepare('SELECT demanded_fee_minor AS fee FROM dunning_item WHERE run_id = ? AND document_id = ?').get(runId, docs[0]);
      return i === undefined ? null : `issued with a fee of ${i.fee} after the agreement`;
    },
  );
  assert.deepEqual(seen, []);
});

test('FINDING: more time withdrawn by another process while the run is sent: the letter that is right again is not taken back', () => {
  const w = book();
  w.policy(LEVELS);
  const doc = w.invoice(w.customer('Nord'));
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-20' }));
  const dir = mkdtempSync(join(tmpdir(), 'critic-r3-'));
  const location = join(dir, 'book.db');
  writeFileSync(location, w.store.db.serialize());
  const clock = { now: () => '2026-06-10T12:00:00.000Z' };
  let id = 0;
  const seat = (tag) => ({ store: new SqliteStore({ clock, location, busyTimeoutMs: 20 }), clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` }, emailRelay: { send: () => ({ ok: true, messageId: 'm' }) } });
  const [a, b] = [seat('a'), seat('b')];
  let done = null;
  const tx = a.store.tx.bind(a.store);
  a.store.tx = (run) => {
    if (done === null) done = getAction('extend_invoice_due_date').run(b, { workspaceId: w.workspaceId, documentId: doc, takeBack: true, idempotencyKey: 'b' });
    return tx(run);
  };
  const res = must(getAction('send_dunning_run').run(a, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'a' }));
  must(done, 'the other process');
  a.store.close();
  b.store.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(res.takenBack, undefined, 'taken back, and its fee reversed, after the agreement was withdrawn');
});
