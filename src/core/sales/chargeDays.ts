/**
 * D03 US-D03.54: which day a shipping or packing charge states on an invoice, and with it which VAT rate it takes.
 *
 * A charge has no Lieferschein of its own, so its day is never looked up from what it stated once. Two cases, and no third:
 *  - what is due for the goods on THIS invoice goes with them: their first day, or none when they have none. Under
 *    `shipping_billed_on = each_invoice` goods of two VAT rates each take their share, as if billed one after the other;
 *  - what is still open for goods billed EARLIER (credited, cancelled, left off) belongs to one of the days goods of the order
 *    left. Is there one, that is it. Do they carry one rate and goods are on the invoice, it goes with those. Else the person
 *    says it (`chargeDay`, per VAT code where they differ): refused `charge_day_required` with the days to choose from. No relation is guessed.
 *
 * The line keeps the Lieferscheine of its day (`so_line_invoice.deliveries`); the issue guard compares them with what still
 * stands. A pure read. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { bookToday } from '../time/day.js';
import { lineGross } from './lineAmount.js';
import { isChargeLine, partOf, ruleChargePlan, SHIPPING_BILLED_ON_SETTING, SHIPPING_VAT_SPLIT_SETTING, shippingVatSplit, type ChargePart } from './orderInvoiceLink.js';
import { deliveriesOf, eraOf, type PlannedLine } from './orderSupplyDates.js';
import type { SoLineRow } from './salesOrders.js';

/** One line of a charge part: a quantity on one day. */
export interface DatedCharge {
  qty: number;
  supplyDate: string | null;
}

/** A day an open charge can belong to: `null` is no day of its own, the invoice date. */
interface Choice {
  day: string | null;
  deliveryNotes: string[];
  otherVatRate: boolean;
  /** The VAT codes of the open charge that can state it. */
  taxCodes: (string | null)[];
}

/** The Lieferscheine of an order's goods that still stand, by day. */
function notesByDay(ctx: WorkspaceContext, lines: readonly SoLineRow[]): Map<string, Map<string, { number: string; qty: number }>> {
  const days = new Map<string, Map<string, { number: string; qty: number }>>();
  for (const l of lines) {
    // The quote's stated date wins over the ship day (D164), for the charge too.
    if (isChargeLine(l) || (l.supply_date ?? null) !== null) continue;
    for (const p of deliveriesOf(ctx, l.id)) {
      const on = days.get(p.day) ?? new Map<string, { number: string; qty: number }>();
      on.set(p.id, { number: p.note, qty: (on.get(p.id)?.qty ?? 0) + p.qty });
      days.set(p.day, on);
    }
  }
  return days;
}

/** The first day among lines, or null when none has one. */
const firstDay = (goods: readonly PlannedLine[]): string | null => goods.map((g) => g.supplyDate).filter((d): d is string => d !== null).sort()[0] ?? null;

/**
 * The charge parts of an invoice with their days, or the question which day it is. `parts` is what the one charge rule bills
 * (`ruleChargeParts`), `goods` the lines of goods on the same invoice, `lines` the whole order, `docDay` the day the order
 * states for the whole document. `chargeDay` answers for every part, or per VAT code (`{ UST81: day, UST26: day }`).
 */
