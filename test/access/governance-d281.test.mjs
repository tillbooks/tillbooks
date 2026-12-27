// @ts-nocheck
/**
 * D281 (owner, 17.12.2026), the Sicherheit Fix rows of this branch, asserted to BITE:
 *
 *  - `act-control-settings`: under `access.control_settings_owner = manage_settings` a control key also needs the
 *    settings right; under `as_built` (default, today) the key's own right decides alone.
 *  - `sod-one-key`: one table answers "where does four eyes apply?" and every listed key is live.
 *  - `id-area-map`, `exp-every-file`, `ein-requisition`: every verb has an area and a rung; purchasing is apart from
 *    contacts though both carry `manage_master_data`; every file verb is «exportieren»; approving a requisition is
 *    «freigeben»; no money right sits below «freigeben».
 *
 * Synthetic book, invented names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from '../payments/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ok, err } from '../../dist/core/result.js';
import { settingsSet, settingsReset, getSetting } from '../../dist/core/settings/settings.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { CONTROL_SETTING_KEYS } from '../../dist/core/access/controlSettings.js';
import { FOUR_EYES, fourEyesOverview } from '../../dist/core/access/fourEyes.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { ACTION_AREAS, ACTION_RUNGS, MONEY_CAPABILITIES, actionPlaceOf } from '../../dist/core/access/areaMap.js';

/** A context that holds every right but `manage_settings`: a payer, a bookkeeper, never the settings admin. */
function payerOf(t) {
  return makeContext(t.store, {
    workspaceId: t.workspaceId,
    actor: 'user_payer',
    clock: t.clock,
    ids: t.ids,
    capabilities: { assert: (c) => (c === 'manage_settings' ? err('permission_denied', { capability: c }) : ok()) },
  });
}

test('act-control-settings: every control key is a live setting', () => {
  for (const key of CONTROL_SETTING_KEYS) assert.ok(settingDef(key) !== undefined, `${key} is live`);
});

