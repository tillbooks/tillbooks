/**
 * D352 (D02 §7f, buy-min): the minimum order value of a supplier, one amount in one currency. Master data
 * (`supplier_minimum_set`, `supplier_minimum_list`), said by `po_advice`. It is compared with the net of an order in the
 * SAME currency and never converted; a net nobody knows (a line without a price) is not judged. Without a row nothing is
 * said, so no book changes.
 *
 * Under `purchasing.minimum_order` = `refuse` or `refuse_reason` it also stops: `po_send` refuses what is not at the
 * minimum for certain, and only a person sends it anyway, once, for this order. Nothing else may open the stop, so while
 * it is on a seat that is no person can only raise a minimum, never lower it, take it away or change its currency; and of
 * several contacts merged into one supplier the highest minimum counts, so a merge cannot lower it either. A supplier merged
 * together with minimums in several currencies stops that seat in each of them, until a person says which one counts.
 */

import { automationFireOrigin } from '../access/accessWrite.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { priceIsUnknown } from './poLineMath.js';
import { statingSeat } from './priceStatement.js';
import { contactExists, readPoLines, runTx } from './poShared.js';
import type { PoRow } from './poShared.js';

export type MinimumMode = 'off' | 'show' | 'refuse' | 'refuse_reason';

const SETTING = 'purchasing.minimum_order';
const REASON_MAX = 500;

export interface SupplierMinimum {
  supplierContactId: string;
  amountRappen: number;
  currency: string;
}

/** Whether the minimum stops an order. */
function stops(ctx: WorkspaceContext): boolean {
  const mode = getSetting<MinimumMode>(ctx, SETTING);
  return mode === 'refuse' || mode === 'refuse_reason';
}

/** A person acts with their own seat: no agent, token, plugin, rule or schedule, and no Vorschlag one of them filed. */
function personActs(ctx: WorkspaceContext): boolean {
  const seat = statingSeat(ctx);
  return automationFireOrigin() === null && seat !== null && !seat.governed;
}

/**
 * The minimums of a supplier, contacts merged into it included: one per currency, of several in one currency the highest.
 * First the currency of the survivor's own row, then of the newest. §H-TENANT.
 */
export function supplierMinimumsOf(ctx: WorkspaceContext, supplierContactId: string): SupplierMinimum[] {
  const root = resolveContactRef(ctx, supplierContactId)?.id ?? supplierContactId;
  const ids = mergeIdentityRows(ctx, root);
  const rows = ctx.store.db
    .prepare(
      `SELECT amount_rappen AS amountRappen, currency FROM supplier_order_minimum
        WHERE workspace_id = ? AND supplier_contact_id IN (${ids.map(() => '?').join(', ')})
        ORDER BY supplier_contact_id = ? DESC, updated_at DESC, supplier_contact_id`,
    )
    .all(ctx.workspaceId, ...ids, root) as { amountRappen: number; currency: string }[];
  return [...new Set(rows.map((r) => r.currency))].map((currency) => ({
    supplierContactId: root,
    amountRappen: Math.max(...rows.filter((r) => r.currency === currency).map((r) => r.amountRappen)),
    currency,
  }));
}

export interface MinimumAdvice {
  minimumRappen: number;
  minimumCurrency: string;
  /** Null: a line has no price, so the net is not known. */
  netRappen: number | null;
  /** Null: not comparable (another currency) or not known (a line without a price). */
  below: boolean | null;
  missingRappen: number | null;
  reason: 'other_currency' | 'price_missing' | null;
}

export function minimumAdviceOf(ctx: WorkspaceContext, supplierContactId: string, currency: string, netRappen: number | null): MinimumAdvice | null {
  if (getSetting<MinimumMode>(ctx, SETTING) === 'off') return null;
  const all = supplierMinimumsOf(ctx, supplierContactId);
  // A person's order is measured by the minimum in its own currency. For any other seat one in another currency still stands:
  // it could give a second contact a small one in the currency of its order and have the two merged.
  const other = stops(ctx) && !personActs(ctx) ? all.find((x) => x.currency !== currency) : undefined;
  const m = other ?? all.find((x) => x.currency === currency) ?? all[0];
  if (m === undefined) return null;
  const said = { minimumRappen: m.amountRappen, minimumCurrency: m.currency, netRappen };
  if (m.currency !== currency) return { ...said, below: null, missingRappen: null, reason: 'other_currency' };
  if (netRappen === null) return { ...said, below: null, missingRappen: null, reason: 'price_missing' };
  const missing = m.amountRappen - netRappen;
  return { ...said, below: missing > 0, missingRappen: missing > 0 ? missing : 0, reason: null };
}

