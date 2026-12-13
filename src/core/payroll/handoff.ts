/**
 * A34, payroll hand-off boundary. The engine (Pattern P1: pure `(ctx, input) -> Result` verbs).
 *
 * TILL NEVER CALCULATES A WAGE (00-README cloud boundary; E02 §3). This capability is the seam
 * AROUND that decision and nothing more: one export hands an external payroll provider the employee
 * master (and the mutations since the last export), and one mapped, previewed posting puts the
 * month's externally-computed aggregate wage journal into the ledger through A02. A18/A20/A21 then
 * pay and reconcile the net wages exactly as they already do.
 *
 * TWO WRITES AND ONE READ (D22, composed verbs):
 *   - `payrollHandoffExport` produces a LOCAL artifact (OP4: nothing transmits) and records the
 *     export event. AHV inclusion is CAPABILITY-DERIVED (`hr.sensitive`), never parameter-derived,
 *     and its absence is stated in the artifact, never silent (revDSG Art. 6 minimisation, the E02
 *     produced-without-and-says-so rule).
 *   - `wageJournalPost` is THE ONE POSTING in this lane. It builds ONE balanced A02 payload from
 *     agent-supplied `lines[]` or a parsed provider file, previews it (P8), and on confirm calls
 *     A02 `postEntry` EXACTLY ONCE (`source:'import'`), recording a `wage_journal_posts` row in the
 *     same transaction. Every money-path invariant (append-only, idempotent-on-ROWS, balanced,
 *     §H-PERIOD, §H-TENANT) is A02's, surfaced unchanged: A34 owns no second posting path (P3).
 *   - `listPayrollHandoffs` is the union read model over the two tables.
 *
 * THE tx-commit-on-err TRAP: returning `{ok:false}` inside `ctx.store.tx` COMMITS partial writes, so
 * a failed delegated write is raised as `HandoffAbort` and rolls the whole transaction back, exactly
 * the A17/A31 `BillAbort`/`CaptureAbort` pattern.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { uploadFile, linkFile, fileLinkedTo, getFileContent } from '../files/index.js';
import type { LineInput } from '../ledger/postEntry.js';
import { postEntryInternalChecked } from '../ledger/innerPosting.js';
import { applySavedView } from '../customization/views.js';
import { wageJournalReversalOf, wageJournalChain } from './reverse.js';
import { getSetting } from '../settings/settings.js';
import { ensureWageFileRecord } from './wageFile.js';
import { resolveColumnMap, mergeColumnMap } from './mappings.js';
import { buildExportExtras } from './handoffExtras.js';
import { ahvCheckOf } from './ahv.js';
import type { ExportExtras } from './handoffExtras.js';
import { PROFILE_FIELDS } from './profileFields.js';
import { formulaSafe } from '../tabular/formulaSafe.js';
import { bookThisMonth, bookToday } from '../time/day.js';

/** `journal_entry.source` for the wage journal: the existing §D0 `import` value (no enum change). */
export const WAGE_JOURNAL_SOURCE = 'import';

/** The formats the export artifact is produced in (§H-ENUM, single-sourced). */
export const PAYROLL_HANDOFF_FORMATS = ['csv', 'json'] as const;
export type PayrollHandoffFormat = (typeof PAYROLL_HANDOFF_FORMATS)[number];
export function isPayrollHandoffFormat(v: unknown): v is PayrollHandoffFormat {
  return typeof v === 'string' && (PAYROLL_HANDOFF_FORMATS as readonly string[]).includes(v);
}

/** Raise to abort a write transaction with a structured cause (nothing is memoised on a rejection). */
class HandoffAbort {
  constructor(public readonly result: Result) {}
}

function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof HandoffAbort) return e.result;
    throw e;
  }
}

/** The boolean face of the capability port: read as a fact, so AHV inclusion is capability-derived. */
function holds(ctx: WorkspaceContext, capability: string): boolean {
  return ctx.capabilities.assert(capability).ok;
}

// --- Rows ----------------------------------------------------------------------------------------

interface EmployeeRow {
  id: string;
  contact_id: string | null;
  actor_ref: string | null;
  first_name: string;
  last_name: string;
  ahv_nr: string | null;
  employment_pct: number;
  starts_on: string;
  ends_on: string | null;
  archived: number;
  created_at: string;
  updated_at: string;
}

interface ExportRow {
  id: string;
  workspace_id: string;
  as_of: string;
  previous_export_id: string | null;
  format: string;
  employee_count: number;
  mutation_count: number;
  ahv_included: number;
  ahv_excluded_reason: string | null;
  artifact_document_id: string;
  sha256: string;
  actor: string;
  created_at: string;
}

interface PostingRow {
  id: string;
  workspace_id: string;
  posted_entry_id: string;
  entry_date: string;
  mapping_id: string | null;
  source_sha256: string | null;
  line_count: number;
  actor: string;
  created_at: string;
  run_kind: string;
}

// --- Export --------------------------------------------------------------------------------------

export interface PayrollHandoffExportInput {
  format?: string;
  /** Q04 lo-abs-export: the month (`YYYY-MM`) whose absences the export lists; default the current one. */
  month?: string;
  idempotencyKey: string;
}

/**
 * One employee's record for the artifact. AHV is present ONLY when the export includes it. Q04 adds the
 * payroll profile, the AHV check and the open Spesen (`extras.recordExtra`), and on a mutation the
 * changed fields with old and new value (`changes`).
 */
function employeeArtifactRecord(row: EmployeeRow, ahvIncluded: boolean, extras: ExportExtras, mutation = false): Record<string, unknown> {
  return {
    ...employeeBaseRecord(row, ahvIncluded),
    ...extras.recordExtra(row),
    ...(mutation ? { changes: extras.changesOf(row) } : {}),
  };
}

function employeeBaseRecord(row: EmployeeRow, ahvIncluded: boolean): Record<string, unknown> {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    employmentPct: row.employment_pct,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    contactId: row.contact_id,
    actorRef: row.actor_ref,
    archived: row.archived === 1,
    ...(ahvIncluded ? { ahvNr: row.ahv_nr } : {}),
  };
}

