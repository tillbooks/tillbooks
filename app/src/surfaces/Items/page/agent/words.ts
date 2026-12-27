/**
 * THE ANSWERS OF `item_answer` IN WORDS (US-D00.80). The engine gives the rows (`src/core/agent/itemStatements.ts`); here each key has a label, a
 * value and at most a short note (`itemAsk.s.<key>`), and each value the form of its kind. No figure is looked at here: a condition over one of
 * them belongs to the engine. A label is the one the page shows for the same figure, which `itemAgent.engine.test.tsx` holds.
 */
import { ITEM_STATEMENTS, type ItemStatement, type ValueOf } from '../../../../../../src/core/agent/itemStatements.js';
import type { AnswerRow } from '../../../../app/agent/store';
import { formatDate, formatMoney, type I18n } from '../../../../i18n';
import { itemHref, purchaseOrderHref } from '../../../../lib/addresses';
import type { TabId } from '../catalogue';
import { sizeIn } from '../einheiten/words';
import { per, quantity, unitWord } from '../itemFields';
import units from '../einheiten/messages.de-CH.json';
import de from './messages.de-CH.json';

type T = I18n['t'];
/** The codes of the engine the Studio has a word for. */
const CODES = { 'itemAsk.refused': de.itemAsk.refused, 'itemEinheiten.kind': units.itemEinheiten.kind, 'itemEinheiten.rhythm': units.itemEinheiten.rhythm };

/** A row of an answer, as the agent of the frame draws it. */
export type Row = AnswerRow;

/** The questions the panel offers, in the order it lists them, and the tab whose figures answer them. The rest of the engine's list needs a customer or a quantity. */
export const ASKABLE = {
  why_free_negative: 'lager',
  how_much_free: 'lager',
  where_stock: 'lager',
  what_blocked: 'lager',
  default_bin: 'lager',
  who_waits: 'lager',
  when_goods_arrive: 'lager',
  must_order: 'planung',
  sales_price: 'preise',
  cheapest_supplier: 'einkauf',
  lead_time: 'einkauf',
  unit_cost: 'kosten',
  sales_margin: 'verkauf',
  unit_sizes: 'einheiten',
  same_category: 'stammdaten',
} as const satisfies Record<string, TabId>;
export type Askable = keyof typeof ASKABLE;
export const isAskable = (x: unknown): x is Askable => typeof x === 'string' && Object.hasOwn(ASKABLE, x);

/** What a tab suggests; the first three that can be asked stand as chips. */
export const SUGGESTED: Record<TabId, readonly Askable[]> = {
  artikel: ['why_free_negative', 'must_order', 'sales_price', 'how_much_free', 'same_category'],
  lager: ['why_free_negative', 'where_stock', 'what_blocked', 'who_waits', 'when_goods_arrive'],
  planung: ['must_order', 'when_goods_arrive', 'who_waits', 'lead_time'],
  einkauf: ['cheapest_supplier', 'lead_time', 'must_order', 'when_goods_arrive'],
  preise: ['sales_price', 'sales_margin', 'unit_cost'],
  verkauf: ['sales_margin', 'who_waits', 'sales_price'],
  kosten: ['unit_cost', 'sales_margin', 'cheapest_supplier'],
  einheiten: ['unit_sizes', 'sales_price', 'cheapest_supplier', 'unit_cost'],
  stammdaten: ['same_category', 'default_bin', 'sales_price'],
};

type Kind = keyof ValueOf;
/** `row`: the other values of the same row, for a word that would only repeat one of them. */
type Words = { readonly [K in Kind]: (value: ValueOf[K], row: Readonly<Record<string, unknown>>) => string };

