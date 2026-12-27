/**
 * A44 S1, US-A44.58 (FR2.20): «REGELN PRÜFEN», every hole that would let a request get stuck. A READ: it changes
 * nothing, refuses nothing, and a finding is never a refusal (an overlap is a warning, FR2.17).
 *
 * Findings, each with a code the Studio words and an agent can act on:
 *  - `nobody_can_approve` (error): a kind that asks for an approval in this book, and no person holds its right.
 *  - `locked_alone` (warning): a kind that asks for an approval and refuses the person who entered it, and only one
 *    person holds the right, so that person's documents wait forever (the bill above its threshold in a one-person
 *    book, today's behaviour named, not changed). A kind that always waits (Spesen) is named only once the book holds
 *    a document of it, so a book that never used it sees nothing.
 *  - `approver_not_member` (warning): a named approver (`requisitions.approvers`, or a person on a stored rule) is no
 *    active person of the workspace, or lost the right since (the boundary of US-A44.58), or is named in a way the
 *    site does not match (`requisitions.approvers` compares the ACTOR, so a user id there is refused
 *    `not_an_approver`; critic M2). The finding carries the configured id and, for a caller who may `list_members`,
 *    the person's name (L5, H2).
 *  - `rule_without_approver` (error): a stored rule step names nobody and no right.
 *  - `rule_overlap` (warning): two rules of one kind and company whose bands and dates overlap; the earlier position
 *    wins (FR2.17), the check says so.
 *  - `rule_unknown_kind` (error): a stored rule of a kind the engine does not know.
 *
 * §H-TENANT: every read goes through the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { listRules, unknownKindRules, type ApprovalRule } from './rules.js';
import type { ApprovalKind } from './kinds.js';
import type { StandardRow } from './standard.js';
import { approvalPersons, isAmong, type ApprovalPerson } from './persons.js';
import { mayReadMembers } from './preview.js';
import { isRequisitionApprover } from '../procurement/requisition.js';

export type FindingCode = 'nobody_can_approve' | 'locked_alone' | 'approver_not_member' | 'rule_without_approver' | 'rule_overlap' | 'rule_unknown_kind';

export interface Finding {
  readonly code: FindingCode;
  readonly severity: 'error' | 'warning';
  readonly kind: string;
  readonly ruleId: string | null;
  /** The key that decides it, when one does. */
  readonly key: string | null;
  /** The person it names, when it names one: the id as it is configured. */
  readonly person: string | null;
  /**
   * L5: that person's name, when the id belongs to a person of this workspace and the caller may read the member
   * roster (`list_members`, H2); else null, and the Studio words the person without an id.
   */
  readonly personName: string | null;
  /** The right that approves, when it matters. */
  readonly right: string | null;
}

/** The kinds that always wait, and the table that shows the book uses them. */
const ALWAYS_PROBE: Partial<Record<ApprovalKind, string>> = { expense_claim: 'expense_claim' };

function usesKind(ctx: WorkspaceContext, kind: ApprovalKind): boolean {
  const table = ALWAYS_PROBE[kind];
  if (table === undefined) return true;
  return ctx.store.db.prepare(`SELECT 1 AS present FROM ${table} WHERE workspace_id = ? LIMIT 1`).get(ctx.workspaceId) !== undefined;
}

/** Does the TILL-Standard row ask for an approval of some document in this book? */
function asks(ctx: WorkspaceContext, row: StandardRow): boolean {
  const g = row.gate;
  switch (g.type) {
    case 'threshold':
      return g.thresholdMinor > 0;
    case 'by_key':
      return g.on;
    case 'always':
      return usesKind(ctx, row.kind);
    case 'voluntary':
    case 'none':
      return false;
  }
}

const finding = (f: Partial<Finding> & Pick<Finding, 'code' | 'severity' | 'kind'>): Finding => ({ ruleId: null, key: null, person: null, personName: null, right: null, ...f });

