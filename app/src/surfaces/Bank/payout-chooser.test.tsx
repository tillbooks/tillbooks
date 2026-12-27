/**
 * A42 section 19, the chooser of payouts on a bank line (owner's pick of 26.12.2026, «Payouts as rows»; the two
 * other layouts are values of `bank.payout_chooser`). On the real Bank page:
 *
 *  - closed: the line says «Auszahlung wählen» with the warn mark, and Buchen is off;
 *  - open: the payouts as rows (day, number, sales, fees, refunds, distance), «Keine Auszahlung» last, no booking;
 *  - a click takes a payout: `settlement_payout_choice` answers its booking, Buchen sends that target EXACTLY;
 *  - a payout taken meanwhile is said and the list read again;
 *  - «Keine Auszahlung» writes `answer_bank_line_payout`, with its way back;
 *  - no right to post: the rows are there and take nothing;
 *  - `field` and `pairs`: the same answers from a field and from all equal lines at once.
 *
 * SYNTHETIC DATA ONLY: every name, IBAN, id and figure here is invented.
 */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react';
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
import { bookTargetOf, draftTargetOf, targetKey } from './model';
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



const PLAN_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const PLAN_B = 'b1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const SRC = { system: 'zahlhaus', processor: 'zahlhaus' };
const targetFor = (payoutEventId: string, planSha256: string) => ({
  kind: 'accounts',
  legs: [
    { accountId: account('3200'), amountMinor: 10_350, taxCode: 'UST81', taxAmountMinor: 776 },
    { accountId: account('6800'), amountMinor: -350 },
  ],
  settlement: { ...SRC, payoutEventId, planSha256 },
});
const match = (id: string, number: string, day: string, events: [string, number][]) => ({
  ...SRC,
  clearingAccountId: CLEARING,
  payoutEventId: id,
  payoutId: number,
  day,
  amountMinor: -10_000,
  dayDistance: 1,
  composition: { events: events.map(([kind, amountMinor], i) => ({ eventId: `${id}_${i}`, kind, day, amountMinor, netMinor: amountMinor, vatMinor: null })) },
});
const M1 = match('po_a', 'ZH-88431', '2026-10-12', [['sale', 6_000], ['sale', 4_350], ['processing_fee', -350], ['bank_payout', -10_000]]);
const M2 = match('po_b', 'ZH-88507', '2026-10-15', [['sale', 10_450], ['processing_fee', -300], ['refund', -150], ['bank_payout', -10_000]]);
const pickLine = (id: string, day: string, over: Record<string, unknown> = {}) =>
  line(id, {
    attention: 'needs',
    amountMinor: 10_000,
    creditDebit: 'CRDT',
    bookingDate: day,
    valueDate: day,
    counterparty: { name: 'Zahlhaus Payments', iban: null },
    remittance: { text: 'Auszahlung', referenceKind: 'NON', referenceValue: null, endToEndId: null },
    proposal: { target: null, certainty: 'check', reasonCode: 'payout_breakdown', reasonParams: { mode: 'breakdown', refused: 'payout_pick', pickReason: 'more_lines', pickPayoutEventIds: ['po_a', 'po_b'] }, vatCode: null },
    payoutAnswer: null,
    ...over,
  });
const L1 = pickLine('bt_one', '2026-10-14');
const L2 = pickLine('bt_two', '2026-10-16');
const L3 = pickLine('bt_three', '2026-10-17');
const read = (matches: unknown[], over: Record<string, unknown> = {}): Handler => (input) =>
  ok({ bankTxnId: input.bankTxnId, direction: 'in', amountMinor: 10_000, day: input.bankTxnId === 'bt_one' ? '2026-10-14' : input.bankTxnId === 'bt_two' ? '2026-10-16' : '2026-10-17', match: 'several', matches, answer: 'pick', pickReason: 'more_lines', alike: 0, offered: [], ...over });
const choice: Handler = (input) =>
  ok({ bankTxnId: input.bankTxnId, proposal: { target: targetFor(input.payoutEventId as string, input.payoutEventId === 'po_a' ? PLAN_A : PLAN_B), certainty: 'check', reasonCode: 'payout_breakdown', reasonParams: { chosen: true }, vatCode: null } });
