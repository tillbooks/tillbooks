/**
 * THE ACCESS STATE OF A BOOK (rulings S6 and S14, the re-cut of S1, D291 / D304): what an agent restore takes from the
 * LIVE source and never from the bundle.
 *
 * A backup is a picture of one moment, and what it says about who may do what is the one of that moment: a grant the
 * owner withdrew since, a role she narrowed, a second person she asked for. A person who restores holds the book anyway,
 * so a person's restore carries the picture as it is (D278). An agent that restores could choose which older picture is
 * in force for itself. So its restore takes the BOOKS from the bundle and the RULES they run under from the source.
 *
 * NO LIST OF KEYS (ruling S14). Four critic rounds each found a key a reviewed list had misplaced, so there is no such
 * list: EVERY setting is the source's. The one exception is what the registry itself marks as a fact of the books and no
 * rule, which stays the bundle's: `runtime` (a start number, the bank account a currency is paid to, G24 US-G24.5) and
 * `ofTheBooks` (the stock account: with the books of one day and the account of another, a book cannot be valued, J06 §12).
 */

import type { WorkspaceContext } from '../context.js';
import { settingDef } from '../settings/registry.js';

/** A row as SQLite gives it. */
export type AccessStateRow = Record<string, unknown>;

/**
 * The tables an agent restore replaces whole with the source's rows: the access tables, and the tables that hold one row
 * of settings per book (they predate the registry and say what it says elsewhere). Each row's key survives a restore, and
 * none names another row of the books. `STAYS_THE_BUNDLES` names the tables of rules that are left out, and why; a test
 * reads the schema and refuses one that stands in neither (rulings S17 and S20).
 */
export const ACCESS_STATE_TABLES: readonly string[] = [
  'role_def',
  'role_action_right',
  'role_owner_bound',
  'approval_rule',
  'aging_bucket_config',
  'asset_depreciation_method_setting',
  'camt_match_config',
  'goods_receipt_config',
  'inventory_config',
  'inventory_valuation_config',
  'payment_config',
  'qr_match_config',
  'runtime_selection',
];

/** The tables of rules that stay the bundle's: facts of the books, as a `runtime` setting is, or rules about one of their rows. */
export const STAYS_THE_BUNDLES: Readonly<Record<string, string>> = {
  dunning_config: 'its fee account is a row of the books (`fee_income_account_id`), so it only fits the books it was saved with; nothing is sent by itself in the copy',
  ebill_config: 'the biller number the books were billed under, an identity and no rule',
  automation_rule: 'a rule acts on its own books; each lands switched off (`STANDING_PERMISSIONS`)',
  contact_template: 'values the books start a new customer with; each is a row of the books, and `contacts.default_template` names one by its id',
  custom_field_def: 'the fields the records of the bundle are filled with',
  document_template: 'the look the documents of the bundle were issued with',
  form_layout: 'it names the custom fields of its own books, and what a form asks for gives nobody a right',
  notification_pref: 'what one person wants to hear, no rule of the book',
  person_workspace_pref: 'how one person likes the screen, no rule of the book',
  portal_grant: 'a link to one contact of the books; none comes back live (D161.2)',
  price_rule: 'prices of the books, as a price list is; only drafts so far, which price nothing (D04.4a)',
  price_trace_rule: 'which rules a kept price of the books used, written with its price and never changed',
  project_budget_policy: 'one row per project of the books',
  reorder_policy: 'one row per item of the books',
  rule_autobook_grant: 'a permission for one booking rule of the books; each lands suspended (`STANDING_PERMISSIONS`)',
  settlement_payout_rule: 'one row per payer the books learned',
  settlement_template: 'the accounts of the books a payout is split over',
  supplier_item_preference: 'one row per item and supplier of the books',
};

/** Is the stored row of `key` taken from the source? Every one, a key this build does not know included, but a fact of the books (`runtime`, `ofTheBooks`). */
export function isAccessStateSetting(key: string): boolean {
  const def = settingDef(key);
  return def?.runtime !== true && def?.ofTheBooks !== true;
}

/** The source book's access state, read in one open of its root ledger. */
export interface AccessState {
  /** The rows of each `ACCESS_STATE_TABLES` table. */
  readonly tables: Readonly<Record<string, readonly AccessStateRow[]>>;
  /** The stored `workspace_setting` rows whose key `isAccessStateSetting`. */
  readonly settings: readonly AccessStateRow[];
  /** What an owner bounded (`member_owner_bound`), with the person's sign-in actor, for the seats a copy gets. */
  readonly memberBounds: readonly AccessStateRow[];
}

/** Read the access state of `ctx.workspaceId`. Reads only; a ledger that cannot be read throws (the caller refuses). */
export function readAccessState(ctx: WorkspaceContext): AccessState {
  const db = ctx.store.db;
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  // A ledger older than a table holds no row of it: that IS its state.
  const rowsOf = (table: string): AccessStateRow[] =>
    exists.get(table) === undefined ? [] : (db.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ? ORDER BY rowid`).all(ctx.workspaceId) as AccessStateRow[]);
  return {
    tables: Object.fromEntries(ACCESS_STATE_TABLES.map((t) => [t, rowsOf(t)])),
    settings: rowsOf('workspace_setting').filter((r) => isAccessStateSetting(String(r['key']))),
    memberBounds:
      exists.get('member_owner_bound') === undefined
        ? []
        : (db
            .prepare('SELECT u.actor_id AS actor, b.* FROM member_owner_bound b JOIN user u ON u.id = b.user_id WHERE b.workspace_id = ? AND u.actor_id IS NOT NULL')
            .all(ctx.workspaceId) as AccessStateRow[]),
  };
}
