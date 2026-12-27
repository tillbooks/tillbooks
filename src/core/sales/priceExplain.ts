/**
 * D04.1 (US-D04.1, US-D04.2): `price_explain`, every step that led to a price, in words.
 *
 *  - ONE CALCULATOR. Every price here is an answer of the one resolver (`resolvePriceDetailed`, `priceLists.ts`): the
 *    price that counts with its `trail`, and each price that did not count by asking the same resolver again with the
 *    level that won left out. This module compares, names and sorts; it holds no price arithmetic.
 *  - IT READS. No row is written, no price moves, nothing is stamped.
 *  - WHAT IT MAY CLAIM ABOUT A STORED LINE. A line TILL priced since D04.2 points to what was calculated then
 *    (`price_trace`), and that is the answer, `from: stored`: no price table is read for it. For any other line the answer
 *    says what the prices recorded TODAY give for its day and whether the line agrees, never "so it was priced".
 *  - WHO IT NAMES. Only lists that reach this customer, these segments and this warehouse are read, so no price of
 *    another customer can stand in an answer.
 *  - Every read is scoped to `ctx.workspaceId` (§H-TENANT). A question needs `read_master_data` (the verb's own
 *    gate); a stored line needs `read_sales` as well, checked here.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { documentDayOf } from './documentNumbering.js';
import { stampOfColumns } from './lineDecision.js';
import { stockUnitOf, unitFactor, unitsOn } from './itemUnits.js';
import { listsOfSegments, segmentsOfContact, survivorOf } from './segmentLists.js';
import { chargedPrice, type ChargedPriceOptions } from './chargedPrice.js';
import type { PriceRuleDraft } from './priceRuleStore.js';
import { applyDrafts, namedDrafts, type DraftAnswer, type RuleNotUsedWords, type RuleStepWords } from './priceRuleTry.js';
import { lineGross, type DiscountKind } from './lineAmount.js';
import { discountOf, type DiscountColumns } from './lineDiscount.js';
import { orderLineNet } from './orderDiscount.js';
import { both, day, money, per, percent, qty, same, signed, trimmed, type Words } from './priceWords.js';
import {
  listsOfContact,
  listsOfWarehouse,
  siteScopeOn,
  unusedRows,
  type PriceTrail,
  type ResolvedPrice,
  type ResolvePriceInput,
  type UnusedRow,
} from './priceLists.js';
import { orNothing, readTrace, type Explained } from './priceTrace.js';

export type { Words };
export type StepSource = 'contact' | 'segment' | 'site' | 'item' | 'parts' | 'credit' | 'unit';

/** One step of the price: its name, its kind, its effect, and the price after it. */
export interface PriceStep {
  n: number;
  step: 'base';
  kind: 'price' | 'sum' | 'percent' | 'amount' | 'unit';
  name: Words;
  source: StepSource;
  priceListId?: string;
  priceRowId?: string;
  viaGroup?: true;
  bp?: number;
  amountMinor?: number;
  /** Kind `unit`: one unit of the line holds `num / den` of the unit the price before was stated in. */
  factor?: { num: number; den: number };
  validFrom?: string;
  validTo?: string;
  minQtyMilli?: number;
  beforeMinor: number | null;
  /** `after - before`, or null where the two are prices of different units, or nothing stood before. */
  effectMinor: number | null;
  afterMinor: number;
  perUnit: string | null;
  /** The same step per unit asked, where `perUnit` is another one and the amount is whole in it. */
  asked?: { afterMinor: number; effectMinor: number | null };
  words: Words;
}

/** Why a price that could reach this customer and this item did not count. A closed list. */
export const NOT_USED_REASONS = [
  'more_specific', 'other_segment', 'return_price', 'item_before_group', 'quantity', 'other_unit', 'unit_not_read', 'not_yet', 'ended', 'waiting', 'no_price',
] as const;
export type NotUsedReason = (typeof NOT_USED_REASONS)[number];

export interface NotUsed {
  reason: NotUsedReason;
  name: Words;
  source: StepSource;
  priceListId?: string;
  priceRowId?: string;
  viaGroup?: true;
  /** The price it would have given per `perUnit` (a list price as it is stored for `quantity`, `not_yet` and so on). */
  priceMinor?: number;
  bp?: number;
  amountMinor?: number;
  currency?: string;
  perUnit?: string | null;
  /** `priceMinor` or `amountMinor` per unit asked, where `perUnit` is another one and the amount is whole in it. */
  askedMinor?: number;
  from?: string;
  until?: string;
  minQtyMilli?: number;
  error?: string;
  words: Words;
}

/** What TILL can say about a stored line (D04 §4.3). */
export const LINE_STATES = ['priced', 'changed_after_pricing', 'same', 'changed_after_fill', 'differs', 'credit_of_invoice', 'credit_share', 'no_price_yet', 'no_item', 'other_currency', 'not_priced'] as const;
export type LineState = (typeof LINE_STATES)[number];

export type DayFrom = 'asked' | 'line' | 'document_supply' | 'document' | 'filled' | 'calculated' | 'today';

export interface PriceExplainInput extends ResolvePriceInput {
  lineId?: string;
  /** D04.4a: drafts to try on the question (`price_rules_draft`). */
  rules?: string[];
}

// --- Words ------------------------------------------------------------------------------------------

const ITEM_PRICE = both('Item price', 'Artikelpreis');
const CREDIT_PRICE = both('Credit price of the item', 'Rücknahmepreis des Artikels');
/** A set price with its discount taken off, as one amount: not the sum of the parts any more. */
const SET_PRICE = both('Set price', 'Set-Preis');
const PARTS = both('Sum of the parts', 'Summe der Teile');
const SET_DISCOUNT = both('Set discount', 'Set-Rabatt');

/** An amount beside a price in `currency`: another currency is always named, never left to be guessed. */
const moneyIn = (minor: number, own: string, currency: string): string => (own === currency ? money(minor) : `${own} ${money(minor)}`);

/** `1 Karton = 12 piece`, exact whatever the factor: turned round (`12 piece = 1 Karton`), or in whole numbers of both. */
function factorWords(unit: string | null, factor: { num: number; den: number }, of: string | null): string {
  const side = (n: number, u: string | null): string => `${trimmed(n, 3)} ${u ?? ''}`.trim();
  return (factor.num * 1000) % factor.den === 0 ? `${side(1, unit)} = ${side(factor.num / factor.den, of)}` : `${side(factor.den, unit)} = ${side(factor.num, of)}`;
}

