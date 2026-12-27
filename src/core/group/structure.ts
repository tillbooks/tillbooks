/**
 * A46 K1 (US-A46.25 to .31, .34, .40): the group registry. Which companies form a group, from and until
 * when, with which shares and which consolidation method. Everything here lives in `GROUP_TABLES` and is
 * written only through the port; nothing writes a company table.
 *
 * Membership is dated and never overwritten (grp-history): every change is a new `group_history` row,
 * and a date range is inclusive on both ends (the day of control is the first day, the last day counts).
 */
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { GroupCtx } from './groupCtx.js';
import type { HistoryRow } from './port.js';
import { GROUP_METHODS, GROUP_METHODS_LATER, GROUP_START } from './schema.js';
import { idRefusal } from './resolve.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real calendar day as YYYY-MM-DD (critic K1 r4 LOW, 19.12.2026): the shape AND the day, so `2026-02-31`
 * is refused. Every group date input asks this one function (`group_set`, `group_member_set`, `group_get`).
 */
export function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function isShare(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

/**
 * THE membership rule (critic K1 r2 finding 1, 19.12.2026). Group history keeps several rows per company,
 * one line per holder (company, holder, dates, shares). For each (company, holder) PAIR the row in force on
 * a day is the pair's latest row by valid-from, then seq, among those starting on or before the day, and it
 * counts only when its [validFrom, validTo] covers the day. A company is a member on a day when ANY of its
 * pairs has a row in force that covers it, so a minority holder whose row ends never ends the membership
 * the parent's open row still carries.
 *
 * Every reader that decides "is a member" asks `memberDuring` or `memberThroughout` (or `inForceRows`, their
 * per-day twin, for the facts shown), over the one per-day pass `daysToAsk`: `validateGroupHistory` (the one
 * judge of every group write), `group_get` and `group_report`. No reader picks one row across holders.
 */
function pairRowOn(rows: readonly HistoryRow[], holder: string, day: string): HistoryRow | undefined {
  let best: HistoryRow | undefined;
  for (const r of rows) {
    if (r.holderCompanyId !== holder || r.validFrom > day) continue;
    if (best === undefined || r.validFrom > best.validFrom || (r.validFrom === best.validFrom && r.seq > best.seq)) best = r;
  }
  return best;
}

function covers(row: HistoryRow | undefined, day: string): row is HistoryRow {
  return row !== undefined && row.validFrom <= day && (row.validTo === null || row.validTo >= day);
}

/** Per holder of `company`, the latest row starting on or before `day` (in force or already ended). */
function holderRowsOn(history: readonly HistoryRow[], company: string, day: string): HistoryRow[] {
  const rows = history.filter((r) => r.companyWorkspaceId === company);
  const out: HistoryRow[] = [];
  for (const holder of new Set(rows.map((r) => r.holderCompanyId))) {
    const row = pairRowOn(rows, holder, day);
    if (row !== undefined) out.push(row);
  }
  return out;
}

/** The rows of `company` in force on `day`, one per holder whose row covers the day. Empty: not a member. */
export function inForceRows(history: readonly HistoryRow[], company: string, day: string): HistoryRow[] {
  return holderRowsOn(history, company, day).filter((r) => covers(r, day));
}

/** The day `by` days after `day` (YYYY-MM-DD), in UTC; years below 100 stay as written (no 19xx mapping). */
function shiftDay(day: string, by: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d + by);
  const pad = (n: number, w: number): string => String(n).padStart(w, '0');
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}

/**
 * THE per-day pass (critic K1 r3 LOW 2, 19.12.2026): the days of [start, end] worth asking about `company`.
 * Its rows in force change only on a valid-from (a pair's latest row) and on the day after a valid-to (a row
 * stops covering), so between two of these days every answer of `inForceRows` stays the same. Every reader
 * that asks "on some day" (`memberDuring`), "on every day" (`memberThroughout`) or sums per day (the share
 * sum) walks exactly these days.
 */
export function daysToAsk(history: readonly HistoryRow[], company: string, start: string, end: string): string[] {
  const days = new Set([start]);
  for (const r of history) {
    if (r.companyWorkspaceId !== company) continue;
    if (r.validFrom > start && r.validFrom <= end) days.add(r.validFrom);
    if (r.validTo !== null && r.validTo >= start && r.validTo < end) days.add(shiftDay(r.validTo, 1));
  }
  return [...days].sort();
}

/** Is `company` a member on some day of [start, end]? Both ends inclusive (US-A46.28, .29). */
export function memberDuring(history: readonly HistoryRow[], company: string, start: string, end: string): boolean {
  if (end < start) return false;
  return daysToAsk(history, company, start, end).some((day) => inForceRows(history, company, day).length > 0);
}

