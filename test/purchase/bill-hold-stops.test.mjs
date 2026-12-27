/**
 * D172 (26.12.2026): what a hold on a bill stops, at both doors (REST and MCP) and in the core.
 *
 *  - `record_payment` refuses a held bill with the payment run's words (`bill_on_hold`, `vendor_on_hold`) and writes
 *    nothing; `preview_payment` shows the same refusal before the press;
 *  - `overrideHold` with its reason books this one case for a caller who may pay, and the bill keeps who and why
 *    (`vendor_bill_hold_override`, append-only); without the right or the reason nothing is booked;
 *  - a replay under the key books nothing again and records the override once;
 *  - a set-off (`apply_vendor_credit`, `apply_supplier_prepayment`) follows `bills.hold_stops`;
 *  - what books beside the verb (a bank line, the run's settlement: core `recordPayment`) is not asked.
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
import { recordExpense, getVendorBill, listVendorBills, setVendorBillHold, setVendorPaper, getVendorBillHistory, createVendorCredit, postVendorCredit, applyVendorCredit, createSupplierPrepayment, applySupplierPrepayment } from '../../dist/core/purchase/index.js';
import { recordPayment, recordPaymentAsked, previewPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setCreditorBankProfile, setCreditorPaymentOptions } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { recordHoldOverride } from '../../dist/core/purchase/billHold.js';
import { callTool } from '../../dist/api/mcp.js';

const IBAN = 'CH93 0076 2011 6238 5295 7';

const world = (held = true, location = undefined) => {
  const t = setup(location === undefined ? {} : { location });
  const vendor = addVendor(t.ctx, 'Erfundene Druckerei AG', 'v-hold');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'ED-2201', idempotencyKey: 'hold-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  if (held) {
    const hold = setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: true, reason: 'Lieferung fehlt', idempotencyKey: 'hold-1' });
    assert.equal(hold.ok, true, JSON.stringify(hold));
  }
  return { t, vendor, billId: bill.vendorBillId };
};

const request = (t, vendor, billId, amountMinor = 40000) => ({
  direction: 'outgoing',
  date: '2026-07-10',
  currency: 'CHF',
  amountMinor,
  bankAccountId: t.bankId,
  counterpartyId: vendor,
  counterpartyKind: 'supplier',
  allocations: [{ documentId: billId, targetKind: 'vendor_bill', amountMinor }],
});
const write = (t, vendor, billId, key, extra = {}) => ({ ...request(t, vendor, billId), intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...extra });
const open = (t, billId) => getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.openMinor;
const overrides = (t, billId) => t.deps.store.db.prepare('SELECT * FROM vendor_bill_hold_override WHERE workspace_id = ? AND vendor_bill_id = ?').all(t.workspaceId, billId);
const without = (t, right) => ({ ...t.ctx, capabilities: { assert: (c) => (c === right ? { ok: false, error: 'permission_denied', capability: c } : t.ctx.capabilities.assert(c)) } });
const tied = (t) => assert.equal(listVendorBills(t.ctx, {}).reconciled, true, '2000 and the open list drifted');

test('a held bill takes no payment at the verb: the run\'s word, the reason, and nothing written', () => {
  const { t, vendor, billId } = world();
  const before = billCounts(t.deps.store, t.workspaceId);

  const preview = previewPayment(t.ctx, request(t, vendor, billId));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.error?.code, 'bill_on_hold', 'the preview shows the refusal before the press');
  assert.equal(preview.error.holdReason, 'Lieferung fehlt');

  const refused = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'held-1'));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'bill_on_hold');
  assert.equal(refused.vendorBillId, billId);
  assert.equal(refused.holdReason, 'Lieferung fehlt');
  assert.deepEqual(refused.override, { field: 'overrideHold', reasonField: 'overrideHoldReason', needs: 'pay' });
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(billCounts(t.deps.store, t.workspaceId), before, 'a refusal writes no row anywhere');
  assert.deepEqual(overrides(t, billId), []);

  // Released, the same request books.
  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: billId, hold: false, idempotencyKey: 'release-1' }).ok, true);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'held-1'));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(open(t, billId), 68100);
  tied(t);
});

test('both doors refuse alike, and both take the override', () => {
  for (const door of ['rest', 'mcp']) {
    const { t, vendor, billId } = world();
    const call = (action, input) =>
      door === 'rest' ? handleRest(action, { workspaceId: t.workspaceId, ...input }, t.deps).body : JSON.parse(callTool(t.deps, action, { workspaceId: t.workspaceId, ...input }).content[0].text);
    const refused = call('record_payment', write(t, vendor, billId, `${door}-1`));
    assert.equal(refused.ok, false, `${door}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error, 'bill_on_hold', door);
    assert.equal(open(t, billId), 108100, door);
    const shown = call('preview_payment', request(t, vendor, billId));
    assert.equal(shown.error?.code, 'bill_on_hold', door);
    const passed = call('record_payment', write(t, vendor, billId, `${door}-2`, { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
    assert.equal(passed.ok, true, `${door}: ${JSON.stringify(passed)}`);
    assert.equal(open(t, billId), 68100, door);
    assert.equal(overrides(t, billId).length, 1, door);
  }
});

test('the override: one case, with a reason, from a person who may pay, kept with the bill and booked once', () => {
  const { t, vendor, billId } = world();

  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_reason', value: 'typed', idempotencyKey: 'asks-why' }).ok, true);
  const noReason = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'over-1', { overrideHold: true }));
  assert.equal(noReason.error, 'needs_reason');
  assert.equal(noReason.field, 'overrideHoldReason');
  const blank = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'over-1', { overrideHold: true, overrideHoldReason: '   ' }));
  assert.equal(blank.error, 'needs_reason');
  const noRight = recordPaymentAsked(without(t, 'pay'), write(t, vendor, billId, 'over-1', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(noRight.ok, false);
  assert.equal(noRight.capability, 'pay', 'who may not lift a hold may not pay past one');
  const notTrue = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'over-1', { overrideHold: 'yes', overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(notTrue.error, 'bill_on_hold', 'only true is an override');
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(overrides(t, billId), []);

  const shown = previewPayment(t.ctx, { ...request(t, vendor, billId), overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' });
  assert.equal(shown.error ?? null, null, JSON.stringify(shown.error));
  assert.deepEqual(shown.holdOverridden, [{ vendorBillId: billId, code: 'bill_on_hold', holdReason: 'Lieferung fehlt' }]);

  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'over-2', { overrideHold: true, overrideHoldReason: ' Mit dem Lieferanten geklärt ' }));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(open(t, billId), 68100);
  const kept = overrides(t, billId);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].payment_id, paid.paymentId);
  assert.equal(kept[0].hold_code, 'bill_on_hold');
  assert.equal(kept[0].hold_reason, 'Lieferung fehlt');
  assert.equal(kept[0].reason, 'Mit dem Lieferanten geklärt');
  assert.equal(kept[0].actor, 'user_1');
  assert.equal(getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.holdReason, 'Lieferung fehlt', 'the hold itself stays');

  // The same press again: the same payment, no second row of anything.
  const counts = billCounts(t.deps.store, t.workspaceId);
  const replay = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'over-2', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(replay.ok, true);
  assert.equal(replay.paymentId, paid.paymentId);
  assert.deepEqual(billCounts(t.deps.store, t.workspaceId), counts);
  assert.equal(overrides(t, billId).length, 1);
  assert.equal(open(t, billId), 68100);
  tied(t);

  // The record cannot be changed or taken away.
  assert.throws(() => t.deps.store.db.prepare('UPDATE vendor_bill_hold_override SET reason = ? WHERE id = ?').run('anders', kept[0].id), /vendor_bill_hold_override_immutable/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM vendor_bill_hold_override WHERE id = ?').run(kept[0].id), /vendor_bill_hold_override_immutable/);
});

test('an override whose payment is refused leaves no record of an override', () => {
  const { t, vendor, billId } = world();
  const tooMuch = recordPaymentAsked(t.ctx, { ...write(t, vendor, billId, 'over-big', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }), amountMinor: 200000, allocations: [{ documentId: billId, targetKind: 'vendor_bill', amountMinor: 200000 }] });
  assert.equal(tooMuch.ok, false, JSON.stringify(tooMuch));
  assert.deepEqual(overrides(t, billId), []);
  assert.equal(open(t, billId), 108100);
});

test('an override on a bill that is not held changes nothing and records nothing', () => {
  const { t, vendor, billId } = world(false);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'free-1', { overrideHold: true, overrideHoldReason: 'Vorsorglich' }));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual(overrides(t, billId), []);
  assert.equal(open(t, billId), 68100);
});

test('a hold on the supplier counts where the book honours it, with the run\'s word', () => {
  const { t, vendor, billId } = world(false);
  assert.equal(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: IBAN, idempotencyKey: 'cbp-1' }).ok, true);
  assert.equal(setCreditorPaymentOptions(t.ctx, { vendorId: vendor, paymentHold: 'Streit um die Lieferung', idempotencyKey: 'opt-1' }).ok, true);

  const refused = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'vh-1'));
  assert.equal(refused.error, 'vendor_on_hold', JSON.stringify(refused));
  assert.equal(refused.holdReason, 'Streit um die Lieferung');
  assert.equal(open(t, billId), 108100);

  assert.equal(settingsSet(t.ctx, { key: 'creditor_payments.vendor_hold', value: 'off', idempotencyKey: 'vh-off' }).ok, true);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'vh-1'));
  assert.equal(paid.ok, true, 'a book that does not honour supplier holds pays as before');
});

test('a supplier that collects by direct debit is no hold: its collection is booked like any payment', () => {
  const { t, vendor, billId } = world(false);
  assert.equal(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: IBAN, idempotencyKey: 'cbp-2' }).ok, true);
  assert.equal(setCreditorPaymentOptions(t.ctx, { vendorId: vendor, directDebit: true, idempotencyKey: 'opt-2' }).ok, true);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'dd-1'));
  assert.equal(paid.ok, true, JSON.stringify(paid));
});

test('what books beside the verb is not asked: the core booking a bank line and a run use still settles a held bill', () => {
  const { t, vendor, billId } = world();
  const paid = recordPayment(t.ctx, write(t, vendor, billId, 'core-1'));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(open(t, billId), 68100);
  assert.deepEqual(overrides(t, billId), []);
});

const credit = (t, vendor) => {
  const made = createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-05', amountMinor: 21000, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), text: 'Bruchware, erfunden', idempotencyKey: 'vc-1' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const posted = postVendorCredit(t.ctx, { vendorCreditId: made.vendorCreditId, idempotencyKey: 'vc-post' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  return made.vendorCreditId;
};

test('a set-off on a held bill follows bills.hold_stops: refused by default, let through under payment', () => {
  const { t, vendor, billId } = world();
  const creditId = credit(t, vendor);
  const before = billCounts(t.deps.store, t.workspaceId);

  const refused = applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 21000 }], idempotencyKey: 'so-1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'bill_on_hold');
  assert.equal(refused.setting, 'bills.hold_stops');
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(billCounts(t.deps.store, t.workspaceId), before);

  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_stops', value: 'payment', idempotencyKey: 'hs-1' }).ok, true);
  const done = applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 21000 }], idempotencyKey: 'so-1' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(open(t, billId), 87100);
  // The payment stays refused whatever the setting says.
  assert.equal(recordPaymentAsked(t.ctx, write(t, vendor, billId, 'so-pay')).error, 'bill_on_hold');
  tied(t);
});

test('an Anzahlung set off against a held bill follows the same setting', () => {
  const { t, vendor, billId } = world();
  // The shipped KMU chart has no account for prepayments made: the book adds 1190 first.
  assert.equal(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'hold-1190' }).ok, true);
  const made = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 30000, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'sp-1' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = made.supplierPrepaymentId ?? made.supplierPrepayment?.id;
  const refused = applySupplierPrepayment(t.ctx, { supplierPrepaymentId: id, vendorBillId: billId, amountMinor: 30000, date: '2026-07-10', idempotencyKey: 'spa-1' });
  assert.equal(refused.error, 'bill_on_hold', JSON.stringify(refused));
  assert.equal(open(t, billId), 108100);
  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_stops', value: 'payment', idempotencyKey: 'hs-2' }).ok, true);
  const done = applySupplierPrepayment(t.ctx, { supplierPrepaymentId: id, vendorBillId: billId, amountMinor: 30000, date: '2026-07-10', idempotencyKey: 'spa-1' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(open(t, billId), 78100);
  tied(t);
});

/** A book on a file with a second connection on it, and a way to act on that one the moment the first opens its next transaction. */
function twoConnections(held) {
  const dir = mkdtempSync(join(tmpdir(), 'till-hold-race-'));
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

test('a hold another connection sets between the look and the write counts: the payment is asked under the lock', () => {
  const w = twoConnections(false);
  try {
    const { t, vendor, billId } = w;
    const restore = w.meanwhile(() => {
      const hold = setVendorBillHold(w.other, { vendorBillId: billId, hold: true, reason: 'Streit um die Lieferung', idempotencyKey: 'race-hold' });
      assert.equal(hold.ok, true, JSON.stringify(hold));
    });
    const res = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'race-pay'));
    restore();
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'bill_on_hold');
    assert.equal(open(t, billId), 108100);
    assert.deepEqual(overrides(t, billId), []);
  } finally {
    w.close();
  }
});

