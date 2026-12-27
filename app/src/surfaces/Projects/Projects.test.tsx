/**
 * The Projekte surface (B00 §8): the five canonical states, the nested list, the detail panel with
 * its Budget vs. Ist figures and phases, the draft-only Löschen affordance, and the status menu
 * driving `project_set_status`. The transport is canned per action, so every assertion is about
 * what the surface sends and renders, not about the engine.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { Link, MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { neverSettles, watchReads } from '../../test-transport';
import Projects from './index';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

const CONTACTS = [
  { id: 'c1', name: 'Muster AG' },
  { id: 'c2', name: 'Beispiel GmbH' },
];

const DRAFT = {
  id: 'p1',
  code: 'P-0001',
  name: 'Website Relaunch',
  contactId: 'c1',
  status: 'draft',
  currency: 'CHF',
  budgetMinor: 500000,
  budgetHours: 80,
  budgetBaseMinor: null,
  fxRate: null,
  startsOn: '2026-08-01',
  endsOn: '2026-12-31',
  parentId: null,
};

const ACTIVE = {
  id: 'p2',
  code: 'P-0002',
  name: 'Umbau Büro',
  contactId: 'c2',
  status: 'active',
  currency: 'CHF',
  budgetMinor: 1200000,
  budgetHours: 0,
  budgetBaseMinor: null,
  fxRate: null,
  startsOn: null,
  endsOn: null,
  parentId: null,
};

const CHILD = {
  id: 'p3',
  code: 'P-0003',
  name: 'Etappe Erdgeschoss',
  contactId: 'c2',
  status: 'active',
  currency: 'CHF',
  budgetMinor: 0,
  budgetHours: 0,
  budgetBaseMinor: null,
  fxRate: null,
  startsOn: null,
  endsOn: null,
  parentId: 'p2',
};

const PHASES = [
  {
    id: 'ph1',
    projectId: 'p2',
    name: 'Konzept',
    sort: 1,
    budgetMinor: 300000,
    budgetHours: 0,
    milestoneOn: '2026-09-30',
    doneAt: null,
  },
  {
    id: 'ph2',
    projectId: 'p2',
    name: 'Rohbau',
    sort: 2,
    budgetMinor: 400000,
    budgetHours: 0,
    milestoneOn: null,
    doneAt: '2026-10-02',
  },
];

const STANDING = {
  budgetMinor: 1200000,
  budgetHours: 0,
  actualCostMinor: 0,
  actualHours: 0,
  remainingMinor: 1200000,
  remainingHours: 0,
  overBudget: false,
  currency: 'CHF',
  phases: [],
};

const happyCanned = (): Canned => ({
  project_list: ok({ projects: [DRAFT, ACTIVE, CHILD] }),
  list_contacts: ok({ contacts: CONTACTS }),
  get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }),
  project_get: (input) =>
    ok({
      project:
        input.projectId === 'p2' ? { ...ACTIVE, phases: PHASES } : { ...DRAFT, phases: [] },
    }),
  project_budget_actual: ok(STANDING),
  // B03: the costing layer the surface now mounts (the Marge column and the Projekterfolg panel).
  costing_pl_list: ok({
    currency: 'CHF',
    projects: [
      { projectId: 'p1', code: 'P-0001', name: 'Website Relaunch', status: 'draft', marginMinor: 250000 },
      { projectId: 'p2', code: 'P-0002', name: 'Umbau Büro', status: 'active', marginMinor: -40000 },
    ],
  }),
  costing_project_pl: ok({
    currency: 'CHF',
    basis: 'bill',
    basisDegraded: false,
    revenueMinor: 900000,
    costMinor: 650000,
    costBreakdown: { timeMinor: 650000, expensesMinor: 0, purchasesMinor: 0, accruedPurchasesMinor: 0 },
    committedMinor: 0,
    marginMinor: 250000,
    marginBp: 2778,
    timeMinutes: 2600,
    unattributableComponents: ['expenses', 'purchases', 'accrued_purchases', 'committed'],
  }),
  costing_budget_vs_actual: ok({
    budgeted: true,
    currency: 'CHF',
    budgetMinor: 1200000,
    budgetHours: 0,
    costToDateMinor: 650000,
    hoursToDate: 43.33,
    remainingMinor: 550000,
    consumedBp: 5417,
    overBudget: false,
  }),
  costing_drilldown: ok({ rows: [], totalMinor: 0, nextCursor: null }),
});

function renderProjects(canned: Canned | Transport, workspaceId: string | null = 'ws_test', path = '/projects') {
  const transport = typeof canned === 'function' ? canned : fakeTransport(canned);
  const client = new TillClient(transport);
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter initialEntries={[path]}>
            <Projects />
            <Link to={`/projects?project=${DRAFT.id as string}`}>Treffer</Link>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** Pick A opens on the Aktiv tab; these suites read every status, so they switch to Alle first. */
