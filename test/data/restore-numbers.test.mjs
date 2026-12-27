// @ts-nocheck
/**
 * G04 item 17 (ruling A7): numbers the source used after the backup. The restored company says which would come twice, and by
 * `documents.restore_numbers` (or the call) goes on behind them. The author's tests; a non-author critic reviews them.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, item and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { makeContext } from '../../dist/core/context.js';
import { restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { envCopy, envCreate } from '../../dist/core/landscape/index.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T09:00:00.000Z';
const KEY = 'documents.restore_numbers';
let keys = 0;
const key = () => `rn-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

/** One install: a ledger file of its own, a clock the test can move, the person at the file as the seat. */
function install(t, location) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rn-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const at = location ?? join(dir, 'main', 'till.db');
  const time = { now: AT };
  const clock = { now: () => time.now };
  const store = new SqliteStore({ location: at, clock });
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const person = { ...deps, identitySource: 'local_client' };
  const inFile = (fn) => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = at;
    try {
      return fn();
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  const run = (verb, input, as = person) => inFile(() => getAction(verb).run(as, input));
  const write = (verb, input) => must(run(verb, { idempotencyKey: key(), ...input }), verb);
  const restore = (source, extra = {}) => write('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, ...extra });
  const agentRestore = (source, extra = {}) => run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', ...extra }, { ...deps, actor: 'agent' });
  return { dir, at, store, deps, time, run, write, restore, agentRestore, close, inFile };
}

/** The acts of one company, each answering the number it took. */
function acts(i, workspaceId) {
  const w = (verb, input = {}) => i.write(verb, { workspaceId, ...input });
  const ctx = () => makeContext(i.store, { workspaceId, actor: 'studio', clock: i.deps.clock, ids: i.deps.ids, periods: makePeriodPort({ store: i.store, workspaceId }) });
  const one = (sql, ...args) => i.store.db.prepare(sql).pluck().get(workspaceId, ...args);
  const customer = () => one("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Kundin Beispiel AG'");
  const vendor = () => one("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Lieferant Beispiel AG'");
  const item = () => one("SELECT id FROM item WHERE workspace_id = ? AND name = 'Schraube Beispiel'");
  const document = (type, unitPriceMinor = 10000) =>
    w('create_document', { type, contactId: customer(), currency: 'CHF', lines: [{ description: 'Beratung', unitPriceMinor, taxCode: 'UST81' }] }).document.id;
  const order = (extra = {}) => w('sales_order_create', { contactId: customer(), lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }], ...extra }).salesOrder;
  const purchase = (extra = {}) => {
    const { poId } = w('po_upsert', { supplierContactId: vendor(), lines: [{ itemId: item(), qty: 10, unitPriceRappen: 2500, taxCode: 'VST-M' }], ...extra });
    return { poId, number: one('SELECT number FROM purchase_order WHERE workspace_id = ? AND id = ?', poId) };
  };
  const a = {
    workspaceId, w, ctx, one,
    invoice: () => w('issue_invoice', { invoiceId: document('invoice') }).document,
    quote: () => {
      const id = document('quote');
      w('transition_document', { documentId: id, to: 'issued' });
      return one('SELECT number FROM document WHERE workspace_id = ? AND id = ?', id);
    },
    order: (extra) => order(extra).number,
    delivery: () => {
      const o = order({ lines: [{ itemId: item(), quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }] });
      w('sales_order_confirm', { salesOrderId: o.id });
      const locationId = must(inventoryEnsureDefaultLocation(ctx()), 'location').location.id;
      const note = w('delivery_note_create', { salesOrderId: o.id, locationId });
      const { deliveryNote } = w('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id });
      return one('SELECT number FROM delivery_note WHERE workspace_id = ? AND id = ?', deliveryNote.id);
    },
    purchase: (extra) => purchase(extra).number,
    supplierReturn: () => {
      const { poId } = purchase();
      w('po_send', { poId });
      const poLineId = one('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?', poId);
      const locationId = must(inventoryEnsureDefaultLocation(ctx()), 'location').location.id;
      const gr = w('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: locationId }).goodsReceipt;
      w('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId, qty: 10 }] });
      w('goods_receipt_post', { grId: gr.id });
      const grLineId = one('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ?', gr.id);
      return w('supplier_return_create', { grId: gr.id, returnDate: '2026-07-16', lines: [{ grLineId, qty: 1 }] }).supplierReturn.number;
    },
    sale: (extra = {}) => w('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], ...extra }).sale.receiptLabel,
    set: (k, value) => w('settings_set', { key: k, value }),
    backup: () => w('create_backup').artifactRef,
    chain: () => i.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND entity_id LIKE '{\"restoredFrom\"%'").pluck().all(workspaceId).map((x) => JSON.parse(x)),
  };
  return a;
}

function company(i, name = 'Tannhof Beispiel GmbH') {
  const { workspaceId } = i.write('create_workspace', { name });
  pinLegacyIssue(i.store.db, workspaceId);
  const a = acts(i, workspaceId);
  a.w('vat_seed_defaults');
  a.w('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must(createContact(a.ctx(), { name: 'Kundin Beispiel AG', partyRole: 'customer', idempotencyKey: key() }), 'customer');
  must(createContact(a.ctx(), { name: 'Lieferant Beispiel AG', partyRole: 'vendor', idempotencyKey: key() }), 'vendor');
  const { item } = must(createItem(a.ctx(), { name: 'Schraube Beispiel', defaultUnitPriceMinor: 5000, idempotencyKey: key() }), 'item');
  i.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, item.id);
  a.set('pos.enabled', 'on');
  return a;
}

const of = (r, series, place) => r.documentNumbers.series.find((s) => s.series === series && (place === undefined || s.place === place));

test('say (default): the restored company names what comes twice and hands it out as before', (t) => {
  const i = install(t);
  const a = company(i);
  assert.equal(a.invoice().number, 'R-2026-0001');
  const bundle = a.backup();
  a.invoice();
  assert.equal(a.invoice().number, 'R-2026-0003');
  const r = i.restore(bundle);
  assert.deepEqual(r.documentNumbers, {
    backupTakenAt: AT,
    source: 'read',
    rule: 'say',
    series: [{ series: 'invoice', place: '2026', next: 'R-2026-0002', sourceKnown: true, sourceNumbers: [{ from: 'R-2026-0002', to: 'R-2026-0003' }], sourceLast: 'R-2026-0003' }],
  });
  const copy = acts(i, r.workspaceId);
  assert.equal(copy.invoice().number, 'R-2026-0002');
  assert.deepEqual(Object.keys(copy.chain()[0]), ['restoredFrom'], 'nothing moved, the row is the one it always was');
});

test('nothing used since: the next number alone', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  const r = i.restore(a.backup());
  assert.deepEqual(r.documentNumbers.series, [{ series: 'invoice', place: '2026', next: 'R-2026-0002', sourceKnown: true }]);
});

test('after_source: the invoice goes on behind the source, with its reference, its start and its reason', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  const bundle = a.backup();
  a.set(KEY, 'after_source'); // after the backup: the source as it stands decides, not the bundle
  a.invoice();
  const last = a.invoice();
  const r = i.restore(bundle);
  assert.equal(r.documentNumbers.rule, 'after_source');
  assert.deepEqual(of(r, 'invoice'), { series: 'invoice', place: '2026', next: 'R-2026-0004', sourceKnown: true, sourceNumbers: [{ from: 'R-2026-0002', to: 'R-2026-0003' }], sourceLast: 'R-2026-0003', movedFrom: 'R-2026-0002' });

  const copy = acts(i, r.workspaceId);
  const change = i.store.db.prepare('SELECT * FROM workspace_setting_change WHERE workspace_id = ? AND key = ?').all(r.workspaceId, 'documents.number_start.invoice');
  assert.equal(change.length, 1);
  assert.equal(change[0].seat, 'system');
  assert.equal(change[0].reason, 'restore: the source holds R-2026-0002 to R-2026-0003, which the backup of 2026-07-16T09:00:00.000Z does not, so this series goes on with R-2026-0004');
  assert.deepEqual(copy.chain()[0].documentNumbers, {
    backupTakenAt: AT, rule: 'after_source', by: 'setting',
    moved: [{ series: 'invoice', place: '2026', from: 'R-2026-0002', to: 'R-2026-0004', sourceNumbers: [{ from: 'R-2026-0002', to: 'R-2026-0003' }] }],
  });
  assert.equal(copy.w('get_audit_log').chainVerified, true);

  assert.match(JSON.stringify(i.run('setup_status', { workspaceId: r.workspaceId, show: 'all' })), /"R-2026-0004"/, 'the setup list names the same number');
  const next = copy.invoice();
  assert.equal(next.number, 'R-2026-0004');
  assert.equal(copy.invoice().number, 'R-2026-0005');
  assert.notEqual(next.qrReference ?? next.number, last.qrReference ?? last.number);
  assert.equal(a.invoice().number, 'R-2026-0004', 'the source counts on by itself, untouched');
});

test('a value in the bundle does not decide: the source switched it off since', (t) => {
  const i = install(t);
  const a = company(i);
  a.set(KEY, 'after_source');
  const bundle = a.backup();
  a.set(KEY, 'say');
  a.invoice();
  const r = i.restore(bundle);
  assert.equal(r.documentNumbers.rule, 'say');
  assert.equal(of(r, 'invoice').next, 'R-2026-0001');
});

test('the call overrides the setting both ways, on record; an unknown value is refused', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.invoice();
  const jumped = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.equal(of(jumped, 'invoice').next, 'R-2026-0002');
  assert.equal(acts(i, jumped.workspaceId).chain()[0].documentNumbers.by, 'call');
  a.set(KEY, 'after_source');
  const said = i.restore(bundle, { documentNumbers: 'say' });
  assert.equal(of(said, 'invoice').next, 'R-2026-0001');
  assert.deepEqual(acts(i, said.workspaceId).chain()[0].documentNumbers, { backupTakenAt: AT, rule: 'say', by: 'call', moved: [] });
  const bad = i.run('restore_backup', { source: bundle, newWorkspaceName: 'Kopie X', confirmed: true, idempotencyKey: key(), documentNumbers: 'immer' });
  assert.deepEqual([bad.error, bad.field], ['invalid_input', 'documentNumbers']);
});

