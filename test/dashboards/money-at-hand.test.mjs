// Walk 10 (Geld 10): «Reichweite», «Frei verfügbar» and «Tiefpunkt» start from ONE figure, the money at hand
// (`moneyAtHand`): the booked balance today of every ledger account behind a Bankkonto, a foreign-currency
// account at the base value the ledger holds (D186), each account named. Synthetic by construction: invented
// names and amounts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createBankAccount } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { dashboardOverview, dashboardSeries } from '../../dist/core/dashboards/index.js';
import { liquidityForecast, moneyAtHand, setPlannedFlow } from '../../dist/core/liquidity/index.js';
import { postEntry, reverseEntry, setOpeningBalances } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { chartData } from '../../dist/core/insights/data.js';
import { world, must, importLines, postedBill, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';

const RANGE = { from: '2026-07-01', to: '2026-07-31' };
const SCOPE = { scope: 'money_at_hand' };
const tilesOf = (t) => {
  const o = must(dashboardOverview(t.ctx, RANGE), 'overview');
  return (id) => o.tiles.find((x) => x.tile === id);
};
const post = (t, date, key, lines, fx = {}) => must(postEntry(t.ctx, { date, source: 'manual', idempotencyKey: key, lines, ...fx }), key);

/** CHF 8'000.00 and EUR 1'000.00 (booked at 0.95: CHF 950.00) in the books, CHF 5'000.00 on the statement. */
function scene() {
  const t = world();
  const eurLedger = must(createAccount(t.ctx, { number: '1025', name: 'Bank EUR', type: 'asset', idempotencyKey: 'acc-eur' }), '1025');
  const eurId = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1025'").get(t.workspaceId).id;
  assert.ok(eurLedger.ok);
  const eur = must(createBankAccount(t.ctx, { name: 'Eurokonto', iban: SAVINGS_IBAN, currency: 'EUR', ledgerAccountId: eurId, idempotencyKey: 'eur' }), 'eur').bankAccountId;
  post(t, '2026-06-01', 'chf', [{ account: t.bankId, debit: 800000 }, { account: t.acc('2800'), credit: 800000 }]);
  post(t, '2026-06-02', 'eur-in', [{ account: eurId, debit: 100000 }, { account: t.acc('2800'), credit: 100000 }], { currency: 'EUR', fxRate: '0.95' });
  post(t, '2026-06-10', 'rent', [{ account: t.acc('6000'), debit: 60000 }, { account: t.acc('2800'), credit: 60000 }]);
  importLines(t, { statementId: 'AH', openingMinor: 500000, to: '2026-07-18', entries: [] });
  return { t, eurId, eur };
}

/** A posted EUR bill of EUR 200.00 at 0.95 (CHF 190.00 on 2000), due inside the 30 days. */
function eurBill(t) {
  const vendorId = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Papeterie Rheinblick GmbH', idempotencyKey: 'v-eur' }), 'vendor').contact.id;
  const bill = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 20000, currency: 'EUR', fxRate: '0.95', expenseAccountId: t.acc('6500'), idempotencyKey: 'b-eur' }), 'bill');
  must(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: 'p-eur' }), 'post');
  return bill.vendorBillId;
}

test('[money] Reichweite, Frei verfügbar and Tiefpunkt start from the same money at hand, the EUR account at its book value', () => {
  const { t } = scene();
  const tile = tilesOf(t);
  const atHand = moneyAtHand(t.ctx, '2026-07-19');
  assert.equal(atHand.totalMinor, 895000, "8'000.00 plus the 950.00 the ledger holds for EUR 1'000.00");
  assert.equal(tile('bank_balance').valueRappen, 500000, 'the bank tile stays the statement');
  assert.equal(tile('runway').detail.bankMinor, 895000);
  assert.equal(tile('free_cash').detail.bankMinor, 895000);
  assert.equal(tile('low_point').detail.openingBalanceMinor, 895000);
  assert.equal(tile('low_point').valueRappen, 895000, 'nothing is due');
  for (const id of ['runway', 'free_cash', 'low_point']) assert.deepEqual(tile(id).detail.moneyAtHand, atHand, id);
  // The books begin on 1 June, so June is the one whole month: 600.00 a month, 14.9 months.
  assert.equal(tile('runway').detail.monthlyExpenseMinor, 60000);
  assert.deepEqual(tile('runway').valueQuantity, { value: 149, decimals: 1, unit: 'months' });
});