async function showAll() {
  await userEvent.setup().click(await screen.findByRole('tab', { name: /^Alle/ }));
}

describe('Projects: the five states', () => {
  it('no workspace: names the surface and asks for a Mandant', () => {
    renderProjects(happyCanned(), null);
    expect(screen.getByRole('heading', { name: 'Projekte' })).toBeInTheDocument();
    expect(screen.getByText(/Wähle zuerst einen Mandanten/)).toBeInTheDocument();
  });

  it('loading: the skeleton is a load in progress, not a default', async () => {
    const transport = watchReads(neverSettles);
    renderProjects(transport);
    await transport.started('project_list');
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('permission denied: the padlock panel, never a raw code', async () => {
    renderProjects({ ...happyCanned(), project_list: reject('permission_denied', 403) });
    await waitFor(() => expect(screen.getByText('Kein Zugriff')).toBeInTheDocument());
  });

  it('error: the banner with retry, the mapped sentence and never the raw code', async () => {
    renderProjects({ ...happyCanned(), project_list: reject('project_not_found', 422) });
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByText('Dieses Projekt gibt es nicht mehr.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('empty: the CTA and the hint', async () => {
    renderProjects({ ...happyCanned(), project_list: ok({ projects: [] }) });
    await waitFor(() => expect(screen.getByText('Noch keine Projekte.')).toBeInTheDocument());
    // The CTA inside the empty state plus the header button.
    expect(screen.getAllByRole('button', { name: 'Neues Projekt' }).length).toBeGreaterThan(0);
  });
});

describe('Projects: the list', () => {
  it('renders code, name, contact, glyph+label status, and money through formatMoney', async () => {
    renderProjects(happyCanned());
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    // The data rows are the DataTable body rows (the header row carries no data-table-row class).
    const rows = within(list).getAllByRole('row').filter((r) => r.classList.contains('data-table-row'));
    expect(rows).toHaveLength(3);
    const draftRow = within(list).getByRole('row', { name: /^P-0001/ });
    expect(within(draftRow).getByText('P-0001')).toBeInTheDocument();
    expect(within(draftRow).getByText('Website Relaunch')).toBeInTheDocument();
    expect(within(draftRow).getByText('Muster AG')).toBeInTheDocument();
    expect(within(draftRow).getByText('Entwurf')).toBeInTheDocument();
    // Pick A: the Budget column is the use bar (costing_pl_list); the budget amount sits in the opened row.
    expect(within(draftRow).getByText('Nach Aufwand')).toBeInTheDocument();
    // The child renders nested under its parent, marked as such by class.
    const childRow = within(list).getByRole('row', { name: /Etappe Erdgeschoss/ });
    expect(childRow.className).toContain('projects-row--child');
  });

  it('sorts by margin with a sub-project staying under its parent, and filters by status', async () => {
    const user = userEvent.setup();
    renderProjects(happyCanned());
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    const codes = () => within(list).getAllByRole('row').filter((r) => r.classList.contains('data-table-row')).map((r) => r.querySelector('.projects-code')?.textContent);
    const before = codes();
    await user.click(screen.getByRole('button', { name: /^Marge/ }));
    const after = codes();
    expect(after).toHaveLength(3);
    expect(after).not.toEqual(before);
    const parent = [DRAFT, ACTIVE].find((p) => p.id === CHILD.parentId);
    expect(after[after.indexOf(parent?.code) + 1]).toBe(CHILD.code);
    await user.click(screen.getByRole('button', { name: 'Filter Status' }));
    await user.click(screen.getByRole('checkbox', { name: /Entwurf/ }));
    expect(codes()).toEqual(['P-0001']);
  });

  it('has no basic accessibility violations', async () => {
    const { container } = renderProjects(happyCanned());
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });
    expect(await axe(container)).toHaveNoViolations();
  });

  it('offers Löschen only on a draft row', async () => {
    const user = userEvent.setup();
    renderProjects(happyCanned());
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    const draftRow = within(list).getByRole('row', { name: /Website Relaunch/ });
    const activeRow = within(list).getByRole('row', { name: /Umbau Büro/ });

    await user.click(within(draftRow).getByRole('button', { name: /Aktionen für Website Relaunch/ }));
    expect(await screen.findByRole('menuitem', { name: 'Löschen' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(within(activeRow).getByRole('button', { name: /Aktionen für Umbau Büro/ }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Löschen' })).not.toBeInTheDocument();
  });

  it('deletes a draft behind a confirm, with the verb called once', async () => {
    const del = vi.fn<CannedHandler>(() => ok({ projectId: 'p1', deleted: true }));
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), project_delete: del });
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    const draftRow = within(list).getByRole('row', { name: /Website Relaunch/ });
    await user.click(within(draftRow).getByRole('button', { name: /Aktionen für Website Relaunch/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Löschen' }));
    await user.click(await screen.findByRole('button', { name: 'Löschen' }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del.mock.calls[0][0].projectId).toBe('p1');
  });
});

describe('Projects: the detail panel', () => {
  it('shows Budget vs. Ist and the phases with their milestone state', async () => {
    const user = userEvent.setup();
    renderProjects(happyCanned());
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0002/ }));

    expect(await screen.findByRole('heading', { name: 'Budget' })).toBeInTheDocument();
    // The figure appears on the row, as the budget AND as the untouched remaining (actuals are 0).
    expect(screen.getAllByText("CHF 12'000.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Konzept')).toBeInTheDocument();
    expect(screen.getByText(/Erledigt am 02\.10\.2026/)).toBeInTheDocument();
    // The undone phase offers the Erledigt control; the done one does not.
    expect(screen.getByRole('button', { name: 'Phase Konzept als erledigt markieren' })).toBeInTheDocument();
  });

  it('drives the status machine from the header and reports a rejection honestly', async () => {
    const setStatus = vi.fn<CannedHandler>((input) =>
      input.status === 'closed' ? reject('project_has_open_time') : ok({ project: { ...ACTIVE, status: input.status } }),
    );
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), project_set_status: setStatus });
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0002/ }));

    await user.click(await screen.findByRole('button', { name: 'Abschliessen' }));
    await waitFor(() => expect(setStatus).toHaveBeenCalledTimes(1));
    expect(setStatus.mock.calls[0][0]).toMatchObject({ projectId: 'p2', status: 'closed' });
    // The close-guard refusal renders as the mapped sentence, never the raw code.
    expect(await screen.findByText('Projekt hat offene Zeiteinträge.')).toBeInTheDocument();
  });

  it('says what a closing leaves to bill', async () => {
    const user = userEvent.setup();
    renderProjects({
      ...happyCanned(),
      project_set_status: (input) =>
        ok({ project: { ...ACTIVE, status: input.status }, stillToBill: { entryCount: 2, minutes: 120, openExpenses: 1, totals: [{ currency: 'CHF', totalRappen: 30000 }] } }),
    });
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0002/ }));
    await user.click(await screen.findByRole('button', { name: 'Abschliessen' }));
    const said = await screen.findByText(/Noch nicht verrechnet: 2:00 h, CHF 300\.00, 1 Spesen/);
    expect(said.closest('a')).toHaveAttribute('href', '/time?tab=bill');
  });

  it('adds a phase and surfaces the envelope warning without blocking', async () => {
    const addPhase = vi.fn<CannedHandler>(() =>
      ok({ phase: { ...PHASES[0], id: 'ph9', name: 'Nachtrag' }, warnings: ['phase_budgets_exceed_project'] }),
    );
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), project_phase_add: addPhase });
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0002/ }));

    await user.click(await screen.findByRole('button', { name: 'Phase hinzufügen' }));
    await user.type(screen.getByLabelText('Phase'), 'Nachtrag');
    await user.type(screen.getByLabelText('Budget'), '9000.00');
    await user.click(screen.getByRole('button', { name: 'Speichern' }));

    await waitFor(() => expect(addPhase).toHaveBeenCalledTimes(1));
    expect(addPhase.mock.calls[0][0]).toMatchObject({ projectId: 'p2', name: 'Nachtrag', budgetMinor: 900000 });
    expect(await screen.findByText('Phasenbudgets übersteigen das Projektbudget.')).toBeInTheDocument();
  });
});

