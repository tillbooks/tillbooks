/**
 * D215 (owner, 20.11.2026, direction B): the Bank list is the one Buchungszeile (`lines.layout = ledger`, the
 * default), the same line as Pendenzen and the Übersicht.
 *
 *  - closed: the date, the counterparty, the booking text, what it books, the signed amount, the check and Mehr;
 *    no MWST column, no table;
 *  - open: the booking text field and the rule dropdown on the row line; the legs Soll | Haben | MWST | Betrag with
 *    the account list and the MWST as fields and the engine's Vorsteuer leg plain; the facts with the reference as
 *    a quiet copy button, no underlined link;
 *  - Buchen books what the line shows, on the D195 handler; a rule from the dropdown books by that rule;
 *  - `lines.layout = fields` keeps the D195 row editor; `bank.list_scroll = page` lets the list scroll with the page.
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
const CLEARING = account('1060');
const ACCOUNT = { id: 'ba_1', name: 'Seeufer Geschäftskonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: BANK_LEDGER, archived: false };
const TAX = [
  { code: 'VST-I', kind: 'input', rateBp: 810, label: 'Vorsteuer Investitionen und übriger Betriebsaufwand', formLine: '405', active: true },
  { code: 'UST81', kind: 'output', rateBp: 810, label: 'Umsatzsteuer Normalsatz', formLine: '303', active: true },
];

function line(id: string, over: Record<string, unknown> = {}) {
  return {
    attention: 'needs',
    receiptCount: 0,
    needsReceipt: false,
    bankTxnId: id,
    bankAccountId: 'ba_1',
    statementId: 'st_1',
    state: 'open',
    bookingDate: '2026-10-14',
    valueDate: '2026-10-13',
    amountMinor: -4_210,
    currency: 'CHF',
    creditDebit: 'DBIT',
    reversal: false,
    counterparty: { name: `Probe ${id}`, iban: null },
    remittance: { text: `Text ${id}`, referenceKind: 'NON', referenceValue: null, endToEndId: null },
    entryRef: 'ZR-0001',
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

/** Wolkenhaus: a learned booking to 6500 with VST-I. */
const CLOUD = line('bt_cloud', {
  attention: 'learned',
  counterparty: { name: 'Wolkenhaus Hosting AG', iban: null },
  remittance: { text: 'Hosting Oktober', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  proposal: {
    target: { kind: 'accounts', legs: [{ accountId: account('6500'), amountMinor: 4_210, taxCode: 'VST-I' }] },
    certainty: 'learned',
    reasonCode: 'history',
    reasonParams: { accountId: account('6500'), taxCode: 'VST-I', lastDate: '2026-09-14', count: 4 },
    vatCode: 'VST-I',
  },
});
/** A line TILL has nothing for. */
const OPEN = line('bt_open', { counterparty: { name: 'Unbekannt Muster', iban: null } });

const SUMMARY = {
  bankAccountId: 'ba_1',
  name: 'Seeufer Geschäftskonto',
  iban: 'CH5604835012345678009',
  currency: 'CHF',
  ledgerAccountId: BANK_LEDGER,
  judgeable: false,
  reason: 'no_statement',
  statementId: 'st_1',
  statementDate: '2026-10-14',
  bankBalanceMinor: null,
  ledgerBalanceMinor: null,
  openCount: 0,
  openSumMinor: 0,
  differenceMinor: null,
};

/** The engine's composition of a one-account booking with VAT: net and Vorsteuer against the bank. */
const COMPOSED = ok({
  mode: 'expand',
  composed: true,
  stamped: false,
  lines: [
    { account: account('6500'), debit: 3_895, credit: 0 },
    { account: account('1171'), debit: 315, credit: 0 },
    { account: BANK_LEDGER, debit: 0, credit: 4_210 },
  ],
  captions: [{ kind: 'vat', account: account('1171') }],
  verdict: { ok: true },
});

function canned(lines: unknown[], extra: Canned = {}): Canned {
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
    get_settlement_template: ok({ templates: [{ templateId: 'st_tpl_1', system: 'zahlhaus', processor: 'zahlhaus', template: { clearingAccountId: CLEARING, clearingAccountNumber: '1060', kinds: {} } }] }),
    compose_entry: COMPOSED,
    book_bank_line: ok({ state: 'booked', entryId: 'je_1', warnings: [] }),
    ignore_bank_line: ok({ state: 'ignored', warnings: [] }),
    files_list_linked: ok({ files: [] }),
    ...extra,
  };
}