/** Each kind of value in the person's language; a quantity in the item's unit, which never stands alone on the next line. */
function kinds(t: T, unit: string | null): Words {
  const qty = (n: number): string => `${quantity(n)}\u00a0${unitWord(t, unit)}`.trim();
  const money = ({ minor, currency }: ValueOf['money']): string => formatMoney(minor, currency).replace('-', '−');
  const whose = (source: ValueOf['payer']['source'], name: string | null): string => (source === 'item' ? t('itemAsk.payer.item') : source === 'credit' ? t('itemAsk.payer.credit') : (name ?? ''));
  const counted = (n: number, of: string | null): string => `${quantity(n)}\u00a0${unitWord(t, of ?? unit)}`;
  /** An amount whose currency the refusal does not name. */
  const bare = (minor: number): string => formatMoney(minor, 'CHF').replace(/^CHF\s/, '').replace('-', '−');
  /** The word for a code of the engine; null for one the Studio does not know yet. */
  const coded = (group: keyof typeof CODES, code: string): string | null => (code in CODES[group] ? t(`${group}.${code}`) : null);
  return {
    qty,
    signed: (n) => `${n > 0 ? '+' : ''}${qty(n)}`,
    number: (n) => quantity(n),
    days: (n) => t(n === 1 ? 'itemAsk.day' : 'itemAsk.days', { count: n }),
    share: (bp) => `${(Math.round(bp / 10) / 10).toFixed(1)}\u00a0%`.replace('-', '−'),
    day: (d) => formatDate(d),
    text: (x) => x,
    unit: (x) => unitWord(t, x),
    size: (x) => sizeIn(t, x, unit ?? ''),
    id: (x) => x,
    why: (x) => t(`itemAsk.why.${x}`),
    place: ({ name, warehouse, rest }) => (rest === true ? t('itemAsk.placeRest') : name === null ? (warehouse ?? t('itemAsk.placeUnknown')) : warehouse === null || warehouse === name ? name : `${warehouse}, ${name}`),
    money,
    price: (p) => {
      // «je m» stays in one piece.
      const one = per(t, money(p), p.unit ?? unit).replace(/ (?=\S+$)/, '\u00a0');
      // A pack says how much it holds; the price of a line in a unit of the item stands as it is.
      return p.unit === null || p.factor === null ? one : `${one} (${qty(p.factor)})`;
    },
    payer: ({ source, name, group, segments }) => {
      const who = whose(source, name);
      const more = [...(group === null ? [] : [group]), ...segments];
      return more.length === 0 ? who : `${who} (${more.join(', ')})`.trim();
    },
    range: ({ from, below, unit: of }) => (below === null ? (from === 0 ? '' : t('itemAsk.range.from', { from: counted(from, of) })) : from === 0 ? t('itemAsk.range.below', { below: counted(below, of) }) : t('itemAsk.range.between', { from: quantity(from), below: counted(below, of) })),
    // The money, or why there is none. Beside it only what the row does not say yet: another list than its payer's, a price by its
    // parts, a quantity it is bound to, and for a refusal the price as it is stated. A charged side does not repeat how it is stated.
    charged: ({ minor, currency, refused, by, list, step, kit, stated }, row) => {
      const payer = row.payer as ValueOf['payer'] | undefined;
      const from = by === null ? '' : whose(by, list);
      const beside = [
        ...(from === '' || (payer !== undefined && from === whose(payer.source, payer.name)) ? [] : [from]),
        ...(kit ? [t('itemAsk.charged.kit')] : []),
        ...(step === null ? [] : [t('itemAsk.charged.step', { step: counted(step.count, step.unit) })]),
        ...(minor === null && stated !== null ? [t('itemAsk.charged.stated', { amount: currency === null ? bare(stated.minor) : money({ minor: stated.minor, currency }), unit: unitWord(t, stated.unit ?? unit) })] : []),
      ];
      const said = minor === null || currency === null ? (coded('itemAsk.refused', refused ?? 'other') ?? t('itemAsk.refused.other')) : money({ minor, currency });
      return beside.length === 0 ? said : `${said} (${beside.join(', ')})`;
    },
    flag: (yes) => t(yes ? 'itemAsk.follows.yes' : 'itemAsk.follows.no'),
    // A document is called by its type; the bare word stands only where it has none.
    code: (x, row) => {
      if (x === '' || (x === 'document' && row.type !== '')) return '';
      const word = coded('itemEinheiten.kind', x) ?? coded('itemEinheiten.rhythm', x) ?? x;
      // What has no number yet is a draft, as on the card; a Serie has a name or none and is never one.
      return row.number === '' && row.record !== 'recurring_schedule' ? `${word} (${t('itemEinheiten.draft')})` : word;
    },
    dayOrNone: (d) => (d === null ? '' : formatDate(d)),
    startDay: (d) => (d === null ? '' : t('itemAsk.fromDay', { day: formatDate(d) })),
    unitOrMain: (x) => unitWord(t, x ?? unit),
    workedOut: (x) => (x === '' ? '' : t('itemAsk.workedOut', { unit: unitWord(t, x) })),
    period: ({ from, to }) => (from === null ? t('itemAsk.ever') : from.endsWith('-01-01') && from.slice(0, 4) === to.slice(0, 4) ? to.slice(0, 4) : t('itemAsk.since', { day: formatDate(from) })),
  };
}

/** The record a statement names, and the page it leads to. */
const LEADS: Readonly<Record<string, (id: string) => string>> = {
  poId: purchaseOrderHref,
  grId: (id) => `/goods-receipts?focus=${encodeURIComponent(id)}`,
  itemId: (id) => itemHref(id),
};
/** Stands where a name should and the book holds none; no value and no sentence has it. */
const NO_NAME = '\u0000';
/** Takes the gap away with the comma or colon that belonged to it; what a value itself says is never touched. */
const tidy = (text: string): string => text.replace(/^(?:\u0000[:,]? *)+/, '').replace(/,? ?\u0000/g, '');

const PARTS = ['label', 'value', 'note'] as const;
/** One row per statement; which parts it has is the same in every language. */
export function inRows(t: T, unit: string | null, statements: readonly ItemStatement[]): Row[] {
  const word = kinds(t, unit);
  return statements.map(({ say, values }) => {
    const def: { values: Readonly<Record<string, Kind>>; heading?: true } = ITEM_STATEMENTS[say];
    const given = values as Record<string, never>;
    const named = Object.fromEntries(Object.entries(def.values).map(([name, kind]) => [name, word[kind](given[name] as never, given) || NO_NAME]));
    const [label = '', value, note] = PARTS.map((part) => {
      return part in de.itemAsk.s[say] ? tidy(t(`itemAsk.s.${say}.${part}`, named)) : undefined;
    });
    const door = Object.keys(def.values).find((name) => LEADS[name] !== undefined);
    return {
      label: label === '' ? t('itemAsk.nameless') : label,
      ...(value === undefined ? {} : { value: value === '' ? t('itemAsk.nameless') : value }),
      ...(note === undefined || note === '' ? {} : { note }),
      ...(def.heading === true ? { heading: true as const } : {}),
      ...(door === undefined ? {} : { to: LEADS[door]!(given[door]!) }),
    };
  });
}
