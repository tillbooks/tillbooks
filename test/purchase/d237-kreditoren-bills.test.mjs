// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), the bill side: the Fehler rows kr-use-null-code,
 * kr-use-capture-vat (engine half), kr-use-migrated-guard, kr-use-migrated-void, kr-use-swico-31, and the
 * money rows kr-dup-bill, kr-use-draft-edit, kr-use-ref-edit, kr-pay-hold-bill. Values asserted, not keys.
 * Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, billRow } from './support.mjs';
import {
  createVendorBill,
  recordExpense,
  postVendorBill,
  voidVendorBill,
  createMigratedVendorBill,
  updateVendorBillDraft,
  updateVendorBillReference,
  setVendorBillHold,
  writeOffMigratedVendorBill,
  listVendorBills,
} from '../../dist/core/purchase/index.js';
import { parseSwicoS1 } from '../../dist/core/purchase/captureParse.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const fresh = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Bürobedarf AG', 'v-d237');
  return { t, vendor };
};

test('kr-use-null-code: a bill without a VAT code is refused needs_tax_code in a registered workspace; "none" is the deliberate choice', () => {
  const { t, vendor } = fresh();
  const { taxCode, ...noCode } = billInput(t, vendor, { idempotencyKey: 'nc-1' });
  void taxCode;
  const refused = createVendorBill(t.ctx, noCode);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'needs_tax_code');
  assert.equal(refused.field, 'taxCode');
  assert.equal(billRow(t.store, t.workspaceId, 'x'), undefined);
  const nullCode = recordExpense(t.ctx, { ...noCode, taxCode: null, idempotencyKey: 'nc-2' });
  assert.equal(nullCode.error, 'needs_tax_code');

  const none = recordExpense(t.ctx, { ...noCode, taxCode: 'none', idempotencyKey: 'nc-3' });
  assert.equal(none.ok, true, JSON.stringify(none));
  const row = billRow(t.store, t.workspaceId, none.vendorBillId);
  assert.equal(row.tax_code, 'none');
  assert.equal(row.tax_amount_minor, 0);
  assert.equal(row.payable_minor, 108100);
  // The legs are the no-VAT shape: expense and Kreditoren, no Vorsteuer line, no code on any leg.
  const lines = t.store.db.prepare('SELECT tax_code FROM journal_line WHERE entry_id = ?').all(row.entry_id);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.tax_code === null));
});

test('kr-use-null-code: a draft written before D237 with no code is refused at post, nothing booked', () => {
  const { t, vendor } = fresh();
  const draft = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'old-draft' }));
  assert.equal(draft.ok, true);
  t.store.db.prepare('UPDATE vendor_bill SET tax_code = NULL WHERE id = ?').run(draft.vendorBillId);
  const entriesBefore = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const posted = postVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'old-post' });
  assert.equal(posted.error, 'needs_tax_code');
  assert.equal(posted.vendorBillId, draft.vendorBillId);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, entriesBefore);
});

test('kr-use-migrated-guard: a carried-forward bill is checked like a new one (tax without code, wrong side, sums)', () => {
  const { t, vendor } = fresh();
  const base = {
    vendorId: vendor,
    vendorReference: 'ALT-1',
    billDate: '2026-06-01',
    currency: 'CHF',
    netMinor: 100000,
    taxAmountMinor: 8100,
    grossMinor: 108100,
    payableMinor: 108100,
    expenseAccountId: t.acc('6500'),
    baseNetMinor: 100000,
    baseTaxMinor: 8100,
    baseGrossMinor: 108100,
    basePayableMinor: 108100,
  };
  assert.equal(createMigratedVendorBill(t.ctx, base).error, 'needs_tax_code');
  assert.equal(createMigratedVendorBill(t.ctx, { ...base, taxCode: 'UST81' }).error, 'needs_input_tax_code');
  const sums = createMigratedVendorBill(t.ctx, { ...base, taxCode: 'VST-M', grossMinor: 108000 });
  assert.equal(sums.error, 'figures_do_not_add_up');
  const okBill = createMigratedVendorBill(t.ctx, { ...base, taxCode: 'VST-M' });
  assert.equal(okBill.ok, true, JSON.stringify(okBill));
});

