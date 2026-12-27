/**
 * D04.4a (spec §4.1, §4.9): THE ARITHMETIC OF PRICE RULES, steps 2 to 4 and 6, and nothing else.
 *
 * Pure: no database, no clock, no words. It gets the answer of the resolver (step 1) and rules that already say whether
 * they fit the customer, the item and the day, and answers the price, the rules that made it and why each other did not.
 * The price is an exact fraction (BigInt) from step 2 on and is rounded once, at the end.
 */
export const RULE_STEPS = ['customer', 'discount', 'surcharge'] as const;
export type RuleStep = (typeof RULE_STEPS)[number];
export const RULE_KINDS = ['percent', 'amount', 'price'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export type Combine = 'best' | 'chain' | 'sum';

/** One unit holds `num / den` of the item's main unit. */
export interface Factor {
  num: number;
  den: number;
}

/** Why a rule did not count. The first seven are facts the caller found; the others are found here. */
export const RULE_NOT_USED = [
  'not_this_customer', 'not_this_item', 'excluded', 'not_yet', 'ended',
  'return_price', 'own_price', 'net_price', 'other_currency', 'other_unit', 'quantity', 'would_cost_more', 'changes_nothing', 'same_price', 'better_rule',
] as const;
export type RuleNotUsed = (typeof RULE_NOT_USED)[number];

export interface RuleValue {
  valueMinor: number | null;
  valueBp: number | null;
}

export interface RuleTerms extends RuleValue {
  id: string;
  /** The older of two rules has the lower number (never a day, never an id). */
  seq: number;
  step: RuleStep;
  kind: RuleKind;
  net: boolean;
  alsoOnNet: boolean;
  /** Amount and price only. */
  currency: string | null;
  /** The unit of the amount or price; undefined: the item has no such unit. */
  factor: Factor | undefined;
  /** From how much, in the scale's own unit (undefined: the item has none). Empty: always. */
  scale: (RuleValue & { from: number })[];
  scaleFactor: Factor | undefined;
  /** It does not fit the question at all. */
  blocked?: RuleNotUsed;
}

export interface RuleQuestion {
  baseMinor: number;
  currency: string;
  quantityMilli: number;
  /** The unit the base is stated in, as the line holds it. */
  factor: Factor;
  /** The base came from the customer's own list. */
  ownPrice: boolean;
  /** The base is the credit price of a return: no rule touches it. */
  creditPrice: boolean;
}

export interface RuleSettings {
  combineCustomer: Combine;
  combineDiscount: Combine;
  customerDiscountOnOwn: boolean;
  roundToFive: boolean;
}

export interface RuleUsed {
  id: string;
  /** The value that counted: the rule's own, or the one of the row its scale reached. */
  value: RuleValue;
  /** From how much that row counts. */
  from?: number;
  /** The price before and after, each rounded to the Rappen for showing. */
  beforeMinor: number;
  afterMinor: number;
}

export interface RuleResult {
  priceMinor: number;
  used: RuleUsed[];
  notUsed: { id: string; reason: RuleNotUsed; from?: number }[];
  /** The price before the rounding to five moved it. */
  roundedFrom?: number;
}

interface Fraction {
  n: bigint;
  d: bigint;
}
const ZERO: Fraction = { n: 0n, d: 1n };
const whole = (v: number): Fraction => ({ n: BigInt(v), d: 1n });
function lowest(f: Fraction): Fraction {
  let [a, b] = [f.n < 0n ? -f.n : f.n, f.d];
  while (b !== 0n) [a, b] = [b, a % b];
  return a <= 1n ? f : { n: f.n / a, d: f.d / a };
}
const plus = (a: Fraction, b: Fraction): Fraction => lowest({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
const times = (a: Fraction, n: bigint, d: bigint): Fraction => lowest({ n: a.n * n, d: a.d * d });
const compare = (a: Fraction, b: Fraction): number => {
  const diff = a.n * b.d - b.n * a.d;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
};
const floored = (a: Fraction): Fraction => (a.n < 0n ? ZERO : a);
/** A price is never below 0, so half away from zero is half up. */
const rounded = (a: Fraction, step = 1n): number => Number(((2n * a.n + a.d * step) / (2n * a.d * step)) * step);

export function applyPriceRules(q: RuleQuestion, rules: readonly RuleTerms[], s: RuleSettings): RuleResult {
  const base = whole(q.baseMinor);
  let price = base;
  let net = false;
  const used: RuleUsed[] = [];
  const notUsed: RuleResult['notUsed'] = [];

  for (const step of RULE_STEPS) {
    type Candidate = { rule: RuleTerms; value: RuleValue; from?: number };
    const skip = (rule: RuleTerms, reason: RuleNotUsed, from?: number): void => void notUsed.push({ id: rule.id, reason, ...(from !== undefined ? { from } : {}) });
    const candidates: Candidate[] = [];
    for (const rule of rules.filter((r) => r.step === step).sort((a, b) => a.seq - b.seq)) {
      if (rule.blocked !== undefined) skip(rule, rule.blocked);
      else if (q.creditPrice) skip(rule, 'return_price');
      else if (step === 'customer' && q.ownPrice && !s.customerDiscountOnOwn) skip(rule, 'own_price');
      else if (net && !rule.alsoOnNet) skip(rule, 'net_price');
      else if (rule.kind !== 'percent' && rule.currency !== q.currency) skip(rule, 'other_currency');
      else if ((rule.kind !== 'percent' && rule.factor === undefined) || (rule.scale.length > 0 && rule.scaleFactor === undefined)) skip(rule, 'other_unit');
      else if (rule.scale.length === 0) candidates.push({ rule, value: rule });
      else {
        // quantity x U >= from x S, in whole numbers with both factors.
        const f = rule.scaleFactor as Factor;
        const reached = rule.scale.filter((r) => BigInt(q.quantityMilli) * BigInt(q.factor.num) * BigInt(f.den) >= BigInt(r.from) * BigInt(q.factor.den) * BigInt(f.num));
        if (reached.length === 0) skip(rule, 'quantity', Math.min(...rule.scale.map((r) => r.from)));
        else {
          const row = reached.reduce((a, b) => (b.from > a.from ? b : a));
          candidates.push({ rule, value: row, from: row.from });
        }
      }
    }

    /** An amount or price per R, per one unit of the line. */
    const perUnit = (c: Candidate): Fraction => {
      const f = c.rule.factor as Factor;
      return times(whole(c.value.valueMinor as number), BigInt(q.factor.num) * BigInt(f.den), BigInt(q.factor.den) * BigInt(f.num));
    };
    const after = (c: Candidate, basis: Fraction): Fraction => {
      if (c.rule.kind === 'price') return perUnit(c);
      return floored(plus(price, c.rule.kind === 'percent' ? times(basis, BigInt(c.value.valueBp as number), 10_000n) : perUnit(c)));
    };
    /** Why its result does not count beside the price so far; a net price also counts when it changes nothing. */
    const useless = (c: Candidate, result: Fraction): RuleNotUsed | undefined => {
      const d = compare(result, price);
      if (d === 0) return c.rule.kind === 'price' && c.rule.net ? undefined : 'changes_nothing';
      return c.rule.kind === 'price' && d > 0 ? 'would_cost_more' : undefined;
    };
    const take = (c: Candidate, result: Fraction): void => {
      used.push({ id: c.rule.id, value: { valueMinor: c.value.valueMinor, valueBp: c.value.valueBp }, ...(c.from !== undefined ? { from: c.from } : {}), beforeMinor: rounded(price), afterMinor: rounded(result) });
      price = result;
      if (c.rule.kind === 'price' && c.rule.net) net = true;
    };
    /** The lowest result counts, the older rule on a tie: the candidates stand oldest first. */
    const takeLowest = (list: Candidate[]): void => {
      let win: { c: Candidate; result: Fraction } | undefined;
      const counting: { c: Candidate; result: Fraction }[] = [];
      for (const c of list) {
        const result = after(c, price);
        const why = useless(c, result);
        if (why !== undefined) {
          skip(c.rule, why, c.from);
          continue;
        }
        counting.push({ c, result });
        if (win === undefined || compare(result, win.result) < 0) win = { c, result };
      }
      for (const { c, result } of counting) if (win !== undefined && c !== win.c) skip(c.rule, compare(result, win.result) === 0 ? 'same_price' : 'better_rule', c.from);
      if (win !== undefined) take(win.c, win.result);
    };

    const combine = step === 'customer' ? s.combineCustomer : step === 'discount' ? s.combineDiscount : 'chain';
    if (combine === 'best') {
      takeLowest(candidates);
      continue;
    }
    takeLowest(candidates.filter((c) => c.rule.kind === 'price'));
    const basis = price;
    for (const c of candidates.filter((x) => x.rule.kind !== 'price')) {
      if (net && !c.rule.alsoOnNet) {
        skip(c.rule, 'net_price');
        continue;
      }
      const result = after(c, combine === 'sum' ? basis : price);
      const why = useless(c, result);
      if (why !== undefined) skip(c.rule, why, c.from);
      else take(c, result);
    }
  }

  // Without a rule the base stands, untouched by any rounding.
  if (used.length === 0) return { priceMinor: q.baseMinor, used, notUsed };
  const exact = rounded(price);
  if (!s.roundToFive || q.currency !== 'CHF') return { priceMinor: exact, used, notUsed };
  const five = rounded(price, 5n);
  // Rounding never turns a rule round, and never makes a price 0.
  const side = compare(price, base);
  const turned = (side <= 0 && five > q.baseMinor) || (side >= 0 && five < q.baseMinor) || (five === 0 && price.n !== 0n);
  return turned || five === exact ? { priceMinor: exact, used, notUsed } : { priceMinor: five, used, notUsed, roundedFrom: exact };
}
