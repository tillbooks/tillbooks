/**
 * A44 S1, US-A44.41 (FR2.01), US-A44.142 (FR11.04): THE RULES, read. A rule is one row (kind, company, conditions,
 * steps, what follows, who may reopen, valid from and to, position) and every save is a new VERSION of it
 * (`approval_rule` is append-only, FR2.22, FR9.02); the rule in force is its latest version, and a withdrawn rule is a
 * latest version with `active = 0`.
 *
 * S1 READS rules; `approval_rules_set` lands with step 2 (docs/planning/a44-step1-questions.md Q2), so in S1 the table
 * is empty in every book and each kind is routed by its TILL-Standard row (`./standard.ts`). `listRules` answers
 * both, per kind: the stored rules in force and the TILL-Standard row, which is in force exactly when the kind has no
 * active rule.
 *
 * A stored JSON column that does not parse reads as empty, never as a throw: a broken rule then shows in
 * `approval_rules_check` (`rule_without_approver`) instead of breaking every read. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { APPROVAL_KINDS, isApprovalKind, kindDef, type ApprovalKind, type KindText } from './kinds.js';
import { standardRow, type StandardRow } from './standard.js';

export interface RuleConditions {
  /** «ab» this amount, Rappen of the base currency (null or 0: from the first Rappen). */
  readonly amountFrom: number | null;
  /** Below this amount (the next band starts here), or null: no upper end. */
  readonly amountTo: number | null;
}

export interface RuleStep {
  readonly step: number;
  readonly need: 'any' | 'all' | number;
  /** Named persons (actor or user ids), named roles, or every holder of a right. */
  readonly persons: readonly string[];
  readonly roles: readonly string[];
  readonly right: string | null;
}

export interface ApprovalRule {
  readonly id: string;
  readonly version: number;
  readonly kind: ApprovalKind;
  readonly company: string;
  readonly position: number;
  readonly conditions: RuleConditions;
  readonly steps: readonly RuleStep[];
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly active: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

interface StoredRule {
  id: string;
  version: number;
  kind: string;
  company: string;
  position: number;
  conditions_json: string;
  steps_json: string;
  valid_from: string | null;
  valid_to: string | null;
  active: number;
  created_by: string;
  created_at: string;
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

function conditionsOf(json: string): RuleConditions {
  const c = parse(json);
  const o = c !== null && typeof c === 'object' ? (c as Record<string, unknown>) : {};
  return { amountFrom: num(o['amountFrom']), amountTo: num(o['amountTo']) };
}

function stepsOf(json: string): RuleStep[] {
  const s = parse(json);
  if (!Array.isArray(s)) return [];
  return s.flatMap((raw, i): RuleStep[] => {
    if (raw === null || typeof raw !== 'object') return [];
    const o = raw as Record<string, unknown>;
    const need = o['need'] === 'all' ? 'all' : typeof o['need'] === 'number' && Number.isInteger(o['need']) && o['need'] >= 1 ? o['need'] : 'any';
    return [{ step: num(o['step']) ?? i + 1, need, persons: strings(o['persons']), roles: strings(o['roles']), right: typeof o['right'] === 'string' && o['right'] !== '' ? o['right'] : null }];
  });
}

function toRule(r: StoredRule): ApprovalRule | null {
  if (!isApprovalKind(r.kind)) return null;
  return {
    id: r.id,
    version: r.version,
    kind: r.kind,
    company: r.company,
    position: r.position,
    conditions: conditionsOf(r.conditions_json),
    steps: stepsOf(r.steps_json),
    validFrom: r.valid_from,
    validTo: r.valid_to,
    active: r.active === 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** The latest version of every stored rule of this workspace (inactive ones included), optionally of one kind. */
export function latestRules(ctx: WorkspaceContext, kind?: ApprovalKind): ApprovalRule[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.* FROM approval_rule r
        WHERE r.workspace_id = ?
          AND (? IS NULL OR r.kind = ?)
          AND r.version = (SELECT MAX(v.version) FROM approval_rule v WHERE v.workspace_id = r.workspace_id AND v.id = r.id)
        ORDER BY r.kind, r.position, r.id`,
    )
    .all(ctx.workspaceId, kind ?? null, kind ?? null) as StoredRule[];
  return rows.map(toRule).filter((r): r is ApprovalRule => r !== null);
}

/** Stored rule rows whose kind the engine does not know (a check finding, never a route). */
export function unknownKindRules(ctx: WorkspaceContext): { id: string; kind: string }[] {
  const rows = ctx.store.db.prepare('SELECT DISTINCT id, kind FROM approval_rule WHERE workspace_id = ? ORDER BY id').all(ctx.workspaceId) as { id: string; kind: string }[];
  return rows.filter((r) => !isApprovalKind(r.kind));
}

export interface KindRules {
  readonly kind: ApprovalKind;
  readonly label: KindText;
  readonly site: number | null;
  /** The stored rules in force (latest version, active), in position order. */
  readonly rules: readonly ApprovalRule[];
  /** The TILL-Standard row, read from this book's keys now. */
  readonly standard: StandardRow;
  /** True when no stored rule is active for the kind, so the TILL-Standard row routes it. */
  readonly standardInForce: boolean;
}

/** The rules of every kind (or one), each with its TILL-Standard row; `company` narrows the stored rules. */
export function listRules(ctx: WorkspaceContext, filter: { kind?: ApprovalKind; company?: string } = {}): KindRules[] {
  const all = latestRules(ctx, filter.kind);
  const kinds = filter.kind !== undefined ? [filter.kind] : [...APPROVAL_KINDS];
  return kinds.map((kind) => {
    const live = all.filter((r) => r.kind === kind && r.active);
    const rules = filter.company === undefined ? live : live.filter((r) => r.company === 'all' || r.company === filter.company);
    const def = kindDef(kind);
    return { kind, label: def.label, site: def.site, rules, standard: standardRow(ctx, kind), standardInForce: live.length === 0 };
  });
}
