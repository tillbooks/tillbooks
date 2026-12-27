/**
 * The Journal page, layouts and lines: what stands on screen for what the engine answered, and what is asked of it. The
 * page counts and sums nothing, so every figure here is a figure of the answer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import Journal from './index';
import { summaryOf } from './journal-answer.fixture';
import { linesOf, type LineInput } from './listModel';
import { periodChoices, periodLabel, periodOf } from './period';
import type { JournalEntry, JournalFold } from './types';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import listAccounts from '../Accounts/list-accounts.fixture.json';

const BANK = { accountId: 'a1020', number: '1020', name: 'Bankkonto', more: 0 };
const RENT = { accountId: 'a6000', number: '6000', name: 'Mietaufwand', more: 0 };
const row = (id: string, date: string, over: Record<string, unknown> = {}): JournalEntry =>
  ({ id, date, ref: null, description: `Miete ${id}`, status: 'posted', source: 'manual', kind: 'manual', reversesEntryId: null, number: id.slice(1), total: 5000, currency: 'CHF', debitAccount: RENT, creditAccount: BANK, receipt: { state: 'missing', count: 0 }, noteCount: 0, ...over }) as unknown as JournalEntry;
const FOLD = { key: 'f1', kind: 'manual', count: 400, sum: 3304200, from: '2026-11-05', to: '2026-11-30', debitAccount: RENT, creditAccount: BANK, missingReceipts: 3 } as unknown as JournalFold;

type Answer = RestResponse | ((input: Record<string, unknown>) => RestResponse);
const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });

function page(handlers: Record<string, Answer>, path = '/journal') {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    const h = handlers[action] ?? (action === 'list_journal' ? ok({ entries: [] }) : { status: 404, body: { ok: false, error: 'unknown_action' } });
    return typeof h === 'function' ? h(input) : h;
  });
  render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <Journal />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls, asked: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}
const rowOf = async (id: string): Promise<HTMLElement> => {
  await waitFor(() => expect(document.querySelector(`[data-entry="${id}"]`)).not.toBeNull());
  return document.querySelector(`[data-entry="${id}"]`) as HTMLElement;
};

afterEach(() => localStorage.clear());

describe('Journal, the day book', () => {
  it('asks only for the period, stands the bookings under their day and counts what is booked', async () => {
    const { asked } = page({ journal_summary: { status: 200, body: summaryOf([row('e2', '2026-12-22'), row('e1', '2026-12-21')]) } });
    await rowOf('e2');
    const summary = asked('journal_summary')[0]!;
    expect(summary).toMatchObject({ workspaceId: 'ws_test', status: 'posted', foldFrom: 0 });
    expect(String(summary.from)).toMatch(/^\d{4}-\d\d-01$/);
    expect(asked('list_journal')[0]).toMatchObject({ workspaceId: 'ws_test', status: 'draft' });
    expect(document.querySelectorAll('.jl-group--day')).toHaveLength(2);
    expect(document.querySelector('.surface-header-count')).toHaveTextContent('2');
  });

  it('a draft says its day, a reversed booking and its reversal say what they are', async () => {
    page({
      journal_summary: { status: 200, body: summaryOf([row('e2', '2026-12-22', { reverses: { id: 'e1', number: '1' } }), row('e1', '2026-12-21', { reversedBy: { id: 'e2', number: '2' } })]) },
      list_journal: ok({ entries: [row('e9', '2026-12-03', { status: 'draft', number: null })] }),
    });
    expect(await rowOf('e9')).toHaveTextContent(/03\.12\./);
    expect(await rowOf('e2')).toHaveTextContent('Reversal');
    expect(await rowOf('e1')).toHaveTextContent('reversed');
  });

  it('opens a booking in place, from one read, and closes it again', async () => {
    const { asked } = page({
      journal_summary: { status: 200, body: summaryOf([row('e1', '2026-12-21')]) },
      get_entry: ok({ entry: row('e1', '2026-12-21'), lines: [{ id: 'l1', account: 'a6000', accountNumber: '6000', accountName: 'Mietaufwand', debit: 5000, credit: null, currency: 'CHF' }, { id: 'l2', account: 'a1020', accountNumber: '1020', accountName: 'Bankkonto', debit: null, credit: 5000, currency: 'CHF' }], notes: [], reversalOwner: null, receiptRecords: [] }),
      files_list_linked: ok({ files: [] }),
      list_accounts: ok(listAccounts),
    });
    const line = await rowOf('e1');
    await userEvent.click(within(line).getByRole('button', { name: 'Miete e1' }));
    await waitFor(() => expect(asked('get_entry')).toHaveLength(1));
    expect(asked('get_entry')[0]).toMatchObject({ entryId: 'e1' });
    expect(within(line).getByRole('button', { name: 'Miete e1' })).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(document.querySelectorAll('.jl-legs tbody tr')).toHaveLength(2));
    // The accounts and the missing receipt are said below now, so the row says neither.
    expect(line).not.toHaveTextContent('6000');
    // Its words have the room the accounts left, so an opened booking is not cut beside free cells.
    expect(line.querySelectorAll('.jl-c--debit, .jl-c--credit')).toHaveLength(0);
    expect(within(line).getByRole('button', { name: 'Miete e1' }).closest('[role=cell]')).toHaveAttribute('aria-colspan', '4');
    expect(line).not.toHaveTextContent('missing');
    // A tax rate nobody stated makes no column.
    expect(document.querySelectorAll('.jl-legs thead th')).toHaveLength(3);
    await userEvent.click(within(line).getByRole('button', { name: 'Miete e1' }));
    await waitFor(() => expect(within(line).getByRole('button', { name: 'Miete e1' })).toHaveAttribute('aria-expanded', 'false'));
  });

  it('a phone has no heads: the first line says once what the amounts are in', async () => {
    const own = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes('max-width: 719px'), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      page({ journal_summary: { status: 200, body: summaryOf([row('e2', '2026-12-22'), row('e1', '2026-12-21')]) } });
      await rowOf('e2');
      expect([...document.querySelectorAll('.jl-unit')].map((e) => e.textContent)).toEqual(['CHF']);
      expect(document.querySelector('.jl-group')).toHaveTextContent('CHF');
    } finally {
      window.matchMedia = own;
    }
  });

  it('a narrow list keeps both accounts and the receipt as numbers and marks, with a width somebody set too', async () => {
    // jsdom lays nothing out: the grid is 656 wide, and every track as wide as its content would be.
    const wide = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
    const own = window.getComputedStyle;
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 656 });
    const natural: Record<number, number[]> = { 8: [45, 400, 160, 16, 150, 60, 90, 16], 7: [45, 400, 50, 50, 60, 90, 16], 4: [45, 400, 90, 16] };
    window.getComputedStyle = ((el: HTMLElement, pseudo?: string) => {
      if (!el.classList.contains('jl-grid')) return own.call(window, el, pseudo);
      const set = el.style.gridTemplateColumns.replace(/minmax\([^)]*\)/g, 'act').split(' ');
      return { gridTemplateColumns: set.map((v, i) => (v.endsWith('px') ? v : `${natural[set.length]![i]}px`)).join(' ') } as CSSStyleDeclaration;
    }) as typeof window.getComputedStyle;
    try {
      page({ journal_summary: { status: 200, body: summaryOf([row('e2', '2026-12-22')]) } });
      await rowOf('e2');
      const grid = document.querySelector('.jl-grid') as HTMLElement;
      expect(grid).toHaveClass('jl-grid--numbers');
      const grip = document.querySelector('.jl-c--debit .jl-grip') as HTMLElement;
      (grip.closest('.jl-h') as HTMLElement).getBoundingClientRect = () => ({ width: 138 }) as DOMRect;
      act(() => grip.focus());
      await userEvent.keyboard('{ArrowRight}{ArrowRight}');
      await waitFor(() => expect(Number(grip.getAttribute('aria-valuenow'))).toBeGreaterThan(138));
      expect(grid).toHaveClass('jl-grid--numbers');
      expect(grid).not.toHaveClass('jl-grid--short');
      expect(grid.style.gridTemplateColumns).toMatch(/^45px \d+px 146px 50px 60px 90px minmax/);
    } finally {
      Object.defineProperty(Element.prototype, 'clientWidth', wide);
      window.getComputedStyle = own;
    }
  });

  it('a search is asked of the engine and nothing is stored', async () => {
    const { calls, asked } = page({ journal_summary: { status: 200, body: summaryOf([row('e1', '2026-12-21')]) } });
    await rowOf('e1');
    await userEvent.click(document.querySelector('[data-icon="search"]') as HTMLElement);
    await userEvent.type(screen.getByRole('searchbox'), 'Miete');
    await waitFor(() => expect(asked('journal_summary').at(-1)).toMatchObject({ q: 'Miete' }));
    expect(asked('list_journal').at(-1)).toMatchObject({ q: 'Miete', status: 'draft' });
    expect(calls.filter((c) => !/^(list_|journal_|get_|.*_get|files_list|.*_list)/.test(c.action)).map((c) => c.action)).toEqual([]);
  });

  it('`?account=` narrows both reads to that account, and its cross takes it away', async () => {
    const { asked } = page({ journal_summary: { status: 200, body: summaryOf([row('e1', '2026-12-21')]) } }, '/journal?account=1020');
    await rowOf('e1');
    expect(asked('journal_summary')[0]).toMatchObject({ account: '1020' });
    expect(asked('list_journal')[0]).toMatchObject({ account: '1020' });
    await userEvent.click(within(document.querySelector('.jl-chip--set') as HTMLElement).getByRole('button'));
    await waitFor(() => expect(asked('journal_summary').at(-1)).not.toHaveProperty('account'));
  });

  it('the month end opens the drafts up to its last day and nothing booked; the cross brings the whole page back', async () => {
    const { asked } = page(
      { journal_summary: { status: 200, body: summaryOf([row('e1', '2026-12-21')]) }, list_journal: { status: 200, body: { ok: true, count: 1, entries: [row('d1', '2026-02-20', { status: 'draft', number: null })] } } },
      '/journal?status=draft&to=2026-02-28',
    );
    await rowOf('d1');
    expect(asked('list_journal')).toHaveLength(1);
    expect(asked('list_journal')[0]).toMatchObject({ status: 'draft', to: '2026-02-28' });
    expect(asked('list_journal')[0]).not.toHaveProperty('from');
    expect(document.querySelector('[data-entry="e1"]')).toBeNull();
    expect(document.querySelector('.surface-header-count')).toHaveTextContent(/^1$/);
    const chip = document.querySelector('.jl-chip--set') as HTMLElement;
    expect(chip).toHaveTextContent('Drafts up to 28.02.2026');
    expect(document.querySelectorAll('.jl-asides .jl-chip'), 'no second date beside it').toHaveLength(1);
    // The export is of a period, and none stands here.
    await userEvent.click(within(document.querySelector('.surface-header-actions') as HTMLElement).getByRole('button', { name: 'More' }));
    expect(await screen.findByRole('menuitem', { name: /archive/i })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /export/i })).toBeNull();
    await userEvent.keyboard('{Escape}');
    act(() => within(chip).getByRole('button').click());
    // Until the whole page answers, nothing says that nothing is booked.
    expect(document.querySelector('.jl-empty')).toBeNull();
    await rowOf('e1');
    expect(asked('list_journal').at(-1)).not.toHaveProperty('to');
    expect(document.querySelector('.jl-chip--set')).toBeNull();
  });

  it('a link may name the period; a value that is no day or status narrows nothing', async () => {
    const { asked } = page({ journal_summary: { status: 200, body: summaryOf([row('e1', '2026-03-21')]) } }, '/journal?from=2026-03-01&to=2026-03-31');
    await rowOf('e1');
    expect(asked('journal_summary')[0]).toMatchObject({ from: '2026-03-01', to: '2026-03-31' });
    cleanup();
    const other = page({ journal_summary: { status: 200, body: summaryOf([row('e1', '2026-12-21')]) } }, '/journal?status=void&to=soon');
    await rowOf('e1');
    expect(other.asked('list_journal').at(-1)).not.toHaveProperty('to');
    expect(document.querySelector('.jl-chip--set')).toBeNull();
  });
});

describe('Journal, equal bookings together', () => {
  it('shows count, sum and missing receipts exactly as the engine answered, and never sends the page to add them up', async () => {
    page({ journal_summary: { status: 200, body: summaryOf([{ fold: FOLD }, row('e1', '2026-11-04')]) } });
    await rowOf('e1');
    const fold = document.querySelector('.jl-row--fold') as HTMLElement;
    expect(fold).toHaveTextContent('400 manual entries');
    expect(fold).toHaveTextContent("33'042.00");
    expect(fold).toHaveTextContent('3 missing');
    expect(fold.textContent).not.toContain('all missing');
    expect(document.querySelector('.surface-header-count')).toHaveTextContent('401');
  });
});

const INPUT: LineInput = { items: [], itemCount: 0, drafts: [], days: new Map(), byDay: true, closed: new Set(), openFolds: new Set(), foldRows: new Map(), names: 'once', openEntryId: null };
const entries = (over: Partial<LineInput>) => linesOf({ ...INPUT, ...over }).flatMap((l) => (l.t === 'entry' ? [l] : []));

describe('linesOf', () => {
  const items = [{ entry: row('e2', '2026-12-22') }, { entry: row('e1', '2026-12-22') }];
  it('names an account the first time, never, or always', () => {
    expect(entries({ items, itemCount: 2 }).map((l) => l.names.debit)).toEqual([true, false]);
    expect(entries({ items, itemCount: 2, names: 'number' }).map((l) => l.names.debit)).toEqual([false, false]);
    expect(entries({ items, itemCount: 2, names: 'always' }).map((l) => l.names.debit)).toEqual([true, true]);
  });
  it('the opened booking says its accounts below, so the next one names them', () => {
    expect(entries({ items, itemCount: 2, openEntryId: 'e2' }).map((l) => l.names.debit)).toEqual([false, true]);
  });
  it('sorted by something else than the day, every line says its date', () => {
    expect(entries({ items, itemCount: 2, byDay: false }).map((l) => l.showDate)).toEqual([true, false]);
    expect(entries({ items, itemCount: 2, byDay: false, everyDate: true }).map((l) => l.showDate)).toEqual([true, true]);
  });
  it('a day head carries the count of the whole day, and a closed day hides its rows', () => {
    const lines = linesOf({ ...INPUT, items, itemCount: 66, days: new Map([['2026-12-22', 66]]), closed: new Set(['2026-12-22']) });
    expect(lines).toEqual([
      { t: 'group', key: '2026-12-22', date: '2026-12-22', count: 66, open: false },
      { t: 'more', fold: null, shown: 2, of: 66 },
    ]);
  });
  it('an opened fold lists its bookings and what is still to come', () => {
    const lines = linesOf({ ...INPUT, byDay: false, items: [{ fold: FOLD }], itemCount: 1, openFolds: new Set(['f1']), foldRows: new Map([['f1', { entries: [row('e3', '2026-11-30')], nextCursor: 'c' }]]) });
    expect(lines.map((l) => l.t)).toEqual(['fold', 'entry', 'more']);
    expect(lines[2]).toMatchObject({ fold: 'f1', shown: 1, of: 400 });
  });
});

describe('period', () => {
  it('ends a month on its own last day, a leap February too', () => {
    expect(periodOf('month', '2028-02-10')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(periodOf('quarter', '2026-11-10')).toEqual({ from: '2026-10-01', to: '2026-12-31' });
  });
  it('offers the two months before across the turn of a year', () => {
    expect(periodChoices('2027-01-15').slice(0, 3).map((p) => p.from)).toEqual(['2027-01-01', '2026-12-01', '2026-11-01']);
  });
  it('says a month, a quarter, a year or two days', () => {
    const words = { quarter: (n: number, y: string) => `Q${n} ${y}`, range: (a: string, b: string) => `${a} to ${b}` };
    expect(periodLabel(periodOf('month', '2026-12-01'), 'en', words)).toBe('December 2026');
    expect(periodLabel(periodOf('quarter', '2026-12-01'), 'en', words)).toBe('Q4 2026');
    expect(periodLabel(periodOf('year', '2026-12-01'), 'en', words)).toBe('2026');
    expect(periodLabel({ from: '2026-12-02', to: '2026-12-05' }, 'en', words)).toMatch(/02.*to.*05/);
  });
});
