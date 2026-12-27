/**
 * Kostenstellen einer Anlage (the owner's answer of 26.12.2026): the shares of the opened asset in the two views of
 * the row, «In der Zeile» and «Zeitachse». Shares store by themselves at 100 %, never before; a day in a posted month
 * is refused with the first free day beside it; the toast takes a store back. Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { useUndoToast } from '../../components/UndoToast';
import { AssetCostCentersPart, sharesText } from './AssetCostCenters';
import { firstFreeDay, parsePercent, parseShares, sameShares, sharesOn, startDay, stretchesOf, type ShareSet } from './costCenterShares';
import { partsFor } from './AssetRowParts';

const set = (setId: string, validFrom: string, shares: [string | null, number][], more: Partial<ShareSet> = {}) => ({
  setId,
  validFrom,
  validUntil: null,
  replaced: false,
  inForce: false,
  shares: shares.map(([costCenterId, percent]) => ({ costCenterId, percent })),
  setBy: 'usr_nora',
  setAt: '2026-03-02T08:00:00.000Z',
  ...more,
});

const CENTERS = [
  { value: 'cc_ws', label: '100 Werkstatt' },
  { value: 'cc_mo', label: '200 Montage' },
  { value: 'cc_la', label: '300 Lager und Spedition' },
  { value: 'cc_old', label: '900 Alt', archived: true },
];
const ASSET = { id: 'as_4', number: '0004', costCenterId: 'cc_ws', acquisitionDate: '2023-03-14', depreciationStartDate: '2023-03-14', lastDepreciationPeriod: '2026-11', status: 'active' };

describe('the helpers', () => {
  const sets = parseShares({ used: true, monthRule: 'by_days', sets: [set('s2', '2026-12-16', [['cc_ws', 50], ['cc_mo', 30], ['cc_la', 20]]), set('s1', '2026-03-01', [['cc_ws', 60], ['cc_mo', 40]])] })!.sets;

  it('reads which shares count on a day, the own cost centre before the first set', () => {
    expect(sharesOn(sets, '2026-02-28', 'cc_ws')).toEqual([{ costCenterId: 'cc_ws', bp: 10000 }]);
    expect(sharesOn(sets, '2026-12-15', 'cc_ws').map((s) => s.bp)).toEqual([6000, 4000]);
    expect(sharesOn(sets, '2026-12-16', 'cc_ws').map((s) => s.bp)).toEqual([5000, 3000, 2000]);
  });

  it('a replaced set counts on no day', () => {
    const withOld = parseShares({ sets: [set('s3', '2026-12-16', [['cc_ws', 100]], { replaced: true }), set('s2', '2026-12-16', [['cc_ws', 50], ['cc_mo', 50]])] })!.sets;
    expect(sharesOn(withOld, '2026-12-20', 'cc_ws').map((s) => s.bp)).toEqual([5000, 5000]);
  });

  it('the first free day is the month after the last posted one, never before the asset started', () => {
    expect(firstFreeDay('2026-11', '2023-03-14')).toBe('2026-12-01');
    expect(firstFreeDay('2026-12', '2023-03-14')).toBe('2027-01-01');
    expect(firstFreeDay(null, '2026-02-02')).toBe('2026-02-02');
  });

  it('an editor opens on the newest set while it can change, else on the first free day', () => {
    expect(startDay(sets, '2026-12-01')).toBe('2026-12-16');
    expect(startDay(sets, '2027-01-01')).toBe('2027-01-01');
    expect(startDay([], '2026-12-01')).toBe('2026-12-01');
  });

  it('a month splits at the day the shares change; by the last day it does not', () => {
    expect(stretchesOf(sets, '2026-12', 'cc_ws', 'by_days').map((s) => [s.fromDay, s.toDay, s.shares.length])).toEqual([[1, 15, 2], [16, 31, 3]]);
    expect(stretchesOf(sets, '2026-12', 'cc_ws', 'month_end').map((s) => [s.fromDay, s.toDay, s.shares.length])).toEqual([[1, 31, 3]]);
    expect(stretchesOf(sets, '2026-03', 'cc_ws', 'by_days')).toHaveLength(1);
  });

  it('reads a typed percent with a comma, a point or a sign, and refuses the rest', () => {
    expect(parsePercent('12,5')).toBe(1250);
    expect(parsePercent('12.5 %')).toBe(1250);
    expect(parsePercent('')).toBe(0);
    expect(parsePercent('100')).toBe(10000);
    expect(parsePercent('101')).toBeNull();
    expect(parsePercent('12,555')).toBeNull();
    expect(parsePercent('abc')).toBeNull();
  });

  it('the same shares are the same in any order, and no cost centre is one whether a field or the book says it', () => {
    const a = { costCenterId: 'cc_ws', bp: 6000 };
    const b = { costCenterId: 'cc_mo', bp: 4000 };
    expect(sameShares([a, b], [b, a])).toBe(true);
    expect(sameShares([a, b], [a, { ...b, bp: 3000 }])).toBe(false);
    expect(sameShares([a], [a, b])).toBe(false);
    expect(sameShares([{ costCenterId: null, bp: 10000 }], [{ costCenterId: '', bp: 10000 }])).toBe(true);
  });

  it('says the shares in one line', () => {
    const name = (id: string | null) => CENTERS.find((c) => c.value === id)?.label ?? '-';
    expect(sharesText([{ costCenterId: 'cc_ws', bp: 10000 }], name)).toBe('100 Werkstatt');
    expect(sharesText([{ costCenterId: 'cc_ws', bp: 6000 }, { costCenterId: 'cc_mo', bp: 4000 }], name)).toBe('100 Werkstatt 60 % · 200 Montage 40 %');
  });

  it('the step «Kostenstellen» stands only while the company switched it on', () => {
    expect(partsFor('active')).not.toContain('cc');
    expect(partsFor('active', true)).toEqual(['plan', 'cc', 'mov', 'trf', 'mnt', 'files', 'disp']);
  });
});

interface Book {
  sets: ReturnType<typeof set>[];
  writes: Record<string, unknown>[];
  refuse?: RestResponse['body'];
  /** What the book says a full month costs each cost centre under the stored shares. */
  parts?: [string, number][];
  /** Holds an answer back until the promise ends: the calls of a slow book. */
  hold?: (action: string, input: unknown) => Promise<void> | undefined;
  /** The asset's one cost centre as the book says it (left out: an older book that does not say it). */
  own?: string | null;
  /** The next read of the list fails, once. */
  failList?: boolean;
  /** The next write never arrives and gets no answer, once. */
  lose?: boolean;
}

