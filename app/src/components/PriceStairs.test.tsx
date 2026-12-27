/** The staircase draws what it is given: text for text, a height per step, and nothing worked out. Figures invented. */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { StairsChart } from './charts/StairsChart';
import { PriceStairs, type PriceStairsProps } from './PriceStairs';

const width = vi.hoisted(() => ({ now: 1100 }));
vi.mock('./workspace/useWidth', () => ({ useWidth: () => [() => {}, width.now] }));
afterEach(() => {
  cleanup();
  width.now = 1100;
});

const steps: PriceStairsProps['steps'] = [
  { id: 'a', name: 'Grundpreis', how: 'der genaueste gilt', rule: 'Preis Handwerk', note: 'seit 05.01.2026', after: '37.00', place: 3700 },
  { id: 'b', name: 'Rabatt', rule: 'Aktion', after: '34.04', effect: '−2.96', place: 3404 },
];
const losers = { at: 'a', list: ['1', '2', '3', '4', '5'].map((id) => ({ id, name: `Preis ${id}`, price: `3${id}.00`, why: 'genauerer Preis gilt' })) };
const show = (props: Partial<PriceStairsProps> = {}) =>
  render(
    <I18nProvider>
      <PriceStairs label="Preis 34.04" unit="CHF je Bund" steps={steps} {...props} />
    </I18nProvider>,
  ).container;
const heights = (el: HTMLElement) => [...el.querySelectorAll('.stairs-dot')].map((d) => Number(d.getAttribute('cy')));

