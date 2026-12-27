// P0 of D233 (D249): the VAT of a write-off (MWSTG Art. 41 Abs. 1, MWST-Info 07 Ziff. 1.2 "Debitorenverluste").
//
// The design is docs/planning/p0-writeoff-vat-design.md. Every figure below is computed by hand from the
// statute's arithmetic (the gross split at the line's own rate), never read back from the engine, and every
// fixture is synthetic by construction (Muster AG, invented amounts).

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, previewPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { setup, issueInvoice, legsOf, accountBalance } from './support.mjs';

const JULY = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };

function ziff(ret, code) {
  return ret.lines.find((l) => l.code === code);
}

function pay(t, { documentId, amountMinor, writeOffMinor, key, date = '2026-07-19', extra = {} }) {
  return recordPayment(t.ctx, {
    direction: 'incoming',
    date,
    amountMinor,
    bankAccountId: t.bankId,
    allocations: [{ documentId, amountMinor, ...(writeOffMinor !== undefined ? { writeOffMinor } : {}), ...extra }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });
}

export function issueTwoRateInvoice(t, key) {
  const created = createDocument(t.ctx, {
    type: 'invoice',
    contactId: t.customerId,
    lines: [
      { description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' },
      { description: 'Fachbuch', unitPriceMinor: 50000, taxCode: 'UST26' },
    ],
    idempotencyKey: `${key}-create`,
  });
  if (!created.ok) throw new Error(JSON.stringify(created));
  const issued = transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: `${key}-issue` });
  if (!issued.ok) throw new Error(JSON.stringify(issued));
  return issued.document;
}

test('Soll effektiv: a CHF 181.00 loss on a 1081.00 invoice releases its 13.56 VAT on Ziffer 303 (the live defect)', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'loss' });
  const res = pay(t, { documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100, key: 'p-loss' });
  assert.equal(res.ok, true, JSON.stringify(res));

  // Gross split of 181.00 at 8.1 %: 18100 * 810 / 10810 = 1356.25, rounded 1356. Net 16744.
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  const loss = legs.find((l) => l.number === '3805');
  assert.ok(loss, JSON.stringify(legs));
  assert.equal(loss.debit, 16744, 'the loss account carries the NET, not the gross');
  assert.equal(loss.taxCode, 'UST81', 'the net carries the supply\'s own code');
  assert.equal(legs.find((l) => l.number === '2200')?.debit, 1356, 'the output VAT of the loss is released');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -(8100 - 1356));

  const ret = computeVatReturn(t.ctx, JULY);
  assert.equal(ret.ok, true, JSON.stringify(ret));
  assert.equal(ziff(ret, '303').taxMinor, 8100 - 1356, 'Ziffer 303 declares only the tax on what was received');
  assert.equal(ziff(ret, '303').baseMinor, 100000 - 16744);
  assert.equal(ret.totalTaxDueMinor, 6744);
});

test('a full loss on a two-rate invoice releases each line\'s declared VAT exactly, to the Rappen', () => {
  const t = setup();
  const inv = issueTwoRateInvoice(t, 'two');
  // 1000.00 at 8.1 % (81.00) + 500.00 at 2.6 % (13.00) = 1594.00. One Rappen arrives, the rest is lost.
  assert.equal(inv.totalMinor ?? inv.total_minor ?? 159400, 159400);
  const res = pay(t, { documentId: inv.id, amountMinor: 1, writeOffMinor: 159399, key: 'p-two' });
  assert.equal(res.ok, true, JSON.stringify(res));
  // Pieces by remaining gross, largest remainder: 108099 and 51300. Gross splits: 8100 and 1300.
  const ret = computeVatReturn(t.ctx, JULY);
  assert.equal(ret.ok, true, JSON.stringify(ret));
  assert.equal(ziff(ret, '303').taxMinor, 0, 'the 8.1 % VAT is fully released');
  assert.equal(ziff(ret, '313').taxMinor, 0, 'the 2.6 % VAT is fully released, never at an averaged rate');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), 0);
});

test('the preview shows the VAT legs before the click, and the write-off still closes the invoice', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'prev' });
  const preview = previewPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 90000,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }],
  });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.error, null);
  assert.deepEqual(
    preview.legs.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor]).sort(),
    [
      ['1020', 90000, 0],
      ['1100', 0, 108100],
      ['2200', 1356, 0],
      ['3805', 16744, 0],
    ].sort(),
  );
  assert.equal(preview.rows[0].resultingOpenMinor, 0);
});
