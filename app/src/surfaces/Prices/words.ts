/** The figures and words of the page: a price with its unit, a step of the engine as a step of the staircase, a reason why not. */
import type { ReactNode } from 'react';

import type { StairLoser, StairStep } from '../../components/PriceStairs';
import { formatDate, formatMoney, type I18n } from '../../i18n';
import { per, unitWord } from '../Items/page/itemFields';
import type { Asked, Facts, NotUsed, Rule, Step } from './facts';
import { qtyWords } from './question';

type T = I18n['t'];

/** «1'234.50», the currency only where it is another one than the answer's. */
export function amount(minor: number, currency: string, beside?: string): string {
  const full = formatMoney(minor, currency).replace('-', '−');
  return beside !== undefined && beside !== currency ? full : full.slice(currency.length + 1);
}
export const signed = (minor: number, currency: string): string => `${minor > 0 ? '+' : ''}${amount(minor, currency)}`;
/** «100 m», or the number alone for an item without a unit. */
export const qtyOf = (t: T, milli: number, unit: string | null | undefined): string => `${qtyWords(milli)} ${unitWord(t, unit)}`.trim();
export const priceOf = (t: T, x: Asked, beside: string): string => (x.minor === null ? t('prices.when.noPrice') : amount(x.minor, x.currency, beside));

const pct = (bp: number): string => `${bp > 0 ? '+' : ''}${String(bp / 100).replace('-', '−')} %`;

interface Room {
  t: T;
  locale: string;
  facts: Facts;
  mainUnit: string | null;
}

const ruleOf = (facts: Facts, x: { priceRowId?: string; priceListId?: string }): Rule | undefined => facts.rules.find((r) => r.id === x.priceRowId) ?? facts.rules.find((r) => r.priceListId !== undefined && r.priceListId === x.priceListId);

function nameOf({ t, locale, facts }: Room, x: Step | NotUsed): string {
  if (x.source === 'item' || x.source === 'base') return t('prices.stairs.itemPrice');
  if (x.source === 'parts') return t('prices.stairs.setPrice');
  const rule = ruleOf(facts, x);
  return rule === undefined ? (locale.startsWith('de') ? x.name.de : x.name.en) : t('prices.stairs.listPrice', { name: rule.name });
}

/** Why this price and no other, only where another lost to it: a less exact one, or a dearer group. */
function howOf({ t, facts }: Room, s: Step, own: boolean): { how?: string } {
  const lost = lostOf(facts, own);
  // What is built on it is what won; a change of unit is not.
  if (facts.price.minor === null || facts.steps.slice(facts.steps.indexOf(s) + 1).some((x) => x.kind !== 'unit')) return {};
  if (facts.lowestGroup && ruleOf(facts, s)?.who.segment !== undefined && lost.some((x) => x.reason === 'other_segment')) return { how: t('prices.stairs.lowestGroup') };
  return lost.some((x) => x.reason === 'more_specific' || x.reason === 'item_before_group') ? { how: t('prices.stairs.nearest') } : {};
}

/** Every step has its price per unit asked: then all figures are in that one unit, and a change of unit is no step. */
const oneUnit = ({ steps, price }: Facts): boolean => steps.every((s) => s.kind === 'unit' || s.perUnit === price.unit || s.asked !== undefined);

/**
 * All figures per unit asked, what a price list says in its own unit small below: «37.00», «1.48 je m (1 Bund = 25 m)». Where that does not
 * come out in whole Rappen (10.90 per kg, asked per piece), every price keeps its own unit and the change of unit is a step of its own.
 * `place` then puts them on one height: the ratio of the two prices the engine names beside that change.
 */
