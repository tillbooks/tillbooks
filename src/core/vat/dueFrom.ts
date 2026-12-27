/**
 * `vat.due_from`: the first day from which this workspace's MWST periods are due IN TILL. Empty (the default) leaves the
 * start to the books. A day says what the books cannot: the start of the tax liability (the first method era carries no date), the day
 * from which the return is filed from TILL rather than elsewhere, or a last quarter of the old system that is still to be paid.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { isRealIsoDay } from './dueDate.js';

export const VAT_DUE_FROM_SETTING = 'vat.due_from';

/** The day, or null when none is set. */
export function vatDueFrom(ctx: WorkspaceContext): string | null {
  const v = getSetting<string>(ctx, VAT_DUE_FROM_SETTING);
  return isRealIsoDay(v) ? v : null;
}

/** Does a period ending on `periodEnd` lie wholly before that day? The period the day falls in counts. */
export function endsBeforeVatDueFrom(ctx: WorkspaceContext, periodEnd: string): boolean {
  const from = vatDueFrom(ctx);
  return from !== null && periodEnd < from;
}
