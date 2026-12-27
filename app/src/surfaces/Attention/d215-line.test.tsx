/**
 * D215 points 1, 2, 6 and 8 on PENDENZEN (the money path, critic before landing): the Vorschlag row is the shared
 * Buchungszeile (`attention.open_line = full`, the default), and every booking the person chooses on it sends the
 * verb and target `openLineCommit.ts` names, never a door to Bank:
 *
 *  - unchanged: Freigeben is `approve_drafted_action` and nothing else;
 *  - another rule from the rule dropdown: `book_bank_line { target: { kind: 'rule', standardId, asks: {} } }`;
 *  - Aufteilen: `book_bank_line` with every position and its gross amount, the first holding the rest;
 *  - an open bill from the account list: `book_bank_line { target: { kind: 'open_item', documentId } }`;
 *  - Ignorieren: `ignore_bank_line` with the workspace's default reason;
 *  - `attention.open_line = compact` keeps D208's line.
 *
 * SYNTHETIC BY CONSTRUCTION: invented counterparties, rules and amounts; the accounts are the pinned recording.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { Attention } from './index';
import { bankVorschlag, draftedBankLine, groupedOf, linesRow } from './testing';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/** Where a row's click led (any route but Pendenzen). */
function Landed() {
  const { pathname, search } = useLocation();
  return <p data-testid="landed">{`${pathname}${search}`}</p>;
}

function renderHub(canned: Canned, seed: Record<string, string> | null = null) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const tree: ReactNode = (
    <MemoryRouter initialEntries={['/attention']}>
      <Routes>
        <Route path="/attention" element={<Attention />} />
        <Route path="*" element={<Landed />} />
      </Routes>
    </MemoryRouter>
  );
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">{seed === null ? tree : <PrefsProvider store={prefsStore(seed)}>{tree}</PrefsProvider>}</WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

const OUT = draftedBankLine('a1', 'Lastschrift PAPETERIE SONNHALDE 12.11', -4870);
const OUT_ROW = bankVorschlag('a1', {
  subtitleParams: { tool: 'book_bank_line', date: '2026-11-12', target: '6570 Informatik, Software und Lizenzen', targetKind: 'accounts', counterparty: 'Papeterie Sonnhalde GmbH' },
  amountMinor: -4870,
});
const OUT_LINE = { ...OUT, lineFacts: { date: '2026-11-12', counterparty: 'Papeterie Sonnhalde GmbH', text: 'Rechnung 4711', amountMinor: -4870, currency: 'CHF' } };

/** Two rules of the counterparty: the one the line books by, and another one booking to 6500. */
const RULES = [
  { id: 'std_it', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'legs', label: null, matchText: null, legs: [{ accountId: 'acc_57', accountNumber: '6570', accountName: 'Informatik', taxCode: null, amount: { kind: 'rest' } }] },
  { id: 'std_buero', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'legs', label: null, matchText: 'Büro', legs: [{ accountId: 'acc_56', accountNumber: '6500', accountName: 'Büro', taxCode: null, amount: { kind: 'rest' } }] },
];

