/**
 * `SettingColumns` measures its rows only when something it decides from has changed (23.12.2026: it measured all 280
 * rows of a page ten times for one choice). jsdom has no layout, so what the check reads is given here.
 */
import { render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { SettingColumns, SettingGroup, SettingRow } from './SettingRow';

let cleared = 0;
let pageWidth = 1200;
let observers: (() => void)[] = [];

beforeEach(() => {
  cleared = 0;
  pageWidth = 1200;
  observers = [];
  const style = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
    const cs = style(el);
    if (el.classList.contains('setting-cols')) Object.defineProperty(cs, 'gridTemplateColumns', { value: '576px 576px', configurable: true });
    return cs;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('setting-cols') ? pageWidth : 100;
  });
  // A control saying "breit" does not fit beside its name; under it, it does.
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    const cut = this.classList.contains('setting-row-control') && this.textContent === 'breit' && this.closest('[data-stack]') === null;
    return cut ? 300 : 100;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 200, 20));
  const remove = Element.prototype.removeAttribute;
  vi.spyOn(Element.prototype, 'removeAttribute').mockImplementation(function (this: Element, name: string) {
    if (name === 'data-stack') cleared += 1;
    remove.call(this, name);
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(report: () => void) {
        observers.push(report);
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const page = (control: string) => (
  <I18nProvider>
    <SettingColumns
      layout="two_columns"
      groups={['a', 'b'].map((key) => ({
        key,
        rows: 1,
        node: (
          <SettingGroup title={key}>
            <SettingRow label={key} dataKey={key}>
              <span>{key === 'a' ? control : 'schmal'}</span>
            </SettingRow>
          </SettingGroup>
        ),
      }))}
    />
  </I18nProvider>
);

const stacked = (root: HTMLElement) => [...root.querySelectorAll('.setting-row[data-stack]')].map((r) => r.getAttribute('data-key'));

it('skips a render and an observer report that change nothing, and places the rows again when something did', () => {
  const { container, rerender } = render(page('breit'));
  expect(stacked(container)).toEqual(['a']);
  const afterMount = cleared;
  expect(afterMount).toBeGreaterThan(0);

  rerender(page('breit'));
  observers.at(-1)!();
  expect(cleared).toBe(afterMount);
  expect(stacked(container)).toEqual(['a']);

  rerender(page('kurz'));
  expect(cleared).toBeGreaterThan(afterMount);
  expect(stacked(container)).toEqual([]);

  const afterChange = cleared;
  pageWidth = 1400;
  observers.at(-1)!();
  expect(cleared).toBeGreaterThan(afterChange);
});
