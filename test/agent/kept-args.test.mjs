// @ts-nocheck
// C00 §2d (D343): an agent's call keeps no text of a field its act does not declare. Read from the registry, so a new act is in from
// its first day. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { BATCHES, CARRIERS, keptArgs } from '../../dist/core/agent/keptArgs.js';
import { CASE_ACTS, CASE_WORDS } from '../../dist/core/debtors/caseCalls.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const S = 'Hat seine Stelle wegen Alkohol verloren';
const LIKE_S = /Stelle wegen Alkohol/;
const MARK = { omitted: true, reason: 'not_declared' };
const has = (v) => LIKE_S.test(JSON.stringify(v));
const typesOf = (spec) => (spec.type === undefined ? undefined : [spec.type].flat());
const carries = (name, field) => CARRIERS[name]?.input === field || BATCHES[name]?.items === field;

test('every act: a sentence in a field it does not declare is not kept, at the top and in each declared list and record', () => {
  let lists = 0;
  for (const { name, inputSchema } of ACTIONS) {
    assert.deepEqual(keptArgs(name, { zzz: S, [S]: S, zzNumber: 490, zzCode: 'A-1' }), { zzz: MARK, omitted: MARK, zzNumber: 490, zzCode: 'A-1' }, name);
    assert.ok(!has(keptArgs(name, { zzz: { text: [S] } })), name);
    for (const [field, spec] of Object.entries(inputSchema.properties ?? {})) {
      const inside = spec.items ?? spec;
      if (inside?.properties === undefined || inside.additionalProperties === true) continue;
      lists += 1;
      const value = spec.items === undefined ? { zzz: S } : [{ zzz: S }];
      assert.ok(!has(keptArgs(name, { [field]: value })), `${name}.${field}`);
    }
  }
  assert.ok(ACTIONS.length > 1000 && lists > 50, `${ACTIONS.length} acts, ${lists} lists`);
});

test('every act: a declared text stays, and a sentence where the act takes something else does not', () => {
  let texts = 0;
  for (const { name, inputSchema } of ACTIONS) {
    for (const [field, spec] of Object.entries(inputSchema.properties ?? {})) {
      const types = typesOf(spec);
      if (types === undefined || spec.anyOf !== undefined || carries(name, field)) continue;
      const kept = (value) => keptArgs(name, { [field]: value })[field];
      if (types.includes('string') && spec.enum === undefined && spec.pattern === undefined && spec.format !== 'date') {
        texts += 1;
        assert.equal(kept(S), S, `${name}.${field}`);
      } else assert.ok(!has(kept(S)), `${name}.${field}`);
      if (!types.includes('array')) assert.ok(!has(kept([S])), `${name}.${field} as a list`);
      if (!types.includes('object')) assert.ok(!has(kept({ text: S })), `${name}.${field} as a record`);
    }
  }
  assert.ok(texts > 1000, String(texts));
});

test('every act that carries calls has its entry here, or declares its items itself', () => {
  for (const { name, inputSchema, dispatches } of ACTIONS) {
    if (dispatches !== true || CARRIERS[name] !== undefined || BATCHES[name] !== undefined) continue;
    for (const [field, spec] of Object.entries(inputSchema.properties)) {
      const items = spec.items;
      if (items !== undefined && [items.type].flat().includes('object')) assert.ok(items.properties !== undefined && items.additionalProperties !== true, `${name}.${field}`);
    }
  }
  assert.deepEqual(keptArgs('call_tool', { name: 'contacts_set_standing', args: { blockReason: S, comment: S } }).args, { blockReason: S, comment: MARK });
  assert.ok(!has(keptArgs('call_tool', { name: 'contacts_block', args: { blockReason: S } })), 'an act nobody registered declares nothing');
  assert.deepEqual(keptArgs('post_entries', { items: [{ description: S, comment: S }] }).items, [{ description: S, comment: MARK }]);
});

test('it is the same twice, and leaves what a good call says as it was', () => {
  const call = { workspaceId: 'ws_1', contactId: 'contact_1', lines: [{ description: S, quantityMilli: 1000, comment: S }], comment: S, agentReason: S };
  const once = keptArgs('sales_order_create', call);
  assert.deepEqual(keptArgs('sales_order_create', once), once);
  assert.deepEqual(once, { ...call, lines: [{ description: S, quantityMilli: 1000, comment: MARK }], comment: MARK });
});

