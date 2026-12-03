/**
 * 18.11.2026 finding (launch-video capture on 1.0.0-beta.6): an agent's bank bookings drafted through A20's
 * `create_entry_for_txn` rendered degraded in Pendenzen: the generic title "Banktransaktion buchen", the raw
 * `btxn_…` id with the account and MWST code as plain text, two icons and no star, and "6 Bankzeilen zu buchen"
 * beside the six proposals. The engine now LISTS such a draft as the `book_bank_line` Vorschlag it stands for
 * (re-cut v3: stored and run as called) and counts its line once. Rendered here from the answers the engine gives for it; every assertion is about
 * what the row shows and which verbs it sends:
 *
 *  - the row: the counterparty, the account, the D207 star; no raw line id anywhere on the page, no generic
 *    verb title, and no "Bankzeilen zu buchen" row beside it;
 *  - the open line: the account and MWST pickers with the drafted values;
 *  - unchanged, Freigeben sends exactly the approval; the star books first and then saves the rule.
 *
 * SYNTHETIC BY CONSTRUCTION: invented counterparties and amounts; the accounts are the pinned `list_accounts`
 * recording.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { resetPrefsModuleForTests } from '../../lib/prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { Attention } from './index';
import { bankVorschlag, groupedOf } from './testing';
import { prefsStore as compactPrefs } from '../Bank/test-prefs';
import { PrefsProvider } from '../../lib/prefs';

/** D215 point 8: this suite pins D208's compact line, now the setting value `attention.open_line = compact`. */
const COMPACT_LINE = { 'attention.open_line': 'compact' } as const;

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function renderHub(canned: Canned) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={compactPrefs(COMPACT_LINE)}>
          <MemoryRouter initialEntries={['/attention']}>
            <Routes>
              <Route path="/attention" element={<Attention />} />
            </Routes>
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

const ACCOUNT = listAccountsFixture.accounts.find((a) => a.number === '6570') as { id: string; number: string };
const TXN = 'btxn_7f3a9c21d0';

/**
 * `list_drafted_actions` for an agent's `create_entry_for_txn { bankTxnId, contraAccountId, taxCode,
 * idempotencyKey: 'k1' }` as the engine LISTS it (re-cut v3): the `book_bank_line` decision it stands for, the
 * text the wrapper will post (none was given: "Bankbuchung <bank reference>"), no key, `calledAs` keeping the
 * stored call (what approval runs), and the line's facts beside it.
 */
const DRAFTED = {
  actionId: 'a1',
  actor: 'agent',
  dialCapability: 'post',
  actionTool: 'book_bank_line',
  payload: {
    workspaceId: 'ws_test',
    agentReason: 'Hosting monatlich',
    bankTxnId: TXN,
    target: { kind: 'accounts', legs: [{ accountId: ACCOUNT.id, amountMinor: -4275, taxCode: 'VST-M' }] },
    text: 'Bankbuchung 20261107000042',
  },
  calledAs: {
    actionTool: 'create_entry_for_txn',
    payload: { workspaceId: 'ws_test', agentReason: 'Hosting monatlich', bankTxnId: TXN, contraAccountId: ACCOUNT.id, taxCode: 'VST-M', idempotencyKey: 'k1' },
  },
  status: 'pending',
  createdAt: '2026-11-18T07:00:00.000Z',
  batchable: false,
  lineFacts: { date: '2026-11-07', counterparty: 'Beispiel Hosting AG', text: 'Lastschrift BEISPIEL HOSTING 07.11', amountMinor: -4275, currency: 'CHF' },
};

/** The `attention_list` row the engine composes for it (as the bank-line decision), and NO waiting-lines row. */
const ROW = bankVorschlag('a1', {
  subtitleParams: { tool: 'book_bank_line', date: '2026-11-07', target: '6570 Informatik, Software und Lizenzen', targetKind: 'accounts', counterparty: 'Beispiel Hosting AG' },
  amountMinor: -4275,
});

function world(over: Canned = {}): Canned {
  return {
    attention_list: ok(groupedOf([ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [DRAFTED] }),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [{ bankTxnId: TXN, ruleIds: [], receiptCount: 0, standardId: null, proposal: null }] }),
    list_bank_standards: ok({ standards: [] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, label: 'Vorsteuer Material', active: true, formLine: '400' }] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.auto_rule_confirm' ? 'never' : undefined } }),
    approve_drafted_action: ok({ status: 'executed' }),
    set_bank_standard: ok({ standard: { id: 'std_7' }, supersededId: null, unchanged: false }),
    ...over,
  };
}

const lineEl = () => document.querySelector('.pl') as HTMLElement;
const acts = () => lineEl().querySelector('.pl-acts') as HTMLElement;
const openLine = async () => {
  await screen.findByText('Beispiel Hosting AG');
  await settle();
  fireEvent.click(lineEl().querySelector('button.pl-main') as HTMLElement);
  return lineEl().querySelector('.pl-open') as HTMLElement;
};

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

describe('a Vorschlag the agent drafted through create_entry_for_txn', () => {
  it('renders the full bank row: counterparty, account, the star; no raw line id, no generic title, no waiting-lines row', async () => {
    renderHub(world());
    await screen.findByText('Beispiel Hosting AG');
    await settle();
    expect(lineEl().querySelector('.pl-account-text')?.textContent).toContain('6570');
    expect(within(lineEl()).getByRole('button', { name: 'Freigeben und als Regel speichern' })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('btxn_');
    expect(document.body.textContent).not.toContain('create_entry_for_txn');
    expect(screen.queryByText('Banktransaktion buchen')).toBeNull();
    expect(screen.queryByText(/Bankzeilen? zu buchen/)).toBeNull();
  });

  it('opened: the account and MWST pickers carry the drafted values', async () => {
    renderHub(world());
    const open = await openLine();
    await settle();
    expect(within(open).getByRole('combobox', { name: 'Konto' }).textContent).toContain('6570');
    // A code the book lists is named by its words.
    expect(within(open).getByRole('combobox', { name: 'MWST-Code' }).textContent).toContain('Vorsteuer 8.1 %');
  });

  it('unchanged, Freigeben sends exactly the approval of the Vorschlag', async () => {
    const { calls } = renderHub(world());
    await openLine();
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'approve_drafted_action')).toBe(true));
    const approval = calls.find((c) => c.action === 'approve_drafted_action');
    expect(approval?.input.actionId).toBe('a1');
    expect(calls.some((c) => c.action === 'create_entry_for_txn' || c.action === 'book_bank_line')).toBe(false);
  });

  it('the star: the approval first, then the rule from the line, booking to the drafted account and code', async () => {
    const { calls } = renderHub(world());
    await screen.findByText('Beispiel Hosting AG');
    await settle();
    fireEvent.click(within(lineEl()).getByRole('button', { name: 'Freigeben und als Regel speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    const order = calls.map((c) => c.action).filter((a) => a === 'approve_drafted_action' || a === 'set_bank_standard');
    expect(order).toEqual(['approve_drafted_action', 'set_bank_standard']);
    const rule = calls.find((c) => c.action === 'set_bank_standard')?.input as Record<string, unknown>;
    expect(rule.fromBankTxnId).toBe(TXN);
    expect(JSON.stringify(rule)).toContain(ACCOUNT.id);
    expect(JSON.stringify(rule)).toContain('VST-M');
  });
});
