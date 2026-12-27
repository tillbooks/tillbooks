/**
 * G22 §12, D359 (benchmark row chk-bank-all): the bank point of a year starts as not checked, and only a complete list of
 * proofs makes it green. Each rule by its own book; `bank-random-books.test.mjs` holds them together. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderPromptOverActions } from '../../dist/api/mcp.js';
import { camt } from '../banking/bank-inbox-support.mjs';
import { book, c } from '../support/year-end-book.mjs';

const IBAN = ['CH9300762011623852957', 'CH5604835012345678009', 'CH0909000000401234567'];
const YEAR_END = '2026-12-31';
const TYPED = 'bank_balance_typed';
const POINT = 'bank_balance_matches';

/** A book with the bank accounts `[number, currency, iban index, name]`; `b.start()` starts the year's run. */
function banks(accounts, more) {
  const b = book(more);
  const numbers = new Set(['1020']);
  b.bankId = {};
  accounts.forEach(([number, currency, name], i) => {
    if (!numbers.has(number)) b.must('create_account', { number, name: `Konto ${number}`, type: 'asset' });
    numbers.add(number);
    b.bankId[name] = b.must('create_bank_account', { name, iban: IBAN[i], currency, ledgerAccountId: b.acc(number) }).bankAccountId;
  });
  b.start = (period = '2026') => {
    b.runId = b.must('checklist_start', { templateId: 'year_close', period }).runId;
    return b;
  };
  b.item = (itemId = POINT) => b.must('checklist_get', { runId: b.runId }).items.find((i) => i.itemId === itemId);
  /** `account currency status books bank from`, one string per line. */
  b.point = () => {
    const { status, validationResult: v } = b.item();
    const lines = v.figures.lines.map((l) => [l.account, l.currency, l.status, l.booksMinor ?? '-', l.bankMinor ?? '-', l.from ?? '-'].join(' '));
    return { status, result: v.result, reason: v.reason, lines, figures: v.figures };
  };
  b.say = (ref, itemId = TYPED) => b.call('checklist_item_complete', { runId: b.runId, itemId, evidence: { kind: 'signoff', ref } });
  b.type = (ref) => {
    const res = b.say(ref);
    assert.equal(res.ok, true, `${ref}: ${JSON.stringify(res).slice(0, 500)}`);
    return b.point();
  };
  b.refused = (ref, code, reason) => {
    const before = b.stored();
    const res = b.say(ref);
    assert.deepEqual([res.ok, res.error, res.details?.reason ?? res.reason], [false, code, reason], `${ref}: ${JSON.stringify(res).slice(0, 400)}`);
    assert.equal(b.stored(), before, `${ref} left something behind`);
    return res;
  };
  /** Every text ever said, and the live one; without the `@` that names the bank accounts a figure was typed for. */
  b.rawTexts = () => b.db.prepare('SELECT evidence_ref AS ref, voided_at, void_reason FROM checklist_signoff WHERE workspace_id = ? AND run_id = ? ORDER BY rowid').all(b.workspaceId, b.runId);
  b.texts = () => b.rawTexts().map((t) => ({ ...t, ref: t.ref.replace(/ @[0-9a-f]{12}/g, '') }));
  b.stored = () => b.texts().filter((t) => t.voided_at === null).map((t) => t.ref).join('|');
  /** A row signed off before this rule: the text as it was typed then. */
  b.oldRow = (ref) => {
    const id = b.db.prepare('SELECT id FROM checklist_run_item WHERE workspace_id = ? AND run_id = ? AND item_id = ?').get(b.workspaceId, b.runId, TYPED).id;
    b.db
      .prepare("INSERT INTO checklist_signoff (id, workspace_id, run_id, run_item_id, kind, actor, evidence_ref, created_at) VALUES (?, ?, ?, ?, 'validation_acknowledged', 'studio', ?, '2027-01-05T09:00:00.000Z')")
      .run(`old_${id}`, b.workspaceId, b.runId, id, ref);
    b.db.prepare("UPDATE checklist_run_item SET status = 'done', evidence_kind = 'signoff', evidence_ref = ? WHERE id = ? AND workspace_id = ?").run(ref, id, b.workspaceId);
  };
  let n = 0;
  b.statement = (name, currency, closing, { from = '2026-12-01', to = YEAR_END } = {}) => {
    n += 1;
    b.db
      .prepare(
        `INSERT INTO bank_statement (id, workspace_id, bank_account_id, message_type, statement_id, page_number, last_page_ind, content_hash, from_date, to_date, opening_balance_minor, closing_balance_minor, balance_currency, txn_count, imported_by, imported_at)
         VALUES (?, ?, ?, 'camt.053', ?, 1, 1, ?, ?, ?, 0, ?, ?, 0, 'user', ?)`,
      )
      .run(`st_${n}`, b.workspaceId, b.bankId[name], `st_${n}`, `h_${n}`, from, to, c(closing), currency, `2027-01-0${n}T00:00:00.000Z`);
    b.context().audit.record({ entityKind: 'bank_statement', entityId: `st_${n}`, action: 'import', actor: 'user', at: b.deps?.clock?.now() ?? '2027-02-15T00:00:00.000Z' });
  };
  /** Money onto an account, a foreign one in its currency. */
  b.put = (date, number, amount, currency = 'CHF', fxRate = '0.9600') => b.post(date, number, '2800', amount, currency === 'CHF' ? {} : { currency, fxRate });
  return b;
}

/** Moves a used bank account as a person who says that its hand bookings are another account's (B1). */
const changeUsed = (b, change) => {
  const { locked } = b.must('get_bank_account', { bankAccountId: change.bankAccountId }).bankAccount;
  return b.must('update_bank_account', { ...change, overrideReason: 'gehört zu einem anderen Konto', overrideSeen: (locked.ledgerAccountId ?? locked.currency).seen });
};
const twoBanks = (currency = 'EUR') => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', currency, 'Zweitkonto']]);
  b.put('2026-01-10', '1020', 5000);
  b.put('2026-05-10', '1025', 1000, currency);
  return b.start();
};

/** A EUR account with a line in francs on it: nobody can say how many euros that was. */
const unclearBook = () => {
  const b = twoBanks();
  b.post('2026-06-10', '1025', '2800', 50);
  return b;
};

for (const currency of ['CHF', 'EUR']) {
  test(`a second account in ${currency} nobody compared keeps the point open and is named; its figure closes it`, () => {
    const b = twoBanks(currency);
    const none = b.point();
    assert.deepEqual([none.status, none.result, none.reason, none.figures.missing], ['open', 'unavailable', 'bank_lines_open', ['1020 CHF', `1025 ${currency}`]]);
    const first = b.type('1020 CHF 5000.00');
    assert.deepEqual([first.status, first.figures.missing, b.item(TYPED).status], ['open', [`1025 ${currency}`], 'open']);
    const wrong = b.type(`1025 ${currency} 960.00`);
    assert.deepEqual([wrong.status, wrong.result, wrong.figures.differs, wrong.figures.missing], ['open', 'fail', [`1025 ${currency}`], []]);
    const both = b.type(`1025 ${currency} 1000.00`);
    assert.deepEqual([both.status, both.result, both.lines], ['done', 'pass', ['1020 CHF equal 500000 500000 typed', `1025 ${currency} equal 100000 100000 typed`]]);
    assert.equal(b.item(TYPED).status, 'done');
    assert.equal(b.stored(), `1020 CHF 5000.00; 1025 ${currency} 1000.00`);
  });
}

test('the fields of a line: the bank accounts on it, who typed it and when', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00');
  b.goTo('2027-02-20');
  b.type('1025 EUR 1000.00');
  assert.deepEqual(b.point().figures.lines, [
    { key: '1020 CHF', account: '1020', name: 'Bankkonto', banks: [{ bankAccountId: b.bankId.Hauptkonto, name: 'Hauptkonto', iban: IBAN[0] }], currency: 'CHF', booksMinor: 500000, bankMinor: 500000, from: 'typed', status: 'equal', by: 'studio', byKind: 'studio', byName: null, at: '2027-02-15T09:00:00.000Z' },
    { key: '1025 EUR', account: '1025', name: 'Konto 1025', banks: [{ bankAccountId: b.bankId.Zweitkonto, name: 'Zweitkonto', iban: IBAN[1] }], currency: 'EUR', booksMinor: 100000, bankMinor: 100000, from: 'typed', status: 'equal', by: 'studio', byKind: 'studio', byName: null, at: '2027-02-20T09:00:00.000Z' },
  ]);
});

test('one line at a time, and nobody loses a line: two people on two lines, the texts before stay on record', () => {
  const b = twoBanks();
  b.type('1025 EUR 1000.00');
  b.type("1020 CHF 5'000.00");
  assert.equal(b.stored(), '1020 CHF 5000.00; 1025 EUR 1000.00');
  assert.deepEqual(b.texts().map((t) => t.void_reason), ['line_updated', null]);
  assert.equal(b.say('1020 CHF 5000.00').alreadyDone, true, 'the same content again');
  assert.equal(b.texts().length, 2);
  b.type('1020 CHF empty');
  assert.equal(b.stored(), '1025 EUR 1000.00');
  const none = b.type('1025 EUR empty');
  assert.deepEqual([b.stored(), none.figures.missing, b.item(TYPED).storedStatus], ['', ['1020 CHF', '1025 EUR'], 'open']);
  b.goTo('2027-03-01');
  assert.equal(b.type('1025 EUR 1000.00').figures.lines[1].at, '2027-03-01T09:00:00.000Z', 'a figure typed again after it was emptied has a new day');
});

