/**
 * Lohn L2, US-Q04.23 to .27 and US-Q03.4: THE WAGE-TYPE CATALOGUE, versioned and append-only, in the realm of the
 * book's mode (the shadow file under `handoff`).
 *
 * - The seed (US-Q04.23) is created ONCE, inside the current realm, by the first write of a set-up verb; a read
 *   creates nothing, and turning `payroll.parallel_run` on creates nothing (a setting write never fills a table).
 * - A change is a new VERSION of the type (a flag change opens a new version, US-Q04.24); the number is fixed once
 *   used, the name is free. Nothing is ever deleted: a used type is only retired (`payroll_wagetype_retire`), and a
 *   retired type stays readable (the tables' triggers refuse UPDATE and DELETE).
 * - A new number (`create: true`) needs `payroll.custom_wagetypes = on` (default off: the seed only, US-Q04.25) and is
 *   `wagetype_number_taken` when the number exists; a flat allowance needs `payroll.flat_allowances = on` (default off:
 *   no such type is offered, US-Q03.4).
 * - Flags AHV, ALV, UVG, FAK, KTG, QST; BVG as a list per insurer contract ('all', 'none' or contract ids, Swissdec 6.0.1
 *   §5.1.2); the Lohnausweis Ziffer; the account (`account_unmapped` when the chart does not hold it); a fixed QST
 *   category (HE, ME, NO, SF; anything else `qst_code_unknown`).
 * The seed's Lohnausweis Ziffern and AHV flags follow the ESTV Wegleitung 2026 (Ziffer 1, 2.1, 2.2, 3, 6, 13.2.3) and
 * Merkblatt 2.01 Ziff. 10 and 11 (Stand 1.1.2026), both read 20.12.2026; a seed type whose Ziffer was not read has none
 * (`la_field_unset` at the Lohnausweis, never at the run, US-Q04.24). Every seed value is a default the person edits.
 * Read at fedlex and estv on 22.12.2026 (quotes and links: docs/planning/lane-rulings/lohn-sources-2212.md):
 * - `uvg` is the PREMIUM flag. Child, education and household allowances within the local or industry norm carry no
 *   premium (UVV, SR 832.202, Art. 115 Abs. 1 lit. a, Stand 1.1.2026) though they are insured earnings (Art. 22). What
 *   exceeds the norm is wage and gets a type of its own; a birth or marriage allowance is outside the AHV wage (AHVV
 *   Art. 6 Abs. 2 lit. f) but not named in Art. 115, so the two flags are set one by one, never derived.
 * - `fak` follows the AHV wage (FamZG, SR 836.2, Art. 16 Abs. 2, Stand 1.1.2025), a board fee included.
 * - `la_ziffer` is the tax wage and says nothing of the bases: family allowances are Ziffer 1 (Wegleitung 2026, Rz 15), a
 *   commission too (Rz 16); an irregular one may go under Ziffer 3 (Rz 27), which the person sets on the type.
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { contractOf, insurerRows } from './insurers.js';
import { getSetting } from '../../settings/settings.js';
import { realmRead, realmWrite } from './realm.js';
import type { PayrollRealm, RealmAudit } from './realm.js';
import { INHOUSE_TABLES } from './schema.js';
import { missingReferences, refuseForeignReferences, referenceWarning } from './references.js';
import type { MissingReference } from './references.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'wagetypes')!;

export const WAGETYPE_KINDS = ['cash', 'in_kind', 'flat_allowance'] as const;
export type WagetypeKind = (typeof WAGETYPE_KINDS)[number];
/** The fixed Quellensteuer categories (ESTV record formats 2027, VERIFIED in Q00). */
export const QST_FIXED_CATEGORIES = ['HE', 'ME', 'NO', 'SF'] as const;
export const IN_KIND_RULES = ['car', 'board_lodging'] as const;
const FLAG_NAMES = ['ahv', 'alv', 'uvg', 'fak', 'ktg', 'qst'] as const;
type FlagName = (typeof FLAG_NAMES)[number];

