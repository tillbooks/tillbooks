/**
 * Non-author critic of US-A15.34: an approval given on one amount must not issue, and must not mail, a higher one.
 *
 * The issue restates the amount on the live open item. When a credit note is cancelled, or a payment taken back, after
 * the agent drafted the issue, the card still says CHF 500.00 and `changedSinceProposal: false` while the approval
 * issues CHF 640.00. RED at 5a18917a65; green once such an approval asks again (or issues no more than the card said).
 * A lower amount needs no new question. Invented from scratch; every party and figure is synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function book() {
  let now = '2026-09-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location: ':memory:' });
  const box = [];
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', emailRelay: { send: (m) => (box.push(m), { ok: true }) } };
  const company = (name) => {
    const workspaceId = handleRest('create_workspace', { name, idempotencyKey: `ws-${name}` }, deps).body.workspaceId;
    pinLegacyIssue(store.db, workspaceId);
    const raw = (verb, input = {}, actor = 'studio') => handleRest(verb, { workspaceId, idempotencyKey: `a${(n += 1)}`, ...input }, { ...deps, actor }).body;
    const c = (verb, input, actor) => {
      const r = raw(verb, input, actor);
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    const read = (verb, input = {}) => handleRest(verb, { workspaceId, ...input }, deps).body;
    read('vat_seed_defaults');
    c('set_creditor_profile', { creditorName: `${name} Muster AG`, address: { street: 'Probeweg', buildingNo: '3', zip: '9999', town: 'Testikon', country: 'CH' }, iban: 'CH9300762011623852957' });
    const kunde = c('create_contact', { partyRole: 'customer', name: 'Erfunden AG', email: 'post@example.test', address: { street: 'Scheingasse', houseNo: '5', zip: '9998', city: 'Nirgendwil', country: 'CH' } }).contact.id;
    const bank = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(workspaceId).id;
    const invoiceId = c('create_document', { type: 'invoice', contactId: kunde, currency: 'CHF', dueDate: '2026-09-30', lines: [{ description: 'Arbeit', unitPriceMinor: 64000 }] }).document.id;
    c('issue_invoice', { invoiceId });
    return {
      raw, c, read, invoiceId,
      credit(minor) {
        const made = c('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: minor });
        const creditNoteId = made.creditNoteId ?? made.document.id;
        c('issue_credit_note', { creditNoteId });
        return () => c('transition_document', { documentId: creditNoteId, to: 'cancelled' });
      },
      pay(minor) {
        const r = c('record_payment', { direction: 'incoming', date: now.slice(0, 10), amountMinor: minor, bankAccountId: bank, counterpartyKind: 'customer', counterpartyId: kunde, intent: 'post_payment', allocations: [{ documentId: invoiceId, amountMinor: minor }] });
        return () => c('reverse_payment', { intent: 'reverse_payment', paymentId: r.paymentId ?? r.payment.id });
      },
    };
  };
  return { box, company, setNow: (d) => (now = `${d}T08:00:00.000Z`) };
}

const EVENTS = { 'the credit note is cancelled': (w) => w.credit(14000), 'the payment is taken back': (w) => w.pay(14000) };
const cardOf = (w) => w.read('list_drafted_actions', { status: 'pending' }).actions.find((a) => a.actionTool === 'issue_dunning_run');

for (const [name, prepare] of Object.entries(EVENTS)) {
  test(`${name} after the agent drafted the issue: the approval never issues more than its card says`, () => {
    const b = book();
    const w = b.company('Eins');
    const undo = prepare(w);
    b.setNow('2026-10-20');
    const { runId } = w.c('propose_dunning_run', {});
    const { actionId } = w.raw('issue_dunning_run', { runId }, 'agent');
    undo();
    const card = cardOf(w);
    const decided = w.raw('approve_drafted_action', { actionId });
    const issued = w.read('get_dunning_run', { runId }).items[0].overdueMinor;
    if (decided.ok) assert.ok(issued <= card.figures.amountMinor, `the card said ${card.figures.amountMinor}, changedSinceProposal ${card.changedSinceProposal}; the approval issued ${issued}`);
    else assert.equal(decided.error, 'vorschlag_stale');
  });

  test(`${name}, and a rule mails every issued run: one approval never mails more than its card says`, () => {
    const b = book();
    const w = b.company('Eins');
    w.c('create_automation_rule', { name: 'Gleich senden', trigger: { event: 'dunning.issued' }, action: { tool: 'send_dunning_run', inputTemplate: { runId: '{{input.runId}}', confirmed: true } } });
    const undo = prepare(w);
    b.setNow('2026-10-20');
    const { runId } = w.c('propose_dunning_run', {});
    const { actionId } = w.raw('issue_dunning_run', { runId }, 'agent');
    undo();
    const said = cardOf(w).figures.amountMinor;
    w.raw('approve_drafted_action', { actionId });
    const totals = b.box.map((m) => /Total offener Betrag: CHF ([\d.]+)/.exec(Buffer.from(m.pdfBase64, 'base64').toString('latin1'))[1]).map((t) => Math.round(Number(t) * 100));
    assert.deepEqual(totals.filter((t) => t > said), [], `the card said ${said}`);
  });
}

test('a further credit note after the draft: the approval still runs, on the lower amount', () => {
  const b = book();
  const w = b.company('Eins');
  w.credit(14000);
  b.setNow('2026-10-20');
  const { runId } = w.c('propose_dunning_run', {});
  const { actionId } = w.raw('issue_dunning_run', { runId }, 'agent');
  w.credit(6000);
  assert.equal(w.raw('approve_drafted_action', { actionId }).ok, true);
  const [i] = w.read('get_dunning_run', { runId }).items;
  assert.deepEqual([i.overdueMinor, i.principalMinor], [44000, 44000]);
});

test('two companies in one store: a credit note in one moves no reminder of the other', () => {
  const b = book();
  const one = b.company('Eins');
  const two = b.company('Zwei');
  one.credit(14000);
  b.setNow('2026-10-20');
  const a = one.c('propose_dunning_run', {});
  const z = two.c('propose_dunning_run', {});
  assert.equal(two.raw('issue_dunning_run', { runId: a.runId, confirmed: true }).error, 'not_found');
  for (const [w, run, minor] of [[one, a, 50000], [two, z, 64000]]) {
    w.c('issue_dunning_run', { runId: run.runId, confirmed: true });
    assert.deepEqual(w.read('get_dunning_run', { runId: run.runId }).items.map((i) => i.overdueMinor), [minor]);
  }
});
