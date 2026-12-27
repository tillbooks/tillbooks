/**
 * `bills.hold_reason` (the owner's pick of 26.12.2026, «No question»): whether TILL asks why, on every door that asked.
 *
 *  - `none` (default, in every book, also one made by an older build): a hold, a payment or an assignment past a hold and a
 *    bill let through without the supplier's papers need no reason; `typed` refuses each without one, as before;
 *  - who, when, which bill and which hold are kept in both cases, and a reason that is given is kept;
 *  - A HOLD WITHOUT A REASON IS A HOLD: it stops the payment, the assignment, the set-off and the payment run (whose own
 *    rule reads a `holdReason` that is not empty and is not touched here).
 *
 * Fixtures are synthetic by construction: every name and figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { setup, addVendor, billInput, billCounts, secondWorkspace } from './support.mjs';
import { world as bankWorld, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { recordExpense, getVendorBill, listVendorBills, setVendorBillHold, setVendorPaper, getVendorBillHistory, createVendorCredit, postVendorCredit, applyVendorCredit, correctVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, recordPaymentAsked, allocatePaymentAsked, previewPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createPaymentBatch, listPayableOpenItems, setCreditorBankProfile, setCreditorPaymentOptions } from '../../dist/core/banking/index.js';
import { settingsSet, getSetting } from '../../dist/core/settings/settings.js';
import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';

const KEY = 'bills.hold_reason';
const PART = 40000;
/** What counts as no reason: nothing said, blanks, and characters nobody sees. */
const NO_REASONS = [undefined, '', '   ', '\t\n', '\u200b \u200d'];
let n = 0;
const key = () => `hr-${(n += 1)}`;

/** A supplier with one posted bill (108100 open) and 500.00 parked with them. */
const world = (value) => {
  const t = setup();
  if (value !== undefined) must(settingsSet(t.ctx, { key: KEY, value, idempotencyKey: key() }));
  const vendor = addVendor(t.ctx, 'Erfundene Malerei AG', 'v-reason');
  const billId = must(recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'EM-410', idempotencyKey: 'reason-bill' }))).vendorBillId;
  const parkedId = must(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-08', currency: 'CHF', amountMinor: 50000, bankAccountId: t.bankId, counterpartyId: vendor, counterpartyKind: 'supplier', intent: PAYMENT_INTENTS.record, idempotencyKey: 'reason-parked' })).paymentId;
  return { t, vendor, billId, parkedId };
};
const hold = (w, reason, idempotencyKey = key(), ctx = w.t.ctx) => setVendorBillHold(ctx, { vendorBillId: w.billId, hold: true, ...(reason === undefined ? {} : { reason }), idempotencyKey });
const pays = (w) => ({ direction: 'outgoing', date: '2026-07-10', currency: 'CHF', amountMinor: PART, bankAccountId: w.t.bankId, counterpartyId: w.vendor, counterpartyKind: 'supplier', allocations: [{ documentId: w.billId, targetKind: 'vendor_bill', amountMinor: PART }] });
const payment = (w, idempotencyKey, extra = {}) => ({ ...pays(w), intent: PAYMENT_INTENTS.record, idempotencyKey, ...extra });
const assignment = (w, idempotencyKey, extra = {}) => ({ paymentId: w.parkedId, allocations: [{ documentId: w.billId, targetKind: 'vendor_bill', amountMinor: PART }], intent: PAYMENT_INTENTS.allocate, idempotencyKey, ...extra });
const past = (reason) => ({ overrideHold: true, ...(reason === undefined ? {} : { overrideHoldReason: reason }) });
const bill = (w) => getVendorBill(w.t.ctx, { vendorBillId: w.billId }).vendorBill;
const overrides = (w) => w.t.deps.store.db.prepare('SELECT * FROM vendor_bill_hold_override WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY rowid').all(w.t.workspaceId, w.billId);
const audits = (w, action) => w.t.deps.store.db.prepare("SELECT actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? AND action = ?").all(w.t.workspaceId, w.billId, action);
const without = (t, right) => ({ ...t.ctx, capabilities: { assert: (c) => (c === right ? { ok: false, error: 'permission_denied', capability: c } : t.ctx.capabilities.assert(c)) } });

test('the setting: none by default, two values, and no moved default to pin', () => {
  assert.equal(settingDef(KEY).default, 'none');
  assert.deepEqual(settingDef(KEY).schema.values, ['none', 'typed'], 'a list of reasons is owed, so it is not offered');
  assert.equal(settingDef(KEY).moneyPath, true);
  assert.equal(SETTING_DEFAULT_CHANGES.some((c) => c.key === KEY), false);
});

