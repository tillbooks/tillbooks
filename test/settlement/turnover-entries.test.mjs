// turnover-2, the bookings behind a figure of the Umsatz page: `turnover_entries` (A42 section 16).
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, the customers, every id and amount is invented here.
//
// THE INVARIANT: whatever a person opens, the bookings listed add up to the figure they clicked, to the Rappen, and the
// figure itself is the Erfolgsrechnung's. A non-author confirms these bite (CLAUDE.md "The money path is unforgiving").

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, setSettlementTemplate, stateSettlementPair, turnoverSummary, turnoverEntries } from '../../dist/core/settlement/index.js';
import { computeIncomeStatement } from '../../dist/core/reports/statements.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { saveDraft } from '../../dist/core/ledger/draft.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, templateKinds, secondWorkspace, must, refused, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const ev = (id, kind, day, amount, net, vat, refs = {}) => ({
  id,
  kind,
  day,
  currency: 'CHF',
  amount,
  net,
  vat: vat === null ? null : { amount: vat, code: 'PRODUCER-CODE', rate: 8.1 },
  refs,
});
const docOf = (events) => ({ schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events });
const who = (name) => ({ counterpartyName: name, counterpartyEmail: `${name.split(' ')[0].toLowerCase()}@example.ch` });

const WINDOW = { from: '2026-07-01', to: '2026-09-30' };
const SOURCE = `settlement:${SYSTEM.toLowerCase()}:${PROCESSOR.toLowerCase()}`;

/** A quarter with every kind of row: sales, a refund, fees, a reversal, an invoice, manual sales, a payout, a draft. */
function quarterBook() {
  const t = settlementWorld();
  setTemplate(t);
  const report = must(
    importSettlement(t.ctx, {
      settlement: docOf([
        ev('q:s1', 'sale', '2026-07-03', '108.10', '100.00', '8.10', who('Anna Erfunden')),
        ev('q:s2', 'sale', '2026-08-12', '216.20', '200.00', '16.20', who('Bruno Beispiel')),
        ev('q:s3', 'sale', '2026-09-20', '54.05', '50.00', '4.05', who('Anna Erfunden')),
        ev('q:s4', 'sale', '2026-09-21', '11.11', '10.28', '0.83', who('Carla Muster')),
        ev('q:r1', 'refund', '2026-08-22', '-10.81', '-10.00', '-0.81', who('Bruno Beispiel')),
        ev('q:f1', 'processing_fee', '2026-07-03', '-3.24', '-3.00', '-0.24'),
        ev('q:f2', 'processing_fee', '2026-08-12', '-6.49', '-6.00', '-0.49'),
      ]),
      idempotencyKey: 'imp-q',
    }),
  );
  const entryOf = (id) => report.events.find((e) => e.id === id).entryId;
  const invoice = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 40000, key: 'inv-q' });
  const post = (date, key, debit, credit, minor) => must(postEntry(t.ctx, { date, source: 'manual', description: `Erfunden ${key}`, idempotencyKey: key, lines: [{ account: t.acc(debit), debit: minor }, { account: t.acc(credit), credit: minor }] }));
  post('2026-07-25', 'bar', '1020', '3200', 7500);
  post('2026-09-05', 'bar-2', '1020', '3200', 1);
  must(reverseEntry(t.ctx, { entryId: entryOf('q:s3'), date: '2026-09-26', reason: 'Storno (erfunden)', idempotencyKey: 'rev-q' }));
  post('2026-08-29', 'payout', '1020', '1095', 30000);
  must(saveDraft(t.ctx, { date: '2026-08-15', description: 'Entwurf (erfunden)', idempotencyKey: 'draft-q', lines: [{ account: t.acc('1020'), debit: 99900 }, { account: t.acc('3200'), credit: 99900 }] }));
  return { t, entryOf, invoice };
}

const summaryOf = (t, input = {}) => must(turnoverSummary(t.ctx, { ...WINDOW, ...input }));
const open = (t, input = {}) => must(turnoverEntries(t.ctx, { ...WINDOW, limit: 200, ...input }));
const sum = (res) => res.rows.reduce((a, r) => a + r.amountMinor, 0);

