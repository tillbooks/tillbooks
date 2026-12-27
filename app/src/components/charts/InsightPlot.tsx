/**
 * The Insights chart on two axes (D303): columns, lines, areas, stacks and the steps of the income statement.
 *
 * Drawn to the pixel size of its box (`usePlotBox`), so type and hairlines keep their size at every width and a card
 * that is taller gives the plot the room, never a blank. Periods or names stand under it, a quiet scale beside it (hairlines, whole
 * numbers, one form per chart), and the baseline is always on it.
 *
 * The whole band over a category is the target of its first value, so a small bar beside a very large one is as easy
 * to open as the large one; the parts of a stack and the points of a second line are targets of their own.
 */
import { useLayoutEffect, useState, type ReactElement, type ReactNode } from 'react';

import type { ChartKit, InsightCategory, InsightChartType, InsightSeries, InsightValueRef, Reading } from './InsightChart';
import { inked, paint, stackColours, toneOf } from './insightPaint';
import { axisLabel, fullLabel, isCut, isTime, labelled, scaleText, shortName, textWidth, ticks, twoLines, yearOf } from './insightScale';

/** The box before it is measured (and in a test DOM, which measures nothing). */
const FIRST_WIDTH = 560;
const PLOT_HEIGHT = { low: 112, normal: 184 } as const;

/** The size of the element, kept up with its card. */
export function usePlotBox(height: number): { ref: (el: HTMLDivElement | null) => void; width: number; height: number } {
  const [size, setSize] = useState({ width: FIRST_WIDTH, height });
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      if (el.clientWidth > 0) setSize((was) => (was.width === el.clientWidth && was.height === el.clientHeight ? was : { width: el.clientWidth, height: el.clientHeight }));
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(el);
    return () => seen.disconnect();
  }, [el]);
  return { ref: setEl, width: size.width, height: Math.max(height, size.height) };
}

/** A column with a rounded far end, square on the side it grows from. */
function columnPath(x: number, w: number, from: number, to: number): string {
  const r = Math.min(3, w / 2, Math.abs(to - from));
  const s = to < from ? 1 : -1;
  return `M${x} ${from} V${to + s * r} Q${x} ${to} ${x + r} ${to} H${x + w - r} Q${x + w} ${to} ${x + w} ${to + s * r} V${from} Z`;
}

/** The runs of points without a gap: a month with no ratio breaks the line instead of being bridged. */
function runs(points: ({ x: number; y: number } | null)[]): { x: number; y: number }[][] {
  const out: { x: number; y: number }[][] = [[]];
  for (const p of points) {
    if (p === null) out.push([]);
    else out[out.length - 1]!.push(p);
  }
  return out.filter((r) => r.length > 0);
}

const path = (run: readonly { x: number; y: number }[]): string => run.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

export interface Step {
  from: number;
  to: number;
  kind: NonNullable<InsightCategory['kind']>;
}

/** The income statement's steps: each starts where the one before it ended, a subtotal stands on the baseline. */
export function stepsOf(categories: readonly InsightCategory[], values: readonly (number | null)[]): Step[] {
  let run = 0;
  return values.map((v, i) => {
    const kind = categories[i]?.kind ?? 'net';
    const from = kind === 'sum' ? 0 : run;
    run = from + (v ?? 0);
    return { from, to: run, kind };
  });
}

/** A step's colour: money in, money out, a subtotal in ink; a position that may go either way by its sign. */
export function stepColour(palette: string, step: Step): string {
  const tone = step.kind === 'sum' ? 'net' : step.kind === 'net' ? (step.to >= step.from ? 'in' : 'out') : step.kind;
  return paint(palette, tone);
}

export interface InsightPlotProps {
  kit: ChartKit;
  type: Exclude<InsightChartType, 'donut' | 'number' | 'table'>;
  /** The card's rows: one draws a lower plot. */
  rows: number;
  /** Names too long to stand under their column are drawn as rows instead. */
  fallback?: { when: (width: number) => boolean; draw: () => ReactNode };
}

