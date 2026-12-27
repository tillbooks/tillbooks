/**
 * What the books did since a backup was taken (owner pick of 23.12.2026, backups C «Zeitlinie»; spec G04 §0d): what a person
 * reads before going back to it, because the restored books open WITHOUT any of it.
 *
 * The answer is a comparison of the backup's own snapshot with the books as they stand: no clock, and no log that would have
 * to know every act. EVERY table a backup carries is compared. A table counts unless `NOT_COUNTED` names it with its reason,
 * so one that a later capability adds is counted from its first day, under `other` until `AREAS` gives it a better word.
 *
 * A record of one of the named kinds is shown to a reader who holds the read right of that kind; without it the row stays and
 * says which right is missing, so the counts are true for everybody. The records of the areas are counted and never named:
 * their lists hide rows by finer rules than one right. Entry texts follow `entryTextHidden`, like the journal's.
 *
 * An entry that was posted when the backup was taken may not change: one that reads otherwise is no change anybody made in
 * TILL, so it is told apart from them (`postedDiffer`, see `postedDiffer.ts`).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { bookDayOf } from '../time/day.js';
import { comparePosted, describePosted } from './postedDiffer.js';
import { SnapshotUnreadable, columnsOf, keyText, ofSnapshot, rowChanges, sameParts } from './rowCompare.js';
import type { Rows, TableShape } from './rowCompare.js';
import { entryTextHidden } from '../settlement/entryText.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { tillTables } from '../store/schemaShape.js';
import { openSnapshot, payrollFileNotCompared, snapshotTables, workspaceRowsWhere } from './portability.js';

/** What a change is counted under. The first eleven name their records; the areas after them only count. */
export const CHANGE_KINDS = [
  'entry', 'document', 'bill', 'bank_line', 'bank_statement', 'payment', 'contact', 'item', 'order', 'project',
  'books', 'vat', 'payroll', 'expense', 'time', 'stock', 'purchase', 'sales', 'cash', 'bank', 'asset', 'file', 'crm', 'setting', 'other',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
type ReadRight = 'read_books' | 'read_sales' | 'read_master_data' | 'read_vat' | 'hr.payroll';

/** One row of the answer: a record of a named kind, or one row for everything of an area (`count` changes, the last of them `at`). */
export interface BackupChange {
  readonly kind: ChangeKind;
  /** The table the record lives in; null for an area. */
  readonly record: string | null;
  readonly id: string | null;
  /** How many changes the row stands for: 1 for a record. */
  readonly count: number;
  /** `new`: the backup does not hold it. `changed`: it holds an older state. `gone`: it holds it and the books do not any more. */
  readonly change: 'new' | 'changed' | 'gone';
  /** A document's type (`invoice`, `quote` …). */
  readonly documentType?: string;
  readonly number: string | null;
  readonly text: string | null;
  readonly amountMinor: number | null;
  readonly currency: string | null;
  /** The last act the books kept of it since the backup, and whose; null where they kept none (`stamp`). */
  readonly at: string | null;
  readonly actor: string | null;
  /** The read right this caller lacks: the record is counted and not named. */
  readonly withheld?: ReadRight;
}

interface Source {
  readonly table: string;
  readonly kind: ChangeKind;
  /** The right its own list asks for (`ACTION_CAPABILITIES`), and the reads a role's blocks may close besides. Absent: never named here. */
  readonly right?: ReadRight;
  readonly doors?: readonly string[];
  /** What a row shows, over the table as `r`: number, text, amount, currency, type. */
  readonly show?: { readonly number?: string; readonly text?: string; readonly amount?: string; readonly currency?: string; readonly type?: string };
}

const CONTACT = (column: string): string => `(SELECT c.name FROM contact c WHERE c.id = r.${column} AND c.workspace_id = r.workspace_id)`;
const LEGS = (what: string): string => `(SELECT ${what} FROM journal_line l WHERE l.entry_id = r.id)`;

const SOURCES: readonly Source[] = [
  {
    table: 'journal_entry',
    kind: 'entry',
    right: 'read_books',
    doors: ['list_journal', 'get_entry'],
    show: {
      number: '(SELECT n.display FROM journal_entry_number n WHERE n.entry_id = r.id AND n.workspace_id = r.workspace_id)',
      text: 'r.description',
      amount: LEGS('COALESCE(SUM(l.debit_minor), 0)'),
      currency: LEGS('MIN(l.currency)'),
    },
  },
  { table: 'document', kind: 'document', right: 'read_sales', doors: ['list_documents', 'get_document'], show: { number: 'r.number', text: CONTACT('contact_id'), amount: 'r.total_minor', currency: 'r.currency', type: 'r.type' } },
  { table: 'vendor_bill', kind: 'bill', right: 'read_books', doors: ['list_vendor_bills'], show: { number: 'r.vendor_reference', text: CONTACT('contact_id'), amount: 'r.gross_minor', currency: 'r.currency' } },
  { table: 'bank_txn', kind: 'bank_line', right: 'read_sales', doors: ['list_bank_inbox'], show: { text: 'r.payer_name', amount: 'r.amount_minor', currency: 'r.currency' } },
  { table: 'bank_statement', kind: 'bank_statement', right: 'read_sales', doors: ['list_bank_statements'], show: { number: 'r.statement_id' } },
  { table: 'payment', kind: 'payment', right: 'read_sales', doors: ['list_payments'], show: { text: CONTACT('counterparty_id'), amount: 'r.amount_minor', currency: 'r.currency' } },
  { table: 'payment_batch', kind: 'payment', right: 'read_books', doors: ['list_payment_batches'], show: { number: 'r.msg_id', amount: 'r.ctrl_sum_minor', currency: '(SELECT MIN(i.currency) FROM payment_batch_item i WHERE i.batch_id = r.id AND i.workspace_id = r.workspace_id)' } },
  { table: 'contact', kind: 'contact', right: 'read_master_data', doors: ['list_contacts'], show: { text: 'r.name' } },
  { table: 'item', kind: 'item', right: 'read_master_data', doors: ['list_items'], show: { number: 'r.item_sku', text: 'r.name' } },
  { table: 'sales_order', kind: 'order', right: 'read_sales', doors: ['sales_order_list', 'sales_order_get'], show: { number: 'r.number', text: CONTACT('contact_id') } },
  { table: 'purchase_order', kind: 'order', right: 'read_master_data', doors: ['po_list'], show: { number: 'r.number', text: CONTACT('supplier_contact_id'), amount: 'r.total_rappen', currency: 'r.currency' } },
  { table: 'project', kind: 'project', right: 'read_master_data', doors: ['project_list', 'project_get'], show: { number: 'r.code', text: 'r.name' } },
];

/** Rows that belong to a named record: a change of one is a change of that record. */
const PART_OF: Readonly<Record<string, string>> = {
  journal_line: 'journal_entry', document_line: 'document', document_part: 'document', document_issued_change: 'document', vendor_bill_line: 'vendor_bill', bank_txn_detail: 'bank_txn',
  bank_txn_fact: 'bank_txn', bank_txn_link: 'bank_txn', payment_allocation: 'payment', payment_vat_piece: 'payment', payment_skonto_part: 'payment', payment_batch_item: 'payment_batch',
  item_component: 'item', item_unit: 'item', item_unit_change: 'item', item_site: 'item', po_line: 'purchase_order', so_line: 'sales_order', project_phase: 'project',
  project_addition: 'project', project_estimate: 'project', project_ceiling_override: 'project',
};

/** A part that names two records of the kind: which of them it is a part of. */
const OWNER: Readonly<Record<string, string>> = { item_component: 'r.set_item_id' };

/**
 * A record that is saved again gets new parts with new ids. What a column that names a part says instead, when two states of
 * one record are held against each other: nothing, or the place of the line it points at.
 */
const PART_SAYS: Readonly<Record<string, string | null>> = {
  id: null,
  created_at: null,
  after_line_id: '(SELECT l.position FROM document_line l WHERE l.id = r.after_line_id AND l.workspace_id = r.workspace_id)',
};

/**
 * What a table is counted under when it holds none of the named records. The first pattern that fits decides; none fits:
 * `other`. The word is all that hangs on this list, never whether a change is counted.
 */
const AREAS: readonly (readonly [RegExp, ChangeKind])[] = [
  [/^(vat_|tax_code|fx_method_election|turnover_|ic_vat_|procurement_evv)/, 'vat'],
  [/^(payroll_|wage_|employee|absence|parallel_run_)/, 'payroll'],
  [/^expense_/, 'expense'],
  [/^(time_|person_capacity|rate_card|retainer|project)/, 'time'],
  [/^(stock|inventory_|container_|lot_|lot$|serial$|warehouse|goods_receipt|cycle_count|landed_cost|reorder_|unit_conversion)/, 'stock'],
  [/^(po_|purchas|requisition|supplier_|vendor_|bill_|three_way_|remittance_)/, 'purchase'],
  [/^(cash_|pos_)/, 'cash'],
  [/^(delivery_note|dn_line|dunning_(run|item|credit|posting)|dispatches|portal_grant|sign_request|recurring_|ebill_deliver|shop_|price_|payment_plan|line_set|vorlage_|so_line|sales_agreement|customer_(days_left|override)|invoice_(due_extension|held_back))/, 'sales'],
  [/^(bank_|ebics_|managed_|reconciliation_|payment_|invoice_account_choice|settlement_|creditor_bank|planned_flow)/, 'bank'],
  [/^asset/, 'asset'],
  [/^(stored_file|file_|capture|beleg|receipt_override)/, 'file'],
  [/^(contact_|deal|pipeline|task$|mail_|voice_)/, 'crm'],
  [/^(workspace|role_|approval_rule|automation_rule|custom_field_def|form_layout|saved_|aging_|camt_|qr_match|dispatch_texts|document_(template|number_start)|dunning_config|ebill_config|skonto_term|plugin_|sync_publish|rule_autobook|restored_agent_power|capture_match)/, 'setting'],
  [/^(account|accrual|cost_center|period_lock|provision|exchange_rate|fx_|journal_|opening_draft|hausbuch_|closing_|checklist_|year_close|gl_archive|entry_review|implementation_|migration_)/, 'books'],
];

/** The tables whose rows are no work anybody would miss, each with its reason. */
const TRACE = 'the trace of an act whose own record is counted';
const COUNTER = 'a counter that moves with the record it numbers';
const VIEW = "one person's view of the pages";
const PASSING = 'working state of one step, gone when the step ends';
const AGENT_RUN = 'the running log of an agent or a job';
export const NOT_COUNTED: Readonly<Record<string, string>> = {
  audit_log: TRACE, audit_head: TRACE, config_apply_log: TRACE, config_change: TRACE,
  company_profile_change: TRACE, creditor_bank_profile_change: TRACE, deal_history: TRACE, document_revision: TRACE, document_snapshot: TRACE, document_status_history: TRACE, ebill_delivery_events: TRACE,
  exchange_rate_load: AGENT_RUN, exchange_rate_change: TRACE, form_layout_change: TRACE, hausbuch_note_change: TRACE, item_history: TRACE, rule_autobook_ceiling_change: TRACE, item_bulk_act: TRACE, project_reopen_log: TRACE, project_budget_change: TRACE, settlement_source_change: TRACE,
  settlement_table_mapping_change: TRACE, settlement_template_change: TRACE, supplier_return_event: TRACE, time_entry_event: TRACE, goods_receipt_doc_event: TRACE, workspace_setting_change: TRACE,
  requisition_approval_event: TRACE, customer_record_was: TRACE, price_rule_edit: TRACE, recurring_run_log: TRACE, recurring_draft_period: TRACE, recurring_send: TRACE, vorlage_schedule_run: TRACE,
  config_ledger_key: COUNTER, d03_number_seq: COUNTER, document_number_seq: COUNTER, item_number_given: COUNTER, journal_entry_number: COUNTER, journal_numbering_pending: COUNTER, pos_receipt_counter: COUNTER,
  autopilot_seen: VIEW, person_workspace_pref: VIEW, belegeingang_seen: VIEW, onboarding_progress: VIEW, inbox_item: VIEW, notification_pref: VIEW,
  file_upload_chunk: PASSING, file_upload_session: PASSING, item_import_preview: PASSING, secret_paste_session: PASSING, shop_paste_session: PASSING, stored_file_pending: PASSING, sync_outbox: PASSING,
  stored_file_blob: 'the bytes of a file that is counted', stored_file_segment: 'the text of a file that is counted',
  bank_txn_possible_duplicate: 'found again from the bank lines', bank_txn_duplicate_candidate: 'found again from the bank lines',
  agent_call: AGENT_RUN, agent_session: AGENT_RUN, agent_turn: AGENT_RUN, automation_run: AGENT_RUN, automation_tick_refusal: AGENT_RUN, autobook_run: AGENT_RUN, bank_auto_sync_run: AGENT_RUN, belegeingang_scan: AGENT_RUN, digest_run: AGENT_RUN, draft_run: AGENT_RUN,
  model_decision: AGENT_RUN, model_decision_key: AGENT_RUN, reorder_auto_run: AGENT_RUN, report_run_artifact: AGENT_RUN, report_runs: AGENT_RUN, runtime_selection: AGENT_RUN,
  agent_dial: 'never restored: the agent asks again in a restored company',
};

/** Columns a read, a clock, a call or the act of storing moves: with nothing else moved, nobody changed anything. */
const MOVES_BY_ITSELF = /^(last_(used|resolved|fired|run|indexed|sync|compat_check)_|updated_(at|by)$|draft_version$|idempotency_key$)/;

/** A project on one line of an entry, keyed by the company and the line. */
const LINE_PROJECT = 'journal_line_project';
const lineOf = (key: string): string => (JSON.parse(key) as string[])[1] ?? '';

const areaOf = (table: string): ChangeKind => AREAS.find(([pattern]) => pattern.test(table))?.[1] ?? 'other';

/** Where a change of a table is told: the kind it counts under, or null for one of `NOT_COUNTED`. */
export const toldUnder = (table: string): ChangeKind | null => (table in NOT_COUNTED ? null : (SOURCES.find((s) => s.table === (PART_OF[table] ?? table))?.kind ?? areaOf(table)));

export interface BackupChangesInput {
  readonly backupId: string;
  /** One kind alone; the counts stay those of all kinds. */
  readonly kind?: string;
  readonly limit?: number;
  readonly offset?: number;
}

const PAGE = 100;
const PAGE_MAX = 2_000;

const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

interface Found {
  readonly source: Source;
  /** The table the change was seen in. */
  readonly table: string;
  readonly id: string;
  readonly change: BackupChange['change'];
  at: string | null;
  actor: string | null;
}

/**
 * What keeps an act of a named record beside it: the table, its column for the record, when and who. The parts of a record
 * say their own (`PART_OF`). A table of traces that names a record and is missing here fails a test.
 */
export const ACTS: Readonly<Record<string, readonly (readonly [table: string, record: string, at: string, actor: string])[]>> = {
  document: [['document_status_history', 'document_id', 'at', 'actor'], ['document_revision', 'document_id', 'at', 'actor']],
  item: [['item_history', 'item_id', 'at', 'actor']],
  vendor_bill: [['vendor_bill_correction', 'vendor_bill_id', 'at', 'actor']],
  bank_txn: [['bank_line_decision', 'bank_txn_id', 'created_at', 'created_by']],
  purchase_order: [['po_version', 'po_id', 'created_at', 'created_by']],
  payment_batch: [['payment_status_report', 'batch_id', 'created_at', 'actor']],
  project: [['project_reopen_log', 'project_id', 'at', 'actor'], ['project_budget_change', 'project_id', 'at', 'actor']],
};

/** The words of the log for a record that went; nothing else says who took it away. A bank line that was discarded is ignored, it stays. */
const DELETED = "(l.action = 'delete' OR (l.action = 'discard' AND l.entity_kind <> 'bank_txn') OR l.action LIKE '%\\_delete' ESCAPE '\\' OR l.action LIKE '%\\_deleted' ESCAPE '\\') AND l.action <> 'line_delete'";

/** The times a row holds itself, each with the column of the person beside it. A row that is no named record has days of every sort, one that something ends on among them. */
function timesOf(db: Database, table: string, named: boolean): (readonly [at: string, who: string | null])[] {
  const columns = columnsOf(db, table).map((c) => c.name);
  const times = columns.filter((c) => (named ? /_at$/ : /^(updated|created|imported)_at$/).test(c) && c !== 'created_at');
  if (columns.includes('created_at')) times.push('created_at');
  // `released_by` for `released_at`, and whoever made the record for its first day.
  return times.map((at) => [at, [at.replace(/_at$/, '_by'), ...(at === 'created_at' ? ['actor'] : [])].find((c) => columns.includes(c)) ?? null] as const);
}

/** The parts that changed, by the table of their record. */
interface Parts {
  readonly source: Source;
  readonly shape: TableShape;
  readonly fresh: readonly string[];
}

/**
 * The LAST ACT the books kept of each of these since the backup, with its own person. That is the whole claim: a verb that
 * keeps no act leaves none, and an earlier one that did stays the last. Where the act names nobody, nobody is named; one from
 * before the backup is not told. A record that is gone takes only the act that took it away: whoever held it before did not.
 */
function stamp(db: Database, ws: string, takenAt: string, found: readonly Found[], parts: readonly Parts[]): void {
  const tables = new Map<string, Map<string, Found>>();
  const byId = new Map<string, Found[]>();
  for (const f of found) {
    byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
    const of = tables.get(f.table);
    if (of === undefined) tables.set(f.table, new Map([[f.id, f]]));
    else of.set(f.id, f);
  }
  const act = (f: Found | undefined, at: unknown, actor: unknown): void => {
    if (f === undefined || typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(at) || at < takenAt) return;
    const who = typeof actor === 'string' ? actor : null;
    if (f.at === null || at > f.at) [f.at, f.actor] = [at, who];
    else if (at === f.at && f.actor === null) f.actor = who;
  };
  const read = (sql: string, ...params: readonly unknown[]): Iterable<Record<string, unknown>> => db.prepare(sql).iterate(...params) as Iterable<Record<string, unknown>>;
  const known = new Set(tillTables(db));
  const log = `SELECT l.entity_id AS id, l.entity_kind AS kind, l.actor AS actor, l.at AS at, ${DELETED} AS deleted, MAX(l.rowid) AS nth FROM audit_log l
    WHERE l.workspace_id = ? AND l.entity_id IN (SELECT value FROM json_each(?)) GROUP BY l.entity_id, l.entity_kind, deleted ORDER BY nth DESC`;
  for (const r of read(log, ws, JSON.stringify([...byId.keys()])))
    for (const f of byId.get(r.id as string) ?? []) {
      // The log also keeps acts of another record under this one's id (a supplier's order minimum): those are told there.
      const kind = r.kind as string;
      const elsewhere = kind !== f.table && PART_OF[kind] !== f.table && known.has(kind) && toldUnder(kind) !== null;
      if (!elsewhere && (f.change !== 'gone' || r.deleted === 1)) act(f, r.at, r.actor);
    }
  for (const r of read("SELECT item_id AS id, at, actor FROM item_history WHERE workspace_id = ? AND kind = 'deleted' AND item_id IN (SELECT value FROM json_each(?))", ws, JSON.stringify([...(tables.get('item')?.keys() ?? [])]))) act(tables.get('item')?.get(r.id as string), r.at, r.actor);
  const stays = (f: Found | undefined): Found | undefined => (f?.change === 'gone' ? undefined : f);
  const times = (table: string, named: boolean, id: string, clause: string, ids: string, of: Map<string, Found>): void => {
    const pairs = timesOf(db, table, named);
    if (pairs.length === 0) return;
    const columns = [...new Set(pairs.flatMap(([at, who]) => (who === null ? [at] : [at, who])))];
    // §H-TENANT: a table that names its workspace is read by it. (A part table without the column is reached through its
    // record alone, and `ownersOf` holds that record to this workspace.)
    const own = columnsOf(db, table).some((c) => c.name === 'workspace_id');
    const sql = `SELECT ${id} AS id, ${columns.map((c) => `r."${c}"`).join(', ')} FROM "${table}" r WHERE ${clause} IN (SELECT value FROM json_each(?))${own ? ' AND r.workspace_id = ?' : ''}`;
    for (const r of own ? read(sql, ids, ws) : read(sql, ids))
      for (const [at, who] of pairs) act(stays(of.get(String(r.id))), r[at], who === null ? null : r[who]);
  };
  for (const [table, of] of tables) {
    const ids = JSON.stringify([...of.keys()]);
    for (const [kept, record, at, actor] of ACTS[table] ?? [])
      for (const r of read(`SELECT "${record}" AS id, "${at}" AS at, "${actor}" AS actor FROM "${kept}" WHERE workspace_id = ? AND "${record}" IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`, ws, ids)) act(stays(of.get(r.id as string)), r.at, r.actor);
    const key = columnsOf(db, table).filter((c) => c.pk > 0);
    if (key.length === 1) times(table, SOURCES.some((s) => s.table === table), `r."${key[0]!.name}"`, `r."${key[0]!.name}"`, ids, of);
  }
  for (const { source, shape, fresh } of parts) {
    const of = tables.get(source.table);
    if (of !== undefined && fresh.length > 0) times(shape.table, false, ownerOf(db, shape.table, source), keyText(shape.key, shape.both), JSON.stringify(fresh), of);
  }
}

export function backupChanges(ctx: WorkspaceContext, input: BackupChangesInput): Result {
  if (typeof input.backupId !== 'string' || input.backupId.length === 0) return err('invalid_input', { field: 'backupId' });
  const { kind, limit = PAGE, offset = 0 } = input;
  if (kind !== undefined && !(CHANGE_KINDS as readonly string[]).includes(kind)) return err('invalid_input', { field: 'kind', allowed: [...CHANGE_KINDS] });
  if (!whole(limit, 1, PAGE_MAX)) return err('invalid_input', { field: 'limit', min: 1, max: PAGE_MAX });
  if (!whole(offset, 0, Number.MAX_SAFE_INTEGER)) return err('invalid_input', { field: 'offset', min: 0 });
  const live = ctx.store.db;
  const ws = ctx.workspaceId;
  const backup = live.prepare('SELECT kind, storage_ref, sha256, created_at FROM backups WHERE id = ? AND workspace_id = ?').get(input.backupId, ws) as
    | { kind: string; storage_ref: string; sha256: string; created_at: string }
    | undefined;
  if (backup === undefined) return err('backup_not_found', { backupId: input.backupId });
  // An export is no way back, so there is nothing to compare it for.
  if (backup.kind !== 'backup') return err('restore_source_not_backup', { backupId: input.backupId });

  const path = join(backup.storage_ref, 'data.sqlite');
  if (!existsSync(path)) return err('backup_corrupt', { reason: 'source_missing' });
  let snap: Database;
  try {
    // Only the file as it was made is compared: a changed one would be told as if the books had changed.
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== backup.sha256) return err('backup_corrupt', { reason: 'checksum_mismatch' });
    snap = openSnapshot(path);
  } catch {
    return err('backup_corrupt', { reason: 'file_unreadable' });
  }
  const all: Found[] = [];
  const names = new Map<Found, BackupChange>();
  const counts = Object.fromEntries(CHANGE_KINDS.map((k) => [k, 0])) as Record<ChangeKind, number>;
  let total = 0;
  let matching: Found[] = [];
  let differing: readonly string[] = [];
  /** How many changes a row of an area stands for. */
  const areas = new Map<Found, number>();
  try {
    // A book that was itself restored carries new ids: a backup of the one it came from cannot be compared with it.
    if (ofSnapshot(() => snap.prepare('SELECT 1 FROM workspace WHERE id = ?').get(ws)) === undefined) return err('backup_corrupt', { reason: 'other_workspace' });
    const posted = comparePosted(live, snap, ws);
    differing = posted.differing;
    const named = new Map(SOURCES.map((source) => [source.table, source]));
    const parts: { source: Source; shape: TableShape; fresh: string[]; gone: string[] }[] = [];
    const inSnapshot = new Set(ofSnapshot(() => tillTables(snap)));
    const settled = JSON.stringify([...posted.posted]);
    /** The company's rows of a table; the entries judged above, and their lines, are not looked at a second time. */
    const rowsOf = (db: Database, table: string): Rows => {
      if (table === 'workspace') return { clause: 'r.id = ?', params: [ws] };
      if (table === 'journal_entry' || table === 'journal_line') {
        const open = db === live ? 'e.workspace_id = ? AND e.id NOT IN (SELECT value FROM json_each(?))' : "e.workspace_id = ? AND e.status <> 'posted'";
        return { clause: `r.${table === 'journal_entry' ? 'id' : 'entry_id'} IN (SELECT e.id FROM journal_entry e WHERE ${open})`, params: db === live ? [ws, settled] : [ws] };
      }
      return workspaceRowsWhere(db, table, ws);
    };
    for (const table of ['workspace', ...snapshotTables(live)]) {
      if (table in NOT_COUNTED) continue;
      const source: Source = named.get(PART_OF[table] ?? table) ?? { table, kind: areaOf(table) };
      const mine = columnsOf(live, table);
      const theirs = inSnapshot.has(table) ? new Set(ofSnapshot(() => columnsOf(snap, table)).map((c) => c.name)) : null;
      const said = mine.filter((c) => !MOVES_BY_ITSELF.test(c.name));
      const shape: TableShape = {
        table,
        key: mine.filter((c) => c.pk > 0).map((c) => c.name),
        both: said.filter((c) => theirs === null || theirs.has(c.name)).map((c) => c.name),
        onlyNow: theirs === null ? [] : said.filter((c) => !theirs.has(c.name)),
      };
      const fresh: Found[] = [];
      const gone: Found[] = [];
      for (const { id, change } of rowChanges(live, rowsOf(live, table), snap, theirs === null ? null : ofSnapshot(() => rowsOf(snap, table)), shape)) {
        // A project given to a line of a posted entry later is work; one that is changed or missing there was told above.
        if (table === LINE_PROJECT && change !== 'new' && posted.lines.has(lineOf(id))) continue;
        (change === 'gone' ? gone : fresh).push({ source, table, id, change, at: null, actor: null });
      }
      if (fresh.length + gone.length === 0) continue;
      if (table !== source.table) {
        parts.push({ source, shape, fresh: fresh.map((f) => f.id), gone: gone.map((f) => f.id) });
        continue;
      }
      for (const f of fresh) all.push(f);
      for (const f of gone) all.push(f);
    }
    // A part changed: its record did, unless it is there already or was only saved again.
    const known = new Set(all.map((f) => `${f.table}:${f.id}`));
    for (const { source, shape, fresh, gone } of parts) {
      const { owners, orphans } = ownersOf(live, snap, ws, shape, source, fresh, gone);
      const open = owners.filter((id) => !known.has(`${source.table}:${id}`));
      const same = open.length === 0 ? new Set<string>() : sameParts(live, snap, shape, ownerOf(live, shape.table, source), open, PART_SAYS);
      for (const id of open) {
        if (same.has(id)) continue;
        known.add(`${source.table}:${id}`);
        all.push({ source, table: source.table, id, change: 'changed', at: null, actor: null });
      }
      // Its record cannot be found: it is counted under the kind and named by nobody, never left out.
      for (let i = 0; i < orphans; i += 1) all.push({ source: { table: shape.table, kind: source.kind }, table: shape.table, id: `${shape.table}:${i}`, change: 'changed', at: null, actor: null });
    }
    for (const f of all) counts[f.source.kind] += 1;
    stamp(live, ws, backup.created_at, all, parts);
    total = all.length;
    // An area is one row: its records are counted and never named, so a row for each would say nothing more.
    const rows: Found[] = [];
    const firstOf = new Map<ChangeKind, Found>();
    for (const f of all) {
      if (kind !== undefined && f.source.kind !== kind) continue;
      if (f.source.show !== undefined) {
        rows.push(f);
        continue;
      }
      const area: Found = firstOf.get(f.source.kind) ?? { source: { table: '', kind: f.source.kind }, table: '', id: f.source.kind, change: 'changed', at: null, actor: null };
      if (!firstOf.has(f.source.kind)) {
        firstOf.set(f.source.kind, area);
        rows.push(area);
      }
      areas.set(area, (areas.get(area) ?? 0) + 1);
      if ((f.at ?? '') > (area.at ?? '')) area.at = f.at;
    }
    matching = rows.sort((a, b) => ((a.at ?? '') < (b.at ?? '') ? 1 : (a.at ?? '') > (b.at ?? '') ? -1 : a.id < b.id ? 1 : -1));
    const page = matching.slice(offset, offset + limit);
    const hidden = entryTextHidden(ctx);
    const closed = (source: Source): boolean => source.right !== undefined && (!ctx.capabilities.assert(source.right).ok || (source.doors ?? []).some((door) => actionBlockRefusal(ctx, ctx.actor, door) !== null));
    for (const source of new Set(page.map((f) => f.source))) {
      const mine = page.filter((f) => f.source === source);
      const right = source.right;
      const withheld = closed(source);
      const read = (db: Database, ids: readonly string[]): Map<string, Shown> => {
        if (source.show === undefined || withheld || ids.length === 0) return new Map();
        // A backup of an earlier generation may lack a column that is shown today: the record is then told without it.
        const there = db === live ? null : new Set(columnsOf(db, source.table).map((c) => c.name));
        const say = (sql: string | undefined): string => (sql === undefined || (there !== null && [...sql.matchAll(/\br\.(\w+)/g)].some((m) => !there.has(m[1]!))) ? 'NULL' : sql);
        const [number, text, amount, currency, type] = [source.show.number, source.show.text, source.show.amount, source.show.currency, source.show.type].map(say);
        const rows = db
          .prepare(`SELECT r.id, ${number} AS number, ${text} AS text, ${amount} AS amount, ${currency} AS currency, ${type} AS type FROM "${source.table}" r WHERE r.workspace_id = ? AND r.id IN (SELECT value FROM json_each(?))`)
          .all(ws, JSON.stringify(ids)) as Shown[];
        return new Map(rows.map((r) => [r.id, r]));
      };
      const here = read(live, mine.filter((f) => f.change !== 'gone').map((f) => f.id));
      const there = ofSnapshot(() => read(snap, mine.filter((f) => f.change === 'gone').map((f) => f.id)));
      for (const f of mine) {
        const shown = here.get(f.id) ?? there.get(f.id);
        names.set(f, {
          kind: source.kind,
          record: source.show === undefined ? null : source.table,
          id: source.show === undefined ? null : f.id,
          count: areas.get(f) ?? 1,
          change: f.change,
          ...(shown?.type != null ? { documentType: shown.type } : {}),
          number: shown?.number ?? null,
          text: source.kind === 'entry' && hidden(f.id) ? null : (shown?.text ?? null),
          amountMinor: shown?.amount ?? null,
          currency: shown?.currency ?? null,
          at: f.at,
          // Who did it is part of the record: not told of one that is only counted.
          actor: source.show === undefined || withheld ? null : f.actor,
          ...(withheld ? { withheld: right } : {}),
        });
      }
    }
    const entries = SOURCES[0]!;
    const postedDiffer = { total: differing.length, ...(differing.length > 0 && closed(entries) ? { entries: [], withheld: entries.right } : { entries: describePosted(ctx, snap, differing) }) };
    return ok({ backupId: input.backupId, takenAt: backup.created_at, postedDiffer, counts, total, matching: matching.length, notCompared: payrollFileNotCompared(ctx) ? ['inhouse_payroll'] : [], changes: page.map((f) => names.get(f)) });
  } catch (e) {
    if (e instanceof SnapshotUnreadable) return err('backup_corrupt', { reason: 'file_unreadable' });
    throw e;
  } finally {
    snap.close();
  }
}