describe('Projects: the project opens under its row (pick A, UI pass 25.11.2026)', () => {
  it('shows nothing beside the list on first paint, and opens the picked project below its row', async () => {
    const user = userEvent.setup();
    renderProjects(happyCanned());
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const row = within(list).getByRole('row', { name: /^P-0002/ });
    await user.click(row);
    // The detail is in the table, under the row, never a drawer over the list.
    expect(await within(list).findByRole('heading', { name: 'Budget' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
describe('Projects: the editor is a real modal (D46 UX pass)', () => {
  it('traps and returns focus: Escape closes and lands focus back on the opener', async () => {
    const user = userEvent.setup();
    renderProjects(happyCanned());
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });

    const opener = screen.getByRole('button', { name: 'Neues Projekt' });
    await user.click(opener);
    const dialog = await screen.findByRole('dialog');
    // Focus lands inside the trap (the first field), never stranded on the body behind the scrim.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Focus returns to the control that opened the editor.
    expect(document.activeElement).toBe(opener);
  });

  it('deep-links out of the empty contact picker instead of stranding a disabled form', async () => {
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), list_contacts: ok({ contacts: [] }) });
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });

    await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
    const dialog = await screen.findByRole('dialog');
    const link = within(dialog).getByRole('link', { name: 'Kontakt anlegen' });
    expect(link).toHaveAttribute('href', '/contacts');
  });
});

