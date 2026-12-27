/**
 * A44 S1 (spec §4.3; US-A44.41, .43, .55, .56, .57, .59, .142): THE ROUTE EVALUATOR. A PURE function: the document's
 * facts, the kind's stored rules and its TILL-Standard row in, the route out. No store, no clock, no settings read:
 * the caller resolves them (`./preview.ts`), so the same inputs always give the same route and the golden test can
 * pin it.
 *
 * Order (§4.3):
 *  1. The kind has no active rule: its TILL-Standard row decides, exactly as the site does today (FR11.04).
 *  2. Otherwise the rules are checked in `position` order and the FIRST eligible one wins (FR2.17): active, of this
 *     company or of `all` (FR2.05), valid on the document's date with both ends inclusive (FR2.21), and its amount
 *     band reached. «ab CHF 5'000.00» uses the book's one comparison (`approvals.threshold_rule`, D284 point 5): with
 *     `from` the band is [from, to), with `above` it is (from, to]. A credit compares by its absolute value (FR2.04).
 *  3. Rules exist and none is eligible: `approvals.no_rule_outcome` (`auto` today, or `hold` for the process admin).
 *
 * A rule that compares an amount on a document whose CHF amount is unknown (a foreign document with no rate) gives
 * `refused` with `missing_fx_rate`, never a guess at today's rate. A value on a band edge names the neighbouring rule
 * too (FR2.19 boundary).
 *
 * Budget steps (FR2.26), deputies (FR2.14), early release (FR2.15) and the submitter rules at decision time
 * (`self_when_alone`, `self_on_route`) belong to later steps; the route carries the facts they will read.
 */

import { reachesThreshold, type ThresholdRule } from '../settings/thresholdRule.js';
import type { ApprovalKind } from './kinds.js';
import type { ApprovalRule, RuleStep } from './rules.js';
import type { AgentRule, AloneRule, StandardRow } from './standard.js';

export interface RouteInput {
  readonly kind: ApprovalKind;
  /** The amount in Rappen of the base currency, or null when it cannot be known. */
  readonly amountBaseMinor: number | null;
  /** Why the amount is null (`missing_fx_rate`, `foreign_currency`, `price_unknown`). */
  readonly amountGap?: string | null;
  readonly currency: string;
  readonly baseCurrency: string;
  /** The company (workspace) the document belongs to. */
  readonly company: string;
  /** The document's date (YYYY-MM-DD) the validity of a rule is judged on. */
  readonly date: string;
  /** The submitter is a governed seat (an agent's proposal). */
  readonly submitterGoverned?: boolean;
  /**
   * L1: the document is past its approval (`already_approved`) or out of the flow (`closed`), as its own status fields
   * say (`./fingerprint.ts`). Such a document waits for nothing: the route answers `auto` with that reason.
   */
  readonly decided?: 'already_approved' | 'closed' | null;
}

export interface RouteOptions {
  readonly noRuleOutcome: 'auto' | 'hold';
  readonly comparison: ThresholdRule;
}

export interface RouteStepOut {
  readonly step: number;
  readonly need: 'any' | 'all' | number;
  readonly right: string | null;
  readonly persons: readonly string[];
  readonly roles: readonly string[];
  readonly approverOf: 'right' | 'project_manager';
  readonly excludeSubmitter: boolean;
}

export type RouteOutcome = 'route' | 'auto' | 'hold' | 'refused';

export interface Route {
  readonly kind: ApprovalKind;
  readonly source: 'standard' | 'rule' | 'no_rule';
  readonly ruleId: string | null;
  readonly ruleVersion: number | null;
  readonly outcome: RouteOutcome;
  /** Why, as a code: `threshold_reached`, `below_threshold`, `no_threshold`, `foreign_currency`, `always`, `key_on`, `key_off`, `agent_proposal`, `voluntary`, `no_site`, `rule_matched`, `rule_auto`, `no_rule_matched`, `missing_fx_rate`, `price_unknown`, `already_approved`, `closed`. */
  readonly reason: string;
  readonly amountBaseMinor: number | null;
  readonly thresholdMinor: number | null;
  readonly comparison: ThresholdRule;
  readonly steps: readonly RouteStepOut[];
  readonly alone: AloneRule;
  readonly agent: AgentRule;
  readonly keys: readonly string[];
  /** Rules whose band edge is exactly this amount, other than the one that matched (FR2.19). */
  readonly neighbours: readonly { readonly ruleId: string; readonly position: number }[];
}