test('kr-use-migrated-void: storno of a migrated bill is refused; the Ausbuchung books 2000 and the open list and 2000 move together', () => {
  const { t, vendor } = fresh();
  // A04's aggregate opening line credits 2000 with the carried-forward debt (the migrated bill posts nothing).
  // The correction books against the profit carried forward (2970): a debt carried forward in error.
  const opening = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '2970'").get(t.workspaceId);
  assert.ok(opening, 'the chart has 2970 Gewinnvortrag');
  const mig = createMigratedVendorBill(t.ctx, {
    vendorId: vendor,
    vendorReference: 'ALT-7',
    billDate: '2026-01-01',
    currency: 'CHF',
    netMinor: 50000,
    taxAmountMinor: 0,
    grossMinor: 50000,
    payableMinor: 50000,
    taxCode: 'none',
    expenseAccountId: t.acc('6500'),
    baseNetMinor: 50000,
    baseTaxMinor: 0,
    baseGrossMinor: 50000,
    basePayableMinor: 50000,
  });
  assert.equal(mig.ok, true, JSON.stringify(mig));
  const voided = voidVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, reason: 'falsch übernommen', idempotencyKey: 'mv-1' });
  assert.equal(voided.error, 'migrated_needs_writeoff');
  assert.equal(billRow(t.store, t.workspaceId, mig.vendorBillId).status, 'posted');

  const before = payablesBalance(t.store, t.workspaceId);
  const noReason = writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: opening.id, idempotencyKey: 'wo-0' });
  assert.equal(noReason.ok, false);
  const reserved = writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: t.acc('2000'), reason: 'x', idempotencyKey: 'wo-r' });
  assert.equal(reserved.error, 'needs_account');
  const wo = writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: opening.id, reason: 'falsch übernommen', date: '2026-07-15', idempotencyKey: 'wo-1' });
  assert.equal(wo.ok, true, JSON.stringify(wo));
  assert.equal(wo.writtenOffBaseMinor, 50000);
  // 2000 is debited by exactly the open amount; the bill is void with the write-off as its reversal.
  assert.equal(payablesBalance(t.store, t.workspaceId) - before, -50000);
  const row = billRow(t.store, t.workspaceId, mig.vendorBillId);
  assert.equal(row.status, 'void');
  assert.equal(row.reversal_entry_id, wo.entryId);
  assert.equal(row.void_reason, 'falsch übernommen');
  // Idempotent on rows: the same key replays, a new key is refused already_void.
  const entries = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  assert.equal(writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: opening.id, reason: 'falsch übernommen', date: '2026-07-15', idempotencyKey: 'wo-1' }).entryId, wo.entryId);
  assert.equal(writeOffMigratedVendorBill(t.ctx, { vendorBillId: mig.vendorBillId, offsetAccountId: opening.id, reason: 'nochmals', idempotencyKey: 'wo-2' }).error, 'already_void');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, entries);
  // A native bill is not written off here.
  const native = recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: 'nat' }));
  assert.equal(writeOffMigratedVendorBill(t.ctx, { vendorBillId: native.vendorBillId, offsetAccountId: opening.id, reason: 'x', idempotencyKey: 'wo-n' }).error, 'not_migrated');
});