/** A CSV field, quoted when it carries a comma, quote or newline (RFC 4180). */
function csvField(value: unknown): string {
  const s = formulaSafe(value === null || value === undefined ? '' : String(value));
  return /[",\n\r]/.test(s) || s !== String(value ?? '') ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Build the artifact bytes (as a UTF-8 string) in the requested format. The header ALWAYS states
 * whether AHV numbers were included and, when they were not, WHY: an omission a reader cannot see is
 * exactly what revDSG Art. 6 minimisation forbids (the E02 produced-without-and-says-so rule). The
 * artifact also states it is local-only (OP4): there is no transmitter in the OSS core.
 */
function buildArtifact(
  format: PayrollHandoffFormat,
  meta: {
    asOf: string;
    employeeCount: number;
    mutationCount: number;
    previousExportId: string | null;
    ahvIncluded: boolean;
    firstExport: boolean;
  },
  employees: EmployeeRow[],
  mutations: EmployeeRow[],
  extras: ExportExtras,
): string {
  const ahvNote = meta.ahvIncluded
    ? 'AHV numbers included.'
    : 'AHV numbers omitted (hr.sensitive permission missing).';
  const localNote = 'This artifact stays on this device. TILL does not transmit to payroll providers.';
  const firstNote = meta.firstExport ? 'First export, full master data (no predecessor).' : null;

  if (format === 'json') {
    return JSON.stringify(
      {
        header: {
          generatedAt: meta.asOf,
          employeeCount: meta.employeeCount,
          mutationCount: meta.mutationCount,
          previousExportId: meta.previousExportId,
          firstExport: meta.firstExport,
          ahvIncluded: meta.ahvIncluded,
          ...(meta.ahvIncluded ? {} : { ahvExcludedReason: 'missing_hr_sensitive' }),
          ahvNote,
          localOnly: localNote,
          ...(firstNote ? { note: firstNote } : {}),
          ...extras.header,
        },
        employees: employees.map((e) => employeeArtifactRecord(e, meta.ahvIncluded, extras)),
        mutations: mutations.map((e) => employeeArtifactRecord(e, meta.ahvIncluded, extras, true)),
        ...(extras.exportAbsences ? { absences: extras.absences } : {}),
      },
      null,
      2,
    );
  }

  // CSV: a `#` header block (skippable comment lines), then a flat table with a `section` column so
  // the master and the mutations round-trip through one file.
  const lines: string[] = [];
  lines.push(`# generatedAt: ${meta.asOf}`);
  lines.push(`# employeeCount: ${meta.employeeCount}`);
  lines.push(`# mutationCount: ${meta.mutationCount}`);
  lines.push(`# ahvIncluded: ${meta.ahvIncluded}`);
  lines.push(`# ${ahvNote}`);
  if (firstNote) lines.push(`# ${firstNote}`);
  lines.push(`# ${localNote}`);
  // Q04: the header facts as comment lines, then the extra columns. A scalar profile field is its own
  // column; a structured one (children, source tax, split, cross-border) is JSON in its cell.
  for (const [k, v] of Object.entries(extras.header)) lines.push(`# ${k}: ${v === null ? 'null' : String(v)}`);
  const columns = ['section', 'id', 'firstName', 'lastName', 'employmentPct', 'startsOn', 'endsOn', 'archived'];
  if (meta.ahvIncluded) columns.push('ahvNr');
  const extraColumns = csvExtraColumns(extras, meta.ahvIncluded);
  columns.push(...extraColumns);
  lines.push(columns.join(','));
  const rowFor = (section: string, e: EmployeeRow): string => {
    const cells = [
      section,
      e.id,
      e.first_name,
      e.last_name,
      e.employment_pct,
      e.starts_on,
      e.ends_on ?? '',
      e.archived === 1,
    ];
    if (meta.ahvIncluded) cells.push(e.ahv_nr ?? '');
    const rec = employeeArtifactRecord(e, meta.ahvIncluded, extras, section === 'mutation');
    const all: unknown[] = [...cells, ...csvExtraCells(extraColumns, rec)];
    return all.map(csvField).join(',');
  };
  for (const e of employees) lines.push(rowFor('master', e));
  for (const e of mutations) lines.push(rowFor('mutation', e));
  // Q04 lo-abs-export: one `absence` row per absence of the month, its fields as JSON in `detail`.
  if (extras.exportAbsences) {
    const width = columns.length;
    for (const a of extras.absences) {
      const cells: unknown[] = ['absence', a.employeeId];
      while (cells.length < width - 1) cells.push('');
      cells.push(JSON.stringify(a));
      lines.push(cells.map(csvField).join(','));
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Q04: the CSV columns after A34's own, in a fixed order (the last one carries an absence row's JSON). */
function csvExtraColumns(extras: ExportExtras, sensitive: boolean): string[] {
  const cols = ['ahvCheck'];
  if (extras.exportFields === 'all') {
    for (const f of PROFILE_FIELDS) if (sensitive || !f.sensitive) cols.push(f.key);
    cols.push('changes');
  }
  if (extras.exportSpesen) cols.push('spesen_13_1_1_minor', 'spesen_13_1_2_minor');
  cols.push('detail');
  return cols;
}

function csvExtraCells(columns: readonly string[], rec: Record<string, unknown>): unknown[] {
  const payroll = (rec.payroll ?? {}) as Record<string, unknown>;
  const spesen = (rec.spesenOpenMinor ?? {}) as Record<string, number>;
  return columns.map((c) => {
    if (c === 'ahvCheck') return rec.ahvCheck;
    if (c === 'changes') return rec.changes === undefined ? '' : JSON.stringify(rec.changes);
    if (c === 'spesen_13_1_1_minor') return spesen['13.1.1'] ?? 0;
    if (c === 'spesen_13_1_2_minor') return spesen['13.1.2'] ?? 0;
    if (c === 'detail') return '';
    const v = payroll[c];
    return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : v;
  });
}

/**
 * Export the employee master plus the mutations since the previous export, as a LOCAL artifact
 * stored via E00 and linked to a `payroll_handoff` record (OP3). Gated by `hr.manage`; AHV inclusion
 * is decided by whether the actor additionally holds `hr.sensitive`, and the artifact says which.
 */
export function payrollHandoffExport(ctx: WorkspaceContext, input: PayrollHandoffExportInput): Result {
  const at = ctx.clock.now(); // ONE clock read for the act (critic EBD-3 sweep): the leaver day, the month, asOf
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return err('forbidden', { capability: 'hr.manage' });

  const format: PayrollHandoffFormat = input.format === undefined ? 'json' : (input.format as PayrollHandoffFormat);
  if (input.format !== undefined && !isPayrollHandoffFormat(input.format)) {
    return err('invalid_input', { field: 'format', allowed: [...PAYROLL_HANDOFF_FORMATS] });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (input.month !== undefined && (typeof input.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month))) {
    return err('invalid_input', { field: 'month', shape: 'YYYY-MM' });
  }

  // Replay a completed export FIRST, so a retry returns the original record and artifact and never
  // creates a second one (§H-IDEMPOTENT).
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_handoff_export');
  if (replayed !== undefined) return replayed;

  // §H-TENANT: only this workspace's employees. The full master (including archived / ended), because
  // the payroll provider needs the complete roster, not the currently-active subset.
  const employees = ctx.store.db
    .prepare('SELECT * FROM employee WHERE workspace_id = ? ORDER BY last_name, first_name, id')
    .all(ctx.workspaceId) as EmployeeRow[];
  if (employees.length === 0) return err('no_employees', {});

  const ahvIncluded = holds(ctx, 'hr.sensitive');

  // D253: a hand-off that carries AHV numbers is the provider's input for the wage report; a person without a
  // number (a masked copy under copies.ahv_numbers=blank, or a real book where it was never entered) would reach
  // the provider as an empty field. It refuses by name under `payroll.export_missing_ahv=refuse` (the default),
  // naming each person. A hand-off WITHOUT AHV numbers (no hr.sensitive) carries none, so it needs none.
  if (ahvIncluded) {
    const missing = employees.filter((e) => ahvCheckOf(e.ahv_nr) === 'missing');
    if (missing.length > 0 && getSetting<string>(ctx, 'payroll.export_missing_ahv') === 'refuse') {
      // Code critic r1 (D253): the full roster includes people who left; the answer says which, so a person can enter
      // the number or switch the setting knowing whom it concerns.
      const today = bookToday(ctx, at);
      return err('needs_ahv_number', {
        employeeIds: missing.map((e) => e.id),
        leftEmployeeIds: missing.filter((e) => e.archived === 1 || (typeof e.ends_on === 'string' && e.ends_on < today)).map((e) => e.id),
        setting: 'payroll.export_missing_ahv',
        nextStep: 'Enter the AHV number of each person named (hr_employee_upsert), or set payroll.export_missing_ahv to allow, then export again.',
      });
    }
  }

  const previous = ctx.store.db
    .prepare('SELECT * FROM payroll_handoff_exports WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId) as ExportRow | undefined;
  const previousAsOf = previous?.as_of ?? null;
  // Mutations are employees changed since the previous export's `as_of`. The first export has no
  // predecessor: the full master with an empty mutations section (US-A34.1 boundary).
  // Q04: a person whose payroll profile got a version since then is a mutation too.
  const extras = buildExportExtras(ctx, {
    employees,
    previous: previous ?? null,
    sensitiveIncluded: ahvIncluded,
    month: input.month ?? bookThisMonth(ctx, at),
  });
  const mutations = previousAsOf === null ? [] : employees.filter((e) => e.updated_at > previousAsOf || extras.profileChanged.has(e.id));

  const asOf = at;
  const artifact = buildArtifact(
    format,
    {
      asOf,
      employeeCount: employees.length,
      mutationCount: mutations.length,
      previousExportId: previous?.id ?? null,
      ahvIncluded,
      firstExport: previous === undefined,
    },
    employees,
    mutations,
    extras,
  );
  const sha256 = createHash('sha256').update(artifact, 'utf8').digest('hex');

  const run = (): Result => {
    const uploaded = uploadFile(ctx, {
      contentBase64: Buffer.from(artifact, 'utf8').toString('base64'),
      mime: format === 'csv' ? 'text/csv' : 'application/json',
      filename: `payroll-handoff-${asOf}.${format}`,
      title: `Lohnübergabe ${asOf}`,
    });
    if (!uploaded.ok) throw new HandoffAbort(uploaded);
    const documentId = (uploaded as unknown as { file: { id: string } }).file.id;

    const exportId = ctx.ids.next('phe');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_handoff_exports
           (id, workspace_id, as_of, previous_export_id, format, employee_count, mutation_count,
            ahv_included, ahv_excluded_reason, artifact_document_id, sha256, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        exportId,
        ctx.workspaceId,
        asOf,
        previous?.id ?? null,
        format,
        employees.length,
        mutations.length,
        ahvIncluded ? 1 : 0,
        ahvIncluded ? null : 'missing_hr_sensitive',
        documentId,
        sha256,
        ctx.actor,
        at,
      );

    // OP3: link the artifact to the payroll_handoff record. The E00-side read-back gate
    // (`getFileContent`) then gates this document on `hr.manage` (+ `hr.sensitive` when AHV present).
    // K1: the derived key runs in this composite's own idempotency scope, never `files_link`'s public
    // one. (The file was minted a line above, so no caller could have linked it first; the scope makes
    // that structural rather than a property of this ordering.)
    const linked = ctx.store.innerWrite('payroll_handoff_export', () =>
      linkFile(ctx, {
        fileId: documentId,
        entityKind: 'payroll_handoff',
        entityId: exportId,
        idempotencyKey: `${input.idempotencyKey}:link`,
      }),
    );
    if (!linked.ok) throw new HandoffAbort(linked);
    if (!fileLinkedTo(ctx, documentId, 'payroll_handoff', exportId)) {
      throw new HandoffAbort(err('inner_write_not_own', { composite: 'payroll_handoff_export', inner: 'files_link', fileId: documentId, entityId: exportId }));
    }

    ctx.audit.record({ entityKind: 'payroll_handoff', entityId: exportId, action: 'export', actor: ctx.actor, at });
    return ok({
      exportId,
      artifactDocumentId: documentId,
      employeeCount: employees.length,
      mutationCount: mutations.length,
      previousExportId: previous?.id ?? null,
      ahvIncluded,
      ...(ahvIncluded ? {} : { ahvExcludedReason: 'missing_hr_sensitive' }),
      sha256,
    });
  };

  return runGuarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_handoff_export', run));
}

// --- Wage journal posting ------------------------------------------------------------------------

/** One agent-supplied wage-journal line. Amounts are integer Rappen; exactly one side is positive. */
export interface WageJournalLineInput {
  accountNumber?: string;
  accountId?: string;
  debitMinor?: number;
  creditMinor?: number;
  costCenter?: string;
  description?: string;
  /** Q01 lo-use-date-column: the provider's row date (YYYY-MM-DD); refused unless it lies in the wage month. */
  date?: string;
  /** Q01 lo-use-project: a project code (B00), only under `payroll.line_project=on`. */
  project?: string;
}

export interface WageJournalPostInput {
  lines?: WageJournalLineInput[];
  fileRef?: string;
  /** For the `fileRef` path: a map from canonical column name to the provider file's header. */
  columnMap?: Record<string, string>;
  /** A saved-mapping label, recorded for provenance only (never resolved to a second posting path). */
  mappingId?: string;
  entryDate?: string;
  /** Q01 lo-use-wage-month: the wage month (YYYY-MM) beside the posting date, under `payroll.wage_month_from=own_field`. */
  wageMonth?: string;
  description?: string;
  ref?: string;
  confirm?: boolean;
  /**
   * D173 (owner Q8): a supplementary posting for a month whose journal stands. Skips the month guard
   * for THIS call only and is audited as its own row; an optional `supplementaryReason` (D204: never
   * required) is written into the entry description when given.
   */
  supplementary?: boolean;
  supplementaryReason?: string;
  /** D173 (owner Q12): the kind of run, default `regular`. Only a regular run meets the month guard. */
  runKind?: WageRunKind;
  /**
   * D173 (owner Q14): why a non-regular run (bonus, thirteenth, correction) is posted. Optional (D204,
   * 16.11.2026: no run is refused for a missing reason (`payroll.nonregular_reason` is retired); the
   * non-regular run is audited as its own row either way); written into the entry description whenever
   * given. Refused `invalid_input` on a regular run.
   */
  runKindReason?: string;
  idempotencyKey: string;
}

/**
 * D173 (owner Q12, generation 14): the kind of payroll run a wage journal books (§H-ENUM, single-sourced;
 * the column CHECK in `handoffSchema.ts` lists the same four). The month guard counts only `regular`.
 */
export const WAGE_RUN_KINDS = ['regular', 'bonus', 'thirteenth', 'correction'] as const;
export type WageRunKind = (typeof WAGE_RUN_KINDS)[number];
export function isWageRunKind(v: unknown): v is WageRunKind {
  return typeof v === 'string' && (WAGE_RUN_KINDS as readonly string[]).includes(v);
}

/** D173 (owner Q14): the de-CH word a non-regular run's reason is prefixed with in the entry description. */
const RUN_KIND_LABEL_DE: Readonly<Record<Exclude<WageRunKind, 'regular'>, string>> = {
  bonus: 'Bonus',
  thirteenth: '13. Monatslohn',
  correction: 'Korrektur',
};


/** D173 (owner Q14): the audit-chain entity kind of a non-regular run, one per kind (the row has no payload). */
export const NONREGULAR_AUDIT_KIND: Readonly<Record<Exclude<WageRunKind, 'regular'>, string>> = {
  bonus: 'payroll_run_bonus',
  thirteenth: 'payroll_run_thirteenth',
  correction: 'payroll_run_correction',
};

/**
 * D173 (owner Q14): the STATIC run-kind checks (the enum, a reason's type, no reason on a regular run).
 * They read no state, so they run first on every face, a replay included.
 */
export function validateRunKindStatic(input: { runKind?: unknown; runKindReason?: unknown }): Result | undefined {
  if (input.runKind !== undefined && !isWageRunKind(input.runKind)) {
    return err('invalid_input', { field: 'runKind', allowed: [...WAGE_RUN_KINDS] });
  }
  if (input.runKindReason !== undefined && typeof input.runKindReason !== 'string') {
    return err('invalid_input', { field: 'runKindReason' });
  }
  const kind: WageRunKind = (input.runKind as WageRunKind | undefined) ?? 'regular';
  if (kind === 'regular') {
    if (input.runKindReason !== undefined) {
      return err('invalid_input', { field: 'runKindReason', reason: 'a run-kind reason is given only for a bonus, thirteenth or correction run' });
    }
    return undefined;
  }
  return undefined;
}

/** D173: the `payroll.month_guard` setting values (registry `src/core/settings/registry.ts`). */
export type WageMonthGuardMode = 'refuse' | 'warn' | 'off';

/** A wage-journal line normalised to a resolved account id and integer Rappen sides. */
interface PreparedWageLine {
  accountId: string;
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
  costCenterId: string | null;
  costCenter: string | null;
  description: string | null;
  projectId: string | null;
  project: string | null;
}

/** A raw (pre-resolution) wage line, from `lines[]` or a parsed file row. */
interface RawWageLine {
  accountNumber?: string;
  accountId?: string;
  debitMinor: number;
  creditMinor: number;
  costCenter?: string;
  description?: string;
  date?: string;
  project?: string;
}

const CANONICAL_WAGE_COLUMNS = [
  'account_number',
  'debit_rappen',
  'credit_rappen',
  'cost_center',
  'description',
  // Q01 lo-use-date-column (A34 §106 specified it; the parser never read it) and lo-use-project.
  'date',
  'project',
] as const;

/** A minimal RFC-4180-ish CSV row splitter (handles quoted fields and doubled quotes). */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** Parse an integer Rappen amount from a cell; empty is 0, anything non-integer is a defect. */
function parseRappen(value: string | undefined): number | null {
  const s = (value ?? '').trim();
  if (s === '') return 0;
  if (!/^-?\d+$/.test(s)) return null;
  return Number(s);
}

/**
 * Parse a provider wage file (CSV) into raw lines, translating provider headers through `columnMap`
 * (canonical column -> provider header) when given. Refuses a non-CHF currency column rather than
 * converting (a Swiss wage journal posts in CHF; a foreign line arrives pre-converted, §H-FX absent).
 */
function parseWageFile(content: string, columnMap: Record<string, string> | undefined): { ok: true; lines: RawWageLine[] } | { ok: false; error: Result } {
  const rows = content
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  if (rows.length === 0) return { ok: false, error: err('no_rows', {}) };
  // Q01 lo-imp-empty (Fix): a header-only file has no rows. It answered `unbalanced` ("at least two lines")
  // before, which sent the person looking for a balance error in a file that holds nothing (A34 §145).
  if (rows.length === 1) return { ok: false, error: err('no_rows', { reason: 'the wage file holds a header and no rows' }) };
  const header = splitCsvLine(rows[0] as string).map((h) => h.trim());
  // Resolve which file column supplies each canonical field.
  const colIndex: Record<string, number> = {};
  for (const canonical of CANONICAL_WAGE_COLUMNS) {
    const providerHeader = columnMap?.[canonical] ?? canonical;
    const idx = header.indexOf(providerHeader);
    if (idx >= 0) colIndex[canonical] = idx;
  }
  // A currency column is refused outright (CHF-only, stated honestly rather than half-supported).
  const currencyHeader = columnMap?.['currency'] ?? 'currency';
  if (header.indexOf(currencyHeader) >= 0) {
    return { ok: false, error: err('unsupported_currency', { reason: 'a wage journal posts in CHF; remove the currency column' }) };
  }
  if (colIndex['account_number'] === undefined || colIndex['debit_rappen'] === undefined || colIndex['credit_rappen'] === undefined) {
    return { ok: false, error: err('missing_columns', { required: ['account_number', 'debit_rappen', 'credit_rappen'], header }) };
  }
  const lines: RawWageLine[] = [];
  for (let r = 1; r < rows.length; r += 1) {
    const cells = splitCsvLine(rows[r] as string);
    const at = (canonical: string): string | undefined => {
      const idx = colIndex[canonical];
      return idx === undefined ? undefined : cells[idx];
    };
    const debit = parseRappen(at('debit_rappen'));
    const credit = parseRappen(at('credit_rappen'));
    if (debit === null || credit === null) {
      return { ok: false, error: err('invalid_amount', { row: r, reason: 'debit_rappen / credit_rappen must be integer Rappen' }) };
    }
    const accountNumber = (at('account_number') ?? '').trim();
    if (accountNumber === '') {
      return { ok: false, error: err('missing_account', { row: r }) };
    }
    const costCenter = (at('cost_center') ?? '').trim();
    const description = (at('description') ?? '').trim();
    const date = (at('date') ?? '').trim();
    const project = (at('project') ?? '').trim();
    lines.push({
      accountNumber,
      debitMinor: debit,
      creditMinor: credit,
      ...(costCenter !== '' ? { costCenter } : {}),
      ...(description !== '' ? { description } : {}),
      ...(date !== '' ? { date } : {}),
      ...(project !== '' ? { project } : {}),
    });
  }
  return { ok: true, lines };
}

/** Resolve raw lines to accounts and validate each side. §H-TENANT: accounts are workspace-scoped. */
function prepareWageLines(
  ctx: WorkspaceContext,
  raw: RawWageLine[],
  wageMonth: string,
): { ok: true; lines: PreparedWageLine[] } | { ok: false; error: Result } {
  // Q01 lo-imp-empty: nothing to book is `no_rows`, never a balance error.
  if (raw.length === 0) return { ok: false, error: err('no_rows', { reason: 'the wage journal holds no lines' }) };
  if (raw.length < 2) return { ok: false, error: err('unbalanced', { reason: 'at least two lines are required' }) };
  const projectMode = getSetting<'off' | 'on'>(ctx, 'payroll.line_project');
  const prepared: PreparedWageLine[] = [];
  for (const [i, line] of raw.entries()) {
    const debit = line.debitMinor ?? 0;
    const credit = line.creditMinor ?? 0;
    if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit) || debit < 0 || credit < 0) {
      return { ok: false, error: err('invalid_line', { index: i, reason: 'debit/credit must be non-negative integer Rappen' }) };
    }
    if (debit > 0 === credit > 0) {
      return { ok: false, error: err('invalid_line', { index: i, reason: 'each line is exactly one of debit or credit' }) };
    }
    // Resolve the account by id or by number, both §H-TENANT scoped.
    let accountId: string | undefined;
    let accountNumber: string | undefined;
    if (typeof line.accountId === 'string' && line.accountId.length > 0) {
      const row = ctx.store.db
        .prepare('SELECT id, number FROM account WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, line.accountId) as { id: string; number: string } | undefined;
      if (row === undefined) return { ok: false, error: err('unknown_account', { index: i, accountId: line.accountId }) };
      accountId = row.id;
      accountNumber = row.number;
    } else if (typeof line.accountNumber === 'string' && line.accountNumber.length > 0) {
      const row = ctx.store.db
        .prepare('SELECT id, number FROM account WHERE workspace_id = ? AND number = ?')
        .get(ctx.workspaceId, line.accountNumber) as { id: string; number: string } | undefined;
      if (row === undefined) return { ok: false, error: err('unknown_account', { index: i, accountNumber: line.accountNumber }) };
      accountId = row.id;
      accountNumber = row.number;
    } else {
      return { ok: false, error: err('invalid_line', { index: i, reason: 'each line names an accountNumber or accountId' }) };
    }
    let costCenterId: string | null = null;
    if (typeof line.costCenter === 'string' && line.costCenter.length > 0) {
      const cc = ctx.store.db
        .prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND code = ?')
        .get(ctx.workspaceId, line.costCenter) as { id: string } | undefined;
      if (cc === undefined) return { ok: false, error: err('unknown_cost_center', { index: i, costCenter: line.costCenter }) };
      costCenterId = cc.id;
    }
    // Q01 lo-use-date-column (Fix): a row's own date must lie in the wage month. Before, the column was
    // never read and a row of another month posted silently under the entry date.
    if (line.date !== undefined) {
      if (typeof line.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(line.date)) {
        return { ok: false, error: err('invalid_line', { index: i, field: 'date', reason: 'a row date is YYYY-MM-DD' }) };
      }
      if (line.date.slice(0, 7) !== wageMonth) {
        return { ok: false, error: err('date_mismatch', { index: i, date: line.date, wageMonth, hint: 'every row of a wage journal lies in its wage month; split the file per month' }) };
      }
    }
    // Q01 lo-use-project: a project only when the workspace turned it on, never ignored silently.
    let projectId: string | null = null;
    if (typeof line.project === 'string' && line.project.length > 0) {
      if (projectMode !== 'on') {
        return { ok: false, error: err('feature_off', { index: i, field: 'project', setting: 'payroll.line_project', hint: 'turn payroll.line_project on, or remove the project column' }) };
      }
      const pr = ctx.store.db
        .prepare('SELECT id FROM project WHERE workspace_id = ? AND code = ?')
        .get(ctx.workspaceId, line.project) as { id: string } | undefined;
      if (pr === undefined) return { ok: false, error: err('unknown_project', { index: i, project: line.project }) };
      projectId = pr.id;
    }
    prepared.push({
      accountId: accountId as string,
      accountNumber: accountNumber as string,
      debitMinor: debit,
      creditMinor: credit,
      costCenterId,
      costCenter: line.costCenter ?? null,
      description: line.description ?? null,
      projectId,
      project: projectId === null ? null : (line.project as string),
    });
  }
  return { ok: true, lines: prepared };
}

/** The balance check, in BigInt so a set that only "balances" by float loss cannot slip through. */
function balanceOf(lines: PreparedWageLine[]): { debitMinor: number; creditMinor: number; balanced: boolean; diffRappen: number } {
  let debit = 0n;
  let credit = 0n;
  for (const l of lines) {
    debit += BigInt(l.debitMinor);
    credit += BigInt(l.creditMinor);
  }
  return { debitMinor: Number(debit), creditMinor: Number(credit), balanced: debit === credit, diffRappen: Number(debit - credit) };
}

function previewPayload(
  entryDate: string,
  wageMonth: string,
  lines: PreparedWageLine[],
  lineText: WageLineTextMode,
  entryDescription: string,
): Record<string, unknown> {
  const bal = balanceOf(lines);
  return {
    entryDate,
    wageMonth,
    // Q01 lo-use-line-text (Fix): the exact text the entry will carry, so the preview promises nothing the
    // posting drops. Under `payroll.line_text=drop` the line texts are not shown, because none are kept.
    entryDescription,
    lineText,
    lines: lines.map((l) => ({
      accountId: l.accountId,
      accountNumber: l.accountNumber,
      debitMinor: l.debitMinor,
      creditMinor: l.creditMinor,
      costCenter: l.costCenter,
      description: lineText === 'drop' ? null : l.description,
      ...(l.project !== null ? { project: l.project } : {}),
    })),
    totalDebitMinor: bal.debitMinor,
    totalCreditMinor: bal.creditMinor,
    balanced: bal.balanced,
  };
}

/**
 * D173: the wage journal postings of this workspace whose month (the `YYYY-MM` of `entry_date`, the
 * only period field the hand-off carries) equals `entryDate`'s and whose entry still STANDS: an EVEN
 * chain of posted mirrors, zero included, by the one chain walk D171 owns (`wageJournalChain`). A
 * reversed posting (odd chain) frees its month for the corrected re-import. Oldest first. §H-TENANT.
 */
export function standingWageJournalsForMonth(
  ctx: WorkspaceContext,
  entryDateOrMonth: string,
): { wageJournalPostId: string; postedEntryId: string; entryDate: string }[] {
  // Q01 lo-use-wage-month: the month a posting books is its stored wage month when one was named
  // (`wage_journal_post_detail.wage_month`), else the month of its entry date (the A34 rule).
  const rows = ctx.store.db
    .prepare(
      `SELECT p.id, p.posted_entry_id, p.entry_date FROM wage_journal_posts p
         LEFT JOIN wage_journal_post_detail d ON d.wage_journal_post_id = p.id AND d.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND COALESCE(d.wage_month, substr(p.entry_date, 1, 7)) = ? AND p.run_kind = 'regular'
        ORDER BY p.created_at, p.rowid`,
    )
    .all(ctx.workspaceId, entryDateOrMonth.slice(0, 7)) as { id: string; posted_entry_id: string; entry_date: string }[];
  return rows
    .filter((r) => wageJournalChain(ctx, r.posted_entry_id).links % 2 === 0)
    .map((r) => ({ wageJournalPostId: r.id, postedEntryId: r.posted_entry_id, entryDate: r.entry_date }));
}

function monthAlreadyPosted(
  entryDate: string,
  standing: { wageJournalPostId: string; postedEntryId: string; entryDate: string }[],
): Result {
  const first = standing[0]!;
  return err('month_already_posted', {
    month: entryDate.slice(0, 7),
    wageJournalPostId: first.wageJournalPostId,
    postedEntryId: first.postedEntryId,
    standing,
    hint: 'reverse the standing posting with wage_journal_reverse first, then post the corrected journal',
  });
}

/**
 * D173 (owner Q8): the pure check of the supplementary override's shape, shared by the engine and the
 * API's pre-draft validation (`withPrevalidate`). D204: the reason is optional; only its type and its
 * pairing with `supplementary: true` are checked.
 */
export function validateSupplementary(input: { supplementary?: unknown; supplementaryReason?: unknown }): Result | undefined {
  if (input.supplementary !== undefined && typeof input.supplementary !== 'boolean') {
    return err('invalid_input', { field: 'supplementary' });
  }
  if (input.supplementaryReason !== undefined && typeof input.supplementaryReason !== 'string') {
    return err('invalid_input', { field: 'supplementaryReason' });
  }
  if (input.supplementary !== true && input.supplementaryReason !== undefined) {
    return err('invalid_input', { field: 'supplementaryReason', reason: 'a reason is given only with supplementary:true' });
  }
  return undefined;
}

/** D173: the `warn`-mode (and preview) notice naming the standing posting(s) of the month. */
function monthWarning(
  entryDate: string,
  standing: { wageJournalPostId: string; postedEntryId: string; entryDate: string }[],
): Record<string, unknown> {
  return {
    code: 'month_already_posted',
    month: entryDate.slice(0, 7),
    standing,
    hint: 'a wage journal for this month already stands; reverse it with wage_journal_reverse if this one replaces it',
  };
}

/** Q01 lo-use-line-text: the `payroll.line_text` setting values. */
export type WageLineTextMode = 'entry_description' | 'drop';

/** The distinct, non-empty line texts in file order (the part of the entry description they make up). */
function distinctLineTexts(lines: PreparedWageLine[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    const t = (l.description ?? '').trim();
    if (t === '' || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Preview then post the month's wage journal. Exactly ONE of `lines[]` (agent path) or `fileRef`
 * (parsed provider file) supplies the rows; both meet at one balanced-payload builder.
 *
 * Without `confirm` (dial off) it returns the full-entry PREVIEW and writes NOTHING, and does not
 * consume the idempotency key (P8): the natural preview-then-`confirm:true` sequence with one key
 * works. With `confirm` it calls A02 `postEntry` EXACTLY ONCE (`source:'import'`) and appends a
 * `wage_journal_posts` row in the same transaction. A02 is the sole ledger authority: it enforces the
 * `post` capability, §H-LEDGER balance and §H-PERIOD, and §H-IDEMPOTENT; a `{ok:false}` from it is
 * raised as an abort so a failed post leaves ZERO rows (the tx-commit-on-err trap).
 */
export function wageJournalPost(ctx: WorkspaceContext, input: WageJournalPostInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (typeof input.entryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.entryDate)) {
    return err('invalid_input', { field: 'entryDate' });
  }
  // D173 (owner Q8): the supplementary override's shape is validated before anything else is read.
  const supInvalid = validateSupplementary(input);
  if (supInvalid !== undefined) return supInvalid;
  const supplementary = input.supplementary === true;
  const supplementaryReason = (input.supplementaryReason ?? '').trim();
  const kindInvalid = validateRunKindStatic(input);
  if (kindInvalid !== undefined) return kindInvalid;
  const runKind: WageRunKind = input.runKind ?? 'regular';
  const runKindReason = (input.runKindReason ?? '').trim();
  const hasLines = Array.isArray(input.lines);
  const hasFile = typeof input.fileRef === 'string' && input.fileRef.length > 0;
  if (hasLines === hasFile) {
    return err('invalid_input', { field: 'lines/fileRef', reason: 'give exactly one of lines[] or fileRef' });
  }
  // Q01 lo-use-wage-month: the wage month this journal books. Under `entry_date` (default, the A34 rule) it
  // is the month of the posting date and a named one is refused rather than ignored; under `own_field` it is
  // the named month (default: the posting month), so a November wage paid on 2 December books November.
  const wageMonthMode = getSetting<'entry_date' | 'own_field'>(ctx, 'payroll.wage_month_from');
  if (input.wageMonth !== undefined) {
    if (typeof input.wageMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.wageMonth)) {
      return err('invalid_input', { field: 'wageMonth', reason: 'the wage month is YYYY-MM' });
    }
    if (wageMonthMode !== 'own_field') {
      return err('feature_off', { field: 'wageMonth', setting: 'payroll.wage_month_from', hint: 'set payroll.wage_month_from to own_field to name a wage month beside the posting date' });
    }
  }
  const wageMonth = wageMonthMode === 'own_field' && typeof input.wageMonth === 'string' ? input.wageMonth : input.entryDate.slice(0, 7);
  const lineText = getSetting<WageLineTextMode>(ctx, 'payroll.line_text');

  // Build the raw lines. The file path reads the stored provider file (E00) and parses it; the agent
  // path takes pre-structured rows directly. Both are validated BEFORE any write.
  let sourceSha256: string | null = null;
  let raw: RawWageLine[];
  if (hasFile) {
    const content = getFileContent(ctx, { fileId: input.fileRef as string });
    if (!content.ok) return content;
    const b64 = (content as { contentBase64?: string }).contentBase64;
    if (typeof b64 !== 'string') return err('file_unreadable', { fileRef: input.fileRef });
    sourceSha256 = (content as { sha256?: string }).sha256 ?? null;
    // Q05 lo-imp-saved-mapping: a mappingId naming a saved mapping supplies its columns (an explicit columnMap
    // wins key by key); an archived one is refused. Any other mappingId stays the A34 provenance label.
    let effectiveMap = input.columnMap;
    if (typeof input.mappingId === 'string' && input.mappingId !== '') {
      const saved = resolveColumnMap(ctx, input.mappingId);
      if (saved.ok) effectiveMap = mergeColumnMap(saved.columnMap, input.columnMap);
      else if (saved.error === 'mapping_archived') return saved;
    }
    const parsed = parseWageFile(Buffer.from(b64, 'base64').toString('utf8'), effectiveMap);
    if (!parsed.ok) return parsed.error;
    raw = parsed.lines;
  } else {
    const arr = input.lines as WageJournalLineInput[];
    raw = arr.map((l) => ({
      ...(l.accountNumber !== undefined ? { accountNumber: l.accountNumber } : {}),
      ...(l.accountId !== undefined ? { accountId: l.accountId } : {}),
      debitMinor: l.debitMinor ?? 0,
      creditMinor: l.creditMinor ?? 0,
      ...(l.costCenter !== undefined ? { costCenter: l.costCenter } : {}),
      ...(l.description !== undefined ? { description: l.description } : {}),
      ...(l.date !== undefined ? { date: l.date } : {}),
      ...(l.project !== undefined ? { project: l.project } : {}),
    }));
  }

  const prepared = prepareWageLines(ctx, raw, wageMonth);
  if (!prepared.ok) return prepared.error;

  // The balance is validated at the control (preview time), BEFORE A02 sees it, so an unbalanced file
  // is refused with the Rappen difference rather than sent to the ledger. A02 re-enforces §H-LEDGER
  // as the final authority.
  const bal = balanceOf(prepared.lines);
  if (!bal.balanced) {
    return err('unbalanced', { diffRappen: bal.diffRappen, debitMinor: bal.debitMinor, creditMinor: bal.creditMinor });
  }

  // D173: the month guard's mode. `supplementary` skips it for this call (the override is audited).
  // A bonus, 13th or correction run is never checked (it neither blocks nor is blocked, owner Q12).
  // Read where it is used: the preview below, and inside `run()` AFTER the idempotent replay (critic
  // LOW, 15.10.2026), so a replay never reads the setting at all.
  const guardModeNow = (): WageMonthGuardMode =>
    supplementary || runKind !== 'regular' ? 'off' : getSetting<WageMonthGuardMode>(ctx, 'payroll.month_guard');

  // The entry description, built ONCE so the preview shows exactly what posts (Q01 lo-use-line-text).
  const baseDescription = input.description ?? 'Lohnbuchung';
  const notes = [
    ...(supplementary ? [supplementaryReason === '' ? 'Nachtragsbuchung' : `Nachtragsbuchung: ${supplementaryReason}`] : []),
    ...(runKind !== 'regular' && runKindReason !== '' ? [`${RUN_KIND_LABEL_DE[runKind]}: ${runKindReason}`] : []),
    ...(wageMonth !== input.entryDate.slice(0, 7) ? [`Lohnmonat ${wageMonth}`] : []),
  ];
  const lineTexts = lineText === 'drop' ? [] : distinctLineTexts(prepared.lines);
  const entryDescription =
    (notes.length > 0 ? `${baseDescription} (${notes.join('; ')})` : baseDescription) +
    (lineTexts.length > 0 ? ` | ${lineTexts.join('; ')}` : '');

  // P8: the dial-off preview writes nothing and does not consume the key. It is never refused by the
  // guard; under `refuse` or `warn` it names the standing posting(s) so the person sees it before confirming.
  if (input.confirm !== true) {
    const guardMode = guardModeNow();
    const standingNow = guardMode === 'off' ? [] : standingWageJournalsForMonth(ctx, wageMonth);
    return ok({
      preview: previewPayload(input.entryDate, wageMonth, prepared.lines, lineText, entryDescription),
      monthGuard: guardMode,
      runKind,
      ...(standingNow.length > 0 ? { warnings: [monthWarning(wageMonth, standingNow)] } : {}),
    });
  }

  // Replay a completed post before the state-dependent guards, so a retry returns the original
  // posted entry rather than posting a second one (§H-IDEMPOTENT, asserted on ROWS).
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'wage_journal_post');
  if (replayed !== undefined) return replayed;

  const entryDate = input.entryDate;
  const postingLines: LineInput[] = prepared.lines.map((l) => ({
    account: l.accountId,
    ...(l.debitMinor > 0 ? { debit: l.debitMinor } : { credit: l.creditMinor }),
    ...(l.costCenterId !== null ? { costCenter: l.costCenterId } : {}),
  }));

  const run = (): Result => {
    // D173 (owner Q7, 15.10.2026): one STANDING wage journal per month. Checked inside the write
    // transaction, after the replay above, so a retry of the first post still replays.
    // The setting `payroll.month_guard` decides: `refuse` (default) aborts, `warn` posts and carries
    // a warning naming the standing posting(s), `off` (or a supplementary call) does not check.
    const guardMode = guardModeNow();
    const standing = guardMode === 'off' ? [] : standingWageJournalsForMonth(ctx, wageMonth);
    if (standing.length > 0 && guardMode === 'refuse') throw new HandoffAbort(monthAlreadyPosted(wageMonth, standing));
    const description = entryDescription;
    // THE ONE posting (P3): A02 is the only path to the ledger. A02 asserts `post`, checks the
    // period lock and the balance, and is itself idempotent. A `{ok:false}` MUST be raised, not
    // returned, or the surrounding tx would commit the partial write.
    // K1: `postEntryInternalChecked` posts under this composite's own idempotency scope and reads the entry back,
    // so a `post_entry` made first under `K:wjp` can never be recorded as this wage journal.
    const posted = postEntryInternalChecked(ctx, {
      date: entryDate,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      description,
      lines: postingLines,
      source: WAGE_JOURNAL_SOURCE,
      idempotencyKey: `${input.idempotencyKey}:wjp`,
    }, 'wage_journal_post_internal');
    if (!posted.ok) throw new HandoffAbort(posted);
    const postedEntryId = (posted as unknown as { entryId: string }).entryId;

    const wjpId = ctx.ids.next('wjp');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO wage_journal_posts
           (id, workspace_id, posted_entry_id, entry_date, mapping_id, source_sha256, line_count, actor, created_at, run_kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        wjpId,
        ctx.workspaceId,
        postedEntryId,
        entryDate,
        input.mappingId ?? null,
        sourceSha256,
        prepared.lines.length,
        ctx.actor,
        at,
        runKind,
      );
    // Q01 lo-use-source-beleg + lo-use-file-gate: the provider file becomes the posting's Beleg, linked to its
    // gated wage-file record (a file uploaded through the plain `files_upload` is linked here, so from now on
    // it too reads only under the personnel right). The wage month and the posted description ride along.
    let sourceFileId: string | null = null;
    if (hasFile) {
      const linked = ensureWageFileRecord(ctx, input.fileRef as string, `${input.idempotencyKey}:wf`);
      if (!linked.ok) throw new HandoffAbort(linked.error);
      sourceFileId = input.fileRef as string;
    }
    ctx.store.db
      .prepare(
        `INSERT INTO wage_journal_post_detail (wage_journal_post_id, workspace_id, wage_month, source_file_id, entry_description, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(wjpId, ctx.workspaceId, wageMonth === entryDate.slice(0, 7) ? null : wageMonth, sourceFileId, description, at);
    // Q01 lo-use-project: the reporting tag of each project line (never a journal leg, like vendor_bill.project_id).
    prepared.lines.forEach((l, index) => {
      if (l.projectId === null) return;
      ctx.store.db
        .prepare(
          `INSERT INTO wage_journal_line_project (id, workspace_id, wage_journal_post_id, line_index, project_id, account_id, debit_minor, credit_minor, entry_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('wjlp'), ctx.workspaceId, wjpId, index, l.projectId, l.accountId, l.debitMinor, l.creditMinor, entryDate);
    });
    ctx.audit.record({ entityKind: 'payroll_handoff', entityId: wjpId, action: 'post', actor: ctx.actor, at });
    // D173: the supplementary override is its own audit row (a reason, when given, stands in the entry description).
    if (supplementary) {
      ctx.audit.record({ entityKind: 'payroll_supplementary', entityId: wjpId, action: 'post', actor: ctx.actor, at });
    }
    // D173 (owner Q14): EVERY non-regular run is audited, with or without a reason (D204). The chain row
    // carries kind (its entity kind), actor and time; the reason, when given, stands in the entry description.
    if (runKind !== 'regular') {
      ctx.audit.record({ entityKind: NONREGULAR_AUDIT_KIND[runKind], entityId: wjpId, action: 'post', actor: ctx.actor, at });
    }
    // `entryId` is present so the `payroll.wage_journal_posted` automation event resolves (a preview,
    // which returns no `entryId`, emits nothing).
    return ok({
      wageJournalPostId: wjpId,
      postedEntryId,
      entryId: postedEntryId,
      runKind,
      ...(runKind !== 'regular' && runKindReason !== '' ? { runKindReason } : {}),
      ...(supplementary ? { supplementary: true, supplementaryReason: supplementaryReason === '' ? null : supplementaryReason } : {}),
      wageMonth,
      ...(sourceFileId !== null ? { sourceFileId } : {}),
      ...(standing.length > 0 ? { warnings: [monthWarning(wageMonth, standing)] } : {}),
    });
  };

  return runGuarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'wage_journal_post', run));
}

// --- Read model ----------------------------------------------------------------------------------

export interface ListPayrollHandoffsInput {
  from?: string;
  to?: string;
  savedViewId?: string;
}

/** The typed union of exports and postings, ordered by `created_at` (P5). §H-TENANT on every query. */
export function listPayrollHandoffs(ctx: WorkspaceContext, input: ListPayrollHandoffsInput): Result {
  // The G00 saved-view seam (OP10): a stored `payroll_handoff` view merges its filters underneath
  // anything named explicitly here.
  const applied = applySavedView(ctx, 'payroll_handoff', {
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
  });
  if (!applied.ok) return applied;
  const filter = applied.filter as ListPayrollHandoffsInput;

  const range = (rows: { created_at: string }[]): boolean[] =>
    rows.map((r) => {
      if (typeof filter.from === 'string' && filter.from.length > 0 && r.created_at < filter.from) return false;
      if (typeof filter.to === 'string' && filter.to.length > 0 && r.created_at > filter.to) return false;
      return true;
    });

  const exports = ctx.store.db
    .prepare('SELECT * FROM payroll_handoff_exports WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(ctx.workspaceId) as ExportRow[];
  const postings = ctx.store.db
    .prepare('SELECT * FROM wage_journal_posts WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(ctx.workspaceId) as PostingRow[];

  const detail = new Map(
    (ctx.store.db
      .prepare('SELECT wage_journal_post_id, wage_month, source_file_id FROM wage_journal_post_detail WHERE workspace_id = ?')
      .all(ctx.workspaceId) as { wage_journal_post_id: string; wage_month: string | null; source_file_id: string | null }[]).map((d) => [d.wage_journal_post_id, d]),
  );
  const exportKeep = range(exports);
  const postingKeep = range(postings);

  const rows: Record<string, unknown>[] = [];
  exports.forEach((e, i) => {
    if (!exportKeep[i]) return;
    rows.push({
      type: 'export',
      id: e.id,
      actor: e.actor,
      createdAt: e.created_at,
      asOf: e.as_of,
      format: e.format,
      employeeCount: e.employee_count,
      mutationCount: e.mutation_count,
      ahvIncluded: e.ahv_included === 1,
      ahvExcludedReason: e.ahv_excluded_reason,
      artifactDocumentId: e.artifact_document_id,
      previousExportId: e.previous_export_id,
    });
  });
  postings.forEach((p, i) => {
    if (!postingKeep[i]) return;
    rows.push({
      type: 'posting',
      id: p.id,
      actor: p.actor,
      createdAt: p.created_at,
      entryDate: p.entry_date,
      postedEntryId: p.posted_entry_id,
      // D171: the mirror that reversed this posting (derived from the ledger chain, never stored, since
      // the row is append-only by trigger), or null while it stands.
      reversalEntryId: wageJournalReversalOf(ctx, p.posted_entry_id),
      mappingId: p.mapping_id,
      lineCount: p.line_count,
      // D173 (Q12): legacy rows read 'regular' through the generation-14 column default.
      runKind: p.run_kind,
      // Q01: the wage month the posting books and its Beleg (the provider file), when recorded.
      wageMonth: detail.get(p.id)?.wage_month ?? p.entry_date.slice(0, 7),
      sourceFileId: detail.get(p.id)?.source_file_id ?? null,
    });
  });
  rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  // Q01 (D242): the gated wage-file records (each provider file TILL holds), newest first, never their bytes.
  const wageFiles = (ctx.store.db
    .prepare('SELECT id, file_id, sha256, actor, created_at FROM payroll_wage_files WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(ctx.workspaceId) as { id: string; file_id: string; sha256: string; actor: string; created_at: string }[])
    .filter((w) => range([w])[0])
    .map((w) => ({ id: w.id, fileId: w.file_id, sha256: w.sha256, actor: w.actor, createdAt: w.created_at }));
  return ok({ handoffs: rows, total: rows.length, wageFiles });
}