test('the answer names every account with its currency, its book value and its own balance', () => {
  const { t } = scene();
  const a = moneyAtHand(t.ctx, '2026-07-19');
  assert.equal(a.basis, 'books');
  assert.equal(a.asOf, '2026-07-19');
  assert.equal(a.currency, 'CHF');
  assert.equal(a.accountsRule, 'all_accounts');
  assert.deepEqual(
    a.accounts.map((x) => [x.ledgerAccountNumber, x.names, x.currency, x.foreign, x.bookMinor, x.ownCurrencyMinor]),
    [
      ['1020', ['Geschäftskonto'], 'CHF', false, 800000, 800000],
      ['1025', ['Eurokonto'], 'EUR', true, 95000, 100000],
    ],
  );
  assert.equal(a.accounts.reduce((n, x) => n + x.bookMinor, 0), a.totalMinor);
});

test('two Bankkonten on one ledger account count once and are both named; a posting after today does not count', () => {
  const { t } = scene();
  must(createBankAccount(t.ctx, { name: 'Zweitkonto', iban: 'CH4431999123000889012', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'second' }), 'second');
  post(t, '2026-07-25', 'later', [{ account: t.bankId, debit: 7000 }, { account: t.acc('2800'), credit: 7000 }]);
  const a = moneyAtHand(t.ctx, '2026-07-19');
  assert.equal(a.totalMinor, 895000);
  assert.deepEqual(a.accounts[0].names, ['Geschäftskonto', 'Zweitkonto']);
});

test('[money] the liquid-funds tile counts a ledger account two Bankkonten share once', () => {
  const { t } = scene();
  must(createBankAccount(t.ctx, { name: 'Zweitkonto', iban: 'CH4431999123000889012', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'second' }), 'second');
  const cash = tilesOf(t)('cash');
  assert.equal(cash.valueRappen, 895000);
  assert.deepEqual(cash.detail.accounts.map((a) => a.closingMinor).sort((x, y) => x - y), [0, 95000, 800000]);
});

test('[money] the low point counts the EUR bill it now also has the euros for, at the bill\'s own book value', () => {
  const { t } = scene();
  const id = eurBill(t);
  const low = tilesOf(t)('low_point');
  assert.equal(low.valueRappen, 895000 - 19000);
  const f = must(liquidityForecast(t.ctx, { horizonDays: 30, ...SCOPE }), 'forecast');
  assert.equal(f.lowest.balanceMinor, low.valueRappen, "the tile is its source's own answer");
  assert.equal(low.drill.params.scope, 'money_at_hand');
  const flow = f.flows.find((x) => x.ref === id);
  assert.equal(flow.amountMinor, -19000);
  assert.match(flow.provenance, /book_value/);
  assert.equal(f.excluded.some((x) => x.ref === id), false);
});

test('a foreign booking dated ahead moves the low point at its book value', () => {
  const { t, eurId } = scene();
  post(t, '2026-07-25', 'eur-out', [{ account: t.acc('2800'), debit: 40000 }, { account: eurId, credit: 40000 }], { currency: 'EUR', fxRate: '0.95' });
  assert.equal(tilesOf(t)('low_point').valueRappen, 895000 - 38000);
});

test('a planned EUR flow has no book value: it is named as not counted, never converted', () => {
  const { t } = scene();
  must(setPlannedFlow(t.ctx, { label: 'Messe', direction: 'out', amountMinor: 30000, currency: 'EUR', firstDate: '2026-07-28', recurrence: 'once', idempotencyKey: 'pf' }), 'planned');
  const low = tilesOf(t)('low_point');
  assert.equal(low.valueRappen, 895000);
  assert.equal(low.detail.foreignNotCounted, 1);
});

test('liquidity_forecast without the scope stays per currency (the payment plan is per account)', () => {
  const { t } = scene();
  const f = must(liquidityForecast(t.ctx, { horizonDays: 30 }), 'forecast');
  assert.equal(f.openingBalanceMinor, 800000);
  assert.equal(f.scope, 'currency');
  assert.deepEqual(liquidityForecast(t.ctx, { scope: 'alles' }).allowed, ['currency', 'money_at_hand']);
  assert.equal(liquidityForecast(t.ctx, { ...SCOPE, currency: 'EUR' }).error, 'invalid_input');
  assert.equal(liquidityForecast(t.ctx, { ...SCOPE, bankAccountIds: [t.bankAccountId] }).error, 'invalid_input');
  assert.equal(liquidityForecast(t.ctx, { ...SCOPE, planId: 'plan_x' }).error, 'invalid_input');
});