test('a start the copy already has beyond the source is never moved back', (t) => {
  const i = install(t);
  const a = company(i);
  a.set('documents.number_start.invoice', 500);
  const bundle = a.backup();
  a.w('settings_reset', { key: 'documents.number_start.invoice' });
  assert.equal(a.invoice().number, 'R-2026-0001');
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(r, 'invoice'), { series: 'invoice', place: '2026', next: 'R-2026-0500', sourceKnown: true });
  assert.equal(acts(i, r.workspaceId).invoice().number, 'R-2026-0500');
});

test('beyond the highest start a series can have it is said and not moved', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.set('documents.number_start.invoice', 999999);
  assert.equal(a.invoice().number, 'R-2026-999999');
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(r, 'invoice'), { series: 'invoice', place: '2026', next: 'R-2026-0001', sourceKnown: true, sourceNumbers: [{ from: 'R-2026-999999', to: 'R-2026-999999' }], sourceLast: 'R-2026-999999' });
  assert.deepEqual(acts(i, r.workspaceId).chain()[0].documentNumbers.moved, []);
});

test('every other series that goes out: said, and moved where it has a start or a counter', (t) => {
  const i = install(t);
  const a = company(i);
  const all = (c) => ({ quote: c.quote(), supplier_return: c.supplierReturn(), sales_order: c.order(), delivery_note: c.delivery(), purchase_order: c.purchase(), cash_receipt: c.sale() });
  all(a);
  const bundle = a.backup();
  const later = all(a);
  // The next number the answer names is the one really handed out, series by series.
  for (const rule of ['say', 'after_source']) {
    const r = i.restore(bundle, { documentNumbers: rule });
    const copy = acts(i, r.workspaceId);
    const named = Object.fromEntries(r.documentNumbers.series.map((s) => [s.series, s]));
    assert.deepEqual(Object.keys(named), ['invoice', 'quote', 'sales_order', 'delivery_note', 'purchase_order', 'supplier_return', 'cash_receipt']);
    for (const s of ['quote', 'sales_order', 'delivery_note', 'cash_receipt']) assert.equal('movedFrom' in named[s], rule === 'after_source', `${s} ${rule}`);
    for (const s of ['purchase_order', 'supplier_return']) assert.equal('movedFrom' in named[s], false, `${s} has no start`);
    assert.equal(named.supplier_return.sourceLast, later.supplier_return);
    for (const x of ['quote', 'delivery_note', 'purchase_order', 'cash_receipt']) assert.equal(named[x].sourceLast, later[x]);
    assert.equal(named.cash_receipt.place, i.store.db.prepare('SELECT name FROM cash_register WHERE workspace_id = ?').pluck().get(r.workspaceId));
    assert.equal(copy.quote(), named.quote.next);
    assert.equal(copy.sale(), named.cash_receipt.next);
    assert.equal(copy.purchase(), named.purchase_order.next);
    assert.equal(copy.order(), named.sales_order.next);
    assert.equal(copy.delivery(), named.delivery_note.next);
    assert.equal(copy.supplierReturn(), named.supplier_return.next);
  }
});

