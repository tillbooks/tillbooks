/**
 * D255 item 1: THE PORT through which the content pin (`./vorschlagPin.ts`) reads what `issue_dunning_run` fills an
 * item with, so a send drafted with its issue digests those columns as intent.
 *
 * The pin must not import the run engine (`../dunning/run.ts`) or the reminder renderer (`../dunning/pdf.ts`)
 * statically: they pull the whole dunning, ledger and sales graph under the pin, which the drafted-action queue (and
 * with it much of the core) imports, and the module cycle that makes breaks the evaluation order of unrelated modules
 * (measured: `generate-tools-json` failed with a TDZ in `sales/contactMerge.ts`). So the run engine provides these
 * functions here when it loads, and the pin reads them. A leaf: it imports types only.
 *
 * Fail closed: until the engine has provided them (a process that never loaded the dunning engine), the pin digests the
 * columns as stored, so an approval can only ask again, never pass a letter unseen.
 */

import type { WorkspaceContext } from '../context.js';

/** The functions of the issue the pin recomputes an item's frozen columns with. */
export interface DunningIssueFills {
  /** `partySnapshotNow` (`../dunning/run.ts`): the party snapshot the issue freezes for a debtor, now. */
  readonly partySnapshotNow: (ctx: WorkspaceContext, debtorId: string) => { readonly creditorIban: string | null } | null;
  /** `reminderAccountAtIssue` (`../dunning/pdf.ts`): the D251 account the issue freezes on an item. */
  readonly reminderAccountAtIssue: (
    ctx: WorkspaceContext,
    item: { documentId: string; currency: string; number: string | null },
    profileIban: string | null,
    runDate: string,
  ) => string | null;
  /** US-A15.20, `leftOutAtIssue` (`../dunning/reads.ts`): the invoices an issue under `skip` would leave out, now. */
  readonly leftOutAtIssue: (ctx: WorkspaceContext, runId: string) => string[];
  /** US-A15.34, `risenAtIssue` (`../dunning/reads.ts`): the lines an issue would ask more for than proposed, now. */
  readonly risenAtIssue: (ctx: WorkspaceContext, runId: string) => ReadonlyMap<string, { overdueMinor: number; principalMinor: number }>;
  /** US-A15.20, `runNetCreditsOf` (`../dunning/credit.ts`): the value that holds for this run. */
  readonly netCreditsOf: (ctx: WorkspaceContext, runId: string) => string;
}

let provided: DunningIssueFills | undefined;

/** Called once by the run engine as it loads. */
export function provideDunningIssueFills(fills: DunningIssueFills): void {
  provided = fills;
}

/** The functions, or undefined before the run engine loaded (the pin then digests as stored). */
export function dunningIssueFills(): DunningIssueFills | undefined {
  return provided;
}
