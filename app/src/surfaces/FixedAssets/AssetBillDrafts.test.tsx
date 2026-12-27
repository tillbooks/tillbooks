/**
 * D241 (area 11 Anlagen, an-acq-auto-draft, Studio half): the register's header icon "Aus Rechnungen übernehmen"
 * shows only while `assets.draft_from_bill` is on. It opens a sheet over the register with the bill lines on asset
 * accounts (`asset_bill_candidates`); "Als Entwürfe anlegen" calls `asset_drafts_from_bills` once, the outcome
 * names the drafts and, in words, each skipped line, and the register re-reads its list.
 *
 * The engine answers are mocked the way every surface test mocks its calls. Fixtures are synthetic.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { AssetRegister } from './AssetRegister';
import { parseBillCandidates, parseDraftsOutcome, skipReasonKey } from './AssetBillDrafts';
import de from './messages.de-CH.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const settings = (on: string[]) => (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: on.includes(String(input.key)) } });

/** The id of an account of the pinned `list_accounts` recording, by its number. */
const acc = (n: string): string => listAccountsFixture.accounts.find((a) => a.number === n)?.id ?? '';
const ACC_1520 = acc('1520');
const ACC_1530 = acc('1530');

const CANDIDATES = [
  { billId: 'vb_1', entryId: 'je_1', billDate: '2026-08-12', contactId: 'c_1', accountId: ACC_1520, accountNumber: '1520', openRappen: 380000 },
  { billId: 'vb_2', entryId: 'je_2', billDate: '2026-09-03', contactId: 'c_1', accountId: ACC_1530, accountNumber: '1530', openRappen: 2450000 },
];

const base = (over: Canned = {}): Canned => ({
  asset_list: ok({ assets: [], total: 0 }),
  asset_category_list: ok({ categories: [{ id: 'ac_1', code: 'BUERO', name: 'Büromaschinen' }] }),
  list_accounts: ok({ accounts: listAccountsFixture.accounts }),
  asset_location_list: ok({ locations: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_members: ok({ members: [] }),
  list_contacts: ok({ contacts: [{ id: 'c_1', name: 'Bürohaus Muster AG', partyRole: 'vendor' }] }),
  settings_get: settings(['assets.draft_from_bill']),
  forms_get: ok({ form: { groups: [] } }),
  ...over,
});

function mount(canned: Canned, asked: Asked) {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={['/assets']}>
            <AssetRegister />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('D241 an-acq-auto-draft: drafts from bill lines', () => {
  it('the header icon stays away while assets.draft_from_bill is off, and nothing is read', async () => {
    const asked: Asked = [];
    mount(base({ settings_get: settings([]) }), asked);
    await screen.findByText(de.assets.register.empty.title);
    expect(screen.queryByRole('button', { name: de.assets.billDrafts.open })).toBeNull();
    expect(asked.some((a) => a.action === 'asset_bill_candidates')).toBe(false);
  });

  it('lists the open lines with supplier and account, drafts them in one call, says what was skipped, and re-reads the register', async () => {
    const asked: Asked = [];
    let drafted = false;
    mount(
      base({
        asset_bill_candidates: () => ok({ candidates: drafted ? [] : CANDIDATES, total: drafted ? 0 : 2 }),
        asset_drafts_from_bills: () => {
          drafted = true;
          return ok({ drafts: [{ id: 'as_9' }], skipped: [{ billId: 'vb_2', accountId: ACC_1530, reason: 'no_active_category' }] });
        },
      }),
      asked,
    );
    const user = userEvent.setup();
    await waitFor(() => expect(asked.some((a) => a.action === 'settings_get' && a.input.key === 'assets.draft_from_bill')).toBe(true));
    await user.click(await screen.findByRole('button', { name: de.assets.page.more }));
    await user.click(await screen.findByRole('menuitem', { name: de.assets.billDrafts.open }));
    const sheet = await screen.findByRole('dialog');
    expect(await within(sheet).findByText('1520 Informatik- und Kommunikationsanlagen')).toBeInTheDocument();
    expect(within(sheet).getAllByText('Bürohaus Muster AG')).toHaveLength(2);
    expect(within(sheet).getByText("CHF 24'500.00")).toBeInTheDocument();
    const listReads = asked.filter((a) => a.action === 'asset_list').length;
    await user.click(within(sheet).getByRole('button', { name: de.assets.billDrafts.create }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_drafts_from_bills')).toHaveLength(1));
    expect(typeof asked.find((a) => a.action === 'asset_drafts_from_bills')?.input.idempotencyKey).toBe('string');
    expect(await within(sheet).findByText('Angelegte Entwürfe: 1')).toBeInTheDocument();
    const skipped = within(sheet).getByRole('list', { name: de.assets.billDrafts.skipped });
    expect(skipped).toHaveTextContent('Keine aktive Kategorie führt 1530 Fahrzeuge als Anlagekonto.');
    expect(skipped.textContent).not.toContain('no_active_category');
    await waitFor(() => expect(asked.filter((a) => a.action === 'asset_list').length).toBeGreaterThan(listReads));
    expect(await within(sheet).findByText(de.assets.billDrafts.empty.title)).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: de.assets.billDrafts.create })).toBeDisabled();
  });
});

describe('D241 an-acq-auto-draft (pure)', () => {
  it('reads the candidates and the outcome, unknown skip reasons get the neutral sentence', () => {
    expect(parseBillCandidates({ candidates: [...CANDIDATES, { nope: true }] })).toHaveLength(2);
    expect(parseBillCandidates({})).toEqual([]);
    expect(parseDraftsOutcome({ drafts: [{}, {}], skipped: [{ billId: 'b', accountId: 'a', reason: 'duplicate_number' }] })).toEqual({
      drafted: 2,
      skipped: [{ billId: 'b', accountId: 'a', reason: 'duplicate_number' }],
    });
    expect(skipReasonKey('no_active_category')).toBe('assets.billDrafts.skip.no_active_category');
    expect(skipReasonKey('duplicate_number')).toBe('assets.billDrafts.skip.other');
  });
});
