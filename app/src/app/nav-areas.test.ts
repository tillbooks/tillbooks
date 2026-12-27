/**
 * D257 item 1: THE BOOK'S AREAS IN THE MENU. Every optional area names real rows of the tree, none twice and none
 * core; each Betriebsart gives the menu exactly its areas on top of the core; and the person's layer (the compact
 * scope, "Menü anpassen") only ever hides more: nothing a person sets shows a row the book switched off.
 */
import { describe, it, expect } from 'vitest';

import { BETRIEBSART_DEFS, BOOK_AREAS, DEFAULT_BOOK_AREAS, type BookArea } from '../../../src/core/settings/bookAreas.js';
import {
  AREA_ROWS,
  COMPACT_HIDDEN,
  NAV_TREE,
  bookHiddenRows,
  canonicalMenuLayout,
  isNavTreeParent,
  menuHiddenRows,
  personalNavTree,
  type MenuScope,
} from './nav';
import { bookAreasOf, containersOn } from './book-areas';

/** Every row key of the canonical tree: pages, nested parents. */
const TREE_ROWS = NAV_TREE.flatMap((g) => g.items.flatMap((n) => (isNavTreeParent(n) ? [n.navId, ...n.children.map((c) => c.navId)] : [n.navId])));

/** The visible pages (and parents) of a book with `areas` on, for a person on `scope` with `hidden` rows of their own. */
function visible(areas: readonly BookArea[], scope: MenuScope = 'all', hidden: string[] = []): string[] {
  const tree = personalNavTree({ ...canonicalMenuLayout(), hidden }, { visibleOnly: true, scope, bookHidden: bookHiddenRows(new Set(areas)) });
  return tree.flatMap((g) => g.items.flatMap((n) => (isNavTreeParent(n) ? [n.navId, ...n.children.map((c) => c.navId)] : [n.navId])));
}

const CORE = [
  'overview', 'insights', 'attention', 'einrichten', 'bank-inbox', 'umsatz', 'payments', 'bank-accounts', 'documents', 'open-items', 'journal', 'accounts', 'mwst',
  'periods', 'reports', 'review', 'export', 'contacts', 'items', 'prices', 'files',
];

describe('AREA_ROWS', () => {
  it('names real rows of the tree, every area at least one, no row twice, no core row', () => {
    const named = BOOK_AREAS.flatMap((a) => AREA_ROWS[a]);
    for (const a of BOOK_AREAS) expect(AREA_ROWS[a].length, a).toBeGreaterThan(0);
    for (const row of named) expect(TREE_ROWS, row).toContain(row);
    expect(new Set(named).size).toBe(named.length);
    for (const row of CORE) expect(named, row).not.toContain(row);
    // Every row of the tree is either core or in exactly one area (a parent's children follow the parent).
    const parentsChildren = new Set(
      NAV_TREE.flatMap((g) => g.items.flatMap((n) => (isNavTreeParent(n) && named.includes(n.navId) ? n.children.map((c) => c.navId) : []))),
    );
    for (const row of TREE_ROWS) expect(CORE.includes(row) || named.includes(row) || parentsChildren.has(row), row).toBe(true);
  });

  it('each area hides exactly its rows when off', () => {
    for (const a of BOOK_AREAS) {
      const off = bookHiddenRows(new Set(BOOK_AREAS.filter((x) => x !== a)));
      expect([...off].sort(), a).toEqual([...AREA_ROWS[a]].sort());
    }
    expect([...bookHiddenRows(new Set(BOOK_AREAS))]).toEqual([]);
  });
});

