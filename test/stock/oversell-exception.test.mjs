// D01 §13: the one exception from `stock.oversell` = refuse, caller by caller, on a confirm and on an update: a person with
// and without the right, an agent (a draft a person approves), an automation (never). Invented data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { dialCapabilityForCall } from '../../dist/core/agent/index.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { book, stockItem } from '../sales/so-w0-support.mjs';

const REASON = `Nachschub ist zugesagt. ${'Der Kunde wartet gern. '.repeat(12)}`.trim();
const ASK = { allowMoreThanFree: true, overrideReason: REASON };

/** 10 on the shelf. `draft` wants 12; `open` is confirmed over 5 and may be raised. */
function world({ mode = 'refuse' } = {}) {
  const w = book();
  if (mode !== 'off') w.must('settings_set', { key: 'stock.oversell', value: mode, idempotencyKey: w.key('s') });
  w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: w.key('s') });
  const itemId = stockItem(w, 10).id ?? w.store.db.prepare('SELECT id FROM item WHERE workspace_id = ?').get(w.workspaceId).id;
  const order = (qty) => w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: qty * 1000 }], idempotencyKey: w.key('so') }).salesOrder.id;
  const draft = order(12);
  const open = order(5);
  w.must('sales_order_confirm', { salesOrderId: open, idempotencyKey: w.key('c') });
  const soLineId = w.must('sales_order_get', { salesOrderId: open }).lines[0].id;
  const calls = [
    ['sales_order_confirm', { salesOrderId: draft }],
    ['sales_order_update', { salesOrderId: open, lines: [{ soLineId, quantityMilli: 50_000 }] }],
  ];
  const as = (actor, verb, input) => getAction(verb).run({ ...w.ctx, origin: undefined, actor }, { workspaceId: w.workspaceId, idempotencyKey: w.key('as'), ...input });
  const agent = (verb, input) => JSON.parse(callTool({ ...w.ctx, origin: undefined, actor: 'agent' }, verb, { workspaceId: w.workspaceId, idempotencyKey: w.key('ag'), ...input }).content[0].text);
  const audits = () => w.store.db.prepare("SELECT entity_id AS id, actor, action FROM audit_log WHERE workspace_id = ? AND action LIKE 'more_than_free%'").all(w.workspaceId).map((r) => ({ ...r }));
  const state = () => JSON.stringify([w.store.db.prepare('SELECT id, status FROM sales_order ORDER BY id').all(), w.store.db.prepare('SELECT id, qty, backorder_qty FROM so_line ORDER BY id').all()]);
  return { w, calls, as, agent, audits, state };
}

