/**
 * D239 (area 09, B00) on the Projekte surface: the reopen asks its reason and calls `project_reopen`; a project is
 * copied from its row; the editor sends the billing method, the fee and decimal hours; a phase moves through its
 * Mehr menu. The transport is canned per action, so every assertion is about what the surface sends.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Projects from './index';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const base = { currency: 'CHF', budgetMinor: 0, budgetHours: 0, budgetBaseMinor: null, fxRate: null, startsOn: null, endsOn: null, parentId: null };
const CLOSED = { ...base, id: 'p1', code: 'P-0001', name: 'Gartenpflege', contactId: 'c1', status: 'closed' };
const ACTIVE = { ...base, id: 'p2', code: 'P-0002', name: 'Hecke Linde', contactId: 'c1', status: 'active' };
const PHASES = [
  { id: 'ph1', projectId: 'p2', name: 'Schnitt', sort: 10, budgetMinor: 0, budgetHours: 0, milestoneOn: null, doneAt: null },
  { id: 'ph2', projectId: 'p2', name: 'Abfuhr', sort: 20, budgetMinor: 0, budgetHours: 0, milestoneOn: null, doneAt: null },
];

function harness() {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const canned: Record<string, (input: Record<string, unknown>) => RestResponse> = {
    project_list: () => ok({ projects: [CLOSED, ACTIVE] }),
    list_contacts: () => ok({ contacts: [{ id: 'c1', name: 'Baugenossenschaft Linde' }] }),
    get_company_profile: () => ok({ profile: { baseCurrency: 'CHF' } }),
    project_get: (input) => ok({ project: input.projectId === 'p2' ? { ...ACTIVE, phases: PHASES } : { ...CLOSED, phases: [] } }),
    project_budget_actual: () => ok({ budgetMinor: 0, budgetHours: 0, actualCostMinor: 0, actualHours: 0, remainingMinor: 0, remainingHours: 0, overBudget: false, currency: 'CHF', phases: [] }),
    project_reopen: () => ok({ project: { ...CLOSED, status: 'active' } }),
    project_duplicate: () => ok({ project: { ...ACTIVE, id: 'p9', code: 'P-0009', status: 'draft' } }),
    project_create: () => ok({ project: { ...ACTIVE, id: 'p8' } }),
    project_phase_reorder: () => ok({ projectId: 'p2', phases: PHASES }),
  };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const h = canned[action];
    return h === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : h(input as Record<string, unknown>);
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Projects />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls, sent: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

/** Pick A opens on the Aktiv tab; these suites read every status, so they switch to Alle first. */
async function showAll() {
  await userEvent.setup().click(await screen.findByRole('tab', { name: /^Alle/ }));
}

describe('Projekte D239', () => {
  it('pj-perm-reopen: Wieder öffnen asks for the reason and sends project_reopen, never set_status', async () => {
    const user = userEvent.setup();
    const h = harness();
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0001/ }));
    await user.click(await screen.findByRole('button', { name: 'Wieder öffnen' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Wieder öffnen' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox'), 'Garantiearbeit');
    await user.click(confirm);
    await waitFor(() => expect(h.sent('project_reopen')).toHaveLength(1));
    expect(h.sent('project_reopen')[0]).toMatchObject({ projectId: 'p1', reason: 'Garantiearbeit' });
    expect(h.sent('project_set_status')).toHaveLength(0);
  });

  it('pj-proj-duplicate: Kopieren in the row menu sends project_duplicate', async () => {
    const user = userEvent.setup();
    const h = harness();
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('button', { name: /Aktionen für Hecke Linde/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Kopieren' }));
    await waitFor(() => expect(h.sent('project_duplicate')).toHaveLength(1));
    expect(h.sent('project_duplicate')[0]).toMatchObject({ projectId: 'p2' });
  });

  it('pj-proj-billing-method, pj-bud-hours: the editor sends the method, the fee and 7,5 hours', async () => {
    const user = userEvent.setup();
    const h = harness();
    await showAll();
    await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(screen.getByRole('button', { name: 'Neues Projekt' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: 'Name' }), 'Rasen');
    await user.click(within(dialog).getByRole('combobox', { name: 'Verrechnung' }));
    await user.click(await screen.findByRole('option', { name: 'Pauschal' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Pauschale (CHF)' }), '1200');
    await user.type(within(dialog).getByRole('textbox', { name: 'Budget (Stunden)' }), '7,5');
    await user.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(h.sent('project_create')).toHaveLength(1));
    expect(h.sent('project_create')[0]).toMatchObject({ name: 'Rasen', billingMethod: 'fixed', fixedFeeMinor: 120000, budgetHours: 7.5 });
  });

  it('pj-proj-phase-edit: Nach unten in a phase Mehr menu sends the new order', async () => {
    const user = userEvent.setup();
    const h = harness();
    await showAll();
    const list = await screen.findByRole('table', { name: 'Projektliste' });
    await user.click(within(list).getByRole('row', { name: /^P-0002/ }));
    await user.click(await screen.findByRole('button', { name: 'Phase Schnitt' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Nach unten' }));
    await waitFor(() => expect(h.sent('project_phase_reorder')).toHaveLength(1));
    expect(h.sent('project_phase_reorder')[0]).toMatchObject({ projectId: 'p2', phaseIds: ['ph2', 'ph1'] });
  });
});
