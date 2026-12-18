/**
 * D276 (owner, 16.12.2026, option C «Im Menü unten»): ONE update status for the whole Studio.
 *
 * The notice (`UpdateNotice`, mounted once in the Shell) reads `get_update_status` and publishes the answer here; the
 * menu foot's line, the status dot's ring, the phone's Menü dot and the version dialog read the same answer, so the
 * Studio asks once however many places show it.
 *
 * WHILE TILL RUNS (U5). The notice reads again every `UPDATE_POLL_MS` and whenever the window comes back into view. A
 * read costs nothing on the network: the engine asks npm only when its cache is older than `releases.update_interval`
 * (a day by default), so a version published while the Studio is open shows up within that interval, without a
 * restart. «Jetzt suchen» in the version dialog passes `refresh: true` (a forced check).
 */
import { useSyncExternalStore } from 'react';

export interface UpdateStatusView {
  installed: string;
  channel: 'beta' | 'latest';
  latest: string | null;
  newer: boolean;
  formatChange: boolean | 'unknown';
  releaseNotesUrl: string | null;
  /** Null when this install has no honest update line (TILL.app, a pinned or git runtime). */
  command: string | null;
  installKind?: 'npx' | 'global' | 'other';
  checkedAt: string | null;
  attemptedAt?: string | null;
  lastCheckFailed?: boolean;
  interval?: 'daily' | '6h' | 'weekly';
  setting: 'ask' | 'on' | 'off';
  skipped?: boolean;
}

/** How often the Studio reads the status while it runs (the engine decides whether that reaches npm). */
export const UPDATE_POLL_MS = 15 * 60 * 1000;

export interface UpdateStore {
  status: UpdateStatusView | null;
  /** A read is in flight that the person started (the first-start Ja, «Jetzt suchen»). */
  checking: boolean;
  /** «TILL ist aktuell» after the person's own check, for a few seconds. */
  justChecked: boolean;
  /** Später: the version hidden until the next start (this session only). */
  laterFor: string | null;
  /** The version dialog: closed, its main view, or the notes of the running version. */
  dialog: null | 'main' | 'notes';
  /** The first-start question waits for THIS seat (it may set the key and has not answered yet). */
  asking: boolean;
}

let state: UpdateStore = { status: null, checking: false, justChecked: false, laterFor: null, dialog: null, asking: false };
const listeners = new Set<() => void>();

export function setUpdateStore(patch: Partial<UpdateStore>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useUpdateStore(): UpdateStore {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** Whether a newer version is out and should show in the menu foot, the ring and the phone dot. */
export function shouldShowNewer(s: UpdateStore): boolean {
  const st = s.status;
  return st !== null && st.setting === 'on' && st.newer && st.latest !== null && st.skipped !== true && s.laterFor !== st.latest;
}

export function openVersionDialog(view: 'main' | 'notes' = 'main'): void {
  setUpdateStore({ dialog: view });
}

export function closeVersionDialog(): void {
  setUpdateStore({ dialog: null });
}

/** The reader the notice registers, so the version dialog's «Jetzt suchen» can force a check. */
let reader: ((refresh: boolean) => Promise<void>) | null = null;

export function registerUpdateReader(fn: ((refresh: boolean) => Promise<void>) | null): void {
  reader = fn;
}

/** Read the status again without forcing a check (after a setting changed). */
export function rereadUpdate(): Promise<void> {
  return reader === null ? Promise.resolve() : reader(false);
}

/** «Jetzt suchen»: a forced check, the dialog shows it running and its result. */
export function checkNow(): Promise<void> {
  return reader === null ? Promise.resolve() : reader(true);
}

export function resetUpdateStoreForTests(): void {
  state = { status: null, checking: false, justChecked: false, laterFor: null, dialog: null, asking: false };
  reader = null;
  for (const l of listeners) l();
}

/** "16.12. 09:12" in the book's locale words: day, month, hour and minute, local time. */
export function formatCheckedAt(iso: string | null | undefined, locale: string): string {
  if (iso === null || iso === undefined) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return locale.startsWith('de') ? `${p(d.getDate())}.${p(d.getMonth() + 1)}. ${time}` : `${p(d.getDate())}/${p(d.getMonth() + 1)} ${time}`;
}
