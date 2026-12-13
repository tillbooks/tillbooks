/**
 * D234/D235 THE ONE `needs_tax_code` CHOKEPOINT (D03 US-D03.11, C01 US-C01.6, shared with A12 US-A12.5 and B04
 * US-B04.6): in a VAT-registered workspace a sales line without a VAT code would post with no tax and no code, and
 * the MWST return reads coded lines only (`abrechnung.ts`), so its turnover would be missing from the return without
 * a word (D270 critic F1), so every verb that writes or bills such a line asks here first and
 * refuses with the line's position. Any code satisfies "required", the zero-rated export and the not-taxable
 * codes included (D234's fold choice 3): which code is right is the person's judgement, that one is named is not.
 * A workspace that is not registered keeps today's behaviour; nothing is refused. VAT calculation is never a
 * setting (04 §3), so neither is this guard. A pure read.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { methodOn } from './saldoGenerations.js';
import { bookToday } from '../time/day.js';

/** Whether the workspace is VAT-registered on `day` (registered and a method other than `none`). */
export function vatRegisteredOn(ctx: WorkspaceContext, day: string): boolean {
  const ws = ctx.store.db.prepare('SELECT vat_registered FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { vat_registered: number }
    | undefined;
  return ws?.vat_registered === 1 && methodOn(ctx, day).method !== 'none';
}

/** A line as the guard reads it: the code it will bill with (null or '' is none). */
export interface TaxCodedLine {
  taxCode?: string | null;
}

/**
 * The first line without a VAT code in a registered workspace, as `needs_tax_code` naming its 1-based
 * `position` and its `field`; `null` when every line has one or the workspace is not registered.
 * `context` names the verb's own ids (an order, a quote) so the refusal says what to fix.
 */
export function needsTaxCode(
  ctx: WorkspaceContext,
  lines: readonly TaxCodedLine[],
  context: Record<string, unknown> = {},
  day: string = bookToday(ctx),
): Result | null {
  if (lines.length === 0 || !vatRegisteredOn(ctx, day)) return null;
  const index = lines.findIndex((l) => typeof l.taxCode !== 'string' || l.taxCode.length === 0);
  if (index < 0) return null;
  return err('needs_tax_code', { ...context, position: index + 1, field: `lines[${index}].taxCode` });
}
