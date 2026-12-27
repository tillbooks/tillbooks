/**
 * C00's guided CSV/row import with duplicate detection (US-C00.5): onboarding that does not create
 * the mess `contacts_merge` has to clean up.
 *
 * Rows arrive ALREADY PARSED (the caller reads its own local file; the OSS core does no file I/O and
 * no enrichment, spec §3). Each row is validated like `createContact` and then matched against the
 * existing contacts on three signals: normalised email, exact `vatNumber`, and normalised name +
 * postcode. Matches are NOT auto-merged: they come back in `duplicates[]` with the candidate ids so
 * the operator (or agent) resolves each one deliberately. Re-running the same import under the same
 * `idempotencyKey` is a no-op (§H-IDEMPOTENT).
 */

import type { WorkspaceContext } from '../context.js';
import { ownFieldsProblem } from '../customization/ownValues.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { createContact, resolveMergeChain } from './contact.js';
import type { ContactRow, CreateContactInput } from './contact.js';
import { CURRENCIES } from '../setup/enums.js';
import { PAYMENT_TERMS_MAX_DAYS, isPaymentTermsDays, judgeTermsRule } from '../setup/paymentTerms.js';

/**
 * One import row: EVERY `create_contact` field (US-C00.10 defect 7), so nothing in the file is dropped on
 * the way in. `partyRole` defaults to `customer`; the per-call `idempotencyKey` is the import's own, never a
 * row's. A field `create_contact` grows is a field the import carries by construction.
 */
export type ImportRow = Partial<Omit<CreateContactInput, 'idempotencyKey'>>;

/**
 * The money fields an import row is checked on BEFORE anything is written (US-C00.10, K2): a currency
 * outside the A06 list or terms outside 0 to 365 days (the D163 bound) refuse the whole file as
 * `invalid_import_row` naming the row and the field, so no row of that file is committed.
 */
function moneyFieldIssue(row: ImportRow): Record<string, unknown> | null {
  if (row.defaultCurrency !== undefined && (typeof row.defaultCurrency !== 'string' || !CURRENCIES.has(row.defaultCurrency))) {
    return { field: 'defaultCurrency', value: row.defaultCurrency, allowed: [...CURRENCIES] };
  }
  if (row.paymentTermsDays !== undefined && row.paymentTermsDays !== null && !isPaymentTermsDays(row.paymentTermsDays)) {
    return { field: 'paymentTermsDays', value: row.paymentTermsDays, min: 0, max: PAYMENT_TERMS_MAX_DAYS };
  }
  const terms = judgeTermsRule('paymentTermsRule', { days: row.paymentTermsDays, rule: row.paymentTermsRule }, { days: null });
  if ('refusal' in terms) return { field: 'paymentTermsRule', value: row.paymentTermsRule, ...(terms.refusal.reason === undefined ? { allowed: terms.refusal.allowed } : { reason: terms.refusal.reason }) };
  return null;
}

function norm(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Match one incoming row against the existing contacts. Returns the candidate ids (never auto-merged).
 * A match on ANY of the three signals is a candidate; exact email or UID is a strong signal, name +
 * postcode is the fuzzy one the operator most needs a chance to reject.
 *
 * TOMBSTONES ARE MATCHED, and skipping them UNDID a merge. Re-importing the same CSV after a dedupe
 * pass presents the retired duplicate's row again: it matches nothing (the only row carrying that
 * email or UID is the tombstone, which was skipped), so it is created fresh and the duplicate is back.
 * A tombstone's identifying fields are still the identifying fields of the party that absorbed it, so
 * a hit on one is reported as a hit on the SURVIVOR (`resolveMergeChain`, deduplicated): the operator
 * reviewing `duplicates[]` gets a candidate id they can actually open.
 */
