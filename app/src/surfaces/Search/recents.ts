/**
 * G16 palette recents: local to the browser, never a verb, never a table, never synced (design §6c).
 *
 * THE ONE TENANT RULE. The two kinds of recent are not the same kind of secret. A recent VERB
 * (`issue_invoice`) is the product's feature list, identical everywhere, and survives a workspace
 * switch. A recent RECORD ("Rechnung RE-2026-014, Muster AG") is a client's name and document number:
 * for a Treuhänder holding several clients in one Studio it is exactly the material A23's isolation
 * keeps apart. So verbs are stored GLOBALLY and records are stored PER WORKSPACE AND PERSON, and a
 * switch clears the previous tenant's records. `localStorage` has no tenant column, so this rule
 * ships by default when nobody writes it down: it is written down here.
 */

import { parseHit, type SearchHit } from './model';

const MAX = 6;

function read(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Recent verb names, global to the browser profile. */
export function readVerbs(): string[] {
  return read('till.recent.verbs');
}

/** The records of ONE person in ONE workspace. Never read for a different workspace, nor for the next person at this browser. */
export const recordsKey = (workspaceId: string, person: string): string => `till.recent.records.${workspaceId}.${person}`;

/** What is kept of a record: which it is and the title it is asked for again with (`stillThere`). */
export const recordRef = ({ entityKind, entityId, title, route, date }: SearchHit): string => JSON.stringify({ entityKind, entityId, title, route, date });

/** The records opened last, newest first, as they were kept. What cannot be read (an older form of the entry) is left out. */
export function recentHits(key: string): SearchHit[] {
  return read(key).flatMap((ref) => {
    try {
      return parseHit(JSON.parse(ref)) ?? [];
    } catch {
      return [];
    }
  });
}

/** Put `hit` first: a record stands once, under the title it has now. */
export function pushRecord(key: string, hit: SearchHit): void {
  keepRecords(key, [hit, ...recentHits(key).filter((h) => h.entityKind !== hit.entityKind || h.entityId !== hit.entityId)]);
}

export function keepRecords(key: string, hits: readonly SearchHit[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(hits.slice(0, MAX).map(recordRef)));
  } catch {
    /* a private-mode localStorage throw must never take the palette down */
  }
}

/** Push `ref` to the front of a recents list, de-duplicated, capped. `read` supplies the current list. */
export function pushRecent(key: string, currentReader: () => string[], ref: string): void {
  try {
    const next = [ref, ...currentReader().filter((r) => r !== ref)].slice(0, MAX);
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* a private-mode localStorage throw must never take the palette down */
  }
}

/** Drop a workspace's record recents on a switch, everybody's and the older form's, so a client's titles stay with nobody. */
export function clearWorkspaceRecents(workspaceId: string): void {
  try {
    const own = `till.recent.records.${workspaceId}`;
    const keys = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i) ?? '');
    for (const key of keys) if (key === own || key.startsWith(`${own}.`)) window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}
