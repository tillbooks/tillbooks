/**
 * The agent panel on the REAL engine (root `dist/`, built first; US-D00.80, .81): every question and answer goes through `handleRest`.
 * The book is `app/test-support/itemBook.mjs`, invented, with an order to deliver and an order at a supplier.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { itemBook } from '../../../../../test-support/itemBook.mjs';
import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import de from './messages.de-CH.json';
import en from './messages.en.json';
import page from '../messages.de-CH.json';
import item from '../../messages.de-CH.json';
import itemEn from '../../messages.en.json';
import pageEn from '../messages.en.json';
import reorder from '../../../Requisitions/messages.de-CH.json';
import reorderEn from '../../../Requisitions/messages.en.json';
import { CapabilitiesProvider } from '../../../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import { PrefsProvider } from '../../../../lib/prefs';
import { ItemsSurface } from '../../index';
import { ITEM_STATEMENTS, type ItemStatement, type ValueOf } from '../../../../../../src/core/agent/itemStatements.js';
import { PRICE_REFUSALS } from '../../../../../../src/core/sales/itemUnitMovesRows.js';
import units from '../einheiten/messages.de-CH.json';
import { AgentDock } from '../../../../app/agent/AgentDock';
import { hears } from '../../../../app/agent/find';
import { AgentProvider } from '../../../../app/agent/store';
import { ASKABLE, inRows, SUGGESTED, type Askable } from './words';

type Row = Record<string, unknown>;
/** Each row with values that are all different (11, 22, 33 in the order of the statement): two figures that change places show here. */
const ROWS: Record<string, string> = {
  nothing_found: 'Dazu hat TILL nichts gefunden.',
  on_hand: 'Am Lager | 11 m',
  blocked: 'Gesperrt | 11 m',
  usable: 'Verwendbar | 11 m',
  reserved: 'Reserviert | 11 m',
  reservation_off: 'Reserviert | nicht geführt',
  free: 'Frei | 11 m',
  on_order: 'Bestellt | 11 m',
  in_inspection: 'Eingang in Prüfung | 11 m',
  place_stock: 'Chur, Fach 11 | 22 m',
  place_blocked: 'Chur, Fach 11 | 22 m | gesperrt',
  blocked_part: 'Chur, Fach 11 | 33 m | zurückgehalten',
  blocked_lot: 'Chur, Fach 22 | 44 m | Muster 11, zurückgehalten',
  waits_until: 'Muster 11 Muster 22 | 33 m | fällig 15.04.2027',
  waits_ordered: 'Muster 11 Muster 22 | 33 m | vom 15.04.2027',
  arrives_by: 'Muster 22 Muster 11 | 33 m | erwartet 15.04.2027',
  arrives_late: 'Muster 22 Muster 11 | 33 m | überfällig seit 15.04.2027',
  arrives_undated: 'Muster 22 Muster 11 | 33 m | ohne Termin',
  inspected: 'Muster 11 | 22 m | eingegangen 15.03.2027',
  inspected_blocked: 'Muster 11 | 22 m | eingegangen 15.03.2027, Los gesperrt',
  draft_by: 'Muster 22 Muster 11 | 33 m | Entwurf, 15.04.2027',
  draft_undated: 'Muster 22 Muster 11 | 33 m | Entwurf',
  booked_on: 'Später gebucht | +11 m | 15.02.2027',
  default_bin: 'Stammplatz | Chur, Fach 11',
  site_records_off: 'Stammplatz | nicht geführt',
  at_place: '# Chur, Fach 11',
  at_all: '# Alle Orte',
  need: 'Bedarf | 11 m',
  proposed: 'Vorschlag | 11 m',
  proposed_packs: 'Vorschlag | 11 m | 22 Muster 33',
  proposed_from: 'Lieferant | Muster 11',
  proposed_value: 'Betrag | CHF 11.00',
  booked_later: 'Später gebucht | +11 m',
  booked_later_blocked: 'Davon gesperrt | +11 m',
  coming: 'Bestellt | 11 m',
  coming_draft: 'Davon Entwurf | 11 m',
  coming_inspection: 'Davon in Prüfung | 11 m',
  inspection_beside: 'Eingang in Prüfung | 11 m | nicht in «Bestellt»',
  reorder_point: 'Meldebestand | 11 m',
  safety_on_top: 'Sicherheitsbestand | 11 m | zusätzlich zum Meldebestand',
  safety_inside: 'Sicherheitsbestand | 11 m | im Meldebestand enthalten',
  min_order: 'Mindestbestellmenge | 11 m',
  max_stock: 'Höchstbestand | 11 m',
  order_multiple: 'Bestellvielfaches | 11 m',
  no_buying: 'Einkaufssperre | gesperrt',
  not_kept: 'Lagerart | Hier nicht geführt',
  warehouse_archived: 'Lager | archiviert',
  no_place: 'Lagerplatz | keiner aktiv',
  passed_over: 'Ausgeblendet bis | 15.01.2027',
  per_order: 'Einkauf | Pro Auftrag',
  archived: 'Status | archiviert',
  lead: 'Muster 11 | 22 Tage',
  lead_from: 'Muster 11 | 33 Tage | ab 22 m',
  lead_open: 'Muster 11 | keine Angabe',
  lead_open_from: 'Muster 11 | keine Angabe | ab 22 m',
  lead_warehouse: 'Chur, Fach 11 | 22 Tage | eigene Lieferzeit',
  offer: 'Muster 11 | CHF 22.00 je Rolle (25 m)',
  offer_from: 'Muster 11 | CHF 33.00 je Rolle (25 m) | ab 22 m',
  list_price: 'Listenpreis | CHF 11.00 je Rolle (25 m)',
  unit_cost: 'Einstand | CHF 11.00 je Rolle (25 m)',
  unit_cost_below: 'Einstand | unter CHF 11.00 je Rolle (25 m)',
  stock_value: 'Lagerwert | CHF 11.00',
  value_uncosted: 'Ohne Einstand | 11 m | im Lagerwert nicht enthalten',
  value_in_doubt: 'Lagerwert | CHF 11.00 | unsicher: mehr abgegangen als mit Einstand da war',
  value_unknown: 'Lagerwert | unbekannt',
  typed_cost: 'Einstandspreis | CHF 11.00 je Rolle (25 m)',
  turnover: 'Umsatz netto | CHF 11.00 | 2026',
  turnover_costed: 'Davon mit Einstand | CHF 11.00 | 2026',
  margin: 'Marge | 11.0 % | CHF 22.00, 2026',
  margin_money: 'Marge | CHF 11.00 | 2026',
  uncosted_lines: 'Zeilen ohne Einstand | 11 | Muster 22, 2026',
  category_item: 'Muster 11 Muster 22',
  category_more: 'Weitere | 11',
  main_unit: 'Haupteinheit | Einheit 11',
  holds: 'Einheit 11 | 22/7 m',
  holds_since: 'Einheit 11 | 22/7 m | seit 15.03.2027',
  holds_from: 'Einheit 11 | 22/7 m | ab 15.03.2027',
  in_main: '11 Einheit 22 | 33/7 m | am 15.04.2027',
  counted_in: '11 Einheit 22 | 33 Einheit 44 | Rest 55/7 m, am 15.06.2027',
  bar_code: 'Einheit 11 | Muster 22',
  bar_code_none: 'Einheit 11 | kein Strichcode',
  supplier_pack: 'Muster 11 | Einheit 22 | 33/7 m, am 15.04.2027',
  supplier_single: 'Muster 11 | ohne Gebinde | am 15.02.2027',
  price_on: 'Für alle Kunden | CHF 11.00 je Rolle (25 m) | am 15.02.2027',
  price_of: '11 Einheit 22 | CHF 33.00 | am 15.04.2027',
  price_stated: 'Der Preis ist | CHF 11.00 je Rolle (25 m) | Einheit 22 zu 33/7 m',
  price_refused: 'Für alle Kunden je Einheit 11 | kein ganzer Rappen | am 15.02.2027',
  on_hand_in: 'in Einheit 11 | 22 | Rest 33/7 m',
  size_changes: 'Einheit 11 | 22/7 m → 33/7 m | ab 15.04.2027',
  price_moves: 'Liste 11 (KABEL, Gross) | CHF 55.00 (Andere 55, Preis der Teile, nur je 55 Einheit 55) → CHF 66.00 (Andere 66, Preis der Teile, nur je 66 Einheit 66) | je Einheit 33, Menge 22 bis unter 23 Einheit 22, umgerechnet aus Einheit 44, ab 15.07.2027',
  pack_on_day: 'Muster 11 | Einheit 22 33/7 m | gleich gross, seit 15.04.2027, ab 15.06.2027',
  written_line: 'Offerte Offerte Muster 44 | 77 Einheit 88 | Muster 55, je 99/7 m, Offerte, 15.06.2027, ab 15.01.2027',
  set_moves: 'Muster 11 | Set, Preis ändert mit | ab 15.03.2027',
  payers_more: 'Weitere Preise | 11 | nicht gerechnet, ab 15.02.2027',
  written_more: 'Offene Zeilen | 22 von 11 gezeigt | ab 15.03.2027',
  written_withheld: 'Aufträge und Serien | nicht sichtbar | ab 15.01.2027',
};
/** The label a page shows for the same figure: the panel has no word of its own for it. */
const SAME_WORD: Record<string, string> = {
  on_hand: 'itemPage.stock.onHand', default_bin: 'itemPage.field.stock.default_bin', reorder_point: 'item.sites.field.reorderPointQty', safety_on_top: 'item.sites.field.safetyStockQty', safety_inside: 'item.sites.field.safetyStockQty', not_kept: 'item.sites.stockType', warehouse_archived: 'item.sites.warehouse', margin_money: 'item.figures.margin', min_order: 'item.sites.field.minOrderQty',
  proposed: 'requisitions.reorder.col.qty', proposed_packs: 'requisitions.reorder.col.qty', proposed_value: 'requisitions.reorder.col.price', coming: 'requisitions.reorder.col.incoming', on_order: 'requisitions.reorder.col.incoming',
  max_stock: 'requisitions.reorder.max', order_multiple: 'requisitions.reorder.multiple', per_order: 'requisitions.reorder.buyOnOrder', no_buying: 'item.sites.purchaseBlock', proposed_from: 'itemPage.buy.supplier',
  list_price: 'itemPage.field.sales.list_price', unit_cost: 'itemPage.cost.unit', unit_cost_below: 'itemPage.cost.unit', stock_value: 'itemPage.cost.value', value_in_doubt: 'itemPage.cost.value', value_unknown: 'itemPage.cost.value',
  typed_cost: 'itemPage.field.cost.typed_cost', turnover: 'item.figures.turnover', margin: 'itemPage.field.own.margin', archived: 'itemPage.field.base.draft',
};
let book: ReturnType<typeof itemBook>;
let between: ((action: string, input: Row) => RestResponse | undefined) | null;
let asked: Row[];

