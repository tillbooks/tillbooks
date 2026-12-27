/**
 * A46 K2 (US-A46.85): the partner field of the Buchung. It exists only for a group seat at intercompany depth and
 * only while a line sits on a Konzernkonto; the partner rides the Konzernkonto lines alone, to `compose_entry` and on
 * to `post_entry`. A book in no group, and a group at Gruppensicht, see no field and send no partner (D278).
 *
 * `compose_entry` is a stand-in that books each intent as a plain line and echoes the partner: the engine's own
 * judgment of the partner is proven in `test/konzern/ic-partner.test.mjs` and `test/konzern/k2-compose-partner.test.mjs`.
 * Here the drawer is held to what it SHOWS and SENDS. Every company and figure is invented.
 */
import { describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { EntryDrawer } from './EntryDrawer';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { recordedOk } from '../../lib/test-support';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);

const CHART = listAccountsFixture.accounts.map((a) => (a.number === '1100' || a.number === '2000' ? { ...a, icAccount: true } : a));
const id = (number: string): string => {
  const row = CHART.find((a) => a.number === number);
  if (row === undefined) throw new Error(`no account ${number}`);
  return row.id;
};

/** Each line as booked: an intent becomes its plain line, the partner kept; the verdict always passes. */
function composeStandIn(input: Record<string, unknown>): RestResponse {
  if (input.mode === 'decompose') {
    // The stored lines back as intent, each with its own partner, round-tripping (the derived path).
    const stored = input.lines as { account: string; debit?: number; credit?: number; partner?: string }[];
    const intent = stored.map((l) => ({
      account: l.account,
      side: (l.debit ?? 0) > 0 ? 'debit' : 'credit',
      amount: (l.debit ?? 0) > 0 ? l.debit : l.credit,
      gross: true,
      ...(l.partner !== undefined ? { partner: l.partner } : {}),
    }));
    return { status: 200, body: { ok: true, mode: 'decompose', date: input.date, entryId: null, status: null, lines: stored, intent, paired: true, roundTrips: true } };
  }
  const lines = (input.lines as Record<string, unknown>[]).map((l) => {
    if (!('side' in l)) return l;
    const { side, amount, gross: _gross, ...rest } = l as { side: string; amount: number; gross: boolean };
    return { ...rest, [side as string]: amount };
  });
  return { status: 200, body: { ok: true, mode: 'expand', composed: true, stamped: false, lines, captions: lines.map(() => null), verdict: { ok: true } } };
}

const SEAT_IC = { rows: [], seat: { groupId: 'grp_1', depth: 'intercompany', partnerOnLine: true, members: [{ companyWorkspaceId: 'ws_service', relation: 'held' }], partners: [] } };

function reads(vatMapList: Record<string, unknown>): Record<string, Handler> {
  return {
    list_accounts: { status: 200, body: recordedOk({ ...listAccountsFixture, accounts: CHART }) },
    vat_codes: { status: 200, body: { ok: true, taxCodes: [] } },
    list_cost_centers: { status: 200, body: { ok: true, costCenters: [] } },
    get_company_profile: { status: 200, body: { ok: true, profile: { baseCurrency: 'CHF' } } },
    ic_vat_map_list: { status: 200, body: { ok: true, ...vatMapList } },
    list_workspaces: { status: 200, body: { ok: true, workspaces: [{ workspaceId: 'ws_service', name: 'Muster Service GmbH' }] } },
    compose_entry: composeStandIn,
    post_entry: { status: 200, body: { ok: true, entryId: 'je_1', posted: true } },
  };
}

async function openDrawer(handlers: Record<string, Handler>, opts: { mode?: 'create' | 'edit'; entryId?: string } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const h = handlers[action];
    if (h === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof h === 'function' ? h(input) : h;
  };
  const onClose = vi.fn();
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <CapabilitiesContext.Provider value={ALLOW_ALL}>
        <I18nProvider initialLocale="en">
          <WorkspaceProvider initialId="ws_holding">
            <MemoryRouter>
              <EntryDrawer mode={opts.mode ?? 'create'} entryId={opts.entryId} canPost onClose={onClose} onWritten={vi.fn()} />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </CapabilitiesContext.Provider>
    </TillClientProvider>,
  );
  const dialog = await screen.findByRole('dialog');
  return { dialog, calls, onClose };
}

async function pickAccount(field: HTMLElement, number: string) {
  await userEvent.clear(field);
  await userEvent.type(field, number);
  await userEvent.keyboard('{Enter}');
}