describe('Projects: the editor', () => {
  it('creates a project with integer Rappen from the decimal input', async () => {
    const create = vi.fn<CannedHandler>(() => ok({ project: { ...DRAFT, id: 'p9' } }));
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), project_create: create });
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });

    await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Messeauftritt');
    await user.click(within(dialog).getByLabelText('Kunde'));
    await user.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'c2')!);
    await user.type(within(dialog).getByLabelText(/^Budget \(CHF\)/), "12'500.50");
    await user.click(within(dialog).getByRole('button', { name: 'Speichern' }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][0]).toMatchObject({
      name: 'Messeauftritt',
      contactId: 'c2',
      budgetMinor: 1250050,
      currency: 'CHF',
    });
    expect(typeof create.mock.calls[0][0].idempotencyKey).toBe('string');
  });

  it('maps code_taken to the inline sentence', async () => {
    const user = userEvent.setup();
    renderProjects({ ...happyCanned(), project_create: reject('code_taken') });
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Doppelt');
    await user.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByText('Projektcode bereits vergeben.')).toBeInTheDocument();
  });

  it('a create saved whole before the book moved on to a newer TILL says so, never "not changed" (critic R4 follow-up)', async () => {
    const user = userEvent.setup();
    renderProjects({
      ...happyCanned(),
      project_create: {
        status: 422,
        body: {
          ok: false, error: 'schema_newer_than_runtime', bookGeneration: 8, buildGeneration: 7, path: '/x/book.db',
          partial: true, completed: true,
        },
      },
    });
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Gespeichert');
    await user.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Diese Aktion ist gespeichert.');
    expect(alert).toHaveTextContent('Wiederhole die Aktion nicht, sonst entsteht sie doppelt.');
    expect(alert).not.toHaveTextContent(/nicht verändert|schema_newer_than_runtime/);
  });

  it('a half-typed project is there again after the page was left, with the customer it showed, and is gone once saved (D315)', async () => {
    const create = vi.fn<CannedHandler>(() => ok({ project: { ...DRAFT, id: 'p9' } }));
    const user = userEvent.setup();
    const open = async (contacts?: RestResponse) => {
      const page = renderProjects({ ...happyCanned(), project_create: create, ...(contacts === undefined ? {} : { list_contacts: contacts }) });
      await showAll();
      await screen.findByRole('table', { name: 'Projektliste' });
      await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
      return { page, dialog: await screen.findByRole('dialog') };
    };
    let form = await open();
    const customer = () => within(form.dialog).getByLabelText('Kunde').textContent;
    const shown = customer();
    await user.type(within(form.dialog).getByLabelText('Name'), 'Messe');
    form.page.unmount();
    form = await open();
    expect(within(form.dialog).getByLabelText('Name')).toHaveValue('Messe');
    expect(customer()).toBe(shown);
    await user.click(within(form.dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    form.page.unmount();
    form = await open();
    expect(within(form.dialog).getByLabelText('Name')).toHaveValue('');
  });

  it('the billing method of a half-typed project shows and goes out, also when its group is hidden by now (D315)', async () => {
    const create = vi.fn<CannedHandler>(() => ok({ project: { ...DRAFT, id: 'p9' } }));
    const user = userEvent.setup();
    const open = async (hiddenBy: string | null) => {
      const groups = ['basics', 'billing', 'budget', 'dates'].map((key) => ({ key, hiddenBy: key === 'billing' ? hiddenBy : null }));
      const page = renderProjects({ ...happyCanned(), project_create: create, forms_get: ok({ form: { groups } }) });
      await showAll();
      await screen.findByRole('table', { name: 'Projektliste' });
      await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
      return { page, dialog: await screen.findByRole('dialog') };
    };
    let form = await open(null);
    await user.type(within(form.dialog).getByLabelText('Name'), 'Messe');
    await user.click(within(form.dialog).getByRole('combobox', { name: 'Verrechnung' }));
    await user.click(await screen.findByRole('option', { name: 'Pauschal' }));
    form.page.unmount();
    form = await open('workspace');
    expect(within(form.dialog).getByRole('combobox', { name: 'Verrechnung' })).toHaveTextContent('Pauschal');
    await user.click(within(form.dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(create.mock.calls[0]?.[0]).toMatchObject({ billingMethod: 'fixed' }));
  });
});

/**
 * D247 (B12 of the UI pass, 25.11.2026): one project shows ONE hour figure and ONE cost figure. The engine's budget
 * standing counts open hours while `projects.budget_counts_open` is on; the fake answers every costing read by the
 * `includeOpenTime` it is handed, so a Studio that forgets to hand the setting on shows two figures for one fact.
 */
describe('D247: one hour and one cost figure per project, by projects.budget_counts_open', () => {
  // 6:45 and CHF 1'113.75 with open hours, 1:15 and CHF 206.25 on approved hours only.
  const ALL = { minutes: 405, cost: 111375 };
  const APPROVED = { minutes: 75, cost: 20625 };

  function canned(setting: 'on' | 'off'): Canned {
    const pick = (input: Record<string, unknown>) => (input.includeOpenTime === true ? ALL : APPROVED);
    const budget = setting === 'on' ? ALL : APPROVED;
    return {
      ...happyCanned(),
      settings_list: ok({ settings: [{ key: 'projects.budget_counts_open', value: setting }] }),
      project_budget_actual: ok({ ...STANDING, actualCostMinor: budget.cost, actualHours: budget.minutes / 60 }),
      costing_pl_list: (input) =>
        ok({
          currency: 'CHF',
          projects: [{ projectId: 'p2', code: 'P-0002', name: 'Umbau Büro', status: 'active', marginMinor: -pick(input).cost, timeMinutes: pick(input).minutes }],
        }),
      costing_project_pl: (input) =>
        ok({
          currency: 'CHF',
          basis: 'bill',
          basisDegraded: false,
          revenueMinor: 0,
          costMinor: pick(input).cost,
          costBreakdown: { timeMinor: pick(input).cost, expensesMinor: 0, purchasesMinor: 0, accruedPurchasesMinor: 0 },
          committedMinor: 0,
          marginMinor: -pick(input).cost,
          marginBp: null,
          timeMinutes: pick(input).minutes,
          unattributableComponents: [],
        }),
    };
  }

  for (const [setting, want, other] of [
    ['on', { hours: '6:45', cost: "CHF 1'113.75" }, '1:15'],
    ['off', { hours: '1:15', cost: 'CHF 206.25' }, '6:45'],
  ] as const) {
    it(`setting ${setting}: the row, the Budget block and Projekterfolg read the same hours and cost`, async () => {
      renderProjects(canned(setting));
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: /^Projekt Umbau Büro öffnen/ }));
      // The Budget block's Ist-Kosten (project_budget_actual) equal Projekterfolg's Kosten (costing_project_pl) ...
      await waitFor(() => expect(screen.getAllByText(want.cost).length).toBeGreaterThanOrEqual(2));
      // ... and its hours equal the list row's Stunden (costing_pl_list), never the other slice.
      await waitFor(() => expect(screen.getAllByText(want.hours).length).toBeGreaterThanOrEqual(2));
      expect(screen.queryByText(other)).toBeNull();
    });
  }
});

