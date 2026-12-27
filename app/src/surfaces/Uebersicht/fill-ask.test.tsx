/** What a box pulled higher asks for (docs/ux/uebersicht-boxes-inside.md, rule A): room only, never a number of entries. */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { askOf, ROW_PX } from '../../components/workspace/boxRows';
import { Fill, neededOf } from './Fill';

describe('Fill asks for room and holds every entry', () => {
  const entries = Array.from({ length: 20 }, (_, i) => <li key={i}>{`Eintrag ${i}`}</li>);
  const region = (ask: number) => render(<Fill as="ul" align="start" ask={ask}>{entries}</Fill>).container.querySelector<HTMLElement>('[data-fill]')!;

  it('one row asks for nothing, every further one for a row of the grid', () => {
    expect([1, 2, 3].map(askOf)).toEqual([0, ROW_PX, 2 * ROW_PX]);
  });

  it('the entries are the same whatever it asks for: a taller box can never hold fewer', () => {
    for (const rows of [1, 2, 3]) expect(region(askOf(rows)).children).toHaveLength(20);
    expect(region(0).style.flex).toBe('');
    expect(region(askOf(3)).style.flex).toBe(`1 0 ${2 * ROW_PX}px`);
  });
});

describe('neededOf', () => {
  it('never asks for more than its entries need, and keeps the room while they are read', () => {
    expect(neededOf(304, [], 100)).toBe(304);
    expect(neededOf(304, [{ bottom: 126 }, { bottom: 151.4 }], 100)).toBe(52);
    expect(neededOf(152, [{ bottom: 900 }], 100)).toBe(152);
  });
});
