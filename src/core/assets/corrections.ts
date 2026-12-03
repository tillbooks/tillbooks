/**
 * D241 slice AN4: corrections with a reason. Each is a setting that is off until the workspace turns it
 * on (the owner's picks mark them "aus als Standard"), and each writes the usual pair: one balanced A02
 * entry and one immutable sub-ledger row naming it. Nothing is edited in place.
 *
 *  - an-ch-extra: an extra depreciation (stille Reserven, OR 960a Abs. 4) or an impairment
 *    (Wertberichtigung, OR 960a Abs. 3), Dr the expense account / Cr the accumulated account, with the
 *    reason on the entry and the row. Never below the residual. Undone through `asset_transaction_reverse`.
 *  - an-meth-change: the method, useful life or degressive rate from a period on, with the reason, one
 *    append-only `asset_method_change` row; the asset's own columns carry the current values and the
 *    run reads them from the next due month (posted months stay as posted).
 *  - an-stamm-split: one asset becomes two; cost and accumulated depreciation move pro rata to the new
 *    asset in one balanced entry (a zero-net pair when both share the accounts) and two rows.
 *
 * §H-TENANT on every read. Idempotent on the caller's key (rememberIdempotent); a replay posts nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { postEntry } from '../ledger/postEntry.js';
import { getSetting } from '../settings/settings.js';
import { DEPRECIATION_METHODS } from './category.js';
import { isMethodEnabled } from './depreciation/service.js';
import { isPeriod, nextPeriod } from './depreciation/engine.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface AssetRow {
  id: string;
  number: string;
  name: string;
  status: string;
  category_id: string;
  acquisition_date: string;
  acquisition_cost_rappen: number;
  residual_value_rappen: number;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  depreciation_method: string;
  useful_life_months: number | null;
  declining_rate_bp: number | null;
  last_depreciation_period: string | null;
  gl_asset_account_id: string;
  gl_accum_depr_account_id: string;
  gl_depr_expense_account_id: string;
  [k: string]: unknown;
}

function readAsset(ctx: WorkspaceContext, id: string): AssetRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AssetRow | undefined;
}

class CorrectionAbort {
  constructor(public readonly result: Result) {}
}

function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof CorrectionAbort) return e.result;
    throw e;
  }
}

/** A switched-off correction may run once with `override: true` and its reason (D172), audited. */
function gate(ctx: WorkspaceContext, setting: string, override: unknown): Result | null {
  if (getSetting<boolean>(ctx, setting) === true) return null;
  if (override === true) return null;
  return err('setting_off', { setting, hint: 'turn the setting on, or pass override: true with the reason' });
}

function reasonOf(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim().slice(0, 200) : null;
}

