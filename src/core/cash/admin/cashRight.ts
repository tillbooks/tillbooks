/**
 * D243 R06 ka-multi-right: "Eine Kassierin erfasst und zählt die Kasse, ohne sonst buchen zu dürfen."
 *
 * THE PROBLEM. A02's posting path asserts `post` INSIDE the engine (`postEntryUnder` in
 * `../../ledger/postEntry.ts` runs `ctx.capabilities.assert('post')` before anything else), and it does so
 * on purpose: A04's import and A19's opening balance reach `postEntry` through their own verbs, so only the
 * inner check sees them. A cash verb gated at the boundary on `cash.enter` would therefore let a cashier
 * past the door and refuse her one step later with `permission_denied: post`.
 *
 * THE MECHANISM. `withCashRight(ctx, right)` answers a context for the ONE call a cash verb makes into the
 * posting path: on it, the in-engine `post` assert is satisfied by `post` OR by `right`, the cash right the
 * boundary already checked for this verb (`CAPABILITY_FOR_ACTION`). Every other capability is asserted
 * exactly as before, so a cash verb that also issues a document or settles a payment still needs `issue` or
 * `pay`. No wire input can name it: it is a code-level argument from a closed set, the shape
 * `InternalPostScope` has for idempotency scopes. A refusal names the cash right, which is the right the
 * cashier's role is missing.
 *
 * Every cash write that posts goes through here with the same right its A24 gate names (R06 spec §5), so the
 * declared gate and the enforced gate agree (`declared-gate-matches-enforced`).
 */
import type { WorkspaceContext } from '../../context.js';

/** The Kasse's write rights (`../../access/capabilities.ts`). */
export const CASH_RIGHTS = ['cash.enter', 'cash.count', 'cash.close'] as const;
export type CashRight = (typeof CASH_RIGHTS)[number];

export function withCashRight(ctx: WorkspaceContext, right: CashRight): WorkspaceContext {
  const port = ctx.capabilities;
  return {
    ...ctx,
    capabilities: {
      assert: (capability: string) => {
        if (capability !== 'post') return port.assert(capability);
        const general = port.assert('post');
        return general.ok ? general : port.assert(right);
      },
    },
  };
}
