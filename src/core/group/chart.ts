/**
 * A46 K2 (US-A46.62 to .69, .72, .74, .80): the Konzern chart of accounts, the mapping and the check.
 *
 * Everything written here is a group table (`group_account`, `account_mapping`), versioned by seq per business key
 * and append-only; the version in force is the highest seq. A write whose content equals the version in force writes
 * no row and answers `unchanged: true`. Canonical answers (`groupAccountsAnswer`) carry the business key and the
 * content in force, never `seq`, `set_by` or `at` (§4.0), so a write that changes nothing changes no digest.
 *
 * A company is read only through `gctx.read` (one `audit_log` row per company read, in its own chain); no company
 * table is written.
 */
import { createHash } from 'node:crypto';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { canonicalJson } from '../store/idempotencyArgs.js';
import { bilanzSectionFor, erfolgSectionFor } from '../reports/sections.js';
import type { GroupCtx } from './groupCtx.js';
import type { GroupAccountRow, MappingRow } from './port.js';
import { GROUP_START } from './schema.js';
import { idRefusal } from './resolve.js';
import { isDate, memberDuring, memberSpans } from './structure.js';
import { groupSetting, listValue, needDepth } from './settings.js';
import { effectiveGroupAccount, unmappedBalances } from './consolidate/compute/mapping.js';
import type { AccountFigure, MappingVersion } from './consolidate/compute/mapping.js';

export const GROUP_ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
type GroupAccountType = (typeof GROUP_ACCOUNT_TYPES)[number];
export const GROUP_IC_ROLES = ['receivable', 'payable', 'income', 'expense'] as const;
export const GROUP_ACCOUNT_ROLES = ['retained_earnings', 'annual_result', 'cta', 'fx_rounding', 'ic_difference', 'ic_fx_difference', 'elim_difference'] as const;
/** The roles that live in equity (US-A46.74). */
const EQUITY_ROLES: readonly string[] = ['retained_earnings', 'annual_result', 'cta'];

const NUMBER = /^[0-9A-Za-z.]{1,10}$/;
const NAME_MAX = 120;

/** The translation a Konzern account takes at creation (US-A46.67): Bilanz closing, Erfolg average, equity historical. */
export function defaultTranslation(type: GroupAccountType): string {
  if (type === 'equity') return 'historical';
  return type === 'income' || type === 'expense' ? 'average' : 'closing';
}

/** The OR 959a or 959b position of an account, derived from number and type on every version, never an input. */
export function sectionOf(number: string, type: GroupAccountType): string {
  return type === 'income' || type === 'expense' ? erfolgSectionFor({ number }) : bilanzSectionFor({ number, type });
}

/** One Konzern account in force, canonical: the business key and the content, never seq, set_by or at. */
export interface GroupAccountAnswer {
  number: string;
  nameDe: string;
  nameFr: string | null;
  nameIt: string | null;
  nameEn: string | null;
  type: string;
  section: string;
  icRole: string | null;
  translationType: string;
  role: string | null;
  archived: boolean;
}

function canonical(r: GroupAccountRow): GroupAccountAnswer {
  return {
    number: r.number,
    nameDe: r.nameDe,
    nameFr: r.nameFr,
    nameIt: r.nameIt,
    nameEn: r.nameEn,
    type: r.type,
    section: r.section,
    icRole: r.icRole,
    translationType: r.translationType,
    role: r.role,
    archived: r.archived,
  };
}

/** The versions in force (the highest seq per number) of every Konzern account, by number. */
export function groupAccountsInForce(rows: readonly GroupAccountRow[]): GroupAccountRow[] {
  const latest = new Map<string, GroupAccountRow>();
  for (const r of rows) {
    const seen = latest.get(r.number);
    if (seen === undefined || r.seq > seen.seq) latest.set(r.number, r);
  }
  return [...latest.values()].sort((a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0));
}

/** THE canonical answer of the Konzern chart (what a run records, §4.3): read from `group_account` only. */
export function groupAccountsAnswer(gctx: GroupCtx): GroupAccountAnswer[] {
  return groupAccountsInForce(gctx.port.groupAccounts(gctx.groupId)).map(canonical);
}

