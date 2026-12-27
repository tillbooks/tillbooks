// @ts-nocheck
/**
 * D285 point 2 (17.12.2026): the Kostenrechnung posting defects, each test written to fail on the code before the fix.
 *   F4 wo-counter-leg   the counter (2000 Kreditoren) never carries the cost centre, only the expense line does.
 *   F1 sp-rappen        a split line is priced ONCE; the parts share net and tax by one key; the payable is the bill's.
 *   F2 wo-vendor-credit a supplier credit note naming its bill reduces the bill's cost centres, by the bill's key.
 *   F3 wo-skonto        a purchase Skonto reduces the bill's cost centres, by the bill's key.
 * Money path: every entry balances, the VAT trace is priced once, replays add no row, §H-TENANT on every read.
 * Fixtures are synthetic by construction: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billCounts } from '../purchase/support.mjs';
import { recordExpense, createVendorCredit, postVendorCredit, getVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { shareByKey, spreadTransfers } from '../../dist/core/accounts/costCentreSpread.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Beispiel Reinigung AG', 'v-kore');
  const cc = (code) => {
    const id = `cc-${code}`;
    t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(id, t.workspaceId, code, `Kostenstelle ${code}`);
    return id;
  };
  return { t, vendor, cc };
};

/** The net per (account number, cost centre) an entry moved, debit positive, zero rows dropped. */
const byCc = (t, entryId) =>
  t.store.db
    .prepare(
      `SELECT a.number AS n, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ? JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? GROUP BY a.number, l.cost_center_id HAVING net <> 0 ORDER BY a.number, l.cost_center_id`,
    )
    .all(t.workspaceId, entryId)
    .map((r) => [r.n, r.cc, r.net]);

const balanced = (t, entryId) => {
  const r = t.store.db.prepare('SELECT SUM(debit_minor) AS d, SUM(credit_minor) AS c FROM journal_line WHERE entry_id = ?').get(entryId);
  assert.equal(r.d, r.c, 'the entry balances');
};

test('shareByKey and spreadTransfers: the shares sum to the total, the rest Rappen to the largest weight, nothing moves on one cost centre', () => {
  assert.deepEqual(shareByKey(1007, [3334, 3333, 3333]), [337, 335, 335]);
  assert.deepEqual(shareByKey(82, [1, 1, 1]), [28, 27, 27]);
  assert.deepEqual(shareByKey(-10, [1, 1]), [-5, -5]);
  assert.deepEqual(spreadTransfers('acc', 'debit', 1000, [{ costCenterId: 'a', weight: 1 }, { costCenterId: 'a', weight: 1 }]), []);
  assert.deepEqual(spreadTransfers('acc', 'debit', 1000, [{ costCenterId: 'a', weight: 3 }, { costCenterId: 'b', weight: 1 }]), [
    { account: 'acc', credit: 250, costCenter: 'a' },
    { account: 'acc', debit: 250, costCenter: 'b' },
  ]);
});

test('F4 wo-counter-leg: a head-only bill with a cost centre books it on the expense line, never on 2000 Kreditoren', () => {
  const { t, vendor, cc } = world();
  const a = cc('A');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { costCenterId: a, idempotencyKey: 'f4-1' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  balanced(t, bill.entryId);
  assert.deepEqual(byCc(t, bill.entryId), [
    ['1170', null, 8100],
    ['2000', null, -108100],
    ['6500', a, 100000],
  ]);
});

test('F1 sp-rappen: CHF 10.07 net at 8.1 % over three cost centres books Vorsteuer 0.82 once and a payable of 10.89, the parts by the key', () => {
  const { t, vendor, cc } = world();
  const [a, b, c] = [cc('A'), cc('B'), cc('C')];
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'f1-on' }).ok, true);
  const line = {
    text: 'Reinigung',
    amountMinor: 1007,
    taxCode: 'VST-M',
    accountId: t.acc('6500'),
    splits: [{ costCenterId: a, percent: 33.34 }, { costCenterId: b, percent: 33.33 }, { costCenterId: c, percent: 33.33 }],
  };
  const input = { vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-31', amountIsGross: false, lines: [line], idempotencyKey: 'f1-1' };
  const bill = recordExpense(t.ctx, input);
  assert.equal(bill.ok, true, JSON.stringify(bill));
  balanced(t, bill.entryId);
  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill;
  assert.equal(read.taxAmountMinor, 82, 'round(1007 x 8.1 %) = 81.567, once: 82 (per part it was 27 + 27 + 27 = 81)');
  assert.equal(read.grossMinor, 1089);
  // The parts: 1007 by 33.34 / 33.33 / 33.33, the rest Rappen to the largest part (A).
  assert.deepEqual(byCc(t, bill.entryId), [
    ['1170', null, 82],
    ['2000', null, -1089],
    ['6500', a, 337],
    ['6500', b, 335],
    ['6500', c, 335],
  ]);
  // ONE VAT trace, on the whole line: A07 reads base 10.07 and tax 0.82.
  const tagged = t.store.db.prepare('SELECT tax_base_minor AS b, tax_amount_minor AS x FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').all(bill.entryId);
  assert.deepEqual(tagged, [{ b: 1007, x: 82 }]);
  const counts = billCounts(t.store, t.workspaceId);
  assert.deepEqual(recordExpense(t.ctx, input), bill);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts, 'a replay adds no row');
});

