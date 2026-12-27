/**
 * D344 part 2, ninth independent look: only the repair since round 8, at 572a7bb388
 * (`docs/planning/critics/erp-open-reminders-r9.md`). SYNTHETIC BY CONSTRUCTION: invented names, words and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must } from './case-support.mjs';

const W = 'Liegt seit drei Wochen im Spital';

/** Two customers with an overdue invoice each; an agent asks, a person decides. */
function world({ feeMinor = 0, shared, name } = {}) {
  const w = book({ shared, name });
  w.policy([{ daysOverdue: 5, feeMinor }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const [doc, theirs] = [w.invoice(nord), w.invoice(ost)];
  let n = 0;
  const agent = (verb, input = {}) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  const where = (words = W, only = () => true) =>
    w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name: table }) =>
      w.store.db.prepare(`SELECT * FROM "${table}"`).all().filter(only).flatMap((row) =>
        Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([c]) => `${table}.${c}`)));
  const settle = (id, contactId) => w.pay(contactId, id, w.item(id).openMinor, '2026-06-10');
  const erase = (contactId = nord) => {
    if (contactId === nord) settle(doc, nord);
    return must(w.act('contacts_anonymise', { contactId }));
  };
  const reject = (actionId, reason = 'nein') => must(w.act('reject_drafted_action', { actionId, reason }));
  const unsaid = (answer, words = W) => {
    const said = new Set([...answer.typedWordsLeft, ...answer.retained.filter((r) => r.rows > 0)].flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)));
    return [...new Set(where(words))].filter((place) => !said.has(place)).sort();
  };
  const action = (id) => w.store.db.prepare('SELECT * FROM agent_action WHERE id = ?').get(id);
  const kept = (answer, table) => answer.retained.find((r) => r.table === table)?.rows;
  return { w, nord, ost, doc, theirs, agent, where, erase, settle, reject, unsaid, action, kept };
}

/** A third customer whose invoice is paid before any run: never on one. */
function paidUp(x) {
  const late = x.w.customer('Spät');
  x.settle(x.w.invoice(late), late);
  return late;
}

test('S2: a discarded run of other customers keeps its reason when somebody else is erased', () => {
  const x = world();
  const late = paidUp(x);
  const { actionId } = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W });
  const { runId } = must(must(x.w.act('approve_drafted_action', { actionId })).result);
  must(x.w.act('discard_dunning_run', { runId }));
  const before = x.where();
  x.erase(late);
  assert.deepEqual(x.where(), before);
});

for (const words of [W, 'Scheidung']) {
  test(`B2: the reason of a choice that left everybody out, so no run was made, is said (${words})`, () => {
    const x = world();
    x.settle(x.theirs, x.ost);
    const { openMinor } = x.w.item(x.doc);
    const paid = must(x.w.act('record_payment', { direction: 'incoming', date: '2026-06-10', amountMinor: 2 * openMinor, bankAccountId: x.w.accId('1020'), counterpartyKind: 'customer', counterpartyId: x.nord, intent: 'post_payment' }));
    const r = must(x.w.act('propose_dunning_run', { netCredits: 'skip', overrideReason: words }));
    assert.deepEqual([r.runId, r.reason], [null, 'credit_covers']);
    for (const documentId of [x.doc, x.w.invoice(x.nord, { dueDate: '2026-07-01' })]) must(x.w.act('allocate_payment', { intent: 'allocate_payment', paymentId: paid.paymentId ?? paid.payment.id, allocations: [{ documentId, amountMinor: openMinor }] }));
    const v = x.w.act('contacts_anonymise', { contactId: x.nord });
    assert.deepEqual(x.unsaid(must(v), words), []);
  });
}

