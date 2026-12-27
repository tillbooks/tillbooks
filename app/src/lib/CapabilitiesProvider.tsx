/**
 * Reads `whoami` once per workspace and publishes it to the tree.
 *
 * Mounted ONCE, around the whole frame (`ServedShellGate`, `app/identity.tsx`), because a capability answer is a
 * property of the session and the workspace rather than of any one screen: the menu, the palette, the
 * identity chip and the surfaces read the one answer, and the Members surface writes the thing it reflects.
 * A second provider inside the frame would keep its own answer, and `refresh()` would not reach the menu.
 *
 * IT RE-READS ON `workspaceId`, AND ON DEMAND. A role change takes effect on the member's NEXT
 * engine call (nothing caches a resolution server-side), so the browser is the only thing that
 * could go stale. `refresh()` is what the Members surface calls after `set_role` or `define_role`,
 * which is what makes "the Define field control unlocks with no re-invite and no re-login" true in
 * the Studio and not only in the engine.
 *
 * A ROLE GIVEN ELSEWHERE arrives without a reload too: the answer is read again when the person comes back
 * to the window, and by `refreshIfStale` when she opens a page on an answer older than half a minute. The
 * same answer keeps the same object, so nothing below re-renders. A re-read that fails keeps the last answer.
 *
 * ANOTHER COMPANY is another answer: until it arrives `whoami` is null and `status` says `loading`, never the
 * last company's rights.
 *
 * A FAILED FIRST READ PUBLISHES `null`, which `can()` reads as "allow" (see `./capabilities`). That is
 * deliberate: this gate is a courtesy that saves an operator a refused click, the engine is the gate
 * that matters, and greying out a working ledger because one read failed would be the more expensive
 * of the two mistakes.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useClient } from './client-context';
import { useWorkspaceId } from '../app/workspace';
import { forgetMenus, keepMenusOf } from './menu-memory';
import { nobodyNamed, personIs } from './person';
import { CapabilitiesContext, type Capabilities, type Whoami } from './capabilities';

/** Focus and visibility fire together, and a click back into the window follows both: one read is enough. */
const FOCUS_MIN_AGE_MS = 2_000;
const STALE_MS = 30_000;

interface Answer {
  workspaceId: string | null;
  whoami: Whoami | null;
  status: 'loading' | 'ready' | 'failed';
}

export function CapabilitiesProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [answer, setAnswer] = useState<Answer>({ workspaceId: null, whoami: null, status: 'loading' });
  const [nonce, setNonce] = useState(0);
  const askedAt = useRef(0);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    askedAt.current = Date.now();
    const settle = (whoami: Whoami | null): void => {
      if (!live) return;
      setAnswer((last) => {
        const same = last.workspaceId === workspaceId;
        if (whoami === null) return same && last.whoami !== null ? last : { workspaceId, whoami: null, status: 'failed' };
        if (same && last.whoami !== null && JSON.stringify(last.whoami) === JSON.stringify(whoami)) return last;
        return { workspaceId, whoami, status: 'ready' };
      });
    };
    // The cast is the ordinary open-overload shape: `whoami` declares no payload type in the
    // engine, so `body` is the open `Result`. It is read, never widened: every field below is one
    // the verb demonstrably sends, and `test/api/conformance.test.mjs` drives the same call.
    client.call('whoami', { workspaceId }).then(
      (response) => {
        const body = response.body.ok ? (response.body as unknown as Whoami) : null;
        // The remembered menu is one person's: signed out, or somebody else at this computer, and it is forgotten.
        if (live && (response.status === 401 || response.signedOut === true)) forgetMenus();
        if (live && typeof body?.actor === 'string') {
          keepMenusOf(body.actor);
          personIs(body.actor);
        } else if (live) nobodyNamed();
        settle(body);
      },
      () => {
        if (live) nobodyNamed();
        settle(null);
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const refreshIfOlder = useCallback(
    (age: number) => {
      if (askedAt.current !== 0 && Date.now() - askedAt.current >= age) refresh();
    },
    [refresh],
  );
  const refreshIfStale = useCallback(() => refreshIfOlder(STALE_MS), [refreshIfOlder]);

  useEffect(() => {
    const back = (): void => {
      if (document.visibilityState !== 'hidden') refreshIfOlder(FOCUS_MIN_AGE_MS);
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [refreshIfOlder]);

  const current = answer.workspaceId === workspaceId;
  const whoami = current ? answer.whoami : null;
  const status = current ? answer.status : 'loading';
  const value = useMemo<Capabilities>(
    () => ({
      whoami,
      // An answer without the list (an older engine, a test double) says nothing about rights: allow, as for null.
      can: (capability: string) => !Array.isArray(whoami?.capabilities) || whoami.capabilities.includes(capability),
      refresh,
      status,
      refreshIfStale,
    }),
    [whoami, status, refresh, refreshIfStale],
  );

  return <CapabilitiesContext.Provider value={value}>{children}</CapabilitiesContext.Provider>;
}
