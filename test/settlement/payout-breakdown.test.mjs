// D212 phase B (D216 W3): a processor payout booked with all its parts. The bank line of a payout books in ONE
// entry every open event of its source up to its day, each with the VAT the feed states, an earlier MWST period in
// an entry of its own, the reserve on the clearing account; a payout of 0.00 is a Pendenz booked the same way; the
// booked events are marked handled outside the import in the same transaction, so no import books them twice.
// The tests marked [INVARIANT] are money-path assertions for the non-author critic: each names the code it guards.
//
// SYNTHETIC BY CONSTRUCTION: the platform ("Kurswerk"), the processor ("Zahlfix"), every id, day and amount below
// is invented for this file. The SHAPE follows a real case (a sale behind a 0.00 payout in one quarter, a sale whose
// payout reaches the bank in the next, taxed and untaxed service fees, a hold and its release, a test payment, an
// event no payout names); no figure, id or date is derived from it.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { importSettlement, planPayout, settlementOpenPayouts, bookSettlementPayout, resolveSettlementEvent } from '../../dist/core/settlement/index.js';
import { setSettlementTemplate } from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox, reopenBankLine, setBankStandard } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { settlementWorld, setTemplate, templateKinds, SYSTEM, PROCESSOR, legsOf, must, refused } from './support.mjs';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { secondWorkspace } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SRC = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase() };

const ev = (id, kind, day, amount, net, vat, refs = {}) => ({
  id,
  kind,
  day,
  date: `${day}T09:00:00.000Z`,
  currency: 'CHF',
  amount,
  net,
  vat: vat === null ? null : { code: 'PRODUCER', rate: 8.1, amount: vat },
  ...(Object.keys(refs).length > 0 ? { refs } : {}),
});

/**
 * The invented autumn feed.
 *   P1 zf_po_901, 0.00 on 14.09 (Q3): sale 108.10 (8.10 VAT), card fee -3.40, coach -90.00, taxed service fee
 *     -2.16 (0.16 input VAT), untaxed service fee -7.54, hold -5.00. Sum 0.00.
 *   P2 zf_po_902, -30.38 on 02.10, on the bank 03.10 (Q4): sale 216.20 (16.20 VAT) on 29.09 (Q3), card fee -6.50
 *     on 29.09, coach -180.00 on 30.09, two taxed service fees -3.24 (0.24) and -1.08 (0.08) on 01.10, the hold
 *     released +5.00, a test sale +1.00 and its test refund -1.00. Sum 30.38.
 *   No payout names: an untaxed service fee -0.54 on 02.10 (before the bank line: booked with it) and a sale 54.05
 *     on 05.10 (after it: left open).
 */
function autumnFile() {
  const p1 = { payoutId: 'zf_po_901' };
  const p2 = { payoutId: 'zf_po_902' };
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:9101', 'sale', '2026-09-10', '108.10', '100.00', '8.10', { ...p1, chargeId: 'ch_9101' }),
      ev('zf_fee_9101', 'processing_fee', '2026-09-10', '-3.40', '-3.40', null, { ...p1, chargeId: 'ch_9101' }),
      ev('zf_tr_9101', 'third_party_payout', '2026-09-11', '-90.00', '-90.00', null, { ...p1, transferId: 'tr_9101' }),
      ev('zf_sf_9101', 'service_fee', '2026-09-12', '-2.16', '-2.00', '-0.16', p1),
      ev('zf_sf_9102', 'service_fee', '2026-09-12', '-7.54', '-7.54', null, p1),
      ev('zf_res_9101', 'reserve', '2026-09-12', '-5.00', '-5.00', null, p1),
      ev('zf_po_901', 'bank_payout', '2026-09-14', '0.00', '0.00', null, p1),
      ev('kw:sale:9201', 'sale', '2026-09-29', '216.20', '200.00', '16.20', { ...p2, chargeId: 'ch_9201' }),
      ev('zf_fee_9201', 'processing_fee', '2026-09-29', '-6.50', '-6.50', null, { ...p2, chargeId: 'ch_9201' }),
      ev('zf_tr_9201', 'third_party_payout', '2026-09-30', '-180.00', '-180.00', null, { ...p2, transferId: 'tr_9201' }),
      ev('zf_sf_9201', 'service_fee', '2026-10-01', '-3.24', '-3.00', '-0.24', p2),
      ev('zf_sf_9202', 'service_fee', '2026-10-01', '-1.08', '-1.00', '-0.08', p2),
      ev('zf_res_9202', 'reserve', '2026-10-01', '5.00', '5.00', null, p2),
      ev('kw:sale:9299', 'sale', '2026-10-01', '1.00', '1.00', null, { ...p2, chargeId: 'ch_t9299', test: true }),
      ev('kw:refund:9299', 'refund', '2026-10-01', '-1.00', '-1.00', null, { ...p2, chargeId: 'ch_t9299', test: true }),
      ev('zf_po_902', 'bank_payout', '2026-10-02', '-30.38', '-30.38', null, p2),
      ev('zf_sf_9301', 'service_fee', '2026-10-02', '-0.54', '-0.54', null),
      ev('kw:sale:9301', 'sale', '2026-10-05', '54.05', '50.00', '4.05', { chargeId: 'ch_9301' }),
    ],
  };
}

/** A world under the product default (`breakdown`), the template saved, the feed imported (observed, nothing booked). */
function payoutWorld(opts = {}) {
  const t = settlementWorld({ payoutBooking: opts.mode ?? 'breakdown', ...(opts.realPeriods ? { realPeriods: true } : {}) });
  setTemplate(t);
  const imported = must(importSettlement(t.ctx, { settlement: opts.file ?? autumnFile(), idempotencyKey: 'pb-import' }), 'import');
  return { t, imported };
}

