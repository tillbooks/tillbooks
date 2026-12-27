/**
 * Several ticked lines whose agent proposals are approved in one batch (docs/planning/lane-rulings/bank-repairs.md,
 * fault 3): `approve_drafted_actions` answers line by line, so the page counts what was really booked and each refused
 * line carries its own cause, seen without opening it. SYNTHETIC DATA ONLY: every name, IBAN and figure is invented.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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


const legs = (minor: number) => [{ accountId: accountId('6500'), amountMinor: minor }];
/** A line whose waiting proposal the engine evidence backs, so the pick bar approves it. */
const proposed = (n: number, name: string) => line(`bt_${n}`, name, { bulkBookable: true, vorschlagActionId: `aa_${n}` });
const ONE = proposed(1, 'Papeterie Lindenhof');
const TWO = proposed(2, 'Druckerei Beispiel');
const THREE = proposed(3, 'Werkstatt Muster');
/** A line without a proposal waiting: the bar books it itself. */
const OWN = line('bt_4', 'Kiosk Beispiel');

const action = (n: number) => ({
  actionId: `aa_${n}`,
  actionTool: 'book_bank_line',
  actor: 'agent_1',
  status: 'pending',
  createdAt: '2026-11-19T08:00:00.000Z',
  reasoning: null,
  payload: { bankTxnId: `bt_${n}`, target: { kind: 'accounts', legs: legs(8_640) } },
});

const RIGHTS = [CAP.readSales, CAP.post, CAP.pay, CAP.manageFiles, CAP.readMasterData, CAP.readFileContent, 'manage_agent_dial', 'read_books', 'read_vat'];
const caps = {
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'member', capabilities: [...RIGHTS] },
  can: (capability: string) => RIGHTS.includes(capability),
  refresh: () => undefined,
} as unknown as Capabilities;

const refusedItem = (index: number, refusal: Record<string, unknown>) => ({ index, actionId: `aa_${index + 1}`, ok: false, refusal: { ok: false, ...refusal } });
const okItem = (index: number) => ({ index, actionId: `aa_${index + 1}`, ok: true, result: { ok: true } });

function renderBank(lines: unknown[], batch: (ids: string[]) => RestResponse, seed: Record<string, PrefValue> = { 'bank.line_view': 'pendenzen' }) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  let open = lines as { bankTxnId: string; vorschlagActionId: string | null }[];
  const transport: Transport = async (name, input) => {
    calls.push({ action: name, input });
    switch (name) {
      case 'list_bank_accounts':
        return ok({ bankAccounts: [ACCOUNT] });
      case 'list_bank_inbox': {
        const mine = input.status === 'open' || input.status === 'all' ? open : [];
        return ok({ lines: input.limit === 1 ? mine.slice(0, 1) : mine, nextCursor: null, total: mine.length, summary: [], bulkLearnedMin: 5 });
      }
      case 'approve_drafted_actions': {
        const res = batch(input.ids as string[]);
        const items = ((res.body as { items?: { ok: boolean; actionId?: string }[] }).items ?? []).filter((i) => i.ok).map((i) => i.actionId);
        open = open.filter((l) => l.vorschlagActionId === null || !items.includes(l.vorschlagActionId));
        return res;
      }
      case 'book_bank_line':
        open = open.filter((l) => l.bankTxnId !== input.bankTxnId);
        return ok({ state: 'booked' });
      case 'list_accounts':
        return { status: 200, body: recordedOk(listAccountsFixture) };
      case 'vat_codes':
        return ok({ taxCodes: [] });
      case 'list_open_items':
        return ok({ items: [] });
      case 'list_vendor_bills':
        return ok({ bills: [] });
      case 'list_drafted_actions':
        return ok({ actions: open.filter((l) => l.vorschlagActionId !== null).map((l) => action(Number(l.bankTxnId.slice(3)))) });
      case 'get_agent_dial':
        return ok({ levels: { post: 'ask', pay: 'ask' } });
      case 'list_bank_standards':
        return ok({ standards: [] });
      case 'files_list_linked':
        return ok({ files: [] });
      default:
        return { status: 404, body: { ok: false, error: 'unknown_action' } };
    }
  };
  render(
    <CapabilitiesContext.Provider value={caps}>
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
  return calls;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
const lineEl = (n: number) => document.querySelector<HTMLElement>(`[data-line="bt_${n}"]`);
/** What a line says about its refusal, wherever its layout puts it: in the line, or in the row right under it. */
const causeOf = (n: number) => (lineEl(n)?.querySelector('.bank-refusal') ?? document.querySelector(`[data-refusal-for="bt_${n}"] .bank-refusal`))?.textContent ?? null;

/** Tick every line and press the bar's one booking button. */
async function bookAll(count: number) {
  await waitFor(() => expect(document.querySelectorAll('[data-line] input[type="checkbox"]')).toHaveLength(count));
  await settle();
  for (const box of document.querySelectorAll('[data-line] input[type="checkbox"]')) fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: `${count} freigeben` }));
  await settle();
}

