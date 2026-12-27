// @ts-nocheck
/**
 * Critic probes, round 7: words typed about a customer stand only beside an issued invoice (`src/core/debtors/caseCalls.ts`).
 * Every door, every dial, wrong shapes, the erasure afterwards. SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { withoutStrayCaseWords } from '../../dist/core/debtors/caseCalls.js';
import { book, must } from '../debtors/case-support.mjs';

const SECRET = 'im Spital';
const LINES = [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }];
let n = 0;
/** The whole book, every table: where a word still stands. */
const kept = (w, words = SECRET) =>
  w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().flatMap(({ name }) =>
    w.store.db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) =>
      Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([column]) => `${name}.${column}`)));
const draftFor = (w, contactId) => must(w.act('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-06-01', lines: LINES })).document.id;
const inputOf = (w, input) => ({ workspaceId: w.workspaceId, idempotencyKey: `r7-${(n += 1)}`, ...input });
const DOORS = {
  rest: (w, verb, input, actor = 'agent') => handleRest(verb, inputOf(w, input), { ...w.deps, actor }).body,
  mcp: (w, verb, input, actor = 'agent') => JSON.parse(callTool({ ...w.deps, actor }, verb, inputOf(w, input)).content[0].text),
};
const erase = (w, contactId) => must(w.act('contacts_anonymise', { contactId, confirmed: true, reason: 'Gesuch' }), 'erase');
const CALLS = [
  ['extend_invoice_due_date', { newDueDate: '2026-07-01', reason: `liegt ${SECRET}` }],
  ['record_held_back', { amountMinor: 100, reasonCode: 'quality', note: `liegt ${SECRET}` }],
  ['dunning_run_edit', { feeMinor: 0, reason: `liegt ${SECRET}` }],
  ['dunning_run_edit', { letterText: `liegt ${SECRET}` }],
  ['dunning_run_exclude', { reason: `liegt ${SECRET}` }],
];

for (const level of ['ask', 'auto']) {
  test(`dial ${level}: no door keeps a word beside a draft, in no table of the book`, () => {
    const w = book();
    w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
    const nord = w.customer('Nord');
    w.invoice(nord);
    const { runId } = must(w.act('propose_dunning_run'));
    must(w.act('set_agent_dial', { capability: 'dun', level }));
    const documentId = draftFor(w, nord);
    for (const [door, call] of Object.entries(DOORS)) {
      for (const [verb, rest] of CALLS) {
        const input = { documentId, ...(verb.startsWith('dunning') ? { runId } : {}), ...rest };
        assert.equal(call(w, verb, input).ok, false, `${door} ${verb}`);
        const carried = call(w, 'call_tool', { name: verb, args: inputOf(w, input) });
        assert.equal(carried.ok, false, `${door} call_tool ${verb}`);
        assert.notEqual(carried.field, 'workspaceId', 'the carried call reached the act');
        call(w, 'explain_permission', { verb, input });
        call(w, verb, { ...input, documentId: ` ${documentId} ` });
        assert.deepEqual(kept(w), [], `${door} ${verb}`);
      }
      assert.equal(call(w, 'settle_held_back', { heldBackId: 'hb_none', outcome: 'paid', note: `war ${SECRET}` }).ok, false);
    }
    // A person's own call.
    for (const [verb, rest] of CALLS) assert.equal(w.act(verb, { documentId, runId, ...rest }).ok, false, verb);
    assert.deepEqual(kept(w), []);
    assert.equal(w.count('agent_action'), 0);
  });
}

test('an issued invoice never becomes a draft, never changes its customer, and is never deleted, also after a cancel', () => {
  const w = book();
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const id = w.invoice(nord);
  const holder = () => w.store.db.prepare('SELECT contact_id AS c, status AS s FROM document WHERE id = ?').get(id);
  for (const status of ['issued', 'cancelled']) {
    if (status === 'cancelled') must(w.act('transition_document', { documentId: id, to: 'cancelled' }));
    for (const [verb, input] of [
      ['update_document', { patch: { contactId: ost } }],
      ['document_edit', { ops: [{ op: 'set', fields: { contactId: ost } }] }],
      ['document_undo', {}],
      ['transition_document', { to: 'draft' }],
    ]) assert.equal(w.act(verb, { documentId: id, ...input }).ok, false, `${status} ${verb}`);
    assert.deepEqual({ ...holder() }, { c: nord, s: status });
  }
  must(w.act('contacts_merge', { sourceId: nord, targetId: ost }), 'merge');
  assert.equal(holder().c, ost, 'the one change is a merge, which makes them one person');
});

