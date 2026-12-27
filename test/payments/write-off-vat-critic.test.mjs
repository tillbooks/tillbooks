// D249 code critic round 1: the cases its mutations proved untested, each built to fail under the named
// mutation. Figures by hand from the gross split round(gross * rate / (1 + rate)). Synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, previewPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { createCreditNote, createDocument, createMigratedDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { setup, issueInvoice, legsOf, accountBalance, secondWorkspace, seedRate } from './support.mjs';

const Q3 = { periodStart: '2026-07-01', periodEnd: '2026-09-30' };
const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const ziff = (ret, code) => ret.lines.find((l) => l.code === code);

function pay(ctx, t, { allocations, amountMinor, key, date = '2026-07-19', direction = 'incoming', currency }) {
  return recordPayment(ctx, {
    direction,
    date,
    amountMinor,
    bankAccountId: t.bankId,
    allocations,
    ...(currency !== undefined ? { currency } : {}),
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });
}

function twoRateInvoice(t, key) {
  const created = must(
    createDocument(t.ctx, {
      type: 'invoice',
      contactId: t.customerId,
      lines: [
        { description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' },
        { description: 'Fachbuch', unitPriceMinor: 100000, taxCode: 'UST26' },
      ],
      idempotencyKey: `${key}-c`,
    }),
    'create',
  );
  return must(transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: `${key}-i` }), 'issue').document;
}

// F3 / M18 and M13: a credit refunded in cash leaves open more than the lines carry.
test('a credit refunded in cash, then the rest written off: the excess is untagged and no VAT is released twice', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ref' });
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 50000, idempotencyKey: 'ref-cn' }), 'credit');
  must(transitionDocument(t.ctx, { documentId: cn.document.id, to: 'issued', idempotencyKey: 'ref-cn-i' }), 'issue credit');
  must(pay(t.ctx, t, { direction: 'outgoing', allocations: [{ documentId: cn.document.id, amountMinor: 54050 }], amountMinor: 54050, key: 'ref-out' }), 'refund');
  // The line still carries 1'081.00 - 540.50 = 540.50 (VAT 40.50); the other 540.49 is no line's Entgelt.
  const wo = must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 108099 }], amountMinor: 1, key: 'ref-wo' }), 'write-off');
  const pieces = t.store.db.prepare('SELECT gross_minor, tax_minor, vat_booked, tax_code FROM payment_vat_piece WHERE payment_id = ? ORDER BY rowid').all(wo.paymentId);
  assert.deepEqual(pieces, [
    { gross_minor: 54050, tax_minor: 4050, vat_booked: 1, tax_code: 'UST81' },
    { gross_minor: 54049, tax_minor: 0, vat_booked: 0, tax_code: null },
  ]);
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), 0, '81.00 declared, 40.50 by the credit, 40.50 by the write-off');
  assert.equal(ziff(must(computeVatReturn(t.ctx, Q3), 'return'), '303').taxMinor, 0);
});

// F3 / M19: the round-1 P2 sequence (earlier write-offs in the weights, a credit cancelled in between).
test('write-off, credit cancelled, second write-off: each line releases exactly its own VAT', () => {
  const t = setup();
  const inv = twoRateInvoice(t, 'p2'); // A 1'000.00 at 8.1 % (81.00), B 1'000.00 at 2.6 % (26.00)
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', lines: [{ position: 1 }], idempotencyKey: 'p2-cn' }), 'credit A');
  must(transitionDocument(t.ctx, { documentId: cn.document.id, to: 'issued', idempotencyKey: 'p2-cn-i' }), 'issue credit');
  // B alone carries gross: 1'025.99 lost on B, VAT 26.00.
  must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 102599 }], amountMinor: 1, key: 'p2-wo1' }), 'first write-off');
  must(transitionDocument(t.ctx, { documentId: cn.document.id, to: 'cancelled', idempotencyKey: 'p2-cn-x' }), 'cancel credit');
  // Left: A 1'081.00, B 0.01. 1'080.99 lost: A 1'080.98 (VAT 81.00), B 0.01 (VAT 0.00).
  must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 108099 }], amountMinor: 1, key: 'p2-wo2' }), 'second write-off');
  const ret = must(computeVatReturn(t.ctx, Q3), 'return');
  assert.equal(ziff(ret, '303').taxMinor, 0, 'the 8.1 % line released its 81.00 once');
  assert.equal(ziff(ret, '313').taxMinor, 0, 'the 2.6 % line released its 26.00 once');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), 0);
});

