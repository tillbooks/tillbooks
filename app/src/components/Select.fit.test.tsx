/**
 * `fitLongest`, measured (the settings page froze for 14 seconds in a production build, 23.12.2026): a dropdown costs
 * at most ONE layout however many options it has, and its probes never enter the page, where each one makes the
 * browser restyle everything (the stylesheet's `:has()` rules). jsdom has no layout, so a text is 8px per character.
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Select } from './Select';

const opts = (...labels: string[]) => labels.map((label, i) => ({ value: String(i), label }));

/** Every state the document was in when a text's width was read: two reads of one state share one layout. */
let states: string[] = [];
let inPage = 0;
let perChar = 8;
let shadows: ShadowRoot[] = [];

beforeEach(() => {
  states = [];
  inPage = 0;
  perChar = 8;
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init: ShadowRootInit) {
    const root = attach.call(this, init);
    shadows.push(root);
    return root;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.tagName === 'SPAN') {
      states.push([document.body.innerHTML, ...shadows.map((r) => r.innerHTML)].join('\n'));
      if (this.getRootNode() === document) inPage += 1;
    }
    return new DOMRect(0, 0, (this.textContent ?? '').length * perChar, 20);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const shown = () => screen.getByRole('combobox').querySelector<HTMLElement>('.select-value')!;

describe('Select, fitLongest', () => {
  it('measures all its options in one layout, outside the page', () => {
    const labels = Array.from({ length: 24 }, (_, i) => `Auswahl ${'x'.repeat(i)}`);
    render(<Select value="0" onChange={() => {}} options={opts(...labels)} ariaLabel="A" fitLongest />);
    expect(states.length).toBe(24);
    expect(new Set(states).size).toBe(1);
    expect(inPage).toBe(0);
  });

  it('asks nothing again for words another dropdown has measured', () => {
    const labels = ['Sofort buchen', 'Als Vorschlag ablegen'];
    const { rerender } = render(<Select value="0" onChange={() => {}} options={opts(...labels)} ariaLabel="A" fitLongest />);
    const first = states.length;
    rerender(
      <>
        <Select key="b" value="0" onChange={() => {}} options={opts(...labels)} ariaLabel="B" fitLongest />
        <Select key="c" value="1" onChange={() => {}} options={opts(...labels)} ariaLabel="C" fitLongest />
      </>,
    );
    expect(first).toBe(2);
    expect(states.length).toBe(first);
    expect(screen.getByRole('combobox', { name: 'C' }).querySelector<HTMLElement>('.select-value')!.style.minWidth).toBe('169px');
  });

  it('is as wide as its longest option, and keeps that width when the choice changes', () => {
    const options = opts('Kurz', 'Eine deutlich längere Auswahl');
    const { rerender } = render(<Select value="0" onChange={() => {}} options={options} ariaLabel="A" fitLongest />);
    expect(shown().style.minWidth).toBe(`${29 * 8 + 1}px`);
    rerender(<Select value="1" onChange={() => {}} options={options} ariaLabel="A" fitLongest />);
    expect(shown().style.minWidth).toBe(`${29 * 8 + 1}px`);
  });

  it('measures again once a web font has arrived', () => {
    const fonts = new EventTarget();
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
    try {
      render(<Select value="0" onChange={() => {}} options={opts('Januar', 'September')} ariaLabel="A" fitLongest />);
      expect(shown().style.minWidth).toBe('73px');
      perChar = 10;
      act(() => {
        fonts.dispatchEvent(new Event('loadingdone'));
      });
      expect(shown().style.minWidth).toBe('91px');
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });
});
