// @ts-nocheck
/**
 * D00 G1 (security review 19.12.2026, two MEDIUM findings fixed by class): a new column is never left out silently.
 *
 *  1. ADDITIVE COLUMNS AGAINST THE CREATE TABLE. `CREATE TABLE IF NOT EXISTS` never widens a table an existing book
 *     already has, so every column a sales table gained after it first shipped must also be in `ADDITIVE_COLUMNS`
 *     (else an upgraded book lacks it and the first read throws). `FIRST_SHIPPED` freezes each table's columns as it
 *     was first created; a table not in it fails until it is added (as first created). Plus the upgrade itself: a book
 *     created with the group table as it first shipped opens and resolves a percent group price.
 *  2. PINNED CHILD COLUMNS AGAINST PRAGMA. Every child table a Vorschlag pin digests (`PIN_RECORDS[*].children`):
 *     each column SQLite holds is pinned, is the row identity, the tenant or the parent key, or is waived here with
 *     its reason. A new money column on a pinned child (`adjust_bp`) fails until someone decides.
 *
 * Both guards carry a mutant in the G1 mutant script (an entry dropped from either list must turn them red).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { SALES_SCHEMA_SQL } from '../../dist/core/sales/schema.js';
import { SCHEMA_SQL, ADDITIVE_COLUMNS } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { PIN_RECORDS } from '../../dist/core/agent/vorschlagPin.js';
import { book } from '../sales/so-w0-support.mjs';

/** The columns of each `CREATE TABLE IF NOT EXISTS t (...)` block of a schema string. */
function createColumns(sql) {
  const out = new Map();
  for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)) {
    const cols = [];
    for (const raw of m[2].split('\n')) {
      const line = raw.trim();
      if (line.length === 0 || line.startsWith('--')) continue;
      const word = line.split(/\s+/)[0].replace(/,$/, '');
      if (/^(UNIQUE|PRIMARY|FOREIGN|CHECK|CONSTRAINT)$/i.test(word)) continue;
      cols.push(word);
    }
    out.set(m[1], cols);
  }
  return out;
}

/**
 * Each sales table's columns as it FIRST shipped: develop before G1 for the tables develop had, the first G1 commit
 * (`8fcc503a0`) for the tables G1 made, and the table as written for `unit_conversion` (new in G1 round 2, never
 * widened). Frozen: never edit an entry to make the guard pass; add the column to `ADDITIVE_COLUMNS` instead.
 */
const FIRST_SHIPPED = {
  item_category: ['id', 'workspace_id', 'name', 'parent_id', 'sort', 'created_at'],
  price_list: ['id', 'workspace_id', 'name', 'contact_id', 'segment', 'created_at'],
  price_list_item: ['id', 'workspace_id', 'price_list_id', 'item_id', 'price_minor', 'currency', 'valid_from', 'created_at'],
  item_unit: ['id', 'workspace_id', 'item_id', 'unit', 'num', 'den', 'gtin', 'changed_reason', 'created_at'],
  unit_conversion: ['id', 'workspace_id', 'from_unit', 'to_unit', 'num', 'den', 'changed_reason', 'created_by', 'created_at'],
  price_list_group_price: ['id', 'workspace_id', 'price_list_id', 'price_group', 'price_minor', 'adjust_minor', 'currency', 'valid_from', 'valid_to', 'unit', 'min_qty_milli', 'status', 'created_by', 'decided_by', 'decided_at', 'created_at'],
  item_bulk_act: ['id', 'workspace_id', 'kind', 'actor', 'created_at', 'reason', 'selection_digest', 'revert_of', 'partial', 'changes_json', 'created_item_ids_json'],
  price_trace: ['workspace_id', 'id', 'format', 'day', 'quantity_milli', 'unit', 'unit_num', 'unit_den', 'price_minor', 'currency', 'source', 'stock_unit', 'steps_json', 'not_used_json', 'created_at'],
  price_trace_rule: ['workspace_id', 'trace_id', 'rule_id'],
  item_import_preview: ['id', 'workspace_id', 'actor', 'created_at', 'expires_at', 'rows_json', 'matched_digest', 'committed_act'],
  item_unit_change: ['id', 'workspace_id', 'item_id', 'item_unit_id', 'valid_from', 'num', 'den', 'reason', 'created_by', 'created_at'],
  // D04.4a, new on 23.12.2026.
  price_rule: ['id', 'workspace_id', 'seq', 'rev', 'version_of', 'name', 'step', 'kind', 'value_minor', 'value_bp', 'currency', 'unit', 'who_all', 'what_all', 'scale_unit', 'valid_from', 'valid_to', 'net', 'also_on_net', 'state', 'created_by', 'created_at', 'decided_by', 'decided_at', 'close_requested_by', 'close_requested_at', 'stopped_by', 'stopped_at'],
  price_rule_axis: ['id', 'workspace_id', 'rule_id', 'side', 'axis', 'value'],
  price_rule_scale: ['id', 'workspace_id', 'rule_id', 'of', 'scope', 'from_value', 'value_minor', 'value_bp'],
  price_rule_edit: ['id', 'workspace_id', 'rule_id', 'rev', 'actor', 'at', 'change_json'],
};