test('a book of an older build follows none as well, and its own later choice stands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-hold-reason-'));
  const file = join(dir, 'till.db');
  try {
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    for (const [id, name] of [['ws_old', 'Schreinerei Beispiel GmbH'], ['ws_next', 'Atelier Beispiel']]) raw.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-07-01T00:00:00.000Z')").run(id, name);
    raw.pragma('user_version = 61');
    raw.close();
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      const ctx = (workspaceId) => makeContext(store, { workspaceId, actor: 'studio', clock: { now: () => '2026-07-19T00:00:00.000Z' }, ids: systemIdGen });
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE key = ?').get(KEY).n, 0, 'nobody is pinned to typed');
      assert.equal(getSetting(ctx('ws_old'), KEY), 'none');
      must(settingsSet(ctx('ws_old'), { key: KEY, value: 'typed', idempotencyKey: 'own' }));
      assert.deepEqual([getSetting(ctx('ws_old'), KEY), getSetting(ctx('ws_next'), KEY)], ['typed', 'none'], 'one company\'s choice is not its neighbour\'s');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('none: a hold without a reason is kept with who and when, and says that nobody gave one', () => {
  for (const reason of NO_REASONS) {
    const w = world();
    const held = must(hold(w, reason));
    assert.equal(held.held, true);
    const b = bill(w);
    assert.equal(b.holdReason, 'Ohne Grund', JSON.stringify(reason));
    assert.equal(b.holdReasonGiven, false);
    assert.equal(b.heldBy, 'user_1');
    assert.ok(b.heldAt);
    assert.deepEqual(audits(w, 'hold').map((a) => a.actor), ['user_1']);
  }
  const said = world();
  must(hold(said, ' Ware fehlt '));
  assert.equal(bill(said).holdReason, 'Ware fehlt');
  assert.equal('holdReasonGiven' in bill(said), false, 'a given reason is a reason');
});

test('typed: a hold without a readable reason is refused and writes nothing', () => {
  for (const reason of NO_REASONS) {
    const w = world('typed');
    const refused = hold(w, reason);
    assert.deepEqual([refused.error, refused.field, refused.setting], ['needs_reason', 'reason', KEY], JSON.stringify(reason));
    assert.equal(bill(w).holdReason, null);
    assert.equal(audits(w, 'hold').length, 0);
  }
  const w = world('typed');
  must(hold(w, 'Ware fehlt'));
  assert.equal(bill(w).holdReason, 'Ware fehlt');
});

test('a hold without a reason stops the payment, the assignment, the set-off and their previews', () => {
  const w = world();
  must(hold(w));
  const before = billCounts(w.t.deps.store, w.t.workspaceId);
  for (const answer of [recordPaymentAsked(w.t.ctx, payment(w, key())), allocatePaymentAsked(w.t.ctx, assignment(w, key()))]) {
    assert.equal(answer.ok, false);
    assert.equal(answer.error, 'bill_on_hold');
    assert.equal(answer.holdReason, 'Ohne Grund');
  }
  assert.equal(previewPayment(w.t.ctx, pays(w)).error?.code, 'bill_on_hold');
  assert.equal(bill(w).openMinor, 108100);
  assert.deepEqual(billCounts(w.t.deps.store, w.t.workspaceId), before, 'a refusal writes no row');

  const credit = must(createVendorCredit(w.t.ctx, { vendorId: w.vendor, creditDate: '2026-07-09', amountMinor: 10000, expenseAccountId: billInput(w.t, w.vendor).expenseAccountId, taxCode: 'none', idempotencyKey: key() }));
  must(postVendorCredit(w.t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: key() }));
  const setOff = applyVendorCredit(w.t.ctx, { vendorCreditId: credit.vendorCreditId, applications: [{ vendorBillId: w.billId, amountMinor: 5000 }], idempotencyKey: key() });
  assert.equal(setOff.error, 'bill_on_hold', JSON.stringify(setOff));
  assert.equal(listVendorBills(w.t.ctx, {}).reconciled, true);
});