/** The digest of a canonical answer (SHA-256 over its canonical JSON). */
export function answerDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function isType(v: unknown): v is GroupAccountType {
  return typeof v === 'string' && (GROUP_ACCOUNT_TYPES as readonly string[]).includes(v);
}

/** Does an intercompany role fit the account type (US-A46.66)? */
function roleFitsType(icRole: string, type: string): boolean {
  if (icRole === 'receivable' || icRole === 'payable') return type === 'asset' || type === 'liability';
  return icRole === type;
}

function optionalName(v: unknown, field: string): { value: string | null } | Result {
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== 'string' || v.length > NAME_MAX) return err('invalid_input', { field, max: NAME_MAX });
  const t = v.trim();
  return { value: t.length === 0 ? null : t };
}

function isResult(v: unknown): v is Result {
  return typeof v === 'object' && v !== null && 'ok' in v;
}

/** The answer of a company's accounts reader, read through the gate. */
interface ReadAccount {
  id: string;
  number: string;
  name: string;
  type: string;
  archived: boolean;
  icAccount?: boolean;
}

/** Read one company's chart through the gate; `undefined` when the caller's reader is not admitted there. */
function companyAccounts(gctx: GroupCtx, company: string): ReadAccount[] | undefined {
  const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies: [company], readers: ['accounts'] });
  if (!opened.ok) return undefined;
  const member = opened.answer.admitted[0];
  if (member === undefined) return undefined;
  const listed = member.accounts();
  if (!listed.ok) return undefined;
  return listed.accounts as ReadAccount[];
}

/**
 * `group_chart_set` (US-A46.62): the first Konzern chart, by default a copy of the parent's non-archived accounts
 * (`group.chart_source`). A copy is a copy: an account the source creates later is not added. A second call while the
 * group has a chart refuses `chart_exists`; after the copy the chart is edited account by account.
 */
export function groupChartSet(gctx: GroupCtx, input: { source?: unknown; fromCompanyId?: unknown }): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  const group = gctx.port.groupById(gctx.groupId);
  if (group === undefined) return idRefusal();
  const source = input.source ?? groupSetting(gctx, 'group.chart_source');
  if (source !== 'parent' && source !== 'member' && source !== 'own') return err('invalid_input', { field: 'source', allowed: ['parent', 'member', 'own'] });
  if (gctx.port.groupAccounts(gctx.groupId).length > 0) return err('invalid_input', { field: 'source', reason: 'chart_exists' });
  if (source === 'own') return ok({ source, copied: 0, companiesRead: 0 });
  const from = source === 'parent' ? group.parentCompanyId : input.fromCompanyId;
  if (typeof from !== 'string' || from.length === 0) return err('invalid_input', { field: 'fromCompanyId' });
  if (source === 'member' && !gctx.port.history(gctx.groupId).some((r) => r.companyWorkspaceId === from)) {
    return err('invalid_input', { field: 'fromCompanyId', reason: 'not_a_member' });
  }
  const accounts = companyAccounts(gctx, from);
  if (accounts === undefined) return idRefusal();
  const at = gctx.clock.now();
  let copied = 0;
  let skipped = 0;
  for (const a of accounts) {
    if (a.archived || !isType(a.type) || !NUMBER.test(a.number)) {
      if (!a.archived) skipped += 1;
      continue;
    }
    gctx.port.insertGroupAccount(gctx.groupId, {
      number: a.number,
      nameDe: a.name.slice(0, NAME_MAX),
      nameFr: null,
      nameIt: null,
      nameEn: null,
      type: a.type,
      section: sectionOf(a.number, a.type),
      icRole: null,
      translationType: defaultTranslation(a.type),
      role: null,
      archived: false,
      setBy: gctx.actor,
      at,
    });
    copied += 1;
  }
  return ok({ source, fromCompanyId: from, copied, ...(skipped > 0 ? { skipped } : {}), companiesRead: 1 });
}

