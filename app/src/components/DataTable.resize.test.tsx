/**
 * DataTable, person-resizable column widths (the owner's ask of 21.12.2026: "I want to be able to change the width or
 * where columns start and end ... whenever I change something, it should be saved for me at that moment. One setting
 * system-wide").
 *
 * What is asserted: a drag on a head's handle sets the column's width on every cell of the column (head, body, foot)
 * and takes the fill column out of the spare-room rule only when it is the one sized; the width is written to the
 * person's `tables.column_widths` once, when the pointer rests, and is back after a remount from the engine (a reload);
 * a width stored for a column the table no longer has is ignored; the page gear's «Spaltenbreiten zurücksetzen» and
 * the settings row's reset clear it; `tables.column_resize = false` removes every handle and ignores what is stored;
 * the keyboard steps the width and Enter saves it at once; a double-click fits the column; the drag never goes under
 * the column's content-min. jsdom lays nothing out: the head cell's rendered width is stubbed where a test needs one.
 * SYNTHETIC BY CONSTRUCTION: invented invoices.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClient } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { WorkspaceProvider } from '../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../lib/prefs';
import { COLUMN_RESIZE_PREF, COLUMN_WIDTHS_PREF, MIN_COLUMN_PX, WIDTH_WRITE_DEBOUNCE_MS } from '../lib/columnWidths';
import { DataTable, type DataTableColumn, type OwnDataTableProps } from './DataTable';
import { PageViewMenu } from './PageViewMenu';

interface Invoice {
  id: string;
  number: string;
  customer: string;
  amount: string;
}

const ROWS: Invoice[] = [
  { id: 'a', number: 'RE-001', customer: 'Atelier Feldmann GmbH', amount: "1'250.00" },
  { id: 'b', number: 'RE-002', customer: 'Bergwerk Sonnhalde AG', amount: '-42.00' },
];

const COLUMNS: DataTableColumn<Invoice>[] = [
  { key: 'number', header: 'Nummer', render: (r) => r.number },
  { key: 'customer', header: 'Kunde', render: (r) => r.customer, fill: true },
  { key: 'amount', header: 'Betrag', render: (r) => r.amount, numeric: true },
];

const TABLE_ID = '/rechnungen|number';

/**
 * A stand-in engine: it keeps what `prefs_set` and `prefs_reset` were given and answers `prefs_list` with it, so a
 * remount with a NEW store reads back what the last one wrote, as a reload does.
 */
function fakeEngine(seed: Record<string, PrefValue> = {}) {
  const values = new Map<string, PrefValue>(Object.entries(seed));
  const writes: { name: string; key?: string; value?: unknown }[] = [];
  const client = new TillClient(async (name, input) => {
    const body = input as { key?: string; value?: PrefValue; area?: string };
    if (name === 'prefs_list') {
      return { status: 200, body: { ok: true, prefs: [...values].map(([key, value]) => ({ key, value, isDefault: false })) } };
    }
    writes.push({ name, key: body.key, value: body.value });
    if (name === 'prefs_set' && body.key !== undefined && body.value !== undefined) values.set(body.key, body.value);
    if (name === 'prefs_reset' && body.key !== undefined) values.delete(body.key);
    return { status: 200, body: { ok: true, key: body.key, value: body.value ?? {}, isDefault: name === 'prefs_reset' } };
  });
  return { client, values, writes, widthWrites: () => writes.filter((w) => w.key === COLUMN_WIDTHS_PREF) };
}

type Engine = ReturnType<typeof fakeEngine>;

function tree(engine: Engine, node: ReactNode) {
  const store = new PrefsStore(engine.client, 'ws_test', { useCache: false });
  return (
    <I18nProvider>
      <MemoryRouter initialEntries={['/rechnungen']}>
        <TillClientProvider client={engine.client}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>{node}</PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>
  );
}

const table = (extra: Partial<OwnDataTableProps<Invoice>> = {}) => (
  <DataTable columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} caption="Rechnungen" {...extra} />
);

/** Let the engine's read and every answered write land. */
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });

async function mount(engine: Engine, node: ReactNode = table()) {
  const view = render(tree(engine, node));
  await settle();
  return view;
}

const handle = (column: string) => screen.getByRole('separator', { name: `Spaltenbreite: ${column}` });
const head = (column: string) => screen.getByRole('columnheader', { name: column });
/** Every cell of a column, head, body and foot, by its position in the row. */
function cellsOf(column: string): HTMLElement[] {
  const th = head(column) as HTMLTableCellElement;
  const index = th.cellIndex;
  const tableEl = th.closest('table') as HTMLTableElement;
  return Array.from(tableEl.rows).map((row) => row.cells[index] as HTMLElement);
}