/** The rows add up to the total, the total is `minor`, and no booking is listed twice. */
function addsUpTo(res, minor, what) {
  assert.equal(sum(res), res.totalMinor, `${what}: the rows are the total`);
  assert.equal(res.totalMinor, minor, what);
  assert.equal(res.count, res.rows.length, what);
  assert.equal(new Set(res.rows.map((r) => r.entryId)).size, res.rows.length, `${what}: each booking once`);
}

test('[INVARIANT entries-equal-figure] the bookings of the turnover add up to it and to the Erfolgsrechnung', () => {
  const { t } = quarterBook();
  const s = summaryOf(t);
  const oracle = must(computeIncomeStatement(t.ctx, { periodStart: WINDOW.from, periodEnd: WINDOW.to })).sections.find((x) => x.key === 'netto_erloese').subtotalMinor;
  // By hand: 100 + 200 + 50 + 10.28 - 10 - 50 (reversed) = 300.28; the invoice 400.00; by hand 75.00 and 0.01.
  assert.equal(oracle, 30028 + 40000 + 7501);
  addsUpTo(open(t), oracle, 'turnover');
  assert.equal(s.totals.turnoverNetMinor, oracle);
  assert.equal(open(t).count, s.totals.entries);
});

test('[INVARIANT entries-equal-figure] every month, source and customer opens exactly its own bookings', () => {
  const { t } = quarterBook();
  const s = summaryOf(t);
  const seen = { month: 0, source: 0, customer: 0 };
  for (const m of s.byMonth) {
    const res = open(t, { month: m.month });
    addsUpTo(res, m.turnoverNetMinor, m.month);
    assert.ok(res.rows.every((r) => r.date.startsWith(m.month)));
    seen.month += res.count;
  }
  for (const x of s.bySource) {
    const res = open(t, { source: x.key });
    addsUpTo(res, x.turnoverNetMinor, x.key);
    assert.ok(res.rows.every((r) => r.source === x.key));
    seen.source += res.count;
  }
  for (const c of s.byCustomer.top) {
    const res = open(t, { customer: c.key });
    addsUpTo(res, c.turnoverNetMinor, c.key);
    assert.ok(res.rows.every((r) => r.customer.key === c.key));
    seen.customer += res.count;
  }
  const rest = open(t, { customer: 'rest' });
  addsUpTo(rest, s.byCustomer.rest.turnoverNetMinor, 'rest');
  seen.customer += rest.count;
  // Nothing falls between two parts and nothing is in two of them.
  assert.deepEqual(seen, { month: s.totals.entries, source: s.totals.entries, customer: s.totals.entries });
});

test('[INVARIANT entries-equal-figure] the rest follows the same top as the summary, whatever it is', () => {
  const { t } = quarterBook();
  for (const top of [0, 1, 2, 3, 50]) {
    const s = summaryOf(t, { top });
    const rest = open(t, { customer: 'rest', top });
    addsUpTo(rest, s.byCustomer.rest.turnoverNetMinor, `rest at top ${top}`);
    for (const c of s.byCustomer.top) assert.ok(!rest.rows.some((r) => r.customer?.key === c.key), `${c.key} is named, so not in the rest`);
  }
});

test('[INVARIANT entries-equal-figure] MWST, fees, sales and payouts open their own bookings', () => {
  const { t, entryOf } = quarterBook();
  const { totals } = summaryOf(t);
  addsUpTo(open(t, { figure: 'output_vat' }), totals.outputVat.amountMinor, 'output VAT');
  assert.equal(totals.outputVat.amountMinor, 810 + 1620 + 405 + 83 - 81 - 405);
  addsUpTo(open(t, { figure: 'fee_input_vat' }), totals.feeInputVat.amountMinor, 'fee input VAT');
  assert.equal(totals.feeInputVat.amountMinor, 24 + 49);
  const sales = open(t, { figure: 'sales' });
  addsUpTo(sales, totals.sales.netMinor, 'sales');
  assert.equal(sales.count, totals.sales.count);
  assert.ok(!sales.rows.some((r) => r.entryId === entryOf('q:s3')), 'a reversed sale is no sale');
  addsUpTo(open(t, { figure: 'payouts' }), totals.payouts.amountMinor, 'payouts');
  assert.equal(totals.payouts.amountMinor, 30000);
});

