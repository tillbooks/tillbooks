// @ts-nocheck
/**
 * D234 W3, the four money riders of the Serie editor, asserted on what reaches the ISSUED line. Synthetic book
 * (Atelier Feldmann GmbH, customer Gärtnerei Lindenhof).
 *  - US-A12.12 (ser-item, ser-unit): a picked item fills text, price, unit and VAT code through Artikel's one
 *    filler; the issued line books the item's revenue account and code; an unknown item refuses `not_found`.
 *  - US-A12.13 (ser-currency): a currency the workspace keeps reaches the invoice; another refuses.
 *  - US-A12.11 (use-tax-contact, off): with Kontakte's `vat_treatment` absent every contact is domestic and
 *    nothing changes; a `foreign_business` contact prefills the not-taxable code on a Serie line and a Mandat fee.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, serie, tick, settled } from './w2-support.mjs';
import { mintWorkspace } from '../api/support.mjs';

function issued(w, scheduleId, day = '2026-07-16') {
  const run = settled(w, scheduleId).at(-1);
  assert.ok(run?.document_id, 'the tick drafted the period');
  const res = call(on(w, day), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: run.document_id, idempotencyKey: `${w.seed}-iss-${run.period_key}` });
  assert.equal(res.ok, true, JSON.stringify(res));
  return run.document_id;
}

const lineRow = (w, documentId) =>
  w.deps.store.db
    .prepare('SELECT item_id, description, unit_price_minor, tax_code, revenue_account_id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .get(w.workspaceId, documentId);

const accountId = (w, number) => w.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;

function creditor(w) {
  const res = call(w.deps, 'set_creditor_profile', {
    workspaceId: w.workspaceId,
    creditorName: 'Atelier Feldmann GmbH',
    address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
}

function withItem(seed) {
  const w = world(seed, { registered: true });
  creditor(w);
  const item = call(w.deps, 'create_item', {
    workspaceId: w.workspaceId,
    name: 'Gartenabo',
    defaultUnitPriceMinor: 24000,
    defaultTaxCode: 'UST26',
    revenueAccountId: accountId(w, '3400'),
    unit: 'flat',
    idempotencyKey: `${seed}-i`,
  });
  assert.equal(item.ok, true, JSON.stringify(item));
  return { w, item: item.item };
}

test('US-A12.12: a picked item fills text, price, unit and VAT code; the issued line books its account and code', () => {
  const { w, item } = withItem('mr1');
  const s = serie(w, { lines: [{ itemId: item.id, fillFromItem: true }] });
  assert.equal(s.lines[0].unitPriceMinor, 24000);
  assert.equal(s.lines[0].taxCode, 'UST26');
  assert.equal(s.lines[0].unit, 'flat', 'the item unit');
  assert.equal(typeof s.lines[0].description, 'string');
  assert.equal(s.lines[0].fillFromItem, undefined, 'the fill flag is never stored');
  tick(w, '2026-07-16');
  const line = lineRow(w, issued(w, s.id));
  assert.equal(line.item_id, item.id);
  assert.equal(line.unit_price_minor, 24000);
  assert.equal(line.tax_code, 'UST26');
  assert.equal(line.revenue_account_id, accountId(w, '3400'), 'the item account, not the 3200 fallback');
});

test('US-A12.12: a stated price and code win over the fill; a later item change does not move the stored line', () => {
  const { w, item } = withItem('mr2');
  const s = serie(w, { lines: [{ itemId: item.id, fillFromItem: true, unitPriceMinor: 20000, taxCode: 'UST81', unit: 'Jahr' }] });
  assert.deepEqual([s.lines[0].unitPriceMinor, s.lines[0].taxCode, s.lines[0].unit], [20000, 'UST81', 'Jahr']);
  assert.equal(call(w.deps, 'update_item', { workspaceId: w.workspaceId, itemId: item.id, patch: { defaultUnitPriceMinor: 30000 }, idempotencyKey: 'mr2-u' }).ok, true);
  tick(w, '2026-07-16');
  assert.equal(lineRow(w, issued(w, s.id)).unit_price_minor, 20000);
});

test('US-A12.12: an unknown or foreign item refuses not_found naming the line; fillFromItem without an item refuses', () => {
  const { w } = withItem('mr3');
  // An item of another workspace in the same book file reads as unknown (§H-TENANT).
  const other = mintWorkspace(w.deps, 'Fremde AG', 'mr3-other');
  const foreign = call(w.deps, 'create_item', { workspaceId: other.workspaceId, name: 'Fremd', defaultUnitPriceMinor: 100, idempotencyKey: 'mr3-f' });
  assert.equal(foreign.ok, true, JSON.stringify(foreign));
  for (const itemId of ['item_nope', foreign.item.id]) {
    const res = call(w.deps, 'create_recurring_schedule', {
      workspaceId: w.workspaceId,
      contactId: w.contactId,
      lines: [{ itemId, description: 'Abo', unitPriceMinor: 1000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-07-01',
      idempotencyKey: `mr3-${itemId}`,
    });
    assert.equal(res.error, 'not_found', JSON.stringify(res));
    assert.equal(res.field, 'lines[1].itemId');
  }
  const noItem = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ fillFromItem: true, description: 'Abo' }],
    interval: 'monthly',
    anchorDate: '2026-07-01',
    idempotencyKey: 'mr3-noitem',
  });
  assert.equal(noItem.error, 'invalid_input');
  assert.equal(noItem.field, 'lines[1].itemId');
});

test('US-A12.12: the update path fills too, and a free line still needs its price', () => {
  const { w, item } = withItem('mr4');
  const s = serie(w);
  const upd = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { lines: [{ itemId: item.id, fillFromItem: true }] } });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.schedule.lines[0].unitPriceMinor, 24000);
  const free = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { lines: [{ description: 'Frei', taxCode: 'UST81' }] } });
  assert.equal(free.error, 'invalid_input');
  assert.equal(free.field, 'unitPriceMinor');
});

test('US-A12.13: a kept currency reaches the invoice; a currency the workspace does not keep refuses', () => {
  const w = world('mr5');
  const refused = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ description: 'Beratung Lyon', unitPriceMinor: 50000 }],
    currency: 'EUR',
    interval: 'monthly',
    anchorDate: '2026-07-01',
    idempotencyKey: 'mr5-x',
  });
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'currency');
  assert.equal(call(w.deps, 'create_recurring_schedule', { workspaceId: w.workspaceId, contactId: w.contactId, lines: [{ description: 'x', unitPriceMinor: 1 }], currency: 'eur', interval: 'monthly', anchorDate: '2026-07-01', idempotencyKey: 'mr5-lc' }).field, 'currency');
  assert.equal(call(w.deps, 'record_exchange_rate', { workspaceId: w.workspaceId, baseCurrency: 'EUR', rate: '0.9412', asOf: '2026-07-01', idempotencyKey: 'mr5-fx' }).ok, true);
  const s = serie(w, { currency: 'EUR', lines: [{ description: 'Beratung Lyon', unitPriceMinor: 50000 }] });
  assert.equal(s.currency, 'EUR');
  tick(w, '2026-07-16');
  const doc = w.deps.store.db.prepare('SELECT currency FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, settled(w, s.id)[0].document_id);
  assert.equal(doc.currency, 'EUR');
  // The base currency is always kept; a patch to an unkept one refuses and writes nothing.
  const chf = serie(w, { currency: 'CHF' });
  const bad = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: chf.id, patch: { currency: 'USD' } });
  assert.equal(bad.field, 'currency');
  assert.equal(w.deps.store.db.prepare('SELECT currency FROM recurring_schedule WHERE id = ?').get(chf.id).currency, 'CHF');
});

test('US-A12.11 (off): without Kontakte\'s field every contact is domestic, so a line without a code is still refused', () => {
  const w = world('mr6', { registered: true });
  const res = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ description: 'Beratung', unitPriceMinor: 50000 }],
    interval: 'monthly',
    anchorDate: '2026-07-01',
    idempotencyKey: 'mr6-s',
  });
  assert.equal(res.field, 'lines[1].taxCode');
});

test('US-A12.11: a foreign_business contact prefills the export code AUSLAND0 (critic 0424) on a Serie line and a Mandat fee; a stated code wins', () => {
  const w = world('mr7', { registered: true });
  creditor(w);
  // Kontakte's C00 field, simulated: the column the contact form will carry.
  w.deps.store.db.exec('ALTER TABLE contact ADD COLUMN vat_treatment TEXT');
  w.deps.store.db.prepare("UPDATE contact SET vat_treatment = 'foreign_business' WHERE id = ?").run(w.contactId);
  const s = serie(w, { lines: [{ description: 'Beratung Lyon', unitPriceMinor: 50000 }, { description: 'Lizenz', unitPriceMinor: 1000, taxCode: 'UST81' }] });
  assert.deepEqual(s.lines.map((l) => l.taxCode), ['AUSLAND0', 'UST81']);
  tick(w, '2026-07-16');
  const doc = issued(w, s.id);
  const tax = w.deps.store.db.prepare('SELECT tax_code FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, doc);
  assert.deepEqual(tax.map((t) => t.tax_code), ['AUSLAND0', 'UST81']);
  const mandat = call(w.deps, 'retainer_create', { workspaceId: w.workspaceId, contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-07-01', idempotencyKey: 'mr7-r' });
  assert.equal(mandat.ok, true, JSON.stringify(mandat));
  assert.equal((mandat.retainer ?? mandat).taxCode, 'AUSLAND0');
});