/** Why the prices give none, from the refusal's own fields; a code without a sentence is told by `error` alone. */
function refusalWords(res: Result | undefined, itemId: string | null): Words {
  const r = (res ?? {}) as { error?: string; itemId?: unknown; unit?: unknown };
  const unit = typeof r.unit === 'string' ? r.unit : null;
  // A set is refused for the price of one of its parts: the refusal then names that part.
  const part = typeof r.itemId === 'string' && r.itemId !== itemId;
  switch (r.error) {
    case 'unit_conversion_inexact':
      if (part) return both(': the price of a part cannot be converted exactly to its stock unit', ': der Preis eines Teils lässt sich nicht genau auf seine Lagereinheit umrechnen');
      return both(`: the amount cannot be converted exactly to ${unit ?? 'the stock unit'}`, `: der Betrag lässt sich nicht genau auf ${unit ?? 'die Lagereinheit'} umrechnen`);
    case 'unit_factor_invalid':
      return unit === null ? same('') : both(`: there is no factor for the unit ${unit}`, `: für die Einheit ${unit} gibt es keinen Faktor`);
    case 'unit_factor_changed':
      return unit === null ? same('') : both(`: the factor of the unit ${unit} is another one today`, `: der Faktor der Einheit ${unit} ist heute ein anderer`);
    case 'setting_off':
      return both(': units are switched off', ': Einheiten sind ausgeschaltet');
    case 'currency_mismatch':
      return both(': the change is in another currency than the item price', ': der Auf- oder Abschlag steht in einer anderen Währung als der Artikelpreis');
    case 'set_component_currency':
      return both(': a part of the set is priced in another currency', ': ein Teil des Sets hat einen Preis in einer anderen Währung');
    case 'invalid_price':
      return both(': no valid price is left', ': es bleibt kein gültiger Preis');
    default:
      return same('');
  }
}

/** The terms of a list row, as words behind its name: its group, its break, its dates. */
function termsOf(row: { viaGroup: boolean; minQtyMilli: number | null; unit: string | null }): Words {
  const group = row.viaGroup ? both(', price group', ', Preisgruppe') : same('');
  const unit = row.unit === null ? '' : ` ${row.unit}`;
  const brk = row.minQtyMilli !== null && row.minQtyMilli > 0 ? both(`, from ${qty(row.minQtyMilli)}${unit}`, `, ab ${qty(row.minQtyMilli)}${unit}`) : same('');
  return { en: group.en + brk.en, de: group.de + brk.de };
}

// --- The steps of the price that counts --------------------------------------------------------------

interface RowFacts {
  validFrom: string;
  validTo: string | null;
  minQtyMilli: number | null;
  unit: string | null;
}

