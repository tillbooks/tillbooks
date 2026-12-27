/**
 * D243 R01 ka-io-excel-book: read a cash book from a CSV or Excel file (the shared tabular reader,
 * `src/core/tabular/`), preview it, and book it.
 *
 * `parseCashBookFile` READS ONLY: it finds the columns by their header (Datum, Text or Buchungstext, Einnahme,
 * Ausgabe, Grund, Partei), turns each row into a `book_cash_entry` input and runs the same checks the single
 * entry runs (`planCashEntry`), so the preview's errors are the import's. `importCashBook` books every valid row
 * as one entry under the closed scope `import_cash_book_internal`, keyed per row on `<key>:<line>`, and the whole
 * import is memoised on its key: a replay books nothing twice. A row with an error is skipped and listed.
 * A row whose entry already stands on the Kasse is told by `standingRows` (`cash.import_duplicates`), so the same file
 * sent again under a new key does not book the cash book twice.
 * Amounts are parsed without a float (`parseSwissAmount`). §H-TENANT through `planCashEntry`.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { readTable, isTabularFailure } from '../../tabular/index.js';
import { parseSwissAmount } from '../../ledger/importMigration.js';
import { getSetting } from '../../settings/settings.js';
import { isLiveNow } from '../../ledger/reversalChain.js';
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
  /** The standing entry this row repeats. */
  readonly duplicateOf?: string;
}

const ALREADY_BOOKED = 'already_in_cash_book';