export interface WagetypeRow {
  id: string;
  workspace_id: string;
  number: string;
  version: number;
  name: string;
  kind: WagetypeKind;
  ahv: number;
  alv: number;
  uvg: number;
  fak: number;
  ktg: number;
  qst: number;
  bvg: string;
  la_ziffer: string | null;
  qst_category: string | null;
  run_kind: string | null;
  in_kind_rule: string | null;
  account_number: string;
  cost_center_id: string | null;
  project_id: string | null;
  phase_id: string | null;
  seeded: number;
  retired: number;
  reason: string | null;
  created_by: string;
  created_at: string;
}

type SeedType = Pick<WagetypeRow, 'number' | 'name' | 'kind' | 'la_ziffer' | 'qst_category' | 'run_kind' | 'in_kind_rule' | 'bvg'> &
  Record<FlagName, number> & {
    /** Null: the liability account of the social insurances (`socialAccount`), for a family allowance. */
    readonly account_number: string | null;
  };

const all = { ahv: 1, alv: 1, uvg: 1, fak: 1, ktg: 1, qst: 1 };
const none = { ahv: 0, alv: 0, uvg: 0, fak: 0, ktg: 0, qst: 0 };
const base = { qst_category: null, run_kind: null, in_kind_rule: null };

/** The seed, KMU accounts (`kmuSeed.ts`: 5000 Löhne und Gehälter, 5800 Übrige Personalkosten); a family allowance is no wage cost (R-L85). */
export const WAGETYPE_SEED: readonly SeedType[] = Object.freeze([
  { ...base, ...all, number: '1000', name: 'Monatslohn', kind: 'cash', la_ziffer: '1', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '1100', name: 'Stundenlohn', kind: 'cash', la_ziffer: '1', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '1300', name: '13. Monatslohn', kind: 'cash', la_ziffer: '1', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '1500', name: 'Privatanteil Geschäftsfahrzeug', kind: 'in_kind', la_ziffer: '2.2', in_kind_rule: 'car', account_number: '5800', bvg: 'none' },
  { ...base, ...all, number: '1510', name: 'Verpflegung und Unterkunft', kind: 'in_kind', la_ziffer: '2.1', in_kind_rule: 'board_lodging', account_number: '5800', bvg: 'none' },
  { ...base, ...all, number: '2000', name: 'Bonus', kind: 'cash', la_ziffer: '3', run_kind: 'bonus', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '2100', name: 'Gratifikation', kind: 'cash', la_ziffer: '3', run_kind: 'bonus', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '2200', name: 'Provision', kind: 'cash', la_ziffer: '1', account_number: '5000', bvg: 'all' },
  { ...base, ...all, number: '2300', name: 'Dienstaltersgeschenk', kind: 'cash', la_ziffer: '3', account_number: '5000', bvg: 'none' },
  { ...base, ...none, ahv: 1, alv: 1, fak: 1, qst: 1, number: '2400', name: 'Verwaltungsratshonorar', kind: 'cash', la_ziffer: '6', qst_category: 'HE', account_number: '5000', bvg: 'none' },
  { ...base, ...none, number: '3000', name: 'Spesenpauschale', kind: 'flat_allowance', la_ziffer: '13.2.3', account_number: '5800', bvg: 'none' },
  { ...base, ...none, qst: 1, number: '3500', name: 'Kinderzulage', kind: 'cash', la_ziffer: '1', account_number: null, bvg: 'none' },
  { ...base, ...none, qst: 1, number: '3510', name: 'Ausbildungszulage', kind: 'cash', la_ziffer: '1', account_number: null, bvg: 'none' },
  { ...base, ...none, number: '3600', name: 'Naturalgeschenk', kind: 'in_kind', la_ziffer: null, account_number: '5800', bvg: 'none' },
  { ...base, ...none, number: '3610', name: 'Zuwendung Betriebsjubiläum', kind: 'cash', la_ziffer: null, account_number: '5800', bvg: 'none' },
  { ...base, ...none, number: '3700', name: 'Lohnnachgenuss', kind: 'cash', la_ziffer: null, account_number: '5000', bvg: 'none' },
] as SeedType[]);

