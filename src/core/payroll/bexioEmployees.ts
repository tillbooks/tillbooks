/**
 * Q05 (D242), lo-imp-bexio: employees taken over from a bexio Lohn export, behind `migration.bexio_payroll` (off by
 * default). Employees only, never wage history (the gap map's decision).
 *
 * CLEAN-ROOM. The field names are bexio's PUBLIC payroll employee fields as its API documentation names them
 * (`first_name`, `last_name`, `ahv_number`, `personal_number`, `date_of_birth`, `email`; recorded in
 * `docs/ux/benchmarks/_research-spesen-raw.md`, row b-emp-fields). No bexio code or file is copied. Those fields carry
 * no employment start or rate, so the import takes `startsOn` and `employmentPct` for every row, and a `columnMap` may
 * name a column for `starts_on`, `ends_on` or `employment_pct` (or rename any field) per file.
 *
 * ONE DOOR INTO E02. Every person is created by E02's own `upsertEmployee` (which asserts `hr.manage`, and
 * `hr.sensitive` for an AHV number), inside this composite's inner idempotency scope (K1), never by an INSERT here.
 * P8: without `confirm` the verb previews and writes nothing. A replay under the same key answers the stored result; a
 * person already in E02 (same first name, last name and start date) is skipped, so a re-import creates nobody twice.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getFileContent } from '../files/index.js';
import { upsertEmployee } from '../hr/index.js';
import { getSetting } from '../settings/settings.js';

/** The fields the import reads, keyed by their canonical (bexio API) name. */
export const BEXIO_EMPLOYEE_COLUMNS = ['first_name', 'last_name', 'ahv_number', 'personal_number', 'date_of_birth', 'email', 'starts_on', 'ends_on', 'employment_pct'] as const;
type BexioColumn = (typeof BEXIO_EMPLOYEE_COLUMNS)[number];

class ImportAbort {
  constructor(public readonly result: Result) {}
}

