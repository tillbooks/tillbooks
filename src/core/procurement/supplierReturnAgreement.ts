/**
 * D353 (A55, US-A55.8, buy-back): what the supplier said to a return BEFORE it is sent. A leaf module: the return's own
 * writer (`supplierReturn.ts`) reads the guard and the agreed price here, the verbs stand in `supplierReturnAgree.ts`.
 *
 * The agreement is a mark on the DRAFT beside its status, never a status. The agreed price is the credit we expect; the
 * goods still leave stock at the cost they came in at. Books nothing.
 */

import { automationFireOrigin } from '../access/accessWrite.js';
import { isGovernedSeat } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { lineTotalRappen, MILLI } from '../purchase/poLineMath.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';

export const AGREEMENT_KEY = 'supplier_returns.agreement';
export type AgreementMode = 'off' | 'optional' | 'required' | 'required_reason';
export type AgreementState = 'asked' | 'agreed' | 'declined';
const REASON_MAX = 500;

/** The agreement columns of `supplier_return`. NULL everywhere: nobody asked. */
export interface AgreementColumns {
  agreement_state?: AgreementState | null;
  /** The supplier's own number for the return. */
  agreement_ref?: string | null;
  agreement_note?: string | null;
  agreement_at?: string | null;
  agreement_by?: string | null;
  agreement_override_reason?: string | null;
  agreement_asked_json?: string | null;
}

/** The agreement columns of `supplier_return_line`: what was asked for, and the credit agreed per unit of the line. */
export interface AgreedLineColumns {
  asked_qty?: number | null;
  agreed_unit_micro?: number | null;
  order_net_minor?: number | null;
}

/** What an agreed line carries, by its receipt line (a draft's lines are rewritten whole, so their own ids do not last). */
export type AgreedLines = ReadonlyMap<string, { askedQty: number | null; unitMicro: number | null }>;
export const NOTHING_AGREED: AgreedLines = new Map();

export function agreementMode(ctx: WorkspaceContext): AgreementMode {
  return getSetting<AgreementMode>(ctx, AGREEMENT_KEY);
}

export function agreementView(r: AgreementColumns): Record<string, unknown> | null {
  if (!r.agreement_state) return null;
  return { state: r.agreement_state, supplierRef: r.agreement_ref ?? null, note: r.agreement_note ?? null, at: r.agreement_at ?? null, by: r.agreement_by ?? null };
}

/** The net credit of `qty` at the agreed price, rounded once; null: no price was agreed, the order's price counts. */
export function agreedNet(unitMicro: number | null | undefined, qty: number): number | null {
  return typeof unitMicro === 'number' ? lineTotalRappen(qty * MILLI, unitMicro, 1) : null;
}

export interface WithoutAgreementAsk {
  /** Send the goods although the supplier has not agreed. */
  withoutAgreement?: boolean;
  overrideReason?: string;
}

const runsUnattended = (ctx: WorkspaceContext): boolean => automationFireOrigin() !== null || isGovernedSeat(ctx.store, ctx.actor);

/**
 * A recorded no stands until a person changes it, whatever the act: asked again, agreed, other lines. What an agent
 * proposes and a person approves runs as that person. Null: go on.
 */
export function declineStands(ctx: WorkspaceContext, r: { id: string } & AgreementColumns): Result | null {
  if (r.agreement_state !== 'declined' || !runsUnattended(ctx)) return null;
  return err('return_declined', { returnId: r.id, state: 'declined', setting: AGREEMENT_KEY, override: 'person_only' });
}

/**
 * `supplier_return_send`: goods the supplier refused, or under `required` has not agreed to take, are not sent, unless a
 * person says `withoutAgreement: true` once for this return. The act is in the audit trail and its reason stays on the
 * return. An agent may ask (a person approves the send), leave to send is not leave to pass over the supplier; `required_reason` asks for one. Null: send it.
 */
export function agreementRefusal(ctx: WorkspaceContext, r: { id: string; kind: string } & AgreementColumns, ask: WithoutAgreementAsk): Result | null {
  const mode = agreementMode(ctx);
  if (mode === 'off' || r.kind !== 'goods' || r.agreement_state === 'agreed') return null;
  const declined = r.agreement_state === 'declined';
  if (mode === 'optional' && !declined) return null;
  const refusal = err(declined ? 'return_declined' : 'agreement_required', { returnId: r.id, state: r.agreement_state ?? null, setting: AGREEMENT_KEY });
  if (ask.withoutAgreement !== true) return refusal;
  if (runsUnattended(ctx)) return { ...refusal, override: 'person_only' } as Result;
  const reason = typeof ask.overrideReason === 'string' && ask.overrideReason.trim() !== '' ? ask.overrideReason.trim() : null;
  if (reason === null && mode === 'required_reason') return err('reason_required', { returnId: r.id, field: 'overrideReason', setting: AGREEMENT_KEY });
  if (reason !== null && reason.length > REASON_MAX) return err('text_too_long', { field: 'overrideReason', max: REASON_MAX });
  ctx.store.db.prepare('UPDATE supplier_return SET agreement_override_reason = ? WHERE workspace_id = ? AND id = ?').run(reason, ctx.workspaceId, r.id);
  ctx.audit.record({ entityKind: 'supplier_return', entityId: r.id, action: 'override', actor: ctx.actor, at: ctx.clock.now() });
  return null;
}
