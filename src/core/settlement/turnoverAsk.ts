/**
 * The agent's sentence on a chart, read by TILL when no agent is there («nach Konto, als Kreis»): a small reader of the
 * words the board knows, German and English. It names the words it understood, and a sentence without one is refused
 * rather than guessed at. It only says what to change; `normaliseTurnoverChart` decides whether that is a chart.
 */

import { GRID_COLUMNS } from '../insights/spec.js';
import { isTime } from './turnoverSpec.js';
import type { TurnoverChart, TurnoverDimension, TurnoverGrouping } from './turnoverSpec.js';

const DIMENSION_WORDS: readonly [RegExp, TurnoverDimension][] = [
  [/quellen?|sources?/, 'source'],
  [/konto|konten|accounts?/, 'account'],
  [/kunden?|customers?/, 'customer'],
];
const dimensionIn = (s: string): TurnoverDimension | undefined => DIMENSION_WORDS.find(([re]) => re.test(s))?.[1];

const SPLIT_WORD = /aufgeteilt|gestapelt|geteilt|split|stacked/;
const SPLIT_PHRASE = /^(aufgeteilt|gestapelt|geteilt|split|stacked)[^,]*?(quelle|konto|konten|kunde|source|account|customer)/;

/**
 * "aufgeteilt nach Quelle": the first split word that has its dimension before the next comma. One pattern did this and
 * tried every split word of a long question against the rest of it, the square of its length (D361). A phrase never
 * crosses a comma, and when the first split word between two commas finds no dimension, no later one there does: so
 * each stretch between commas is read once, from its first split word. Same answer for every question.
 */
export function splitPhrase(q: string): RegExpExecArray | null {
  for (const stretch of q.split(',')) {
    const at = stretch.search(SPLIT_WORD);
    if (at < 0) continue;
    const found = SPLIT_PHRASE.exec(stretch.slice(at));
    if (found !== null) return found;
  }
  return null;
}

export function readTurnoverSentence(question: string, base: TurnoverChart | undefined): { changes: Record<string, unknown>; understood: string[] } | null {
  const q = question.toLowerCase();
  const understood: string[] = [];
  const changes: Record<string, unknown> = {};
  const on = (re: RegExp, set: (word: string) => void, text = q): void => {
    const m = re.exec(text);
    if (m === null) return;
    understood.push(m[0].trim());
    set(m[0]);
  };

  // The figures: «Umsatz und Auszahlungen» draws both, a single word shows that one alone.
  const first: Record<string, number> = {};
  const figure = (re: RegExp, m: string): void => {
    const hit = re.exec(q);
    if (hit === null) return;
    understood.push(hit[0].trim());
    first[m] = hit.index;
  };
  figure(/umsatz|umsätze|turnover|revenue/, 'turnover');
  figure(/auszahlung(en)?|payouts?/, 'payouts');
  figure(/ø|durchschnitt|pro verkauf|average/, 'average');
  if (first.average === undefined) figure(/verkäufe|anzahl|number of sales|\bsales\b/, 'sales');
  const measures = Object.keys(first).sort((a, b) => (first[a] as number) - (first[b] as number));
  if (measures.length > 0) {
    const besides = /\bdazu\b|\bauch\b|\balso\b|beside/.test(q) && base !== undefined && measures.length === 1 && measures[0] !== base.measure;
    changes.measure = besides ? base.measure : measures[0];
    changes.also = besides ? [...new Set([...(base.also ?? []), measures[0] as string])] : measures.slice(1);
  }

  const split = splitPhrase(q);
  const rest = split === null ? q : q.replace(split[0], '');
  let by: TurnoverGrouping | undefined;
  on(/(pro|nach|je|per|by) (monat|month)|monatlich|monthly/, () => { by = 'month'; }, rest);
  on(/quartal|quarter/, () => { by = 'quarter'; }, rest);
  const dim = dimensionIn(rest);
  if (dim !== undefined) {
    by = dim;
    understood.push(dim);
  }
  on(/nur (das )?total|als zahl|as a number|total only/, () => { by = 'none'; });
  if (split !== null) {
    if (!isTime(by ?? base?.groupBy ?? 'none')) by = 'month';
    changes.split = dimensionIn(split[0]);
    changes.type = 'stack';
    understood.push(split[0]);
  }

  on(/linien?|\blines?\b/, () => { changes.type = 'line'; });
  on(/fläche|\barea\b/, () => { changes.type = 'area'; });
  on(/säulen?|balken|\bbars?\b|columns?/, () => { changes.type = 'bar'; });
  on(/liste|tabelle|\blist\b|\btable\b/, () => { changes.type = 'table'; });
  on(/kreis|\bring\b|torte|donut|\bpie\b/, () => {
    changes.type = 'donut';
    // A ring shows parts of a whole, and months are none.
    if (isTime(by ?? base?.groupBy ?? 'month')) by = 'source';
  });
  if (by !== undefined) changes.groupBy = by;

  on(/vorjahr|previous year/, () => { changes.compare = 'previous_year'; });
  on(/vorperiode|previous period/, () => { changes.compare = 'previous_period'; });
  on(/ohne vergleich|no comparison/, () => { changes.compare = 'none'; });
  on(/(letzte[nr]? )?12 monate|(last )?12 months/, () => { changes.period = 'last_12_months'; });
  on(/diese[ns]? monat|this month/, () => { changes.period = 'this_month'; });
  on(/diese[ns]? quartal|this quarter/, () => { changes.period = 'this_quarter'; if (dim === undefined && by === 'quarter' && !/pro quartal|nach quartal/.test(q)) delete changes.groupBy; });
  on(/dieses jahr|this year/, () => { changes.period = 'this_year'; });
  on(/letztes jahr|last year/, () => { changes.period = 'last_year'; });
  on(/wie die seite|like the page/, () => { changes.period = 'page'; });
  if (base !== undefined) {
    on(/grösser|breiter|wider|larger|bigger/, () => { changes.w = Math.min(GRID_COLUMNS, base.w + 3); });
    on(/kleiner|schmaler|narrower|smaller/, () => { changes.w = Math.max(3, base.w - 3); });
  } else if (understood.length > 0 && changes.measure === undefined) changes.measure = 'turnover';
  return understood.length === 0 ? null : { changes, understood };
}
