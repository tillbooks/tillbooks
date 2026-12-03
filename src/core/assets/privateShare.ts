/**
 * D241 an-ch-private-use (US-H01.25, US-H04.15): the private share of a business vehicle, booked per month.
 *
 * The rule the setting carries (ESTV practice for the private use of a company vehicle, MWST-Info 08): a
 * flat share of the net purchase price a month, at least a minimum, VAT included. The defaults are 0.9 %
 * (the asset's `privateShareBp`, 90, suggested by `assets.private_share_bp`) and CHF 150.00
 * (`assets.private_share_min_rappen`); both are settings (D172), because the research left the figures
 * PARTIAL and the owner's Treuhänder decides. In an effektiv book the share is a supply to the owner: the
 * VAT it contains goes to 2200 under `assets.private_share_tax_code` (UST81, Ziffer 200). A Saldo or
 * unregistered book books it without a VAT leg and the result names that (`private_share_vat_by_hand`).
 *
 * The booking (D172 accounts): Dr `assets.private_share_debit_account` (2850 Privatkonto; for a company the
 * employee side is the Lohn area's, so a GmbH points it at its own account) / Cr
 * `assets.private_share_credit_account` (6200, the vehicle costs are reduced by the share).
 *
 * Money path:
 * - **Off by default** (`assets.private_use`), and only an asset flagged with a share (`privateShareBp`
 *   above 0) is charged.
 * - **Idempotent on rows**: a month booked for an asset is never booked again while its posting stands
 *   (the plan skips it, inside the write transaction); a replayed key returns the first result.
 * - **Append-only**: posting, line and reversal rows are immutable (triggers); the undo is
 *   `asset_private_share_reverse`, a reversing entry plus a reversal row, the original stays.
 * - **§H-TENANT**: every read and write runs under `ctx.workspaceId`.
 * - The entry's source is `asset_private_share`, owned by the reverse verb, so a raw `reverse_entry`
 *   cannot strand the rows.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { postEntry } from '../ledger/postEntry.js';
import { reverseOwnedEntry, PRIVATE_SHARE_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { computeLineTax } from '../vat/applyVat.js';
import { parseRunPeriod, monthsFrom } from './depreciationSpan.js';


export const PRIVATE_SHARE_SOURCE = 'asset_private_share';

interface FlaggedAsset {
  id: string;
  number: string;
  name: string;
  acquisition_cost_rappen: number;
  private_share_bp: number;
  start: string;
  /** The disposal date of a disposed vehicle, else null. */
  disposed_at: string | null;
}

export interface PrivateShareLine {
  assetId: string;
  assetNumber: string;
  month: string;
  grossRappen: number;
  taxRappen: number;
}

interface Plan {
  period: string;
  date: string;
  lines: PrivateShareLine[];
  taxCode: string | null;
  debitAccountId: string;
  creditAccountId: string;
  vatAccountId: string | null;
  warnings: { code: string; [k: string]: unknown }[];
}

class PrivateShareAbort extends Error {
  constructor(public readonly result: Result) {
    super('private_share_abort');
  }
}

function accountByNumber(ctx: WorkspaceContext, n: string): string | undefined {
  return (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, n) as { id: string } | undefined)?.id;
}

function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(d).padStart(2, '0')}`;
}

/** Months already booked for an asset by a standing (unreversed) posting. */
function bookedMonths(ctx: WorkspaceContext, assetId: string): Set<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.month AS m FROM asset_private_share_line l
        WHERE l.workspace_id = ? AND l.asset_id = ?
          AND NOT EXISTS (SELECT 1 FROM asset_private_share_reversal r WHERE r.workspace_id = l.workspace_id AND r.post_id = l.post_id)`,
    )
    .all(ctx.workspaceId, assetId) as { m: string }[];
  return new Set(rows.map((r) => r.m));
}

