/**
 * A question about the units of an item, typed as a sentence («Wie viele Stück sind 5 Paletten?»): read by a fixed rule, no model. The kinds
 * are those of the owner's picked page (docs/planning/artifacts/options-2412/item-units.html, `answer`). A sentence is one of them only when
 * the WHOLE of it, in its order, is a sentence written down in `KINDS`: words that merely occur in it decide nothing, so «Was kostet uns ein
 * Karton?» is not taken for «Was kostet ein Karton?». Everything else is `unknown`, and the person's agent's. Nothing is answered here.
 */
import { nameOf, type Unit } from '../einheiten/model';
import { LONGEST, MONTHS, asks, iso, next, whole, type Known } from './sizeOrder';

/** A unit of the item, or `null` for the main unit. */
type Named = Unit | null;
export type UnitQuestion =
  | { kind: 'main' }
  | { kind: 'codes'; units: Unit[] }
  | { kind: 'stock'; units: Unit[] }
  | { kind: 'packs'; supplier: string | null; units: Unit[]; day: string; dated: boolean }
  | { kind: 'kept'; units: Unit[]; which: 'orders' | 'series' | 'both' }
  /** `unit` undefined: no unit is named, so the main unit is meant. */
  | { kind: 'price'; unit: Named | undefined; count: number; day: string; dated: boolean }
  | { kind: 'moves'; day: string | null }
  /** `since`: from when on it holds what it holds; else from when on it will hold something else. */
  | { kind: 'when'; unit: Unit; size: number | null; since: boolean }
  | { kind: 'convert'; from: Named; count: number; to: Named; day: string; dated: boolean }
  | { kind: 'pieces'; unit: Unit; count: number; day: string; dated: boolean }
  | { kind: 'holds'; unit: Unit; day: string; dated: boolean };
export type ReadQuestion = { at: 'question'; question: UnitQuestion } | { at: 'no_day' } | { at: 'unknown' };

const NAMED = '(?:lieferant(?:en)?|suppliers?)';
const RECORDS = '(?:(?:offenen?|open) )?(auftrag|aufträgen?|serien?|orders|series|(?:aufträgen?|orders) (?:und|and) (?:serien|series)|(?:serien|series) (?:und|and) (?:aufträgen?|orders))';
const CODE = '(?:strichcodes?|barcodes?|bar codes?|gtin|ean)';
const HOW_MANY = '(?:wie ?viele?|how many|how much)';
const HOLDS = '(?:enthält|enthalten|hat|haben|fasst|fassen)';
/** One unit, so many of it, the main unit, so much of it, or any of the four. */
const [U, X, T] = ['(?<unit>U\\d)', '(?<from>#?[UM]\\d)', '(?<to>[UM]\\d)'];
/** «im»: the word «in» with an article after it, so what is IN one; a bare «in» counts something in that unit («5 Paletten in Kartons»). */
const IN = '(?:im|auf|on)';

/**
 * Every sentence that is read, by its kind. Before it is looked up a sentence is made plain: small letters, no articles, its day taken out,
 * a unit written `U0`, the main unit `M0` (`#` before it: so many of it), a supplier's name `S`, a number alone `N`.
 */
