// @ts-nocheck
/** D343, fourth look of the independent critic: probes against 580062ac32. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PAYMENT_INTENTS, recordPayment } from '../../dist/core/payments/index.js';
import { stockItem } from './so-w0-support.mjs';
import { world } from './customer-standing-support.mjs';
import { moving } from './customer-standing-critic-r3.test.mjs';

const S = 'Lebt seither allein mit Kindern';
const line = { description: 'Tisch, Eiche', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const q = (w, sql, ...a) => w.db.prepare(sql).get(...a);
const book = () => {
  const w = moving();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  const block = (c, why = S) => w.must('contacts_set_standing', { contactId: c, blockScope: 'invoices', blockReason: why });
  return { w, gone, stays, block };
};
const settle = (w) => {
  w.db.prepare("UPDATE document SET status = 'cancelled'").run();
  for (const [t, s] of [['sales_order', 'cancelled'], ['retainer', 'closed'], ['recurring_schedule', 'ended'], ['project', 'closed']]) w.db.prepare(`UPDATE ${t} SET status = '${s}'`).run();
};
const erase = (w, c) => { settle(w); return w.must('contacts_anonymise', { contactId: c }); };
const left = (w, text = S) => Object.fromEntries(Object.entries(w.holders(text)).filter(([k]) => !k.startsWith('audit_log.')));

/** An issued invoice, late by three weeks. */
const invoice = (w, c) => {
  const id = w.must('create_document', { type: 'invoice', contactId: c, lines: [line] }).document.id;
  w.must('issue_invoice', { invoiceId: id });
  w.db.prepare("UPDATE document SET due_date = '2026-06-20' WHERE id = ?").run(id);
  return id;
};
const paid = (w, c) => {
  const documentId = invoice(w, c);
  const amountMinor = 108100;
  const bankAccountId = q(w, "SELECT id FROM account WHERE workspace_id = ? AND number = '1020'", w.workspaceId).id;
  return recordPayment({ ...w.ctx, clock: w.clock }, { direction: 'incoming', date: '2026-07-16', amountMinor, bankAccountId, counterpartyId: c, allocations: [{ documentId, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: w.key('pay') });
};
const HANGS_ON = {
  delivery_note_issue: (w, c) => {
    const { itemId, locationId } = stockItem(w, 5);
    const o = w.must('sales_order_create', { contactId: c, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }] }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: o });
    return ['delivery_note_issue', { deliveryNoteId: w.must('delivery_note_create', { salesOrderId: o, locationId }).deliveryNote.id }];
  },
  issue_dunning_run: (w, c) => {
    invoice(w, c);
    const r = w.must('propose_dunning_run', { asOf: '2026-07-16' });
    return ['issue_dunning_run', { runId: (r.run ?? r).id ?? r.runId }];
  },
  reverse_payment: (w, c) => { const p = paid(w, c); assert.ok(p.ok, JSON.stringify(p)); return ['reverse_payment', { paymentId: p.payment?.id ?? p.paymentId, intent: PAYMENT_INTENTS.reverse }]; },
  deals_delete: (w, c) => ['deals_delete', { dealId: w.must('deals_create', { contactId: c, title: 'Umbau', valueMinor: 500000 }).deal.id }],
  portal_grant_send: (w, c) => ['portal_grant_send', { grantId: w.must('portal_grant_create', { contactId: c, scopes: [{ kind: 'all_invoices' }], expiresAt: '2026-09-30' }).grant.id }],
  time_delete: (w, c) => {
    w.must('rate_card_upsert', { scope: 'default', rateMinor: 10000, validFrom: '2026-01-01' });
    const p = w.must('project_create', { name: 'Umbau', contactId: c, billingMethod: 'fixed', fixedFeeMinor: 500000 }).project.id;
    return ['time_delete', { entryId: w.must('time_log', { userId: 'studio', projectId: p, startedAt: '2026-07-15T08:00:00.000Z', minutes: 60 }).entry.id }];
  },
};
for (const [name, make] of Object.entries(HANGS_ON)) {
  test(`${name}: the reason quoted in the agent's note and in the rejection, beside a record that hangs on the customer`, () => {
    const { w, gone, block } = book();
    const [verb, input] = make(w, gone);
    block(gone);
    const r = w.agent(verb, { ...input, idempotencyKey: 'ask', agentReason: `Gesperrt wegen: ${S}. Trotzdem.` });
    if (r.drafted) w.must('reject_drafted_action', { actionId: r.actionId, reason: `${S}, darum nicht` });
    assert.ok(Object.keys(left(w)).length > 0);
    erase(w, gone);
    assert.deepEqual(left(w), {});
  });
}