function world(over: Canned = {}): Canned {
  return {
    attention_list: ok(groupedOf([OUT_ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [OUT_LINE] }),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_it', 'std_buero'], receiptCount: 0, standardId: null, proposal: null }] }),
    list_bank_standards: ok({ standards: RULES }),
    list_vendor_bills: ok({ bills: [{ id: 'vb_118', vendorReference: 'K-118', vendorName: 'Papeterie Sonnhalde GmbH', openMinor: 4870, currency: 'CHF' }] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, label: 'Vorsteuer Material', active: true, formLine: '400' }] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.auto_rule_confirm' ? 'never' : input.key === 'bank.ignore_default_reason' ? 'clearing_account' : undefined } }),
    approve_drafted_action: ok({ status: 'executed' }),
    book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_a1', entryId: 'je_1' }),
    ignore_bank_line: ok({ state: 'ignored', bankTxnId: 'btx_a1' }),
    ...over,
  };
}

const line = () => document.querySelector('.pl') as HTMLElement;
const acts = () => line().querySelector('.bz-c--acts') as HTMLElement;
const openIt = async () => {
  await screen.findByText('Papeterie Sonnhalde GmbH');
  await settle();
  fireEvent.click(within(line()).getByText('Papeterie Sonnhalde GmbH'));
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
const writes = (calls: Call[]) => calls.filter((c) => ['approve_drafted_action', 'book_bank_line', 'ignore_bank_line', 'set_bank_standard', 'reject_drafted_action'].includes(c.action));

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

describe('D215 Pendenzen: the row is the Buchungszeile', () => {
  it('closed: the counterparty, the booking text, the signed amount and the actions; open: the text field, the rule dropdown and the legs', async () => {
    renderHub(world());
    await openIt();
    expect(line()).toHaveClass('pl--full');
    expect(within(line()).getByRole('textbox', { name: 'Buchungstext' })).toBeInTheDocument();
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toBeInTheDocument();
    const legs = within(line()).getByRole('table', { name: 'Soll und Haben' });
    // UI pilot (21.11.2026, round 3): Soll, Haben, MWST, Betrag (Soll an Haben); D261 two rows (the default) drops the
    // "Buchung" label column of a single booking, `one_row` keeps it first.
    expect(within(legs).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Soll', 'Haben', 'MWST', 'Betrag']);
    // No door to Bank: Pendenzen keeps every action itself (D215 point 6).
    expect(document.querySelector('a[href^="/bank"]')).toBeNull();
  });

  it('unchanged: Freigeben is approve_drafted_action and nothing else', async () => {
    const { calls } = renderHub(world());
    await openIt();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)).toEqual([{ action: 'approve_drafted_action', input: { workspaceId: 'ws_test', actionId: 'a1' } }]);
  });

  it('another rule from the dropdown: Buchen books by that rule, never approves the draft', async () => {
    const { calls } = renderHub(world());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_buero');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const [booked] = writes(calls);
    expect(booked?.action).toBe('book_bank_line');
    expect(booked?.input).toMatchObject({ workspaceId: 'ws_test', bankTxnId: 'btx_a1', target: { kind: 'rule', standardId: 'std_buero', asks: {} } });
    expect(String(booked?.input.idempotencyKey)).toMatch(/^d208-line:a1:/);
  });

  it('Aufteilen: a second position books both legs with their gross amounts, the first holding the rest', async () => {
    const { calls } = renderHub(world());
    await openIt();
    fireEvent.click(within(line()).getByRole('button', { name: 'Aufteilen' }));
    await settle();
    await pick(within(line()).getByRole('combobox', { name: 'Konto der Position 2' }), 'acc_56');
    await userEvent.type(within(line()).getByRole('textbox', { name: /Betrag der Position 2/ }), '10.00');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      action: 'book_bank_line',
      input: { bankTxnId: 'btx_a1', target: { kind: 'accounts', legs: [{ accountId: 'acc_57', amountMinor: 3870 }, { accountId: 'acc_56', amountMinor: 1000 }] } },
    });
  });

  it('an open bill from the account list books the open item', async () => {
    const { calls } = renderHub(world());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Konto' }), 'item:vb_118');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { bankTxnId: 'btx_a1', target: { kind: 'open_item', documentId: 'vb_118' } } });
    expect(writes(calls)[0]?.input.text).toBeUndefined();
  });

  it('Ignorieren is one click: ignore_bank_line naming no reason, so the engine applies the workspace default (critic F6)', async () => {
    const { calls } = renderHub(world());
    await openIt();
    await settle();
    fireEvent.click(within(line()).getByRole('button', { name: 'Ignorieren' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'ignore_bank_line', input: { workspaceId: 'ws_test', bankTxnId: 'btx_a1' } });
    expect(writes(calls)[0]?.input).not.toHaveProperty('reason');
  });

  it('critic F6: Ignorieren before settings_get answers sends no stale reason (nothing waits on the Studio\'s copy)', async () => {
    const { calls } = renderHub(world({ settings_get: () => new Promise<RestResponse>(() => undefined) }));
    await screen.findByText('Papeterie Sonnhalde GmbH');
    fireEvent.click(within(line()).getByText('Papeterie Sonnhalde GmbH'));
    fireEvent.click(within(line()).getByRole('button', { name: 'Ignorieren' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.action).toBe('ignore_bank_line');
    expect(writes(calls)[0]?.input).not.toHaveProperty('reason');
  });

  it('`attention.open_line = compact` keeps D208\'s line beneath', async () => {
    renderHub(world(), { 'attention.open_line': 'compact' });
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(line()).not.toHaveClass('pl--full');
    expect(line().querySelector('button.pl-main')).not.toBeNull();
  });
});

/** A draft that books to 6570 WITH a Vorsteuer code, on a line without rules (critic F1). */
const TAXED = { ...OUT_LINE, payload: { ...(OUT as { payload: Record<string, unknown> }).payload, target: { kind: 'accounts', legs: [{ accountId: 'acc_57', taxCode: 'VST-M', amountMinor: -4870 }] } } };

describe('D215 critic F1: "Ohne MWST" chosen on a taxed draft stays without MWST', () => {
  const taxedWorld = () =>
    world({
      list_drafted_actions: ok({ actions: [TAXED] }),
      list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: [], receiptCount: 0, standardId: null, proposal: null }] }),
      list_bank_standards: ok({ standards: [] }),
      set_bank_standard: ok({ standard: { id: 'std_new' }, supersededId: null, unchanged: false }),
    });

  it('the booking carries no taxCode', async () => {
    const { calls } = renderHub(taxedWorld());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'MWST-Code' }), '');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const booked = writes(calls)[0];
    expect(booked?.action).toBe('book_bank_line');
    const legs = (booked?.input.target as { legs: Record<string, unknown>[] }).legs;
    expect(legs[0]?.accountId).toBe('acc_57');
    expect(legs[0]).not.toHaveProperty('taxCode');
  });

  it('"Neue Regel aus dieser Zeile" saves the rule without the code too', async () => {
    const { calls } = renderHub(taxedWorld());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'MWST-Code' }), '');
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls).map((c) => c.action)).toEqual(['book_bank_line', 'set_bank_standard']));
    const saved = writes(calls)[1]?.input as { legs: { accountId: string; taxCode: string | null }[] };
    expect(saved.legs).toEqual([expect.objectContaining({ accountId: 'acc_57', taxCode: null })]);
  });
});