test('a hold without a reason keeps the bill out of every payment run, and its release lets it in', () => {
  const t = bankWorld();
  const { vendorId, vendorBillId } = postedBill(t, { grossMinor: 100000, seed: 'reason' });
  must(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const blocked = () => must(listPayableOpenItems(t.ctx, {})).items.find((p) => p.billId === vendorBillId)?.blockedBy ?? null;
  const run = () => createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [vendorBillId], executionDate: '2026-07-20', idempotencyKey: key() });
  const runs = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch').get().n;
  must(setVendorBillHold(t.ctx, { vendorBillId, hold: true, idempotencyKey: key() }));
  assert.equal(blocked(), 'bill_on_hold');
  assert.equal(run().ok, false);
  assert.equal(runs(), 0);
  must(setVendorBillHold(t.ctx, { vendorBillId, hold: false, idempotencyKey: key() }));
  assert.equal(blocked(), null);
  must(run());
  assert.equal(runs(), 1);
});

test('a payment and an assignment past a hold: none books without a reason, typed refuses, at both doors', () => {
  for (const [verb, call] of [['record_payment', payment], ['allocate_payment', assignment]]) {
    for (const door of ['rest', 'mcp']) {
      const send = (w, input) =>
        door === 'rest' ? handleRest(verb, { workspaceId: w.t.workspaceId, ...input }, w.t.deps).body : JSON.parse(callTool(w.t.deps, verb, { workspaceId: w.t.workspaceId, ...input }).content[0].text);
      for (const reason of NO_REASONS) {
        const at = `${verb} ${door} ${JSON.stringify(reason)}`;
        const asks = world('typed');
        must(hold(asks, 'Ware fehlt'));
        const refused = send(asks, call(asks, key(), past(reason)));
        assert.deepEqual([refused.error, refused.field], ['needs_reason', 'overrideHoldReason'], at);
        assert.deepEqual([overrides(asks).length, bill(asks).openMinor], [0, 108100], at);

        const w = world();
        must(hold(w, 'Ware fehlt'));
        assert.equal(send(w, call(w, key())).error, 'bill_on_hold', `${at}: the override itself is still asked for`);
        const booked = send(w, call(w, key(), past(reason)));
        assert.equal(booked.ok, true, `${at}: ${JSON.stringify(booked)}`);
        assert.equal(bill(w).openMinor, 108100 - PART, at);
        const [kept, ...more] = overrides(w);
        assert.equal(more.length, 0, at);
        assert.deepEqual([kept.hold_code, kept.hold_reason, kept.reason, kept.vendor_bill_id], ['bill_on_hold', 'Ware fehlt', '', w.billId], at);
        assert.ok(kept.actor && kept.created_at && kept.payment_id, at);
        assert.equal(audits(w, 'paid_despite_hold').length, 1, at);
        assert.equal(bill(w).holdReason, 'Ware fehlt', `${at}: the hold stands`);
      }
    }
  }
});

test('none: a given reason is kept and measured as before, and one that is no text is refused', () => {
  const w = world();
  must(hold(w));
  assert.deepEqual([recordPaymentAsked(w.t.ctx, payment(w, key(), past(7))).error, recordPaymentAsked(w.t.ctx, payment(w, key(), past('x'.repeat(501)))).error], ['invalid_input', 'invalid_input']);
  assert.equal(previewPayment(w.t.ctx, { ...pays(w), ...past() }).error ?? null, null);
  assert.equal(overrides(w).length, 0);
  must(recordPaymentAsked(w.t.ctx, payment(w, key(), past(' Geklärt '))));
  assert.deepEqual(overrides(w).map((o) => [o.hold_reason, o.reason]), [['Ohne Grund', 'Geklärt']]);
  const told = must(getVendorBillHistory(w.t.ctx, { vendorBillId: w.billId })).events.find((e) => e.kind === 'paid_despite_hold');
  assert.deepEqual([told.detail.reason, told.actor], ['Geklärt', 'user_1']);
});

test('the rights stay: pay to hold and to pay past a hold, and more for a supplier\'s own hold', () => {
  const w = world();
  assert.equal(hold(w, undefined, key(), without(w.t, 'pay')).capability, 'pay');
  must(hold(w));
  for (const answer of [recordPaymentAsked(without(w.t, 'pay'), payment(w, key(), past())), allocatePaymentAsked(without(w.t, 'pay'), assignment(w, key(), past()))]) assert.equal(answer.capability, 'pay');
  must(setVendorBillHold(w.t.ctx, { vendorBillId: w.billId, hold: false, idempotencyKey: key() }));
  must(setCreditorBankProfile(w.t.ctx, { vendorId: w.vendor, iban: 'CH93 0076 2011 6238 5295 7', idempotencyKey: key() }));
  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.vendor, paymentHold: 'Streit um die Lieferung', idempotencyKey: key() }));
  assert.equal(recordPaymentAsked(without(w.t, 'manage_master_data'), payment(w, key(), past())).capability, 'manage_master_data');
  must(recordPaymentAsked(w.t.ctx, payment(w, key(), past())));
  assert.deepEqual(overrides(w).map((o) => [o.hold_code, o.hold_reason, o.reason]), [['vendor_on_hold', 'Streit um die Lieferung', '']]);
});

