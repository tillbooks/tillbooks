/**
 * D239 pj-io-import-time and pj-io-export: hours in and out as CSV.
 *
 * IMPORT is a preview + commit pair (the G09 shape): `time_import_preview` reads the CSV and answers, per line,
 * the entry it would create or why it refuses, plus a SHA-256 of the input; `time_import_commit` takes the same
 * CSV and that hash and writes every importable line in ONE transaction through the same guarded insert
 * `time_log` uses (`logEntryCore`), so an import can never do what a manual log could not. A line that fails at
 * commit rolls the whole import back. Recognised headers (German or English, any order, `;`, `,` or tab):
 * date/datum, project/projekt (code or name), duration/dauer/minutes/minuten/hours/stunden, notes/notiz/
 * beschreibung, billable/verrechenbar, user/person/mitarbeiter, activity/tätigkeit (item SKU or name).
 *
 * EXPORT answers the filtered sheet (`time_list`'s filters) as a `;`-separated CSV with a header row.
 * Excel is not built: no workbook helper exists in the engine (open point).
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { parseDuration } from './policy.js';
import { logEntryCore, timeList } from './time.js';
import type { TimeListFilter } from './time.js';
import { formulaSafe } from '../tabular/formulaSafe.js';

interface ParsedLine {
  line: number;
  ok: boolean;
  error?: string;
  detail?: Record<string, unknown>;
  entry?: {
    userId: string;
    projectId: string;
    startedAt: string;
    minutes: number;
    notes?: string;
    billable: boolean;
    itemId?: string;
  };
}

const HEADERS: Record<string, readonly string[]> = {
  date: ['date', 'datum', 'tag', 'day'],
  project: ['project', 'projekt', 'projektnummer', 'project code'],
  duration: ['duration', 'dauer', 'minutes', 'minuten', 'hours', 'stunden', 'zeit', 'time'],
  notes: ['notes', 'notiz', 'beschreibung', 'description', 'text', 'kommentar'],
  billable: ['billable', 'verrechenbar', 'abrechenbar'],
  user: ['user', 'person', 'mitarbeiter', 'employee'],
  activity: ['activity', 'tätigkeit', 'leistung', 'service'],
};

/**
 * The reverse of the export's formula guard (`tabular/formulaSafe.ts`, CWE-1236): a cell this engine wrote as
 * `'=…`, `'+…`, `'-…`, `'@…` (or a tab or CR lead) reads back without the apostrophe, so an export re-imports as it was
 * (a Kunde "+Plus AG", a Projekt code "-A12", a Notiz "- Telefon"). Any other leading apostrophe is the user's own text.
 */
function unguard(cell: string): string {
  return /^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell;
}

export function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i] as string;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      out.push(unguard(cur.trim()));
      cur = '';
    } else cur += c;
  }
  out.push(unguard(cur.trim()));
  return out;
}

