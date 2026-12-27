/**
 * D327 (A03 §3a): what a FILED VAT RETURN locks.
 *
 * The owner decided it on 23.12.2026: after a return is filed, a booking without tax code, VAT account or turnover
 * account still passes until the year is closed. The other half is the one that carries the money: a figure of the
 * filed quarter may never move. So every test here reads the return of Q4 before and after, through `vat_return`.
 *
 * The first test is the benchmark's reproduction `lock-vat-closing` (`books-a.mjs`, 23.12.2026).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, c } from '../support/year-end-book.mjs';

const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
const DAY = '2026-12-31';

/** A book with VAT, a sale and a purchase in Q4. */
function vatBook(options = {}) {
  const b = book(options);
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: options.timing ?? 'soll' });
  b.post('2026-01-10', '1020', '2800', 100000);
  b.post('2026-02-01', '1500', '1020', 9600);
  b.sale = b.must('post_entry', b.entry('2026-11-10', '1100', '3200', 1000, {
    lines: [
      { account: b.acc('1100'), debit: c(1081) },
      { account: b.acc('3200'), credit: c(1000), taxCode: 'UST81' },
      { account: b.acc('2200'), credit: c(81) },
    ],
  })).entryId;
  b.plain = b.post('2026-11-20', '6500', '1020', 50).entryId;
  return b;
}

const figures = (b) => {
  const r = b.must('vat_return', Q4);
  return JSON.stringify([r.lines, r.payableMinor ?? null, r.netVat ?? null, r.totals ?? null]);
};

/** File Q4, then hand back a check that neither the return nor the entries that stood have moved. */
function fileQ4(b) {
  const before = figures(b);
  const stood = b.journal().slice(0, -1);
  b.must('vat_mark_filed', { period: '2026-Q4' });
  return () => {
    assert.equal(figures(b), before, 'a figure of the filed return moved');
    assert.ok(b.journal().startsWith(stood), 'an entry that stood before the filing changed');
  };
}

