/**
 * D214 on the Übersicht (owner, 20.11.2026): cards that fit their content, the layouts, the suggestions card as
 * a card, its rows, the words under a key figure, figures without a source, the bank footer and the small
 * fixes. One case per value of every new setting, the default first. The transport is canned per action, so
 * every assertion is about what the surface renders. Every name and amount here is invented.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, type PrefValue } from '../../lib/prefs';
import { Uebersicht } from './index';
import { liveColumns } from './Uebersicht';
import { Attention } from '../Attention';
import { bankVorschlag, groupedOf } from '../Attention/testing';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { prefsStore as compactPrefs } from '../Bank/test-prefs';

/** D215 point 8: this suite pins D208's compact line, now the setting value `attention.open_line = compact`. */
const COMPACT_LINE = { 'attention.open_line': 'compact' } as const;

beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'calm');
});

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const DRILL = (route: string) => ({ studioRoute: route, mcpTool: 'aging_report', params: { workspaceId: 'ws_test' } });

// Pin the clock (Date only, so timers and waitFor still run): the surface reads the LOCAL day and a UTC-derived
// expectation disagreed with it in the first hour after local midnight.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0));
/** The local today, as the surface computes it. */
const TODAY = '2026-12-17';

const BANK_BALANCE = {
  tile: 'bank_balance',
  ok: true,
  valueRappen: 4_831_240,
  currency: 'CHF',
  asOf: '2026-11-06',
  glyph: '●',
  drill: DRILL('/bank'),
  accounts: [
    {
      bankAccountId: 'ba1',
      name: 'Geschäftskonto',
      ibanLast4: '2957',
      currency: 'CHF',
      bankMinor: 4_831_240,
      statementDate: '2026-11-06',
      bookedMinor: 4_596_015,
      openCount: 4,
      openMinor: 235_225,
      differenceMinor: 0,
      reason: null,
    },
  ],
};
const BANK_INBOX = { tile: 'bank_inbox', ok: true, glyph: '⇄', waiting: 3, open: 4 };

const TILES = [
  BANK_BALANCE,
  BANK_INBOX,
  { tile: 'revenue', ok: true, valueRappen: 3_000_000, currency: 'CHF', range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '◆', drill: DRILL('/reports'), detail: {} },
  { tile: 'ar_aging', ok: true, valueRappen: 850_000, currency: 'CHF', asOf: '2026-10-31', glyph: '◧', drill: DRILL('/open-items'), detail: {} },
  { tile: 'ap_aging', ok: true, valueRappen: 120_000, currency: 'CHF', asOf: TODAY, glyph: '◨', drill: DRILL('/bills'), detail: {} },
  { tile: 'mwst_due', ok: true, valueRappen: 420_000, currency: 'CHF', asOf: '2026-09-30', glyph: '§', drill: DRILL('/mwst'), detail: { figure: 'next_open', period: '2026-Q3', dueDate: '2026-11-29', filed: false, withoutTaxCodeMinor: 0, unmarked: [{ period: '2026-Q3', dueDate: '2026-11-29' }] } },
];

/** One open Vorschlag: a bank line the agent proposes to book. */
const suggestion = (n: number) => ({
  actionId: `va_${n}`,
  actor: 'agent',
  dialCapability: 'post',
  actionTool: 'book_bank_line',
  payload: { bankTxnId: `btx_${n}`, target: { kind: 'accounts', legs: [{ accountId: 'acc_57', amountMinor: 2000 + n }] }, idempotencyKey: `k${n}` },
  agentReason: null,
  status: 'pending',
  createdAt: '2026-11-14T08:00:00.000Z',
  lineFacts: { date: '2026-11-1' + (n % 10), counterparty: `Beispiel Lieferant ${n}`, text: null, amountMinor: -(2000 + n), currency: 'CHF' },
  evidence: { certainty: 'sure', reasons: ['agrees'] },
  batchable: true,
});

const canned = (tiles: unknown[] = TILES, actions: unknown[] = [suggestion(1), suggestion(2)]): Canned => ({
  dashboard_overview: ok({ workspaceId: 'ws_test', tiles, omitted: [] }),
  list_saved_views: ok({ entityKind: 'workspace', savedViews: [] }),
  dashboard_series: ok({ months: [], topExpenses: [], otherExpensesMinor: 0, expenseTotalMinor: 0, currency: 'CHF', bankAccounts: 0 }),
  list_vendor_bills: ok({ bills: [], baseTotalOpenMinor: 0, baseCurrency: 'CHF' }),
  tasks_list: ok({ tasks: [], total: 0 }),
  list_accounts: ok(listAccountsFixture),
  list_drafted_actions: ok({ actions }),
});

