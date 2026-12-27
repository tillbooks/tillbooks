import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';

/** Carries a refusal out of the write's transaction: nothing is written, and the key stays free. */
class Refused extends Error {
  constructor(readonly refusal: Result) {
    super('vat_write_refused');
  }
}

/** Judge and write in ONE transaction, so no other process files the period between the look and the row. */
export function judgedWrite(ctx: WorkspaceContext, key: string, verb: string, act: () => Result): Result {
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const r = act();
      if (!r.ok) throw new Refused(r);
      return r;
    });
  } catch (e) {
    if (e instanceof Refused) return e.refusal;
    throw e;
  }
}
