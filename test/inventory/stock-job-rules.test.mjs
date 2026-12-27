// @ts-nocheck
/**
 * J02 US-J02.9, B02 US-B02.36 and .36 (row stock-job): the rules of goods taken for a job, one test per rule that the
 * build could break unnoticed. Asserted on rows where money or a claim is at stake. Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeComponents } from '../../dist/core/costing/components.js';
import { inventoryMove } from '../../dist/core/inventory/movement.js';
import { enqueueDraftedAction } from '../../dist/core/agent/index.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { seatOrigin } from '../../dist/core/origin.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { AT, book, invoiceLines } from '../sales/so-w0-support.mjs';

const count = (w, table, where = '1 = 1') => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ? AND ${where}`).pluck().get(w.workspaceId);
const set = (w, key, value) => w.must('settings_set', { key, value, reason: 'Testfall', idempotencyKey: w.key('set') });
const account = (w, number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').pluck().get(w.workspaceId, number);
const must = (r) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};

/** A book with a store holding 10 units at 20.00 and 10 at 26.00, and an active project of its customer. */
function job(opts = {}) {
  const w = book(opts.book);
  set(w, 'stock.on_projects', 'on');
  if (opts.propose) set(w, 'stock.project_billing', 'propose');
  if (opts.method) w.must('inventory_valuation_set_default', { method: opts.method, effectiveFrom: '2026-01-01', idempotencyKey: w.key('m') });
  const item = (name = 'Lärchenbrett', extra = {}) =>
    w.must('create_item', { name, defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: w.key('i'), ...extra }).item.id;
  const itemId = item();
  const place = (name) => w.must('stock_location_upsert', { name, idempotencyKey: w.key('l') }).location.id;
  const locationId = place('Werkstatt');
  const move = (qty, movementType, extra = {}) =>
    w.run('inventory_move', { itemId, locationId, qty, movementType, effectiveDate: '2026-07-06', idempotencyKey: w.key('mv'), ...extra });
  const moved = (...a) => must(move(...a));
  if (opts.stock !== false) {
    moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01' });
    moved(10, 'receipt', { unitCostMinor: 2600, effectiveDate: '2026-07-02' });
  }
  const project = (extra = {}) => {
    const id = w.must('project_create', { name: 'Terrasse Moser', contactId: w.contactId, idempotencyKey: w.key('p'), ...extra }).project.id;
    w.must('project_set_status', { projectId: id, status: 'active', idempotencyKey: w.key('ps') });
    return id;
  };
  const projectId = project();
  const take = (qty, extra = {}) => move(-qty, 'issue', { projectId, ...extra });
  const back = (qty, extra = {}) => move(qty, 'return', { projectId, effectiveDate: '2026-07-08', ...extra });
  const card = (id = projectId, extra = {}) => w.must('costing_project_pl', { projectId: id, ...extra });
  const bill = (ids, extra = {}) =>
    w.run('billing_generate_invoice', { contactId: w.contactId, rebill: ids.map((id) => ({ source: 'stock', id })), idempotencyKey: w.key('b'), ...extra });
  const open = (extra = {}) => w.must('billing_unbilled_preview', { contactId: w.contactId, ...extra }).expenses ?? [];
  const vendor = () => w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Tannwald AG', idempotencyKey: w.key('v') }).contact.id;
  const linkOf = (movementId) => w.store.db.prepare('SELECT ref_movement_id FROM stock_movement WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, movementId);
  return { w, item, itemId, place, locationId, projectId, project, move, moved, take, back, card, bill, open, vendor, linkOf };
}

const agentOf = (w) => makeContext(w.store, { workspaceId: w.workspaceId, actor: 'agent', clock: w.ctx.clock, ids: w.ids, origin: seatOrigin('agent', 'mcp') });
const propose = (j, payload) =>
  must(enqueueDraftedAction(agentOf(j.w), {
    actionTool: 'inventory_move',
    payload: { workspaceId: j.w.workspaceId, itemId: j.itemId, locationId: j.locationId, effectiveDate: '2026-07-08', projectId: j.projectId, idempotencyKey: 'agent', ...payload },
    dialCapability: 'stock',
  }));

/** The proposal, a change, the approval: stale means refused and not one movement more. */
function approvalAfter(j, payload, change, stale, name) {
  const proposal = propose(j, payload);
  change(j);
  const rows = count(j.w, 'stock_movement');
  const done = j.w.run('approve_drafted_action', { actionId: proposal.actionId });
  assert.equal(done.ok ? 'done' : done.error, stale ? 'vorschlag_stale' : 'done', `${name}: ${JSON.stringify(done)}`);
  assert.equal(count(j.w, 'stock_movement'), rows + (stale ? 0 : 1), name);
}

test('a proposed return asks again when what is out or billed has changed since', () => {
  const changes = {
    'some of it came back meanwhile': (j) => must(j.back(1)),
    'it was billed meanwhile': (j) => must(j.bill(j.open().map((o) => o.id))),
    'more was taken meanwhile': (j) => must(j.take(1)),
    'nothing changed': () => {},
  };
  for (const [name, change] of Object.entries(changes)) {
    const j = job({ propose: true });
    must(j.take(5));
    approvalAfter(j, { qty: 2, movementType: 'return' }, change, name !== 'nothing changed', name);
  }
});

test('a proposed return asks again after a change through the older verb stock_move too', () => {
  const j = job();
  must(j.take(5));
  const proposal = must(enqueueDraftedAction(agentOf(j.w), {
    actionTool: 'stock_move',
    payload: { workspaceId: j.w.workspaceId, itemId: j.itemId, locationId: j.locationId, qty: 2, reason: 'return', movedAt: '2026-07-08', projectId: j.projectId, idempotencyKey: 'agent' },
    dialCapability: 'stock',
  }));
  must(j.back(1));
  assert.equal(j.w.run('approve_drafted_action', { actionId: proposal.actionId }).error, 'vorschlag_stale');
  assert.equal(count(j.w, 'stock_movement', 'qty > 0 AND project_id IS NOT NULL'), 1);
});

test('a proposed taking asks again when a setting that judges it, the phase or the project has changed', () => {
  const changes = {
    'goods on projects are switched off': (j) => set(j.w, 'stock.on_projects', 'off'),
    'the billing of goods is switched': (j) => set(j.w, 'stock.project_billing', 'propose'),
    'the phase is renamed': (j, phaseId) => j.w.must('project_phase_update', { phaseId, patch: { name: 'Abschluss' }, idempotencyKey: j.w.key('ph') }),
    'the project is another customer\'s now': (j) => {
      const contactId = j.w.must('create_contact', { partyRole: 'customer', name: 'Gasthof Lindenhof', idempotencyKey: j.w.key('c') }).contact.id;
      j.w.store.db.prepare('UPDATE project SET contact_id = ? WHERE id = ?').run(contactId, j.projectId);
    },
    'the project is billed at a fixed fee now': (j) => j.w.store.db.prepare("UPDATE project SET billing_method = 'fixed' WHERE id = ?").run(j.projectId),
  };
  for (const [name, change] of Object.entries(changes)) {
    const j = job();
    const phaseId = j.w.must('project_phase_add', { projectId: j.projectId, name: 'Montage', idempotencyKey: j.w.key('ph') }).phase.id;
    const proposal = propose(j, { qty: -2, movementType: 'issue', phaseId });
    change(j, phaseId);
    const rows = count(j.w, 'stock_movement');
    assert.equal(j.w.run('approve_drafted_action', { actionId: proposal.actionId }).error, 'vorschlag_stale', name);
    assert.equal(count(j.w, 'stock_movement'), rows, name);
  }
});

/** `theirs` runs in a second process the moment this one asks for the write lock: what was read before it is out of date. */
function race(arrange) {
  const dir = mkdtempSync(join(tmpdir(), 'till-stock-job-race-'));
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock, location: join(dir, 'book.db') });
  const second = new SqliteStore({ clock, location: join(dir, 'book.db') });
  try {
    const j = job({ propose: true, book: { store, ids: systemIdGen } });
    const { mine, theirs, look } = arrange(j);
    let other;
    const tx = store.tx.bind(store);
    store.tx = (fn) => {
      other ??= getAction(theirs[0]).run({ store: second, clock, ids: systemIdGen, actor: 'user_1', embedder: true }, { workspaceId: j.w.workspaceId, ...theirs[1], idempotencyKey: 'theirs' });
      return tx(fn);
    };
    const answer = j.w.run(mine[0], { ...mine[1], idempotencyKey: 'mine' });
    store.tx = tx;
    assert.ok(other?.ok, JSON.stringify(other));
    look(answer, j);
  } finally {
    second.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const moving = (j, qty, movementType) => ({ itemId: j.itemId, locationId: j.locationId, qty, movementType, effectiveDate: '2026-07-08', projectId: j.projectId });
const billing = (j, ids) => ({ contactId: j.w.contactId, rebill: ids.map((id) => ({ source: 'stock', id })) });
const nothingDrafted = (j, claims) =>
  assert.deepEqual([count(j.w, 'document', "type = 'invoice'"), count(j.w, 'stock_movement_billing')], [claims, claims]);

test('the project is judged again under the write lock: closed meanwhile, nothing is taken', () => {
  race((j) => ({
    mine: ['inventory_move', moving(j, -2, 'issue')],
    theirs: ['project_set_status', { projectId: j.projectId, status: 'closed' }],
    look: (answer) => {
      assert.equal(answer.error, 'project_not_open', JSON.stringify(answer));
      assert.equal(count(j.w, 'stock_movement', 'project_id IS NOT NULL'), 0);
    },
  }));
});

test('the same goods brought back twice at once come back once', () => {
  race((j) => {
    must(j.take(2));
    return {
      mine: ['inventory_move', moving(j, 2, 'return')],
      theirs: ['inventory_move', moving(j, 2, 'return')],
      look: (answer) => {
        assert.equal(answer.error, 'project_return_unmatched', JSON.stringify(answer));
        assert.equal(count(j.w, 'stock_movement', "reason = 'return'"), 1);
      },
    };
  });
});

test('two drafts for the same goods: the later claim is lost, said as a conflict, and it drafts nothing', () => {
  race((j) => {
    const m = must(j.take(3)).movement;
    return {
      mine: ['billing_generate_invoice', billing(j, [m.id])],
      theirs: ['billing_generate_invoice', billing(j, [m.id])],
      look: (answer) => {
        assert.deepEqual([answer.error, answer.items], ['already_billed', [{ source: 'stock', id: m.id }]]);
        nothingDrafted(j, 1);
      },
    };
  });
});

test('goods brought back while the draft was priced are not billed: nothing is drafted', () => {
  race((j) => {
    const m = must(j.take(3)).movement;
    return {
      mine: ['billing_generate_invoice', billing(j, [m.id])],
      theirs: ['inventory_move', moving(j, 1, 'return')],
      look: (answer) => {
        assert.equal(answer.error, 'already_billed', JSON.stringify(answer));
        nothingDrafted(j, 0);
      },
    };
  });
});

test('one taking named twice on one draft is billed neither time', () => {
  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  assert.equal(j.bill([m.id, m.id]).error, 'already_billed');
  nothingDrafted(j, 0);
});

/** A second company in the same file, with its own item, project and nothing moved. */
const neighbour = (j) => job({ propose: true, stock: false, book: { name: 'Schreinerei Nord AG', store: j.w.store, ids: j.w.ids } });

/** Rows no verb can write: another company's, naming this company's ids. */
function foreignRow(j, other, table, sourceId, patch) {
  const row = j.w.store.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(sourceId);
  const next = { ...row, id: `foreign_${table}`, workspace_id: other.w.workspaceId, ...patch };
  const cols = Object.keys(next);
  j.w.store.db.pragma('foreign_keys = OFF');
  j.w.store.db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => next[c]));
  j.w.store.db.pragma('foreign_keys = ON');
}