function latestRows(realm: PayrollRealm, workspaceId: string): WagetypeRow[] {
  return realm.db
    .prepare(
      `SELECT w.* FROM ${realm.tables.wagetypes} w
        WHERE w.workspace_id = ? AND w.version = (SELECT MAX(v.version) FROM ${realm.tables.wagetypes} v WHERE v.workspace_id = w.workspace_id AND v.number = w.number)
        ORDER BY w.number`,
    )
    .all(workspaceId) as WagetypeRow[];
}

function latestOf(realm: PayrollRealm, workspaceId: string, number: string): WagetypeRow | undefined {
  return realm.db.prepare(`SELECT * FROM ${realm.tables.wagetypes} WHERE workspace_id = ? AND number = ? ORDER BY version DESC LIMIT 1`).get(workspaceId, number) as
    | WagetypeRow
    | undefined;
}

const COLUMNS = TABLE.columns.map((c) => c.name);

function insertVersion(realm: PayrollRealm, row: WagetypeRow): void {
  realm.db.prepare(`INSERT INTO ${realm.tables.wagetypes} (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`).run(...COLUMNS.map((c) => (row as unknown as Record<string, unknown>)[c]));
}

/** The account the insurer's bill credits with the family allowances it offsets (`settlement.ts`, `insurer_bill`). */
const socialAccount = (ctx: WorkspaceContext): string => String(getSetting<string>(ctx, 'payroll.social_liability_account'));

/** What the seed booked a family allowance on until R-L85, and still does while the chart lacks the liability account. */
const ALLOWANCE_ACCOUNT_BEFORE = '5000';

/** The account a family allowance is debited to, or null while the chart does not have it: a line on it would compute to nothing. */
function allowanceAccount(ctx: WorkspaceContext): string | null {
  const number = socialAccount(ctx);
  return ctx.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) === undefined ? null : number;
}

/** Whether a family allowance still stands where the seed put it before R-L85: nobody ever changed the type. */
const asSeededBefore = (row: WagetypeRow | undefined): row is WagetypeRow => row !== undefined && row.version === 1 && row.seeded === 1 && row.account_number === ALLOWANCE_ACCOUNT_BEFORE;

/** The family allowances left on the wage cost because the chart lacks the liability account (R-L91). Read only. */
export function allowancesWithoutAccount(ctx: WorkspaceContext, realm: PayrollRealm): { number: string; accountNumber: string; missingAccount: string }[] {
  const wanted = socialAccount(ctx);
  if (wanted === ALLOWANCE_ACCOUNT_BEFORE || allowanceAccount(ctx) !== null) return [];
  return WAGETYPE_SEED.filter((s) => s.account_number === null && asSeededBefore(latestOf(realm, ctx.workspaceId, s.number)))
    .map(({ number }) => ({ number, accountNumber: ALLOWANCE_ACCOUNT_BEFORE, missingAccount: wanted }));
}

/** The warning of the list and the flag of a run, for the types given. */
export const allowanceAccountMissing = (types: readonly { number: string }[]): { code: string; [detail: string]: unknown }[] =>
  types.length === 0 ? [] : [{ code: 'wagetype_account_missing', wagetypes: types, setting: 'payroll.social_liability_account', hint: 'the chart lacks this account, so the family allowance stays on the wage cost: open the account (create_account) or name yours in the setting; the next payroll write then corrects the wage type' }];