test('a hold another connection sets between the look and the write stops a set-off too, credit note and Anzahlung', () => {
  for (const kind of ['credit', 'prepayment']) {
    const w = twoConnections(false);
    try {
      const { t, vendor, billId } = w;
      let apply;
      if (kind === 'credit') {
        const creditId = credit(t, vendor);
        apply = () => applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 21000 }], idempotencyKey: 'race-so' });
      } else {
        assert.equal(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'race-1190' }).ok, true);
        const made = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 30000, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'race-sp' });
        assert.equal(made.ok, true, JSON.stringify(made));
        apply = () => applySupplierPrepayment(t.ctx, { supplierPrepaymentId: made.supplierPrepaymentId ?? made.supplierPrepayment?.id, vendorBillId: billId, amountMinor: 30000, date: '2026-07-10', idempotencyKey: 'race-spa' });
      }
      const restore = w.meanwhile(() => {
        assert.equal(setVendorBillHold(w.other, { vendorBillId: billId, hold: true, reason: 'Streit um die Lieferung', idempotencyKey: `race-hold-${kind}` }).ok, true);
      });
      const res = apply();
      restore();
      assert.equal(res.ok, false, `${kind}: ${JSON.stringify(res)}`);
      assert.equal(res.error, 'bill_on_hold', kind);
      assert.equal(open(t, billId), 108100, kind);
    } finally {
      w.close();
    }
  }
});