test('kr-dup-bill: the same invoice number from the same supplier warns by default and refuses under refuse until confirmed', () => {
  const { t, vendor } = fresh();
  const first = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'RE-2026-55', idempotencyKey: 'd-1' }));
  assert.equal(first.ok, true);
  assert.equal(first.possibleDuplicateOf, undefined);
  const second = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: ' re-2026-55 ', idempotencyKey: 'd-2' }));
  assert.equal(second.ok, true);
  assert.deepEqual(second.possibleDuplicateOf, [first.vendorBillId]);
  const other = addVendor(t.ctx, 'Andere Lieferantin GmbH', 'v-other');
  assert.equal(createVendorBill(t.ctx, billInput(t, other, { vendorReference: 'RE-2026-55', idempotencyKey: 'd-3' })).possibleDuplicateOf, undefined);

  assert.equal(settingsSet(t.ctx, { key: 'bills.duplicate_check', value: 'refuse', idempotencyKey: 's-dup' }).ok, true);
  const refused = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'RE-2026-55', idempotencyKey: 'd-4' }));
  assert.equal(refused.error, 'possible_duplicate');
  assert.equal(refused.duplicateOf.length, 2);
  const confirmed = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'RE-2026-55', confirmDuplicate: true, idempotencyKey: 'd-5' }));
  assert.equal(confirmed.ok, true);
});

test('kr-use-draft-edit: a draft changes in place through the same checks; a posted bill is refused not_a_draft', () => {
  const { t, vendor } = fresh();
  const draft = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'de-1' }));
  const edited = updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, amountMinor: 216200, title: 'Toner Juli', idempotencyKey: 'de-e1' });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const row = billRow(t.store, t.workspaceId, draft.vendorBillId);
  assert.equal(row.gross_minor, 216200);
  assert.equal(row.net_minor, 200000);
  assert.equal(row.tax_amount_minor, 16200);
  assert.equal(row.title, 'Toner Juli');
  assert.equal(row.tax_code, 'VST-M');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill WHERE workspace_id = ?').get(t.workspaceId).n, 1);
  // The edit runs the chokepoint too: removing the code is refused.
  assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, taxCode: null, idempotencyKey: 'de-e2' }).error, 'needs_tax_code');
  assert.equal(postVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'de-p' }).ok, true);
  assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, amountMinor: 1, idempotencyKey: 'de-e3' }).error, 'not_a_draft');
});

test('kr-use-ref-edit: number and payment reference of a POSTED bill change without a storno; a bad RF reference is refused', () => {
  const { t, vendor } = fresh();
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'RE-1', idempotencyKey: 're-1' }));
  const entry = billRow(t.store, t.workspaceId, bill.vendorBillId).entry_id;
  const bad = updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, paymentReferenceKind: 'scor', paymentReference: 'RF18539007547034X', idempotencyKey: 're-bad' });
  assert.equal(bad.error, 'invalid_payment_reference');
  const good = updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, vendorReference: 'RE-1A', paymentReferenceKind: 'scor', paymentReference: 'RF18 5390 0754 7034', idempotencyKey: 're-good' });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.before.vendorReference, 'RE-1');
  const row = billRow(t.store, t.workspaceId, bill.vendorBillId);
  assert.equal(row.vendor_reference, 'RE-1A');
  assert.equal(row.payment_reference_kind, 'scor');
  assert.equal(row.payment_reference, 'RF18539007547034');
  assert.equal(row.status, 'posted');
  assert.equal(row.entry_id, entry, 'the posting is untouched');
});

test('kr-pay-hold-bill: a hold needs a reason where the company asks (`bills.hold_reason`), shows on the bill and is lifted by a release', () => {
  const { t, vendor } = fresh();
  const bill = recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: 'h-1' }));
  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_reason', value: 'typed', idempotencyKey: 'h-why' }).ok, true);
  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: true, idempotencyKey: 'h-a' }).error, 'needs_reason');
  const held = setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: true, reason: 'Ware beschädigt', idempotencyKey: 'h-b' });
  assert.equal(held.ok, true);
  assert.equal(held.vendorBill.holdReason, 'Ware beschädigt');
  assert.equal(held.vendorBill.heldBy, 'user_1');
  const listed = listVendorBills(t.ctx, {}).bills.find((b) => b.id === bill.vendorBillId);
  assert.equal(listed.holdReason, 'Ware beschädigt');
  const released = setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: false, idempotencyKey: 'h-c' });
  assert.equal(released.vendorBill.holdReason, null);
});