function payoutLine(t, amountMinor = 3038) {
  return importLines(t, {
    statementId: 'ZF-2026-10',
    from: '2026-10-01',
    to: '2026-10-31',
    entries: [{ ref: 'PO902', amountMinor, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_902', date: '2026-10-03' }],
  }).lines.PO902;
}

const proposalOf = (t, line) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === line).proposal;

/** Net (debit - credit) per account number of one entry. */
function netByAccount(t, entryId) {
  const out = {};
  for (const l of legsOf(t.store, entryId)) out[l.number] = (out[l.number] ?? 0) + l.debit - l.credit;
  return out;
}

/** Net (debit - credit) on an account number over posted entries dated in [from, to]. */
function netBetween(t, number, from, to) {
  return t.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?`,
    )
    .get(t.workspaceId, number, from, to).n;
}
const Q3 = ['2026-07-01', '2026-09-30'];
const Q4 = ['2026-10-01', '2026-12-31'];
const inputVat = (t, [from, to]) => netBetween(t, '1170', from, to) + netBetween(t, '1171', from, to);
const outputVat = (t, [from, to]) => 0 - netBetween(t, '2200', from, to);
const clearing = (t) => netBetween(t, '1095', '2000-01-01', '2099-12-31');

function counts(t) {
  const one = (sql) => t.store.db.prepare(sql).get(t.workspaceId).n;
  return {
    entries: one('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'),
    lines: one('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?'),
    overrides: one('SELECT COUNT(*) AS n FROM settlement_event_override WHERE workspace_id = ?'),
    events: one('SELECT COUNT(*) AS n FROM settlement_event WHERE workspace_id = ?'),
    links: one('SELECT COUNT(*) AS n FROM bank_txn_link WHERE workspace_id = ?'),
  };
}

function bookP1(t, key = 'pb-p1') {
  const open = must(settlementOpenPayouts(t.ctx), 'open payouts').payouts.find((p) => p.payoutEventId === 'zf_po_901');
  assert.ok(open !== undefined, 'the 0.00 payout is a Pendenz');
  return must(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: open.plan.planSha256, idempotencyKey: key }), 'book P1');
}

function bookP2(t, line, key = 'pb-p2') {
  const p = proposalOf(t, line);
  return must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: key }), 'book P2');
}

// ---------------------------------------------------------------------------------------------------------------

test('[INVARIANT W3-1] under breakdown the import observes every event and books none (with_payout); transfer_only books them as before', () => {
  const { t, imported } = payoutWorld();
  assert.equal(imported.booked, 0, 'nothing booked by the import');
  const skipped = imported.events.filter((e) => e.reason === 'with_payout').map((e) => e.id);
  assert.ok(skipped.includes('kw:sale:9101') && skipped.includes('zf_sf_9201') && skipped.includes('kw:sale:9301'), JSON.stringify(skipped));
  assert.equal(counts(t).entries, 0);
  // The same file under transfer_only (today's import): every bookable event books.
  const u = settlementWorld();
  setTemplate(u);
  const booked = must(importSettlement(u.ctx, { settlement: autumnFile(), idempotencyKey: 'pb-import-u' }));
  assert.ok(booked.booked >= 11, `transfer_only books the events (got ${booked.booked})`);
  assert.equal(booked.events.filter((e) => e.reason === 'with_payout').length, 0);
});

test('[INVARIANT W3-2] the 0.00 payout is ONE Pendenz, booked on its day in Q3 with the stated VAT; the hold stays on the clearing account', () => {
  const { t } = payoutWorld();
  const open = must(settlementOpenPayouts(t.ctx)).payouts;
  assert.deepEqual(open.map((p) => p.payoutEventId), ['zf_po_901'], 'only the 0.00 payout waits as a Pendenz');
  const booked = bookP1(t);
  assert.equal(booked.entryIds.length, 1, 'one entry');
  const entry = t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(booked.entryIds[0]);
  assert.equal(entry.date, '2026-09-14', 'dated on the payout day');
  assert.deepEqual(netByAccount(t, booked.entryIds[0]), { 1095: 500, 1170: 16, 2200: -810, 3400: -10000, 4400: 9000, 6940: 340 + 200 + 754 });
  // One line per taxed fee, carrying the stated VAT.
  const fee = legsOf(t.store, booked.entryIds[0]).filter((l) => l.number === '6940' && l.taxCode !== null);
  assert.deepEqual(fee.map((l) => [l.debit, l.taxAmount]), [[200, 16]]);
  assert.equal(outputVat(t, Q3), 810);
  assert.equal(inputVat(t, Q3), 16);
  assert.equal(clearing(t), 500, 'the hold of 5.00 stays on 1095');
  assert.deepEqual(booked.bookedEventIds.sort(), ['kw:sale:9101', 'zf_fee_9101', 'zf_sf_9101', 'zf_sf_9102', 'zf_tr_9101']);
  assert.deepEqual(must(settlementOpenPayouts(t.ctx)).payouts, [], 'the Pendenz is gone');
});

test('D216 W3: compose_entry names each entry\'s date, the date the booking posts it under (line entry on the line\'s date, an earlier period on its last event day)', () => {
  const { t } = payoutWorld();
  bookP1(t);
  const line = payoutLine(t);
  const p = proposalOf(t, line);
  const preview = getAction('compose_entry').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target: p.target });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const previewed = preview.booking.entries.map((e) => e.date);
  assert.deepEqual(previewed, ['2026-10-03', '2026-09-30'], 'the line entry on the line\'s date, the Q3 members on their last day in Q3');
  assert.equal(counts(t).entries, 1, 'the preview wrote nothing');
  // The preview's dates ARE the booking's: the same order, the same dates once it posts.
  const booked = bookP2(t, line);
  const posted = booked.entryIds.map((id) => t.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id).date);
  assert.deepEqual(previewed, posted);
});

test('[INVARIANT W3-3] the payout\'s bank line books every open event up to its day: Q3 members in their own Q3 entry, Q4 in the line entry, one leg per taxed fee', () => {
  const { t } = payoutWorld();
  bookP1(t);
  const line = payoutLine(t);
  const p = proposalOf(t, line);
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.equal(p.certainty, 'check', 'money with VAT is a person\'s look');
  assert.equal(p.target.kind, 'accounts');
  assert.equal(p.target.settlement.payoutEventId, 'zf_po_902');
  const fees = p.target.legs.filter((l) => l.taxCode !== undefined);
  assert.deepEqual(fees.map((l) => [l.amountMinor, l.taxCode, l.taxAmountMinor]), [[-324, 'VST-M', 24], [-108, 'VST-M', 8]], 'each taxed fee is its own leg with its stated VAT');
  assert.equal(p.target.legs.reduce((s, l) => s + l.amountMinor, 0), 3038, 'the legs sum to the line');
  // compose_entry previews exactly what books.
  const preview = getAction('compose_entry').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target: p.target });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.booking.bookable, true, JSON.stringify(preview.booking.verdict));
  assert.equal(preview.booking.entries.length, 2);
  assert.equal(counts(t).entries, 1, 'the preview wrote nothing');

  const booked = bookP2(t, line);
  assert.equal(booked.entryIds.length, 2);
  const [lineEntry, q3Entry] = booked.entryIds;
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(lineEntry).date, '2026-10-03');
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(q3Entry).date, '2026-09-30', 'the Q3 members in Q3');
  assert.deepEqual(netByAccount(t, q3Entry), { 1095: 2970, 2200: -1620, 3400: -20000, 4400: 18000, 6940: 650 });
  assert.deepEqual(netByAccount(t, lineEntry), { 1020: 3038, 1095: -3524, 1170: 32, 6940: 300 + 100 + 54 });
  // VAT per quarter, and the clearing roll: the hold released, the open fee of 0.54 is the processor balance.
  assert.equal(outputVat(t, Q3), 810 + 1620);
  assert.equal(inputVat(t, Q3), 16);
  assert.equal(outputVat(t, Q4), 0);
  assert.equal(inputVat(t, Q4), 32);
  assert.equal(clearing(t), 500 + 2970 - 3524, '1095 follows the processor balance');
  // The test payment, the reserves and the sale after the line's day are not booked.
  const marked = t.store.db.prepare('SELECT event_id FROM settlement_event_override WHERE workspace_id = ? ORDER BY event_id').all(t.workspaceId).map((r) => r.event_id);
  for (const id of ['kw:sale:9299', 'kw:refund:9299', 'zf_res_9101', 'zf_res_9202', 'kw:sale:9301']) assert.ok(!marked.includes(id), `${id} is not booked`);
  assert.ok(marked.includes('zf_sf_9301'), 'an open fee no payout names is booked with the line up to its day');
});

test('[INVARIANT W3-4] no double booking: a later import of the whole feed books only the event nothing booked', () => {
  const { t } = payoutWorld();
  bookP1(t);
  bookP2(t, payoutLine(t));
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'transfer_only', reason: 'W3 test', idempotencyKey: 'pb-to' }));
  const again = must(importSettlement(t.ctx, { settlement: autumnFile(), idempotencyKey: 'pb-import-2' }));
  assert.deepEqual(again.events.filter((e) => e.outcome === 'booked').map((e) => e.id), ['kw:sale:9301'], 'only the sale no booking took');
  for (const id of ['kw:sale:9101', 'kw:sale:9201', 'zf_sf_9201', 'zf_sf_9301']) {
    assert.equal(again.events.find((e) => e.id === id).reason, 'handled_outside', `${id} is skipped as booked with its payout`);
  }
  assert.equal(outputVat(t, Q3), 2430, 'Q3 output VAT unchanged');
  assert.equal(outputVat(t, Q4), 405, 'Q4 gains the one new sale only');
});

test('[INVARIANT W3-5] idempotent on ROWS: the same key replays, a second key finds the line decided, the Pendenz replays', () => {
  const { t } = payoutWorld();
  const p1 = bookP1(t, 'pb-p1');
  const afterP1 = counts(t);
  assert.deepEqual(bookP1Replay(t, p1), p1);
  assert.deepEqual(counts(t), afterP1);
  const line = payoutLine(t);
  const target = proposalOf(t, line).target;
  const first = must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'pb-k1' }));
  const after = counts(t);
  assert.deepEqual(must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'pb-k1' })), first);
  refused(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'pb-k2' }), 'line_not_open');
  assert.deepEqual(counts(t), after, 'nothing written by the replay or the second key');
});

function bookP1Replay(t, p1) {
  return must(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: p1.planSha256, idempotencyKey: 'pb-p1' }));
}

test('[INVARIANT W3-6] one transaction: a refusal after the Q3 entry was posted (Q4 locked) leaves no entry, no mark, no link', async () => {
  const { t } = payoutWorld({ realPeriods: true });
  const line = payoutLine(t);
  const target = proposalOf(t, line).target;
  const { lockPeriod } = await import('../../dist/core/ledger/index.js');
  must(lockPeriod(t.ctx, { period: '2026-10', kind: 'soft', reason: 'W3 test', idempotencyKey: 'pb-lock' }));
  const before = counts(t);
  const r = bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'pb-locked' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.deepEqual(counts(t), before, 'the Q3 entry posted first was rolled back with the rest');
});

test('[INVARIANT W3-7] what you saw is what books: a template changed after the proposal refuses payout_breakdown_changed and writes nothing', () => {
  const { t } = payoutWorld();
  const line = payoutLine(t);
  const target = proposalOf(t, line).target;
  must(setSettlementTemplate(t.ctx, { ...SRC, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), service_fee: { action: 'book', accountId: t.acc('6500'), taxCode: 'VST-M' } }, idempotencyKey: 'pb-tpl2' }));
  const before = counts(t);
  const r = refused(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'pb-stale' }), 'payout_breakdown_changed');
  assert.ok(Array.isArray(r.legs) && typeof r.planSha256 === 'string', 'the refusal carries the plan of now');
  assert.deepEqual(counts(t), before);
  // Tampered legs under the right digest refuse too.
  const fresh = proposalOf(t, line).target;
  const tampered = { ...fresh, legs: fresh.legs.map((l, i) => (i === 0 ? { ...l, taxAmountMinor: (l.taxAmountMinor ?? 0) + 1 } : l)) };
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: tampered, idempotencyKey: 'pb-tamper' }), 'payout_breakdown_changed');
  // A stated VAT without the settlement marker is not a hand-built split.
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'accounts', legs: [{ accountId: t.acc('6940'), amountMinor: 3038, taxCode: 'VST-M', taxAmountMinor: 1 }] }, idempotencyKey: 'pb-hand' }), 'invalid_input');
  assert.deepEqual(counts(t), before);
});

test('[INVARIANT W3-8] undo by reversal: reopening the line reverses every entry, the members return to the import, a withdraw is refused while booked', () => {
  const { t } = payoutWorld();
  const p1 = bookP1(t);
  refused(resolveSettlementEvent(t.ctx, { ...SRC, eventId: 'kw:sale:9101', resolution: 'withdraw_handled', idempotencyKey: 'pb-wd' }), 'booked_with_payout');
  const line = payoutLine(t);
  const booked = bookP2(t, line);
  const entriesBefore = counts(t).entries;
  must(reopenBankLine(t.ctx, { bankTxnId: line, idempotencyKey: 'pb-undo' }));
  assert.equal(counts(t).entries, entriesBefore + 2, 'both entries reversed, none deleted (append-only)');
  for (const id of booked.entryIds) {
    assert.ok(t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(id) !== undefined, `${id} has its reversal`);
  }
  assert.equal(outputVat(t, Q3), 810, 'only P1\'s sale stands');
  // The P2 events are open again: the plan proposes them again; P1's stay booked.
  const again = proposalOf(t, line);
  assert.equal(again.reasonCode, 'payout_breakdown');
  assert.ok(again.target !== null && again.target.settlement !== undefined);
  // A side entry of a live booking is the line's: reverse_entry alone refuses owned_by.
  const rebooked = must(bookBankLine(t.ctx, { bankTxnId: line, target: again.target, idempotencyKey: 'pb-rebook' }));
  const side = rebooked.entryIds[1];
  const alone = getAction('reverse_entry').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, entryId: side, idempotencyKey: 'pb-alone' });
  assert.equal(alone.ok, false, JSON.stringify(alone));
  assert.equal(alone.error, 'owned_by');
  void p1;
});

test('[INVARIANT W3-9] append-only: the marks and the entries cannot be edited or deleted', () => {
  const { t } = payoutWorld();
  const p1 = bookP1(t);
  assert.throws(() => t.store.db.prepare('UPDATE settlement_event_override SET entry_id = NULL').run(), /append-only/);
  assert.throws(() => t.store.db.prepare('DELETE FROM settlement_event_override').run(), /append-only/);
  assert.throws(() => t.store.db.prepare('UPDATE journal_line SET debit_minor = debit_minor + 1 WHERE entry_id = ?').run(p1.entryIds[0]));
});

test('W3 members_via_clearing: each event its own entry on its own day, the line bank against clearing', () => {
  const { t } = payoutWorld({ mode: 'members_via_clearing' });
  const line = payoutLine(t);
  const p = proposalOf(t, line);
  assert.deepEqual(p.target.legs.map((l) => l.amountMinor), [3038], 'the line moves the clearing account only');
  assert.equal(p.reasonParams.mode, 'members_via_clearing');
  const booked = bookP2(t, line);
  assert.deepEqual(netByAccount(t, booked.entryIds[0]), { 1020: 3038, 1095: -3038 });
  // P1's five events (still open, before the line's day), P2's five, the open fee: eleven entries on their own days.
  assert.equal(booked.entryIds.length, 1 + 11);
  assert.equal(outputVat(t, Q3), 2430);
  assert.equal(inputVat(t, Q3), 16);
  assert.equal(inputVat(t, Q4), 32);
});

test('W3 transfer_only: today\'s ladder exactly (the payout rung is silent), no marker, no Pendenz', () => {
  const { t } = payoutWorld({ mode: 'transfer_only' });
  const line = payoutLine(t);
  const p = proposalOf(t, line);
  assert.notEqual(p.reasonCode, 'payout_breakdown');
  assert.ok(p.target === null || p.target.settlement === undefined);
  assert.deepEqual(must(settlementOpenPayouts(t.ctx)).payouts, []);
  assert.deepEqual(must(settlementOpenPayouts(t.ctx)).openEvents, []);
});

test('W3 settlement.payout_residual: block proposes nothing while the members leave a residual; leave_on_clearing keeps it on 1095', () => {
  const file = autumnFile();
  file.events = file.events.filter((e) => e.id !== 'zf_sf_9202');
  const { t } = payoutWorld({ file });
  const line = payoutLine(t);
  const kept = proposalOf(t, line);
  assert.equal(kept.reasonParams.basis, 'partial');
  assert.equal(kept.reasonParams.residualMinor, 108, 'the members explain 1.08 more than the payout');
  assert.equal(kept.target.legs.reduce((s, l) => s + l.amountMinor, 0), 3038);
  must(settingsSet(t.ctx, { key: 'settlement.payout_residual', value: 'block', reason: 'W3 test', idempotencyKey: 'pb-block' }));
  const blocked = proposalOf(t, line);
  assert.equal(blocked.target, null);
  assert.equal(blocked.reasonParams.refused, 'payout_residual');
});

test('W3 §H-TENANT: another workspace neither sees nor books this source\'s payouts', () => {
  const { t } = payoutWorld();
  const b = secondWorkspace(t);
  const plan = planPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901' });
  assert.equal(plan.ok, true);
  refused(planPayout(b.ctx, { ...SRC, payoutEventId: 'zf_po_901' }), 'payout_not_found');
  assert.deepEqual(must(settlementOpenPayouts(b.ctx)).payouts, []);
  refused(bookSettlementPayout(b.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: plan.planSha256, idempotencyKey: 'pb-b' }), 'payout_not_found');
  const line = payoutLine(t);
  refused(bookBankLine(b.ctx, { bankTxnId: line, target: proposalOf(t, line).target, idempotencyKey: 'pb-b2' }), 'not_found');
});

test('W3 the Pendenz is a do item in Bank with one exit, book_settlement_payout with the plan\'s digest', () => {
  const { t } = payoutWorld();
  const listed = getAction('attention_list').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId });
  assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 300));
  const items = (listed.items ?? listed.sections?.flatMap((s) => s.items) ?? []).filter((i) => i.queueId === 'settlement_payout_open');
  assert.equal(items.length, 1, JSON.stringify(listed).slice(0, 500));
  const book = items[0].decisionOptions.find((o) => o.id === 'book');
  assert.equal(book.verb, 'book_settlement_payout');
  assert.equal(book.input.payoutEventId, 'zf_po_901');
  assert.match(book.input.planSha256, /^[0-9a-f]{64}$/);
});

// --- open events with no bank line (the second Pendenz) -------------------------------------------------------

const openEventsOf = (ctx) => must(settlementOpenPayouts(ctx), 'open payouts').openEvents;

test('[INVARIANT W3-10] open events no bank line will carry wait the grace, then are ONE Pendenz booked with all their parts in their own quarters', () => {
  const { t } = payoutWorld();
  // 06.10: the grace (7 days) has not passed for P2's payout of 02.10, so nothing is offered yet.
  assert.deepEqual(openEventsOf(t.at('2026-10-06T10:00:00.000Z')), []);
  // 20.10: cutoff 13.10. P2 has no bank line, so its events and the two events no payout names are open; P1's
  // events wait for their own Pendenz (a payout of 0.00).
  const later = t.at('2026-10-20T10:00:00.000Z');
  const [open] = openEventsOf(later);
  assert.equal(open.throughDay, '2026-10-13');
  const ids = open.plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId).sort();
  assert.deepEqual(ids, ['kw:sale:9201', 'kw:sale:9301', 'zf_fee_9201', 'zf_sf_9201', 'zf_sf_9202', 'zf_sf_9301', 'zf_tr_9201']);
  refused(bookSettlementPayout(later, { ...SRC, throughDay: '2026-10-14', planSha256: open.plan.planSha256, idempotencyKey: 'pb-oe-late' }), 'open_events_within_grace');
  refused(bookSettlementPayout(later, { ...SRC, throughDay: open.throughDay, payoutEventId: 'zf_po_901', planSha256: open.plan.planSha256, idempotencyKey: 'pb-oe-both' }), 'invalid_input');
  const before = counts(t);
  const booked = must(bookSettlementPayout(later, { ...SRC, throughDay: open.throughDay, planSha256: open.plan.planSha256, idempotencyKey: 'pb-oe' }));
  assert.equal(booked.entryIds.length, 2, 'the Q4 entry and the Q3 entry');
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(booked.entryIds[0]).date, '2026-10-05', 'dated on the last open event');
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(booked.entryIds[1]).date, '2026-09-30');
  assert.equal(outputVat(t, Q3), 1620);
  assert.equal(outputVat(t, Q4), 405);
  assert.equal(inputVat(t, Q4), 32);
  // Idempotent on rows; the Pendenz is gone; a payout's Pendenz (P1) still waits on its own.
  const after = counts(t);
  assert.equal(after.overrides - before.overrides, 7, 'seven events marked in the same transaction');
  assert.deepEqual(must(bookSettlementPayout(later, { ...SRC, throughDay: open.throughDay, planSha256: open.plan.planSha256, idempotencyKey: 'pb-oe' })), booked);
  assert.deepEqual(counts(t), after);
  assert.deepEqual(openEventsOf(later), []);
  assert.deepEqual(must(settlementOpenPayouts(later)).payouts.map((p) => p.payoutEventId), ['zf_po_901']);
});

test('W3 open events: a payout that reached the bank is not an open event (its bank line books it); the grace is a setting', () => {
  const { t } = payoutWorld();
  payoutLine(t);
  const later = t.at('2026-10-20T10:00:00.000Z');
  const [open] = openEventsOf(later);
  const ids = open.plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId).sort();
  assert.deepEqual(ids, ['kw:sale:9301', 'zf_sf_9301'], 'only the events no payout names');
  must(settingsSet(t.ctx, { key: 'settlement.open_event_grace_days', value: 30, reason: 'W3 test', idempotencyKey: 'pb-grace' }));
  assert.deepEqual(openEventsOf(later), [], 'a longer grace waits longer');
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'transfer_only', reason: 'W3 test', idempotencyKey: 'pb-oe-to' }));
  assert.deepEqual(openEventsOf(t.at('2026-12-31T10:00:00.000Z')), [], 'transfer_only: the import books them, no Pendenz');
});

// --- D216 critic round 4 (non-author, 21.11.2026), ported from its repros ---------------------------------------

test('[INVARIANT critic F1] a payout mark whose entry stands cannot be superseded or withdrawn, and a second booking path is reported', async () => {
  const { t } = payoutWorld();
  bookP1(t);
  // The person's own override cannot sit on top of the payout mark, nor take it away.
  refused(resolveSettlementEvent(t.ctx, { ...SRC, eventId: 'kw:sale:9101', resolution: 'handled_outside', idempotencyKey: 'f1-ho' }), 'booked_with_payout');
  refused(resolveSettlementEvent(t.ctx, { ...SRC, eventId: 'kw:sale:9101', resolution: 'withdraw_handled', idempotencyKey: 'f1-wd' }), 'booked_with_payout');
  // Even a row written past the verb (an older build) leaves the event handled while the mark's entry stands.
  t.store.db
    .prepare(`INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at)
              VALUES ('ovr_forged', ?, ?, ?, 'kw:sale:9101', 'withdraw_handled', 0, '', 'user_1', '2026-07-19T00:00:00.000Z')`)
    .run(t.workspaceId, SRC.system, SRC.processor);
  const line = payoutLine(t);
  bookP2(t, line);
  const marks = t.store.db.prepare("SELECT COUNT(*) AS n FROM settlement_event_override WHERE workspace_id = ? AND event_id = 'kw:sale:9101' AND entry_id IS NOT NULL").get(t.workspaceId).n;
  assert.equal(marks, 1, 'the sale is booked once');
  assert.equal(outputVat(t, Q3), 810 + 1620);
  // A booking by the import beside a standing mark (forged here: the import refuses to make one) is reported
  // booked_twice by the pre-filing check.
  const { settlementVatFindings } = await import('../../dist/core/settlement/vatFindings.js');
  const entry = must(postEntry(t.ctx, { date: '2026-09-10', source: 'import', description: 'zweiter Weg', lines: [{ account: t.acc('1095'), debit: 10810 }, { account: t.acc('3400'), credit: 10810 }], idempotencyKey: 'f1-second' })).entryId;
  t.store.db.prepare(`INSERT INTO settlement_event (id, workspace_id, source_system, source_processor, event_id, kind, day, currency, amount_minor, net_minor, vat_minor, entry_id, created_by, created_at)
                      VALUES ('stlevt_x', ?, ?, ?, 'kw:sale:9101', 'sale', '2026-09-10', 'CHF', 10810, 10000, 810, ?, 'user_1', '2026-07-19T00:00:00.000Z')`).run(t.workspaceId, SRC.system, SRC.processor, entry);
  const f = settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30');
  assert.ok(f.bookedTwice.some((m) => m.eventId === 'kw:sale:9101'), `booked by the payout mark AND the import: ${JSON.stringify(f.bookedTwice)}`);
});

test('[INVARIANT critic F2] an event the producer restated books with its LATEST stated figures, and a restatement after the plan refuses', async () => {
  const { t } = payoutWorld();
  const restated = autumnFile();
  restated.events = restated.events.map((e) => (e.id === 'kw:sale:9101' ? { ...e, amount: '216.20', net: '200.00', vat: { code: 'PRODUCER', rate: 8.1, amount: '16.20' } } : e));
  // The plan read BEFORE the restatement arrives.
  const before = must(settlementOpenPayouts(t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_901');
  must(importSettlement(t.ctx, { settlement: restated, idempotencyKey: 'f2-reimport' }));
  const rows = counts(t);
  refused(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: before.plan.planSha256, idempotencyKey: 'f2-stale' }), 'payout_breakdown_changed');
  assert.deepEqual(counts(t), rows, 'a stale plan writes nothing');
  const now = must(settlementOpenPayouts(t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_901');
  const sale = now.plan.members.find((m) => m.eventId === 'kw:sale:9101');
  assert.deepEqual([sale.amountMinor, sale.netMinor, sale.vatMinor], [21620, 20000, 1620], 'the plan carries the latest stated figures');
  must(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: now.plan.planSha256, idempotencyKey: 'f2-p1' }));
  assert.equal(outputVat(t, Q3), 1620, 'the latest stated VAT is booked');
  // The mark knows every restatement it booked, so the check lists nothing to re-check.
  const { settlementVatFindings } = await import('../../dist/core/settlement/vatFindings.js');
  const f = settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30');
  assert.ok(!f.overrideCheck.some((m) => m.eventId === 'kw:sale:9101'));
  // A restatement after the booking is listed for a person to check.
  const again = autumnFile();
  again.events = again.events.map((e) => (e.id === 'kw:sale:9101' ? { ...e, amount: '324.30', net: '300.00', vat: { code: 'PRODUCER', rate: 8.1, amount: '24.30' } } : e));
  must(importSettlement(t.ctx, { settlement: again, idempotencyKey: 'f2-reimport-2' }));
  const g = settlementVatFindings(t.ctx, '2026-07-01', '2026-09-30');
  assert.ok(g.overrideCheck.some((m) => m.eventId === 'kw:sale:9101'), 'restated after the booking: override_check');
});

test('critic: the 0.00 Pendenz digest bites (a template change between read and booking refuses, writing nothing)', () => {
  const { t } = payoutWorld();
  const open = must(settlementOpenPayouts(t.ctx)).payouts.find((p) => p.payoutEventId === 'zf_po_901');
  must(setSettlementTemplate(t.ctx, { ...SRC, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), processing_fee: { action: 'book', accountId: t.acc('6500'), taxCode: null } }, idempotencyKey: 'dg-tpl' }));
  const rows = counts(t);
  refused(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: open.plan.planSha256, idempotencyKey: 'dg-1' }), 'payout_breakdown_changed');
  refused(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: 'f'.repeat(64), idempotencyKey: 'dg-2' }), 'payout_breakdown_changed');
  refused(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: 'zf_po_901', planSha256: 'not-a-digest', idempotencyKey: 'dg-3' }), 'invalid_input');
  assert.deepEqual(counts(t), rows);
});

test('[INVARIANT critic F3] a member dated after the bank line in the next quarter books in its own quarter, never in the line\'s', () => {
  const file = {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:b1', 'sale', '2026-09-28', '108.10', '100.00', '8.10', { payoutId: 'po_b1' }),
      ev('zf_sf_b1', 'service_fee', '2026-10-01', '-3.24', '-3.00', '-0.24', { payoutId: 'po_b1' }),
      ev('po_b1', 'bank_payout', '2026-10-01', '-104.86', '-104.86', null, { payoutId: 'po_b1' }),
    ],
  };
  const { t } = payoutWorld({ file });
  const line = importLines(t, { statementId: 'F3', from: '2026-09-01', to: '2026-10-31', entries: [{ ref: 'B1', amountMinor: 10486, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_b1', date: '2026-09-30' }] }).lines.B1;
  const p = proposalOf(t, line);
  assert.equal(p.reasonCode, 'payout_breakdown');
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: 'f3' }));
  const dates = booked.entryIds.map((id) => t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(id).date);
  assert.deepEqual(dates, ['2026-09-30', '2026-10-01'], 'the line entry in Q3, the fee of 01.10 in its own Q4 entry');
  assert.equal(outputVat(t, Q3), 810);
  assert.equal(inputVat(t, Q3), 0, 'no Q4 input VAT in Q3');
  assert.equal(inputVat(t, Q4), 24, 'the fee of 01.10 is Q4 input VAT');
  assert.equal(clearing(t), 0, 'the clearing account nets to the processor balance');
});

// D216 critic F4: a payout line booked any other way never strands its events.
function equalPayoutsFile() {
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:a1', 'sale', '2026-10-05', '49.00', '45.33', '3.67', { payoutId: 'po_a1' }),
      ev('po_a1', 'bank_payout', '2026-10-06', '-49.00', '-49.00', null, { payoutId: 'po_a1' }),
      ev('kw:sale:a2', 'sale', '2026-10-06', '49.00', '45.33', '3.67', { payoutId: 'po_a2' }),
      ev('po_a2', 'bank_payout', '2026-10-07', '-49.00', '-49.00', null, { payoutId: 'po_a2' }),
    ],
  };
}
const transferTo1095 = (t, amountMinor) => ({ kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor }] });

test('[INVARIANT critic F4] two equal payouts (A42 section 19, P7 with the pick): more lines than payouts is a pick that ends the ladder; booked as transfers by a person they warn, and the sales reach the open-events Pendenz', () => {
  const { t } = payoutWorld({ file: equalPayoutsFile() });
  const lines = importLines(t, { statementId: 'F4A', from: '2026-10-01', to: '2026-10-31', entries: [
    { ref: 'L1', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a1', date: '2026-10-07' },
    { ref: 'L2', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a2', date: '2026-10-08' },
    { ref: 'L3', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung', date: '2026-10-09' },
  ] }).lines;
  for (const k of ['L1', 'L2', 'L3']) {
    const p = proposalOf(t, lines[k]);
    assert.deepEqual([p.reasonCode, p.target, p.reasonParams.refused, p.reasonParams.pickReason], ['payout_breakdown', null, 'payout_pick', 'more_lines'], `${k}: three lines for two payouts, the person picks`);
  }
  // While a matching line is still open the events wait for it.
  const later = t.at('2026-12-20T10:00:00.000Z');
  assert.deepEqual(openEventsOf(later), []);
  // A person is not stopped from booking a pick line as something else: it warns, as before.
  for (const k of ['L1', 'L2']) {
    const booked = must(bookBankLine(t.ctx, { bankTxnId: lines[k], target: transferTo1095(t, 4900), idempotencyKey: `f4a-${k}` }));
    assert.ok(booked.warnings.includes('payout_events_left_open'), `${k}: the answer warns`);
    assert.ok(booked.payoutEventsLeftOpen.length >= 1);
  }
  must(bookBankLine(t.ctx, { bankTxnId: lines.L3, target: { kind: 'accounts', legs: [{ accountId: t.acc('3400'), amountMinor: 4900 }] }, idempotencyKey: 'f4a-L3' }));
  const [open] = openEventsOf(later);
  assert.ok(open !== undefined, 'the open-events Pendenz offers them');
  assert.deepEqual(open.plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId).sort(), ['kw:sale:a1', 'kw:sale:a2']);
  must(bookSettlementPayout(later, { ...SRC, throughDay: open.throughDay, planSha256: open.plan.planSha256, idempotencyKey: 'f4a-open' }));
  assert.equal(outputVat(t, Q4), 734, 'both sales booked once');
  assert.equal(clearing(t), 0, 'the transfers and the sales meet on the clearing account');
});

test('[INVARIANT A42 section 19] two equal payouts and their two lines: each line is proposed its own payout in the order of the days, and both book with their sale once', () => {
  const { t } = payoutWorld({ file: equalPayoutsFile() });
  const lines = importLines(t, { statementId: 'F4D', from: '2026-10-01', to: '2026-10-08', entries: [
    { ref: 'L1', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a1', date: '2026-10-07' },
    { ref: 'L2', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a2', date: '2026-10-08' },
  ] }).lines;
  assert.deepEqual(['L1', 'L2'].map((k) => proposalOf(t, lines[k]).reasonParams.payoutEventId), ['po_a1', 'po_a2']);
  for (const k of ['L1', 'L2']) {
    const p = proposalOf(t, lines[k]);
    assert.equal(p.certainty, 'check');
    must(bookBankLine(t.ctx, { bankTxnId: lines[k], target: p.target, idempotencyKey: `f4d-${k}` }));
  }
  assert.equal(outputVat(t, Q4), 734, 'both sales booked once');
  assert.equal(clearing(t), 0, 'nothing rests on the clearing account');
});

test('[INVARIANT critic F4] a payout line booked as a plain transfer, or by a Buchungsregel, warns and leaves its events open, not stranded', () => {
  const file = { ...equalPayoutsFile(), events: equalPayoutsFile().events.slice(0, 2) };
  for (const how of ['transfer', 'rule']) {
    const { t } = payoutWorld({ file });
    const line = importLines(t, { statementId: `F4B-${how}`, from: '2026-10-01', to: '2026-10-31', entries: [{ ref: 'L1', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a1', date: '2026-10-07' }] }).lines.L1;
    assert.equal(proposalOf(t, line).reasonCode, 'payout_breakdown');
    let target = transferTo1095(t, 4900);
    if (how === 'rule') {
      const rule = must(setBankStandard(t.ctx, { bankTxnId: line, accountId: t.acc('1095'), taxCode: null, idempotencyKey: 'f4b-rule' })).standard.id;
      target = { kind: 'rule', standardId: rule, asks: {} };
    }
    const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: `f4b-${how}` }));
    assert.ok(booked.warnings.includes('payout_events_left_open'), `${how}: warned`);
    assert.deepEqual(booked.payoutEventsLeftOpen, [{ system: SRC.system, processor: SRC.processor, payoutEventId: 'po_a1', eventIds: ['kw:sale:a1'] }]);
    const [open] = openEventsOf(t.at('2026-12-20T10:00:00.000Z'));
    assert.deepEqual(open.plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId), ['kw:sale:a1'], `${how}: the sale is an open event`);
  }
});

test('[INVARIANT critic F4] a payout line booked before the switch to breakdown: its events reach the open-events Pendenz', () => {
  const file = { ...equalPayoutsFile(), events: equalPayoutsFile().events.slice(0, 2) };
  const t = settlementWorld({ payoutBooking: 'transfer_only' });
  setTemplate(t);
  const line = importLines(t, { statementId: 'F4C', from: '2026-10-01', to: '2026-10-31', entries: [{ ref: 'L1', amountMinor: 4900, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po_a1', date: '2026-10-07' }] }).lines.L1;
  must(bookBankLine(t.ctx, { bankTxnId: line, target: transferTo1095(t, 4900), idempotencyKey: 'f4c-transfer' }));
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'breakdown', reason: 'F4 test', idempotencyKey: 'f4c-bd' }));
  // The feed arrives after the switch: observed, nothing booked by the import.
  must(importSettlement(t.ctx, { settlement: file, idempotencyKey: 'f4c-import' }));
  const [open] = openEventsOf(t.at('2026-12-20T10:00:00.000Z'));
  assert.deepEqual(open.plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId), ['kw:sale:a1']);
});

test('[INVARIANT critic N11] the residual is judged on the LATEST stated figures: a restatement that breaks the composition blocks under block, and shows under leave_on_clearing', () => {
  const { t } = payoutWorld();
  bookP1(t);
  const restated = autumnFile();
  // The producer restates P2's sale down by 10.81 (net 10.00, VAT 0.81); the payout stays -30.38.
  restated.events = restated.events.map((e) => (e.id === 'kw:sale:9201' ? { ...e, amount: '205.39', net: '190.00', vat: { code: 'PRODUCER', rate: 8.1, amount: '15.39' } } : e));
  must(importSettlement(t.ctx, { settlement: restated, idempotencyKey: 'n11-re' }));
  const line = payoutLine(t);
  const kept = proposalOf(t, line);
  assert.equal(kept.reasonParams.basis, 'partial', 'the members no longer explain the payout');
  assert.equal(kept.reasonParams.residualMinor, -1081, 'the residual of the latest figures');
  must(settingsSet(t.ctx, { key: 'settlement.payout_residual', value: 'block', reason: 'N11 test', idempotencyKey: 'n11-block' }));
  const blocked = proposalOf(t, line);
  assert.equal(blocked.target, null, 'block: nothing bookable');
  assert.equal(blocked.reasonParams.refused, 'payout_residual');
  assert.equal(blocked.reasonParams.residualMinor, -1081);
  const rows = counts(t);
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: kept.target, idempotencyKey: 'n11-old' }), 'payout_residual');
  assert.deepEqual(counts(t), rows, 'the booking re-plans and refuses too, writing nothing');
});
