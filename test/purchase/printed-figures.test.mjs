/**
 * The printed-figures check (owner 16.12.2026): a supplier bill read off paper is held to its own arithmetic
 * before it becomes a draft, because a misread digit passes bank reconciliation (TILL pays what it booked).
 *
 * THE CANONICAL PAPER is the suite's own: net CHF 1'000.00 + MWST 81.00 (8.1 %) = total 1'081.00. Each slip test
 * moves ONE printed figure by one Rappen, the misread the check exists for, and asserts the refusal names the
 * check that saw it and writes nothing. The pass tests prove the check does not refuse a correct bill in the
 * shapes that differ from the canonical one (cash rounding, lines, several rates, no VAT, Bezugsteuer, EUR).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVendorBill, recordExpense, updateVendorBillDraft, captureIntake, captureExtract, captureCommit, getCapture } from '../../dist/core/purchase/index.js';
import { checkPrintedFigures, printedTotalsRefusal } from '../../dist/core/purchase/printedFigures.js';
import { createContact } from '../../dist/core/sales/index.js';
import { setup, addVendor, billInput, billCounts } from './support.mjs';

const PAPER = { netMinor: 100000, vatMinor: 8100, grossMinor: 108100 };
const BILL = { netMinor: 100000, taxAmountMinor: 8100, grossMinor: 108100, payableMinor: 108100 };

const bills = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill WHERE workspace_id = ?').get(t.workspaceId).n;

// --- the pure check ------------------------------------------------------------------------------------

test('the canonical paper passes, and every comparison it could make was made', () => {
  const r = checkPrintedFigures(PAPER, BILL, 5, null);
  assert.equal(r.status, 'passed');
  assert.deepEqual(r.checks.map((c) => c.check), ['triangle', 'total', 'net', 'vat']);
});

for (const [key, check] of [['netMinor', 'triangle'], ['vatMinor', 'triangle'], ['grossMinor', 'triangle']]) {
  test(`a one-Rappen misread of the printed ${key} is refused by the ${check}`, () => {
    const r = checkPrintedFigures({ ...PAPER, [key]: PAPER[key] + 1 }, BILL, 5, null);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'figures_disagree');
    assert.equal(r.failed[0].check, check);
    assert.equal(Math.abs(r.failed[0].deltaMinor), 1);
    assert.equal(typeof r.hint, 'string');
  });
}

test('a one-Rappen slip in the AMOUNT entered (the paper read right) is refused against the paper', () => {
  // The bill was keyed as 1'081.06: the paper's three figures agree with each other, not with the bill.
  const r = checkPrintedFigures(PAPER, { netMinor: 100006, taxAmountMinor: 8100, grossMinor: 108106, payableMinor: 108106 }, 5, null);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failed.map((c) => c.check), ['total', 'net']);
});

test('swapped digits in a VAT-only reading are caught by the VAT comparison', () => {
  const r = checkPrintedFigures({ vatMinor: 1800, grossMinor: 108100 }, BILL, 5, 'total');
  assert.equal(r.ok, false);
  assert.deepEqual(r.failed.map((c) => c.check), ['vat']);
});

test('a cash rounding counts only when the paper prints it: inferred from a total ending in 0 or 5 it would hide a misread', () => {
  // net 1000.02 + VAT 81.00 = 1081.02, "Rundung -0.02", pay 1081.00; the rounded total is what was entered.
  const paper = { netMinor: 100002, vatMinor: 8100, grossMinor: 108100, roundingMinor: -2 };
  const ok = checkPrintedFigures(paper, BILL, 5, null);
  assert.equal(ok.status, 'passed', JSON.stringify(ok));
  // The same figures with no rounding printed: refused, exactly as a two-Rappen misread of the net is.
  const unprinted = checkPrintedFigures({ netMinor: 100002, vatMinor: 8100, grossMinor: 108100 }, BILL, 5, null);
  assert.equal(unprinted.ok, false);
  assert.equal(unprinted.failed[0].check, 'triangle');
  assert.doesNotMatch(unprinted.hint, /rounding/i, 'the refusal never invites a rounding to explain itself away');
  // A rounding beyond what a 5-Rappen rounding can do is no rounding.
  assert.equal(printedTotalsRefusal({ roundingMinor: 3 }).error, 'invalid_input');
  assert.equal(printedTotalsRefusal({ grossMinor: 108100, roundingMinor: -2 }), null);
});

test('only the total, entered as the amount, verifies nothing: not_checkable, never passed', () => {
  assert.equal(checkPrintedFigures({ grossMinor: 108100 }, BILL, 5, 'total').status, 'not_checkable');
  assert.equal(checkPrintedFigures({}, BILL, 5, 'total').status, 'not_checkable');
});

test('no VAT computed (code none) or a self-assessed one skips net and VAT, and the triangle still runs', () => {
  const none = { netMinor: 108100, taxAmountMinor: 0, grossMinor: 108100, payableMinor: 108100 };
  assert.equal(checkPrintedFigures(PAPER, none, 5, null).status, 'passed');
  const slip = checkPrintedFigures({ ...PAPER, vatMinor: 8101 }, none, 5, null);
  assert.equal(slip.ok, false);
  assert.equal(slip.failed[0].check, 'triangle');
  // Bezugsteuer: the paper states the net only, which is what the bill owes.
  const bezug = { netMinor: 100000, taxAmountMinor: 8100, grossMinor: 108100, payableMinor: 100000 };
  assert.equal(checkPrintedFigures({ grossMinor: 100000 }, bezug, 5, null).status, 'passed');
  assert.equal(checkPrintedFigures({ grossMinor: 100001 }, bezug, 5, null).ok, false);
});

test('printedTotals has a shape: an object of whole non-negative minor units, nothing else', () => {
  assert.equal(printedTotalsRefusal(undefined), null);
  assert.equal(printedTotalsRefusal({ netMinor: 1 }), null);
  for (const bad of [null, 5, [], { netMinor: 1.5 }, { netMinor: -1 }, { netMinor: '100' }, { totalMinor: 1 }]) {
    assert.equal(printedTotalsRefusal(bad).error, 'invalid_input', JSON.stringify(bad));
  }
});

// --- at the chokepoint ---------------------------------------------------------------------------------

test('create_vendor_bill: the canonical paper passes and says so; a one-Rappen slip is refused, nothing written', () => {
  const t = setup();
  const vendorId = addVendor(t.ctx);
  const ok = createVendorBill(t.ctx, billInput(t, vendorId, { printedTotals: PAPER }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.figuresCheck, 'passed');
  const before = billCounts(t.store, t.workspaceId);
  const bad = createVendorBill(t.ctx, billInput(t, vendorId, { printedTotals: { ...PAPER, netMinor: 100001 } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'figures_disagree');
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
});

test('create_vendor_bill without printedTotals is unchanged (no figuresCheck in the answer)', () => {
  const t = setup();
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx)));
  assert.equal(res.ok, true);
  assert.equal('figuresCheck' in res, false);
});

test('a bill with lines: one line misread by a Rappen is refused against the printed net (net) and the printed total (gross)', () => {
  const t = setup();
  const vendorId = addVendor(t.ctx);
  const line = (amountMinor) => ({ text: 'Papier', amountMinor, taxCode: 'VST-M', accountId: t.acc('6500') });
  // Net mode: the paper's lines are nets.
  const netOk = createVendorBill(t.ctx, billInput(t, vendorId, { amountIsGross: false, lines: [line(60000), line(40000)], printedTotals: PAPER }));
  assert.equal(netOk.ok, true, JSON.stringify(netOk));
  assert.equal(netOk.figuresCheck, 'passed');
  const netSlip = createVendorBill(t.ctx, billInput(t, vendorId, { amountIsGross: false, lines: [line(60001), line(40000)], printedTotals: PAPER }));
  assert.equal(netSlip.error, 'figures_disagree');
  // The net carries the VAT tolerance (the paper and TILL round VAT differently); the exact total sees the Rappen.
  assert.ok(netSlip.failed.some((c) => c.check === 'total' && c.deltaMinor === -1), JSON.stringify(netSlip.failed));
  // Gross mode: the paper's lines are totals.
  const grossSlip = createVendorBill(t.ctx, billInput(t, vendorId, { amountIsGross: true, lines: [line(64860), line(43241)], printedTotals: { grossMinor: 108100 } }));
  assert.equal(grossSlip.error, 'figures_disagree');
  assert.equal(grossSlip.failed[0].check, 'total');
  assert.equal(grossSlip.failed[0].deltaMinor, -1);
});

test('a bill with two rates passes when the paper is right', () => {
  const t = setup();
  const vendorId = addVendor(t.ctx);
  const res = createVendorBill(t.ctx, billInput(t, vendorId, {
    amountIsGross: false,
    lines: [
      { text: 'Beratung', amountMinor: 100000, taxCode: 'VST-M', accountId: t.acc('6500') },
      { text: 'Fachbuch', amountMinor: 10000, taxCode: 'VST-M26', accountId: t.acc('6500') },
    ],
    // 1'000.00 at 8.1 % (81.00) + 100.00 at 2.6 % (2.60): net 1'100.00, MWST 83.60, total 1'183.60.
    printedTotals: { netMinor: 110000, vatMinor: 8360, grossMinor: 118360 },
  }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.figuresCheck, 'passed');
});

test('a bill without VAT (code none) is not refused for the VAT its paper shows', () => {
  const t = setup();
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx), { taxCode: 'none', printedTotals: PAPER }));
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('a EUR bill is checked in its own currency', () => {
  const t = setup();
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx), { currency: 'EUR', fxRate: '0.95', printedTotals: PAPER }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.figuresCheck, 'passed');
});

test('update_vendor_bill_draft holds new printedTotals too, so a draft cannot be edited past the check', () => {
  const t = setup();
  const created = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx)));
  assert.equal(created.ok, true);
  const bad = updateVendorBillDraft(t.ctx, { vendorBillId: created.vendorBillId, printedTotals: { ...PAPER, vatMinor: 8101 }, idempotencyKey: 'u-1' });
  assert.equal(bad.error, 'figures_disagree');
  const good = updateVendorBillDraft(t.ctx, { vendorBillId: created.vendorBillId, printedTotals: PAPER, idempotencyKey: 'u-2' });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.figuresCheck, 'passed');
});

// --- through the Belegeingang ------------------------------------------------------------------------

const RASTER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 4, 6, 8, 10, 12, 14, 16]).toString('base64');

function readCapture(t, figures, key) {
  // Each reading is its own document: the same bytes would be the same capture.
  const bytes = Buffer.concat([Buffer.from(RASTER, 'base64'), Buffer.from(key)]).toString('base64');
  const intake = captureIntake(t.ctx, { contentBase64: bytes, mime: 'image/png', filename: `beleg-${key}.png`, idempotencyKey: `in-${key}` });
  assert.equal(intake.ok, true, JSON.stringify(intake));
  const money = (minor) => ({ minor, currency: 'CHF' });
  const x = captureExtract(t.ctx, {
    captureId: intake.captureId,
    source: 'agent',
    fields: [
      { key: 'amount', value: money(figures.grossMinor), confidence: 'high' },
      { key: 'net_amount', value: money(figures.netMinor), confidence: 'high' },
      { key: 'vat_amount', value: money(figures.vatMinor), confidence: 'high' },
    ],
    idempotencyKey: `x-${key}`,
  });
  assert.equal(x.ok, true, JSON.stringify(x));
  return intake.captureId;
}

function commit(t, captureId, vendorId, key) {
  return captureCommit(t.ctx, {
    captureId,
    target: { kind: 'vendor_bill', vendorId, billDate: '2026-07-01', expenseAccountId: t.acc('6500'), taxCode: 'VST-M' },
    idempotencyKey: `c-${key}`,
  });
}

test('capture_commit: three figures read off paper that disagree by a Rappen are refused; nothing is drafted or linked', () => {
  const t = setup();
  const v = createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Druckerei GmbH', idempotencyKey: 'v' });
  assert.equal(v.ok, true);
  const captureId = readCapture(t, { ...PAPER, grossMinor: 108106 }, 'slip');
  const refused = commit(t, captureId, v.contact.id, 'slip');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'figures_disagree');
  assert.equal(bills(t), 0);
  assert.equal(getCapture(t.ctx, { captureId }).capture.status, 'needs_review');
  const linked = t.store.db.prepare("SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND entity_kind = 'vendor_bill'").get(t.workspaceId).n;
  assert.equal(linked, 0);

  // The same paper read right commits.
  const good = readCapture(t, PAPER, 'good');
  const ok = commit(t, good, v.contact.id, 'good');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.figuresCheck, 'passed', 'the commit answer says what was checked');
  assert.equal(bills(t), 1);

  // A paper that prints VAT 0.00 states it: read as zero, not dropped, so a bill booked with VAT is refused.
  const zero = readCapture(t, { netMinor: 100000, vatMinor: 0, grossMinor: 100000 }, 'zero');
  const zeroRes = commit(t, zero, v.contact.id, 'zero');
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.error, 'figures_disagree');
  assert.ok(zeroRes.failed.some((f) => f.check === 'vat'), JSON.stringify(zeroRes));
});

// --- the non-author review of 16.12.2026 (D59) --------------------------------------------------------------

test('the paper rounds the VAT on its total, TILL per line: a correct bill with odd line amounts passes', () => {
  // 2 x 5.00 gross at 8.1 %: the paper prints 9.25 + 0.75 = 10.00; TILL's per-line VAT is 0.37 + 0.37 = 0.74.
  const computed = { netMinor: 926, taxAmountMinor: 74, grossMinor: 1000, payableMinor: 1000 };
  assert.equal(checkPrintedFigures({ netMinor: 925, vatMinor: 75, grossMinor: 1000 }, computed, 5, null).status, 'passed');
  const t = setup();
  const line = { text: 'Kaffee', amountMinor: 500, taxCode: 'VST-M', accountId: t.acc('6500') };
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx), { amountIsGross: true, lines: [line, { ...line }], printedTotals: { netMinor: 925, vatMinor: 75, grossMinor: 1000 } }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.figuresCheck, 'passed');
  // A VAT the paper rounded two Rappen off TILL's, head-only, also passes: the net carries the VAT tolerance.
  const head = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx, 'Zweiter Lieferant AG'), { amountMinor: 1360, printedTotals: { netMinor: 1260, vatMinor: 100, grossMinor: 1360 } }));
  assert.equal(head.ok, true, JSON.stringify(head));
});

test('an import VAT bill (Einfuhrsteuer) is held to its total, never to the customs value printed beside it', () => {
  const computed = { netMinor: 0, taxAmountMinor: 8100, grossMinor: 8100, payableMinor: 8100 };
  assert.equal(checkPrintedFigures({ netMinor: 100000, vatMinor: 8100, grossMinor: 8100 }, computed, 5, null).status, 'passed');
  const slip = checkPrintedFigures({ netMinor: 100000, vatMinor: 8100, grossMinor: 8101 }, computed, 5, null);
  assert.equal(slip.ok, false);
  assert.equal(slip.failed[0].check, 'total');
  // The printed VAT is the amount owed, held to the Rappen too.
  const vatSlip = checkPrintedFigures({ netMinor: 100000, vatMinor: 8101, grossMinor: 8100 }, computed, 5, 'total');
  assert.equal(vatSlip.ok, false);
  assert.equal(vatSlip.failed[0].check, 'vat');
  const t = setup();
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx), { amountMinor: 8100, taxCode: 'IMPORT', printedTotals: { netMinor: 100000, vatMinor: 8100, grossMinor: 8100 } }));
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('a cash rounding needs a total ending in 0 or 5: a made-up one cannot explain away a misread total', () => {
  // The paper: 100.00 + 8.10 = 108.10. The total misread as 108.12, "explained" by a rounding of +2.
  assert.equal(printedTotalsRefusal({ netMinor: 10000, vatMinor: 810, grossMinor: 10812, roundingMinor: 2 }).error, 'invalid_input');
  assert.equal(printedTotalsRefusal({ netMinor: 10000, roundingMinor: -2 }).error, 'invalid_input', 'no total, no rounding');
  const t = setup();
  const res = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx), { amountMinor: 10812, printedTotals: { netMinor: 10000, vatMinor: 810, grossMinor: 10812, roundingMinor: 2 } }));
  assert.equal(res.ok, false);
  assert.equal(bills(t), 0);
});

test('only tolerant comparisons ran: coarse, never passed, because a Rappen could still be wrong', () => {
  // VAT and total printed, the total being the amount entered: the VAT comparison cannot see a Rappen.
  assert.equal(checkPrintedFigures({ vatMinor: 8100, grossMinor: 108100 }, BILL, 5, 'total').status, 'coarse');
  assert.equal(checkPrintedFigures({ netMinor: 100000, grossMinor: 108100 }, BILL, 5, 'total').status, 'coarse');
  // A bill with lines compares its total exactly: passed.
  assert.equal(checkPrintedFigures({ grossMinor: 108100 }, BILL, 5, null).status, 'passed');
});

test('record_expense reports the check in its answer too', () => {
  const t = setup();
  const res = recordExpense(t.ctx, billInput(t, addVendor(t.ctx), { printedTotals: PAPER }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.figuresCheck, 'passed');
});
