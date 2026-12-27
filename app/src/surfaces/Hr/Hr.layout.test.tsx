/**
 * E02 Personal, the owner's layout pick of 25.11.2026: A «Reiter mit Zeile» is the default, C «Pro Person» is the
 * value `person` of the person setting `spesen.page_layout`, shown in the page gear's «Seite zeigen als» (D172,
 * D220). Also the gear's two line settings (`spesen.line_vat`, `spesen.columns`) and the head's tools.
 *
 * Fixtures are synthetic: invented people, invented ids, no real book.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import Hr from './index';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const PEOPLE = [
  { id: 'emp_a', firstName: 'Selina', lastName: 'Amrein-Lüthi', employmentPct: 80, startsOn: '2023-02-01', ahvNr: null, ahvRestricted: false, contactId: 'c_a', actorRef: null },
  { id: 'emp_b', firstName: 'Jonas', lastName: 'Rüegg', employmentPct: 100, startsOn: '2024-08-01', ahvNr: null, ahvRestricted: false, contactId: null, actorRef: null },
];
const LINE = {
  id: 'ln_1', expenseDate: '2026-11-04', category: 'meals', description: 'Mittagessen Montage', amountMinor: 3250, currency: 'CHF', amountBaseMinor: 3250,
  taxCode: 'VST81', taxAmountMinor: 244, receiptDocumentId: 'doc_1', projectId: null, merchant: null, quantityMilli: null, unitPriceMinor: null, ownNote: null, warnings: [],
};
const CLAIM_A = {
  id: 'clm_a', employeeId: 'emp_a', employeeName: 'Selina Amrein-Lüthi', title: 'Montage Thun, November', number: 'SP-2026-031', period: '2026-11', status: 'submitted',
  currency: 'CHF', totalBaseMinor: 3250, lineCount: 1, postedEntryId: null, submittedAt: '2026-11-24T16:42:00.000Z', lines: [LINE],
};
const CLAIM_B = { ...CLAIM_A, id: 'clm_b', employeeId: 'emp_b', employeeName: 'Jonas Rüegg', title: 'Berufsschule Oktober', number: 'SP-2026-030', status: 'approved',
  lines: [{ ...LINE, id: 'ln_2', projectId: 'p1', billable: true }, { ...LINE, id: 'ln_3', projectId: 'p1', billable: false }] };

function prefRow(key: string, value: string, fallback: string, values: string[]) {
  return { key, value, default: fallback, isDefault: value === fallback, stale: false, scope: 'person', schema: { type: 'enum', values }, area: { id: 'spesen', label: { en: 'x', 'de-CH': 'x' } }, label: { en: key, 'de-CH': key }, description: { en: 'x', 'de-CH': 'x' }, valueLabels: null, updatedAt: null };
}

function transport(asked: Asked, prefs: { layout?: string; lineVat?: string } = {}): Transport {
  const canned: Record<string, RestResponse> = {
    whoami: ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['hr.read', 'hr.manage', 'spesen.approve', 'spesen.submit', 'post', 'pay'] }),
    hr_employee_list: ok({ employees: PEOPLE }),
    hr_absence_list: ok({ absences: [{ id: 'abs_1', employeeId: 'emp_b', kind: 'vacation', fromDate: '2026-12-22', toDate: '2027-01-02', status: 'recorded', halfDay: null, openEnd: false }] }),
    hr_employee_balance: ok({ currency: 'CHF', balances: [{ employeeId: 'emp_a', owedBaseMinor: 0 }, { employeeId: 'emp_b', owedBaseMinor: 23200 }] }),
    expense_category_list: ok({ categories: [{ id: 'meals', label: 'Verpflegung', defaultTaxCode: 'VST81', unit: 'amount', unitPriceMinor: null, archived: false }] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST81', kind: 'input', rateBp: 810, label: 'Vorsteuer Material und Dienstleistungen', active: true }] }),
    project_list: ok({ projects: [{ id: 'p1', code: 'P-0007', name: 'Halle Süd', status: 'active' }] }),
    list_cost_centers: ok({ costCenters: [] }),
    files_list_linked: ok({ files: [] }),
    prefs_list: ok({
      prefs: [
        prefRow('spesen.page_layout', prefs.layout ?? 'tabs', 'tabs', ['tabs', 'person']),
        prefRow('spesen.line_vat', prefs.lineVat ?? 'show', 'show', ['show', 'hide']),
        prefRow('spesen.columns', 'std', 'std', ['std', 'all']),
      ],
      areas: [],
    }),
  };
  return async (action, input) => {
    const i = input ?? {};
    asked.push({ action, input: i });
    if (action === 'settings_get') return ok({ setting: { key: i.key, value: i.key === 'spesen.payable_account' ? '2260' : null } });
    if (action === 'expense_claim_list') {
      const all = [CLAIM_A, CLAIM_B];
      return ok({ claims: typeof i.employeeId === 'string' ? all.filter((c) => c.employeeId === i.employeeId) : all });
    }
    if (action === 'expense_claim_get') return ok({ claim: i.claimId === 'clm_b' ? CLAIM_B : CLAIM_A, history: [] });
    if (action === 'prefs_set') return ok({ key: i.key, value: i.value, isDefault: false });
    return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
}

function renderHr(asked: Asked, prefs: { layout?: string; lineVat?: string } = {}) {
  render(
    <TillClientProvider client={new TillClient(transport(asked, prefs))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter>
                <Hr />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

beforeEach(() => {
  resetPrefsModuleForTests();
  window.localStorage.clear();
});

describe('Personal: layout A is the default, with counts, the head tools and the gear', () => {
  it('shows the four tabs with their counts and offers «Seite zeigen als» in the gear', async () => {
    const asked: Asked = [];
    renderHr(asked);
    expect(await screen.findByRole('tab', { name: 'Mitarbeitende 2' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Abwesenheiten 1' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Spesen 2' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Lohn' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const panel = await screen.findByRole('group', { name: 'Ansicht anpassen' });
    expect(within(panel).getByText('Seite zeigen als')).toBeInTheDocument();
    expect(within(panel).getByRole('radio', { name: 'Reiter' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(within(panel).getByRole('radio', { name: 'Pro Person' }));
    await waitFor(() => expect(asked.find((a) => a.action === 'prefs_set')?.input).toMatchObject({ key: 'spesen.page_layout', value: 'person' }));
  });

  it('the Spesen tab: the still-owed figure on its account at the end of the tools, the line VAT in the opened claim', async () => {
    renderHr([]);
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    expect(await screen.findByText('Offen auf 2260')).toBeInTheDocument();
    expect(screen.getByText('CHF 232.00')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /^Abrechnung Montage Thun, November öffnen/ }));
    const lines = await screen.findByRole('table', { name: 'Positionen von Montage Thun, November' });
    expect(within(lines).getByText('8.1%')).toBeInTheDocument();
    expect(within(lines).getAllByText('CHF 2.44').length).toBeGreaterThan(0);
    expect(within(lines).getByRole('img', { name: 'Beleg angehängt' })).toBeInTheDocument();
    expect(within(lines).getByText('Total 1 Positionen')).toBeInTheDocument();
  });

  it('a line on a project says «verrechenbar» only when it is marked for the customer', async () => {
    renderHr([]);
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Abrechnung Berufsschule Oktober öffnen/ }));
    const lines = await screen.findByRole('table', { name: 'Positionen von Berufsschule Oktober' });
    expect((await within(lines).findAllByText(/Halle Süd/)).map((x) => /^verrechenbar /.test(x.textContent ?? ''))).toEqual([true, false]);
  });

  it('spesen.line_vat hidden: the opened claim shows amounts only', async () => {
    renderHr([], { lineVat: 'hide' });
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Abrechnung Montage Thun, November öffnen/ }));
    const lines = await screen.findByRole('table', { name: 'Positionen von Montage Thun, November' });
    await waitFor(() => expect(within(lines).queryByRole('columnheader', { name: 'Vorsteuer' })).toBeNull());
    expect(within(lines).queryByText('8.1%')).toBeNull();
  });
});

describe('Personal: layout C «Pro Person» (spesen.page_layout: person)', () => {
  it('lists the people with what they are owed; the chosen person shows their claims without a person column', async () => {
    const asked: Asked = [];
    renderHr(asked, { layout: 'person' });
    const people = await screen.findByRole('navigation', { name: 'Mitarbeitende' });
    const first = await within(people).findByRole('button', { name: /Selina Amrein-Lüthi/ });
    expect(first).toHaveAttribute('aria-current', 'true');
    // Jonas is owed CHF 232.00, has one claim in play and no contact (the glyph says so on hover).
    const jonas = within(people).getByRole('button', { name: /Jonas Rüegg/ });
    expect(within(jonas).getByText('CHF 232.00')).toBeInTheDocument();
    expect(within(jonas).getByText('1 offen')).toBeInTheDocument();
    expect(within(jonas).getByRole('img', { name: 'Kein Kontakt' })).toBeInTheDocument();
    // The head shows the total beside the title, and no tabs of layout A.
    expect(screen.getByText('Offen auf 2260')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^Lohn/ })).toBeNull();

    expect(await screen.findByRole('heading', { name: 'Selina Amrein-Lüthi' })).toBeInTheDocument();
    expect(screen.getByText('80 % · seit 01.02.2023')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Spesen' });
    expect(await within(table).findByText('Montage Thun, November')).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Person' })).toBeNull();
    await waitFor(() => expect(asked.some((a) => a.action === 'expense_claim_list' && a.input.employeeId === 'emp_a')).toBe(true));

    await userEvent.click(jonas);
    expect(await screen.findByRole('heading', { name: 'Jonas Rüegg' })).toBeInTheDocument();
    await waitFor(() => expect(asked.some((a) => a.action === 'expense_claim_list' && a.input.employeeId === 'emp_b')).toBe(true));
    expect(await screen.findByText('Berufsschule Oktober')).toBeInTheDocument();
  });

  it('the chosen person’s absences and record are tabs of their own', async () => {
    renderHr([], { layout: 'person' });
    const people = await screen.findByRole('navigation', { name: 'Mitarbeitende' });
    await userEvent.click(await within(people).findByRole('button', { name: /Jonas Rüegg/ }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Abwesenheiten 1' }));
    const abs = await screen.findByRole('table', { name: 'Abwesenheiten' });
    expect(await within(abs).findByText('Ferien')).toBeInTheDocument();
    expect(within(abs).queryByRole('columnheader', { name: 'Person' })).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Stammdaten' }));
    const form = await screen.findByRole('form', { name: 'Person bearbeiten' });
    expect(within(form).getByDisplayValue('Jonas')).toBeInTheDocument();
  });

  it('the head’s «+ Spesen» opens a new claim for the chosen person', async () => {
    renderHr([], { layout: 'person' });
    const people = await screen.findByRole('navigation', { name: 'Mitarbeitende' });
    await within(people).findByRole('button', { name: /Selina Amrein-Lüthi/ });
    await userEvent.click(screen.getByRole('tab', { name: /^Stammdaten/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Spesen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Neue Abrechnung' });
    expect(within(dialog).getByLabelText('Person')).toHaveTextContent('Selina Amrein-Lüthi');
  });
});
