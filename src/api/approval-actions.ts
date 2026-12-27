/**
 * A44 S1, the approval engine's three reads (D284, D290), defined here and spread into `ACTIONS` as ONE line (the
 * `numberRangesActions` precedent), so several agents appending to the append-only registry at once collide over a
 * line rather than a block. Each is its own REST twin through `handleRest` (`POST /api/<verb>`) by being an entry.
 *
 *  - `approval_rules_list` (FR2.01, FR11.04): every kind with its stored rules and its TILL-Standard row.
 *  - `approval_route_preview` (FR2.19, «Weg zeigen»): the route of a document or of typed values.
 *  - `approval_rules_check` (FR2.20, «Regeln prüfen»): every hole that would let a request get stuck.
 *
 * No write verb in S1: `approval_rules_set` and `approval_decide` land with step 2
 * (docs/planning/a44-step1-questions.md Q2). The helpers arrive as a parameter, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import { err, ok, type Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import { APPROVAL_KINDS, isApprovalKind } from '../core/approvals/kinds.js';
import { listRules } from '../core/approvals/rules.js';
import { previewRoute } from '../core/approvals/preview.js';
import { checkRules } from '../core/approvals/check.js';
import { thresholdRuleOf } from '../core/settings/thresholdRule.js';
import { baseCurrencyOf } from '../core/fx/rates.js';

export interface ApprovalActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
}

// The kind stays a plain string at the boundary so an unknown one gets the engine's own `unknown_kind` with the list.
const KIND = { type: 'string' };
const STR = { type: 'string' };
const INT = { type: 'integer' };

function rulesList(ctx: WorkspaceContext, input: ActionInput): Result {
  const kind = input['kind'];
  if (kind !== undefined && !isApprovalKind(kind)) return err('unknown_kind', { field: 'kind', allowed: APPROVAL_KINDS });
  const company = typeof input['company'] === 'string' && input['company'] !== '' ? input['company'] : undefined;
  return ok({
    comparison: thresholdRuleOf(ctx),
    // L5: the currency every threshold and compared amount is in (the book's base currency, not always CHF).
    baseCurrency: baseCurrencyOf(ctx),
    kinds: listRules(ctx, { ...(kind !== undefined ? { kind } : {}), ...(company !== undefined ? { company } : {}) }),
  });
}

export function approvalActions(h: ApprovalActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema } = h;
  return [
    ctxAction(
      'approval_rules_list',
      'read',
      'Read the Freigabe-Regeln without writing anything: for every document kind (or the one named) the stored rules in force (latest version, position order, company, amount band, steps, valid from and to) and its TILL-Standard row, which is what routes the kind while it has no rule: when a document needs an approval today (the threshold and its key, always, by a key, or never), the right that approves, whether the person who entered it is refused and by which key, what happens when that person is alone, whether the agent may decide, the verbs, and every key the row read. Also the book\'s threshold comparison (from = «ab», above = «über») and its baseCurrency, the currency of every threshold. An unknown kind is refused unknown_kind.',
      ctxSchema({ kind: KIND, company: STR }),
      rulesList,
    ),
    ctxAction(
      'approval_route_preview',
      'read',
      'Weg zeigen: the approval route a document would take, without submitting or writing anything. Give kind and documentId (vendor_bill, payment_run, purchase_order, requisition; needs the read right of that document, as get_vendor_bill, get_payment_batch, po_get, requisition_get) or typed values (amountMinor in minor units, currency, fxRate as a decimal string for a foreign amount, date). Answers the outcome (route: it waits for the steps; auto: no approval needed; hold: it waits for the process admin; refused: the amount cannot be known, missing_fx_rate), the reason (a requisition with a line nobody has a price for, or without a rate, waits: price_unknown, missing_fx_rate; an order with such a line is refused price_unknown; already_approved or closed for a document past its approval), the rule or the TILL-Standard row that decided, the CHF amount and threshold compared, each step with the right, the named persons and whether the submitter is excluded, who could decide each step now (a count; names only for a caller who may list_members, else only yourself), a rule on a band edge beside the matched one, and for a document its fingerprint (the version a decision binds). An unknown kind is refused unknown_kind, a document of no kind or of another book not_found.',
      ctxSchema({ kind: KIND, documentId: STR, amountMinor: INT, currency: STR, fxRate: STR, date: STR }, ['kind']),
      (ctx, input) => previewRoute(ctx, input),
    ),
    ctxAction(
      'approval_rules_check',
      'read',
      'Regeln prüfen: every hole in the approval rules that would let a request get stuck, without changing anything: nobody_can_approve (a kind asks for an approval and no person holds its right), locked_alone (the person who entered a document is refused and is the only one who holds the right, so it waits forever), approver_not_member (a named approver is no active person or lost the right), rule_without_approver (a rule step names nobody), rule_overlap (two rules overlap; the earlier position wins), rule_unknown_kind. Each finding names its kind, severity, rule, key, person (as configured, with personName for a caller who may list_members) and right. An empty list means no findings.',
      ctxSchema(),
      (ctx) => ok({ findings: checkRules(ctx) }),
    ),
  ];
}
