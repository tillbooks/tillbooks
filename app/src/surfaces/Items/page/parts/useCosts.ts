import { useCallback, useEffect, useState } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { CAP } from '../../../../lib/capabilities';
import { isErr, type Err } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';

/**
 * May this person see what goods cost? Asked here and not of `useCan`, which says yes while it does not know yet: a purchase
 * price must not stand on the screen for a moment first. `wait` until the engine has answered.
 */
export function useCosts(): { see: 'wait' | 'yes' | 'no'; error: Err | null; reload: () => void } {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [see, setSee] = useState<'wait' | 'yes' | 'no'>('wait');
  const [error, setError] = useState<Err | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    setSee('wait');
    setError(null);
    void client.call('whoami', { workspaceId }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) setError(res.body);
      else setSee(((res.body as { capabilities?: unknown }).capabilities as string[] | undefined)?.includes(CAP.readBooks) === true ? 'yes' : 'no');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, turn]);
  return { see, error, reload: useCallback(() => setTurn((n) => n + 1), []) };
}
