// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.21, row kr-io-import: bills from a CSV table, preview then apply,
 * drafts only, idempotent on (supplier, invoice number). Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billCounts } from './support.mjs';
import { importVendorBills, listVendorBills } from '../../dist/core/purchase/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const CSV = [
  'supplier;invoice_number;bill_date;due_date;amount;tax_code;account;text',
  'Synthetica Papier AG;SP-10;2026-07-01;2026-07-31;1081.00;VST-M;6500;Kopierpapier',
  'Synthetica Papier AG;SP-11;2026-07-02;;216.20;VST-M;6500;',
  'Synthetica Papier AG;SP-12;01.07.2026;;100.00;VST-M;6500;',
  'Unbekannt GmbH;U-1;2026-07-03;;50.00;none;6500;',
  'Synthetica Papier AG;SP-13;2026-07-04;;50.00;;6500;',
].join('\n');

test('kr-io-import: the preview names each row that would not import and writes nothing; apply makes drafts only; a re-import adds nothing', () => {
  const t = setup();
  addVendor(t.ctx, 'Synthetica Papier AG', 'v-imp');
  const counts0 = billCounts(t.store, t.workspaceId);
  const preview = importVendorBills(t.ctx, { csv: CSV, preview: true, idempotencyKey: 'imp-p' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.importable, 2);
  assert.deepEqual(preview.skipped.map((s) => s.line), [4, 5, 6]);
  assert.match(preview.skipped.find((s) => s.line === 6).reason, /VAT code/);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts0, 'a preview writes nothing');

  const applied = importVendorBills(t.ctx, { csv: CSV, idempotencyKey: 'imp-a' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.created.length, 2);
  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.bills, counts0.bills + 2);
  assert.equal(after.entries, counts0.entries, 'nothing posts');
  const drafts = listVendorBills(t.ctx, { status: 'draft' }).bills;
  assert.deepEqual(drafts.map((b) => [b.vendorReference, b.grossMinor]).sort(), [['SP-10', 108100], ['SP-11', 21620]]);

  const again = importVendorBills(t.ctx, { csv: CSV, idempotencyKey: 'imp-b' });
  assert.equal(again.created.length, 0, 'a re-import adds nothing');
  assert.equal(billCounts(t.store, t.workspaceId).bills, after.bills);
  assert.equal(settingsSet(t.ctx, { key: 'bills.import_duplicate', value: 'refuse', idempotencyKey: 'imp-s' }).ok, true);
  assert.equal(importVendorBills(t.ctx, { csv: CSV, idempotencyKey: 'imp-c' }).error, 'duplicate_bill');
  assert.equal(importVendorBills(t.ctx, { csv: 'supplier\n', idempotencyKey: 'imp-d' }).error, 'invalid_input');
});
