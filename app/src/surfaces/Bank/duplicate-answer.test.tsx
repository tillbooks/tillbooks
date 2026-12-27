/**
 * A flagged line asks its question where the person stands (docs/planning/lane-rulings/bank-repairs.md, fault 2):
 * «Buchen» says «Zuerst entscheiden: Duplikat?», so «Duplikat» and «Kein Duplikat» stand in the open line itself, in
 * the standard list, the older list, the fields layout and the phone's list, and once only where a detail area shows
 * them. SYNTHETIC DATA ONLY: every name, IBAN and figure here is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

const CANDIDATE = { bankTxnId: 'bt_old', reason: 'same_movement', format: 'camt', date: '2026-11-18', amountMinor: -8_640, currency: 'CHF' };
const FLAG = { needsDuplicateDecision: true, possibleDuplicates: [CANDIDATE], possibleDuplicateOf: { bankTxnId: 'bt_old', reason: 'same_movement' } };
const PAPER = line('bt_paper', 'Papeterie Lindenhof', FLAG);
const OTHER = line('bt_other', 'Unbekannt Muster');

const EVERY_RIGHT = [CAP.readSales, CAP.post, CAP.pay, CAP.manageFiles, CAP.readMasterData, CAP.readFileContent, 'manage_agent_dial', 'read_books', 'read_vat'];
const capsOf = (rights: readonly string[]): Capabilities =>
  ({
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'member', capabilities: [...rights] },
    can: (capability: string) => rights.includes(capability),
    refresh: () => undefined,
  }) as unknown as Capabilities;

/** A small book behind the page: the answer to the question changes what the next list says. */
function renderBank(seed: Record<string, PrefValue>, rights: readonly string[] = EVERY_RIGHT) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  let paper: Record<string, unknown> = PAPER;
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    switch (action) {
      case 'list_bank_accounts':
        return ok({ bankAccounts: [ACCOUNT] });
      case 'list_bank_inbox': {
        const mine = [paper, OTHER].filter((l) => (l as { state: string }).state === input.status || input.status === 'all');
        return ok({ lines: input.limit === 1 ? mine.slice(0, 1) : mine, nextCursor: null, total: mine.length, summary: [], bulkLearnedMin: null });
      }
      case 'resolve_possible_duplicate':
        paper = input.decision === 'distinct' ? { ...PAPER, needsDuplicateDecision: false } : { ...PAPER, needsDuplicateDecision: false, state: 'ignored' };
        return ok({ decision: input.decision });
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
    <CapabilitiesContext.Provider value={capsOf(rights)}>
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
  return { calls, resolved: () => calls.filter((c) => c.action === 'resolve_possible_duplicate') };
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
const question = () => screen.getByRole('group', { name: 'Mögliches Duplikat von' });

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
  ['the detail area on the right (it had the answers already)', { 'bank.detail_position': 'right' }, false],
  ['the detail area at the bottom', { 'bank.detail_position': 'bottom' }, false],
  ['the table beside the detail area', { 'bank.detail_position': 'right', 'bank.docked_list': 'table' }, false],
  ['the detail sheet', { 'lines.layout': 'sheet' }, false],
];

describe('«Zuerst entscheiden: Duplikat?» is answered where it is asked', () => {
  for (const [name, seed, narrow] of VIEWS) {
    it(`${name}: the open line names the other line and offers both answers, once`, async () => {
      if (narrow) phone();
      const { resolved } = renderBank(seed);
      await open();
      const group = question();
      expect(group).toHaveTextContent('camt.053 · 18.11.2026');
      expect(screen.getAllByRole('button', { name: 'Duplikat' })).toHaveLength(1);
      fireEvent.click(within(group).getByRole('button', { name: 'Kein Duplikat' }));
      await settle();
      expect(resolved().map((c) => c.input)).toEqual([expect.objectContaining({ bankTxnId: 'bt_paper', decision: 'distinct' })]);
      // Answered: the question is gone, the line is still there and no longer locked by it.
      await waitFor(() => expect(screen.queryByRole('group', { name: 'Mögliches Duplikat von' })).toBeNull());
      expect(document.querySelector('[data-line="bt_paper"]')).not.toBeNull();
      expect(document.body).not.toHaveTextContent('Zuerst entscheiden: Duplikat?');
    });
  }

  it('«Duplikat» ignores the line and names the stored one', async () => {
    const { resolved } = renderBank({ 'bank.line_view': 'pendenzen' });
    await open();
    fireEvent.click(within(question()).getByRole('button', { name: 'Duplikat' }));
    await settle();
    expect(resolved()[0]?.input).toMatchObject({ decision: 'duplicate', otherBankTxnId: 'bt_old' });
    await waitFor(() => expect(document.querySelector('[data-line="bt_paper"]')).toBeNull());
    expect(document.body).toHaveTextContent('Als Duplikat ignoriert: Papeterie Lindenhof.');
  });

  it('after «Kein Duplikat» the keyboard stands on the line, not on the page', async () => {
    renderBank({ 'bank.line_view': 'pendenzen' });
    await open();
    const answer = within(question()).getByRole('button', { name: 'Kein Duplikat' });
    answer.focus();
    fireEvent.click(answer);
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Mögliches Duplikat von' })).toBeNull());
    expect((document.activeElement as HTMLElement).closest('[data-line="bt_paper"]')).not.toBeNull();
  });

  it('a line without the question shows none; a seat that may not book sees it locked', async () => {
    renderBank({ 'bank.line_view': 'pendenzen' }, EVERY_RIGHT.filter((r) => r !== CAP.post));
    await open();
    expect(within(question()).getByRole('button', { name: 'Kein Duplikat' })).toBeDisabled();
    fireEvent.click(document.querySelector('[data-line="bt_other"] .bz-party') as HTMLElement);
    await settle();
    expect(screen.queryByRole('group', { name: 'Mögliches Duplikat von' })).toBeNull();
  });
});