function recording(c: Canned) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
  return { transport, calls };
}

const EVERY_RIGHT = [CAP.readSales, CAP.post, CAP.pay, CAP.manageFiles, CAP.readMasterData, CAP.readFileContent, 'manage_agent_dial', 'read_books', 'read_vat'];
const caps: Capabilities = {
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'member', capabilities: [...EVERY_RIGHT] },
  can: (capability) => EVERY_RIGHT.includes(capability),
  refresh: () => undefined,
} as Capabilities;

function renderBank(transport: Transport, seed: Record<string, PrefValue> = {}) {
  return render(
    <CapabilitiesContext.Provider value={caps}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            {/* No preference stored: the default is the Buchungszeile (D215). */}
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

const RULE = {
  id: 'std_cloud',
  scope: 'bank',
  outcome: 'legs',
  counterpartyKey: 'wolkenhaus hosting ag',
  counterpartyLabel: 'Wolkenhaus Hosting AG',
  direction: 'out',
  label: 'Wolkenhaus',
  matchText: null,
  viaAccountId: null,
  legs: [{ accountId: account('6570'), accountNumber: '6570', accountName: 'Informatik', taxCode: 'VST-I', amount: { kind: 'rest' } }],
  accountId: account('6570'),
  accountNumber: '6570',
  accountName: 'Informatik',
  taxCode: 'VST-I',
  invalidReason: null,
};

describe('D215: the Bank list is the Buchungszeile (lines.layout = ledger, the default)', () => {
  it('closed: no table and no MWST column; the counterparty, the booking text, what it books and the signed amount', async () => {
    renderBank(recording(canned([CLOUD, OPEN])).transport);
    const row = await ready('bt_cloud');
    expect(document.querySelector('table.bank-table')).toBeNull();
    expect(document.querySelector('.bz-head')?.textContent).not.toMatch(/MWST/);
    const main = row.querySelector('.bz-row') as HTMLElement;
    expect(main).toHaveTextContent('Wolkenhaus Hosting AG');
    expect(main.querySelector('[data-books]')).toHaveTextContent('6500');
    expect(main.querySelector('.bz-amount__sign--out')).toHaveTextContent('−');
    // One rule on every surface (picker B): the currency on every row. D216 Z8 B: at a fixed place, its own column.
    expect(main.querySelector('.bz-amount')).toHaveTextContent('−42.10');
    expect(main.querySelector('.bz-c--cur')).toHaveTextContent('CHF');
    expect(within(main).getByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    expect(document.querySelector('section.bank')).toHaveAttribute('data-scroll', 'page');
  });

  it('open: the text field and the rule dropdown on the row line, the legs under it with the Vorsteuer leg plain, no underlined link', async () => {
    // D216: the D215 row-line layout is `lines.open_fields = row_line` (the default puts the rule above the legs).
    renderBank(recording(canned([CLOUD, OPEN])).transport, { 'lines.open_fields': 'row_line' });
    const row = await ready('bt_cloud');
    fireEvent.click(within(row).getByText('Wolkenhaus Hosting AG'));
    await settle();
    const main = row.querySelector('.bz-row') as HTMLElement;
    expect(within(main).getByRole('textbox', { name: 'Buchungstext, Wolkenhaus Hosting AG' })).toBeInTheDocument();
    expect(within(main).getByRole('combobox', { name: 'Regel' })).toBeInTheDocument();
    const legs = await waitFor(() => within(row).getByRole('table', { name: 'Soll und Haben' }));
    // D216 Z2: Soll, Haben, Betrag; the MWST is its own row under the leg, in the field column.
    expect(within(legs).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Soll', 'Haben', 'Betrag']);
    const vat = within(legs).getByRole('combobox', { name: 'MWST, Wolkenhaus Hosting AG' });
    expect(vat.closest('[role="row"]')).toHaveClass('bz-leg--vat');
    await waitFor(() => expect(legs).toHaveTextContent('38.95'));
    expect(legs).toHaveTextContent('3.15');
    expect(row.querySelector('.bank-strip__link')).toBeNull();
    expect(within(row).getByRole('button', { name: /ZR-0001/ })).toBeInTheDocument();
  });

  it('Buchen books what the line shows (the D195 handler)', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN]));
    renderBank(transport);
    const row = await ready('bt_cloud');
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_bank_line')).toBe(true));
    expect(calls.find((c) => c.action === 'book_bank_line')?.input).toMatchObject({ bankTxnId: 'bt_cloud', target: { kind: 'accounts', legs: [{ accountId: account('6500'), taxCode: 'VST-I' }] } });
  });

  it('a rule from the dropdown: the line books by that rule; its name says what it books', async () => {
    const lines = [{ ...CLOUD, ruleIds: ['std_cloud'] }, OPEN];
    const { transport, calls } = recording(canned(lines, { list_bank_standards: ok({ standards: [RULE] }) }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    fireEvent.click(within(row).getByText('Wolkenhaus Hosting AG'));
    await settle();
    fireEvent.click(within(row).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:std_cloud"]');
      if (o === null) throw new Error('no rule option');
      return o;
    });
    // 20.12.2026 (`bank.rule_name = label_first`, the default): the rule's own name leads, what it books is the second line.
    expect(option.querySelector('.select-option-label')).toHaveTextContent('Wolkenhaus');
    expect(option.querySelector('.select-option-hint')).toHaveTextContent('Auf 6570');
    fireEvent.click(option);
    await settle();
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_bank_line')).toBe(true));
    expect(calls.find((c) => c.action === 'book_bank_line')?.input).toMatchObject({ bankTxnId: 'bt_cloud', target: { kind: 'rule', standardId: 'std_cloud' } });
  });

  it('`lines.layout = fields` keeps the D195 row editor; `bank.list_scroll = box` keeps the scroll box', async () => {
    renderBank(recording(canned([CLOUD, OPEN])).transport, { 'lines.layout': 'fields', 'bank.list_scroll': 'box' });
    await waitFor(() => expect(document.querySelector('tr.bank-row[data-line="bt_cloud"]')).not.toBeNull());
    expect(lineEl('bt_cloud')).toBeNull();
    expect(document.querySelector('section.bank')).toHaveAttribute('data-scroll', 'box');
  });
});

describe('D215 critic F6: the ledger line\'s one-click Ignorieren names no reason', () => {
  it('sent before settings_get answers, it carries no stale "other": the engine applies the workspace default', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { settings_get: () => new Promise<RestResponse>(() => undefined) as unknown as RestResponse }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    fireEvent.click(within(row).getByText('Wolkenhaus Hosting AG'));
    fireEvent.click(await waitFor(() => within(row).getByRole('button', { name: 'Ignorieren' })));
    await waitFor(() => expect(calls.some((c) => c.action === 'ignore_bank_line')).toBe(true));
    const sent = calls.find((c) => c.action === 'ignore_bank_line')?.input;
    expect(sent).toMatchObject({ bankTxnId: 'bt_cloud' });
    expect(sent).not.toHaveProperty('reason');
  });
});