describe('D216 W6: a new rule from a Pendenzen line carries the comment to the agent (money-path adjacent: the exact requests)', () => {
  const taxedWorld = () =>
    world({
      list_drafted_actions: ok({ actions: [TAXED] }),
      list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: [], receiptCount: 0, standardId: null, proposal: null }] }),
      list_bank_standards: ok({ standards: [] }),
      set_bank_standard: ok({ standard: { id: 'std_new' }, supersededId: null, unchanged: false }),
    });

  it('the comment field shows with "Neue Regel"; Buchen books as before and the rule save carries `note`', async () => {
    const { calls } = renderHub(taxedWorld());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    const field = within(line()).getByRole('textbox', { name: 'Kommentar an den Agenten' });
    fireEvent.change(field, { target: { value: 'Papeterie ist Büromaterial.' } });
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    // The draft as it stands is approved (a comment changes no booking), then the rule is saved with the comment.
    await waitFor(() => expect(writes(calls).map((c) => c.action)).toEqual(['approve_drafted_action', 'set_bank_standard']));
    expect(writes(calls)[0]?.input).not.toHaveProperty('note');
    expect(JSON.stringify(writes(calls)[0]?.input)).not.toContain('Papeterie ist');
    expect(writes(calls)[1]?.input).toMatchObject({ note: 'Papeterie ist Büromaterial.' });
  });

  it('an untouched comment sends no `note` (the rule keeps what it had)', async () => {
    const { calls } = renderHub(taxedWorld());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls).map((c) => c.action)).toEqual(['approve_drafted_action', 'set_bank_standard']));
    expect(writes(calls)[1]?.input).not.toHaveProperty('note');
  });

  it('`lines.rule_note = off` shows no comment field', async () => {
    renderHub(taxedWorld(), { 'lines.rule_note': 'off' });
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    expect(within(line()).queryByRole('textbox', { name: 'Kommentar an den Agenten' })).toBeNull();
  });
});