function findDuplicates(
  ctx: WorkspaceContext,
  existing: readonly ContactRow[],
  row: ImportRow,
): string[] {
  const email = norm(row.email);
  const vat = norm(row.vatNumber);
  const name = norm(row.name);
  const zip = norm(row.address?.zip);
  const hits: string[] = [];
  for (const c of existing) {
    const emailMatch = email !== '' && norm(c.email) === email;
    const vatMatch = vat !== '' && norm(c.vat_number) === vat;
    const nameZipMatch = name !== '' && norm(c.name) === name && zip !== '' && norm(c.address_zip) === zip;
    if (!(emailMatch || vatMatch || nameZipMatch)) continue;
    const survivorId = c.merged_into_id === null ? c.id : resolveMergeChain(ctx, c).id;
    if (!hits.includes(survivorId)) hits.push(survivorId);
  }
  return hits;
}

/** Why a row looks like a known contact. */
export type ImportSignal = 'email' | 'uid' | 'name_zip';

/** The signals on which two parties are the same to the import: the ones `findDuplicates` holds a row on. */
function signalsOf(
  row: ImportRow,
  other: { email: string | null | undefined; vat: string | null | undefined; name: string | null | undefined; zip: string | null | undefined },
): ImportSignal[] {
  const [email, vat, name, zip] = [norm(row.email), norm(row.vatNumber), norm(row.name), norm(row.address?.zip)];
  const out: ImportSignal[] = [];
  if (email !== '' && norm(other.email) === email) out.push('email');
  if (vat !== '' && norm(other.vat) === vat) out.push('uid');
  if (name !== '' && norm(other.name) === name && zip !== '' && norm(other.zip) === zip) out.push('name_zip');
  return out;
}

/** The fields of a known contact the file says something else about: only the difference, and nothing is taken over. */
function differenceOf(row: ImportRow, known: ContactRow): { field: string; file: string; known: string | null }[] {
  const pairs: [string, unknown, string | null][] = [
    ['name', row.name, known.name],
    ['email', row.email, known.email],
    ['vatNumber', row.vatNumber, known.vat_number],
    ['address.street', row.address?.street, known.address_street],
    ['address.houseNo', row.address?.houseNo, known.address_house_no],
    ['address.zip', row.address?.zip, known.address_zip],
    ['address.city', row.address?.city, known.address_city],
    ['address.country', row.address?.country, known.address_country],
  ];
  return pairs.flatMap(([field, file, has]) => (typeof file === 'string' && file.trim() !== '' && norm(file) !== norm(has) ? [{ field, file: file.trim(), known: has }] : []));
}

/**
 * `contacts_import_check`: the look before an import, WRITING NOTHING (story D1 of `docs/ux/import-doppelte-frame.md`,
 * the owner's pick «Liste daneben», 25.12.2026). For the rows `contacts_import` would hold it names the known contact
 * with what is equal and what the file says differently, and an earlier row of the same file that is the same party.
 * It judges by the signals of the import itself, so a row it does not name is one the import creates, unless the book
 * changed in between: the import judges again and answers what it held.
 * The reverse does not hold, on purpose: it names a row for EVERY earlier row of the file that is the same party, the
 * import holds it only against a row it really created. A row named only for an earlier row that is itself left out
 * would be created; the look warns about it, and whoever answers decides.
 */