test('a seat without the right learns nothing about an id, and leaves no word', () => {
  const w = book();
  const [draft, issued] = [draftFor(w, w.customer('Nord')), w.invoice(w.customer('Ost'))];
  must(w.act('invite_member', { email: 'leser@beispiel.example', role: 'viewer' }));
  const agent = must(w.act('list_members')).members.find((m) => m.actorId === 'agent');
  must(w.act('set_role', { memberId: agent.memberId, role: 'viewer' }), 'set_role');
  const answers = [draft, issued, 'doc_none'].map((documentId) => DOORS.rest(w, 'extend_invoice_due_date', { documentId, newDueDate: '2026-07-01' }));
  for (const a of answers) assert.deepEqual(a, answers[0]);
  assert.equal(answers[0].error, 'permission_denied');
  DOORS.rest(w, 'extend_invoice_due_date', { documentId: draft, newDueDate: '2026-07-01', reason: SECRET });
  assert.deepEqual(kept(w), []);
});

test('an issued invoice of another company is not found, and no word is kept in either book', () => {
  const w = book();
  const two = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitwerk GmbH' });
  const theirs = two.invoice(two.customer('West'));
  assert.equal(DOORS.rest(w, 'extend_invoice_due_date', { documentId: theirs, newDueDate: '2026-07-01', reason: SECRET }).error, 'not_found');
  assert.deepEqual(kept(w), []);
});

test('nothing legitimate is refused: a run line, a paid and a cancelled invoice, an ended record, a carried out proposal again', () => {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [a, b, c] = ['Nord', 'Ost', 'West'].map((x) => w.customer(x));
  const [A, , C] = [a, b, c].map((x) => w.invoice(x));
  const { runId } = must(w.act('propose_dunning_run'));
  const drafted = (verb, input) => assert.equal(DOORS.rest(w, verb, input).drafted, true, `${verb} ${JSON.stringify(input)}`);
  drafted('dunning_run_edit', { runId, documentId: A, feeMinor: 0, reason: 'Kulanz' });
  drafted('dunning_run_edit', { runId, debtorId: b, letterText: 'Guten Tag' });
  drafted('dunning_run_exclude', { runId, debtorId: b, reason: 'Kulanz' });
  const { heldBackId } = must(w.act('record_held_back', { documentId: A, amountMinor: 100, reasonCode: 'quality' })).heldBack;
  must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
  drafted('record_held_back', { heldBackId, reopen: true, note: 'doch nicht' });
  const input = { idempotencyKey: 'r7-same', documentId: C, newDueDate: '2026-06-20', reason: 'mehr Zeit' };
  must(w.act('approve_drafted_action', { actionId: DOORS.rest(w, 'extend_invoice_due_date', input).actionId }));
  must(w.act('transition_document', { documentId: C, to: 'cancelled' }));
  assert.equal(DOORS.rest(w, 'extend_invoice_due_date', input).dueDate, '2026-06-20', 'the same call again answers what was done');
  w.pay(a, A, 108100, '2026-06-10');
  drafted('dunning_run_exclude', { runId, documentId: A, reason: 'bezahlt' });
  assert.ok(JSON.stringify(w.store.db.prepare('SELECT args_json FROM agent_call').all()).includes('mehr Zeit'), 'words beside an issued invoice are kept');
});

test('the draft of one customer issued to another: only the words beside the issued invoice were ever kept, and they go with its customer', () => {
  const w = book();
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const id = draftFor(w, nord);
  const ask = (reason) => DOORS.rest(w, 'extend_invoice_due_date', { documentId: id, newDueDate: '2026-07-31', reason });
  assert.equal(ask(`Nord ${SECRET}`).error, 'not_issued');
  must(w.act('document_edit', { documentId: id, ops: [{ op: 'set', fields: { contactId: ost } }] }));
  must(w.act('issue_invoice', { invoiceId: id }));
  // What is said at the very moment a draft changes hands counts as the former customer's.
  w.at('2026-06-11');
  assert.equal(ask(`Ost ${SECRET}`).drafted, true);
  erase(w, nord);
  assert.ok(kept(w, `Ost ${SECRET}`).length > 0 && kept(w, `Nord ${SECRET}`).length === 0);
  w.pay(ost, id, 108100, '2026-06-10');
  erase(w, ost);
  assert.deepEqual(kept(w), []);
});

test('the scrubber leaves every other call as it was and throws on nothing', () => {
  const w = book();
  const ctx = { store: w.store, workspaceId: w.workspaceId };
  const nord = w.customer('Nord');
  const [draft, issued] = [draftFor(w, nord), w.invoice(nord)];
  const same = (verb, args) => { const json = JSON.stringify(args); assert.equal(withoutStrayCaseWords(ctx, verb, json), json); };
  same('create_task', { title: 'record_held_back prüfen', note: 'nächste Woche', documentId: draft });
  same('ledger_qa', { question: 'Was macht extend_invoice_due_date?', reason: 'Neugier' });
  same('extend_invoice_due_date', { documentId: issued, reason: 'ok', idempotencyKey: 'ok-1' });
  same('dunning_run_edit', { debtorId: nord, letterText: 'Guten Tag' });
  for (const odd of [null, 5, 'extend_invoice_due_date', [], [null], {}, { documentId: null, reason: null }]) same('extend_invoice_due_date', odd);
  assert.equal(withoutStrayCaseWords(ctx, 'extend_invoice_due_date', 'no json'), 'no json');
  assert.deepEqual(JSON.parse(withoutStrayCaseWords(ctx, 'extend_invoice_due_date', JSON.stringify({ documentId: draft, reason: { deep: [SECRET] } }))), { documentId: draft, reason: { omitted: true } });
});

