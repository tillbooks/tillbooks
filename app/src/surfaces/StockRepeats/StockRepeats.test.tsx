/**
 * Lager -> Wiederholungen (J02 US-J02.8), the owner's pick «Fällige Tage» with the two other forms as a view setting
 * (`inventory.repeats_view`). Invented data throughout; copy read through the catalogue. The page books nothing by
 * itself: every test that books reads the call the page sent.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { PrefsProvider } from '../../lib/prefs';
import { kept } from '../../lib/keptEntry';
import { keptName, readKept, writeKept } from '../../lib/keptStore';
import { INVENTORY_PREFS } from '../../../../src/core/customization/prefDefs/inventory.js';
import { seededPrefs } from '../Items/testPrefs';
import StockRepeats from './index';
import { rhythmWords, whenWords } from './StockRepeats';
import { planDays } from './WeekPlan';
import { dayRows, isoWeek, mondayOf, parseRepeat, seriesDays } from './repeats';
import de from './messages.de-CH.json';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Asked = Array<{ action: string; input: Record<string, unknown> }>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const err = (error: string, data: Record<string, unknown> = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...data } });
const S = de.stockRepeats;
const TODAY = '2026-12-24';

function fakeTransport(canned: Canned, asked?: Asked): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const HEAD = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  status: 'active',
  kind: 'issue',
  locationId: 'loc_main',
  locationName: 'Hauptlager',
  toLocationId: null,
  toLocationName: null,
  every: 1,
  unit: 'week',
  startOn: '2026-11-02',
  endOn: null,
  description: null,
  notes: null,
  due: 1,
  nextOn: '2026-12-28',
  ...over,
});

const WASH = {
  repeat: HEAD('rep_wash', 'Mittel für die Leergutwäsche'),
  lines: [{ itemId: 'it_soap', itemName: 'Reiniger 5 l', qty: 2, unitCostMinor: null }],
  days: [
    { on: '2026-12-14', status: 'booked', bookedOn: '2026-12-14', booked: [{ itemId: 'it_soap', itemName: 'Reiniger 5 l', qty: 2 }] },
    { on: '2026-12-21', status: 'due' },
  ],
};
const ICE = {
  repeat: HEAD('rep_ice', 'Eis vom Eiswerk', { kind: 'receipt', locationId: 'loc_cold', locationName: 'Kühlraum', startOn: '2026-11-04', nextOn: '2026-12-30' }),
  lines: [{ itemId: 'it_ice', itemName: 'Eiswürfel 10 kg', qty: 20, unitCostMinor: 650 }],
  days: [
    { on: '2026-12-09', status: 'skipped', skippedAt: '2026-12-09T08:00:00.000Z', skippedBy: 'studio', skippedReason: 'Eiswerk geschlossen' },
    { on: '2026-12-16', status: 'booked', bookedOn: '2026-12-16', booked: [{ itemId: 'it_ice', itemName: 'Eiswürfel 10 kg', qty: 20 }] },
    { on: '2026-12-23', status: 'due' },
  ],
};
const REFILL = {
  repeat: HEAD('rep_refill', 'Nachschub Kühlraum', { kind: 'transfer', toLocationId: 'loc_cold', toLocationName: 'Kühlraum', startOn: '2026-11-05', nextOn: '2026-12-31' }),
  lines: [{ itemId: 'it_water', itemName: 'Mineralwasser 1 l', qty: 48, unitCostMinor: null }],
  days: [{ on: '2026-12-24', status: 'due' }],
};
const ALL = [WASH, ICE, REFILL];

const ITEMS = [
  { id: 'it_soap', name: 'Reiniger 5 l', unit: 'Kanister', trackStock: true },
  { id: 'it_ice', name: 'Eiswürfel 10 kg', unit: 'Sack', trackStock: true },
  { id: 'it_water', name: 'Mineralwasser 1 l', unit: 'Flasche', trackStock: true, trackingMode: 'lot' },
  { id: 'it_salt', name: 'Regeneriersalz 25 kg', unit: 'Sack', trackStock: true },
  { id: 'it_hour', name: 'Montagestunde', unit: 'h', trackStock: false },
];
const PLACES = [
  { id: 'loc_main', name: 'Hauptlager' },
  { id: 'loc_cold', name: 'Kühlraum' },
  { id: 'loc_shop', name: 'Ladenlokal' },
];

/** What lies on the shelf, by item: the answer to the opened day (`stock_repeat_list` with `on`). */
const SHELF: Record<string, { qty: number; lots?: { lotId: string; number: string; expiryDate?: string; qty: number }[] }> = {
  it_soap: { qty: 6 },
  it_ice: { qty: 40 },
  it_water: {
    qty: 60,
    lots: [
      { lotId: 'lot_a', number: 'M-1118', qty: 45 },
      { lotId: 'lot_b', number: 'M-1202', expiryDate: '2027-03-31', qty: 15 },
    ],
  },
  it_salt: { qty: 9 },
};
const dayFacts = (repeat: { lines: Record<string, unknown>[] } | undefined, on: string, over: { shelf?: typeof SHELF; gone?: unknown[]; goneTotal?: number } = {}) => ({
  on,
  shelf: (repeat?.lines ?? []).map((l) => ({ itemId: l.itemId, lots: [], ...(over.shelf ?? SHELF)[String(l.itemId)] })),
  gone: over.gone ?? [],
  goneTotal: over.goneTotal ?? (over.gone ?? []).length,
});
/** The list with its own words for the opened day. */
function withDay(base: Canned, over: Parameters<typeof dayFacts>[2], all: typeof ALL = ALL): Canned {
  const list = base.stock_repeat_list as Handler;
  return {
    ...base,
    stock_repeat_list: (input) => {
      if (typeof input.on !== 'string') return list(input);
      const found = all.find((r) => r.repeat.id === input.repeatId);
      return ok({ ...found, day: dayFacts(found, input.on, over) });
    },
  };
}

function canned(over: Canned = {}, all: typeof ALL = ALL): Canned {
  return {
    stock_repeat_list: (input) => {
      if (typeof input.repeatId === 'string') {
        const found = all.find((r) => r.repeat.id === input.repeatId);
        return ok({ ...found, ...(typeof input.on === 'string' ? { day: dayFacts(found, input.on) } : {}) });
      }
      if (input.due === true) return ok({ today: TODAY, total: all.reduce((n, r) => n + r.days.filter((d) => d.status === 'due').length, 0), due: [] });
      return ok({ repeats: all.map((r) => ({ ...r.repeat, lines: r.lines.length })) });
    },
    list_items: ok({ items: ITEMS }),
    stock_on_hand: ok({ rows: [], items: [], locations: PLACES }),
    list_drafted_actions: ok({ actions: [] }),
    approve_drafted_action: ok(),
    reject_drafted_action: ok(),
    delivery_note_reverse: ok(),
    settings_set: ok(),
    stock_repeat_book: (input) => ok(all.find((r) => r.repeat.id === input.repeatId) ?? {}),
    stock_repeat_skip: (input) => ok(all.find((r) => r.repeat.id === input.repeatId) ?? {}),
    stock_repeat_save: ({ workspaceId: _w, repeatId, expected: _e, idempotencyKey: _k, lines, ...head }) =>
      ok({
        repeat: HEAD(typeof repeatId === 'string' ? repeatId : 'rep_new', String(head.name), { due: 0, ...head }),
        lines: (Array.isArray(lines) ? (lines as Record<string, unknown>[]) : []).map((l) => ({ itemName: ITEMS.find((i) => i.id === l.itemId)?.name ?? '', unitCostMinor: null, ...l })),
        days: [],
      }),
    stock_repeat_close: (input) => ok({ repeat: HEAD(String(input.repeatId), 'Eis vom Eiswerk', { status: input.reopen === true ? 'active' : 'closed' }), lines: [], days: [] }),
    ...over,
  };
}

function Where() {
  const at = useLocation();
  return <output data-testid="where">{`${at.pathname}${at.search}`}</output>;
}