describe('D215 critic F7: "Neue Regel aus dieser Zeile" on Bank is pinned to the slot it showed and says what it does', () => {
  const pickNew = async (row: HTMLElement) => {
    fireEvent.click(within(row).getByText('Wolkenhaus Hosting AG'));
    await settle();
    fireEvent.click(within(row).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:new"]');
      if (o === null) throw new Error('no new-rule option');
      return o;
    });
    return option;
  };

  it('a rule in the slot: the option names it and the save carries expectSlotStandardId of that rule', async () => {
    const { transport, calls } = recording(canned([{ ...CLOUD, ruleIds: ['std_cloud'] }, OPEN], { list_bank_standards: ok({ standards: [RULE] }), set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    // D216: the D215 save at once is `lines.rule_note = off` (the default now offers the comment first, W6).
    renderBank(transport, { 'lines.rule_note': 'off' });
    const option = await pickNew(await ready('bt_cloud'));
    expect(option.querySelector('.select-option-hint')).toHaveTextContent(/^Speichert sie sofort, ersetzt «Wolkenhaus»/);
    fireEvent.click(option);
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    expect(calls.find((c) => c.action === 'set_bank_standard')?.input).toMatchObject({ bankTxnId: 'bt_cloud', accountId: account('6500'), expectSlotStandardId: 'std_cloud' });
  });

  it('an empty slot: the save pins null, so a rule saved meanwhile elsewhere is refused, never replaced unnamed', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    renderBank(transport, { 'lines.rule_note': 'off' });
    const option = await pickNew(await ready('bt_cloud'));
    expect(option.querySelector('.select-option-hint')).toHaveTextContent('Speichert die Buchung dieser Zeile sofort als Regel');
    fireEvent.click(option);
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    expect(calls.find((c) => c.action === 'set_bank_standard')?.input).toHaveProperty('expectSlotStandardId', null);
  });
});

describe('D215 review item 3: a draft whose rule changed reads the same on Bank as on Pendenzen, and books', () => {
  const STALE = {
    actionId: 'act_stale',
    actor: 'agent',
    actionTool: 'book_bank_line',
    dialCapability: 'post',
    status: 'pending',
    createdAt: '2026-11-15T07:00:00.000Z',
    changedSinceProposal: true,
    payload: { bankTxnId: 'bt_cloud', target: { kind: 'rule', standardId: 'std_gone', asks: {} } },
  };
  it('"Regel geändert" with the agent mark; the check is Buchen and books the line', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { list_drafted_actions: ok({ actions: [STALE] }), list_bank_standards: ok({ standards: [RULE] }) }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    const main = row.querySelector('.bz-row') as HTMLElement;
    // D216 Z7: the cell shows the account the engine proposes now with the agent mark; "changed" is the glyph's.
    await waitFor(() => expect(main.querySelector('.bz-c--status [data-stale]')).not.toBeNull());
    expect(main.querySelector('[data-books]')).not.toHaveTextContent('Regel geändert');
    expect(main.querySelector('[data-source="agent"]')).not.toBeNull();
    // The same actions as Pendenzen: Ablehnen, Buchen, Mehr. D216 Z7: "changed" is one glyph before the date, its
    // words to a reader, never a second line.
    expect(within(main).getByRole('button', { name: 'Ablehnen' })).toBeInTheDocument();
    expect(row.querySelector('.bz-state')).toBeNull();
    expect(main.querySelector('.bz-c--status [data-stale]')).toHaveAccessibleName(/Regel seit dem Vorschlag geändert/);
    await userEvent.click(within(main).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_bank_line')).toBe(true));
    expect(calls.some((c) => c.action === 'approve_drafted_action')).toBe(false);
  });
});

describe('20.12.2026 (`lines.missing_mark`): an open line without an account carries a mark', () => {
  it('the empty account picker has the warn edge and a glyph with its words; the setting off leaves today\'s dimmed placeholder', async () => {
    const view = renderBank(recording(canned([CLOUD, OPEN])).transport);
    const row = await ready('bt_open');
    expect(row.querySelector('.bz-books--empty [data-missing]')).not.toBeNull();
    fireEvent.click(within(row).getByText('Unbekannt Muster'));
    await settle();
    const picker = await waitFor(() => {
      const el = row.querySelector<HTMLElement>('.bz-picker--empty');
      if (el === null) throw new Error('no empty picker');
      return el;
    });
    expect(picker).toHaveClass('bz-picker--missing');
    expect(picker.querySelector('[data-missing]')).toHaveAttribute('title', 'Konto wählen');
    view.unmount();
    renderBank(recording(canned([CLOUD, OPEN])).transport, { 'lines.missing_mark': 'off' });
    const quiet = await ready('bt_open');
    expect(quiet.querySelector('[data-missing]')).toBeNull();
    fireEvent.click(within(quiet).getByText('Unbekannt Muster'));
    await settle();
    await waitFor(() => expect(quiet.querySelector('.bz-picker--empty')).not.toBeNull());
    expect(quiet.querySelector('.bz-picker--missing')).toBeNull();
    expect(quiet.querySelector('[data-missing]')).toBeNull();
  });
});

describe('D215 review item 5: on a line with no account, "Neue Regel aus dieser Zeile" shows, disabled, with its reason', () => {
  it('the person learns where it lives: "Erst ein Konto wählen"', async () => {
    renderBank(recording(canned([CLOUD, OPEN])).transport);
    const row = await ready('bt_open');
    fireEvent.click(within(row).getByText('Unbekannt Muster'));
    await settle();
    fireEvent.click(within(row).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:new"]');
      if (o === null) throw new Error('no new-rule option');
      return o;
    });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option.querySelector('.select-option-hint')).toHaveTextContent('Erst ein Konto wählen');
  });
});