export function checkContactImport(ctx: WorkspaceContext, input: { rows: unknown }): Result {
  if (!Array.isArray(input.rows)) return err('invalid_import_format', { reason: 'rows must be an array' });
  const rows = input.rows as ImportRow[];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== 'object') return err('invalid_import_format', { row: i });
    const issue = moneyFieldIssue(row);
    if (issue !== null) return err('invalid_import_row', { row: i, ...issue });
  }
  const existing = ctx.store.db.prepare('SELECT * FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as ContactRow[];
  // The day of the newest issued invoice to a contact, null when there is none (§H-TENANT: bound to the workspace).
  const lastInvoice = ctx.store.db.prepare(
    "SELECT MAX(issue_date) AS day FROM document WHERE workspace_id = ? AND contact_id = ? AND type = 'invoice' AND status NOT IN ('draft', 'cancelled') AND issue_date IS NOT NULL",
  );
  // An invoice's day is a fact of the sales side: only for somebody who may read it (`read_sales`), like the invoice list.
  const mayReadSales = ctx.capabilities.assert('read_sales').ok;
  const lastInvoiceDay = (contactId: string): string | null => !mayReadSales ? null : (lastInvoice.get(ctx.workspaceId, contactId) as { day: string | null } | undefined)?.day ?? null;
  const known: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as ImportRow;
    // A hit on a merged contact is a hit on the one that absorbed it, named once with every signal that led there.
    const hits = new Map<string, { contact: ContactRow; why: Set<ImportSignal> }>();
    for (const c of existing) {
      const why = signalsOf(row, { email: c.email, vat: c.vat_number, name: c.name, zip: c.address_zip });
      if (why.length === 0) continue;
      const survivor = c.merged_into_id === null ? c : resolveMergeChain(ctx, c);
      const hit = hits.get(survivor.id) ?? { contact: survivor, why: new Set<ImportSignal>() };
      for (const w of why) hit.why.add(w);
      hits.set(survivor.id, hit);
    }
    const sameAsRows = rows.slice(0, i).flatMap((earlier, j) => {
      const why = signalsOf(row, { email: earlier.email, vat: earlier.vatNumber, name: earlier.name, zip: earlier.address?.zip });
      return why.length === 0 ? [] : [{ row: j, why }];
    });
    if (hits.size === 0 && sameAsRows.length === 0) continue;
    known.push({
      row: i,
      candidates: [...hits.values()].map((h) => ({
        contactId: h.contact.id,
        name: h.contact.name,
        archived: h.contact.archived === 1,
        why: [...h.why],
        differs: differenceOf(row, h.contact),
        // What TILL holds for the known contact, so the answer is given with the contact in sight (read only).
        email: h.contact.email,
        zip: h.contact.address_zip,
        city: h.contact.address_city,
        vatNumber: h.contact.vat_number,
        partyRole: h.contact.party_role,
        lastInvoiceDate: lastInvoiceDay(h.contact.id),
      })),
      sameAsRows,
    });
  }
  return ok({ rows: rows.length, usual: getSetting<string>(ctx, 'contacts.import_duplicate') === 'import' ? 'import' : 'review', known });
}

/** One row, counted from 0 in the rows sent, and what becomes of it. */
export interface ImportResolution {
  row: number;
  action: 'import' | 'skip';
}

/** What the caller says about single rows: `import` makes it although it looks known, `skip` leaves it out. A string: why not. */
function resolutionsOf(value: unknown, rows: number): Map<number, 'import' | 'skip'> | string {
  const said = new Map<number, 'import' | 'skip'>();
  if (value === undefined || value === null) return said;
  if (!Array.isArray(value)) return 'must be a list of {row, action}';
  for (const entry of value as { row?: unknown; action?: unknown }[]) {
    const { row, action } = entry ?? {};
    if (typeof row !== 'number' || !Number.isInteger(row) || row < 0 || row >= rows) return 'row is not one of the rows sent (counted from 0)';
    if (action !== 'import' && action !== 'skip') return 'action is import or skip';
    if (said.has(row)) return 'a row is named twice';
    said.set(row, action);
  }
  return said;
}