/** The way from a part to its record: `OWNER`, or the foreign key of the part. */
function ownerOf(live: Database, table: string, source: Source): string {
  const fk = (live.pragma(`foreign_key_list("${table}")`) as { from: string; table: string }[]).find((f) => f.table === source.table && f.from !== 'workspace_id')?.from;
  const owner = OWNER[table] ?? (fk === undefined ? undefined : `r."${fk}"`);
  if (owner === undefined) throw new Error(`backup_changes: ${table} is told as part of ${source.table} and has no way to it`);
  return owner;
}

/** The records these parts belong to; `orphans` counts the parts that name none. */
function ownersOf(live: Database, snap: Database, ws: string, shape: TableShape, source: Source, fresh: readonly string[], gone: readonly string[]): { owners: string[]; orphans: number } {
  const owner = ownerOf(live, shape.table, source);
  const owners = new Set<string>();
  let orphans = 0;
  const read = (db: Database, ids: readonly string[]): void => {
    if (ids.length === 0) return;
    // §H-TENANT: the record a part names counts only when it is THIS workspace's. A part that names another workspace's
    // record is an orphan here, and that record is never told.
    const there = `EXISTS (SELECT 1 FROM "${source.table}" o WHERE o.id = ${owner} AND o.workspace_id = ?)`;
    const sql = `SELECT ${owner} AS owner, ${there} AS there, COUNT(*) AS n FROM "${shape.table}" r WHERE ${keyText(shape.key, shape.both)} IN (SELECT value FROM json_each(?)) GROUP BY 1`;
    for (const r of db.prepare(sql).iterate(ws, JSON.stringify(ids)) as Iterable<{ owner: string | null; there: number; n: number }>) {
      if (r.owner === null || r.there === 0) orphans += r.n;
      else owners.add(r.owner);
    }
  };
  read(live, fresh);
  ofSnapshot(() => read(snap, gone));
  return { owners: [...owners], orphans };
}

