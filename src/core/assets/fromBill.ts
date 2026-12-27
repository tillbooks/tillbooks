/**
 * D241 an-acq-from-bill and an-acq-auto-draft: a supplier bill line on an asset account (15xx) becomes
 * an asset in one step, without a second posting. The bill (A17, area 07) is read through the seam in
 * `billSeam.ts`; nothing here writes to a bill.
 *
 *  - `assetCapitaliseFromBill` creates the asset from the bill (purchase date, cost, supplier, input
 *    tax, the bill as purchase document) and acquires it by ADOPTING the bill's own entry: the cost
 *    account was debited once, by the bill, and stays debited once.
 *  - `assetDraftsFromBills` (setting `assets.draft_from_bill`, off by default) lays a draft asset for
 *    every posted bill line on an asset account that no asset has taken up yet.
 *
 * Idempotent: each composite derives the keys of its two steps from its own key, so a replay replays
 * both and posts nothing twice. §H-TENANT holds through the seam and the master verbs.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createAsset } from './master.js';
import { resolveContactRef } from '../sales/contact.js';
import { assetAcquire } from './acquisition.js';
import { billAssetDebit, billCandidates, billInputTaxShare, isVendorBill } from './billSeam.js';
import { getSetting } from '../settings/settings.js';

export interface CapitaliseFromBillInput {
  billId?: string;
  categoryId?: string;
  name?: string;
  /** The part of the bill line this asset takes; default the whole open amount. */
  amountRappen?: number;
  idempotencyKey?: string;
  [field: string]: unknown;
}

function categoryAccount(ctx: WorkspaceContext, categoryId: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT gl_asset_account_id FROM asset_category WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, categoryId) as { gl_asset_account_id: string } | undefined;
  return row?.gl_asset_account_id;
}

export function assetCapitaliseFromBill(ctx: WorkspaceContext, input: CapitaliseFromBillInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // Replay before any state-dependent guard: the bill line is taken up after the first call.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_capitalise_from_bill');
  if (replayed !== undefined) return replayed;
  const billId = typeof input.billId === 'string' ? input.billId : '';
  if (billId.length === 0 || !isVendorBill(ctx, billId)) return err('not_found', { billId: input.billId });
  const categoryId = typeof input.categoryId === 'string' ? input.categoryId : '';
  const account = categoryId.length > 0 ? categoryAccount(ctx, categoryId) : undefined;
  if (account === undefined) return err('not_found', { categoryId: input.categoryId });
  const debit = billAssetDebit(ctx, billId, account);
  if (debit === undefined) return err('bill_not_on_asset_account', { billId, accountId: account });
  const open = debit.debitRappen - debit.adoptedRappen;
  const amount = input.amountRappen ?? open;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return err('invalid_input', { field: 'amountRappen' });
  if (open <= 0) return err('bill_already_capitalised', { billId, entryId: debit.entryId });
  if (amount > open) return err('amount_exceeds_bill_line', { billId, openRappen: open, amountRappen: amount });

  // an-acq-vat: the bill claimed the Vorsteuer; the asset records the share of its own line for the Zeitwert.
  const inputTax = billInputTaxShare(debit, amount);

  const { billId: _b, categoryId: _c, amountRappen: _a, idempotencyKey: _k, ...fields } = input;
  void _b; void _c; void _a; void _k;
  // What the bill claims on the account decides, also where this asset's share is zero; a stated tax counts only without it.
  if (debit.parts.some((p) => p.tax > 0)) delete fields.inputTaxRappen;
  try {
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_capitalise_from_bill', () => {
  // K1: the inner keys are minted, so no caller can pre-claim them; this verb's own key replays the whole.
  const inner = ctx.ids.next('acfb');
  const created = createAsset(ctx, {
    ...fields,
    categoryId,
    name: typeof input.name === 'string' && input.name.trim().length > 0 ? input.name : `Anlage aus Rechnung ${billId}`,
    acquisitionDate: debit.billDate,
    acquisitionCostRappen: amount,
    // C00: a merged supplier resolves to its survivor, so the new asset never names a tombstone.
    supplierContactId: resolveContactRef(ctx, debit.contactId)?.id ?? debit.contactId,
    purchaseDocumentType: 'vendor_bill',
    purchaseDocumentId: billId,
    ...(inputTax > 0 ? { inputTaxRappen: inputTax } : {}),
    idempotencyKey: JSON.stringify(['asset_capitalise_from_bill', inner, 'create']),
  });
  if (!created.ok) throw new FromBillAbort(created);
  const asset = created.asset as { id: string };
  const acquired = assetAcquire(ctx, {
    assetId: asset.id,
    date: debit.billDate,
    acquisitionCostRappen: amount,
    source: 'vendor_bill',
    sourceDocumentId: billId,
    capitaliseBelowThreshold: true,
    capitaliseBelowThresholdReason: 'capitalised from a bill already booked on an asset account',
    idempotencyKey: JSON.stringify(['asset_capitalise_from_bill', inner, 'acquire']),
  });
  if (!acquired.ok) throw new FromBillAbort(acquired);
  return ok({ asset: acquired.asset, transaction: acquired.transaction, billId, entryId: debit.entryId, adoptedBillEntry: true });
  });
  } catch (e) {
    if (e instanceof FromBillAbort) return e.result;
    throw e;
  }
}

/** Thrown inside the remembered write so a refused second step rolls the first one back too. */
class FromBillAbort extends Error {
  constructor(public readonly result: Result) {
    super('from_bill_abort');
  }
}

export function assetBillCandidates(ctx: WorkspaceContext): Result {
  const candidates = billCandidates(ctx);
  return ok({ candidates, total: candidates.length });
}

export function assetDraftsFromBills(ctx: WorkspaceContext, input: { idempotencyKey?: string; override?: boolean }): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (getSetting<boolean>(ctx, 'assets.draft_from_bill') !== true && input.override !== true) {
    return err('setting_off', { setting: 'assets.draft_from_bill' });
  }
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_drafts_from_bills');
  if (replayed !== undefined) return replayed;
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_drafts_from_bills', () => {
    const drafts: unknown[] = [];
    const skipped: { billId: string; accountId: string; reason: string }[] = [];
    for (const c of billCandidates(ctx)) {
      const cat = ctx.store.db
        .prepare('SELECT id FROM asset_category WHERE workspace_id = ? AND gl_asset_account_id = ? AND active = 1 ORDER BY code LIMIT 1')
        .get(ctx.workspaceId, c.accountId) as { id: string } | undefined;
      if (cat === undefined) {
        skipped.push({ billId: c.billId, accountId: c.accountId, reason: 'no_active_category' });
        continue;
      }
      const made = createAsset(ctx, {
        categoryId: cat.id,
        name: `Anlage aus Rechnung ${c.billId}`,
        acquisitionDate: c.billDate,
        acquisitionCostRappen: c.openRappen,
        supplierContactId: resolveContactRef(ctx, c.contactId)?.id ?? c.contactId,
        purchaseDocumentType: 'vendor_bill',
        purchaseDocumentId: c.billId,
        // No input tax yet: `asset_acquire` records it for the cost the draft really takes (writeEvent).
      });
      if (made.ok) drafts.push(made.asset);
      else skipped.push({ billId: c.billId, accountId: c.accountId, reason: made.error ?? 'refused' });
    }
    return ok({ drafts, skipped });
  });
}
