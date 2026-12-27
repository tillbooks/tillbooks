/**
 * A26 the read models: `ledger_qa`, `month_end_checklist`, `detect_anomalies`.
 *
 * These are pure reads (readOnlyHint), so the conformance gate already proves they never mutate. These
 * assertions prove they ANSWER: the Q&A classifies and reconciles a turnover figure to the ledger, the
 * checklist surfaces dangling drafts and the honest A22 not_available item, and anomaly detection flags
 * a seeded duplicate and a stale draft without auto-correcting.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { classifyQuestion } from '../../dist/core/agent/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup } from '../payments/support.mjs';
import { book, c } from '../support/year-end-book.mjs';
import { eurBook } from '../support/fx-year-end.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, listVendorBills, payablesBalanceAsOf, postVendorBill, voidVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { monthEndChecklist } from '../../dist/core/agent/index.js';

function call(deps, workspaceId, name, input) {
  return getAction(name).run(deps, { workspaceId, ...input });
}

function incomeAccount(deps, workspaceId) {
  return deps.store.db
    .prepare("SELECT number FROM account WHERE workspace_id = ? AND type = 'income' LIMIT 1")
    .get(workspaceId).number;
}

test('classifyQuestion maps de-CH and en phrasings to intents', () => {
  assert.equal(classifyQuestion('Umsatz Q2?'), 'revenue');
  assert.equal(classifyQuestion('what was our revenue'), 'revenue');
  assert.equal(classifyQuestion('offene Posten?'), 'open_items');
  assert.equal(classifyQuestion('outstanding receivables'), 'open_items');
  assert.equal(classifyQuestion('MWST fällig?'), 'vat');
  assert.equal(classifyQuestion('Umsatzsteuer Q2'), 'vat', 'the tax, not the turnover');
  assert.equal(classifyQuestion('Umsatz und MWST 2025'), 'unclear');
  assert.equal(classifyQuestion('how is the weather'), 'unknown');
});

test('ledger_qa: turnover reconciles to the posted income accounts to the Rappen', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const income = incomeAccount(deps, workspaceId);

  // Post CHF 842.00 of revenue: debit cash, credit the income account.
  const posted = call(deps, workspaceId, 'post_entry', {
    date: '2026-04-15',
    source: 'manual',
    idempotencyKey: 'rev-1',
    lines: [
      { account: accId('1000'), debit: 84200 },
      { account: accId(income), credit: 84200 },
    ],
  });
  assert.equal(posted.ok, true, JSON.stringify(posted));

  const qa = call(deps, workspaceId, 'ledger_qa', { question: 'Umsatz 2026?', periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(qa.ok, true);
  assert.equal(qa.intent, 'revenue');
  assert.equal(qa.figures.revenueMinor, 84200);
  assert.ok(qa.entryIds.length >= 1, 'a drill-down entry id is returned');
  deps.store.close();
});

test('ledger_qa: the period a question names is the one it answers for, in business years, and a closed year keeps its turnover', () => {
  const ask = (b, question, more = {}) => b.call('ledger_qa', { question, ...more });
  const figure = (b, question) => {
    const res = ask(b, question);
    return res.ok ? [res.figures.revenueMinor, res.periodStart, res.periodEnd] : res.error;
  };
  const b = book({ at: '2027-01-20' });
  b.post('2025-12-31', '1020', '3200', 7);
  b.post('2026-01-01', '1020', '3200', 100);
  b.post('2026-12-31', '1020', '3200', 20);
  b.post('2027-01-01', '1020', '3200', 50);
  const LAST = [c(120), '2026-01-01', '2026-12-31'];
  for (const question of ['Umsatz letztes Jahr', 'Wie hoch war der Umsatz im letzten Jahr?', 'Umsatz Vorjahr', 'Umsatz 2026', 'Umsatz im ganzen Jahr 2026', 'turnover last year']) assert.deepEqual(figure(b, question), LAST, question);
  assert.deepEqual(figure(b, 'Umsatz dieses Jahr'), [c(50), '2027-01-01', '2027-12-31']);
  assert.deepEqual(figure(b, 'Umsatz letztes Quartal'), [c(20), '2026-10-01', '2026-12-31']);
  assert.deepEqual(figure(b, 'Umsatz 2026-01'), [c(100), '2026-01-01', '2026-01-31']);
  // Without a year: the last one that has begun. In January, June and the second quarter are last year's.
  assert.deepEqual(figure(b, 'Umsatz im Januar'), [c(50), '2027-01-01', '2027-01-31']);
  assert.deepEqual(figure(b, 'Umsatz im Januar 2026'), [c(100), '2026-01-01', '2026-01-31']);
  assert.deepEqual(figure(b, 'Umsatz im Dezember'), [c(20), '2026-12-01', '2026-12-31']);
  assert.deepEqual(figure(b, 'Umsatz im letzten Monat'), [c(20), '2026-12-01', '2026-12-31']);
  assert.deepEqual(figure(b, 'Wie hoch ist der Umsatz im Juni?'), [0, '2026-06-01', '2026-06-30']);
  assert.deepEqual(figure(b, 'Umsatz Q4'), [c(20), '2026-10-01', '2026-12-31']);
  assert.deepEqual(figure(b, 'Umsatz 1. Quartal 2026'), [c(100), '2026-01-01', '2026-03-31']);
  assert.deepEqual(figure(b, 'Umsatz?'), [c(177), undefined, undefined]);
  assert.match(ask(b, 'Umsatz?').answer, /^Umsatz aller Jahre: CHF 177\.00$/);
  assert.match(ask(b, 'Umsatz letztes Jahr').answer, /^Umsatz von 01\.01\.2026 bis 31\.12\.2026: CHF 120\.00$/);
  assert.equal(ask(b, 'Umsatz 2027', { periodStart: '2026-01-01', periodEnd: '2026-01-31' }).figures.revenueMinor, c(100), 'the days that were sent take the place of the period');

  for (const year of ['2025', '2026']) b.must('close_year', { year });
  assert.ok(b.db.prepare("SELECT 1 FROM journal_entry WHERE source = 'close'").get(), 'the closing entry is booked');
  assert.deepEqual(figure(b, 'Umsatz letztes Jahr'), LAST, 'closing the year books its turnover away, not out of the answer');
  assert.equal(ask(b, 'Umsatz letztes Jahr').entryIds.length, 2, 'the closing entry is no turnover to look at either');

  const july = book({ at: '2027-01-20', fiscalYearStart: '07-01' });
  july.post('2026-06-30', '1020', '3200', 1);
  july.post('2026-07-01', '1020', '3200', 2);
  assert.deepEqual(figure(july, 'Umsatz letztes Jahr'), [c(1), '2025-07-01', '2026-06-30']);
  assert.deepEqual(figure(july, 'Umsatz Q1'), [c(2), '2026-07-01', '2026-09-30']);
  assert.deepEqual(figure(july, 'Umsatz 2026'), [c(2), '2026-07-01', '2027-06-30']);
  assert.equal(ask(july, 'Umsatz letztes Jahr').answer, 'Umsatz Geschäftsjahr 2025/26 von 01.07.2025 bis 30.06.2026: CHF 1.00');
});

test('ledger_qa: what is no known sentence is refused with two that are, and sent dates do not carry it through', () => {
  const b = book({ at: '2026-12-24' });
  const refused = (question, more = {}) => {
    const res = b.call('ledger_qa', { question, ...more });
    return res.ok ? (res.unresolved === true ? 'unresolved' : 'answered') : res.error;
  };
  const dates = { periodStart: '2026-01-01', periodEnd: '2026-01-31' };
  for (const question of ['Umsatz 2025 ohne Q4', 'Umsatz mit Müller AG 2025', 'Offene Debitoren 2025', 'Ertrag 2025']) {
    assert.deepEqual([refused(question), refused(question, dates)], ['needs_period', 'needs_question'], question);
  }
  // Turnover or debtors beside VAT is no VAT question; the VAT alone goes to the return, with its dates.
  for (const question of ['Umsatz ohne MWST 2025', 'Umsatz und MWST']) assert.deepEqual([refused(question), refused(question, dates)], ['needs_question', 'needs_question'], question);
  assert.equal(refused('Umsatzsteuer 2025'), 'needs_period');
  assert.equal(refused('Umsatzsteuer', dates), 'needs_vat_config', 'the return is asked');
  assert.equal(refused('Wie ist das Wetter?'), 'unresolved');
  const { examples } = b.call('ledger_qa', { question: 'Umsatz 2025 ohne Q4' });
  for (const question of examples) assert.equal(refused(question), 'answered', question);
  // Dates have to be days, in order.
  for (const periodEnd of ['', '31.12.2026', '2026-02-30', 20261231]) assert.equal(b.call('ledger_qa', { question: 'Umsatz', periodStart: '2026-01-01', periodEnd }).field, 'periodEnd', String(periodEnd));
  assert.equal(refused('Umsatz', { periodStart: '2026-02-01', periodEnd: '2026-01-31' }), 'invalid_period');
});

test('ledger_qa: one date sent alone, and the day of open debtors', () => {
  const b = book({ at: '2026-12-24' });
  b.post('2025-06-01', '1020', '3200', 1);
  b.post('2026-06-01', '1020', '3200', 20);
  const turnover = (dates) => b.must('ledger_qa', { question: 'Umsatz 2024', ...dates });
  assert.match(turnover({ periodStart: '2026-01-01' }).answer, /^Umsatz von 01\.01\.2026: CHF 20\.00$/);
  assert.match(turnover({ periodEnd: '2025-12-31' }).answer, /^Umsatz bis 31\.12\.2025: CHF 1\.00$/);
  const debtors = (dates, question = 'Offene Debitoren per 31.12.2025') => b.call('ledger_qa', { question, ...dates });
  assert.equal(debtors({ periodStart: '2025-01-01' }).field, 'periodEnd', 'a first day alone is no day to stand on');
  assert.equal(debtors({ periodStart: '2025-01-01', periodEnd: '2025-06-30' }).asOf, '2025-06-30');
  assert.deepEqual([debtors({ periodEnd: '2026-12-25' }).error, debtors({ periodEnd: '2026-12-24' }).asOf], ['invalid_period', '2026-12-24']);
});

test('ledger_qa: another company, a draft and the hour at midnight change nothing', () => {
  const b = book({ at: '2026-12-24' });
  const other = book({ at: '2026-12-24', beside: b });
  other.post('2026-06-01', '1020', '3200', 9999);
  b.post('2026-06-01', '1020', '3200', 20);
  b.must('save_draft', b.entry('2026-06-02', '1020', '3200', 500));
  const mine = b.must('ledger_qa', { question: 'Umsatz 2026' });
  assert.deepEqual([mine.figures.revenueMinor, mine.entryIds.length], [c(20), 1]);
  // 23:30 UTC on the 24th is the 25th in Zurich.
  const late = { ...b.deps, clock: { now: () => '2026-12-24T23:30:00.000Z' } };
  assert.equal(call(late, b.workspaceId, 'ledger_qa', { question: 'Umsatz heute' }).periodStart, '2026-12-25');
});

test('ledger_qa: turnover is the net sales of the income statement, without what else the year earned', () => {
  const b = book({ at: '2026-12-24' });
  b.post('2026-03-01', '1020', '3200', 1000);
  b.post('2026-03-02', '3800', '1020', 50);
  b.post('2026-03-03', '1020', '8514', 700);
  assert.equal(b.must('ledger_qa', { question: 'Umsatz 2026' }).figures.revenueMinor, c(950));
});

test('ledger_qa: open debtors say their day; today is today', () => {
  const b = eurBook({ at: '2026-12-01' });
  b.rate('0.9300', '2026-12-01');
  b.invoice('2026-12-01', 1000);
  b.goTo('2026-12-24');
  const now = b.must('ledger_qa', { question: 'Offene Debitoren' });
  assert.match(now.answer, /^Offene Debitoren per 24\.12\.2026: CHF /);
  for (const question of ['Offene Debitoren heute', 'Wie viele offene Rechnungen haben wir heute?', 'open items today']) assert.deepEqual(b.must('ledger_qa', { question }), now, question);
  assert.match(b.must('ledger_qa', { question: 'Offene Debitoren per Ende letztes Jahr' }).answer, /per 31\.12\.2025: CHF 0\.00/);
  assert.equal(b.call('ledger_qa', { question: 'Offene Debitoren', periodEnd: '' }).field, 'periodEnd');
});

test('ledger_qa: the amounts carry the currency the company keeps its books in', () => {
  const b = book({ at: '2026-12-24' });
  b.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(b.workspaceId);
  assert.match(b.must('ledger_qa', { question: 'Umsatz 2026' }).answer, /: EUR 0\.00$/);
});

test('ledger_qa: open debtors in two currencies are one amount in francs, as of the day asked', () => {
  const b = eurBook({ at: '2026-12-01' });
  b.rate('0.9300', '2026-12-01');
  b.invoice('2026-12-01', 1000);
  b.goTo('2027-01-20');
  b.invoice('2027-01-10', 100, 'CHF');
  const list = b.must('list_open_items');
  const answer = (question) => b.must('ledger_qa', { question });
  assert.equal(list.baseTotalOpenMinor, Math.round(c(1081) * 0.93) + c(108.1));
  assert.equal(answer('Offene Debitoren?').figures.totalOpenMinor, list.baseTotalOpenMinor);
  assert.equal(answer('Offene Debitoren Ende letztes Jahr').figures.totalOpenMinor, Math.round(c(1081) * 0.93));
  assert.equal(answer('Offene Debitoren per heute').figures.totalOpenMinor, list.baseTotalOpenMinor);
});

test('ledger_qa: a VAT question without a period is refused, never guessed', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = call(deps, workspaceId, 'ledger_qa', { question: 'MWST?' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'needs_period');
  deps.store.close();
});

test('month_end_checklist: dangling drafts are surfaced and the FX line reads the A22 run row (ok with no position, never not_available)', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  call(deps, workspaceId, 'save_draft', {
    date: '2026-03-10',
    lines: [
      { account: accId('6500'), debit: 4200 },
      { account: accId('1000'), credit: 4200 },
    ],
    idempotencyKey: 'draft-1',
  });

  const res = call(deps, workspaceId, 'month_end_checklist', { period: '2026-03' });
  assert.equal(res.ok, true);
  const drafts = res.items.find((i) => i.kind === 'dangling_drafts');
  assert.ok(drafts && drafts.count >= 1, 'the pending draft is on the checklist');
  const fx = res.items.find((i) => i.kind === 'fx_revaluation');
  assert.equal(fx.status, 'ok', 'no foreign-currency position at the month end: nothing to revalue');
  assert.equal(fx.count, 0);
  assert.match(fx.note, /no foreign-currency position/);
  deps.store.close();
});

test('month_end_checklist rejects a malformed period', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = call(deps, workspaceId, 'month_end_checklist', { period: '2026' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid_input');
  deps.store.close();
});

test('detect_anomalies: a seeded duplicate and a stale draft are flagged, never auto-corrected', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  // Two identical postings on the same day and amount: a probable duplicate.
  for (const key of ['dup-a', 'dup-b']) {
    call(deps, workspaceId, 'post_entry', {
      date: '2026-02-02',
      source: 'manual',
      idempotencyKey: key,
      lines: [
        { account: accId('6500'), debit: 12300 },
        { account: accId('1000'), credit: 12300 },
      ],
    });
  }
  call(deps, workspaceId, 'save_draft', {
    date: '2026-02-05',
    lines: [
      { account: accId('6500'), debit: 100 },
      { account: accId('1000'), credit: 100 },
    ],
    idempotencyKey: 'stale-1',
  });

  const res = call(deps, workspaceId, 'detect_anomalies', {});
  assert.equal(res.ok, true);
  const kinds = res.anomalies.map((a) => a.kind);
  assert.ok(kinds.includes('probable_duplicate'), 'the duplicate is flagged');
  assert.ok(kinds.includes('stale_draft'), 'the lingering draft is flagged');
  const dup = res.anomalies.find((a) => a.kind === 'probable_duplicate');
  assert.equal(dup.entryIds.length, 2, 'both sides of the duplicate are named');

  // A read: it changed no posted rows into anything (the two duplicates are still both posted).
  const posted = deps.store.db
    .prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'")
    .get(workspaceId);
  assert.equal(posted.n, 2, 'anomaly detection never auto-corrects');
  deps.store.close();
});

const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

/** A book with one supplier; `bill` posts an invented bill, `pay` settles it (book today 2026-07-19). */
function payables() {
  const t = setup();
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Papierhaus Beispiel AG', idempotencyKey: 'v' }), 'vendor').contact.id;
  const accountId = (where) => t.store.db.prepare(`SELECT id FROM account WHERE workspace_id = ? AND ${where} ORDER BY number LIMIT 1`).get(t.workspaceId).id;
  const expense = accountId("type = 'expense' AND number NOT IN ('1170','1171')");
  const bank = accountId("number = '1020'");
  const bill = (billDate, amountMinor, key) => {
    const created = must(createVendorBill(t.ctx, { vendorId: vendor, billDate, amountMinor, taxCode: 'none', expenseAccountId: expense, idempotencyKey: key }), key);
    const id = created.vendorBill?.id ?? created.vendorBillId ?? created.bill?.id;
    must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `${key}-post` }), `${key} post`);
    return id;
  };
  const pay = (id, date, amountMinor) =>
    must(
      recordPayment(t.ctx, {
        direction: 'outgoing',
        date,
        amountMinor,
        currency: 'CHF',
        bankAccountId: bank,
        counterpartyKind: 'supplier',
        counterpartyId: vendor,
        allocations: [{ vendorBillId: id, amountMinor }],
        intent: PAYMENT_INTENTS.record,
        idempotencyKey: `pay-${id}-${date}`,
      }),
      'pay',
    );
  const creditors = (period) => must(monthEndChecklist(t.ctx, { period }), period).items.find((i) => i.kind === 'open_creditors');
  return { t, bill, pay, creditors };
}