test('the running schemes (PO-0001, RS-0001) read the number that really comes next', (t) => {
  const i = install(t);
  const a = company(i);
  a.set('purchasing.number_scheme', 'count');
  a.set('supplier_returns.number_scheme', 'count');
  a.supplierReturn();
  const bundle = a.backup();
  const lastReturn = a.supplierReturn();
  const lastPurchase = a.purchase();
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(r, 'purchase_order'), { series: 'purchase_order', place: null, next: 'PO-0002', sourceKnown: true, sourceNumbers: [{ from: 'PO-0002', to: lastPurchase }], sourceLast: lastPurchase });
  assert.deepEqual(of(r, 'supplier_return'), { series: 'supplier_return', place: null, next: 'RS-0002', sourceKnown: true, sourceNumbers: [{ from: lastReturn, to: lastReturn }], sourceLast: lastReturn });
  const copy = acts(i, r.workspaceId);
  assert.equal(copy.purchase(), 'PO-0002');
});

test('purchase orders count in the year of their own date, and training receipts never count', (t) => {
  const i = install(t);
  const a = company(i);
  a.purchase({ orderDate: '2025-12-30' });
  a.sale();
  const bundle = a.backup();
  a.purchase({ orderDate: '2025-12-31' });
  a.set('pos.training_mode', 'on');
  a.sale();
  a.sale();
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(r, 'purchase_order', '2025'), { series: 'purchase_order', place: '2025', next: 'BE-2025-0002', sourceKnown: true, sourceNumbers: [{ from: 'BE-2025-0002', to: 'BE-2025-0002' }], sourceLast: 'BE-2025-0002' });
  assert.equal(of(r, 'cash_receipt').next, '0002');
  assert.equal('sourceLast' in of(r, 'cash_receipt'), false);
  assert.equal(acts(i, r.workspaceId).purchase({ orderDate: '2025-12-31' }), 'BE-2025-0002');
});

