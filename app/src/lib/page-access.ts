/**
 * Which rights open which page: the Studio's reader of the engine's page table (`src/core/access/pageReads.ts`),
 * projected into `page-access.generated.json` from the capability registry. No right is named here.
 */
import { useContext, useRef } from 'react';

import source from './page-access.generated.json';
import { useCapabilities } from './capabilities';
import { PageGateContext } from './page-gate';

type Ways = readonly (readonly string[])[] | null;

/** Page, then its tabs that stand under different rights, in the page's order. */
const TABS = source.tabs as unknown as Readonly<Record<string, readonly (readonly [string, Ways])[]>>;

/** The pages that open on the first tab the person may read. */
export const PAGES_WITH_LANDING: ReadonlySet<string> = new Set(Object.keys(TABS).map((page) => page.split('.')[0]!));

/** Null: open to everyone. Else the ways in, each the rights it needs together. */
const PAGES = source.pages as Readonly<Record<string, Ways>>;

/** Every page some right opens (all but the pages open to everyone). */
export const GATED_PAGES: ReadonlySet<string> = new Set(Object.keys(PAGES).filter((navId) => PAGES[navId] !== null));

/** Whether a person holding `rights` can open the page. A page the table does not name is not held back here. */
export function pageOpensWith(navId: string, rights: ReadonlySet<string>): boolean {
  const ways = PAGES[navId];
  return ways === null || ways === undefined || ways.some((needs) => needs.every((right) => rights.has(right)));
}

/** The pages these rights do not open. */
export function lockedPagesOf(rights: readonly string[]): Set<string> {
  const held = new Set(rights);
  return new Set([...GATED_PAGES].filter((navId) => !pageOpensWith(navId, held)));
}

const opensWith = (ways: Ways, can: (right: string) => boolean): boolean => ways === null || ways.some((needs) => needs.every((right) => can(right)));

/**
 * No way into the page is open to this person, by her known rights. For the one page whose first read answers everyone
 * and whose parts are all refused (Insights): every other page learns it from the engine's refusal.
 */
export function usePageLocked(navId: string): boolean {
  const { can } = useCapabilities();
  return !opensWith(PAGES[navId] ?? null, can);
}

/**
 * The tab a page opens on: the one the person chose (an address, a click), else the first of `tabs` she may read. With
 * every right that is the first tab, and so it is while her rights are not known yet; when none opens, the first tab
 * stays and shows its padlock. `tabs` are the tabs on show, in order; one the table does not name counts as readable.
 *
 * Once open the tab stays: a right given while she works on it moves nobody to an earlier tab. A page read again after a
 * right was given (`PageGate`) opens on the tab she had chosen.
 */
export function useLandingTab<T extends string>(page: string, tabs: readonly T[], chosen: T | null): T {
  const { can, status } = useCapabilities();
  const gate = useContext(PageGateContext);
  const landed = useRef<T | null>(null);
  if (chosen !== null) {
    gate?.choose(page, chosen);
    return chosen;
  }
  const before = gate?.chosenBefore(page);
  const kept = tabs.find((tab) => tab === before);
  if (kept !== undefined) return kept;
  const ways = new Map<string, Ways>(TABS[page] ?? []);
  const opens = (tab: T): boolean => opensWith(ways.get(tab) ?? null, can);
  const stays = landed.current;
  if (stays !== null && tabs.includes(stays) && opens(stays)) return stays;
  const first = tabs.find(opens) ?? null;
  // Rights that are not known yet decide nothing for later.
  if (status === undefined || status === 'ready') landed.current = first;
  return first ?? tabs[0]!;
}
