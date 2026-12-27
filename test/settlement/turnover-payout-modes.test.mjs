// A42 section 16, "a payout booked with its events" (23.12.2026): the Umsatz figures under every
// `settlement.book_with_bank_line`. SYNTHETIC BY CONSTRUCTION: platform, processor, people, ids and amounts are invented.
//
// THE INVARIANT: how a company books its payouts changes the entries, never the figures. The same settlement and the same
// bank lines give the same turnover, sales, VAT, sources, customers and payouts in all three ways.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, setSettlementTemplate, turnoverSummary, turnoverEntries, settlementPeriods, settlementOpenPayouts, bookSettlementPayout } from '../../dist/core/settlement/index.js';
import { turnoverChartData, turnoverEntriesOf } from '../../dist/core/settlement/turnoverBoard.js';
import { namesOfPayer } from '../../dist/core/settlement/turnover.js';
import { payoutEntriesOf } from '../../dist/core/settlement/payoutParts.js';
import { bookBankLine, listBankInbox, reopenBankLine } from '../../dist/core/banking/index.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { computeIncomeStatement } from '../../dist/core/reports/statements.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, templateKinds, secondWorkspace, must, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const MODES = ['breakdown', 'members_via_clearing', 'transfer_only'];
const BOOKED_WITH_LINE = ['breakdown', 'members_via_clearing'];
const HALF = { from: '2026-04-01', to: '2026-09-30' };
const Q3 = { from: '2026-07-01', to: '2026-09-30' };
const SOURCE = `settlement:${SYSTEM.toLowerCase()}:${PROCESSOR.toLowerCase()}`;
const LENA = { counterpartyName: 'Lena Beispiel', counterpartyEmail: 'lena@example.ch' };
const MAX = { counterpartyName: 'Max Erfunden', counterpartyEmail: 'max@example.ch' };

const ev = (id, kind, day, amount, net, vat, refs = {}) => ({ id, kind, day, currency: 'CHF', amount, net, vat: vat === null ? null : { amount: vat, code: 'PRODUCER-CODE', rate: 8.1 }, refs });
const EVENTS = [
  ev('s0', 'sale', '2026-06-29', '108.10', '100.00', '8.10', { payoutId: 'po1', ...MAX }),
  ev('s1', 'sale', '2026-07-30', '108.10', '100.00', '8.10', { payoutId: 'po1', ...LENA }),
  ev('s2', 'sale', '2026-08-03', '216.20', '200.00', '16.20', { payoutId: 'po1', ...MAX }),
  ev('f1', 'processing_fee', '2026-07-30', '-3.24', '-3.00', '-0.24', { payoutId: 'po1' }),
  ev('f2', 'processing_fee', '2026-08-03', '-6.49', '-6.00', '-0.49', { payoutId: 'po1' }),
  ev('r1', 'refund', '2026-08-05', '-10.81', '-10.00', '-0.81', { payoutId: 'po1', ...LENA }),
  ev('t1', 'third_party_payout', '2026-08-05', '-86.48', '-80.00', '-6.48', { payoutId: 'po1' }),
  ev('po1', 'bank_payout', '2026-08-10', '-325.38', '-325.38', null, { payoutId: 'po1' }),
  ev('s3', 'sale', '2026-09-10', '54.05', '50.00', '4.05', { payoutId: 'po2', ...LENA }),
  ev('f3', 'service_fee', '2026-09-10', '-1.08', '-1.00', '-0.08', { payoutId: 'po2' }),
  ev('po2', 'bank_payout', '2026-09-21', '-52.97', '-52.97', null, { payoutId: 'po2' }),
];
const fileOf = (events) => ({ schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events });

/** The settlement above and its two bank lines, booked the way `mode` books them. */
function book(mode, { overrides, events = EVENTS, templates = setTemplate } = {}) {
  const t = settlementWorld({ payoutBooking: mode });
  templates(t);
  must(importSettlement(t.ctx, { settlement: fileOf(events), idempotencyKey: 'imp' }));
  const { lines } = importLines(t, {
    statementId: 'ST',
    from: '2026-08-01',
    to: '2026-09-30',
    entries: [
      { ref: 'po1', amountMinor: 32538, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po1', date: '2026-08-11' },
      { ref: 'po2', amountMinor: 5297, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po2', date: '2026-09-22' },
    ],
  });
  const booked = {};
  for (const [ref, amountMinor] of [['po1', 32538], ['po2', 5297]]) {
    let target = { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor }] };
    if (mode !== 'transfer_only') {
      target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines[ref]).proposal.target;
      if (ref === 'po1' && overrides !== undefined) target = { ...target, settlement: { ...target.settlement, overrides: overrides(t, target.legs) } };
    }
    booked[ref] = must(bookBankLine(t.ctx, { bankTxnId: lines[ref], target, idempotencyKey: `book-${ref}` }));
  }
  return { t, booked, lines };
}

