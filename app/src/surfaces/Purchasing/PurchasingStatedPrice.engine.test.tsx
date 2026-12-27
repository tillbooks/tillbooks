/**
 * The order form on the REAL engine, from the money critic of the stated price (`docs/planning/critics/stated-price-critic.md`, B-2 and M-5): the
 * unit a quantity was typed for never comes back once it is taken away, and only a price somebody typed for this supplier goes out marked.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers, items and prices.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { personIs } from '../../lib/person';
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

function book(list: Row, settings: Row = {}, suppliers: Row[] = []) {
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
  for (const [key, value] of Object.entries({ purchase_units: true, ...settings })) call('settings_set', { key: `purchasing.${key}`, value });
  const vendor = call('create_contact', { partyRole: 'vendor', name: 'Muster Teile AG' }).contact.id as string;
  for (const s of suppliers) call('create_contact', { partyRole: 'vendor', ...s });
  const itemId = call('create_item', { name: 'Kabelbinder', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id as string;
  call('supplier_price_upsert', { supplierContactId: vendor, itemId, validFrom: '2020-01-01', ...list });
  const sent: Row[] = [];
  const slow = { ms: 0 };
  const transport: Transport = async (name, input) => { if (name === 'po_line_suggest' && slow.ms > 0) await new Promise((r) => { setTimeout(r, slow.ms); }); if (name === 'po_upsert') sent.push(input as Row); return handleRest(name, { ...input, workspaceId }, deps) as RestResponse; };
  const show = () => render(
    <TillClientProvider client={new TillClient(transport)}><I18nProvider><WorkspaceProvider initialId={workspaceId}><MemoryRouter><PrefsProvider store={inForm()}><Purchasing /></PrefsProvider></MemoryRouter></WorkspaceProvider></I18nProvider></TillClientProvider>,
  );
  return { deps, call, vendor, sent, slow, show, rows: () => deps.store.db.prepare('SELECT qty, purchase_unit, purchase_factor, unit_price_rappen, line_total_rappen FROM po_line').all() as Row[] };
}
const wait = (ms = 700) => act(async () => new Promise((r) => { setTimeout(r, ms); }));
const openNew = async (user: ReturnType<typeof userEvent.setup>) => { await wait(); await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0]!); return screen.findByRole('form', { name: de.po.action.new }); };
const choose = async (user: ReturnType<typeof userEvent.setup>, form: HTMLElement, label: string, option: string) => { await user.click(within(form).getAllByRole('combobox', { name: label })[0]!); await user.click(await screen.findByRole('option', { name: option })); };
afterEach(cleanup);
it('five pieces stay five pieces in an order found again', async () => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 });
  w.show();
  let form = await openNew(user);
  await choose(user, form, de.po.field.supplier, 'Muster Teile AG');
  await choose(user, form, de.po.field.item, 'Kabelbinder');
  await wait();
  const qty = within(form).getByLabelText(de.po.field.qty);
  await user.clear(qty); await user.type(qty, '5'); await wait();
  cleanup(); w.show();
  form = await openNew(user); await wait();
  const u = () => within(form).getByLabelText(de.po.w3.field.purchaseUnit) as HTMLInputElement;
  const f = () => within(form).getByLabelText(de.po.w3.field.purchaseFactor) as HTMLInputElement;
  await user.clear(u()); await user.clear(f()); await wait();
  await user.click(screen.getByRole('button', { name: de.po.action.save })); await wait();
  expect(w.rows()[0]!.qty * (w.rows()[0]!.purchase_factor ?? 1)).toBe(5);
}, 40_000);

it('five pieces of a stored draft stay five pieces when his price per Karton comes later', async () => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 });
  const itemId = w.call('create_item', { name: 'Dübel', unit: 'piece', defaultUnitPriceMinor: 200, trackStock: true }).item.id as string;
  const { poId } = w.call('po_upsert', { supplierContactId: w.vendor, lines: [{ itemId, qty: 5, taxCode: 'VST-M' }] });
  w.call('supplier_price_upsert', { supplierContactId: w.vendor, itemId, validFrom: '2020-01-01', priceRappen: 2_400, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 });
  w.show();
  await wait();
  await user.click(screen.getByText(w.call('po_get', { poId }).po.number as string)); await wait();
  await user.click(screen.getByRole('button', { name: /Weitere Aktionen/ }));
  await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit })); await wait();
  expect(screen.getByLabelText(de.po.w3.field.purchaseUnit)).toHaveValue('');
  await user.click(screen.getByRole('button', { name: de.po.action.save })); await wait();
  expect(w.rows().map((r) => [r.qty, r.purchase_unit, r.unit_price_rappen, r.line_total_rappen])).toEqual([[5, null, 100, 500]]);
}, 40_000);

it('the mark of the form', async () => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 50_000, currency: 'CHF' }, { learn_supplier_price: 'on_send' }, [{ name: 'Beispiel Draht AG' }]);
  w.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2020-01-01', source: 'manual' });
  w.show();
  const marks: unknown[] = [];
  const go = async (steps: (form: HTMLElement, price: () => HTMLElement) => Promise<void>, label: string) => {
    const form = await openNew(user);
    await choose(user, form, de.po.field.supplier, 'Muster Teile AG');
    await choose(user, form, de.po.field.item, 'Kabelbinder');
    await wait(300);
    await steps(form, () => within(form).getByRole('textbox', { name: de.po.field.price }));
    const n = w.sent.length;
    await user.click(screen.getByRole('button', { name: de.po.action.save })); await wait();
    marks.push([label, n < w.sent.length ? (w.sent.at(-1)!.lines as Row[])[0]!.priceStatement?.by ?? null : 'not sent']);
  };
  await go(async () => undefined, 'placeholder');
  await go(async (_f, p) => { await user.type(p(), '490'); }, 'typed');
  await go(async (f, p) => { await user.type(p(), '490'); await choose(user, f, de.po.field.supplier, 'Beispiel Draht AG'); }, 'supplier changed after');
  await go(async (f, p) => { await user.type(p(), '490'); await choose(user, f, de.po.field.supplier, 'Beispiel Draht AG'); await choose(user, f, de.po.field.supplier, 'Muster Teile AG'); }, 'supplier there and back');
  expect(marks).toEqual([['placeholder', null], ['typed', 'person'], ['supplier changed after', null], ['supplier there and back', null]]);
}, 60_000);

it.each([
  ['clear', '', [24, 30_000]],
  ['keep', '55', [1, 5_500]],
])('another supplier: a typed price and its unit go together or stay together (%s)', async (rule, left, saved) => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 6_000, currency: 'CHF' }, { typed_price_on_change: rule }, [{ name: 'Beispiel Draht AG' }]);
  const other = (w.deps.store.db.prepare("SELECT id FROM contact WHERE name = 'Beispiel Draht AG'").get() as Row).id as string;
  const itemId = (w.deps.store.db.prepare('SELECT id FROM item').get() as Row).id as string;
  w.call('supplier_price_upsert', { supplierContactId: other, itemId, validFrom: '2020-01-01', priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 });
  w.show();
  const form = await openNew(user);
  await choose(user, form, de.po.field.supplier, 'Muster Teile AG');
  await choose(user, form, de.po.field.item, 'Kabelbinder');
  await wait();
  const price = () => within(form).getByLabelText(de.po.field.price) as HTMLInputElement;
  await user.type(price(), '55'); await wait();
  await choose(user, form, de.po.field.supplier, 'Beispiel Draht AG');
  await wait();
  expect(price().value).toBe(left);
  await user.click(screen.getByRole('button', { name: de.po.action.save })); await wait();
  const row = w.rows()[0]!;
  expect([row.purchase_factor ?? 1, row.unit_price_rappen]).toEqual(saved);
}, 40_000);

/** One line typed step by step into a new order, saved and sent: [price, unit, factor] as stored, and what the supplier's list learned. */
async function typed(list: Row, settings: Row, steps: (h: { pick: (label: string, option: string) => Promise<void>; type: (label: string, text: string) => Promise<void>; clear: () => Promise<void> }) => Promise<void>) {
  personIs('studio');
  const user = userEvent.setup();
  const { purchase_units: units = true, ...rest } = settings;
  const w = book(list, { learn_supplier_price: 'on_send', ...rest });
  const other = w.call('create_item', { name: 'Duebel', unit: 'piece', defaultUnitPriceMinor: 200, trackStock: true }).item.id as string;
  w.call('supplier_price_upsert', { supplierContactId: w.vendor, itemId: other, validFrom: '2020-01-01', ...PER_KARTON });
  if (units === false) w.call('settings_set', { key: 'purchasing.purchase_units', value: false });
  w.show();
  const form = await openNew(user);
  const field = (label: string) => within(form).getByLabelText(label);
  await steps({
    pick: async (label, option) => { await choose(user, form, label, option); await wait(); },
    type: async (label, text) => { await user.type(field(label), text); await wait(); },
    clear: async () => { await user.clear(field(de.po.field.price)); await wait(); },
  });
  await user.click(screen.getByRole('button', { name: de.po.action.save })); await wait();
  return w;
}
async function typedLine(...args: Parameters<typeof typed>) {
  const w = await typed(...args);
  const poId = (w.deps.store.db.prepare('SELECT id FROM purchase_order').get() as Row).id as string;
  w.call('po_send', { poId });
  const learned = (w.deps.store.db.prepare("SELECT price_rappen AS p, purchase_factor AS f FROM supplier_item_price WHERE source = 'learned'").all() as Row[]).map((r) => [r.p, r.f ?? 1]);
  return { stored: w.rows().map((r) => [r.unit_price_rappen, r.purchase_unit, r.purchase_factor ?? 1]), learned };
}
const PER_KARTON = { priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 };
const PER_PIECE = { priceRappen: 450, currency: 'CHF' };
const [SUPPLIER, ITEM, PRICE] = [de.po.field.supplier, de.po.field.item, de.po.field.price];
type Steps = Parameters<typeof typedLine>[2];
const freeKarton: Steps = async (h) => {
  await h.pick(SUPPLIER, 'Muster Teile AG');
  await h.type(de.po.d236.field.text, 'Binder'); await h.type(de.po.w3.field.purchaseUnit, 'Karton'); await h.type(de.po.w3.field.purchaseFactor, '12'); await h.type(PRICE, '60');
  await h.pick(ITEM, 'Kabelbinder');
};

