/**
 * A setting of the book as a live value, and the number an effect depends on to read one again (D311 point 4). Both
 * move on every change `./live-settings` hears.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { isErr } from './client';
import { useOptionalClient } from './client-context';
import { concerns, liveEpoch, onLiveChange, type LiveKind } from './live-settings';

/**
 * A number that moves whenever something of this kind changed: a dependency for an effect that reads it. With a book it
 * moves for that book alone.
 */
export function useSettingsEpoch(kind: LiveKind = 'settings', workspaceId?: string | null): number {
  const subscribe = useCallback(
    (moved: () => void) =>
      onLiveChange((change) => {
        if (concerns(change, kind, workspaceId)) moved();
      }),
    [kind, workspaceId],
  );
  const snapshot = useCallback(() => liveEpoch(kind, workspaceId), [kind, workspaceId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The value in a `settings_get` answer for `key`; undefined for a refusal or any other body. */
export function settingValueOf(body: unknown, key: string): unknown {
  const answer = body as { ok?: unknown; setting?: { key?: unknown; value?: unknown } | null } | null | undefined;
  if (answer === null || typeof answer !== 'object' || answer.ok === false) return undefined;
  const setting = answer.setting;
  if (setting === null || typeof setting !== 'object') return undefined;
  return setting.key === undefined || setting.key === key ? setting.value : undefined;
}

/**
 * One setting of the book, live. Undefined until it is read, and when this person may not read it. While it is read
 * again the value in hand stays, so nothing flashes, and so it does when the engine could not be reached: only its own
 * refusal clears the value.
 */
export function useSetting(workspaceId: string | null, key: string): unknown {
  const client = useOptionalClient();
  const epoch = useSettingsEpoch('settings', workspaceId);
  const [held, setHeld] = useState<{ workspaceId: string | null; key: string; value: unknown }>({ workspaceId: null, key, value: undefined });
  useEffect(() => {
    if (workspaceId === null || client === null) return undefined;
    let live = true;
    const take = (value: unknown): void => {
      // The same value again is no news: the reader does not render for it.
      if (live) setHeld((h) => (Object.is(h.value, value) && (value === undefined || (h.workspaceId === workspaceId && h.key === key)) ? h : { workspaceId, key, value }));
    };
    void client.call('settings_get', { workspaceId, key }).then(
      ({ status, body }) => {
        const lost = status === 0 || status >= 500 || (isErr(body) && body.error === 'transport_error');
        if (!lost) take(settingValueOf(body, key));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, key, epoch]);
  return held.workspaceId === workspaceId && held.key === key ? held.value : undefined;
}
