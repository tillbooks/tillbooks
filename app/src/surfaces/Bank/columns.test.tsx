/**
 * D177 point 7 (A39 §16.3 story 12): the bank table's columns are dragged, remembered per person, and
 * reset by a double-click. The handle is the window-splitter pattern, so the keyboard does the same. The
 * counterparty flexes until the person gives it a width. D213 (R19): the memory is the person preference
 * `bank.column_widths`, and the old browser copy is imported once.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import { ColumnResizer } from './ColumnResizer';
import { COLUMN_WIDTHS_PREF, DEFAULT_COLUMN_WIDTHS, MIN_COLUMN_WIDTHS, columnStorageKey, readColumnWidths, useColumnWidths, type ResizableColumn } from './columns';
import { fakePrefsEngine, type FakePrefsEngine } from '../../app/rail-test-kit';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';

/** The Studio's one preference store over a fake engine, the way the Shell mounts it. */
function withPrefs(engine: FakePrefsEngine, children: ReactNode) {
  return (
    <TillClientProvider client={new TillClient(engine.transport)}>
      <WorkspaceProvider initialId="ws_a">
        <PrefsProvider>{children}</PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>
  );
}

function Harness({ actor, column = 'amount' }: { actor: string; column?: ResizableColumn }) {
  const cols = useColumnWidths(actor);
  const width = cols.widths[column];
  return (
    <table>
      <colgroup>
        <col data-testid="col" style={width === null ? undefined : { width }} />
      </colgroup>
      <thead>
        <tr>
          <th>
            Betrag
            <ColumnResizer
              column={column}
              label={`Breite: ${column}`}
              width={width}
              onWidth={(w) => cols.setWidth(column, w)}
              onCommit={cols.commit}
              onReset={() => cols.reset(column)}
            />
          </th>
        </tr>
      </thead>
    </table>
  );
}

const handle = () => screen.getByRole('separator', { name: /^Breite: / });

describe('resizable columns (D177 point 7)', () => {
  afterEach(() => {
    window.localStorage.clear();
    resetPrefsModuleForTests();
  });

  it('a drag sets the width, the release writes the person preference, and a fresh mount reads it back', async () => {
    const engine = fakePrefsEngine();
    const { unmount } = render(withPrefs(engine, <Harness actor="seat_a" />));
    await waitFor(() => expect(engine.calls.some((c) => c.action === 'prefs_list')).toBe(true));
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount));
    fireEvent.pointerDown(handle(), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 160, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 160, pointerId: 1 });
    expect(screen.getByTestId('col')).toHaveStyle({ width: `${DEFAULT_COLUMN_WIDTHS.amount + 60}px` });
    await waitFor(() => expect(engine.get('ws_a', COLUMN_WIDTHS_PREF)).toEqual({ amount: DEFAULT_COLUMN_WIDTHS.amount + 60 }));
    expect(window.localStorage.getItem(columnStorageKey('seat_a'))).toBeNull();
    unmount();
    render(withPrefs(engine, <Harness actor="seat_a" />));
    await waitFor(() => expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount + 60)));
  });

  it('the old browser copy is imported into the preference once, then cleared', async () => {
    window.localStorage.setItem(columnStorageKey('seat_a'), JSON.stringify({ amount: 300, vat: 'wide' }));
    const engine = fakePrefsEngine();
    render(withPrefs(engine, <Harness actor="seat_a" />));
    await waitFor(() => expect(engine.get('ws_a', COLUMN_WIDTHS_PREF)).toEqual({ amount: 300 }));
    expect(window.localStorage.getItem(columnStorageKey('seat_a'))).toBeNull();
    await waitFor(() => expect(handle()).toHaveAttribute('aria-valuenow', '300'));
  });

  it('the grip carries a test id per column, so a flow drags the table\'s grip and never the rail\'s', () => {
    render(<Harness actor="seat_a" column="date" />);
    expect(screen.getByTestId('bank-col-grip-date')).toBe(handle());
  });

  it('another person keeps the defaults: the memory is keyed by the seat', () => {
    window.localStorage.setItem(columnStorageKey('seat_a'), JSON.stringify({ amount: 300 }));
    render(<Harness actor="seat_b" />);
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount));
  });

  it('a column never goes under its minimum (the date and the amount never cut)', () => {
    render(<Harness actor="seat_a" />);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 0, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 0, pointerId: 1 });
    expect(handle()).toHaveAttribute('aria-valuenow', String(MIN_COLUMN_WIDTHS.amount));
  });

  it('a double-click resets the column to its default and forgets the stored width', async () => {
    const engine = fakePrefsEngine();
    engine.put('ws_a', COLUMN_WIDTHS_PREF, { amount: 260, date: 90 });
    render(withPrefs(engine, <Harness actor="seat_a" />));
    await waitFor(() => expect(handle()).toHaveAttribute('aria-valuenow', '260'));
    fireEvent.doubleClick(handle());
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount));
    await waitFor(() => expect(engine.get('ws_a', COLUMN_WIDTHS_PREF)).toEqual({ date: 90 }));
  });

  it('the counterparty flexes until the person drags it, and a reset makes it flex again', () => {
    render(<Harness actor="seat_a" column="party" />);
    // Flexing, it states its rendered width (jsdom renders none, so its minimum) and the column has none.
    expect(handle()).toHaveAttribute('aria-valuenow', String(MIN_COLUMN_WIDTHS.party));
    expect(screen.getByTestId('col').getAttribute('style') ?? '').not.toMatch(/width/);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 300, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 300, pointerId: 1 });
    expect(handle()).toHaveAttribute('aria-valuenow', '200');
    fireEvent.doubleClick(handle());
    expect(screen.getByTestId('col').getAttribute('style') ?? '').not.toMatch(/width/);
  });

  it('the keyboard moves it by a step and Home resets it', () => {
    render(<Harness actor="seat_a" column="amount" />);
    handle().focus();
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount + 8));
    fireEvent.keyDown(handle(), { key: 'Home' });
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT_COLUMN_WIDTHS.amount));
  });

  it('an unreadable store reads as the defaults, never as an error', () => {
    window.localStorage.setItem(columnStorageKey('seat_a'), '{not json');
    expect(readColumnWidths(columnStorageKey('seat_a')).amount).toBe(DEFAULT_COLUMN_WIDTHS.amount);
    window.localStorage.setItem(columnStorageKey('seat_a'), JSON.stringify({ amount: 'wide', vat: -5 }));
    const read = readColumnWidths(columnStorageKey('seat_a'));
    expect(read.amount).toBe(DEFAULT_COLUMN_WIDTHS.amount);
    expect(read.vat).toBe(MIN_COLUMN_WIDTHS.vat);
    expect(read.party).toBeNull();
  });
});
