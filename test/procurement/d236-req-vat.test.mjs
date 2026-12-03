/**
 * D236 Einkauf (slice REQVAT, ek-use-vat-required): a free-text requisition can become an order in a
 * VAT-registered book. The requisition line carries an optional VAT code to its PO line, the convert takes a
 * per-call `taxCodes` override, and with neither the PO's own chokepoint decides as before (item fill, else
 * `tax_code_required`). Asserted to BITE: a refusal writes zero rows, a sales code is refused at the line,
 * a replayed key mints no second order. Synthetic data only (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function seed(key, { registered = true } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Werkstatt Beispiel AG', `reqvat-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId, idempotencyKey: `${key}-vat` }), 'vat_seed_defaults');
  if (registered) {
    deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  }
  const vendor = must(
    call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Holz Muster GmbH', idempotencyKey: `${key}-v` }),
    'create_contact',
  ).contact.id;
  deps.store.db.prepare("UPDATE contact SET vat_number = 'CHE-123.456.789 MWST', address_country = 'CH' WHERE workspace_id = ? AND id = ?").run(workspaceId, vendor);
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  const rows = () => ['purchase_order', 'po_line', 'requisition_conversion', 'requisition_conversion_line'].map(count);
  return { deps, workspaceId, vendor, count, rows };
}

/** Raise, submit and approve a requisition with `lines`; returns its detail. */
function approved(s, key, lines) {
  const up = must(
    call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, neededBy: '2026-12-15', lines, idempotencyKey: `${key}-up` }),
    'requisition_upsert',
  );
  const id = up.requisition.id;
  must(call(s.deps, 'requisition_submit', { workspaceId: s.workspaceId, requisitionId: id, idempotencyKey: `${key}-sub` }), 'submit');
  const got = must(call(s.deps, 'requisition_get', { workspaceId: s.workspaceId, requisitionId: id }), 'get').requisition;
  if (got.status === 'pending_approval') {
    must(call(s.deps, 'requisition_approve', { workspaceId: s.workspaceId, requisitionId: id, idempotencyKey: `${key}-app` }), 'approve');
  }
  return must(call(s.deps, 'requisition_get', { workspaceId: s.workspaceId, requisitionId: id }), 'get').requisition;
}

const freeLine = (s, extra = {}) => ({ description: 'Montage Regal', qtyMilli: 2000, estimatedUnitCostRappen: 15000, preferredSupplierId: s.vendor, ...extra });

const convert = (s, req, key, extra = {}) =>
  call(s.deps, 'requisition_convert_to_po', {
    workspaceId: s.workspaceId,
    requisitionId: req.id,
    lines: req.lines.map((l) => ({ lineId: l.id, qtyMilli: l.openQtyMilli })),
    idempotencyKey: key,
    ...extra,
  });

const poLineCodes = (s, poId) =>
  s.deps.store.db.prepare('SELECT tax_code FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY rowid').all(s.workspaceId, poId).map((r) => r.tax_code);

test('a free-text line with a code converts in a registered book and the PO line carries it', () => {
  const s = seed('with');
  const req = approved(s, 'with', [freeLine(s, { taxCode: 'VST-M' })]);
  assert.equal(req.lines[0].taxCode, 'VST-M', 'requisition_get returns the line code');
  const stored = s.deps.store.db.prepare('SELECT tax_code FROM requisition_line WHERE workspace_id = ? AND id = ?').get(s.workspaceId, req.lines[0].id);
  assert.equal(stored.tax_code, 'VST-M', 'the code is stored on the line');
  const r = must(convert(s, req, 'with-cv'), 'convert');
  assert.deepEqual(poLineCodes(s, r.purchaseOrderId), ['VST-M']);
  assert.equal(r.requisition.status, 'converted');
});

test('the explicit none is a choice: it converts and is stored as none on the PO line', () => {
  const s = seed('none');
  const req = approved(s, 'none', [freeLine(s, { taxCode: 'none' })]);
  assert.equal(req.lines[0].taxCode, 'none');
  const r = must(convert(s, req, 'none-cv'), 'convert');
  assert.deepEqual(poLineCodes(s, r.purchaseOrderId), ['none']);
});

test('without a code a free-text line is refused tax_code_required, naming the line, and writes zero rows', () => {
  const s = seed('without');
  const req = approved(s, 'without', [freeLine(s, { description: 'Werkzeug' }), freeLine(s)]);
  const before = s.rows();
  const lineSql = 'SELECT converted_qty_milli FROM requisition_line WHERE workspace_id = ? ORDER BY line_no';
  const linesBefore = s.deps.store.db.prepare(lineSql).all(s.workspaceId);
  const r = convert(s, req, 'without-cv');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'tax_code_required');
  assert.equal(r.lineId, req.lines[0].id, 'the refusal names the requisition line');
  assert.equal(r.lineNo, 1);
  assert.deepEqual(s.rows(), before, 'no order, no order line, no conversion link written');
  assert.deepEqual(s.deps.store.db.prepare(lineSql).all(s.workspaceId), linesBefore, 'no converted quantity moved');
  const after = must(call(s.deps, 'requisition_get', { workspaceId: s.workspaceId, requisitionId: req.id }), 'get').requisition;
  assert.equal(after.status, 'approved', 'the requisition stays approved');
});