test('guard: every sales column added after a table first shipped is in ADDITIVE_COLUMNS', () => {
  const additive = new Set(ADDITIVE_COLUMNS.map((c) => `${c.table}.${c.column}`));
  const missing = [];
  for (const [table, cols] of createColumns(SALES_SCHEMA_SQL)) {
    const first = FIRST_SHIPPED[table];
    assert.ok(first !== undefined, `${table}: a new sales table; add it to FIRST_SHIPPED as first created`);
    for (const c of cols) if (!first.includes(c) && !additive.has(`${table}.${c}`)) missing.push(`${table}.${c}`);
  }
  assert.deepEqual(missing, [], 'a column a book of an earlier version lacks: add it to ADDITIVE_COLUMNS');
});

test('upgrade: a book whose group table is as it first shipped opens and resolves a percent group price', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-g1-upgrade-'));
  try {
    const file = join(dir, 'till.db');
    const first = FIRST_SHIPPED.price_list_group_price;
    // The shipped schema with the group table cut back to its first columns.
    const old = SCHEMA_SQL.replace(/CREATE TABLE IF NOT EXISTS price_list_group_price \([\s\S]*?\n\);/, (block) =>
      block
        .split('\n')
        .filter((line) => {
          const w = line.trim().split(/\s+/)[0]?.replace(/,$/, '');
          return !w || line.trim().startsWith('--') || /^(CREATE|\);|UNIQUE)/.test(line.trim()) || first.includes(w);
        })
        .join('\n')
        .replace(/,(\s*\n\);)$/, '$1'),
    );
    const db = new Database(file);
    db.exec(old);
    const before = db.prepare('PRAGMA table_info(price_list_group_price)').all().map((c) => c.name);
    assert.equal(before.includes('adjust_bp'), false, 'the fixture is the old shape');
    db.close();
    const store = new SqliteStore(file);
    const after = store.db.prepare('PRAGMA table_info(price_list_group_price)').all().map((c) => c.name);
    for (const c of ['adjust_bp', 'close_requested_by', 'close_requested_at', 'carried_by']) assert.ok(after.includes(c), c);
    const w = book({ name: 'Papeterie Olten GmbH', store });
    const item = w.must('create_item', { name: 'Heft A5', defaultUnitPriceMinor: 450, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'up-i' }).item.id;
    w.must('update_item', { itemId: item, patch: { priceGroup: 'HEFT' } });
    const pl = w.must('price_lists_upsert', { name: 'Schulen', contactId: w.contactId, idempotencyKey: 'up-pl' }).priceList.id;
    w.must('price_lists_set_group_price', { priceListId: pl, priceGroup: 'HEFT', adjustBp: -2000, validFrom: '2026-01-01', idempotencyKey: 'up-g' });
    assert.equal(w.must('price_resolve', { itemId: item, contactId: w.contactId, at: '2026-07-16' }).priceMinor, 360);
    store.db.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Columns of a pinned child table that are not digested, each with its reason. `id`, `workspace_id` and the child's
 * parent key are exempt generically. Everything else is named: a column added later fails until it is pinned or
 * waived here.
 */