for (const [how, runIdOf] of [['its day', () => '2026-06-10'], ['the id of the proposal that waits', (x) => x.agent('propose_dunning_run').actionId]]) {
  for (const [verb, input] of [['issue_dunning_run', { netCredits: 'warn', overrideReason: W, confirmed: true }], ['dunning_fee_reverse', { reason: W }]]) {
    for (const end of ['turned down', 'refused at the approval', 'waiting']) {
      test(`S1: the reason in ${verb} that names the run by ${how}, ${end}`, () => {
        const x = world();
        const runId = runIdOf(x);
        const { actionId } = x.agent(verb, { runId, ...input });
        if (end === 'turned down') x.reject(actionId);
        if (end === 'refused at the approval') assert.equal(x.w.act('approve_drafted_action', { actionId }).ok, false);
        assert.deepEqual(x.unsaid(x.erase()), []);
      });
    }
  }
}

test('holds: an empty debtorId beside a documentId', () => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  const a = x.w.act('dunning_run_edit', { runId, documentId: x.doc, debtorId: '', level: 2 });
  const b = x.w.act('dunning_run_exclude', { runId, documentId: x.doc, debtorId: '' });
  assert.deepEqual([a.error, b.error], ['invalid_input', 'invalid_input'], 'the act itself never took it, so the new check refuses nothing that worked');
});

test('holds: an agent that acts by itself: the reason of a run of others stays', () => {
  const x = world();
  const late = paidUp(x);
  must(x.w.act('set_agent_dial', { capability: 'dun', level: 'auto' }));
  const r = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W });
  assert.ok(r.runId, JSON.stringify(r).slice(0, 200));
  const before = x.where();
  x.erase(late);
  assert.deepEqual(x.where(), before);
  assert.deepEqual(x.unsaid(x.erase()), []);
});

test('holds: retained counts: none, a discarded run, two runs, two posted letters, a merge, another company', () => {
  const x = world();
  const none = x.erase(paidUp(x));
  assert.deepEqual([x.kept(none, 'dunning_credit') ?? 0, x.kept(none, 'dunning_posting') ?? 0], [0, 0]);
  const first = must(x.w.act('propose_dunning_run', { netCredits: 'warn', overrideReason: 'Verworfen' })).runId;
  must(x.w.act('discard_dunning_run', { runId: first }));
  for (const day of ['2026-06-10', '2026-06-20']) {
    x.w.at(day);
    const { runId } = must(x.w.act('propose_dunning_run', { netCredits: 'warn', overrideReason: 'Scheidung' }));
    must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
    must(x.w.act('mark_dunning_letter_posted', { runId, debtorId: x.nord, postedOn: day, reason: 'Alkohol' }));
    must(x.w.act('mark_dunning_letter_posted', { runId, debtorId: x.ost, postedOn: day, reason: 'Ferien' }));
  }
  const west = x.w.customer('West');
  must(x.w.act('contacts_merge', { sourceId: x.nord, targetId: west }));
  x.w.pay(west, x.doc, x.w.item(x.doc).openMinor, '2026-06-20');
  const answer = x.erase(west);
  assert.deepEqual([x.kept(answer, 'dunning_credit'), x.kept(answer, 'dunning_posting')], [2, 2]);
  assert.deepEqual([x.unsaid(answer, 'Scheidung'), x.unsaid(answer, 'Alkohol')], [[], []]);
});

test('holds: another company with the same words and a waiting run is not touched', () => {
  const x = world();
  const y = world({ shared: { store: x.w.store, clock: x.w.clock, deps: x.w.deps }, name: 'Zweitbetrieb GmbH' });
  const a = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W }).actionId;
  const b = y.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W }).actionId;
  const c = y.agent('extend_invoice_due_date', { documentId: y.doc, newDueDate: '2026-06-05' }).actionId;
  y.reject(c, W);
  x.erase();
  assert.deepEqual([x.action(a).status, x.action(b).status, JSON.parse(x.action(b).payload_json).overrideReason, x.action(c).reject_reason], ['stale', 'pending', W, W]);
});

