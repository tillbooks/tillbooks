/**
 * The owner's three picks of 24.12.2026 on the REAL engine (`docs/ux/einkauf-controls-frame.md`, stories M, P and C): an order below
 * the supplier's minimum says so before it is sent, an earlier price is taken by its row, and an agreement takes the quantities itself.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers, items, people and prices.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { formatDate, I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { personIs } from '../../lib/person';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { bookDayOf } from '../../lib/bookDay';
import shell from '../../i18n/de-CH.json';
import { kept as thisWindow } from '../../lib/keptEntry';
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

const M = de.po.minimum;
const L = de.po.lastPrices;
const C = de.po.callOff;
const SEND = de.po.action.send;
const CREATE = de.po.w3.action.callOff;

function book(settings: Row = {}, prefs: Row = {}) {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Rösterei AG', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let seq = 0;
  const call = (name: string, input: Row = {}): Row => {
    const { body } = handleRest(name, { workspaceId, idempotencyKey: `k${(seq += 1)}`, ...input }, deps) as { body: Row };
    if (body.ok !== true) throw new Error(`${name}: ${JSON.stringify(body)}`);
    return body;
  };
  call('vat_seed_defaults');
  for (const [key, value] of Object.entries(settings)) call('settings_set', { key: `purchasing.${key}`, value });
  const contact = (name: string) => call('create_contact', { partyRole: 'vendor', name }).contact.id as string;
  const item = (name: string, unit = 'piece') => call('create_item', { name, unit, defaultUnitPriceMinor: 900, trackStock: false }).item.id as string;
  const order = (supplierContactId: string, lines: Row[], more: Row = {}) => call('po_upsert', { supplierContactId, lines: lines.map((l) => ({ taxCode: 'none', ...l })), ...more }).poId as string;
  const sent: { name: string; input: Row }[] = [];
  /** One answer lost on its way back: the engine has written, the page hears nothing. */
  const net = { loseNext: '', holdAdvice: null as Promise<void> | null, listAfter: 0, saveAfter: 0, suggestAfter: 0 };
  const transport: Transport = async (name, input) => {
    if (name === 'po_upsert' || name === 'po_send') sent.push({ name, input: input as Row });
    const answer = handleRest(name, { ...input, workspaceId }, deps) as RestResponse;
    if (name === 'po_advice') await net.holdAdvice;
    const slow = name === 'po_list' ? net.listAfter : name === 'po_upsert' ? net.saveAfter : name === 'po_line_suggest' ? net.suggestAfter : 0;
    if (slow > 0) await new Promise((r) => { setTimeout(r, slow); });
    if (name === 'list_members') return { status: 200, body: { ok: true, members: [{ actorId: 'studio', displayName: 'Anna Muster' }] } } as unknown as RestResponse;
    if (net.loseNext === name) {
      net.loseNext = '';
      return { status: 0, body: { ok: false, error: 'transport_error' } } as unknown as RestResponse;
    }
    return answer;
  };
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(`purchasing.${key}`, value);
  const show = (embedded = false) =>
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={workspaceId}>
            <PrefsProvider store={store}>
              <MemoryRouter>
                <Purchasing embedded={embedded} />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  const po = (poId: string) => call('po_get', { poId });
  return { call, contact, item, order, sent, net, show, po, number: (poId: string) => po(poId).po.number as string };
}

const TODAY = new Date().toISOString().slice(0, 10);
const wait = (ms = 700) => act(async () => new Promise((r) => { setTimeout(r, ms); }));
const button = (name: string) => screen.queryByRole('button', { name });
beforeEach(() => {
  personIs('studio');
  window.localStorage.clear();
  window.sessionStorage.clear();
  thisWindow.anew();
});
afterEach(cleanup);