/** Every head cell renders this wide (jsdom lays nothing out). */
function stubHeadWidth(width: number) {
  return vi.spyOn(HTMLTableCellElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width,
    height: 36,
    top: 0,
    left: 0,
    right: width,
    bottom: 36,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
}

async function drag(column: string, from: number, to: number) {
  fireEvent.pointerDown(handle(column), { button: 0, clientX: from, pointerId: 1 });
  fireEvent.pointerMove(handle(column), { clientX: to, pointerId: 1 });
  fireEvent.pointerUp(handle(column), { clientX: to, pointerId: 1 });
}

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DataTable, resizable columns: the handle', () => {
  it('puts one named, focusable separator on every visible column head, and keeps the head named by its column', async () => {
    await mount(fakeEngine());
    for (const column of ['Nummer', 'Kunde', 'Betrag']) {
      const h = handle(column);
      expect(h).toHaveAttribute('aria-orientation', 'vertical');
      expect(h).toHaveAttribute('tabindex', '0');
      expect(within(head(column)).getByRole('separator')).toBe(h);
    }
  });

  it('a column whose head is hidden (an icon column) gets no handle', async () => {
    const columns: DataTableColumn<Invoice>[] = [...COLUMNS, { key: 'icon', header: 'Symbol', headerHidden: true, render: () => '' }];
    await mount(fakeEngine(), table({ columns }));
    expect(screen.getAllByRole('separator')).toHaveLength(3);
  });

  it('is axe-clean with the handles in place', async () => {
    const { container } = await mount(fakeEngine());
    vi.useRealTimers();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('DataTable, resizable columns: a drag', () => {
  it('sets the width on every cell of the column and keeps the fill column on the spare room', async () => {
    await mount(fakeEngine());
    stubHeadWidth(100);
    await drag('Nummer', 100, 160);
    for (const cell of cellsOf('Nummer')) {
      expect(cell).toHaveAttribute('data-sized');
      expect(cell.style.getPropertyValue('--data-table-col-w')).toBe('160px');
    }
    expect(screen.getByRole('table')).toHaveAttribute('data-fill');
    expect(head('Kunde')).toHaveAttribute('data-fill');
    expect(head('Betrag')).not.toHaveAttribute('data-sized');
    expect(handle('Nummer')).toHaveAttribute('aria-valuenow', '160');
  });

  it('a sized fill column leaves the spare-room rule; every column sized makes the table as wide as its columns', async () => {
    await mount(fakeEngine());
    stubHeadWidth(200);
    await drag('Kunde', 200, 150);
    expect(head('Kunde')).not.toHaveAttribute('data-fill');
    expect(head('Kunde').style.getPropertyValue('--data-table-col-w')).toBe('150px');
    expect(screen.getByRole('table')).not.toHaveAttribute('data-fill');
    expect(screen.getByRole('table')).not.toHaveAttribute('data-sized-all');
    await drag('Nummer', 200, 210);
    await drag('Betrag', 200, 220);
    expect(screen.getByRole('table')).toHaveAttribute('data-sized-all');
  });

  it('never goes under the column content-min, nor under the absolute floor', async () => {
    await mount(fakeEngine());
    stubHeadWidth(100);
    await drag('Nummer', 100, -500);
    expect(head('Nummer').style.getPropertyValue('--data-table-col-w')).toBe(`${MIN_COLUMN_PX}px`);
  });

  it('a fill column never goes under its own minimum (16ch measured in its cells)', async () => {
    await mount(fakeEngine());
    stubHeadWidth(300);
    // The probe that measures the fill minimum reads 120px; every other box reads the stubbed head width or 0.
    vi.spyOn(HTMLSpanElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLSpanElement) {
      const w = this.style.inlineSize === '16ch' ? 120 : 0;
      return { width: w, height: 0, top: 0, left: 0, right: w, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    await drag('Kunde', 300, 0);
    // 120px plus the cell's own padding (jsdom's default stylesheet gives a cell 1px on each side): the minimum is
    // the rendered cell, the same box the drag sets.
    expect(head('Kunde').style.getPropertyValue('--data-table-col-w')).toBe('122px');
  });

  it('writes ONCE, after the pointer rests, never per pixel', async () => {
    const engine = fakeEngine();
    await mount(engine);
    stubHeadWidth(100);
    fireEvent.pointerDown(handle('Nummer'), { button: 0, clientX: 100, pointerId: 1 });
    for (let x = 101; x <= 180; x += 1) fireEvent.pointerMove(handle('Nummer'), { clientX: x, pointerId: 1 });
    fireEvent.pointerUp(handle('Nummer'), { clientX: 180, pointerId: 1 });
    await settle();
    expect(engine.widthWrites()).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    expect(engine.widthWrites()).toEqual([{ name: 'prefs_set', key: COLUMN_WIDTHS_PREF, value: { [TABLE_ID]: { number: 180 } } }]);
  });

  it('Escape during a drag puts the column back and writes nothing', async () => {
    const engine = fakeEngine();
    await mount(engine);
    stubHeadWidth(100);
    fireEvent.pointerDown(handle('Nummer'), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle('Nummer'), { clientX: 190, pointerId: 1 });
    expect(head('Nummer')).toHaveAttribute('data-sized');
    fireEvent.keyDown(handle('Nummer'), { key: 'Escape' });
    expect(head('Nummer')).not.toHaveAttribute('data-sized');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    expect(engine.widthWrites()).toHaveLength(0);
  });

  it('a pointer press that does not move sorts nothing and writes nothing', async () => {
    const engine = fakeEngine();
    const onSortChange = vi.fn();
    const columns = COLUMNS.map((c) => ({ ...c, sortable: true }));
    await mount(engine, table({ columns, sort: null, onSortChange }));
    fireEvent.pointerDown(handle('Nummer'), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(handle('Nummer'), { clientX: 100, pointerId: 1 });
    fireEvent.click(handle('Nummer'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    expect(onSortChange).not.toHaveBeenCalled();
    expect(engine.widthWrites()).toHaveLength(0);
  });
});

describe('DataTable, resizable columns: saved for the person', () => {
  it('the width persists through a remount from the engine (a reload)', async () => {
    const engine = fakeEngine();
    const first = await mount(engine);
    stubHeadWidth(100);
    await drag('Nummer', 100, 175);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    first.unmount();
    expect(engine.values.get(COLUMN_WIDTHS_PREF)).toEqual({ [TABLE_ID]: { number: 175 } });

    await mount(engine);
    for (const cell of cellsOf('Nummer')) expect(cell.style.getPropertyValue('--data-table-col-w')).toBe('175px');
  });

  it('a write still waiting when the table leaves is made, not lost', async () => {
    const engine = fakeEngine();
    const view = await mount(engine);
    stubHeadWidth(100);
    await drag('Nummer', 100, 140);
    view.unmount();
    await settle();
    expect(engine.values.get(COLUMN_WIDTHS_PREF)).toEqual({ [TABLE_ID]: { number: 140 } });
  });

  it('a stored width for a column the table no longer has is ignored, and another table keeps its own', async () => {
    await mount(fakeEngine({ [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { number: 150, dropped: 400 }, '/kontakte|name': { name: 300 } } }));
    expect(head('Nummer').style.getPropertyValue('--data-table-col-w')).toBe('150px');
    expect(document.querySelectorAll('[data-sized]')).toHaveLength(3);
  });

  it('a drag keeps the width of a column that is not here now: a hidden one, a field of another company', async () => {
    const engine = fakeEngine({ [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { 'field.region': 400 } } });
    await mount(engine);
    stubHeadWidth(100);
    await drag('Nummer', 100, 175);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    expect(engine.values.get(COLUMN_WIDTHS_PREF)).toEqual({ [TABLE_ID]: { 'field.region': 400, number: 175 } });
  });

  it('a tableId of its own keeps the widths apart from another table on the same route', async () => {
    await mount(fakeEngine({ [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { number: 150 }, offene: { number: 90 } } }), table({ tableId: 'offene' }));
    expect(head('Nummer').style.getPropertyValue('--data-table-col-w')).toBe('90px');
  });
});

describe('DataTable, resizable columns: the setting and the resets', () => {
  it('tables.column_resize off: no handle anywhere, and the stored widths are ignored', async () => {
    await mount(fakeEngine({ [COLUMN_RESIZE_PREF]: false, [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { number: 150 } } }));
    expect(screen.queryAllByRole('separator')).toHaveLength(0);
    expect(document.querySelectorAll('[data-sized]')).toHaveLength(0);
    expect(head('Nummer')).not.toHaveAttribute('aria-label');
  });

  it('the page gear offers «Spaltenbreiten zurücksetzen» only while a table on screen has a width, and clears it', async () => {
    const engine = fakeEngine({ [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { number: 150 }, '/kontakte|name': { name: 300 } } });
    await mount(
      engine,
      <>
        <PageViewMenu keys={[]} />
        {table()}
      </>,
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await user.click(screen.getByRole('button', { name: 'Spaltenbreiten zurücksetzen' }));
    await settle();
    expect(document.querySelectorAll('[data-sized]')).toHaveLength(0);
    expect(engine.values.get(COLUMN_WIDTHS_PREF)).toEqual({ '/kontakte|name': { name: 300 } });
    expect(screen.queryByRole('button', { name: 'Spaltenbreiten zurücksetzen' })).toBeNull();
  });

  it('the gear shows no reset while nothing on the page is sized', async () => {
    await mount(
      fakeEngine({ [COLUMN_WIDTHS_PREF]: { '/kontakte|name': { name: 300 } } }),
      <>
        <PageViewMenu keys={[]} />
        {table()}
      </>,
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(screen.queryByRole('button', { name: 'Spaltenbreiten zurücksetzen' })).toBeNull();
  });

  it('the settings reset of tables.column_widths (prefs_reset, the Meine Einstellungen row) clears every table', async () => {
    const engine = fakeEngine({ [COLUMN_WIDTHS_PREF]: { [TABLE_ID]: { number: 150 } } });
    const view = await mount(engine);
    expect(head('Nummer')).toHaveAttribute('data-sized');
    await act(async () => {
      await engine.client.call('prefs_reset', { workspaceId: 'ws_test', key: COLUMN_WIDTHS_PREF });
    });
    view.unmount();
    await mount(engine);
    expect(document.querySelectorAll('[data-sized]')).toHaveLength(0);
  });
});

describe('DataTable, resizable columns: the keyboard', () => {
  it('arrow keys step the width (Shift: a larger step), Enter saves it at once', async () => {
    const engine = fakeEngine();
    await mount(engine);
    stubHeadWidth(100);
    act(() => handle('Betrag').focus());
    fireEvent.keyDown(handle('Betrag'), { key: 'ArrowRight' });
    expect(head('Betrag').style.getPropertyValue('--data-table-col-w')).toBe('108px');
    fireEvent.keyDown(handle('Betrag'), { key: 'ArrowRight', shiftKey: true });
    expect(head('Betrag').style.getPropertyValue('--data-table-col-w')).toBe('148px');
    fireEvent.keyDown(handle('Betrag'), { key: 'ArrowLeft' });
    expect(head('Betrag').style.getPropertyValue('--data-table-col-w')).toBe('140px');
    expect(handle('Betrag')).toHaveAttribute('aria-valuenow', '140');
    expect(engine.widthWrites()).toHaveLength(0);
    fireEvent.keyDown(handle('Betrag'), { key: 'Enter' });
    await settle();
    expect(engine.widthWrites()).toEqual([{ name: 'prefs_set', key: COLUMN_WIDTHS_PREF, value: { [TABLE_ID]: { amount: 140 } } }]);
  });

  it('a run of steps is one write once the keys rest; Escape after them saves at once too', async () => {
    const engine = fakeEngine();
    await mount(engine);
    stubHeadWidth(100);
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(handle('Nummer'), { key: 'ArrowLeft' });
    fireEvent.keyDown(handle('Nummer'), { key: 'Escape' });
    await settle();
    expect(engine.widthWrites()).toEqual([{ name: 'prefs_set', key: COLUMN_WIDTHS_PREF, value: { [TABLE_ID]: { number: 60 } } }]);
  });

  it('a double-click fits the column to its content and saves at once', async () => {
    const engine = fakeEngine();
    await mount(engine);
    // The widest text of the column measures 230px (the longer customer name); everything else measures nothing.
    const measure = vi.fn(function (this: Range) {
      const w = this.startContainer.textContent === 'Bergwerk Sonnhalde AG' ? 230 : 0;
      return { width: w, height: 0, top: 0, left: 0, right: w, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const had = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: measure });
    onTestFinished(() => {
      if (had !== undefined) Object.defineProperty(Range.prototype, 'getBoundingClientRect', had);
      else delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
    });
    fireEvent.doubleClick(handle('Kunde'));
    await settle();
    // The text plus the cell's padding (1px a side in jsdom's default stylesheet).
    expect(head('Kunde').style.getPropertyValue('--data-table-col-w')).toBe('232px');
    expect(engine.widthWrites()).toEqual([{ name: 'prefs_set', key: COLUMN_WIDTHS_PREF, value: { [TABLE_ID]: { customer: 232 } } }]);
  });
});
