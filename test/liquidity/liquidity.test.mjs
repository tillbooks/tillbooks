/**
 * A40 end to end through the registry (the same `action.run` both faces call): the forecast over a
 * synthetic workspace, Skonto terms, planned flows, the proposal (idempotent on ROWS), the A18 draft
 * step, the stale refusal, append-only, §H-TENANT, and the structural "posts nothing, sends nothing".
 *
 * Every fixture here is SYNTHETIC by construction (invented names, the SIX sample IBAN).
 * The fixed clock is 2026-07-16 (a Thursday).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { lastExecutionFor, skontoMinor } from '../../dist/core/liquidity/index.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const IBAN = 'CH93 0076 2011 6238 5295 7';

function bind(deps, workspaceId) {
  return (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
}

/** A settled invoice due `due`, paid `paidOn`: one delay sample for the customer. A14 names the LEDGER account. */
function settledInvoice(call, customerId, due, paidOn, ledgerAccountId, key) {
  const d = call('create_document', {
    type: 'invoice',
    contactId: customerId,
    currency: 'CHF',
    dueDate: due,
    lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: `${key}-doc`,
  });
  call('issue_invoice', { invoiceId: d.document.id, idempotencyKey: `${key}-issue` });
  const paid = call('record_payment', {
    direction: 'incoming',
    date: paidOn,
    amountMinor: 108100,
    bankAccountId: ledgerAccountId,
    intent: 'post_payment',
    counterpartyKind: 'customer',
    counterpartyId: customerId,
    allocations: [{ documentId: d.document.id, amountMinor: 108100 }],
    idempotencyKey: `${key}-pay`,
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  return d.document.id;
}

/**
 * The synthetic world: CHF 50'000 on the bank, a customer who pays 10, 12 and 20 days late and owes
 * one open invoice due 31.7., a supplier granting 2 % within 10 days (bill due 13.8.), a supplier
 * without Skonto (bill due 5.8., IBAN on file), one EUR bill, and monthly rent.
 */
function world(deps = freshDeps(), name = 'Beispiel GmbH', wsKey = 'ws') {
  const { workspaceId, accId } = mintWorkspace(deps, name, wsKey);
  const call = bind(deps, workspaceId);
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const bank = call('create_bank_account', {
    name: 'Kantonalbank Kontokorrent',
    iban: IBAN,
    currency: 'CHF',
    ledgerAccountId: accId('1020'),
    idempotencyKey: 'bank',
  });
  const bankAccountId = bank.bankAccountId;
  call('post_entry', {
    date: '2026-07-01',
    source: 'manual',
    idempotencyKey: 'capital',
    lines: [
      { account: accId('1020'), debit: 5_000_000 },
      { account: accId('2800'), credit: 5_000_000 },
    ],
  });
  const customer = call('create_contact', { partyRole: 'customer', name: 'Muster Kunde AG', idempotencyKey: 'cust' }).contact.id;
  settledInvoice(call, customer, '2026-04-01', '2026-04-11', accId('1020'), 'h1');
  settledInvoice(call, customer, '2026-05-01', '2026-05-13', accId('1020'), 'h2');
  settledInvoice(call, customer, '2026-06-01', '2026-06-21', accId('1020'), 'h3');
  const open = call('create_document', {
    type: 'invoice',
    contactId: customer,
    currency: 'CHF',
    dueDate: '2026-07-31',
    lines: [{ description: 'Beratung Juli', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: 'open-doc',
  });
  call('issue_invoice', { invoiceId: open.document.id, idempotencyKey: 'open-issue' });

  const skontoVendor = call('create_contact', { partyRole: 'vendor', name: 'Papier Lieferant GmbH', idempotencyKey: 'v1' }).contact.id;
  const plainVendor = call('create_contact', { partyRole: 'vendor', name: 'Server Hosting AG', idempotencyKey: 'v2' }).contact.id;
  const euroVendor = call('create_contact', { partyRole: 'vendor', name: 'Euro Supplier SE', idempotencyKey: 'v3' }).contact.id;
  const bill = (vendorId, billDate, dueDate, amountMinor, key, currency = 'CHF') =>
    call('record_expense', {
      vendorId,
      billDate,
      dueDate,
      amountMinor,
      amountIsGross: true,
      currency,
      ...(currency === 'CHF' ? { taxCode: 'VST-M' } : {}),
      expenseAccountId: accId('6500'),
      vendorReference: `RE-${key}`,
      idempotencyKey: key,
    });
  call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-10', idempotencyKey: 'fx-eur' });
  const skontoBill = bill(skontoVendor, '2026-07-14', '2026-08-13', 108100, 'bill-skonto');
  const plainBill = bill(plainVendor, '2026-07-06', '2026-08-05', 500_000, 'bill-plain');
  const euroBill = bill(euroVendor, '2026-07-10', '2026-08-09', 200_000, 'bill-eur', 'EUR');
  assert.equal(skontoBill.ok, true, JSON.stringify(skontoBill));
  assert.equal(plainBill.ok, true, JSON.stringify(plainBill));
  assert.equal(euroBill.ok, true, JSON.stringify(euroBill));
  // D237 (kr-ven-iban-approve): an IBAN from a governed seat is only a proposal, so a person sets it.
  getAction('set_creditor_bank_profile').run({ ...deps, actor: 'studio' }, { workspaceId, vendorId: plainVendor, iban: IBAN, idempotencyKey: 'cbp-plain' });
  call('liquidity_skonto_set', { vendorId: skontoVendor, rateBp: 200, days: 10, idempotencyKey: 'sk-v1' });
  call('liquidity_flow_set', {
    label: 'Miete Büro',
    direction: 'out',
    amountMinor: 300_000,
    currency: 'CHF',
    firstDate: '2026-08-01',
    recurrence: 'monthly',
    idempotencyKey: 'rent',
  });
  return {
    deps,
    workspaceId,
    accId,
    call,
    bankAccountId,
    customer,
    openInvoiceId: open.document.id,
    skontoBillId: skontoBill.vendorBillId,
    plainBillId: plainBill.vendorBillId,
    euroBillId: euroBill.ok ? euroBill.vendorBillId : null,
  };
}

function count(deps, table, workspaceId) {
  return deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
}

test('the forecast composes the books: bank balance, delay-dated receivable, on-time payables, rent, excluded EUR', () => {
  const w = world();
  const f = w.call('liquidity_forecast', {});
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(f.currency, 'CHF');
  assert.equal(f.asOf, '2026-07-16');
  assert.equal(f.horizonEnd, '2026-10-13');
  // Opening: CHF 50'000 capital plus the three settled invoices (3 x 1'081.00).
  assert.equal(f.openingBalanceMinor, 5_000_000 + 3 * 108100);

  // The open invoice: due 31.7. + the customer's q80 delay of 20 days = 20.8. (a Thursday).
  const receivable = f.flows.find((x) => x.kind === 'receivable' && x.ref === w.openInvoiceId);
  assert.equal(receivable.date, '2026-08-20');
  assert.equal(receivable.amountMinor, 108100);
  assert.equal(receivable.provenance, 'delay_customer_20');

  // The payables on the last clearing day that still arrives by the due date (lag 1).
  const plain = f.flows.find((x) => x.ref === w.plainBillId);
  assert.equal(plain.date, lastExecutionFor('2026-08-05', 1));
  assert.equal(plain.amountMinor, -500_000);
  const skonto = f.flows.find((x) => x.ref === w.skontoBillId);
  assert.equal(skonto.date, lastExecutionFor('2026-08-13', 1));

  // Rent: 1.8. is a Saturday (and the National Day), so the outflow lands on Friday 31.7.
  const rent = f.flows.filter((x) => x.kind === 'planned');
  assert.deepEqual(
    rent.map((x) => x.date),
    ['2026-07-31', '2026-09-01', '2026-10-01'],
  );

  // The EUR bill is not converted: it is excluded with its reason.
  assert.ok(f.excluded.some((x) => x.kind === 'payable' && x.reason === 'other_currency' && x.currency === 'EUR'));

  // The last balance equals the opening plus every flow: nothing counted twice or dropped.
  const sum = f.flows.reduce((s, x) => s + x.amountMinor, 0);
  assert.equal(f.days[f.days.length - 1].balanceMinor, f.openingBalanceMinor + sum);
  assert.equal(f.days.length, 90);
});

test('week granularity and a recurring schedule: occurrences dated by due days plus the customer delay', () => {
  const w = world();
  const s = w.call('create_recurring_schedule', {
    contactId: w.customer,
    interval: 'monthly',
    anchorDate: '2026-08-01',
    dueDays: 30,
    lines: [{ description: 'Wartung', quantityMilli: 1500, unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: 'rec',
  });
  assert.equal(s.ok, true, JSON.stringify(s));
  const f = w.call('liquidity_forecast', { granularity: 'week' });
  assert.equal(f.ok, true);
  const rec = f.flows.filter((x) => x.kind === 'recurring');
  // 1.8. + 30 = 31.8. + 20 = 20.9. (Sunday) -> Monday 21.9.; the 1.9. occurrence lands after the horizon.
  // 1.5 x 1'000.00 = 1'500.00, plus 8.1 % = 1'621.50.
  assert.deepEqual(rec.map((x) => [x.date, x.amountMinor]), [['2026-09-21', 162150]]);
  assert.ok(Array.isArray(f.weeks) && f.weeks.length >= 13);
  assert.equal(f.days, undefined);
  assert.equal(f.weeks[0].weekStart, '2026-07-13');
});

test('no bank account in the currency: needs_bank_account; bad parameters: invalid_input', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const call = bind(deps, workspaceId);
  assert.equal(call('liquidity_forecast', {}).error, 'needs_bank_account');
  assert.equal(call('liquidity_forecast', { horizonDays: 3 }).error, 'invalid_input');
  assert.equal(call('liquidity_forecast', { granularity: 'month' }).error, 'invalid_input');
  assert.equal(call('liquidity_forecast', { delayQuantile: 99 }).error, 'invalid_input');
});

test('Skonto terms: vendor default, bill override, explicit none, and the refusals', () => {
  const w = world();
  assert.equal(w.call('liquidity_skonto_set', { vendorBillId: w.skontoBillId, rateBp: 300, untilDate: '2026-07-20', idempotencyKey: 'sk-b1' }).ok, true);
  const listed = w.call('liquidity_skonto_list', {});
  assert.equal(listed.ok, true);
  assert.equal(listed.total, 2);
  assert.ok(listed.terms.some((t) => t.scope === 'bill' && t.rateBp === 300 && t.untilDate === '2026-07-20'));
  // Replacing, not adding: the same bill again updates the one row.
  w.call('liquidity_skonto_set', { vendorBillId: w.skontoBillId, rateBp: 0, idempotencyKey: 'sk-b2' });
  assert.equal(w.call('liquidity_skonto_list', {}).total, 2);
  assert.equal(count(w.deps, 'skonto_term', w.workspaceId), 2);
  assert.equal(w.call('liquidity_skonto_set', { vendorBillId: w.skontoBillId, rateBp: 1001, untilDate: '2026-07-20', idempotencyKey: 'x1' }).error, 'invalid_input');
  assert.equal(w.call('liquidity_skonto_set', { vendorId: 'contact_nope', rateBp: 200, days: 10, idempotencyKey: 'x2' }).error, 'not_found');
  assert.equal(
    w.call('liquidity_skonto_set', { vendorId: 'a', vendorBillId: 'b', rateBp: 200, days: 10, idempotencyKey: 'x3' }).error,
    'invalid_input',
  );
  // With the explicit "none" on the bill, the proposal captures nothing on it.
  const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'p' });
  assert.equal(p.plan.skontoCapturedMinor, 0);
});

test('planned flows: create, retire, list', () => {
  const w = world();
  const flows = w.call('liquidity_flow_list', {});
  assert.equal(flows.total, 1);
  const id = flows.flows[0].id;
  const retired = w.call('liquidity_flow_set', {
    flowId: id,
    label: 'Miete Büro',
    direction: 'out',
    amountMinor: 300_000,
    currency: 'CHF',
    firstDate: '2026-08-01',
    recurrence: 'monthly',
    active: false,
    idempotencyKey: 'rent-off',
  });
  assert.equal(retired.ok, true);
  assert.equal(w.call('liquidity_flow_list', {}).total, 0);
  assert.equal(w.call('liquidity_flow_list', { includeInactive: true }).total, 1);
  assert.equal(w.call('liquidity_forecast', {}).flows.filter((x) => x.kind === 'planned').length, 0);
  assert.equal(
    w.call('liquidity_flow_set', { label: 'x', direction: 'sideways', amountMinor: 1, currency: 'CHF', firstDate: '2026-08-01', recurrence: 'once', idempotencyKey: 'bad' }).error,
    'invalid_input',
  );
});

test('the proposal captures the Skonto, explains every bill, and is idempotent on ROWS under any key', () => {
  const w = world();
  const entriesBefore = count(w.deps, 'journal_entry', w.workspaceId);
  const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan-1' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.replayed, false);
  const plan = p.plan;
  assert.equal(plan.status, 'proposed');
  assert.equal(plan.optimality, 'proven');
  assert.equal(plan.floorMinor, 1_000_000);
  assert.equal(plan.skontoCapturedMinor, skontoMinor(108100, 200));
  assert.equal(plan.objectiveMinor, 2162);
  assert.equal(plan.floorBreachedByBase, null);
  const byBill = new Map(plan.lines.map((l) => [l.vendorBillId, l]));
  const sk = byBill.get(w.skontoBillId);
  // Skonto until 24.7. (14.7. + 10), lag 1: execute Thursday 23.7.
  assert.equal(sk.reason, 'skonto_captured');
  assert.equal(sk.payDate, '2026-07-23');
  assert.equal(sk.cashMinor, 108100 - 2162);
  assert.equal(sk.detail.skontoSource, 'vendor');
  const plain = byBill.get(w.plainBillId);
  assert.equal(plain.reason, 'on_time_latest');
  assert.equal(plain.payDate, lastExecutionFor('2026-08-05', 1));
  assert.ok(plan.minBalanceMinor >= 1_000_000);

  // Same books, a DIFFERENT key: the same plan, no new row.
  const again = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan-2' });
  assert.equal(again.replayed, true);
  assert.equal(again.planId, p.planId);
  // The same key: the memoised answer.
  assert.deepEqual(w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan-1' }), p);
  assert.equal(count(w.deps, 'payment_plan', w.workspaceId), 1);
  assert.equal(count(w.deps, 'payment_plan_line', w.workspaceId), 2);
  // A different floor is a different question: a second plan.
  const other = w.call('liquidity_plan_propose', { floorMinor: 900_000, idempotencyKey: 'plan-3' });
  assert.notEqual(other.planId, p.planId);
  assert.equal(w.call('liquidity_plan_list', {}).total, 2);
  assert.equal(w.call('liquidity_plan_get', { planId: p.planId }).plan.lines.length, 2);
  // Nothing was posted.
  assert.equal(count(w.deps, 'journal_entry', w.workspaceId), entriesBefore);
});

test('M8 (owner decision 30.09.2026): scheduled flows under the floor stop the proposal with the day, the shortfall and the floor that holds', () => {
  const w = world();
  // Opening CHF 53'243; the rent (3 x CHF 3'000), the receivable of 20.8. AND both CHF bills paid on
  // their on-time day (CHF 1'081 + CHF 5'000, R2-H1: the on-time schedule is the measure) take the
  // balance to CHF 39'243 on 1.10.
  const refused = w.call('liquidity_plan_propose', { floorMinor: 5_300_000, idempotencyKey: 'tight' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'floor_breached_by_schedule');
  assert.equal(refused.date, '2026-10-01');
  assert.equal(refused.balanceMinor, 5_324_300 - 900_000 + 108_100 - 108_100 - 500_000);
  assert.equal(refused.shortfallMinor, 5_300_000 - refused.balanceMinor);
  assert.equal(refused.suggestedFloorMinor, refused.balanceMinor);
  assert.equal(refused.overdraws, false);
  assert.equal(count(w.deps, 'payment_plan', w.workspaceId), 0, 'a refusal stores no plan');
  // Option 1: lower the floor to the suggested one: every bill is then paid on time (R2-H1).
  const lowered = w.call('liquidity_plan_propose', { floorMinor: refused.suggestedFloorMinor, idempotencyKey: 'lowered' });
  assert.equal(lowered.ok, true, JSON.stringify(lowered));
  assert.equal(lowered.plan.floorBreachedByBase, null);
  assert.deepEqual(lowered.plan.lines.filter((l) => l.daysLate > 0), [], 'the lowered floor pays every bill on time');
  assert.equal(lowered.plan.lateInterestMinor, 0);
  // Option 2: accept the late payments explicitly; then no payment deepens the dip, and the Skonto goes.
  const accepted = w.call('liquidity_plan_propose', { floorMinor: 5_300_000, acceptLatePayments: true, idempotencyKey: 'accept' });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.plan.floorBreachedByBase.date, '2026-10-01');
  const sk = accepted.plan.lines.find((l) => l.vendorBillId === w.skontoBillId);
  assert.notEqual(sk.reason, 'skonto_captured');
  assert.equal(accepted.plan.skontoCapturedMinor, 0);
});

test('drafting reads the stated payment reference first, as the A18 draft does (D237): a valid one drafts, the all-zero QRR is refused by name', () => {
  const QR_IBAN = 'CH4431999123000889012';
  const run = (statedRef, key) => {
    const w = world(undefined, 'Beispiel GmbH', key);
    const db = w.deps.store.db;
    // The plain-IBAN supplier pays to a QR-IBAN, and its bill states a QRR; its invoice number stays RE-bill-plain.
    const a = db.prepare('UPDATE creditor_bank_profile SET iban = ?, is_qr_iban = 1 WHERE workspace_id = ? AND contact_id = (SELECT contact_id FROM vendor_bill WHERE id = ?)')
      .run(QR_IBAN, w.workspaceId, w.plainBillId);
    const b = db.prepare("UPDATE vendor_bill SET payment_reference_kind = 'qrr', payment_reference = ? WHERE workspace_id = ? AND id = ?")
      .run(statedRef, w.workspaceId, w.plainBillId);
    assert.deepEqual([a.changes, b.changes], [1, 1]);
    const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: `${key}-plan` });
    return { w, d: w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: `${key}-draft` }) };
  };
  const good = run('210000000003139471430009017', 'qrr-good');
  assert.equal(good.d.ok, true, JSON.stringify(good.d));
  assert.ok(!good.d.notDrafted.some((n) => n.vendorBillId === good.w.plainBillId), JSON.stringify(good.d.notDrafted));
  // The other bill takes Skonto and is refused too, so nothing is left to draft: the run answers by name.
  const zeros = run('0'.repeat(27), 'qrr-zeros');
  assert.equal(zeros.d.ok, false, JSON.stringify(zeros.d));
  assert.equal(zeros.d.error, 'nothing_to_draft');
  assert.ok(zeros.d.notDrafted.some((n) => n.vendorBillId === zeros.w.plainBillId && n.reason === 'needs_qrr_reference'), JSON.stringify(zeros.d.notDrafted));
});