test('restored in the next year: last year\'s invoices are no question any more', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.invoice();
  i.time.now = '2027-01-05T09:00:00.000Z';
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(r.documentNumbers.series, [{ series: 'invoice', place: '2027', next: 'R-2027-0001', sourceKnown: true }]);
});

test('on another install: the time of the backup and the next invoice, whatever rule is asked', (t) => {
  const here = install(t);
  const a = company(here);
  a.invoice();
  a.set(KEY, 'after_source');
  const bundle = a.backup();
  a.invoice();
  const there = install(t);
  there.time.now = '2026-08-01T09:00:00.000Z';
  for (const extra of [{}, { documentNumbers: 'after_source' }]) {
    const r = there.restore(bundle, extra);
    assert.equal(r.documentNumbers.source, 'not_here');
    assert.equal(r.documentNumbers.backupTakenAt, AT);
    assert.deepEqual(r.documentNumbers.series, [{ series: 'invoice', place: '2026', next: 'R-2026-0002', sourceKnown: false }]);
    assert.equal(acts(there, r.workspaceId).invoice().number, 'R-2026-0002');
  }
});

test('another company of the install is never read', (t) => {
  const i = install(t);
  const a = company(i);
  const other = company(i, 'Birkhof Beispiel GmbH');
  const bundle = a.backup();
  for (let n = 0; n < 3; n += 1) other.invoice();
  other.set(KEY, 'after_source');
  const r = i.restore(bundle);
  assert.equal(r.documentNumbers.rule, 'say');
  assert.deepEqual(r.documentNumbers.series, [{ series: 'invoice', place: '2026', next: 'R-2026-0001', sourceKnown: true }]);
  i.restore(bundle, { documentNumbers: 'after_source' });
  assert.equal(other.invoice().number, 'R-2026-0004');
});

