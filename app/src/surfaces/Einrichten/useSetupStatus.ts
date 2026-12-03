/**
 * One read of `setup_status` for the page and for the two small readers outside it (the menu row and the
 * Übersicht row). It re-reads when the page announces a change (`SETUP_CHANGED_EVENT`), so the counts move
 * together. A failed read leaves `status` null and carries the refusal; nothing is guessed.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { SETUP_CHANGED_EVENT, type SetupStatusView } from './model';

export interface SetupStatusRead {
  readonly status: SetupStatusView | null;
  readonly error: Err | null;
  readonly loading: boolean;
  readonly reload: () => void;
}

export function useSetupStatus(workspaceId: string | null, show: 'needed' | 'all' = 'needed'): SetupStatusRead {
  const client = useClient();
  const [status, setStatus] = useState<SetupStatusView | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    window.addEventListener(SETUP_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SETUP_CHANGED_EVENT, onChange);
  }, []);

  useEffect(() => {
    if (workspaceId === null || workspaceId === '') {
      setStatus(null);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    void client
      .call('setup_status', { workspaceId, show })
      .then((resp) => {
        if (!live) return;
        setLoading(false);
        const body = resp?.body;
        if (body === undefined || body === null || isErr(body)) {
          setError(body !== undefined && body !== null ? body : null);
          setStatus(null);
          return;
        }
        setError(null);
        setStatus(body as unknown as SetupStatusView);
      })
      .catch(() => {
        // A transport that throws (offline, a test double without this verb) leaves the read empty, never a crash.
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [client, workspaceId, show, tick]);

  return { status, error, loading, reload };
}
