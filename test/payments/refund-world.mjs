/** US-A14.25: the books, the refunds and the agent's proposals the refund tests share. Synthetic by construction. */

import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

export function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

export function world(name, shared) {
  let now = '2026-12-01T08:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = shared?.deps.store ?? new SqliteStore({ clock });
  const deps = shared?.deps ?? { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const raw = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `${name}-k${(n += 1)}`, ...input });
  const c = (verb, input) => must(raw(verb, input), verb);
  const read = (verb, input = {}) => must(getAction(verb).run(deps, { workspaceId, ...input }), verb);
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    getAction('set_creditor_profile').run(deps, {
      workspaceId,
      creditorName: 'Treuhand Muster GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const customer = (label) =>
    c('create_contact', { partyRole: 'customer', name: label, address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } }).contact.id;
  const w = {
    deps, workspaceId, raw, c, read, acc, customer, db: store.db,
    setNow: (d) => (now = `${d}T08:00:00.000Z`),
    mode: (value) => c('settings_set', { key: 'payments.refund_over_credit', value, reason: 'Prüfung' }),
    invoice(contactId, minor, { dueDate = '2026-12-20', currency = 'CHF' } = {}) {
      const id = c('create_document', { type: 'invoice', contactId, currency, dueDate, lines: [{ description: 'Arbeit', unitPriceMinor: minor }] }).document.id;
      c('issue_invoice', { invoiceId: id });
      return id;
    },
    creditNote(invoiceId) {
      const made = c('create_credit_note', { fromInvoiceId: invoiceId, mode: 'full' });
      const id = made.creditNoteId ?? made.document.id;
      c('issue_credit_note', { creditNoteId: id });
      return id;
    },
    receive: (contactId, minor, rest = {}) =>
      c('record_payment', { direction: 'incoming', date: '2026-12-02', amountMinor: minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: contactId, intent: 'post_payment', ...rest }),
    out: (contactId, minor, rest = {}) => ({
      direction: 'outgoing', date: '2026-12-23', amountMinor: minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: contactId, ...rest,
    }),
    refund: (contactId, minor, rest = {}) => raw('record_payment', w.out(contactId, minor, { intent: 'post_payment', ...rest })),
    payments: () => store.db.prepare('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').get(workspaceId).n,
  };
  w.kunde = customer('Atelier Lindental AG');
  return w;
}

export const over = (res) => (res.warnings ?? []).filter((x) => x.code === 'refund_over_credit');

/** Billed 1'081.00, 600.00 received, credited in full. */
export function known(name, dueDate) {
  const w = world(name);
  const invoiceId = w.invoice(w.kunde, 108100, { dueDate });
  w.receive(w.kunde, 60000, { allocations: [{ documentId: invoiceId, amountMinor: 60000 }] });
  return { w, invoiceId, creditId: w.creditNote(invoiceId) };
}
export const against = (creditId, amountMinor) => ({ allocations: [{ documentId: creditId, amountMinor }] });

/** An agent's refund waiting for a person, and the approval of it. */
export function proposed(w, input) {
  const call = { workspaceId: w.workspaceId, idempotencyKey: `agent-${w.workspaceId}`, intent: 'post_payment', ...input };
  const drafted = handleRest('record_payment', call, { ...w.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 300));
  const { actionId } = drafted;
  const approve = (rest = {}, deps = w.deps) => getAction('approve_drafted_action').run(deps, { workspaceId: w.workspaceId, actionId, ...rest });
  const status = () => w.db.prepare('SELECT status FROM agent_action WHERE id = ?').get(actionId).status;
  return { actionId, approve, status };
}
export const seenOver = (overMinor) => ({ expectedRefundOver: [{ currency: 'CHF', overMinor }] });


/** From here on everybody in this book may pay, post and approve, and nobody may read sales. Answers a way to change the role. */
export function onlyPay(deps, workspaceId) {
  const run = (verb, input) => must(getAction(verb).run(deps, { workspaceId, idempotencyKey: `role-${verb}`, ...input }), verb);
  const { roleId } = run('define_role', { name: 'Zahlt', capabilities: ['pay', 'post', 'manage_agent_dial'] });
  run('invite_member', { email: 'zahlt@muster.example', role: roleId });
  fixtureDb(deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ?').run(roleId, workspaceId);
  assert.equal(getAction('list_payments').run(deps, { workspaceId }).error, 'permission_denied', 'the role reads no sales');
  return (role = roleId) => fixtureDb(deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ?').run(role, workspaceId);
}
/** An answer holds the figure and nothing that `read_sales` guards. */
export function assertCut(res, what) {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res).slice(0, 300)}`);
  const text = JSON.stringify(res);
  assert.match(text, /"withheld":"read_sales"/, what);
  assert.doesNotMatch(text, /dueInvoices|likely|billedMinor/, what);
}
