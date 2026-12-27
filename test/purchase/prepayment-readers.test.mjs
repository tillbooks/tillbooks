// @ts-nocheck
/**
 * A47 (§5, N10): the readers that add up what a supplier billed count each purchase once, whether the final bill shows
 * the whole amount or only the rest after its Anzahlung. The purchase is 10'000.00 net, 3'000.00 of it in advance. Every
 * name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, ties } from '../support/prepayment-world.mjs';

const YEAR = { from: '2026-01-01', to: '2026-12-31' };

function bought(shows) {
  const b = invoiceWorld();
  const project = b.must('project_create', { name: 'Werkstatt', contactId: b.cust }).project.id;
  b.must('supplier_bonus_agreement_set', { supplierContactId: b.vend, year: 2026, rateBp: 200 });
  const figures = () => ({
    project: b.must('costing_project_pl', { projectId: project }).costMinor,
    budget: b.must('project_budget_actual', { projectId: project }).actualCostMinor,
    bonus: b.must('supplier_bonus_progress', { supplierContactId: b.vend, year: 2026 }).progress[0].billedRappen,
    spend: b.must('vendor_spend', YEAR).netMinor,
    gross: b.must('vendor_spend', { ...YEAR, vendorId: b.vend }).vendors[0]?.grossMinor ?? 0,
  });
  const pre = b.invoiced('2026-03-15', 3243);
  const atFirst = figures();
  const suggested = b.must('suggest_vendor_bill_coding', { vendorId: b.vend });
  const final = b.final('2026-05-20', shows === 'rest' ? 7567 : 10810, { projectId: project });
  const used = b.setOff(pre.id, final.bill, 3243, { billShows: shows });
  assert.equal(used.ok, true, JSON.stringify(used));
  return { b, project, figures, atFirst, suggested, pre, final, used };
}
const all = (net, gross) => ({ project: net, budget: net, bonus: net, spend: net, gross });

test('an Anzahlungsrechnung alone is no purchase: no project cost, no bonus volume, no spend, and it codes no later bill', () => {
  const { atFirst, suggested } = bought('full');
  assert.deepEqual(atFirst, all(0, 0));
  assert.equal(suggested.suggestion ?? null, null, JSON.stringify(suggested));
});

for (const shows of ['full', 'rest']) {
  test(`the final bill shows ${shows === 'full' ? 'the whole amount' : 'only the rest'}: 10'000.00 is counted once by every reader`, () => {
    const { b, figures, project } = bought(shows);
    assert.deepEqual(figures(), all(c(10000), c(10810)));
    assert.equal(b.net('6500'), c(10000), 'what the books say');
    const early = b.must('costing_project_pl', { projectId: project, asOf: '2026-05-19' });
    assert.equal(early.costMinor, 0);
    ties(b);
  });
}

test('the set-off taken back: a bill that shows only the rest counts what it shows again', () => {
  const { b, figures, used } = bought('rest');
  const back = b.release(used.useId ?? used.applicationId);
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(figures(), all(c(7000), c(7567)));
  assert.equal(b.net('6500'), c(7000));
  ties(b);
});

test('a credit note on the Anzahlungsrechnung lowers no spend: the Anzahlung was none', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const draft = b.must('create_vendor_credit', { correctsBillId: pre.bill, creditDate: '2026-04-01', amountMinor: c(1081) });
  b.must('post_vendor_credit', { vendorCreditId: draft.vendorCreditId });
  assert.equal(b.must('vendor_spend', YEAR).netMinor, 0);
});

test("another company's Anzahlung, stored first, never adds to this company's figures", () => {
  const beside = bought('rest');
  const own = invoiceWorld({ beside: beside.b });
  own.final('2026-05-20', 1081);
  assert.equal(own.must('vendor_spend', YEAR).netMinor, c(1000));
});
