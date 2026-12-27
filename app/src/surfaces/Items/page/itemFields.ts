/**
 * EVERY FIELD OF AN ITEM, ONCE: its name, what it shows, and how it is changed. The card, the tabs, «Stammdaten» and the drawer «Felder»
 * draw from this one list. The ids are those of the field registry of slice F1 (`itemFieldRegistry.ts`), so what a person pinned
 * stays when it lands; `own.*` are the ones it has no name for yet.
 */
import type { SelectOption } from '../../../components/Select';
import { formatDate, formatMoney, type TParams } from '../../../i18n';
import { bookDayOf } from '../../../lib/bookDay';
import { BLOCK_LEVELS, CURRENCIES, isIncomeAccount, ITEM_KINDS, ITEM_STATUSES, ITEM_STOCK_TYPES, ITEM_UNITS, minorToInput, parseAmountToMinor, parseWholeQty, type Account, type Category, type Item, type VatCode } from '../model';
import type { TabId } from './catalogue';
import type { Edit, Typed } from './InPlace';
import type { Figures } from './figures/useFigures';
import { sharesOn } from './figures/words';

/** What `update_item` takes, field by field. */
export type ItemPatch = Partial<{
  name: string;
  sku: string | null;
  kind: string | null;
  categoryId: string | null;
  description: string | null;
  note: string | null;
  status: string;
  unit: string | null;
  defaultUnitPriceMinor: number;
  currency: string;
  defaultTaxCode: string | null;
  revenueAccountId: string | null;
  costPriceMinor: number | null;
  reorderPointQty: number | null;
  stockType: string;
  isSold: boolean;
  isPurchased: boolean;
  saleBlock: string;
  saleBlockReason: string | null;
}>;

export interface FurtherUnit {
  unit: string;
  num: number;
  den: number;
  gtin: string | null;
}

/** What a field may look at. */
export interface FieldRoom {
  t: (key: string, params?: TParams) => string;
  item: Item;
  parent?: Item;
  baseCurrency: string;
  categories: readonly Category[];
  vatCodes: readonly VatCode[];
  accounts: readonly Account[];
  /** The item's further units, while the company keeps several; null while it does not, or it is not known yet. */
  units: readonly FurtherUnit[] | null;
  mainSupplier: string;
  /** The number a new item gets while its field stays empty (US-D00.71); '' when it gets none. */
  nextNumber: string;
  /** The unit the list price is for, and the engine's price and cost of one main unit today, as the box «Preise» shows them. */
  figures: Figures;
  /** The fields whose value is not known: still read, or the read failed. */
  unsure: Readonly<Record<string, 'wait' | 'failed'>>;
  /** Its own bin per warehouse, while the company keeps values per warehouse. */
  bins: string | null;
  /** `items.margin_view`: margin, markup or both. */
  marginView: string;
  seesCosts: boolean;
}

export type GroupId = 'names' | 'texts' | 'sorting' | 'units' | 'trade' | 'buying' | 'stock';
export const GROUPS: readonly GroupId[] = ['names', 'texts', 'sorting', 'units', 'trade', 'buying', 'stock'];

export interface ItemField {
  id: string;
  group: GroupId;
  /** The group and the field of the company's form (G23): hidden and required go by it. */
  form?: readonly [group: string, field: string];
  /** It shows what goods cost. */
  cost?: true;
  /** Whether this item, in this book, has it at all. */
  has?: (r: FieldRoom) => boolean;
  value: (r: FieldRoom) => string;
  edit?: (r: FieldRoom) => Edit<ItemPatch>;
  /** Worked out elsewhere: a click opens that tab. */
  door?: TabId;
}

export const quantity = (n: number): string => String(n).replace('-', '−').replace(/\B(?=(\d{3})+(?!\d))/g, "'");

const kept = (r: FieldRoom): boolean => r.item.stockType === 'stocked' || (r.item.stockType === undefined && r.item.trackStock === true);
const isWare = (r: FieldRoom): boolean => r.item.kind !== 'service';

export function unitWord(t: FieldRoom['t'], unit: string | null | undefined): string {
  if (unit === undefined || unit === null || unit === '') return '';
  // A unit written before the list existed keeps its own word.
  return (ITEM_UNITS as readonly string[]).includes(unit) ? t(`item.unit.${unit}`) : unit;
}
/** The unit written out, where it stands alone: «Meter», not «m». */
function unitName(t: FieldRoom['t'], unit: string | null | undefined): string {
  return typeof unit === 'string' && (ITEM_UNITS as readonly string[]).includes(unit) ? t(`itemPage.unit.${unit}`) : unitWord(t, unit);
}
/** «1.50 je m», or the amount alone for an item without a unit. */
export const per = (t: FieldRoom['t'], amount: string, unit: string | null | undefined): string => (unitWord(t, unit) === '' ? amount : t('itemPage.per', { amount, unit: unitWord(t, unit) }));

