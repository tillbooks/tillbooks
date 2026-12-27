/**
 * D239 (area 09, B01): the Zeit screen's picks, one test per row id. The harness is the Time suite's own (a canned
 * transport, the catalogue for every string). All names are synthetic.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, within, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import Time from './index';
import { useKeptForm } from '../../lib/useKeptForm';
import { EntryForm } from './EntryForm';
import { RateCards } from './RateCards';
import de from './messages.de-CH.json';
import { useMountedLists } from '../../lib/columnLayout';

type CannedHandler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

type Asked = Array<{ action: string; input: Record<string, unknown> }>;

function fakeTransport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const ENTRY = (over: Record<string, unknown> = {}) => ({
  id: 'te_1',
  userId: 'studio',
  projectId: 'proj_1',
  phaseId: null,
  startedAt: '2026-07-10T09:00:00.000Z',
  endedAt: '2026-07-10T10:00:00.000Z',
  minutes: 60,
  billable: true,
  notes: null,
  status: 'open',
  rateMinor: 15000,
  rateCurrency: 'CHF',
  rateScope: 'default',
  workDay: '2026-07-10',
  billedMinutes: 60,
  valueMinor: 15000,
  frozenBy: null,
  ...over,
});

/** The lists the page's gear offers columns for. */
const columnsInGear = () => renderHook(() => useMountedLists()).result.current.map((l) => l.api.id);

const base = (): Canned => ({
  time_list: ok({ entries: [ENTRY()], totalMinutes: 60, billableMinor: 15000 }),
  rate_card_list: ok({ rateCards: [{ id: 'rc_1', scope: 'default', scopeRef: null, rateMinor: 15000, currency: 'CHF', validFrom: '2026-01-01', validTo: null }] }),
  project_list: ok({ projects: [{ id: 'proj_1', code: 'P-0001', name: 'Umbau Atelier', contactId: 'c1', status: 'active' }] }),
  list_saved_views: ok({ savedViews: [] }),
  list_items: ok({ items: [{ id: 'item_s', name: 'Beratung', kind: 'service', status: 'active' }, { id: 'item_p', name: 'Schrauben', kind: 'product', status: 'active' }] }),
  list_contacts: ok({ contacts: [{ id: 'c1', name: 'Atelier Feldmann GmbH' }] }),
  list_members: ok({ members: [] }),
  settings_list: ok({ settings: [] }),
  forms_get: reject('unknown_form'),
  billing_unbilled_preview: ok({ groups: [], totalRappen: 0 }),
  billing_wip_report: ok({ rows: [], totalRappen: 0 }),
  project_get: ok({ project: { id: 'proj_1', phases: [] } }),
});

