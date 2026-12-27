/**
 * D236 ek-io-export and ek-io-import: purchase orders out to a file and in from one.
 *
 * EXPORT (`poExport`, a read, ek-io-export): one CSV per `table`: `orders` (one row per order), `lines`
 * (ordered, received, billed and open quantity per line, in the line's `Einkaufseinheit` of `Inhalt` main units when it has one), `receipts` (every receipt line, from the D02
 * receipt and the I02 receipt document) or `open` (only lines with an open quantity). Semicolons, decimal
 * comma, formula-safe cells; filter by status, supplier and order date. §H-TENANT on every query.
 *
 * IMPORT (`poImport`, ek-io-import, `purchasing.po_import` off by default): a CSV of order lines grouped
 * into orders by an `order` column, checked in `preview` (writes nothing) and created as DRAFT orders
 * through D02's own `poUpsert` in `apply` (every PO rule holds: supplier, item, VAT code, price
 * resolution). All or none: one refused order applies nothing. Idempotent by content: an applied file is
 * recorded by its SHA-256, so applying it again adds nothing. A `mapping` input renames source columns to
 * TILL's (`{ "Lieferantenname": "supplier" }`), which is the seam a migration export uses (ek-io-migrate).
 * A draft posts nothing and moves no stock.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { poUpsert, type PoLineInput } from './purchaseOrders.js';
import { MICRO_PER_RAPPEN, priceIsUnknown } from './poLineMath.js';
import { bringsGoodsSql } from './openOrders.js';
import { runTx } from './poShared.js';
import {
  buildCsv,
  cell,
  hasColumn,
  headerKey,
  fileHash,
  findItem,
  findSupplier,
  formatRappen,
  parseCsvText,
  parseDay,
  parseMoneyRappen,
  parseWhole,
  priorImport,
  recordImport,
  type CsvRow,
} from './purchasingIo.js';
import { isClaim, readPriceStatement } from './priceStatement.js';
import { factorOf, isUnitRefusal, PRICE_UNITS, purchaseUnitOf } from './orderUnit.js';
import { bookDayOf, bookToday, fromDayUtc, throughDayUtc } from '../time/day.js';

export const PO_EXPORT_TABLES = ['orders', 'lines', 'receipts', 'open'] as const;
export type PoExportTable = (typeof PO_EXPORT_TABLES)[number];

export interface PoExportInput {
  table?: unknown;
  status?: unknown;
  supplierContactId?: unknown;
  from?: unknown;
  to?: unknown;
}

/** The exact price of ONE order unit (4.65 per 100 is 0.0465), so price times quantity is the line and never a rounded unit. */
function unitPriceText(r: { unit_price_rappen: number; unit_price_micro: number | null; price_unit: number | null }): string {
  if (r.unit_price_micro === null) return formatRappen(r.unit_price_rappen);
  const nano = (BigInt(r.unit_price_micro) * 1000n) / BigInt(r.price_unit ?? 1);
  const decimals = (nano % 1_000_000_000n).toString().padStart(9, '0').replace(/(?<!0)0+$/, '');
  return `${nano / 1_000_000_000n},${decimals.padEnd(decimals.length === 3 ? 4 : 2, '0')}`;
}

/**
 * A price of the file as a line states it: whole Rappen, or finer as `unitPriceText` writes it (up to nine decimals), which
 * takes the smallest price unit that holds it exactly. So an order file TILL wrote comes back with the same prices.
 */
