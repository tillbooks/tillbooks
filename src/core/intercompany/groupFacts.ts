/**
 * A46 K2 (§4.1d): the seat's own group facts, `groupFactsOf(ctx, onDate, need)`.
 *
 * Company code sometimes needs a fact about its OWN group: whether a line's partner is a member (US-A46.85), the
 * group rate (US-A46.78), the default account of a partner (US-A46.90), whether the company holds or is held
 * (US-A46.88). One function answers all of them, the one chokepoint for `group.depth`:
 *
 * - It reads group tables only (`group_history`, `group_setting`, `ic_partner`, `group_rate`), SELECT only, every
 *   statement bound to `ctx.workspaceId` as the company, or to the one group that company is a member of on
 *   `onDate`. It reads no table of another company and writes nothing: the seat's own view of its group, like the
 *   address on an e-mail.
 * - It answers `null` when no group row names the seat on `onDate`, and when the seat's group reads `group.depth`
 *   below `need`; every caller then behaves as today (D278).
 * - About other companies it answers their ids as members on the date and whether each holds the seat or is held by
 *   it, directly or indirectly (the holder chain of `group_history` on the date, walked up and down; a member on
 *   neither chain, a sister, is `neither`). Never a name, a figure or a row of another company's books.
 */
import type { WorkspaceContext } from '../context.js';
import { settingDef } from '../settings/registry.js';
import { inForceRows } from '../group/structure.js';
import type { HistoryRow } from '../group/port.js';

/** How a member relates to the seat on the date. */
export type GroupRelation = 'holds' | 'held' | 'neither';

/** The seat's own partner row in force (its contact for the partner and the default expense account). */
export interface SeatPartner {
  readonly partnerCompanyId: string;
  readonly contactId: string | null;
  readonly defaultExpenseAccount: string | null;
}

/** A group rate version in force for one (base, quote, as_of): the business key and its content, never seq-free. */
export interface SeatGroupRate {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly asOf: string;
  readonly seq: number;
  readonly period: 'day' | 'month';
  readonly rate: string;
  readonly rateScaled: number;
}

export interface GroupFacts {
  readonly groupId: string;
  readonly depth: string;
  /** The OTHER members of the seat's group on the date, sorted. */
  readonly members: readonly string[];
  /** Per other member: does it hold the seat, is it held by the seat, or neither (a sister). */
  readonly relation: Readonly<Record<string, GroupRelation>>;
  /** The seat's own `ic_partner` rows in force, one per partner. */
  readonly partners: readonly SeatPartner[];
  /** `group.fx_shared_rates` of the group. */
  readonly sharedRates: boolean;
  /** The group rates in force (the highest seq per base, quote and as-of), by as-of. */
  readonly rates: readonly SeatGroupRate[];
}

export type GroupNeed = 'view' | 'intercompany' | 'consolidation';

interface HistoryDbRow {
  seq: number;
  company_workspace_id: string;
  holder_company_id: string;
  valid_from: string;
  valid_to: string | null;
  capital_share_bp: number | null;
  voting_share_bp: number | null;
  method: string;
  tax_rate_bp: number | null;
  set_by: string;
  at: string;
}

function historyOf(r: HistoryDbRow): HistoryRow {
  return {
    seq: r.seq,
    companyWorkspaceId: r.company_workspace_id,
    holderCompanyId: r.holder_company_id,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    capitalShareBp: r.capital_share_bp,
    votingShareBp: r.voting_share_bp,
    method: r.method,
    taxRateBp: r.tax_rate_bp,
    setBy: r.set_by,
    at: r.at,
  };
}

/** The rank of a depth value: the order of the key's own values (off, view, intercompany, consolidation). */
export function depthRank(value: string): number {
  const def = settingDef('group.depth');
  const values = def !== undefined && def.schema.type === 'enum' ? def.schema.values : [];
  return values.indexOf(value);
}