/**
 * The days of [start, end] on which `company` is a member, as whole spans in order, both ends inclusive (O3,
 * 23.12.2026). Its last day is the last span's `to`: a reader of balances reads up to there and no further, so
 * nothing a company booked after its last day counts; what it booked between two spans is in its balance. Empty: not a member on any day.
 */
export function memberSpans(history: readonly HistoryRow[], company: string, start: string, end: string): { from: string; to: string }[] {
  if (end < start) return [];
  const days = daysToAsk(history, company, start, end);
  const spans: { from: string; to: string }[] = [];
  let open: { from: string; to: string } | undefined;
  days.forEach((day, i) => {
    const next = days[i + 1];
    if (inForceRows(history, company, day).length === 0) {
      open = undefined;
      return;
    }
    if (open === undefined) spans.push((open = { from: day, to: day }));
    open.to = next === undefined ? end : shiftDay(next, -1);
  });
  return spans;
}

/** Is `company` a member on EVERY day of [start, end]? Both ends inclusive; an empty range is not. */
export function memberThroughout(history: readonly HistoryRow[], company: string, start: string, end: string): boolean {
  if (end < start) return false;
  return daysToAsk(history, company, start, end).every((day) => inForceRows(history, company, day).length > 0);
}

/** The latest of `rows` by valid-from, then seq. */
function latest(rows: readonly HistoryRow[]): HistoryRow | undefined {
  let best: HistoryRow | undefined;
  for (const r of rows) {
    if (best === undefined || r.validFrom > best.validFrom || (r.validFrom === best.validFrom && r.seq > best.seq)) best = r;
  }
  return best;
}

/** The last day of an open-ended membership. */
const OPEN_END = '9999-12-31';

/** The other groups' dated rows of one company, keyed by group (`GroupPort.companyHistoryOutside`). */
export type OtherGroupRows = (company: string) => Iterable<readonly HistoryRow[]>;

/** The boundary days of `company` over `rows`, from the earliest valid-from on (`daysToAsk`, at most 2n+1). */
function boundaryDays(rows: readonly HistoryRow[], companies: Iterable<string>): string[] {
  let start = GROUP_START;
  for (const r of rows) if (r.validFrom < start) start = r.validFrom;
  const days = new Set<string>();
  for (const company of companies) for (const day of daysToAsk(rows, company, start, OPEN_END)) days.add(day);
  return [...days].sort();
}

/**
 * THE group-history rule (critic K1 r4, 19.12.2026). Every round of K1 found a write path the per-path checks
 * missed, because each check judged one side of one write. So there is one judge: this function, run on the
 * group's FULL history with the change applied, inside the write transaction and before anything is written,
 * by the ONE way a `group_history` row is written (`GroupPort.appendHistory`, which every group write takes:
 * `group_set`'s bootstrap and `group_member_set`). It asks, on every boundary day of the history (the
 * `daysToAsk` set of every company, at most 2n+1 days for n rows, never the calendar):
 *  1. every held row in force (holder not the company) has a holder that is a member that day;
 *  2. on every day any company is a member, the group's parent is a member;
 *  3. a company is in at most one group on any day (its rows in every other group, by the same rule);
 *  4. the capital shares in force in one company sum to at most 100 percent;
 *  5. a company holds itself only as the parent's own membership row.
 * Refusals: 1, 2 and 5 are the holder rule, `invalid_input` on `holderCompanyId`; 3 is `company_in_group`;
 * 4 is `share_out_of_range` on `capitalShareBp`. No answer names a company or a sum: they could carry the
 * facts of companies the caller may not see. `undefined` means the history holds.
 */