interface Shown {
  id: string;
  number: string | null;
  text: string | null;
  amount: number | null;
  currency: string | null;
  type: string | null;
}

/** The most days one answer carries. */
const DAYS_MAX = 400;

/**
 * The days of the books as the timeline draws them: how many entries were recorded on each, by the day it was entered (never
 * the booking date: a backup holds what was typed before it, whatever day it is booked on). Days without an entry are left out.
 */
export function bookDays(ctx: WorkspaceContext, input: { days?: unknown } = {}): Result<{ today: string; bookDays: { day: string; entries: number }[] }> {
  const { days } = input;
  if (!whole(days, 1, DAYS_MAX)) return err('invalid_input', { field: 'days', min: 1, max: DAYS_MAX });
  const now = ctx.clock.now();
  const from = new Date(Date.parse(now) - days * 86_400_000).toISOString();
  const rows = ctx.store.db
    .prepare(`SELECT created_at AS at FROM journal_entry WHERE workspace_id = ? AND status <> 'draft' AND created_at >= ? ORDER BY created_at`)
    .all(ctx.workspaceId, from) as { at: string }[];
  const count = new Map<string, number>();
  for (const { at } of rows) {
    const day = bookDayOf(ctx, at);
    count.set(day, (count.get(day) ?? 0) + 1);
  }
  return ok({ today: bookDayOf(ctx, now), bookDays: [...count].map(([day, entries]) => ({ day, entries })) });
}