/** The net of a stored order in its currency; null while a line has no price. */
export function netKnownOf(ctx: WorkspaceContext, po: PoRow): number | null {
  return readPoLines(ctx, po.id).some(priceIsUnknown) ? null : po.total_rappen;
}

export function isBlanketOrder(po: PoRow): boolean {
  return (po as PoRow & { kind?: string }).kind === 'blanket';
}

export interface BelowMinimumAsk {
  /** Send this order although it is not at the minimum. A person's word, once. */
  belowMinimum?: boolean;
  overrideReason?: string;
}

function refusalOf(po: PoRow, advice: MinimumAdvice): Result {
  // No amounts: whoever may not see cost prices may still send. `po_advice` says them to who may.
  return err('below_supplier_minimum', { poId: po.id, reason: advice.reason ?? 'below', override: 'person_only', setting: SETTING });
}

interface OverrideColumns {
  minimum_override_reason?: string | null;
  minimum_override_at?: string | null;
  minimum_override_by?: string | null;
}

/** When, by whom and why the order went out below the minimum; null when it did not. */
export function sentBelowMinimumView(po: PoRow): { at: string; by: string | null; reason: string | null } | null {
  const o = po as PoRow & OverrideColumns;
  return o.minimum_override_at ? { at: o.minimum_override_at, by: o.minimum_override_by ?? null, reason: o.minimum_override_reason ?? null } : null;
}

/**
 * `po_send` while the minimum stops: a draft that is not at the minimum for certain (below it, in another currency, or with
 * a net nobody knows) is refused, unless a person says `belowMinimum: true` for this order. The word is audited and its
 * reason stays on the order; `refuse_reason` asks for one. Null: send it. An agreement orders no goods; its call-offs do.
 */
export function minimumRefusal(ctx: WorkspaceContext, po: PoRow, ask: BelowMinimumAsk): Result | null {
  if (po.status !== 'draft' || isBlanketOrder(po) || !stops(ctx)) return null;
  const advice = minimumAdviceOf(ctx, po.supplier_contact_id, po.currency, netKnownOf(ctx, po));
  if (advice === null || advice.below === false) return null;
  if (ask.belowMinimum !== true || !personActs(ctx)) return refusalOf(po, advice);
  if (ask.overrideReason !== undefined && ask.overrideReason !== null && typeof ask.overrideReason !== 'string') return err('invalid_input', { field: 'overrideReason' });
  const said = (ask.overrideReason ?? '').trim();
  if (said === '' && getSetting<MinimumMode>(ctx, SETTING) === 'refuse_reason') return err('reason_required', { poId: po.id, field: 'overrideReason', setting: SETTING });
  if (said.length > REASON_MAX) return err('text_too_long', { field: 'overrideReason', max: REASON_MAX });
  const now = ctx.clock.now();
  ctx.store.db
    .prepare('UPDATE purchase_order SET minimum_override_reason = ?, minimum_override_at = ?, minimum_override_by = ? WHERE workspace_id = ? AND id = ?')
    .run(said === '' ? null : said, now, ctx.actor ?? null, ctx.workspaceId, po.id);
  ctx.audit.record({ entityKind: 'po', entityId: po.id, action: 'override_order_minimum', actor: ctx.actor, at: now });
  return null;
}

/**
 * `po_amendment_apply` while the minimum stops: a change that makes a sent order smaller, and leaves it below the minimum,
 * is a person's. Otherwise a seat that is no person would send a large order and shrink it afterwards.
 */
export function minimumAmendmentRefusal(ctx: WorkspaceContext, po: PoRow, deltaRappen: number): Result | null {
  if (deltaRappen >= 0 || isBlanketOrder(po) || !stops(ctx) || personActs(ctx)) return null;
  const known = netKnownOf(ctx, po);
  const advice = minimumAdviceOf(ctx, po.supplier_contact_id, po.currency, known === null ? null : known + deltaRappen);
  return advice === null || advice.below === false ? null : refusalOf(po, advice);
}

export interface SupplierMinimumSetInput {
  supplierContactId?: string;
  /** Null takes the minimum away. */
  amountRappen?: number | null;
  currency?: string;
  idempotencyKey?: string;
}

