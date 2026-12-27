/**
 * D234 W4 in the Serien list: the selection bar (US-A12.34, `recurring.bulk_actions`, off by default), the editor's
 * group "Änderung" (US-A12.10 one-off lines, `recurring.form_change`, off by default), "Pausieren bis" (US-A12.18)
 * and the index confirmation (US-A12.22). Synthetic data; copy read through the catalogue.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { Recurring, serienCsv, type ScheduleDto } from './Recurring';
import de from './messages.de-CH.json';
import periodsDe from '../Periods/messages.de-CH.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const SCHEDULE = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  contactId: 'contact_1',
  contactName: 'Atelier Feldmann GmbH',
  lines: [{ description: name, quantityMilli: 1000, unitPriceMinor: 42000, taxCode: 'UST81' }],
  currency: null,
  notes: null,
  dueDays: 30,
  interval: 'monthly',
  customDays: null,
  anchorDate: '2026-08-01',
  nextRunDate: '2026-12-01',
  endDate: null,
  maxOccurrences: null,
  occurrencesDone: 1,
  autoIssue: false,
  status: 'active',
  billingTiming: 'advance',
  intervalCount: 1,
  pendingChange: null,
  nextOnly: [],
  indexation: null,
  indexProposal: null,
  resumeOn: null,
  lastOutcome: 'drafted',
  lastError: null,
  ...over,
});

const pref = (key: string, value: string) => ({
  key,
  value,
  default: 'off',
  isDefault: value === 'off',
  stale: false,
  scope: 'person',
  schema: { type: 'enum', values: ['off', 'on'] },
  area: { id: 'recurring', label: { en: 'Recurring', 'de-CH': 'Wiederkehrend' } },
  label: { en: key, 'de-CH': key },
  description: { en: 'x', 'de-CH': 'x' },
  valueLabels: null,
});

const base = (over: Canned = {}, prefs: { bulk?: string; change?: string } = {}): Canned => ({
  prefs_list: ok({ prefs: [pref('recurring.bulk_actions', prefs.bulk ?? 'off'), pref('recurring.form_change', prefs.change ?? 'off')] }),
  list_recurring_schedules: ok({ schedules: [SCHEDULE('rsched_1', 'Gartenpflege'), SCHEDULE('rsched_2', 'Hecke schneiden')] }),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Atelier Feldmann GmbH' }] }),
  vat_codes: ok({ taxCodes: [] }),
  list_items: ok({ items: [] }),
  list_bank_accounts: ok({ bankAccounts: [] }),
  list_exchange_rates: ok({ rates: [] }),
  get_company_profile: ok({ profile: { baseCurrency: 'CHF' } }),
  settings_get: ok({ setting: { value: 'bill' } }),
  get_recurring_schedule: ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege'), runs: [], upcoming: [] }),
  preview_recurring_invoice: { status: 400, body: { ok: false, error: 'schedule_ended' } },
  ...over,
});

const renderIt = (canned: Canned) =>
  render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider>
            <MemoryRouter>
              <Recurring />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );

const R = de.recurring;

beforeEach(() => {
  resetPrefsModuleForTests();
  window.localStorage.clear();
});

describe('Serien, W4: the selection bar (US-A12.34)', () => {
  it('is off by default: no checkboxes', async () => {
    renderIt(base());
    await screen.findByText('Gartenpflege');
    expect(screen.queryByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Gartenpflege') })).toBeNull();
  });

  it('on, two selected Serien pause one by one; a refusal of one names it and the other still pauses', async () => {
    const user = userEvent.setup();
    const paused: unknown[] = [];
    let pauseRequests = 0;
    renderIt(
      base(
        {
          pause_recurring_schedule: (input) =>
            (pauseRequests += 1, input.scheduleId === 'rsched_2')
              ? { status: 400, body: { ok: false, error: 'schedule_ended' } }
              : (paused.push(input.scheduleId), ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege', { status: 'paused' }) })),
        },
        { bulk: 'on' },
      ),
    );
    await user.click(await screen.findByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Gartenpflege') }));
    await user.click(screen.getByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Hecke schneiden') }));
    const bar = screen.getByRole('toolbar', { name: R.bulk.bar });
    expect(within(bar).getByText(R.bulk.count.replace('{n}', '2'))).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: R.action.pause }));
    const results = await screen.findByRole('status', { name: R.bulk.results });
    expect(pauseRequests).toBe(2);
    expect(paused).toEqual(['rsched_1']);
    expect(within(results).getByText(new RegExp(`Gartenpflege: ${R.paused}`))).toBeInTheDocument();
    expect(within(results).getByText(/Hecke schneiden:/)).toBeInTheDocument();
  });

  it('run sends only the selected Serien to run_due_recurring', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(base({ run_due_recurring: (input) => (sent.push(input), ok({ generated: 1, results: [] })) }, { bulk: 'on' }));
    await user.click(await screen.findByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Hecke schneiden') }));
    await user.click(within(screen.getByRole('toolbar', { name: R.bulk.bar })).getByRole('button', { name: R.bulk.run }));
    await waitFor(() => expect(sent[0]).toMatchObject({ scheduleIds: ['rsched_2'] }));
  });
});

describe('Serien on the shared list: ticks under a search', () => {
  it('a ticked Serie the search hides is not taken by the run, and the line above says so', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(base({ run_due_recurring: (input) => (sent.push(input), ok({ generated: 1, results: [] })) }, { bulk: 'on' }));
    await user.click(await screen.findByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Gartenpflege') }));
    await user.click(screen.getByRole('checkbox', { name: R.bulk.select.replace('{name}', 'Hecke schneiden') }));
    await user.click(screen.getByRole('button', { name: R.search }));
    await user.type(screen.getByRole('searchbox'), 'Hecke');
    const bar = screen.getByRole('toolbar', { name: R.bulk.bar });
    expect(within(bar).getByText(R.bulk.count.replace('{n}', '1'))).toBeInTheDocument();
    expect(screen.getByText(/ausgeblendet/)).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: R.bulk.run }));
    await waitFor(() => expect(sent[0]).toMatchObject({ scheduleIds: ['rsched_2'] }));
  });
});

describe('Serien, W4: the group "Änderung" and the detail', () => {
  it('the group is hidden by default and, on, sends the one-off line as nextOnly', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    const canned = (change: string) =>
      base({ update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege') })) }, { change });
    const first = renderIt(canned('off'));
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: R.action.edit }));
    expect(screen.queryByRole('group', { name: R.change.group })).toBeNull();
    first.unmount();
    resetPrefsModuleForTests();
    window.localStorage.clear();

    renderIt(canned('on'));
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: R.action.edit }));
    const group = await screen.findByRole('group', { name: R.change.group });
    await user.click(within(group).getByRole('button', { name: R.change.oneOffAdd }));
    await user.type(within(group).getByRole('textbox', { name: `${R.change.oneOff} 1` }), 'Einrichtung');
    const inputs = within(group).getAllByRole('textbox');
    // description, quantity, price of the one-off line, then the introductory periods
    await user.type(inputs[2] as HTMLElement, '150');
    await user.click(screen.getByRole('button', { name: R.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1', nextOnly: [{ description: 'Einrichtung', unitPriceMinor: 15000 }], nextOnlyRead: [] });
    expect((sent[0]?.patch as Record<string, unknown>).indexation).toBeUndefined();
  });

  it('"Pausieren bis" sends the day as resumeOn', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(base({ pause_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege', { status: 'paused' }) })) }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: /Aktionen für/ }));
    await user.click(screen.getByRole('menuitem', { name: R.pauseUntil.open }));
    await user.type(screen.getByLabelText(R.pauseUntil.day), '2027-01-15');
    const detail = screen.getByRole('region', { name: 'Gartenpflege' });
    // The form's own button, beside the icon that pauses at once.
    await user.click(within(detail).getAllByRole('button', { name: R.action.pause }).at(-1) as HTMLElement);
    await waitFor(() => expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1', resumeOn: '2027-01-15' }));
  });

  it('a waiting index adjustment shows old and new price and confirms through update_recurring_schedule', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    const proposed = SCHEDULE('rsched_1', 'Gartenpflege', {
      indexation: { kind: 'percent', indexDate: '2026-11-01', percentBp: 250 },
      indexProposal: { indexDate: '2026-11-01', kind: 'percent', lines: [{ description: 'Gartenpflege', from: 42000, to: 43050 }] },
    });
    renderIt(
      base({
        list_recurring_schedules: ok({ schedules: [proposed] }),
        update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: proposed })),
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege: Aufklappen' }));
    const due = await screen.findByRole('region', { name: R.change.indexDue });
    expect(within(due).getByText(/430\.50/)).toBeInTheDocument();
    await user.click(within(due).getByRole('button', { name: R.change.indexConfirm }));
    await waitFor(() => expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1', patch: {}, confirmIndex: {} }));
  });

  it('what was typed into one Serie and left is not shown in the next one, nor in a new one (D315)', async () => {
    const user = userEvent.setup();
    renderIt(base({}, { change: 'off' }));
    const line = () => screen.getByPlaceholderText<HTMLInputElement>(R.form.lineDescriptionPlaceholder);
    const edit = async () => user.click(await screen.findByRole('button', { name: R.action.edit }));
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await edit();
    const stored = line().value;
    await user.type(line(), ' XYZ');
    await user.keyboard('{Escape}');
    await edit();
    expect(line()).toHaveValue(stored);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: R.new }));
    expect(line().value).not.toContain('XYZ');
  });
});

describe('Serien, W4: history, contract terms and own fields (US-A12.23, .24, .15)', () => {
  it('the detail lists who changed the Serie and the last notice day', async () => {
    const user = userEvent.setup();
    renderIt(
      base({
        list_members: ok({ members: [{ userId: 'user_1', actorId: 'studio', displayName: 'Nora Beispiel', email: null }, { userId: 'user_2', actorId: 'user_2', displayName: null, email: null }] }),
        get_recurring_schedule: ok({
          schedule: SCHEDULE('rsched_1', 'Gartenpflege'),
          runs: [],
          upcoming: [],
          history: [
            { action: 'recurring_schedule_created', actor: 'user_1', at: '2026-07-01T09:00:00.000Z' },
            { action: 'recurring_schedule_updated', actor: 'user_2', at: '2026-07-02T09:00:00.000Z' },
          ],
          contract: { termEnd: '2027-07-31', lastNoticeDay: '2027-07-01' },
        }),
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege: Aufklappen' }));
    expect(await screen.findByText(periodsDe.audit.action.recurring_schedule_updated)).toBeInTheDocument();
    expect(screen.getByText(periodsDe.audit.action.recurring_schedule_created)).toBeInTheDocument();
    expect(screen.getByText(/01\.07\.2027/)).toBeInTheDocument();
    // Who changed it is a person's name, never the stored id.
    expect(await screen.findByText('Nora Beispiel')).toBeInTheDocument();
    expect(screen.queryByText(/user_\d/)).toBeNull();
  });

  it('an end before the term asks again, naming the term, and confirm sends the reason', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(
      base({
        end_recurring_schedule: (input) =>
          (sent.push(input),
          input.confirm === true
            ? ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege', { status: 'ended' }) })
            : { status: 400, body: { ok: false, error: 'needs_confirmation', termEnd: '2027-07-31' } }),
      }),
    );
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: /Aktionen für/ }));
    await user.click(screen.getByRole('menuitem', { name: R.action.end }));
    const dialog = await screen.findByRole('dialog', { name: R.contract.endTitle });
    await user.click(within(dialog).getByRole('button', { name: R.action.end }));
    expect(await within(dialog).findByText(/31\.07\.2027/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: R.contract.endAnyway }));
    await waitFor(() => expect(sent[1]).toMatchObject({ scheduleId: 'rsched_1', confirm: true }));
  });

  it('own fields show in the detail and save through set_field_value', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(
      base({
        list_field_defs: ok({
          entityKind: 'recurring_schedule',
          fieldDefs: [
            { fieldDefId: 'cfd_1', entityKind: 'recurring_schedule', key: 'vertragsnummer', labelI18n: { 'de-CH': 'Vertragsnummer', en: 'Contract number' }, type: 'text', options: null, required: false, defaultValue: null, sort: 0, archived: false, draft: false },
          ],
        }),
        list_field_values: ok({ entityKind: 'recurring_schedule', entityId: 'rsched_1', values: [] }),
        set_field_value: (input) => (sent.push(input), ok({ fieldKey: 'vertragsnummer', cleared: false })),
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege: Aufklappen' }));
    const group = await screen.findByRole('region', { name: R.fields.title });
    await user.type(within(group).getByRole('textbox'), 'V-2026-7');
    await user.click(within(group).getByRole('button', { name: R.form.save }));
    await waitFor(() => expect(sent[sent.length - 1]).toMatchObject({ entityKind: 'recurring_schedule', entityId: 'rsched_1', fieldKey: 'vertragsnummer', value: 'V-2026-7' }));
  });
});

describe('Serien, W4: the CSV export (US-A12.35)', () => {
  it('semicolon CSV with integer Rappen and ISO dates; an empty list exports the header row', () => {
    expect(serienCsv([])).toBe('id;name;customer;interval;intervalCount;amountMinor;currency;nextRunDate;endDate;occurrencesDone;status\r\n');
    const csv = serienCsv([SCHEDULE('rsched_1', 'Gartenpflege; Lindenhof') as unknown as ScheduleDto]);
    const line = csv.split('\r\n')[1];
    expect(line).toBe('rsched_1;"Gartenpflege; Lindenhof";Atelier Feldmann GmbH;monthly;1;42000;;2026-12-01;;1;active');
  });

  it('a field a spreadsheet would run as a formula is defused; integers, negative ones too, stay as they are', () => {
    for (const lead of ['=1+1', '+41 44', '-A1', '@SUM(A1)', '\tTab', '\rCR']) {
      const csv = serienCsv([SCHEDULE('rsched_1', lead) as unknown as ScheduleDto]);
      expect(csv.split('\r\n')[1]?.split(';')[1]).toBe(`"'${lead}"`);
    }
    const negative = serienCsv([SCHEDULE('rsched_1', 'Gutschrift', { lines: [{ description: 'x', quantityMilli: 1000, unitPriceMinor: -5000 }] }) as unknown as ScheduleDto]);
    expect(negative.split('\r\n')[1]?.split(';')[5]).toBe('-5000');
  });
});