test('a replay gives the first answer and moves nothing a second time', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.invoice();
  const idempotencyKey = key();
  const input = { idempotencyKey, newWorkspaceName: 'Kopie Replay', documentNumbers: 'after_source' };
  const first = i.restore(bundle, input);
  a.invoice();
  const again = i.restore(bundle, input);
  assert.equal(again.workspaceId, first.workspaceId);
  assert.deepEqual(again.documentNumbers, first.documentNumbers);
  assert.equal(acts(i, first.workspaceId).invoice().number, 'R-2026-0002');
});

/** A provisioned company whose agent may restore; `capabilities` is what its role holds there. */
function withAgent(i, a, capabilities) {
  a.w('invite_member', { email: 'k.b@muster.example', role: 'viewer' });
  a.set('access.agent_restore', 'on');
  if (capabilities === undefined) return;
  const memberId = a.one('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', 'agent');
  a.w('set_role', { memberId, role: a.w('define_role', { name: 'Rolle Beispiel', capabilities }).roleId });
}

test('an agent\'s restore follows the setting of the source and may not choose', (t) => {
  const i = install(t);
  const a = company(i);
  withAgent(i, a);
  const bundle = a.backup();
  a.invoice();
  a.set(KEY, 'after_source');
  const before = i.store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get();
  const refused = i.agentRestore(bundle, { documentNumbers: 'say' });
  assert.deepEqual([refused.error, refused.field, refused.setting], ['human_only', 'documentNumbers', KEY]);
  assert.equal(i.store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get(), before);
  const r = must(i.agentRestore(bundle), 'agent restore');
  assert.equal(of(r, 'invoice').next, 'R-2026-0002');
  assert.equal(acts(i, r.workspaceId).chain()[0].documentNumbers.by, 'setting');
  assert.equal(acts(i, r.workspaceId).w('get_audit_log').chainVerified, true);
});

test('the setting itself is a person\'s', (t) => {
  const i = install(t);
  const a = company(i);
  const r = i.run('settings_set', { workspaceId: a.workspaceId, key: KEY, value: 'after_source', idempotencyKey: key() }, { ...i.deps, actor: 'agent' });
  assert.notEqual(r.ok && r.status !== 'drafted' && r.drafted !== true, true, JSON.stringify(r));
  assert.equal(a.one('SELECT COUNT(*) FROM workspace_setting WHERE workspace_id = ? AND key = ?', KEY), 0);
});

