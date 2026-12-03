/**
 * D221: the star "Freigeben und künftig automatisch" on a processor PAYOUT's line saves the settlement source's
 * payout rule (`set_bank_standard { outcome: 'payout', fromBankTxnId }`), never a Buchungsregel with legs.
 *
 *  - closed row, one click: the payout is approved as drafted, THEN the rule is saved (no legs sent; the engine reads
 *    the booking's own account changes);
 *  - a payout rule already standing for the source is named first and the save is pinned to it;
 *  - open row with a part moved: the line books with that override, THEN the rule is saved.
 *
 * SYNTHETIC BY CONSTRUCTION: invented ids, names and amounts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { Attention } from './index';
import { bankVorschlag, draftedBankLine, groupedOf } from './testing';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function renderHub(canned: Canned, seed: Record<string, string> = {}) {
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
      </Routes>
    </MemoryRouter>
  );
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefsStore(seed)}>{tree}</PrefsProvider>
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

// --- A card payment to one account -----------------------------------------------------------------------------
const OUT = { ...draftedBankLine('a1', 'Papeterie Sonnhalde GmbH, Büromaterial', -4870), lineFacts: { date: '2026-11-12', counterparty: 'Papeterie Sonnhalde GmbH', text: 'KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026', amountMinor: -4870, currency: 'CHF' } };
const OUT_ROW = bankVorschlag('a1', {
  subtitleParams: { tool: 'book_bank_line', date: '2026-11-12', target: '6570 Informatik, Software und Lizenzen', targetKind: 'accounts', counterparty: 'Papeterie Sonnhalde GmbH' },
  amountMinor: -4870,
});
const OUT_INBOX = {
  bankTxnId: 'btx_a1',
  bankAccountId: 'ba_1',
  statementId: 'st_1',
  state: 'open',
  bookingDate: '2026-11-12',
  valueDate: '2026-11-12',
  amountMinor: -4870,
  currency: 'CHF',
  creditDebit: 'DBIT',
  counterparty: { name: 'Papeterie Sonnhalde GmbH', iban: 'CH56 0000 0000 0000 0000 0' },
  remittance: { text: 'KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  entryRef: null,
  receiptCount: 0,
  ruleIds: [],
  standardId: null,
  proposal: null,
};

function world(over: Canned = {}): Canned {
  return {
    attention_list: ok(groupedOf([OUT_ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [OUT] }),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [OUT_INBOX], summary: [], nextCursor: null }),
    list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Hausbank', iban: '', currency: 'CHF', ledgerAccountId: 'acc_2' }] }),
    list_bank_standards: ok({ standards: [] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, label: 'Vorsteuer Material', active: true, formLine: '400' }] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.auto_rule_confirm' ? 'never' : undefined } }),
    approve_drafted_action: ok({ status: 'executed' }),
    ...over,
  };
}

const line = () => document.querySelector('.pl') as HTMLElement;
const acts = () => line().querySelector('.bz-c--acts') as HTMLElement;
const openIt = async (party = 'Papeterie Sonnhalde GmbH') => {
  await screen.findByText(party);
  await settle();
  fireEvent.click(within(line()).getByText(party));
  await settle();
};
// --- A processor's payout booked with all its parts ------------------------------------------------------------
const PLAN = 'e'.repeat(64);
const PAYOUT_TARGET = {
  kind: 'accounts',
  legs: [
    { accountId: 'acc_33', amountMinor: 45_000, taxCode: 'UST81', taxAmountMinor: 3_372 },
    { accountId: 'acc_33', amountMinor: 32_400, taxCode: 'UST81', taxAmountMinor: 2_428 },
    { accountId: 'acc_56', amountMinor: -2_970 },
    { accountId: 'acc_15', amountMinor: -10_480 },
  ],
  settlement: { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_1', planSha256: PLAN },
};
const PAYOUT_MINOR = 45_000 + 32_400 - 2_970 - 10_480;
const IN = { ...draftedBankLine('p1', 'Zahlhaus, Auszahlung', PAYOUT_MINOR), actor: 'system', payload: { bankTxnId: 'btx_p1', text: 'Zahlhaus, Auszahlung', target: PAYOUT_TARGET, idempotencyKey: 'k_p1' }, lineFacts: { date: '2026-11-19', counterparty: 'Zahlhaus Payments', text: 'ZAHLHAUS PAYMENTS AUSZAHLUNG PO-1', amountMinor: PAYOUT_MINOR, currency: 'CHF' } };
const IN_ROW = bankVorschlag('p1', { subtitleParams: { tool: 'book_bank_line', date: '2026-11-19', target: 'Auszahlung', targetKind: 'accounts', counterparty: 'Zahlhaus Payments' }, amountMinor: PAYOUT_MINOR });
const MATCH = {
  system: 'zahlhaus',
  processor: 'zahlhaus',
  clearingAccountId: 'acc_3',
  payoutEventId: 'po_1',
  payoutId: 'PO-1',
  day: '2026-11-19',
  amountMinor: -PAYOUT_MINOR,
  dayDistance: 0,
  composition: {
    basis: 'refs',
    events: [
      { eventId: 'e1', kind: 'sale', amountMinor: 45_000, vatMinor: 3_372, invoiceNumber: 'V-2291' },
      { eventId: 'e2', kind: 'sale', amountMinor: 32_400, vatMinor: 2_428, invoiceNumber: 'V-2293' },
      { eventId: 'e3', kind: 'platform_fee', amountMinor: -2_970, vatMinor: null },
      { eventId: 'e4', kind: 'third_party_payout', amountMinor: -10_480, vatMinor: null },
    ],
  },
};
const payoutWorld = (over: Canned = {}) =>
  world({
    attention_list: ok(groupedOf([IN_ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [IN] }),
    list_bank_inbox: ok({ lines: [{ ...OUT_INBOX, bankTxnId: 'btx_p1', amountMinor: PAYOUT_MINOR, creditDebit: 'CRDT', counterparty: { name: 'Zahlhaus Payments', iban: null }, remittance: { text: 'ZAHLHAUS PAYMENTS AUSZAHLUNG PO-1', referenceKind: 'NON', referenceValue: null, endToEndId: null } }], summary: [], nextCursor: null }),
    settlement_payout_for_bank_line: ok({ bankTxnId: 'btx_p1', direction: 'in', amountMinor: PAYOUT_MINOR, day: '2026-11-19', match: 'one', matches: [MATCH] }),
    ...over,
  });


beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

const STAR = 'Freigeben und als Regel speichern';
const ruleSaves = (calls: Call[]) => calls.filter((c) => c.action === 'set_bank_standard').map((c) => c.input);
const LIVE_RULE = { id: 'sprule_1', outcome: 'payout', scope: 'bank', label: null, matchText: null, legs: [], counterpartyLabel: 'Zahlhaus Payments', direction: 'in', payout: { system: 'zahlhaus', processor: 'zahlhaus', overrides: [] } };

describe('D221: the star on a payout line saves the source\'s payout rule', () => {
  it('closed row, one click: approves the payout as drafted, then saves the payout rule from it (no legs)', async () => {
    const { calls } = renderHub(payoutWorld({ set_bank_standard: ok({ standard: { id: 'sprule_9' }, supersededId: null, unchanged: false }) }));
    await screen.findByText('Zahlhaus Payments');
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: STAR }));
    await waitFor(() => expect(ruleSaves(calls)).toHaveLength(1));
    const order = calls.map((c) => c.action).filter((a) => a === 'approve_drafted_action' || a === 'set_bank_standard' || a === 'book_bank_line');
    expect(order).toEqual(['approve_drafted_action', 'set_bank_standard']);
    const saved = ruleSaves(calls)[0] as Record<string, unknown>;
    expect(saved).toMatchObject({ workspaceId: 'ws_test', fromBankTxnId: 'btx_p1', outcome: 'payout', expectSlotStandardId: null });
    expect(saved.legs).toBeUndefined();
    expect(saved.accountId).toBeUndefined();
    expect(typeof saved.idempotencyKey).toBe('string');
  });

  it('a payout rule already standing for the source is named before anything is booked, and the save is pinned to it', async () => {
    const { calls } = renderHub(
      payoutWorld({
        list_bank_standards: ok({ standards: [LIVE_RULE] }),
        set_bank_standard: ok({ standard: { id: 'sprule_2' }, supersededId: 'sprule_1', unchanged: false }),
      }),
    );
    await screen.findByText('Zahlhaus Payments');
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: STAR }));
    await screen.findByText(/Ersetzt die bestehende Regel: zahlhaus/);
    expect(screen.getByText(/Auszahlungen von zahlhaus künftig mit allen Teilen buchen/)).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'approve_drafted_action')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben und Regel speichern' }));
    await waitFor(() => expect(ruleSaves(calls)).toHaveLength(1));
    expect(ruleSaves(calls)[0]).toMatchObject({ outcome: 'payout', fromBankTxnId: 'btx_p1', expectSlotStandardId: 'sprule_1' });
  });

  it('open row with a part moved: books the payout with that override, then saves the payout rule', async () => {
    const { calls } = renderHub(
      payoutWorld({
        book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_p1' }),
        set_bank_standard: ok({ standard: { id: 'sprule_9' }, supersededId: null, unchanged: false }),
      }),
    );
    await openIt('Zahlhaus Payments');
    fireEvent.click(await within(line()).findByRole('tab', { name: /Gebühren/ }));
    await settle();
    fireEvent.click(within(line()).getByRole('combobox', { name: 'Konto von Teil 3' }));
    fireEvent.click(await screen.findByRole('option', { name: '6570 Informatik, Software und Lizenzen' }));
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: STAR }));
    await waitFor(() => expect(ruleSaves(calls)).toHaveLength(1));
    const order = calls.map((c) => c.action).filter((a) => a === 'approve_drafted_action' || a === 'set_bank_standard' || a === 'book_bank_line');
    expect(order).toEqual(['book_bank_line', 'set_bank_standard']);
    const booked = calls.find((c) => c.action === 'book_bank_line')?.input as { target: { settlement: { overrides: unknown } } };
    expect(booked.target.settlement.overrides).toEqual([{ leg: 2, accountId: 'acc_57' }]);
    expect(ruleSaves(calls)[0]).toMatchObject({ outcome: 'payout', fromBankTxnId: 'btx_p1', expectSlotStandardId: null });
  });

  it('the rule\'s refusal is said; the booking stands', async () => {
    const { calls } = renderHub(payoutWorld({ set_bank_standard: { status: 422, body: { ok: false, error: 'not_a_payout_booking' } } }));
    await screen.findByText('Zahlhaus Payments');
    await settle();
    fireEvent.click(within(acts()).getByRole('button', { name: STAR }));
    await waitFor(() => expect(ruleSaves(calls)).toHaveLength(1));
    expect(await screen.findByText(/Die Zeile ist nicht als Auszahlung mit allen Teilen gebucht/)).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'approve_drafted_action')).toHaveLength(1);
  });
});
