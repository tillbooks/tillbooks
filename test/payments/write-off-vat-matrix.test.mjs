// D249 (D233 P0): the Entgeltskorrektur matrix, docs/planning/p0-writeoff-vat-design.md §6.
//
// Every figure is computed by hand from the statute's arithmetic (the gross split at the line's own rate:
// round(gross * rate / (1 + rate))), never read back from the engine. Every fixture is synthetic by
// construction (Muster AG, invented amounts, invented old-system numbers).

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, previewPayment, reversePayment, allocatePayment, getPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { configureVat, deactivateTaxCode } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { createCreditNote, createMigratedDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { setup, issueInvoice, legsOf, accountBalance, counts, secondWorkspace } from './support.mjs';

const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };

function ziff(ret, code) {
  return ret.lines.find((l) => l.code === code);
}

function pay(t, { allocations, amountMinor, key, date = '2026-07-19', counterpartyId }) {
  return recordPayment(t.ctx, {
    direction: 'incoming',
    date,
    amountMinor,
    bankAccountId: t.bankId,
    allocations,
    ...(counterpartyId !== undefined ? { counterpartyId } : {}),
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });
}

function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}

function pieces(t, where = '1 = 1') {
  return t.store.db.prepare(`SELECT * FROM payment_vat_piece WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(t.workspaceId);
}

function issue(t, id, key) {
  return must(transitionDocument(t.ctx, { documentId: id, to: 'issued', idempotencyKey: key }), 'issue');
}

// --- 3. Recoveries ------------------------------------------------------------------------------------

test('a full recovery re-declares exactly what the write-off released, and one Rappen more is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rec' });
  const wo = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'rec-wo' }), 'write-off');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -(8100 - 1356));

  const over = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-10', amountMinor: 18101, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18101 }] });
  assert.equal(over.ok, true, JSON.stringify(over));
  assert.equal(over.error?.code, 'recovery_exceeds_write_off');

  const rec = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'rec-1', date: '2026-08-10' }), 'recovery');
  const legs = legsOf(t.store, t.workspaceId, rec.entryId);
  assert.deepEqual(
    legs.map((l) => [l.number, l.debit, l.credit]).sort(),
    [['1020', 18100, 0], ['2200', 0, 1356], ['3805', 0, 16744]].sort(),
  );
  assert.equal(legs.find((l) => l.number === '3805').taxCode, 'UST81');
  // Back exactly where the write-off started: 2200 holds the invoice's 81.00, 3805 is empty, 1100 untouched.
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100);
  assert.equal(accountBalance(t.store, t.workspaceId, '3805'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
  const ret = must(computeVatReturn(t.ctx, Q3), 'return');
  assert.equal(ziff(ret, '303').taxMinor, 8100);
  // The recovery settles nothing and parks no Guthaben.
  const got = must(getPayment(t.ctx, { paymentId: rec.paymentId }), 'get');
  assert.equal(got.payment.allocations[0].recoveryMinor, 18100);
  assert.equal(got.payment.allocations[0].amountMinor, 0);
  assert.equal(got.payment.onAccountMinor ?? 0, 0);
  assert.ok(wo.paymentId);
});

test('a recovery in two steps re-declares within one Rappen per extra step, and the piece counts as fully recovered', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'two' });
  // 13.00 written off: VAT round(1300 * 810 / 10810) = 97. Recovered 6.50 + 6.50: 49 + 49 = 98.
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 106800, writeOffMinor: 1300 }], amountMinor: 106800, key: 'two-wo' }), 'write-off');
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 650 }], amountMinor: 650, key: 'two-r1', date: '2026-08-01' }), 'r1');
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 650 }], amountMinor: 650, key: 'two-r2', date: '2026-08-02' }), 'r2');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8101, 'one Rappen of rounding, stated in the design');
  // Fully recovered by gross: a full-mode credit note is not refused by that Rappen.
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'two-cn' }), 'credit');
  issue(t, cn.document.id, 'two-cn-issue');
});

test('Ist: one allocation that settles 300.00 and recovers 100.00 stamps both VATs', () => {
  const t = setup({ timing: 'ist' });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ist' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 20000, writeOffMinor: 58100 }], amountMinor: 20000, key: 'ist-wo' }), 'write-off');
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 30000, recoveryMinor: 10000 }], amountMinor: 40000, key: 'ist-mix', date: '2026-08-01' }), 'mixed');
  const a = t.store.db.prepare('SELECT tax_base_minor, tax_amount_minor, recovery_minor FROM payment_allocation WHERE payment_id = ?').get(res.paymentId);
  // Settling part: round(8100 * 30000 / 108100) = 2248. Recovery: round(10000 * 810 / 10810) = 749.
  assert.equal(a.tax_amount_minor, 2248 + 749);
  assert.equal(a.tax_base_minor, 40000 - (2248 + 749));
  assert.equal(a.recovery_minor, 10000);
});

test('Ist: the write-off itself stamps nothing (a write-off is no consideration)', () => {
  const t = setup({ timing: 'ist' });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ist2' });
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'ist2-wo' }), 'write-off');
  const a = t.store.db.prepare('SELECT tax_amount_minor FROM payment_allocation WHERE payment_id = ?').get(res.paymentId);
  assert.equal(a.tax_amount_minor, Math.round((8100 * 90000) / 108100), 'only the 900.00 cash is stamped');
  // The native Ist invoice credited 2200 at issue, so the write-off clears its VAT share there.
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -(8100 - 1356));
});

// --- 5/6. Migrated items ----------------------------------------------------------------------------

function migrated(t, key) {
  const r = must(
    createMigratedDocument(t.ctx, {
      type: 'invoice',
      contactId: t.customerId,
      number: `ALT-${key}`,
      issueDate: '2026-05-01',
      currency: 'CHF',
      lines: [{ description: 'Altposten', netMinor: 100000, taxMinor: 8100, taxCode: 'UST81' }],
    }),
    'migrated',
  );
  return r.document ?? r;
}

test('Ist, migrated: the write-off books no VAT leg (TILL never credited 2200 for it)', () => {
  const t = setup({ timing: 'ist' });
  const inv = migrated(t, 'm1');
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'm1-wo' }), 'write-off');
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  assert.equal(legs.find((l) => l.number === '2200'), undefined);
  assert.equal(legs.find((l) => l.number === '3805').debit, 18100);
  assert.equal(legs.find((l) => l.number === '3805').taxCode, null);
});

test('Soll, migrated: the VAT declared in the old system is corrected now', () => {
  const t = setup();
  const inv = migrated(t, 'm2');
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100, vatReported: 'as_invoiced' }], amountMinor: 90000, key: 'm2-wo' }), 'write-off');
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  assert.equal(legs.find((l) => l.number === '2200').debit, 1356);
  assert.equal(legs.find((l) => l.number === '3805').debit, 16744);
});

// --- 7. A booked Mahngebühr -------------------------------------------------------------------------

function worldWithBookedFee(key) {
  const t = setup();
  must(
    setCreditorProfile(t.ctx, {
      creditorName: 'Muster Grafik GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'creditor',
  );
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key });
  must(
    setDunningConfig(t.ctx, {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: `${key}-cfg`,
    }),
    'dunning config',
  );
  const proposed = must(proposeDunningRun(t.ctx, { idempotencyKey: `${key}-propose` }), 'propose');
  const issued = must(issueDunningRun(t.ctx, { runId: proposed.runId, confirmed: true, idempotencyKey: `${key}-issue` }), 'issue run');
  const item = issued.items.find((i) => i.documentId === inv.id);
  return { t, inv, dunningItemId: item.id };
}

test('a written-off Mahngebühr releases its D69 VAT, and an invoice and its fee in one payment each name their own journal line', () => {
  const { t, inv, dunningItemId } = worldWithBookedFee('fee');
  // Invoice: 1.00 lost (VAT 7, net 93). Fee: 1.00 of the 20.00 fee lost, same 8.1 % weights (VAT 7, net 93).
  const res = must(
    pay(t, {
      allocations: [
        { documentId: inv.id, amountMinor: 108000, writeOffMinor: 100 },
        { dunningItemId, amountMinor: 1900, writeOffMinor: 100 },
      ],
      amountMinor: 109900,
      key: 'fee-pay',
    }),
    'pay',
  );
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  assert.equal(legs.find((l) => l.number === '2200').debit, 14);
  const ps = pieces(t, `payment_id = '${res.paymentId}'`);
  assert.equal(ps.length, 2);
  assert.notEqual(ps[0].journal_line_id, null);
  assert.notEqual(ps[1].journal_line_id, null);
  assert.notEqual(ps[0].journal_line_id, ps[1].journal_line_id, 'one tagged line per piece, never merged');
  for (const p of ps) {
    const line = t.store.db.prepare('SELECT debit_minor, tax_code FROM journal_line WHERE id = ?').get(p.journal_line_id);
    assert.equal(line.debit_minor, p.base_net_minor);
    assert.equal(line.tax_code, 'UST81');
  }
  assert.deepEqual(ps.map((p) => p.target_kind).sort(), ['document', 'dunning_fee']);
});

// --- 8. Guards ----------------------------------------------------------------------------------------

test('guard 1: beside a live credit note a write-off never settles past the principal', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'g1' });
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 50000, idempotencyKey: 'g1-cn' }), 'credit');
  issue(t, cn.document.id, 'g1-cn-issue');
  const preview = previewPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: 54050, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 54050, writeOffMinor: 54050 }] });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.error?.code, 'write_off_exceeds_principal');
  // Paying 540.00 with a 0.50 write-off is the principal exactly, and is booked.
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 54000, writeOffMinor: 50 }], amountMinor: 54000, key: 'g1-ok' }), 'within principal');
});

test('guard 2, cap (default): a credit after a write-off credits only what is neither credited nor written off', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'g2' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 108000, writeOffMinor: 100 }], amountMinor: 108000, key: 'g2-wo' }), 'write-off');
  // The 1.00 written off is net 0.93 on position 1: 999.07 net is left to credit.
  const tooMuch = createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 100000, idempotencyKey: 'g2-cn-x' });
  assert.equal(tooMuch.ok, false);
  const full = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'g2-full' }), 'full draft');
  const fullIssue = transitionDocument(t.ctx, { documentId: full.document.id, to: 'issued', idempotencyKey: 'g2-full-issue' });
  assert.equal(fullIssue.ok, false);
  assert.equal(fullIssue.error, 'over_credit');
  const rest = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 99907, idempotencyKey: 'g2-cn' }), 'rest');
  issue(t, rest.document.id, 'g2-cn-issue');
  // 81.00 declared, 0.07 released by the write-off, the rest by the credit: 2200 is never below zero.
  assert.ok(accountBalance(t.store, t.workspaceId, '2200') <= 0, '2200 never turns into a VAT receivable');
});

test('guard 2, refuse: a credit waits until the write-off is undone', () => {
  const t = setup();
  must(settingsSet(t.ctx, { key: 'payments.credit_after_write_off', value: 'refuse', reason: 'Treuhand-Vorgabe', idempotencyKey: 'g2r-set' }), 'setting');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'g2r' });
  const wo = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 108000, writeOffMinor: 100 }], amountMinor: 108000, key: 'g2r-wo' }), 'write-off');
  const refused = createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'g2r-cn' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'invoice_not_creditable');
  assert.equal(refused.reason, 'written_off');
  must(reversePayment(t.ctx, { paymentId: wo.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'g2r-rev' }), 'reverse');
  must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'g2r-cn2' }), 'credit after the undo');
});

test('guard 3: an invoice a write-off reduced is not cancelled', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'g3' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 50000, writeOffMinor: 10000 }], amountMinor: 50000, key: 'g3-wo' }), 'partial write-off');
  const cancel = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'g3-cancel' });
  assert.equal(cancel.ok, false);
  assert.equal(cancel.error, 'has_write_off');
});

test('guards 4 and 5: the two reversal orders', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'g45' });
  const wo = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'g45-wo' }), 'write-off');
  const rec = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'g45-rec', date: '2026-08-01' }), 'recovery');
  const r4 = reversePayment(t.ctx, { paymentId: wo.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'g45-r4' });
  assert.equal(r4.ok, false);
  assert.equal(r4.error, 'write_off_has_recovery');
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 10000, idempotencyKey: 'g45-cn' }), 'credit');
  issue(t, cn.document.id, 'g45-cn-issue');
  const r5 = reversePayment(t.ctx, { paymentId: rec.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'g45-r5' });
  assert.equal(r5.ok, false);
  assert.equal(r5.error, 'recovery_under_credit_note');
  must(transitionDocument(t.ctx, { documentId: cn.document.id, to: 'cancelled', idempotencyKey: 'g45-cn-cancel' }), 'cancel the credit');
  must(reversePayment(t.ctx, { paymentId: rec.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'g45-r5b' }), 'reverse the recovery');
  must(reversePayment(t.ctx, { paymentId: wo.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'g45-r4b' }), 'reverse the write-off');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100);
  assert.equal(accountBalance(t.store, t.workspaceId, '3805'), 0);
});

test('allocate_payment refuses a recovery (it posts nothing)', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'alloc' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'alloc-wo' }), 'write-off');
  const credit = must(pay(t, { allocations: [], amountMinor: 5000, key: 'alloc-guthaben', counterpartyId: t.customerId }), 'guthaben');
  const r = allocatePayment(t.ctx, { paymentId: credit.paymentId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 5000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'alloc-r' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'recovery_belongs_to_record_payment');
});

// --- 9. Needs-decision and the overrides ------------------------------------------------------------------

test('an archived tax code blocks in the preview; none + reason books gross; no reason is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'arch' });
  must(deactivateTaxCode(t.ctx, { code: 'UST81' }), 'archive');
  const preview = previewPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: 90000, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }] });
  assert.equal(preview.error?.code, 'write_off_vat_needs_decision');
  assert.ok(preview.error.why.includes('archived_tax_code'), JSON.stringify(preview.error));
  const noReason = pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100, writeOffVat: 'none' }], amountMinor: 90000, key: 'arch-x' });
  assert.equal(noReason.ok, false);
  assert.equal(noReason.reason, 'override_needs_reason');
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100, writeOffVat: 'none', writeOffReason: 'MWST im ePortal korrigiert' }], amountMinor: 90000, key: 'arch-ok' }), 'none');
  const legs = legsOf(t.store, t.workspaceId, res.entryId);
  assert.equal(legs.find((l) => l.number === '3805').debit, 18100);
  assert.equal(legs.find((l) => l.number === '2200'), undefined);
  const a = t.store.db.prepare('SELECT writeoff_vat_mode, writeoff_reason FROM payment_allocation WHERE payment_id = ?').get(res.paymentId);
  assert.deepEqual(a, { writeoff_vat_mode: 'none', writeoff_reason: 'MWST im ePortal korrigiert' });
  assert.equal(pieces(t, `payment_id = '${res.paymentId}'`)[0].vat_booked, 0);
});

test('a none write-off then a recovery re-declares nothing by default; declare re-declares it once', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'nd' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 108099, writeOffVat: 'none', writeOffReason: 'erst nach Verlustschein' }], amountMinor: 1, key: 'nd-wo' }), 'none write-off');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100, 'nothing released');
  const preview = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 108099, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 108099 }] });
  assert.equal(preview.error, null, JSON.stringify(preview.error));
  assert.deepEqual(preview.rows[0].warnings, ['recovery_vat_not_redeclared']);
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 50000 }], amountMinor: 50000, key: 'nd-r1', date: '2026-08-01' }), 'recovery');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100, 'never 162.00 on 2200');
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 58099, writeOffVat: 'declare', writeOffReason: 'Korrektur in TILL' }], amountMinor: 58099, key: 'nd-r2', date: '2026-08-02' }), 'declare');
  // round(58099 * 810 / 10810) = 4353.
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -(8100 + 4353));
});

test('declare is refused where there is nothing to re-declare', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'nd2' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'nd2-wo' }), 'write-off');
  const r = pay(t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 100, writeOffVat: 'declare', writeOffReason: 'x' }], amountMinor: 100, key: 'nd2-r' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'nothing_to_redeclare');
});

// --- 4/11. Saldo ----------------------------------------------------------------------------------------

function saldo(t, { rates, activities } = {}) {
  must(
    configureVat(t.ctx, {
      method: 'saldo',
      timing: 'soll',
      registered: true,
      asOf: '2026-01-01',
      saldoRates: rates ?? [{ rateBp: 620 }],
      ...(activities !== undefined ? { saldoActivities: activities } : {}),
      idempotencyKey: `saldo-${JSON.stringify(rates)}`,
    }),
    'saldo config',
  );
}

test('Saldo, one rate: the gross written off leaves Ziffer 200 and the Saldo base', () => {
  const t = setup();
  saldo(t);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'sal' });
  must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'sal-wo' }), 'write-off');
  const ret = must(computeVatReturn(t.ctx, { periodStart: '2026-07-01', periodEnd: '2026-12-31' }), 'saldo return');
  assert.equal(ziff(ret, '200').baseMinor, 90000, 'the gross received, not the gross invoiced');
});

test('Saldo with Tätigkeiten by account: auto books on the sale\'s account and the return computes; loss_account blocks; the override names a mapped account', () => {
  const t = setup();
  const activities = [
    { activityId: 'beratung', name: 'Beratung', rateBp: 620, accounts: ['3200', '3400'] },
    { activityId: 'handel', name: 'Handel', rateBp: 370, accounts: ['3000'] },
  ];
  saldo(t, { rates: [{ rateBp: 620 }, { rateBp: 370 }], activities });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'act' });
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'act-wo' }), 'auto');
  const tagged = legsOf(t.store, t.workspaceId, res.entryId).find((l) => l.taxCode === 'UST81');
  assert.ok(['3200', '3400'].includes(tagged.number), `booked on the mapped revenue account, got ${tagged.number}`);
  must(computeVatReturn(t.ctx, { periodStart: '2026-07-01', periodEnd: '2026-12-31' }), 'the Saldo return still computes');

  must(settingsSet(t.ctx, { key: 'payments.write_off_account', value: 'loss_account', reason: 'Test', idempotencyKey: 'act-set' }), 'setting');
  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, key: 'act2' });
  const preview = previewPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: 90000, bankAccountId: t.bankId, allocations: [{ documentId: inv2.id, amountMinor: 90000, writeOffMinor: 18100 }] });
  assert.equal(preview.error?.code, 'write_off_vat_needs_decision');
  assert.ok(preview.error.why.includes('account_not_in_activity'));
  const unmapped = pay(t, { allocations: [{ documentId: inv2.id, amountMinor: 90000, writeOffMinor: 18100, writeOffNetAccountId: t.acc('3805'), writeOffReason: 'x' }], amountMinor: 90000, key: 'act2-x' });
  assert.equal(unmapped.ok, false);
  assert.equal(unmapped.reason, 'account_not_in_activity');
  must(pay(t, { allocations: [{ documentId: inv2.id, amountMinor: 90000, writeOffMinor: 18100, writeOffNetAccountId: t.acc('3200'), writeOffReason: 'Beratung' }], amountMinor: 90000, key: 'act2-ok' }), 'override');
  must(computeVatReturn(t.ctx, { periodStart: '2026-07-01', periodEnd: '2026-12-31' }), 'and the return still computes');
});

test('revenue_account books the net on the sale\'s own revenue account', () => {
  const t = setup();
  must(settingsSet(t.ctx, { key: 'payments.write_off_account', value: 'revenue_account', reason: 'Erlösminderung', idempotencyKey: 'rev-set' }), 'setting');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rev' });
  const line = t.store.db.prepare('SELECT a.number FROM document_line l JOIN account a ON a.id = l.revenue_account_id WHERE l.document_id = ?').get(inv.id);
  const res = must(pay(t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'rev-wo' }), 'write-off');
  const tagged = legsOf(t.store, t.workspaceId, res.entryId).find((l) => l.taxCode === 'UST81');
  assert.equal(tagged.number, line.number);
  assert.equal(tagged.debit, 16744);
});

// --- 10. Append-only, idempotent on rows, reversal retires, §H-TENANT ------------------------------------

test('pieces are insert-only, a replay writes no second piece, a reversal retires them without a row changed', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'inv' });
  const args = { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'inv-wo' };
  const first = must(pay(t, args), 'first');
  const before = { ...counts(t.store, t.workspaceId), pieces: pieces(t).length };
  const again = must(pay(t, args), 'replay');
  assert.equal(again.paymentId, first.paymentId);
  assert.deepEqual({ ...counts(t.store, t.workspaceId), pieces: pieces(t).length }, before, 'the replay wrote no row');
  assert.throws(() => t.store.db.prepare("UPDATE payment_vat_piece SET gross_minor = 1 WHERE workspace_id = ?").run(t.workspaceId), /payment_vat_piece_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payment_vat_piece WHERE workspace_id = ?').run(t.workspaceId), /payment_vat_piece_immutable/);
  const snapshot = JSON.stringify(pieces(t));
  must(reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'inv-rev' }), 'reverse');
  assert.equal(JSON.stringify(pieces(t)), snapshot, 'no piece row changed');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100);
  const rec = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 100, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 100 }] });
  assert.equal(rec.error?.code, 'recovery_exceeds_write_off', 'a retired write-off has nothing left to recover');
});

test('§H-TENANT: another workspace\'s pieces never count on this one', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ten' });
  const other = secondWorkspace(t);
  const theirs = issueInvoice(other.ctx, { contactId: other.customerId, key: 'ten-b' });
  const b = recordPayment(other.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: 90000, bankAccountId: other.bankId, allocations: [{ documentId: theirs.id, amountMinor: 90000, writeOffMinor: 18100 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'ten-b-wo' });
  must(b, 'their write-off');
  // Our invoice carries no write-off: its full credit and its recovery read only our pieces.
  const rec = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 100, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 100 }] });
  assert.equal(rec.error?.code, 'recovery_exceeds_write_off');
  must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'ten-cn' }), 'our full credit is untouched');
  assert.equal(pieces(t).length, 0);
});