/** `group_account_set` (US-A46.63 to .67, .74): one Konzern account, a new version when its content changes. */
export function groupAccountSet(gctx: GroupCtx, input: Record<string, unknown>): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  const number = input.number;
  if (typeof number !== 'string' || !NUMBER.test(number)) return err('invalid_input', { field: 'number', reason: 'up to 10 characters: digits, letters and .' });
  const inForce = groupAccountsInForce(gctx.port.groupAccounts(gctx.groupId));
  const current = inForce.find((r) => r.number === number);

  const typeIn = input.type ?? current?.type;
  if (!isType(typeIn)) return err('invalid_input', { field: 'type', allowed: [...GROUP_ACCOUNT_TYPES] });
  const type = typeIn;

  let nameDe: string;
  if (input.nameDe === undefined && current !== undefined) nameDe = current.nameDe;
  else {
    if (typeof input.nameDe !== 'string' || input.nameDe.trim().length === 0 || input.nameDe.length > NAME_MAX) {
      return err('invalid_input', { field: 'nameDe', max: NAME_MAX });
    }
    nameDe = input.nameDe.trim();
  }
  const names: Record<'nameFr' | 'nameIt' | 'nameEn', string | null> = { nameFr: null, nameIt: null, nameEn: null };
  for (const field of ['nameFr', 'nameIt', 'nameEn'] as const) {
    if (input[field] === undefined) {
      names[field] = current?.[field] ?? null;
      continue;
    }
    const parsed = optionalName(input[field], field);
    if (isResult(parsed)) return parsed;
    names[field] = parsed.value;
  }

  const icRoleIn = input.icRole === undefined ? (current?.icRole ?? null) : input.icRole;
  if (icRoleIn !== null && (typeof icRoleIn !== 'string' || !(GROUP_IC_ROLES as readonly string[]).includes(icRoleIn))) {
    return err('invalid_input', { field: 'icRole', allowed: [...GROUP_IC_ROLES, null] });
  }
  if (icRoleIn !== null && !roleFitsType(icRoleIn, type)) return err('invalid_input', { field: 'icRole', reason: 'role_does_not_fit_type', type });

  const allowedKinds = listValue(groupSetting(gctx, 'group.fx_rate_types'));
  const translationIn = input.translationType ?? current?.translationType ?? defaultTranslation(type);
  if (typeof translationIn !== 'string' || !allowedKinds.includes(translationIn)) {
    return err('invalid_input', { field: 'translationType', allowed: allowedKinds });
  }

  const roleIn = input.role === undefined ? (current?.role ?? null) : input.role;
  if (roleIn !== null && (typeof roleIn !== 'string' || !(GROUP_ACCOUNT_ROLES as readonly string[]).includes(roleIn))) {
    return err('invalid_input', { field: 'role', allowed: [...GROUP_ACCOUNT_ROLES, null] });
  }
  if (roleIn !== null && EQUITY_ROLES.includes(roleIn) && type !== 'equity') return err('invalid_input', { field: 'role', reason: 'needs_equity', type });

  const archivedIn = input.archived ?? current?.archived ?? false;
  if (typeof archivedIn !== 'boolean') return err('invalid_input', { field: 'archived' });
  // One account in force per role per group (US-A46.74), checked inside the verb's transaction.
  if (roleIn !== null && !archivedIn) {
    const holder = inForce.find((r) => r.number !== number && r.role === roleIn && !r.archived);
    if (holder !== undefined) return err('invalid_input', { field: 'role', reason: 'role_taken', heldBy: holder.number });
  }

  const next: GroupAccountAnswer = {
    number,
    nameDe,
    ...names,
    type,
    section: sectionOf(number, type),
    icRole: icRoleIn,
    translationType: translationIn,
    role: roleIn,
    archived: archivedIn,
  };
  if (current !== undefined && canonicalJson(canonical(current)) === canonicalJson(next)) return ok({ account: next, unchanged: true });
  gctx.port.insertGroupAccount(gctx.groupId, { ...next, setBy: gctx.actor, at: gctx.clock.now() });
  return ok({ account: next, unchanged: false });
}