const KINDS: readonly (readonly [UnitQuestion['kind'], readonly string[]])[] = [
  [
    'convert',
    [
      `${HOW_MANY} ${T} (?:${HOLDS}|sind|ist|ergeben|ergibt|entsprechen|machen|macht|are|is|make|makes) ${X}`,
      `${HOW_MANY} ${T} (?:(?:sind|ist|hat es|gibt es|passen|gehen|are|are there|fit|fits) )?(?:${IN}|pro|je|per) ${X}(?: drin)?`,
      `${HOW_MANY} ${T} ${X} ${HOLDS}`,
      `${HOW_MANY} ${T} (?:does|do) ${X} (?:hold|contain|have|make)`,
      `(?:wie ?viel|was|what|how much) (?:ist|sind|is|are) ${X} in ${T}`,
      `${X} in ${T}`,
      `${T} (?:im|pro|je|per) ${X}`,
    ],
  ],
  [
    'holds',
    [
      `(?:wie ?viele?|was) (?:enthält|enthalten|fasst|fassen|hat|haben) ${X}`,
      `(?:wie ?viele?|was) (?:ist|sind|passt|passen|geht|gehen) ${IN} ${X}(?: drin)?`,
      `wie ?viele? (?:ist|sind) ${X}`,
      `wie gross (?:ist|sind) ${U}`,
      `(?:wie ist|was ist|welche) grösse (?:hat|von|vom) ${U}`,
      `(?:what|how much|how many) (?:does|do) ${X} (?:hold|contain)`,
      `how (?:big|large) is ${U}`,
      `what is im ${U}`,
    ],
  ],
  [
    'when',
    [
      `(?:ab |seit )?wann ${HOLDS} ${U}(?: (?:neu|nur noch|noch))?(?: (?<size>#M\\d|N)(?: stück)?)?`,
      `wann (?:ändert|ändern) sich (?:grösse (?:von |vom )?)?${U}`,
      `(?:from |since )?when (?:does|do) ${U} (?:hold|contain)(?: (?<size>#M\\d|N))?`,
      `when (?:does|do) ${U} change`,
    ],
  ],
  ['main', [`(?:(?:welche|was ist|wie heisst|wie lautet) )?haupteinheit`, `welche haupteinheit hat artikel`, `(?:what is |which is )?main unit`]],
  [
    'codes',
    [
      `(?:welchen?|welcher) ${CODE} (?:hat|haben|gehört zu|gilt für|ist auf) ${U}`,
      `(?:(?:was ist|wie lautet|wie heisst|what is) )?${CODE} (?:von|vom|für|of|for) ${U}`,
      `(?:which|what) ${CODE} does ${U} have`,
      `(?:welchen? |which )?${CODE}(?: gibt es| haben einheiten)?`,
    ],
  ],
  [
    'stock',
    [
      `(?:wie ?viel|was) (?:ist|liegt|haben wir) (?:noch )?(?:an|am|auf) lager(?: in ${T})?`,
      `wie ?viele? ${T} (?:sind|ist|liegen|haben wir) (?:noch )?(?:an|am|auf) lager`,
      `(?:(?:wie (?:hoch|gross) ist|was ist) )?(?:lagerbestand|bestand)(?: in ${T})?`,
      `(?:how much|what) is in stock(?: in ${T})?`,
      `how many ${T} (?:are|do we have) in stock`,
    ],
  ],
  [
    'packs',
    [
      `(?:wer|welcher lieferant) (?:liefert|packt)(?: artikel)?(?: (?:in )?${U})?`,
      `welche lieferanten (?:liefern|packen)(?: artikel)?(?: (?:in )?${U})?`,
      `(?:wie|was) (?:packt|packen|verpackt|verpacken|liefert|liefern) (?:(?<by>S)|${NAMED})`,
      `wie gross ist (?:packung|${U}) (?:von|bei|beim) (?:(?<by>S)|${NAMED})`,
      `(?:welche packung|welche packungen) (?:hat|haben) (?:(?<by>S)|${NAMED})`,
      `(?:who|which suppliers?) (?:supplies|supply|packs|pack)(?: (?:in )?${U})?`,
      `how (?:does|do) (?:(?<by>S)|${NAMED}) pack`,
    ],
  ],
  [
    'kept',
    [
      `welchen? ${RECORDS} (?:behält|behalten)(?: (?:alte grösse(?: (?:von|vom|bei|beim) ${U})?|(?:alten? )?${U}))?`,
      `(?:was )?(?:passiert|geschieht) mit ${RECORDS}(?: (?:in|mit) ${U})?`,
      `welchen? ${RECORDS} (?:zählen|sind|stehen) (?:noch )?in (?:alter grösse|${U})`,
      `was behält (?:alte grösse|(?:alten? )?${U})`,
      `which ${RECORDS} keep (?:old size(?: of ${U})?|(?:old )?${U})`,
      `what happens to ${RECORDS}(?: in ${U})?`,
    ],
  ],
  [
    'price',
    [
      `(?:was|wie ?viel) (?:kostet|kosten)(?: (?:${X}|artikel|es))?(?: neu)?`,
      `wie teuer (?:ist|sind) (?:${X}|artikel)`,
      `(?:(?:was ist|wie hoch ist|wie ist) )?(?:neue[rn]? )?(?:verkaufspreis|preis)(?: (?:von|vom|für|pro|je|per) ${X})?`,
      `welcher (?:verkaufspreis|preis) gilt(?: für ${X})?`,
      `(?:what|how much) (?:does|do) ${X} cost`,
      `(?:what is )?(?:new )?(?:sales )?price(?: (?:of|for|per) ${X})?`,
    ],
  ],
  ['moves', [`was (?:ändert|ändern|bewegt) sich(?: alles)?(?: als nächstes)?`, `welche grössen? (?:ändert|ändern) sich`, `what (?:changes|is changing)(?: next)?`, `which sizes change`]],
];
/** On a day these words ask what moves; alone they could be about anything. */
const ON_A_DAY = ['was passiert', 'was geschieht', 'was folgt', 'what happens'];
/** A name stands in one alternative of a sentence at a time: the pattern numbers them, `matched` puts them together again. */
const compiled = KINDS.map(([kind, lines]) => {
  return [
    kind,
    lines.map((line) => {
      let n = 0;
      return new RegExp(`^${line.replace(/\(\?<([a-z]+)>/g, (_x, name: string) => `(?<${name}${(n += 1)}>`)}$`, 'u');
    }),
  ] as const;
});
const matched = (text: string): { kind: UnitQuestion['kind']; got: (name: string) => string | undefined; said: string } | null => {
  for (const [kind, lines] of compiled) {
    for (const line of lines) {
      const m = line.exec(text);
      if (m !== null) return { kind, said: text, got: (name) => Object.entries(m.groups ?? {}).find(([k, v]) => v !== undefined && k.replace(/\d/g, '') === name)?.[1] };
    }
  }
  return null;
};

const number = (text: string | undefined): number | null => (text === undefined || text === '' ? null : Number(text.replace(/['’]/g, '').replace(',', '.')));
const COUNT = "(?:(?<![\\p{L}\\p{N}.,])(\\d[\\d'’]*(?:[.,]\\d+)?)\\s*)?";
/** The words a day may come with. Any other («bis», «vor», «seit») stays in the sentence, which is then none of those above. */
const BEFORE = '(?:(?<![\\p{L}])(am|ab|im|vom|per|zum|on|from|in|as of) )?';
const ALONE = new RegExp(`${BEFORE}(?<![\\p{L}])(heute|jetzt|aktuell|derzeit|today|now|currently|morgen|tomorrow)(?![\\p{L}])`, 'gu');

interface Day {
  /** Null: the calendar has no such day. */
  day: string | null;
  /** The month was said, not the day. */
  month: boolean;
  /** «ab», «from»: that day and what comes after it. */
  onwards: boolean;
}
/** The days of the sentence, taken out of it. */
function takeDays(from: string, today: string): { text: string; days: Day[] } {
  const days: Day[] = [];
  let text = from;
  const put = (before: string | undefined, day: string | null, month = false) => {
    days.push({ day, month, onwards: before === 'ab' || before === 'from' });
    return ' ';
  };
  text = text.replace(new RegExp(`${BEFORE}(?<![\\p{N}.])(\\d{1,2})\\.\\s?(\\d{1,2})\\.\\s?(\\d{4})?(?![\\p{N}])`, 'gu'), (_x, b: string | undefined, d: string, m: string, y: string | undefined) =>
    put(b, y === undefined ? next(Number(m), Number(d), today) : iso(Number(y), Number(m), Number(d))),
  );
  for (const [name, m] of MONTHS) {
    text = text.replace(new RegExp(`${BEFORE}(?:(?<![\\p{N}])(\\d{1,2})\\.?\\s*)?(?<![\\p{L}])${name}(?![\\p{L}])(?:\\s+(20\\d\\d))?`, 'gu'), (x, b: string | undefined, d: string | undefined, y: string | undefined) => {
      // «may» alone is a word, no month.
      if (b === undefined && d === undefined) return x;
      if (d !== undefined) return put(b, y === undefined ? next(m, Number(d), today) : iso(Number(y), m, Number(d)));
      const now = m === Number(today.slice(5, 7)) && (y === undefined || y === today.slice(0, 4));
      return put(b, now ? today : y === undefined ? next(m, 1, today) : iso(Number(y), m, 1), true);
    });
  }
  text = text.replace(ALONE, (_x, b: string | undefined, word: string) => put(b, word === 'morgen' || word === 'tomorrow' ? new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : today));
  return { text, days };
}

/** Null: this is no question (an order, or nothing typed). `suppliers`: the names a question about packs may hold. */
export function readQuestion(typed: string, { units, word, stock, today }: Known, suppliers: readonly string[] = []): ReadQuestion | null {
  if (typed.length > LONGEST || typed.trim() === '' || !asks(typed)) return null;
  const no: ReadQuestion = { at: 'unknown' };
  // A quantity finer than a thousandth cannot be asked as it stands; and «1.000» is one or a thousand, by who types it.
  if (/(?<![\d.,])\d+[.,]\d{4,}(?![\d.])/.test(typed) || /(?<![\d.,])\d{1,3}\.\d{3}(?![\d.])/.test(typed)) return no;
  let text = ` ${typed.normalize('NFC').toLocaleLowerCase('de-CH').replace(/[?!«»"]/g, ' ').replace(/[,;:](?!\d)/g, ' ').replace(/\s+/g, ' ')} `;

  // The names first, the longest before the shorter («Halbpalette», «Palette»): a unit may be called like a month.
  const [U0, M0] = ['U', 'M'];
  const lists: Unit[] = [];
  const counts: (number | null)[] = [];
  const lower = (name: string) => name.normalize('NFC').toLocaleLowerCase('de-CH');
  const names = units
    .flatMap((unit) => [...new Set([unit.unit, word(unit.unit), nameOf(word(unit.unit), 2)].map(lower))].map((name) => ({ unit: unit as Named, name })))
    .concat([...new Set([stock, word(stock), nameOf(word(stock), 2)].map(lower))].map((name) => ({ unit: null, name })))
    .sort((a, b) => b.name.length - a.name.length);
  // Two units of one name but for its capitals: which one is meant is not known.
  if (names.some((x, i) => names.some((y, j) => j > i && x.name === y.name && x.unit !== y.unit && whole(x.name).test(text)))) return no;
  let supplier: string | null = null;
  const short = (name: string) => lower(name).replace(/ (ag|gmbh|mbh|sa|sàrl)$/, '');
  for (const said of [...new Set([...suppliers.map(lower), ...suppliers.map(short)])].sort((a, b) => b.length - a.length)) {
    if (supplier !== null || !text.includes(` ${said} `)) continue;
    const meant = suppliers.filter((name) => lower(name) === said || short(name) === said);
    // «Muster», and there are «Muster AG» and «Muster GmbH».
    if (meant.length > 1) return no;
    supplier = meant[0] as string;
    text = text.replace(` ${said} `, ' \u0003 ');
  }
  // Out of the way while the days are read: private signs that no typed letter is.
  const held: { unit: Named; n: number | null }[] = [];
  for (const { unit, name } of names) {
    text = text.replace(whole(name, COUNT), (_x: string, n: string | undefined) => {
      held.push({ unit, n: number(n) });
      return ` \u0001${String.fromCodePoint(0xe000 + held.length - 1)} `;
    });
  }
  const taken = takeDays(text, today);
  const [when] = taken.days;
  if (taken.days.some((d) => d.day === null)) return { at: 'no_day' };
  if (taken.days.length > 1) return no;
  const day = when?.day ?? undefined;
  const dated = day !== undefined && day !== today;
  const on = day ?? today;
  const ahead = units.flatMap((u) => (u.changes ?? []).map((c) => c.validFrom));
  // Within the month a size changes: its first day would answer for the whole of it.
  if (when?.month === true && ahead.some((d) => d.slice(0, 7) === on.slice(0, 7) && d > on)) return no;

  text = taken.text.replace(/\u0001([\ue000-\uf8ff])/g, (_x, sign: string) => {
    const at = (sign.codePointAt(0) as number) - 0xe000;
    const f = held[at] as { unit: Named; n: number | null };
    counts[at] = f.n;
    if (f.unit !== null && !lists.includes(f.unit)) lists.push(f.unit);
    return ` ${f.n !== null && f.n !== 1 ? '#' : ''}${f.unit === null ? M0 : U0}${at} `;
  });
  if (held.length > 9 || held.some((f) => f.n === 0)) return no;
  let alone: number | null = null;
  const plain = text
    .replace(/\u0003/g, 'S')
    .replace(/(?<![\p{L}\p{N}#.,])\d[\d'’]*(?:[.,]\d+)?(?![\p{L}\p{N}])/gu, (n) => ((alone = number(n)), 'N'))
    .replace(/[.](?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?<![\p{L}])in (?:eine[mrn]?|dem|der|den|die|das|a|an|the) (?=[UM]\d)/gu, 'im ')
    .replace(/(?<![\p{L}])(?:eine?|einen|einem|einer|a|an) (?=#?[UM]\d)/gu, '')
    // An article stands before its word: «das» at the end is something else.
    .replace(/(?<![\p{L}])(?:der|die|das|den|dem|des|the)(?= +\S)/gu, ' ')
    .replace(/(?<![\p{L}])(?:bitte|please|genau)(?![\p{L}])/gu, ' ')
    .replace(/(?:von|für|bei|of|for) (?:diesem|diesen|this) (?:artikel|item)/g, ' ')
    .replace(/(?:dieser|dieses|diesen|this) (artikel|item)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  /** «5 Paletten in Kartons», «eine Palette in Kartons». */
  const counted = held.some((f) => f.n !== null) || /(?<![\p{L}])(?:eine?|einen|einem|einer|a|an) +[UM]\d +in /u.test(text);
  const is = (question: UnitQuestion): ReadQuestion => ({ at: 'question', question });
  // Several days ahead, and «ab» one of them: a single day would leave the later ones out.
  const moves = () => (when?.onwards === true && ahead.some((d) => d > on) ? no : is({ kind: 'moves', day: day ?? null }));
  if (day !== undefined && ON_A_DAY.includes(plain)) return moves();
  const read = matched(plain);
  if (read === null) return no;

  /** What a sign of the sentence stands for. */
  const of = (sign: string | undefined) => (sign === undefined ? undefined : { unit: (held[Number(sign.at(-1))] as { unit: Named }).unit, n: counts[Number(sign.at(-1))] ?? 1 });
  const [unit, from, to] = [of(read.got('unit')), of(read.got('from')), of(read.got('to'))];
  const list = unit?.unit === undefined || unit.unit === null ? [] : [unit.unit];
  switch (read.kind) {
    case 'main':
      return day === undefined ? is({ kind: 'main' }) : no;
    case 'codes':
      return day === undefined ? is({ kind: 'codes', units: list }) : no;
    case 'stock':
      return dated ? no : is({ kind: 'stock', units: to?.unit === undefined || to.unit === null ? [] : [to.unit] });
    case 'packs':
      // Who delivers on a day is asked of an order, not of a pack.
      if (day !== undefined && /(?<![\p{L}])(liefert|liefern|supplies|supply)(?![\p{L}])/u.test(plain)) return no;
      return is({ kind: 'packs', supplier: read.got('by') === undefined ? null : supplier, units: list, day: on, dated });
    case 'kept': {
      if (day !== undefined) return no;
      const [series, orders] = [/serie/.test(plain), /auftr|order/.test(plain)];
      return is({ kind: 'kept', units: list, which: series === orders ? 'both' : orders ? 'orders' : 'series' });
    }
    case 'price': {
      const count = from?.n ?? 1;
      // The new price is one of a day to come, and that day must be said.
      if (on <= today && /(?<![\p{L}])(neu|neue[rn]?|new)(?![\p{L}])/u.test(plain)) return no;
      return Number.isInteger(count) ? is({ kind: 'price', unit: from?.unit, count, day: on, dated }) : no;
    }
    case 'moves':
      return moves();
    case 'when': {
      const size = read.got('size');
      if (day !== undefined || unit === undefined || unit.unit === null) return no;
      // As on the picked page: everything that is planned, for another unit too, since a Palette counted in Kartons changes with the Karton.
      if (/ändert|ändern|change/.test(plain)) return is({ kind: 'moves', day: null });
      return is({ kind: 'when', unit: unit.unit, size: size === undefined ? null : size === 'N' ? alone : (of(size)?.n ?? null), since: /^(seit|since)/.test(plain) });
    }
    case 'convert':
      // «Stück in Karton»: how many of which is not said.
      if (/ in [UM]\d$/.test(plain) && !counted) return no;
      return from === undefined || to === undefined || from.unit === to.unit ? no : is({ kind: 'convert', from: from.unit, count: from.n, to: to.unit, day: on, dated });
    default: {
      const what = unit ?? from;
      if (what === undefined || what.unit === null) return no;
      return what.n === 1 ? is({ kind: 'holds', unit: what.unit, day: on, dated }) : is({ kind: 'pieces', unit: what.unit, count: what.n, day: on, dated });
    }
  }
}