describe('«Said beforehand»: an order below the supplier\'s minimum', () => {
  /** Beutel at 0.18 from a supplier whose minimum is CHF 250.00; the draft is CHF 108.00. */
  function draft(mode: string, { qty = 600, currency = 'CHF' } = {}) {
    const w = book({ minimum_order: mode });
    const vendor = w.contact('Verpackung Beispiel GmbH');
    const itemId = w.item('Kaffeebeutel 250 g');
    w.call('supplier_minimum_set', { supplierContactId: vendor, amountRappen: 25_000 });
    if (currency !== 'CHF') w.call('record_exchange_rate', { baseCurrency: currency, rate: '0.95', asOf: TODAY });
    const poId = w.order(vendor, [{ itemId, qty, unitPriceRappen: 18 }], { currency });
    return { ...w, poId, number: w.number(poId) };
  }
  const open = async (w: { show: (embedded?: boolean) => unknown; number: string }, embedded = false) => {
    const user = userEvent.setup();
    w.show(embedded);
    await user.click(await screen.findByText(w.number));
    await wait();
    return user;
  };

  it.each([[false], [true]])('says what is missing, and one press sends it (panel under the row: %s)', async (embedded) => {
    const w = draft('refuse');
    const user = await open(w, embedded);
    expect(screen.getByText(/142\.00 fehlen bis zum Mindestbestellwert CHF.250\.00/)).toBeInTheDocument();
    expect(button(SEND)).toBeNull();
    expect(screen.queryByLabelText(de.po.d236.field.reason)).toBeNull();
    // The button takes a press once it has stood there for a moment.
    await wait();
    await user.click(await screen.findByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.sent).toMatchObject([{ name: 'po_send', input: { belowMinimum: true } }]);
    const { po } = w.po(w.poId);
    expect([po.status, po.sentBelowMinimum.by, po.sentBelowMinimum.reason]).toEqual(['sent', 'studio', null]);
    // Afterwards the order says it, with the day.
    expect(screen.getByText(M.sentBelow).parentElement).toHaveTextContent('Anna Muster, ' + formatDate(bookDayOf(po.sentBelowMinimum.at)));
    expect(button(M.sendAnyway)).toBeNull();
  }, 40_000);

  it('«Ergänzen» opens the draft; at the minimum the ordinary button is back and nothing is written about it', async () => {
    const w = draft('refuse');
    const user = await open(w);
    await user.click(screen.getByRole('button', { name: M.add }));
    const qty = await screen.findByLabelText(de.po.field.qty);
    await user.clear(qty);
    await user.type(qty, '1400');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await wait();
    expect(button(M.sendAnyway)).toBeNull();
    await user.click(await screen.findByRole('button', { name: SEND }));
    await wait();
    const { po } = w.po(w.poId);
    expect([po.status, po.sentBelowMinimum]).toEqual(['sent', null]);
  }, 40_000);

  it('asks for a reason only when the company does, and keeps it on the order', async () => {
    const w = draft('refuse_reason');
    const user = await open(w);
    const send = screen.getByRole('button', { name: M.sendAnyway });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText(de.po.d236.field.reason), '   ');
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText(de.po.d236.field.reason), 'Muster, telefonisch zugesagt');
    await user.click(send);
    await wait();
    expect(w.po(w.poId).po.sentBelowMinimum.reason).toBe('Muster, telefonisch zugesagt');
    expect(screen.getByText('Muster, telefonisch zugesagt')).toBeInTheDocument();
  }, 40_000);

  it('another currency cannot be compared: said, and sent the same way', async () => {
    const w = draft('refuse', { currency: 'EUR' });
    const user = await open(w);
    expect(screen.getByText(/andere Währung als die Bestellung/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('sent');
  }, 40_000);

  it('by default nothing is stopped: the button stays as it was', async () => {
    const w = draft('show');
    const user = await open(w);
    expect(button(M.sendAnyway)).toBeNull();
    await user.click(screen.getByRole('button', { name: SEND }));
    await wait();
    expect(w.sent[0]?.input.belowMinimum).toBeUndefined();
    expect(w.po(w.poId).po.sentBelowMinimum).toBeNull();
  }, 40_000);

  it('a stop nobody saw coming is no dead end: the refusal offers the same two ways on', async () => {
    const w = draft('refuse', { qty: 1400 });
    const user = await open(w);
    const [line] = w.po(w.poId).lines;
    w.call('po_upsert', { poId: w.poId, lines: [{ itemId: line.itemId, qty: 10, unitPriceRappen: 18, taxCode: 'none' }] });
    await user.click(screen.getByRole('button', { name: SEND }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('draft');
    expect(button(M.add)).not.toBeNull();
    await user.click(screen.getByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('sent');
  }, 40_000);

  it.each([['show', 'refuse'], ['refuse', 'refuse_reason'], ['show', 'refuse_reason']])('the setting moved from %s to %s while the page is open: every refusal has its way on', async (before, after) => {
    const w = draft(before);
    const user = await open(w);
    // Said past the page, as another person's or an agent's change arrives.
    w.call('settings_set', { key: 'purchasing.minimum_order', value: after });
    await user.click(screen.getByRole('button', { name: before === 'show' ? SEND : M.sendAnyway }));
    await wait();
    expect([w.po(w.poId).po.status, button(M.add) !== null]).toEqual(['draft', true]);
    if (after === 'refuse_reason') {
      // The reason is asked at the latest after the engine has asked for it.
      if (screen.queryByLabelText(de.po.d236.field.reason) === null) {
        await user.click(screen.getByRole('button', { name: M.sendAnyway }));
        await wait();
      }
      await user.type(screen.getByLabelText(de.po.d236.field.reason), 'Muster zugesagt');
    }
    await user.click(screen.getByRole('button', { name: M.sendAnyway }));
    await wait();
    const { po } = w.po(w.poId);
    expect([po.status, po.sentBelowMinimum.reason]).toEqual(['sent', after === 'refuse_reason' ? 'Muster zugesagt' : null]);
  }, 40_000);

  it('a double click on «Bestellung senden» is no word about the minimum', async () => {
    const w = draft('refuse', { qty: 1400 });
    const user = await open(w);
    const [line] = w.po(w.poId).lines;
    w.call('po_upsert', { poId: w.poId, lines: [{ itemId: line.itemId, qty: 10, unitPriceRappen: 18, taxCode: 'none' }] });
    await user.click(screen.getByRole('button', { name: SEND }));
    await user.click(await screen.findByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('draft');
    expect(w.sent.filter((c) => c.name === 'po_send')).toHaveLength(1);
  }, 40_000);

  it('neither is a double click on «Speichern», where the send comes up', async () => {
    const w = draft('refuse');
    const user = await open(w);
    await user.click(screen.getByRole('button', { name: M.add }));
    const qty = await screen.findByLabelText(de.po.field.qty);
    await user.clear(qty);
    await user.type(qty, '700');
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    // The send comes up in its place; pressed at once it does nothing, whichever of the two it is.
    await user.click(await waitFor(() => screen.getByRole('button', { name: new RegExp(`^(${SEND}|${M.sendAnyway})$`) })));
    await wait();
    expect(w.po(w.poId).po.status).toBe('draft');
    await user.click(screen.getByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('sent');
  }, 40_000);

  it('while TILL still reads whether the order is below, nothing can be sent', async () => {
    const w = draft('refuse');
    let go = () => {};
    w.net.holdAdvice = new Promise((r) => { go = r; });
    const user = await open(w);
    expect(screen.getByRole('button', { name: SEND })).toBeDisabled();
    go();
    // The press that was meant for the first button does not count on the second.
    await user.click(await screen.findByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('draft');
    await user.click(screen.getByRole('button', { name: M.sendAnyway }));
    await wait();
    expect(w.po(w.poId).po.status).toBe('sent');
  }, 40_000);
});

describe('«The row is the button»: an earlier price', () => {
  const PRICE = de.po.field.price;
  /** Bought at 0.17 and 0.18 here, at 0.24 elsewhere and at EUR 0.15 abroad. */
  function past(settings: Row = {}, prefs: Row = {}) {
    const w = book({ last_prices_shown: 5, learn_supplier_price: 'on_send', ...settings }, prefs);
    const here = w.contact('Verpackung Beispiel GmbH');
    const there = w.contact('Papeterie Beispiel');
    const itemId = w.item('Kaffeebeutel 250 g');
    w.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: TODAY });
    for (const [vendor, price, currency] of [[here, 17, 'CHF'], [here, 18, 'CHF'], [there, 24, 'CHF'], [there, 15, 'EUR']] as const) {
      w.call('po_send', { poId: w.order(vendor, [{ itemId, qty: 500, unitPriceRappen: price }], { currency }) });
    }
    return { ...w, here, itemId };
  }
  const form = async (w: ReturnType<typeof past>) => {
    const user = userEvent.setup();
    w.show();
    await wait();
    await user.click(screen.getAllByRole('button', { name: de.po.action.new })[0] as HTMLElement);
    const f = await screen.findByRole('form', { name: de.po.action.new });
    for (const [label, option] of [[de.po.field.supplier, 'Verpackung Beispiel GmbH'], [de.po.field.item, 'Kaffeebeutel 250 g']] as const) {
      await user.click(within(f).getAllByRole('combobox', { name: label })[0] as HTMLElement);
      await user.click(await screen.findByRole('option', { name: option }));
    }
    await wait();
    return user;
  };
  const field = () => screen.getByLabelText(PRICE) as HTMLInputElement;
  const list = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: L.title }));
    return screen.findByRole('region', { name: L.here });
  };
  const rowOf = (price: string) => screen.getByRole('button', { name: new RegExp(`^${price.replace('.', '\\.')} vom `) });
  const save = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: de.po.action.save }));
    await wait();
  };

  it('one press puts the price into the line and closes the list; the arrow takes it back, word and all', async () => {
    const w = past();
    const user = await form(w);
    await user.type(field(), '0.21');
    await list(user);
    await user.click(rowOf('CHF 0.18'));
    expect(field().value).toBe('0.18');
    expect(screen.queryByRole('region', { name: L.here })).toBeNull();
    await user.click(screen.getByRole('button', { name: L.takeBack }));
    expect(field().value).toBe('0.21');
    expect(button(L.takeBack)).toBeNull();
    await save(user);
    // The price the person typed is their word again.
    expect(w.sent.at(-1)?.input.lines[0]).toMatchObject({ unitPriceMicro: 210_000, priceStatement: { by: 'person' } });
  }, 40_000);

  it('a price taken over is nobody\'s new word: sent, it teaches the supplier\'s list nothing', async () => {
    const w = past();
    const user = await form(w);
    await user.type(field(), '0.21');
    await list(user);
    await user.click(rowOf('CHF 0.24'));
    await save(user);
    const line = w.sent.at(-1)?.input.lines[0];
    expect(line.unitPriceMicro).toBe(240_000);
    expect(line.priceStatement).toBeUndefined();
    await user.click(await screen.findByRole('button', { name: SEND }));
    await wait();
    expect(w.call('supplier_price_list', { itemId: w.itemId }).prices).toEqual([]);
  }, 40_000);

  it('a price in another currency is there to read, also after the order changed its currency', async () => {
    const w = past();
    const user = await form(w);
    await list(user);
    expect(screen.getByText('EUR 0.15').closest('button')).toBeNull();
    expect(screen.getByText(L.otherCurrency)).toBeInTheDocument();
    await user.click(rowOf('CHF 0.18'));
    await user.click(screen.getByRole('combobox', { name: de.po.d236.field.currency }));
    await user.click(await screen.findByRole('option', { name: 'EUR' }));
    // What stood there in francs does not come back into an order in euros.
    expect(button(L.takeBack)).toBeNull();
    await list(user);
    expect(screen.getByText('CHF 0.18').closest('button')).toBeNull();
    expect(rowOf('EUR 0.15')).toBeInTheDocument();
  }, 40_000);

  it('works with the keyboard: Tab walks the rows, Enter takes one, Tab past the last closes the list', async () => {
    const w = past();
    const user = await form(w);
    await list(user);
    await user.tab();
    expect(rowOf('CHF 0.18')).toHaveFocus();
    await user.tab();
    expect(rowOf('CHF 0.17')).toHaveFocus();
    await user.tab({ shift: true });
    await user.tab();
    await user.keyboard('{Enter}');
    expect(field().value).toBe('0.17');
    const trigger = screen.getByRole('button', { name: L.title });
    expect(trigger).toHaveFocus();
    await list(user);
    for (let i = 0; i < 4; i += 1) await user.tab();
    expect(screen.queryByRole('region', { name: L.here })).toBeNull();
    expect(trigger).toHaveFocus();
  }, 40_000);

  it('beside another unit the arrow is gone: the price before was another price', async () => {
    const w = past({ purchase_units: true, price_units: true });
    const user = await form(w);
    const unit = screen.getByLabelText(de.po.w3.field.purchaseUnit);
    const factor = screen.getByLabelText(de.po.w3.field.purchaseFactor);
    await user.type(unit, 'Karton');
    await user.type(factor, '12');
    await user.type(field(), '2.52');
    await wait();
    await list(user);
    await user.click(rowOf('CHF 2.16'));
    expect(button(L.takeBack)).not.toBeNull();
    await user.clear(unit);
    await user.clear(factor);
    expect(button(L.takeBack)).toBeNull();
    // The unit back, and it is the same price again.
    await user.type(unit, 'Karton');
    await user.type(factor, '12');
    expect(button(L.takeBack)).not.toBeNull();
    await user.click(screen.getByRole('combobox', { name: de.po.d236.field.priceUnit }));
    await user.click(await screen.findByRole('option', { name: de.po.d236.field.perUnits.replace('{n}', '100') }));
    expect(button(L.takeBack)).toBeNull();
  }, 40_000);

  it('another supplier leaves nothing of the one before to take back', async () => {
    const w = past();
    const user = await form(w);
    await list(user);
    await user.click(rowOf('CHF 0.18'));
    await user.click(screen.getAllByRole('combobox', { name: de.po.field.supplier })[0] as HTMLElement);
    await user.click(await screen.findByRole('option', { name: 'Papeterie Beispiel' }));
    expect(button(L.takeBack)).toBeNull();
  }, 40_000);

  it('typing over it leaves nothing to take back', async () => {
    const w = past();
    const user = await form(w);
    await list(user);
    await user.click(rowOf('CHF 0.18'));
    await user.type(field(), '5');
    expect(button(L.takeBack)).toBeNull();
  }, 40_000);

  it('is per the unit of the line: a carton of 12, and per hundred', async () => {
    const w = past({ purchase_units: true, price_units: true });
    const user = await form(w);
    await user.type(screen.getByLabelText(de.po.w3.field.purchaseUnit), 'Karton');
    await user.type(screen.getByLabelText(de.po.w3.field.purchaseFactor), '12');
    await wait();
    await list(user);
    await user.click(rowOf('CHF 2.16'));
    expect(field().value).toBe('2.16');
    await user.click(screen.getByRole('button', { name: L.takeBack }));
    await user.click(screen.getByRole('combobox', { name: de.po.d236.field.priceUnit }));
    await user.click(await screen.findByRole('option', { name: de.po.d236.field.perUnits.replace('{n}', '100') }));
    await wait();
    await list(user);
    await user.click(rowOf('CHF 2.16'));
    expect(field().value).toBe('216.00');
    await save(user);
    expect(w.call('po_list').pos[0].netRappen).toBe(216);
  }, 40_000);

  it('`read`: the list is there to read, as before', async () => {
    const w = past({}, { last_price_take: 'read' });
    const user = await form(w);
    await list(user);
    expect(within(screen.getByRole('dialog', { name: /^Letzte Preise/ })).queryAllByRole('button')).toEqual([]);
  }, 40_000);
});

