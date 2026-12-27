/**
 * D311 point 4, A SETTING SHOWS ITS EFFECT AT ONCE: the one place in the Studio that hears a setting change.
 *
 * WHAT IS HEARD. `TillClient.call` hands every answer to `noteCall`, so a write is heard wherever it was made: a row
 * in the Einstellungen, a card in Einrichten, a question on a page. No writer has to remember to tell anybody. A
 * change made outside this window is heard by `SettingsLive` (`./SettingsLive.tsx`): another tab over a
 * `BroadcastChannel`, the agent or another device when the window gets the focus and once a minute while it is seen.
 *
 * WHO LISTENS. The shared settings catalog (`./settings-index`), the person's preferences (`./prefs`), and any reader
 * of a single setting through `useSetting` or `useSettingsEpoch` (`./useSetting`). A page that reads a setting for itself once per
 * mount hears nothing: it takes `useSetting`, or puts `useSettingsEpoch('settings', workspaceId)` among its effect's
 * dependencies.
 */
/**
 * What changed: a setting of the book, a preference of the person, or the company itself (its name, its logo, which
 * books there are).
 */
export type LiveKind = 'settings' | 'prefs' | 'company';

/** `here`: written by a call of this window. `elsewhere`: another tab, the agent, another device. */
export type LiveOrigin = 'here' | 'elsewhere';

export interface LiveChange {
  kind: LiveKind;
  /** The book it belongs to; null when the call named none (a new book). */
  workspaceId: string | null;
  origin: LiveOrigin;
  /** What the engine answered to a write of one setting, so the shared catalog shows it before it reads again. */
  setting?: { key: string; value: unknown; overridden: boolean };
  /** The id of the row a change of a setting wrote into `settings_history`. */
  changeId?: string;
}

const KIND_OF_VERB: Readonly<Record<string, LiveKind>> = {
  settings_set: 'settings',
  settings_reset: 'settings',
  prefs_set: 'prefs',
  prefs_reset: 'prefs',
  update_company_profile: 'company',
  create_workspace: 'company',
  bootstrap_workspace: 'company',
  archive_workspace: 'company',
};

const changeListeners = new Set<(change: LiveChange) => void>();
/** How often each kind changed in this window, by the book it belongs to (`useSettingsEpoch`). */
const epochs = new Map<string, number>();
const epochKey = (kind: LiveKind, workspaceId: string | null) => `${kind} ${workspaceId ?? ''}`;
const callListeners = new Set<(action: string, workspaceId: string | null) => void>();

/** Each listener on its own: one that throws is reported, and neither the others nor the call that was answered feel it. */
function tellEach<T extends unknown[]>(listeners: ReadonlySet<(...said: T) => void>, ...said: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(...said);
    } catch (error) {
      console.error(error);
    }
  }
}

/** Tell every listener of this window that something changed. */
export function announceChange(change: LiveChange): void {
  const key = epochKey(change.kind, change.workspaceId);
  epochs.set(key, (epochs.get(key) ?? 0) + 1);
  tellEach(changeListeners, change);
}

/** Whether a change concerns a reader of this book. A change that names no book concerns every one. */
export function concerns(change: LiveChange, kind: LiveKind, workspaceId?: string | null): boolean {
  return change.kind === kind && (workspaceId === undefined || change.workspaceId === null || change.workspaceId === workspaceId);
}

/** How often this kind changed: in one book, or in any when none is named. */
export function liveEpoch(kind: LiveKind, workspaceId?: string | null): number {
  if (workspaceId !== undefined) return (epochs.get(epochKey(kind, null)) ?? 0) + (workspaceId === null ? 0 : (epochs.get(epochKey(kind, workspaceId)) ?? 0));
  return [...epochs].reduce((sum, [key, n]) => (key.startsWith(`${kind} `) ? sum + n : sum), 0);
}

export function onLiveChange(listener: (change: LiveChange) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Every answered call that was not itself a change named above: `SettingsLive` asks after a write what it moved. */
export function onAnsweredCall(listener: (action: string, workspaceId: string | null) => void): () => void {
  callListeners.add(listener);
  return () => callListeners.delete(listener);
}

/** `TillClient.call` hands every answer here. A refusal changed nothing, and neither did a set to the value in force. */
export function noteCall(action: string, input: Record<string, unknown>, body: unknown): void {
  const answer = body as { ok?: unknown; changed?: unknown; key?: unknown; value?: unknown; overridden?: unknown; changeId?: unknown } | null | undefined;
  if (answer === null || typeof answer !== 'object' || answer.ok !== true) return;
  const workspaceId = typeof input['workspaceId'] === 'string' && input['workspaceId'] !== '' ? input['workspaceId'] : null;
  const kind = Object.hasOwn(KIND_OF_VERB, action) ? KIND_OF_VERB[action] : undefined;
  if (kind === undefined) {
    tellEach(callListeners, action, workspaceId);
    return;
  }
  if (answer.changed === false) return;
  const setting =
    kind === 'settings' && typeof answer.key === 'string' && answer.value !== undefined && typeof answer.overridden === 'boolean'
      ? { key: answer.key, value: answer.value, overridden: answer.overridden }
      : undefined;
  announceChange({
    kind,
    workspaceId,
    origin: 'here',
    ...(setting === undefined ? {} : { setting }),
    ...(kind === 'settings' && typeof answer.changeId === 'string' ? { changeId: answer.changeId } : {}),
  });
}
