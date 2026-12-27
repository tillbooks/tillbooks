/**
 * D240 US-E02.8 (sp-cat-list, sp-cat-account, sp-cat-default-tax, sp-cat-swiss-seed, sp-cat-require,
 * sp-cat-cap, sp-km-rate, sp-km-dated, sp-km-no-vat, sp-pd-meal-flat, sp-acct-commute, sp-acct-homeoffice,
 * sp-use-lohnausweis): the expense category is MASTER DATA, one list per workspace carrying the account, the
 * default VAT code, the unit (an amount, kilometres, a meal flat), the unit price, a cap, what a line needs,
 * and the Lohnausweis class.
 *
 * WHICH LIST A BOOK SEES (e6). A book created from this build is born with the Swiss list (`seedExpenseCategories`,
 * called by `createWorkspace`). A book that existed before keeps the five built-in categories of `enums.ts`
 * (no row is written for it) until a person edits the list, which first writes the five as rows so nothing a
 * book already uses moves (U3). The five ids stay resolvable FOREVER (U2): a line or an agent naming `travel`
 * in a Swiss-seeded book still books on 6200, so no stored id ever stops working.
 *
 * NOTHING HERE CHANGES A POSTED LINE: a line copies the account, code and class when it is written (the
 * snapshot `sp-use-snap-account` relies on), and a category edited later moves only new lines.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { EXPENSE_CATEGORIES } from './enums.js';

export const CATEGORY_UNITS = ['amount', 'km', 'meal'] as const;
export type CategoryUnit = (typeof CATEGORY_UNITS)[number];
/** The Lohnausweis classes a line can fall in (ESTV Wegleitung zum Lohnausweis, Ziffer 13; `salary` = Ziffer 1/2). */
export const LOHNAUSWEIS_CLASSES = ['13.1.1', '13.1.2', '13.2', 'salary'] as const;
/** What a category's maximum counts: each line for itself, or one person's lines of the category on one day. */
export const CAP_PER = ['line', 'day'] as const;
export type CapPer = (typeof CAP_PER)[number];
export const CATEGORY_REQUIREMENTS = ['text', 'guests', 'receipt'] as const;

export interface CategoryDef {
  id: string;
  label: string;
  accountNumber: string;
  defaultTaxCode: string | null;
  unit: CategoryUnit;
  unitPriceMinor: number | null;
  capMinor: number | null;
  /** What `capMinor` counts: one line, or one person's lines of this kind on one day. */
  capPer: CapPer;
  requires: string[];
  lohnausweisClass: string;
  archived: boolean;
  builtin: boolean;
}

/** CHF 0.75 per km: the SSK model Spesenreglement and the ESTV Wegleitung zum Lohnausweis (research, e9). */
export const DEFAULT_KM_RATE_MINOR = 75;

/** The Swiss starter list of a new book (e6). Accounts by kind of cost as today (e8). */
export const SWISS_CATEGORY_SEED: readonly Omit<CategoryDef, 'archived' | 'builtin' | 'capPer'>[] = [
  { id: 'public_transport', label: 'öV', accountNumber: '6200', defaultTaxCode: 'VST-I', unit: 'amount', unitPriceMinor: null, capMinor: null, requires: [], lohnausweisClass: '13.1.1' },
  { id: 'car_km', label: 'Auto km', accountNumber: '6200', defaultTaxCode: null, unit: 'km', unitPriceMinor: DEFAULT_KM_RATE_MINOR, capMinor: null, requires: ['text'], lohnausweisClass: '13.1.1' },
  { id: 'meals', label: 'Verpflegung', accountNumber: '6700', defaultTaxCode: 'VST-I', unit: 'amount', unitPriceMinor: null, capMinor: null, requires: [], lohnausweisClass: '13.1.1' },
  { id: 'lodging', label: 'Übernachtung', accountNumber: '6700', defaultTaxCode: 'VST-I38', unit: 'amount', unitPriceMinor: null, capMinor: null, requires: [], lohnausweisClass: '13.1.1' },
  { id: 'client_invitation', label: 'Kundeneinladung', accountNumber: '6700', defaultTaxCode: 'VST-I', unit: 'amount', unitPriceMinor: null, capMinor: null, requires: ['guests'], lohnausweisClass: '13.1.1' },
  { id: 'small_expenses', label: 'Kleinspesen', accountNumber: '6500', defaultTaxCode: 'VST-I', unit: 'amount', unitPriceMinor: null, capMinor: null, requires: [], lohnausweisClass: '13.1.1' },
  { id: 'home_office', label: 'Homeoffice', accountNumber: '6500', defaultTaxCode: null, unit: 'amount', unitPriceMinor: null, capMinor: null, requires: [], lohnausweisClass: '13.1.2' },
];

const LEGACY_LABELS: Readonly<Record<string, string>> = {
  travel: 'Reise',
  meals: 'Verpflegung',
  supplies: 'Büromaterial',
  it: 'Informatik',
  other: 'Übriges',
};

