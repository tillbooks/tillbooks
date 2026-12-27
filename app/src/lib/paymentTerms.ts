/**
 * How the Studio counts and says a Zahlungsfrist (A00 §12): the days, and the rule that counts them. The date
 * arithmetic IS the engine's own leaf (`src/core/setup/paymentTermsRule.ts`), so the two cannot drift, and every
 * surface that names terms says them through `termsWords`.
 *
 * With its extension: `test/purchase/studio-bills-defaults.test.mjs` loads a file that imports this one in node.
 */
import { dueDateByRule, paymentTermsRuleOf, type PaymentTermsRule } from '../../../src/core/setup/paymentTermsRule.ts';

export { dueDateByRule, paymentTermsRuleOf };
export type { PaymentTermsRule };

/** Whether days and rule together mean "on the document's own date". */
export function dueOnDocumentDate(days: number, rule: PaymentTermsRule): boolean {
  return days === 0 && rule === 'days';
}

/** The terms in words: «sofort», «30 Tage», «30 Tage ab Monatsende», «Monatsende». */
export function termsWords(t: (key: string, params?: Record<string, string | number>) => string, days: number, rule: PaymentTermsRule): string {
  if (days === 0) return t(rule === 'days' ? 'terms.immediate' : 'terms.monthEnd');
  return t(`terms.${days === 1 ? 'one' : 'words'}.${rule}`, { days });
}
