/**
 * SANITIZATION LEVELS for a copy out of a source environment (D-ENV-4/9, canon findings #1, #7).
 * Phase B, money-path adjacent. Applied to the RESTORED target db, before the build-then-swap, scoped
 * to the copied workspace(s) so a mandate-scoped copy leaves other workspaces in the target untouched.
 *
 * Three levels, ORTHOGONAL to the secret-neutralization floor (`secrets.ts`), which always runs:
 *
 *   - raw                 data copied verbatim; only the secret floor applies. The D-ENV-4 default, and since
 *                         D253 (D259) a person's (the owner's, `landscape.retain_secrets`) act.
 *   - pseudonymize        every text masked by the value-shape pass (`maskShape.ts`, `copies.mask_scope = all_text`,
 *                         the default): a value is kept only when it has the shape its column declares, keys and
 *                         references derived from data are re-derived, everything else is replaced (fakes keyed on
 *                         the value under a secret made for the copy, IBANs valid CH test IBANs). Amounts are KEPT
 *                         INTACT by default (D-ENV-9); an opt-in uniform scale factor exists for demos.
 *   - structure_synthetic the same masking, and every amount (every money unit) multiplied by the fixed factor 7
 *                         (`STRUCTURE_SCALE`), balance-preserving. The totals are not the real ones, but
 *                         PROPORTIONS AND THE FACTOR ARE VISIBLE: this level hides absolute figures at a glance and
 *                         anonymises nothing (paper critic B1, D259). Re-synthesising amounts is an owner question.
 *
 * `copies.mask_scope = name_patterns` (the behaviour before D253) keeps the curated column list and the free-text
 * name pattern below, for a person who chooses it.
 *
 * MONEY SAFETY. Nothing here can unbalance the ledger. The PII/free-text masks touch no money column.
 * The amount scale multiplies EVERY `_minor` / `_rappen` integer by ONE factor `k`, so both sides of
 * every entry scale identically (Sum debit = Sum credit still holds) and every derived relation
 * (base = txn x rate, total = qty x unit_price, balance = Sum postings) is preserved because rates and
 * quantities are left alone while all money scales by the same k. The copy re-gates after this regardless.
 */

import { BANK_ACCOUNT_OBJECT_PREFIX } from '../banking/bankAccountTrace.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';

import { tillTables } from '../store/schemaShape.js';
import { buildScorReference } from '../sales/qrbill.js';
import type { Sanitization } from './model.js';
import { applyShapeMasking, dropStoredFileContents } from './maskShape.js';
import { copyVocabulary, engineIdentifiers } from './engineVocabulary.js';
import { Pseudonyms, newCopySalt } from './pseudonyms.js';
import { DEFAULT_COPY_MASK_POLICY, type CopyMaskPolicy } from './maskPolicy.js';

/** A stable salt so a pseudonym is deterministic across re-runs (idempotent), keyed on the row id. */
const PSEUDONYM_SALT = 'till.landscape.pseudonym.v1';

/** The uniform money-scale factor for `structure_synthetic` (a small prime: changes every amount, no */
/** overflow for any realistic Rappen figure, exact because it is integer x integer). Deterministic. */
export const STRUCTURE_SCALE = 7;

// --- deterministic pseudonyms ------------------------------------------------------------------

function digest(category: string, id: string): string {
  return createHash('sha256').update(`${PSEUDONYM_SALT}:${category}:${id}`).digest('hex');
}

/** A short stable token (hex) for `id` under `category`, for building a legible pseudonym. */
function token(category: string, id: string, len = 8): string {
  return digest(category, id).slice(0, len);
}

/** A deterministic integer in [0, mod) for `id` under `category`. */
function intFor(category: string, id: string, mod: number): number {
  return parseInt(digest(category, id).slice(0, 8), 16) % mod;
}

// --- CH test IBAN (valid ISO 13616 / mod-97 checksum) ------------------------------------------

/** ISO 7064 mod 97-10 over a numericised IBAN string, computed piecewise to avoid BigInt on long strings. */
function mod97(numeric: string): number {
  let remainder = 0;
  for (let i = 0; i < numeric.length; i += 7) {
    remainder = Number(`${remainder}${numeric.slice(i, i + 7)}`) % 97;
  }
  return remainder;
}

/** Convert an IBAN`s letters to numbers (A=10..Z=35), digits unchanged. */
function ibanNumeric(s: string): string {
  let out = '';
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) out += String(code - 55);
    else out += ch;
  }
  return out;
}

/** Validate an IBAN: rearrange (first 4 chars to the end), numericise, mod 97 must equal 1. */
export function ibanIsValid(iban: string): boolean {
  const s = iban.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(s) || s.length < 5) return false;
  return mod97(ibanNumeric(s.slice(4) + s.slice(0, 4))) === 1;
}

/**
 * A VALID CH test IBAN derived deterministically from `id`. CH IBANs are 21 chars: `CH` + 2 check
 * digits + 5-digit clearing (bank) + 12-char account. We build a 17-char BBAN (5 digit bank in the
 * IID test range 09000-09999 that Swiss banks use for testing + 12 digit account), compute the two
 * ISO-7064 check digits, and return the full IBAN. The result passes `ibanIsValid`.
 */
export function chTestIban(id: string): string {
  const bank = String(9000 + intFor('iban-bank', id, 1000)).padStart(4, '0'); // 9000-9999
  const iid = `0${bank}`; // 5-digit clearing number, 09000-09999
  const acct = digest('iban-acct', id).replace(/\D/g, '').padEnd(12, '0').slice(0, 12);
  const bban = `${iid}${acct}`; // 17 chars, all digits
  const check = 98 - mod97(ibanNumeric(`${bban}CH00`));
  return `CH${String(check).padStart(2, '0')}${bban}`;
}

// --- generic workspace scoping (mirrors portability.ts scopedWhere, one source of truth here) ----

function colNames(db: Database.Database, table: string): Set<string> {
  return new Set((db.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name));
}

