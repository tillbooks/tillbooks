/**
 * The calm menu (owner, 21.12.2026: "I open something, it opens below, done"). The rail's pitch is decided from the
 * COLLAPSED menu, so a group that opens never steps every row down; and the rail band opens no hover bubble. The
 * browser proof (rects under the pointer, per-frame sampling while a group opens) is `.claude/ui-tests/flows/
 * rail-calm.cjs`; these pin the two seams it rests on. jsdom has no layout, so the rects are stubbed.
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { collapsedRailHeight } from './Shell';
import { Tooltip, TooltipOffContext } from '../components/Tooltip';

function stubHeight(el: Element, height: number): void {
  (el as HTMLElement).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 200, bottom: height, width: 200, height, toJSON: () => ({}) }) as DOMRect;
}

/** A band of: one Favoriten section (60px), the tree section holding a header (28px) and its body, the settings row (28px). */
function band(bodyHeight: number, nestedHeight = 0): HTMLElement {
  const nav = document.createElement('div');
  nav.className = 'rail-nav';
  const favs = document.createElement('div');
  stubHeight(favs, 60);
  const tree = document.createElement('div');
  const body = document.createElement('div');
  body.className = 'rail-tree-body';
  if (bodyHeight > 0) body.setAttribute('data-open', '');
  stubHeight(body, bodyHeight);
  const nested = document.createElement('div');
  nested.className = 'rail-tree-body';
  stubHeight(nested, nestedHeight);
  body.appendChild(nested);
  tree.appendChild(body);
  stubHeight(tree, 28 + bodyHeight);
  const settings = document.createElement('div');
  stubHeight(settings, 28);
  nav.append(favs, tree, settings);
  document.body.appendChild(nav);
  return nav;
}

describe('the calm menu: the pitch is set by the collapsed menu, never by an open group', () => {
  it('measures the same collapsed height with a group folded, open, or open with a nested parent open', () => {
    // Owner, 21.12.2026: opening Bank must not change what the fit measures (it stepped every row down before).
    const folded = collapsedRailHeight(band(0));
    const open = collapsedRailHeight(band(240));
    const nestedOpen = collapsedRailHeight(band(300, 90));
    expect(folded).toBe(116);
    expect(open).toBe(folded);
    expect(nestedOpen).toBe(folded);
  });

  it('a body mid-transition (closing, no data-open, still tall) counts as folded too', () => {
    const nav = band(0);
    const body = nav.querySelector('.rail-tree-body') as HTMLElement;
    stubHeight(body, 130);
    stubHeight(body.parentElement as HTMLElement, 28 + 130);
    expect(collapsedRailHeight(nav)).toBe(116);
  });
});

describe('the calm menu: no hover bubble under TooltipOffContext', () => {
  it('renders the trigger with its words as a hidden description and no tooltip', () => {
    const view = render(
      <TooltipOffContext.Provider value={true}>
        <Tooltip content="4 Bankzeilen brauchen dich">
          <button type="button">4</button>
        </Tooltip>
      </TooltipOffContext.Provider>,
    );
    const button = view.getByRole('button', { name: '4' });
    expect(view.container.querySelector('[role="tooltip"]')).toBeNull();
    expect(button).toHaveAccessibleDescription('4 Bankzeilen brauchen dich');
    expect(document.getElementById(button.getAttribute('aria-describedby') ?? '')?.hidden).toBe(true);
  });

  it('a nested provider with false gives a part its bubble back (the icon-only Favoriten strip)', () => {
    const view = render(
      <TooltipOffContext.Provider value={true}>
        <TooltipOffContext.Provider value={false}>
          <Tooltip content="Übersicht">
            <a href="/overview" aria-label="Übersicht">
              o
            </a>
          </Tooltip>
        </TooltipOffContext.Provider>
      </TooltipOffContext.Provider>,
    );
    expect(view.container.querySelector('[role="tooltip"]')).not.toBeNull();
  });
});