const refusedForVat = (res, why, label) => {
  assert.equal(res.ok, false, `${label} went into the filed quarter`);
  assert.equal(res.error, 'period_locked', `${label}: ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'vat_filed', label);
  assert.equal(res.touchesVat?.why, why, `${label}: ${JSON.stringify(res.touchesVat)}`);
};

test('D327: depreciation, accrual, provision and currency revaluation of 31.12. pass after Q4 is filed', () => {
  const b = vatBook();
  // A EUR loan, so there is something to value at the year end.
  b.post('2026-06-15', '1020', '2450', 10000, { currency: 'EUR', fxRate: '0.9600' });
  b.rate('0.9000', DAY);
  const accrual = b.must('accrual_create', { kind: 'accrued_expense', periodEnd: DAY, amountMinor: c(1800), contraAccount: '6500', description: 'Strom Dezember' });
  const provision = b.must('provision_create', { reason: 'garantie', periodEnd: DAY, amountMinor: c(5000), provisionAccount: '2330', expenseAccount: '6800', description: 'Garantie' });
  const unmoved = fileQ4(b);

  b.post(DAY, '6800', '1500', 1200);
  b.must('accrual_post', { accrualId: accrual.accrual.id });
  b.must('provision_post', { provisionId: provision.provision.id });
  b.must('post_fx_revaluation', { periodEnd: DAY });
  unmoved();
});

test('D327: every line that touches VAT is refused, and the refusal names the line', () => {
  const b = vatBook();
  const unmoved = fileQ4(b);
  const before = b.journal();
  const cases = [
    ['a sale with a tax code', { lines: [{ account: b.acc('1100'), debit: c(1081) }, { account: b.acc('3200'), credit: c(1000), taxCode: 'UST81' }, { account: b.acc('2200'), credit: c(81) }] }, 'tax_code'],
    ['Vorsteuer on 1171', b.entry(DAY, '1171', '1020', 10), 'vat_account'],
    ['Vorsteuer on 1170', b.entry(DAY, '1170', '1020', 10), 'vat_account'],
    ['Umsatzsteuer on 2200', b.entry(DAY, '1020', '2200', 10), 'vat_account'],
    ['the settlement account 2201', b.entry(DAY, '2201', '1020', 10), 'vat_account'],
    ['turnover without a code', b.entry(DAY, '1020', '3200', 10), 'turnover_account'],
    ['a turnover reduction without a code', b.entry(DAY, '3800', '1100', 10), 'turnover_account'],
  ];
  for (const [label, input, why] of cases) {
    refusedForVat(b.call('post_entry', { ...b.entry(DAY, '1020', '6500', 1), ...input }), why, label);
  }
  assert.equal(b.journal(), before);
  unmoved();
});

test('D327: a zero-rated and an exempt code count as VAT too, on any account', () => {
  const b = vatBook();
  const codes = b.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND rate_bp = 0 AND kind <> 'none' ORDER BY code").all(b.workspaceId).map((r) => r.code);
  assert.ok(codes.length > 0, 'the seeded codes carry a zero rate');
  const unmoved = fileQ4(b);
  let judged = 0;
  for (const code of codes) {
    const res = b.call('post_entry', b.entry(DAY, '1020', '6500', 10, {
      lines: [{ account: b.acc('1020'), debit: c(10) }, { account: b.acc('6500'), credit: c(10), taxCode: code }],
    }));
    assert.equal(res.ok, false, `${code} went into the filed quarter`);
    if (res.error === 'period_locked') judged += 1;
  }
  assert.ok(judged > 0, 'no zero-rated code reached the period check');
  unmoved();
});

test('D327: an income account outside class 3 counts once its own default code declares it', () => {
  const b = vatBook();
  const unmarked = vatBook();
  fileQ4(unmarked);
  unmarked.post(DAY, '1020', '8514', 10);
  b.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '8514'").run(b.workspaceId);
  const unmoved = fileQ4(b);
  refusedForVat(b.call('post_entry', b.entry(DAY, '1020', '8514', 10)), 'turnover_account', 'income with a default code');
  unmoved();
});

test('D327: a reversal is judged by what it mirrors', () => {
  const b = vatBook();
  const unmoved = fileQ4(b);
  refusedForVat(b.call('reverse_entry', { entryId: b.sale, date: DAY }), 'tax_code', 'the reversal of a sale');
  b.must('reverse_entry', { entryId: b.plain, date: DAY });
  // The correction of the sale is a reversal in the open quarter.
  b.must('reverse_entry', { entryId: b.sale, date: '2027-01-15' });
  unmoved();
});

test('D327: a draft is judged when it is booked, and stays a draft when refused', () => {
  const b = vatBook();
  const linesOf = (debit, credit) => [{ account: b.acc(debit), debit: c(20) }, { account: b.acc(credit), credit: c(20) }];
  const draft = (debit, credit) => b.must('save_draft', { date: DAY, description: 'Entwurf', lines: linesOf(debit, credit) }).entryId;
  const turnover = draft('1100', '3200');
  const plain = draft('6500', '1020');
  const unmoved = fileQ4(b);
  const promote = (entryId, debit, credit) => b.call('post_entry', { entryId, date: DAY, source: 'manual', lines: linesOf(debit, credit) });
  refusedForVat(promote(turnover, '1100', '3200'), 'turnover_account', 'a promoted draft');
  assert.equal(b.db.prepare('SELECT status FROM journal_entry WHERE workspace_id = ? AND id = ?').get(b.workspaceId, turnover).status, 'draft');
  assert.equal(promote(plain, '6500', '1020').ok, true);
  unmoved();
});

test('D327: an agent has no way around it, neither directly nor through an approved proposal', () => {
  const b = vatBook();
  // Over the transport an agent uses, where the gate turns a booking into a proposal for a person.
  let n = 0;
  const agent = (name, input) => handleRest(name, { workspaceId: b.workspaceId, idempotencyKey: `agent-${(n += 1)}`, ...input }, { ...b.deps, actor: 'agent' }).body;
  const early = agent('post_entry', b.entry(DAY, '1020', '3200', 10));
  assert.equal(early.drafted, true, JSON.stringify(early).slice(0, 300));
  const unmoved = fileQ4(b);
  const late = agent('post_entry', b.entry(DAY, '1020', '3200', 10));
  refusedForVat(b.call('approve_drafted_action', { actionId: early.actionId }), 'turnover_account', 'a proposal from before the filing');
  if (late.drafted === true) refusedForVat(b.call('approve_drafted_action', { actionId: late.actionId }), 'turnover_account', 'a proposal from after it');
  else refusedForVat(late, 'turnover_account', 'a booking of an agent');
  const plain = agent('post_entry', b.entry(DAY, '6500', '1020', 10));
  assert.equal(plain.drafted, true, JSON.stringify(plain).slice(0, 300));
  b.must('approve_drafted_action', { actionId: plain.actionId });
  unmoved();
});

test('D327: `periods.vat_filed_lock` = all locks every booking, as before', () => {
  const b = vatBook();
  assert.equal(b.must('settings_get', { key: 'periods.vat_filed_lock' }).setting.value, 'closing_entries');
  b.must('settings_set', { key: 'periods.vat_filed_lock', value: 'all', reason: 'Treuhand verlangt es' });
  const unmoved = fileQ4(b);
  const res = b.call('post_entry', b.entry(DAY, '6800', '1500', 1200));
  assert.equal(res.error, 'period_locked');
  assert.equal(res.reason, 'vat_filed');
  assert.equal(res.touchesVat, undefined, 'nothing about this booking touches VAT');
  unmoved();
});

test('D327: an agent does not turn the setting by itself', () => {
  const b = vatBook();
  const res = b.callAs('agent', 'settings_set', { key: 'periods.vat_filed_lock', value: 'all', reason: 'x' });
  assert.ok(res.ok === false || res.actionId !== undefined, JSON.stringify(res).slice(0, 300));
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'periods.vat_filed_lock'").get(b.workspaceId).n, 0);
});

test('D327: a sealed year stays shut, whatever the setting says', () => {
  const b = vatBook();
  for (const q of ['Q1', 'Q2', 'Q3', 'Q4']) b.must('vat_mark_filed', { period: `2026-${q}` });
  b.must('close_year', { year: '2026' });
  const before = b.journal();
  for (const [debit, credit] of [['6800', '1500'], ['6500', '1020'], ['1020', '3200']]) {
    for (const date of [DAY, '2026-05-15']) {
      const res = b.call('post_entry', b.entry(date, debit, credit, 10));
      assert.equal(res.error, 'period_locked', `${debit}/${credit} on ${date}`);
      assert.equal(res.touchesVat, undefined);
    }
  }
  assert.equal(b.call('reverse_entry', { entryId: b.plain, date: DAY }).error, 'period_locked');
  assert.equal(b.journal(), before);
});

test('D327: a lock on the year refuses the booking a filed month would let through', () => {
  for (const kind of ['soft', 'hard']) {
    const b = vatBook();
    fileQ4(b);
    b.must('lock_period', { period: '2026', kind, reason: 'Revision' });
    const res = b.call('post_entry', b.entry(DAY, '6800', '1500', 1200));
    assert.deepEqual([res.error, res.period, res.kind, res.reason], ['period_locked', '2026', kind, 'Revision']);
    b.must('unlock_period', { period: '2026' });
    b.post(DAY, '6800', '1500', 1200);
  }
});

test('D327: a month a person had closed before the filing stays closed after it, and only their own lock comes off', () => {
  for (const kind of ['soft', 'hard']) {
    const b = vatBook();
    b.must('lock_period', { period: '2026-12', kind, reason: 'geprüft' });
    const unmoved = fileQ4(b);
    const row = () => b.must('list_period_locks').locks.find((l) => l.period === '2026-12');
    assert.deepEqual([row().kind, row().reason, row().ownLock], ['hard', 'vat_filed', { kind, reason: 'geprüft' }]);
    const shut = b.call('post_entry', b.entry(DAY, '6800', '1500', 1200));
    assert.deepEqual([shut.error, shut.kind, shut.reason], ['period_locked', kind, 'geprüft']);
    // November had no lock of its own.
    b.post('2026-11-30', '6800', '1500', 100);

    const off = b.must('unlock_period', { period: '2026-12' });
    assert.deepEqual(off.stillLocked, { kind: 'hard', reason: 'vat_filed' });
    assert.deepEqual([row().kind, row().reason, row().ownLock], ['hard', 'vat_filed', null]);
    b.post(DAY, '6800', '1500', 1200);
    refusedForVat(b.call('post_entry', b.entry(DAY, '1020', '3200', 10)), 'turnover_account', 'turnover after the own lock came off');
    // The filing itself never comes off.
    assert.equal(b.call('unlock_period', { period: '2026-12' }).ok, false);
    unmoved();
  }
});

test('D327: a person can close a filed month to the rest as well, and take that back', () => {
  const b = vatBook();
  fileQ4(b);
  b.must('lock_period', { period: '2026-12', kind: 'soft' });
  assert.equal(b.call('post_entry', b.entry(DAY, '6800', '1500', 1200)).error, 'period_locked');
  b.must('lock_period', { period: '2026-12', kind: 'hard', reason: 'fertig' });
  assert.equal(b.call('post_entry', b.entry(DAY, '6800', '1500', 1200)).kind, 'hard');
  b.must('unlock_period', { period: '2026-12' });
  b.post(DAY, '6800', '1500', 1200);
});

test('D327: a filing written before the own lock was kept is read from the audit log, the stricter way', () => {
  const b = vatBook();
  b.must('lock_period', { period: '2026-11', kind: 'soft' });
  b.must('lock_period', { period: '2026-10', kind: 'soft' });
  b.must('unlock_period', { period: '2026-10' });
  fileQ4(b);
  // As an older version left the rows.
  b.db.prepare('UPDATE period_lock SET own_kind = NULL, own_reason = NULL WHERE workspace_id = ?').run(b.workspaceId);
  const locks = Object.fromEntries(b.must('list_period_locks').locks.map((l) => [l.period, l.ownLock]));
  assert.deepEqual(locks, { '2026-10': null, '2026-11': { kind: 'hard', reason: null }, '2026-12': null });
  assert.equal(b.call('post_entry', b.entry('2026-11-30', '6800', '1500', 100)).error, 'period_locked');
  b.post('2026-10-31', '6800', '1500', 100);
  b.must('unlock_period', { period: '2026-11' });
  b.post('2026-11-30', '6800', '1500', 100);
});

test('D327: under vereinnahmte Entgelte a payment on what customers or suppliers owe counts as VAT', () => {
  const b = book();
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'ist' });
  b.post('2026-01-10', '1020', '2800', 100000);
  b.must('vat_mark_filed', { period: '2026-Q4' });
  refusedForVat(b.call('post_entry', b.entry(DAY, '1020', '1100', 10)), 'open_items_on_payment', 'a customer pays');
  refusedForVat(b.call('post_entry', b.entry(DAY, '2000', '1020', 10)), 'open_items_on_payment', 'a supplier is paid');
  b.post(DAY, '6800', '1500', 1200);
});

const linesOn = (b, entryId) =>
  b.db.prepare('SELECT a.number FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number').all(entryId).map((r) => r.number);

/** A EUR sale and a EUR purchase with VAT, booked as TILL's own documents book them: the tax lines are in EUR as well. */
function eurSaleAndPurchase(b, tax = ['UST81', 'VST-M']) {
  const eur = { currency: 'EUR', fxRate: '0.9600' };
  b.must('post_entry', { ...b.entry('2026-11-10', '1100', '3200', 1000), ...eur, lines: [
    { account: b.acc('1100'), debit: c(1081), currency: 'EUR' },
    { account: b.acc('3200'), credit: c(1000), currency: 'EUR', taxCode: tax[0] },
    { account: b.acc('2200'), credit: c(81), currency: 'EUR' },
  ] });
  b.must('post_entry', { ...b.entry('2026-11-12', '4000', '2000', 500), ...eur, lines: [
    { account: b.acc('4000'), debit: c(500), currency: 'EUR', taxCode: tax[1] },
    { account: b.acc('1170'), debit: c(40.5), currency: 'EUR' },
    { account: b.acc('2000'), credit: c(540.5), currency: 'EUR' },
  ] });
  b.rate('0.9000', DAY);
}

test('D327: the revaluation of 31.12. passes although foreign documents carried VAT, and leaves the VAT accounts alone', () => {
  const b = vatBook();
  eurSaleAndPurchase(b);
  // D330: 1100 carries a CHF sale booked by hand beside the EUR one, so no items explain it. It is named, and a person
  // decides; the lock is judged on what the revaluation then books.
  assert.deepEqual(b.must('fx_revaluation', { periodEnd: DAY }).unvaluedPositions.map((u) => [u.accountNumber, u.reason]), [['1100', 'items_do_not_match']]);
  b.must('update_account', { accountId: b.acc('1100'), fxRevaluation: 'always' });
  const unmoved = fileQ4(b);
  const reconciled = JSON.stringify(b.must('vat_return', Q4).reconciliation);
  const run = b.must('post_fx_revaluation', { periodEnd: DAY });
  assert.deepEqual(linesOn(b, run.entryId), ['1100', '2000', '6949']);
  unmoved();
  assert.equal(JSON.stringify(b.must('vat_return', Q4).reconciliation), reconciled, 'the return reconciles as before');
  // Taking it back is dated 31.12. too, and is judged the same way.
  b.must('fx_revaluation_reverse', { runId: run.runId });
  unmoved();
});

test('D327: under vereinnahmte Entgelte the revaluation of the open items is no payment, and nothing else is one', () => {
  const b = book();
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'ist' });
  b.post('2026-11-10', '1100', '6500', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.rate('0.9000', DAY);
  const paid = b.post('2026-11-20', '1020', '1100', 10).entryId;
  // D330: a franc booked by hand on 1100 explains no item, so a person says that its EUR are to be valued.
  b.must('update_account', { accountId: b.acc('1100'), fxRevaluation: 'always' });
  b.must('vat_mark_filed', { period: '2026-Q4' });
  // The day after 30.11. lies in the filed quarter too, so the reversal of the revaluation is judged as well.
  b.rate('0.9200', '2026-11-30');
  b.must('post_fx_revaluation', { periodEnd: '2026-11-30' });
  // The reversal of a payment is still about a payment.
  refusedForVat(b.call('reverse_entry', { entryId: paid, date: DAY }), 'open_items_on_payment', 'a payment taken back');
  const run = b.must('post_fx_revaluation', { periodEnd: DAY });
  assert.deepEqual(linesOn(b, run.entryId), ['1100', '6949']);
  b.must('fx_revaluation_reverse', { runId: run.runId });
  // Nobody else can call a booking a revaluation.
  assert.equal(b.call('post_entry', { ...b.entry(DAY, '1020', '1100', 10), source: 'fx' }).error, 'invalid_source');
});

/** TILL computes the return on agreed fees only, so under vereinnahmte Entgelte there is no figure to compare. */
const fileUnder = (b, timing) => {
  if (timing === 'soll') return fileQ4(b);
  b.must('vat_mark_filed', { period: '2026-Q4' });
  return () => {};
};

test('D327: the Delkredere passes after the filing: formed, released, reversed, promoted from a draft, and no figure moves', () => {
  for (const timing of ['soll', 'ist']) {
    const b = vatBook({ timing });
    const linesOf = (n) => [{ account: b.acc('3805'), debit: c(n) }, { account: b.acc('1109'), credit: c(n) }];
    const draft = b.must('save_draft', { date: DAY, description: 'Entwurf', lines: linesOf(25) }).entryId;
    const unmoved = fileUnder(b, timing);
    b.must('post_entry', { entryId: draft, date: DAY, source: 'manual', lines: linesOf(25) });
    const formed = b.post(DAY, '3805', '1109', 50);
    b.post(DAY, '1109', '3805', 20);
    b.must('reverse_entry', { entryId: formed.entryId, date: DAY });
    // Several lines are still the Delkredere as long as they stay on the two accounts.
    b.must('post_entry', b.entry(DAY, '3805', '1109', 70, {
      lines: [
        { account: b.acc('3805'), debit: c(30) },
        { account: b.acc('3805'), debit: c(40) },
        { account: b.acc('1109'), credit: c(70) },
      ],
    }));
    unmoved();
  }
});

test('D327: the filed return does not read the Delkredere, the Umsatzabstimmung shows it as a difference', () => {
  const b = vatBook();
  const difference = () => b.must('vat_annual_reconciliation', { year: '2026' }).umsatz.differenceMinor;
  const unmoved = fileQ4(b);
  assert.equal(difference(), 0);
  b.post(DAY, '3805', '1109', 50);
  assert.equal(difference(), -c(50));
  unmoved();
});

test('D327: only the Delkredere itself passes, whatever an entry calls itself', () => {
  for (const timing of ['soll', 'ist']) {
    const b = vatBook({ timing });
    const unmoved = fileUnder(b, timing);
    const named = { description: 'Delkredere 31.12.' };
    const refused = (lines, why, label) =>
      refusedForVat(b.call('post_entry', b.entry(DAY, '3805', '1109', 50, { ...named, lines })), why, `${label} under ${timing}`);
    const debit = (n, chf, more = {}) => ({ account: b.acc(n), debit: c(chf), ...more });
    const credit = (n, chf, more = {}) => ({ account: b.acc(n), credit: c(chf), ...more });

    refused([debit('3805', 50), credit('1100', 50)], 'turnover_account', 'a write-off');
    refused([debit('3805', 50), credit('1020', 50)], 'turnover_account', '3805 against the bank');
    refused([debit('3200', 50), credit('1109', 50)], 'turnover_account', '1109 against another turnover account');
    refused([debit('3805', 50), credit('3805', 50)], 'turnover_account', '3805 against itself');
    refused([debit('3805', 50), debit('6800', 10), credit('1109', 60)], 'turnover_account', 'a mixed entry');
    const zero = b.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'zero' LIMIT 1").get(b.workspaceId).code;
    refused([debit('3805', 50, { taxCode: zero }), credit('1109', 50)], 'tax_code', 'the Delkredere with a tax code');
    // Each of these hides beside a true Delkredere; a rule widened by one account or one line would let it in.
    refused([debit('3805', 50), credit('1109', 50, { taxCode: zero })], 'turnover_account', 'a tax code on 1109');
    refused([debit('3805', 50), credit('1109', 25), credit('1100', 25)], 'turnover_account', 'a write-off inside a Delkredere');
    refused([debit('3805', 20), debit('3200', 30), credit('1109', 50)], 'turnover_account', 'another turnover account inside a Delkredere');
    // 1109 is no exception among what customers owe: under vereinnahmte Entgelte it is refused by itself.
    const alone = b.call('post_entry', b.entry(DAY, '6800', '1109', 50));
    if (timing === 'soll') assert.equal(alone.ok, true, JSON.stringify(alone));
    else refusedForVat(alone, 'open_items_on_payment', '1109 against an expense account');
    unmoved();
  }
});

test('D327: the Delkredere has no way past the setting `all`, a lock a person set, or a closed year', () => {
  const all = vatBook();
  all.must('settings_set', { key: 'periods.vat_filed_lock', value: 'all', reason: 'Treuhand verlangt es' });
  all.must('vat_mark_filed', { period: '2026-Q4' });
  assert.equal(all.call('post_entry', all.entry(DAY, '3805', '1109', 50)).error, 'period_locked');

  const own = vatBook();
  own.must('vat_mark_filed', { period: '2026-Q4' });
  own.must('close_month', { period: '2026-12' });
  assert.equal(own.call('post_entry', own.entry(DAY, '3805', '1109', 50)).error, 'period_locked');

  const sealed = vatBook();
  for (const q of ['Q1', 'Q2', 'Q3', 'Q4']) sealed.must('vat_mark_filed', { period: `2026-${q}` });
  sealed.must('close_year', { year: '2026' });
  const res = sealed.call('post_entry', sealed.entry(DAY, '3805', '1109', 50));
  assert.equal(res.error, 'period_locked');
  assert.equal(res.reason, 'year_close');
});

test('D327: the month page asks about the last day of the month, whose first days may lie in a sealed year', () => {
  const b = book({ at: '2027-02-15', fiscalYearStart: '07-15' });
  b.must('close_year', { year: '2025' }); // 15.07.2025 to 14.07.2026
  assert.equal(b.call('post_entry', b.entry('2026-07-01', '6500', '1020', 10)).reason, 'year_close');
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  b.must('vat_mark_filed', { period: '2026-Q3' });
  b.post('2026-07-31', '6500', '1020', 10);
  assert.equal(b.must('closing_get', { period: '2026-07' }).lock.takesClosingEntries, true);
});

test('D327: the month page goes on with a filed month, until a person closes it or the setting locks it', () => {
  const b = vatBook();
  const lock = () => b.must('closing_get', { period: '2026-12' }).lock;
  const plan = (n) => b.call('closing_assign', { period: '2026-12', stepId: b.must('closing_get', { period: '2026-12' }).steps[0].stepId, dueAt: `2027-01-1${n}` });
  b.must('vat_mark_filed', { period: '2026-Q4' });
  assert.equal(lock().takesClosingEntries, true);
  assert.equal(plan(0).ok, true);
  b.must('close_month', { period: '2026-12' });
  assert.equal(lock().takesClosingEntries, false);
  assert.equal(plan(1).error, 'period_locked');
  b.must('reopen_month', { period: '2026-12' });
  assert.equal(lock().takesClosingEntries, true);
  b.must('settings_set', { key: 'periods.vat_filed_lock', value: 'all', reason: 'Test' });
  assert.equal(lock().takesClosingEntries, false);
});

test('D327: under vereinbarte Entgelte a payment passes and moves no figure', () => {
  const b = vatBook();
  const unmoved = fileQ4(b);
  const contact = b.must('create_contact', { partyRole: 'customer', name: 'Kundin Muster AG' }).contact.id;
  const pay = { direction: 'incoming', date: DAY, amountMinor: c(500), bankAccountId: b.acc('1020'), counterpartyKind: 'customer', counterpartyId: contact };
  const preview = b.must('preview_payment', pay);
  assert.equal(preview.preview?.blocker ?? preview.blocker ?? null, null, JSON.stringify(preview).slice(0, 400));
  b.must('record_payment', { ...pay, intent: 'post_payment' });
  unmoved();
});

test('D327: a refused expense advance is not remembered: the same key pays once the month is open', () => {
  const b = vatBook();
  b.must('settings_set', { key: 'spesen.advances', value: 'on' });
  const contactId = b.must('create_contact', { partyRole: 'vendor', name: 'Mitarbeiterin Muster' }).contact.id;
  const emp = b.must('hr_employee_upsert', { employee: { firstName: 'Mia', lastName: 'Muster', employmentPct: 100, startsOn: '2026-01-01', contactId } });
  const employeeId = emp.employeeId;
  const pay = { employeeId, amountMinor: c(100), bankAccountId: b.acc('1020'), date: DAY, confirm: true, idempotencyKey: 'adv-1' };
  b.must('lock_period', { period: '2026-12', kind: 'soft' });
  assert.equal(b.call('expense_advance_pay', pay).error, 'period_locked');
  b.must('unlock_period', { period: '2026-12' });
  const paid = b.call('expense_advance_pay', pay);
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(b.call('expense_advance_pay', pay).paymentId, paid.paymentId, 'a retry pays nothing twice');
  assert.equal(b.net('1020', '9999-12-31'), c(100000 - 9600 - 50 - 100));
});

test('D327: a retry of a booking into a filed month books once', () => {
  const b = vatBook();
  const unmoved = fileQ4(b);
  const input = { ...b.entry(DAY, '6800', '1500', 1200), idempotencyKey: 'once' };
  const first = b.must('post_entry', input);
  const again = b.must('post_entry', input);
  assert.equal(again.entryId, first.entryId);
  assert.equal(b.net('6800'), c(1200));
  unmoved();
});

test('D327: one workspace\'s filing, setting and own locks say nothing about another\'s', () => {
  const a = vatBook();
  const other = vatBook({ beside: a });
  a.must('settings_set', { key: 'periods.vat_filed_lock', value: 'all', reason: 'nur hier' });
  a.must('lock_period', { period: '2026-12', kind: 'soft' });
  a.must('vat_mark_filed', { period: '2026-Q4' });
  other.post(DAY, '1020', '3200', 10); // nothing filed here
  const unmoved = fileQ4(other);
  other.post(DAY, '6800', '1500', 1200);
  assert.equal(a.call('post_entry', a.entry('2026-11-30', '6800', '1500', 1200)).error, 'period_locked');
  assert.equal(other.must('list_period_locks').locks.find((l) => l.period === '2026-12').ownLock, null);
  // Nor does the audit log, which answers for a filing written before the own lock was kept: `a` has two lock rows here.
  other.db.prepare('UPDATE period_lock SET own_kind = NULL WHERE workspace_id = ?').run(other.workspaceId);
  assert.equal(other.must('list_period_locks').locks.find((l) => l.period === '2026-12').ownLock, null);
  unmoved();
});
