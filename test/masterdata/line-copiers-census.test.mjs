// @ts-nocheck
/**
 * D315 critic of 22.12.2026 (M2): the price that was still open got lost where a line is copied, because a copier did not
 * know the new column. So every writer that makes a line out of a stored line is listed here, with a decision for every
 * column of `document_line`: it is kept (and the test runs the writer and compares), or the reason stands why not.
 *
 * It fails when a column is added and one writer has no decision for it, and when a new place in the source copies a line
 * and no writer here answers for it. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { copyLine } from '../../dist/core/sales/document.js';
import { AGREED as AGREED_KEY } from '../../dist/core/sales/agreedPrice.js';
import { TRACE } from '../../dist/core/sales/priceTrace.js';
import { DISCOUNT } from '../../dist/core/sales/lineDiscount.js';

const KEEP = 'keep';

/** The writers, and where each one stands in the source: `file` calls one of the copying functions `sites` times. */
const WRITERS = {
  duplicate: 'duplicate_document (`copyLine(row, "duplicate")`)',
  revise: 'quotes_revise and a new quote version (`copyLine(row, "revise")`)',
  convert: 'quotes_convert, order to invoice as documents (`copyLine(row, "convert")`)',
  credit: 'create_credit_note (`copyLineDecided(row, "credit")`)',
  edit: 'every rewrite of a draft that keeps the line (`payloadOf`)',
  undo: 'document_undo and document_restore (`restoredLine`)',
  serie: 'create_recurring_schedule from a draft or an invoice (the template keeps line keys, not columns)',
};
/** Files that call a copying function, how often, and who answers for it. An order (`so_line`) has no open price, nor has an agreed line that is called off into one: null. */
const SITES = {
  'core/sales/document.ts': [4, ['duplicate', 'convert', 'credit', 'revise']],
  'core/sales/documentEdit.ts': [1, ['edit']],
  'core/sales/linePrice.ts': [1, ['edit']],
  'core/sales/documentHistory.ts': [2, ['undo']],
  'core/sales/quotes.ts': [1, ['revise']],
  'core/sales/creditNote.ts': [1, ['credit']],
  'core/sales/salesOrders.ts': [3, null],
  'core/sales/salesAgreements.ts': [1, null],
  'core/recurring/recurring.ts': [3, ['serie']],
};
const COPYING = /(?<!function )\b(?:copyLine|copyLineDecided|copiedLine|payloadOf)\(/g;

const every = (decision, but = {}) => ({ ...Object.fromEntries(Object.keys(WRITERS).map((w) => [w, decision])), ...but });
const fresh = (reason) => every(reason, { edit: KEEP, undo: KEEP });
const NO_FILL = 'a copy is never a fill: the hint must not offer to overwrite the copied figure';
const AGREED = every(KEEP, { convert: 'the price and unit of the source line itself, or what a conversion lost of it (`agreedOfCopy`)', credit: 'a credit is never priced again', serie: 'a generated line has the price of its Serie' });
const TEMPLATE = 'a Serie bills a new supply each time and carries its own keys only';
const DECISIONS = {
  id: fresh('identity of the new row'),
  document_id: every('the target document', { edit: KEEP, undo: KEEP }),
  workspace_id: every(KEEP, { serie: 'the tenant, the same by construction' }),
  position: every('the target numbers its own lines', { edit: KEEP, undo: KEEP }),
  item_id: every(KEEP),
  description: every(KEEP),
  quantity_milli: every(KEEP),
  unit_price_minor: every(KEEP),
  line_total_minor: every(KEEP, { serie: 'derived when the invoice is written' }),
  tax_code: every(KEEP),
  unit: every(KEEP),
  unit_num: every(KEEP),
  unit_den: every(KEEP),
  price_row_id: every(KEEP, { serie: TEMPLATE }),
  supply_date: every(KEEP, { duplicate: 'a repeat is a new supply; a correction keeps the date', serie: TEMPLATE }),
  supply_period_end: every(KEEP, { duplicate: 'goes with the date', credit: 'a credit is pinned to one supply date', serie: TEMPLATE }),
  cost_center_id: every(KEEP),
  optional: every(KEEP, { convert: 'an option that was picked is an ordinary line (C02 S5.3)', credit: 'an invoice has no options', serie: 'a quote makes no Serie' }),
  price_open: every(KEEP, { serie: 'refused, line_without_price: a Serie issues with nobody looking' }),
  price_origin: every(KEEP, { convert: 'source: the price is that of the quote', credit: 'source: the price is that of the invoice', serie: 'a generated line has the price of its Serie' }),
  price_trace_id: every(KEEP, { credit: 'read from the invoice line it credits', serie: 'a generated line has the price of its Serie; one priced on its day has the steps of that day' }),
  // D04.3a: the discount goes along with the price, and `line_total_minor` with both.
  discount_kind: every(KEEP),
  discount_value: every(KEEP),
  discount_qty: every(KEEP),
  agreed_price_minor: AGREED,
  agreed_unit: AGREED,
  agreed_unit_num: AGREED,
  agreed_unit_den: AGREED,
  agreed_deviation_reason: fresh('why one issued invoice departed from what was agreed, written by its issue'),
  source_line_position: fresh('written by a conversion, naming the position it came from'),
  cost_price_minor: fresh('a new supply: its own issue stamps the cost'),
  cost_source: fresh('a new supply: its own issue stamps the cost'),
  credited_line_position: fresh('the credit copy writes its own attribution'),
  revenue_account_id: fresh('stamped by the issue'),
  set_basis: fresh('stamped by the issue'),
  // US-A13.10: written by the credit note itself, never read from the line it copies.
  skonto_minor: fresh('only the line of a credit note after a Skonto has it'),
  // US-A11.38: the account the line was written with. A copy means what its source meant (`invoices.draft_account_copy`).
  written_account_id: every(KEEP, { credit: 'a credit books on the account of the line it credits', serie: 'a generated line is written on its own day' }),
  account_override_id: fresh('belongs to the hours the line bills, which stay with it'),
  filled_from_item_at: fresh(NO_FILL),
  filled_price_minor: fresh(NO_FILL),
  filled_tax_code: fresh(NO_FILL),
  filled_account_id: fresh(NO_FILL),
};
DECISIONS.cost_price_minor.credit = KEEP;
DECISIONS.cost_source.credit = KEEP;
DECISIONS.cost_price_minor.edit = DECISIONS.cost_source.edit = 'a draft invoice has no cost yet: its issue stamps the cost of that day';
// Only the issue writes these, and an issued line is never edited.
for (const c of ['revenue_account_id', 'set_basis', 'credited_line_position', 'agreed_deviation_reason']) DECISIONS[c].edit = DECISIONS[c].undo = 'no draft invoice has it';

/** A line as a copy payload names a column. */
const KEY_OF = {
  item_id: 'itemId', description: 'description', quantity_milli: 'quantityMilli', unit_price_minor: 'unitPriceMinor', tax_code: 'taxCode', unit: 'unit', unit_num: 'unitNum', unit_den: 'unitDen',
  price_row_id: 'priceRowId', supply_date: 'supplyDate', supply_period_end: 'supplyPeriodEnd', cost_center_id: 'costCenterId', optional: 'optional', price_open: 'priceOpen', price_origin: 'priceOrigin', cost_price_minor: 'costPriceMinor', cost_source: 'costSource',
};

function world(type = 'invoice') {
  const w = book({ name: 'Zensus Handel GmbH' });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'units' });
  const itemId = w.must('create_item', { name: 'Mineral', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const priceListId = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 1100, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'pr' });
  const documentId = w.must('create_document', {
    type, contactId: w.contactId,
    lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true, supplyDate: '2026-07-01', supplyPeriodEnd: '2026-07-14', discount: { amountMinor: 150, grows: true } }, { description: 'Reise', priceOpen: true, taxCode: 'UST81' }],
    idempotencyKey: 'd',
  }).document.id;
  const account = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3200'").get(w.workspaceId).id;
  // What only an engine path writes is put on the lines directly: the copier must decide on it all the same.
  w.store.db.prepare("UPDATE document_line SET optional = ?, source_line_position = 7, cost_price_minor = 40, cost_source = 'item', account_override_id = ?, agreed_price_minor = 13200, agreed_unit = 'gross', agreed_unit_num = 144, agreed_unit_den = 1 WHERE document_id = ? AND position = 1").run(type === 'quote' ? 1 : 0, account, documentId);
  const costCenterId = w.must('create_cost_center', { code: 'NORD', name: 'Filiale Nord' }).costCenterId;
  w.store.db.prepare('UPDATE document_line SET cost_center_id = ? WHERE document_id = ? AND position = 1').run(costCenterId, documentId);
  const rows = () => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId).map((r) => ({ ...r }));
  return { w, documentId, rows };
}

