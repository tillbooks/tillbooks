/**
 * D235 W4, US-D03.30 (row ord-proforma, Add now off): `sales_order_render.kind = proforma` under
 * `sales_orders.proforma = on` (off by default: refused `invalid_state`). Titled "Proformarechnung, keine Rechnung",
 * net prices and the net total, NO VAT amount and no total with VAT (MWSTG Art. 27 Abs. 2); it files nothing and
 * posts nothing. The G05 kind `proforma` is registered. Synthetic data only (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { DOCUMENT_TEMPLATE_KINDS } from '../../dist/core/customization/documentTemplates.js';
import { book, confirmedOrder } from './so-w0-support.mjs';

const pdf = (r) => Buffer.from(r.preview.base64, 'base64').toString('latin1');
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;
const LINE = { description: 'Werkbank Esche', quantityMilli: 2000, unitPriceMinor: 120000, taxCode: 'UST81' };

test('the setting is off by default and the G05 kind proforma exists', () => {
  const d = settingDef('sales_orders.proforma');
  assert.deepEqual(d.schema, { type: 'enum', values: ['off', 'on'] });
  assert.equal(d.default, 'off');
  assert.ok(DOCUMENT_TEMPLATE_KINDS.includes('proforma'));
});

test('off (default): kind proforma is refused; the Auftragsbestätigung renders as before', () => {
  const w = book();
  const id = confirmedOrder(w, [LINE]);
  const r = w.run('sales_order_render', { salesOrderId: id, kind: 'proforma', idempotencyKey: w.key('p') });
  assert.equal(r.error, 'invalid_state');
  assert.equal(r.reason, 'proforma_off');
  assert.equal(w.run('sales_order_render', { salesOrderId: id, kind: 'rechnung', idempotencyKey: w.key('p') }).error, 'invalid_input');
  assert.equal(w.must('sales_order_render', { salesOrderId: id, idempotencyKey: w.key('ab') }).filed, true);
});

test('on: the Proforma says keine Rechnung, shows net prices and the net total, never VAT, files and posts nothing', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.proforma', value: 'on', idempotencyKey: w.key('s') });
  const id = confirmedOrder(w, [LINE]);
  const before = { files: count(w, 'stored_file'), entries: count(w, 'journal_entry'), docs: count(w, 'document') };
  const r = w.must('sales_order_render', { salesOrderId: id, kind: 'proforma', idempotencyKey: w.key('p') });
  assert.equal(r.kind, 'proforma');
  assert.equal(r.filed, false);
  assert.deepEqual(r.totals, { netMinor: 240000 });
  const text = pdf(r);
  assert.ok(text.includes('Proformarechnung, keine Rechnung'));
  assert.ok(text.includes("Total netto: CHF 2'400.00"));
  for (const forbidden of ['MWST', 'UST81', "2'594.40", "194.40"]) assert.ok(!text.includes(forbidden), forbidden);
  assert.ok(!/Total: CHF/.test(text), 'no total with VAT');
  assert.deepEqual({ files: count(w, 'stored_file'), entries: count(w, 'journal_entry'), docs: count(w, 'document') }, before);
});
