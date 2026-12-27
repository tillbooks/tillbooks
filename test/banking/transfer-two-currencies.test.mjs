/**
 * B2 (ERP-ERRORS-2312): a transfer between two own accounts of different currencies is booked once. Every name, IBAN and
 * amount is invented. EUR 2'400.00 leave the euro account, CHF 2'256.00 arrive on the franc account.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { eurBook } from '../support/fx-year-end.mjs';
import { camt } from './bank-inbox-support.mjs';

const CHF = 'CH9300762011623852957';
const EUR = 'CH5604835012345678009';

function twoAccounts({ chfIn = 225600, eurSide = 'DBIT', beside } = {}) {
  const b = eurBook({ at: '2026-07-31', ...(beside === undefined ? {} : { beside }) });
  b.must('create_account', { number: '9100', name: 'Eröffnungsbilanz', type: 'equity' });
  b.must('create_account', { number: '1090', name: 'Durchgangskonto', type: 'asset' });
  b.rate('0.9400', '2026-07-20');
  b.chfBank = b.must('create_bank_account', { name: 'Franken', iban: CHF, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.eurBank = b.must('list_bank_accounts').bankAccounts.find((a) => a.currency === 'EUR').id;
  const other = eurSide === 'DBIT' ? 'CRDT' : 'DBIT';
  b.must('import_camt', { bankAccountId: b.eurBank, xml: camt({ statementId: 'E', iban: EUR, currency: 'EUR', entries: [{ ref: 'E1', amountMinor: 240000, cd: eurSide, iban: CHF }] }) });
  b.must('import_camt', { bankAccountId: b.chfBank, xml: camt({ statementId: 'C', iban: CHF, currency: 'CHF', entries: [{ ref: 'C1', amountMinor: chfIn, cd: other, iban: EUR }] }) });
  b.line = (ref) => b.must('list_bank_inbox', { status: 'all' }).lines.find((l) => l.entryRef === ref);
  b.legsTo = (ref, number) => ({ kind: 'accounts', legs: [{ accountId: b.acc(number), amountMinor: Math.abs(b.line(ref).amountMinor) }] });
  b.bookLine = (ref, target) => b.call('book_bank_line', { bankTxnId: b.line(ref).bankTxnId, target, idempotencyKey: `${ref}-${JSON.stringify(target)}` });
  return b;
}

/** [the side booked first, the side that comes second, the second side's own ledger, the first side's ledger] */
const ORDERS = [
  ['E1', 'C1', '1020', '1025', 'EUR'],
  ['C1', 'E1', '1025', '1020', 'CHF'],
];

for (const eurSide of ['DBIT', 'CRDT']) {
  for (const [first, second, mine, other, currency] of ORDERS) {
    test(`B2: euros ${eurSide === 'DBIT' ? 'to francs' : 'from francs'}, ${first} booked first: ${second} names it, offers nothing and is refused on every way in`, () => {
      const b = twoAccounts({ eurSide });
      const p1 = b.line(first).proposal;
      assert.equal(p1.reasonCode, 'own_account_transfer');
      const secondBefore = b.line(second).proposal.target;
      const booked = b.bookLine(first, p1.target);
      assert.equal(booked.ok, true);
      const net = b.net(mine);

      const p2 = b.line(second).proposal;
      assert.deepEqual([p2.reasonCode, p2.target, p2.certainty], ['own_account_transfer_other_currency', null, 'check']);
      assert.deepEqual([p2.reasonParams.entryId, p2.reasonParams.entryCurrency], [booked.entryId, currency]);

      const ways = [
        ['the proposal read before', b.bookLine(second, secondBefore)],
        ['through a transit account in one entry', b.bookLine(second, { ...b.legsTo(second, other), viaAccountId: b.acc('1090') })],
        ['matched to that entry', b.bookLine(second, { kind: 'existing_entry', entryId: booked.entryId })],
        ['matched with an accepted difference', b.bookLine(second, { kind: 'existing_entry', entryId: booked.entryId, acceptDifference: true })],
        ['many at once', b.must('book_bank_lines', { items: [{ bankTxnId: b.line(second).bankTxnId, target: secondBefore }], idempotencyKey: 'many' }).items[0]],
      ];
      for (const [way, r] of ways) {
        assert.equal(r.ok, false, way);
        const e = r.refusal ?? r;
        assert.equal(e.error, 'transfer_in_other_currency', way);
        assert.equal(e.otherBankTxnId, b.line(first).bankTxnId, way);
      }
      const seen = b.must('compose_entry', { mode: 'expand', bankTxnId: b.line(second).bankTxnId, target: secondBefore });
      assert.equal(seen.verdict.error, 'transfer_in_other_currency', 'the preview says what the booking says');
      assert.equal(b.net(mine), net, 'a refusal books nothing');
      assert.equal(b.line(second).state, 'open');
    });
  }
}

