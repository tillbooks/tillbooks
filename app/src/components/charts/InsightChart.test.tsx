/**
 * D303 point 3, the Studio half: every value an Insights card shows is a target that names its series and key, so
 * the engine can open the bookings behind it. A key figure's previous year (`previous_year`, `total`) and each month
 * of its line and its table (`trend`, the month) included; the table under a three-row chart is buttons too.
 *
 * And that a person can read it: months and names, a value scale, the steps' names, a legend in its mark's colour.
 * Synthetic data only: invented names, invented figures.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { InsightChart, PREVIOUS_SERIES, TREND_SERIES, type InsightChartProps, type InsightChartType, type InsightData } from './InsightChart';
import { stepsOf } from './InsightPlot';
import { labelled, monthName, scaleText, ticks } from './insightScale';

const T = (de: string) => ({ en: de, 'de-CH': de });
const format = (v: number) => `CHF ${(v / 100).toFixed(2)}`;

const FIGURE: InsightData = {
  unit: 'money',
  categories: [{ key: 'total', label: T('Total') }],
  series: [{ key: 'current', label: T('Nettoerlöse'), role: 'in', values: [1_250_000] }],
  previous: 980_000,
  trend: [
    { key: '2026-09', value: 310_000 },
    { key: '2026-10', value: 290_000 },
    { key: '2026-11', value: 330_000 },
    { key: '2026-12', value: 320_000 },
  ],
};

const BARS: InsightData = {
  unit: 'money',
  categories: [
    { key: '2026-Q1', label: T('2026-Q1') },
    { key: '2026-Q2', label: T('2026-Q2') },
  ],
  series: [
    { key: 'current', label: T('Umsatz'), role: 'in', values: [400_000, 450_000] },
    { key: 'previous_year', label: T('Vorjahr'), role: 'previous', values: [380_000, 410_000] },
  ],
};

const until = (date: string | null) => (date === null ? 'läuft noch' : `bis ${date.slice(8)}.${date.slice(5, 7)}.`);

function draw(data: InsightData, type: InsightChartType, more: Partial<InsightChartProps> = {}) {
  const onValue = vi.fn();
  const view = render(<InsightChart data={data} type={type} palette="geldfluss" h={2} locale="de-CH" format={format} until={until} previousLabel="Vorjahr" summary="Übersicht" onValue={onValue} {...more} />);
  return { onValue, root: view.container.firstElementChild as HTMLElement };
}

const figure = (h: number, selected: { series: string; key: string } | null = null) => draw(FIGURE, 'number', { h, selected, summary: 'Nettoerlöse' }).onValue;
const texts = (root: ParentNode, css: string) => [...root.querySelectorAll(css)].map((el) => el.textContent);
const ink = (el: Element | null | undefined) => (el as HTMLElement | null | undefined)?.style.getPropertyValue('--ic-ink');

const months = (year: number, count = 12, value = (i: number) => (i + 1) * 100_000): InsightData => ({
  unit: 'money',
  categories: Array.from({ length: count }, (_, i) => {
    const key = `${year + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
    return { key, label: T(monthName(key, 'de-CH')) };
  }),
  series: [{ key: 'current', label: T('Umsatz'), role: 'in', values: Array.from({ length: count }, (_, i) => value(i)) }],
});

const STEPS: InsightData = {
  unit: 'money',
  categories: [
    { key: 'erloes', label: T('Erlös'), kind: 'in' },
    { key: 'material', label: T('Material'), kind: 'out' },
    { key: 'brutto', label: T('Bruttogewinn'), kind: 'sum' },
    { key: 'finanz', label: T('Finanzen'), kind: 'net' },
    { key: 'gewinn', label: T('Ergebnis'), kind: 'sum' },
  ],
  // The engine writes a subtotal as its own value: 100'000 less 130'000 is a loss of 30'000.
  series: [{ key: 'current', label: T('2026'), role: 'net', values: [10_000_000, -13_000_000, -3_000_000, -500_000, -3_500_000] }],
};

const BALANCE: InsightData = {
  unit: 'money',
  categories: [{ key: 'aktiven', label: T('Aktiven') }, { key: 'passiven', label: T('Passiven') }],
  series: [
    { key: 'umlaufvermoegen', label: T('Umlaufvermögen'), role: 'in', values: [8_000_000, null] },
    { key: 'anlagevermoegen', label: T('Anlagevermögen'), role: 'in', values: [4_000_000, null] },
    { key: 'kurzfristiges_fremdkapital', label: T('Kurzfristiges Fremdkapital'), role: 'out', values: [null, 5_000_000] },
    { key: 'langfristiges_fremdkapital', label: T('Langfristiges Fremdkapital'), role: 'out', values: [null, 3_000_000] },
    { key: 'eigenkapital', label: T('Eigenkapital'), role: 'net', values: [null, 4_000_000] },
  ],
};

const NAMES = Array.from({ length: 12 }, (_, i) => `Muster Gebäudetechnik und Haustechnik ${i + 1} GmbH`);
const RANKED: InsightData = {
  unit: 'money',
  categories: NAMES.map((n, i) => ({ key: `c${i}`, label: T(n) })),
  series: [{ key: 'current', label: T('Umsatz'), role: 'in', values: NAMES.map((_, i) => (12 - i) * 250_000 - (i === 11 ? 600_000 : 0)) }],
};

describe('InsightChart: every value it shows opens its bookings', () => {
  it('a key figure: the figure, its previous year and each of its last three months are buttons naming series and key', () => {
    const onValue = figure(3);
    fireEvent.click(screen.getByRole('button', { name: `Nettoerlöse: ${format(1_250_000)}` }));
    expect(onValue).toHaveBeenLastCalledWith({ series: 'current', key: 'total' });
    fireEvent.click(screen.getByRole('button', { name: format(980_000) }));
    expect(onValue).toHaveBeenLastCalledWith({ series: PREVIOUS_SERIES, key: 'total' });
    const table = screen.getByRole('table');
    for (const [name, key, value] of [['Oktober 2026', '2026-10', 290_000], ['November 2026', '2026-11', 330_000], ['Dezember 2026', '2026-12', 320_000]] as const) {
      fireEvent.click(within(within(table).getByRole('row', { name: new RegExp(name) })).getByRole('button', { name: format(value) }));
      expect(onValue).toHaveBeenLastCalledWith({ series: TREND_SERIES, key });
    }
  });

  it('the months of its line take the keyboard: one tab stop, arrows move, Enter opens the month, a click too', () => {
    const onValue = figure(2);
    const shown = screen.getAllByRole('button', { name: /^(September|Oktober|November|Dezember) 2026: / });
    expect(shown).toHaveLength(FIGURE.trend!.length);
    expect(shown.filter((m) => m.getAttribute('tabindex') === '0')).toHaveLength(1);
    const last = screen.getByRole('button', { name: `Dezember 2026: ${format(320_000)}` });
    expect(last).toHaveAttribute('tabindex', '0');
    act(() => last.focus());
    fireEvent.keyDown(last, { key: 'ArrowLeft' });
    const nov = screen.getByRole('button', { name: `November 2026: ${format(330_000)}` });
    expect(document.activeElement).toBe(nov);
    expect(nov).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(nov, { key: 'Enter' });
    expect(onValue).toHaveBeenLastCalledWith({ series: TREND_SERIES, key: '2026-11' });
    fireEvent.keyDown(nov, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: `September 2026: ${format(310_000)}` }));
    fireEvent.click(screen.getByRole('button', { name: `Oktober 2026: ${format(290_000)}` }));
    expect(onValue).toHaveBeenLastCalledWith({ series: TREND_SERIES, key: '2026-10' });
  });

  it('the value the data panel shows is marked, the previous year too', () => {
    figure(3, { series: PREVIOUS_SERIES, key: 'total' });
    expect(screen.getByRole('button', { name: format(980_000) })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a chart at three rows: every cell of the table under it is a button for its series and category', () => {
    const { onValue } = draw(BARS, 'bar', { h: 3 });
    const below = document.querySelector('.ic-table--below') as HTMLElement;
    expect(within(below).getAllByRole('button')).toHaveLength(4);
    fireEvent.click(within(below).getByRole('button', { name: format(410_000) }));
    expect(onValue).toHaveBeenLastCalledWith({ series: 'previous_year', key: '2026-Q2' });
  });

  it.each(['bar', 'line', 'area', 'stack', 'waterfall', 'donut'] as const)('%s: one tab stop, and every value is reached by a key and named with its exact amount', (type) => {
    const data = type === 'waterfall' ? STEPS : type === 'stack' ? BALANCE : type === 'donut' ? RANKED : months(2026);
    const { onValue } = draw(data, type);
    const values = data.series.flatMap((s) => s.values.flatMap((v, i) => (v === null ? [] : [{ series: s.key, key: data.categories[i]!.key, v }])));
    expect(document.querySelectorAll('.insight-chart [tabindex="0"]')).toHaveLength(1);
    for (const { series, key, v } of values) {
      const el = document.querySelector(`[role="button"][data-series="${series}"][data-key="${key}"]`)!;
      expect(el.getAttribute('aria-label')).toContain(format(v));
      fireEvent.keyDown(el, { key: 'Enter' });
      expect(onValue).toHaveBeenLastCalledWith({ series, key });
    }
  });
});

describe('InsightChart: a chart reads without help (point 9)', () => {
  it('names its months and carries a value scale in Swiss grouping, the baseline on it', () => {
    const { root } = draw(months(2026), 'bar');
    expect(texts(root, '.ic-axis--name')).toEqual(['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']);
    const scale = texts(root, '.ic-axis:not(.ic-axis--name)');
    expect(scale[0]).toBe('0');
    expect(scale).toContain("10'000");
    expect(scale.length).toBeGreaterThanOrEqual(3);
  });

  it('two years: January carries its label and every year is named once', () => {
    const { root } = draw(months(2025, 24), 'line');
    const names = texts(root, '.ic-axis--name');
    expect(names.filter((x) => x?.startsWith('Jan'))).toEqual(['Jan2025', 'Jan2026']);
    expect(texts(root, '.ic-axis__year')).toEqual(['2025', '2026']);
  });

  it('one month many times larger and one below zero: both stand on the scale, the small ones stay targets of a whole band', () => {
    const { root } = draw(months(2026, 12, (i) => (i === 4 ? 480_000_000 : i === 6 ? -60_000_000 : 900_000)), 'bar');
    const scale = texts(root, '.ic-axis:not(.ic-axis--name)');
    expect(scale[0]).toMatch(/^-\d.* Mio\.$/);
    expect(scale.at(-1)).toMatch(/^\d.* Mio\.$/);
    const bands = [...root.querySelectorAll('.ic-cat.ic-value > .ic-band')].map((b) => Number(b.getAttribute('height')));
    expect(bands).toHaveLength(12);
    expect(Math.min(...bands)).toBeGreaterThan(100);
  });

  it('the running month is marked on the axis and explained in one note', () => {
    const data = months(2026);
    data.categories[11] = { ...data.categories[11]!, partial: true, to: '2026-12-22' };
    const { root } = draw(data, 'bar');
    expect(texts(root, '.ic-axis--name').at(-1)).toBe('Dez*');
    expect(root.querySelector('.ic-legend')).toHaveTextContent('* bis 22.12.');
    // A quarter whose figure takes in all of it (what is owed for it) is running, not cut.
    const quarter = { ...BARS, categories: [BARS.categories[0]!, { ...BARS.categories[1]!, partial: true, to: '2026-06-30' }] };
    expect(draw(quarter, 'bar').root.querySelector('.ic-legend')).toHaveTextContent('* läuft noch');
  });

  it('the income statement names every step, writes its amount and draws a loss below the line', () => {
    const { root } = draw(STEPS, 'waterfall');
    for (const c of STEPS.categories) expect(root).toHaveTextContent(c.label['de-CH']);
    expect(texts(root, '.ic-cap')).toEqual(["100'000", "-130'000", "-30'000", "-5'000", "-35'000"]);
    expect(stepsOf(STEPS.categories, STEPS.series[0]!.values).map(({ from, to }) => [from, to])).toEqual([[0, 10_000_000], [10_000_000, -3_000_000], [0, -3_000_000], [-3_000_000, -3_500_000], [0, -3_500_000]]);
  });

  it('the income statement in a narrow card, or with long names: a row per step, its name in full', () => {
    const long = { ...STEPS, categories: STEPS.categories.map((c) => ({ ...c, label: T(`${c.label['de-CH']} aus Gebäudetechnik`) })) };
    const { root } = draw(long, 'waterfall');
    expect(texts(root, '.ic-row__name')).toEqual(long.categories.map((c) => c.label['de-CH']));
    expect(texts(root, '.ic-row__value')).toEqual(["100'000", "-130'000", "-30'000", "-5'000", "-35'000"]);
  });

  it('twelve long names: each has a row of its own with its whole name and its amount', () => {
    const { root } = draw(RANKED, 'bar');
    expect(texts(root, '.ic-row__name')).toEqual(NAMES);
    expect(texts(root, '.ic-row__value').slice(0, 2)).toEqual(["30'000", "27'500"]);
    expect(texts(root, '.ic-row__value').at(-1)).toBe("-3'500");
  });

  it('a value shows itself in words when it takes the focus', () => {
    draw(BARS, 'bar');
    act(() => (screen.getByRole('button', { name: `Q2 2026, Umsatz: ${format(450_000)}` }) as unknown as HTMLElement).focus());
    const card = document.querySelector('.ic-reading') as HTMLElement;
    expect(card).toHaveTextContent('Q2 2026');
    expect(card).toHaveTextContent(`Umsatz${format(450_000)}`);
    expect(card).toHaveTextContent(`Vorjahr${format(410_000)}`);
  });

  it('one thing drawn has no legend; two have one', () => {
    expect(draw(months(2026), 'bar').root.querySelector('.ic-legend')).toBeNull();
    expect(texts(draw(BARS, 'bar').root, '.ic-legend__name')).toEqual(['Umsatz', 'Vorjahr']);
  });

  it('English: English months', () => {
    const { root } = draw(months(2026), 'bar', { locale: 'en' });
    expect(texts(root, '.ic-axis--name')).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  });
});

describe('InsightChart: a legend wears the colour of its mark', () => {
  it.each(['geldfluss', 'tinte', 'blau', 'ocker', 'bunt', 'kontrast'])('Bilanz in %s: every part and its row share one colour, and no two parts share it', (palette) => {
    const { root } = draw(BALANCE, 'stack', { palette });
    const rows = [...root.querySelectorAll('.ic-legend__item')];
    const colours = BALANCE.series.map((s, i) => {
      const mark = ink(root.querySelector(`.ic-part[data-series="${s.key}"]`));
      expect(mark).toBeTruthy();
      expect(ink(rows[i]!.querySelector('.ic-swatch'))).toBe(mark);
      expect(rows[i]).toHaveTextContent(`${s.label['de-CH']}${scaleText('money', 8_000_000, 'de-CH')(s.values.find((v) => v !== null)!)}`);
      return mark;
    });
    expect(new Set(colours).size).toBe(BALANCE.series.length);
  });

  it('the ring: every slice and its row share one colour', () => {
    const parts: InsightData = { ...RANKED, categories: RANKED.categories.slice(0, 5), series: [{ ...RANKED.series[0]!, role: 'out', values: [5, 4, 3, 2, 1].map((x) => x * 100_000) }] };
    const { root } = draw(parts, 'donut');
    const slices = [...root.querySelectorAll('.ic-slice')].map(ink);
    expect([...root.querySelectorAll('.ic-parts .ic-swatch')].map(ink)).toEqual(slices);
    expect(new Set(slices).size).toBe(5);
    expect(texts(root, '.ic-parts__share')).toEqual(['33.3 %', '26.7 %', '20.0 %', '13.3 %', '6.7 %']);
  });
});

describe('insightScale', () => {
  it('where not every month fits, the running one keeps its label, so its star is seen', () => {
    const keys = months(2026).categories.map((c) => c.key);
    const at = (set: boolean[]) => set.flatMap((x, i) => (x ? [i + 1] : []));
    expect(at(labelled(keys, 30, 20))).toEqual([1, 3, 5, 7, 9, 11]);
    expect(at(labelled(keys, 30, 20, 11))).toEqual([2, 4, 6, 8, 10, 12]);
    expect(at(labelled(keys, 30, 14, 11))).toEqual([3, 6, 9, 12]);
  });

  it('writes one form per scale: whole francs, millions from a million on, percent', () => {
    expect(scaleText('money', 5_000_000, 'de-CH')(5_000_000)).toBe("50'000");
    expect(scaleText('money', 5_000_000, 'de-CH')(-250_000)).toBe("-2'500");
    expect(scaleText('money', 150_000_000, 'de-CH')(150_000_000)).toBe('1.5 Mio.');
    expect(scaleText('money', 150_000_000, 'en')(50_000_000)).toBe('0.5 m');
    expect(scaleText('bp', 5000, 'de-CH')(2550)).toBe('25.5 %');
  });

  it('steps in 1, 2 or 5, around the baseline', () => {
    expect(ticks(-60_000, 4_800_000, 5)).toEqual([-1_000_000, 0, 1_000_000, 2_000_000, 3_000_000, 4_000_000, 5_000_000]);
    expect(ticks(0, 0, 4).length).toBeGreaterThan(1);
  });
});

describe('what is drawn is the figure', () => {
  const PARTS: InsightData = {
    unit: 'money',
    categories: [{ key: '2026-10', label: T('Okt') }, { key: '2026-11', label: T('Nov') }],
    series: [
      { key: 'material', label: T('Material'), role: 'out', values: [600_000, 500_000] },
      { key: 'personal', label: T('Personal'), role: 'out', values: [400_000, 300_000] },
      { key: 'previous_year', label: T('Vorjahr'), role: 'previous', values: [900_000, 700_000] },
    ],
  };
  const top = (root: HTMLElement) => Math.max(...texts(root, '.ic-axis:not(.ic-axis--name)').map((x) => Number((x ?? '').replace(/'/g, ''))));

  it('a stack: the previous year is a line over it, never a part of the column', () => {
    const { root, onValue } = draw(PARTS, 'stack');
    expect(root.querySelectorAll('.ic-part')).toHaveLength(4);
    expect(root.querySelectorAll('.ic-line--previous')).toHaveLength(1);
    // 10'000 is the highest column; last year's 9'000 on top of it would need a scale to 20'000.
    expect(top(root)).toBeLessThan(15_000);
    expect(root.querySelector('.ic-legend .ic-key--dashed')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Okt, Vorjahr: ${format(900_000)}` }));
    expect(onValue).toHaveBeenLastCalledWith({ series: 'previous_year', key: '2026-10' });
  });

  it('a stack whose previous year is the highest: the line still stands on the scale', () => {
    const { root } = draw({ ...PARTS, series: PARTS.series.map((s) => (s.role === 'previous' ? { ...s, values: [2_900_000, 700_000] } : s)) }, 'stack');
    expect(top(root)).toBeGreaterThanOrEqual(29_000);
  });

  it('a ring or steps asked for several parts over several names stay a stack: no part is lost', () => {
    for (const type of ['donut', 'waterfall'] as const) {
      const { root } = draw(BALANCE, type);
      expect(root.querySelector('.ic-ring')).toBeNull();
      expect(root.querySelectorAll('.ic-part')).toHaveLength(5);
      expect(texts(root, '.ic-legend__value')).toEqual(["80'000", "40'000", "50'000", "30'000", "40'000"]);
      cleanup();
    }
  });

  it('a stack: the arrows reach a previous year of zero too', () => {
    draw({ ...PARTS, series: PARTS.series.map((s) => (s.role === 'previous' ? { ...s, values: [0, 700_000] } : s)) }, 'stack');
    act(() => screen.getByRole('button', { name: `Okt, Personal: ${format(400_000)}` }).focus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toHaveAccessibleName(`Okt, Vorjahr: ${format(0)}`);
  });

  it('steps with a previous year: one column per step, in the size of its value', () => {
    const { root } = draw({ ...STEPS, series: [...STEPS.series, { key: 'previous_year', label: T('Vorjahr'), role: 'previous', values: [1, 2, 3, 4, 5] }] }, 'waterfall');
    expect(root.querySelectorAll('.ic-mark')).toHaveLength(5);
    expect(root.querySelector('.ic-legend')).toBeNull();
  });

  it('a ring with a part below zero says amounts, never a share', () => {
    const { root } = draw({ ...RANKED, categories: RANKED.categories.slice(0, 3), series: [{ ...RANKED.series[0]!, values: [600_000, 400_000, -200_000] }] }, 'donut');
    expect(texts(root, '.ic-parts__share')).toEqual(["6'000", "4'000", "-2'000"]);
    expect(root.querySelectorAll('.ic-slice')).toHaveLength(2);
    expect(root.querySelector('.ic-ring .ic-cap')).toBeNull();
  });

  it('an amount beside millions never reads as zero, and thousands of millions are grouped', () => {
    const bar = scaleText('money', 125_000_000, 'de-CH', 2);
    expect([125_000_000, -320_000, 499_999, 500_000, 0, -7].map(bar)).toEqual(['1.25 Mio.', "-3'200", "5'000", '0.01 Mio.', '0', '-0.07']);
    expect(scaleText('money', 120_000_000_000, 'de-CH')(120_050_000_000)).toBe("1'200.5 Mio.");
    expect([0, 1, 2, 3].map(scaleText('bp', 3, 'de-CH'))).toEqual(['0 %', '0.01 %', '0.02 %', '0.03 %']);
  });

  it('a loss writes its amount between its step and the names', () => {
    // The deepest step ends exactly on the lowest line of the scale: the worst case.
    const { root } = draw({ ...STEPS, series: [{ ...STEPS.series[0]!, values: [10_000_000, -20_000_000, -10_000_000, 0, -10_000_000] }] }, 'waterfall', { h: 1 });
    const names = Math.min(...[...root.querySelectorAll('.ic-axis--name')].map((el) => Number(el.getAttribute('y'))));
    for (const el of root.querySelectorAll('.ic-cat .ic-cap')) expect(Number(el.getAttribute('y'))).toBeLessThanOrEqual(names - 12);
  });
});