test('§H-TENANT: another company\'s taking under the same project and item is never what a return undoes', () => {
  const j = job();
  const other = neighbour(j);
  const mine = must(j.take(1)).movement;
  foreignRow(j, other, 'stock_movement', mine.id, { qty: -5, moved_at: '2026-07-07', idempotency_key: 'foreign' });
  const r = j.back(3);
  assert.deepEqual([r.error, r.open?.map((o) => [o.movementId, o.openQty])], ['project_return_unmatched', [[mine.id, 1]]]);
});

test('§H-TENANT: another company\'s claim on the same line id holds nothing on this company\'s draft', () => {
  const j = job({ propose: true });
  const other = neighbour(j);
  set(j.w, 'billing.release_on_draft_change', 'refuse');
  const m = must(j.take(1)).movement;
  const drafted = must(j.bill([m.id]));
  const claim = j.w.store.db.prepare('SELECT id, invoice_line_id FROM stock_movement_billing WHERE workspace_id = ?').get(j.w.workspaceId);
  const plain = must(j.w.run('create_document', { type: 'invoice', contactId: j.w.contactId, lines: [{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: j.w.key('d') }));
  const documentId = plain.document?.id ?? plain.documentId;
  const [line] = invoiceLines(j.w, documentId);
  foreignRow(j, other, 'stock_movement_billing', claim.id, { movement_id: 'foreign_movement', invoice_line_id: line.id });
  must(j.w.run('transition_document', { documentId, to: 'cancelled', idempotencyKey: j.w.key('x') }));
  assert.equal(count(other.w, 'stock_movement_billing', 'released_at IS NULL'), 1);
  assert.equal(count(j.w, 'stock_movement_billing', `invoice_id = '${drafted.invoiceId}' AND released_at IS NULL`), 1);
});

test('a phase of another project takes no goods', () => {
  const j = job();
  const elsewhere = j.project({ name: 'Carport Aebi' });
  const phaseId = j.w.must('project_phase_add', { projectId: elsewhere, name: 'Montage', idempotencyKey: j.w.key('ph') }).phase.id;
  const rows = count(j.w, 'stock_movement');
  assert.equal(j.take(1, { phaseId }).error, 'phase_not_found');
  assert.equal(count(j.w, 'stock_movement'), rows);
});

test('the same key for another project is refused by both engines, and writes no row', () => {
  const j = job();
  const second = j.project({ name: 'Carport Aebi' });
  const input = { itemId: j.itemId, locationId: j.locationId, qty: -2, movementType: 'issue', effectiveDate: '2026-07-06', projectId: j.projectId, idempotencyKey: 'j02' };
  must(j.w.run('inventory_move', input));
  const older = { itemId: j.itemId, locationId: j.locationId, qty: 2, reason: 'issue', movedAt: '2026-07-06', projectId: j.projectId, idempotencyKey: 'd01' };
  must(j.w.run('stock_move', older));
  const rows = count(j.w, 'stock_movement');
  for (const projectId of [second, undefined]) {
    assert.equal(inventoryMove(j.w.ctx, { ...input, projectId }).error, 'idempotency_key_conflict');
    assert.equal(j.w.run('inventory_move', { ...input, projectId }).error, 'idempotency_key_conflict');
    assert.equal(j.w.run('stock_move', { ...older, projectId }).error, 'idempotency_key_conflict');
  }
  must(inventoryMove(j.w.ctx, input));
  assert.equal(count(j.w, 'stock_movement'), rows);
});

test('goods come back to the place they left, not before they left', () => {
  const j = job();
  const van = j.place('Lieferwagen');
  must(j.take(2));
  const rows = count(j.w, 'stock_movement');
  for (const [name, extra] of [['another place', { locationId: van }], ['the day before', { effectiveDate: '2026-07-05' }]]) {
    assert.equal(j.back(1, extra).error, 'project_return_unmatched', name);
  }
  assert.equal(count(j.w, 'stock_movement'), rows);
  must(j.back(1, { effectiveDate: '2026-07-06' }));
});

test('goods come back in the lot and under the serial number they left in', () => {
  for (const mode of ['lot', 'serial']) {
    const j = job({ stock: false });
    j.w.must('item_set_tracking_mode', { itemId: j.itemId, mode, idempotencyKey: j.w.key('tm') });
    const [taken, other] = ['A-1', 'A-2'].map((number) => {
      const made = j.w.must(`${mode}_create`, { itemId: j.itemId, number, idempotencyKey: j.w.key('n') });
      const ref = { [`${mode}Id`]: made[mode].id };
      j.moved(1, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01', ...ref });
      return ref;
    });
    must(j.take(1, taken));
    assert.equal(j.back(1, other).error, 'project_return_unmatched', mode);
    must(j.back(1, taken));
    assert.equal(j.card().costBreakdown.goodsMinor, 0, mode);
  }
});

test('goods not yet billed come back before billed ones, whichever left last', () => {
  const j = job({ propose: true });
  const early = must(j.take(2, { effectiveDate: '2026-07-04' })).movement;
  const late = must(j.take(2)).movement;
  must(j.bill([late.id]));
  const first = must(j.back(2)).movement;
  assert.equal(j.linkOf(first.id), early.id);
  assert.equal(j.linkOf(must(j.back(2)).movement.id), late.id);
});

test('a return through stock_move names the taking it undoes, and takes no cost of its own', () => {
  const j = job({ method: 'fifo' });
  j.w.store.db.prepare('UPDATE item SET cost_price_minor = 900 WHERE id = ?').run(j.itemId);
  const out = must(j.take(4)).movement;
  const input = { itemId: j.itemId, locationId: j.locationId, reason: 'return', movedAt: '2026-07-08', projectId: j.projectId };
  const older = must(j.w.run('stock_move', { ...input, qty: 1, idempotencyKey: 'old' })).movements[0];
  const newer = must(j.back(1)).movement;
  for (const id of [older.id, newer.id]) {
    assert.equal(j.linkOf(id), out.id);
    assert.equal(j.w.store.db.prepare('SELECT unit_cost_minor FROM stock_movement WHERE id = ?').pluck().get(id), null);
  }
  assert.equal(j.card().costBreakdown.goodsMinor, 2 * 2000);
});

/** A sent order of the job: `qty` order units at `price` each, received into the workshop unless `direct`. */
function order(j, { qty = 10, price = 2100, factor, direct = false, billed = false, matched = false, day = '2026-07-07' }) {
  const vendor = j.vendor();
  const key = () => j.w.key('o');
  if (factor) set(j.w, 'purchasing.purchase_units', true);
  let poId;
  if (direct) {
    set(j.w, 'purchasing.dropship', true);
    const { workspaceId } = j.w;
    j.w.store.db.prepare("INSERT INTO sales_order (id, workspace_id, number, contact_id, status, currency, order_date, created_at) VALUES ('so_1', ?, 'AU-1', ?, 'confirmed', 'CHF', '2026-07-01', ?)").run(workspaceId, j.w.contactId, AT);
    j.w.store.db.prepare("INSERT INTO so_line (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, sort, created_at) VALUES ('sol_1', ?, 'so_1', ?, 'Bretter', ?, 5000, 0, ?)").run(workspaceId, j.itemId, qty * 1000, AT);
    j.w.must('supplier_price_upsert', { supplierContactId: vendor, itemId: j.itemId, priceRappen: price, validFrom: '2026-01-01', idempotencyKey: key() });
    poId = j.w.must('po_draft_from_sales_order', { salesOrderId: 'so_1', supplierContactId: vendor, idempotencyKey: key() }).poId;
    j.w.store.db.prepare('UPDATE po_line SET project_id = ? WHERE po_id = ?').run(j.projectId, poId);
  } else {
    const unit = factor ? { purchaseUnit: 'Karton', purchaseFactor: factor } : {};
    poId = j.w.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: j.itemId, qty, unitPriceRappen: price, taxCode: 'VST-M', projectId: j.projectId, ...unit }], idempotencyKey: key() }).poId;
  }
  j.w.must('po_send', { poId, idempotencyKey: key() });
  const poLineId = j.w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').pluck().get(poId);
  j.w.must('receipt_record', { poId, locationId: j.locationId, receivedAt: '2026-07-03', lines: [{ poLineId, qty }], idempotencyKey: key() });
  if (!billed) return;
  const billId = j.w.must('po_bill_draft', { poId, billDate: day, expenseAccountId: account(j.w, '4000'), idempotencyKey: key() }).bills[0].vendorBillId;
  if (matched) j.w.must('match_three_way_create', { billId, allowPartial: true, idempotencyKey: key() });
  j.w.must('post_vendor_bill', { vendorBillId: billId, idempotencyKey: key() });
}

