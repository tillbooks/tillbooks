/**
 * D172 (26.12.2026): `allocate_payment` respects a hold, as `record_payment` does (`bill-hold-stops.test.mjs`).
 *
 * Assigning parked money (a supplier's Guthaben) to a bill settles the bill like a payment, so:
 *  - a held bill (its own hold, papers the supplier owes, a hold on the supplier) is refused with the same words
 *    (`bill_on_hold`, `vendor_on_hold`) under BOTH values of `bills.hold_stops`, and nothing is written;
 *  - `preview_payment` with `paymentId` names the hold first;
 *  - `overrideHold` with its reason assigns this one case for a caller who may lift that hold, recorded once;
 *  - the question is asked under the write lock (two connections);
 *  - an agent hears the hold before its call becomes a proposal;
 *  - the core `allocatePayment`, which books beside the verb, is not asked.
 *
 * Fixtures are synthetic by construction: every name and figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setup, addVendor, billInput, billCounts, secondWorkspace } from './support.mjs';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { recordExpense, getVendorBill, listVendorBills, setVendorBillHold, setVendorPaper, getVendorBillHistory } from '../../dist/core/purchase/index.js';
import { recordPayment, listPayments, allocatePayment, allocatePaymentAsked, allocationProposalWarnings, previewPayment, getPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setCreditorBankProfile, setCreditorPaymentOptions } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';

const IBAN = 'CH93 0076 2011 6238 5295 7';
const PARKED = 50000;
const PART = 40000;
const OVER = { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' };

/** A supplier with one posted bill (108100 open) and 500.00 paid to them on account, parked. */
const world = (held = true, location = undefined) => {
  const t = setup(location === undefined ? {} : { location });
  const vendor = addVendor(t.ctx, 'Erfundene Schreinerei AG', 'v-alloc');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'ES-3107', idempotencyKey: 'alloc-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const parked = recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-08', currency: 'CHF', amountMinor: PARKED, bankAccountId: t.bankId, counterpartyId: vendor, counterpartyKind: 'supplier', intent: PAYMENT_INTENTS.record, idempotencyKey: 'alloc-parked' });
  assert.equal(parked.ok, true, JSON.stringify(parked));
  assert.equal(parked.onAccountMinor, PARKED, 'the fixture really parks the money');
  if (held) {
    const hold = setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: true, reason: 'Lieferung fehlt', idempotencyKey: 'alloc-hold' });
    assert.equal(hold.ok, true, JSON.stringify(hold));
  }
  return { t, vendor, billId: bill.vendorBillId, paymentId: parked.paymentId };
};

const assign = (w, key, extra = {}, amountMinor = PART) => ({
  paymentId: w.paymentId,
  allocations: [{ documentId: w.billId, targetKind: 'vendor_bill', amountMinor }],
  intent: PAYMENT_INTENTS.allocate,
  idempotencyKey: key,
  ...extra,
});
/** What `preview_payment` takes to show an assignment: the parked payment's own money and the bill it would settle. */
const shown = (w, extra = {}, amountMinor = PART) => ({
  direction: 'outgoing',
  date: '2026-07-08',
  currency: 'CHF',
  amountMinor: PARKED,
  bankAccountId: w.t.bankId,
  counterpartyId: w.vendor,
  counterpartyKind: 'supplier',
  paymentId: w.paymentId,
  allocations: [{ documentId: w.billId, targetKind: 'vendor_bill', amountMinor }],
  ...extra,
});
const open = (t, billId) => getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.openMinor;
const parkedLeft = (w) => getPayment(w.t.ctx, { paymentId: w.paymentId }).payment.onAccountMinor;
const overrides = (t, billId) => t.deps.store.db.prepare('SELECT * FROM vendor_bill_hold_override WHERE workspace_id = ? AND vendor_bill_id = ?').all(t.workspaceId, billId);
const allocationRows = (t) => t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM payment_allocation WHERE workspace_id = ?').get(t.workspaceId).n;
const counts = (t) => ({ ...billCounts(t.deps.store, t.workspaceId), allocations: allocationRows(t) });
const without = (t, right) => ({ ...t.ctx, capabilities: { assert: (c) => (c === right ? { ok: false, error: 'permission_denied', capability: c } : t.ctx.capabilities.assert(c)) } });
const tied = (t) => assert.equal(listVendorBills(t.ctx, {}).reconciled, true, '2000 and the open list drifted');

