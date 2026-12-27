/**
 * D311, a long list draws the rows on screen: the arithmetic, and what a table of 5'000 rows still promises. jsdom lays
 * nothing out, so the table is as if at its top with a screen of 768px; the browser pass covers the scrolling.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useMemo } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { useTableList, useTablePick, type TableColumn, type TableList } from './index';
import { rowAt, rowOffsets, segmentsOf, widestRows } from './rowWindow';
import { oneCurrency } from './useTableList';
import { LONG_TEXT, fitColumns } from './useListWidths';

describe('which rows are drawn', () => {
  const offsets = rowOffsets(100, (i) => (i === 10 ? 200 : 40));

  it('finds the row at a height, a taller open row included', () => {
    expect(rowAt(offsets, 0)).toBe(0);
    expect(rowAt(offsets, 399)).toBe(9);
    expect(rowAt(offsets, 500)).toBe(10);
    expect(rowAt(offsets, 600)).toBe(11);
    expect(rowAt(offsets, 999999)).toBe(99);
  });

  it('keeps a pinned row in its place, and the space adds up to the whole list', () => {
    const { segments, after } = segmentsOf(offsets, 40, 60, [2, 60, 90, 45]);
    expect(segments.map((s) => [s.from, s.to])).toEqual([[2, 3], [40, 61], [90, 91]]);
    const drawn = segments.reduce((sum, s) => sum + s.before + ((offsets[s.to] as number) - (offsets[s.from] as number)), 0);
    expect(drawn + after).toBe(offsets[100]);
  });

  it('never leaves the list', () => {
    expect(segmentsOf(offsets, 90, 400, [500]).segments).toEqual([{ from: 90, to: 100, before: offsets[90] }]);
    expect(segmentsOf(rowOffsets(0, () => 40), 0, 60, []).segments).toEqual([]);
  });

  it('takes the longest entries of every column for the widths', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ a: 'x'.repeat(i), b: 50 - i }));
    const widest = widestRows(rows, [(r) => r.a, (r) => ({ minor: 10 ** (r.b % 7), currency: 'CHF' })], 2);
    expect(widest).toContain(rows[49]);
    expect(widest).toHaveLength(4);
  });

  it('tells entries of one length apart by their ink: «400» is wider than «111»', () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({ a: `Teil ${100 + i}` }));
    const ink = (text: string) => [...text].reduce((sum, c) => sum + (c === '1' ? 5 : c === '4' ? 9 : 8), 0);
    expect(widestRows(rows, [(r) => r.a], 1, ink)).toEqual([{ a: 'Teil 444' }]);
  });
});

describe('how wide the columns are', () => {
  const natural = new Map([['nr', 100], ['name', 400], ['note', 900], ['amount', 120]]);
  const columns = ['nr', 'name', 'note', 'amount'].map((key) => ({ key, numeric: key === 'amount', sized: undefined as number | undefined }));

  it('leaves every column at its content while the row has room', () => {
    const fit = fitColumns(columns, natural, 40, 2000, 'name', 'end');
    expect(Object.fromEntries(fit.widths)).toEqual(Object.fromEntries(natural));
    expect(fit.tight).toBe(false);
  });

  it('holds long texts first, then the naming column gives way; a figure never does', () => {
    const fit = fitColumns(columns, natural, 40, 900, 'name', 'end');
    expect(fit.widths.get('note')).toBe(LONG_TEXT);
    expect(fit.widths.get('amount')).toBe(120);
    expect(fit.tight).toBe(true);
    expect(fit.gives).toBe(true);
    // Down to 16 characters; from there the table scrolls sideways, and every edge is a right edge again.
    expect(fitColumns(columns, natural, 40, 700, 'name', 'end').gives).toBe(false);
    expect(fit.min).toBe(100 + 160 + LONG_TEXT + 120 + 40);
  });

  it('takes no more from a long text than is missing: nothing is cut beside free room', () => {
    const fit = fitColumns(columns, natural, 40, 1500, 'name', 'end');
    expect(fit.widths.get('note')).toBe(840);
    expect(fit.widths.get('name')).toBe(400);
    expect(fit.tight).toBe(false);
  });

  it('while an edge is dragged only that column changes, even past the room', () => {
    const sized = columns.map((c) => (c.key === 'nr' ? { ...c, sized: 700 } : c));
    const pressed = { tight: false, air: 1, widths: new Map([['nr', 100], ['name', 380], ['note', 500], ['amount', 120]]) };
    const fit = fitColumns(sized, natural, 40, 1200, 'name', 'end', pressed);
    expect(Object.fromEntries(fit.widths)).toEqual({ nr: 700, name: 380, note: 500, amount: 120 });
    expect(fit.tight).toBe(false);
  });

  it('a width the person dragged holds, whatever room there is', () => {
    const sized = columns.map((c) => (c.key === 'note' ? { ...c, sized: 700 } : c));
    expect(fitColumns(sized, natural, 40, 900, 'name', 'end').widths.get('note')).toBe(700);
  });

  it('gives the spare room to the name when the person wants it there', () => {
    expect(fitColumns(columns, natural, 40, 2000, 'name', 'name').tight).toBe(true);
  });
});

interface Part {
  id: string;
  name: string;
  minor: number;
}
const PARTS: Part[] = Array.from({ length: 5000 }, (_, i) => ({ id: `p${i}`, name: `Teil ${String(i).padStart(4, '0')}`, minor: i * 100 }));
const COLUMNS: TableColumn<Part>[] = [
  { key: 'name', header: 'Teil', name: true },
  { key: 'amount', header: 'Betrag', kind: 'amount', total: true, value: (r) => ({ minor: r.minor, currency: 'CHF' }) },
];
let list: TableList<Part>;
let ticked: readonly Part[] = [];

function Page({ grouped = false, loading = false }: { grouped?: boolean; loading?: boolean }) {
  const columns = useMemo(() => COLUMNS, []);
  const group = useMemo(() => (grouped ? (rows: readonly Part[]) => [{ key: 'a', header: 'Erste', rows: rows.slice(0, 2000) }, { key: 'b', header: 'Zweite', rows: rows.slice(2000) }] : undefined), [grouped]);
  list = useTableList<Part>({ id: 'parts', columns, rows: PARTS, rowKey: (r) => r.id, loads: 'all', ...(group !== undefined ? { group } : {}) });
  const pick = useTablePick(list, { label: (r) => r.name, allLabel: 'Alle' });
  ticked = pick.rows;
  return <DataTable list={list} pick={pick} caption="Teile" loading={loading} expand={{ label: (r) => r.name, render: (r) => <p>{`Detail ${r.name}`}</p> }} />;
}
function mount(grouped = false, longLists = 'screen', currency = 'head', loading = false) {
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('tables.long_lists', longLists);
  store.seed('tables.currency_place', currency);
  const client = new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }));
  const page = (reading: boolean) => (
    <MemoryRouter>
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>
              <Page grouped={grouped} loading={reading} />
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>
  );
  const view = render(page(loading));
  return { ...view, loaded: () => view.rerender(page(false)) };
}
const drawn = () => document.querySelectorAll('tbody tr.data-table-row').length;

describe('the currency of an amount column', () => {
  const chf = { minor: 100, currency: 'CHF' };
  it('is one when every row that has an amount has the same', () => {
    expect(oneCurrency([chf, null, chf], (v) => v)).toBe('CHF');
    expect(oneCurrency([chf, { minor: 1, currency: 'EUR' }], (v) => v)).toBeUndefined();
    expect(oneCurrency([null], (v) => v)).toBeUndefined();
  });

  it('stands once in the head, not in the cells nor in the total', () => {
    mount();
    expect(screen.getByRole('columnheader', { name: /Betrag/ })).toHaveTextContent('CHF');
    expect(document.querySelector('tbody')?.textContent).not.toContain('CHF');
    expect(document.querySelector('tfoot')?.textContent).not.toContain('CHF');
  });

  it('stands in every row when the person wants it so', () => {
    mount(false, 'screen', 'row');
    expect(screen.getByRole('columnheader', { name: /Betrag/ })).not.toHaveTextContent('CHF');
    expect(document.querySelector('tbody')?.textContent).toContain('CHF');
  });
});

describe('a table of 5’000 rows', () => {
  beforeEach(() => window.localStorage.clear());

  it('draws a part, and tells a screen reader how many there are and which one each is', () => {
    mount();
    expect(drawn()).toBeLessThan(200);
    // The head, the rows, the total.
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '5002');
    expect(screen.getByRole('row', { name: /Teil 0003/ })).toHaveAttribute('aria-rowindex', '5');
    expect(document.querySelector('.data-table-space')).toHaveAttribute('aria-hidden', 'true');
  });

  it('sorts, sums and ticks every row, drawn or not', () => {
    mount();
    act(() => list.view.setSort('name', 'desc'));
    expect(screen.getByText('Teil 4999')).toBeInTheDocument();
    expect(document.querySelector('tfoot')?.textContent).toContain("12'497'500.00");
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle' }));
    expect(ticked).toHaveLength(5000);
  });

  it('keeps an open row and the focused one drawn when the list turns over', () => {
    mount();
    fireEvent.click(screen.getByText('Teil 0002'));
    expect(screen.getByText('Detail Teil 0002')).toBeInTheDocument();
    act(() => screen.getByRole('checkbox', { name: 'Teil 0004' }).focus());
    act(() => list.view.setSort('name', 'desc'));
    expect(screen.getByText('Detail Teil 0002')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Teil 0004' })).toHaveFocus();
  });

  it('counts the heads of groups among the lines', () => {
    mount(true);
    expect(screen.getByText('Erste')).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '5004');
  });

  it('draws every row for a print and for a find in the page, and goes back', () => {
    mount();
    act(() => void window.dispatchEvent(new Event('beforeprint')));
    expect(drawn()).toBe(5000);
    act(() => void window.dispatchEvent(new Event('afterprint')));
    expect(drawn()).toBeLessThan(200);
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(drawn()).toBe(5000);
    act(() => list.view.setSort('name', 'desc'));
    expect(drawn()).toBeLessThan(200);
  }, 60_000);

  it('draws every row when the person wants it so', () => {
    mount(false, 'all');
    expect(drawn()).toBe(5000);
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-rowcount');
  }, 60_000);
});

/**
 * The rows arrive while the loading shape still stands in for the table (it stays up 300 ms once it showed). Everything that
 * watches the table must watch the one that comes after it.
 */
