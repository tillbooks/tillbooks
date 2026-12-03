// D236 Einkauf (slice E, the A55 follow-up): `supplier_return_render`, the return paper as a PDF. A READ: it renders
// the return from its own rows in the supplier's language and writes ZERO rows anywhere (no file, no event, no
// movement); a foreign return is not_found (§H-TENANT); every status renders, a draft marked Entwurf. Synthetic
// fixtures only (invented names and numbers).

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { seedTaxCodes } from '../../dist/core/vat/taxCodes.js';
import { goodsReceiptCreate, goodsReceiptUpsertLines, goodsReceiptPost, goodsReceiptGet } from '../../dist/core/procurement/receipt.js';
import { supplierReturnCreate, supplierReturnSend } from '../../dist/core/procurement/supplierReturn.js';
import { supplierReturnRender } from '../../dist/core/procurement/supplierReturnPdf.js';
import { ACTIONS } from '../../dist/api/registry.js';

const AT = '2026-08-11T09:00:00.000Z';
const TODAY = '2026-08-11';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function freshCtx(shared = undefined, name = 'Muster Handel AG') {
  const clock = fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const s = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store: s, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(s, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store: s, workspaceId }) });
  must(seedTaxCodes(ctx), 'tax codes');
  s.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  return { ctx, store: s, ids };
}

function receivedWorld(ctx, seed, lang = null) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Beispiel Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  if (lang !== null) ctx.store.db.prepare('UPDATE contact SET lang = ? WHERE workspace_id = ? AND id = ?').run(lang, ctx.workspaceId, vendorId);
  const itemId = must(createItem(ctx, { name: `Winkel ${seed}`, defaultUnitPriceMinor: 4000, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx), 'location').location.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty: 10, unitPriceRappen: 2500, taxCode: 'VST-M', description: 'Winkel Grösse 4' }], idempotencyKey: `${seed}-po` }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'poSend');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: TODAY, defaultLocationId: locationId, idempotencyKey: `${seed}-gr` }), 'gr').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty: 10 }], idempotencyKey: `${seed}-grl` }), 'gr lines');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: `${seed}-grp` }), 'gr post');
  const grLineId = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines[0].id;
  const r = must(supplierReturnCreate(ctx, { grId: gr.id, returnDate: TODAY, reasonCode: 'defective', note: 'Kiste 2', lines: [{ grLineId, qty: 3 }], idempotencyKey: `${seed}-rc` }), 'create').supplierReturn;
  return { r, vendorId };
}

/** The latin1 text of the PDF content stream, so a test reads what the paper says. */
const textOf = (rendered) => Buffer.from(rendered.contentBase64, 'base64').toString('latin1');

/** Every row a render could write if it were not a read. */
const footprint = (ctx) =>
  Object.fromEntries(
    ['stored_file', 'supplier_return', 'supplier_return_event', 'supplier_return_line', 'stock_movement', 'audit_log', 'journal_entry'].map((t) => [
      t,
      ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n,
    ]),
  );

test('supplier_return_render: a sent return renders its number, receipt, lines and expected credit, writing zero rows', () => {
  const { ctx } = freshCtx();
  const { r } = receivedWorld(ctx, 'p1');
  must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'p1-s' }), 'send');
  const before = footprint(ctx);
  const out = must(supplierReturnRender(ctx, { returnId: r.id }), 'render');
  assert.deepEqual(footprint(ctx), before, 'a render is a read: no file, no event, no movement, no entry');
  assert.equal(out.mime, 'application/pdf');
  assert.equal(out.filename, `${r.number}.pdf`);
  assert.equal(out.lang, 'de-CH');
  const pdf = textOf(out);
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /%%EOF$/);
  assert.ok(pdf.includes(`(Rücksendung ${r.number}) Tj`), 'the headline names the return');
  assert.ok(pdf.includes('Datum: 11.08.2026'));
  assert.ok(pdf.includes('Grund: defekt'), 'the default reason code reads in words');
  assert.ok(pdf.includes('Winkel Grösse 4'), 'the umlaut survives WinAnsi');
  assert.ok(pdf.includes('Kiste 2'));
  assert.ok(pdf.includes('Gutschrift'), 'the paper asks for the credit note');
  assert.ok(!pdf.includes('Entwurf'), 'a sent return is not a draft');
  // A replay renders the same bytes (a pure function of the rows).
  assert.equal(must(supplierReturnRender(ctx, { returnId: r.id }), 'again').contentBase64, out.contentBase64);
});

test('supplier_return_render: a draft is marked Entwurf; the supplier language decides the words', () => {
  const { ctx } = freshCtx();
  const { r } = receivedWorld(ctx, 'p2', 'fr-CH');
  const out = must(supplierReturnRender(ctx, { returnId: r.id }), 'render');
  assert.equal(out.lang, 'fr-CH');
  const pdf = textOf(out);
  assert.ok(pdf.includes(`(Projet: Retour ${r.number}) Tj`));
  assert.ok(pdf.includes('Motif: défectueux'));
});

test('supplier_return_render: a foreign or unknown return is not_found and an empty id invalid_input (§H-TENANT)', () => {
  const a = freshCtx();
  const { r } = receivedWorld(a.ctx, 'p3');
  const b = freshCtx(a, 'Andere Beispiel GmbH');
  assert.equal(supplierReturnRender(b.ctx, { returnId: r.id }).error, 'not_found', 'another workspace never reads this return');
  assert.equal(supplierReturnRender(a.ctx, { returnId: 'rs_unknown' }).error, 'not_found');
  assert.equal(supplierReturnRender(a.ctx, {}).error, 'invalid_input');
});

test('supplier_return_render is registered as a read', () => {
  const def = ACTIONS.find((d) => d.name === 'supplier_return_render');
  assert.ok(def !== undefined, 'the verb is in the registry');
  assert.equal(def.kind, 'read');
});
