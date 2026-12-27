/**
 * start-1: WHAT EACH COMPANY'S MENU SHOWED LAST ON THIS COMPUTER (`till-menu-seen`), so the menu stands at once on the
 * next load (`app/menu-access.ts`). Per company: the rights, the area names and whose they were (`whoami.actor`, the
 * opaque member id, never an address). Nothing of the books.
 *
 * ONE PERSON'S MEMORY. It is forgotten on "Auf allen Geräten abmelden", when the engine answers that nobody is signed in
 * (401), and when another person's answer arrives (`CapabilitiesProvider`).
 */
import { currentRoleView } from './role-view';
import { keepOnlyOf } from './keptStore';

const MEMORY_KEY = 'till-menu-seen';

/** What one company's menu showed last. */
export interface SeenMenu {
  /** Whose menu it was. */
  who?: string;
  rights: readonly string[];
  areas?: readonly string[];
  lockedPages?: 'show';
}

export const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function readMemory(): Record<string, SeenMenu> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(MEMORY_KEY) ?? '{}');
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, SeenMenu>) : {};
  } catch {
    return {};
  }
}

/** What this company's menu showed last on this computer, or null. A malformed entry reads as none. */
export function readSeenMenu(workspaceId: string | null): SeenMenu | null {
  // US-A24.32: a role view neither shows what the person's own menu held nor leaves its own behind.
  if (workspaceId === null || currentRoleView() !== null) return null;
  const seen = readMemory()[workspaceId] as Partial<SeenMenu> | undefined;
  if (seen === undefined || seen === null || !isStrings(seen.rights)) return null;
  return {
    ...(typeof seen.who === 'string' ? { who: seen.who } : {}),
    rights: seen.rights,
    ...(isStrings(seen.areas) ? { areas: seen.areas } : {}),
    ...(seen.lockedPages === 'show' ? { lockedPages: 'show' as const } : {}),
  };
}

export function rememberMenu(workspaceId: string, seen: SeenMenu): void {
  if (currentRoleView() !== null) return;
  try {
    const all = readMemory();
    if (JSON.stringify(all[workspaceId]) === JSON.stringify(seen)) return;
    window.localStorage.setItem(MEMORY_KEY, JSON.stringify({ ...all, [workspaceId]: seen }));
  } catch {
    // Storage can refuse (private browsing, a full quota): the next load shows the quiet state first.
  }
}

/** Signed out: the next person at this computer starts with nothing remembered. */
export function forgetMenus(): void {
  try {
    window.localStorage.removeItem(MEMORY_KEY);
  } catch {
    // As above.
  }
}

/** `who` has answered: what the menus of anyone else showed, in any company, is forgotten. */
export function keepMenusOf(who: string): void {
  // What somebody else had half typed here goes too, whether or not their menu was remembered.
  keepOnlyOf(who);
  const all = readMemory();
  const mine = Object.entries(all).filter(([, seen]) => seen?.who === who);
  if (mine.length === Object.keys(all).length) return;
  if (mine.length === 0) return forgetMenus();
  try {
    window.localStorage.setItem(MEMORY_KEY, JSON.stringify(Object.fromEntries(mine)));
  } catch {
    forgetMenus();
  }
}