test('the same key twice writes once', () => {
  const b = twoBanks();
  const input = { runId: b.runId, itemId: TYPED, evidence: { kind: 'signoff', ref: '1020 CHF 5000.00' }, idempotencyKey: 'once' };
  const first = b.must('checklist_item_complete', input);
  b.type('1020 CHF 4000.00');
  assert.deepEqual(b.must('checklist_item_complete', input), first);
  const again = { ...input, evidence: { kind: 'signoff', ref: '1020 CHF 4000.00' }, idempotencyKey: 'nothing-new' };
  assert.equal(b.must('checklist_item_complete', again).alreadyDone, true);
  b.type('1020 CHF 3000.00');
  b.must('checklist_item_complete', again);
  assert.deepEqual(b.texts().map((t) => t.ref), ['1020 CHF 5000.00', '1020 CHF 4000.00', '1020 CHF 3000.00'], 'a late retry never writes over a newer figure');
});

test('what cannot be read is refused at once, and nothing half read is stored', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00');
  const form = b.refused('5000.00', 'invalid_bank_figure', 'form');
  assert.deepEqual((form.details ?? form).lines, ['1020 CHF', '1025 EUR']);
  b.refused('laut Auszug', 'invalid_bank_figure', 'unknown_account');
  b.refused('9999 CHF 1.00', 'invalid_bank_figure', 'unknown_account');
  b.refused('1025 EUR 1000.00; 1025 EUR 1000.00', 'invalid_bank_figure', 'repeated_account');
  b.refused('1025 EUR 1000.00; 1020 CHF viel', 'invalid_bank_figure', 'form');
  b.refused('1025 EUR', 'invalid_bank_figure', 'form');
  for (const ref of ['1025 EUR 1000', '1025 EUR 1000.0', '1025 EUR 1000.000']) b.refused(ref, 'invalid_bank_figure', 'decimals');
  b.refused('1025 EUR 1000,00', 'invalid_bank_figure', 'form');
  for (const ref of ['1025 CHF 1000.00', '1025 USD 1000.00', '1025 1000.00', '1025 CHF ok']) {
    const res = b.refused(ref, 'currency_mismatch', undefined);
    assert.deepEqual((res.details ?? res).expected, ['EUR'], ref);
  }
});

test('a book with one line takes the amount alone, with its decimals, and stores it with account and currency', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Leer']]);
  b.put('2026-01-10', '1020', 5000);
  b.start();
  b.refused('5000', 'invalid_bank_figure', 'decimals');
  assert.equal(b.type("5'000.00").status, 'done');
  assert.equal(b.stored(), '1020 CHF 5000.00');
  assert.equal(b.type('-12.50').figures.lines[0].bankMinor, -1250);
});

test('JPY has no decimals', () => {
  const b = twoBanks('JPY');
  b.refused('1025 JPY 1000.00', 'invalid_bank_figure', 'decimals');
  assert.deepEqual(b.type('1025 JPY 1000').lines[1], '1025 JPY equal 100000 100000 typed');
  assert.equal(b.stored(), '1025 JPY 1000');
});

test('an unclear line: a difference of zero proves nothing, a person confirms it once a figure of the bank is there', () => {
  const b = unclearBook();
  b.type('1020 CHF 5000.00');
  assert.deepEqual([b.point().figures.unclear, b.point().lines[1]], [['1025 EUR'], '1025 EUR unclear - - -']);
  b.refused('1025 EUR ok', 'bank_line_not_confirmable', 'no_bank_figure');
  b.refused('1020 CHF ok', 'bank_line_not_confirmable', 'clear');
  assert.deepEqual([b.type('1025 EUR 1000.00').status, b.point().lines[1]], ['open', '1025 EUR unclear - 100000 typed']);
  const done = b.type('1025 EUR ok');
  assert.deepEqual([done.status, done.result, done.lines[1], done.figures.lines[1].note], ['done', 'pass', '1025 EUR confirmed - 100000 typed', undefined]);
  b.refused('1025 EUR ok mit dem Auszug; von Hand', 'invalid_bank_figure', 'unknown_account');
  const noted = b.type('1025 EUR ok mit dem  Auszug, von Hand');
  assert.equal(noted.figures.lines[1].note, 'mit dem Auszug, von Hand');
  assert.equal(b.type('1025 EUR ok').figures.lines[1].note, undefined, 'the note goes when it is said without one');
  assert.equal(b.type('1025 EUR open').lines[1], '1025 EUR unclear - 100000 typed');
  assert.equal(b.type('1025 EUR 1052.08 ok').lines[1], '1025 EUR confirmed - 105208 typed', 'both in one act');
});

test('a difference is never confirmed away', () => {
  const b = twoBanks();
  b.type('1025 EUR 960.00');
  b.refused('1025 EUR ok', 'bank_line_not_confirmable', 'differs');
  b.refused('1025 EUR 990.00 ok', 'bank_line_not_confirmable', 'differs');
});

test('a confirmation holds for the figures it was given for: another figure, a statement or a booking takes it back', () => {
  const confirmed = () => {
    const b = unclearBook();
    b.type('1020 CHF 5000.00');
    assert.equal(b.type('1025 EUR 1000.00 ok').status, 'done');
    return b;
  };
  const typed = confirmed();
  assert.equal(typed.type('1025 EUR 1000.00').status, 'done', 'the same figure again keeps it');
  assert.equal(typed.type('1025 EUR 1001.00').lines[1], '1025 EUR unclear - 100100 typed');
  assert.equal(typed.type('1025 EUR 1000.00').lines[1], '1025 EUR unclear - 100000 typed', 'it does not come back by itself');
  const emptied = confirmed();
  emptied.type('1025 EUR empty');
  assert.equal(emptied.type('1025 EUR 1000.00').lines[1], '1025 EUR unclear - 100000 typed');

  const same = confirmed();
  same.statement('Zweitkonto', 'EUR', 1000);
  assert.equal(same.point().lines[1], '1025 EUR confirmed - 100000 statement', 'a statement that says the same changes no side');
  const other = confirmed();
  other.statement('Zweitkonto', 'EUR', 1100);
  assert.deepEqual([other.point().status, other.point().lines[1], other.point().figures.lines[1].typedMinor], ['open', '1025 EUR unclear - 110000 statement', 100000]);

  const booked = confirmed();
  const { entryId } = booked.put('2026-11-10', '1025', 10, 'EUR');
  assert.deepEqual([booked.point().status, booked.point().lines[1], booked.item(TYPED).status], ['open', '1025 EUR unclear - 100000 typed', 'open']);
  booked.must('reverse_entry', { entryId, date: '2026-11-10' });
  assert.equal(booked.point().status, 'done', 'the booking is gone, the figures are the ones confirmed');
  const elsewhere = confirmed();
  elsewhere.post('2026-11-10', '1000', '2800', 10);
  elsewhere.put('2027-01-10', '1025', 10, 'EUR');
  assert.equal(elsewhere.point().status, 'done', 'another account and the year after say nothing about the line');
});

test('two bank accounts in two currencies on one account of the chart: both lines are unclear, whatever is typed', () => {
  const b = banks([['1020', 'CHF', 'Franken'], ['1020', 'EUR', 'Euro']]);
  b.put('2026-01-10', '1020', 5000);
  b.put('2026-05-10', '1020', 1000, 'EUR');
  b.start();
  assert.deepEqual(b.point().lines, ['1020 CHF unclear - - -', '1020 EUR unclear - - -']);
  b.refused('1020 USD 1.00', 'currency_mismatch', undefined);
  assert.equal(b.type('1020 CHF 5000.00; 1020 EUR 1000.00').status, 'open', 'figures that seem to fit prove nothing');
  b.type('1020 CHF ok');
  assert.deepEqual(b.point().figures.unclear, ['1020 EUR']);
  assert.equal(b.type('1020 EUR ok').status, 'done');
});

test('bank accounts that share account and currency are one line, their balances added; one without a figure leaves it missing', () => {
  const b = banks([['1020', 'CHF', 'Alltag'], ['1020', 'CHF', 'Sparen']]);
  b.put('2026-01-10', '1020', 5000);
  b.start();
  b.statement('Alltag', 'CHF', 3000);
  assert.deepEqual([b.point().lines, b.point().figures.lines[0].banks.map((x) => x.name)], [['1020 CHF missing 500000 - -'], ['Alltag', 'Sparen']]);
  b.statement('Sparen', 'CHF', 2000);
  assert.deepEqual([b.point().status, b.point().lines], ['done', ['1020 CHF equal 500000 500000 statement']]);
});

