/**
 * Whose order it is and in which currency, worked out once: `po_upsert` writes it, and the card of a waiting one
 * (`taughtPrices.ts`) names it, so the two cannot say different things (D02 section 7e).
 * Reads only. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { readPo } from './poShared.js';
import type { PoRow } from './poShared.js';

export interface SupplierDefaults {
  currency: string | null;
  paymentTermsDays: number | null;
  paymentTermsRule: string | null;
  lang: string | null;
}

export function supplierDefaults(ctx: WorkspaceContext, contactId: string): SupplierDefaults {
  const row = ctx.store.db
    .prepare('SELECT default_currency, payment_terms_days, payment_terms_rule, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { default_currency: string | null; payment_terms_days: number | null; payment_terms_rule: string | null; lang: string | null } | undefined;
  return { currency: row?.default_currency ?? null, paymentTermsDays: row?.payment_terms_days ?? null, paymentTermsRule: row?.payment_terms_rule ?? null, lang: row?.lang ?? null };
}

export interface OrderHead {
  /** An edit never moves an order to another supplier, whatever the call names. */
  supplierContactId: string;
  currency: string;
  /** The agreement the order draws on, and its currency (the agreed prices are in it). */
  blanketId: string | null;
  blanketCurrency: string | null;
  defaults: SupplierDefaults;
}

/**
 * ek-price-currency (e7) and ek-po-currency: a stated currency wins; an edit keeps its own; a call-off takes its
 * agreement's; a NEW order without one takes the supplier's currency under `supplier` (default), else CHF.
 */
export function orderHeadOf(ctx: WorkspaceContext, input: { supplierContactId?: string; currency?: string; blanketId?: string | null }, existing: PoRow | undefined): OrderHead {
  const supplierContactId = existing !== undefined ? existing.supplier_contact_id : (input.supplierContactId as string);
  const defaults = supplierDefaults(ctx, supplierContactId);
  const blanketId = existing !== undefined ? ((existing as PoRow & { blanket_id?: string | null }).blanket_id ?? null) : (input.blanketId ?? null);
  const blanketCurrency = blanketId !== null ? (readPo(ctx, blanketId)?.currency ?? null) : null;
  const usual = getSetting<string>(ctx, 'purchasing.price_currency') === 'supplier' ? defaults.currency : null;
  return { supplierContactId, currency: input.currency ?? existing?.currency ?? blanketCurrency ?? usual ?? 'CHF', blanketId, blanketCurrency, defaults };
}
