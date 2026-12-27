// The book the run-baseline tests stand on (J06 §12): what a valuation run books is the stock value less what TILL's own
// entries, and the entries counted as stock value, left on the stock account. Synthetic data only.

import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { poSend, poUpsert } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort, postEntry } from '../../dist/core/ledger/index.js';
import { postEventInternalChecked } from '../../dist/core/ledger/postingRules/door.js';
import * as inventory from '../../dist/core/inventory/index.js';
import * as procurement from '../../dist/core/procurement/index.js';
import { settingsReset, settingsSet } from '../../dist/core/settings/index.js';

export const must = (r, what = '') => (assert.equal(r.ok, true, `${what} ${JSON.stringify(r).slice(0, 600)}`), r);
export const END = '2026-12-31';

/** A clock that runs, or one that stands still (`frozen`): the order of two acts must not hang on it. */
export function clockOf(frozen = false) {
  let at = Date.parse('2026-12-20T00:00:00.000Z');
  return { now: () => new Date(frozen ? at : (at += 1000)).toISOString() };
}

export function generator(seed) {
  let s = seed;
  return (from, to) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + (((t ^ (t >>> 14)) >>> 0) % (to - from + 1));
  };
}

/** The setting as every version before 24.12.2026 moved it (null: reset), whatever stands on the old account: its row and one of history. */
export function oldStockAccount({ db, ws, shared: { clock, ids } }, number) {
  const key = 'inventory.control_account';
  const was = db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, key);
  const json = number === null ? null : JSON.stringify(number);
  const at = clock.now();
  db.prepare('DELETE FROM workspace_setting WHERE workspace_id = ? AND key = ?').run(ws, key);
  if (json !== null) db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'user_1')").run(ws, key, json, at);
  db.prepare("INSERT INTO workspace_setting_change (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, '', 'user_1', ?)")
    .run(ids.next('wsc'), ws, key, json === null ? 'reset' : 'set', was?.v ?? null, json, at);
}

/** Moves the setting for a test about books with several stock accounts: as a person may, with a reason; where TILL refuses, as an older version did. */
export function moveStockAccount(b, number) {
  const input = { key: 'inventory.control_account', reason: 'Probe', idempotencyKey: b.key() };
  const r = number === null ? settingsReset(b.ctx, input) : settingsSet(b.ctx, { ...input, value: number });
  if (r.error === 'stock_account_in_use') return oldStockAccount(b, number);
  return must(r, 'setting');
}

/**
 * A voucher as every version before 24.12.2026 took it: on any account, whatever the setting names. Today's create and confirm
 * book it on the account they accept (the setting is lent to them behind its history), then its rows go to `account`.
 */
export function oldFreight({ ctx, db, ws, acc, key }, lines, amountMinor, date, { account = '1200', componentType = 'freight', ...more } = {}) {
  const setting = "workspace_id = ? AND key = 'inventory.control_account'";
  const was = db.prepare(`SELECT * FROM workspace_setting WHERE ${setting}`).get(ws);
  const lend = (number) => {
    db.prepare(`DELETE FROM workspace_setting WHERE ${setting}`).run(ws);
    db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'inventory.control_account', ?, '2026-01-01T00:00:00.000Z', 'user_1')").run(ws, JSON.stringify(number));
  };
  const book = (on) => {
    lend(on);
    return procurement.landedCostVoucherCreate(ctx, {
      costLines: [{ componentType, amountMinor }], targetGrLineIds: [lines].flat(), effectiveDate: date, allocationMethod: 'by_value',
      clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(), ...more,
    });
  };
  let made = book(account);
  if (made.error === 'setting_names_other_account') made = book(made.settingShouldName.accountNumber);
  const { id, inventoryAccountId } = must(made, 'voucher').voucher;
  must(procurement.landedCostAllocateConfirm(ctx, { voucherId: id, idempotencyKey: key() }), 'confirm');
  db.prepare(`DELETE FROM workspace_setting WHERE ${setting}`).run(ws);
  if (was !== undefined) db.prepare(`INSERT INTO workspace_setting (${Object.keys(was).join(', ')}) VALUES (${Object.keys(was).map(() => '?').join(', ')})`).run(...Object.values(was));
  if (inventoryAccountId !== acc(account)) {
    const guards = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'").all();
    for (const g of guards) db.exec(`DROP TRIGGER "${g.name}"`);
    db.prepare('UPDATE journal_line SET account_id = ? WHERE account_id = ? AND entry_id = (SELECT journal_entry_id FROM landed_cost_voucher WHERE id = ?)').run(acc(account), inventoryAccountId, id);
    for (const g of guards) db.exec(g.sql);
    db.prepare('UPDATE landed_cost_voucher SET inventory_account_id = ? WHERE id = ?').run(acc(account), id);
  }
  return id;
}

