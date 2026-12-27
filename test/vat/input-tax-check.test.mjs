// @ts-nocheck
/**
 * V9 of the VAT benchmark (26.12.2026): input tax booked on 1170 or 1171 without a tax code is in no Ziffer, and the
 * return used to say «reconciled» all the same. What must hold: the return names the difference and the booking, a coded
 * booking is quiet, no hash bound to a return moves, a Saldo book is not compared, and another company in the same
 * database changes nothing. Invented book: Atelier Lindenhof GmbH.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { returnHashOf } from '../../dist/core/checklists/hash.js';
import { evaluateCheck } from '../../dist/core/checklists/checks.js';
import { liveReturnOf } from '../../dist/core/checklists/anchor.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
let n = 0;
const key = () => `itc-${(n += 1)}`;

function book({ method = 'effektiv', deps = freshDeps(), name = 'Atelier Lindenhof GmbH' } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-01-05T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  b.must('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}) });
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  /** Lines as [account, minor (+ debit, - credit), tax code?]. */
  b.post = (date, lines) =>
    b.must('post_entry', { date, source: 'manual', description: 'Material', lines: lines.map(([number, m, taxCode]) => ({ account: b.acc(number), ...(m > 0 ? { debit: m } : { credit: -m }), ...(taxCode ? { taxCode } : {}) })) }).entryId;
  b.ret = (span = Q1) => b.must('vat_return', span);
  b.checks = (span = Q1) => b.must('vat_period_checks', span);
  b.line = (code, span = Q1) => b.ret(span).lines.find((l) => l.code === code)?.taxMinor ?? 0;
  b.ctx = () => makeContext(deps.store, { workspaceId: b.workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  b.step = (span = Q1) => evaluateCheck(b.ctx(), 'abstimmung_resolved', { label: '2026-Q1', ...span }, { anchor: { kind: 'vat_return' }, vatReturn: () => liveReturnOf(b.ctx(), span) });
  return b;
}
const uncoded = (b, date = '2026-02-10') => b.post(date, [['4400', 200000], ['1170', 16200], ['1020', -216200]]);
const coded = (b, date = '2026-02-10') => b.post(date, [['4400', 200000, 'VST-M'], ['1170', 16200], ['1020', -216200]]);

test('V9: input tax booked without a code is named: not reconciled, the difference and the booking', () => {
  const b = book();
  const entryId = uncoded(b);
  const r = b.ret();
  // The figure itself is not invented: no code, no Ziffer.
  assert.equal(b.line('400'), 0);
  assert.equal(r.totalInputTaxMinor, 0);
  assert.equal(r.reconciled, false);
  assert.deepEqual(r.inputTaxCheck, { applicable: true, kind: 'open', accounts: ['1170', '1171'], returnMinor: 0, bookedMinor: 16200, driftMinor: -16200, roundingMinor: 0 });
  // The 2200 check is what it was.
  assert.deepEqual([r.reconciliation.driftMinor, r.bridge.kind, r.bridge.unexplainedMinor], [0, 'match', 0]);
  const c = b.checks();
  assert.equal(c.difference, null);
  assert.deepEqual(c.inputDifference.rows.map((x) => [x.id, x.amountMinor]), [[entryId, -16200]]);
  assert.deepEqual([c.inputDifference.differenceMinor, c.inputDifference.total, c.inputDifference.unattributedMinor], [-16200, 1, 0]);
  assert.deepEqual([b.step().passed, b.step().count], [false, 1]);
});

test('the same purchase with its code: Ziffer 400 carries it and nothing is open', () => {
  const b = book();
  coded(b);
  const r = b.ret();
  assert.equal(b.line('400'), 16200);
  assert.equal(r.reconciled, true);
  assert.deepEqual(r.inputTaxCheck, { applicable: true, kind: 'match', accounts: ['1170', '1171'], returnMinor: 16200, bookedMinor: 16200, driftMinor: 0, roundingMinor: 0 });
  assert.equal(b.checks().inputDifference, null);
  assert.equal(b.step().passed, true);
});

test('both in one quarter, 1171 too: only the uncoded bookings are open, each with its share', () => {
  const b = book();
  coded(b, '2026-01-20');
  const a = uncoded(b, '2026-02-10');
  const m = b.post('2026-03-03', [['1500', 100000], ['1171', 8100], ['1020', -108100]]);
  const r = b.ret();
  assert.deepEqual([r.inputTaxCheck.returnMinor, r.inputTaxCheck.bookedMinor, r.inputTaxCheck.driftMinor], [16200, 40500, -24300]);
  assert.deepEqual(b.checks().inputDifference.rows.map((x) => [x.id, x.amountMinor]), [[a, -16200], [m, -8100]]);
});

test('taken back in the same quarter it is quiet; taken back in the next one, each quarter shows its side', () => {
  const same = book();
  same.must('reverse_entry', { entryId: uncoded(same), date: '2026-03-20' });
  assert.deepEqual([same.ret().reconciled, same.ret().inputTaxCheck.driftMinor], [true, 0]);

  const later = book();
  later.must('reverse_entry', { entryId: uncoded(later), date: '2026-04-20' });
  assert.equal(later.ret(Q1).inputTaxCheck.driftMinor, -16200);
  assert.equal(later.ret(Q2).inputTaxCheck.driftMinor, 16200);
  assert.equal(later.ret(Q2).reconciled, false);
});

test('ordinary roads stay quiet: a bill, its payment with Skonto, a cash purchase', () => {
  const b = book();
  const vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }).contact.id;
  const bill = b.must('record_expense', { vendorId: vendor, billDate: '2026-01-15', dueDate: '2026-02-14', amountMinor: 324300, amountIsGross: true, expenseAccountId: b.acc('4400'), description: 'Material', taxCode: 'VST-M' });
  b.must('record_payment', { direction: 'outgoing', date: '2026-01-25', amountMinor: 317814, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: vendor, intent: 'post_payment', allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 317814, skontoMinor: 6000 }] });
  b.must('book_cash_entry', { direction: 'out', amountMinor: 10810, date: '2026-02-02', reasonId: 'office_supplies', party: 'Papeterie Lindengrund', purpose: 'Papier', vatCode: 'VST-M' });
  const r = b.ret();
  // 243.00 on the bill, 4.86 back with the Skonto, 8.10 from the till.
  assert.equal(r.inputTaxCheck.bookedMinor, 24300 - 486 + 810);
  assert.deepEqual([r.inputTaxCheck.kind, r.inputTaxCheck.driftMinor, r.reconciled], ['match', 0, true]);
  assert.equal(r.inputTaxCheck.returnMinor, r.totalInputTaxMinor);
});

