/**
 * J03, the Inventory -> Bewertung surface. The suite follows the Studio discipline: a transport
 * answers `whoami` and the reads, loading is asserted through rendered content rather than through a
 * spinner, and every string it looks for is read from the message fragment, never typed here.
 *
 * What it holds beyond "the page renders": the layer table appears only when there are layers, the
 * as-of picker really re-runs the pure read at the date the operator chose, the net-realisable-value
 * field reaches the engine as a per-item map (which is where an OR 960c write-down comes from), a
 * dated default change sends `effectiveFrom` (the field the period lock answers to), and the engine's
 * refusals arrive as readable copy instead of a generic failure.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import InventoryValuation from './index';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const ITEM = { id: 'it_1', name: 'Widget', trackStock: true };

const METHODS = ok({
  methods: [
    { method: 'weighted_average', enabled: true, requiresStandardCost: false, isDefault: false },
    { method: 'fifo', enabled: true, requiresStandardCost: false, isDefault: true },
    { method: 'standard_cost', enabled: false, requiresStandardCost: true, isDefault: false },
  ],
  defaultMethod: 'fifo',
  defaultSource: 'workspace',
  defaultEffectiveFrom: '2026-01-01',
});

const ROW = (over: Record<string, unknown> = {}) => ({
  itemId: 'it_1',
  itemName: 'Widget',
  method: 'fifo',
  methodSource: 'workspace',
  methodEffectiveFrom: '2026-01-01',
  qtyOnHand: 70,
  costedQty: 70,
  uncostedQty: 0,
  unitCostMinor: 1200,
  totalValueMinor: 84_000,
  layers: [{ sourceMovementId: 'mv_2', receiptDate: '2026-01-05', originalQty: 80, remainingQty: 70, unitCostMinor: 1200 }],
  lcmApplied: false,
  writeDownMinor: 0,
  varianceMinor: null,
  reason: null,
  warnings: [],
  missingCostMovementIds: [],
  valuationBasis: 'direct',
  ...over,
});

const baseCanned = (): Canned => ({
  whoami: ok({
    actor: 'studio',
    role: null,
    isMember: true,
    provisioned: true,
    memberId: 'm1',
    userId: 'u1',
    capabilities: ['read_master_data', 'manage_master_data'],
  }),
  list_items: ok({ items: [ITEM] }),
  inventory_valuation_methods: METHODS,
  inventory_valuation_method_history: ok({
    assignments: [
      {
        id: 'iv_1',
        scope: 'workspace',
        itemId: null,
        method: 'fifo',
        effectiveFrom: '2026-01-01',
        reason: 'Umstellung per Jahresbeginn',
        forceRevaluation: false,
        createdBy: 'studio',
      },
    ],
    total: 1,
  }),
  inventory_valuation_preview: ok({ asOf: null, items: [ROW()], totalValueMinor: 84_000, totalWriteDownMinor: 0 }),
});

function renderSurface(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/inventory-valuation') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[path]}>
            <InventoryValuation />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}


describe('critic-writedown-c, the field that records on leaving', () => {
  it('says so when what was typed is no amount', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    renderSurface(baseCanned(), asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    const field = screen.getByLabelText(de.invValuation.netRealisableValue);
    fireEvent.change(field, { target: { value: '9,00 Fr. pro m' } });
    fireEvent.blur(field);
    await waitFor(() => expect(field).toHaveValue(''));
    expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(0);
    expect(screen.queryByRole('alert') ?? document.querySelector('[aria-invalid="true"]')).not.toBeNull();
  });

  it('Enter and then leaving the field records once', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned = baseCanned();
    canned.inventory_writedown_set = () => ok({ writeDown: { id: 'wd_1' } });
    renderSurface(canned, asked);
    await userEvent.click(await screen.findByRole('button', { name: 'Widget' }));
    const field = screen.getByLabelText(de.invValuation.netRealisableValue);
    fireEvent.change(field, { target: { value: '9.00' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.blur(field);
    await waitFor(() => expect(asked.filter((a) => a.action === 'inventory_writedown_set')).toHaveLength(1));
  });
});