test('drafting asks the run\'s own reference rule: a bad RF reference or a stated none on a QR-IBAN is a line in notDrafted, never an abort of every run (critic F1, F3)', () => {
  const QR_IBAN = 'CH4431999123000889012';
  const GOOD_QRR = '210000000003139471430009017';
  const draft = (key, edit) => {
    const w = world(undefined, 'Beispiel GmbH', key);
    edit(w.deps.store.db, w);
    const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: `${key}-plan` });
    return { w, d: w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: `${key}-draft` }) };
  };
  const reasonOf = ({ w, d }) => d.notDrafted?.find((n) => n.vendorBillId === w.plainBillId)?.reason ?? null;
  // An unstated invoice number shaped like an RF reference that fails its check digits, on a plain IBAN.
  const rf = draft('rf-bad', (db, w) => {
    const r = db.prepare('UPDATE vendor_bill SET vendor_reference = ? WHERE workspace_id = ? AND id = ?').run('RF00ABC', w.workspaceId, w.plainBillId);
    assert.equal(r.changes, 1);
  });
  assert.equal(rf.d.error, 'nothing_to_draft', JSON.stringify(rf.d));
  assert.equal(reasonOf(rf), 'invalid_scor_reference', JSON.stringify(rf.d));
  // A stated none on a QR-IBAN: the run would refuse it, so the plan does too.
  const noneQr = draft('none-qr', (db, w) => {
    db.prepare('UPDATE creditor_bank_profile SET iban = ?, is_qr_iban = 1 WHERE workspace_id = ? AND contact_id = (SELECT contact_id FROM vendor_bill WHERE id = ?)').run(QR_IBAN, w.workspaceId, w.plainBillId);
    db.prepare("UPDATE vendor_bill SET vendor_reference = ?, payment_reference_kind = 'none', payment_reference = NULL WHERE workspace_id = ? AND id = ?").run(GOOD_QRR, w.workspaceId, w.plainBillId);
  });
  assert.equal(reasonOf(noneQr), 'needs_qrr_reference', JSON.stringify(noneQr.d));
  // A stated none on a plain IBAN with a QRR-shaped invoice number: the run sends free text, so the plan drafts it.
  const nonePlain = draft('none-plain', (db, w) => {
    db.prepare("UPDATE vendor_bill SET vendor_reference = ?, payment_reference_kind = 'none', payment_reference = NULL WHERE workspace_id = ? AND id = ?").run(GOOD_QRR, w.workspaceId, w.plainBillId);
  });
  assert.equal(nonePlain.d.ok, true, JSON.stringify(nonePlain.d));
  assert.equal(reasonOf(nonePlain), null, JSON.stringify(nonePlain.d));
});

