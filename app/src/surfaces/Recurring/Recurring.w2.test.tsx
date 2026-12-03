/**
 * D234 W2 in the Serien list and editor: the billing timing and every N periods on save (US-A12.7, US-A12.17),
 * weekly hidden behind its form option, a change from a day (US-A12.21), skipping the next period with a reason
 * (US-A12.19), the resume question under `recurring.resume_missed = ask` (US-A12.18), and "Fällige bis" listing
 * through a dry run before it makes anything (US-A12.20). Synthetic data.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { Recurring } from './Recurring';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const SCHEDULE = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

const TAX_CODES = [{ code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatzsteuer 8.1%', active: true }];

const base = (): Canned => ({
  list_recurring_schedules: ok({ schedules: [SCHEDULE()] }),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }] }),
  vat_codes: ok({ taxCodes: TAX_CODES }),
  get_recurring_schedule: ok({ schedule: SCHEDULE(), runs: [] }),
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

async function chooseOption(user: ReturnType<typeof userEvent.setup>, comboName: string, value: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboName }));
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with data-value ${value}`);
  await user.click(option);
}

describe('Serien, W2', () => {
  it('a new Serie sends the timing and every N periods; weekly is not offered', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({ ...base(), create_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE() })) });
    await user.click(await screen.findByRole('button', { name: de.recurring.new }));
    await chooseOption(user, de.recurring.form.customer, 'contact_1');
    await user.type(screen.getByLabelText(de.recurring.form.linePrice), '420.00');
    await chooseOption(user, de.recurring.form.billingTiming, 'arrears');
    const count = screen.getByLabelText(de.recurring.form.intervalCount);
    await user.clear(count);
    await user.type(count, '2');
    await user.click(screen.getByRole('combobox', { name: de.recurring.form.interval }));
    expect(screen.getAllByRole('option').map((o) => o.getAttribute('data-value'))).not.toContain('weekly');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.billingTiming).toBe('arrears');
    expect(sent[0]?.intervalCount).toBe(2);
  });

  it('an edit with "Gilt ab" stores one change from that day and sends no cadence', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({ ...base(), update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE() })) });
    await user.click(await screen.findByRole('button', { name: 'Aktionen für Gartenpflege Lindenhof' }));
    await user.click(screen.getByRole('menuitem', { name: de.recurring.action.edit }));
    const price = screen.getByLabelText(de.recurring.form.linePrice);
    await user.clear(price);
    await user.type(price, '450.00');
    await user.type(screen.getByLabelText(de.recurring.form.effectiveFrom), '2027-01-01');
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.effectiveFrom).toBe('2027-01-01');
    const patch = sent[0]?.patch as Record<string, unknown>;
    expect(patch.interval).toBeUndefined();
    expect((patch.lines as { unitPriceMinor: number }[])[0]?.unitPriceMinor).toBe(45000);
  });

  it('skips the next period with a reason', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({ ...base(), skip_recurring_period: (input) => (sent.push(input), ok({ schedule: SCHEDULE(), skip: {} })) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.skip.open.replace('{date}', '01.09.2026') }));
    await user.type(screen.getByLabelText(de.recurring.skip.reason), 'Betriebsferien');
    await user.click(screen.getByRole('button', { name: de.recurring.skip.confirm }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ scheduleId: 'rsched_1', period: '2026-09-01', reason: 'Betriebsferien' });
    expect(typeof sent[0]?.idempotencyKey).toBe('string');
  });

  it('resume asks about the missed periods only under ask', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    const canned = {
      ...base(),
      list_recurring_schedules: ok({ schedules: [SCHEDULE({ status: 'paused' })] }),
      resume_recurring_schedule: (input: Record<string, unknown>) => (sent.push(input), ok({ schedule: SCHEDULE(), missed: { choice: 'skip', count: 2, periods: [] } })),
    };
    const view = renderIt({ ...canned, settings_get: ok({ setting: { value: 'ask' } }) });
    await user.click(await screen.findByRole('button', { name: 'Aktionen für Gartenpflege Lindenhof' }));
    await user.click(screen.getByRole('menuitem', { name: de.recurring.action.resume }));
    await user.click(await screen.findByRole('button', { name: de.recurring.resume.skip }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.missed).toBe('skip');
    view.unmount();

    sent.length = 0;
    renderIt(canned); // no setting read: today's behaviour, no question
    await user.click(await screen.findByRole('button', { name: 'Aktionen für Gartenpflege Lindenhof' }));
    await user.click(screen.getByRole('menuitem', { name: de.recurring.action.resume }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.missed).toBeUndefined();
  });

  it('"Fällige bis" lists through a dry run, then makes them, confirming a big batch', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({
      ...base(),
      run_due_recurring: (input) => {
        sent.push(input);
        if (input.dryRun === true) return ok({ results: [{ scheduleId: 'rsched_1', periodKey: '2026-09-01', outcome: 'due', amountMinor: 42000 }], generated: 0 });
        if (input.confirm !== true) return { status: 422, body: { ok: false, error: 'needs_confirmation', count: 25, limit: 20 } };
        return ok({ results: [], generated: 25 });
      },
    });
    await user.click(await screen.findByRole('button', { name: de.recurring.due.open }));
    await user.type(screen.getByLabelText(de.recurring.due.until), '2026-09-01');
    await user.click(screen.getByRole('button', { name: de.recurring.due.show }));
    // The period in the due list, beside the row's own next run.
    await waitFor(() => expect(screen.getAllByText('01.09.2026')).toHaveLength(2));
    await user.click(screen.getByRole('button', { name: de.recurring.due.make }));
    expect(await screen.findByText(de.recurring.due.confirm.replace('{n}', '25'))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.recurring.due.makeAnyway }));
    await waitFor(() => expect(sent.at(-1)?.confirm).toBe(true));
    expect(sent[0]).toMatchObject({ until: '2026-09-01', dryRun: true });
  });
});
