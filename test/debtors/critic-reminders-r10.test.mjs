/**
 * D344 part 2, tenth independent look: only the repair since round 9, at 88ad936a41
 * (`docs/planning/critics/erp-open-reminders-r10.md`). SYNTHETIC BY CONSTRUCTION: invented names, words and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must } from './case-support.mjs';

const W = 'Liegt seit drei Wochen im Spital';
const NO = 'Nein, das wissen wir seit gestern besser';

/** Nord is erased. Ost and West stay. Each has an overdue invoice and a deal; an agent asks, a person decides. */
function world({ shared, name } = {}) {
  const w = book({ shared, name });
  w.policy([{ daysOverdue: 5, feeMinor: 2000 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  const make = (label) => {
    const id = w.customer(label);
    return { id, doc: w.invoice(id), deal: must(w.act('deals_create', { title: `Auftrag ${label}`, contactId: id, valueMinor: 100_000, currency: 'CHF' })).deal.id };
  };
  const [nord, ost] = [make('Nord'), make('Ost')];
  let n = 0;
  const agent = (verb, input = {}) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  const where = (words = W, only = () => true) =>
    w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name: table }) =>
      w.store.db.prepare(`SELECT * FROM "${table}"`).all().filter(only).flatMap((row) =>
        Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([c]) => `${table}.${c}`))).sort();
  const settle = (who) => w.item(who.doc).openMinor > 0 && w.pay(who.id, who.doc, w.item(who.doc).openMinor, '2026-06-10');
  const erase = (who = nord) => {
    for (const { id } of w.store.db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ? AND fee_entry_id IS NOT NULL').all(w.workspaceId)) w.act('dunning_fee_reverse', { runId: id });
    if (w.store.db.prepare('SELECT contact_id AS c FROM deal WHERE id = ?').get(who.deal).c === who.id) must(w.act('deals_mark', { dealId: who.deal, status: 'lost' }));
    return must(w.act('contacts_anonymise', { contactId: who.id }));
  };
  const reject = (actionId, reason = 'nein') => must(w.act('reject_drafted_action', { actionId, reason }));
  const unsaid = (answer, words = W) => {
    const said = new Set([...answer.typedWordsLeft, ...answer.retained.filter((r) => r.rows > 0)].flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)));
    return [...new Set(where(words))].filter((place) => !said.has(place));
  };
  const action = (id) => w.store.db.prepare('SELECT * FROM agent_action WHERE id = ?').get(id);
  return { w, nord, ost, agent, where, erase, settle, reject, unsaid, action };
}