test('liquidity.money_at_hand = base_currency leaves the EUR account out of all three alike, and says so', () => {
  const { t } = scene();
  eurBill(t);
  must(settingsSet(t.ctx, { key: 'liquidity.money_at_hand', value: 'base_currency', idempotencyKey: 'set' }), 'setting');
  const tile = tilesOf(t);
  for (const id of ['runway', 'free_cash']) assert.equal(tile(id).detail.bankMinor, 800000, id);
  assert.equal(tile('low_point').detail.openingBalanceMinor, 800000);
  assert.equal(tile('low_point').valueRappen, 800000, 'no euros counted, so no euro bill either');
  assert.equal(tile('low_point').detail.foreignNotCounted, 0, 'the setting left it out, not a missing book value');
  const a = tile('runway').detail.moneyAtHand;
  assert.equal(a.accountsRule, 'base_currency');
  assert.deepEqual(a.leftOut.map((x) => [x.names, x.bookMinor]), [[['Eurokonto'], 95000]]);
});

test('[money] the planning page asks what «Tiefpunkt» asks, and gets its figure to the Rappen, under either setting', () => {
  for (const [rule, lowest] of [['all_accounts', 895000 - 19000], ['base_currency', 800000]]) {
    const { t } = scene();
    eurBill(t);
    must(settingsSet(t.ctx, { key: 'liquidity.money_at_hand', value: rule, idempotencyKey: 'rule' }), rule);
    const low = tilesOf(t)('low_point');
    // `forecastHref` opens the page on exactly these params (`PaymentPlanning.test.tsx` pins what it then sends).
    assert.deepEqual(low.drill.params, { workspaceId: t.workspaceId, horizonDays: 30, ...SCOPE });
    const page = must(liquidityForecast(t.ctx, { horizonDays: 30, ...SCOPE }), 'page');
    assert.equal(page.lowest.balanceMinor, low.valueRappen);
    assert.equal(page.lowest.date, low.detail.lowestDate);
    assert.equal(low.valueRappen, lowest, rule);
    assert.deepEqual(page.moneyAtHand, low.detail.moneyAtHand);
  }
});

test('[money] free cash says how much of the Kreditoren it deducts has no open bill behind it', () => {
  const { t } = scene();
  postedBill(t, { grossMinor: 50000, seed: 'k', vendorName: 'Druckerei Lindenhof AG' });
  post(t, '2026-01-01', 'carried', [{ account: t.acc('2800'), debit: 90000 }, { account: t.acc('2000'), credit: 90000 }]);
  const tile = tilesOf(t);
  const d = tile('free_cash').detail;
  assert.equal(d.payablesMinor, 140000, '2000 holds the bill and the carried balance');
  assert.equal(d.payablesOpenBillsMinor, tile('ap_aging').valueRappen, "the «Kreditoren offen» card's own figure");
  assert.equal(d.payablesOpenBillsMinor, 50000);
  assert.equal(d.payablesWithoutBillMinor, 90000);
});

test('the Insights liquidity chart starts from the same money', () => {
  const { t } = scene();
  const r = must(chartData(t.ctx, { measure: 'liquidity', mark: 'line', compare: 'none' }), 'chart');
  assert.equal(r.series[0].values[0], 895000);
});

test('dashboard_series answers the money at hand per month end, never past today', () => {
  const { t } = scene();
  const s = must(dashboardSeries(t.ctx, { from: '2026-05-01', to: '2026-07-31' }), 'series');
  assert.deepEqual(s.balances.map((b) => b.atHandMinor), [0, 895000, 895000]);
});

test('§H-TENANT: another workspace\'s accounts and postings never count', async () => {
  const { secondWorkspace } = await import('../banking/bank-inbox-support.mjs');
  const { t } = scene();
  const b = secondWorkspace(t);
  const mine = moneyAtHand(t.ctx, '2026-07-19');
  const theirs = moneyAtHand(b.ctx, '2026-07-19');
  assert.equal(mine.totalMinor, 895000);
  assert.equal(theirs.totalMinor, 0);
  assert.equal(theirs.accounts.some((x) => mine.accounts.some((y) => y.ledgerAccountId === x.ledgerAccountId)), false);
});

/** Two Bankkonten on 1020, CHF 14'000.00 in the books. */
function shared() {
  const t = world();
  const second = must(createBankAccount(t.ctx, { name: 'Sparkonto', iban: SAVINGS_IBAN, currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'second' }), 'second').bankAccountId;
  post(t, '2026-06-01', 'in', [{ account: t.bankId, debit: 1500000 }, { account: t.acc('2800'), credit: 1500000 }]);
  post(t, '2026-07-02', 'out', [{ account: t.acc('6500'), debit: 100000 }, { account: t.bankId, credit: 100000 }]);
  const row = (id) => tilesOf(t)('bank_balance').accounts.find((a) => a.bankAccountId === id);
  const chart = () => must(dashboardSeries(t.ctx, { from: '2026-07-01', to: '2026-07-31' }), 'series');
  return { t, second, row, chart, tile: (id) => tilesOf(t)(id) };
}