function plan(ctx: WorkspaceContext, input: PrivateShareInput): Plan | Result {
  if (getSetting<boolean>(ctx, 'assets.private_use') !== true) {
    return err('setting_off', { setting: 'assets.private_use', hint: 'switch on the private share of business vehicles first' });
  }
  const range = parseRunPeriod(input.period);
  if (range === undefined) return err('invalid_period', { period: input.period, allowed: ['YYYY-MM', 'YYYY-Qn', 'YYYY'] });
  const exclude = new Set(Array.isArray(input.excludeAssetIds) ? input.excludeAssetIds.filter((x): x is string => typeof x === 'string') : []);
  if (exclude.size > 0 && (typeof input.excludeReason !== 'string' || input.excludeReason.trim().length === 0)) {
    return err('invalid_input', { field: 'excludeReason', reason: 'required_to_leave_a_line_out' });
  }
  const debitAccountId = accountByNumber(ctx, String(getSetting<string>(ctx, 'assets.private_share_debit_account')));
  const creditAccountId = accountByNumber(ctx, String(getSetting<string>(ctx, 'assets.private_share_credit_account')));
  if (debitAccountId === undefined || creditAccountId === undefined) {
    return err('invalid_account', { reason: 'default_not_found', settings: ['assets.private_share_debit_account', 'assets.private_share_credit_account'] });
  }
  const min = getSetting<number>(ctx, 'assets.private_share_min_rappen');
  const minRappen = typeof min === 'number' && min >= 0 ? min : 15_000;
  const ws = ctx.store.db.prepare('SELECT vat_method FROM workspace WHERE id = ?').get(ctx.workspaceId) as { vat_method: string | null } | undefined;
  const warnings: Plan['warnings'] = [];
  let taxCode: string | null = null;
  let vatAccountId: string | null = null;
  if (ws?.vat_method === 'effektiv') {
    taxCode = String(getSetting<string>(ctx, 'assets.private_share_tax_code'));
    vatAccountId = accountByNumber(ctx, '2200') ?? null;
    if (vatAccountId === null) return err('invalid_account', { reason: 'vat_account_not_found', account: '2200' });
  } else if (typeof ws?.vat_method === 'string' && ws.vat_method.length > 0) {
    warnings.push({ code: 'private_share_vat_by_hand', vatMethod: ws.vat_method });
  }
  const assets = ctx.store.db
    .prepare(
      `SELECT id, number, name, acquisition_cost_rappen, private_share_bp,
              COALESCE(NULLIF(depreciation_start_date, ''), acquisition_date) AS start,
              CASE WHEN status = 'disposed' THEN disposed_at ELSE NULL END AS disposed_at
         FROM asset
        WHERE workspace_id = ? AND status IN ('active', 'fully_depreciated', 'disposed')
          AND private_share_bp IS NOT NULL AND private_share_bp > 0
        ORDER BY number`,
    )
    .all(ctx.workspaceId) as FlaggedAsset[];
  const lines: PrivateShareLine[] = [];
  for (const a of assets) {
    if (exclude.has(a.id)) continue;
    const booked = bookedMonths(ctx, a.id);
    const share = Math.max(minRappen, Math.round((a.acquisition_cost_rappen * a.private_share_bp) / 10_000));
    for (const m of monthsFrom(range.start, range.end)) {
      // Held from the start month to the disposal month, both in full (critic 25.11 P3: a disposed
      // vehicle keeps the share of the months it was still used; nothing after it).
      if (m < a.start.slice(0, 7) || booked.has(m)) continue;
      if (a.disposed_at !== null && m > a.disposed_at.slice(0, 7)) continue;
      let tax = 0;
      if (taxCode !== null) {
        const split = computeLineTax(ctx, { amountMinor: share, amountIsGross: true, taxCode, supplyDate: lastDay(m) });
        if (!split.ok) return split;
        tax = split.taxMinor as number;
      }
      lines.push({ assetId: a.id, assetNumber: a.number, month: m, grossRappen: share, taxRappen: tax });
    }
  }
  return { period: range.label, date: lastDay(range.end), lines, taxCode, debitAccountId, creditAccountId, vatAccountId, warnings };
}

export interface PrivateShareInput {
  period?: string;
  /** "I may delete the line before posting" (US-H04.15): leave these assets out, with the reason. */
  excludeAssetIds?: string[];
  excludeReason?: string;
  idempotencyKey?: string;
}

