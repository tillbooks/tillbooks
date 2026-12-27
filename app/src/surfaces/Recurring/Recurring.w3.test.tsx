/**
 * D234 W3 in the Serie detail: the preview of the next invoice and the next runs (US-A12.27). Synthetic data; copy
 * read through the catalogue.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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
  it('the open Serie shows the next invoice with its VAT and total, then three dates, a skipped one in words', async () => {
    const user = userEvent.setup();
    const later = ['2026-11-01', '2026-12-01', '2027-01-01'].map((day) => ({ periodKey: day, dueOn: day, outcome: 'due', amountMinor: 42000, periodText: '' }));
    renderIt(base({ get_recurring_schedule: ok({ schedule: SCHEDULE, runs: [], upcoming: [...UPCOMING, ...later] }) }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    const preview = await screen.findByRole('group', { name: de.recurring.preview.title });
    expect(within(preview).getByText('Nächste Rechnung 01.09.2026')).toBeInTheDocument();
    expect(within(preview).getByText('Gartenpflege, September 2026')).toBeInTheDocument();
    expect(within(preview).getByText('34.02')).toBeInTheDocument();
    expect(within(preview).getByText('Total, zahlbar bis 01.10.2026')).toBeInTheDocument();
    expect(within(preview).getByText('CHF 454.02')).toBeInTheDocument();
    // The next invoice's own day is not said again, and three dates are enough.
    const after = screen.getByText(de.recurring.upcoming.after).closest('p');
    expect(after?.textContent).toMatch(/^Danach01\.10\.2026 Ausgelassen01\.11\.2026 420\.0001\.12\.2026 420\.00$/);
    // Nothing ran yet, so no heading stands over an empty list.
    expect(screen.queryByText(de.recurring.history.title)).toBeNull();
  });

  it('a period whose document is made already is no date to come', async () => {
    const user = userEvent.setup();
    const made = [
      { periodKey: '2026-06-01', dueOn: '2026-06-01', outcome: 'discarded' },
      { periodKey: '2026-07-01', dueOn: '2026-07-01', outcome: 'issued', documentId: 'document_1' },
      { periodKey: '2026-08-01', dueOn: '2026-08-01', outcome: 'due', waiting: true, amountMinor: 47000, documentId: 'document_2' },
    ];
    renderIt(base({ get_recurring_schedule: ok({ schedule: SCHEDULE, runs: [], upcoming: [...made, ...UPCOMING] }) }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    const after = (await screen.findByText(de.recurring.upcoming.after)).closest('p');
    expect(after?.textContent).toBe('Danach01.10.2026 Ausgelassen');
  });

  it('runs of one amount say it once', async () => {
    const user = userEvent.setup();
    const runs = ['2026-09-01', '2026-10-01', '2026-11-01'].map((day) => ({ periodKey: day, dueOn: day, outcome: 'due', amountMinor: 42000, periodText: '' }));
    renderIt(base({ get_recurring_schedule: ok({ schedule: SCHEDULE, runs: [], upcoming: runs }) }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    expect(await screen.findByText('420.00 netto je Rechnung')).toBeInTheDocument();
  });

  it('pause, skip and copy are icons with their words, on the open Serie only', async () => {
    const user = userEvent.setup();
    renderIt(base());
    await screen.findByText('Gartenpflege Lindenhof');
    expect(screen.queryByRole('button', { name: /^(Pausieren|Überspringen|Duplizieren)$|Aktionen für/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    for (const name of ['Pausieren', 'Überspringen', 'Duplizieren']) {
      const button = await screen.findByRole('button', { name });
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent).toBe('');
    }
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
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: /Aktionen für/ }));
    expect(screen.queryByRole('menuitem', { name: de.recurring.action.delete })).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: de.recurring.action.duplicate }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1' });
    expect(typeof sent[0]?.idempotencyKey).toBe('string');
    await user.click(await screen.findByRole('button', { name: 'Neu, nie gelaufen: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: 'Aktionen für Neu, nie gelaufen' }));
    expect(screen.getByRole('menuitem', { name: de.recurring.action.delete })).toBeInTheDocument();
  });

  it('a refused preview says why instead of a figure', async () => {
    const user = userEvent.setup();
    renderIt(base({ preview_recurring_invoice: { status: 400, body: { ok: false, error: 'invalid_input', field: 'lines[1].taxCode' } } }));
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    const preview = await screen.findByRole('region', { name: de.recurring.preview.title });
    expect(within(preview).getByRole('alert')).toBeInTheDocument();
  });
});