async function satz(dialog: HTMLElement, debit: string, credit: string, amount: string) {
  await pickAccount(await within(dialog).findByLabelText('Debit'), debit);
  await pickAccount(within(dialog).getByLabelText('Credit'), credit);
  await userEvent.type(within(dialog).getByLabelText('Amount'), amount);
}

const lastCompose = (calls: { action: string; input: Record<string, unknown> }[]) =>
  [...calls].reverse().find((c) => c.action === 'compose_entry')?.input.lines as Record<string, unknown>[];

describe('US-A46.85: the partner company on a Konzernkonto line', () => {
  it('a group seat at intercompany picks the partner, and it rides the Konzernkonto line alone to post_entry', async () => {
    const { dialog, calls, onClose } = await openDrawer(reads(SEAT_IC));
    await satz(dialog, '1100', '1020', '100.00');
    const field = await within(dialog).findByRole('combobox', { name: 'Partner company' });
    await userEvent.click(field);
    const option = await screen.findByRole('option', { name: 'Muster Service GmbH' });
    await userEvent.click(option);
    await waitFor(() => expect(lastCompose(calls).find((l) => l.account === id('1100'))?.partner).toBe('ws_service'));
    const post = within(dialog).getByRole('button', { name: 'Post' });
    await waitFor(() => expect(post).toBeEnabled());
    await userEvent.click(post);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const lines = calls.find((c) => c.action === 'post_entry')?.input.lines as Record<string, unknown>[];
    expect(lines.find((l) => l.account === id('1100'))?.partner).toBe('ws_service');
    expect(lines.filter((l) => 'partner' in l)).toHaveLength(1);
  });

  it('a booking found again after a change of page still names its partner', async () => {
    const first = await openDrawer(reads(SEAT_IC));
    await satz(first.dialog, '1100', '1020', '100.00');
    await userEvent.click(await within(first.dialog).findByRole('combobox', { name: 'Partner company' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Muster Service GmbH' }));
    cleanup();
    const { dialog, calls, onClose } = await openDrawer(reads(SEAT_IC));
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: 'Partner company' })).toHaveTextContent('Muster Service GmbH'));
    const post = within(dialog).getByRole('button', { name: 'Post' });
    await waitFor(() => expect(post).toBeEnabled());
    await userEvent.click(post);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const lines = calls.find((c) => c.action === 'post_entry')?.input.lines as Record<string, unknown>[];
    expect(lines.find((l) => l.account === id('1100'))?.partner).toBe('ws_service');
  });

  it('no field while no line sits on a Konzernkonto', async () => {
    const { dialog, calls } = await openDrawer(reads(SEAT_IC));
    await satz(dialog, '1060', '1020', '100.00');
    await waitFor(() => expect(lastCompose(calls)).toBeDefined());
    expect(within(dialog).queryByRole('combobox', { name: 'Partner company' })).toBeNull();
  });

  it('a book in no group: no field, no partner sent, no workspace list read', async () => {
    const { dialog, calls } = await openDrawer(reads({ rows: [] }));
    await satz(dialog, '1100', '1020', '100.00');
    await waitFor(() => expect(lastCompose(calls)).toBeDefined());
    expect(within(dialog).queryByRole('combobox', { name: 'Partner company' })).toBeNull();
    expect(lastCompose(calls).some((l) => 'partner' in l)).toBe(false);
    expect(calls.some((c) => c.action === 'list_workspaces')).toBe(false);
    expect(within(dialog).queryByText(/partner/i)).toBeNull();
  });

  it('a group at Gruppensicht: no field', async () => {
    const { dialog, calls } = await openDrawer(reads({ ...SEAT_IC, seat: { ...SEAT_IC.seat, depth: 'view', partnerOnLine: false } }));
    await satz(dialog, '1100', '1020', '100.00');
    await waitFor(() => expect(lastCompose(calls)).toBeDefined());
    expect(within(dialog).queryByRole('combobox', { name: 'Partner company' })).toBeNull();
  });

  // Critic R2-1: a draft or Vorschlag whose Konzernkonto lines name two partners (post_entry and save_draft take one
  // per line) reopens with each line keeping its own; the field is read-only and nothing is rewritten.
  describe('a stored entry with two partners', () => {
    const entry = { id: 'je_two', date: '2026-07-01', ref: null, description: 'Konzernverrechnung', status: 'draft', source: 'manual', reversesEntryId: null };
    const lines = [
      { id: 'l1', account: id('1100'), debit: 10000, credit: null, partner: 'ws_service' },
      { id: 'l2', account: id('2000'), debit: null, credit: 10000, partner: 'ws_handel' },
    ];
    const handlers = (): Record<string, Handler> => ({
      ...reads(SEAT_IC),
      get_entry: { status: 200, body: { ok: true, entry, lines } },
      save_draft: { status: 200, body: { ok: true, entryId: 'je_two', status: 'draft' } },
      list_workspaces: {
        status: 200,
        body: { ok: true, workspaces: [{ workspaceId: 'ws_service', name: 'Muster Service GmbH' }, { workspaceId: 'ws_handel', name: 'Muster Handel AG' }] },
      },
    });
    const partnersSent = (calls: { action: string; input: Record<string, unknown> }[], action: string) =>
      Object.fromEntries((calls.find((c) => c.action === action)?.input.lines as { account: string; partner?: string }[]).map((l) => [l.account, l.partner]));

    it('posts each line with its own partner and shows the field read-only', async () => {
      const { dialog, calls, onClose } = await openDrawer(handlers(), { mode: 'edit', entryId: 'je_two' });
      const note = await within(dialog).findByRole('note', { name: /Partner company: Each line keeps its partner company: Muster Service GmbH, Muster Handel AG/ });
      expect(note).toHaveTextContent('Several');
      expect(within(dialog).queryByRole('combobox', { name: 'Partner company' })).toBeNull();
      const post = within(dialog).getByRole('button', { name: 'Post' });
      await waitFor(() => expect(post).toBeEnabled());
      await userEvent.click(post);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(partnersSent(calls, 'post_entry')).toEqual({ [id('1100')]: 'ws_service', [id('2000')]: 'ws_handel' });
    });

    it('saves the draft with each line keeping its own partner', async () => {
      const { dialog, calls } = await openDrawer(handlers(), { mode: 'edit', entryId: 'je_two' });
      await within(dialog).findByRole('note', { name: /Each line keeps its partner company/ });
      const save = within(dialog).getByRole('button', { name: 'Save draft' });
      await waitFor(() => expect(save).toBeEnabled());
      await userEvent.click(save);
      await waitFor(() => expect(calls.some((c) => c.action === 'save_draft')).toBe(true));
      expect(partnersSent(calls, 'save_draft')).toEqual({ [id('1100')]: 'ws_service', [id('2000')]: 'ws_handel' });
    });
  });

  // Critic R3-1: a Konzernkonto line without a partner in a mixed entry (a new row, or an agent's line) never
  // dead-ends under a required partner: the field for lines without one is offered and fills only those.
  describe('a mixed entry with a Konzernkonto line that has no partner', () => {
    const entry = { id: 'je_three', date: '2026-07-01', ref: null, description: 'Konzernverrechnung', status: 'draft', source: 'manual', reversesEntryId: null };
    const lines = [
      { id: 'l1', account: id('1100'), debit: 10000, credit: null, partner: 'ws_service' },
      { id: 'l2', account: id('2000'), debit: null, credit: 6000, partner: 'ws_handel' },
      { id: 'l3', account: id('2000'), debit: null, credit: 4000 },
    ];
    it('offers the field for lines without one, and fills only that line', async () => {
      const { dialog, calls, onClose } = await openDrawer(
        {
          ...reads({
            ...SEAT_IC,
            seat: { ...SEAT_IC.seat, members: [{ companyWorkspaceId: 'ws_service', relation: 'held' }, { companyWorkspaceId: 'ws_handel', relation: 'held' }] },
          }),
          get_entry: { status: 200, body: { ok: true, entry, lines } },
          list_workspaces: {
            status: 200,
            body: { ok: true, workspaces: [{ workspaceId: 'ws_service', name: 'Muster Service GmbH' }, { workspaceId: 'ws_handel', name: 'Muster Handel AG' }] },
          },
        },
        { mode: 'edit', entryId: 'je_three' },
      );
      await within(dialog).findByRole('note', { name: /Each line keeps its partner company/ });
      await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Partner company for lines without one' }));
      await userEvent.click(await screen.findByRole('option', { name: 'Muster Handel AG' }));
      const post = within(dialog).getByRole('button', { name: 'Post' });
      await waitFor(() => expect(lastCompose(calls).map((l) => l.partner)).toEqual(['ws_service', 'ws_handel', 'ws_handel']));
      await waitFor(() => expect(post).toBeEnabled());
      await userEvent.click(post);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      const sent = calls.find((c) => c.action === 'post_entry')?.input.lines as { partner?: string }[];
      expect(sent.map((l) => l.partner)).toEqual(['ws_service', 'ws_handel', 'ws_handel']);
    });
  });
});
