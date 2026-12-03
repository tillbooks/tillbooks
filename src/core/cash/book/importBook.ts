/**
 * D243 R01 ka-io-excel-book: read a cash book from a CSV or Excel file (the shared tabular reader,
 * `src/core/tabular/`), preview it, and book it.
 *
 * `parseCashBookFile` READS ONLY: it finds the columns by their header (Datum, Text or Buchungstext, Einnahme,
 * Ausgabe, Grund, Partei), turns each row into a `book_cash_entry` input and runs the same checks the single
 * entry runs (`planCashEntry`), so the preview's errors are the import's. `importCashBook` books every valid row
 * as one entry under the closed scope `import_cash_book_internal`, keyed per row on `<key>:<line>`, and the whole
 * import is memoised on its key: a replay books nothing twice. A row with an error is skipped and listed.
 * Amounts are parsed without a float (`parseSwissAmount`). §H-TENANT through `planCashEntry`.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { readTable, isTabularFailure } from '../../tabular/index.js';
import { parseSwissAmount } from '../../ledger/importMigration.js';
import { isPlanRejection, planCashEntry, writePlannedEntry } from './entries.js';
import type { BookCashEntryInput } from './entries.js';
import { listReasons } from './reasons.js';

const MAX_BASE64 = 8 * 1024 * 1024;

const HEADER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  date: ['datum', 'date', 'buchungsdatum'],
  text: ['text', 'buchungstext', 'beschreibung', 'description'],
  in: ['einnahme', 'einnahmen', 'income', 'in'],
  out: ['ausgabe', 'ausgaben', 'expense', 'out'],
  reason: ['grund', 'reason', 'kategorie'],
  party: ['partei', 'party', 'von/an', 'empfänger', 'lieferant'],
};

function findColumn(headers: readonly string[], role: string): string | null {
  const aliases = HEADER_ALIASES[role] ?? [];
  return headers.find((h) => aliases.includes(h.trim().toLowerCase())) ?? null;
}

/** `dd.mm.yyyy`, `dd.mm.yy` or ISO to ISO, or null. */
function isoDate(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(t);
  if (m === null) return null;
  const year = m[3]!.length === 2 ? `20${m[3]}` : m[3]!;
  const iso = `${year}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? null : iso;
}

interface ParsedRow {
  readonly line: number;
  readonly input: BookCashEntryInput | null;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function parseRows(ctx: WorkspaceContext, input: { content?: unknown; filename?: unknown; registerId?: unknown }): { rows: ParsedRow[]; headers: string[] } | Result {
  if (typeof input.content !== 'string' || input.content === '' || input.content.length > MAX_BASE64) return err('invalid_input', { field: 'content' });
  if (typeof input.filename !== 'string' || input.filename === '') return err('invalid_input', { field: 'filename' });
  const bytes = new Uint8Array(Buffer.from(input.content, 'base64'));
  const table = readTable({ bytes }, { container: /\.xlsx$/i.test(input.filename) ? 'xlsx' : 'auto', maxRows: 5000 });
  if (isTabularFailure(table)) return err('unreadable_file', { code: table.code, reason: table.reason });
  const cols = {
    date: findColumn(table.headers, 'date'),
    text: findColumn(table.headers, 'text'),
    in: findColumn(table.headers, 'in'),
    out: findColumn(table.headers, 'out'),
    reason: findColumn(table.headers, 'reason'),
    party: findColumn(table.headers, 'party'),
  };
  if (cols.date === null || (cols.in === null && cols.out === null)) {
    return err('cash_book_columns_missing', { headers: table.headers, need: ['Datum', 'Einnahme or Ausgabe'] });
  }
  const reasons = listReasons(ctx);
  const byName = new Map(reasons.map((r) => [r.name.toLowerCase(), r.code]));
  const rows: ParsedRow[] = table.records.map((rec, i) => {
    const line = table.lines[i] ?? i + 2;
    const errors: string[] = [];
    const date = isoDate(cols.date === null ? undefined : rec[cols.date]);
    if (date === null) errors.push('date_unreadable');
    const inMinor = cols.in === null ? undefined : parseSwissAmount(rec[cols.in]);
    const outMinor = cols.out === null ? undefined : parseSwissAmount(rec[cols.out]);
    if (inMinor === null || outMinor === null) errors.push('amount_unreadable');
    const hasIn = typeof inMinor === 'number' && inMinor !== 0;
    const hasOut = typeof outMinor === 'number' && outMinor !== 0;
    if (hasIn === hasOut) errors.push(hasIn ? 'both_in_and_out' : 'no_amount');
    const reasonRaw = cols.reason === null ? '' : (rec[cols.reason] ?? '').trim();
    const reasonId = reasonRaw === '' ? undefined : byName.get(reasonRaw.toLowerCase()) ?? reasonRaw;
    if (reasonId === undefined) errors.push('no_reason');
    if (errors.length > 0) return { line, input: null, errors, warnings: [] };
    const direction = hasIn ? 'in' : 'out';
    const amount = (hasIn ? inMinor : outMinor) as number;
    const text = cols.text === null ? undefined : rec[cols.text];
    const party = cols.party === null ? undefined : rec[cols.party];
    const entry: BookCashEntryInput = {
      ...(input.registerId !== undefined ? { registerId: input.registerId } : {}),
      direction,
      amountMinor: Math.abs(amount),
      date,
      reasonId,
      ...(text !== undefined && text.trim() !== '' ? { text } : {}),
      ...(party !== undefined && party.trim() !== '' ? { party } : {}),
    };
    const plan = planCashEntry(ctx, entry);
    if (isPlanRejection(plan)) return { line, input: entry, errors: [String((plan as { error?: unknown }).error)], warnings: [] };
    return { line, input: entry, errors: [], warnings: plan.warnings };
  });
  return { rows, headers: table.headers };
}

export function parseCashBookFile(ctx: WorkspaceContext, input: { content?: unknown; filename?: unknown; registerId?: unknown }): Result {
  const parsed = parseRows(ctx, input);
  if ('ok' in parsed) return parsed;
  const valid = parsed.rows.filter((r) => r.errors.length === 0);
  return ok({
    headers: parsed.headers,
    rows: parsed.rows,
    wouldBook: valid.map((r) => r.input),
    validCount: valid.length,
    errorCount: parsed.rows.length - valid.length,
  });
}

export function importCashBook(outer: WorkspaceContext, input: { content?: unknown; filename?: unknown; registerId?: unknown; idempotencyKey?: unknown }): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  const key = input.idempotencyKey;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'import_cash_book');
  if (replayed !== undefined) return replayed;
  const parsed = parseRows(ctx, input);
  if ('ok' in parsed) return parsed;
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'import_cash_book', (): Result => {
    const booked: { line: number; entryId: string }[] = [];
    const skipped: { line: number; errors: readonly string[] }[] = [];
    for (const row of parsed.rows) {
      if (row.errors.length > 0 || row.input === null) {
        skipped.push({ line: row.line, errors: row.errors });
        continue;
      }
      // Re-planned in order, so the negative check sees the rows booked before it.
      const plan = planCashEntry(ctx, row.input);
      if (isPlanRejection(plan)) {
        skipped.push({ line: row.line, errors: [String((plan as { error?: unknown }).error)] });
        continue;
      }
      const written = writePlannedEntry(ctx, plan, `${key}:${row.line}`, 'import_cash_book_internal');
      if (!written.ok) {
        skipped.push({ line: row.line, errors: [String(written.error)] });
        continue;
      }
      booked.push({ line: row.line, entryId: written.entryId as string });
    }
    return ok({ booked, skipped, bookedCount: booked.length, skippedCount: skipped.length });
  });
}
