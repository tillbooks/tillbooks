// The invented world of the tests on «one sale is booked once» (A43 §2b, §2c): a shop, a market and a card provider that shows the
// payments of their orders. SYNTHETIC BY CONSTRUCTION: every name, id, number, day and amount is invented for these tests.

import {
  answerSettlementSale,
  bookSettlementPayout,
  importSettlement,
  resolveSettlementEvent,
  settlementOpenPayouts,
  settlementPairQuestions,
  settlementVatFindings,
  setSettlementTemplate,
  stateSettlementNumbers,
  stateSettlementPair,
} from '../../dist/core/settlement/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { reversePayment } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { issueInvoice } from '../banking/bank-inbox-support.mjs';
import { balanceOf, must, refused, settlementWorld, templateKinds } from './support.mjs';

export const SHOP = { system: 'ladenblick', processor: 'kasse' };
export const SHOP2 = { system: 'marktblick', processor: 'kasse' };
export const CARD = { system: 'kurswerk', processor: 'zahlfix' };
const CLEARING = { ladenblick: '1096', marktblick: '1097', kurswerk: '1095' };
export const JULY = '2026-07-19';
let n = 0;
export const key = () => `oc-${(n += 1)}`;
export const cents = (minor) => (minor / 100).toFixed(2);
export const vatOf = (amount) => amount - Math.round(amount / 1.081);
export const sale = (id, amount, number, { day = JULY, refs, currency = 'CHF' } = {}) => ({
  id, kind: amount < 0 ? 'refund' : 'sale', day, currency, amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 },
  ...(number === undefined ? {} : { document: { type: 'order', number } }), ...(refs === undefined ? {} : { refs }),
});
export const payout = (id, amount) => ({ id, kind: 'bank_payout', day: JULY, currency: 'CHF', amount: cents(-amount), net: cents(-amount), vat: null, refs: { payoutId: id } });
export function template(t, source, { ctx = t.ctx, acc = t.acc, more = {} } = {}) {
  must(setSettlementTemplate(ctx, { ...source, clearingAccountId: acc(CLEARING[source.system]), kinds: { ...templateKinds({ acc }), ...more }, idempotencyKey: key() }), 'template');
}
export function world(mode = 'transfer_only', sources = [SHOP, CARD], opts = {}) {
  const t = settlementWorld({ payoutBooking: mode, ...opts });
  for (const number of ['1096', '1097']) must(createAccount(t.ctx, { number, name: `Durchlaufkonto ${number}`, type: 'asset', idempotencyKey: key() }));
  for (const s of sources) template(t, s);
  return t;
}
export const doc = (source, events) => ({ schema: 'till-settlement/v1', source, currency: 'CHF', events });
export const feed = (t, source, events, ctx = t.ctx) => must(importSettlement(ctx, { settlement: doc(source, events), idempotencyKey: key() }), 'feed');
export const pair = (t, source, answer, others, more = {}) => stateSettlementPair(t.ctx, { ...source, answer, others: [others].flat(), idempotencyKey: key(), ...more });
export const numbers = (t, answer, source = CARD) => must(stateSettlementNumbers(t.ctx, { ...source, answer, idempotencyKey: key() }));
export const say = (t, eventId, answer, more = {}, source = CARD) => answerSettlementSale(t.ctx, { ...source, eventIds: [eventId], answer, idempotencyKey: key(), ...more });
export const set = (t, name, value) => must(settingsSet(t.ctx, { key: name, value, reason: 'Testfall (erfunden)', idempotencyKey: key() }));
export const invoice = (t, more = {}) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 92507, key: key(), ...more });
export const findings = (t, from = '2026-07-01', to = '2026-09-30') => settlementVatFindings(t.ctx, from, to);
export const pairKinds = (t) => findings(t).sourcePairs.map((f) => [f.system, f.what, f.events, f.amountMinor]);
export const saleKinds = (t) => findings(t).invoiceSales.map((f) => [f.what, f.events, f.amountMinor]);
export const reasons = (r) => r.events.map((e) => e.reason ?? e.code ?? e.outcome);
export const on = (t, number, workspaceId = t.workspaceId) => balanceOf(t.store, workspaceId, number);
export const net = (t) =>
  t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE '3%' AND e.status = 'posted'`,
    )
    .get(t.workspaceId).n;
export const netOf = (...amounts) => amounts.reduce((s, a) => s + a - vatOf(a), 0);
export const rows = (t, table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
export const entryOf = (t, eventId) => t.store.db.prepare('SELECT entry_id AS id FROM settlement_event WHERE event_id = ?').get(eventId).id;
export const undo = (t, entryId, more = {}) => must(reverseEntry(t.ctx, { entryId, ...more, reason: 'falsch gebucht (erfunden)', idempotencyKey: key() }));
export const lastPayment = (t) => t.store.db.prepare('SELECT payment_id AS id FROM settlement_sale_answer WHERE payment_id IS NOT NULL ORDER BY rowid DESC').get().id;
export const unpay = (t) => must(reversePayment(t.ctx, { paymentId: lastPayment(t), intent: 'reverse_payment', reason: 'falsche Rechnung (erfunden)', idempotencyKey: key() }));
export const reversalOf = (t, id) => t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(id)?.id;
export const marksOf = (t, id) => t.store.db.prepare('SELECT entry_id AS id FROM settlement_event_override WHERE event_id = ? AND entry_id IS NOT NULL ORDER BY rowid').all(id).map((r) => r.id);
export const kindsOf = (t) => templateKinds({ acc: t.acc });
export const netThrough = (t, to) =>
  t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number LIKE '3%' AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(t.workspaceId, to).n;
/** An entry a person posts, `[number, signed amount, code?, vat?]` per line. */
export const byHand = (t, day, lines) =>
  must(
    postEntry(t.ctx, {
      date: day, source: 'manual', description: 'von Hand (erfunden)', idempotencyKey: key(),
      lines: lines.map(([number, amount, taxCode, taxAmount]) => ({ account: t.acc(number), ...(amount > 0 ? { debit: amount } : { credit: -amount }), ...(taxCode === undefined ? {} : { taxCode, taxAmount }) })),
    }),
  ).entryId;
export const link = (t, eventId, entryId, more = {}, source = CARD) => resolveSettlementEvent(t.ctx, { ...source, eventId, resolution: 'handled_outside', entryId, idempotencyKey: key(), ...more });
/** A third party's share that empties a balance, so that its payout is 0.00 and needs no bank line. */
export const share = (id, payoutId, amount, day = JULY) => ({
  id, kind: 'third_party_payout', day, currency: 'CHF', amount: cents(-amount), net: cents(-(amount - vatOf(amount))), vat: { amount: cents(-vatOf(amount)), code: 'V', rate: 8.1 }, refs: { payoutId },
});
export const bookZero = (t, source) => {
  const open = must(settlementOpenPayouts(t.ctx)).payouts.filter((p) => p.system === source.system && p.plan !== null && p.plan !== undefined);
  return open.flatMap((p) => { const r = bookSettlementPayout(t.ctx, { ...source, payoutEventId: p.payoutEventId, planSha256: p.plan.planSha256, idempotencyKey: key() }); return r.ok ? r.entryIds : []; });
};

export { answerSettlementSale, bookSettlementPayout, importSettlement, must, refused, resolveSettlementEvent, reverseEntry, setSettlementTemplate, settlementOpenPayouts, settlementPairQuestions, settlementVatFindings, stateSettlementNumbers, stateSettlementPair };