test('payments of TILL on a EUR account book francs, and the line is still certain; so it stays after the revaluation', async () => {
  const { eurBook } = await import('../support/fx-year-end.mjs');
  const b = eurBook();
  b.rate('0.9600', '2026-03-01');
  b.post('2026-03-05', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.goTo('2026-06-01');
  b.rate('0.9500', '2026-06-10');
  const bill = b.bill('2026-06-01', 200, '0.9500');
  b.payOut('2026-06-10', 200, [{ vendorBillId: bill, amountMinor: c(200) }]);
  b.goTo('2027-02-15');
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  const line = () => b.must('checklist_get', { runId }).items.find((i) => i.itemId === POINT).validationResult.figures.lines.find((l) => l.account === '1025');
  assert.deepEqual([line().status, line().booksMinor], ['missing', 80000]);
  b.must('checklist_item_complete', { runId, itemId: TYPED, evidence: { kind: 'signoff', ref: '1025 EUR 800.00' } });
  assert.equal(line().status, 'equal');
  b.rate('0.9000', YEAR_END);
  b.book();
  assert.deepEqual([line().status, line().booksMinor], ['equal', 80000]);
  for (const mode of ['never', 'always']) {
    b.mode('1025', mode);
    assert.equal(line().booksMinor, 80000, `a person's word on the valuation (${mode}) says nothing about the money`);
  }
});

test('a revaluation is value: it moves no empty account and takes no confirmation back', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00; 1025 EUR 1000.00');
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9000', asOf: YEAR_END });
  b.must('post_fx_revaluation', { periodEnd: YEAR_END });
  assert.deepEqual([b.point().status, b.point().lines[1]], ['done', '1025 EUR equal 100000 100000 typed']);
  const v = unclearBook();
  v.must('update_account', { accountId: v.acc('1025'), fxRevaluation: 'always' });
  v.type('1020 CHF 5000.00; 1025 EUR 1000.00 ok');
  v.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9000', asOf: YEAR_END });
  v.must('post_fx_revaluation', { periodEnd: YEAR_END });
  assert.equal(v.point().status, 'done');
});

test('an archived account with money is asked for', () => {
  const b = twoBanks();
  b.db.prepare('UPDATE bank_account SET archived = 1 WHERE workspace_id = ? AND id = ?').run(b.workspaceId, b.bankId.Zweitkonto);
  assert.deepEqual(b.type('1020 CHF 5000.00').figures.missing, ['1025 EUR']);
});

test('a money account of the chart without a bank account is a line like 1020: asked for, typed, never just named', () => {
  const b = banks([['1025', 'CHF', 'Zweitkonto']]);
  b.put('2026-01-10', '1020', 5000);
  b.put('2026-01-10', '1025', 1000);
  for (const [number, amount] of [['1010', 90], ['1021', 70], ['1045', 30], ['10201', 20]]) {
    b.must('create_account', { number, name: `Konto ${number}`, type: 'asset' });
    b.put('2026-01-10', number, amount);
  }
  b.must('settings_set', { key: 'cash.registers', value: 'several' });
  for (const number of ['1005', '1006']) {
    b.must('create_account', { number, name: `Kasse ${number}`, type: 'asset' });
    b.put('2026-01-10', number, 40);
  }
  b.must('create_cash_register', { name: 'Laden', ledgerAccountId: b.acc('1005') });
  b.put('2026-01-10', '1000', 40);
  b.must('create_account', { number: '1022', name: 'Nie bebucht', type: 'asset' });
  b.start();
  const { lines, figures } = b.point();
  assert.deepEqual(lines, ['1006 CHF missing 4000 - -', '1010 CHF missing 9000 - -', '1020 CHF missing 500000 - -', '10201 CHF missing 2000 - -', '1021 CHF missing 7000 - -', '1025 CHF missing 100000 - -', '1045 CHF missing 3000 - -']);
  assert.deepEqual([figures.lines[1].name, figures.lines[1].banks, figures.lines[5].banks.map((x) => x.name)], ['Konto 1010', [], ['Zweitkonto']]);
  assert.equal(b.type('1020 CHF 5000.00; 1025 CHF 1000.00').status, 'open');
  assert.deepEqual(figures.lines.map((l) => l.hint), ['counted', 'link', 'link', 'link', 'link', undefined, 'card_provider']);
  assert.equal(b.type('1006 CHF 40.00; 1010 CHF 90.00; 1021 CHF 70.00; 1045 CHF 30.00; 10201 CHF 20.00').status, 'done');
});

test('a bank account moved to another account of the chart: the money stays on its line, and the bank account shows its own balance', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00');
  b.must('create_account', { number: '1026', name: 'Neu', type: 'asset' });
  changeUsed(b, { bankAccountId: b.bankId.Zweitkonto, ledgerAccountId: b.acc('1026') });
  assert.deepEqual([b.point().status, b.point().lines], ['open', ['1020 CHF equal 500000 500000 typed', '1025 EUR missing 100000 - -', '1026 EUR missing 0 - -']]);
  assert.deepEqual(b.point().figures.lines.map((l) => l.reason), [undefined, undefined, 'bank_account_changed']);
  b.type('1025 EUR 0.00');
  assert.deepEqual(b.type('1026 EUR 1000.00').figures.differs, ['1025 EUR', '1026 EUR'], 'nobody gets around the money left behind');
});

test('money a bank account left on 1000, on a till or on an account outside the list shows on the line of the bank account', () => {
  for (const number of ['1000', '1005', '1410']) {
    const b = banks([['1020', 'CHF', 'Hauptkonto']]);
    b.must('settings_set', { key: 'payments.money_accounts', value: 'any_asset' });
    b.must('settings_set', { key: 'cash.registers', value: 'several' });
    for (const n of ['1005', '1410', '1026']) b.must('create_account', { number: n, name: `Konto ${n}`, type: 'asset' });
    const { bankAccountId } = b.must('create_bank_account', { name: 'Zweitkonto', iban: IBAN[1], currency: 'CHF', ledgerAccountId: b.acc(number) });
    b.put('2026-01-10', number, 777);
    b.start();
    assert.deepEqual(b.point().lines, [`${number} CHF missing 77700 - -`]);
    changeUsed(b, { bankAccountId, ledgerAccountId: b.acc('1026') });
    if (number === '1005') b.must('create_cash_register', { name: 'Laden', ledgerAccountId: b.acc('1005') });
    assert.deepEqual(b.point().lines, ['1026 CHF missing 0 - -'], number);
    assert.equal(b.type('1026 CHF 777.00').result, 'fail', 'the bank says 777, the books there say 0');
    b.post('2026-12-30', '1026', number, 777);
    assert.equal(b.point().status, 'done', number);
  }
});

test('a changed bank account is empty only by a statement from after the change; else a person types its balance, 0.00 too', () => {
  const changed = () => {
    const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Leer']]);
    b.start();
    b.goTo('2026-07-20');
    b.must('update_bank_account', { bankAccountId: b.bankId.Leer, name: 'Leer, neu benannt' });
    b.goTo('2027-02-15');
    assert.deepEqual([b.point().lines, b.point().figures.lines[0].reason, b.point().figures.empty], [['1025 EUR missing 0 - -'], 'bank_account_changed', 1]);
    return b;
  };
  assert.equal(changed().type('1025 EUR 0.00').status, 'done');
  const before = changed();
  before.statement('Leer', 'EUR', 0, { from: '2026-07-01', to: '2026-07-19' });
  assert.equal(before.point().status, 'open', 'a statement from before the change says nothing about after it');
  const after = changed();
  after.statement('Leer', 'EUR', 0, { from: '2026-08-01', to: '2026-08-31' });
  assert.deepEqual([after.point().status, after.point().figures.empty], ['done', 2]);
  after.must('update_bank_account', { bankAccountId: after.bankId.Leer, iban: IBAN[2] });
  assert.equal(after.point().figures.lines.at(-1).reason, 'bank_account_changed', 'read before the next change, it no longer speaks for the account');
});

/** One bank account on 1020 with 5000.00, and the camt statement of December that says `closing`, read on 5 January. */
const withStatement = (closing = 5000) => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]);
  b.put('2026-01-10', '1020', 5000);
  b.goTo('2027-01-05');
  b.camt = (iban, statementId, minor) =>
    b.call('import_camt', { bankAccountId: b.bankId.Hauptkonto, xml: camt({ iban, statementId, from: '2026-12-01', to: YEAR_END, openingMinor: minor, closingMinor: minor, entries: [] }) });
  b.change = (patch) => b.must('update_bank_account', { bankAccountId: b.bankId.Hauptkonto, ...patch });
  b.line = () => b.point().figures.lines[0];
  assert.equal(b.camt(IBAN[0], 'DEZ', c(closing)).ok, true);
  return b.start();
};

test('a statement read before the bank account was changed is no proof: the old bank does not answer for the new one', () => {
  const b = withStatement();
  assert.equal(b.point().status, 'done');
  b.change({ iban: IBAN[1] });
  assert.equal(b.point().status, 'open');
  assert.deepEqual([b.line().status, b.line().reason, b.line().bankMinor, b.line().proposal], ['missing', 'bank_account_changed', undefined, { minor: c(5000), from: 'statement', day: YEAR_END }]);
  assert.equal(b.camt(IBAN[1], 'NEU', c(3000)).ok, true);
  assert.deepEqual([b.line().status, b.line().bankMinor, b.line().from], ['differs', c(3000), 'statement'], 'the new bank speaks for itself');

  const taken = withStatement();
  taken.change({ name: 'Hauptkonto neu' });
  assert.equal(taken.point().status, 'open', 'the book does not say what was changed, so a new name asks as well');
  assert.equal(taken.type('1020 CHF 5000.00').status, 'done', 'one press takes the balance over');
  taken.change({ name: 'Hauptkonto nochmals' });
  assert.equal(taken.point().status, 'done', 'and it stays said for this IBAN');
  taken.change({ iban: IBAN[1] });
  assert.equal(taken.point().status, 'open');

  const archived = withStatement();
  archived.must('archive_bank_account', { bankAccountId: archived.bankId.Hauptkonto });
  assert.equal(archived.point().status, 'done', 'archiving changes nothing the statement spoke of');
});