const CHILD_WAIVERS = {
  // D309: a draft bill's lines and retention, pinned whole by post_vendor_bill and approve_vendor_bill.
  vendor_bill_line: {
    po_line_id: 'the Einkauf match of the line (link_bill_line): no posting, payment or correction reads it',
    receipt_line_id: 'the Einkauf match of the line (link_bill_line): no posting, payment or correction reads it',
    created_at: 'when the line was written: an edit writes the lines anew, and only their content counts',
    tax_stated_minor: 'the VAT taken from the paper (D340 point 3): the pinned tax_minor holds the same figure',
  },
  // D341 (bills-credit): a drafted supplier credit is priced again by its posting, from the pinned amount and code.
  vendor_credit_line: {
    net_minor: 'computed from the pinned amount at the pinned code, and computed again by the posting',
    tax_minor: 'computed from the pinned amount at the pinned code, and computed again by the posting',
    gross_minor: 'computed from the pinned amount at the pinned code, and computed again by the posting',
    created_at: 'when the line was written with its draft: no verb edits it',
  },
  bill_retention: {
    created_by: 'who set the retention: never read to book',
    created_at: 'when the retention was set: an edit writes the row anew, and only its content counts',
  },
  price_list_item: {
    created_at: 'a same-day correction is told apart by created_at, but a new row is a new id in the digested set, so the set changes anyway',
    created_by: 'who entered the row: the second-person check reads it to refuse, never to price',
    decided_by: 'who decided: lifecycle of the check, never read to price',
    decided_at: 'when decided: lifecycle of the check, never read to price',
    close_requested_at: 'when a close was asked: the request itself (close_requested_by) is pinned',
    carried_by: 'who carried the row in a merge: read to refuse a decider, never to price',
  },
};
// The write-down of stock (OR 960c): cost less value. The value the post books is pinned (`value_rappen`), and so is the
// mark; this column only says how far below cost that value lies.
CHILD_WAIVERS.inventory_valuation_line = {
  write_down_rappen: 'cost less the pinned value_rappen: shown on the run, never read to post',
};
// A run's supplier credits (generation 54): written once when the run is written, and no UPDATE touches them.
CHILD_WAIVERS.payment_batch_item = {
  ...CHILD_WAIVERS.payment_batch_item,
  amount_typed: 'whether a person typed the pinned amount: read only to say why a credit was left open',
  credits_in_text: 'which credits the words of the transfer name: the amount to pay is pinned, and the words are in the file',
};
CHILD_WAIVERS.price_list_group_price = CHILD_WAIVERS.price_list_item;
// D00 G3 (D299, merged beside G1): the block warning a line keeps. Written by the line's own writer in its own
// transaction (po_upsert for po_line, the note's issue for dn_line, beside stock_movement_id) and read back only to
// show the warning on the order and the note; no act prices, books or sends from it. The census agrees
// (`UNPINNED_COLUMNS.po_line.block_warning` in vorschlagPin.ts).
// The stated price: the census says the same (`UNPINNED_COLUMNS.requisition_line.price_of_till` in vorschlagPin.ts).
CHILD_WAIVERS.requisition_line = {
  price_of_till: 'whether TILL made the pinned estimate itself (converted, or the item\'s cost): the order signs it as nobody\'s word and changes no figure for it',
};
CHILD_WAIVERS.po_line = {
  block_warning: 'the block warning stamped when po_upsert wrote the line (G3 R1), shown on the order view only; the line price, quantity and item are pinned',
};
// A10 US-A10.29, US-A10.32 (D315): the marks of a document line beside its pinned price.
const AGREED = 'what the line was agreed at: a unit change converts from it and the issue asks for a reason by it, under its own lock; the price that is booked and printed is pinned';
// D04.2: what TILL calculated when it priced the line.
const TRACE = 'which stored calculation the line points to: only price_explain reads it, and it prices, books and sends nothing; the price itself is pinned';
CHILD_WAIVERS.so_line = { ...CHILD_WAIVERS.so_line, price_trace_id: TRACE, price_origin: 'where the price came from: a later edit of the draft order reads it; no act prices, books or sends from it, and the price itself is pinned', from_offer: 'whether the line came from the offer: a later edit of the draft order reads it to keep the size of its box; the stamp itself is pinned' };
CHILD_WAIVERS.document_line = {
  agreed_price_minor: AGREED,
  agreed_unit: AGREED,
  agreed_unit_num: AGREED,
  agreed_unit_den: AGREED,
  agreed_deviation_reason: 'why an issued invoice departed from what was agreed, written by its issue; words that price nothing',
  price_trace_id: TRACE,
  price_origin: 'where the price came from: a later edit of the draft reads it; no act prices, books or sends from it, and the price itself is pinned',
};
// A55 D353: what the supplier was asked for, beside what is sent (`UNPINNED_COLUMNS.supplier_return_line`).
CHILD_WAIVERS.supplier_return_line = {
  asked_qty: 'what had been asked for, kept beside the quantity that is sent, which is pinned',
  order_net_minor: 'the order price of a line whose agreed price is pinned; only later returns of the order line read it',
};
// A10 US-A10.34: a changed word of an issued document; which word and what it says now are pinned.
CHILD_WAIVERS.document_issued_change = {
  old_value: 'what the word said before: the new value of the change before it, or the issued row, both pinned',
  reason: 'why it was changed; no act reads it',
  changed_on: 'the day of the change, drawn on the current paper only',
  actor: 'who changed it',
  created_at: 'when the row was written',
};
// A10 D311: a part of a document; everything it prints is pinned.
CHILD_WAIVERS.document_part = {
  created_at: 'when the part was written',
  edited_at: 'when its text was last changed by hand; the text itself is pinned',
  source_id: 'which record a source head stands for; what it prints (label, source_ref) is pinned',
  source_text_id: 'which master text it was copied from: a copy never follows it, the copied text is pinned',
  source_version: 'the version of that master text, shown on the draft only',
};
// D344 part 2: what stands beside the agreed day and the amount held back, which are pinned with their state.
const CASE_WHO = 'who wrote the row and when: the row itself is a new `seq` in the digested set';
CHILD_WAIVERS.invoice_due_extension = {
  original_due_date: 'the day the letter first asked for: `document.due_date` never moves and is pinned',
  reason: 'why more time was agreed: words that move no day',
  granted_on: CASE_WHO, created_by: CASE_WHO, created_at: CASE_WHO,
};
CHILD_WAIVERS.invoice_held_back = {
  reason_code: 'pinned where the record itself is approved (`held_back`); beside an invoice only amount and state count',
  note: 'words that hold back nothing', settle_note: 'words that hold back nothing',
  assignee_user_id: 'who looks after it: shown in Pendenzen, changes no amount', follow_up_on: 'when to look again: shown in Pendenzen, changes no amount',
  outcome: 'how a record ended: it books nothing, and that it ended is the pinned state',
  recorded_on: CASE_WHO, recorded_by: CASE_WHO, recorded_at: CASE_WHO,
};
CHILD_WAIVERS.dunning_item = {
  taken_back_on: 'set by the take-back alone; the send, the posting and the next run read it again under the write lock and leave the letter out',
};
CHILD_WAIVERS.dn_line = {
  block_warning: 'the block warning the note issue stamps in its own transaction (G3 R1), like stock_movement_id; shown on the note only, never read to book or price',
  // US-D03.40: that a line came back is pinned (return_movement_id).
  reversed_reason: 'why a line was taken back: shown on the note and in the history only',
  reversed_at: 'when a line was taken back: the year-end accrual reads it; the act itself reads the pinned return_movement_id',
  reversed_by: 'who took a line back: shown only',
};
// US-D03.37: the paper prints the wish of the order, not of a line; the promised day of a line is pinned.
CHILD_WAIVERS.so_line = {
  ...CHILD_WAIVERS.so_line,
  agreement_line_id: 'US-D03.43: which agreement line it counts against; the agreed quantity is judged on what stands when the act runs, price and quantity are pinned',
  wanted_on: 'the day the customer asked for this line: shown on the order only, no act prints, prices, books or sends from it',
};