const summary = (ctx, input = HALF) => must(turnoverSummary(ctx, input));
const list = (ctx, input) => must(turnoverEntries(ctx, { ...HALF, limit: 200, ...input }));
const byKey = (rows) => Object.fromEntries(rows.map((r) => [r.key, [r.turnoverNetMinor, r.salesCount]]));

for (const mode of MODES) {
  test(`[INVARIANT same-figures] ${mode}: turnover, sales, VAT, source, customers and payouts are the settlement's`, () => {
    const { t } = book(mode);
    const s = summary(t.ctx);
    const { entries: _entries, ...figures } = s.totals;
    assert.deepEqual(figures, {
      turnoverNetMinor: 44000,
      settlementTurnoverMinor: 44000,
      outputVat: { amountMinor: 3564, formLines: ['303'] },
      feeInputVat: { amountMinor: 81, formLines: ['400'] },
      sales: { count: 4, netMinor: 45000, averageMinor: 11250 },
      reductionsMinor: -1000,
      payouts: { count: 2, amountMinor: 37835 },
    });
    assert.deepEqual(byKey(s.bySource), { [SOURCE]: [44000, 4] });
    assert.deepEqual(byKey(s.byCustomer.top), { 'payer:max@example.ch': [30000, 2], 'payer:lena@example.ch': [14000, 2] });
    const statement = must(computeIncomeStatement(t.ctx, { periodStart: HALF.from, periodEnd: HALF.to }));
    assert.equal(statement.sections.find((x) => x.key === 'netto_erloese').lines.reduce((x, l) => x + l.amountMinor, 0), 44000, 'the Erfolgsrechnung');
  });

  test(`[INVARIANT rows-equal-figure] ${mode}: every figure opens rows that add up to it, one per event`, () => {
    const { t } = book(mode);
    const s = summary(t.ctx);
    const total = { turnover: s.totals.turnoverNetMinor, output_vat: s.totals.outputVat.amountMinor, fee_input_vat: s.totals.feeInputVat.amountMinor, sales: s.totals.sales.netMinor, payouts: s.totals.payouts.amountMinor };
    const count = { turnover: 5, output_vat: 5, fee_input_vat: 3, sales: 4, payouts: 2 };
    for (const [figure, minor] of Object.entries(total)) {
      const res = list(t.ctx, { figure });
      assert.equal(res.totalMinor, minor, figure);
      assert.equal(res.rows.reduce((x, r) => x + r.amountMinor, 0), minor, figure);
      assert.equal(res.count, count[figure], figure);
      assert.equal(new Set(res.rows.map((r) => `${r.entryId}#${r.part}`)).size, res.rows.length, `${figure}: no row twice`);
      const measure = { turnover: 'turnover', sales: 'sales', payouts: 'payouts' }[figure];
      if (measure === undefined) continue;
      // The board: the chart's total and the rows behind it.
      const chart = { id: 'x', measure, groupBy: 'source', type: 'table' };
      const data = must(turnoverChartData(t.ctx, { chart, ...HALF }));
      assert.equal(data.total, figure === 'sales' ? 4 : minor, `${figure}: the chart`);
      const behind = must(turnoverEntriesOf(t.ctx, { chart, ...HALF, limit: 200 }));
      assert.equal(behind.count, count[figure], `${figure}: the rows of the chart`);
      assert.equal(behind.totalMinor, minor, figure);
      assert.deepEqual(data.categories.map((c) => c.key), [SOURCE], `${figure}: the source is named`);
    }
    assert.equal(list(t.ctx, { customer: 'payer:lena@example.ch' }).totalMinor, 14000);
    assert.equal(list(t.ctx, { source: SOURCE }).totalMinor, 44000);
  });

  test(`${mode}: a month's customers and the period before read the same way`, () => {
    const { t } = book(mode);
    const s = summary(t.ctx, { ...Q3, compare: 'previous_period' });
    assert.deepEqual([s.totals.turnoverNetMinor, s.totals.sales.count, s.totals.outputVat.amountMinor], [34000, 3, 2754], 'the sale of June stays in its quarter');
    assert.deepEqual(s.totals.payouts, { count: 2, amountMinor: 37835 }, 'the June part moves the clearing account and is no payout');
    assert.deepEqual([s.previous.turnoverNetMinor, s.previous.sales.count, s.previous.outputVat.amountMinor], [10000, 1, 810]);
    assert.deepEqual(s.previous.payouts, { count: 0, amountMinor: 0 });
  });
}