describe('a table that comes after its loading shape', () => {
  const watched: { frame: Element; run: () => void }[] = [];
  beforeEach(() => {
    window.localStorage.clear();
    watched.length = 0;
    vi.stubGlobal('ResizeObserver', class {
      run: () => void;
      constructor(run: () => void) {
        this.run = run;
      }
      observe(frame: Element) {
        watched.push({ frame, run: this.run });
      }
      unobserve() {}
      disconnect() {
        for (let i = watched.length - 1; i >= 0; i -= 1) if (watched[i]?.run === this.run) watched.splice(i, 1);
      }
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('draws the rows of the place it is scrolled to, and pins the focused one', () => {
    const { loaded } = mount(false, 'screen', 'head', true);
    expect(screen.queryByRole('table')).toBeNull();
    loaded();
    expect(screen.getByText('Teil 0003')).toBeInTheDocument();
    act(() => screen.getByRole('checkbox', { name: 'Teil 0004' }).focus());
    vi.spyOn(HTMLTableSectionElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: -100_000, height: 185_000 } as DOMRect);
    act(() => void document.dispatchEvent(new Event('scroll')));
    expect(screen.queryByText('Teil 0003')).toBeNull();
    expect(screen.getByText('Teil 2710')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Teil 0004' })).toHaveFocus();
  });

  it('is fitted again when the page grows, and nothing is watched after it is gone', () => {
    const { loaded, unmount } = mount(false, 'screen', 'head', true);
    loaded();
    const frame = document.querySelector('.data-table-frame') as HTMLElement;
    // One for the sideways bar, one for the widths, one for the place.
    expect(watched.filter((w) => w.frame === frame)).toHaveLength(3);
    unmount();
    expect(watched).toHaveLength(0);
  });
});
