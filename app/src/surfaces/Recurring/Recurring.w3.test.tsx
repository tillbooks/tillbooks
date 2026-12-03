/**
 * D234 W3 in the Serie detail: the preview of the next invoice and the next runs (US-A12.27). Synthetic data; copy
 * read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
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

const SCHEDULE = {
  id: 'rsched_1',
  name: 'Gartenpflege Lindenhof',
  contactId: 'contact_1',
  contactName: 'Gärtnerei Lindenhof',
  lines: [{ description: 'Gartenpflege', quantityMilli: 1000, unitPriceMinor: 42000, taxCode: 'UST81' }],
  currency: null,
  notes: null,
  dueDays: 30,
  interval: 'monthly',
  customDays: null,
  anchorDate: '2026-08-01',
  nextRunDate: '2026-09-01',
  endDate: null,
  maxOccurrences: null,
  occurrencesDone: 1,
  autoIssue: false,
  status: 'active',
  billingTiming: 'advance',
  intervalCount: 1,
  pendingChange: null,
  lastOutcome: 'drafted',
  lastError: null,
};

const PREVIEW = {
  periodKey: '2026-09-01',
  currency: 'CHF',
  lines: [{ description: 'Gartenpflege, September 2026', quantityMilli: 1000, unitPriceMinor: 42000, taxCode: 'UST81', netMinor: 42000, taxMinor: 3402 }],
  netMinor: 42000,
  taxMinor: 3402,
  totalMinor: 45402,
  dueDate: '2026-10-01',
};
const UPCOMING = [
  { periodKey: '2026-09-01', dueOn: '2026-09-01', outcome: 'due', amountMinor: 42000, periodText: 'September 2026' },
  { periodKey: '2026-10-01', dueOn: '2026-10-01', outcome: 'skipped', reason: 'Betriebsferien', periodText: 'Oktober 2026' },
];

const base = (over: Canned = {}): Canned => ({
  list_recurring_schedules: ok({ schedules: [SCHEDULE] }),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }] }),
  vat_codes: ok({ taxCodes: [] }),
  get_recurring_schedule: ok({ schedule: SCHEDULE, runs: [], upcoming: UPCOMING }),
  preview_recurring_invoice: ok(PREVIEW),
  ...over,
});

const renderIt = (canned: Canned) =>
  render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Recurring />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );

describe('Serien, W3: the preview and the next runs (US-A12.27)', () => {
  it('the detail shows the next invoice with its VAT and total, and the next runs with a skipped one', async () => {
    const user = userEvent.setup();
    renderIt(base());
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof' }));
    const preview = await screen.findByRole('region', { name: de.recurring.preview.title });
    expect(within(preview).getByText('Gartenpflege, September 2026')).toBeInTheDocument();
    expect(within(preview).getByText(/454\.02/)).toBeInTheDocument();
    expect(screen.getByText('September 2026')).toBeInTheDocument();
    expect(screen.getByText(de.recurring.upcoming.skipped)).toBeInTheDocument();
  });

  it('US-A12.16: a never-run Serie offers Delete, one that ran does not; Duplicate sends a keyed copy', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt(
      base({
        list_recurring_schedules: ok({ schedules: [SCHEDULE, { ...SCHEDULE, id: 'rsched_2', name: 'Neu, nie gelaufen', occurrencesDone: 0, lastOutcome: null }] }),
        duplicate_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE, duplicatedFrom: 'rsched_1' })),
      }),
    );
    const menus = await screen.findAllByRole('button', { name: /Aktionen für/ });
    await user.click(menus[0] as HTMLElement);
    expect(screen.queryByRole('menuitem', { name: de.recurring.action.delete })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: de.recurring.action.duplicate }));
    expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1' });
    expect(typeof sent[0]?.idempotencyKey).toBe('string');
    await user.click((await screen.findAllByRole('button', { name: /Aktionen für/ }))[1] as HTMLElement);
    expect(screen.getByRole('menuitem', { name: de.recurring.action.delete })).toBeInTheDocument();
  });

  it('a refused preview says why instead of a figure', async () => {
    const user = userEvent.setup();
    renderIt(base({ preview_recurring_invoice: { status: 400, body: { ok: false, error: 'invalid_input', field: 'lines[1].taxCode' } } }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof' }));
    const preview = await screen.findByRole('region', { name: de.recurring.preview.title });
    expect(within(preview).getByRole('alert')).toBeInTheDocument();
  });
});