/** The mapping versions of one company, as the pure rule reads them. */
function versionsOf(rows: readonly MappingRow[], company: string): MappingVersion[] {
  return rows.filter((r) => r.companyWorkspaceId === company);
}

/** The mappings in force per (company, account, valid-from), canonical (no seq, set_by, at). */
export function mappingsAnswer(rows: readonly MappingRow[]): { companyWorkspaceId: string; accountNumber: string; validFrom: string | null; groupAccountNumber: string | null; excluded: boolean }[] {
  const latest = new Map<string, MappingRow>();
  for (const r of rows) latest.set(`${r.companyWorkspaceId}|${r.accountNumber}|${r.validFrom}`, r);
  return [...latest.values()].map((r) => ({
    companyWorkspaceId: r.companyWorkspaceId,
    accountNumber: r.accountNumber,
    validFrom: r.validFrom === GROUP_START ? null : r.validFrom,
    groupAccountNumber: r.groupAccountNumber,
    excluded: r.excluded,
  }));
}

/**
 * `account_mapping_set` (US-A46.68, .69, .72): a company account to a Konzern account from a date (empty: from the
 * start), or excluded. A group row: the company's own `account` table is not changed.
 */
export function accountMappingSet(gctx: GroupCtx, input: Record<string, unknown>): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  const company = input.companyWorkspaceId as string;
  if (typeof input.accountNumber !== 'string' || input.accountNumber.length === 0) return err('invalid_input', { field: 'accountNumber' });
  const accountNumber = input.accountNumber;
  const validFrom = input.validFrom ?? GROUP_START;
  if (!isDate(validFrom)) return err('invalid_input', { field: 'validFrom' });
  const target = input.groupAccountNumber ?? null;
  if (target !== null && (typeof target !== 'string' || target.length === 0)) return err('invalid_input', { field: 'groupAccountNumber' });
  const excluded = input.excluded ?? false;
  if (typeof excluded !== 'boolean') return err('invalid_input', { field: 'excluded' });
  if (!gctx.port.history(gctx.groupId).some((r) => r.companyWorkspaceId === company)) {
    return err('invalid_input', { field: 'companyWorkspaceId', reason: 'not_a_member' });
  }
  const chart = groupAccountsInForce(gctx.port.groupAccounts(gctx.groupId)).filter((r) => !r.archived);
  if (target !== null && !chart.some((r) => r.number === target)) return err('not_found', { field: 'groupAccountNumber', number: target });
  const accounts = companyAccounts(gctx, company);
  if (accounts === undefined) return idRefusal();
  const account = accounts.find((a) => a.number === accountNumber);
  if (account === undefined) return err('not_found', { field: 'accountNumber', number: accountNumber });
  if (excluded) {
    const role = chart.find((r) => r.number === (target ?? accountNumber))?.icRole ?? null;
    if (account.icAccount === true || role !== null) return err('invalid_input', { field: 'excluded', reason: 'ic_account' });
  }
  const rows = gctx.port.mappings(gctx.groupId);
  const sameKey = rows.filter((r) => r.companyWorkspaceId === company && r.accountNumber === accountNumber && r.validFrom === validFrom);
  const inForce = sameKey.at(-1);
  const answer = { companyWorkspaceId: company, accountNumber, validFrom: validFrom === GROUP_START ? null : validFrom, groupAccountNumber: target, excluded };
  if (inForce !== undefined && inForce.groupAccountNumber === target && inForce.excluded === excluded) {
    return ok({ mapping: answer, unchanged: true, companiesRead: 1 });
  }
  gctx.port.insertMapping(gctx.groupId, { companyWorkspaceId: company, accountNumber, validFrom, groupAccountNumber: target, excluded, setBy: gctx.actor, at: gctx.clock.now() });
  return ok({ mapping: answer, unchanged: false, companiesRead: 1 });
}

function yearStart(day: string): string {
  return `${day.slice(0, 4)}-01-01`;
}

