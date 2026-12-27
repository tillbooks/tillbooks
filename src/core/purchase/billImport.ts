/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.21, row kr-io-import: import supplier bills from a CSV table,
 * preview first, then apply. Every row becomes a DRAFT through `createVendorBill` (the same checks a typed bill
 * passes, the VAT code included); nothing posts. Idempotent on (supplier, invoice number): a row whose supplier
 * already has a live bill with that number is skipped (`bills.import_duplicate = skip`) or refuses the whole import
 * (`refuse`), so a re-import adds nothing.
 *
 * Columns (a header row, names case-insensitive, comma or semicolon separated): `supplier` (the contact's name or id),
 * `invoice_number`, `bill_date`, `due_date` (optional), `amount` (gross, a decimal with a point, or `amount_minor`),
 * `currency` (optional, the book's), `tax_code`, `account` (the expense account number), `text` (optional).
 * A row with a bad date, amount, supplier, account or code is listed in the preview with its reason and never imported.
 *
 * Excel is read by saving the sheet as CSV (an open point: no xlsx reader in the engine).
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { createVendorBill, billsWithSameNumber } from './vendorBill.js';
import type { PossibleDuplicate } from './vendorBill.js';

interface ParsedRow {
  line: number;
  supplier: string;
  invoiceNumber: string;
  billDate: string;
  dueDate: string | null;
  amountMinor: number | null;
  currency: string;
  taxCode: string;
  account: string;
  text: string | null;
}

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

function amountToMinor(raw: string): number | null {
  const v = raw.replace(/['’ ]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return null;
  const [whole = '0', frac = ''] = v.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parse(ctx: WorkspaceContext, csv: string): { rows: ParsedRow[]; problems: { line: number; reason: string }[] } | Result {
  const lines = csv.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return err('invalid_input', { field: 'csv', reason: 'a header row and at least one bill' });
  const sep = (lines[0] as string).includes(';') && !(lines[0] as string).includes(',') ? ';' : ',';
  const header = splitCsvLine(lines[0] as string, sep).map((h) => h.toLowerCase());
  const col = (name: string) => header.indexOf(name);
  for (const need of ['supplier', 'invoice_number', 'bill_date', 'tax_code', 'account']) {
    if (col(need) < 0) return err('invalid_input', { field: 'csv', reason: `the header names no ${need} column`, header });
  }
  if (col('amount') < 0 && col('amount_minor') < 0) return err('invalid_input', { field: 'csv', reason: 'the header names no amount or amount_minor column', header });
  const base = baseCurrencyOf(ctx);
  const rows: ParsedRow[] = [];
  const problems: { line: number; reason: string }[] = [];
  for (const [i, l] of lines.slice(1).entries()) {
    const cells = splitCsvLine(l, sep);
    const cell = (name: string) => (col(name) >= 0 ? (cells[col(name)] ?? '') : '');
    const lineNo = i + 2;
    const billDate = cell('bill_date');
    const dueDate = cell('due_date');
    const amountMinor = col('amount_minor') >= 0 && cell('amount_minor') !== '' ? (/^\d+$/.test(cell('amount_minor')) ? Number(cell('amount_minor')) : null) : amountToMinor(cell('amount'));
    if (!ISO_DATE.test(billDate)) problems.push({ line: lineNo, reason: 'bill_date is not YYYY-MM-DD' });
    else if (dueDate !== '' && !ISO_DATE.test(dueDate)) problems.push({ line: lineNo, reason: 'due_date is not YYYY-MM-DD' });
    else if (amountMinor === null || amountMinor <= 0) problems.push({ line: lineNo, reason: 'the amount is not a positive number' });
    else if (cell('supplier') === '') problems.push({ line: lineNo, reason: 'no supplier' });
    else if (cell('tax_code') === '') problems.push({ line: lineNo, reason: 'no VAT code: name it, or none for a bill without MWST' });
    rows.push({
      line: lineNo,
      supplier: cell('supplier'),
      invoiceNumber: cell('invoice_number'),
      billDate,
      dueDate: dueDate === '' ? null : dueDate,
      amountMinor,
      currency: cell('currency') === '' ? base : cell('currency').toUpperCase(),
      taxCode: cell('tax_code'),
      account: cell('account'),
      text: cell('text') === '' ? null : cell('text'),
    });
  }
  return { rows, problems };
}

function resolveSupplier(ctx: WorkspaceContext, ref: string): string | null {
  const byId = ctx.store.db
    .prepare("SELECT id FROM contact WHERE workspace_id = ? AND id = ? AND party_role IN ('vendor','both') AND merged_into_id IS NULL")
    .get(ctx.workspaceId, ref) as { id: string } | undefined;
  if (byId !== undefined) return byId.id;
  const byName = ctx.store.db
    .prepare("SELECT id FROM contact WHERE workspace_id = ? AND lower(name) = lower(?) AND party_role IN ('vendor','both') AND merged_into_id IS NULL AND archived = 0")
    .all(ctx.workspaceId, ref) as { id: string }[];
  return byName.length === 1 ? (byName[0] as { id: string }).id : null;
}

interface ImportedBill {
  line: number;
  vendorBillId: string;
  possibleDuplicates?: PossibleDuplicate[];
}

export interface ImportVendorBillsInput {
  csv: string;
  /** true: answer what would be imported and why each other row is not, and write nothing. */
  preview?: boolean;
  idempotencyKey: string;
}

export function importVendorBills(ctx: WorkspaceContext, input: ImportVendorBillsInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.csv, 'csv') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const parsed = parse(ctx, input.csv);
  if ('ok' in parsed) return parsed;
  const scopedKey = JSON.stringify(['import_vendor_bills', input.idempotencyKey, input.preview === true]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'import_vendor_bills');
  if (replayed !== undefined) return replayed;

  const duplicateRule = getSetting<string>(ctx, 'bills.import_duplicate') ?? 'skip';
  const bad = new Map(parsed.problems.map((p) => [p.line, p.reason]));
  const plan: { row: ParsedRow; vendorId: string; accountId: string }[] = [];
  const skipped: { line: number; reason: string; existing?: string[] }[] = [];
  const seenInFile = new Set<string>();
  for (const row of parsed.rows) {
    const problem = bad.get(row.line);
    if (problem !== undefined) {
      skipped.push({ line: row.line, reason: problem });
      continue;
    }
    const vendorId = resolveSupplier(ctx, row.supplier);
    if (vendorId === null) {
      skipped.push({ line: row.line, reason: 'the supplier is unknown or not unique by name' });
      continue;
    }
    const account = ctx.store.db
      .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ? AND archived = 0')
      .get(ctx.workspaceId, row.account) as { id: string } | undefined;
    if (account === undefined) {
      skipped.push({ line: row.line, reason: `no active account ${row.account}` });
      continue;
    }
    const fileKey = `${vendorId}|${row.invoiceNumber.trim().toUpperCase()}`;
    const existing = row.invoiceNumber === '' ? [] : billsWithSameNumber(ctx, vendorId, row.invoiceNumber);
    if (existing.length > 0 || (row.invoiceNumber !== '' && seenInFile.has(fileKey))) {
      if (duplicateRule === 'refuse') return err('duplicate_bill', { line: row.line, invoiceNumber: row.invoiceNumber, existing, hint: 'bills.import_duplicate = refuse: remove the row or set skip' });
      skipped.push({ line: row.line, reason: 'already imported or recorded (same supplier and invoice number)', existing });
      continue;
    }
    seenInFile.add(fileKey);
    plan.push({ row, vendorId, accountId: account.id });
  }

  const summary = (created: ImportedBill[]) => ({
    preview: input.preview === true,
    importable: plan.length,
    created,
    skipped,
  });
  if (input.preview === true) return ok(summary([]));

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'import_vendor_bills', () => {
    const created: ImportedBill[] = [];
    const refused: { line: number; error: string; detail: Record<string, unknown> }[] = [];
    for (const p of plan) {
      const res = createVendorBill(ctx, {
        vendorId: p.vendorId,
        billDate: p.row.billDate,
        ...(p.row.dueDate !== null ? { dueDate: p.row.dueDate } : {}),
        ...(p.row.invoiceNumber !== '' ? { vendorReference: p.row.invoiceNumber } : {}),
        amountMinor: p.row.amountMinor as number,
        amountIsGross: true,
        currency: p.row.currency,
        taxCode: p.row.taxCode,
        expenseAccountId: p.accountId,
        ...(p.row.text !== null ? { title: p.row.text } : {}),
        // A minted key per row (K1): the import's own replay is the scoped memo above.
        idempotencyKey: `bill-import-${ctx.ids.next('bim')}`,
      } as Parameters<typeof createVendorBill>[1]);
      if (res.ok) {
        const bill = res as unknown as { vendorBillId: string; possibleDuplicates?: PossibleDuplicate[] };
        // US-A17.19: a row that only LOOKS like an earlier bill is imported and named, never skipped.
        created.push({ line: p.row.line, vendorBillId: bill.vendorBillId, ...(bill.possibleDuplicates !== undefined ? { possibleDuplicates: bill.possibleDuplicates } : {}) });
      }
      else refused.push({ line: p.row.line, error: String((res as { error: string }).error), detail: res as unknown as Record<string, unknown> });
    }
    ctx.audit.record({ entityKind: 'vendor_bill_import', entityId: input.idempotencyKey, action: 'import', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ ...summary(created), refused });
  });
}