export function importContacts(
  ctx: WorkspaceContext,
  input: { rows: unknown; resolutions?: ImportResolution[]; idempotencyKey?: string },
): Result {
  if (!Array.isArray(input.rows)) return err('invalid_import_format', { reason: 'rows must be an array' });
  const rows = input.rows as ImportRow[];
  const resolved = resolutionsOf(input.resolutions, rows.length);
  if (typeof resolved === 'string') return err('invalid_input', { field: 'resolutions', reason: resolved });
  // US-C00.10 defect 3: what becomes of a row that looks like a known contact when nobody said so for this row.
  const usual = getSetting<string>(ctx, 'contacts.import_duplicate') === 'import' ? 'import' : 'review';

  const run = (): Result => {
    // K2: the money fields are judged for EVERY row before the first write, so a bad row 40 refuses the
    // file without rows 0 to 39 ever being created (and the transaction below stays the second line).
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === null || typeof row !== 'object') continue;
      const issue = moneyFieldIssue(row);
      if (issue !== null) return err('invalid_import_row', { row: i, ...issue });
    }

    const created: string[] = [];
    let skipped = 0;
    const duplicates: { row: number; candidateIds: string[] }[] = [];
    /** Rows made although they look like a known contact, because somebody or the company said so. */
    const imported: { row: number; candidateIds: string[] }[] = [];

    // Through `store.tx`, not a raw `db.transaction` (M3, critic R1 F6): the generation guard reads
    // the marker under the write lock first, so an import never lands in a book a newer TILL migrated.
    const tx = () => ctx.store.tx(() => {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row === null || typeof row !== 'object') {
          throw new ImportRowError(i);
        }
        // The whole current set, re-read each row so a duplicate WITHIN the same file is caught too.
        const existing = ctx.store.db
          .prepare('SELECT * FROM contact WHERE workspace_id = ?')
          .all(ctx.workspaceId) as ContactRow[];
        const said = resolved.get(i);
        if (said === 'skip') {
          skipped++;
          continue;
        }
        const dups = findDuplicates(ctx, existing, row);
        if (dups.length > 0 && (said ?? usual) === 'import') imported.push({ row: i, candidateIds: dups });
        else if (dups.length > 0) {
          duplicates.push({ row: i, candidateIds: dups });
          skipped++;
          continue;
        }
        const lacks = ownFieldsProblem(ctx, 'contact', undefined);
        if (lacks !== undefined) throw new ImportRowError(i, lacks.error, lacks['fields']);
        const result = createContact(ctx, {
          partyRole: row.partyRole ?? 'customer',
          ...(row.name !== undefined ? { name: row.name } : {}),
          ...(row.kind !== undefined ? { kind: row.kind } : {}),
          ...(row.vatNumber !== undefined ? { vatNumber: row.vatNumber } : {}),
          ...(row.email !== undefined ? { email: row.email } : {}),
          ...(row.address !== undefined ? { address: row.address } : {}),
          ...(row.roles !== undefined ? { roles: row.roles } : {}),
          ...(row.segments !== undefined ? { segments: row.segments } : {}),
          ...(row.lang !== undefined ? { lang: row.lang } : {}),
          // US-C00.10 defect 7 (K2): the fields the import used to drop.
          ...(row.defaultCurrency !== undefined ? { defaultCurrency: row.defaultCurrency } : {}),
          ...(row.paymentTermsDays !== undefined ? { paymentTermsDays: row.paymentTermsDays } : {}),
          ...(row.paymentTermsRule !== undefined ? { paymentTermsRule: row.paymentTermsRule } : {}),
          ...(row.description !== undefined ? { description: row.description } : {}),
          ...(row.companyContactId !== undefined ? { companyContactId: row.companyContactId } : {}),
          ...(row.ledgerGroundingEnabled !== undefined ? { ledgerGroundingEnabled: row.ledgerGroundingEnabled } : {}),
          ...(row.requiresReference !== undefined ? { requiresReference: row.requiresReference } : {}),
        });
        if (!result.ok) throw new ImportRowError(i, result.error as string);
        const contact = (result as unknown as { contact: { id: string } }).contact;
        created.push(contact.id);
      }
    });

    try {
      tx();
    } catch (e) {
      if (e instanceof ImportRowError) {
        return err('invalid_import_format', { row: e.row, ...(e.detail !== undefined ? { detail: e.detail } : {}), ...(e.fields !== undefined ? { fields: e.fields } : {}) });
      }
      throw e;
    }

    return ok({ created: created.length, createdIds: created, skipped, duplicates, ...(imported.length > 0 ? { importedAnyway: imported } : {}) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'contacts_import', run);
  }
  return run();
}

/** A row that failed validation, carrying its index so the rejection names the first bad row (P9). */
class ImportRowError extends Error {
  constructor(
    readonly row: number,
    readonly detail?: string,
    /** The compulsory own fields the row cannot fill (`customization.required_missing` on `stop`). */
    readonly fields?: unknown,
  ) {
    super(`import row ${row} invalid`);
  }
}
