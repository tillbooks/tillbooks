/**
 * The open Serie says what is true now: after a skip, an edit, an index adjustment and an act on a selection its panel is
 * read again, never left on the old day and amount; an answer that comes late for a Serie no longer open is dropped; a
 * paused Serie promises its next invoice only for after the resume; a delete asks first; and the focus stays on the
 * Serie that was acted on. Synthetic data; the engine is a small stateful fake.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { Recurring } from './Recurring';
import de from './messages.de-CH.json';
import en from './messages.en.json';

type Answer = RestResponse | Promise<RestResponse>;
type Canned = Record<string, Answer | ((input: Record<string, unknown>) => Answer)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refused = (error: string): RestResponse => ({ status: 422, body: { ok: false, error } });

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

type Serie = Omit<typeof SCHEDULE, 'lastOutcome'> & { lastOutcome: string | null; indexProposal?: unknown };

/** Two Serien whose detail and preview follow what the list row says, as the engine's do. */
function book(over: Canned = {}) {
  const serien: Record<string, Serie> = {
    rsched_1: { ...SCHEDULE },
    rsched_2: { ...SCHEDULE, id: 'rsched_2', name: 'Hecke schneiden', nextRunDate: '2026-09-15', occurrencesDone: 0, lastOutcome: null },
  };
  const of = (input: Record<string, unknown>) => serien[input.scheduleId as string] as Serie;
  const canned: Canned = {
    list_recurring_schedules: () => ok({ schedules: Object.values(serien).map((s) => ({ ...s })) }),
    list_saved_views: ok({ savedViews: [] }),
    list_contacts: ok({ contacts: [{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }] }),
    vat_codes: ok({ taxCodes: [] }),
    get_recurring_schedule: (input) => ok({ schedule: { ...of(input) }, runs: [], upcoming: [] }),
    preview_recurring_invoice: (input) => {
      const s = of(input);
      const minor = s.lines[0]?.unitPriceMinor ?? 0;
      return ok({ periodKey: s.nextRunDate, currency: 'CHF', lines: [], netMinor: minor, taxMinor: 0, totalMinor: minor, dueDate: null });
    },
    skip_recurring_period: (input) => {
      of(input).nextRunDate = '2026-10-01';
      return ok({ schedule: of(input), skip: {} });
    },
    ...over,
  };
  return { serien, canned };
}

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

type User = ReturnType<typeof userEvent.setup>;
const NAME = 'Gartenpflege Lindenhof';
const open = async (user: User, name = NAME) => user.click(await screen.findByRole('button', { name: `${name}: Aufklappen` }));
const next = () => screen.findByRole('group', { name: de.recurring.preview.title });

async function skip(user: User) {
  await user.click(await screen.findByRole('button', { name: de.recurring.skip.confirm }));
  const form = within(screen.getByRole('group', { name: /^Periode vom .* überspringen$/ }));
  await user.type(form.getByLabelText(de.recurring.skip.reason), 'Betriebsferien');
  await user.click(form.getByRole('button', { name: de.recurring.skip.confirm }));
}

/** An answer the test gives when it wants to. */
function later() {
  let give: (r: RestResponse) => void = () => undefined;
  const answer = new Promise<RestResponse>((resolve) => (give = resolve));
  return { answer, give };
}

const OWN_FIELD: Canned = {
  list_field_defs: ok({ fieldDefs: [{ fieldDefId: 'cfd_1', entityKind: 'recurring_schedule', key: 'halle', labelI18n: { 'de-CH': 'Halle', en: 'Hall' }, type: 'text', options: null, required: false, defaultValue: null, sort: 0, archived: false, draft: false }] }),
  list_field_values: ok({ values: [] }),
};
const hall = async () => within(await screen.findByRole('region', { name: de.recurring.fields.title })).getByRole('textbox');