function mapTxn(ctx: WorkspaceContext, id: string) {
  const r = ctx.store.db.prepare('SELECT * FROM asset_transaction WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as Record<string, unknown>;
  return {
    id: r.id,
    assetId: r.asset_id,
    type: r.type,
    date: r.date,
    deltaCostRappen: r.delta_cost_rappen,
    deltaAccumDeprRappen: r.delta_accum_depr_rappen,
    journalEntryId: r.journal_entry_id,
    description: r.description,
  };
}

function insertTxn(
  ctx: WorkspaceContext,
  row: { assetId: string; type: string; date: string; deltaCost: number; deltaAccum: number; entryId: string; description: string; key: string; sourceType?: string | null; sourceId?: string | null },
): string {
  const id = ctx.ids.next('atxn');
  ctx.store.db
    .prepare(
      `INSERT INTO asset_transaction (
         id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
         proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type,
         source_document_id, description, created_at, created_by, idempotency_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, row.assetId, row.type, row.date, row.deltaCost, row.deltaAccum, row.entryId, row.sourceType ?? null, row.sourceId ?? null, row.description, ctx.clock.now(), ctx.actor, row.key);
  ctx.audit.record({ entityKind: 'asset_transaction', entityId: id, action: 'post', actor: ctx.actor, at: ctx.clock.now() });
  return id;
}

// --- an-ch-extra ----------------------------------------------------------------------------------

export interface ExtraDepreciationInput {
  assetId?: string;
  date?: string;
  amountRappen?: number;
  /** `extra` (stille Reserven, default), `impairment` (Wertberichtigung) or `replacement` (the
   * Ersatzbeschaffung, an-ch-ersatz: the hidden reserves a disposal realised move onto this asset). */
  kind?: string;
  reason?: string;
  expenseAccountId?: string;
  override?: boolean;
  idempotencyKey?: string;
  /** an-ch-ersatz: the disposed asset whose realised reserves this replacement takes (kind `replacement`). */
  replacementOfAssetId?: string;
}

/** an-ch-ersatz: the reserves a disposed asset realised (its live disposal's gain) and what earlier
 * replacements already took from them (live, unreversed). §H-TENANT on every read. */
function replacementReserve(ctx: WorkspaceContext, soldId: string): { gain: number; used: number } | undefined {
  const sold = ctx.store.db.prepare('SELECT id, status FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, soldId) as { id: string; status: string } | undefined;
  if (sold === undefined || sold.status !== 'disposed') return undefined;
  const live = `NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                 AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)`;
  const disposal = ctx.store.db
    .prepare(`SELECT COALESCE(t.gain_loss_rappen, 0) AS g FROM asset_transaction t WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type = 'disposal' AND ${live} ORDER BY t.date DESC LIMIT 1`)
    .get(ctx.workspaceId, soldId) as { g: number } | undefined;
  if (disposal === undefined) return undefined;
  const used = ctx.store.db
    .prepare(`SELECT COALESCE(SUM(t.delta_accum_depr_rappen), 0) AS u FROM asset_transaction t WHERE t.workspace_id = ? AND t.type = 'extra_depreciation' AND t.source_document_type = 'asset' AND t.source_document_id = ? AND ${live}`)
    .get(ctx.workspaceId, soldId) as { u: number };
  return { gain: disposal.g, used: used.u };
}

export function assetExtraDepreciation(ctx: WorkspaceContext, input: ExtraDepreciationInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_extra_depreciation');
  if (replayed !== undefined) return replayed;
  // an-ch-ersatz rides the same switch (US-H06.14: `assets.extra_depreciation` must be on).
  const off = gate(ctx, 'assets.extra_depreciation', input.override);
  if (off !== null) return off;
  const reason = reasonOf(input.reason);
  if (reason === null) return err('invalid_input', { field: 'reason', reason: 'required' });
  const kind = input.kind === undefined ? 'extra' : input.kind;
  if (kind !== 'extra' && kind !== 'impairment' && kind !== 'replacement') {
    return err('invalid_input', { field: 'kind', allowed: ['extra', 'impairment', 'replacement'] });
  }
  const soldId = typeof input.replacementOfAssetId === 'string' && input.replacementOfAssetId.length > 0 ? input.replacementOfAssetId : undefined;
  if ((kind === 'replacement') !== (soldId !== undefined)) {
    return err('invalid_input', { field: 'replacementOfAssetId', reason: kind === 'replacement' ? 'required' : 'only_with_kind_replacement' });
  }
  const asset = typeof input.assetId === 'string' ? readAsset(ctx, input.assetId) : undefined;
  if (asset === undefined) return err('not_found', { assetId: input.assetId });
  let reserve: { gain: number; used: number } | undefined;
  if (soldId !== undefined) {
    if (soldId === asset.id) return err('invalid_reference', { field: 'replacementOfAssetId', reason: 'same_asset' });
    reserve = replacementReserve(ctx, soldId);
    if (reserve === undefined) return err('invalid_reference', { field: 'replacementOfAssetId', reason: 'not_a_disposed_asset_of_this_workspace' });
  }
  if (asset.status !== 'active' && asset.status !== 'fully_depreciated') return err('invalid_transition', { assetId: asset.id, status: asset.status });
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!ISO_DATE.test(date)) return err('invalid_input', { field: 'date' });
  if (date < asset.acquisition_date) return err('invalid_input', { field: 'date', reason: 'before_acquisition' });
  const amount = input.amountRappen;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return err('invalid_input', { field: 'amountRappen' });
  const room = asset.net_book_value_rappen - asset.residual_value_rappen;
  if (amount > room) return err('below_residual', { amountRappen: amount, roomRappen: room });
  // an-ch-ersatz: never more than the reserves the disposal realised, less what earlier replacements took
  // (DBG 64 Abs. 1: the hidden reserves move onto the replacement, they are not created).
  if (reserve !== undefined) {
    const left = Math.max(0, reserve.gain - reserve.used);
    if (amount > left) return err('exceeds_replacement_reserve', { amountRappen: amount, reserveRappen: reserve.gain, usedRappen: reserve.used, leftRappen: left });
  }
  let expense = asset.gl_depr_expense_account_id;
  if (typeof input.expenseAccountId === 'string' && input.expenseAccountId.length > 0) {
    const acc = ctx.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.expenseAccountId) as { type: string } | undefined;
    if (acc?.type !== 'expense') return err('invalid_account_type', { field: 'expenseAccountId', expected: 'expense' });
    expense = input.expenseAccountId;
  }
  const open = ctx.periods.assertOpen(date);
  if (!open.ok) return open;
  const label = kind === 'extra' ? 'Zusätzliche Abschreibung' : kind === 'replacement' ? 'Ersatzbeschaffung' : 'Wertberichtigung';
  const description = `${label} ${asset.number}: ${reason}`;
  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_extra_depreciation', () => {
      const posted = postEntry(ctx, {
        date,
        source: 'asset_depreciation',
        description,
        idempotencyKey: JSON.stringify(['asset_extra_depreciation_entry', ctx.ids.next('axde')]),
        lines: [
          { account: expense, debit: amount },
          { account: asset.gl_accum_depr_account_id, credit: amount },
        ],
      });
      if (!posted.ok) throw new CorrectionAbort(posted);
      const txnId = insertTxn(ctx, {
        assetId: asset.id,
        type: kind === 'impairment' ? 'impairment' : 'extra_depreciation',
        date,
        deltaCost: 0,
        deltaAccum: amount,
        entryId: posted.entryId,
        description,
        key: `${key}:extra`,
        ...(soldId !== undefined ? { sourceType: 'asset', sourceId: soldId } : {}),
      });
      const accum = asset.accumulated_depr_rappen + amount;
      const nbv = asset.acquisition_cost_rappen - accum;
      const status = nbv <= asset.residual_value_rappen ? 'fully_depreciated' : asset.status;
      ctx.store.db
        .prepare('UPDATE asset SET accumulated_depr_rappen = ?, net_book_value_rappen = ?, status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(accum, nbv, status, ctx.clock.now(), ctx.workspaceId, asset.id);
      if (input.override === true && getSetting<boolean>(ctx, 'assets.extra_depreciation') !== true) {
        ctx.audit.record({ entityKind: 'asset', entityId: asset.id, action: 'override_extra_depreciation', actor: ctx.actor, at: ctx.clock.now() });
      }
      return ok({ transaction: mapTxn(ctx, txnId), journalEntryId: posted.entryId, accumulatedDeprRappen: accum, netBookValueRappen: nbv, status });
    }),
  );
}

// --- an-meth-change -------------------------------------------------------------------------------

export interface MethodChangeInput {
  assetId?: string;
  effectivePeriod?: string;
  depreciationMethod?: string;
  usefulLifeMonths?: number | null;
  decliningRateBp?: number | null;
  reason?: string;
  override?: boolean;
  idempotencyKey?: string;
}

export function assetMethodChange(ctx: WorkspaceContext, input: MethodChangeInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_method_change');
  if (replayed !== undefined) return replayed;
  const off = gate(ctx, 'assets.method_change', input.override);
  if (off !== null) return off;
  const reason = reasonOf(input.reason);
  if (reason === null) return err('invalid_input', { field: 'reason', reason: 'required' });
  const asset = typeof input.assetId === 'string' ? readAsset(ctx, input.assetId) : undefined;
  if (asset === undefined) return err('not_found', { assetId: input.assetId });
  if (asset.status !== 'active' && asset.status !== 'fully_depreciated') return err('invalid_transition', { assetId: asset.id, status: asset.status });
  if (!isPeriod(input.effectivePeriod)) return err('invalid_period', { field: 'effectivePeriod' });
  const effective = input.effectivePeriod as string;
  // Posted months stay as posted: the change applies from the asset's next due month at the earliest.
  if (asset.last_depreciation_period !== null && effective <= asset.last_depreciation_period) {
    return err('period_already_processed', { effectivePeriod: effective, lastDepreciationPeriod: asset.last_depreciation_period, earliest: nextPeriod(asset.last_depreciation_period) });
  }
  const method = typeof input.depreciationMethod === 'string' && input.depreciationMethod.length > 0 ? input.depreciationMethod : asset.depreciation_method;
  if (!(DEPRECIATION_METHODS as readonly string[]).includes(method)) return err('invalid_method', { depreciationMethod: method });
  if (!isMethodEnabled(ctx, method)) return err('method_disabled', { depreciationMethod: method });
  const life = input.usefulLifeMonths !== undefined ? input.usefulLifeMonths : asset.useful_life_months;
  if (method !== 'none' && (typeof life !== 'number' || !Number.isInteger(life) || life <= 0)) return err('invalid_useful_life', { usefulLifeMonths: life });
  const rate = method === 'declining_balance' ? (input.decliningRateBp !== undefined ? input.decliningRateBp : asset.declining_rate_bp) : null;
  if (method === 'declining_balance' && (typeof rate !== 'number' || !Number.isInteger(rate) || rate < 0)) {
    return err('missing_declining_rate', { field: 'decliningRateBp' });
  }
  if (method === asset.depreciation_method && life === asset.useful_life_months && rate === asset.declining_rate_bp) {
    return err('invalid_input', { reason: 'nothing_changes' });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_method_change', () => {
    const id = ctx.ids.next('amchg');
    ctx.store.db
      .prepare(
        `INSERT INTO asset_method_change (id, workspace_id, asset_id, effective_period, old_method, new_method,
           old_useful_life_months, new_useful_life_months, old_declining_rate_bp, new_declining_rate_bp, reason,
           created_at, created_by, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, asset.id, effective, asset.depreciation_method, method, asset.useful_life_months, method === 'none' ? null : life, asset.declining_rate_bp, rate, reason, ctx.clock.now(), ctx.actor, key);
    // A straight-line asset counts its remaining life from what is left; a fully depreciated asset
    // that gets a longer life is not reopened here (its book value is at residual already).
    ctx.store.db
      .prepare('UPDATE asset SET depreciation_method = ?, useful_life_months = ?, declining_rate_bp = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(method, method === 'none' ? null : life, rate, ctx.clock.now(), ctx.workspaceId, asset.id);
    ctx.audit.record({ entityKind: 'asset', entityId: asset.id, action: 'method_change', actor: ctx.actor, at: ctx.clock.now() });
    return ok({
      change: { id, assetId: asset.id, effectivePeriod: effective, oldMethod: asset.depreciation_method, newMethod: method, oldUsefulLifeMonths: asset.useful_life_months, newUsefulLifeMonths: method === 'none' ? null : life, oldDecliningRateBp: asset.declining_rate_bp, newDecliningRateBp: rate, reason },
      // OR 959c Abs. 1 Ziff. 1: a change of valuation principle belongs in the Anhang.
      anhangNote: true,
    });
  });
}

