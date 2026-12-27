/**
 * I01, the Einkauf -> Bestellversionen surface. The suite follows the Studio discipline: copy is read
 * from the message fragment (never typed here), loading is asserted through the list catalogue, and the
 * amend flow asserts the exact OP14 verbs fire with a fresh idempotency key.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import PurchaseVersions from './index';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PO = (over: Record<string, unknown> = {}) => ({ id: 'po_1', number: 'PO-0001', status: 'sent', currency: 'CHF', totalRappen: 60000, ...over });
const LINE = (over: Record<string, unknown> = {}) => ({ id: 'pl_1', description: 'Rohstoff', qty: 6, unitPriceRappen: 10000, receivedQty: 0, openQty: 6, ...over });
const VERSION = (over: Record<string, unknown> = {}) => ({ id: 'ver_1', versionNumber: 1, status: 'active', reason: null, totalRappen: 60000, currency: 'CHF', ...over });

const baseCanned = (): Canned => ({
  po_list: ok({ pos: [PO()] }),
  po_get: ok({ po: PO(), lines: [LINE()], receipts: [], matches: [] }),
  po_version_list: ok({ poId: 'po_1', versions: [VERSION()] }),
});

function tree(canned: Canned, workspaceId: string | null, asked?: Array<{ action: string; input: Record<string, unknown> }>) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <PurchaseVersions />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderSurface = (canned: Canned, workspaceId: string | null = 'ws_test', asked?: Array<{ action: string; input: Record<string, unknown> }>) =>
  render(tree(canned, workspaceId, asked));

describe('PurchaseVersions, the list', () => {
  it('renders a purchase-order row with its number, status and total', async () => {
    renderSurface(baseCanned());
    expect(await screen.findByText('PO-0001')).toBeInTheDocument();
    expect(screen.getByText(de.poVersions.status.sent)).toBeInTheDocument();
    // One currency in every row stands once, in the head (`tables.currency_place`).
    expect(screen.getByRole('columnheader', { name: /CHF/ })).toBeInTheDocument();
    expect(screen.getByText('600.00')).toBeInTheDocument();
  });

  // rt-f3 (K-71), the material misstatement. The golden PO-0001 is a EUR order (total 900000 minor).
  // The old bespoke `chf()` hardcoded "CHF" and ignored the row's `currency`, so it printed
  // "CHF 9000.00" (wrong currency, ungrouped). Through `formatMoney(minor, currency)` it must read the
  // row's own currency AND group de-CH: "EUR 9'000.00". This test fails on develop and passes after.
  it('renders a EUR purchase order in EUR with de-CH grouping, never hardcoded CHF (rt-f3)', async () => {
    const eurPo = PO({ number: 'PO-0001', currency: 'EUR', totalRappen: 900000 });
    renderSurface({
      ...baseCanned(),
      po_list: ok({ pos: [eurPo] }),
      po_get: ok({ po: eurPo, lines: [LINE()], receipts: [], matches: [] }),
      po_version_list: ok({ poId: 'po_1', versions: [VERSION({ currency: 'EUR', totalRappen: 900000 })] }),
    });
    expect(await screen.findByText('PO-0001')).toBeInTheDocument();
    // The correct rendering: the row's own currency, grouped once by the shared formatter.
    expect(screen.getByRole('columnheader', { name: /EUR/ })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /CHF/ })).not.toBeInTheDocument();
    expect(screen.getByText("9'000.00")).toBeInTheDocument();
    // The exact defect strings must be absent: neither the hardcoded-CHF nor the ungrouped form.
    expect(screen.queryByText('CHF 9000.00')).not.toBeInTheDocument();
    expect(screen.queryByText('CHF 9,000.00')).not.toBeInTheDocument();
    expect(screen.queryByText('EUR 9000.00')).not.toBeInTheDocument();
  });

  it('sorts by the total', async () => {
    renderSurface({ ...baseCanned(), po_list: ok({ pos: [PO({ id: 'po_1', number: 'PO-0001', totalRappen: 90000 }), PO({ id: 'po_2', number: 'PO-0002', totalRappen: 1000 })] }) });
    await screen.findByText('PO-0001');
    const order = () => screen.getAllByRole('rowheader').map((c) => c.textContent);
    expect(order()).toEqual(['PO-0001', 'PO-0002']);
    await userEvent.setup().click(within(screen.getByRole('columnheader', { name: /Total/ })).getAllByRole('button')[0]!);
    await waitFor(() => expect(order()).toEqual(['PO-0002', 'PO-0001']));
  });

  it('shows the empty state when there are no purchase orders', async () => {
    renderSurface({ ...baseCanned(), po_list: ok({ pos: [] }) });
    expect(await screen.findByText(de.poVersions.empty.title)).toBeInTheDocument();
  });

  it('surfaces a transport failure with a retry', async () => {
    renderSurface({ ...baseCanned(), po_list: reject('boom', {}, 500) });
    expect(await screen.findByText(de.poVersions.error.transport)).toBeInTheDocument();
  });

  it('shows the permission-denied state when the list is forbidden', async () => {
    renderSurface({ ...baseCanned(), po_list: reject('permission_denied', {}, 403) });
    const panel = await screen.findByRole('note');
    expect(panel).toHaveTextContent(de.poVersions.title);
  });
});

describe('PurchaseVersions, the version timeline', () => {
  it('opens a PO and shows its version-1 timeline', async () => {
    renderSurface(baseCanned());
    await userEvent.setup().click(await screen.findByText('PO-0001'));
    expect(await screen.findByText(de.poVersions.versions.title)).toBeInTheDocument();
    expect(screen.getByText(de.poVersions.vstatus.active)).toBeInTheDocument();
  });
});

describe('PurchaseVersions, ek-amd-fx', () => {
  it('D354: an amendment moves a line to another place and says nothing about the one that stays', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      po_get: ok({ po: PO(), lines: [LINE({ locationId: 'loc_1' }), LINE({ id: 'pl_2', description: 'Draht' })], receipts: [], matches: [] }),
      po_version_list: ok({ poId: 'po_1', versions: [VERSION()] }),
      settings_get: ok({ setting: { value: true } }),
      stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Hauptlager', archived: false }, { id: 'loc_2', name: 'Rampe Ost', archived: false }] }),
      po_amendment_start: ok({ amendment: { id: 'amd_1', status: 'draft' } }),
      po_amendment_update_lines: ok({ amendment: { id: 'amd_1' }, changeCount: 1 }),
      po_amendment_preview: ok({ amendmentId: 'amd_1', poId: 'po_1', fxRate: null, impact: { lines: [], committedValueDeltaRappen: 0, violations: [], applicable: true } }),
    };
    const user = userEvent.setup();
    renderSurface(canned, 'ws_test', asked);
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.amend));
    const place = await screen.findByLabelText(`${de.poVersions.amend.place} 2`);
    expect(place).toHaveTextContent(de.poVersions.amend.placeOfOrder);
    await user.click(place);
    await user.click(await screen.findByRole('option', { name: 'Rampe Ost' }));
    await user.click(screen.getByText(de.poVersions.action.preview));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_update_lines')).toBe(true));
    const changes = asked.find((a) => a.action === 'po_amendment_update_lines')?.input.changes as Array<Record<string, unknown>>;
    expect(changes.map((c) => c.locationId)).toEqual([undefined, 'loc_2']);
  });

  it('shows the rate a foreign-currency amendment uses', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      po_amendment_start: ok({ amendment: { id: 'amd_1', status: 'draft' } }),
      po_amendment_update_lines: ok({ amendment: { id: 'amd_1' }, changeCount: 1 }),
      po_amendment_preview: ok({
        amendmentId: 'amd_1',
        poId: 'po_1',
        fxRate: '0.9412',
        impact: { lines: [], committedValueDeltaRappen: 30000, violations: [], applicable: true },
      }),
    };
    const user = userEvent.setup();
    renderSurface(canned, 'ws_test', asked);
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.amend));
    const qty = await screen.findByLabelText(`${de.poVersions.amend.qty} 1`);
    await user.clear(qty);
    await user.type(qty, '9');
    await user.click(screen.getByText(de.poVersions.action.preview));
    expect((await screen.findByTestId('pov-fx-rate')).textContent).toContain('0.9412');
  });
});

describe('PurchaseVersions, the amend flow', () => {
  it('starts an amendment, previews the impact, and applies with the right OP14 verbs', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const canned: Canned = {
      ...baseCanned(),
      po_amendment_start: ok({ amendment: { id: 'amd_1', status: 'draft' } }),
      po_amendment_update_lines: ok({ amendment: { id: 'amd_1' }, changeCount: 1 }),
      po_amendment_preview: ok({
        amendmentId: 'amd_1',
        poId: 'po_1',
        impact: { lines: [{ poLineId: 'pl_1', op: 'change', beforeQty: 6, afterQty: 9, beforeUnitPriceRappen: 10000, afterUnitPriceRappen: 10000, violation: null }], committedValueDeltaRappen: 30000, violations: [], applicable: true },
      }),
      po_amendment_apply: ok({ amendment: { id: 'amd_1', status: 'applied' }, newVersion: { id: 'ver_2', versionNumber: 2, status: 'active' }, transmitted: false }),
    };
    const user = userEvent.setup();
    renderSurface(canned, 'ws_test', asked);
    await user.click(await screen.findByText('PO-0001'));

    await user.click(await screen.findByText(de.poVersions.action.amend));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_start')).toBe(true));

    const qty = await screen.findByLabelText(`${de.poVersions.amend.qty} 1`);
    await user.clear(qty);
    await user.type(qty, '9');
    await user.click(screen.getByText(de.poVersions.action.preview));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_preview')).toBe(true));

    // The committed-value delta is shown from the preview.
    expect(await screen.findByText('+CHF 300.00')).toBeInTheDocument();
    // ek-amd-fx: a base-currency order states no rate.
    expect(screen.queryByTestId('pov-fx-rate')).not.toBeInTheDocument();

    // Apply is enabled once the preview says applicable.
    await user.click(screen.getByText(de.poVersions.action.apply));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_apply')).toBe(true));

    const upd = asked.find((a) => a.action === 'po_amendment_update_lines');
    const changes = upd?.input.changes as Array<Record<string, unknown>>;
    expect(changes[0].op).toBe('change');
    expect(changes[0].qtyMilli).toBe(9000);
    expect(asked.find((a) => a.action === 'po_amendment_apply')?.input.idempotencyKey).toBeTypeOf('string');
  });

  it('keeps apply disabled and shows the violation when the impact is not applicable', async () => {
    const canned: Canned = {
      ...baseCanned(),
      po_get: ok({ po: PO(), lines: [LINE({ receivedQty: 4, openQty: 2 })], receipts: [], matches: [] }),
      po_amendment_start: ok({ amendment: { id: 'amd_2', status: 'draft' } }),
      po_amendment_update_lines: ok({ amendment: { id: 'amd_2' }, changeCount: 1 }),
      po_amendment_preview: ok({
        amendmentId: 'amd_2',
        poId: 'po_1',
        impact: { lines: [{ poLineId: 'pl_1', op: 'change', beforeQty: 6, afterQty: 3, beforeUnitPriceRappen: 10000, afterUnitPriceRappen: 10000, violation: 'qty_below_received' }], committedValueDeltaRappen: -30000, violations: [{ code: 'qty_below_received', poLineId: 'pl_1' }], applicable: false },
      }),
    };
    const user = userEvent.setup();
    renderSurface(canned);
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.amend));
    const qty = await screen.findByLabelText(`${de.poVersions.amend.qty} 1`);
    await user.clear(qty);
    await user.type(qty, '3');
    await user.click(screen.getByText(de.poVersions.action.preview));
    expect(await screen.findByText(de.poVersions.violation.qty_below_received)).toBeInTheDocument();
    expect(screen.getByText(de.poVersions.action.apply)).toBeDisabled();
  });
});

describe('PurchaseVersions, D236 (ek-amd-stuck, ek-amd-lines, ek-amd-reason, ek-amd-reject)', () => {
  const PREVIEW = ok({
    amendmentId: 'amd_9',
    poId: 'po_1',
    impact: { lines: [{ poLineId: 'pl_1', op: 'change', beforeQty: 6, afterQty: 8, beforeUnitPriceRappen: 10000, afterUnitPriceRappen: 10000, violation: null }], committedValueDeltaRappen: 20000, violations: [], applicable: true },
  });

  it('finds an open amendment again when the order is opened, with its reason and its values', async () => {
    const user = userEvent.setup();
    renderSurface({
      ...baseCanned(),
      po_amendment_list: ok({ poId: 'po_1', openAmendmentId: 'amd_9', amendments: [{ id: 'amd_9', status: 'draft', reason: 'Termin verschoben' }] }),
      po_amendment_preview: PREVIEW,
    });
    await user.click(await screen.findByText('PO-0001'));
    expect(await screen.findByDisplayValue('Termin verschoben')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('8')).toBeInTheDocument();
    expect(screen.queryByText(de.poVersions.action.amend)).not.toBeInTheDocument();
  });

  it('adds a free-text line and sends the reason with submit', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const user = userEvent.setup();
    renderSurface(
      {
        ...baseCanned(),
        po_amendment_start: ok({ amendment: { id: 'amd_1', status: 'draft' } }),
        po_amendment_update_lines: ok({ amendment: { id: 'amd_1' }, changeCount: 2 }),
        po_amendment_preview: PREVIEW,
        po_amendment_submit: ok({ amendment: { id: 'amd_1', status: 'pending_approval' } }),
      },
      'ws_test',
      asked,
    );
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.amend));
    await user.type(await screen.findByLabelText(de.poVersions.amend.reason), 'Fracht dazu');
    await user.click(screen.getByRole('button', { name: 'Hinzufügen' }));
    await user.type(await screen.findByLabelText(de.poVersions.d236.text + ' 2'), 'Fracht');
    await user.type(screen.getByLabelText(de.poVersions.amend.unitPrice + ' 2'), '45,50');
    await user.click(screen.getByText(de.poVersions.action.preview));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_preview')).toBe(true));
    const changes = asked.find((a) => a.action === 'po_amendment_update_lines')?.input.changes as Array<Record<string, unknown>>;
    expect(changes[1]).toEqual({ op: 'add', description: 'Fracht', qtyMilli: 1000, unitPriceMicro: 45_500_000 });
    await user.click(screen.getByText(de.poVersions.action.submit));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_submit')).toBe(true));
    expect(asked.find((a) => a.action === 'po_amendment_submit')?.input.reason).toBe('Fracht dazu');
    // A submitted change is rejected or applied by the approver.
    expect(await screen.findByText(de.poVersions.d236.reject)).toBeInTheDocument();
  });

  it('a line changed after the preview closes «Einreichen» and «Übernehmen» until it is asked again', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const user = userEvent.setup();
    renderSurface(
      {
        ...baseCanned(),
        po_amendment_list: ok({ poId: 'po_1', openAmendmentId: 'amd_9', amendments: [{ id: 'amd_9', status: 'draft', reason: '' }] }),
        po_amendment_update_lines: ok({ amendment: { id: 'amd_9' }, changeCount: 1 }),
        po_amendment_preview: PREVIEW,
        po_amendment_submit: ok({ amendment: { id: 'amd_9', status: 'pending_approval' } }),
      },
      'ws_test',
      asked,
    );
    await user.click(await screen.findByText('PO-0001'));
    const qty = await screen.findByLabelText(`${de.poVersions.amend.qty} 1`);
    await waitFor(() => expect(screen.getByText(de.poVersions.action.submit)).toBeEnabled());
    await user.clear(qty);
    await user.type(qty, '77');
    expect(screen.getByText(de.poVersions.action.submit)).toBeDisabled();
    expect(screen.getByText(de.poVersions.action.apply)).toBeDisabled();
    await user.click(screen.getByText(de.poVersions.action.preview));
    await waitFor(() => expect(screen.getByText(de.poVersions.action.submit)).toBeEnabled());
    expect((asked.find((a) => a.action === 'po_amendment_update_lines')?.input.changes as Array<Record<string, unknown>>)[0].qtyMilli).toBe(77_000);
    await user.click(screen.getByText(de.poVersions.action.submit));
    // Submitted, its lines are the approver's to read: nothing typed there would be applied.
    expect(await screen.findByText(de.poVersions.d236.reject)).toBeInTheDocument();
    expect(qty).toBeDisabled();
  });

  it('nor does a preview that answers late open them for a line changed meanwhile', async () => {
    let answer: (() => void) | undefined;
    const user = userEvent.setup();
    renderSurface({
      ...baseCanned(),
      po_amendment_start: ok({ amendment: { id: 'amd_1', status: 'draft' } }),
      po_amendment_update_lines: (() => new Promise((done) => { answer = () => done(ok({ amendment: { id: 'amd_1' }, changeCount: 1 })); })) as never,
      po_amendment_preview: PREVIEW,
    });
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.amend));
    await user.click(await screen.findByText(de.poVersions.action.preview));
    await user.type(screen.getByLabelText(`${de.poVersions.amend.qty} 1`), '7');
    await act(async () => { answer!(); await new Promise((done) => setTimeout(done, 5)); });
    expect(screen.getByText(de.poVersions.action.submit)).toBeDisabled();
  });

  it('a line cannot be changed while «Einreichen» is on its way: what is shown is what was submitted', async () => {
    let answer: (() => void) | undefined;
    const user = userEvent.setup();
    renderSurface({
      ...baseCanned(),
      po_amendment_list: ok({ poId: 'po_1', openAmendmentId: 'amd_9', amendments: [{ id: 'amd_9', status: 'draft', reason: '' }] }),
      po_amendment_preview: PREVIEW,
      po_amendment_submit: (() => new Promise((done) => { answer = () => done(ok({ amendment: { id: 'amd_9', status: 'pending_approval' } })); })) as never,
    });
    await user.click(await screen.findByText('PO-0001'));
    const qty = await screen.findByLabelText(`${de.poVersions.amend.qty} 1`);
    await user.click(screen.getByText(de.poVersions.action.submit));
    await user.type(qty, '7');
    expect(qty).toHaveValue('8');
    expect(screen.getByText(de.poVersions.action.apply)).toBeDisabled();
    await act(async () => { answer!(); await new Promise((done) => setTimeout(done, 5)); });
    expect(qty).toHaveValue('8');
    expect(screen.getByText(de.poVersions.action.apply)).toBeEnabled();
  });

  const STORED = (status: string): Canned => ({
    ...baseCanned(),
    po_get: ok({ po: PO(), lines: [LINE({ locationId: 'loc_1', taxCode: 'VST81' }), LINE({ id: 'pl_2', description: 'Draht', taxCode: 'VST81' })], receipts: [], matches: [] }),
    settings_get: ok({ setting: { value: true } }),
    stock_on_hand: ok({ locations: [{ id: 'loc_1', name: 'Hauptlager', archived: false }, { id: 'loc_2', name: 'Rampe Ost', archived: false }] }),
    po_amendment_list: ok({ poId: 'po_1', openAmendmentId: 'amd_9', amendments: [{ id: 'amd_9', status, reason: '' }] }),
    po_amendment_update_lines: ok({ amendment: { id: 'amd_9' }, changeCount: 3 }),
    po_amendment_preview: ok({
      amendmentId: 'amd_9',
      poId: 'po_1',
      impact: {
        lines: [
          { poLineId: 'pl_1', op: 'change', beforeQty: 6, afterQty: 6, beforeUnitPriceRappen: 10000, afterUnitPriceRappen: 5, afterUnitPriceMicro: 46_500, beforeTaxCode: 'VST81', afterTaxCode: 'none', afterDescription: 'Rohstoff fein', place: { from: 'loc_1', to: 'loc_2' }, violation: null },
          { poLineId: 'pl_2', op: 'change', beforeQty: 6, afterQty: 6, beforeUnitPriceRappen: 10000, afterUnitPriceRappen: 10000, afterUnitPriceMicro: 100_000_000, beforeTaxCode: 'VST81', afterTaxCode: 'VST81', afterDescription: 'Draht', violation: null },
          { poLineId: null, op: 'add', itemId: 'item_7', beforeQty: null, afterQty: 2, beforeUnitPriceRappen: null, afterUnitPriceRappen: 1, afterUnitPriceMicro: 12_500, beforeTaxCode: null, afterTaxCode: 'ALT25', afterDescription: 'Dichtung', violation: null },
        ],
        committedValueDeltaRappen: 0, violations: [], applicable: true,
      },
    }),
  });

  it('a change opened again shows the price, the VAT code, the place and the text that are stored', async () => {
    const user = userEvent.setup();
    renderSurface(STORED('pending_approval'));
    await user.click(await screen.findByText('PO-0001'));
    expect(await screen.findByLabelText(`${de.poVersions.amend.unitPrice} 1`)).toHaveValue('0.0465');
    expect(screen.getByLabelText(`${de.poVersions.d236.taxCode} 1`)).toHaveTextContent(de.poVersions.d236.noVat);
    expect(screen.getByLabelText(`${de.poVersions.d236.taxCode} 2`)).toHaveTextContent(de.poVersions.d236.keepCode);
    // A code the list no longer offers is named all the same.
    expect(screen.getByLabelText(`${de.poVersions.d236.taxCode} 3`)).toHaveTextContent('ALT25');
    expect(screen.getByLabelText(`${de.poVersions.amend.place} 1`)).toHaveTextContent('Rampe Ost');
    expect(screen.getByText('Rohstoff fein')).toBeInTheDocument();
    for (const label of [de.poVersions.d236.text, de.poVersions.d236.taxCode, de.poVersions.amend.unitPrice, de.poVersions.amend.place]) expect(screen.getByLabelText(`${label} 3`)).toBeDisabled();
  });

  it('and asking its preview again stores the same change', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const user = userEvent.setup();
    renderSurface(STORED('draft'), 'ws_test', asked);
    await user.click(await screen.findByText('PO-0001'));
    await user.click(await screen.findByText(de.poVersions.action.preview));
    await waitFor(() => expect(asked.some((a) => a.action === 'po_amendment_update_lines')).toBe(true));
    expect(asked.find((a) => a.action === 'po_amendment_update_lines')?.input.changes).toEqual([
      { op: 'change', poLineId: 'pl_1', description: 'Rohstoff fein', qtyMilli: 6000, unitPriceMicro: 46_500, taxCode: 'none', locationId: 'loc_2' },
      { op: 'change', poLineId: 'pl_2', qtyMilli: 6000, unitPriceMicro: 100_000_000 },
      { op: 'add', itemId: 'item_7', description: 'Dichtung', qtyMilli: 2000, unitPriceMicro: 12_500, taxCode: 'ALT25' },
    ]);
  });

  it('a stored change that cannot be read is not shown as the order\'s own lines with «Übernehmen» beside them', async () => {
    const user = userEvent.setup();
    renderSurface({ ...STORED('pending_approval'), po_amendment_preview: reject('transport_error') });
    await user.click(await screen.findByText('PO-0001'));
    await waitFor(() => expect(screen.getByText(/nicht erreichen/)).toBeInTheDocument());
    expect(screen.queryByText(de.poVersions.action.apply)).not.toBeInTheDocument();
  });

  it('a line added or taken out closes «Einreichen», too', async () => {
    const user = userEvent.setup();
    renderSurface({ ...baseCanned(), po_amendment_list: ok({ poId: 'po_1', openAmendmentId: 'amd_9', amendments: [{ id: 'amd_9', status: 'draft', reason: '' }] }), po_amendment_update_lines: ok({ amendment: { id: 'amd_9' }, changeCount: 1 }), po_amendment_preview: PREVIEW });
    await user.click(await screen.findByText('PO-0001'));
    await waitFor(() => expect(screen.getByText(de.poVersions.action.submit)).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /^Hinzufügen/ }));
    expect(screen.getByText(de.poVersions.action.submit)).toBeDisabled();
    await user.type(screen.getByLabelText(`${de.poVersions.d236.text} 2`), 'Draht');
    await user.type(screen.getByLabelText(`${de.poVersions.amend.unitPrice} 2`), '1');
    await user.click(screen.getByText(de.poVersions.action.preview));
    await waitFor(() => expect(screen.getByText(de.poVersions.action.submit)).toBeEnabled());
    await user.click(screen.getAllByRole('button', { name: /entfernen|löschen/i }).at(-1)!);
    expect(screen.getByText(de.poVersions.action.submit)).toBeDisabled();
  });
});
