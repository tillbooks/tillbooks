/**
 * UI pass 25.11.2026 (pick A): the steps an opened asset offers by its status, and the plan's one line per year
 * taken verbatim from the engine's schedule. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';

import { partsFor, yearEndLines } from './AssetRowParts';

describe('the steps of an opened asset', () => {
  it('offers Abgang only while the asset is in use, Umbuchungen while it stands', () => {
    expect(partsFor('active')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files', 'disp']);
    expect(partsFor('fully_depreciated')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files', 'disp']);
    expect(partsFor('draft')).toEqual(['plan', 'mov', 'trf', 'mnt', 'files']);
    expect(partsFor('disposed')).toEqual(['plan', 'mov', 'mnt', 'files']);
    expect(partsFor('archived')).toEqual(['plan', 'mov', 'mnt', 'files']);
  });
});

describe('the plan, one line per year', () => {
  const line = (period: string, accum: number, nbv: number, isFinal = false) => ({
    period,
    amountRappen: 100,
    projectedAccumRappen: accum,
    projectedNbvRappen: nbv,
    isFinal,
  });

  it('keeps the last line of each year and the final line, its figures untouched', () => {
    const lines = [line('2026-11', 100, 900), line('2026-12', 200, 800), line('2027-01', 300, 700), line('2027-02', 400, 600, true)];
    expect(yearEndLines(lines)).toEqual([line('2026-12', 200, 800), line('2027-02', 400, 600, true)]);
  });

  it('answers nothing for an empty schedule', () => {
    expect(yearEndLines([])).toEqual([]);
  });
});
