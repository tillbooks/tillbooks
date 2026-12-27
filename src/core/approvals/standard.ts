/**
 * A44 S1, US-A44.142 (FR11.04): THE TILL-STANDARD ROWS. An empty rules table routes every kind exactly as the code
 * of its site does today (spec §0c), so these rows READ the area keys the sites read and say, as data, what the
 * site decides: when a document needs an approval, who approves it, whether the person who entered it is excluded,
 * what happens when that person is alone, and whether a governed seat (the agent, a token, a plugin) may decide.
 *
 * The rows describe; they enforce nothing. The sites keep their own checks until each becomes an adapter (steps 2
 * to 4). The golden test (`test/approvals/golden-standard.test.mjs`) drives every site's live verb and asserts that
 * the row says what the verb does, so the description cannot drift from the code it describes.
 *
 * Keys the spec reuses that are not in the registry yet (`inventory.stocktake_approve_by_other`,
 * `review.approve_by_other`, `vendors.iban_confirm_by_other`, A24 stories) are read only once they exist; until then
 * the row says «nobody excluded», which is today.
 *
 * A kind with no site has gate `none`: no rule, no approval (`approvals.no_rule_outcome = auto`, today).
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { settingDef } from '../settings/registry.js';
import { thresholdRuleOf, type ThresholdRule } from '../settings/thresholdRule.js';
import { APPROVAL_KINDS, kindDef, type ApprovalKind } from './kinds.js';
import { FOUR_EYES, fourEyesOn, type FourEyesKind } from '../access/fourEyes.js';
import { MONEY_RELEASE_SETTING, moneyReleasePersonOnly } from '../agent/moneyRelease.js';
import { namedApprovers } from '../procurement/requisition.js';

/** When a document of the kind needs an approval today. */
export type StandardGate =
  /** From (or above) a threshold of `key`; 0 means never. `foreignAlways`: a foreign-currency document always needs one. */
  | { type: 'threshold'; key: string; thresholdMinor: number; comparison: ThresholdRule; basis: AmountBasis; foreignAlways: boolean }
  /** Every document of the kind waits for a person. */
  | { type: 'always'; basis: string | null }
  /** Only while `key` holds `onValue`. */
  | { type: 'by_key'; key: string; on: boolean }
  /** A person may confirm, nothing waits for it. */
  | { type: 'voluntary' }
  /** No site: nothing approves it (no rule). */
  | { type: 'none' };

/** Which amount a kind compares today (US-A44.42). */
export type AmountBasis = 'gross_payable' | 'net_total' | 'net_delta' | 'run_sum' | 'net_estimate';

/** What happens when the person who entered the document is the only one who could approve it. */
export type AloneRule = 'self' | 'locked' | 'self_confirmed';
/** Whether a governed seat may decide. */
export type AgentRule = 'allowed' | 'refused' | 'refused_own';

export interface StandardRow {
  readonly kind: ApprovalKind;
  /** The row of the spec's §0 site table, or null. */
  readonly site: number | null;
  readonly gate: StandardGate;
  /** The A24 right that approves today (null: no site). */
  readonly right: string | null;
  /** The named approvers of the site's own key, or null when every holder of the right may. */
  readonly namedApprovers: readonly string[] | null;
  /** `project_manager`: Zeit under `time.approval_route = project_manager`. */
  readonly approverOf: 'right' | 'project_manager';
  /** Whether the person who entered or submitted it is refused, and what decides that (`fixed` or the key). */
  readonly excludeSubmitter: boolean;
  readonly excludeSubmitterBy: string | null;
  readonly alone: AloneRule;
  readonly agent: AgentRule;
  readonly agentBy: string | null;
  /** A governed seat's own proposal always waits for a person (the IBAN proposal of an agent). */
  readonly agentProposalWaits: boolean;
  /** The approving and the rejecting verbs today. */
  readonly verbs: { readonly approve: readonly string[]; readonly reject: readonly string[] };
  /** Every key the row read, so a person sees what to change. */
  readonly keys: readonly string[];
}

