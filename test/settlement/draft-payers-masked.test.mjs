// A Vorschlag of an agent keeps its settlement document for the approval, and the document names the payers. A person
// reads it whole; an agent seat reads it without the payers and without the producer's words, in every read that shows
// a record's arguments (`settlement.agent_sees_email`, default `masked`; `core/agent/payerView.ts`).
// SYNTHETIC BY CONSTRUCTION: every person, source, id and amount here is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { settingsSet } from '../../dist/core/settings/settings.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { withoutPayers } from '../../dist/core/agent/payerView.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, must, PROCESSOR, SYSTEM } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const PAYER = 'Zwirbelina Quastenfux';
const NAMED = /zwirbelina|quastenfux/i;

const event = (n) => ({
  id: `kw:sale:${n}`, kind: 'sale', day: '2026-07-03', currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 },
  description: `Kurs, gebucht von ${PAYER}`, counterparty: PAYER,
  refs: { counterpartyName: PAYER, counterpartyEmail: 'zwirbelina@quastenfux.example', orderId: `order-${n}` },
});
const documentOf = (n, over = {}) => ({
  schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [event(n)], ...over,
});

const seat = (t, actor) => ({ store: t.store, clock: t.clock, ids: t.ids, actor });
const read = (t, actor, verb, input = {}) => getAction(verb).run(seat(t, actor), { workspaceId: t.workspaceId, ...input });
const draftsOf = (t, actor, status = 'pending') => must(read(t, actor, 'list_drafted_actions', { status })).actions;

/** An agent proposes an import; the answer is the Vorschlag's id. */
function propose(t, args, key) {
  const r = must(runGoverned(seat(t, 'agent'), getAction('import_settlement'), { workspaceId: t.workspaceId, ...args, idempotencyKey: key }));
  assert.equal(r.drafted, true, JSON.stringify(r));
  return r.actionId;
}

function world() {
  const t = settlementWorld();
  setTemplate(t);
  // The booking names its payer as before D319, so the approval below shows that the stored document ran whole.
  must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'test world', idempotencyKey: 'payer-in-text' }));
  return t;
}

test('a drafted import names no payer to an agent while it waits and after it ran, and the owner reads it whole', () => {
  const t = world();
  const asObject = propose(t, { settlement: documentOf(1) }, 'draft-object');
  const asText = propose(t, { content: JSON.stringify(documentOf(2)) }, 'draft-text');
  const own = draftsOf(t, 'user');
  const seen = draftsOf(t, 'agent');
  for (const id of [asObject, asText]) {
    const mine = own.find((a) => a.actionId === id);
    const theirs = seen.find((a) => a.actionId === id);
    assert.match(JSON.stringify(mine.payload), NAMED, 'the owner reads who paid');
    assert.equal(mine.payersHidden, undefined);
    assert.doesNotMatch(JSON.stringify(theirs), NAMED);
    assert.equal(theirs.payersHidden, true, 'it says that something is withheld');
  }
  // What an agent needs to recognise its own proposal stays: the source, the ids, the amounts.
  const [shown] = seen.find((a) => a.actionId === asObject).payload.settlement.events;
  assert.deepEqual(shown, { id: 'kw:sale:1', kind: 'sale', day: '2026-07-03', currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 }, refs: { orderId: 'order-1' } });

  // THE VIEW ONLY: the approval replays the stored document, so the booking keeps its full text.
  for (const id of [asObject, asText]) must(runGoverned(seat(t, 'user'), getAction('approve_drafted_action'), { workspaceId: t.workspaceId, actionId: id }));
  const texts = t.store.db.prepare('SELECT e.description FROM journal_entry e JOIN settlement_event s ON s.entry_id = e.id WHERE s.workspace_id = ? ORDER BY s.event_id').all(t.workspaceId).map((r) => r.description);
  assert.equal(texts.length, 2);
  for (const text of texts) assert.match(text, NAMED);
  const executed = draftsOf(t, 'agent', 'executed');
  assert.equal(executed.length, 2);
  assert.doesNotMatch(JSON.stringify(executed), NAMED, 'nor after a person approved it');
  // Asking again under the same key replays the stored answer: no payer in it either.
  assert.doesNotMatch(JSON.stringify(runGoverned(seat(t, 'agent'), getAction('import_settlement'), { workspaceId: t.workspaceId, settlement: documentOf(1), idempotencyKey: 'draft-object' })), NAMED);
});