test('the per-call taxCodes override converts the refused line; the line itself keeps no code', () => {
  const s = seed('override');
  const req = approved(s, 'override', [freeLine(s), freeLine(s, { description: 'Lack', taxCode: 'VST-M' })]);
  const refused = convert(s, req, 'override-cv');
  assert.equal(refused.error, 'tax_code_required');
  const r = must(convert(s, req, 'override-cv', { taxCodes: { [req.lines[0].id]: 'VST-I' } }), 'convert with override');
  assert.deepEqual(poLineCodes(s, r.purchaseOrderId), ['VST-I', 'VST-M'], 'the override on line 1, the stored code on line 2');
  const stored = s.deps.store.db.prepare('SELECT tax_code FROM requisition_line WHERE workspace_id = ? AND id = ?').get(s.workspaceId, req.lines[0].id);
  assert.equal(stored.tax_code, null, 'the override is per call, never written to the line');
});

test('an override wins over the line code; an override for a line not selected is refused, zero rows', () => {
  const s = seed('wins');
  const req = approved(s, 'wins', [freeLine(s, { taxCode: 'VST-M' })]);
  const before = s.rows();
  const stray = convert(s, req, 'wins-stray', { taxCodes: { reqline_nope: 'VST-M' } });
  assert.equal(stray.ok, false);
  assert.equal(stray.error, 'not_found');
  assert.deepEqual(s.rows(), before);
  const r = must(convert(s, req, 'wins-cv', { taxCodes: { [req.lines[0].id]: 'none' } }), 'convert');
  assert.deepEqual(poLineCodes(s, r.purchaseOrderId), ['none']);
});

test('a sales code is refused tax_code_wrong_direction on the line and as an override, zero rows', () => {
  const s = seed('dir');
  const before = s.count('requisition') + s.count('requisition_line');
  const up = call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, neededBy: '2026-12-15', lines: [freeLine(s, { taxCode: 'UST81' })], idempotencyKey: 'dir-up' });
  assert.equal(up.ok, false);
  assert.equal(up.error, 'tax_code_wrong_direction');
  assert.equal(s.count('requisition') + s.count('requisition_line'), before, 'a refused create writes nothing');
  const unknown = call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, neededBy: '2026-12-15', lines: [freeLine(s, { taxCode: 'NOPE' })], idempotencyKey: 'dir-up2' });
  assert.equal(unknown.error, 'invalid_reference');

  const req = approved(s, 'dir', [freeLine(s)]);
  const rows = s.rows();
  const r = convert(s, req, 'dir-cv', { taxCodes: { [req.lines[0].id]: 'UST81' } });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'tax_code_wrong_direction');
  assert.equal(r.lineId, req.lines[0].id);
  assert.deepEqual(s.rows(), rows);
});

test('an edit of a draft sets and clears the line code', () => {
  const s = seed('edit');
  const up = must(call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, neededBy: '2026-12-15', lines: [freeLine(s)], idempotencyKey: 'edit-1' }), 'create');
  assert.equal(up.requisition.lines[0].taxCode, null);
  const set = must(
    call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, id: up.requisition.id, lines: [freeLine(s, { taxCode: 'VST-M' })], idempotencyKey: 'edit-2' }),
    'edit',
  );
  assert.equal(set.requisition.lines[0].taxCode, 'VST-M');
  const cleared = must(
    call(s.deps, 'requisition_upsert', { workspaceId: s.workspaceId, id: up.requisition.id, lines: [freeLine(s, { taxCode: null })], idempotencyKey: 'edit-3' }),
    'edit',
  );
  assert.equal(cleared.requisition.lines[0].taxCode, null);
});

test('the conversion stays idempotent: a replayed key mints no second order', () => {
  const s = seed('idem');
  const req = approved(s, 'idem', [freeLine(s)]);
  const first = must(convert(s, req, 'idem-cv', { taxCodes: { [req.lines[0].id]: 'VST-M' } }), 'convert');
  const rows = s.rows();
  const again = must(convert(s, req, 'idem-cv', { taxCodes: { [req.lines[0].id]: 'VST-M' } }), 'replay');
  assert.equal(again.purchaseOrderId, first.purchaseOrderId);
  assert.deepEqual(s.rows(), rows, 'the replay writes nothing');
});

test('a book that is not registered keeps today: a free-text line without a code converts with no code', () => {
  const s = seed('unreg', { registered: false });
  const req = approved(s, 'unreg', [freeLine(s)]);
  const r = must(convert(s, req, 'unreg-cv'), 'convert');
  assert.deepEqual(poLineCodes(s, r.purchaseOrderId), [null]);
});

test('§H-TENANT: a line code is checked against this book only', () => {
  const s = seed('tenant');
  const other = mintWorkspace(s.deps, 'Andere Beispiel GmbH', 'reqvat-tenant-other').workspaceId;
  // The other book has no codes seeded, so VST-M does not exist there.
  const r = call(s.deps, 'requisition_upsert', { workspaceId: other, neededBy: '2026-12-15', lines: [{ description: 'Papier', qtyMilli: 1000, taxCode: 'VST-M' }], idempotencyKey: 'tenant-up' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_reference');
});