function bandsOverlap(a: ApprovalRule, b: ApprovalRule): boolean {
  const aFrom = a.conditions.amountFrom ?? 0;
  const bFrom = b.conditions.amountFrom ?? 0;
  const aTo = a.conditions.amountTo ?? Number.POSITIVE_INFINITY;
  const bTo = b.conditions.amountTo ?? Number.POSITIVE_INFINITY;
  return aFrom < bTo && bFrom < aTo;
}

function datesOverlap(a: ApprovalRule, b: ApprovalRule): boolean {
  const aFrom = a.validFrom ?? '0000-00-00';
  const bFrom = b.validFrom ?? '0000-00-00';
  const aTo = a.validTo ?? '9999-99-99';
  const bTo = b.validTo ?? '9999-99-99';
  return aFrom <= bTo && bFrom <= aTo;
}

/** Every finding of this workspace (one company: the workspace itself), in kind order. */
export function checkRules(ctx: WorkspaceContext): Finding[] {
  const out: Finding[] = [];
  const personsCache = new Map<string, ApprovalPerson[]>();
  const holders = (right: string | null): ApprovalPerson[] => {
    const key = right ?? '';
    let hit = personsCache.get(key);
    if (hit === undefined) {
      hit = approvalPersons(ctx, right);
      personsCache.set(key, hit);
    }
    return hit;
  };
  // L5 / H2: a configured id is shown by its person's name, and only to a caller who may read the roster.
  const named = mayReadMembers(ctx);
  const nameOf = (id: string): string | null => (named ? (holders(null).find((p) => p.actor === id || p.userId === id)?.name ?? null) : null);

  for (const { kind, rules, standard, standardInForce } of listRules(ctx)) {
    if (standardInForce) {
      if (asks(ctx, standard)) {
        const people = holders(standard.right);
        const gateKey = standard.gate.type === 'threshold' || standard.gate.type === 'by_key' ? standard.gate.key : null;
        if (people.length === 0) out.push(finding({ code: 'nobody_can_approve', severity: 'error', kind, key: gateKey, right: standard.right }));
        else if (standard.excludeSubmitter && people.length === 1 && standard.alone === 'locked') {
          out.push(finding({ code: 'locked_alone', severity: 'warning', kind, key: standard.excludeSubmitterBy === 'fixed' ? gateKey : standard.excludeSubmitterBy, right: standard.right }));
        }
      }
      // M2 (critic 20.12.2026): the site's own key matched the site's way (`isRequisitionApprover`, the actor only), so
      // a user id there is named here exactly as `requisition_approve` refuses it (`not_an_approver`).
      for (const person of standard.namedApprovers ?? []) {
        const single = new Set([person]);
        if (!holders(standard.right).some((p) => isRequisitionApprover(single, p.actor))) {
          out.push(finding({ code: 'approver_not_member', severity: 'warning', kind, key: 'requisitions.approvers', person, personName: nameOf(person), right: standard.right }));
        }
      }
      continue;
    }
    for (const rule of rules) {
      for (const step of rule.steps) {
        if (step.persons.length === 0 && step.roles.length === 0 && step.right === null) {
          out.push(finding({ code: 'rule_without_approver', severity: 'error', kind, ruleId: rule.id }));
          continue;
        }
        for (const person of step.persons) {
          if (!isAmong(holders(step.right), person)) out.push(finding({ code: 'approver_not_member', severity: 'warning', kind, ruleId: rule.id, person, personName: nameOf(person), right: step.right }));
        }
      }
    }
    for (let i = 0; i < rules.length; i++) {
      for (let j = i + 1; j < rules.length; j++) {
        const a = rules[i] as ApprovalRule;
        const b = rules[j] as ApprovalRule;
        const sameCompany = a.company === b.company || a.company === 'all' || b.company === 'all';
        if (sameCompany && bandsOverlap(a, b) && datesOverlap(a, b)) out.push(finding({ code: 'rule_overlap', severity: 'warning', kind, ruleId: b.id }));
      }
    }
  }
  for (const r of unknownKindRules(ctx)) out.push(finding({ code: 'rule_unknown_kind', severity: 'error', kind: r.kind, ruleId: r.id }));
  return out;
}
