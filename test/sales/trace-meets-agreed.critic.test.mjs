// @ts-nocheck
/**
 * Where the kept price steps (D04.2) meet the agreed price, the item's own unit and a backup (train 12): whatever a draft
 * from a quote goes through, a trace never says another price than its line carries, and the departure from the quote is
 * told beside it. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { book } from './so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';

function sale(t) {
  const w = book({ name: 'Muster Handel GmbH' });
  t.after(() => w.store.close());
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  must('settings_set', { key: 'items.units', value: 'on' });
  const itemId = must('create_item', { name: 'Mehl', sku: 'M1', unit: 'kg', kind: 'product', defaultUnitPriceMinor: 2000, defaultTaxCode: 'UST81' }).item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'MEHL' } });
  must('item_unit_set', { itemId, unit: 'Sack', num: 25, den: 1 });
  const contactId = must('create_contact', { name: 'Bäckerei Muster', partyRole: 'customer' }).contact.id;
  const priceListId = must('price_lists_upsert', { name: 'Bäckerei Muster', contactId }).priceList.id;
  const ownUnitRow = () => must('price_lists_set_group_price', { priceListId, priceGroup: 'MEHL', validFrom: '2020-01-01', priceMinor: 1500, unit: 'kg' });
  const quoteId = must('quotes_create', { contactId, lines: [{ itemId, fillFromItem: true, quantityMilli: 1000 }] }).document.id;
  must('quotes_send', { quoteId });
  must('quotes_accept', { quoteId });
  const line = (documentId) => w.must('get_document', { documentId }).lines[0];
  const edit = (documentId, op) => w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId: line(documentId).id, ...op }] });
  /** [price of the line, price the steps end at, what the explanation is, the departures told]. */
  const state = (documentId) => {
    const l = line(documentId);
    const e = w.must('price_explain', { lineId: l.id });
    const stored = w.store.db.prepare('SELECT p.price_minor FROM document_line l LEFT JOIN price_trace p ON p.workspace_id = l.workspace_id AND p.id = l.price_trace_id WHERE l.id = ?').get(l.id).price_minor;
    const told = w.must('get_document', { documentId }).agreedPriceDiffers ?? [];
    return { price: l.unitPriceMinor, stored, from: e.from, state: e.line?.state, told: told.map((x) => [x.field, x.order, x.invoice]) };
  };
  return { w, must, itemId, ownUnitRow, quoteId, line, edit, state, bill: () => must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document.id };
}

/** A trace that says another price than its line has to be shown as such. */
const honest = (s, where) => {
  if (s.stored !== null && s.stored !== s.price) assert.notEqual(s.state, 'priced', `${where}: ${JSON.stringify(s)}`);
};

test('a draft from a quote, through units, a typed price, the list again, undo, issue, duplicate and credit', (t) => {
  const s = sale(t);
  const id = s.bill();
  const seen = [['billed', s.state(id)]];
  s.ownUnitRow();
  const step = (name, op) => { s.edit(id, op); seen.push([name, s.state(id)]); };
  step('3 kg', { fields: { quantityMilli: 3000 } });
  step('in sacks', { fields: { unit: 'Sack', unitNum: 25, unitDen: 1 } });
  step('list again', { fields: { price: 'calculated' } });
  step('typed', { fields: { unitPriceMinor: 40_000 } });
  s.w.must('document_undo', { documentId: id, revisionId: s.w.must('document_history', { documentId: id }).undoable });
  seen.push(['undone', s.state(id)]);
  s.must('issue_invoice', { invoiceId: id });
  seen.push(['issued', s.state(id)]);
  const copy = s.must('duplicate_document', { documentId: id }).document.id;
  seen.push(['duplicate', s.state(copy)]);
  for (const [where, x] of seen) honest(x, where);
  const at = Object.fromEntries(seen);
  assert.deepEqual([at.billed.price, at.billed.stored, at.billed.told], [2000, 2000, []]);
  assert.deepEqual([at['in sacks'].price, at['in sacks'].told], [50_000, []], '25 times the agreed price');
  assert.deepEqual([at['list again'].price, at['list again'].stored, at['list again'].told.length], [37_500, 37_500, 1]);
  assert.deepEqual([at.typed.price, at.typed.told.length], [40_000, 1]);
  assert.deepEqual(at.undone, at['list again'], 'the undo brings price, steps and departure back together');
  assert.deepEqual([at.issued.price, at.issued.stored], [37_500, 37_500]);
});

test('an earlier version brought back brings its own steps, in the book and in a backup restored beside it', (t) => {
  const s = sale(t);
  const id = s.must('create_document', { type: 'invoice', contactId: s.w.contactId, lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 3000 }] }).document.id;
  s.edit(id, { fields: { quantityMilli: 5000 } });
  const deps = { store: s.w.store, clock: s.w.ctx.clock, ids: s.w.ids, actor: 'user_1', backupDir: mkdtempSync(join(tmpdir(), 'trace-meets-')) };
  t.after(() => rmSync(deps.backupDir, { recursive: true, force: true }));
  const made = createBackup(deps, { workspaceId: s.w.workspaceId, idempotencyKey: 'bk' });
  const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true }).workspaceId;
  const db = s.w.store.db;
  for (const workspaceId of [copy, s.w.workspaceId]) {
    const run = (verb, input) => {
      const res = getAction(verb).run({ ...deps, actor: 'user_1' }, { workspaceId, ...input });
      assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res).slice(0, 300)}`);
      return res;
    };
    const documentId = db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'").get(workspaceId).id;
    const versions = db.prepare('SELECT id FROM document_revision WHERE document_id = ? ORDER BY seq').all(documentId);
    const seen = versions.map((v, i) => {
      run('document_restore', { documentId, revisionId: v.id, idempotencyKey: `back-${workspaceId}-${i}` });
      const l = db.prepare('SELECT id, quantity_milli AS q FROM document_line WHERE document_id = ?').get(documentId);
      const e = run('price_explain', { lineId: l.id });
      return [l.q, e.from, /\d+ kg/.exec(e.line.words.de)?.[0]];
    });
    assert.deepEqual(seen, [[3000, 'stored', '3 kg'], [5000, 'stored', '5 kg']], workspaceId);
  }
});
