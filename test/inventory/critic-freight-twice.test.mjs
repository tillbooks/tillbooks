// Critic of `claude/fix-freight-twice` (6b4dd8e45), written from the rule alone by a non-author: after a run the stock
// account holds the stock value, plus what a person booked there. Report: docs/critics/freight-twice.md.
//
// Adapted to the rule of J06 §12 on `claude/fix-run-baseline`: nothing is skipped or `todo` any more, and in one probe the
// entry made by hand is counted at the run, the stated step the report asks for. Every figure is the critic's.
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { poSend, poUpsert } from '../../dist/core/purchase/purchaseOrders.js';
import { lockPeriod, makePeriodPort, postEntry } from '../../dist/core/ledger/index.js';
import * as inventory from '../../dist/core/inventory/index.js';
import * as procurement from '../../dist/core/procurement/index.js';
import { oldFreight } from './run-baseline-helpers.mjs';

const door = await import('../../dist/core/ledger/postingRules/door.js').catch(() => ({}));

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const END = '2026-12-31';

/** A clock that runs: two runs of one instant would be told apart by their id only. */
function ticking() {
  let at = Date.parse('2026-12-20T00:00:00.000Z');
  return { now: () => new Date((at += 1000)).toISOString() };
}

function book(method = 'weighted_average', shared = {}) {
  const clock = shared.clock ?? ticking();
  const ids = shared.ids ?? sequenceIdGen();
  const store = shared.store ?? new SqliteStore({ clock });
  const ws = createWorkspace({ store, clock, ids }, { name: 'Muster AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId: ws, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId: ws }) });
  let n = 0;
  const key = () => `c${(n += 1)}`;
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  const locationId = must(inventory.inventoryEnsureDefaultLocation(ctx)).location.id;
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant', idempotencyKey: key() })).contact.id;
  const itemId = must(createItem(ctx, { name: 'Ware', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: key() })).item.id;
  if (method !== 'weighted_average') must(inventory.inventoryValuationSetItemMethod(ctx, { itemId, method, effectiveFrom: '2026-01-01', idempotencyKey: key() }));
  const draft = (asOf) => must(inventory.inventoryValuationCreate(ctx, { asOf, idempotencyKey: key() })).run;
  const post = (runId, idempotencyKey = key()) => must(inventory.inventoryValuationPost(ctx, { runId, idempotencyKey })).run;
  return {
    shared: { clock, ids, store },
    ctx, db: store.db, ws, acc, key,
    draft,
    post,
    run: (asOf) => post(draft(asOf).id),
    unrun: (run) => must(inventory.inventoryValuationReverse(ctx, { runId: run.id, idempotencyKey: key() })),
    /** The run every release before the repair posted: it books the freight a second time. */
    doublingRun: (asOf, delta) => {
      const run = draft(asOf);
      const lines = [{ account: acc('1200'), debit: delta }, { account: acc('4200'), credit: delta }];
      const entry = must(door.postEventInternalChecked(ctx, 'inventory valuation posted', { date: asOf, source: 'inventory_valuation', lines, idempotencyKey: key() }, 'inventory_valuation_post_internal'));
      store.db.prepare("UPDATE inventory_valuation_run SET status = 'posted', delta_rappen = ?, journal_entry_id = ?, posted_at = ? WHERE workspace_id = ? AND id = ?").run(delta, entry.entryId, clock.now(), ws, run.id);
    },
    receive: (qty, unitPriceRappen, date) => {
      const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId, qty, unitPriceRappen }], idempotencyKey: key() }));
      must(poSend(ctx, { poId: po.poId, idempotencyKey: key() }));
      const poLineId = store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ws, po.poId).id;
      const gr = must(procurement.goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: date, defaultLocationId: locationId, idempotencyKey: key() })).goodsReceipt;
      must(procurement.goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: key() }));
      must(procurement.goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: key() }));
      return must(procurement.goodsReceiptGet(ctx, { grId: gr.id })).goodsReceipt.lines[0].id;
    },
    sell: (qty, date) => must(inventory.inventoryMove(ctx, { itemId, locationId, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: key() })),
    freight: (line, amountMinor, date, account = '1200') => {
      const v = must(procurement.landedCostVoucherCreate(ctx, {
        costLines: [{ componentType: 'freight', amountMinor }], targetGrLineIds: [line], effectiveDate: date, allocationMethod: 'by_value',
        inventoryAccountId: acc(account), clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(),
      })).voucher;
      must(procurement.landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: key() }));
      return v.id;
    },
    unfreight: (voucherId) => must(procurement.landedCostReverse(ctx, { voucherId, idempotencyKey: key() })),
    manual: (debit, credit, amount, date) => must(postEntry(ctx, { date, source: 'manual', lines: [{ account: acc(debit), debit: amount }, { account: acc(credit), credit: amount }], idempotencyKey: key() })),
    lock: (period) => must(lockPeriod(ctx, { period, kind: 'hard', idempotencyKey: key() })),
    ledger: (asOf = END, number = '1200') =>
      store.db.prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
      ).get(ws, acc(number), asOf).n,
    stock: (asOf = END) => must(inventory.inventoryValuationReport(ctx, { asOf })).totalValueRappen,
  };
}