// F3 / M16: the regime check, at the write-off AND at the recovery.
test('a method switch between supply and correction blocks both a write-off and a recovery, and the Saldo return still computes', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rg' });
  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rg2' });
  must(pay(t.ctx, t, { allocations: [{ documentId: inv2.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'rg2-wo', date: '2026-07-25' }), 'write-off 2026');
  must(
    configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, asOf: '2027-01-01', saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2027-01-01' }, idempotencyKey: 'rg-sw' }),
    'switch to Saldo 2027',
  );
  const later = t.at('2027-02-01T00:00:00.000Z');
  const wo = previewPayment(later, { direction: 'incoming', date: '2027-02-01', amountMinor: 90000, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }] });
  assert.equal(wo.error?.code, 'write_off_vat_needs_decision');
  assert.ok(wo.error.why.includes('regime_changed'), JSON.stringify(wo.error));
  const rec = previewPayment(later, { direction: 'incoming', date: '2027-02-01', amountMinor: 18100, bankAccountId: t.bankId, allocations: [{ documentId: inv2.id, amountMinor: 0, recoveryMinor: 18100 }] });
  assert.equal(rec.error?.code, 'write_off_vat_needs_decision');
  assert.ok(rec.error.why.includes('regime_changed'), JSON.stringify(rec.error));
  assert.equal(rec.error.correction, 'recovery');
  must(pay(later, t, { allocations: [{ documentId: inv2.id, amountMinor: 0, recoveryMinor: 18100, writeOffVat: 'none', writeOffReason: 'im ePortal deklariert' }], amountMinor: 18100, key: 'rg-rec', date: '2027-02-01' }), 'recovery with none');
  must(computeVatReturn(later, { periodStart: '2027-01-01', periodEnd: '2027-06-30' }), 'the 2027 Saldo return computes');
});

test('a Saldo Neuzuteilung between supply and write-off blocks with saldo_rate_changed', () => {
  const t = setup();
  const acts = [{ activityId: 'b', name: 'Beratung', rateBp: 620, accounts: ['3200', '3400'] }, { activityId: 'h', name: 'Handel', rateBp: 370, accounts: ['3000'] }];
  must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, asOf: '2026-01-01', saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], saldoActivities: acts, idempotencyKey: 'nz-s' }), 'saldo');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'nz' });
  const acts2 = [{ activityId: 'b', name: 'Beratung', rateBp: 680, accounts: ['3200', '3400'] }, { activityId: 'h', name: 'Handel', rateBp: 370, accounts: ['3000'] }];
  must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, asOf: '2026-08-01', saldoRates: [{ rateBp: 680 }, { rateBp: 370 }], saldoActivities: acts2, saldoGrant: { validFrom: '2026-08-01' }, idempotencyKey: 'nz-re' }), 'regrant');
  const p = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-10', amountMinor: 90000, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }] });
  assert.equal(p.error?.code, 'write_off_vat_needs_decision');
  assert.ok(p.error.why.includes('saldo_rate_changed'), JSON.stringify(p.error));
  assert.ok(Array.isArray(p.error.acceptedAccountIds) && p.error.acceptedAccountIds.length > 0);
  for (const id of p.error.acceptedAccountIds) {
    const n = t.store.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;
    assert.ok(['3000', '3200', '3400'].includes(n), `only mapped accounts are offered, got ${n}`);
  }
});

