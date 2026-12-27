/**
 * The Insights chart with its names beside it (D303): ranked parts (customers, accounts, bank accounts), the steps of
 * the income statement in a narrow card, and the ring with the share of every part.
 *
 * A name is never squeezed under a thin column: where the names do not fit there, each value takes a row, its name in
 * full, its bar on one shared scale, its amount at the end. Where the card is narrow, the bar goes under the name.
 */
import type { InsightChartType, InsightValueRef, ChartKit, Reading } from './InsightChart';
import { inked, paint, toneOf } from './insightPaint';
import { fullLabel, scaleText, shortName, twoLines } from './insightScale';
import { stepColour, stepsOf } from './InsightPlot';

/** Whether the names do not fit under their columns at this width (on two lines at most). */
export function needsRows(kit: ChartKit, type: InsightChartType, width: number): boolean {
  const cats = kit.data.categories;
  if (type === 'bar' && cats.length > 6) return true;
  const band = (width - 60) / Math.max(1, cats.length) - 6;
  return cats.some((c) => twoLines(shortName(c.label[kit.locale]), band) === null);
}

/** Up and down through the rows, Home and End to their ends. */
function along(keys: readonly string[], series: string, i: number) {
  return (key: string): InsightValueRef | null => {
    const to = key === 'ArrowDown' || key === 'ArrowRight' ? i + 1 : key === 'ArrowUp' || key === 'ArrowLeft' ? i - 1 : key === 'Home' ? 0 : key === 'End' ? keys.length - 1 : -1;
    const next = keys[to];
    return next === undefined ? null : { series, key: next };
  };
}

export function InsightRows({ kit, type }: { kit: ChartKit; type: InsightChartType }) {
  const { data, locale, format, palette, summary } = kit;
  const s = data.series[0];
  if (s === undefined) return null;
  const steps = type === 'waterfall' ? stepsOf(data.categories, s.values) : s.values.map((v) => ({ from: 0, to: v ?? 0, kind: 'net' as const }));
  const hi = Math.max(0, ...steps.flatMap((x) => [x.from, x.to]));
  const lo = Math.min(0, ...steps.flatMap((x) => [x.from, x.to]));
  const at = (v: number) => ((v - lo) / (hi - lo || 1)) * 100;
  const text = scaleText(data.unit, Math.max(hi, -lo), locale, 2);
  const keys = data.categories.map((c) => c.key);
  return (
    <ul className="ic-rows" aria-label={summary}>
      {data.categories.map((c, i) => {
        const v = s.values[i] ?? 0;
        const step = steps[i]!;
        const name = fullLabel(c.key, c.label[locale]);
        const reading: Reading = { title: name, lines: [{ value: format(v) }] };
        const control = kit.control({ series: s.key, key: c.key }, `${name}: ${format(v)}`, reading, along(keys, s.key, i), { series: s.key, key: keys[0]! });
        const from = at(Math.min(step.from, step.to));
        const colour = type === 'waterfall' ? stepColour(palette, step) : paint(palette, toneOf(s));
        return (
          <li key={c.key}>
            <button type="button" {...control.props} {...kit.over(reading)} className={`ic-row ic-value${control.chosen ? ' is-selected' : ''}`}>
              <span className="ic-row__name">{shortName(name)}</span>
              <span className="ic-row__track" aria-hidden="true">
                {lo < 0 ? <span className="ic-row__zero" style={{ insetInlineStart: `${at(0)}%` }} /> : null}
                {step.to === step.from ? null : <span className="ic-row__bar" style={{ ...inked(colour), insetInlineStart: `${from}%`, inlineSize: `${Math.abs(at(step.to) - at(step.from))}%` }} />}
              </span>
              <span className="ic-row__value">{text(v)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const R = 60;
const HOLE = 0.6;

/** The ring: the parts from the largest on in shades of one hue, each named beside it with its share. */
export function InsightRing({ kit }: { kit: ChartKit }) {
  const { data, locale, format, palette, summary } = kit;
  const s = data.series[0];
  if (s === undefined) return null;
  const values = s.values.map((v) => v ?? 0);
  const total = values.reduce((a, v) => a + Math.max(0, v), 0);
  // A part below zero has no share of a whole: then the list says amounts, and only the positive parts are on the ring.
  const mixed = values.some((v) => v < 0);
  const text = scaleText(data.unit, Math.max(...values.map(Math.abs)), locale, 2);
  const keys = data.categories.map((c) => c.key);
  const colours = values.map((_, i) => paint(palette, toneOf(s), i, values.length));
  let turn = 0;
  const parts = data.categories.map((c, i) => {
    const v = values[i]!;
    const share = total === 0 ? 0 : Math.max(0, v) / total;
    const a0 = turn;
    turn += share * Math.PI * 2;
    const name = fullLabel(c.key, c.label[locale]);
    const percent = `${(share * 100).toFixed(1)} %`;
    const reading: Reading = { title: name, lines: [{ value: format(v), ...(mixed ? {} : { name: percent }) }] };
    return { c, i, v, share, a0, a1: turn, percent, name, reading, control: kit.control({ series: s.key, key: c.key }, `${name}: ${format(v)}${mixed ? '' : `, ${percent}`}`, reading, along(keys, s.key, i), { series: s.key, key: keys[0]! }) };
  });
  const point = (r: number, a: number) => `${(R + r * Math.sin(a)).toFixed(2)} ${(R - r * Math.cos(a)).toFixed(2)}`;
  const slice = (a0: number, a1: number) => {
    if (a1 - a0 > Math.PI * 1.9999) return [0, Math.PI].map((a) => `M${point(R - 1, a)} A${R - 1} ${R - 1} 0 0 1 ${point(R - 1, a + Math.PI)} L${point(R * HOLE, a + Math.PI)} A${R * HOLE} ${R * HOLE} 0 0 0 ${point(R * HOLE, a)} Z`).join(' ');
    const large = a1 - a0 > Math.PI ? 1 : 0;
    return `M${point(R - 1, a0)} A${R - 1} ${R - 1} 0 ${large} 1 ${point(R - 1, a1)} L${point(R * HOLE, a1)} A${R * HOLE} ${R * HOLE} 0 ${large} 0 ${point(R * HOLE, a0)} Z`;
  };
  return (
    <div className="ic-ring">
      <svg className="ic-ring__svg" viewBox={`0 0 ${2 * R} ${2 * R}`} aria-hidden="true">
        {parts.map((p) => (p.share <= 0 ? null : <path key={p.c.key} className={`ic-value ic-slice${p.control.chosen ? ' is-selected' : ''}`} style={inked(colours[p.i] ?? '')} d={slice(p.a0, p.a1)} onClick={p.control.props['onClick'] as () => void} {...kit.over(p.reading)} />))}
        {mixed ? null : (
          <text className="ic-cap" x={R} y={R + 4} textAnchor="middle">
            {text(total)}
          </text>
        )}
      </svg>
      <ul className="ic-parts" aria-label={summary}>
        {parts.map((p) => (
          <li key={p.c.key}>
            <button type="button" {...p.control.props} {...kit.over(p.reading)} className={`ic-parts__row ic-value${p.control.chosen ? ' is-selected' : ''}`}>
              <span className="ic-swatch" style={inked(colours[p.i] ?? '')} aria-hidden="true" />
              <span className="ic-parts__name">{shortName(p.name)}</span>
              {kit.look.partAmounts === true && !mixed ? <span className="ic-parts__amount">{format(p.v)}</span> : null}
              <span className="ic-parts__share">{mixed ? text(p.v) : p.percent}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