function renderPage(c: Canned, opts: { asked?: Asked; caps?: string[]; prefs?: Record<string, string> } = {}) {
  const tree = (
    <TillClientProvider client={new TillClient(fakeTransport(c, opts.asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={seededPrefs(opts.prefs ?? {})}>
            <MemoryRouter initialEntries={['/stock-repeats']}>
              <Routes>
                <Route path="/stock-repeats" element={<StockRepeats />} />
                <Route path="*" element={<Where />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  if (opts.caps === undefined) return render(tree);
  const allowed = new Set(opts.caps);
  const capabilities: Capabilities = { whoami: null, can: (c2) => allowed.has(c2), refresh: () => undefined };
  return render(<CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>);
}

/** A book that moves the day 21.12. of the wash repeat as the engine would: due, booked or skipped. */
function moving(over: { takeBack?: RestResponse } = {}): Canned {
  let state: 'due' | 'booked' | 'skipped' = 'due';
  const day = () =>
    state === 'due'
      ? { on: '2026-12-21', status: 'due' }
      : state === 'booked'
        ? { on: '2026-12-21', status: 'booked', bookedOn: '2026-12-21', booked: [{ itemId: 'it_soap', itemName: 'Reiniger 5 l', qty: 2 }] }
        : { on: '2026-12-21', status: 'skipped', skippedAt: '2026-12-24T08:00:00.000Z', skippedBy: 'studio', skippedReason: null };
  const wash = () => ({ ...WASH, days: [WASH.days[0]!, day()] });
  const base = canned();
  const list = base.stock_repeat_list as Handler;
  return {
    ...base,
    stock_repeat_list: (input) => (input.repeatId === 'rep_wash' ? ok({ ...wash(), ...(typeof input.on === 'string' ? { day: dayFacts(wash(), input.on) } : {}) }) : list(input)),
    stock_repeat_book: (input) => {
      if (input.takeBack === true) {
        if (state !== 'booked') return err('invalid_transition', { reason: 'not booked' });
        if (over.takeBack !== undefined) return over.takeBack;
      }
      state = input.takeBack === true ? 'due' : 'booked';
      return ok(wash());
    },
    stock_repeat_skip: (input) => {
      state = input.offerAgain === true ? 'due' : 'skipped';
      return ok(wash());
    },
  };
}

/** The sentence of a take-back of the ice day with 6 sacks left. */
const SHORT_ICE = S.day.shortBack.replace('{requested}', '20 Sack').replace('{item}', 'Eiswürfel 10 kg').replace('{at}', S.day.in.replace('{place}', 'Kühlraum')).replace('{available}', '6 Sack');

const sent = (asked: Asked, action: string) => asked.filter((a) => a.action === action).map((a) => a.input);
const rowOf = (name: string) => screen.getAllByText(name)[0]!.closest('tr') as HTMLElement;
const openDay = async (name: string) => userEvent.click(rowOf(name));
/** A select of the page by its name, and the option chosen in it. */
const pick = async (name: string, option: string | RegExp) => {
  await userEvent.click(await screen.findByRole('combobox', { name }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const qtyField = (item: string) => screen.getByRole('textbox', { name: S.day.qty.replace('{item}', item) }) as HTMLInputElement;
/** The heads of the groups, as they read: «Fällig» and «Kommt» are plain lines, «Erledigt» folds. */
const groupHeads = () => [...document.querySelectorAll('.data-table-group-row')].map((r) => (r.textContent ?? '').replace(/\s+/g, ' ').trim());
const everyOf = (form: HTMLElement) => within(form).getByRole('textbox', { name: S.form.every }) as HTMLInputElement;
const openDone = async (date: string) => {
  await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${S.group.done}`) }));
  await userEvent.click((await screen.findByText(date)).closest('tr') as HTMLElement);
};
/** An answer the test lets go when it wants: for a call that outlives its row or form. */
function held() {
  let go: (r: RestResponse) => void = () => undefined;
  const answer = new Promise<RestResponse>((resolve) => (go = resolve));
  return { answer, go };
}

describe('Wiederholungen, «Fällige Tage» (the default)', () => {
  it('lists every due day, oldest first, with how long it has been due; done days are folded', async () => {
    renderPage(canned());
    expect(await screen.findByRole('heading', { name: S.title })).toBeInTheDocument();
    const wash = (await screen.findAllByText('Mittel für die Leergutwäsche'))[0]!;
    expect(groupHeads()).toEqual([`${S.group.due} 3`, `${S.group.next} 3`, `${S.group.done} 3`]);
    expect(screen.queryByRole('button', { name: new RegExp(`^${S.group.due}\\s+3`) })).toBeNull();
    expect(screen.getByRole('button', { name: new RegExp(`^${S.group.done}\\s+3`) })).toHaveAttribute('aria-expanded', 'false');
    expect(within(wash.closest('tr')!).getByText(S.when.since.replace('{n}', '3'))).toBeInTheDocument();
    expect(within(rowOf('Eis vom Eiswerk')).getByText(S.when.since1)).toBeInTheDocument();
    expect(within(rowOf('Nachschub Kühlraum')).getByText(S.when.today)).toBeInTheDocument();
    expect(within(rowOf('Nachschub Kühlraum')).getByText(S.place.transfer.replace('{from}', 'Hauptlager').replace('{to}', 'Kühlraum'))).toBeInTheDocument();
    const names = screen.getAllByRole('rowheader').map((c) => c.textContent ?? '');
    expect(names.findIndex((n) => n.startsWith('Mittel'))).toBeLessThan(names.findIndex((n) => n.startsWith('Eis vom')));
    // Nothing opens by itself.
    expect(screen.queryByRole('button', { name: S.day.book })).toBeNull();
    // The booked day of 14.12. is behind the folded group.
    expect(screen.queryByText('14.12.2026')).toBeNull();
  });

  it('says how many of how many when more days are due than one answer lists', async () => {
    renderPage(canned({ stock_repeat_list: (input) => (input.due === true ? ok({ today: TODAY, total: 412, due: [] }) : typeof input.repeatId === 'string' ? ok(ALL.find((r) => r.repeat.id === input.repeatId) ?? {}) : ok({ repeats: ALL.map((r) => r.repeat) })) }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(groupHeads()[0]).toBe(`${S.group.due} ${S.group.of.replace('{shown}', '3').replace('{total}', '412')}`);
  });

  it('of the days to come only the next one of each repeat stands, and on one day the repeat listed last comes first', async () => {
    renderPage(canned({}, [{ ...WASH, days: [{ on: '2026-12-21', status: 'due' }] }, { ...ICE, days: [{ on: '2026-12-21', status: 'due' }] }]));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(groupHeads()).toContain(`${S.group.next} 2`);
    const names = screen.getAllByRole('rowheader').map((c) => c.textContent ?? '');
    expect(names[0]).toMatch(/^Eis vom/);
    expect(names[1]).toMatch(/^Mittel/);
    expect(screen.queryByText('04.01.2027')).toBeNull();
  });

  it('books a due day as planned: one call, the planned quantity, the day the date field shows, and the message can take it back', async () => {
    const asked: Asked = [];
    renderPage(moving(), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    const qty = screen.getByRole('textbox', { name: S.day.qty.replace('{item}', 'Reiniger 5 l') }) as HTMLInputElement;
    expect(qty.value).toBe('2');
    // What lies there stands at the line, read with the day itself.
    expect(await screen.findByText('6 Kanister')).toBeInTheDocument();
    expect(sent(asked, 'stock_repeat_list')).toContainEqual({ workspaceId: 'ws_test', repeatId: 'rep_wash', on: '2026-12-21' });
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    const call = sent(asked, 'stock_repeat_book')[0]!;
    expect(call).toMatchObject({ workspaceId: 'ws_test', repeatId: 'rep_wash', on: '2026-12-21', lines: [{ itemId: 'it_soap', qty: 2 }] });
    // Always the day on screen: left out, the engine would pick a later day after a take-back.
    expect(call.effectiveDate).toBe('2026-12-21');
    expect(typeof call.idempotencyKey).toBe('string');
    const said = await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'));
    await userEvent.click(within(said.parentElement!).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_book')[1]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21', takeBack: true });
    expect(sent(asked, 'stock_repeat_book')[1]!.idempotencyKey).not.toBe(call.idempotencyKey);
  });

  it('books another quantity, and refuses a fraction or nothing at all before any call', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    const qty = screen.getByRole('textbox', { name: S.day.qty.replace('{item}', 'Reiniger 5 l') });
    await userEvent.clear(qty);
    await userEvent.type(qty, '1,5');
    expect(screen.getByText(S.day.qtyWrong)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await userEvent.clear(qty);
    await userEvent.type(qty, '0');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    expect(screen.getByText(S.day.nothing)).toBeInTheDocument();
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
    await userEvent.clear(qty);
    await userEvent.type(qty, '5');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ lines: [{ itemId: 'it_soap', qty: 5 }] });
  });

  it('more than lies there is said at the line before anybody books, and one press takes what is there', async () => {
    const asked: Asked = [];
    renderPage(withDay(canned(), { shelf: { it_soap: { qty: 1 } } }), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(await screen.findByRole('button', { name: S.day.take1.replace('{available}', '1 Kanister') }));
    expect(qtyField('Reiniger 5 l').value).toBe('1');
    expect(screen.queryByRole('button', { name: S.day.take1.replace('{available}', '1 Kanister') })).toBeNull();
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
  });

  it('a booking the engine refuses for want of stock stands at the line: what it says lies there is one press away', async () => {
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_book: err('insufficient_stock', { itemId: 'it_soap', locationId: 'loc_main', available: 1, requested: 2 }) }), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    const offer = await screen.findByRole('button', { name: S.day.take1.replace('{available}', '1 Kanister') });
    expect(offer.closest('[role="alert"]')).not.toBeNull();
    // The day stays open and nothing claims a booking.
    expect(screen.queryByText(/: gebucht$/)).toBeNull();
    await userEvent.click(offer);
    expect(qtyField('Reiniger 5 l').value).toBe('1');
    expect(screen.queryByRole('button', { name: S.day.take1.replace('{available}', '1 Kanister') })).toBeNull();
  });

  it('a closed month refuses at the date, and the next open day is one click away', async () => {
    const asked: Asked = [];
    let first = true;
    renderPage(
      canned({
        stock_repeat_book: () => {
          if (!first) return ok(WASH);
          first = false;
          return err('period_locked', { period: '2026-12', nextOpenDate: '2027-01-01' });
        },
      }),
      { asked },
    );
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    // One press: the month that is closed, and the day the engine names as the way on.
    await userEvent.click(await screen.findByRole('button', { name: S.day.locked.replace('{month}', 'Dezember 2026').replace('{date}', '01.01.2027') }));
    expect((screen.getByRole('textbox', { name: S.day.date }) as HTMLInputElement).value).toBe('01.01.2027');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_book')[1]).toMatchObject({ on: '2026-12-21', effectiveDate: '2027-01-01' });
  });

  it('leaves a day out, and the message offers it again', async () => {
    const asked: Asked = [];
    renderPage(moving(), { asked });
    await screen.findAllByText('Eis vom Eiswerk');
    await openDay('Eis vom Eiswerk');
    expect(screen.getByText(/zu CHF\s6\.50 je Sack/)).toBeInTheDocument();
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.skip }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_skip')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_skip')[0]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21' });
    expect(sent(asked, 'stock_repeat_skip')[0]!.offerAgain).toBeUndefined();
    const said = await screen.findByText(S.day.said.skipped.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'));
    await userEvent.click(within(said.parentElement!).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_skip')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_skip')[1]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21', offerAgain: true });
  });

  it('a day still to come is booked on a named day: today stands in the date and is sent', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    const coming = screen.getByText('28.12.2026').closest('tr') as HTMLElement;
    expect(within(coming).getByText(S.when.in.replace('{n}', '4'))).toBeInTheDocument();
    await userEvent.click(coming);
    expect((screen.getByRole('textbox', { name: S.day.date }) as HTMLInputElement).value).toBe('24.12.2026');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-28', effectiveDate: TODAY });
  });

  it('an item with lots asks for the lot and sends it; a second lot splits the line', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await screen.findAllByText('Nachschub Kühlraum');
    await openDay('Nachschub Kühlraum');
    const lot = S.day.lot.replace('{item}', 'Mineralwasser 1 l');
    await pick(lot, /^M-1118, 45 Flasche/);
    await userEvent.click(screen.getByRole('button', { name: S.day.secondLot }));
    const fields = screen.getAllByRole('textbox', { name: S.day.qty.replace('{item}', 'Mineralwasser 1 l') });
    expect(fields).toHaveLength(2);
    await userEvent.clear(fields[0]!);
    await userEvent.type(fields[0]!, '40');
    await userEvent.clear(fields[1]!);
    await userEvent.type(fields[1]!, '8');
    await userEvent.click(screen.getAllByRole('combobox', { name: lot })[1]!);
    await userEvent.click(await screen.findByRole('option', { name: /^M-1202, 15 Flasche, bis 31\.03\.2027/ }));
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]!.lines).toEqual([
      { itemId: 'it_water', qty: 40, lotId: 'lot_a' },
      { itemId: 'it_water', qty: 8, lotId: 'lot_b' },
    ]);
  });

  it('booking without the lot of an item says so at its line and sends nothing', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await screen.findAllByText('Nachschub Kühlraum');
    await openDay('Nachschub Kühlraum');
    await screen.findByRole('combobox', { name: S.day.lot.replace('{item}', 'Mineralwasser 1 l') });
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    expect(screen.getByText(S.day.lotNeeded)).toBeInTheDocument();
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
    await pick(S.day.lot.replace('{item}', 'Mineralwasser 1 l'), /^M-1118/);
    expect(screen.queryByText(S.day.lotNeeded)).toBeNull();
  });

  it('a booked day is taken back, and goods that are gone are said where they are missing', async () => {
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_book: err('insufficient_stock', { itemId: 'it_ice', locationId: 'loc_cold', available: 6, requested: -20 }) }), { asked });
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${S.group.done}`) }));
    const booked = (await screen.findByText('16.12.2026')).closest('tr') as HTMLElement;
    expect(within(booked).getByText(S.when.booked)).toBeInTheDocument();
    await userEvent.click(booked);
    expect(screen.getByText('20 Sack')).toBeInTheDocument();
    expect(screen.getByText(S.day.bookedOn.replace('{date}', '16.12.2026'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.day.takeBack }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    const call = sent(asked, 'stock_repeat_book')[0]!;
    expect(call).toMatchObject({ repeatId: 'rep_ice', on: '2026-12-16', takeBack: true });
    expect(call.lines).toBeUndefined();
    expect(await screen.findByText(SHORT_ICE)).toBeInTheDocument();
    // Nothing is named as gone: no list to open.
    expect(screen.queryByRole('button', { name: S.day.goneShow })).toBeNull();
  });

  it('an undo the engine refuses says so and why: the booking still stands', async () => {
    const asked: Asked = [];
    renderPage(moving({ takeBack: err('insufficient_stock', { itemId: 'it_soap', available: 1, requested: -2 }) }), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    const said = await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'));
    await userEvent.click(within(said.parentElement!).getByRole('button', { name: 'Rückgängig' }));
    const why = S.day.undoShort.replace('{available}', '1');
    expect(await screen.findByText(S.day.refused.back.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026').replace('{why}', why))).toBeInTheDocument();
  });

  it('booked again after a take-back: the engine names the day it was taken back, and the page says it', async () => {
    renderPage(canned({ stock_repeat_book: err('invalid_input', { field: 'effectiveDate', reason: 'before it was taken back', takenBackOn: '2026-12-23' }) }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    expect(await screen.findByText(S.day.afterBack.replaceAll('{date}', '23.12.2026'))).toBeInTheDocument();
  });

  it('two lots both at 0 leave the item out: one line saying 0, never the planned quantity', async () => {
    const asked: Asked = [];
    const two = { ...REFILL, lines: [...REFILL.lines, { itemId: 'it_salt', itemName: 'Regeneriersalz 25 kg', qty: 3, unitCostMinor: null }] };
    renderPage(canned({}, [WASH, ICE, two]), { asked });
    await screen.findAllByText('Nachschub Kühlraum');
    await openDay('Nachschub Kühlraum');
    await userEvent.click(await screen.findByRole('button', { name: S.day.secondLot }));
    for (const f of screen.getAllByRole('textbox', { name: S.day.qty.replace('{item}', 'Mineralwasser 1 l') })) {
      await userEvent.clear(f);
      await userEvent.type(f, '0');
    }
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]!.lines).toEqual([
      { itemId: 'it_water', qty: 0 },
      { itemId: 'it_salt', qty: 3 },
    ]);
  });

  it('a rhythm typed and typed back leaves «Ab» where it stood', async () => {
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_save: ok(ICE) }), { asked });
    await screen.findAllByText('Eis vom Eiswerk');
    await openDay('Eis vom Eiswerk');
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const form = await screen.findByRole('dialog', { name: S.form.title });
    const every = everyOf(form);
    await userEvent.clear(every);
    await userEvent.type(every, '2');
    await userEvent.clear(every);
    await userEvent.type(every, '1');
    await userEvent.tab();
    await new Promise((r) => setTimeout(r, 50));
    for (const call of sent(asked, 'stock_repeat_save')) expect(call.every === 1 ? call.startOn : '2026-11-04').toBe('2026-11-04');
    expect(within(form).queryByText(S.form.movedStart.replace('{date}', '16.12.2026'))).toBeNull();
  });

  it('a refusal that arrives after the day was closed is still said, by the page', async () => {
    const late = held();
    renderPage(canned({ stock_repeat_book: () => late.answer }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await openDay('Mittel für die Leergutwäsche');
    expect(screen.queryByRole('button', { name: S.day.book })).toBeNull();
    late.go(err('insufficient_stock', { itemId: 'it_soap', available: 1, requested: 2 }));
    const why = S.day.undoShort.replace('{available}', '1');
    expect(await screen.findByText(S.day.refused.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026').replace('{why}', why))).toBeInTheDocument();
  });

  it('a take-back refused after its day was closed is said in its own words: the day stays booked, never «nicht gebucht»', async () => {
    const late = held();
    renderPage(canned({ stock_repeat_book: () => late.answer }));
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${S.group.done}`) }));
    const booked = (await screen.findByText('16.12.2026')).closest('tr') as HTMLElement;
    await userEvent.click(booked);
    await userEvent.click(screen.getByRole('button', { name: S.day.takeBack }));
    await userEvent.click(booked);
    await act(async () => late.go(err('insufficient_stock', { itemId: 'it_ice', available: 6, requested: -20 })));
    const why = S.day.undoShort.replace('{available}', '6');
    expect(await screen.findByText(S.day.refused.back.replace('{name}', 'Eis vom Eiswerk').replace('{date}', '16.12.2026').replace('{why}', why))).toBeInTheDocument();
    expect(screen.queryByText(new RegExp('^' + S.day.refused.booked.split(':')[0] + ':'))).toBeNull();
    // Opened again, the day still says at its place what was refused.
    await userEvent.click((await screen.findByText('16.12.2026')).closest('tr') as HTMLElement);
    expect(await screen.findByText(SHORT_ICE)).toBeInTheDocument();
  });

  it('an undo step overtaken by hand sends nothing and says nothing untrue; the step leaves the line', async () => {
    const asked: Asked = [];
    renderPage(moving(), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'));
    // Taken back by the day's own button, not by the message.
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${S.group.done}`) }));
    await userEvent.click((await screen.findAllByText('21.12.2026'))[0]!.closest('tr') as HTMLElement);
    await userEvent.click(await screen.findByRole('button', { name: S.day.takeBack }));
    // Taken back it stays open, with its fields.
    await screen.findByRole('button', { name: S.day.book });
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(2);
    await userEvent.keyboard('{Control>}z{/Control}');
    await new Promise((r) => setTimeout(r, 30));
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    // The step is gone: another Ctrl+Z finds nothing to do.
    await userEvent.keyboard('{Control>}z{/Control}');
    await new Promise((r) => setTimeout(r, 30));
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(2);
  });

  it('a day somebody else booked meanwhile, answered after the day was closed: the page says it in the same plain words', async () => {
    const late = held();
    renderPage(canned({ stock_repeat_book: () => late.answer }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await openDay('Mittel für die Leergutwäsche');
    await act(async () => late.go(err('stock_repeat_booked', { repeatId: 'rep_wash', on: '2026-12-21' })));
    expect(await screen.findByText(S.day.refused.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026').replace('{why}', S.day.already))).toBeInTheDocument();
    expect(screen.queryByText(/\{on\}/)).toBeNull();
  });

  it('a day somebody else booked meanwhile says so in plain words', async () => {
    renderPage(canned({ stock_repeat_book: err('stock_repeat_booked', { repeatId: 'rep_wash', on: '2026-12-21' }) }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    expect(await screen.findByText(S.day.already)).toBeInTheDocument();
    expect(screen.queryByText(/\{on\}/)).toBeNull();
  });

  it('a second click while a day is under way sends nothing more', async () => {
    const late = held();
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_book: () => late.answer }), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    const book = screen.getByRole('button', { name: S.day.book });
    await userEvent.click(book);
    await userEvent.click(book);
    await userEvent.click(screen.getByRole('button', { name: S.day.skip }));
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(1);
    expect(sent(asked, 'stock_repeat_skip')).toHaveLength(0);
    await act(async () => late.go(ok(WASH)));
  });

  it('a booking answered late says so and leaves the day opened meanwhile alone, with what was typed', async () => {
    const late = held();
    renderPage(canned({ stock_repeat_book: () => late.answer }));
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await openDay('Eis vom Eiswerk');
    const qty = screen.getByRole('textbox', { name: S.day.qty.replace('{item}', 'Eiswürfel 10 kg') }) as HTMLInputElement;
    await userEvent.clear(qty);
    await userEvent.type(qty, '17');
    late.go(ok(WASH));
    expect(await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'))).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect((screen.getByRole('textbox', { name: S.day.qty.replace('{item}', 'Eiswürfel 10 kg') }) as HTMLInputElement).value).toBe('17');
  });

  it('a line added to the repeat while its day is open gets its quantity field in that day', async () => {
    let more = false;
    const grown = () => ({ ...WASH, lines: [...WASH.lines, { itemId: 'it_salt', itemName: 'Regeneriersalz 25 kg', qty: 3, unitCostMinor: null }] });
    const base = canned();
    const list = base.stock_repeat_list as Handler;
    renderPage({ ...base, stock_repeat_list: (input) => (more && input.repeatId === 'rep_wash' ? ok(grown()) : list(input)), stock_repeat_save: () => ((more = true), ok(grown())) });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    expect(screen.queryByRole('textbox', { name: S.day.qty.replace('{item}', 'Regeneriersalz 25 kg') })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const form = await screen.findByRole('dialog', { name: S.form.title });
    await userEvent.type(within(form).getByRole('textbox', { name: S.form.name }), ' neu');
    await userEvent.tab();
    await userEvent.click(within(form).getByRole('button', { name: S.form.close }));
    expect(await screen.findByRole('textbox', { name: S.day.qty.replace('{item}', 'Regeneriersalz 25 kg') })).toHaveValue('3');
  });

  it('a skipped day shows its reason and is offered again', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${S.group.done}`) }));
    await userEvent.click((await screen.findByText('09.12.2026')).closest('tr') as HTMLElement);
    expect(screen.getByText(S.day.skippedWhy.replace('{reason}', 'Eiswerk geschlossen'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.day.offerAgain }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_skip')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_skip')[0]).toMatchObject({ repeatId: 'rep_ice', on: '2026-12-09', offerAgain: true });
  });

  it('`inventory.repeats_done = show` opens the done days with the page', async () => {
    renderPage(canned(), { prefs: { 'inventory.repeats_done': 'show' } });
    expect(await screen.findByText('16.12.2026')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(`^${S.group.done}`) })).toHaveAttribute('aria-expanded', 'true');
  });

  it('without the right the acts stay with a padlock, nothing is sent, and there is no «Neue Wiederholung»', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked, caps: ['read_master_data'] });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    const add = screen.getByRole('button', { name: S.new });
    expect(add).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(add);
    expect(screen.queryByRole('dialog')).toBeNull();
    await openDay('Mittel für die Leergutwäsche');
    const book = screen.getByRole('button', { name: S.day.book });
    expect(book).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(book);
    await userEvent.click(screen.getByRole('button', { name: S.day.skip }));
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
    expect(sent(asked, 'stock_repeat_skip')).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: S.day.qty.replace('{item}', 'Reiniger 5 l') })).toHaveAttribute('readonly');
  });

  it('the search narrows the days to a repeat or a place', async () => {
    renderPage(canned());
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.keyboard('/');
    await userEvent.type(screen.getByRole('searchbox', { name: S.search }), 'eiswerk');
    await waitFor(() => expect(screen.queryAllByText('Mittel für die Leergutwäsche')).toHaveLength(0));
    expect(screen.getAllByText('Eis vom Eiswerk').length).toBeGreaterThan(0);
  });

  it.each(['due_days', 'per_repeat', 'week_plan'])('a search that finds nothing says «Nichts gefunden» once (%s)', async (view) => {
    // Locked to its own page, so «Je Wiederholung» does not move to the tab.
    render(
      <TillClientProvider client={new TillClient(fakeTransport(canned()))}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={seededPrefs({ 'inventory.repeats_view': view })}>
              <MemoryRouter>
                <StockRepeats headSlots={{ tools: document.body, act: null }} />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.keyboard('/');
    await userEvent.type(screen.getByRole('searchbox', { name: S.search }), 'zzz');
    await waitFor(() => expect(screen.queryByText('Mittel für die Leergutwäsche')).toBeNull());
    expect(screen.getAllByText(S.none.title)).toHaveLength(1);
  });
});

describe('Wiederholungen, what an agent proposes for a day', () => {
  const PROPOSAL = (over: Record<string, unknown> = {}, lines = [{ itemId: 'it_soap', qty: 3 }]) => ({
    actionId: 'act_1',
    actionTool: 'stock_repeat_book',
    status: 'pending',
    agentReason: 'Der Bestand reicht',
    payload: { repeatId: 'rep_wash', on: '2026-12-21', lines, effectiveDate: '2026-12-21' },
    ...over,
  });
  const proposing = (action: unknown, over: Canned = {}) => canned({ list_drafted_actions: ok({ actions: [action] }), ...over });
  const openWash = async () => {
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
  };

  it('stands in its day with its reason and the quantity it would change; accepted as it is, it is approved and nothing else is booked', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL()), { asked });
    await openWash();
    expect(screen.getByText(S.day.proposed.replace('{reason}', 'Der Bestand reicht'))).toBeInTheDocument();
    expect(screen.getByText('3 Kanister', { exact: false, selector: '.stock-repeats__was' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: S.day.book })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    await waitFor(() => expect(sent(asked, 'approve_drafted_action')).toEqual([{ workspaceId: 'ws_test', actionId: 'act_1' }]));
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
    expect(await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'))).toBeInTheDocument();
  });

  it('accepted with another value, the day is booked as it stands and the proposal is closed after it', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL({}, [{ itemId: 'it_soap', qty: 2 }])), { asked });
    await openWash();
    await userEvent.clear(qtyField('Reiniger 5 l'));
    await userEvent.type(qtyField('Reiniger 5 l'), '4');
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    await waitFor(() => expect(sent(asked, 'reject_drafted_action')).toHaveLength(1));
    expect(sent(asked, 'approve_drafted_action')).toHaveLength(0);
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(1);
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21', lines: [{ itemId: 'it_soap', qty: 4 }], effectiveDate: '2026-12-21' });
    expect(typeof sent(asked, 'stock_repeat_book')[0]!.idempotencyKey).toBe('string');
    expect(asked.findIndex((a) => a.action === 'stock_repeat_book')).toBeLessThan(asked.findIndex((a) => a.action === 'reject_drafted_action'));
  });

  it('a booking with another value that is refused keeps the proposal', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL({}, [{ itemId: 'it_soap', qty: 2 }]), { stock_repeat_book: err('insufficient_stock', { itemId: 'it_soap', available: 1, requested: 4 }) }), { asked });
    await openWash();
    await userEvent.clear(qtyField('Reiniger 5 l'));
    await userEvent.type(qtyField('Reiniger 5 l'), '4');
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    await screen.findByRole('button', { name: S.day.take1.replace('{available}', '1 Kanister') });
    expect(sent(asked, 'reject_drafted_action')).toHaveLength(0);
  });

  it('declined, it is turned down and nothing is booked', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL()), { asked });
    await openWash();
    await userEvent.click(screen.getByRole('button', { name: S.day.decline }));
    await waitFor(() => expect(sent(asked, 'reject_drafted_action')).toEqual([{ workspaceId: 'ws_test', actionId: 'act_1' }]));
    expect(sent(asked, 'approve_drafted_action')).toHaveLength(0);
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
  });

  it('without the right to decide, both stay with a padlock and nothing is sent', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL()), { asked, caps: ['read_master_data', 'manage_master_data'] });
    await openWash();
    for (const name of [S.day.decline, S.day.accept]) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(button);
    }
    expect(sent(asked, 'approve_drafted_action')).toHaveLength(0);
    expect(sent(asked, 'reject_drafted_action')).toHaveLength(0);
  });

  it('with the right to decide but not to book, it can be declined only', async () => {
    renderPage(proposing(PROPOSAL()), { caps: ['read_master_data', 'manage_agent_dial'] });
    await openWash();
    expect(screen.getByRole('button', { name: S.day.decline })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: S.day.accept })).toHaveAttribute('aria-disabled', 'true');
  });

  it('one whose day changed since is left out: the plain day stands', async () => {
    renderPage(proposing(PROPOSAL({ changedSinceProposal: true })));
    await openWash();
    expect(screen.getByRole('button', { name: S.day.book })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: S.day.accept })).toBeNull();
  });

  it('a line that names no quantity is the planned one, and a serial number is one piece: never 0, and the number goes along', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL({}, [{ itemId: 'it_soap' }] as never)), { asked });
    await openWash();
    expect(qtyField('Reiniger 5 l')).toHaveValue('2');
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    await waitFor(() => expect(sent(asked, 'approve_drafted_action')).toHaveLength(1));
  });

  it('a serial number the draft names goes along when the day is booked on another date', async () => {
    const asked: Asked = [];
    let n = 0;
    const base = canned();
    const locked = err('period_locked', { nextOpenDate: '2026-12-22' });
    renderPage(
      proposing(PROPOSAL({}, [{ itemId: 'it_soap', serialId: 'ser_7' }] as never), {
        approve_drafted_action: () => (++n === 1 ? locked : ok()),
        stock_repeat_book: base.stock_repeat_book!,
        list_items: ok({ items: ITEMS.map((i) => (i.id === 'it_soap' ? { ...i, trackingMode: 'serial' } : i)) }),
      }),
      { asked },
    );
    await openWash();
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    const fix = await screen.findByRole('button', { name: S.day.locked.replace('{month}', 'Dezember 2026').replace('{date}', '22.12.2026') });
    await userEvent.click(fix);
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    // The day the person took, not the draft's: booked by hand, and the draft is closed after it.
    await waitFor(() => expect(sent(asked, 'reject_drafted_action')).toHaveLength(1));
    expect(sent(asked, 'approve_drafted_action')).toHaveLength(1);
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ on: '2026-12-21', effectiveDate: '2026-12-22', lines: [{ itemId: 'it_soap', qty: 1, serialId: 'ser_7' }] });
  });

  it('a changed proposal for a day still to come is booked today, as by hand, never ahead', async () => {
    const asked: Asked = [];
    renderPage(proposing(PROPOSAL({ payload: { repeatId: 'rep_wash', on: '2026-12-28', lines: [{ itemId: 'it_soap', qty: 2 }] } })), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByText('28.12.2026').closest('tr') as HTMLElement);
    await userEvent.clear(qtyField('Reiniger 5 l'));
    await userEvent.type(qtyField('Reiniger 5 l'), '4');
    await userEvent.click(screen.getByRole('button', { name: S.day.accept }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ on: '2026-12-28', effectiveDate: TODAY });
  });
});

describe('Wiederholungen, goods that have left since a booked day', () => {
  const GONE = [
    { movementId: 'mv_1', on: '2026-12-18', itemId: 'it_ice', qty: 8, refKind: 'delivery_note', name: 'LS-0042', undo: { act: 'delivery_note_reverse', deliveryNoteId: 'dn_1' } },
    { movementId: 'mv_2', on: '2026-12-19', itemId: 'it_ice', qty: 4, refKind: 'stock_repeat', name: 'Mittel für die Leergutwäsche', undo: { act: 'stock_repeat_book', repeatId: 'rep_wash', on: '2026-12-14' } },
    { movementId: 'mv_3', on: '2026-12-20', itemId: 'it_ice', qty: 2, refKind: null, name: null, undo: null },
  ];
  const short = err('insufficient_stock', { itemId: 'it_ice', locationId: 'loc_cold', available: 6, requested: -20 });
  const book = (): Canned => {
    const base = canned({ stock_repeat_book: (input) => (input.repeatId === 'rep_ice' ? short : ok(WASH)) });
    return withDay(base, { gone: GONE, goneTotal: 5 });
  };
  const openGone = async () => {
    await openDone('16.12.2026');
    await userEvent.click(screen.getByRole('button', { name: S.day.takeBack }));
    await userEvent.click(await screen.findByRole('button', { name: S.day.goneShow }));
    return screen.getByRole('list');
  };

  it('are listed behind «Abgänge zeigen», each with its way back', async () => {
    renderPage(book());
    const list = await openGone();
    expect(within(list).getByText('LS-0042').closest('li')).toHaveTextContent(S.day.note.replace('{number}', 'LS-0042'));
    expect(within(list).getByRole('button', { name: S.day.cancel })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: S.day.takeBack })).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: S.moves })).toHaveAttribute('href', '/inventory-movements');
    expect(within(list).getByRole('link', { name: S.day.goneMore.replace('{n}', '2') })).toHaveAttribute('href', '/inventory-movements');
    await userEvent.click(screen.getByRole('button', { name: S.day.goneHide }));
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('a delivery note is cancelled with its reason, which is asked for first and sent along', async () => {
    const asked: Asked = [];
    renderPage(book(), { asked });
    const list = await openGone();
    await userEvent.click(within(list).getByRole('button', { name: S.day.cancel }));
    const dialog = await screen.findByRole('dialog', { name: S.day.cancelTitle.replace('{number}', 'LS-0042') });
    await userEvent.click(within(dialog).getByRole('button', { name: S.day.cancel }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(sent(asked, 'delivery_note_reverse')).toHaveLength(0);
    await userEvent.type(within(dialog).getByRole('textbox'), 'Falsche Menge');
    await userEvent.click(within(dialog).getByRole('button', { name: S.day.cancel }));
    await waitFor(() => expect(sent(asked, 'delivery_note_reverse')).toHaveLength(1));
    const call = sent(asked, 'delivery_note_reverse')[0]!;
    expect(call).toMatchObject({ workspaceId: 'ws_test', deliveryNoteId: 'dn_1', reason: 'Falsche Menge' });
    expect(typeof call.idempotencyKey).toBe('string');
    expect(await screen.findByText(S.day.said.cancelled.replace('{name}', S.day.note.replace('{number}', 'LS-0042')).replace('{qty}', '8 Sack').replace('{place}', S.day.backIn.replace('{place}', 'Kühlraum')))).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    // 6 and 8 are back: still short of 20, and the day says so with the new figure.
    expect(screen.getByText(SHORT_ICE.replace('6 Sack', '14 Sack'))).toBeInTheDocument();
  });

  it('a cancel the engine refuses stays in its window', async () => {
    renderPage({ ...book(), delivery_note_reverse: err('invalid_transition') });
    const list = await openGone();
    await userEvent.click(within(list).getByRole('button', { name: S.day.cancel }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Falsche Menge');
    await userEvent.click(within(dialog).getByRole('button', { name: S.day.cancel }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(SHORT_ICE)).toBeInTheDocument();
  });

  it('a day of another repeat is taken back from the list', async () => {
    const asked: Asked = [];
    renderPage(book(), { asked });
    const list = await openGone();
    await userEvent.click(within(list).getByRole('button', { name: S.day.takeBack }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_book')[1]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-14', takeBack: true });
    expect(sent(asked, 'delivery_note_reverse')).toHaveLength(0);
    expect(await screen.findByText(SHORT_ICE.replace('6 Sack', '10 Sack'))).toBeInTheDocument();
  });

  it('only the item that is missing is listed, and a note that names it twice brings back both quantities', async () => {
    const twice = [
      GONE[0]!,
      { ...GONE[0]!, movementId: 'mv_1b', qty: 3 },
      { ...GONE[0]!, movementId: 'mv_1c', itemId: 'it_salt', qty: 7 },
    ];
    const base = canned({ stock_repeat_book: (input) => (input.repeatId === 'rep_ice' ? short : ok(WASH)) });
    renderPage(withDay(base, { gone: twice, goneTotal: 3 }));
    const list = await openGone();
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(within(list).getAllByRole('button', { name: S.day.cancel })[0]!);
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Falsche Menge');
    await userEvent.click(within(dialog).getByRole('button', { name: S.day.cancel }));
    expect(await screen.findByText(SHORT_ICE.replace('6 Sack', '17 Sack'))).toBeInTheDocument();
  });

  it('of an item with lots only the missing lot is listed', async () => {
    const base = canned({ stock_repeat_book: (input) => (input.repeatId === 'rep_ice' ? err('insufficient_stock', { itemId: 'it_ice', lotId: 'lot_b', available: 6, requested: -20 }) : ok(WASH)) });
    renderPage(withDay(base, { gone: [{ ...GONE[0]!, lotId: 'lot_a' }, { ...GONE[2]!, lotId: 'lot_b' }], goneTotal: 2 }));
    const list = await openGone();
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText('20.12.2026')).toBeInTheDocument();
  });

  it('without the right to issue, the cancel keeps a padlock that says the cause, and nothing is sent', async () => {
    const asked: Asked = [];
    renderPage(book(), { asked, caps: ['read_master_data', 'manage_master_data', 'cancel_bookings'] });
    const list = await openGone();
    const cancel = within(list).getByRole('button', { name: S.day.cancel });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(cancel);
    await waitFor(() => expect(screen.getAllByRole('tooltip').map((e) => e.textContent)).toContain(S.day.noRightSales));
    await userEvent.click(cancel);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent(asked, 'delivery_note_reverse')).toHaveLength(0);
  });

  it('who books and may not cancel takes nothing back: the day keeps its padlock, and the message offers no undo', async () => {
    const asked: Asked = [];
    renderPage(moving(), { asked, caps: ['read_master_data', 'manage_master_data', 'issue'] });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await openDay('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await screen.findByText(S.day.said.booked.replace('{name}', 'Mittel für die Leergutwäsche').replace('{date}', '21.12.2026'));
    await userEvent.keyboard('{Control>}z{/Control}');
    await openDone('16.12.2026');
    const back = screen.getByRole('button', { name: S.day.takeBack });
    expect(back).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(back);
    await waitFor(() => expect(screen.getAllByRole('tooltip').map((e) => e.textContent)).toContain(S.day.noRightCancel));
    await userEvent.click(back);
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(1);
  });

  it('the right to issue alone does not reach a cancel: the take-back it starts from is locked, with its cause', async () => {
    const asked: Asked = [];
    renderPage(book(), { asked, caps: ['read_master_data', 'issue'] });
    await openDone('16.12.2026');
    const own = screen.getByRole('button', { name: S.day.takeBack });
    expect(own).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(own);
    await waitFor(() => expect(screen.getAllByRole('tooltip').map((e) => e.textContent)).toContain(S.day.noRight));
    await userEvent.click(own);
    expect(sent(asked, 'stock_repeat_book')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: S.day.goneShow })).toBeNull();
  });
});

describe('Wiederholungen, the gear switches `stock.repeats`', () => {
  const openGear = async () => {
    await userEvent.click(document.querySelector('.page-view__trigger') as HTMLElement);
    return screen.findByRole('radiogroup', { name: S.gear.on });
  };

  it('switches the repeats off and on', async () => {
    const asked: Asked = [];
    let on = true;
    const base = canned();
    renderPage(
      {
        ...base,
        stock_repeat_list: (input) => (on ? (base.stock_repeat_list as Handler)(input) : err('setting_off', { setting: 'stock.repeats' })),
        settings_set: (input) => ((on = input.value === 'on'), ok()),
      },
      { asked },
    );
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.click(within(await openGear()).getByRole('radio', { name: S.gear.off }));
    expect(await screen.findByText(S.off.title)).toBeInTheDocument();
    expect(sent(asked, 'settings_set')[0]).toMatchObject({ workspaceId: 'ws_test', key: 'stock.repeats', value: 'off' });
    expect(typeof sent(asked, 'settings_set')[0]!.idempotencyKey).toBe('string');
    await userEvent.click(screen.getByRole('button', { name: S.off.action }));
    expect((await screen.findAllByText('Mittel für die Leergutwäsche')).length).toBeGreaterThan(0);
    expect(sent(asked, 'settings_set')[1]).toMatchObject({ key: 'stock.repeats', value: 'on' });
  });

  it('without the right to change settings the switch is locked, and so is «Einschalten»', async () => {
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_list: err('setting_off', { setting: 'stock.repeats' }) }), { asked, caps: ['read_master_data'] });
    const act = await screen.findByRole('button', { name: S.off.action });
    expect(act).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(act);
    for (const radio of within(await openGear()).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(sent(asked, 'settings_set')).toHaveLength(0);
  });
});

describe('Wiederholungen, the states', () => {
  it('the company setting is off: the page says so and switches it on in place', async () => {
    const asked: Asked = [];
    renderPage(canned({ stock_repeat_list: err('setting_off', { setting: 'stock.repeats' }) }), { asked });
    expect(await screen.findByText(S.off.title)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.off.action }));
    await waitFor(() => expect(sent(asked, 'settings_set')).toHaveLength(1));
    expect(sent(asked, 'settings_set')[0]).toMatchObject({ key: 'stock.repeats', value: 'on' });
  });

  it('nothing written down yet: one line with its act, which opens the form', async () => {
    renderPage(canned({}, []));
    expect(await screen.findByText(S.empty.title)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: S.new }).at(-1)!);
    expect(await screen.findByRole('dialog', { name: S.form.titleNew })).toBeInTheDocument();
  });

  it('no right to read: the padlock, never an empty list', async () => {
    renderPage(canned({ stock_repeat_list: { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_master_data' } } }));
    await waitFor(() => expect(document.querySelector('.state-panel')).not.toBeNull());
    expect(screen.queryByText(S.empty.title)).toBeNull();
  });

  it('a read that failed shows the error with a way to try again, never an empty list', async () => {
    renderPage(canned({ stock_repeat_list: { status: 503, body: { ok: false, error: 'store_busy' } } }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.queryByText(S.empty.title)).toBeNull();
  });
});

/** «Je Wiederholung» as it stands on its tab: the page hands it the head's two places. */
function renderTab(opts: { asked?: Asked; canned?: Canned } = {}) {
  const tools = document.body.appendChild(document.createElement('div'));
  const actSlot = document.body.appendChild(document.createElement('div'));
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(opts.canned ?? canned(), opts.asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={seededPrefs({ 'inventory.repeats_view': 'per_repeat' })}>
            <MemoryRouter>
              <StockRepeats headSlots={{ tools, act: actSlot }} />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Wiederholungen, the view setting `inventory.repeats_view`', () => {
  it('registers all three forms, «Fällige Tage» the default, and the done days folded by default', () => {
    const view = INVENTORY_PREFS.find((p) => p.key === 'inventory.repeats_view')!;
    expect(view.schema).toEqual({ type: 'enum', values: ['due_days', 'per_repeat', 'week_plan'] });
    expect(view.default).toBe('due_days');
    expect(view.scope).toBe('person');
    expect(Object.keys(view.valueLabels ?? {})).toEqual(['due_days', 'per_repeat', 'week_plan']);
    const done = INVENTORY_PREFS.find((p) => p.key === 'inventory.repeats_done')!;
    expect(done.schema).toEqual({ type: 'enum', values: ['fold', 'show'] });
    expect(done.default).toBe('fold');
  });

  it('`per_repeat` chosen on the page moves to the «Lager» tab of «Wiederkehrend»', async () => {
    renderPage(canned(), { prefs: { 'inventory.repeats_view': 'per_repeat' } });
    expect(await screen.findByTestId('where')).toHaveTextContent('/recurring?tab=lager');
  });

  it('the page gear offers the three forms and switching shows the other view', async () => {
    renderPage(canned());
    await screen.findAllByText('Mittel für die Leergutwäsche');
    const head = screen.getByRole('heading', { name: S.title }).closest('.surface-header') as HTMLElement;
    await userEvent.click(head.querySelector('.page-view__trigger') as HTMLElement);
    for (const name of ['Fällige Tage', 'Je Wiederholung', 'Wochenplan']) expect(await screen.findByRole('radio', { name })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Wochenplan' }));
    expect(await screen.findByRole('button', { name: S.plan.later })).toBeInTheDocument();
  });

  it('`per_repeat`: one row per repeat with rhythm, next day and due count; a day of the opened repeat opens the same day', async () => {
    const asked: Asked = [];
    renderTab({ asked });
    const wash = (await screen.findAllByText('Mittel für die Leergutwäsche'))[0]!.closest('tr') as HTMLElement;
    expect(within(wash).getByText(S.rhythm.week1.replace('{weekday}', 'Montag'))).toBeInTheDocument();
    expect(within(wash).getByText('28.12.2026')).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(4);
    await userEvent.click(wash);
    // The day that waits longest opens with its repeat.
    expect(await screen.findByRole('button', { name: /21\.12\.2026/ })).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21', lines: [{ itemId: 'it_soap', qty: 2 }] });
  });

  const WEEK = (n: string) => new RegExp(`^${S.col.week.replace('{n}', n)}`);
  const weekHeads = () => screen.getAllByRole('columnheader').map((h) => h.querySelector('small')?.textContent ?? '').filter((x) => x !== '');
  const plan = { 'inventory.repeats_view': 'week_plan' };

  it('`week_plan`: six weeks around today, a mark per day, and a mark opens the same day', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked, prefs: plan });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(weekHeads()).toEqual(['07.12.', '14.12.', '21.12.', '28.12.', '04.01.', '11.01.']);
    expect(screen.getByRole('columnheader', { name: WEEK('52') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: S.plan.dayBooked.replace('{date}', '14.12.2026') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: S.plan.dayNext.replace('{date}', '28.12.2026') })).toBeInTheDocument();
    const due = screen.getByRole('button', { name: S.plan.dayDue.replace('{date}', '21.12.2026') });
    expect(due).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(due);
    expect(due).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(S.plan.dayTitle.replace('{weekday}', 'Montag').replace('{date}', '21.12.2026'))).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_book')[0]).toMatchObject({ repeatId: 'rep_wash', on: '2026-12-21' });
  });

  it('moves by all weeks but one, closes the opened day, and «Heute» comes back', async () => {
    renderPage(canned(), { prefs: plan });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(screen.queryByRole('button', { name: S.plan.today })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: S.plan.dayDue.replace('{date}', '21.12.2026') }));
    await userEvent.click(screen.getByRole('button', { name: S.plan.later }));
    expect(weekHeads()[0]).toBe('11.01.');
    expect(screen.queryByRole('button', { name: S.day.book })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: S.plan.today }));
    expect(weekHeads()[0]).toBe('07.12.');
    await userEvent.click(screen.getByRole('button', { name: S.plan.earlier }));
    expect(weekHeads()[0]).toBe('02.11.');
  });

  it('the name opens the repeat’s form, the row itself opens nothing', async () => {
    renderPage(canned(), { prefs: plan });
    const name = await screen.findByRole('button', { name: /^Eis vom Eiswerk/ });
    await userEvent.click(within(name.closest('tr')!).getAllByRole('cell')[0]!);
    expect(screen.queryByRole('button', { name: S.day.book })).toBeNull();
    await userEvent.click(name);
    const form = await screen.findByRole('dialog', { name: S.form.title });
    expect((within(form).getByRole('textbox', { name: S.form.name }) as HTMLInputElement).value).toBe('Eis vom Eiswerk');
  });
});

describe('Wiederholungen, the room the list has', () => {
  const realRect = Element.prototype.getBoundingClientRect;
  const mediaBefore = window.matchMedia;
  const observerBefore = globalThis.ResizeObserver;
  afterEach(() => {
    Element.prototype.getBoundingClientRect = realRect;
    window.matchMedia = mediaBefore;
    globalThis.ResizeObserver = observerBefore;
  });
  const width = (px: number) => {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      return this.classList.contains('stock-repeats') ? ({ width: px, left: 0, right: px, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect) : realRect.call(this);
    };
  };
  const phone = () => {
    window.matchMedia = vi.fn((query: string) => ({ matches: query === '(max-width: 719px)', media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  };
  const heads = () => screen.getAllByRole('columnheader').map((h) => h.textContent ?? '');

  it('narrower than 980px drops the place and item columns; the place stands under the name', async () => {
    width(900);
    renderPage(canned());
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(heads().some((h) => h.includes(S.col.day))).toBe(true);
    expect(heads().some((h) => h.includes(S.col.place))).toBe(false);
    expect(within(rowOf('Eis vom Eiswerk')).getByText('Kühlraum')).toBeInTheDocument();
    await openDay('Mittel für die Leergutwäsche');
    expect(await screen.findByText(S.day.planned.replace('{qty}', '2 Kanister'))).toBeInTheDocument();
    expect(screen.queryByText(S.col.planned)).toBeNull();
  });

  it('a narrower week plan shows four weeks', async () => {
    width(900);
    renderPage(canned(), { prefs: { 'inventory.repeats_view': 'week_plan' } });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(screen.getAllByRole('columnheader')).toHaveLength(1 + 4);
  });

  it('a phone has two columns, what belongs to a day under its name, and the form is a modal sheet', async () => {
    phone();
    const asked: Asked = [];
    renderPage(canned(), { asked });
    await screen.findAllByText('Mittel für die Leergutwäsche');
    expect(heads().some((h) => h.includes(S.col.day))).toBe(false);
    expect(within(rowOf('Eis vom Eiswerk')).getByText(`23.12.2026, ${S.kind.receipt}, Kühlraum`)).toBeInTheDocument();
    await openDay('Mittel für die Leergutwäsche');
    expect(await screen.findByText(S.day.thereAndPlanned.replace('{there}', '6 Kanister').replace('{planned}', '2 Kanister'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.day.book }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_book')).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    expect(await screen.findByRole('dialog', { name: S.form.titleNew })).toHaveAttribute('aria-modal', 'true');
  });

  it('on a wide screen the form is docked, not modal: the page stays in use beside it', async () => {
    renderPage(canned());
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    expect(await screen.findByRole('dialog', { name: S.form.titleNew })).not.toHaveAttribute('aria-modal');
    await openDay('Mittel für die Leergutwäsche');
    expect(screen.getByRole('button', { name: S.day.book })).toBeInTheDocument();
  });
});

/** A book that holds the ice repeat as the engine would: a save changes it, the next read answers it. `save` may answer in its place. */
function iceBook(save?: (input: Record<string, unknown>, n: number) => RestResponse | Promise<RestResponse> | undefined) {
  let ice: { repeat: Record<string, unknown>; lines: Record<string, unknown>[]; days: unknown[] } = { repeat: { ...ICE.repeat }, lines: ICE.lines.map((l) => ({ ...l })), days: ICE.days };
  let n = 0;
  const base = canned();
  const list = base.stock_repeat_list as Handler;
  const take = (input: Record<string, unknown>) => {
    const { workspaceId: _w, repeatId: _r, expected: _e, idempotencyKey: _k, lines, ...head } = input;
    ice = { ...ice, repeat: { ...ice.repeat, ...head }, lines: Array.isArray(lines) ? (lines as Record<string, unknown>[]).map((l) => ({ itemName: ITEMS.find((i) => i.id === l.itemId)?.name ?? '', unitCostMinor: null, ...l })) : ice.lines };
    return ok(ice);
  };
  const book: Canned = {
    ...base,
    stock_repeat_list: (input) => (input.repeatId === 'rep_ice' ? ok(ice) : list(input)),
    stock_repeat_save: async (input) => {
      const own = await save?.(input, ++n);
      if (own === undefined) return take(input);
      return own.body.ok ? take(input) : own;
    },
    stock_repeat_close: (input) => {
      ice = { ...ice, repeat: { ...ice.repeat, status: input.reopen === true ? 'active' : 'closed' } };
      return ok(ice);
    },
  };
  /** Somebody else changes the repeat. */
  const elsewhere = (head: Record<string, unknown>) => {
    ice = { ...ice, repeat: { ...ice.repeat, ...head } };
  };
  return { book, elsewhere, name: () => ice.repeat.name };
}
const lost: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };

// «Alle» is not found by its name: `Field` puts its id on the wrapper span as well, so the label names no input.
describe('Wiederholungen, the form of a repeat', () => {
  beforeEach(() => {
    kept.anew();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  /** Opens the form of the ice repeat from its day, read and ready to type in. */
  const openIce = async () => {
    await screen.findAllByText('Eis vom Eiswerk');
    await openDay('Eis vom Eiswerk');
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const form = await screen.findByRole('dialog', { name: S.form.title });
    await waitFor(() => expect(within(form).getByRole('textbox', { name: S.form.name })).not.toHaveAttribute('readonly'));
    return form;
  };
  const nameOf = (form: HTMLElement) => within(form).getByRole('textbox', { name: S.form.name }) as HTMLInputElement;
  const closeForm = (form: HTMLElement) => userEvent.click(within(form).getByRole('button', { name: S.form.close }));
  const gone = () => waitFor(() => expect(screen.queryByRole('dialog', { name: S.form.title })).toBeNull());
  const saves = (asked: Asked) => sent(asked, 'stock_repeat_save');
  const endIt = async (form: HTMLElement) => {
    await userEvent.click(within(form).getByRole('button', { name: S.form.more }));
    await userEvent.click(await screen.findByRole('menuitem', { name: S.form.end }));
  };
  /** Fills the new form with a name and one item, and leaves the quantity. */
  const fillNew = async (form: HTMLElement, name: string) => {
    await userEvent.type(within(form).getByRole('textbox', { name: S.form.name }), name);
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.addItem }));
    await userEvent.click(await screen.findByRole('option', { name: 'Regeneriersalz 25 kg' }));
    const qty = within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Regeneriersalz 25 kg') });
    await userEvent.clear(qty);
    await userEvent.type(qty, '3');
    await userEvent.tab();
  };
  const openNew = async () => {
    await screen.findAllByText('Mittel für die Leergutwäsche');
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    return screen.findByRole('dialog', { name: S.form.titleNew });
  };

  it('a new repeat is written down once the verb has what it needs, and the same form goes on as that repeat', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    const form = await openNew();
    expect(within(form).getByText(S.form.missing.replace('{what}', `${S.form.missingName}, ${S.form.missingItems}`))).toBeInTheDocument();
    await userEvent.type(within(form).getByRole('textbox', { name: S.form.name }), 'Salz für die Enthärtung');
    await userEvent.tab();
    expect(saves(asked)).toHaveLength(0);
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.addItem }));
    // A service is not stock: it is not offered.
    expect(screen.queryByRole('option', { name: 'Montagestunde' })).toBeNull();
    await userEvent.click(await screen.findByRole('option', { name: 'Regeneriersalz 25 kg' }));
    // A new line starts at 1, its field chosen; nothing goes out before it is left.
    const qty = within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Regeneriersalz 25 kg') });
    expect(qty).toHaveValue('1');
    expect(document.activeElement).toBe(qty);
    expect(saves(asked)).toHaveLength(0);
    await userEvent.clear(qty);
    await userEvent.type(qty, '3');
    await userEvent.tab();
    const stands = document.activeElement;
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    const call = saves(asked)[0]!;
    expect(call).toMatchObject({ workspaceId: 'ws_test', name: 'Salz für die Enthärtung', kind: 'issue', locationId: 'loc_main', toLocationId: null, every: 1, unit: 'week', startOn: '2026-12-25', endOn: null, lines: [{ itemId: 'it_salt', qty: 3 }] });
    expect(call.repeatId).toBeUndefined();
    expect(call.expected).toBeUndefined();
    // The same form, now the repeat's: its title, «Gespeichert», the fields and the cursor where they stood.
    expect(await within(form).findByText(S.form.stored)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: S.form.title })).toBe(form);
    expect(within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Regeneriersalz 25 kg') })).toBe(qty);
    expect(document.activeElement).toBe(stands);
    expect(await screen.findByText(S.form.said.new.replace('{name}', 'Salz für die Enthärtung'))).toBeInTheDocument();
    // The next change goes to the repeat that now exists, never to a second one: only the name, with the name it replaces.
    await userEvent.type(nameOf(form), ' 25 kg');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    const second = saves(asked)[1]!;
    expect(second).toMatchObject({ repeatId: 'rep_new', name: 'Salz für die Enthärtung 25 kg', expected: { name: 'Salz für die Enthärtung' } });
    expect(Object.keys(second).sort()).toEqual(['expected', 'idempotencyKey', 'name', 'repeatId', 'workspaceId']);
    expect(second.idempotencyKey).not.toBe(call.idempotencyKey);
  });

  it('shows the days a rhythm gives, the 31st in a short month included', async () => {
    renderPage(canned());
    const form = await openNew();
    expect(within(form).getByTestId('repeat-preview')).toHaveTextContent('25.12.2026, 01.01.2027, 08.01.2027, 15.01.2027');
  });

  it('a new repeat whose answer is lost goes out again under the same key, never as a second one', async () => {
    const asked: Asked = [];
    let n = 0;
    const base = canned();
    renderPage({ ...base, stock_repeat_save: (input) => (++n === 1 ? lost : (base.stock_repeat_save as Handler)(input)) }, { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(await within(form).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: S.form.titleNew })).toBe(form);
    // Left again as it stands: the same entry, the same key.
    await userEvent.click(within(form).getByRole('textbox', { name: S.form.name }));
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]!.idempotencyKey).toBe(saves(asked)[0]!.idempotencyKey);
    expect(saves(asked)[1]!.repeatId).toBeUndefined();
    expect(await within(form).findByText(S.form.stored)).toBeInTheDocument();
  });

  it('a kept new repeat is found again and goes out as it is shown, under the key it was kept with', async () => {
    const KEY = '00000000-aaaa-bbbb-cccc-000000000000';
    kept.anew();
    writeKept(keptName('user_test', 'ws_test', 'stockRepeats.new'), { v: 2, key: KEY, fields: { name: 'Salz für die Enthärtung', every: '2', lines: [{ itemId: 'it_salt', qty: '', cost: '' }] }, beside: {}, sent: null, state: 'typing', saves: 0 }, 'browser');
    const asked: Asked = [];
    renderPage(canned(), { asked, prefs: { 'forms.keep_entries': 'browser' } });
    const form = await openNew();
    expect(nameOf(form).value).toBe('Salz für die Enthärtung');
    expect(everyOf(form).value).toBe('2');
    expect(form.querySelector('[data-kept]')).not.toBeNull();
    expect(within(form).getByText(S.form.missing.replace('{what}', S.form.missingQty))).toBeInTheDocument();
    expect(saves(asked)).toHaveLength(0);
    await userEvent.type(within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Regeneriersalz 25 kg') }), '4');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(saves(asked)[0]).toMatchObject({ idempotencyKey: KEY, name: 'Salz für die Enthärtung', every: 2, lines: [{ itemId: 'it_salt', qty: 4 }] });
    // Written down, the entry is gone: a new form starts empty.
    await waitFor(() => expect(readKept(keptName('user_test', 'ws_test', 'stockRepeats.new'))).toBeNull());
  });

  it('a new repeat closed while it is written down: what was typed after goes to that repeat, never to a second one', async () => {
    const first = held();
    const asked: Asked = [];
    let n = 0;
    const base = canned();
    renderPage({ ...base, stock_repeat_save: (input) => (++n === 1 ? first.answer : (base.stock_repeat_save as Handler)(input)) }, { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.type(within(form).getByRole('textbox', { name: S.form.name }), ' fein');
    await closeForm(form);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: S.form.titleNew })).toBeNull());
    expect(saves(asked)).toHaveLength(1);
    await act(async () => first.go((base.stock_repeat_save as Handler)(saves(asked)[0]!) as RestResponse));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[0]!.repeatId).toBeUndefined();
    expect(saves(asked)[1]).toMatchObject({ repeatId: 'rep_new', name: 'Salz fein', expected: { name: 'Salz' } });
    expect(saves(asked)[1]!.lines).toBeUndefined();
    expect(await screen.findByText(S.form.said.new.replace('{name}', 'Salz'))).toBeInTheDocument();
    const next = await openNew();
    expect(nameOf(next).value).toBe('');
    expect(next.querySelector('.kept-mark')).toBeNull();
  });

  it('typed on while a new repeat is written down, in the open form: it stays and goes to that repeat', async () => {
    const first = held();
    const asked: Asked = [];
    let n = 0;
    const base = canned();
    renderPage({ ...base, stock_repeat_save: (input) => (++n === 1 ? first.answer : (base.stock_repeat_save as Handler)(input)) }, { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.type(nameOf(form), ' fein');
    await act(async () => first.go((base.stock_repeat_save as Handler)(saves(asked)[0]!) as RestResponse));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ repeatId: 'rep_new', name: 'Salz fein', expected: { name: 'Salz' } });
    expect(nameOf(form).value).toBe('Salz fein');
    // The entry is stored with it: a later «Neu» starts empty and offers nothing a second time.
    await closeForm(form);
    await gone();
    const next = await openNew();
    expect(nameOf(next).value).toBe('');
    expect(within(next).getByText(S.form.missing.replace('{what}', `${S.form.missingName}, ${S.form.missingItems}`))).toBeInTheDocument();
    expect(next.querySelector('.kept-mark')).toBeNull();
    expect(readKept(keptName('user_test', 'ws_test', 'stockRepeats.new'))).toBeNull();
  });

  it('a new repeat closed while it is written down, with what was typed after no longer sendable: said once, with the way to that repeat', async () => {
    const first = held();
    const asked: Asked = [];
    const books = [...ALL];
    const base = canned({}, books);
    renderPage({ ...base, stock_repeat_save: () => first.answer }, { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.clear(within(form).getByRole('textbox', { name: S.form.name }));
    await closeForm(form);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: S.form.titleNew })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    // The books hold it now, and the list reads it.
    books.push({ repeat: HEAD('rep_new', 'Salz', { due: 0 }), lines: [{ itemId: 'it_salt', itemName: 'Regeneriersalz 25 kg', qty: 3, unitCostMinor: null }], days: [] });
    await act(async () => first.go((base.stock_repeat_save as Handler)(saves(asked)[0]!) as RestResponse));
    const said = await screen.findAllByText(S.form.unsendable.replace('{name}', S.new).replace('{what}', S.form.missingName));
    expect(said).toHaveLength(1);
    await userEvent.click(within(said[0]!.parentElement!).getByRole('button', { name: S.form.open }));
    expect(await screen.findByRole('dialog', { name: S.form.title })).toBeInTheDocument();
    expect(saves(asked)).toHaveLength(1);
  });

  it('«Neu» opened again while the repeat is still being written down takes that save over: what is typed there goes to the repeat, and nothing is wiped', async () => {
    const first = held();
    const asked: Asked = [];
    let n = 0;
    const base = canned();
    renderPage({ ...base, stock_repeat_save: (input) => (++n === 1 ? first.answer : (base.stock_repeat_save as Handler)(input)) }, { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await closeForm(form);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: S.form.titleNew })).toBeNull());
    const again = await openNew();
    expect(nameOf(again).value).toBe('Salz');
    await userEvent.clear(nameOf(again));
    await userEvent.type(nameOf(again), 'Kalk grob');
    await userEvent.tab();
    // Nothing more goes out under the entry's key while its save is on its way.
    expect(saves(asked)).toHaveLength(1);
    await act(async () => first.go((base.stock_repeat_save as Handler)(saves(asked)[0]!) as RestResponse));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ repeatId: 'rep_new', name: 'Kalk grob', expected: { name: 'Salz' } });
    expect(screen.getByRole('dialog', { name: S.form.title })).toBe(again);
    expect(nameOf(again).value).toBe('Kalk grob');
    expect(screen.getAllByText(S.form.said.new.replace('{name}', 'Salz'))).toHaveLength(1);
  });

  it('a cost that is no amount is said, and nothing goes out', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    const cost = within(form).getByRole('textbox', { name: S.form.cost.replace('{item}', 'Eiswürfel 10 kg') });
    await userEvent.clear(cost);
    await userEvent.type(cost, 'viel');
    await userEvent.tab();
    expect(within(form).getByText(S.form.missing.replace('{what}', S.form.missingCost))).toBeInTheDocument();
    expect(saves(asked)).toHaveLength(0);
  });

  it('an existing repeat opens from its day and stores only what was changed, with the value it replaces; it is ended behind «Mehr»', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    expect((within(form).getByRole('textbox', { name: S.form.cost.replace('{item}', 'Eiswürfel 10 kg') }) as HTMLInputElement).value).toBe('6.50');
    const qty = within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Eiswürfel 10 kg') });
    await userEvent.clear(qty);
    await userEvent.type(qty, '24');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    const call = saves(asked)[0]!;
    expect(call).toMatchObject({ repeatId: 'rep_ice', lines: [{ itemId: 'it_ice', qty: 24, unitCostMinor: 650 }], expected: { lines: [{ itemId: 'it_ice', qty: 20, unitCostMinor: 650 }] } });
    expect(Object.keys(call).sort()).toEqual(['expected', 'idempotencyKey', 'lines', 'repeatId', 'workspaceId']);
    // A cost belongs to a receipt: the kind it was typed for is part of what the form saw.
    expect(call.expected).toEqual({ lines: [{ itemId: 'it_ice', qty: 20, unitCostMinor: 650 }], kind: 'receipt' });
    expect(await within(form).findByText(S.form.stored)).toBeInTheDocument();
    expect((qty as HTMLInputElement).value).toBe('24');
    await endIt(form);
    await waitFor(() => expect(sent(asked, 'stock_repeat_close')).toHaveLength(1));
    expect(sent(asked, 'stock_repeat_close')[0]).toMatchObject({ repeatId: 'rep_ice' });
    expect(sent(asked, 'stock_repeat_close')[0]!.reopen).toBeUndefined();
    expect(await within(form).findByRole('button', { name: S.form.reopen })).toBeInTheDocument();
    expect(await screen.findByText(S.form.said.ended.replace('{name}', 'Eis vom Eiswerk'))).toBeInTheDocument();
    expect(nameOf(form)).toHaveAttribute('readonly');
  });

  it('an ended repeat keeps what adds and removes in its place, at rest until it is open again', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await endIt(form);
    await within(form).findByRole('button', { name: S.form.reopen });
    expect(within(form).getByRole('button', { name: S.form.removeItem.replace('{item}', 'Eiswürfel 10 kg') })).toBeDisabled();
    expect(within(form).getByRole('combobox', { name: S.form.addItem })).toBeDisabled();
    expect(saves(asked)).toHaveLength(0);
  });

  it('ending has «Rückgängig» in the message, which opens the repeat again', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await endIt(form);
    const said = await screen.findByText(S.form.said.ended.replace('{name}', 'Eis vom Eiswerk'));
    await userEvent.click(within(said.parentElement!).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(sent(asked, 'stock_repeat_close')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_close')[1]).toMatchObject({ repeatId: 'rep_ice', reopen: true });
    expect(sent(asked, 'stock_repeat_close')[1]!.idempotencyKey).not.toBe(sent(asked, 'stock_repeat_close')[0]!.idempotencyKey);
  });

  it('«Ab» at or before the last booked day sends nothing and offers the day after it', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    const from = within(form).getByRole('textbox', { name: S.form.from });
    await userEvent.clear(from);
    await userEvent.type(from, '16.12.2026');
    await userEvent.tab();
    const fix = await within(form).findByRole('button', { name: S.form.startBooked.replace('{date}', '16.12.2026').replace('{next}', '17.12.2026') });
    expect(saves(asked)).toHaveLength(0);
    await userEvent.click(fix);
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(saves(asked)[0]).toMatchObject({ repeatId: 'rep_ice', startOn: '2026-12-17', expected: { startOn: '2026-11-04' } });
  });

  it('the day «Ab» is offered takes an end before it away, so what goes out holds together', async () => {
    const asked: Asked = [];
    const ends = { ...ICE, repeat: HEAD('rep_ice', 'Eis vom Eiswerk', { kind: 'receipt', locationId: 'loc_cold', locationName: 'Kühlraum', startOn: '2026-11-04', nextOn: null, endOn: '2026-12-16' }) };
    renderPage(canned({}, [WASH, ends, REFILL]), { asked });
    const form = await openIce();
    const from = within(form).getByRole('textbox', { name: S.form.from });
    await userEvent.clear(from);
    await userEvent.type(from, '16.12.2026');
    await userEvent.tab();
    await userEvent.click(await within(form).findByRole('button', { name: S.form.startBooked.replace('{date}', '16.12.2026').replace('{next}', '17.12.2026') }));
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(saves(asked)[0]).toMatchObject({ startOn: '2026-12-17', endOn: null });
  });

  it('another repeat’s form closes the open one first and hands its typed values over', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    const next = await screen.findByRole('dialog', { name: S.form.titleNew });
    expect(screen.queryByRole('dialog', { name: S.form.title })).toBeNull();
    expect(nameOf(next).value).toBe('');
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(saves(asked)[0]).toMatchObject({ repeatId: 'rep_ice', name: 'Eis vom Eiswerk neu', expected: { name: 'Eis vom Eiswerk' } });
  });

  it('«Neu» pressed while the repeat just written down is still open starts an empty form', async () => {
    const asked: Asked = [];
    renderPage(canned(), { asked });
    const form = await openNew();
    await fillNew(form, 'Salz');
    await within(form).findByText(S.form.stored);
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    const next = await screen.findByRole('dialog', { name: S.form.titleNew });
    expect(nameOf(next).value).toBe('');
    await fillNew(next, 'Kalk');
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]!.repeatId).toBeUndefined();
  });

  it('«Alle» and «Bis» name their fields, each once', async () => {
    renderPage(canned());
    const form = await openIce();
    expect(everyOf(form)).toHaveValue('1');
    expect(within(form).getByRole('textbox', { name: S.form.until })).toBeInTheDocument();
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('a second place goes out with the kind it was chosen for', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.kind }));
    await userEvent.click(await screen.findByRole('option', { name: S.kind.transfer }));
    // A transfer without a second place cannot be sent yet.
    expect(within(form).getByText(S.form.missing.replace('{what}', S.form.missingTo))).toBeInTheDocument();
    expect(saves(asked)).toHaveLength(0);
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.to }));
    await userEvent.click(await screen.findByRole('option', { name: 'Ladenlokal' }));
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    // The costs go with the receipt it no longer is.
    expect(saves(asked)[0]).toMatchObject({
      kind: 'transfer',
      toLocationId: 'loc_shop',
      lines: [{ itemId: 'it_ice', qty: 20, unitCostMinor: null }],
      expected: { kind: 'receipt', toLocationId: null, lines: [{ itemId: 'it_ice', qty: 20, unitCostMinor: 650 }] },
    });
    // Another second place alone: the kind it leans on is part of what the form saw.
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.to }));
    await userEvent.click(await screen.findByRole('option', { name: 'Hauptlager' }));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ toLocationId: 'loc_main', expected: { toLocationId: 'loc_shop', kind: 'transfer' } });
    expect(saves(asked)[1]!.kind).toBeUndefined();
  });

  it('«Gespeichert» stands only while the form says what was saved', async () => {
    const first = held();
    const asked: Asked = [];
    renderPage(iceBook((_, n) => (n === 1 ? first.answer : undefined)).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' früh');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    // Typed on while the first save runs: its answer must not read as «Gespeichert» for what stands in the field now.
    await userEvent.type(nameOf(form), ' und spät');
    await act(async () => {
      first.go(ok());
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(within(form).queryByText(S.form.stored)).toBeNull();
    expect(nameOf(form).value).toBe('Eis vom Eiswerk früh und spät');
  });

  it('closed with Escape while the cursor still stands in a field: what was typed is sent before it closes', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.keyboard('{Escape}');
    await gone();
    expect(saves(asked)).toHaveLength(1);
    expect(saves(asked)[0]).toMatchObject({ repeatId: 'rep_ice', name: 'Eis vom Eiswerk neu', expected: { name: 'Eis vom Eiswerk' } });
  });

  it('a value that was not stored leaves its field: the form shows what is, the foot says why, and closing sends nothing more', async () => {
    const asked: Asked = [];
    renderPage(iceBook(() => err('invalid_input', { field: 'name', reason: 'taken' })).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), 'x');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(await within(form).findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(nameOf(form).value).toBe('Eis vom Eiswerk'));
    expect(within(form).queryByText(S.form.stored)).toBeNull();
    await closeForm(form);
    await gone();
    expect(saves(asked)).toHaveLength(1);
  });

  it('a value somebody else changed meanwhile is not overwritten: the form shows theirs and says so', async () => {
    const asked: Asked = [];
    const ice = iceBook((input) => ((input.expected as { name?: string }).name === ice.name() ? undefined : err('value_changed', { repeatId: 'rep_ice', changed: [{ field: 'name', expected: (input.expected as { name?: string }).name, now: ice.name() }] })));
    renderPage(ice.book, { asked });
    const form = await openIce();
    ice.elsewhere({ name: 'Eis vom Eiswerk Nord' });
    await userEvent.type(nameOf(form), ' Süd');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    expect(saves(asked)[0]).toMatchObject({ name: 'Eis vom Eiswerk Süd', expected: { name: 'Eis vom Eiswerk' } });
    expect(await within(form).findByText(S.errors.value_changed)).toBeInTheDocument();
    await waitFor(() => expect(nameOf(form).value).toBe('Eis vom Eiswerk Nord'));
    expect(ice.name()).toBe('Eis vom Eiswerk Nord');
    // Typed again over what stands now, it is stored: with theirs as the value it replaces.
    await userEvent.type(nameOf(form), ' Süd');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ name: 'Eis vom Eiswerk Nord Süd', expected: { name: 'Eis vom Eiswerk Nord' } });
    expect(await within(form).findByText(S.form.stored)).toBeInTheDocument();
  });

  it('a write says what its writer saw when the typing began, not what the books hold when it is left', async () => {
    const first = held();
    const asked: Asked = [];
    const ice = iceBook((_, n) => (n === 1 ? first.answer : undefined));
    renderPage(ice.book, { asked });
    const form = await openIce();
    const every = everyOf(form);
    await userEvent.clear(every);
    await userEvent.type(every, '2');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    // Typed, not left; somebody else renames it; the first write ends and the form reads again.
    await userEvent.type(nameOf(form), ' Süd');
    ice.elsewhere({ name: 'Eis vom Eiswerk Nord' });
    await act(async () => {
      first.go(ok());
      await new Promise((r) => setTimeout(r, 30));
    });
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    // The name seen was the old one: the engine can refuse it, and «Nord» is not overwritten unseen.
    expect(saves(asked)[1]).toMatchObject({ name: 'Eis vom Eiswerk Süd', expected: { name: 'Eis vom Eiswerk' } });
    expect(saves(asked)[1]!.every).toBeUndefined();
  });

  it('what was seen is kept per field: a name typed onto somebody else\'s, beside an older draft, replaces theirs', async () => {
    const first = held();
    const asked: Asked = [];
    const ice = iceBook((_, n) => (n === 1 ? first.answer : undefined));
    renderPage(ice.book, { asked });
    const form = await openIce();
    const qty = within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Eiswürfel 10 kg') });
    await userEvent.clear(nameOf(form));
    await userEvent.type(nameOf(form), 'Eis B');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    // An older draft that cannot be sent yet: the quantity is empty.
    await userEvent.clear(qty);
    ice.elsewhere({ name: 'Eis von nebenan' });
    await act(async () => first.go(err('value_changed', { repeatId: 'rep_ice', changed: [{ field: 'name', expected: 'Eis vom Eiswerk', now: 'Eis von nebenan' }] })));
    await waitFor(() => expect(nameOf(form).value).toBe('Eis von nebenan'));
    await userEvent.type(nameOf(form), ' 2');
    await userEvent.type(qty, '7');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ name: 'Eis von nebenan 2', lines: [{ itemId: 'it_ice', qty: 7, unitCostMinor: 650 }] });
    expect((saves(asked)[1]!.expected as Record<string, unknown>).name).toBe('Eis von nebenan');
    expect((saves(asked)[1]!.expected as Record<string, unknown>).lines).toEqual([{ itemId: 'it_ice', qty: 20, unitCostMinor: 650 }]);
  });

  it('a change that landed although its answer was lost twice: what is typed next replaces the value the page has read', async () => {
    const asked: Asked = [];
    let n = 0;
    const ice = iceBook(() => undefined);
    const take = ice.book.stock_repeat_save as Handler;
    renderPage({ ...ice.book, stock_repeat_save: async (input) => (++n <= 2 ? (await take(input), lost) : take(input)) }, { asked });
    const form = await openIce();
    await userEvent.clear(nameOf(form));
    await userEvent.type(nameOf(form), 'Eis B');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2), { timeout: 3000 });
    expect(await within(form).findByText(/^Keine Antwort\./)).toBeInTheDocument();
    await waitFor(() => expect(nameOf(form).value).toBe('Eis B'));
    await userEvent.type(nameOf(form), ' 2');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(3));
    expect(saves(asked)[2]).toMatchObject({ name: 'Eis B 2', expected: { name: 'Eis B' } });
  });

  it('a refusal takes only what its write sent: a value typed in another field meanwhile stays', async () => {
    const first = held();
    const asked: Asked = [];
    renderPage(iceBook((_, n) => (n === 1 ? first.answer : undefined)).book, { asked });
    const form = await openIce();
    const every = everyOf(form);
    await userEvent.type(nameOf(form), 'x');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.clear(every);
    await userEvent.type(every, '3');
    await act(async () => first.go(err('invalid_input', { field: 'name', reason: 'taken' })));
    await waitFor(() => expect(nameOf(form).value).toBe('Eis vom Eiswerk'));
    expect(every.value).toBe('3');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ every: 3, expected: { every: 1 } });
    expect(saves(asked)[1]!.name).toBeUndefined();
  });

  it('while «Beenden» is on its way nothing is typed; ended, it can be opened again, and that goes too', async () => {
    const late = held();
    const asked: Asked = [];
    const ice = iceBook();
    let n = 0;
    renderPage({ ...ice.book, stock_repeat_close: (input) => (++n === 1 ? late.answer.then(() => (ice.book.stock_repeat_close as Handler)(input)) : (ice.book.stock_repeat_close as Handler)(input)) }, { asked });
    const form = await openIce();
    await endIt(form);
    await waitFor(() => expect(nameOf(form)).toHaveAttribute('readonly'));
    await userEvent.type(nameOf(form), ' neu');
    expect(nameOf(form).value).toBe('Eis vom Eiswerk');
    await act(async () => late.go(ok()));
    // Closed, the way back stands as its own button, with no menu in between.
    const reopen = await within(form).findByRole('button', { name: S.form.reopen });
    expect(within(form).queryByRole('button', { name: S.form.more })).toBeNull();
    await userEvent.click(reopen);
    await waitFor(() => expect(sent(asked, 'stock_repeat_close')).toHaveLength(2));
    expect(sent(asked, 'stock_repeat_close')[1]).toMatchObject({ repeatId: 'rep_ice', reopen: true });
    await waitFor(() => expect(nameOf(form)).not.toHaveAttribute('readonly'));
    expect(saves(asked)).toHaveLength(0);
  });

  it('a refused quantity leaves its field also when the cost beside it was typed meanwhile, and nothing goes out again by itself', async () => {
    const first = held();
    const asked: Asked = [];
    renderPage(iceBook(() => first.answer).book, { asked });
    const form = await openIce();
    const qty = within(form).getByRole('textbox', { name: S.form.qty.replace('{item}', 'Eiswürfel 10 kg') }) as HTMLInputElement;
    const cost = within(form).getByRole('textbox', { name: S.form.cost.replace('{item}', 'Eiswürfel 10 kg') }) as HTMLInputElement;
    await userEvent.clear(qty);
    await userEvent.type(qty, '30');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.clear(cost);
    await userEvent.type(cost, '7');
    await act(async () => first.go(err('invalid_qty', { qty: 30, index: 0 })));
    expect(await within(form).findByText(S.errors.invalid_qty)).toBeInTheDocument();
    await waitFor(() => expect(qty.value).toBe('20'));
    expect(cost.value).toBe('6.50');
    await userEvent.tab();
    await new Promise((r) => setTimeout(r, 30));
    expect(saves(asked)).toHaveLength(1);
  });

  it('«Beenden» sends what stands in the fields first; with something missing it does not end, and the foot says what', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.clear(everyOf(form));
    await endIt(form);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent(asked, 'stock_repeat_close')).toHaveLength(0);
    expect(within(form).getByText(S.form.missing.replace('{what}', S.form.missingEvery))).toBeInTheDocument();
    expect(nameOf(form).value).toBe('Eis vom Eiswerk neu');
    // Completed, it ends: the name first, then the end.
    await userEvent.type(everyOf(form), '1');
    await endIt(form);
    await waitFor(() => expect(sent(asked, 'stock_repeat_close')).toHaveLength(1));
    expect(saves(asked)).toHaveLength(1);
    expect(saves(asked)[0]).toMatchObject({ name: 'Eis vom Eiswerk neu', expected: { name: 'Eis vom Eiswerk' } });
    expect(asked.findIndex((a) => a.action === 'stock_repeat_save')).toBeLessThan(asked.findIndex((a) => a.action === 'stock_repeat_close'));
  });

  it('«Beenden» chosen again in a form opened anew while the first is on its way goes once', async () => {
    const late = held();
    const asked: Asked = [];
    renderPage({ ...iceBook().book, stock_repeat_close: () => late.answer }, { asked });
    const form = await openIce();
    await endIt(form);
    await closeForm(form);
    await gone();
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const again = await screen.findByRole('dialog', { name: S.form.title });
    await new Promise((r) => setTimeout(r, 30));
    // It is on its way: the form opened anew takes nothing typed either.
    expect(nameOf(again)).toHaveAttribute('readonly');
    await endIt(again);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent(asked, 'stock_repeat_close')).toHaveLength(1);
    await act(async () => late.go(ok()));
  });

  it('a form opened on a stored repeat takes nothing typed before it has read the repeat itself', async () => {
    const reading = held();
    const base = iceBook().book;
    let details = 0;
    renderPage({ ...base, stock_repeat_list: (input) => (input.repeatId === 'rep_ice' && ++details > 1 ? reading.answer : (base.stock_repeat_list as Handler)(input)) });
    await screen.findAllByText('Eis vom Eiswerk');
    await openDay('Eis vom Eiswerk');
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const form = await screen.findByRole('dialog', { name: S.form.title });
    expect(nameOf(form)).toHaveAttribute('readonly');
    await act(async () => reading.go(ok({ ...ICE, repeat: { ...ICE.repeat, name: 'Eis vom Eiswerk Nord' } })));
    await waitFor(() => expect(nameOf(form)).not.toHaveAttribute('readonly'));
    expect(nameOf(form).value).toBe('Eis vom Eiswerk Nord');
  });

  it('the form closes at once; a change behind a running one waits for it and rests on what it left', async () => {
    const first = held();
    const second = held();
    const asked: Asked = [];
    renderPage(iceBook((_, n) => (n === 1 ? first.answer : second.answer)).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' früh');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.type(nameOf(form), ' und spät');
    await closeForm(form);
    await gone();
    // The second waits for the first: never two saves of one repeat at once.
    expect(saves(asked)).toHaveLength(1);
    await act(async () => first.go(ok()));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ repeatId: 'rep_ice', name: 'Eis vom Eiswerk früh und spät', expected: { name: 'Eis vom Eiswerk früh' } });
    await act(async () => second.go(ok()));
    await new Promise((r) => setTimeout(r, 30));
    expect(saves(asked)).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a change typed over one that is then refused says what stood before the refused one', async () => {
    const first = held();
    const asked: Asked = [];
    renderPage(iceBook((_, n) => (n === 1 ? first.answer : undefined)).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' früh');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.type(nameOf(form), ' und spät');
    await userEvent.tab();
    expect(saves(asked)).toHaveLength(1);
    await act(async () => first.go(err('invalid_input', { field: 'name', reason: 'taken' })));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    // «früh» never stood in the books: the second replaces the name that does.
    expect(saves(asked)[1]).toMatchObject({ name: 'Eis vom Eiswerk früh und spät', expected: { name: 'Eis vom Eiswerk' } });
    await waitFor(() => expect(nameOf(form).value).toBe('Eis vom Eiswerk früh und spät'));
  });

  it('opened again while a change is on its way: the form shows that change, and what is typed rests on it', async () => {
    const first = held();
    const asked: Asked = [];
    renderPage(iceBook((_, n) => (n === 1 ? first.answer : undefined)).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' früh');
    await closeForm(form);
    await gone();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const again = await screen.findByRole('dialog', { name: S.form.title });
    await waitFor(() => expect(nameOf(again)).not.toHaveAttribute('readonly'));
    expect(nameOf(again).value).toBe('Eis vom Eiswerk früh');
    await userEvent.type(nameOf(again), ' und spät');
    await userEvent.tab();
    await act(async () => first.go(ok()));
    await waitFor(() => expect(saves(asked)).toHaveLength(2));
    expect(saves(asked)[1]).toMatchObject({ name: 'Eis vom Eiswerk früh und spät', expected: { name: 'Eis vom Eiswerk früh' } });
  });

  it('a change whose answer is lost is asked for once more under the same key; with no answer the form says so and shows what the books hold', async () => {
    const asked: Asked = [];
    renderPage(iceBook(() => lost).book, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(2), { timeout: 3000 });
    expect(saves(asked)[1]).toEqual(saves(asked)[0]);
    expect(await within(form).findByText(/^Keine Antwort\./)).toBeInTheDocument();
    await waitFor(() => expect(nameOf(form).value).toBe('Eis vom Eiswerk'));
    await new Promise((r) => setTimeout(r, 30));
    expect(saves(asked)).toHaveLength(2);
  });

  it('a save refused after the form closed is said by the page, and the form shows what the books hold', async () => {
    const late = held();
    renderPage(iceBook(() => late.answer).book);
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.keyboard('{Escape}');
    await gone();
    await act(async () => late.go(err('invalid_input', { field: 'name', reason: 'taken' })));
    const said = await screen.findByText(new RegExp('^' + S.form.refused.save.split('{name}')[0] + 'Eis vom Eiswerk neu\\. '));
    // The message offers the way back. Pressing it is not asserted here: see the defect reported for `openForm`.
    expect(within(said.parentElement!).getByRole('button', { name: S.form.open })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.day.edit }));
    const again = await screen.findByRole('dialog', { name: S.form.title });
    await waitFor(() => expect(nameOf(again).value).toBe('Eis vom Eiswerk'));
  });

  it('closed with an edit that cannot be sent: the page says what is missing and leads back; nothing is sent', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await userEvent.clear(everyOf(form));
    expect(within(form).getByText(S.form.missing.replace('{what}', S.form.missingEvery))).toBeInTheDocument();
    await closeForm(form);
    await gone();
    const said = await screen.findByText(S.form.unsendable.replace('{name}', 'Eis vom Eiswerk').replace('{what}', S.form.missingEvery));
    expect(within(said.parentElement!).getByRole('button', { name: S.form.open })).toBeInTheDocument();
    expect(saves(asked)).toHaveLength(0);
  });

  it('an untouched form, and a new one nobody typed in, close without a word and send nothing', async () => {
    const asked: Asked = [];
    renderPage(iceBook().book, { asked });
    const form = await openIce();
    await closeForm(form);
    await gone();
    await userEvent.click(screen.getByRole('button', { name: S.new }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: S.form.titleNew })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saves(asked)).toHaveLength(0);
  });

  it('«Beenden» refused after the form closed is said by the page in its own words; chosen twice, it is sent once', async () => {
    const late = held();
    const asked: Asked = [];
    renderPage({ ...iceBook().book, stock_repeat_close: () => late.answer }, { asked });
    const form = await openIce();
    await endIt(form);
    await endIt(form);
    await closeForm(form);
    await gone();
    expect(sent(asked, 'stock_repeat_close')).toHaveLength(1);
    await act(async () => late.go(err('permission_denied', { capability: 'stock_repeat_close' })));
    expect(await screen.findByText(new RegExp('^' + S.form.refused.end.split('{name}')[0] + 'Eis vom Eiswerk\\. '))).toBeInTheDocument();
    expect(screen.queryByText(S.form.said.ended.replace('{name}', 'Eis vom Eiswerk'))).toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(sent(asked, 'stock_repeat_close')).toHaveLength(1);
  });

  it('«Beenden» waits for a change that is on its way, and each is told where somebody is', async () => {
    const save = held();
    const close = held();
    const asked: Asked = [];
    renderPage({ ...iceBook(() => save.answer).book, stock_repeat_close: () => close.answer }, { asked });
    const form = await openIce();
    await userEvent.type(nameOf(form), ' neu');
    await userEvent.tab();
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    await endIt(form);
    // Never beside the change: after it.
    expect(sent(asked, 'stock_repeat_close')).toHaveLength(0);
    await act(async () => save.go(err('invalid_input', { field: 'name', reason: 'taken' })));
    expect(await within(form).findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(sent(asked, 'stock_repeat_close')).toHaveLength(1));
    await closeForm(form);
    await gone();
    await act(async () => close.go(err('permission_denied', { capability: 'stock_repeat_close' })));
    expect(await screen.findByText(new RegExp('^' + S.form.refused.end.split('{name}')[0]))).toBeInTheDocument();
  });

  it('«Beenden» taken after the form closed: the page says it', async () => {
    const late = held();
    renderPage({ ...iceBook().book, stock_repeat_close: () => late.answer });
    const form = await openIce();
    await endIt(form);
    await closeForm(form);
    await gone();
    await act(async () => late.go(ok({ repeat: HEAD('rep_ice', 'Eis vom Eiswerk', { status: 'closed' }), lines: [], days: [] })));
    expect(await screen.findByText(S.form.said.ended.replace('{name}', 'Eis vom Eiswerk'))).toBeInTheDocument();
  });

  it('another rhythm after a booked day: «Ab» moves past it by itself, and a refusal names the day and puts the rhythm back', async () => {
    const late = held();
    const asked: Asked = [];
    renderPage(iceBook(() => late.answer).book, { asked });
    const form = await openIce();
    await userEvent.click(within(form).getByRole('combobox', { name: S.form.unit }));
    await userEvent.click(await screen.findByRole('option', { name: S.form.unitWord.month }));
    await waitFor(() => expect(saves(asked)).toHaveLength(1));
    // «Ab» moves to the first day nobody booked or left out (the due 23.12.), so no due day is lost.
    expect(saves(asked)[0]).toMatchObject({ repeatId: 'rep_ice', unit: 'month', startOn: '2026-12-23', expected: { unit: 'week', startOn: '2026-11-04' } });
    expect(within(form).getByText(S.form.movedStart.replace('{date}', '16.12.2026'))).toBeInTheDocument();
    await act(async () => late.go(err('stock_repeat_booked', { repeatId: 'rep_ice', field: 'startOn', on: '2026-12-16' })));
    expect(await within(form).findByText(S.errors.stock_repeat_booked.replace('{on}', '16.12.2026'))).toBeInTheDocument();
    expect(within(form).queryByText(S.form.stored)).toBeNull();
    expect(within(form).queryByText(S.form.movedStart.replace('{date}', '16.12.2026'))).toBeNull();
    expect(within(form).getByRole('combobox', { name: S.form.unit })).toHaveTextContent(S.form.unitWord.week);
  });
});

describe('Wiederholungen, the day arithmetic and the words', () => {
  const t = (key: string, params: Record<string, string | number> = {}) => {
    const leaf = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], de as unknown);
    return Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), String(leaf));
  };

  it('words a rhythm', () => {
    expect(rhythmWords(t, { every: 1, unit: 'week', startOn: '2026-11-02' })).toBe('jeden Montag');
    expect(rhythmWords(t, { every: 2, unit: 'week', startOn: '2026-11-05' })).toBe('alle 2 Wochen am Donnerstag');
    expect(rhythmWords(t, { every: 1, unit: 'month', startOn: '2026-10-31' })).toBe('jeden Monat am 31.');
    expect(rhythmWords(t, { every: 1, unit: 'day', startOn: '2026-10-31' })).toBe('jeden Tag');
    expect(rhythmWords(t, { every: 3, unit: 'day', startOn: '2026-10-31' })).toBe('alle 3 Tage');
  });

  it('words how far a day is from today', () => {
    expect(whenWords(t, '2026-12-21', TODAY)).toBe('seit 3 Tagen');
    expect(whenWords(t, '2026-12-23', TODAY)).toBe('seit 1 Tag');
    expect(whenWords(t, TODAY, TODAY)).toBe('heute');
    expect(whenWords(t, '2026-12-25', TODAY)).toBe('morgen');
    expect(whenWords(t, '2027-01-07', TODAY)).toBe('in 14 Tagen');
  });

  it('the 31st clamps in a short month and returns, as the engine walks it', () => {
    expect(seriesDays({ startOn: '2026-10-31', every: 1, unit: 'month', endOn: null }, '2026-11-01', '2027-03-31')).toEqual(['2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31']);
    expect(seriesDays({ startOn: '2026-11-02', every: 2, unit: 'week', endOn: '2026-12-01' }, '2026-11-01', '2026-12-31')).toEqual(['2026-11-02', '2026-11-16', '2026-11-30']);
  });

  it('cuts ISO weeks across the turn of the year', () => {
    expect(mondayOf('2026-12-24')).toBe('2026-12-21');
    expect([isoWeek('2026-12-21'), isoWeek('2026-12-28'), isoWeek('2027-01-04'), isoWeek('2027-01-03')]).toEqual([52, 53, 1, 53]);
  });

  it('groups the days; a closed repeat offers none, and a skipped day ahead is not offered twice', () => {
    const wash = parseRepeat(WASH)!;
    const ended = parseRepeat({ ...ICE, repeat: { ...ICE.repeat, status: 'closed' } })!;
    const ahead = parseRepeat({ ...REFILL, days: [...REFILL.days, { on: '2026-12-31', status: 'skipped' }] })!;
    const rows = dayRows([wash, ended, ahead]);
    expect(rows.due.map((d) => `${d.repeat.id} ${d.on}`)).toEqual(['rep_wash 2026-12-21', 'rep_refill 2026-12-24']);
    expect(rows.next.filter((d) => d.repeat.id === 'rep_ice')).toEqual([]);
    // One day to come per repeat, the one the engine names.
    expect(rows.next.map((d) => `${d.repeat.id} ${d.on}`)).toEqual(['rep_wash 2026-12-28', 'rep_refill 2026-12-31']);
    expect(rows.done.map((d) => d.on)).toEqual(['2026-12-31', '2026-12-16', '2026-12-14', '2026-12-09']);
    expect(planDays(ended, TODAY, '2026-12-14', '2027-01-10').map((d) => d.status)).toEqual(['booked']);
  });
});
