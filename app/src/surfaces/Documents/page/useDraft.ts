/** The open draft as a hook: the store lives as long as the page, reads again on focus and on a slow clock. */
import { useEffect, useMemo, useSyncExternalStore, type FocusEvent } from 'react';

import { useClient } from '../../../lib/client-context';
import { DraftStore, type DraftSnapshot } from './draftStore';

/** How often an open draft is read while its window is in front: another person's change is on screen within this. */
export const CHECK_MS = 6000;

export interface OpenDraft {
  store: DraftStore;
  state: DraftSnapshot;
}

/**
 * What the page draws. While a button of the mouse or a finger is down it stands still: leaving a field stores it, and a
 * reason that appears then must not push the button away between the press and its release.
 */
function drawn(store: DraftStore) {
  let still: DraftSnapshot | null = null;
  const fns = new Set<() => void>();
  const go = () => {
    if (still === null) return;
    still = null;
    for (const fn of [...fns]) fn();
  };
  return {
    get: () => still ?? store.get(),
    subscribe: (fn: () => void) => {
      fns.add(fn);
      const off = store.subscribe(fn);
      return () => {
        fns.delete(fn);
        off();
      };
    },
    watch: () => {
      const down = () => {
        still ??= store.get();
      };
      // The click comes right after the release, and what it does is drawn at once.
      const up = () => void setTimeout(go);
      const ends = ['pointerup', 'mouseup', 'pointercancel', 'dragstart', 'contextmenu', 'blur'] as const;
      window.addEventListener('pointerdown', down, true);
      window.addEventListener('mousedown', down, true);
      for (const e of ends) window.addEventListener(e, up);
      for (const e of ['click', 'keydown'] as const) window.addEventListener(e, go);
      return () => {
        still = null;
        window.removeEventListener('pointerdown', down, true);
        window.removeEventListener('mousedown', down, true);
        for (const e of ends) window.removeEventListener(e, up);
        for (const e of ['click', 'keydown'] as const) window.removeEventListener(e, go);
      };
    },
  };
}

export function useDraft(workspaceId: string, documentId: string | null, kind: string): OpenDraft {
  const client = useClient();
  // The id a new document gets later belongs to the same store, so only the first id counts here.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const store = useMemo(() => new DraftStore(client, workspaceId, documentId, kind), [client, workspaceId]);
  const screen = useMemo(() => drawn(store), [store]);
  const state = useSyncExternalStore(screen.subscribe, screen.get, screen.get);
  useEffect(() => screen.watch(), [screen]);

  useEffect(() => {
    store.reopen();
    void store.load();
    const check = () => {
      if (document.visibilityState !== 'hidden') void store.check();
    };
    const online = () => {
      store.retryNow();
      check();
    };
    const timer = setInterval(check, CHECK_MS);
    window.addEventListener('focus', check);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', check);
    const hold = (e: BeforeUnloadEvent) => {
      if (store.hasOpen()) e.preventDefault();
    };
    window.addEventListener('beforeunload', hold);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('beforeunload', hold);
      store.close();
    };
  }, [store]);

  return { store, state };
}

/** The id of the words below a field that say why it is not stored. */
export const whyId = (key: string): string => `beleg-why-${key.replace(/[^\w-]/g, '-')}`;

/**
 * Another window came to the front: the cursor still stands in this field, so it was not left. (A browser says «blur»
 * for both.)
 */
export const isStillIn = (e: FocusEvent<HTMLElement>): boolean => document.activeElement === e.currentTarget;

/** What a choice stands on: the one that was made and is on its way, else `held`, what the engine holds. */
export const wantedAt = <T,>(draft: OpenDraft, key: string, held: T): T => {
  const e = draft.state.entries[key];
  return e?.when === 'choice' && e.why === null && e.value !== undefined ? (e.value as T) : held;
};

/** What is typed at this place and not stored; null: what the engine holds stands there. */
export const typedAt = (draft: OpenDraft, key: string): string | null => {
  const e = draft.state.entries[key];
  return e === undefined || e.when === 'choice' || !draft.store.isOpen(key) ? null : e.text;
};