/** What the reader takes off the purchases, as [source, units, Rappen]. */
const takenOff = (j) =>
  j.w.must('costing_drilldown', { projectId: j.projectId, component: 'goods' }).rows
    .filter((r) => r.sourceKind === 'goods_from_purchase')
    .map((r) => [r.qty, r.amountMinor]);

test('a direct delivery never reached the store, so goods from the store are new cost beside it', () => {
  for (const [name, how] of [['not billed yet', {}], ['billed', { billed: true }], ['billed and matched', { billed: true, matched: true }]]) {
    const j = job({ method: 'fifo' });
    order(j, { direct: true, ...how });
    must(j.take(6));
    assert.deepEqual([takenOff(j), j.card().costBreakdown.goodsMinor], [[], 6 * 2000], name);
  }
});

test('an order in cartons covers the pieces in them, before the bill and after it', () => {
  for (const [name, how] of [['not billed yet', {}], ['billed and matched', { billed: true, matched: true }]]) {
    const j = job({ method: 'fifo', stock: false });
    order(j, { qty: 2, price: 10_000, factor: 5, ...how });
    must(j.take(8));
    assert.deepEqual([takenOff(j), j.card().costMinor], [[[8, -16000]], 20000], name);
  }
});

test('a bill typed by hand and linked to a direct delivery is not taken off either', () => {
  const j = job({ method: 'fifo' });
  order(j, { direct: true });
  const { contact_id: supplier, id: poLineId } = j.w.store.db
    .prepare('SELECT o.supplier_contact_id AS contact_id, l.id FROM po_line l JOIN purchase_order o ON o.id = l.po_id WHERE l.workspace_id = ?')
    .get(j.w.workspaceId);
  j.w.must('record_expense', {
    vendorId: supplier, billDate: '2026-07-07', amountIsGross: false,
    lines: [{ text: 'Bretter', quantityMilli: 10000, unitPriceMinor: 2100, amountMinor: 21000, itemId: j.itemId, accountId: account(j.w, '4000'), taxCode: 'none', projectId: j.projectId }],
    idempotencyKey: j.w.key('re'),
  });
  const lineId = j.w.store.db.prepare('SELECT id FROM vendor_bill_line WHERE workspace_id = ?').pluck().get(j.w.workspaceId);
  j.w.must('link_bill_line', { lineId, poLineId, idempotencyKey: j.w.key('lk') });
  must(j.take(6));
  assert.deepEqual([takenOff(j), j.card().costBreakdown.goodsMinor], [[], 6 * 2000]);
});

