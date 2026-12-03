/**
 * The shared harness of the D237 round-2 Kreditoren suites: a canned transport that records every call,
 * the recorded list and chart, and the Bills surface in its providers. Every supplier name is invented.
 */
import { expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { PrefsProvider } from '../../lib/prefs';
import { seededPrefs } from '../Items/testPrefs';
import Bills from './index';

import listFixture from './list-vendor-bills.fixture.json';
import previewFixture from './vat-preview.fixture.json';
import accountsFixture from '../Accounts/list-accounts.fixture.json';

export type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);
export type Call = { action: string; input: Record<string, unknown> };

export const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });
export const reject = (body: { error: string } & Record<string, unknown>, status = 422): RestResponse => ({
  status,
  body: { ...body, ok: false },
});

export { listFixture };

export const BASE: Record<string, Handler> = {
  list_vendor_bills: ok(listFixture),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: ok({
    contacts: [
      { id: 'contact_2', name: 'Lieferant GmbH', partyRole: 'vendor', defaultCurrency: 'CHF' },
      { id: 'contact_3', name: 'Werkstoff AG', partyRole: 'vendor', defaultCurrency: 'CHF' },
    ],
  }),
  list_accounts: ok(accountsFixture),
  vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', label: 'Vorsteuer Material' }, { code: 'VST-I', kind: 'input', label: 'Vorsteuer Investitionen' }] }),
  list_cost_centers: ok({ costCenters: [] }),
  project_list: ok({ projects: [] }),
  list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', ledgerAccountId: 'acc_2', currency: 'CHF' }] }),
  get_company_profile: ok({ profile: { defaultPaymentTermsDays: null, baseCurrency: 'CHF' } }),
  vat_preview: ok(previewFixture),
  settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'never' } }),
  get_vendor_bill_history: ok({ events: [] }),
  suggest_vendor_bill_coding: ok({ suggestion: null, reason: 'no_posted_bill' }),
};

export function caps(actor: string): Capabilities {
  return {
    whoami: { actor, provisioned: true, isMember: true, memberId: 'm1', userId: actor, role: 'owner', capabilities: [] },
    can: () => true,
    refresh: () => undefined,
  };
}

export function renderBills(canned: Record<string, Handler>, route = '/bills', capabilities?: Capabilities, prefs?: Record<string, string>) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
  const tree = (
    <MemoryRouter initialEntries={[route]}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            {prefs === undefined ? (
              <Bills />
            ) : (
              <PrefsProvider store={seededPrefs(prefs)}>
                <Bills />
              </PrefsProvider>
            )}
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>
  );
  render(capabilities === undefined ? tree : <CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>);
  return calls;
}

export const writesOf = (calls: Call[], action: string) => calls.filter((c) => c.action === action).map((c) => c.input);

/** Open a bill's drawer by URL and wait until its pickers are read. */
export async function openBill(canned: Record<string, Handler>, billId: string, capabilities?: Capabilities) {
  const calls = renderBills(canned, `/bills?bill=${billId}`, capabilities);
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.querySelector('[aria-busy="true"]')).toBeNull());
  await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
  return { calls, dialog };
}

/** Pick an option of the shared Select named `label`, inside `scope`. */
export async function pick(scope: HTMLElement, label: string, option: string | RegExp) {
  await userEvent.click(within(scope).getByLabelText(label));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

/** A posted bill of the recording, with fields the D237 read adds. */
export function billWith(id: string, extra: Record<string, unknown>) {
  return { ...listFixture, bills: listFixture.bills.map((b) => (b.id === id ? { ...b, ...extra } : b)) };
}

/**
 * UI pass 25.11.2026 (area 7, layout A): a bill row opens BELOW itself, so its control is the row's chevron
 * ("Rechnung LG-2026-0093: Aufklappen"), not the row. These find a bill's row through that chevron.
 */
const BILL_CHEVRON = /^Rechnung (.+): (Aufklappen|Zuklappen)$/;
const chevronFor = (ref: string | RegExp) =>
  typeof ref === 'string' ? new RegExp(`^Rechnung ${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (Aufklappen|Zuklappen)$`) : ref;
const rowOf = (button: HTMLElement) => button.closest('tr') as HTMLElement;
export async function findBillRow(ref: string | RegExp): Promise<HTMLElement> {
  return rowOf(await screen.findByRole('button', { name: chevronFor(ref) }));
}
export function getBillRow(ref: string | RegExp): HTMLElement {
  return rowOf(screen.getByRole('button', { name: chevronFor(ref) }));
}
export function queryBillRow(ref: string | RegExp): HTMLElement | null {
  const button = screen.queryByRole('button', { name: chevronFor(ref) });
  return button === null ? null : rowOf(button);
}
export function getBillRows(): HTMLElement[] {
  return screen.getAllByRole('button', { name: BILL_CHEVRON }).map(rowOf);
}
export async function findBillRows(): Promise<HTMLElement[]> {
  return (await screen.findAllByRole('button', { name: BILL_CHEVRON })).map(rowOf);
}
/** The supplier reference a bill row stands for. */
export function billRowRef(row: HTMLElement): string {
  const name = row.querySelector('.data-table-expand-toggle')?.textContent ?? '';
  return /^Rechnung (.+): (Aufklappen|Zuklappen)$/.exec(name)?.[1] ?? '';
}
/** Open a bill row below itself and return its panel. */
export async function openBillRow(ref: string): Promise<HTMLElement> {
  const row = await findBillRow(ref);
  await userEvent.click(row.querySelector('.data-table-expand-toggle') as HTMLElement);
  return waitFor(() => {
    const panel = row.nextElementSibling?.querySelector<HTMLElement>('.bill-panel') ?? null;
    if (panel === null) throw new Error('the row did not open');
    return panel;
  });
}