export function detectSeparator(header: string): string {
  const counts = [';', '\t', ','].map((s) => [s, header.split(s).length] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return (counts[0] as readonly [string, number])[0];
}

/** `31.12.2026`, `31.12.26` or `2026-12-31`, optionally with a time `08:30`. */
export function parseDate(text: string): string | null {
  const t = text.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(t);
  let y: string;
  let mo: string;
  let d: string;
  let hh: string | undefined;
  let mm: string | undefined;
  if (m) {
    [, y, mo, d, hh, mm] = m as unknown as [string, string, string, string, string | undefined, string | undefined];
  } else {
    m = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(t);
    if (!m) return null;
    d = (m[1] as string).padStart(2, '0');
    mo = (m[2] as string).padStart(2, '0');
    y = (m[3] as string).length === 2 ? `20${m[3]}` : (m[3] as string);
    hh = m[4];
    mm = m[5];
  }
  const day = `${y}-${mo}-${d}`;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
  return hh === undefined ? day : `${day}T${hh.padStart(2, '0')}:${mm}:00`;
}

function parseBool(text: string | undefined): boolean {
  if (text === undefined || text.trim() === '') return true;
  return !/^(0|nein|no|false|n|nicht)$/i.test(text.trim());
}

export interface TimeImportInput {
  csv?: string;
  /** Whose time a line without a user column is (default: the caller's actor). */
  userId?: string;
  expectPreviewSha256?: string;
  idempotencyKey?: string;
}

function digest(csv: string, userId: string): string {
  return createHash('sha256').update(`${userId}\n${csv}`).digest('hex');
}

function parseCsv(ctx: WorkspaceContext, csv: string, defaultUser: string): ParsedLine[] | Result {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return err('invalid_input', { field: 'csv', reason: 'a header row and at least one line' });
  const sep = detectSeparator(lines[0] as string);
  const header = splitLine(lines[0] as string, sep).map((h) => h.toLowerCase());
  const col: Record<string, number> = {};
  for (const [key, names] of Object.entries(HEADERS)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) col[key] = i;
  }
  if (col.date === undefined || col.project === undefined || col.duration === undefined) {
    return err('invalid_input', { field: 'csv', reason: 'needs date, project and duration columns', header });
  }
  const hoursColumn = /^(hours|stunden)$/.test(header[col.duration] as string);

  const projects = ctx.store.db
    .prepare('SELECT id, code, name FROM project WHERE workspace_id = ?')
    .all(ctx.workspaceId) as { id: string; code: string | null; name: string }[];
  const items = ctx.store.db
    .prepare('SELECT id, item_sku, name FROM item WHERE workspace_id = ?')
    .all(ctx.workspaceId) as { id: string; item_sku: string | null; name: string }[];

  const out: ParsedLine[] = [];
  lines.slice(1).forEach((raw, i) => {
    const line = i + 2;
    const cells = splitLine(raw, sep);
    const get = (k: string): string | undefined => (col[k] === undefined ? undefined : cells[col[k] as number]);
    const startedAt = parseDate(get('date') ?? '');
    if (startedAt === null) return out.push({ line, ok: false, error: 'invalid_date', detail: { value: get('date') } });
    const pRef = (get('project') ?? '').trim();
    const project = projects.find((p) => p.code === pRef) ?? projects.find((p) => p.name.toLowerCase() === pRef.toLowerCase());
    if (project === undefined) return out.push({ line, ok: false, error: 'project_not_found', detail: { value: pRef } });
    const durText = (get('duration') ?? '').trim();
    const minutes = hoursColumn && /^\d+$/.test(durText) ? Number(durText) * 60 : parseDuration(durText);
    if (minutes === null || minutes <= 0 || minutes > 1440) return out.push({ line, ok: false, error: 'invalid_minutes', detail: { value: durText } });
    let itemId: string | undefined;
    const aRef = get('activity')?.trim();
    if (aRef !== undefined && aRef !== '') {
      const item = items.find((it) => it.item_sku === aRef) ?? items.find((it) => it.name.toLowerCase() === aRef.toLowerCase());
      if (item === undefined) return out.push({ line, ok: false, error: 'item_not_found', detail: { value: aRef } });
      itemId = item.id;
    }
    const user = get('user')?.trim();
    const notes = get('notes')?.trim();
    out.push({
      line,
      ok: true,
      entry: {
        userId: user !== undefined && user !== '' ? user : defaultUser,
        projectId: project.id,
        startedAt: startedAt.length === 10 ? startedAt : new Date(`${startedAt}Z`).toISOString(),
        minutes,
        ...(notes !== undefined && notes !== '' ? { notes } : {}),
        billable: parseBool(get('billable')),
        ...(itemId === undefined ? {} : { itemId }),
      },
    });
    return undefined;
  });
  return out;
}

/** The `time_import_preview` read: what an import would create, line by line, and the hash a commit needs. */
export function timeImportPreview(ctx: WorkspaceContext, input: TimeImportInput): Result {
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  const defaultUser = input.userId ?? ctx.actor;
  const parsed = parseCsv(ctx, input.csv, defaultUser);
  if (!Array.isArray(parsed)) return parsed;
  const lines = parsed;
  return ok({
    lines,
    importable: lines.filter((l) => l.ok).length,
    refused: lines.filter((l) => !l.ok).length,
    totalMinutes: lines.reduce((s, l) => s + (l.entry?.minutes ?? 0), 0),
    previewSha256: digest(input.csv, defaultUser),
  });
}

