/**
 * Verteilschlüssel (the owner's answer of 26.12.2026): every asset beside every cost centre for one day. A row stores
 * by itself at 100 %, never before; a row whose month is booked is read only with the first free day beside it; every
 * Rappen on the screen is the engine's. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { useUndoToast } from '../../components/UndoToast';
import { AssetCostCenterKey, keyFirstDay, keyFreeDay, parseKey } from './AssetCostCenterKey';
import { AssetCostCentersPart } from './AssetCostCenters';
import { keyAsked } from './AnlagenPage';

type Shares = [string | null, number][];
interface Book {
  last: string | null;
  shares: Record<string, Shares>;
  asked: (string | undefined)[];
  writes: Record<string, unknown>[];
  refuse?: RestResponse['body'];
  /** Shares that count from a day on, beside `shares` (which count on every day). */
  later?: { from: string; shares: Record<string, Shares> };
  /** Holds an answer back until the promise ends: the calls of a slow book. */
  hold?: (action: string, input: unknown) => Promise<void> | undefined;
  /** The one cost centre of an asset as the book says it now, where it is no longer the one it started with. */
  owns?: Record<string, string | null>;
}

const CENTERS = [
  ['cc_ws', '100', 'Werkstatt'],
  ['cc_mo', '200', 'Montage'],
  ['cc_la', '300', 'Lager und Spedition'],
] as const;
const ASSETS = [
  ['as_1', '0001', 'Drehbank Weiler', 'cc_ws', 41_667],
  ['as_2', '0002', 'Lieferwagen', null, 83_333],
] as const;

/** An invented engine: the month of each asset divided by its shares, rounded down, the rest to the first part. */
function answer(book: Book, on: string) {
  const sums = new Map<string | null, number>();
  const assets = ASSETS.map(([assetId, number, name, first, month]) => {
    const own = book.owns !== undefined && assetId in book.owns ? (book.owns[assetId] ?? null) : first;
    const shares = (book.later !== undefined && on >= book.later.from ? book.later.shares[assetId] : undefined) ?? book.shares[assetId] ?? [[own, 100]];
    const charged = book.last !== null && on.slice(0, 7) <= book.last;
    const parts = charged ? [] : shares.map(([cc, p]) => ({ costCenterId: cc, amountRappen: Math.floor((month * p) / 100) }));
    if (parts[0] !== undefined) parts[0].amountRappen += month - parts.reduce((n, p) => n + p.amountRappen, 0);
    for (const p of parts) sums.set(p.costCenterId, (sums.get(p.costCenterId) ?? 0) + p.amountRappen);
    return { assetId, number, name, status: 'active', ownCostCenterId: own, lastDepreciationPeriod: book.last, validFrom: null, validUntil: null, shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })), monthAmountRappen: charged ? null : month, parts };
  });
  return {
    ok: true as const,
    on,
    period: on.slice(0, 7),
    used: true,
    monthRule: 'by_days',
    lastDepreciationPeriod: book.last,
    costCenters: [...CENTERS.map(([costCenterId, code, name]) => ({ costCenterId, code, name, archived: false, monthAmountRappen: sums.get(costCenterId) ?? 0 })), ...(sums.has(null) ? [{ costCenterId: null, code: null, name: null, archived: false, monthAmountRappen: sums.get(null) }] : [])],
    assets,
    monthAmountRappen: [...sums.values()].reduce((n, v) => n + v, 0),
  };
}

function Host({ canWrite }: { canWrite: boolean }) {
  const toast = useUndoToast();
  return (
    <>
      <AssetCostCenterKey workspaceId="ws_test" assets={[]} canWrite={canWrite} toast={toast} />
      {toast.toast}
    </>
  );
}

