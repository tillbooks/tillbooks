// @ts-nocheck
/**
 * US-A14.28 (D344): `release_payment_allocation`, a payment off ONE invoice. Every claim is held on ROWS: the book's own
 * entries, the append-only allocation table, and what each reader of that table answers afterwards. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts, lockPeriod } from '../../dist/core/ledger/index.js';
import {
  recordPayment,
  allocatePayment,
  releasePaymentAllocation,
  reversePayment,
  getPayment,
  listPayments,
  suggestPaymentMatches,
  PAYMENT_INTENTS,
} from '../../dist/core/payments/index.js';
import { listOpenItems, customerBalance } from '../../dist/core/debtors/index.js';
import { createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { readDelayHistory } from '../../dist/core/liquidity/delay.js';
import { dsoFigure } from '../../dist/core/dashboards/kpis.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { setup, secondWorkspace, addCustomer, issueInvoice, seedRate, accountBalance, legsOf, counts, GROSS_MINOR } from './support.mjs';

const DATE = '2026-07-19';
const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const pay = (t, over = {}, key = 'p') =>
  recordPayment(t.ctx, { direction: 'incoming', date: DATE, amountMinor: GROSS_MINOR, bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...over });
const release = (ctx, allocationId, key = 'r', over = {}) => releasePaymentAllocation(ctx, { allocationId, intent: PAYMENT_INTENTS.release, idempotencyKey: key, ...over });
const detail = (t, paymentId) => must(getPayment(t.ctx, { paymentId }), 'get').payment;
const allocOn = (t, paymentId, documentId) => detail(t, paymentId).allocations.find((a) => a.targetId === documentId);
const status = (t, id) => t.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id).status;
const rows = (t) => t.store.db.prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId);
const openOf = (t, id) => must(listOpenItems(t.ctx, {}), 'open').items.find((i) => i.documentId === id)?.openMinor ?? 0;

/** One payment over two invoices: A 1'081.00 and B 540.50 (net 500.00). */
function twoInvoices(opts) {
  const t = setup(opts);
  const a = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a' });
  const b = issueInvoice(t.ctx, { contactId: t.customerId, key: 'b', netMinor: 50000 });
  const paid = must(pay(t, { amountMinor: GROSS_MINOR + 54050, allocations: [{ documentId: a.id, amountMinor: GROSS_MINOR }, { documentId: b.id, amountMinor: 54050 }] }), 'pay');
  return { t, a, b, paymentId: paid.paymentId };
}

test('a payment comes off one invoice: that one is open, the other stays paid, the money is the Guthaben, no entry is posted', () => {
  const { t, a, b, paymentId } = twoInvoices();
  t.audit = [];
  t.ctx.audit = { ...t.ctx.audit, record: (e) => void t.audit.push(e) };
  assert.equal(status(t, a.id), 'settled');
  const before = counts(t.store, t.workspaceId);
  const ledger = accountBalance(t.store, t.workspaceId, '1100');
  const stored = JSON.stringify(rows(t));

  const res = must(release(t.ctx, allocOn(t, paymentId, a.id).id, 'r1', { reason: 'Falsche Rechnung' }), 'release');
  assert.equal(res.releasedMinor, GROSS_MINOR);
  assert.equal(res.onAccountMinor, GROSS_MINOR);
  assert.deepEqual(res.documents.map((d) => [d.id, d.status, d.openMinor]), [[a.id, 'issued', GROSS_MINOR]]);

  assert.equal(status(t, a.id), 'issued', 'back where it stood before any money');
  assert.equal(status(t, b.id), 'settled');
  assert.deepEqual(counts(t.store, t.workspaceId), { ...before, allocations: before.allocations + 1 }, 'one allocation row, no entry');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), ledger);
  assert.equal(JSON.stringify(rows(t).slice(0, 2)), stored, 'the stored rows are untouched');
  const mirror = rows(t)[2];
  assert.deepEqual(
    [mirror.amount_minor, mirror.payment_amount_minor, mirror.base_amount_minor, mirror.releases_allocation_id, mirror.release_reason, mirror.released_by],
    [-GROSS_MINOR, -GROSS_MINOR, -GROSS_MINOR, rows(t)[0].id, 'Falsche Rechnung', 'user_1'],
  );

  // The sub-ledger still ties to 1100: what is owed less the Guthaben.
  assert.equal(openOf(t, a.id), GROSS_MINOR);
  const balance = must(customerBalance(t.ctx, { customerId: t.customerId }), 'balance');
  assert.equal(balance.baseTotalOpenMinor, ledger, 'open items less Guthaben is what 1100 carries');
  assert.equal(ledger, 0);

  const d = detail(t, paymentId);
  assert.deepEqual(d.allocations.map((x) => x.targetId), [b.id], 'only what stands is an allocation');
  assert.deepEqual(d.releasedAllocations.map((x) => [x.targetId, x.amountMinor, x.releasedBy, x.releaseReason]), [[a.id, GROSS_MINOR, 'user_1', 'Falsche Rechnung']]);
  assert.equal(d.allocatedMinor, 54050);
  assert.equal(d.onAccountMinor, GROSS_MINOR);
  assert.deepEqual(must(listPayments(t.ctx, { documentId: a.id })).payments, [], 'the invoice no longer names the payment');
  assert.equal(must(listPayments(t.ctx, { documentId: b.id })).payments.length, 1);
  const audited = t.audit.filter((e) => e.action === 'release');
  assert.deepEqual(audited.map((e) => [e.entityKind, e.entityId, e.actor]), [['payment', paymentId, 'user_1']]);
});

