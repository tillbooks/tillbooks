/**
 * The one erasure of typed words (C00 §2d, A16 «An erased customer»): every act that takes words about a customer,
 * about the erased one, about another one and about nobody TILL knows, on every way an agent's call can go.
 * SYNTHETIC BY CONSTRUCTION: invented names, words and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must } from './case-support.mjs';

/** One sentence per way, so that what one way leaves cannot hide behind another. */
const WAYS = {
  waiting: 'Liegt seit drei Wochen im Spital',
  'turned down': 'Lebt seit dem Sommer in Trennung',
  carried: 'Hat im Mai die Stelle verloren',
  failed: 'Wohnt jetzt bei der Schwester nebenan',
  approved: 'Kommt erst im Herbst wieder heim',
};
const REFUSAL = 'Nein, das wissen wir seit gestern besser';
/** The copies nobody needs: here no word about the erased customer may stand, said or not. */
const COPIES = /^(agent_action|agent_call|agent_turn|idempotency)\./;

function world() {
  const w = book();
  w.policy([{ daysOverdue: 5, feeMinor: 2000 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const people = ['Nord', 'Ost'].map((name) => {
    const id = w.customer(name);
    return { id, doc: w.invoice(id), deal: must(w.act('deals_create', { title: `Auftrag ${name}`, contactId: id, valueMinor: 100_000, currency: 'CHF' })).deal.id };
  });
  let n = 0;
  const agent = (verb, input = {}) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  const where = (words) =>
    w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
      w.store.db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([c]) => `${name}.${c}`))).sort();
  return { w, nord: people[0], ost: people[1], agent, where };
}

const proposed = (x) => must(x.w.act('propose_dunning_run')).runId;
const issued = (x) => {
  const runId = proposed(x);
  must(x.w.act('issue_dunning_run', { runId, confirmed: true }));
  return runId;
};
/** Of a customer: `who` is a customer or undefined, for a name where the id belongs. */
const NAME = 'Beispielkunde Nord';
/** A person's own act: an agent is refused, and no proposal is filed. */
const NO_PROPOSAL = new Set(['mark_dunning_letter_posted']);
const both = (verb, input) => (x) => [x.nord, x.ost].forEach(({ id }) => must(x.w.act(verb, { contactId: id, ...input })));
const ofCustomer = {
  contacts_set_standing: [both('contacts_set_standing', { blockScope: 'orders', blockReason: 'Neu' }), (who, words) => ({ contactId: who?.id ?? NAME, blockScope: null, blockReason: words })],
  contacts_set_credit_limit: [both('contacts_set_credit_limit', { limitMinor: 1000 }), (who, words) => ({ contactId: who?.id ?? NAME, limitMinor: 100_000, reason: words })],
  extend_invoice_due_date: [() => 0, (who, words) => ({ documentId: who?.doc ?? NAME, newDueDate: '2026-06-05', reason: words })],
  record_held_back: [() => 0, (who, words) => ({ documentId: who?.doc ?? NAME, amountMinor: 100, reasonCode: 'quality', note: words })],
  dunning_run_exclude: [proposed, (who, words, runId) => ({ runId, debtorId: who?.id ?? NAME, reason: words })],
  dunning_run_edit: [proposed, (who, words, runId) => ({ runId, debtorId: who?.id ?? NAME, letterText: words, reason: words })],
  mark_dunning_letter_posted: [issued, (who, words, runId) => ({ runId, debtorId: who?.id ?? NAME, postedOn: '2026-06-10', reason: words })],
};
/** Of a whole run: about everybody on it, or about nobody known when it names no run. */
const ofRun = {
  propose_dunning_run: [() => 0, (_, words) => ({ netCredits: 'warn', overrideReason: words })],
  issue_dunning_run: [proposed, (who, words, runId) => ({ runId: who ? runId : '2026-06-10', confirmed: true, netCredits: 'warn', overrideReason: words })],
  dunning_fee_reverse: [issued, (who, words, runId) => ({ runId: who ? runId : '2026-06-10', reason: words, refreeze: 'hold', overrideReason: words })],
};