/** A setting written as the settings store keeps it (the per-kind tests below need a non-default rule). */
function putSetting(db, workspaceId, key, value) {
  db.prepare(
    "INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-07-01T00:00:00.000Z', 'test') ON CONFLICT (workspace_id, key) DO UPDATE SET value_json = excluded.value_json",
  ).run(workspaceId, key, JSON.stringify(value));
}

/**
 * D237 / A40: every kind of per-bill refusal the A18 run makes is a line in `notDrafted` with its reason, the
 * other bill is still drafted (never an abort of every run), and `create_payment_batch` refuses the very bill
 * the plan left out, with A18's own error: the plan asked the run's own rule, so the two agree bill for bill.
 */
const PER_BILL_REFUSALS = [
  {
    reason: 'bill_on_hold',
    a18: 'bill_on_hold',
    edit: (db, w) => db.prepare("UPDATE vendor_bill SET hold_reason = 'Reklamation' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.plainBillId),
  },
  {
    reason: 'direct_debit_supplier',
    a18: 'direct_debit_supplier',
    edit: (db, w) => db.prepare('UPDATE creditor_bank_profile SET direct_debit = 1 WHERE workspace_id = ? AND contact_id = ?').run(w.workspaceId, w.plainVendor),
  },
  {
    reason: 'vendor_on_hold',
    a18: 'vendor_on_hold',
    edit: (db, w) => {
      putSetting(db, w.workspaceId, 'creditor_payments.vendor_hold', 'honor');
      return db.prepare("UPDATE creditor_bank_profile SET payment_hold_reason = 'Streit' WHERE workspace_id = ? AND contact_id = ?").run(w.workspaceId, w.plainVendor);
    },
  },
  {
    reason: 'iban_change_pending',
    a18: 'iban_change_pending',
    edit: (db, w) => db.prepare("UPDATE creditor_bank_profile SET pending_iban = 'CH5604835012345678009' WHERE workspace_id = ? AND contact_id = ?").run(w.workspaceId, w.plainVendor),
  },
  {
    reason: 'iban_unconfirmed',
    a18: 'iban_unconfirmed',
    edit: (db, w) => db.prepare('UPDATE creditor_bank_profile SET confirmed = 0 WHERE workspace_id = ? AND contact_id = ?').run(w.workspaceId, w.plainVendor),
  },
  {
    reason: 'creditor_name_missing',
    a18: 'creditor_name_missing',
    edit: (db, w) => db.prepare("UPDATE contact SET name = '   ' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.plainVendor),
  },
  {
    // Over 70 characters: refused whatever creditor_payments.text_outside_charset says (the default replaces).
    reason: 'text_too_long',
    a18: 'text_outside_charset',
    edit: (db, w) => db.prepare('UPDATE contact SET name = ? WHERE workspace_id = ? AND id = ?').run('Server Hosting AG '.padEnd(71, 'x'), w.workspaceId, w.plainVendor),
  },
  {
    reason: 'text_outside_charset',
    a18: 'text_outside_charset',
    edit: (db, w) => {
      putSetting(db, w.workspaceId, 'creditor_payments.text_outside_charset', 'refuse');
      return db.prepare('UPDATE contact SET name = ? WHERE workspace_id = ? AND id = ?').run('Server Hosting AG ✓', w.workspaceId, w.plainVendor);
    },
  },
  {
    // The Ustrd message (the invoice number beside no structured reference) under the same rule.
    reason: 'text_outside_charset',
    a18: 'text_outside_charset',
    label: 'message',
    edit: (db, w) => {
      putSetting(db, w.workspaceId, 'creditor_payments.text_outside_charset', 'refuse');
      return db.prepare('UPDATE vendor_bill SET vendor_reference = ? WHERE workspace_id = ? AND id = ?').run('RE-✓-17', w.workspaceId, w.plainBillId);
    },
  },
  {
    // A country that is not two capital letters (ISO 3166-1).
    reason: 'invalid_creditor_address',
    a18: 'invalid_input',
    edit: (db, w) => db.prepare("UPDATE contact SET address_city = 'Zürich', address_country = 'CHE' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, w.plainVendor),
  },
  {
    // A town longer than TwnNm's 35 characters is the address's, not the name's.
    reason: 'invalid_creditor_address',
    a18: 'text_outside_charset',
    label: 'town too long',
    edit: (db, w) => db.prepare("UPDATE contact SET address_city = ?, address_country = 'CH' WHERE workspace_id = ? AND id = ?").run('Z'.repeat(36), w.workspaceId, w.plainVendor),
  },
  {
    // D236 (ek-use-pay-gate): a bill linked to an order it differs from, under purchasing.match_pay_gate = hold.
    reason: 'match_variance_held',
    a18: 'match_variance_held',
    edit: (db, w) => {
      const studio = (name, input) => {
        const r = getAction(name).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, ...input });
        assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
        return r;
      };
      const item = studio('create_item', { name: 'Serverstunde', defaultUnitPriceMinor: 1000, idempotencyKey: 'mh-i' }).item.id;
      const location = studio('stock_location_upsert', { name: 'Lager', idempotencyKey: 'mh-l' }).location.id;
      const po = studio('po_upsert', { supplierContactId: w.plainVendor, lines: [{ itemId: item, qty: 10, unitPriceRappen: 1000 }], idempotencyKey: 'mh-po' });
      studio('po_send', { poId: po.poId, idempotencyKey: 'mh-send' });
      const lineId = studio('po_get', { poId: po.poId }).lines[0].id;
      studio('receipt_record', { poId: po.poId, locationId: location, lines: [{ poLineId: lineId, qty: 10 }], idempotencyKey: 'mh-r' });
      putSetting(db, w.workspaceId, 'purchasing.match_pay_gate', 'hold');
      return db
        .prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, source, created_by, created_at) VALUES (?, ?, ?, '[]', 'draft_from_po', 'studio', '2026-07-06')")
        .run(w.workspaceId, w.plainBillId, po.poId);
    },
  },
];

