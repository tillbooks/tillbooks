/**
 * US-A15.34: an agent's waiting issue never issues more than its card says. The critic's probes
 * (`critic-reminder-credit-approval.test.mjs`) hold the one-line case; here the total, the parts, and the lines that move
 * against each other. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function world(name) {
  let now = '2026-09-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location: ':memory:' });
  const box = [];
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', emailRelay: { send: (m) => (box.push(m), { ok: true }) } };
  const workspaceId = handleRest('create_workspace', { name, idempotencyKey: `ws-${name}` }, deps).body.workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const raw = (verb, input = {}, actor = 'studio') => handleRest(verb, { workspaceId, idempotencyKey: `a${(n += 1)}`, ...input }, { ...deps, actor }).body;
  const c = (verb, input) => {
    const r = raw(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const read = (verb, input = {}) => handleRest(verb, { workspaceId, ...input }, deps).body;
  read('vat_seed_defaults');
  c('set_creditor_profile', { creditorName: 'Werkstatt Beispiel GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '9999', town: 'Musterlingen', country: 'CH' }, iban: 'CH9300762011623852957' });
  const kunde = c('create_contact', { partyRole: 'customer', name: 'Kunde Synthetik AG', email: 'kunde@example.test', address: { street: 'Probegasse', houseNo: '5', zip: '9998', city: 'Probewil', country: 'CH' } }).contact.id;
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const w = {
    box, raw, c, read,
    setNow: (d) => (now = `${d}T08:00:00.000Z`),
    fee(minor, showInterest = false) {
      const base = { bookFee: minor > 0, feeMinor: minor, feeIncomeAccountId: minor > 0 ? acc('3600') : null, interestBp: 500, deadlineDays: 10, showInterest };
      c('set_dunning_config', { levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, ...base })) });
    },
    invoice(minor) {
      const id = c('create_document', { type: 'invoice', contactId: kunde, currency: 'CHF', dueDate: '2026-09-30', lines: [{ description: 'Arbeit', unitPriceMinor: minor }] }).document.id;
      c('issue_invoice', { invoiceId: id });
      return id;
    },
    credit(invoiceId, minor) {
      const made = c('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: minor });
      const creditNoteId = made.creditNoteId ?? made.document.id;
      c('issue_credit_note', { creditNoteId });
      return () => c('transition_document', { documentId: creditNoteId, to: 'cancelled' });
    },
    pay(documentId, minor) {
      const r = c('record_payment', { direction: 'incoming', date: now.slice(0, 10), amountMinor: minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: kunde, intent: 'post_payment', allocations: [{ documentId, amountMinor: minor }] });
      return () => c('reverse_payment', { intent: 'reverse_payment', paymentId: r.paymentId ?? r.payment.id });
    },
    propose: () => c('propose_dunning_run', {}).runId,
    draft(verb, runId) {
      const r = raw(verb, { runId }, 'agent');
      assert.equal(typeof r.actionId, 'string', JSON.stringify(r));
      return r.actionId;
    },
    card(actionId) {
      const a = read('list_drafted_actions', { status: 'pending' }).actions.find((x) => x.actionId === actionId || x.id === actionId);
      return [a.figures.amountMinor, a.changedSinceProposal];
    },
    approve: (actionId) => raw('approve_drafted_action', { actionId }),
    lines: (runId) => Object.fromEntries(read('get_dunning_run', { runId }).items.map((i) => [i.documentId, [i.overdueMinor, i.principalMinor]])),
    status: (runId) => read('get_dunning_run', { runId }).status,
    entries: () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n,
  };
  return w;
}

test('the amount rose: the waiting approval says so and issues nothing; drafted again, the card says the new total', () => {
  const w = world('up');
  const a = w.invoice(64000);
  const b = w.invoice(20000);
  const undo = w.credit(a, 14000);
  w.setNow('2026-10-20');
  const runId = w.propose();
  const first = w.draft('issue_dunning_run', runId);
  assert.deepEqual(w.card(first), [70000, false]);
  undo();
  assert.equal(w.card(first)[1], true, 'the card says it changed');
  const before = w.entries();
  assert.equal(w.approve(first).error, 'vorschlag_stale');
  assert.deepEqual([w.status(runId), w.entries()], ['proposed', before]);

  const again = w.draft('issue_dunning_run', runId);
  assert.deepEqual(w.card(again), [84000, false], 'both lines, as the issue would ask them');
  assert.equal(w.approve(again).ok, true);
  assert.deepEqual(w.lines(runId), { [a]: [64000, 64000], [b]: [20000, 20000] });
});

test('one line rises while another falls by the same: the total hides nothing', () => {
  const w = world('swap');
  const a = w.invoice(64000);
  const b = w.invoice(64000);
  const undo = w.credit(a, 14000);
  w.setNow('2026-10-20');
  const runId = w.propose();
  const id = w.draft('issue_dunning_run', runId);
  undo();
  w.credit(b, 14000);
  assert.equal(w.card(id)[1], true);
  assert.equal(w.approve(id).error, 'vorschlag_stale');
  assert.equal(w.status(runId), 'proposed');
});

/** An invoice of 640.00 with a level-1 fee of 15.00 booked, and a payment, before the second level is proposed. */
function secondLevel(name, paid) {
  const w = world(name);
  w.fee(1500);
  const doc = w.invoice(64000);
  w.setNow('2026-10-12');
  const first = w.propose();
  w.c('issue_dunning_run', { runId: first, confirmed: true });
  w.fee(0);
  const undoPay = w.pay(doc, paid);
  w.setNow('2026-10-26');
  const runId = w.propose();
  return { w, doc, first, runId, undoPay };
}