const PENDENZEN = { 'bank.line_view': 'pendenzen' };
const chooserOf = (el: HTMLElement) => el.querySelector('[data-payout-chooser]') as HTMLElement | null;
const rowOf = (el: HTMLElement, id: string) => el.querySelector(`[data-payout="${id}"]`) as HTMLButtonElement;
const bookButton = (el: HTMLElement) => el.querySelector('.bank-row__approve') as HTMLButtonElement;
async function opened(id: string, user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const el = await ready(id);
  await user.click(el.querySelector('.bz__row, .bz-row, [aria-expanded]') as HTMLElement);
  await waitFor(() => expect(chooserOf(lineEl(id) as HTMLElement)?.querySelector('[role="radiogroup"], [data-pair-line], [aria-haspopup]')).not.toBeNull());
  return lineEl(id) as HTMLElement;
}

describe('the chooser of payouts on a bank line: payouts as rows', () => {
  it('closed, the line says «Auszahlung wählen» and Buchen is off with the reason', async () => {
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]) }));
    renderBank(transport, PENDENZEN);
    const el = await ready('bt_one');
    expect(el.textContent).toContain('Auszahlung wählen');
    expect(bookButton(el).getAttribute('aria-disabled')).toBe('true');
    expect(chooserOf(el)).toBeNull();
    expect(calls.some((c) => c.action === 'settlement_payout_for_bank_line')).toBe(false);
  });

  it('open, it lists the payouts as rows with their figures, «Keine Auszahlung» last, and shows no booking yet', async () => {
    const user = userEvent.setup();
    const { transport } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]) }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    const group = within(el).getByRole('radiogroup', { name: 'Auszahlung' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('data-payout'))).toEqual(['po_a', 'po_b', 'none']);
    expect(radios.every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    const cells = (r: HTMLElement) => Array.from(r.children).map((c) => c.textContent ?? '').filter((x) => x !== '');
    expect(cells(radios[0] as HTMLElement)).toEqual(['12.10.2026', 'ZH-88431', '2', '3.50', '2 Tage davor']);
    expect(cells(radios[1] as HTMLElement)).toEqual(['15.10.2026', 'ZH-88507', '1', '3.00', '1.50', '1 Tag danach']);
    expect(cells(radios[2] as HTMLElement)).toEqual(['Keine Auszahlung']);
    expect(within(group).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Tag', 'Nummer', 'Verkäufe', 'Gebühren', 'Rückerstattungen', 'Abstand']);
    expect((el.querySelector('[data-payout-why]') as HTMLElement).textContent).toBe('2 Auszahlungen über 100.00, 3 Bankzeilen');
    expect(el.querySelector('[data-payout-entries], [data-bz-booking]')).toBeNull();
  });

  it('a click on a row takes that payout: its booking is read, the row is marked, and Buchen sends that target exactly', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_b'));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_b').getAttribute('aria-checked')).toBe('true'));
    const asked = calls.filter((c) => c.action === 'settlement_payout_choice');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.input).toMatchObject({ workspaceId: 'ws_test', bankTxnId: 'bt_one', ...SRC, payoutEventId: 'po_b' });
    expect(calls.some((c) => c.action === 'answer_bank_line_payout' || c.action === 'book_bank_line')).toBe(false);
    expect((lineEl('bt_one') as HTMLElement).querySelector('[data-payout-why]')).toBeNull();
    // The chosen payout's booking stands under the chooser, as the shipped payout line shows it.
    expect((lineEl('bt_one') as HTMLElement).querySelector('[data-payout-entries], [data-bz-booking]')).not.toBeNull();
    await waitFor(() => expect(bookButton(lineEl('bt_one') as HTMLElement).getAttribute('aria-disabled')).not.toBe('true'));
    await user.click(bookButton(lineEl('bt_one') as HTMLElement));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_bank_line')).toBe(true));
    const sent = calls.find((c) => c.action === 'book_bank_line')?.input as { bankTxnId: string; target: unknown };
    expect(sent.bankTxnId).toBe('bt_one');
    expect(sent.target).toEqual(bookTargetOf(draftTargetOf(targetFor('po_b', PLAN_B)) as NonNullable<ReturnType<typeof draftTargetOf>>));
    expect(targetKey(draftTargetOf(sent.target) as NonNullable<ReturnType<typeof draftTargetOf>>)).toBe(targetKey(draftTargetOf(targetFor('po_b', PLAN_B)) as NonNullable<ReturnType<typeof draftTargetOf>>));
  });

  it('as on the picked page: oldest payout first with the sort mark at «Tag», a triangle on the question, and a head turns the order', async () => {
    const user = userEvent.setup();
    // The engine answers nearest first: the newer payout stands before the older one.
    const { transport } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M2, M1]) }));
    renderBank(transport, PENDENZEN);
    const closed = await ready('bt_one');
    expect(closed.querySelector('[data-missing] svg')).not.toBeNull();
    const el = await opened('bt_one', user);
    const order = () => within(lineEl('bt_one') as HTMLElement).getAllByRole('radio').map((r) => r.getAttribute('data-payout'));
    expect(order()).toEqual(['po_a', 'po_b', 'none']);
    const heads = within(el).getAllByRole('columnheader');
    expect(heads.map((h) => h.getAttribute('aria-sort'))).toEqual(['ascending', 'none', 'none', 'none', 'none', 'none']);
    await user.click(within(heads[0] as HTMLElement).getByRole('button'));
    expect(order()).toEqual(['po_b', 'po_a', 'none']);
  });

  it('a taken payout is named on the closed row and said with its way back: «Rückgängig» opens the question again', async () => {
    const user = userEvent.setup();
    const { transport } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_b'));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_b').getAttribute('aria-checked')).toBe('true'));
    expect((lineEl('bt_one') as HTMLElement).textContent).toContain('Auszahlung ZH-88507');
    expect((lineEl('bt_one') as HTMLElement).textContent).not.toContain('Auszahlung wählen');
    const said = await screen.findByText(/^Zeile vom \d\d\.\d\d\.\d{4}: Auszahlung ZH-88507$/);
    expect(said).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_b').getAttribute('aria-checked')).toBe('false'));
    expect((lineEl('bt_one') as HTMLElement).querySelector('[data-payout-why]')).not.toBeNull();
  });

  it('a payout chosen for one line and not booked yet is not listed on the other line that asks; the count still names it', async () => {
    const user = userEvent.setup();
    const { transport } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_b'));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_b').getAttribute('aria-checked')).toBe('true'));
    const other = await opened('bt_two', user);
    expect(within(other).getAllByRole('radio').map((r) => r.getAttribute('data-payout'))).toEqual(['po_a', 'none']);
    expect((other.querySelector('[data-payout-why]') as HTMLElement).textContent).toContain('2 Auszahlungen');
  });

  it('«Rückgängig» returns to exactly the state before: from a second payout to the first, without a new message', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    const checked = (id: string) => rowOf(lineEl('bt_one') as HTMLElement, id).getAttribute('aria-checked');
    await user.click(rowOf(el, 'po_a'));
    await waitFor(() => expect(checked('po_a')).toBe('true'));
    // A click on the payout the line already holds does nothing.
    await user.click(rowOf(lineEl('bt_one') as HTMLElement, 'po_a'));
    expect(calls.filter((c) => c.action === 'settlement_payout_choice')).toHaveLength(1);
    await user.click(rowOf(lineEl('bt_one') as HTMLElement, 'po_b'));
    await waitFor(() => expect(checked('po_b')).toBe('true'));
    await screen.findByText(/^Zeile vom .*: Auszahlung ZH-88507$/);
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(checked('po_a')).toBe('true'));
    expect(checked('po_b')).toBe('false');
    expect(screen.queryByText(/^Zeile vom .*: Auszahlung/)).toBeNull();
    expect(calls.some((c) => c.action === 'answer_bank_line_payout')).toBe(false);
  });

  it('«Rückgängig» after «Keine Auszahlung» on a line that held a payout takes the answer back and brings the payout back', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice, answer_bank_line_payout: (input) => ok({ bankTxnId: input.bankTxnId, answer: input.answer, recordId: 'spl_1', changed: true }) }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_b'));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_b').getAttribute('aria-checked')).toBe('true'));
    await user.click(rowOf(lineEl('bt_one') as HTMLElement, 'none'));
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout').map((c) => (c.input as { answer: string }).answer)).toEqual(['none']));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout').map((c) => (c.input as { answer: string }).answer)).toEqual(['none', 'ask']));
    await waitFor(() => expect(calls.filter((c) => c.action === 'settlement_payout_choice').map((c) => (c.input as { payoutEventId: string }).payoutEventId)).toEqual(['po_b', 'po_b']));
  });

  it('a payout another line took meanwhile is said by its number, nothing is chosen, and the list is read again', async () => {
    const user = userEvent.setup();
    let reads = 0;
    const { transport, calls } = recording(
      canned([L1, L2, L3], {
        settlement_payout_for_bank_line: (input) => {
          reads += 1;
          return read(reads === 1 ? [M1, M2] : [M2])(input);
        },
        settlement_payout_choice: { status: 200, body: { ok: false, error: 'payout_not_this_line' } },
      }),
    );
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_a'));
    await waitFor(() => expect((lineEl('bt_one') as HTMLElement).querySelector('[data-payout-taken]')?.textContent).toBe('ZH-88431 ist inzwischen mit einer anderen Zeile gebucht'));
    await waitFor(() => expect(within(lineEl('bt_one') as HTMLElement).getAllByRole('radio').map((r) => r.getAttribute('data-payout'))).toEqual(['po_b', 'none']));
    expect(calls.some((c) => c.action === 'book_bank_line')).toBe(false);
    expect(bookButton(lineEl('bt_one') as HTMLElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('«Keine Auszahlung» writes the answer for this line, reads the inbox again, and offers its way back', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(
      canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), answer_bank_line_payout: (input) => ok({ bankTxnId: input.bankTxnId, answer: input.answer, recordId: 'spl_1', changed: true }) }),
    );
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    const before = calls.filter((c) => c.action === 'list_bank_inbox').length;
    await user.click(rowOf(el, 'none'));
    await waitFor(() => expect(calls.some((c) => c.action === 'answer_bank_line_payout')).toBe(true));
    const said = calls.filter((c) => c.action === 'answer_bank_line_payout');
    expect(said[0]?.input).toMatchObject({ workspaceId: 'ws_test', bankTxnId: 'bt_one', answer: 'none' });
    expect(typeof said[0]?.input.idempotencyKey).toBe('string');
    await waitFor(() => expect(calls.filter((c) => c.action === 'list_bank_inbox').length).toBeGreaterThan(before));
    expect(calls.some((c) => c.action === 'book_bank_line' || c.action === 'settlement_payout_choice')).toBe(false);
    const undo = await waitFor(() => within(document.body).getByRole('button', { name: 'Rückgängig' }));
    await user.click(undo);
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout')).toHaveLength(2));
    expect(calls.filter((c) => c.action === 'answer_bank_line_payout')[1]?.input).toMatchObject({ bankTxnId: 'bt_one', answer: 'ask' });
  });

  it('a line a person called no payout shows that answer chosen beside what it would be offered; a row takes the answer back first', async () => {
    const user = userEvent.setup();
    const NONE = pickLine('bt_one', '2026-10-14', { payoutAnswer: 'none', proposal: { target: null, certainty: 'open', reasonCode: 'no_proposal', reasonParams: {}, vatCode: null } });
    const { transport, calls } = recording(
      canned([NONE, L2], {
        settlement_payout_for_bank_line: read([], { answer: 'no_payout', match: 'none', offered: [M1, M2] }),
        settlement_payout_choice: choice,
        answer_bank_line_payout: (input) => ok({ bankTxnId: input.bankTxnId, answer: input.answer, recordId: 'spl_2', changed: true }),
      }),
    );
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    expect(el.textContent).not.toContain('Auszahlung wählen');
    expect(rowOf(el, 'none').getAttribute('aria-checked')).toBe('true');
    expect(within(el).getAllByRole('radio').map((r) => r.getAttribute('data-payout'))).toEqual(['po_a', 'po_b', 'none']);
    expect(el.querySelector('[data-payout-why]')).toBeNull();
    await user.click(rowOf(el, 'po_a'));
    await waitFor(() => expect(calls.some((c) => c.action === 'settlement_payout_choice')).toBe(true));
    const order = calls.filter((c) => c.action === 'answer_bank_line_payout' || c.action === 'settlement_payout_choice').map((c) => [c.action, c.input.answer ?? c.input.payoutEventId]);
    expect(order).toEqual([['answer_bank_line_payout', 'ask'], ['settlement_payout_choice', 'po_a']]);
    // The way back: the line says «Keine Auszahlung» again, and its booking is the one it had (no payout target left).
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout').map((c) => c.input.answer)).toEqual(['ask', 'none']));
    await waitFor(() => expect(rowOf(lineEl('bt_one') as HTMLElement, 'po_a').getAttribute('aria-checked')).toBe('false'));
    expect(rowOf(lineEl('bt_one') as HTMLElement, 'none').getAttribute('aria-checked')).toBe('true');
  });

  it('«Rückgängig» on a line that said «Keine Auszahlung» brings back the booking it carried, and Buchen sends that booking', async () => {
    const user = userEvent.setup();
    const own = { kind: 'accounts', legs: [{ accountId: account('3200'), amountMinor: 10_000, taxCode: 'UST81' }] };
    const NONE = pickLine('bt_one', '2026-10-14', { payoutAnswer: 'none', proposal: { target: own, certainty: 'check', reasonCode: 'account_default', reasonParams: {}, vatCode: 'UST81' } });
    const { transport, calls } = recording(
      canned([NONE, L2], {
        settlement_payout_for_bank_line: read([], { answer: 'no_payout', match: 'none', offered: [M1, M2] }),
        settlement_payout_choice: choice,
        answer_bank_line_payout: (input) => ok({ bankTxnId: input.bankTxnId, answer: input.answer, recordId: 'spl_4', changed: true }),
      }),
    );
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_a'));
    await waitFor(() => expect(calls.some((c) => c.action === 'settlement_payout_choice')).toBe(true));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout').map((c) => c.input.answer)).toEqual(['ask', 'none']));
    await waitFor(() => expect(bookButton(lineEl('bt_one') as HTMLElement).getAttribute('aria-disabled')).not.toBe('true'));
    await user.click(bookButton(lineEl('bt_one') as HTMLElement));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_bank_line')).toBe(true));
    const sent = calls.find((c) => c.action === 'book_bank_line')?.input as { target: { settlement?: unknown; legs?: { accountId: string }[] } };
    expect(sent.target.settlement).toBeUndefined();
    expect(sent.target.legs?.[0]?.accountId).toBe(account('3200'));
  });

  it('a payout refused for a line that said «Keine Auszahlung» leaves that answer standing: it is written again', async () => {
    const user = userEvent.setup();
    const NONE = pickLine('bt_one', '2026-10-14', { payoutAnswer: 'none', proposal: { target: null, certainty: 'open', reasonCode: 'no_proposal', reasonParams: {}, vatCode: null } });
    const { transport, calls } = recording(
      canned([NONE, L2], {
        settlement_payout_for_bank_line: read([], { answer: 'no_payout', match: 'none', offered: [M1, M2] }),
        settlement_payout_choice: { status: 200, body: { ok: false, error: 'payout_not_this_line' } },
        answer_bank_line_payout: (input) => ok({ bankTxnId: input.bankTxnId, answer: input.answer, recordId: 'spl_3', changed: true }),
      }),
    );
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    await user.click(rowOf(el, 'po_a'));
    await waitFor(() => expect(calls.filter((c) => c.action === 'answer_bank_line_payout').map((c) => c.input.answer)).toEqual(['ask', 'none']));
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('a head sorts the rows: up, then it turns on every click', async () => {
    const user = userEvent.setup();
    const { transport } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]) }));
    renderBank(transport, PENDENZEN);
    const el = await opened('bt_one', user);
    const order = () => within(lineEl('bt_one') as HTMLElement).getAllByRole('radio').map((r) => r.getAttribute('data-payout'));
    const fees = within(el).getByRole('button', { name: 'Nach Gebühren sortieren' });
    await user.click(fees);
    expect(order()).toEqual(['po_b', 'po_a', 'none']);
    await user.click(fees);
    expect(order()).toEqual(['po_a', 'po_b', 'none']);
    expect(within(el).getAllByRole('columnheader').find((h) => h.textContent === 'Gebühren')?.getAttribute('aria-sort')).toBe('descending');
    await user.click(fees);
    expect(order()).toEqual(['po_b', 'po_a', 'none']);
    expect(within(el).getAllByRole('columnheader').find((h) => h.textContent === 'Gebühren')?.getAttribute('aria-sort')).toBe('ascending');
  });
});