test('no hash bound to a return moves: the finding is left out, and `reconciled` enters as the 2200 check', () => {
  const before = (payload) => {
    const { ok: _ok, settlement: _s, inputTaxCheck: _i, ...rest } = payload;
    return createHash('sha256').update(JSON.stringify({ ...rest, reconciled: rest.reconciliation.applicable ? rest.reconciliation.driftMinor === 0 : null })).digest('hex');
  };
  const quiet = book();
  coded(quiet);
  assert.equal(returnHashOf(quiet.ret()), before(quiet.ret()));
  // The payload of a return without a finding is, key for key, what it was plus the one new key.
  const { inputTaxCheck: _gone, ...old } = quiet.ret();
  assert.equal(returnHashOf(quiet.ret()), returnHashOf(old));

  const open = book();
  coded(open, '2026-01-20');
  const hashBefore = returnHashOf(open.ret());
  uncoded(open);
  assert.equal(open.ret().reconciled, false);
  // An uncoded booking on 1170 moves no Ziffer, so it moved no hash before and moves none now.
  assert.equal(returnHashOf(open.ret()), hashBefore);

  const saldo = book({ method: 'saldo' });
  saldo.post('2026-02-01', [['1020', 108100], ['3200', -100000, 'UST81'], ['2200', -8100]]);
  assert.equal(returnHashOf(saldo.ret({ periodStart: '2026-01-01', periodEnd: '2026-06-30' })), before(saldo.ret({ periodStart: '2026-01-01', periodEnd: '2026-06-30' })));
});

test('Saldo: no input tax to compare, and the return says not applicable', () => {
  const b = book({ method: 'saldo' });
  b.post('2026-02-01', [['1020', 108100], ['3200', -100000, 'UST81'], ['2200', -8100]]);
  // A stray leg on 1170 is the sibling repair's to name (N4); this check stays out of a Saldo book.
  uncoded(b);
  const r = b.ret({ periodStart: '2026-01-01', periodEnd: '2026-06-30' });
  assert.equal(r.reconciled, null);
  assert.deepEqual([r.inputTaxCheck.applicable, r.inputTaxCheck.kind, r.inputTaxCheck.driftMinor], [false, 'notApplicable', 0]);
  assert.equal(b.checks({ periodStart: '2026-01-01', periodEnd: '2026-06-30' }).inputDifference, null);
});

