/** Boxes that are sized and not moved (owner, 24.12.2026): nothing changes until a corner is pulled, then only that size is stored. */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { beforeEach, describe, expect, it } from 'vitest';

import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from '../app/rail-test-kit';
import { resetPrefsModuleForTests } from '../lib/prefs';
import { SizedBox, SizedBoxes, sizeOf, withSize } from './SizedBoxes';

const WS = 'ws_a';
const BOXES = [{ id: 'cost', own: 1 as const }, { id: 'open', own: 1 as const }];

function Strip() {
  return (
    <SizedBoxes page="invented" boxes={BOXES} min={160} cap={2} as="dl" className="strip">
      {BOXES.map(({ id }) => (
        <SizedBox key={id} id={id} name={id} className="figure">
          {(corner) => (
            <>
              <dt>{id}</dt>
              <dd>12{corner}</dd>
            </>
          )}
        </SizedBox>
      ))}
    </SizedBoxes>
  );
}

const show = (engine: FakePrefsEngine) => renderWithRail(<Strip />, { path: '/', workspaceId: WS, engine });
const box = (id: string) => document.querySelector<HTMLElement>(`[data-box="${id}"]`)!;
const corner = (id: string) => box(id).querySelector<HTMLElement>('.wsp-corner__grip')!;

describe('the stored sizes', () => {
  it('reads only what a corner can give', () => {
    const all = { a: { x: { c: 6, r: 2 }, y: { c: 5, r: 9 }, z: 'wide' }, b: [] };
    expect(sizeOf(all, 'a', 'x')).toEqual({ c: 6, r: 2 });
    for (const [page, id] of [['a', 'y'], ['a', 'z'], ['a', 'none'], ['b', 'x'], ['c', 'x']] as const) expect(sizeOf(all, page, id)).toEqual({});
    expect(sizeOf(null, 'a', 'x')).toEqual({});
  });

  it('writes one box and leaves every other box and page alone', () => {
    const all = { a: { x: { c: 6 } }, b: { x: { r: 2 } } };
    expect(withSize(all, 'a', 'y', { w: 9, h: 1 })).toEqual({ a: { x: { c: 6 }, y: { c: 9 } }, b: { x: { r: 2 } } });
    expect(withSize(all, 'b', 'x', { w: null, h: 3 })).toEqual({ a: { x: { c: 6 } }, b: { x: { r: 3 } } });
    expect(withSize('broken', 'a', 'x', { w: 3, h: 2 })).toEqual({ a: { x: { c: 3, r: 2 } } });
  });
});

describe('SizedBoxes', () => {
  beforeEach(() => resetPrefsModuleForTests());

  it('is the page as its CSS has it until a corner is pulled, then stores that size without a notice', async () => {
    const engine = fakePrefsEngine();
    engine.put(WS, 'appearance.box_sizes', { other: { chart: { r: 2 } } });
    const { container } = show(engine);
    await screen.findByText('cost', { selector: 'dt' });
    expect(document.querySelector<HTMLElement>('.strip')!.style.gridTemplateColumns).toBe('');
    expect(box('cost').style.gridColumn).toBe('');
    act(() => corner('cost').focus());
    // Nothing more to show in a higher box: the arrow down changes nothing.
    await userEvent.keyboard('{ArrowDown}');
    expect(engine.get(WS, 'appearance.box_sizes')).toEqual({ other: { chart: { r: 2 } } });
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(engine.get(WS, 'appearance.box_sizes')).toEqual({ other: { chart: { r: 2 } }, invented: { cost: { c: 6 } } }));
    expect(box('cost').style.gridColumn).toContain('span 6');
    expect(document.activeElement).toBe(corner('cost'));
    expect(document.querySelector('.action-feedback')).toBeNull();
    expect((await axe(container)).violations).toEqual([]);
  });
});