for (const kind of PER_BILL_REFUSALS) {
  test(`drafting leaves a bill the run refuses (${kind.reason}${kind.label ? `, ${kind.label}` : ''}) in notDrafted and drafts the rest; the run refuses that very bill`, () => {
    const key = `pbr-${kind.reason}-${kind.label ?? 'x'}`.replace(/\W/g, '-');
    const w = world(undefined, 'Beispiel GmbH', key);
    const db = w.deps.store.db;
    w.plainVendor = db.prepare('SELECT contact_id AS id FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(w.workspaceId, w.plainBillId).id;
    // A second supplier the run takes, so a refused line must leave the rest drafted, not abort every run.
    const otherVendor = w.call('create_contact', { partyRole: 'vendor', name: 'Reinigung Muster AG', idempotencyKey: `${key}-v4` }).contact.id;
    const other = w.call('record_expense', {
      vendorId: otherVendor,
      billDate: '2026-07-06',
      dueDate: '2026-08-05',
      amountMinor: 100_000,
      amountIsGross: true,
      currency: 'CHF',
      taxCode: 'VST-M',
      expenseAccountId: w.accId('6500'),
      vendorReference: 'RE-other',
      idempotencyKey: `${key}-other`,
    });
    assert.equal(other.ok, true, JSON.stringify(other));
    getAction('set_creditor_bank_profile').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, vendorId: otherVendor, iban: IBAN, idempotencyKey: `${key}-cbp-other` });

    const changed = kind.edit(db, w);
    assert.equal(changed.changes, 1, 'the edit reached its row');
    const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: `${key}-plan` });
    assert.equal(p.ok, true, JSON.stringify(p));
    const d = w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: `${key}-draft` });
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.notDrafted.find((n) => n.vendorBillId === w.plainBillId)?.reason, kind.reason, JSON.stringify(d.notDrafted));
    const drafted = d.batches.flatMap((b) => b.itemIds);
    assert.ok(drafted.includes(other.vendorBillId), JSON.stringify(d.batches));
    assert.ok(!drafted.includes(w.plainBillId), JSON.stringify(d.batches));
    // The run's own answer for that bill: refused, with A18's own error.
    const run = w.call('create_payment_batch', { bankAccountId: w.bankAccountId, itemIds: [w.plainBillId], executionDate: '2026-08-03', idempotencyKey: `${key}-run` });
    assert.equal(run.ok, false, JSON.stringify(run));
    assert.equal(run.error, kind.a18, JSON.stringify(run));
  });
}