test('a rejected import names no payer to an agent', () => {
  const t = world();
  const id = propose(t, { settlement: documentOf(3) }, 'draft-reject');
  must(runGoverned(seat(t, 'user'), getAction('reject_drafted_action'), { workspaceId: t.workspaceId, actionId: id, reason: 'falscher Monat' }));
  const [seen] = draftsOf(t, 'agent', 'rejected');
  assert.equal(seen.rejectReason, 'falscher Monat');
  assert.doesNotMatch(JSON.stringify(seen), NAMED);
});

test('no read verb of the registry names the payer of a waiting import to an agent, the session trace included', () => {
  const t = world();
  propose(t, { settlement: documentOf(4) }, 'draft-sweep');
  const sessionId = must(read(t, 'user', 'list_agent_sessions')).sessions[0]?.sessionId;
  assert.ok(sessionId, 'the proposal was traced');
  const known = { sessionId, q: 'Quastenfux', query: 'Quastenfux', from: '2026-01-01', to: '2026-12-31', status: 'pending' };
  let answered = 0;
  const leaks = [];
  for (const action of ACTIONS) {
    if (action.kind !== 'read') continue;
    const props = action.inputSchema?.properties ?? {};
    const required = action.inputSchema?.required ?? [];
    const base = Object.fromEntries(required.filter((k) => k in known).map((k) => [k, known[k]]));
    for (const input of [base, ...Object.keys(known).filter((k) => k in props).map((k) => ({ ...base, [k]: known[k] }))]) {
      let answer;
      try {
        answer = action.run(seat(t, 'agent'), { workspaceId: t.workspaceId, ...input });
      } catch {
        continue;
      }
      if (answer?.ok !== true) continue;
      answered += 1;
      // The word that was asked for may come back in the echo of the question, never beside the record.
      const text = JSON.stringify(answer).replaceAll('"Quastenfux"', '');
      if (NAMED.test(text)) leaks.push(action.name);
    }
  }
  assert.ok(answered > 100, `the sweep reached ${answered} answers`);
  assert.deepEqual(leaks, []);
  assert.match(JSON.stringify(draftsOf(t, 'user')), NAMED, 'the control: the name is in the record');
});

test('settlement.agent_sees_email = shown: the agent reads the proposal as the owner reads it', () => {
  const t = world();
  propose(t, { settlement: documentOf(5) }, 'draft-shown');
  must(settingsSet(t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'test', idempotencyKey: 'shown' }));
  assert.deepEqual(draftsOf(t, 'agent').map((a) => a.payload), draftsOf(t, 'user').map((a) => a.payload));
  assert.equal(draftsOf(t, 'agent')[0].payersHidden, undefined);
});

/** The same event without the payer refs, so nothing but the allow-list can catch the name. */
const bare = (n, over = {}) => {
  const { refs: _refs, ...rest } = event(n);
  return { ...rest, ...over };
};

