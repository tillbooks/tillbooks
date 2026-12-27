/**
 * A proposal that waits while TILL is upgraded still says what it said: a column or table added later is digested only
 * where a record uses it (`vorschlagPin.ts`). The rows are written by hand under fixed ids, and the digests below were
 * recorded with the build before the columns (train D, e38ef65d0a): a new one here is a proposal that every waiting
 * company loses at the upgrade («the record behind this proposal changed», which would be untrue). Invented data.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const AT = '2026-07-16T08:00:00.000Z';
const WS = 'ws_pin';

/** A book with one draft of each kind, none of which uses anything newer than train D. */
function book() {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location: ':memory:', clock });
  const db = store.db;
  db.pragma('foreign_keys = OFF');
  const put = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  put('workspace', { id: WS, name: 'Schreinerei Lindenhalde GmbH', base_currency: 'CHF', fiscal_year_start: '01-01', created_at: AT });
  put('contact', { id: 'c_1', workspace_id: WS, name: 'Atelier Rebberg', party_role: 'both', created_at: AT });
  put('item', { id: 'i_1', workspace_id: WS, name: 'Regal', created_at: AT });
  put('document', { id: 'd_1', workspace_id: WS, type: 'credit_note', status: 'draft', contact_id: 'c_1', currency: 'CHF', subtotal_minor: 9000, created_at: AT });
  put('document_line', { id: 'dl_1', workspace_id: WS, document_id: 'd_1', position: 1, description: 'Montage', quantity_milli: 1000, unit_price_minor: 9000, line_total_minor: 9000 });
  put('sales_order', { id: 'o_1', workspace_id: WS, number: 'AU-2026-0001', contact_id: 'c_1', quote_id: 'q_1', status: 'draft', currency: 'CHF', order_date: '2026-07-16', actor: 'user_1', created_at: AT });
  put('so_line', { id: 'ol_1', workspace_id: WS, sales_order_id: 'o_1', item_id: 'i_1', description: 'Regal', qty: 2000, unit_price_rappen: 12000, sort: 1, created_at: AT });
  put('stock_location', { id: 'loc_1', workspace_id: WS, name: 'Werkstatt', created_at: AT });
  put('delivery_note', { id: 'n_1', workspace_id: WS, number: 'LS-2026-0001', sales_order_id: 'o_1', location_id: 'loc_1', status: 'draft', actor: 'user_1', created_at: AT });
  put('dn_line', { id: 'nl_1', workspace_id: WS, delivery_note_id: 'n_1', so_line_id: 'ol_1', qty: 2000, created_at: AT });
  put('vendor_credit', { id: 'vc_1', workspace_id: WS, contact_id: 'c_1', status: 'draft', credit_date: '2026-07-16', currency: 'CHF', gross_minor: 5000, net_minor: 5000, tax_amount_minor: 0, expense_account_id: 'a_1', created_by: 'user_1', created_at: AT });
  const ctx = makeContext(store, { workspaceId: WS, actor: 'agent', clock, ids: sequenceIdGen() });
  const digest = (verb, payload) => pinFor(ctx, verb, { workspaceId: WS, ...payload })?.digest;
  return { db, store, digest };
}

const CASES = {
  issue_credit_note: { creditNoteId: 'd_1' },
  sales_order_confirm: { salesOrderId: 'o_1' },
  sales_order_update: { salesOrderId: 'o_1' },
  delivery_note_issue: { deliveryNoteId: 'n_1' },
  delivery_note_reverse: { deliveryNoteId: 'n_1' },
  post_vendor_credit: { vendorCreditId: 'vc_1' },
};
const RECORDED = {
  issue_credit_note: '3be02f3ed0121ad9b2b83d5d7140a67efe35c783fa0d42e06a3ca47a9fc2d711',
  sales_order_confirm: 'f2330b4bda4fc97e6ff0c95fb31703f88d5e25c8fbd223b188facede14157027',
  sales_order_update: 'abccaf19570f7db1ec7c29bef4a81100e1506da48304a1d83e68f2338c752bcd',
  delivery_note_issue: '66dae70e3999a611bd6ccc4e76f96be77bdcdf99dd75150603a0402acd646905',
  delivery_note_reverse: '96cce8d9dc47da6a6738dc07335feb2881f8558a1afca93ff13a5b977227259f',
  post_vendor_credit: '0ff1fda3384b7ef36b5dce979419a425600d84d8cf3750122eaa605120109163',
};

test('a proposal from before the new columns digests as it did', () => {
  const { store, digest } = book();
  assert.deepEqual(Object.fromEntries(Object.entries(CASES).map(([verb, input]) => [verb, digest(verb, input)])), RECORDED);
  store.close();
});

test('what is used counts: each new fact on the record makes its proposal another one', () => {
  for (const [verb, change] of [
    ['issue_credit_note', "UPDATE document SET order_effect = 'goods_back' WHERE id = 'd_1'"],
    ['sales_order_confirm', "UPDATE sales_order SET wanted_on = '2026-08-03' WHERE id = 'o_1'"],
    ['sales_order_confirm', "UPDATE sales_order SET title = 'Regale' WHERE id = 'o_1'"],
    ['sales_order_confirm', "UPDATE sales_order SET quote_texts = 1 WHERE id = 'o_1'"],
    ['sales_order_confirm', "UPDATE so_line SET promised_on = '2026-08-10' WHERE id = 'ol_1'"],
    ['delivery_note_issue', "UPDATE delivery_note SET shipped_on = '2026-07-20' WHERE id = 'n_1'"],
    ['delivery_note_issue', "UPDATE dn_line SET lot_id = 'lot_1' WHERE id = 'nl_1'"],
    ['post_vendor_credit', "UPDATE vendor_credit SET amount_is_gross = 0 WHERE id = 'vc_1'"],
    ['post_vendor_credit', "UPDATE vendor_credit SET fx_rate = '0.95' WHERE id = 'vc_1'"],
    ['post_vendor_credit', `INSERT INTO vendor_credit_line (id, workspace_id, vendor_credit_id, position, kind, amount_minor, tax_code, account_id, net_minor, tax_minor, gross_minor, created_at) VALUES ('vl_1', '${WS}', 'vc_1', 1, 'normal', 5000, 'VSM81', 'a_1', 5000, 0, 5000, '${AT}')`],
  ]) {
    const { db, store, digest } = book();
    db.exec(change);
    assert.notEqual(digest(verb, CASES[verb]), RECORDED[verb], `${verb}: ${change}`);
    store.close();
  }
});