/** A camt file whose bookings carry the bank's reference, so that a line read again in another statement is known. */
const withRefs = (it) => camt(it).replace(/<NtryRef>([^<]*)<\/NtryRef>([\s\S]*?)<BkTxCd>/g, '<NtryRef>$1</NtryRef>$2<AcctSvcrRef>BANK$1</AcctSvcrRef><BkTxCd>');

/**
 * The bank held 5000.00 on 31.12.2026 and got 700.00 on 15.01.2027. DEZ is December, JAN is January and LANG both months;
 * whichever comes second brings no line that is held already.
 */
const overTheYearEnd = (...files) => {
  const entry = (ref, francs, date) => ({ ref, amountMinor: c(francs), cd: 'CRDT', date });
  const [dec, jan] = [entry('D1', 100, '2026-12-20'), entry('J1', 700, '2027-01-15')];
  const FILES = {
    DEZ: { from: '2026-12-01', to: YEAR_END, openingMinor: c(4900), closingMinor: c(5000), entries: [dec] },
    JAN: { from: '2027-01-01', to: '2027-01-31', openingMinor: c(5000), closingMinor: c(5700), entries: [jan] },
    LANG: { from: '2026-12-01', to: '2027-01-31', openingMinor: c(4900), closingMinor: c(5700), entries: [dec, jan] },
  };
  const b = banks([['1020', 'CHF', 'Hauptkonto']]);
  b.put('2026-01-10', '1020', 5000);
  b.goTo('2027-02-01');
  b.read = (name, patch = {}) => b.must('import_camt', { bankAccountId: b.bankId.Hauptkonto, xml: withRefs({ iban: IBAN[0], statementId: name, ...FILES[name], ...patch }) });
  b.line = () => b.point().figures.lines[0];
  for (const name of files) b.read(name);
  return b.start();
};

test('a statement over the year end tells the 31st of December, also where its lines were read before', () => {
  for (const files of [['LANG'], ['DEZ', 'JAN', 'LANG'], ['JAN', 'LANG'], ['LANG', 'JAN']]) {
    for (const saves of [0, 1]) {
      const b = overTheYearEnd(...files.slice(0, -1));
      for (let i = 0; i < saves; i += 1) save(b, { name: `Name ${i}` });
      assert.deepEqual([b.read(files.at(-1)).ok, b.line().status, b.line().bankMinor], [true, files.at(-1) === 'JAN' && saves === 1 ? 'missing' : 'equal', files.at(-1) === 'JAN' && saves === 1 ? undefined : c(5000)], `${files} after ${saves} saves`);
    }
  }
});

test('January booked into December stays red after the bank account was saved and the long statement read', () => {
  const b = overTheYearEnd('DEZ', 'JAN');
  b.put('2026-12-30', '1020', 700);
  assert.deepEqual([b.line().status, b.line().bankMinor], ['differs', c(5000)]);
  save(b, { name: 'Neu' });
  b.read('LANG');
  assert.deepEqual([b.point().status, b.line().status, b.line().bankMinor], ['open', 'differs', c(5000)]);
});

test('what a lapsed statement over the year end proposes is the balance of the day, not its closing', () => {
  const b = overTheYearEnd('DEZ', 'JAN', 'LANG');
  save(b, { name: 'Neu' });
  assert.deepEqual([b.line().status, b.line().reason, b.line().proposal?.minor], ['missing', 'bank_account_changed', c(5000)]);
});

test('a statement over the year end whose lines do not add up tells nothing: no balance, no proposal, and a person types it', () => {
  const b = overTheYearEnd();
  b.read('LANG', { openingMinor: c(4000) });
  assert.deepEqual([b.line().status, b.line().reason, b.line().bankMinor, b.line().proposal], ['missing', 'statement_silent', undefined, undefined]);
  save(b, { name: 'Neu' });
  assert.deepEqual([b.line().status, b.line().reason, b.line().proposal], ['missing', 'bank_account_changed', undefined]);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done');
});

/** A book with one bank account and `books` francs on 1020 (none: nothing was ever booked), on 1 February 2027. */
const silentBook = (books) => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]);
  if (books !== 0) b.put('2026-01-10', '1020', books);
  b.goTo('2027-02-01');
  let files = 0;
  b.camt = (it, edit = (xml) => xml) => b.must('import_camt', { bankAccountId: b.bankId.Hauptkonto, xml: edit(withRefs({ iban: IBAN[0], statementId: 'LANG', from: '2026-12-01', to: '2027-01-31', entries: [], ...it })) });
  b.mt940 = (...pages) => {
    files += 1;
    b.must('import_bank_statement', { bankAccountId: b.bankId.Hauptkonto, content: pages.join(''), format: 'mt940', idempotencyKey: `mt-${files}` });
  };
  b.line = () => b.point().figures.lines[0];
  return b.start();
};
const [DEC, JAN] = [{ ref: 'D1', amountMinor: c(100), cd: 'CRDT', date: '2026-12-20' }, { ref: 'J1', amountMinor: c(700), cd: 'CRDT', date: '2027-01-15' }];
const asks = (b, about) => {
  assert.deepEqual([b.point().status, b.line()?.status, b.line()?.reason, b.line()?.bankMinor, b.line()?.proposal, b.line()?.quiet], ['open', 'missing', 'statement_silent', undefined, undefined, undefined], about);
  assert.equal(b.type('1020 CHF 5000.00').figures?.lines?.[0]?.status ?? b.line().status, b.line().booksMinor === c(5000) ? 'equal' : 'differs', `${about}: a person types it`);
};
/** One page of an MT940 statement: `:28C:` number/page, the two balances with their tags, and its lines. */
const page = (number, nr, [openTag, open], [closeTag, close], ...lines) =>
  [`:20:X${number}${nr}`, `:25:${IBAN[0]}`, `:28C:${number}/${nr}`, `:${openTag}:C${open}`, ...lines.flatMap(([date, short, amount, ref]) => [`:61:${date}${short}C${amount}NTRF${ref}//BANK${ref}`, `:86:Eingang ${ref}`]), `:${closeTag}:C${close}`, '-', ''].join('\n');
const [DEC_MT, JAN_MT] = [['261220', '1220', '100,00', 'D1'], ['270115', '0115', '700,00', 'J1']];

test('a statement over the year end that cannot tell the balance leaves no account empty and green, whatever it is made of', () => {
  const grown = { openingMinor: 0, closingMinor: c(5700) };
  const cases = {
    'no line': (b) => b.camt(grown),
    'only a pending line': (b) => b.camt({ ...grown, entries: [JAN] }, (xml) => xml.replaceAll('BOOK', 'PDNG')),
    'no dates': (b) => b.camt(grown, (xml) => xml.replace(/<FrToDt>.*?<\/FrToDt>/s, '')),
    'another currency': (b) => b.camt({ ...grown, currency: 'EUR' }),
    'no closing balance': (b) => b.camt(grown, (xml) => xml.replace(/<Bal><Tp><CdOrPrtry><Cd>CLBD.*?<\/Bal>/s, '')),
  };
  for (const [what, read] of Object.entries(cases)) {
    const b = silentBook(0);
    assert.equal(b.point().status, 'done', 'nothing on it, nothing read');
    read(b);
    asks(b, what);
  }
  const told = silentBook(0);
  told.camt({ openingMinor: 0, closingMinor: c(700), entries: [JAN] });
  assert.equal(told.point().status, 'done', 'one that tells 0.00 for the day asks for nothing');
});

test('no opening balance, a page missing, or two balances that both add up: the statement cannot tell', () => {
  const cases = {
    'no opening balance': (b) => b.camt({ openingMinor: c(4900), closingMinor: c(5700), entries: [DEC, JAN] }, (xml) => xml.replace(/<Bal><Tp><CdOrPrtry><Cd>OPBD.*?<\/Bal>/s, '')),
    'page 1 of an MT940 was never read': (b) => b.mt940(page(12, 2, ['60M', '270110CHF5000,00'], ['62F', '270131CHF5700,00'], JAN_MT)),
    'two balances': (b) => {
      // Held already, and left out by the long file: 700 out before the year end and back after it.
      const [out, back] = [{ ref: 'A1', amountMinor: c(700), cd: 'DBIT', date: '2026-12-30' }, { ref: 'A2', amountMinor: c(700), cd: 'CRDT', date: '2027-01-04' }];
      b.camt({ statementId: 'DEZ', to: '2026-12-30', openingMinor: c(5700), closingMinor: c(5000), entries: [out] });
      b.camt({ statementId: 'JAN', from: '2027-01-01', openingMinor: c(5000), closingMinor: c(5700), entries: [back] });
      b.camt({ openingMinor: c(5700), closingMinor: c(5700), entries: [out, back] });
    },
  };
  for (const [what, read] of Object.entries(cases)) {
    const b = silentBook(5000);
    read(b);
    asks(b, what);
  }
});

