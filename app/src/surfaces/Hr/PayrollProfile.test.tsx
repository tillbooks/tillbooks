/**
 * Q04 Lohnstammdaten card: the list of persons with the holiday balance, the row detail with the shared
 * Select, the save through payroll_profile_set (only the changed fields), and the sensitive fields hidden
 * without hr.sensitive. The engine is the real gate; this only pre-hides.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PayrollProfile } from './PayrollProfile';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoamiWith = (caps: string[]): RestResponse =>
  ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

function fakeTransport(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PERSON = { id: 'emp_1', firstName: 'Lia', lastName: 'Fiktiv', employmentPct: 80 };

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: whoamiWith(caps),
  hr_employee_list: ok({ employees: [PERSON] }),
  holiday_balance: ok({ year: 2026, balances: [{ employeeId: 'emp_1', balanceDays: 12.5, entitlementDays: 16, takenDays: 3.5 }] }),
  payroll_profile_get: ok({
    employeeId: 'emp_1',
    ahvCheck: 'invalid',
    profile: { personnelNumber: '7', residenceCanton: 'ZH', weeklyHours: 33.6, weeklyHoursDerived: true, birthDate: '1962-04-10', referenceAge: { date: '2026-10-10' } },
    history: [{ versionId: 'ppr_1', validFrom: '2026-07-01' }],
  }),
  payroll_profile_set: ok({ employeeId: 'emp_1', versionId: 'ppr_2' }),
  ...over,
});

function tree(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PayrollProfile />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

describe('Q04 Lohnstammdaten', () => {
  it('lists persons with the holiday balance and opens a detail with the AHV check and the versions', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive']), asked));
    expect(await screen.findByText('Lia Fiktiv')).toBeInTheDocument();
    expect(await screen.findByText('12.5')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Lia Fiktiv'));
    expect(await screen.findByText('AHV-Nummer ungültig')).toBeInTheDocument();
    expect(await screen.findByText(/Gültig ab/)).toBeInTheDocument();
    expect(await screen.findByText(/Referenzalter am/)).toBeInTheDocument();
    expect((screen.getByLabelText('Personalnummer') as HTMLInputElement).value).toBe('7');
    expect((screen.getByLabelText('Wochenstunden') as HTMLInputElement).value).toBe('');
  });

  it('saves only the changed fields through payroll_profile_set, the canton through the shared Select', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive']), asked));
    await userEvent.click(await screen.findByText('Lia Fiktiv'));
    await screen.findByText('AHV-Nummer ungültig');
    await userEvent.click(screen.getByRole('combobox', { name: 'Wohnkanton' }));
    await userEvent.click(await screen.findByRole('option', { name: 'BE' }));
    await userEvent.type(screen.getByLabelText('Betriebsstätte'), 'Atelier');
    await userEvent.click(screen.getByRole('button', { name: /Speichern/ }));
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'payroll_profile_set');
      expect(call).toBeDefined();
      expect(call?.input.profile).toEqual({ residenceCanton: 'BE', workplace: 'Atelier' });
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
    expect(await screen.findByText('Gespeichert')).toBeInTheDocument();
  });

  it('hides the sensitive fields without hr.sensitive and disables the save without hr.manage', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read']), asked));
    await userEvent.click(await screen.findByText('Lia Fiktiv'));
    expect(await screen.findByText('Personaldaten gesperrt')).toBeInTheDocument();
    expect(screen.queryByLabelText('Geburtsdatum')).toBeNull();
    expect(screen.getByRole('button', { name: /Speichern/ }).hasAttribute('disabled')).toBe(true);
  });

  it('shows the source tax group once payroll.source_tax is on and sends it as one object', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.source_tax' ? 'on' : 'off' } }),
    }), asked));
    await userEvent.click(await screen.findByText('Lia Fiktiv'));
    await screen.findByText('AHV-Nummer ungültig');
    expect(screen.queryByLabelText('Austrittsgrund')).toBeNull();
    await userEvent.click(await screen.findByRole('combobox', { name: 'Quellensteuer-Kanton' }));
    await userEvent.click(await screen.findByRole('option', { name: 'ZH' }));
    // US-Q04.55 (slice L1, hover only): the tariff code's format sits behind the (i) beside its label, not on the page.
    const info = screen.getAllByRole('button', { name: 'Info' }).find((b) => b.closest('.form-row')?.querySelector('label')?.textContent === 'Tarifcode');
    expect(info).toBeDefined();
    expect(info).toHaveAccessibleDescription(/^Buchstabe, Anzahl Kinder 0 bis 9, Kirchensteuer Y oder N/);
    expect(screen.queryByText(/Anzahl Kinder 0 bis 9/, { selector: 'p' })).toBeNull();
    await userEvent.type(screen.getByLabelText('Tarifcode'), 'A0N');
    await userEvent.click(screen.getByRole('button', { name: /Speichern/ }));
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'payroll_profile_set');
      expect(call?.input.profile).toEqual({ sourceTax: { canton: 'ZH', tariffCode: 'A0N' } });
    });
  });

  it('records continued pay and incapacity on an absence once payroll.absence_pay is on', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.absence_pay' ? 'on' : 'off' } }),
      payroll_profile_get: ok({
        employeeId: 'emp_1',
        ahvCheck: 'valid',
        profile: null,
        history: [],
        absences: [{ absenceId: 'abs_1', kind: 'accident', fromDate: '2026-07-01', toDate: '2026-07-03', continuedPayPct: null, incapacityPct: null }],
      }),
      payroll_absence_detail_set: ok({ absenceId: 'abs_1' }),
    }), asked));
    await userEvent.click(await screen.findByText('Lia Fiktiv'));
    const pay = await screen.findByLabelText(/^Lohnfortzahlung in Prozent, Unfall/);
    await userEvent.type(pay, '80');
    await userEvent.type(screen.getByLabelText(/^Arbeitsunfähigkeit in Prozent, Unfall/), '100');
    await userEvent.click(screen.getAllByRole('button', { name: /Speichern/ })[1] as HTMLElement);
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'payroll_absence_detail_set');
      expect(call?.input).toMatchObject({ absenceId: 'abs_1', continuedPayPct: 80, incapacityPct: 100 });
    });
  });

  it('adds a child once hr.children is on and sends the list', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive'], {
      settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'hr.children' ? 'on' : 'off' } }),
    }), asked));
    await userEvent.click(await screen.findByText('Lia Fiktiv'));
    await screen.findByText('AHV-Nummer ungültig');
    expect(screen.queryByRole('group', { name: 'Kostenstellen' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: /Hinzufügen/ }));
    await userEvent.type(screen.getByLabelText('Vorname Kind 1'), 'Mia');
    await userEvent.type(screen.getByLabelText('Geburtsdatum Kind 1'), '2020-05-05');
    await userEvent.click(screen.getByRole('button', { name: /Speichern/ }));
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'payroll_profile_set');
      expect(call?.input.profile).toEqual({ children: [{ firstName: 'Mia', birthDate: '2020-05-05' }] });
    });
  });

  it('shows the empty state without persons', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read'], { hr_employee_list: ok({ employees: [] }) }), asked));
    expect(await screen.findByText('Noch keine Personen')).toBeInTheDocument();
  });
});

/** Type into the funnel of a head, and close it again. */
async function filterHead(column: string, text: string) {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  fireEvent.change(within(screen.getByRole('group', { name: `Filter ${column}` })).getByRole('textbox'), { target: { value: text } });
  await userEvent.keyboard('{Escape}');
}

describe('Q04 Lohnstammdaten on the shared table', () => {
  it('sorts by the Pensum, filters by the name, and saves the person opened under the filter', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage', 'hr.sensitive'], { hr_employee_list: ok({ employees: [PERSON, { id: 'emp_2', firstName: 'Noa', lastName: 'Erfunden', employmentPct: 40 }] }) }), asked));
    await screen.findByText('Lia Fiktiv');
    const names = () => within(screen.getByRole('table')).getAllByRole('rowheader').map((x) => x.textContent);
    await userEvent.click(screen.getByRole('button', { name: 'Pensum' }));
    expect(names()).toEqual(['Noa Erfunden', 'Lia Fiktiv']);
    await filterHead('Person', 'Lia');
    await waitFor(() => expect(names()).toEqual(['Lia Fiktiv']));
    await userEvent.click(screen.getByText('Lia Fiktiv'));
    await screen.findByText('AHV-Nummer ungültig');
    await userEvent.type(screen.getByLabelText('Betriebsstätte'), 'Atelier');
    await userEvent.click(screen.getByRole('button', { name: /Speichern/ }));
    await waitFor(() => expect(asked.find((a) => a.action === 'payroll_profile_set')?.input.employeeId).toBe('emp_1'));
  });
});
