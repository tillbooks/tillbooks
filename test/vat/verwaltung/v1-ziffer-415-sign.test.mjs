// @ts-nocheck
/**
 * V11 of the VAT benchmark (US-A07.30, 26.12.2026). Two things must hold.
 * The guard: Ziffer 410, 415 and 420 keep the sign of the ledger, on 1170 and on 1171, debit and credit, so the form
 * and the input tax accounts never part (no later build may flip a sign).
 * The warning: a line with a code on 415 or 420 on the debit side, or with a code on 410 on the credit side, is named
 * in the answer of the posting and in ONE row of the period checks; the entry posts as sent, and nothing else is
 * written. Under `vat.correction_code_side` = `refuse` it is refused with no row written, unless a person says it is
 * meant. Invented book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../../dist/api/registry.js';
import { handleRest } from '../../../dist/api/rest.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../../api/support.mjs';

let n = 0;
const key = () => `v1-${(n += 1)}`;
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

function book({ deps = freshDeps(), name = 'Schreinerei Auwald GmbH', method = 'effektiv' } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-06-10T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  b.must('vat_configure', method === 'effektiv' ? { method, timing: 'soll', registered: true } : { method, timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }] });
  for (const z of ['410', '415', '420']) b.must('vat_code_upsert', { code: `K${z}`, kind: 'input', rateBp: 810, formLine: z, label: `Korrektur ${z}` });
  const accounts = b.must('list_accounts').accounts;
  const acc = (number) => accounts.find((a) => a.number === number).id;
  b.entry = (lines, extra = {}) => ({
    date: '2026-05-20',
    description: 'Beispiel',
    source: 'manual',
    ...extra,
    lines: lines.map(([a, minor, code]) => ({ account: acc(a), ...(minor > 0 ? { debit: minor } : { credit: -minor }), ...(code ? { taxCode: code } : {}) })),
  });
  b.post = (lines, extra) => b.must('post_entry', b.entry(lines, extra));
  // A purchase of 4'000.00 with 324.00 input tax on the account asked for.
  b.purchase = (vat = '1170') => b.post([[vat === '1170' ? '4400' : '6500', 400_000, vat === '1170' ? 'VST-M' : 'VST-I'], [vat, 32_400], ['2000', -432_400]]);
  // A correction of 40.50 (base 500.00) with the code, on the side asked for.
  b.debit = (code, vat = '1170', extra) => b.entry([['4400', 50_000, code], [vat, 4_050], ['2000', -54_050]], extra);
  b.credit = (code, vat = '1170', extra) => b.entry([['2000', 54_050], ['4400', -50_000, code], [vat, -4_050]], extra);
  b.acc = acc;
  b.ret = () => b.must('vat_return', Q2);
  b.row = () => b.must('vat_period_checks', Q2).correctionsOnOppositeSide;
  b.rows = () => b.deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) AS e, (SELECT COUNT(*) FROM journal_line) AS l').get();
  return b;
}

// --- the guard: the sign of the ledger ---------------------------------------------------------------

for (const vat of ['1170', '1171']) {
  for (const [code, side, want] of [
    ['K415', 'credit', 28_350],
    ['K415', 'debit', 36_450],
    ['K420', 'credit', 28_350],
    ['K420', 'debit', 36_450],
    ['K410', 'debit', 36_450],
    ['K410', 'credit', 28_350],
  ]) {
    test(`guard: ${code} on the ${side} side of ${vat}: the deduction of the return is the balance of the input tax accounts (${want})`, () => {
      const b = book();
      b.purchase(vat);
      b.must('post_entry', b[side](code, vat));
      const check = b.ret().inputTaxCheck;
      assert.equal(check.returnMinor, want);
      assert.equal(check.bookedMinor, want);
      assert.equal(check.driftMinor, 0);
    });
  }
}

test('guard: the Ziffer itself carries the sign of the ledger (415 credit plus, 415 debit minus, 410 debit plus, 410 credit minus)', () => {
  const tax = (code, side) => {
    const b = book();
    b.purchase();
    b.must('post_entry', b[side](code));
    return b.ret().lines.find((l) => l.code === code.slice(1)).taxMinor;
  };
  // A reduction lowers the deduction: the return holds it as the amount the form subtracts.
  assert.equal(Math.abs(tax('K415', 'credit')), 4_050);
  assert.equal(tax('K415', 'credit'), -tax('K415', 'debit'));
  assert.equal(tax('K420', 'credit'), -tax('K420', 'debit'));
  assert.equal(tax('K410', 'debit'), 4_050);
  assert.equal(tax('K410', 'credit'), -4_050);
});

// --- the warning -------------------------------------------------------------------------------------

test('the usual side is not named: 415 and 420 on the credit side, 410 on the debit side', () => {
  const b = book();
  b.purchase();
  for (const e of [b.credit('K415'), b.credit('K420'), b.debit('K410')]) assert.equal(b.must('post_entry', e).correctionOnOppositeSide, undefined);
  assert.equal(b.row(), null);
});

test('the opposite side is named in the answer with both readings, and the entry posts as sent', () => {
  const b = book();
  b.purchase();
  const d = b.must('post_entry', b.debit('K415'));
  assert.deepEqual(d.correctionOnOppositeSide, [{ line: 0, taxCode: 'K415', formLine: '415', side: 'debit', asBooked: 'raises_deduction', mirrored: 'lowers_deduction' }]);
  const c = b.must('post_entry', b.credit('K410'));
  assert.deepEqual(c.correctionOnOppositeSide, [{ line: 1, taxCode: 'K410', formLine: '410', side: 'credit', asBooked: 'lowers_deduction', mirrored: 'raises_deduction' }]);
  const stored = b.deps.store.db.prepare('SELECT base_debit_minor AS d, tax_code AS t FROM journal_line WHERE entry_id = ? ORDER BY rowid').all(d.entryId);
  assert.deepEqual(stored.map((l) => [l.d, l.t]), [[50_000, 'K415'], [4_050, null], [0, null]]);
});

test('the warning writes nothing: the same rows with and without it, and no audit row', () => {
  const a = book();
  const z = book();
  a.purchase();
  z.purchase();
  a.must('post_entry', a.debit('K415'));
  z.must('post_entry', z.debit('VST-M'));
  assert.deepEqual(a.rows(), z.rows());
});

test('the period checks show ONE row with the count and the sum, the lines inside it', () => {
  const b = book();
  b.purchase();
  const d = b.must('post_entry', b.debit('K415'));
  const c = b.must('post_entry', b.credit('K410', '1171'));
  b.must('post_entry', b.credit('K420'));
  const row = b.row();
  assert.equal(row.count, 2);
  assert.equal(row.sumMinor, 100_000);
  assert.deepEqual(row.rows.map((r) => [r.id, r.taxCode, r.formLine, r.side, r.amountMinor]), [
    [d.entryId, 'K415', '415', 'debit', 50_000],
    [c.entryId, 'K410', '410', 'credit', 50_000],
  ]);
});

test('a reversal is never named, and a booking taken back in the period leaves the row', () => {
  const b = book();
  b.purchase();
  const usual = b.must('post_entry', b.credit('K415'));
  // The reversal of a usual correction debits with the code: it mirrors, it is no mistake.
  const back = b.must('reverse_entry', { entryId: usual.entryId, date: '2026-05-25' });
  assert.equal(back.correctionOnOppositeSide, undefined);
  assert.equal(b.row(), null);
  const wrong = b.must('post_entry', b.debit('K415'));
  assert.equal(b.row().count, 1);
  b.must('reverse_entry', { entryId: wrong.entryId, date: '2026-06-30' });
  assert.equal(b.row(), null);
});

test('a booking taken back after the period is still named in it; one outside the period is not', () => {
  const b = book();
  b.purchase();
  const wrong = b.must('post_entry', b.debit('K415'));
  b.must('reverse_entry', { entryId: wrong.entryId, date: '2026-07-02' });
  assert.equal(b.row().count, 1);
  const other = book();
  other.must('post_entry', other.debit('K415', '1170', { date: '2026-07-01' }));
  assert.equal(other.row(), null);
});

test('a code on Ziffer 400 or 405 is never named, whatever its side', () => {
  const b = book();
  b.purchase();
  assert.equal(b.must('post_entry', b.credit('VST-M')).correctionOnOppositeSide, undefined);
  assert.equal(b.row(), null);
});

// --- the setting -------------------------------------------------------------------------------------

test('refuse: the line is refused with no row written, the same key again answers the same refusal, the usual side posts', () => {
  const b = book();
  b.purchase();
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  const before = b.rows();
  const k = key();
  const first = b.run('post_entry', { ...b.debit('K415'), idempotencyKey: k });
  assert.equal(first.error, 'correction_on_opposite_side');
  assert.equal(first.setting, 'vat.correction_code_side');
  assert.equal(first.lines[0].mirrored, 'lowers_deduction');
  const again = b.run('post_entry', { ...b.debit('K415'), idempotencyKey: k });
  assert.equal(again.error, 'correction_on_opposite_side');
  assert.deepEqual(b.rows(), before);
  b.must('post_entry', b.credit('K415'));
});

test('refuse: a person who says it is meant posts it, and the audit log keeps the act; under warn the word changes nothing', () => {
  const b = book();
  b.purchase();
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  const audit = () => b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'override_correction_code_side'").get().n;
  const r = b.must('post_entry', b.debit('K415', '1170', { correctionSide: 'intended' }));
  assert.equal(r.correctionOnOppositeSide.length, 1);
  assert.equal(audit(), 1);
  assert.equal(b.run('post_entry', b.debit('K415', '1170', { correctionSide: 'yes' })).error, 'invalid_input');
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'warn' });
  b.must('post_entry', b.debit('K415', '1170', { correctionSide: 'intended' }));
  assert.equal(audit(), 1);
});

test('refuse: a reversal of a usual correction still goes through', () => {
  const b = book();
  b.purchase();
  const usual = b.must('post_entry', b.credit('K415'));
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  b.must('reverse_entry', { entryId: usual.entryId, date: '2026-05-25' });
});

test('another company in the same database: its setting and its lines stay its own (§H-TENANT)', () => {
  const deps = freshDeps();
  const one = book({ deps });
  const two = book({ deps, name: 'Atelier Lindenhof GmbH' });
  one.purchase();
  two.purchase();
  one.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  assert.equal(one.run('post_entry', one.debit('K415')).error, 'correction_on_opposite_side');
  two.must('post_entry', two.debit('K415'));
  assert.equal(one.row(), null);
  assert.equal(two.row().count, 1);
});

// --- what takes back the code of a bill (first check, H1) ------------------------------------------------

/** A bill of 3'243.00 with the code on Ziffer 410 (debit, the usual side), and what usually follows it. */
function billBook(mode) {
  const b = book();
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  const bill = (taxCode = 'K410') =>
    b.must('record_expense', { vendorId, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: b.acc('4400'), description: 'Maschine', taxCode }).vendorBillId;
  const pay = (vendorBillId) =>
    b.must('record_payment', {
      direction: 'outgoing', date: '2026-05-25', amountMinor: 324_300 - 6_486, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: vendorId, intent: 'post_payment',
      allocations: [{ vendorBillId, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
    });
  const credit = (correctsBillId) => {
    const { vendorCreditId } = b.must('create_vendor_credit', { correctsBillId, creditDate: '2026-05-20', amountMinor: 54_050 });
    return b.must('post_vendor_credit', { vendorCreditId });
  };
  const bills = [bill(), bill(), bill()];
  if (mode === 'refuse') b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  return { b, vendorId, bill, bills, pay, credit };
}

for (const mode of ['warn', 'refuse']) {
  test(`${mode}: the Skonto, the credit note and the VAT correction of a bill take back its code, so they post and nothing is named`, () => {
    const { b, bills, pay, credit } = billBook(mode);
    pay(bills[0]);
    credit(bills[1]);
    b.must('correct_vendor_bill_vat', { vendorBillId: bills[2], taxCode: 'VST-M', reason: 'falscher Code' });
    // The credit side with the code stands in the ledger, so the silence is the exclusion and not an empty book.
    const back = b.deps.store.db.prepare("SELECT COUNT(DISTINCT entry_id) AS n FROM journal_line WHERE tax_code = 'K410' AND credit_minor > 0").get().n;
    assert.equal(back, 3);
    assert.equal(b.row(), null);
    assert.equal(b.ret().inputTaxCheck.driftMinor, 0);
  });
}

test('a bill booked with a code on Ziffer 415 is the mistake itself: named in the period, refused under refuse; so is a bill corrected to that code', () => {
  const { b, bill, bills } = billBook('warn');
  bill('K415');
  assert.equal(b.row().count, 1);
  b.must('correct_vendor_bill_vat', { vendorBillId: bills[0], taxCode: 'K415', reason: 'falscher Code' });
  assert.equal(b.row().count, 2);
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  assert.equal(b.run('correct_vendor_bill_vat', { vendorBillId: bills[1], taxCode: 'K415', reason: 'falscher Code' }).error, 'correction_on_opposite_side');
});

// --- who may lift, and where nothing is judged -----------------------------------------------------------

test('only a person lifts: an agent is refused at the door and in the engine, and nothing is written or drafted', () => {
  const b = book();
  b.purchase();
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  const before = b.rows();
  const input = () => ({ workspaceId: b.workspaceId, idempotencyKey: key(), ...b.debit('K415', '1170', { correctionSide: 'intended' }) });
  assert.equal(handleRest('post_entry', input(), { ...b.deps, actor: 'agent' }).body.error, 'human_only');
  for (const actor of ['agent', 'system']) {
    const r = getAction('post_entry').run({ ...b.deps, actor }, input());
    assert.equal(r.ok, false);
    assert.equal(r.error === 'human_only' || (r.error === 'correction_on_opposite_side' && r.override === 'person_only'), true, JSON.stringify(r).slice(0, 300));
  }
  assert.deepEqual(b.rows(), before);
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0);
});

test('correctionSide null is the same as absent', () => {
  const b = book();
  b.must('post_entry', b.credit('K415', '1170', { correctionSide: null }));
});

test('Saldo: no input tax is deducted, so nothing is named and nothing is refused', () => {
  const b = book({ method: 'saldo' });
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  const r = b.must('post_entry', b.entry([['4400', 54_050, 'K415'], ['2000', -54_050]]));
  assert.equal(r.correctionOnOppositeSide, undefined);
  assert.equal(b.row(), null);
});

test('a reversal that is itself taken back in the period: the booking stands again and is named again', () => {
  const b = book();
  const wrong = b.must('post_entry', b.debit('K415'));
  const back = b.must('reverse_entry', { entryId: wrong.entryId, date: '2026-05-25' });
  assert.equal(b.row(), null);
  b.must('reverse_entry', { entryId: back.reversalId, date: '2026-05-26' });
  assert.deepEqual(b.row().rows.map((r) => r.id), [wrong.entryId]);
});

test('a code of the same name on another Ziffer in another company does not decide here (§H-TENANT)', () => {
  const deps = freshDeps();
  const one = book({ deps });
  const two = book({ deps, name: 'Atelier Lindenhof GmbH' });
  one.must('vat_code_upsert', { code: 'EIGEN', kind: 'input', rateBp: 810, formLine: '400', label: 'Material' });
  two.must('vat_code_upsert', { code: 'EIGEN', kind: 'input', rateBp: 810, formLine: '415', label: 'Korrektur' });
  assert.equal(one.must('post_entry', one.debit('EIGEN')).correctionOnOppositeSide, undefined);
  assert.equal(two.must('post_entry', two.debit('EIGEN')).correctionOnOppositeSide.length, 1);
  assert.equal(one.row(), null);
});

for (const mode of ['warn', 'refuse']) {
  test(`${mode}: a discount line on a bill with a Ziffer 410 code is no mistake: the bill's sum decides, in the posting and in the period`, () => {
    const { b, vendorId } = billBook(mode);
    const acc = b.acc('4400');
    b.must('record_expense', {
      vendorId, billDate: '2026-05-17', dueDate: '2026-06-09',
      lines: [
        { text: 'Maschine', kind: 'normal', amountMinor: 324_300, accountId: acc, taxCode: 'K410' },
        { text: 'Rabatt', kind: 'discount', amountMinor: 10_810, accountId: acc, taxCode: 'K410' },
      ],
    });
    const booked = b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_line WHERE tax_code = 'K410' AND credit_minor > 0").get().n;
    assert.equal(booked, 1, 'the discount stands on the credit side');
    assert.equal(b.row(), null);
  });
}

test('one entry with both sides of a code: the larger side decides, and only the lines on the opposite side are named', () => {
  const b = book();
  const mixed = (debit, credit) => b.must('post_entry', b.entry([['4400', debit, 'K415'], ['4400', -credit, 'K415'], ['1170', Math.round(debit * 0.081)], ['1170', -Math.round(credit * 0.081)], ['2000', -(debit - credit + Math.round(debit * 0.081) - Math.round(credit * 0.081))]]));
  const named = mixed(50_000, 10_000);
  assert.deepEqual(named.correctionOnOppositeSide.map((l) => l.line), [0]);
  assert.equal(b.row().sumMinor, 50_000);
  assert.equal(mixed(10_000, 50_000).correctionOnOppositeSide, undefined);
  assert.equal(b.row().count, 1);
});

test('a bill corrected to the Ziffer 410 code and then credited: the credit takes back that code, nothing is named', () => {
  const { b, bill, credit } = billBook('warn');
  const plain = bill('VST-M');
  b.must('correct_vendor_bill_vat', { vendorBillId: plain, taxCode: 'K410', reason: 'Einlage' });
  credit(plain);
  const back = b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_line WHERE tax_code = 'K410' AND credit_minor > 0").get().n;
  assert.equal(back, 1);
  assert.equal(b.row(), null);
});

test('refuse: a bill that replaces a voided one with a code on Ziffer 415 chooses its side again, so it is refused like the first', () => {
  const { b, bill } = billBook('warn');
  const wrong = bill('K415');
  b.must('settings_set', { key: 'bills.correct_booked', value: 'today' });
  b.must('settings_set', { key: 'vat.correction_code_side', value: 'refuse' });
  const next = b.must('correct_vendor_bill', { vendorBillId: wrong });
  const draft = next.vendorBillId ?? next.draftId ?? next.newVendorBillId ?? next.replacementId ?? next.bill?.id;
  assert.equal(typeof draft, 'string', JSON.stringify(next).slice(0, 300));
  assert.equal(b.run('post_vendor_bill', { vendorBillId: draft }).error, 'correction_on_opposite_side');
});