/** Two pages of a month in 2027, dated apart: MT940 gives them two names, so the second one's beginning is not known. */
const apart = (month, open, middle, close) => [
  page(Number(month), 1, ['60F', `27${month}01CHF${open},00`], ['62M', `27${month}15CHF${middle},00`], [`27${month}10`, `${month}10`, `${middle - open},00`, `P${month}`]),
  page(Number(month), 2, ['60M', `27${month}15CHF${middle},00`], ['62F', `27${month}28CHF${close},00`], [`27${month}25`, `${month}25`, `${close - middle},00`, `Q${month}`]),
];

test('a last page that closes on the day tells the balance, whatever is known of its beginning', () => {
  const december = (close) => [
    page(12, 1, ['60F', '261201CHF4900,00'], ['62M', '261215CHF4940,00'], ['261210', '1210', '40,00', 'D1']),
    page(12, 2, ['60M', '261215CHF4940,00'], ['62F', `261231CHF${close},00`], ['261220', '1220', `${close - 4940},00`, 'D2']),
  ];
  const right = silentBook(5000);
  right.mt940(...december(5000));
  assert.deepEqual([right.line().status, right.line().bankMinor], ['equal', c(5000)]);
  const wrong = silentBook(5700);
  wrong.mt940(...december(5000));
  assert.deepEqual([wrong.line().status, wrong.line().bankMinor], ['differs', c(5000)]);
  wrong.type('1020 CHF 5700.00');
  assert.equal(wrong.line().status, 'differs', 'the bank said 5000.00: no typed figure makes it green');
  const unbooked = silentBook(0);
  unbooked.mt940(december(5000)[1]);
  unbooked.type('1020 CHF 0.00');
  assert.equal(unbooked.line().status, 'differs');
});

test('a page that begins after the day takes no figure and no proposal away, month after month', () => {
  const typed = silentBook(5000);
  save(typed, { name: 'Neu' });
  assert.equal(typed.type('1020 CHF 5000.00').status, 'done');
  const proposed = silentBook(5000);
  proposed.camt({ statementId: 'DEZ', to: YEAR_END, openingMinor: c(5000), closingMinor: c(5000) });
  save(proposed, { name: 'Neu' });
  let open = 5000;
  for (const month of ['02', '03', '04']) {
    for (const b of [typed, proposed]) b.mt940(...apart(month, open, open + 100, open + 200));
    open += 200;
    assert.equal(typed.point().status, 'done', `typed, month ${month}`);
    assert.equal(proposed.line().proposal?.minor, c(5000), `proposed, month ${month}`);
  }
});

test('a missing page is missed though the lines add up', () => {
  const b = silentBook(5000);
  // Page 2 of three was never read and held nothing: the sum is right by chance only.
  b.mt940(page(12, 1, ['60F', '261201CHF4900,00'], ['62M', '270131CHF5000,00'], DEC_MT), page(12, 3, ['60M', '270131CHF5000,00'], ['62F', '270131CHF5700,00'], JAN_MT));
  asks(b, 'page 2 missing');
});

test('two bank accounts on one empty line: money one of them tells is asked about though the other said nothing', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1020', 'CHF', 'Zweitkonto']]).start();
  assert.equal(b.point().status, 'done');
  b.statement('Hauptkonto', 'CHF', 777);
  assert.deepEqual([b.point().status, b.point().figures.lines[0].status], ['open', 'missing']);
});

test('a whole statement numbered as page 2 tells the day, and so do two pages of which the second closes it', () => {
  const cases = {
    'MT940 12/2': (b) => b.mt940(page(12, 2, ['60F', '261201CHF4900,00'], ['62F', '270131CHF5700,00'], DEC_MT, JAN_MT)),
    'MT940 12/1 and 12/2': (b) => b.mt940(page(12, 1, ['60F', '261201CHF4900,00'], ['62M', '270131CHF5000,00'], DEC_MT), page(12, 2, ['60M', '270131CHF5000,00'], ['62F', '270131CHF5700,00'], JAN_MT)),
    'camt, page 2 of its message': (b) => b.camt({ openingMinor: c(4900), closingMinor: c(5700), entries: [DEC, JAN] }, (xml) => xml.replace('</GrpHdr>', '<MsgPgntn><PgNb>2</PgNb><LastPgInd>true</LastPgInd></MsgPgntn></GrpHdr>')),
  };
  for (const [what, read] of Object.entries(cases)) {
    const b = silentBook(5000);
    read(b);
    assert.deepEqual([b.line().status, b.line().bankMinor], ['equal', c(5000)], what);
  }
});

test('a statement that cannot tell has spoken: after a change it brings back no figure and no balance from before it', () => {
  const b = silentBook(5000);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done');
  b.camt({ statementId: 'DEZ', to: YEAR_END, openingMinor: c(900), closingMinor: c(900) });
  assert.equal(b.line().status, 'differs');
  b.camt({ openingMinor: c(4000), closingMinor: c(5700), entries: [JAN] });
  save(b, { name: 'Neu' });
  assert.deepEqual([b.point().status, b.line().status, b.line().proposal], ['open', 'missing', undefined]);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done', 'said in view of it, it counts');
});

test('a statement that lapsed does not bring back the figure it had contradicted, and that figure said again counts', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]).start();
  b.put('2026-01-10', '1020', 5000);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done');
  const xml = camt({ iban: IBAN[0], statementId: 'DEZ', from: '2026-12-01', to: YEAR_END, openingMinor: c(900), closingMinor: c(900), entries: [] });
  b.must('import_camt', { bankAccountId: b.bankId.Hauptkonto, xml });
  assert.equal(b.point().figures.lines[0].status, 'differs');
  b.must('update_bank_account', { bankAccountId: b.bankId.Hauptkonto, name: 'Neuer Name' });
  assert.deepEqual([b.point().status, b.point().figures.lines[0].proposal?.minor], ['open', c(900)]);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done', 'said in view of that statement');
});

/** What the bank of `iban` says the account held on 31.12.2026, read in on `today`. */
const says = (b, iban, statementId, francs, { to = YEAR_END } = {}) =>
  b.must('import_camt', { bankAccountId: b.bankId.Hauptkonto, xml: camt({ iban, statementId, from: '2026-12-01', to, openingMinor: c(francs), closingMinor: c(francs), entries: [] }) });
const save = (b, patch = {}) => b.must('update_bank_account', { bankAccountId: b.bankId.Hauptkonto, ...patch });

test('a figure taken over from the old bank is contradicted by the new bank for good: no save brings it back', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]).start();
  b.put('2026-01-10', '1020', 5000);
  says(b, IBAN[0], 'ALT', 5000);
  save(b, { iban: IBAN[1] });
  assert.deepEqual([b.point().status, b.point().figures.lines[0].proposal?.minor], ['open', c(5000)]);
  assert.equal(b.type('1020 CHF 5000.00').status, 'done', 'the press takes it over');
  says(b, IBAN[1], 'NEU', 900, { to: '2027-01-10' });
  assert.equal(b.point().figures.lines[0].status, 'differs');
  for (const name of ['Hauptkonto', 'Neuer Name']) {
    save(b, { name });
    assert.deepEqual([b.point().status, b.point().figures.lines[0].proposal?.minor], ['open', c(900)], 'the statement read last is the one proposed');
  }
  assert.equal(b.type('1020 CHF 900.00').result, 'fail');
});

test('a figure typed in view of one statement does not hold against the next one that says the same', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]).start();
  b.put('2026-01-10', '1020', 5000);
  says(b, IBAN[0], 'EINS', 900);
  save(b, { name: 'Neuer Name' });
  assert.equal(b.type('1020 CHF 5000.00').status, 'done');
  says(b, IBAN[0], 'ZWEI', 900);
  assert.equal(b.point().figures.lines[0].status, 'differs');
  save(b, { name: 'Noch ein Name' });
  assert.deepEqual([b.point().status, b.point().figures.lines[0].proposal?.minor], ['open', c(900)]);
});

test('the saved columns of a CSV file are no change of the bank account; a change at the same instant is one', () => {
  const b = withStatement();
  const row = (at) => b.context().audit.record({ entityKind: 'bank_account', entityId: b.bankId.Hauptkonto, action: 'update', actor: 'user', at });
  const at = '2027-01-20T10:00:00.000Z';
  b.db.prepare("INSERT INTO bank_csv_mapping (id, workspace_id, bank_account_id, mapping_json, updated_by, updated_at) VALUES ('m1', ?, ?, '{}', 'user', ?)").run(b.workspaceId, b.bankId.Hauptkonto, at);
  row(at);
  assert.equal(b.point().status, 'done');
  row(at);
  assert.equal(b.point().status, 'open');
});

