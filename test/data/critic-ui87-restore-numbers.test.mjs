// @ts-nocheck
/**
 * Non-author critic of G04 item 17 (`docs/planning/critics/ui87-restore-numbers-critic.md`), against `504f62cb2`. The tests named
 * F1 and F2 are red there on purpose: they say what the answer should be. The `held` ones kill mutants the author's file lets live.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, item and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { makePeriodPort, setOpeningBalances } from '../../dist/core/ledger/index.js';
import { createPlan, importOpenItems } from '../../dist/core/migration/index.js';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T09:00:00.000Z';
const KEY = 'documents.restore_numbers';
let keys = 0;
const key = () => `crn-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

/** One install: a ledger file of its own, a clock the test can move, the person at the file as the seat. */
function install(t, location) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crn-'));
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

/** The invoices of an old system, through the migration's own import: each keeps its number, the series spends none. */
function importInvoices(a, numbers) {
  const ctx = a.ctx();
  const contactId = a.one("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Kundin Beispiel AG'");
  const { planId } = must(createPlan(ctx, { sourceSystem: 'csv', cutoverDate: '2026-06-30', idempotencyKey: key() }), 'plan');
  const total = 10810 * numbers.length;
  must(setOpeningBalances(ctx, { asOf: '2026-01-01', lines: [{ account: '1100', debitMinor: total }, { account: '2800', creditMinor: total }], idempotencyKey: key() }), 'opening');
  const rows = numbers.map((number) => ({
    contactId, number, issueDate: '2026-06-15', dueDate: '2026-07-15', currency: 'CHF', declaredTotalMinor: 10810,
    lines: [{ description: 'Altbestand', netMinor: 10000, taxMinor: 810, taxCode: 'UST81', supplyDate: '2026-06-15' }],
  }));
  must(importOpenItems(ctx, { planId, side: 'ar', rows, idempotencyKey: key() }), 'import');
}

/** The company's agent may restore; its role holds `capabilities` there. */
function agentWith(i, a, capabilities) {
  a.w('invite_member', { email: 'k.b@muster.example', role: 'viewer' });
  a.set('access.agent_restore', 'on');
  const memberId = a.one('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', 'agent');
  const { roleId } = a.w('define_role', { name: 'Rolle Beispiel', capabilities });
  a.w('set_role', { memberId, role: roleId });
  return roleId;
}

test('F1 (red at 504f62cb2): an imported number that is in the backup itself was not used since the backup', (t) => {
  const i = install(t);
  const a = company(i);
  importInvoices(a, ['R-2026-0346']);
  const bundle = a.backup(); // and nothing happens in the source after it
  const said = i.restore(bundle);
  assert.deepEqual(said.documentNumbers.series, [{ series: 'invoice', place: '2026', next: 'R-2026-0001', sourceKnown: true }]);
  const asked = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.deepEqual(acts(i, asked.workspaceId).chain()[0].documentNumbers.moved, [], 'nothing to go on behind');
  assert.equal(a.invoice().number, 'R-2026-0001', 'the source itself has not used it yet');
});

test('F1 (red at 504f62cb2): own invoices behind an imported number: the last one used since is the own one', (t) => {
  const i = install(t);
  const a = company(i);
  a.invoice();
  importInvoices(a, ['R-2026-0346']);
  const bundle = a.backup();
  assert.equal(a.invoice().number, 'R-2026-0002');
  assert.equal(of(i.restore(bundle), 'invoice').sourceLast, 'R-2026-0002');
});

test('F2 (red at 504f62cb2): an agent that may list no series in the source or the copy is told no number and no Kasse', (t) => {
  const i = install(t);
  const a = company(i);
  a.quote();
  a.quote();
  a.sale();
  i.store.db.prepare("UPDATE cash_register SET name = 'Kasse Bahnhof' WHERE workspace_id = ?").run(a.workspaceId);
  agentWith(i, a, ['manage_data_export']);
  const r = must(i.agentRestore(a.backup()), 'agent restore');
  for (const workspaceId of [a.workspaceId, r.workspaceId]) {
    for (const verb of ['list_number_ranges', 'list_documents', 'pos_sales_list']) assert.equal(i.run(verb, { workspaceId }, { ...i.deps, actor: 'agent' }).error, 'permission_denied', verb);
  }
  const told = JSON.stringify(r.documentNumbers);
  assert.equal(told.includes('Kasse Bahnhof'), false, told);
  assert.equal(told.includes('O-2026-0003'), false, told);
});

