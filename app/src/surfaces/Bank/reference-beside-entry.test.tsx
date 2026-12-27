/**
 * An open line that names somebody by a reference, beside a booking of the same amount that has no bank line yet
 * (A39 §4.3, docs/planning/lane-rulings/bank-reference-paper.md): the open line says what else it could be, in every
 * view and once. SYNTHETIC DATA ONLY: every name, IBAN and figure here is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { CAP, CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, type PrefValue } from '../../lib/prefs';
import { recordedOk } from '../../lib/test-support';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import Bank from './index';
import { prefsStore } from './test-prefs';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const accountId = (number: string) => (listAccountsFixture.accounts.find((a) => a.number === number) as { id: string }).id;
const BANK_LEDGER = accountId('1020');
const ACCOUNT = { id: 'ba_1', name: 'Geschäftskonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: BANK_LEDGER, archived: false };

function line(id: string, name: string, over: Record<string, unknown> = {}) {
  return {
    attention: 'needs',
    receiptCount: 0,
    needsReceipt: false,
    bankTxnId: id,
    bankAccountId: 'ba_1',
    statementId: 'st_1',
    state: 'open',
    bookingDate: '2026-11-18',
    valueDate: '2026-11-18',
    amountMinor: -8_640,
    currency: 'CHF',
    creditDebit: 'DBIT',
    reversal: false,
    counterparty: { name, iban: null },
    remittance: { text: `Karte ${name}`, referenceKind: 'NON', referenceValue: null, endToEndId: null },
    entryRef: 'ZR-0002',
    creditId: null,
    decision: null,
    proposal: {
      target: { kind: 'accounts', legs: [{ accountId: accountId('6500'), amountMinor: 8_640 }] },
      certainty: 'check',
      reasonCode: 'history',
      reasonParams: { accountId: accountId('6500'), taxCode: null, lastDate: '2026-10-18', count: 4 },
      vatCode: null,
    },
    standardId: null,
    ruleIds: [],
    followUp: null,
    vorschlagActionId: null,
    belegCandidates: [],
    ...over,
  };
}

const ENTRY = { entryId: 'entry_7', entryDate: '2026-11-16', daysApart: 2, candidates: 1 };
const BILL = { openDocumentId: 'vbill_9', openDocumentNumber: 'NR-2041', openContactName: 'Papeterie Lindenhof' };
const proposal = (target: Record<string, unknown> | null, reasonCode: string, reasonParams: Record<string, unknown>) => ({ proposal: { target, certainty: 'check', reasonCode, reasonParams, vatCode: null } });
const NEITHER = proposal(null, 'existing_entry_amount_date', { ...ENTRY, ...BILL, undecided: true });

const EVERY_RIGHT = [CAP.readSales, CAP.post, CAP.pay, CAP.manageFiles, CAP.readMasterData, CAP.readFileContent, 'manage_agent_dial', 'read_books', 'read_vat'];
const capsOf = (rights: readonly string[]): Capabilities =>
  ({
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'member', capabilities: [...rights] },
    can: (capability: string) => rights.includes(capability),
    refresh: () => undefined,
  }) as unknown as Capabilities;

/** A small book behind the page, with the one line under test. */
function renderBank(seed: Record<string, PrefValue>, over: Record<string, unknown>) {
  const paper = line('bt_paper', 'Papeterie Lindenhof', over);
  const transport: Transport = async (action, input) => {
    switch (action) {
      case 'list_bank_accounts':
        return ok({ bankAccounts: [ACCOUNT] });
      case 'list_bank_inbox': {
        const mine = input.status === 'open' || input.status === 'all' ? [paper] : [];
        return ok({ lines: input.limit === 1 ? mine.slice(0, 1) : mine, nextCursor: null, total: mine.length, summary: [], bulkLearnedMin: null });
      }
      case 'list_accounts':
        return { status: 200, body: recordedOk(listAccountsFixture) };
      case 'vat_codes':
        return ok({ taxCodes: [] });
      case 'list_open_items':
        return ok({ items: [] });
      case 'list_vendor_bills':
        return ok({ bills: [] });
      case 'list_drafted_actions':
        return ok({ actions: [] });
      case 'get_agent_dial':
        return ok({ levels: { post: 'ask', pay: 'ask' } });
      case 'list_bank_standards':
        return ok({ standards: [] });
      case 'files_list_linked':
        return ok({ files: [] });
      case 'compose_entry':
        return ok({ mode: 'expand', composed: true, stamped: false, lines: [{ account: accountId('6500'), debit: 8_640, credit: 0 }, { account: BANK_LEDGER, debit: 0, credit: 8_640 }], captions: [], verdict: { ok: true } });
      default:
        return { status: 404, body: { ok: false, error: 'unknown_action' } };
    }
  };
  render(
    <CapabilitiesContext.Provider value={capsOf(EVERY_RIGHT)}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={prefsStore(seed)}>
              <MemoryRouter initialEntries={['/bank']}>
                <Bank />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
async function open(): Promise<void> {
  const party = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-line="bt_paper"] .bz-party, [data-line="bt_paper"] .bank-party');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  fireEvent.click(party);
  await settle();
}
const notes = () => [...document.querySelectorAll('[data-beside-for="bt_paper"]')].map((n) => n.textContent);

/** The phone: every max-width query matches, no min-width one does. */
function phone() {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
}
afterEach(() => vi.unstubAllGlobals());

const VIEWS: [string, Record<string, PrefValue>, boolean][] = [
  ['the standard list', { 'bank.line_view': 'pendenzen' }, false],
  ['the older line in the list', { 'bank.line_view': 'ledger' }, false],
  ['the fields layout', { 'lines.layout': 'fields' }, false],
  ['the phone', { 'bank.line_view': 'pendenzen' }, true],
  ['the detail area on the right', { 'bank.detail_position': 'right' }, false],
  ['the detail area at the bottom', { 'bank.detail_position': 'bottom' }, false],
  ['the table beside the detail area', { 'bank.detail_position': 'right', 'bank.docked_list': 'table' }, false],
  ['the detail sheet', { 'lines.layout': 'sheet' }, false],
];

describe('a reference beside a booking of the same amount is said on the open line', () => {
  for (const [name, seed, narrow] of VIEWS) {
    it(`${name}: nobody can know, so both are named once and nothing can be booked`, async () => {
      if (narrow) phone();
      renderBank(seed, NEITHER);
      await open();
      const says = 'Eine Buchung vom 16.11.2026 über denselben Betrag hat noch keine Bankzeile. Die Rechnung NR-2041 von Papeterie Lindenhof ist noch offen. Wähl selbst, was zu dieser Zeile gehört.';
      expect(notes()).toEqual([says]);
      const shown = [...document.querySelectorAll('body *')].filter((el) => el.closest('[role="tooltip"]') === null && [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(says)));
      expect(shown.map((el) => el.className)).toEqual(['bank-mode__warn']);
      const book = [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Buchen' || b.getAttribute('aria-label') === 'Buchen');
      expect(book.length).toBeGreaterThan(0);
      for (const b of book) {
        expect(b).toHaveAttribute('aria-disabled', 'true');
      }
    });
  }

  it.each([
    ['the booking is proposed, the invoice is still open', proposal({ kind: 'existing_entry', entryId: 'entry_7' }, 'existing_entry_amount_date', { ...ENTRY, ...BILL }), ['Die Rechnung NR-2041 von Papeterie Lindenhof ist noch offen.']],
    ['the booking is proposed, the bill has no number', proposal({ kind: 'existing_entry', entryId: 'entry_7' }, 'existing_entry_amount_date', { ...ENTRY, ...BILL, openDocumentNumber: null }), ['Eine Rechnung von Papeterie Lindenhof ist noch offen.']],
    ['the booking is proposed, the run is still open', proposal({ kind: 'existing_entry', entryId: 'entry_7' }, 'existing_entry_amount_date', { ...ENTRY, openBatchId: 'pbatch_1' }), ['Der Zahlungslauf mit dieser Referenz ist noch offen.']],
    ['nothing open and nobody can know', proposal(null, 'existing_entry_amount_date', { ...ENTRY, undecided: true }), ['Eine Buchung vom 16.11.2026 über denselben Betrag hat noch keine Bankzeile. Wähl selbst, was zu dieser Zeile gehört.']],
    ['a line without a reference says nothing new', proposal({ kind: 'existing_entry', entryId: 'entry_7' }, 'existing_entry_amount_date', ENTRY), []],
  ])('%s', async (_name, over, says) => {
    renderBank({ 'bank.line_view': 'pendenzen' }, over);
    await open();
    expect(notes()).toEqual(says);
  });

  it('an own transfer booked in another month keeps its reason, and the open invoice is named once', async () => {
    renderBank({ 'bank.detail_position': 'right' }, proposal(null, 'own_account_transfer_booked', { ...ENTRY, otherBankAccountId: 'ba_2', crossesMonth: true, ...BILL }));
    await open();
    expect(notes()).toHaveLength(1);
    const shown = [...document.querySelectorAll('body p, body span')].filter((el) => el.closest('[role="tooltip"]') === null && (el.textContent ?? '').includes('Die Rechnung NR-2041'));
    expect(shown.map((el) => el.className)).toEqual(['bank-mode__warn']);
    expect(document.querySelector('.bank-panel__line')?.textContent).toMatch(/16\.11\.2026/);
  });
});