beforeAll(() => void itemBook(), 90_000);
beforeEach(() => {
  book = itemBook();
  between = null;
  asked = [];
});
afterEach(cleanup);

const transport: Transport = async (action, input) => {
  const first = between?.(action, input as Row);
  if (first !== undefined) return first;
  const res = book.rest(action, input as Row) as unknown as RestResponse;
  if (action === 'item_answer') asked.push(res.body as unknown as Row);
  return res;
};
function Where() {
  const at = useLocation();
  return <output data-testid="where">{at.pathname + at.search}</output>;
}
const open = (path = `/items/${book.items.cable}`) =>
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <AgentProvider>
                  <main>
                    <Routes>
                      <Route path="/items/*" element={<ItemsSurface />} />
                      <Route path="*" element={null} />
                    </Routes>
                  </main>
                  <AgentDock />
                </AgentProvider>
                <Where />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
/** An order for more than is there, and goods on their way. */
function sellAndBuy() {
  const { salesOrder } = book.run('sales_order_create', { contactId: book.customers[0], expectedOn: '2026-12-29', lines: [{ itemId: book.items.cable, quantityMilli: 135000 }] }) as { salesOrder: { id: string } };
  book.run('sales_order_confirm', { salesOrderId: salesOrder.id });
  const { poId } = book.run('po_upsert', { supplierContactId: book.suppliers[0], expectedOn: '2027-01-08', lines: [{ itemId: book.items.cable, qty: 300, unitPriceRappen: 84 }] }) as { poId: string };
  book.run('po_send', { poId });
}
const panel = () => screen.getByRole('complementary', { name: 'Agent' });
const show = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Agent' }));
  await within(panel()).findAllByRole('button', { name: /\?$/ });
};
/** The rows of an answer as they stand: label | figure | note, a heading with a # before it. */
const figures = (at: HTMLElement) => [...at.querySelectorAll('.iask-fig, .iask-head')].map((x) => (x.matches('.iask-head') ? `# ${x.textContent}` : [[...(x.querySelector('.iask-fig__label')?.childNodes ?? [])].filter((c) => !(c instanceof HTMLElement && c.matches('.iask-fig__note'))).map((c) => c.textContent).join(''), x.querySelector('.iask-fig__value')?.textContent, x.querySelector('.iask-fig__note')?.textContent].filter((c) => c != null).join(' | ')).replace(/\u00a0/g, ' '));
/** The newest answer stands on top, as on the picked page. */
const newest = () => panel().querySelector<HTMLElement>('.iask-talk > li')!;
const ask = async (question: string) => {
  await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), question.replace(/[?]/g, ''));
  await userEvent.click(await within(panel()).findByRole('button', { name: question }));
  await waitFor(() => expect(newest().querySelector('.iask-answer')).not.toBeNull());
  return newest();
};