for (const rule of ['refuse', 'next_banking_day']) {
  test(`under creditor_payments.date_per_bill = on (non_banking_day = ${rule}) every item keeps the plan's date: a bill due on a Saturday never aborts the draft nor pays late (critic F1, F2)`, () => {
    const key = `dpb-${rule}`.replace(/\W/g, '-');
    const w = world(undefined, 'Beispiel GmbH', key);
    const db = w.deps.store.db;
    const v = w.call('create_contact', { partyRole: 'vendor', name: 'Reinigung Muster AG', idempotencyKey: `${key}-v4` }).contact.id;
    const sat = w.call('record_expense', {
      vendorId: v,
      billDate: '2026-07-09',
      dueDate: '2026-08-08', // a Saturday
      amountMinor: 100_000,
      amountIsGross: true,
      currency: 'CHF',
      taxCode: 'VST-M',
      expenseAccountId: w.accId('6500'),
      vendorReference: 'RE-sat',
      idempotencyKey: `${key}-sat`,
    });
    assert.equal(sat.ok, true, JSON.stringify(sat));
    getAction('set_creditor_bank_profile').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, vendorId: v, iban: IBAN, idempotencyKey: `${key}-cbp` });
    putSetting(db, w.workspaceId, 'creditor_payments.date_per_bill', 'on');
    putSetting(db, w.workspaceId, 'creditor_payments.non_banking_day', rule);
    const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: `${key}-plan` });
    assert.equal(p.ok, true, JSON.stringify(p));
    const satLine = p.plan.lines.find((l) => l.vendorBillId === sat.vendorBillId);
    assert.equal(satLine?.action, 'pay', JSON.stringify(satLine));
    assert.ok(satLine.payDate < '2026-08-08', 'the plan pays before the due date');
    const d = w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: `${key}-draft` });
    assert.equal(d.ok, true, JSON.stringify(d));
    const drafted = d.batches.flatMap((b) => b.itemIds);
    assert.ok(drafted.includes(sat.vendorBillId) && drafted.includes(w.plainBillId), JSON.stringify(d.batches));
    // Every item pays on its run's date, the plan's own: never the due date, never a day later.
    const items = db
      .prepare('SELECT i.vendor_bill_id, i.execution_date AS item, b.execution_date AS run FROM payment_batch_item i JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id WHERE i.workspace_id = ?')
      .all(w.workspaceId);
    assert.equal(items.length, 2, JSON.stringify(items));
    for (const it of items) assert.ok(it.item === null || it.item === it.run, JSON.stringify(items));
    assert.equal(items.find((it) => it.vendor_bill_id === sat.vendorBillId).run, satLine.payDate);
  });
}