/**
 * R-L85: a family allowance is the FAK's money the employer passes on, so it is debited to the account the FAK's bill
 * credits, never to the wage cost. A catalogue seeded before says 5000: where nobody ever changed the type, its next
 * version says the liability account. A type a person touched keeps what the person saw and left. A chart without that
 * account keeps the row as it is, flagged (R-L91); the first write after the account was opened corrects it.
 */
function correctSeededAllowances(ctx: WorkspaceContext, realm: PayrollRealm, audit: RealmAudit): void {
  const account = allowanceAccount(ctx);
  if (account === null || account === ALLOWANCE_ACCOUNT_BEFORE) return;
  for (const { number } of WAGETYPE_SEED.filter((s) => s.account_number === null)) {
    const row = latestOf(realm, ctx.workspaceId, number);
    if (!asSeededBefore(row)) continue;
    const id = ctx.ids.next('psh_wt');
    insertVersion(realm, { ...row, id, version: 2, account_number: account, reason: `Familienzulage: Konto ${account} statt ${ALLOWANCE_ACCOUNT_BEFORE}, vom Programm berichtigt`, created_by: 'system', created_at: ctx.clock.now() });
    audit.record('payroll_wagetype', id, 'seed_corrected');
  }
}

/** Create the seed once in this realm; a catalogue that is there already only has its family allowances corrected. */
export function ensureWagetypeSeed(ctx: WorkspaceContext, realm: PayrollRealm, audit: RealmAudit): void {
  const any = realm.db.prepare(`SELECT 1 AS p FROM ${realm.tables.wagetypes} WHERE workspace_id = ? LIMIT 1`).get(ctx.workspaceId);
  if (any !== undefined) return correctSeededAllowances(ctx, realm, audit);
  const at = ctx.clock.now();
  for (const s of WAGETYPE_SEED) {
    insertVersion(realm, {
      ...s,
      account_number: s.account_number ?? allowanceAccount(ctx) ?? ALLOWANCE_ACCOUNT_BEFORE,
      id: ctx.ids.next('psh_wt'),
      workspace_id: ctx.workspaceId,
      version: 1,
      cost_center_id: null,
      project_id: null,
      phase_id: null,
      seeded: 1,
      retired: 0,
      reason: null,
      created_by: ctx.actor,
      created_at: at,
    });
  }
  audit.record('payroll_wagetype', 'seed', 'seeded');
}

/** The answer shape of one wage-type version. */
function view(r: WagetypeRow): Record<string, unknown> {
  return {
    wagetypeId: r.id,
    number: r.number,
    version: r.version,
    name: r.name,
    kind: r.kind,
    flags: Object.fromEntries(FLAG_NAMES.map((f) => [f, r[f] === 1])),
    bvg: r.bvg === 'all' || r.bvg === 'none' ? r.bvg : (JSON.parse(r.bvg) as string[]),
    laZiffer: r.la_ziffer,
    qstCategory: r.qst_category,
    runKind: r.run_kind,
    inKindRule: r.in_kind_rule,
    accountNumber: r.account_number,
    costCenterId: r.cost_center_id,
    projectId: r.project_id,
    phaseId: r.phase_id,
    seeded: r.seeded === 1,
    retired: r.retired === 1,
    reason: r.reason,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

const flatAllowancesOn = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'payroll.flat_allowances') === 'on';
const customOn = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'payroll.custom_wagetypes') === 'on';