/** Invoices of an old system, as the migration's import leaves them: their own number, `migrated`, no counter spent. */
function imported(i, a, ...numbers) {
  const model = a.one("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND number IS NOT NULL ORDER BY number LIMIT 1");
  const columns = i.store.db.pragma('table_info(document)').map((c) => c.name).filter((c) => !['id', 'number', 'origin', 'posted_entry_id'].includes(c));
  for (const number of numbers) {
    i.store.db.prepare(`INSERT INTO document (id, number, origin, ${columns}) SELECT ?, ?, 'migrated', ${columns} FROM document WHERE workspace_id = ? AND id = ?`).run(`doc_${++keys}_alt`, number, a.workspaceId, model);
  }
}
const one = (n) => ({ from: n, to: n });

test('a number the source left out is not called used: a start raised since, and the jump behind it', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  const bundle = a.backup();
  a.invoice();
  a.w('settings_set', { key: 'documents.number_start.invoice', value: 500, reason: 'neuer Start' });
  a.invoice();
  a.invoice();
  assert.deepEqual(of(i.restore(bundle), 'invoice').sourceNumbers, [one('R-2026-0002'), { from: 'R-2026-0500', to: 'R-2026-0501' }]);
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.equal(of(r, 'invoice').next, 'R-2026-0502');
  const reason = i.store.db.prepare("SELECT reason FROM workspace_setting_change WHERE workspace_id = ? AND key = 'documents.number_start.invoice'").pluck().get(r.workspaceId);
  assert.match(reason, /holds R-2026-0002, R-2026-0500 to R-2026-0501, which/);
  assert.equal(acts(i, r.workspaceId).invoice().number, 'R-2026-0502');
});

test('an imported number counts only where the copy would run into it, before the jump and behind it', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  imported(i, a, 'R-2026-0005'); // in the backup too: the copy steps over it by itself
  const bundle = a.backup();
  imported(i, a, 'R-2026-0009');
  assert.deepEqual(of(i.restore(bundle, { documentNumbers: 'after_source' }), 'invoice'), { series: 'invoice', place: '2026', next: 'R-2026-0002', sourceKnown: true }, 'far ahead: nothing is said and nothing moves');
  imported(i, a, 'R-2026-0002');
  const met = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(met, 'invoice').sourceNumbers, [one('R-2026-0002')]);
  assert.equal(acts(i, met.workspaceId).invoice().number, 'R-2026-0003');
  assert.equal(a.invoice().number, 'R-2026-0003');
  assert.equal(a.invoice().number, 'R-2026-0004');
  imported(i, a, 'R-2026-0006');
  const behind = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(behind, 'invoice').sourceNumbers, [{ from: 'R-2026-0002', to: 'R-2026-0004' }, one('R-2026-0006')]);
  assert.equal(of(behind, 'invoice').next, 'R-2026-0007');
  assert.equal(acts(i, behind.workspaceId).invoice().number, 'R-2026-0007');
});

test('many gaps are named shortly: five ranges, how many more, and the last number', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  for (let n = 1; n <= 7; n += 1) {
    a.w('settings_set', { key: 'documents.number_start.invoice', value: n * 10, reason: 'neuer Start' });
    a.invoice();
  }
  const row = of(i.restore(bundle), 'invoice');
  assert.deepEqual(row.sourceNumbers, [10, 20, 30, 40, 50].map((n) => one(`R-2026-00${n}`)));
  assert.deepEqual([row.sourceNumbersMore, row.sourceLast], [2, 'R-2026-0070']);
});