describe('the open Serie after a write', () => {
  it('a skip: the panel names the new next day, not the skipped one', async () => {
    const user = userEvent.setup();
    renderIt(book().canned);
    await open(user);
    expect(await screen.findByText('Nächste Rechnung 01.09.2026')).toBeInTheDocument();
    await skip(user);
    expect(await screen.findByText('Nächste Rechnung 01.10.2026')).toBeInTheDocument();
    expect(screen.queryByText('Nächste Rechnung 01.09.2026')).toBeNull();
  });

  it('an edit: the panel shows the new amount', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    renderIt({
      ...canned,
      update_recurring_schedule: () => {
        (serien.rsched_1 as Serie).lines = [{ description: 'Gartenpflege', quantityMilli: 1000, unitPriceMinor: 45000, taxCode: 'UST81' }];
        return ok({ schedule: serien.rsched_1 });
      },
    });
    await open(user);
    expect(within(await next()).getByText('CHF 420.00')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: de.recurring.action.edit }));
    await user.click(screen.getByRole('button', { name: de.recurring.form.save }));
    await screen.findByText(de.recurring.saved);
    await waitFor(async () => expect(within(await next()).getByText('CHF 450.00')).toBeInTheDocument());
  });

  it('a confirmed index adjustment: the panel shows the new amount', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    (serien.rsched_1 as Serie).indexProposal = { indexDate: '2026-09-01', kind: 'percent', lines: [] };
    renderIt({
      ...canned,
      update_recurring_schedule: () => {
        const s = serien.rsched_1 as Serie;
        s.indexProposal = null;
        s.lines = [{ description: 'Gartenpflege', quantityMilli: 1000, unitPriceMinor: 42840, taxCode: 'UST81' }];
        return ok({ schedule: s });
      },
    });
    await open(user);
    await user.click(await screen.findByRole('button', { name: de.recurring.change.indexConfirm }));
    await waitFor(async () => expect(within(await next()).getByText('CHF 428.40')).toBeInTheDocument());
  });

  it('"Fällige bis" made the open Serie\'s invoice: the panel moves on to the next one', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    renderIt({
      ...canned,
      run_due_recurring: (input) => {
        if (input.dryRun !== true) (serien.rsched_1 as Serie).nextRunDate = '2026-10-01';
        return ok({ results: [{ scheduleId: 'rsched_1', periodKey: '2026-09-01', outcome: 'due', amountMinor: 42000 }], generated: 1 });
      },
    });
    await open(user);
    await screen.findByText('Nächste Rechnung 01.09.2026');
    await user.click(screen.getByRole('button', { name: de.recurring.more }));
    await user.click(screen.getByRole('menuitem', { name: de.recurring.due.open }));
    await user.type(screen.getByLabelText(de.recurring.due.until), '2026-09-30');
    await user.click(screen.getByRole('button', { name: de.recurring.due.show }));
    await user.click(await screen.findByRole('button', { name: de.recurring.due.make }));
    expect(await screen.findByText('Nächste Rechnung 01.10.2026')).toBeInTheDocument();
  });

  it('a late answer for a Serie no longer open never replaces the one that is', async () => {
    const user = userEvent.setup();
    const { canned } = book();
    const late = later();
    let reads = 0;
    const read = canned.get_recurring_schedule as (input: Record<string, unknown>) => RestResponse;
    renderIt({
      ...canned,
      // The second read of the first Serie (the one after its skip) hangs until the test answers it.
      get_recurring_schedule: (input) => (input.scheduleId === 'rsched_1' && (reads += 1) === 2 ? late.answer : read(input)),
    });
    await open(user);
    await screen.findByText('Nächste Rechnung 01.09.2026');
    await skip(user);
    await waitFor(() => expect(reads).toBe(2));
    await open(user, 'Hecke schneiden');
    expect(await screen.findByText('Nächste Rechnung 15.09.2026')).toBeInTheDocument();
    await act(async () => {
      late.give(read({ scheduleId: 'rsched_1' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByText('Nächste Rechnung 15.09.2026')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `${NAME}: Aufklappen` })).toBeInTheDocument();
  });

  it('a late answer never opens again a Serie the person closed', async () => {
    const user = userEvent.setup();
    const { canned } = book();
    const late = later();
    let reads = 0;
    const read = canned.get_recurring_schedule as (input: Record<string, unknown>) => RestResponse;
    renderIt({ ...canned, get_recurring_schedule: (input) => ((reads += 1) === 2 ? late.answer : read(input)) });
    await open(user);
    await screen.findByText('Nächste Rechnung 01.09.2026');
    await skip(user);
    await waitFor(() => expect(reads).toBe(2));
    await user.click(await screen.findByRole('button', { name: `${NAME}: Zuklappen` }));
    await act(async () => {
      late.give(read({ scheduleId: 'rsched_1' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole('group', { name: de.recurring.preview.title })).toBeNull();
  });

  it('an own field typed while another Serie is still opening is never saved to that one', async () => {
    const user = userEvent.setup();
    const { canned } = book();
    const late = later();
    const read = canned.get_recurring_schedule as (input: Record<string, unknown>) => RestResponse;
    renderIt({ ...canned, ...OWN_FIELD, get_recurring_schedule: (input) => (input.scheduleId === 'rsched_2' ? late.answer : read(input)) });
    await open(user);
    await hall();
    await open(user, 'Hecke schneiden');
    await user.type(await hall(), 'Halle 3');
    await act(async () => late.give(read({ scheduleId: 'rsched_2' })));
    await screen.findByText('Nächste Rechnung 15.09.2026');
    expect(await hall()).toHaveValue('');
    expect(within(screen.getByRole('region', { name: de.recurring.fields.title })).getByRole('button', { name: de.recurring.form.save })).toBeDisabled();
  });

  it('a Serie that cannot be read again closes, rather than stating the skipped day', async () => {
    const user = userEvent.setup();
    const { canned } = book();
    let reads = 0;
    const read = canned.get_recurring_schedule as (input: Record<string, unknown>) => RestResponse;
    renderIt({ ...canned, get_recurring_schedule: (input) => ((reads += 1) === 2 ? refused('store_busy') : read(input)) });
    await open(user);
    await screen.findByText('Nächste Rechnung 01.09.2026');
    await skip(user);
    // The skip stands and says so: «nothing was changed» would have the person skip a second period.
    expect(await screen.findByText(`Die Periode vom 01.09.2026 wird nicht verrechnet. ${de.recurring.notReadAgain}`)).toBeInTheDocument();
    expect(screen.queryByText(/nichts geändert/)).toBeNull();
    expect(screen.queryByText('Nächste Rechnung 01.09.2026')).toBeNull();
  });

  it('an own field typed but not saved stays through a skip of the same Serie, and is gone in another one', async () => {
    const user = userEvent.setup();
    const { canned } = book();
    renderIt({
      ...canned,
      ...OWN_FIELD,
    });
    await open(user);
    await user.type(await hall(), 'Halle 3');
    await skip(user);
    await screen.findByText('Nächste Rechnung 01.10.2026');
    expect(await hall()).toHaveValue('Halle 3');
    await open(user, 'Hecke schneiden');
    await screen.findByText('Nächste Rechnung 15.09.2026');
    expect(await hall()).toHaveValue('');
  });
});

describe('the focus after a skip', () => {
  it('stays on the skip control of the same Serie', async () => {
    const user = userEvent.setup();
    renderIt(book().canned);
    await open(user);
    await skip(user);
    await screen.findByText('Nächste Rechnung 01.10.2026');
    await waitFor(() => expect(screen.getByRole('button', { name: de.recurring.skip.confirm })).toHaveFocus());
  });

  it('goes to the row when the skip was the last period and the control is gone', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    renderIt({
      ...canned,
      skip_recurring_period: () => {
        (serien.rsched_1 as Serie).status = 'ended';
        return ok({ schedule: serien.rsched_1, skip: {} });
      },
    });
    await open(user);
    await skip(user);
    await waitFor(() => expect(screen.getByRole('button', { name: `${NAME}: Zuklappen` })).toHaveFocus());
  });
});

describe('a paused Serie', () => {
  it('says that its next invoice comes only after the resume, in both languages', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    (serien.rsched_1 as Serie).status = 'paused';
    renderIt(canned);
    await open(user);
    expect(within(await next()).getByText('Nächste Rechnung 01.09.2026, erst nach dem Weiterführen')).toBeInTheDocument();
    expect(en.recurring.preview.nextPaused).toBe('Next invoice {date}, only once resumed');
  });
});

describe('deleting a Serie that never ran', () => {
  it('asks first; Abbrechen deletes nothing, the confirm deletes once', async () => {
    const user = userEvent.setup();
    const { serien, canned } = book();
    const sent: Record<string, unknown>[] = [];
    renderIt({
      ...canned,
      delete_recurring_schedule: (input) => {
        sent.push(input);
        delete serien.rsched_2;
        return ok({ deleted: 'rsched_2' });
      },
    });
    await open(user, 'Hecke schneiden');
    const ask = async () => {
      await user.click(await screen.findByRole('button', { name: 'Aktionen für Hecke schneiden' }));
      await user.click(screen.getByRole('menuitem', { name: de.recurring.action.delete }));
      return within(await screen.findByRole('alertdialog', { name: 'Serie «Hecke schneiden» löschen?' }));
    };
    await user.click((await ask()).getByRole('button', { name: de.recurring.form.cancel }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent).toHaveLength(0);
    await user.click((await ask()).getByRole('button', { name: de.recurring.action.delete }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ scheduleId: 'rsched_2' });
    expect(await screen.findByText(de.recurring.deleted)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