test('every column of a line has a decision by every writer', () => {
  const { w } = world();
  const columns = w.store.db.prepare('PRAGMA table_info(document_line)').all().map((c) => c.name);
  assert.deepEqual(columns.filter((c) => DECISIONS[c] === undefined), [], 'a new column: decide for every writer whether it is kept');
  assert.deepEqual(Object.keys(DECISIONS).filter((c) => !columns.includes(c)), []);
  for (const [c, by] of Object.entries(DECISIONS)) for (const writer of Object.keys(WRITERS)) assert.ok(typeof by[writer] === 'string' && by[writer].length > 0, `${c} by ${writer}`);
});

test('every place in the source that copies a line is one of these writers', () => {
  const root = fileURLToPath(new URL('../../src/', import.meta.url));
  const found = {};
  for (const f of readdirSync(root, { recursive: true })) {
    if (!f.endsWith('.ts') || f === 'api/vorschlag-facts.ts' || f === 'core/sales/lineDecision.ts') continue;
    const code = readFileSync(root + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const n = (code.match(COPYING) ?? []).length;
    if (n > 0) found[f] = n;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(SITES).map(([f, [n]]) => [f, n])), 'a new copier: name its writer in SITES and decide its columns');
  for (const [, writers] of Object.values(SITES)) for (const x of writers ?? []) assert.ok(x in WRITERS, x);
});