const keyExists = (key: string): boolean => settingDef(key) !== undefined;

function read<T>(ctx: WorkspaceContext, key: string, keys: string[]): T {
  keys.push(key);
  return getSetting(ctx, key) as unknown as T;
}

function threshold(ctx: WorkspaceContext, key: string, basis: AmountBasis, keys: string[], foreignAlways = false): StandardGate {
  const raw = Number(read<number>(ctx, key, keys) ?? 0);
  if (!keys.includes('approvals.threshold_rule')) keys.push('approvals.threshold_rule');
  return { type: 'threshold', key, thresholdMinor: Number.isFinite(raw) ? raw : 0, comparison: thresholdRuleOf(ctx), basis, foreignAlways };
}

function byKey(ctx: WorkspaceContext, key: string, onValue: unknown, keys: string[]): boolean {
  return read<unknown>(ctx, key, keys) === onValue;
}

/** A key the spec names that the registry may not hold yet: off (today) until it exists. */
function optionalKey(ctx: WorkspaceContext, key: string, onValue: unknown, keys: string[]): boolean {
  return keyExists(key) ? byKey(ctx, key, onValue, keys) : false;
}

/** The requisition's named approvers, read by the site's own function (`namedApprovers`, critic M2). */
function named(ctx: WorkspaceContext, keys: string[]): string[] | null {
  keys.push('requisitions.approvers');
  const list = namedApprovers(ctx);
  return list === null ? null : [...list];
}

/**
 * L2 (critic 20.12.2026): whether the person who entered a document is refused, asked of the one four-eyes table
 * (`fourEyesOn`, D281) exactly as the site asks it, never restated by the key's literal value here.
 */
function fourEyes(ctx: WorkspaceContext, kind: FourEyesKind, keys: string[]): boolean {
  const key = FOUR_EYES.find((r) => r.kind === kind)?.key ?? null;
  if (key !== null) keys.push(key);
  return fourEyesOn(ctx, kind);
}

/** L2: whether a governed seat is refused a money release, asked of the site's own function (a read failure closes). */
function agentClosed(ctx: WorkspaceContext, keys: string[]): boolean {
  keys.push(MONEY_RELEASE_SETTING);
  return moneyReleasePersonOnly(ctx);
}

function row(kind: ApprovalKind, keys: string[], fields: Omit<StandardRow, 'kind' | 'site' | 'keys' | 'namedApprovers' | 'approverOf' | 'agentProposalWaits'> & Partial<Pick<StandardRow, 'namedApprovers' | 'approverOf' | 'agentProposalWaits'>>): StandardRow {
  return {
    kind,
    site: kindDef(kind).site,
    namedApprovers: null,
    approverOf: 'right',
    agentProposalWaits: false,
    ...fields,
    keys: [...new Set(keys)],
  };
}