function summary(p: Plan) {
  const total = p.lines.reduce((s, l) => s + l.grossRappen, 0);
  const tax = p.lines.reduce((s, l) => s + l.taxRappen, 0);
  return { period: p.period, date: p.date, lines: p.lines, totalRappen: total, taxRappen: tax, taxCode: p.taxCode, warnings: p.warnings };
}

/** The read: what a post of this period would book. Writes nothing. */
export function assetPrivateSharePreview(ctx: WorkspaceContext, input: PrivateShareInput): Result {
  const p = plan(ctx, input);
  if ('ok' in p) return p;
  return ok({ preview: summary(p) });
}

/** Book the private shares of the period in one entry. Idempotent on the key and on (asset, month). */
export function assetPrivateSharePost(ctx: WorkspaceContext, input: PrivateShareInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_private_share_post');
  if (replayed !== undefined) return replayed;
  const pre = plan(ctx, input);
  if ('ok' in pre) return pre;
  const open = ctx.periods.assertOpen(pre.date);
  if (!open.ok) return open;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_private_share_post', () => {
      // Rebuilt inside the write, so a month another call booked meanwhile is skipped, never booked twice.
      const p = plan(ctx, input);
      if ('ok' in p) throw new PrivateShareAbort(p);
      if (p.lines.length === 0) return ok({ post: null, ...summary(p) });
      const s = summary(p);
      const credit = p.lines.map((l) => ({
        account: p.creditAccountId,
        credit: l.grossRappen - l.taxRappen,
        ...(p.taxCode !== null ? { taxCode: p.taxCode, taxAmount: l.taxRappen } : {}),
      }));
      const posted = postEntry(ctx, {
        date: p.date,
        source: PRIVATE_SHARE_SOURCE,
        description: `Privatanteil Fahrzeuge ${p.period}`,
        idempotencyKey: JSON.stringify(['asset_private_share_entry', ctx.ids.next('apse')]),
        lines: [
          { account: p.debitAccountId, debit: s.totalRappen },
          ...credit,
          ...(p.vatAccountId !== null && s.taxRappen > 0 ? [{ account: p.vatAccountId, credit: s.taxRappen }] : []),
        ],
      });
      if (!posted.ok) throw new PrivateShareAbort(posted);
      const now = ctx.clock.now();
      const postId = ctx.ids.next('apsp');
      ctx.store.db
        .prepare(
          `INSERT INTO asset_private_share_post (id, workspace_id, period, date, journal_entry_id, total_rappen, tax_rappen, created_at, created_by, idempotency_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(postId, ctx.workspaceId, p.period, p.date, posted.entryId, s.totalRappen, s.taxRappen, now, ctx.actor, key);
      const ins = ctx.store.db.prepare(
        'INSERT INTO asset_private_share_line (id, workspace_id, post_id, asset_id, month, gross_rappen, tax_rappen) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const l of p.lines) ins.run(ctx.ids.next('apsl'), ctx.workspaceId, postId, l.assetId, l.month, l.grossRappen, l.taxRappen);
      ctx.audit.record({ entityKind: 'asset_private_share', entityId: postId, action: 'post', actor: ctx.actor, at: now });
      if (Array.isArray(input.excludeAssetIds) && input.excludeAssetIds.length > 0) {
        ctx.audit.record({ entityKind: 'asset_private_share', entityId: postId, action: 'private_share_line_excluded', actor: ctx.actor, at: now });
      }
      return ok({ post: { id: postId, journalEntryId: posted.entryId }, ...s });
    });
  } catch (e) {
    if (e instanceof PrivateShareAbort) return e.result;
    throw e;
  }
}

export interface PrivateShareReverseInput {
  postId?: string;
  date?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** The undo: a reversing entry and a reversal row; the months may then be booked again. */
export function assetPrivateShareReverse(ctx: WorkspaceContext, input: PrivateShareReverseInput): Result {
  const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey : '';
  if (key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_private_share_reverse');
  if (replayed !== undefined) return replayed;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length === 0) return err('invalid_input', { field: 'reason', reason: 'required' });
  const post = ctx.store.db
    .prepare('SELECT id, journal_entry_id, period FROM asset_private_share_post WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, typeof input.postId === 'string' ? input.postId : '') as { id: string; journal_entry_id: string; period: string } | undefined;
  if (post === undefined) return err('not_found', { postId: input.postId });
  const done = ctx.store.db.prepare('SELECT 1 FROM asset_private_share_reversal WHERE workspace_id = ? AND post_id = ?').get(ctx.workspaceId, post.id);
  if (done !== undefined) return err('already_reversed', { postId: post.id });
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_private_share_reverse', () => {
      const reversed = reverseOwnedEntry(
        ctx,
        {
          entryId: post.journal_entry_id,
          ...(typeof input.date === 'string' && input.date.length > 0 ? { date: input.date } : {}),
          description: `Storno Privatanteil Fahrzeuge ${post.period}: ${reason}`,
          idempotencyKey: JSON.stringify(['asset_private_share_reversal', post.id]),
        },
        PRIVATE_SHARE_REVERSAL_OWNER,
      );
      if (!reversed.ok) throw new PrivateShareAbort(reversed);
      const now = ctx.clock.now();
      const id = ctx.ids.next('apsr');
      ctx.store.db
        .prepare('INSERT INTO asset_private_share_reversal (id, workspace_id, post_id, reversal_entry_id, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, post.id, reversed.reversalId, reason, now, ctx.actor);
      ctx.audit.record({ entityKind: 'asset_private_share', entityId: post.id, action: 'reverse', actor: ctx.actor, at: now });
      return ok({ postId: post.id, reversalEntryId: reversed.reversalId });
    });
  } catch (e) {
    if (e instanceof PrivateShareAbort) return e.result;
    throw e;
  }
}

/** The private-share postings of the workspace, newest first, each with its lines and whether it stands. */
export function assetPrivateShareList(ctx: WorkspaceContext, input: { period?: string; includeReversed?: boolean }): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.id, p.period, p.date, p.journal_entry_id, p.total_rappen, p.tax_rappen, p.created_at,
              r.reversal_entry_id, r.reason AS reversal_reason, r.created_at AS reversed_at
         FROM asset_private_share_post p
         LEFT JOIN asset_private_share_reversal r ON r.workspace_id = p.workspace_id AND r.post_id = p.id
        WHERE p.workspace_id = ?${typeof input.period === 'string' && input.period.length > 0 ? ' AND p.period = ?' : ''}
        ORDER BY p.date DESC, p.created_at DESC, p.id DESC`,
    )
    .all(...[ctx.workspaceId, ...(typeof input.period === 'string' && input.period.length > 0 ? [input.period] : [])]) as Record<string, unknown>[];
  const lineStmt = ctx.store.db.prepare(
    `SELECT l.asset_id, a.number, l.month, l.gross_rappen, l.tax_rappen FROM asset_private_share_line l
       JOIN asset a ON a.id = l.asset_id AND a.workspace_id = l.workspace_id
      WHERE l.workspace_id = ? AND l.post_id = ? ORDER BY a.number, l.month`,
  );
  const posts = rows
    .filter((r) => input.includeReversed === true || r.reversal_entry_id === null)
    .map((r) => ({
      id: r.id,
      period: r.period,
      date: r.date,
      journalEntryId: r.journal_entry_id,
      totalRappen: r.total_rappen,
      taxRappen: r.tax_rappen,
      reversed: r.reversal_entry_id !== null,
      reversalEntryId: r.reversal_entry_id ?? null,
      reversalReason: r.reversal_reason ?? null,
      lines: (lineStmt.all(ctx.workspaceId, r.id) as Record<string, unknown>[]).map((l) => ({
        assetId: l.asset_id,
        assetNumber: l.number,
        month: l.month,
        grossRappen: l.gross_rappen,
        taxRappen: l.tax_rappen,
      })),
    }));
  return ok({ posts, total: posts.length });
}
