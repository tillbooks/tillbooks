/**
 * D286 (op-list): open items from a FILE. The G21 writer (`importOpenItems`) took only rows already
 * mapped to contact ids and Rappen, so the Datenübernahme step for `open_items_ar` / `open_items_ap`
 * ended in `class_commit_unavailable`. This module reads an open-item list as the old system exports
 * it (one row per open invoice or bill, the way an OP-Liste per Stichtag reads) and turns each row into
 * the writer's own row shape. It writes nothing: the commit still goes through `importOpenItems`, so
 * every G21 rule (posts nothing, all or nothing, the tie-out read after the write) holds unchanged.
 *
 * Reading rules, all of them stated:
 *   - Headers map through G10's applied column map first, then the alias table in `crudCommit.ts`.
 *   - The contact is a contact id, or the contact's exact name (case and outer spaces ignored). An
 *     unknown name is refused `contact_unmapped`, two contacts with that name `contact_ambiguous`:
 *     the contacts step runs first and a guess would put a debt on the wrong party.
 *   - The amount is the OPEN amount, in francs (`1'250.50`, `1250,5`, `1250`), or in Rappen when the
 *     column says so (`...Minor`). A tax amount and a tax code are optional; without them the line
 *     carries no VAT of its own.
 *   - Dates read as `YYYY-MM-DD`, `DD.MM.YYYY` or an Excel day number (a workbook cell).
 *   - The supplier side needs a cost account. A column wins; without one the setting
 *     `migration.open_items_ap_account` decides (default: the chart's first expense account, which
 *     the migrated bill never books through; `refuse`: the row is refused `expense_account_missing`).
 *
 * §H-TENANT: every lookup carries the workspace id.
 */

import type { WorkspaceContext } from '../context.js';
import type { ParsedRow } from './adapters/parse.js';
import { normalizeCrudRow, parseMinor, type AppliedColumnEntry } from './crudCommit.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import type { OpenItemArRow, OpenItemApRow } from './openItems.js';

export type OpenItemsClass = 'open_items_ar' | 'open_items_ap';

export function isOpenItemsClass(dataClass: string): dataClass is OpenItemsClass {
  return dataClass === 'open_items_ar' || dataClass === 'open_items_ap';
}

export interface FileRowRefusal {
  readonly ref: string;
  readonly reason: string;
  readonly field?: string;
}