test('the plan asks the run\'s own per-bill rule, never a copy: a18Refusal calls billRunRefusal, the run builds its items with payeeOfBill', () => {
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const bodyOf = (src, header) => {
    const at = src.indexOf(header);
    assert.ok(at >= 0, `${header} not found`);
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', at)); i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`${header} has no end`);
  };
  const plan = strip(readFileSync(join(ROOT, 'src/core/liquidity/plan.ts'), 'utf8'));
  const a18 = bodyOf(plan, 'function a18Refusal(');
  assert.match(a18, /\bbillRunRefusal\(ctx, bill\.id\)/, 'a18Refusal asks the run\'s own rule');
  // No rule of the run copied back in: no profile read, no reference rule, no currency set, no live-run lookup.
  assert.doesNotMatch(a18, /creditor_bank_profile|is_qr_iban|billReferenceRefusal|classifyBillReference|BATCHABLE|liveBatchOfBill|matchHoldRefusal|getSetting|prepare\(/, a18);
  assert.doesNotMatch(plan, /A18_BATCHABLE_CURRENCIES/, 'the copied currency set is gone');

  const pain = strip(readFileSync(join(ROOT, 'src/core/banking/pain001.ts'), 'utf8'));
  const prepare = bodyOf(pain, 'function prepareBatchItems(');
  assert.match(prepare, /\bpayeeOfBill\(ctx, billId, bill\b/, 'the run builds its items with the shared rule');
  assert.match(prepare, /\bopenBillOf\(ctx, billId\)/);
  // The per-bill rules live in payeeOfBill alone, not again in prepareBatchItems.
  assert.doesNotMatch(prepare, /creditor_name_missing|needs_creditor_iban|payBlock\(|matchHoldRefusal|billReferenceRefusal|paymentText\(|creditorAddressOf\(|liveRunOfBill\(/, 'no per-bill rule left beside payeeOfBill');
  const exported = bodyOf(pain, 'export function billRunRefusal(');
  assert.match(exported, /\bopenBillOf\(ctx, billId\)/);
  assert.match(exported, /\bpayeeOfBill\(ctx, billId, open\.bill\)/);
});

test('every reason the run refuses one bill for is a reason a line is not drafted (§H-ENUM)', async () => {
  const { BILL_RUN_REFUSALS } = await import('../../dist/core/banking/pain001.js');
  const { NOT_DRAFTED_REASONS } = await import('../../dist/core/liquidity/index.js');
  for (const code of BILL_RUN_REFUSALS) assert.ok(NOT_DRAFTED_REASONS.includes(code), code);
});

test('drafting: one A18 draft run per date, a bill without an IBAN named, nothing posted', () => {
  const w = world();
  const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan' });
  const entriesBefore = count(w.deps, 'journal_entry', w.workspaceId);
  const d = w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: 'draft-1' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.status, 'drafted');
  assert.equal(d.batches.length, 1);
  assert.equal(d.batches[0].executionDate, lastExecutionFor('2026-08-05', 1));
  assert.equal(d.batches[0].totalMinor, 500_000);
  assert.deepEqual(d.notDrafted, [{ vendorBillId: w.skontoBillId, payDate: '2026-07-23', reason: 'needs_creditor_iban' }]);
  const batch = w.call('get_payment_batch', { batchId: d.batches[0].batchId });
  assert.equal(batch.batch.status, 'draft');
  assert.equal(batch.batch.items[0].vendorBillId, w.plainBillId);
  assert.equal(count(w.deps, 'journal_entry', w.workspaceId), entriesBefore);
  // The line carries its run; the plan is drafted.
  const got = w.call('liquidity_plan_get', { planId: p.planId }).plan;
  assert.equal(got.status, 'drafted');
  assert.equal(got.lines.find((l) => l.vendorBillId === w.plainBillId).batchId, d.batches[0].batchId);
  // Replay under the same key: the same answer, no second run. Another key: already_drafted.
  assert.deepEqual(w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: 'draft-1' }), d);
  assert.equal(
    w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: 'draft-2' }).error,
    'already_drafted',
  );
  assert.equal(count(w.deps, 'payment_batch', w.workspaceId), 1);
});

test('drafting refuses a stale proposal, a foreign-currency account and an unknown plan', () => {
  const w = world();
  const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan' });
  const eur = w.call('create_bank_account', {
    name: 'EUR Konto',
    iban: 'CH56 0483 5012 3456 7800 9',
    currency: 'EUR',
    ledgerAccountId: w.accId('1020'),
    idempotencyKey: 'eur-bank',
  });
  assert.equal(eur.ok, true, JSON.stringify(eur));
  assert.equal(
    w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: eur.bankAccountId, idempotencyKey: 'd-eur' }).error,
    'currency_mismatch',
  );
  assert.equal(w.call('liquidity_plan_draft_batches', { planId: 'pplan_nope', bankAccountId: w.bankAccountId, idempotencyKey: 'd0' }).error, 'not_found');
  // The books move: a new bill. The proposal no longer answers today's books.
  w.call('record_expense', {
    vendorId: w.deps.store.db.prepare("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Server Hosting AG'").get(w.workspaceId).id,
    billDate: '2026-07-15',
    dueDate: '2026-08-14',
    amountMinor: 20_000,
    amountIsGross: true,
    taxCode: 'VST-M',
    expenseAccountId: w.accId('6500'),
    idempotencyKey: 'late-bill',
  });
  const stale = w.call('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: w.bankAccountId, idempotencyKey: 'd1' });
  assert.equal(stale.error, 'stale_plan');
  assert.equal(count(w.deps, 'payment_batch', w.workspaceId), 0);
  // A refusal is never memoised: after re-proposing, the new plan drafts.
  const fresh = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan-2' });
  assert.equal(w.call('liquidity_plan_draft_batches', { planId: fresh.planId, bankAccountId: w.bankAccountId, idempotencyKey: 'd2' }).ok, true);
});

