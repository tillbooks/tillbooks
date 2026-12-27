/**
 * B04, the Mandate tab (the disjoint `/time` child).
 *
 * The claims: the list and each row's burn-down render the numbers the tools return (P5); the empty
 * state says so; the create/generate/close/run-due controls are HIDDEN without `retainer.manage`
 * (spec §6, never shown-then-rejected) and the whole tab shows a lock without `billing.read`;
 * generate calls `retainer_generate_invoice` with the chosen period; run-due calls `retainer_run_due`.
 * Copy is asserted through the catalogue, never as a literal typed here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { Retainers } from './Retainers';
import de from './messages.de-CH.json';
import periodsDe from '../Periods/messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const whoamiWith = (capabilities: string[]): RestResponse =>
  ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'studio', capabilities });

const RETAINER = {
  id: 'retainer_1',
  contactId: 'c1',
  projectId: null,
  period: 'monthly',
  feeRappen: 250000,
  includedHours: 10,
  capRappen: 400000,
  rollover: true,
  currency: 'CHF',
  startsOn: '2026-01-01',
  status: 'active',
};

const BURNDOWN = () =>
  ok({
    retainerId: 'retainer_1',
    periodKey: '2026-07',
    generated: false,
    includedMinutes: 600,
    carryoverInMinutes: 0,
    coverageMinutes: 600,
    consumedMinutes: 450,
    coveredMinutes: 450,
    remainingMinutes: 150,
    coverageValueRappen: 112500,
    capRappen: 400000,
    overCapMinutes: 0,
  });

const baseCanned = (caps: string[] = ['billing.read', 'retainer.manage']): Canned => ({
  whoami: whoamiWith(caps),
  retainer_list: ok({ retainers: [RETAINER] }),
  retainer_burndown: BURNDOWN(),
  list_contacts: ok({ contacts: [{ id: 'c1', name: 'Mandat AG' }] }),
  project_list: ok({ projects: [] }),
  retainer_generate_invoice: ok({ invoiceId: 'doc_9', existing: false, retainerId: 'retainer_1', periodKey: '2026-06' }),
  retainer_run_due: ok({ generated: [], existing: [], failed: [] }),
});

function renderTab(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>) {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Retainers />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('B04 Mandate tab', () => {
  it('renders the retainer list and its burn-down numbers', async () => {
    renderTab(baseCanned());
    expect(await screen.findByText('Mandat AG')).toBeInTheDocument();
    // 450 covered of 600 coverage minutes renders as h:mm (7:30 von 10:00), the numbers the tool returned.
    expect(screen.getByText(/7:30 von 10:00/)).toBeInTheDocument();
  });

  it('sorts by the fee and filters by period', async () => {
    renderTab({
      ...baseCanned(),
      retainer_list: ok({
        retainers: [
          { ...RETAINER, id: 'ret_a', name: 'Teuer', feeRappen: 500000, period: 'monthly' },
          { ...RETAINER, id: 'ret_b', name: 'Günstig', feeRappen: 1000, period: 'yearly' },
        ],
      }),
    });
    await screen.findByRole('table');
    const names = () => screen.getAllByRole('row').slice(1).map((row) => row.querySelector('th, td')?.textContent?.split(' ·')[0]);
    expect(names()).toEqual(['Teuer', 'Günstig']);
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${de.retainer.col.fee}`) }));
    expect(names()).toEqual(['Günstig', 'Teuer']);
    await userEvent.click(screen.getByRole('button', { name: `Filter ${de.retainer.col.period}` }));
    await userEvent.click(screen.getByRole('checkbox', { name: new RegExp(de.retainer.field.period.yearly) }));
    expect(names()).toEqual(['Günstig']);
  });

  it('says there are no retainers when the list is empty', async () => {
    renderTab({ ...baseCanned(), retainer_list: ok({ retainers: [] }) });
    expect(await screen.findByText(de.retainer.emptyTitle)).toBeInTheDocument();
  });

  it('hides create/generate/close without retainer.manage (never shown-then-rejected)', async () => {
    renderTab(baseCanned(['billing.read']));
    expect(await screen.findByText('Mandat AG')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: de.retainer.action.create })).toBeNull();
    expect(screen.queryByRole('button', { name: de.retainer.action.generate })).toBeNull();
    expect(screen.queryByRole('button', { name: de.retainer.action.close })).toBeNull();
  });

  it('shows a lock state without billing.read', async () => {
    renderTab(baseCanned([]));
    expect(await screen.findByText(de.retainer.error.permissionDenied)).toBeInTheDocument();
  });

  it('generates an invoice for the chosen period', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderTab(baseCanned(), asked);
    const user = userEvent.setup();
    // K-21: Generieren sits in the row's overflow; the period is asked under the table.
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.generate }));
    const month = screen.getByLabelText(de.retainer.field.genPeriod);
    await user.type(month, '01.06.2026{Tab}');
    const form = screen.getByRole('form', { name: de.retainer.action.generate });
    await user.click(within(form).getByRole('button', { name: de.retainer.action.generate }));
    const gen = asked.find((a) => a.action === 'retainer_generate_invoice');
    expect(gen).toBeDefined();
    expect(gen?.input.retainerId).toBe('retainer_1');
    expect(gen?.input.periodKey).toBe('2026-06');
  });

  it('runs all due retainers from the bulk action', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderTab(baseCanned(), asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: de.retainer.action.runDue }));
    expect(asked.some((a) => a.action === 'retainer_run_due')).toBe(true);
  });
  // D234 W0, US-B04.10 and US-B04.11: edit a Mandat in place.
  it('edits a fee through retainer_update and shows the frozen fields read only after a draw', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.retainer_list = ok({ retainers: [{ ...RETAINER, taxCode: 'UST81', hasDraws: true, pendingPeriods: [] }] });
    canned.vat_codes = ok({ taxCodes: [] });
    canned.retainer_update = ok({ retainer: RETAINER });
    renderTab(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    const fee = within(form).getByLabelText(de.retainer.field.fee);
    await user.clear(fee);
    await user.type(fee, '3000');
    expect(within(form).getByRole('combobox', { name: de.retainer.field.periodLabel })).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: de.retainer.action.save }));
    const upd = asked.find((a) => a.action === 'retainer_update');
    expect(upd?.input.retainerId).toBe('retainer_1');
    expect(upd?.input.patch).toEqual({ feeRappen: 300000 });
  });

  it('a change while a closed period waits offers to bill it first or to apply it with a reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.vat_codes = ok({ taxCodes: [] });
    canned.retainer_update = (input) =>
      input.applyToPending === true
        ? ok({ retainer: RETAINER, appliedToPending: ['2026-06'] })
        : { status: 409, body: { ok: false, error: 'period_pending', periods: ['2026-06'] } };
    renderTab(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    const fee = within(form).getByLabelText(de.retainer.field.fee);
    await user.clear(fee);
    await user.type(fee, '3000');
    await user.click(within(form).getByRole('button', { name: de.retainer.action.save }));
    expect(await within(form).findByRole('button', { name: de.retainer.pending.billFirst })).toBeInTheDocument();
    const apply = within(form).getByRole('button', { name: de.retainer.pending.applyAnyway });
    expect(apply).toBeDisabled();
    await user.type(within(form).getByLabelText(de.retainer.pending.reason), 'Neuer Vertrag');
    await user.click(apply);
    const last = asked.filter((a) => a.action === 'retainer_update').at(-1);
    expect(last?.input.applyToPending).toBe(true);
    expect(last?.input.reason).toBe('Neuer Vertrag');
  });

  it('shows Bearbeiten disabled, with its reason, without retainer.manage', async () => {
    renderTab(baseCanned(['billing.read']));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    expect(screen.getByRole('menuitem', { name: de.retainer.action.editDenied })).toHaveAttribute('aria-disabled', 'true');
  });
});

// D234 W1: the Mandat bills itself (B04 US-B04.14, .15, .17, .19, .22).
describe('B04 Mandate tab, W1', () => {
  it('shows the name before the customer and a failed period until it drafts', async () => {
    const canned = baseCanned();
    canned.retainer_list = ok({
      retainers: [{ ...RETAINER, name: 'Treuhandmandat', lastRun: { periodKey: '2026-06', outcome: 'failed', error: 'invalid_input' } }],
      failedRuns: [{ retainerId: 'retainer_1', periodKey: '2026-06', error: 'invalid_input' }],
    });
    renderTab(canned);
    expect(await screen.findByText('Treuhandmandat · Mandat AG')).toBeInTheDocument();
    expect(screen.getByText(de.retainer.run.failed.replace('{period}', '2026-06'))).toBeInTheDocument();
  });

  it('offers half-yearly and yearly periods, and edits quarter hours, fee timing and the cap mode', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.retainer_list = ok({ retainers: [{ ...RETAINER, taxCode: 'UST81', hasDraws: false, pendingPeriods: [] }] });
    canned.vat_codes = ok({ taxCodes: [] });
    canned.retainer_update = ok({ retainer: RETAINER });
    renderTab(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    await user.click(within(form).getByRole('combobox', { name: de.retainer.field.periodLabel }));
    expect(screen.getByRole('option', { name: de.retainer.field.period.yearly })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: de.retainer.field.period.half_yearly }));
    const hours = within(form).getByLabelText(de.retainer.field.included);
    await user.clear(hours);
    await user.type(hours, '7.5');
    await user.click(within(form).getByRole('combobox', { name: de.retainer.field.feeTiming }));
    await user.click(screen.getByRole('option', { name: de.retainer.field.feeTimingValue.advance }));
    await user.click(within(form).getByRole('combobox', { name: de.retainer.field.capMode }));
    await user.click(screen.getByRole('option', { name: de.retainer.field.capModeValue.ceiling }));
    await user.click(within(form).getByRole('button', { name: de.retainer.action.save }));
    const upd = asked.find((a) => a.action === 'retainer_update');
    expect(upd?.input.patch).toEqual({ includedMinutes: 450, feeTiming: 'advance', capMode: 'ceiling', period: 'half_yearly' });
  });

  it('a fee change "ab Periode" is sent as the one pending change', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.retainer_list = ok({ retainers: [{ ...RETAINER, taxCode: 'UST81', hasDraws: true, pendingPeriods: [] }] });
    canned.vat_codes = ok({ taxCodes: [] });
    let updateRequests = 0;
    canned.retainer_update = () => {
      updateRequests += 1;
      return ok({ retainer: RETAINER });
    };
    renderTab(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    const fee = within(form).getByLabelText(de.retainer.field.fee);
    await user.clear(fee);
    await user.type(fee, '3000');
    await user.type(within(form).getByLabelText(de.retainer.field.fromMonth), '01.01.2027{Tab}');
    await user.click(within(form).getByRole('button', { name: de.retainer.action.save }));
    const upd = asked.find((a) => a.action === 'retainer_update');
    expect(updateRequests).toBe(1);
    expect(upd?.input).toMatchObject({ effectiveFrom: '2027-01', patch: { feeRappen: 300000 } });
  });

  it('ends a Mandat at a set day; inside the notice period it asks for the reason and confirms', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.retainer_close = (input) =>
      input.confirm === true
        ? ok({ retainer: { ...RETAINER, status: 'ended' } })
        : { status: 409, body: { ok: false, error: 'needs_confirmation', reason: 'before_notice_period' } };
    renderTab(canned, asked);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.close }));
    const form = screen.getByRole('form', { name: de.retainer.action.close });
    await user.type(within(form).getByLabelText(de.retainer.end.day), '31.12.2026{Tab}');
    await user.click(within(form).getByRole('button', { name: de.retainer.action.close }));
    expect(asked.find((a) => a.action === 'retainer_close')?.input.endsOn).toBe('2026-12-31');
    await user.type(within(form).getByLabelText(de.retainer.pending.reason), 'Kunde gibt auf');
    await user.click(within(form).getByRole('button', { name: de.retainer.end.confirm }));
    const confirmed = asked.filter((a) => a.action === 'retainer_close').at(-1);
    expect(confirmed?.input).toMatchObject({ confirm: true, reason: 'Kunde gibt auf', endsOn: '2026-12-31' });
  });
});

// D234 W5, A12 US-A12.23 (the Mandat half): the opened row shows who changed the Mandat, what and when.
describe('B04 Mandate tab, W5 Verlauf', () => {
  it('shows the Verlauf in the opened row, newest first, with who and what', async () => {
    const canned = baseCanned();
    canned.vat_codes = ok({ taxCodes: [] });
    canned.retainer_list = ok({
      retainers: [
        {
          ...RETAINER,
          taxCode: 'UST81',
          hasDraws: false,
          pendingPeriods: [],
          history: [
            { action: 'retainer_created', actor: 'user_1', at: '2026-07-01T08:00:00.000Z' },
            { action: 'retainer_change_planned', actor: 'user_2', at: '2026-07-20T08:00:00.000Z' },
          ],
        },
      ],
    });
    renderTab(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    const table = within(form).getByRole('table', { name: de.retainer.changes.title });
    const rows = within(table).getAllByRole('row');
    // The header row, then the newest change first.
    expect(within(rows[1] as HTMLElement).getByText(periodsDe.audit.action.retainer_change_planned)).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText('user_2')).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText(periodsDe.audit.action.retainer_created)).toBeInTheDocument();
  });

  it('shows no Verlauf when the read carries none', async () => {
    const canned = baseCanned();
    canned.vat_codes = ok({ taxCodes: [] });
    canned.retainer_list = ok({ retainers: [{ ...RETAINER, taxCode: 'UST81', hasDraws: false, pendingPeriods: [] }] });
    renderTab(canned);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Aktionen für das Mandat/ }));
    await user.click(screen.getByRole('menuitem', { name: de.retainer.action.edit }));
    const form = screen.getByRole('form', { name: de.retainer.action.edit });
    expect(within(form).queryByRole('table', { name: de.retainer.changes.title })).toBeNull();
  });
});