function show(book: Book, canWrite = true, sameClient?: TillClient) {
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    const i = input as { on?: string; assetId?: string; validFrom?: string; shares?: { costCenterId: string; percent: number }[] };
    if (action === 'asset_cost_center_key') {
      book.asked.push(i.on);
      const body = answer(book, i.on ?? '2026-12-26');
      await book.hold?.(action, input);
      return { status: 200, body };
    }
    if (action === 'asset_cost_center_shares_list') {
      // The same book as a list of sets: `shares` from the start, `later` from its day (the undo reads it, R6).
      const one = (setId: string, validFrom: string, shares: Shares | undefined) =>
        shares === undefined ? [] : [{ setId, validFrom, validUntil: null, replaced: false, inForce: true, shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })), setBy: null, setAt: null }];
      const id = i.assetId as string;
      const own = ASSETS.find((x) => x[0] === id)?.[3] ?? null;
      await book.hold?.(action, input);
      return { status: 200, body: { ok: true, assetId: id, used: true, monthRule: 'by_days', ownCostCenterId: own, sets: [...(book.later === undefined ? [] : one('late', book.later.from, book.later.shares[id])), ...one('first', '2020-01-01', book.shares[id])] } };
    }
    if (action === 'asset_cost_center_shares_set') {
      book.writes.push(input);
      await book.hold?.(action, input);
      if (book.refuse !== undefined) return { status: 409, body: book.refuse };
      const own = ASSETS.find((a) => a[0] === i.assetId)?.[3] ?? null;
      book.shares[i.assetId as string] = i.shares?.length === 0 ? [[own, 100]] : (i.shares ?? []).map((s) => [s.costCenterId, s.percent]);
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const client = sameClient ?? new TillClient(transport);
  const shown = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <MemoryRouter>
          <Host canWrite={canWrite} />
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { client, unmount: shown.unmount };
}

const fresh = (over: Partial<Book> = {}): Book => ({ last: '2026-11', shares: { as_1: [['cc_ws', 60], ['cc_mo', 40]] }, asked: [], writes: [], ...over });
const cell = (center: string, number: string) => screen.getByLabelText(`${center}, Anlage ${number}, Prozent`) as HTMLInputElement;
/** What a person does, as a browser does it: the focus really moves, a key or a press is seen. */
const put = (el: HTMLElement, value: string) => {
  act(() => el.focus());
  fireEvent.change(el, { target: { value } });
};
const focusOn = (to: HTMLElement) => act(() => to.focus());
const out = () => {
  fireEvent.mouseDown(document.body);
  act(() => (document.activeElement as HTMLElement | null)?.blur());
};
const type = (el: HTMLInputElement, value: string) => {
  put(el, value);
  out();
};

const gate = (book: Book, named: string, when: (input: unknown) => boolean = () => true) => {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((done) => {
    open = done;
  });
  book.hold = (action, input) => (action === named && when(input) ? wait : undefined);
  return () => {
    book.hold = undefined;
    open();
  };
};

describe('the answer of the book', () => {
  it('is read as it comes: percents to basis points, a name from code and name, no amount where none is said', () => {
    const k = parseKey(answer(fresh({ last: '2026-12' }), '2026-12-10'))!;
    expect(k.assets[0]?.shares).toEqual([{ costCenterId: 'cc_ws', bp: 6000 }, { costCenterId: 'cc_mo', bp: 4000 }]);
    expect(k.assets[0]?.monthAmountRappen).toBeNull();
    expect(k.costCenters[2]?.label).toBe('Lager und Spedition');
    expect(parseKey({ ok: true })).toBeNull();
  });

  it('the first day is the month after the newest booked one, else the first of the month', () => {
    expect(keyFreeDay('2026-11', '2026-12-26')).toBe('2026-12-01');
    expect(keyFreeDay('2026-12', '2026-12-26')).toBe('2027-01-01');
    expect(keyFreeDay(null, '2026-12-26')).toBe('2026-12-01');
  });
});

