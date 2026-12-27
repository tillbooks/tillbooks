/**
 * A box whose height decides its width and whose width decides its height never comes to rest by itself: narrow its line of words
 * wraps, which makes it high enough to be given the whole width, and there it is low again. The board stops it at the higher one. Rendered as the
 * Studio renders (`main.tsx`: StrictMode), where React calls a state updater twice. SYNTHETIC BY CONSTRUCTION.
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { BoxBoard, type BoxSpec } from './BoxBoard';
import { startBox } from './grid';

const none = () => null;
/** The boxes of the price page. */
const SPECS: BoxSpec[] = [
  { id: 'steps', title: 'Preis', x: 0, y: 0, w: 12, h: 12, content: none },
  { id: 'when', title: 'Wann', x: 0, y: 12, w: 3, h: 7, content: none },
  { id: 'who', title: 'Andere', x: 3, y: 12, w: 3, h: 7, content: none },
  { id: 'left', title: 'Bleibt', x: 6, y: 12, w: 3, h: 7, content: none },
  { id: 'more', title: 'Mehr', x: 9, y: 12, w: 3, h: 7, content: none },
];
const BOXES = SPECS.map(startBox);

/** Measured on the price page at 1211 px with «Felder» open: the last box says one line, which needs two when it stands narrow. */
const CONTENT: Record<string, number> = { steps: 495, when: 28, who: 260, left: 117 };

class Seen {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', Seen);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(720);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const card = this.closest<HTMLElement>('[data-card]');
    if (card === null || !this.classList.contains('wsp-box__content')) return 0;
    const wide = card.style.gridColumn.endsWith('span 6');
    return CONTENT[card.dataset.card!] ?? (wide ? 28 : 48);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('stops at the higher of two heights instead of falling over', () => {
  render(
    <StrictMode>
      <I18nProvider initialLocale="de-CH">
        <BoxBoard specs={SPECS} boxes={BOXES} onChange={() => {}} />
      </I18nProvider>
    </StrictMode>,
  );
  expect(screen.getByRole('group', { name: 'Mehr' }).style.gridRow).toMatch(/span 6$/);
});
