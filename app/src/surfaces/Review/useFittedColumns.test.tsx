/** The name columns' widths, and the point where the list gives up its columns (jsdom lays nothing out, so the box is told). */
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { checks, entry, renderReview, transportOf } from './review-test-support';
import { nameWidths, NARROW_LIST_PX, ROOMY_LIST_PX } from './useFittedColumns';

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

describe('nameWidths', () => {
  it('gives each name what it needs while there is room, never a part of a pixel less', () => {
    expect(nameWidths([200.4, 90, 120], 900)).toEqual([201, 90, 120]);
  });

  it('short of room, the long ones yield and the short one keeps its own; never more than the room', () => {
    const w = nameWidths([400, 90, 300], 420);
    expect(w[1]).toBe(90);
    expect(w[0]).toBeGreaterThan(w[2] as number);
    expect(sum(w)).toBeLessThanOrEqual(420);
    expect(sum(w)).toBeGreaterThan(414);
  });
});

describe('Prüfung: a list narrower than its columns', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const at = (width: number) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width, height: 40, top: 0, left: 0, right: width, bottom: 40, x: 0, y: 0, toJSON: () => ({}) });
    renderReview(transportOf({ review_checks: checks([entry('e1', { reasons: [{ check: 'receipt' }] })]) }).transport);
    return screen.findByRole('table', { name: 'Prüfung' });
  };

  it('one pixel under the limit an entry has two lines, and sort and filter stay reachable as chips', async () => {
    const list = await at(NARROW_LIST_PX - 1);
    expect(list).toHaveClass('rv-list--narrow');
    expect(within(list).queryAllByRole('columnheader')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /Soll/ }).length).toBeGreaterThan(0);
  });

  it.each([NARROW_LIST_PX, NARROW_LIST_PX - 1])('at %i a filter typed key by key keeps its field while nothing matches yet', async (width) => {
    const list = await at(width);
    fireEvent.click(screen.getAllByRole('button', { name: /^Soll filtern|Filter.*Soll/ })[0] as HTMLElement);
    const field = await screen.findByRole('textbox');
    for (const typed of ['6', '65', '659']) fireEvent.change(field, { target: { value: typed } });
    expect(screen.getByText('Nichts gefunden')).toBeInTheDocument();
    expect(field).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Prüfung' })).toBe(list);
    fireEvent.change(field, { target: { value: '6500' } });
    expect(field).toHaveValue('6500');
    expect(screen.queryByText('Nichts gefunden')).toBeNull();
  });

  it('two lines name the accounts by number; while there is room all three acts stand beside them, below only one', async () => {
    const list = await at(ROOMY_LIST_PX);
    expect(within(list).queryByText(/Büromaterial/)).toBeNull();
    expect(within(list).getByRole('button', { name: 'Markieren' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Notiz' })).toBeInTheDocument();
    cleanup();
    const tight = await at(ROOMY_LIST_PX - 1);
    expect(within(tight).queryByRole('button', { name: 'Markieren' })).toBeNull();
    expect(within(tight).getByRole('button', { name: 'Freigeben' })).toBeInTheDocument();
    fireEvent.click(within(tight).getByText('Buchung e1'));
    expect(await within(tight).findAllByRole('button', { name: 'Markieren' })).toHaveLength(1);
    expect(within(tight).getAllByRole('button', { name: 'Freigeben' })).toHaveLength(1);
  });

  it('at the limit it has its columns', async () => {
    const list = await at(NARROW_LIST_PX);
    expect(list).not.toHaveClass('rv-list--narrow');
    expect(within(list).getAllByRole('columnheader').length).toBeGreaterThan(8);
  });
});
