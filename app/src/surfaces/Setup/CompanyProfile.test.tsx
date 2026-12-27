/**
 * The faces of `/setup` that are not the profile: no company yet, and one more company (`?new=1`). The profile itself is
 * tested in `profile/ProfilePage.test.tsx`.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { recordedOk } from '../../lib/test-support';
import { CompanyProfile, legalFormFromName } from './CompanyProfile';
import fixture from './company-profile.fixture.json';
/** The engine's real `list_workspaces` shape; the root suite pins it against a live engine call. */
import workspacesFixture from './workspaces.fixture.json';

type Route = RestResponse | ((input: Record<string, unknown>) => RestResponse | Promise<RestResponse>);
const FULL_PROFILE: RestResponse = { status: 200, body: recordedOk({ ...fixture, changes: [] }) };

function makeClient(routes: Record<string, Route>): TillClient {
  return new TillClient(async (action, input) => {
    const route = routes[action] ?? (action === 'list_workspaces' ? { status: 200, body: recordedOk(workspacesFixture) } : undefined);
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  });
}

function renderSurface(client: TillClient, initialId: string | null, path = '/setup') {
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={initialId}>
          <MemoryRouter initialEntries={[path]}>
            <CompanyProfile />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** The profile with its read answered: the open line and its fields. */
const loadedProfile = () => screen.findByDisplayValue('Bahnhofstrasse');

describe('CompanyProfile: no company yet', () => {
  it('renders the empty create state when there is no workspace', async () => {
    const client = makeClient({});
    renderSurface(client, null);
    // Heading and the create call to action both come from i18n, not hardcoded copy.
    expect(screen.getByRole('heading', { level: 1, name: 'Arbeitsbereich einrichten' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' })).toBeInTheDocument();
    // The Arbeitsbereiche panel arrives async on this face; awaiting it keeps the update in act.
    expect(await screen.findByRole('region', { name: 'Arbeitsbereiche' })).toBeInTheDocument();
  });

  it('paints exactly one solid primary on the no-workspace branch', async () => {
    const { container } = renderSurface(makeClient({}), null);
    // The empty state discloses the form; the primary lives on the form, not on the invitation.
    expect(container.querySelectorAll('.btn--primary')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));
    const primaries = container.querySelectorAll('.btn--primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0]).toHaveTextContent('Arbeitsbereich erstellen');
  });

  it('the no-workspace face shows the panel when the engine knows workspaces', async () => {
    renderSurface(makeClient({}), null);
    const panel = (await screen.findByRole('region', { name: 'Arbeitsbereiche' })) as HTMLElement;
    expect(within(panel).getAllByRole('listitem')).toHaveLength(3);
    // None is active, so no row carries the chip.
    expect(within(panel).queryByText('Aktiv')).toBeNull();

    // Its footer discloses the SAME create form the call to action opens.
    await userEvent.click(within(panel).getByRole('button', { name: 'Neuer Arbeitsbereich' }));
    expect(screen.getByLabelText('Firmenname')).toBeInTheDocument();
  });

  it('the no-workspace face hides the panel while the engine lists none', async () => {
    // A NEGATIVE assertion needs its anchor more than a positive one does, and can borrow less from
    // the DOM: on this face the panel renders `null` both while `list_workspaces` is out and once it
    // has answered with an empty list, so "the region is absent" is true of both. Anchored on the
    // heading and a bare `act` flush this test passed with the read hung forever, which means it did
    // not distinguish "the engine listed none" from "the engine never answered": the two states it
    // exists to tell apart.
    //
    // `transport.started` is not enough either, because a hung read IS started. The signal has to be
    // the route ANSWERING, so the route is a spy: it fires only when a response is actually handed
    // back, and the `act` flush after it drains the component's `await` and its `setState`.
    const empty = { ...workspacesFixture, workspaces: [] };
    const answered = vi.fn((): RestResponse => ({ status: 200, body: recordedOk(empty) }));
    renderSurface(makeClient({ list_workspaces: answered }), null);
    await screen.findByRole('heading', { level: 1, name: 'Arbeitsbereich einrichten' });
    await waitFor(() => expect(answered).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Arbeitsbereiche' })).toBeNull();
  });

  it('has no axe violations', async () => {
    const { container } = renderSurface(makeClient({}), null);
    await screen.findAllByRole('listitem');
    expect(await axe(container)).toHaveNoViolations();
  });
});

it('the form a name states is preselected: GmbH or AG at its end, else Verein, Genossenschaft or Stiftung as its first word', () => {
  for (const [name, form] of [
    ['Muster GmbH', 'gmbh'], ['Musterbau-GmbH', 'gmbh'], ['Muster Immobilien-AG', 'ag'], ['Muster & Co.AG', 'ag'], ['Stiftung Muster AG', 'ag'], ['Verein-Software AG', 'ag'],
    ['Verein Musterchor', 'verein'], ['Genossenschaft Musterhof', 'genossenschaft'], ['Stiftung Musterwald', 'stiftung'],
    ['Turnverein Muster', 'einzelfirma'], ['Muster Genossenschaft', 'einzelfirma'], ['Software für Verein', 'einzelfirma'], ['Verein-Software Muster', 'einzelfirma'],
    ['Brandstiftung Escape Room', 'einzelfirma'], ['', 'einzelfirma'],
  ] as const) expect(legalFormFromName(name), name).toBe(form);
});

describe('CompanyProfile: create workspace', () => {
  it('creates a workspace and transitions to the profile', async () => {
    const client = makeClient({
      create_workspace: { status: 200, body: { ok: true, workspaceId: 'ws_new' } },
      get_company_profile: FULL_PROFILE,
    });
    renderSurface(client, null);

    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));
    await userEvent.type(screen.getByLabelText('Firmenname'), 'Neue Firma');
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));

    // Adopting the new company opens its profile; the list with its rows is what needs the read's answer.
    await loadedProfile();
    expect(screen.getByRole('heading', { level: 1, name: 'Firmenprofil' })).toBeInTheDocument();
  });

  it('F-09 (J1.5): the first books offer the legal form, defaulted from the name, and mint through create_workspace', async () => {
    const create = vi.fn(() => ({ status: 200, body: { ok: true, workspaceId: 'ws_new' } }) as RestResponse);
    const client = makeClient({ create_workspace: create, get_company_profile: FULL_PROFILE });
    renderSurface(client, null);
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));
    await userEvent.type(screen.getByLabelText('Firmenname'), 'Bergblick AG');
    // The suffix decides the default; the select stays on the form for the case it is wrong.
    expect(screen.getByLabelText('Rechtsform')).toHaveTextContent('Aktiengesellschaft (AG)');
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));
    await loadedProfile();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Bergblick AG', legalForm: 'ag' }));
  });

  it('F-09 (J1.5): /setup?new=1 is the new-mandate face: the create form, no profile of the current mandate, seated via onboard_client', async () => {
    const onboard = vi.fn(() => ({ status: 200, body: { ok: true, workspaceId: 'ws_mandate' } }) as RestResponse);
    const profileRead = vi.fn((_input: Record<string, unknown>) => FULL_PROFILE);
    const client = makeClient({ onboard_client: onboard, get_company_profile: profileRead });
    renderSurface(client, 'ws_test', '/setup?new=1');

    expect(await screen.findByRole('heading', { level: 1, name: 'Neuer Arbeitsbereich' })).toBeInTheDocument();
    // The current mandate's profile is NOT on this page: nothing typed here can edit it.
    expect(screen.queryByRole('table', { name: 'Profil' })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Muster Grafik')).not.toBeInTheDocument();
    expect(profileRead).not.toHaveBeenCalled();

    const name = screen.getByLabelText('Firmenname');
    expect(name).toHaveFocus();
    await userEvent.type(name, 'Alpenrose Treuhand-Mandat AG');
    await userEvent.click(screen.getByLabelText('Rechtsform'));
    await userEvent.click(screen.getByRole('option', { name: 'Aktiengesellschaft (AG)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));

    // A23 US-A23.2: a mandate beside existing books is onboard_client (workspace + chart + the caller
    // seated as accepted owner), never a bare create_workspace.
    await waitFor(() => expect(onboard).toHaveBeenCalledOnce());
    expect(onboard).toHaveBeenCalledWith(expect.objectContaining({ name: 'Alpenrose Treuhand-Mandat AG', legalForm: 'ag', baseCurrency: 'CHF', fiscalYearStart: '01-01' }));
    // The new books are adopted and opened: the profile loader now reads THE NEW workspace.
    await waitFor(() => expect(profileRead).toHaveBeenCalled());
    expect(profileRead.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ workspaceId: 'ws_mandate' }));
  });

  it('shows an inline invalid_name error and writes nothing', async () => {
    const create = vi.fn(() => ({ status: 422, body: { ok: false, error: 'invalid_name' } }) as RestResponse);
    const client = makeClient({ create_workspace: create });
    renderSurface(client, null);

    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Arbeitsbereich erstellen' }));

    expect(await screen.findByText('Bitte einen Firmennamen eingeben.')).toBeInTheDocument();
    expect(create).toHaveBeenCalledOnce();
  });
});