test('month_end_checklist: open_creditors counts the bills open AS OF the month end, never the paid ones', () => {
  const { t, bill, pay, creditors } = payables();
  const open = bill('2026-06-20', 30000, 'open');
  const paidInJune = bill('2026-06-05', 10000, 'paid-june');
  const paidInJuly = bill('2026-06-10', 20000, 'paid-july');
  const partly = bill('2026-06-12', 40000, 'partly');
  const voided = bill('2026-06-22', 9000, 'voided');
  bill('2026-07-05', 7000, 'july');
  pay(paidInJune, '2026-06-25', 10000);
  pay(paidInJuly, '2026-07-10', 20000);
  pay(partly, '2026-06-28', 15000);
  must(voidVendorBill(t.ctx, { vendorBillId: voided, date: '2026-06-28', idempotencyKey: 'void' }), 'void');

  // Every one of these bills still reads `posted` (or `void`): the lifecycle says nothing about payment.
  const june = creditors('2026-06');
  assert.deepEqual(june.drillIds, [open, partly, paidInJuly], 'newest first; paid after the month end = still open that day');
  assert.equal(june.count, 3);
  assert.equal(june.status, 'attention');
  // closing-1: the page the line opens lists the same bills with what was open on that day, and their sum is the
  // balance of account 2000 on that day, whatever was paid or voided since.
  must(voidVendorBill(t.ctx, { vendorBillId: open, date: '2026-07-15', idempotencyKey: 'void-later' }), 'void later');
  const page = must(listVendorBills(t.ctx, { openAsOf: '2026-06-30' }), 'page');
  assert.deepEqual(page.bills.map((b) => [b.id, b.openAsOfMinor]), [[open, 30000], [partly, 25000], [paidInJuly, 20000]]);
  assert.equal(page.openAsOf, '2026-06-30');
  assert.equal(page.baseTotalOpenMinor, 75000);
  assert.equal(page.baseTotalOpenMinor, payablesBalanceAsOf(t.ctx, '2026-06-30'), 'the sum equals account 2000 on that day');
  // The row itself is the bill as it stands today, which is what can still be paid.
  assert.equal(page.bills.find((b) => b.id === paidInJuly).settlementStatus, 'paid');
  assert.equal(page.bills.find((b) => b.id === paidInJuly).openMinor, 0);
  // Without a day the answer has no day; a day that is none is refused.
  const today = must(listVendorBills(t.ctx, {}), 'today');
  assert.equal('openAsOf' in today || 'openAsOfMinor' in today.bills[0], false);
  assert.equal(listVendorBills(t.ctx, { openAsOf: '30.06.2026' }).error, 'invalid_input');
  // A month before any bill has nothing open and nothing to look at.
  assert.deepEqual(creditors('2026-05'), { kind: 'open_creditors', count: 0, drillIds: [], status: 'ok' });
  t.store.close();
});

test('month_end_checklist: a count is never cut off at 200', () => {
  const { t, bill, creditors } = payables();
  bill('2026-06-20', 30000, 'template');
  const insert = (table, id) => {
    const cols = t.store.db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name);
    return { cols, row: t.store.db.prepare(`SELECT * FROM ${table} WHERE ${id}`).get() };
  };
  const { cols, row } = insert('vendor_bill', "status = 'posted'");
  const stmt = t.store.db.prepare(`INSERT INTO vendor_bill (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
  // 204 more open bills, copied row by row: the ceiling is a property of the read, not of the posting path.
  for (let i = 0; i < 204; i += 1) {
    const unique = { id: `vb_copy_${i}`, idempotency_key: `copy-${i}`, reference: null, payment_reference: null, vendor_ref: `R-${i}`, bill_number: `R-${i}`, number: `B-${i}` };
    stmt.run(...cols.map((c) => (c in unique && (row[c] !== null || c === 'id') ? unique[c] : row[c])));
  }
  const june = creditors('2026-06');
  assert.equal(june.count, 205);
  assert.equal(june.drillIds.length, 205);
  t.store.close();
});
