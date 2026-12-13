/**
 * D236 ek-price-import: import and export a supplier's price list (CSV, semicolons, decimal comma).
 *
 * `supplierPriceImport` runs in two modes over the same file: `preview` (the default) checks every row and
 * writes nothing; `apply` writes the rows and refuses unless `purchasing.price_import` is `on`. The import
 * is IDEMPOTENT BY CONTENT: an applied file is recorded by its SHA-256 (`purchasing_import`), so applying
 * it again adds nothing and answers the first result; inside a file a row identical to a stored price row
 * is skipped. A file with any refused row applies nothing (all or none). The price history stays
 * append-only: an import only ever adds rows.
 *
 * Columns (header, de or en, case-insensitive, ä/ö/ü also read as ae/oe/ue): `lieferant`/`supplier` (contact id or exact name),
 * `artikel`/`item` (item id, SKU or exact name), `preis`/`price`, optional `währung`/`currency` (CHF),
 * `gültig ab`/`valid_from` (today), `gültig bis`/`valid_to`, `ab menge`/`min_qty`, `lieferfrist`/`lead_time_days`,
 * `lieferanten-nr`/`supplier_sku`. A `supplierContactId` input fixes the supplier for a one-supplier list.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { runTx } from './poShared.js';
import { insertSupplierPrice, supplierPriceProblem, type SupplierPriceUpsertInput } from './supplierPrices.js';
import {
  buildCsv,
  cell,
  hasColumn,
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
} from './purchasingIo.js';
import { bookToday } from '../time/day.js';

const COL = {
  supplier: ['lieferant', 'supplier', 'supplier_contact_id', 'supplierid'],
  item: ['artikel', 'item', 'item_id', 'artikelnummer', 'sku'],
  price: ['preis', 'price', 'einkaufspreis'],
  currency: ['währung', 'currency'],
  validFrom: ['gültig ab', 'valid_from', 'valid from'],
  validTo: ['gültig bis', 'valid_to', 'valid to'],
  minQty: ['ab menge', 'mindestmenge', 'min_qty', 'min qty'],
  leadTime: ['lieferfrist', 'lead_time_days', 'lead time'],
  supplierSku: ['lieferanten-nr', 'lieferantennummer', 'supplier_sku', 'supplier sku'],
} as const;

export interface SupplierPriceImportInput {
  csv?: unknown;
  mode?: unknown;
  supplierContactId?: unknown;
  idempotencyKey?: string;
}

interface CheckedRow {
  line: number;
  status: 'new' | 'duplicate' | 'refused';
  error?: string;
  field?: string;
  price?: SupplierPriceUpsertInput;
}

/** Is an identical price row already stored? (the in-file idempotency of a re-sent list) */
function alreadyStored(ctx: WorkspaceContext, p: SupplierPriceUpsertInput): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT 1 FROM supplier_item_price
        WHERE workspace_id = ? AND supplier_contact_id = ? AND item_id = ? AND price_rappen = ? AND currency = ?
          AND valid_from = ? AND COALESCE(min_qty, 1) = ? AND COALESCE(valid_to, '') = ?
          AND COALESCE(supplier_sku, '') = ? AND COALESCE(lead_time_days, -1) = ?
        LIMIT 1`,
    )
    .get(
      ctx.workspaceId,
      p.supplierContactId,
      p.itemId,
      p.priceRappen,
      p.currency ?? 'CHF',
      (p.validFrom as string).slice(0, 10),
      p.minQty ?? 1,
      p.validTo ?? '',
      p.supplierSku ?? '',
      p.leadTimeDays ?? -1,
    );
  return row !== undefined;
}

function checkRows(ctx: WorkspaceContext, csv: string, fixedSupplier: string | null): CheckedRow[] | Result {
  const parsed = parseCsvText(csv);
  if (parsed === null) return err('invalid_input', { field: 'csv', reason: 'no_header_row' });
  if (fixedSupplier === null && !hasColumn(parsed.headers, COL.supplier)) return err('invalid_input', { field: 'csv', reason: 'missing_column', column: 'supplier' });
  for (const need of ['item', 'price'] as const) {
    if (!hasColumn(parsed.headers, COL[need])) return err('invalid_input', { field: 'csv', reason: 'missing_column', column: need });
  }
  const today = bookToday(ctx);
  const seen = new Set<string>();
  return parsed.rows.map((row): CheckedRow => {
    const refuse = (error: string, field: string): CheckedRow => ({ line: row.line, status: 'refused', error, field });
    const supplierContactId = fixedSupplier ?? findSupplier(ctx, cell(row, COL.supplier));
    if (supplierContactId === null) return refuse('invalid_reference', 'supplier');
    const itemId = findItem(ctx, cell(row, COL.item));
    if (itemId === null) return refuse('invalid_reference', 'item');
    const priceRappen = parseMoneyRappen(cell(row, COL.price));
    if (priceRappen === null) return refuse('invalid_input', 'price');
    const fromText = cell(row, COL.validFrom);
    const validFrom = fromText === '' ? today : parseDay(fromText);
    if (validFrom === null) return refuse('invalid_input', 'validFrom');
    const toText = cell(row, COL.validTo);
    const validTo = toText === '' ? null : parseDay(toText);
    if (toText !== '' && validTo === null) return refuse('invalid_input', 'validTo');
    const qtyText = cell(row, COL.minQty);
    const minQty = qtyText === '' ? null : parseWhole(qtyText);
    if (qtyText !== '' && minQty === null) return refuse('invalid_input', 'minQty');
    const leadText = cell(row, COL.leadTime);
    const leadTimeDays = leadText === '' ? null : parseWhole(leadText);
    if (leadText !== '' && leadTimeDays === null) return refuse('invalid_input', 'leadTimeDays');
    const currency = (cell(row, COL.currency) || 'CHF').toUpperCase();
    const supplierSku = cell(row, COL.supplierSku) || null;
    const price: SupplierPriceUpsertInput = { supplierContactId, itemId, priceRappen, currency, validFrom, validTo, minQty, leadTimeDays, supplierSku };
    const problem = supplierPriceProblem(ctx, price);
    if (problem !== null && !problem.ok) {
      const p = problem as unknown as { error: string; field?: string };
      return refuse(p.error, p.field ?? '');
    }
    const key = JSON.stringify(price);
    if (seen.has(key) || alreadyStored(ctx, price)) return { line: row.line, status: 'duplicate', price };
    seen.add(key);
    return { line: row.line, status: 'new', price };
  });
}

/** US ek-price-import: check (preview) or apply a supplier price list. */
export function supplierPriceImport(ctx: WorkspaceContext, input: SupplierPriceImportInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  const mode = input.mode === undefined ? 'preview' : input.mode;
  if (mode !== 'preview' && mode !== 'apply') return err('invalid_input', { field: 'mode', allowed: ['preview', 'apply'] });
  let fixedSupplier: string | null = null;
  if (input.supplierContactId !== undefined) {
    fixedSupplier = typeof input.supplierContactId === 'string' ? findSupplier(ctx, input.supplierContactId) : null;
    if (fixedSupplier === null) return err('invalid_reference', { supplierContactId: input.supplierContactId });
  }
  const sha = fileHash(input.csv);
  const prior = priorImport(ctx, 'supplier_prices', sha);
  const checked = checkRows(ctx, input.csv, fixedSupplier);
  if (!Array.isArray(checked)) return checked;
  const counts = {
    rows: checked.length,
    new: checked.filter((r) => r.status === 'new').length,
    duplicate: checked.filter((r) => r.status === 'duplicate').length,
    refused: checked.filter((r) => r.status === 'refused').length,
  };
  const rows = checked.map((r) => ({ line: r.line, status: r.status, ...(r.error !== undefined ? { error: r.error, field: r.field } : {}), ...(r.price !== undefined ? { price: r.price } : {}) }));
  if (mode === 'preview') return ok({ mode, fileSha256: sha, alreadyImported: prior !== undefined, counts, rows });

  if (getSetting<string>(ctx, 'purchasing.price_import') !== 'on') return err('price_import_off', { setting: 'purchasing.price_import' });
  if (counts.refused > 0 && prior === undefined) return err('import_has_errors', { refused: rows.filter((r) => r.status === 'refused') });
  // The file ledger is read INSIDE the idempotent run, so a retry under the same key replays the first
  // answer, and a new key on an applied file answers alreadyImported with nothing added.
  return runTx(ctx, 'supplier_price_import', input.idempotencyKey, () => {
    if (prior !== undefined) return ok({ mode, fileSha256: sha, alreadyImported: true, added: 0, first: JSON.parse(prior.result_json) as unknown });
    const added = checked.filter((r) => r.status === 'new').map((r) => insertSupplierPrice(ctx, r.price as SupplierPriceUpsertInput, 'import', sha));
    const result = { added: added.length, duplicate: counts.duplicate };
    const importId = recordImport(ctx, 'supplier_prices', sha, result);
    return ok({ mode, fileSha256: sha, alreadyImported: false, importId, added: added.length, duplicate: counts.duplicate, prices: added });
  });
}

/**
 * The export (a read): the supplier prices as the same CSV the import reads. `scope: 'current'` (default)
 * gives the price valid today per supplier and item; `history` gives every row. Filter by supplier or item.
 */
export function supplierPriceExport(
  ctx: WorkspaceContext,
  input: { supplierContactId?: unknown; itemId?: unknown; scope?: unknown },
): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const scope = input.scope === undefined ? 'current' : input.scope;
  if (scope !== 'current' && scope !== 'history') return err('invalid_input', { field: 'scope', allowed: ['current', 'history'] });
  const clauses = ['p.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.supplierContactId === 'string' && input.supplierContactId !== '') {
    clauses.push('p.supplier_contact_id = ?');
    params.push(input.supplierContactId);
  }
  if (typeof input.itemId === 'string' && input.itemId !== '') {
    clauses.push('p.item_id = ?');
    params.push(input.itemId);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT p.*, c.name AS supplier_name, COALESCE(i.item_sku, i.name) AS item_ref
         FROM supplier_item_price p
         JOIN contact c ON c.workspace_id = p.workspace_id AND c.id = p.supplier_contact_id
         JOIN item i ON i.workspace_id = p.workspace_id AND i.id = p.item_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY c.name, item_ref, COALESCE(p.min_qty, 1), p.valid_from DESC, p.created_at DESC`,
    )
    .all(...params) as {
    supplier_name: string;
    item_ref: string;
    supplier_contact_id: string;
    item_id: string;
    price_rappen: number;
    currency: string;
    valid_from: string;
    valid_to: string | null;
    min_qty: number | null;
    lead_time_days: number | null;
    supplier_sku: string | null;
  }[];
  const today = bookToday(ctx);
  const picked =
    scope === 'history'
      ? rows
      : (() => {
          // Today's row per (supplier, item, minimum quantity): the first in the ordering that is valid today.
          const seen = new Set<string>();
          return rows.filter((r) => {
            if (r.valid_from > today || (r.valid_to !== null && r.valid_to < today)) return false;
            const k = `${r.supplier_contact_id}\u0000${r.item_id}\u0000${r.min_qty ?? 1}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        })();
  const csv = buildCsv(
    ['Lieferant', 'Artikel', 'Lieferanten-Nr', 'Preis', 'Währung', 'Gültig ab', 'Gültig bis', 'Ab Menge', 'Lieferfrist'],
    picked.map((r) => [r.supplier_name, r.item_ref, r.supplier_sku, formatRappen(r.price_rappen), r.currency, r.valid_from, r.valid_to, r.min_qty ?? 1, r.lead_time_days]),
  );
  return ok({ scope, rowCount: picked.length, filename: `lieferantenpreise-${today}.csv`, mediaType: 'text/csv', csv });
}
