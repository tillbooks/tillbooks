/**
 * The "nicht mehr anzeigen" preference for the post-confirmation dialog (P9, D38).
 *
 * WHAT THIS IS ALLOWED TO DECIDE: whether a human sees a dialog before a payment posts.
 * WHAT THIS IS NOT ALLOWED TO DECIDE: anything on the wire. It cannot reach `intent.ts`, does not
 * import it, and is not imported by it. The intent token is attached by the request builders with
 * no parameter for it, so no value stored here can produce a post without one.
 *
 * WHERE IT LIVES (D213, R19). It is the per-person preference `payments.confirm_post` now, per workspace,
 * so it follows the person to another device and an agent can read it. D38's point survives the move: the
 * preference is presentational and can never change the CONTRACT, because the intent token is attached by
 * the request builders with no parameter for it. The browser copy under `till-payment-confirm:<ws>` (the
 * old home, `shouldConfirmPost` and `setConfirmPostSuppressed` below) is imported into the engine once and
 * then cleared, and outside a `PrefsProvider` (tests, a Studio that cannot reach its engine) it is still
 * what the hook starts from. It is not in `AGENT_MAY_SET_PREFS`: an agent cannot switch the dialog off.
 *
 * KEYED PER WORKSPACE. One person can keep three sets of books: a bookkeeper who has decided they no
 * longer need the dialog on their own test workspace has not decided that for a client's live
 * ledger. The key is `till-payment-confirm:<workspaceId>`, so the answer never leaks across tenants.
 *
 * NEVER THROWS. `localStorage` can throw outright (Safari private browsing, a hardened profile), and
 * a Studio that cannot remember a preference must still post payments. A failure to read is "the
 * preference is not set", which fails SAFE: the dialog is shown.
 */

import { useCallback, useEffect } from 'react';

import { importLegacyPref, usePref, usePrefsStore } from '../../lib/prefs';

/** D213 (R19): the preference that holds the answer (`src/core/customization/prefDefs/payments.ts`). */
export const CONFIRM_POST_PREF = 'payments.confirm_post';

/** The legacy `localStorage` key prefix (before D213). Sibling of `till-theme` and `till-workspace`. */
export const CONFIRM_PREFERENCE_PREFIX = 'till-payment-confirm';

/** The stored value meaning "this operator asked not to see the dialog again". */
const SUPPRESSED = 'suppressed';

function keyFor(workspaceId: string): string {
  return `${CONFIRM_PREFERENCE_PREFIX}:${workspaceId}`;
}

/**
 * Should the confirmation dialog be shown before posting in this workspace?
 *
 * Defaults to `true`, and every failure path also returns `true`. Showing a dialog one extra time
 * is a small annoyance; skipping one because storage threw is a payment posted without the person
 * being asked, so the two outcomes are not weighed equally.
 */
export function shouldConfirmPost(workspaceId: string | null): boolean {
  if (workspaceId === null) return true;
  try {
    return window.localStorage.getItem(keyFor(workspaceId)) !== SUPPRESSED;
  } catch {
    return true;
  }
}

/** Record (or clear) this operator's choice for one workspace. Never throws. */
export function setConfirmPostSuppressed(workspaceId: string | null, suppressed: boolean): void {
  if (workspaceId === null) return;
  try {
    if (suppressed) window.localStorage.setItem(keyFor(workspaceId), SUPPRESSED);
    else window.localStorage.removeItem(keyFor(workspaceId));
  } catch {
    // A Studio that cannot persist the choice still posts payments; it just keeps asking.
  }
}

/**
 * D213 (R19): the answer for one workspace, from the preference, with the old browser copy imported once.
 * `confirm` is true unless the person said not to ask again; every failure path keeps it true (the engine
 * default is true, and a refused write rolls back to the value in force).
 */
export function useConfirmPost(workspaceId: string | null): { confirm: boolean; suppress: () => void } {
  const [confirm, setConfirm] = usePref<boolean>(CONFIRM_POST_PREF, { initial: shouldConfirmPost(workspaceId) });
  // Without the Studio's store (no engine to reach), the browser copy keeps the answer for the next mount.
  const detached = usePrefsStore() === null;
  useEffect(() => {
    if (workspaceId === null) return;
    void importLegacyPref<boolean>(CONFIRM_POST_PREF, keyFor(workspaceId), (raw) => (raw === SUPPRESSED ? false : undefined));
  }, [workspaceId]);
  const suppress = useCallback(() => {
    void setConfirm(false);
    if (detached) setConfirmPostSuppressed(workspaceId, true);
  }, [setConfirm, detached, workspaceId]);
  return { confirm: workspaceId === null ? true : confirm !== false, suppress };
}