export function assetMethodChangeList(ctx: WorkspaceContext, input: { assetId?: string }): Result {
  const rows = ctx.store.db
    .prepare(`SELECT * FROM asset_method_change WHERE workspace_id = ?${typeof input.assetId === 'string' ? ' AND asset_id = ?' : ''} ORDER BY created_at, id`)
    .all(...[ctx.workspaceId, ...(typeof input.assetId === 'string' ? [input.assetId] : [])]) as Record<string, unknown>[];
  return ok({
    changes: rows.map((r) => ({ id: r.id, assetId: r.asset_id, effectivePeriod: r.effective_period, oldMethod: r.old_method, newMethod: r.new_method, oldUsefulLifeMonths: r.old_useful_life_months, newUsefulLifeMonths: r.new_useful_life_months, oldDecliningRateBp: r.old_declining_rate_bp, newDecliningRateBp: r.new_declining_rate_bp, reason: r.reason, createdAt: r.created_at })),
  });
}

// --- an-stamm-split -------------------------------------------------------------------------------

export interface SplitInput {
  assetId?: string;
  date?: string;
  /** The cost the NEW asset takes over (Rappen, less than the asset's cost). */
  costRappen?: number;
  name?: string;
  reason?: string;
  override?: boolean;
  idempotencyKey?: string;
}