function standardRoute(input: RouteInput, row: StandardRow, options: RouteOptions): Route {
  const step: RouteStepOut = {
    step: 1,
    need: 'any',
    right: row.right,
    persons: row.namedApprovers ?? [],
    roles: [],
    approverOf: row.approverOf,
    excludeSubmitter: row.excludeSubmitter,
  };
  const base = {
    kind: input.kind,
    source: 'standard' as const,
    ruleId: null,
    ruleVersion: null,
    amountBaseMinor: input.amountBaseMinor,
    comparison: options.comparison,
    alone: row.alone,
    agent: row.agent,
    keys: row.keys,
    neighbours: [],
  };
  const routed = (reason: string, thresholdMinor: number | null = null): Route => ({ ...base, outcome: 'route', reason, thresholdMinor, steps: [step] });
  const passes = (reason: string, thresholdMinor: number | null = null): Route => ({ ...base, outcome: 'auto', reason, thresholdMinor, steps: [] });
  const gate = row.gate;
  switch (gate.type) {
    case 'threshold': {
      // Nobody has a price for a line (I00): no limit passes the unknown value of a requisition, and an order without one is
      // refused by its own verbs.
      if (input.amountGap === 'price_unknown') {
        if (input.kind === 'requisition') return routed('price_unknown', gate.thresholdMinor);
        return { ...base, outcome: 'refused', reason: 'price_unknown', thresholdMinor: gate.thresholdMinor, steps: [] };
      }
      if (!(gate.thresholdMinor > 0)) return passes('no_threshold', gate.thresholdMinor);
      if (gate.foreignAlways && input.currency !== input.baseCurrency) return routed('foreign_currency', gate.thresholdMinor);
      // A requisition without a rate for its currency asks for the approval too (`requisition.ts` `approvalFor`).
      if (input.kind === 'requisition' && input.amountGap === 'missing_fx_rate') return routed('missing_fx_rate', gate.thresholdMinor);
      if (input.amountBaseMinor === null) return { ...base, outcome: 'refused', reason: input.amountGap ?? 'missing_fx_rate', thresholdMinor: gate.thresholdMinor, steps: [] };
      return reachesThreshold(Math.abs(input.amountBaseMinor), gate.thresholdMinor, gate.comparison)
        ? routed('threshold_reached', gate.thresholdMinor)
        : passes('below_threshold', gate.thresholdMinor);
    }
    case 'always':
      return routed('always');
    case 'by_key':
      if (row.agentProposalWaits && input.submitterGoverned === true) return routed('agent_proposal');
      return gate.on ? routed('key_on') : passes('key_off');
    case 'voluntary':
      return passes('voluntary');
    case 'none':
      return options.noRuleOutcome === 'hold' ? { ...base, outcome: 'hold', reason: 'no_site', thresholdMinor: null, steps: [] } : passes('no_site');
  }
}

/** Is `date` inside the rule's validity, both ends inclusive (US-A44.59)? */
export function ruleValidOn(rule: Pick<ApprovalRule, 'validFrom' | 'validTo'>, date: string): boolean {
  if (rule.validFrom !== null && date < rule.validFrom) return false;
  if (rule.validTo !== null && date > rule.validTo) return false;
  return true;
}

function hasBand(rule: ApprovalRule): boolean {
  return (rule.conditions.amountFrom ?? 0) > 0 || rule.conditions.amountTo != null;
}

/** Does the absolute `amount` fall in the rule's band under `comparison`? */
export function inBand(rule: ApprovalRule, amount: number, comparison: ThresholdRule): boolean {
  const abs = Math.abs(amount);
  const from = rule.conditions.amountFrom ?? 0;
  const to = rule.conditions.amountTo ?? null;
  if (from > 0 && !reachesThreshold(abs, from, comparison)) return false;
  if (to !== null && (comparison === 'from' ? abs >= to : abs > to)) return false;
  return true;
}

function stepOut(s: RuleStep): RouteStepOut {
  return { step: s.step, need: s.need, right: s.right, persons: s.persons, roles: s.roles, approverOf: 'right', excludeSubmitter: true };
}

/**
 * The route of one document. `rules` are the kind's latest rule versions (any order); `standard` is the kind's
 * TILL-Standard row, read from the same book.
 */
export function route(input: RouteInput, rules: readonly ApprovalRule[], standard: StandardRow, options: RouteOptions): Route {
  const routed = routeOpen(input, rules, standard, options);
  // L1 (critic 20.12.2026): a document past its approval, or out of the flow, waits for nothing, whatever its amount.
  if (input.decided !== undefined && input.decided !== null) return { ...routed, outcome: 'auto', reason: input.decided, steps: [] };
  return routed;
}

function routeOpen(input: RouteInput, rules: readonly ApprovalRule[], standard: StandardRow, options: RouteOptions): Route {
  const live = rules.filter((r) => r.kind === input.kind && r.active).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  if (live.length === 0) return standardRoute(input, standard, options);
  const candidates = live.filter((r) => (r.company === 'all' || r.company === input.company) && ruleValidOn(r, input.date));
  const base = {
    kind: input.kind,
    amountBaseMinor: input.amountBaseMinor,
    thresholdMinor: null,
    comparison: options.comparison,
    alone: standard.alone,
    agent: standard.agent,
    keys: ['approvals.threshold_rule'],
  };
  let matched: ApprovalRule | undefined;
  for (const rule of candidates) {
    if (hasBand(rule) && input.amountBaseMinor === null) {
      return { ...base, source: 'rule', ruleId: rule.id, ruleVersion: rule.version, outcome: 'refused', reason: input.amountGap ?? 'missing_fx_rate', steps: [], neighbours: [] };
    }
    if (!hasBand(rule) || inBand(rule, input.amountBaseMinor as number, options.comparison)) {
      matched = rule;
      break;
    }
  }
  const amount = input.amountBaseMinor === null ? null : Math.abs(input.amountBaseMinor);
  const neighbours =
    amount === null
      ? []
      : candidates
          .filter((r) => r !== matched && (r.conditions.amountFrom === amount || r.conditions.amountTo === amount))
          .map((r) => ({ ruleId: r.id, position: r.position }));
  if (matched === undefined) {
    return {
      ...base,
      source: 'no_rule',
      ruleId: null,
      ruleVersion: null,
      outcome: options.noRuleOutcome === 'hold' ? 'hold' : 'auto',
      reason: 'no_rule_matched',
      steps: [],
      neighbours,
    };
  }
  const steps = [...matched.steps].sort((a, b) => a.step - b.step).map(stepOut);
  return {
    ...base,
    source: 'rule',
    ruleId: matched.id,
    ruleVersion: matched.version,
    outcome: steps.length === 0 ? 'auto' : 'route',
    reason: steps.length === 0 ? 'rule_auto' : 'rule_matched',
    steps,
    neighbours,
  };
}
