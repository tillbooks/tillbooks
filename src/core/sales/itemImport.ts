/**
 * D00 S6 (US-D00.24, today's columns): the catalog import. `items_import_preview` reads a CSV or XLSX file (through
 * `src/core/tabular`), classifies every row as new, changed (field by field), unchanged or refused, and stores the
 * classification with an expiry (`item_import_preview`, `workspace_id` on every row). `items_import_commit` applies
 * the new and changed rows BY ITEM ID (never through `items_upsert`: a `sku_then_name` row may carry no SKU) as one
 * recorded act (`item_bulk_act`, kind `import`), and re-checks every matched item: a row whose item changed after the
 * preview, or a create row whose Artikelnummer appeared after it, is refused `stale_preview`.
 *
 * The file:
 *   - de-CH headers (the template): Artikelnummer, Bezeichnung, Verkaufspreis, Währung, MWST-Code, Ertragskonto
 *     (the account number), Kategorie (the name), Einheit, Art, Beschreibung. The field names (`sku`, `name`, ...)
 *     are accepted as headers too.
 *   - Price cells are decimal amounts parsed exactly as strings ("9.90", "1'480.00", "1’480.00"); more than two
 *     decimals refuses the row (`price_precision`). Only `default_unit_price_minor` is written (S2 is parked).
 *   - A blank cell keeps the stored value (`items.import.blank_cell` = `keep`); with `clear` a blank clears a field
 *     that is not in `ITEM_MONEY_COLUMNS`. A money field clears only with the token `#leer`; `#leer` on the price is
 *     `no_price` (an item always has a price) and on a NOT NULL column `not_nullable`.
 *   - Matching (`items.import.match`): `sku` (default) by the trimmed Artikelnummer; `sku_then_name` also matches a
 *     row without one by exact name (`name_ambiguous` on more than one hit). An archived match refuses the row
 *     (`item_archived`). An unknown category refuses the row or creates it at commit (`items.import.unknown_category`).
 *   - Refused rows come back as a correction CSV with the reason in its first column.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { readTable, isTabularFailure } from '../tabular/index.js';
import { catalogWriterRefusal } from './catalogGuard.js';
import { upsertItemCategory } from './itemCategories.js';
import { runItemWriteAct } from './itemUpsert.js';
import type { ItemRowResult, ItemsUpsertOk, PlannedItemWrite } from './itemUpsert.js';
import { isItemMoneyColumn } from './itemMoneyColumns.js';
import { salesCodeProblem, accountArchived } from './itemSalesCode.js';
import { itemAccountRefusal, itemCodeRefusal } from '../purchase/purchaseAccounts.js';

export const IMPORT_MATCH_SETTING = 'items.import.match';
export const IMPORT_BLANK_SETTING = 'items.import.blank_cell';
export const IMPORT_CATEGORY_SETTING = 'items.import.unknown_category';
export const IMPORT_PREVIEW_HOURS_SETTING = 'items.import.preview_hours';
export const CLEAR_TOKEN = '#leer';

/** The template columns, in order: the header, the engine field, and the item column it writes. */
export const IMPORT_COLUMNS = [
  { header: 'Artikelnummer', field: 'sku', column: 'item_sku' },
  { header: 'Bezeichnung', field: 'name', column: 'name' },
  { header: 'Verkaufspreis', field: 'defaultUnitPriceMinor', column: 'default_unit_price_minor' },
  { header: 'Währung', field: 'currency', column: 'currency' },
  { header: 'MWST-Code', field: 'defaultTaxCode', column: 'default_tax_code' },
  { header: 'Ertragskonto', field: 'revenueAccountId', column: 'revenue_account_id' },
  { header: 'Kategorie', field: 'categoryId', column: 'category_id' },
  { header: 'Einheit', field: 'unit', column: 'unit' },
  { header: 'Art', field: 'kind', column: 'kind' },
  { header: 'Beschreibung', field: 'description', column: 'description' },
  { header: 'Aufwandkonto', field: 'expenseAccountId', column: 'expense_account_id' },
  { header: 'MWST-Code Einkauf', field: 'purchaseTaxCode', column: 'purchase_tax_code' },
] as const;

const NOT_NULL_COLUMNS = new Set(['name', 'default_unit_price_minor', 'currency']);

/** The template's header row and its format line (the price format stated, as US-D00.24 asks). */
export const IMPORT_TEMPLATE_CSV = `${IMPORT_COLUMNS.map((c) => c.header).join(';')}\n`;

type Cell = string | undefined;
type ItemRow = Record<string, unknown> & { id: string; name: string; archived: number; item_sku: string | null };