describe('the chooser without the right to book', () => {
  it('shows the rows and takes nothing', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    const rights = EVERY_RIGHT.filter((c) => c !== CAP.post);
    render(
      <CapabilitiesContext.Provider value={{ ...caps, whoami: { ...caps.whoami, capabilities: rights }, can: (c) => rights.includes(c) } as Capabilities}>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider initialLocale="de-CH">
            <WorkspaceProvider initialId="ws_test">
              <PrefsProvider store={prefsStore(PENDENZEN)}>
                <MemoryRouter initialEntries={['/bank']}>
                  <Bank />
                </MemoryRouter>
              </PrefsProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </CapabilitiesContext.Provider>,
    );
    const el = await opened('bt_one', user);
    const radios = within(el).getAllByRole('radio') as HTMLButtonElement[];
    expect(radios).toHaveLength(3);
    expect(radios.every((r) => r.disabled)).toBe(true);
    expect(radios[0]?.getAttribute('title')).toBe('Nur lesen: dir fehlt das Recht «Bank buchen»');
    fireEvent.click(radios[0] as HTMLElement);
    fireEvent.click(radios[2] as HTMLElement);
    await settle();
    expect(calls.some((c) => c.action === 'settlement_payout_choice' || c.action === 'answer_bank_line_payout')).toBe(false);
  });
});

