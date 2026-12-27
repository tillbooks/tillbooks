import { useCallback } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { isErr, type Err } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';

type Body = Record<string, unknown>;

export type Call = (verb: string, input: Body) => Promise<Body | Err>;
/** Asks the engine: a call that answers its body or its refusal, with the workspace already named. What writes is handed out by the desk. */
export function useCall(): Call {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  return useCallback(
    async (verb, input) => {
      if (workspaceId === null) return { ok: false, error: 'no_workspace' };
      const res = await client.call(verb, { workspaceId, ...input });
      return res.body as unknown as Body | Err;
    },
    [client, workspaceId],
  );
}

/** The answer never came: the act may have been booked all the same. Asked again under the same key it is never booked twice. */
export const lost = (body: Body | Err): boolean => refused(body) && body.error === 'transport_error';
export const refused = (body: Body | Err): body is Err => isErr(body as Err);
