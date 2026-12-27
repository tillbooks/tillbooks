/**
 * D311 point 4, THE CHANGES MADE OUTSIDE THIS WINDOW. Mounted once at the root, it renders nothing.
 *
 * - ANOTHER TAB of this browser: every change written here goes out on a `BroadcastChannel`, and one that comes in is
 *   announced to this window's readers (`./live-settings`), so a theme, a menu area or a company name moves in both.
 * - THE AGENT, ANOTHER DEVICE: nothing pushes to the Studio, so it looks: when the window gets the focus or is shown
 *   again, and once a minute while it is seen (the beat the menu's counts already have).
 * - A WRITE THAT MAY CARRY A SETTING (an approved Vorschlag, a configuration package): it looks right after it.
 *
 * LOOKING IS CHEAP. `settings_list` is close to a megabyte, so it is never polled: the newest row of `settings_history`
 * says whether a setting changed since, and only then is the catalog read again. That history holds settings of the book
 * alone, neither a preference nor the company's name, and their own reads are heavy (`prefs_list` is 150 KB): they are
 * asked for when the window comes back, when the minute found a change, and every ten minutes. A person who may not read
 * the settings is refused once and not asked again for that book.
 */
import { useEffect, useRef } from 'react';

import { useClient } from './client-context';
import { verbMetaFor } from './command-source';
import { announceChange, onAnsweredCall, onLiveChange, type LiveChange, type LiveKind } from './live-settings';
import { usePrefsStore } from './prefs';
import { useWorkspaceId } from '../app/workspace';
import { ATTENTION_CHANGED_EVENT, ATTENTION_REFRESH_MS } from '../surfaces/Attention/attentionSummary';

export const SETTINGS_CHANNEL = 'till-settings';

/** How long after the last write the look waits, so ten approvals in a row ask once. */
const AFTER_WRITE_MS = 200;

/** How long a window that only stands there goes without reading the preferences and the companies. */
const WIDE_LOOK_MS = 10 * 60_000;

/** Two events closer together than this are one return to the window. */
const SAME_MOMENT_MS = 250;

const KINDS: readonly LiveKind[] = ['settings', 'prefs', 'company'];

function isSetting(value: unknown): value is NonNullable<LiveChange['setting']> {
  const s = value as { key?: unknown; value?: unknown; overridden?: unknown } | null | undefined;
  return s !== null && typeof s === 'object' && typeof s.key === 'string' && s.value !== undefined && typeof s.overridden === 'boolean';
}

/** A message of another tab, or null for anything else on the channel. */
function changeOf(data: unknown): LiveChange | null {
  const d = data as { kind?: unknown; workspaceId?: unknown; changeId?: unknown; setting?: unknown } | null | undefined;
  const kind = KINDS.find((k) => k === d?.kind);
  if (kind === undefined) return null;
  return {
    kind,
    workspaceId: typeof d?.workspaceId === 'string' ? d.workspaceId : null,
    origin: 'elsewhere',
    ...(typeof d?.changeId === 'string' ? { changeId: d.changeId } : {}),
    ...(isSetting(d?.setting) ? { setting: d.setting } : {}),
  };
}

/** The id of the newest change of a setting: null when there is none yet, undefined when it cannot be read. */
function newestChange(body: unknown): string | null | undefined {
  const answer = body as { ok?: unknown; changes?: unknown } | null | undefined;
  if (answer === null || typeof answer !== 'object' || answer.ok !== true || !Array.isArray(answer.changes)) return undefined;
  const id = (answer.changes[0] as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : null;
}

export function SettingsLive(): null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const prefs = usePrefsStore();
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  useEffect(() => {
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(SETTINGS_CHANNEL);
    const tellTabs = ({ origin: _here, ...said }: LiveChange): void => channel?.postMessage(said);
    let open = true;
    let refused = false;
    // Undefined until the first answer: what was there before this window looked is no change.
    let seen: string | null | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let approved = false;
    let lookedAround = 0;
    /** Changes of a setting of this book heard so far: a look that began before the last one is out of date. */
    let heard = 0;
    let wideAt = Date.now();

    /** Did a setting change since the last look? `mine`: after a write of this window, so the other tabs hear it too. */
    const look = async (mine: boolean): Promise<boolean> => {
      if (refused || workspaceId === null) return false;
      const began = heard;
      const { body } = await client.call('settings_history', { workspaceId, limit: 1 });
      if (!open || began !== heard) return false;
      const newest = newestChange(body);
      if (newest === undefined) {
        refused = (body as { error?: unknown }).error === 'permission_denied';
        return false;
      }
      const moved = seen !== undefined && newest !== null && newest !== seen;
      seen = newest;
      if (!moved) return false;
      const change: LiveChange = { kind: 'settings', workspaceId, origin: 'elsewhere', changeId: newest };
      announceChange(change);
      if (mine) tellTabs(change);
      return true;
    };
    const outside = (kind: LiveKind, mine: boolean): void => {
      const change: LiveChange = { kind, workspaceId, origin: 'elsewhere' };
      announceChange(change);
      if (mine) tellTabs(change);
    };
    const wideLook = (): void => {
      wideAt = Date.now();
      outside('prefs', false);
      outside('company', false);
    };
    const lookAround = (): void => {
      // The focus and the visibility of a window change together: one look for both.
      if (workspaceId === null || document.visibilityState === 'hidden' || Date.now() - lookedAround < SAME_MOMENT_MS) return;
      lookedAround = Date.now();
      void look(false);
      wideLook();
    };
    const onBeat = (): void => {
      if (workspaceId === null || document.visibilityState === 'hidden') return;
      if (Date.now() - wideAt >= WIDE_LOOK_MS) return lookAround();
      void look(false).then((moved) => {
        if (moved && open) wideLook();
      });
    };

    if (channel !== null) {
      channel.onmessage = (event: MessageEvent) => {
        const change = changeOf(event.data);
        if (change !== null) announceChange(change);
      };
    }
    const stopChanges = onLiveChange((change) => {
      if (change.origin === 'here') tellTabs(change);
      else if (change.kind === 'prefs') void prefsRef.current?.load();
      if (change.kind !== 'settings') return;
      if (change.workspaceId === workspaceId) {
        heard += 1;
        if (change.changeId !== undefined) seen = change.changeId;
      }
      // A setting can decide what waits (a threshold, a due window): the counts are asked again with it.
      window.dispatchEvent(new Event(ATTENTION_CHANGED_EVENT));
    });
    const stopCalls = onAnsweredCall((action) => {
      if (verbMetaFor(action)?.kind !== 'write') return;
      // An approved Vorschlag can carry a preference of the person or the company's own data as well.
      approved ||= action.startsWith('approve_drafted_action');
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void look(true);
        if (!approved) return;
        approved = false;
        outside('prefs', true);
        outside('company', true);
      }, AFTER_WRITE_MS);
    });
    void look(false);
    const beat = window.setInterval(onBeat, ATTENTION_REFRESH_MS);
    window.addEventListener('focus', lookAround);
    document.addEventListener('visibilitychange', lookAround);
    return () => {
      open = false;
      if (timer !== null) clearTimeout(timer);
      stopChanges();
      stopCalls();
      channel?.close();
      window.clearInterval(beat);
      window.removeEventListener('focus', lookAround);
      document.removeEventListener('visibilitychange', lookAround);
    };
  }, [client, workspaceId]);

  return null;
}
