/**
 * D216 (`bank.proposal_precedence`, the engine's workspace setting, default `show_both`): a Buchungsregel proposes
 * a line and the agent's Vorschlag books it otherwise. Under `show_both` the open line names both: the rule in the
 * rule field, the agent's at the head of the legs. What Buchen books does NOT change: the line's current target
 * (the agent's draft, approved as drafted). `rule_first` and `agent_first` show the leading one alone, as before.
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

const RULED = line('bt_ruled', {
  attention: 'learned',
  counterparty: { name: 'Wolkenhaus Hosting AG', iban: null },
  remittance: { text: 'Hosting November', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  standardId: 'std_cloud',
  ruleIds: ['std_cloud'],
  proposal: {
    target: { kind: 'accounts', legs: [{ accountId: account('6570'), amountMinor: 4_210, taxCode: 'VST-I' }] },
    certainty: 'learned',
    reasonCode: 'standard',
    reasonParams: { standardId: 'std_cloud' },
    vatCode: 'VST-I',
  },
});
const AGENT = {
  actionId: 'act_9',
  status: 'pending',
  actor: 'till-cli',
  actionTool: 'book_bank_line',
  dialCapability: 'post',
  createdAt: '2026-11-15T09:00:00Z',
  payload: { workspaceId: 'ws_test', bankTxnId: 'bt_ruled', target: { kind: 'accounts', legs: [{ accountId: account('6500'), amountMinor: 4_210, taxCode: 'VST-I' }] } },
};
const precedenceIs = (value: string): Canned => ({
  settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'bank.proposal_precedence' ? value : undefined } }),
});
const world = (extra: Canned = {}) => canned([RULED], { list_bank_standards: ok({ standards: [RULE] }), list_drafted_actions: ok({ actions: [AGENT] }), approve_drafted_action: ok({ actionId: 'act_9', status: 'executed', result: { ok: true, state: 'booked' } }), ...extra });
const decisions = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => ['book_bank_line', 'approve_drafted_action', 'ignore_bank_line'].includes(c.action));
async function openRuled() {
  const row = await ready('bt_ruled');
  await settle();
  // The party opens the line (the counterparty's name may stand in the rule's name too).
  fireEvent.click(row.querySelector('.bz-row .bz-party') as HTMLElement);
  await settle();
  return row;
}

describe('D216 bank.proposal_precedence: a rule and the agent disagree', () => {
  it('show_both (the default): Buchen books the agent\'s draft, so the rule is the OTHER proposal, named unselected at the head of the legs', async () => {
    renderBank(recording(world()).transport);
    const row = await openRuled();
    const legs = await waitFor(() => within(row).getByRole('table', { name: 'Soll und Haben' }));
    const alt = await waitFor(() => {
      const el = legs.querySelector('[data-alt]');
      if (el === null) throw new Error('no second proposal');
      return el as HTMLElement;
    });
    // Critic LOW 2: the rule field never shows the rule selected while Buchen books the agent's draft.
    expect(alt.querySelector('[data-alt-source="rule"]')).toHaveTextContent('Wolkenhaus');
    expect(within(row).getByRole('combobox', { name: 'Regel' })).not.toHaveTextContent('Wolkenhaus');
    // The legs are what Buchen books: the agent's 6500.
    expect(legs).toHaveTextContent('6500');
  });

  it('show_both, the person picks the rule: Buchen books the rule, so the agent\'s 6500 is the other proposal', async () => {
    const { transport, calls } = recording(world());
    renderBank(transport);
    const row = await openRuled();
    fireEvent.click(within(row).getByRole('combobox', { name: 'Regel' }));
    const option = await waitFor(() => {
      const o = document.querySelector<HTMLElement>('[role="option"][data-value="rule:std_cloud"]');
      if (o === null) throw new Error('no rule option');
      return o;
    });
    fireEvent.click(option);
    await settle();
    const alt = await waitFor(() => {
      const el = row.querySelector('[data-alt-source="agent"]');
      if (el === null) throw new Error('no agent line');
      return el as HTMLElement;
    });
    expect(alt).toHaveTextContent('6500');
    // The rule field now shows the picked rule (named by its own name, `bank.rule_name = label_first`).
    expect(within(row).getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Wolkenhaus');
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(decisions(calls)).toHaveLength(1));
    // The person's own booking by the rule: book_bank_line (never the agent's approval), to the rule's 6570.
    expect(decisions(calls)[0]?.action).toBe('book_bank_line');
    expect(JSON.stringify(decisions(calls)[0]?.input.target)).toMatch(new RegExp(`std_cloud|${account('6570')}`));
  });

  it('show_both changes nothing Buchen sends: the agent\'s draft is approved as drafted', async () => {
    const { transport, calls } = recording(world());
    renderBank(transport);
    const row = await openRuled();
    await waitFor(() => expect(row.querySelector('[data-alt]')).not.toBeNull());
    await userEvent.click(within(row.querySelector('.bz-row') as HTMLElement).getByRole('button', { name: 'Vorschlag freigeben' }));
    await waitFor(() => expect(decisions(calls)).toHaveLength(1));
    expect(decisions(calls)[0]).toEqual({ action: 'approve_drafted_action', input: { workspaceId: 'ws_test', actionId: 'act_9' } });
  });

  it('rule_first: the leading proposal alone, no second line', async () => {
    renderBank(recording(world(precedenceIs('rule_first'))).transport);
    const row = await openRuled();
    await waitFor(() => within(row).getByRole('table', { name: 'Soll und Haben' }));
    await settle();
    expect(row.querySelector('[data-alt]')).toBeNull();
  });

  it('the rule and the agent agree: no second line', async () => {
    const same = { ...AGENT, payload: { ...AGENT.payload, target: RULED.proposal.target } };
    renderBank(recording(world({ list_drafted_actions: ok({ actions: [same] }) })).transport);
    const row = await openRuled();
    await waitFor(() => within(row).getByRole('table', { name: 'Soll und Haben' }));
    await settle();
    expect(row.querySelector('[data-alt]')).toBeNull();
  });
});
