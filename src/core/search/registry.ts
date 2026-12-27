/**
 * G07, the SEARCHABLE kind roster: which entity kinds `search_global` fans out over, and how.
 *
 * A curated, code-level enumeration (§H-ENUM, single source), NOT a per-workspace toggle: the spec's
 * §6b fixes the mechanism because the excluded rows (journal entries, accounts, bank transactions,
 * period locks, ...) are not human-named records, and a workspace opting one in would degrade every
 * search with ledger noise. D212 phase C (owner, 19.11.2026) reversed that for six records a person does look
 * for by an amount, a date or a word (`SEARCHABLE_RECORD_KINDS` below, read by `records.ts`). The Studio mirrors `SEARCHABLE_KIND_IDS` and the mirror is guarded by
 * `test/style/studio-mirrors-engine-enums.test.mjs`, so the chips a person is offered are exactly
 * the kinds this file admits.
 *
 * ONE ROW IS THE WHOLE OPT-IN, the G00 `ENTITY_KINDS` argument restated for search: a row names the
 * kind's base table, the columns a query substring-matches, the SQL expression that renders a hit's
 * human title, the A24 read capability that fences the kind (US-G07.5: a kind the actor cannot read
 * contributes zero rows and no signal), and the Studio route a hit opens in, so no GUI or agent ever
 * hardcodes "how do I open a `deal`". Nothing in `searchGlobal.ts` switches on a kind, and
 * `test/search/search-global.test.mjs` exercises every row, so a kind added tomorrow reddens the
 * suite until it is driven.
 *
 * THE E04-E07 CONFIDENTIALITY BOUNDARY IS STRUCTURAL (US-G07.6). The local-correspondence tables
 * (`mail_message`, `mail_thread`, `mail_draft`, `voice_exemplar`, `draft_run`) have no row here and
 * no toggle that could add one, so professional-secrecy material is unreachable through this
 * surface by construction; `test/search/search-global.test.mjs` holds the roster disjoint from
 * those tables and this module free of any E04-E07 import.
 *
 * `readCapability` IS COPIED FROM NOTHING: each value below is the same capability
 * `actionCapabilities.ts` puts on that kind's own list verb (`list_contacts`, `deals_list`, ...),
 * so a search hit is exactly as hard to see as the row it points at.
 */

import { correctedWordSql } from '../sales/issuedChanges.js';
import type { Capability } from '../access/capabilities.js';

/** One searchable kind. Declarative facts only: the fan-out in `searchGlobal.ts` reads, never switches. */
export interface SearchableKindDef {
  /** The stable OP3-aligned id used on the wire in `entityKinds` and on every result row. */
  readonly kind: string;
  /** The base table its records live in. Every one carries `workspace_id` (§H-TENANT) and `created_at`. */
  readonly table: string;
  /** The columns a query is substring-matched against (LIKE, escaped, case-insensitive for ASCII). */
  readonly matchColumns: readonly string[];
  /** SQL expression rendering the hit's human title (a column or a COALESCE over columns). */
  readonly titleSql: string;
  /**
   * The A24 read capability fencing this kind, the same one its own list verb declares. Asserted
   * per kind inside `searchGlobal` (the F00 dashboards posture): a refusal omits the kind silently.
   */
  readonly readCapability: Capability;
  /** The Studio route a hit of this kind opens in (English slug, like every Studio route). */
  readonly route: string;
  /** Extra WHERE fragment (no parameters), e.g. to keep archived or merged-away rows out. */
  readonly extraWhere?: string;
}

/**
 * The named kinds. The A10 `document` row covers quotes, orders, invoices and
 * credit notes at once (they are one table and one OP3 kind). Growing the roster is one row here
 * plus a seed line in `test/search/search-global.test.mjs`, the OP3 growth rule.
 */
