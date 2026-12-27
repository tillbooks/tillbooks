// A44 step 1 (S1), the decision log and the request lifecycle at the database (FR9.01, FR9.02; US-A44.127 log part).
// approval_decision and approval_rule are append-only; a request's state moves one way and its identity is frozen;
// appendDecision honours §H-TENANT. Request rows are inserted as test setup: S1 has no verb that opens one (step 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { appendDecision, decisionsOf } from '../../dist/core/approvals/log.js';

function world() {
  const deps = freshDeps();
  const a = mintWorkspace(deps, 'Muster Holz AG', 'ws-a');
  const b = mintWorkspace(deps, 'Beispiel Velo GmbH', 'ws-b');
  const ctxA = makeContext(deps.store, { workspaceId: a.workspaceId, actor: 'user_anna', clock: deps.clock, ids: deps.ids });
  const ctxB = makeContext(deps.store, { workspaceId: b.workspaceId, actor: 'user_beat', clock: deps.clock, ids: deps.ids });
  return { deps, db: deps.store.db, ctxA, ctxB, a: a.workspaceId, b: b.workspaceId };
}

function openRequest(db, ws, id, over = {}) {
  const r = { kind: 'purchase_order', document_id: `po_${id}`, fingerprint: 'a44f1:aa', state: 'open', ...over };
  db.prepare(
    `INSERT INTO approval_request (id, workspace_id, kind, document_id, rule_id, rule_version, fingerprint, state, submitted_by, on_behalf_of, submitted_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 'user_anna', NULL, '2026-12-01T08:00:00Z')`,
  ).run(id, ws, r.kind, r.document_id, r.fingerprint, r.state);
}

function insertRule(db, ws, id, version) {
  db.prepare(
    `INSERT INTO approval_rule (workspace_id, id, version, kind, position, created_by, created_at) VALUES (?, ?, ?, 'purchase_order', 1, 'studio', '2026-12-01T08:00:00Z')`,
  ).run(ws, id, version);
}

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('appendDecision writes one row with the actor, the fingerprint seen and the rule the request ran under', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  const res = appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'approve', via: 'studio', fingerprint: 'a44f1:aa', comment: 'passt' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.decision.actor, 'user_anna');
  assert.equal(res.decision.fingerprint, 'a44f1:aa');
  assert.equal(res.decision.alone, false);
  const second = appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'revoke', via: 'phone', fingerprint: 'a44f1:aa', forActor: 'user_carla', reason: 'Telefon' });
  assert.equal(second.ok, true);
  assert.deepEqual(decisionsOf(t.ctxA, 'apr_1').map((d) => d.outcome), ['approve', 'revoke'], 'kept in the order made');
});

test('appendDecision refuses a bad outcome, a bad via and a missing fingerprint, and writes nothing', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  assert.equal(appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'maybe', via: 'studio', fingerprint: 'f' }).error, 'invalid_input');
  assert.equal(appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'approve', via: 'fax', fingerprint: 'f' }).error, 'invalid_input');
  assert.equal(appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'approve', via: 'studio', fingerprint: ' ' }).error, 'invalid_input');
  assert.equal(count(t.db, 'approval_decision'), 0);
});

test('§H-TENANT: a decision on another workspace\'s request is not_found and writes nothing; its log is invisible', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'approve', via: 'studio', fingerprint: 'a44f1:aa' });
  const before = count(t.db, 'approval_decision');
  const res = appendDecision(t.ctxB, { requestId: 'apr_1', outcome: 'reject', via: 'studio', fingerprint: 'a44f1:aa' });
  assert.equal(res.error, 'not_found');
  assert.equal(count(t.db, 'approval_decision'), before, 'zero rows');
  assert.deepEqual(decisionsOf(t.ctxB, 'apr_1'), []);
});

test('approval_decision is append-only: an UPDATE and a DELETE both abort', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  const { decision } = appendDecision(t.ctxA, { requestId: 'apr_1', outcome: 'approve', via: 'studio', fingerprint: 'a44f1:aa' });
  assert.throws(() => t.db.prepare("UPDATE approval_decision SET outcome = 'reject' WHERE id = ?").run(decision.id), /append_only/);
  assert.throws(() => t.db.prepare('DELETE FROM approval_decision WHERE id = ?').run(decision.id), /append_only/);
  assert.equal(decisionsOf(t.ctxA, 'apr_1')[0].outcome, 'approve');
});

test('approval_rule is append-only: a change is a new version, never an UPDATE or a DELETE', () => {
  const t = world();
  insertRule(t.db, t.a, 'apr_rule_1', 1);
  insertRule(t.db, t.a, 'apr_rule_1', 2);
  assert.throws(() => t.db.prepare('UPDATE approval_rule SET position = 9 WHERE id = ?').run('apr_rule_1'), /append_only/);
  assert.throws(() => t.db.prepare('DELETE FROM approval_rule WHERE id = ?').run('apr_rule_1'), /append_only/);
  assert.equal(count(t.db, 'approval_rule'), 2);
});

test('a request moves one way: open to a final state, approved back to open (a revoke), never out of a final state', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  const set = (state) => t.db.prepare('UPDATE approval_request SET state = ? WHERE id = ?').run(state, 'apr_1');
  set('approved');
  set('open');
  set('rejected');
  assert.throws(() => set('open'), /approval_request_state_one_way/);
  assert.throws(() => set('approved'), /approval_request_state_one_way/);
  assert.throws(() => t.db.prepare('DELETE FROM approval_request WHERE id = ?').run('apr_1'), /append_only/);
});

test('a request\'s identity is frozen: its document, fingerprint and submitter never change', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1');
  for (const col of ['document_id', 'fingerprint', 'submitted_by', 'kind', 'workspace_id']) {
    assert.throws(() => t.db.prepare(`UPDATE approval_request SET ${col} = 'x' WHERE id = ?`).run('apr_1'), /approval_request_frozen/, col);
  }
});

test('one live request per document: a second open request for the same document is refused, a closed one does not block', () => {
  const t = world();
  openRequest(t.db, t.a, 'apr_1', { document_id: 'po_same' });
  assert.throws(() => openRequest(t.db, t.a, 'apr_2', { document_id: 'po_same' }), /UNIQUE/);
  t.db.prepare("UPDATE approval_request SET state = 'withdrawn' WHERE id = 'apr_1'").run();
  openRequest(t.db, t.a, 'apr_3', { document_id: 'po_same' });
  openRequest(t.db, t.b, 'apr_4', { document_id: 'po_same' }); // another workspace's document of the same id
});

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('convention: log.ts is the only writer of approval_decision, and nothing in src updates a request (state.ts arrives with step 2)', () => {
  const files = walk('src');
  const inserts = files.filter((f) => /INSERT\s+INTO\s+approval_decision/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(inserts, [join('src', 'core', 'approvals', 'log.ts')]);
  const writers = files.filter((f) => /(UPDATE|DELETE\s+FROM)\s+approval_(decision|rule|request)\b/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(writers, []);
});
