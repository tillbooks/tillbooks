/**
 * D00 slice G3 (US-D00.44, .45, .46): the item page's Lager block. With `items.site_records` off it draws nothing
 * (D278); on, one row per warehouse, an empty choice reads "Wie Artikel", a pick writes `item_site_set` with that
 * field only, and an engine refusal shows in the banner. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { ItemSites } from './ItemSites';

type Call = { action: string; input: Record<string, unknown> };

function renderSites(siteRecords: 'on' | 'off', onSet: (input: Record<string, unknown>) => RestResponse, { calls = [], more = [], copied }: { calls?: Call[]; more?: { id: string; name: string; active: boolean }[]; copied?: () => RestResponse | undefined } = {}) {
  // The engine keeps what was set: the block reads it back.
  const kept: Record<string, Record<string, unknown>> = siteRecords === 'on' ? { wh_n: { warehouseId: 'wh_n', stockType: 'bought', purchaseBlock: null, allowNegative: null } } : {};
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    if (action === 'item_site_list') {
      return {
        status: 200,
        body: { ok: true, siteRecords, sites: Object.values(kept) },
      } as RestResponse;
    }
    if (action === 'warehouse_list') {
      return { status: 200, body: { ok: true, warehouses: [{ id: 'wh_n', name: 'Lager Nord', active: true }, { id: 'wh_s', name: 'Lager Süd', active: true }, ...more] } } as RestResponse;
    }
    if (action === 'item_site_set') {
      const res = onSet(input as Record<string, unknown>);
      const { site } = res.body as unknown as { site?: { warehouseId: string } };
      if (site !== undefined) kept[site.warehouseId] = { ...kept[site.warehouseId], ...site };
      return res;
    }
    if (action === 'item_copy_to_sites') {
      const dry = (input as { dryRun?: boolean }).dryRun === true;
      const other = dry ? undefined : copied?.();
      if (other !== undefined) return other;
      const targets = (input as { warehouseIds: string[] }).warehouseIds.map((id) => ({ kind: 'warehouse', id, outcome: 'created' }));
      return { status: 200, body: { ok: true, dryRun: dry, applied: dry ? 0 : targets.length, targets } } as RestResponse;
    }
    if (action === 'item_resolve') {
      return { status: 200, body: { ok: true, leadTimeDays: { value: 12, source: 'Firma' }, reorderPointQty: { value: null, source: 'Firma' } } } as RestResponse;
    }
    if (action === 'list_contacts') return { status: 200, body: { ok: true, contacts: [{ id: 'c_v', name: 'Holz Beispiel AG', partyRole: 'vendor' }] } } as RestResponse;
    if (action === 'location_list') return { status: 200, body: { ok: true, locations: [{ id: 'loc_1', name: 'Regal 1' }] } } as RestResponse;
    return { status: 404, body: { ok: false, error: 'unknown_action' } } as RestResponse;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <ItemSites workspaceId="ws_test" itemId="item_1" />
      </I18nProvider>
    </TillClientProvider>,
  );
  return calls;
}

describe('ItemSites (D00 G3)', () => {
  it('draws nothing while items.site_records is off', async () => {
    const calls = renderSites('off', () => ({ status: 500, body: { ok: false, error: 'unexpected' } }) as RestResponse);
    await waitFor(() => expect(calls.some((c) => c.action === 'item_site_list')).toBe(true));
    expect(screen.queryByTestId('item-sites')).toBeNull();
    expect(calls.some((c) => c.action === 'warehouse_list')).toBe(false);
  });

  it('one row per warehouse; a pick writes that field only', async () => {
    const sent: Record<string, unknown>[] = [];
    renderSites('on', (input) => {
      sent.push(input);
      return { status: 200, body: { ok: true, created: true, site: { warehouseId: 'wh_s', stockType: 'not_kept', purchaseBlock: null, allowNegative: null } } } as RestResponse;
    });
    expect(await screen.findByTestId('item-site-wh_n')).toBeInTheDocument();
    expect(screen.getByTestId('item-site-wh_s')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Lagerart Lager Nord' })).toHaveTextContent('Auf Bestellung');
    expect(screen.getByRole('combobox', { name: 'Lagerart Lager Süd' })).toHaveTextContent('Wie Artikel');
    await userEvent.click(screen.getByRole('combobox', { name: 'Lagerart Lager Süd' }));
    await userEvent.click(screen.getByRole('option', { name: 'Hier nicht geführt' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ itemId: 'item_1', warehouseId: 'wh_s', stockType: 'not_kept' });
    expect(sent[0]).not.toHaveProperty('purchaseBlock');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Lagerart Lager Süd' })).toHaveTextContent('Hier nicht geführt'));
  });

  it('a refusal shows in the banner', async () => {
    renderSites('on', () => ({ status: 200, body: { ok: false, error: 'stock_type_in_use' } }) as RestResponse);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Lagerart Lager Nord' }));
    await userEvent.click(screen.getByRole('option', { name: 'Hier nicht geführt' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('Planung opens the warehouse fields; an empty field shows what applies and where it comes from', async () => {
    const sent: Record<string, unknown>[] = [];
    renderSites('on', (input) => {
      sent.push(input);
      return { status: 200, body: { ok: true, site: { warehouseId: 'wh_n', stockType: 'bought', leadTimeDays: 4 } } } as RestResponse;
    });
    await screen.findByTestId('item-site-wh_n');
    const [planNorth] = screen.getAllByRole('button', { name: /Planung/ });
    await userEvent.click(planNorth!);
    const lead = await screen.findByLabelText('Lieferzeit (Tage)');
    // Exactly the fields the engine reads (US-D00.45): a field without a reader is not offered.
    const plan = screen.getByTestId('item-site-plan-wh_n');
    expect([...plan.querySelectorAll('label')].map((l) => l.textContent?.trim())).toEqual([
      'Bevorzugter Lieferant', 'Standardplatz', 'Meldebestand', 'Mindestbestellmenge', 'Sicherheitsbestand', 'Lieferzeit (Tage)',
    ]);
    await waitFor(() => expect(lead).toHaveAttribute('placeholder', '12 (Firma)'));
    await userEvent.type(lead, '4');
    await userEvent.tab();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ warehouseId: 'wh_n', leadTimeDays: 4 });
  });

  it('Auf Lager übertragen shows the dry run per warehouse, then copies the ticked ones under one key', async () => {
    const calls = renderSites('on', () => ({ status: 500, body: { ok: false, error: 'unexpected' } }) as RestResponse);
    await screen.findByTestId('item-site-wh_n');
    await userEvent.click(screen.getByRole('button', { name: /Auf Lager übertragen/ }));
    expect(await screen.findByTestId('item-site-copy-outcome-wh_s')).toHaveTextContent('Wird angelegt');
    const dry = calls.find((c) => c.action === 'item_copy_to_sites');
    expect(dry?.input).toMatchObject({ fromWarehouseId: 'wh_n', warehouseIds: ['wh_s'], dryRun: true });
    expect(screen.getByRole('checkbox', { name: /Lager Süd/ })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Übertragen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'item_copy_to_sites')).toHaveLength(2));
    const apply = calls.filter((c) => c.action === 'item_copy_to_sites')[1]!;
    expect(apply.input).toMatchObject({ fromWarehouseId: 'wh_n', warehouseIds: ['wh_s'] });
    expect(apply.input).not.toHaveProperty('dryRun');
    expect(apply.input.idempotencyKey).not.toBe(dry?.input.idempotencyKey);
  });

  it('a copy without an answer is asked once more under its key; the next click is a copy of its own, with what stood then', async () => {
    let lost = true;
    const calls = renderSites('on', () => ({ status: 500, body: { ok: false, error: 'unexpected' } }) as RestResponse, {
      more: [{ id: 'wh_w', name: 'Lager West', active: true }],
      copied: () => (lost ? ({ status: 0, body: { ok: false, error: 'transport_error' } } as RestResponse) : undefined),
    });
    const copies = () => calls.filter((c) => c.action === 'item_copy_to_sites' && c.input.dryRun !== true).map((c) => c.input);
    const press = async (n: number) => {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Übertragen' })).toBeEnabled());
      await userEvent.click(screen.getByRole('button', { name: 'Übertragen' }));
      await waitFor(() => expect(copies()).toHaveLength(n), { timeout: 3000 });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Übertragen' }) === null || !screen.getByRole('button', { name: 'Übertragen' }).hasAttribute('disabled')).toBe(true));
    };
    await screen.findByTestId('item-site-wh_n');
    await userEvent.click(screen.getAllByRole('button', { name: /Auf Lager übertragen/ })[0]!);
    expect(await screen.findByTestId('item-site-copy-outcome-wh_w')).toBeInTheDocument();
    await press(2);
    await press(4);
    const keys = copies().map((x) => x.idempotencyKey);
    expect([keys[0] === keys[1], keys[1] === keys[2], keys[2] === keys[3]]).toEqual([true, false, true]);
    expect(copies()[0]!.expected).toMatchObject({ stockType: 'bought' });
    lost = false;
    await userEvent.click(screen.getByRole('checkbox', { name: /Lager West/ }));
    await press(5);
    expect(copies()[4]).toMatchObject({ warehouseIds: ['wh_s'] });
  });
});