/** A posted supplier bill of 10 boards whose line names no project of its own unless `line` says so. */
function supplierBill(j, { day, unit, line = { projectId: j.projectId } }) {
  j.w.must('record_expense', {
    vendorId: j.vendor(), billDate: day, amountIsGross: false,
    lines: [{ text: 'Bretter', quantityMilli: 10000, unitPriceMinor: unit, amountMinor: 10 * unit, itemId: j.itemId, accountId: account(j.w, '4000'), taxCode: 'none', ...line }],
    idempotencyKey: j.w.key('re'),
  });
}

test('a bill line split between two jobs covers only this job\'s share of its pieces', () => {
  const j = job({ method: 'fifo' });
  set(j.w, 'bills.line_split', 'on');
  const second = j.project({ name: 'Carport Aebi' });
  supplierBill(j, { day: '2026-07-02', unit: 2000, line: { splits: [{ projectId: j.projectId, percent: 60 }, { projectId: second, percent: 40 }] } });
  must(j.take(9));
  assert.deepEqual([takenOff(j), j.card().costMinor], [[[6, -12000]], 9 * 2000]);
});

test('the oldest purchase is taken off first', () => {
  const j = job({ method: 'fifo' });
  supplierBill(j, { day: '2026-07-05', unit: 3000 });
  supplierBill(j, { day: '2026-07-03', unit: 1000 });
  must(j.take(4));
  assert.deepEqual(takenOff(j), [[4, -4000]]);
});

