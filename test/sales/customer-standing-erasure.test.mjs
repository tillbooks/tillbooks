// @ts-nocheck
// D343 with US-C00.6 and US-C00.9: a reason typed about a customer usually names nobody, so no sweep for a name finds
// it. After an erasure no table of the book may still hold one, a stored answer or an agent's recorded call included.
import assert from 'node:assert/strict';
import test from 'node:test';

import { world } from './customer-standing-support.mjs';

/** Every (table, column) of the book whose text still holds `word`. */
function holders(w, word) {
  const out = [];
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const c of w.store.db.prepare(`PRAGMA table_info("${name}")`).all()) {
      const n = w.store.db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`).get(`%${word}%`).n;
      if (n > 0) out.push(`${name}.${c.name}`);
    }
  }
  return out;
}

const WORDS = {
  first: 'Streit um die Werkstatt',
  single: 'Burnout',
  block: 'Lebt in Trennung',
  remark: 'Kommt im Herbst zurück',
  quote: 'Bruder zahlt die Rechnung',
  limit: 'Erbschaft ist unterwegs',
  asked: 'Hat am Telefon geweint',
  note: 'Bank sagt etwas anderes',
};

/** A customer with every kind of typed reason: two blocks that were replaced, one that stands, an override, a limit. */
function customerWithReasons(w, name) {
  const id = w.customer(name);
  w.block(id, 'all', WORDS.first);
  w.block(id, 'all', WORDS.single);
  w.must('contacts_set_standing', { contactId: id, blockScope: 'all', blockReason: WORDS.block, remark: WORDS.remark, idempotencyKey: w.key('st') });
  const quote = w.must('create_document', w.doc('quote', id, { overrideReason: WORDS.quote })).document.id;
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, quote);
  w.must('contacts_set_credit_limit', { contactId: id, limitMinor: 500000, reason: WORDS.limit, idempotencyKey: w.key('l') });
  const request = w.store.db.prepare('SELECT id FROM contact_limit_change WHERE workspace_id = ? AND contact_id = ?').get(w.workspaceId, id).id;
  // What an agent sent, as its trace and its drafts keep it: some name the person, some only the document or the request.
  const call = (verb, args) =>
    w.store.db
      .prepare(`INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at) VALUES (?, ?, 'turn', 0, ?, 'write', ?, 'x', 'x', 0, 1, ?)`)
      .run(w.key('call'), w.workspaceId, verb, JSON.stringify(args), '2026-07-16T08:00:00.000Z');
  const draft = (verb, payload) =>
    w.store.db
      .prepare(`INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'x', ?, ?, 'executed', ?, ?)`)
      .run(w.key('action'), w.workspaceId, verb, JSON.stringify(payload), w.key('ak'), '2026-07-16T08:00:00.000Z');
  call('contacts_set_standing', { contactId: id, blockScope: 'all', blockReason: WORDS.single });
  call('quote_send', { quoteId: quote, overrideCustomer: true, overrideReason: WORDS.asked });
  call('contacts_set_credit_limit', { contactId: id, limitMinor: 700000, reason: WORDS.asked });
  call('contacts_decide_credit_limit', { requestId: request, decision: 'reject', note: WORDS.note });
  call('call_tool', { name: 'contacts_set_credit_limit', args: { contactId: id, limitMinor: 700000, reason: WORDS.asked } });
  call('call_tool', { name: 'contacts_decide_credit_limit', args: { requestId: request, decision: 'reject', note: WORDS.note } });
  draft('quote_send', { quoteId: quote, overrideCustomer: true, overrideReason: WORDS.asked });
  draft('contacts_decide_credit_limit', { requestId: request, decision: 'reject', note: WORDS.note });
  return { id, quote, request };
}

test('an erasure leaves no typed reason anywhere in the book, stored answers and recorded calls included', () => {
  const w = world();
  const { id } = customerWithReasons(w, 'Zita Baumgartner');
  for (const [k, word] of Object.entries(WORDS)) assert.ok(holders(w, word).length > 0, `${k} stands somewhere before`);
  w.must('contacts_anonymise', { contactId: id, idempotencyKey: 'erase' });
  const left = Object.entries(WORDS).map(([k, word]) => [k, holders(w, word)]).filter(([, at]) => at.length > 0);
  assert.deepEqual(left, []);
});

test('the same words about another customer stay, and the figures of the erased one too', () => {
  const w = world();
  const gone = customerWithReasons(w, 'Zita Baumgartner');
  const other = customerWithReasons(w, 'Restaurant Lindenhof GmbH');
  const before = w.store.db.prepare('SELECT key, result_json FROM idempotency WHERE workspace_id = ? AND result_json LIKE ? ORDER BY key').all(w.workspaceId, `%${other.id}%`);
  w.must('contacts_anonymise', { contactId: gone.id, idempotencyKey: 'erase' });
  assert.deepEqual(w.store.db.prepare('SELECT key, result_json FROM idempotency WHERE workspace_id = ? AND result_json LIKE ? ORDER BY key').all(w.workspaceId, `%${other.id}%`), before);
  const calls = w.store.db.prepare('SELECT args_json FROM agent_call WHERE workspace_id = ? AND (args_json LIKE ? OR args_json LIKE ? OR args_json LIKE ?)').all(w.workspaceId, `%${other.id}%`, `%${other.quote}%`, `%${other.request}%`);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => /Burnout|geweint|anderes/.test(c.args_json)), JSON.stringify(calls));
  const standing = w.must('contacts_standing', { contactId: other.id });
  assert.equal(standing.block.reason, WORDS.block);
  const kept = w.must('contacts_standing', { contactId: gone.id });
  assert.equal(kept.creditLimitMinor, 500000);
  assert.equal(kept.block.scope, 'all');
});

test('the words of a merged duplicate go with the survivor', () => {
  const w = world();
  const source = customerWithReasons(w, 'Z. Baumgartner').id;
  const target = w.customer('Zita Baumgartner');
  w.must('contacts_set_standing', { contactId: target, remark: 'Ruft lieber an', idempotencyKey: w.key('st') });
  w.must('contacts_merge', { sourceId: source, targetId: target, idempotencyKey: 'merge' });
  assert.ok(holders(w, WORDS.remark).includes('idempotency.result_json'), 'the merge answered the remark that stays behind');
  w.must('contacts_anonymise', { contactId: target, idempotencyKey: 'erase' });
  assert.deepEqual([...Object.values(WORDS), 'Ruft lieber an'].map((word) => [word, holders(w, word)]).filter(([, at]) => at.length > 0), []);
});
