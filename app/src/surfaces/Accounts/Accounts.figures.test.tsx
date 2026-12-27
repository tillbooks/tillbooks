/**
 * The figures of the Konten page to the Rappen (audit point accounts-2).
 *
 * The page renders the engine's recorded answers (`accounts-figures.fixture.json`, pinned to the live engine by
 * `test/accounts/studio-accounts-figures-fixture.test.mjs`), and every figure on screen is held against the posted
 * journal lines of the same recording, added up HERE: each account's opening, Soll, Haben and Saldo, each group's
 * sums, and each running balance. The fiscal year starts in July, so a page that assumed January fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import fixture from './accounts-figures.fixture.json';
import Accounts from './index';

const FROM = '2026-07-01';
const TO = fixture.today;
const LEDGERS = fixture.ledgers as Record<string, Record<string, unknown>>;
const byNumber = (n: string) => fixture.accounts.find((a) => a.number === n)!;

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });
type Handler = (input: Record<string, unknown>) => RestResponse;

const calls: [string, Record<string, unknown>][] = [];
/** The page as it stood before the two folding choices: every account a row, archived ones behind their line. */
const WHOLE = { 'accounts.archived': 'line', 'accounts.empty': 'shown' };
const answers = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  list_accounts: () => ok({ accounts: fixture.accounts }),
  list_cost_centers: () => ok({ costCenters: [] }),
  vat_codes: () => ok({ taxCodes: [] }),
  get_company_profile: () => ok({ profile: { fiscalYearStart: fixture.fiscalYearStart } }),
  trial_balance: () => ok(fixture.trial),
  general_ledger: (input) => ok(LEDGERS[String(input.accountId)] ?? {}),
  ...over,
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}

