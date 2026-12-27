/**
 * G13, the labelled Vorsystem comparative on the statements (spec §6 safeguard 5): the column
 * HEADER carries the prior-system label and covered range itself; a window the archive does not
 * wholly cover renders a dash with its reason, never a zero; and the parser carries the label
 * through, so a client dropping it would have to do so deliberately.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { BalanceSheet } from './BalanceSheet';
import { IncomeStatement } from './IncomeStatement';
import userEvent from '@testing-library/user-event';
import { installMemoryStorage } from '../../lib/test-support';
import { MemoryRouter } from 'react-router-dom';
import { TrialBalance } from './TrialBalance';
import {
  parseBalanceSheet,
  parseIncomeStatement,
  parseTrialBalance,
  comparePresetFrom,
  type BalanceSheetView,
  type IncomeStatementView,
  type TrialBalanceView,
} from './model';
import { statementInput } from '../../../../src/core/reports/statementPeriod.js';
import balanceFixture from './balance-sheet.fixture.json';
import incomeFixture from './income-statement.fixture.json';
import trialFixture from './trial-balance.compare.fixture.json';

const COMPARATIVE = {
  source: 'archive' as const,
  status: 'ok' as const,
  system: 'bexio',
  coveredFrom: '2019-01',
  coveredTo: '2025-12',
  unlistedNetMinor: 0,
};

function renderTrial(view: TrialBalanceView) {
  return render(
    <I18nProvider initialLocale="en">
      <MemoryRouter>
        <TrialBalance view={view} locale="en" phone={false} hideZero={false} info={null} flagged={new Set()} ledgerHref={(id) => `?account=${id}`} />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe('D331, the result of earlier years nobody closed', () => {
  const prior = {
    key: 'ergebnisvortrag',
    labels: { de: 'Gewinnvortrag oder Verlustvortrag', en: 'Profit or loss carried forward' },
    kmuClass: '2',
    openingMinor: -700000,
    debitMinor: 0,
    creditMinor: 0,
    closingMinor: -700000,
    compareClosingMinor: 0,
    deltaMinor: -700000,
  };

  it('stands as one line in class 2 and leads nowhere, for it is no account', () => {
    const view = parseTrialBalance({ ...trialFixture, priorYears: { ...prior, labels: { ...trialFixture.groups[0]!.labels, ...prior.labels } } }) as TrialBalanceView;
    renderTrial(view);
    const row = screen.getByText('Profit carried forward, computed').closest('tr') as HTMLElement;
    expect(within(row).queryByRole('link')).toBeNull();
    expect([...row.querySelectorAll('td.t-num')].map((td) => td.textContent)).toEqual(["-7'000.00", '0.00', '0.00', "-7'000.00", '0.00', "-7'000.00"]);
  });

  it('a line it cannot read fails the whole report rather than losing the amount', () => {
    expect(parseTrialBalance({ ...trialFixture, priorYears: { ...prior, closingMinor: 'x' } })).toBeNull();
  });
});

describe('the Vorsystem comparative', () => {
  it('parses the comparative label through, on the recorded live compare fixture plus the label', () => {
    const view = parseTrialBalance({ ...trialFixture, comparative: COMPARATIVE });
    expect(view).not.toBeNull();
    expect(view?.comparative).toEqual(COMPARATIVE);
    // And a malformed label fails the WHOLE parse rather than rendering unlabelled figures.
    expect(parseTrialBalance({ ...trialFixture, comparative: { source: 'archive', status: 'sort_of' } })).toBeNull();
  });

  it('carries the prior-system label and covered range IN the column header', () => {
    const view = parseTrialBalance({ ...trialFixture, comparative: COMPARATIVE }) as TrialBalanceView;
    renderTrial(view);
    const head = screen.getByText('Prior system');
    expect(head.closest('th')).not.toBeNull();
    expect(head.closest('button')).toHaveAccessibleDescription(/^Prior system bexio, 2019-01 to 2025-12\. /);
  });

  it('renders a dash with the reason, never a zero, when the archive holds no figures', () => {
    const base = parseTrialBalance(trialFixture) as TrialBalanceView;
    // A partial window: compareTo present (the column renders), every compare figure absent.
    const rows = base.rows.map((row) => {
      const { compareClosingMinor, deltaMinor, ...rest } = row;
      void compareClosingMinor;
      void deltaMinor;
      return rest;
    });
    const view: TrialBalanceView = {
      ...base,
      rows,
      comparative: { ...COMPARATIVE, status: 'partial' },
    };
    renderTrial(view);
    const dashes = screen.getAllByRole('img', { name: 'Window only partially covered by the archive' });
    // One dash per rendered account row: every absent compare value became a reasoned dash, so no
    // cell was left to read as an implicit zero.
    expect(dashes.length).toBe(view.rows.length);
    for (const dash of dashes) expect(dash).toHaveTextContent('–');
  });

  it('maps the archive preset to a prior-year window with source archive, and round-trips the URL', () => {
    expect(comparePresetFrom('archive')).toBe('archive');
    expect(statementInput('income_statement', { from: '2026-01-01', to: '2026-12-31' }, 'archive')).toMatchObject({
      compareTo: { periodStart: '2025-01-01', periodEnd: '2025-12-31', source: 'archive' },
    });
    expect(statementInput('income_statement', { from: '2026-01-01', to: '2026-12-31' }, 'year')).not.toHaveProperty('compareTo.source');
  });

  it('shows what only the prior system holds as a row of its own, so the column adds up', () => {
    const view = parseTrialBalance({
      ...trialFixture,
      comparative: { ...COMPARATIVE, unlisted: { accounts: ['3400'], amountMinor: -12500 }, unassignedNetMinor: 7700 },
    }) as TrialBalanceView;
    renderTrial(view);
    const only = screen.getByText('Prior system only');
    expect(only).toHaveAccessibleDescription('Accounts without a line in this report: 3400');
    expect(only.closest('tr')).toHaveTextContent('125.00');
    expect(screen.getByText('Without a mapped account').closest('tr')).toHaveTextContent('77.00');
  });

  it('keeps that row under a filter: the total above which it stands holds it', async () => {
    installMemoryStorage();
    const view = parseTrialBalance({ ...trialFixture, comparative: { ...COMPARATIVE, unlisted: { accounts: ['3400'], amountMinor: -12500 } } }) as TrialBalanceView;
    renderTrial(view);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Account' }));
    await userEvent.type(screen.getByRole('textbox'), '1020{Enter}');
    expect(await screen.findByText(/accounts shown/)).toBeInTheDocument();
    expect(screen.getByText('Prior system only').closest('tr')).toHaveTextContent('125.00');
  });

  it('compares the result with the whole of the prior system, and hides no section whose lines have figures', () => {
    const view = parseIncomeStatement({
      ...incomeFixture,
      compareTo: { start: '2012-01-01', end: '2012-12-31' },
      compareReingewinnMinor: 0,
      reingewinnDeltaMinor: incomeFixture.reingewinnMinor - 12500,
      comparative: { ...COMPARATIVE, reingewinnMinor: 12500, unlisted: { accounts: ['3400'], amountMinor: 12500 } },
      sections: incomeFixture.sections.map((s) => (s.key === 'personalaufwand' ? { ...s, subtotalMinor: 0 } : s)),
    }) as IncomeStatementView;
    render(
      <I18nProvider initialLocale="en">
        <IncomeStatement view={view} locale="en" phone closingTotal hideZero periodHead="2026" compareWord="2012" wholeYear={false} info={null} names={{} as never} flagged={new Set()} onLedger={() => {}} onOpenEntry={() => {}} />
      </I18nProvider>,
    );
    const results = screen.getAllByText('Profit').map((el) => el.closest('tr'));
    for (const row of results) expect(row).toHaveTextContent('125.00');
    const personal = incomeFixture.sections.find((s) => s.key === 'personalaufwand')!;
    expect(personal.lines.length).toBeGreaterThan(0);
    expect(screen.getByText(personal.labels.en)).toBeInTheDocument();
  });

  it('with archive lines on unmapped accounts the result has no comparison, only a dash with the reason', () => {
    const view = parseIncomeStatement({
      ...incomeFixture,
      compareTo: { start: '2012-01-01', end: '2012-12-31' },
      compareReingewinnMinor: 10000,
      comparative: { ...COMPARATIVE, unassignedLines: 2, unassignedNetMinor: 0 },
    }) as IncomeStatementView;
    render(
      <I18nProvider initialLocale="en">
        <IncomeStatement view={view} locale="en" phone={false} closingTotal hideZero={false} periodHead="2026" compareWord="2012" wholeYear={false} info={null} names={{} as never} flagged={new Set()} onLedger={() => {}} onOpenEntry={() => {}} />
      </I18nProvider>,
    );
    const row = screen.getAllByText('Profit')[0]!.closest('tr')!;
    expect(row).not.toHaveTextContent('100.00');
    expect(within(row).getAllByRole('img', { name: 'The archive holds bookings on accounts that are mapped to none here' }).length).toBeGreaterThan(0);
  });

  it('Eigenkapital shows a dash too: its comparison is built from a result nobody knows', () => {
    const view = parseBalanceSheet({
      ...balanceFixture,
      compareTo: '2012-12-31',
      comparative: { ...COMPARATIVE, unassignedLines: 2, unassignedNetMinor: 0 },
      sections: balanceFixture.sections.map((s) => (s.key === 'eigenkapital' ? { ...s, compareSubtotalMinor: 12300 } : { ...s, compareSubtotalMinor: 0, subtotalDeltaMinor: s.subtotalMinor })),
    }) as BalanceSheetView;
    render(
      <I18nProvider initialLocale="de-CH">
        <BalanceSheet view={view} locale="de" phone={false} wide={false} roomy={false} closingTotal hideZero={false} yearStart="2026-01-01" info={null} names={{} as never} flagged={new Set()} onLedger={() => {}} onIncome={() => {}} onOpenEntry={() => {}} />
      </I18nProvider>,
    );
    const row = screen.getByText('Eigenkapital').closest('tr')!;
    expect(row).not.toHaveTextContent('123.00');
    expect(within(row).getAllByRole('img').length).toBeGreaterThan(0);
  });
});