// F1: a fee is native whatever the invoice it chases.
test('Ist: a booked Mahngebühr chasing a MIGRATED invoice still releases its own VAT, and writes no stamp', () => {
  const t = setup({ timing: 'ist' });
  must(setCreditorProfile(t.ctx, { creditorName: 'Muster Grafik GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'creditor');
  const m = must(createMigratedDocument(t.ctx, { type: 'invoice', contactId: t.customerId, number: 'ALT-9', issueDate: '2026-04-01', dueDate: '2026-05-01', currency: 'CHF', lines: [{ description: 'Altposten', netMinor: 100000, taxMinor: 8100, taxCode: 'UST81' }] }), 'migrated');
  const inv = m.document ?? m;
  must(setDunningConfig(t.ctx, { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }], idempotencyKey: 'mf-cfg' }), 'cfg');
  const proposed = must(proposeDunningRun(t.ctx, { idempotencyKey: 'mf-p' }), 'propose');
  const issued = must(issueDunningRun(t.ctx, { runId: proposed.runId, confirmed: true, idempotencyKey: 'mf-i' }), 'issue');
  const item = issued.items.find((i) => i.documentId === inv.id);
  // 19.99 of the 20.00 fee lost: VAT round(1999 * 810 / 10810) = 150, net 1849.
  const wo = must(pay(t.ctx, t, { allocations: [{ dunningItemId: item.id, amountMinor: 1, writeOffMinor: 1999 }], amountMinor: 1, key: 'mf-wo' }), 'write-off');
  const legs = legsOf(t.store, t.workspaceId, wo.entryId);
  assert.equal(legs.find((l) => l.number === '2200')?.debit, 150);
  assert.equal(legs.find((l) => l.taxCode === 'UST81')?.debit, 1849);
  const a = t.store.db.prepare('SELECT tax_amount_minor FROM payment_allocation WHERE payment_id = ?').get(wo.paymentId);
  assert.equal(a.tax_amount_minor, null, 'a fee correction writes no Ist stamp');
  const rec = must(pay(t.ctx, t, { allocations: [{ dunningItemId: item.id, amountMinor: 0, recoveryMinor: 1999 }], amountMinor: 1999, key: 'mf-rec', date: '2026-08-01' }), 'fee recovery');
  assert.equal(legsOf(t.store, t.workspaceId, rec.entryId).find((l) => l.number === '2200')?.credit, 150);
  assert.equal(t.store.db.prepare('SELECT tax_amount_minor FROM payment_allocation WHERE payment_id = ?').get(rec.paymentId).tax_amount_minor, null);
});

// F4: the Ist stamp of a migrated recovery; a reversed recovery leaves the piece recoverable again (M9).
test('Ist migrated: the recovery stamp declares the VAT though no 2200 leg is booked', () => {
  const t = setup({ timing: 'ist' });
  const inv = must(createMigratedDocument(t.ctx, { type: 'invoice', contactId: t.customerId, number: 'ALT-7', issueDate: '2026-05-01', currency: 'CHF', lines: [{ description: 'Altposten', netMinor: 100000, taxMinor: 8100, taxCode: 'UST81' }] }), 'migrated');
  const doc = inv.document ?? inv;
  must(pay(t.ctx, t, { allocations: [{ documentId: doc.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'im-wo' }), 'write-off');
  const rec = must(pay(t.ctx, t, { allocations: [{ documentId: doc.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'im-rec', date: '2026-08-01' }), 'recovery');
  assert.equal(legsOf(t.store, t.workspaceId, rec.entryId).find((l) => l.number === '2200'), undefined);
  assert.equal(t.store.db.prepare('SELECT tax_amount_minor FROM payment_allocation WHERE payment_id = ?').get(rec.paymentId).tax_amount_minor, 1356);
});

test('a reversed recovery gives the written-off amount back to recover', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rr' });
  must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'rr-wo' }), 'write-off');
  const rec = must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'rr-1', date: '2026-08-01' }), 'recovery');
  must(reversePayment(t.ctx, { paymentId: rec.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rr-rev' }), 'reverse');
  must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'rr-2', date: '2026-08-02' }), 'recovered again');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -8100);
});

// F4 / M14: a foreign recovery in two steps telescopes to exactly the base the write-off released.
test('EUR: a recovery in two steps at two rates clears exactly the base the write-off released, the rest is FX', () => {
  const t = setup({ at: '2026-07-01T00:00:00.000Z' });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, currency: 'EUR', key: 'fx' });
  const late = t.at('2026-07-19T00:00:00.000Z');
  seedRate(late, { currency: 'EUR', rate: '0.97', asOf: '2026-07-19' });
  must(pay(late, t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'fx-wo', currency: 'EUR' }), 'write-off');
  const lossAfterWriteOff = accountBalance(t.store, t.workspaceId, '3805');
  const vatAfterWriteOff = accountBalance(t.store, t.workspaceId, '2200');
  const pieceBase = t.store.db.prepare("SELECT base_gross_minor FROM payment_vat_piece WHERE kind = 'write_off'").get().base_gross_minor;
  const r1 = t.at('2026-08-10T00:00:00.000Z');
  seedRate(r1, { currency: 'EUR', rate: '0.99', asOf: '2026-08-10' });
  must(pay(r1, t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 7000 }], amountMinor: 7000, key: 'fx-r1', date: '2026-08-10', currency: 'EUR' }), 'r1');
  const r2 = t.at('2026-08-20T00:00:00.000Z');
  seedRate(r2, { currency: 'EUR', rate: '1.01', asOf: '2026-08-20' });
  must(pay(r2, t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 11100 }], amountMinor: 11100, key: 'fx-r2', date: '2026-08-20', currency: 'EUR' }), 'r2');
  const recoveredBase = t.store.db.prepare("SELECT SUM(base_gross_minor) AS n FROM payment_vat_piece WHERE kind = 'recovery'").get().n;
  assert.equal(recoveredBase, pieceBase, 'the closing recovery takes the whole unrecovered base');
  const lossMoved = accountBalance(t.store, t.workspaceId, '3805') - lossAfterWriteOff;
  const vatMoved = accountBalance(t.store, t.workspaceId, '2200') - vatAfterWriteOff;
  assert.equal(-(lossMoved + vatMoved), pieceBase, 'net and VAT credited back sum to the released base exactly');
});