function show({ over = {}, click, prefs = {} }: { over?: Record<string, Handler>; click?: 'edit' | 'entries'; prefs?: Record<string, PrefValue> } = {}) {
  const canned = answers(over);
  const client = new TillClient(async (action, input) => {
    calls.push([action, input]);
    return canned[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  const store = new PrefsStore(null, null, { useCache: false });
  if (click !== undefined) store.seed('accounts.row_click', click);
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <MemoryRouter initialEntries={['/accounts']}>
              <Accounts />
              <Where />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** `1'234.05` as Rappen; an empty cell is zero. No float ever touches it. */
function rappen(cell: HTMLElement): number {
  const text = (cell.textContent ?? '').trim();
  if (text === '') return 0;
  expect(text).toMatch(/^-?\d{1,3}('\d{3})*\.\d{2}$/);
  return Number(text.replace(/['.]/g, ''));
}
/** The figure cells of a row in head order: Anfang, Soll, Haben, Saldo. */
const figureCells = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('td.t-num')].map(rappen);

type Sums = [number, number, number, number];
/** An account of the Erfolgsrechnung. Its amounts before this year are an earlier year's result (D331). */
const ofResult = (accountId: string) => /^[3-9]/.test(fixture.accounts.find((a) => a.id === accountId)!.number);
/** The result of the year before, which nobody closed: straight from the posted lines, on no account. */
function priorYears(): Sums {
  const minor = fixture.journal.filter((l) => l.date < FROM && ofResult(l.accountId)).reduce((sum, l) => sum + l.debitMinor - l.creditMinor, 0);
  return [minor, 0, 0, minor];
}
/** One account's four figures straight from the posted lines. */
function fromJournal(accountId: string): Sums {
  let [opening, debit, credit] = [0, 0, 0];
  for (const line of fixture.journal) {
    if (line.accountId !== accountId || line.date > TO) continue;
    if (line.date < FROM) opening += ofResult(accountId) ? 0 : line.debitMinor - line.creditMinor;
    else {
      debit += line.debitMinor;
      credit += line.creditMinor;
    }
  }
  return [opening, debit, credit, opening + debit - credit];
}
const add = (list: Sums[]) => list.reduce<Sums>((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]], [0, 0, 0, 0]);

async function table(): Promise<HTMLElement> {
  await screen.findByText('Bankkonto');
  return document.querySelector<HTMLElement>('.acc-table')!;
}
const rowOf = (root: HTMLElement, number: string) =>
  [...root.querySelectorAll<HTMLElement>('tr.acc-row--account')].find((r) => r.querySelector('.acc-num')?.textContent === number)!;
const heads = (root: HTMLElement) => [...root.querySelectorAll('thead th')].map((th) => th.getAttribute('aria-label'));
const saldoOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('td.t-num')].pop()!;

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TO}T10:00:00Z`) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Konten, every figure against the journal', () => {
  it('asks for the fiscal year to date, archived accounts included', async () => {
    show();
    await table();
    expect(calls.find(([a]) => a === 'trial_balance')?.[1]).toMatchObject({ periodStart: FROM, periodEnd: TO });
    expect(calls.find(([a]) => a === 'list_accounts')?.[1]).toMatchObject({ includeArchived: true });
    expect(screen.getByText('01.07.2026 bis 22.12.2026, CHF')).toBeInTheDocument();
  });

  it('shows each account as the posted lines add up, and each group as the sum of its rows', async () => {
    show({ prefs: WHOLE });
    const root = await table();
    expect(heads(root).slice(0, 6)).toEqual(['Konto', 'Status', 'Anfang', 'Soll', 'Haben', 'Saldo']);

    const active = fixture.accounts.filter((a) => !a.archived);
    expect(root.querySelectorAll('tr.acc-row--account')).toHaveLength(active.length);
    let withFigures = 0;
    for (const a of active) {
      const expected = fromJournal(a.id);
      expect(figureCells(rowOf(root, a.number)), a.number).toEqual(expected);
      if (expected.some((n) => n !== 0)) withFigures += 1;
    }
    expect(withFigures).toBeGreaterThan(8);

    const groups = [...root.querySelectorAll<HTMLElement>('tr.acc-row--group')];
    expect(groups.map((g) => within(g).getByRole('heading').textContent)).toEqual(['Aktiven', 'Passiven', 'Eigenkapital', 'Ertrag', 'Aufwand']);
    const belongs = [/^1/, /^2(?![89])/, /^2[89]/, /^3/, /^[4-9]/];
    groups.forEach((g, i) => {
      // Archived accounts count: 1000 left the chart with its balance.
      const own = fixture.accounts.filter((a) => belongs[i]!.test(a.number)).map((a) => fromJournal(a.id));
      expect(figureCells(g)).toEqual(add(i === 2 ? [...own, priorYears()] : own));
      // And what stands under the head adds up to it on screen.
      const under: Sums[] = [];
      for (let row = g.nextElementSibling; row !== null && !row.matches('.acc-row--group'); row = row.nextElementSibling) under.push(figureCells(row as HTMLElement) as Sums);
      expect(add(under)).toEqual(figureCells(g));
    });
    const [opening, debit, credit, balance] = add(groups.map((g) => figureCells(g) as Sums));
    expect([opening, debit - credit, balance]).toEqual([0, 0, 0]);
    expect(debit).toBeGreaterThan(0);
  });

  it('names the result of the open year before as a line of the equity, and leaves it out of a search', async () => {
    show({ prefs: WHOLE });
    const root = await table();
    expect(priorYears()[0]).not.toBe(0);
    const line = root.querySelector<HTMLElement>('tr.acc-row--prior')!;
    expect(line).toHaveTextContent('Gewinnvortrag');
    expect(figureCells(line)).toEqual(priorYears());
    const above: string[] = [];
    for (let row = line.previousElementSibling; row !== null; row = row.previousElementSibling) if (row.matches('.acc-row--group')) above.push(within(row as HTMLElement).getByRole('heading').textContent!);
    expect(above[0]).toBe('Eigenkapital');
    // It is no account: a click opens nothing, and a search for accounts does not carry its amount along.
    await userEvent.click(line);
    expect(root.querySelector('tr.acc-row--entry')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Konten und Kostenstellen suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), 'kapital');
    expect(root.querySelector('tr.acc-row--prior')).toBeNull();
  });

  it('shows no such line in a book without an open year before', async () => {
    const { priorYears: _none, ...trial } = fixture.trial;
    show({ over: { trial_balance: () => ok(trial) } });
    expect((await table()).querySelector('tr.acc-row--prior')).toBeNull();
  });

  it('keeps the archived accounts of a group behind one line that carries their balance, and folds them out below it', async () => {
    show({ prefs: WHOLE });
    const root = await table();
    const line = root.querySelector<HTMLElement>('tr.acc-row--fold')!;
    const sums = add([fromJournal(byNumber('1000').id), fromJournal(byNumber('1060').id)]);
    expect(figureCells(line)).toEqual(sums);
    expect(rowOf(root, '1000')).toBeUndefined();
    const fold = within(line).getByRole('button', { name: '2 archiviert' });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(fold);
    expect(figureCells(rowOf(root, '1000'))).toEqual(fromJournal(byNumber('1000').id));
    expect(rowOf(root, '1060')).toBeDefined();
    await userEvent.click(within(root).getByRole('button', { name: '2 archiviert' }));
    expect(rowOf(root, '1000')).toBeUndefined();
  });

  it('never assumes a January year: no figures when the year start may not be read, an error when it could not', async () => {
    const { unmount } = show({ over: { get_company_profile: () => ({ status: 403, body: { ok: false, error: 'permission_denied' } }) } });
    await table();
    expect(document.querySelector('td.t-num')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    unmount();
    show({ over: { get_company_profile: () => ({ status: 0, body: { ok: false, error: 'transport_error' } }) } });
    await table();
    expect(document.querySelector('td.t-num')).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(calls.some(([a]) => a === 'trial_balance')).toBe(false);
  });

  it('drops a late answer: the balances of the company before never land under the next one', async () => {
    const other = { ...fixture.trial, rows: fixture.trial.rows.map((r) => ({ ...r, closingMinor: r.closingMinor + 100_00 })) };
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const canned = answers();
    const client = new TillClient(async (action, input) => {
      if (action === 'trial_balance' && input.workspaceId === 'ws_a') {
        await held;
        return ok(other);
      }
      return canned[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
    });
    function Switch() {
      const { setWorkspaceId } = useWorkspace();
      return <button type="button" onClick={() => setWorkspaceId('ws_b')}>B</button>;
    }
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_a">
            <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
              <MemoryRouter>
                <Switch />
                <Accounts />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'B' }));
    const root = await table();
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(figureCells(rowOf(root, '1020'))).toEqual(fromJournal(byNumber('1020').id));
  });

  it('opens the entries of every account with the running balance of the posted lines, newest on top', async () => {
    show({ click: 'entries' });
    const root = await table();
    for (const { account } of fixture.trial.rows) {
      const row = rowOf(root, account.number);
      await userEvent.click(row);
      let running = fromJournal(account.id)[0];
      const lines = fixture.journal
        .filter((l) => l.accountId === account.id && l.date >= FROM && l.date <= TO)
        .map((l) => [l.debitMinor, l.creditMinor, (running += l.debitMinor - l.creditMinor)]);
      await waitFor(() => expect(root.querySelectorAll('tr.acc-row--entry')).toHaveLength(Math.min(lines.length, 10)));
      // Soll, Haben and the running balance stand under their own heads (the first figure column is the opening).
      const shown = [...root.querySelectorAll<HTMLElement>('tr.acc-row--entry')].map((r) => figureCells(r).slice(1));
      expect(shown, account.number).toEqual(lines.slice(-10).reverse());
      if (shown.length > 0) expect(shown[0]![2], account.number).toBe(rappen(saldoOf(row)));
      const opening = root.querySelector<HTMLElement>('tr.acc-row--opening');
      const carried = fromJournal(account.id)[0];
      if (lines.length <= 10 && carried !== 0) expect(rappen(saldoOf(opening!)), account.number).toBe(carried);
      else expect(opening, account.number).toBeNull();
    }
  });
});

describe('Konten, what a click opens', () => {
  it('opens the settings with «Bearbeiten», and the entries from a figure or the arrow', async () => {
    show({ click: 'edit' });
    const root = await table();
    await userEvent.click(rowOf(root, '1020').querySelector('.acc-konto')!);
    expect(await screen.findByRole('dialog', { name: 'Konto bearbeiten' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(root.querySelector('tr.acc-row--entry')).toBeNull();

    await userEvent.click(saldoOf(rowOf(root, '1020')));
    await waitFor(() => expect(root.querySelectorAll('tr.acc-row--entry')).toHaveLength(10));
    const arrow = screen.getByRole('button', { name: /^Buchungen auf Konto 1020 Bankkonto: / });
    expect(arrow).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(arrow);
    expect(root.querySelector('tr.acc-row--entry')).toBeNull();
  });

  it('opens the entries by default, and the settings from the pencil', async () => {
    show();
    const root = await table();
    expect(screen.queryByRole('button', { name: 'Konto 1020 Bankkonto bearbeiten' })).toBeNull();
    await userEvent.click(within(rowOf(root, '1020')).getByText('Bankkonto'));
    await waitFor(() => expect(root.querySelectorAll('tr.acc-row--entry')).toHaveLength(10));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(within(rowOf(root, '1020')).getByRole('button', { name: 'Bearbeiten' }));
    expect(await screen.findByRole('dialog', { name: 'Konto bearbeiten' })).toBeInTheDocument();
  });

  it('leads from the count to the Kontoblatt of this account and window, and from a line to its entry', async () => {
    show({ click: 'entries' });
    const root = await table();
    await userEvent.click(rowOf(root, '1020'));
    const entry = (await waitFor(() => {
      const first = root.querySelector<HTMLElement>('tr.acc-row--entry');
      expect(first).not.toBeNull();
      return first;
    }))!;
    await userEvent.click(entry);
    const newest = fixture.journal.filter((l) => l.accountId === byNumber('1020').id && l.date <= TO).pop()!;
    await waitFor(() => expect(calls.find(([a]) => a === 'get_entry')?.[1]).toMatchObject({ entryId: newest.entryId }));
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('link', { name: 'Kontoblatt 1020 Bankkonto, 12 Zeilen' }));
    expect(screen.getByTestId('where')).toHaveTextContent(`/reports?report=ledger&account=${byNumber('1020').id}&from=${FROM}&to=${TO}`);
  });

  it('has no axe violations with an account open', async () => {
    const { container } = show();
    const root = await table();
    await userEvent.click(saldoOf(rowOf(root, '1020')));
    await waitFor(() => expect(root.querySelectorAll('tr.acc-row--entry')).toHaveLength(10));
    expect(await axe(container, { rules: { region: { enabled: false } } })).toHaveNoViolations();
  });
});

describe('Konten, search, heads and the switch (accounts-1)', () => {
  const costCenters = [
    { id: 'k1', code: 'MI-1', name: 'Miete Laden', inUse: true },
    { id: 'k2', code: 'WE-1', name: 'Werkstatt', inUse: false },
    { id: 'k3', code: 'MI-0', name: 'Miete Lager', inUse: true, archived: true },
  ];
  const over = { list_cost_centers: () => ok({ costCenters }) };
  const side = (name: RegExp) => screen.getByRole('radio', { name });

  it('searches both sides at once, and the switch counts what is left', async () => {
    show({ over });
    await table();
    expect(document.querySelectorAll('tr.acc-row--account').length).toBeLessThan(fixture.accounts.length / 2);
    const root = await table();
    const active = fixture.accounts.filter((a) => !a.archived);
    // Archived 1000 carries its balance, so it is a row like the others.
    expect(side(/^Konten/)).toHaveAccessibleName(new RegExp(String(active.length + 1)));
    expect(side(/^Kostenstellen/)).toHaveAccessibleName(/2/);
    expect(screen.queryByRole('searchbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Konten und Kostenstellen suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), 'miete');
    const hits = active.filter((a) => /miete/i.test(a.name));
    expect(hits.length).toBeGreaterThan(0);
    expect(root.querySelectorAll('tr.acc-row--account')).toHaveLength(hits.length);
    expect(side(/^Konten/)).toHaveAccessibleName(new RegExp(`${String(hits.length)}$`));
    expect(side(/^Kostenstellen/)).toHaveAccessibleName(/1$/);
    // A group's sum stays the sum of what stands under it.
    expect(figureCells(root.querySelector<HTMLElement>('tr.acc-row--group')!)).toEqual(add(hits.map((a) => fromJournal(a.id))));
    await userEvent.click(side(/^Kostenstellen/));
    expect(screen.getByText('Miete Laden')).toBeInTheDocument();
    expect(screen.queryByText('Werkstatt')).toBeNull();
    expect(screen.getByTestId('where')).toHaveTextContent('/accounts?view=cost-centers');
    await userEvent.click(screen.getByRole('searchbox'));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText('Werkstatt')).toBeInTheDocument();
  });

  it('sorts inside the groups from the head, and keeps every sum', async () => {
    show({ over });
    const root = await table();
    const groupsBefore = [...root.querySelectorAll<HTMLElement>('tr.acc-row--group')].map(figureCells);
    await userEvent.click(within(root).getByRole('button', { name: /^Saldo/ }));
    const groups = [...root.querySelectorAll<HTMLElement>('tr.acc-row--group')];
    expect(groups.map(figureCells)).toEqual(groupsBefore);
    for (const g of groups) {
      const balances: number[] = [];
      for (let row = g.nextElementSibling; row !== null && !row.matches('.acc-row--group'); row = row.nextElementSibling) {
        if (row.matches('.acc-row--account')) balances.push(rappen(saldoOf(row as HTMLElement)));
      }
      expect(balances).toEqual([...balances].sort((a, b) => a - b));
    }
  });

  it('shows archived accounts through the state filter only', async () => {
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Archiviert' }, sort: null }));
    show({ over });
    const root = await screen.findByText('Kassenbestand').then(() => document.querySelector<HTMLElement>('.acc-table')!);
    expect([...root.querySelectorAll('tr.acc-row--account .acc-num')].map((n) => n.textContent)).toEqual(['1000', '1060']);
    expect(within(rowOf(root, '1000')).getByText('Archiviert')).toBeInTheDocument();
    expect(figureCells(root.querySelector<HTMLElement>('tr.acc-row--group')!)).toEqual(fromJournal(byNumber('1000').id));
  });
});

describe('Konten with fewer columns', () => {
  it('keeps archived accounts and cost centres in reach with the heads\' filters switched off', async () => {
    const costCenters = [
      { id: 'k1', code: 'MI-1', name: 'Laden', inUse: true },
      { id: 'k3', code: 'MI-0', name: 'Lager', inUse: true, archived: true },
    ];
    show({ over: { list_cost_centers: () => ok({ costCenters }) }, prefs: { 'tables.header_filter': 'off' } });
    const root = await table();
    // 1000 carries its balance and is a row; 1060 carries nothing and stands behind the line.
    expect(rowOf(root, '1000')).toBeDefined();
    await userEvent.click(within(root).getByRole('button', { name: '1 archiviert' }));
    expect(rowOf(root, '1060')).toBeDefined();
    await userEvent.click(screen.getByRole('radio', { name: /^Kostenstellen/ }));
    expect(screen.getByText('Lager')).toBeInTheDocument();
  });

  it('a Status column taken off takes its filter with it: the archived accounts go behind their line, no sum moves', async () => {
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Archiviert' }, sort: null }));
    show({ prefs: { 'tables.columns': { accounts: { on: ['konto', 'debit', 'credit', 'balance'], off: ['state', 'opening'] } } } });
    const root = await table();
    expect(within(root).queryByRole('columnheader', { name: /Status|Anfang/ })).toBeNull();
    await userEvent.click(within(root).getByRole('button', { name: '1 archiviert' }));
    expect(rowOf(root, '1060')).toBeDefined();
    const [, debit, credit, balance] = fromJournal(byNumber('1000').id);
    expect(figureCells(rowOf(root, '1000'))).toEqual([debit, credit, balance]);
  });

  it('«clear all» leaves the filter of a column that is off waiting', async () => {
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Archiviert', konto: 'Kasse' }, sort: null }));
    show({ prefs: { 'tables.columns': { accounts: { on: ['konto', 'balance'], off: ['state'] } } } });
    await waitFor(() => expect(document.querySelectorAll('tr.acc-row--account')).toHaveLength(1));
    await userEvent.click(screen.getAllByRole('button', { name: /Filter (aufheben|zurücksetzen|löschen|entfernen)/ })[0]!);
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem('till.head.accounts') ?? '{}').filters).toEqual({ state: 'Archiviert' }));
  });

  it('without the Saldo the number opens the entries, for the keyboard and a reader too', async () => {
    show({ click: 'entries', prefs: { 'tables.columns': { accounts: { on: ['konto', 'debit', 'credit'], off: ['balance'] } } } });
    const root = await table();
    const number = within(rowOf(root, '1000')).getByRole('button', { name: /^Buchungen auf Konto 1000/ });
    expect(number).toHaveAttribute('aria-expanded', 'false');
    number.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(within(rowOf(root, '1000')).getByRole('button', { name: /^Buchungen auf Konto 1000/ })).toHaveAttribute('aria-expanded', 'true'));
  });

  it('finds an archived account by search, with «Eine Zeile»', async () => {
    show({ prefs: WHOLE });
    const root = await table();
    await userEvent.click(screen.getByRole('button', { name: 'Konten und Kostenstellen suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), '1060');
    await userEvent.click(within(root).getByRole('button', { name: '1 archiviert' }));
    expect(rowOf(root, '1060')).toBeDefined();
  });

  it('keeps the Saldo, the entries and the archived accounts on a phone, and no filter without its column', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Archiviert', debit: '>999999' }, sort: null }));
    show();
    const root = await table();
    expect(heads(root)).toContain('Saldo');
    expect(heads(root)).not.toContain('Soll');
    expect(heads(root)).not.toContain('Status');
    const [, , , saldo] = fromJournal(byNumber('1020').id);
    expect(figureCells(rowOf(root, '1020'))).toEqual([saldo]);
    // 1000 carries its balance and is a row; 1060 carries nothing and stands behind the line.
    expect(rowOf(root, '1000')).toBeDefined();
    await userEvent.click(within(root).getByRole('button', { name: '1 archiviert' }));
    expect(rowOf(root, '1060')).toBeDefined();
    await userEvent.click(within(rowOf(root, '1020')).getByRole('button', { name: /^Buchungen auf Konto 1020/ }));
    await waitFor(() => expect(root.querySelectorAll('tr.acc-row--entry')).toHaveLength(10));
  });
});

describe('Konten without the figures', () => {
  it('stands without them for a person who may not read them', async () => {
    show({ over: { trial_balance: () => ({ status: 403, body: { ok: false, error: 'permission_denied' } }) }, click: 'entries' });
    const root = await table();
    expect(heads(root)).not.toContain('Saldo');
    expect(root.querySelector('td.t-num')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    // Of the page's choices only the one that does not need them is offered.
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect([...document.querySelectorAll('[data-pref]')].map((e) => e.getAttribute('data-pref'))).toEqual(['accounts.archived']);
    await userEvent.keyboard('{Escape}');
    // The click keeps the one act there is.
    await userEvent.click(rowOf(root, '1020'));
    expect(await screen.findByRole('dialog', { name: 'Konto bearbeiten' })).toBeInTheDocument();
    expect(calls.some(([a]) => a === 'general_ledger')).toBe(false);
  });

  it('says so when they could not be read, keeps the accounts, and reads again', async () => {
    let fail = true;
    show({ over: { trial_balance: () => (fail ? { status: 500, body: { ok: false, error: 'unexpected_error' } } : ok(fixture.trial)) } });
    const root = await table();
    expect(root.querySelector('td.t-num')).toBeNull();
    fail = false;
    await userEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: /erneut|nochmal/i }));
    await waitFor(() => expect(figureCells(rowOf(root, '1020'))).toEqual(fromJournal(byNumber('1020').id)));
  });
});

describe('Konten, what stands in the list (owner, 22.12.2026)', () => {
  type Row = (typeof fixture.trial.rows)[number];
  const numbers = (root: HTMLElement) => [...root.querySelectorAll('tr.acc-row--account .acc-num')].map((n) => n.textContent);
  const carrying = fixture.accounts.filter((a) => fromJournal(a.id).some((n) => n !== 0)).map((a) => a.number);
  /** Every group: its sum is the sum of the account rows and lines on screen under it, and no line hides an amount. */
  const sumsHold = (root: HTMLElement) => {
    const groups = [...root.querySelectorAll<HTMLElement>('tr.acc-row--group')];
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) {
      const under: Sums[] = [];
      for (let row = g.nextElementSibling; row !== null && !row.matches('.acc-row--group'); row = row.nextElementSibling) {
        if (row.matches('.acc-row--account, .acc-row--prior')) under.push(figureCells(row as HTMLElement) as Sums);
        else if (row.matches('.acc-row--fold')) expect(figureCells(row as HTMLElement).every((n) => n === 0)).toBe(true);
      }
      expect(add(under)).toEqual(figureCells(g));
    }
  };
  /** The recorded Saldenbilanz with these accounts' figures replaced (invented): opening, Soll, Haben. */
  const withFigures = (over: Record<string, [number, number, number]>) => {
    const changed = Object.entries(over).map(([number, [openingMinor, debitMinor, creditMinor]]) => ({
      ...fixture.trial.rows[0]!,
      account: byNumber(number),
      openingMinor,
      debitMinor,
      creditMinor,
      closingMinor: openingMinor + debitMinor - creditMinor,
    }) as unknown as Row);
    const rows = [...fixture.trial.rows.filter((r) => over[r.account.number] === undefined), ...changed];
    return { trial_balance: () => ok({ ...fixture.trial, rows }) };
  };

  it('lists exactly the accounts that carry an amount, an archived one marked, and every sum is on screen', async () => {
    show();
    const root = await table();
    expect(numbers(root).sort()).toEqual([...carrying].sort());
    expect(carrying).toContain('1000');
    expect(within(rowOf(root, '1000')).getByText('Archiviert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /archiviert$/ })).toBeNull();
    sumsHold(root);
  });

  it('opens the accounts without an amount from one line per group, and folds them again', async () => {
    show();
    const root = await table();
    const empty = fixture.accounts.filter((a) => a.number.startsWith('1') && !a.archived && !carrying.includes(a.number));
    const name = `${String(empty.length)} ohne Betrag`;
    const before = numbers(root).length;
    expect(within(root).getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(within(root).getByRole('button', { name }));
    for (const a of empty) expect(rowOf(root, a.number), a.number).toBeDefined();
    expect(numbers(root)).toHaveLength(before + empty.length);
    sumsHold(root);
    await userEvent.click(within(root).getByRole('button', { name }));
    expect(numbers(root)).toHaveLength(before);
  });

  it('judges by all four figures: movements that end at zero stay, archived or not', async () => {
    // 1109 moved and is at zero; 1060, archived, was carried in and paid out.
    show({ over: withFigures({ '1109': [0, 12345, 12345], '1060': [70001, 0, 70001] }) });
    const root = await table();
    expect(figureCells(rowOf(root, '1109'))).toEqual([0, 12345, 12345, 0]);
    expect(figureCells(rowOf(root, '1060'))).toEqual([70001, 0, 70001, 0]);
    expect(within(rowOf(root, '1060')).getByText('Archiviert')).toBeInTheDocument();
    sumsHold(root);
  });

  it('keeps every sum on screen on a phone, with the archived mark under the name', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    show();
    const root = await table();
    expect(within(rowOf(root, '1000')).getByText('Archiviert')).toBeInTheDocument();
    const group = root.querySelector<HTMLElement>('tr.acc-row--group')!;
    let sum = 0;
    for (let row = group.nextElementSibling; row !== null && !row.matches('.acc-row--group'); row = row.nextElementSibling) {
      if (row.matches('.acc-row--account')) sum += rappen(saldoOf(row as HTMLElement));
    }
    expect([sum]).toEqual(figureCells(group));
  });

  it('says «archiviert», not «nothing found», where archived accounts are all there is', async () => {
    // The whole chart archived without an amount: the line stands there.
    const { unmount } = show({ over: { list_accounts: () => ok({ accounts: [byNumber('1060')] }), trial_balance: () => ok({ ...fixture.trial, rows: [] }) } });
    await userEvent.click(await screen.findByRole('button', { name: '1 archiviert' }));
    expect(numbers(document.querySelector<HTMLElement>('.acc-table')!)).toEqual(['1060']);
    unmount();
    // Searched for by its number: found, behind the line, and counted.
    show();
    const root = await table();
    await userEvent.click(screen.getByRole('button', { name: 'Konten und Kostenstellen suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), '1060');
    expect(within(root).getByRole('button', { name: '1 archiviert' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Konten/ })).toHaveAccessibleName(/ ?1$/);
    // And a search that nothing matches still says so.
    await userEvent.type(screen.getByRole('searchbox'), 'xyz');
    expect(await screen.findByText('Kein Konto passt zur Suche.')).toBeInTheDocument();
  });

  it('edits from the row menu on a phone, where the pencil has no room', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    show();
    const root = await table();
    expect(root.querySelector('.acc-tools')).toBeNull();
    await userEvent.click(within(rowOf(root, '1020')).getByRole('button', { name: /^(?!Buchungen).*1020/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Bearbeiten' }));
    expect(await screen.findByRole('dialog', { name: 'Konto bearbeiten' })).toBeInTheDocument();
  });

  it('folds under a saved filter whose heads are switched off', async () => {
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Aktiv' }, sort: null }));
    show({ prefs: { 'tables.header_filter': 'off' } });
    expect(rowOf(await table(), '1109')).toBeUndefined();
  });

  it('keeps the line of earlier years under a remembered filter whose heads are off, and drops it under one that filters', async () => {
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Aktiv' }, sort: null }));
    const { unmount } = show({ prefs: { 'tables.header_filter': 'off' } });
    const root = await table();
    expect(figureCells(root.querySelector<HTMLElement>('tr.acc-row--prior')!)).toEqual(priorYears());
    sumsHold(root);
    const sums = add([...root.querySelectorAll<HTMLElement>('tr.acc-row--group')].map((g) => figureCells(g) as Sums));
    expect([sums[0], sums[1] - sums[2], sums[3]]).toEqual([0, 0, 0]);
    unmount();
    show();
    expect((await table()).querySelector('tr.acc-row--prior')).toBeNull();
  });

  it('finds a folded account by search and by a filter', async () => {
    const { unmount } = show();
    let root = await table();
    expect(rowOf(root, '1109')).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: 'Konten und Kostenstellen suchen' }));
    await userEvent.type(screen.getByRole('searchbox'), '1109');
    expect(numbers(root)).toEqual(['1109']);
    expect(screen.queryByRole('button', { name: /ohne Betrag$/ })).toBeNull();
    unmount();
    window.localStorage.setItem('till.head.accounts', JSON.stringify({ filters: { state: 'Aktiv' }, sort: null }));
    show();
    root = await table();
    expect(numbers(root)).toHaveLength(fixture.accounts.filter((a) => !a.archived).length);
    expect(screen.queryByRole('button', { name: /ohne Betrag$/ })).toBeNull();
  });

  it('folds nothing without the figures, nor in a book where no account has an amount yet', async () => {
    const active = fixture.accounts.filter((a) => !a.archived).length;
    const { unmount } = show({ over: { trial_balance: () => ({ status: 403, body: { ok: false, error: 'permission_denied' } }) } });
    expect(numbers(await table())).toHaveLength(active);
    unmount();
    const failed = show({ over: { trial_balance: () => ({ status: 500, body: { ok: false, error: 'unexpected_error' } }) } });
    expect(numbers(await table())).toHaveLength(active);
    failed.unmount();
    show({ over: { trial_balance: () => ok({ ...fixture.trial, rows: [] }) } });
    expect(numbers(await table())).toHaveLength(active);
    expect(screen.queryByRole('button', { name: /ohne Betrag$/ })).toBeNull();
  });

  it('shows an account right after it was created, though it carries nothing', async () => {
    const list: unknown[] = [...fixture.accounts];
    show({
      over: {
        list_accounts: () => ok({ accounts: list }),
        create_account: (input) => {
          list.push({ ...byNumber('1109'), id: 'acc_new', number: input.number, name: input.name });
          return ok({ accountId: 'acc_new' });
        },
      },
    });
    const root = await table();
    await userEvent.click(screen.getByRole('button', { name: 'Neues Konto' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/^Nummer/), '1108');
    await userEvent.type(within(dialog).getByLabelText(/^(Name|Bezeichnung)/), 'Kasse Marktstand');
    await userEvent.click(within(dialog).getByRole('button', { name: /^(Speichern|Anlegen|Konto anlegen)/ }));
    await waitFor(() => expect(rowOf(root, '1108')).toBeDefined());
    expect(rowOf(root, '1109')).toBeUndefined();
  });
});