test('papers the supplier owes hold the bill against a payment too', () => {
  const { t, vendor, billId } = world(false);
  assert.equal(settingsSet(t.ctx, { key: 'creditor_payments.vendor_papers', value: 'hold', idempotencyKey: 'vp-hold' }).ok, true);
  const asked = setVendorPaper(t.ctx, { vendorId: vendor, name: 'Versicherungsnachweis', idempotencyKey: 'vp-1' });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill.heldByPapers, true, 'the fixture really holds by papers');
  const refused = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'papers-1'));
  assert.equal(refused.error, 'bill_on_hold', JSON.stringify(refused));
  assert.equal(refused.heldByPapers, true);
  assert.equal(open(t, billId), 108100);
});

test('a hold on the same supplier id in another workspace is not this book\'s hold', () => {
  const { t, vendor, billId } = world(false);
  const other = secondWorkspace(t);
  // The neighbour's row names this book's supplier id: only a query scoped to the workspace leaves it alone.
  t.deps.store.db
    .prepare("INSERT INTO creditor_bank_profile (id, workspace_id, contact_id, iban, is_qr_iban, updated_at, payment_hold_reason, direct_debit) VALUES ('cbp_neighbour', ?, ?, 'CH9300762011623852957', 0, '2026-07-01T00:00:00.000Z', 'Sperre des Nachbarn', 1)")
    .run(other.workspaceId, vendor);
  const bill = getVendorBill(t.ctx, { vendorBillId: billId }).vendorBill;
  assert.equal(bill.vendorHoldReason, undefined);
  assert.equal(bill.directDebit, undefined);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'ws-scope'));
  assert.equal(paid.ok, true, JSON.stringify(paid));
});

