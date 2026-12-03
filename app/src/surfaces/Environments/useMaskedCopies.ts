/**
 * D258 (owner, 30.11.2026): whether this workspace offers the MASKED copy levels (pseudonymize,
 * structure_synthetic). The workspace setting `environments.masked_copies` is `off` by default for the
 * beta, because the masking still leaks real data until the D253 rebuild; the engine refuses a masked
 * copy then (`masked_copy_unavailable`), so the Studio does not offer one. False while unread or
 * unreadable: a surface that has not heard back offers the raw copy only, never a level the engine
 * would refuse.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';

export const MASKED_COPIES_SETTING = 'environments.masked_copies';

/** True only when the stored value reads `on`. */
export function maskedCopiesOf(body: unknown): boolean {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  const value = setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
  return value === 'on';
}

export function useMaskedCopies(): boolean {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [state, setState] = useState<{ workspaceId: string | null; on: boolean }>({ workspaceId: null, on: false });
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: MASKED_COPIES_SETTING }).then(
      ({ body }) => {
        if (live) setState({ workspaceId, on: !isErr(body) && maskedCopiesOf(body) });
      },
      () => {
        if (live) setState({ workspaceId, on: false });
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return state.workspaceId === workspaceId && state.on;
}