export function validateGroupHistory(proposed: readonly HistoryRow[], parent: string, otherGroups: OtherGroupRows): Err | undefined {
  const holderRefusal = err('invalid_input', { field: 'holderCompanyId' });
  // 5. Self-holding only as the parent's own membership row.
  if (proposed.some((r) => r.holderCompanyId === r.companyWorkspaceId && r.companyWorkspaceId !== parent)) return holderRefusal;

  const companies = [...new Set(proposed.map((r) => r.companyWorkspaceId))];
  const days = boundaryDays(proposed, companies);
  const isMember = (company: string, day: string): boolean => inForceRows(proposed, company, day).length > 0;
  const inForce = days.flatMap((day) => companies.flatMap((company) => inForceRows(proposed, company, day).map((row) => ({ day, row }))));

  // 1. Every held row's holder is a member on every day the row is in force.
  const held = inForce.filter(({ row }) => row.holderCompanyId !== row.companyWorkspaceId);
  if (!held.every(({ day, row }) => isMember(row.holderCompanyId, day))) return holderRefusal;

  // 2. On every day any company is a member, the parent is one.
  if (!inForce.every(({ day }) => isMember(parent, day))) return holderRefusal;

  // 4. The capital shares in force in one company sum to at most 100 percent per day.
  const sums = new Map<string, number>();
  for (const { day, row } of inForce) {
    const key = `${day}\u0000${row.companyWorkspaceId}`;
    sums.set(key, (sums.get(key) ?? 0) + (row.capitalShareBp ?? 0));
  }
  if ([...sums.values()].some((sum) => sum > 10000)) return err('share_out_of_range', { field: 'capitalShareBp' });

  // 3. A company is in at most one group on any day: by the same rule, on the boundary days of both histories.
  for (const company of companies) {
    for (const elsewhere of otherGroups(company)) {
      const both = [...proposed, ...elsewhere];
      if (boundaryDays(both, [company]).some((day) => isMember(company, day) && inForceRows(elsewhere, company, day).length > 0)) {
        return err('company_in_group');
      }
    }
  }
  return undefined;
}

export interface MemberSetInput {
  companyWorkspaceId?: unknown;
  holderCompanyId?: unknown;
  validFrom?: unknown;
  validTo?: unknown;
  capitalShareBp?: unknown;
  votingShareBp?: unknown;
  method?: unknown;
  taxRateBp?: unknown;
}

/**
 * `group_member_set`: add a company to the group, or record a dated change of its share, dates or method.
 * A new company never joins by itself (US-A46.40): this verb, under `group.managers`, is the only way in.
 */
export function groupMemberSet(gctx: GroupCtx, input: MemberSetInput): Result {
  // Every id this verb takes (the group, `companyWorkspaceId` with `manage_members` there, `holderCompanyId`
  // or the parent it defaults to) was resolved at the door by the ONE resolver (`resolve.ts`, declared in
  // `group-actions.ts`): an unknown, hidden or not-admitted id never reaches this line, and every check below
  // runs only on companies the caller may see (critic K1 r1 LOW-5, sweep, r2 finding 2).
  const group = gctx.port.groupById(gctx.groupId);
  if (group === undefined) return idRefusal();
  const company = input.companyWorkspaceId;
  if (typeof company !== 'string' || company.length === 0) return err('invalid_input', { field: 'companyWorkspaceId' });
  const holder = input.holderCompanyId ?? group.parentCompanyId;
  if (typeof holder !== 'string' || holder.length === 0) return err('invalid_input', { field: 'holderCompanyId' });
  const joining = !gctx.port.memberRows(gctx.groupId).some((m) => m.companyWorkspaceId === company);

  const validFrom = input.validFrom ?? GROUP_START;
  if (!isDate(validFrom)) return err('invalid_input', { field: 'validFrom' });
  const validTo = input.validTo ?? null;
  if (validTo !== null && !isDate(validTo)) return err('invalid_input', { field: 'validTo' });
  if (validTo !== null && validTo < validFrom) return err('member_dates_invalid', { validFrom, validTo });
  const method = input.method ?? 'full';
  if ((GROUP_METHODS_LATER as readonly unknown[]).includes(method)) return err('invalid_input', { field: 'method', reason: 'statutory_depth_required' });
  if (!(GROUP_METHODS as readonly unknown[]).includes(method)) return err('invalid_input', { field: 'method' });

  const shares: Record<'capitalShareBp' | 'votingShareBp' | 'taxRateBp', number | null> = { capitalShareBp: null, votingShareBp: null, taxRateBp: null };
  for (const key of ['capitalShareBp', 'votingShareBp', 'taxRateBp'] as const) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (!isShare(v)) return err('invalid_input', { field: key });
    if (v < 0 || v > 10000) return err(key === 'taxRateBp' ? 'invalid_input' : 'share_out_of_range', { field: key });
    shares[key] = v;
  }

  const row = {
    companyWorkspaceId: company,
    holderCompanyId: holder,
    validFrom,
    validTo,
    capitalShareBp: shares.capitalShareBp,
    votingShareBp: shares.votingShareBp,
    method: method as string,
    taxRateBp: shares.taxRateBp,
  };
  const history = gctx.port.history(gctx.groupId);
  // The natural key (company, holder, valid-from): the same facts again write no second row, whatever the key.
  const same = history
    .filter((r) => r.companyWorkspaceId === company && r.holderCompanyId === holder && r.validFrom === validFrom)
    .at(-1);
  if (
    same !== undefined &&
    same.validTo === row.validTo &&
    same.capitalShareBp === row.capitalShareBp &&
    same.votingShareBp === row.votingShareBp &&
    same.method === row.method &&
    same.taxRateBp === row.taxRateBp
  ) {
    return ok({ groupId: gctx.groupId, member: { ...same }, unchanged: true });
  }
  // Every rule over the history (the holder rule, the parent, one group per day, the share sum) is judged by
  // the ONE judge, `validateGroupHistory`, on the full history with this row applied, inside the port's only
  // history write. A refusal writes nothing.
  const at = gctx.clock.now();
  const appended = gctx.port.appendHistory(gctx.groupId, group.parentCompanyId, [{ ...row, setBy: gctx.actor, at }]);
  if (!appended.ok) return appended;
  if (joining) {
    gctx.port.insertMember(gctx.groupId, company, 'instance', gctx.actor, at);
  }
  return ok({ groupId: gctx.groupId, member: { ...appended.rows[0] }, unchanged: false });
}