/** The agent asks on every way; answers how many calls became a proposal. */
function askEveryWay(x, verb, [setUp, inputOf], who) {
  const at = setUp(x);
  const ask = (way, carried = false) => {
    const input = inputOf(who, WAYS[way], at);
    return (carried ? x.agent('call_tool', { name: verb, args: { workspaceId: x.w.workspaceId, idempotencyKey: `innen-${way}`, ...input } }) : x.agent(verb, input)).actionId;
  };
  const asked = [];
  const file = (way, then, carried) => {
    const actionId = ask(way, carried);
    if (actionId === undefined) return;
    asked.push(way);
    then(actionId);
  };
  const reject = (actionId) => must(x.w.act('reject_drafted_action', { actionId, reason: REFUSAL }));
  file('waiting', () => {});
  file('turned down', reject);
  file('carried', reject, true);
  // Approved without the right to: the call ran and wrote nothing.
  file('failed', (actionId) => x.w.store.db.prepare("UPDATE agent_action SET result_json = ? WHERE id = ?").run(JSON.stringify({ ok: false, error: 'unexpected' }), actionId));
  file('approved', (actionId) => x.w.act('approve_drafted_action', { actionId }));
  return asked;
}

function eraseNord(x) {
  // A fee that still stands is a debt, and a debtor is not erased.
  for (const { id } of x.w.store.db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ? AND fee_entry_id IS NOT NULL').all(x.w.workspaceId)) x.w.act('dunning_fee_reverse', { runId: id });
  x.w.pay(x.nord.id, x.nord.doc, x.w.item(x.nord.doc).openMinor, '2026-06-10');
  must(x.w.act('deals_mark', { dealId: x.nord.deal, status: 'lost' }));
  const answer = must(x.w.act('contacts_anonymise', { contactId: x.nord.id }));
  const said = new Set([...answer.typedWordsLeft, ...answer.retained.filter((r) => r.rows > 0)].flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)));
  return (words) => [...new Set(x.where(words))].filter((place) => COPIES.test(place) || !said.has(place));
}
const nothingLeft = (x, unsaid, verb) => {
  for (const words of [...Object.values(WAYS), REFUSAL]) assert.deepEqual(unsaid(words), [], `${verb}: ${words}`);
  assert.ok(x.w.store.db.prepare('SELECT 1 FROM agent_call WHERE workspace_id = ?').get(x.w.workspaceId), 'the calls themselves stay on record');
};

for (const [verb, act] of Object.entries({ ...ofCustomer, ...ofRun })) {
  test(`${verb}, about the erased customer: no copy keeps a word, on any way, and what stays is said`, () => {
    const x = world();
    const asked = askEveryWay(x, verb, act, x.nord);
    assert.deepEqual(asked, NO_PROPOSAL.has(verb) ? [] : Object.keys(WAYS), 'every way was gone');
    for (const words of [...Object.values(WAYS), ...(asked.length > 0 ? [REFUSAL] : [])]) assert.ok(x.where(words).length > 0, `${words} was kept before`);
    nothingLeft(x, eraseNord(x), verb);
  });

  test(`${verb}, about nobody TILL knows: the words were never kept, or go too`, () => {
    const x = world();
    const asked = askEveryWay(x, verb, act, undefined);
    if (verb in ofCustomer) assert.deepEqual([asked, ...Object.values(WAYS).map((words) => x.where(words))], [[], ...Object.values(WAYS).map(() => [])], 'refused before it is a proposal, and no word on record');
    nothingLeft(x, eraseNord(x), verb);
  });
}

for (const [verb, act] of Object.entries(ofCustomer)) {
  test(`${verb}, about another customer on the same run: every word stays where it was`, () => {
    const x = world();
    askEveryWay(x, verb, act, x.ost);
    const all = () => [...Object.values(WAYS), REFUSAL].map((words) => x.where(words));
    const before = all();
    eraseNord(x);
    assert.deepEqual(all(), before);
  });
}
