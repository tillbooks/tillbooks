/**
 * D344 part 2: one act on an agreement or an amount held back, as ONE write transaction. `act` reads everything it decides
 * from itself, so it reads it under the write lock: a payment, an agreement or an ended record another process wrote
 * before the lock is seen. A refusal it returns rolls the transaction back and is never remembered under the key.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';

class Refused extends Error {
  constructor(readonly result: Result) {
    super('receivable_case_refused');
  }
}

export function writeCase(ctx: WorkspaceContext, key: string, verb: string, act: () => Result): Result {
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const result = act();
      if (!result.ok) throw new Refused(result);
      return result;
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}
