/**
 * US-A12.37 beside US-J02.10: the deposit of a container is a debt, no income, whatever state the invoice of a Serie is in.
 * A monthly Serie bills goods of 150.00 and five crates at 12.00 deposit. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

const CLOSING = '2026-12-31';

function delivery(timing) {
  const w = book();
  const at = (day) => { w.ctx.clock.now = () => `${day}T10:00:00.000Z`; };
  for (const [key, value] of [['containers.deposits', 'on'], ['recurring.year_end_accrual', 'propose']]) w.must('settings_set', { key, value, idempotencyKey: w.key('s') });
  const item = (name, price, more = {}) => w.must('create_item', { name, defaultUnitPriceMinor: price, ...more, idempotencyKey: w.key('i') }).item.id;
  const bottle = item('Saft', 150, { defaultTaxCode: 'UST81' });
  const crate = item('Harass', 1200);
  w.must('container_set', { itemId: crate, holds: [{ itemId: bottle, qty: 24 }], idempotencyKey: w.key('c') });
  at('2026-11-20');
  w.must('create_recurring_schedule', {
    name: 'Lieferung', contactId: w.contactId, interval: 'monthly', anchorDate: '2026-12-01', billingTiming: timing,
    lines: [
      { itemId: bottle, description: 'Saft', quantityMilli: 100000, unitPriceMinor: 150, taxCode: 'UST81' },
      { itemId: crate, description: 'Harass', quantityMilli: 5000, unitPriceMinor: 1200, taxCode: 'none' },
    ],
    idempotencyKey: w.key('rs'),
  });
  at('2027-01-02');
  const proposed = () => w.must('recurring_year_end_accruals', { closingDate: CLOSING }).proposals.map((p) => [p.kind, p.contraAccount, p.amountMinor]);
  return { w, proposed };
}

test('the accrual of December leaves the deposit out before the run, while the draft waits and once it is issued', () => {
  for (const timing of ['arrears', 'advance']) {
    const { w, proposed } = delivery(timing);
    const goods = [['accrued_income', '3200', 15000]];
    assert.deepEqual(proposed(), goods, `${timing}, before the run`);
    w.must('run_due_recurring', { idempotencyKey: w.key('t') });
    assert.deepEqual(proposed(), goods, `${timing}, the draft waits`);
    const { id } = w.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid").get(w.workspaceId);
    w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') });
    assert.deepEqual(proposed(), goods, `${timing}, issued in January`);
  }
});
