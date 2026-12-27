/**
 * Non-author money critic of the purchasing leftovers, delta at 7910c8777b: the order form on the REAL engine, every call through
 * `handleRest`. Invented data only. Report: docs/planning/critics/purchase-lows-critic-2.md.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import de from './messages.de-CH.json';
import { Purchasing } from './Purchasing';

/** The call-off in the order form (`purchasing.call_off_in` = `form`), the way these cases are about. */
const inForm = () => { const store = new PrefsStore(null, null, { useCache: false }); store.seed('purchasing.call_off_in', 'form'); return store; };

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
type Row = Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** What is agreed (`agreed`, else 100 pieces at 4.00 a piece). His list says something else: `list`. */
function world(list: Row, agreed: Row[] = [{ qty: 100, unitPriceRappen: 400, purchaseFactor: 1 }]) {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Technik AG', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let seq = 0;
  const call = (name: string, input: Row = {}): Row => {
    const { body } = handleRest(name, { workspaceId, idempotencyKey: `k${(seq += 1)}`, ...input }, deps) as { body: Row };
    if (body.ok !== true) throw new Error(`${name}: ${JSON.stringify(body)}`);
    return body;
  };
  call('vat_seed_defaults');
  for (const key of ['purchase_units', 'blankets']) call('settings_set', { key: `purchasing.${key}`, value: true });
  const vendor = call('create_contact', { partyRole: 'vendor', name: 'Muster Teile AG' }).contact.id as string;
  const itemId = call('create_item', { name: 'Kabelbinder', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id as string;
  call('supplier_price_upsert', { supplierContactId: vendor, itemId, validFrom: '2020-01-01', ...list });
  const poId = call('po_upsert', { supplierContactId: vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: agreed.map((l) => ({ itemId, taxCode: 'VST-M', ...l })) }).poId as string;
  call('po_send', { poId });
  const transport: Transport = async (name, input) => handleRest(name, { ...input, workspaceId }, deps) as RestResponse;
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <PrefsProvider store={inForm()}><Purchasing /></PrefsProvider>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const callOffs = () => (deps.store.db.prepare('SELECT l.qty, COALESCE(l.purchase_factor, 1) AS factor, l.line_total_rappen AS total FROM po_line l JOIN purchase_order p ON p.id = l.po_id WHERE p.blanket_id = ?').all(poId) as Row[]).map((r) => ({ pieces: r.qty * r.factor, total: r.total }));
  const number = call('po_get', { poId }).po.number as string;
  return { callOffs, number };
}

/** Opens «Abruf erstellen» on the agreement and waits until the form has asked what it asks. */
async function callOff(w: { number: string }) {
  const user = userEvent.setup();
  await user.click(await screen.findByText(w.number));
  await user.click(await screen.findByRole('button', { name: de.po.callOff.start }));
  const form = await screen.findByRole('form', { name: de.po.action.new });
  await act(async () => new Promise((r) => { setTimeout(r, 1200); }));
  return { user, form, price: within(form).getByRole('textbox', { name: de.po.field.price }) };
}

afterEach(cleanup);

describe('a call-off in the form, on the real engine', () => {
  it('held: shows the agreed price and orders at it, whatever his list says, in the unit of the agreement', async () => {
    const w = world({ priceRappen: 500 }, [{ qty: 10, unitPriceRappen: 4800, purchaseUnit: 'Karton', purchaseFactor: 12 }]);
    const { user, price } = await callOff(w);
    expect(price).toHaveAttribute('placeholder', '48.00');
    expect(price).toHaveAccessibleDescription('Preis des Rahmenvertrags in CHF');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.callOffs()).toEqual([{ pieces: 120, total: 48_000 }]));
  }, 30_000);

  it('held: another quantity keeps the agreed price, and a typed price is ordered as typed', async () => {
    const w = world({ priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 });
    const { user, form, price } = await callOff(w);
    const qty = within(form).getByRole('textbox', { name: de.po.field.qty });
    await user.clear(qty);
    await user.type(qty, '30');
    await act(async () => new Promise((r) => { setTimeout(r, 800); }));
    expect(price).toHaveAttribute('placeholder', '4.00');
    await user.type(price, '3.50');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.callOffs()).toEqual([{ pieces: 30, total: 10_500 }]));
  }, 30_000);

  // Old: the form knows both agreement lines and names neither (`onCallOff`), so the engine takes the first one twice.
  it('finding (develop too): two agreement lines of one item are both called off at the price of the first', async () => {
    const w = world({ priceRappen: 500 }, [{ qty: 100, unitPriceRappen: 400 }, { qty: 50, unitPriceRappen: 300 }]);
    const user = userEvent.setup();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: de.po.callOff.start }));
    await act(async () => new Promise((r) => { setTimeout(r, 1200); }));
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.callOffs()).toHaveLength(2));
    expect(w.callOffs()).toEqual([{ pieces: 100, total: 40_000 }, { pieces: 50, total: 15_000 }]);
  }, 30_000);
});
