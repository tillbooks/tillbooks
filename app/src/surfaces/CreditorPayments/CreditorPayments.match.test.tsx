/**
 * D236 ek-use-pay-gate on the payment run: each bill shows its three-way-match state from
 * `list_payable.items[].matchGate`, and under `purchasing.match_pay_gate = hold` a bill with a variance reads
 * "Angehalten", says why on hover, and cannot be ticked (the engine refuses it with `match_variance_held`).
 * Synthetic data only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import CreditorPayments from './index';
import { dueBillIds, payableNow, type PayableItem } from './model';
import de from './messages.de-CH.json';

const ITEM = (over: Partial<PayableItem> = {}): PayableItem => ({
  billId: 'vbill_1',
  vendorId: 'contact_1',
  vendorName: 'Lieferant Beispiel GmbH',
  currency: 'CHF',
  amountMinor: 108100,
  dueDate: '2026-08-15',
  vendorReference: 'LG-0042',
  hasCreditorProfile: true,
  creditorIban: 'CH9300762011623852957',
  creditorIbanMasked: '•••• 5295',
  isQrIban: false,
  referenceKind: 'free_text',
  referenceValid: true,
  batchable: true,
  alreadyBatchedInto: null,
  ...over,
});

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });

function transportWith(items: PayableItem[]): Transport {
  return async (action) => {
    if (action === 'list_payable') return ok({ items, total: items.length });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [] });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
}

const caps = (held: readonly string[]): Capabilities => ({
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer', capabilities: [...held] },
  can: (capability) => held.includes(capability),
  refresh: () => undefined,
});

function mount(items: PayableItem[]) {
  return render(
    <MemoryRouter initialEntries={['/creditor-payments']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transportWith(items))}>
            <CapabilitiesContext.Provider value={caps([CAP.pay, CAP.post])}>
              <Routes>
                <Route path="/creditor-payments" element={<CreditorPayments />} />
              </Routes>
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  installMemoryStorage();
});

const P = de.pay;

describe('D236 ek-use-pay-gate on the payment run', () => {
  it('show: each bill names its match state; a bill without an order names none', async () => {
    mount([
      ITEM({ billId: 'vb_a', vendorName: 'Alpha Beispiel AG', matchGate: { mode: 'show', mark: 'variance', hold: false } }),
      ITEM({ billId: 'vb_b', vendorName: 'Beta Muster GmbH', matchGate: { mode: 'show', mark: 'matched', hold: false } }),
      ITEM({ billId: 'vb_c', vendorName: 'Gamma Test SA', matchGate: { mode: 'show', mark: 'none', hold: false } }),
    ]);
    const rowA = (await screen.findByText('Alpha Beispiel AG')).closest('tr') as HTMLElement;
    expect(within(rowA).getByText(P.match.mark.variance)).toBeInTheDocument();
    // Under `show` a variance is a mark, never a block.
    expect(within(rowA).getByRole('checkbox')).not.toBeDisabled();
    const rowB = screen.getByText('Beta Muster GmbH').closest('tr') as HTMLElement;
    expect(within(rowB).getByText(P.match.mark.matched)).toBeInTheDocument();
    const rowC = screen.getByText('Gamma Test SA').closest('tr') as HTMLElement;
    for (const word of Object.values(P.match.mark)) expect(within(rowC).queryByText(word)).toBeNull();
  });

  it('hold: a held bill reads Angehalten, explains why, and cannot be ticked', async () => {
    mount([ITEM({ matchGate: { mode: 'hold', mark: 'variance', hold: true } })]);
    const row = (await screen.findByText('Lieferant Beispiel GmbH')).closest('tr') as HTMLElement;
    expect(within(row).getByText(P.match.held)).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: new RegExp(P.match.heldWhy) })).toBeInTheDocument();
    expect(within(row).getByRole('checkbox')).toBeDisabled();
  });

  it('hold: the due suggestion never picks a held bill', () => {
    const held = ITEM({ billId: 'vb_h', matchGate: { mode: 'hold', mark: 'variance', hold: true } });
    const free = ITEM({ billId: 'vb_f' });
    expect(payableNow(held)).toBe(false);
    expect(dueBillIds([held, free], '2026-12-31')).toEqual(['vb_f']);
  });
});
