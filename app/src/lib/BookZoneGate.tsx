/**
 * THE BOOK ZONE GATE (engine-book-day, critic r2 R2-3; the zone seam re-cut, `docs/planning/book-day-studio-zone-recut.md`).
 *
 * Mounted once in the Shell around the routed surface. It keeps no zone of its own and has NO DEFAULT: the zone lives in
 * `./bookDay.ts`, fed only by the engine's stamp on the answers `TillClient.call` returns.
 *
 * 1. IN ITS RENDER it names the active book (`setActiveBook`), before it renders the surface keyed by that book. A
 *    workspace switch therefore unmounts the old surface and mounts the new one in the same render, and the new
 *    surface's `useState(() => bookToday())` is cut in the NEW book's zone (paper critic change 3).
 * 2. It renders the surface only once the active book's zone is STAMPED. Until then it asks `settings_get time.zone`
 *    through `call` and takes the zone from the STAMP of whatever answer comes back, ok or refusal (a member whose role
 *    cannot read settings is refused and still told the zone), never from the payload. While it waits: the shared
 *    `Skeleton`. An answer without a stamp (not seated on the book, a transport fault) or no answer within
 *    `BOOK_ZONE_READ_TIMEOUT_MS`: the house error banner and a retry icon, never the surface and never a Skeleton
 *    forever. A late answer that brings the stamp still opens the surface.
 * 3. When an answer changes the active book's zone, the version it reads through `useSyncExternalStore` moves and it
 *    re-provides the workspace (`WorkspaceEpoch`), so every mounted surface that reads the workspace re-renders. When
 *    the tab becomes visible again it re-reads the zone (change 4).
 * 4. With no book at all (the first-run door, setup, an empty ledger) there is no book day: it renders the surface,
 *    and a surface that asks for a book day anyway shows the no-workspace state instead of crashing (`NoBookBoundary`).
 *
 * Honest bounds (§4 of the paper): the zone is at most one answer old for a book, and a form's default day is as old
 * as the form's mount.
 */
import { Component, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useClient } from './client-context';
import type { TillClient } from './client';
import { BookZoneUnknownError, bookZoneVersion, hasBookZone, setActiveBook, subscribeBookZone } from './bookDay';
import { useWorkspaceId, WorkspaceEpoch } from '../app/workspace';
import { ErrorBanner, NoWorkspaceState, Skeleton } from '../components/states';
import { IconButton } from '../components/IconButton';
import { useT } from '../i18n';

/** How long the first zone read may take before the gate says it cannot open the book. */
export const BOOK_ZONE_READ_TIMEOUT_MS = 10_000;

/**
 * Ask for the book's zone through the one transport. The stamp on the answer (ok or refusal) is stored by `call`
 * itself; this only waits, at most `timeoutMs`. Resolves whether the zone is now known.
 */
async function readBookZone(client: TillClient, workspaceId: string, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([client.call('settings_get', { workspaceId, key: 'time.zone' }).then(() => undefined), timedOut]);
  } catch {
    // A thrown transport is an answer without a stamp.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return hasBookZone(workspaceId);
}

/** With no book: a surface that asks for a book day shows the no-workspace state; any other error is not ours. */
class NoBookBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }
  render() {
    const { error } = this.state;
    if (error instanceof BookZoneUnknownError) return <NoWorkspaceState />;
    // Not a book-day question: hand it on to the route's own error boundary.
    if (error !== null) throw error;
    return this.props.children;
  }
}

/** The book's zone did not arrive: the house error banner and one retry icon (its words on hover). */
function ZoneUnknown({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="book-zone-unknown">
      <ErrorBanner context="read" message={t('states.bookZone.unknown')} />
      <IconButton icon="refresh" name={t('states.bookZone.retry')} context={t('states.bookZone.retryContext')} onClick={onRetry} />
    </div>
  );
}

export function BookZoneGate({ children, readTimeoutMs = BOOK_ZONE_READ_TIMEOUT_MS }: { children: ReactNode; readTimeoutMs?: number }): ReactNode {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  // Change 3: synchronous, in render, before the keyed surface below renders.
  setActiveBook(workspaceId);
  const epoch = useSyncExternalStore(subscribeBookZone, bookZoneVersion, bookZoneVersion);
  // The first read's outcome for one book, and a counter the retry moves.
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (workspaceId === null || hasBookZone(workspaceId)) return undefined;
    let live = true;
    void readBookZone(client, workspaceId, readTimeoutMs).then((known) => {
      if (live && !known) setFailed(workspaceId);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, readTimeoutMs, attempt]);

  useEffect(() => {
    if (workspaceId === null || typeof document === 'undefined') return undefined;
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void readBookZone(client, workspaceId, readTimeoutMs);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [client, workspaceId, readTimeoutMs]);

  if (workspaceId === null) return <NoBookBoundary>{children}</NoBookBoundary>;
  if (!hasBookZone(workspaceId)) {
    if (failed === workspaceId) {
      const retry = (): void => {
        setFailed(null);
        setAttempt((n) => n + 1);
      };
      return <ZoneUnknown onRetry={retry} />;
    }
    return <Skeleton rows={6} height={32} />;
  }
  return (
    <WorkspaceEpoch key={workspaceId} epoch={epoch}>
      {children}
    </WorkspaceEpoch>
  );
}