it('a link to one project opens it, under the tab that holds it', async () => {
  renderProjects(happyCanned(), 'ws_test', `/projects?project=${DRAFT.id as string}`);
  expect(await screen.findByRole('tab', { name: /^Entwurf/, selected: true })).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: new RegExp(DRAFT.name as string), expanded: true })).toBeInTheDocument();
});

it('a link to a project that is gone says so', async () => {
  renderProjects(happyCanned(), 'ws_test', '/projects?project=project_gone');
  expect(await screen.findByText('Dieses Projekt gibt es nicht mehr.')).toBeInTheDocument();
});

it('a link is kept while the list cannot be read, and followed once it can', async () => {
  let broken = true;
  const books = fakeTransport(happyCanned());
  renderProjects(async (action, input) => (action === 'project_list' && broken ? { status: 500, body: { ok: false, error: 'transport_error' } } : books(action, input)), 'ws_test', `/projects?project=${DRAFT.id as string}`);
  const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
  expect(screen.queryByText('Dieses Projekt gibt es nicht mehr.')).toBeNull();
  broken = false;
  await userEvent.setup().click(again);
  expect(await screen.findByRole('button', { name: new RegExp(DRAFT.name as string), expanded: true })).toBeInTheDocument();
  expect(screen.queryByText('Dieses Projekt gibt es nicht mehr.')).toBeNull();
});

