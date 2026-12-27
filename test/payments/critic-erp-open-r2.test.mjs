// @ts-nocheck
/** Critic probes, second reading of D344 part 1 (head 0bdf1ed0b6): the relation's end and what a duplicate reason stands for. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { world, must } from './refund-world.mjs';

const say = (...a) => { if (process.env.SHOW) console.error(...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)?.slice(0, 700)))); };
const agent = (w, verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body;
const approve = (w, actionId, rest = {}) => getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId, ...rest });
const settle = (id, amountMinor) => ({ allocations: [{ documentId: id, amountMinor }] });
const relations = (w) => w.db.prepare('SELECT contact_id AS c, head_office_id AS h, head_office_pays AS p FROM contact_head_office WHERE workspace_id = ? ORDER BY 1').all(w.workspaceId);
const money = (w) => ['payment', 'payment_allocation', 'journal_entry', 'journal_line'].map((t) => w.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n).join();
const family = (name) => {
  const w = world(name);
  const b = w.customer('Filiale Nord AG');
  const pays = (contactId = b, headOfficeId = w.kunde) => w.c('contacts_set_head_office', { contactId, headOfficeId, headOfficePays: true });
  const end = (contactId = b) => w.c('contacts_set_head_office', { contactId, headOfficeId: null });
  pays();
  const call = (rest) => ({ direction: 'incoming', date: '2026-12-02', bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment', ...rest });
  return { w, b, pays, end, call };
};

test('B1: after the end nothing new crosses, on record, preview, assignment and proposal; what is posted stays and can be undone', () => {
  const { w, b, end, call } = family('end');
  const [i1, i2, i3, i4] = [1, 2, 3, 4].map(() => w.invoice(b, 50000));
  const posted = w.c('record_payment', call({ amountMinor: 100000, allocations: [{ documentId: i1, amountMinor: 50000 }, { documentId: i2, amountMinor: 50000 }] }));
  const parked = w.receive(w.kunde, 50000).paymentId;
  const drafts = [
    agent(w, 'record_payment', { ...call({ amountMinor: 50000, ...settle(i3, 50000) }), idempotencyKey: 'd1' }),
    agent(w, 'allocate_payment', { paymentId: parked, ...settle(i4, 50000), intent: 'allocate_payment', idempotencyKey: 'd2' }),
  ];
  for (const d of drafts) assert.equal(d.drafted, true, JSON.stringify(d));
  end();
  const before = money(w);
  for (const d of drafts) { const r = approve(w, d.actionId); say('APPROVAL', r); assert.ok(['allocation_counterparty_mismatch', 'vorschlag_stale'].includes(r.error), JSON.stringify(r)); }
  for (const [verb, input] of [
    ['record_payment', call({ amountMinor: 50000, ...settle(i3, 50000) })],
    ['preview_payment', call({ amountMinor: 50000, ...settle(i3, 50000) })],
    ['allocate_payment', { paymentId: parked, ...settle(i4, 50000), intent: 'allocate_payment' }],
  ]) assert.equal(w.raw(verb, verb === 'preview_payment' ? { ...input, idempotencyKey: undefined, intent: undefined } : input).error, 'allocation_counterparty_mismatch', verb);
  const offered = w.raw('suggest_payment_matches', { amountMinor: 50000, counterpartyId: w.kunde, direction: 'incoming' }).candidates;
  assert.equal(offered.some((x) => x.paidByHeadOffice), false, 'named by its amount as on develop, never as paid by the head office');
  assert.equal(money(w), before);
  // The posted one: off one invoice, not onto it again, then reversed whole.
  const alloc = w.read('get_payment', { paymentId: posted.paymentId }).payment.allocations[0];
  w.c('release_payment_allocation', { allocationId: alloc.id, intent: 'release_allocation' });
  assert.equal(w.raw('allocate_payment', { paymentId: posted.paymentId, ...settle(i1, 50000), intent: 'allocate_payment' }).error, 'allocation_counterparty_mismatch');
  w.c('reverse_payment', { paymentId: posted.paymentId, intent: 'reverse_payment', date: '2026-12-02' });
  assert.equal(w.read('list_open_items', {}).reconciled, true);
});

test('B1: merges after the end revive nothing, whichever side', () => {
  for (const side of ['branch into another', 'another into the branch', 'head into another', 'another into the head', 'branch into the head']) {
    const { w, b, end, call } = family(`m-${side}`);
    const z = w.customer('Ziel AG');
    end();
    const [s, t] = { 'branch into another': [b, z], 'another into the branch': [z, b], 'head into another': [w.kunde, z], 'another into the head': [z, w.kunde], 'branch into the head': [b, w.kunde] }[side];
    must(w.raw('contacts_merge', { sourceId: s, targetId: t, confirmed: true, confirm: true }), side);
    assert.deepEqual(relations(w), [], side);
    void call;
  }
});

test('B1, reported: the duplicate still carries the relation the survivor lost, and the merge gives it back', () => {
  const { w, b, pays, end, call } = family('dup');
  const twin = w.customer('Filiale Nord');
  pays(twin);
  end(b);
  const inv = w.invoice(b, 50000);
  assert.equal(w.raw('record_payment', call({ amountMinor: 50000, ...settle(inv, 50000) })).error, 'allocation_counterparty_mismatch');
  const merged = must(w.raw('contacts_merge', { sourceId: twin, targetId: b }), 'merge');
  const res = w.raw('record_payment', call({ amountMinor: 50000, ...settle(inv, 50000) }));
  say('TWIN', relations(w), merged, res);
  const trail = w.db.prepare("SELECT action FROM audit_log WHERE entity_id = ? ORDER BY rowid").all(b).map((x) => x.action);
  say('TRAIL', trail);
});

const ask = (name, mode = 'ask_reason') => {
  const w = world(name);
  w.c('settings_set', { key: 'payments.duplicate_check', value: mode, reason: 'x' });
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment' };
  return { w, call, a: w.c('record_payment', call).paymentId };
};

test('B2: a person who was asked about one payment and gives only the reason is asked again about the one booked since; a proposal says both', () => {
  const { w, call, a } = ask('left');
  const asked = w.raw('record_payment', call);
  assert.deepEqual([asked.error, asked.paymentIds], ['duplicate_reason_required', [a]]);
  const later = w.c('record_payment', { ...call, duplicateReason: 'andere Person', duplicateReasonFor: [a] }).paymentId;
  const res = w.raw('record_payment', { ...call, duplicateReason: 'Zwei Raten' });
  say('PERSON WITHOUT', res.ok, res.error, res.warnings?.[0]?.count, 'later', later);
  // the same, as a proposal: asked about [a], proposed when `later` stands
  const { w: v, call: c2, a: a2 } = ask('left-ag');
  assert.deepEqual(agent(v, 'record_payment', { ...c2, idempotencyKey: 'q' }).paymentIds, [a2]);
  v.c('record_payment', { ...c2, duplicateReason: 'andere Person', duplicateReasonFor: [a2] });
  const d = agent(v, 'record_payment', { ...c2, idempotencyKey: 'q', duplicateReason: 'Zwei Raten' });
  say('AGENT WITHOUT', d, v.read('list_drafted_actions').actions.map((x) => x.warnings));
  assert.equal(v.read('list_drafted_actions').actions[0].warnings[0].count, 2);
  assert.equal(res.ok, false, 'booked with a reason given for another state');
});

test('B2: an agent whose dial books at once, asked about one and answering with the reason alone, is asked again about the one booked since', () => {
  const { w, call, a } = ask('dial');
  w.c('set_agent_dial', { capability: 'pay', level: 'auto' });
  assert.deepEqual(agent(w, 'record_payment', { ...call, idempotencyKey: 'q' }).paymentIds, [a], 'asked about the one that stands');
  w.c('record_payment', { ...call, duplicateReason: 'andere Person', duplicateReasonFor: [a] });
  const res = agent(w, 'record_payment', { ...call, idempotencyKey: 'q', duplicateReason: 'Zwei Raten' });
  say('AT ONCE', res);
  assert.equal(w.payments(), 2, 'booked with a reason given for another state');
});

let boundPreview;
test('B2: the preview and its digest', () => {
  const { w, call, a } = ask('pv');
  const look = call;
  const reason = { duplicateReason: 'Zwei Raten' };
  const first = must(w.raw('preview_payment', { ...look, ...reason, idempotencyKey: undefined }), 'preview');
  assert.deepEqual(first.warnings[0].paymentIds, [a]);
  const b = w.c('record_payment', { ...call, duplicateReason: 'andere', duplicateReasonFor: [a] }).paymentId;
  const second = must(w.raw('preview_payment', { ...look, ...reason, idempotencyKey: undefined }), 'preview');
  assert.deepEqual(second.warnings[0].paymentIds, [b, a]);
const bound = handleRest('preview_payment', { workspaceId: w.workspaceId, ...look, ...reason, duplicateReasonFor: [a] }, w.deps).body;
  const write = w.raw('record_payment', { ...call, ...reason, duplicateReasonFor: [a] });
  assert.equal(write.error, 'duplicate_payments_changed');
  boundPreview = [bound.ok, bound.error?.code ?? bound.error ?? null, write.error];
  const stale = w.raw('record_payment', { ...call, ...reason, expectPreviewSha256: first.previewSha256 });
  assert.equal(stale.error, 'preview_stale', JSON.stringify(stale).slice(0, 300));
  assert.equal(w.payments(), 2);
  must(w.raw('record_payment', { ...call, ...reason, duplicateReasonFor: [a, b], expectPreviewSha256: second.previewSha256 }), 'fresh digest');
});

test('B2: the preview says what the write will refuse, for the same reason and the same list', () => {
  assert.equal(boundPreview[1], boundPreview[2], JSON.stringify(boundPreview));
});

test('B2: the reason stands once, is audited, and a repeat books nothing', () => {
  const { w, call, a } = ask('once');
  const words = 'Zwei Raten vereinbart mit Frau Beispiel';
  const send = (rest = {}) => w.raw('record_payment', { ...call, duplicateReason: words, duplicateReasonFor: [a], idempotencyKey: 'one', ...rest });
  const p = must(send(), 'book');
  const before = money(w);
  w.c('record_payment', { ...call, duplicateReason: 'dritte', duplicateReasonFor: [a, p.paymentId] });
  const after = money(w);
  assert.notEqual(before, after);
  for (const rest of [{}, { duplicateReasonFor: [] }, { duplicateReasonFor: undefined }, { duplicateReason: 'andere Worte' }, { duplicateReason: undefined }]) say('REPEAT', rest, (({ ok, error, paymentId }) => ({ ok, error, same: paymentId === p.paymentId }))(send(rest)));
  assert.equal(must(send(), 'repeat').paymentId, p.paymentId);
  assert.equal(money(w), after);
  const holding = w.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map((x) => x.name).filter((n) => w.db.prepare(`SELECT * FROM "${n}"`).all().some((r) => Object.values(r).some((v) => typeof v === 'string' && v.includes('Frau Beispiel'))));
  say('HOLDING', holding, 'TRAIL', w.db.prepare('SELECT * FROM audit_log WHERE entity_id = ?').all(p.paymentId));
  assert.deepEqual(holding, ['payment']);
});

test('a waiting payment whose payload is odd never breaks the list, with the check off, warn or ask_reason', () => {
  for (const mode of ['off', 'warn', 'ask_reason']) {
    const { w, call } = ask(`odd-${mode}`, mode);
    const odd = [{ date: '2026-13-45' }, { date: 5 }, { amountMinor: 0 }, { amountMinor: 1.5 }, { counterpartyId: 7 }, { counterpartyId: 'nope' }, { allocations: 'x' }, { allocations: [null] }, { allocations: null }, { bankAccountId: 'nope' }, { bankAccountId: null }, { currency: 'ZZZ' }, { currency: 3 }, { duplicateReason: 4 }, { duplicateReason: ' ' }, { duplicateReason: 'x'.repeat(501) }, { direction: 'sideways' }, { duplicateReasonFor: [''] }, { counterpartyKind: 'alien' }, { fxRate: {} }];
    odd.forEach((o, i) => {
      for (const reason of [{}, { duplicateReason: 'geprüft' }]) {
        let d;
        try { d = agent(w, 'record_payment', { ...call, ...reason, ...o, idempotencyKey: `o${i}${JSON.stringify(reason)}` }); } catch (e) { assert.fail(`${mode} ${JSON.stringify(o)} threw ${e.stack}`); }
        assert.notEqual(d.error, 'internal_error', JSON.stringify([o, d]));
        if (d.drafted) say(mode, 'drafted', o, reason);
      }
    });
    must(w.raw('list_drafted_actions', { idempotencyKey: undefined }), `${mode}: list`);
  }
});

test('the ways a direct call can stand at the write: days widened, the setting switched on, one reversed, a proposal without a reason', () => {
  const { w, call, a } = ask('ways');
  const far = w.c('record_payment', { ...call, date: '2026-11-20' }).paymentId;
  const d = agent(w, 'record_payment', { ...call, idempotencyKey: 'q', duplicateReason: 'Zwei Raten' });
  w.c('settings_set', { key: 'payments.duplicate_days', value: 30, reason: 'x' });
  assert.deepEqual(approve(w, d.actionId).newPaymentIds, [far], 'a wider window finds one the reason was not given for');
  w.c('settings_set', { key: 'payments.duplicate_days', value: 7, reason: 'x' });
  w.c('reverse_payment', { paymentId: a, intent: 'reverse_payment', date: '2026-12-02' });
  must(approve(w, d.actionId), 'fewer than it was given for');
  const n = world('ways2');
  const c2 = { ...call, bankAccountId: n.acc('1020'), counterpartyId: n.kunde };
  const plain = agent(n, 'record_payment', { ...c2, idempotencyKey: 'q' });
  n.c('record_payment', c2);
  n.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x' });
  assert.equal(approve(n, plain.actionId).error, 'duplicate_reason_required');
  assert.equal(n.payments(), 1);
});

test('default settings: a payment typed twice books as on develop, by a person and by an approval, and nothing new is said', () => {
  const w = world('dflt');
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment' };
  const one = w.c('record_payment', call);
  const two = w.c('record_payment', call);
  assert.deepEqual([one.warnings ?? [], two.warnings ?? []], [[], []]);
  const d = agent(w, 'record_payment', { ...call, idempotencyKey: 'q' });
  const row = w.read('list_drafted_actions').actions[0];
  assert.equal('warnings' in row, false);
  assert.equal(JSON.stringify(w.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(d.actionId)).includes('duplicateReasonFor'), false);
  must(approve(w, d.actionId), 'approve');
  assert.equal(w.payments(), 3);
});

test('B1 over MCP: null ends it, a missing field is refused, the schema offers null; the neighbour cannot end it', () => {
  const { w, b } = family('mcp');
  const n = world('mcp-n', w);
  const call = (args, actor = 'studio') => JSON.parse(callTool({ ...w.deps, actor }, 'contacts_set_head_office', args).content[0].text);
  assert.deepEqual(getAction('contacts_set_head_office').inputSchema.properties.headOfficeId.type, ['string', 'null']);
  for (const actor of ['studio', 'agent']) assert.equal(call({ workspaceId: w.workspaceId, contactId: b, idempotencyKey: `m-${actor}` }, actor).error, 'invalid_input');
  assert.equal(call({ workspaceId: n.workspaceId, contactId: b, headOfficeId: null, idempotencyKey: 'x' }).error, 'not_found');
  assert.equal(relations(w).length, 1);
  const d = call({ workspaceId: w.workspaceId, contactId: b, headOfficeId: null, idempotencyKey: 'e' }, 'agent');
  assert.equal(d.drafted, true, JSON.stringify(d));
  must(approve(w, d.actionId), 'approve');
  assert.deepEqual(relations(w), []);
});

test('§H-TENANT: a neighbour with the same customer id, amount and day is never named, not in the refusal, the proposal or its warning', () => {
  const { w, call } = ask('ten');
  const n = world('ten-n', w);
  n.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x' });
  // The neighbour's row carries OUR customer's id: only the workspace condition keeps it out.
  const theirs = n.receive(n.kunde, 33300).paymentId;
  const row = { ...w.db.prepare('SELECT * FROM payment WHERE id = ?').get(theirs), id: 'pay_foreign', counterparty_id: w.kunde, idempotency_key: 'foreign' };
  w.db.prepare(`INSERT INTO payment (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  assert.equal(w.raw('record_payment', call).count, 1);
  const d = agent(w, 'record_payment', { ...call, duplicateReason: 'Zwei Raten', idempotencyKey: 'q' });
  assert.equal(JSON.parse(w.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(d.actionId).p).duplicateReasonFor.length, 1);
  assert.equal(w.read('list_drafted_actions').actions[0].warnings[0].count, 1);
  assert.equal(handleRest('preview_payment', { workspaceId: w.workspaceId, ...call, paymentId: 'pay_foreign' }, w.deps).body.error, 'not_found');
});
