/**
 * P00 (D229) §4.2, THE CHANNEL-NEUTRAL SHOP ITEM. `readShopSource` gathers what the core already holds about one
 * item (the item and its variant items, the price in force on the push day, A05's tax on it, the module's own
 * rows); `toShopItem` turns that into the `ShopItem` every adapter reads, and is PURE.
 *
 * THE MONEY RULE (spec §6b Fixed: "no VAT of its own"). The gross price of a variant is `price_resolve` (or the
 * price list `shop.price.source` names, through D00's own read) plus A05 `computeLineTax` on the item's VAT code
 * at the push day. Nothing here multiplies a rate or rounds: `computeLineTax` is the one path (A06), and its
 * `grossMinor` is the figure. When the person set an intended shop price that the gross does not equal, both
 * figures are kept (`grossDiffers`), never rounded away.
 *
 * The module writes no core column and imports nothing that posts.
 */

import type { WorkspaceContext } from '../context.js';
import { getItem, itemPriceOn, priceListPriceAt } from '../sales/index.js';
import { computeLineTax } from '../vat/index.js';
import { vatRatesOn } from '../vat/rateEras.js';
import { bearsNoVat } from '../vat/saldoGenerations.js';
import type { ShopLanguage, ShopMediaRole, ShopVatClass } from './enums.js';
import type { PriceSource } from './settings.js';
import { readShopItemRow, readShopMedia, readShopTexts } from './store.js';

export interface ShopVariant {
  readonly itemId: string;
  readonly sku: string | null;
  /** The value of the one option ("Variante"), the variant item's own name; `Default Title` for a single variant. */
  readonly optionValue: string;
  readonly netMinor: number;
  readonly grossMinor: number;
  readonly currency: string;
  readonly taxCode: string | null;
  readonly rateBp: number;
  readonly vatClass: ShopVatClass;
}

export interface ShopMedia {
  readonly storedFileId: string;
  readonly role: ShopMediaRole;
  readonly position: number;
  readonly alt: Partial<Record<ShopLanguage, string>>;
  readonly mime: string;
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ShopText {
  readonly seoTitle: string | null;
  readonly seoText: string | null;
  readonly body: string | null;
}

export interface ShopItem {
  readonly itemId: string;
  readonly handle: string;
  readonly title: string;
  readonly archived: boolean;
  readonly category: string | null;
  readonly listedOn: readonly string[];
  readonly primaryLang: ShopLanguage;
  readonly texts: Partial<Record<ShopLanguage, ShopText>>;
  readonly media: readonly ShopMedia[];
  /** One for an item without variant items (`Default Title`), else one per active variant item. */
  readonly variants: readonly ShopVariant[];
  /** Whether the variants come from variant items (then the product carries the option `Variante`). */
  readonly hasVariantItems: boolean;
  /** The product's rate class: the first variant's (variant items of one product share their parent's code). */
  readonly vatClass: ShopVatClass;
  readonly intendedGrossMinor: number | null;
  /** True when an intended shop price is set and the single variant's gross differs from it. */
  readonly grossDiffers: boolean;
}

/** What one core variant read gave: the price and its tax, or why there is none. */
export type VariantSource =
  | { ok: true; itemId: string; name: string; sku: string | null; netMinor: number; grossMinor: number; currency: string; taxCode: string | null; rateBp: number; vatClass: ShopVatClass }
  | { ok: false; itemId: string; reason: string };

export interface ShopSource {
  readonly itemId: string;
  readonly name: string;
  readonly archived: boolean;
  readonly shopRow: { handle: string | null; listedOn: string[]; category: string | null; intendedGrossMinor: number | null } | null;
  readonly texts: Partial<Record<ShopLanguage, ShopText>>;
  readonly media: ShopMedia[];
  readonly languages: ShopLanguage[];
  /** The item itself when it has no variant items, else each active variant item, in name order. */
  readonly variants: VariantSource[];
  readonly hasVariantItems: boolean;
}

/** The rate class of an effective rate on a day, read off A05's era table (never a constant). */
export function vatClassOf(rateBp: number, day: string): ShopVatClass {
  if (rateBp === 0) return 'zero';
  const era = vatRatesOn(day);
  if (era !== null && rateBp === era.reducedBp) return 'reduced';
  if (era !== null && rateBp === era.accommodationBp) return 'accommodation';
  return 'normal';
}

/** A URL handle from a name: lower case, a-z 0-9 and single hyphens (umlauts folded the Swiss way). */
export function handleOf(name: string): string {
  const folded = name
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '');
  const slug = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug.slice(0, 120) : 'artikel';
}

interface CoreItem {
  id: string;
  name: string;
  defaultTaxCode: string | null;
  archived: boolean;
  sku: string | null;
  currency: string;
}

function coreItem(ctx: WorkspaceContext, itemId: string): CoreItem | null {
  const r = getItem(ctx, { itemId });
  if (!r.ok) return null;
  const i = (r as unknown as { item: CoreItem }).item;
  return i;
}