function rowFacts(ctx: WorkspaceContext, id: string | undefined, viaGroup: boolean): RowFacts | undefined {
  if (id === undefined) return undefined;
  const row = ctx.store.db
    .prepare(`SELECT valid_from, valid_to, min_qty_milli, unit FROM ${viaGroup ? 'price_list_group_price' : 'price_list_item'} WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, id) as { valid_from: string; valid_to: string | null; min_qty_milli: number | null; unit: string | null } | undefined;
  return row === undefined ? undefined : { validFrom: row.valid_from, validTo: row.valid_to, minQtyMilli: row.min_qty_milli, unit: row.unit };
}

function listName(ctx: WorkspaceContext, id: string | undefined): string {
  const row = id === undefined ? undefined : (ctx.store.db.prepare('SELECT name FROM price_list WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { name: string } | undefined);
  return row?.name ?? '';
}

/** D04.2: what is stored names no customer: a list of the customer's own is told by its kind, its terms and its ids. */
const CUSTOMER_PRICE = both('Customer price', 'Kundenpreis');
type Unnamed = ReadonlySet<string>;
const NOBODY: Unnamed = new Set();

function listWords(ctx: WorkspaceContext, id: string | undefined, unnamed: Unnamed): Words {
  if (id !== undefined && unnamed.has(id)) return CUSTOMER_PRICE;
  const name = listName(ctx, id);
  return both(`Price list ${name}`, `Preisliste ${name}`);
}

/** How many of `from` one `to` holds on the day of the question. The line's own factor is its stamp, never the live one. */
function ratioOf(ctx: WorkspaceContext, itemId: string, r: ResolvedPrice, from: string | null, to: string | null): { num: number; den: number } | undefined {
  const factorOf = (u: string | null) => (u === (r.unitPrice.unit ?? null) ? { num: r.unitPrice.num, den: r.unitPrice.den } : unitFactor(ctx, itemId, u, { at: (r.trail as PriceTrail).day }));
  const f = factorOf(from);
  const t = factorOf(to);
  if (f === undefined || t === undefined) return undefined;
  let [a, b] = [t.num * f.den, t.den * f.num];
  const [num, den] = [a, b];
  while (b !== 0) [a, b] = [b, a % b];
  return { num: num / a, den: den / a };
}

/**
 * Prices stated in several units, side by side: every amount also per unit asked, so that they can be compared. Only a whole amount
 * is told, as the resolver itself converts nothing else; where it is not whole the key is absent, and nothing is rounded. With units
 * switched off no factor counts, so nothing is told either.
 */
function perUnitAsked(ctx: WorkspaceContext, itemId: string, r: ResolvedPrice, steps: readonly PriceStep[], notUsed: readonly NotUsed[]): { steps: PriceStep[]; notUsed: NotUsed[] } {
  if (!unitsOn(ctx)) return { steps: [...steps], notUsed: [...notUsed] };
  const unit = r.unitPrice.unit ?? null;
  const asked = (minor: number | undefined, from: string | null | undefined): number | undefined => {
    if (minor === undefined || from === undefined || from === unit) return undefined;
    const f = ratioOf(ctx, itemId, r, from, unit);
    if (f === undefined) return undefined;
    const top = BigInt(minor) * BigInt(f.num);
    const there = Number(top / BigInt(f.den));
    return top % BigInt(f.den) === 0n && Number.isSafeInteger(there) ? there : undefined;
  };
  return {
    steps: steps.map((s) => {
      const afterMinor = asked(s.afterMinor, s.perUnit);
      if (afterMinor === undefined) return s;
      return { ...s, asked: { afterMinor, effectMinor: s.effectMinor === null ? null : (asked(s.effectMinor, s.perUnit) ?? null) } };
    }),
    notUsed: notUsed.map((x) => {
      const askedMinor = asked(x.priceMinor ?? x.amountMinor, x.perUnit);
      return askedMinor === undefined ? x : { ...x, askedMinor };
    }),
  };
}

function stepsOf(ctx: WorkspaceContext, itemId: string, r: ResolvedPrice, unnamed: Unnamed = NOBODY): PriceStep[] {
  const trail = r.trail as PriceTrail;
  const steps: PriceStep[] = [];
  const stockUnit = stockUnitOf(ctx, itemId);
  const push = (s: Omit<PriceStep, 'n' | 'step' | 'beforeMinor' | 'effectMinor' | 'words'> & { words?: Words }): void => {
    const last = steps[steps.length - 1];
    const comparable = last !== undefined && last.perUnit === s.perUnit;
    const effect = comparable ? s.afterMinor - (last as PriceStep).afterMinor : null;
    const by = s.kind === 'percent' ? `${percent(s.bp as number)} (${signed(effect as number)})` : s.kind === 'amount' ? signed(s.amountMinor as number) : null;
    const u = per(s.perUnit);
    const words = s.words ?? both(`${s.name.en}: ${by === null ? '' : `${by} = `}${money(s.afterMinor)}${u.en}`, `${s.name.de}: ${by === null ? '' : `${by} = `}${money(s.afterMinor)}${u.de}`);
    steps.push({ ...s, n: steps.length + 1, step: 'base', beforeMinor: last === undefined ? null : last.afterMinor, effectMinor: effect, words });
  };
  /** A price stated in one unit, put into another: exact by the resolver, so only its factor is told. */
  const toUnit = (unit: string | null, afterMinor: number, factor: { num: number; den: number } | undefined): void => {
    const last = steps[steps.length - 1];
    if (last === undefined || last.perUnit === unit) return;
    const held = factor === undefined ? '' : `${factorWords(unit, factor, last.perUnit)}: `;
    const u = per(unit);
    push({
      kind: 'unit', name: both('Unit', 'Einheit'), source: 'unit', afterMinor, perUnit: unit, ...(factor !== undefined ? { factor } : {}),
      words: both(
        `${held}${money(afterMinor)}${u.en}`,
        `${held}${money(afterMinor)}${u.de}`,
      ),
    });
  };
  const ratio = (from: string | null, to: string | null) => ratioOf(ctx, itemId, r, from, to);

  if (trail.kit !== undefined) {
    push({ kind: 'sum', name: PARTS, source: 'parts', afterMinor: trail.kit.sumMinor, perUnit: stockUnit });
    if (trail.kit.discountBp !== 0) push({ kind: 'percent', name: SET_DISCOUNT, source: 'item', bp: -trail.kit.discountBp, afterMinor: trail.kit.minor, perUnit: stockUnit });
  } else if (trail.own !== undefined) {
    push({ kind: 'price', name: r.source === 'credit' ? CREDIT_PRICE : ITEM_PRICE, source: r.source === 'credit' ? 'credit' : 'item', afterMinor: trail.own.minor, perUnit: trail.own.unit });
  }
  if (r.source === 'contact' || r.source === 'segment' || r.source === 'site') {
    const viaGroup = r.viaGroup === true;
    const facts = rowFacts(ctx, r.priceRowId, viaGroup);
    const list = listWords(ctx, r.priceListId, unnamed);
    const terms = termsOf({ viaGroup, minQtyMilli: facts?.minQtyMilli ?? null, unit: facts?.unit ?? stockUnit });
    const name = both(list.en + terms.en, list.de + terms.de);
    const adjustment = r.adjustments?.[0];
    if (adjustment !== undefined) toUnit(trail.stated.unit, adjustment.baseMinor, ratio(steps[steps.length - 1]?.perUnit ?? null, trail.stated.unit));
    push({
      kind: adjustment?.kind ?? 'price',
      name,
      source: r.source,
      ...(r.priceListId !== undefined ? { priceListId: r.priceListId } : {}),
      ...(r.priceRowId !== undefined ? { priceRowId: r.priceRowId } : {}),
      ...(viaGroup ? { viaGroup: true as const } : {}),
      ...(adjustment?.kind === 'percent' ? { bp: adjustment.bp } : {}),
      ...(adjustment?.kind === 'amount' ? { amountMinor: adjustment.amountMinor } : {}),
      ...(facts !== undefined ? { validFrom: facts.validFrom } : {}),
      ...(facts !== undefined && facts.validTo !== null ? { validTo: facts.validTo } : {}),
      ...(facts !== undefined && facts.minQtyMilli !== null ? { minQtyMilli: facts.minQtyMilli } : {}),
      afterMinor: trail.stated.minor,
      perUnit: trail.stated.unit,
    });
  }
  const lineUnit = r.unitPrice.unit ?? null;
  toUnit(lineUnit, r.priceMinor, ratio(steps[steps.length - 1]?.perUnit ?? null, lineUnit));
  return steps;
}

// --- What did not count ------------------------------------------------------------------------------

/** The levels of the resolver in their order; `item` always answers. */
const LEVELS = ['contact', 'segment', 'site', 'item'] as const;
type Level = (typeof LEVELS)[number];
const levelOf = (r: ResolvedPrice): Level => (r.source === 'contact' || r.source === 'segment' || r.source === 'site' ? r.source : 'item');

const WHY: Record<'more_specific' | 'other_segment' | 'return_price', Words> = {
  more_specific: both('a nearer price applies', 'ein näherer Preis geht vor'),
  other_segment: both('another segment of the customer decides', 'ein anderes Segment der Kundschaft entscheidet'),
  return_price: both('the credit price applies to a return', 'bei einer Rücknahme gilt der Rücknahmepreis'),
};

function notUsedOf(ctx: WorkspaceContext, q: ResolvePriceInput, r: ResolvedPrice, ignoreArchived: boolean, unnamed: Unnamed = NOBODY): NotUsed[] {
  const out: NotUsed[] = [];
  const at = (r.trail as PriceTrail).day;
  const lineUnit = r.unitPrice.unit ?? null;
  const quantityMilli = typeof q.quantityMilli === 'number' && Number.isInteger(q.quantityMilli) && q.quantityMilli > 0 ? q.quantityMilli : 1000;
  const siteAsked = typeof q.warehouseId === 'string' && q.warehouseId.length > 0 && siteScopeOn(ctx);
  const ask = (input: ResolvePriceInput, opts: ChargedPriceOptions) => chargedPrice(ctx, { ...input, at }, { ...opts, trail: true, ignoreArchived });
  const nameOf = (x: ResolvedPrice): Words => (x.priceListId !== undefined ? listWords(ctx, x.priceListId, unnamed) : x.kit === true ? ((x.trail as PriceTrail).kit?.discountBp === 0 ? PARTS : SET_PRICE) : ITEM_PRICE);
  const amount = (minor: number, currency: string): string => moneyIn(minor, currency, r.currency);

  /** A price the resolver would have given, had the nearer one not been there. */
  const lost = (x: ResolvedPrice, reason: 'more_specific' | 'other_segment' | 'return_price'): void => {
    const name = nameOf(x);
    const why = WHY[reason];
    out.push({
      reason, name, source: x.kit === true ? 'parts' : levelOf(x),
      ...(x.priceListId !== undefined ? { priceListId: x.priceListId } : {}),
      ...(x.priceRowId !== undefined ? { priceRowId: x.priceRowId } : {}),
      ...(x.viaGroup === true ? { viaGroup: true as const } : {}),
      priceMinor: x.priceMinor, currency: x.currency, perUnit: lineUnit,
      words: both(`${name.en}: ${amount(x.priceMinor, x.currency)}, ${why.en}`, `${name.de}: ${amount(x.priceMinor, x.currency)}, ${why.de}`),
    });
  };
  const refused = (source: StepSource, res: Result, priceListId?: string, called: Words = ITEM_PRICE): void => {
    const code = (res as { error?: string }).error ?? 'unknown';
    const why = refusalWords(res, q.itemId);
    const name = priceListId !== undefined ? listWords(ctx, priceListId, unnamed) : called;
    out.push({
      reason: 'no_price', name, source, error: code, ...(priceListId !== undefined ? { priceListId } : {}),
      words: both(`${name.en}: no price for this line${why.en}`, `${name.de}: kein Preis für diese Zeile${why.de}`),
    });
  };
  const competing = (x: ResolvedPrice, reason: 'more_specific' | 'other_segment'): void => {
    for (const c of x.competing ?? []) {
      if ('error' in c) refused('segment', ask({ ...q, forCredit: false }, { onlyList: { id: c.priceListId, level: 'segment' } }), c.priceListId);
      else {
        const name = listWords(ctx, c.priceListId, unnamed);
        const why = WHY[reason];
        out.push({ reason, name, source: 'segment', priceListId: c.priceListId, priceMinor: c.priceMinor, currency: c.currency, perUnit: lineUnit, words: both(`${name.en}: ${amount(c.priceMinor, c.currency)}, ${why.en}`, `${name.de}: ${amount(c.priceMinor, c.currency)}, ${why.de}`) });
      }
    }
  };

  // 1. The rows of the lists that stand at or above the level that won, and do not price this question.
  const won = levelOf(r);
  const reached: { level: Level; ids: string[] }[] = [];
  const contactId = typeof q.contactId === 'string' && q.contactId.length > 0 ? q.contactId : null;
  if (r.source !== 'credit') {
    if (contactId !== null) {
      reached.push({ level: 'contact', ids: listsOfContact(ctx, contactId) });
      const segmentIds = listsOfSegments(ctx, segmentsOfContact(ctx, contactId)).map((l) => l.priceListId);
      // `contact_order`: a list behind the one that won was never asked for a better row.
      const winner = won === 'segment' && getSetting<string>(ctx, 'items.price.segment_order') === 'contact_order' ? segmentIds.indexOf(r.priceListId as string) : -1;
      reached.push({ level: 'segment', ids: winner >= 0 ? segmentIds.slice(0, winner + 1) : segmentIds });
    }
    if (siteAsked) reached.push({ level: 'site', ids: listsOfWarehouse(ctx, q.warehouseId as string) });
  }
  for (const { level, ids } of reached) {
    if (LEVELS.indexOf(level) > LEVELS.indexOf(won)) continue;
    for (const priceListId of ids) {
      const factor = { num: r.unitPrice.num, den: r.unitPrice.den };
      for (const row of unusedRows(ctx, { itemId: q.itemId, priceListId, at, unit: lineUnit, factor, quantityMilli })) out.push(rowNotUsed(listWords(ctx, priceListId, unnamed), level, row, r.currency));
    }
  }

  // 2. The prices of the levels below, each asked of the same resolver with the nearer levels left out.
  if (r.source === 'credit') {
    const sale = ask({ ...q, forCredit: false }, {});
    if (sale.ok) lost(sale as unknown as ResolvedPrice, 'return_price');
    else refused('item', sale, undefined, both('Sales price', 'Verkaufspreis'));
    return out;
  }
  if (won === 'segment') competing(r, 'other_segment');
  // A percent or an amount off the item price is built on it: then it is a step, not a price that did not count.
  const builtOnItem = r.adjustments !== undefined;
  for (const level of LEVELS.slice(LEVELS.indexOf(won) + 1)) {
    if ((level === 'item' && builtOnItem) || (level === 'site' && !siteAsked)) continue;
    const i = LEVELS.indexOf(level);
    const res = ask({ ...q, forCredit: false, ...(i > LEVELS.indexOf('site') ? { warehouseId: null } : {}) }, { ignoreContactLists: i > 0, ignoreSegments: i > 1 });
    if (res.ok) {
      const x = res as unknown as ResolvedPrice;
      if (levelOf(x) !== level) continue;
      lost(x, 'more_specific');
      if (level === 'segment') competing(x, 'more_specific');
    } else if (level === 'item') refused('item', res);
    else if (level !== 'contact') {
      // One list of this level states no price, and with it the level: each list is asked alone, so every one is named.
      const ids = level === 'site' ? listsOfWarehouse(ctx, q.warehouseId as string) : listsOfSegments(ctx, segmentsOfContact(ctx, contactId as string)).map((l) => l.priceListId);
      const alone = ids.map((id) => ({ id, res: ask({ ...q, forCredit: false }, { onlyList: { id, level } }) }));
      for (const a of alone) {
        if (a.res.ok) lost(a.res as unknown as ResolvedPrice, 'more_specific');
        else if (a.res.error !== 'no_price_row') refused(level, a.res, a.id);
      }
    }
  }
  return out;
}

function rowNotUsed(base: Words, level: Level, row: UnusedRow, currency: string): NotUsed {
  const terms = termsOf(row);
  const name = both(base.en + terms.en, base.de + terms.de);
  const value = row.priceMinor !== null ? moneyIn(row.priceMinor, row.currency, currency) : row.adjustBp !== null ? percent(row.adjustBp) : `${row.currency === currency ? '' : `${row.currency} `}${signed(row.adjustMinor as number)}`;
  const u = row.priceMinor !== null ? per(row.unit) : same('');
  // Facts of the row beside this line. What another quantity or another day would cost is a question of its own.
  const why: Record<UnusedRow['reason'], Words> = {
    quantity: both('recorded for a higher quantity than this one', 'für eine grössere Menge erfasst als diese'),
    other_unit: both('recorded for another unit than this one', 'für eine andere Einheit erfasst als diese'),
    unit_not_read: both('names a unit, and units are switched off', 'nennt eine Einheit, und Einheiten sind ausgeschaltet'),
    not_yet: both(`recorded from ${day(row.validFrom)}`, `erfasst ab ${day(row.validFrom)}`),
    ended: both(`recorded until ${day(row.validTo ?? row.validFrom)}`, `erfasst bis ${day(row.validTo ?? row.validFrom)}`),
    waiting: both('waits for a second person', 'wartet auf eine zweite Person'),
    item_before_group: both("the item's own price in this list goes first", 'der eigene Preis des Artikels in dieser Liste geht vor'),
  };
  return {
    reason: row.reason, name, source: level, priceListId: row.priceListId, priceRowId: row.id,
    ...(row.viaGroup ? { viaGroup: true as const } : {}),
    ...(row.priceMinor !== null ? { priceMinor: row.priceMinor } : row.adjustBp !== null ? { bp: row.adjustBp } : { amountMinor: row.adjustMinor as number }),
    currency: row.currency,
    perUnit: row.unit,
    ...(row.reason === 'not_yet' || row.reason === 'waiting' ? { from: row.validFrom } : {}),
    ...(row.reason === 'ended' && row.validTo !== null ? { until: row.validTo } : {}),
    ...(row.minQtyMilli !== null ? { minQtyMilli: row.minQtyMilli } : {}),
    words: both(`${name.en}: ${value}${u.en}, ${why[row.reason].en}`, `${name.de}: ${value}${u.de}, ${why[row.reason].de}`),
  };
}

// --- One question, answered --------------------------------------------------------------------------

interface Answer {
  itemId: string;
  day: string;
  priceMinor: number;
  currency: string;
  unit: string | null;
  quantityMilli: number;
  source: ResolvedPrice['source'];
  steps: (PriceStep | (RuleStepWords & { n: number }))[];
  notUsed: (NotUsed | RuleNotUsedWords)[];
}

const askedQuantity = (q: ResolvePriceInput): number => (typeof q.quantityMilli === 'number' && Number.isInteger(q.quantityMilli) && q.quantityMilli > 0 ? q.quantityMilli : 1000);

/**
 * D04.2: the answer the resolver just gave (`trail: true`), as it is stored with the line it prices (`priceTrace.ts`).
 * The price is not touched here, and an explanation that cannot be made is none: it never stops the write it goes with (`orNothing`).
 */
export function explainResolved(ctx: WorkspaceContext, q: ResolvePriceInput, res: Result): Explained | undefined {
  return orNothing(ctx, () => {
    const r = res as unknown as ResolvedPrice;
    const unnamed = typeof q.contactId === 'string' && q.contactId.length > 0 ? new Set(listsOfContact(ctx, q.contactId)) : NOBODY;
    return {
      day: (r.trail as PriceTrail).day,
      quantityMilli: askedQuantity(q),
      unit: r.unitPrice.unit ?? null,
      unitNum: r.unitPrice.num,
      unitDen: r.unitPrice.den,
      priceMinor: r.priceMinor,
      currency: r.currency,
      source: r.source,
      stockUnit: stockUnitOf(ctx, q.itemId),
      steps: stepsOf(ctx, q.itemId, r, unnamed),
      notUsed: notUsedOf(ctx, q, r, false, unnamed),
    };
  });
}

function answer(ctx: WorkspaceContext, q: ResolvePriceInput, ignoreArchived = false, drafts?: readonly PriceRuleDraft[]): Result {
  const res = chargedPrice(ctx, q, { trail: true, ignoreArchived });
  if (!res.ok) return res;
  const r = res as unknown as ResolvedPrice;
  const body: Answer = {
    itemId: q.itemId,
    day: (r.trail as PriceTrail).day,
    priceMinor: r.priceMinor,
    currency: r.currency,
    unit: r.unitPrice.unit ?? null,
    quantityMilli: askedQuantity(q),
    source: r.source,
    ...perUnitAsked(ctx, q.itemId, r, stepsOf(ctx, q.itemId, r), notUsedOf(ctx, q, r, ignoreArchived)),
  };
  if (drafts !== undefined) {
    const contactId = typeof q.contactId === 'string' && q.contactId.length > 0 ? q.contactId : null;
    const tried: DraftAnswer = applyDrafts(
      ctx,
      {
        itemId: q.itemId, contactId, day: body.day, priceMinor: r.priceMinor, currency: r.currency, quantityMilli: body.quantityMilli, unit: body.unit,
        factor: { num: r.unitPrice.num, den: r.unitPrice.den }, ownPrice: r.source === 'contact', creditPrice: r.source === 'credit',
      },
      drafts,
    );
    // Beyond the whole numbers TILL counts in, an amount is not exact any more: refused, never shown.
    if (!Number.isSafeInteger(tried.priceMinor)) return err('invalid_price', { itemId: q.itemId, reason: 'the price with these rules is out of range' });
    const steps = [...body.steps, ...tried.steps.map((s, i) => ({ n: body.steps.length + i + 1, ...s }))];
    return ok({ ...body, ...(contactId !== null ? { contactId } : {}), priceMinor: tried.priceMinor, basePriceMinor: tried.basePriceMinor, steps, notUsed: [...body.notUsed, ...tried.notUsed], rules: tried.rules });
  }
  return ok({ ...body });
}

// --- A stored line -----------------------------------------------------------------------------------

interface StoredLineFacts {
  id: string;
  documentKind: string;
  documentId: string;
  position: number;
  itemId: string | null;
  contactId: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  currency: string;
  unit: string | null;
  unitNum: number | null;
  unitDen: number | null;
  filledPriceMinor: number | null;
  filledAt: string | null;
  creditOf: { documentId: string | null; position: number } | null;
  forCredit: boolean;
  /** A draft line entered without a price (`price_open`): its 0 is no price. */
  priceOpen: boolean;
  /** D04.2: what was calculated when the line was priced. */
  traceId: string | null;
  days: { day: string; from: DayFrom }[];
  /** D04.3a: the discount typed on the line, beside the steps: it acts on the amount after the unit price. */
  discount: { kind: DiscountKind; value: number; grossMinor: number; discountMinor: number; netMinor: number; words: Words } | null;
}

/** «Rabatt 10 % auf 1'620.00: −162.00». An amount is said as what comes off here, never as it is stored. */
function discountFacts(row: DiscountColumns, quantityMilli: number, unitPriceMinor: number, netMinor: number, priceOpen: boolean): StoredLineFacts['discount'] {
  const d = discountOf(row);
  if (d === null) return null;
  const grossMinor = lineGross(quantityMilli, unitPriceMinor);
  const discountMinor = grossMinor - netMinor;
  const facts = { kind: d.kind, value: d.value, grossMinor, discountMinor, netMinor };
  const much = d.kind === 'percent' ? ` ${trimmed(d.value / 100, 2)} %` : '';
  if (priceOpen) return { ...facts, words: d.kind === 'percent' ? both(`Discount${much}`, `Rabatt${much}`) : both(`Discount ${money(d.value)}`, `Rabatt ${money(d.value)}`) };
  // The share a small part of an order line has of an amount can be 0.00: nothing to say.
  if (d.kind !== 'percent' && discountMinor === 0) return null;
  return { ...facts, words: both(`Discount${much} on ${money(grossMinor)}: \u2212${money(discountMinor)}`, `Rabatt${much} auf ${money(grossMinor)}: \u2212${money(discountMinor)}`) };
}

/**
 * The days a draft's history (`document_revision`) says this line was asked for its price on, the latest first: a change of
 * the price or of what it depends on, the document's customer, currency and supply date included. A price the draft
 * calculated again keeps the stamp of its first fill, so this is the only place that knows its day. Taking a change back
 * asks no price, so an undo and a restore name no day.
 */
function calculatedDays(ctx: WorkspaceContext, documentId: string, lineId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.at FROM document_revision r
        WHERE r.workspace_id = ? AND r.document_id = ? AND r.act NOT IN ('undo', 'restore') AND json_valid(r.changes_json)
          AND EXISTS (SELECT 1 FROM json_each(r.changes_json) c
                       WHERE CASE WHEN c.type <> 'object' THEN 0
                             WHEN json_extract(c.value, '$.what') = 'field' THEN json_extract(c.value, '$.field') IN ('contactId', 'currency', 'supplyDate')
                             WHEN json_extract(c.value, '$.lineId') IS NOT ? THEN 0
                             ELSE json_extract(c.value, '$.what') = 'line_added'
                               OR json_extract(c.value, '$.field') IN ('unitPriceMinor', 'priceOrigin', 'priceOpen', 'itemId', 'quantityMilli', 'unit', 'supplyDate') END)
        ORDER BY r.seq DESC`,
    )
    .all(ctx.workspaceId, documentId, lineId) as { at: string }[];
  return rows.map((r) => r.at);
}

