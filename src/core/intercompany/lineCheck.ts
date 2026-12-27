/**
 * A46 K2 (US-A46.84 to .87): the Konzernkonto line check, called by `previewPostingLines` only, so the post, the
 * preview and the pre-draft screen judge a line the same way.
 *
 * A book with no flagged account reads nothing new: the check reads the line accounts' two group columns once
 * (the preview already reads the same rows) and returns at once when none is flagged. Only then does it ask
 * `groupFactsOf(ctx, date, 'intercompany')`; below that depth every hook is inert (D278, no prison): no stamp, no
 * warning, no refusal, except a partner the caller names, which is refused rather than stored unverified.
 *
 * What binds whom (r7): the partner's validity and the `per_partner` stamp bind every writer; `group.ic_partner_on_line`
 * and `group.ic_manual_posting` judge the MANUAL door only (`manual`, decided by the caller from `MANUAL_DOOR` by
 * identity, never from the source or the scope). A reversal is never refused: it carries the partner of the line it
 * mirrors.
 */
import { err } from '../result.js';
import type { Err } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { groupFactsOf } from './groupFacts.js';

/** The two fields of a prepared line the check reads; `partner` is stamped in place under `per_partner`. */
export interface IcLine {
  account: string;
  partner: string | null;
}

/** A warning the post answers in `icWarnings` (absent when empty, so today's answer is byte-identical). */
export interface IcWarning {
  readonly code: 'partner_missing' | 'manual_posting';
  readonly line: number;
  readonly account: string;
}

export type IcLineVerdict = { ok: true; warnings: IcWarning[] } | { ok: false; error: Err };

const PARTNER_MAX = 200;

interface AccountIcRow {
  id: string;
  number: string;
  ic_account: number;
  ic_partner_company: string | null;
}

export function icLineCheck(
  ctx: WorkspaceContext,
  date: string,
  lines: IcLine[],
  opts: { readonly manual: boolean; readonly reversal: boolean },
): IcLineVerdict {
  const refuse = (error: Err): IcLineVerdict => ({ ok: false, error });
  const ids = [...new Set(lines.map((l) => l.account))];
  if (ids.length === 0) return { ok: true, warnings: [] };
  const rows = ctx.store.db
    .prepare(
      `SELECT id, number, ic_account, ic_partner_company FROM account
        WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, ...ids) as AccountIcRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));

  // The shape of a named partner, and no partner on an account that is not a Konzernkonto (nothing dropped silently).
  for (const [i, line] of lines.entries()) {
    if (line.partner === null) continue;
    if (typeof line.partner !== 'string' || line.partner.trim().length === 0 || line.partner.length > PARTNER_MAX) {
      return refuse(err('invalid_input', { field: `lines[${i}].partner` }));
    }
    // A reversal mirrors a posted line (US-A46.86 Boundary: allowed under every value): the account may have been
    // unflagged since, and the group lowered to off, so the partner it carried is kept, never judged again.
    if (!opts.reversal && byId.get(line.account)?.ic_account !== 1) {
      return refuse(err('invalid_input', { field: `lines[${i}].partner`, reason: 'not_an_ic_account' }));
    }
  }
  const flagged = lines.map((l, i) => ({ line: l, i, row: byId.get(l.account) })).filter((x) => x.row?.ic_account === 1);
  if (flagged.length === 0) return { ok: true, warnings: [] };

  const facts = groupFactsOf(ctx, date, 'intercompany');
  for (const { line, i } of flagged) {
    // A reversal mirrors a posted line: its partner was valid when posted and stays as it was.
    if (line.partner !== null && !opts.reversal && (facts === null || !facts.members.includes(line.partner))) {
      return refuse(err('unknown_partner', { field: `lines[${i}].partner` }));
    }
  }
  if (facts === null) return { ok: true, warnings: [] };

  // US-A46.87: under `per_partner` the account's one partner is the line's, for every writer.
  if (getSetting<string>(ctx, 'group.ic_account_style') === 'per_partner' && !opts.reversal) {
    for (const { line, i, row } of flagged) {
      const own = row?.ic_partner_company ?? null;
      if (own === null) continue;
      if (line.partner !== null && line.partner !== own) {
        return refuse(err('invalid_input', { field: `lines[${i}].partner`, reason: 'not_the_account_partner' }));
      }
      line.partner = own;
    }
  }

  if (!opts.manual || opts.reversal) return { ok: true, warnings: [] };
  const warnings: IcWarning[] = [];
  const manualPosting = getSetting<string>(ctx, 'group.ic_manual_posting');
  if (manualPosting === 'refuse') {
    return refuse(err('manual_posting_refused', { accounts: [...new Set(flagged.map((f) => f.row?.number ?? ''))] }));
  }
  const onLine = getSetting<string>(ctx, 'group.ic_partner_on_line');
  for (const { line, i, row } of flagged) {
    if (line.partner !== null) continue;
    if (onLine === 'require') return refuse(err('partner_required', { field: `lines[${i}].partner`, account: row?.number }));
    if (onLine === 'warn') warnings.push({ code: 'partner_missing', line: i, account: row?.number ?? '' });
  }
  if (manualPosting === 'warn') for (const { i, row } of flagged) warnings.push({ code: 'manual_posting', line: i, account: row?.number ?? '' });
  return { ok: true, warnings };
}
