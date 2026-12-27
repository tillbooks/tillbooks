// Support for A42 section 18, «gilt ab»: a book with a list of clearing accounts, written in shorthand. SYNTHETIC BY
// CONSTRUCTION: platforms, processor, ids and amounts are invented. `A` 1095, `B` 1096, `K` 1000 Kasse, `Bk` 1020 Bank.

import { importSettlement, setSettlementTemplate, settlementClearingQuestion, turnoverSummary, bookSettlementPayout, settlementOpenPayouts } from '../../dist/core/settlement/index.js';
import { clearingOn } from '../../dist/core/settlement/clearingDays.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { bookBankLine, listBankInbox, reopenBankLine } from '../../dist/core/banking/index.js';
import { getAction } from '../../dist/api/registry.js';
import { importLines } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, templateKinds, balanceOf, legsOf, must } from './support.mjs';

export const BD = 'breakdown';
export const MC = 'members_via_clearing';
export const TO = 'transfer_only';
export const MODES = [BD, MC, TO];
export const ONE = { system: 'kurswerk', processor: 'zahlfix' };
export const TWO = { system: 'ladenwerk', processor: 'zahlfix' };
export const NUMBER = { A: '1095', B: '1096', K: '1000', Bk: '1020' };
export const numberOf = (x) => NUMBER[x] ?? x;

let n = 0;
export const key = () => `cd-${(n += 1)}`;
export const minorOf = (s) => Math.round(Number(s) * 100);
const cents = (minor) => (minor / 100).toFixed(2);
export const ev = (id, kind, day, amount, vat = null, payoutId = undefined) => ({
  id, kind, day, currency: 'CHF', amount: cents(minorOf(amount)), net: cents(minorOf(amount) - minorOf(vat ?? 0)),
  vat: vat === null ? null : { amount: cents(minorOf(vat)), code: 'P', rate: 8.1 }, ...(payoutId === undefined ? {} : { refs: { payoutId } }),
});

/** Three small feeds: F crosses the quarter, G stands in one, H follows in December. */
export const F = [ev('fs', 'sale', '2026-09-29', 108.1, 8.1, 'fp'), ev('ff1', 'processing_fee', '2026-09-29', -3.24, -0.24, 'fp'), ev('ff2', 'processing_fee', '2026-10-01', -1.08, -0.08, 'fp'), ev('fp', 'bank_payout', '2026-10-02', -103.78, null, 'fp')];
export const G = [ev('gs', 'sale', '2026-10-28', 108.1, 8.1, 'gp'), ev('gf1', 'processing_fee', '2026-10-28', -3.24, -0.24, 'gp'), ev('gf2', 'processing_fee', '2026-11-01', -1.08, -0.08, 'gp'), ev('gp', 'bank_payout', '2026-11-02', -103.78, null, 'gp')];
export const H = [ev('hs', 'sale', '2026-12-10', 108.1, 8.1, 'hp'), ev('hf', 'processing_fee', '2026-12-10', -3.24, -0.24, 'hp'), ev('hp', 'bank_payout', '2026-12-11', -104.86, null, 'hp')];

export function world(mode = TO, opts = {}) {
  const made = settlementWorld({ payoutBooking: mode, ...opts });
  must(createAccount(made.ctx, { number: '1096', name: 'Durchlaufkonto neu', type: 'asset', idempotencyKey: 'acc-1096' }));
  const t = { ...made, ctx: made.at('2027-02-01T09:00:00.000Z', opts), mode, seq: 0 };
  return t;
}

/** A clock that moves on with every look, so no two acts share a moment. */
export function ticking(t) {
  let at = Date.parse(t.ctx.clock.now());
  t.ctx = { ...t.ctx, clock: { now: () => new Date((at += 7)).toISOString() } };
  return t;
}

export const template = (t, account, more = {}, source = ONE) =>
  setSettlementTemplate(t.ctx, { ...source, clearingAccountId: t.acc(numberOf(account)), kinds: templateKinds(t), idempotencyKey: key(), ...more });
/** `list(t, 'A B:2026-10-01')`: the whole list at once. */
export function list(t, text, source = ONE) {
  const rows = text.split(' ').map((x) => x.split(':'));
  return must(template(t, rows.at(-1)[0], { clearingDays: rows.map(([a, from]) => ({ accountId: t.acc(numberOf(a)), ...(from === undefined ? {} : { from }) })) }, source), 'list');
}
export const change = (t, account, clearingFrom, source = ONE) => must(template(t, account, { clearingFrom }, source), 'change');
export const question = (t, account, more = {}, source = ONE) => must(settlementClearingQuestion(t.ctx, { ...source, ...(account === undefined ? {} : { clearingAccountId: t.acc(numberOf(account)) }), ...more }), 'question');
export const feed = (t, events, source = ONE) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events }, idempotencyKey: key() });