test('another currency: a Rappen of conversion rounding on 1170 is no difference, and no Ziffer moves for it', () => {
  // 4.40, 4.40 and minus 8.80 EUR gross at 0.95: the tax is 0.33, 0.33 and minus 0.66 EUR, booked 0.31, 0.31 and minus 0.63 CHF.
  const b = book();
  const composed = b.must('compose_entry', { mode: 'expand', date: '2026-02-10', currency: 'EUR', fxRate: '0.95', lines: [
    { account: b.acc('6500'), side: 'debit', amount: 440, gross: true, taxCode: 'VST-M' },
    { account: b.acc('6570'), side: 'debit', amount: 440, gross: true, taxCode: 'VST-M' },
    { account: b.acc('4400'), side: 'credit', amount: 880, gross: true, taxCode: 'VST-M' },
  ] });
  b.must('post_entry', { date: '2026-02-10', source: 'manual', description: 'Umbuchung', currency: 'EUR', fxRate: '0.95', lines: composed.lines });
  const r = b.ret();
  assert.equal(r.inputTaxCheck.bookedMinor, -1);
  // The form's figure is the one it had before the check existed.
  assert.equal(b.line('400'), 0);
  assert.deepEqual([r.inputTaxCheck.kind, r.inputTaxCheck.driftMinor, r.inputTaxCheck.roundingMinor, r.reconciled], ['match', 0, 1, true]);
  assert.equal(b.checks().inputDifference, null);
  assert.equal(b.step().passed, true);
});

test('the rounding room is only for coded lines in another currency: the same Rappen typed in francs is a difference', () => {
  const b = book();
  const id = b.post('2026-02-10', [['1170', 1], ['1020', -1]]);
  const r = b.ret();
  assert.deepEqual([r.inputTaxCheck.kind, r.inputTaxCheck.driftMinor, r.inputTaxCheck.roundingMinor], ['open', -1, 0]);
  assert.deepEqual(b.checks().inputDifference.rows.map((x) => [x.id, x.amountMinor]), [[id, -1]]);
  // And a booking in another currency WITHOUT a code has no room either.
  const eur = book();
  eur.must('post_entry', { date: '2026-02-10', source: 'manual', description: 'Material', currency: 'EUR', fxRate: '0.95', lines: [{ account: eur.acc('1170'), debit: 1 }, { account: eur.acc('1020'), credit: 1 }] });
  assert.equal(eur.ret().inputTaxCheck.kind, 'open');
});

test('one booking open on both sides: Bezugsteuer typed without a code shows on 2200 and on 1170', () => {
  const b = book();
  const id = b.post('2026-02-10', [['4400', 100000], ['1170', 8100], ['2200', -8100], ['1020', -100000]]);
  const r = b.ret();
  assert.deepEqual([r.reconciliation.driftMinor, r.inputTaxCheck.driftMinor, r.reconciled], [-8100, -8100, false]);
  const c = b.checks();
  assert.deepEqual([c.difference.rows.map((x) => [x.id, x.amountMinor]), c.inputDifference.rows.map((x) => [x.id, x.amountMinor])], [[[id, -8100]], [[id, -8100]]]);
});

test('§H-TENANT: another company in the same database with uncoded input tax opens nothing here', () => {
  const deps = freshDeps();
  const mine = book({ deps });
  const other = book({ deps, name: 'Velowerk Sihl GmbH' });
  assert.notEqual(mine.workspaceId, other.workspaceId);
  coded(mine);
  const foreign = uncoded(other);
  assert.deepEqual([mine.ret().reconciled, mine.ret().inputTaxCheck.bookedMinor, mine.ret().inputTaxCheck.driftMinor], [true, 16200, 0]);
  assert.equal(mine.checks().inputDifference, null);
  assert.deepEqual(other.checks().inputDifference.rows.map((x) => x.id), [foreign]);
});

test('reading the return writes nothing', () => {
  const b = book();
  uncoded(b);
  const count = () => b.deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) AS e, (SELECT COUNT(*) FROM journal_line) AS l').get();
  const before = count();
  b.ret();
  b.checks();
  assert.deepEqual(count(), before);
});