/** A posted bill of CHF 1'081.00 (net 1'000.00) split 60 / 40 over two cost centres. */
const splitBill = (t, vendor, a, b, key = 'sb-1') => {
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: `${key}-on` }).ok, true);
  const bill = recordExpense(t.ctx, {
    vendorId: vendor,
    billDate: '2026-07-01',
    dueDate: '2026-07-31',
    vendorReference: 'SB-1',
    lines: [{ text: 'Unterhalt', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500'), splits: [{ costCenterId: a, percent: 60 }, { costCenterId: b, percent: 40 }] }],
    idempotencyKey: key,
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return bill;
};

test('F2 wo-vendor-credit: a credit note naming its bill reduces each cost centre by the bill\'s key; the VAT stays priced once', () => {
  const { t, vendor, cc } = world();
  const [a, b] = [cc('A'), cc('B')];
  const bill = splitBill(t, vendor, a, b);
  const draft = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: bill.vendorBillId, idempotencyKey: 'f2-c' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const posted = postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'f2-p' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  balanced(t, posted.entryId);
  assert.deepEqual(byCc(t, posted.entryId), [
    ['1170', null, -810],
    ['2000', null, 10810],
    ['6500', a, -6000],
    ['6500', b, -4000],
  ]);
  // The bill and its credit together: every cost centre carries exactly its share of the reduced cost.
  const left = t.store.db
    .prepare(
      `SELECT l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE a.workspace_id = ? AND a.number = '6500' GROUP BY l.cost_center_id ORDER BY l.cost_center_id`,
    )
    .all(t.workspaceId);
  assert.deepEqual(left.map((r) => [r.cc, r.net]), [[a, 54000], [b, 36000]]);
  const counts = billCounts(t.store, t.workspaceId);
  assert.deepEqual(postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'f2-p' }), posted);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts, 'a replay adds no row');
});

test('F2: a credit note against a head-only bill with one cost centre carries it on the expense line', () => {
  const { t, vendor, cc } = world();
  const a = cc('A');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { costCenterId: a, idempotencyKey: 'f2h-b' }));
  const draft = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: bill.vendorBillId, idempotencyKey: 'f2h-c' });
  const posted = postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'f2h-p' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.deepEqual(byCc(t, posted.entryId), [
    ['1170', null, -810],
    ['2000', null, 10810],
    ['6500', a, -10000],
  ]);
});

test('F3 wo-skonto: a purchase Skonto on a split bill reduces each cost centre by the bill\'s key', () => {
  const { t, vendor, cc } = world();
  const [a, b] = [cc('A'), cc('B')];
  const bill = splitBill(t, vendor, a, b, 'f3-b');
  const paid = recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-05',
    amountMinor: 105938,
    bankAccountId: t.bankId,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 105938, skontoMinor: 2000 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'f3-pay',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  balanced(t, paid.entryId);
  assert.deepEqual(byCc(t, paid.entryId), [
    ['1020', null, -105938],
    ['1170', null, -162],
    ['2000', null, 108100],
    ['6500', a, -1200],
    ['6500', b, -800],
  ]);
  const tagged = t.store.db.prepare('SELECT tax_base_minor AS b, tax_amount_minor AS x FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').all(paid.entryId);
  assert.deepEqual(tagged, [{ b: -2000, x: -162 }], 'one trace: the Skonto priced once');
});

// ---------------------------------------------------------------------------------------------- the critic round
// Non-author check of 17.12.2026: B1 (the retention leg weighed in the key), B2 (the posting rules refused what a
// booked document carries forward, and let a new accrual choose an archived cost centre), N2 (the key applied twice).

