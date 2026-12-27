// A43 §2a, ONE SOURCE READ IN TWO WAYS: a feed and a table, or a table under two id columns. The book cannot know which
// sale of the one is a sale of the other, so a second reading waits until a person says which days it counts for, and no
// sale is booked twice. The numbers in brackets are the cases of the design (docs/planning/lane-rulings/
// booked-once-design-2312.md, section 7). The tests marked [INVARIANT] are money-path assertions for the non-author critic.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every id, day and amount is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  answerSettlementRows,
  bookSettlementPayout,
  importSettlement,
  planPayout,
  setSettlementEventIgnored,
  setSettlementTableMapping,
  settlementFromTable,
  settlementOpenPayouts,
  settlementReadings,
  settlementReview,
  settlementVatFindings,
  stateSettlementReading,
  turnoverSummary,
} from '../../dist/core/settlement/index.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, setTemplate, must, refused, balanceOf, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SRC = { system: SYSTEM, processor: PROCESSOR };
let n = 0;
const key = () => `tr-${(n += 1)}`;

const cents = (minor) => (minor / 100).toFixed(2);
const sale = (id, day, amount, refs) => ({ id, kind: amount < 0 ? 'refund' : 'sale', day, currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 }, ...(refs ? { refs } : {}) });
const vatOf = (amount) => amount - Math.round(amount / 1.081);
const payout = (id, day, amount, refs = {}) => ({ id, kind: 'bank_payout', day, currency: 'CHF', amount: cents(-amount), net: cents(-amount), vat: null, refs: { payoutId: id, ...refs } });
const doc = (events) => ({ schema: 'till-settlement/v1', source: SRC, currency: 'CHF', events });

/** The world: the import books each event itself (`transfer_only`) unless a mode is given. */
function book(mode = 'transfer_only', opts = {}) {
  const t = settlementWorld({ payoutBooking: mode, ...opts });
  setTemplate(t);
  return t;
}
const feed = (t, events, ctx = t.ctx) => must(importSettlement(ctx, { settlement: doc(events), idempotencyKey: key() }), 'feed');