function readLine(ctx: WorkspaceContext, lineId: string): StoredLineFacts | undefined {
  const db = ctx.store.db;
  const doc = db
    .prepare(
      `SELECT l.id, l.document_id, l.position, l.item_id, l.quantity_milli, l.unit_price_minor, l.unit, l.unit_num, l.unit_den, l.filled_price_minor,
              l.filled_from_item_at, l.price_open, l.price_origin, l.price_trace_id, l.credited_line_position, l.line_total_minor, l.discount_kind, l.discount_value, l.discount_qty, l.supply_date AS line_supply, d.type, d.contact_id, d.currency, d.supply_date AS doc_supply,
              d.issue_date, d.created_at, d.credited_document_id
         FROM document_line l JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, lineId) as Record<string, string | number | null> | undefined;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const dayOf = (v: unknown): string | null => {
    const s = text(v);
    return s === null ? null : s.length > 10 ? documentDayOf(ctx, s) : s;
  };
  const days = (list: [unknown, DayFrom][]): StoredLineFacts['days'] => {
    const out: StoredLineFacts['days'] = [];
    for (const [v, from] of list) {
      const d = dayOf(v);
      if (d !== null && !out.some((x) => x.day === d)) out.push({ day: d, from });
    }
    return out;
  };
  if (doc !== undefined) {
    const credited = num(doc.credited_line_position);
    const calculated = doc.price_origin === 'calculated' ? calculatedDays(ctx, doc.document_id as string, lineId).map((at): [string, DayFrom] => [at, 'calculated']) : [];
    return {
      id: lineId,
      documentKind: doc.type as string,
      documentId: doc.document_id as string,
      position: doc.position as number,
      itemId: text(doc.item_id),
      contactId: text(doc.contact_id),
      quantityMilli: doc.quantity_milli as number,
      unitPriceMinor: doc.unit_price_minor as number,
      currency: doc.currency as string,
      unit: text(doc.unit),
      unitNum: num(doc.unit_num),
      unitDen: num(doc.unit_den),
      filledPriceMinor: num(doc.filled_price_minor),
      filledAt: text(doc.filled_from_item_at),
      creditOf: credited === null ? null : { documentId: text(doc.credited_document_id), position: credited },
      forCredit: doc.type === 'credit_note' && credited === null,
      priceOpen: doc.price_open === 1,
      discount: discountFacts(doc as DiscountColumns, doc.quantity_milli as number, doc.unit_price_minor as number, doc.line_total_minor as number, doc.price_open === 1),
      traceId: text(doc.price_trace_id),
      // The filler's own order (`lineFill.ts`): the supply date of the line, of the document, then the day of the
      // document. A line without a fill stamp was priced on the day it was written, whatever its supply date. A price the
      // draft calculated again was asked on the day of that change.
      days: days([[doc.line_supply, 'line'], [doc.doc_supply, 'document_supply'], ...calculated, [doc.filled_from_item_at, 'filled'], [doc.created_at, 'document'], [doc.issue_date, 'document']]),
    };
  }
  const so = db
    .prepare(
      `SELECT l.id, l.sales_order_id, l.sort, l.item_id, l.qty, l.unit_price_rappen, l.stamp_unit, l.unit_num, l.unit_den, l.price_trace_id, l.discount_kind, l.discount_value, l.discount_qty, l.supply_date AS line_supply,
              l.created_at, o.contact_id, o.currency, o.supply_date AS doc_supply, o.order_date
         FROM so_line l JOIN sales_order o ON o.id = l.sales_order_id AND o.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, lineId) as Record<string, string | number | null> | undefined;
  if (so === undefined) return undefined;
  return {
    id: lineId,
    documentKind: 'sales_order',
    documentId: so.sales_order_id as string,
    position: so.sort as number,
    itemId: text(so.item_id),
    contactId: text(so.contact_id),
    quantityMilli: so.qty as number,
    unitPriceMinor: so.unit_price_rappen as number,
    currency: so.currency as string,
    unit: text(so.stamp_unit),
    unitNum: num(so.unit_num),
    unitDen: num(so.unit_den),
    filledPriceMinor: null,
    filledAt: null,
    creditOf: null,
    forCredit: false,
    priceOpen: false,
    discount: discountFacts(so as DiscountColumns, so.qty as number, so.unit_price_rappen as number, orderLineNet(ctx, so as unknown as Parameters<typeof orderLineNet>[1]), false),
    traceId: text(so.price_trace_id),
    days: days([[so.line_supply, 'line'], [so.doc_supply, 'document_supply'], [so.order_date, 'document'], [so.created_at, 'document']]),
  };
}