test('the fee falls and the invoice rises: only an amount above the card asks again', () => {
  for (const [paid, stale] of [[1000, false], [1500, false], [1600, true]]) {
    const { w, doc, first, runId, undoPay } = secondLevel(`fee-down-${paid}`, paid);
    const id = w.draft('issue_dunning_run', runId);
    const [said] = w.card(id);
    assert.equal(said, 64000 - paid + 1500);
    w.c('dunning_fee_reverse', { runId: first });
    undoPay();
    const decided = w.approve(id);
    if (stale) assert.equal(decided.error, 'vorschlag_stale', `paid ${paid}`);
    else {
      assert.equal(decided.ok, true, JSON.stringify(decided));
      assert.deepEqual(w.lines(runId)[doc], [64000, 64000]);
      assert.ok(64000 <= said);
    }
  }
});

test('the other way round: a taken back payment above a new credit note asks again, below it does not', () => {
  for (const [credit, stale] of [[900, true], [1000, false], [1100, false]]) {
    const { w, doc, runId, undoPay } = secondLevel(`parts-${credit}`, 1000);
    const id = w.draft('issue_dunning_run', runId);
    undoPay();
    w.credit(doc, credit);
    const decided = w.approve(id);
    assert.equal(decided.ok === true ? null : decided.error, stale ? 'vorschlag_stale' : null, `credit ${credit}`);
    if (!stale) assert.deepEqual(w.lines(runId)[doc], [65500 - credit, 64000 - credit], 'the open fee stays in it');
  }
});

for (const showInterest of [false, true]) test(`a waiting send mails nothing nobody saw, and the pair drafted on the risen amount goes through (interest note ${showInterest ? 'on' : 'off'})`, () => {
  const w = world('send');
  if (showInterest) w.fee(0, true);
  const doc = w.invoice(64000);
  const undo = w.credit(doc, 14000);
  if (showInterest) {
    // The note runs from the first reminder, so only the second letter carries one.
    w.setNow('2026-10-12');
    w.c('issue_dunning_run', { runId: w.propose(), confirmed: true });
  }
  w.setNow('2026-10-26');
  const runId = w.propose();
  const interest = () => w.read('get_dunning_run', { runId }).items[0].interestMinor;
  const proposed = interest();
  const early = w.draft('send_dunning_run', runId);
  undo();
  const issue = w.draft('issue_dunning_run', runId);
  assert.equal(w.approve(early).error, 'vorschlag_stale');
  const send = w.draft('send_dunning_run', runId);
  assert.deepEqual([w.card(issue), w.card(send)], [[64000, false], [64000, false]]);
  assert.equal(w.approve(issue).ok, true);
  assert.equal(w.approve(send).ok, true);
  assert.equal(w.box.length, 1);
  if (showInterest) assert.ok(proposed > 0 && interest() > proposed, 'the note follows the amount');
  assert.match(Buffer.from(w.box[0].pdfBase64, 'base64').toString('latin1'), /Total offener Betrag: CHF 640\.00/);
});