describe('the agent panel', () => {
  it('opens beside the item with the search in hand and suggests what the tab is about', async () => {
    open();
    await show();
    expect(within(panel()).getByRole('textbox', { name: 'Frage' })).toHaveFocus();
    expect(panel()).toHaveTextContent('K-3150 Kabel 3 × 1.5');
    const chips = () => within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((b) => b.textContent);
    // What TILL works out about the item comes first; the page's own explanations follow.
    // Three stand there; the last place is the page's own.
    expect(chips().slice(0, 2)).toEqual(['Muss ich bestellen?', 'Wie hoch ist der Listenpreis?']);
    expect(chips()).toHaveLength(3);
    await userEvent.click(screen.getByRole('tab', { name: 'Einkauf' }));
    await waitFor(() => expect(chips().slice(0, 2)).toEqual(['Was kostet er bei den Lieferanten?', 'Wie lang ist die Lieferzeit?']));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
  });

  it('answers with the figures of the engine, each under the word of the page', async () => {
    open();
    await show();
    expect(figures(await ask('Wo liegt der Bestand?'))).toContain('Winterthur, Gestell A, Fach 3 | 83 m');
    expect(figures(await ask('Wie hoch ist der Listenpreis?'))).toEqual(['Listenpreis | CHF 1.50 je m']);
    // The price that is over is no offer of today.
    expect(figures(await ask('Was kostet er bei den Lieferanten?'))).toEqual(['Beispiel Draht GmbH | CHF 0.76 je m', 'Muster Kabel AG | CHF 0.84 je m']);
    expect(figures(await ask('Wie lang ist die Lieferzeit?'))).toContain('Muster Kabel AG | 14 Tage');
    expect(figures(await ask('Wie hoch ist der Einstand?')).slice(0, 3)).toEqual(['Am Lager | 115 m', 'Einstand | CHF 0.80 je m', 'Lagerwert | CHF 92.00']);
    expect(figures(await ask('Wie hoch ist die Marge?'))).toEqual(['Umsatz netto | CHF 660.00 | 2026', 'Marge | 46.7 % | CHF 308.00, 2026']);
    expect(figures(await ask('Muss ich bestellen?'))).toEqual(['Vorschlag | 0 m', 'Am Lager | 115 m', 'Reserviert | 0 m', 'Frei | 115 m', 'Bestellt | 0 m', 'Meldebestand | 60 m']);
    expect(figures(await ask('Was ist der Stammplatz?'))).toEqual(['Stammplatz | Winterthur, Gestell A, Fach 3']);
    // Nothing is blocked, and that is a figure.
    expect(figures(await ask('Was ist gesperrt?'))).toEqual(['Gesperrt | 0 m']);
    expect(asked.every((a) => a.ok === true)).toBe(true);
  });

  it('says why nothing is free, and who waits, once more is promised than is there', async () => {
    sellAndBuy();
    open();
    await show();
    const why = await ask('Warum ist der freie Bestand unter null?');
    expect(figures(why)).toEqual(['Am Lager | 115 m', 'Gesperrt | 0 m', 'Verwendbar | 115 m', 'Reserviert | 135 m', 'Frei | −20 m']);
    // What is below zero is red (S11).
    expect([...why.querySelectorAll('.iask-below')].map((x) => x.textContent)).toEqual(['−20\u00a0m']);
    // Asked once, it is no suggestion any more.
    expect(within(within(panel()).getByRole('list', { name: 'Fragen' })).queryByRole('button', { name: 'Warum ist der freie Bestand unter null?' })).toBeNull();
    expect(figures(await ask('Wer wartet auf Ware?'))).toEqual(['Reserviert | 135 m', expect.stringMatching(/ Muster Bau AG \| 135 m \| fällig 29\.12\.2026$/)]);
    // The reorder point is kept, and still more is promised than is there: the figures say both.
    expect(figures(await ask('Muss ich bestellen?'))).toEqual(['Vorschlag | 0 m', 'Am Lager | 115 m', 'Reserviert | 135 m', 'Frei | −20 m', 'Bestellt | 300 m', 'Meldebestand | 60 m']);
    const coming = await ask('Wann kommt Ware?');
    expect(figures(coming)).toEqual(['Bestellt | 300 m', expect.stringMatching(/ Muster Kabel AG \| 300 m \| erwartet 08\.01\.2027$/), 'Eingang in Prüfung | 0 m']);
    expect(within(coming).getByRole('link', { name: /Muster Kabel AG/ })).toHaveAttribute('href', expect.stringContaining('/purchasing?po='));
  });

  it('sends the typed words with Enter: to the agent, never to the engine; a known question typed out is answered by TILL', async () => {
    open();
    await show();
    const field = within(panel()).getByRole('textbox', { name: 'Frage' });
    await userEvent.type(field, 'wetter');
    expect(within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Den Agenten fragen']);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(newest()).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    // The page itself reads once whom a sentence can name (the suppliers); the typed words went nowhere.
    expect(asked.filter((a) => a.question !== 'unit_packs')).toHaveLength(0);
    // Typed out word for word it is the known question, and TILL answers it.
    await userEvent.type(field, 'wie hoch ist der einstand{Enter}');
    expect(await within(panel()).findByText('Lagerwert')).toBeInTheDocument();
    expect(field).toHaveValue('');
  });

  it('leads to the tab with the figures, and names no way to the tab that is open', async () => {
    open();
    await show();
    await userEvent.click(within(await ask('Wo liegt der Bestand?')).getByRole('button', { name: 'Lager öffnen' }));
    expect(screen.getByTestId('where')).toHaveTextContent('?tab=lager');
    // The talk stays, the way there is gone.
    expect(figures(panel())).toContain('Winterthur, Gestell A, Fach 3 | 83 m');
    expect(within(panel()).queryByRole('button', { name: 'Lager öffnen' })).toBeNull();
  });

  it('puts the newest answer on top', async () => {
    open();
    await show();
    await ask('Wie hoch ist der Listenpreis?');
    await ask('Was ist der Stammplatz?');
    expect([...panel().querySelectorAll('.iask-talk > li > .iask-me')].map((x) => x.textContent)).toEqual(['Was ist der Stammplatz?', 'Wie hoch ist der Listenpreis?']);
  });

  it('starts afresh at another item', async () => {
    open();
    await show();
    const same = await ask('Was gibt es in der gleichen Kategorie?');
    await userEvent.click(within(same).getByRole('link', { name: 'K-3250 Kabel 3 × 2.5' }));
    await waitFor(() => expect(panel()).toHaveTextContent('K-3250 Kabel 3 × 2.5'));
    expect(within(panel()).getByRole('list', { name: 'Antworten' })).toBeEmptyDOMElement();
  });

  it('does not offer what is closed for this person, and a service is asked nothing about stock', async () => {
    between = (action, input) => {
      if (action !== 'item_questions') return undefined;
      const res = book.rest(action, input) as unknown as { status: number; body: { questions: { question: string; closedBy: string[] }[] } };
      for (const q of res.body.questions) if (['cheapest_supplier', 'unit_cost', 'sales_margin'].includes(q.question)) q.closedBy = ['read_books'];
      return res as unknown as RestResponse;
    };
    const { unmount } = open();
    await show();
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'einstand');
    expect(within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Den Agenten fragen']);
    unmount();
    between = null;
    open(`/items/${book.items.service}`);
    await show();
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'lager');
    expect(within(panel()).queryByRole('button', { name: 'Wo liegt der Bestand?' })).toBeNull();
  });

  it('says when an answer did not come, and asks again', async () => {
    let fail = true;
    between = (action) => (fail && action === 'item_answer' ? ({ status: 404, body: { ok: false, error: 'not_found' } } as unknown as RestResponse) : undefined);
    open();
    await show();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Wie hoch ist der Listenpreis?' }));
    const again = await within(panel()).findByRole('button', { name: /Erneut|Nochmals/ });
    fail = false;
    await userEvent.click(again);
    expect(await within(panel()).findByText(/^CHF 1\.50 je\sm$/)).toBeInTheDocument();
  });

  it('asks nothing about an item that does not exist yet: only the page explains itself', async () => {
    open('/items/new');
    await screen.findByRole('button', { name: 'Ware oder Dienstleistung' });
    await userEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(asked).toHaveLength(0);
    expect(within(panel()).queryByRole('button', { name: 'Muss ich bestellen?' })).toBeNull();
  });
});

