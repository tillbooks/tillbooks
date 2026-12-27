/**
 * THE ROOM AND THE PLACE OF A TABLE (owner and critic, 23.12.2026). jsdom lays nothing out, so the widths of the columns, of
 * the frame and the scroll position are given; the browser pass covers the pictures. SYNTHETIC BY CONSTRUCTION.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useMemo } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../app/workspace';
import { I18nProvider } from '../i18n';
import { TillClient } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { PrefsProvider, PrefsStore } from '../lib/prefs';
import { DataTable, type DataTableColumn } from './DataTable';
import { useHeaderFilter, type HeaderColumn } from './HeaderFilter/useHeaderFilter';
import { useTableList, type TableColumn } from './TableList';

interface Row {
  id: string;
  name: string;
  date: string;
  due: string;
  minor: number;
}
const ROWS: Row[] = ['Müller Apparatebau AG', 'Boulangerie du Léman Sàrl', 'Kita Sunneschiin', 'Hotel Blaustern AG'].map((name, i) => ({ id: `RE-2026-000${i + 1}`, name, date: `0${i + 1}.03.2026`, due: `0${i + 1}.04.2026`, minor: 123456700 + i }));
const COLUMNS: DataTableColumn<Row>[] = [
  { key: 'nr', header: 'Nummer', render: (r) => r.id },
  { key: 'name', header: 'Kunde', render: (r) => r.name },
  { key: 'date', header: 'Datum', render: (r) => r.date },
  { key: 'due', header: 'Fällig', render: (r) => r.due },
  { key: 'note', header: 'Notiz', render: () => '–' },
  { key: 'total', header: 'Betrag', numeric: true, render: (r) => `CHF ${(r.minor / 100).toFixed(2)}` },
];
const WIDTH: Record<string, number> = { nr: 130, name: 300, date: 110, due: 110, note: 90, total: 160, amount: 160 };
let room = 1000;
let phone = false;

const real = { rect: Element.prototype.getBoundingClientRect, client: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth') };
beforeEach(() => {
  room = 1000;
  phone = false;
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone && query.includes('max-width: 767px'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const key = this instanceof HTMLElement ? this.dataset.colKey : undefined;
    return { width: key === undefined ? 0 : (WIDTH[key] ?? 0), height: 0, top: 0, bottom: 0, left: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => room });
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = real.rect;
  if (real.client !== undefined) Object.defineProperty(Element.prototype, 'clientWidth', real.client);
  vi.unstubAllGlobals();
});

function mount(table: React.ReactElement, prefs: Record<string, unknown> = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value as never);
  const client = new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }));
  const wrap = (child: React.ReactElement) => (
    <MemoryRouter>
      <TillClientProvider client={client}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>{child}</PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>
  );
  const view = render(wrap(table));
  return { ...view, store, again: (child: React.ReactElement) => view.rerender(wrap(child)) };
}
/** jsdom has no ResizeObserver: the frame's new width is told by hand, as a browser does. */
function resizable(): (width: number) => void {
  const watchers = new Set<() => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly told: () => void) {}
    observe() { watchers.add(this.told); }
    unobserve() {}
    disconnect() { watchers.delete(this.told); }
  });
  return (width) => {
    room = width;
    act(() => [...watchers].forEach((told) => told()));
  };
}
const plain = (over: Partial<React.ComponentProps<typeof DataTable<Row>>> = {}) => <DataTable<Row> {...({ columns: COLUMNS, rows: ROWS, rowKey: (r: Row) => r.id, caption: 'Rechnungen', tableId: 'invoices', ...over } as React.ComponentProps<typeof DataTable<Row>>)} />;
const heads = () => Array.from(document.querySelectorAll<HTMLElement>('thead th[data-col-key]')).map((th) => th.dataset.colKey);
const css = readFileSync(resolve(__dirname, 'DataTable.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const ALL = ['nr', 'name', 'date', 'due', 'note', 'total'];
describe('every column stays on screen, whatever the room (third code FAIL, 23.12.2026)', () => {
  it.each([1000, 870, 720, 300, 120])('at %i px, and what a person typed with it', (width) => {
    const to = resizable();
    mount(plain({ columns: COLUMNS.map((c) => (c.key === 'due' ? { ...c, render: (r: Row) => (r.id === 'RE-2026-0003' ? <input aria-label="Betrag jetzt" defaultValue="1.00" /> : '') } : c)) }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '107.02' } });
    to(width);
    expect(heads()).toEqual(ALL);
    expect(screen.getByRole('textbox')).toHaveValue('107.02');
  });

  it('a shared list too, short or drawn in part, and only the person switches a column off', () => {
    room = 300;
    const columns: TableColumn<Row>[] = [
      { key: 'name', header: 'Kunde', name: true },
      { key: 'date', header: 'Datum', kind: 'date' },
      { key: 'due', header: 'Fällig', kind: 'date' },
      { key: 'amount', header: 'Betrag', kind: 'amount', value: (r) => ({ minor: r.minor, currency: 'CHF' }) },
    ];
    const many = Array.from({ length: 400 }, (_, i): Row => ({ ...(ROWS[i % 4] as Row), id: `r${i}` }));
    function Page({ rows }: { rows: Row[] }) {
      const list = useTableList<Row>({ id: 'parts', columns: useMemo(() => columns, []), rows, rowKey: rowKeyOf, loads: 'all' });
      return <DataTable list={list} caption="Teile" />;
    }
    for (const rows of [ROWS, many]) {
      const { unmount } = mount(<Page rows={rows} />);
      expect(heads()).toEqual(['name', 'date', 'due', 'amount']);
      unmount();
    }
  });

  it('a stored width holds, and the table scrolls', () => {
    room = 760;
    mount(plain({ resizable: true } as never), { 'tables.column_widths': { invoices: { name: 614 } } });
    expect(heads()).toEqual(ALL);
    expect(document.querySelector<HTMLElement>('th[data-col-key="name"]')?.style.getPropertyValue('--data-table-col-w')).toBe('614px');
  });

  it('a table with its own columns gives the spare room only to the column that asks for it', () => {
    const { unmount } = mount(plain());
    expect(document.querySelector('[data-fill]')).toBeNull();
    unmount();
    mount(plain({ columns: COLUMNS.map((c) => (c.key === 'note' ? { ...c, fill: true } : c)) }));
    expect(document.querySelector('th[data-col-key="note"]')).toHaveAttribute('data-fill');
  });

  it('a phone keeps the table as it was', () => {
    phone = true;
    room = 300;
    mount(plain());
    expect(heads()).toEqual(ALL);
  });
});
const rowKeyOf = (r: Row) => r.id;

describe('what lies inside the frame', () => {
  it('the chevron takes no more room than the row menu, and the head shows one tool over it', () => {
    expect(css).toMatch(/\.data-table :is\(td, th\)\.data-table-expand\s*\{\s*padding-inline:\s*0 var\(--t-space-0-5\)/);
    expect(css).toMatch(/\.data-table-head-tools \.hf-slot\s*\{\s*display:\s*none/);
  });
  it('a hidden head word is left out of the cut', () => {
    expect(css).toMatch(/\[data-fill\]\s*>\s*:not\(\.visually-hidden\)/);
  });
  it('an open row is as wide as the table on screen, not as the columns', () => {
    room = 640;
    mount(plain({ expand: { label: (r: Row) => r.id, render: () => <p>offen</p> } } as never));
    expect(document.querySelector<HTMLElement>('.data-table-frame')?.style.getPropertyValue('--data-table-frame-w')).toBe('640px');
    expect(css).toMatch(/\.data-table-detail\s*\{[^}]*position:\s*sticky[^}]*\}/);
    expect(css).toMatch(/var\(--data-table-frame-w/);
  });
  it('the frame holds what is placed inside it, so nothing pushes the page sideways', () => {
    expect(css).toMatch(/\.data-table-frame\s*\{[^}]*position:\s*relative/);
  });
});

describe('a list holds the place of the person reading it', () => {
  /** 40 rows of 40 px in a page 400 px high; the scroll position is a number, and the page ends where the rows end. */
  let scroll = 0;
  let hidden = false;
  const lines = () => Array.from(document.querySelectorAll<HTMLElement>('tbody > tr'));
  let tall: (tr: HTMLElement) => number = () => 40;
  const heightOf = (tr: HTMLElement) => (tr.classList.contains('data-table-space') ? Number.parseFloat(tr.querySelector('td')?.style.height || tr.style.height || '0') : tall(tr));
  const total = () => {
    const box = document.querySelector<HTMLElement>('.data-table-frame');
    const rows = lines().reduce((sum, tr) => sum + (hidden && document.querySelector('[data-measure]') !== null && tr.classList.contains('data-table-space') ? 0 : heightOf(tr)), 0);
    return Math.max(rows, Number.parseFloat(box?.style.minHeight || '0'));
  };
  const clamp = () => {
    scroll = Math.max(0, Math.min(scroll, total() - 400));
  };
  const MANY: Row[] = Array.from({ length: 400 }, (_, i) => ({ id: `r${i}`, name: `Teil ${i}`, date: '01.03.2026', due: '01.04.2026', minor: 100 + i }));
  const columns: TableColumn<Row>[] = [{ key: 'name', header: 'Teil', name: true }];
  function Page({ rows }: { rows: Row[] }) {
    const list = useTableList<Row>({ id: 'many', columns: useMemo(() => columns, []), rows, rowKey: rowKeyOf, loads: 'all' });
    return (
      <main style={{ overflowY: 'auto' }}>
        <DataTable list={list} caption="Teile" />
      </main>
    );
  }
  beforeEach(() => {
    scroll = 0;
    hidden = true;
    tall = () => 40;
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => (clamp(), scroll), set: (v: number) => ((scroll = v), clamp()) });
    Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
      // Reading the layout is when a browser pulls the position back into a page that got shorter.
      clamp();
      let top = 0;
      let height = 400;
      if (this.matches('tbody, .data-table-frame, table')) {
        top = -scroll;
        height = total();
      } else if (this.matches('tbody > tr')) {
        top = -scroll;
        for (const tr of lines()) {
          if (tr === this) break;
          top += heightOf(tr);
        }
        height = heightOf(this);
      }
      return { width: this.dataset?.colKey === undefined ? 0 : 200, height, top, bottom: top + height, left: 0, right: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
  });
  afterEach(() => {
    delete (HTMLElement.prototype as unknown as { scrollTop?: number }).scrollTop;
  });
  const first = () => lines().find((tr) => tr.getBoundingClientRect().bottom > 1)?.textContent;
  const to = (y: number) =>
    act(() => {
      scroll = y;
      document.querySelector('main')?.dispatchEvent(new Event('scroll', { bubbles: false }));
    });

  it('rows read again leave a long list where it was', () => {
    const { again } = mount(<Page rows={MANY} />);
    to(8000);
    expect(first()).toContain('Teil 200');
    again(<Page rows={MANY.map((r) => ({ ...r }))} />);
    expect(first()).toContain('Teil 200');
    expect(scroll).toBe(8000);
  });

  it('a row added above moves the page along with the line somebody reads', () => {
    const { again } = mount(<Page rows={MANY} />);
    to(8000);
    again(<Page rows={[{ ...(MANY[0] as Row), id: 'new', name: 'Neu' }, ...MANY]} />);
    expect(first()).toContain('Teil 200');
    expect(scroll).toBe(8040);
  });

  it('at the head of the list a new first row shows', () => {
    const { again } = mount(<Page rows={MANY} />);
    again(<Page rows={[{ ...(MANY[0] as Row), id: 'new', name: 'Neu' }, ...MANY]} />);
    expect(first()).toContain('Neu');
  });

  const drawn = () => document.querySelectorAll('tbody > tr.data-table-row').length;
  it('a long list draws the rows on screen while its rows have one height', () => {
    mount(<Page rows={MANY} />);
    to(8000);
    expect(drawn()).toBeLessThan(120);
    expect(document.querySelector('tr.data-table-space')).not.toBeNull();
  });

  it('two rows of another height, and every row is drawn: nobody knows how high the others are (critic, 23.12.2026)', () => {
    tall = (tr) => (tr.textContent?.includes('Teil 210') === true ? 72 : 40);
    mount(<Page rows={MANY} />);
    expect(drawn()).toBeLessThan(120);
    to(8000);
    expect(drawn()).toBe(400);
    expect(document.querySelector('tr.data-table-space')).toBeNull();
  });

  it('heights that change with every drawing never keep the page drawing', () => {
    let turn = 0;
    tall = () => 40 + ((turn += 1) % 7) * 0.2;
    mount(<Page rows={MANY} />);
    for (let i = 0; i < 20; i += 1) to(i * 700);
    expect(drawn()).toBeGreaterThan(0);
  });

  it('a sort is another list: the position stays, not the row', () => {
    mount(<Page rows={MANY} />);
    to(8000);
    fireEvent.click(within(document.querySelector('thead') as HTMLElement).getByRole('button', { name: /^Teil/ }));
    expect(scroll).toBe(8000);
  });
});

describe('nothing matches the filter: the heads stay, with the way back', () => {
  const HEADS: HeaderColumn<Row>[] = [{ key: 'name', label: 'Kunde', kind: 'text', value: (r) => r.name }];
  it('for a page with its own heads (develop) and for a shared list (D311)', () => {
    function Own() {
      const head = useHeaderFilter(ROWS, HEADS, { id: 'own' });
      return (
        <>
          <button type="button" onClick={() => head.view.setFilter('name', 'zzz')}>
            own
          </button>
          <DataTable columns={COLUMNS} rows={head.rows} rowKey={rowKeyOf} caption="Eigene" headerFilter={head.view} />
        </>
      );
    }
    function Shared() {
      const list = useTableList<Row>({ id: 'shared', columns: useMemo((): TableColumn<Row>[] => [{ key: 'name', header: 'Kunde', name: true }], []), rows: ROWS, rowKey: rowKeyOf, loads: 'all' });
      return (
        <>
          <button type="button" onClick={() => list.view.setFilter('name', 'zzz')}>
            shared
          </button>
          <DataTable list={list} caption="Geteilte" />
        </>
      );
    }
    for (const [page, name, caption] of [[<Own key="o" />, 'own', 'Eigene'], [<Shared key="s" />, 'shared', 'Geteilte']] as const) {
      const { unmount } = mount(page);
      fireEvent.click(screen.getByRole('button', { name }));
      const table = screen.getByRole('table', { name: caption });
      expect(within(table).getAllByRole('columnheader').length).toBeGreaterThan(0);
      fireEvent.click(screen.getAllByRole('button', { name: /Filter löschen/ })[0] as HTMLElement);
      expect(screen.getByText('Kita Sunneschiin')).toBeInTheDocument();
      unmount();
    }
  });
});