export function InsightPlot({ kit, type, rows, fallback }: InsightPlotProps) {
  const box = usePlotBox(kit.look.height ?? (rows <= 1 ? PLOT_HEIGHT.low : PLOT_HEIGHT.normal));
  const asRows = fallback?.when(box.width) === true;
  const above = kit.look.legend === 'above';
  return (
    <>
      {above && !asRows ? <Legend kit={kit} type={type} /> : null}
      <div style={kit.look.height === undefined || asRows ? undefined : { minBlockSize: kit.look.height }} className={`ic-plot${asRows ? ' ic-plot--rows' : rows <= 1 ? ' ic-plot--low' : ''}`} ref={box.ref}>
        {asRows ? fallback?.draw() : <Drawing kit={kit} type={type} W={box.width} H={box.height} />}
      </div>
      {asRows || above ? null : <Legend kit={kit} type={type} />}
    </>
  );
}

/**
 * A series that is nothing but zeros beside one that is not (a first year's previous year) draws no line, and the
 * steps of a statement have no line beside them.
 */
function drawn(series: readonly InsightSeries[], type: InsightChartType): InsightSeries[] {
  return series.filter((s) => s.role !== 'previous' || (type !== 'waterfall' && s.values.some((v) => v !== null && v !== 0)));
}

function coloursOf(kit: ChartKit, type: InsightChartType, series: readonly InsightSeries[]): string[] {
  return type === 'stack' ? stackColours(kit.palette, series) : series.map((s) => paint(kit.palette, toneOf(s)));
}

/** The legend: only where two things are drawn, each beside the shape and the colour of its marks. */
function Legend({ kit, type }: { kit: ChartKit; type: InsightChartType }) {
  const { data, locale, until } = kit;
  const series = drawn(data.series, type);
  const parts = series.filter((s) => s.role !== 'previous');
  const colours = coloursOf(kit, type, series);
  const running = data.categories.find((c) => c.partial === true && c.to !== undefined);
  const note = running?.to === undefined || type === 'waterfall' ? null : `* ${until(isCut(running.key, running.to) ? running.to : null)}`;
  if (series.length < 2 && note === null) return null;
  // A part that has one value (a section of the balance sheet) carries it here: the column's segment has no room for it.
  const single = type === 'stack' && parts.every((s) => s.values.filter((v) => v !== null).length === 1);
  const text = scaleText(data.unit, Math.max(...series.flatMap((s) => s.values.map((v) => Math.abs(v ?? 0)))), locale, 2);
  return (
    <ul className={`ic-legend${single ? ' ic-legend--values' : ''}${kit.look.legend === 'above' ? ' ic-legend--above' : ''}`}>
      {series.length < 2
        ? null
        : series.map((s, k) => (
            <li key={s.key} className="ic-legend__item">
              <span className={type === 'line' || type === 'area' ? 'ic-key' : s.role === 'previous' && kit.look.previous !== 'bars' ? 'ic-key ic-key--dashed' : 'ic-swatch'} style={inked(colours[k] ?? '')} aria-hidden="true" />
              <span className="ic-legend__name">{s.label[locale]}</span>
              {single && s.role !== 'previous' ? <span className="ic-legend__value">{text(s.values.find((v): v is number => v !== null) ?? 0)}</span> : null}
            </li>
          ))}
      {note === null ? null : <li>{note}</li>}
    </ul>
  );
}

