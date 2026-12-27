/**
 * The books behind `reductions-line.test.mjs`: real verbs of sales, payments and the ledger, so every reduction is
 * stored the way the product stores it. Synthetic by construction (Muster AG, invented amounts). Not production code.
 */

import assert from 'node:assert/strict';

import { createCreditNote, createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup } from '../payments/support.mjs';

export const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };
export const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };

export function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}

let n = 0;
const key = (tag) => `z235-${tag}-${(n += 1)}`;

/** A Soll book opened on 01.07.2026. `on(day)` is the same book seen that day. */
export function book({ method = 'effektiv', saldoRates = [{ rateBp: 620 }] } = {}) {
  const t = setup({ at: '2026-07-01T08:00:00.000Z', realPeriods: true });
  if (method === 'saldo') {
    must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates, idempotencyKey: 'saldo' }), 'saldo');
  }
  return { ...t, on: (day) => t.at(`${day}T08:00:00.000Z`, { realPeriods: true }) };
}

export function setLine(t, value, ctx = t.ctx) {
  must(settingsSet(ctx, { key: 'vat.reductions_line', value, idempotencyKey: key('set') }), `vat.reductions_line ${value}`);
}

/** Issue an invoice of `[netMinor, taxCode]` lines. */
export function invoice(t, day, lines, contactId = t.customerId) {
  const ctx = t.on(day);
  const made = must(
    createDocument(ctx, {
      type: 'invoice',
      contactId,
      lines: lines.map(([unitPriceMinor, taxCode], i) => ({ description: `Position ${i + 1}`, unitPriceMinor, taxCode })),
      idempotencyKey: key('inv'),
    }),
    'create invoice',
  );
  return must(transitionDocument(ctx, { documentId: made.document.id, to: 'issued', idempotencyKey: key('inv-i') }), 'issue invoice').document;
}

export function credit(t, day, inv, amountMinor) {
  const ctx = t.on(day);
  const cn = must(
    createCreditNote(ctx, { fromInvoiceId: inv.id, ...(amountMinor === undefined ? { mode: 'full' } : { mode: 'partial', amountMinor }), idempotencyKey: key('cn') }),
    'create credit note',
  );
  return must(transitionDocument(ctx, { documentId: cn.document.id, to: 'issued', idempotencyKey: key('cn-i') }), 'issue credit note').document;
}

export const cancel = (t, day, doc) =>
  must(transitionDocument(t.on(day), { documentId: doc.id, to: 'cancelled', idempotencyKey: key('cancel') }), 'cancel');

export function pay(t, day, inv, allocation, cash = allocation.amountMinor) {
  return must(
    recordPayment(t.on(day), {
      direction: 'incoming',
      date: day,
      amountMinor: cash,
      bankAccountId: t.bankId,
      allocations: [{ documentId: inv.id, ...allocation }],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: key('pay'),
    }),
    'pay',
  );
}

export const undoPayment = (t, day, p) =>
  must(reversePayment(t.on(day), { paymentId: p.paymentId, date: day, intent: PAYMENT_INTENTS.reverse, idempotencyKey: key('undo') }), 'reverse payment');

/** A hand booking on 3200, `net` at 8.1 % (negative: a turnover taken off by hand, no reduction the book records). */
export function manual(t, day, net) {
  const tax = Math.round(Math.abs(net) * 0.081);
  const abs = Math.abs(net);
  const side = net > 0 ? ['debit', 'credit'] : ['credit', 'debit'];
  return must(
    postEntry(t.on(day), {
      date: day,
      source: 'manual',
      idempotencyKey: key('manual'),
      lines: [
        { account: t.acc('1020'), [side[0]]: abs + tax },
        { account: t.acc('3200'), [side[1]]: abs, taxCode: 'UST81' },
        { account: t.acc('2200'), [side[1]]: tax },
      ],
    }),
    'manual',
  );
}

export const undoEntry = (t, day, entryId) =>
  must(reverseEntry(t.on(day), { entryId, date: day, idempotencyKey: key('rev') }), 'reverse entry');

/**
 * One of everything, all of it in Q3 except where the call says Q4. The figures of each step are in the test that
 * reads them.
 */
export function mixedBook(opts) {
  const t = book(opts);
  invoice(t, '2026-07-02', [[400000, 'UST81'], [90000, 'UST26'], [70000, 'EXPORT0'], [30000, 'AUSGENOMMEN'], [20000, 'AUSLAND0']]);
  const a = invoice(t, '2026-07-03', [[100000, 'UST81']]);
  const cn = credit(t, '2026-07-10', a, 25000); //                              reduction 250.00
  const b = invoice(t, '2026-07-04', [[100000, 'UST81']]);
  pay(t, '2026-07-20', b, { amountMinor: 105938, skontoMinor: 2000 }); //        reduction 20.00
  const c = invoice(t, '2026-07-05', [[100000, 'UST81']]);
  pay(t, '2026-08-20', c, { amountMinor: 90000, writeOffMinor: 18100 }); //      reduction 167.44
  const d = invoice(t, '2026-07-06', [[50000, 'EXPORT0'], [40000, 'AUSGENOMMEN'], [30000, 'UST81']]);
  credit(t, '2026-08-01', d); //                                                reduction 300.00, the rest net
  const e = invoice(t, '2026-07-07', [[60000, 'UST26']]);
  cancel(t, '2026-08-02', e); //                                                a cancelled sale, no reduction
  manual(t, '2026-08-03', 12000);
  manual(t, '2026-08-04', -5000); //                                            by hand, no reduction
  return { t, a, b, c, d, e, cn };
}

export const ret = (t, span) => must(computeVatReturn(t.ctx, span), 'return');
export const perEntry = (t, span) => must(computeVatReturn(t.ctx, { ...span, perEntry: true }), 'return per entry');
export const base = (r, code) => r.lines.find((l) => l.code === code)?.baseMinor ?? null;
/** `{ '200': base, ... }` of the turnover block. */
export const turnover = (r) =>
  Object.fromEntries(r.lines.filter((l) => ['200', '220', '221', '230', '235', '289', '299'].includes(l.code)).map((l) => [l.code, l.baseMinor]));