test('an empty account is asked about as soon as the bank objects to it: an old balance, an opening one, a line without a balance after it', () => {
  const line = (b, date) =>
    b.db
      .prepare("INSERT INTO bank_txn (id, workspace_id, bank_account_id, statement_id, entry_key, amount_minor, currency, credit_debit, booking_date, classification, created_at) VALUES ('t1', ?, ?, 'st_1', 't1', 4000, 'EUR', 'CRDT', ?, 'credit', '2027-01-02T00:00:00.000Z')")
      .run(b.workspaceId, b.bankId.Leer, date);
  const cases = {
    'nothing said': [() => {}, 'done'],
    'the last balance, two years old, is 0': [(b) => b.statement('Leer', 'EUR', 0, { from: '2024-11-01', to: '2024-11-30' }), 'done'],
    'the last balance, two years old, is not 0': [(b) => b.statement('Leer', 'EUR', 30, { from: '2024-11-01', to: '2024-11-30' }), 'open'],
    'a later 0 answers an older balance': [(b) => (b.statement('Leer', 'EUR', 30, { from: '2024-11-01', to: '2024-11-30' }), b.statement('Leer', 'EUR', 0, { from: '2025-11-01', to: '2025-11-30' })), 'done'],
    'a line of the year before, with a balance of 0 after it': [(b) => (b.statement('Leer', 'EUR', 0, { from: '2025-11-01', to: '2025-11-30' }), line(b, '2025-11-10')), 'done'],
    'a line of the year before, after the last balance': [(b) => (b.statement('Leer', 'EUR', 0, { from: '2025-11-01', to: '2025-11-30' }), line(b, '2025-12-10')), 'open'],
    'a line in the year, with a balance of 0 after it': [(b) => (b.statement('Leer', 'EUR', 0, { from: '2026-11-01', to: '2026-11-30' }), line(b, '2026-11-10')), 'open'],
    'January opens with money': [(b) => (b.statement('Leer', 'EUR', 30, { from: '2027-01-01', to: '2027-01-31' }), b.db.exec("UPDATE bank_statement SET opening_balance_minor = 3000 WHERE id = 'st_1'")), 'open'],
  };
  for (const [name, [tell, status]] of Object.entries(cases)) {
    const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Leer']]).start();
    tell(b);
    assert.equal(b.point().status, status, name);
    if (status === 'open') assert.deepEqual([b.point().figures.missing, b.type('1025 EUR 0.00').status], [['1025 EUR'], 'done'], name);
  }
});

test('the currencies of an account no bank account stands on are those of its foreign lines, and it is typed and confirmed like any other', () => {
  const b = banks([]);
  b.must('create_account', { number: '1050', name: 'Dollarkonto', type: 'asset' });
  b.put('2026-01-10', '1020', 1000, 'EUR');
  b.put('2026-01-10', '1050', 300, 'USD', '0.9000');
  b.put('2026-01-11', '1050', 50);
  b.start();
  assert.deepEqual(b.point().lines, ['1020 EUR missing 100000 - -', '1050 CHF unclear - - -', '1050 USD unclear - - -']);
  assert.deepEqual(b.point().figures.lines.map((l) => l.hint), ['link', 'market_price', 'market_price']);
  const { text } = renderPromptOverActions({ ...b.deps, actor: 'agent' }, 'checklist_year_close', { workspaceId: b.workspaceId, period: '2026' });
  assert.match(text, /1020 EUR \(missing, no bank account linked: create_bank_account\)/);
  assert.equal(b.type('1020 EUR 1000.00').status, 'open');
  const done = b.type('1050 CHF 50.00 ok; 1050 USD 300.00 ok');
  assert.deepEqual([done.status, done.figures.confirmed], ['done', 2]);
});

test('a figure belongs to the bank accounts it was typed for: when they change it is a proposal, and one act takes it over', () => {
  const typed = () => {
    const b = twoBanks();
    b.type('1020 CHF 5000.00; 1025 EUR 1000.00');
    assert.equal(b.point().status, 'done');
    return b;
  };
  const lapsed = (b, name) => {
    b.goTo('2027-03-01');
    const line = b.point().figures.lines[1];
    assert.deepEqual([b.point().lines[1], line.proposal?.minor, line.proposal?.by, line.proposal?.at], ['1025 EUR missing 100000 - -', 100000, 'studio', '2027-02-15T09:00:00.000Z'], name);
    const taken = b.type('1025 EUR 1000.00');
    assert.deepEqual([taken.status, taken.figures.lines[1].proposal, taken.figures.lines[1].at], ['done', undefined, '2027-03-01T09:00:00.000Z'], name);
  };
  const joined = typed();
  joined.must('create_bank_account', { name: 'Drittkonto', iban: IBAN[2], currency: 'EUR', ledgerAccountId: joined.acc('1025') });
  lapsed(joined, 'another bank account joined');
  const iban = typed();
  iban.must('update_bank_account', { bankAccountId: iban.bankId.Zweitkonto, iban: IBAN[2] });
  lapsed(iban, 'another IBAN');
  const named = typed();
  named.must('update_bank_account', { bankAccountId: named.bankId.Zweitkonto, name: 'Reserve' });
  assert.equal(named.point().status, 'done', 'another name is the same bank account');

  const unclear = unclearBook();
  unclear.type('1020 CHF 5000.00; 1025 EUR 1000.00 ok');
  assert.equal(unclear.point().status, 'done');
  unclear.must('update_bank_account', { bankAccountId: unclear.bankId.Zweitkonto, iban: IBAN[2] });
  assert.deepEqual([unclear.point().lines[1], unclear.point().figures.lines[1].proposal.minor], ['1025 EUR unclear - - -', 100000], 'a confirmation too');
  unclear.refused('1025 EUR ok', 'bank_line_not_confirmable', 'no_bank_figure');
  assert.equal(unclear.type('1025 EUR 1000.00 ok').status, 'done', 'one act');
});

test('a text without its bank accounts counts on a line with one of them, and is a proposal on a line with two', () => {
  const b = banks([['1020', 'CHF', 'Alltag']]);
  b.put('2026-01-10', '1020', 5000);
  b.start();
  b.oldRow('1020 CHF 5000.00');
  assert.equal(b.point().status, 'done');
  b.must('create_bank_account', { name: 'Sparen', iban: IBAN[1], currency: 'CHF', ledgerAccountId: b.acc('1020') });
  assert.deepEqual([b.point().lines, b.point().figures.lines[0].proposal.minor], [['1020 CHF missing 500000 - -'], 500000]);
  // Whoever writes the fingerprint into the text gets the one of the bank accounts that stand there now.
  assert.equal(b.type('1020 CHF 5000.00 @000000000000').status, 'done');
  assert.match(b.rawTexts().at(-1).ref, /^1020 CHF 5000\.00 @(?!0{12})[0-9a-f]{12}$/);
});

test('a list without a line is open and names the way out; set aside it is not applicable, never green', () => {
  const b = banks([]);
  b.db.prepare("DELETE FROM account WHERE workspace_id = ? AND number = '1020'").run(b.workspaceId);
  b.start();
  const { status, result, reason, lines } = b.point();
  assert.deepEqual([status, result, reason, lines, b.item(TYPED).status], ['open', 'unavailable', 'no_bank_line', [], 'excluded']);
  b.must('checklist_item_skip', { runId: b.runId, itemId: POINT });
  assert.equal(b.item().status, 'skipped');
});

test('a number with a space and an account of another type are on the list; beside its twin the space is written as _', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'CHF', 'Zweitkonto']]);
  b.must('create_account', { number: '1021', name: 'Kontokorrent', type: 'liability' });
  b.must('create_account', { number: '1026', name: 'Alt', type: 'asset' });
  for (const n of ['1021', '1025', '1026']) b.put('2026-01-10', n, 100);
  b.db.prepare("UPDATE account SET number = '10 26' WHERE id = ?").run(b.acc('1026'));
  b.start();
  assert.deepEqual(b.point().figures.missing, ['1021 CHF', '1025 CHF', '1026 CHF']);
  b.db.prepare("UPDATE account SET number = '10 25' WHERE number = '10 26' AND workspace_id = ?").run(b.workspaceId);
  assert.deepEqual(b.point().figures.missing, ['1021 CHF', '1025 CHF', '10_25 CHF']);
  assert.equal(b.type('1021 CHF 100.00; 1025 CHF 100.00').status, 'open', 'one figure does not answer for two accounts');
  assert.equal(b.type('10_25 CHF 100.00').status, 'done');
});

test('a changed currency is never green by itself', () => {
  const book = (from, to) => {
    const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', from, 'Zweitkonto']]);
    b.put('2025-01-10', '1025', 1000, from, '0.9000');
    if (from === 'EUR') b.must('post_entry', b.entry('2025-02-10', '2800', '1025', 900, { currency: 'EUR', fxRate: '1.0000' }));
    changeUsed(b, { bankAccountId: b.bankId.Zweitkonto, currency: to });
    return b.start().point().lines;
  };
  assert.deepEqual(book('CHF', 'EUR'), ['1025 EUR unclear - - -']);
  assert.deepEqual(book('EUR', 'CHF'), ['1025 CHF missing 0 - -'], '100 euros are left at no francs');
});

test('a line names its bank accounts with their IBAN, and how many bank lines wait to be booked', () => {
  const b = twoBanks();
  b.statement('Zweitkonto', 'EUR', 920);
  const line = (id, date) =>
    b.db
      .prepare("INSERT INTO bank_txn (id, workspace_id, bank_account_id, statement_id, entry_key, amount_minor, currency, credit_debit, booking_date, classification, created_at) VALUES (?, ?, ?, 'st_1', ?, 4000, 'EUR', 'DBIT', ?, 'debit', '2027-01-02T00:00:00.000Z')")
      .run(id, b.workspaceId, b.bankId.Zweitkonto, id, date);
  line('t1', '2026-12-30');
  line('t2', '2027-01-02');
  const [first, second] = b.point().figures.lines;
  assert.deepEqual(first.banks, [{ bankAccountId: b.bankId.Hauptkonto, name: 'Hauptkonto', iban: IBAN[0] }]);
  assert.deepEqual([first.openBankLines, second.status, second.openBankLines], [undefined, 'differs', 1]);
});