test('kr-use-swico-31: the S1 VAT date becomes the supply date; a period lands its end date at medium confidence', () => {
  const one = parseSwicoS1('//S1/10/RE-9/11/260105/31/231220/32/7.7');
  const supply = one.fields.find((f) => f.key === 'supply_date');
  assert.equal(supply.value, '2023-12-20');
  assert.equal(supply.confidence, 'high');
  const period = parseSwicoS1('//S1/10/RE-9/11/260105/31/231201231231');
  const p = period.fields.find((f) => f.key === 'supply_date');
  assert.equal(p.value, '2023-12-31');
  assert.equal(p.confidence, 'medium');
  assert.ok(period.notes.some((n) => n.key === 'supply_date' && n.reason === 'supply_period:2023-12-01..2023-12-31'));
});

test('kr-list-search + kr-list-views: q finds every bill on the server by number, supplier and amount; a gross floor filters; a bad term is invalid_input', () => {
  const { t, vendor } = fresh();
  const other = addVendor(t.ctx, 'Beispiel Druckerei GmbH', 'v-d237-2');
  const a = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'RE-4711', idempotencyKey: 'q-1' }));
  const b = createVendorBill(t.ctx, billInput(t, other, { amountMinor: 650000, vendorReference: 'D-99', idempotencyKey: 'q-2' }));
  assert.equal(a.ok && b.ok, true);

  const byNumber = listVendorBills(t.ctx, { q: 're-47' });
  assert.deepEqual(byNumber.bills.map((x) => x.id), [a.vendorBillId]);
  assert.equal(byNumber.filtered, true);
  const byName = listVendorBills(t.ctx, { q: 'druckerei' });
  assert.deepEqual(byName.bills.map((x) => x.id), [b.vendorBillId]);
  const byAmount = listVendorBills(t.ctx, { q: "1'081.00" });
  assert.deepEqual(byAmount.bills.map((x) => x.id), [a.vendorBillId]);
  const wildcard = listVendorBills(t.ctx, { q: '%' });
  assert.equal(wildcard.bills.length, 0, 'a % searches for a literal %');
  const none = listVendorBills(t.ctx, { q: 'nichts-davon' });
  assert.equal(none.ok, true);
  assert.equal(none.bills.length, 0);

  const floor = listVendorBills(t.ctx, { minAmountMinor: 500000 });
  assert.deepEqual(floor.bills.map((x) => x.id), [b.vendorBillId]);
  assert.equal(listVendorBills(t.ctx, { minAmountMinor: -1 }).error, 'invalid_input');
  assert.equal(listVendorBills(t.ctx, { q: 'x'.repeat(201) }).field, 'q');
});

test('kr-list-aging: the part not yet due is answered on its own, inside the first bucket', () => {
  const { t, vendor } = fresh();
  // Fixture clock 2026-07-19: one bill due 31.7. (not yet due), one due 10.7. (9 days overdue).
  assert.equal(recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: 'ag-1' })).ok, true);
  assert.equal(recordExpense(t.ctx, billInput(t, vendor, { dueDate: '2026-07-10', amountMinor: 50000, idempotencyKey: 'ag-2' })).ok, true);
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.notDueMinor, 108100);
  assert.equal(list.bucketTotals[list.bucketKeys[0]], 108100 + 50000, 'the first bucket still holds both, the A16 rule');
});