test('parked money is not assigned to a held bill: the payment\'s word, the reason, and nothing written', () => {
  const w = world();
  const { t, billId } = w;
  const before = counts(t);

  const preview = previewPayment(t.ctx, shown(w));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.error?.code, 'bill_on_hold', 'the preview of an assignment shows the refusal before the press');
  assert.equal(preview.error.holdReason, 'Lieferung fehlt');

  const refused = allocatePaymentAsked(t.ctx, assign(w, 'a-1'));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'bill_on_hold');
  assert.equal(refused.vendorBillId, billId);
  assert.equal(refused.holdReason, 'Lieferung fehlt');
  assert.equal(refused.field, 'allocations[0]');
  assert.deepEqual(refused.override, { field: 'overrideHold', reasonField: 'overrideHoldReason', needs: 'pay' });
  assert.equal(open(t, billId), 108100);
  assert.equal(parkedLeft(w), PARKED);
  assert.deepEqual(counts(t), before, 'a refusal writes no row anywhere');
  assert.deepEqual(overrides(t, billId), []);

  // Released, the same request assigns: the refusal was not remembered under the key.
  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: billId, hold: false, idempotencyKey: 'a-release' }).ok, true);
  assert.equal(previewPayment(t.ctx, shown(w)).error ?? null, null);
  const done = allocatePaymentAsked(t.ctx, assign(w, 'a-1'));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(open(t, billId), 108100 - PART);
  assert.equal(parkedLeft(w), PARKED - PART);
  tied(t);
});

test('assigning parked money is a payment, not a set-off: both values of bills.hold_stops refuse it', () => {
  for (const value of ['payment_and_set_off', 'payment']) {
    const w = world();
    assert.equal(settingsSet(w.t.ctx, { key: 'bills.hold_stops', value, idempotencyKey: `hs-${value}` }).ok, true);
    const before = counts(w.t);
    const refused = allocatePaymentAsked(w.t.ctx, assign(w, 'hs-1'));
    assert.equal(refused.error, 'bill_on_hold', `${value}: ${JSON.stringify(refused)}`);
    assert.equal(refused.setting, undefined, 'the setting does not decide a payment, so the refusal does not name it');
    assert.equal(previewPayment(w.t.ctx, shown(w)).error?.code, 'bill_on_hold', value);
    assert.equal(open(w.t, w.billId), 108100, value);
    // The refusal is audited as nothing: only the settings write moved the counts.
    assert.deepEqual(counts(w.t), before, value);
  }
});