describe('PriceStairs', () => {
  it('draws one column per step, lower for a lower price, and says what it is given', () => {
    const el = show();
    expect(el.querySelectorAll('.stairs-cols')[0]!.children).toHaveLength(2);
    expect(el).toHaveTextContent(/^CHF je Bund/);
    const [start, step, end] = heights(el);
    expect(step).toBeGreaterThan(start!);
    expect(end).toBe(step);
    expect([...el.querySelectorAll('text')].map((x) => x.textContent)).toEqual(['37.00', '−2.96', '34.04']);
  });

  it('a change under its step has its unit, in the drawing the price after it names it', () => {
    const el = show({ steps: [steps[0]!, { ...steps[1]!, effect: '−0.12', effectAlone: '−0.12 je m', after: '1.38 je m' }, { id: 'u', name: 'Einheit', rule: '1 Bund = 25 m', after: '34.04', place: 3404 }] });
    expect(el.querySelector('.is-step')).toHaveTextContent('−0.12 → 1.38 je m');
    expect(el.querySelector('.stairs-under')!.children[1]!.querySelector('.stairs-num')).toHaveTextContent('−0.12 je m');
  });

  it('without a price nothing is drawn, and the words stay', () => {
    const el = show({ steps: [{ ...steps[0]!, after: '–', place: null }], losers });
    expect(el.querySelector('svg.stairs-svg')).toBeNull();
    expect(el).toHaveTextContent('Preis Handwerk–');
    expect(within(el).getAllByRole('listitem').length).toBeGreaterThan(3);
  });

  it('a change of unit is level: the same price', () => {
    const [start, step] = heights(show({ steps: [steps[0]!, { id: 'u', name: 'Einheit', rule: '1 Bund = 25 m', after: '37.00', place: 3700 }] }));
    expect(step).toBe(start);
  });

  it('the words of a step stay in its column: beside the dot, and under it where the column is narrow', () => {
    const three = [steps[0]!, { ...steps[1]!, after: '1.38 je m' }, { id: 'u', name: 'Einheit', rule: '1 Bund = 25 m', after: '34.04', place: 3404 }];
    const words = (el: HTMLElement) => el.querySelector('.is-step')!;
    const dot = (el: HTMLElement) => Number(el.querySelectorAll('.stairs-dot')[1]!.getAttribute('cx'));
    let el = show({ steps: three });
    expect(words(el)).not.toHaveAttribute('text-anchor');
    expect(Number(words(el).getAttribute('x'))).toBeGreaterThan(dot(el));
    cleanup();
    width.now = 620;
    el = show({ steps: three });
    expect(words(el)).toHaveTextContent('−2.96 → 1.38 je m');
    expect(words(el)).toHaveAttribute('text-anchor', 'middle');
    expect(Number(words(el).getAttribute('x'))).toBe(dot(el));
  });

  it('one step alone is one line with its price once', () => {
    const el = show({ steps: [steps[0]!] });
    expect([...el.querySelectorAll('text')].map((x) => x.textContent)).toEqual(['37.00']);
  });

  it('puts what did not count under the step that decided, three and then the rest', async () => {
    const el = show({ losers });
    const under = el.querySelectorAll('.stairs-under > div');
    expect(within(under[0] as HTMLElement).getAllByRole('listitem')).toHaveLength(3);
    expect(under[1]!.querySelector('ul')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '2 weitere' }));
    expect(screen.getAllByText(/^Preis \d$/)).toHaveLength(5);
  });

  it('the area turns when the price is under the cost', () => {
    expect(show({ cost: { place: 2000, label: 'Einstand 20.00', margin: 'Marge 14.04' } }).querySelector('.stairs-area')).not.toHaveClass('is-below');
    cleanup();
    expect(show({ cost: { place: 3900, label: 'Einstand 39.00', margin: '4.96 unter dem Einstand' } }).querySelector('.stairs-area')).toHaveClass('is-below');
  });

  it('on a phone is a list with the same words', () => {
    width.now = 340;
    const el = show({ losers, cost: { place: 2000, label: 'Einstand 20.00', margin: 'Marge 14.04' } });
    expect(el.querySelector('svg')).toBeNull();
    expect(el).toHaveTextContent('2 Rabatt−2.9634.04Aktion');
    expect(el).toHaveTextContent('Einstand 20.00Marge 14.04');
  });

  it('no text stands on another or on a line, whatever the prices, the cost and the width', () => {
    const say = (r: number) => `${r < 0 ? '−' : ''}${(Math.abs(r) / 100).toFixed(2)}`;
    const wrong: string[] = [];
    let n = 0;
    for (const W of [520, 690, 900, 1200])
      for (const path of [[10000], [10000, 9200], [10000, 9990], [9200, 10000], [10000, 9200, 9200], [9000, 10000, 9500], [10000, 9990, 9980, 9980]])
        for (const compact of [true, false])
          for (let cost = 0; cost <= 12000; cost = cost >= 8800 && cost < 10200 ? cost + 20 : cost + 400) {
            const last = path.at(-1)!;
            const drawn = path.map((place, i) => ({ id: String(i), name: 'Schritt', rule: 'Preis', after: say(place), place, ...(i === 0 || place === path[i - 1] ? {} : { effect: say(place - path[i - 1]!) }) }));
            const { container, unmount } = render(<StairsChart label="Preis" steps={drawn} compact={compact} width={W} cost={{ place: cost, label: `Einstand ${say(cost)}`, margin: last < cost ? `${say(cost - last)} je Stück unter dem Einstand` : `Marge ${say(last - cost)} je Stück, 45.9 %` }} />);
            const svg = container.querySelector('svg')!;
            const at = (el: Element, a: string) => Number(el.getAttribute(a));
            const texts = [...svg.querySelectorAll('text')].map((el) => {
              const large = el.classList.contains('is-price');
              const w = el.textContent!.length * (large ? 9 : 6.2);
              const from = { end: at(el, 'x') - w, middle: at(el, 'x') - w / 2 }[el.getAttribute('text-anchor') ?? ''] ?? at(el, 'x');
              return { say: el.textContent, x1: from, x2: from + w, top: at(el, 'y') - (large ? 12 : 9), foot: at(el, 'y') + 2 };
            });
            const line = [...svg.querySelector('.stairs-line')!.getAttribute('d')!.matchAll(/([MHV])([\d.]+)(?: ([\d.]+))?/g)];
            let [x, y] = [0, 0];
            const lines = line.flatMap(([, how, a, b]) => {
              const was = x;
              if (how === 'M') [x, y] = [Number(a), Number(b)];
              else if (how === 'V') y = Number(a);
              else {
                x = Number(a);
                return [{ say: 'line', x1: was, x2: x, top: y, foot: y }];
              }
              return [];
            });
            const height = at(svg, 'height');
            texts.forEach((a, i) => {
              if (a.foot > height || a.top < 0) wrong.push(`${W} ${path} ${cost}: «${a.say}» outside`);
              for (const b of [...texts.slice(i + 1), ...lines]) if (a.x1 < b.x2 && b.x1 < a.x2 && a.top < b.foot && b.top < a.foot) wrong.push(`${W} ${path} ${cost}: «${a.say}» on «${b.say}»`);
            });
            n += 1;
            unmount();
          }
    expect(n).toBeGreaterThan(3000);
    expect(wrong.slice(0, 12)).toEqual([]);
  });
});
