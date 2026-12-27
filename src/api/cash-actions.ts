/**
 * D243, cluster R (Kasse): the register verbs, defined here and spread into `ACTIONS` as ONE line, beside the
 * four slice modules (`cash-book-actions.ts`, `cash-count-actions.ts`, `cash-takings-actions.ts`,
 * `pos-actions.ts`), so the parallel slice builds each append to their own file.
 */
import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';

export interface CashActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
  INT: { readonly type: 'integer' };
}

import { ok } from '../core/result.js';
import { bookCurrency, listRegisters } from '../core/cash/index.js';

export function cashActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, BOOL } = h;
  return [
    ctxAction(
      'list_cash_registers',
      'read',
      "List the Kassen (cash registers) of this workspace: each with id, name, kind (till or safe), currency, its ledger account (ledgerAccountId, ledgerAccountNumber, ledgerAccountName), costCenterId, floatMinor and isDefault. Every book has one Kasse on 1000 without setup: until one is stored it is answered with id 'default' and implicit:true. includeArchived lists archived Kassen too. baseCurrency is the currency of the book, in which takings and counter sales are answered on every Kasse. Reads only.",
      ctxSchema({ includeArchived: BOOL }),
      (ctx, input) => ok({ registers: listRegisters(ctx, { includeArchived: input['includeArchived'] === true }), baseCurrency: bookCurrency(ctx) }),
    ),
  ];
}