it.each<[string, Row, Row, Steps, unknown[], unknown[]]>([
  ['the item, the price, then the supplier: per piece', PER_KARTON, {}, async (h) => { await h.pick(ITEM, 'Kabelbinder'); await h.type(PRICE, '12'); await h.pick(SUPPLIER, 'Muster Teile AG'); }, [1200, null, 1], [[1200, 1]]],
  ['the price, then the item: per piece', PER_KARTON, {}, async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.type(PRICE, '12'); await h.pick(ITEM, 'Kabelbinder'); }, [1200, null, 1], [[1200, 1]]],
  ['a price per Karton of 12, then an item listed per piece', PER_PIECE, {}, freeKarton, [6000, 'Karton', 12], [[6000, 12]]],
  ['a price per Karton of 12, then an item listed per Karton of 24', PER_KARTON, {}, freeKarton, [6000, 'Karton', 12], [[6000, 12]]],
  ['`keep`, over free text to another item: per piece', PER_PIECE, { typed_price_on_change: 'keep' }, async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.pick(ITEM, 'Kabelbinder'); await h.type(PRICE, '5'); await h.pick(ITEM, de.po.d236.field.freeText); await h.pick(ITEM, 'Duebel'); }, [500, null, 1], []],
  ['the price taken away again: his unit and his price', PER_KARTON, {}, async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.type(PRICE, '12'); await h.pick(ITEM, 'Kabelbinder'); await h.clear(); }, [30_000, 'Karton', 24], []],
  ['the price typed at his Karton', PER_KARTON, {}, async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.pick(ITEM, 'Kabelbinder'); await h.type(PRICE, '280'); }, [28_000, 'Karton', 24], [[28_000, 24]]],
  ['units switched off, his old list per Karton: per piece', PER_KARTON, { purchase_units: false }, async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.type(PRICE, '12'); await h.pick(ITEM, 'Kabelbinder'); }, [1200, null, 1], [[1200, 1]]],
])('a typed price stays per the unit it was typed for: %s', async (_name, list, settings, steps, stored, learned) => {
  const r = await typedLine(list, settings, steps);
  expect(r).toEqual({ stored: [stored], learned });
}, 40_000);