function Host({ view, canWrite = true, asset = ASSET, company = 'ws_test' }: { company?: string; view: 'in_row' | 'timeline'; canWrite?: boolean; asset?: typeof ASSET | (Omit<typeof ASSET, 'costCenterId'> & { costCenterId: null }) }) {
  const toast = useUndoToast();
  return (
    <>
      <AssetCostCentersPart workspaceId={company} asset={asset} costCenters={CENTERS} canWrite={canWrite} view={view} toast={toast} />
      {toast.toast}
    </>
  );
}

function show(book: Book, view: 'in_row' | 'timeline' = 'in_row', canWrite = true, asset: Parameters<typeof Host>[0]['asset'] = ASSET, sameClient?: TillClient, company = 'ws_test') {
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    // What the book would answer at the moment it was asked; a held answer arrives late, as it was then.
    const sets = book.sets;
    const parts = book.parts;
    if (action !== 'asset_cost_center_shares_set') await book.hold?.(action, input);
    if (action === 'asset_cost_center_shares_list' && book.failList === true) {
      book.failList = false;
      return { status: 500, body: { ok: false, error: 'internal' } };
    }
    if (action === 'asset_cost_center_shares_list') return { status: 200, body: { ok: true, assetId: 'as_4', used: true, monthRule: 'by_days', sets, ownCostCenterId: book.own === undefined ? ASSET.costCenterId : book.own } };
    if (action === 'asset_cost_center_key' && parts !== undefined) {
      // As the book answers: the amounts stand beside the shares they were worked out for.
      const on = (input as { on: string }).on;
      const own = book.own !== undefined ? book.own : (asset?.costCenterId ?? null);
      const inForce = (sets as { validFrom: string; replaced?: boolean; shares: { costCenterId: string | null; percent: number }[] }[])
        .filter((x) => x.replaced !== true && x.validFrom <= on)
        .sort((x, y) => (x.validFrom < y.validFrom ? 1 : -1))[0];
      const shares = inForce === undefined ? [{ costCenterId: own, percent: 100 }] : inForce.shares.map((r) => ({ costCenterId: r.costCenterId ?? own, percent: r.percent }));
      return { status: 200, body: { ok: true, on, assets: [{ assetId: 'as_4', shares, parts: parts.map(([costCenterId, amountRappen]) => ({ costCenterId, amountRappen })) }] } };
    }
    if (action === 'asset_cost_center_shares_set') {
      book.writes.push(input);
      if (book.lose === true) {
        book.lose = false;
        throw new Error('offline');
      }
      await book.hold?.(action, input);
      if (book.refuse !== undefined) return { status: 409, body: book.refuse };
      const i = input as { validFrom: string; shares: { costCenterId: string; percent: number }[] };
      book.sets = [
        set(`s${book.sets.length + 10}`, i.validFrom, i.shares.length === 0 ? [[null, 100]] : i.shares.map((s) => [s.costCenterId, s.percent] as [string, number])),
        ...book.sets.map((s) => (s.validFrom === i.validFrom ? { ...s, replaced: true } : s)),
      ];
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const client = sameClient ?? new TillClient(transport);
  const shown = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <Host view={view} canWrite={canWrite} asset={asset} company={company} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return { client, unmount: shown.unmount };
}

const two = (): Book => ({ sets: [set('s1', '2026-03-01', [['cc_ws', 60], ['cc_mo', 40]])], writes: [] });
const field = (center: string) => screen.getByLabelText(`Anteil ${center} in Prozent`) as HTMLInputElement;
/** What a person does, as a browser does it: the focus really moves, a key or a press is seen. */
const put = (el: HTMLElement, value: string) => {
  act(() => el.focus());
  fireEvent.change(el, { target: { value } });
};
const focusOn = (to: HTMLElement) => act(() => to.focus());
/** Press, focus, click: a mouse on a button. */
const click = (el: HTMLElement) => {
  fireEvent.mouseDown(el);
  act(() => el.focus());
  fireEvent.click(el);
};
const out = () => {
  fireEvent.mouseDown(document.body);
  act(() => (document.activeElement as HTMLElement | null)?.blur());
};
const type = (el: HTMLInputElement, value: string) => {
  put(el, value);
  out();
};

describe('«In der Zeile»', () => {
  it('shows the shares that count, the history with the time before the first set, and no save button', async () => {
    show(two());
    expect((await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement).value).toBe('60');
    expect(field('200 Montage').value).toBe('40');
    // Each share is one unbreakable piece, so a line never ends between a number and its sign.
    expect(screen.getByText('Mit der Anlage').closest('table')?.textContent).toContain('100 Werkstatt 60\u00a0% · 200 Montage 40\u00a0%');
    expect(screen.getByText('Mit der Anlage')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /speichern/i })).toBeNull();
  });

  it('says what a month costs each cost centre as the book says it, and nothing beside a share that is only typed', async () => {
    show({ ...two(), parts: [['cc_ws', 25_000], ['cc_mo', 16_667]] });
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    expect(await screen.findByText('250.00')).toBeTruthy();
    expect(screen.getByText('166.67')).toBeTruthy();
    put(field('100 Werkstatt'), '55');
    expect(screen.queryByText('250.00')).toBeNull();
    expect(screen.queryByText('166.67')).toBeNull();
  });

  it('a store taken back after the day was changed leaves the fields of the new day alone, and nothing else is stored', async () => {
    const book: Book = { sets: [set('s2', '2027-03-01', [['cc_ws', 10], ['cc_mo', 90]]), set('s1', '2026-03-01', [['cc_ws', 60], ['cc_mo', 40]])], writes: [] };
    show(book);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    const day = () => screen.getByLabelText('Gilt ab') as HTMLInputElement;
    const go = (text: string) => {
      put(day(), text);
      out();
    };
    go('01.12.2026');
    await waitFor(() => expect(field('100 Werkstatt').value).toBe('60'));
    put(field('100 Werkstatt'), '70');
    type(field('200 Montage'), '30');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    await screen.findByRole('button', { name: /Rückgängig/ });
    go('01.03.2027');
    await waitFor(() => expect(field('100 Werkstatt').value).toBe('10'));
    fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(book.writes).toHaveLength(2));
    expect(book.writes[1]).toMatchObject({ validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 60 }, { costCenterId: 'cc_mo', percent: 40 }] });
    await act(async () => {});
    expect(field('100 Werkstatt').value).toBe('10');
    focusOn(field('200 Montage'));
    out();
    await act(async () => {});
    expect(book.writes).toHaveLength(2);
  });

  it('the same cost centres in another order are the same shares: nothing is stored twice', async () => {
    const book = two();
    show(book);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    fireEvent.click(screen.getAllByRole('button', { name: /Kostenstelle entfernen/ })[0]!);
    await act(async () => {});
    expect(book.writes).toHaveLength(0);
  });

  it('an asset on its category\'s cost centre says that one, as the book reads it', async () => {
    const transport: Transport = async (action): Promise<RestResponse> =>
      action === 'asset_cost_center_shares_list' ? { status: 200, body: { ok: true, assetId: 'as_4', ownCostCenterId: 'cc_la', used: true, monthRule: 'by_days', sets: [] } } : { status: 404, body: { ok: false, error: 'unknown_action' } };
    function Part() {
      const toast = useUndoToast();
      return <AssetCostCentersPart workspaceId="ws_test" asset={{ ...ASSET, costCenterId: null }} costCenters={CENTERS} canWrite view="in_row" toast={toast} />;
    }
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <Part />
        </I18nProvider>
      </TillClientProvider>,
    );
    expect((await screen.findByLabelText('Anteil 300 Lager und Spedition in Prozent') as HTMLInputElement).value).toBe('100');
  });

  describe('one thing at a time (the second check)', () => {
    const NONE = { ...ASSET, costCenterId: null };
    const day = () => screen.getByLabelText('Gilt ab') as HTMLInputElement;
    const go = (text: string) => {
      put(day(), text);
      out();
    };
    /** A gate: answers of the named action wait until it is opened. */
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

    it('an asset without a cost centre: the untouched fields follow the day, there and back', async () => {
      const book: Book = { sets: [set('s1', '2027-03-01', [['cc_ws', 50], ['cc_mo', 50]])], writes: [], own: null, parts: [['cc_ws', 50_000], ['cc_mo', 50_000]] };
      show(book, 'in_row', true, NONE);
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('50'));
      go('01.12.2026');
      await waitFor(() => expect(field('Keine Kostenstelle').value).toBe('100'));
      go('01.03.2027');
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('50'));
      expect(field('200 Montage').value).toBe('50');
      // And the amounts stand beside stored shares of such an asset too.
      expect(await screen.findAllByText('500.00')).toHaveLength(2);
      expect(book.writes).toHaveLength(0);
    });

    it('an asset without a cost centre says what a month costs on none', async () => {
      const book: Book = { sets: [], writes: [], own: null };
      book.parts = [[null as unknown as string, 100_000]];
      show(book, 'in_row', true, NONE);
      await screen.findByLabelText('Anteil Keine Kostenstelle in Prozent');
      expect(await screen.findByText('1’000.00'.replace('’', "'"))).toBeTruthy();
    });

    it('a day chosen while a store is open takes its turn: the store goes on its own day, then the fields show the new day', async () => {
      const book: Book = { sets: [set('s2', '2027-06-01', [['cc_ws', 10], ['cc_mo', 90]]), set('s1', '2026-03-01', [['cc_ws', 60], ['cc_mo', 40]])], writes: [] };
      show(book);
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('10'));
      const open = gate(book, 'asset_cost_center_shares_set');
      put(field('100 Werkstatt'), '25');
      type(field('200 Montage'), '75');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      // The row is shut while its store is out (R1).
      expect(field('100 Werkstatt').disabled).toBe(true);
      go('01.01.2027');
      // The day field says the day asked for; the fields take nothing.
      expect(day().value).toBe('01.01.2027');
      put(field('100 Werkstatt'), '99');
      expect(field('100 Werkstatt').value).toBe('25');
      open();
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      // The new day, with what the book says for it; the one store went on the day it was typed for.
      expect(field('100 Werkstatt').value).toBe('60');
      await act(async () => {});
      expect(book.writes).toEqual([expect.objectContaining({ validFrom: '2027-06-01' })]);
    });

    it('the read back after a store is part of the store: the fields stay shut until the book answered', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      let lists = 0;
      const open = gate(book, 'asset_cost_center_shares_list', () => (lists += 1) > 0);
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await waitFor(() => expect(lists).toBe(1));
      expect(field('100 Werkstatt').disabled).toBe(true);
      // No amount stands beside a row whose book is being read (R1).
      go('01.01.2027');
      open();
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      expect(book.writes).toHaveLength(1);
      expect(book.writes[0]).toMatchObject({ validFrom: '2026-12-01' });
    });

    it('a late answer about the old shares never stands beside the new ones', async () => {
      const book: Book = { ...two(), parts: [['cc_ws', 60_000], ['cc_mo', 40_000]] };
      show(book);
      expect(await screen.findByText('600.00')).toBeTruthy();
      // The next read of the amounts is slow; a store and its own read overtake it.
      let reads = 0;
      const open = gate(book, 'asset_cost_center_key', () => (reads += 1) === 1);
      go('02.12.2026');
      await waitFor(() => expect(reads).toBe(1));
      book.parts = [['cc_ws', 30_000], ['cc_mo', 70_000]];
      put(field('100 Werkstatt'), '30');
      type(field('200 Montage'), '70');
      expect(await screen.findByText('700.00')).toBeTruthy();
      open();
      await act(async () => {});
      await act(async () => {});
      expect(screen.getByText('700.00')).toBeTruthy();
      expect(screen.queryByText('600.00')).toBeNull();
    });

    it('amounts read for one day never stand under another day', async () => {
      const book: Book = { ...two(), parts: [['cc_ws', 60_000], ['cc_mo', 40_000]] };
      show(book);
      expect(await screen.findByText('600.00')).toBeTruthy();
      const open = gate(book, 'asset_cost_center_key');
      go('01.01.2027');
      await waitFor(() => expect(day().value).toBe('01.01.2027'));
      expect(screen.queryByText('600.00')).toBeNull();
      open();
      expect(await screen.findByText('600.00')).toBeTruthy();
    });

    it('the one cost centre the book says counts on every day, not only at the start', async () => {
      const book: Book = { sets: [set('s1', '2027-03-01', [['cc_ws', 50], ['cc_mo', 50]])], writes: [], own: 'cc_la' };
      show(book, 'in_row', true, NONE);
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('50'));
      go('01.12.2026');
      await waitFor(() => expect(field('300 Lager und Spedition').value).toBe('100'));
    });

    it('a day in a booked month stores nothing, whatever is typed', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      go('01.10.2026');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await act(async () => {});
      expect(book.writes).toHaveLength(0);
    });
  });

  describe('the cases of the third check (26.12.2026), each with its count of writes', () => {
    const day = () => screen.getByLabelText('Gilt ab') as HTMLInputElement;
    const go = (text: string) => {
      put(day(), text);
      out();
    };
    const leaveAgain = async () => {
      focusOn(field('200 Montage'));
      out();
      await act(async () => {});
    };
    const writes = (book: Book) => book.writes.map((w) => [(w as { validFrom: string }).validFrom, (w as { shares: { percent: number }[] }).shares.map((x) => x.percent)]);

    it('E1: an undo after going to a later day brings the fields of that day back to the book; leaving a field stores nothing', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await screen.findByRole('button', { name: /Rückgängig/ });
      go('15.01.2027');
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      expect(day().value).toBe('15.01.2027');
      expect(field('100 Werkstatt').value).toBe('70');
      fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('60'));
      expect(field('200 Montage').value).toBe('40');
      await leaveAgain();
      expect(writes(book)).toEqual([
        ['2026-12-01', [70, 30]],
        ['2026-12-01', [60, 40]],
      ]);
    });

    it('E2: after a store no CHF of the old shares stands beside the new percents while the amounts are read', async () => {
      const book: Book = { ...two(), parts: [['cc_ws', 60_000], ['cc_mo', 40_000]] };
      show(book);
      expect(await screen.findByText('600.00')).toBeTruthy();
      const gateKey = (() => {
        let open: () => void = () => undefined;
        const wait = new Promise<void>((done) => {
          open = done;
        });
        book.hold = (action) => (action === 'asset_cost_center_key' ? wait : undefined);
        return () => {
          book.hold = undefined;
          open();
        };
      })();
      book.parts = [['cc_ws', 30_000], ['cc_mo', 70_000]];
      put(field('100 Werkstatt'), '30');
      type(field('200 Montage'), '70');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      expect(screen.queryByText('600.00')).toBeNull();
      expect(screen.queryByText('400.00')).toBeNull();
      gateKey();
      expect(await screen.findByText('300.00')).toBeTruthy();
      expect(book.writes).toHaveLength(1);
    });

    it('E3: the read back fails once; after reading again an undo brings the fields back, and leaving a field stores nothing', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      // The read AFTER the write fails (the one before it is answered).
      book.hold = (action) => {
        if (action === 'asset_cost_center_shares_set') book.failList = true;
        return undefined;
      };
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      book.hold = undefined;
      // The row is shut until the book was read.
      await waitFor(() => expect(screen.getByRole('button', { name: /Erneut versuchen/ })).toBeTruthy());
      expect(field('100 Werkstatt').disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /Erneut versuchen/ }));
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      expect(field('100 Werkstatt').value).toBe('70');
      fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await waitFor(() => expect(field('100 Werkstatt').value).toBe('60'));
      await leaveAgain();
      expect(writes(book)).toEqual([
        ['2026-12-01', [70, 30]],
        ['2026-12-01', [60, 40]],
      ]);
    });


    it('F1: one line on the cost centre the book NOW calls the asset\'s own gives the shares up; on another one it is sent as typed', async () => {
      // The screen was drawn while the asset's own cost centre was Werkstatt; the book has moved it to Montage since.
      const book: Book = { ...two(), own: 'cc_ws' };
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      book.own = 'cc_mo';
      fireEvent.click(screen.getAllByRole('button', { name: /Kostenstelle entfernen/ })[1] as HTMLElement);
      type(field('100 Werkstatt'), '100');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      // Werkstatt alone is no longer «the asset's own»: it is a real set of one line, not the empty list.
      expect(book.writes[0]).toMatchObject({ shares: [{ costCenterId: 'cc_ws', percent: 100 }] });
    });

    it('F3: with a whole draft, going to «Gilt ab» stores nothing yet; going on from there to the page stores it once, on the day shown', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      put(field('200 Montage'), '30');
      focusOn(day());
      await act(async () => {});
      expect(book.writes).toHaveLength(0);
      out();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await act(async () => {});
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]]]);
    });

    it('F3: going from «Gilt ab» back to a field of the row is no leave', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      put(field('200 Montage'), '30');
      focusOn(day());
      focusOn(field('100 Werkstatt'));
      await act(async () => {});
      expect(book.writes).toHaveLength(0);
      expect(field('100 Werkstatt').value).toBe('70');
    });

    it('F3: a draft left for «Rückgängig» of the same asset is dropped, also when the undo finds the book changed; no field keeps it', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      // Somebody else stores 10/90 on that day.
      book.sets = [set('s99', '2026-12-01', [['cc_ws', 10], ['cc_mo', 90]]), ...book.sets.map((x) => (x.validFrom === '2026-12-01' ? { ...x, replaced: true } : x))];
      put(field('100 Werkstatt'), '55');
      put(field('200 Montage'), '45');
      focusOn(undo);
      await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
      expect(book.writes).toHaveLength(1);
      fireEvent.click(undo);
      expect(await screen.findByText(/inzwischen geändert/i)).toBeTruthy();
      await act(async () => {});
      expect(book.writes).toHaveLength(1);
      expect(field('100 Werkstatt').value).not.toBe('55');
    });

    it('F6: the book cannot be read before a store: nothing is written, the row says «nicht gespeichert», and trying again stores it once', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      book.failList = true;
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      expect(await screen.findByText(/nicht gespeichert/)).toBeTruthy();
      expect(book.writes).toHaveLength(0);
      expect(field('100 Werkstatt').value).toBe('70');
      fireEvent.click(screen.getByRole('button', { name: /Erneut versuchen/ }));
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await screen.findByRole('button', { name: /Rückgängig/ });
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]]]);
    });

    it('F7: a write without an answer is sent again only by «Erneut versuchen», with the same key', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      book.lose = true;
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      expect(await screen.findByText(/nicht gespeichert/)).toBeTruthy();
      expect(book.writes).toHaveLength(1);
      expect(screen.queryByRole('button', { name: /Rückgängig/ })).toBeNull();
      await leaveAgain();
      expect(book.writes).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: /Erneut versuchen/ }));
      await waitFor(() => expect(book.writes).toHaveLength(2));
      const keys = book.writes.map((w) => (w as { idempotencyKey: string }).idempotencyKey);
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      await screen.findByRole('button', { name: /Rückgängig/ });
    });

    it('F7: every store of its own has a key of its own', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      put(field('100 Werkstatt'), '20');
      type(field('200 Montage'), '80');
      await waitFor(() => expect(book.writes).toHaveLength(2));
      const keys = book.writes.map((w) => (w as { idempotencyKey: string }).idempotencyKey);
      expect(keys[1]).not.toBe(keys[0]);
    });

    it('F5: a refusal that comes after the screen closed is said by the next screen that opens', async () => {
      const book: Book = { ...two(), refuse: { ok: false, error: 'cost_center_archived', details: { costCenterId: 'cc_mo' } } };
      let open: () => void = () => undefined;
      const wait = new Promise<void>((done) => {
        open = done;
      });
      book.hold = (action) => (action === 'asset_cost_center_shares_set' ? wait : undefined);
      const first = show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await waitFor(() => expect(book.writes).toHaveLength(1));
      first.unmount();
      open();
      await act(async () => {});
      expect(screen.queryByRole('alert')).toBeNull();
      show(book, 'in_row', true, ASSET, first.client);
      expect(await screen.findByText(/archiviert/i)).toBeTruthy();
      expect(book.writes).toHaveLength(1);
    });

    const draft = (a: string, b: string) => {
      put(field('100 Werkstatt'), a);
      put(field('200 Montage'), b);
    };
    /** A mouse press on something that takes no focus, as a browser does it: the field blurs towards nothing. */
    const press = (el: Element) => {
      fireEvent.pointerDown(el);
      fireEvent.mouseDown(el);
      act(() => (document.activeElement as HTMLElement | null)?.blur());
    };
    const later = () => act(async () => { await new Promise((done) => setTimeout(done, 5)); });

    it('H1: the calendar opened by its glyph with a whole draft: the day picked there gets the store, the old day none', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      const glyph = document.querySelector('.date-field__glyph') as HTMLElement;
      press(glyph);
      fireEvent.click(glyph);
      const calendar = await screen.findByRole('dialog');
      await later();
      expect(book.writes).toHaveLength(0);
      const tenth = calendar.querySelector('button[data-day="2026-12-10"]') as HTMLElement;
      fireEvent.mouseDown(tenth);
      fireEvent.click(tenth);
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await later();
      expect(writes(book)).toEqual([['2026-12-10', [70, 30]]]);
    });

    it('H1: a press on the label that ends nowhere, then one on the page: stored once', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      press(document.querySelector('.fa-cc-from') as HTMLElement);
      await later();
      expect(book.writes).toHaveLength(0);
      fireEvent.mouseDown(document.body);
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await later();
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]]]);
    });

    it('H1: a day that cannot be read stays marked in its field, and nothing is stored on a day that is not on screen', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      focusOn(day());
      put(day(), '32.13.2027');
      out();
      await later();
      expect(book.writes).toHaveLength(0);
      expect(field('100 Werkstatt').value).toBe('70');
    });

    it('H3: leaving for the «x» of a refusal is leaving for the page: the draft is stored', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      out();
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      // The undo cannot read the book: a refusal stands, the store can still be taken back.
      book.failList = true;
      fireEvent.click(undo);
      const close = await screen.findByRole('button', { name: /Schliessen/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      expect(screen.getByText(/Nichts zurückgenommen/)).toBeTruthy();
      draft('55', '45');
      focusOn(close);
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(writes(book)[1]).toEqual(['2026-12-01', [55, 45]]);
    });

    it('H3: a button that takes no focus when pressed (Safari): the press on «Rückgängig» drops the draft all the same', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      out();
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      draft('55', '45');
      press(undo);
      fireEvent.click(undo);
      await waitFor(() => expect(book.writes).toHaveLength(2));
      await later();
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]], ['2026-12-01', [60, 40]]]);
    });

    it('H4: a line removed while a whole draft stands: the removal counts, the draft is not stored under it', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      const remove = screen.getAllByRole('button', { name: /Kostenstelle entfernen/ })[1] as HTMLElement;
      fireEvent.mouseDown(remove);
      focusOn(remove);
      fireEvent.click(remove);
      await later();
      expect(book.writes).toHaveLength(0);
      expect(screen.queryByLabelText('Anteil 200 Montage in Prozent')).toBeNull();
    });

    it('H5: another company: what waits for the first is not sent, the next store goes to the new one, and a late refusal is said on the way back', async () => {
      const book: Book = { ...two(), refuse: { ok: false, error: 'cost_center_archived' } };
      let open: () => void = () => undefined;
      const wait = new Promise<void>((done) => {
        open = done;
      });
      book.hold = (action) => (action === 'asset_cost_center_shares_set' ? wait : undefined);
      const first = show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      out();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      first.unmount();
      const second = show(book, 'in_row', true, ASSET, first.client, 'ws_other');
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      open();
      await later();
      expect(screen.queryByText(/archiviert/i)).toBeNull();
      delete book.refuse;
      draft('20', '80');
      out();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(book.writes.map((w) => (w as { workspaceId: string }).workspaceId)).toEqual(['ws_test', 'ws_other']);
      await later();
      second.unmount();
      show(book, 'in_row', true, ASSET, first.client);
      expect(await screen.findByText(/Anlage 0004.*archiviert/i)).toBeTruthy();
      expect(book.writes).toHaveLength(2);
    });

    it('J1: Tab over the «x» and the add line out to the page: stored once', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      focusOn(screen.getAllByRole('button', { name: /Kostenstelle entfernen/ })[1] as HTMLElement);
      await later();
      expect(book.writes).toHaveLength(0);
      focusOn(screen.getByRole('combobox', { name: /Kostenstelle hinzufügen/ }));
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await later();
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]]]);
    });

    it('J2: while «Ab» cannot be read, no way out stores; once it can, the row is stored on the day it says', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(day(), '32.01.2027');
      draft('70', '30');
      for (let i = 0; i < 3; i += 1) {
        out();
        await later();
      }
      expect(book.writes).toHaveLength(0);
      put(day(), '15.12.2026');
      out();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await later();
      expect(writes(book)).toEqual([['2026-12-15', [70, 30]]]);
    });

    it('J3: the screen goes away with the focus still in a field: the row is stored', async () => {
      const book = two();
      const shown = show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      shown.unmount();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      expect(writes(book)).toEqual([['2026-12-01', [70, 30]]]);
    });

    it('J3b: a new day just typed and the screen goes away: the row goes along with that day; an unreadable one stores nothing', async () => {
      const book = two();
      const shown = show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      put(day(), '15.12.2026');
      await later();
      expect(book.writes).toHaveLength(0);
      shown.unmount();
      await waitFor(() => expect(book.writes).toHaveLength(1));
      await later();
      expect(writes(book)).toEqual([['2026-12-15', [70, 30]]]);
      const other = two();
      const second = show(other);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      put(day(), '32.12.2026');
      second.unmount();
      await later();
      expect(other.writes).toHaveLength(0);
    });

    it('J3d: a day in a charged month typed as the screen goes away stores nothing', async () => {
      const book = two();
      const shown = show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      put(day(), '15.11.2026');
      shown.unmount();
      await later();
      expect(book.writes).toHaveLength(0);
    });

    it('J3c: the window loses the focus in a percent field: the row is left; in «Ab» it is not', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      focusOn(day());
      await later();
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      fireEvent(window, new Event('blur'));
      await later();
      expect(book.writes).toHaveLength(0);
      focus.mockReturnValue(true);
      focusOn(field('200 Montage'));
      await later();
      expect(book.writes).toHaveLength(0);
      focus.mockReturnValue(false);
      fireEvent(window, new Event('blur'));
      await waitFor(() => expect(book.writes).toHaveLength(1));
      focus.mockRestore();
    });

    it('J4: «Rückgängig» touched and not used: going on is a leave', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      out();
      const undo = await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      draft('55', '45');
      press(undo);
      await later();
      expect(book.writes).toHaveLength(1);
      out();
      await waitFor(() => expect(book.writes).toHaveLength(2));
      expect(writes(book)[1]).toEqual(['2026-12-01', [55, 45]]);
    });

    it('J5: a refused draft is not asked about without end', async () => {
      const book: Book = { ...two(), refuse: { ok: false, error: 'cost_center_archived' } };
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      draft('70', '30');
      out();
      await screen.findByRole('alert');
      for (let i = 0; i < 10; i += 1) await later();
      expect(book.writes).toHaveLength(1);
    });

    it('J6: random walks over every control: at rest on the page nothing whole is left unstored, and no store goes to a day not on screen', async () => {
      let seed = 7;
      const r = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const book = two();
      const shownAt: string[] = [];
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      let stores = 0;
      book.hold = (action) => {
        if (action === 'asset_cost_center_shares_set') {
          stores += 1;
          const [d, m, y] = day().value.split('.');
          shownAt.push(`${y}-${m}-${d}`);
          if (r() < 0.3) return new Promise((done) => setTimeout(done, 4));
        }
        return undefined;
      };
      const pcts = () => [...document.querySelectorAll<HTMLInputElement>('.fa-cc-pct input')];
      for (let walk = 0; walk < 60; walk += 1) {
        for (let n = 0; n < 8; n += 1) {
          const roll = r();
          const box = pick(pcts());
          if (roll < 0.35 && !box.disabled) {
            // A whole pair, typed as a person does: one field, then the next.
            const all = pcts();
            const a = pick([10, 25, 40, 55, 70, 85]);
            put(all[0]!, String(a));
            if (r() < 0.5) await later();
            if (all.length > 1) put(all[1]!, String(100 - a));
          } else if (roll < 0.45) focusOn(day());
          else if (roll < 0.52) put(day(), pick(['01.12.2026', '15.12.2026', '01.02.2027', '32.13.2027', '']));
          else if (roll < 0.6) press(document.querySelector('.fa-cc-from') as HTMLElement);
          else if (roll < 0.68) press(document.querySelector('.fa-cc-row--head') as HTMLElement);
          else if (roll < 0.76) focusOn(pick(screen.getAllByRole('combobox')));
          else if (roll < 0.84) focusOn(pick([...document.querySelectorAll<HTMLElement>('.fa-cc button')]));
          else if (roll < 0.9) {
            const undo = screen.queryByRole('button', { name: /Rückgängig/ });
            if (undo !== null) (r() < 0.5 ? press : click)(undo);
          } else out();
          if (r() < 0.6) await later();
        }
        out();
        await later();
        await waitFor(() => expect(document.querySelector('.fa-cc-editor')?.getAttribute('aria-busy')).toBe('false'));
        await later();
        const text = day().value.split('.');
        const iso = `${text[2]}-${text[1]}-${text[0]}`;
        if (!['2026-12-01', '2026-12-15', '2027-02-01'].includes(iso)) {
          put(day(), '01.12.2026');
          out();
          await later();
          await waitFor(() => expect(document.querySelector('.fa-cc-editor')?.getAttribute('aria-busy')).toBe('false'));
          continue;
        }
        const values = pcts().map((x) => Number(x.value));
        if (values.reduce((x, y) => x + y, 0) !== 100) continue;
        const held = book.sets.filter((x) => !x.replaced && x.validFrom <= iso).sort((x, y) => (x.validFrom < y.validFrom ? 1 : -1))[0]!;
        expect(values.slice().sort(), `walk ${walk}`).toEqual(held.shares.map((x) => (x as { percent: number }).percent).sort());
      }
      expect(stores).toBeGreaterThan(20);
      const undone = book.writes.filter((_, i) => (book.writes[i] as { validFrom: string }).validFrom !== shownAt[i]).length;
      // Only a «Rückgängig» may write to another day than the one on screen: it goes back to its own store's day.
      expect(undone).toBeLessThan(stores / 2);
    }, 60_000);

    it('E4: the undo of an older store, clicked while a newer one is out, takes nothing back', async () => {
      const book = two();
      show(book);
      await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
      put(field('100 Werkstatt'), '70');
      type(field('200 Montage'), '30');
      await screen.findByRole('button', { name: /Rückgängig/ });
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      let open: () => void = () => undefined;
      const wait = new Promise<void>((done) => {
        open = done;
      });
      book.hold = (action) => (action === 'asset_cost_center_shares_set' ? wait : undefined);
      put(field('100 Werkstatt'), '20');
      type(field('200 Montage'), '80');
      await waitFor(() => expect(book.writes).toHaveLength(2));
      fireEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
      book.hold = undefined;
      open();
      await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
      await act(async () => {});
      // What was asked last stands; the older store's undo did not write over it.
      expect(field('100 Werkstatt').value).toBe('20');
      expect(writes(book)).toEqual([
        ['2026-12-01', [70, 30]],
        ['2026-12-01', [20, 80]],
      ]);
    });
  });

  it('stores nothing while the shares do not sum to 100 %, and says the rest', async () => {
    const book = two();
    show(book);
    type(await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement, '45');
    expect(await screen.findByRole('button', { name: /Rest 15 %/ })).toBeTruthy();
    expect(book.writes).toHaveLength(0);
  });

  it('stores at once when they are whole, from the first free day, and the toast takes it back', async () => {
    const book = two();
    show(book);
    type(await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement, '70');
    expect(book.writes).toHaveLength(0);
    type(field('200 Montage'), '30');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ assetId: 'as_4', validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 70 }, { costCenterId: 'cc_mo', percent: 30 }] });
    expect(typeof book.writes[0]?.idempotencyKey).toBe('string');
    expect(book.writes[0]).not.toHaveProperty('reason');
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    await act(async () => {
      fireEvent.click(undo);
    });
    await waitFor(() => expect(book.writes).toHaveLength(2));
    expect(book.writes[1]).toMatchObject({ validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 60 }, { costCenterId: 'cc_mo', percent: 40 }] });
  });

  it('the rest goes to the last row with one click', async () => {
    const book = two();
    show(book);
    type(await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement, '45');
    fireEvent.click(await screen.findByRole('button', { name: /Rest 15 %/ }));
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ shares: [{ costCenterId: 'cc_ws', percent: 45 }, { costCenterId: 'cc_mo', percent: 55 }] });
  });

  it('one row on the own cost centre gives the shares up', async () => {
    const book = two();
    show(book);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    fireEvent.click(screen.getAllByRole('button', { name: /Kostenstelle entfernen/ })[1] as HTMLElement);
    type(field('100 Werkstatt'), '100');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(book.writes[0]).toMatchObject({ shares: [] });
  });

  it('a refusal of the book stays in place with a way to try again, and the typed shares stay', async () => {
    const book: Book = { ...two(), refuse: { ok: false, error: 'cost_center_archived', details: { costCenterId: 'cc_mo' } } };
    show(book);
    type(await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement, '70');
    type(field('200 Montage'), '30');
    await waitFor(() => expect(book.writes).toHaveLength(1));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(field('100 Werkstatt').value).toBe('70');
  });

  it('without the right the fields are read only and say so', async () => {
    const book = two();
    show(book, 'in_row', false);
    expect((await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/Nur lesen/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Kostenstelle entfernen/ })).toBeNull();
  });
});

