/**
 * G1 re-cut v3.1 (point 2, point 3): the Serien editor sends each stored template line with its id and, while its unit
 * is unchanged, the full unit triple, so a save of a Serie in a non-stock unit is never a false refusal and keeps the
 * stamp of exactly that line. A unit typed over drops the factor (the engine then wants the live triple). Synthetic
 * data; copy read through the catalogue.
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

const BOX = { id: 'rtline_1', itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1 };
const PIECE = { id: 'rtline_2', itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece' };

async function saveEdit(over: Canned = {}): Promise<Record<string, unknown>[]> {
  const user = userEvent.setup();
  const sent: Record<string, unknown>[] = [];
  const schedule = SCHEDULE('rsched_1', 'Getränke', { lines: [BOX, PIECE] });
  renderIt(
    base({
      list_recurring_schedules: ok({ schedules: [schedule] }),
      get_recurring_schedule: ok({ schedule, runs: [], upcoming: [] }),
      update_recurring_schedule: (input) => (sent.push(input), ok({ schedule })),
      ...over,
    }),
  );
  await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
  await user.click(await screen.findByRole('button', { name: R.action.edit }));
  await user.click(await screen.findByRole('button', { name: R.form.save }));
  await waitFor(() => expect(sent).toHaveLength(1));
  return (sent[0]?.patch as { lines: Record<string, unknown>[] }).lines;
}

describe('Serien, G1 v3.1: a template line travels with its id and its triple', () => {
  it('sends id, unit, unitNum and unitDen of a stamped line, and the id of a line in the stock unit', async () => {
    const lines = await saveEdit();
    expect(lines[0]).toMatchObject({ id: 'rtline_1', itemId: 'item_1', unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, quantityMilli: 2000 });
    expect(lines[1]).toMatchObject({ id: 'rtline_2', itemId: 'item_1', unit: 'piece', unitPriceMinor: 100 });
    expect(lines[1]).not.toHaveProperty('unitNum');
  });
});

describe('Serien, G1 r6 F2: a line in the stock unit sends the stock unit at 1/1', () => {
  it('sends unit = the item stock unit with unitNum 1 and unitDen 1 for an item line with no unit and no id (a Serie saved before units went on)', async () => {
    const PLAIN = { itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' };
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    const schedule = SCHEDULE('rsched_1', 'Getränke', { lines: [PLAIN] });
    renderIt(
      base({
        list_items: ok({ items: [{ id: 'item_1', name: 'Mineral 1 l', unit: 'piece', defaultTaxCode: 'UST81' }] }),
        list_recurring_schedules: ok({ schedules: [schedule] }),
        get_recurring_schedule: ok({ schedule, runs: [], upcoming: [] }),
        update_recurring_schedule: (input) => (sent.push(input), ok({ schedule })),
      }),
    );
    await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
    await user.click(await screen.findByRole('button', { name: R.action.edit }));
    await user.click(await screen.findByRole('button', { name: R.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const lines = (sent[0]?.patch as { lines: Record<string, unknown>[] }).lines;
    expect(lines[0]).toMatchObject({ itemId: 'item_1', unit: 'piece', unitNum: 1, unitDen: 1, unitPriceMinor: 100 });
    expect(lines[0]).not.toHaveProperty('id');
  });
});

/**
 * Design v4.4 section 6 (F4, N4, v4.3 R1): the Serie editor on the one contract. A stateful fake stores what the save
 * sends and answers it on the next read, so each test is a round trip: read, save, read, save.
 */
describe('Serien, G1 v4.4: the round trip on the one Studio contract', () => {
  const unitsAnswer = (enabled: boolean) => ok({ itemId: 'item_1', enabled, stockUnit: 'piece', units: [{ unit: 'box', num: 12, den: 1, gtin: null }], pointers: {} });

  async function roundTrip(lines: Record<string, unknown>[], enabled: boolean, edit?: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[][] = [];
    const listed: string[] = [];
    let schedule = SCHEDULE('rsched_1', 'Getränke', { lines });
    renderIt(
      base({
        list_items: ok({ items: [{ id: 'item_1', name: 'Mineral 1 l', unit: 'piece', defaultTaxCode: 'UST81' }] }),
        list_recurring_schedules: () => ok({ schedules: [schedule] }),
        get_recurring_schedule: () => ok({ schedule, runs: [], upcoming: [] }),
        item_unit_list: (input) => (listed.push(String(input.itemId)), unitsAnswer(enabled)),
        update_recurring_schedule: (input) => {
          const patch = (input.patch as { lines: Record<string, unknown>[] }).lines;
          sent.push(patch);
          // The engine stores what it was sent (a whole stamp, or the text with no factor); the read answers it.
          schedule = SCHEDULE('rsched_1', 'Getränke', { lines: patch.map(({ fillFromItem: _f, ...l }) => l) });
          return ok({ schedule });
        },
      }),
    );
    for (let round = 0; round < 2; round += 1) {
      // The Serie stays open after the save, so only the first round opens it.
      if (round === 0) await user.click((await screen.findAllByRole('button', { name: /: Aufklappen$/ }))[0] as HTMLElement);
      await user.click(await screen.findByRole('button', { name: R.action.edit }));
      if (round === 0 && edit !== undefined) await edit(user);
      await user.click(await screen.findByRole('button', { name: R.form.save }));
      await waitFor(() => expect(sent).toHaveLength(round + 1));
    }
    return { sent, listed };
  }

  it('units on: a label line read with its id goes back as read, no factor and no unit read (shape 1, B9l)', async () => {
    const LABEL = { id: 'rtline_1', itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unit: 'box' };
    const { sent, listed } = await roundTrip([LABEL], true);
    expect(sent[0]?.[0]).toMatchObject({ id: 'rtline_1', unit: 'box', unitPriceMinor: 1200, quantityMilli: 2000 });
    expect(sent[0]?.[0]).not.toHaveProperty('unitNum');
    expect(sent[1]).toEqual(sent[0]);
    expect(listed).toEqual([]);
  });

  it('units on: a typed unit with no stamp travels with its live factor from item_unit_list (F4, A5); an unknown name as text (A10)', async () => {
    const NO_ID = { itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unit: 'box' };
    const MONTH = { itemId: 'item_1', description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 4500, taxCode: 'UST81', unit: 'Monat' };
    const { sent, listed } = await roundTrip([NO_ID, MONTH], true);
    expect(sent[0]?.[0]).toMatchObject({ itemId: 'item_1', unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200 });
    expect(sent[0]?.[1]).toMatchObject({ itemId: 'item_1', unit: 'Monat', unitPriceMinor: 4500 });
    expect(sent[0]?.[1]).not.toHaveProperty('unitNum');
    expect(listed.length).toBeGreaterThan(0);
    // The second save reads the box back as a stamp and sends it whole.
    expect(sent[1]?.[0]).toMatchObject({ unit: 'box', unitNum: 12, unitDen: 1 });
  });

  it('units off with the units still defined: read, save, read, save: the same lines, no factor ever sent (N4, D278)', async () => {
    const LABEL = { itemId: 'item_1', description: 'Mineral 1 l', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81', unit: 'box' };
    const { sent } = await roundTrip([LABEL], false);
    expect(sent[0]?.[0]).toMatchObject({ itemId: 'item_1', unit: 'box', unitPriceMinor: 1200, quantityMilli: 2000 });
    expect(sent[0]?.[0]).not.toHaveProperty('unitNum');
    expect(sent[1]).toEqual(sent[0]);
  });
});
