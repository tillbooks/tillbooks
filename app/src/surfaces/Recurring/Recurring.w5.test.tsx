/**
 * D234 W5 in the Serien editor: the field "Perioden im Voraus" (US-A12.38, row cyc-prebill), shown only while the
 * workspace setting `recurring.prebill` is on (off by default), sent as `prebillPeriods`. Synthetic data; copy read
 * through the catalogue.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { Recurring } from './Recurring';
import de from './messages.de-CH.json';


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

const prebillSetting = (value: string) => (input: Record<string, unknown>) =>
  ok({ setting: { value: input.key === 'recurring.prebill' ? value : 'bill' } });

describe('Serien, W5: "Perioden im Voraus" (US-A12.38, recurring.prebill)', () => {
  it('is hidden while the setting is off (the default)', async () => {
    const user = userEvent.setup();
    renderIt(base({ settings_get: prebillSetting('off') }));
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: R.action.edit }));
    await screen.findByRole('button', { name: R.form.save });
    expect(screen.queryByLabelText(R.form.prebillPeriods)).toBeNull();
  });

  it('on, the editor shows the field and sends prebillPeriods', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(
      base({
        settings_get: prebillSetting('on'),
        update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE('rsched_1', 'Gartenpflege', { prebillPeriods: 3 }) })),
      }),
    );
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: R.action.edit }));
    const field = await screen.findByLabelText(R.form.prebillPeriods);
    await user.clear(field);
    await user.type(field, '3');
    await user.click(screen.getByRole('button', { name: R.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0]?.patch as Record<string, unknown>).prebillPeriods).toBe(3);
  });
});
