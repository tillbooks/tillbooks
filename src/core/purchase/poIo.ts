/**
 * D236 ek-io-export and ek-io-import: purchase orders out to a file and in from one.
 *
 * EXPORT (`poExport`, a read, ek-io-export): one CSV per `table`: `orders` (one row per order), `lines`
 * (ordered, received, billed and open quantity per line), `receipts` (every receipt line, from the D02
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
  parseMoneyRappen,
  parseWhole,
  priorImport,
  recordImport,
  type CsvRow,
} from './purchasingIo.js';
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
                po.expected_on, po.created_at AS created_on
           FROM purchase_order po JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
          WHERE ${where.join(' AND ')} ORDER BY po.created_at, po.number`,
      )
      .all(...params) as { number: string; supplier: string; status: string; revision: number; currency: string; total_rappen: number; total_base_rappen: number; expected_on: string | null; created_on: string }[];
    rowCount = rows.length;
    csv = buildCsv(
      ['Bestellung', 'Lieferant', 'Status', 'Version', 'Währung', 'Total', 'Total CHF', 'Liefertermin', 'Erstellt'],
      rows.map((r) => [r.number, r.supplier, r.status, r.revision, r.currency, formatRappen(r.total_rappen), formatRappen(r.total_base_rappen), r.expected_on, bookDayOf(ctx, r.created_on)]),
    );
  } else if (table === 'lines' || table === 'open') {
    const rows = db
      .prepare(
        `SELECT po.number, c.name AS supplier, po.status, po.currency, COALESCE(i.item_sku, i.name) AS item, l.description,
                l.qty, l.unit_price_rappen, l.tax_code, l.received_qty, l.billed_qty
           FROM po_line l
           JOIN purchase_order po ON po.workspace_id = l.workspace_id AND po.id = l.po_id
           JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
           LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
          WHERE ${where.join(' AND ')} ${table === 'open' ? "AND po.status = 'sent' AND l.qty > l.received_qty" : ''}
          ORDER BY po.created_at, po.number, l.sort, l.id`,
      )
      .all(...params) as { number: string; supplier: string; status: string; currency: string; item: string | null; description: string | null; qty: number; unit_price_rappen: number; tax_code: string | null; received_qty: number; billed_qty: number }[];
    rowCount = rows.length;
    csv = buildCsv(
      ['Bestellung', 'Lieferant', 'Status', 'Artikel', 'Text', 'Menge', 'Preis', 'Währung', 'MWST-Code', 'Erhalten', 'Verrechnet', 'Offen'],
      rows.map((r) => [r.number, r.supplier, r.status, r.item, r.description, r.qty, formatRappen(r.unit_price_rappen), r.currency, r.tax_code, r.received_qty, r.billed_qty, Math.max(0, r.qty - r.received_qty)]),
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
  const orders = new Map<string, PlannedOrder>();
  for (const row of rows) {
    const ref = cell(row, COL.order);
    if (ref === '') return err('invalid_input', { field: 'csv', reason: 'missing_value', column: 'order', line: row.line });
    let o = orders.get(ref);
    if (o === undefined) {
      const supplierRef = cell(row, COL.supplier);
      o = { ref, firstLine: row.line, supplierContactId: findSupplier(ctx, supplierRef), currency: cell(row, COL.currency).toUpperCase() || null, lines: [], problems: [] };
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
    const price = priceText === '' ? null : parseMoneyRappen(priceText);
    if (priceText !== '' && price === null) {
      o.problems.push({ line: row.line, error: 'invalid_input', field: 'price' });
      continue;
    }
    const taxCode = cell(row, COL.taxCode);
    o.lines.push({
      ...(itemId !== null ? { itemId } : {}),
      ...(description !== '' ? { description } : {}),
      qty,
      ...(price !== null ? { unitPriceRappen: price } : {}),
      ...(taxCode !== '' ? { taxCode } : {}),
    });
  }
  return [...orders.values()];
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
  const orders = planned.map((o) => ({ ref: o.ref, supplierContactId: o.supplierContactId, currency: o.currency, lineCount: o.lines.length, problems: o.problems }));
  const refused = orders.filter((o) => o.problems.length > 0).length;
  if (mode === 'preview') return ok({ mode, fileSha256: sha, alreadyImported: prior !== undefined, counts: { orders: orders.length, refused }, orders });

  if (getSetting<string>(ctx, 'purchasing.po_import') !== 'on') return err('po_import_off', { setting: 'purchasing.po_import' });
  if (refused > 0 && prior === undefined) return err('import_has_errors', { refused: orders.filter((o) => o.problems.length > 0) });

  // The file ledger is read INSIDE the idempotent run (a same-key retry replays the first answer).
  return runTx(ctx, 'po_import', input.idempotencyKey, () => {
    if (prior !== undefined) return ok({ mode, fileSha256: sha, alreadyImported: true, created: 0, first: JSON.parse(prior.result_json) as unknown });
    const created: { ref: string; poId: string }[] = [];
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
    }
    const importId = recordImport(ctx, 'purchase_orders', sha, { created });
    return ok({ mode, fileSha256: sha, alreadyImported: false, importId, created: created.length, orders: created });
  });
}