test('act-control-settings: as_built (today) lets the payer loosen the run four eyes; manage_settings refuses them and keeps the value', () => {
  const t = setup();
  const payer = payerOf(t);
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_by_other', value: 'on', idempotencyKey: 'cs-on' }));
  must(settingsSet(payer, { key: 'creditor_payments.release_by_other', value: 'off', idempotencyKey: 'cs-off-1' }), 'as_built: the payer may');
  assert.equal(getSetting(t.ctx, 'creditor_payments.release_by_other'), 'off');

  must(settingsSet(t.ctx, { key: 'creditor_payments.release_by_other', value: 'on', idempotencyKey: 'cs-on-2' }));
  must(settingsSet(t.ctx, { key: 'access.control_settings_owner', value: 'manage_settings', idempotencyKey: 'cs-mode' }));
  const refused = settingsSet(payer, { key: 'creditor_payments.release_by_other', value: 'off', idempotencyKey: 'cs-off-2' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'permission_denied');
  assert.equal(refused.capability, 'manage_settings');
  assert.equal(getSetting(t.ctx, 'creditor_payments.release_by_other'), 'on', 'the four eyes stay on');
  const reset = settingsReset(payer, { key: 'bills.approval_threshold_minor', idempotencyKey: 'cs-reset' });
  assert.equal(reset.error, 'permission_denied', 'a reset is a change too');
  // A key that is no control is untouched by the mode.
  must(settingsSet(payer, { key: 'bills.coding_suggest', value: 'off', idempotencyKey: 'cs-free' }), 'a non-control key');
  // The owner holds both rights.
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_by_other', value: 'off', idempotencyKey: 'cs-owner' }), 'the owner');
});

test('sod-one-key: one table, every key live, the overview reads the book', () => {
  const t = setup();
  for (const row of FOUR_EYES) if (row.key !== null) assert.ok(settingDef(row.key)?.schema.values.includes(row.otherPersonValue), `${row.kind}: ${row.key} admits ${row.otherPersonValue}`);
  const today = Object.fromEntries(fourEyesOverview(t.ctx).map((r) => [r.kind, r.on]));
  assert.deepEqual(today, { vendor_bill: true, payment_run: false, payroll_run: false, requisition: false, purchase_order: false, po_amendment: false, price_change: false, credit_limit: false, cancellation: false }, 'today: only the bill is fixed on');
  must(settingsSet(t.ctx, { key: 'purchasing.approve_by_other', value: 'other_person', idempotencyKey: 'fe-po' }));
  must(settingsSet(t.ctx, { key: 'requisitions.self_approve', value: 'forbidden', idempotencyKey: 'fe-rq' }));
  const after = Object.fromEntries(fourEyesOverview(t.ctx).map((r) => [r.kind, r.on]));
  assert.deepEqual(after, { vendor_bill: true, payment_run: false, payroll_run: false, requisition: true, purchase_order: true, po_amendment: true, price_change: false, credit_limit: false, cancellation: false });
});

const places = new Map(
  ACTIONS.map((a) => {
    let caps = [];
    try {
      caps = requiredCapabilitiesFor(a.name, {});
    } catch {
      caps = [];
    }
    return [a.name, { ...actionPlaceOf(a.name, a.kind, caps), caps, kind: a.kind }];
  }),
);

test('id-area-map: every verb has a known area and rung', () => {
  for (const [verb, p] of places) {
    assert.ok(ACTION_AREAS.includes(p.area), `${verb}: area ${p.area}`);
    assert.ok(ACTION_RUNGS.includes(p.rung), `${verb}: rung ${p.rung}`);
  }
});

test('id-area-map: purchasing and contacts are apart, though both carry manage_master_data', () => {
  for (const verb of ['po_upsert', 'po_submit', 'requisition_upsert', 'requisition_approve', 'supplier_price_export']) assert.equal(places.get(verb)?.area, 'einkauf', verb);
  for (const verb of ['create_contact', 'contacts_merge', 'list_contacts']) assert.equal(places.get(verb)?.area, 'kontakte', verb);
  assert.ok(places.get('po_upsert').caps.includes('manage_master_data') && places.get('contacts_merge').caps.includes('manage_master_data'));
});

test('ein-requisition: approving a requisition is «freigeben», writing one is «bearbeiten»', () => {
  assert.equal(places.get('requisition_approve').rung, 'freigeben');
  assert.equal(places.get('requisition_upsert').rung, 'bearbeiten');
});

test('exp-every-file: every verb that makes a file is «exportieren», reading on screen stays «lesen»', () => {
  const files = ['export_statement', 'export_vendor_bills', 'po_export', 'po_render', 'export_journal', 'export_statements', 'export_vat', 'vat_export_ech0217', 'vat_bookings_export', 'get_dunning_pdf', 'payroll_handoff_export', 'payroll_slip_file', 'delivery_note_render', 'sales_order_render', 'time_export', 'project_export', 'expense_claim_export', 'asset_report_export', 'supplier_price_export', 'supplier_return_render', 'config_export', 'export_workspace', 'create_backup', 'evv_file', 'pos_receipt_reprint'];
  for (const verb of files) assert.equal(places.get(verb)?.rung, 'exportieren', verb);
  for (const verb of ['po_get', 'list_contacts', 'income_statement']) assert.equal(places.get(verb)?.rung, 'lesen', verb);
});

test('id-area-map: no rung below «freigeben» holds post, pay, issue, unlock_period or vat_file', () => {
  const below = new Set(['lesen', 'bearbeiten']);
  for (const [verb, p] of places) {
    if (below.has(p.rung)) assert.ok(!p.caps.some((c) => MONEY_CAPABILITIES.has(c)), `${verb} at ${p.rung} needs ${p.caps.join(',')}`);
  }
  // The money and statutory acts the critic named, and the files handed to a counterparty.
  for (const verb of ['vat_mark_filed', 'wage_file_upload', 'generate_pain001']) assert.equal(places.get(verb)?.rung, 'freigeben', verb);
  for (const verb of ['send_invoice', 'po_send']) assert.equal(places.get(verb)?.rung, 'exportieren', verb);
});

function must(res, label = 'result') {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  return res;
}