/** A line's factor to the stock unit: its whole stamp, else 1/1. A label without a factor is text on a stock unit line. */
const wholeStamp = (l: StoredLineFacts): boolean => l.unit !== null && l.unitNum !== null && l.unitDen !== null;

/** D04.2: how a line stands to what was calculated for it. Units are compared by factor: a name may change after the issue. */
function tracedState(l: StoredLineFacts, t: Explained): 'priced' | 'changed_after_pricing' {
  const [num, den] = wholeStamp(l) ? [l.unitNum as number, l.unitDen as number] : [1, 1];
  return l.unitPriceMinor === t.priceMinor && l.currency === t.currency && num * t.unitDen === t.unitNum * den ? 'priced' : 'changed_after_pricing';
}

/** «Berechnet für den 05.01.2026 und 10 Stück», or what was calculated beside what the line says. */
function tracedWords(l: StoredLineFacts, t: Explained, state: 'priced' | 'changed_after_pricing'): Words {
  const counted = `${qty(t.quantityMilli)}${t.unit === null ? '' : ` ${t.unit}`}`;
  const asked = both(`${day(t.day)} and ${counted}`, `${day(t.day)} und ${counted}`);
  if (state === 'priced') return both(`Calculated for ${asked.en}`, `Berechnet für den ${asked.de}`);
  const [num, den] = wholeStamp(l) ? [l.unitNum as number, l.unitDen as number] : [1, 1];
  const otherUnit = num * t.unitDen !== t.unitNum * den;
  const own = otherUnit ? per(wholeStamp(l) ? l.unit : t.stockUnit) : same('');
  const was = otherUnit ? per(t.unit) : same('');
  const cur = (minor: number, c: string): string => (l.currency === t.currency ? money(minor) : `${c} ${money(minor)}`);
  return both(
    `${cur(t.priceMinor, t.currency)}${was.en} was calculated for ${asked.en}, the line says ${cur(l.unitPriceMinor, l.currency)}${own.en}`,
    `Berechnet wurden ${cur(t.priceMinor, t.currency)}${was.de} für den ${asked.de}, auf der Zeile stehen ${cur(l.unitPriceMinor, l.currency)}${own.de}`,
  );
}