test('papers the supplier owes: none lets the bill through without a reason, once and with who', () => {
  for (const reason of NO_REASONS) {
    const w = world();
    must(settingsSet(w.t.ctx, { key: 'creditor_payments.vendor_papers', value: 'hold', idempotencyKey: key() }));
    must(setVendorPaper(w.t.ctx, { vendorId: w.vendor, name: 'Versicherungsnachweis', idempotencyKey: key() }));
    const free = { vendorBillId: w.billId, hold: false, idempotencyKey: 'free', ...(reason === undefined ? {} : { reason }) };
    must(settingsSet(w.t.ctx, { key: KEY, value: 'typed', idempotencyKey: key() }));
    const refused = setVendorBillHold(w.t.ctx, free);
    assert.deepEqual([refused.error, refused.because], ['needs_reason', 'vendor_papers']);
    assert.equal(bill(w).heldByPapers, true);
    must(settingsSet(w.t.ctx, { key: KEY, value: 'none', idempotencyKey: key() }));
    must(setVendorBillHold(w.t.ctx, free));
    must(setVendorBillHold(w.t.ctx, free));
    const rows = w.t.deps.store.db.prepare('SELECT workspace_id, vendor_bill_id, reason, actor FROM vendor_paper_waiver').all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ workspace_id: w.t.workspaceId, vendor_bill_id: w.billId, reason: '', actor: 'user_1' }]);
    assert.deepEqual([bill(w).holdReason, bill(w).papersWaivedReason], [null, '']);
    must(recordPaymentAsked(w.t.ctx, payment(w, key())));
  }
});

test('a person\'s hold and owed papers are two holds: each is lifted by a press of its own', () => {
  const waivers = (w) => w.t.deps.store.db.prepare('SELECT reason FROM vendor_paper_waiver WHERE vendor_bill_id = ?').all(w.billId).map((r) => r.reason);
  for (const value of ['none', 'typed']) {
    const w = world(value);
    must(settingsSet(w.t.ctx, { key: 'creditor_payments.vendor_papers', value: 'hold', idempotencyKey: key() }));
    must(setVendorPaper(w.t.ctx, { vendorId: w.vendor, name: 'Versicherungsnachweis', idempotencyKey: key() }));
    must(hold(w, 'Ware fehlt'));
    const lift = (idempotencyKey, reason) => setVendorBillHold(w.t.ctx, { vendorBillId: w.billId, hold: false, idempotencyKey, ...(reason === undefined ? {} : { reason }) });
    // The own hold first, and no question for it: nothing is said about the papers.
    const first = must(lift('one'));
    assert.deepEqual(waivers(w), [], value);
    assert.equal(first.held, true, 'the papers still hold the bill');
    assert.deepEqual([bill(w).heldByPapers, bill(w).holdReason], [true, 'Unterlagen fehlen: Versicherungsnachweis']);
    assert.equal(recordPaymentAsked(w.t.ctx, payment(w, key())).error, 'bill_on_hold');
    assert.deepEqual(must(lift('one')), first, 'the same press again lifts nothing more');
    assert.deepEqual(waivers(w), []);
    if (value === 'typed') assert.equal(lift('two').because, 'vendor_papers');
    assert.equal(must(lift('two', 'Telefonisch bestätigt')).held, false);
    assert.deepEqual(waivers(w), ['Telefonisch bestätigt']);
    assert.equal(bill(w).holdReason, null);
  }
});

test('replay: the first answer stands, also when the company asks for a reason since, and nothing is written twice', () => {
  const w = world();
  const first = must(hold(w, undefined, 'same'));
  const pay = payment(w, 'same-pay', past());
  must(recordPaymentAsked(w.t.ctx, pay));
  must(settingsSet(w.t.ctx, { key: KEY, value: 'typed', idempotencyKey: key() }));
  assert.deepEqual(hold(w, undefined, 'same'), first);
  must(recordPaymentAsked(w.t.ctx, pay));
  assert.deepEqual([overrides(w).length, audits(w, 'hold').length, audits(w, 'paid_despite_hold').length, bill(w).openMinor], [1, 1, 1, 108100 - PART]);
  assert.equal(hold(w, undefined, 'another').error, 'needs_reason');
});