test('no shape of the document carries the payer, and it says that something is withheld', () => {
  const doc = (events, over = {}) => documentOf(6, { events, ...over });
  const text = JSON.stringify(doc([bare(6)]));
  const shapes = {
    object: { settlement: doc([bare(6)]) },
    'an event that is a text': { settlement: doc([bare(5, { counterparty: undefined, description: undefined }), JSON.stringify(bare(6))]) },
    'an event that is an array': { settlement: doc([[bare(6)]]) },
    'an event wrapped once more': { settlement: doc([{ event: bare(6) }]) },
    'events that are an object': { settlement: doc({ first: bare(6) }) },
    'events that are a text': { settlement: doc(JSON.stringify([bare(6)])) },
    'a listed field that holds an object': { settlement: doc([bare(6, { counterparty: undefined, description: undefined, kind: { of: PAYER } })]) },
    'other refs': { settlement: doc([bare(6, { counterparty: undefined, description: undefined, refs: { customerName: PAYER, email: 'zwirbelina@quastenfux.example' } })]) },
    'extra fields of an event': { settlement: doc([bare(6, { counterparty: undefined, description: undefined, customer: { name: PAYER }, payer: PAYER, document: { number: 'KW-6', name: PAYER } })]) },
    'extra fields of the document': { settlement: doc([], { warnings: [`Betrag von ${PAYER} unklar`], description: PAYER, signConvention: PAYER, source: { system: SYSTEM, processor: PROCESSOR, contact: PAYER } }) },
    'no schema': { settlement: doc([bare(6)], { schema: undefined }) },
    'a wrong schema': { settlement: doc([bare(6)], { schema: 'Till-Settlement/V1' }) },
    'the document as a text': { settlement: text },
    content: { content: text },
    'content with a byte order mark': { content: `\uFEFF${text}` },
    'content written twice': { content: JSON.stringify(text) },
    'content cut short': { content: text.slice(0, -1) },
    'content that is an object': { content: doc([bare(6)]) },
    'the document one level too high': doc([bare(6)]),
    'the document one level too high, without a schema': doc([bare(6)], { schema: undefined }),
    'events beside the document': { settlement: doc([]), events: [bare(6)] },
    'an argument no verb takes': { settlement: doc([]), note: PAYER },
    'a field in the days of the file': { settlement: doc([]), fileDays: { first: '2026-07-01', last: '2026-07-31', who: PAYER } },
    'a day that is a name': { settlement: doc([]), confirmEdgeDays: ['2026-07-01', PAYER] },
    'a marker that carries a name': { content: { omitted: true, bytes: 3, reason: PAYER } },
    ...Object.fromEntries(['kind', 'day', 'date', 'month', 'currency', 'amount', 'net'].map((k) => [`a ${k} that is a name`, { settlement: doc([bare(6, { counterparty: undefined, description: undefined, [k]: PAYER })]) }])),
    'a generatedAt that is a name': { settlement: doc([], { generatedAt: PAYER }) },
    'a schema that is a name': { settlement: doc([], { schema: PAYER }) },
    attachments: { attachments: [{ fileName: `Rechnung ${PAYER}.pdf`, contentBase64: Buffer.from(PAYER).toString('base64'), documentNumber: 'KW-6' }] },
  };
  const secret = Buffer.from(PAYER).toString('base64');
  for (const [name, args] of Object.entries(shapes)) {
    for (const [verb, input] of [['import_settlement', args], ['call_tool', { name: 'import_settlement', args }], ['batch_of_calls', { calls: [{ tool: 'import_settlement', args }] }]]) {
      const before = JSON.stringify(input);
      const view = withoutPayers(verb, input);
      assert.doesNotMatch(JSON.stringify(view.args), NAMED, `${name}, ${verb}`);
      assert.equal(JSON.stringify(view.args).includes(secret), false, `${name}, ${verb}`);
      assert.equal(view.hidden, true, `${name}, ${verb}`);
      assert.equal(JSON.stringify(input), before, `${name}, ${verb}: the record itself is untouched`);
    }
  }
  assert.deepEqual(withoutPayers('import_settlement', shapes.attachments).args, { attachments: [{ documentNumber: 'KW-6', omitted: true }] });
});

test('a call that names a document verb and sends its arguments as a text shows none of it', () => {
  for (const args of [JSON.stringify({ settlement: documentOf(6, { schema: undefined }) }), `{"settlement":{"events":[{"counterparty":"${PAYER}"`, [`Zahlung von ${PAYER}`]]) {
    for (const call of [{ name: 'import_settlement', args }, { verb: 'import_settlement', input: args }, { rule: { action: { tool: 'import_settlement', inputTemplate: args } } }]) {
      const view = withoutPayers('call_tool', call);
      assert.doesNotMatch(JSON.stringify(view.args), NAMED, JSON.stringify(call));
      assert.equal(view.hidden, true);
    }
  }
});

test('what the trace withheld when it stored the call comes through unchanged, its size included', () => {
  const stored = { content: { omitted: true, bytes: 342 }, settlement: { schema: 'till-settlement/v1', events: [{ omitted: true, bytes: 12 }] } };
  assert.deepEqual(withoutPayers('import_settlement', stored), { args: stored, hidden: false });
  assert.deepEqual(withoutPayers('import_settlement', { redacted: true }), { args: { redacted: true }, hidden: false });
});