export function stairsOf(room: Room, ruleLink: (name: string) => ReactNode, own = true): StairStep[] {
  const { t, facts, mainUnit } = room;
  const { price } = facts;
  const one = oneUnit(facts);
  const steps = one ? facts.steps.filter((s) => s.kind !== 'unit') : facts.steps;
  /** The first price a list says in another unit: how the two units hang together stands there, once. */
  const inOther = one ? steps.find((s) => s.asked !== undefined && s.kind !== 'percent') : undefined;
  const none = price.minor === null;
  let scale = 1;
  const places: number[] = [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i]!;
    places[i] = (one ? (s.asked?.afterMinor ?? s.afterMinor) : s.afterMinor) * scale;
    if (s.kind === 'unit' && s.beforeMinor !== null && s.beforeMinor > 0) scale *= s.afterMinor / s.beforeMinor;
  }
  const inUnit = (said: string, unit: string | null) => (one || unit === price.unit ? said : per(t, said, unit));
  /** «1 Bund = 100 m»; a factor that is no such number stays in whole ones: «3 Rollen = 7 m». The larger unit first, whichever way the price went. */
  const factorOf = (s: Step, from: string | null): string => {
    const f = s.factor ?? { num: 1, den: 1 };
    const [large, small, n, d] = f.num >= f.den ? [s.perUnit, from, f.num, f.den] : [from, s.perUnit, f.den, f.num];
    const [ones, many] = (n * 1000) % d === 0 ? [1000, (n * 1000) / d] : [d * 1000, n * 1000];
    return t('prices.stairs.factor', { one: qtyOf(t, ones, large), many: qtyOf(t, many, small) });
  };
  /** The price as its list says it, where that is another unit than the figure above. A percent has none. */
  const stated = (s: Step): string | null => {
    const minor = s.kind === 'percent' ? undefined : s.kind === 'amount' ? s.amountMinor : s.afterMinor;
    if (!one || none || s.asked === undefined || minor === undefined) return null;
    const said = per(t, s.kind === 'amount' ? signed(minor, price.currency) : amount(minor, price.currency), s.perUnit);
    const turn = s === inOther ? facts.steps.slice(facts.steps.indexOf(s)).find((x) => x.kind === 'unit') : undefined;
    return turn === undefined ? said : `${said} (${factorOf(turn, s.perUnit)})`;
  };
  return steps.map((s, i) => {
    const first = steps[i - 1];
    const [after, change] = one && s.asked !== undefined ? [s.asked.afterMinor, s.asked.effectMinor] : [s.afterMinor, s.effectMinor];
    const effect = none || change === null ? null : signed(change, price.currency);
    // Without a price there is no figure and no height: the steps say what counts, and nothing is drawn.
    const base = { id: String(facts.steps.indexOf(s)), after: none ? '–' : inUnit(amount(after, price.currency), s.perUnit), ...(effect === null ? {} : { effect, effectAlone: inUnit(effect, s.perUnit) }), place: none ? null : places[i]! };
    if (s.kind === 'unit') {
      return { ...base, name: t('prices.stairs.unit'), how: t('prices.stairs.converted'), rule: factorOf(s, first?.perUnit ?? mainUnit) };
    }
    const name = nameOf(room, s);
    const note = [
      stated(s),
      s.bp === undefined ? null : pct(s.bp),
      s.minQtyMilli === undefined ? null : t('prices.stairs.from', { quantity: qtyOf(t, s.minQtyMilli, ruleOf(facts, s)?.unit ?? mainUnit) }),
      s.validFrom === undefined ? null : t('prices.stairs.since', { day: formatDate(s.validFrom) }),
      s.validTo === undefined ? null : t('prices.stairs.until', { day: formatDate(s.validTo) }),
    ].filter((x) => x !== null).join(', ');
    const words = { ...base, ...(note === '' ? {} : { note }) };
    if (s.kind === 'sum') return { ...words, name: t('prices.stairs.sum'), rule: name };
    if (s.kind === 'price') return { ...words, name: t('prices.stairs.price'), ...howOf(room, s, own), rule: ruleLink(name) };
    const less = (s.effectMinor ?? s.bp ?? s.amountMinor ?? 0) <= 0;
    const onSum = first?.kind === 'sum';
    return { ...words, name: t(less ? 'prices.stairs.minus' : 'prices.stairs.plus'), how: t(onSum ? 'prices.stairs.onSum' : 'prices.stairs.onItem'), rule: onSum && s.source === 'item' ? t('prices.stairs.setDiscount') : ruleLink(name) };
  });
}