describe('«Verteilschlüssel»', () => {
  it('opens on the first free day and shows every figure as the book said it', async () => {
    const book = fresh();
    show(book);
    expect((await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent') as HTMLInputElement).value).toBe('60');
    expect(book.asked).toEqual([undefined, '2026-12-01']);
    expect(cell('Montage', '0001').value).toBe('40');
    expect(cell('Lager und Spedition', '0001').value).toBe('');
    const table = screen.getByRole('table');
    // The month of each asset, and in the foot what a full month costs each cost centre: 60 % and 40 % of 416.67.
    expect(within(table).getByText('416.67')).toBeTruthy();
    // The owner's pick of 26.12.2026: asset 0002 stands on no cost centre, so a last column «Ohne Kostenstelle»
    // carries its month, and the columns add up to the total (250.01 + 166.66 + 0.00 + 833.33 = 1'250.00).
    expect(within(table).getByRole('columnheader', { name: /Ohne Kostenstelle/ })).toBeTruthy();
    expect(within(table).getAllByText('833.33')).toHaveLength(2);
    expect(within(table).getByText('250.01')).toBeTruthy();
    expect(within(table).getByText('166.66')).toBeTruthy();
    expect(within(table).getByText("1'250.00")).toBeTruthy();
    expect(screen.queryByRole('button', { name: /speichern/i })).toBeNull();
  });

  it('stores nothing while a row does not sum to 100 %, says the rest, and one click makes it whole', async () => {
    const book = fresh();
    show(book);
    put(await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent'), '35');
    type(cell('Montage', '0001'), '50');
    const rest = await screen.findByRole('button', { name: 'Rest 15 %' });
    expect(book.writes).toHaveLength(0);
    fireEvent.click(rest);
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ assetId: 'as_1', validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 35 }, { costCenterId: 'cc_mo', percent: 65 }] });
  });

  it('stores a whole row at once from the day of the table, reads the figures again and offers the way back', async () => {
    const book = fresh();
    show(book);
    put(await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent'), '50');
    type(cell('Lager und Spedition', '0001'), '10');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 50 }, { costCenterId: 'cc_mo', percent: 40 }, { costCenterId: 'cc_la', percent: 10 }] });
    expect(await screen.findByText('Anlage 0001: Werkstatt 50 % · Montage 40 % · Lager und Spedition 10 % ab 01.12.2026')).toBeTruthy();
    await waitFor(() => expect(within(screen.getByRole('table')).getByText('41.66')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(book.writes).toHaveLength(2));
    expect(book.writes[1]).toMatchObject({ shares: [{ costCenterId: 'cc_ws', percent: 60 }, { costCenterId: 'cc_mo', percent: 40 }] });
    await waitFor(() => expect(cell('Lager und Spedition', '0001').value).toBe(''));
  });

  it('after a store or its undo the table shows the day on screen, never the day that was stored', async () => {
    const book = fresh();
    show(book);
    put(await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent'), '50');
    type(cell('Montage', '0001'), '50');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    await screen.findByRole('button', { name: /Rückgängig/ });
    const day = screen.getByLabelText('Gilt ab') as HTMLInputElement;
    put(day, '15.01.2027');
    out();
    await waitFor(() => expect(book.asked.at(-1)).toBe('2027-01-15'));
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(book.writes).toHaveLength(2));
    expect(book.writes[1]).toMatchObject({ validFrom: '2026-12-01' });
    await waitFor(() => expect(book.asked.filter((d) => d === '2027-01-15').length).toBeGreaterThan(1));
    expect(book.asked.at(-1)).toBe('2027-01-15');
  });

  it('two rows made whole one right after the other are both stored', async () => {
    const book = fresh();
    show(book);
    put(await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent'), '50');
    type(cell('Montage', '0001'), '50');
    type(cell('Montage', '0002'), '100');
    await waitFor(() => expect(book.writes).toHaveLength(2));
    expect(book.writes.map((w) => (w as { assetId: string }).assetId)).toEqual(['as_1', 'as_2']);
  });

  describe('one thing at a time (the second check)', () => {
    const dayField = () => screen.getByLabelText('Gilt ab') as HTMLInputElement;

    it('the figures of one day never stand under another day: while the new day is read, no cell takes anything', async () => {
      const book = fresh({ later: { from: '2027-06-01', shares: { as_1: [['cc_ws', 10], ['cc_mo', 90]] } } });
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const open = gate(book, 'asset_cost_center_key', (i) => (i as { on?: string }).on === '2027-06-01');
      put(dayField(), '01.06.2027');
      out();
      await waitFor(() => expect(book.asked.at(-1)).toBe('2027-06-01'));
      // The answer is on its way: the cells still say December, so they are shut and store nothing.
      expect(cell('Werkstatt', '0001').disabled).toBe(true);
      // The day field says the day asked for, and no CHF of December stands under it (R1).
      expect(dayField().value).toBe('01.06.2027');
      expect(screen.queryByText('416.67')).toBeNull();
      expect(screen.queryByText("1'250.00")).toBeNull();
      put(cell('Werkstatt', '0001'), '50');
      type(cell('Montage', '0001'), '50');
      open();
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('10'));
      expect(cell('Montage', '0001').value).toBe('90');
      expect(book.writes).toHaveLength(0);
    });

    it('a row made whole while another row is stored waits its turn, and both are stored', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const open = gate(book, 'asset_cost_center_shares_set', (i) => (i as { assetId?: string }).assetId === 'as_1');
      put(cell('Werkstatt', '0001'), '50');
      type(cell('Montage', '0001'), '50');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      // The stored row is shut; the other one is typed in meanwhile.
      expect(cell('Werkstatt', '0001').disabled).toBe(true);
      expect(cell('Montage', '0002').disabled).toBe(false);
      type(cell('Montage', '0002'), '100');
      await Promise.resolve();
      expect(book.writes).toHaveLength(1);
      open();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes.map((w) => (w as { assetId: string }).assetId)).toEqual(['as_1', 'as_2']);
      await waitFor(() => expect(cell('Montage', '0002').value).toBe('100'));
    });

    it('what was half typed for one day is gone on another day', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      type(cell('Werkstatt', '0001'), '55');
      expect(cell('Werkstatt', '0001').value).toBe('55');
      put(dayField(), '15.01.2027');
      out();
      await waitFor(() => expect(book.asked.at(-1)).toBe('2027-01-15'));
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      expect(book.writes).toHaveLength(0);
    });

    it('the address alone opens the table only for a company that divides assets over cost centres', () => {
      expect(keyAsked(new URLSearchParams('schluessel=1'), true)).toBe(true);
      expect(keyAsked(new URLSearchParams('schluessel=1'), false)).toBe(false);
      expect(keyAsked(new URLSearchParams(''), true)).toBe(false);
    });
  });

  it('opens on the newest set while it can still change', () => {
    expect(keyFirstDay({ lastDepreciationPeriod: '2026-11', latestValidFrom: '2026-12-16', on: '2026-12-26' })).toBe('2026-12-16');
    expect(keyFirstDay({ lastDepreciationPeriod: '2026-11', latestValidFrom: '2026-03-01', on: '2026-12-26' })).toBe('2026-12-01');
    expect(keyFirstDay({ lastDepreciationPeriod: null, latestValidFrom: null, on: '2026-12-26' })).toBe('2026-12-01');
  });

  it('an asset without a cost centre stands whole and asks for nothing until somebody types', async () => {
    const book = fresh();
    show(book);
    await screen.findByLabelText('Werkstatt, Anlage 0002, Prozent');
    expect(screen.queryByRole('button', { name: /Rest/ })).toBeNull();
    type(cell('Werkstatt', '0002'), '100');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ assetId: 'as_2', shares: [{ costCenterId: 'cc_ws', percent: 100 }] });
  });

  it('a day in a booked month: the rows are read only and the first free day is one click away', async () => {
    const book = fresh();
    show(book);
    await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent');
    const day = screen.getByLabelText('Gilt ab') as HTMLInputElement;
    put(day, '15.11.2026');
    out();
    await waitFor(() => expect(book.asked.at(-1)).toBe('2026-11-15'));
    await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: '01.12.2026 nehmen' }));
    await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
    expect(book.writes).toHaveLength(0);
  });

  describe('the cases of the third check (26.12.2026), each with its count of writes', () => {
    const settle = () => new Promise((done) => setTimeout(done, 120));
    const who = (book: Book) => book.writes.map((w) => (w as { assetId: string }).assetId);

    it('K1: a refused row is sent once, not again and again', async () => {
      const book = fresh({ refuse: { ok: false, error: 'cost_center_archived' } });
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Werkstatt', '0001'), '50');
      type(cell('Montage', '0001'), '50');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await act(async () => void (await settle()));
      expect(who(book)).toEqual(['as_1']);
      // Only the person sends it again.
      fireEvent.click(await screen.findByRole('button', { name: /Erneut versuchen/ }));
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await act(async () => void (await settle()));
      expect(who(book)).toEqual(['as_1', 'as_1']);
    });

    it('K1c: a row behind a refused one gets its turn, once', async () => {
      const book = fresh({ refuse: { ok: false, error: 'cost_center_archived' } });
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      let open: () => void = () => undefined;
      const wait = new Promise<void>((done) => {
        open = done;
      });
      book.hold = (action) => (action === 'asset_cost_center_shares_set' ? wait : undefined);
      put(cell('Werkstatt', '0001'), '50');
      type(cell('Montage', '0001'), '50');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      type(cell('Montage', '0002'), '100');
      book.hold = undefined;
      open();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await act(async () => void (await settle()));
      expect(who(book)).toEqual(['as_1', 'as_2']);
      // The refused row keeps what was typed and says so.
      expect(cell('Werkstatt', '0001').value).toBe('50');
      expect(screen.getByRole('button', { name: /Erneut versuchen/ })).toBeTruthy();
    });

    it('K5: «Rückgängig» clicked twice takes one store back, once', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Werkstatt', '0001'), '50');
      type(cell('Montage', '0001'), '50');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      fireEvent.click(undo);
      fireEvent.click(undo);
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await act(async () => void (await settle()));
      expect(book.writes).toHaveLength(2);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
    });
  });

  describe('the cases of check 1 of the rebuild (26.12.2026)', () => {
    it('G1: one line on the asset\'s own cost centre gives the shares up', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Montage', '0001'), '0');
      type(cell('Werkstatt', '0001'), '100');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      expect(book.writes[0]).toMatchObject({ assetId: 'as_1', shares: [] });
    });

    it('G1: when the book has moved the asset\'s own cost centre since the table was read, one line on the old one is sent as typed', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      // The asset's own cost centre becomes Montage (its form, its category, another tab); the table still shows the old read.
      book.owns = { as_1: 'cc_mo' };
      put(cell('Montage', '0001'), '0');
      type(cell('Werkstatt', '0001'), '100');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      expect(book.writes[0]).toMatchObject({ assetId: 'as_1', shares: [{ costCenterId: 'cc_ws', percent: 100 }] });
    });

    it('G3: a row left for «Rückgängig» of ANOTHER asset is stored like any row that is left', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Werkstatt', '0001'), '70');
      type(cell('Montage', '0001'), '30');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(cell('Werkstatt', '0002').disabled).toBe(false));
      put(cell('Werkstatt', '0002'), '50');
      put(cell('Montage', '0002'), '50');
      focusOn(undo);
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes[1]).toMatchObject({ assetId: 'as_2', shares: [{ costCenterId: 'cc_ws', percent: 50 }, { costCenterId: 'cc_mo', percent: 50 }] });
    });

    it('G3: a row left for «Rückgängig» of its OWN store is not stored; the click takes the store back and drops what was typed', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Werkstatt', '0001'), '70');
      type(cell('Montage', '0001'), '30');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      put(cell('Werkstatt', '0001'), '20');
      put(cell('Montage', '0001'), '80');
      focusOn(undo);
      await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
      expect(book.writes).toHaveLength(1);
      fireEvent.click(undo);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      expect(book.writes).toHaveLength(2);
    });

    it('G3: going to another cell of the same row is not leaving it, and what each cost centre carries does not stand beside a typed row', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const table = screen.getByRole('table');
      expect(within(table).getByText('250.01')).toBeTruthy();
      put(cell('Werkstatt', '0001'), '70');
      put(cell('Montage', '0001'), '30');
      focusOn(cell('Werkstatt', '0001'));
      await act(async () => {});
      expect(book.writes).toHaveLength(0);
      // The book's sums are the sums of the book's shares: they wait until the row is the book's again.
      expect(within(table).queryByText('250.01')).toBeNull();
      expect(within(table).queryByText('166.66')).toBeNull();
      expect(within(table).queryAllByText('833.33')).toHaveLength(1);
    });

    it('G2: the table opened again while a store of the closed one still waits: that store is sent as typed, and the new table is its own', async () => {
      const book = fresh();
      const first = show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const open = gate(book, 'asset_cost_center_shares_set', (i) => (i as { assetId?: string }).assetId === 'as_2');
      type(cell('Montage', '0002'), '100');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      put(cell('Werkstatt', '0001'), '70');
      type(cell('Montage', '0001'), '30');
      first.unmount();
      show(book, true, first.client);
      open();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes[1]).toMatchObject({ assetId: 'as_1', validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 70 }, { costCenterId: 'cc_mo', percent: 30 }] });
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('70'));
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      expect(book.writes).toHaveLength(2);
    });

    it('G5: a refusal that comes after the table closed is said by the next screen', async () => {
      const book = fresh({ refuse: { ok: false, error: 'period_already_charged' } });
      const first = show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const open = gate(book, 'asset_cost_center_shares_set', () => true);
      put(cell('Werkstatt', '0001'), '70');
      type(cell('Montage', '0001'), '30');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      first.unmount();
      open();
      await act(async () => {});
      show(book, true, first.client);
      expect(await screen.findByRole('alert')).toBeTruthy();
      expect(book.writes).toHaveLength(1);
    });

    it('H6: the book changes a row while it is typed: the fields keep what the person sees, and that is what is stored', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const open = gate(book, 'asset_cost_center_key');
      type(cell('Montage', '0002'), '100');
      // Two cells of 0001 are typed; the third stays as it stood. Meanwhile somebody else gives 0001 to Lager.
      put(cell('Werkstatt', '0001'), '30');
      put(cell('Montage', '0001'), '70');
      book.shares.as_1 = [['cc_mo', 80], ['cc_la', 20]];
      open();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await waitFor(() => expect(cell('Montage', '0002').disabled).toBe(false));
      expect(['Werkstatt', 'Montage', 'Lager und Spedition'].map((c) => cell(c, '0001').value)).toEqual(['30', '70', '']);
      out();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes[1]).toMatchObject({ shares: [{ costCenterId: 'cc_ws', percent: 30 }, { costCenterId: 'cc_mo', percent: 70 }] });
    });

    it('J7: a press beside the fields of the same row leaves the row: stored once', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      put(cell('Werkstatt', '0001'), '70');
      put(cell('Montage', '0001'), '30');
      fireEvent.mouseDown(screen.getByText('Drehbank Weiler'));
      act(() => (document.activeElement as HTMLElement).blur());
      await waitFor(() => expect(book.writes).toHaveLength(1));
      expect(book.writes[0]).toMatchObject({ assetId: 'as_1' });
    });

    it('J8: two whole rows left while the day cannot be read are both stored once it can', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      const dayText = screen.getByLabelText('Gilt ab') as HTMLInputElement;
      put(dayText, '32.12.2026');
      put(cell('Werkstatt', '0001'), '70');
      put(cell('Montage', '0001'), '30');
      put(cell('Montage', '0002'), '100');
      out();
      await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
      expect(book.writes).toHaveLength(0);
      put(dayText, '01.12.2026');
      out();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes.map((w) => (w as { assetId: string }).assetId).sort()).toEqual(['as_1', 'as_2']);
    });

    it('K1: a slow press on «Rückgängig» of one row stores the typed other row and takes back the one it names', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      type(cell('Montage', '0002'), '100');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      put(cell('Werkstatt', '0001'), '70');
      put(cell('Montage', '0001'), '30');
      fireEvent.pointerDown(undo);
      focusOn(undo);
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await waitFor(() => expect(undo.closest('.rail-undo-toast')?.textContent).toContain('0001'));
      fireEvent.click(undo);
      await waitFor(() => expect(book.writes).toHaveLength(3));
      expect(book.writes.map((w) => (w as { assetId: string }).assetId)).toEqual(['as_2', 'as_1', 'as_2']);
      expect(book.shares.as_1).toEqual([['cc_ws', 70], ['cc_mo', 30]]);
    });

    it('K2: a quick click on «Rückgängig» of another row leaves the typed row too', async () => {
      const book = fresh();
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      type(cell('Montage', '0002'), '100');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(cell('Werkstatt', '0001').disabled).toBe(false));
      put(cell('Werkstatt', '0001'), '70');
      put(cell('Montage', '0001'), '30');
      await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
      fireEvent.pointerDown(undo);
      focusOn(undo);
      fireEvent.click(undo);
      await waitFor(() => expect(book.writes).toHaveLength(3));
      expect(book.writes.map((w) => (w as { assetId: string }).assetId).sort()).toEqual(['as_1', 'as_2', 'as_2']);
      expect(book.shares.as_1).toEqual([['cc_ws', 70], ['cc_mo', 30]]);
    });

    describe('a phone turned upright', () => {
      let turn: (upright: boolean) => void = () => undefined;
      beforeEach(() => {
        let matches = false;
        const heard = new Set<() => void>();
        vi.stubGlobal('matchMedia', () => ({
          get matches() {
            return matches;
          },
          addEventListener: (_: string, fn: () => void) => heard.add(fn),
          removeEventListener: (_: string, fn: () => void) => heard.delete(fn),
        }));
        turn = (upright) =>
          act(() => {
            matches = upright;
            for (const fn of heard) fn();
          });
      });
      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('K3: the whole row is stored there and then, once', async () => {
        const book = fresh();
        const shown = show(book);
        await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
        put(cell('Werkstatt', '0001'), '70');
        put(cell('Montage', '0001'), '30');
        turn(true);
        await waitFor(() => expect(book.writes).toHaveLength(1));
        expect(book.shares.as_1).toEqual([['cc_ws', 70], ['cc_mo', 30]]);
        turn(false);
        shown.unmount();
        await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
        expect(book.writes).toHaveLength(1);
      });

      it('K4: a row whose day cannot be read never comes back by itself', async () => {
        const book = fresh();
        show(book);
        await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
        put(cell('Werkstatt', '0001'), '70');
        put(cell('Montage', '0001'), '30');
        put(screen.getByLabelText('Gilt ab'), '32.12.2026');
        turn(true);
        await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
        const before = book.writes.length;
        turn(false);
        out();
        await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
        expect(book.writes).toHaveLength(before);
        // Either it was stored while its day still stood, or it is gone: the cells say what the book holds.
        expect(cell('Werkstatt', '0001').value).toBe(String(book.shares.as_1?.[0]?.[1]));
      });
    });

    it('the column «Ohne Kostenstelle» stands only when the book says one', async () => {
      const book = fresh({ shares: { as_1: [['cc_ws', 60], ['cc_mo', 40]], as_2: [['cc_la', 100]] } });
      show(book);
      await waitFor(() => expect(cell('Werkstatt', '0001').value).toBe('60'));
      expect(within(screen.getByRole('table')).queryByRole('columnheader', { name: /Ohne Kostenstelle/ })).toBeNull();
    });
  });

  it('a refusal of the book is said in words with the way to try again, and nothing reads as stored', async () => {
    const book = fresh({ refuse: { ok: false, error: 'cost_center_archived' } });
    show(book);
    put(await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent'), '50');
    type(cell('Montage', '0001'), '50');
    expect(await screen.findByText('Diese Kostenstelle ist archiviert. Wähle eine andere.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Rückgängig/ })).toBeNull();
  });

  it('without the right to post it is read only and says which right is missing', async () => {
    show(fresh(), false);
    expect((await screen.findByLabelText('Werkstatt, Anlage 0001, Prozent') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('Nur lesen. Dir fehlt das Recht «Buchen».')).toBeTruthy();
  });
});

describe('the opened asset under «Verteilschlüssel»', () => {
  it('shows what counted when and leads to the table; it has no fields of its own', async () => {
    const transport: Transport = async (action): Promise<RestResponse> =>
      action === 'asset_cost_center_shares_list' ? { status: 200, body: { ok: true, assetId: 'as_1', used: true, monthRule: 'by_days', sets: [] } } : { status: 404, body: { ok: false, error: 'unknown_action' } };
    function Part() {
      const toast = useUndoToast();
      return <AssetCostCentersPart workspaceId="ws_test" asset={{ id: 'as_1', number: '0001', costCenterId: 'cc_ws', acquisitionDate: '2023-03-14', depreciationStartDate: '2023-03-14', status: 'active' }} costCenters={[{ value: 'cc_ws', label: 'Werkstatt' }]} canWrite view="key" keyHref="/assets?schluessel=1" toast={toast} />;
    }
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <MemoryRouter>
            <Part />
          </MemoryRouter>
        </I18nProvider>
      </TillClientProvider>,
    );
    expect((await screen.findByRole('link', { name: 'Im Verteilschlüssel ändern' })).getAttribute('href')).toBe('/assets?schluessel=1');
    expect(screen.getByText('Mit der Anlage')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