test('a proposal is append-only: its economics cannot be edited or deleted', () => {
  const w = world();
  const p = w.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan' });
  const db = w.deps.store.db;
  assert.throws(() => db.prepare('UPDATE payment_plan SET objective_minor = 0 WHERE id = ?').run(p.planId), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM payment_plan WHERE id = ?').run(p.planId), /append-only/);
  assert.throws(() => db.prepare('UPDATE payment_plan_line SET pay_date = NULL WHERE plan_id = ?').run(p.planId), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM payment_plan_line WHERE plan_id = ?').run(p.planId), /append-only/);
});

test('§H-TENANT: another workspace sees none of it', () => {
  const deps = freshDeps();
  const a = world(deps, 'A GmbH', 'wsA');
  const p = a.call('liquidity_plan_propose', { floorMinor: 1_000_000, idempotencyKey: 'plan' });
  const { workspaceId: b } = mintWorkspace(deps, 'B GmbH', 'wsB');
  const callB = bind(deps, b);
  assert.equal(callB('liquidity_plan_get', { planId: p.planId }).error, 'not_found');
  assert.equal(callB('liquidity_plan_list', {}).total, 0);
  assert.equal(callB('liquidity_skonto_list', {}).total, 0);
  assert.equal(callB('liquidity_flow_list', {}).total, 0);
  assert.equal(callB('liquidity_forecast', {}).error, 'needs_bank_account');
  assert.equal(
    callB('liquidity_plan_draft_batches', { planId: p.planId, bankAccountId: a.bankAccountId, idempotencyKey: 'steal' }).error,
    'not_found',
  );
  assert.equal(callB('liquidity_forecast', { planId: p.planId }).error, 'needs_bank_account');
});

test('structurally: the module imports no poster, no payment verb and no network', () => {
  const dir = join(ROOT, 'src/core/liquidity');
  for (const file of readdirSync(dir)) {
    const src = readFileSync(join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\bpostEntry\b|\brecordPayment\b|\ballocatePayment\b|\bmarkBatchPaid\b|\bgeneratePain001\b/, file);
    assert.doesNotMatch(src, /node:(net|http|https|dgram|tls|child_process)|\bfetch\(/, file);
  }
});