describe('the six Betriebsarten', () => {
  it('Handel shows Kasse, Bestellungen, Lager and FX, and no Projekte, Personal or Anlagen', () => {
    const rows = visible(BETRIEBSART_DEFS.find((b) => b.id === 'handel')!.areas, 'compact');
    expect(rows).toEqual(expect.arrayContaining(['kasse', 'quotes', 'sales-orders', 'dunning', 'bills', 'purchasing', 'goods-receipts', 'lager-group', 'inventory', 'fx']));
    for (const gone of ['projects', 'time', 'personal', 'assets', 'recurring', 'correspondence', 'deals']) expect(rows, gone).not.toContain(gone);
  });

  it('Dienstleistung shows Projekte und Zeit, Serien and Korrespondenz, and no Kasse, Lager or Bestellungen', () => {
    const rows = visible(BETRIEBSART_DEFS.find((b) => b.id === 'dienstleistung')!.areas, 'compact');
    expect(rows).toEqual(expect.arrayContaining(['quotes', 'dunning', 'recurring', 'bills', 'capture-inbox', 'projects', 'time', 'correspondence']));
    for (const gone of ['kasse', 'lager-group', 'purchasing', 'sales-orders', 'personal', 'fx', 'deals']) expect(rows, gone).not.toContain(gone);
  });

  it('every Betriebsart shows the core and exactly its own areas', () => {
    for (const b of BETRIEBSART_DEFS) {
      const rows = visible(b.areas, 'all');
      for (const row of CORE) expect(rows, `${b.id}: ${row}`).toContain(row);
      for (const a of BOOK_AREAS) {
        for (const row of AREA_ROWS[a]) expect(rows.includes(row), `${b.id}: ${a} ${row}`).toBe(b.areas.includes(a));
      }
    }
  });
});

describe('the person layer only hides more (D257)', () => {
  it('neither the scope all nor an empty layout shows an area the book switched off', () => {
    const rows = visible(['kasse'], 'all', []);
    for (const row of [...AREA_ROWS.lager, ...AREA_ROWS.projekte, ...AREA_ROWS.personal]) expect(rows).not.toContain(row);
    expect(rows).toContain('kasse');
  });

  it('a person can still hide a row of an area the book shows, and the compact scope hides the specialist pages', () => {
    const rows = visible(['lager', 'pipeline'], 'compact', ['lager-group']);
    expect(rows).not.toContain('lager-group');
    expect(rows).toContain('deals');
    expect(rows).not.toContain('forecast');
    expect(visible(['lager', 'pipeline'], 'all')).toContain('forecast');
  });

  it('menuHiddenRows is the union of the book and the compact scope', () => {
    const book = new Set(['kasse']);
    expect([...menuHiddenRows(book, 'all')]).toEqual(['kasse']);
    expect([...menuHiddenRows(book, 'compact')].sort()).toEqual(['kasse', ...COMPACT_HIDDEN].sort());
  });
});

describe('bookAreasOf', () => {
  it('answers the registry defaults while no catalog is in, and each stored value over them', () => {
    expect([...bookAreasOf(null)]).toEqual([...DEFAULT_BOOK_AREAS]);
    const catalog = {
      settings: [
        { key: 'areas.kasse', value: false },
        { key: 'areas.lager', value: true },
        { key: 'audit.ask_reason', value: 'never' },
      ],
    } as unknown as Parameters<typeof bookAreasOf>[0];
    const on = bookAreasOf(catalog);
    expect(on.has('kasse')).toBe(false);
    expect(on.has('lager')).toBe(true);
    expect(on.has('offerten')).toBe(true);
    expect(on.has('projekte')).toBe(false);
  });
});

describe('Gebinde in the menu', () => {
  it('is a row of Lager, right after Wiederkehrend', () => {
    expect(visible([])).not.toContain('containers');
    const rows = visible(['serien', 'lager']);
    expect(rows[rows.indexOf('containers') - 1]).toBe('recurring');
  });

  it('`containers.deposits` on keeps the row; off, or no catalog yet, does not', () => {
    const at = (value: string) => ({ settings: [{ key: 'containers.deposits', value }] }) as unknown as Parameters<typeof containersOn>[0];
    expect(containersOn(at('on'))).toBe(true);
    expect(containersOn(at('off'))).toBe(false);
    expect(containersOn(null)).toBe(false);
  });
});
