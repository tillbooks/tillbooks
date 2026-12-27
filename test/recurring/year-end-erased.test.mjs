/**
 * US-A12.37 beside US-C00.6: a Serie of an erased customer can bill nothing any more, so nothing of it is accrued. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

test('a Serie whose customer was erased is named once and not proposed, before and after the run refused it', () => {
  for (const billingTiming of ['arrears', 'advance']) {
    const w = book();
    const at = (day) => { w.ctx.clock.now = () => `${day}T10:00:00.000Z`; };
    w.must('settings_set', { key: 'recurring.year_end_accrual', value: 'propose', idempotencyKey: w.key('s') });
    at('2026-10-20');
    const { schedule } = w.must('create_recurring_schedule', {
      name: 'Wartung', contactId: w.contactId, interval: 'monthly', anchorDate: '2026-11-01', billingTiming,
      lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('rs'),
    });
    w.must('contacts_anonymise', { contactId: w.contactId, confirmed: true, idempotencyKey: w.key('e') });
    at('2027-01-05');
    const answer = () => {
      const { proposals, skipped } = w.must('recurring_year_end_accruals', { closingDate: '2026-12-31' });
      return [proposals, skipped];
    };
    const named = [[], [{ source: 'serie', id: schedule.id, periodKey: '2026-11-01', reason: 'contact_erased' }]];
    assert.deepEqual(answer(), named, `${billingTiming}, before the run`);
    w.must('run_due_recurring', { idempotencyKey: w.key('t') });
    assert.deepEqual(answer(), named, `${billingTiming}, after it`);
  }
});

test('a Mandat whose customer was erased is named once too; what an invoice bills stays accrued', () => {
  for (const billed of [false, true]) {
    const w = book();
    const at = (day) => { w.ctx.clock.now = () => `${day}T10:00:00.000Z`; };
    w.must('settings_set', { key: 'recurring.year_end_accrual', value: 'propose', idempotencyKey: w.key('s') });
    at('2026-10-20');
    const made = w.must('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-11-01', taxCode: 'UST81', idempotencyKey: w.key('m') });
    const id = made.retainerId ?? made.retainer.id;
    const ACCRUED = (key) => ['mandat', 'accrued_income', 150000, key];
    const answer = () => {
      const { proposals, skipped } = w.must('recurring_year_end_accruals', { closingDate: '2026-12-31' });
      return [proposals.map((p) => [p.source, p.kind, p.amountMinor, p.periodKey]), skipped];
    };
    at('2027-01-05');
    const [first, second] = answer()[0].map((p) => p[3]);
    assert.deepEqual(answer(), [[ACCRUED(first), ACCRUED(second)], []], 'while the customer stands, both months are accrued');
    if (billed) {
      // November is invoiced and paid in January, then the customer is erased.
      w.must('retainer_generate_invoice', { retainerId: id, periodKey: first, idempotencyKey: w.key('g') });
      const last = w.store.db.prepare("SELECT id, total_minor FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid DESC");
      w.must('issue_invoice', { invoiceId: last.get(w.workspaceId).id, idempotencyKey: w.key('i') });
      const doc = last.get(w.workspaceId);
      const bank = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(w.workspaceId);
      w.must('record_payment', { direction: 'incoming', date: '2027-01-05', amountMinor: doc.total_minor, bankAccountId: bank, allocations: [{ documentId: doc.id, amountMinor: doc.total_minor }], intent: 'post_payment', idempotencyKey: w.key('p') });
    }
    w.must('contacts_anonymise', { contactId: w.contactId, confirmed: true, idempotencyKey: w.key('e') });
    const open = billed ? second : first;
    assert.deepEqual(answer(), [billed ? [ACCRUED(first)] : [], [{ source: 'mandat', id, periodKey: open, reason: 'contact_erased' }]], `billed ${billed}`);
  }
});
