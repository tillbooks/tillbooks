/**
 * D236 Einkauf (supplier slice): the small shared toolkit of the purchasing import and export.
 *
 * Swiss CSV by default: semicolons, a decimal comma (a point is read too), an apostrophe as thousands
 * separator, dates as `TT.MM.JJJJ` or ISO. A file is identified by the SHA-256 of its text, and the
 * `purchasing_import` ledger records each applied file, so a second apply of the same file adds nothing.
 * Every read and write filters `workspace_id` (§H-TENANT).
 */

import { normalizeText } from '../text/normalize.js';
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { parseGenericCsv, isParseFailure } from '../migration/adapters/parse.js';
import { csvCell } from '../sales/salesOrders.js';

export type ImportKind = 'supplier_prices' | 'purchase_orders';

/** A row of a parsed file: its 1-based line number among the data rows and its cells by folded header (`headerKey`). */
export interface CsvRow {
  line: number;
  cells: Record<string, string>;
}

/**
 * The matching key of a header or a header alias: trimmed, lower-cased, and with ä, ö and ü folded to their
 * two-letter ASCII forms. Both sides of a match go through it, so the aliases are written once, with their
 * umlauts, and a file from a tool or keyboard that cannot write umlauts still maps its columns.
 */
export function headerKey(name: string): string {
  return normalizeText(name, 'NFC').trim().toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue');
}

/** Does any of `names` (the accepted header spellings) appear among the folded `headers`? */
export function hasColumn(headers: Iterable<string>, names: readonly string[]): boolean {
  const have = new Set(headers);
  return names.some((n) => have.has(headerKey(n)));
}

/** Parse CSV text (semicolon by default; a comma or tab file is detected). Headers are folded by `headerKey`. */
export function parseCsvText(text: string): { headers: string[]; rows: CsvRow[] } | null {
  const bytes = new TextEncoder().encode(text);
  const parsed = parseGenericCsv(bytes);
  if (isParseFailure(parsed)) return null;
  const headers = parsed.headers.map(headerKey);
  const rows = parsed.rows.map((r, i) => {
    const cells: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) cells[headerKey(k)] = String(v ?? '').trim();
    return { line: i + 1, cells };
  });
  return { headers, rows };
}

/** The first non-empty cell under any of `names` (the accepted header spellings, de and en). */
export function cell(row: CsvRow, names: readonly string[]): string {
  for (const n of names) {
    const v = row.cells[headerKey(n)];
    if (v !== undefined && v !== '') return v;
  }
  return '';
}

/** A money amount in the Swiss notation (`1'234,50`, `1234.50`, `12`) as integer Rappen, or null. */
export function parseMoneyRappen(text: string): number | null {
  const t = text.replace(/['’\s]/g, '');
  if (!/^\d+([.,]\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.replace(',', '.').split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/** A whole quantity (`12`), or null. */
export function parseWhole(text: string): number | null {
  const t = text.replace(/['’\s]/g, '');
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** A day as `TT.MM.JJJJ` or `JJJJ-MM-TT`, returned ISO, or null when it is not a real calendar day. */
export function parseDay(text: string): string | null {
  let iso: string | null = null;
  const ch = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  if (ch !== null) iso = `${ch[3]}-${ch[2]!.padStart(2, '0')}-${ch[1]!.padStart(2, '0')}`;
  else if (/^\d{4}-\d{2}-\d{2}/.test(text)) iso = text.slice(0, 10);
  if (iso === null) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** Rappen as `1234,50` (the Swiss CSV notation the import reads back). */
export function formatRappen(rappen: number): string {
  const sign = rappen < 0 ? '-' : '';
  const abs = Math.abs(rappen);
  return `${sign}${Math.trunc(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
}

/** A semicolon CSV with a header row, every cell made formula-safe. */
export function buildCsv(header: readonly string[], rows: readonly (readonly (string | number | null)[])[]): string {
  const line = (cells: readonly (string | number | null)[]) => cells.map((c) => csvCell(c === null ? '' : String(c))).join(';');
  return [line(header), ...rows.map(line)].join('\r\n') + '\r\n';
}

/** The content hash that identifies an import file (line endings normalised, so a re-saved file is the same file). */
export function fileHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim()).digest('hex');
}

/** The ledger row of an already applied file, or undefined. */
export function priorImport(ctx: WorkspaceContext, kind: ImportKind, sha: string): { id: string; result_json: string; created_at: string } | undefined {
  return ctx.store.db
    .prepare('SELECT id, result_json, created_at FROM purchasing_import WHERE workspace_id = ? AND kind = ? AND file_sha256 = ?')
    .get(ctx.workspaceId, kind, sha) as { id: string; result_json: string; created_at: string } | undefined;
}

/** Record an applied file in the ledger (inside the caller's transaction). */
export function recordImport(ctx: WorkspaceContext, kind: ImportKind, sha: string, result: unknown): string {
  const id = ctx.ids.next('purimp');
  ctx.store.db
    .prepare('INSERT INTO purchasing_import (id, workspace_id, kind, file_sha256, result_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, kind, sha, JSON.stringify(result), ctx.actor ?? null, ctx.clock.now());
  return id;
}

/** A supplier by id, else by its exact name (case-insensitive), in THIS workspace. */
export function findSupplier(ctx: WorkspaceContext, ref: string): string | null {
  if (ref === '') return null;
  const byId = ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ref) as { id: string } | undefined;
  if (byId !== undefined) return byId.id;
  const byName = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND lower(name) = lower(?) ORDER BY id')
    .all(ctx.workspaceId, ref) as { id: string }[];
  return byName.length === 1 ? (byName[0] as { id: string }).id : null;
}

/** An item by id, else by its SKU, else by its exact name (case-insensitive, unique), in THIS workspace. */
export function findItem(ctx: WorkspaceContext, ref: string): string | null {
  if (ref === '') return null;
  const db = ctx.store.db;
  const byId = db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ref) as { id: string } | undefined;
  if (byId !== undefined) return byId.id;
  const bySku = db.prepare('SELECT id FROM item WHERE workspace_id = ? AND item_sku = ? ORDER BY id').all(ctx.workspaceId, ref) as { id: string }[];
  if (bySku.length === 1) return (bySku[0] as { id: string }).id;
  const byName = db.prepare('SELECT id FROM item WHERE workspace_id = ? AND lower(name) = lower(?) ORDER BY id').all(ctx.workspaceId, ref) as { id: string }[];
  return byName.length === 1 ? (byName[0] as { id: string }).id : null;
}