test('a supplier hold is passed only by who may lift it; an invisible or endless reason is none', () => {
  const { t, vendor, billId } = world(false);
  assert.equal(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: IBAN, idempotencyKey: 'cbp-3' }).ok, true);
  assert.equal(setCreditorPaymentOptions(t.ctx, { vendorId: vendor, paymentHold: 'Streit um die Lieferung', idempotencyKey: 'opt-3' }).ok, true);
  const over = { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' };
  const noMaster = recordPaymentAsked(without(t, 'manage_master_data'), write(t, vendor, billId, 'vo-1', over));
  assert.equal(noMaster.ok, false);
  assert.equal(noMaster.capability, 'manage_master_data');
  assert.equal(settingsSet(t.ctx, { key: 'bills.hold_reason', value: 'typed', idempotencyKey: 'asks-why' }).ok, true);
  const unseen = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'vo-1', { overrideHold: true, overrideHoldReason: '\u200b \u200d' }));
  assert.equal(unseen.error, 'needs_reason');
  const endless = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'vo-1', { overrideHold: true, overrideHoldReason: 'x'.repeat(501) }));
  assert.equal(endless.error, 'invalid_input');
  assert.equal(endless.field, 'overrideHoldReason');
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(overrides(t, billId), []);
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'vo-2', over));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(overrides(t, billId)[0].hold_code, 'vendor_on_hold');
});