test('time that is deleted on an approved Vorschlag keeps the agent\'s sentence in its history', () => {
  const { w, gone, block } = book();
  const [verb, input] = HANGS_ON.time_delete(w, gone);
  block(gone);
  const r = w.agent(verb, { ...input, idempotencyKey: 'ask', agentReason: `Gesperrt wegen: ${S}. Weg damit.` });
  const done = w.person('approve_drafted_action', { actionId: r.actionId, idempotencyKey: 'yes' });
  assert.ok(done.ok, JSON.stringify(done));
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('one of two typed sentences, quoted alone', () => {
  const { w, gone, block } = book();
  const d = w.must('create_document', { type: 'invoice', contactId: gone, lines: [line] }).document.id;
  block(gone, `Zahlt seit Mai nicht mehr. ${S}.`);
  w.agent('issue_invoice', { invoiceId: d, idempotencyKey: 'ask', agentReason: `Gesperrt: ${S}` });
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('the agent that proposes the erasure quotes the reason in its own proposal, a person approves it', () => {
  const { w, gone, block } = book();
  block(gone); settle(w);
  const r = w.agent('contacts_anonymise', { contactId: gone, idempotencyKey: 'ask', agentReason: `Löschen verlangt. Gesperrt war sie wegen: ${S}.` });
  assert.ok(r.drafted, JSON.stringify(r));
  const done = w.person('approve_drafted_action', { actionId: r.actionId, idempotencyKey: 'yes' });
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual(left(w), {});
});

test('the block, set, asked and answered under an old key: the replay after the erasure says no word', () => {
  const { w, gone } = book();
  const call = { contactId: gone, blockScope: 'orders', blockReason: S, remark: `Tante sagt: ${S}`, idempotencyKey: 'old' };
  assert.ok(w.person('contacts_set_standing', call).ok);
  erase(w, gone);
  const again = w.person('contacts_set_standing', call);
  assert.ok(!JSON.stringify(again).includes('seither'), JSON.stringify(again));
  assert.deepEqual(left(w), {});
});

test('a waiting limit with a reason, asked, decided and refused', () => {
  const { w, gone } = book();
  w.must('settings_set', { key: 'contacts.limit_approval', value: 'by_other' });
  const ask = w.must('contacts_set_credit_limit', { contactId: gone, limitMinor: 500000, reason: S });
  const requestId = q(w, 'SELECT id FROM contact_limit_change ORDER BY rowid DESC').id;
  w.agent('contacts_decide_credit_limit', { requestId, decision: 'approve', note: S, agentReason: `Weil: ${S}`, idempotencyKey: 'd' });
  w.agent('contacts_decide_credit_limit', { requestId, decision: 'reject', note: S, idempotencyKey: 'd2' });
  assert.ok(ask.ok);
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('a Serie and a Mandat of a blocked customer that ran and failed keep no word of the block', () => {
  const { w, gone, block } = book();
  const s = w.must('create_recurring_schedule', { contactId: gone, lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-01' });
  w.must('contacts_set_standing', { contactId: gone, blockScope: 'all', blockReason: S });
  const r = w.person('run_due_recurring', { asOf: '2026-07-16', idempotencyKey: 'run' });
  assert.ok(s.ok);
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('what a person writes about somebody else in the same words stays: rows, figures and audit', () => {
  const { w, gone, stays, block } = book();
  block(gone); block(stays);
  const d = w.must('create_document', { type: 'quote', contactId: stays, lines: [line] }).document.id;
  w.agent('quotes_send', { quoteId: d, idempotencyKey: 'a', agentReason: `Gesperrt wegen: ${S}` });
  const audit = JSON.stringify(w.db.prepare('SELECT * FROM audit_log ORDER BY rowid').all());
  const mine = (r) => JSON.stringify(r).includes(gone);
  const before = w.db.prepare('SELECT * FROM agent_call ORDER BY rowid').all().filter((r) => !mine(r));
  const standing = w.db.prepare('SELECT * FROM contact_standing WHERE contact_id = ?').get(stays);
  erase(w, gone);
  assert.deepEqual(w.db.prepare('SELECT * FROM agent_call ORDER BY rowid').all().filter((r) => !mine(r)).slice(0, before.length), before);
  assert.deepEqual(w.db.prepare('SELECT * FROM contact_standing WHERE contact_id = ?').get(stays), standing);
  assert.ok(JSON.stringify(w.db.prepare('SELECT * FROM audit_log ORDER BY rowid').all()).startsWith(audit.slice(0, -1)));
  assert.ok(Object.keys(left(w)).length > 0);
});

// Two that kept the sentence at round 4 and let it go since the sentence decides, not the row.
test('for the record: where a sentence quoted in a person\'s own text stands beside the reason', () => {
  const { w, gone, block } = book();
  const o = w.must('sales_order_create', { contactId: gone, lines: [line] }).salesOrder.id;
  const d = w.must('create_document', { type: 'invoice', contactId: gone, lines: [line] }).document.id;
  w.must('settings_set', { key: 'sales_orders.allow_hold', value: 'on' });
  block(gone);
  const did = [
    ['tasks_create', { title: `Nachfragen: ${S}`, assigneeUserId: 'studio', entityKind: 'contact', entityId: gone }],
    ['sales_order_hold', { salesOrderId: o, reason: S }],
    ['contacts_log_activity', { contactId: gone, kind: 'note', body: S }],
  ];
  for (const [verb, input] of did) w.must(verb, input);
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('a customer renamed since: what an agent said under the old name', () => {
  const { w, gone, block } = book();
  block(gone);
  w.db.prepare("INSERT INTO agent_turn (id, workspace_id, session_id, seq, role, text, at) VALUES ('t1', ?, 's', 0, 'assistant', ?, ?)").run(w.workspaceId, `Zita Baumgartner: ${S}`, w.now());
  w.must('update_contact', { contactId: gone, patch: { name: 'Zita Talbacher' } });
  erase(w, gone);
  assert.deepEqual(left(w), {});
});

test('another book with a customer of the same name and the same sentence keeps every word', () => {
  const { w, gone, block } = book();
  const o = world({ store: w.store, ids: w.ids });
  const theirs = o.customer('Zita Baumgartner'); o.block(theirs, 'all', S);
  const put = (ws, id, text) => w.db.prepare("INSERT INTO agent_turn (id, workspace_id, session_id, seq, role, text, at) VALUES (?, ?, 's', 0, 'assistant', ?, ?)").run(id, ws, text, w.now());
  put(o.workspaceId, 'theirs', `Zita Baumgartner (${theirs}): ${S}`); put(w.workspaceId, 'mine', `Zita Baumgartner: ${S}`);
  const rows = () => ['agent_turn', 'idempotency', 'contact_standing', 'contact_activity', 'audit_log'].map((t) => w.db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY rowid`).all(o.workspaceId));
  const before = rows();
  block(gone); erase(w, gone);
  assert.deepEqual(rows(), before);
  assert.ok(!q(w, "SELECT text FROM agent_turn WHERE id = 'mine'").text.includes('seither'));
});