/** A second person, joined through their own login, whose role may confirm orders and approve drafts; `extra` adds rights. */
function colleague({ w }, extra = []) {
  const role = w.must('define_role', { name: 'Verkauf', capabilities: ['read_master_data', 'read_sales', 'issue', 'manage_agent_dial', ...extra], idempotencyKey: w.key('role') });
  const { token } = w.must('invite_member', { email: 'verkauf@beispiel.ch', role: role.roleId, idempotencyKey: w.key('inv') });
  const seat = () => {
    const id = resolveServedActor(w.store, 'verkauf@beispiel.ch');
    return { ...w.ctx, capabilities: undefined, origin: undefined, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const accepted = getAction('accept_invite').run(seat(), { token });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  return { actor: seat().actor, run: (verb, input) => getAction(verb).run(seat(), { workspaceId: w.workspaceId, idempotencyKey: w.key('col'), ...input }) };
}

test('a person with the right makes one exception, with a reason that is kept whole', () => {
  const x = world();
  for (const [verb, input] of x.calls) {
    const before = x.state();
    assert.equal(x.as('user_1', verb, input).error, 'more_than_free', verb);
    assert.equal(x.as('user_1', verb, { ...input, allowMoreThanFree: true }).error, 'invalid_input', verb);
    assert.equal(x.as('user_1', verb, { ...input, allowMoreThanFree: true, overrideReason: '   ' }).error, 'invalid_input', verb);
    assert.equal(x.as('user_1', verb, { ...input, allowMoreThanFree: 'true', overrideReason: REASON }).ok, false, verb);
    assert.equal(x.state(), before, `${verb}: a refusal writes nothing`);
    const n = x.audits().length;
    const key = { ...input, ...ASK, idempotencyKey: `once-${verb}` };
    assert.equal(x.as('user_1', verb, key).ok, true, verb);
    assert.equal(x.as('user_1', verb, key).ok, true, verb);
    assert.deepEqual(x.audits().slice(n), [{ id: input.salesOrderId, actor: 'user_1', action: `more_than_free: ${REASON}` }], `${verb}: recorded once`);
  }
});

test('a person without the right is refused, naming it; nothing is written', () => {
  const x = world();
  const member = colleague(x);
  const before = x.state();
  for (const [verb, input] of x.calls) {
    assert.equal(member.run(verb, input).error, 'more_than_free', `${verb}: the role may do it, not the exception`);
    const r = member.run(verb, { ...input, ...ASK });
    assert.deepEqual([r.ok, r.error, r.capability], [false, 'permission_denied', 'override_item_block'], verb);
  }
  assert.equal(x.state(), before);
  assert.deepEqual(x.audits(), []);
});

test('the right is enough: a colleague whose role holds it grants the exception, under their own name', () => {
  const x = world();
  const member = colleague(x, ['override_item_block']);
  for (const [verb, input] of x.calls) assert.equal(member.run(verb, { ...input, ...ASK }).ok, true, verb);
  assert.deepEqual(x.audits().map((a) => a.actor), [member.actor, member.actor]);
});

test('an agent drafts it, a person who may grant it approves, and the record names the person', () => {
  const x = world();
  for (const [verb, input] of x.calls) {
    assert.equal(dialCapabilityForCall(verb, { workspaceId: x.w.workspaceId, ...input }), undefined, `${verb} without the ask stays free`);
    for (const overrideReason of [undefined, '  ', 'x'.repeat(501)]) {
      const r = x.agent(verb, { ...input, allowMoreThanFree: true, overrideReason });
      assert.deepEqual([r.drafted, r.error, r.field], [undefined, 'invalid_input', 'overrideReason'], `${verb}: no card nobody could approve`);
    }
    const before = x.state();
    const plain = x.agent(verb, input);
    assert.deepEqual([plain.drafted, plain.error], [undefined, 'more_than_free'], verb);
    const asked = x.agent(verb, { ...input, ...ASK });
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    assert.equal(x.state(), before, `${verb}: nothing happened yet`);
    const n = x.audits().length;
    const done = x.as('user_1', 'approve_drafted_action', { actionId: asked.actionId });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.notEqual(x.state(), before);
    assert.deepEqual(x.audits().slice(n).map((a) => [a.id, a.actor]), [[input.salesOrderId, 'user_1']], verb);
  }
});

test('an approver without the right does not grant it, and an order changed since the draft is not waved through', () => {
  const x = world();
  const member = colleague(x);
  for (const [verb, input] of x.calls) {
    const asked = x.agent(verb, { ...input, ...ASK });
    const before = x.state();
    const r = member.run('approve_drafted_action', { actionId: asked.actionId });
    assert.equal(r.ok, false, verb);
    assert.match(JSON.stringify(r), /override_item_block/, verb);
    assert.equal(x.state(), before, verb);
  }
  const [verb, input] = x.calls[0];
  const asked = x.agent(verb, { ...input, ...ASK });
  const line = x.w.must('sales_order_get', { salesOrderId: input.salesOrderId }).lines[0];
  x.w.must('sales_order_update', { salesOrderId: input.salesOrderId, lines: [{ soLineId: line.id, quantityMilli: 900_000 }], idempotencyKey: x.w.key('more') });
  const before = x.state();
  const stale = x.as('user_1', 'approve_drafted_action', { actionId: asked.actionId });
  assert.equal(stale.error, 'vorschlag_stale', `the person saw 12, not 900: ${JSON.stringify(stale)}`);
  assert.equal(x.state(), before);
});

test('an automation never makes it: not as a rule, not when it fires with the rights of its author', () => {
  const x = world();
  const before = x.state();
  for (const [verb, input] of x.calls) {
    for (const origin of ['automation_rule', 'retry']) {
      const r = withinAutomationFire(origin, () => x.as('user_1', verb, { ...input, ...ASK }));
      assert.deepEqual([r.error, r.override], ['more_than_free', 'person_only'], `${verb} ${origin}`);
    }
    const rule = (inputTemplate, name) => x.w.run('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: verb, inputTemplate }, idempotencyKey: x.w.key('r') });
    assert.equal(rule({ ...input, ...ASK }, 'mit').ok, false, `${verb}: a rule carrying the ask is not saved`);
    const plain = rule({ salesOrderId: input.salesOrderId }, 'ohne');
    assert.equal(plain.ok, true, JSON.stringify(plain));
  }
  assert.equal(x.state(), before);
  assert.deepEqual(x.audits(), []);
});

test('off and warn stay as they are: the ask is not read, so nobody needs a right or a reason', () => {
  for (const mode of ['off', 'warn']) {
    const x = world({ mode });
    for (const [verb, input] of x.calls) assert.equal(x.as('user_1', verb, { ...input, allowMoreThanFree: true }).ok, true, `${mode} ${verb}`);
    const y = world({ mode });
    for (const [verb, input] of y.calls) {
      const r = y.agent(verb, { ...input, ...ASK });
      assert.deepEqual([r.ok, r.drafted], [true, undefined], `${mode} ${verb}: an agent needs no card either`);
    }
    assert.deepEqual([...x.audits(), ...y.audits()], []);
  }
});

test('no side door: a direct delivery only drafted frees nothing, and what is reserved is a person\'s setting', () => {
  const x = world();
  const { w } = x;
  w.must('settings_set', { key: 'purchasing.dropship', value: true, idempotencyKey: w.key('s') });
  w.must('update_item', { itemId: w.must('list_items', {}).items[0].id, patch: { costPriceMinor: 3000 } }); // an order without a price is not sent
  const supplierContactId = w.must('create_contact', { name: 'Muster Holz AG', partyRole: 'vendor', idempotencyKey: w.key('v') }).contact.id;
  const [[, { salesOrderId: draft }], [, { salesOrderId: open }]] = x.calls;
  const line = w.must('sales_order_get', { salesOrderId: draft }).lines[0].id;
  w.must('sales_order_update', { salesOrderId: draft, lines: [{ soLineId: line, quantityMilli: 10_000 }], idempotencyKey: w.key('u') });
  const confirm = () => x.agent('sales_order_confirm', { salesOrderId: draft });
  assert.deepEqual(confirm().items.map((i) => [i.free, i.wanted]), [[5, 10]]);
  const po = x.agent('po_draft_from_sales_order', { salesOrderId: open, supplierContactId, dropship: true });
  assert.equal(po.ok, true, JSON.stringify(po));
  assert.equal(confirm().error, 'more_than_free', 'the draft was nobody\'s promise');
  w.must('po_send', { poId: po.poId, idempotencyKey: w.key('send') });
  assert.equal(confirm().ok, true, 'sent, the supplier delivers it and our shelf is free');

  const y = world();
  for (const capability of ['issue', 'customize']) y.w.must('set_agent_dial', { capability, level: 'auto', idempotencyKey: y.w.key('dial') });
  for (const key of ['stock.reservation', 'stock.oversell']) {
    const r = y.agent('settings_set', { key, value: 'off' });
    assert.equal(r.ok === true && r.drafted !== true, false, `${key}: ${JSON.stringify(r)}`);
  }
  assert.equal(y.agent(...y.calls[0]).error, 'more_than_free');
});

test('an agent that may issue on its own (dial on auto) still cannot lift the rule, nor change it', () => {
  const x = world();
  x.w.must('set_agent_dial', { capability: 'issue', level: 'auto', idempotencyKey: x.w.key('dial') });
  const before = x.state();
  for (const [verb, input] of x.calls) {
    const r = x.agent(verb, { ...input, ...ASK });
    assert.deepEqual([r.drafted, r.error, r.override], [undefined, 'more_than_free', 'person_only'], verb);
  }
  assert.equal(x.state(), before);
  assert.deepEqual(x.audits(), []);
  const r = x.agent('settings_set', { key: 'stock.oversell', value: 'off' });
  assert.notEqual(r.ok === true && r.drafted !== true, true, JSON.stringify(r));
  assert.equal(x.w.must('settings_get', { key: 'stock.oversell' }).value ?? 'refuse', 'refuse');
});
