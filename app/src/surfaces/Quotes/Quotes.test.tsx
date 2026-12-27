/**
 * C02 Offerten: the surface's five states and the lifecycle affordances.
 *
 * The suite follows the house discipline: a gate claim mounts a real CapabilitiesProvider over a
 * transport that answers `whoami` (the hook fails open, so a gate test without the provider measures
 * the permissive default), a loading assertion waits for the read to have STARTED, and every copy
 * assertion goes through the catalogue rather than a literal typed here.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { personIs } from '../../lib/person';
import { neverSettles, watchReads } from '../../test-transport';
import Quotes from './index';
import de from './messages.de-CH.json';

// The form of the old editor lies over the list; the page has its own tests (`Quotes.page.engine.test.tsx`).
vi.mock('../Documents/editorLayout', async (original) => ({ ...(await original<typeof import('../Documents/editorLayout')>()), useEditorLayout: () => 'classic' as const }));

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const QUOTE = (over: Record<string, unknown> = {}) => ({
  id: 'q_1',
  number: 'O-2026-0001',
  contactId: 'contact_1',
  status: 'sent',
  totalMinor: 150000,
  currency: 'CHF',
  validUntil: '2027-01-31',
  version: 1,
  expired: false,
  ...over,
});

const LINE = (over: Record<string, unknown> = {}) => ({
  position: 1,
  description: 'Beratung',
  quantityMilli: 1000,
  unitPriceMinor: 150000,
  lineTotalMinor: 150000,
  ...over,
});

const LIST = (documents: Record<string, unknown>[] = [QUOTE()]) => ok({ documents, truncated: false, total: documents.length });

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });

const baseCanned = (): Canned => ({
  whoami: whoamiWith(['read_sales', 'issue', 'send']),
  quotes_list: LIST(),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Muster AG' }] }),
  quotes_get: ok({ document: { id: 'q_1' }, lines: [LINE()], figures: { offeredGrossMinor: 150000, optionsTotalMinor: 0 } }),
});

function tree(canned: Canned, workspaceId: string | null, withProvider: boolean) {
  const inner = (
    <MemoryRouter>
      <Quotes />
    </MemoryRouter>
  );
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          {withProvider ? <CapabilitiesProvider>{inner}</CapabilitiesProvider> : inner}
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderQuotes = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, false));
const withCapabilities = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId, true));

describe('Quotes, the load states', () => {
  it('shows the loading skeleton once the list read has actually started', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Quotes />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await transport.started('quotes_list');
    const statuses = screen.getAllByRole('status');
    expect(statuses.length).toBeGreaterThan(0);
    for (const node of statuses) expect(node).toHaveAttribute('aria-busy', 'true');
  });

  it('renders the padlock when the list read is refused, never an empty list', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: reject('permission_denied', {}, 403) });
    expect(await screen.findByText(de.quotes.error.permissionDenied.read)).toBeInTheDocument();
    expect(screen.queryByText(de.quotes.empty)).not.toBeInTheDocument();
  });

  it('renders the error banner with a retry on a failed read', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: reject('boom', {}, 500) });
    expect(await screen.findByText(de.quotes.error.transport)).toBeInTheDocument();
  });

  it('states what the surface is for when there are no quotes, with the create CTA', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([]) });
    expect(await screen.findByText(de.quotes.empty)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: de.quotes.action.create }).length).toBeGreaterThan(0);
  });
});

describe('Quotes, the list and the drawer', () => {
  it('lists a quote with its number, customer, total and glyph+label status', async () => {
    renderQuotes(baseCanned());
    expect(await screen.findByText('O-2026-0001')).toBeInTheDocument();
    expect(screen.getByText('Muster AG')).toBeInTheDocument();
    expect(screen.getByText(/1'500\.00/)).toBeInTheDocument();
    // Status is a glyph AND a label, never colour alone.
    expect(screen.getAllByText(de.quotes.status.sent).length).toBeGreaterThan(0);
  });

  it('a sent quote has one main act; Revidieren, Duplizieren and Ablehnen sit behind ⋯ and still work', async () => {
    renderQuotes(baseCanned());
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    const main = drawer.getByRole('button', { name: de.quotes.action.mark_accepted });
    for (const rare of [de.quotes.action.decline, de.quotes.action.revise, de.quotes.action.duplicate, de.quotes.action.send]) {
      expect(drawer.queryByRole('button', { name: rare })).not.toBeInTheDocument();
    }
    // The main act closes the row, so it is the one at the right edge; ⋯ leads it.
    const row = [...(main.closest('.drawer-foot') as HTMLElement).querySelectorAll('button')];
    expect(row.length).toBe(2);
    expect(row[1]).toBe(main);
    await userEvent.click(drawer.getByRole('button', { name: 'Weitere Aktionen zu O-2026-0001' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      de.quotes.action.revise,
      de.quotes.action.duplicate,
      de.quotes.action.decline,
    ]);
    await userEvent.click(screen.getByRole('menuitem', { name: de.quotes.action.decline }));
    expect(drawer.getByRole('form', { name: de.quotes.action.decline })).toBeInTheDocument();
  });

  it('as long as TILL sent nothing no quote reads «Versendet»: «Als versendet markiert», once in the panel', async () => {
    renderQuotes(baseCanned());
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    expect(de.quotes.status.sent).toBe('Als versendet markiert');
    expect(drawer.getAllByText('Als versendet markiert')).toHaveLength(1);
    expect(screen.queryByText('Versendet')).not.toBeInTheDocument();
  });

  it('the panel shows the lines and what they come to, the currency once, at the total', async () => {
    renderQuotes({
      ...baseCanned(),
      quotes_get: ok({
        document: { id: 'q_1' },
        lines: [
          { position: 1, description: 'Milchkanne 0.6 l', quantityMilli: 4000, unitPriceMinor: 4200, lineTotalMinor: 16800 },
          { position: 2, description: 'Beratung', quantityMilli: 1500, unitPriceMinor: 88800, lineTotalMinor: 133200 },
        ],
        figures: { offeredGrossMinor: 162150, optionsTotalMinor: 0 },
      }),
    });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const table = await within(screen.getByRole('dialog')).findByRole('table', { name: de.quotes.field.lines });
    const cells = within(table).getAllByRole('row').map((row) => [...row.children].map((cell) => cell.textContent));
    expect(cells).toEqual([
      ['Bezeichnung', 'Menge', 'Betrag'],
      ['Milchkanne 0.6 l', '4', '168.00'],
      ['Beratung', '1.5', "1'332.00"],
    ]);
    const sums = [...document.querySelectorAll('.quotes-sums > div')].map((row) => row.textContent);
    expect(sums).toEqual(["Netto1'500.00", 'MWST121.50', "Total inkl. MWSTCHF 1'621.50"]);
  });

  it('«Gültig bis» folds away while no offer has a last day, and is back with the first one (S32)', async () => {
    const heads = () => screen.getAllByRole('columnheader').map((h) => h.textContent ?? '');
    const first = renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ validUntil: null })]) });
    await screen.findByText('O-2026-0001');
    await waitFor(() => expect(heads().some((h) => h.startsWith('Gültig bis'))).toBe(false));
    first.unmount();
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ validUntil: null }), QUOTE({ id: 'q_2', number: 'O-2026-0002' })]) });
    await screen.findByText('O-2026-0002');
    expect(heads().some((h) => h.startsWith('Gültig bis'))).toBe(true);
  });

  it('the list heads its net sum «Netto», the word the opened offer uses for it', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE()]) });
    await screen.findByText('O-2026-0001');
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(expect.arrayContaining([expect.stringMatching(/^Netto/)]));
    expect(heads.filter((h) => /Total/.test(h ?? ''))).toEqual([]);
  });

  it('a state with rare acts only shows the first as its button, never a lone ⋯', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ status: 'converted' })]) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    expect(drawer.getByRole('button', { name: de.quotes.action.duplicate })).toBeInTheDocument();
    expect(drawer.queryByRole('button', { name: /^Weitere Aktionen/ })).not.toBeInTheDocument();
  });

  it('a draft is marked as sent: the act and its confirmation say that nothing went out, and no link shows', async () => {
    const canned: Canned = {
      ...baseCanned(),
      quotes_list: LIST([QUOTE({ status: 'draft', number: null })]),
      quotes_send: ok({
        document: { id: 'q_1', status: 'sent', number: 'O-2026-0001' },
        transmitted: false,
        reason: 'cloud_tier',
        dispatch: 'needs_dispatch_module',
        acceptToken: 'tok_abc',
        acceptUrl: '/quotes/accept?token=tok_abc',
      }),
    };
    renderQuotes(canned);
    // A draft has no number yet, so its DataTable row is named "-" (rowLabel). Clicking the row opens
    // the shared DetailDrawer.
    await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
    expect(de.quotes.action.send).toBe('Als versendet markieren');
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.send }));
    // The Studio's short message at the edge, not a box in the panel.
    const note = await screen.findByText('O-2026-0001 als versendet markiert');
    expect(note.closest('[role="status"]')).toHaveClass('rail-undo-toast');
    expect(screen.getByRole('dialog')).not.toContainElement(note);
    // The engine's `acceptUrl` leads to a page that does not exist, so it is nowhere on the page.
    expect(document.body.innerHTML).not.toContain('/quotes/accept');
    expect(screen.getByRole('dialog').querySelector('input')).toBeNull();
    expect(screen.queryByText(/PDF|Cloud|Artefakt/)).not.toBeInTheDocument();
  });

  it('says that the quote went out only when the engine answers that it did', async () => {
    renderQuotes({
      ...baseCanned(),
      quotes_list: LIST([QUOTE({ status: 'draft', number: null })]),
      quotes_send: ok({ document: { id: 'q_1', status: 'sent', number: 'O-2026-0001' }, transmitted: true }),
    });
    await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.send }));
    expect(await screen.findByText('O-2026-0001 versendet')).toBeInTheDocument();
  });

  it('a search without a hit says that nothing matches and offers the way back, never "no quotes yet"', async () => {
    renderQuotes(baseCanned());
    await screen.findByText('O-2026-0001');
    await userEvent.type(screen.getByRole('searchbox', { name: de.quotes.search }), 'zzz');
    expect(await screen.findByText('Keine Zeilen')).toBeInTheDocument();
    expect(screen.queryByText(de.quotes.empty)).not.toBeInTheDocument();
    // The heads stay, and there is one way back, beside the search.
    expect(screen.getAllByRole('columnheader').length).toBeGreaterThan(4);
    expect(screen.queryByRole('button', { name: de.quotes.filter.clear })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.quotes.filter.clearSearch }));
    expect(await screen.findByText('O-2026-0001')).toBeInTheDocument();
  });

  it('an accepted quote offers both convert targets', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ status: 'accepted' })]) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    expect(screen.getByRole('button', { name: de.quotes.action.convert_order })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: de.quotes.action.convert_invoice })).toBeInTheDocument();
  });

  it('an expired sent quote reads Abgelaufen and does not offer accept', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ status: 'sent', expired: true })]) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    expect(screen.getAllByText(de.quotes.status.expired).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: de.quotes.action.mark_accepted })).not.toBeInTheDocument();
  });

  it('Escape closes the drawer and returns focus to the row that opened it', async () => {
    renderQuotes(baseCanned());
    const trigger = await screen.findByRole('row', { name: /O-2026-0001/ });
    await userEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // Focus lands back on the row that opened it (DetailDrawer's focus trap), never on <body>.
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('does not leak the confirmation of one quote into another quote drawer', async () => {
    const canned: Canned = {
      ...baseCanned(),
      quotes_list: LIST([
        QUOTE({ id: 'q_1', number: null, status: 'draft' }),
        QUOTE({ id: 'q_2', number: 'O-2026-0002', status: 'sent' }),
      ]),
      quotes_send: ok({
        document: { id: 'q_1', status: 'sent', number: 'O-2026-0001' },
        transmitted: false,
        acceptUrl: '/quotes/accept?token=tok_abc',
      }),
    };
    renderQuotes(canned);
    // Mark the draft as sent; the confirmation appears in ITS drawer.
    await userEvent.click(await screen.findByRole('row', { name: 'Offertentwurf öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: de.quotes.action.send }));
    expect(await screen.findByText('O-2026-0001 als versendet markiert')).toBeInTheDocument();
    // Open the OTHER quote: its drawer must not carry the first quote's confirmation.
    await userEvent.click(screen.getByRole('row', { name: /O-2026-0002/ }));
    expect(screen.queryByText('O-2026-0001 als versendet markiert')).not.toBeInTheDocument();
  });
});

describe('Quotes, a quote whose positions are not read', () => {
  const sums = () => document.querySelectorAll('.quotes-sums > div');

  it('says so with a retry, shows no total and accepts nothing; after the retry it asks for the options', async () => {
    const asked: string[] = [];
    let reads = 0;
    renderQuotes({
      ...baseCanned(),
      quotes_get: () =>
        (reads += 1) === 1
          ? reject('store_busy', {}, 503)
          : ok({ document: { id: 'q_1' }, lines: [LINE(), LINE({ position: 2, description: 'Wartung', optional: true })], figures: { offeredGrossMinor: 150000, optionsTotalMinor: 150000 } }),
      quotes_accept: () => (asked.push('quotes_accept'), ok({ document: { id: 'q_1' } })),
    });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    const alert = await drawer.findByRole('alert');
    expect(sums()).toHaveLength(0);
    const accept = () => drawer.getByRole('button', { name: de.quotes.action.mark_accepted });
    expect(accept()).toBeDisabled();
    await userEvent.click(accept());
    expect(asked).toEqual([]);

    await userEvent.click(within(alert).getByRole('button'));
    expect(await drawer.findByText('Wartung')).toBeInTheDocument();
    expect(drawer.queryByRole('alert')).toBeNull();
    expect(sums().length).toBeGreaterThan(0);
    await userEvent.click(accept());
    expect(drawer.getByRole('group', { name: de.quotes.accept.pick })).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('an answer without positions counts as not read', async () => {
    renderQuotes({ ...baseCanned(), quotes_get: ok({ document: { id: 'q_1' } }) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    expect(await drawer.findByRole('alert')).toBeInTheDocument();
    expect(sums()).toHaveLength(0);
    expect(drawer.getByRole('button', { name: de.quotes.action.mark_accepted })).toBeDisabled();
  });

  it('an accepted quote converts nothing before its positions are read', async () => {
    renderQuotes({ ...baseCanned(), quotes_list: LIST([QUOTE({ status: 'accepted' })]), quotes_get: reject('store_busy', {}, 503) });
    await userEvent.click(await screen.findByText('O-2026-0001'));
    const drawer = within(screen.getByRole('dialog'));
    await drawer.findByRole('alert');
    for (const name of [de.quotes.action.convert_order, de.quotes.action.convert_invoice]) expect(drawer.getByRole('button', { name })).toBeDisabled();
  });

  it('while the read is in flight there is no total and no accept', async () => {
    const answers = fakeTransport(baseCanned());
    const transport = watchReads((action, input) => (action === 'quotes_get' ? neverSettles(action, input) : answers(action, input)));
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Quotes />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByText('O-2026-0001'));
    await transport.started('quotes_get');
    const drawer = within(screen.getByRole('dialog'));
    expect(drawer.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(sums()).toHaveLength(0);
    expect(drawer.getByRole('button', { name: de.quotes.action.mark_accepted })).toBeDisabled();
  });

  it('a late answer for another quote leaves the open one alone', async () => {
    let give: (r: RestResponse) => void = () => undefined;
    const late = new Promise<RestResponse>((resolve) => (give = resolve));
    const canned = { ...baseCanned(), quotes_list: LIST([QUOTE(), QUOTE({ id: 'q_2', number: 'O-2026-0002' })]) };
    const answers = fakeTransport(canned);
    const transport: Transport = (action, input) => (action === 'quotes_get' && input.quoteId === 'q_1' ? late : answers(action, input));
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Quotes />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByText('O-2026-0001'));
    await userEvent.click(screen.getByRole('row', { name: /O-2026-0002/ }));
    const drawer = within(screen.getByRole('dialog'));
    expect(await drawer.findByText('Beratung')).toBeInTheDocument();
    await act(async () => {
      give(ok({ document: { id: 'q_1' }, lines: [LINE({ description: 'Falsche Zeile' })], figures: {} }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(drawer.getByText('Beratung')).toBeInTheDocument();
    expect(drawer.getByRole('button', { name: de.quotes.action.mark_accepted })).toBeEnabled();
  });
});

describe('Quotes, the permission gate', () => {
  it('hides the create affordance without the write capability', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiWith(['read_sales']) });
    await screen.findByText('O-2026-0001');
    expect(screen.queryByRole('button', { name: de.quotes.action.create })).not.toBeInTheDocument();
  });
});

describe('Quotes, a new one half typed (D315 point 4)', () => {
  // The page frame opens a page only when the person is known (`PersonGate`).
  beforeEach(() => personIs('studio'));

  it('is there again after the page was left', async () => {
    const user = userEvent.setup();
    const canned = baseCanned();
    const open = async () => user.click(await screen.findByRole('button', { name: de.quotes.action.create }));
    const field = async () => within(await screen.findByRole('form', { name: de.quotes.action.create })).getByLabelText(de.quotes.field.intro);
    const first = renderQuotes(canned);
    await open();
    await user.type(await field(), 'Halb');
    first.unmount();
    renderQuotes(canned);
    await open();
    expect(await field()).toHaveValue('Halb');
    expect(screen.getByRole('button', { name: 'Eingaben verwerfen' })).toBeInTheDocument();
  });
});