/**
 * `group_check` (US-A46.66, .69, .80): the findings before a run, per company. Never refuses on a finding.
 * - `unmapped_balance`: a nonzero closing balance (Bilanz) or movement (Erfolg) whose Konzern account is not in force;
 * - `excluded_balance`: the balance of an excluded account, with its amount, never dropped in silence;
 * - `ic_role_mismatch`: a flagged Konzernkonto whose Konzern account has no role, or a role account booked without the flag.
 * A company the caller is not admitted to is dropped and counted, never named.
 */
export function groupCheck(gctx: GroupCtx, input: { periodStart?: unknown; periodEnd?: unknown }): Result {
  const periodEnd = input.periodEnd ?? gctx.today();
  if (!isDate(periodEnd)) return err('invalid_input', { field: 'periodEnd' });
  const periodStart = input.periodStart ?? yearStart(periodEnd);
  if (!isDate(periodStart) || periodStart > periodEnd) return err('invalid_input', { field: 'periodStart' });
  const history = gctx.port.history(gctx.groupId);
  const companies = [...new Set(history.map((r) => r.companyWorkspaceId))].filter((c) => memberDuring(history, c, periodStart, periodEnd)).sort();
  const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies, readers: ['balances', 'accounts'] });
  if (!opened.ok) return opened;
  const chartRows = groupAccountsInForce(gctx.port.groupAccounts(gctx.groupId)).filter((r) => !r.archived);
  const chart = new Set(chartRows.map((r) => r.number));
  const roleOf = new Map(chartRows.map((r) => [r.number, r.icRole]));
  const mappings = gctx.port.mappings(gctx.groupId);
  const findings: Record<string, unknown>[] = [];
  for (const member of opened.answer.admitted) {
    // A company that left during the period is judged on its last day in the group, as `group_report` reads it (O3).
    const lastDay = memberSpans(history, member.company, periodStart, periodEnd).at(-1)!.to;
    const tb = member.balances({ periodStart, periodEnd: lastDay });
    const listed = member.accounts();
    if (!tb.ok || !listed.ok) continue;
    const flagged = new Set((listed.accounts as ReadAccount[]).filter((a) => a.icAccount === true).map((a) => a.number));
    const figures: AccountFigure[] = (tb.rows as { account: { number: string; type: string }; closingMinor: number; debitMinor: number; creditMinor: number }[]).map((r) => ({
      number: r.account.number,
      type: r.account.type,
      closingMinor: r.closingMinor,
      debitMinor: r.debitMinor,
      creditMinor: r.creditMinor,
    }));
    const rows = versionsOf(mappings, member.company);
    for (const f of unmappedBalances(figures, rows, chart, lastDay)) findings.push({ company: member.company, ...f });
    // ic_role_mismatch: the flag and the role must agree, so the two sides cannot drift unseen (US-A46.66).
    for (const number of flagged) {
      const eff = effectiveGroupAccount(rows, number, lastDay);
      if (!eff.excluded && chart.has(eff.groupAccountNumber) && (roleOf.get(eff.groupAccountNumber) ?? null) === null) {
        findings.push({ company: member.company, code: 'ic_role_mismatch', accountNumber: number, groupAccountNumber: eff.groupAccountNumber, reason: 'flag_without_role' });
      }
    }
    for (const f of figures) {
      if (flagged.has(f.number) || f.closingMinor === 0) continue;
      const eff = effectiveGroupAccount(rows, f.number, lastDay);
      if (!eff.excluded && (roleOf.get(eff.groupAccountNumber) ?? null) !== null) {
        findings.push({ company: member.company, code: 'ic_role_mismatch', accountNumber: f.number, groupAccountNumber: eff.groupAccountNumber, reason: 'role_without_flag' });
      }
    }
  }
  return ok({
    periodStart,
    periodEnd,
    findings,
    clean: findings.length === 0,
    hidden: opened.answer.hidden,
    companiesRead: opened.answer.admitted.length,
    chart: chart.size > 0,
  });
}