/** The open line whole, as list_bank_inbox answers it (the facts, the bank side and Abgleichen read it). */
const INBOX_LINE = {
  bankTxnId: 'btx_a1',
  bankAccountId: 'ba_1',
  statementId: 'st_1',
  state: 'open',
  bookingDate: '2026-11-12',
  valueDate: '2026-11-12',
  amountMinor: -4870,
  currency: 'CHF',
  creditDebit: 'DBIT',
  counterparty: { name: 'Papeterie Sonnhalde GmbH', iban: null },
  remittance: { text: 'Rechnung 4711', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  entryRef: null,
  receiptCount: 0,
  ruleIds: ['std_it', 'std_buero'],
  standardId: null,
  proposal: null,
};

describe('D215 critic F2: a split survives a rule tried and taken back, and a match undone', () => {
  const splitTwo = async () => {
    fireEvent.click(within(line()).getByRole('button', { name: 'Aufteilen' }));
    await settle();
    await pick(within(line()).getByRole('combobox', { name: 'Konto der Position 2' }), 'acc_56');
    await userEvent.type(within(line()).getByRole('textbox', { name: /Betrag der Position 2/ }), '10.00');
  };
  const twoLegs = { kind: 'accounts', legs: [{ accountId: 'acc_57', amountMinor: 3870 }, { accountId: 'acc_56', amountMinor: 1000 }] };

  it('Aufteilen, then a rule, then Keine Regel: Buchen books the two positions', async () => {
    const { calls } = renderHub(world());
    await openIt();
    await splitTwo();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_buero');
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:none');
    expect(within(line()).getByRole('combobox', { name: 'Konto der Position 2' })).toBeInTheDocument();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { target: twoLegs } });
  });

  it('Aufteilen, then Abgleichen, then the match undone: Buchen books the two positions', async () => {
    const { calls } = renderHub(
      world({
        list_bank_inbox: ok({ lines: [INBOX_LINE], summary: [], nextCursor: null }),
        list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Hausbank', iban: '', currency: 'CHF', ledgerAccountId: 'acc_2' }] }),
        general_ledger: ok({ lines: [{ entryId: 'je_311', date: '2026-11-11', description: 'Papeterie von Hand', debitMinor: 0, creditMinor: 4870 }] }),
      }),
    );
    await openIt();
    await splitTwo();
    fireEvent.click(within(line()).getByRole('button', { name: 'Mit Buchung abgleichen' }));
    await settle();
    await pick(await waitFor(() => within(line()).getByRole('combobox', { name: 'Mit Buchung abgleichen' })), 'je_311');
    fireEvent.click(within(line()).getByRole('button', { name: 'Abgleich lösen' }));
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { target: twoLegs } });
  });
});

describe('D215 critic F3: a new rule from a rule-sourced line names the rule it supersedes', () => {
  it('the line booked by its rule: "Neue Regel aus dieser Zeile" says it replaces that rule', async () => {
    renderHub(
      world({
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_it'], receiptCount: 0, standardId: 'std_it', proposal: { reasonCode: 'standard' } }] }),
        list_bank_standards: ok({ standards: [RULES[0]] }),
      }),
    );
    await openIt();
    fireEvent.click(within(line()).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:new"]');
      if (o === null) throw new Error('no new-rule option');
      return o;
    });
    expect(option.querySelector('.select-option-hint')).toHaveTextContent(/^ersetzt «Papeterie Sonnhalde GmbH»/);
  });
});

describe('D215 critic F4: a payout line is read-only until D212 phase B', () => {
  it('no account or MWST field, no Aufteilen, no open item, the rule dropdown closed; Freigeben stays', async () => {
    const IN = { ...draftedBankLine('a1', 'Gutschrift ZAHLHAUS PAYOUT', 2375), lineFacts: { date: '2026-11-12', counterparty: 'Zahlhaus Payments', text: 'Payout 41', amountMinor: 2375, currency: 'CHF' } };
    const IN_ROW = bankVorschlag('a1', { subtitleParams: { tool: 'book_bank_line', date: '2026-11-12', target: '6570', targetKind: 'accounts', counterparty: 'Zahlhaus Payments' }, amountMinor: 2375 });
    renderHub(
      world({
        attention_list: ok(groupedOf([IN_ROW], { grouping: 'by_kind' })),
        list_drafted_actions: ok({ actions: [IN] }),
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: [], receiptCount: 0, standardId: null, proposal: null }] }),
        list_open_items: ok({ items: [{ kind: 'document', documentId: 'doc_1', number: 'R-41', customerName: 'Zahlhaus Payments', openMinor: 2375, currency: 'CHF' }] }),
        settlement_payout_for_bank_line: ok({ matches: [{ payoutId: 'po_41' }] }),
      }),
    );
    await screen.findByText('Zahlhaus Payments');
    await settle();
    fireEvent.click(within(line()).getByText('Zahlhaus Payments'));
    await settle();
    await waitFor(() => expect(within(line()).queryByRole('combobox', { name: 'Konto' })).toBeNull());
    expect(within(line()).queryByRole('combobox', { name: 'MWST-Code' })).toBeNull();
    expect(within(line()).queryByRole('button', { name: 'Aufteilen' })).toBeNull();
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toBeDisabled();
    expect(within(acts()).getByRole('button', { name: 'Freigeben' })).toBeInTheDocument();
  });
});

