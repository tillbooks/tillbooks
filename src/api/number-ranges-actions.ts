/**
 * `list_number_ranges`, A10's read of the document number series (US-A10.15, owner 02.12.2026), defined here and
 * spread into `ACTIONS` as one line (the `journalNumberingActions` precedent), so several agents appending to the
 * append-only registry at once collide over a line rather than a block.
 *
 * There is deliberately NO write verb beside it: the start of a series is the setting
 * `documents.number_start.<type>` (`settings_set`, which judges it forward only and audits it), and a number is
 * consumed only inside the issue transaction. A verb that could set, skip or rewind a counter would be a second
 * door to the series.
 *
 * The helpers arrive as a parameter rather than an import, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { listNumberRanges } from '../core/sales/documentNumbering.js';
import type { ActionKind } from './actionKind.js';

export interface NumberRangesActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
}

export function numberRangesActions(h: NumberRangesActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema } = h;
  return [
    ctxAction(
      'list_number_ranges',
      'read',
      'Read the Nummernkreise of this year without writing anything: for invoices (R), quotes (O), orders (A) and credit notes (G) the start number in force (setting documents.number_start.<type>, changed with settings_set), the highest number already used in the series, the number the next issue would take, the smallest start a change may set now (a lower one is refused number_start_below_issued), whether the book follows a migration (then a change needs a reason, reason_required), and a migration hint: the highest source number among this year\'s migrated documents and the start that would continue after it, never applied by itself.',
      ctxSchema(),
      (ctx) => listNumberRanges(ctx),
    ),
  ];
}