type RecordedState = Exclude<LineState, 'priced' | 'changed_after_pricing'>;

function lineWords(l: StoredLineFacts, state: RecordedState, a: Answer | null, refusal?: Result): Words {
  const cur = (minor: number, c: string): string => `${c} ${money(minor)}`;
  const d = a === null ? '' : day(a.day);
  const filled = l.filledPriceMinor === null ? '' : money(l.filledPriceMinor);
  const says = money(l.unitPriceMinor);
  switch (state) {
    case 'same':
      return both(`Agrees with the recorded prices for ${d}`, `Entspricht den erfassten Preisen für den ${d}`);
    case 'changed_after_fill':
      return both(`${filled} was taken over, the line says ${says}`, `Übernommen wurden ${filled}, auf der Zeile stehen ${says}`);
    case 'differs': {
      // The comparison and nothing else: not where the line's price came from, and not since when it differs.
      const now = money((a as Answer).priceMinor);
      return both(`The line says ${says}. The recorded prices now give ${now} for ${d}`, `Auf der Zeile stehen ${says}. Die erfassten Preise ergeben für den ${d} jetzt ${now}`);
    }
    case 'credit_of_invoice':
      return both(`Credit of invoice line ${(l.creditOf as { position: number }).position}: its price applies`, `Gutschrift zur Rechnungszeile ${(l.creditOf as { position: number }).position}: es gilt ihr Preis`);
    case 'credit_share':
      return both(`Credit of invoice line ${(l.creditOf as { position: number }).position}, by amount`, `Gutschrift zur Rechnungszeile ${(l.creditOf as { position: number }).position}, nach Betrag`);
    case 'no_price_yet':
      return both('This line has no price yet', 'Diese Zeile hat noch keinen Preis');
    case 'no_item':
      return both('Free line, without an item', 'Freie Zeile, ohne Artikel');
    case 'other_currency':
      return both(`The line says ${cur(l.unitPriceMinor, l.currency)}, the recorded price is ${cur((a as Answer).priceMinor, (a as Answer).currency)}`, `Die Zeile sagt ${cur(l.unitPriceMinor, l.currency)}, der erfasste Preis ist ${cur((a as Answer).priceMinor, (a as Answer).currency)}`);
    case 'not_priced': {
      const why = refusalWords(refusal, l.itemId);
      return both(`The recorded prices now give no price for this line${why.en}`, `Die erfassten Preise ergeben für diese Zeile jetzt keinen Preis${why.de}`);
    }
  }
}