/** Every act about a whole run of Ost alone, on every way: nothing of it is Nord's, who paid before. */
for (const [verb, setUp, inputOf] of [
  ['propose_dunning_run', () => 0, (_, words) => ({ netCredits: 'warn', overrideReason: words })],
  ['issue_dunning_run', (x) => must(x.w.act('propose_dunning_run')).runId, (runId, words) => ({ runId, confirmed: true, netCredits: 'warn', overrideReason: words })],
  ['dunning_fee_reverse', (x) => { const { runId } = must(x.w.act('propose_dunning_run')); must(x.w.act('issue_dunning_run', { runId, confirmed: true })); return runId; }, (runId, words) => ({ runId, reason: words, refreeze: 'hold', overrideReason: words })],
  ['discard_dunning_run', (x) => must(x.w.act('propose_dunning_run')).runId, (runId) => ({ runId })],
]) {
  for (const way of ['waiting', 'turned down', 'carried', 'approved']) {
    test(`${verb} on a run of Ost alone, ${way}: every word stays when Nord is erased`, () => {
      const x = world();
      x.settle(x.nord);
      const input = inputOf(setUp(x), W);
      const { actionId } = way === 'carried' ? x.agent('call_tool', { name: verb, args: { workspaceId: x.w.workspaceId, idempotencyKey: 'innen', ...input } }) : x.agent(verb, input);
      assert.ok(actionId);
      if (way === 'turned down' || way === 'carried') x.reject(actionId, NO);
      if (way === 'approved') must(must(x.w.act('approve_drafted_action', { actionId })).result);
      // The fee goes back first: that answer repeats the run.
      for (const { id } of x.w.store.db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ? AND fee_entry_id IS NOT NULL').all(x.w.workspaceId)) x.w.act('dunning_fee_reverse', { runId: id });
      const all = () => [x.where(), x.where(NO), x.action(actionId).status];
      const before = all();
      must(x.w.act('deals_mark', { dealId: x.nord.deal, status: 'lost' }));
      must(x.w.act('contacts_anonymise', { contactId: x.nord.id }));
      // A run nobody made may be about anybody (A16).
      if (verb === 'propose_dunning_run' && way !== 'approved') return;
      assert.deepEqual(all(), before);
    });
  }
}

/** Ost is the only late customer and has enough credit: no run is made. */
function leftOut(x, who, ask) {
  const { openMinor } = x.w.item(who.doc);
  must(x.w.act('record_payment', { direction: 'incoming', date: '2026-06-10', amountMinor: 2 * openMinor, bankAccountId: x.w.accId('1020'), counterpartyKind: 'customer', counterpartyId: who.id, intent: 'post_payment' }));
  return ask();
}
for (const by of ['a person', 'an agent']) {
  test(`B2: ${by} left Ost alone out: what stands in Ost's own copies stays when Nord is erased, and is said`, () => {
    const x = world();
    x.settle(x.nord);
    leftOut(x, x.ost, () => {
      if (by === 'a person') return must(x.w.act('propose_dunning_run', { netCredits: 'skip', overrideReason: W }));
      return must(must(x.w.act('approve_drafted_action', { actionId: x.agent('propose_dunning_run', { netCredits: 'skip', overrideReason: W }).actionId })).result);
    });
    const before = x.where();
    const a = x.erase();
    assert.deepEqual([x.where(), a.retained.find((r) => r.table === 'dunning_credit').rows], [before, 1]);
    // Ost's credit is used up, then Ost goes too: only the row that nobody may change is left.
    const paid = x.w.store.db.prepare('SELECT id FROM payment WHERE counterparty_id = ? ORDER BY rowid DESC').get(x.ost.id).id;
    const { openMinor } = x.w.item(x.ost.doc);
    for (const documentId of [x.ost.doc, x.w.invoice(x.ost.id, { dueDate: '2026-07-01' })]) must(x.w.act('allocate_payment', { intent: 'allocate_payment', paymentId: paid, allocations: [{ documentId, amountMinor: openMinor }] }));
    assert.deepEqual([x.unsaid(x.erase(x.ost)), x.where()], [[], ['dunning_credit.override_reason']]);
  });
}

test('B2: another company with a choice that left everybody out is neither counted nor searched', () => {
  const x = world();
  const y = world({ shared: { store: x.w.store, clock: x.w.clock, deps: x.w.deps }, name: 'Zweitbetrieb GmbH' });
  y.settle(y.nord);
  leftOut(y, y.ost, () => must(y.w.act('propose_dunning_run', { netCredits: 'skip', overrideReason: W })));
  const mine = (words) => y.where(words, (r) => r.workspace_id === y.w.workspaceId);
  const before = mine(W);
  x.settle(x.nord);
  const a = x.erase();
  assert.equal(a.retained.find((r) => r.table === 'dunning_credit')?.rows ?? 0, 0);
  assert.deepEqual(mine(W), before);
});

for (const [name, ask] of [
  ['extend_invoice_due_date', (x) => ({ documentId: x.ost.doc, newDueDate: '2026-06-05' })],
  ['record_held_back', (x) => ({ documentId: x.ost.doc, amountMinor: 100, reasonCode: 'quality' })],
  ['contacts_set_credit_limit', (x) => ({ contactId: x.ost.id, limitMinor: 100000 })],
]) {
  test(`why ${name} about Ost was turned down stays, ids beside Nord's`, () => {
    const x = world();
    must(x.w.act('contacts_set_credit_limit', { contactId: x.ost.id, limitMinor: 10 }));
    const a = x.agent(name, ask(x));
    assert.ok(a.actionId, JSON.stringify(a));
    x.reject(a.actionId, NO);
    x.settle(x.nord);
    x.erase();
    assert.equal(x.action(a.actionId).reject_reason, NO);
  });
}

test('a proposal for a run of Ost that was discarded since: every word stays when Nord is erased', () => {
  const x = world();
  x.settle(x.nord);
  const { runId } = must(x.w.act('propose_dunning_run'));
  const { actionId } = x.agent('issue_dunning_run', { runId, netCredits: 'warn', overrideReason: W });
  x.reject(actionId, NO);
  must(x.w.act('discard_dunning_run', { runId }));
  const before = [x.where(), x.where(NO)];
  x.erase();
  assert.deepEqual([x.where(), x.where(NO)], before);
});
