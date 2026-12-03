/**
 * Every page of the compact menu wears its own glyph (menu icons, owner pick B, 22.11.2026).
 *
 * Since D222 the folded menu and the folded Favoriten row show icons with no words beside them, so two
 * pages sharing a glyph (Zahlungen, Umsatz and Kreditorenzahlungen were one banknote; Pendenzen and
 * Mahnwesen one bell) or a page wearing its group's glyph (Bankkonten the bank front beside the Bank
 * group) could only be told apart by hovering. This holds the default compact menu (`nav.menu_scope =
 * compact`) to one glyph per destination, and every headed group to a glyph of its own.
 */
import { describe, it, expect } from 'vitest';

import { DEFAULT_BOOK_AREAS } from '../../../src/core/settings/bookAreas.js';
import {
  GROUP_ICON,
  GROUP_KEY_PREFIX,
  NAV_TREE,
  SURFACE_CATALOG,
  bookHiddenRows,
  isNavTreeParent,
  menuHiddenRows,
  type NavIconName,
} from './nav';

/** D257: the default menu is a book on its default areas, under the person's compact scope. */
const COMPACT_HIDDEN = menuHiddenRows(bookHiddenRows(new Set(DEFAULT_BOOK_AREAS)), 'compact');

/**
 * The one page allowed its group's glyph, by the owner's word: Buchhaltung and its Journal wear the same
 * open book (menu icons, pick B, 22.11.2026: "Journal: same book"). Group navId -> page navId.
 */
const OWNER_SHARED: Readonly<Record<string, string>> = { accounting: 'journal' };

const iconOf = (navId: string): NavIconName => {
  const surface = SURFACE_CATALOG.find((s) => s.navId === navId);
  if (surface === undefined) throw new Error(`no catalog surface for ${navId}`);
  return surface.icon;
};

/** The compact menu's pages, each with the headed group it sits under (null: the headerless top block). */
function compactPages(): { navId: string; group: string | null }[] {
  const out: { navId: string; group: string | null }[] = [];
  for (const group of NAV_TREE) {
    if (COMPACT_HIDDEN.has(GROUP_KEY_PREFIX + group.navId)) continue;
    const headed = group.labelKey === null ? null : group.navId;
    for (const node of group.items) {
      if (COMPACT_HIDDEN.has(node.navId)) continue;
      if (isNavTreeParent(node)) {
        for (const child of node.children) if (!COMPACT_HIDDEN.has(child.navId)) out.push({ navId: child.navId, group: headed });
      } else {
        out.push({ navId: node.navId, group: headed });
      }
    }
  }
  return out;
}

/** The headed groups the compact menu shows. */
const compactGroups = (): string[] => {
  const shown = new Set(compactPages().map((p) => p.group));
  return NAV_TREE.filter((g) => g.labelKey !== null && !COMPACT_HIDDEN.has(GROUP_KEY_PREFIX + g.navId) && shown.has(g.navId)).map((g) => g.navId);
};

describe('menu icons: one glyph per compact-menu destination', () => {
  it('reads the real compact menu (not an empty or shrunken list)', () => {
    expect(compactPages().length).toBeGreaterThanOrEqual(20);
    expect(compactGroups()).toEqual(['bank', 'sales', 'purchasing', 'accounting', 'master-data']);
  });

  it('gives no two compact-menu pages the same glyph', () => {
    const byIcon = new Map<NavIconName, string[]>();
    for (const { navId } of compactPages()) byIcon.set(iconOf(navId), [...(byIcon.get(iconOf(navId)) ?? []), navId]);
    const shared = [...byIcon].filter(([, ids]) => ids.length > 1).map(([icon, ids]) => `${icon}: ${ids.join(', ')}`);
    expect(shared).toEqual([]);
  });

  it('never lets a page wear its own group\'s glyph', () => {
    const clashes = compactPages()
      .filter((p) => p.group !== null && OWNER_SHARED[p.group] !== p.navId && GROUP_ICON[p.group] === iconOf(p.navId))
      .map((p) => `${p.navId} wears the ${p.group} group's ${iconOf(p.navId)}`);
    expect(clashes).toEqual([]);
  });

  it('gives every group a glyph of its own, shared with no other group and no compact-menu page', () => {
    const groups = compactGroups();
    for (const id of groups) expect(GROUP_ICON[id], `${id} has no group glyph`).toBeDefined();
    const groupIcons = groups.map((id) => GROUP_ICON[id]);
    expect(new Set(groupIcons).size).toBe(groupIcons.length);
    const clashes = groups.flatMap((id) =>
      compactPages()
        .filter((p) => OWNER_SHARED[id] !== p.navId && iconOf(p.navId) === GROUP_ICON[id])
        .map((p) => `${id} shares ${GROUP_ICON[id]} with ${p.navId}`),
    );
    expect(clashes).toEqual([]);
  });

  it('keeps the owner\'s one shared glyph: Buchhaltung and Journal wear the same book', () => {
    expect(GROUP_ICON.accounting).toBe(iconOf('journal'));
  });
});