function renderSurface(c: Canned, prefs: Record<string, PrefValue> = {}): void {
  const transport: Transport = async (action, input) => {
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const store = compactPrefs(COMPACT_LINE);
  // D261: these cases pin D219's one flat list, kept as `overview.suggestions_layout = flat` (grouped is the default).
  store.seed('overview.suggestions_layout', 'flat');
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <MemoryRouter initialEntries={['/overview']}>
              <Routes>
                <Route path="*" element={<Uebersicht />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const card = () => screen.findByRole('region', { name: 'Vorschläge' });
const slotsIn = (selector: string) => [...document.querySelectorAll(`${selector} > li[data-slot]`)].map((li) => li.getAttribute('data-slot'));
const ready = async () => {
  const region = await card();
  await within(region).findByText('Beispiel Lieferant 1');
  await screen.findAllByRole('button', { name: /^Umsatz/ });
  return region;
};

describe('D214 point 1: overview.item_height, content and row', () => {
  // D215 point 9 made `row_filled` the default; `content` stays a value (d215.test.tsx covers the default).
  it('with content the grid lets each item keep its own height', async () => {
    renderSurface(canned(), { 'overview.item_height': 'content' });
    await ready();
    expect(document.querySelector('.uebersicht-grid')).toHaveClass('uebersicht-grid--fit');
  });

  it('with row, every item of a row takes the row height again (D178 B5)', async () => {
    renderSurface(canned(), { 'overview.item_height': 'row' });
    await ready();
    expect(document.querySelector('.uebersicht-grid')).not.toHaveClass('uebersicht-grid--fit');
    expect(document.querySelector('.uebersicht-grid')).not.toHaveClass('uebersicht-grid--filled');
    expect(document.querySelector('[data-fill]')).toBeNull();
  });
});

describe('D214 point 1: overview.layout', () => {
  it('by default (grid) one grid holds every item in the person\'s order', async () => {
    renderSurface(canned());
    await ready();
    expect(document.querySelector('.uebersicht-zones')).toBeNull();
    expect(document.querySelectorAll('.uebersicht-grid')).toHaveLength(1);
    expect(slotsIn('.uebersicht-grid')).toEqual(['suggestions', 'bank_balance', 'bank_inbox', 'revenue', 'ar_aging', 'ap_aging', 'mwst_due']);
  });

  it('zones: the suggestions left, the bank stacked right, the key figures below with + Karte', async () => {
    renderSurface(canned(), { 'overview.layout': 'zones' });
    await ready();
    const zones = document.querySelector('.uebersicht-zones--zones') as HTMLElement;
    expect(zones).not.toBeNull();
    expect(slotsIn('.uebersicht-zone--lead')).toEqual(['suggestions']);
    expect(slotsIn('.uebersicht-zone--side')).toEqual(['bank_balance', 'bank_inbox']);
    expect(slotsIn('.uebersicht-zone--figures')).toEqual(['revenue', 'ar_aging', 'ap_aging', 'mwst_due']);
    expect(zones.querySelector('.uebersicht-zones__work')).toHaveClass('has-both');
    // The work zones come first, the figures after them.
    const children = [...zones.children].map((el) => el.className).filter((name) => name !== '');
    expect(children[0]).toContain('uebersicht-zones__work');
    expect(children[1]).toContain('uebersicht-zone--figures');
    expect(zones.querySelector('.uebersicht-zone--figures .uebersicht-add')).not.toBeNull();
  });

  it('figures_first: the key figures lead, the suggestions and the bank follow', async () => {
    renderSurface(canned(), { 'overview.layout': 'figures_first' });
    await ready();
    const zones = document.querySelector('.uebersicht-zones--figures_first') as HTMLElement;
    const children = [...zones.children].map((el) => el.className).filter((name) => name !== '');
    expect(children[0]).toContain('uebersicht-zone--figures');
    expect(children[1]).toContain('uebersicht-zones__work');
  });

  it('in a zone the order is the person\'s arrangement', async () => {
    renderSurface(canned(), {
      'overview.layout': 'zones',
      'overview.tiles': [{ id: 'mwst_due', on: true }, { id: 'bank_inbox', on: true }, { id: 'revenue', on: true }, { id: 'bank_balance', on: true }],
    });
    await ready();
    expect(slotsIn('.uebersicht-zone--side')).toEqual(['bank_inbox', 'bank_balance']);
    expect(slotsIn('.uebersicht-zone--figures').slice(0, 2)).toEqual(['mwst_due', 'revenue']);
  });
});

describe('D214 point 2: overview.suggestions_frame', () => {
  it('by default (card) the suggestions are a card like every tile', async () => {
    renderSurface(canned());
    const region = await ready();
    expect(region).toHaveClass('uebersicht-sugg--card');
    expect(region).not.toHaveClass('uebersicht-sugg--bare');
  });

  it('with none, D208\'s frameless look', async () => {
    renderSurface(canned(), { 'overview.suggestions_frame': 'none' });
    const region = await ready();
    expect(region).toHaveClass('uebersicht-sugg--bare');
  });
});

describe('D214 point 3: the Vorschläge rows on the card', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/surfaces/Uebersicht/SuggestionsCard.css'), 'utf8');

  it('by default (column) the row actions sit in their own column, dimmed at rest', async () => {
    renderSurface(canned());
    const region = await ready();
    expect(region.querySelector('.uebersicht-sugg__list')).toHaveAttribute('data-row-actions', 'column');
    expect(css).toMatch(/\[data-row-actions='column'\] \.pl-acts \{\s*opacity: 0\.45;/);
  });

  it.each(['over_date', 'column_hover'])('attention.row_actions = %s reaches the list', async (value) => {
    renderSurface(canned(), { 'attention.row_actions': value });
    const region = await ready();
    expect(region.querySelector('.uebersicht-sugg__list')).toHaveAttribute('data-row-actions', value);
  });

  it('every row shares one template: no box column, a fixed action column, the text ending in an ellipsis', () => {
    // D215 point 1: the card draws the shared Buchungszeile by default; these overrides hold D208's compact row
    // (`attention.open_line = compact`), scoped to it, with the same rules as before.
    expect(css).toMatch(/\.uebersicht-sugg__list\[data-open-line='compact'\] \.pl-box,\s*\.uebersicht-sugg__list\[data-open-line='compact'\] \.pl-hint-cell \{\s*display: none;/);
    expect(css).toMatch(/\.uebersicht-sugg__list\[data-open-line='compact'\] \.pl-line \{[^}]*grid-template-columns: minmax\(0, 1fr\) var\(--sugg-acts-w\);/);
    expect(css).toMatch(/\.uebersicht-sugg__list\[data-open-line='compact'\] \.pl-acts \{[^}]*width: var\(--sugg-acts-w\);/);
    expect(css).toMatch(/\.uebersicht-sugg__list\[data-open-line='compact'\] \.pl-name \{[^}]*text-overflow: ellipsis;/);
    // The hovered row is one tint behind the whole row, inset by the person's row hover.
    expect(css).toMatch(/inset: 0 calc\(-1 \* var\(--t-row-hover-bleed\)\);/);
  });
});

describe('D214 U6 and U7: the card says what Pendenzen says', () => {
  /** A Vorschlag a Buchungsregel books: the draft names the rule, not the account. */
  const byRule = {
    ...suggestion(7),
    payload: { bankTxnId: 'btx_7', target: { kind: 'rule', standardId: 'std_9' }, idempotencyKey: 'k7' },
    lineFacts: { date: '2026-11-17', counterparty: 'Beispiel Werkstatt AG', text: null, amountMinor: -12_000, currency: 'CHF' },
  };
  const standards = ok({ standards: [{ id: 'std_9', label: 'Reparaturen', setAt: '2026-10-01', legs: [{ accountId: 'acc_52', taxCode: null, amount: { kind: 'rest' } }] }] });

  it('U6: a Vorschlag booked by a rule shows the same account on the card as in Pendenzen', async () => {
    const c = canned(TILES, [byRule]);
    c.list_bank_standards = standards;
    renderSurface(c);
    const region = await card();
    await within(region).findByText('Beispiel Werkstatt AG');
    await waitFor(() => expect(region.querySelector('.pl-account-text')?.textContent).toBe('6100 Unterhalt und Reparaturen an Anlagen'));
    const onCard = region.querySelector('.pl-account-text')?.textContent;
    cleanup();

    // Pendenzen: the engine's attention row names the target (`targetOf`: the rule's legs, in words).
    const row = bankVorschlag('va_7', {
      subtitleParams: { tool: 'book_bank_line', date: '2026-11-17', target: '6100 Unterhalt und Reparaturen an Anlagen', targetKind: 'rule', counterparty: 'Beispiel Werkstatt AG' },
      amountMinor: -12_000,
    });
    const hub: Canned = {
      attention_list: ok(groupedOf([row], { grouping: 'by_kind' })),
      list_drafted_actions: ok({ actions: [byRule] }),
      list_accounts: ok(listAccountsFixture),
      list_bank_standards: standards,
    };
    const transport: Transport = async (action, input) => {
      const entry = hub[action];
      if (entry === undefined) return { status: 200, body: { ok: true } };
      return typeof entry === 'function' ? entry((input ?? {}) as Record<string, unknown>) : entry;
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={compactPrefs(COMPACT_LINE)}>
              <MemoryRouter initialEntries={['/attention']}>
                <Routes>
                  <Route path="/attention" element={<Attention />} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('Beispiel Werkstatt AG');
    await waitFor(() => expect(document.querySelector('.pl-account-text')?.textContent).toBe(onCard));
  });

  it('U7: a bare MWST-Abrechnung names its period; without a period it stays as it is', async () => {
    const vat = (n: number, payload: Record<string, unknown>) => ({
      ...suggestion(n),
      actionTool: 'post_entry',
      payload: { text: 'MWST-Abrechnung', idempotencyKey: `k${n}`, ...payload },
      lineFacts: null,
    });
    renderSurface(canned(TILES, [vat(3, { period: '2026-Q3' }), vat(4, { from: '2026-04-01', to: '2026-06-30' }), vat(5, {})]));
    const region = await card();
    await within(region).findByText('MWST Q3 2026');
    const names = [...region.querySelectorAll('.pl-name')].map((n) => n.textContent);
    expect(names).toEqual(['MWST Q3 2026', 'MWST Q2 2026', 'MWST-Abrechnung']);
  });
});

describe('D214 point 4: overview.tile_date, the date under a key figure with its word', () => {
  const todayShort = `${TODAY.slice(8, 10)}.${TODAY.slice(5, 7)}.`;
  const faceOf = (id: string) => document.querySelector(`[data-slot="${id}"] .uebersicht-asof`)?.textContent ?? null;

  it('by default (shown) each date says what it is: Stand today, Stichtag the period end, the VAT period with its due date', async () => {
    renderSurface(canned());
    await ready();
    expect(faceOf('ap_aging')).toBe(`Stand ${todayShort}`);
    expect(faceOf('ar_aging')).toBe('Stichtag 31.10.');
    expect(faceOf('mwst_due')).toBe('Q3/2026, fällig 29.11.');
    // A figure of a period (it carries a range) has no date at all.
    expect(faceOf('revenue')).toBeNull();
  });

  it('with hover, the face shows no date and the tooltip carries the long words', async () => {
    renderSurface(canned(), { 'overview.tile_date': 'hover' });
    await ready();
    expect(document.querySelectorAll('.uebersicht-grid .uebersicht-asof')).toHaveLength(0);
    expect(screen.getByText('Stichtag 31.10.2026, Ende der gewählten Periode')).toBeInTheDocument();
    expect(screen.getByText(/^Q3\/2026, fällig 29\.11\.2026: CHF\s4['’]200\.00 laut MWST-Abrechnung\. Nicht als bezahlt markiert: Q3\/2026\.$/)).toBeInTheDocument();
    expect(screen.getByText(`Stand heute, ${todayShort}${TODAY.slice(0, 4)}`)).toBeInTheDocument();
  });

  it('with hidden, neither the face nor the tooltip says a date', async () => {
    renderSurface(canned(), { 'overview.tile_date': 'hidden' });
    await ready();
    expect(document.querySelectorAll('.uebersicht-grid .uebersicht-asof')).toHaveLength(0);
    expect(screen.queryByText(/Stichtag|Periode bis|Stand heute/)).toBeNull();
  });
});

describe('D214 point 5: overview.unset_tiles, figures without a source', () => {
  /** Three figures whose source is not set up (the engine answers no value), and one real zero. */
  const UNSET = [
    { tile: 'utilisation', ok: true, valueBp: null, range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '◔', drill: DRILL('/time'), detail: {} },
    { tile: 'auto_rate', ok: true, valueBp: null, range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '⚙', drill: DRILL('/bank'), detail: {} },
    { tile: 'receipt_rate', ok: true, valueBp: null, range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '▣', drill: DRILL('/capture-inbox'), detail: {} },
    { tile: 'result', ok: true, valueRappen: 0, currency: 'CHF', range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '=', drill: DRILL('/reports'), detail: {} },
  ];
  const onAll = [...TILES, ...UNSET].map((x) => ({ id: x.tile, on: true }));

  it('by default (hide) a figure without a source is off the page until it has one; a real zero stays', async () => {
    renderSurface(canned([...TILES, ...UNSET]), { 'overview.tiles': onAll });
    await ready();
    const slots = slotsIn('.uebersicht-grid');
    expect(slots).not.toContain('utilisation');
    expect(slots).not.toContain('auto_rate');
    expect(slots).not.toContain('receipt_rate');
    expect(slots).toContain('result');
  });

  it('with setup, the figure shows its dash and one link to where its source is set up', async () => {
    renderSurface(canned([...TILES, ...UNSET]), { 'overview.tiles': onAll, 'overview.unset_tiles': 'setup' });
    await ready();
    expect(slotsIn('.uebersicht-grid')).toEqual(expect.arrayContaining(['utilisation', 'auto_rate', 'receipt_rate', 'result']));
    expect(screen.getByRole('link', { name: 'Zeiterfassung einrichten' })).toHaveAttribute('href', '/time');
    expect(screen.getByRole('link', { name: 'Buchungsregeln einrichten' })).toHaveAttribute('href', '/bank');
    expect(screen.getByRole('link', { name: 'Belegeingang öffnen' })).toHaveAttribute('href', '/capture-inbox');
  });

  it('a hidden figure stays choosable in the card sheet', async () => {
    renderSurface(canned([...TILES, ...UNSET]), { 'overview.tiles': onAll });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Karte' }));
    const sheet = await screen.findByRole('dialog', { name: 'Karten' });
    expect(within(sheet).getByText('Auslastung')).toBeInTheDocument();
  });
});

describe('D214 point 6: overview.bank_action gains footer', () => {
  const bankCard = () => document.querySelector('[data-slot="bank_balance"]') as HTMLElement;

  it('by default (tile) the bank lines keep their own tile, and the bank card has no footer line', async () => {
    renderSurface(canned());
    await ready();
    expect(slotsIn('.uebersicht-grid')).toContain('bank_inbox');
    expect(bankCard().querySelector('.uebersicht-account__footer')).toBeNull();
  });

  it('with footer, the waiting count and Bankzeilen buchen are the bank card\'s last line, with no tile of their own', async () => {
    renderSurface(canned(), { 'overview.bank_action': 'footer' });
    await ready();
    expect(slotsIn('.uebersicht-grid')).not.toContain('bank_inbox');
    const footer = bankCard().querySelector('.uebersicht-account__footer') as HTMLElement;
    expect(footer).not.toBeNull();
    expect(footer).toHaveTextContent('4 offen');
    expect(within(footer).getByRole('link', { name: 'Bankzeilen buchen' })).toHaveAttribute('href', '/bank');
    // One door to the lines (D152 rule 3): the card's own Buchen does not show beside it.
    expect(within(bankCard()).getAllByRole('link', { name: 'Bankzeilen buchen' })).toHaveLength(1);
  });

  it('with footer but the bank card hidden, the bank lines keep their tile rather than vanish', async () => {
    renderSurface(canned(), { 'overview.bank_action': 'footer', 'overview.tiles': [{ id: 'bank_balance', on: false }] });
    await ready();
    expect(slotsIn('.uebersicht-grid')).toContain('bank_inbox');
  });

  it.each([['card'], ['bar']])('%s still works', async (place) => {
    renderSurface(canned(), { 'overview.bank_action': place });
    await ready();
    expect(slotsIn('.uebersicht-grid')).not.toContain('bank_inbox');
  });
});

describe('D214 U10 to U12: the small fixes by the rules', () => {
  it('U10: "Alle ansehen" is ink, never the accent', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/surfaces/Uebersicht/SuggestionsCard.css'), 'utf8');
    expect(css).toMatch(/\.uebersicht-sugg__all \{[^}]*color: var\(--t-text\);/);
  });

  it('U11: the Übersicht says Bankzeilen for the bank inbox, as the menu does', async () => {
    renderSurface(canned());
    await ready();
    expect(screen.getByRole('region', { name: 'Bankzeilen' })).toBeInTheDocument();
    expect(screen.queryByText('Bankeingang')).toBeNull();
  });

  it('U12: liveColumns gives one column on a phone and the live count above it', () => {
    expect(liveColumns(390)).toBe(1);
    expect(liveColumns(640)).toBe(1);
    expect(liveColumns(1024)).toBe(3);
    expect(liveColumns(1440)).toBe(4);
  });
});