it.each<[string, Steps]>([
  ['a unit without its number', async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.type(de.po.d236.field.text, 'Binder'); await h.type(de.po.w3.field.purchaseUnit, 'Karton'); await h.type(PRICE, '60'); await h.pick(ITEM, 'Kabelbinder'); }],
  ['a number without its unit', async (h) => { await h.pick(SUPPLIER, 'Muster Teile AG'); await h.type(de.po.d236.field.text, 'Binder'); await h.type(de.po.w3.field.purchaseFactor, '12'); await h.type(PRICE, '60'); await h.pick(ITEM, 'Kabelbinder'); }],
])('half a purchase unit is said and nothing is saved: %s', async (_name, steps) => {
  const w = await typed(PER_KARTON, {}, steps);
  expect(await screen.findByText(de.po.error.invalid_unit)).toBeTruthy();
  expect(w.rows()).toEqual([]);
}, 40_000);

/** Critic N-1 (purchase-round2-critic-3.md): a unit taken away from a call-off stays away and does not come back as the agreement's. */
it.each([
  { what: 'untouched', clear: [], shown: 'Karton', stored: { qty: 3, purchase_unit: 'Karton', purchase_factor: 24, line_total_rappen: 84_000 }, left: 2 },
  { what: 'the number cleared, then the word', clear: ['purchaseFactor', 'purchaseUnit'], shown: '', stored: { qty: 3, purchase_unit: null, purchase_factor: 1, line_total_rappen: 3_500 }, left: 4.875 },
  { what: 'the word cleared, then the number', clear: ['purchaseUnit', 'purchaseFactor'], shown: '', stored: { qty: 3, purchase_unit: null, purchase_factor: 1, line_total_rappen: 3_500 }, left: 4.875 },
] as const)('a call-off of 3 from an agreement of 5 Karton, unit $what', async ({ clear, shown, stored, left }) => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 }, { blankets: true });
  const itemId = (w.deps.store.db.prepare('SELECT id FROM item').get() as Row).id as string;
  const poId = w.call('po_upsert', { supplierContactId: w.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [{ itemId, qty: 5, taxCode: 'none', purchaseUnit: 'Karton', purchaseFactor: 24, unitPriceRappen: 28_000 }] }).poId as string;
  const number = w.call('po_send', { poId }).po.number as string;
  w.show();
  await user.click(await screen.findByText(number));
  await user.click(await screen.findByRole('button', { name: de.po.callOff.start }));
  const unit = () => screen.getByLabelText(de.po.w3.field.purchaseUnit) as HTMLInputElement;
  expect(unit().value).toBe('Karton');
  await wait();
  const qty = screen.getByLabelText(de.po.field.qty);
  await user.clear(qty);
  await user.type(qty, '3');
  for (const field of clear) { await user.clear(screen.getByLabelText(de.po.w3.field[field])); await wait(); }
  expect(unit().value).toBe(shown);
  await user.click(screen.getByRole('button', { name: de.po.action.save }));
  await wait();
  expect(w.deps.store.db.prepare('SELECT l.qty, l.purchase_unit, COALESCE(l.purchase_factor, 1) AS purchase_factor, l.line_total_rappen FROM po_line l JOIN purchase_order p ON p.id = l.po_id WHERE p.blanket_id = ?').all(poId).map((r: Row) => ({ ...r }))).toEqual([stored]);
  expect(w.call('po_get', { poId }).blanket.lines[0].remainingQty).toBe(left);
}, 40_000);