function renderTime(canned: Canned, asked: Asked = []) {
  render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Time />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

const calls = (asked: Asked, action: string) => asked.filter((a) => a.action === action);

describe('D239, Zeit', () => {
  it("pj-te-timer-other: a colleague's running timer never becomes my Stop pill", async () => {
    renderTime({ ...base(), time_list: ok({ entries: [ENTRY({ userId: 'user_x', endedAt: null, minutes: null })], totalMinutes: 0, billableMinor: 0 }) });
    await screen.findAllByText(/P-0001/);
    expect(screen.getByRole('button', { name: de.time.timer.start })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.time.timer.stop })).not.toBeInTheDocument();
  });

  it('pj-te-double: a double click on Stopp stops once, under one key', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const asked = renderTime({
      ...base(),
      time_list: ok({ entries: [ENTRY({ endedAt: null, minutes: null })], totalMinutes: 0, billableMinor: 0 }),
      time_stop: async () => {
        await gate;
        return ok({ entry: ENTRY() });
      },
    });
    const stop = await screen.findByRole('button', { name: de.time.timer.stop });
    await userEvent.dblClick(stop);
    release();
    await waitFor(() => expect(calls(asked, 'time_stop').length).toBe(1));
    expect(typeof calls(asked, 'time_stop')[0]?.input.idempotencyKey).toBe('string');
  });

  it('pj-appr-own: Einreichen names my own user', async () => {
    const asked = renderTime({ ...base(), time_submit: ok({ period: '2026-07', submittedCount: 1, entryIds: ['te_1'] }) });
    await screen.findAllByText(/P-0001/);
    await userEvent.click(screen.getByRole('button', { name: de.time.action.submit }));
    await waitFor(() => expect(calls(asked, 'time_submit').length).toBe(1));
    expect(calls(asked, 'time_submit')[0]?.input.userId).toBe('studio');
  });

  it('pj-te-duration: 1,5 logs 90 minutes', async () => {
    const asked = renderTime({ ...base(), time_log: ok({ entry: ENTRY() }) });
    await screen.findAllByText(/P-0001/);
    await userEvent.click(screen.getByRole('button', { name: de.time.action.log }));
    const form = screen.getByRole('form', { name: de.time.action.log });
    await userEvent.click(within(form).getByRole('combobox', { name: de.time.field.project }));
    await userEvent.click(screen.getByRole('option', { name: 'P-0001 Umbau Atelier' }));
    await userEvent.type(within(form).getByLabelText(de.time.field.date), '10.07.2026{Tab}');
    await userEvent.type(within(form).getByLabelText(de.time.field.duration), '1,5');
    await userEvent.click(within(form).getByRole('button', { name: de.time.editor.save }));
    await waitFor(() => expect(calls(asked, 'time_log').length).toBe(1));
    expect(calls(asked, 'time_log')[0]?.input.minutes).toBe(90);
  });

  it('M-P4: a saved entry that overlaps another one says so, one that does not says nothing', async () => {
    let warnings: unknown[] = [{ code: 'entries_overlap', entryId: 'te_1' }];
    const asked = renderTime({ ...base(), time_log: () => ok({ entry: ENTRY(), warnings }) });
    await screen.findAllByText(/P-0001/);
    const save = async (times: number) => {
      await userEvent.click(screen.getByRole('button', { name: de.time.action.log }));
      const form = screen.getByRole('form', { name: de.time.action.log });
      await userEvent.click(within(form).getByRole('combobox', { name: de.time.field.project }));
      await userEvent.click(screen.getByRole('option', { name: 'P-0001 Umbau Atelier' }));
      await userEvent.type(within(form).getByLabelText(de.time.field.date), '10.07.2026{Tab}');
      await userEvent.type(within(form).getByLabelText(de.time.field.duration), '1,5');
      await userEvent.click(within(form).getByRole('button', { name: de.time.editor.save }));
      await waitFor(() => expect(calls(asked, 'time_log').length).toBe(times));
    };
    await save(1);
    expect(await screen.findByText(de.time.savedOverlap)).toBeInTheDocument();
    warnings = [];
    await save(2);
    await waitFor(() => expect(screen.queryByText(de.time.savedOverlap)).toBeNull());
  });

  it('pj-task-activity: the activity picker offers services, never products', async () => {
    renderTime(base());
    await screen.findAllByText(/P-0001/);
    await userEvent.click(screen.getByRole('button', { name: de.time.action.log }));
    const form = screen.getByRole('form', { name: de.time.action.log });
    await userEvent.click(within(form).getByRole('combobox', { name: de.time.field.activity }));
    expect(screen.getByRole('option', { name: 'Beratung' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Schrauben' })).not.toBeInTheDocument();
  });

  it('pj-appr-lock-new: a refusal that needs a reason asks for it and repeats the write with it', async () => {
    let n = 0;
    const asked = renderTime({
      ...base(),
      time_submit: () => {
        n += 1;
        return n === 1 ? reject('period_locked', { needs: 'overrideReason' }) : ok({ period: '2026-07', submittedCount: 1, entryIds: ['te_1'] });
      },
    });
    await screen.findAllByText(/P-0001/);
    await userEvent.click(screen.getByRole('button', { name: de.time.action.submit }));
    const reason = await screen.findByLabelText(de.time.field.reason);
    await userEvent.type(reason, 'Nachtrag bestätigt');
    await userEvent.click(screen.getByRole('button', { name: de.time.override.confirm }));
    await waitFor(() => expect(calls(asked, 'time_submit').length).toBe(2));
    expect(calls(asked, 'time_submit')[1]?.input.overrideReason).toBe('Nachtrag bestätigt');
    expect(calls(asked, 'time_submit')[1]?.input.idempotencyKey).not.toBe(calls(asked, 'time_submit')[0]?.input.idempotencyKey);
  });

  it('pj-te-timer-long: a timer over the bound asks for the real end, or keeps it all', async () => {
    const asked = renderTime({
      ...base(),
      time_list: ok({ entries: [ENTRY({ endedAt: null, minutes: null })], totalMinutes: 0, billableMinor: 0 }),
      time_stop: (input) => (input.keepElapsed === true ? ok({ entry: ENTRY() }) : reject('timer_too_long', { elapsedMinutes: 700, limit: 600, needs: 'endedAt or keepElapsed' })),
    });
    await userEvent.click(await screen.findByRole('button', { name: de.time.timer.stop }));
    await userEvent.click(await screen.findByRole('button', { name: de.time.timer.keep }));
    await waitFor(() => expect(calls(asked, 'time_stop').length).toBe(2));
    expect(calls(asked, 'time_stop')[1]?.input.keepElapsed).toBe(true);
  });

  it('pj-rate-ref: a client card names the client by name from a picker, never a typed id', async () => {
    render(
      <TillClientProvider client={new TillClient(fakeTransport(base(), []))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <RateCards />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    const form = await screen.findByRole('form', { name: de.time.rates.add });
    await userEvent.click(within(form).getByRole('combobox', { name: de.time.rates.col.scope }));
    await userEvent.click(screen.getByRole('option', { name: de.time.rates.scope.client }));
    await userEvent.click(within(form).getByRole('combobox', { name: de.time.rates.col.ref }));
    expect(screen.getByRole('option', { name: 'Atelier Feldmann GmbH' })).toBeInTheDocument();
    expect(within(form).queryByRole('textbox', { name: de.time.rates.col.ref })).not.toBeInTheDocument();
  });

  it('pj-rate-visible: a sheet the engine hides prices on shows no rate column and no amount', async () => {
    renderTime({ ...base(), time_list: ok({ entries: [ENTRY({ rateMinor: null, valueMinor: null })], totalMinutes: 60, billableMinor: null, ratesHidden: true }) });
    await screen.findAllByText(/P-0001/);
    expect(screen.queryByRole('columnheader', { name: de.time.col.rate })).not.toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`^${de.time.totals.billable}`))).not.toBeInTheDocument();
  });

  it('pj-te-week: the Woche view is a grid with projects as rows and the days as columns', async () => {
    renderTime({ ...base(), settings_list: ok({ settings: [{ key: 'time.capture_view', value: 'week' }] }) });
    const grid = await screen.findByRole('table', { name: de.time.week.caption });
    expect(within(grid).getAllByRole('columnheader').length).toBe(9);
  });

  it('pj-appr-why + pj-te-history: the row detail says why and lists who changed what', async () => {
    renderTime({
      ...base(),
      time_list: ok({
        entries: [ENTRY({ status: 'approved', frozenBy: { status: 'approved', approvedAt: '2026-07-12T08:00:00.000Z', approvedBy: 'studio', lockedAt: null, documentId: null, documentNumber: null } })],
        totalMinutes: 60,
        billableMinor: 15000,
      }),
      time_history: ok({ entryId: 'te_1', events: [{ id: 'ev1', at: '2026-07-10T09:00:00.000Z', actor: 'studio', action: 'time_log', changes: {}, reason: null }] }),
    });
    const rows = await screen.findAllByRole('row');
    const row = rows.find((r) => r.textContent?.includes('P-0001')) as HTMLElement;
    await userEvent.click(row);
    expect(await screen.findByText(de.time.history.time_log)).toBeInTheDocument();
    expect(screen.getByText(/12\.07\.2026/)).toBeInTheDocument();
  });

  it('pj-list-bulk: with the setting on, selected entries are approved in one call', async () => {
    const asked = renderTime({
      ...base(),
      settings_list: ok({ settings: [{ key: 'time.bulk_actions', value: 'on' }] }),
      time_list: ok({ entries: [ENTRY({ status: 'submitted' }), ENTRY({ id: 'te_2', status: 'submitted' })], totalMinutes: 120, billableMinor: 30000 }),
      time_approve: ok({ approvedEntryIds: ['te_1', 'te_2'], approvedCount: 2 }),
    });
    await screen.findAllByText(/P-0001/);
    await userEvent.click(await screen.findByRole('checkbox', { name: de.time.bulk.selectAll }));
    await userEvent.click(screen.getByRole('button', { name: de.time.bulk.approve }));
    await waitFor(() => expect(calls(asked, 'time_approve').length).toBe(1));
    expect(calls(asked, 'time_approve')[0]?.input.entryIds).toEqual(['te_1', 'te_2']);
  });

  it('the head counts and sums the entries on the page, and the gear offers no columns of a sheet that is away', async () => {
    renderTime({
      ...base(),
      time_list: ok({
        entries: [ENTRY({ minutes: 90, notes: 'lang', valueMinor: 20000 }), ENTRY({ id: 'te_2', minutes: 30, notes: 'kurz', valueMinor: 7500 }), ENTRY({ id: 'te_3', minutes: 15, notes: 'kurz gratis', billable: false, valueMinor: 3000 })],
        totalMinutes: 135,
        billableMinor: 27500,
      }),
    });
    await screen.findAllByText(/P-0001/);
    const head = () => document.querySelector('.time-head-sum')?.textContent;
    expect(head()).toContain('2:15');
    expect(head()).toContain('275.00');
    await userEvent.type(screen.getByRole('searchbox'), 'kurz');
    expect(head()).toContain('0:45');
    expect(head()).toContain('75.00');
    expect(head()).not.toContain('275.00');
    expect(columnsInGear()).toEqual(['time.entries']);
    await userEvent.click(screen.getByRole('tab', { name: de.time.tabs.bill }));
    expect(columnsInGear()).toEqual([]);
  });

  it('the duration head sorts, and a bulk act takes no tick the search hides', async () => {
    const asked = renderTime({
      ...base(),
      settings_list: ok({ settings: [{ key: 'time.bulk_actions', value: 'on' }] }),
      time_list: ok({
        entries: [ENTRY({ status: 'submitted', minutes: 90, notes: 'lang' }), ENTRY({ id: 'te_2', status: 'submitted', minutes: 30, notes: 'kurz' })],
        totalMinutes: 120,
        billableMinor: 30000,
      }),
      time_approve: ok({ approvedEntryIds: ['te_2'], approvedCount: 1 }),
    });
    await screen.findAllByText(/P-0001/);
    const notes = () => screen.getAllByRole('row').slice(1).map((row) => row.querySelector('.time-cell--notes')?.textContent);
    expect(notes()).toEqual(['lang', 'kurz']);
    await userEvent.click(screen.getByRole('button', { name: de.time.col.duration }));
    expect(notes()).toEqual(['kurz', 'lang']);
    await userEvent.click(screen.getByRole('checkbox', { name: de.time.bulk.selectAll }));
    await userEvent.type(screen.getByRole('searchbox'), 'kurz');
    await userEvent.click(screen.getByRole('button', { name: de.time.bulk.approve }));
    await waitFor(() => expect(calls(asked, 'time_approve').length).toBe(1));
    expect(calls(asked, 'time_approve')[0]?.input.entryIds).toEqual(['te_2']);
  });
});