/** `list_payroll_wagetypes`: the newest version of each type, by number; with `history`, every version. Creates nothing. */
export function listPayrollWagetypes(ctx: WorkspaceContext, input: { includeRetired?: boolean; history?: boolean; number?: string }): Result {
  return realmRead(ctx, (realm) => {
    if (realm === null) return ok({ wagetypes: [], seeded: false });
    const flat = flatAllowancesOn(ctx);
    const keep = (r: WagetypeRow): boolean => (flat || r.kind !== 'flat_allowance') && (input.number === undefined || r.number === input.number);
    const latest = latestRows(realm, ctx.workspaceId).filter((r) => keep(r) && (input.includeRetired === true || r.retired === 0));
    const missing: MissingReference[] = [];
    const rows = latest.map((r) => {
      const m = missingReferences(ctx, TABLE, realm.tables.wagetypes ?? '', r as unknown as Record<string, unknown>);
      missing.push(...m);
      return { ...view(r), ...(m.length > 0 ? { referenceMissing: m.map((x) => x.column) } : {}) };
    });
    const history =
      input.history === true
        ? (realm.db.prepare(`SELECT * FROM ${realm.tables.wagetypes} WHERE workspace_id = ? ORDER BY number, version`).all(ctx.workspaceId) as WagetypeRow[]).filter(keep).map(view)
        : undefined;
    const shown = new Set(latest.map((r) => r.number));
    const warnings = [referenceWarning(missing) ?? [], allowanceAccountMissing(allowancesWithoutAccount(ctx, realm).filter((a) => shown.has(a.number)))].flat();
    return ok({ wagetypes: rows, seeded: true, ...(history === undefined ? {} : { history }), ...(warnings.length === 0 ? {} : { warnings }) });
  });
}

export interface WagetypeSetInput {
  number: string;
  create?: boolean;
  name?: string;
  kind?: string;
  flags?: Partial<Record<FlagName, boolean>>;
  bvg?: unknown;
  laZiffer?: string | null;
  qstCategory?: string | null;
  runKind?: string | null;
  inKindRule?: string | null;
  accountNumber?: string;
  costCenterId?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  reason?: string;
  /** Take a retired type back into use (the way back of `payroll_wagetype_retire`). */
  reactivate?: boolean;
  idempotencyKey?: string;
}

const NUMBER = /^\d{3,5}$/;

function validate(input: WagetypeSetInput): Result | null {
  if (typeof input.number !== 'string' || !NUMBER.test(input.number)) return err('invalid_input', { field: 'number', reason: 'a wage-type number has 3 to 5 digits' });
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > 80)) return err('invalid_input', { field: 'name' });
  if (input.kind !== undefined && !(WAGETYPE_KINDS as readonly string[]).includes(input.kind)) return err('invalid_input', { field: 'kind', values: WAGETYPE_KINDS });
  if (input.flags !== undefined) {
    if (input.flags === null || typeof input.flags !== 'object') return err('invalid_input', { field: 'flags' });
    for (const [k, v] of Object.entries(input.flags)) {
      if (!(FLAG_NAMES as readonly string[]).includes(k) || typeof v !== 'boolean') return err('invalid_input', { field: `flags.${k}` });
    }
  }
  if (input.bvg !== undefined && input.bvg !== 'all' && input.bvg !== 'none') {
    if (!Array.isArray(input.bvg) || input.bvg.length === 0 || !input.bvg.every((c) => typeof c === 'string' && c.length > 0)) {
      return err('invalid_input', { field: 'bvg', reason: "'all', 'none' or a list of BVG contract ids" });
    }
  }
  if (input.qstCategory !== undefined && input.qstCategory !== null && !(QST_FIXED_CATEGORIES as readonly string[]).includes(input.qstCategory)) {
    return err('qst_code_unknown', { field: 'qstCategory', values: QST_FIXED_CATEGORIES });
  }
  if (input.inKindRule !== undefined && input.inKindRule !== null && !(IN_KIND_RULES as readonly string[]).includes(input.inKindRule)) return err('invalid_input', { field: 'inKindRule' });
  if (input.runKind !== undefined && input.runKind !== null && typeof input.runKind !== 'string') return err('invalid_input', { field: 'runKind', reason: 'a text' });
  if (input.laZiffer !== undefined && input.laZiffer !== null && (typeof input.laZiffer !== 'string' || !/^\d{1,2}(\.\d{1,2}){0,2}$/.test(input.laZiffer))) return err('invalid_input', { field: 'laZiffer' });
  return null;
}