class ImportAbort extends Error {
  constructor(readonly result: Result) {
    super('time import aborted');
  }
}

/** The `time_import_commit` write: every importable line, in one transaction, under the preview's hash. */
export function timeImportCommit(ctx: WorkspaceContext, input: TimeImportInput): Result {
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  if (typeof input.expectPreviewSha256 !== 'string') return err('invalid_input', { field: 'expectPreviewSha256' });
  const csv = input.csv;
  const defaultUser = input.userId ?? ctx.actor;

  const run = (): Result => {
    if (digest(csv, defaultUser) !== input.expectPreviewSha256) {
      return err('preview_stale', { expected: input.expectPreviewSha256, reason: 'the CSV is not the one previewed' });
    }
    const parsed = parseCsv(ctx, csv, defaultUser);
    if (!Array.isArray(parsed)) return parsed;
    const importable = parsed.filter((l) => l.ok);
    if (importable.length === 0) return err('nothing_to_import', { refused: parsed.length });
    try {
      return ctx.store.tx(() => {
        const entryIds: string[] = [];
        for (const l of importable) {
          const res = logEntryCore(ctx, l.entry as NonNullable<ParsedLine['entry']>, 'time_import_commit');
          if (!res.ok) throw new ImportAbort(err('import_line_refused', { line: l.line, refusal: res }));
          entryIds.push((res as unknown as { entry: { id: string } }).entry.id);
        }
        return ok({ importedCount: entryIds.length, entryIds, refusedLines: parsed.filter((l) => !l.ok).map((l) => l.line) });
      });
    } catch (e) {
      if (e instanceof ImportAbort) return e.result;
      throw e;
    }
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'time_import_commit', run);
  }
  return run();
}

export function csvCell(value: unknown): string {
  const s = formulaSafe(value === null || value === undefined ? '' : String(value));
  return /[;"\n\r]/.test(s) || s !== String(value ?? '') ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The `time_export` read: the sheet `time_list` answers for the same filter, as CSV. */
export function timeExport(ctx: WorkspaceContext, filter: TimeListFilter = {}): Result {
  const listed = timeList(ctx, filter);
  if (!listed.ok) return listed;
  const body = listed as unknown as {
    entries: {
      workDay: string;
      projectId: string;
      userId: string;
      minutes: number | null;
      billedMinutes: number;
      billable: boolean;
      rateMinor: number | null;
      rateCurrency: string;
      valueMinor: number | null;
      status: string;
      notes: string | null;
      itemId: string | null;
    }[];
  };
  const projects = new Map(
    (ctx.store.db.prepare('SELECT id, code, name FROM project WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; code: string | null; name: string }[]).map(
      (p) => [p.id, p] as const,
    ),
  );
  const header = ['Datum', 'Projekt', 'Projektname', 'Person', 'Minuten', 'Verrechnete Minuten', 'Verrechenbar', 'Satz', 'Währung', 'Betrag', 'Status', 'Tätigkeit', 'Notiz'];
  const lines = [header.join(';')];
  for (const e of body.entries) {
    const p = projects.get(e.projectId);
    lines.push(
      [
        e.workDay,
        p?.code ?? '',
        p?.name ?? e.projectId,
        e.userId,
        e.minutes ?? '',
        e.billedMinutes,
        e.billable ? 'ja' : 'nein',
        e.rateMinor === null ? '' : (e.rateMinor / 100).toFixed(2),
        e.rateCurrency,
        e.valueMinor === null ? '' : (e.valueMinor / 100).toFixed(2),
        e.status,
        e.itemId ?? '',
        e.notes ?? '',
      ]
        .map(csvCell)
        .join(';'),
    );
  }
  return ok({ csv: `${lines.join('\n')}\n`, rowCount: body.entries.length, filename: 'zeit.csv' });
}