test('previousByMonth: the months of the compare window add up to the previous turnover', () => {
  const { t } = quarterBook();
  const now = summaryOf(t);
  const s = must(turnoverSummary(t.ctx, { from: '2026-10-01', to: '2026-12-31' }));
  assert.deepEqual(s.previousByMonth, now.byMonth.map(({ month, turnoverNetMinor }) => ({ month, turnoverNetMinor })));
  assert.equal(s.previousByMonth.reduce((a, m) => a + m.turnoverNetMinor, 0), s.previous.turnoverNetMinor);
  assert.equal(must(turnoverSummary(t.ctx, { ...WINDOW, compare: 'none' })).previousByMonth, null);
});

test('a row names its document, its reversal and its text; the newest comes first', () => {
  const { t, entryOf } = quarterBook();
  const { rows } = open(t);
  assert.deepEqual(rows.map((r) => r.date), rows.map((r) => r.date).sort().reverse());
  const bill = open(t, { source: 'invoices' }).rows;
  assert.equal(bill.length, 1);
  assert.equal(bill[0].document.type, 'invoice');
  assert.ok(bill[0].document.number.length > 0);
  assert.equal(rows.find((r) => r.reversesEntryId !== null).reversesEntryId, entryOf('q:s3'));
  assert.equal(rows.find((r) => r.date === '2026-07-25').text, 'Erfunden bar');
  assert.equal(rows.find((r) => r.date === '2026-07-25').document, null);
  assert.ok(open(t, { source: SOURCE }).rows.every((r) => r.sourceKind === 'settlement'));
});

test('pages: the count and the total cover every booking, the pages together are the whole', () => {
  const { t } = quarterBook();
  const all = open(t);
  const paged = [];
  for (let offset = 0; offset < all.count; offset += 3) {
    const page = open(t, { limit: 3, offset });
    assert.equal(page.count, all.count);
    assert.equal(page.totalMinor, all.totalMinor);
    paged.push(...page.rows);
  }
  assert.deepEqual(paged, all.rows);
});

test('[INVARIANT tenant] another workspace opens its own bookings only, and never a neighbour key', () => {
  const { t } = quarterBook();
  const before = open(t);
  const b = secondWorkspace(t);
  must(createAccount(b.ctx, { number: '1095', name: 'Durchlaufkonto Nachbar', type: 'asset', idempotencyKey: 'b-1095' }));
  must(createAccount(b.ctx, { number: '6940', name: 'Gebühren Nachbar', type: 'expense', idempotencyKey: 'b-6940' }));
  setTemplate(t, b.ctx, b.acc, 'tpl-b');
  must(importSettlement(b.ctx, { settlement: docOf([ev('q:s1', 'sale', '2026-07-03', '1081.00', '1000.00', '81.00', who('Nora Nachbar'))]), idempotencyKey: 'imp-b' }));
  assert.deepEqual(open(t), before);
  const own = must(turnoverEntries(b.ctx, WINDOW));
  assert.equal(own.count, 1);
  assert.equal(own.totalMinor, 100000);
  const contact = open(t, { source: 'invoices' }).rows[0].customer.key;
  assert.equal(must(turnoverEntries(b.ctx, { ...WINDOW, customer: contact })).count, 0);
});

test('a governed seat reads the same amounts with the payer and the booking text masked', () => {
  const { t } = quarterBook();
  const agent = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  const res = must(turnoverEntries(agent, { ...WINDOW, source: SOURCE }));
  assert.equal(res.totalMinor, open(t, { source: SOURCE }).totalMinor);
  const masked = res.rows.filter((r) => r.customer !== null);
  assert.ok(masked.length > 0);
  assert.ok(masked.every((r) => r.customer.masked && r.customer.name === null && r.text === null));
  assert.doesNotMatch(JSON.stringify(res), /Erfunden|Beispiel|Muster|example\.ch/i);
});

test('the producer\'s own text is a payer\'s name too: a governed seat never reads it, recognised or not', () => {
  const { t } = quarterBook();
  must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'test world', idempotencyKey: 'payer-in-text' }));
  must(
    importSettlement(t.ctx, {
      settlement: docOf([
        { ...ev('q:t1', 'sale', '2026-09-22', '108.10', '100.00', '8.10', who('Heidi Geheim')), counterparty: 'Heidi Geheim', description: 'Kauf' },
        { ...ev('q:t2', 'sale', '2026-09-23', '108.10', '100.00', '8.10'), description: 'Zahlung von Heidi Geheim' },
      ]),
      idempotencyKey: 'imp-text',
    }),
  );
  const named = (res) => res.rows.filter((r) => /Heidi Geheim/.test(r.text ?? '')).length;
  assert.equal(named(open(t, { month: '2026-09' })), 2, 'the owner reads both texts');
  const agent = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  const res = must(turnoverEntries(agent, { ...WINDOW, limit: 200 }));
  assert.doesNotMatch(JSON.stringify(res), /Heidi|Geheim/);
  assert.ok(res.rows.filter((r) => r.sourceKind === 'settlement').every((r) => r.text === null));
  assert.ok(res.rows.some((r) => r.sourceKind === 'other' && r.text !== null), 'a manual booking keeps its text');
});

