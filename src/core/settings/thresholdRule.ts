/**
 * D284 point 5 (owner, 17.12.2026, Freigaben dec-6 `eng-threshold`): ONE THRESHOLD COMPARISON FOR EVERY APPROVAL
 * SITE. Until this module the bill and the payment run asked for an approval only ABOVE their amount (`>`) while the
 * order, the order change and the requisition asked FROM it (`>=`): a CHF 5'000.00 bill under a CHF 5'000 threshold
 * posted without a second person while a CHF 5'000.00 order waited. The Studio reads every threshold as «ab».
 *
 * D172: which comparison applies is the company's setting `approvals.threshold_rule`, with the fixed meaning as its
 * default: `from` («ab», this amount and more, `>=`) or `above` («über», more than this amount, `>`). Every site reads
 * the same key, so the five sites can never disagree again. A threshold of 0 (or less) still means "no approval".
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from './settings.js';

/** The setting that carries the comparison. */
export const THRESHOLD_RULE_SETTING = 'approvals.threshold_rule';

/** «ab» (`>=`, the default) or «über» (`>`). */
export type ThresholdRule = 'from' | 'above';

/** The default: «ab», this amount and more. */
export const THRESHOLD_RULE_DEFAULT: ThresholdRule = 'from';

/** Whether `amount` reaches `threshold` under `rule`. A threshold of 0 or less never asks for an approval. */
export function reachesThreshold(amount: number, threshold: number, rule: ThresholdRule = THRESHOLD_RULE_DEFAULT): boolean {
  if (!(threshold > 0)) return false;
  return rule === 'above' ? amount > threshold : amount >= threshold;
}

/** The comparison in force for this book; anything unreadable is the default («ab»). */
export function thresholdRuleOf(ctx: WorkspaceContext): ThresholdRule {
  return getSetting<string>(ctx, THRESHOLD_RULE_SETTING) === 'above' ? 'above' : 'from';
}

/** Whether `amount` reaches `threshold` in this book. */
export function reachesThresholdIn(ctx: WorkspaceContext, amount: number, threshold: number): boolean {
  return reachesThreshold(amount, threshold, thresholdRuleOf(ctx));
}
