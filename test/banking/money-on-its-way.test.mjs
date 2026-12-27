/**
 * A39 §22: the account for money on its way between two own bank accounts. Every name, IBAN and amount is invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { eurBook } from '../support/fx-year-end.mjs';
import { settingDef } from '../../dist/core/settings/registry.js';
import { camt } from './bank-inbox-support.mjs';

const A = 'CH9300762011623852957';
const B = 'CH5604835012345678009';
const C = 'CH3908704016075473007';

function reading(b) {
  b.line = (ref) => b.must('list_bank_inbox', { status: 'all' }).lines.find((l) => l.entryRef === ref);
  b.legsTo = (ref, number) => ({ kind: 'accounts', legs: [{ accountId: b.acc(number), amountMinor: Math.abs(b.line(ref).amountMinor) }] });
  let n = 0;
  b.bookLine = (ref, target) => b.call('book_bank_line', { bankTxnId: b.line(ref).bankTxnId, target: target ?? b.line(ref).proposal.target, idempotencyKey: `${ref}-${(n += 1)}` });
  b.waits = (asOf) => b.must('bank_account_balances', { asOf }).onItsWay[0];
  // A clock that moves, so an entry and a change of the setting never carry the same moment by accident of the test.
  b.tick = () => {
    let ms = Date.parse('2026-07-31T09:00:00Z');
    b.deps.clock.now = () => new Date((ms += 1000)).toISOString();
  };
  return b;
}

/** Three franc accounts with the given lines of CHF 5'000 each. */
function threeBanks(lines) {
  const b = eurBook({ at: '2026-07-31', bank: false });
  for (const [number, name] of [['1021', 'Bank zwei'], ['1022', 'Bank drei'], ['1091', 'Geld unterwegs'], ['1092', 'Geld unterwegs neu']]) b.must('create_account', { number, name, type: 'asset' });
  [['1020', A], ['1021', B], ['1022', C]].forEach(([number, iban], at) => {
    const bankAccountId = b.must('create_bank_account', { name: `Bank ${number}`, iban, currency: 'CHF', ledgerAccountId: b.acc(number) }).bankAccountId;
    const entries = lines.filter((l) => l.at === at).map(({ at: _at, ...l }) => ({ ...l, amountMinor: 500000 }));
    if (entries.length > 0) b.must('import_camt', { bankAccountId, xml: camt({ statementId: `S${at}`, iban, currency: 'CHF', entries }) });
  });
  return reading(b);
}