/**
 * The field rule of every group read (critic K1 LOW-3, 19.12.2026): a company the caller's door would hide
 * from `group_report` is never named by `group_get` or `group_history` either, not its id, dates, shares or
 * method; the answer says how many are hidden, as the report does. One rule, `gctx.sees`, which asks the
 * report's own door (`gate.ts`, `admittedReaders`); it opens no company and writes no audit row.
 */
export function namingRule(gctx: GroupCtx, companies: readonly string[]): { named: (company: string) => boolean; hidden: number } {
  const answer = gctx.sees({ actor: gctx.actor, identitySource: gctx.identitySource, companies: [...new Set(companies)] });
  const shown = new Set(answer.shown);
  return { named: (company) => shown.has(company), hidden: answer.hidden };
}

/** `group_get`: the group, its members and the facts in force on `asOf` (default today), named by `namingRule`. */
export function groupGet(gctx: GroupCtx, input: { asOf?: unknown }): Result {
  const group = gctx.port.groupById(gctx.groupId);
  if (group === undefined) return idRefusal();
  const asOf = input.asOf ?? gctx.today();
  if (!isDate(asOf)) return err('invalid_input', { field: 'asOf' });
  const history = gctx.port.history(gctx.groupId);
  const memberRows = gctx.port.memberRows(gctx.groupId);
  const rule = namingRule(gctx, [group.parentCompanyId, ...memberRows.map((m) => m.companyWorkspaceId)]);
  const members = memberRows
    .filter((m) => rule.named(m.companyWorkspaceId))
    .map((m) => {
      // The facts shown are the latest row in force on asOf (any holder, by the one rule); a company that is
      // not a member that day shows its holders' last rows, so the answer says when it left.
      const inForce = inForceRows(history, m.companyWorkspaceId, asOf);
      const row = latest(inForce.length > 0 ? inForce : holderRowsOn(history, m.companyWorkspaceId, asOf));
      return {
        companyWorkspaceId: m.companyWorkspaceId,
        kind: m.kind,
        member: memberDuring(history, m.companyWorkspaceId, asOf, asOf),
        validFrom: row === undefined || row.validFrom === GROUP_START ? null : row.validFrom,
        validTo: row?.validTo ?? null,
        capitalShareBp: row?.capitalShareBp ?? null,
        votingShareBp: row?.votingShareBp ?? null,
        method: row?.method ?? null,
      };
    });
  const shownGroup = { ...group, parentCompanyId: rule.named(group.parentCompanyId) ? group.parentCompanyId : null };
  return ok({ group: shownGroup, asOf, members, hidden: rule.hidden });
}

/**
 * `group_history`: every dated row, in order, named by `namingRule`: a row of a hidden company is left out,
 * a hidden holder is shown as null. A read: no key; its `group_audit` row per call.
 */
export function groupHistory(gctx: GroupCtx): Result {
  const group = gctx.port.groupById(gctx.groupId);
  if (group === undefined) return idRefusal();
  const history = gctx.port.history(gctx.groupId);
  const rule = namingRule(gctx, history.flatMap((r) => [r.companyWorkspaceId, r.holderCompanyId]));
  const rows = history
    .filter((r) => rule.named(r.companyWorkspaceId))
    .map((r) => ({
      ...r,
      holderCompanyId: rule.named(r.holderCompanyId) ? r.holderCompanyId : null,
      validFrom: r.validFrom === GROUP_START ? null : r.validFrom,
    }));
  return ok({ groupId: gctx.groupId, rows, hidden: rule.hidden });
}