test('FIFO: the freight of a delivery leaves with its pieces, and only theirs', () => {
  const j = job({ method: 'fifo', stock: false });
  const receipt = j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01' }).movement;
  j.moved(0, 'landed_cost', { refMovementId: receipt.id, costAmountMinor: 500, effectiveDate: '2026-07-02' });
  must(j.take(4));
  assert.equal(j.card().costBreakdown.goodsMinor, 4 * 2000 + 200);
  must(j.take(6));
  assert.equal(j.card().costBreakdown.goodsMinor, 10 * 2000 + 500);
});

test('FIFO: goods taken before their receipt is dated still carry its cost', () => {
  const j = job({ method: 'fifo', stock: false });
  j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-05' });
  must(j.take(4, { effectiveDate: '2026-07-03' }));
  const card = j.card();
  assert.deepEqual([card.costBreakdown.goodsMinor, card.goodsWithoutCost], [8000, []]);
});

test('weighted average: pieces without a cost leave first and are named, the rest carry the average', () => {
  const j = job({ method: 'weighted_average', stock: false });
  j.moved(5, 'receipt', { effectiveDate: '2026-07-01' });
  j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-02' });
  must(j.take(8));
  const card = j.card();
  assert.deepEqual([card.costBreakdown.goodsMinor, card.goodsWithoutCost.map((g) => g.qty)], [3 * 2000, [5]]);
});