test('B2: the way that works: take the first side back, then each side through a transit account', () => {
  const b = twoAccounts();
  b.bookLine('E1', b.line('E1').proposal.target);
  b.must('reopen_bank_line', { bankTxnId: b.line('E1').bankTxnId, reason: 'Test', idempotencyKey: 'back' });
  assert.equal(b.line('C1').proposal.reasonCode, 'own_account_transfer', 'a reversed transfer no longer stands');
  assert.equal(b.bookLine('E1', b.legsTo('E1', '1090')).ok, true);
  assert.equal(b.bookLine('C1', b.legsTo('C1', '1090')).ok, true);
  assert.deepEqual([b.net('1020'), b.net('1025'), b.net('1090')], [225600, -225600, 0]);
});

test('B2: the bank rate does not matter: a line far from the booked francs is still not booked beside it', () => {
  const b = twoAccounts({ chfIn: 221940 });
  b.bookLine('E1', b.line('E1').proposal.target);
  assert.equal(b.line('C1').proposal.reasonCode, 'own_account_transfer_other_currency');
});

test('B2: an opening sheet that holds both accounts is no transfer', () => {
  const b = twoAccounts({ eurSide: 'CRDT' });
  // Overdrawn francs beside euros: the opposite signs a transfer has, in the francs a transfer from 1020 would carry.
  b.must('set_opening_balances', {
    date: '2026-01-01',
    lines: [
      { account: '1025', debitMinor: 500000 },
      { account: '1020', creditMinor: 500000 },
    ],
    idempotencyKey: 'sheet',
  });
  assert.deepEqual([b.net('1025'), b.net('1020')], [500000, -500000], 'the sheet is booked');
  const p = b.line('E1').proposal;
  assert.equal(p.reasonCode, 'own_account_transfer');
  assert.equal(b.bookLine('E1', p.target).ok, true);
});

test('B2: another company with the same accounts is never seen', () => {
  const a = twoAccounts();
  a.bookLine('E1', a.line('E1').proposal.target);
  const b = twoAccounts({ beside: a });
  const p = b.line('C1').proposal;
  assert.equal(p.reasonCode, 'own_account_transfer');
  assert.equal(b.bookLine('C1', p.target).ok, true);
});

test('B2: a transfer the other way stands beside it and is booked', () => {
  const b = twoAccounts();
  b.bookLine('E1', b.line('E1').proposal.target); // francs come in on 1020
  b.must('import_camt', { bankAccountId: b.chfBank, xml: camt({ statementId: 'C-2', iban: CHF, currency: 'CHF', entries: [{ ref: 'C2', amountMinor: 94000, cd: 'DBIT', iban: EUR }] }) });
  const p = b.line('C2').proposal;
  assert.equal(p.reasonCode, 'own_account_transfer', 'francs that leave are not the euros that came');
  b.must('resolve_possible_duplicate', { bankTxnId: b.line('C2').bankTxnId, decision: 'distinct', idempotencyKey: 'eigen' });
  const r = b.bookLine('C2', p.target);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('B2: a replay and a refusal leave the journal as it was', () => {
  const b = twoAccounts();
  const target = b.line('E1').proposal.target;
  const first = b.bookLine('E1', target);
  const rows = () => b.db.prepare('SELECT count(*) AS n FROM journal_line').get().n;
  const before = rows();
  assert.equal(b.bookLine('E1', target).entryId, first.entryId);
  assert.equal(b.bookLine('C1', b.legsTo('C1', '1025')).ok, false);
  assert.equal(rows(), before);
});
