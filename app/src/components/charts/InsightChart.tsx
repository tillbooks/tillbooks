/**
 * D303, THE INSIGHTS CHART: one chart spec's data drawn as its type, to the box its card gives it.
 *
 * It draws what `insights_chart_data` answers (categories, series, the trend of a key figure), so a figure on the card
 * is the engine's figure. A CHART READS WITHOUT HELP: periods or names along it, a quiet value scale beside it, the
 * name of every step and part, and a legend wherever two things are drawn (`InsightPlot`, `InsightRows`).
 *
 * EVERY VALUE THE CARD SHOWS is a target (D303 point 3): a mark, a row, a cell of the table under the chart, a key
 * figure, its previous year (`previous_year`, key `total`), and each month of its line (`trend`, keyed by month). A
 * click, or Enter, calls `onValue(series, key)`, which opens the bookings behind it; the value the data panel shows is
 * marked (`selected`). The exact value stands in a hover card, on focus too (one tab stop per chart, arrows move). It
 * sits in the overlay layer (`FloatingCard`), so no scrolling card or neighbour ever covers it.
 *
 * A LARGER CARD SHOWS MORE, never the same chart scaled (owner, round 2): a key figure gains its twelve months at two
 * rows and its last three as figures at three; a chart gains its values as a table at three.
 *
 * The colours are `insightPaint`'s: tokens only, one function for a mark and its legend.
 */
import { useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';

import { FloatingCard } from '../FloatingCard';
import { InsightPlot } from './InsightPlot';
import { InsightRing, InsightRows, needsRows } from './InsightRows';
import { inked } from './insightPaint';
import { fullLabel, isTime, monthName } from './insightScale';
import './insight-chart.css';

export interface InsightText {
  en: string;
  'de-CH': string;
}

export interface InsightCategory {
  key: string;
  label: InsightText;
  from?: string;
  to?: string;
  partial?: boolean;
  kind?: 'in' | 'out' | 'sum' | 'net';
  /** The period of the comparison this one stands beside, named in the hover card. */
  previous?: { key: string; label: InsightText };
}

export interface InsightSeries {
  key: string;
  label: InsightText;
  role: 'in' | 'out' | 'net' | 'previous';
  values: (number | null)[];
}

/** What a chart's values are; Insights itself knows amounts and shares, the Umsatz board counts as well. */
export type ChartUnit = 'money' | 'bp' | 'count';

export interface InsightData<U extends ChartUnit = 'money' | 'bp'> {
  unit: U;
  categories: InsightCategory[];
  series: InsightSeries[];
  trend?: { key: string; from?: string; to?: string; value: number | null }[];
  previous?: number | null;
}

export type InsightChartType = 'bar' | 'line' | 'area' | 'donut' | 'stack' | 'waterfall' | 'number' | 'table';

export interface InsightValueRef {
  series: string;
  key: string;
}

export interface InsightChartProps {
  data: InsightData<ChartUnit>;
  type: InsightChartType;
  palette: string;
  /** The card's rows, 1 to 3: how much of its data the chart shows. */
  h: number;
  locale: 'en' | 'de-CH';
  /** A value as text, in the card's unit and currency. */
  format: (value: number) => string;
  /** A period still running, in words: «bis 22.12.», or «läuft noch» (null) when its figure takes in all of it. */
  until: (date: string | null) => string;
  /** One sentence for assistive tech. */
  summary: string;
  /** «Vorjahr», beside a key figure's previous value. */
  previousLabel: string;
  /** The value the data panel shows, marked in the chart. */
  selected?: InsightValueRef | null;
  /** A value was chosen: open the bookings behind it. */
  onValue?: (ref: InsightValueRef) => void;
  /** How a page other than Insights wants its plot; without it, everything is as Insights draws it. */
  plot?: PlotLook;
}

export interface PlotLook {
  /** The comparison as columns beside their period (`bars`) or as a line over them (the default). */
  previous?: 'bars' | 'line';
  /** Up to six columns with room for it carry their amount under their name, and need no scale beside them. */
  amounts?: boolean;
  /** The plot's height in pixels, instead of the one its rows give. */
  height?: number;
  /** The legend over the plot, at its end. */
  legend?: 'above' | 'below';
  /** A ring's parts say their amount beside their share. */
  partAmounts?: boolean;
  /** A value opens a card below the chart: the hover card makes room for it. */
  opensBelow?: boolean;
  /** The table of a three-row chart is the page's own. */
  noTable?: boolean;
}

/** A key figure's own series beside its value: the previous year and the months of its line. */
export const PREVIOUS_SERIES = 'previous_year';
export const TREND_SERIES = 'trend';

/** What the hover card says: the category, then a line per series with its exact value. */
export interface Reading {
  title: string;
  lines: { name?: string; value: string; colour?: string }[];
}

/** One value as a control: its click, its keys, its place in the chart's one tab stop, its mark when chosen. */
export interface ValueControl {
  /** The value is the one the data panel shows. */
  chosen: boolean;
  props: Record<string, unknown>;
}

/** What the plot and the rows share: the hover card, the roving focus, the words of a value. */
export interface ChartKit {
  look: PlotLook;
  data: InsightData<ChartUnit>;
  palette: string;
  locale: 'en' | 'de-CH';
  format: (value: number) => string;
  until: (date: string | null) => string;
  summary: string;
  /** A value's control. `move` answers where a key leads, `home` is the chart's tab stop until the person moves it. */
  control: (ref: InsightValueRef, name: string, reading: Reading, move: (key: string) => InsightValueRef | null, home: InsightValueRef | null) => ValueControl;
  /** The pointer over a category (its whole band): the same hover card as its values. */
  over: (reading: Reading) => { onMouseEnter: (e: SyntheticEvent) => void; onMouseLeave: () => void };
}

const same = (a: InsightValueRef | null | undefined, b: InsightValueRef | null | undefined): boolean => a !== null && a !== undefined && b !== null && b !== undefined && a.series === b.series && a.key === b.key;

function useChartKit(props: InsightChartProps): { kit: ChartKit; card: ReactNode } {
  const { data, palette, locale, format, until, summary, selected, onValue } = props;
  const [reading, setReading] = useState<Reading | null>(null);
  const [cursor, setCursor] = useState<InsightValueRef | null>(null);
  const anchor = useRef<Element | null>(null);
  const root = useRef(new Map<string, Element>());
  const id = (r: InsightValueRef) => `${r.series}\u0000${r.key}`;
  const show = (el: Element, r: Reading) => {
    anchor.current = el;
    setReading(r);
  };
  const known = (r: InsightValueRef | null) => r !== null && (r.series === PREVIOUS_SERIES || r.series === TREND_SERIES || data.series.some((s) => s.key === r.series)) && [...data.categories, ...(data.trend ?? [])].some((c) => c.key === r.key);

  const kit: ChartKit = {
    look: props.plot ?? {},
    data,
    palette,
    locale,
    format,
    until,
    summary,
    over: (r) => ({ onMouseEnter: (e) => show(e.currentTarget as Element, r), onMouseLeave: () => setReading(null) }),
    control: (ref, name, r, move, home) => {
      const chosen = same(selected, ref);
      const stop = known(cursor) ? cursor : home;
      return {
        chosen,
        props: {
          ref: (el: Element | null) => {
            if (el === null) root.current.delete(id(ref));
            else root.current.set(id(ref), el);
          },
          role: 'button',
          'aria-label': name,
          'aria-pressed': chosen,
          tabIndex: same(stop, ref) ? 0 : -1,
          'data-series': ref.series,
          'data-key': ref.key,
          onClick: () => {
            onValue?.(ref);
            if (props.plot?.opensBelow === true) setReading(null);
          },
          onFocus: (e: FocusEvent) => {
            // A click focuses too; the card belongs to the keyboard and to the pointer over it, both of which show it.
            show(e.currentTarget, r);
            setCursor(ref);
          },
          onBlur: () => setReading(null),
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onValue?.(ref);
              return;
            }
            if (e.key === 'Escape') setReading(null);
            const next = move(e.key);
            if (next === null) return;
            e.preventDefault();
            (root.current.get(id(next)) as HTMLElement | SVGElement | undefined)?.focus();
          },
        },
      };
    },
  };

  const card = (
    <FloatingCard open={reading !== null} anchorRef={anchor} align="start" estimate={64} onDismiss={() => setReading(null)} className={`ic-reading insight-chart--${palette}`} aria-hidden="true">
      <p className="ic-reading__title">{reading?.title}</p>
      {reading?.lines.map((l, i) => (
        <p key={i} className="ic-reading__line">
          {l.colour === undefined ? null : <span className="ic-key" style={inked(l.colour)} />}
          {l.name === undefined ? null : <span className="ic-reading__name">{l.name}</span>}
          <span className="ic-reading__value">{l.value}</span>
        </p>
      ))}
    </FloatingCard>
  );
  return { kit, card };
}