function fksOf(db: Database.Database, table: string): { from: string; table: string; to: string | null; notnull: boolean }[] {
  const cols = db.pragma(`table_info("${table}")`) as { name: string; notnull: number }[];
  const nn = new Set(cols.filter((c) => c.notnull === 1).map((c) => c.name));
  return (db.pragma(`foreign_key_list("${table}")`) as { from: string; table: string; to: string | null }[]).map((f) => ({
    from: f.from,
    table: f.table,
    to: f.to,
    notnull: nn.has(f.from),
  }));
}

/**
 * The WHERE clause (and params) selecting `table``s rows for `wsIds`, direct via `workspace_id` or
 * through an FK chain (journal_line via entry_id -> journal_entry). Empty `wsIds` means "every row"
 * (whole-instance scope). An unscopable table yields `1 = 0` (touch nothing: fail safe).
 */
export function workspaceScope(
  db: Database.Database,
  table: string,
  wsIds: readonly string[],
  seen: ReadonlySet<string> = new Set(),
): { clause: string; params: unknown[] } {
  if (wsIds.length === 0) return { clause: '1 = 1', params: [] };
  const cols = colNames(db, table);
  const ph = wsIds.map(() => '?').join(', ');
  if (table === 'workspace') return { clause: `id IN (${ph})`, params: [...wsIds] };
  if (cols.has('workspace_id')) return { clause: `workspace_id IN (${ph})`, params: [...wsIds] };
  // Prefer a NOT NULL foreign key so a nullable optional link cannot drop rows. A `seen` set stops an
  // FK cycle (were one ever introduced) from recursing forever: a table already on the path is skipped.
  const nextSeen = new Set(seen).add(table);
  const fks = fksOf(db, table).sort((a, b) => Number(b.notnull) - Number(a.notnull));
  for (const fk of fks) {
    if (fk.table === table || nextSeen.has(fk.table)) continue; // a self FK / a cycle is not a parent
    const parent = workspaceScope(db, fk.table, wsIds, nextSeen);
    if (parent.clause === '1 = 0') continue;
    return {
      clause: `"${fk.from}" IN (SELECT "${fk.to ?? 'id'}" FROM "${fk.table}" WHERE ${parent.clause})`,
      params: parent.params,
    };
  }
  return { clause: '1 = 0', params: [] };
}

// --- the PII registry --------------------------------------------------------------------------

type PiiCategory = 'name' | 'email' | 'address' | 'iban' | 'taxid';

interface PiiColumn {
  readonly table: string;
  readonly column: string;
  readonly category: PiiCategory;
}

/**
 * The CURATED PII columns. Person/company NAMES, e-mail, postal address parts, IBANs and tax numbers,
 * across the tables that actually carry client identity. Deliberately NOT the many structural `name`
 * columns (`account`, `item`, `project`, `cost_center`, `warehouse`, `automation_rule`, ...): masking
 * those would destroy the legibility pseudonymize is meant to keep. Free-text notes/descriptions are
 * handled separately, by pattern, below. `user`/`invite` PII never appears here because those tables
 * are never carried into a copy (identity exclusion).
 */
const PII_COLUMNS: readonly PiiColumn[] = [
  { table: 'contact', column: 'name', category: 'name' },
  { table: 'contact', column: 'address_street', category: 'address' },
  { table: 'contact', column: 'address_house_no', category: 'address' },
  { table: 'contact', column: 'address_zip', category: 'address' },
  { table: 'contact', column: 'address_city', category: 'address' },
  { table: 'contact', column: 'address_country', category: 'address' },
  { table: 'contact', column: 'email', category: 'email' },
  { table: 'contact', column: 'vat_number', category: 'taxid' },
  { table: 'employee', column: 'first_name', category: 'name' },
  { table: 'employee', column: 'last_name', category: 'name' },
  { table: 'workspace', column: 'name', category: 'name' },
  { table: 'workspace', column: 'creditor_name', category: 'name' },
  { table: 'workspace', column: 'creditor_address', category: 'address' },
  { table: 'workspace', column: 'creditor_iban', category: 'iban' },
  { table: 'workspace', column: 'email_relay', category: 'email' },
  { table: 'bank_account', column: 'iban', category: 'iban' },
  { table: 'creditor_bank_profile', column: 'iban', category: 'iban' },
  { table: 'payment_batch_item', column: 'creditor_iban', category: 'iban' },
  // A18 F9 (critic r1 C2): the company name a batch froze for its pain.001 InitgPty/Dbtr, a copy of
  // `workspace.name` / `workspace.creditor_name`, masked like them.
  { table: 'payment_batch', column: 'debtor_name', category: 'name' },
  // A18 critic r2 R2-1: the debtor IBAN a batch froze, a copy of `bank_account.iban`, masked like it.
  { table: 'payment_batch', column: 'debtor_iban', category: 'iban' },
  // A18 D148: the vendor name each payment-batch item snapshotted for its pain.001 Cdtr/Nm.
  { table: 'payment_batch_item', column: 'creditor_name', category: 'name' },
  { table: 'bank_txn', column: 'payer_name', category: 'name' },
  // A39 (lean critic C12): the counterparty an imported line names. `end_to_end_id` stays: an identifier,
  // TILL's own on debits and the per-item match key of a payment run.
  { table: 'bank_txn_detail', column: 'counterparty_name', category: 'name' },
  { table: 'bank_txn_detail', column: 'counterparty_iban', category: 'iban' },
  // D167: a standard repeats the counterparty it recognises: the name as the line showed it, and the key
  // (`iban:<IBAN>` or `name:<normalised name>`). Both are masked as names; a masked key simply matches no line.
  { table: 'bank_standard', column: 'counterparty_label', category: 'name' },
  { table: 'bank_standard', column: 'counterparty_key', category: 'name' },
  { table: 'reconciliation_match', column: 'payer_name', category: 'name' },
  { table: 'gl_archive_line', column: 'source_account_name', category: 'name' },
  { table: 'document', column: 'sent_to_email', category: 'email' },
  { table: 'dispatches', column: 'recipient_email', category: 'email' },
  { table: 'mail_account', column: 'address', category: 'email' },
  { table: 'mail_message', column: 'from_address', category: 'email' },
  { table: 'mail_message', column: 'to_address', category: 'email' },
  { table: 'warehouse', column: 'address_line1', category: 'address' },
  { table: 'warehouse', column: 'address_line2', category: 'address' },
  { table: 'warehouse', column: 'postal_code', category: 'address' },
];