test('holds: why a person turned it down: a held back note, an exclusion, a run, many at once, through call_tool', () => {
  const x = world();
  const rec = must(x.w.act('record_held_back', { documentId: x.doc, amountMinor: 100, reasonCode: must(x.w.call('list_held_back')).reasons[0] }));
  const heldBackId = rec.heldBackId ?? rec.heldBack?.heldBackId ?? rec.record?.heldBackId;
  const { runId } = must(x.w.act('propose_dunning_run'));
  const asks = [
    x.agent('settle_held_back', { heldBackId, outcome: 'paid' }),
    x.agent('dunning_run_exclude', { runId, debtorId: x.nord }),
    x.agent('issue_dunning_run', { runId, confirmed: true }),
    x.agent('discard_dunning_run', { runId }),
    x.agent('call_tool', { name: 'extend_invoice_due_date', args: { workspaceId: x.w.workspaceId, documentId: x.doc, newDueDate: '2026-06-06', idempotencyKey: 'i' } }),
  ];
  const ids = asks.map((a) => a.actionId).filter(Boolean);
  assert.equal(ids.length, 5, 'all of them wait');
  must(x.w.act('reject_drafted_actions', { ids, reason: 'Alkohol' }));
  x.erase();
  assert.deepEqual(ids.map((id) => x.action(id).reject_reason === 'Alkohol'), ids.map(() => false));
});

test('holds: malformed stored records do not stop an erasure', () => {
  const x = world();
  const id = x.agent('propose_dunning_run', { netCredits: 'warn', overrideReason: W }).actionId;
  x.reject(id, W);
  const put = (json, i) => {
    const row = { ...x.action(id), id: `aga_kaputt_${i}`, payload_json: json, result_json: i % 2 ? json : null };
    delete row.idempotency_key;
    const cols = Object.keys(row);
    x.w.store.db.prepare(`INSERT INTO agent_action (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  ['{"overrideReason": "abge', 'null', '[]', '"runId"', '[null, 3]', '{"runId": 5, "reason": null}', '{"name":"propose_dunning_run","args":null}', ''].forEach(put);
  x.erase();
  assert.deepEqual(x.where(W, (r) => 'reject_reason' in r), []);
});

test('holds: every reason about another customer on the same run stays: rows, answers, proposals, the reason of a person who turned one down', () => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  const ost = { runId, debtorId: x.ost };
  must(x.w.act('dunning_run_edit', { ...ost, letterText: 'Bitte melden Sie sich.', reason: 'Umzug' }));
  must(x.w.act('dunning_run_edit', { runId, documentId: x.theirs, feeMinor: 0, reason: 'Umzug' }));
  must(x.w.act('dunning_run_exclude', { ...ost, reason: 'Umzug' }));
  must(x.w.act('dunning_run_exclude', { ...ost, putBack: true, reason: 'Umzug' }));
  must(x.w.act('approve_drafted_action', { actionId: x.agent('dunning_run_exclude', { ...ost, reason: 'Umzug', agentReason: 'Umzug' }).actionId }));
  x.reject(x.agent('dunning_run_exclude', { ...ost, putBack: true, reason: 'Umzug' }).actionId);
  must(x.w.act('dunning_run_exclude', { ...ost, putBack: true, reason: 'Umzug' }));
  must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
  must(x.w.act('mark_dunning_letter_posted', { ...ost, postedOn: '2026-06-10', reason: 'Umzug' }));
  const before = x.where('Umzug');
  x.erase();
  assert.deepEqual(x.where('Umzug'), before);
});

for (const [verb, input] of [['dunning_run_exclude', {}], ['dunning_run_edit', { letterText: 'Bitte melden Sie sich.' }]]) {
  test(`B1: why a person turned down ${verb} for another customer on the same run stays`, () => {
    const x = world();
    const { runId } = must(x.w.act('propose_dunning_run'));
    const { actionId } = x.agent(verb, { runId, debtorId: x.ost, ...input });
    x.reject(actionId, 'Kunde Ost hat gestern am Telefon bezahlt');
    x.erase();
    assert.equal(x.action(actionId).reject_reason, 'Kunde Ost hat gestern am Telefon bezahlt');
  });
}