/** `own` false: the item's own price was never entered, so it is none, and lost to nothing. */
const lostOf = (facts: Facts, own: boolean): NotUsed[] => facts.notUsed.filter((x) => own || x.source !== 'item' || x.priceMinor !== 0);

/** The prices of one list that wait for a larger quantity: the nearer quantity first. Every other order is the engine's. */
function nearerFirst(list: readonly NotUsed[]): NotUsed[] {
  const of = (x: NotUsed) => (x.reason === 'quantity' ? `${x.priceListId} ${x.perUnit}` : null);
  const taken = new Map<string, number>();
  return list.map((x) => {
    const key = of(x);
    if (key === null) return x;
    const n = taken.get(key) ?? 0;
    taken.set(key, n + 1);
    return list.filter((y) => of(y) === key).sort((a, b) => (a.minQtyMilli ?? 0) - (b.minQtyMilli ?? 0))[n]!;
  });
}

/** What a price that did not count would have given: «36.00», «−8 %», with its unit where that is another one. `stated`: as its list says it. */
function wouldBe({ t, facts }: Room, x: NotUsed): { price?: string; stated?: string } {
  const unit = x.perUnit === undefined ? facts.price.unit : x.perUnit;
  const money = x.priceMinor ?? x.amountMinor;
  if (money === undefined) return x.bp === undefined ? {} : { price: pct(x.bp) };
  const one = oneUnit(facts);
  const say = (minor: number) => `${x.priceMinor === undefined && minor > 0 ? '+' : ''}${amount(minor, x.currency ?? facts.price.currency, facts.price.currency)}`;
  const said = say(money);
  if (one && x.askedMinor !== undefined) return { price: say(x.askedMinor), stated: per(t, said, unit) };
  // Where the steps go from one unit to another, a price names its own.
  return { price: !one || unit !== facts.price.unit ? per(t, said, unit) : said };
}

/** The prices that count once a second person has said yes, the nearest day first. */
export const waitingOf = (room: Room): { key: string; from: string | null; name: string; price: string | undefined }[] =>
  room.facts.notUsed
    .filter((x) => x.reason === 'waiting')
    .map((x, i) => ({ key: `w${i}`, from: x.from !== undefined && x.from > room.facts.price.day ? x.from : null, name: nameOf(room, x), price: wouldBe(room, x).price }))
    .sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));

/** The company takes the cheapest group of a customer, and this one is dearer: the one reason a person asks for. */
const dearer = ({ lowestGroup, price }: Facts, x: NotUsed): boolean => lowestGroup && price.minor !== null && x.priceMinor !== undefined && x.currency === price.currency && x.priceMinor > price.minor;

/** What did not count, and under which step: beside the price that did. */
export function losersOf(room: Room, own = true): { at: string; list: StairLoser[] } {
  const { t, facts, mainUnit } = room;
  const deciding = Math.max(0, facts.steps.findIndex((s) => s.source !== 'item' && s.source !== 'parts' && s.kind !== 'unit'));
  const list = nearerFirst(lostOf(facts, own)).map((x, i): StairLoser => {
    const why =
      x.reason === 'quantity' && x.minQtyMilli !== undefined
        ? t('prices.stairs.from', { quantity: qtyOf(t, x.minQtyMilli, ruleOf(facts, x)?.unit ?? mainUnit) })
        : x.reason === 'other_segment'
          ? t(dearer(facts, x) ? 'prices.stairs.cheaperGroup' : 'prices.stairs.otherGroup')
          : x.reason === 'waiting' && x.from !== undefined && x.from > facts.price.day
            ? t('prices.stairs.waitingFrom', { day: formatDate(x.from) })
            : t(`priceSteps.reason.${x.reason}`, { day: formatDate(x.reason === 'ended' ? (x.until ?? '') : (x.from ?? '')) });
    const { price, stated } = wouldBe(room, x);
    return { id: String(i), name: nameOf(room, x), ...(price === undefined ? {} : { price }), why: stated === undefined ? why : `${stated}, ${why}` };
  });
  return { at: String(deciding), list };
}