test('after a credit note gave the goods back, neither line is revenue of the job', () => {
  const j = job({ propose: true });
  set(j.w, 'billing.credit_note_time', 'always');
  const m = must(j.take(3)).movement;
  const first = must(j.bill([m.id]));
  must(j.w.run('issue_invoice', { invoiceId: first.invoiceId, idempotencyKey: j.w.key('iss') }));
  const rows = () => j.w.must('costing_drilldown', { projectId: j.projectId, component: 'revenue' }).rows;
  assert.equal(rows().length, 1);
  const cn = must(j.w.run('create_credit_note', { fromInvoiceId: first.invoiceId, idempotencyKey: j.w.key('cn') }));
  must(j.w.run('transition_document', { documentId: cn.document?.id ?? cn.creditNote?.id, to: 'issued', idempotencyKey: j.w.key('ci') }));
  assert.deepEqual(rows(), []);
});

test('the price is the one of the day the goods were taken and of their quantity', () => {
  const j = job({ propose: true });
  const priceListId = j.w.must('price_lists_upsert', { name: 'Moser', currency: 'CHF', contactId: j.w.contactId, idempotencyKey: j.w.key('pl') }).priceList.id;
  const price = (priceMinor, validFrom, extra = {}) => j.w.must('price_lists_set_price', { priceListId, itemId: j.itemId, priceMinor, validFrom, idempotencyKey: j.w.key('pli'), ...extra });
  price(4400, '2026-01-01');
  price(4000, '2026-01-01', { minQtyMilli: 3000 });
  price(4800, '2026-07-07');
  price(4600, '2026-07-07', { minQtyMilli: 3000 });
  must(j.take(2));
  must(j.take(3));
  must(j.take(1, { effectiveDate: '2026-07-07' }));
  assert.deepEqual(j.open().map((o) => [o.quantityMilli, o.unitPriceMinor]), [[2000, 4400], [3000, 4000], [1000, 4800]]);
});