/** Two bank accounts; CHF 5'000 leave A on 30 June and reach B on 2 July. */
function twoBanks({ bCurrency = 'CHF', bAmount = 500000, bLine = true, named = true, repeat = false, cBank = false, bEntries, aLines, aAmount = 500000 } = {}) {
  const b = eurBook({ at: '2026-07-31', bank: false });
  for (const [number, name] of [['1021', 'Bank zwei'], ['9100', 'Eröffnungsbilanz'], ['1090', 'Bareinzahlungen'], ['1091', 'Geld unterwegs']]) b.must('create_account', { number, name, type: 'asset' });
  b.rate('0.9400', '2026-06-29');
  b.a = b.must('create_bank_account', { name: 'Hausbank', iban: A, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.b = b.must('create_bank_account', { name: 'Zweitbank', iban: B, currency: bCurrency, ledgerAccountId: b.acc('1021') }).bankAccountId;
  const out = aLines ?? [{ ref: 'A1', amountMinor: aAmount, cd: 'DBIT', iban: B, date: '2026-06-30' }, ...(repeat ? [{ ref: 'A2', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-06-30' }] : [])];
  b.must('import_camt', { bankAccountId: b.a, xml: camt({ statementId: 'SA', iban: A, currency: 'CHF', entries: out }) });
  if (cBank) {
    b.must('create_account', { number: '1022', name: 'Bank drei', type: 'asset' });
    b.c = b.must('create_bank_account', { name: 'Drittbank', iban: C, currency: 'CHF', ledgerAccountId: b.acc('1022') }).bankAccountId;
    b.must('import_camt', { bankAccountId: b.c, xml: camt({ statementId: 'SC', iban: C, currency: 'CHF', entries: [{ ref: 'C1', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-06-30' }] }) });
  }
  if (bLine) b.must('import_camt', { bankAccountId: b.b, xml: camt({ statementId: 'SB', iban: B, currency: bCurrency, entries: bEntries ?? [{ ref: 'B1', amountMinor: bAmount, cd: 'CRDT', iban: A, date: '2026-07-02' }] }) });
  if (named) b.must('settings_set', { key: 'bank.transfer_account', value: '1091', reason: 'Test' });
  return reading(b);
}
const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

test('without the setting a transfer is one entry, as before', () => {
  assert.equal(settingDef('bank.transfer_account').default, '');
  const b = twoBanks({ named: false });
  assert.deepEqual(b.line('A1').proposal.target, b.legsTo('A1', '1021'));
  assert.equal(b.waits('2026-06-30'), undefined);
  ok(b.bookLine('A1'));
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1020')).error, 'transfer_already_booked');
});

test('with it, each side is booked on its own day and the money stands on the account in between', () => {
  const b = twoBanks();
  for (const ref of ['A1', 'B1']) {
    const p = b.line(ref).proposal;
    assert.deepEqual([p.certainty, p.reasonCode, p.target], ['check', 'own_account_transfer', b.legsTo(ref, '1091')], ref);
  }
  ok(b.bookLine('A1'));
  assert.deepEqual([b.waits('2026-06-29').minor, b.waits('2026-06-30').minor], [0, 500000]);
  ok(b.bookLine('B1'));
  assert.deepEqual([b.waits('2026-06-30').minor, b.waits('2026-07-02').minor, b.waits('2026-06-30').accountNumber], [500000, 0, '1091']);
  assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [-500000, 500000, 0]);
});

test('the side that is typed straight onto the other bank account is refused while the money is on its way, in either order', () => {
  for (const [first, second, other] of [['A1', 'B1', '1020'], ['B1', 'A1', '1021']]) {
    const b = twoBanks();
    const booked = ok(b.bookLine(first));
    const refused = b.bookLine(second, b.legsTo(second, other));
    assert.deepEqual([refused.error, refused.entryId, refused.accountNumber], ['transfer_on_its_way', booked.entryId, '1091'], first);
    const seen = b.must('compose_entry', { mode: 'expand', bankTxnId: b.line(second).bankTxnId, target: b.legsTo(second, other) });
    assert.equal(seen.verdict.error, 'transfer_on_its_way', 'the preview says it too');
    ok(b.bookLine(second));
    assert.equal(b.net('1091'), 0);
  }
});

test('two transfers of the same amount: once the first has arrived, only the second is on its way', () => {
  const b = twoBanks({ repeat: true });
  ok(b.bookLine('A1'));
  ok(b.bookLine('B1'));
  // Nothing is on its way, so a person may book the second one directly.
  ok(b.bookLine('A2', b.legsTo('A2', '1021')));
  assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [-1000000, 1000000, 0]);
});

test('taken back, the money is no longer on its way', () => {
  const b = twoBanks();
  ok(b.bookLine('A1'));
  b.must('reopen_bank_line', { bankTxnId: b.line('A1').bankTxnId, reason: 'Test', idempotencyKey: 'back' });
  assert.equal(b.waits('2026-07-31').minor, 0);
  ok(b.bookLine('B1', b.legsTo('B1', '1020')));
});

test('an account TILL has no line of is booked directly: nothing would clear the other', () => {
  const b = twoBanks({ bLine: false });
  assert.deepEqual(b.line('A1').proposal.target, b.legsTo('A1', '1021'));
});

test('a transfer booked in one entry before the setting is still matched by its second line', () => {
  const b = twoBanks({ named: false });
  const booked = ok(b.bookLine('A1', b.legsTo('A1', '1021')));
  b.must('settings_set', { key: 'bank.transfer_account', value: '1091', reason: 'Test' });
  const p = b.line('B1').proposal;
  assert.deepEqual([p.reasonCode, p.reasonParams.entryId], ['own_account_transfer_booked', booked.entryId]);
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1020')).error, 'transfer_already_booked');
});

test('between two currencies each side is booked, and the difference of the rate stays named', () => {
  const b = twoBanks({ bCurrency: 'EUR', bAmount: 530000 });
  ok(b.bookLine('A1'));
  ok(b.bookLine('B1'));
  // CHF 5'000.00 out, EUR 5'300.00 in at 0.94: CHF 4'982.00. CHF 18.00 are left.
  assert.equal(b.waits('2026-07-02').minor, 1800);
  const view = b.must('fx_revaluation', { periodEnd: '2026-07-02' });
  assert.ok(view.leftOut.some((l) => l.accountNumber === '1091' && l.reason === 'transit'), JSON.stringify(view.leftOut));
  assert.equal(view.positions.some((p) => p.accountNumber === '1091'), false);
});

test('the setting is emptied or changed while money is on its way: a reason, and the account stays in use until it is empty', () => {
  for (const next of [null, '1092']) {
    const b = twoBanks({ repeat: true });
    b.must('create_account', { number: '1092', name: 'Geld unterwegs neu', type: 'asset' });
    const change = (reason) => (next === null ? b.call('settings_reset', { key: 'bank.transfer_account', reason, idempotencyKey: `r${reason}` }) : b.call('settings_set', { key: 'bank.transfer_account', value: next, reason, idempotencyKey: `s${reason}` }));
    ok(b.bookLine('A1'));
    const asked = change('');
    assert.deepEqual([asked.error, asked.why, asked.accountNumber, asked.minor], ['reason_required', 'money_on_its_way', '1091', 500000]);
    ok(change('Test'));
    for (const ref of ['A2', 'B1']) assert.deepEqual(b.line(ref).proposal.target, b.legsTo(ref, '1091'), ref);
    assert.deepEqual([b.bookLine('B1', b.legsTo('B1', '1020')).error, b.must('bank_account_balances', { asOf: '2026-07-31' }).onItsWay.at(-1).minor], ['transfer_on_its_way', 500000]);
    ok(b.bookLine('B1'));
    assert.deepEqual(b.must('bank_account_balances', { asOf: '2026-07-31' }).onItsWay.map((a) => [a.accountNumber, a.minor]), next === null ? [] : [['1092', 0]]);
    assert.deepEqual(b.line('A2').proposal.target, b.legsTo('A2', next ?? '1021'), 'empty, so a new transfer follows the new value');
    assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [-500000, 500000, 0]);
  }
});

test('an empty account is changed without a word, and one that never carried a transfer is let go at once', () => {
  const b = twoBanks();
  const set = (value, reason) => b.call('settings_set', { key: 'bank.transfer_account', value, ...(reason === undefined ? {} : { reason }), idempotencyKey: `x${value}${reason}` });
  b.post('2026-06-01', '1300', '9100', 7000);
  ok(set('1300'));
  assert.equal(set('1091').error, 'reason_required');
  ok(set('1091', 'Falsches Konto'));
  assert.deepEqual(b.line('A1').proposal.target, b.legsTo('A1', '1091'));
});

test('a side without a partner in the bank lines does not split the next transfer', () => {
  // The money left A before the book began: an opening on 1091, and only its arrival is a bank line.
  for (const order of [['A2', 'B2'], ['B2', 'A2']]) {
    const b = twoBanks({ aLines: [{ ref: 'A2', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-20' }], bEntries: [{ ref: 'B1', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-02' }, { ref: 'B2', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-21' }] });
    b.post('2026-06-30', '1091', '9100', 5000);
    ok(b.bookLine('B1'));
    b.must('settings_reset', { key: 'bank.transfer_account' });
    for (const ref of order) ok(b.bookLine(ref));
    assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [-500000, 1000000, 0], order.join());
  }
});

test('a side whose line names no account, typed there by hand, is still found after the setting is emptied', () => {
  const b = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', date: '2026-07-01' }] });
  ok(b.bookLine('A1', b.legsTo('A1', '1091')));
  b.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  assert.deepEqual(b.line('B1').proposal.target, b.legsTo('B1', '1091'));
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1020')).error, 'transfer_on_its_way');
});

test('between two currencies a transfer that stands in one entry goes before a side that waits', () => {
  const b = twoBanks({ named: false, bCurrency: 'EUR', aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-01' }, { ref: 'A2', amountMinor: 30000, cd: 'DBIT', iban: B, date: '2026-07-03' }], bEntries: [{ ref: 'B1', amountMinor: 530000, cd: 'CRDT', iban: A, date: '2026-07-02' }] });
  ok(b.bookLine('A1'));
  b.must('settings_set', { key: 'bank.transfer_account', value: '1091' });
  ok(b.bookLine('A2'));
  const p = b.line('B1').proposal;
  assert.deepEqual([p.target, p.reasonCode], [null, 'own_account_transfer_other_currency']);
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1091')).error, 'transfer_in_other_currency');
});

test('at a balance of zero one pair is settled: one credit for two transfers, an opening that names the banks', () => {
  const b = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 300000, cd: 'DBIT', iban: B, date: '2026-07-01' }, { ref: 'A2', amountMinor: 200000, cd: 'DBIT', iban: B, date: '2026-07-01' }] });
  for (const ref of ['A1', 'A2', 'B1']) ok(b.bookLine(ref));
  b.must('settings_reset', { key: 'bank.transfer_account' });
  const o = twoBanks({ aLines: [{ ref: 'A9', amountMinor: 100, cd: 'DBIT', date: '2026-07-20' }] });
  o.must('post_entry', { date: '2026-06-30', description: 'Eröffnung', source: 'manual', lines: [{ account: o.acc('1020'), debit: 100000 }, { account: o.acc('1091'), debit: 500000 }, { account: o.acc('9100'), credit: 600000 }] });
  ok(o.bookLine('B1'));
  o.must('settings_reset', { key: 'bank.transfer_account' });
});

test('money sent and sent back, only one bank booked: a balance of zero is not empty', () => {
  const lines = { aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-01' }, { ref: 'A2', amountMinor: 500000, cd: 'CRDT', iban: B, date: '2026-07-06' }], bEntries: [{ ref: 'B1', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-02' }, { ref: 'B2', amountMinor: 500000, cd: 'DBIT', iban: A, date: '2026-07-05' }] };
  const b = twoBanks(lines);
  for (const ref of ['A1', 'A2']) ok(b.bookLine(ref));
  assert.equal(b.net('1091'), 0);
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1020')).error, 'transfer_on_its_way');
  const asked = b.call('settings_reset', { key: 'bank.transfer_account', idempotencyKey: 'early' });
  assert.deepEqual([asked.error, asked.minor], ['reason_required', 0]);
  b.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  for (const ref of ['B1', 'B2']) {
    assert.deepEqual(b.line(ref).proposal.target, b.legsTo(ref, '1091'));
    ok(b.bookLine(ref));
  }
  assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [0, 0, 0]);
});

test('a transfer between two bank accounts on one ledger account does not keep the account in use', () => {
  const b = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', iban: C, date: '2026-07-01' }] });
  const shared = b.must('create_bank_account', { name: 'Sparkonto', iban: C, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.must('import_camt', { bankAccountId: shared, xml: camt({ statementId: 'SS', iban: C, currency: 'CHF', entries: [{ ref: 'S1', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-02' }] }) });
  for (const ref of ['A1', 'S1']) ok(b.bookLine(ref, b.legsTo(ref, '1091')));
  b.must('settings_reset', { key: 'bank.transfer_account' });
});

test('a side whose line names no account keeps the account in use, a payment to somebody else does not', () => {
  const b = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 500500, cd: 'DBIT', date: '2026-07-01' }] });
  ok(b.bookLine('A1', b.legsTo('A1', '1091')));
  b.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  assert.deepEqual(b.line('B1').proposal.target, b.legsTo('B1', '1091'), 'it arrived less a fee');
  const p = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 500500, cd: 'DBIT', iban: 'CH9100762011623852958', date: '2026-07-01' }] });
  ok(p.bookLine('A1', p.legsTo('A1', '1091')));
  p.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  assert.deepEqual(p.line('B1').proposal.target, p.legsTo('B1', '1020'));
});

test('a fee booked out by hand settles its transfer; between two currencies the rest keeps the account in use', () => {
  const fee = twoBanks({ aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-01' }, { ref: 'A2', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-20' }], bEntries: [{ ref: 'B1', amountMinor: 499500, cd: 'CRDT', iban: A, date: '2026-07-02' }, { ref: 'B2', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-21' }] });
  ok(fee.bookLine('A1'));
  ok(fee.bookLine('B1'));
  assert.equal(fee.call('settings_reset', { key: 'bank.transfer_account', idempotencyKey: 'early' }).error, 'reason_required');
  fee.post('2026-07-02', '6900', '1091', 5);
  fee.must('settings_reset', { key: 'bank.transfer_account' });
  for (const ref of ['B2', 'A2']) ok(fee.bookLine(ref));
  assert.deepEqual([fee.net('1020'), fee.net('1021'), fee.net('1091')], [-1000000, 999500, 0]);

  const two = twoBanks({ bCurrency: 'EUR', aLines: [{ ref: 'A1', amountMinor: 500000, cd: 'DBIT', iban: B, date: '2026-07-01' }, { ref: 'A2', amountMinor: 300000, cd: 'DBIT', iban: B, date: '2026-07-20' }], bEntries: [{ ref: 'B1', amountMinor: 530000, cd: 'CRDT', iban: A, date: '2026-07-02' }, { ref: 'B2', amountMinor: 318000, cd: 'CRDT', iban: A, date: '2026-07-21' }] });
  two.rate('0.9500', '2026-07-20');
  ok(two.bookLine('A1'));
  ok(two.bookLine('B1'));
  two.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  for (const ref of ['A2', 'B2']) {
    assert.deepEqual(two.line(ref).proposal.target, two.legsTo(ref, '1091'));
    ok(two.bookLine(ref));
  }
  assert.equal(two.net('1020'), -800000);
});

test('typed straight onto the other bank while the account is not empty: refused, unless a person says it is another transfer', () => {
  const b = twoBanks({ repeat: true });
  ok(b.bookLine('A1'));
  assert.equal(b.bookLine('A2', b.legsTo('A2', '1021')).error, 'transfer_on_its_way');
  ok(b.bookLine('A2', { ...b.legsTo('A2', '1021'), anotherTransfer: true }));
});

test('three accounts: what arrived from the third does not hide what is on its way from the first', () => {
  const b = twoBanks({ cBank: true, bEntries: [{ ref: 'B1', amountMinor: 500000, cd: 'CRDT', iban: C, date: '2026-07-02' }, { ref: 'B2', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-02' }] });
  for (const ref of ['C1', 'B1', 'A1']) ok(b.bookLine(ref));
  assert.equal(b.bookLine('B2', b.legsTo('B2', '1020')).error, 'transfer_on_its_way');
  ok(b.bookLine('B2'));
  assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1022'), b.net('1091')], [-500000, 1000000, -500000, 0]);
});

test('three accounts: money that reached the third is not on its way to the second', () => {
  const b = twoBanks({ cBank: true, bEntries: [{ ref: 'B1', amountMinor: 500000, cd: 'CRDT', iban: C, date: '2026-07-02' }, { ref: 'B2', amountMinor: 500000, cd: 'CRDT', iban: A, date: '2026-07-02' }] });
  for (const ref of ['C1', 'B1']) ok(b.bookLine(ref));
  ok(b.bookLine('B2', b.legsTo('B2', '1022')));
});

test('a transfer that stands in one entry is not put onto the account in between as well', () => {
  const b = twoBanks();
  const stale = b.line('B1').proposal.target;
  const booked = ok(b.bookLine('A1', b.legsTo('A1', '1021')));
  const refused = b.bookLine('B1', stale);
  assert.deepEqual([refused.error, refused.entryId], ['transfer_already_booked', booked.entryId]);
  const seen = b.must('compose_entry', { mode: 'expand', bankTxnId: b.line('B1').bankTxnId, target: { ...stale, anotherTransfer: true } });
  assert.notEqual(seen.verdict?.error, 'transfer_already_booked');
  ok(b.bookLine('B1', { ...stale, anotherTransfer: true }));
  const e = twoBanks({ bCurrency: 'EUR', bAmount: 530000 });
  const second = e.line('B1').proposal.target;
  ok(e.bookLine('A1', e.legsTo('A1', '1021')));
  assert.equal(e.bookLine('B1', second).error, 'transfer_in_other_currency');
});

test('a standing order booked directly before does not block the arrival of the one that waits', () => {
  const b = twoBanks({ repeat: true });
  ok(b.bookLine('A1', b.legsTo('A1', '1021')));
  ok(b.bookLine('A2'));
  ok(b.bookLine('B1', b.legsTo('B1', '1091')));
  assert.deepEqual([b.net('1020'), b.net('1021'), b.net('1091')], [-1000000, 1000000, 0]);
});

test('a side taken back after the setting was emptied goes back to where the other side stands', () => {
  const b = twoBanks();
  b.tick();
  ok(b.bookLine('A1'));
  b.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
  ok(b.bookLine('B1'));
  b.must('reopen_bank_line', { bankTxnId: b.line('A1').bankTxnId, reason: 'Test', idempotencyKey: 'back' });
  assert.deepEqual(b.line('A1').proposal.target, b.legsTo('A1', '1091'));
  assert.equal(b.bookLine('A1', b.legsTo('A1', '1021')).error, 'transfer_on_its_way');
});

test('random transfers of one amount between three banks: TILL\'s own proposals always end with the right balances', () => {
  let seed = 41;
  const pick = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const banks = [['1020', A], ['1021', B], ['1022', C]];
  for (let round = 0; round < 24; round += 1) {
    const lines = [];
    const due = { 1020: 0, 1021: 0, 1022: 0 };
    for (let i = 0; i < 3; i += 1) {
      const from = pick(3);
      const to = (from + 1 + pick(2)) % 3;
      lines.push({ ref: `O${i}`, at: from, cd: 'DBIT', iban: banks[to][1], date: '2026-07-01' }, { ref: `I${i}`, at: to, cd: 'CRDT', iban: banks[from][1], date: '2026-07-02' });
      due[banks[from][0]] -= 500000;
      due[banks[to][0]] += 500000;
    }
    const b = threeBanks(lines);
    b.tick();
    if (round % 4 !== 3) b.must('settings_set', { key: 'bank.transfer_account', value: '1091', reason: 'Test' });
    const order = lines.map((l) => l.ref).sort(() => pick(3) - 1);
    const change = pick(order.length);
    order.forEach((ref, i) => {
      if (i === change && round % 4 === 1) b.must('settings_reset', { key: 'bank.transfer_account', reason: 'Test' });
      if (i === change && round % 4 === 2) b.must('settings_set', { key: 'bank.transfer_account', value: '1092', reason: 'Test' });
      ok(b.bookLine(ref));
    });
    assert.deepEqual({ 1020: b.net('1020'), 1021: b.net('1021'), 1022: b.net('1022'), way: b.net('1091') + b.net('1092') }, { ...due, way: 0 }, `round ${round}: ${order}`);
  }
});

test('a fee beside the transfer does not hide it', () => {
  const b = twoBanks({ aAmount: 500500 });
  ok(b.bookLine('A1', { kind: 'accounts', legs: [{ accountId: b.acc('1091'), amountMinor: 500000 }, { accountId: b.acc('6900'), amountMinor: 500 }] }));
  assert.equal(b.bookLine('B1', b.legsTo('B1', '1020')).error, 'transfer_on_its_way');
});

test('what the setting refuses, and the same rule from the side of the cash deposits', () => {
  const b = twoBanks({ named: false });
  const set = (key, value) => b.call('settings_set', { key, value, reason: 'Test', idempotencyKey: `${key}-${value}` });
  for (const [value, reason] of [['1099', 'missing'], ['1020', 'bank_or_cash_account'], ['1100', 'reserved_account'], ['2000', 'not_an_asset_account'], ['1090', 'holds_cash_deposits']]) {
    assert.deepEqual([set('bank.transfer_account', value).error, set('bank.transfer_account', value).reason], ['invalid_setting_value', reason], value);
  }
  ok(set('bank.transfer_account', '1091'));
  assert.equal(set('cash.transit_account', '1091').reason, 'holds_transfers');
});

test('§H-TENANT: the money on its way in one company is not seen in another', () => {
  const a = twoBanks();
  ok(a.bookLine('A1'));
  const beside = eurBook({ at: '2026-07-31', bank: false, beside: a });
  assert.deepEqual(beside.must('bank_account_balances', {}).onItsWay, []);
  assert.equal(beside.call('settings_set', { key: 'bank.transfer_account', value: '1091', reason: 'Test', idempotencyKey: 'x' }).reason, 'missing');
});