describe('D215 critic F5: "Nicht buchen" from the rule dropdown decides with the rule\'s own reason and note', () => {
  it('a rule without a reason sends none (the engine default) and its note', async () => {
    const IGN = { id: 'std_ign', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'ignore', label: null, matchText: 'Übertrag', ignoreReason: null, ignoreNote: 'Übertrag eigene Konten', legs: [] };
    const { calls } = renderHub(
      world({
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_ign'], receiptCount: 0, standardId: null, proposal: null }] }),
        list_bank_standards: ok({ standards: [IGN] }),
      }),
    );
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_ign');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Ignorieren' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const sent = writes(calls)[0];
    expect(sent?.action).toBe('ignore_bank_line');
    expect(sent?.input).toMatchObject({ bankTxnId: 'btx_a1', standardId: 'std_ign', note: 'Übertrag eigene Konten' });
    expect(sent?.input).not.toHaveProperty('reason');
  });
});

describe('D215 critic F8: under lines.rule_save = star the star leaves while a chosen booking stands', () => {
  it('the star shows on the draft and goes once a rule is chosen (that booking saves no rule)', async () => {
    renderHub(world(), { 'lines.rule_save': 'star' });
    await openIt();
    expect(within(acts()).getByRole('button', { name: /als Regel speichern/ })).toBeInTheDocument();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_buero');
    expect(within(acts()).queryByRole('button', { name: /als Regel speichern/ })).toBeNull();
  });
});

describe('D215 critic: a double click on the commit sends one request', () => {
  it('Buchen twice in a row books once', async () => {
    const { calls } = renderHub(world({ book_bank_line: () => new Promise<RestResponse>((resolve) => setTimeout(() => resolve(ok({ state: 'booked', bankTxnId: 'btx_a1' })), 60)) }));
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:std_buero');
    const commit = within(acts()).getByRole('button', { name: 'Buchen' });
    fireEvent.click(commit);
    fireEvent.click(commit);
    await settle();
    await settle();
    expect(writes(calls).filter((c) => c.action === 'book_bank_line')).toHaveLength(1);
  });

  it('Ignorieren twice in a row ignores once', async () => {
    const { calls } = renderHub(world({ ignore_bank_line: () => new Promise<RestResponse>((resolve) => setTimeout(() => resolve(ok({ state: 'ignored' })), 60)) }));
    await openIt();
    const ignore = within(line()).getByRole('button', { name: 'Ignorieren' });
    fireEvent.click(ignore);
    fireEvent.click(ignore);
    await settle();
    await settle();
    expect(writes(calls).filter((c) => c.action === 'ignore_bank_line')).toHaveLength(1);
  });
});