function Drawing({ kit, type, W, H }: { kit: ChartKit; type: InsightPlotProps['type']; W: number; H: number }) {
  const { data, locale, palette, format, until, summary } = kit;
  const cats = data.categories;
  const series = drawn(data.series, type);
  const colours = coloursOf(kit, type, series);
  const keys = cats.map((c) => c.key);
  const time = isTime(keys);
  const n = Math.max(1, cats.length);
  const columns = type === 'bar' || type === 'stack' || type === 'waterfall';
  const steps = type === 'waterfall' ? stepsOf(cats, series[0]?.values ?? cats.map(() => null)) : null;

  // The scale: every value and the baseline. The previous year is a line over a stack, never one of its parts.
  const of = (list: readonly InsightSeries[]) => list.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const parts = series.filter((s) => s.role !== 'previous');
  const sums = (sign: 1 | -1) => cats.map((_, i) => parts.reduce((a, s) => a + Math.max(0, sign * (s.values[i] ?? 0)), 0) * sign);
  const reach = steps !== null ? steps.flatMap((s) => [s.from, s.to]) : type === 'stack' ? [...sums(1), ...sums(-1), ...of(series.filter((s) => s.role === 'previous'))] : of(series);
  const max = Math.max(0, ...reach);
  const min = Math.min(0, ...reach);
  const capped = steps !== null;
  const top = capped ? 20 : 8;
  // A few columns say their amount themselves; the scale beside them would say it a second time.
  const single = series.filter((s) => s.role !== 'previous');
  const amounts = kit.look.amounts === true && (type === 'bar' || type === 'line' || type === 'area') && n <= 6 && single.length === 1 ? single[0]!.values.map((v) => (v === null ? '' : format(v))) : null;
  // Where the money does not fit with its currency it stands without: the total and the hover name it.
  const bare = amounts?.map((a) => a.replace(/^[A-Z]{3}\s/, '')) ?? null;
  const fits = (list: string[] | null): list is string[] => list !== null && list.every((a) => textWidth(a) * 1.12 + 10 <= W / n);
  const inWords = fits(amounts) ? amounts : fits(bare) ? bare : null;
  const printed = inWords !== null;
  const years = time && !printed && new Set(keys.map(yearOf)).size > 1;
  const wrap = !time && cats.some((c) => textWidth(shortName(c.label[locale])) > (W - 60) / n - 10);
  const bottom = printed ? 44 : years || wrap ? 34 : 20;
  // A loss writes its amount under its step: that line is kept free above the names.
  const below = (s: Step) => s.to < 0 && s.from <= 0;
  const foot = bottom + (steps?.some(below) === true ? 14 : 0);
  const marksAt = ticks(min, max, Math.max(2, Math.min(5, Math.round((H - top - foot) / 44))));
  const lo = marksAt[0]!;
  const hi = printed && max > 0 && min === 0 ? max : marksAt[marksAt.length - 1]!;
  const onAxis = scaleText(data.unit, Math.max(hi, -lo), locale);
  const onBar = scaleText(data.unit, Math.max(hi, -lo), locale, 2);
  const left = printed ? 0 : Math.ceil(Math.max(...marksAt.map((v) => textWidth(onAxis(v))))) + 8;
  const y = (v: number) => top + ((hi - v) / (hi - lo)) * (H - top - foot);
  // Before the first layout settles the box can be narrower than its axis: never a negative width.
  const band = Math.max(1, (W - left) / n);
  const cx = (i: number) => left + band * (i + 0.5);
  const words = (c: InsightCategory) => axisLabel(c.key, shortName(c.label[locale]), locale) + (c.partial === true && c.to !== undefined && time ? '*' : '');
  const shown = time ? labelled(keys, Math.max(...cats.map((c) => textWidth(words(c)))), band, cats.findIndex((c) => c.partial === true && c.to !== undefined)) : keys.map(() => true);

  const nameOf = (i: number) => {
    const c = cats[i]!;
    return `${fullLabel(c.key, c.label[locale])}${c.partial === true && c.to !== undefined ? `, ${until(isCut(c.key, c.to) ? c.to : null)}` : ''}`;
  };
  const reading = (i: number): Reading => ({
    title: nameOf(i),
    lines: series.flatMap((s, k) => {
      const v = s.values[i];
      if (v === null || v === undefined) return [];
      // Two periods beside each other are told apart by their own names («Oktober 2026», «Juli 2026»).
      const beside = cats[i]!.previous;
      const name = beside === undefined ? s.label[locale] : s.role === 'previous' ? beside.label[locale] : nameOf(i);
      return [{ value: format(v), ...(series.length > 1 ? { name, colour: colours[k] ?? '' } : {}) }];
    }),
  });

  // The values in reading order, and where a key leads from each: left and right along the periods, up and down between series.
  const offered = (s: InsightSeries, i: number): boolean => s.values[i] !== null && s.values[i] !== undefined && !(type === 'stack' && s.role !== 'previous' && s.values[i] === 0);
  const step = (s: InsightSeries, i: number, by: 1 | -1): InsightValueRef | null => {
    for (let j = i + by; j >= 0 && j < cats.length; j += by) {
      const other = offered(s, j) ? s : type === 'stack' ? series.find((x) => offered(x, j)) : undefined;
      if (other !== undefined) return { series: other.key, key: cats[j]!.key };
    }
    return null;
  };
  const edge = (s: InsightSeries, from: number, by: 1 | -1): InsightValueRef | null => (offered(s, from) ? { series: s.key, key: cats[from]!.key } : step(s, from, by));
  const across = (s: InsightSeries, i: number, by: 1 | -1): InsightValueRef | null => {
    const here = series.filter((x) => offered(x, i));
    const to = here[here.indexOf(s) + by];
    return to === undefined ? null : { series: to.key, key: cats[i]!.key };
  };
  const move = (s: InsightSeries, i: number) => (key: string) =>
    key === 'ArrowLeft' ? step(s, i, -1) : key === 'ArrowRight' ? step(s, i, 1) : key === 'Home' ? edge(s, 0, 1) : key === 'End' ? edge(s, cats.length - 1, -1) : key === 'ArrowUp' ? across(s, i, 1) : key === 'ArrowDown' ? across(s, i, -1) : null;
  const main = series.find((s) => s.role !== 'previous') ?? series[0];
  // The tab stop starts on the newest period, or on the first name.
  const home = main === undefined ? null : time ? edge(main, cats.length - 1, -1) ?? null : (edge(main, 0, 1) ?? null);
  const control = (s: InsightSeries, i: number) => {
    const c = cats[i]!;
    return kit.control({ series: s.key, key: c.key }, `${nameOf(i)}${series.length > 1 ? `, ${s.label[locale]}` : ''}: ${format(s.values[i] ?? 0)}`, reading(i), move(s, i), home);
  };

  // The earlier period is a line over the columns, unless the page wants it as columns of its own.
  const overLine = (s: InsightSeries) => s.role === 'previous' && !(type === 'bar' && kit.look.previous === 'bars');
  const lined = series.map((s, k) => ({ s, k })).filter(({ s }) => type === 'line' || type === 'area' || (columns && overLine(s)));
  const barred = series.map((s, k) => ({ s, k })).filter(({ s }) => columns && !overLine(s));
  // The earlier period stands left of its own, as time runs.
  if (kit.look.previous === 'bars') barred.sort((a, b) => Number(b.s.role === 'previous') - Number(a.s.role === 'previous'));
  const own = barred.filter(({ s }) => s.role !== 'previous').length;
  const thick = Math.min((type === 'waterfall' || !time ? 56 : 40) * (barred.length > own ? 1.85 : 1), band * (n > 8 ? 0.62 : 0.56) * (barred.length > own ? 1.2 : 1));
  const slim = type === 'stack' || barred.length <= 1 ? thick : thick / barred.length;

  const bars = (i: number): (ReactElement | null)[] => {
    let up = 0;
    let down = 0;
    return barred.map(({ s, k }, g) => {
      const v = s.values[i];
      if (v === null || v === undefined) return null;
      const c = cats[i]!;
      let from = 0;
      let to = v;
      if (steps !== null) ({ from, to } = steps[i]!);
      else if (type === 'stack') {
        from = v >= 0 ? up : down;
        to = from + v;
        if (v >= 0) up = to;
        else down = to;
      }
      const colour = steps !== null ? stepColour(palette, steps[i]!) : (colours[k] ?? '');
      const x = cx(i) - thick / 2 + (type === 'stack' ? 0 : g * slim);
      const w = Math.max(1, slim - (barred.length > 1 && type !== 'stack' ? 2 : 0));
      if (type === 'stack') {
        if (v === 0) return null;
        const at = control(s, i);
        const a = y(Math.max(from, to));
        const b = y(Math.min(from, to));
        // Two pixels of the card between parts, never a border; a part too thin for them keeps a pixel of itself.
        // The part on the baseline stands on it.
        const gap = from === 0 ? 0 : Math.min(2, Math.max(0, b - a - 1));
        return <rect key={s.key} {...at.props} className={`ic-value ic-mark ic-part${at.chosen ? ' is-selected' : ''}`} style={inked(colour)} x={x} width={w} y={v < 0 ? a + gap : a} height={Math.max(1, b - a - gap)} />;
      }
      const shape = <path key={s.key} className={`ic-mark${c.partial === true ? ' is-partial' : ''}`} style={inked(colour)} d={columnPath(x, w, y(from), Math.abs(y(to) - y(from)) < 1 && v !== 0 ? y(from) + (v > 0 ? -1 : 1) : y(to))} />;
      if (barred.length <= 1 || (own <= 1 && s === main)) return shape;
      const at = control(s, i);
      return (
        <g key={s.key} {...at.props} className={`ic-value${at.chosen ? ' is-selected' : ''}`}>
          <rect className="ic-hit" x={x} width={w} y={top} height={H - top - foot} />
          {shape}
        </g>
      );
    });
  };

  const whole = type !== 'stack' && own <= 1 && main !== undefined;
  // Under a pair of columns each says its own period, unless both are called the same (a year apart).
  const besides = printed && barred.length > own && cats.every((c) => c.previous !== undefined && c.previous.key.slice(5) !== c.key.slice(5));
  return (
    <svg className="ic-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="group" aria-label={summary}>
      <g aria-hidden="true">
        {(printed ? marksAt.filter((v) => v === 0) : marksAt).map((v) => (
          <g key={v}>
            <line className={v === 0 ? 'ic-zero' : 'ic-grid'} x1={left} x2={W} y1={Math.round(y(v)) + 0.5} y2={Math.round(y(v)) + 0.5} />
            {printed ? null : (
              <text className="ic-axis" x={left - 8} y={y(v) + 4} textAnchor="end">
                {onAxis(v)}
              </text>
            )}
          </g>
        ))}
        {cats.map((c, i) => {
          if (shown[i] !== true) return null;
          if (printed) {
            const off = Math.max(slim / 2 + 1, 15);
            const under: [number, string][] = besides ? [[cx(i) - off, axisLabel(c.previous!.key, '', locale)], [cx(i) + off, words(c)]] : [[cx(i), words(c)]];
            return (
              <g key={c.key}>
                {under.map(([x, word]) => (
                  <text key={x} className="ic-axis ic-axis--name" x={x} y={H - 26} textAnchor="middle">
                    {word}
                  </text>
                ))}
                <text className="ic-axis ic-axis--amount" x={cx(i)} y={H - 7} textAnchor="middle">
                  {inWords?.[i]}
                </text>
              </g>
            );
          }
          const lines = time ? [words(c)] : (twoLines(words(c), band - 10) ?? twoLines(words(c), band - 4) ?? [words(c)]);
          const newYear = years && keys.findIndex((k, j) => shown[j] === true && yearOf(k) === yearOf(keys[i]!)) === i;
          return (
            <text key={c.key} className="ic-axis ic-axis--name" x={cx(i)} y={H - bottom + 16} textAnchor="middle">
              {lines.map((l, k) => (
                <tspan key={k} x={cx(i)} dy={k === 0 ? 0 : 14}>
                  {l}
                </tspan>
              ))}
              {newYear ? (
                <tspan x={cx(i)} dy={14} className="ic-axis__year">
                  {yearOf(keys[i]!)}
                </tspan>
              ) : null}
            </text>
          );
        })}
      </g>
      {type === 'area'
        ? lined.map(({ s, k }) => (
            <g key={s.key} className="ic-area" style={inked(colours[k] ?? '')} aria-hidden="true">
              {runs(s.values.map((v, i) => (v === null ? null : { x: cx(i), y: y(v) })))
                .filter((r) => r.length > 1 && s.role !== 'previous')
                .map((r, j) => (
                  <path key={j} d={`${path(r)} L${r[r.length - 1]!.x} ${y(0)} L${r[0]!.x} ${y(0)} Z`} />
                ))}
            </g>
          ))
        : null}
      {cats.map((c, i) => {
        const at = whole && offered(main, i) ? control(main, i) : null;
        const marks = bars(i);
        // The column of the period before is a value of its own: beside the category's control, never inside it.
        const others = at === null ? [] : marks.filter((m) => m?.type === 'g');
        const own = others.length === 0 ? marks : marks.filter((m) => m?.type !== 'g');
        const cat = (
          <g key={c.key} className={`ic-cat${at !== null ? ' ic-value' : ''}${at?.chosen === true ? ' is-selected' : ''}`} {...(at?.props ?? {})} {...kit.over(reading(i))}>
            <rect className="ic-band" x={left + band * i} width={band} y={top - 4} height={H - top - (printed ? 0 : foot) + 4} rx={4} />
            {own}
            {steps !== null ? (
              <text className="ic-cap" x={cx(i)} y={below(steps[i]!) ? y(Math.min(steps[i]!.from, steps[i]!.to)) + 14 : y(Math.max(steps[i]!.from, steps[i]!.to)) - 6} textAnchor="middle" aria-hidden="true">
                {onBar(series[0]?.values[i] ?? 0)}
              </text>
            ) : null}
          </g>
        );
        return others.length === 0 ? (
          cat
        ) : (
          <g key={c.key}>
            {cat}
            <g {...kit.over(reading(i))}>{others}</g>
          </g>
        );
      })}
      {steps?.slice(0, -1).map((s, i) => <line key={i} className="ic-grid" x1={cx(i) + thick / 2} x2={cx(i + 1) - thick / 2} y1={Math.round(y(s.to)) + 0.5} y2={Math.round(y(s.to)) + 0.5} aria-hidden="true" />)}
      {lined.map(({ s, k }) => (
        <g key={s.key} style={inked(colours[k] ?? '')}>
          {runs(s.values.map((v, i) => (v === null ? null : { x: cx(i), y: y(v) }))).map((r, j) => (
            <path key={j} className={`ic-line${s.role === 'previous' ? ' ic-line--previous' : ''}`} d={path(r)} aria-hidden="true" />
          ))}
          {s.values.map((v, i) => {
            if (v === null || v === undefined) return null;
            const own = !(whole && s === main);
            const at = own ? control(s, i) : null;
            const small = s.role === 'previous';
            const dot = <circle className={`ic-dot${small ? ' ic-dot--small' : ''}`} cx={cx(i)} cy={y(v)} r={n > 18 ? 3 : 4} />;
            if (at === null) return <g key={cats[i]!.key} className="ic-still" aria-hidden="true">{dot}</g>;
            return (
              <g key={cats[i]!.key} {...at.props} className={`ic-value${at.chosen ? ' is-selected' : ''}`} {...kit.over(reading(i))}>
                <circle className="ic-hit" cx={cx(i)} cy={y(v)} r={Math.max(6, Math.min(12, band / 2))} />
                {dot}
              </g>
            );
          })}
        </g>
      ))}
    </svg>
  );
}
