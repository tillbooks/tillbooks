// Judge round 4 (D216, the Übersicht's Debitoren tile): "Debitoren offen 28'000.78, Überfällig 28'945.66", an
// overdue part larger than the figure it is part of. Not a wrong sum: the figure is A16's open total, which nets the
// customers' credits (an over-payment parked on account, a credit note of a paid invoice: negative open items), while
// the overdue part counts only the items past their due date. The tile now carries those credits as
// `detail.creditMinor`, so the face can say why. Synthetic data, invented here; nothing is posted by the read.
import test from 'node:test';
import assert from 'node:assert/strict';

import { agingReport, listOpenItems } from '../../dist/core/debtors/index.js';
import { dashboardTile } from '../../dist/core/dashboards/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';

import { setup, issueInvoice, GROSS_MINOR } from '../debtors/support.mjs';

const AS_OF = '2026-07-20';

test('the Debitoren tile carries the customers credits, so an overdue part above the open total adds up', () => {
  const t = setup();
  // One invoice past due and unpaid.
  issueInvoice(t.at('2026-05-01T00:00:00.000Z'), { contactId: t.customerId, dueDate: '2026-05-31', key: 'inv-late' });
  // One invoice paid with a large over-payment: the surplus is a negative open item (a Guthaben), not due.
  const paidInv = issueInvoice(t.at('2026-06-01T00:00:00.000Z'), { contactId: t.customerId, dueDate: '2026-06-30', key: 'inv-paid' });
  const surplus = GROSS_MINOR + 5000;
  const paid = recordPayment(t.at('2026-06-10T00:00:00.000Z'), {
    direction: 'incoming',
    date: '2026-06-10',
    amountMinor: GROSS_MINOR + surplus,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: [{ documentId: paidInv.id, amountMinor: GROSS_MINOR }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'pay-over',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));

  const aging = agingReport(t.ctx, { asOf: AS_OF });
  assert.equal(aging.ok, true, JSON.stringify(aging));
  // The case the owner would call impossible: the overdue part above the open total.
  assert.equal(aging.baseOverdueMinor, GROSS_MINOR);
  assert.equal(aging.baseTotalOpenMinor, GROSS_MINOR - surplus);
  assert.ok(aging.baseOverdueMinor > aging.baseTotalOpenMinor, 'non-vacuous: overdue exceeds the open total');

  const res = dashboardTile(t.ctx, { tile: 'ar_aging', from: AS_OF, to: AS_OF });
  assert.equal(res.ok, true, JSON.stringify(res));
  const tile = res.tile;
  assert.equal(tile.valueRappen, aging.baseTotalOpenMinor);
  assert.equal(tile.detail.overdueMinor, aging.baseOverdueMinor);
  // The credits are the negative open items of the same day, exactly.
  const items = listOpenItems(t.ctx, { asOf: AS_OF }).items;
  const credits = items.filter((i) => i.baseOpenMinor < 0).reduce((n, i) => n + i.baseOpenMinor, 0);
  assert.equal(credits, -surplus);
  assert.equal(tile.detail.creditMinor, credits);
  // And the figure adds up: overdue + not yet due + credits = open.
  const notDue = items.filter((i) => !i.overdue && i.baseOpenMinor > 0).reduce((n, i) => n + i.baseOpenMinor, 0);
  assert.equal(tile.detail.overdueMinor + notDue + tile.detail.creditMinor, tile.valueRappen);
});

test('without credits the tile says zero, never a missing figure', () => {
  const t = setup();
  issueInvoice(t.at('2026-05-01T00:00:00.000Z'), { contactId: t.customerId, dueDate: '2026-05-31', key: 'inv-only' });
  const res = dashboardTile(t.ctx, { tile: 'ar_aging', from: AS_OF, to: AS_OF });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.tile.detail.creditMinor, 0);
});