test('a Kasse opened since the backup is named by its receipts, and nothing moves for it', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.sale();
  a.sale();
  const name = a.one('SELECT name FROM cash_register WHERE workspace_id = ?');
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(of(r, 'cash_receipt'), { series: 'cash_receipt', place: name, next: '0001', sourceKnown: true, sourceNumbers: [{ from: '0001', to: '0002' }], sourceLast: '0002' });
  assert.deepEqual(acts(i, r.workspaceId).chain()[0].documentNumbers.moved, []);
  assert.equal(acts(i, r.workspaceId).sale(), '0001');
});

test('the running order numbers step over one a deleted draft left behind (PO-0001)', (t) => {
  const i = install(t);
  const a = company(i);
  a.set('purchasing.number_scheme', 'count');
  a.set('purchasing.allow_delete_draft', true);
  a.purchase();
  a.purchase();
  a.purchase();
  a.w('po_delete', { poId: a.one("SELECT id FROM purchase_order WHERE workspace_id = ? AND number = 'PO-0001'") });
  const r = i.restore(a.backup());
  assert.equal(of(r, 'purchase_order').next, 'PO-0004');
  assert.equal(acts(i, r.workspaceId).purchase(), 'PO-0004');
});

test('a time of the backup that is no real time is told as none', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.invoice();
  const file = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  for (const createdAt of ['2026-99-99T9Z', '2026-02-30T09:00:00.000Z', 'gestern <b>', 7]) {
    writeFileSync(file, JSON.stringify({ ...manifest, createdAt }));
    const r = i.restore(bundle, { documentNumbers: 'after_source' });
    assert.equal(r.documentNumbers.backupTakenAt, null, String(createdAt));
    assert.equal(acts(i, r.workspaceId).chain()[0].documentNumbers.backupTakenAt, null);
  }
});

