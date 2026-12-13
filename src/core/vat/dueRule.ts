/**
 * THE ONE PLACE A WORKSPACE'S MWST DUE RULE IS READ (`vat.due_rule`, critic of 12.12.2026). Every reader with a
 * workspace calls `vatDueDateFor` (or passes `vatDueRuleOf` into a pure resolver), so the rule is read here and
 * computed in `vatStatutoryDueDate` (`./dueDate.ts`), never anywhere else.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { VAT_DUE_RULES, VAT_DUE_RULE_DEFAULT, vatStatutoryDueDate } from './dueDate.js';
import type { VatDueRule } from './dueDate.js';

export const VAT_DUE_RULE_SETTING = 'vat.due_rule';

/** The workspace's rule; an unknown stored value falls back to the default (the earlier, safe date). */
export function vatDueRuleOf(ctx: WorkspaceContext): VatDueRule {
  const v = getSetting<string>(ctx, VAT_DUE_RULE_SETTING);
  return (VAT_DUE_RULES as readonly string[]).includes(v) ? (v as VatDueRule) : VAT_DUE_RULE_DEFAULT;
}

/** The statutory due date of a period ending on `periodEnd`, by this workspace's rule. */
export function vatDueDateFor(ctx: WorkspaceContext, periodEnd: string): string {
  return vatStatutoryDueDate(periodEnd, vatDueRuleOf(ctx));
}