const currencyOf = (r: FieldRoom): string => r.item.currency ?? r.baseCurrency;
/** A cost is in the company's currency, whatever the item is sold in (US-D00.49). */
const costCurrencyOf = (r: FieldRoom): string => r.baseCurrency;
/** A draft that never got a price says so by a dash, not by 0.00. The one rule for it: the page «Preise» asks it too. */
export const hasPrice = (item: Pick<Item, 'defaultUnitPriceMinor' | 'status'>): boolean => item.defaultUnitPriceMinor !== 0 || item.status !== 'draft';
const priced = (r: FieldRoom): boolean => hasPrice(r.item);

const text = (start: string | null | undefined, read: (typed: string) => Typed<ItemPatch>, more: { long?: boolean; numeric?: boolean; max?: number; placeholder?: string } = {}): Edit<ItemPatch> => {
  const { long, ...rest } = more;
  return { kind: long === true ? 'long' : 'text', start: start ?? '', read, ...rest };
};
const choice = (start: string, options: SelectOption[], read: (value: string) => ItemPatch): Edit<ItemPatch> => ({ kind: 'choice', start, options, read: (value) => ({ patch: read(value) }) });
const orNone = (typed: string): string | null => (typed.trim() === '' ? null : typed.trim());
const yesNo = (t: FieldRoom['t'], on: boolean): string => t(on ? 'itemPage.yes' : 'itemPage.no');
const yesNoChoice = (t: FieldRoom['t'], on: boolean, read: (on: boolean) => ItemPatch): Edit<ItemPatch> => choice(on ? 'yes' : 'no', [{ value: 'yes', label: t('itemPage.yes') }, { value: 'no', label: t('itemPage.no') }], (v) => read(v === 'yes'));

const SALE_KINDS = new Set(['output', 'zero', 'exempt']);

function marginOf(r: FieldRoom): string {
  // A new item has only what is typed. A stored one has the engine's answers: its price may be per Bund or the sum of a set, and its goods have a cost of their own.
  const isNew = r.item.id === '';
  const price = isNew ? (priced(r) ? { minor: r.item.defaultUnitPriceMinor, currency: currencyOf(r) } : null) : r.figures.unitPrice.at === 'ok' ? r.figures.unitPrice.value : null;
  const typed = r.item.costPriceMinor ?? null;
  const cost = !isNew ? (r.figures.cost.at === 'ok' ? r.figures.cost.value : null) : typed === null ? null : { minor: typed, currency: costCurrencyOf(r) };
  const all = sharesOn(price, cost, r.marginView).filter((x) => x.text !== '–');
  return all.map(({ share, text }) => (share === 'markup' && r.marginView !== 'markup' ? r.t('itemPage.markup', { pct: text }) : text)).join(', ');
}

/** «8.1 %» where the rate alone says which code it is, else the code's own words. */
function vatOf(r: FieldRoom): string {
  const code = r.vatCodes.find((c) => c.code === r.item.defaultTaxCode);
  if (code === undefined) return r.item.defaultTaxCode ?? '';
  const alone = code.kind === 'output' && typeof code.rateBp === 'number' && r.vatCodes.filter((c) => c.kind === 'output' && c.rateBp === code.rateBp).length === 1;
  return alone ? `${(code.rateBp! / 100).toFixed(1)} %` : code.label;
}

