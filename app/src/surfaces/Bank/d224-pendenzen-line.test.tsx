/**
 * D224 (owner's pick A of 22.11.2026): the Bank line is the Pendenzen line of D218, the list keeps its tabs.
 *
 *  - `bank.line_view = pendenzen` (the default): the row never changes when it opens (`bz--stable`), the booking text
 *    and the rule field open above the booking, the booking reads through `BzBooking` (Soll an Haben, the account
 *    list on the editable side), the bank's details on the left; `ledger` keeps the D215/D216 line.
 *  - the gear "Ansicht anpassen" on the Bank header holds the Bank keys around D218's line keys;
 *  - "Ohne Beleg" filters open lines too (`bank.receipt_filter = open_and_booked`); `booked_only` keeps D142.
 *
 * SYNTHETIC DATA ONLY: every name, IBAN, file and figure here is invented.
 */
import { describe, expect, it } from 'vitest';
import { render, waitFor, within, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function account(number: string): string {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
  return row.id;
}
const BANK_LEDGER = account('1020');
const ACCOUNT = { id: 'ba_1', name: 'Atelier Feldmann Geschäftskonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: BANK_LEDGER, archived: false };
const TAX = [{ code: 'VST-I', kind: 'input', rateBp: 810, label: 'Vorsteuer Investitionen und übriger Betriebsaufwand', formLine: '405', active: true }];

function line(id: string, over: Record<string, unknown> = {}) {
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
    counterparty: { name: `Probe ${id}`, iban: null },
    remittance: { text: `Text ${id}`, referenceKind: 'NON', referenceValue: null, endToEndId: null },
    entryRef: 'ZR-0002',
    creditId: null,
    decision: null,
    proposal: { target: null, certainty: 'open', reasonCode: 'no_proposal', reasonParams: {}, vatCode: null },
    standardId: null,
    ruleIds: [],
    followUp: null,
    vorschlagActionId: null,
    belegCandidates: [],
    ...over,
  };
}

/** Papeterie Lindenhof: a learned booking to 6500 with VST-I, its Beleg missing. */
const PAPER = line('bt_paper', {
  attention: 'learned',
  needsReceipt: true,
  counterparty: { name: 'Papeterie Lindenhof', iban: null },
  remittance: { text: 'KARTE 4413 PAPETERIE LINDENHOF AG BERN', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  proposal: {
    target: { kind: 'accounts', legs: [{ accountId: account('6500'), amountMinor: 8_640, taxCode: 'VST-I' }] },
    certainty: 'learned',
    reasonCode: 'history',
    reasonParams: { accountId: account('6500'), taxCode: 'VST-I', lastDate: '2026-10-18', count: 4 },
    vatCode: 'VST-I',
  },
});
const OTHER = line('bt_other', { counterparty: { name: 'Unbekannt Muster', iban: null } });

const SUMMARY = {
  bankAccountId: 'ba_1',
  name: 'Atelier Feldmann Geschäftskonto',
  iban: 'CH5604835012345678009',
  currency: 'CHF',
  ledgerAccountId: BANK_LEDGER,
  judgeable: false,
  reason: 'no_statement',
  statementId: 'st_1',
  statementDate: '2026-11-18',
  bankBalanceMinor: null,
  ledgerBalanceMinor: null,
  openCount: 0,
  openSumMinor: 0,
  differenceMinor: null,
};

const COMPOSED = ok({
  mode: 'expand',
  composed: true,
  stamped: false,
  lines: [
    { account: account('6500'), debit: 7_993, credit: 0 },
    { account: account('1171'), debit: 647, credit: 0 },
    { account: BANK_LEDGER, debit: 0, credit: 8_640 },
  ],
  captions: [{ kind: 'vat', account: account('1171') }],
  verdict: { ok: true },
});

function canned(lines: unknown[]): Canned {
  return {
    list_bank_accounts: ok({ bankAccounts: [ACCOUNT] }),
    list_bank_inbox: (input) => {
      const status = input.status as string;
      const mine = lines.filter((l) => (l as { state: string }).state === status || status === 'all');
      return ok({ lines: input.limit === 1 ? mine.slice(0, 1) : mine, nextCursor: null, total: mine.length, summary: [SUMMARY], bulkLearnedMin: null });
    },
    list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
    vat_codes: ok({ taxCodes: TAX }),
    list_open_items: ok({ items: [] }),
    list_vendor_bills: ok({ bills: [] }),
    list_drafted_actions: ok({ actions: [] }),
    get_agent_dial: ok({ levels: { post: 'ask', pay: 'ask' } }),
    list_bank_standards: ok({ standards: [] }),
    compose_entry: COMPOSED,
    book_bank_line: ok({ state: 'booked', entryId: 'je_1', warnings: [] }),
    files_list_linked: ok({ files: [] }),
  };
}

function transportWith(c: Canned): Transport {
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

function renderBank(lines: unknown[], seed: Record<string, PrefValue> = { 'bank.line_view': 'pendenzen' }) {
  return render(
    <CapabilitiesContext.Provider value={caps}>
      <TillClientProvider client={new TillClient(transportWith(canned(lines)))}>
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

const lineEl = (id: string) => document.querySelector(`.bz[data-line="${id}"]`) as HTMLElement | null;
async function ready(id: string): Promise<HTMLElement> {
  await waitFor(() => expect(lineEl(id)).not.toBeNull());
  return lineEl(id) as HTMLElement;
}
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

describe('D224: the Bank line is the Pendenzen line (bank.line_view = pendenzen, the default)', () => {
  it('open: the row keeps its cells, the text and rule fields open above the booking, the booking reads as steps', async () => {
    renderBank([PAPER, OTHER]);
    const row = await ready('bt_paper');
    const main = row.querySelector('.bz-row') as HTMLElement;
    const closedText = main.textContent;
    fireEvent.click(main.querySelector('.bz-party') as HTMLElement);
    await settle();
    expect(row).toHaveClass('bz--stable');
    // The row did not change: the fields are not on the row line.
    expect(within(main).queryByRole('textbox')).toBeNull();
    expect(main.textContent).toBe(closedText);
    const fields = row.querySelector('.bz-ofields') as HTMLElement;
    expect(fields).not.toBeNull();
    expect(within(fields).getByRole('textbox', { name: 'Buchungstext, Papeterie Lindenhof' })).toBeInTheDocument();
    // The booking is the Pendenzen line's BzBooking, with the account list on the editable side.
    const booking = await waitFor(() => row.querySelector('.bzb') as HTMLElement);
    expect(booking).not.toBeNull();
    await waitFor(() => expect(booking).toHaveTextContent('6500'));
  });

  it('closed: the bank message in readable words, the missing Beleg as the paperclip mark', async () => {
    renderBank([PAPER, OTHER]);
    const row = await ready('bt_paper');
    const main = row.querySelector('.bz-row') as HTMLElement;
    expect(main).toHaveTextContent('Papeterie Lindenhof');
    // D271: with the receipt column (the default) the missing Beleg is the column's dashed clip, not a second mark.
    expect(main.querySelector('[data-receipt="missing"]')).not.toBeNull();
    expect(main.querySelector('.bz-hint')).toBeNull();
  });

  it('bank.receipt_column = off keeps the paperclip mark after the name', async () => {
    renderBank([PAPER, OTHER], { 'bank.receipt_column': 'off' });
    const row = await ready('bt_paper');
    const main = row.querySelector('.bz-row') as HTMLElement;
    expect(main.querySelector('.bz-hint')).not.toBeNull();
    expect(main.querySelector('[data-receipt]')).toBeNull();
  });

  it('bank.line_view = ledger keeps the D215/D216 line: no stable row, the legs table', async () => {
    renderBank([PAPER, OTHER], { 'bank.line_view': 'ledger', 'lines.open_fields': 'row_line' });
    const row = await ready('bt_paper');
    fireEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByText('Papeterie Lindenhof'));
    await settle();
    expect(row).not.toHaveClass('bz--stable');
    expect(row.querySelector('.bzb')).toBeNull();
    expect(within(row.querySelector('.bz-row') as HTMLElement).getByRole('textbox', { name: 'Buchungstext, Papeterie Lindenhof' })).toBeInTheDocument();
  });
});

describe('D224: the gear and the receipt filter', () => {
  it('the gear on the Bank header holds the line choice and the D218 line keys', async () => {
    renderBank([PAPER, OTHER]);
    await ready('bt_paper');
    await userEvent.click(document.querySelector('.att-view__trigger') as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-pref="bank.line_view"]')).not.toBeNull());
    expect(document.querySelector('[data-pref="lines.multi_view"]')).not.toBeNull();
    expect(document.querySelector('[data-pref="bank.receipt_filter"]')).not.toBeNull();
  });

  it('"Ohne Beleg" filters the open lines that need a receipt (open_and_booked, the default)', async () => {
    // D262 round 3: the Filter menu shows while the heads are off (one filter system).
    renderBank([PAPER, OTHER], { 'bank.line_view': 'pendenzen', 'tables.header_filter': 'off' });
    await ready('bt_other');
    await userEvent.click(document.querySelector('.bank-filter .bank-menu__trigger') as HTMLElement);
    await userEvent.click(await waitFor(() => within(document.body).getByRole('menuitemcheckbox', { name: /Ohne Beleg/ })));
    await waitFor(() => expect(lineEl('bt_other')).toBeNull());
    expect(lineEl('bt_paper')).not.toBeNull();
  });

  it('D262 round 3 (b): with the heads on, "Ohne Beleg" sits behind "Weitere Filter"; set, it is a chip whose cross clears it', async () => {
    renderBank([PAPER, OTHER]);
    await ready('bt_other');
    expect(document.querySelector('.bank-filter')).toBeNull();
    await userEvent.click(document.querySelector('.hf-head .hf-more-btn button') as HTMLElement);
    await userEvent.click(await waitFor(() => within(document.body).getByRole('checkbox', { name: /^Ohne Beleg/ })));
    await waitFor(() => expect(lineEl('bt_other')).toBeNull());
    expect(lineEl('bt_paper')).not.toBeNull();
    const chip = document.querySelector('.facet-chip') as HTMLElement;
    expect(chip.querySelector('.facet-chip-value')?.textContent).toBe('Ohne Beleg');
    await userEvent.click(within(chip).getByRole('button'));
    await waitFor(() => expect(lineEl('bt_other')).not.toBeNull());
    expect(document.querySelector('.facet-chip')).toBeNull();
  });

  it('booked_only keeps the D142 filter: no "Ohne Beleg" on the open tab', async () => {
    renderBank([PAPER, OTHER], { 'bank.line_view': 'pendenzen', 'bank.receipt_filter': 'booked_only' });
    await ready('bt_other');
    // The filter offers only what changes something; with one choice left it may hold "Brauchen dich" alone.
    const filter = document.querySelector('.bank-filter .bank-menu__trigger') as HTMLElement | null;
    if (filter !== null) {
      await userEvent.click(filter);
      await settle();
    }
    expect(within(document.body).queryByRole('menuitemcheckbox', { name: /Ohne Beleg/ })).toBeNull();
  });
});