/** Free-text columns (may carry PII), redacted by name-pattern over every copied table. */
const FREE_TEXT_RE = /^(notes?|memo|comment|remark|parse_notes|subject|subject_resolved|description|before_description|after_description|remittance_text|supersede_reason|refund_reason|duplicate_reason)$/i;
/**
 * The same where the name alone does not say it: `beleg_assignment.release_reason` is a code, the payment's is a person's
 * sentence, and the words of a company's own checklist steps stand in columns whose names are too common for the pattern.
 */
const FREE_TEXT_COLUMNS: ReadonlySet<string> = new Set([
  'payment_allocation.release_reason',
  'checklist_own_step.title',
  'checklist_own_step.instruction',
  'checklist_run_own_step.title',
  'checklist_run_own_step.instruction',
  'checklist_item_note.text',
]);

/** The pseudonym value for one PII cell, deterministic on the row id + category. */
function pseudonymFor(category: PiiCategory, id: string): string {
  switch (category) {
    case 'name':
      return `Muster ${token('name', id, 6).toUpperCase()}`;
    case 'email':
      return `kontakt.${token('email', id, 8)}@example.invalid`;
    case 'address':
      return `Teststrasse ${1 + intFor('addr', id, 199)}`;
    case 'iban':
      return chTestIban(id);
    case 'taxid':
      return `CHE-${String(intFor('vat-a', id, 1000)).padStart(3, '0')}.${String(intFor('vat-b', id, 1000)).padStart(3, '0')}.${String(intFor('vat-c', id, 1000)).padStart(3, '0')}`;
  }
}

// --- money scale (structure_synthetic + the pseudonymize opt-in) -------------------------------