test('a plugin and a token are told nothing: their restore is refused before a company exists', (t) => {
  const i = install(t);
  const a = company(i);
  a.sale();
  withAgent(i, a);
  const bundle = a.backup();
  const userId = a.one('SELECT m.user_id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', 'studio');
  const token = { id: 'tokx', workspace_id: a.workspaceId, user_id: userId, expires_at: '2099-01-01T00:00:00.000Z' };
  for (const c of i.store.db.pragma('table_info(api_token)')) if (!(c.name in token) && c.notnull === 1 && c.dflt_value === null) token[c.name] = c.type === 'INTEGER' ? 1 : AT;
  const names = Object.keys(token);
  const close = openAccessGate(i.store, 'test_fixture');
  i.store.db.prepare(`INSERT INTO api_token (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(token));
  close();
  const locateRoot = () => ({ dbPath: i.at, store: i.store, workspaceId: a.workspaceId });
  const ask = (actor) => {
    const deps = { ...i.deps, actor, copyAuthority: RESTORE_OR_IMPORT, restoreClause5: { fileHolder: false, embedder: false, locateRoot } };
    return i.inFile(() => restoreBackup(deps, { source: bundle, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key(), reason: 'Stand prüfen' }));
  };
  const count = () => i.store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get();
  const before = count();
  for (const r of [withinPluginCall('studio', () => ask('studio')), ask('token:tokx')]) {
    assert.equal(r.error, 'person_only', JSON.stringify(r));
    assert.equal('documentNumbers' in r, false);
  }
  assert.equal(count(), before);
});

test('an environment copy says nothing and moves nothing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-rn-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = () => AT;
  const deps = {
    supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner', now, ids: systemIdGen, clock: { now },
    seeders: {
      minimal: (location) => new SqliteStore({ location, clock: { now } }).close(),
      full: (location) => {
        const i = install(t, location);
        const a = company(i);
        a.invoice();
        a.set(KEY, 'after_source');
        i.close();
      },
    },
  };
  const made = (name, seed, tierRank) => must(envCreate(deps, { name, policy: 'synthetic', seed, tierRank, confirmed: true }), name);
  made('src', 'full', 250);
  made('dst', 'minimal', 40);
  const answer = must(envCopy(deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true }), 'copy');
  assert.equal(JSON.stringify(answer).includes('documentNumbers'), false);
  const copy = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db'), clock: { now } });
  t.after(() => copy.close());
  assert.equal(copy.db.prepare("SELECT COUNT(*) FROM audit_log WHERE entity_id LIKE '%documentNumbers%'").pluck().get(), 0);
  assert.equal(copy.db.prepare("SELECT COUNT(*) FROM workspace_setting WHERE key LIKE 'documents.number_start.%'").pluck().get(), 0);
});

test('an agent reads in the source only the series its role may list there; of the others it is told nothing and they do not move', (t) => {
  const i = install(t);
  const a = company(i);
  a.quote();
  a.purchase();
  withAgent(i, a, ['read_master_data', 'manage_data_export']);
  a.set(KEY, 'after_source');
  const bundle = a.backup();
  a.invoice();
  a.quote();
  const last = a.purchase();
  const r = must(i.agentRestore(bundle), 'agent restore');
  assert.deepEqual(of(r, 'invoice'), { series: 'invoice', place: null, sourceKnown: false });
  assert.deepEqual(of(r, 'quote'), { series: 'quote', place: null, sourceKnown: false });
  assert.deepEqual(acts(i, r.workspaceId).chain()[0].documentNumbers, undefined);
  assert.equal(of(r, 'purchase_order').sourceLast, last);
  assert.equal(JSON.stringify(r).includes('R-2026-0002'), false);
});

/** The engine's own door, with the place of the source in the test's hand (`locateRoot`). */
function direct(i, bundle, locateRoot) {
  const deps = { ...i.deps, identitySource: 'local_client', copyAuthority: RESTORE_OR_IMPORT, restoreClause5: { fileHolder: true, embedder: false, locateRoot } };
  return must(i.inFile(() => restoreBackup(deps, { source: bundle, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key(), documentNumbers: 'after_source' })), 'restore');
}

test('a source in another ledger is read there; one that cannot be read says so and moves nothing', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  const bundle = a.backup();
  a.invoice();
  const there = install(t);
  const read = direct(there, bundle, (workspaceId) => ({ dbPath: i.at, workspaceId }));
  assert.equal(read.documentNumbers.source, 'read');
  assert.equal(acts(there, read.workspaceId).invoice().number, 'R-2026-0003');
  const other = join(i.dir, 'fremd.db');
  new Database(other).exec('CREATE TABLE fremd (x)').close();
  const gone = [
    () => ({ broken: 'control_file_unreadable' }),
    (workspaceId) => ({ dbPath: join(i.dir, 'fehlt.db'), workspaceId }),
    (workspaceId) => ({ dbPath: other, workspaceId }), // opens, and holds no table of TILL's
    () => {
      throw new Error('gone');
    },
  ];
  for (const locate of gone) {
    const r = direct(there, bundle, locate);
    assert.equal(r.documentNumbers.source, 'not_readable');
    assert.deepEqual(r.documentNumbers.series, [{ series: 'invoice', place: '2026', next: 'R-2026-0002', sourceKnown: false }]);
  }
});

test('the copier of an environment never says or moves numbers, even with the source in the same ledger', (t) => {
  const i = install(t);
  const a = company(i);
  a.set(KEY, 'after_source');
  const bundle = a.backup();
  a.invoice();
  const deps = { ...i.deps, identitySource: 'local_client', copyAuthority: { kind: 'clause5', clause: 5, judge: () => null } };
  const r = must(i.inFile(() => restoreBackup(deps, { source: bundle, newWorkspaceName: 'Kopie Umgebung', confirmed: true, idempotencyKey: key() })), 'copy');
  assert.equal('documentNumbers' in r, false);
  assert.equal(acts(i, r.workspaceId).invoice().number, 'R-2026-0001');
});
