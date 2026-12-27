/**
 * D334: what still waits in a year being closed. Every kind the engine can name has a word in both languages and an
 * address that exists (the list of kinds itself is held against the engine by `studio-mirrors-engine-enums`).
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { BUILT_SURFACE_PATHS } from '../../app/router';
import { I18nProvider } from '../../i18n';
import de from './messages.de-CH.json';
import en from './messages.en.json';
import { parseYearDrafts, YEAR_DRAFT_KINDS } from './model';
import { YearDrafts, yearDraftHref } from './YearDrafts';

const waiting = YEAR_DRAFT_KINDS.map((kind, i) => ({ kind, count: i + 1, oldest: '2026-12-31', dated: '2026-12-31' }));

describe('what still waits in a year', () => {
  it('names each kind once, in its own words, and leads to a page that exists', () => {
    render(
      <I18nProvider>
        <MemoryRouter>
          <YearDrafts kinds={waiting} />
        </MemoryRouter>
      </I18nProvider>,
    );
    for (const [i, kind] of YEAR_DRAFT_KINDS.entries()) {
      const link = screen.getByRole('link', { name: `${de.checklists.yearDraft[kind]} ${i + 1}` });
      const href = link.getAttribute('href') ?? '';
      expect(BUILT_SURFACE_PATHS).toContain(href.split('?')[0]);
    }
    for (const words of [de.checklists.yearDraft, en.checklists.yearDraft]) {
      expect(Object.keys(words)).toEqual([...YEAR_DRAFT_KINDS]);
      expect(new Set(Object.values(words)).size).toBe(YEAR_DRAFT_KINDS.length);
    }
  });

  it('opens the month an accrual belongs to, also when only its reversal falls into the year', () => {
    const href = (raw: object) => yearDraftHref(parseYearDrafts([{ kind: 'accrual', count: 1, ...raw }])[0]!);
    expect(href({ oldest: '2026-12-31', dated: '2026-12-31' })).toBe('/abschluss?period=2026-12&step=accruals');
    expect(href({ oldest: '2026-01-01', dated: '2025-12-31' })).toBe('/abschluss?period=2025-12&step=accruals');
    expect(href({ oldest: '2026-06-15', dated: '2026-06-15' })).toBe('/abschluss?period=2026-06&step=accruals');
    // Dated on the 1st: its own month, not the one before.
    expect(href({ oldest: '2026-06-01', dated: '2026-06-01' })).toBe('/abschluss?period=2026-06&step=accruals');
    expect(href({ kind: 'provision', oldest: '2026-04-30', dated: '2026-04-30' })).toBe('/abschluss?period=2026-04&step=accruals');
  });

  it('reads the engine answer and drops what it does not know', () => {
    expect(parseYearDrafts([{ kind: 'vendor_bill', count: 2, oldest: '2026-03-01', dated: '2026-03-01' }, { kind: 'something', count: 1, oldest: '2026-03-01' }, null])).toEqual([{ kind: 'vendor_bill', count: 2, oldest: '2026-03-01', dated: '2026-03-01' }]);
    expect(parseYearDrafts(undefined)).toEqual([]);
  });
});
