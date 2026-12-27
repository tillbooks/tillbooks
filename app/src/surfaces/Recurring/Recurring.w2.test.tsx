/**
 * D234 W2 in the Serien list and editor: the billing timing and every N periods on save (US-A12.7, US-A12.17),
 * weekly hidden behind its form option, a change from a day (US-A12.21), skipping the next period with a reason
 * (US-A12.19), the resume question under `recurring.resume_missed = ask` (US-A12.18), and "Fällige bis" listing
 * through a dry run before it makes anything (US-A12.20). Synthetic data.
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
import { bookToday } from '../../lib/bookDay';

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
    renderIt({ ...base(), list_recurring_schedules: ok({ schedules: [SCHEDULE({ autoIssue: true })] }), update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE() })) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
    const price = screen.getByLabelText(de.recurring.form.linePrice);
    await user.clear(price);
    await user.type(price, '450.00');
    await user.type(screen.getByLabelText(de.recurring.form.effectiveFrom), '2027-01-01');
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.effectiveFrom).toBe('2027-01-01');
    expect(sent[0]?.autoIssueRead).toBe(true);
    const patch = sent[0]?.patch as Record<string, unknown>;
    expect(patch.interval).toBeUndefined();
    expect((patch.lines as { unitPriceMinor: number }[])[0]?.unitPriceMinor).toBe(45000);
  });

  it('what the Serie had and the form shows empty is cleared: end, number of runs, due days, name and notes', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    const bound = SCHEDULE({ endDate: '2027-07-31', maxOccurrences: 12, notes: 'Schlüssel beim Hauswart' });
    renderIt({ ...base(), list_recurring_schedules: ok({ schedules: [bound] }), update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: bound })) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
    await user.clear(screen.getByDisplayValue('Gartenpflege Lindenhof'));
    for (const field of ['endDate', 'maxOccurrences', 'dueDays', 'notes'] as const) await user.clear(screen.getByLabelText(de.recurring.form[field]));
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.patch).toMatchObject({ endDate: null, maxOccurrences: null, dueDays: null, name: null, notes: null });
  });

  it('what was empty and stays empty is not sent', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({ ...base(), update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: SCHEDULE() })) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const patch = sent[0]?.patch as Record<string, unknown>;
    expect([patch.endDate, patch.maxOccurrences, patch.notes]).toEqual([undefined, undefined, undefined]);
    expect(patch.dueDays).toBe(30);
  });

  it('sends a switch only where the form changed it; a held sending is stored as the form shows it, and turned on only by its own question', async () => {
    const saved = async (over: Record<string, unknown>, act?: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) => {
      const user = userEvent.setup();
      const sent: Record<string, unknown>[] = [];
      const serie = SCHEDULE(over);
      const page = renderIt({ ...base(), list_recurring_schedules: ok({ schedules: [serie] }), update_recurring_schedule: (input) => (sent.push(input), ok({ schedule: serie })) });
      await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
      await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
      await act?.(user);
      await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
      await waitFor(() => expect(sent).toHaveLength(1));
      page.unmount();
      const { autoIssue, autoSend } = sent[0]?.patch as { autoIssue?: boolean; autoSend?: boolean };
      return [autoIssue, autoSend, sent[0]?.autoIssueRead];
    };
    expect(await saved({})).toEqual([undefined, undefined, undefined]);
    expect(await saved({ autoIssue: true, autoSend: true })).toEqual([true, undefined, true]);
    expect(await saved({ autoIssue: true, autoSend: true, sendHeldFor: 'nobody_allowed' })).toEqual([true, false, true]);
    expect(
      await saved({ autoIssue: true, autoSend: true, sendHeldFor: 'nobody_allowed' }, async (user) => {
        await chooseOption(user, de.recurring.form.autoSend, 'on');
        await user.click(screen.getByRole('button', { name: de.recurring.form.autoSendOn }));
      }),
    ).toEqual([true, true, true]);
    expect(await saved({ autoIssue: true, autoSend: true }, (user) => chooseOption(user, de.recurring.form.autoSend, 'off'))).toEqual([true, false, true]);
    expect(await saved({ autoIssue: true, autoSend: true }, (user) => user.click(screen.getByRole('checkbox', { name: de.recurring.form.autoIssue })))).toEqual([false, false, true]);
  });

  it('a new rhythm while a run is due says before saving what it leaves out; a note alone does not', async () => {
    const user = userEvent.setup();
    const due = SCHEDULE({ anchorDate: '2020-05-01', nextRunDate: '2020-05-01' });
    renderIt({ ...base(), list_recurring_schedules: ok({ schedules: [due] }) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
    await user.type(screen.getByLabelText(de.recurring.form.notes), 'Schlüssel beim Hauswart');
    expect(screen.queryByText(/offenen Perioden/)).toBeNull();
    const every = screen.getByLabelText(de.recurring.form.intervalCount);
    await user.clear(every);
    await user.type(every, '3');
    expect(screen.getByText('Der neue Rhythmus lässt die offenen Perioden ab 01.05.2020 weg. Erstelle ihre Rechnungen zuerst.')).toBeInTheDocument();
    await user.clear(every);
    await user.type(every, '1');
    expect(screen.queryByText(/offenen Perioden/)).toBeNull();
  });

  it.each([
    ['paused', { status: 'paused', nextRunDate: '2020-05-01' }, 1],
    ['behind its end', { endDate: '2020-04-30', nextRunDate: '2020-05-01' }, 0],
    ['due today, and the new rhythm bills today itself', { anchorDate: 'today', nextRunDate: 'today' }, 0],
    ['not due yet', { nextRunDate: '2999-05-01' }, 0],
  ])('a Serie that is %s: the notice is there only when something is left out', async (_name, over, shown) => {
    const user = userEvent.setup();
    const schedule = () => SCHEDULE(Object.fromEntries(Object.entries({ anchorDate: '2020-05-01', ...over }).map(([k, v]) => [k, v === 'today' ? bookToday() : v])));
    renderIt({ ...base(), list_recurring_schedules: () => ok({ schedules: [schedule()] }) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.action.edit }));
    const every = screen.getByLabelText(de.recurring.form.intervalCount);
    await user.clear(every);
    await user.type(every, '3');
    expect(screen.queryAllByText(/offenen Perioden/)).toHaveLength(shown);
    // A change from a day on keeps the rhythm.
    await user.type(screen.getByLabelText(de.recurring.form.effectiveFrom), '2027-01-01');
    expect(screen.queryByText(/offenen Perioden/)).toBeNull();
  });

  it('skips the next period with a reason', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    renderIt({ ...base(), skip_recurring_period: (input) => (sent.push(input), ok({ schedule: SCHEDULE(), skip: {} })) });
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: de.recurring.skip.confirm }));
    const form = within(screen.getByRole('group', { name: 'Periode vom 01.09.2026 überspringen' }));
    await user.type(form.getByLabelText(de.recurring.skip.reason), 'Betriebsferien');
    await user.click(form.getByRole('button', { name: de.recurring.skip.confirm }));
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
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${de.recurring.action.resume}`) }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: de.recurring.resume.skip }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.missed).toBe('skip');
    view.unmount();

    sent.length = 0;
    renderIt(canned); // no setting read: today's behaviour, no question
    await user.click(await screen.findByRole('button', { name: 'Gartenpflege Lindenhof: Aufklappen' }));
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${de.recurring.action.resume}`) }));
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
    await user.click(await screen.findByRole('button', { name: de.recurring.more }));
    await user.click(screen.getByRole('menuitem', { name: de.recurring.due.open }));
    await user.type(screen.getByLabelText(de.recurring.due.until), '2026-09-01');
    await user.click(screen.getByRole('button', { name: de.recurring.due.show }));
    // The due list sorts and never filters: the run makes every row of it.
    const due = await screen.findByRole('table', { name: de.recurring.due.open });
    expect(within(due).getByRole('button', { name: new RegExp(`^${de.recurring.col.amount}`) })).toBeInTheDocument();
    expect(within(due).queryByRole('button', { name: /^Filter / })).toBeNull();
    // The period in the due list, beside the row's own next run.
    await waitFor(() => expect(screen.getAllByText('01.09.2026')).toHaveLength(2));
    await user.click(screen.getByRole('button', { name: de.recurring.due.make }));
    expect(await screen.findByText(de.recurring.due.confirm.replace('{n}', '25'))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.recurring.due.makeAnyway }));
    await waitFor(() => expect(sent.at(-1)?.confirm).toBe(true));
    expect(sent[0]).toMatchObject({ until: '2026-09-01', dryRun: true });
  });
});