for (const mode of BOOKED_WITH_LINE) {
  test(`${mode}: a reopened bank line takes everything back, and booked again it is the same`, () => {
    const { t, lines } = book(mode);
    const before = summary(t.ctx).totals;
    must(reopenBankLine(t.ctx, { bankTxnId: lines.po1, idempotencyKey: 'reopen' }));
    const { entries: _entries, reductionsMinor: _reductions, ...rest } = summary(t.ctx).totals;
    assert.deepEqual(rest, {
      turnoverNetMinor: 5000,
      settlementTurnoverMinor: 5000,
      outputVat: { amountMinor: 405, formLines: ['303'] },
      feeInputVat: { amountMinor: 8, formLines: ['400'] },
      sales: { count: 1, netMinor: 5000, averageMinor: 5000 },
      payouts: { count: 1, amountMinor: 5297 },
    });
    assert.deepEqual(byKey(summary(t.ctx).bySource), { [SOURCE]: [5000, 1] });
    assert.equal(list(t.ctx, { figure: 'payouts' }).totalMinor, 5297);
    const target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines.po1).proposal.target;
    must(bookBankLine(t.ctx, { bankTxnId: lines.po1, target, idempotencyKey: 'again' }));
    const { entries: _again, reductionsMinor: _red, ...after } = summary(t.ctx).totals;
    const { entries: _first, reductionsMinor: _fred, ...first } = before;
    assert.deepEqual(after, first);
  });

  test(`${mode}: an agent reads the figures and no payer`, () => {
    const { t } = book(mode);
    const agent = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
    assert.deepEqual(summary(agent).totals, summary(t.ctx).totals);
    const chart = { id: 'x', measure: 'turnover', groupBy: 'customer', type: 'table' };
    for (const answer of [summary(agent), list(agent, {}), must(turnoverChartData(agent, { chart, ...HALF })), must(turnoverEntriesOf(agent, { chart, ...HALF }))]) {
      assert.doesNotMatch(JSON.stringify(answer), /Lena|Beispiel|Max|Erfunden|example\.ch/);
    }
    // The entries themselves: what the bank line booked carries the bank's words and the feed's ids, never a payer.
    const verb = (name, input) => must(getAction(name).run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' }, { workspaceId: t.workspaceId, ...input }));
    const entries = t.store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ?').all(t.workspaceId);
    for (const answer of [...entries.map((e) => verb('get_entry', { entryId: e.id })), verb('list_journal', { limit: 200, facts: true }), verb('export_journal', HALF)]) {
      assert.doesNotMatch(JSON.stringify(answer), /Lena|Beispiel|Max E|Erfunden|example\.ch/);
    }
  });

  test(`${mode} §H-TENANT: another company's marks and reads never meet this book`, () => {
    const { t, booked } = book(mode);
    const b = secondWorkspace(t);
    assert.deepEqual(payoutEntriesOf(b.ctx, HALF.from, HALF.to), []);
    assert.equal(summary(b.ctx).totals.payouts.count, 0);
    const before = summary(t.ctx);
    // A mark of the other company that names this book's entry, as a restored or repaired file could hold.
    t.store.db
      .prepare("INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id) VALUES ('fremd', ?, 'fremd', 'fremd', 's1', 'handled_outside', 0, '', 'user', '2026-08-11T00:00:00Z', ?)")
      .run(b.workspaceId, booked.po1.entryId);
    t.store.db
      .prepare("INSERT INTO settlement_event (id, workspace_id, source_system, source_processor, event_id, kind, day, currency, amount_minor, net_minor, entry_id, created_by, created_at) VALUES ('fremd', ?, 'fremd', 'fremd', 's1', 'sale', '2026-08-11', 'CHF', 1, 1, ?, 'user', '2026-08-11T00:00:00Z')")
      .run(b.workspaceId, booked.po1.entryId);
    assert.deepEqual(payoutEntriesOf(b.ctx, HALF.from, HALF.to), []);
    assert.deepEqual(summary(t.ctx), before);
  });
}