// F5: an override outside an Entgeltskorrektur is refused, never stored and ignored.
test('an override on a credit note residual write-off is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'cnr' });
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'cnr-cn' }), 'credit');
  must(transitionDocument(t.ctx, { documentId: cn.document.id, to: 'issued', idempotencyKey: 'cnr-cn-i' }), 'issue credit');
  const r = pay(t.ctx, t, { direction: 'outgoing', allocations: [{ documentId: cn.document.id, amountMinor: 108000, writeOffMinor: 100, writeOffVat: 'none', writeOffReason: 'x' }], amountMinor: 108000, key: 'cnr-out' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'override_outside_correction');
});

// F2: §H-TENANT with a forged piece that names THIS workspace's invoice from another workspace.
test('§H-TENANT: a piece in another workspace naming our invoice never counts on ours', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'tf' });
  const other = secondWorkspace(t);
  const db = t.store.db;
  db.prepare(
    `INSERT INTO payment (id, workspace_id, direction, date, amount_minor, currency, base_amount_minor, bank_account_id, status, source, created_at)
     VALUES ('pay_forged', ?, 'incoming', '2026-07-19', 1, 'CHF', 1, ?, 'posted', 'manual', '2026-07-19T00:00:00.000Z')`,
  ).run(other.workspaceId, other.bankId);
  db.prepare(
    `INSERT INTO payment_allocation (id, payment_id, workspace_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor, writeoff_minor, writeoff_vat_mode, created_at)
     VALUES ('palloc_forged', 'pay_forged', ?, 'document', ?, 1, 1, 1, 50000, 'auto', '2026-07-19T00:00:00.000Z')`,
  ).run(other.workspaceId, inv.id);
  db.prepare(
    `INSERT INTO payment_vat_piece (id, workspace_id, allocation_id, payment_id, target_kind, target_id, kind, line_position, account_id, tax_code, supply_date,
       gross_minor, net_minor, tax_minor, base_gross_minor, base_net_minor, base_tax_minor, vat_booked, created_at)
     VALUES ('pvat_forged', ?, 'palloc_forged', 'pay_forged', 'document', ?, 'write_off', 1, ?, 'UST81', '2026-07-19', 50000, 46254, 3746, 50000, 46254, 3746, 1, '2026-07-19T00:00:00.000Z')`,
  ).run(other.workspaceId, inv.id, other.acc('3805'));
  // Our recovery cap sees no write-off of ours.
  const rec = previewPayment(t.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 100, bankAccountId: t.bankId, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 100 }] });
  assert.equal(rec.error?.code, 'recovery_exceeds_write_off');
  // Our credit cap sees the whole net still creditable.
  must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 100000, idempotencyKey: 'tf-cn' }), 'the full net is ours to credit');
  // Our write-off weights see the whole line: a full loss releases the whole 81.00 (no forged gross taken off).
  const t2 = setup();
  const inv2 = issueInvoice(t2.ctx, { contactId: t2.customerId, key: 'tf2' });
  const other2 = secondWorkspace(t2);
  t2.store.db.prepare(
    `INSERT INTO payment (id, workspace_id, direction, date, amount_minor, currency, base_amount_minor, bank_account_id, status, source, created_at)
     VALUES ('pay_f2', ?, 'incoming', '2026-07-19', 1, 'CHF', 1, ?, 'posted', 'manual', '2026-07-19T00:00:00.000Z')`,
  ).run(other2.workspaceId, other2.bankId);
  t2.store.db.prepare(
    `INSERT INTO payment_allocation (id, payment_id, workspace_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor, writeoff_minor, created_at)
     VALUES ('palloc_f2', 'pay_f2', ?, 'document', ?, 1, 1, 1, 50000, '2026-07-19T00:00:00.000Z')`,
  ).run(other2.workspaceId, inv2.id);
  t2.store.db.prepare(
    `INSERT INTO payment_vat_piece (id, workspace_id, allocation_id, payment_id, target_kind, target_id, kind, line_position, account_id, tax_code, supply_date,
       gross_minor, net_minor, tax_minor, base_gross_minor, base_net_minor, base_tax_minor, vat_booked, created_at)
     VALUES ('pvat_f2', ?, 'palloc_f2', 'pay_f2', 'document', ?, 'write_off', 1, ?, 'UST81', '2026-07-19', 50000, 46254, 3746, 50000, 46254, 3746, 1, '2026-07-19T00:00:00.000Z')`,
  ).run(other2.workspaceId, inv2.id, other2.acc('3805'));
  // A forged LEGACY-shaped allocation (a write-off with no piece) in the other workspace, naming our invoice:
  // only the workspace filter keeps `legacyWriteOffs` from offering it as recoverable (code critic round 2 N1).
  t2.store.db.prepare(
    `INSERT INTO payment_allocation (id, payment_id, workspace_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor, writeoff_minor, created_at)
     VALUES ('palloc_f3', 'pay_f2', ?, 'document', ?, 1, 1, 1, 50000, '2026-07-19T00:00:00.000Z')`,
  ).run(other2.workspaceId, inv2.id);
  const wo = must(pay(t2.ctx, t2, { allocations: [{ documentId: inv2.id, amountMinor: 1, writeOffMinor: 108099 }], amountMinor: 1, key: 'tf2-wo' }), 'our full loss');
  assert.equal(legsOf(t2.store, t2.workspaceId, wo.entryId).find((l) => l.number === '2200').debit, 8100);
  // Our legacy-write-off read ignores the forged allocation too: no legacy piece is synthesised for it.
  const rec2 = previewPayment(t2.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 108100, bankAccountId: t2.bankId, allocations: [{ documentId: inv2.id, amountMinor: 0, recoveryMinor: 108100 }] });
  assert.equal(rec2.error?.code, 'recovery_exceeds_write_off', 'only our 1080.99 is recoverable');
  const ours = previewPayment(t2.ctx, { direction: 'incoming', date: '2026-08-01', amountMinor: 108099, bankAccountId: t2.bankId, allocations: [{ documentId: inv2.id, amountMinor: 0, recoveryMinor: 108099 }] });
  assert.equal(ours.error, null, 'and exactly our 1080.99 is');
});