export function supplierMinimumSet(ctx: WorkspaceContext, input: SupplierMinimumSetInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const run = (): Result => {
    // An id this company does not have resolves to itself, so its existence is asked first (§H-TENANT).
    const contact = contactExists(ctx, input.supplierContactId) ? resolveContactRef(ctx, input.supplierContactId) : null;
    if (contact === null) return err('invalid_reference', { supplierContactId: input.supplierContactId });
    const { amountRappen } = input;
    if (amountRappen === undefined) return err('invalid_input', { field: 'amountRappen' });
    const db = ctx.store.db;
    const ids = mergeIdentityRows(ctx, contact.id);
    const at = ctx.clock.now();
    const stored = db
      .prepare(`SELECT amount_rappen AS amountRappen, currency FROM supplier_order_minimum WHERE workspace_id = ? AND supplier_contact_id IN (${ids.map(() => '?').join(', ')})`)
      .all(ctx.workspaceId, ...ids) as { amountRappen: number; currency: string }[];
    const personOnly = stored.length > 0 && stops(ctx) && !personActs(ctx) ? err('person_only', { supplierContactId: contact.id, setting: SETTING, reason: 'while the minimum stops an order, only a person lowers it, takes it away or changes its currency' }) : null;
    if (amountRappen === null) {
      if (personOnly !== null) return personOnly;
      // The whole party: a row left on a merged contact would come back as the minimum somebody just took away.
      db.prepare(`DELETE FROM supplier_order_minimum WHERE workspace_id = ? AND supplier_contact_id IN (${ids.map(() => '?').join(', ')})`).run(ctx.workspaceId, ...ids);
      ctx.audit.record({ entityKind: 'supplier_order_minimum', entityId: contact.id, action: 'delete', actor: ctx.actor, at });
      return ok({ supplierContactId: contact.id, minimum: null });
    }
    if (typeof amountRappen !== 'number' || !Number.isSafeInteger(amountRappen) || amountRappen <= 0) return err('invalid_input', { field: 'amountRappen' });
    const currency = input.currency ?? 'CHF';
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency' });
    if (personOnly !== null && stored.some((m) => m.currency !== currency || m.amountRappen > amountRappen)) return personOnly;
    // One row per supplier from here on: a higher one left on a merged contact would still count.
    db.prepare(`DELETE FROM supplier_order_minimum WHERE workspace_id = ? AND supplier_contact_id <> ? AND supplier_contact_id IN (${ids.map(() => '?').join(', ')})`).run(ctx.workspaceId, contact.id, ...ids);
    db.prepare(
      `INSERT INTO supplier_order_minimum (workspace_id, supplier_contact_id, currency, amount_rappen, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, supplier_contact_id)
       DO UPDATE SET currency = excluded.currency, amount_rappen = excluded.amount_rappen, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(ctx.workspaceId, contact.id, currency, amountRappen, at, ctx.actor ?? null);
    ctx.audit.record({ entityKind: 'supplier_order_minimum', entityId: contact.id, action: 'update', actor: ctx.actor, at });
    return ok({ supplierContactId: contact.id, minimum: { amountRappen, currency } });
  };
  return runTx(ctx, 'supplier_minimum_set', input.idempotencyKey, run);
}

/** Every supplier with a minimum (one: `supplierContactId`), a merged supplier under its survivor, one row per currency. */
export function supplierMinimumList(ctx: WorkspaceContext, input: { supplierContactId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const only = typeof input.supplierContactId === 'string' && input.supplierContactId !== '' ? input.supplierContactId : null;
  const stored = ctx.store.db.prepare('SELECT supplier_contact_id AS id FROM supplier_order_minimum WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string }[];
  const roots = new Set((only === null ? stored.map((r) => r.id) : [only]).map((id) => resolveContactRef(ctx, id)?.id).filter((id): id is string => id !== undefined));
  const name = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
  const minimums = [...roots]
    .flatMap((id) => supplierMinimumsOf(ctx, id))
    .map((m) => ({ ...m, supplierName: (name.get(ctx.workspaceId, m.supplierContactId) as { name: string } | undefined)?.name ?? null }))
    .sort((a, b) => (a.supplierName ?? '').localeCompare(b.supplierName ?? '') || (a.supplierContactId < b.supplierContactId ? -1 : 1));
  return ok({ minimums });
}