/** Every `_minor` / `_rappen` integer column, the money convention (`portability.ts` FORMAT.md). */
function moneyColumns(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info("${table}")`) as { name: string }[])
    .map((c) => c.name)
    // D253 rebuild (paper critic B1): `_micro` is money too (`po_line.unit_price_micro`), scaled with the rest.
    .filter((n) => /_minor$|_rappen$|_micro$/i.test(n));
}

/**
 * TILL's tables only (`tillTables`, the one chokepoint): a tool's table inside the file is never masked,
 * redacted or scaled, even when it carries a `workspace_id`, a `_minor` column or a `notes` column.
 */
function allTables(db: Database.Database): string[] {
  return tillTables(db);
}

/**
 * Multiply every money column in `db` by the integer `factor`, scoped to `wsIds`. Balance-preserving:
 * one factor for all money means both sides of every entry scale together, and rates/quantities are
 * untouched so every derived figure stays consistent. A no-op for `factor <= 1`.
 */
export function scaleMoney(db: Database.Database, factor: number, wsIds: readonly string[]): number {
  if (!Number.isInteger(factor) || factor <= 1) return 0;
  let cells = 0;
  for (const table of allTables(db)) {
    const cols = moneyColumns(db, table);
    if (cols.length === 0) continue;
    const scope = workspaceScope(db, table, wsIds);
    if (scope.clause === '1 = 0') continue;
    // D253 rebuild: every money column of a row in ONE statement, so a CHECK that ties several of them together
    // (`payroll_net_pay_runs.file_total_minor = total_net_minor - total_offset_minor + total_spesen_minor`) holds
    // before and after; scaling them one column at a time broke it mid-row. NULL stays NULL.
    const set = cols.map((c) => `"${c}" = "${c}" * ?`).join(', ');
    const any = cols.map((c) => `"${c}" IS NOT NULL`).join(' OR ');
    const info = db.prepare(`UPDATE "${table}" SET ${set} WHERE (${any}) AND (${scope.clause})`).run(...cols.map(() => factor), ...scope.params);
    cells += info.changes * cols.length;
  }
  return cells + scaleItemHistory(db, factor, wsIds) + scaleLineDiscounts(db, factor, wsIds);
}

/** D04.3a: a discount in Rappen stands in a column a percent shares, so it is scaled by its kind, like the price of its line. */
function scaleLineDiscounts(db: Database.Database, factor: number, wsIds: readonly string[]): number {
  let cells = 0;
  for (const table of ['document_line', 'so_line']) {
    if (!allTables(db).includes(table) || !colNames(db, table).has('discount_kind')) continue;
    const scope = workspaceScope(db, table, wsIds);
    if (scope.clause === '1 = 0') continue;
    cells += db.prepare(`UPDATE "${table}" SET discount_value = discount_value * ? WHERE discount_kind IN ('amount', 'amount_grows') AND (${scope.clause})`).run(factor, ...scope.params).changes;
  }
  return cells;
}

/**
 * D00 US-D00.25: the item history keeps an amount under the name of the column it changed (`field`), not in a money
 * column of its own, so its amounts are scaled by that name, with the same factor as the item they belong to. The
 * value columns are untyped, so a restored whole number may be stored as `real`.
 */
function scaleItemHistory(db: Database.Database, factor: number, wsIds: readonly string[]): number {
  if (!allTables(db).includes('item_history')) return 0;
  const scope = workspaceScope(db, 'item_history', wsIds);
  if (scope.clause === '1 = 0') return 0;
  const scaled = (c: string): string => `"${c}" = CASE WHEN typeof("${c}") IN ('integer', 'real') THEN CAST("${c}" * ? AS INTEGER) ELSE "${c}" END`;
  return db
    .prepare(`UPDATE item_history SET ${scaled('old_value')}, ${scaled('new_value')} WHERE (field LIKE '%\\_minor' ESCAPE '\\' OR field LIKE '%\\_micro' ESCAPE '\\') AND (${scope.clause})`)
    .run(factor, factor, ...scope.params).changes;
}

// --- the public entry point --------------------------------------------------------------------

/**
 * Verkauf S1a (D232, A10 US-A10.6): the JSON-aware step for `document_snapshot`. The payload is one JSON text,
 * so the column masks above cannot reach inside it. Names, addresses, emails and VAT numbers are masked by the
 * same categories, the IBAN becomes a CH test IBAN, the line descriptions are redacted, the money fields scale
 * with the copy's factor, and the stored payload and the pinned PDF are dropped (`qr_payload`, `qr_reference`,
 * `stored_file_id`, `pdf_sha256` set to NULL, the archived PDF rows and their blobs removed). A masked copy
 * therefore shows its issued invoices without a payment part. Runs with the immutability triggers suspended
 * (the copy's own wrapper, `landscape/copy.ts`).
 */
function maskDocumentSnapshots(db: Database.Database, wsIds: readonly string[], factor: number): { masked: number; pdfsDropped: number } {
  if (!new Set(allTables(db)).has('document_snapshot')) return { masked: 0, pdfsDropped: 0 };
  const scope = workspaceScope(db, 'document_snapshot', wsIds);
  if (scope.clause === '1 = 0') return { masked: 0, pdfsDropped: 0 };
  const rows = db
    .prepare(`SELECT id, workspace_id, payload_json, stored_file_id, pdf_sha256 FROM document_snapshot WHERE (${scope.clause})`)
    .all(...scope.params) as { id: string; workspace_id: string; payload_json: string; stored_file_id: string | null; pdf_sha256: string | null }[];
  const scaled = (v: unknown): unknown => (typeof v === 'number' && Number.isInteger(v) && factor > 1 ? v * factor : v);
  const update = db.prepare(
    'UPDATE document_snapshot SET payload_json = ?, qr_payload = NULL, qr_reference = NULL, stored_file_id = NULL, pdf_sha256 = NULL WHERE id = ?',
  );
  let pdfsDropped = 0;
  for (const r of rows) {
    const p = JSON.parse(r.payload_json) as Record<string, any>;
    const id = r.id;
    if (p.debtor) {
      p.debtor = {
        ...p.debtor,
        name: pseudonymFor('name', `snap-debtor:${id}`),
        street: p.debtor.street === null ? null : pseudonymFor('address', `snap-debtor:${id}`),
        buildingNo: null,
        postalCode: '0000',
        town: 'Musterort',
        country: 'CH',
        uid: p.debtor.uid === null ? null : pseudonymFor('taxid', `snap-debtor:${id}`),
        ebillId: p.debtor.ebillId === null ? null : pseudonymFor('email', `snap-debtor:${id}`),
      };
    }
    if (p.creditor) {
      p.creditor = {
        ...p.creditor,
        name: p.creditor.name === null ? null : pseudonymFor('name', `snap-creditor:${id}`),
        address: p.creditor.address === null ? null : { street: pseudonymFor('address', `snap-creditor:${id}`), buildingNo: null, zip: '0000', town: 'Musterort', country: 'CH' },
        uid: p.creditor.uid === null ? null : pseudonymFor('taxid', `snap-creditor:${id}`),
        mwstNo: p.creditor.mwstNo === null ? null : pseudonymFor('taxid', `snap-mwst:${id}`),
        contactEmail: p.creditor.contactEmail === null ? null : pseudonymFor('email', `snap-creditor:${id}`),
        contactPhone: null,
        website: null,
      };
    }
    // The copy has no payment part (its payload is dropped), so the bank block goes with it.
    p.bank = null;
    p.qrUnavailable = { code: 'masked_copy', detail: 'masked_copy' };
    if (p.head) {
      for (const k of ['subtotalMinor', 'taxMinor', 'totalMinor']) p.head[k] = scaled(p.head[k]);
    }
    if (Array.isArray(p.lines)) {
      p.lines = p.lines.map((l: Record<string, unknown>, i: number) => ({
        ...l,
        description: l.description === null ? null : `[redigiert ${token('freetext', `document_snapshot:${id}:${i}`, 6)}]`,
        unitPriceMinor: scaled(l.unitPriceMinor),
        lineTotalMinor: scaled(l.lineTotalMinor),
        taxMinor: scaled(l.taxMinor),
        ...(l.discount !== undefined && l.discount !== null ? { discount: { ...(l.discount as object), discountMinor: scaled((l.discount as Record<string, unknown>).discountMinor) } } : {}),
      }));
    }
    // Snapshot version 2 (invoice build, 22.12.2026): the sheet's own words are free text like a description.
    if (p.sheet) {
      const redact = (v: unknown, at: string): unknown => (v === null || v === undefined ? v : `[redigiert ${token('freetext', `document_snapshot:${id}:${at}`, 6)}]`);
      for (const k of ['title', 'reference', 'intro', 'outro']) p.sheet[k] = redact(p.sheet[k], k);
      p.sheet.recipientCountry = null;
      p.sheet.senderCountry = null;
      p.sheet.parts = (p.sheet.parts ?? []).map((part: Record<string, unknown>, i: number) => ({
        ...part,
        body: redact(part.body, `part-body:${i}`),
        label: redact(part.label, `part-label:${i}`),
        sourceRef: redact(part.sourceRef, `part-ref:${i}`),
      }));
    }
    if (Array.isArray(p.vatByRate)) {
      p.vatByRate = p.vatByRate.map((v: Record<string, unknown>) => ({ ...v, netMinor: scaled(v.netMinor), taxMinor: scaled(v.taxMinor), ...(typeof v.reason === 'string' ? { reason: `[redigiert ${token('freetext', `document_snapshot:${id}:vat:${String(v.kind)}`, 6)}]` } : {}) }));
    }
    update.run(JSON.stringify(p), id);
    // The archived PDF carries the real names, IBAN and totals in its bytes: dropped from a masked copy.
    if (r.stored_file_id !== null) {
      db.prepare('DELETE FROM stored_file WHERE workspace_id = ? AND id = ?').run(r.workspace_id, r.stored_file_id);
      const still = db.prepare('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND storage_ref = ?').get(r.workspace_id, r.pdf_sha256) as { n: number };
      if (still.n === 0) db.prepare('DELETE FROM stored_file_blob WHERE workspace_id = ? AND sha256 = ?').run(r.workspace_id, r.pdf_sha256);
      pdfsDropped += 1;
    }
  }
  return { masked: rows.length, pdfsDropped };
}

/**
 * A15 P2 (D233, integration critic r2): the reminder party blocks frozen at issue (`dunning_item.party_snapshot`,
 * JSON: the creditor block, the creditor IBAN, the debtor block, the debtor email, the locale). Walked as JSON and
 * MASKED, never blanked, so the copy's reprint still renders: every identity field becomes a pseudonym keyed on the
 * item id (names, streets, the email), the postal parts a neutral placeholder, the IBAN a valid-checksum CH test
 * IBAN. The structure, the version and the locale stay. Runs with the immutability triggers suspended (the copy).
 *
 * The company IBAN is keyed on the LETTER (run and debtor, `letterCompanyIban`), not on the item: every item of one
 * letter carries the same snapshot, and D251's frozen company IBAN on any of them (`maskDunningReminderAccounts`)
 * takes the same pseudonym, so one masked letter never prints two company IBANs for one real one.
 */
function maskDunningPartySnapshots(db: Database.Database, wsIds: readonly string[]): number {
  if (!new Set(allTables(db)).has('dunning_item') || !colNames(db, 'dunning_item').has('party_snapshot')) return 0;
  const scope = workspaceScope(db, 'dunning_item', wsIds);
  if (scope.clause === '1 = 0') return 0;
  const rows = db
    .prepare(
      `SELECT id, run_id, debtor_id, party_snapshot FROM dunning_item WHERE party_snapshot IS NOT NULL AND party_snapshot != '' AND (${scope.clause})`,
    )
    .all(...scope.params) as { id: string; run_id: string; debtor_id: string; party_snapshot: string }[];
  const update = db.prepare('UPDATE dunning_item SET party_snapshot = ? WHERE id = ?');
  const block = (b: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null | undefined =>
    b === null || b === undefined
      ? b
      : {
          ...b,
          name: pseudonymFor('name', key),
          street: b.street === null ? null : pseudonymFor('address', key),
          buildingNo: null,
          postalCode: '0000',
          town: 'Musterort',
          country: 'CH',
        };
  for (const r of rows) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(r.party_snapshot) as Record<string, unknown>;
    } catch {
      // Not JSON (never written so by the engine): nothing structured to keep, so nothing of it is copied.
      update.run(null, r.id);
      continue;
    }
    const masked = {
      ...p,
      creditor: block(p.creditor as Record<string, unknown> | null | undefined, `dunning-creditor:${r.id}`),
      creditorIban: p.creditorIban === null || p.creditorIban === undefined ? p.creditorIban : letterCompanyIban(r.run_id, r.debtor_id),
      debtor: block(p.debtor as Record<string, unknown> | null | undefined, `dunning-debtor:${r.id}`),
      debtorEmail: p.debtorEmail === null || p.debtorEmail === undefined ? p.debtorEmail : pseudonymFor('email', `dunning-debtor:${r.id}`),
    };
    update.run(JSON.stringify(masked), r.id);
  }
  return rows.length;
}

/**
 * The masked company IBAN of one reminder letter (a run's letter to one debtor): a CH test IBAN keyed on the run and
 * the debtor, never on the real IBAN (a pseudonym derived from it would let a copy confirm a guessed IBAN). Shared by
 * the party snapshot and D251's frozen account of every item of that letter. A test IBAN (IID 09000-09999) is never
 * a QR-IBAN.
 */
function letterCompanyIban(runId: string, debtorId: string): string {
  return chTestIban(`dunning-letter:${runId}:${debtorId}`);
}

/**
 * D251: the account a reminder item froze at issue or re-froze at a D174 re-issue (one shape, masked alike;
 * `dunning_item.reminder_account`, JSON: the rule, the mode, and
 * under `freeze` or `currency_account` the IBAN, the bank account it is, the reference). Walked as JSON and MASKED,
 * never blanked, so the copy's reprint still names an account: an IBAN of a bank account row becomes that row's
 * masked IBAN (`pseudonymFor('iban', id)`, the step-1 mask of `bank_account.iban`), the company IBAN the letter's
 * masked company IBAN (`letterCompanyIban`, the one the masked party snapshot holds). A test IBAN is never a
 * QR-IBAN, so a QRR reference (which only a QR-IBAN may carry) becomes the SCOR reference of the same invoice
 * number, as the renderer derives it for a plain IBAN. The rule, the mode, the account id, its source and a stored
 * reason for no payment part (`none`) stay. The D251 audit rows name no IBAN (`dunning/pdf.ts`), so the
 * hash-chained audit text needs no mask and still verifies. Runs with the immutability triggers suspended (the copy).
 */
function maskDunningReminderAccounts(db: Database.Database, wsIds: readonly string[]): number {
  if (!new Set(allTables(db)).has('dunning_item') || !colNames(db, 'dunning_item').has('reminder_account')) return 0;
  const scope = workspaceScope(db, 'dunning_item', wsIds);
  if (scope.clause === '1 = 0') return 0;
  const rows = db
    .prepare(
      `SELECT id, run_id, debtor_id, number, reminder_account FROM dunning_item
        WHERE reminder_account IS NOT NULL AND reminder_account != '' AND (${scope.clause})`,
    )
    .all(...scope.params) as { id: string; run_id: string; debtor_id: string; number: string | null; reminder_account: string }[];
  const update = db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE id = ?');
  let masked = 0;
  for (const r of rows) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(r.reminder_account) as Record<string, unknown>;
    } catch {
      // Not JSON (never written so by the engine): nothing structured to keep, so nothing of it is copied.
      update.run(null, r.id);
      masked += 1;
      continue;
    }
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      update.run(null, r.id);
      masked += 1;
      continue;
    }
    if (p.iban === null || p.iban === undefined) continue;
    const bankAccountId = typeof p.bankAccountId === 'string' && p.bankAccountId.length > 0 ? p.bankAccountId : null;
    const scor = p.referenceType === 'QRR' ? { referenceType: 'SCOR', reference: r.number === null ? null : buildScorReference(r.number) } : {};
    update.run(
      JSON.stringify({ ...p, iban: bankAccountId !== null ? pseudonymFor('iban', bankAccountId) : letterCompanyIban(r.run_id, r.debtor_id), ...scor }),
      r.id,
    );
    masked += 1;
  }
  return masked;
}

/**
 * S2: the company's own facts repeat in the configuration ledger (`config_change`, `company.<field>`: old and new
 * value as JSON), a copy of `workspace.name`, `creditor_iban` and the rest that the column list above cannot reach.
 * Masked like them, keyed on the row and its side; who and when stay. VAT method, currency and terms are no identity.
 */
const COMPANY_TRACE_PII: Readonly<Record<string, PiiCategory>> = {
  'company.name': 'name',
  'company.creditorName': 'name',
  'company.creditorAddress': 'address',
  'company.creditorIban': 'iban',
  'company.uid': 'taxid',
  'company.mwstNo': 'taxid',
};

function maskCompanyTrace(db: Database.Database, wsIds: readonly string[]): { masked: number; ibans: number } {
  if (!new Set(allTables(db)).has('config_change')) return { masked: 0, ibans: 0 };
  const scope = workspaceScope(db, 'config_change', wsIds);
  if (scope.clause === '1 = 0') return { masked: 0, ibans: 0 };
  const objects = Object.keys(COMPANY_TRACE_PII);
  // B1: a Bankkonto's IBAN change (`bankAccounts.<id>.iban`), a copy of `bank_account.iban`; the path holds the id.
  const bankIban = `${BANK_ACCOUNT_OBJECT_PREFIX}%.iban`;
  const rows = db
    .prepare(`SELECT id, object, before_json, after_json FROM config_change WHERE (object IN (${objects.map(() => '?').join(', ')}) OR object LIKE ?) AND (${scope.clause})`)
    .all(...objects, bankIban, ...scope.params) as { id: string; object: string; before_json: string | null; after_json: string | null }[];
  const update = db.prepare('UPDATE config_change SET before_json = ?, after_json = ? WHERE id = ?');
  let masked = 0;
  let ibans = 0;
  for (const r of rows) {
    const category: PiiCategory = COMPANY_TRACE_PII[r.object] ?? 'iban';
    const mask = (json: string | null, side: string): string | null => {
      if (json === null) return null;
      masked += 1;
      if (category === 'iban') ibans += 1;
      const fake = pseudonymFor(category, `company-trace:${r.id}:${side}`);
      return JSON.stringify(category === 'address' ? { street: fake, buildingNo: null, zip: '0000', town: 'Musterort', country: 'CH' } : fake);
    };
    update.run(mask(r.before_json, 'before'), mask(r.after_json, 'after'), r.id);
  }
  return { masked, ibans };
}

export interface SanitizeOptions {
  readonly level: Sanitization;
  /** The workspaces to sanitize (empty = every workspace, whole-instance scope). */
  readonly workspaceIds: readonly string[];
  /** D-ENV-9 opt-in demo scale for `pseudonymize` (kept intact when undefined/<=1). */
  readonly scaleFactor?: number | undefined;
  /** D253: how this copy masks (`maskPolicy.ts`); the defaults when omitted. */
  readonly policy?: CopyMaskPolicy | undefined;
  /** D253: the copy's secret salt for value keying (a fresh one when omitted); never stored. */
  readonly salt?: string | undefined;
}

export interface SanitizeSummary {
  readonly level: Sanitization;
  readonly piiCellsMasked: number;
  readonly ibansReplaced: number;
  readonly freeTextRedacted: number;
  readonly amountsScaled: number;
  /** D253: `all_text` (masked by value shape) or `name_patterns` (the sanitizer before D253). */
  readonly maskScope?: CopyMaskPolicy['maskScope'];
  /** D253: stored file contents dropped. */
  readonly filesDropped?: number;
  /** D253: audit chains re-sealed over the masked rows (only chains that verified before the mask). */
  readonly auditChainsResealed?: number;
  /** D253: values that did not have the shape their column declares, per `table.column` (names only). */
  readonly shapeMismatches?: Readonly<Record<string, number>>;
}

/**
 * Apply `level` to the target db. `raw` masks nothing (the secret floor is separate and always runs).
 * `pseudonymize` and `structure_synthetic` mask PII deterministically and redact free-text;
 * `structure_synthetic` additionally scales amounts. Throws on a SQL error so the copy`s build-then-swap
 * leaves the prior target intact.
 */
export function applySanitization(db: Database.Database, opts: SanitizeOptions): SanitizeSummary {
  const level = opts.level;
  if (level === 'raw') {
    return { level, piiCellsMasked: 0, ibansReplaced: 0, freeTextRedacted: 0, amountsScaled: 0 };
  }
  // US-A07.33: a kept VAT return holds amounts, the names of Tätigkeiten and a person's notes, so no masked copy carries one.
  // The copy's first open keeps what the masked book computes for its sealed periods (`takeOverSealedPeriods`).
  if (allTables(db).includes('vat_return_kept')) {
    const scope = workspaceScope(db, 'vat_return_kept', opts.workspaceIds);
    db.prepare(`DELETE FROM vat_return_kept WHERE (${scope.clause})`).run(...scope.params);
  }
  const policy = opts.policy ?? DEFAULT_COPY_MASK_POLICY;
  if (policy.maskScope === 'all_text') return applyAllText(db, level, opts, policy);
  const legacy = applyNamePatterns(db, level, opts);
  // Code critic r1 minor 2: `name_patterns` honours the file and AHV settings too, so the copy's record is true.
  const scopeOf = (table: string) => workspaceScope(db, table, opts.workspaceIds);
  const dropFiles = policy.storedFiles === 'drop' || (policy.storedFiles === 'keep_pseudonymize' && level === 'structure_synthetic');
  const filesDropped = dropFiles ? dropStoredFileContents(db, scopeOf) : 0;
  if (new Set(allTables(db)).has('employee')) {
    const scope = scopeOf('employee');
    if (scope.clause !== '1 = 0') {
      const p = new Pseudonyms({ mode: 'row', salt: opts.salt ?? newCopySalt(), ahvMode: policy.ahvNumbers });
      const rows = db.prepare(`SELECT id, ahv_nr FROM employee WHERE ahv_nr IS NOT NULL AND ahv_nr != '' AND (${scope.clause})`).all(...scope.params) as { id: string; ahv_nr: string }[];
      const update = db.prepare('UPDATE employee SET ahv_nr = ? WHERE id = ?');
      for (const r of rows) update.run(p.ahv({ rowKey: `employee:${r.id}`, value: r.ahv_nr }), r.id);
    }
  }
  return { ...legacy, maskScope: 'name_patterns', filesDropped };
}

/** `copies.mask_scope = name_patterns`: the sanitizer before D253, kept as it was for a person who chooses it. */
function applyNamePatterns(db: Database.Database, level: Exclude<Sanitization, 'raw'>, opts: SanitizeOptions): SanitizeSummary {
  const wsIds = opts.workspaceIds;
  const existing = new Set(allTables(db));
  let piiCellsMasked = 0;
  let ibansReplaced = 0;
  let freeTextRedacted = 0;

  // 1. Structured PII: rewrite each non-null cell to a deterministic pseudonym keyed on the row id.
  for (const pii of PII_COLUMNS) {
    if (!existing.has(pii.table)) continue;
    const cols = colNames(db, pii.table);
    if (!cols.has(pii.column)) continue;
    const idCol = cols.has('id') ? 'id' : 'rowid';
    const scope = workspaceScope(db, pii.table, wsIds);
    if (scope.clause === '1 = 0') continue;
    const rows = db
      .prepare(`SELECT ${idCol} AS rid, "${pii.column}" AS val FROM "${pii.table}" WHERE "${pii.column}" IS NOT NULL AND (${scope.clause})`)
      .all(...scope.params) as { rid: string; val: unknown }[];
    const update = db.prepare(`UPDATE "${pii.table}" SET "${pii.column}" = ? WHERE ${idCol} = ?`);
    for (const r of rows) {
      // D253: `workspace.creditor_address` is the JSON the engine parses (`dunning_fee_reverse` threw on plain text).
      const value =
        pii.table === 'workspace' && pii.column === 'creditor_address'
          ? JSON.stringify({ street: pseudonymFor('address', String(r.rid)), buildingNo: null, zip: '0000', town: 'Musterort', country: 'CH' })
          : pseudonymFor(pii.category, String(r.rid));
      update.run(value, r.rid);
      piiCellsMasked += 1;
      if (pii.category === 'iban') ibansReplaced += 1;
    }
  }

  const trace = maskCompanyTrace(db, wsIds);
  piiCellsMasked += trace.masked;
  ibansReplaced += trace.ibans;

  // 2. Free-text (notes/memo/comment/subject/description) on every copied table: redact by pattern.
  //    Deterministic on the row id so a re-run is idempotent. A structural token, no source text kept.
  for (const table of allTables(db)) {
    const info = db.pragma(`table_info("${table}")`) as { name: string; type: string }[];
    const idCol = info.some((c) => c.name === 'id') ? 'id' : 'rowid';
    const freeText = info.filter((c) => (FREE_TEXT_RE.test(c.name) || FREE_TEXT_COLUMNS.has(`${table}.${c.name}`)) && /TEXT/i.test(c.type || ''));
    if (freeText.length === 0) continue;
    const scope = workspaceScope(db, table, wsIds);
    if (scope.clause === '1 = 0') continue;
    for (const col of freeText) {
      const rows = db
        .prepare(`SELECT ${idCol} AS rid FROM "${table}" WHERE "${col.name}" IS NOT NULL AND "${col.name}" != '' AND (${scope.clause})`)
        .all(...scope.params) as { rid: string }[];
      const update = db.prepare(`UPDATE "${table}" SET "${col.name}" = ? WHERE ${idCol} = ?`);
      for (const r of rows) {
        update.run(`[redigiert ${token('freetext', `${table}:${col.name}:${r.rid}`, 6)}]`, r.rid);
        freeTextRedacted += 1;
      }
    }
  }

  // 2b. D144 (critic C3): a model decision's input fingerprint is a keyed hash of the line's facts,
  //     the counterparty among them. The secret floor randomizes the key, and here the fingerprint
  //     itself is re-derived from the row id, so even a copy made with retained secrets cannot confirm
  //     a guessed name against it. Deterministic on the row id, so a re-run is idempotent.
  if (existing.has('model_decision')) {
    const scope = workspaceScope(db, 'model_decision', wsIds);
    if (scope.clause !== '1 = 0') {
      const rows = db.prepare(`SELECT id FROM "model_decision" WHERE (${scope.clause})`).all(...scope.params) as { id: string }[];
      const update = db.prepare('UPDATE "model_decision" SET input_sha256 = ? WHERE id = ?');
      for (const r of rows) {
        update.run(digest('decision-input', r.id), r.id);
        piiCellsMasked += 1;
      }
    }
  }

  // 2c. Verkauf S1a (D232): the frozen issued-invoice snapshots, inside their JSON, scaled with the same factor
  //     the money columns get below, and the archived PDFs dropped.
  const snapFactor = level === 'structure_synthetic' ? STRUCTURE_SCALE : opts.scaleFactor !== undefined && opts.scaleFactor > 1 ? Math.floor(opts.scaleFactor) : 1;
  const snaps = maskDocumentSnapshots(db, wsIds, snapFactor);
  piiCellsMasked += snaps.masked;
  // 2d. A15 P2 (D233): the reminder party blocks, inside their JSON.
  piiCellsMasked += maskDunningPartySnapshots(db, wsIds);
  // 2e. D251: the account each reminder item froze at issue, inside its JSON (an IBAN each).
  const reminderAccounts = maskDunningReminderAccounts(db, wsIds);
  piiCellsMasked += reminderAccounts;
  ibansReplaced += reminderAccounts;

  // 2f. D04.2: the kept steps of a price hold amounts in their JSON and in its words, which only the text pass can scale.
  //     A copy with other amounts keeps none of them: a line then says what today's prices say, as one from before.
  if (snapFactor > 1 && existing.has('price_trace')) {
    for (const table of ['document_line', 'so_line']) {
      const scope = workspaceScope(db, table, wsIds);
      db.prepare(`UPDATE "${table}" SET price_trace_id = NULL WHERE price_trace_id IS NOT NULL AND (${scope.clause})`).run(...scope.params);
    }
    const scope = workspaceScope(db, 'price_trace', wsIds);
    db.prepare(`DELETE FROM price_trace WHERE (${scope.clause})`).run(...scope.params);
    const rules = workspaceScope(db, 'price_trace_rule', wsIds);
    db.prepare(`DELETE FROM price_trace_rule WHERE (${rules.clause})`).run(...rules.params);
  }

  // 2g. The half-typed opening keeps its amounts in its JSON too: a copy with other amounts starts without it.
  if (snapFactor > 1 && existing.has('opening_draft')) {
    const scope = workspaceScope(db, 'opening_draft', wsIds);
    db.prepare(`DELETE FROM opening_draft WHERE (${scope.clause})`).run(...scope.params);
  }

  // 3. Amounts. structure_synthetic replaces amounts with a uniform, balance-preserving money scale;
  //    pseudonymize keeps amounts intact unless an opt-in demo scale is given (D-ENV-9).
  let amountsScaled = 0;
  if (level === 'structure_synthetic') {
    amountsScaled = scaleMoney(db, STRUCTURE_SCALE, wsIds);
  } else if (opts.scaleFactor !== undefined && opts.scaleFactor > 1) {
    amountsScaled = scaleMoney(db, Math.floor(opts.scaleFactor), wsIds);
  }

  return { level, piiCellsMasked, ibansReplaced, freeTextRedacted, amountsScaled };
}

/**
 * D253 rebuild: `copies.mask_scope = all_text` (the default). Every text and JSON value of every TILL table in scope
 * goes through the value-shape pass (`maskShape.ts`): kept only when it has the shape its column declares, re-derived
 * when it is a key derived from masked facts, replaced otherwise. Then the steps no column pass can do: an issued
 * invoice's snapshot loses its payment part (its QR payload named the real IBAN, and a test IBAN is never a QR-IBAN),
 * a reminder's frozen QR reference becomes the SCOR reference of its number (same reason), and the money scale.
 *
 * Amounts at `structure_synthetic` are scaled by the fixed factor 7 (`STRUCTURE_SCALE`), every money unit alike
 * (`_minor`, `_rappen`, `_micro`, amounts inside keys and JSON, money settings, cash denominations): the totals of the
 * copy are not the real ones, but proportions and the factor are visible. Nothing here anonymises amounts.
 */
function applyAllText(db: Database.Database, level: Exclude<Sanitization, 'raw'>, opts: SanitizeOptions, policy: CopyMaskPolicy): SanitizeSummary {
  const wsIds = opts.workspaceIds;
  const factor = level === 'structure_synthetic' ? STRUCTURE_SCALE : opts.scaleFactor !== undefined && opts.scaleFactor > 1 ? Math.floor(opts.scaleFactor) : 1;
  const pseudonyms = new Pseudonyms({ mode: policy.pseudonymKey, salt: opts.salt ?? newCopySalt(), ahvMode: policy.ahvNumbers });
  const shape = applyShapeMasking(db, {
    level,
    workspaceIds: wsIds,
    pseudonyms,
    storedFiles: policy.storedFiles,
    amountFactor: factor,
    vocabulary: copyVocabulary(db),
    keyVocabulary: new Set([...copyVocabulary(db), ...engineIdentifiers()]),
    scopeOf: (table) => workspaceScope(db, table, wsIds),
  });
  const existing = new Set(allTables(db));
  let piiCellsMasked = shape.cellsMasked;

  // An issued invoice's snapshot keeps no payment part on a copy (as before D253, `maskDocumentSnapshots`).
  if (existing.has('document_snapshot')) {
    const scope = workspaceScope(db, 'document_snapshot', wsIds);
    if (scope.clause !== '1 = 0') {
      const rows = db.prepare(`SELECT id, payload_json FROM document_snapshot WHERE (${scope.clause})`).all(...scope.params) as { id: string; payload_json: string }[];
      const update = db.prepare('UPDATE document_snapshot SET payload_json = ?, qr_payload = NULL, qr_reference = NULL, stored_file_id = NULL, pdf_sha256 = NULL WHERE id = ?');
      for (const r of rows) {
        let p: Record<string, unknown>;
        try {
          p = JSON.parse(r.payload_json) as Record<string, unknown>;
        } catch {
          p = {};
        }
        p.bank = null;
        p.qrUnavailable = { code: 'masked_copy', detail: 'masked_copy' };
        update.run(JSON.stringify(p), r.id);
        piiCellsMasked += 1;
      }
    }
  }
  // A reminder's frozen account names a test IBAN now, which is never a QR-IBAN: its QRR becomes the SCOR of its number.
  if (existing.has('dunning_item') && colNames(db, 'dunning_item').has('reminder_account')) {
    const scope = workspaceScope(db, 'dunning_item', wsIds);
    if (scope.clause !== '1 = 0') {
      const rows = db
        .prepare(`SELECT id, number, reminder_account FROM dunning_item WHERE reminder_account IS NOT NULL AND reminder_account != '' AND (${scope.clause})`)
        .all(...scope.params) as { id: string; number: string | null; reminder_account: string }[];
      const update = db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE id = ?');
      for (const r of rows) {
        let p: Record<string, unknown>;
        try {
          p = JSON.parse(r.reminder_account) as Record<string, unknown>;
        } catch {
          update.run(null, r.id);
          continue;
        }
        if (p === null || typeof p !== 'object' || p.referenceType !== 'QRR') continue;
        update.run(JSON.stringify({ ...p, referenceType: 'SCOR', reference: r.number === null ? null : buildScorReference(r.number) }), r.id);
      }
    }
  }

  const amountsScaled = factor > 1 ? scaleMoney(db, factor, wsIds) : 0;
  return {
    level,
    piiCellsMasked,
    ibansReplaced: shape.ibansReplaced,
    freeTextRedacted: 0,
    amountsScaled,
    maskScope: 'all_text',
    filesDropped: shape.filesDropped,
    auditChainsResealed: shape.auditChainsResealed,
    shapeMismatches: shape.shapeMismatches,
  };
}