const same = (s: string | null | undefined): string => (s ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('de-CH');

interface StandingEntry {
  readonly id: string;
  readonly entryId: string;
  readonly amountMinor: number;
  readonly text: string | null;
  readonly party: string | null;
  readonly vat: string | null;
  readonly reason: string | null;
}

interface StandingPart {
  readonly cashEntryId: string;
  readonly amountMinor: number;
  readonly text: string | null;
  readonly reason: string | null;
}

/** One thing that stands and can answer for one row of the file. */
interface Answer {
  readonly entryId: string;
  readonly amountMinor: number;
  readonly fits: (row: FileRow) => boolean;
}

/** A row of the file, as the book would keep it. */
interface FileRow {
  readonly index: number;
  readonly amountMinor: number;
  readonly reason: string | null;
  readonly vat: string | null;
  readonly text: string;
  readonly party: string;
}

/** Slips of one day whose total and parts are both in the file; beyond this many the others answer with their total. */
const MAX_CHOICES = 10;

/** The most rows the answers can explain, each answer one row (augmenting paths): answer index per row position. */
function pairUp(answers: readonly Answer[], rows: readonly FileRow[]): Map<number, number> {
  const answerOf = new Map<number, number>();
  /** Rows a search without success has passed: no later search finds a place through them either. */
  const closed = new Set<number>();
  const place = (a: number, seen: Set<number>): boolean => {
    const fitting: number[] = [];
    for (let r = 0; r < rows.length; r += 1) {
      if (closed.has(r) || seen.has(r) || !(answers[a] as Answer).fits(rows[r] as FileRow)) continue;
      if (!answerOf.has(r)) {
        answerOf.set(r, a);
        return true;
      }
      fitting.push(r);
    }
    for (const r of fitting) {
      if (seen.has(r)) continue;
      seen.add(r);
      if (place(answerOf.get(r) as number, seen)) {
        answerOf.set(r, a);
        return true;
      }
    }
    return false;
  };
  answers.forEach((_, a) => {
    const seen = new Set<number>();
    if (!place(a, seen)) seen.forEach((r) => closed.add(r));
  });
  return answerOf;
}

/**
 * Which rows of the file already stand on their Kasse: same day, direction, amount, Grund, VAT code, text and party as a
 * standing entry (a reversed one does not count, one whose reversal was reversed stands again). The answer is the entry per
 * row, or null. A plain entry answers for one row, a slip in parts for one row with its total or for one row per part.
 *
 * THE FILE IS COMPARED AS A WHOLE (docs/planning/lane-rulings/cash-matching-design.md): of all ways to pair rows and entries the
 * one that explains the largest amount counts, so the order of the rows never changes what the Kasse shows afterwards. Ask it
 * before the first write, so rows of one file never meet each other.
 */
function standingRows(ctx: WorkspaceContext, inputs: readonly BookCashEntryInput[]): (string | null)[] {
  const out: (string | null)[] = inputs.map(() => null);
  if (getSetting<string>(ctx, 'cash.import_duplicates') === 'off') return out;
  const days = new Map<string, { registerId: string; date: string; direction: string; rows: FileRow[] }>();
  inputs.forEach((input, index) => {
    // Who the row is, before what the book asks of a new entry: the balance would refuse a row that stands already.
    const plan = planCashEntry(ctx, input, 'identity');
    if (isPlanRejection(plan)) return;
    const key = JSON.stringify([plan.register.id, plan.date, plan.direction]);
    const day = days.get(key) ?? { registerId: plan.register.id, date: plan.date, direction: plan.direction, rows: [] };
    day.rows.push({ index, amountMinor: plan.amountMinor, reason: plan.reason?.code ?? null, vat: plan.vatCode ?? null, text: same(plan.text), party: same(plan.party) });
    days.set(key, day);
  });
  const entriesOf = ctx.store.db.prepare(
    `SELECT c.id, c.entry_id AS entryId, c.amount_minor AS amountMinor, c.text, c.party, c.vat_code AS vat, r.code AS reason
       FROM cash_book_entry c
       LEFT JOIN cash_reason r ON r.id = c.reason_id AND r.workspace_id = c.workspace_id
      WHERE c.workspace_id = ? AND c.register_id = ? AND c.date = ? AND c.direction = ?
      ORDER BY c.rowid`,
  );
  const partsOf = ctx.store.db.prepare(
    `SELECT p.cash_entry_id AS cashEntryId, p.amount_minor AS amountMinor, p.text, r.code AS reason
       FROM cash_book_entry_part p
       JOIN cash_book_entry c ON c.id = p.cash_entry_id AND c.workspace_id = p.workspace_id
       LEFT JOIN cash_reason r ON r.id = p.reason_id AND r.workspace_id = p.workspace_id
      WHERE c.workspace_id = ? AND c.register_id = ? AND c.date = ? AND c.direction = ?
      ORDER BY p.cash_entry_id, p.seq`,
  );
  for (const day of days.values()) {
    const where = [ctx.workspaceId, day.registerId, day.date, day.direction] as const;
    const parts = partsOf.all(...where) as StandingPart[];
    const fixed: Answer[] = [];
    const slips: { total: Answer; parts: Answer[] }[] = [];
    for (const e of entriesOf.all(...where) as StandingEntry[]) {
      const own = parts.filter((p) => p.cashEntryId === e.id);
      const [text, party] = [same(e.text), same(e.party)];
      const total: Answer = {
        entryId: e.entryId,
        amountMinor: e.amountMinor,
        // A file has one Grund and one VAT code per row, so a slip in parts is found by any of its Gründe.
        fits: (r) =>
          r.amountMinor === e.amountMinor && r.text === text && r.party === party &&
          (own.length > 0 ? r.reason !== null && own.some((p) => p.reason === r.reason) : r.reason === e.reason && r.vat === e.vat),
      };
      const each = own.map((p): Answer => {
        const partText = same(p.text);
        return {
          entryId: e.entryId,
          amountMinor: p.amountMinor,
          fits: (r) => r.amountMinor === p.amountMinor && r.reason === p.reason && r.party === party && (r.text === text || (partText !== '' && r.text === partText)),
        };
      });
      const byTotal = day.rows.some(total.fits);
      const byParts = each.filter((a) => day.rows.some(a.fits));
      if ((!byTotal && byParts.length === 0) || !isLiveNow(ctx, e.entryId)) continue;
      if (byParts.length === 0 || (byTotal && slips.length >= MAX_CHOICES)) fixed.push(total);
      else if (!byTotal) fixed.push(...byParts);
      else slips.push({ total, parts: byParts });
    }
    let best: { amount: number; answers: Answer[]; pairs: Map<number, number> } | null = null;
    // Bit by bit: 0 answers with the total, 1 with the parts. The first choice is all totals, and only more money beats it.
    for (let choice = 0; choice < 2 ** slips.length; choice += 1) {
      const answers = [...fixed, ...slips.flatMap((s, i) => ((choice >> i) & 1 ? s.parts : [s.total]))];
      const pairs = pairUp(answers, day.rows);
      const amount = [...pairs.values()].reduce((sum, a) => sum + (answers[a] as Answer).amountMinor, 0);
      if (best === null || amount > best.amount) best = { amount, answers, pairs };
      if (pairs.size === day.rows.length) break;
    }
    for (const [r, a] of best?.pairs ?? []) out[(day.rows[r] as FileRow).index] = (best?.answers[a] as Answer).entryId;
  }
  return out;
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
  const skip = getSetting<string>(ctx, 'cash.import_duplicates') === 'skip';
  const read = table.records.map((rec, i) => {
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
    if (errors.length > 0) return { line, input: null, errors };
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
    return { line, input: entry, errors };
  });
  const again = standingRows(ctx, read.flatMap((r) => (r.input === null ? [] : [r.input])));
  let next = 0;
  const rows = read.map(({ line, input: entry, errors }): ParsedRow => {
    if (entry === null) return { line, input: null, errors, warnings: [] };
    const entryId = again[next++] ?? null;
    const repeats = entryId === null ? {} : { duplicateOf: entryId };
    const said = entryId === null ? [] : [ALREADY_BOOKED];
    const plan = planCashEntry(ctx, entry);
    if (!isPlanRejection(plan)) return { line, input: entry, errors: [], warnings: [...plan.warnings, ...said], ...repeats };
    // A row that is left out anyway needs no other reason.
    const refused = entryId !== null && skip ? [] : [String((plan as { error?: unknown }).error)];
    return { line, input: entry, errors: refused, warnings: said, ...repeats };
  });
  return { rows, headers: table.headers };
}

export function parseCashBookFile(ctx: WorkspaceContext, input: { content?: unknown; filename?: unknown; registerId?: unknown }): Result {
  const parsed = parseRows(ctx, input);
  if ('ok' in parsed) return parsed;
  const readable = parsed.rows.filter((r) => r.errors.length === 0);
  const skip = getSetting<string>(ctx, 'cash.import_duplicates') === 'skip';
  const valid = readable.filter((r) => !(skip && r.duplicateOf !== undefined));
  return ok({
    headers: parsed.headers,
    rows: parsed.rows,
    wouldBook: valid.map((r) => r.input),
    validCount: valid.length,
    errorCount: parsed.rows.length - readable.length,
    duplicateCount: readable.filter((r) => r.duplicateOf !== undefined).length,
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
    const booked: { line: number; entryId: string; warnings?: readonly string[] }[] = [];
    const skipped: { line: number; errors: readonly string[]; duplicateOf?: string }[] = [];
    const skip = getSetting<string>(ctx, 'cash.import_duplicates') === 'skip';
    // Asked again inside the write and before its first row: another import may have booked the file since it was read.
    const readable = parsed.rows.flatMap((r) => (r.errors.length > 0 || r.input === null ? [] : [{ line: r.line, input: r.input }]));
    const found = standingRows(ctx, readable.map((r) => r.input));
    const again = new Map(readable.flatMap((r, i) => (typeof found[i] === 'string' ? [[r.line, found[i]] as const] : [])));
    for (const row of parsed.rows) {
      if (row.errors.length > 0 || row.input === null) {
        skipped.push({ line: row.line, errors: row.errors, ...(row.duplicateOf !== undefined ? { duplicateOf: row.duplicateOf } : {}) });
        continue;
      }
      const repeats = again.get(row.line);
      if (repeats !== undefined && skip) {
        skipped.push({ line: row.line, errors: [ALREADY_BOOKED], duplicateOf: repeats });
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
      const warnings = [...plan.warnings, ...(repeats !== undefined ? [ALREADY_BOOKED] : [])];
      booked.push({ line: row.line, entryId: written.entryId as string, ...(warnings.length > 0 ? { warnings } : {}) });
    }
    return ok({ booked, skipped, bookedCount: booked.length, skippedCount: skipped.length });
  });
}
