/**
 * D260 point 5: THE MENU EDITOR'S MODEL. Which area a row belongs to, which pages "Seite hinzufügen" and
 * "Favorit hinzufügen" offer (and how each joins the menu), and what adding a page to a group does to the
 * person's layout. Pure functions, no rendering. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect } from 'vitest';

import { DEFAULT_BOOK_AREAS, type BookArea } from '../../../src/core/settings/bookAreas.js';
import {
  ADDABLE_OFF_RAIL,
  OFF_RAIL,
  addPageToGroup,
  areaOfRow,
  areaPages,
  bookHiddenRows,
  canonicalMenuLayout,
  containerOf,
  groupKey,
  groupLeaves,
  menuAddCandidates,
  setMenuRowHidden,
  type MenuLayout,
} from './nav';

const DEFAULTS: ReadonlySet<BookArea> = new Set(DEFAULT_BOOK_AREAS);

describe('areaOfRow and areaPages', () => {
  it('names the area of an area row, of a page under an area parent, and null for a core page', () => {
    expect(areaOfRow('bills')).toBe('kreditoren');
    expect(areaOfRow('deals')).toBe('pipeline');
    expect(areaOfRow('lager-group')).toBe('lager');
    expect(areaOfRow('warehouses')).toBe('lager');
    expect(areaOfRow('assets')).toBe('anlagen');
    expect(areaOfRow('journal')).toBeNull();
    expect(areaOfRow('bank-inbox')).toBeNull();
  });

  it('lists an area parent by its pages, not by the parent row', () => {
    expect(areaPages('kreditoren')).toEqual(['bills', 'capture-inbox', 'creditor-payments']);
    const lager = areaPages('lager');
    expect(lager).not.toContain('lager-group');
    expect(lager[0]).toBe('inventory');
    expect(lager).toContain('warehouses');
  });

  it('groupLeaves expands a parent into its pages', () => {
    const leaves = groupLeaves(canonicalMenuLayout(), 'master-data');
    expect(leaves).toContain('contacts');
    expect(leaves).toContain('inventory');
    expect(leaves).not.toContain('lager-group');
  });
});

describe('menuAddCandidates for a group', () => {
  const offer = (layout: MenuLayout, target: string, areasOn: ReadonlySet<BookArea> = DEFAULTS, extra: { favourites?: string[]; scope?: 'compact' | 'all'; bookHidden?: ReadonlySet<string> } = {}) =>
    menuAddCandidates(layout, { target, areasOn, favourites: extra.favourites ?? [], scope: extra.scope ?? 'all', bookHidden: extra.bookHidden ?? bookHiddenRows(areasOn) });
  const byId = (list: ReturnType<typeof offer>) => new Map(list.map((c) => [c.navId, c]));

  it('offers a hidden page, an off area page, a page shown elsewhere, and an off-rail page; never one already there', () => {
    const layout = setMenuRowHidden(canonicalMenuLayout(), 'journal', true);
    const list = offer(layout, 'accounting');
    const map = byId(list);
    expect(map.get('journal')).toMatchObject({ kind: 'hidden', group: 'accounting' });
    expect(map.get('deals')).toMatchObject({ kind: 'area', area: 'pipeline', group: 'sales' });
    expect(map.get('bills')).toMatchObject({ kind: 'move', group: 'purchasing' });
    expect(map.get('vat')).toMatchObject({ kind: 'favourite', group: null });
    // Shown in the target group already: not offered.
    expect(map.has('accounts')).toBe(false);
    // Order: hidden, area, favourite, move.
    const kinds = list.map((c) => c.kind);
    const rank = { hidden: 0, area: 1, favourite: 2, move: 3 } as const;
    expect(kinds.map((k) => rank[k])).toEqual([...kinds.map((k) => rank[k])].sort((a, b) => a - b));
  });

  it('offers a page of a hidden group as hidden', () => {
    const layout = setMenuRowHidden(canonicalMenuLayout(), groupKey('sales'), true);
    expect(byId(offer(layout, 'sales')).get('quotes')).toMatchObject({ kind: 'hidden', group: 'sales' });
  });

  it('with an area on, its page is a plain move, not an area switch', () => {
    const on = new Set<BookArea>([...DEFAULTS, 'pipeline']);
    expect(byId(offer(canonicalMenuLayout(), 'accounting', on)).get('deals')).toMatchObject({ kind: 'move' });
  });

  it('on the compact menu a specialist page joins as a favourite, unless pinned already', () => {
    const compact = byId(offer(canonicalMenuLayout(), 'sales', DEFAULTS, { scope: 'compact' }));
    expect(compact.get('report-builder')).toMatchObject({ kind: 'favourite' });
    const pinned = byId(offer(canonicalMenuLayout(), 'sales', DEFAULTS, { scope: 'compact', favourites: ['report-builder'] }));
    expect(pinned.has('report-builder')).toBe(false);
  });

  it('leaves out a row the book hides for a reason other than an area (the Einrichten row)', () => {
    const map = byId(offer(canonicalMenuLayout(), 'sales', DEFAULTS, { bookHidden: new Set([...bookHiddenRows(DEFAULTS), 'einrichten']) }));
    expect(map.has('einrichten')).toBe(false);
  });

  it('never offers the first-run door', () => {
    expect(ADDABLE_OFF_RAIL).not.toContain('first-run');
    expect(ADDABLE_OFF_RAIL.every((id) => OFF_RAIL.has(id))).toBe(true);
    expect(byId(offer(canonicalMenuLayout(), 'sales')).has('first-run')).toBe(false);
  });
});

describe('menuAddCandidates for Favoriten', () => {
  it('offers every page not pinned yet, off-area pages and off-rail pages included, all as favourites', () => {
    const list = menuAddCandidates(canonicalMenuLayout(), { target: 'favourites', areasOn: DEFAULTS, favourites: ['journal'], bookHidden: bookHiddenRows(DEFAULTS) });
    const ids = new Set(list.map((c) => c.navId));
    expect(ids.has('journal')).toBe(false);
    expect(ids.has('accounts')).toBe(true);
    expect(ids.has('deals')).toBe(true);
    expect(ids.has('vat')).toBe(true);
    expect(list.every((c) => c.kind === 'favourite')).toBe(true);
  });
});

describe('addPageToGroup', () => {
  it('shows a hidden page again where it lives', () => {
    const layout = setMenuRowHidden(canonicalMenuLayout(), 'journal', true);
    const next = addPageToGroup(layout, 'journal', 'accounting');
    expect(next.hidden).not.toContain('journal');
    expect(containerOf(next, 'journal')).toBe('accounting');
  });

  it('moves a page from another group into the target and shows the target group', () => {
    const layout = setMenuRowHidden(canonicalMenuLayout(), groupKey('accounting'), true);
    const next = addPageToGroup(layout, 'bills', 'accounting');
    expect(containerOf(next, 'bills')).toBe('accounting');
    expect(next.hidden).not.toContain(groupKey('accounting'));
  });

  it('keeps a page under its parent in the group and shows the parent', () => {
    const layout = setMenuRowHidden(canonicalMenuLayout(), 'lager-group', true);
    const next = addPageToGroup(layout, 'warehouses', 'master-data');
    expect(containerOf(next, 'warehouses')).toBe('lager-group');
    expect(next.hidden).not.toContain('lager-group');
  });
});