const REF_FIELDS: Record<string, string> = { account_number: 'accountNumber', cost_center_id: 'costCenterId', project_id: 'projectId', phase_id: 'phaseId' };

/** `payroll_wagetype_set`: a new type (`create: true`) or a new version of an existing one. */
export function payrollWagetypeSet(ctx: WorkspaceContext, input: WagetypeSetInput): Result {
  const invalid = validate(input);
  if (invalid !== null) return invalid;
  return realmWrite(ctx, 'payroll_wagetype_set', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const current = latestOf(realm, ctx.workspaceId, input.number);
    if (input.create === true) {
      if (current !== undefined) return err('wagetype_number_taken', { number: input.number });
      if (!customOn(ctx)) return err('custom_wagetypes_off', { key: 'payroll.custom_wagetypes', reason: 'own wage types are off: the seed only' });
      if (input.name === undefined || input.accountNumber === undefined) return err('invalid_input', { field: input.name === undefined ? 'name' : 'accountNumber' });
    } else if (current === undefined) {
      return err('wagetype_unknown', { number: input.number });
    } else if (current.retired === 1 && input.reactivate !== true) {
      return err('wagetype_retired', { number: input.number, reason: 'a retired wage type is taken back into use with reactivate: true' });
    }
    const prev: Partial<WagetypeRow> = current ?? { ...none, kind: 'cash', bvg: 'none', la_ziffer: null, qst_category: null, run_kind: null, in_kind_rule: null, cost_center_id: null, project_id: null, phase_id: null };
    const kind = (input.kind ?? prev.kind) as WagetypeKind;
    if (kind === 'flat_allowance' && !flatAllowancesOn(ctx)) return err('flat_allowances_off', { key: 'payroll.flat_allowances', reason: 'flat expense allowances are off' });
    const laZiffer = input.laZiffer !== undefined ? input.laZiffer : (prev.la_ziffer ?? null);
    const qstCategory = input.qstCategory !== undefined ? input.qstCategory : (prev.qst_category ?? null);
    // US-Q04.27: a board fee (Ziffer 6) carries the fixed category HE when it carries one at all.
    if (laZiffer === '6' && qstCategory !== null && qstCategory !== 'HE') return err('qst_code_unknown', { field: 'qstCategory', reason: 'a board fee (Ziffer 6) takes the fixed category HE' });
    const next: WagetypeRow = {
      id: ctx.ids.next('psh_wt'),
      workspace_id: ctx.workspaceId,
      number: input.number,
      version: (current?.version ?? 0) + 1,
      name: input.name?.trim() ?? (prev.name as string),
      kind,
      ahv: flag(input, prev, 'ahv'),
      alv: flag(input, prev, 'alv'),
      uvg: flag(input, prev, 'uvg'),
      fak: flag(input, prev, 'fak'),
      ktg: flag(input, prev, 'ktg'),
      qst: flag(input, prev, 'qst'),
      bvg: input.bvg === undefined ? (prev.bvg as string) : typeof input.bvg === 'string' ? input.bvg : JSON.stringify([...(input.bvg as string[])].sort()),
      la_ziffer: laZiffer,
      qst_category: qstCategory,
      run_kind: input.runKind !== undefined ? input.runKind : (prev.run_kind ?? null),
      in_kind_rule: input.inKindRule !== undefined ? input.inKindRule : (prev.in_kind_rule ?? null),
      account_number: input.accountNumber ?? (prev.account_number as string),
      cost_center_id: input.costCenterId !== undefined ? input.costCenterId : (prev.cost_center_id ?? null),
      project_id: input.projectId !== undefined ? input.projectId : (prev.project_id ?? null),
      phase_id: input.phaseId !== undefined ? input.phaseId : (prev.phase_id ?? null),
      seeded: 0,
      retired: 0,
      reason: input.reason ?? null,
      created_by: ctx.actor,
      created_at: ctx.clock.now(),
    };
    const refused = refuseForeignReferences(ctx, TABLE, next as unknown as Record<string, unknown>, (c) => REF_FIELDS[c] ?? c);
    if (refused !== null) return refused;
    // The stored list too: a contract may have been withdrawn while the type was retired.
    if (next.bvg.startsWith('[')) {
      const contracts = insurerRows(realm, ctx.workspaceId);
      const unknown = (JSON.parse(next.bvg) as string[]).find((c) => contractOf(contracts, c)?.kind !== 'bvg');
      if (unknown !== undefined) return err('insurer_unknown', { field: 'bvg', contractId: unknown });
    }
    if (current !== undefined && current.retired === 0 && sameContent(current, next)) return ok({ wagetype: view(current), unchanged: true, realm: realm.kind });
    insertVersion(realm, next);
    audit.record('payroll_wagetype', next.id, current === undefined ? 'created' : 'versioned');
    return ok({ wagetype: view(next), realm: realm.kind });
  });
}