// Was blocking at round 7 (B1). `call_tool` is how an agent reaches these acts in the default tool list
// (`DEFAULT_TOOL_PROFILE` essentials names none of them). Its own row keeps the whole call, and the erasure takes `reason`
// and `note` only from rows whose verb is one of the acts.
for (const [verb, input] of CALLS.slice(0, 2)) {
  test(`B1: ${verb} through call_tool, turned down: the words go with the erased customer`, () => {
    const w = book();
    const nord = w.customer('Nord');
    const documentId = w.invoice(nord);
    const asked = DOORS.mcp(w, 'call_tool', { name: verb, args: inputOf(w, { documentId, ...input }) });
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    must(w.act('reject_drafted_action', { actionId: asked.actionId, reason: 'nein' }));
    w.pay(nord, documentId, 108100, '2026-06-10');
    erase(w, nord);
    assert.deepEqual(kept(w), []);
  });
}

// Was blocking at round 7 (B2). `agentReason` is the one sentence every governed write of an agent carries, stored on the
// proposal and in the record. Neither the scrubber nor the erasure (`CASE_WORDS`) knows it.
test('B2: the agent\'s own sentence on these acts goes with the erased customer', () => {
  const w = book();
  const nord = w.customer('Nord');
  const id = w.invoice(nord);
  const sentence = `Kunde liegt ${SECRET}`;
  assert.equal(DOORS.rest(w, 'extend_invoice_due_date', { documentId: id, newDueDate: '2026-07-01', reason: sentence, agentReason: sentence }).drafted, true);
  w.pay(nord, id, 108100, '2026-06-10');
  erase(w, nord);
  const left = JSON.stringify(must(getAction('list_drafted_actions').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, status: 'stale' })));
  assert.ok(left.includes('anonymisiert'), 'the reason beside it went');
  assert.deepEqual([left.includes(sentence), kept(w)], [false, []]);
});

test('B2, the same field: a refused call beside a draft leaves the agent\'s sentence in the record', () => {
  const w = book();
  const id = draftFor(w, w.customer('Nord'));
  assert.equal(DOORS.rest(w, 'extend_invoice_due_date', { documentId: id, newDueDate: '2026-07-01', agentReason: `Kunde liegt ${SECRET}` }).error, 'not_issued');
  assert.deepEqual(kept(w), []);
});

test('should-fix: the draft named in the field invoiceId becomes a proposal, and its words go with the wrong customer', () => {
  const w = book();
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const id = draftFor(w, nord);
  const answer = DOORS.rest(w, 'record_held_back', { invoiceId: id, amountMinor: 100, reasonCode: 'quality', note: `Nord ${SECRET}` });
  must(w.act('update_document', { documentId: id, patch: { contactId: ost } }));
  erase(w, nord);
  assert.deepEqual([answer.drafted ?? false, kept(w)], [false, []]);
});
for (const [shape, named] of Object.entries({ 'a list': (id) => ({ documentId: [id] }), 'an object': (id) => ({ documentId: { id } }), 'invoiceId': (id) => ({ invoiceId: id }) })) {
  test(`should-fix: a refused call with the draft as ${shape} keeps no word`, () => {
    const w = book();
    const id = draftFor(w, w.customer('Nord'));
    assert.equal(DOORS.rest(w, 'extend_invoice_due_date', { ...named(id), newDueDate: '2026-07-01', reason: SECRET }).error, 'invalid_input');
    assert.deepEqual(kept(w), []);
  });
}

test('should-fix: the reason another act kept beside a draft is not deleted with a later customer', () => {
  const w = book();
  const [west, ost] = [w.customer('West'), w.customer('Ost')];
  const id = draftFor(w, west);
  must(DOORS.rest(w, 'update_document', { documentId: id, patch: { lines: [{ ...LINES[0], overrideBlock: true, overrideReason: `West ${SECRET}` }] } }));
  assert.ok(kept(w).length > 0);
  must(w.act('update_document', { documentId: id, patch: { contactId: ost, lines: LINES } }));
  must(w.act('issue_invoice', { invoiceId: id }));
  w.pay(ost, id, 108100, '2026-06-10');
  assert.ok(kept(w).length > 0, 'kept until here');
  erase(w, ost);
  assert.ok(kept(w).length > 0, 'the words about West are gone');
});
