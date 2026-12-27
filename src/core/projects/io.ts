/**
 * D239 pj-io-import-projects and pj-io-export (projects): projects and activities in, projects out, as CSV.
 *
 * IMPORT is a preview + commit pair (the `time_import_*` shape, G09): `project_import_preview` reads the CSV and
 * answers, per line, the project (or activity) it would create or why it refuses, plus a SHA-256 of the input;
 * `project_import_commit` takes the same CSV and that hash and creates every importable line in ONE transaction
 * through the same `createProject` / `createItem` a person uses, so an import can never do what the form could not.
 * A line that fails at commit rolls the whole import back.
 *
 * `kind = projects` (default) recognises, German or English, any order, `;`, `,` or tab: number/nummer/projektnummer,
 * name/projektname/bezeichnung, client/kunde/kontakt (the contact's name or id), start/beginn, end/ende,
 * budget, hours/stunden, billing/verrechnung (`hourly`, `fixed`, `none`, or Aufwand, Pauschal, keine). A project
 * whose number already exists is refused (`code_taken`), never overwritten. `kind = activities` reads name/
 * bezeichnung/tätigkeit, number/nummer/sku and price/preis/stundensatz as service items. The column names are generic
 * (functional observation of exports in the field, no vendor format copied); every fixture is synthetic.
 *
 * EXPORT answers the project list (`project_list`'s filters) as a `;`-separated CSV with a header row.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createItem } from '../sales/item.js';
import { csvCell, detectSeparator, parseDate, splitLine } from '../time/io.js';
import { createProject, listProjects } from './projects.js';
import { ownFieldsProblem, ownFieldsTold } from '../customization/ownValues.js';
import { keySpent } from '../sales/itemExpected.js';
import { budgetMinutesFromHours } from './record.js';

const PROJECT_HEADERS: Record<string, readonly string[]> = {
  code: ['number', 'nummer', 'projektnummer', 'project number', 'nr', 'code'],
  name: ['name', 'projektname', 'bezeichnung', 'project', 'projekt', 'titel'],
  client: ['client', 'customer', 'kunde', 'kontakt', 'contact', 'auftraggeber'],
  start: ['start', 'beginn', 'startdatum', 'start date'],
  end: ['end', 'ende', 'enddatum', 'end date'],
  budget: ['budget', 'budget chf', 'kostendach'],
  hours: ['hours', 'stunden', 'budget hours', 'budgetstunden'],
  billing: ['billing', 'verrechnung', 'abrechnung', 'billing method'],
};
const ACTIVITY_HEADERS: Record<string, readonly string[]> = {
  name: ['name', 'bezeichnung', 'tätigkeit', 'taetigkeit', 'activity', 'leistung'],
  sku: ['number', 'nummer', 'sku', 'artikelnummer', 'code', 'nr'],
  price: ['price', 'preis', 'stundensatz', 'rate', 'ansatz'],
};

const BILLING_WORDS: Record<string, string> = {
  hourly: 'hourly', aufwand: 'hourly', 'nach aufwand': 'hourly', stunden: 'hourly',
  fixed: 'fixed', pauschal: 'fixed', fix: 'fixed', festpreis: 'fixed',
  none: 'none', keine: 'none', 'nicht verrechnet': 'none', intern: 'none',
};

export interface ProjectImportInput {
  csv?: string;
  kind?: 'projects' | 'activities';
  expectPreviewSha256?: string;
  idempotencyKey?: string;
}

interface Line {
  line: number;
  ok: boolean;
  error?: string;
  detail?: Record<string, unknown>;
  project?: { code?: string; name: string; contactId: string; startsOn?: string; endsOn?: string; budgetMinor: number; budgetHours: number; billingMethod?: string };
  activity?: { name: string; sku?: string; defaultUnitPriceMinor: number };
}

/** `1'250.50`, `1250,50` or `1250` as Rappen, or null. */
function parseAmount(text: string): number | null {
  const t = text.trim().replace(/['\s]/g, '').replace(/^CHF/i, '');
  if (t === '') return 0;
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.replace(',', '.').split('.') as [string, string?];
  return Number(whole) * 100 + Number((frac ?? '').padEnd(2, '0'));
}

function columns(header: string[], names: Record<string, readonly string[]>): Record<string, number> {
  const col: Record<string, number> = {};
  for (const [key, list] of Object.entries(names)) {
    const i = header.findIndex((h) => list.includes(h));
    if (i >= 0) col[key] = i;
  }
  return col;
}

function digest(kind: string, csv: string): string {
  return createHash('sha256').update(`${kind}\n${csv}`).digest('hex');
}

/** `spokenFor` takes every item number the file states, on a refused line too (US-D00.71). */
function parse(ctx: WorkspaceContext, csv: string, kind: 'projects' | 'activities', spokenFor = new Set<string>()): Line[] | Result {
  const rows = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (rows.length < 2) return err('invalid_input', { field: 'csv', reason: 'a header row and at least one line' });
  const sep = detectSeparator(rows[0] as string);
  const header = splitLine(rows[0] as string, sep).map((h) => h.toLowerCase());
  const out: Line[] = [];
  if (kind === 'activities') {
    const col = columns(header, ACTIVITY_HEADERS);
    if (col.name === undefined) return err('invalid_input', { field: 'csv', reason: 'needs a name column', header });
    const skus = new Set((ctx.store.db.prepare('SELECT item_sku FROM item WHERE workspace_id = ? AND item_sku IS NOT NULL').all(ctx.workspaceId) as { item_sku: string }[]).map((r) => r.item_sku));
    rows.slice(1).forEach((raw, i) => {
      const cells = splitLine(raw, sep);
      const get = (k: string) => (col[k] === undefined ? '' : (cells[col[k] as number] ?? '').trim());
      const line = i + 2;
      const name = get('name');
      const sku = get('sku');
      if (sku !== '') spokenFor.add(sku);
      if (name === '') return void out.push({ line, ok: false, error: 'invalid_input', detail: { field: 'name' } });
      if (sku !== '' && skus.has(sku)) return void out.push({ line, ok: false, error: 'sku_taken', detail: { sku } });
      if (sku !== '') skus.add(sku);
      const price = parseAmount(get('price'));
      if (price === null) return void out.push({ line, ok: false, error: 'invalid_amount', detail: { value: get('price') } });
      out.push({ line, ok: true, activity: { name, ...(sku !== '' ? { sku } : {}), defaultUnitPriceMinor: price } });
    });
    return out;
  }
  const col = columns(header, PROJECT_HEADERS);
  if (col.name === undefined || col.client === undefined) return err('invalid_input', { field: 'csv', reason: 'needs name and client columns', header });
  const contacts = ctx.store.db
    .prepare('SELECT id, name FROM contact WHERE workspace_id = ? AND merged_into_id IS NULL')
    .all(ctx.workspaceId) as { id: string; name: string }[];
  const codes = new Set((ctx.store.db.prepare('SELECT code FROM project WHERE workspace_id = ?').all(ctx.workspaceId) as { code: string }[]).map((r) => r.code));
  rows.slice(1).forEach((raw, i) => {
    const cells = splitLine(raw, sep);
    const get = (k: string) => (col[k] === undefined ? '' : (cells[col[k] as number] ?? '').trim());
    const line = i + 2;
    const name = get('name');
    if (name === '') return void out.push({ line, ok: false, error: 'invalid_input', detail: { field: 'name' } });
    const ref = get('client');
    const contact = contacts.find((c) => c.id === ref) ?? contacts.find((c) => c.name.toLowerCase() === ref.toLowerCase());
    if (contact === undefined) return void out.push({ line, ok: false, error: 'contact_not_found', detail: { value: ref } });
    const code = get('code');
    if (code !== '' && codes.has(code)) return void out.push({ line, ok: false, error: 'code_taken', detail: { code } });
    if (code !== '') codes.add(code);
    const day = (k: string): string | null | undefined => {
      const v = get(k);
      if (v === '') return undefined;
      const d = parseDate(v);
      return d === null ? null : d.slice(0, 10);
    };
    const startsOn = day('start');
    const endsOn = day('end');
    if (startsOn === null || endsOn === null) return void out.push({ line, ok: false, error: 'invalid_date', detail: { start: get('start'), end: get('end') } });
    const budget = parseAmount(get('budget'));
    if (budget === null) return void out.push({ line, ok: false, error: 'invalid_amount', detail: { value: get('budget') } });
    const hoursText = get('hours').replace(',', '.');
    const hours = hoursText === '' ? 0 : Number(hoursText);
    if (budgetMinutesFromHours(hours) === null) return void out.push({ line, ok: false, error: 'invalid_hours', detail: { value: get('hours') } });
    const billingWord = get('billing').toLowerCase();
    const billingMethod = billingWord === '' ? undefined : BILLING_WORDS[billingWord];
    if (billingWord !== '' && billingMethod === undefined) return void out.push({ line, ok: false, error: 'invalid_billing_method', detail: { value: get('billing') } });
    out.push({
      line,
      ok: true,
      project: {
        ...(code !== '' ? { code } : {}),
        name,
        contactId: contact.id,
        ...(startsOn !== undefined ? { startsOn } : {}),
        ...(endsOn !== undefined ? { endsOn } : {}),
        budgetMinor: budget,
        budgetHours: hours,
        ...(billingMethod !== undefined ? { billingMethod } : {}),
      },
    });
  });
  return out;
}

function kindOf(input: ProjectImportInput): 'projects' | 'activities' | null {
  const k = input.kind ?? 'projects';
  return k === 'projects' || k === 'activities' ? k : null;
}

/** The `project_import_preview` read: what an import would create, line by line, and the hash a commit needs. */
export function projectImportPreview(ctx: WorkspaceContext, input: ProjectImportInput): Result {
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  const kind = kindOf(input);
  if (kind === null) return err('invalid_input', { field: 'kind', known: ['projects', 'activities'] });
  const parsed = parse(ctx, input.csv, kind);
  if (!Array.isArray(parsed)) return parsed;
  return ok({ kind, lines: parsed, importable: parsed.filter((l) => l.ok).length, refused: parsed.filter((l) => !l.ok).length, previewSha256: digest(kind, input.csv) });
}

class ImportAbort extends Error {
  constructor(readonly result: Result) {
    super('project import aborted');
  }
}

/** The `project_import_commit` write: every importable line in one transaction, under the preview's hash. */
export function projectImportCommit(ctx: WorkspaceContext, input: ProjectImportInput): Result {
  if (typeof input.csv !== 'string' || input.csv.trim() === '') return err('invalid_input', { field: 'csv' });
  if (typeof input.expectPreviewSha256 !== 'string') return err('invalid_input', { field: 'expectPreviewSha256' });
  const kind = kindOf(input);
  if (kind === null) return err('invalid_input', { field: 'kind', known: ['projects', 'activities'] });
  const csv = input.csv;
  const run = (): Result => {
    if (digest(kind, csv) !== input.expectPreviewSha256) return err('preview_stale', { expected: input.expectPreviewSha256 });
    const spokenFor = new Set<string>();
    const parsed = parse(ctx, csv, kind, spokenFor);
    if (!Array.isArray(parsed)) return parsed;
    const importable = parsed.filter((l) => l.ok);
    if (importable.length === 0) return err('nothing_to_import', { refused: parsed.length });
    try {
      return ctx.store.tx(() => {
        const ids: string[] = [];
        for (const l of importable) {
          const res =
            kind === 'projects'
              ? createProject(ctx, l.project as NonNullable<Line['project']>)
              : createItem(ctx, { ...(l.activity as NonNullable<Line['activity']>), kind: 'service', unit: 'hour' }, spokenFor);
          if (!res.ok) throw new ImportAbort(err('import_line_refused', { line: l.line, refusal: res }));
          const body = res as unknown as { project?: { id: string }; item?: { id: string } };
          ids.push((body.project?.id ?? body.item?.id) as string);
        }
        // Under `mark` the projects are made and the answer names what each of them still lacks, once.
        return ok({ kind, importedCount: ids.length, ids, refusedLines: parsed.filter((l) => !l.ok).map((l) => l.line), ...(kind === 'projects' && ids[0] !== undefined ? ownFieldsTold(ctx, 'project', ids[0]) : {}) });
      });
    } catch (e) {
      if (e instanceof ImportAbort) return e.result;
      throw e;
    }
  };
  // US-G00.10: a file has no column for an own field. Under `stop` a project is not made without its compulsory
  // ones, so the import says so before it writes and before it remembers its key (the rule of `ownFieldsRefusal`):
  // the same call goes through once the field has a start value. A key that already wrote is answered as it was.
  if (kind === 'projects' && !keySpent(ctx, 'project_import_commit', input.idempotencyKey)) {
    const lacks = ownFieldsProblem(ctx, 'project', undefined);
    if (lacks !== undefined) return err('import_line_refused', { refusal: lacks });
  }
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_import_commit', run);
  }
  return run();
}

/** The `project_export` read: the project list `project_list` answers for the same filter, as CSV. */
export function projectExport(ctx: WorkspaceContext, filter: Parameters<typeof listProjects>[1] = {}): Result {
  const listed = listProjects(ctx, filter);
  if (!listed.ok) return listed;
  const projects = (listed as unknown as { projects: Record<string, unknown>[] }).projects;
  const contacts = new Map(
    (ctx.store.db.prepare('SELECT id, name FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; name: string }[]).map((c) => [c.id, c.name] as const),
  );
  const header = ['Nummer', 'Name', 'Kunde', 'Status', 'Verrechnung', 'Währung', 'Budget', 'Budget Stunden', 'Pauschale', 'Beginn', 'Ende'];
  const money = (minor: unknown) => (typeof minor === 'number' ? (minor / 100).toFixed(2) : '');
  const lines = [header.join(';')];
  for (const p of projects) {
    lines.push(
      [p.code, p.name, contacts.get(p.contactId as string) ?? '', p.status, p.billingMethod, p.currency, money(p.budgetMinor), p.budgetHours, money(p.fixedFeeMinor), p.startsOn ?? '', p.endsOn ?? '']
        .map(csvCell)
        .join(';'),
    );
  }
  return ok({ csv: `${lines.join('\n')}\n`, count: projects.length, filename: 'projekte.csv' });
}