/** The net price in force on `day`: `price_resolve` for `base`, the named list's latest row for `price_list`. */
function netPriceOf(ctx: WorkspaceContext, itemId: string, day: string, source: PriceSource): { netMinor: number; currency: string } | { reason: string } {
  if (source.kind === 'price_list') {
    // Critic R2 m3: a list the setting names that is gone is named, never silently replaced by the base price.
    const exists = ctx.store.db.prepare('SELECT 1 AS hit FROM price_list WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, source.priceListId);
    if (exists === undefined) return { reason: 'price_list_missing' };
    // Critic F3: the engine's own reader (the effectiveIn rule), never a sort of our own.
    const hit = priceListPriceAt(ctx, source.priceListId, itemId, day);
    if (hit !== undefined) return { netMinor: hit.priceMinor, currency: hit.currency };
    // An item the list does not carry falls through to its base price, as price_resolve does for a scope.
  }
  const resolved = itemPriceOn(ctx, itemId, day);
  if (!resolved.ok) return { reason: resolved.error };
  const r = resolved as unknown as { priceMinor: number; currency: string };
  return { netMinor: r.priceMinor, currency: r.currency };
}

/** One sellable unit's price and tax on `day`, or why there is none. */
export function variantSourceOf(ctx: WorkspaceContext, item: CoreItem, day: string, source: PriceSource): VariantSource {
  const net = netPriceOf(ctx, item.id, day, source);
  if ('reason' in net) return { ok: false, itemId: item.id, reason: net.reason };
  // What is sold on a day without VAT duty bears none, whatever code the article carries (MWSTG Art. 27 Abs. 1).
  const priced = (code: string | null) => computeLineTax(ctx, { amountMinor: net.netMinor, amountIsGross: false, taxCode: code, supplyDate: day });
  const plain = priced(item.defaultTaxCode);
  const free = plain.ok && plain.rateBp !== 0 && bearsNoVat(ctx, day);
  const taxCode = free ? 'none' : item.defaultTaxCode;
  const taxed = free ? priced(taxCode) : plain;
  if (!taxed.ok) return { ok: false, itemId: item.id, reason: taxed.error };
  const t = taxed as unknown as { netMinor: number; grossMinor: number; rateBp: number; kind: string };
  return {
    ok: true,
    itemId: item.id,
    name: item.name,
    sku: item.sku,
    netMinor: t.netMinor,
    grossMinor: t.grossMinor,
    currency: net.currency,
    taxCode,
    rateBp: t.rateBp,
    vatClass: vatClassOf(t.rateBp, day),
  };
}

/** Everything the core and the module hold about one item, read for `day` (an ISO day). Null: no such item. */
export function readShopSource(ctx: WorkspaceContext, itemId: string, day: string, opts: { priceSource: PriceSource; languages: ShopLanguage[] }): ShopSource | null {
  const item = coreItem(ctx, itemId);
  if (item === null) return null;
  const childIds = ctx.store.db
    .prepare('SELECT id FROM item WHERE workspace_id = ? AND variant_of_id = ? AND archived = 0 ORDER BY name, id')
    .all(ctx.workspaceId, itemId) as { id: string }[];
  const children = childIds.map((c) => coreItem(ctx, c.id)).filter((c): c is CoreItem => c !== null);
  const sellable = children.length > 0 ? children : [item];
  // An archived item is not priced: price_resolve refuses a dead SKU, and an archive push sends no price.
  const variants = item.archived ? [] : sellable.map((v) => variantSourceOf(ctx, v, day, opts.priceSource));
  const row = readShopItemRow(ctx, itemId);
  return {
    itemId,
    name: item.name,
    archived: item.archived,
    shopRow: row === null ? null : { handle: row.handle, listedOn: row.listedOn, category: row.category, intendedGrossMinor: row.intendedGrossMinor },
    texts: readShopTexts(ctx, itemId),
    media: readShopMedia(ctx, itemId),
    languages: opts.languages,
    variants,
    hasVariantItems: children.length > 0,
  };
}

/** Why an item cannot be pushed, or null. */
export function unpushableReason(source: ShopSource): string | null {
  if (source.archived) return null;
  const bad = source.variants.find((v) => !v.ok);
  return bad !== undefined && !bad.ok ? bad.reason : null;
}

/** The channel-neutral item, PURE. Call only when `unpushableReason` is null. */
export function toShopItem(source: ShopSource): ShopItem {
  const primaryLang = source.languages[0] ?? 'de';
  const variants: ShopVariant[] = source.variants
    .filter((v): v is Extract<VariantSource, { ok: true }> => v.ok)
    .map((v) => ({
      itemId: v.itemId,
      sku: v.sku,
      optionValue: source.hasVariantItems ? v.name : 'Default Title',
      netMinor: v.netMinor,
      grossMinor: v.grossMinor,
      currency: v.currency,
      taxCode: v.taxCode,
      rateBp: v.rateBp,
      vatClass: v.vatClass,
    }));
  const intended = source.shopRow?.intendedGrossMinor ?? null;
  const single = variants.length === 1 ? variants[0] : undefined;
  const texts: Partial<Record<ShopLanguage, ShopText>> = {};
  for (const lang of source.languages) {
    const t = source.texts[lang];
    if (t !== undefined) texts[lang] = t;
  }
  return {
    itemId: source.itemId,
    handle: source.shopRow?.handle ?? handleOf(source.name),
    title: source.name,
    archived: source.archived,
    category: source.shopRow?.category ?? null,
    listedOn: source.shopRow?.listedOn ?? [],
    primaryLang,
    texts,
    media: [...source.media].sort((a, b) => a.position - b.position || (a.storedFileId < b.storedFileId ? -1 : 1)),
    variants,
    hasVariantItems: source.hasVariantItems,
    vatClass: variants[0]?.vatClass ?? 'normal',
    intendedGrossMinor: intended,
    grossDiffers: intended !== null && single !== undefined && single.grossMinor !== intended,
  };
}