test('the bill\'s history names the payment past the hold, with who and why', () => {
  const { t, vendor, billId } = world();
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'hist-1', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const history = getVendorBillHistory(t.ctx, { vendorBillId: billId });
  assert.equal(history.ok, true, JSON.stringify(history));
  const event = (history.events ?? history.history).find((e) => e.kind === 'paid_despite_hold');
  assert.equal(event.label, 'trotz Sperre bezahlt');
  assert.equal(event.actor, 'user_1');
  assert.deepEqual(event.detail, { paymentId: paid.paymentId, hold: 'bill_on_hold', holdReason: 'Lieferung fehlt', reason: 'Mit dem Lieferanten geklärt' });
});

test('an agent hears the hold before its call becomes a proposal; with the override a person decides, warned, and it is recorded once', () => {
  const { t, vendor, billId } = world();
  const agent = { ...t.deps, actor: 'agent' };
  const send = (key, over = {}) => handleRest('record_payment', { workspaceId: t.workspaceId, ...write(t, vendor, billId, key, over) }, agent).body;
  const actions = () => t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const refused = send('ag-1');
  assert.equal(refused.error, 'bill_on_hold', JSON.stringify(refused));
  assert.equal(actions(), 0, 'no proposal nobody could approve');
  const drafted = send('ag-1', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(open(t, billId), 108100, 'a proposal books nothing');
  const listed = getAction('list_drafted_actions').run(t.deps, { workspaceId: t.workspaceId });
  assert.match(JSON.stringify(listed), /pays_despite_hold/);
  assert.match(JSON.stringify(listed), /Lieferung fehlt/);
  const approve = () => getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId });
  assert.equal(approve().ok, true);
  assert.equal(open(t, billId), 68100);
  assert.equal(overrides(t, billId).length, 1);
  approve();
  assert.equal(overrides(t, billId).length, 1, 'approved twice, recorded once');
  assert.equal(open(t, billId), 68100, 'and booked once');
  // A second payment past the same hold is a record of its own.
  const again = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'ag-again', { overrideHold: true, overrideHoldReason: 'Zweite Rate, geklärt' }));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(overrides(t, billId).length, 2);
});

test('a proposal filed on a free bill that is held afterwards is refused when it is approved', () => {
  const { t, vendor, billId } = world(false);
  const drafted = handleRest('record_payment', { workspaceId: t.workspaceId, ...write(t, vendor, billId, 'ag-2') }, { ...t.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(setVendorBillHold(t.ctx, { vendorBillId: billId, hold: true, reason: 'Lieferung fehlt', idempotencyKey: 'late-hold' }).ok, true);
  const approved = getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId });
  assert.match(JSON.stringify(approved), /bill_on_hold/);
  assert.equal(open(t, billId), 108100);
  assert.deepEqual(overrides(t, billId), []);
});

test('the override of one payment on one bill is recorded once, whoever writes it a second time', () => {
  const { t, vendor, billId } = world();
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'once-1', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const audits = () => t.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'paid_despite_hold'").get(t.workspaceId, billId).n;
  assert.equal(audits(), 1);
  // What a second caller under the same key would do after waiting for the lock.
  recordHoldOverride(t.ctx, { vendorBillId: billId, paymentId: paid.paymentId, hold: { code: 'bill_on_hold', reason: 'Lieferung fehlt' }, reason: 'Mit dem Lieferanten geklärt' });
  assert.equal(overrides(t, billId).length, 1);
  assert.equal(audits(), 1);
});

test('the preview and the write name the hold first, also when the amount is too much', () => {
  const { t, vendor, billId } = world();
  const big = { ...request(t, vendor, billId), amountMinor: 200000, allocations: [{ documentId: billId, targetKind: 'vendor_bill', amountMinor: 200000 }] };
  assert.equal(previewPayment(t.ctx, big).error?.code, 'bill_on_hold');
  assert.equal(recordPaymentAsked(t.ctx, { ...big, intent: PAYMENT_INTENTS.record, idempotencyKey: 'first-1' }).error, 'bill_on_hold');
});

test('another workspace knows nothing of the hold or its override', () => {
  const { t, vendor, billId } = world();
  const paid = recordPaymentAsked(t.ctx, write(t, vendor, billId, 'ws-1', { overrideHold: true, overrideHoldReason: 'Mit dem Lieferanten geklärt' }));
  assert.equal(paid.ok, true);
  const rows = t.deps.store.db.prepare('SELECT workspace_id FROM vendor_bill_hold_override').all();
  assert.deepEqual(rows.map((r) => r.workspace_id), [t.workspaceId]);
});
