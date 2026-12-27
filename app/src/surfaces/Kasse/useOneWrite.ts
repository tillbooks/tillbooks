/**
 * One write at a time for every act of the Kasse, and one key per act. A second click on the way does nothing (the
 * answer is null). The key belongs to what is sent: the same act sent again after a lost answer is the same act for
 * the engine, never a second sale or count; a changed one is a new act (the rule of `lib/idempotency.ts`, for callers
 * whose act is known only at the click).
 *
 * A key lives only while its act is without an answer AND nothing has moved on since. Any answered act of the same form
 * ends the memory of all of them, and so does `forget`, for a form opened again or a field changed: from then on an equal
 * act is a second one. A form that keeps its entry (`lib/useKeptForm.ts`) sends its own key. One hook per form, so the acts on the rows beside it do not end the form's own.
 */
import { useCallback, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type RestResponse } from '../../lib/client';

export interface OneWrite {
  busy: boolean;
  send: (verb: string, input: Record<string, unknown>) => Promise<RestResponse | null>;
  forget: () => void;
}

export function useOneWrite(): OneWrite {
  const client = useClient();
  const running = useRef(false);
  const open = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const send = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<RestResponse | null> => {
      if (running.current) return null;
      const what = JSON.stringify([verb, input]);
      const key = open.current.get(what) ?? crypto.randomUUID();
      open.current.set(what, key);
      running.current = true;
      setBusy(true);
      try {
        const r = await client.call(verb, { idempotencyKey: key, ...input });
        // No answer, or a broken one: it may have been booked, so the key stays with the act.
        const unanswered = r.status === 0 || r.status >= 500 || (isErr(r.body) && r.body.error === 'transport_error');
        if (!unanswered) open.current.clear();
        return r;
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
    [client],
  );
  const forget = useCallback(() => open.current.clear(), []);
  return { busy, send, forget };
}