test('goods of another customer\'s job do not go onto this customer\'s invoice', () => {
  const j = job({ propose: true });
  const stranger = j.w.must('create_contact', { partyRole: 'customer', name: 'Gasthof Lindenhof', idempotencyKey: j.w.key('c') }).contact.id;
  const theirs = j.project({ name: 'Theke Lindenhof', contactId: stranger });
  const own = must(j.take(1)).movement;
  const foreign = must(j.take(1, { projectId: theirs })).movement;
  const r = j.bill([own.id, foreign.id]);
  assert.deepEqual([r.error, r.items], ['mixed_contacts', [{ source: 'stock', id: foreign.id }]]);
  nothingDrafted(j, 0);
});

test('the open goods and the draft keep to the project and the days asked for', () => {
  const second = 'Carport Aebi';
  for (const [name, filter, kept] of [
    ['project', (p) => ({ projectId: p }), ['other']],
    ['from', () => ({ fromDate: '2026-07-06' }), ['late', 'other']],
    ['through', () => ({ throughDate: '2026-07-05' }), ['early']],
  ]) {
    const j = job({ propose: true });
    const otherProject = j.project({ name: second });
    const ids = {
      early: must(j.take(1, { effectiveDate: '2026-07-04' })).movement.id,
      late: must(j.take(1)).movement.id,
      other: must(j.take(1, { projectId: otherProject })).movement.id,
    };
    const want = kept.map((k) => ids[k]).sort();
    assert.deepEqual(j.open(filter(otherProject)).map((o) => o.id).sort(), want, name);
    must(j.w.run('billing_generate_invoice', { contactId: j.w.contactId, selection: 'all_open', ...filter(otherProject), idempotencyKey: j.w.key('b') }));
    assert.deepEqual(j.w.store.db.prepare('SELECT movement_id FROM stock_movement_billing WHERE workspace_id = ? ORDER BY movement_id').pluck().all(j.w.workspaceId), want, name);
  }
});

