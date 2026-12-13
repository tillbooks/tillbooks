/**
 * A payout part is named by its own event on the Bank screen too (critic of the eventId port, 08.12.2026): the Bank
 * line (`bank.line_view = pendenzen`, the default) draws the same payout steps as Pendenzen (`throughSteps`), so a
 * member leg that names its event (`eventId`, the engine's payout proposal) takes exactly that event, never another
 * sale of the same amount and VAT from an earlier period.
 *
 * The case: one payout carries two sales of 216.20 with 16.20 VAT, one on 29.09 (V-Q3, booked in its own period via the
 * clearing account) and one on 01.10 (V-Q4, booked in the line). The proposal's sale leg names V-Q4's event; by amount
 * alone it would read as V-Q3.
 *
 * SYNTHETIC DATA ONLY: every name, IBAN, id and figure here is invented.
 */
import { describe, expect, it } from 'vitest';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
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
import { bookTargetOf, draftTargetOf } from './model';
import { payoutMatchOf } from './usePayoutMatch';
import { prefsStore } from './test-prefs';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function account(number: string): string {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
  return row.id;
}
const BANK_LEDGER = account('1020');
const CLEARING = account('1060');
const SALES = account('3200');
const ACCOUNT = { id: 'ba_1', name: 'Seeufer Geschäftskonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: BANK_LEDGER, archived: false };
const TAX = [{ code: 'UST81', kind: 'output', rateBp: 810, label: 'Umsatzsteuer Normalsatz', formLine: '303', active: true }];
const SUMMARY = { bankAccountId: 'ba_1', name: 'Seeufer Geschäftskonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: BANK_LEDGER, judgeable: false, reason: 'no_statement', statementId: 'st_1', statementDate: '2026-10-03', bankBalanceMinor: null, ledgerBalanceMinor: null, openCount: 0, openSumMinor: 0, differenceMinor: null };

const PLAN = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';
/** The engine's proposal: V-Q4's sale in the line (naming its event), V-Q3's already on the clearing account. */
const TARGET = {
  kind: 'accounts',
  legs: [
    { accountId: SALES, amountMinor: 21_620, taxCode: 'UST81', taxAmountMinor: 1_620, eventId: 'kw:sale:q4' },
    { accountId: CLEARING, amountMinor: 21_620 },
  ],
  settlement: { system: 'kassenwerk', processor: 'kassenwerk', payoutEventId: 'zf_po_9', planSha256: PLAN },
};
const PAYOUT = {
  attention: 'needs',
  receiptCount: 0,
  needsReceipt: false,
  bankTxnId: 'bt_po9',
  bankAccountId: 'ba_1',
  statementId: 'st_1',
  state: 'open',
  bookingDate: '2026-10-03',
  valueDate: '2026-10-03',
  amountMinor: 43_240,
  currency: 'CHF',
  creditDebit: 'CRDT',
  reversal: false,
  counterparty: { name: 'Kassenwerk Payments', iban: null },
  remittance: { text: 'Auszahlung PO-9', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  entryRef: 'ZR-0009',
  creditId: null,
  decision: null,
  proposal: {
    target: TARGET,
    certainty: 'check',
    reasonCode: 'payout_breakdown',
    reasonParams: { system: 'kassenwerk', processor: 'kassenwerk', payoutEventId: 'zf_po_9', mode: 'members_in_line', basis: 'refs', residualMinor: 0, clearingMinor: 21_620, membersBooked: 1, membersOnClearing: 1, entries: 2, planSha256: PLAN },
    vatCode: null,
  },
  standardId: null,
  ruleIds: [],
  followUp: null,
  vorschlagActionId: null,
  belegCandidates: [],
};
/** The composition in the feed's order: the earlier sale first, so a match by amount takes it. */
const MATCH_ANSWER = ok({
  bankTxnId: 'bt_po9',
  direction: 'in',
  amountMinor: 43_240,
  day: '2026-10-03',
  match: 'one',
  matches: [
    {
      system: 'kassenwerk',
      processor: 'kassenwerk',
      clearingAccountId: CLEARING,
      payoutEventId: 'zf_po_9',
      payoutId: 'PO-9',
      day: '2026-10-03',
      amountMinor: 43_240,
      dayDistance: 0,
      composition: {
        basis: 'refs',
        events: [
          { eventId: 'kw:sale:q3', kind: 'sale', day: '2026-09-29', amountMinor: 21_620, netMinor: 20_000, vatMinor: 1_620, invoiceNumber: 'V-Q3', description: 'Kurs Q3' },
          { eventId: 'kw:sale:q4', kind: 'sale', day: '2026-10-01', amountMinor: 21_620, netMinor: 20_000, vatMinor: 1_620, invoiceNumber: 'V-Q4', description: 'Kurs Q4' },
        ],
      },
    },
  ],
});

function transport(extra: Canned = {}): Transport {
  const c: Canned = {
    list_bank_accounts: ok({ bankAccounts: [ACCOUNT] }),
    list_bank_inbox: () => ok({ lines: [PAYOUT], nextCursor: null, total: 1, summary: [SUMMARY], bulkLearnedMin: null }),
    list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
    vat_codes: ok({ taxCodes: TAX }),
    list_open_items: ok({ items: [] }),
    list_vendor_bills: ok({ bills: [] }),
    list_drafted_actions: ok({ actions: [] }),
    get_agent_dial: ok({ levels: { post: 'ask', pay: 'ask' } }),
    list_bank_standards: ok({ standards: [] }),
    get_settlement_template: ok({ templates: [] }),
    files_list_linked: ok({ files: [] }),
    settlement_payout_for_bank_line: MATCH_ANSWER,
    ...extra,
  };
  return async (action, input) => {
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const EVERY_RIGHT = [CAP.readSales, CAP.post, CAP.pay, CAP.manageFiles, CAP.readMasterData, CAP.readFileContent, 'manage_agent_dial', 'read_books', 'read_vat'];
const caps: Capabilities = {
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'member', capabilities: [...EVERY_RIGHT] },
  can: (capability) => EVERY_RIGHT.includes(capability),
  refresh: () => undefined,
} as Capabilities;

function renderBank(seed: Record<string, PrefValue> = {}) {
  return render(
    <CapabilitiesContext.Provider value={caps}>
      <TillClientProvider client={new TillClient(transport())}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={prefsStore({ 'bank.line_view': 'pendenzen', 'lines.multi_start': 'all', ...seed })}>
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

/**
 * Opens the payout line on "Alle" (`lines.multi_start = all`: a one-part step shows no label column in its own tab,
 * D261, so every part's name reads under "Alle") and answers the booking once the composition is read.
 */
async function openBooking(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.bz[data-line="bt_po9"]')).not.toBeNull());
  const row = document.querySelector('.bz[data-line="bt_po9"]') as HTMLElement;
  fireEvent.click(row.querySelector('.bz-row .bz-party') as HTMLElement);
  await settle();
  return waitFor(() => {
    const booking = row.querySelector('.bzb') as HTMLElement | null;
    if (booking === null || !/V-Q\d/.test(booking.textContent ?? '')) throw new Error('the steps have not read the composition yet');
    return booking;
  });
}

describe('the Bank line names a payout part by its own event (eventId), never by another sale of the same amount', () => {
  it('the sale leg naming V-Q4 reads "V-Q4 Kurs Q4", not the earlier V-Q3 of the same amount and VAT', async () => {
    renderBank();
    const booking = await openBooking();
    expect(booking).toHaveTextContent('V-Q4 Kurs Q4');
    expect(booking).not.toHaveTextContent('V-Q3');
  });

  it('`lines.part_names = kind`: the invoice only, as on Pendenzen', async () => {
    renderBank({ 'lines.part_names': 'kind' });
    const booking = await openBooking();
    expect(booking).toHaveTextContent('V-Q4');
    expect(booking).not.toHaveTextContent('Kurs Q4');
    expect(booking).not.toHaveTextContent('V-Q3');
  });

  it('the plumbing: the draft leg and the composition keep the ids; the booking sent never carries one', () => {
    const draft = draftTargetOf(TARGET);
    expect(draft?.kind === 'accounts' ? draft.legs.map((l) => l.eventId) : null).toEqual(['kw:sale:q4', undefined]);
    expect(payoutMatchOf(MATCH_ANSWER.body)?.events?.map((e) => [e.eventId, e.description])).toEqual([
      ['kw:sale:q3', 'Kurs Q3'],
      ['kw:sale:q4', 'Kurs Q4'],
    ]);
    const sent = bookTargetOf(draft as NonNullable<typeof draft>);
    expect(JSON.stringify(sent)).not.toContain('eventId');
    expect(sent).toEqual({ ...TARGET, legs: TARGET.legs.map(({ eventId: _id, ...rest }) => rest) });
  });
});