export function dateCharges(
  ctx: WorkspaceContext,
  lines: readonly SoLineRow[],
  goods: readonly PlannedLine[],
  parts: readonly ChargePart[],
  chargeDay: unknown,
  docDay: string | null,
): { refusal: Result } | { lines: (ChargePart & DatedCharge & Pick<PlannedLine, 'shipped'>)[] } {
  const byCode = typeof chargeDay === 'object' && chargeDay !== null && !Array.isArray(chargeDay) ? (chargeDay as Record<string, unknown>) : null;
  const isDay = (v: unknown): v is string | null => v === null || typeof v === 'string';
  if (chargeDay !== undefined && !isDay(chargeDay) && (byCode === null || Object.keys(byCode).length === 0 || !Object.values(byCode).every(isDay))) return { refusal: err('invalid_input', { field: 'chargeDay' }) };
  // A line without a day of its own is taxed on the document's, which the invoice takes from the order, else on its own.
  const undated = docDay ?? bookToday(ctx);
  const era = (day: string | null): string => eraOf(ctx, day ?? undated);
  const notes = notesByDay(ctx, lines);

  const each = getSetting<string>(ctx, SHIPPING_BILLED_ON_SETTING) === 'each_invoice';
  // One charge at the normal rate for goods of every code, billed a share per invoice: its open rest has no goods it belongs
  // to, so no day and no rate can be named for it. The company picks one of the two.
  const rates = new Set(lines.filter((l) => !isChargeLine(l) && (l.tax_code ?? null) !== null).map((l) => l.tax_code));
  if (each && parts.length > 0 && rates.size > 1 && shippingVatSplit(ctx) === 'normal_rate') {
    return { refusal: err('shipping_rules_conflict', { settings: { [SHIPPING_BILLED_ON_SETTING]: 'each_invoice', [SHIPPING_VAT_SPLIT_SETTING]: 'normal_rate' }, taxCodes: [...rates].sort() }) };
  }

  // The goods of this invoice, by the rate they carry, in the order they left.
  const groups: PlannedLine[][] = [];
  if (each) {
    const byEra = new Map<string, PlannedLine[]>();
    for (const g of [...goods].sort((a, b) => (a.supplyDate ?? undated).localeCompare(b.supplyDate ?? undated))) byEra.set(era(g.supplyDate), [...(byEra.get(era(g.supplyDate)) ?? []), g]);
    groups.push(...byEra.values());
  } else if (goods.length > 0) groups.push([...goods]);

  // What the rule bills of each charge and code with none of these goods, with the first group, with the first two, ...
  const due = (upTo: number): Map<string, number> => {
    const now = groups.slice(0, upTo).flat().map((g) => ({ line: g.line, qty: g.qty }));
    return new Map(ruleChargePlan(ctx, lines, now, new Map(), undefined, true).parts.map((p) => [JSON.stringify([p.line.id, p.taxCode]), p.qty]));
  };
  const steps = [...Array(groups.length + 1).keys()].map(due);

  // Every day the open rest of a code can belong to. Billed with every invoice, the share of a code goes with the goods of that
  // code; billed once, the whole charge went with the first goods, whatever their code. Goods billed without a Lieferschein or
  // a stated day have none.
  const goodsLines = lines.filter((l) => !isChargeLine(l));
  const scopeOf = (code: string | null): SoLineRow[] => {
    const own = each ? goodsLines.filter((l) => (l.tax_code ?? null) === code) : [];
    return own.length > 0 ? own : goodsLines;
  };
  const restOf = (code: string | null): { days: Set<string | null>; only: string | null | undefined } => {
    const scope = scopeOf(code);
    const here = goods.filter((g) => scope.some((l) => l.id === g.line.id));
    const days = new Set<string | null>([...notesByDay(ctx, scope).keys(), ...here.map((g) => g.supplyDate)]);
    for (const l of scope) {
      const billed = l.invoiced_qty + here.filter((g) => g.line.id === l.id).reduce((n, g) => n + g.qty, 0);
      if ((l.supply_date ?? null) !== null) {
        if (billed > 0) days.add((l.supply_date as string).slice(0, 10));
      } else if (billed > deliveriesOf(ctx, l.id).reduce((n, p) => n + p.qty, 0)) days.add(null);
    }
    // A share the call names before any goods of its code are billed has no day of its own, and nothing to ask.
    if (days.size === 0) days.add(null);
    const dated = [...days].filter((d): d is string => d !== null).sort();
    if (days.size === 1) return { days, only: [...days][0] as string | null };
    // All of one rate, beside goods of that rate: with those, on a day a delivery states where there is one, so that a draft
    // issued after a change of the rate keeps the rate of its delivery.
    const beside = goods.length === 0 ? undefined : (firstDay(here.length > 0 ? here : goods) ?? dated[0] ?? null);
    const eras = new Set([...days].map(era));
    return { days, only: beside !== undefined && eras.size === 1 && eras.has(era(beside)) ? beside : undefined };
  };

  const out: (ChargePart & DatedCharge & Pick<PlannedLine, 'shipped'>)[] = [];
  /** The rule plans one part per charge line and code, so each asks once. */
  const asks: { soLineId: string; description: string | null; taxCode: string | null; quantityMilli: number }[] = [];
  /** The codes with an open rest, and what each can say. */
  const rests = new Map<string | null, ReturnType<typeof restOf>>();
  for (const part of parts) {
    const at = JSON.stringify([part.line.id, part.taxCode]);
    const dated: DatedCharge[] = [];
    const put = (supplyDate: string | null, qty: number): void => {
      const same = dated.find((d) => d.supplyDate === supplyDate);
      if (same === undefined) dated.push({ supplyDate, qty });
      else same.qty += qty;
    };
    let left = part.qty;
    groups.forEach((g, k) => {
      const n = Math.min(left, Math.max(0, (steps[k + 1]?.get(at) ?? 0) - (steps[k]?.get(at) ?? 0)));
      if (n <= 0) return;
      put(firstDay(g), n);
      left -= n;
    });
    if (left > 0) {
      const code = part.taxCode ?? null;
      const rest = rests.get(code) ?? restOf(code);
      rests.set(code, rest);
      const said = byCode !== null ? byCode[code ?? ''] : chargeDay;
      const restDay = said !== undefined && rest.days.has(said as string | null) ? (said as string | null) : rest.only;
      if (restDay === undefined) {
        asks.push({ soLineId: part.line.id, description: part.line.description, taxCode: code, quantityMilli: left });
        continue;
      }
      put(restDay, left);
    }
    out.push(
      ...chargeByDay(part, dated.sort((a, b) => (a.supplyDate ?? '~').localeCompare(b.supplyDate ?? '~'))).map((d) => ({
        ...d,
        shipped: d.supplyDate === null ? [] : [...(notes.get(d.supplyDate)?.entries() ?? [])].map(([id, n]) => [id, n.qty] as [string, number]),
      })),
    );
  }
  const codes = [...rests.keys()];
  const choices: Choice[] = [...new Set([...rests.values()].flatMap((r) => [...r.days]))]
    .sort((a, b) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map((day) => ({
      day,
      deliveryNotes: day === null ? [] : [...(notes.get(day)?.values() ?? [])].map((n) => n.number),
      otherVatRate: era(day) !== era(null),
      taxCodes: codes.filter((c) => rests.get(c)?.days.has(day)),
    }));
  // What was said has to be an answer: a day of the choices, and in the per-code form one for its own code.
  const wrong = byCode !== null ? Object.entries(byCode).some(([code, day]) => !(rests.get(code === '' ? null : code)?.days.has(day as string | null) ?? false)) : chargeDay !== undefined && rests.size > 0 && !choices.some((c) => c.day === chargeDay);
  if (wrong) return { refusal: err('invalid_input', { field: 'chargeDay', choices }) };
  if (asks.length > 0) return { refusal: err('charge_day_required', { field: 'chargeDay', charges: asks, choices }) };
  // A day said for a charge that has nothing to ask would be dropped in silence.
  if (chargeDay !== undefined && rests.size === 0 && !(out.length > 0 && out.every((d) => d.supplyDate === chargeDay))) return { refusal: err('invalid_input', { field: 'chargeDay', reason: 'the charge goes with the goods of this invoice' }) };
  return { lines: out };
}

/**
 * A charge part cut into its days, the amount of the whole kept to the Rappen (largest remainder): the issue guard adds the
 * lines of a code up and compares them with the rule. A line of at most one unit can bill any amount. Of a longer one whose
 * amount no price gives, one unit goes on a line of its own and carries the Rappen.
 */
export function chargeByDay(part: ChargePart, dated: readonly DatedCharge[]): (ChargePart & DatedCharge)[] {
  if (dated.length <= 1) return dated.map((d) => ({ ...part, ...d }));
  const price = part.unitPriceMinor ?? part.line.unit_price_rappen;
  const net = (qty: number): number => lineGross(qty, price);
  const cut = dated.map((d) => ({ d, amount: Math.floor((d.qty * price) / 1000), rest: (d.qty * price) % 1000 }));
  let left = net(part.qty) - cut.reduce((n, c) => n + c.amount, 0);
  for (const c of [...cut].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    c.amount += 1;
    left -= 1;
  }
  return cut.flatMap(({ d, amount }) => {
    const whole = partOf(part.line, d.qty, amount, part.taxCode ?? '');
    if (d.qty <= 1000 || lineGross(d.qty, whole.unitPriceMinor ?? part.line.unit_price_rappen) === amount) return [{ ...d, ...whole }];
    const most = d.qty - 1000;
    return [
      { ...partOf(part.line, most, net(most), part.taxCode ?? ''), supplyDate: d.supplyDate },
      { ...partOf(part.line, 1000, amount - net(most), part.taxCode ?? ''), supplyDate: d.supplyDate },
    ];
  });
}
