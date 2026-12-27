/**
 * Non-author money critic of the purchasing leftovers at 90390a24f5: the order form on the REAL engine, every call through
 * `handleRest`. Invented data only. Report: docs/planning/critics/purchase-lows-critic.md.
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

/** 100 pieces agreed at 4.00 a piece. His list says something else: `list`. */
function world(list: Row) {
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
  const poId = call('po_upsert', { supplierContactId: vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [{ itemId, qty: 100, unitPriceRappen: 400, purchaseFactor: 1, taxCode: 'VST-M' }] }).poId as string;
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

// Red on 90390a24f5. Both are green with the form of develop (ac0b9dfa2b): there a call-off asked nothing.
describe('a call-off of an agreement over 100 pieces at 4.00 (agreed in pieces)', () => {
  it('orders the 100 pieces that are left, not 100 cartons, when his list is per carton', async () => {
    const w = world({ priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 });
    const { user } = await callOff(w);
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.callOffs()).toHaveLength(1));
    expect(w.callOffs()).toEqual([{ pieces: 100, total: 40_000 }]);
  }, 30_000);

  it('never proposes his list price where the order takes the agreed one', async () => {
    const w = world({ priceRappen: 500 });
    const { price } = await callOff(w);
    expect(price.getAttribute('placeholder')).not.toBe('5.00');
  }, 30_000);
});