it('a project newer than the list is read before it is called gone, and the filters give way to it', async () => {
  let reads = 0;
  const books = fakeTransport(happyCanned());
  renderProjects(async (action, input) => {
    const answer = await books(action, input);
    if (action !== 'project_list' || (reads += 1) > 1) return answer;
    const body = answer.body as unknown as { projects: { id: string }[] };
    return { ...answer, body: { ...body, projects: body.projects.filter((p) => p.id !== DRAFT.id) } } as unknown as typeof answer;
  }, 'ws_test', `/projects?project=${DRAFT.id as string}`);
  expect(await screen.findByRole('button', { name: new RegExp(DRAFT.name as string), expanded: true })).toBeInTheDocument();
  expect(reads).toBe(2);
});

it('a link followed on the open page takes the search away, and the same one works again', async () => {
  renderProjects(happyCanned());
  const row = () => screen.queryByRole('button', { name: new RegExp(DRAFT.name as string), expanded: true });
  for (const words of ['zzzz', 'yyyy']) {
    await userEvent.type(await screen.findByRole('searchbox'), words);
    await waitFor(() => expect(row()).toBeNull());
    await userEvent.click(screen.getByRole('link', { name: 'Treffer' }));
    await waitFor(() => expect(row()).not.toBeNull());
    expect(screen.getByRole('searchbox')).toHaveValue('');
  }
});