function served() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let n = 0;
  const must = (name, input = {}) => {
    const r = handleRest(name, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input }, deps).body;
    assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const agent = (name, input) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `m${(n += 1)}`, ...input }).content[0].text);
  const db = deps.store.db;
  const where = () =>
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
      db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && LIKE_S.test(v)).map(([c]) => `${name}.${c}`)));
  return { db, deps, workspaceId, must, agent, where, customer: (name) => must('create_contact', { partyRole: 'customer', name }).contact.id };
}

test('through the door: accepted, refused, unknown and carried calls leave the sentence nowhere in the book, and the caller is still warned', () => {
  const b = served();
  const id = b.customer('Zita Baumgartner');
  const accepted = b.agent('contacts_set_standing', { contactId: id, blockScope: 'orders', blockReason: 'Zahlungsverzug', comment: S });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.warnings.map((w) => [w.code ?? w.warning, w.field]), [['unknown_field', 'comment']]);
  b.agent('contacts_set_standing', { contactId: id, blockScope: S });
  b.agent('contacts_set_standing', { contactId: id, blockScope: 'orders', blockReason: 'Zahlungsverzug', activeUntil: S });
  b.agent('update_contact', { contactId: id, blocked: true, reason: S });
  b.agent('contacts_block', { contactId: id, reason: S });
  b.agent('call_tool', { name: 'contacts_block', args: { workspaceId: b.workspaceId, contactId: id, reason: S } });
  b.agent('call_tool', { name: 'contacts_set_standing', args: { workspaceId: b.workspaceId, idempotencyKey: 'q', contactId: id, blockScope: 'orders', blockReason: 'Zahlungsverzug', comment: S } });
  assert.deepEqual(b.where(), []);
});

test('through the door: a call that blocks nobody TILL knows keeps no reason, and one that names somebody does', () => {
  const b = served();
  const id = b.customer('Zita Baumgartner');
  const inner = { workspaceId: b.workspaceId, idempotencyKey: 'q', blockScope: 'orders', blockReason: S };
  for (const contactId of ['nobody', `der mit dem Unfall, ${S}`, undefined, [id]]) {
    b.agent('contacts_set_standing', { contactId, blockScope: 'orders', blockReason: S, remark: S, agentReason: S });
    b.agent('contacts_set_credit_limit', { contactId, limitMinor: 1000, reason: S });
  }
  b.agent('contacts_decide_credit_limit', { requestId: 'nobody', decision: 'reject', note: S });
  b.agent('call_tool', { name: 'contacts_set_standing', args: { ...inner, contactId: 'nobody' } });
  assert.deepEqual(b.where(), []);
  const { args_json: kept } = b.db.prepare("SELECT args_json FROM agent_call WHERE verb = 'contacts_set_standing' ORDER BY rowid LIMIT 1").get();
  assert.equal(JSON.parse(kept).contactId, 'nobody', 'the slip in the id can be seen');
  b.agent('contacts_set_standing', { ...inner, contactId: id });
  assert.ok(b.where().includes('agent_call.args_json'));
});

test('through the door: a draft with an undeclared text is approved, and the same call sent again gets the same answer', () => {
  const b = served();
  const id = b.customer('Zita Baumgartner');
  b.must('contacts_set_credit_limit', { contactId: id, limitMinor: 50000 });
  const call = { contactId: id, limitMinor: 100000, reason: 'Zahlt gut', comment: S, idempotencyKey: 'same' };
  const { actionId } = b.agent('contacts_set_credit_limit', call);
  assert.ok(typeof actionId === 'string');
  b.must('approve_drafted_action', { actionId });
  const again = b.agent('contacts_set_credit_limit', call);
  assert.notEqual(again.error, 'idempotency_key_conflict', JSON.stringify(again));
  assert.deepEqual(b.where(), []);
});