describe('«Quantities in the agreement»: what is called off', () => {
  /** The same coffee twice at two prices, a second one, one used up, and a line of free text. */
  function agreement(prefs: Row = {}, more: Row = {}, settings: Row = {}) {
    const w = book({ blankets: true, purchase_units: true, ...settings }, prefs);
    const vendor = w.contact('Rohkaffee Muster AG');
    const [santos, sidamo, supremo] = ['Santos', 'Sidamo', 'Supremo'].map((n) => w.item(n, 'kg')) as [string, string, string];
    const poId = w.order(vendor, [
      { itemId: santos, qty: 1200, unitPriceRappen: 690 },
      { itemId: santos, qty: 300, unitPriceRappen: 720 },
      { itemId: sidamo, qty: 600.5, unitPriceRappen: 980 },
      { itemId: supremo, qty: 40, unitPriceRappen: 1140 },
      { description: 'Analyse der Ernte', qty: 2, unitPriceRappen: 18_000 },
    ], { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', ...more });
    w.call('po_send', { poId });
    const ids = w.po(poId).blanket.lines.map((l: Row) => l.blanketLineId) as string[];
    w.order(vendor, [{ itemId: supremo, qty: 40, blanketLineId: ids[3] }], { blanketId: poId });
    const callOffs = () => (w.call('po_list', { blanketId: poId }).pos as Row[]).map((p) => p.id as string);
    const before = new Set(callOffs());
    return { ...w, poId, ids, number: w.number(poId), made: () => callOffs().filter((id) => !before.has(id)) };
  }
  const start = async (w: ReturnType<typeof agreement>) => {
    const user = userEvent.setup();
    w.show();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    return user;
  };
  const fields = () => screen.getAllByRole('textbox', { name: new RegExp(`^${C.qtyOf.replace('{line}', '')}`) }) as HTMLInputElement[];

  it('orders the lines that have a quantity, each from its own agreement line, and shows what they cost', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here is the sum of what was typed, 724.90, exact to the Rappen; a skeleton does not carry it.
    const w = agreement();
    const user = await start(w);
    expect(fields().map((f) => f.value)).toEqual(['', '', '']);
    expect(screen.getByText(de.po.w3.blanket.state.used_up)).toBeInTheDocument();
    expect(screen.getByText(C.noItem)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: CREATE })).toBeDisabled();
    await user.type(fields()[1] as HTMLElement, '100');
    await user.type(fields()[2] as HTMLElement, '0,5');
    // 100 x 7.20 and 0.5 x 9.80.
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('CHF 724.90');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    const [id] = w.made();
    const made = w.po(id as string);
    expect(made.po).toMatchObject({ status: 'draft', netRappen: 72_490, blanketId: w.poId });
    expect(made.lines.map((l: Row) => [l.blanketLineId, l.qtyMilli])).toEqual([[w.ids[1], 100_000], [w.ids[2], 500]]);
    // The draft is open and leads back to its agreement.
    expect(screen.getByRole('dialog', { name: made.po.number })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: w.number }));
    expect(await screen.findByRole('dialog', { name: w.number })).toBeInTheDocument();
  }, 40_000);

  it('from the panel under its row it is one press too; a look at the agreement afterwards is a look', async () => {
    const w = agreement();
    const user = userEvent.setup();
    w.show(true);
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    await user.type(fields()[0] as HTMLElement, '10');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    const made = w.po(w.made()[0] as string);
    expect(made.lines.map((l: Row) => l.qty)).toEqual([10]);
    const drawer = await screen.findByRole('dialog', { name: made.po.number });
    await user.click(within(drawer).getByRole('button', { name: w.number }));
    await screen.findByRole('dialog', { name: w.number });
    expect(screen.queryAllByRole('textbox', { name: new RegExp(`^${C.qtyOf.replace('{line}', '')}`) })).toEqual([]);
  }, 40_000);

  it('«Alles» fills in what is left; more than that is said, taken back with one press, and never stopped', async () => {
    const w = agreement();
    const user = await start(w);
    await user.click(screen.getByRole('button', { name: C.all }));
    expect(fields().map((f) => f.value)).toEqual(['1200', '300', '600.5']);
    await user.clear(fields()[1] as HTMLElement);
    await user.type(fields()[1] as HTMLElement, '350');
    const over = screen.getByRole('button', { name: /50 kg zu viel/ });
    expect(over).toHaveTextContent('300 nehmen');
    await user.click(over);
    expect(fields()[1]?.value).toBe('300');
    await user.clear(fields()[0] as HTMLElement);
    await user.clear(fields()[2] as HTMLElement);
    await user.clear(fields()[1] as HTMLElement);
    await user.type(fields()[1] as HTMLElement, '350');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    expect(w.po(w.made()[0] as string).lines.map((l: Row) => l.qty)).toEqual([350]);
  }, 40_000);

  it('a quantity that does not read is never left out in silence; zero orders nothing', async () => {
    const w = agreement();
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    await user.type(fields()[1] as HTMLElement, '1x');
    expect(screen.getByRole('button', { name: CREATE })).toBeDisabled();
    expect(fields()[1]).toHaveAttribute('aria-invalid', 'true');
    await user.clear(fields()[1] as HTMLElement);
    await user.type(fields()[1] as HTMLElement, '0');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    expect(w.po(w.made()[0] as string).lines).toHaveLength(1);
  }, 40_000);

  it('two presses make one draft', async () => {
    const w = agreement();
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    await user.dblClick(screen.getByRole('button', { name: CREATE }));
    await wait();
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  it('what the save refuses is put right in the form, with the chosen lines in it', async () => {
    const w = agreement();
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    // The agreement is closed by somebody else in the meantime.
    w.call('po_close_short', { poId: w.poId });
    await user.click(screen.getByRole('button', { name: CREATE }));
    const form = await screen.findByRole('form', { name: de.po.action.new });
    expect((within(form).getByLabelText(de.po.field.qty) as HTMLInputElement).value).toBe('10');
    expect(screen.getByText(de.po.error.blanket_not_open)).toBeInTheDocument();
    expect(w.made()).toEqual([]);
    await waitFor(() => expect(w.sent).toHaveLength(1));
  }, 40_000);

  const KEPT = shell.shell.kept;
  const create = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
  };
  const lose = async (w: ReturnType<typeof agreement>, user: ReturnType<typeof userEvent.setup>, qty = '10') => {
    await user.clear(fields()[0] as HTMLElement);
    await user.type(fields()[0] as HTMLElement, qty);
    w.net.loseNext = 'po_upsert';
    await create(user);
  };

  it('an answer that got lost, twice: the head asks, and the same press finds the one draft', async () => {
    const w = agreement();
    const user = await start(w);
    await lose(w, user);
    expect(fields()[0]?.value).toBe('10');
    expect(screen.getByText(KEPT.unanswered)).toBeInTheDocument();
    w.net.loseNext = 'po_upsert';
    await create(user);
    expect(w.made()).toHaveLength(1);
    await create(user);
    expect(w.made()).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: w.po(w.made()[0] as string).po.number })).toBeInTheDocument();
    // The next call-off of the agreement is another entry.
    await user.click(screen.getByRole('button', { name: w.number }));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields().map((f) => f.value)).toEqual(['', '', '']);
    await user.type(fields()[0] as HTMLElement, '10');
    await create(user);
    expect(w.made()).toHaveLength(2);
  }, 40_000);

  it('a lost answer for everything that is left: the same press still finds the draft', async () => {
    const w = agreement();
    const user = await start(w);
    await user.click(screen.getByRole('button', { name: C.all }));
    w.net.loseNext = 'po_upsert';
    await create(user);
    await create(user);
    expect(w.made()).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: w.po(w.made()[0] as string).po.number })).toBeInTheDocument();
  }, 40_000);

  it('other quantities after a lost answer write nothing until the person says that it is another one', async () => {
    const w = agreement();
    const user = await start(w);
    await lose(w, user);
    await user.clear(fields()[0] as HTMLElement);
    await user.type(fields()[0] as HTMLElement, '12');
    await create(user);
    expect(w.made()).toHaveLength(1);
    expect(fields()[0]?.value).toBe('12');
    await user.click(screen.getByRole('button', { name: KEPT.asNew }));
    await create(user);
    expect(w.made().map((id) => w.po(id).lines[0].qty).sort()).toEqual([10, 12]);
  }, 40_000);

  it('the question stays when the page is left, and with another call-off in between', async () => {
    const w = agreement();
    const user = await start(w);
    await lose(w, user);
    // The browser is closed and opened again.
    cleanup();
    thisWindow.anew();
    w.show();
    await user.click(await screen.findByText(w.number));
    expect(await screen.findByText(KEPT.unanswered)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields()[0]?.value).toBe('10');
    await create(user);
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  it('a kept quantity goes out as it is shown: a line used up meanwhile takes none and sends none', async () => {
    const w = agreement();
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    await user.type(fields()[2] as HTMLElement, '600.5');
    cleanup();
    const rest = w.po(w.poId).lines[2] as Row;
    const other = w.order(w.po(w.poId).po.supplierContactId, [{ itemId: rest.itemId, qty: 600.5, blanketLineId: w.ids[2] }], { blanketId: w.poId });
    w.show();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields().map((f) => f.value)).toEqual(['10', '']);
    await create(user);
    const made = w.made().filter((id) => id !== other);
    expect(made.map((id) => w.po(id).lines.map((l: Row) => l.qty))).toEqual([[10]]);
  }, 40_000);

  it('in the order form a call-off is one entry too', async () => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    const save = async () => {
      await user.click(screen.getByRole('button', { name: de.po.action.save }));
      await wait();
    };
    w.net.loseNext = 'po_upsert';
    await save();
    expect(screen.getByText(KEPT.unanswered)).toBeInTheDocument();
    w.net.loseNext = 'po_upsert';
    await save();
    await save();
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  it('the form closes with the answer, not after the list: no second press, no second draft', async () => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    w.net.listAfter = 1500;
    await user.dblClick(screen.getByRole('button', { name: de.po.action.save }));
    await wait(150);
    expect(screen.queryByRole('button', { name: de.po.action.save })).toBeNull();
    await wait(2000);
    expect(w.made()).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: w.po(w.made()[0] as string).po.number })).toBeInTheDocument();
  }, 40_000);

  const SAVE = de.po.action.save;
  const qtyInForm = () => screen.getAllByLabelText(de.po.field.qty)[0] as HTMLInputElement;
  const retype = async (user: ReturnType<typeof userEvent.setup>, value: string) => {
    await user.clear(qtyInForm());
    await user.type(qtyInForm(), value);
  };

  it('closed and opened again during a slow save, the form goes with the answer: one draft, and it opens', async () => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    w.net.saveAfter = 1500;
    w.net.listAfter = 600;
    await user.click(screen.getByRole('button', { name: SAVE }));
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(screen.getByRole('button', { name: SAVE })).toBeInTheDocument();
    await wait(1800);
    expect(screen.queryByRole('button', { name: SAVE })).toBeNull();
    await wait(1500);
    expect(w.made()).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: w.po(w.made()[0] as string).po.number })).toBeInTheDocument();
  }, 40_000);

  it('lines changed while the save is on its way stay, and are not saved as another order unasked', async () => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    w.net.saveAfter = 1200;
    await user.click(screen.getByRole('button', { name: SAVE }));
    await retype(user, '33');
    await wait(2000);
    expect(qtyInForm().value).toBe('33');
    expect(screen.getByText(KEPT.unanswered)).toBeInTheDocument();
    w.net.saveAfter = 0;
    await user.click(screen.getByRole('button', { name: SAVE }));
    await wait();
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  it('a form closed with changed lines is found again, after a refusal in the agreement too; «Verwerfen» goes back to the quantities', async () => {
    const w = agreement({}, {}, { allow_reopen: true });
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    w.call('po_close_short', { poId: w.poId });
    await create(user);
    await screen.findByRole('form', { name: de.po.action.new });
    await retype(user, '11');
    w.call('po_reopen', { poId: w.poId, reason: 'Muster' });
    cleanup();
    thisWindow.anew();
    w.show();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(qtyInForm().value).toBe('11');
    await user.click(screen.getByRole('button', { name: de.po.action.discard }));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields()[0]?.value).toBe('10');
  }, 40_000);

  it('a price proposed while the save is out does not turn a plain save into a question', async () => {
    const w = agreement({ call_off_in: 'form' });
    w.net.suggestAfter = 1500;
    w.net.saveAfter = 2500;
    const user = await start(w);
    await user.click(screen.getByRole('button', { name: SAVE }));
    await wait(3500);
    expect(w.made()).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: w.po(w.made()[0] as string).po.number })).toBeInTheDocument();
  }, 40_000);

  it('after a refusal the form asks again for the price that came while the save was out', async () => {
    const w = agreement({ call_off_in: 'form' }, {}, { order_hold: 'send' });
    w.net.suggestAfter = 1500;
    w.net.saveAfter = 2500;
    const user = await start(w);
    w.call('po_hold', { poId: w.poId, reason: 'Muster' });
    await user.click(screen.getByRole('button', { name: SAVE }));
    w.call('po_release', { poId: w.poId });
    await wait(3000);
    expect(screen.getByText(de.po.error.agreement_on_hold)).toBeInTheDocument();
    const price = () => screen.getAllByLabelText(de.po.field.price)[0] as HTMLInputElement;
    expect(price().placeholder).not.toContain('6.90');
    await wait(1500);
    expect(price().placeholder).toContain('6.90');
  }, 40_000);

  it.each(['slow', 'lost'])('«Verwerfen» while the save is %s forgets no question: called off again, there is one draft', async (how) => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    if (how === 'slow') w.net.saveAfter = 1200;
    else w.net.loseNext = 'po_upsert';
    await user.click(screen.getByRole('button', { name: SAVE }));
    await user.click(screen.getByRole('button', { name: de.po.action.discard }));
    await wait(1800);
    w.net.saveAfter = 0;
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(screen.getByText(KEPT.unanswered)).toBeInTheDocument();
    const save = screen.queryByRole('button', { name: SAVE });
    if (save !== null) await user.click(save);
    await wait();
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  it('lines nobody changed are proposed anew from what is left', async () => {
    const w = agreement({ call_off_in: 'form' });
    const user = await start(w);
    expect(qtyInForm().value).toBe('1200');
    await user.keyboard('{Escape}');
    w.order(w.po(w.poId).po.supplierContactId, [{ itemId: w.po(w.poId).lines[0].itemId, qty: 200, blanketLineId: w.ids[0] }], { blanketId: w.poId });
    cleanup();
    w.show();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(qtyInForm().value).toBe('1000');
  }, 40_000);

  it('an edit closed during its save never offers the state from before', async () => {
    const w = book();
    const itemId = w.item('Santos', 'kg');
    const poId = w.order(w.contact('Rohkaffee Muster AG'), [{ itemId, qty: 5, unitPriceRappen: 690 }]);
    const user = userEvent.setup();
    w.show();
    const more = () => screen.findByRole('button', { name: de.po.action.more.replace('{number}', w.number(poId)) });
    await user.click(await screen.findByText(w.number(poId)));
    await user.click(await more());
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    await retype(user, '6');
    w.net.saveAfter = 1000;
    w.net.listAfter = 1000;
    await user.click(screen.getByRole('button', { name: SAVE }));
    await user.keyboard('{Escape}');
    await wait(300);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(await more());
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    expect(qtyInForm().value).toBe('6');
  }, 40_000);

  it('a slow save never swallows or closes the next form', async () => {
    const w = book();
    const vendor = w.contact('Rohkaffee Muster AG');
    const itemId = w.item('Santos', 'kg');
    const [a, b] = [5, 7].map((qty) => w.order(vendor, [{ itemId, qty, unitPriceRappen: 690 }])) as [string, string];
    const user = userEvent.setup();
    w.show();
    const edit = async (id: string, qty: string) => {
      await user.click(await screen.findByText(w.number(id)));
      await user.click(await screen.findByRole('button', { name: de.po.action.more.replace('{number}', w.number(id)) }));
      await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
      await retype(user, qty);
    };
    const save = () => user.click(screen.getByRole('button', { name: SAVE }));
    w.net.saveAfter = 3000;
    await edit(a, '6');
    await save();
    await user.keyboard('{Escape}');
    await edit(b, '70');
    // The answer of the first save comes while the second form stands.
    await wait(3500);
    expect(w.po(a).lines[0].qty).toBe(6);
    expect(qtyInForm().value).toBe('70');
    w.net.saveAfter = 0;
    await save();
    await wait();
    expect(w.po(b).lines[0].qty).toBe(70);
  }, 40_000);

  it('a draft one deletes oneself is gone without a complaint', async () => {
    const w = agreement({}, {}, { allow_delete_draft: true });
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    await create(user);
    await user.click(await screen.findByRole('button', { name: de.po.action.more.replace('{number}', w.po(w.made()[0] as string).po.number) }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.w3.action.delete }));
    await wait();
    expect(w.made()).toEqual([]);
    expect(screen.queryByText(new RegExp(de.po.error.not_found))).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  }, 40_000);

  it('a draft of a lost answer that somebody deleted is said to be gone', async () => {
    const w = agreement({}, {}, { allow_delete_draft: true });
    const user = await start(w);
    await lose(w, user);
    w.call('po_delete', { poId: w.made()[0] as string });
    await create(user);
    expect(w.made()).toHaveLength(0);
    expect(await screen.findByText(de.po.error.not_found)).toBeInTheDocument();
  }, 40_000);

  it('a refusal keeps the quantities in the agreement when the form is closed', async () => {
    const w = agreement({}, {}, { order_hold: 'send' });
    const user = await start(w);
    await user.type(fields()[0] as HTMLElement, '10');
    w.call('po_hold', { poId: w.poId, reason: 'Muster' });
    await create(user);
    const form = await screen.findByRole('form', { name: de.po.action.new });
    expect(form).toBeInTheDocument();
    await user.keyboard('{Escape}');
    w.call('po_release', { poId: w.poId });
    cleanup();
    w.show();
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields()[0]?.value).toBe('10');
    await create(user);
    expect(w.made()).toHaveLength(1);
  }, 40_000);

  /** D02 7h: the agreement's lines name places; `linePlaces` is the setting while the page is used. */
  function placed(linePlaces: boolean) {
    const w = agreement({}, {}, { line_places: true });
    const [nord, sued] = ['Lager Nord', 'Lager Süd'].map((name) => w.call('stock_location_upsert', { name }).location.id as string) as [string, string];
    const amendmentId = w.call('po_amendment_start', { poId: w.poId, reason: 'Filialen' }).amendment.id as string;
    w.call('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: w.ids[0], locationId: nord }, { op: 'change', poLineId: w.ids[1], locationId: sued }] });
    w.call('po_amendment_apply', { amendmentId });
    if (!linePlaces) w.call('settings_set', { key: 'purchasing.line_places', value: false });
    return { ...w, nord, sued };
  }
  const agreedSays = (n: number, place: string) => de.po.fill.agreedPlace.replace('{n}', String(n)).replace('{value}', place);

  it('a call-off takes the agreed place along; moved away, the order says what was agreed', async () => {
    const w = placed(true);
    const user = await start(w);
    expect(fields()[1]?.getAttribute('aria-label')).toContain('Lager Süd');
    await user.type(fields()[1] as HTMLElement, '100');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    const [id] = w.made() as [string];
    expect(w.po(id).lines.map((l: Row) => [l.locationId, l.agreedPlaceDiffers])).toEqual([[w.sued, false]]);
    expect(screen.queryByText(agreedSays(1, 'Lager Süd'))).toBeNull();
    w.call('po_upsert', { poId: id, lines: [{ ...w.po(id).lines[0], locationId: w.nord }] });
    cleanup();
    w.show();
    await user.click(await screen.findByText(w.po(id).po.number as string));
    expect(await screen.findByText(agreedSays(1, 'Lager Süd'))).toBeInTheDocument();
  }, 40_000);

  it('with the setting off nothing is taken along, no place is promised, and the order says what was agreed', async () => {
    const w = placed(false);
    const user = await start(w);
    expect(fields()[1]?.getAttribute('aria-label')).not.toContain('Lager Süd');
    await user.type(fields()[1] as HTMLElement, '100');
    await user.click(screen.getByRole('button', { name: CREATE }));
    await wait();
    const [id] = w.made() as [string];
    expect(w.po(id).lines[0].locationId).toBeUndefined();
    expect(screen.getByText(agreedSays(1, 'Lager Süd'))).toBeInTheDocument();
  }, 40_000);

  it('the form of a drafted agreement has no field for its places and keeps them', async () => {
    const w = placed(true);
    const itemId = w.item('Huila', 'kg');
    const poId = w.order(w.po(w.poId).po.supplierContactId, [{ itemId, qty: 5, unitPriceRappen: 690, locationId: w.nord }], { kind: 'blanket' });
    const user = userEvent.setup();
    w.show();
    await user.click(await screen.findByText(w.po(poId).po.number));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    expect(screen.queryByRole('combobox', { name: de.po.w3.field.linePlace })).toBeNull();
    await user.click(await screen.findByRole('button', { name: de.po.action.save }));
    await wait();
    expect(w.po(poId).lines[0].locationId).toBe(w.nord);
    expect(screen.queryByText(/Lieferort .* entfernt/)).toBeNull();
  }, 40_000);

  const edit = async (user: ReturnType<typeof userEvent.setup>, number: string) => {
    await user.click(await screen.findByText(number));
    await user.click(await screen.findByRole('button', { name: /Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: de.po.d236.action.edit }));
    if (screen.queryByRole('combobox', { name: de.po.w3.field.deliverToKind }) === null) await user.click(await screen.findByRole('button', { name: de.po.d236.action.moreFields }));
  };
  const goesTo = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(screen.getByRole('combobox', { name: de.po.w3.field.deliverToKind }));
    await user.click(await screen.findByRole('option', { name }));
  };

  it.each([['an agreement, whose form has no field for it', true], ['an ordinary order with the setting off', false]])('a customer picked by mistake and taken back keeps the place of %s', async (_name, blanket) => {
    const w = placed(true);
    const poId = w.order(w.po(w.poId).po.supplierContactId, [{ itemId: w.item('Huila', 'kg'), qty: 5, unitPriceRappen: 690, locationId: w.nord }], blanket ? { kind: 'blanket' } : {});
    if (!blanket) w.call('settings_set', { key: 'purchasing.line_places', value: false });
    const user = userEvent.setup();
    w.show();
    await edit(user, w.po(poId).po.number as string);
    await goesTo(user, de.po.w3.deliverTo.customer);
    expect(screen.queryByRole('combobox', { name: de.po.w3.field.linePlace })).toBeNull();
    await goesTo(user, de.po.w3.deliverTo.own);
    await user.click(await screen.findByRole('button', { name: de.po.action.save }));
    await wait();
    expect(w.po(poId).lines[0].locationId).toBe(w.nord);
  }, 40_000);

  it('a call-off that went to a customer: back to the own address the form says the agreed place at once; another item takes the filled place out', async () => {
    const w = placed(true);
    const src = w.po(w.poId);
    const poId = w.order(src.po.supplierContactId, [{ itemId: src.lines[0].itemId, qty: 5, blanketLineId: w.ids[0] }], { blanketId: w.poId, deliverToKind: 'customer', deliverToContactId: w.contact('Beispiel Bau AG') });
    const user = userEvent.setup();
    w.show();
    await edit(user, w.po(poId).po.number as string);
    expect(screen.queryByText(agreedSays(1, 'Lager Nord'))).toBeNull();
    await goesTo(user, de.po.w3.deliverTo.own);
    expect(await screen.findByText(agreedSays(1, 'Lager Nord'), {}, { timeout: 4000 })).toBeInTheDocument();
    cleanup();
    const other = w.order(src.po.supplierContactId, [{ itemId: src.lines[0].itemId, qty: 5, blanketLineId: w.ids[0], locationId: w.nord }], { blanketId: w.poId });
    w.show();
    await edit(user, w.po(other).po.number as string);
    expect(screen.getByRole('combobox', { name: de.po.w3.field.linePlace })).toHaveTextContent('Lager Nord');
    await user.click(screen.getByRole('combobox', { name: de.po.field.item }));
    await user.click(await screen.findByRole('option', { name: 'Sidamo' }));
    expect(screen.getByRole('combobox', { name: de.po.w3.field.linePlace })).toHaveTextContent(de.po.w3.field.placeOfOrder);
  }, 40_000);

  it('the first field has the focus, two lines of one item have two names, and a drawer closed by mistake keeps the quantities', async () => {
    const w = agreement();
    const user = await start(w);
    expect(fields()[0]).toHaveFocus();
    const names = fields().map((f) => f.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(3);
    await user.type(fields()[1] as HTMLElement, '25');
    await user.keyboard('{Escape}');
    await user.click(await screen.findByText(w.number));
    await user.click(await screen.findByRole('button', { name: C.start }));
    expect(fields().map((f) => f.value)).toEqual(['', '25', '']);
  }, 40_000);

  it.each([['form', true], ['agreement', false]])('an agreement with nothing left: %s offers it %s', async (way, offered) => {
    const w = book({ blankets: true }, { call_off_in: way });
    const vendor = w.contact('Rohkaffee Muster AG');
    const itemId = w.item('Santos', 'kg');
    const poId = w.order(vendor, [{ itemId, qty: 5, unitPriceRappen: 690 }], { kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31' });
    w.call('po_send', { poId });
    w.order(vendor, [{ itemId, qty: 5 }], { blanketId: poId });
    w.show();
    await userEvent.click(await screen.findByText(w.number(poId)));
    await wait();
    expect(button(C.start) !== null).toBe(offered);
  }, 40_000);

  it('an expired agreement offers nothing', async () => {
    const w = agreement();
    w.show();
    await screen.findByText(w.number);
    cleanup();
    const past = book({ blankets: true });
    const itemId = past.item('Santos', 'kg');
    const poId = past.order(past.contact('Rohkaffee Muster AG'), [{ itemId, qty: 5, unitPriceRappen: 690 }], { kind: 'blanket', validFrom: '2020-01-01', validTo: '2020-12-31' });
    past.call('po_send', { poId });
    past.show();
    await userEvent.click(await screen.findByText(past.number(poId)));
    await wait();
    expect(button(C.start)).toBeNull();
  }, 40_000);
});