/** 100 pieces at 10.00, counted by a run at the end of October. */
function started(method, shared) {
  const b = book(method, shared);
  const line = b.receive(100, 1000, '2026-10-05');
  const run = b.run('2026-10-31');
  return { ...b, line, first: run };
}

function generator(seed) {
  let s = seed;
  return (from, to) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + (((t ^ (t >>> 14)) >>> 0) % (to - from + 1));
  };
}

for (const method of ['weighted_average', 'fifo']) {
  test(`${method}: 40 random books, freight before, between and after runs, never sold out, runs taken back from the last: ledger = stock after every run`, () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const pick = generator(seed * 7919);
      const b = book(method);
      let left = pick(2, 60);
      const lines = [b.receive(left, pick(50, 3000), '2026-01-01')];
      const vouchers = [];
      const runs = [];
      for (let month = 1; month <= 11; month += 1) {
        const day = (d) => `2026-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        if (pick(1, 3) === 1) { const qty = pick(1, 60); lines.push(b.receive(qty, pick(50, 3000), day(6))); left += qty; }
        if (left > 1 && pick(1, 2) === 1) { const qty = pick(1, left - 1); b.sell(qty, day(10)); left -= qty; }
        if (lines.length > 0 && pick(1, 2) === 1) vouchers.push(b.freight(lines.splice(pick(0, lines.length - 1), 1)[0], pick(1, 60000), day(15)));
        if (vouchers.length > 0 && pick(1, 5) === 1) b.unfreight(vouchers.splice(pick(0, vouchers.length - 1), 1)[0]);
        if (runs.length > 0 && pick(1, 6) === 1) b.unrun(runs.pop());
        if (pick(1, 2) === 1) {
          runs.push(b.run(day(28)));
          assert.equal(b.ledger(day(28)), b.stock(day(28)), `seed ${seed}, run on ${day(28)}`);
        }
      }
      b.run(END);
      assert.equal(b.ledger(), b.stock(), `seed ${seed}, year end`);
    }
  });
}

test('a book an older version doubled: the next run takes the 450.00 off once (the author\'s own test of this stops at already_allocated)', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  b.doublingRun('2026-11-30', 45000);
  assert.equal(b.ledger(), 190000);
  assert.equal(b.run(END).deltaRappen, -45000);
  assert.equal(b.ledger(), 145000);
  assert.equal(b.run(END).deltaRappen, 0);
});

test('a locked October, a replayed post and freight of another company change nothing', () => {
  const b = started();
  b.lock('2026-10');
  const other = started('weighted_average', b.shared);
  other.freight(other.line, 7700, '2026-11-15');
  b.freight(b.line, 45000, '2026-11-15');
  const draft = b.draft('2026-11-30');
  b.post(draft.id, 'same');
  b.post(draft.id, 'same');
  assert.equal(b.ledger(), 145000);
  other.run(END);
  assert.equal(other.ledger(), 107700);
});

test('new with the repair: freight 450.00, all sold, run, freight taken back, 50 new pieces: 500.00', () => {
  const b = book();
  const voucher = b.freight(b.receive(100, 1000, '2026-10-05'), 45000, '2026-10-06');
  b.sell(100, '2026-10-20');
  b.run('2026-10-31');
  b.receive(50, 1000, '2026-11-10');
  b.unfreight(voucher);
  b.run(END);
  assert.equal(b.ledger(), 50000);
});

test('new with the repair: the freight was taken off by hand (4200 to 1200) before the run: 1450.00', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  const { entryId } = b.manual('4200', '1200', 45000, '2026-11-16');
  const draft = must(inventory.inventoryValuationCreate(b.ctx, { asOf: END, stockEntries: [{ entryId, counts: true }], idempotencyKey: 'counted' })).run;
  b.post(draft.id);
  assert.equal(b.ledger(), 145000);
});

test('a draft that takes a doubled freight off says so', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  b.doublingRun('2026-11-30', 45000);
  b.receive(60, 1000, '2026-12-05');
  const draft = b.draft(END);
  assert.equal(draft.deltaRappen, 15000, '600.00 of new goods less 450.00 of old freight');
  assert.match(JSON.stringify(draft), /45000/, 'the 450.00 is somewhere in what the person reads');
});

test('the class: all sold, the run books the account to 0.00', () => {
  const b = started();
  b.sell(100, '2026-11-05');
  b.run(END);
  assert.equal(b.ledger(), 0);
});

test('the class: a run that is not the last one is taken back', () => {
  const b = started();
  b.receive(30, 1000, '2026-11-05');
  b.run('2026-11-30');
  must(settingsSet(b.ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' }));
  b.unrun(b.first);
  b.run(END);
  assert.equal(b.ledger(), 130000);
});

test('the class: a voucher on 1170 is never booked twice: the book has two stock accounts and gets no run (since 24.12.2026)', () => {
  const b = started();
  // Such a voucher is refused since the owner's word of 23.12.2026; older books hold them.
  oldFreight(b, b.line, 45000, '2026-11-15', { account: '1170' });
  assert.throws(() => b.run(END), /several_stock_accounts/);
  assert.equal(b.ledger() + b.ledger(END, '1170'), 145000);
});