test('the freed money goes to another invoice, back to the first, and comes off again', () => {
  const { t, a, paymentId } = twoInvoices();
  const c = issueInvoice(t.ctx, { contactId: t.customerId, key: 'c' });
  must(release(t.ctx, allocOn(t, paymentId, a.id).id, 'r1'));
  const allocate = (doc, key) => allocatePayment(t.ctx, { paymentId, allocations: [{ documentId: doc, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key });
  must(allocate(c.id, 'al-c'), 'to c');
  assert.equal(status(t, c.id), 'settled');
  assert.equal(allocate(a.id, 'al-x').error, 'nothing_to_allocate');
  must(release(t.ctx, allocOn(t, paymentId, c.id).id, 'r2'), 'off c');
  must(allocate(a.id, 'al-a'), 'back to a');
  assert.equal(status(t, a.id), 'settled');
  must(release(t.ctx, allocOn(t, paymentId, a.id).id, 'r3'), 'off a again');
  assert.equal(status(t, a.id), 'issued');
  assert.equal(detail(t, paymentId).onAccountMinor, GROSS_MINOR);
  assert.equal(detail(t, paymentId).releasedAllocations.length, 3);
});

test('of two part payments the released one goes and the other stays: partly paid, from its own derivation', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  const p1 = must(pay(t, { amountMinor: 81000, allocations: [{ documentId: inv.id, amountMinor: 81000 }] }, 'p1'));
  must(pay(t, { amountMinor: 27100, allocations: [{ documentId: inv.id, amountMinor: 27100 }] }, 'p2'));
  assert.equal(status(t, inv.id), 'settled');
  must(release(t.ctx, allocOn(t, p1.paymentId, inv.id).id));
  assert.equal(status(t, inv.id), 'partially_paid');
  assert.equal(openOf(t, inv.id), 81000);
});

test('once, on rows: the same key replays, a new key refuses, and the table itself refuses what is not one exact mirror', () => {
  const { t, a, b, paymentId } = twoInvoices();
  const id = allocOn(t, paymentId, a.id).id;
  const first = must(release(t.ctx, id, 'k'));
  const n = rows(t).length;
  assert.deepEqual(release(t.ctx, id, 'k'), first);
  assert.equal(release(t.ctx, id, 'k2').error, 'already_released');
  assert.equal(release(t.ctx, first.releaseId, 'k3').error, 'not_found', 'a release is no assignment');
  assert.equal(rows(t).length, n);

  const standing = rows(t).find((r) => r.target_id === b.id);
  const insert = (over) => {
    const r = { ...standing, id: `x-${Math.random()}`, amount_minor: -standing.amount_minor, payment_amount_minor: -standing.payment_amount_minor, base_amount_minor: -standing.base_amount_minor, releases_allocation_id: standing.id, ...over };
    const cols = Object.keys(r);
    return () => t.store.db.prepare(`INSERT INTO payment_allocation (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...Object.values(r));
  };
  assert.throws(insert({ amount_minor: -1 }), /not_a_mirror/);
  assert.throws(insert({ base_amount_minor: 0 }), /not_a_mirror/);
  assert.throws(insert({ target_id: a.id }), /not_a_mirror/);
  assert.throws(insert({ writeoff_minor: 5 }), /not_a_mirror/);
  assert.throws(insert({ releases_allocation_id: first.releaseId, target_id: a.id, amount_minor: GROSS_MINOR, payment_amount_minor: GROSS_MINOR, base_amount_minor: GROSS_MINOR }), /not_a_mirror/, 'a release is never released');
  assert.throws(insert({ releases_allocation_id: id, target_id: a.id, amount_minor: -GROSS_MINOR, payment_amount_minor: -GROSS_MINOR, base_amount_minor: -GROSS_MINOR }), /UNIQUE/, 'twice');
  assert.equal(rows(t).length, n);
});

test('intent, capability and tenant: refused before anything is written', () => {
  const { t, a, paymentId } = twoInvoices();
  const id = allocOn(t, paymentId, a.id).id;
  const n = rows(t).length;
  assert.equal(releasePaymentAllocation(t.ctx, { allocationId: id, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'x' }).error, 'intent_required');
  assert.equal(release(t.ctx, id, 'y', { reason: 7 }).error, 'invalid_input');
  const other = secondWorkspace(t);
  assert.equal(release(other.ctx, id, 'z').error, 'not_found');
  assert.equal(rows(t).length, n);
  assert.equal(status(t, a.id), 'settled');
});

test('payments.release_reason: optional by default, required asks first and writes nothing', () => {
  const { t, a, paymentId } = twoInvoices();
  must(settingsSet(t.ctx, { key: 'payments.release_reason', value: 'required', reason: 'Weisung', idempotencyKey: 's' }));
  const id = allocOn(t, paymentId, a.id).id;
  assert.equal(release(t.ctx, id, 'r', { reason: '  ' }).error, 'reason_required');
  assert.equal(rows(t).length, 2);
  must(release(t.ctx, id, 'r', { reason: 'Falsche Rechnung' }));
});

test('an assignment that booked something is refused with its reason and the way out, and get_payment says so before', () => {
  const t = setup();
  const cases = [
    ['skonto', (inv) => ({ amountMinor: 105938, allocations: [{ documentId: inv.id, amountMinor: 105938, skontoMinor: 2000 }] })],
    ['write_off', (inv) => ({ amountMinor: 108000, allocations: [{ documentId: inv.id, amountMinor: 108000, writeOffMinor: 100 }] })],
    ['bank_fee', (inv) => ({ amountMinor: 107600, allocations: [{ documentId: inv.id, amountMinor: 107600, feeMinor: 500 }] })],
  ];
  for (const [why, build] of cases) {
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: `inv-${why}` });
    const p = must(pay(t, build(inv), `p-${why}`), why);
    const alloc = allocOn(t, p.paymentId, inv.id);
    assert.equal(alloc.notReleasable?.why, why);
    const n = rows(t).length;
    const no = release(t.ctx, alloc.id, `r-${why}`);
    assert.deepEqual([no.error, no.why, no.wayOut], ['release_not_possible', why, 'reverse_payment']);
    assert.match(no.sentence['de-CH'], /Storniere stattdessen die ganze Zahlung\.$/);
    assert.match(no.sentence.en, /Reverse the whole payment instead\.$/);
    assert.equal(rows(t).length, n);
    must(reversePayment(t.ctx, { paymentId: p.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: `rev-${why}` }), 'the way out works');
    assert.equal(status(t, inv.id), 'issued');
  }
});

test('a written-off amount received after all is refused: recovery', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  must(pay(t, { amountMinor: 100000, allocations: [{ documentId: inv.id, amountMinor: 100000, writeOffMinor: 8100 }] }, 'p1'));
  const p2 = must(pay(t, { amountMinor: 8100, allocations: [{ documentId: inv.id, amountMinor: 0, recoveryMinor: 8100 }] }, 'p2'));
  const alloc = detail(t, p2.paymentId).allocations[0];
  assert.equal(release(t.ctx, alloc.id).why, 'recovery');
});

test('a currency difference is refused; the same rate on both days releases to the Rappen', () => {
  const t = setup({ at: '2026-07-01T00:00:00.000Z' });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.97', asOf: '2026-07-10' });
  const eur = (key) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', currency: 'EUR', key });
  const same = eur('same');
  const p1 = must(pay(t, { date: '2026-07-01', currency: 'EUR', amountMinor: 10000, allocations: [{ documentId: same.id, amountMinor: 10000 }] }, 'p1'));
  const moved = eur('moved');
  const p2 = must(pay({ ...t, ctx: t.at('2026-07-10T00:00:00.000Z') }, { date: '2026-07-10', currency: 'EUR', amountMinor: 10000, allocations: [{ documentId: moved.id, amountMinor: 10000 }] }, 'p2'));
  assert.equal(release(t.ctx, detail(t, p2.paymentId).allocations[0].id, 'r2').why, 'currency_difference');
  must(release(t.ctx, detail(t, p1.paymentId).allocations[0].id, 'r1'), 'no difference booked');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
});

test('an independently rounded part of a foreign payment that would leave a Rappen behind is refused, never fudged', () => {
  const t = setup({ at: '2026-07-01T00:00:00.000Z' });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.9501', asOf: '2026-07-01' });
  const one = (net, key) => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: net, taxCode: 'none', currency: 'EUR', key });
  const a = one(3333, 'a');
  const b = one(3333, 'b');
  const c = one(3334, 'c');
  const p = must(pay(t, { date: '2026-07-01', currency: 'EUR', amountMinor: 10000, allocations: [a, b, c].map((d) => ({ documentId: d.id, amountMinor: d.total_minor ?? d.totalMinor })) }));
  let released = 0;
  for (const alloc of detail(t, p.paymentId).allocations) {
    const r = release(t.ctx, alloc.id, `r-${alloc.id}`);
    if (r.ok) released += 1;
    else assert.equal(r.why, 'currency_difference');
  }
  const base = t.store.db.prepare('SELECT COALESCE(SUM(base_amount_minor),0) AS n FROM payment_allocation WHERE workspace_id = ?').get(t.workspaceId).n;
  const left = detail(t, p.paymentId).onAccountMinor;
  assert.ok(released >= 1 && released < 3, `one of the three carries the Rappen (released ${released})`);
  const credited = legsOf(t.store, t.workspaceId, p.entryId).find((l) => l.number === '1100').credit;
  assert.equal(Math.round(left * 0.9501) + base, credited, 'Guthaben plus what stands is what the payment credited 1100');
});

test('VAT on an Anzahlung, a supplier side, a refund, a credited and refunded invoice: each refused by name', () => {
  const t = setup();
  // Anzahlung with its receipt VAT, applied to an invoice.
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40', idempotencyKey: 'v' }));
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  const adv = must(pay(t, { counterpartyId: t.customerId, onAccountKind: 'anzahlung' }, 'adv'));
  must(allocatePayment(t.ctx, { paymentId: adv.paymentId, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al' }));
  const cleared = accountBalance(t.store, t.workspaceId, '2200');
  assert.equal(release(t.ctx, detail(t, adv.paymentId).allocations[0].id, 'r1').why, 'anzahlung_vat');
  assert.equal(accountBalance(t.store, t.workspaceId, '2200'), cleared);

  // A paid invoice, credited, and the credit paid out: the payout is a refund, the invoice's money is gone.
  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i2' });
  const p2 = must(pay(t, { allocations: [{ documentId: inv2.id, amountMinor: GROSS_MINOR }] }, 'p2'));
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv2.id, idempotencyKey: 'cn' }), 'cn');
  const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.creditNoteId;
  must(issueCreditNote(t.ctx, { creditNoteId: cnId, idempotencyKey: 'cni' }), 'issue cn');
  const alloc2 = detail(t, p2.paymentId).allocations[0];
  assert.equal(alloc2.notReleasable, null, 'credited, but nothing paid out: the payment can come off');
  const out = must(pay(t, { direction: 'outgoing', allocations: [{ documentId: cnId, amountMinor: GROSS_MINOR }] }, 'out'), 'payout');
  assert.equal(release(t.ctx, alloc2.id, 'r2').why, 'refunded');
  assert.equal(release(t.ctx, detail(t, out.paymentId).allocations[0].id, 'r3').why, 'refund');
});

test('a reversed payment settles nothing, and reversing after a release leaves the freed invoice alone', () => {
  const { t, a, b, paymentId } = twoInvoices();
  const idB = allocOn(t, paymentId, b.id).id;
  must(release(t.ctx, allocOn(t, paymentId, a.id).id, 'r'));
  const other = must(pay(t, { allocations: [{ documentId: a.id, amountMinor: GROSS_MINOR }] }, 'p2'));
  const rev = must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rev' }));
  assert.deepEqual(rev.documents.map((d) => d.id), [b.id], 'only what the payment still settled is reopened');
  assert.equal(status(t, a.id), 'settled', 'paid by the other payment');
  assert.equal(status(t, b.id), 'issued');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 54050);
  assert.equal(release(t.ctx, idB, 'r2').error, 'already_reversed');
  assert.ok(other.paymentId);
});

test('the period of the payment is asked: closed refuses; under vereinnahmte Entgelte a filed return refuses, under vereinbarte it does not', () => {
  for (const [timing, reason, wants] of [['soll', null, false], ['soll', 'vat_filed', true], ['ist', 'vat_filed', false]]) {
    const { t, a, paymentId } = twoInvoices({ timing, realPeriods: true });
    const id = allocOn(t, paymentId, a.id).id;
    must(lockPeriod(t.ctx, { period: '2026-07', kind: 'hard', idempotencyKey: 'l' }), 'lock');
    // The seal `vat_mark_filed` writes, set by hand: the reason is reserved to that verb.
    if (reason !== null) t.store.db.prepare("UPDATE period_lock SET reason = ?, own_kind = 'none', own_reason = NULL WHERE workspace_id = ?").run(reason, t.workspaceId);
    const later = t.at('2026-08-05T00:00:00.000Z', { realPeriods: true });
    const r = release(later, id);
    assert.equal(r.ok, wants, `${timing}/${reason}: ${JSON.stringify(r)}`);
    if (!wants) {
      assert.equal(r.error, 'period_locked');
      assert.equal(rows(t).length, 2);
      assert.equal(status(t, a.id), 'settled');
    }
  }
});

test('Ist: the stamp is taken back where it stands, so the paid-portion VAT of the invoice is zero again', () => {
  const { t, a, b, paymentId } = twoInvoices({ timing: 'ist' });
  must(release(t.ctx, allocOn(t, paymentId, a.id).id));
  const sum = (doc) => t.store.db.prepare('SELECT SUM(tax_base_minor) AS base, SUM(tax_amount_minor) AS tax, COUNT(DISTINCT recognized_at) AS days FROM payment_allocation WHERE workspace_id = ? AND target_id = ?').get(t.workspaceId, doc);
  assert.deepEqual({ ...sum(a.id) }, { base: 0, tax: 0, days: 1 });
  assert.equal(sum(b.id).tax, 4050);
});

test('the readers that count rows or days see only what stands', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', dueDate: '2026-07-20' });
  const late = must(pay({ ...t, ctx: t.at('2026-09-01T00:00:00.000Z') }, { date: '2026-09-01', allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }] }, 'late'));
  must(release(t.ctx, detail(t, late.paymentId).allocations[0].id));
  must(pay(t, { date: '2026-07-20', allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }] }, 'right'));
  assert.equal(status(t, inv.id), 'settled');
  assert.deepEqual(readDelayHistory(t.ctx, '2026-12-31').pooled, [0], 'paid on the due day, not in September');
  assert.deepEqual(dsoFigure(t.ctx, { from: '2026-07-01', to: '2026-07-31' }), { days: 1, invoices: 1 });
  assert.equal(dsoFigure(t.ctx, { from: '2026-09-01', to: '2026-09-30' }).invoices, 0);
});

test('two connections: whoever is second under the lock is refused, and nothing of it is written or remembered', () => {
  for (const [what, interloper, error] of [
    ['release', (b, id) => must(release(b, id, 'other')), 'already_released'],
    ['reverse', (b, id, paymentId) => must(reversePayment(b, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'other' })), 'already_reversed'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'till-release-race-'));
    const location = join(dir, 'book.db');
    const { t, a, paymentId } = twoInvoices({ location });
    const storeB = new SqliteStore({ location, clock: t.clock });
    try {
      const B = makeContext(storeB, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: t.workspaceId, ids: systemIdGen }) });
      const id = allocOn(t, paymentId, a.id).id;
      const orig = t.store.tx.bind(t.store);
      let armed = true;
      t.store.tx = (fn) => {
        if (armed) {
          armed = false;
          interloper(B, id, paymentId);
        }
        return orig(fn);
      };
      const mine = release(t.ctx, id, 'mine');
      assert.equal(mine.error, error, `${what}: ${JSON.stringify(mine)}`);
      assert.equal(rows(t).filter((r) => r.releases_allocation_id !== null).length, what === 'release' ? 1 : 0);
      assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND verb = 'release_payment_allocation'").get(t.workspaceId).n, what === 'release' ? 1 : 0);
    } finally {
      t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a second customer sees nothing of it', () => {
  const { t, a, paymentId } = twoInvoices();
  const other = addCustomer(t.ctx, 'Beispiel GmbH', 'c9');
  must(release(t.ctx, allocOn(t, paymentId, a.id).id));
  const foreign = issueInvoice(t.ctx, { contactId: other, key: 'f' });
  const no = allocatePayment(t.ctx, { paymentId, allocations: [{ documentId: foreign.id, amountMinor: 1000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al' });
  assert.equal(no.error, 'allocation_counterparty_mismatch');
});

test('the customer history and the question what paid an invoice name only what stands', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', dueDate: '2026-07-20' });
  const other = issueInvoice(t.ctx, { contactId: t.customerId, key: 'o' });
  const settle = { allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }] };
  const wrong = must(pay({ ...t, ctx: t.at('2026-09-01T00:00:00.000Z') }, { ...settle, date: '2026-09-01' }, 'wrong'));
  must(release(t.ctx, detail(t, wrong.paymentId).allocations[0].id));
  const paid = () => must(customerBalance(t.ctx, { customerId: t.customerId, asOf: '2026-12-31', history: true }), 'balance').history.filter((h) => h.kind === 'payment');
  assert.deepEqual(paid(), [], 'taken off: no payment of 0.00 in the history');
  const right = must(pay(t, { ...settle, date: '2026-07-20' }, 'right'));
  assert.deepEqual(paid().map((h) => [h.paymentId, h.amountMinor]), [[right.paymentId, GROSS_MINOR]]);
  const asked = suggestPaymentMatches(t.ctx, { documentIds: [inv.id, other.id], amountMinor: GROSS_MINOR, counterpartyId: t.customerId });
  assert.equal(asked.error, 'documents_not_payable', JSON.stringify(asked));
  assert.deepEqual(asked.documents.map((d) => [d.documentId, d.reason, d.paidOn, d.paymentId]), [[inv.id, 'paid', '2026-07-20', right.paymentId]]);
});

test('the reason is kept on the row and nowhere else, needs a character one can see, and has an end', () => {
  const { t, a, b, paymentId } = twoInvoices();
  must(settingsSet(t.ctx, { key: 'payments.release_reason', value: 'required', reason: 'Weisung', idempotencyKey: 's' }));
  const id = allocOn(t, paymentId, a.id).id;
  assert.equal(release(t.ctx, id, 'r', { reason: ' \u200b ' }).error, 'reason_required');
  assert.equal(release(t.ctx, id, 'r', { reason: 'x'.repeat(501) }).maxLength, 500);
  const said = 'Frau Beispiel rief an, es war ihre private Rechnung';
  const input = { workspaceId: t.workspaceId, allocationId: id, reason: said, intent: PAYMENT_INTENTS.release, idempotencyKey: 'verb' };
  const first = must(getAction('release_payment_allocation').run(t.deps, input), 'verb');
  assert.deepEqual(getAction('release_payment_allocation').run(t.deps, { ...input, reason: 'Falsche Rechnung' }), first, 'other words, the same act');
  // Whatever an erasure has to sweep: the stored answers, the argument hashes and the audit chain never held the sentence.
  const holding = t.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")
    .all()
    .map((x) => x.name)
    .filter((name) => t.store.db.prepare(`SELECT * FROM "${name}"`).all().some((row) => Object.values(row).some((v) => typeof v === 'string' && v.includes('Frau Beispiel'))));
  assert.deepEqual(holding, ['payment_allocation']);
  assert.throws(() => t.store.db.prepare("UPDATE payment_allocation SET release_reason = 'anders' WHERE releases_allocation_id = ?").run(id), /immutable/);
  assert.equal(allocOn(t, paymentId, b.id).amountMinor, 54050);
});

test('an agent hears that a reason is wanted before its release becomes a proposal nobody could approve', () => {
  const { t, a, paymentId } = twoInvoices();
  const allocationId = allocOn(t, paymentId, a.id).id;
  const send = (over = {}) => handleRest('release_payment_allocation', { workspaceId: t.workspaceId, allocationId, intent: PAYMENT_INTENTS.release, idempotencyKey: 'ag', ...over }, { ...t.deps, actor: 'agent' }).body;
  must(settingsSet(t.ctx, { key: 'payments.release_reason', value: 'required', reason: 'Weisung', idempotencyKey: 's' }));
  assert.equal(send().error, 'reason_required');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0);
  const drafted = send({ reason: 'Falsche Rechnung' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(rows(t).length, 2, 'nothing moves before a person says yes');
  must(getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId }), 'approve');
  assert.equal(detail(t, paymentId).releasedAllocations[0].releaseReason, 'Falsche Rechnung');
});

test('under one key the reason of a waiting release is never added or dropped unseen; other words are the same proposal', () => {
  const { t, a, b, paymentId } = twoInvoices();
  const send = (id, key, over = {}) => handleRest('release_payment_allocation', { workspaceId: t.workspaceId, allocationId: allocOn(t, paymentId, id).id, intent: PAYMENT_INTENTS.release, idempotencyKey: key, ...over }, { ...t.deps, actor: 'agent' }).body;
  const plain = send(a.id, 'plain');
  assert.equal(plain.drafted, true, JSON.stringify(plain));
  const added = send(a.id, 'plain', { reason: 'Falsche Rechnung' });
  assert.deepEqual([added.error, added.fields, added.actionId], ['idempotency_key_conflict', ['reason'], plain.actionId]);
  const said = send(b.id, 'said', { reason: 'Falsche Rechnung' });
  assert.deepEqual([send(b.id, 'said').error, send(b.id, 'said').fields], ['idempotency_key_conflict', ['reason']]);
  assert.equal(send(b.id, 'said', { reason: 'Auf die falsche Rechnung gebucht' }).actionId, said.actionId);
  // Where `reason` is only audited, it is still no part of the call.
  const set = (over = {}) => handleRest('settings_set', { workspaceId: t.workspaceId, key: 'payments.duplicate_check', value: 'warn', idempotencyKey: 'set', ...over }, { ...t.deps, actor: 'agent' }).body;
  const first = set();
  if (first.drafted === true) assert.equal(set({ reason: 'Weisung' }).actionId, first.actionId);
});

test('a payment that names no customer is refused: nobody would own the freed money', () => {
  const { t, a, paymentId } = twoInvoices();
  // An older book holds payments without a customer; the column is frozen once written, so the row goes in as it stood there.
  const copy = (table, from, over) => {
    const row = { ...t.store.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(from), ...over };
    t.store.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  copy('payment', paymentId, { id: 'pay_unnamed', counterparty_id: null, counterparty_kind: null, idempotency_key: 'old' });
  copy('payment_allocation', allocOn(t, paymentId, a.id).id, { id: 'palloc_unnamed', payment_id: 'pay_unnamed' });
  const before = counts(t.store, t.workspaceId);
  const no = release(t.ctx, 'palloc_unnamed');
  assert.deepEqual([no.error, no.why], ['release_not_possible', 'no_counterparty']);
  assert.equal(detail(t, 'pay_unnamed').allocations[0].notReleasable.why, 'no_counterparty');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});
