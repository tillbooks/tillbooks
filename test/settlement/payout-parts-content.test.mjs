// THE PARTS OF A PAYOUT ENTRY ARE READ FROM WHAT IS STORED (A42 section 16, `payoutParts.ts`, 26.12.2026).
// SYNTHETIC BY CONSTRUCTION: platform, processor, people, ids and amounts are invented.
//
// Two events of one payout may state the same net and the same VAT and be booked on different accounts (a refund and
// a transfer to a third party of the same amount). The book does not record which line belongs to which, so they are
// matched in a fixed order of stored fields and say `unsure`; the sums do not depend on it. An entry whose lines do not
// add up to what its events stated is read whole, and both turnover answers name it: a figure never falls silently.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, setSettlementTemplate, turnoverSummary, turnoverEntries } from '../../dist/core/settlement/index.js';
import { payoutEntriesOf } from '../../dist/core/settlement/payoutParts.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, templateKinds, must, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const HALF = { from: '2026-04-01', to: '2026-09-30' };
const ev = (id, kind, day, amount, net, vat, refs = {}) => ({ id, kind, day, currency: 'CHF', amount, net, vat: vat === null ? null : { amount: vat, code: 'PRODUCER-CODE', rate: 8.1 }, refs });
const EVENTS = [
  ev('s1', 'sale', '2026-07-30', '108.10', '100.00', '8.10', { payoutId: 'po1', counterpartyName: 'Lena Beispiel', counterpartyEmail: 'lena@example.ch' }),
  ev('s2', 'sale', '2026-07-30', '108.10', '100.00', '8.10', { payoutId: 'po1', counterpartyName: 'Max Erfunden', counterpartyEmail: 'max@example.ch' }),
  ev('r1', 'refund', '2026-08-05', '-10.81', '-10.00', '-0.81', { payoutId: 'po1' }),
  ev('t1', 'third_party_payout', '2026-08-05', '-10.81', '-10.00', '-0.81', { payoutId: 'po1' }),
  ev('po1', 'bank_payout', '2026-08-10', '-194.58', '-194.58', null, { payoutId: 'po1' }),
];

function book() {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: EVENTS }, idempotencyKey: 'imp' }));
  const { lines } = importLines(t, { statementId: 'ST', from: '2026-08-01', to: '2026-09-30', entries: [{ ref: 'po1', amountMinor: 19458, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po1', date: '2026-08-11' }] });
  const target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines.po1).proposal.target;
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lines.po1, target, idempotencyKey: 'book-po1' }));
  return { t, booked };
}

const entriesOf = (ctx, figure) => must(turnoverEntries(ctx, { ...HALF, figure, limit: 200 }));

test('two events of the same net and VAT on other accounts: both parts say unsure, the sums are the lines', () => {
  const { t } = book();
  const [entry] = payoutEntriesOf(t.ctx, HALF.from, HALF.to);
  assert.equal(entry.unread, null);
  const parts = Object.fromEntries(entry.parts.filter((p) => p.role === 'event').map((p) => [p.event.id, p]));
  assert.deepEqual(Object.keys(parts), ['s1', 's2', 'r1', 't1'], 'by day, then id');
  assert.equal(parts.r1.unsure, true);
  assert.equal(parts.t1.unsure, true);
  assert.equal(parts.s1.unsure, false, 'two sales on one account are one and the same');
  assert.equal(parts.s2.unsure, false);
  assert.deepEqual([parts.r1, parts.t1].map((p) => p.lines.map((l) => l.number)).sort(), [['3400', '2200'], ['4400', '1170']].sort());
  assert.equal(entry.parts.filter((p) => p.role === 'bank').length, 1);

  const s = must(turnoverSummary(t.ctx, HALF));
  assert.deepEqual(s.payoutsNotRead, []);
  assert.equal(s.totals.sales.count, 2);
  assert.equal(s.totals.outputVat.amountMinor, 1620 - 81);
  const rows = entriesOf(t.ctx, 'turnover').rows;
  assert.deepEqual(rows.map((r) => [r.eventKind, r.eventUnsure]).sort(), [['refund', true], ['sale', false], ['sale', false]].sort());
});