test('kr-appr-threshold + kr-appr-reject: above the threshold no path posts but a second person\'s approval; the drafter is refused; a send-back keeps the draft', async () => {
  const { approveVendorBill, rejectVendorBill, postVendorBill: post } = await import('../../dist/core/purchase/index.js');
  const { makeContext } = await import('../../dist/core/context.js');
  const { t, vendor } = fresh();
  assert.equal(settingsSet(t.ctx, { key: 'bills.approval_threshold_minor', value: 100000, idempotencyKey: 'ap-t' }).ok, true);
  const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const e0 = entries();
  assert.equal(recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: 'ap-re' })).error, 'needs_approval', 'record_expense cannot post around it');
  const draft = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'ap-d' }));
  assert.equal(post(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'ap-p' }).error, 'needs_approval');
  assert.equal(approveVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'ap-own' }).error, 'approval_by_drafter');
  assert.equal(entries(), e0, 'nothing booked');

  const second = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids });
  const back = rejectVendorBill(second, { vendorBillId: draft.vendorBillId, reason: 'Lieferschein fehlt', idempotencyKey: 'ap-rj' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(billRow(t.store, t.workspaceId, draft.vendorBillId).rejected_reason, 'Lieferschein fehlt');
  const approved = approveVendorBill(second, { vendorBillId: draft.vendorBillId, idempotencyKey: 'ap-ok' });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(entries(), e0 + 1);
  const row = billRow(t.store, t.workspaceId, draft.vendorBillId);
  assert.equal(row.status, 'posted');
  assert.equal(row.approved_by, 'user_2');

  // Below the threshold a bill posts as always.
  assert.equal(recordExpense(t.ctx, billInput(t, vendor, { amountMinor: 50000, idempotencyKey: 'ap-small' })).ok, true);
});

test('kr-head-received-date + kr-head-required + kr-ch-uid-check: the Eingangsdatum dates the posting when on; a required member refuses the post; a bad UID warns or refuses', async () => {
  const { swissUidValid } = await import('../../dist/core/purchase/vendorBill.js');
  const { postVendorBill: post } = await import('../../dist/core/purchase/index.js');
  const { t, vendor } = fresh();
  assert.equal(createVendorBill(t.ctx, billInput(t, vendor, { receivedDate: '2026-06-01', idempotencyKey: 'rd-0' })).field, 'receivedDate');
  assert.equal(settingsSet(t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'rd-s' }).ok, true);
  const r = recordExpense(t.ctx, billInput(t, vendor, { receivedDate: '2026-07-03', idempotencyKey: 'rd-1' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(r.entryId).date, '2026-07-03');

  assert.equal(settingsSet(t.ctx, { key: 'bills.required_on_post', value: 'vendor_reference', idempotencyKey: 'rq-s' }).ok, true);
  const d = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'rq-1' }));
  const refused = post(t.ctx, { vendorBillId: d.vendorBillId, idempotencyKey: 'rq-p' });
  assert.equal(refused.error, 'missing_required_field');
  assert.equal(refused.field, 'vendor_reference');

  // The two UIDs the A07 module verified against the public register pass; a transposed digit fails.
  assert.equal(swissUidValid('CHE-101.654.423 MWST'), true);
  assert.equal(swissUidValid('CHE-105.805.187'), true);
  assert.equal(swissUidValid('CHE-105.805.178'), false);
  t.store.db.prepare("UPDATE contact SET vat_number = 'CHE-105.805.178 MWST' WHERE id = ?").run(vendor);
  assert.equal(settingsSet(t.ctx, { key: 'vendors.uid_check', value: 'refuse', idempotencyKey: 'uid-s' }).ok, true);
  assert.equal(createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'uid-1' })).error, 'invalid_vendor_uid');
});

test('kr-head-own-number: a posted bill shows its entry\'s voucher number, and q finds the bill by it; a draft has none', async () => {
  const { getVendorBill } = await import('../../dist/core/purchase/index.js');
  const { t, vendor } = fresh();
  const draft = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'RE-1', idempotencyKey: 'own-1' }));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId }).vendorBill.entryNumber, null);
  assert.equal(postVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'own-p' }).ok, true);
  const bill = getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId }).vendorBill;
  const display = t.store.db.prepare('SELECT display FROM journal_entry_number WHERE entry_id = ?').get(bill.entryId)?.display ?? null;
  assert.notEqual(display, null, 'a posted entry is numbered at posting');
  assert.equal(bill.entryNumber, display);
  const found = listVendorBills(t.ctx, { q: display });
  assert.deepEqual(found.bills.map((x) => x.id), [draft.vendorBillId]);
  assert.equal(found.bills[0].entryNumber, display);
});