/** The ids TILL gives its own categories, the same in every company. */
export const SHIPPED_CATEGORY_IDS: ReadonlySet<string> = new Set([...SWISS_CATEGORY_SEED.map((c) => c.id), ...EXPENSE_CATEGORIES.map((c) => c.category)]);

/** The old kinds that are no travel, meal or night: 13.1.2, «other effective expenses». */
export const NEVER_TRAVEL_KINDS: ReadonlySet<string> = new Set(['supplies', 'it', 'other']);

function legacy(): CategoryDef[] {
  return EXPENSE_CATEGORIES.map((c, i) => ({
    id: c.category,
    label: LEGACY_LABELS[c.category] ?? c.category,
    accountNumber: c.accountNumber,
    defaultTaxCode: c.defaultTaxCode,
    unit: 'amount' as CategoryUnit,
    unitPriceMinor: null,
    capMinor: null,
    capPer: 'line' as CapPer,
    requires: [],
    lohnausweisClass: NEVER_TRAVEL_KINDS.has(c.category) ? '13.1.2' : '13.1.1',
    archived: false,
    builtin: true,
    ...{ sort: i },
  }));
}

interface CategoryRow {
  id: string;
  label: string;
  account_number: string;
  default_tax_code: string | null;
  unit: string;
  unit_price_minor: number | null;
  cap_minor: number | null;
  cap_per: string;
  requires: string | null;
  lohnausweis_class: string;
  archived: number;
}

function fromRow(r: CategoryRow): CategoryDef {
  return {
    id: r.id,
    label: r.label,
    accountNumber: r.account_number,
    defaultTaxCode: r.default_tax_code,
    unit: ((CATEGORY_UNITS as readonly string[]).includes(r.unit) ? r.unit : 'amount') as CategoryUnit,
    unitPriceMinor: r.unit_price_minor,
    capMinor: r.cap_minor,
    capPer: r.cap_per === 'day' ? 'day' : 'line',
    requires: (r.requires ?? '').split(',').map((x) => x.trim()).filter((x) => x !== ''),
    lohnausweisClass: r.lohnausweis_class,
    archived: r.archived === 1,
    builtin: false,
  };
}

function rows(ctx: WorkspaceContext): CategoryRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM expense_category WHERE workspace_id = ? ORDER BY sort, id')
    .all(ctx.workspaceId) as CategoryRow[];
}

/** The list a person sees: the stored rows, else the five built-ins of a book from before D240. */
export function categoriesOf(ctx: WorkspaceContext, includeArchived = false): CategoryDef[] {
  const stored = rows(ctx);
  const list = stored.length > 0 ? stored.map(fromRow) : legacy();
  return includeArchived ? list : list.filter((c) => !c.archived);
}

/** One category by id: a stored row first, else a built-in id (resolvable forever, U2). */
export function resolveCategory(ctx: WorkspaceContext, id: unknown): CategoryDef | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  const row = ctx.store.db.prepare('SELECT * FROM expense_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as CategoryRow | undefined;
  if (row !== undefined) return fromRow(row);
  return legacy().find((c) => c.id === id);
}