describe('D215 point 1: the closed row reads date, counterparty, booking text, what it books, amount', () => {
  it('in that order, the amount signed against its figure', async () => {
    renderHub(world());
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    const row = line().querySelector('.bz-row') as HTMLElement;
    const cells = ['.bz-c--date', '.bz-party', '.bz-text', '[data-books]', '.bz-amount'].map((sel) => row.querySelector(sel) as HTMLElement);
    expect(cells.every((c) => c !== null)).toBe(true);
    for (let i = 0; i < cells.length - 1; i += 1) expect(cells[i]!.compareDocumentPosition(cells[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cells[0]).toHaveTextContent('12.11.');
    // D216 Z8 B: the code at its fixed place, its own column before the amount.
    expect(cells[4]).toHaveTextContent('−48.70');
    expect(row.querySelector('.bz-c--cur')).toHaveTextContent('CHF');
  });
});

describe('D215 review item 3: a draft whose rule changed reads "Regel geändert", as on Bank', () => {
  it('never the old rule\'s accounts', async () => {
    const RULED = { ...OUT_LINE, payload: { ...(OUT as { payload: Record<string, unknown> }).payload, target: { kind: 'rule', standardId: 'std_gone', asks: {} } } };
    renderHub(world({ list_drafted_actions: ok({ actions: [RULED] }) }));
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    // D216 Z7: "changed" is said once, by the glyph before the date; the cell shows what the engine proposes now
    // (here nothing: "Konto wählen"), never the old rule's accounts and never the words twice.
    await waitFor(() => expect(line().querySelector('.bz-c--status [data-stale]')).toHaveAccessibleName(/Regel seit dem Vorschlag geändert/));
    expect(line().querySelector('[data-books]')).not.toHaveTextContent('Regel geändert');
    expect(line().querySelector('[data-books]')).toHaveTextContent('Konto wählen');
  });
});

describe('D215 review item 3 (money path): a changed draft books the line itself, never routes to Bank', () => {
  it('the check is Buchen and sends book_bank_line with the draft\'s booking; no approval, no open-elsewhere glyph', async () => {
    const STALE_ROW = bankVorschlag('a1', { ...OUT_ROW, changedSinceProposal: true, deepLink: { route: '/bank', params: { line: 'btx_a1' } } });
    const { calls } = renderHub(world({ attention_list: ok(groupedOf([STALE_ROW], { grouping: 'by_kind' })), list_drafted_actions: ok({ actions: [{ ...OUT_LINE, changedSinceProposal: true }] }) }));
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(acts().querySelector('[data-icon="open"]')).toBeNull();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ action: 'book_bank_line', input: { bankTxnId: 'btx_a1', target: { kind: 'accounts', legs: [{ accountId: 'acc_57' }] } } });
  });
});

describe('D214 point 9 (review item 4): a Zu erledigen row opens on a click; only a money act keeps its word', () => {
  it('`row` (the default): no worded button, the way in a glyph named "Bankzeilen öffnen", the row click opens Bankzeilen', async () => {
    renderHub(world({ attention_list: ok(groupedOf([linesRow(5)], { grouping: 'by_kind' })) }));
    const glyph = await screen.findByRole('button', { name: 'Bankzeilen öffnen' });
    expect(glyph).toHaveClass('att-row-glyph');
    expect(glyph.textContent).toBe('');
    expect(screen.queryByText('Im Bankeingang öffnen')).toBeNull();
    fireEvent.click(screen.getByText('Testbank Betriebskonto'));
    expect((await screen.findByTestId('landed')).textContent).toMatch(/^\/bank\?/);
  });

  it('`text` keeps the worded button', async () => {
    renderHub(world({ attention_list: ok(groupedOf([linesRow(5)], { grouping: 'by_kind' })) }), { 'attention.todo_actions': 'text' });
    const button = await screen.findByRole('button', { name: 'Bankzeilen öffnen' });
    expect(button).toHaveTextContent('Bankzeilen öffnen');
    expect(button).not.toHaveClass('att-row-glyph');
  });
});

describe('D215 critic N1 and N2: a payout answer that arrives late wipes what was chosen before it; no star on a payout', () => {
  const IN = { ...draftedBankLine('a1', 'Gutschrift ZAHLHAUS PAYOUT', 2375), lineFacts: { date: '2026-11-12', counterparty: 'Zahlhaus Payments', text: 'Payout 41', amountMinor: 2375, currency: 'CHF' } };
  const IN_ROW = bankVorschlag('a1', { subtitleParams: { tool: 'book_bank_line', date: '2026-11-12', target: '6570', targetKind: 'accounts', counterparty: 'Zahlhaus Payments' }, amountMinor: 2375 });
  const lateWorld = () =>
    world({
      attention_list: ok(groupedOf([IN_ROW], { grouping: 'by_kind' })),
      list_drafted_actions: ok({ actions: [IN] }),
      list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: [], receiptCount: 0, standardId: null, proposal: null }] }),
      settlement_payout_for_bank_line: () => new Promise<RestResponse>((resolve) => setTimeout(() => resolve(ok({ matches: [{ payoutId: 'po_41' }] })), 150)),
    });
  const openPayout = async () => {
    await screen.findByText('Zahlhaus Payments');
    await settle();
    fireEvent.click(within(line()).getByText('Zahlhaus Payments'));
    await settle();
  };

  it('N1: an account chosen before the payout answer is dropped; the check approves the draft as drafted', async () => {
    const { calls } = renderHub(lateWorld());
    await openPayout();
    await pick(within(line()).getByRole('combobox', { name: 'Konto' }), 'acc_33');
    for (let i = 0; i < 5; i += 1) await settle();
    await waitFor(() => expect(within(line()).queryByRole('combobox', { name: 'Konto' })).toBeNull());
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.action).toBe('approve_drafted_action');
  });

  it('N2: under lines.rule_save = star, no star on a payout line', async () => {
    renderHub(lateWorld(), { 'lines.rule_save': 'star' });
    await openPayout();
    for (let i = 0; i < 5; i += 1) await settle();
    expect(within(acts()).queryByRole('button', { name: /als Regel speichern/ })).toBeNull();
  });
});

