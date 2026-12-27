/**
 * The gear's panel stands whole beside the main menu (owner, 23.12.2026). jsdom lays nothing out, so the places are given;
 * the browser pass covers the pictures.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { WorkspaceProvider } from '../app/workspace';
import { TillClient } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { PrefsProvider, PrefsStore } from '../lib/prefs';
import { PageViewMenu } from './PageViewMenu';

const real = { rect: Element.prototype.getBoundingClientRect };
/** The page starts at 278 px, right of the main menu; the gear ends at `gear`; the panel asks for `wants` px. */
let gear = 600;
let wants = 420;
/** The gear's lower edge: a head that gets a second line moves it down. */
let low = 76;
beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    // The panel's width has a fraction, as a browser gives it: rounded down it would break its widest line.
    const [left, right] = this.tagName === 'MAIN' ? [278, 1024] : this.classList.contains('page-view__panel') ? [286, 286 + Math.min(wants - 0.6, Number.parseFloat((this as HTMLElement).style.maxWidth) || 9999)] : [gear - 36, gear];
    return { left, right, width: right - left, top: low - 36, bottom: low, height: 36, x: left, y: low - 36, toJSON: () => ({}) } as DOMRect;
  };
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = real.rect;
});
const open = (fit = false) => {
  render(
    <MemoryRouter>
      <I18nProvider initialLocale="de-CH">
        <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }))}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
              <main>
                <header className="surface-header">
                  <PageViewMenu keys={['tables.name_lines']} fit={fit} />
                </header>
              </main>
            </PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  const { style } = screen.getByRole('group', { name: /Ansicht/ });
  const right = 1024 - Number.parseFloat(style.right);
  return { right, left: right - Math.min(wants, Number.parseFloat(style.maxWidth || '9999')), top: Number.parseFloat(style.top) };
};

describe('where the gear’s panel stands', () => {
  it('its right edge on the gear’s while there is room', () => {
    gear = 1000;
    wants = 420;
    expect(open()).toEqual({ right: 1000, left: 580, top: 80 });
  });
  it('goes down with the gear when the head gets a second line, and stops watching once it closes', () => {
    gear = 1000;
    wants = 420;
    const had = globalThis.ResizeObserver;
    const watching = new Map<Element, () => void>();
    globalThis.ResizeObserver = class {
      private own: Element[] = [];
      constructor(private readonly tell: () => void) {}
      observe(el: Element) {
        this.own.push(el);
        watching.set(el, this.tell);
      }
      unobserve() {}
      disconnect() {
        for (const el of this.own) watching.delete(el);
      }
    } as unknown as typeof ResizeObserver;
    try {
      expect(open().top).toBe(80);
      const head = document.querySelector('.surface-header') as Element;
      low = 104;
      act(() => watching.get(head)?.());
      expect(Number.parseFloat(screen.getByRole('group', { name: /Ansicht/ }).style.top)).toBe(108);
      fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
      expect(watching.has(head)).toBe(false);
    } finally {
      globalThis.ResizeObserver = had;
      low = 76;
    }
  });
  it('the gear shows no bubble, with its panel open or shut (owner, 24.12.2026: "the gear icon should never have a tooltip")', () => {
    gear = 1000;
    wants = 420;
    open();
    const button = screen.getByRole('button', { name: 'Ansicht anpassen' });
    const none = () => {
      fireEvent.focus(button);
      fireEvent.pointerLeave(button.parentElement as HTMLElement, { pointerType: 'mouse' });
      fireEvent.pointerEnter(button.parentElement as HTMLElement, { pointerType: 'mouse' });
      expect(document.querySelector('[role="tooltip"], .tooltip.is-open')).toBeNull();
    };
    none();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    none();
  });
  it('moves right instead of lying over the main menu', () => {
    gear = 600;
    const at = open();
    expect(at.left).toBeGreaterThanOrEqual(278 + 8);
    expect(at.right).toBeLessThanOrEqual(1024 - 8);
    expect(at.right - at.left).toBe(420);
  });
  it('is never wider than the page, and its choices wrap in what there is', () => {
    gear = 600;
    wants = 2000;
    const at = open();
    expect(at.left).toBeGreaterThanOrEqual(286);
    expect(at.right).toBeLessThanOrEqual(1016);
    const css = readFileSync(resolve(__dirname, 'PageViewMenu.css'), 'utf8');
    for (const part of ['\n.page-view__choice .segmented {', '\n.page-view__foot {']) expect(css.split(part)[1]?.split('}')[0]).toMatch(/flex-wrap:\s*wrap/);
  });
});

describe('the gear’s own words for a choice, and its foot', () => {
  const draw = (props: Partial<Parameters<typeof PageViewMenu>[0]>) => {
    render(
      <MemoryRouter>
        <I18nProvider initialLocale="de-CH">
          <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }))}>
            <WorkspaceProvider initialId="ws_test">
              <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
                <PageViewMenu keys={['tables.name_lines']} {...props} />
              </PrefsProvider>
            </WorkspaceProvider>
          </TillClientProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    return screen.getByRole('group', { name: /Ansicht anpassen/ });
  };

  it('`labels` names a choice in the page’s own words, by its key', () => {
    const panel = draw({ labels: { 'tables.name_lines': 'Zeilen' } });
    expect(within(panel).getByRole('radiogroup', { name: 'Zeilen' })).toBeInTheDocument();
  });

  it('without it the choice carries the preference’s own words', () => {
    const panel = draw({});
    expect(within(panel).getByRole('radiogroup')).not.toHaveAccessibleName('Zeilen');
    expect(within(panel).getByRole('radiogroup')).toHaveAccessibleName(/\S/);
  });

  it('a foot with something to offer is drawn', () => {
    expect(draw({ tables: false }).querySelector('.page-view__foot')).not.toBeNull();
  });

  it('no foot when it has nothing', () => {
    const panel = draw({ tables: false, reset: false });
    expect(panel.querySelector('.page-view__foot')).toBeNull();
    expect(within(panel).getByRole('radiogroup')).toBeInTheDocument();
  });
});