import { createAccount, archiveCostCenter } from '../../dist/core/accounts/index.js';
import { reclassifyVendorBill, correctVendorBillVat } from '../../dist/core/purchase/index.js';
import { accrualCreate, accrualPost } from '../../dist/core/accruals/index.js';

test('B1: a Garantierückbehalt never weighs in the bill key; the credit note splits 60 / 40 as the cost was booked', () => {
  const { t, vendor, cc } = world();
  const a = cc('A');
  assert.equal(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'b1-acc' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'bills.retention_account', value: '2980', idempotencyKey: 'b1-ret' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'b1-on' }).ok, true);
  const bill = recordExpense(t.ctx, {
    vendorId: vendor,
    billDate: '2026-07-01',
    dueDate: '2026-07-31',
    vendorReference: 'B1-1',
    lines: [{ text: 'Unterhalt', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500'), splits: [{ costCenterId: a, percent: 60 }, { percent: 40 }] }],
    retentionMinor: 50000,
    idempotencyKey: 'b1-bill',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const draft = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: bill.vendorBillId, idempotencyKey: 'b1-c' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const posted = postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'b1-p' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  balanced(t, posted.entryId);
  const on6500 = byCc(t, posted.entryId).filter(([n]) => n === '6500').map(([, c, net]) => [c, net]);
  assert.deepEqual(on6500, [[null, -4000], [a, -6000]]);
});

test('N2: a gross split is keyed once: 10.89 gross at 33.34 / 33.33 / 33.33 books net 337 / 335 / 335', () => {
  const { t, vendor, cc } = world();
  const [a, b, c] = [cc('A'), cc('B'), cc('C')];
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'n2-on' }).ok, true);
  const bill = recordExpense(t.ctx, {
    vendorId: vendor,
    billDate: '2026-07-01',
    lines: [{ text: 'Kleinmaterial', amountMinor: 1089, amountIsGross: true, taxCode: 'VST-M', accountId: t.acc('6500'), splits: [{ costCenterId: a, percent: 33.34 }, { costCenterId: b, percent: 33.33 }, { costCenterId: c, percent: 33.33 }] }],
    idempotencyKey: 'n2-bill',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  balanced(t, bill.entryId);
  const on6500 = byCc(t, bill.entryId).filter(([n]) => n === '6500').map(([, cc2, net]) => [cc2, net]);
  assert.deepEqual(on6500, [[a, 337], [b, 335], [c, 335]]);
});

test('B2: with costing.archived_posting=refuse, a bill booked before its cost centre was archived is still paid with Skonto, credited, reclassified and VAT-corrected', () => {
  const { t, vendor, cc } = world();
  const [a, b, z] = [cc('A'), cc('B'), cc('Z')];
  const mk = (key) => {
    const r = recordExpense(t.ctx, billInput(t, vendor, { costCenterId: a, vendorReference: key, idempotencyKey: key }));
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const [b1, b2, b3, b4] = [mk('b2-1'), mk('b2-2'), mk('b2-3'), mk('b2-4')];
  assert.equal(archiveCostCenter(t.ctx, { costCenterId: a }).ok, true);
  assert.equal(archiveCostCenter(t.ctx, { costCenterId: z }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'costing.archived_posting', value: 'refuse', idempotencyKey: 'b2-refuse' }).ok, true);

  const paid = recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-05',
    amountMinor: 105938,
    bankAccountId: t.bankId,
    allocations: [{ vendorBillId: b1.vendorBillId, amountMinor: 105938, skontoMinor: 2000 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'b2-pay',
  });
  assert.equal(paid.ok, true, `Skonto on the archived cost centre: ${JSON.stringify(paid)}`);
  const credit = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: b2.vendorBillId, idempotencyKey: 'b2-c' });
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'b2-cp' }).ok, true, 'the credit note');
  const moved = reclassifyVendorBill(t.ctx, { vendorBillId: b3.vendorBillId, costCenterId: b, date: '2026-07-10', idempotencyKey: 'b2-r' });
  assert.equal(moved.ok, true, `moving cost off the archived cost centre: ${JSON.stringify(moved)}`);
  const vat = correctVendorBillVat(t.ctx, { vendorBillId: b4.vendorBillId, taxCode: 'VST-I', date: '2026-07-10', idempotencyKey: 'b2-v' });
  assert.equal(vat.ok, true, `the VAT correction: ${JSON.stringify(vat)}`);

  // What the posting CHOOSES is still held: a reclassification onto another archived cost centre is refused.
  const ontoArchived = reclassifyVendorBill(t.ctx, { vendorBillId: b3.vendorBillId, costCenterId: z, date: '2026-07-11', idempotencyKey: 'b2-r2' });
  assert.equal(ontoArchived.ok, false);
  assert.equal(ontoArchived.error, 'cost_center_archived');
});

