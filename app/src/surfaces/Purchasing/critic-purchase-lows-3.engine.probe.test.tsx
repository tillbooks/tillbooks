/**
 * Non-author money critic of the purchasing leftovers, round 3 at a91a3b695b: the order form on the REAL engine, every call through
 * `handleRest`. Invented data only. Report: docs/planning/critics/purchase-lows-critic-3.md.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import de from './messages.de-CH.json';
import { Purchasing } from './Purchasing';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
type Row = Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** One company, one supplier in francs, two items; `setup` writes what is there before the page opens. */
function world(setup: (w: { call: (name: string, input?: Row) => Row; vendor: string; itemId: string; other: string }) => void) {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Technik AG', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let seq = 0;
  const raw = (name: string, input: Row = {}): Row => (handleRest(name, { workspaceId, idempotencyKey: `k${(seq += 1)}`, ...input }, deps) as { body: Row }).body;
  const call = (name: string, input: Row = {}): Row => {
    const body = raw(name, input);
    if (body.ok !== true) throw new Error(`${name}: ${JSON.stringify(body)}`);
    return body;
  };
  call('vat_seed_defaults');
  for (const key of ['purchase_units', 'blankets']) call('settings_set', { key: `purchasing.${key}`, value: true });
  call('settings_set', { key: 'purchasing.learn_supplier_price', value: 'on_send', reason: 'Testfall' });
  call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: clock.now().slice(0, 10), source: 'manual' });
  const vendor = call('create_contact', { partyRole: 'vendor', name: 'Muster Teile AG' }).contact.id as string;
  const make = (name: string) => call('create_item', { name, unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id as string;
  const itemId = make('Kabelbinder');
  const other = make('Schraube');
  call('supplier_price_upsert', { supplierContactId: vendor, itemId, validFrom: '2020-01-01', priceRappen: 50_000 });
  setup({ call, vendor, itemId, other });
  const transport: Transport = async (name, input) => handleRest(name, { ...input, workspaceId }, deps) as RestResponse;
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <Purchasing />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const rows = (sql: string): Row[] => (deps.store.db.prepare(sql).all() as Row[]).map((r) => ({ ...r }));
  return { call, rows, itemId, other };
}

const TERM = { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31' };
const VAT = { taxCode: 'VST-M' };

async function edit(number: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByText(number));
  await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
  await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
  await screen.findByRole('form', { name: de.po.d236.action.edit });
  await act(async () => new Promise((r) => { setTimeout(r, 1200); }));
  return user;
}

afterEach(cleanup);

describe('the order form, on the real engine', () => {
  it('held: a call-off edited in the form keeps its agreement line, its price and where the price came from', async () => {
    let poId = '';
    let number = '';
    const w = world(({ call, vendor, itemId }) => {
      const a = call('po_upsert', { supplierContactId: vendor, ...TERM, lines: [{ itemId, qty: 100, unitPriceRappen: 400, ...VAT }, { itemId, qty: 50, unitPriceRappen: 300, ...VAT }] });
      call('po_send', { poId: a.poId });
      const c = call('po_upsert', { supplierContactId: vendor, blanketId: a.poId, lines: [{ itemId, qty: 5, blanketLineId: a.lines[1].id, ...VAT }] });
      poId = c.poId as string;
      number = c.po.number as string;
    });
    const user = await edit(number);
    const qty = screen.getByRole('textbox', { name: de.po.field.qty });
    await user.clear(qty);
    await user.type(qty, '7');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.call('po_get', { poId }).lines[0].qty).toBe(7));
    expect(w.call('po_get', { poId }).lines[0]).toMatchObject({ unitPriceRappen: 300, priceSource: 'blanket' });
  }, 30_000);

  it('finding: a waiting call-off is refused by the form once its agreement line was replaced', async () => {
    let poId = '';
    let number = '';
    const w = world(({ call, vendor, itemId }) => {
      const a = call('po_upsert', { supplierContactId: vendor, ...TERM, lines: [{ itemId, qty: 100, unitPriceRappen: 400, ...VAT }] });
      call('po_send', { poId: a.poId });
      const c = call('po_upsert', { supplierContactId: vendor, blanketId: a.poId, lines: [{ itemId, qty: 5, ...VAT }] });
      poId = c.poId as string;
      number = c.po.number as string;
      const { amendmentId } = call('po_revise', { poId: a.poId, reason: 'Neue Position' });
      call('po_amendment_update_lines', { amendmentId, changes: [{ op: 'remove', poLineId: a.lines[0].id }, { op: 'add', itemId, qty: 100, unitPriceRappen: 390, ...VAT }] });
      call('po_amendment_submit', { amendmentId });
      if (call('po_get', { poId: a.poId }).lines[0].unitPriceRappen !== 390) call('po_amendment_apply', { amendmentId });
    });
    const user = await edit(number);
    const qty = screen.getByRole('textbox', { name: de.po.field.qty });
    await user.clear(qty);
    await user.type(qty, '7');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await act(async () => new Promise((r) => { setTimeout(r, 1500); }));
    expect(w.call('po_get', { poId }).lines[0].qty).toBe(7);
  }, 30_000);

  it('finding: a price TILL converted, left in the field while the unit of the line is changed, is learned', async () => {
    let poId = '';
    let number = '';
    const w = world(({ call, vendor, itemId }) => {
      const c = call('po_upsert', { supplierContactId: vendor, currency: 'EUR', lines: [{ itemId, qty: 4, ...VAT }] });
      poId = c.poId as string;
      number = c.po.number as string;
    });
    const user = await edit(number);
    const unit = screen.getByRole('textbox', { name: de.po.w3.field.purchaseUnit });
    await user.type(unit, 'Karton');
    await user.type(screen.getByRole('textbox', { name: de.po.w3.field.purchaseFactor }), '12');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await waitFor(() => expect(w.call('po_get', { poId }).lines[0].purchaseFactor).toBe(12));
    w.call('po_send', { poId });
    expect(w.rows('SELECT currency, price_rappen AS p FROM supplier_item_price')).toEqual([{ currency: 'CHF', p: 50_000 }]);
  }, 30_000);

  /** Types `text` into the price of the one line of a EUR draft TILL filled at 527.43, and saves. */
  async function typed(text: string | null) {
    let poId = '';
    let number = '';
    const w = world(({ call, vendor, itemId }) => {
      const c = call('po_upsert', { supplierContactId: vendor, currency: 'EUR', lines: [{ itemId, qty: 4, ...VAT }] });
      poId = c.poId as string;
      number = c.po.number as string;
    });
    const user = await edit(number);
    const price = screen.getByRole('textbox', { name: de.po.field.price });
    const shown = (price as HTMLInputElement).value;
    await user.clear(price);
    await user.type(price, text ?? shown);
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    return { w, poId };
  }
  const LEARNED = "SELECT price_rappen AS p, currency AS c FROM supplier_item_price WHERE source = 'learned'";

  it('a price a person types in the form is their word, and the send teaches it', async () => {
    const { w, poId } = await typed('490');
    await waitFor(() => expect(w.call('po_get', { poId }).lines[0].priceStatedBy).toMatchObject({ by: 'person', who: null, seat: 'studio' }));
    w.call('po_send', { poId });
    expect(w.rows(LEARNED)).toEqual([{ p: 49_000, c: 'EUR' }]);
  }, 30_000);

  it('the number TILL converted, typed once more, takes no word: the page says so once, and the send teaches nothing', async () => {
    const { w, poId } = await typed(null);
    expect(await screen.findByText(de.po.fill.priceIsTillsOwn.replace('{n}', '1'))).toBeInTheDocument();
    expect(w.call('po_get', { poId }).lines[0].priceStatedBy).toBeNull();
    w.call('po_send', { poId });
    expect(w.rows(LEARNED)).toEqual([]);
  }, 30_000);
});