export const SEARCHABLE_ENTITY_KINDS: readonly SearchableKindDef[] = [
  {
    kind: 'contact',
    table: 'contact',
    matchColumns: ['name', 'email'],
    titleSql: 'name',
    readCapability: 'read_master_data',
    route: '/contacts',
    extraWhere: 'archived = 0 AND merged_into_id IS NULL',
  },
  {
    kind: 'item',
    table: 'item',
    matchColumns: ['name', 'item_sku'],
    titleSql: 'name',
    readCapability: 'read_master_data',
    route: '/items',
    extraWhere: 'archived = 0',
  },
  {
    // The shared A10 row: number is NULL while draft, so the title degrades to the type, which is
    // honest (a draft has no number to find it by; its notes still match).
    kind: 'document',
    table: 'document',
    // A10 US-A10.34: the note as it was issued (the column) and as it stands now.
    matchColumns: ['number', 'notes', correctedWordSql('document', 'notes')],
    titleSql: "COALESCE(number, type)",
    readCapability: 'read_sales',
    route: '/documents',
  },
  {
    kind: 'project',
    table: 'project',
    matchColumns: ['name', 'code'],
    titleSql: 'name',
    readCapability: 'read_master_data',
    // As the project list: a template is no project to open.
    extraWhere: 'COALESCE(is_template, 0) = 0',
    route: '/projects',
  },
  {
    kind: 'deal',
    table: 'deal',
    matchColumns: ['title'],
    titleSql: 'title',
    readCapability: 'deals.read',
    route: '/deals',
  },
  {
    kind: 'task',
    table: 'task',
    matchColumns: ['title', 'notes'],
    titleSql: 'title',
    readCapability: 'tasks.read',
    route: '/tasks',
  },
  {
    kind: 'vendor_bill',
    table: 'vendor_bill',
    matchColumns: ['vendor_reference', 'receipt_ref'],
    titleSql: 'COALESCE(vendor_reference, bill_date)',
    readCapability: 'read_books',
    route: '/bills',
  },
  {
    kind: 'sales_order',
    table: 'sales_order',
    matchColumns: ['number', 'notes'],
    titleSql: 'number',
    readCapability: 'read_sales',
    route: '/sales-orders',
  },
  {
    kind: 'po',
    table: 'purchase_order',
    matchColumns: ['number', 'note'],
    titleSql: 'number',
    readCapability: 'read_master_data',
    route: '/purchasing',
  },
  {
    // «The machine»: what stands on it and what the register calls it. Never what it cost.
    kind: 'asset',
    table: 'asset',
    matchColumns: ['number', 'name', 'serial_number', 'barcode', 'manufacturer', 'model'],
    titleSql: "number || ' ' || name",
    readCapability: 'read_master_data',
    // As the register shows by itself.
    extraWhere: "status != 'archived'",
    route: '/assets',
  },
];

const BY_KIND: ReadonlyMap<string, SearchableKindDef> = new Map(
  SEARCHABLE_ENTITY_KINDS.map((d) => [d.kind, d]),
);

/** The registry row for a kind, or undefined when it is not searchable. */
export function searchableKindDef(kind: unknown): SearchableKindDef | undefined {
  return typeof kind === 'string' ? BY_KIND.get(kind) : undefined;
}

/**
 * D212 phase C (D216 W2): the RECORDS a person looks for by what they remember of them: a bank line, a
 * journal entry, an account, a Buchungsregel, a settlement event, a pending Vorschlag. The owner reversed
 * §6b's exclusion on 19.11.2026 ("one search that works everywhere"): these are found by an amount ("129.90",
 * "129,90", "1'290.00"), a date ("15.11.", "15.11.2026", "2026-11-15") or their words, every token of the
 * query in any order (token-AND). A record kind is not a LIKE over named columns: its reader in `records.ts`
 * builds each row's searchable text, amounts and dates, and `recordQuery.ts` matches them. The declarative
 * facts stay here so the Studio mirror (`SEARCHABLE_KIND_IDS`) and the refusal name one roster.
 *
 * `readCapability` restates the capability of the kind's own list verb (`list_bank_inbox` and
 * `list_bank_standards`: `read_sales`; `list_journal`, `list_accounts`, `list_drafted_actions`, the settlement
 * reads: `read_books`), so a hit is exactly as hard to see as the row it points at. No row reads a
 * correspondence table, and a Vorschlag of a correspondence verb (`mail_*`, `voice_*`, `draft_*`) is never
 * searched (US-G07.6).
 */
export interface SearchableRecordKindDef {
  readonly kind: string;
  readonly readCapability: Capability;
  readonly route: string;
}

export const SEARCHABLE_RECORD_KINDS: readonly SearchableRecordKindDef[] = [
  { kind: 'bank_line', readCapability: 'read_sales', route: '/bank' },
  { kind: 'journal_entry', readCapability: 'read_books', route: '/journal' },
  { kind: 'account', readCapability: 'read_books', route: '/accounts' },
  { kind: 'bank_rule', readCapability: 'read_sales', route: '/bank' },
  { kind: 'settlement_event', readCapability: 'read_books', route: '/umsatz' },
  { kind: 'vorschlag', readCapability: 'read_books', route: '/attention' },
  // People and contracts (`papers.ts`): `hr_employee_list` `hr.read`, `retainer_list` `billing.read`, `list_recurring_schedules` `read_sales`.
  { kind: 'employee', readCapability: 'hr.read', route: '/personal' },
  { kind: 'retainer', readCapability: 'billing.read', route: '/recurring' },
  { kind: 'recurring_schedule', readCapability: 'read_sales', route: '/recurring' },
];

const RECORD_BY_KIND: ReadonlyMap<string, SearchableRecordKindDef> = new Map(
  SEARCHABLE_RECORD_KINDS.map((d) => [d.kind, d]),
);

/** The record-kind row for a kind, or undefined when it is not a searchable record kind. */
export function searchableRecordKindDef(kind: unknown): SearchableRecordKindDef | undefined {
  return typeof kind === 'string' ? RECORD_BY_KIND.get(kind) : undefined;
}

/** Every searchable kind id (the named kinds, then the records), for the Studio's scope chips and for a refusal that names the roster. */
export const SEARCHABLE_KIND_IDS: readonly string[] = [
  ...SEARCHABLE_ENTITY_KINDS.map((d) => d.kind),
  ...SEARCHABLE_RECORD_KINDS.map((d) => d.kind),
];
