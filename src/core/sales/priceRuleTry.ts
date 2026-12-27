/**
 * D04.4a (spec §4.9): WHAT A PRICE WOULD BE WITH THESE DRAFTS. `price_explain` with `rules`.
 *
 * The base is the resolver's answer; the arithmetic is `priceRuleMath.ts`. This module decides which drafts fit the
 * customer, the item and the day, and puts the result into words. It reads, stores nothing, and is reached only when
 * the caller names a draft: no document, list or deal asks it.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { stockUnitOf, unitFactor, unitsOn } from './itemUnits.js';
import { applyPriceRules, type Combine, type Factor, type RuleNotUsed, type RuleTerms } from './priceRuleMath.js';
import { priceRulesOn, readPriceRule, type AxisValue, type PriceRuleDraft } from './priceRuleStore.js';
import { both, day as dayWords, money, per, percent, qty, same, signed, type Words } from './priceWords.js';
import { segmentKey, segmentsOfContact, survivorOf } from './segmentLists.js';

export const PRICE_RULES_PER_QUESTION = 50;

/** The base price the drafts act on, as the resolver answered it. */
export interface DraftBase {
  itemId: string;
  contactId: string | null;
  day: string;
  priceMinor: number;
  currency: string;
  quantityMilli: number;
  unit: string | null;
  factor: Factor;
  ownPrice: boolean;
  creditPrice: boolean;
}

export interface RuleStepWords {
  step: 'customer' | 'discount' | 'surcharge' | 'round';
  kind: 'price' | 'percent' | 'amount' | 'round';
  source: 'rule';
  ruleId?: string;
  name: Words;
  bp?: number;
  amountMinor?: number;
  minQtyMilli?: number;
  validFrom?: string;
  validTo?: string;
  beforeMinor: number;
  effectMinor: number;
  afterMinor: number;
  perUnit: string | null;
  words: Words;
}

export interface RuleNotUsedWords {
  reason: RuleNotUsed;
  source: 'rule';
  ruleId: string;
  name: Words;
  minQtyMilli?: number;
  from?: string;
  until?: string;
  words: Words;
}

export interface DraftAnswer {
  priceMinor: number;
  basePriceMinor: number;
  steps: RuleStepWords[];
  notUsed: RuleNotUsedWords[];
  rules: { id: string; used: boolean; empty?: PriceRuleDraft['empty']; actsOnOwnPrice?: true }[];
}

/** The drafts a caller named, once each, complete; or why the question cannot be asked. */
export function namedDrafts(ctx: WorkspaceContext, ids: readonly unknown[]): Result {
  if (!priceRulesOn(ctx)) return err('setting_off', { setting: 'items.price.rules' });
  const wanted = [...new Set(ids)];
  if (!wanted.every((id): id is string => typeof id === 'string' && id.length > 0)) return err('invalid_input', { field: 'rules' });
  if (wanted.length > PRICE_RULES_PER_QUESTION) return err('price_rule_too_many', { max: PRICE_RULES_PER_QUESTION });
  const drafts: PriceRuleDraft[] = [];
  for (const id of wanted) {
    const draft = readPriceRule(ctx, id);
    if (draft === undefined) return err('not_found', { ruleId: id });
    if (draft.state !== 'draft') return err('price_rule_not_a_draft', { ruleId: id, state: draft.state });
    if (draft.open.length > 0) return err('price_rule_open', { ruleId: id, open: draft.open });
    drafts.push(draft);
  }
  return ok({ drafts });
}