/** The value of a group key in force in `groupId` (its stored value, else the registry default). */
function groupKey(ctx: WorkspaceContext, groupId: string, key: string): string {
  const row = ctx.store.db.prepare('SELECT value_json FROM group_setting WHERE group_id = ? AND key = ?').get(groupId, key) as
    | { value_json: string }
    | undefined;
  if (row !== undefined) {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed === 'string') return parsed;
  }
  const def = settingDef(key);
  return def === undefined ? '' : String(def.default);
}

/** The holders of `company` on `day` (every holder whose row covers the day), itself excluded. */
function holdersOn(history: readonly HistoryRow[], company: string, day: string): string[] {
  return inForceRows(history, company, day)
    .map((r) => r.holderCompanyId)
    .filter((h) => h !== company);
}

/** Every company above `company` on `day`, walking the holder chain to its top (direct and indirect). */
function ancestorsOf(history: readonly HistoryRow[], company: string, day: string): Set<string> {
  const seen = new Set<string>();
  const queue = holdersOn(history, company, day);
  while (queue.length > 0) {
    const next = queue.shift() as string;
    if (seen.has(next) || next === company) continue;
    seen.add(next);
    queue.push(...holdersOn(history, next, day));
  }
  return seen;
}

/**
 * `ic_partner.contact_id` is resolve on read (`CONTACT_REF_CLASSES`, C00 merge): the row is append-only, so a merge
 * cannot re-point it, and the one reader that answers it (this seat's `groupFactsOf`) follows the contact's merge chain
 * in the seat's OWN book (§H-TENANT) to the survivor. The group answers carry no contact id (US-A46.54: the group
 * layer reads no company table). A missing row resolves to itself; the walk is bounded by a seen-set.
 */