export const FIELDS: readonly ItemField[] = [
  // --- Name und Nummern
  {
    id: 'base.name',
    group: 'names',
    form: ['basics', 'name'],
    value: (r) => r.item.name,
    edit: (r) => text(r.item.name, (typed) => (typed.trim() === '' ? { error: r.t('item.nameRequired') } : { patch: { name: typed.trim() } }), { max: 200 }),
  },
  { id: 'base.number', group: 'names', form: ['basics', 'sku'], value: (r) => r.item.sku ?? '', edit: (r) => text(r.item.sku, (typed) => ({ patch: { sku: orNone(typed) } })) },
  {
    id: 'pack.gtin',
    group: 'names',
    has: (r) => r.units !== null,
    value: (r) => (r.units ?? []).flatMap((u) => (u.gtin === null ? [] : `${u.gtin} (${unitWord(r.t, u.unit)})`)).join(', '),
  },
  // --- Texte
  { id: 'base.sales_text', group: 'texts', form: ['texts', 'description'], value: (r) => r.item.description ?? '', edit: (r) => text(r.item.description, (typed) => ({ patch: { description: orNone(typed) } }), { long: true, max: 4000 }) },
  { id: 'base.note', group: 'texts', form: ['note', 'note'], value: (r) => r.item.note ?? '', edit: (r) => text(r.item.note, (typed) => ({ patch: { note: orNone(typed) } }), { long: true, max: 4000 }) },
  // --- Einordnung
  {
    id: 'base.type',
    group: 'sorting',
    form: ['basics', 'kind'],
    value: (r) => (r.item.kind === null || r.item.kind === undefined ? '' : r.t(`itemPage.kind.${r.item.kind}`)),
    // A service keeps no stock: the change takes the stock keeping with it, and the engine refuses while something is there.
    edit: (r) => choice(r.item.kind ?? '', [{ value: '', label: r.t('item.kindNone') }, ...ITEM_KINDS.map((k) => ({ value: k, label: r.t(`itemPage.kind.${k}`) }))], (v) => ({ kind: v === '' ? null : v, ...(v === 'service' && kept(r) ? { stockType: 'not_stocked' } : {}) })),
  },
  {
    id: 'base.category',
    group: 'sorting',
    form: ['category', 'category'],
    value: (r) => r.categories.find((c) => c.id === r.item.categoryId)?.name ?? '',
    edit: (r) => choice(r.item.categoryId ?? '', [{ value: '', label: r.t('item.categoryNone') }, ...r.categories.map((c) => ({ value: c.id, label: c.name }))], (v) => ({ categoryId: v === '' ? null : v })),
  },
  {
    id: 'base.stock_kept',
    group: 'sorting',
    form: ['stock', 'track_stock'],
    has: isWare,
    value: (r) => r.t(`itemPage.stockType.${r.item.stockType ?? (r.item.trackStock === true ? 'stocked' : 'not_stocked')}`),
    edit: (r) => choice(r.item.stockType ?? (r.item.trackStock === true ? 'stocked' : 'not_stocked'), ITEM_STOCK_TYPES.map((v) => ({ value: v, label: r.t(`itemPage.stockType.${v}`) })), (v) => ({ stockType: v })),
  },
  { id: 'base.draft', group: 'sorting', form: ['basics', 'status'], value: (r) => r.t(r.item.archived === true ? 'itemPage.status.archived' : `itemPage.status.${r.item.status ?? 'active'}`), edit: (r) => choice(r.item.status ?? 'active', ITEM_STATUSES.map((s) => ({ value: s, label: r.t(`itemPage.status.${s}`) })), (v) => ({ status: v })) },
  { id: 'base.variant_parent', group: 'sorting', form: ['options', 'variants'], has: (r) => r.parent !== undefined, value: (r) => r.parent?.name ?? '' },
  { id: 'base.created', group: 'sorting', form: ['history', 'change_history'], value: (r) => (r.item.createdAt === undefined ? '' : formatDate(bookDayOf(r.item.createdAt))) },
  // --- Einheiten
  {
    id: 'pack.main_unit',
    group: 'units',
    form: ['sales', 'unit'],
    value: (r) => unitName(r.t, r.item.unit),
    edit: (r) => {
      const now = r.item.unit ?? '';
      const old = now !== '' && !(ITEM_UNITS as readonly string[]).includes(now) ? [{ value: now, label: now }] : [];
      return choice(now, [{ value: '', label: r.t('item.unitNone') }, ...old, ...ITEM_UNITS.map((u) => ({ value: u, label: unitName(r.t, u) }))], (v) => ({ unit: v === '' ? null : v }));
    },
  },
  {
    id: 'pack.factor',
    group: 'units',
    has: (r) => r.units !== null,
    value: (r) => (r.units ?? []).map((u) => `${u.den} ${unitWord(r.t, u.unit)} = ${quantity(u.num)} ${unitWord(r.t, r.item.unit)}`.trim().replaceAll(' ', '\u00a0')).join('; '),
  },
  // --- Preis und Verkauf
  {
    id: 'sales.list_price',
    group: 'trade',
    form: ['sales', 'sales_price'],
    // In the unit it is typed in: 37.50 je Bund is not 37.50 je m.
    value: (r) => (priced(r) ? per(r.t, formatMoney(r.item.defaultUnitPriceMinor, currencyOf(r)), r.figures.priceUnit.at === 'ok' ? r.figures.priceUnit.value : null) : ''),
    edit: (r) =>
      text(
        priced(r) ? minorToInput(r.item.defaultUnitPriceMinor) : '',
        (typed) => {
          const minor = parseAmountToMinor(typed);
          return minor === null ? { error: r.t('item.priceRequired') } : { patch: { defaultUnitPriceMinor: minor } };
        },
        { numeric: true, placeholder: '0.00' },
      ),
  },
  { id: 'sales.price_currency', group: 'trade', form: ['sales', 'currency'], value: currencyOf, edit: (r) => choice(currencyOf(r), CURRENCIES.map((c) => ({ value: c, label: c })), (v) => ({ currency: v })) },
  {
    id: 'sales.vat_code',
    group: 'trade',
    form: ['sales', 'tax_code'],
    value: vatOf,
    edit: (r) => choice(r.item.defaultTaxCode ?? '', [{ value: '', label: r.t('item.taxNone') }, ...r.vatCodes.filter((c) => c.kind === undefined || SALE_KINDS.has(c.kind) || c.code === r.item.defaultTaxCode).map((c) => ({ value: c.code, label: c.label }))], (v) => ({ defaultTaxCode: v === '' ? null : v })),
  },
  {
    id: 'sales.revenue_account',
    group: 'trade',
    form: ['sales', 'revenue_account'],
    value: (r) => {
      const a = r.accounts.find((x) => x.id === r.item.revenueAccountId);
      return a === undefined ? '' : `${a.number} ${a.name}`;
    },
    edit: (r) => choice(r.item.revenueAccountId ?? '', [{ value: '', label: r.t('item.revenueNone') }, ...r.accounts.filter(isIncomeAccount).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))], (v) => ({ revenueAccountId: v === '' ? null : v })),
  },
  { id: 'own.margin', group: 'trade', form: ['purchase', 'cost_price'], cost: true, value: marginOf, door: 'preise' },
  { id: 'sales.is_sold', group: 'trade', form: ['type', 'is_sold'], value: (r) => yesNo(r.t, r.item.isSold !== false), edit: (r) => yesNoChoice(r.t, r.item.isSold !== false, (on) => ({ isSold: on })) },
  {
    id: 'sales.block',
    group: 'trade',
    form: ['type', 'sale_block'],
    value: (r) => r.t(`itemPage.block.${r.item.saleBlock ?? 'none'}`),
    // Without a block there is no reason for one.
    edit: (r) => choice(r.item.saleBlock ?? 'none', BLOCK_LEVELS.map((v) => ({ value: v, label: r.t(`itemPage.block.${v}`) })), (v) => ({ saleBlock: v, ...(v === 'none' ? { saleBlockReason: null } : {}) })),
  },
  { id: 'sales.block_reason', group: 'trade', form: ['type', 'sale_block'], has: (r) => (r.item.saleBlock ?? 'none') !== 'none', value: (r) => r.item.saleBlockReason ?? '', edit: (r) => text(r.item.saleBlockReason, (typed) => ({ patch: { saleBlockReason: orNone(typed) } }), { max: 500 }) },
  // --- Einkauf und Kosten
  {
    id: 'cost.typed_cost',
    group: 'buying',
    form: ['purchase', 'cost_price'],
    cost: true,
    value: (r) => (r.item.costPriceMinor === null || r.item.costPriceMinor === undefined ? '' : per(r.t, formatMoney(r.item.costPriceMinor, costCurrencyOf(r)), r.item.unit)),
    edit: (r) =>
      text(
        r.item.costPriceMinor === null || r.item.costPriceMinor === undefined ? '' : minorToInput(r.item.costPriceMinor),
        (typed) => {
          if (typed.trim() === '') return { patch: { costPriceMinor: null } };
          const minor = parseAmountToMinor(typed);
          return minor === null ? { error: r.t('item.costPriceRequired') } : { patch: { costPriceMinor: minor } };
        },
        { numeric: true, placeholder: '0.00' },
      ),
  },
  { id: 'purch.main_supplier', group: 'buying', form: ['purchase', 'cost_price'], value: (r) => r.mainSupplier, door: 'einkauf' },
  { id: 'base.is_purchased', group: 'buying', form: ['type', 'is_purchased'], value: (r) => yesNo(r.t, r.item.isPurchased !== false), edit: (r) => yesNoChoice(r.t, r.item.isPurchased !== false, (on) => ({ isPurchased: on })) },
  // --- Lager und Planung
  {
    id: 'own.reorder_point',
    group: 'stock',
    form: ['stock', 'reorder_point'],
    has: kept,
    value: (r) => (r.item.reorderPointQty === null || r.item.reorderPointQty === undefined ? '' : `${r.item.reorderPointQty} ${unitWord(r.t, r.item.unit)}`.trim()),
    edit: (r) =>
      text(
        r.item.reorderPointQty === null || r.item.reorderPointQty === undefined ? '' : String(r.item.reorderPointQty),
        (typed) => {
          if (typed.trim() === '') return { patch: { reorderPointQty: null } };
          const qty = parseWholeQty(typed);
          return qty === null ? { error: r.t('errors.invalid_reorder_point') } : { patch: { reorderPointQty: qty } };
        },
        { numeric: true, placeholder: '0' },
      ),
  },
  { id: 'stock.default_bin', group: 'stock', form: ['stock', 'track_stock'], has: (r) => kept(r) && r.bins !== null, value: (r) => r.bins ?? '', door: 'lager' },
];

export const FIELD = new Map(FIELDS.map((f) => [f.id, f] as const));
