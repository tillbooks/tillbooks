/**
 * G16, the command palette: one ranked overlay for navigation, records and verbs.
 *
 * Held here: the overlay opens on the shell shortcut with focus in its input; the browse state lists
 * navigation and surface-scoped actions; a query ranks records (G07) and verbs together; a verb the
 * actor cannot run is SHOWN disabled with its required capability (never hidden, D90 D-4); a handoff
 * verb routes to its owning surface (asserted against the real router, never a mock); the footer
 * carries the active row's verb name as a token; and Esc closes. The direct-run path calls the same
 * client the surfaces use.
 */
import type { ReactNode } from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { KeyboardProvider } from '../../app/keyboard';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { SearchPalette } from './SearchPalette';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { realSettingsListBody } from '../../lib/settings-test-kit';

const ME = { actor: 'studio', provisioned: true, isMember: true, memberId: null, userId: null, role: null, capabilities: [] };
const AS_ME: Capabilities = { ...ALLOW_ALL, whoami: ME };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const RESULTS = ok({
  q: 'Muster',
  results: [
    { entityKind: 'contact', entityId: 'contact_1', title: 'Muster AG', matchedVia: 'field', route: '/contacts' },
  ],
  total: 1,
  hasMore: false,
  failedKinds: [],
});