// Code critic round 2 N2: the credit cap must not count a REVERSED recovery as recovered.
test('a write-off, its full recovery reversed, then a full credit: the cap refuses, no VAT is released twice', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'x25' });
  must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 90000, writeOffMinor: 18100 }], amountMinor: 90000, key: 'x25-wo' }), 'write-off');
  const rec = must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 18100 }], amountMinor: 18100, key: 'x25-rec', date: '2026-08-01' }), 'recovery');
  must(reversePayment(t.ctx, { paymentId: rec.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'x25-rev' }), 'reverse the recovery');
  const full = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'x25-cn' }), 'full draft');
  const issued = transitionDocument(t.ctx, { documentId: full.document.id, to: 'issued', idempotencyKey: 'x25-cn-i' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'over_credit');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), -(8100 - 1356));
});

// Code critic round 2 N3: a line issued before the revenue stamp finds its account by its amount (A13's rule).
test('revenue_account on a pre-stamp invoice with two revenue accounts books each piece on its own line\'s account', async () => {
  const { settingsSet } = await import('../../dist/core/settings/index.js');
  const t = setup();
  must(settingsSet(t.ctx, { key: 'payments.write_off_account', value: 'revenue_account', reason: 'Erlösminderung', idempotencyKey: 'ps-set' }), 'setting');
  const created = must(
    createDocument(t.ctx, {
      type: 'invoice',
      contactId: t.customerId,
      lines: [
        { description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' },
        { description: 'Kurs', unitPriceMinor: 50000, taxCode: 'UST81' },
      ],
      idempotencyKey: 'ps-c',
    }),
    'create',
  );
  t.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE document_id = ? AND position = 2').run(t.acc('3400'), created.document.id);
  const inv = must(transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: 'ps-i' }), 'issue').document;
  const stamped = t.store.db.prepare('SELECT position, revenue_account_id FROM document_line WHERE document_id = ? ORDER BY position').all(inv.id);
  assert.notEqual(stamped[0].revenue_account_id, stamped[1].revenue_account_id, 'two revenue accounts on one invoice');
  // A line issued before the stamp existed: TILL must read the account off the issue entry by the line's net.
  t.store.db.prepare('UPDATE document_line SET revenue_account_id = NULL WHERE document_id = ?').run(inv.id);
  const res = must(pay(t.ctx, t, { allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 162149 }], amountMinor: 1, key: 'ps-wo' }), 'write-off');
  const ps = t.store.db.prepare('SELECT line_position, account_id FROM payment_vat_piece WHERE payment_id = ? ORDER BY line_position').all(res.paymentId);
  assert.deepEqual(
    ps.map((p) => p.account_id),
    stamped.map((l) => l.revenue_account_id),
  );
});