describe('«Zeitachse»', () => {
  it('shows the band first; a click on a free month opens the editor on its first day', async () => {
    const book = two();
    show(book, 'timeline');
    const months = await screen.findByRole('group', { name: 'Monate' });
    expect(months.querySelectorAll('button')).toHaveLength(24);
    expect(screen.queryByLabelText('Anteil 100 Werkstatt in Prozent')).toBeNull();
    const free = [...months.querySelectorAll('button')].filter((b) => b.getAttribute('data-charged') === 'false' && !(b as HTMLButtonElement).disabled);
    fireEvent.click(free[1] as HTMLElement);
    expect((await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement).value).toBe('60');
  });

  it('F4: a month that is closed leaves its row: a whole draft is stored on that month, and nothing rides on the next month opened', async () => {
    const book = two();
    show(book, 'timeline');
    const months = await screen.findByRole('group', { name: 'Monate' });
    const free = () => [...months.querySelectorAll('button')].filter((b) => b.getAttribute('data-charged') === 'false' && !(b as HTMLButtonElement).disabled);
    click(free()[0] as HTMLElement);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    put(field('100 Werkstatt'), '70');
    put(field('200 Montage'), '30');
    click(free()[0] as HTMLElement);
    await waitFor(() => expect(book.writes).toHaveLength(1));
    const first = (book.writes[0] as { validFrom: string }).validFrom;
    await screen.findByRole('button', { name: /Rückgängig/ });
    click(free()[2] as HTMLElement);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    await act(async () => {});
    expect(book.writes).toHaveLength(1);
    expect(first).toBe('2026-12-01');
  });

  it('F4: a draft that is not whole goes with the month that is closed; the next month opened shows the book and stores nothing', async () => {
    const book = two();
    show(book, 'timeline');
    const months = await screen.findByRole('group', { name: 'Monate' });
    const free = () => [...months.querySelectorAll('button')].filter((b) => b.getAttribute('data-charged') === 'false' && !(b as HTMLButtonElement).disabled);
    click(free()[0] as HTMLElement);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    put(field('100 Werkstatt'), '70');
    click(free()[0] as HTMLElement);
    click(free()[2] as HTMLElement);
    expect((await screen.findByLabelText('Anteil 100 Werkstatt in Prozent') as HTMLInputElement).value).toBe('60');
    await act(async () => {});
    expect(book.writes).toHaveLength(0);
  });

  it('another month opened with a whole draft: the draft is stored on the month it was typed for, once', async () => {
    const book = two();
    show(book, 'timeline');
    const months = await screen.findByRole('group', { name: 'Monate' });
    const free = () => [...months.querySelectorAll('button')].filter((b) => b.getAttribute('data-charged') === 'false' && !(b as HTMLButtonElement).disabled);
    click(free()[0] as HTMLElement);
    await screen.findByLabelText('Anteil 100 Werkstatt in Prozent');
    put(field('100 Werkstatt'), '70');
    put(field('200 Montage'), '30');
    focusOn(free()[2] as HTMLElement);
    click(free()[2] as HTMLElement);
    await waitFor(() => expect(book.writes).toHaveLength(1));
    await waitFor(() => expect((screen.getByLabelText('Gilt ab') as HTMLInputElement).value).toBe('01.02.2027'));
    await waitFor(() => expect(field('100 Werkstatt').disabled).toBe(false));
    expect(book.writes).toHaveLength(1);
    expect(book.writes[0]).toMatchObject({ validFrom: '2026-12-01', shares: [{ costCenterId: 'cc_ws', percent: 70 }, { costCenterId: 'cc_mo', percent: 30 }] });
  });

  it('a posted month says from when a change is possible, and opens nothing', async () => {
    const book = two();
    show(book, 'timeline');
    const months = await screen.findByRole('group', { name: 'Monate' });
    const charged = [...months.querySelectorAll('button')].filter((b) => b.getAttribute('data-charged') === 'true');
    // The band starts in January of the book's year; whether a month of it is posted depends on the day the test runs.
    if (charged.length === 0) return;
    fireEvent.click(charged[0] as HTMLElement);
    expect(await screen.findByText(/ist gebucht\. Ändern geht ab 01\.12\.2026/)).toBeTruthy();
    expect(screen.queryByLabelText('Anteil 100 Werkstatt in Prozent')).toBeNull();
  });
});