test('an empty account that did not move is not asked for; one that moved is; the setting shows the first quietly', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Leer'], ['1026', 'CHF', 'Durchgang']]);
  b.put('2026-01-10', '1020', 5000);
  b.put('2026-02-10', '1026', 100);
  b.post('2026-03-10', '2800', '1026', 100);
  b.start();
  assert.deepEqual(b.point().lines, ['1020 CHF missing 500000 - -', '1026 CHF missing 0 - -']);
  assert.equal(b.type('1020 CHF 5000.00; 1026 CHF 0.00').status, 'done');
  b.must('settings_set', { key: 'closing.empty_bank_accounts', value: 'show' });
  const shown = b.point();
  assert.deepEqual([shown.status, shown.figures.missing, shown.lines[1], shown.figures.lines.map((l) => l.quiet)], ['done', [], '1025 EUR empty 0 - -', [undefined, true, undefined]]);
  b.statement('Leer', 'EUR', 30);
  assert.deepEqual([b.point().status, b.point().figures.differs], ['open', ['1025 EUR']], 'money the bank knows and the books do not');
  b.must('settings_set', { key: 'closing.empty_bank_accounts', value: 'hide' });
  assert.deepEqual([b.point().figures.differs, b.point().lines.length], [['1025 EUR'], 3], 'hidden or not, it is judged the same');
});

test('a statement decides over a typed figure, which is named; one that ends before the day or begins after it says nothing', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00; 1025 EUR 1000.00');
  b.statement('Zweitkonto', 'EUR', 1, { from: '2026-12-01', to: '2026-12-30' });
  b.statement('Zweitkonto', 'EUR', 2, { from: '2027-01-01', to: '2027-01-31' });
  assert.equal(b.point().lines[1], '1025 EUR equal 100000 100000 typed');
  b.statement('Zweitkonto', 'EUR', 990);
  assert.deepEqual([b.point().result, b.point().lines[1], b.point().figures.lines[1].typedMinor], ['fail', '1025 EUR differs 100000 99000 statement', 100000]);
  assert.equal(b.type('1025 EUR 990.00').figures.lines[1].typedMinor, undefined);
  assert.equal(b.point().lines[1], '1025 EUR differs 100000 99000 statement');
});

test('a business year that ends in June reads the bank on the 30th of June', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Zweitkonto']], { at: '2027-08-15', fiscalYearStart: '07-01' });
  b.put('2026-07-10', '1020', 5000);
  b.put('2026-06-10', '1025', 1000, 'EUR');
  b.put('2027-07-02', '1025', 5, 'EUR');
  b.start('2026');
  assert.equal(b.point().figures.asOf, '2027-06-30');
  b.statement('Zweitkonto', 'EUR', 1000, { from: '2027-06-01', to: '2027-06-30' });
  assert.deepEqual(b.point().lines, ['1020 CHF missing 500000 - -', '1025 EUR equal 100000 100000 statement']);
});

test('a row signed off before counts for 1020 only, by the old rule, and survives the first new line', () => {
  for (const [ref, minor] of [["5'000.00", 500000], ['5000', 5000], ['5000,00', 500000]]) {
    const b = twoBanks();
    b.oldRow(ref);
    assert.deepEqual(b.point().figures.lines.map((l) => l.bankMinor), [minor, undefined], ref);
    assert.deepEqual(b.point().figures.missing, ['1025 EUR'], ref);
  }
  const b = twoBanks();
  b.oldRow('5000.00');
  assert.equal(b.type('1025 EUR 1000.00').status, 'done');
  assert.equal(b.stored(), '1020 CHF 5000.00; 1025 EUR 1000.00');
  assert.equal(b.point().figures.lines[0].at, '2027-01-05T09:00:00.000Z');
  const words = twoBanks();
  words.oldRow('laut Auszug');
  assert.deepEqual(words.point().figures.missing, ['1020 CHF', '1025 EUR']);
});

test('an account number an older version stored with a space takes its figure too', () => {
  const b = twoBanks('CHF');
  b.db.prepare("UPDATE account SET number = '10 25' WHERE workspace_id = ? AND id = ?").run(b.workspaceId, b.acc('1025'));
  assert.deepEqual(b.point().figures.missing, ['1020 CHF', '1025 CHF']);
  assert.equal(b.type('1020 CHF 5000.00; 1025 CHF 1000.00').status, 'done');
});

test('an agent does not type and does not confirm; its prompt lists the lines and says that a person signs', () => {
  const b = twoBanks();
  for (const ref of ['1020 CHF 5000.00', '1025 EUR ok']) {
    const res = b.callAs('agent', 'checklist_item_complete', { runId: b.runId, itemId: TYPED, evidence: { kind: 'signoff', ref } });
    assert.deepEqual([res.ok, res.error, (res.details ?? res).reason], [false, 'capability_forbidden', 'needs_a_person']);
  }
  b.type('1020 CHF 5000.00');
  const { text } = renderPromptOverActions({ ...b.deps, actor: 'agent' }, 'checklist_year_close', { workspaceId: b.workspaceId, period: '2026' });
  const row = text.split('\n').find((l) => l.includes(`itemId ${TYPED}`));
  assert.match(row, /The lines: 1020 CHF \(equal\), 1025 EUR \(missing\)\./);
  assert.match(row, /A person types and confirms/);
});

test('two years of one book hold their own figures', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto']]);
  b.put('2025-01-10', '1020', 100);
  b.put('2026-01-10', '1020', 50);
  const first = b.start('2025').runId;
  b.type('100.00');
  b.start('2026');
  assert.deepEqual(b.point().lines, ['1020 CHF missing 15000 - -']);
  b.type('150.00');
  b.runId = first;
  assert.deepEqual([b.point().lines, b.stored()], [['1020 CHF equal 10000 10000 typed'], '1020 CHF 100.00']);
});

test('the row that takes the figures, set aside, takes one again', () => {
  const b = twoBanks();
  b.must('checklist_item_skip', { runId: b.runId, itemId: TYPED });
  assert.deepEqual([b.item(TYPED).status, b.point().status], ['skipped', 'open'], 'the point itself stays open');
  b.type('1020 CHF 5000.00');
  assert.deepEqual([b.item(TYPED).status, b.item(TYPED).skipReason, b.stored()], ['open', null, '1020 CHF 5000.00']);
});

test('another workspace in the same store is never read', () => {
  const a = twoBanks();
  const other = book({ beside: a });
  other.must('create_bank_account', { name: 'Fremd', iban: IBAN[2], currency: 'USD', ledgerAccountId: other.acc('1020') });
  other.post('2026-01-10', '1020', '2800', 7);
  assert.deepEqual(a.type('1020 CHF 5000.00; 1025 EUR 1000.00').lines.length, 2);
  const foreign = other.call('checklist_item_complete', { runId: a.runId, itemId: TYPED, evidence: { kind: 'signoff', ref: '1020 CHF 7.00' } });
  assert.equal(foreign.error, 'not_found');
  // The other company's bank account on 1021 must neither add a line here nor take one away.
  other.must('create_account', { number: '1021', name: 'Fremd', type: 'asset' });
  other.must('create_bank_account', { name: 'Fremd 2', iban: IBAN[1], currency: 'CHF', ledgerAccountId: other.acc('1021') });
  other.post('2026-01-10', '1021', '2800', 9);
  a.must('settings_set', { key: 'closing.empty_bank_accounts', value: 'show' });
  assert.deepEqual(a.point().figures.lines.map((l) => [l.account, l.banks.map((x) => x.name)]), [['1020', ['Hauptkonto']], ['1025', ['Zweitkonto']]]);
});

test('nothing posted is touched by typing, confirming or taking back', () => {
  const b = unclearBook();
  const before = b.journal();
  b.type('1020 CHF 5000.00; 1025 EUR 1000.00 ok');
  b.type('1025 EUR open');
  b.type('1025 EUR empty');
  assert.equal(b.journal(), before);
});

/** Walk the run to its seal: set aside what may be set aside, sign what has to be signed, then seal. */
function seal(b) {
  const done = (i) => ['done', 'skipped', 'excluded'].includes(i.status);
  for (let round = 0; round < 60; round += 1) {
    const { items } = b.must('checklist_get', { runId: b.runId });
    const row = items.find((i) => i.itemId === 'year_sealed');
    if (row.blockedBy === null) break;
    const next = items.find((i) => !done(i) && i.blockedBy === null && i.itemId !== 'year_sealed');
    assert.ok(next, `nothing left to do, blocked by ${row.blockedBy}`);
    if (!next.undeletable) b.must('checklist_item_skip', { runId: b.runId, itemId: next.itemId });
    else if (next.signoffKind === 'statements_signoff') b.must('checklist_item_complete', { runId: b.runId, itemId: next.itemId, evidence: { kind: 'statements_signoff' } });
    else if (next.signoffKind === 'gv_attestation') b.must('checklist_item_complete', { runId: b.runId, itemId: next.itemId, evidence: { kind: 'gv_attestation', ref: '2027-02-15' } });
    else if (next.verb === 'lock_period') b.must('lock_period', { period: '2026', kind: 'soft' });
    else assert.fail(`no way past ${next.itemId}`);
  }
  b.must('close_year', { year: '2026', runId: b.runId, missingRatesSeen: ['EUR'] });
}