test('duplicate, revise, convert and credit keep what is decided, on a priced and on an open line', () => {
  const { w, rows } = world('quote');
  for (const row of rows()) {
    for (const purpose of ['duplicate', 'revise', 'convert', 'credit']) {
      const line = copyLine(w.ctx, row, purpose, purpose === 'duplicate' ? { supplyDate: false } : {});
      for (const [column, key] of Object.entries(KEY_OF)) {
        const value = (column === 'optional' || column === 'price_open') && line[key] === true ? 1 : (line[key] ?? null);
        const was = column === 'optional' && row[column] === 0 ? null : column === 'price_origin' && row.price_open === 1 ? value : row[column];
        if (DECISIONS[column][purpose] === KEEP) assert.equal(value, was, `${purpose} ${column}`);
      }
      // The four columns travel as one value under a symbol, so no caller can state them (`AGREED`).
      const kept = { priceMinor: 13200, unit: 'gross', unitNum: 144, unitDen: 1 };
      const own = { priceMinor: 1100, unit: 'box', unitNum: 12, unitDen: 1 };
      const want = row.price_open === 1 || purpose === 'credit' ? null : purpose === 'convert' ? own : kept;
      assert.deepEqual(line[AGREED_KEY], want, `${purpose} agreed`);
      // D04.2: the pointer travels the same way (`TRACE`); the open line has none.
      assert.equal(row.price_trace_id !== null, row.price_open !== 1);
      assert.equal(line[TRACE].id ?? null, DECISIONS.price_trace_id[purpose] === KEEP ? row.price_trace_id : null, `${purpose} trace`);
      // D04.3a: so does the discount.
      assert.deepEqual(line[DISCOUNT], row.discount_kind === null ? null : { kind: 'amount_grows', value: 150, qty: 2000 }, `${purpose} discount`);
    }
  }
});

for (const type of ['invoice', 'quote']) test(`an edit of another line and an undo of its removal give a line back in every column (${type})`, () => {
  const { w, documentId, rows } = world(type);
  const kept = (writer, before) => {
    const after = rows();
    assert.equal(after.length, before.length, writer);
    before.forEach((row, i) => {
      for (const c of Object.keys(DECISIONS)) if (DECISIONS[c][writer] === KEEP) assert.equal(after[i][c], row[c], `${writer} ${c} of line ${i + 1}`);
    });
  };
  const start = rows();
  w.must('document_edit', { documentId, ops: [{ op: 'line_add', line: { description: 'Zuschlag', unitPriceMinor: 500, taxCode: 'UST81' } }] });
  const added = rows()[2];
  w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: added.id }] });
  kept('edit', start);
  // The cost came past the history (only an issue writes it): it is told first, and the undo brings it back.
  w.store.db.prepare("UPDATE document_line SET cost_price_minor = 40, cost_source = 'item' WHERE document_id = ? AND position = 1").run(documentId);
  const gone = w.must('document_edit', { documentId, ops: start.map((l) => ({ op: 'line_remove', lineId: l.id })) });
  assert.equal(rows().length, 0);
  w.must('document_undo', { documentId, revisionId: gone.revisionId, idempotencyKey: 'undo' });
  kept('undo', start);
});

test('a Serie keeps what is decided and refuses a line without a price', () => {
  const { w, documentId, rows } = world();
  const make = () => w.run('create_recurring_schedule', { templateDocumentId: documentId, interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: w.key('rs') });
  assert.equal(make().error, 'line_without_price');
  w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: rows()[1].id }] });
  const made = make();
  assert.equal(made.ok, true, JSON.stringify(made));
  const [line] = JSON.parse(w.store.db.prepare('SELECT * FROM recurring_schedule WHERE workspace_id = ?').get(w.workspaceId).lines_json);
  const [row] = rows();
  for (const [column, key] of Object.entries(KEY_OF)) if (DECISIONS[column].serie === KEEP) assert.equal(line[key], row[column], `serie ${column}`);
});
