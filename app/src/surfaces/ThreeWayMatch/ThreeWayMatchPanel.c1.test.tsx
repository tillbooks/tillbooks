/**
 * D236 slice C1 on the one match panel: the charge on the bill (ek-match-charges) and the proposed order of a
 * captured bill (ek-match-capture). Each test asserts what the panel sends to the engine; the engine does the
 * comparison. Copy is read from the catalogue. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { ThreeWayMatchPanel } from './ThreeWayMatchPanel';
import de from './messages.de-CH.json';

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

const EVAL = (over: Record<string, unknown> = {}) => ({
  evaluation: {
    billId: 'vbill_1',
    poId: 'po_1',
    supplierId: 'contact_1',
    status: 'matched',
    billConvertible: true,
    lines: [],
    totalExpectedRappen: 100000,
    totalBilledRappen: 100000,
    valueVarianceRappen: 0,
    ...over,
  },
});

const base = (extra: Canned = {}): Canned => ({
  whoami: ok({ actor: 'studio', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['read_master_data', 'purchasing.match', 'purchasing.match_override'] }),
  match_three_way_evaluate: ok(EVAL()),
  match_three_way_list: ok({ matches: [] }),
  match_status_for_bill: ok({ status: 'unmatched', canPay: false, payGate: { mode: 'show', mark: 'none', hold: false } }),
  po_bill_links: ok({ links: [], proposal: null }),
  po_list: ok({ pos: [{ id: 'po_1', number: 'B-2026-0001', status: 'sent' }, { id: 'po_2', number: 'B-2026-0002', status: 'sent' }] }),
  match_three_way_create: ok({ match: { id: 'twmatch_1', status: 'matched' } }),
  settings_get: ok({ setting: { key: 'purchasing.bill_charges', value: 'variance' } }),
  ...extra,
});

function mount(canned: Canned, asked: Asked) {
  return render(
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <ThreeWayMatchPanel billId="vbill_1" vendorId="contact_1" />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const M = de.procurement.match;
const chargesSetting = (value: string) => ok({ setting: { key: 'purchasing.bill_charges', value } });

describe('D236 ek-match-charges', () => {
  it('variance (default): no charge field, nothing extra sent', async () => {
    const asked: Asked = [];
    mount(base(), asked);
    await screen.findByRole('button', { name: M.confirm });
    expect(screen.queryByLabelText(M.chargesInput)).toBeNull();
    expect(asked.filter((a) => a.action === 'match_three_way_evaluate').every((a) => !('chargesNetRappen' in a.input))).toBe(true);
  });

  it('split: the typed charge re-evaluates and travels with the confirm as chargesNetRappen', async () => {
    const asked: Asked = [];
    const user = userEvent.setup();
    mount(
      base({
        settings_get: chargesSetting('split'),
        match_three_way_evaluate: (input) => ok(EVAL(typeof input.chargesNetRappen === 'number' ? { chargesMinor: input.chargesNetRappen } : {})),
      }),
      asked,
    );
    const field = await screen.findByLabelText(M.chargesInput);
    await user.type(field, '45,50');
    await user.tab();
    await waitFor(() => expect(asked.some((a) => a.action === 'match_three_way_evaluate' && a.input.chargesNetRappen === 4550)).toBe(true));
    expect(await screen.findByText(M.charges)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: M.confirm }));
    await user.click(await screen.findByRole('button', { name: M.releaseConfirm }));
    await waitFor(() => expect(asked.some((a) => a.action === 'match_three_way_create')).toBe(true));
    expect(asked.find((a) => a.action === 'match_three_way_create')?.input.chargesNetRappen).toBe(4550);
  });

  it('landed_cost: the charge is named as proposed landed costs', async () => {
    const asked: Asked = [];
    const user = userEvent.setup();
    mount(
      base({
        settings_get: chargesSetting('landed_cost'),
        match_three_way_evaluate: (input) =>
          ok(EVAL(typeof input.chargesNetRappen === 'number' ? { chargesMinor: input.chargesNetRappen, landedCostProposal: { amountMinor: input.chargesNetRappen, currency: 'CHF' } } : {})),
      }),
      asked,
    );
    await user.type(await screen.findByLabelText(M.chargesInput), '20');
    await user.keyboard('{Enter}');
    expect(await screen.findByText(M.chargesLandedCost)).toBeInTheDocument();
  });

  it('a charge that is no number is refused in words and sends nothing', async () => {
    const asked: Asked = [];
    const user = userEvent.setup();
    mount(base({ settings_get: chargesSetting('split') }), asked);
    await user.type(await screen.findByLabelText(M.chargesInput), 'zwanzig');
    await user.tab();
    expect(await screen.findByText(M.chargesInvalid)).toBeInTheDocument();
    expect(asked.some((a) => a.action === 'match_three_way_evaluate' && 'chargesNetRappen' in a.input)).toBe(false);
  });
});

describe('D236 ek-match-capture', () => {
  it('the proposed order shows as a proposal; one click puts it into the evaluation, never a match', async () => {
    const asked: Asked = [];
    const user = userEvent.setup();
    mount(base({ po_bill_links: ok({ links: [], proposal: { poId: 'po_2', poNumber: 'B-2026-0002', basis: 'reference' } }) }), asked);
    const label = M.proposal.replace('{number}', 'B-2026-0002');
    expect(await screen.findByText(label)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: new RegExp(M.adoptProposal) }));
    await waitFor(() => expect(asked.some((a) => a.action === 'match_three_way_evaluate' && a.input.poId === 'po_2')).toBe(true));
    expect(asked.some((a) => a.action === 'match_three_way_create')).toBe(false);
    await waitFor(() => expect(screen.queryByText(label)).toBeNull());
  });

  it('no proposal: nothing is shown', async () => {
    const asked: Asked = [];
    mount(base(), asked);
    await screen.findByRole('button', { name: M.confirm });
    expect(screen.queryByRole('button', { name: new RegExp(M.adoptProposal) })).toBeNull();
    expect(asked.find((a) => a.action === 'po_bill_links')?.input.billId).toBe('vbill_1');
  });
});