test('two platforms are two sources: each opens its own bookings only', () => {
  const { t } = quarterBook();
  must(setSettlementTemplate(t.ctx, { system: 'Zweitwerk', processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds(t), idempotencyKey: 'tpl-z' }));
  // A43 §2c: the second platform has sales of its own.
  must(stateSettlementPair(t.ctx, { system: 'Zweitwerk', processor: PROCESSOR, answer: 'own', others: [{ system: SYSTEM, processor: PROCESSOR }], idempotencyKey: 'own-z' }));
  const events = [ev('z:s1', 'sale', '2026-09-24', '21.62', '20.00', '1.62', who('Dario Fiktiv'))];
  must(importSettlement(t.ctx, { settlement: { ...docOf(events), source: { system: 'Zweitwerk', processor: PROCESSOR } }, idempotencyKey: 'imp-z' }));
  const sources = summaryOf(t).bySource.filter((s) => s.kind === 'settlement');
  assert.equal(sources.length, 2);
  for (const s of sources) addsUpTo(open(t, { source: s.key }), s.turnoverNetMinor, s.key);
});

test('it needs the right to read the books, refuses what it cannot read, and writes nothing', () => {
  const { t } = quarterBook();
  const denied = { ...t.ctx, capabilities: { assert: (c) => (c === 'read_books' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } };
  refused(turnoverEntries(denied, WINDOW), 'permission_denied');
  for (const bad of [{ to: undefined }, { to: '2026-06-30' }, { figure: 'profit' }, { month: '2026-13' }, { source: '' }, { customer: 7 }, { top: 99 }, { limit: 201 }, { offset: -1 }]) {
    refused(turnoverEntries(t.ctx, { ...WINDOW, ...bad }), 'invalid_input');
  }
  const rows = () => t.store.db.prepare('SELECT (SELECT count(*) FROM journal_entry) AS e, (SELECT count(*) FROM audit_log) AS a').get();
  const before = rows();
  open(t);
  assert.deepEqual(rows(), before);
  assert.equal(getAction('turnover_entries').kind, 'read');
  const viaRest = handleRest('turnover_entries', { workspaceId: t.workspaceId, ...WINDOW, limit: 200 }, t.deps);
  assert.equal(viaRest.status, 200, JSON.stringify(viaRest.body));
  assert.deepEqual(viaRest.body.rows, open(t).rows);
});

test('under Saldo there is no fee input VAT to open', () => {
  const { t } = quarterBook();
  t.store.db.prepare("UPDATE workspace SET vat_method = 'saldo' WHERE id = ?").run(t.workspaceId);
  assert.equal(summaryOf(t).totals.feeInputVat, null);
  refused(turnoverEntries(t.ctx, { ...WINDOW, figure: 'fee_input_vat' }), 'invalid_input');
});

test('a reader who may not read contacts gets no customer and no text of an invoice, and the same total', () => {
  const { t, invoice } = quarterBook();
  const noContacts = { assert: (capability) => (capability === 'read_master_data' ? { ok: false, error: 'permission_denied' } : { ok: true }) };
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user', clock: t.clock, ids: t.ids, capabilities: noContacts });
  const own = open(t, { source: 'invoices' });
  const seen = must(turnoverEntries(ctx, { ...WINDOW, limit: 200, source: 'invoices' }));
  assert.ok(invoice && own.rows.some((r) => r.text !== null && r.customer?.name), 'the owner reads the text and the customer');
  assert.equal(seen.totalMinor, own.totalMinor);
  assert.equal(seen.rows.length, own.rows.length);
  assert.ok(seen.rows.every((r) => r.text === null && r.customer.masked && r.customer.name === null));
});