/** Split one CSV line on `delimiter`, honouring quoted fields and doubled quotes. */
function splitLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/** `YYYY-MM-DD` or the Swiss `DD.MM.YYYY`, to ISO; null when neither. */
export function isoDate(value: string): string | null {
  const s = value.trim();
  let y: number;
  let m: number;
  let d: number;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const ch = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (iso !== null) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else if (ch !== null) {
    d = Number(ch[1]);
    m = Number(ch[2]);
    y = Number(ch[3]);
  } else {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export interface BexioEmployeeRow {
  row: number;
  firstName: string;
  lastName: string;
  startsOn: string;
  endsOn: string | null;
  employmentPct: number;
  personalNumber: string | null;
  hasAhv: boolean;
  action: 'create' | 'skip';
  reason?: 'exists' | 'duplicate_in_file';
  employeeId?: string;
}

interface ParsedRow extends BexioEmployeeRow {
  ahvNr: string | null;
}

export interface BexioEmployeesImportInput {
  fileRef: string;
  startsOn?: string;
  employmentPct?: number;
  columnMap?: Record<string, string>;
  confirm?: boolean;
  idempotencyKey: string;
}

/** The static checks (no state read), shared with the API's pre-draft validation. */
export function validateBexioImport(input: { fileRef?: unknown; startsOn?: unknown; employmentPct?: unknown; columnMap?: unknown; confirm?: unknown }): Result | undefined {
  if (typeof input.fileRef !== 'string' || input.fileRef === '') return err('invalid_input', { field: 'fileRef' });
  if (input.startsOn !== undefined && (typeof input.startsOn !== 'string' || isoDate(input.startsOn) === null)) {
    return err('invalid_input', { field: 'startsOn', reason: 'YYYY-MM-DD or DD.MM.YYYY' });
  }
  if (input.employmentPct !== undefined && (!Number.isSafeInteger(input.employmentPct) || (input.employmentPct as number) < 1 || (input.employmentPct as number) > 100)) {
    return err('invalid_input', { field: 'employmentPct', reason: 'an integer from 1 to 100' });
  }
  if (input.confirm !== undefined && typeof input.confirm !== 'boolean') return err('invalid_input', { field: 'confirm' });
  if (input.columnMap !== undefined) {
    const cm = input.columnMap;
    if (cm === null || typeof cm !== 'object' || Array.isArray(cm)) return err('invalid_input', { field: 'columnMap' });
    for (const [k, v] of Object.entries(cm as Record<string, unknown>)) {
      if (!(BEXIO_EMPLOYEE_COLUMNS as readonly string[]).includes(k)) return err('invalid_input', { field: 'columnMap', key: k, allowed: [...BEXIO_EMPLOYEE_COLUMNS] });
      if (typeof v !== 'string' || v.trim() === '') return err('invalid_input', { field: `columnMap.${k}` });
    }
  }
  return undefined;
}

function parseFile(
  content: string,
  columnMap: Record<string, string> | undefined,
  defaults: { startsOn: string | null; employmentPct: number },
): { ok: true; rows: ParsedRow[] } | { ok: false; error: Result } {
  const lines = content.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  if (lines.length < 2) return { ok: false, error: err('no_rows', {}) };
  const headerLine = lines[0] as string;
  const delimiter = (headerLine.split(';').length > headerLine.split(',').length) ? ';' : ',';
  const header = splitLine(headerLine, delimiter);
  const idx: Partial<Record<BexioColumn, number>> = {};
  for (const c of BEXIO_EMPLOYEE_COLUMNS) {
    const i = header.indexOf(columnMap?.[c] ?? c);
    if (i >= 0) idx[c] = i;
  }
  if (idx.first_name === undefined || idx.last_name === undefined) {
    return { ok: false, error: err('missing_columns', { required: ['first_name', 'last_name'], header }) };
  }
  if (idx.starts_on === undefined && defaults.startsOn === null) {
    return { ok: false, error: err('invalid_input', { field: 'startsOn', reason: 'give startsOn, or map a starts_on column' }) };
  }
  const rows: ParsedRow[] = [];
  for (let r = 1; r < lines.length; r += 1) {
    const cells = splitLine(lines[r] as string, delimiter);
    const at = (c: BexioColumn): string => {
      const i = idx[c];
      return i === undefined ? '' : (cells[i] ?? '').trim();
    };
    const firstName = at('first_name');
    const lastName = at('last_name');
    if (firstName === '' || lastName === '') return { ok: false, error: err('invalid_input', { row: r, field: 'first_name/last_name' }) };
    const startsCell = at('starts_on');
    const startsOn = startsCell === '' ? defaults.startsOn : isoDate(startsCell);
    if (startsOn === null) return { ok: false, error: err('invalid_input', { row: r, field: 'starts_on', value: startsCell }) };
    const endsCell = at('ends_on');
    const endsOn = endsCell === '' ? null : isoDate(endsCell);
    if (endsCell !== '' && endsOn === null) return { ok: false, error: err('invalid_input', { row: r, field: 'ends_on', value: endsCell }) };
    if (endsOn !== null && endsOn < startsOn) return { ok: false, error: err('invalid_input', { row: r, field: 'ends_on', reason: 'before starts_on' }) };
    const pctCell = at('employment_pct').replace(/%$/, '').trim();
    const pct = pctCell === '' ? defaults.employmentPct : Number(pctCell);
    if (!Number.isSafeInteger(pct) || pct < 1 || pct > 100) return { ok: false, error: err('invalid_input', { row: r, field: 'employment_pct', value: pctCell }) };
    const ahv = at('ahv_number');
    const personal = at('personal_number');
    rows.push({
      row: r,
      firstName,
      lastName,
      startsOn,
      endsOn,
      employmentPct: pct,
      personalNumber: personal === '' ? null : personal,
      hasAhv: ahv !== '',
      ahvNr: ahv === '' ? null : ahv,
      action: 'create',
    });
  }
  return { ok: true, rows };
}

function publicRow(r: ParsedRow): BexioEmployeeRow {
  const { ahvNr: _ahv, ...rest } = r;
  return rest;
}

/** Preview, then (with `confirm:true`) create the file's new employees through E02. */
export function importBexioEmployees(ctx: WorkspaceContext, input: BexioEmployeesImportInput): Result {
  if (getSetting<string>(ctx, 'migration.bexio_payroll') !== 'on') {
    return err('source_disabled', { setting: 'migration.bexio_payroll', hint: 'turn the bexio Lohn source on in the settings first' });
  }
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  const invalid = validateBexioImport(input);
  if (invalid !== undefined) return invalid;

  if (input.confirm === true) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_bexio_employees_import');
    if (replayed !== undefined) return replayed;
  }

  const content = getFileContent(ctx, { fileId: input.fileRef });
  if (!content.ok) return content;
  const b64 = (content as { contentBase64?: string }).contentBase64;
  if (typeof b64 !== 'string') return err('file_unreadable', { fileRef: input.fileRef });
  const parsed = parseFile(Buffer.from(b64, 'base64').toString('utf8'), input.columnMap, {
    startsOn: input.startsOn === undefined ? null : isoDate(input.startsOn),
    employmentPct: input.employmentPct ?? 100,
  });
  if (!parsed.ok) return parsed.error;

  // The AHV number travels only for a caller who holds `hr.sensitive` (E02's write gate); otherwise it is left out and
  // the answer says so (revDSG Art. 6), never refused and never silent.
  const ahvIncluded = ctx.capabilities.assert('hr.sensitive').ok;

  const seen = new Set<string>();
  for (const r of parsed.rows) {
    const identity = JSON.stringify([r.firstName.toLowerCase(), r.lastName.toLowerCase(), r.startsOn]);
    if (seen.has(identity)) {
      r.action = 'skip';
      r.reason = 'duplicate_in_file';
      continue;
    }
    seen.add(identity);
    const exists = ctx.store.db
      .prepare('SELECT id FROM employee WHERE workspace_id = ? AND lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND starts_on = ?')
      .get(ctx.workspaceId, r.firstName, r.lastName, r.startsOn) as { id: string } | undefined;
    if (exists !== undefined) {
      r.action = 'skip';
      r.reason = 'exists';
      r.employeeId = exists.id;
    }
  }
  const counts = {
    create: parsed.rows.filter((r) => r.action === 'create').length,
    skip: parsed.rows.filter((r) => r.action === 'skip').length,
  };
  const ahvNote = ahvIncluded ? {} : { ahvExcludedReason: 'missing_hr_sensitive' };

  if (input.confirm !== true) {
    return ok({ preview: { rows: parsed.rows.map(publicRow), ...counts }, ahvIncluded, ...ahvNote });
  }

  const run = (): Result => {
    const created: string[] = [];
    for (const r of parsed.rows) {
      if (r.action !== 'create') continue;
      const res = ctx.store.innerWrite('payroll_bexio_employees_import', () =>
        upsertEmployee(ctx, {
          employee: {
            firstName: r.firstName,
            lastName: r.lastName,
            startsOn: r.startsOn,
            endsOn: r.endsOn,
            employmentPct: r.employmentPct,
            ...(ahvIncluded && r.ahvNr !== null ? { ahvNr: r.ahvNr } : {}),
          },
          idempotencyKey: `${input.idempotencyKey}:emp:${r.row}`,
        }),
      );
      if (!res.ok) throw new ImportAbort(err('row_refused', { row: r.row, cause: res }));
      const id = (res as unknown as { employeeId: string }).employeeId;
      r.employeeId = id;
      created.push(id);
    }
    const at = ctx.clock.now();
    ctx.audit.record({ entityKind: 'payroll_bexio_import', entityId: input.fileRef, action: 'import', actor: ctx.actor, at });
    return ok({ created: created.length, skipped: counts.skip, employeeIds: created, rows: parsed.rows.map(publicRow), ahvIncluded, ...ahvNote });
  };

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_bexio_employees_import', run);
  } catch (e) {
    if (e instanceof ImportAbort) return e.result;
    throw e;
  }
}