test('B2: a NEW accrual on an archived cost centre is held to costing.archived_posting like any entry', () => {
  const { t, cc } = world();
  const a = cc('A');
  assert.equal(archiveCostCenter(t.ctx, { costCenterId: a }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'costing.archived_posting', value: 'refuse', idempotencyKey: 'b2a-refuse' }).ok, true);
  const draft = accrualCreate(t.ctx, { kind: 'accrued_expense', periodEnd: '2026-06-30', amountMinor: 50000, contraAccount: '6500', description: 'Reinigung Juni', costCenterId: a, idempotencyKey: 'b2a-c' });
  if (draft.ok) {
    const posted = accrualPost(t.ctx, { accrualId: draft.accrual?.id ?? draft.accrualId, idempotencyKey: 'b2a-p' });
    assert.equal(posted.ok, false, `a new accrual chose an archived cost centre: ${JSON.stringify(posted)}`);
    assert.equal(posted.error, 'cost_center_archived');
  } else {
    assert.equal(draft.error, 'cost_center_archived', JSON.stringify(draft));
  }
});

// ---------------------------------------------------------------------------------------------- the re-check round
// NB1: a carried cost centre passes costing.account_switch only on the account it was booked on.
// NB2: cost legs are picked by account, so a discount line moves with the rest.

import { updateAccount } from '../../dist/core/accounts/index.js';

test('NB1: under costing.account_switch=everywhere a carried cost centre on an account the payload chose (1020 Bank) is refused', () => {
  const { t, vendor, cc } = world();
  const a = cc('A');
  assert.equal(updateAccount(t.ctx, { accountId: t.acc('6500'), costCenterAllowed: true }).ok, true);
  const bill = recordExpense(t.ctx, billInput(t, vendor, { costCenterId: a, idempotencyKey: 'nb1-b' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  assert.equal(settingsSet(t.ctx, { key: 'costing.account_switch', value: 'everywhere', idempotencyKey: 'nb1-ev' }).ok, true);

  const toBank = reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('1020'), date: '2026-07-10', idempotencyKey: 'nb1-r' });
  assert.equal(toBank.ok, false, JSON.stringify(toBank));
  assert.equal(toBank.error, 'cost_center_not_allowed');
  const credit = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: bill.vendorBillId, expenseAccountId: t.acc('1020'), idempotencyKey: 'nb1-c' });
  if (credit.ok) {
    const posted = postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'nb1-cp' });
    assert.equal(posted.ok, false, JSON.stringify(posted));
    assert.equal(posted.error, 'cost_center_not_allowed');
  }
  // On the account the bill booked, the carried cost centre still passes: the credit note and the Skonto book.
  const ok6500 = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 10810, correctsBillId: bill.vendorBillId, idempotencyKey: 'nb1-c2' });
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: ok6500.vendorCreditId, idempotencyKey: 'nb1-cp2' }).ok, true);
});

test('NB2: reclassifying a bill with a discount line moves the discount too; the cost centre ends with the net', () => {
  const { t, vendor, cc } = world();
  const [a, b, c] = [cc('A'), cc('B'), cc('C')];
  const bill = recordExpense(t.ctx, {
    vendorId: vendor,
    billDate: '2026-07-01',
    lines: [
      { text: 'Reinigung', amountMinor: 100000, taxCode: 'none', accountId: t.acc('6500'), costCenterId: a },
      { kind: 'discount', text: 'Rabatt', amountMinor: 10000, taxCode: 'none', accountId: t.acc('6500'), costCenterId: b },
    ],
    idempotencyKey: 'nb2-b',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const moved = reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, costCenterId: c, date: '2026-07-10', idempotencyKey: 'nb2-r' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const net = t.store.db
    .prepare(
      `SELECT l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account x ON x.id = l.account_id WHERE e.status = 'posted' AND x.number = '6500' GROUP BY l.cost_center_id HAVING net <> 0`,
    )
    .all(t.workspaceId)
    .map((r) => [r.cc, r.net]);
  assert.deepEqual(net, [[c, 90000]]);
});