test('a sealed year keeps the answer it was sealed with, and its lines take no more', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00; 1025 EUR 1000.00');
  const sealedWith = b.item().validationResult;
  seal(b);
  b.statement('Zweitkonto', 'EUR', 1);
  b.must('settings_set', { key: 'closing.empty_bank_accounts', value: 'show' });
  b.must('create_bank_account', { name: 'Neu', iban: IBAN[2], currency: 'USD', ledgerAccountId: b.acc('1020') });
  assert.deepEqual([b.item().status, b.item().validationResult, b.item().evidence], ['done', sealedWith, null]);
  b.refused('1025 EUR 1.00', 'year_already_closed', undefined);
  for (const itemId of [TYPED, POINT]) assert.equal(b.call('checklist_item_reopen', { runId: b.runId, itemId }).error, 'year_already_closed', itemId);
});

test('a year sealed before this rule is read by the old one and does not open', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00; 1025 EUR 1000.00');
  seal(b);
  // As the update finds it: no answer stored, one old figure for 1020.
  b.db.prepare('UPDATE period_lock SET sealed_answer = NULL WHERE workspace_id = ?').run(b.workspaceId);
  b.db.prepare("UPDATE checklist_signoff SET voided_at = '2027-02-16', void_reason = 'test' WHERE workspace_id = ? AND run_id = ? AND voided_at IS NULL AND kind = 'validation_acknowledged'").run(b.workspaceId, b.runId);
  b.oldRow('5000.00');
  assert.deepEqual([b.item().status, b.item().validationResult.figures.typedMinor, b.item(TYPED).status], ['done', 500000, 'done']);
});

test('a year sealed without a run keeps its answer too: a run given up before never turns green without a comparison', () => {
  const b = twoBanks();
  b.statement('Hauptkonto', 'CHF', 5000);
  const open = b.item().validationResult;
  assert.equal(open.result, 'unavailable');
  b.must('checklist_abandon', { runId: b.runId, reason: 'direkt abgeschlossen' });
  b.must('close_year', { year: '2026', missingRatesSeen: ['EUR'] });
  assert.deepEqual([b.item().status, b.item().validationResult], ['open', open]);
  const bare = banks([['1020', 'CHF', 'Hauptkonto'], ['1025', 'EUR', 'Zweitkonto']]);
  bare.put('2026-01-10', '1020', 5000);
  bare.put('2026-05-10', '1025', 1000, 'EUR');
  bare.statement('Hauptkonto', 'CHF', 5000);
  bare.must('close_year', { year: '2026', missingRatesSeen: ['EUR'] });
  const point = bare.must('closing_get', { period: '2026' }).checklist.items.find((i) => i.itemId === POINT);
  assert.deepEqual([point.status, point.validationResult.figures.missing], ['open', ['1025 EUR']]);
});

test('an account number with a semicolon in it can be answered like any other', () => {
  const b = banks([['1020', 'CHF', 'Hauptkonto'], ['1025;1', 'CHF', 'Zweitkonto']]);
  b.put('2026-01-10', '1020', 5000);
  b.put('2026-05-10', '1025;1', 1000);
  b.start();
  assert.equal(b.type('1020 CHF 5000.00; 1025_1 CHF 1000.00').status, 'done', 'typed as the refusal offers it');
  assert.deepEqual(b.refused('1025;1 CHF 1000.00', 'invalid_bank_figure', 'unknown_account').lines, ['1020 CHF', '1025_1 CHF']);
  // An account that is really called so keeps its number, and one figure never answers for two accounts.
  const two = banks([['1020', 'CHF', 'Hauptkonto'], ['1025;1', 'CHF', 'Zweitkonto'], ['1025_1', 'CHF', 'Drittkonto']]);
  two.put('2026-01-10', '1020', 5000);
  two.put('2026-05-10', '1025;1', 700);
  two.put('2026-05-10', '1025_1', 700);
  two.start();
  assert.deepEqual(two.point().figures.lines.map((l) => [l.account, l.key]), [['1020', '1020 CHF'], ['1025_1', '1025_1 CHF'], ['1025;1', '1025_1_2 CHF']]);
  assert.equal(two.type('1020 CHF 5000.00; 1025_1 CHF 700.00').status, 'open');
  assert.equal(two.type('1025_1_2 CHF 700.00').status, 'done');
});

test('no automation rule types or confirms a figure of the bank, whichever road it takes', () => {
  const b = unclearBook();
  b.type('1020 CHF 5000.00');
  const input = (itemId) => ({ runId: b.runId, itemId, evidence: { kind: 'signoff', ref: '1025 EUR 1000.00 ok' } });
  const rule = (name, action) => b.call('create_automation_rule', { name, trigger: { event: 'contact.created' }, action });
  const direct = rule('direkt', { tool: 'checklist_item_complete', inputTemplate: input(TYPED) });
  assert.deepEqual([direct.ok, direct.error], [false, 'template_not_automatable']);
  assert.equal(rule('Umweg', { tool: 'checklist_item_complete', inputTemplate: input('{{input.name}}') }).ok, true);
  assert.equal(rule('Aufruf', { tool: 'call_tool', inputTemplate: { name: 'checklist_item_complete', arguments: { workspaceId: b.workspaceId, idempotencyKey: 'k', ...input(TYPED) } } }).ok, false);
  b.must('create_contact', { type: 'company', name: TYPED, partyRole: 'vendor' });
  assert.deepEqual(b.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ?').all(b.workspaceId).map((r) => [r.status, r.error_code]), [['failed', 'template_not_automatable']]);
  assert.deepEqual([b.point().lines[1], b.stored()], ['1025 EUR unclear - - -', '1020 CHF 5000.00']);
  for (const itemId of [POINT, TYPED]) {
    const skip = rule('beiseite', { tool: 'checklist_item_skip', inputTemplate: { runId: b.runId, itemId, reason: 'x' } });
    assert.deepEqual([skip.ok, skip.error], [false, 'template_not_automatable'], itemId);
  }
});

test('statements that arrived for an account nobody registered are counted: the last word on each file', () => {
  const b = twoBanks();
  b.db.exec('PRAGMA foreign_keys = OFF');
  let n = 0;
  const heard = (table, ref, kind, reason) => {
    n += 1;
    const extra = table === 'ebics_order_log' ? ['order_type', 'BTD'] : ['kind', 'statements'];
    b.db.prepare(`INSERT INTO ${table} (id, workspace_id, connection_id, order_ref, direction, ${extra[0]}, related_kind, status, bank_reason, occurred_at) VALUES (?, ?, 'c', ?, 'download', ?, ?, 'ok', ?, '2027-01-02')`).run(`o${n}`, b.workspaceId, ref, extra[1], kind, reason);
  };
  heard('ebics_order_log', 'm1', 'member_outcome', 'unmatched_account');
  heard('ebics_order_log', 'm2', 'member_outcome', 'unmatched_account');
  heard('ebics_order_log', 'm2', 'member_outcome', 'imported');
  heard('managed_order_log', 'c-stmt-1', 'unmatched_statement', IBAN[2]);
  heard('managed_order_log', 'c-stmt-2', 'unmatched_statement', IBAN[2]);
  heard('managed_order_log', 'c-stmt-2', 'bank_statement', null);
  assert.equal(b.point().figures.unmatchedStatements, 2);
});

test('a line set aside with the whole point asks for nothing more', () => {
  const b = twoBanks();
  b.type('1020 CHF 5000.00');
  b.must('checklist_item_skip', { runId: b.runId, itemId: POINT, reason: 'Sperrkonto, kein Auszug' });
  assert.deepEqual([b.item().status, b.item(TYPED).status], ['skipped', 'excluded']);
  b.must('checklist_item_reopen', { runId: b.runId, itemId: POINT });
  assert.equal(b.point().lines[0], '1020 CHF equal 500000 500000 typed', 'what was typed is still there');
});

test('the row that takes the figures is no open step of its own once no line asks a person', () => {
  const b = twoBanks();
  const step = () => {
    const s = b.must('closing_get', { period: '2026' }).steps.find((x) => x.stepId === 'bank_balance');
    return [s.state, s.code, b.item(TYPED).status];
  };
  assert.deepEqual(step(), ['open', 'items_open', 'open']);
  b.must('checklist_item_skip', { runId: b.runId, itemId: POINT });
  assert.deepEqual(step(), ['not_needed', 'not_applicable', 'excluded'], 'one click sets the whole step aside');
  b.must('checklist_item_reopen', { runId: b.runId, itemId: POINT });
  assert.deepEqual(step(), ['open', 'items_open', 'open']);
  b.statement('Hauptkonto', 'CHF', 5000);
  b.statement('Zweitkonto', 'EUR', 1000);
  assert.deepEqual(step(), ['done', 'complete', 'excluded'], 'the statements answered it');
  assert.equal(b.say('1025 EUR 990.00').ok, true, 'a figure is still taken');
});
