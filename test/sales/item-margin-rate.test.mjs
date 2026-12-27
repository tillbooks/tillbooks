/**
 * US-D00.9: the cost behind a margin in the currency of the document, at the rate that document was BOOKED at. Real invoices, issued and
 * credited; every expected figure is worked out by hand beside it. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { book } from './so-w0-support.mjs';

for (const [home, foreign] of [['CHF', 'EUR'], ['EUR', 'CHF']]) {
  test(`a company in ${home}: a cost stands in ${foreign} at the booked rate, rounded once per line, and a credit note takes it back`, () => {
    const w = book({ registered: false });
    w.store.db.prepare('UPDATE workspace SET base_currency = ? WHERE id = ?').run(home, w.workspaceId);
    w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
    for (const [asOf, rate] of [['2026-07-01', '0.8'], ['2026-07-16', '1.25']]) {
      assert.equal(recordExchangeRate(w.ctx, { baseCurrency: foreign, rate, asOf, source: 'manual', method: 'daily', provenance: 'Test', idempotencyKey: asOf }).ok, true);
    }
    const itemId = w.must('create_item', { name: 'Schraube Muster', defaultUnitPriceMinor: 100, costPriceMinor: 2, unit: 'piece', currency: home, idempotencyKey: 'i' }).item.id;
    w.must('item_unit_set', { itemId, unit: 'Karton', num: 25, den: 1, idempotencyKey: 'u' });
    const sell = (currency, issueDate, qty, unit) => {
      // An invoice bears the day it is issued on, and is booked at that day's rate.
      w.ctx.clock.now = () => `${issueDate}T08:00:00.000Z`;
      const line = { itemId, description: 'Schraube', quantityMilli: qty * 1000, unitPriceMinor: 700, ...(unit ? { unit } : {}) };
      const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency, issueDate, lines: [line], idempotencyKey: w.key('d') }).document.id;
      w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('is') });
      return id;
    };
    sell(foreign, '2026-07-01', 1); // 2 / 0.8 = 2.5, rounded to 3
    sell(foreign, '2026-07-16', 1, 'Karton'); // 25 x 2 / 1.25 = 40
    sell(home, '2026-07-16', 3); // 3 x 2 = 6, no rate
    const said = () => {
      w.ctx.clock.now = () => '2026-07-16T09:00:00.000Z';
      const s = w.must('item_sales_summary', { itemId, period: 'all' }).items[0];
      return [s.quantityMilli, Object.fromEntries(s.byCurrency.map((c) => [c.currency, [c.costedNetMinor, c.costMinor, c.uncostedLines]]))];
    };
    const kept = [29000, { [foreign]: [1400, 43, 0], [home]: [2100, 6, 0] }];
    assert.deepEqual(said(), kept);
    const back = sell(foreign, '2026-07-01', 1, 'Karton'); // 25 x 2 / 0.8 = 62.5, rounded to 63
    assert.deepEqual(said(), [54000, { [foreign]: [2100, 106, 0], [home]: [2100, 6, 0] }]);
    const cn = w.must('create_credit_note', { fromInvoiceId: back, mode: 'full', idempotencyKey: w.key('cn') });
    w.must('issue_credit_note', { creditNoteId: (cn.creditNote ?? cn.document).id, idempotencyKey: w.key('ci') });
    assert.deepEqual(said(), kept, 'the credit note takes its cost back');
    w.must('update_item', { itemId, patch: { costPriceMinor: 99 } });
    assert.deepEqual(said(), kept, 'a line keeps the cost of its day');
  });
}