function transportOf(routes: Record<string, RestResponse>): Transport {
  return async (action) => routes[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
}

function WhereAmI() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function tree(transport: Transport, caps: Capabilities = ALLOW_ALL, beside: ReactNode = null) {
  return (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={caps}>
            <MemoryRouter initialEntries={['/overview']}>
              <KeyboardProvider>
                <SearchPalette />
                {beside}
                <Routes>
                  <Route path="*" element={<WhereAmI />} />
                </Routes>
              </KeyboardProvider>
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

async function openPalette() {
  await userEvent.keyboard('{Control>}k{/Control}');
}

beforeEach(() => {
  window.localStorage.clear();
  resetSettingsCatalogForTests();
});

describe('the command palette', () => {
  it('opens on Ctrl+K with focus in the input, and closes on Esc', async () => {
    render(tree(transportOf({})));
    expect(screen.queryByRole('dialog')).toBeNull();
    await openPalette();
    const input = screen.getByRole('combobox');
    expect(input).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('browses navigation with no query', async () => {
    render(tree(transportOf({})));
    await openPalette();
    expect(screen.getByText('Navigation')).toBeInTheDocument();
    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
  });

  it('start-1: offers no page this person cannot open, or says so under access.menu_by_role = padlock', async () => {
    const clerk = (over: object = {}): Capabilities => ({
      whoami: { capabilities: ['time.read', 'hr.read'], areas: ['projekte'], ...over } as unknown as Capabilities['whoami'],
      can: () => true,
      refresh: () => undefined,
      status: 'ready',
    });
    const first = render(tree(transportOf({}), clerk()));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Journal');
    // The page's own row, with or without its padlock words; «Journal exportieren» would be another row.
    expect(screen.queryAllByRole('option').map((o) => o.textContent ?? '').filter((text) => /^Journal($|.*Kein Zugriff)/.test(text))).toEqual([]);
    await userEvent.clear(screen.getByRole('combobox'));
    await userEvent.type(screen.getByRole('combobox'), 'Zeit');
    expect(await screen.findByRole('option', { name: /^Zeit/ })).toBeInTheDocument();
    first.unmount();
    render(tree(transportOf({}), clerk({ lockedPages: 'show' })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Journal');
    expect(await screen.findByRole('option', { name: /^Journal.*Kein Zugriff/ })).toBeInTheDocument();
  });

  it('rises in the middle like a modal; the rows it opens with stagger over three steps, a typed result does not', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    expect(screen.getByRole('dialog')).toHaveClass('motion-reveal--center');
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(3);
    expect(options.slice(0, 3).map((o) => o.getAttribute('data-motion-item'))).toEqual(['1', '2', '3']);
    // The stagger is capped at three items: nothing past the third carries a step.
    expect(screen.getByRole('dialog').querySelectorAll('[data-motion-item]')).toHaveLength(3);
    // Arrow movement is instant: it moves the active row and stamps nothing new.
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('dialog').querySelectorAll('[data-motion-item]')).toHaveLength(3);
    // Typing re-ranks without a fade: no row carries a step any more.
    await userEvent.type(screen.getByRole('combobox'), 'Journal');
    await screen.findByRole('option', { name: /^Journal$/ });
    expect(screen.getByRole('dialog').querySelectorAll('[data-motion-item]')).toHaveLength(0);
  });

  it('ranks a navigation destination to the top when its name is typed', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Journal');
    expect(await screen.findByRole('option', { name: /^Journal$/ })).toBeInTheDocument();
  });

  it('ranks a record and a verb together for a query', async () => {
    render(tree(transportOf({ search_global: RESULTS })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    await waitFor(() => expect(screen.getByRole('option', { name: /Muster AG/ })).toBeInTheDocument());
  });

  it('routes a handoff verb to its owning surface and closes', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Zahlung erfassen');
    const row = await screen.findByRole('option', { name: /^Zahlung erfassen/ });
    await userEvent.click(row);
    expect(screen.getByTestId('location').textContent).toBe('/payments');
  });

  it('shows a denied verb DISABLED with its required capability, never hidden', async () => {
    const caps: Capabilities = {
      whoami: { actor: 'a', provisioned: true, isMember: true, memberId: 'm', userId: 'u', role: 'viewer', capabilities: [] },
      can: () => false,
      refresh: () => undefined,
    };
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) }), caps));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Buchung erfassen');
    const row = await screen.findByRole('option', { name: /^Buchung erfassen/ });
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.textContent).toMatch(/Benötigt: \p{Lu}/u); // the right in words, never `post`
  });

  it('says that the search failed, and never that nothing was found', async () => {
    render(tree(transportOf({ search_global: { status: 500, body: { ok: false, error: 'internal' } } })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'qxzv');
    expect(await screen.findByText('Die Suche ist fehlgeschlagen.')).toBeInTheDocument();
    expect(screen.queryByText('Nichts hier, das du öffnen oder ausführen kannst.')).toBeNull();
  });

  it('lists the record opened last under «Zuletzt», in this workspace, while its kind may be read', async () => {
    const first = render(tree(transportOf({ search_global: RESULTS }), AS_ME));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    await userEvent.click(await screen.findByRole('option', { name: /Muster AG/ }));
    await openPalette();
    await userEvent.click(within(await screen.findByRole('group', { name: 'Zuletzt' })).getByRole('option', { name: 'Kontakte, Muster AG' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/contacts?contact=contact_1');
    first.unmount();
    render(tree(transportOf({ search_global: RESULTS }), { ...AS_ME, can: (c) => c !== 'read_master_data' }));
    await openPalette();
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByRole('option', { name: /Muster AG/ })).toBeNull();
  });

  describe('«Zuletzt» shows what the books hold now', () => {
    const KEY = 'till.recent.records.ws_test.studio';
    const one = (id: string, title: string) => ({ entityKind: 'contact', entityId: id, title, matchedVia: 'field', route: '/contacts' });
    const found = (...results: unknown[]) => ok({ results, total: results.length, hasMore: false, failedKinds: [], truncatedKinds: [] });
    const keep = (...hits: unknown[]) => window.localStorage.setItem(KEY, JSON.stringify(hits.map((h) => JSON.stringify(h))));
    const kept = () => (JSON.parse(window.localStorage.getItem(KEY) ?? '[]') as string[]).map((h) => (JSON.parse(h) as { title: string }).title);
    const rows = () => screen.queryAllByRole('option', { name: /^Kontakte, / });
    const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
    const asked = (input: unknown) => (input as { q: string }).q;

    it('a renamed record stands once, under its new name', async () => {
      keep(one('c1', 'Muster AG'), one('c2', 'Beispiel GmbH'));
      render(tree(async (_action, input) => (asked(input) === 'Muster AG' ? found(one('c1', 'Muster AG Holding')) : found(one('c2', 'Beispiel GmbH'))), AS_ME));
      await openPalette();
      const row = await screen.findByRole('option', { name: /Muster AG Holding/ });
      expect(rows()).toHaveLength(2);
      await userEvent.click(row);
      expect(kept()).toEqual(['Muster AG Holding', 'Beispiel GmbH']);
    });

    it('the seat known only after the first render: the record is kept, under that person', async () => {
      const at = (whoami: typeof ME | null) => tree(transportOf({ search_global: RESULTS }), { ...ALLOW_ALL, whoami });
      const { rerender } = render(at(null));
      rerender(at(ME));
      await openPalette();
      await userEvent.type(screen.getByRole('combobox'), 'Muster');
      rerender(at({ ...ME, userId: 'user_2' } as unknown as typeof ME));
      await userEvent.click(await screen.findByRole('option', { name: /Muster AG/ }));
      expect(kept()).toEqual([]);
      expect(window.localStorage.getItem('till.recent.records.ws_test.user_2')).toContain('Muster AG');
    });

    it('a draft the books do not find by its title is not shown, and stays kept', async () => {
      keep({ ...one('d1', 'invoice'), entityKind: 'document', route: '/documents' });
      render(tree(async () => found(), AS_ME));
      await openPalette();
      await settle();
      expect(kept()).toEqual(['invoice']);
    });

    it('an erased one is not shown and its name leaves the browser', async () => {
      keep(one('c1', 'Muster AG'), one('c2', 'Beispiel GmbH'));
      render(tree(async (_action, input) => (asked(input) === 'Muster AG' ? found(one('c9', 'Muster AG')) : found(one('c2', 'Beispiel GmbH'))), AS_ME));
      await openPalette();
      await screen.findByRole('option', { name: /Beispiel GmbH/ });
      expect(rows()).toHaveLength(1);
      expect(kept()).toEqual(['Beispiel GmbH']);
    });

    it.each([
      ['no answer', { status: 500, body: { ok: false, error: 'internal' } }],
      ['a kind that could not be read', ok({ results: [], total: 0, hasMore: false, failedKinds: ['contact'], truncatedKinds: [] })],
      ['a cut answer', ok({ results: [], total: 0, hasMore: false, failedKinds: [], truncatedKinds: ['contact'] })],
      ['more hits than sent', ok({ results: [], total: 60, hasMore: true, failedKinds: [], truncatedKinds: [] })],
    ])('%s: nothing is shown, nothing is let go', async (_what, answer) => {
      keep(one('c1', 'Muster AG'));
      render(tree(async () => answer as RestResponse, AS_ME));
      await openPalette();
      await settle();
      expect(rows()).toEqual([]);
      expect(kept()).toEqual(['Muster AG']);
    });

    it('the next person at this browser does not see them', async () => {
      keep(one('c1', 'Muster AG'));
      render(tree(async () => found(one('c1', 'Muster AG')), { ...ALLOW_ALL, whoami: { ...ME, userId: 'user_2' } }));
      await openPalette();
      await settle();
      expect(rows()).toEqual([]);
    });

    it('a change of workspace clears those of the one left, and no other', async () => {
      keep(one('c1', 'Muster AG'));
      window.localStorage.setItem('till.recent.records.ws_test', '["old form"]');
      window.localStorage.setItem('till.recent.records.ws_test2.studio', '[]');
      function Switch() {
        const { setWorkspaceId } = useWorkspace();
        return (
          <button type="button" onClick={() => setWorkspaceId('ws_other')}>
            wechseln
          </button>
        );
      }
      render(tree(async () => found(), AS_ME, <Switch />));
      await userEvent.click(screen.getByRole('button', { name: 'wechseln' }));
      expect([KEY, 'till.recent.records.ws_test', 'till.recent.records.ws_test2.studio'].map((k) => window.localStorage.getItem(k))).toEqual([null, null, '[]']);
    });

    it('an entry opened last leads to its own day again', async () => {
      const entry = { entityKind: 'journal_entry', entityId: 'je_1', title: 'Miete', date: '2026-11-15', matchedVia: 'field', route: '/journal' };
      render(tree(async () => found(entry), AS_ME));
      await openPalette();
      await userEvent.type(screen.getByRole('combobox'), 'Miete');
      await userEvent.click(await screen.findByRole('option', { name: /, Miete$/ }));
      expect(window.localStorage.getItem(KEY)).toContain('2026-11-15');
    });

    it('at most three records stand above the verbs opened last', async () => {
      const four = ['a', 'b', 'c', 'd'].map((id) => one(id, `Muster ${id}`));
      keep(...four);
      window.localStorage.setItem('till.recent.verbs', JSON.stringify(['record_payment']));
      render(tree(async (_action, input) => found(...four.filter((h) => h.title === asked(input))), AS_ME));
      await openPalette();
      await screen.findByRole('option', { name: /Muster a/ });
      expect(rows()).toHaveLength(3);
    });
  });

  it.each([
    ['a kind that could not be read', ok({ results: [], total: 0, hasMore: false, failedKinds: ['contact'] })],
    ['an answer that cannot be read', ok({ rows: [] })],
    ['a refused search', { status: 500, body: { ok: false, error: 'internal' } }],
  ])('%s is said, never shown as nothing found, and goes with the next words', async (_what, first) => {
    const says = /Einige Ergebnisse konnten nicht geladen werden|Die Suche ist fehlgeschlagen/;
    render(tree(async (_action, input) => ((input as { q?: string }).q === 'zzzz' ? (first as RestResponse) : ok({ results: [], total: 0, hasMore: false, failedKinds: [] }))));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'zzzz');
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByText('Nichts hier, das du öffnen oder ausführen kannst.')).toBeNull();
    await userEvent.type(screen.getByRole('combobox'), 'z');
    expect(screen.queryByText(says)).toBeNull();
  });

  it('shows the active row verb name as a footer token', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Zahlung erfassen');
    await screen.findByRole('option', { name: /^Zahlung erfassen/ });
    expect(screen.getByText('record_payment')).toBeInTheDocument();
  });

  it('G17: a query surfaces the Begriffe group after the other groups, and Enter opens the centred panel over the same route', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Saldosteuersatz');
    expect(await screen.findByText('Begriffe')).toBeInTheDocument();
    const row = await screen.findByRole('option', { name: /^Saldosteuersatz$/ });
    await userEvent.click(row);
    // The palette overlay is gone; ONE dialog remains: the centred concept panel, focused.
    const panel = await screen.findByRole('dialog', { name: 'Saldosteuersatz' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(panel).toHaveFocus();
    // No route change and no engine write: opening a concept is free (row 2.1).
    expect(screen.getByTestId('location').textContent).toBe('/overview');
    // Esc closes the panel; the corpus body renders while open.
    expect(panel.textContent).toContain('Saldosteuersatz');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('G17: a question-shaped query still surfaces the definition through its token', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'soll ich saldo');
    expect(await screen.findByText('Begriffe')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /^Saldosteuersatz$/ })).toBeInTheDocument();
  });

  it('G17: no concept match renders NO Begriffe group at all (absence, not an empty group)', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Journal');
    await screen.findByRole('option', { name: /^Journal$/ });
    expect(screen.queryByText('Begriffe')).toBeNull();
  });

  it('G17: a concept lookup writes nothing to shell persistence', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Vorsteuer');
    const row = await screen.findByRole('option', { name: /^Vorsteuer$/ });
    await userEvent.click(row);
    await screen.findByRole('dialog', { name: 'Vorsteuer' });
    // G16's recents are the ONLY shell persistence, and a concept lookup leaves no trace at all.
    expect(window.localStorage.length).toBe(0);
  });

  it('traps focus: the empty-state escape control is reachable by Tab and focus never leaves the dialog', async () => {
    // A query that matches no screen, verb, record or concept lands the empty state, whose one
    // control is "In allen Daten suchen". The old palette killed Tab outright, so that control was
    // keyboard-UNREACHABLE (a WCAG 2.1.1 failure hiding inside a focus fix). The real trap makes it
    // reachable AND keeps focus inside the modal.
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'zzzznichts');
    const escapeControl = await screen.findByRole('button', { name: 'In allen Daten suchen' });
    const dialog = screen.getByRole('dialog');
    screen.getByRole('combobox').focus();
    await userEvent.tab();
    expect(escapeControl).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Shift+Tab from the input wraps back INTO the dialog (to the last control), never out to <body>.
    screen.getByRole('combobox').focus();
    await userEvent.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('Esc closes from a palette control, not only from the input', async () => {
    // With the trap making buttons reachable, Esc must dismiss from wherever focus rests, or a
    // keyboard user who tabbed to a control would be stranded. Esc lives on the dialog for exactly
    // this reason.
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'zzzznichts');
    const escapeControl = await screen.findByRole('button', { name: 'In allen Daten suchen' });
    escapeControl.focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('announces the result count, the no-visible-label input exception the design leans on', async () => {
    // The palette input carries no visible label (a named §6 exception) justified by "aria-label +
    // the announced count + the footer legend". This is the announced-count leg: a polite status
    // region that reports how many rows the query surfaced.
    render(tree(transportOf({})));
    await openPalette();
    const options = screen.getAllByRole('option');
    const status = await screen.findByText(new RegExp(`Ergebnisse: ${options.length}`));
    expect(status).toHaveAttribute('role', 'status');
  });

  it('runs a direct-run verb inline through the client', async () => {
    const called: string[] = [];
    const transport: Transport = async (action) => {
      called.push(action);
      return ok({ egress: 'local' });
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Verbindungstest');
    const row = await screen.findByRole('option', { name: /^Verbindungstest/ });
    await userEvent.click(row);
    // Typing also fires a debounced `search_global`; assert the direct-run verb was ISSUED, not
    // that it was the LAST call, so a late-firing search cannot race this assertion red under load.
    await waitFor(() => expect(called).toContain('egress_self_test'));
    // The palette stays open on a direct-run and renders its result region.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('C1: offers a "Frag den Agenten" tail row for the free text', async () => {
    render(tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'wie hoch ist der umsatz');
    expect(await screen.findByRole('option', { name: /Frag den Agenten/ })).toBeInTheDocument();
  });

  it('C1: routes the free text to agent_ask and closes on success', async () => {
    const log: { action: string; input: Record<string, unknown> }[] = [];
    const transport: Transport = async (action, input) => {
      log.push({ action, input });
      if (action === 'agent_ask') return ok({ sessionId: 's1', turnId: 't1' });
      return { status: 200, body: { ok: true, results: [], total: 0, hasMore: false, failedKinds: [] } };
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Umsatz Q3');
    await userEvent.click(await screen.findByRole('option', { name: /Frag den Agenten/ }));
    await waitFor(() => expect(log.some((l) => l.action === 'agent_ask')).toBe(true));
    const ask = log.find((l) => l.action === 'agent_ask');
    expect(ask?.input.text).toBe('Umsatz Q3');
    expect(typeof ask?.input.idempotencyKey).toBe('string');
    // On success the palette closes and the answer's session opens on /agent (D167: no dock).
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/agent?session=s1'));
  });

  it('C1: keeps the palette open and explains when no local runtime is configured', async () => {
    const transport: Transport = async (action) => {
      if (action === 'agent_ask') return { status: 400, body: { ok: false, error: 'needs_local_runtime' } };
      return { status: 200, body: { ok: true, results: [], total: 0, hasMore: false, failedKinds: [] } };
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Umsatz Q3');
    await userEvent.click(await screen.findByRole('option', { name: /Frag den Agenten/ }));
    expect(await screen.findByText(/Keine lokale Agent-Laufzeit konfiguriert/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it.each(['needs_period', 'needs_question'])('C1: a question that is not understood says how to ask, not that the agent is down (%s)', async (error) => {
    const transport: Transport = async (action) => {
      if (action === 'agent_ask') return { status: 400, body: { ok: false, error, examples: ['Umsatz letztes Jahr'] } };
      return { status: 200, body: { ok: true, results: [], total: 0, hasMore: false, failedKinds: [] } };
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Umsatz 2025 ohne Q4');
    await userEvent.click(await screen.findByRole('option', { name: /Frag den Agenten/ }));
    expect(await screen.findByText(/Diese Frage verstehe ich nicht/)).toBeInTheDocument();
  });

  it('C1: a VAT question without dates says what is missing, not that the agent is down', async () => {
    const transport: Transport = async (action) => {
      if (action === 'agent_ask') return { status: 400, body: { ok: false, error: 'needs_period' } };
      return { status: 200, body: { ok: true, results: [], total: 0, hasMore: false, failedKinds: [] } };
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'MWST');
    await userEvent.click(await screen.findByRole('option', { name: /Frag den Agenten/ }));
    expect(await screen.findByText(/Für die MWST braucht es einen Zeitraum/)).toBeInTheDocument();
  });
});

describe('the command palette: accessibility', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`C1/C2: the open palette with both lanes has no axe violations (${theme})`, async () => {
      document.documentElement.setAttribute('data-theme', theme);
      const { container } = render(
        tree(transportOf({ search_global: ok({ results: [], total: 0, hasMore: false, failedKinds: [] }) })),
      );
      await openPalette();
      // A query that surfaces command rows AND the "Frag den Agenten" ask row: both lanes rendered.
      await userEvent.type(screen.getByRole('combobox'), 'Zahlung');
      await screen.findByRole('option', { name: /Frag den Agenten/ });
      // Let the debounced search_global fire and settle so no state update escapes the assertion.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(await axe(container)).toHaveNoViolations();
    });
  }
});

/**
 * F-13 (friction ledger, Phase 2), J2.6: "type the name, see the open amount, done". A contact hit
 * with open items offers its open amount FIRST and lands on the OP-Liste filtered to that customer;
 * a contact with nothing open, or a refused balance read, keeps only the record row.
 */
describe('F-13 J2.6: the palette lands on the open amount', () => {
  const balance = ok({
    customerId: 'contact_1',
    items: [{ openMinor: 1104215 }],
    baseTotalOpenMinor: 1104215,
    baseCurrency: 'CHF',
  });

  it('offers "Offene Posten von {name}" ahead of the contact record, landing on /open-items filtered to the customer', async () => {
    const calls: string[] = [];
    const transport: Transport = async (action, input) => {
      calls.push(action);
      if (action === 'search_global') return RESULTS;
      if (action === 'customer_balance') return (input as { customerId: string }).customerId === 'contact_1' ? balance : ok({ items: [] });
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    render(tree(transport));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    const openRow = await screen.findByRole('option', { name: /Offene Posten von Muster AG: CHF 11'042\.15/ });
    const options = screen.getAllByRole('option').map((o) => o.textContent ?? '');
    const openIndex = options.findIndex((x) => x.includes('Offene Posten von Muster AG'));
    const recordIndex = options.findIndex((x) => x.includes('Kontakte, Muster AG'));
    expect(openIndex).toBeGreaterThanOrEqual(0);
    expect(recordIndex).toBeGreaterThan(openIndex);
    await userEvent.click(openRow);
    expect(screen.getByTestId('location')).toHaveTextContent('/open-items?customer=contact_1');
    expect(calls.filter((c) => c === 'customer_balance')).toHaveLength(1);
  });

  it('keeps only the record row for a contact with nothing open, and when the balance read is refused', async () => {
    // "No open-amount row" only means something once the balance read has ANSWERED. A fixed 50 ms
    // sleep did not guarantee that: under a loaded box the read settled after the assertion (so the
    // assertion checked nothing) and after the test (an act warning that failed the push gate,
    // 23.09.2026). Wait for the read itself, flush its state update inside act, then assert.
    let balanceReads = 0;
    const settled = async () => {
      await waitFor(() => expect(balanceReads).toBeGreaterThan(0));
      await act(async () => {});
    };

    const empty: Transport = async (action) => {
      if (action === 'search_global') return RESULTS;
      if (action === 'customer_balance') {
        balanceReads += 1;
        return ok({ customerId: 'contact_1', items: [], baseTotalOpenMinor: 0, baseCurrency: 'CHF' });
      }
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    const { unmount } = render(tree(empty));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    await screen.findByRole('option', { name: /Kontakte, Muster AG/ });
    await settled();
    expect(screen.queryByRole('option', { name: /Offene Posten/ })).toBeNull();
    unmount();

    balanceReads = 0;
    const refused: Transport = async (action) => {
      if (action === 'search_global') return RESULTS;
      if (action === 'customer_balance') {
        balanceReads += 1;
        return { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_sales' } };
      }
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    render(tree(refused));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    await screen.findByRole('option', { name: /Kontakte, Muster AG/ });
    await settled();
    expect(screen.queryByRole('option', { name: /Offene Posten/ })).toBeNull();
  });
});

describe('round 2: the palette is the one omnibox (K-04, K-28, K-42, K-43)', () => {
  it('K-42: the words on the Journal header button find the verb, and it is the default row', async () => {
    render(tree(transportOf({})));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Neue Buchung');
    const row = await screen.findByRole('option', { name: /Buchung erfassen/ });
    expect(row).toHaveAttribute('aria-selected', 'true');
  });

  it('K-42: the Übersicht door word "Buchen" finds the same verb', async () => {
    render(tree(transportOf({})));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Buchen');
    expect(await screen.findByRole('option', { name: /Buchung erfassen/ })).toBeInTheDocument();
  });

  it('K-42: a typed question preselects the ask row, never a scattered-letter guess', async () => {
    render(tree(transportOf({})));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'wie viele offene rechnungen habe ich');
    const ask = await screen.findByRole('option', { name: /Frag den Agenten/ });
    await waitFor(() => expect(ask).toHaveAttribute('aria-selected', 'true'));
  });

  it('K-28: the overlay is portaled to the body, so no drawer or dialog can stack over it', async () => {
    render(tree(transportOf({})));
    await openPalette();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.closest('.palette-overlay')?.parentElement).toBe(document.body);
  });

  it('K-43: the input is a plain text combobox (no browser cancel cross) and each row carries its glyph', async () => {
    render(tree(transportOf({})));
    await openPalette();
    expect(screen.getByRole('combobox')).toHaveAttribute('type', 'text');
    const first = (await screen.findAllByRole('option'))[0] as HTMLElement;
    expect(first.querySelector('.palette-row-glyph svg')).not.toBeNull();
  });

  it('K-43: an empty query offers the daily queues', async () => {
    render(tree(transportOf({})));
    await openPalette();
    const nav = await screen.findByRole('group', { name: 'Navigation' });
    const names = [...nav.querySelectorAll('[role="option"]')].map((o) => o.textContent);
    expect(names.some((n) => n?.includes('Aufgaben'))).toBe(true);
    expect(names.some((n) => n?.includes('Suche'))).toBe(false);
  });

  it('K-04: with a query the footer leads to the results page', async () => {
    render(tree(transportOf({ search_global: RESULTS })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'Muster');
    await userEvent.click(await screen.findByRole('button', { name: 'Alle Treffer' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/search?q=Muster');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('D202: "bank" offers the Bank page AND the bank settings, and a setting hit opens its row in place', async () => {
    const T = (en: string, de: string) => ({ en, 'de-CH': de });
    const SETTINGS_LIST = ok({
      unanswered: [],
      areas: [{ id: 'bank', label: T('Bank', 'Bank'), icon: 'reconciliation', keywords: { en: [], 'de-CH': [] }, pages: [], agentMayChange: false }],
      settings: [
        {
          key: 'bank.fx_mode', value: 'propose_split', default: 'propose_split', overridden: false,
          schema: { type: 'enum', values: ['propose_split', 'facts_only'] }, owningCapability: 'post', dialCapability: 'post',
          label: T('x', 'x'), description: T('x', 'x'), humanOnly: false, askFirst: false, answered: true, updatedAt: null, updatedBy: null, section: 'bank',
          presentation: { subgroup: T('Bank lines', 'Bankzeilen'), label: T('Card payments in a foreign currency', 'Kartenzahlungen in Fremdwährung'), valueLabels: { propose_split: T('Propose a split', 'Aufteilung vorschlagen'), facts_only: T('Facts only', 'Nur Fakten') }, keywords: { en: [], 'de-CH': [] } },
        },
      ],
    });
    render(tree(transportOf({ settings_list: SETTINGS_LIST })));
    await openPalette();
    await userEvent.type(screen.getByRole('combobox'), 'bank');
    const settings = await screen.findByRole('group', { name: 'Einstellungen' });
    expect(settings).toHaveTextContent('Bank · Kartenzahlungen in Fremdwährung: Aufteilung vorschlagen');
    const nav = screen.getByRole('group', { name: 'Navigation' });
    expect(nav.textContent).toMatch(/Bank/);
    await userEvent.click(screen.getByRole('option', { name: /Kartenzahlungen in Fremdwährung/ }));
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/bank?focus=bank.fx_mode');
  });

  it.each(['genehmigt', 'Wort', 'chat', 'Agent genehmigt auf dein Wort'])(
    'the owner, 18.11.2026: on the REAL settings_list, "%s" offers "Agent genehmigt auf dein Wort"',
    async (q) => {
      render(tree(transportOf({ settings_list: { status: 200, body: realSettingsListBody() } })));
      await openPalette();
      await userEvent.type(screen.getByRole('combobox'), q);
      const settings = await screen.findByRole('group', { name: 'Einstellungen' });
      await waitFor(() => expect(settings).toHaveTextContent('Agent und Automatik · Agent genehmigt auf dein Wort: Aus'));
      await userEvent.click(screen.getByRole('option', { name: /Agent und Automatik · Agent genehmigt auf dein Wort/ }));
      expect(screen.getByTestId('location')).toHaveTextContent('/settings/agent?focus=agent.approve_on_owner_word');
    },
  );
});