test('a second hold without a reason leaves the one that stands; one with a reason replaces it', () => {
  const w = world();
  must(hold(w, 'Ware fehlt'));
  const since = bill(w).heldAt;
  must(hold(w, undefined, key(), { ...w.t.ctx, actor: 'user_2' }));
  assert.deepEqual([bill(w).holdReason, bill(w).heldBy, bill(w).heldAt, audits(w, 'hold').length], ['Ware fehlt', 'user_1', since, 1]);
  must(hold(w, 'Falsche Menge', key(), { ...w.t.ctx, actor: 'user_2' }));
  assert.deepEqual([bill(w).holdReason, bill(w).heldBy, audits(w, 'hold').length], ['Falsche Menge', 'user_2', 2]);
});

test('a corrected bill takes a hold without a reason with it', () => {
  const w = world();
  must(settingsSet(w.t.ctx, { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: key() }));
  must(hold(w));
  const copy = must(correctVendorBill(w.t.ctx, { vendorBillId: w.billId, idempotencyKey: key() }));
  const after = getVendorBill(w.t.ctx, { vendorBillId: copy.vendorBillId }).vendorBill;
  assert.deepEqual([after.holdReason, after.holdReasonGiven, after.heldBy], ['Ohne Grund', false, 'user_1']);
});

test('an agent: refused without the override, then a proposal that warns, approved once; typed since refuses the approval', () => {
  for (const [verb, call] of [['record_payment', payment], ['allocate_payment', assignment]]) {
    const w = world();
    must(hold(w));
    const send = (idempotencyKey, extra) => handleRest(verb, { workspaceId: w.t.workspaceId, ...call(w, idempotencyKey, extra) }, { ...w.t.deps, actor: 'agent' }).body;
    const approve = (actionId) => getAction('approve_drafted_action').run(w.t.deps, { workspaceId: w.t.workspaceId, actionId });
    assert.equal(send('a-1').error, 'bill_on_hold', verb);
    const drafted = send('a-1', past());
    assert.equal(drafted.drafted, true, JSON.stringify(drafted));
    assert.equal(bill(w).openMinor, 108100, 'a proposal books nothing');
    const waiting = getAction('list_drafted_actions').run(w.t.deps, { workspaceId: w.t.workspaceId }).actions.find((x) => x.actionId === drafted.actionId);
    assert.deepEqual(waiting.warnings.filter((x) => x.code === 'pays_despite_hold').map((x) => [x.vendorBillId, x.holdReason, x.reason]), [[w.billId, 'Ohne Grund', '']]);

    must(settingsSet(w.t.ctx, { key: KEY, value: 'typed', idempotencyKey: key() }));
    assert.match(JSON.stringify(approve(drafted.actionId)), /needs_reason/, 'the company asks since');
    assert.deepEqual([bill(w).openMinor, overrides(w).length], [108100, 0]);
    assert.equal(send('a-2', past()).error, 'needs_reason', 'and no such proposal is filed any more');

    must(settingsSet(w.t.ctx, { key: KEY, value: 'none', idempotencyKey: key() }));
    const again = send('a-3', past());
    assert.equal(again.drafted, true, JSON.stringify(again));
    assert.equal(approve(again.actionId).ok, true);
    approve(again.actionId);
    assert.deepEqual([bill(w).openMinor, overrides(w).length], [108100 - PART, 1], `${verb}: once`);
  }
});

test('workspace scope: a neighbour can neither hold nor release this bill, and its setting decides nothing here', () => {
  const w = world('typed');
  const other = secondWorkspace(w.t);
  must(settingsSet(other.ctx, { key: KEY, value: 'none', idempotencyKey: key() }));
  assert.equal(hold(w, undefined, key(), other.ctx).error, 'not_found');
  assert.equal(hold(w).error, 'needs_reason', 'this company asks');
  must(hold(w, 'Ware fehlt'));
  assert.equal(setVendorBillHold(other.ctx, { vendorBillId: w.billId, hold: false, idempotencyKey: key() }).error, 'not_found');
  assert.equal(bill(w).holdReason, 'Ware fehlt');
});