describe('D215 critic M1: a changed draft is never credited to a rule', () => {
  it('the rule now routes through a Durchlaufkonto: the row names the draft\'s own account, and Buchen books exactly those legs', async () => {
    const VIA_RULE = { id: 'std_it', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'legs', label: null, matchText: null, viaAccountId: 'acc_2', legs: [{ accountId: 'acc_57', accountNumber: '6570', accountName: 'Informatik', taxCode: null, amount: { kind: 'rest' } }] };
    const { calls } = renderHub(
      world({
        attention_list: ok(groupedOf([bankVorschlag('a1', { ...OUT_ROW, changedSinceProposal: true })], { grouping: 'by_kind' })),
        list_drafted_actions: ok({ actions: [{ ...OUT_LINE, changedSinceProposal: true }] }),
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_it'], receiptCount: 0, standardId: 'std_it', proposal: { reasonCode: 'standard' } }] }),
        list_bank_standards: ok({ standards: [VIA_RULE] }),
      }),
    );
    await openIt();
    const books = line().querySelector('[data-books]');
    expect(books === null ? '' : books.textContent).not.toMatch(/Aufgeteilt|Regel/);
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Keine Regel');
    const legs = within(line()).getByRole('table', { name: 'Soll und Haben' });
    expect(within(legs).getByRole('combobox', { name: 'Konto' })).toHaveTextContent('6570');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const target = writes(calls)[0]?.input.target as Record<string, unknown>;
    expect(target).toMatchObject({ kind: 'accounts', legs: [{ accountId: 'acc_57' }] });
    expect(target).not.toHaveProperty('viaAccountId');
  });
});

describe('D215 critic M1 (the decision): a changed draft that books exactly its rule is still not credited to it', () => {
  it('the dropdown checks no rule and the row names the account, not the rule', async () => {
    renderHub(
      world({
        attention_list: ok(groupedOf([bankVorschlag('a1', { ...OUT_ROW, changedSinceProposal: true })], { grouping: 'by_kind' })),
        list_drafted_actions: ok({ actions: [{ ...OUT_LINE, changedSinceProposal: true }] }),
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_it'], receiptCount: 0, standardId: 'std_it', proposal: { reasonCode: 'standard' } }] }),
        list_bank_standards: ok({ standards: [RULES[0]] }),
      }),
    );
    await openIt();
    expect(line().querySelector('[data-source="rule"]')).toBeNull();
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Keine Regel');
  });
});

describe('D215 critic L1: a changed Vorschlag that is no bank booking keeps an inert check and its way on', () => {
  it('the check is disabled with its reason; nothing is sent; the recovery control stays', async () => {
    const OTHER_ROW = bankVorschlag('a9', {
      subtitleParams: { tool: 'set_creditor_bank_profile', counterparty: 'Muster Lieferant AG' },
      amountMinor: undefined,
      changedSinceProposal: true,
      decisionOptions: [
        { id: 'approve', verb: 'approve_drafted_action', labelKey: 'agent.card.approve', role: 'primary', input: { actionId: 'a9' }, capability: 'manage_agent_dial' },
        { id: 'reject', verb: 'reject_drafted_action', labelKey: 'agent.card.reject', role: 'danger', input: { actionId: 'a9' }, capability: 'manage_agent_dial', reasonField: true },
        { id: 'check_in_bank', verb: null, labelKey: 'attention.act.checkInBank', role: 'link', input: {}, deepLink: { route: '/bank', params: { line: 'btx_9' } } },
      ],
    });
    const OTHER = { actionId: 'a9', actor: 'agent', dialCapability: 'post', actionTool: 'set_creditor_bank_profile', payload: { contactId: 'c_9' }, status: 'pending', createdAt: '2026-11-15T07:00:00.000Z', changedSinceProposal: true };
    const { calls } = renderHub(world({ attention_list: ok(groupedOf([OTHER_ROW], { grouping: 'by_kind' })), list_drafted_actions: ok({ actions: [OTHER] }) }));
    await waitFor(() => expect(document.querySelector('.pl')).not.toBeNull());
    await settle();
    const check = within(acts()).getByRole('button', { name: 'Freigeben' });
    expect(check).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(check);
    await settle();
    expect(writes(calls)).toEqual([]);
    expect(acts().querySelector('[data-icon="open"]')).not.toBeNull();
  });
});