test('breakdown: a part on another account keeps its event, and the bank account may get another ledger account later', () => {
  const { t } = book('breakdown', { overrides: (w, legs) => [{ leg: legs.findIndex((l) => l.amountMinor === -649), accountId: w.acc('6570') }, { leg: legs.findIndex((l) => l.amountMinor === 21620), accountId: w.acc('3200') }] });
  const plain = summary(book('breakdown').t.ctx);
  assert.deepEqual(summary(t.ctx).totals, plain.totals);
  assert.deepEqual(list(t.ctx, { customer: 'payer:max@example.ch' }).rows.map((r) => [r.amountMinor, r.accounts[0].number]), [[20000, '3200'], [10000, '3400']]);
  const move = t.store.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE workspace_id = ?');
  move.run(t.acc('1000'), t.workspaceId);
  assert.deepEqual(summary(t.ctx).totals, plain.totals);
  move.run(t.acc('1020'), t.workspaceId);
});

test('breakdown: an event the feed corrected before the booking reads as it was booked, and one corrected after it too', () => {
  const was = EVENTS.map((e) => (e.id === 's1' ? { ...e, kind: 'other', amount: '1.00', net: '1.00', vat: null } : e));
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: fileOf(was), idempotencyKey: 'imp-0' }));
  must(importSettlement(t.ctx, { settlement: fileOf(EVENTS), idempotencyKey: 'imp-1' }));
  const { lines } = importLines(t, { statementId: 'ST', from: '2026-08-01', to: '2026-09-30', entries: [{ ref: 'po1', amountMinor: 32538, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung po1', date: '2026-08-11' }] });
  const target = must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines.po1).proposal.target;
  must(bookBankLine(t.ctx, { bankTxnId: lines.po1, target, idempotencyKey: 'b' }));
  const s = summary(t.ctx);
  assert.deepEqual([s.totals.sales.count, s.totals.outputVat.amountMinor], [3, 3159]);
  must(importSettlement(t.ctx, { settlement: fileOf(was), idempotencyKey: 'imp-2' }));
  assert.deepEqual(summary(t.ctx), s);
});

test('breakdown: a payout of 0.00 books its sales and is no payout', () => {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(
    importSettlement(t.ctx, {
      settlement: fileOf([
        ev('n1', 'sale', '2026-07-14', '108.10', '100.00', '8.10', { payoutId: 'po0', ...LENA }),
        ev('n2', 'third_party_payout', '2026-07-14', '-108.10', '-100.00', '-8.10', { payoutId: 'po0' }),
        ev('po0', 'bank_payout', '2026-07-15', '0.00', '0.00', null, { payoutId: 'po0' }),
      ]),
      idempotencyKey: 'imp',
    }),
  );
  const open = must(settlementOpenPayouts(t.ctx)).payouts[0];
  must(bookSettlementPayout(t.ctx, { system: SYSTEM, processor: PROCESSOR, payoutEventId: 'po0', planSha256: open.plan.planSha256, idempotencyKey: 'zero' }));
  const s = summary(t.ctx);
  assert.deepEqual([s.totals.turnoverNetMinor, s.totals.sales.count, s.totals.outputVat.amountMinor, s.totals.payouts.count], [10000, 1, 810, 0]);
  // Taken back in the next quarter: the sale stands in its own, and leaves with its source and its VAT in the next.
  must(reverseEntry(t.ctx, { entryId: list(t.ctx, {}).rows[0].entryId, date: '2026-10-02', reason: 'erfunden', idempotencyKey: 'rev' }));
  assert.deepEqual(summary(t.ctx).totals, s.totals);
  const later = summary(t.ctx, { from: '2026-10-01', to: '2026-10-31' });
  assert.deepEqual([later.totals.turnoverNetMinor, later.totals.sales.count, later.totals.outputVat.amountMinor, later.totals.payouts.count], [-10000, 0, -810, 0]);
  assert.deepEqual(byKey(later.bySource), { [SOURCE]: [-10000, 0] });
  assert.deepEqual(byKey(later.byCustomer.top), { 'payer:lena@example.ch': [-10000, 0] });
  assert.equal(summary(t.ctx, { from: '2026-04-01', to: '2026-10-31' }).totals.sales.count, 0);
  // The reversal taken back too (A-B-C): the sale stands once, in its own quarter, and is no new sale where C stands.
  const b = list(t.ctx, { from: '2026-10-01', to: '2026-10-31' }).rows[0].entryId;
  must(reverseEntry(t.ctx, { entryId: b, date: '2026-11-02', reason: 'erfunden', idempotencyKey: 'rev-2' }));
  const whole = summary(t.ctx, { from: '2026-04-01', to: '2026-12-31' });
  assert.deepEqual([whole.totals.turnoverNetMinor, whole.totals.sales, whole.totals.outputVat.amountMinor], [10000, { count: 1, netMinor: 10000, averageMinor: 10000 }, 810]);
  assert.deepEqual(byKey(whole.bySource), { [SOURCE]: [10000, 1] });
  const november = summary(t.ctx, { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual([november.totals.turnoverNetMinor, november.totals.sales.count, november.totals.outputVat.amountMinor], [10000, 0, 810]);
  assert.equal(list(t.ctx, { from: '2026-04-01', to: '2026-12-31', figure: 'sales' }).count, 1);
});

for (const mode of MODES) {
  test(`${mode}: a payer the document names in counterparty alone is the customer, and hidden from an agent`, () => {
    const events = EVENTS.map((e) => ('counterpartyName' in e.refs ? { ...e, counterparty: e.refs.counterpartyName, refs: { payoutId: e.refs.payoutId } } : e));
    const { t } = book(mode, { events });
    assert.deepEqual(byKey(summary(t.ctx).byCustomer.top), { 'payer:max erfunden': [30000, 2], 'payer:lena beispiel': [14000, 2] });
    assert.equal(list(t.ctx, { customer: 'payer:lena beispiel' }).totalMinor, 14000);
    const mailed = book(mode, { events: EVENTS.map((e) => ('counterpartyName' in e.refs ? { ...e, counterparty: e.refs.counterpartyName, refs: { payoutId: e.refs.payoutId, counterpartyEmail: e.refs.counterpartyEmail } } : e)) }).t;
    assert.deepEqual([...namesOfPayer(mailed.ctx, 'payer:lena@example.ch')], ['lena beispiel']);
    const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
    const reads = [['turnover_summary', HALF], ['turnover_entries', { ...HALF, limit: 200 }], ['turnover_chart_data', { ...HALF, chart: { id: 'x', measure: 'turnover', groupBy: 'customer', type: 'table' } }], ['search_global', { q: 'sale' }], ['list_bank_inbox', { status: 'all' }], ['list_journal', { limit: 200, facts: true }]];
    for (const [verb, input] of reads) assert.doesNotMatch(JSON.stringify(must(getAction(verb).run(deps, { workspaceId: t.workspaceId, ...input }), verb)), /Lena|Beispiel|Max E|Erfunden/, verb);
  });
}

test('breakdown §H-TENANT: two companies with the same source and the same event ids read their own events', () => {
  const { t } = book('breakdown');
  const before = [summary(t.ctx), list(t.ctx, {})];
  const other = t.store.db.prepare("SELECT * FROM settlement_feed_event WHERE event_id = 's1'").get();
  const mark = t.store.db.prepare("SELECT * FROM settlement_event_override WHERE event_id = 's1'").get();
  const b = secondWorkspace(t);
  const put = (table, row) => t.store.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  const foreign = { ...other, id: 'fremd-1', workspace_id: b.workspaceId, kind: 'refund', refs_json: JSON.stringify({ counterpartyName: 'Fremde Person', counterpartyEmail: 'lena@example.ch' }), counterparty: 'Fremde Person' };
  put('settlement_feed_event', foreign);
  put('settlement_event_override', { ...mark, id: 'fremd-2', workspace_id: b.workspaceId });
  assert.deepEqual([summary(t.ctx), list(t.ctx, {})], before);
  assert.deepEqual([...namesOfPayer(t.ctx, 'payer:lena@example.ch')], ['lena beispiel']);
  assert.equal(summary(b.ctx).totals.turnoverNetMinor, 0);
});

test('breakdown: `entries` counts whole entries', () => {
  // Per payout one entry, and one for the sale of June's quarter.
  assert.equal(summary(book('breakdown').t.ctx).totals.entries, 3);
  assert.equal(summary(book('members_via_clearing').t.ctx).totals.entries, 5, 'four sales and a refund');
});

test('members_via_clearing: a source whose own members stand on the clearing account comes into question for its payouts', () => {
  const { t } = book('members_via_clearing', {
    // Kurswerk is moved onto 1095 only after the payouts, where Ladenwerk always was: on the payout's day the setting names
    // Ladenwerk alone, and only what was booked says that the money is as well Kurswerk's.
    templates: (w) => {
      const save = (ctx, system, account, key) => must(setSettlementTemplate(ctx, { system, processor: PROCESSOR, clearingAccountId: w.acc(account), kinds: templateKinds(w), idempotencyKey: key }));
      save(w.ctx, SYSTEM, '1000', 'k-1');
      save(w.ctx, 'Ladenwerk', '1095', 'l-1');
      save(w.at('2026-10-20T10:00:00.000Z'), SYSTEM, '1095', 'k-2');
    },
  });
  const data = must(turnoverChartData(t.ctx, { chart: { id: 'x', measure: 'payouts', groupBy: 'source', type: 'table' }, ...HALF }));
  assert.equal(data.total, 37835);
  assert.deepEqual(data.categories.map((c) => c.key), ['other'], 'two sources, so neither is named');
});

test('an entry whose amounts are not what the feed stated stays whole', () => {
  for (const change of ["UPDATE settlement_feed_event SET amount_minor = amount_minor + 1 WHERE event_id = 's2'", "DELETE FROM settlement_event_override WHERE event_id IN ('t1', 'f2', 'r1')"]) {
    const { t } = book('breakdown');
    for (const x of ['settlement_feed_event_no_update', 'settlement_event_override_no_delete']) t.store.db.exec(`DROP TRIGGER ${x}`);
    t.store.db.prepare(change).run();
    const s = summary(t.ctx);
    assert.deepEqual([s.totals.turnoverNetMinor, s.totals.payouts.amountMinor, s.totals.sales.count], [44000, 37835, 2], change);
  }
});

test('an entry whose lines are not the plan\'s keeps its sums and its source, and names no event', () => {
  const { t, booked } = book('breakdown');
  t.store.db.exec('DROP TRIGGER settlement_event_override_no_update');
  t.store.db.prepare("UPDATE settlement_event_override SET event_id = 'nie-gesehen' WHERE event_id = 's2'").run();
  const s = summary(t.ctx);
  assert.deepEqual([s.totals.turnoverNetMinor, s.totals.payouts.amountMinor, s.totals.sales.count], [44000, 37835, 2]);
  assert.deepEqual(byKey(s.bySource), { [SOURCE]: [44000, 2] });
  assert.equal(list(t.ctx, {}).rows.find((r) => r.entryId === booked.po1.entryId).eventKind, null);
});

test('an entry both the import and a mark name is counted once, as the import booked it', () => {
  const { t } = book('transfer_only');
  const before = summary(t.ctx);
  const rowsBefore = list(t.ctx, {});
  const entry = t.store.db.prepare("SELECT entry_id AS id FROM settlement_event WHERE event_id = 's2'").get().id;
  t.store.db
    .prepare("INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id) SELECT 'zweimal', workspace_id, source_system, source_processor, event_id, 'handled_outside', 0, '', 'user', '2026-08-11T00:00:00Z', entry_id FROM settlement_event WHERE entry_id = ?")
    .run(entry);
  assert.deepEqual(summary(t.ctx), before);
  assert.deepEqual(list(t.ctx, {}), rowsBefore);
});

for (const mode of MODES) {
  test(`${mode}: the period control counts what is booked, and a payer under two keys is named`, () => {
    const events = [...EVENTS, ev('s4', 'sale', '2026-09-10', '10.81', '10.00', '0.81', { payoutId: 'po2', counterpartyName: 'Lena Beispiel' }), ev('f4', 'service_fee', '2026-09-10', '-10.81', '-10.00', '-0.81', { payoutId: 'po2' })];
    const { t } = book(mode, { events });
    const quarter = must(settlementPeriods(t.ctx, { unit: 'quarter', around: '2026-08-15', before: 1, after: 0 })).periods;
    // The two payout events themselves are never booked by an import nor by a plan.
    assert.deepEqual(quarter.map((p) => [p.state, p.booked]), [['booked', 1], ['booked', 10]]);
    const chart = { id: 'x', measure: 'turnover', groupBy: 'month', type: 'bar', only: { customer: ['payer:lena@example.ch'] } };
    const note = must(turnoverChartData(t.ctx, { chart, ...HALF })).notes.find((n) => n.code === 'also_called');
    assert.deepEqual(note.others.map((o) => o.key), ['payer:lena beispiel']);
  });
}