function explainLine(ctx: WorkspaceContext, lineId: string): Result {
  const l = readLine(ctx, lineId);
  if (l === undefined) return err('not_found', { lineId });
  const lineView = (state: LineState, words: Words, body: object, refusal?: Result): Result =>
    ok({
      ...body,
      line: {
        id: l.id,
        documentKind: l.documentKind,
        documentId: l.documentId,
        position: l.position,
        unitPriceMinor: l.unitPriceMinor,
        currency: l.currency,
        quantityMilli: l.quantityMilli,
        ...(l.discount !== null ? { discount: l.discount } : {}),
        state,
        ...(l.filledPriceMinor !== null ? { filledPriceMinor: l.filledPriceMinor } : {}),
        ...(l.filledAt !== null ? { filledAt: l.filledAt } : {}),
        ...(l.creditOf !== null ? { creditOf: l.creditOf } : {}),
        ...(refusal !== undefined ? { error: (refusal as { error?: string }).error } : {}),
        words,
      },
    });
  const view = (state: RecordedState, a: Answer | null, dayFrom?: DayFrom, refusal?: Result): Result =>
    lineView(state, lineWords(l, state, a, refusal), { from: 'recorded', ...(a === null ? { steps: [], notUsed: [] } : { ...a }), ...(dayFrom !== undefined ? { dayFrom } : {}) }, refusal);
  /** What was calculated for `of`, as it was stored. */
  const stored = (of: StoredLineFacts, t: Explained): object => ({
    from: 'stored', itemId: of.itemId, day: t.day, priceMinor: t.priceMinor, currency: t.currency, unit: t.unit, quantityMilli: t.quantityMilli, source: t.source, steps: t.steps, notUsed: t.notUsed,
  });
  if (l.creditOf !== null) {
    // A credit by amount stores one unit at the credited part, so the invoice price is claimed only where it stands.
    const billed = ctx.store.db
      .prepare('SELECT id, unit_price_minor AS price FROM document_line WHERE workspace_id = ? AND document_id = ? AND position = ?')
      .get(ctx.workspaceId, l.creditOf.documentId, l.creditOf.position) as { id: string; price: number } | undefined;
    if (billed?.price !== l.unitPriceMinor) return view('credit_share', null);
    // D04.2: the steps of the invoice line, with that line's own sentence, so steps never end at another price unsaid.
    const invoiced = readLine(ctx, billed.id) as StoredLineFacts;
    const t = invoiced.itemId === null ? undefined : readTrace(ctx, invoiced.traceId);
    if (t === undefined) return view('credit_of_invoice', null);
    const own = lineWords(l, 'credit_of_invoice', null);
    const its = tracedWords(invoiced, t, tracedState(invoiced, t));
    return lineView('credit_of_invoice', both(`${own.en}. ${its.en}`, `${own.de}. ${its.de}`), stored(invoiced, t));
  }
  if (l.priceOpen) return view('no_price_yet', null);
  if (l.itemId === null) return view('no_item', null);
  const trace = readTrace(ctx, l.traceId);
  if (trace !== undefined) {
    const state = tracedState(l, trace);
    return lineView(state, tracedWords(l, trace, state), stored(l, trace));
  }

  const stamp = stampOfColumns(l.unit, l.unitNum, l.unitDen, stockUnitOf(ctx, l.itemId));
  let first: { a: Answer; from: DayFrom } | null = null;
  let refusal: Result | null = null;
  for (const { day: at, from } of l.days) {
    const res = answer(
      ctx,
      {
        itemId: l.itemId,
        contactId: l.contactId,
        at,
        quantityMilli: l.quantityMilli,
        ...(stamp.kind === 'unit' ? { unit: stamp.unit, unitNum: stamp.num, unitDen: stamp.den } : {}),
        ...(l.forCredit ? { forCredit: true } : {}),
      },
      true,
    );
    if (!res.ok) {
      refusal ??= res;
      continue;
    }
    const a = res as unknown as Answer;
    if (a.currency === l.currency && a.priceMinor === l.unitPriceMinor) {
      first = { a, from };
      break;
    }
    first ??= { a, from };
  }
  if (first === null) return view('not_priced', null, undefined, refusal ?? err('no_day'));
  const { a, from } = first;
  const changed = l.filledPriceMinor !== null && l.filledPriceMinor !== l.unitPriceMinor;
  if (changed) return view('changed_after_fill', a, from);
  if (a.currency !== l.currency) return view('other_currency', a, from);
  if (a.priceMinor === l.unitPriceMinor) return view('same', a, from);
  return view('differs', a, from);
}

