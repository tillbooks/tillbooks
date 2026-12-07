/**
 * D215 points 1, 2, 6 and 8 on the ÜBERSICHT's Vorschläge card (the money path, critic before landing): the card
 * draws the same Buchungszeile as Pendenzen and Bank, and its choices send exactly what `openLineCommit.ts` names:
 * unchanged `approve_drafted_action`, another rule `book_bank_line { kind: 'rule' }`, Aufteilen the positions,
 * an open bill `open_item`, Ignorieren `ignore_bank_line`. None of it routes to Bank.
 *
 * SYNTHETIC BY CONSTRUCTION: invented counterparties, rules and amounts; the accounts are the pinned recording.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { parseVorschlaege } from '../Agent/vorschlagView';
import { draftedBankLine } from '../Attention/testing';
import { SuggestionsCard } from './SuggestionsCard';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const LINE = { ...draftedBankLine('s1', 'Lastschrift DRUCKEREI AARE', -3120), lineFacts: { date: '2026-11-14', counterparty: 'Druckerei Aare AG', text: 'Flyer November', amountMinor: -3120, currency: 'CHF' } };
const RULES = [
  { id: 'std_druck', counterpartyLabel: 'Druckerei Aare AG', direction: 'out', outcome: 'legs', label: null, matchText: null, legs: [{ accountId: 'acc_56', accountNumber: '6500', accountName: 'Büro', taxCode: null, amount: { kind: 'rest' } }] },
];

function world(over: Canned = {}): Canned {
  return {
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_s1', ruleIds: ['std_druck'], receiptCount: 0, standardId: null, proposal: null }] }),
    list_bank_standards: ok({ standards: RULES }),
    list_vendor_bills: ok({ bills: [{ id: 'vb_121', vendorReference: 'K-121', vendorName: 'Druckerei Aare AG', openMinor: 3120, currency: 'CHF' }] }),
    vat_codes: ok({ taxCodes: [] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.auto_rule_confirm' ? 'never' : input.key === 'bank.ignore_default_reason' ? 'booked_elsewhere' : undefined } }),
    approve_drafted_action: ok({ status: 'executed' }),
    book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_s1', entryId: 'je_9' }),
    ignore_bank_line: ok({ state: 'ignored', bankTxnId: 'btx_s1' }),
    ...over,
  };
}

function renderCard(canned: Canned, seed: Record<string, string> = {}) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const items = parseVorschlaege({ actions: [LINE] }).items;
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefsStore({ 'overview.suggestions_layout': 'flat', ...seed })}>
            <MemoryRouter initialEntries={['/overview']}>
              <SuggestionsCard load={{ state: 'ready', items }} reload={() => {}} workspaceId="ws_test" />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
const line = () => document.querySelector('.pl') as HTMLElement;
const acts = () => line().querySelector('.bz-c--acts') as HTMLElement;
const openIt = async () => {
  await screen.findByText('Druckerei Aare AG');
  await settle();
  fireEvent.click(within(line()).getByText('Druckerei Aare AG'));
  await settle();
};
const pick = async (combobox: HTMLElement, value: string) => {
  fireEvent.click(combobox);
  const option = await waitFor(() => {
    const o = document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
    if (o === null) throw new Error(`no option ${value}`);
    return o;
  });
  fireEvent.click(option);
  await settle();
};
const writes = (calls: Call[]) => calls.filter((c) => ['approve_drafted_action', 'book_bank_line', 'ignore_bank_line', 'set_bank_standard'].includes(c.action));

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

describe('D215 Übersicht: the Vorschläge card draws the Buchungszeile and books on the verbs that exist', () => {
  it('the card list is the full line, free of the compact row overrides', async () => {
    renderCard(world());
    await openIt();
    expect(line()).toHaveClass('pl--full');
    expect(document.querySelector('.uebersicht-sugg__list')).toHaveAttribute('data-open-line', 'full');
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toBeInTheDocument();
  });

  it('unchanged: approve_drafted_action only', async () => {
    const { calls } = renderCard(world());
    await openIt();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)).toEqual([{ action: 'approve_drafted_action', input: { workspaceId: 'ws_test', actionId: 's1' } }]);
  });

  it('a rule from the dropdown books by that rule', async () => {
    const { calls } = renderCard(world());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_druck');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { workspaceId: 'ws_test', bankTxnId: 'btx_s1', target: { kind: 'rule', standardId: 'std_druck', asks: {} } } });
  });

  it('Aufteilen books every position with its gross amount', async () => {
    const { calls } = renderCard(world());
    await openIt();
    fireEvent.click(within(line()).getByRole('button', { name: 'Aufteilen' }));
    await settle();
    await pick(within(line()).getByRole('combobox', { name: 'Konto der Position 2' }), 'acc_51');
    await userEvent.type(within(line()).getByRole('textbox', { name: /Betrag der Position 2/ }), '1.20');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { target: { kind: 'accounts', legs: [{ accountId: 'acc_57', amountMinor: 3000 }, { accountId: 'acc_51', amountMinor: 120 }] } } });
  });

  it('an open bill books the open item', async () => {
    const { calls } = renderCard(world());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Konto' }), 'item:vb_121');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { target: { kind: 'open_item', documentId: 'vb_121' } } });
  });

  it('Ignorieren: ignore_bank_line naming no reason (the engine default), nothing approved', async () => {
    const { calls } = renderCard(world());
    await openIt();
    await settle();
    fireEvent.click(within(line()).getByRole('button', { name: 'Ignorieren' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)).toEqual([{ action: 'ignore_bank_line', input: expect.objectContaining({ workspaceId: 'ws_test', bankTxnId: 'btx_s1' }) }]);
    // Critic F6: no reason chosen, none sent: the engine applies bank.ignore_default_reason.
    expect(writes(calls)[0]?.input).not.toHaveProperty('reason');
  });
});

describe('D215 critic: a double click on the card\'s commit sends one request', () => {
  it('Buchen twice in a row books once', async () => {
    const { calls } = renderCard(world({ book_bank_line: () => new Promise<RestResponse>((resolve) => setTimeout(() => resolve(ok({ state: 'booked', bankTxnId: 'btx_s1' })), 60)) }));
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_druck');
    const commit = within(acts()).getByRole('button', { name: 'Buchen' });
    fireEvent.click(commit);
    fireEvent.click(commit);
    await settle();
    await settle();
    expect(writes(calls).filter((c) => c.action === 'book_bank_line')).toHaveLength(1);
  });
});

describe('D215 critic gap 2 (Übersicht guard): a changed draft its text rule proposed adapts no rule', () => {
  it('Neue Regel aus dieser Zeile saves through the slot (fromBankTxnId), never the text rule\'s standardId', async () => {
    const TEXT_RULE = { id: 'std_txt', counterpartyLabel: 'Druckerei Aare AG', direction: 'out', outcome: 'legs', label: null, matchText: 'Flyer', viaAccountId: null, legs: [{ accountId: 'acc_57', accountNumber: '6570', accountName: 'Informatik', taxCode: null, amount: { kind: 'rest' } }] };
    const calls: Call[] = [];
    const canned = world({
      list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_s1', ruleIds: ['std_txt'], receiptCount: 0, standardId: 'std_txt', proposal: { reasonCode: 'standard' } }] }),
      list_bank_standards: ok({ standards: [TEXT_RULE] }),
      set_bank_standard: ok({ standard: { id: 'std_new' }, supersededId: null, unchanged: false }),
    });
    const transport: Transport = async (action, input) => {
      calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
      const entry = canned[action];
      if (entry === undefined) return { status: 200, body: { ok: true } };
      return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
    };
    const items = parseVorschlaege({ actions: [{ ...LINE, changedSinceProposal: true }] }).items;
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={prefsStore({ 'overview.suggestions_layout': 'flat' })}>
              <MemoryRouter initialEntries={['/overview']}>
                <SuggestionsCard load={{ state: 'ready', items }} reload={() => {}} workspaceId="ws_test" />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls).some((c) => c.action === 'set_bank_standard')).toBe(true));
    const saved = writes(calls).find((c) => c.action === 'set_bank_standard')?.input;
    expect(saved).toMatchObject({ fromBankTxnId: 'btx_s1', expectSlotStandardId: null });
    expect(saved).not.toHaveProperty('standardId');
  });
});