test('the part of a month takes off only what that month added', () => {
  const j = job({ method: 'fifo' });
  must(j.take(2));
  const slice = computeComponents(j.w.ctx, j.projectId, { basis: 'cost', statuses: ['approved'], from: '2026-07-01', asOf: '2026-07-31' });
  assert.equal(slice.goodsMinor, 4000);
});

/** Three pieces taken, billed, issued and credited in full: the note gave them back. */
function creditedGoods(j) {
  set(j.w, 'billing.credit_note_time', 'always');
  const movement = must(j.take(3)).movement;
  const { invoiceId } = must(j.bill([movement.id]));
  const issue = (documentId) => must(j.w.run('transition_document', { documentId, to: 'issued', idempotencyKey: j.w.key('iss') }));
  issue(invoiceId);
  const cn = must(j.w.run('create_credit_note', { fromInvoiceId: invoiceId, idempotencyKey: j.w.key('cn') }));
  const noteId = cn.document?.id ?? cn.creditNote?.id;
  issue(noteId);
  const cancel = () => j.w.run('transition_document', { documentId: noteId, to: 'cancelled', idempotencyKey: j.w.key('x') });
  return { movement, invoiceId, noteId, issue, cancel };
}
const live = (j) => count(j.w, 'stock_movement_billing', 'released_at IS NULL');

test('US-B02.37: a cancelled credit note takes goods back only while what it billed is still out', () => {
  for (const back of [0, 2, 3]) {
    const j = job({ propose: true });
    const c = creditedGoods(j);
    if (back > 0) must(j.back(back));
    const r = c.cancel();
    assert.deepEqual([r.ok ? null : r.error, r.movementIds, live(j)], back === 0 ? [null, undefined, 1] : ['changed_since_credit', [c.movement.id], 0], `${back} back`);
  }
});

test('US-B02.37: brought back, taken again and billed, the same pieces do not stand on two invoices', () => {
  const j = job({ propose: true });
  const c = creditedGoods(j);
  must(j.back(3));
  const again = must(j.take(3, { effectiveDate: '2026-07-09' })).movement;
  c.issue(must(j.bill([again.id])).invoiceId);
  assert.equal(c.cancel().error, 'changed_since_credit');
  assert.deepEqual([j.card().revenueMinor, live(j)], [15000, 1]);
});

test('US-B02.37: goods that came back before the bill were never on it, so the note is cancelled', () => {
  const j = job({ propose: true });
  must(j.take(2));
  must(j.back(2));
  assert.ok(creditedGoods(j).cancel().ok);
});

test('US-B02.37: the cancel is judged again under the write lock: billed or brought back meanwhile, nothing is cancelled', () => {
  for (const [error, theirs] of [
    ['billed_again', (j, c) => ['billing_generate_invoice', billing(j, [c.movement.id])]],
    ['changed_since_credit', (j) => ['inventory_move', moving(j, 1, 'return')]],
  ]) {
    race((j) => {
      const c = creditedGoods(j);
      return {
        mine: ['transition_document', { documentId: c.noteId, to: 'cancelled' }],
        theirs: theirs(j, c),
        look: (answer) => {
          assert.equal(answer.error, error, JSON.stringify(answer));
          assert.equal(j.w.store.db.prepare('SELECT status FROM document WHERE id = ?').pluck().get(c.noteId), 'issued');
          assert.equal(live(j), error === 'billed_again' ? 1 : 0);
        },
      };
    });
  }
});

test('§H-TENANT: a proposal that names another company\'s project shows no name for it', () => {
  const j = job();
  const other = neighbour(j);
  j.w.store.db.prepare("UPDATE project SET name = 'Geheimes Vorhaben' WHERE id = ?").run(other.projectId);
  const { actionId } = propose(j, { qty: -2, movementType: 'issue' });
  const db = j.w.store.db;
  const labels = () => j.w.must('list_drafted_actions', {}).actions.find((a) => a.actionId === actionId).payloadLabels;
  assert.equal(labels().projectId, 'Terrasse Moser');
  db.prepare("UPDATE agent_action SET payload_json = json_set(payload_json, '$.projectId', ?) WHERE id = ?").run(other.projectId, actionId);
  assert.equal(labels().projectId, undefined);
});
