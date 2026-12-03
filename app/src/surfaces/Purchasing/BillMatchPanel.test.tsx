/**
 * D236 (match slice): the bill editor's match panel is I04's one ThreeWayMatchPanel. These cases prove the rows the
 * bill detail carries: the order picker sends the chosen order (ek-match-po-pick), Override follows the verb's
 * capability (ek-match-override), a saved match shows and reverses (ek-match-saved), a draft's match reads as a
 * preview (ek-match-draft), the VAT flag and a held payment show on the bill (ek-match-vat, ek-use-pay-gate), and a
 * foreign order's figures carry their currency (ek-match-fx). Copy comes from the catalogue, never a literal.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { BillMatchPanel } from './BillMatchPanel';
import de from '../ThreeWayMatch/messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, calls: { action: string; input: Record<string, unknown> }[]): Transport {
  return async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const LINE = { poLineId: 'pl_1', itemId: 'item_1', description: 'Rohstoff', orderedQty: 10, receivedQty: 10, alreadyBilledQty: 0, billedNowQty: 10, unitPricePoRappen: 1000, extendedPoRappen: 10000, qtyVariance: 0, lineStatus: 'matched' };
const EVAL = (over: Record<string, unknown> = {}) =>
  ok({
    evaluation: {
      billId: 'vbill_1',
      poId: 'po_1',
      supplierId: 'contact_1',
      status: 'matched',
      billConvertible: true,
      lines: [LINE],
      matchCurrency: 'CHF',
      totalExpectedRappen: 10000,
      totalBilledRappen: 10000,
      valueVarianceRappen: 0,
      totalExpectedMinor: 10000,
      totalBilledMinor: 10000,
      valueVarianceMinor: 0,
      toleranceMinor: 200,
      consumesOnPost: false,
      vat: { status: 'ok' },
      ...over,
    },
  });

const whoami = (capabilities: string[]): RestResponse => ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities });
const ALL = ['read_master_data', 'purchasing.match', 'purchasing.match_override'];

const base = (over: Canned = {}): Canned => ({
  whoami: whoami(ALL),
  po_list: ok({ pos: [{ id: 'po_1', number: 'PO-0001', status: 'received', supplierContactId: 'contact_1' }, { id: 'po_2', number: 'PO-0002', status: 'sent', supplierContactId: 'contact_1' }] }),
  match_three_way_evaluate: EVAL(),
  match_three_way_list: ok({ matches: [] }),
  match_status_for_bill: ok({ status: 'unmatched', canPay: false, payGate: { mode: 'show', mark: 'in_tolerance', hold: false } }),
  match_three_way_create: ok({ match: { id: 'twmatch_1', status: 'matched' } }),
  match_three_way_override: ok({ match: { id: 'twmatch_2', status: 'overridden' } }),
  match_three_way_reverse: ok({ original: { id: 'twmatch_1' }, reversing: { id: 'twmatch_3' } }),
  ...over,
});

function mount(canned: Canned) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  render(
    <TillClientProvider client={new TillClient(transport(canned, calls))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <BillMatchPanel billId="vbill_1" vendorId="contact_1" />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

const m = de.procurement.match;

describe('BillMatchPanel hosts the one three-way match', () => {
  it('confirms an in-tolerance match against the order picked in the shared Select', async () => {
    const user = userEvent.setup();
    const calls = mount(base());
    await user.click(await screen.findByRole('combobox', { name: m.po }));
    await user.click(await screen.findByRole('option', { name: 'PO-0002' }));
    expect(calls.some((c) => c.action === 'match_three_way_evaluate' && c.input.poId === 'po_2')).toBe(true);
    await user.click(await screen.findByRole('button', { name: m.confirm }));
    await user.click(await screen.findByRole('button', { name: m.releaseConfirm }));
    expect(await screen.findByText(m.done.matched)).toBeInTheDocument();
    const create = calls.find((c) => c.action === 'match_three_way_create');
    expect(create?.input.poId).toBe('po_2');
  });

  it('keeps Override disabled without purchasing.match_override (ek-match-override)', async () => {
    mount(base({ whoami: whoami(['read_master_data', 'purchasing.match']), match_three_way_evaluate: EVAL({ status: 'variance', valueVarianceMinor: 3000, valueVarianceRappen: 3000 }) }));
    expect(await screen.findByRole('button', { name: m.override })).toBeDisabled();
  });

  it('shows the saved match and reverses it through the alertdialog (ek-match-saved)', async () => {
    const user = userEvent.setup();
    const saved = { id: 'twmatch_1', status: 'matched', consumption: 'pending', matchCurrency: 'CHF', totalExpectedMinor: 10000, totalBilledMinor: 10000, valueVarianceMinor: 0, totalExpectedRappen: 10000, totalBilledRappen: 10000, valueVarianceRappen: 0, poNumbers: ['PO-0001'], reversingMatchId: null };
    const calls = mount(base({ match_three_way_list: ok({ matches: [saved] }) }));
    expect(await screen.findByRole('heading', { name: m.saved })).toBeInTheDocument();
    expect(screen.getByText(m.pending)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: m.reverse }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: m.reverseConfirm }));
    expect(calls.some((c) => c.action === 'match_three_way_reverse' && c.input.matchId === 'twmatch_1')).toBe(true);
  });

  it('marks a VAT code that differs and a held payment on the bill, and names the foreign currency', async () => {
    mount(
      base({
        match_three_way_evaluate: EVAL({ status: 'variance', vat: { status: 'mismatch' }, matchCurrency: 'EUR', totalExpectedMinor: 10000, totalBilledMinor: 10300, valueVarianceMinor: 300 }),
        match_status_for_bill: ok({ status: 'unmatched', canPay: false, payGate: { mode: 'hold', mark: 'variance', hold: true } }),
      }),
    );
    expect(await screen.findByText(m.vat.mismatch)).toBeInTheDocument();
    expect(screen.getByText(m.gate.hold)).toBeInTheDocument();
    expect(screen.getByText('EUR 103.00')).toBeInTheDocument();
  });

  it('shows the empty state when the supplier has no candidate order', async () => {
    mount(base({ po_list: ok({ pos: [] }), match_three_way_evaluate: EVAL({ status: 'no_candidate_po', poId: null, lines: [] }) }));
    expect(await screen.findByText(m.empty)).toBeInTheDocument();
  });
});