/** "1'480.00" -> 148000 Rappen, exactly, from the string. Null = not an amount; 'precision' = too many decimals. */
export function parsePriceCell(raw: string): number | null | 'precision' {
  const s = raw.trim().replace(/['’]/g, '');
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (m === null) return null;
  const decimals = m[2] ?? '';
  if (decimals.length > 2) return 'precision';
  const minor = BigInt(m[1] as string) * 100n + BigInt((decimals + '00').slice(0, 2));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(minor);
}

function digestRow(row: Record<string, unknown>): string {
  const canon = Object.keys(row).sort().map((k) => [k, row[k] ?? null]);
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

export interface PreviewRow {
  line: number;
  kind: 'new' | 'changed' | 'unchanged' | 'refused';
  itemId: string | null;
  sku: string | null;
  name: string | null;
  fields: Record<string, unknown>;
  changes: Record<string, { before: unknown; after: unknown }>;
  createCategory: string | null;
  itemDigest: string | null;
  error: string | null;
  cells: Record<string, string>;
}

export type ItemsImportPreviewOk = {
  previewId: string;
  expiresAt: string;
  counts: { new: number; changed: number; unchanged: number; refused: number };
  rows: PreviewRow[];
  correctionCsv: string;
};

export interface ItemsImportPreviewInput {
  csv?: unknown;
  contentBase64?: unknown;
  idempotencyKey?: unknown;
}

function cellOf(record: Readonly<Record<string, string>>, header: string, field: string): Cell {
  if (record[header] !== undefined) return record[header];
  if (record[field] !== undefined) return record[field];
  return undefined;
}

function classify(ctx: WorkspaceContext, record: Readonly<Record<string, string>>, line: number): PreviewRow {
  const match = getSetting<string>(ctx, IMPORT_MATCH_SETTING);
  const blank = getSetting<string>(ctx, IMPORT_BLANK_SETTING);
  const unknownCategory = getSetting<string>(ctx, IMPORT_CATEGORY_SETTING);
  const cells: Record<string, string> = {};
  for (const c of IMPORT_COLUMNS) {
    const v = cellOf(record, c.header, c.field);
    if (v !== undefined) cells[c.header] = v;
  }
  const base: PreviewRow = { line, kind: 'refused', itemId: null, sku: null, name: null, fields: {}, changes: {}, createCategory: null, itemDigest: null, error: null, cells };
  const refuse = (error: string): PreviewRow => ({ ...base, kind: 'refused', error });

  const skuCell = cellOf(record, 'Artikelnummer', 'sku');
  const sku = skuCell !== undefined && skuCell.trim().length > 0 ? skuCell.trim() : null;
  const nameCell = cellOf(record, 'Bezeichnung', 'name');
  const name = nameCell !== undefined && nameCell.trim().length > 0 ? nameCell.trim() : null;
  base.sku = sku;
  base.name = name;

  // The match (the SKU trims like skuTaken; an archived match refuses).
  let item: ItemRow | undefined;
  if (sku !== null) {
    item = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND item_sku = ?').get(ctx.workspaceId, sku) as ItemRow | undefined;
  } else if (match === 'sku_then_name' && name !== null) {
    const hits = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND name = ?').all(ctx.workspaceId, name) as ItemRow[];
    if (hits.length > 1) return refuse('name_ambiguous');
    item = hits[0];
  }
  if (item !== undefined && item.archived === 1) return { ...refuse('item_archived'), itemId: item.id };

  const fields: Record<string, unknown> = {};
  for (const c of IMPORT_COLUMNS) {
    if (c.field === 'sku') continue;
    const raw = cellOf(record, c.header, c.field);
    if (raw === undefined) continue; // an omitted column keeps the stored value
    const value = raw.trim();
    const money = isItemMoneyColumn(c.column);
    if (value === CLEAR_TOKEN) {
      if (!money) {
        fields[c.field] = null;
        continue;
      }
      if (c.column === 'default_unit_price_minor') return refuse('no_price');
      if (NOT_NULL_COLUMNS.has(c.column)) return refuse('not_nullable');
      fields[c.field] = null;
      continue;
    }
    if (value.length === 0) {
      // A blank keeps the value; with `clear` it clears a field outside the money list (name stays: NOT NULL).
      if (blank === 'clear' && !money && !NOT_NULL_COLUMNS.has(c.column)) fields[c.field] = null;
      continue;
    }
    if (c.field === 'defaultUnitPriceMinor') {
      const minor = parsePriceCell(value);
      if (minor === 'precision') return refuse('price_precision');
      if (minor === null) return refuse('invalid_price');
      fields[c.field] = minor;
    } else if (c.field === 'defaultTaxCode') {
      const exists = value === 'none' || ctx.store.db.prepare('SELECT 1 AS p FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, value) !== undefined;
      if (!exists) return refuse('unknown_tax_code');
      if (value !== item?.default_tax_code) {
        const problem = salesCodeProblem(ctx, value);
        if (problem !== null) return refuse(problem);
      }
      fields[c.field] = value;
    } else if (c.field === 'revenueAccountId') {
      const acc = ctx.store.db.prepare('SELECT id, type FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, value) as { id: string; type: string } | undefined;
      if (acc === undefined) return refuse('unknown_account');
      if (acc.type !== 'income') return refuse('invalid_revenue_account');
      if (acc.id !== item?.revenue_account_id && accountArchived(ctx, acc.id)) return refuse('account_archived');
      fields[c.field] = acc.id;
    } else if (c.field === 'expenseAccountId') {
      const acc = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, value) as { id: string } | undefined;
      if (acc === undefined) return refuse('unknown_account');
      const refusal = acc.id === item?.expense_account_id ? null : itemAccountRefusal(ctx, acc.id, item?.track_stock === 1);
      if (refusal !== null) return refuse(refusal.error);
      fields[c.field] = acc.id;
    } else if (c.field === 'purchaseTaxCode') {
      const refusal = value === item?.purchase_tax_code ? null : itemCodeRefusal(ctx, value);
      if (refusal !== null) return refuse(refusal);
      fields[c.field] = value;
    } else if (c.field === 'categoryId') {
      const cat = ctx.store.db.prepare('SELECT id FROM item_category WHERE workspace_id = ? AND name = ?').get(ctx.workspaceId, value) as { id: string } | undefined;
      if (cat === undefined) {
        if (unknownCategory !== 'create') return refuse('unknown_category');
        base.createCategory = value;
        fields[c.field] = null; // set at commit, once the category exists
      } else fields[c.field] = cat.id;
    } else {
      fields[c.field] = value;
    }
  }

  if (item === undefined) {
    if (name === null) return refuse('name_required');
    if (fields.defaultUnitPriceMinor === undefined) return refuse('no_price');
    return { ...base, kind: 'new', fields: { ...fields, ...(sku !== null ? { sku } : {}) } };
  }
  const columnOf = (field: string) => IMPORT_COLUMNS.find((c) => c.field === field)?.column ?? field;
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const [field, value] of Object.entries(fields)) {
    const before = item[columnOf(field)] ?? null;
    if (before !== value || (field === 'categoryId' && base.createCategory !== null)) changes[field] = { before, after: field === 'categoryId' && base.createCategory !== null ? base.createCategory : value };
  }
  const changed = Object.keys(changes).length > 0;
  return {
    ...base,
    kind: changed ? 'changed' : 'unchanged',
    itemId: item.id,
    fields: Object.fromEntries(Object.entries(fields).filter(([f]) => changes[f] !== undefined)),
    changes,
    itemDigest: digestRow(item),
  };
}

function csvCell(v: string): string {
  return /[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function itemsImportPreview(ctx: WorkspaceContext, input: ItemsImportPreviewInput): Result<ItemsImportPreviewOk> {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  let table;
  if (typeof input.csv === 'string' && input.csv.length > 0) table = readTable({ text: input.csv });
  else if (typeof input.contentBase64 === 'string' && input.contentBase64.length > 0) table = readTable({ bytes: new Uint8Array(Buffer.from(input.contentBase64, 'base64')) });
  else return err('invalid_input', { field: 'csv', reason: 'pass csv text or contentBase64' });
  if (isTabularFailure(table)) return err('unreadable_file', { code: table.code, reason: table.reason });

  const run = (): Result<ItemsImportPreviewOk> => {
    const rows = table.records.map((record, i) => classify(ctx, record, table.lines[i] ?? i + 2));
    // Two rows naming one Artikelnummer: both refused, never a guess at which wins.
    const bySku = new Map<string, number>();
    for (const r of rows) if (r.sku !== null) bySku.set(r.sku, (bySku.get(r.sku) ?? 0) + 1);
    for (const r of rows) if (r.sku !== null && (bySku.get(r.sku) ?? 0) > 1) Object.assign(r, { kind: 'refused', error: 'duplicate_sku_in_batch' });
    const counts = { new: 0, changed: 0, unchanged: 0, refused: 0 };
    for (const r of rows) counts[r.kind] += 1;
    const id = ctx.ids.next('item_import_preview');
    const now = ctx.clock.now();
    const hours = getSetting<number>(ctx, IMPORT_PREVIEW_HOURS_SETTING);
    const expiresAt = new Date(Date.parse(now) + hours * 3_600_000).toISOString();
    const matchedDigest = createHash('sha256').update(JSON.stringify(rows.map((r) => [r.line, r.itemId, r.itemDigest]))).digest('hex');
    ctx.store.db
      .prepare('INSERT INTO item_import_preview (id, workspace_id, actor, created_at, expires_at, rows_json, matched_digest) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, ctx.actor, now, expiresAt, JSON.stringify(rows), matchedDigest);
    const refusedRows = rows.filter((r) => r.kind === 'refused');
    const correctionCsv = refusedRows.length === 0
      ? ''
      : [['Grund', ...IMPORT_COLUMNS.map((c) => c.header)].join(';'), ...refusedRows.map((r) => [r.error ?? '', ...IMPORT_COLUMNS.map((c) => r.cells[c.header] ?? '')].map(csvCell).join(';'))].join('\n') + '\n';
    return ok({ previewId: id, expiresAt, counts, rows, correctionCsv });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'items_import_preview', run);
  }
  return run();
}

export interface ItemsImportCommitInput {
  previewId?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

export function itemsImportCommit(ctx: WorkspaceContext, input: ItemsImportCommitInput): Result<ItemsUpsertOk> {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const refused = catalogWriterRefusal(ctx, 'items_import_commit');
  if (refused !== null) return refused;
  if (typeof input.previewId !== 'string' || input.previewId.length === 0) return err('invalid_input', { field: 'previewId' });
  const previewId = input.previewId;

  const run = (): Result<ItemsUpsertOk> => {
    const preview = ctx.store.db
      .prepare('SELECT rows_json, expires_at, committed_act FROM item_import_preview WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, previewId) as { rows_json: string; expires_at: string; committed_act: string | null } | undefined;
    if (preview === undefined) return err('not_found', { previewId });
    if (preview.committed_act !== null) return err('preview_committed', { previewId, actId: preview.committed_act });
    if (ctx.clock.now() > preview.expires_at) return err('preview_expired', { previewId, expiresAt: preview.expires_at });
    const rows = JSON.parse(preview.rows_json) as PreviewRow[];
    const upFront: ItemRowResult[] = [];
    const writes: PlannedItemWrite[] = [];
    const categories = new Map<string, string>();
    return ctx.store.tx(() => {
      rows.forEach((r, index) => {
        if (r.kind === 'refused') {
          upFront.push({ index, sku: r.sku, ok: false, error: r.error ?? 'refused' });
          return;
        }
        if (r.kind === 'unchanged') return;
        if (r.kind === 'changed') {
          const now = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, r.itemId) as Record<string, unknown> | undefined;
          if (now === undefined || digestRow(now) !== r.itemDigest) {
            upFront.push({ index, sku: r.sku, ok: false, ...(r.itemId !== null ? { itemId: r.itemId } : {}), error: 'stale_preview' });
            return;
          }
        } else if (r.sku !== null) {
          const taken = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND item_sku = ?').get(ctx.workspaceId, r.sku);
          if (taken !== undefined) {
            upFront.push({ index, sku: r.sku, ok: false, error: 'stale_preview' });
            return;
          }
        }
        const fields = { ...r.fields };
        if (r.createCategory !== null) {
          let catId = categories.get(r.createCategory);
          if (catId === undefined) {
            const existing = ctx.store.db.prepare('SELECT id FROM item_category WHERE workspace_id = ? AND name = ?').get(ctx.workspaceId, r.createCategory) as { id: string } | undefined;
            catId = existing?.id ?? ((upsertItemCategory(ctx, { name: r.createCategory }) as { category?: { id: string } }).category?.id ?? '');
            categories.set(r.createCategory, catId);
          }
          fields.categoryId = catId;
        }
        writes.push({ index, sku: r.sku, itemId: r.kind === 'changed' ? r.itemId : null, fields });
      });
      // US-D00.71: no row without a number takes one the file states in another row, a refused row's included.
      const spokenFor = new Set(rows.flatMap((r) => (r.sku === null ? [] : [r.sku])));
      const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
      return runItemWriteAct(ctx, 'import', writes, upFront, { atomic: false, reason, spokenFor }, (actId) => {
        ctx.store.db.prepare('UPDATE item_import_preview SET committed_act = ? WHERE workspace_id = ? AND id = ?').run(actId ?? 'none', ctx.workspaceId, previewId);
      });
    });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'items_import_commit', run);
  }
  return run();
}