test('[money] «Auf der Bank» counts the books of a shared ledger account once, with a statement on none, one or both', () => {
  const s = shared();
  assert.equal(s.tile('bank_balance').valueRappen, 1400000);
  // Neither has a statement: the books know one sum, so one row carries it and the other says which.
  const [carrier] = s.tile('bank_balance').accounts;
  assert.deepEqual(s.tile('bank_balance').accounts.map((a) => [a.bookedMinor, a.reason, a.countedIn]), [[1400000, 'no_statement', null], [0, 'no_statement', carrier.bankAccountId]]);
  // One has a statement of 10'000.00: nobody knows how the books divide, so they stay one sum in one row.
  importLines(s.t, { statementId: 'A1', openingMinor: 1000000, to: '2026-07-18', entries: [] });
  assert.equal(s.tile('bank_balance').valueRappen, 1400000);
  assert.deepEqual(
    s.tile('bank_balance').accounts.map((a) => [a.bankMinor, a.bookedMinor, a.differenceMinor, a.reason, a.countedIn]),
    [[null, 1400000, null, 'partly_no_balance', null], [null, 0, null, 'partly_no_balance', carrier.bankAccountId]],
  );
  assert.equal(s.tile('bank_balance').accounts.reduce((n, a) => n + (a.bankMinor ?? a.bookedMinor), 0), 1400000, 'the rows add up to the figure');
  // Both have one: 10'000.00 and 4'300.00, so the ledger account misses 300.00, said once.
  importLines(s.t, { iban: SAVINGS_IBAN, statementId: 'B1', openingMinor: 430000, to: '2026-07-18', entries: [] }, { bankAccountId: s.second });
  assert.equal(s.tile('bank_balance').valueRappen, 1430000);
  const rows = s.tile('bank_balance').accounts;
  assert.equal(rows.reduce((n, a) => n + a.bookedMinor, 0), 1400000);
  assert.deepEqual(rows.map((a) => a.differenceMinor).sort((x, y) => x - y), [0, 30000]);
  for (const a of rows) assert.equal(a.bankMinor - a.bookedMinor - a.openMinor, a.differenceMinor, a.name);
});

test('[money] critic of Geld 10: one statement beside none never invents a balance for the other account', () => {
  const s = shared();
  // An open credit of 2'000.00 in the statement, and a payment booked after its day.
  importLines(s.t, { statementId: 'A1', openingMinor: 1000000, to: '2026-07-04', entries: [{ ref: 'W1', amountMinor: 200000, cd: 'CRDT', date: '2026-07-03' }] });
  const before = s.tile('bank_balance');
  assert.equal(before.valueRappen, 1400000);
  assert.deepEqual(before.accounts.map((a) => [a.openCount, a.openMinor]), [[1, 200000], [0, 0]], 'the line that waits stays said, once');
  assert.match(JSON.stringify(s.chart()), /"bookedMinor":1400000/, 'the chart draws the ledger, not a computed rest');
  post(s.t, '2026-07-06', 'later', [{ account: s.t.acc('6500'), debit: 600000 }, { account: s.t.bankId, credit: 600000 }]);
  const tile = s.tile('bank_balance');
  assert.equal(tile.valueRappen, 800000);
  assert.deepEqual(tile.accounts.map((a) => a.bookedMinor), [800000, 0]);
  assert.equal(tile.accounts.some((a) => a.bookedMinor < 0), false);
  assert.equal(tile.complete, false);
});

test('[money] two shared ledgers: each row is carried by one of its own ledger, with its own books', () => {
  const s = shared();
  const eurLedger = must(createAccount(s.t.ctx, { number: '1025', name: 'Bank EUR', type: 'asset', idempotencyKey: 'acc-eur' }), '1025');
  assert.ok(eurLedger);
  const eurId = s.t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1025'").get(s.t.workspaceId).id;
  // Zwei EUR-Konten, by name after the CHF ones, so their carrier is not row 0.
  for (const [name, iban] of [['Zusatz EUR 1', 'DE89370400440532013000'], ['Zusatz EUR 2', 'FR1420041010050500013M02606']]) {
    must(createBankAccount(s.t.ctx, { name, iban, currency: 'EUR', ledgerAccountId: eurId, idempotencyKey: name }), name);
  }
  post(s.t, '2026-07-03', 'eur', [{ account: eurId, debit: 100000 }, { account: s.t.acc('2800'), credit: 100000 }], { currency: 'EUR', fxRate: '0.95' });
  const rows = s.tile('bank_balance').accounts;
  const eur = rows.filter((a) => a.currency === 'EUR');
  assert.deepEqual(eur.map((a) => [a.bookedMinor, a.countedIn]), [[100000, null], [0, eur[0].bankAccountId]]);
  assert.deepEqual(rows.filter((a) => a.currency === 'CHF').map((a) => a.bookedMinor), [1400000, 0]);
});