// J01 US-J01.20: what a line names per lot is pinned as every row of its history (lot and target).
CHILD_WAIVERS.lot_reservation_change = {
  sales_order_id: 'follows from `so_line_id`: the pinned line carries its order',
  seq: 'the order the rows are digested in: a new row is one more row in the digested set',
  cause: 'why the row was written: moves no quantity', cause_ref: 'which act wrote the row: moves no quantity',
  changed_at: CASE_WHO, changed_by: CASE_WHO,
};
/**
 * The unpinned child columns that existed when this guard was written (19.12.2026), owned by other capabilities and
 * held meanwhile by the traced column census (`LIVE_READ_WAIVERS`, B-1). FROZEN: this list only ever shrinks (an
 * entry is removed when its column is pinned or waived above with a reason). A column not here, not pinned and not
 * waived fails: a NEW column is never left out silently. A stale entry (now pinned, waived or gone) fails too.
 */
const KNOWN_BEFORE_GUARD = new Set([
  'cycle_count_line.approved_by', 'cycle_count_line.approved_qty', 'cycle_count_line.counted_at', 'cycle_count_line.counted_by',
  'cycle_count_line.created_at', 'cycle_count_line.movement_id', 'cycle_count_line.status', 'cycle_count_line.updated_at',
  'dn_line.created_at', 'dn_line.stock_movement_id', 'document_line.account_override_id',
  'document_line.cost_price_minor', 'document_line.cost_source', 'document_line.filled_account_id', 'document_line.filled_from_item_at',
  'document_line.filled_price_minor', 'document_line.filled_tax_code', 'document_line.price_row_id', 'document_line.revenue_account_id',
  'document_line.set_basis', 'document_line.source_line_position',
  'dunning_item.fee_booked', 'dunning_item.send_error', 'dunning_item.sent_at',
  'expense_line.amount_base_minor', 'expense_line.billable', 'expense_line.created_at', 'expense_line.guests',
  'expense_line.idempotency_key', 'expense_line.merchant', 'expense_line.merchant_vat_no',
  'expense_line.own_note', 'expense_line.purpose', 'expense_line.quantity_milli',
  'expense_line.tax_base_minor', 'expense_line.tax_manual', 'expense_line.unit_price_minor', 'expense_line.unit_price_reason',
  'expense_line.updated_at', 'expense_line.venue', 'expense_line.warnings_json', 'goods_receipt_doc_line.billed_qty',
  'goods_receipt_doc_line.cost_overridden', 'goods_receipt_doc_line.movement_id', 'goods_receipt_doc_line.over_receipt_qty',
  'goods_receipt_doc_line.po_id', 'goods_receipt_doc_line.po_version_no', 'goods_receipt_doc_line.recognised_at',
  'goods_receipt_doc_line.reject_reason', 'goods_receipt_doc_line.rejected_at', 'goods_receipt_doc_line.reversal_movement_id',
  'goods_receipt_doc_line.reversal_trail_line_id', 'goods_receipt_doc_line.tax_code', 'goods_receipt_doc_line.trail_line_id',
  'inventory_valuation_line.item_name', 'inventory_valuation_line.reason', 'inventory_valuation_line.valuation_basis',
  'landed_cost_line.capitalisable_minor', 'landed_cost_line.created_at', 'landed_cost_line.deductible_share_bp',
  'landed_cost_line.vat_method', 'landed_cost_target.allocated_minor', 'landed_cost_target.created_at', 'landed_cost_target.movement_id',
  'landed_cost_target.original_movement_id', 'landed_cost_target.reversal_movement_id', 'landed_cost_target.unit_impact_minor',
  'migration_step_row.created_at', 'payment_batch_item.created_at', 'payment_batch_item.creditor_address',
  'payment_batch_item.end_to_end_id', 'payment_batch_item.execution_date', 'payment_batch_item.instr_id',
  'payment_batch_item.is_qr_iban', 'payment_batch_item.message', 'payment_batch_item.open_minor_at_batch',
  'payment_batch_item.posted_payment_id', 'payment_batch_item.seq', 'payment_batch_item.skonto_minor', 'payment_batch_item.skonto_reason',
  'po_amendment_line.before_description', 'po_amendment_line.before_qty', 'po_amendment_line.before_tax_code',
  'po_amendment_line.before_unit_price_rappen', 'po_line.blanket_line_id', 'po_line.price_source', 'requisition_line.converted_qty_milli',
  'so_line.ancillary', 'so_line.backorder_qty', 'so_line.closed_qty', 'so_line.cost_price_minor', 'so_line.cost_source',
  'so_line.created_at', 'so_line.fx_rate', 'so_line.invoiced_qty', 'so_line.price_row_id', 'so_line.source_line_position',
  'so_line.stamp_name', 'so_line.supply_date', 'so_line.supply_period_end',
  'so_line.unit_price_base_rappen', 'stocktake_line.created_at', 'supplier_return_line.movement_id',
  'supplier_return_line.reopened_qty', 'supplier_return_line.reversal_movement_id', 'supplier_return_line.reversal_trail_line_id',
  'supplier_return_line.trail_line_id',
]);