describe('the two other layouts of bank.payout_chooser', () => {
  it('field: one field lists the payouts and «Keine Auszahlung», and a choice reads that payout\'s booking', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, { ...PENDENZEN, 'bank.payout_chooser': 'field' });
    const el = await opened('bt_one', user);
    expect(chooserOf(el)?.getAttribute('data-payout-chooser')).toBe('field');
    expect(within(el).queryByRole('radiogroup')).toBeNull();
    const field = within(chooserOf(el) as HTMLElement).getByRole('combobox', { name: /Auszahlung/ });
    expect(field.textContent).toContain('Auszahlung wählen');
    await user.click(field);
    const options = await waitFor(() => within(document.body).getAllByRole('option'));
    expect(options.map((o) => o.textContent)).toEqual(['12.10.2026 · ZH-88431 · 2 Verkäufe2 Tage davor', '15.10.2026 · ZH-88507 · 1 Verkauf1 Tag danach', 'Keine Auszahlung']);
    await user.click(options[0] as HTMLElement);
    await waitFor(() => expect(calls.some((c) => c.action === 'settlement_payout_choice')).toBe(true));
    expect(calls.find((c) => c.action === 'settlement_payout_choice')?.input).toMatchObject({ bankTxnId: 'bt_one', payoutEventId: 'po_a' });
  });

  it('pairs: every equal line with its payout in TILL\'s order, what stays open, and one button that books them one after the other', async () => {
    const user = userEvent.setup();
    const { transport, calls } = recording(canned([L1, L2, L3], { settlement_payout_for_bank_line: read([M1, M2]), settlement_payout_choice: choice }));
    renderBank(transport, { ...PENDENZEN, 'bank.payout_chooser': 'pairs' });
    const el = await opened('bt_one', user);
    const chooser = chooserOf(el) as HTMLElement;
    expect(chooser.getAttribute('data-payout-chooser')).toBe('pairs');
    const pairRows = Array.from(chooser.querySelectorAll('[data-pair-line]')) as HTMLElement[];
    expect(pairRows.map((r) => r.getAttribute('data-pair-line'))).toEqual(['bt_one', 'bt_two', 'bt_three']);
    const shown = pairRows.map((r) => within(r).getByRole('combobox').textContent ?? '');
    expect(shown[0]).toContain('ZH-88431');
    expect(shown[1]).toContain('ZH-88507');
    expect(shown[2]).toContain('Auszahlung wählen');
    expect((chooser.querySelector('[data-pairs-left]') as HTMLElement).textContent).toBe('Nichts');
    await user.click(within(chooser).getByRole('button', { name: '2 Zeilen buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(2));
    const booked = calls.filter((c) => c.action === 'book_bank_line').map((c) => [c.input.bankTxnId, (c.input.target as { settlement: { payoutEventId: string } }).settlement.payoutEventId]);
    expect(booked).toEqual([['bt_one', 'po_a'], ['bt_two', 'po_b']]);
  });
});