test('held: a list the role may not open because the action is blocked stays unknown and does not move', (t) => {
  const i = install(t);
  const a = company(i);
  const roleId = agentWith(i, a, ['manage_data_export', 'read_sales']);
  a.set('access.action_rights', 'on');
  a.w('set_role_action_rights', { roleId, blocked: ['list_number_ranges'] });
  a.set(KEY, 'after_source');
  const bundle = a.backup();
  a.invoice();
  a.order();
  const r = must(i.agentRestore(bundle), 'agent restore');
  assert.notEqual(of(r, 'invoice')?.sourceKnown, true);
  assert.equal(of(r, 'sales_order').next, 'AU-2026-0002');
  assert.deepEqual(acts(i, r.workspaceId).chain()[0].documentNumbers.moved.map((m) => m.series), ['sales_order']);
});

test('held: the receipts are behind their own list, not behind another right', (t) => {
  const i = install(t);
  const a = company(i);
  a.sale();
  agentWith(i, a, ['manage_data_export', 'read_master_data', 'read_sales']);
  const bundle = a.backup();
  a.sale();
  assert.equal(i.run('pos_sales_list', { workspaceId: a.workspaceId }, { ...i.deps, actor: 'agent' }).error, 'permission_denied');
  assert.notEqual(of(must(i.agentRestore(bundle), 'agent restore'), 'cash_receipt')?.sourceKnown, true);
});

test('held: the year is the one of the book, not of UTC', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  i.time.now = '2026-12-31T23:30:00.000Z'; // 1 January in Zurich
  assert.equal(a.invoice().number, 'R-2027-0001');
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  assert.equal(of(r, 'invoice').movedFrom, 'R-2027-0001');
  assert.equal(acts(i, r.workspaceId).invoice().number, 'R-2027-0002');
});

test('held: a failure in the middle of the jump leaves no company, and the same key works afterwards', (t) => {
  const i = install(t);
  const a = company(i);
  const bundle = a.backup();
  a.invoice();
  a.quote();
  const counts = () => ['workspace', 'audit_log', 'workspace_setting', 'document_number_start'].map((x) => i.store.db.prepare(`SELECT COUNT(*) FROM ${x}`).pluck().get());
  i.store.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON main.workspace_setting_change WHEN NEW.key = 'documents.number_start.quote' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const before = counts();
  const input = { source: bundle, newWorkspaceName: 'Kopie Abbruch', confirmed: true, idempotencyKey: key(), documentNumbers: 'after_source' };
  assert.equal(i.run('restore_backup', input).ok, false);
  assert.deepEqual(counts(), before);
  i.store.db.exec('DROP TRIGGER boom');
  assert.equal(of(must(i.run('restore_backup', input), 'again'), 'quote').movedFrom, 'O-2026-0001');
});

test('held: the QR and the SCOR reference follow the number', (t) => {
  const i = install(t);
  const a = company(i);
  a.w('set_creditor_profile', { creditorName: 'Beispiel GmbH', address: { street: 'Seeweg', buildingNo: '7', zip: '6000', town: 'Luzern', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  i.store.db.prepare("UPDATE contact SET address_street = 'Rainstrasse', address_house_no = '3', address_zip = '6003', address_city = 'Luzern', address_country = 'CH' WHERE workspace_id = ?").run(a.workspaceId);
  const bundle = a.backup();
  a.invoice();
  a.invoice();
  const r = i.restore(bundle, { documentNumbers: 'after_source' });
  acts(i, r.workspaceId).invoice();
  const refs = (w) => i.store.db.prepare('SELECT qr_reference, scor_reference FROM document_snapshot WHERE workspace_id = ?').all(w);
  const [mine] = refs(r.workspaceId);
  assert.ok(mine.qr_reference !== null && mine.scor_reference !== null);
  for (const theirs of refs(a.workspaceId)) {
    assert.notEqual(mine.qr_reference, theirs.qr_reference);
    assert.notEqual(mine.scor_reference, theirs.scor_reference);
  }
});