describe('Zeit, a half-typed entry (D315)', () => {
  it('survives a change of page and is gone once logged', async () => {
    const canned = { ...base(), time_log: ok({ entry: ENTRY() }) };
    const open = async () => {
      cleanup();
      renderTime(canned);
      await screen.findAllByText(/P-0001/);
      await userEvent.click(screen.getByRole('button', { name: de.time.action.log }));
      return within(screen.getByRole('form', { name: de.time.action.log }));
    };
    let form = await open();
    await userEvent.type(form.getByPlaceholderText('1:30'), '1,5');
    form = await open();
    expect(form.getByPlaceholderText('1:30')).toHaveValue('1,5');
    await userEvent.type(form.getByRole('textbox', { name: de.time.field.date }), '10.07.2026');
    await userEvent.tab();
    await userEvent.click(form.getByRole('button', { name: de.time.editor.save }));
    await waitFor(() => expect(screen.queryByRole('form', { name: de.time.action.log })).toBeNull());
    form = await open();
    expect(form.getByPlaceholderText('1:30')).toHaveValue('');
  });

  it('a field that holds something shows and is sent, also when its group is off by then', async () => {
    const sent = vi.fn();
    const open = (groups: string[]) =>
      render(
        <I18nProvider>
          <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
            <Kept groups={new Set(groups)} onSubmit={sent} />
          </TillClientProvider>
        </I18nProvider>,
      );
    open(['notes', 'external', 'travel', 'activity']);
    await userEvent.type(screen.getByLabelText(de.time.field.externalRef), 'T-12');
    await userEvent.type(screen.getByLabelText(de.time.field.travelKm), '14');
    await userEvent.type(screen.getByPlaceholderText('1:30'), '1:00');
    await userEvent.type(screen.getByRole('textbox', { name: de.time.field.date }), '10.07.2026');
    await userEvent.tab();
    cleanup();
    const { container } = open([]);
    expect(screen.getByLabelText(de.time.field.externalRef)).toHaveValue('T-12');
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    expect(sent.mock.calls[0]?.[0]).toMatchObject({ externalRef: 'T-12', travelKm: 14 });
  });
});

function Kept({ groups, onSubmit }: { groups: Set<string>; onSubmit: (payload: Record<string, unknown>) => void }) {
  const kept = useKeptForm('ws_test', 'time.entry.new');
  return <EntryForm workspaceId="ws_test" mode="log" projects={[]} activities={[]} contacts={[]} groups={groups} saving={false} onSubmit={onSubmit} onCancel={() => undefined} kept={kept} />;
}