test('an entry whose lines do not add up to its events is read whole, and both answers name it', () => {
  const { t, booked } = book();
  // What no verb does and the table refuses: the feed's own row changes behind the booking, so the event states another
  // amount than its lines. The guard is taken away for this one statement and put back.
  const db = t.store.db;
  const guards = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'settlement_feed_event'").all();
  for (const g of guards) db.exec(`DROP TRIGGER "${g.name}"`);
  const changed = db.prepare("UPDATE settlement_feed_event SET amount_minor = amount_minor + 100, net_minor = net_minor + 100 WHERE workspace_id = ? AND event_id = 's1'").run(t.ctx.workspaceId);
  for (const g of guards) db.exec(g.sql);
  assert.equal(changed.changes, 1);
  const [entry] = payoutEntriesOf(t.ctx, HALF.from, HALF.to);
  assert.equal(entry.unread, 'lines_not_the_plans');
  assert.deepEqual(entry.parts.map((p) => p.role), ['bank', 'whole']);

  const s = must(turnoverSummary(t.ctx, HALF));
  assert.equal(s.payoutsNotRead.length, 1);
  assert.equal(s.payoutsNotRead[0].entryId, entry.id);
  assert.equal(s.payoutsNotRead[0].reason, 'lines_not_the_plans');
  assert.equal(typeof s.payoutsNotRead[0].number, 'string');
  assert.equal(s.totals.sales.count, 0, 'no sale is read from it, and the answer says why');
  assert.deepEqual(entriesOf(t.ctx, 'turnover').payoutsNotRead, s.payoutsNotRead);
  assert.ok(booked);
});

// A source's clearing account can change from a day on (`settlement_clearing_day`). An account in the middle of the list is
// in no template; the entry keeps which one it was booked on. The reserve left there equals the transfer to the third party.
for (const [third, middle] of [['4400', '1000'], ['1100', '2000']]) {
  test(`a payout booked on a clearing account in the middle of the list (${middle}): the reserve left there is no event's line`, () => {
    const t = settlementWorld({ payoutBooking: 'breakdown' });
    const kinds = templateKinds(t);
    for (const k of Object.values(kinds)) k.taxCode = null;
    kinds.third_party_payout.accountId = t.acc(third);
    const clearingDays = [{ accountId: t.acc('1095') }, { accountId: t.acc(middle), from: '2026-08-01' }, { accountId: t.acc('1095'), from: '2026-11-01' }];
    must(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds, clearingDays, idempotencyKey: 'days' }));
    const events = [ev('s1', 'sale', '2026-08-01', '100.00', '100.00', null, { payoutId: 'po1' }), ev('t1', 'third_party_payout', '2026-08-05', '-20.00', '-20.00', null, { payoutId: 'po1' }), ev('po1', 'bank_payout', '2026-08-10', '-60.00', '-60.00', null, { payoutId: 'po1' })];
    must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events }, idempotencyKey: 'imp' }));
    const { lines } = importLines(t, { statementId: 'ST', from: '2026-08-01', to: '2026-09-30', entries: [{ ref: 'po1', amountMinor: 6000, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po1', date: '2026-08-11' }] });
    const target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines.po1).proposal.target;
    must(bookBankLine(t.ctx, { bankTxnId: lines.po1, target, idempotencyKey: 'book-po1' }));
    const [entry] = payoutEntriesOf(t.ctx, HALF.from, HALF.to);
    const part = entry.parts.find((p) => p.event?.id === 't1');
    assert.deepEqual(part.lines.map((l) => [l.number, l.debitMinor]), [[third, 2000]]);
    assert.equal(part.unsure, false);
  });
}