export interface OpenItemsFromFile {
  readonly side: 'ar' | 'ap';
  /** The writer rows, in source order, each with the ref of the source row it came from. */
  readonly rows: ReadonlyArray<{ ref: string; row: OpenItemArRow | OpenItemApRow }>;
  readonly refusals: readonly FileRowRefusal[];
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const SWISS = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/;
/** Excel's 1900 date system counts days from 30.12.1899; a five-digit whole number is a workbook date. */
const EXCEL_DAY = /^\d{5}$/;

/** A date as `YYYY-MM-DD`, or null when the text is no date this reader knows. */
export function readDay(text: string | undefined): string | null {
  if (text === undefined) return null;
  const t = text.trim();
  if (ISO.test(t)) return validDay(t);
  const swiss = SWISS.exec(t);
  if (swiss !== null) return validDay(`${swiss[3]}-${swiss[2]!.padStart(2, '0')}-${swiss[1]!.padStart(2, '0')}`);
  if (EXCEL_DAY.test(t)) {
    const ms = Date.UTC(1899, 11, 30) + Number(t) * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}

function validDay(iso: string): string | null {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** The contact a row names: an id, or one exact name. */
function resolveContact(ctx: WorkspaceContext, text: string | undefined): { id: string } | { reason: string } {
  if (text === undefined || text.trim() === '') return { reason: 'contact_missing' };
  const value = text.trim();
  const byId = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, value) as { id: string } | undefined;
  if (byId !== undefined) return { id: byId.id };
  const byName = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND archived = 0 AND merged_into_id IS NULL AND lower(trim(name)) = lower(?)')
    .all(ctx.workspaceId, value) as Array<{ id: string }>;
  if (byName.length === 1) return { id: byName[0]!.id };
  return { reason: byName.length === 0 ? 'contact_unmapped' : 'contact_ambiguous' };
}

/** The cost account a supplier row names by number, or the setting's fallback. */
function resolveExpenseAccount(ctx: WorkspaceContext, text: string | undefined, fallback: string | null): { id: string } | { reason: string } {
  if (text !== undefined && text.trim() !== '') {
    const row = ctx.store.db
      .prepare('SELECT id, archived, type FROM account WHERE workspace_id = ? AND number = ?')
      .get(ctx.workspaceId, text.trim()) as { id: string; archived: number; type: string } | undefined;
    if (row === undefined || row.archived === 1 || row.type !== 'expense') return { reason: 'expense_account_unknown' };
    return { id: row.id };
  }
  return fallback === null ? { reason: 'expense_account_missing' } : { id: fallback };
}

function firstExpenseAccount(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare("SELECT id FROM account WHERE workspace_id = ? AND type = 'expense' AND archived = 0 ORDER BY number LIMIT 1")
    .get(ctx.workspaceId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Read every source row of an open-items step into the G21 writer's row shape. Writes nothing. */
export function openItemsFromFile(
  ctx: WorkspaceContext,
  dataClass: OpenItemsClass,
  rows: readonly ParsedRow[],
  map: readonly AppliedColumnEntry[],
  rowRef: (index: number) => string,
): OpenItemsFromFile {
  const side = dataClass === 'open_items_ar' ? 'ar' : 'ap';
  const base = baseCurrencyOf(ctx);
  const fallbackAccount =
    side === 'ap' && getSetting<string>(ctx, 'migration.open_items_ap_account') !== 'refuse' ? firstExpenseAccount(ctx) : null;
  const out: Array<{ ref: string; row: OpenItemArRow | OpenItemApRow }> = [];
  const refusals: FileRowRefusal[] = [];

  rows.forEach((raw, index) => {
    const ref = rowRef(index);
    const f = normalizeCrudRow(dataClass, raw, map);
    const refuse = (reason: string, field?: string): void => {
      refusals.push(field === undefined ? { ref, reason } : { ref, reason, field });
    };

    const number = f.number?.trim();
    if (number === undefined || number === '') return refuse('invalid_row', 'number');
    const date = readDay(f.date);
    if (date === null) return refuse('invalid_row', 'date');
    const due = f.dueDate === undefined ? null : readDay(f.dueDate);
    if (f.dueDate !== undefined && due === null) return refuse('invalid_row', 'dueDate');
    const amount = parseMinor(f.amountMinor, f.amount);
    if (amount === null || amount === 'invalid') return refuse('invalid_row', 'amount');
    const tax = parseMinor(f.taxMinor, f.tax);
    if (tax === 'invalid' || (tax !== null && tax > amount)) return refuse('invalid_row', 'tax');
    const taxMinor = tax ?? 0;
    const taxCode = f.taxCode?.trim() || null;
    const currency = (f.currency?.trim() || base).toUpperCase();
    const contact = resolveContact(ctx, f.contact);
    if ('reason' in contact) return refuse(contact.reason, 'contact');

    if (side === 'ar') {
      out.push({
        ref,
        row: {
          contactId: contact.id,
          number,
          issueDate: date,
          dueDate: due,
          currency,
          lines: [
            {
              description: f.text?.trim() || 'Übernommener offener Posten',
              netMinor: amount - taxMinor,
              taxMinor,
              taxCode,
            },
          ],
          declaredTotalMinor: amount,
        },
      });
      return;
    }
    const account = resolveExpenseAccount(ctx, f.expenseAccount, fallbackAccount);
    if ('reason' in account) return refuse(account.reason, 'expenseAccount');
    out.push({
      ref,
      row: {
        vendorId: contact.id,
        number,
        billDate: date,
        dueDate: due,
        currency,
        netMinor: amount - taxMinor,
        taxAmountMinor: taxMinor,
        grossMinor: amount,
        taxCode,
        expenseAccountId: account.id,
      },
    });
  });

  return { side, rows: out, refusals };
}
