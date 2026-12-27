/**
 * E02 Mitarbeitende and Abwesenheiten, D240 area 10 (US-E02.12, US-E02.7 sp-emp-contact): the roster's
 * new columns, the row editor (contact link or create, login, approver, Austritt), archiving, the AHV
 * check's refusal, and recording an absence of every new kind, as a half day or with an open end.
 *
 * Fixtures are synthetic: invented people, invented ids, no real book.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { personIs } from '../../lib/person';
import Hr from './index';
import { storedIn } from '../../lib/test-support';

type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);
type Canned = Record<string, Handler>;
type Asked = Array<{ action: string; input: Record<string, unknown> }>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const LEA = {
  id: 'emp_1', firstName: 'Lea', lastName: 'Muster', employmentPct: 80, startsOn: '2025-02-01', endsOn: '2026-06-30', archived: false,
  ahvNr: '756-...', ahvRestricted: true, contactId: 'c_lea', contactName: 'Lea Muster', actorRef: null, approverActor: 'act_boss', owedBaseMinor: 12550,
};
const TIM = { ...LEA, id: 'emp_2', firstName: 'Tim', lastName: 'Probe', endsOn: null, contactId: null, contactName: null, approverActor: null, owedBaseMinor: 0 };

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: ok({ actor: 'act_boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps }),
  hr_employee_list: ok({ employees: [LEA, TIM] }),
  hr_employee_balance: ok({ currency: 'CHF', balances: [{ employeeId: 'emp_1', name: 'Lea Muster', owedBaseMinor: 12550, openClaims: 1 }] }),
  list_contacts: ok({ contacts: [{ id: 'c_lea', name: 'Lea Muster', partyRole: 'vendor' }, { id: 'c_tim', name: 'Tim Probe privat', partyRole: 'both' }, { id: 'c_kunde', name: 'Kunde AG', partyRole: 'customer' }] }),
  list_members: ok({ members: [{ userId: 'u1', actorId: 'act_boss', displayName: 'Chefin Beispiel', email: null }, { userId: 'u2', actorId: 'act_tim', displayName: 'Tim Probe', email: null }] }),
  hr_absence_list: ok({ absences: [] }),
  settings_get: ok({ setting: { value: null } }),
  ...over,
});

const MANAGER = ['hr.read', 'hr.manage'];

function renderHr(canned: Canned, asked: Asked = []) {
  render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Hr />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

const calls = (asked: Asked, action: string) => asked.filter((a) => a.action === action);

describe('Mitarbeitende (sp-emp-columns, sp-emp-edit, sp-emp-contact, sp-emp-login, sp-rep-approver)', () => {
  it('layout A: name, Pensum, Eintritt, the approver by name, what is still owed, and the missing contact as a glyph', async () => {
    renderHr(base(MANAGER));
    const table = await screen.findByRole('table', { name: 'Mitarbeitende' });
    await within(table).findByText('Lea Muster');
    for (const header of ['Name', 'Pensum', 'Eintritt', 'Genehmigt durch', 'Steht noch zu CHF', 'Kontakt']) {
      expect(within(table).getByRole('columnheader', { name: header })).toBeInTheDocument();
    }
    expect(within(table).queryByRole('columnheader', { name: 'Austritt' })).toBeNull();
    expect(await within(table).findByText('Chefin Beispiel')).toBeInTheDocument();
    expect(within(table).getByText('125.50')).toBeInTheDocument();
    // A person without a contact cannot be approved: the row says so, its words on hover.
    expect(within(table).getByRole('img', { name: 'Kein Kontakt' })).toBeInTheDocument();
  });

  it('the row editor creates the contact from the name, links the login and the approver, and sends only what changed', async () => {
    const asked = renderHr(base(MANAGER, { hr_employee_upsert: ok({ employeeId: 'emp_2' }) }));
    await screen.findByText('Tim Probe');
    await userEvent.click(screen.getByRole('button', { name: /^Tim Probe bearbeiten/ }));
    const form = await screen.findByRole('form', { name: 'Person bearbeiten' });
    // The contact picker offers vendor contacts and the create choice, never a customer.
    await userEvent.click(within(form).getByRole('combobox', { name: 'Kontakt' }));
    expect(screen.queryByRole('option', { name: /Kunde AG/ })).toBeNull();
    await userEvent.click(await screen.findByRole('option', { name: /Neuen Kontakt aus dem Namen anlegen/ }));
    await userEvent.click(within(form).getByLabelText('Login'));
    await userEvent.click(await screen.findByRole('option', { name: 'Tim Probe' }));
    await userEvent.click(within(form).getByLabelText('Genehmigt durch'));
    await userEvent.click(await screen.findByRole('option', { name: 'Chefin Beispiel' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => {
      const employee = calls(asked, 'hr_employee_upsert')[0]?.input.employee as Record<string, unknown>;
      expect(employee).toMatchObject({ id: 'emp_2', createContact: true, actorRef: 'act_tim', approverActor: 'act_boss' });
      expect(employee).not.toHaveProperty('endsOn');
      expect(typeof calls(asked, 'hr_employee_upsert')[0]?.input.idempotencyKey).toBe('string');
    });
  });

  it('archiving sits in the row overflow and calls hr_employee_archive', async () => {
    const asked = renderHr(base(MANAGER, { hr_employee_archive: ok({ employeeId: 'emp_1', archived: true }) }));
    await screen.findByText('Lea Muster');
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für Lea Muster' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Archivieren' }));
    await waitFor(() => expect(calls(asked, 'hr_employee_archive')[0]?.input).toMatchObject({ employeeId: 'emp_1', archived: true }));
  });

  it('sorts by the Pensum, filters by the name, and archives the row that shows', async () => {
    const asked = renderHr(base(MANAGER, { hr_employee_list: ok({ employees: [LEA, { ...TIM, employmentPct: 100 }] }), hr_employee_archive: ok({ employeeId: 'emp_2', archived: true }) }));
    const table = await screen.findByRole('table', { name: 'Mitarbeitende' });
    await within(table).findByText('Lea Muster');
    const names = () => within(screen.getByRole('table', { name: 'Mitarbeitende' })).getAllByText(/^(Lea Muster|Tim Probe)$/, { selector: '.hr-ellip' }).map((x) => x.textContent);
    await userEvent.click(within(table).getByRole('button', { name: 'Pensum' }));
    await userEvent.click(within(table).getByRole('button', { name: 'Pensum, aufsteigend sortiert' }));
    expect(names()).toEqual(['Tim Probe', 'Lea Muster']);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Name' }));
    fireEvent.change(within(screen.getByRole('group', { name: 'Filter Name' })).getByRole('textbox'), { target: { value: 'Tim' } });
    await waitFor(() => expect(names()).toEqual(['Tim Probe']));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für Tim Probe' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Archivieren' }));
    await waitFor(() => expect(calls(asked, 'hr_employee_archive')[0]?.input).toMatchObject({ employeeId: 'emp_2', archived: true }));
  });

  it('a balance that was not read says so, never a column of dashes', async () => {
    renderHr(base(MANAGER, { hr_employee_balance: { status: 500, body: { ok: false, error: 'internal_error' } } }));
    await screen.findByText('Lea Muster');
    expect(await screen.findByText(/Steht noch zu/)).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Steht noch zu/ })).toBeNull();
  });

  it('a mistyped AHV number reads as the engine refused it (invalid_ahv)', async () => {
    renderHr(base([...MANAGER, 'hr.sensitive'], { hr_employee_upsert: { status: 422, body: { ok: false, error: 'invalid_ahv', field: 'ahvNr' } } }));
    await screen.findByText('Lea Muster');
    await userEvent.click(screen.getByRole('button', { name: /^Lea Muster bearbeiten/ }));
    const form = await screen.findByRole('form', { name: 'Person bearbeiten' });
    await userEvent.type(within(form).getByLabelText('AHV-Nr.'), '756.1234.5678.90');
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText(/Die AHV-Nummer ist ungültig/)).toBeInTheDocument();
  });

  it('a new person can be added with a contact created from the name', async () => {
    const asked = renderHr(base(MANAGER, { hr_employee_upsert: ok({ employeeId: 'emp_3' }) }));
    await screen.findByText('Lea Muster');
    // The page head's «+ Person» opens the add row.
    await userEvent.click(screen.getByRole('button', { name: 'Person' }));
    await userEvent.type(await screen.findByLabelText('Vorname'), 'Ida');
    await userEvent.type(screen.getByLabelText('Nachname'), 'Neu');
    await userEvent.click(screen.getByRole('combobox', { name: 'Kontakt' }));
    await userEvent.click(await screen.findByRole('option', { name: /Neuen Kontakt aus dem Namen anlegen/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Mitarbeitende hinzufügen' }));
    await waitFor(() => expect(calls(asked, 'hr_employee_upsert')[0]?.input.employee).toMatchObject({ firstName: 'Ida', lastName: 'Neu', createContact: true }));
  });

  it('without hr.manage there is no add row, no editor and no overflow', async () => {
    renderHr(base(['hr.read']));
    await screen.findByText('Lea Muster');
    expect(screen.queryByLabelText('Vorname')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Person' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Aktionen für Lea Muster' })).toBeNull();
  });
});

describe('Abwesenheiten (sp-abs-studio, sp-abs-kinds, sp-abs-halfday, sp-abs-open-end)', () => {
  const ABSENCES = ok({
    absences: [
      { id: 'abs_1', employeeId: 'emp_1', kind: 'sick', fromDate: '2026-03-02', toDate: null, status: 'recorded', halfDay: null, openEnd: true },
      { id: 'abs_2', employeeId: 'emp_2', kind: 'training', fromDate: '2026-03-05', toDate: '2026-03-05', status: 'recorded', halfDay: 'pm', openEnd: false },
      { id: 'abs_3', employeeId: 'emp_2', kind: 'military_civil_service', fromDate: '2026-04-06', toDate: '2026-04-17', status: 'cancelled', halfDay: null, openEnd: false },
    ],
  });

  it('lists person, kind and period, with the open end and the half day in words', async () => {
    renderHr(base(MANAGER, { hr_absence_list: ABSENCES }));
    await userEvent.click(await screen.findByRole('tab', { name: /^Abwesenheiten/ }));
    const table = await screen.findByRole('table', { name: 'Abwesenheiten' });
    // Von and Bis: an open end reads «offen», a half day names its part of the day.
    for (const header of ['Person', 'Art', 'Von', 'Bis']) expect(within(table).getByRole('columnheader', { name: header })).toBeInTheDocument();
    expect(await within(table).findByText('02.03.2026')).toBeInTheDocument();
    expect(within(table).getByText('offen')).toBeInTheDocument();
    expect(within(table).getByText('Nachmittag')).toBeInTheDocument();
    expect(within(table).getByText('Weiterbildung')).toBeInTheDocument();
    expect(within(table).getByText('Militär, Zivildienst')).toBeInTheDocument();
    expect(within(table).getByText('Storniert')).toBeInTheDocument();
  });

  it('records an accident as a half day (to = from, halfDay) and a sickness with an open end (no toDate)', async () => {
    const asked = renderHr(base(MANAGER, { hr_absence_record: ok({ absenceId: 'abs_9' }) }));
    await userEvent.click(await screen.findByRole('tab', { name: /^Abwesenheiten/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Abwesenheit' }));
    const form = await screen.findByRole('form', { name: 'Abwesenheit erfassen' });
    await userEvent.click(within(form).getByLabelText('Person'));
    await userEvent.click(await screen.findByRole('option', { name: 'Lea Muster' }));
    await userEvent.click(within(form).getByLabelText('Art'));
    await userEvent.click(await screen.findByRole('option', { name: 'Unfall' }));
    await userEvent.type(within(form).getByLabelText('Von'), '10.03.2026');
    await userEvent.tab();
    await userEvent.click(within(form).getByLabelText('Tagesteil'));
    await userEvent.click(await screen.findByRole('option', { name: 'Vormittag' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Abwesenheit erfassen' }));
    await waitFor(() =>
      expect(calls(asked, 'hr_absence_record')[0]?.input).toMatchObject({ employeeId: 'emp_1', kind: 'accident', fromDate: '2026-03-10', toDate: '2026-03-10', halfDay: 'am' }),
    );

    await userEvent.click(within(form).getByLabelText('Art'));
    await userEvent.click(await screen.findByRole('option', { name: 'Krankheit' }));
    await userEvent.type(within(form).getByLabelText('Von'), '16.03.2026');
    await userEvent.tab();
    await userEvent.click(within(form).getByRole('button', { name: 'Abwesenheit erfassen' }));
    await waitFor(() => expect(calls(asked, 'hr_absence_record')).toHaveLength(2));
    const second = calls(asked, 'hr_absence_record')[1]?.input;
    expect(second).toMatchObject({ kind: 'sick', fromDate: '2026-03-16' });
    expect(second).not.toHaveProperty('toDate');
    expect(second).not.toHaveProperty('halfDay');
  });

  it('cancels a recorded absence from its row overflow', async () => {
    const asked = renderHr(base(MANAGER, { hr_absence_list: ABSENCES, hr_absence_cancel: ok({ absenceId: 'abs_1' }) }));
    await userEvent.click(await screen.findByRole('tab', { name: /^Abwesenheiten/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Aktionen für die Abwesenheit von Lea Muster ab 02.03.2026' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Stornieren' }));
    await waitFor(() => expect(calls(asked, 'hr_absence_cancel')[0]?.input.absenceId).toBe('abs_1'));
  });

  it('sorts by the start day, filters by the person, and cancels the row that shows', async () => {
    const asked = renderHr(base(MANAGER, { hr_absence_list: ABSENCES, hr_absence_cancel: ok({ absenceId: 'abs_2' }) }));
    await userEvent.click(await screen.findByRole('tab', { name: /^Abwesenheiten/ }));
    const table = await screen.findByRole('table', { name: 'Abwesenheiten' });
    await within(table).findByText('02.03.2026');
    const days = () => within(screen.getByRole('table', { name: 'Abwesenheiten' })).getAllByText(/^\d\d\.\d\d\.2026$/, { selector: '.t-num[data-ph]' }).map((x) => x.firstChild?.textContent);
    await userEvent.click(within(table).getByRole('button', { name: 'Von' }));
    expect(days()).toEqual(['02.03.2026', '05.03.2026', '06.04.2026']);
    await userEvent.click(within(table).getByRole('button', { name: 'Von, aufsteigend sortiert' }));
    expect(days()).toEqual(['06.04.2026', '05.03.2026', '02.03.2026']);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Person' }));
    fireEvent.change(within(screen.getByRole('group', { name: 'Filter Person' })).getByRole('textbox'), { target: { value: 'Tim' } });
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Abwesenheiten' })).queryByRole('button', { name: /Lea Muster/ })).toBeNull());
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Aktionen für die Abwesenheit von Tim Probe ab 05.03.2026' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Stornieren' }));
    await waitFor(() => expect(calls(asked, 'hr_absence_cancel')[0]?.input.absenceId).toBe('abs_2'));
  });
});

describe('Mitarbeitende, a half-typed person (D315)', () => {
  // The page frame opens a page only when the person is known (`PersonGate`).
  beforeEach(() => personIs('act_boss'));

  it('survives a change of page in this window and is gone once saved', async () => {
    const canned = base(MANAGER, { hr_employee_upsert: ok({ employeeId: 'emp_3' }) });
    const open = async () => {
      renderHr(canned);
      await screen.findByText('Lea Muster');
      await userEvent.click(screen.getByRole('button', { name: 'Person' }));
    };
    await open();
    await userEvent.type(await screen.findByLabelText('Vorname'), 'Ida');
    expect(JSON.stringify(storedIn(localStorage))).not.toContain('Ida');
    expect(JSON.stringify(storedIn(sessionStorage))).toContain('Ida');
    cleanup();
    await open();
    expect(await screen.findByLabelText('Vorname')).toHaveValue('Ida');
    await userEvent.type(screen.getByLabelText('Nachname'), 'Neu');
    await userEvent.click(screen.getByRole('button', { name: 'Mitarbeitende hinzufügen' }));
    await waitFor(() => expect(screen.getByLabelText('Vorname')).toHaveValue(''));
    cleanup();
    await open();
    expect(await screen.findByLabelText('Vorname')).toHaveValue('');
  });
});