// The source's table: a day, an amount, a Beleg and a Bestellung, each of which may name a row.
const mapping = (id = 'Beleg', extra = {}) => ({ columns: { day: 'Tag', amount: 'Betrag', id, payoutId: 'Auszahlung' }, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' }, ...extra });
const csv = (rows, sep = ',', before = '') => `${before}${['Tag', 'Betrag', 'Beleg', 'Bestellung', 'Auszahlung'].join(sep)}\n${rows.map((r) => [r[1], cents(r[2]), r[0], r[3] ?? r[0], r[4] ?? ''].join(sep)).join('\n')}\n`;
function table(t, rows, m = mapping(), content = csv(rows), ctx = t.ctx) {
  const read = must(settlementFromTable(ctx, { ...SRC, content, mapping: m }), 'table');
  assert.deepEqual(read.refusedRows, []);
  return must(importSettlement(ctx, { settlement: read.settlement, idempotencyKey: key() }), 'table import');
}

const readings = (t, more = {}, ctx = t.ctx) => must(settlementReadings(ctx, { ...SRC, ...more }), 'readings');
const viewOf = (t, reading) => readings(t).sources[0].readings.find((r) => r.reading === reading);
const tablesOf = (t) => readings(t).sources[0].readings.filter((r) => r.door === 'table');
const theTable = (t) => tablesOf(t)[0].reading;
const state = (t, more, ctx = t.ctx) => stateSettlementReading(ctx, { ...SRC, reading: 'producer', idempotencyKey: key(), ...more });
const rowsOf = (t, more, ctx = t.ctx) => answerSettlementRows(ctx, { ...SRC, idempotencyKey: key(), ...more });

/** Turnover and output VAT on the books between two days, in Rappen, from the journal alone. */
function booked(t, from = '2000-01-01', to = '2099-12-31', workspaceId = t.workspaceId) {
  const of = (number) =>
    t.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?`,
      )
      .get(workspaceId, number, from, to).n;
  return { net: of('3400'), vat: of('2200'), gross: of('3400') + of('2200') };
}
const reasons = (r) => r.events.map((e) => e.reason ?? e.code ?? e.outcome);
/** Every row an import or an answer can write: a refusal and a replay change none of them. */
const count = (t) =>
  Object.fromEntries(['journal_entry', 'journal_line', 'settlement_event', 'settlement_feed_event', 'settlement_reading_row', 'settlement_source_statement', 'audit_log'].map((name) => [name, t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n]));

const JULY = [['B-1', '2037-07-03', 10810], ['B-2', '2037-07-28', 21620]];
const AUGUST = [['B-3', '2037-08-02', 5405], ['B-4', '2037-08-20', 10810]];
const JULY_FEED = [sale('kw-1', '2037-07-03', 10810), sale('kw-2', '2037-07-28', 21620)];

test('(1) one mapping with another delimiter or a line above the headers is the same reading: nothing is asked, nothing is booked twice', () => {
  const t = book();
  assert.equal(table(t, JULY).booked, 2);
  const semicolons = table(t, [...JULY, ...AUGUST], mapping('Beleg', { delimiter: 'semicolon' }), csv([...JULY, ...AUGUST], ';'));
  assert.deepEqual([semicolons.booked, semicolons.alreadyImported ?? semicolons.events.filter((e) => e.outcome === 'already_imported').length], [2, 2]);
  const above = table(t, [...JULY, ...AUGUST], mapping('Beleg', { headerRow: 2 }), csv([...JULY, ...AUGUST], ',', 'Export der Musterplattform\n'));
  assert.equal(above.booked, 0);
  assert.equal(booked(t).gross, 10810 + 21620 + 5405 + 10810);
  assert.deepEqual(readings(t).sources[0].asks, []);
});

test('[INVARIANT] (2, 3) a feed to the end of July and a file of July and August: the file waits, one question; from 01.08. August is booked once and July stands outside', () => {
  const t = book();
  feed(t, JULY_FEED);
  const file = table(t, [...JULY, ...AUGUST]);
  assert.deepEqual(reasons(file), ['reading_waits', 'reading_waits', 'reading_waits', 'reading_waits']);
  assert.equal(booked(t).gross, 32430, 'only the feed is on the books');
  const [ask] = readings(t).sources;
  assert.deepEqual(ask.asks, [theTable(t)]);
  assert.deepEqual(ask.sharedDays.map((d) => [d.day, d.sides.map((s) => s.amountMinor)]), [['2037-07-03', [10810, 10810]], ['2037-07-28', [21620, 21620]]]);
  assert.deepEqual(tablesOf(t)[0].idColumns, null, 'no saved mapping names its columns');

  // (3) from a day the book already holds: refused, naming what it holds, and nothing is written.
  const before = count(t);
  const no = refused(state(t, { reading: theTable(t), answer: 'days', from: '2037-07-15' }), 'reading_days_held');
  assert.deepEqual(no.held.map((h) => [h.reading, h.periods.map((p) => [p.events, p.amountMinor])]), [['producer', [[1, 21620]]]]);
  assert.deepEqual(count(t), before);

  const preview = readings(t, { preview: { act: 'state_settlement_reading', reading: theTable(t), answer: 'days', from: '2037-08-01' } }).preview;
  assert.deepEqual([preview.takenIn, preview.outside], [{ events: 2, amountMinor: 16215 }, { events: 2, amountMinor: 32430 }]);
  assert.deepEqual(count(t), before, 'a preview writes nothing');

  const said = must(state(t, { reading: theTable(t), answer: 'days', from: '2037-08-01' }));
  assert.deepEqual([said.booked, said.instead, said.waiting.events, said.refused], [2, ['producer'], 0, []]);
  assert.deepEqual(booked(t).gross, 32430 + 16215);
  assert.deepEqual(viewOf(t, theTable(t)).outside.months.map((m) => [m.month, m.events, m.unseen]), [['2037-07', 2, 2]]);
  assert.equal(must(turnoverSummary(t.ctx, { from: '2037-07-01', to: '2037-08-31', compare: 'previous_period' })).totals.turnoverNetMinor, booked(t).net);
});

test('(4) both count, or the second one never: every sale of both, or only the first', () => {
  const beside = book();
  feed(beside, JULY_FEED);
  table(beside, JULY);
  assert.equal(must(state(beside, { reading: theTable(beside), answer: 'beside' })).booked, 2);
  assert.equal(booked(beside).gross, 2 * 32430);

  const never = book();
  feed(never, JULY_FEED);
  table(never, JULY);
  const said = must(state(never, { reading: theTable(never), answer: 'never' }));
  assert.deepEqual([said.booked, said.outside.events, booked(never).gross], [0, 2, 32430]);
  assert.deepEqual(reasons(table(never, AUGUST)), ['reading_outside', 'reading_outside'], 'a later file of it stands outside too');
});

test('[INVARIANT] (5) the feed has only been observed: one bank line never books the sale of both readings', () => {
  const t = book('breakdown');
  feed(t, [sale('kw-5', '2037-08-01', 2000, { payoutId: 'po-5' }), payout('po-5', '2037-08-03', 2000)]);
  assert.deepEqual(reasons(table(t, [['B-5', '2037-08-01', 2000, '', 'po-5']])), ['reading_waits']);
  const line = importLines(t, { statementId: 'ZF-08', from: '2037-08-01', to: '2037-08-31', entries: [{ ref: 'L5', amountMinor: 2000, cd: 'CRDT', name: 'Zahlfix', ustrd: 'po-5', date: '2037-08-04' }] }).lines.L5;
  const proposal = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === line).proposal;
  must(bookBankLine(t.ctx, { bankTxnId: line, target: proposal.target, idempotencyKey: key() }));
  assert.deepEqual([booked(t).gross, balanceOf(t.store, t.workspaceId, '1095')], [2000, 0]);
});

test('(6) an export at noon, then the whole day: from the next day on, and the two missing sales are taken in by hand', () => {
  const t = book();
  feed(t, ['a', 'b', 'c'].map((x) => sale(x, '2037-08-05', 1081)));
  table(t, ['1', '2', '3', '4', '5'].map((x) => [`B-${x}`, '2037-08-05', 1081]));
  const reading = theTable(t);
  refused(rowsOf(t, { reading, answer: 'take_in', ids: ['B-4'] }), 'reading_unanswered');
  must(state(t, { reading, answer: 'days', from: '2037-08-06' }));
  assert.equal(must(rowsOf(t, { reading, answer: 'take_in', ids: ['B-4', 'B-5'] })).booked, 2);
  assert.equal(booked(t).gross, 5 * 1081);
  refused(rowsOf(t, { reading, answer: 'take_in', ids: ['B-4'] }), 'reading_rows_unknown');
  // The day may stay as it was stated: a row taken in by hand is the person's own word.
  must(state(t, { reading, answer: 'days', from: '2037-08-06' }));
  assert.equal(booked(t).gross, 5 * 1081);
});

test('(7) a sale near midnight that both readings show on two days: booked, named, and its entry reversed', () => {
  const t = book();
  feed(t, [sale('kw-7', '2037-08-03', 10810)]);
  table(t, [['B-7', '2037-08-04', 10810], ['B-8', '2037-08-04', 999]]);
  const reading = theTable(t);
  must(state(t, { reading, answer: 'days', from: '2037-08-04' }));
  assert.deepEqual(viewOf(t, reading).sameAmountBefore.map((x) => [x.eventId, x.heldEventId, x.heldDay]), [['B-7', 'kw-7', '2037-08-03']]);
  must(reverseEntry(t.ctx, { entryId: t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 'B-7'").get().id, reason: 'derselbe Verkauf (erfunden)', idempotencyKey: key() }));
  assert.equal(booked(t).gross, 10810 + 999);
});

test('[INVARIANT] (8) one id text in two id columns is two sales: 50.00 by order number in July, 100.00 by receipt in August, together 150.00', () => {
  for (const mode of ['transfer_only', 'breakdown']) {
    const t = book(mode);
    table(t, [['99', '2037-07-10', 5000, '1001', 'po-1']], mapping('Bestellung'));
    // The new columns are a person's word already (`event_id_derivation_changed`); what the old ones are is the question.
    const rows = [['1001', '2037-08-10', 10000, '77', 'po-1']];
    if (mode === 'transfer_only') refused(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SRC, content: csv(rows), mapping: mapping(), confirmIdChange: true })).settlement, idempotencyKey: key() }), 'event_id_derivation_changed');
    must(setSettlementTableMapping(t.ctx, { ...SRC, mapping: mapping(), headers: ['Tag', 'Betrag', 'Beleg', 'Bestellung', 'Auszahlung'], confirmIdChange: true, idempotencyKey: key() }));
    const waits = table(t, rows);
    assert.deepEqual(reasons(waits), ['reading_waits'], 'never already_imported, never event_amended');
    const reading = tablesOf(t).find((r) => r.idColumns?.[0] === 'Beleg').reading;
    const said = must(state(t, { reading, answer: 'days', from: '2037-08-01' }));
    assert.deepEqual([said.takenIn, said.refused], [{ events: 1, amountMinor: 10000 }, []]);
    if (mode === 'breakdown') {
      feed(t, [payout('po-1', '2037-08-12', 15000)]);
      const line = importLines(t, { statementId: 'ZF-08', from: '2037-08-01', to: '2037-08-31', entries: [{ ref: 'L8', amountMinor: 15000, cd: 'CRDT', name: 'Zahlfix', ustrd: 'po-1', date: '2037-08-13' }] }).lines.L8;
      const proposal = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === line).proposal;
      must(bookBankLine(t.ctx, { bankTxnId: line, target: proposal.target, idempotencyKey: key() }));
      assert.equal(balanceOf(t.store, t.workspaceId, '1095'), 0);
    }
    assert.equal(booked(t).gross, 15000, mode);
    const again = table(t, rows);
    assert.equal(again.booked + again.events.filter((e) => e.reason === 'reading_waits').length, 0, 'the same file again books nothing');
    assert.equal(again.events[0].sourceId, '1001', 'the outcome names the row as the file does');
    assert.equal(booked(t).gross, 15000);
  }
});

test('(9, 14g) the feed goes on every day after the answer: its new days stand outside, a restated sale of July is told as before, and seen rows stay seen', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, [...JULY, ...AUGUST]);
  must(state(t, { reading: theTable(t), answer: 'days', from: '2037-08-01' }));
  const later = [sale('kw-3', '2037-08-02', 5405), sale('kw-4', '2037-08-20', 10810)];
  for (let day = 0; day < 7; day += 1) assert.deepEqual(reasons(feed(t, [...JULY_FEED, ...later])).slice(2), ['reading_outside', 'reading_outside']);
  assert.deepEqual([viewOf(t, 'producer').outside.events, viewOf(t, 'producer').outside.unseen, booked(t).gross], [2, 2, 48645]);
  assert.deepEqual(settlementVatFindings(t.ctx, '2037-07-01', '2037-09-30')?.readings ?? [], [], 'what stands outside is a list, never a finding');
  assert.deepEqual(reasons(feed(t, [sale('kw-1', '2037-07-03', 10900)])), ['event_amended']);

  assert.equal(must(rowsOf(t, { reading: 'producer', answer: 'seen' })).rows.events, 2);
  feed(t, later);
  assert.equal(viewOf(t, 'producer').outside.unseen, 0);
  feed(t, [...later, sale('kw-5', '2037-08-21', 1081)]);
  assert.deepEqual([viewOf(t, 'producer').outside.events, viewOf(t, 'producer').outside.unseen], [3, 1], 'a new row is open again');
});

test('[INVARIANT] (10) a file read wrong is reversed booking by booking: read again it books nothing a second time, also when a reversal is taken back', () => {
  const t = book();
  table(t, [['B-1', '2037-05-08', 10810], ['B-2', '2037-06-08', 21620]], mapping('Bestellung'));
  const back = (id) => must(reverseEntry(t.ctx, { entryId: id, reason: 'falsch gelesen (erfunden)', idempotencyKey: key() }));
  const entries = t.store.db.prepare('SELECT entry_id AS id FROM settlement_event ORDER BY day').all().map((r) => r.id);
  for (const id of entries) back(id);
  assert.deepEqual([booked(t).vat, booked(t).gross], [0, 0]);
  const again = () => table(t, [['B-1', '2037-08-05', 10810], ['B-2', '2037-08-06', 21620]], mapping('Bestellung'));
  assert.deepEqual([again().booked, booked(t).gross], [0, 0], 'the ids are known: the right rows are booked by hand');
  back(t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(entries[0]).id);
  assert.deepEqual([again().booked, booked(t).gross], [0, 10810]);
});

test('(12) a payout whose sales wait reaches the bank: the line books under the strictest setting and names what waits', () => {
  const t = book('breakdown');
  must(settingsSet(t.ctx, { key: 'settlement.payout_residual', value: 'block', reason: 'Test', idempotencyKey: key() }));
  feed(t, [sale('kw-0', '2037-07-03', 10810), sale('kw-9', '2037-08-01', 3000, { payoutId: 'po-9' }), payout('po-9', '2037-08-03', 5000)]);
  table(t, [['B-9', '2037-08-02', 2000, '', 'po-9']]);
  const line = importLines(t, { statementId: 'ZF-08', from: '2037-08-01', to: '2037-08-31', entries: [{ ref: 'L', amountMinor: 5000, cd: 'CRDT', name: 'Zahlfix', ustrd: 'po-9', date: '2037-08-04' }] }).lines.L;
  const proposal = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === line).proposal;
  assert.deepEqual(must(planPayout(t.ctx, { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase(), payoutEventId: 'po-9', line: { amountMinor: 5000, date: '2037-08-04' } })).notOnBooks, { waiting: { events: 1, amountMinor: 2000 }, outside: { events: 0, amountMinor: 0 } });
  must(bookBankLine(t.ctx, { bankTxnId: line, target: proposal.target, idempotencyKey: key() }));
});

test('(13) a third reading, the same statement twice, back to the first one: every day has one reading', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, AUGUST);
  const beleg = theTable(t);
  must(state(t, { reading: beleg, answer: 'days', from: '2037-08-01' }));
  const third = [['x', '2037-09-03', 10810, 'O-1']];
  refused(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SRC, content: csv(third), mapping: mapping('Bestellung'), confirmIdChange: true })).settlement, idempotencyKey: key() }), 'event_id_derivation_changed');
  must(setSettlementTableMapping(t.ctx, { ...SRC, mapping: mapping('Bestellung'), headers: ['Tag', 'Betrag', 'Beleg', 'Bestellung', 'Auszahlung'], confirmIdChange: true, idempotencyKey: key() }));
  assert.deepEqual(reasons(table(t, third, mapping('Bestellung'))), ['reading_waits']);
  const order = tablesOf(t).find((r) => r.idColumns?.[0] === 'Bestellung').reading;
  refused(state(t, { reading: order, answer: 'days', from: '2037-09-01' }), 'reading_which');
  for (let twice = 0; twice < 2; twice += 1) must(state(t, { reading: order, answer: 'days', from: '2037-09-01', instead: [beleg, 'producer'] }));
  assert.equal(booked(t).gross, 32430 + 16215 + 10810);
  assert.deepEqual(reasons(feed(t, [sale('kw-9', '2037-09-09', 1081)])), ['reading_outside']);
  // Back to the feed from October: its days count again, September stays with the table.
  must(state(t, { reading: 'producer', answer: 'days', from: '2037-10-01', instead: [beleg, order] }));
  assert.deepEqual(reasons(feed(t, [sale('kw-10', '2037-10-09', 1081)])), ['booked']);
  assert.deepEqual(reasons(feed(t, [sale('kw-11', '2037-09-19', 1081)])), ['reading_outside']);
  refused(state(t, { reading: 'producer', answer: 'days', from: '2037-08-15', instead: [beleg, order] }), 'reading_days_held');
});

test('(14) the feed and a file of the same shape are one reading, and so are CSV and a book from before the update', () => {
  const t = book();
  feed(t, JULY_FEED);
  assert.deepEqual(reasons(feed(t, [...JULY_FEED, sale('kw-3', '2037-08-02', 5405)])), ['already_imported', 'already_imported', 'booked']);
  const old = book();
  table(old, JULY);
  // Before the update an event carried only the recipe of its ids, never the reading.
  old.store.db.exec('DROP TRIGGER IF EXISTS settlement_event_no_update; DROP TRIGGER IF EXISTS settlement_feed_event_no_update');
  for (const name of ['settlement_event', 'settlement_feed_event']) old.store.db.exec(`UPDATE ${name} SET refs_json = json_remove(refs_json, '$.tableReading')`);
  assert.deepEqual(reasons(table(old, [...JULY, ...AUGUST])), ['already_imported', 'already_imported', 'booked', 'booked']);
  assert.deepEqual(readings(old).sources[0].asks, []);
});

test('(14b) the file of the months before the feed counts for exactly these days', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, [['B-0', '2037-05-10', 10810], ['B-1', '2037-07-03', 10810]]);
  must(state(t, { reading: theTable(t), answer: 'days', from: '2037-01-01', to: '2037-06-30' }));
  assert.deepEqual([booked(t).gross, viewOf(t, theTable(t)).outside.events], [32430 + 10810, 1]);
  assert.deepEqual(reasons(feed(t, [sale('kw-3', '2037-08-02', 5405)])), ['booked'], 'the feed goes on');
  assert.deepEqual(reasons(feed(t, [sale('kw-m', '2037-05-10', 10810)])), ['reading_outside']);
});

test('(14c) a terminal that states whole days beside a feed: 20.00 and 50.00, then 50.00 and 50.00, on one day', () => {
  for (const [a, b] of [[2000, 5000], [5000, 5000]]) {
    const t = book();
    must(settingsSet(t.ctx, { key: 'settlement.table_event_id', value: 'column_else_day', reason: 'Test', idempotencyKey: key() }));
    must(settingsSet(t.ctx, { key: 'settlement.table_edge_days', value: 'include', reason: 'Test', idempotencyKey: key() }));
    feed(t, [sale('kw-c', '2026-03-05', a)]);
    const m = { columns: { day: 'Tag', amount: 'Betrag' }, wholeDays: true, kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
    must(setSettlementTableMapping(t.ctx, { ...SRC, mapping: m, headers: ['Tag', 'Betrag'], idempotencyKey: key() }));
    const content = `Tag,Betrag\n2026-03-05,${cents(b)}\n`;
    const file = () => must(importSettlement(t.ctx, { settlement: must(settlementFromTable(t.ctx, { ...SRC, content })).settlement, idempotencyKey: key() }));
    assert.deepEqual(reasons(file()), ['reading_waits']);
    must(state(t, { reading: theTable(t), answer: 'beside' }));
    assert.equal(booked(t).gross, a + b);
    file();
    assert.equal(booked(t).gross, a + b, 'the same day again books nothing');
  }
});

test('(14d) one payout in both readings: one proposal, of the reading that counts', () => {
  const t = book('breakdown');
  feed(t, [sale('kw-d', '2037-08-01', 2000, { payoutId: 'po-d' }), payout('po-d', '2037-08-03', 2000)]);
  const m = mapping('Beleg', { columns: { day: 'Tag', amount: 'Betrag', id: 'Beleg', kind: 'Bestellung' }, kindMap: { Verkauf: 'sale', Auszahlung: 'bank_payout' } });
  table(t, [['T-1', '2037-08-01', 2000, 'Verkauf'], ['T-2', '2037-08-03', -2000, 'Auszahlung']], m);
  const line = importLines(t, { statementId: 'ZF-08', from: '2037-08-01', to: '2037-08-31', entries: [{ ref: 'L', amountMinor: 2000, cd: 'CRDT', name: 'Zahlfix', ustrd: 'Auszahlung', date: '2037-08-04' }] }).lines.L;
  const proposal = () => must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === line).proposal;
  assert.equal(proposal().target.settlement?.payoutEventId, 'po-d', JSON.stringify(proposal()));
  must(bookBankLine(t.ctx, { bankTxnId: line, target: proposal().target, idempotencyKey: key() }));
  assert.deepEqual([booked(t).gross, balanceOf(t.store, t.workspaceId, '1095')], [2000, 0]);
});

test('(14e) a waiting row that is restated before the answer is booked once, as it stands last', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, [['B-9', '2037-08-02', 10000]]);
  table(t, [['B-9', '2037-08-02', 9000]]);
  assert.equal(viewOf(t, theTable(t)).waiting.events, 1);
  must(state(t, { reading: theTable(t), answer: 'days', from: '2037-08-01' }));
  assert.equal(booked(t, '2037-08-01').gross, 9000);
});

test('(14f) a test payment in the file and a real sale in the feed under one id: the feed keeps its sale, and an answer reaches the event it names', () => {
  const t = book();
  feed(t, [sale('1001', '2037-07-03', 10810, { chargeId: 'ch_1' })]);
  const file = doc([{ ...sale('1001', '2037-08-03', 5405, { chargeId: 'ch_2', test: true, tableIdRecipe: 'a1', tableReading: 'a1' }) }, { id: '1001:fee', kind: 'processing_fee', day: '2037-08-03', currency: 'CHF', amount: '-1.00', net: '-1.00', vat: null, refs: { chargeId: 'ch_2', tableIdRecipe: 'a1', tableReading: 'a1' } }]);
  const read = must(importSettlement(t.ctx, { settlement: file, idempotencyKey: key() }));
  assert.deepEqual(read.events.map((e) => [e.reason, e.sourceId]), [['reading_waits', '1001'], ['reading_waits', '1001:fee']]);
  const [saleId, feeId] = read.events.map((e) => e.id);
  assert.equal(feeId, `${saleId}:fee`, 'the fee keeps its sale');
  assert.deepEqual(reasons(feed(t, [sale('1001', '2037-07-03', 10810, { chargeId: 'ch_1' })])), ['already_imported']);
  must(setSettlementEventIgnored(t.ctx, { ...SRC, eventId: feeId, ignored: true, idempotencyKey: key() }));
  const said = must(state(t, { reading: theTable(t), answer: 'beside' }));
  assert.equal(said.booked, 0, 'the test sale is skipped, its fee ignored');
  assert.equal(booked(t).gross, 10810);
});

test('(14) the review shows what waits and what stands outside as what it is, and its totals are the books', () => {
  const t = book();
  feed(t, JULY_FEED);
  const settlement = must(settlementFromTable(t.ctx, { ...SRC, content: csv([...JULY, ...AUGUST]), mapping: mapping() })).settlement;
  const review = () => must(settlementReview(t.ctx, { ...SRC, settlement, from: '2037-07-01', to: '2037-09-30' }));
  const first = review();
  const waiting = first.rows.filter((r) => r.reason === 'reading_waits');
  assert.deepEqual([waiting.length, waiting.some((r) => r.toggleable), waiting.some((r) => r.status === 'booked')], [4, false, false]);
  assert.equal(first.totals.turnoverNetMinor, booked(t).net);
  must(importSettlement(t.ctx, { settlement, idempotencyKey: key() }));
  must(state(t, { reading: theTable(t), answer: 'days', from: '2037-08-01' }));
  const then = review();
  assert.deepEqual([then.totals.turnoverNetMinor, then.rows.filter((r) => r.reason === 'reading_outside').length], [booked(t).net, 2]);
  assert.equal(then.totals.notBooked.events, 0);
});

test('(findings) before filing: a reading that waits, two readings on the same days of an older book, and nothing once it is answered', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, JULY);
  const found = () => (settlementVatFindings(t.ctx, '2037-07-01', '2037-09-30')?.readings ?? []).map((f) => [f.what, f.events, f.amountMinor, f.days]);
  assert.deepEqual(found(), [['waiting', 2, 32430, 2]]);
  must(state(t, { reading: theTable(t), answer: 'never' }));
  assert.deepEqual(found(), []);

  const both = book();
  must(settingsSet(both.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'Test', idempotencyKey: key() }));
  feed(both, JULY_FEED);
  assert.equal(table(both, JULY).booked, 2, '(26) with book each is booked, as before');
  const named = settlementVatFindings(both.ctx, '2037-07-01', '2037-09-30').readings;
  assert.deepEqual(named.map((f) => [f.what, f.readings.length, f.events]), [['both_booked', 2, 4]]);
  must(state(both, { reading: theTable(both), answer: 'beside' }));
  assert.deepEqual(settlementVatFindings(both.ctx, '2037-07-01', '2037-09-30')?.readings ?? [], []);
});

test('[INVARIANT] (27) each answer twice under one key acts once; another company, day or reading is refused and changes nothing', () => {
  const t = book();
  const b = secondWorkspace(t);
  feed(t, JULY_FEED);
  table(t, [...JULY, ...AUGUST]);
  const reading = theTable(t);
  const k = key();
  must(state(t, { reading, answer: 'days', from: '2037-08-01', idempotencyKey: k }));
  const after = count(t);
  must(state(t, { reading, answer: 'days', from: '2037-08-01', idempotencyKey: k }));
  assert.deepEqual(count(t), after);
  refused(state(t, { reading, answer: 'days', from: '2037-08-01' }, b.ctx), 'reading_unknown');
  refused(rowsOf(t, { reading, answer: 'seen' }, b.ctx), 'reading_unknown');
  assert.deepEqual(must(settlementReadings(b.ctx, {})).sources, []);
  refused(state(t, { reading: 'table:ffffffffffffffff', answer: 'beside' }), 'reading_unknown');
  refused(state(t, { reading, answer: 'days', from: '2037-02-30' }), 'invalid_input');
  refused(state(t, { reading, answer: 'days', from: '2037-08-02', to: '2037-08-01' }), 'invalid_input');
  assert.deepEqual(count(t), after);
  // What is on the books stands: the statement is not taken back under it.
  refused(state(t, { reading, answer: 'withdraw' }), 'reading_days_held');
  assert.equal(booked(t).gross, 48645);
});

test('(27) an agent proposes, a person decides: the draft names the same act, and a statement in between makes it stale', () => {
  const t = book();
  feed(t, JULY_FEED);
  table(t, AUGUST);
  const reading = theTable(t);
  const agentCtx = { ...t.ctx, actor: 'agent' };
  refused(state(t, { reading, answer: 'beside' }, agentCtx), 'person_decides');
  assert.equal(booked(t).gross, 32430);
  for (const verb of ['state_settlement_reading', 'answer_settlement_rows', 'settlement_readings']) assert.ok(getAction(verb), verb);
});

test('no answer names who paid', () => {
  const t = book();
  feed(t, JULY_FEED);
  const named = doc([{ ...sale('B-1', '2037-08-02', 5405, { tableIdRecipe: 'a1', tableReading: 'a1', counterpartyEmail: 'lena@example.test' }), counterparty: 'Lena Beispiel', description: 'Kundenzahlung Lena Beispiel' }]);
  must(importSettlement(t.ctx, { settlement: named, idempotencyKey: key() }));
  const reading = theTable(t);
  assert.doesNotMatch(JSON.stringify(readings(t, { reading, preview: { act: 'state_settlement_reading', reading, answer: 'beside' } })), /lena/i);
  must(state(t, { reading, answer: 'beside' }));
  const kept = t.store.db.prepare("SELECT counterparty, description FROM settlement_feed_event WHERE event_id = 'B-1'").get();
  assert.deepEqual(kept, { counterparty: 'Lena Beispiel', description: 'Kundenzahlung Lena Beispiel' }, 'what was read is what is booked');
});

test('a payout of 0.00 that both readings show is one Pendenz', () => {
  const t = book('breakdown');
  const zero = (id) => ({ ...payout(id, '2037-08-03', 0), refs: { payoutId: 'po-0' } });
  feed(t, [sale('kw-z', '2037-08-01', 2000, { payoutId: 'po-0' }), { id: 'kw-f', kind: 'third_party_payout', day: '2037-08-01', currency: 'CHF', amount: '-20.00', net: '-20.00', vat: null, refs: { payoutId: 'po-0' } }, zero('po-0')]);
  must(importSettlement(t.ctx, { settlement: doc([{ ...sale('T-z', '2037-08-01', 2000), refs: { payoutId: 'po-0', tableIdRecipe: 'a1', tableReading: 'a1' } }, { ...zero('T-0'), refs: { payoutId: 'po-0', tableIdRecipe: 'a1', tableReading: 'a1' } }]), idempotencyKey: key() }));
  const open = must(settlementOpenPayouts(t.ctx)).payouts;
  assert.equal(open.length, 1);
  must(bookSettlementPayout(t.ctx, { ...SRC, payoutEventId: open[0].payoutEventId, planSha256: open[0].plan.planSha256, idempotencyKey: key() }));
  assert.equal(booked(t).gross, 2000);
});

test('[INVARIANT] (28) random books of files, feeds, statements and answers: every event read is booked, waits or stands outside exactly once, and no day has two readings unless a person said so', () => {
  let seed = 20371223;
  const rnd = (k) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % k;
  };
  for (let round = 0; round < Number(process.env.TWO_READINGS_BOOKS ?? 60); round += 1) {
    const t = book();
    const read = new Map(); // reading|id → { day, amount }
    const byHand = new Set();
    let beside = false;
    const door = { producer: (events) => feed(t, events.map((e) => sale(e.id, e.day, e.amount))), a: null, b: null };
    const columns = { a: 'Beleg', b: 'Bestellung' };
    const save = (r) => must(setSettlementTableMapping(t.ctx, { ...SRC, mapping: mapping(columns[r]), headers: ['Tag', 'Betrag', 'Beleg', 'Bestellung', 'Auszahlung'], confirmIdChange: true, idempotencyKey: key() }));
    const names = {};
    for (const r of ['a', 'b']) {
      save(r);
      names[r] = tablesOf(t).find((x) => x.idColumns?.[0] === columns[r] && !Object.values(names).includes(x.reading)).reading;
      door[r] = (events) => {
        save(r);
        return table(t, events.map((e) => [e.id, e.day, e.amount]), mapping(columns[r]));
      };
    }
    const dayOf = (k) => `2037-08-${String(1 + k).padStart(2, '0')}`;
    for (let step = 0; step < 12; step += 1) {
      const r = ['producer', 'a', 'b'][rnd(3)];
      const reading = r === 'producer' ? 'producer' : names[r];
      const act = rnd(5);
      if (act < 3) {
        // The same few id texts in every reading, each with its own fixed day and amount per reading.
        const events = Array.from({ length: 1 + rnd(4) }, () => rnd(8)).filter((x, i, l) => l.indexOf(x) === i).map((x) => ({ id: `s${x}`, day: dayOf((x * 3 + (r === 'a' ? 1 : 0)) % 9), amount: 1081 * (1 + x) + (r === 'b' ? 7 : 0) }));
        door[r](events);
        for (const e of events) read.set(`${reading}|${e.id}`, e);
      } else if (act === 3) {
        const kind = ['days', 'beside', 'never', 'withdraw'][rnd(4)];
        const others = readings(t).sources[0].readings.map((x) => x.reading).filter((x) => x !== reading && readings(t).sources[0].readings.find((y) => y.reading === x).onBooks.events > 0);
        const s = state(t, { reading, answer: kind, ...(kind === 'days' ? { from: dayOf(rnd(9)), instead: others } : {}) });
        if (s.ok && kind === 'beside') beside = true;
      } else {
        const list = readings(t).sources[0].readings.some((x) => x.reading === reading) ? readings(t, { reading, state: 'outside' }).rows.list : [];
        if (list.length > 0 && rowsOf(t, { reading, answer: 'take_in', ids: [list[0].id] }).ok) byHand.add(`${reading}|${list[0].id}`);
      }
      // THE MODEL: what was read is on the books or in one of the lists, once.
      const s = readings(t).sources[0];
      const total = s.readings.reduce((sum, x) => sum + x.onBooks.amountMinor + x.waiting.amountMinor + x.outside.amountMinor, 0);
      const events = s.readings.reduce((sum, x) => sum + x.onBooks.events + x.waiting.events + x.outside.events, 0);
      assert.deepEqual([events, total], [read.size, [...read.values()].reduce((sum, e) => sum + e.amount, 0)], `book ${round}, step ${step}`);
      assert.equal(booked(t).gross, s.readings.reduce((sum, x) => sum + x.onBooks.amountMinor, 0), 'the journal carries exactly what is on the books');
      if (!beside && byHand.size === 0) {
        const perDay = t.store.db
          .prepare(
            `SELECT s.day, COUNT(DISTINCT COALESCE(json_extract(s.refs_json, '$.tableReading'), 'producer')) AS n FROM settlement_event s GROUP BY s.day HAVING n > 1`,
          )
          .all();
        assert.deepEqual(perDay, [], `book ${round}, step ${step}: a day has one reading`);
      }
    }
  }
});