/** The chart's values as a table: under a three-row chart and as the `table` type every cell opens its bookings. */
function ValueTable({ kit, selected, onValue, className }: { kit: ChartKit; selected: InsightValueRef | null; onValue?: (ref: InsightValueRef) => void; className: string }) {
  const { data, locale, format, summary } = kit;
  return (
    <table className={className} aria-label={summary}>
      <thead>
        <tr>
          <th scope="col" />
          {data.series.map((s) => (
            <th key={s.key} scope="col" className="num">
              {s.label[locale]}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.categories.map((c, i) => (
          <tr key={c.key}>
            <th scope="row">{fullLabel(c.key, c.label[locale])}</th>
            {data.series.map((s) => {
              const v = s.values[i];
              if (v === null || v === undefined) return <td key={s.key} className="num" />;
              const on = same(selected, { series: s.key, key: c.key });
              return (
                <td key={s.key} className={`num${on ? ' is-selected' : ''}`}>
                  <button type="button" className="ic-cell" aria-pressed={on} onClick={() => onValue?.({ series: s.key, key: c.key })}>
                    {format(v)}
                  </button>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function InsightChart(props: InsightChartProps) {
  const { data, type, palette, h, selected = null, onValue } = props;
  const { kit, card } = useChartKit(props);
  const table = (className: string) => <ValueTable kit={kit} selected={selected} {...(onValue !== undefined ? { onValue } : {})} className={className} />;

  if (type === 'table') return <div className={`insight-chart insight-chart--${palette}`}>{table('ic-table')}</div>;

  if (type === 'number') {
    return (
      <div className={`insight-chart insight-chart--${palette}`}>
        <KeyFigure {...props} kit={kit} />
        {card}
      </div>
    );
  }

  // A ring and the steps draw ONE series. Several parts over several names stay a stack: every part keeps its figure.
  const several = data.series.filter((s) => s.role !== 'previous').length > 1;
  const shape = several && (type === 'donut' || type === 'waterfall') ? 'stack' : type;
  const rows = shape === 'waterfall' || (type === 'bar' && !isTime(data.categories.map((c) => c.key)) && data.series.length === 1);
  return (
    <div className={`insight-chart insight-chart--${palette}`}>
      {shape === 'donut' ? <InsightRing kit={kit} /> : <InsightPlot kit={kit} type={shape} rows={h} {...(rows ? { fallback: { when: (width: number) => needsRows(kit, shape, width), draw: () => <InsightRows kit={kit} type={shape} /> } } : {})} />}
      {h >= 3 && props.plot?.noTable !== true ? table('ic-table ic-table--below') : null}
      {card}
    </div>
  );
}

/**
 * A key figure: the figure and its previous year; at two rows the twelve months behind it, drawn as every other line
 * with its months and its scale; at three its last three months as figures. Every one of them opens its bookings.
 */
function KeyFigure({ kit, ...props }: InsightChartProps & { kit: ChartKit }) {
  const { data, h, locale, format, summary, selected, onValue, previousLabel, palette } = props;
  const s = data.series.find((x) => x.role !== 'previous') ?? data.series[0];
  const i = s === undefined ? -1 : s.values.length - 1;
  const v = s === undefined ? null : (s.values[i] ?? null);
  const c = data.categories[i];
  const trend = (data.trend ?? []).filter((p): p is typeof p & { value: number } => p.value !== null);
  const cell = (ref: InsightValueRef, value: number, className: string) => {
    const on = same(selected, ref);
    return (
      <button type="button" className={`${className}${on ? ' is-selected' : ''}`} aria-pressed={on} onClick={() => onValue?.(ref)}>
        {format(value)}
      </button>
    );
  };
  const own = s !== undefined && c !== undefined ? { series: s.key, key: c.key } : null;
  const line: InsightData<ChartUnit> = {
    unit: data.unit,
    categories: trend.map((p) => ({ key: p.key, label: { en: monthName(p.key, 'en'), 'de-CH': monthName(p.key, 'de-CH') } })),
    series: [{ key: TREND_SERIES, label: s?.label ?? { en: '', 'de-CH': '' }, role: s?.role ?? 'net', values: trend.map((p) => p.value) }],
  };
  return (
    <>
      <p className="ic-figure">
        <button type="button" className={`ic-figure__value${same(selected, own) ? ' is-selected' : ''}`} aria-pressed={same(selected, own)} onClick={() => (own === null ? undefined : onValue?.(own))} aria-label={`${summary}: ${v === null ? '–' : format(v)}`}>
          {v === null ? '–' : format(v)}
        </button>
        {data.previous !== undefined && data.previous !== null ? (
          <span className="ic-figure__previous">
            {previousLabel} {cell({ series: PREVIOUS_SERIES, key: 'total' }, data.previous, 'ic-cell')}
          </span>
        ) : null}
      </p>
      {h >= 2 && trend.length > 1 ? <InsightPlot kit={{ ...kit, data: line, palette }} type="line" rows={1} /> : null}
      {h >= 3 && trend.length > 0 ? (
        <table className="ic-table ic-table--below">
          <tbody>
            {trend.slice(-3).map((p) => (
              <tr key={p.key}>
                <th scope="row">{monthName(p.key, locale)}</th>
                <td className={`num${same(selected, { series: TREND_SERIES, key: p.key }) ? ' is-selected' : ''}`}>{cell({ series: TREND_SERIES, key: p.key }, p.value, 'ic-cell')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