export function contactSurvivorIn(ctx: WorkspaceContext, contactId: string | null): string | null {
  if (contactId === null) return null;
  let current = contactId;
  const seen = new Set<string>([current]);
  for (;;) {
    const row = ctx.store.db.prepare('SELECT merged_into_id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, current) as
      | { merged_into_id: string | null }
      | undefined;
    const next = row?.merged_into_id ?? null;
    if (next === null || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
}

/**
 * The seat's own contacts per partner, every one it was ever linked to, the newest first, whatever became of the link or
 * the group since: an invoice of a partner stays that partner's, and one bill, after the link moved or ended (US-A46.94,
 * .97). It opens nothing: a new hand-over or a partner account asks `groupFactsOf`. A company that never linked a partner
 * reads one empty answer.
 */
export function partnerContactsEver(ctx: WorkspaceContext): Map<string, string[]> {
  const rows = ctx.store.db
    .prepare('SELECT partner_company_id, contact_id FROM ic_partner WHERE company_workspace_id = ? AND contact_id IS NOT NULL ORDER BY at DESC, seq DESC')
    .all(ctx.workspaceId) as { partner_company_id: string; contact_id: string }[];
  const ever = new Map<string, string[]>();
  for (const r of rows) {
    const contactId = contactSurvivorIn(ctx, r.contact_id) ?? r.contact_id;
    const of = ever.get(r.partner_company_id) ?? [];
    if (!of.includes(contactId)) of.push(contactId);
    ever.set(r.partner_company_id, of);
  }
  return ever;
}

/** The one group the seat is a member of on `onDate`, with its history: the membership rule, once (US-A46.45). */
function seatGroupOn(ctx: WorkspaceContext, onDate: string): { groupId: string; history: HistoryRow[] } | null {
  const groups = ctx.store.db
    .prepare('SELECT DISTINCT group_id FROM group_history WHERE company_workspace_id = ? ORDER BY group_id')
    .all(ctx.workspaceId) as { group_id: string }[];
  for (const { group_id: groupId } of groups) {
    const history = (
      ctx.store.db
        .prepare(
          `SELECT seq, company_workspace_id, holder_company_id, valid_from, valid_to, capital_share_bp, voting_share_bp,
                  method, tax_rate_bp, set_by, at
             FROM group_history WHERE group_id = ? ORDER BY seq`,
        )
        .all(groupId) as HistoryDbRow[]
    ).map(historyOf);
    // The membership on the day, by the one rule (US-A46.45): a company that left on 30.06 is no member on 01.07.
    if (inForceRows(history, ctx.workspaceId, onDate).length > 0) return { groupId, history };
  }
  return null;
}

/**
 * The id of the seat's group while that group reads `group.depth` `off`, else null. It exists for one question, "may
 * this caller switch it on" (`seatGroupOffAnswer`): a posting hook never asks it, `off` stays today's behaviour (D278).
 */
export function seatGroupAtOff(ctx: WorkspaceContext, onDate: string): string | null {
  const group = seatGroupOn(ctx, onDate);
  return group !== null && groupKey(ctx, group.groupId, 'group.depth') === 'off' ? group.groupId : null;
}

/**
 * THE one company-side read of group facts. `null`: the seat is in no group on `onDate`, or its group is below
 * `need`. Callers ask it only behind their own trigger (a flagged account, the method `group`), so a book with
 * neither reads nothing new.
 */
export function groupFactsOf(ctx: WorkspaceContext, onDate: string, need: GroupNeed): GroupFacts | null {
  const seat = ctx.workspaceId;
  const group = seatGroupOn(ctx, onDate);
  if (group === null) return null;
  const { groupId, history } = group;
  const depth = groupKey(ctx, groupId, 'group.depth');
  if (depthRank(depth) < depthRank(need)) return null;
  const companies = [...new Set(history.map((r) => r.companyWorkspaceId))].filter((c) => c !== seat).sort();
  const members = companies.filter((c) => inForceRows(history, c, onDate).length > 0);
  const above = ancestorsOf(history, seat, onDate);
  const relation: Record<string, GroupRelation> = {};
  for (const c of members) {
    relation[c] = above.has(c) ? 'holds' : ancestorsOf(history, c, onDate).has(seat) ? 'held' : 'neither';
  }
  const partnerRows = ctx.store.db
    .prepare(
      `SELECT partner_company_id, seq, contact_id, default_expense_account FROM ic_partner
        WHERE group_id = ? AND company_workspace_id = ? ORDER BY partner_company_id, seq`,
    )
    .all(groupId, seat) as { partner_company_id: string; seq: number; contact_id: string | null; default_expense_account: string | null }[];
  const latestPartner = new Map<string, SeatPartner>();
  for (const r of partnerRows) {
    // C00 merge: the contact is resolve on read, followed to its survivor in the seat's own book.
    latestPartner.set(r.partner_company_id, {
      partnerCompanyId: r.partner_company_id,
      contactId: contactSurvivorIn(ctx, r.contact_id),
      defaultExpenseAccount: r.default_expense_account,
    });
  }
  const rateRows = ctx.store.db
    .prepare(
      `SELECT base_currency, quote_currency, as_of, seq, period, rate, rate_scaled FROM group_rate
        WHERE group_id = ? ORDER BY base_currency, quote_currency, as_of, seq`,
    )
    .all(groupId) as { base_currency: string; quote_currency: string; as_of: string; seq: number; period: 'day' | 'month'; rate: string; rate_scaled: number }[];
  const latestRate = new Map<string, SeatGroupRate>();
  for (const r of rateRows) {
    latestRate.set(`${r.base_currency}|${r.quote_currency}|${r.as_of}`, {
      baseCurrency: r.base_currency,
      quoteCurrency: r.quote_currency,
      asOf: r.as_of,
      seq: r.seq,
      period: r.period,
      rate: r.rate,
      rateScaled: r.rate_scaled,
    });
  }
  return {
    groupId,
    depth,
    members,
    relation,
    partners: [...latestPartner.values()],
    sharedRates: groupKey(ctx, groupId, 'group.fx_shared_rates') === 'on',
    rates: [...latestRate.values()].sort((a, b) => (a.asOf < b.asOf ? -1 : a.asOf > b.asOf ? 1 : 0)),
  };
}
