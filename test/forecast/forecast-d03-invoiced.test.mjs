/**
 * D235, C03 US-C03.7 (row fc-d03-invoiced): a won deal billed through a D03 sales order leaves "won, not invoiced"
 * once the invoice is ISSUED; a draft or a cancelled invoice never counts. The same issued invoice is not
 * "invoiced without a deal" in the forecast against actual, so one revenue is never carried twice. Synthetic data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, workspaceId, input) => getAction(name).run(deps, { workspaceId, ...input });
const must = (deps, name, workspaceId, input) => {
  const r = call(deps, name, workspaceId, input);
  assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
  return r;
};

/** A registered book with one customer, a won deal whose accepted quote raised a confirmed D03 order. */
function wonDealWithOrder(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Schreinerei Aebi AG', `${seed}-ws`);
  call(deps, 'vat_seed_defaults', workspaceId, {});
  call(deps, 'set_vat_method', workspaceId, { vatMethod: 'effektiv', vatAccounting: 'soll' });
  call(deps, 'set_creditor_profile', workspaceId, {
    creditorName: 'Schreinerei Aebi AG',
    address: { street: 'Dorfstrasse', buildingNo: '7', zip: '3000', town: 'Bern', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const contactId = must(deps, 'create_contact', workspaceId, { partyRole: 'customer', name: 'Velo Kurmann GmbH', idempotencyKey: `${seed}-c` }).contact.id;
  const dealId = must(deps, 'deals_create', workspaceId, { contactId, title: 'Werkstatt einrichten', valueMinor: 250000, idempotencyKey: `${seed}-d` }).dealId;
  const quote = must(deps, 'quotes_create', workspaceId, {
    contactId,
    dealId,
    lines: [{ description: 'Einrichtung Werkstatt', unitPriceMinor: 250000, taxCode: 'UST81' }],
    idempotencyKey: `${seed}-q`,
  });
  const quoteId = quote.document.id;
  must(deps, 'quotes_send', workspaceId, { quoteId, idempotencyKey: `${seed}-qs` });
  must(deps, 'quotes_accept', workspaceId, { quoteId, idempotencyKey: `${seed}-qa` });
  must(deps, 'deals_mark', workspaceId, { dealId, status: 'won', idempotencyKey: `${seed}-dw` });
  const order = must(deps, 'sales_order_from_quote', workspaceId, { quoteId, idempotencyKey: `${seed}-so` }).salesOrder.id;
  // A service line is delivered at confirm, so the order is ready to invoice.
  must(deps, 'sales_order_confirm', workspaceId, { salesOrderId: order, idempotencyKey: `${seed}-sok` });
  return { deps, workspaceId, order, seed };
}

// D235 W3 (US-C03.8): a won deal whose quote became a confirmed D03 order counts once, as the order, so "still to
// invoice" is the won component plus the order component, and never both for the same revenue.
const wonUninvoiced = (w) => {
  const r = must(w.deps, 'forecast_revenue', w.workspaceId, { horizonMonths: 2 });
  assert.equal(r.totalWonUninvoicedMinor, 0, 'the deal with an order is counted as its order, never twice');
  return r.totalWonUninvoicedMinor + r.totalOrdersUninvoicedMinor;
};

test('a D03 draft invoice keeps the deal in won-not-invoiced; issuing it takes the deal out', () => {
  const w = wonDealWithOrder('fc-iss');
  assert.equal(wonUninvoiced(w), 250000, 'won, no invoice yet');
  const inv = must(w.deps, 'sales_order_invoice', w.workspaceId, { salesOrderId: w.order, idempotencyKey: 'fc-iss-soi' });
  assert.equal(wonUninvoiced(w), 250000, 'a draft invoice is not invoiced');
  must(w.deps, 'issue_invoice', w.workspaceId, { invoiceId: inv.invoiceId, idempotencyKey: 'fc-iss-ii' });
  assert.equal(wonUninvoiced(w), 0, 'the issued invoice reached through the D03 order counts');

  const period = must(w.deps, 'get_document', w.workspaceId, { documentId: inv.invoiceId }).document.issueDate.slice(0, 7);
  const vs = must(w.deps, 'forecast_vs_actual', w.workspaceId, { period });
  assert.equal(vs.wonNotInvoicedMinor, 0);
  assert.equal(vs.invoicedWithoutDealMinor, 0, 'the D03 invoice reaches its deal, so it is not revenue without a deal');
});

test('a cancelled D03 draft invoice never counts as invoiced', () => {
  const w = wonDealWithOrder('fc-cx');
  const inv = must(w.deps, 'sales_order_invoice', w.workspaceId, { salesOrderId: w.order, idempotencyKey: 'fc-cx-soi' });
  must(w.deps, 'transition_document', w.workspaceId, { documentId: inv.invoiceId, to: 'cancelled', idempotencyKey: 'fc-cx-del' });
  assert.equal(wonUninvoiced(w), 250000);
});
