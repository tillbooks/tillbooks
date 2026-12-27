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
  /** O01 §2d: the publisher's warning about the version that runs, with what its condition says about this company. */
  warning?: WarningView | null;
  /** The warning about `latest`, when the way out is itself warned about. */
  latestWarning?: { version: string } | null;
  /** What became of the warning this person was last shown, and (after an update) what became of its records. */
  aftermath?: { state: 'fixed' | 'no_longer'; version: string; installed: string; repaired?: WarningRepairedView | null } | null;
  warnings?: 'on' | 'off';
  warningsUnaffected?: 'on' | 'off';
  warningsCheckedAt?: string | null;
}

/** Where a record is repaired: a route of the Studio and the words of its button. */
export interface WarningTargetView {
  route: string;
  label: string;
}

/** One record an error touches, in words a person knows (the pick of 26.12.2026). Never a person, never a rule. */
export interface WarningRecordView {
  id: string;
  name: string;
  value: string;
  details: readonly { label: string; value: string }[];
  target: WarningTargetView;
  /** `details`: the pairs as they read after the repair, where they differ. */
  after: { value: string; needsYou: boolean; target: WarningTargetView; details?: readonly { label: string; value: string }[] };
}

export interface WarningAfterView {
  done: string | null;
  open: string | null;
  lead: string;
}

/** How the install of the repair stands (`releases.repair_install`, `src/core/releases/repairInstall.ts`). */
export interface RepairInstallView {
  mode: 'quiet' | 'next_start' | 'off';
  kind: 'able' | 'unable';
  plannedAt: string | null;
  state: 'none' | 'planned' | 'running' | 'done' | 'unavailable';
}

export interface WarningRepairedView {
  sentence: string;
  security: boolean;
  records: readonly WarningRecordView[] | null;
  after: WarningAfterView | null;
  withheld?: string | null;
}

export interface WarningView {
  version: string;
  id: string;
  text: string;
  /** What is wrong, in one sentence (the warning's text). */
  sentence?: string;
  level?: 'amber' | 'red';
  /** True for a security hole. */
  security?: boolean;
  check?: string | null;
  affected?: 'yes' | 'no' | 'unknown';
  count?: number | null;
  /** The records it touches; empty where the condition names none; null for a person who may not read them. */
  records?: readonly WarningRecordView[] | null;
  /** «2 MWST-Abrechnungen betroffen», and the sum that goes with it. */
  hit?: string | null;
  sum?: string | null;
  /** The check's sentence about this company for the agent sheet («Bei dir sind 2 Abrechnungen betroffen, ...»). */
  told?: string | null;
  /** What the repair does to the records, or what to leave until it is out. */
  todo?: string | null;
  after?: WarningAfterView | null;
  /** The version that repairs it, or null while none is out. */
  repair?: string | null;
  install?: RepairInstallView;
  /** The right that would show the records, when this person lacks it. */
  withheld?: string | null;
  read?: boolean;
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
  /** What a click on the warning opened: the panel under the line, the agent sheet beside the page, or nothing. */
  warningOpen: null | 'under' | 'agent';
}

const CLOSED: UpdateStore = { status: null, checking: false, justChecked: false, laterFor: null, dialog: null, asking: false, warningOpen: null };
let state: UpdateStore = CLOSED;
const listeners = new Set<() => void>();

/**
 * While the repair installs, the line keeps the moment it was planned for («heute um 12:30»). An answer that reads
 * `running` without that moment gets it from the answer before, as long as it is about the same repair.
 */
function keepPlannedAt(next: UpdateStatusView | null, before: UpdateStatusView | null): UpdateStatusView | null {
  const [now, was] = [next?.warning ?? null, before?.warning ?? null];
  if (next === null || now === null || was === null) return next;
  const [install, planned] = [now.install, was.install?.plannedAt ?? null];
  if (install === undefined || install.state !== 'running' || install.plannedAt !== null || planned === null) return next;
  if (now.id !== was.id || (now.repair ?? null) !== (was.repair ?? null)) return next;
  return { ...next, warning: { ...now, install: { ...install, plannedAt: planned } } };
}

export function setUpdateStore(patch: Partial<UpdateStore>): void {
  state = { ...state, ...patch, ...(patch.status === undefined ? {} : { status: keepPlannedAt(patch.status, state.status) }) };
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

/** Open or close what stands behind the warning (the panel under the line, or the agent sheet). */
export function setWarningOpen(open: UpdateStore['warningOpen']): void {
  setUpdateStore({ warningOpen: open });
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
  state = CLOSED;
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
