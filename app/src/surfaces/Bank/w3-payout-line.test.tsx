/**
 * D216 W3 on the shared line (money path, critic before landing): a bank line the engine proposes as a processor
 * payout booked with all its parts (`reasonCode = payout_breakdown`).
 *
 *  - open: the plan's legs read-only (each with its MWST code and the VAT the feed states), "Auszahlung mit allen
 *    Teilen" with its glyph, the facts from `reasonParams`; no Aufteilen, no rule pick, Ignorieren stays;
 *  - Buchen sends the proposal's target EXACTLY, the settlement marker with the plan digest included;
 *  - a plan the engine refused (target null): Buchen disabled, the refusal on hover, nothing sent;
 *  - `payout_breakdown_changed`: the inbox is read again and the toast says so.
 *
 * SYNTHETIC DATA ONLY: every name, IBAN, id and figure here is invented.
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


const PLAN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
/** The engine's breakdown target: a sale with its stated VAT, the card fee, the clearing rest. */
const PAYOUT_TARGET = {
  kind: 'accounts',
  legs: [
    { accountId: account('3200'), amountMinor: 10_800, taxCode: 'UST81', taxAmountMinor: 809 },
    { accountId: account('6800'), amountMinor: -320 },
    { accountId: CLEARING, amountMinor: -780 },
  ],
  settlement: { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_7', planSha256: PLAN },
};
const PAYOUT_PARAMS = { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_7', mode: 'members_in_line', basis: 'refs', residualMinor: 0, clearingMinor: -780, membersBooked: 2, membersOnClearing: 1, entries: 1, planSha256: PLAN };
const PAYOUT = line('bt_payout', {
  attention: 'needs',
  amountMinor: 9_700,
  creditDebit: 'CRDT',
  counterparty: { name: 'Zahlhaus Payments', iban: null },
  remittance: { text: 'Auszahlung PO-7', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  proposal: { target: PAYOUT_TARGET, certainty: 'check', reasonCode: 'payout_breakdown', reasonParams: PAYOUT_PARAMS, vatCode: null },
});
const REFUSED = line('bt_refused', {
  amountMinor: 9_700,
  creditDebit: 'CRDT',
  counterparty: { name: 'Zahlhaus Restposten', iban: null },
  proposal: { target: null, certainty: 'check', reasonCode: 'payout_breakdown', reasonParams: { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_8', mode: 'members_in_line', refused: 'payout_residual', residualMinor: 450 }, vatCode: null },
});
const writes = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => c.action === 'book_bank_line' || c.action === 'ignore_bank_line');

describe('20.12.2026: a payout made by a payout rule names that rule', () => {
  it('`reasonParams.payoutRuleId` is read: the field says the rule\'s name, not the generic payout words', async () => {
    const RULE = { id: 'std_payout', scope: 'bank', outcome: 'payout', counterpartyKey: 'zahlhaus', counterpartyLabel: 'Zahlhaus Payments', direction: 'in', label: 'Zahlhaus Auszahlung', matchText: null, viaAccountId: null, legs: [], accountId: null, invalidReason: null };
    const withRule = { ...PAYOUT, proposal: { ...PAYOUT.proposal, reasonParams: { ...PAYOUT_PARAMS, payoutRuleId: 'std_payout' } } };
    renderBank(recording(canned([withRule], { list_bank_standards: ok({ standards: [RULE] }) })).transport);
    const row = await ready('bt_payout');
    fireEvent.click(within(row).getByText('Zahlhaus Payments'));
    await settle();
    await waitFor(() => expect(row.querySelector('[data-payout-words]')).toHaveTextContent('Zahlhaus Auszahlung'));
    expect(row.querySelector('[data-payout-words]')).not.toHaveTextContent('Keine Regel');
  });
});

describe('D216 W3: a payout booked with all its parts on the shared line', () => {
  it('open: the plan\'s legs read-only with their MWST, the payout words and facts; no Aufteilen, the rule field disabled', async () => {
    renderBank(recording(canned([PAYOUT])).transport);
    const row = await ready('bt_payout');
    expect(row.querySelector('[data-books]')).toHaveTextContent('Auszahlung mit allen Teilen');
    fireEvent.click(within(row).getByText('Zahlhaus Payments'));
    await settle();
    const legs = await waitFor(() => within(row).getByRole('table', { name: 'Soll und Haben' }));
    // Read-only: no account list, no amount field, no Aufteilen.
    expect(within(legs).queryByRole('combobox')).toBeNull();
    expect(within(legs).queryByRole('textbox')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Aufteilen' })).toBeNull();
    expect(legs).toHaveTextContent('108.00');
    expect(legs).toHaveTextContent('8.09');
    expect(legs).toHaveTextContent('3.20');
    expect(legs).toHaveTextContent('7.80');
    // No rule pick (a rule would drop the settlement marker): the field names the payout instead.
    expect(within(row).queryByRole('combobox', { name: 'Regel' })).toBeNull();
    expect(row.querySelector('[data-payout-words]')).toHaveTextContent('Auszahlung mit allen Teilen');
    expect(row.querySelector('[data-payout-fact="booked"]')).toHaveTextContent('Teile gebucht: 2');
    expect(row.querySelector('[data-payout-fact="clearing"]')).toHaveTextContent('Auf dem Verrechnungskonto: 1');
    expect(row.querySelector('[data-payout-fact="residual"]')).toBeNull();
  });

  it('Buchen sends the proposal\'s target exactly: every leg, the stated VAT and the settlement marker with the plan digest', async () => {
    const { transport, calls } = recording(canned([PAYOUT]));
    renderBank(transport);
    const row = await ready('bt_payout');
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const [sent] = writes(calls);
    expect(sent?.action).toBe('book_bank_line');
    expect(sent?.input.bankTxnId).toBe('bt_payout');
    expect(sent?.input.target).toEqual(PAYOUT_TARGET);
  });

  it('a plan the engine refused: Buchen disabled with the refusal on hover, nothing sent', async () => {
    const { transport, calls } = recording(canned([REFUSED]));
    renderBank(transport);
    const row = await ready('bt_refused');
    const buchen = within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' });
    expect(buchen).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(buchen);
    await waitFor(() => expect(document.body).toHaveTextContent('Die Teile erklären die Auszahlung nicht ganz'));
    await userEvent.click(buchen);
    await settle();
    expect(writes(calls)).toHaveLength(0);
  });

  it('payout_breakdown_changed: nothing booked, the inbox read again, the toast says the payout changed', async () => {
    const { transport, calls } = recording(
      canned([PAYOUT], { book_bank_line: { status: 409, body: { ok: false, error: 'payout_breakdown_changed', planSha256: 'f'.repeat(64) } } }),
    );
    renderBank(transport);
    const row = await ready('bt_payout');
    const before = calls.filter((c) => c.action === 'list_bank_inbox').length;
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'list_bank_inbox').length).toBeGreaterThan(before));
    await waitFor(() => expect(document.body).toHaveTextContent('Die Auszahlung von Zahlhaus Payments hat sich geändert'));
    expect(writes(calls)).toHaveLength(1);
  });
});

describe('D216 W3: the model carries the payout marker untouched', () => {
  it('a breakdown target read and sent again is the same object, the stated VAT and the marker included', () => {
    const draft = draftTargetOf(PAYOUT_TARGET);
    expect(draft).not.toBeNull();
    expect(bookTargetOf(draft as NonNullable<typeof draft>)).toEqual(PAYOUT_TARGET);
  });

  it('a marker missing any part is no marker, and no leg sends a stated VAT without one', () => {
    const { planSha256: _gone, ...partial } = PAYOUT_TARGET.settlement;
    const draft = draftTargetOf({ ...PAYOUT_TARGET, settlement: partial });
    const sent = bookTargetOf(draft as NonNullable<typeof draft>);
    expect(sent).not.toHaveProperty('settlement');
    expect((sent.legs as Record<string, unknown>[])[0]).not.toHaveProperty('taxAmountMinor');
  });

  it('another plan digest is another target (the row never takes a changed plan for the one it showed)', () => {
    const a = draftTargetOf(PAYOUT_TARGET);
    const b = draftTargetOf({ ...PAYOUT_TARGET, settlement: { ...PAYOUT_TARGET.settlement, planSha256: 'f'.repeat(64) } });
    expect(targetKey(a)).not.toBe(targetKey(b));
  });
});

describe('D216 W3/F4: a payout line booked another way says the events it leaves open', () => {
  const OTHER_WAY = line('bt_other', {
    amountMinor: 9_700,
    creditDebit: 'CRDT',
    counterparty: { name: 'Zahlhaus Anders', iban: null },
    proposal: { target: { kind: 'accounts', legs: [{ accountId: CLEARING, amountMinor: 9_700 }] }, certainty: 'learned', reasonCode: 'history', reasonParams: { accountId: CLEARING, count: 3 }, vatCode: null },
  });

  it('the booking answers payout_events_left_open: the toast names how many events stay open', async () => {
    const answer = ok({ state: 'booked', entryId: 'je_2', warnings: ['payout_events_left_open'], payoutEventsLeftOpen: [{ system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_ev_9', eventIds: ['ev_a', 'ev_b', 'ev_c'] }] });
    const { transport, calls } = recording(canned([OTHER_WAY], { book_bank_line: answer }));
    renderBank(transport);
    const row = await ready('bt_other');
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await waitFor(() => expect(document.body).toHaveTextContent('3 Ereignisse der Auszahlung bleiben offen'));
  });
});

describe('D216 W3 critic M1: no layout splits a payout out of its settlement marker', () => {
  const payoutCompose: Handler = (input) => {
    const target = (input.target ?? {}) as Record<string, unknown>;
    if (target.settlement === undefined) return COMPOSED;
    return ok({
      mode: 'expand',
      composed: true,
      stamped: false,
      lines: [],
      captions: [],
      verdict: { ok: true },
      booking: {
        entries: [
          { currency: 'CHF', lines: [{ account: BANK_LEDGER, debit: 9_700 }, { account: account('3200'), credit: 9_991, taxCode: 'UST81', taxAmount: 809 }, { account: account('6800'), debit: 320 }, { account: CLEARING, credit: 29 }] },
          { currency: 'CHF', lines: [{ account: account('6800'), debit: 140 }, { account: CLEARING, credit: 140 }] },
        ],
      },
    });
  };

  it('startSplit on a payout target starts from one empty position, never from the plan\'s legs', async () => {
    const { startSplit } = await import('./rowState');
    const { draftTargetOf: read } = await import('./model');
    const split = startSplit(PAYOUT as never, read(PAYOUT_TARGET));
    expect(split.legs).toHaveLength(1);
    expect(split.legs[0]).toMatchObject({ accountId: '', taxCode: '', amount: '97.00' });
  });

  for (const layout of ['fields', 'sheet'] as const) {
    it(`lines.layout = ${layout}: no Aufteilen, the legs read-only, Buchen sends the proposal's target exactly`, async () => {
      const { transport, calls } = recording(canned([PAYOUT], { compose_entry: payoutCompose }));
      renderBank(transport, { 'lines.layout': layout });
      await waitFor(() => expect(document.body).toHaveTextContent('Zahlhaus Payments'));
      fireEvent.click(document.querySelector('[data-line="bt_payout"]')?.querySelector('*') as HTMLElement);
      await settle();
      await settle();
      expect(document.body.textContent).toContain('Auszahlung mit allen Teilen');
      for (const b of document.querySelectorAll('button')) expect(b.textContent).not.toBe('Aufteilen');
      expect(document.querySelector('[aria-label="Aufteilen"]')).toBeNull();
      // Critic LOW: no rule icon on a payout in the panel either (a rule would drop the settlement marker).
      expect(document.querySelector('button[data-icon="rule"]')).toBeNull();
      const commit = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label') === 'Buchen' || (b.textContent ?? '').trim() === 'Buchen');
      expect(commit).toBeDefined();
      await userEvent.click(commit as HTMLButtonElement);
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      expect(writes(calls)[0]?.input.target).toEqual(PAYOUT_TARGET);
    });
  }
});

describe('D216 W3 critic LOW 3 and LOW 4: a stale payout and the earlier period', () => {
  it('LOW 3: the line is no longer this payout: nothing booked, the draft cleared, the inbox read again, the toast says why', async () => {
    const { transport, calls } = recording(canned([PAYOUT], { book_bank_line: { status: 409, body: { ok: false, error: 'payout_not_this_line' } } }));
    renderBank(transport);
    const row = await ready('bt_payout');
    const before = calls.filter((c) => c.action === 'list_bank_inbox').length;
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'list_bank_inbox').length).toBeGreaterThan(before));
    await waitFor(() => expect(document.body).toHaveTextContent('lässt sich so nicht mehr buchen'));
    expect(document.body).toHaveTextContent('Diese Bankzeile ist nicht diese Auszahlung.');
  });

  it('LOW 4: the open line shows the earlier MWST period\'s entry under its own heading, below the line\'s legs', async () => {
    const compose: Handler = (input) => {
      const target = (input.target ?? {}) as Record<string, unknown>;
      if (target.settlement === undefined) return COMPOSED;
      return ok({
        mode: 'expand',
        composed: true,
        stamped: false,
        lines: [],
        captions: [],
        verdict: { ok: true },
        booking: {
          entries: [
            { currency: 'CHF', lines: [{ account: BANK_LEDGER, debit: 9_700 }, { account: CLEARING, credit: 9_700 }] },
            { currency: 'CHF', date: '2026-09-30', lines: [{ account: account('6800'), debit: 140 }, { account: CLEARING, credit: 140 }] },
          ],
        },
      });
    };
    renderBank(recording(canned([PAYOUT], { compose_entry: compose })).transport);
    const row = await ready('bt_payout');
    fireEvent.click(within(row).getByText('Zahlhaus Payments'));
    await settle();
    const earlier = await waitFor(() => {
      const el = row.querySelector('[data-payout-entry="1"]');
      if (el === null) throw new Error('no earlier entry');
      return el as HTMLElement;
    });
    expect(earlier).toHaveTextContent('30.09.2026');
    expect(earlier).toHaveTextContent('1.40');
    expect(row.querySelector('[data-payout-entry="0"]')).toBeNull();
  });
});