const STALE = { error: 'vorschlag_stale', actionId: 'aa_2', actionTool: 'book_bank_line' };
const LOCKED = { error: 'period_locked', period: '2026-11', kind: 'soft', reason: null };

const VIEWS: [string, Record<string, PrefValue>][] = [
  ['the standard list', { 'bank.line_view': 'pendenzen' }],
  ['the older line in the list', { 'bank.line_view': 'ledger' }],
  ['the fields layout', { 'lines.layout': 'fields' }],
  ['the list beside the detail area', { 'bank.detail_position': 'right' }],
  ['the table beside the detail area', { 'bank.detail_position': 'right', 'bank.docked_list': 'table' }],
];

describe('approving several lines: counted and explained line by line', () => {
  for (const [name, seed] of VIEWS) {
    it(`${name}: one booked, two refused for their own causes`, async () => {
      const calls = renderBank([ONE, TWO, THREE], () => ok({ items: [okItem(0), refusedItem(1, STALE), refusedItem(2, LOCKED)], okCount: 1, refusedCount: 2 }), seed);
      await bookAll(3);
      expect(calls.filter((c) => c.action === 'approve_drafted_actions').map((c) => c.input.ids)).toEqual([['aa_1', 'aa_2', 'aa_3']]);
      expect(document.body).toHaveTextContent('1 Zeile gebucht.');
      expect(document.body).toHaveTextContent('2 Zeilen liessen sich nicht buchen, der Grund steht bei der Zeile.');
      // The booked line left the list, the refused ones say why without being opened.
      expect(lineEl(1)).toBeNull();
      expect(causeOf(2)).toContain('Der Vorschlag ist veraltet');
      expect(causeOf(3)).toContain('November 2026');
      expect(document.querySelectorAll('.bank-refusal')).toHaveLength(2);
    });
  }

  it('an opened refused line says its cause once', async () => {
    renderBank([ONE, TWO], () => ok({ items: [okItem(0), refusedItem(1, STALE)] }));
    await bookAll(2);
    fireEvent.click(lineEl(2)?.querySelector('.bz-party') as HTMLElement);
    await settle();
    expect(document.querySelectorAll('.bank-refusal')).toHaveLength(1);
  });

  it('every line booked: no warning, and the list is read again', async () => {
    renderBank([ONE, TWO], () => ok({ items: [okItem(0), okItem(1)] }));
    await bookAll(2);
    expect(document.body).toHaveTextContent('2 Zeilen gebucht.');
    expect(document.body).not.toHaveTextContent('nicht buchen');
    expect(lineEl(1)).toBeNull();
    expect(lineEl(2)).toBeNull();
  });

  it('a line the answer does not name is not booked', async () => {
    renderBank([ONE, TWO], () => ok({ items: [okItem(0)] }));
    await bookAll(2);
    expect(document.body).toHaveTextContent('1 Zeile gebucht.');
    expect(document.body).toHaveTextContent('Eine Zeile liess sich nicht buchen');
    expect(lineEl(2)).not.toBeNull();
  });

  it('a line somebody approved in the meantime is neither booked here nor refused: it left the list, so no cause is promised', async () => {
    renderBank([ONE, TWO, THREE], () => ok({ items: [okItem(0), refusedItem(1, { error: 'already_resolved', status: 'executed' }), refusedItem(2, LOCKED)] }));
    await bookAll(3);
    expect(document.body).toHaveTextContent('1 Zeile gebucht.');
    expect(document.body).toHaveTextContent('Eine Zeile liess sich nicht buchen, der Grund steht bei der Zeile. Eine Zeile war schon erledigt.');
    expect(document.querySelectorAll('.bank-refusal')).toHaveLength(1);
  });

  it('the whole call refused (proposals are approved one by one here): nothing counts, every line says why', async () => {
    renderBank([ONE, TWO], () => ({ status: 422, body: { ok: false, error: 'not_batchable', reason: 'approval_batch_mode_single', setting: 'attention.approval_batch_mode' } }));
    await bookAll(2);
    expect(document.body).toHaveTextContent('0 Zeilen gebucht.');
    expect(document.body).toHaveTextContent('2 Zeilen liessen sich nicht buchen');
    expect(causeOf(1)).toContain('einzeln frei');
    expect(causeOf(2)).toContain('einzeln frei');
  });

  it('approved and booked lines count together', async () => {
    const calls = renderBank([ONE, TWO, OWN], () => ok({ items: [okItem(0), refusedItem(1, { error: 'already_resolved', status: 'rejected' })] }));
    await bookAll(3);
    expect(calls.filter((c) => c.action === 'book_bank_line').map((c) => c.input.bankTxnId)).toEqual(['bt_4']);
    expect(document.body).toHaveTextContent('2 Zeilen gebucht.');
    expect(causeOf(2)).toContain('schon abgelehnt');
  });
});