describe('D215 critic gaps: the slot path of a rule with a Durchlaufkonto, and a changed draft adapts no rule', () => {
  const SLOT_VIA = { id: 'std_3', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'legs', label: 'Papeterie', matchText: null, viaAccountId: 'acc_via', legs: [{ accountId: 'acc_57', accountNumber: '6570', accountName: 'Informatik', taxCode: null, amount: { kind: 'rest' } }] };
  const slotWorld = () =>
    world({
      list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_3'], receiptCount: 0, standardId: 'std_3', proposal: { reasonCode: 'standard' } }] }),
      list_bank_standards: ok({ standards: [SLOT_VIA] }),
      set_bank_standard: ok({ standard: { id: 'std_new' }, supersededId: 'std_3', unchanged: false }),
    });
  const saved = (calls: Call[]) => writes(calls).find((c) => c.action === 'set_bank_standard')?.input;

  it('gap 1, dropdown: 6500, then Neue Regel aus dieser Zeile: the slot save, pinned to std_3, without its Durchlaufkonto', async () => {
    const { calls } = renderHub(slotWorld());
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Konto' }), 'acc_56');
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(saved(calls)).toBeDefined());
    expect(saved(calls)).toMatchObject({ fromBankTxnId: 'btx_a1', expectSlotStandardId: 'std_3', legs: [{ accountId: 'acc_56' }] });
    expect(saved(calls)).not.toHaveProperty('viaAccountId');
    expect(saved(calls)).not.toHaveProperty('standardId');
  });

  it('gap 1, star (lines.rule_save = star): the same slot save, without the Durchlaufkonto', async () => {
    const { calls } = renderHub(slotWorld(), { 'lines.rule_save': 'star' });
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Konto' }), 'acc_56');
    fireEvent.click(within(acts()).getByRole('button', { name: /als Regel speichern/ }));
    await waitFor(() => expect(saved(calls)).toBeDefined());
    expect(saved(calls)).toMatchObject({ fromBankTxnId: 'btx_a1', expectSlotStandardId: 'std_3', legs: [{ accountId: 'acc_56' }] });
    expect(saved(calls)).not.toHaveProperty('viaAccountId');
  });

  it('gap 2 (Pendenzen guard): a changed draft its text rule proposed saves through the slot, never adapting that rule', async () => {
    const TEXT_RULE = { id: 'std_txt', counterpartyLabel: 'Papeterie Sonnhalde GmbH', direction: 'out', outcome: 'legs', label: null, matchText: 'Rechnung', viaAccountId: null, legs: [{ accountId: 'acc_57', accountNumber: '6570', accountName: 'Informatik', taxCode: null, amount: { kind: 'rest' } }] };
    const { calls } = renderHub(
      world({
        attention_list: ok(groupedOf([bankVorschlag('a1', { ...OUT_ROW, changedSinceProposal: true })], { grouping: 'by_kind' })),
        list_drafted_actions: ok({ actions: [{ ...OUT_LINE, changedSinceProposal: true }] }),
        list_bank_inbox: ok({ lines: [{ bankTxnId: 'btx_a1', ruleIds: ['std_txt'], receiptCount: 0, standardId: 'std_txt', proposal: { reasonCode: 'standard' } }] }),
        list_bank_standards: ok({ standards: [TEXT_RULE] }),
        set_bank_standard: ok({ standard: { id: 'std_new' }, supersededId: null, unchanged: false }),
      }),
    );
    await openIt();
    await pick(within(line()).getByRole('combobox', { name: 'Regel' }), 'rule:new');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(saved(calls)).toBeDefined());
    expect(saved(calls)).toMatchObject({ fromBankTxnId: 'btx_a1', expectSlotStandardId: null });
    expect(saved(calls)).not.toHaveProperty('standardId');
  });
});

