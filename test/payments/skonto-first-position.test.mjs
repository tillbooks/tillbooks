/**
 * A14: a Skonto on an invoice with one code and lines in two rate eras. Until 26.12.2026 the whole of it was priced at the
 * date of the first position (1.54 or 1.62, by the order of the lines). N41 answered the open question: each era's share at
 * its own rate, so both orders correct 1.58 (`payments.skonto_rate_eras`, `test/vat/skonto-rate-eras.test.mjs`).
 * `skontoVatFor` still prices at the first position: every invoice of one rate, and a payment booked before the split.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setup, legsOf } from './support.mjs';

const OLD = { description: 'Beratung Dezember', unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2023-12-20' };
const NEW = { description: 'Beratung Januar', unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2024-01-15' };

function skontoVat(lines, key) {
  const t = setup();
  const created = createDocument(t.ctx, { type: 'invoice', contactId: t.customerId, lines, idempotencyKey: `${key}-c` });
  assert.ok(created.ok, JSON.stringify(created));
  const issued = transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: `${key}-i` });
  assert.ok(issued.ok, JSON.stringify(issued));
  // 1'000.00 at 7.7 % and 1'000.00 at 8.1 %: each line is posted at its own date.
  assert.equal(issued.document.totalMinor, 215800);
  const net = 2000;
  const vat = (rate) => Math.round(net * rate);
  for (const [paid, rate] of [[215800 - net - vat(0.077), 0.077], [215800 - net - vat(0.081), 0.081], [215800 - net - 158, 'split']]) {
    const r = recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor: paid, bankAccountId: t.bankId,
      allocations: [{ documentId: created.document.id, amountMinor: paid, skontoMinor: net }],
      intent: PAYMENT_INTENTS.record, idempotencyKey: `${key}-p-${rate}`,
    });
    if (r.ok) {
      const debit = legsOf(t.store, t.workspaceId, r.entryId).filter((l) => l.number === '2200').reduce((n, l) => n + (l.debit ?? 0), 0);
      if (paid + net + debit === 215800) return { rate, debit };
      return { rate: 'split', debit };
    }
  }
  return assert.fail('the Skonto is taken at one of the two rates');
}

test('the Skonto VAT of an invoice with lines of two rate eras is the same either way round: each line at its own rate', () => {
  assert.equal(skontoVat([OLD, NEW], 'a').debit, 158);
  assert.equal(skontoVat([NEW, OLD], 'b').debit, 158);
});

test('the read behind it states its order', () => {
  const src = readFileSync(new URL('../../src/core/payments/payment.ts', import.meta.url), 'utf8');
  const at = src.indexOf('export function skontoVatFor(');
  const read = src.slice(at, src.indexOf('.all(', at));
  assert.match(read, /FROM document_line WHERE workspace_id = \? AND document_id = \? ORDER BY position, id/);
});