function insert(ctx: WorkspaceContext, c: Omit<CategoryDef, 'archived' | 'builtin' | 'capPer'> & { archived?: boolean; capPer?: CapPer }, sort: number, now: string): void {
  ctx.store.db
    .prepare(
      `INSERT INTO expense_category (id, workspace_id, label, account_number, default_tax_code, unit, unit_price_minor, cap_minor, cap_per, requires, lohnausweis_class, archived, sort, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(c.id, ctx.workspaceId, c.label, c.accountNumber, c.defaultTaxCode, c.unit, c.unitPriceMinor, c.capMinor, c.capPer ?? 'line', c.requires.join(',') || null, c.lohnausweisClass, c.archived === true ? 1 : 0, sort, now, now);
}

/** The Swiss list for a NEW book (called once by `createWorkspace`; a second call writes nothing). */
export function seedExpenseCategories(ctx: WorkspaceContext): void {
  if (rows(ctx).length > 0) return;
  const now = ctx.clock.now();
  SWISS_CATEGORY_SEED.forEach((c, i) => insert(ctx, c, i, now));
}

export interface CategoryUpsertInput {
  category: {
    id: string;
    label?: string;
    accountNumber?: string;
    defaultTaxCode?: string | null;
    unit?: string;
    unitPriceMinor?: number | null;
    capMinor?: number | null;
    capPer?: string;
    requires?: string[];
    lohnausweisClass?: string;
    archived?: boolean;
  };
  idempotencyKey: string;
}

const ID_SHAPE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * Add, rename, re-account, switch off (archive) or switch on a category. `hr.manage`. The account must be an
 * expense or asset account of this book; the default code an input-side code; a `km` or `meal` category
 * carries a unit price and never a VAT code (sp-km-no-vat: a kilometre allowance holds no Vorsteuer).
 */
export function upsertCategory(ctx: WorkspaceContext, input: CategoryUpsertInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  const c = input.category;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  if (c === undefined || typeof c.id !== 'string' || !ID_SHAPE.test(c.id)) return err('invalid_input', { field: 'category.id', expected: 'lower case letters, digits and _' });
  const existing = resolveCategory(ctx, c.id);
  const next = {
    id: c.id,
    label: (c.label ?? existing?.label ?? '').trim(),
    accountNumber: (c.accountNumber ?? existing?.accountNumber ?? '').trim(),
    defaultTaxCode: c.defaultTaxCode !== undefined ? c.defaultTaxCode : (existing?.defaultTaxCode ?? null),
    unit: (c.unit ?? existing?.unit ?? 'amount') as CategoryUnit,
    unitPriceMinor: c.unitPriceMinor !== undefined ? c.unitPriceMinor : (existing?.unitPriceMinor ?? null),
    capMinor: c.capMinor !== undefined ? c.capMinor : (existing?.capMinor ?? null),
    capPer: (c.capPer ?? existing?.capPer ?? 'line') as CapPer,
    requires: c.requires ?? existing?.requires ?? [],
    lohnausweisClass: c.lohnausweisClass ?? existing?.lohnausweisClass ?? '13.1.1',
    archived: c.archived ?? existing?.archived ?? false,
  };
  if (next.label === '') return err('invalid_input', { field: 'category.label' });
  if (!(CATEGORY_UNITS as readonly string[]).includes(next.unit)) return err('invalid_input', { field: 'category.unit', allowed: [...CATEGORY_UNITS] });
  if (!(LOHNAUSWEIS_CLASSES as readonly string[]).includes(next.lohnausweisClass)) return err('invalid_input', { field: 'category.lohnausweisClass', allowed: [...LOHNAUSWEIS_CLASSES] });
  if (next.requires.some((r) => !(CATEGORY_REQUIREMENTS as readonly string[]).includes(r))) return err('invalid_input', { field: 'category.requires', allowed: [...CATEGORY_REQUIREMENTS] });
  if (next.unit !== 'amount') {
    if (!Number.isSafeInteger(next.unitPriceMinor) || (next.unitPriceMinor as number) <= 0) return err('invalid_input', { field: 'category.unitPriceMinor', reason: 'a km or meal category needs a unit price' });
    if (next.defaultTaxCode !== null) return err('invalid_input', { field: 'category.defaultTaxCode', reason: 'a km or meal allowance carries no input VAT' });
  }
  if (next.capMinor !== null && (!Number.isSafeInteger(next.capMinor) || next.capMinor <= 0)) return err('invalid_input', { field: 'category.capMinor' });
  if (!(CAP_PER as readonly string[]).includes(next.capPer)) return err('invalid_input', { field: 'category.capPer', allowed: [...CAP_PER] });
  const acc = ctx.store.db.prepare('SELECT type, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, next.accountNumber) as { type: string; archived: number } | undefined;
  if (acc === undefined || acc.archived === 1 || (acc.type !== 'expense' && acc.type !== 'asset')) return err('needs_account', { field: 'category.accountNumber', number: next.accountNumber });
  if (next.defaultTaxCode !== null) {
    const code = ctx.store.db.prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, next.defaultTaxCode) as { kind: string } | undefined;
    if (code !== undefined && code.kind !== 'input') return err('needs_input_tax_code', { field: 'category.defaultTaxCode', taxCode: next.defaultTaxCode, kind: code.kind });
  }
  const scopedKey = JSON.stringify(['expense_category_upsert', input.idempotencyKey]);
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_category_upsert', () => {
    const now = ctx.clock.now();
    // A book from before D240 has no row: its five built-ins become rows first, so nothing it uses moves.
    if (rows(ctx).length === 0) legacy().forEach((l, i) => insert(ctx, l, i, now));
    const stored = ctx.store.db.prepare('SELECT id FROM expense_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, next.id);
    if (stored === undefined) {
      const sort = (ctx.store.db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM expense_category WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number }).n;
      insert(ctx, next, sort, now);
    } else {
      ctx.store.db
        .prepare(
          `UPDATE expense_category SET label = ?, account_number = ?, default_tax_code = ?, unit = ?, unit_price_minor = ?, cap_minor = ?, cap_per = ?, requires = ?, lohnausweis_class = ?, archived = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(next.label, next.accountNumber, next.defaultTaxCode, next.unit, next.unitPriceMinor, next.capMinor, next.capPer, next.requires.join(',') || null, next.lohnausweisClass, next.archived ? 1 : 0, now, ctx.workspaceId, next.id);
    }
    ctx.audit.record({ entityKind: 'expense_category', entityId: next.id, action: stored === undefined ? 'create' : 'update', actor: ctx.actor, at: now });
    return ok({ category: resolveCategory(ctx, next.id) });
  });
}

export function listCategories(ctx: WorkspaceContext, input: { includeArchived?: boolean }): Result {
  return ok({ categories: categoriesOf(ctx, input.includeArchived === true), kmRateMinor: DEFAULT_KM_RATE_MINOR });
}