function flag(input: WagetypeSetInput, prev: Partial<WagetypeRow>, f: FlagName): number {
  const given = input.flags?.[f];
  return given === undefined ? ((prev[f] as number | undefined) ?? 0) : given ? 1 : 0;
}

const CONTENT: readonly (keyof WagetypeRow)[] = [
  'name', 'kind', 'ahv', 'alv', 'uvg', 'fak', 'ktg', 'qst', 'bvg', 'la_ziffer', 'qst_category', 'run_kind', 'in_kind_rule', 'account_number', 'cost_center_id', 'project_id', 'phase_id',
];

function sameContent(a: WagetypeRow, b: WagetypeRow): boolean {
  return CONTENT.every((c) => a[c] === b[c]);
}

/** The newest version of a wage type, retired or not (a type in use is retired, never gone), or undefined. */
export const newestWagetype = (ctx: WorkspaceContext, realm: PayrollRealm, number: string): WagetypeRow | undefined => latestOf(realm, ctx.workspaceId, number);

/** The table of the catalogue, for the references of a type. */
export { TABLE as WAGETYPE_TABLE };

/** The current version of a wage type a person's pay may use, or the refusal (unknown, retired, flat allowances off). */
export function usableWagetype(ctx: WorkspaceContext, realm: PayrollRealm, number: string, field: string): WagetypeRow | Result {
  const row = latestOf(realm, ctx.workspaceId, number);
  if (row === undefined) return err('wagetype_unknown', { field, number });
  if (row.retired === 1) return err('wagetype_retired', { field, number, reason: 'a retired wage type is taken back into use with reactivate: true' });
  if (row.kind === 'flat_allowance' && !flatAllowancesOn(ctx)) return err('flat_allowances_off', { key: 'payroll.flat_allowances', reason: 'flat expense allowances are off' });
  return row;
}

/** `payroll_wagetype_retire`: a new version marked retired; the type stays readable, nothing is deleted. */
export function payrollWagetypeRetire(ctx: WorkspaceContext, input: { number: string; reason: string; idempotencyKey?: string }): Result {
  if (typeof input.number !== 'string' || !NUMBER.test(input.number)) return err('invalid_input', { field: 'number' });
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) return err('invalid_input', { field: 'reason' });
  return realmWrite(ctx, 'payroll_wagetype_retire', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const current = latestOf(realm, ctx.workspaceId, input.number);
    if (current === undefined) return err('wagetype_unknown', { number: input.number });
    if (current.retired === 1) return ok({ wagetype: view(current), unchanged: true, realm: realm.kind });
    const next: WagetypeRow = { ...current, id: ctx.ids.next('psh_wt'), version: current.version + 1, seeded: 0, retired: 1, reason: input.reason.trim(), created_by: ctx.actor, created_at: ctx.clock.now() };
    insertVersion(realm, next);
    audit.record('payroll_wagetype', next.id, 'retired');
    return ok({ wagetype: view(next), realm: realm.kind });
  });
}