const QUESTION_FIELDS = ['itemId', 'contactId', 'at', 'unit', 'unitNum', 'unitDen', 'quantityMilli', 'warehouseId', 'forCredit'] as const;

/** `price_explain`: the steps of a stored line (`lineId`), or of a question (an item, for whom, when, how much). */
export function explainPrice(ctx: WorkspaceContext, input: PriceExplainInput): Result {
  const { lineId, rules, ...asks } = input;
  let question = asks;
  if (rules !== undefined && rules !== null && !Array.isArray(rules)) return err('invalid_input', { field: 'rules' });
  const tries = Array.isArray(rules) && rules.length > 0;
  const byLine = typeof lineId === 'string' && lineId.length > 0;
  const asked = QUESTION_FIELDS.filter((k) => question[k] !== undefined && question[k] !== null);
  if (byLine) {
    if (tries) return err('invalid_input', { field: 'rules', reason: 'drafts are tried on a question, not on a stored line' });
    if (asked.length > 0) return err('invalid_input', { field: asked[0] as string, reason: 'either lineId or a question' });
    const right = ctx.capabilities.assert('read_sales');
    return right.ok ? explainLine(ctx, lineId) : right;
  }
  if (typeof question.itemId !== 'string' || question.itemId.length === 0) return err('invalid_input', { field: 'itemId', reason: 'lineId or itemId' });
  let drafts: PriceRuleDraft[] | undefined;
  if (tries) {
    const named = namedDrafts(ctx, rules);
    if (!named.ok) return named;
    drafts = (named as unknown as { drafts: PriceRuleDraft[] }).drafts;
    // One question, one customer: the base price and the drafts both read the contact that is left after a merge.
    if (typeof question.contactId === 'string' && question.contactId.length > 0) question = { ...question, contactId: survivorOf(ctx, question.contactId) };
  }
  const res = answer(ctx, question, false, drafts);
  return res.ok ? ok({ ...res, dayFrom: typeof question.at === 'string' && question.at.length > 0 ? 'asked' : 'today' }) : res;
}