/** What the item answers to on every axis of «what». */
function itemAxes(ctx: WorkspaceContext, itemId: string): (v: AxisValue) => boolean {
  const db = ctx.store.db;
  const item = db.prepare('SELECT category_id, price_group, discount_group FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as
    | { category_id: string | null; price_group: string | null; discount_group: string | null }
    | undefined;
  // The category and every one above it (bounded: a broken tree must not hang a price).
  const categories = new Set<string>();
  const parent = db.prepare('SELECT parent_id AS p FROM item_category WHERE workspace_id = ? AND id = ?');
  for (let id = item?.category_id ?? null; id !== null && !categories.has(id); id = (parent.get(ctx.workspaceId, id) as { p: string | null } | undefined)?.p ?? null) categories.add(id);
  const first = db.prepare('SELECT supplier_contact_id AS s FROM supplier_item_preference WHERE workspace_id = ? AND item_id = ? AND rank = 1').get(ctx.workspaceId, itemId) as { s: string } | undefined;
  const supplier = first === undefined ? null : survivorOf(ctx, first.s);
  return ({ axis, value }) => {
    switch (axis) {
      case 'item':
        return value === itemId;
      case 'category':
        return categories.has(value);
      case 'price_group':
        return item?.price_group === value;
      case 'discount_group':
        return item?.discount_group === value;
      case 'supplier':
        return supplier !== null && survivorOf(ctx, value) === supplier;
      default:
        return false;
    }
  };
}

/** Whether a rule fits this customer (its contact or one merged into it, or one of its segments). */
function customerAxes(ctx: WorkspaceContext, contactId: string | null): (v: AxisValue) => boolean {
  const segments = new Set(contactId === null ? [] : segmentsOfContact(ctx, contactId).map(segmentKey));
  return ({ axis, value }) => (axis === 'segment' ? segments.has(segmentKey(value)) : contactId !== null && survivorOf(ctx, value) === contactId);
}

/** Whether a rule can reach the item and the customer named; what is not named does not narrow. For the list. */
export function ruleReaches(ctx: WorkspaceContext, named: { itemId?: string; contactId?: string }): (r: PriceRuleDraft) => boolean {
  const customer = named.contactId === undefined ? () => true : customerAxes(ctx, survivorOf(ctx, named.contactId));
  const item = named.itemId === undefined ? undefined : itemAxes(ctx, named.itemId);
  return (r) => (r.whoAll || r.who.some(customer)) && (item === undefined || !misses(r, item));
}

/** The item is not among what the rule names, or it is excepted. */
function misses(r: PriceRuleDraft, item: (v: AxisValue) => boolean): RuleNotUsed | undefined {
  // One axis: any value. Several axes: each of them.
  if (!r.whatAll && ![...new Set(r.what.map((v) => v.axis))].every((axis) => r.what.some((v) => v.axis === axis && item(v)))) return 'not_this_item';
  return r.except.some(item) ? 'excluded' : undefined;
}

/** Why a draft does not fit the question at all, or undefined. */
function blockedBy(r: PriceRuleDraft, day: string, customer: (v: AxisValue) => boolean, item: (v: AxisValue) => boolean): RuleNotUsed | undefined {
  if (!r.whoAll && !r.who.some(customer)) return 'not_this_customer';
  const missed = misses(r, item);
  if (missed !== undefined) return missed;
  if (r.validFrom !== null && r.validFrom > day) return 'not_yet';
  if (r.validTo !== null && r.validTo < day) return 'ended';
  return undefined;
}

const WHY: Record<Exclude<RuleNotUsed, 'not_yet' | 'ended' | 'quantity'>, Words> = {
  not_this_customer: both('not for this customer', 'nicht für diese Kundschaft'),
  not_this_item: both('not for this item', 'nicht für diesen Artikel'),
  excluded: both('this item is excluded', 'dieser Artikel ist ausgenommen'),
  return_price: both('the credit price applies to a return', 'bei einer Rücknahme gilt der Rücknahmepreis'),
  own_price: both('the customer has a price of their own', 'die Kundschaft hat einen eigenen Preis'),
  net_price: both('a net price applies', 'es gilt ein Nettopreis'),
  other_currency: both('recorded in another currency', 'in einer anderen Währung erfasst'),
  other_unit: both('this item does not have its unit', 'diesen Artikel gibt es nicht in dieser Einheit'),
  would_cost_more: both('the price would be higher', 'der Preis wäre höher'),
  changes_nothing: both('changes nothing', 'ändert nichts'),
  same_price: both('an older rule gives the same price', 'eine ältere Regel ergibt denselben Preis'),
  better_rule: both('another rule gives a lower price', 'eine andere Regel ergibt einen tieferen Preis'),
};

/** The price with these drafts, its further steps and why each other draft did not count. */
export function applyDrafts(ctx: WorkspaceContext, base: DraftBase, drafts: readonly PriceRuleDraft[]): DraftAnswer {
  const customer = customerAxes(ctx, base.contactId);
  const item = itemAxes(ctx, base.itemId);
  const stock = stockUnitOf(ctx, base.itemId);
  const units = unitsOn(ctx);
  // The line's own unit counts with the line's own factor (its stamp), every other one with the item's. While further
  // units are off an item has its main unit only, for a rule as for a row of a price list.
  const factorOf = (unit: string | null): Factor | undefined =>
    !units && unit !== null && unit !== stock ? undefined : unit !== null && unit === base.unit ? base.factor : unitFactor(ctx, base.itemId, unit, { at: base.day });
  const terms = drafts.map((r): RuleTerms => {
    const blocked = blockedBy(r, base.day, customer, item);
    return {
      id: r.id, seq: r.seq, step: r.step as RuleTerms['step'], kind: r.kind as RuleTerms['kind'], net: r.net, alsoOnNet: r.alsoOnNet,
      valueMinor: r.valueMinor, valueBp: r.valueBp, currency: r.currency, factor: factorOf(r.unit),
      scale: (r.scale?.rows ?? []).map((x) => ({ from: x.from, valueMinor: x.valueMinor ?? null, valueBp: x.valueBp ?? null })),
      scaleFactor: factorOf(r.scale?.unit ?? null),
      ...(blocked !== undefined ? { blocked } : {}),
    };
  });
  const result = applyPriceRules(
    { baseMinor: base.priceMinor, currency: base.currency, quantityMilli: base.quantityMilli, factor: base.factor, ownPrice: base.ownPrice, creditPrice: base.creditPrice },
    terms,
    {
      combineCustomer: getSetting<Combine>(ctx, 'items.price.combine_customer'),
      combineDiscount: getSetting<Combine>(ctx, 'items.price.combine_discount'),
      customerDiscountOnOwn: getSetting<string>(ctx, 'items.price.customer_discount_on_own') === 'yes',
      roundToFive: getSetting<string>(ctx, 'items.price.round') === 'five',
    },
  );

  const byId = new Map(drafts.map((r) => [r.id, r]));
  const u = per(base.unit ?? stock);
  const from = (r: PriceRuleDraft, milli: number): Words => {
    const unit = r.scale?.unit ?? stock;
    const amount = `${qty(milli)}${unit === null ? '' : ` ${unit}`}`;
    return both(`from ${amount}`, `ab ${amount}`);
  };
  const steps = result.used.map((x): RuleStepWords => {
    const r = byId.get(x.id) as PriceRuleDraft;
    const effect = x.afterMinor - x.beforeMinor;
    const terms = x.from === undefined ? same('') : from(r, x.from);
    const name = both(`${r.name}${x.from === undefined ? '' : `, ${terms.en}`}`, `${r.name}${x.from === undefined ? '' : `, ${terms.de}`}`);
    const own = per(r.unit ?? stock);
    const inUnit = (r.unit ?? stock) === (base.unit ?? stock);
    const value = x.value.valueMinor as number;
    const by = (own: string): string =>
      r.kind === 'percent' ? `${percent(x.value.valueBp as number)} (${signed(effect)}) = `
        // An amount larger than the price takes only what is left.
        : r.kind === 'amount' ? (inUnit && !(x.afterMinor === 0 && effect !== value) ? `${signed(value)} = ` : `${signed(value)}${inUnit ? '' : own} (${signed(effect)}) = `)
          : inUnit ? '' : `${money(value)}${own} = `;
    return {
      step: r.step as RuleStepWords['step'], kind: r.kind as RuleStepWords['kind'], source: 'rule', ruleId: r.id, name,
      ...(r.kind === 'percent' ? { bp: x.value.valueBp as number } : r.kind === 'amount' ? { amountMinor: value } : {}),
      ...(x.from !== undefined ? { minQtyMilli: x.from } : {}),
      ...(r.validFrom !== null ? { validFrom: r.validFrom } : {}),
      ...(r.validTo !== null ? { validTo: r.validTo } : {}),
      beforeMinor: x.beforeMinor, effectMinor: effect, afterMinor: x.afterMinor, perUnit: base.unit,
      words: both(`${name.en}: ${by(own.en)}${money(x.afterMinor)}${u.en}`, `${name.de}: ${by(own.de)}${money(x.afterMinor)}${u.de}`),
    };
  });
  if (result.roundedFrom !== undefined) {
    steps.push({
      step: 'round', kind: 'round', source: 'rule', name: both('Rounded to 5 Rappen', 'Auf 5 Rappen gerundet'),
      beforeMinor: result.roundedFrom, effectMinor: result.priceMinor - result.roundedFrom, afterMinor: result.priceMinor, perUnit: base.unit,
      words: both(`Rounded to 5 Rappen: ${money(result.priceMinor)}${u.en}`, `Auf 5 Rappen gerundet: ${money(result.priceMinor)}${u.de}`),
    });
  }
  const notUsed = result.notUsed.map(({ id, reason, from: least }): RuleNotUsedWords => {
    const r = byId.get(id) as PriceRuleDraft;
    const why =
      reason === 'not_yet' ? both(`from ${dayWords(r.validFrom as string)}`, `ab ${dayWords(r.validFrom as string)}`)
        : reason === 'ended' ? both(`until ${dayWords(r.validTo as string)}`, `bis ${dayWords(r.validTo as string)}`)
          : reason === 'quantity' ? from(r, least as number)
            : reason === 'other_unit' && !units ? both('further units are switched off', 'weitere Einheiten sind ausgeschaltet')
              : WHY[reason];
    return {
      reason, source: 'rule', ruleId: id, name: same(r.name as string),
      ...(least !== undefined ? { minQtyMilli: least } : {}),
      ...(reason === 'not_yet' ? { from: r.validFrom as string } : {}),
      ...(reason === 'ended' ? { until: r.validTo as string } : {}),
      words: both(`${r.name}: ${why.en}`, `${r.name}: ${why.de}`),
    };
  });
  const used = new Set(result.used.map((x) => x.id));
  return {
    priceMinor: result.priceMinor,
    basePriceMinor: base.priceMinor,
    steps,
    notUsed,
    rules: drafts.map((r) => ({ id: r.id, used: used.has(r.id), ...(r.empty !== undefined ? { empty: r.empty } : {}), ...(r.actsOnOwnPrice === true ? { actsOnOwnPrice: true as const } : {}) })),
  };
}