describe('the list', () => {
  const t2 = ((k: string, values: Record<string, string> = {}) => {
    const words = [de, item, page, units].map((m) => k.split('.').reduce<unknown>((at, part) => (at as Row | undefined)?.[part], m)).find((x) => typeof x === 'string') as string | undefined;
    return (words ?? k).replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
  }) as never;
  it('has words for every question in both languages, and every suggestion is one of them', () => {
    const ids = Object.keys(ASKABLE).sort();
    for (const m of [de, en]) for (const part of ['q', 'k'] as const) expect(Object.keys(m.itemAsk[part]).sort()).toEqual(ids);
    // One row per key of the engine, the same parts in both languages, and each value the key carries stands in it once.
    for (const m of [de, en]) {
      const said = m.itemAsk.s as Record<string, Record<string, string>>;
      expect(Object.keys(said).sort()).toEqual(Object.keys(ITEM_STATEMENTS).sort());
      for (const [key, { values }] of Object.entries(ITEM_STATEMENTS)) {
        expect([key, Object.keys(said[key]!)]).toEqual([key, Object.keys((de.itemAsk.s as typeof said)[key]!)]);
        const named = [...Object.values(said[key]!).join(' ').matchAll(/\{(\w+)\}/g)].map((x) => x[1]);
        expect([key, named.sort()]).toEqual([key, Object.entries(values).filter(([, kind]) => kind !== 'id').map(([name]) => name).sort()]);
      }
    }
    for (const s of Object.values(SUGGESTED)) for (const q of s) expect(ids).toContain(q);
  });
  const plainly = (statements: ItemStatement[]) => inRows(t2, 'm', statements).map((r) => (r.heading ? `# ${r.label}` : [r.label, r.value, r.note].filter((x) => x !== undefined).join(' | ')).replace(/\u00a0/g, ' '));
  it('calls a figure what the page calls it, in both languages', () => {
    const read = (files: unknown[], path: string) => files.map((m) => path.split('.').reduce<unknown>((at, part) => (at as Row | undefined)?.[part], m)).find((x) => typeof x === 'string');
    for (const [key, path] of Object.entries(SAME_WORD)) {
      expect([key, (de.itemAsk.s as Record<string, { label: string }>)[key]!.label]).toEqual([key, read([page, item, reorder], path)]);
      expect([key, (en.itemAsk.s as Record<string, { label: string }>)[key]!.label]).toEqual([key, read([pageEn, itemEn, reorderEn], path)]);
    }
  });
  it('leaves no gap where the book holds no name', () => {
    const bare: { [K in keyof ValueOf]: ValueOf[K] } = {
      qty: 1500, signed: 40, number: 2, days: 1, share: -4, day: '2026-12-29', text: '', why: 'held', id: 'x_1', place: { name: null, warehouse: null },
      money: { minor: 9200, currency: 'CHF' }, price: { minor: 900, currency: 'CHF', unit: null, factor: null }, period: { from: null, to: '2026-12-23' }, unit: 'Bund', size: { num: 1, den: 3 },
      payer: { source: 'list', name: null, group: null, segments: [] }, range: { from: 0, below: null, unit: null },
      charged: { minor: null, currency: null, refused: null, by: null, list: null, step: null, kit: false, stated: null }, flag: false, code: '', dayOrNone: null, startDay: null, unitOrMain: null, workedOut: '',
    };
    for (const [key, { values }] of Object.entries(ITEM_STATEMENTS)) {
      const [r] = inRows(t2, 'm', [{ say: key, values: Object.fromEntries(Object.entries(values).map(([name, kind]) => [name, bare[kind as keyof ValueOf]])) } as unknown as ItemStatement]);
      for (const text of [r!.label, r!.value, r!.note]) if (text !== undefined) expect([key, text]).toEqual([key, expect.not.stringMatching(/^$|[{}\u0000]| {2}| [,.:]|,,|^[,.: ]|,$|undefined|NaN|itemAsk/)]);
    }
    expect(plainly([{ say: 'lead', values: { supplier: '', days: 1 } }, { say: 'place_stock', values: { place: { name: null, warehouse: null }, qty: 1500 } }])).toEqual(['Ohne Namen | 1 Tag', "Ort unbekannt | 1'500 m"]);
  });
  it('shows each figure in its own place: every value drawn apart, every row as it stands', () => {
    const apart = (key: string): string => {
      let n = 0;
      const drawn = (kind: string): unknown => {
        n += 11;
        const own: Record<string, unknown> = {
          day: `2027-0${n / 11}-15`, text: `Muster ${n}`, why: 'held', id: `x_${n}`, place: { name: `Fach ${n}`, warehouse: 'Chur' }, money: { minor: n * 100, currency: 'CHF' },
          price: { minor: n * 100, currency: 'CHF', unit: 'Rolle', factor: 25 }, period: { from: '2026-01-01', to: '2026-12-23' }, share: n * 100, unit: `Einheit ${n}`, size: { num: n, den: 7 },
          payer: { source: 'group', name: `Liste ${n}`, group: 'KABEL', segments: ['Gross'] }, range: { from: n, below: n + 1, unit: `Einheit ${n}` },
          charged: { minor: n * 100, currency: 'CHF', refused: null, by: 'list', list: `Andere ${n}`, step: { count: n, unit: `Einheit ${n}` }, kit: true, stated: { minor: 100, unit: 'm' } }, flag: true, code: 'quote',
          dayOrNone: `2027-0${(n / 11) % 9 || 9}-15`, startDay: `2027-0${(n / 11) % 9 || 9}-15`, unitOrMain: `Einheit ${n}`, workedOut: `Einheit ${n}`,
        };
        return own[kind] ?? n;
      };
      const { values } = ITEM_STATEMENTS[key as keyof typeof ITEM_STATEMENTS];
      return plainly([{ say: key, values: Object.fromEntries(Object.entries(values).map(([name, kind]) => [name, drawn(kind)])) } as unknown as ItemStatement])[0]!;
    };
    expect(Object.fromEntries(Object.keys(ITEM_STATEMENTS).map((k) => [k, apart(k)]))).toEqual(ROWS);
  });
  it('says a price that moves and a line that stays without repeating the row, and every refusal in words', () => {
    const own = { minor: 3750, currency: 'CHF', refused: null, by: 'item' as const, list: null, step: null, kit: false, stated: { minor: 150, unit: 'm' } };
    const uneven = { ...own, minor: null, by: null, refused: 'unit_conversion_inexact' };
    const moves = (from: ValueOf['charged'], to: ValueOf['charged'], payer: ValueOf['payer'] = { source: 'item', name: null, group: null, segments: [] }) =>
      plainly([{ say: 'price_moves', values: { payer, range: { from: 0, below: null, unit: 'Bund' }, unit: 'Bund', workedOutFrom: '', from, to, day: '2027-02-01' } }])[0];
    expect(moves(own, { ...own, minor: 3000 })).toBe('Listenpreis | CHF 37.50 → CHF 30.00 | je Bund, ab 01.02.2027');
    expect(moves(uneven, own)).toBe('Listenpreis | geht nicht auf (CHF 1.50 je m) → CHF 37.50 | je Bund, ab 01.02.2027');
    // A list that no longer has a price: the item's own is charged from the day on, and the side says so.
    expect(moves({ ...own, by: 'list', list: 'Handwerk' }, own, { source: 'list', name: 'Handwerk', group: null, segments: [] })).toBe('Handwerk | CHF 37.50 → CHF 37.50 (Listenpreis) | je Bund, ab 01.02.2027');
    // A figure worked out from another unit: its quantities are said in that unit.
    expect(plainly([{ say: 'price_moves', values: { payer: { source: 'list', name: 'Gross', group: null, segments: [] }, range: { from: 120, below: null, unit: 'Karton' }, unit: 'm', workedOutFrom: 'Karton', from: { ...own, minor: 70 }, to: { ...own, minor: 84 }, day: '2027-02-01' } }])[0])
      .toBe('Gross | CHF 0.70 (Listenpreis) → CHF 0.84 (Listenpreis) | je m, Menge ab 120 Karton, umgerechnet aus Karton, ab 01.02.2027');
    const refused = de.itemAsk.refused as Record<string, string>;
    expect(Object.keys(refused).sort()).toEqual([...PRICE_REFUSALS, 'other'].sort());
    expect(Object.keys(en.itemAsk.refused).sort()).toEqual(Object.keys(refused).sort());
    for (const code of PRICE_REFUSALS) expect(moves(own, { ...uneven, refused: code, stated: null })).toContain(`→ ${refused[code]} |`);
    expect(moves(own, { ...uneven, refused: 'learned_later', stated: null })).toContain('→ kein Preis |');
    const line = (values: object) => plainly([{ say: 'written_line', values: { type: '', rhythm: '', number: '', name: 'Muster Bau AG', date: '2026-12-23', count: 2, unit: 'Bund', size: { num: 25, den: 1 }, day: null, ...values } } as ItemStatement])[0];
    expect(line({ record: 'sales_order', number: 'AU-2026-0001' })).toBe('Auftrag AU-2026-0001 | 2 Bund | Muster Bau AG, je 25 m, 23.12.2026');
    expect(line({ record: 'document', type: 'quote', day: '2027-02-01' })).toBe('Offerte (Entwurf) | 2 Bund | Muster Bau AG, je 25 m, 23.12.2026, ab 01.02.2027');
    expect(line({ record: 'recurring_schedule', rhythm: 'monthly', number: 'Kabel Abo' })).toBe('Serie Kabel Abo | 2 Bund | Muster Bau AG, je 25 m, monatlich, 23.12.2026');
    expect(plainly([{ say: 'written_withheld', values: { day: null } }])).toEqual(['Aufträge und Serien | nicht sichtbar']);
  });
  it('takes nothing away from a name that begins with a point, and writes a loss with a minus', () => {
    expect(plainly([{ say: 'category_item', values: { number: '', name: '.NET Lizenz, Server', itemId: 'x' } }])).toEqual(['.NET Lizenz, Server']);
    expect(plainly([{ say: 'arrives_by', values: { day: '2027-01-08', qty: 1, supplier: '', number: 'B-1', poId: 'x' } }])).toEqual(['B-1 | 1 m | erwartet 08.01.2027']);
    expect(plainly([{ say: 'turnover', values: { net: { minor: -1200, currency: 'CHF' }, period: { from: null, to: '2026-12-23' } } }])).toEqual(['Umsatz netto | CHF −12.00 | alles bisher']);
  });
  it('names a warehouse by its name alone, and the places beside it as the other ones', () => {
    const at = (place: ValueOf['place']) => plainly([{ say: 'at_place', values: { place } }])[0];
    expect([at({ name: null, warehouse: 'Chur' }), at({ name: null, warehouse: null, rest: true })]).toEqual(['# Chur', '# Übrige Orte']);
  });
  it('says over which time a margin counts: ever, a year, or since a day', () => {
    const over = (from: string | null, to: string) => inRows(t2, 'm', [{ say: 'uncosted_lines', values: { count: 2, currency: 'CHF', period: { from, to } } }])[0]!.note;
    expect([over(null, '2026-12-23'), over('2026-01-01', '2026-12-31'), over('2025-12-24', '2026-12-23')]).toEqual(['CHF, alles bisher', 'CHF, 2026', 'CHF, seit 24.12.2025']);
  });
  it('finds each question by its own words, umlauts written either way', () => {
    const all = Object.keys(ASKABLE) as Askable[];
    const finds = (typed: string) => all.filter((q) => hears(typed, `${de.itemAsk.q[q]} ${de.itemAsk.k[q]}`));
    for (const q of all) expect(finds(de.itemAsk.q[q])).toContain(q);
    expect(finds('gunstig')).toEqual(['cheapest_supplier']);
    expect(finds('gunstig wetter')).toEqual([]);
    expect(finds('lieferant')[0]).toBe('cheapest_supplier');
    expect(finds('preis')[0]).toBe('sales_price');
    expect(finds('was kostet').sort()).toEqual(['cheapest_supplier', 'sales_price']);
    expect(finds('lieferanten günstig')).toEqual(['cheapest_supplier']);
  });
});