/** The TILL-Standard row of one kind, read from this book's settings now. */
export function standardRow(ctx: WorkspaceContext, kind: ApprovalKind): StandardRow {
  const k: string[] = [];
  switch (kind) {
    case 'vendor_bill':
      // Site 1 (`vendorBill.ts:1204-1219`, `:2209`, `:2219`): the drafter never approves; above the threshold nobody else in a one-person book.
      return row(kind, k, {
        gate: threshold(ctx, 'bills.approval_threshold_minor', 'gross_payable', k),
        right: 'post',
        excludeSubmitter: true,
        excludeSubmitterBy: 'fixed',
        alone: 'locked',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['approve_vendor_bill'], reject: ['reject_vendor_bill'] },
      });
    case 'payment_run': {
      // Site 2 (`pain001.ts:944-952`, `:971`, `:988-991`).
      const gate = threshold(ctx, 'creditor_payments.release_threshold_minor', 'run_sum', k, true);
      const other = fourEyes(ctx, 'payment_run', k);
      return row(kind, k, {
        gate,
        right: 'pay',
        excludeSubmitter: other,
        excludeSubmitterBy: 'creditor_payments.release_by_other',
        alone: other ? 'locked' : 'self',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['release_payment_batch'], reject: [] },
      });
    }
    case 'vendor_iban': {
      // Site 3 (`pain001.ts:291`, `:348`): a person's change waits only under `confirm`; an agent's always waits.
      const confirm = byKey(ctx, 'vendors.iban_change_confirm', 'confirm', k);
      const other = optionalKey(ctx, 'vendors.iban_confirm_by_other', 'on', k);
      return row(kind, k, {
        gate: { type: 'by_key', key: 'vendors.iban_change_confirm', on: confirm },
        right: 'manage_master_data',
        excludeSubmitter: other,
        excludeSubmitterBy: keyExists('vendors.iban_confirm_by_other') ? 'vendors.iban_confirm_by_other' : null,
        alone: other ? 'locked' : 'self',
        agent: 'refused',
        agentBy: 'fixed',
        agentProposalWaits: true,
        verbs: { approve: ['confirm_creditor_iban'], reject: ['confirm_creditor_iban'] },
      });
    }
    case 'purchase_order': {
      // Site 4 (`purchaseOrders.ts:1078-1082`, `poExtra.ts`): four eyes and the agent by their keys.
      const other = fourEyes(ctx, 'purchase_order', k);
      const closed = agentClosed(ctx, k);
      return row(kind, k, {
        gate: threshold(ctx, 'purchasing.approval_threshold_rappen', 'net_total', k),
        right: 'post',
        excludeSubmitter: other,
        excludeSubmitterBy: 'purchasing.approve_by_other',
        alone: other ? 'locked' : 'self',
        agent: closed ? 'refused' : 'allowed',
        agentBy: 'agent.money_release',
        verbs: { approve: ['po_approve'], reject: ['po_approve'] },
      });
    }
    case 'po_amendment': {
      // Site 5 (`poAmendment.ts:552-566`): above the threshold a person with `post` applies it.
      const other = fourEyes(ctx, 'po_amendment', k);
      return row(kind, k, {
        gate: threshold(ctx, 'purchasing.amendment_approval_rappen', 'net_delta', k),
        right: 'post',
        excludeSubmitter: other,
        excludeSubmitterBy: 'purchasing.approve_by_other',
        alone: other ? 'locked' : 'self',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['po_amendment_apply'], reject: ['po_amendment_reject'] },
      });
    }
    case 'requisition': {
      // Site 6 (`requisition.ts:289-296`, `:311-322`): the default threshold 1 asks for every non-zero estimate.
      const other = fourEyes(ctx, 'requisition', k);
      return row(kind, k, {
        gate: threshold(ctx, 'requisitions.approval_threshold_rappen', 'net_estimate', k),
        right: 'manage_master_data',
        namedApprovers: named(ctx, k),
        excludeSubmitter: other,
        excludeSubmitterBy: 'requisitions.self_approve',
        alone: other ? 'locked' : 'self',
        agent: 'refused_own',
        agentBy: 'fixed',
        verbs: { approve: ['requisition_approve'], reject: ['requisition_reject'] },
      });
    }
    case 'expense_claim': {
      // Site 7 (`claims.ts:838-856`): the claimant never approves, unless `allow_with_reason` and nobody else can.
      const selfOk = byKey(ctx, 'spesen.self_approval', 'allow_with_reason', k);
      return row(kind, k, {
        gate: { type: 'always', basis: null },
        right: 'spesen.approve',
        excludeSubmitter: true,
        excludeSubmitterBy: 'fixed',
        alone: selfOk ? 'self_confirmed' : 'locked',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['expense_claim_approve', 'expense_claim_approve_many'], reject: ['expense_claim_reject'] },
      });
    }
    case 'time_sheet': {
      // Site 8 (`time.ts:921-927`): approval by `time.approval`, four eyes by `time.four_eyes`, the route by `time.approval_route`.
      const required = byKey(ctx, 'time.approval', 'required', k);
      const other = byKey(ctx, 'time.four_eyes', 'on', k);
      const pm = byKey(ctx, 'time.approval_route', 'project_manager', k);
      return row(kind, k, {
        gate: { type: 'by_key', key: 'time.approval', on: required },
        right: 'time.approve',
        approverOf: pm ? 'project_manager' : 'right',
        excludeSubmitter: other,
        excludeSubmitterBy: 'time.four_eyes',
        alone: other ? 'locked' : 'self',
        agent: 'allowed',
        agentBy: null,
        verbs: { approve: ['time_approve'], reject: ['time_reject'] },
      });
    }
    case 'cash_count': {
      // Site 9 (`count.ts:539`, `:690`): a second person confirms under the key; the counter never confirms their own.
      const second = byKey(ctx, 'cash.count_second_person', true, k);
      const agentCounts = byKey(ctx, 'cash.agent_counts', 'granted', k);
      return row(kind, k, {
        gate: { type: 'by_key', key: 'cash.count_second_person', on: second },
        right: 'cash.count',
        excludeSubmitter: true,
        excludeSubmitterBy: 'fixed',
        alone: 'locked',
        agent: agentCounts ? 'allowed' : 'refused',
        agentBy: 'cash.agent_counts',
        verbs: { approve: ['confirm_cash_count'], reject: [] },
      });
    }
    case 'stocktake_difference': {
      // Site 10 (`stocktake.ts:611`): the lines the session's thresholds classify (`>`) wait for a person.
      const other = optionalKey(ctx, 'inventory.stocktake_approve_by_other', 'on', k);
      return row(kind, k, {
        gate: { type: 'always', basis: 'session_thresholds' },
        right: 'manage_master_data',
        excludeSubmitter: other,
        excludeSubmitterBy: keyExists('inventory.stocktake_approve_by_other') ? 'inventory.stocktake_approve_by_other' : null,
        alone: other ? 'locked' : 'self',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['inventory_stocktake_approve_lines'], reject: [] },
      });
    }
    case 'review_entry': {
      // Site 11 (`review/approve.ts:27`): a confirmation anyone with `review` may give; nothing waits for it.
      const other = optionalKey(ctx, 'review.approve_by_other', 'on', k);
      return row(kind, k, {
        gate: { type: 'voluntary' },
        right: 'review',
        excludeSubmitter: other,
        excludeSubmitterBy: keyExists('review.approve_by_other') ? 'review.approve_by_other' : null,
        alone: other ? 'locked' : 'self',
        agent: 'allowed',
        agentBy: null,
        verbs: { approve: ['approve_entry', 'approve_entries'], reject: [] },
      });
    }
    case 'migration_step':
      // Site 12 (`steps.ts:889`): a person records the step's approval on its check hash.
      return row(kind, k, {
        gate: { type: 'always', basis: 'check_hash' },
        right: 'manage_import',
        excludeSubmitter: false,
        excludeSubmitterBy: null,
        alone: 'self',
        agent: 'refused',
        agentBy: 'fixed',
        verbs: { approve: ['migration_record_approval'], reject: [] },
      });
    default:
      return row(kind, k, {
        gate: { type: 'none' },
        right: null,
        excludeSubmitter: false,
        excludeSubmitterBy: null,
        alone: 'self',
        agent: 'allowed',
        agentBy: null,
        verbs: { approve: [], reject: [] },
      });
  }
}

/** Every kind's TILL-Standard row, in the order of `APPROVAL_KINDS`. */
export function standardRows(ctx: WorkspaceContext): StandardRow[] {
  return APPROVAL_KINDS.map((kind) => standardRow(ctx, kind));
}