test('both doors refuse alike, and both take the override', () => {
  for (const door of ['rest', 'mcp']) {
    const w = world();
    const { t, billId } = w;
    const call = (action, input) =>
      door === 'rest' ? handleRest(action, { workspaceId: t.workspaceId, ...input }, t.deps).body : JSON.parse(callTool(t.deps, action, { workspaceId: t.workspaceId, ...input }).content[0].text);
    const refused = call('allocate_payment', assign(w, `${door}-1`));
    assert.equal(refused.ok, false, `${door}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error, 'bill_on_hold', door);
    assert.equal(open(t, billId), 108100, door);
    assert.equal(call('preview_payment', shown(w)).error?.code, 'bill_on_hold', door);
    const passed = call('allocate_payment', assign(w, `${door}-2`, OVER));
    assert.equal(passed.ok, true, `${door}: ${JSON.stringify(passed)}`);
    assert.equal(open(t, billId), 108100 - PART, door);
    assert.equal(overrides(t, billId).length, 1, door);
  }
});

test('the override: one case, with a reason, from a person who may pay, kept with the bill and assigned once', () => {
  const w = world();
  const { t, billId } = w;

  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_reason', value: 'typed', idempotencyKey: 'asks-why' }).ok, true);
  const noReason = allocatePaymentAsked(t.ctx, assign(w, 'o-1', { overrideHold: true }));
  assert.equal(noReason.error, 'needs_reason');
  assert.equal(noReason.field, 'overrideHoldReason');
  assert.equal(allocatePaymentAsked(t.ctx, assign(w, 'o-1', { overrideHold: true, overrideHoldReason: '   ' })).error, 'needs_reason');
  assert.equal(allocatePaymentAsked(t.ctx, assign(w, 'o-1', { overrideHold: true, overrideHoldReason: '\u200b \u200d' })).error, 'needs_reason', 'characters nobody sees are no reason');
  const endless = allocatePaymentAsked(t.ctx, assign(w, 'o-1', { overrideHold: true, overrideHoldReason: 'x'.repeat(501) }));
  assert.equal(endless.error, 'invalid_input');
  assert.equal(endless.field, 'overrideHoldReason');
  const noRight = allocatePaymentAsked(without(t, 'pay'), assign(w, 'o-1', OVER));
  assert.equal(noRight.ok, false);
  assert.equal(noRight.capability, 'pay', 'who may not lift a hold may not assign past one');
  assert.equal(allocatePaymentAsked(t.ctx, assign(w, 'o-1', { overrideHold: 'yes', overrideHoldReason: 'Mit dem Lieferanten geklärt' })).error, 'bill_on_hold', 'only true is an override');
  assert.equal(open(t, billId), 108100);
  assert.equal(parkedLeft(w), PARKED);
  assert.deepEqual(overrides(t, billId), []);

  const seen = previewPayment(t.ctx, shown(w, OVER));
  assert.equal(seen.error ?? null, null, JSON.stringify(seen.error));
  assert.deepEqual(seen.holdOverridden, [{ vendorBillId: billId, code: 'bill_on_hold', holdReason: 'Lieferung fehlt' }]);

  const done = allocatePaymentAsked(t.ctx, assign(w, 'o-2', { overrideHold: true, overrideHoldReason: ' Mit dem Lieferanten geklärt ' }));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(open(t, billId), 108100 - PART);
  const kept = overrides(t, billId);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].payment_id, w.paymentId, 'the record names the parked payment that settled the bill');
  assert.equal(kept[0].hold_code, 'bill_on_hold');
  assert.equal(kept[0].hold_reason, 'Lieferung fehlt');
  assert.equal(kept[0].reason, 'Mit dem Lieferanten geklärt');
  assert.equal(kept[0].actor, 'user_1');
  assert.equal(getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.holdReason, 'Lieferung fehlt', 'the hold itself stays');
  const audits = () => t.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'paid_despite_hold'").get(t.workspaceId, billId).n;
  assert.equal(audits(), 1);

  // The same press again: the same answer, no second row of anything.
  const after = counts(t);
  const replay = allocatePaymentAsked(t.ctx, assign(w, 'o-2', OVER));
  assert.deepEqual(replay, done);
  assert.deepEqual(counts(t), after);
  assert.equal(overrides(t, billId).length, 1);
  assert.equal(audits(), 1);
  assert.equal(open(t, billId), 108100 - PART);
  // A replay answers from the store also after the hold is gone and without the override.
  assert.deepEqual(allocatePaymentAsked(t.ctx, assign(w, 'o-2')), done);
  tied(t);

  const history = getVendorBillHistory(t.ctx, { vendorBillId: billId });
  const event = (history.events ?? history.history).find((e) => e.kind === 'paid_despite_hold');
  assert.equal(event.label, 'trotz Sperre bezahlt');
  assert.deepEqual(event.detail, { paymentId: w.paymentId, hold: 'bill_on_hold', holdReason: 'Lieferung fehlt', reason: 'Mit dem Lieferanten geklärt' });

  assert.throws(() => t.deps.store.db.prepare('UPDATE vendor_bill_hold_override SET reason = ? WHERE id = ?').run('anders', kept[0].id), /vendor_bill_hold_override_immutable/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM vendor_bill_hold_override WHERE id = ?').run(kept[0].id), /vendor_bill_hold_override_immutable/);
});

test('an override whose assignment is refused leaves no record of an override', () => {
  const w = world();
  const tooMuch = allocatePaymentAsked(w.t.ctx, assign(w, 'big-1', OVER, PARKED + 100));
  assert.equal(tooMuch.ok, false, JSON.stringify(tooMuch));
  assert.notEqual(tooMuch.error, 'bill_on_hold');
  assert.deepEqual(overrides(w.t, w.billId), []);
  assert.equal(open(w.t, w.billId), 108100);
  assert.equal(parkedLeft(w), PARKED);
});

test('an override on a bill that is not held changes nothing and records nothing', () => {
  const w = world(false);
  const done = allocatePaymentAsked(w.t.ctx, assign(w, 'free-1', { overrideHold: true, overrideHoldReason: 'Vorsorglich' }));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(overrides(w.t, w.billId), []);
  assert.equal(open(w.t, w.billId), 108100 - PART);
});

test('a hold on the supplier counts where the book honours it, and is passed only by who may lift it', () => {
  const w = world(false);
  const { t, vendor, billId } = w;
  assert.equal(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: IBAN, idempotencyKey: 'cbp-a' }).ok, true);
  assert.equal(setCreditorPaymentOptions(t.ctx, { vendorId: vendor, paymentHold: 'Streit um die Lieferung', idempotencyKey: 'opt-a' }).ok, true);

  const refused = allocatePaymentAsked(t.ctx, assign(w, 'vh-1'));
  assert.equal(refused.error, 'vendor_on_hold', JSON.stringify(refused));
  assert.equal(refused.holdReason, 'Streit um die Lieferung');
  assert.equal(previewPayment(t.ctx, shown(w)).error?.code, 'vendor_on_hold');
  const noMaster = allocatePaymentAsked(without(t, 'manage_master_data'), assign(w, 'vh-1', OVER));
  assert.equal(noMaster.ok, false);
  assert.equal(noMaster.capability, 'manage_master_data');
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(overrides(t, billId), []);

  const done = allocatePaymentAsked(t.ctx, assign(w, 'vh-2', OVER, 10000));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(overrides(t, billId)[0].hold_code, 'vendor_on_hold');

  assert.equal(settingsSet(t.ctx, { key: 'creditor_payments.vendor_hold', value: 'off', idempotencyKey: 'vh-off' }).ok, true);
  const free = allocatePaymentAsked(t.ctx, assign(w, 'vh-3', {}, 10000));
  assert.equal(free.ok, true, 'a book that does not honour supplier holds assigns as before');
  assert.equal(overrides(t, billId).length, 1);
});

test('papers the supplier owes hold the bill against an assignment too', () => {
  const w = world(false);
  const { t, vendor, billId } = w;
  assert.equal(settingsSet(t.ctx, { key: 'creditor_payments.vendor_papers', value: 'hold', idempotencyKey: 'vp-hold' }).ok, true);
  assert.equal(setVendorPaper(t.ctx, { vendorId: vendor, name: 'Versicherungsnachweis', idempotencyKey: 'vp-1' }).ok, true);
  assert.equal(getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.heldByPapers, true, 'the fixture really holds by papers');
  const refused = allocatePaymentAsked(t.ctx, assign(w, 'papers-1'));
  assert.equal(refused.error, 'bill_on_hold', JSON.stringify(refused));
  assert.equal(refused.heldByPapers, true);
  assert.equal(open(t, billId), 108100);
  const done = allocatePaymentAsked(t.ctx, assign(w, 'papers-2', OVER));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(overrides(t, billId).length, 1);
});

/** A book on a file with a second connection on it, and a way to act on that one the moment the first opens its next transaction. */
function twoConnections(held) {
  const dir = mkdtempSync(join(tmpdir(), 'till-alloc-hold-race-'));
  const location = join(dir, 'book.db');
  const w = world(held, location);
  const storeB = new SqliteStore({ location, clock: w.t.clock });
  const other = makeContext(storeB, { workspaceId: w.t.workspaceId, actor: 'user_2', clock: w.t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: w.t.workspaceId, ids: systemIdGen }) });
  const meanwhile = (interloper) => {
    const orig = w.t.store.tx.bind(w.t.store);
    let armed = true;
    w.t.store.tx = (fn) => {
      if (armed) {
        armed = false;
        interloper();
      }
      return orig(fn);
    };
    return () => {
      w.t.store.tx = orig;
    };
  };
  const close = () => {
    w.t.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { ...w, other, meanwhile, close };
}

test('a hold another connection sets between the look and the write counts: the assignment is asked under the lock', () => {
  const w = twoConnections(false);
  try {
    const { t, billId } = w;
    let ran = false;
    const restore = w.meanwhile(() => {
      ran = true;
      const hold = setVendorBillHold(w.other, { vendorBillId: billId, hold: true, reason: 'Streit um die Lieferung', idempotencyKey: 'race-hold' });
      assert.equal(hold.ok, true, JSON.stringify(hold));
    });
    const res = allocatePaymentAsked(t.ctx, assign(w, 'race-assign'));
    restore();
    assert.equal(ran, true, 'the other connection really acted before the write transaction');
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'bill_on_hold');
    assert.equal(open(t, billId), 108100);
    assert.equal(parkedLeft(w), PARKED);
    assert.deepEqual(overrides(t, billId), []);
  } finally {
    w.close();
  }
});

test('what assigns beside the verb is not asked: the core assignment still settles a held bill and records no override', () => {
  const w = world();
  const done = allocatePayment(w.t.ctx, assign(w, 'core-1'));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(open(w.t, w.billId), 108100 - PART);
  assert.deepEqual(overrides(w.t, w.billId), []);
});

test('the preview and the write name the hold first, also when the amount is too much', () => {
  const w = world();
  assert.equal(previewPayment(w.t.ctx, shown(w, {}, PARKED + 100)).error?.code, 'bill_on_hold');
  assert.equal(allocatePaymentAsked(w.t.ctx, assign(w, 'first-1', {}, PARKED + 100)).error, 'bill_on_hold');
});

test('the checks of the door stay in front of the hold: intent, key, an unknown payment', () => {
  const w = world();
  assert.equal(allocatePaymentAsked(w.t.ctx, { ...assign(w, 'door-1'), intent: PAYMENT_INTENTS.record }).error, allocatePayment(w.t.ctx, { ...assign(w, 'door-1'), intent: PAYMENT_INTENTS.record }).error);
  assert.equal(allocatePaymentAsked(w.t.ctx, { ...assign(w, 'door-1'), idempotencyKey: undefined }).error, 'invalid_input');
  const unknown = allocatePaymentAsked(w.t.ctx, { ...assign(w, 'door-2'), paymentId: 'pay_nobody' });
  assert.equal(unknown.error, 'not_found');
  assert.equal(allocatePaymentAsked(without(w.t, 'post'), assign(w, 'door-3', OVER)).capability, 'post');
});

test('an agent hears the hold before its call becomes a proposal; with the override a person decides and it is recorded once', () => {
  const w = world();
  const { t, billId } = w;
  const agent = { ...t.deps, actor: 'agent' };
  const send = (key, over = {}) => handleRest('allocate_payment', { workspaceId: t.workspaceId, ...assign(w, key, over) }, agent).body;
  const actions = () => t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const refused = send('ag-1');
  assert.equal(refused.error, 'bill_on_hold', JSON.stringify(refused));
  assert.equal(actions(), 0, 'no proposal nobody could approve');
  const drafted = send('ag-1', OVER);
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(open(t, billId), 108100, 'a proposal assigns nothing');
  assert.deepEqual(allocationProposalWarnings(t.ctx, assign(w, 'ag-1', OVER)), [
    { code: 'pays_despite_hold', vendorBillId: billId, hold: 'bill_on_hold', holdReason: 'Lieferung fehlt', reason: 'Mit dem Lieferanten geklärt' },
  ]);
  assert.deepEqual(allocationProposalWarnings(t.ctx, assign(w, 'ag-1')), []);
  // The list the person approves from says it too.
  const listed = getAction('list_drafted_actions').run(t.deps, { workspaceId: t.workspaceId });
  const waiting = listed.actions.find((x) => x.actionId === drafted.actionId);
  assert.deepEqual(waiting.warnings?.map((x) => [x.code, x.vendorBillId, x.reason]), [['pays_despite_hold', billId, 'Mit dem Lieferanten geklärt']], JSON.stringify(waiting));
  const approve = () => getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId });
  assert.equal(approve().ok, true);
  assert.equal(open(t, billId), 108100 - PART);
  assert.equal(overrides(t, billId).length, 1);
  approve();
  assert.equal(overrides(t, billId).length, 1, 'approved twice, recorded once');
  assert.equal(open(t, billId), 108100 - PART, 'and assigned once');
});

test('a proposal filed on a free bill that is held afterwards is refused when it is approved', () => {
  const w = world(false);
  const { t, billId } = w;
  const drafted = handleRest('allocate_payment', { workspaceId: t.workspaceId, ...assign(w, 'ag-2') }, { ...t.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: billId, hold: true, reason: 'Lieferung fehlt', idempotencyKey: 'late-hold' }).ok, true);
  const approved = getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId });
  assert.match(JSON.stringify(approved), /bill_on_hold/);
  assert.equal(open(t, billId), 108100);
  assert.equal(parkedLeft(w), PARKED);
  assert.deepEqual(overrides(t, billId), []);
});

test('workspace scope: a neighbour\'s hold is not this book\'s, a neighbour cannot assign this book\'s money, and the record stays here', () => {
  const w = world(false);
  const { t, vendor, billId } = w;
  const other = secondWorkspace(t);
  // The neighbour's row names this book's supplier id: only a query scoped to the workspace leaves it alone.
  t.deps.store.db
    .prepare("INSERT INTO creditor_bank_profile (id, workspace_id, contact_id, iban, is_qr_iban, updated_at, payment_hold_reason, direct_debit) VALUES ('cbp_neighbour_a', ?, ?, 'CH9300762011623852957', 0, '2026-07-01T00:00:00.000Z', 'Sperre des Nachbarn', 0)")
    .run(other.workspaceId, vendor);
  const foreign = handleRest('allocate_payment', { workspaceId: other.workspaceId, ...assign(w, 'ws-foreign', OVER) }, t.deps).body;
  assert.equal(foreign.ok, false, JSON.stringify(foreign));
  assert.equal(foreign.error, 'not_found');
  assert.equal(open(t, billId), 108100);

  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: billId, hold: true, reason: 'Lieferung fehlt', idempotencyKey: 'ws-hold' }).ok, true);
  const done = allocatePaymentAsked(t.ctx, assign(w, 'ws-1', OVER));
  assert.equal(done.ok, true, JSON.stringify(done));
  const rows = t.deps.store.db.prepare('SELECT workspace_id FROM vendor_bill_hold_override').all();
  assert.deepEqual(rows.map((r) => r.workspace_id), [t.workspaceId]);
});

test('a customer\'s Guthaben assigned to an invoice is not asked anything new', () => {
  const w = world();
  // No vendor bill is named and no override is sent: the call goes straight to the assignment, whose own answer stands.
  const call = { paymentId: w.paymentId, allocations: [{ documentId: 'doc_nobody', amountMinor: 100 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'cust-1' };
  assert.deepEqual(allocatePaymentAsked(w.t.ctx, call), allocatePayment(w.t.ctx, call));
});

test('the read of a bill\'s payments tells parked money assigned later from a payment booked for the bill', () => {
  const w = world(false);
  assert.equal(allocatePayment(w.t.ctx, assign(w, 'alloc-later', {}, PARKED)).ok, true);
  const direct = recordPayment(w.t.ctx, { direction: 'outgoing', date: '2026-07-09', currency: 'CHF', amountMinor: 1000, bankAccountId: w.t.bankId, counterpartyId: w.vendor, counterpartyKind: 'supplier', allocations: [{ documentId: w.billId, targetKind: 'vendor_bill', amountMinor: 1000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'alloc-direct' });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  const of = new Map(listPayments(w.t.ctx, { documentId: w.billId }).payments.map((p) => [p.id, p.assignedLater]));
  assert.deepEqual([...of.keys()].sort(), [w.paymentId, direct.paymentId].sort());
  assert.equal(of.get(w.paymentId), true, 'its booking is older than the assignment: reversing it takes the money itself back');
  assert.equal(of.get(direct.paymentId), undefined);
});