describe('D216 W6: "Neue Regel aus dieser Zeile" offers the comment to the agent first (money-path adjacent: the exact request)', () => {
  const pickNew = async (row: HTMLElement) => {
    fireEvent.click(within(row).getByText('Wolkenhaus Hosting AG'));
    await settle();
    fireEvent.click(within(row).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:new"]');
      if (o === null) throw new Error('no new-rule option');
      return o;
    });
    fireEvent.click(option);
  };

  it('the default asks: nothing is saved until "Regel speichern"; the save carries the comment as `note`, the slot pin unchanged', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    await pickNew(row);
    const field = await waitFor(() => within(row).getByRole('textbox', { name: 'Kommentar an den Agenten' }));
    expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(false);
    fireEvent.change(field, { target: { value: '  Hosting immer auf 6500, nie aktivieren.  ' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Regel speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    const input = calls.find((c) => c.action === 'set_bank_standard')?.input as Record<string, unknown>;
    expect(input).toMatchObject({ bankTxnId: 'bt_cloud', accountId: account('6500'), expectSlotStandardId: null, note: 'Hosting immer auf 6500, nie aktivieren.' });
    // The booking itself is untouched: no book call rides the save.
    expect(calls.some((c) => c.action === 'book_bank_line')).toBe(false);
  });

  it('an empty comment sends no `note` (the rule keeps none), exactly the D215 save', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    await pickNew(row);
    fireEvent.click(await waitFor(() => within(row).getByRole('button', { name: 'Regel speichern' })));
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    const input = calls.find((c) => c.action === 'set_bank_standard')?.input as Record<string, unknown>;
    expect(input).not.toHaveProperty('note');
    expect(input).toMatchObject({ bankTxnId: 'bt_cloud', accountId: account('6500'), expectSlotStandardId: null });
  });

  it('critic LOW 6: the slot pin is the one seen when the save was chosen, never one a refetch brought meanwhile', async () => {
    // First read: an empty slot. A read with a query (the search below) finds a rule saved meanwhile in another tab.
    const inbox = (input: Record<string, unknown>) => {
      const later = typeof input.query === 'string' && input.query !== '';
      const lines = [later ? { ...CLOUD, ruleIds: ['std_cloud'] } : CLOUD, OPEN].filter((l) => (l as { state: string }).state === input.status || input.status === 'all');
      return ok({ lines, nextCursor: null, total: lines.length, summary: [SUMMARY], bulkLearnedMin: null });
    };
    const { transport, calls } = recording(canned([CLOUD, OPEN], { list_bank_inbox: inbox, list_bank_standards: ok({ standards: [RULE] }), set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    renderBank(transport);
    const row = await ready('bt_cloud');
    await pickNew(row);
    const field = await waitFor(() => within(row).getByRole('textbox', { name: 'Kommentar an den Agenten' }));
    fireEvent.change(field, { target: { value: 'Hosting' } });
    // A refetch between the pick and the save.
    fireEvent.change(document.getElementById('bank-query') as HTMLInputElement, { target: { value: 'Wolkenhaus' } });
    await waitFor(() => expect(calls.some((c) => c.action === 'list_bank_inbox' && c.input.query === 'Wolkenhaus')).toBe(true));
    await settle();
    const now = document.querySelector('[data-line="bt_cloud"]') as HTMLElement;
    fireEvent.click(within(now).getByRole('button', { name: 'Regel speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    expect(calls.find((c) => c.action === 'set_bank_standard')?.input).toMatchObject({ bankTxnId: 'bt_cloud', expectSlotStandardId: null, note: 'Hosting' });
  });

  it('`lines.rule_note = off` saves at once with no comment field', async () => {
    const { transport, calls } = recording(canned([CLOUD, OPEN], { set_bank_standard: ok({ standard: { id: 'std_new' } }) }));
    renderBank(transport, { 'lines.rule_note': 'off' });
    const row = await ready('bt_cloud');
    await pickNew(row);
    await waitFor(() => expect(calls.some((c) => c.action === 'set_bank_standard')).toBe(true));
    expect(within(row).queryByRole('textbox', { name: 'Kommentar an den Agenten' })).toBeNull();
    expect(calls.find((c) => c.action === 'set_bank_standard')?.input).not.toHaveProperty('note');
  });
});