/** The declared texts of the acts of D343 that are nobody's words, each with what it is. A new one is red until it stands here or its words are taken by the erasure. */
const NO_WORDS = { workspaceId: 'id', contactId: 'id', requestId: 'id', idempotencyKey: 'the caller\'s own key, a limit named in C00 §2d' };
test('every declared text of the acts that block or limit a customer goes with the person', () => {
  for (const name of ['contacts_set_standing', 'contacts_set_credit_limit', 'contacts_decide_credit_limit']) {
    const { properties } = ACTIONS.find((a) => a.name === name).inputSchema;
    const texts = Object.keys(properties).filter((f) => keptArgs(name, { [f]: S })[f] === S && NO_WORDS[f] === undefined);
    assert.ok(texts.length > 0, name);
    for (const field of texts) {
      const b = served();
      const id = b.customer('Zita Baumgartner');
      b.must('contacts_set_credit_limit', { contactId: id, limitMinor: 50000 });
      b.db.prepare("INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at, needs_json) SELECT 'x1', ?, 't1', 1, ?, 'write', ?, 'execute', 'x', 0, 1, '2026-07-01T00:00:00.000Z', '[]'")
        .run(b.workspaceId, name, JSON.stringify({ workspaceId: b.workspaceId, contactId: id, [field]: S }));
      b.must('contacts_anonymise', { contactId: id });
      assert.deepEqual(b.where(), [], `${name}.${field}`);
    }
  }
});

/** The same for the acts of D344, beside an issued invoice or a reminder run (`CASE_ACTS`): what their other declared texts are. */
const CASE_NO_WORDS = { ...NO_WORDS, documentId: 'id', heldBackId: 'id', runId: 'id', debtorId: 'id', assigneeUserId: 'id', reasonCode: 'a code of the company, prose there is refused and not recorded' };
test('every declared text of the acts beside an invoice or a reminder is one the erasure knows, or is named here', () => {
  for (const name of CASE_ACTS) {
    const { properties } = ACTIONS.find((a) => a.name === name).inputSchema;
    const texts = Object.keys(properties).filter((f) => keptArgs(name, { [f]: S })[f] === S && CASE_NO_WORDS[f] === undefined);
    assert.deepEqual(texts.filter((f) => !['reason', 'note', 'agentReason'].includes(f) && !CASE_WORDS.has(f)), [], name);
  }
});

test('through the door: words where the reason code of a held back amount belongs are refused and kept nowhere', () => {
  const b = served();
  const contactId = b.customer('Zita Baumgartner');
  const documentId = b.must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000 }] }).document.id;
  b.must('set_creditor_profile', { name: 'Muster AG', street: 'Bahnhofstrasse', buildingNumber: '1', postalCode: '8001', city: 'Zürich', country: 'CH', iban: 'CH9300762011623852957' });
  b.must('issue_invoice', { invoiceId: documentId });
  assert.equal(b.agent('record_held_back', { documentId, amountMinor: 500, reasonCode: S }).error, 'unknown_reason');
  assert.deepEqual(b.where(), []);
});

test('a call that is refused before the door, for want of its key, is recorded without the text too', () => {
  const b = served();
  const id = b.customer('Zita Baumgartner');
  const refused = b.agent('contacts_set_standing', { contactId: id, comment: S, idempotencyKey: undefined });
  assert.equal(refused.reason, 'required_for_agents');
  const { args_json: kept } = b.db.prepare("SELECT args_json FROM agent_call WHERE verb = 'contacts_set_standing'").get();
  assert.deepEqual([JSON.parse(kept).comment, b.where()], [MARK, []]);
});

test('a customer of another company is nobody here: the block is refused, and its reason kept nowhere', () => {
  const b = served();
  const other = mintWorkspace(b.deps, 'Zweite AG', 'ws2').workspaceId;
  const theirs = handleRest('create_contact', { workspaceId: other, idempotencyKey: 'z1', partyRole: 'customer', name: 'Nora Frei' }, b.deps).body.contact.id;
  b.agent('contacts_set_standing', { contactId: theirs, blockScope: 'orders', blockReason: S });
  b.agent('contacts_set_credit_limit', { contactId: theirs, limitMinor: 1000, reason: S });
  assert.deepEqual(b.where(), []);
});