test('[money] critic of Geld 10: statements of different days state no difference, and never a zero one', () => {
  const s = shared();
  importLines(s.t, { statementId: 'A1', openingMinor: 1430000, to: '2026-07-18', entries: [] });
  importLines(s.t, { iban: SAVINGS_IBAN, statementId: 'B1', openingMinor: 0, to: '2026-06-30', entries: [] }, { bankAccountId: s.second });
  const tile = s.tile('bank_balance');
  assert.equal(tile.valueRappen, 1430000);
  assert.deepEqual(tile.accounts.map((a) => [a.differenceMinor, a.countedIn]), [[null, null], [null, null]]);
  assert.equal(tile.accounts.reduce((n, a) => n + a.bookedMinor, 0), 1400000, 'the parts are the ledger');
});

test('the balance line of the charts counts a shared ledger account once', () => {
  const s = shared();
  assert.match(JSON.stringify(s.chart()), /"bookedMinor":1400000/);
  assert.doesNotMatch(JSON.stringify(s.chart()), /2800000/);
});

/** A book whose first posting is on `first`, 6'000.00 of cost in every month of `costs`, read on 10.07.2026. */
function young(first, costs, cashMinor, opening = false) {
  const t = world({ at: '2026-07-10T08:00:00.000Z' });
  if (opening) must(setOpeningBalances(t.ctx, { asOf: first, lines: [{ account: t.bankId, debitMinor: cashMinor }, { account: t.acc('2800'), creditMinor: cashMinor }], idempotencyKey: 'open' }), 'opening');
  else post(t, first, 'cash', [{ account: t.bankId, debit: cashMinor }, { account: t.acc('2800'), credit: cashMinor }]);
  for (const day of costs) post(t, day, `c-${day}`, [{ account: t.acc('6500'), debit: 600000 }, { account: t.acc('2000'), credit: 600000 }]);
  const r = tilesOf(t)('runway');
  return { t, value: r.valueQuantity?.value ?? null, months: r.detail.months, window: r.detail.window };
}

test('Reichweite divides by the whole months the books have, never by months before them', () => {
  const one = young('2026-06-01', ['2026-06-25'], 1400000);
  assert.deepEqual([one.value, one.months, one.window], [23, 1, { from: '2026-06-01', to: '2026-06-30' }]);
  assert.deepEqual([young('2026-02-01', ['2026-02-25', '2026-03-25', '2026-04-25', '2026-05-25', '2026-06-25'], 3000000)].map((x) => [x.value, x.months]), [[50, 5]]);
  // Begun on 20 April: April is not whole, so May and June count.
  const mid = young('2026-04-20', ['2026-04-25', '2026-05-25', '2026-06-25'], 1200000);
  assert.deepEqual([mid.value, mid.months], [20, 2]);
  // Begun on 20 June: it is the only month there is.
  assert.deepEqual([young('2026-06-20', ['2026-06-25'], 1200000)].map((x) => [x.value, x.months]), [[20, 1]]);
  // Begun this month: no whole month, no figure.
  assert.deepEqual([young('2026-07-02', ['2026-07-03'], 1200000)].map((x) => [x.value, x.months]), [[null, 0]]);
  // Taken over at a Stichtag: the opening entry is the old system's last day.
  assert.deepEqual([young('2026-04-30', ['2026-05-25', '2026-06-25'], 1200000, true)].map((x) => [x.value, x.months]), [[20, 2]]);
  // A booking of a wrong year that was taken back begins no books.
  const { t } = one;
  const typo = post(t, '2020-06-10', 'typo', [{ account: t.acc('6500'), debit: 100 }, { account: t.acc('2000'), credit: 100 }]);
  must(reverseEntry(t.ctx, { entryId: typo.entryId, date: '2020-06-10', idempotencyKey: 'typo-rev' }), 'reverse');
  assert.equal(tilesOf(t)('runway').valueQuantity.value, 23);
});
