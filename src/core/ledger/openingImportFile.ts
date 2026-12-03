/**
 * A04, the opening-balance FILE READER: a balance list (a CSV or an XLSX workbook) read into the rows
 * `preview_opening_import` and `import_opening_balances` take, with a proposed column mapping.
 *
 * WHY THIS EXISTS. The two import verbs take rows already parsed ("NOT a CSV string"), and §10 of the spec
 * settled that a reader verb would be new scope. The opening-balance step (owner, 02.12.2026) is that scope:
 * a company that brings last year's balance list from its Treuhänder or its previous tool needs the file read
 * somewhere, and the Studio must not parse a workbook itself. So this reads the file through the ONE table
 * reader every tabular export already goes through (`src/core/tabular/`, D205: decode, layout below a
 * preamble, XLSX written out as delimited text) and hands back header-keyed rows, untouched.
 *
 * IT DECIDES NOTHING ABOUT MONEY. Every cell comes back as the text the file holds; turning a cell into
 * Rappen, choosing a side for a signed balance, refusing a row with no account and resolving numbers
 * against the chart all stay with `importMigration`, which the preview and the import call. The proposed
 * mapping is a proposal: the person sees it on the page and may change any role before the preview, and a
 * wrong guess is refused loudly there (`unmapped_column`, `invalid_amount`), never read as blanks.
 *
 * THE PROPOSAL, by header name only. A single signed balance column (a bexio Saldenliste states one
 * `Saldo` per account, `src/core/migration/openingLines.ts`) wins over a debit/credit pair when the file has
 * both, because that is the shape the migration reader already reads directly. The aliases are the same
 * family the migration reader uses, compared after folding case, spaces and punctuation.
 *
 * READ, NEVER WRITE. No file is stored: the bytes arrive in the call and leave with the answer. That keeps
 * the page's import as two reads and one post, and it means nothing here needs tenancy beyond the context
 * the call already carries.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readTable, isTabularFailure } from '../tabular/index.js';
import type { ImportMapping } from './importMigration.js';

/** The most rows one balance list holds. A KMU chart has a few hundred accounts; this is generous. */
export const OPENING_FILE_MAX_ROWS = 5000;

/** The largest file this reader takes, in bytes before base64 (an XLSX balance list is a few dozen KB). */
export const OPENING_FILE_MAX_BYTES = 5 * 1024 * 1024;

export interface ReadOpeningImportFileInput {
  /** The file's bytes, base64. A CSV may instead arrive as `content` text. */
  contentBase64?: string;
  content?: string;
  /** XLSX only: the worksheet to read; the first by default. */
  sheet?: string;
}

/** Fold a header for comparison: lower case, umlauts kept, everything but letters and digits dropped. */
function fold(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9äöüéèàç]/g, '');
}

const ACCOUNT_ALIASES = ['account', 'accountno', 'accountnumber', 'konto', 'kontonummer', 'kontonr', 'nummer', 'nr', 'compte', 'conto'];
const NAME_ALIASES = ['name', 'bezeichnung', 'kontobezeichnung', 'kontoname', 'description', 'libelle'];
const BALANCE_ALIASES = ['balance', 'saldo', 'saldochf', 'solde', 'betrag'];
const DEBIT_ALIASES = ['debit', 'soll', 'debitminor'];
const CREDIT_ALIASES = ['credit', 'haben', 'creditminor'];

function pick(headers: readonly string[], aliases: readonly string[]): string | undefined {
  for (const alias of aliases) {
    const hit = headers.find((h) => fold(h) === alias);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * The mapping this file's headers suggest, or the roles it could name. `account` is the one role the
 * import cannot do without; the amount side is a balance column or a debit/credit pair.
 */
export function suggestOpeningMapping(headers: readonly string[]): ImportMapping {
  const account = pick(headers, ACCOUNT_ALIASES);
  const name = pick(headers, NAME_ALIASES);
  const balance = pick(headers, BALANCE_ALIASES);
  const debit = pick(headers, DEBIT_ALIASES);
  const credit = pick(headers, CREDIT_ALIASES);
  const out: ImportMapping = {};
  if (account !== undefined) out.account = account;
  if (name !== undefined) out.name = name;
  if (balance !== undefined) out.balance = balance;
  else {
    if (debit !== undefined) out.debit = debit;
    if (credit !== undefined) out.credit = credit;
  }
  return out;
}

/**
 * Read a balance list into header-keyed rows and a proposed mapping. Refuses `invalid_input` without
 * content, `file_too_large` over the byte cap, and `unreadable_file` (naming the table reader's own code:
 * `xls_unsupported`, `sheet_not_found`, `too_large`, `too_many_rows`) when the reader cannot make a table
 * of it; a file with no header line answers `no_header`.
 */
export function readOpeningImportFile(_ctx: WorkspaceContext, input: ReadOpeningImportFileInput): Result {
  const hasBase64 = typeof input.contentBase64 === 'string' && input.contentBase64.length > 0;
  const hasText = typeof input.content === 'string' && input.content.length > 0;
  if (hasBase64 === hasText) {
    return err('invalid_input', { field: 'contentBase64', reason: 'send the file as contentBase64, or a CSV as content, not both' });
  }
  if (input.sheet !== undefined && (typeof input.sheet !== 'string' || input.sheet.length === 0)) {
    return err('invalid_input', { field: 'sheet' });
  }
  const bytes = hasBase64 ? new Uint8Array(Buffer.from(input.contentBase64 as string, 'base64')) : undefined;
  const size = bytes !== undefined ? bytes.length : Buffer.byteLength(input.content as string, 'utf8');
  if (size > OPENING_FILE_MAX_BYTES) return err('file_too_large', { limit: OPENING_FILE_MAX_BYTES, size });

  const table = readTable(bytes !== undefined ? { bytes } : { text: input.content as string }, {
    maxRows: OPENING_FILE_MAX_ROWS,
    ...(input.sheet !== undefined ? { sheet: input.sheet } : {}),
  });
  if (isTabularFailure(table)) {
    return err('unreadable_file', {
      code: table.code,
      reason: table.reason,
      ...(table.sheets !== undefined ? { sheets: table.sheets } : {}),
      ...(table.limit !== undefined ? { limit: table.limit } : {}),
    });
  }
  if (table.headers.length === 0) return err('no_header', { reason: 'the file has no header line naming its columns' });

  // Fully blank lines carry nothing (a spreadsheet's trailing rows). Anything with a cell stays, so a
  // Total row still reaches the preview and is refused there by name rather than vanishing here.
  const rows = table.records.filter((record) => Object.values(record).some((v) => v.trim().length > 0));
  return ok({
    container: table.container ?? 'csv',
    sheets: table.sheets ?? [],
    sheet: table.sheet ?? null,
    headers: table.headers,
    rows,
    rowCount: rows.length,
    suggestedMapping: suggestOpeningMapping(table.headers),
  });
}