export function bankLine(t, day, amountMinor, ref = 'po') {
  t.seq += 1;
  return importLines(t, { statementId: `ST${t.seq}`, from: day, to: day, entries: [{ ref: `L${t.seq}`, amountMinor, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: `Auszahlung ${ref}`, date: day }] }).lines[`L${t.seq}`];
}
export const proposal = (t, bankTxnId) => must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === bankTxnId).proposal.target;
export const bookLine = (t, bankTxnId, target) => bookBankLine(t.ctx, { bankTxnId, target, idempotencyKey: key() });
/** The bank line of a payout, booked as the company books them. By `transfer_only` a person books it on the account of the day. */
export function pay(t, day, amount, ref = 'po', source = ONE) {
  const id = bankLine(t, day, minorOf(amount), ref);
  const target = t.mode === TO ? { kind: 'accounts', legs: [{ accountId: clearingOn(t.ctx, source.system, source.processor, day), amountMinor: minorOf(amount) }] } : proposal(t, id);
  return { id, booked: must(bookLine(t, id, target), 'line') };
}
export const reopen = (t, bankTxnId) => must(reopenBankLine(t.ctx, { bankTxnId, reason: 'nochmals (erfunden)', idempotencyKey: key() }), 'reopen');
export const bookOpen = (t, at) => {
  const ctx = at === undefined ? t.ctx : t.at(at);
  const open = must(settlementOpenPayouts(ctx));
  const p = open.payouts[0];
  const o = open.openEvents?.[0];
  return p !== undefined
    ? must(bookSettlementPayout(ctx, { ...ONE, payoutEventId: p.payoutEventId, planSha256: p.plan.planSha256, idempotencyKey: key() }))
    : must(bookSettlementPayout(ctx, { ...ONE, throughDay: o.throughDay, planSha256: o.plan.planSha256, idempotencyKey: key() }));
};

const LEG = /^([A-Za-z]+|\d{4})([+-]\d+\.\d\d)$/;
/** `post(t, '2026-11-01', 'B+58.10 A-58.10')`: a booking by hand, debit +, credit -. */
export const post = (t, date, legs, more = {}) =>
  must(postEntry(t.ctx, { date, source: 'manual', description: 'Erfunden', idempotencyKey: key(), lines: legs.split(' ').map((x) => {
    const [, a, m] = LEG.exec(x);
    const minor = minorOf(m);
    return { account: t.acc(numberOf(a)), ...(minor > 0 ? { debit: minor } : { credit: -minor }) };
  }), ...more }), 'post');
export const undo = (t, entryId, date) => must(reverseEntry(t.ctx, { entryId, ...(date === undefined ? {} : { date }), reason: 'Storno (erfunden)', idempotencyKey: key() }), 'undo');

const nameOf = (number) => Object.entries(NUMBER).find(([, x]) => x === number)?.[0] ?? number;
const legText = (sums) => [...sums].filter(([, m]) => m !== 0).map(([a, m]) => `${a}${m > 0 ? '+' : ''}${cents(m)}`).sort().join(' ');
/** Every posted entry as `day legs`, summed by account, in one order. */
export const entries = (t) =>
  t.store.db.prepare("SELECT id, date FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").all(t.workspaceId).map((e) => {
    const sums = new Map();
    for (const l of legsOf(t.store, e.id)) sums.set(nameOf(l.number), (sums.get(nameOf(l.number)) ?? 0) + l.debit - l.credit);
    return `${e.date} ${legText(sums)}`;
  }).sort();
/** What a case expects, in the same shape. */
export const lines = (...texts) =>
  texts.map((text) => {
    const [day, ...legs] = text.split(' ');
    const sums = new Map();
    for (const x of legs) { const [, a, m] = LEG.exec(x); sums.set(a, (sums.get(a) ?? 0) + minorOf(m)); }
    return `${day} ${legText(sums)}`;
  }).sort();
export const balances = (t) => [balanceOf(t.store, t.workspaceId, '1095'), balanceOf(t.store, t.workspaceId, '1096')];

export const call = (t, name, input) => getAction(name).run({ store: t.store, clock: t.ctx.clock, ids: t.ids, actor: t.ctx.actor }, { workspaceId: t.ctx.workspaceId, ...input });
/** The payouts of the months that have any, and the mark over the whole time: `{ '2026-10': 10378 }`, `{ '1095': 5000 }`. */
export function payouts(t, { from = '2026-01', months = 14 } = {}) {
  const out = {};
  for (let i = 0; i < months; i += 1) {
    const m = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5)) - 1 + i, 1)).toISOString().slice(0, 7);
    const v = must(turnoverSummary(t.ctx, { from: `${m}-01`, to: new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).toISOString().slice(0, 10) })).totals.payouts.amountMinor;
    if (v !== 0) out[m] = v;
  }
  return out;
}
export function mark(t, window = { from: '2026-01-01', to: '2027-02-28' }) {
  const answer = must(call(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'none', type: 'number' }, ...window }));
  const note = (answer.notes ?? []).find((x) => x.code === 'clearing_moved');
  return note === undefined ? {} : Object.fromEntries(note.accounts.map((a) => [nameOf(a.number), a.amountMinor]));
}
export { must };