test('guard: every column of a pinned child table is pinned or waived with its reason', () => {
  const w = book({ name: 'Guard GmbH' });
  const unknown = [];
  const stillOpen = new Set();
  const seen = new Set();
  for (const [record, spec] of Object.entries(PIN_RECORDS)) {
    for (const child of spec.children ?? []) {
      const key = `${child.table}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cols = w.store.db.prepare(`PRAGMA table_info(${child.table})`).all().map((c) => c.name);
      assert.ok(cols.length > 0, `${record}: the pinned child ${child.table} is no table`);
      const pinned = new Set([...child.columns, 'id', 'workspace_id', child.fk]);
      for (const c of child.columns) assert.ok(cols.includes(c), `${record}: ${child.table}.${c} is pinned but is no column`);
      const waived = CHILD_WAIVERS[child.table] ?? {};
      for (const c of cols) {
        const id = `${child.table}.${c}`;
        const open = !pinned.has(c) && !(c in waived);
        if (open && !KNOWN_BEFORE_GUARD.has(id)) unknown.push(`${id} (${record})`);
        if (open) stillOpen.add(id);
      }
    }
  }
  assert.deepEqual(unknown, [], 'a child column neither pinned nor waived: pin it or name its reason in CHILD_WAIVERS');
  assert.deepEqual([...KNOWN_BEFORE_GUARD].filter((id) => !stillOpen.has(id)), [], 'a stale entry: remove it from KNOWN_BEFORE_GUARD');
});