/** Critic T-2 (purchase-round2-critic-4.md): the agreed unit stands there before any proposal has answered, so a price typed at once is per that unit. */
it('a price typed on a call-off before the proposal answers is per the agreed unit', async () => {
  personIs('studio');
  const user = userEvent.setup();
  const w = book({ priceRappen: 30_000, currency: 'CHF', purchaseUnit: 'Karton', purchaseFactor: 24 }, { blankets: true });
  const itemId = (w.deps.store.db.prepare('SELECT id FROM item').get() as Row).id as string;
  const poId = w.call('po_upsert', { supplierContactId: w.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [{ itemId, qty: 5, taxCode: 'none', purchaseUnit: 'Karton', purchaseFactor: 24, unitPriceRappen: 28_000 }] }).poId as string;
  const number = w.call('po_send', { poId }).po.number as string;
  w.show();
  await user.click(await screen.findByText(number));
  w.slow.ms = 2_500;
  await user.click(await screen.findByRole('button', { name: de.po.callOff.start }));
  expect((screen.getByLabelText(de.po.w3.field.purchaseUnit) as HTMLInputElement).value).toBe('Karton');
  await user.type(screen.getByLabelText(de.po.field.price), '280');
  await wait(3_500);
  await user.click(screen.getByRole('button', { name: de.po.action.save }));
  await wait();
  expect(w.deps.store.db.prepare('SELECT l.qty, l.purchase_unit, l.purchase_factor, l.line_total_rappen FROM po_line l JOIN purchase_order p ON p.id = l.po_id WHERE p.blanket_id = ?').all(poId).map((r: Row) => ({ ...r })))
    .toEqual([{ qty: 5, purchase_unit: 'Karton', purchase_factor: 24, line_total_rappen: 140_000 }]);
}, 40_000);