test('a refused call that put the document one level too high names nobody in the trace', () => {
  const t = world();
  const r = runGoverned(seat(t, 'agent'), getAction('import_settlement'), { workspaceId: t.workspaceId, ...documentOf(12, { events: [bare(12)] }), idempotencyKey: 'too-high' });
  assert.equal(r.ok, false);
  const sessionId = must(read(t, 'user', 'list_agent_sessions')).sessions[0].sessionId;
  const trace = JSON.stringify(must(read(t, 'agent', 'get_agent_session', { sessionId })));
  assert.match(trace, /"events":\{"omitted":true/, 'the call is in the trace, its document withheld');
  assert.doesNotMatch(trace, NAMED);
});

test('a document is recognised by its schema mark wherever it stands, in a text too', () => {
  const doc = documentOf(7, { events: [bare(7)] });
  for (const args of [{ x: doc }, { x: [{ y: doc }] }, { x: JSON.stringify(doc) }, { x: JSON.stringify({ y: JSON.stringify(doc) }) }]) {
    const view = withoutPayers('some_plugin_verb', args);
    assert.doesNotMatch(JSON.stringify(view.args), NAMED);
    assert.equal(view.hidden, true);
  }
  let deep = doc;
  for (let i = 0; i < 60; i += 1) deep = { deeper: deep };
  assert.doesNotMatch(JSON.stringify(withoutPayers('some_plugin_verb', deep).args), NAMED);
});

test('a document that names nobody comes through whole, so an agent can read back what it proposed', () => {
  const clean = documentOf(8, {
    generatedAt: '2026-10-05T06:00:00.000Z', period: { from: '2026-07-01', to: '2026-07-31' }, clearingAccount: '1095',
    source: { system: SYSTEM, processor: PROCESSOR, entity: 'CH' },
    events: [{ id: 'kw:sale:8', kind: 'sale', day: '2026-07-03', date: '2026-07-03T10:00:00.000Z', month: '2026-07', currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 }, document: { type: 'invoice', number: 'KW-8' }, refs: { chargeId: 'ch_8', payoutId: 'po_8' } },
      { id: 'kw:fee:8', kind: 'processing_fee', day: '2026-07-03', currency: 'CHF', amount: -1.5, net: -1.5, vat: null, document: null, refs: null }],
  });
  const args = { workspaceId: 'ws_1', settlement: clean, fileDays: { first: '2026-07-01', last: '2026-07-31' }, confirmEdgeDays: ['2026-07-31'], expectReviewSha256: 'a'.repeat(64), idempotencyKey: 'k', agentReason: 'Juli' };
  assert.deepEqual(withoutPayers('import_settlement', args), { args, hidden: false });
  assert.deepEqual(withoutPayers('call_tool', { name: 'import_settlement', args }), { args: { name: 'import_settlement', args }, hidden: false });
});

test('no other verb loses an argument', () => {
  const bank = { bankTxnId: 'btx_1', description: 'Miete Juli', counterparty: 'Vermietung Beispiel AG', content: 'a;b\n1;2', target: { settlement: { mode: 'single', description: 'x' }, events: [{ description: 'y' }] }, lines: [{ amountMinor: 5 }], nothing: null };
  assert.deepEqual(withoutPayers('book_bank_line', bank), { args: bank, hidden: false });
  const sale = { assetId: 'a1', counterpartyName: 'Garage Erfunden AG', proceedsMinor: 5000 };
  assert.deepEqual(withoutPayers('asset_dispose', sale), { args: sale, hidden: false }, 'the buyer of an asset is no payer of a settlement');
  const asked = { workspaceId: 'ws_1', memberId: 'user_3', capability: 'post', action: 'import_settlement' };
  assert.deepEqual(withoutPayers('explain_member_access', asked), { args: asked, hidden: false }, 'a question about a document verb carries no document');
  assert.deepEqual(withoutPayers('call_tool', { name: 'asset_dispose', args: sale }), { args: { name: 'asset_dispose', args: sale }, hidden: false });
});

test('every verb that takes a settlement document is known to the view', () => {
  const takers = ACTIONS.filter((a) => a.inputSchema?.properties?.settlement?.type === 'object').map((a) => a.name);
  assert.ok(takers.includes('import_settlement') && takers.length >= 3, takers.join(', '));
  const doc = documentOf(9, { schema: undefined, events: [bare(9)] });
  for (const verb of [...takers, 'settlement_from_table']) {
    assert.equal(withoutPayers(verb, { content: PAYER, settlement: doc }).hidden, true, verb);
    assert.doesNotMatch(JSON.stringify(withoutPayers(verb, { content: PAYER, settlement: doc }).args), NAMED, verb);
  }
});

test('an event the reader refuses is still masked in the draft it came with', () => {
  const t = world();
  propose(t, { settlement: documentOf(10, { events: [event(10), JSON.stringify(bare(11))] }), attachments: [{ fileName: `Rechnung ${PAYER}.pdf`, contentBase64: Buffer.from('%PDF-1.4 erfunden').toString('base64'), documentNumber: 'KW-10' }] }, 'draft-refused-event');
  const [seen] = draftsOf(t, 'agent');
  assert.doesNotMatch(JSON.stringify(seen), NAMED);
  assert.equal(seen.payersHidden, true);
  const sessionId = must(read(t, 'user', 'list_agent_sessions')).sessions[0].sessionId;
  assert.doesNotMatch(JSON.stringify(must(read(t, 'agent', 'get_agent_session', { sessionId }))), NAMED);
});
