// The book of the critic of the run baseline (docs/critics/run-baseline.md). One file, opened by one or two builds of
// TILL at once: the one under test and, when given, the real older one (no hand-written "old run"). Synthetic data only.
//   RUN_BASELINE_DIST  the build under test (default: this checkout's dist)
//   RUN_BASELINE_OLD   the dist of a build from before the rule; the upgrade probes are skipped without it

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { oldStockAccount } from './run-baseline-helpers.mjs';

export const DIST = resolve(process.env.RUN_BASELINE_DIST ?? 'dist');
export const OLD = process.env.RUN_BASELINE_OLD === undefined ? null : resolve(process.env.RUN_BASELINE_OLD);
export const HAS_RULE = existsSync(join(DIST, 'core/inventory/stockAccount.js'));
export const must = (r, what = '') => (assert.equal(r.ok, true, `${what} ${JSON.stringify(r).slice(0, 700)}`), r);

export async function build(dist) {
  const load = (p) => import(pathToFileURL(join(dist, p)).href);
  const [store, context, setup, sales, po, ledger, inventory, procurement, settings, periods] = await Promise.all([
    'core/store/sqlite-store.js', 'core/context.js', 'core/setup/index.js', 'core/sales/index.js', 'core/purchase/purchaseOrders.js',
    'core/ledger/index.js', 'core/inventory/index.js', 'core/procurement/index.js', 'core/settings/index.js', 'core/ledger/periods.js',
  ].map(load));
  return { dist, load, store, context, setup, sales, po, ledger, inventory, procurement, settings, periods };
}

/** Numbers that run on across processes and builds, so two connections to one file never mint one id twice. */
export function sequence(prefix = 'k') {
  let n = 0;
  return { next: (p) => `${p}_${prefix}${String((n += 1)).padStart(7, '0')}` };
}
export function runningClock(from = '2027-01-10T08:00:00.000Z') {
  let at = Date.parse(from);
  return { now: () => new Date((at += 1000)).toISOString() };
}
export function random(seed) {
  let a = (seed * 2654435761) >>> 0;
  return (lo, hi) => {
    a = (a + 0x9e3779b9) >>> 0;
    let z = a;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return lo + (((z ^ (z >>> 15)) >>> 0) % (hi - lo + 1));
  };
}