/** One company with goods under `method`. `shared`: a second company on the same file. */
export function company({ method = 'weighted_average', items = 1, frozen = false, shared = {} } = {}) {
  const clock = shared.clock ?? clockOf(frozen);
  const ids = shared.ids ?? sequenceIdGen();
  const store = shared.store ?? new SqliteStore({ clock });
  const ws = createWorkspace({ store, clock, ids }, { name: 'Muster AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId: ws, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId: ws }) });
  const db = store.db;
  let n = 0;
  const key = () => `b${(n += 1)}`;
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  const locationId = must(inventory.inventoryEnsureDefaultLocation(ctx)).location.id;
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant', idempotencyKey: key() })).contact.id;
  if (method === 'standard_cost') must(inventory.inventoryValuationMethodSetEnabled(ctx, { method, enabled: true, idempotencyKey: key() }));
  const itemIds = Array.from({ length: items }, (_, i) => {
    const id = must(createItem(ctx, { name: `Ware ${i + 1}`, defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: key() })).item.id;
    if (method !== 'weighted_average') must(inventory.inventoryValuationSetItemMethod(ctx, { itemId: id, method, effectiveFrom: '2026-01-01', ...(method === 'standard_cost' ? { standardCostMinor: 1000 } : {}), idempotencyKey: key() }));
    return id;
  });
  const b = {
    shared: { clock, ids, store }, ctx, db, ws, key, acc, itemIds, locationId,
    receive: (qty, unitPriceRappen, date, itemId = itemIds[0]) => {
      const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId, qty, unitPriceRappen }], idempotencyKey: key() }));
      must(poSend(ctx, { poId: po.poId, idempotencyKey: key() }));
      const poLineId = db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ws, po.poId).id;
      const gr = must(procurement.goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: date, defaultLocationId: locationId, idempotencyKey: key() })).goodsReceipt;
      must(procurement.goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: key() }));
      must(procurement.goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: key() }));
      return must(procurement.goodsReceiptGet(ctx, { grId: gr.id })).goodsReceipt.lines[0].id;
    },
    sell: (qty, date, itemId = itemIds[0]) => must(inventory.inventoryMove(ctx, { itemId, locationId, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: key() })),
    /** `account`: a voucher of an older version, which took any account (`oldFreight`). */
    freight: (lines, amountMinor, date, { account, componentType = 'freight', ...more } = {}) => {
      if (account !== undefined) return oldFreight(b, lines, amountMinor, date, { account, componentType, ...more });
      const v = must(procurement.landedCostVoucherCreate(ctx, {
        costLines: [{ componentType, amountMinor }], targetGrLineIds: [lines].flat(), effectiveDate: date, allocationMethod: 'by_value',
        inventoryAccountId: acc('1200'), clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(), ...more,
      })).voucher;
      must(procurement.landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: key() }));
      return v.id;
    },
    unfreight: (voucherId) => must(procurement.landedCostReverse(ctx, { voucherId, idempotencyKey: key() })),
    manual: (debit, credit, amount, date, description = 'Von Hand') =>
      must(postEntry(ctx, { date, source: 'manual', description, lines: [{ account: acc(debit), debit: amount }, { account: acc(credit), credit: amount }], idempotencyKey: key() })).entryId,
    tryDraft: (asOf, more = {}) => inventory.inventoryValuationCreate(ctx, { asOf, idempotencyKey: key(), ...more }),
    draft: (asOf, more = {}) => must(b.tryDraft(asOf, more), 'draft').run,
    post: (runId) => must(inventory.inventoryValuationPost(ctx, { runId, idempotencyKey: key() }), 'post').run,
    run: (asOf, more = {}) => b.post(b.draft(asOf, more).id),
    /** Runs may be posted and reversed out of order: the arithmetic of §12 has to hold there too. By default they are refused (§12.1). */
    outOfOrder: () => must(settingsSet(ctx, { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: key() }), 'setting'),
    unrun: (run) => must(inventory.inventoryValuationReverse(ctx, { runId: run.id, idempotencyKey: key() }), 'reverse').run,
    get: (run) => must(inventory.inventoryValuationGet(ctx, { runId: run.id })).run,
    check: (period) => inventory.inventoryReconciliationCheck(ctx, { period }),
    report: (asOf) => must(inventory.inventoryReconciliationReport(ctx, { asOf })),
    /**
     * A run as every version before posted it, written row by row: the difference to the value of the run posted last, or
     * to the balance of the account when none stands, and nothing at all on an account without a line.
     */
    oldRun: (asOf, account = '1200') => {
      const seen = must(inventory.inventoryValuationReport(ctx, { asOf }));
      const last = db.prepare("SELECT id FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'posted' ORDER BY posted_at DESC, created_at DESC, id DESC LIMIT 1").get(ws);
      const accountId = acc(account);
      const base = last === undefined ? b.ledger(asOf, account)
        : db.prepare('SELECT COALESCE(SUM(value_rappen), 0) AS v FROM inventory_valuation_line WHERE run_id = ? AND control_account_id = ?').get(last.id, accountId).v;
      const id = ids.next('invval');
      const { fingerprint } = db.prepare("SELECT COUNT(*) || ':' AS fingerprint FROM stock_movement WHERE workspace_id = ? AND moved_at <= ?").get(ws, asOf);
      db.prepare(`INSERT INTO inventory_valuation_run (id, workspace_id, as_of, method, status, total_value_rappen, line_count, ledger_fingerprint, idempotency_key, created_at, created_by)
                  VALUES (?, ?, ?, 'weighted_average', 'draft', ?, ?, ?, ?, ?, 'user_1')`).run(id, ws, asOf, seen.totalValueRappen, seen.lines.length, fingerprint, key(), clock.now());
      for (const l of seen.lines) {
        db.prepare(`INSERT INTO inventory_valuation_line (id, run_id, workspace_id, item_id, item_name, location_id, qty, unit_cost_rappen, value_rappen, control_account_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ids.next('invvl'), id, ws, l.itemId, l.itemName, l.locationId, l.qty, l.unitCostRappen, l.valueRappen, accountId);
      }
      const delta = seen.lines.length === 0 ? 0 : seen.totalValueRappen - base;
      const lines = delta > 0 ? [{ account: accountId, debit: delta }, { account: acc('4200'), credit: delta }] : [{ account: accountId, credit: -delta }, { account: acc('4200'), debit: -delta }];
      const entry = delta === 0 ? null : must(postEventInternalChecked(ctx, 'inventory valuation posted', { date: asOf, source: 'inventory_valuation', lines, idempotencyKey: key() }, 'inventory_valuation_post_internal')).entryId;
      db.prepare("UPDATE inventory_valuation_run SET status = 'posted', delta_rappen = ?, journal_entry_id = ?, posted_at = ?, posted_by = 'user_1' WHERE id = ?").run(delta, entry, clock.now(), id);
      return { id, deltaRappen: delta, lineCount: seen.lines.length, journalEntryId: entry };
    },
    ledger: (asOf = END, number = '1200') =>
      db.prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
      ).get(ws, acc(number), asOf).n,
    stock: (asOf = END) => must(inventory.inventoryValuationReport(ctx, { asOf })).totalValueRappen,
  };
  return b;
}

/** 100 pieces at 10.00, counted by a run at the end of October. `old`: by a version from before the rule. */
export function started(options = {}, old = false) {
  const b = company(options);
  const line = b.receive(100, 1000, '2026-10-05');
  const first = old ? b.oldRun('2026-10-31') : b.run('2026-10-31');
  return { ...b, line, first };
}

/** The parts of a change as `kind amount`, in the order a person reads them. */
export const partsOf = (run) => run.changeParts.map((p) => `${p.kind} ${p.amountRappen}`);