export function assetSplit(ctx: WorkspaceContext, input: SplitInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_split');
  if (replayed !== undefined) return replayed;
  const off = gate(ctx, 'assets.split', input.override);
  if (off !== null) return off;
  const reason = reasonOf(input.reason) ?? 'Aufteilung';
  const asset = typeof input.assetId === 'string' ? readAsset(ctx, input.assetId) : undefined;
  if (asset === undefined) return err('not_found', { assetId: input.assetId });
  if (asset.status !== 'active' && asset.status !== 'fully_depreciated') return err('invalid_transition', { assetId: asset.id, status: asset.status });
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!ISO_DATE.test(date) || date < asset.acquisition_date) return err('invalid_input', { field: 'date' });
  const part = input.costRappen;
  if (typeof part !== 'number' || !Number.isSafeInteger(part) || part <= 0 || part >= asset.acquisition_cost_rappen) {
    return err('invalid_input', { field: 'costRappen', reason: 'between_zero_and_cost' });
  }
  const open = ctx.periods.assertOpen(date);
  if (!open.ok) return open;
  // The new asset's share of accumulated depreciation and residual, pro rata to cost, one rounding each.
  const share = (v: number) => Math.round((v * part) / asset.acquisition_cost_rappen);
  const accumPart = share(asset.accumulated_depr_rappen);
  const residualPart = share(asset.residual_value_rappen);
  const name = typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : `${asset.name} (Teil)`;
  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_split', () => {
      const newId = ctx.ids.next('asset');
      const now = ctx.clock.now();
      const count = (ctx.store.db.prepare('SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number }).n;
      let seq = count + 1;
      let number = `FA-${String(seq).padStart(4, '0')}`;
      while (ctx.store.db.prepare('SELECT 1 FROM asset WHERE workspace_id = ? AND lower(number) = lower(?)').get(ctx.workspaceId, number) !== undefined) {
        seq += 1;
        number = `FA-${String(seq).padStart(4, '0')}`;
      }
      // The new asset copies the baseline (accounts, method, life, start) of the original.
      const cols = ctx.store.db.prepare('PRAGMA table_info(asset)').all() as { name: string }[];
      const copy = cols.map((c) => c.name).filter((c) => !['id', 'number', 'name', 'acquisition_cost_rappen', 'residual_value_rappen', 'accumulated_depr_rappen', 'net_book_value_rappen', 'created_at', 'updated_at', 'created_by', 'description', 'barcode', 'serial_number'].includes(c));
      ctx.store.db
        .prepare(
          `INSERT INTO asset (id, number, name, acquisition_cost_rappen, residual_value_rappen, accumulated_depr_rappen,
             net_book_value_rappen, created_at, updated_at, created_by, ${copy.join(', ')})
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${copy.join(', ')} FROM asset WHERE workspace_id = ? AND id = ?`,
        )
        .run(newId, number, name, part, residualPart, accumPart, part - accumPart, now, now, ctx.actor, ctx.workspaceId, asset.id);
      const lines: { account: string; debit?: number; credit?: number }[] = [
        { account: asset.gl_asset_account_id, debit: part },
        { account: asset.gl_asset_account_id, credit: part },
      ];
      if (accumPart > 0) {
        lines.push({ account: asset.gl_accum_depr_account_id, debit: accumPart }, { account: asset.gl_accum_depr_account_id, credit: accumPart });
      }
      const posted = postEntry(ctx, {
        date,
        source: 'asset_acquisition',
        description: `Aufteilung ${asset.number} in ${number}: ${reason}`,
        idempotencyKey: JSON.stringify(['asset_split_entry', ctx.ids.next('asse')]),
        lines,
      });
      if (!posted.ok) throw new CorrectionAbort(posted);
      const out = insertTxn(ctx, { assetId: asset.id, type: 'split_out', date, deltaCost: -part, deltaAccum: -accumPart, entryId: posted.entryId, description: `Aufteilung in ${number}: ${reason}`, key: `${key}:out`, sourceType: 'asset', sourceId: newId });
      const inn = insertTxn(ctx, { assetId: newId, type: 'split_in', date, deltaCost: part, deltaAccum: accumPart, entryId: posted.entryId, description: `Aufteilung aus ${asset.number}: ${reason}`, key: `${key}:in`, sourceType: 'asset', sourceId: asset.id });
      ctx.store.db
        .prepare(
          `UPDATE asset SET acquisition_cost_rappen = acquisition_cost_rappen - ?, residual_value_rappen = residual_value_rappen - ?,
                  accumulated_depr_rappen = accumulated_depr_rappen - ?, net_book_value_rappen = net_book_value_rappen - ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(part, residualPart, accumPart, part - accumPart, now, ctx.workspaceId, asset.id);
      return ok({
        original: { assetId: asset.id, transaction: mapTxn(ctx, out) },
        created: { assetId: newId, number, transaction: mapTxn(ctx, inn) },
        journalEntryId: posted.entryId,
      });
    }),
  );
}