export function newFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-rb-'));
  return { file: join(dir, 'book.db'), clean: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A company on a fresh file (or in memory), made by `b`. `goods`: how many items; `method` for all of them. */
export function company(b, { file, method = 'weighted_average', goods = 1, clock = runningClock(), ids = sequence(), store, name = 'Muster AG' } = {}) {
  const st = store ?? new b.store.SqliteStore({ clock, ...(file === undefined ? {} : { location: file }) });
  const ws = b.setup.createWorkspace({ store: st, clock, ids }, { name }).workspaceId;
  const c = open(b, { store: st, clock, ids, ws });
  c.place = must(b.inventory.inventoryEnsureDefaultLocation(c.ctx)).location.id;
  c.vendor = must(b.sales.createContact(c.ctx, { partyRole: 'vendor', name: 'Lieferant', idempotencyKey: c.key() })).contact.id;
  c.goods = Array.from({ length: goods }, (_, i) => {
    const id = must(b.sales.createItem(c.ctx, { name: `Ware ${i + 1}`, defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: c.key() })).item.id;
    if (method !== 'weighted_average') must(b.inventory.inventoryValuationSetItemMethod(c.ctx, { itemId: id, method, effectiveFrom: '2026-01-01', idempotencyKey: c.key() }));
    return id;
  });
  return c;
}

/** The same company through a build (another connection when `file` is given). */
export function open(b, { store, file, clock, ids, ws, place, vendor, goods }) {
  const st = store ?? new b.store.SqliteStore({ clock, location: file });
  const ctx = b.context.makeContext(st, { workspaceId: ws, actor: 'user_1', clock, ids, periods: b.ledger.makePeriodPort({ store: st, workspaceId: ws }) });
  const db = st.db;
  const key = () => ids.next('key');
  // The models post and reverse in any order, to try the arithmetic there too; by default that is refused (§12.1). An older build has no such setting.
  b.settings.settingsSet(ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: 'any-order' });
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  const c = {
    b, store: st, clock, ids, ws, ctx, db, key, acc, place, vendor, goods,
    receive(qty, price, date, { item = c.goods[0], place: at = c.place } = {}) {
      const po = must(b.po.poUpsert(ctx, { supplierContactId: c.vendor, lines: [{ itemId: item, qty, unitPriceRappen: price }], idempotencyKey: key() }));
      must(b.po.poSend(ctx, { poId: po.poId, idempotencyKey: key() }));
      const poLineId = db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ws, po.poId).id;
      const gr = must(b.procurement.goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: date, defaultLocationId: at, idempotencyKey: key() })).goodsReceipt;
      must(b.procurement.goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: key() }));
      must(b.procurement.goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: key() }));
      return { grId: gr.id, line: must(b.procurement.goodsReceiptGet(ctx, { grId: gr.id })).goodsReceipt.lines[0].id };
    },
    sell: (qty, date, { item = c.goods[0], place: at = c.place } = {}) =>
      must(b.inventory.inventoryMove(ctx, { itemId: item, locationId: at, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: key() })),
    freight(lines, amount, date, { on = '1200', ...more } = {}) {
      const v = must(b.procurement.landedCostVoucherCreate(ctx, {
        costLines: [{ componentType: 'freight', amountMinor: amount }], targetGrLineIds: [lines].flat(), effectiveDate: date, allocationMethod: 'by_value',
        inventoryAccountId: acc(on), clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(), ...more,
      }), 'voucher').voucher;
      must(b.procurement.landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: key() }), 'confirm');
      return v.id;
    },
    unfreight: (voucherId) => must(b.procurement.landedCostReverse(ctx, { voucherId, idempotencyKey: key() }), 'unfreight'),
    /** Rappen onto the account (negative: off it), against 4200 unless said otherwise. */
    byHand: (amount, date, { on = '1200', against = '4200', description = 'Von Hand' } = {}) =>
      must(b.ledger.postEntry(ctx, {
        date, source: 'manual', description, idempotencyKey: key(),
        lines: amount > 0 ? [{ account: acc(on), debit: amount }, { account: acc(against), credit: amount }] : [{ account: acc(against), debit: -amount }, { account: acc(on), credit: -amount }],
      }), 'by hand').entryId,
    tryDraft: (asOf, more = {}) => b.inventory.inventoryValuationCreate(ctx, { asOf, idempotencyKey: key(), ...more }),
    tryPost: (runId, idempotencyKey = key()) => b.inventory.inventoryValuationPost(ctx, { runId, idempotencyKey }),
    run: (asOf, more = {}) => must(c.tryPost(must(c.tryDraft(asOf, more), 'draft').run.id), 'post').run,
    unrun: (runId) => must(b.inventory.inventoryValuationReverse(ctx, { runId, idempotencyKey: key() }), 'unrun').run,
    report: (asOf) => must(b.inventory.inventoryReconciliationReport(ctx, { asOf })),
    /** The stock account moves with a reason; where TILL refuses, as an older version moved it. */
    set(k, value) {
      const r = b.settings.settingsSet(ctx, { key: k, value, idempotencyKey: key(), ...(k === 'inventory.control_account' ? { reason: 'Probe' } : {}) });
      return r.error === 'stock_account_in_use' ? oldStockAccount({ db, ws, shared: { clock, ids } }, value) : must(r);
    },
    ledger: (asOf = '2099-12-31', number = '1200') => db.prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`).get(ws, acc(number), asOf).n,
    stock: (asOf = '2099-12-31') => must(b.inventory.inventoryValuationReport(ctx, { asOf })).totalValueRappen,
    /** The same book through another build, on a connection of its own. */
    through: (other, at) => open(other, { file: at, clock, ids, ws, place: c.place, vendor: c.vendor, goods: c.goods }),
  };
  return c;
}