function priceOfFile(text: string): Pick<PoLineInput, 'unitPriceRappen' | 'unitPriceMicro' | 'priceUnit'> | null {
  const rappen = parseMoneyRappen(text);
  if (rappen !== null) return { unitPriceRappen: rappen };
  const m = /^(\d+)[.,](\d{3,9})$/.exec(text.replace(/['’\s]/g, ''));
  // «1.250» and «1.234» are over a thousand or a little over one: nobody can tell, so neither is taken. The export writes a
  // fourth decimal there (1,2340), which only one reading allows.
  if (m === null || (m[2]!.length === 3 && /^[1-9]\d{0,2}$/.test(m[1]!))) return null;
  const nano = BigInt(m[1]!) * 1_000_000_000n + BigInt(m[2]!.padEnd(9, '0'));
  const priceUnit = PRICE_UNITS.find((u) => (nano * BigInt(u)) % 1000n === 0n)!;
  const micro = (nano * BigInt(priceUnit)) / 1000n;
  return micro > BigInt(Number.MAX_SAFE_INTEGER) ? null : { unitPriceMicro: Number(micro), priceUnit };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** ek-io-export: the orders, lines, receipts or open quantities as CSV. */
export function poExport(ctx: WorkspaceContext, input: PoExportInput): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const table = input.table === undefined ? 'orders' : input.table;
  if (!(PO_EXPORT_TABLES as readonly unknown[]).includes(table)) return err('invalid_input', { field: 'table', allowed: [...PO_EXPORT_TABLES] });
  for (const f of ['from', 'to'] as const) {
    const v = input[f];
    if (v !== undefined && (typeof v !== 'string' || !DAY.test(v))) return err('invalid_input', { field: f });
  }
  const where = ['po.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.status === 'string' && input.status !== '') {
    where.push('po.status = ?');
    params.push(input.status);
  }
  if (typeof input.supplierContactId === 'string' && input.supplierContactId !== '') {
    where.push('po.supplier_contact_id = ?');
    params.push(input.supplierContactId);
  }
  if (typeof input.from === 'string') {
    where.push('po.created_at >= ?');
    params.push(fromDayUtc(ctx, input.from));
  }
  if (typeof input.to === 'string') {
    where.push('po.created_at < ?');
    params.push(throughDayUtc(ctx, input.to));
  }
  const db = ctx.store.db;
  const today = bookToday(ctx);
  let csv: string;
  let rowCount: number;
  if (table === 'orders') {
    const rows = db
      .prepare(
        `SELECT po.number, c.name AS supplier, po.status, po.revision, po.currency, po.total_rappen, po.total_base_rappen,
                EXISTS (SELECT 1 FROM po_line u WHERE u.workspace_id = po.workspace_id AND u.po_id = po.id AND u.price_source = 'unknown') AS unpriced,
                po.expected_on, po.created_at AS created_on
           FROM purchase_order po JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
          WHERE ${where.join(' AND ')} ORDER BY po.created_at, po.number`,
      )
      .all(...params) as { number: string; supplier: string; status: string; revision: number; currency: string; total_rappen: number; total_base_rappen: number; unpriced: number; expected_on: string | null; created_on: string }[];
    rowCount = rows.length;
    csv = buildCsv(
      ['Bestellung', 'Lieferant', 'Status', 'Version', 'Währung', 'Total', 'Total CHF', 'Liefertermin', 'Erstellt'],
      rows.map((r) => [r.number, r.supplier, r.status, r.revision, r.currency, ...(r.unpriced === 1 ? [null, null] : [formatRappen(r.total_rappen), formatRappen(r.total_base_rappen)]), r.expected_on, bookDayOf(ctx, r.created_on)]),
    );
  } else if (table === 'lines' || table === 'open') {
    const rows = db
      .prepare(
        `SELECT po.number, c.name AS supplier, po.status, po.currency, COALESCE(i.item_sku, i.name) AS item, l.description,
                l.qty, l.unit_price_rappen, l.unit_price_micro, l.price_unit, l.price_source, l.tax_code, l.received_qty, l.billed_qty, l.purchase_unit, l.purchase_factor
           FROM po_line l
           JOIN purchase_order po ON po.workspace_id = l.workspace_id AND po.id = l.po_id
           JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
           LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
          WHERE ${where.join(' AND ')} ${table === 'open' ? "AND po.status = 'sent' AND l.qty > l.received_qty AND " + bringsGoodsSql('po') : ''}
          ORDER BY po.created_at, po.number, l.sort, l.id`,
      )
      .all(...params) as { number: string; supplier: string; status: string; currency: string; item: string | null; description: string | null; qty: number; unit_price_rappen: number; unit_price_micro: number | null; price_unit: number | null; price_source: string | null; tax_code: string | null; received_qty: number; billed_qty: number; purchase_unit: string | null; purchase_factor: number | null }[];
    rowCount = rows.length;
    csv = buildCsv(
      ['Bestellung', 'Lieferant', 'Status', 'Artikel', 'Text', 'Menge', 'Preis', 'Währung', 'MWST-Code', 'Erhalten', 'Verrechnet', 'Offen', 'Einkaufseinheit', 'Inhalt'],
      rows.map((r) => [r.number, r.supplier, r.status, r.item, r.description, r.qty, priceIsUnknown(r) ? null : unitPriceText(r), r.currency, r.tax_code, r.received_qty, r.billed_qty, Math.max(0, r.qty - r.received_qty), ...(factorOf(r.purchase_factor) > 1 ? [r.purchase_unit, r.purchase_factor] : [null, null])]),
    );
  } else {
    const rows = db
      .prepare(
        `SELECT * FROM (
           SELECT po.number AS po_number, c.name AS supplier, NULL AS receipt_number, substr(r.received_at, 1, 10) AS received_on,
                  COALESCE(i.item_sku, i.name, l.description) AS item, rl.qty AS qty, 'posted' AS status, po.created_at AS po_created
             FROM goods_receipt_line rl
             JOIN goods_receipt r ON r.workspace_id = rl.workspace_id AND r.id = rl.receipt_id
             JOIN po_line l ON l.workspace_id = rl.workspace_id AND l.id = rl.po_line_id
             JOIN purchase_order po ON po.workspace_id = r.workspace_id AND po.id = r.po_id
             JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
             LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
            WHERE ${where.join(' AND ')}
           UNION ALL
           SELECT po.number, c.name, d.number, substr(d.received_at, 1, 10), COALESCE(i.item_sku, i.name, l.description), dl.qty, d.status, po.created_at
             FROM goods_receipt_doc_line dl
             JOIN goods_receipt_doc d ON d.workspace_id = dl.workspace_id AND d.id = dl.gr_id
             JOIN po_line l ON l.workspace_id = dl.workspace_id AND l.id = dl.po_line_id
             JOIN purchase_order po ON po.workspace_id = d.workspace_id AND po.id = d.po_id
             JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
             LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
            WHERE ${where.join(' AND ')}
         ) ORDER BY received_on, po_number`,
      )
      .all(...params, ...params) as { po_number: string; supplier: string; receipt_number: string | null; received_on: string; item: string | null; qty: number; status: string }[];
    rowCount = rows.length;
    csv = buildCsv(
      ['Bestellung', 'Lieferant', 'Eingang', 'Datum', 'Artikel', 'Menge', 'Status'],
      rows.map((r) => [r.po_number, r.supplier, r.receipt_number, r.received_on, r.item, r.qty, r.status]),
    );
  }
  return ok({ table, rowCount, filename: `bestellungen-${table}-${today}.csv`, mediaType: 'text/csv', csv });
}

// --- Import ----------------------------------------------------------------------------------------

const COL = {
  order: ['bestellung', 'order', 'order_ref', 'referenz'],
  supplier: ['lieferant', 'supplier', 'supplier_contact_id'],
  item: ['artikel', 'item', 'item_id', 'sku'],
  description: ['text', 'beschreibung', 'description'],
  qty: ['menge', 'qty', 'quantity'],
  price: ['preis', 'price', 'unit_price'],
  currency: ['währung', 'currency'],
  taxCode: ['mwst-code', 'mwst', 'tax_code', 'vat_code'],
  // ek-line-unit: what the quantity and the price count in (both or neither).
  purchaseUnit: ['einkaufseinheit', 'purchase_unit', 'purchase unit'],
  purchaseFactor: ['inhalt', 'purchase_factor', 'purchase factor'],
  // The supplier's paper that says this price (`priceStatement.ts`), both or neither. The export never writes them: what TILL
  // wrote into a file is nobody's offer when it comes back.
  offer: ['offerte', 'offer', 'offer_ref'],
  offerOn: ['offerte vom', 'offer_date', 'offer date'],
} as const;

export interface PoImportInput {
  csv?: unknown;
  mode?: unknown;
  mapping?: unknown;
  idempotencyKey?: string;
}

interface PlannedOrder {
  ref: string;
  firstLine: number;
  supplierContactId: string | null;
  currency: string | null;
  lines: PoLineInput[];
  problems: { line: number; error: string; field: string }[];
  /** Said and not refused. */
  warnings: { code: string; line: number; field: string }[];
}

/** Rename the source columns a `mapping` names (source header -> TILL column), matched by `headerKey`. */
function applyMapping(rows: CsvRow[], mapping: Record<string, string>): CsvRow[] {
  const map = new Map(Object.entries(mapping).map(([from, to]) => [headerKey(from), headerKey(to)]));
  if (map.size === 0) return rows;
  return rows.map((r) => {
    const cells: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.cells)) cells[map.get(k) ?? k] = v;
    return { line: r.line, cells };
  });
}

function planOrders(ctx: WorkspaceContext, csv: string, mapping: Record<string, string>): PlannedOrder[] | Result {
  const parsed = parseCsvText(csv);
  if (parsed === null) return err('invalid_input', { field: 'csv', reason: 'no_header_row' });
  const rows = applyMapping(parsed.rows, mapping);
  const headers = new Set(rows.flatMap((r) => Object.keys(r.cells)));
  for (const need of ['order', 'supplier', 'qty'] as const) {
    if (!hasColumn(headers, COL[need]) && rows.length > 0) return err('invalid_input', { field: 'csv', reason: 'missing_column', column: need });
  }
  const learns = getSetting<string>(ctx, 'purchasing.learn_supplier_price') === 'on_send';
  const orders = new Map<string, PlannedOrder>();
  for (const row of rows) {
    const ref = cell(row, COL.order);
    if (ref === '') return err('invalid_input', { field: 'csv', reason: 'missing_value', column: 'order', line: row.line });
    let o = orders.get(ref);
    if (o === undefined) {
      const supplierRef = cell(row, COL.supplier);
      o = { ref, firstLine: row.line, supplierContactId: findSupplier(ctx, supplierRef), currency: cell(row, COL.currency).toUpperCase() || null, lines: [], problems: [], warnings: [] };
      if (o.supplierContactId === null) o.problems.push({ line: row.line, error: 'invalid_reference', field: 'supplier' });
      orders.set(ref, o);
    }
    const qty = parseWhole(cell(row, COL.qty));
    if (qty === null || qty <= 0) {
      o.problems.push({ line: row.line, error: 'invalid_qty', field: 'qty' });
      continue;
    }
    const itemRef = cell(row, COL.item);
    const itemId = itemRef === '' ? null : findItem(ctx, itemRef);
    if (itemRef !== '' && itemId === null) {
      o.problems.push({ line: row.line, error: 'invalid_reference', field: 'item' });
      continue;
    }
    const description = cell(row, COL.description);
    if (itemId === null && description === '') {
      o.problems.push({ line: row.line, error: 'invalid_input', field: 'item' });
      continue;
    }
    const priceText = cell(row, COL.price);
    const price = priceText === '' ? null : priceOfFile(priceText);
    if (priceText !== '' && price === null) {
      o.problems.push({ line: row.line, error: 'invalid_input', field: 'price' });
      continue;
    }
    const factorText = cell(row, COL.purchaseFactor);
    const unit = purchaseUnitOf(ctx, cell(row, COL.purchaseUnit), factorText === '' ? null : (parseWhole(factorText) ?? factorText), row.line);
    if (isUnitRefusal(unit)) {
      const u = unit as unknown as { error: string; field?: string };
      o.problems.push({ line: row.line, error: u.error, field: u.field ?? 'purchaseUnit' });
      continue;
    }
    const [offer, offerOn] = [cell(row, COL.offer), cell(row, COL.offerOn)];
    const said = offer === '' && offerOn === '' ? undefined : { by: 'paper', ref: offer, on: parseDay(offerOn) ?? offerOn };
    const read = readPriceStatement(ctx, said, row.line, { price: price !== null, currency: o.currency !== null });
    // While his list learns nothing, a column «Offerte» that does not name a paper is a note of the file and refuses no row.
    const mark = isClaim(read) ? said : undefined;
    if (!isClaim(read) && learns) {
      o.problems.push({ line: row.line, error: (read as unknown as { error: string }).error, field: offer === '' ? 'offer' : offerOn === '' ? 'offerOn' : price === null ? 'price' : (read as { reason?: unknown }).reason === 'currency_missing' ? 'currency' : 'priceStatement' });
      continue;
    }
    // An offer named in full that does not read is said, so nobody thinks it was kept.
    if (!isClaim(read) && offer !== '' && offerOn !== '') o.warnings.push({ code: 'offer_not_kept', line: row.line, field: price === null ? 'price' : (read as { reason?: unknown }).reason === 'currency_missing' ? 'currency' : (read as { reason?: unknown }).reason === 'ref' ? 'offer' : 'offerOn' });
    const taxCode = cell(row, COL.taxCode);
    o.lines.push({
      ...(itemId !== null ? { itemId } : {}),
      ...(description !== '' ? { description } : {}),
      qty,
      ...(price ?? {}),
      ...(mark === undefined ? {} : { priceStatement: mark }),
      ...(taxCode !== '' ? { taxCode } : {}),
      ...(unit.factor !== null ? { purchaseUnit: unit.unit, purchaseFactor: unit.factor } : {}),
    });
  }
  return [...orders.values()];
}

/** What the preview read on a line, the price as the order would state it (null: none in the file, so it is filled). */
function readLine(l: PoLineInput): Record<string, unknown> {
  const micro = l.unitPriceMicro ?? (l.unitPriceRappen === undefined ? null : l.unitPriceRappen * MICRO_PER_RAPPEN);
  return { itemId: l.itemId ?? null, description: l.description ?? null, qty: l.qty ?? null, unitPriceMicro: micro, priceUnit: l.priceUnit ?? 1, purchaseUnit: l.purchaseUnit ?? null, purchaseFactor: l.purchaseFactor ?? null };
}

/** ek-io-import: check (preview) or create (apply) draft purchase orders from a CSV. */
export function poImport(ctx: WorkspaceContext, input: PoImportInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  const mode = input.mode === undefined ? 'preview' : input.mode;
  if (mode !== 'preview' && mode !== 'apply') return err('invalid_input', { field: 'mode', allowed: ['preview', 'apply'] });
  const mapping = input.mapping === undefined ? {} : input.mapping;
  if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping) || Object.values(mapping).some((v) => typeof v !== 'string')) {
    return err('invalid_input', { field: 'mapping' });
  }
  const planned = planOrders(ctx, input.csv, mapping as Record<string, string>);
  if (!Array.isArray(planned)) return planned;
  const sha = fileHash(`${JSON.stringify(mapping)}\n${input.csv}`);
  const prior = priorImport(ctx, 'purchase_orders', sha);
  const orders = planned.map((o) => ({ ref: o.ref, supplierContactId: o.supplierContactId, currency: o.currency, lineCount: o.lines.length, lines: o.lines.map(readLine), problems: o.problems }));
  const refused = orders.filter((o) => o.problems.length > 0).length;
  const notKept = planned.flatMap((o) => o.warnings.map((w) => ({ ref: o.ref, ...w })));
  if (mode === 'preview') return ok({ mode, fileSha256: sha, alreadyImported: prior !== undefined, counts: { orders: orders.length, refused }, orders, ...(notKept.length > 0 ? { warnings: notKept } : {}) });

  if (getSetting<string>(ctx, 'purchasing.po_import') !== 'on') return err('po_import_off', { setting: 'purchasing.po_import' });
  if (refused > 0 && prior === undefined) return err('import_has_errors', { refused: orders.filter((o) => o.problems.length > 0) });

  // The file ledger is read INSIDE the idempotent run (a same-key retry replays the first answer).
  return runTx(ctx, 'po_import', input.idempotencyKey, () => {
    if (prior !== undefined) return ok({ mode, fileSha256: sha, alreadyImported: true, created: 0, first: JSON.parse(prior.result_json) as unknown });
    const created: { ref: string; poId: string }[] = [];
    const warnings: Record<string, unknown>[] = [...notKept];
    for (const o of planned) {
      const r = poUpsert(ctx, {
        supplierContactId: o.supplierContactId as string,
        ...(o.currency !== null ? { currency: o.currency } : {}),
        lines: o.lines,
        note: `Import ${o.ref}`,
      });
      // One refused order refuses the file: the error carries the order's reference, and the outer
      // transaction rolls every order of this file back (zero rows).
      if (!r.ok) return err('import_order_refused', { ref: o.ref, cause: r });
      created.push({ ref: o.ref, poId: (r as unknown as { poId: string }).poId });
      for (const w of (r as unknown as { warnings?: Record<string, unknown>[] }).warnings ?? []) warnings.push({ ref: o.ref, ...w });
    }
    const importId = recordImport(ctx, 'purchase_orders', sha, { created });
    return ok({ mode, fileSha256: sha, alreadyImported: false, importId, created: created.length, orders: created, ...(warnings.length > 0 ? { warnings } : {}) });
  });
}
