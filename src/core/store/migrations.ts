/**
 * Data migrations (M-3): the half of the migration mechanism that touches ROWS rather than columns.
 *
 * `ADDITIVE_COLUMNS` in `./schema.ts` widens a table's shape and is applied by `SqliteStore` on
 * open. It is enough for every change this schema had seen until now, because every one of them was
 * a new nullable column. It is not enough for a change that alters what an EXISTING stored number
 * MEANS, and the §H-FX rate-scale widening is exactly that: `exchange_rate.rate_scaled = 94120000`
 * meant a rate of 0.9412 at the old 1e8 scale and means 0.00009412 at the new 1e12 one.
 *
 * Leaving that to "no real ledgers exist yet" is not a plan, it is a bet on nobody having opened the
 * app. So the file carries a GENERATION in `PRAGMA user_version`, every database written before this
 * carries 0 because nothing ever set it, and each migration above the file's generation runs once.
 *
 * ## The two rules these migrations are written to
 *
 * **Idempotent, so a retry is free.** The whole run happens inside one transaction together with the
 * version bump, so a crash halfway leaves the OLD generation and the OLD rows and the next open
 * starts over. There is no state in which some rows are converted and the version says they all are.
 *
 * **Derive, never transform.** The rate migration recomputes `rate_scaled` from `rate` rather than
 * multiplying it by 10^4. `rate` is the canonical decimal STRING, the value the audit trail and
 * `journal_line.fx_rate` carry, and the authoritative one; `rate_scaled` is its cache for the money
 * math. Recomputing restores the invariant "the two agree at the current scale" without the code
 * needing to know which scale the row was written at, and running it twice is a no-op. A migration
 * that multiplied would be correct exactly once and silently wrong on every replay.
 *
 * A RENAME needs both halves at once, and generation 2 is the first: `ADDITIVE_COLUMNS` adds the new
 * column, this file carries the value over and retires the old column. The retirement is a DDL step
 * living in a data migration on purpose, because it is only correct AFTER the copy and the two have
 * to commit together.
 *
 * Posted ledger rows need no migration at all, and that is by design rather than by luck:
 * `journal_line.fx_rate` is the decimal string and `base_debit_minor`/`base_credit_minor` are Rappen.
 * Neither is expressed at the rate scale, so history says the same thing before and after.
 */

import { GRANT_FROZEN_TRIGGER } from '../banking/autobookSchema.js';
import { CANCELLED_WITH, CANCEL_RIGHT } from '../access/cancelRight.js';
import { backfillOwnerBounds } from '../access/ownerBoundBackfill.js';
import { linkRetainedRuns } from '../files/retainedRunRepair.js';
import { markOldAccountSheets } from '../reportbuilder/oldAccountSheets.js';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

import { establishMigratedRates } from '../fx/migratedRate.js';
import { parseRate } from '../fx/rateMath.js';
import { NOT_AUTOMATABLE } from '../automation/denylist.js';
import { pinPreviousDefault } from '../settings/pin.js';
import { SETTING_DEFAULT_CHANGES } from '../settings/registry.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { topUpChartOfAccounts } from '../accounts/topUp.js';
import { systemIdGen } from '../ids.js';
import { DEFAULT_TAX_CODES } from '../vat/enums.js';
import { BOOK_AREAS, bookAreaKey } from '../settings/bookAreas.js';
import { SETTINGS_SCHEMA_SQL } from '../settings/schema.js';
import { bookGenerationOf } from './generation.js';
import { SUPPLIER_PREPAYMENT_TABLE_SQL } from '../purchase/kreditorenSchema.js';
import { NET_CLAIM_MOVES_TABLE_SQL, NET_PAY_RUNS_TABLE_SQL } from '../payroll/payoutSchema.js';
import { HELD_BACK_TABLE_SQL } from '../debtors/caseSchema.js';
import { ENTRY_NUMBER_SCHEMA_SQL } from '../ledger/entryNumberSchema.js';
import { numberUnnumberedEntries, numberingConfigOf } from '../ledger/entryNumber.js';
import {
  batchHadFile,
  compactReference,
  isBlankName,
  isCompactMsgId,
  mintFrozenReference,
  referenceTakenIn,
} from '../banking/pain001Refs.js';
import { parseFieldRows, receiptFigures } from '../banking/belegFigures.js';
import type { SqliteStore } from './sqlite-store.js';
// D236 (area 06 Einkauf), generation 29: the U3 pins and the U4 move of the purchasing slices, each defined and
// tested beside its engine.
import { migrateReceiptConfigToSettings, pinReceiptFxRateAtOrder } from '../procurement/receipt.js';
import { pinMatchCurrencyBase, pinMatchToleranceI04 } from '../procurement/threeWayMatch.js';
import { repairBillBase } from '../purchase/billBaseRepair.js';
import { writeChargeTerms } from '../assets/chargeTermsStep.js';
import { backfillPoD236, pinPoD236Defaults } from '../purchase/poD236Migrate.js';
import { pinPoW3Defaults } from '../purchase/poW3Migrate.js';

export interface DataMigration {
  /** The generation this migration LIFTS the file to. Applied when `user_version` is below it. */
  generation: number;
  name: string;
  apply: (db: Database) => void;
}

/**
 * Generation 1: make `exchange_rate.rate_scaled` agree with `exchange_rate.rate` at the current
 * `RATE_SCALE`.
 *
 * Written for the 1e8 to 1e12 widening (2026-07-25), but stated as the invariant rather than as that
 * one conversion, so it stays true if the scale ever moves again.
 */
function rescaleExchangeRates(db: Database): void {
  const rows = db.prepare('SELECT id, rate, rate_scaled FROM exchange_rate').all() as {
    id: string;
    rate: string;
    rate_scaled: number;
  }[];
  const update = db.prepare('UPDATE exchange_rate SET rate_scaled = ? WHERE id = ?');

  for (const row of rows) {
    const scaled = parseRate(row.rate);
    if (scaled === null) {
      // The canonical string is the authoritative value. If it cannot be parsed, this row's rate is
      // not knowable, and the alternative to failing loudly is opening the ledger and letting the
      // stale integer price the next posting. A refusal an operator can see beats wrong money.
      throw new Error(
        `exchange_rate ${row.id} holds a rate the engine cannot parse (${JSON.stringify(row.rate)}), ` +
          'so rate_scaled cannot be rebuilt from it: this database needs manual repair',
      );
    }
    if (BigInt(row.rate_scaled) !== scaled) update.run(scaled, row.id);
  }
}

/** Does `table` currently have a column called `column`? The self-detection every step here rests on. */
function hasColumn(db: Database, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
}

/**
 * Generation 2: carry the creditor IBAN from `workspace.qr_iban` to `workspace.creditor_iban`.
 *
 * The column was named when it could hold only a QR-IBAN, because `setCreditorProfile` refused
 * anything else. M-2 lifted that: it takes any valid IBAN and `buildQrBill` derives the reference
 * type (QRR from a QR-IBAN, SCOR from a plain one). The name then said something false about the
 * contents, next to the honest `creditor_name` and `creditor_address`.
 *
 * ## Why this is not one `ALTER TABLE ... RENAME COLUMN`
 *
 * That statement is correct exactly once. Replay it and it throws `no such column`, and the store
 * re-runs every migration above the file's generation, which is precisely what a crash mid-run
 * leaves behind. The idempotent form of a rename in SQLite is three self-detecting steps:
 *
 *  1. ADD the new column. Done by `ADDITIVE_COLUMNS` in ./schema.ts before this runs, guarded by
 *     `PRAGMA table_info`, so a file that already has it is untouched.
 *  2. DERIVE the new value from the old column, and only where the new one is still unset. That is
 *     the file's standing rule: a second run reads its own output and changes nothing. It also means
 *     the migration can never overwrite an IBAN a later write already put there.
 *  3. DROP the old column, guarded by the same `PRAGMA table_info`.
 *
 * All three commit with the version bump in ONE transaction, so a crash anywhere leaves the old
 * generation, the old column and the old value, and the next open starts over.
 *
 * ## Why the old column is dropped rather than left as a tombstone
 *
 * Because it holds an IBAN. A row carrying two creditor IBANs is right only until the operator edits
 * one of them, and from then on the file says the money should go to two different bank accounts and
 * gives no way to tell which reading is current. That is a worse failure than the one the rename
 * fixes. The cost is that an OLDER engine build can no longer read the file (it would ask for
 * `qr_iban`); downgrading across a schema generation was never a supported move, and a loud
 * `no such column` on an old binary beats a silently stale payment instruction.
 */
function renameQrIbanToCreditorIban(db: Database): void {
  if (!hasColumn(db, 'workspace', 'qr_iban')) return;
  // `creditor_iban IS NULL` is what makes the copy a derivation rather than a transform: it reads
  // the destination first, so replaying it is a no-op instead of a fresh overwrite.
  db.exec('UPDATE workspace SET creditor_iban = qr_iban WHERE creditor_iban IS NULL');
  db.exec('ALTER TABLE workspace DROP COLUMN qr_iban');
}

/**
 * Generation 3: denominate stored DRAFT lines in their workspace's base currency.
 *
 * `saveDraft` wrote the literal `'CHF'` into `journal_line.currency` regardless of what the book was
 * kept in. Every draft line written in a non-CHF workspace before that fix therefore carries a
 * currency the money was never in, and unlike the rate-scale case the wrong value is not merely
 * internal: `list_journal` reports `currency` straight off the rows, so the Studio and any agent read
 * a franc label on money nobody entered in francs.
 *
 * ## Why a stored row has to be corrected rather than left to be re-saved
 *
 * Because the stale row does not just carry a wrong label, it triggers a DISCLOSURE that describes a
 * conversion nobody made. A02's `statesConversionBasis` asks about the currency and nothing else, so
 * a `CHF` row in a EUR book reads as FOREIGN, and the read model adds `baseCurrency` to the entry
 * while both figures stay null (the figures are fenced to `status = 'posted'`). The operator is shown
 * a foreign-currency draft, in the wrong currency, annotated with a base-currency disclosure for a
 * conversion that never happened, and it stays that way until somebody happens to re-save that draft.
 *
 * ## Derive, never transform
 *
 * The new value is not computed from the old one: it is READ from `workspace.base_currency`, the
 * authoritative statement of what the book is kept in. That is sound because the base currency is the
 * only thing a draft line can honestly be. Exactly two statements insert into `journal_line`:
 * `saveDraft`, whose input type has no currency at any level (`SaveDraftInput`, `LineInput`, and the
 * `save_draft` tool schema all lack one), and `writePostedEntry`, which flips the entry to `posted`
 * inside the same transaction. So no committed DRAFT line was ever written by anything but
 * `saveDraft`, and none of them could have meant anything but the base currency.
 *
 * The `currency <> base` guard makes the statement read its own output, so a second run matches no
 * rows. Being honest about its weight: this migration would be idempotent WITHOUT it too, because it
 * assigns a value derived from elsewhere rather than one computed from the column, so a replay would
 * write the same string back. The guard buys no correctness, only the absence of a pointless rewrite
 * of every draft line on every open, and no test here can tell the two apart. It is kept because
 * "read the destination first" is this file's standing rule and the next migration to be written
 * against this one as a model may well need it for real.
 *
 * ## The fence, and the independent one underneath it
 *
 * The update is fenced to `status = 'draft'`. Posted rows are append-only (§H-AUDIT) and, more to the
 * point, a posted line in a EUR book may LEGITIMATELY read `CHF`: that is an ordinary
 * foreign-currency posting, stamped with the rate that priced it. Rewriting those would destroy real
 * §H-FX history, which is the one thing worse than the label this migration fixes.
 *
 * The fence is not the only thing standing between this statement and posted money. The
 * `journal_line_no_update_posted` trigger aborts any update to a line whose entry is posted, at the
 * DB layer, independently of anything this file gets right. Belt and braces on the money path is the
 * house rule, and here the braces were installed long before the belt.
 */
function denominateDraftsInBaseCurrency(db: Database): void {
  // The workspace's base currency, reached from the line through its entry. Interpolated rather than
  // bound because it appears twice and PRAGMA-free SQL text is the only input here: there is no
  // caller-supplied value anywhere in this statement.
  const base = `(SELECT w.base_currency
                   FROM journal_entry e
                   JOIN workspace w ON w.id = e.workspace_id
                  WHERE e.id = journal_line.entry_id)`;
  db.exec(`
    UPDATE journal_line
       SET currency = ${base}
     WHERE entry_id IN (SELECT id FROM journal_entry WHERE status = 'draft')
       AND currency <> ${base}
  `);
}

/**
 * Generation 4: retire the `DEFAULT 'CHF'` on `journal_line.currency`.
 *
 * The default was load-bearing exactly once, when nothing supplied the column. Both statements that
 * insert a journal line now state the currency: `postEntry` takes it from `applyFx`, and `saveDraft`
 * from `baseCurrencyOf(ctx)` (that second one only since generation 3, where the hardcoded literal
 * made every draft in a EUR book claim francs). What the default can still do is absorb the NEXT
 * omission: a third insert path that forgets the column books a plausible franc line instead of
 * failing. On the money path a loud `NOT NULL` violation is worth far more than a wrong currency.
 *
 * ## Why this is a table rebuild, and what that costs
 *
 * SQLite has `ALTER TABLE ... ADD COLUMN`, `DROP COLUMN` and `RENAME`, and no `ALTER COLUMN`. A
 * column default can only be removed by building a new table, copying the rows, dropping the old one
 * and renaming, which is the procedure SQLite's own ALTER TABLE documentation prescribes.
 *
 * That is a genuinely dangerous operation HERE, and not because of the data. `journal_line` carries
 * the three triggers that make posted rows immutable at the DB layer (§H-AUDIT, risk R3), and a
 * rebuild that quietly failed to bring one back would leave a ledger that looks perfect and has
 * stopped refusing to be edited. That would be a far worse defect than the one this fixes. Four
 * things are done about it, in order of how much they carry:
 *
 *  1. **Nothing is hand-copied.** The new table's DDL is DERIVED from the file's own stored
 *     `sqlite_master` definition with one edit applied to it, and the triggers and indexes are
 *     replayed from the DDL captured off the same table moments earlier. A second hand-written copy
 *     of a trigger in this file is a copy that drifts from ./schema.ts and is never noticed; there
 *     is none. It also means a trigger or index a LATER spec adds to `journal_line` is carried
 *     across by this code without anybody remembering to update it.
 *  2. **The migration verifies its own output** before returning, and throws if the row count, the
 *     rowids, the trigger set or the foreign keys came out wrong. It runs inside the store's single
 *     migration transaction, so a throw rolls the whole rebuild back and leaves the OLD generation
 *     and the OLD table. The failure mode is a database that refuses to open, never one that opens
 *     with its immutability quietly removed.
 *  3. **The triggers are created LAST, after the copy.** They cannot be created on the new table
 *     first: `journal_line_no_insert_posted` would abort the copy of every posted line, which is the
 *     trigger correctly doing its job at the worst possible moment.
 *  4. **`CREATE TRIGGER IF NOT EXISTS` in SCHEMA_SQL runs on every open**, so even a trigger lost
 *     past all of the above comes back on the next open. Belt, braces, and a second pair of braces,
 *     which is the right ratio for the one guarantee the ledger cannot lose.
 *
 * ## Idempotent, like everything else here
 *
 * The first thing it does is read `PRAGMA table_info` and return if the default is already gone. A
 * replay after a crash, or a fresh database that was created from the current schema and never had
 * the default at all, does no work whatsoever. That is this file's "read the destination first" rule
 * applied to a SHAPE instead of a value.
 *
 * ## What deliberately does not change
 *
 * The rowids. `reads.ts` orders lines `BY rowid` and reads the FIRST row's currency and rate as the
 * entry's, so a rebuild that renumbered them could reorder an entry's lines and, on a mixed entry,
 * change what the journal says it is denominated in. The copy carries `rowid` across explicitly and
 * the verification asserts it, rather than relying on a copy in scan order happening to preserve it.
 *
 * And the other `DEFAULT 'CHF'` columns. `workspace.base_currency` is a real default: a Swiss
 * accounting app starting a new book in francs is a convenience with no wrong answer hidden behind
 * it, and `contact.default_currency` says in its own name what it is. Only a journal LINE's currency
 * is a per-row fact about money that actually moved, where there is no value that is right when the
 * writer failed to say one.
 */
function dropJournalLineCurrencyDefault(db: Database): void {
  const currency = (
    db.pragma('table_info(journal_line)') as { name: string; dflt_value: string | null }[]
  ).find((c) => c.name === 'currency');
  // Already the new shape (a fresh database, or a replay after a crash). Not an error, just nothing
  // to do: this is the "read the destination first" rule, asked of a column definition.
  if (currency === undefined || currency.dflt_value === null) return;

  // Enforcement is deferred to the commit rather than applied per statement, because the rebuild
  // passes through states no per-statement check should have an opinion about (two tables holding
  // the same lines, then briefly none). The pragma clears itself at COMMIT, and the explicit
  // `foreign_key_check` below turns what would surface as an opaque constraint failure at commit
  // time into a message that names the table.
  db.pragma('defer_foreign_keys = ON');

  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'journal_line'")
    .get() as { sql: string } | undefined;
  if (table === undefined) throw new Error('journal_line is missing: this database is not a TILL ledger');

  // Everything hanging off the table, captured as the DDL that created it. `sql IS NOT NULL` drops
  // the implicit PRIMARY KEY index, which SQLite recreates from the table definition itself and
  // which cannot be issued as a statement.
  const attached = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
        WHERE tbl_name = 'journal_line' AND sql IS NOT NULL AND type IN ('index', 'trigger')
        ORDER BY type, name`,
    )
    .all() as { type: string; name: string; sql: string }[];
  const expectedTriggers = attached.filter((o) => o.type === 'trigger').map((o) => o.name);
  const columns = (db.pragma('table_info(journal_line)') as { name: string }[]).map((c) => c.name);
  const before = db.prepare('SELECT rowid AS rid, id, currency FROM journal_line ORDER BY rowid').all() as {
    rid: number;
    id: string;
    currency: string;
  }[];

  // The new definition, derived from the old one by two edits, each of which must actually fire. A
  // regex that matched nothing would otherwise produce a table that is either misnamed or still
  // defaulted, and the rebuild would go on to "succeed".
  const renamed = table.sql.replace(/^CREATE TABLE (IF NOT EXISTS\s+)?("?)journal_line\2/i, 'CREATE TABLE journal_line_rebuild');
  if (renamed === table.sql) throw new Error(`cannot parse the stored journal_line definition: ${table.sql}`);
  const rebuiltDdl = renamed.replace(/^(\s*currency\s+TEXT\s+NOT\s+NULL)\s+DEFAULT\s+'CHF'/im, '$1');
  if (rebuiltDdl === renamed) {
    throw new Error(`cannot find the currency DEFAULT to remove in the stored journal_line definition: ${table.sql}`);
  }

  const columnList = columns.join(', ');
  db.exec(rebuiltDdl);
  // `rowid` is copied EXPLICITLY. A plain column copy would renumber the rows, and while a scan in
  // rowid order happens to preserve their relative order, `reads.ts` reads an entry's currency and
  // rate off the FIRST row by rowid, which is too load-bearing to leave to a happens-to.
  db.exec(
    `INSERT INTO journal_line_rebuild (rowid, ${columnList}) SELECT rowid, ${columnList} FROM journal_line`,
  );
  // DROP TABLE's implicit delete fires no triggers, so journal_line_no_delete_posted does not stand
  // in the way here. It is the reason the old rows have to be gone before the rename, not deleted.
  db.exec('DROP TABLE journal_line');
  db.exec('ALTER TABLE journal_line_rebuild RENAME TO journal_line');
  // Last, and only now: with these in place the copy above would have aborted on the first posted
  // line. Replayed verbatim from what the table actually carried, so nothing can be forgotten.
  for (const object of attached) db.exec(object.sql);

  // --- The migration checks its own work. A throw here rolls the whole rebuild back. --------------
  const after = db.prepare('SELECT rowid AS rid, id, currency FROM journal_line ORDER BY rowid').all() as {
    rid: number;
    id: string;
    currency: string;
  }[];
  if (after.length !== before.length) {
    throw new Error(`the journal_line rebuild changed the row count (${before.length} to ${after.length})`);
  }
  for (const [i, row] of before.entries()) {
    const got = after[i] ?? { rid: -1, id: '(missing)', currency: '(missing)' };
    if (got.rid !== row.rid || got.id !== row.id || got.currency !== row.currency) {
      throw new Error(
        `the journal_line rebuild altered row ${row.id}: ` +
          `expected rowid ${row.rid} currency ${row.currency}, got rowid ${got.rid} currency ${got.currency}`,
      );
    }
  }
  const survivors = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'")
        .all() as { name: string }[]
    ).map((t) => t.name),
  );
  const lost = expectedTriggers.filter((name) => !survivors.has(name));
  if (lost.length > 0) {
    // The one outcome worth refusing to open over: the ledger would look intact and would have
    // stopped enforcing that posted rows cannot be changed.
    throw new Error(`the journal_line rebuild lost immutability trigger(s): ${lost.join(', ')}`);
  }
  const stillDefaulted = (
    db.pragma('table_info(journal_line)') as { name: string; dflt_value: string | null }[]
  ).find((c) => c.name === 'currency');
  if (stillDefaulted === undefined || stillDefaulted.dflt_value !== null) {
    throw new Error('the journal_line rebuild did not remove the currency default');
  }
  const violations = db.pragma('foreign_key_check') as unknown[];
  if (violations.length > 0) {
    throw new Error(`the journal_line rebuild left ${violations.length} dangling foreign key reference(s)`);
  }
}

/**
 * Generation 5, F11: lift `vat_saldo_rate` into the approval history and RETIRE THE NAME.
 *
 * The table held CURRENT configuration and every reader was entitled to treat a row count as "how
 * many Saldosteuersätze this workspace has". Multi-rate Saldo needs the approval HISTORY, and the
 * previous attempt at this added validity columns while keeping the name. Two queries outside that
 * change went on counting rows as current state, and both produced a silent wrong answer rather than
 * a crash: one refused a lawful export for a workspace that had held exactly one rate its whole
 * life, the other reported no ESTV Ziffer at all on every preview.
 *
 * Dropping the name is therefore the migration's POINT, not its side effect. After this runs, a
 * query still naming `vat_saldo_rate` fails with `no such table` the first time it is exercised.
 *
 * The lifted rows open at '0001-01-01', deliberately. A pre-F11 file records no date for its rates
 * and inventing one would either orphan the periods before it (refusing correction returns the filer
 * still needs) or claim a start date the ESTV never granted. The sentinel says exactly what is
 * known: this approval governed everything up to whatever supersedes it, and nothing more precise
 * was ever recorded. The ESTV ladder check in `computeVatReturn` still refuses a rate that did not
 * exist for the reported period, so the sentinel does not become a licence to file 6.2% on a 2019
 * correction return.
 *
 * `workspace.vat_method` needs no lift at all: `vat_method_era` holds CLOSED historical eras only
 * and the workspace row remains the current method, so an un-migrated workspace already reads
 * correctly as "this method governed all of time", which for a file that never recorded a change is
 * exactly true.
 *
 * Idempotent, and it reads the destination first: a fresh database created from the generation-5
 * schema never had `vat_saldo_rate`, so the whole function is a no-op there.
 */
function liftSaldoRatesIntoGenerations(db: Database): void {
  const legacy = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vat_saldo_rate'")
    .get() as { name: string } | undefined;
  if (legacy === undefined) return;

  const rows = db
    .prepare('SELECT workspace_id, position, rate_bp, form_line FROM vat_saldo_rate ORDER BY workspace_id, position')
    .all() as { workspace_id: string; position: number; rate_bp: number; form_line: string | null }[];

  const workspaces = new Set(rows.map((r) => r.workspace_id));
  const now = new Date().toISOString();
  for (const workspaceId of workspaces) {
    db.prepare(
      `INSERT INTO vat_saldo_generation (workspace_id, valid_from, valid_to, created_at, created_by)
       VALUES (?, '0001-01-01', NULL, ?, NULL)
       ON CONFLICT (workspace_id, valid_from) DO NOTHING`,
    ).run(workspaceId, now);
  }
  for (const r of rows) {
    db.prepare(
      `INSERT INTO vat_saldo_generation_rate (workspace_id, valid_from, position, rate_bp, form_line)
       VALUES (?, '0001-01-01', ?, ?, ?)
       ON CONFLICT (workspace_id, valid_from, position) DO NOTHING`,
    ).run(r.workspace_id, r.position, r.rate_bp, r.form_line);
  }

  // The migration checks its own work before the transaction is allowed to commit. A rate that did
  // not survive the lift is a Saldosteuersatz a filed period was computed with, gone silently.
  //
  // ROW BY ROW, AND ON THE VALUE. This used to be `COUNT(*) < rows.length` over every workspace at
  // `'0001-01-01'`, and a count cannot see the failure it exists to catch. Both inserts above are
  // `ON CONFLICT DO NOTHING`, so a partially-applied earlier run leaves rows that satisfy the count
  // while suppressing the real insert underneath them: a pre-existing row at the same
  // (workspace, position) carrying a DIFFERENT `rate_bp` passed a check that only ever compared
  // totals, and the legacy rate was dropped on the floor with the table. Asserting that each legacy
  // rate is present at its own position with its own value is the invariant the comment claimed.
  const at = db.prepare(
    `SELECT rate_bp FROM vat_saldo_generation_rate
      WHERE workspace_id = ? AND valid_from = '0001-01-01' AND position = ?`,
  );
  const lost = rows.filter((r) => {
    const hit = at.get(r.workspace_id, r.position) as { rate_bp: number } | undefined;
    return hit === undefined || hit.rate_bp !== r.rate_bp;
  });
  if (lost.length > 0) {
    const first = lost[0] as { workspace_id: string; position: number; rate_bp: number };
    throw new Error(
      `the Saldo rate lift lost ${lost.length} of ${rows.length} approved rates, ` +
        `first: workspace ${first.workspace_id} position ${first.position} rate ${first.rate_bp}`,
    );
  }

  db.exec('DROP TABLE vat_saldo_rate');
}

/**
 * Generation 6: disable every stored automation rule whose action the denylist has since denied,
 * with an audit line each (F5-C1, the stored-rule half).
 *
 * WHY A MIGRATION AND NOT ONLY THE FIRE-TIME CHECK. The F5 retrofit grew `NOT_AUTOMATABLE` from 9
 * to 28 verbs, and every one of the additions was a legal, saveable rule action the day before: a
 * workspace can hold an enabled, human-approved rule naming `close_year` or `set_role`, written
 * through the public verb. The fire path now refuses such a rule on every occurrence, but that
 * shape is a rule failing forever at 03:00 with nobody told. Disabling it once, on the first open
 * after the upgrade, turns a permanent background failure into a visible state: the rule sits
 * disabled on the Automations surface, the audit chain says the system disabled it and when, and
 * re-enabling is refused: `update_automation_rule` validates the action on patch, and
 * `enable_automation_rule` checks the STORED action's denylist membership before flipping the flag
 * (the F5-R4 repair; the first version of this sentence claimed that check existed before it did,
 * which is the same false-safety pattern that kept F5-C1 invisible).
 *
 * THE AUDIT LINE GOES THROUGH `appendAuditLog`, never a raw INSERT, because the log is hash-chained
 * (§H-AUDIT) and a raw row would break the chain this product promises an auditor. The actor is
 * `system`: no person asked for this, and attributing it to one would be a lie in the one record
 * that must not carry any.
 *
 * Idempotent: the second run finds `enabled = 0` and selects nothing. Denylist GROWTH after this
 * generation is covered by the fire-time check (the rule fails visibly with
 * `action_not_automatable` in the Verlauf) rather than by minting a new generation per entry, which
 * would turn every denylist edit into a migration.
 */
function disableDeniedAutomationRules(db: Database): void {
  const placeholders = [...NOT_AUTOMATABLE].map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, workspace_id, action_tool FROM automation_rule
        WHERE enabled = 1 AND action_tool IN (${placeholders})
        ORDER BY workspace_id, id`,
    )
    .all(...NOT_AUTOMATABLE) as { id: string; workspace_id: string; action_tool: string }[];

  const now = new Date().toISOString();
  const disable = db.prepare('UPDATE automation_rule SET enabled = 0, updated_at = ? WHERE id = ?');
  for (const row of rows) {
    disable.run(now, row.id);
    appendAuditLog(
      // `appendAuditLog` reads exactly `store.db`; a migration holds the db and nothing else, and
      // importing the real store class here would be a runtime cycle (it imports this file).
      { store: { db } as SqliteStore, workspaceId: row.workspace_id, ids: systemIdGen },
      {
        entityKind: 'automation_rule',
        entityId: row.id,
        action: 'disable',
        actor: 'system',
        at: now,
      },
    );
  }
}

/** The seed accounts A38 added on 2026-09-09: the short-term provision, the MWST rounding income, the direct taxes. */
const A38_SEED_ACCOUNTS = ['2330', '3809', '8900'] as const;

/**
 * Generation 7 (A38): give every workspace the three seed accounts A38 added to the KMU chart.
 *
 * `seedChartOfAccounts` runs once, at `create_workspace`, so a book born before A38 never received
 * 2330, 3809 or 8900 and `tax_provision_preview` read `missingAccounts` on it forever (critic
 * finding). The top-up inserts by number only where no row exists (`INSERT ... WHERE NOT EXISTS`),
 * so a renamed, archived or re-typed account of the same number is left exactly as the book tuned
 * it, and a second run inserts nothing. Scoped to the three numbers on purpose: a seed account a
 * book deleted deliberately is not resurrected by an unrelated upgrade.
 */
function seedA38Accounts(db: Database): void {
  const workspaces = db.prepare('SELECT id FROM workspace ORDER BY created_at, id').all() as { id: string }[];
  for (const ws of workspaces) {
    topUpChartOfAccounts(db, ws.id, systemIdGen, { numbers: A38_SEED_ACCOUNTS });
  }
}

/**
 * Generation 8 (A39, the bank inbox, spec L1): adopt every pre-A39 bank-line decision ONCE into A39's
 * decision and claim rows, then disable the stored rules naming a verb A39 newly denies.
 *
 * Before A39 a bank line was decided in three partial models: an A20 `bank_txn_link` row (a settlement, a
 * batch, a link to an entry) that could never be undone, an A21 queue row (`applied` or `dismissed`) with
 * no link at all, and nothing for a debit. A39 reads ONE model: a line is `open` without a live
 * `bank_line_decision`, else that decision's state, and a booked or matched decision holds its bank legs
 * in `bank_line_claim`. This generation turns every legacy fact into that model, once, in four idempotent
 * statements (each touches only rows not yet adopted):
 *
 *   1. An A21 credit decided before A39 (applied with a payment, or dismissed) whose line has no link at
 *      all gets its link. The line is found through `bank_txn.credit_id`, a DECLARED reference, never
 *      through `reconciliation_match.bank_txn_id`.
 *   2. Every link without a decision gets its decision, from what it names, resolved INSIDE its own
 *      workspace (§H-TENANT). A target that does not resolve there (`legacy_target_unresolved`) or that
 *      is already reversed (`legacy_target_reversed`: a Storno of the entry, a reversed payment, a reversed
 *      item payment of the run) is adopted SUPERSEDED: its line reads open and is decided again, never
 *      trusted on money that is gone.
 *   3. Every adopted live booked or matched decision claims its bank legs, oldest first; a leg another
 *      live decision already holds is skipped (pre-A39 data could link one entry to two lines).
 *   4. An adopted decision that could claim no leg is superseded (`legacy_no_claimable_leg`).
 *
 * The same generation re-runs `disableDeniedAutomationRules`, because A39 added the three inbox verbs and
 * the payment verbs (`record_payment`, `allocate_payment`, `reverse_payment`, ...) to `NOT_AUTOMATABLE`: a
 * stored rule naming one is disabled with an audit line instead of failing at every fire.
 *
 * Nothing of this runs at store open or before a write any more (the lean spec's L1): the store runs it
 * with the version bump in one transaction, and the generation guard keeps an older build off the book.
 */
function adoptPreA39BankDecisions(db: Database): void {
  // A20's "one link per line, ever" index would refuse the supersession history A39 keeps. It is dropped
  // here, in the generation's transaction, and never at store open: the banking DDL an up-to-date book
  // runs at every open must write nothing (the open takes no write lock, the generation guard's F3).
  db.exec('DROP INDEX IF EXISTS bank_txn_link_one_per_txn');
  const now = new Date().toISOString();
  const resolved = "(l.kind = 'ignored' OR je.id IS NOT NULL OR pe.id IS NOT NULL OR b.id IS NOT NULL)";
  const reversedEntry = (e: string): string =>
    `EXISTS (SELECT 1 FROM journal_entry rv WHERE rv.workspace_id = l.workspace_id AND rv.reverses_entry_id = ${e} AND rv.status = 'posted')`;
  const reversed = `(
      (l.kind = 'journal_entry' AND je.id IS NOT NULL AND ${reversedEntry('je.id')})
   OR (l.kind = 'payment' AND pe.id IS NOT NULL AND (p.status = 'reversed' OR ${reversedEntry('pe.id')}))
   OR (l.kind = 'payment_batch' AND b.id IS NOT NULL AND EXISTS (
         SELECT 1 FROM payment_batch_item bi JOIN payment bp ON bp.workspace_id = bi.workspace_id AND bp.id = bi.posted_payment_id
          WHERE bi.workspace_id = l.workspace_id AND bi.batch_id = b.id AND bp.status = 'reversed')))`;
  const live = `(${resolved} AND NOT ${reversed})`;
  db.prepare(
    `INSERT OR IGNORE INTO bank_txn_link (id, workspace_id, bank_txn_id, kind, target_id, created_by, created_at)
     SELECT 'btlk-a39-' || m.id, t.workspace_id, t.id,
            CASE m.status WHEN 'applied' THEN 'payment' ELSE 'ignored' END,
            CASE m.status WHEN 'applied' THEN m.payment_id ELSE 'other' END,
            COALESCE(m.decided_by, m.created_by), COALESCE(m.decided_at, m.created_at)
       FROM reconciliation_match m
       JOIN bank_txn t ON t.workspace_id = m.workspace_id AND t.credit_id = m.id
      WHERE (m.status = 'dismissed' OR (m.status = 'applied' AND m.payment_id IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM bank_txn_link x WHERE x.workspace_id = t.workspace_id AND x.bank_txn_id = t.id)`,
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO bank_line_decision
       (link_id, workspace_id, bank_txn_id, state, target_kind, entry_id, payment_id, journal_line_id,
        ignore_reason, note, remainder_mode, remainder_minor, accept_difference, difference_minor,
        created_by, created_at, superseded_at, superseded_by, supersede_reason)
     SELECT l.id, l.workspace_id, l.bank_txn_id,
            CASE l.kind WHEN 'ignored' THEN 'ignored'
                        WHEN 'journal_entry' THEN (CASE WHEN je.source = 'camt' THEN 'booked' ELSE 'matched' END)
                        ELSE 'booked' END,
            'legacy',
            CASE l.kind WHEN 'journal_entry' THEN je.id WHEN 'payment' THEN pe.id ELSE NULL END,
            p.id,
            NULL,
            CASE WHEN l.kind = 'ignored' THEN 'other' ELSE NULL END,
            CASE WHEN l.kind = 'ignored' AND l.id LIKE 'btlk-a39-%' THEN 'qr_dismissed' ELSE NULL END,
            NULL, NULL, 0, NULL, l.created_by, l.created_at,
            CASE WHEN ${live} THEN NULL ELSE @now END,
            CASE WHEN ${live} THEN NULL ELSE 'system' END,
            CASE WHEN NOT ${resolved} THEN 'legacy_target_unresolved' WHEN ${reversed} THEN 'legacy_target_reversed' ELSE NULL END
       FROM bank_txn_link l
       JOIN bank_txn t ON t.workspace_id = l.workspace_id AND t.id = l.bank_txn_id
       LEFT JOIN journal_entry je ON l.kind = 'journal_entry' AND je.workspace_id = l.workspace_id AND je.id = l.target_id AND je.status = 'posted'
       LEFT JOIN payment p ON l.kind = 'payment' AND p.workspace_id = l.workspace_id AND p.id = l.target_id
       LEFT JOIN journal_entry pe ON pe.workspace_id = l.workspace_id AND pe.id = p.journal_entry_id AND pe.status = 'posted'
       LEFT JOIN payment_batch b ON l.kind = 'payment_batch' AND b.workspace_id = l.workspace_id AND b.id = l.target_id
      WHERE NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.link_id = l.id)
      ORDER BY l.created_at, l.rowid`,
  ).run({ now });
  db.prepare(
    `INSERT OR IGNORE INTO bank_line_claim (link_id, workspace_id, bank_txn_id, journal_line_id, entry_id, amount_minor, released_at)
     SELECT d.link_id, d.workspace_id, d.bank_txn_id, jl.id, jl.entry_id, jl.debit_minor - jl.credit_minor, NULL
       FROM bank_line_decision d
       JOIN bank_txn t ON t.workspace_id = d.workspace_id AND t.id = d.bank_txn_id
       JOIN bank_account ba ON ba.workspace_id = t.workspace_id AND ba.id = t.bank_account_id
       JOIN (SELECT d2.link_id AS link_id, d2.entry_id AS entry_id FROM bank_line_decision d2
              WHERE d2.target_kind = 'legacy' AND d2.entry_id IS NOT NULL
             UNION ALL
             SELECT d3.link_id, p3.journal_entry_id FROM bank_line_decision d3
               JOIN bank_txn_link l3 ON l3.id = d3.link_id AND l3.kind = 'payment_batch'
               JOIN payment_batch_item i3 ON i3.workspace_id = d3.workspace_id AND i3.batch_id = l3.target_id
               JOIN payment p3 ON p3.workspace_id = d3.workspace_id AND p3.id = i3.posted_payment_id
              WHERE d3.target_kind = 'legacy' AND p3.journal_entry_id IS NOT NULL) src ON src.link_id = d.link_id
       JOIN journal_entry e ON e.workspace_id = d.workspace_id AND e.id = src.entry_id AND e.status = 'posted'
       JOIN journal_line jl ON jl.entry_id = e.id AND jl.account_id = ba.ledger_account_id
      WHERE d.target_kind = 'legacy' AND d.superseded_at IS NULL AND d.state IN ('booked', 'matched')
        AND NOT EXISTS (SELECT 1 FROM bank_line_claim c WHERE c.link_id = d.link_id)
      ORDER BY d.created_at, d.link_id, jl.rowid`,
  ).run();
  db.prepare(
    `UPDATE bank_line_decision
        SET superseded_at = @now, superseded_by = 'system', supersede_reason = 'legacy_no_claimable_leg'
      WHERE target_kind = 'legacy' AND superseded_at IS NULL AND state IN ('booked', 'matched')
        AND NOT EXISTS (SELECT 1 FROM bank_line_claim c WHERE c.link_id = bank_line_decision.link_id)`,
  ).run({ now });
  disableDeniedAutomationRules(db);
}

/**
 * The DDL generation 9 adds once every row is frozen: one UNIQUE index per reference column, scoped to
 * the workspace, and one trigger per table that refuses to change or clear a reference once it is set.
 * Exported so a test can name exactly what the generation owns. Not in `SCHEMA_SQL` or
 * `ADDITIVE_INDEXES`, because both run BEFORE the data migrations on an older file, and a UNIQUE index
 * over `msg_id` (a column that predates generation 9 and was never checked for duplicates) or a freeze
 * trigger ahead of the backfill would make the book unopenable or block the backfill itself.
 */
export const FROZEN_REFERENCE_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS payment_batch_msg_id_ref_unique ON payment_batch (workspace_id, msg_id);
CREATE UNIQUE INDEX IF NOT EXISTS payment_batch_pmt_inf_id_ref_unique ON payment_batch (workspace_id, pmt_inf_id);
CREATE UNIQUE INDEX IF NOT EXISTS payment_batch_item_instr_id_ref_unique ON payment_batch_item (workspace_id, instr_id);
CREATE UNIQUE INDEX IF NOT EXISTS payment_batch_item_end_to_end_id_ref_unique ON payment_batch_item (workspace_id, end_to_end_id);
CREATE UNIQUE INDEX IF NOT EXISTS payment_batch_item_seq_ref_unique ON payment_batch_item (workspace_id, batch_id, seq);

CREATE TRIGGER IF NOT EXISTS payment_batch_refs_frozen
BEFORE UPDATE OF msg_id, pmt_inf_id, debtor_name, debtor_iban, generated_at, ctrl_sum_minor, nb_of_txs ON payment_batch
WHEN (OLD.generated_at IS NOT NULL AND NEW.generated_at IS NOT OLD.generated_at)
  OR (OLD.ctrl_sum_minor IS NOT NULL AND NEW.ctrl_sum_minor IS NOT OLD.ctrl_sum_minor)
  OR (OLD.nb_of_txs IS NOT NULL AND NEW.nb_of_txs IS NOT OLD.nb_of_txs)
  OR (OLD.msg_id IS NOT NULL AND NEW.msg_id IS NOT OLD.msg_id)
  OR (OLD.pmt_inf_id IS NOT NULL AND NEW.pmt_inf_id IS NOT OLD.pmt_inf_id)
  OR (OLD.debtor_name IS NOT NULL AND NEW.debtor_name IS NOT OLD.debtor_name)
  OR (OLD.debtor_iban IS NOT NULL AND NEW.debtor_iban IS NOT OLD.debtor_iban)
BEGIN
  SELECT RAISE(ABORT, 'payment_batch_refs_frozen');
END;

CREATE TRIGGER IF NOT EXISTS payment_batch_item_refs_frozen
BEFORE UPDATE OF batch_id, instr_id, end_to_end_id, seq, creditor_name ON payment_batch_item
WHEN NEW.batch_id IS NOT OLD.batch_id
  OR (OLD.instr_id IS NOT NULL AND NEW.instr_id IS NOT OLD.instr_id)
  OR (OLD.end_to_end_id IS NOT NULL AND NEW.end_to_end_id IS NOT OLD.end_to_end_id)
  OR (OLD.seq IS NOT NULL AND NEW.seq IS NOT OLD.seq)
  OR (OLD.creditor_name IS NOT NULL AND NEW.creditor_name IS NOT OLD.creditor_name
      AND NOT (NEW.creditor_name IS NULL AND EXISTS (
        SELECT 1 FROM payment_batch b WHERE b.workspace_id = OLD.workspace_id AND b.id = OLD.batch_id
           AND b.status = 'discarded' AND b.generated_at IS NULL)))
BEGIN
  SELECT RAISE(ABORT, 'payment_batch_item_refs_frozen');
END;
`;

/**
 * The creditor-IBAN half of the item lock (owner R2-5: an erasure may blank it, to '', only on a batch
 * discarded as a draft). A separate trigger, created only where `payment_batch_item.creditor_iban`
 * exists: every real book has it (A18 was born with it), but the M-3 rename fixture derives an "old"
 * schema by renaming EVERY `creditor_iban` in `SCHEMA_SQL`, this column included, and a trigger naming
 * a column the table lacks would make the whole generation fail on that shape.
 */
export const FROZEN_CREDITOR_IBAN_DDL = `
CREATE TRIGGER IF NOT EXISTS payment_batch_item_iban_frozen
BEFORE UPDATE OF creditor_iban ON payment_batch_item
WHEN NEW.creditor_iban IS NOT OLD.creditor_iban
 AND NOT (NEW.creditor_iban = '' AND EXISTS (
   SELECT 1 FROM payment_batch b WHERE b.workspace_id = OLD.workspace_id AND b.id = OLD.batch_id
      AND b.status = 'discarded' AND b.generated_at IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'payment_batch_item_refs_frozen');
END;
`;

/**
 * Generation 9 (A18, 30.09.2026): FREEZE the four pain.001 references on every batch and item written
 * before they were stored, then add the UNIQUE indexes and the freeze triggers over them.
 *
 * Until now `buildPain001Xml` re-derived MsgId/PmtInfId/InstrId/EndToEndId from the row's database id
 * on every render (`compactReference`), and a G04 restore or an `env_copy` re-mints every id, so the
 * same batch regenerated in a restored book carried a NEW MsgId that the bank's duplicate check (SIX
 * IG SPS 2025 §3.8) could not recognise. From this generation on, `createPaymentBatch` stamps the four
 * values at creation and the XML is built only from them.
 *
 * WHAT A ROW IS FROZEN AT is the value its XML already carried, so a batch already sent keeps what the
 * bank saw ("derive, never transform"), with the one exception stated under ONE LIMIT below:
 *  - InstrId, EndToEndId, PmtInfId: `compactReference` of the row's CURRENT id, exactly what the
 *    renderer produced until now.
 *  - MsgId: the stored `msg_id` when it has the compact shape (`isCompactMsgId`). On an untouched book
 *    that IS `compactReference('M', id)`, written at generation. On a book a develop-era restore
 *    produced it is the MsgId of the ORIGINAL id (restore copied the column verbatim while it re-minted
 *    the id), which is precisely the value the bank deduplicates on; the batch's PmtInfId then follows
 *    the same original id (`P` + the same core). A NULL (a draft) or a pre-F2 `PB-<id>` value (over 35
 *    characters for every production id, so never accepted by a bank) takes the id-derived value.
 *
 * TWO LIMITS, and neither can be repaired, because the value the bank saw is gone from the book.
 *
 * (C3, critic r1) On a book a develop-era restore produced, the
 * ORIGINAL item ids no longer exist anywhere, so InstrId/EndToEndId are frozen from the RE-MINTED item
 * ids. They are then NOT the values the bank and the creditors saw for that run. MsgId is kept (and
 * PmtInfId follows it), so the bank's duplicate check still catches a re-upload and nothing is paid
 * twice; but a camt.053 line of such a run that names only an item's EndToEndId will not match its item,
 * and those lines are booked by hand (the run total still matches on the PmtInfId). Every book that
 * was never restored before generation 9 is frozen exactly.
 *
 * (R3-3, critic r3) The debtor IBAN is frozen from the account's CURRENT IBAN. Before generation 9
 * `update_bank_account` allowed an IBAN change on an account with payment batches (when it had no
 * opening balance), so on a book whose account IBAN changed AFTER a file was sent, the snapshot is an
 * IBAN that file never carried, and a regenerated file differs from the sent one in DbtrAcct/DbtrAgt.
 * MsgId and every other reference are frozen as sent, so the bank's duplicate check still holds at the
 * bank that received it; a re-upload at a DIFFERENT bank is what the frozen IBAN prevents from here on.
 *
 * UNIQUE PER WORKSPACE, AND KEPT VALUES WIN. Rows that keep a stored MsgId are frozen first, so a
 * derived value can never push a transmitted MsgId aside; any collision (only reachable through
 * non-uuid test ids or a restored copy of a batch) is disambiguated by `mintFrozenReference`, which is
 * the same rule `createPaymentBatch` uses and is what makes the UNIQUE indexes below safe to create.
 *
 * THE ONE ADMITTED CHANGE (owner decision, 01.10.2026, critic r2 R2-5): the item trigger also locks the
 * creditor snapshot (name and IBAN), except that a C00 erasure may CLEAR it (name to NULL, IBAN to '')
 * on an item of a batch discarded as a draft (`discarded` with no `generated_at`, so no file ever existed).
 * Any other change, and any clearing on a batch that produced a file, is refused. The exception is
 * judged on the batch the item BELONGS to (`OLD.batch_id`), and an item never changes batch (critic r3
 * R3-1): otherwise one statement could move a sent item into a discarded draft and clear it.
 *
 * THE DEBTOR IBAN is frozen with them (critic r2 R2-1): `payment_batch.debtor_iban` (and so the DbtrAgt
 * clearing number derived from it), read from the debtor bank account row as the renderer did.
 *
 * THE DEBTOR NAME is frozen with them (critic r1 C2): `payment_batch.debtor_name`, the InitgPty/Dbtr
 * name, read by the renderer's rule. A restore under another workspace name changed it before.
 *
 * THE CREDITOR NAME is frozen with them (owner decision D148): `payment_batch_item.creditor_name`, the
 * Cdtr/Nm, snapshotted like `creditor_iban` and read by the renderer's rule (merge tombstone followed).
 * A vendor rename, or a C00 erasure of the vendor, changed the bytes of a sent file before.
 *
 * THE ITEM ORDER is frozen with them (critic r1 C2): `payment_batch_item.seq`, each item's position in
 * its batch, is filled from the rowid order the renderer used until now. Row order is not something a
 * G04 backup and restore preserve, so a batch rendered by rowid came back from a restore with its
 * CdtTrfTxInf elements in another order: the same references, a different file and payload hash.
 *
 * IDEMPOTENT: only rows with a missing reference are touched, and a row is filled in one statement, so
 * a second run finds nothing to do; the DDL is `IF NOT EXISTS`. It runs inside the generation's
 * transaction like every step here, so a crash leaves generation 8 and the rows as they were.
 */
function freezePain001References(db: Database): void {
  // Pass G (critic r3 R3-2): stamp `generated_at` on every batch that produced a file. Today that is
  // proven by the status (generated or paid) or, for a discarded batch, by the control sum generation
  // wrote in the same statement as the flip. The time is the batch's earliest recorded `update` in the
  // audit log (the generation's own row, since generation is the first update a batch can have), else
  // its creation time; the stamp's job is the FACT that a file existed, the time is best effort.
  db.prepare(
    `UPDATE payment_batch
        SET generated_at = COALESCE(
              (SELECT MIN(l.at) FROM audit_log l
                WHERE l.workspace_id = payment_batch.workspace_id AND l.entity_kind = 'payment_batch'
                  AND l.entity_id = payment_batch.id AND l.action = 'update'),
              payment_batch.cre_dt_tm)
      WHERE generated_at IS NULL
        AND (status IN ('generated', 'paid') OR (status = 'discarded' AND ctrl_sum_minor IS NOT NULL))`,
  ).run();

  // Pass 0: a stored msg_id that is not a compact MsgId was never carried by a file the bank accepted;
  // clear it on the unfrozen rows so the remaining non-NULL values are exactly the ones to keep.
  const unfrozen = db
    .prepare('SELECT id, workspace_id, msg_id FROM payment_batch WHERE pmt_inf_id IS NULL')
    .all() as { id: string; workspace_id: string; msg_id: string | null }[];
  const clearMsg = db.prepare('UPDATE payment_batch SET msg_id = NULL WHERE workspace_id = ? AND id = ?');
  for (const row of unfrozen) if (row.msg_id !== null && !isCompactMsgId(row.msg_id)) clearMsg.run(row.workspace_id, row.id);

  // Pass 1: every unfrozen batch, rows that keep a stored MsgId first, then by insertion order.
  const batches = db
    .prepare('SELECT id, workspace_id, msg_id FROM payment_batch WHERE pmt_inf_id IS NULL ORDER BY (msg_id IS NULL), rowid')
    .all() as { id: string; workspace_id: string; msg_id: string | null }[];
  const setBatch = db.prepare('UPDATE payment_batch SET msg_id = ?, pmt_inf_id = ? WHERE workspace_id = ? AND id = ?');
  for (const b of batches) {
    const kept = isCompactMsgId(b.msg_id) ? b.msg_id : null;
    const msgId = mintFrozenReference(
      kept ?? compactReference('M', b.id),
      referenceTakenIn(db, b.workspace_id, { table: 'payment_batch', column: 'msg_id' }, b.id),
    );
    const pmtInfId = mintFrozenReference(
      kept !== null ? `P${kept.slice(1)}` : compactReference('P', b.id),
      referenceTakenIn(db, b.workspace_id, { table: 'payment_batch', column: 'pmt_inf_id' }, b.id),
    );
    setBatch.run(msgId, pmtInfId, b.workspace_id, b.id);
  }

  // Pass 2: every unfrozen item, by insertion order.
  const items = db
    .prepare('SELECT id, workspace_id FROM payment_batch_item WHERE instr_id IS NULL OR end_to_end_id IS NULL ORDER BY rowid')
    .all() as { id: string; workspace_id: string }[];
  const setItem = db.prepare('UPDATE payment_batch_item SET instr_id = ?, end_to_end_id = ? WHERE workspace_id = ? AND id = ?');
  for (const it of items) {
    const instrId = mintFrozenReference(
      compactReference('I', it.id),
      referenceTakenIn(db, it.workspace_id, { table: 'payment_batch_item', column: 'instr_id' }, it.id),
    );
    const endToEndId = mintFrozenReference(
      compactReference('E', it.id),
      referenceTakenIn(db, it.workspace_id, { table: 'payment_batch_item', column: 'end_to_end_id' }, it.id),
    );
    setItem.run(instrId, endToEndId, it.workspace_id, it.id);
  }

  // Pass 3a (critic r1 C2): the debtor name, by the renderer's own rule until now (`debtorNameOf` in
  // pain001.ts: the profile's creditor name, else the workspace name).
  db.prepare(
    `UPDATE payment_batch
        SET debtor_name = (SELECT COALESCE(w.creditor_name, w.name, 'TILL') FROM workspace w WHERE w.id = payment_batch.workspace_id)
      WHERE debtor_name IS NULL`,
  ).run();
  // Critic r2 R2-1: the debtor IBAN, from the debtor bank account row the renderer read until now.
  db.prepare(
    `UPDATE payment_batch
        SET debtor_iban = (SELECT a.iban FROM bank_account a
                            WHERE a.workspace_id = payment_batch.workspace_id AND a.id = payment_batch.bank_account_id)
      WHERE debtor_iban IS NULL`,
  ).run();

  // Pass 3c (D148): every item's creditor name, by the renderer's own rule until now (`resolveContactRef`
  // in sales/contact.ts): the vendor contact with a merge tombstone followed to its survivor (a bounded
  // walk, a seen-set against a hand-edited cycle), its name, else the vendor id itself.
  //
  // A vendor with no resolvable contact: the renderer then printed the vendor's database id. For a batch
  // already GENERATED (or paid, or discarded after generation) that id IS what the file carried, and the
  // bank holds that file under its MsgId, so the snapshot keeps it: byte-identity with what was sent
  // outranks tidiness (and G04 lists the column as a natural key, so a restore never rewrites it). For a
  // DRAFT nothing was ever sent, so no id is written: the name stays NULL and generation refuses
  // `creditor_name_missing`, which is what creating that batch today would answer.
  const unnamed = db
    .prepare(
      `SELECT i.id AS id, i.workspace_id AS workspace_id, i.vendor_id AS vendor_id, b.status AS status,
              b.generated_at AS generated_at
         FROM payment_batch_item i JOIN payment_batch b ON b.workspace_id = i.workspace_id AND b.id = i.batch_id
        WHERE i.creditor_name IS NULL`,
    )
    .all() as { id: string; workspace_id: string; vendor_id: string; status: string; generated_at: string | null }[];
  const contactOf = db.prepare('SELECT id, name, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?');
  const setName = db.prepare('UPDATE payment_batch_item SET creditor_name = ? WHERE workspace_id = ? AND id = ?');
  for (const it of unnamed) {
    type ContactLink = { id: string; name: string | null; merged_into_id: string | null };
    let row = contactOf.get(it.workspace_id, it.vendor_id) as ContactLink | undefined;
    const seen = new Set<string>(row === undefined ? [] : [row.id]);
    while (row !== undefined && row.merged_into_id !== null) {
      const next = contactOf.get(it.workspace_id, row.merged_into_id) as ContactLink | undefined;
      if (next === undefined || seen.has(next.id)) break;
      seen.add(next.id);
      row = next;
    }
    // With a file: exactly what the renderer printed (`name ?? vendor_id`, a blank name included).
    // Without one: only a name the creation rule accepts (`isBlankName`, critic r2 R2-2), else NULL.
    const name = batchHadFile(it.generated_at)
      ? (row?.name ?? it.vendor_id)
      : isBlankName(row?.name) ? null : (row?.name as string);
    if (name !== null) setName.run(name, it.workspace_id, it.id);
  }

  // Pass 3b (critic r1 C2): every item's position in its batch, frozen at the order the renderer used
  // until now (rowid within the batch), continuing after any position the batch already holds.
  const unplaced = db
    .prepare('SELECT id, workspace_id, batch_id FROM payment_batch_item WHERE seq IS NULL ORDER BY workspace_id, batch_id, rowid')
    .all() as { id: string; workspace_id: string; batch_id: string }[];
  const lastSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ?');
  const setSeq = db.prepare('UPDATE payment_batch_item SET seq = ? WHERE workspace_id = ? AND id = ?');
  for (const it of unplaced) {
    const next = (lastSeq.get(it.workspace_id, it.batch_id) as { n: number }).n + 1;
    setSeq.run(next, it.workspace_id, it.id);
  }

  db.exec(FROZEN_REFERENCE_DDL);
  if (hasColumn(db, 'payment_batch_item', 'creditor_iban')) db.exec(FROZEN_CREDITOR_IBAN_DDL);
}

/**
 * Generation 10 (D163, owner pick 04.10.2026: workspace default terms): make
 * `contact.payment_terms_days` NULLABLE and turn every stored 0 into NULL, once.
 *
 * Until now the column was `NOT NULL DEFAULT 0` and `createContact` wrote 0 whenever no terms were
 * given, so 0 meant two things: "this contact has no terms of its own" (almost every row) and "this
 * contact pays immediately" (a deliberate choice). D163 separates them: NULL is "none of its own, the
 * workspace default applies", 0 is "due immediately" (`core/setup/paymentTerms.ts`). The stored rows
 * cannot say which of the two a 0 was, and the overwhelming majority were the create default, so every
 * 0 becomes NULL. A contact somebody deliberately set to 0 therefore takes the workspace default after
 * this runs; while no workspace default is set that is the same date (the document date), and setting
 * the contact's terms to 0 again restores "due immediately" for good.
 *
 * ## Why add, copy, drop, rename rather than a table rebuild
 *
 * SQLite has no `ALTER COLUMN`, so a NOT NULL cannot be lifted in place. The full rebuild generation 4
 * performs on `journal_line` is not needed here: `contact` carries no trigger and no index over this
 * column, and nothing references the column itself (other tables reference `contact(id)`, which this
 * leaves untouched). So the column is REPLACED: a nullable twin is added, the values are derived into
 * it, the old column is dropped and the twin takes its name. The rows, their rowids and every foreign
 * key into `contact` stay exactly where they are; only the column's position in `SELECT *` moves to
 * the end, and every reader maps it by name.
 *
 * Self-detecting like every step in this file: a column that is already nullable (a fresh database
 * built from the current `SCHEMA_SQL`) is the new shape, and the function does nothing. All four
 * statements commit with the version bump in the store's one migration transaction, and the function
 * checks its own output before returning, so a throw leaves the old generation and the old column.
 */
/**
 * Generation 12 (D170): a disposal can be taken back by `asset_transaction_reverse`, and a partial unique
 * index cannot see the correcting row, so `asset_transaction_one_disposal` would refuse every later, real
 * disposal of that asset. Drop it here; the schema pass (`transactionSchema.ts`) drops it too on every
 * open and creates `asset_transaction_one_live_disposal`, the trigger that counts live disposals only.
 * Idempotent, and a no-op on a file without the table.
 */
function liveDisposalGuard(db: Database): void {
  db.exec('DROP INDEX IF EXISTS asset_transaction_one_disposal');
}

function nullableContactPaymentTerms(db: Database): void {
  const column = (db.pragma('table_info(contact)') as { name: string; notnull: number }[]).find(
    (c) => c.name === 'payment_terms_days',
  );
  // No contact table column at all is not a TILL ledger this build wrote; nullable is the new shape.
  if (column === undefined || column.notnull === 0) return;

  const before = db.prepare('SELECT id, payment_terms_days AS days FROM contact ORDER BY rowid').all() as {
    id: string;
    days: number;
  }[];

  const twin = 'payment_terms_days_d163';
  if (!hasColumn(db, 'contact', twin)) db.exec(`ALTER TABLE contact ADD COLUMN ${twin} INTEGER`);
  db.exec(`UPDATE contact SET ${twin} = NULLIF(payment_terms_days, 0)`);
  db.exec('ALTER TABLE contact DROP COLUMN payment_terms_days');
  db.exec(`ALTER TABLE contact RENAME COLUMN ${twin} TO payment_terms_days`);

  // --- The migration checks its own work. A throw here rolls the whole step back. -----------------
  const after = (db.pragma('table_info(contact)') as { name: string; notnull: number }[]).find(
    (c) => c.name === 'payment_terms_days',
  );
  if (after === undefined || after.notnull !== 0) {
    throw new Error('the contact.payment_terms_days migration did not leave a nullable column');
  }
  const rows = db.prepare('SELECT id, payment_terms_days AS days FROM contact ORDER BY rowid').all() as {
    id: string;
    days: number | null;
  }[];
  if (rows.length !== before.length) {
    throw new Error(`the contact.payment_terms_days migration changed the row count (${before.length} to ${rows.length})`);
  }
  for (const [i, row] of before.entries()) {
    const got = rows[i];
    const expected = row.days === 0 ? null : row.days;
    if (got === undefined || got.id !== row.id || got.days !== expected) {
      throw new Error(
        `the contact.payment_terms_days migration altered contact ${row.id}: expected ${String(expected)}, got ${String(got?.days)}`,
      );
    }
  }
}

/** The input codes D167 added to `DEFAULT_TAX_CODES` (A39 §13.3), the ones generation 11 tops up. */
export const D167_INPUT_CODES: readonly string[] = ['VST-M26', 'VST-M38', 'VST-I26', 'VST-I38'];

/**
 * Generation 11 (D167, 14.10.2026, A39 §13.3): give every workspace that already holds tax codes the four
 * reduced-rate input codes `VST-M26` and `VST-M38` (Ziffer 400) and `VST-I26` and `VST-I38` (Ziffer 405,
 * D167-4), exactly as `seedTaxCodes` writes them from `DEFAULT_TAX_CODES`.
 *
 * A workspace with NO codes is left alone: it has not enabled MWST, and `configureVat` seeds the full
 * default set (these two included) when it does. A workspace that already has a code of either name keeps
 * its own row untouched (`INSERT OR IGNORE` on `UNIQUE (workspace_id, code)`), so a replay, or a book a
 * person already gave the code, changes nothing. Row-level only, no DDL.
 */
function seedD167InputCodes(db: Database): void {
  const codes = DEFAULT_TAX_CODES.filter((c) => D167_INPUT_CODES.includes(c.code));
  if (codes.length !== D167_INPUT_CODES.length) throw new Error('generation 11: DEFAULT_TAX_CODES lacks a D167 input code');
  const workspaces = db
    .prepare('SELECT DISTINCT workspace_id AS id FROM tax_code ORDER BY workspace_id')
    .all() as { id: string }[];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  for (const ws of workspaces) {
    for (const c of codes) insert.run(systemIdGen.next('tax'), ws.id, c.code, c.kind, c.rateBp, c.formLine, c.label);
  }
}

/** The code generation 20 tops up (D232 S3a, A11 US-A11.12). */
export const AUSLAND_CODE = 'AUSLAND0';

/**
 * Generation 20 (D232 S3a, 23.11.2026, A11 US-A11.12): give every workspace that already holds tax codes the
 * zero-rated `AUSLAND0` (Ziffer 221, a supply whose place is abroad), exactly as `seedTaxCodes` writes it from
 * `DEFAULT_TAX_CODES`. The generation 11 shape: a workspace with NO codes is left to `configureVat`, which
 * seeds the full default set; a workspace that already named a code `AUSLAND0` keeps its own row
 * (`INSERT OR IGNORE` on `UNIQUE (workspace_id, code)`); a replay writes nothing. Row-level only, no DDL.
 */
function seedAuslandCode(db: Database): void {
  const code = DEFAULT_TAX_CODES.find((c) => c.code === AUSLAND_CODE);
  if (code === undefined) throw new Error('generation 20: DEFAULT_TAX_CODES lacks AUSLAND0');
  const workspaces = db
    .prepare('SELECT DISTINCT workspace_id AS id FROM tax_code ORDER BY workspace_id')
    .all() as { id: string }[];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  for (const ws of workspaces) insert.run(systemIdGen.next('tax'), ws.id, code.code, code.kind, code.rateBp, code.formLine, code.label);
}

/**
 * Generation 13 (D172, 15.10.2026): the workspace settings registry's two tables. The schema pass already
 * creates them on every open (`SETTINGS_SCHEMA_SQL`, IF NOT EXISTS); this step runs the same DDL so the
 * generation's own step is self-sufficient, and then checks its work: both tables present. No row is read or written: a book that never touched a
 * setting holds nothing here, and every setting reads its registry default. Idempotent.
 */
function workspaceSettingsTables(db: Database): void {
  db.exec(SETTINGS_SCHEMA_SQL);
  // One-table probes (the table-enumeration chokepoint admits exactly this shape).
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const needed of ['workspace_setting', 'workspace_setting_change']) {
    if (probe.get(needed) === undefined) throw new Error(`generation 13: ${needed} is missing after the settings DDL`);
  }
}

/** D173 (owner Q12): the column the generation-14 step adds, exported for the migration test set. */
export const D173_RUN_KIND_DDL =
  "ALTER TABLE wage_journal_posts ADD COLUMN run_kind TEXT NOT NULL DEFAULT 'regular' CHECK (run_kind IN ('regular','bonus','thirteenth','correction'))";

/**
 * Generation 14 (D173, owner Q12, 15.10.2026): `wage_journal_posts.run_kind`. Every existing posting
 * reads 'regular' through the column default, which is exactly how the month guard counted it before.
 * The schema pass ran first, but `CREATE TABLE IF NOT EXISTS` does not add a column to an existing
 * table, so the ALTER is this step's job; a book that already has the column (born on this build) is
 * left as it is.
 */
function wageRunKind(db: Database): void {
  // One-table probe (the table-enumeration chokepoint admits exactly this shape).
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
  if (probe.get('wage_journal_posts') === undefined) throw new Error('generation 14: wage_journal_posts is missing');
  if (!hasColumn(db, 'wage_journal_posts', 'run_kind')) db.exec(D173_RUN_KIND_DDL);
  if (!hasColumn(db, 'wage_journal_posts', 'run_kind')) throw new Error('generation 14: run_kind is missing after the ALTER');
}

/**
 * Generation 35 (G22 §11.2, 22.12.2026): a checklist can be started over, so the unique index over EVERY run of a period
 * goes; the partial one over the live runs rides the checklists DDL and is checked here through the table's own pragma.
 * DDL only, no row is read or rewritten. Idempotent.
 */
function liveChecklistRunIndex(db: Database): void {
  db.exec('DROP INDEX IF EXISTS checklist_run_one_per_period');
  const indexes = new Set((db.pragma('index_list(checklist_run)') as { name: string }[]).map((i) => i.name));
  if (!indexes.has('checklist_run_one_live_per_period')) throw new Error('generation 35: the index checklist_run_one_live_per_period is missing');
}

/**
 * Generation 36 (G22 §11.6, 22.12.2026): a day whose revaluation was reversed can be revalued again, so the table
 * constraint UNIQUE (workspace_id, period_end) goes. SQLite drops a table constraint only by a rebuild: every row is
 * copied with its rowid and compared with the original, and nothing in it is rewritten. Idempotent: a table without the
 * constraint is left alone. Nothing references this table, so no foreign key looks at the swap.
 */
function standingRevaluationIndex(db: Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fx_revaluation'").get() as { sql: string } | undefined;
  if (table === undefined) throw new Error('generation 36: the table fx_revaluation is missing');
  const unique = /,\s*UNIQUE\s*\(\s*workspace_id\s*,\s*period_end\s*\)/i;
  if (unique.test(table.sql)) {
    const ddl = table.sql.replace(unique, '').replace(/^CREATE TABLE (IF NOT EXISTS\s+)?("?)fx_revaluation\2/i, 'CREATE TABLE fx_revaluation_rebuild');
    if (!ddl.startsWith('CREATE TABLE fx_revaluation_rebuild')) throw new Error(`generation 36: cannot parse the stored fx_revaluation definition: ${table.sql}`);
    const columns = (db.pragma('table_info(fx_revaluation)') as { name: string }[]).map((c) => c.name).join(', ');
    const rows = (): string => JSON.stringify(db.prepare(`SELECT rowid, ${columns} FROM fx_revaluation ORDER BY rowid`).all());
    const attached = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'fx_revaluation' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all() as { sql: string }[];
    const before = rows();
    db.exec(ddl);
    db.exec(`INSERT INTO fx_revaluation_rebuild (rowid, ${columns}) SELECT rowid, ${columns} FROM fx_revaluation`);
    db.exec('DROP TABLE fx_revaluation');
    db.exec('ALTER TABLE fx_revaluation_rebuild RENAME TO fx_revaluation');
    for (const object of attached) db.exec(object.sql);
    if (rows() !== before) throw new Error('generation 36: the fx_revaluation rebuild changed a row');
  }
  const indexes = new Set((db.pragma('index_list(fx_revaluation)') as { name: string }[]).map((i) => i.name));
  // The shape pass writes today's index (generation 42 renamed it), before any data step runs.
  if (!indexes.has('fx_revaluation_one_unreversed')) throw new Error('generation 36: the index fx_revaluation_one_unreversed is missing');
}

/**
 * Generation 42 (D330, A22 §4a.4, 23.12.2026): a revaluation run stands until `reversed_at` is set, because a run of a
 * residual only never gets a `storno_entry_id`. The shape pass has written the index over that column; the one of
 * generation 36 goes, since it would refuse a second run after such a reversal. DDL only, no row is read or rewritten.
 * Idempotent.
 */
function unreversedRevaluationIndex(db: Database): void {
  db.exec('DROP INDEX IF EXISTS fx_revaluation_one_standing');
  const indexes = new Set((db.pragma('index_list(fx_revaluation)') as { name: string }[]).map((i) => i.name));
  if (!indexes.has('fx_revaluation_one_unreversed')) throw new Error('generation 42: the index fx_revaluation_one_unreversed is missing');
  if (!hasColumn(db, 'fx_revaluation', 'residual_entry_id')) throw new Error('generation 42: fx_revaluation.residual_entry_id is missing');
}

/**
 * Generation 60 (Q04 L5 slice A): every person gets their first employment entry, the two dates their record holds. The day
 * they were entered is not known, and neither is any change before this build (paper 5 §4). Only persons without an entry.
 */
function openingEmployments(db: Database): void {
  db.prepare(
    `INSERT INTO employee_employment_entry (id, workspace_id, employee_id, seq, starts_on, ends_on, entered_at)
     SELECT 'empl_' || lower(hex(randomblob(12))), e.workspace_id, e.id, 1, e.starts_on, e.ends_on, ?
       FROM employee e
      WHERE NOT EXISTS (SELECT 1 FROM employee_employment_entry x WHERE x.workspace_id = e.workspace_id AND x.employee_id = e.id)`,
  ).run(new Date().toISOString());
}

/** Generation 71 (E02 US-E02.16): the share each record holds, since the beginning. Who has a row already is left alone. */
function openingJobShares(db: Database): void {
  db.prepare(
    `INSERT INTO employee_job_share (id, workspace_id, employee_id, seq, valid_from, pct, entered_at)
     SELECT 'empj_' || lower(hex(randomblob(12))), e.workspace_id, e.id, 1, NULL, e.employment_pct, ?
       FROM employee e
      WHERE NOT EXISTS (SELECT 1 FROM employee_job_share x WHERE x.workspace_id = e.workspace_id AND x.employee_id = e.id)`,
  ).run(new Date().toISOString());
}

/**
 * Generation 46 (A07 US-A07.18, 24.12.2026): the shape pass has written the two VAT tables and the view over months, quarters,
 * halves and years. A view cannot be altered in place, so the one that knew quarters and halves only has another name and goes
 * here. DDL only, no row is read or rewritten. Idempotent.
 */
function filingPeriodView(db: Database): void {
  db.exec('DROP VIEW IF EXISTS vat_period_record');
  // Each of the three is named once: SQLite refuses the statement when the shape pass did not write it.
  for (const read of ['SELECT id FROM vat_box_entry LIMIT 0', 'SELECT id FROM vat_filing_rhythm LIMIT 0', 'SELECT id FROM vat_filing_period_record LIMIT 0']) db.prepare(read).get();
}

/**
 * Generation 39 (N04, 23.12.2026): a bank line refused because its month was closed is looked at again once the month is
 * open, so the unique index over EVERY autopilot row of a grant and line goes. The two partial ones (one decision, one
 * lock note) ride the autopilot's DDL and are checked here. DDL only, no row is read or rewritten. Idempotent.
 */
function autobookLockNotes(db: Database): void {
  db.exec('DROP INDEX IF EXISTS autobook_run_once_per_grant_line');
  const indexes = new Set((db.pragma('index_list(autobook_run)') as { name: string }[]).map((i) => i.name));
  for (const needed of ['autobook_run_decided_once', 'autobook_run_lock_noted_once']) {
    if (!indexes.has(needed)) throw new Error(`generation 39: the index ${needed} is missing`);
  }
}

/**
 * Generation 15 (D175, 15.10.2026): Buchungsregeln. DDL only, no row is read or rewritten. The four recipe
 * columns on `bank_standard` and the widened one-live index `bank_standard_one_live_rule` are created by the
 * shape pass before any data step (ADDITIVE_COLUMNS, ADDITIVE_INDEXES); this step retires D167's narrower
 * index, which would refuse a counterparty's second live rule (one with a match text beside the text-less
 * one), and then checks its work: the four columns and the new index present, the old index gone.
 * Idempotent.
 */
function bankRuleRecipes(db: Database): void {
  db.exec('DROP INDEX IF EXISTS bank_standard_one_live');
  const columns = new Set((db.pragma('table_info(bank_standard)') as { name: string }[]).map((c) => c.name));
  for (const needed of ['label', 'match_text', 'legs_json', 'via_account_id']) {
    if (!columns.has(needed)) throw new Error(`generation 15: bank_standard.${needed} is missing after the shape pass`);
  }
  // The table's own index list (a PRAGMA, not a catalogue enumeration: the table chokepoint's rule).
  const indexes = new Set((db.pragma('index_list(bank_standard)') as { name: string }[]).map((i) => i.name));
  if (!indexes.has('bank_standard_one_live_rule')) throw new Error('generation 15: the index bank_standard_one_live_rule is missing');
  if (indexes.has('bank_standard_one_live')) throw new Error('generation 15: the D167 index bank_standard_one_live is still present');
  // Critic D175-C5: the decision row names the rule a line was booked by.
  const decision = new Set((db.pragma('table_info(bank_line_decision)') as { name: string }[]).map((c) => c.name));
  if (!decision.has('rule_id')) throw new Error('generation 15: bank_line_decision.rule_id is missing after the shape pass');
}

/**
 * Generation 16 (D176, 15.10.2026): manual Vorlagen, the "Nicht buchen" outcome and the follow-up. DDL only,
 * no row is read or rewritten: the five columns on `bank_standard` arrive through the shape pass
 * (ADDITIVE_COLUMNS) with defaults that read every existing row as the bank rule with legs it was, and the
 * trigger `bank_standard_outcome_frozen` rides the banking DDL. A manual Vorlage is keyed
 * `vorlage:<folded label>`, so "one live Vorlage per label" is the generation-15 one-live index; this step
 * checks its work through the table's own pragmas (never a catalogue enumeration): the five columns
 * present, and the one-live index present, because the Vorlage keying relies on it. Idempotent.
 */
function bankVorlagen(db: Database): void {
  const columns = new Set((db.pragma('table_info(bank_standard)') as { name: string }[]).map((c) => c.name));
  for (const needed of ['scope', 'outcome', 'ignore_reason', 'ignore_note', 'follow_up_standard_id']) {
    if (!columns.has(needed)) throw new Error(`generation 16: bank_standard.${needed} is missing after the shape pass`);
  }
  const indexes = new Set((db.pragma('index_list(bank_standard)') as { name: string }[]).map((i) => i.name));
  if (!indexes.has('bank_standard_one_live_rule')) throw new Error('generation 16: the index bank_standard_one_live_rule is missing');
}

/**
 * Generation 17 (D178 point 2, the Belegnummer, A02 §4b.4): number every posted entry of every workspace
 * that has no number yet, through the SAME catch-up the posting chokepoint runs
 * (`numberUnnumberedEntries`, `core/ledger/entryNumber.ts`), under the settings in force in that workspace
 * (an override row if one exists, else the registry default `continue_migrated`, which adopts a migrated
 * entry's plain-integer ref and numbers every other entry after the highest, in (date, created_at, rowid)
 * order).
 *
 * Why a generation and not a lazy start at the first post: the numbers are there the moment the upgraded
 * book opens, and an older build is refused the book (it would post entries without a number and without
 * the catch-up marker). Idempotent: an entry that has a number is never numbered again, so a second run, or
 * a run after a crash (the whole step commits with the version bump), writes nothing. The tables ride the
 * schema pass; the step re-creates them (IF NOT EXISTS) and checks they are there first.
 */
function belegnummerBackfill(db: Database): void {
  db.exec(ENTRY_NUMBER_SCHEMA_SQL);
  // One-table probes (the table-enumeration chokepoint admits exactly this shape).
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const needed of ['journal_entry_number', 'journal_numbering_pending', 'journal_number_withheld']) {
    if (probe.get(needed) === undefined) throw new Error(`generation 17: ${needed} is missing after the numbering DDL`);
  }
  const at = new Date().toISOString();
  const workspaces = db.prepare('SELECT id FROM workspace ORDER BY id').all() as { id: string }[];
  for (const ws of workspaces) {
    const scope = { db, workspaceId: ws.id, at, ids: systemIdGen };
    // Rule a (A02 §4b.3) holds inside the catch-up: a book holding only migration postings (imports and the
    // reversals correcting them) keeps them waiting for its first native booking.
    numberUnnumberedEntries(scope, numberingConfigOf(scope));
  }
}

/**
 * Generation 18 (D178 point 19, the E2 re-cut, A20 §11.4). The tables, the append-only and chokepoint
 * triggers and the movement-key index arrive with the base schema (IF NOT EXISTS) and `coverage` with the
 * shape pass; this step checks they did, and backfills the one stored fact coverage reads that history may
 * lack: a statement's PERIOD. A camt without `FrToDt` stored no `from_date`/`to_date`; its period is its
 * lines' first and last date (booking, else value). The movement key needs no backfill: it is an expression
 * over each line's own columns (booking date, else value date; direction; amount; currency), indexed, so
 * every stored line already has it. No line, answer or decision is rewritten.
 */
function possibleDuplicateCoverage(db: Database): void {
  // One-table (one-trigger) probes: the table-enumeration chokepoint admits exactly this shape.
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
  for (const needed of ['bank_txn_possible_duplicate', 'bank_txn_duplicate_candidate', 'bank_txn_duplicate_decision']) {
    if (probe.get(needed) === undefined) throw new Error(`generation 18: the table ${needed} is missing after the base schema`);
  }
  const triggerProbe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?");
  for (const needed of ['bank_line_decision_duplicate_pending', 'bank_txn_duplicate_decision_no_update', 'bank_txn_duplicate_decision_no_delete']) {
    if (triggerProbe.get(needed) === undefined) throw new Error(`generation 18: the trigger ${needed} is missing after the base schema`);
  }
  const columns = new Set((db.pragma('table_info(bank_statement)') as { name: string }[]).map((c) => c.name));
  if (!columns.has('coverage')) throw new Error('generation 18: bank_statement.coverage is missing after the shape pass');
  db.exec(`
    UPDATE bank_statement
       SET from_date = (SELECT MIN(COALESCE(t.booking_date, t.value_date)) FROM bank_txn t WHERE t.workspace_id = bank_statement.workspace_id AND t.statement_id = bank_statement.id)
     WHERE from_date IS NULL;
    UPDATE bank_statement
       SET to_date = (SELECT MAX(COALESCE(t.booking_date, t.value_date)) FROM bank_txn t WHERE t.workspace_id = bank_statement.workspace_id AND t.statement_id = bank_statement.id)
     WHERE to_date IS NULL;
  `);
}

/**
 * Generation 19, A41.3 re-cut v2 (D184, I-G): the receipts a PERSON already filed on an OPEN bank line become
 * that line's `person` assignment, once.
 *
 * A filing row qualifies when it is the head document of a capture under review that states an amount, filed
 * on a bank line with no live decision, AND its filer is provably a person: the filing row records a person
 * seat (`stored_file.linked_by_seat = 'person'`, written by `linkFile` from this build on, which reads
 * `isGovernedSeat` at the moment of the link, so a plugin running as its installer counts as a machine), or the
 * link was a `files_link` Vorschlag a person approved (`agent_action` executed, resolved by a non-agent seat,
 * the payload naming exactly this file and line). THE AUDIT DOES NOT RECORD WHO FILED A FILE (`linkFile` writes
 * no audit row, found in the build), so a filing row from before this build with no approval behind it is
 * not attributable: it stays for a person to assign (one click on "Anhängen", `assign_beleg`). Nothing is
 * guessed from the absence of an agent trace.
 *
 * Idempotent: a line that holds an active assignment is skipped, and the generation runs once.
 */
function migratePersonFiledReceipts(db: Database): void {
  const rows = db
    .prepare(
      `SELECT f.workspace_id AS ws, f.entity_id AS line, f.id AS file_id, f.sha256, c.id AS capture_id, f.linked_by, f.linked_by_seat
         FROM stored_file f
         JOIN captures c ON c.workspace_id = f.workspace_id AND c.document_id = f.id AND c.status = 'needs_review' AND c.sha256 = f.sha256
         JOIN bank_txn t ON t.workspace_id = f.workspace_id AND t.id = f.entity_id
        WHERE f.entity_kind = 'bank_txn' AND f.pending_delete = 0
          AND NOT EXISTS (SELECT 1 FROM stored_file s WHERE s.workspace_id = f.workspace_id AND s.supersedes_id = f.id)
          AND NOT EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.workspace_id = f.workspace_id AND d.bank_txn_id = f.entity_id AND d.superseded_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM beleg_assignment a WHERE a.workspace_id = f.workspace_id AND a.bank_txn_id = f.entity_id AND a.state = 'active')
        ORDER BY f.workspace_id, f.entity_id, f.id`,
    )
    .all() as { ws: string; line: string; file_id: string; sha256: string; capture_id: string; linked_by: string | null; linked_by_seat: string | null }[];
  if (rows.length === 0) return;
  const isAgent = db.prepare("SELECT 1 AS a FROM user WHERE actor_id = ? AND kind = 'agent'");
  const person = (actor: string | null): boolean => actor !== null && actor !== 'agent' && actor !== 'system' && isAgent.get(actor) === undefined;
  const approvedBy = db.prepare(
    `SELECT resolved_by FROM agent_action
      WHERE workspace_id = ? AND action_tool = 'files_link' AND status = 'executed'
        AND json_extract(payload_json, '$.fileId') = ? AND json_extract(payload_json, '$.entityKind') = 'bank_txn' AND json_extract(payload_json, '$.entityId') = ?
      ORDER BY resolved_at DESC, rowid DESC LIMIT 1`,
  );
  const fields = db.prepare('SELECT key, value FROM capture_fields WHERE workspace_id = ? AND capture_id = ? AND superseded = 0');
  const base = db.prepare('SELECT base_currency FROM workspace WHERE id = ?');
  const now = new Date().toISOString();
  const byLine = new Map<string, { ws: string; line: string; seat: string; files: { fileId: string; captureId: string; sha256: string; amountMinor: number; currency: string; vatMinor: number | null }[] }>();
  for (const r of rows) {
    const approver = (approvedBy.get(r.ws, r.file_id, r.line) as { resolved_by: string | null } | undefined)?.resolved_by ?? null;
    const seat = r.linked_by_seat === 'person' && person(r.linked_by) ? r.linked_by : person(approver) ? approver : null;
    if (seat === null) continue;
    const currency = (base.get(r.ws) as { base_currency: string } | undefined)?.base_currency ?? 'CHF';
    const figures = receiptFigures(parseFieldRows(fields.all(r.ws, r.capture_id) as { key: string; value: string }[]), currency);
    if (figures === null) continue;
    const key = `${r.ws}|${r.line}`;
    const group = byLine.get(key) ?? { ws: r.ws, line: r.line, seat, files: [] };
    group.files.push({ fileId: r.file_id, captureId: r.capture_id, sha256: r.sha256, ...figures });
    byLine.set(key, group);
  }
  const insert = db.prepare("INSERT INTO beleg_assignment (id, workspace_id, bank_txn_id, source, seat, created_at, state) VALUES (?, ?, ?, 'person', ?, ?, 'active')");
  const insertFile = db.prepare(
    `INSERT INTO beleg_assignment_file (assignment_id, workspace_id, bank_txn_id, file_id, capture_id, sha256, amount_minor, currency, vat_minor, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  for (const g of byLine.values()) {
    const id = systemIdGen.next('basg');
    insert.run(id, g.ws, g.line, g.seat, now);
    for (const f of g.files) insertFile.run(id, g.ws, g.line, f.fileId, f.captureId, f.sha256, f.amountMinor, f.currency, f.vatMinor);
    appendAuditLog({ store: { db } as SqliteStore, workspaceId: g.ws, ids: systemIdGen }, { entityKind: 'bank_txn', entityId: g.line, action: 'beleg_assign', actor: 'system', at: now });
  }
}

/**
 * Generation 24 (D235 W3, C01 US-C01.9, row deal-closed-at): a deal won or lost before `deal.closed_at` existed gets
 * its close day once, from the latest timeline note `markDeal` wrote ("Deal gewonnen:" / "Deal verloren:"), else
 * from its `updated_at` (the fallback C03 used to read). Row-level only, no DDL. A replay writes nothing: only a
 * closed deal with no close day is touched.
 */
function backfillDealClosedAt(db: Database): void {
  db.prepare(
    `UPDATE deal SET closed_at = COALESCE(
       (SELECT MAX(a.occurred_at) FROM contact_activity a
         WHERE a.workspace_id = deal.workspace_id AND a.deal_id = deal.id
           AND a.body LIKE CASE deal.status WHEN 'won' THEN 'Deal gewonnen:%' ELSE 'Deal verloren:%' END),
       deal.updated_at)
     WHERE status IN ('won', 'lost') AND closed_at IS NULL`,
  ).run();
}

/** The title prefix of the one Pendenz generation 23 raises per quote billed on two paths (de-CH, the book's language). */
export const QUOTE_TWICE_TASK_TITLE = 'Offerte zweimal verrechnet?';

/**
 * Generation 23 (D235 W0, US-D03.8, owner choice 6): a quote raised into a D03 sales order before C02 S5.2 still
 * reads `accepted`, though the order spent its acceptance. Every such quote is marked `converted` once, with its
 * status-trail row, exactly as `markConverted` flips it today. A quote that ALSO reached an A10 invoice or order
 * document directly (it was converted twice) raises ONE E03 task per quote, "Offerte zweimal verrechnet?", due
 * today and linked to the quote, so a person judges it; nothing is credited or cancelled. Row-level only, no DDL.
 * A replay writes nothing: the flip reads `accepted` only, and the task is skipped when the quote already has one.
 */
function closeQuotesWithSalesOrders(db: Database): void {
  const at = new Date().toISOString();
  const open = db
    .prepare(
      `SELECT d.id, d.workspace_id FROM document d
        WHERE d.type = 'quote' AND d.status = 'accepted'
          AND EXISTS (SELECT 1 FROM sales_order so WHERE so.workspace_id = d.workspace_id AND so.quote_id = d.id)
        ORDER BY d.workspace_id, d.id`,
    )
    .all() as { id: string; workspace_id: string }[];
  const flip = db.prepare("UPDATE document SET status = 'converted' WHERE workspace_id = ? AND id = ? AND status = 'accepted'");
  const trail = db.prepare(
    `INSERT INTO document_status_history (id, document_id, workspace_id, from_status, to_status, actor, at)
     VALUES (?, ?, ?, 'accepted', 'converted', 'system', ?)`,
  );
  for (const q of open) {
    if (flip.run(q.workspace_id, q.id).changes === 1) trail.run(systemIdGen.next('dhist'), q.id, q.workspace_id, at);
  }
  const twice = db
    .prepare(
      `SELECT d.id, d.workspace_id, d.number,
              (SELECT group_concat(COALESCE(so.number, so.id), ', ') FROM sales_order so
                WHERE so.workspace_id = d.workspace_id AND so.quote_id = d.id) AS orders,
              (SELECT group_concat(COALESCE(t.number, t.id), ', ') FROM document t
                WHERE t.workspace_id = d.workspace_id AND t.source_document_id = d.id AND t.type IN ('invoice', 'order')) AS documents
         FROM document d
        WHERE d.type = 'quote'
          AND EXISTS (SELECT 1 FROM sales_order so WHERE so.workspace_id = d.workspace_id AND so.quote_id = d.id)
          AND EXISTS (SELECT 1 FROM document t WHERE t.workspace_id = d.workspace_id AND t.source_document_id = d.id AND t.type IN ('invoice', 'order'))
        ORDER BY d.workspace_id, d.id`,
    )
    .all() as { id: string; workspace_id: string; number: string | null; orders: string | null; documents: string | null }[];
  const hasTask = db.prepare("SELECT 1 FROM task WHERE workspace_id = ? AND entity_kind = 'quote' AND entity_id = ? AND title LIKE ? LIMIT 1");
  const insertTask = db.prepare(
    `INSERT INTO task (id, workspace_id, title, notes, assignee_user_id, created_by_user_id, due_at, status, entity_kind, entity_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'studio', 'system', ?, 'open', 'quote', ?, ?, ?)`,
  );
  for (const q of twice) {
    if (hasTask.get(q.workspace_id, q.id, `${QUOTE_TWICE_TASK_TITLE}%`) !== undefined) continue;
    const title = `${QUOTE_TWICE_TASK_TITLE} ${q.number ?? q.id}`;
    const notes = `Auftrag: ${q.orders ?? ''}. Direkt umgewandelt: ${q.documents ?? ''}.`;
    insertTask.run(systemIdGen.next('task'), q.workspace_id, title, notes, at.slice(0, 10), q.id, at, at);
  }
}

/**
 * Verkauf S1a (D232), U3: a new money key whose default differs from today's behaviour pins today's behaviour
 * for every workspace that exists when the book migrates. Generation 21 pins
 * `invoices.issue_without_payment_part = allow` (an invoice keeps issuing without a payment part when data is
 * missing), generation 22 pins `dunning.frozen_null_account = current` (a reminder of such an invoice keeps
 * asking for today's account). A workspace created after the migration follows the new defaults (`refuse`,
 * `none`). Reads the recorded change, so the value pinned and the ledger can never disagree.
 */
function u3Pin(key: string, generation?: number): (db: Database) => void {
  return (db) => {
    // A key whose default moved more than once has one step per change: each names its own generation.
    const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === key && (generation === undefined || c.generation === generation));
    if (change === undefined) throw new Error(`u3-default-pin: no SETTING_DEFAULT_CHANGES entry for ${key}${generation === undefined ? '' : ` at generation ${generation}`}`);
    pinPreviousDefault(db, change);
  };
}

/**
 * D234 W1 (B04 US-B04.13): `retainers.auto_generate` is a new money key whose default (`draft`) differs from
 * today's behaviour (nothing drafts by itself). Every workspace that holds an ACTIVE Mandat when the book
 * migrates keeps today's behaviour as an explicit `off` row plus one history row (seat `system`), so an upgrade
 * never makes a backlog of drafts; a workspace with no active Mandat, or created later, follows `draft`. A row
 * a person already stored is kept. Generation 24 (23 is the Aufträge build's, coordinator 24.11.2026).
 */
function pinRetainerAutoGenerateOff(db: Database): void {
  const at = new Date().toISOString();
  const workspaces = db.prepare("SELECT DISTINCT workspace_id AS id FROM retainer WHERE status = 'active'").all() as { id: string }[];
  for (const { id } of workspaces) {
    const has = db.prepare("SELECT 1 AS one FROM workspace_setting WHERE workspace_id = ? AND key = 'retainers.auto_generate'").get(id);
    if (has !== undefined) continue;
    db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'retainers.auto_generate', '\"off\"', ?, 'system')").run(id, at);
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, 'retainers.auto_generate', 'set', NULL, '"off"', ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, id, 'D234: an existing book with an active Mandat keeps drafting by hand', at);
  }
}

/**
 * D257 item 1: the book's areas of the menu became workspace settings (`areas.<id>`), whose defaults are the D210
 * compact menu, and `nav.menu_scope = all` no longer shows an area the book switched off (the person layer only
 * hides more). A person who had chosen "Alle Bereiche" in a book would lose Lager, Anlagen, Projekte and the rest
 * on the upgrade. So every workspace where a person holds `nav.menu_scope = all` keeps that menu: each area is
 * stored ON, with one history row each (seat `system`). A row already stored is kept. A book where nobody chose
 * "Alle Bereiche" follows the defaults, which are its compact menu. Generation 31.
 */
function pinBookAreasForAllScope(db: Database): void {
  const hasPrefs = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'person_workspace_pref'").get();
  if (hasPrefs === undefined) return;
  const at = new Date().toISOString();
  const workspaces = db
    .prepare("SELECT DISTINCT workspace_id AS id FROM person_workspace_pref WHERE key = 'nav.menu_scope' AND value_json = '\"all\"'")
    .all() as { id: string }[];
  for (const { id } of workspaces) {
    for (const area of BOOK_AREAS) {
      const key = bookAreaKey(area);
      const has = db.prepare('SELECT 1 AS one FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(id, key);
      if (has !== undefined) continue;
      db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, 'true', ?, 'system')").run(id, key, at);
      db.prepare(
        `INSERT INTO workspace_setting_change
           (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
         VALUES (?, ?, ?, 'set', NULL, 'true', ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
      ).run(`wsc_${randomUUID()}`, id, key, 'D257: a person in this book showed every area (Alle Bereiche); the book keeps that menu', at);
    }
  }
}

/** The title prefix of the one Pendenz generation 26 raises per reorder point it had to round (de-CH, the book's language). */
export const REORDER_POINT_TASK_TITLE = 'Meldebestand prüfen:';

/** The audit action of generation 26; the row's action carries the old and the new value after it. */
const REORDER_POINT_ACTION = 'reorder_point_whole_units';

/**
 * D239 (area 09, B02 US-B02.10 and .16): two new money keys whose default differs from today's behaviour for a book
 * that already bills hours. Every workspace that holds a time entry when the book migrates keeps today's behaviour
 * as explicit rows plus one history row each (seat `system`):
 *  - `billing.time_revenue_account` = the account its hours booked until now (`invoices.default_revenue_account`,
 *    3200 unless a person set another), so a running book's hours never move to 3400 under it (e6);
 *  - `billing.credit_note_time` = `never`, so a credit note gives no hours back until a person decides (e4).
 * A row a person already stored is kept. A workspace with no time, or created later, follows the new defaults.
 * Generation 28 (D239; generation 27 is critic 0424's B04 step; the coordinator renumbers at integration).
 */
function pinTimeBillingDefaults(db: Database): void {
  const at = new Date().toISOString();
  const workspaces = db.prepare('SELECT DISTINCT workspace_id AS id FROM time_entry').all() as { id: string }[];
  const pin = (id: string, key: string, valueJson: string, reason: string): void => {
    const has = db.prepare('SELECT 1 AS one FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(id, key);
    if (has !== undefined) return;
    db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'system')").run(id, key, valueJson, at);
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, ?, 'set', NULL, ?, ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, id, key, valueJson, reason, at);
  };
  for (const { id } of workspaces) {
    const stored = db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'invoices.default_revenue_account'").get(id) as
      | { value_json: string }
      | undefined;
    const account = stored !== undefined ? (JSON.parse(stored.value_json) as string) : '3200';
    pin(id, 'billing.time_revenue_account', JSON.stringify(String(account)), 'D239: an existing book with time keeps the account its hours booked');
    pin(id, 'billing.credit_note_time', '"never"', 'D239: an existing book with time keeps its credit notes from giving hours back');
  }
}

/**
 * D239 (area 09, B00 pj-perm-projects, pj-perm-reopen): the project writes moved from `manage_master_data` to
 * `projects.manage`, and the reopen to `projects.reopen`. A stored role (custom, or an edited built-in) that held
 * `manage_master_data` gains both, so no member loses a project right on upgrade; the built-in agent gains only
 * `projects.manage` (a reopen is a person's act). One `role_def` update per role, idempotent (a role that already
 * holds them is left as it is). Part of generation 28.
 */
function grantProjectRights(db: Database): void {
  const roles = db.prepare('SELECT id, workspace_id, capabilities_json, is_builtin FROM role_def').all() as {
    id: string;
    workspace_id: string;
    capabilities_json: string;
    is_builtin: number;
  }[];
  for (const role of roles) {
    let caps: unknown;
    try {
      caps = JSON.parse(role.capabilities_json);
    } catch {
      continue;
    }
    if (!Array.isArray(caps) || !caps.includes('manage_master_data')) continue;
    const add = role.is_builtin === 1 && role.id === 'agent' ? ['projects.manage'] : ['projects.manage', 'projects.reopen'];
    const next = [...caps];
    for (const c of add) if (!next.includes(c)) next.push(c);
    if (next.length === caps.length) continue;
    db.prepare('UPDATE role_def SET capabilities_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(next), role.workspace_id, role.id);
  }
}

/**
 * Generation 72 (owner, 26.12.2026): the right to cancel bookings starts with every role that could cancel (`CANCELLED_WITH`). What an
 * owner set as the most a person or a role may hold grows by the same rule, or a manager could no longer give a role it already gave.
 */
function giveCancelRight(db: Database): void {
  const at = new Date().toISOString();
  const grown = (held: unknown): string[] | null =>
    Array.isArray(held) && !held.includes(CANCEL_RIGHT) && CANCELLED_WITH.some((c) => held.includes(c)) ? [...held, CANCEL_RIGHT] : null;
  const read = (json: string): unknown => {
    try {
      return JSON.parse(json);
    } catch {
      return null;
    }
  };
  for (const role of db.prepare('SELECT id, workspace_id AS ws, capabilities_json AS held FROM role_def ORDER BY workspace_id, id').all() as { id: string; ws: string; held: string }[]) {
    const next = grown(read(role.held));
    if (next === null) continue;
    db.prepare('UPDATE role_def SET capabilities_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(next), role.ws, role.id);
    appendAuditLog({ store: { db } as SqliteStore, workspaceId: role.ws, ids: systemIdGen }, { entityKind: 'role_def', entityId: role.id, action: 'cancel_right_given', actor: 'system', at });
  }
  for (const b of db.prepare('SELECT workspace_id AS ws, role_id AS id, caps FROM role_owner_bound').all() as { ws: string; id: string; caps: string }[]) {
    const next = grown(read(b.caps));
    if (next !== null) db.prepare('UPDATE role_owner_bound SET caps = ? WHERE workspace_id = ? AND role_id = ?').run(JSON.stringify(next.sort()), b.ws, b.id);
  }
  const caps = db.prepare("SELECT workspace_id AS ws, user_id AS id, bound FROM member_owner_bound WHERE dimension = 'role_cap'").all() as { ws: string; id: string; bound: string }[];
  for (const b of caps) {
    const most = read(b.bound) as { caps?: unknown } | null;
    const next = grown(most?.caps);
    if (next !== null) db.prepare("UPDATE member_owner_bound SET bound = ? WHERE workspace_id = ? AND user_id = ? AND dimension = 'role_cap'").run(JSON.stringify({ ...most, caps: next.sort() }), b.ws, b.id);
  }
}

/** Generation 28 (D239, area 09): the time-billing pins and the project rights. */
function d239AreaNine(db: Database): void {
  pinTimeBillingDefaults(db);
  grantProjectRights(db);
}

/**
 * D236 (area 06 Einkauf, 25.11.2026), generation 29 (renumbered from 28 at integration): row-level only. Every book that exists when it migrates keeps
 * today's purchasing behaviour as stored rows; a workspace created later follows the new defaults.
 *  - `goods_receipts.fx_rate_at = order` (decision e8): a receipt keeps valuing stock at the order rate;
 *  - the over-receipt posture moves from `goods_receipt_config` into `goods_receipts.over_receipt(_pct)` (U4);
 *  - `purchasing.match_tolerance_bp = 200` and `_floor_rappen = 1000` where `three_way_match` rows exist (e2, the
 *    I04 pair, whose CHF 0.50 always sat inside the CHF 10.00 floor);
 *  - `purchasing.match_currency = base` where an order or a match exists (e14);
 *  - the order lines and headers fill their new columns from what they stored (micro price, milli quantity, line
 *    totals, order date), and `purchasing.reverse_charge_default = off` and `purchasing.number_scheme = count` are
 *    pinned (slice PO);
 *  - `purchasing.bill_project_split = common`: an existing book keeps one bill per VAT code (slice W3PO).
 * Each step keeps a row a person already stored, so the whole step is idempotent.
 */
function einkaufGeneration29(db: Database): void {
  pinReceiptFxRateAtOrder(db);
  migrateReceiptConfigToSettings(db);
  pinMatchToleranceI04(db);
  pinMatchCurrencyBase(db);
  backfillPoD236(db);
  pinPoD236Defaults(db);
  pinPoW3Defaults(db);
}

/**
 * Generation 26 (Lager row lg-use-qty-unit, decision e2, 24.11.2026; critic M3): `item.reorder_point_qty`
 * moves from thousandths to WHOLE units, the stock ledger's unit.
 *
 * The Studio's Artikel editor saved the Meldebestand in thousandths (10 pieces as 10000) while
 * `stock_low_stock` and J07's low-stock core compare it with whole-unit on-hand, so every Studio reorder
 * point was 1000 times too high. But the MCP verbs and the API wrote whole units all along, so a stored
 * value is not known to be thousandths. The safe rule (critic M3, coordinator 24.11.2026):
 *   - a value >= 1000 that is an exact multiple of 1000 is divided by 1000 (the Studio's "10" as 10000);
 *   - a value below 1000 is left as it is (a whole-unit value written by a verb, or a real small one);
 *   - a value >= 1000 that is not a multiple is divided rounding UP (the warning comes one unit early
 *     rather than never), and ONE E03 Pendenz per item names the old and the new value, so a person
 *     confirms it (it may have been a whole-unit 1500 all along);
 *   - zero and NULL stay.
 * Every converted item gets one audit row whose action carries the old and the new value
 * (`reorder_point_whole_units old=10500 new=11`; audit_log has no payload column and the action is in
 * the hash, so the record is tamper-evident). That row is also the replay marker: an item that has one
 * is skipped, so a second run changes nothing and raises no second Pendenz (the task is also skipped
 * when the item already has one).
 *
 * No SELECT of `item`: a fresh book (every new store, every environment copy) runs this over an empty
 * table and must not read the item rows a governed act pins. The old value comes back from an UPDATE
 * ... RETURNING that parks it negated for the length of the migration's one transaction, and a second
 * UPDATE per item writes the final value.
 */
function reorderPointWholeUnits(db: Database): void {
  const parked = db
    .prepare(
      `UPDATE item SET reorder_point_qty = -reorder_point_qty
        WHERE reorder_point_qty IS NOT NULL AND reorder_point_qty >= 1000
          AND NOT EXISTS (SELECT 1 FROM audit_log a
                           WHERE a.workspace_id = item.workspace_id AND a.entity_kind = 'item' AND a.entity_id = item.id
                             AND (a.action = '${REORDER_POINT_ACTION}' OR a.action LIKE '${REORDER_POINT_ACTION} %'))
        RETURNING workspace_id AS ws, id, name, -reorder_point_qty AS old`,
    )
    .all() as { ws: string; id: string; name: string | null; old: number }[];
  parked.sort((a, b) => (a.ws === b.ws ? a.id.localeCompare(b.id) : a.ws.localeCompare(b.ws)));
  const write = db.prepare('UPDATE item SET reorder_point_qty = ? WHERE workspace_id = ? AND id = ?');
  const hasTask = db.prepare("SELECT 1 FROM task WHERE workspace_id = ? AND entity_kind = 'item' AND entity_id = ? AND title LIKE ? LIMIT 1");
  const insertTask = db.prepare(
    `INSERT INTO task (id, workspace_id, title, notes, assignee_user_id, created_by_user_id, due_at, status, entity_kind, entity_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'studio', 'system', ?, 'open', 'item', ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  for (const r of parked) {
    const exact = r.old % 1000 === 0;
    const next = exact ? r.old / 1000 : Math.ceil(r.old / 1000);
    write.run(next, r.ws, r.id);
    appendAuditLog(
      { store: { db } as SqliteStore, workspaceId: r.ws, ids: systemIdGen },
      { entityKind: 'item', entityId: r.id, action: `${REORDER_POINT_ACTION} old=${r.old} new=${next}`, actor: 'system', at: now },
    );
    if (exact) continue;
    if (hasTask.get(r.ws, r.id, `${REORDER_POINT_TASK_TITLE}%`) !== undefined) continue;
    // An empty or blank name falls back to the id (display only, re-critic round 2: the numbers are unchanged).
    const title = `${REORDER_POINT_TASK_TITLE} ${(r.name ?? '').trim() || r.id}`;
    const notes =
      `Der Meldebestand stand auf ${r.old}. TILL hat ihn als Tausendstel gelesen (${String(r.old / 1000)} Stück) ` +
      `und auf ${next} Stück aufgerundet. Stimmt das nicht, setz im Artikel den richtigen Wert.`;
    insertTask.run(systemIdGen.next('task'), r.ws, title, notes, now.slice(0, 10), r.id, now, now);
  }
}

/**
 * Generation 27 (critic 0424, B04 findings 1 and 3, 24.11.2026).
 *
 * 1. A Mandat from before D234 W0 has `tax_code` NULL, and in a VAT-registered book W0 refuses to draft it
 *    (US-B04.6), so every such Mandat failed in a loop after the upgrade. In each REGISTERED workspace a
 *    NULL code is backfilled from the fee item's default code, else the revenue account's default code
 *    (`invoices.default_revenue_account`, default 3200), each read in the Mandat's own workspace
 *    (§H-TENANT). A Mandat with neither stays NULL and refuses visibly, as before. A book that is not
 *    registered keeps reading the account's code live (no row changes). One UPDATE ... RETURNING, no
 *    separate SELECT; each backfilled Mandat gets one audit row (`retainer_tax_code_backfilled`), and a
 *    second run finds no NULL left to fill.
 * 2. The fee-once and time-settled-once floors move to `draft_seq` (ADDITIVE_INDEXES), so a deleted Mandat
 *    draft can free its period: the narrower `retainer_draw_fee_once` and `retainer_time_settled_once` drop.
 */
function retainerTaxCodeAndVoidableDrafts(db: Database): void {
  db.exec('DROP INDEX IF EXISTS retainer_draw_fee_once');
  db.exec('DROP INDEX IF EXISTS retainer_time_settled_once');
  const code = `COALESCE(
      (SELECT i.default_tax_code FROM item i
        WHERE i.workspace_id = retainer.workspace_id AND i.id = retainer.fee_item_id
          AND TRIM(COALESCE(i.default_tax_code, '')) <> ''),
      (SELECT a.vat_code_default FROM account a
        WHERE a.workspace_id = retainer.workspace_id
          AND a.number = COALESCE((SELECT json_extract(s.value_json, '$') FROM workspace_setting s
                                    WHERE s.workspace_id = retainer.workspace_id AND s.key = 'invoices.default_revenue_account'), '3200')
          AND TRIM(COALESCE(a.vat_code_default, '')) <> ''))`;
  // A fresh book (every new store, every environment copy) has no Mandat to fill and must not read the item
  // rows a governed act pins: the item and account reads run only when a candidate Mandat exists.
  const candidate = db
    .prepare(
      `SELECT 1 AS one FROM retainer
        WHERE tax_code IS NULL AND EXISTS (SELECT 1 FROM workspace w WHERE w.id = retainer.workspace_id AND w.vat_registered = 1)
        LIMIT 1`,
    )
    .get();
  if (candidate === undefined) return;
  const now = new Date().toISOString();
  const filled = db
    .prepare(
      `UPDATE retainer SET tax_code = ${code}, updated_at = ?
        WHERE tax_code IS NULL
          AND EXISTS (SELECT 1 FROM workspace w WHERE w.id = retainer.workspace_id AND w.vat_registered = 1)
          AND ${code} IS NOT NULL
        RETURNING workspace_id AS ws, id`,
    )
    .all(now) as { ws: string; id: string }[];
  filled.sort((a, b) => (a.ws === b.ws ? a.id.localeCompare(b.id) : a.ws.localeCompare(b.ws)));
  for (const r of filled) {
    appendAuditLog(
      { store: { db } as SqliteStore, workspaceId: r.ws, ids: systemIdGen },
      { entityKind: 'retainer', entityId: r.id, action: 'retainer_tax_code_backfilled', actor: 'system', at: now },
    );
  }
}

/**
 * Rebuild one table from its fresh CREATE, keeping every row and its rowid (Lohn R-L40).
 *
 * The order matters. A table whose children hold rows cannot be swapped by a rename under `defer_foreign_keys`: the
 * violations its DROP leaves are cleared only by inserting the parent rows again under the REAL name. So: the rows are
 * copied to a staging table, the old table is dropped (no trigger fires), the new one is created under its own name,
 * the rows go back with their rowid, and only then the indexes and the append-only triggers return, as they were.
 */
function rebuildTableInPlace(db: Database, table: string, createSql: string): void {
  db.pragma('defer_foreign_keys = ON');
  const attached = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL AND type IN ('index', 'trigger') ORDER BY type, name")
    .all(table) as { type: string; name: string; sql: string }[];
  const columns = (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name).join(', ');
  const rowsOf = (from: string, rid: string): string => JSON.stringify(db.prepare(`SELECT ${rid} AS rid, ${columns} FROM ${from} ORDER BY ${rid}`).all());
  const before = rowsOf(table, 'rowid');
  const staging = `${table}_staging`;
  db.exec(`CREATE TABLE ${staging} AS SELECT rowid AS staged_rowid, ${columns} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(createSql);
  db.exec(`INSERT INTO ${table} (rowid, ${columns}) SELECT staged_rowid, ${columns} FROM ${staging} ORDER BY staged_rowid`);
  db.exec(`DROP TABLE ${staging}`);
  for (const object of attached) db.exec(object.sql);
  if (rowsOf(table, 'rowid') !== before) throw new Error(`the ${table} rebuild changed a row`);
  const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger')").all(table) as { name: string }[]).map((o) => o.name));
  const lost = attached.filter((o) => !present.has(o.name)).map((o) => o.name);
  if (lost.length > 0) throw new Error(`the ${table} rebuild lost ${lost.join(', ')}`);
}

/** The rebuild of Lohn L4 (Q02 US-Q02.13, R-L66). A book whose tables have the new shape already is left alone. */
function payrollRefundAndSetOff(db: Database): void {
  const has = (table: string, column: string): boolean => (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
  if (!has('payroll_net_pay_runs', 'total_refund_minor')) rebuildTableInPlace(db, 'payroll_net_pay_runs', NET_PAY_RUNS_TABLE_SQL);
  if (!has('payroll_net_claim_moves', 'from_claim_id')) rebuildTableInPlace(db, 'payroll_net_claim_moves', NET_CLAIM_MOVES_TABLE_SQL);
}

/** A47 (US-A47.3): an Anzahlung that came with a bill names no bank account. A book whose table has the new shape is left alone. */
function prepaymentFromBill(db: Database): void {
  const bank = (db.pragma('table_info(supplier_prepayment)') as { name: string; notnull: number }[]).find((c) => c.name === 'bank_account_id');
  if (bank?.notnull === 1) rebuildTableInPlace(db, 'supplier_prepayment', SUPPLIER_PREPAYMENT_TABLE_SQL);
}

/**
 * Generation 59 (A16, 26.12.2026): a held back note can be taken back, a fifth outcome (`withdrawn`) in the CHECK of
 * `invoice_held_back`. SQLite alters no CHECK, so the table is rebuilt from its own text: every row and rowid as it was,
 * the index and the two append-only triggers back. A book whose table takes the outcome already is left alone.
 */
function heldBackTakenBack(db: Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'invoice_held_back'").get() as { sql: string } | undefined;
  if (table === undefined) throw new Error('generation 59: the table invoice_held_back is missing');
  if (!table.sql.includes("'withdrawn'")) rebuildTableInPlace(db, 'invoice_held_back', HELD_BACK_TABLE_SQL.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TABLE'));
  const after = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'invoice_held_back'").get() as { sql: string }).sql;
  if (!after.includes("'withdrawn'")) throw new Error('generation 59: invoice_held_back does not take the outcome withdrawn after the rebuild');
}

/** The last book format a build could have without letting the clock into a shared book (M01 US-M01.7 landed during 45). */
const CLOCK_KNEW_SHARED_BOOKS_AFTER = 45;

/**
 * M01 US-M01.7, the upgrade: up to beta.11 the scheduler was refused in every book with a member list, so its timed rules
 * stood still, some for months. The clock is let in now, and without this step all of them would run in the first minute
 * after an update and could send or book something nobody expects any more. So a book that has a member list AND a rule
 * that is on and waits for the clock keeps its rules still: `automations.scheduler_role` = `none`, one history row (seat
 * `system`). The Automations page says so with the way to the setting, and a person switches it on (human-only). A book
 * nobody was invited to ran its rules all along and is left alone, like a book without such a rule and one where
 * somebody answered already (an answer taken back leaves its history row). The two rules every book is born
 * with only open a checklist: alone they hold nothing. A book from a build after the clock was let in
 * (`CLOCK_KNEW_SHARED_BOOKS_AFTER`) runs its rules already: nothing
 * stops there. The events are written out, because a step must not change when a later build adds one.
 */
function holdRulesThatStoodStill(db: Database): void {
  if (bookGenerationOf(db) > CLOCK_KNEW_SHARED_BOOKS_AFTER) return;
  const at = new Date().toISOString();
  const workspaces = db
    .prepare(
      `SELECT DISTINCT r.workspace_id AS id FROM automation_rule r
        WHERE r.enabled = 1 AND r.archived = 0
          AND r.trigger_event IN ('schedule.daily', 'schedule.weekly', 'schedule.monthly', 'task.due', 'project.budget_reached', 'asset.warranty_due')
          AND NOT (r.id LIKE 'builtin:checklist_autostart:%' AND r.action_tool = 'checklist_start')
          AND EXISTS (SELECT 1 FROM workspace_member m WHERE m.workspace_id = r.workspace_id)
          AND NOT EXISTS (SELECT 1 FROM workspace_setting s WHERE s.workspace_id = r.workspace_id AND s.key = 'automations.scheduler_role')
          AND NOT EXISTS (SELECT 1 FROM workspace_setting_change c WHERE c.workspace_id = r.workspace_id AND c.key = 'automations.scheduler_role')`,
    )
    .all() as { id: string }[];
  for (const { id } of workspaces) {
    db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'automations.scheduler_role', '\"none\"', ?, 'system')").run(id, at);
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, 'automations.scheduler_role', 'set', NULL, '"none"', ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, id, 'M01: rules on a schedule stood still in this shared book; they start again when a person says so', at);
  }
}

/**
 * Generation 49 (A12 US-A12.10): a one-off line is named by its id from now on, whatever `items.units` says. Only a line without
 * one is touched, so a second run changes nothing. No audit row: nobody changed the Serie, and the look at the drafts from before
 * reads the Serie's history to learn whether a person did.
 */
function oneOffLineIds(db: Database): void {
  const rows = db.prepare('SELECT rowid AS at, next_only FROM recurring_schedule WHERE next_only IS NOT NULL').all() as { at: number; next_only: string }[];
  const write = db.prepare('UPDATE recurring_schedule SET next_only = ? WHERE rowid = ?');
  for (const row of rows) {
    let lines: unknown;
    try {
      lines = JSON.parse(row.next_only);
    } catch {
      continue;
    }
    if (!Array.isArray(lines)) continue;
    const without = (l: unknown): boolean => typeof l === 'object' && l !== null && typeof (l as { id?: unknown }).id !== 'string';
    if (!lines.some(without)) continue;
    write.run(JSON.stringify(lines.map((l) => (without(l) ? { ...(l as object), id: `rtline_${randomUUID()}` } : l))), row.at);
  }
}

export const DATA_MIGRATIONS: readonly DataMigration[] = [
  {
    generation: 1,
    name: 'fx-rate-scale: rebuild exchange_rate.rate_scaled from the canonical rate string',
    apply: rescaleExchangeRates,
  },
  {
    generation: 2,
    name: 'creditor-iban: carry workspace.qr_iban into workspace.creditor_iban and retire the old name',
    apply: renameQrIbanToCreditorIban,
  },
  {
    generation: 3,
    name: 'draft-base-currency: denominate stored draft lines in their workspace base currency',
    apply: denominateDraftsInBaseCurrency,
  },
  {
    generation: 4,
    name: 'journal-line-currency: rebuild journal_line without the CHF default, triggers and rowids intact',
    apply: dropJournalLineCurrencyDefault,
  },
  {
    generation: 5,
    name: 'saldo-generations: lift vat_saldo_rate into the approval history and drop the old name',
    apply: liftSaldoRatesIntoGenerations,
  },
  {
    generation: 6,
    name: 'denylist-rules: disable stored automation rules whose action is no longer automatable',
    apply: disableDeniedAutomationRules,
  },
  {
    generation: 7,
    name: 'a38-seed-accounts: add 2330, 3809 and 8900 to every workspace born before A38 seeded them',
    apply: seedA38Accounts,
  },
  {
    generation: 8,
    name: 'a39-bank-inbox: adopt pre-A39 bank-line decisions once and disable rules on newly denied verbs',
    apply: adoptPreA39BankDecisions,
  },
  {
    generation: 9,
    name: 'a18-frozen-references: freeze MsgId/PmtInfId/InstrId/EndToEndId at the values the XML carried, then index and lock them',
    apply: freezePain001References,
  },
  {
    generation: 10,
    name: 'd163-contact-terms: make contact.payment_terms_days nullable and read every stored 0 as no terms of its own',
    apply: nullableContactPaymentTerms,
  },
  {
    generation: 11,
    name: 'd167-input-codes: give every workspace holding tax codes the reduced-rate input codes VST-M26, VST-M38, VST-I26 and VST-I38',
    apply: seedD167InputCodes,
  },
  {
    generation: 12,
    name: 'd170-live-disposal: drop the one-disposal unique index; the live-disposal trigger in the schema replaces it',
    apply: liveDisposalGuard,
  },
  {
    generation: 13,
    name: 'd172-workspace-settings: create workspace_setting and the append-only workspace_setting_change history',
    apply: workspaceSettingsTables,
  },
  {
    generation: 14,
    name: 'd173-wage-run-kind: add wage_journal_posts.run_kind (regular, bonus, thirteenth, correction); every existing posting reads regular',
    apply: wageRunKind,
  },
  {
    generation: 15,
    name: 'd175-bank-rules: retire the D167 one-live index on bank_standard; the recipe columns and the text-aware index ride the shape pass',
    apply: bankRuleRecipes,
  },
  {
    generation: 16,
    name: 'd176-bank-vorlagen: bank_standard gains scope, outcome, the ignore reason and note and the follow-up Vorlage; every existing row reads as before',
    apply: bankVorlagen,
  },
  {
    generation: 17,
    name: 'd178-belegnummer: number every posted entry that has none (continue_migrated adopts a migrated plain-integer ref); a second run writes nothing',
    apply: belegnummerBackfill,
  },
  {
    generation: 18,
    name: 'd178-possible-duplicates: the duplicate tables, answers append-only, the chokepoint trigger on bank_line_decision, the movement-key index; every statement keeps a period',
    apply: possibleDuplicateCoverage,
  },
  {
    generation: 19,
    name: 'a41-3-person-assignments: a receipt a person filed on an open bank line becomes its person assignment, once (only a provable person filer)',
    apply: migratePersonFiledReceipts,
  },
  {
    generation: 20,
    name: 'd232-ausland0: give every workspace holding tax codes the zero-rated AUSLAND0 (Ziffer 221, a supply whose place is abroad)',
    apply: seedAuslandCode,
  },
  {
    generation: 21,
    name: 'u3-default-pin-invoices.issue_without_payment_part: every existing workspace keeps issuing an invoice without a payment part when data is missing (allow)',
    apply: u3Pin('invoices.issue_without_payment_part'),
  },
  {
    generation: 22,
    name: 'u3-default-pin-dunning.frozen_null_account: every existing workspace keeps today\'s account on a reminder of an invoice issued without a payment part (current)',
    apply: u3Pin('dunning.frozen_null_account'),
  },
  {
    generation: 23,
    name: 'd235-quote-closes: a quote raised into a sales order reads converted; a quote converted twice raises one task "Offerte zweimal verrechnet?"',
    apply: closeQuotesWithSalesOrders,
  },
  {
    generation: 24,
    name: 'd235-deal-closed-at: a deal won or lost before it gets its close day once, from the timeline note deals_mark wrote, else its last change',
    apply: backfillDealClosedAt,
  },
  {
    generation: 25,
    name: 'd234-retainer-auto-generate: every existing workspace with an active Mandat keeps drafting its periods by hand (retainers.auto_generate = off)',
    apply: pinRetainerAutoGenerateOff,
  },
  {
    generation: 26,
    name: 'lg-use-qty-unit: item.reorder_point_qty from thousandths to whole units for exact multiples of 1000; below 1000 stays; a non-multiple rounds up and raises one task "Meldebestand prüfen:"; one audit row per item with old and new is the replay marker',
    apply: reorderPointWholeUnits,
  },
  {
    generation: 27,
    name: 'critic-0424-retainer: a Mandat without a VAT code in a registered book takes its fee item\'s code, else the revenue account\'s; the once-only floors move to draft_seq so a deleted Mandat draft frees its period',
    apply: retainerTaxCodeAndVoidableDrafts,
  },
  {
    generation: 28,
    name: 'd239-area-09: every existing workspace with time keeps the account its hours booked (billing.time_revenue_account) and credit notes that give no hours back (billing.credit_note_time = never); every stored role holding manage_master_data gains projects.manage and projects.reopen (the agent only projects.manage)',
    apply: d239AreaNine,
  },
  {
    generation: 29,
    name: 'd236-einkauf: existing books keep the order rate on receipts, the I04 match tolerance and CHF matching as stored rows; the over-receipt posture moves into the settings',
    apply: einkaufGeneration29,
  },
  {
    generation: 30,
    name: 'u3-default-pin-vendors.iban_change_confirm: every existing workspace keeps paying a changed supplier IBAN at once (direct); a new book waits for a person (D237)',
    apply: u3Pin('vendors.iban_change_confirm'),
  },
  {
    generation: 31,
    name: 'd257-book-areas: a workspace where a person showed every area (nav.menu_scope = all) keeps that menu as stored areas.* = true rows; every other book follows the defaults, its compact menu',
    apply: pinBookAreasForAllScope,
  },
  {
    generation: 32,
    name: 'u3-default-pin-payroll.export_missing_ahv: every existing workspace keeps handing off a person without an AHV number with an empty field (allow); a new book refuses and names the person (D253)',
    apply: u3Pin('payroll.export_missing_ahv'),
  },
  {
    generation: 33,
    name: 'u3-default-pin-payroll.pay_day_calendar: every existing workspace keeps moving the pay day off weekends and its own list only (own_list); a new book also skips the SIC closing days (D273)',
    apply: u3Pin('payroll.pay_day_calendar'),
  },
  {
    generation: 34,
    name: 'verwaltung-owner-bounds: seed member_owner_bound and member_revocation where the latest audit row of a dimension is an owner act; nothing on an unprovisioned book (the Selbstbindungs-Riegel)',
    apply: (db) => {
      backfillOwnerBounds(db);
    },
  },
  {
    generation: 35,
    name: 'g22-checklist-restart: retire the unique index over every checklist run; one live run per period stays unique, an abandoned one no longer holds the place',
    apply: liveChecklistRunIndex,
  },
  {
    generation: 36,
    name: 'g22-revalue-after-reversal: fx_revaluation keeps every row and loses its one-row-per-day constraint; one standing run per day stays unique',
    apply: standingRevaluationIndex,
  },
  {
    generation: 37,
    name: 'f01-retained-runs: a report run that was to be kept (OR 958f) is linked to its file and locked to its date, as reports_run should have done; a file filed elsewhere since stays there and gets its date',
    apply: (db) => {
      linkRetainedRuns(db);
    },
  },
  {
    generation: 38,
    name: 'lohn-l4-refund-set-off: payroll_net_pay_runs gains total_refund_minor (0 on every stored run) in its sum CHECK; payroll_net_claim_moves takes the set-off kinds and their columns; rows and rowids unchanged',
    apply: payrollRefundAndSetOff,
  },
  {
    generation: 39,
    name: 'n04-lock-note: retire the unique index over every autopilot row of a grant and line; one decision and one lock note per pair stay unique',
    apply: autobookLockNotes,
  },
  {
    generation: 40,
    name: 'a07-reversed-day: journal_entry.reversed_day and vat_reversal_statement; no stored row changes, so no filed return moves',
    apply: () => {},
  },
  {
    generation: 41,
    name: 'u3-default-pin-creditor_payments.vendor_hold: every existing workspace keeps paying a supplier on payment hold (off, the hold is stored only); a new book keeps its bills out of the run and the file',
    apply: u3Pin('creditor_payments.vendor_hold'),
  },
  {
    generation: 42,
    name: 'd330-revaluation-stands-until-reversed: the unique index over standing revaluation runs asks reversed_at, so a run of a residual only can be reversed and booked again; no row changes',
    apply: unreversedRevaluationIndex,
  },
  {
    generation: 43,
    name: 'f01-old-account-sheets: a report file drawn before TILL noted payers on a file is marked, unless its run and its report still prove a kind that cannot name a payer; an agent is then refused the file as it is for a new one',
    apply: (db) => {
      markOldAccountSheets(db);
    },
  },
  {
    generation: 44,
    name: 'a43-readings: settlement_source_statement and settlement_reading_row (additive, made by the schema): one source read in two ways; no stored row changes. Each source that shows sales already is noted as in use (§2c), so an upgrade holds none of its sales',
    apply: (db) => {
      db.prepare(
        `INSERT INTO settlement_source_statement (id, workspace_id, source_system, source_processor, topic, reading, answer, actor, at)
         SELECT 'stlstm_' || lower(hex(randomblob(12))), workspace_id, source_system, source_processor, 'in_use', '', 'in_use', 'system', ?
          FROM (SELECT workspace_id, source_system, source_processor FROM settlement_feed_event WHERE kind = 'sale'
                UNION SELECT workspace_id, source_system, source_processor FROM settlement_event WHERE kind = 'sale')`,
      ).run(new Date().toISOString());
    },
  },
  {
    generation: 45,
    name: 'u3-default-pin-creditor_payments.open_credits: every existing workspace keeps a payment run that says nothing about open supplier credit notes (off); a new book names them',
    apply: u3Pin('creditor_payments.open_credits', 45),
  },
  {
    generation: 46,
    name: 'a07-boxes-and-rhythm: vat_box_entry and vat_filing_rhythm, and one view over every filing period; no row changes, so no return moves',
    apply: filingPeriodView,
  },
  {
    generation: 47,
    name: 'm01-rules-wait: a shared book whose rules on a schedule stood still keeps them still (automations.scheduler_role = none) until a person switches them on; every other book is left alone',
    apply: holdRulesThatStoodStill,
  },
  {
    generation: 48,
    name: 'd00-unit-change: item_unit_change (additive, made by the schema): from a day on a unit of an item holds another number; no row changes. An older TILL would read the factor before the first change on every day, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 49,
    name: 'a12-one-off-line-ids: every stored one-off line of a Serie gets an id; its text and its price stay as they are',
    apply: oneOffLineIds,
  },
  {
    generation: 50,
    name: 'u3-default-pin-stock.oversell: every existing workspace keeps confirming more than is free without a word (off); a new book says it',
    apply: u3Pin('stock.oversell'),
  },
  {
    generation: 51,
    name: 'u3-default-pin-sales_orders.backorder_after_reserved: every existing workspace keeps counting a backlog against the whole shelf (false); a new book counts goods once',
    apply: u3Pin('sales_orders.backorder_after_reserved'),
  },
  {
    generation: 52,
    name: 'u3-default-pin-bank.own_iban_notice: every existing workspace keeps saying nothing when its own IBAN changes (off); in a new book the owners hear',
    apply: u3Pin('bank.own_iban_notice'),
  },
  {
    generation: 53,
    name: 'g21-migrated-rates: a migrated open item in a foreign currency keeps the rate it was taken over at',
    apply: establishMigratedRates,
  },
  {
    generation: 54,
    name: 'u3-default-pin-creditor_payments.open_credits: a workspace that named the open supplier credit notes of a payment run without a word of its own keeps naming them (name); a new book sets them off',
    apply: u3Pin('creditor_payments.open_credits', 54),
  },
  {
    generation: 55,
    name: "a11-invoice-account-choice: the account chosen for a customer's or a draft's invoices (additive, made by the schema); no row changes. An older TILL would print another account, so it does not open the book",
    apply: () => undefined,
  },
  {
    generation: 56,
    name: 'a22-rate-loads: exchange_rate_load (additive, made by the schema): when TILL asked for the published rates and what came back; no row changes',
    apply: () => undefined,
  },
  {
    generation: 57,
    name: 'h02-charge-terms: every posted depreciation charge gets the terms it was charged at (asset_charge_terms), so a supplier refund reads them instead of working them out; the register of a company that an older release restored goes back into the order it was written in; no other row changes. An older TILL would charge a degressive asset on the wrong opening value after such a refund',
    apply: writeChargeTerms,
  },
  {
    generation: 58,
    name: 'a42-clearing-day: settlement_clearing_day and settlement_clearing_entry (additive, made by the schema): from a day on a source has another clearing account; no row changes. An older TILL would book every day on the newest one',
    apply: () => undefined,
  },
  {
    generation: 59,
    name: 'h01-cost-center-shares: asset_cost_center_share and asset_depreciation_line_part (additive, made by the schema): one asset serves several cost centres; no row changes. An older TILL would charge such an asset to one cost centre only, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 60,
    name: 'q04-employments: employee_employment_entry (additive, made by the schema) gets one entry for each person, the dates of the record as they stand; no stored row changes',
    apply: openingEmployments,
  },
  {
    generation: 61,
    name: 'j01-lot-status-trail: lot_status_change (additive, made by the schema): who blocked, released or closed a lot, when and why; no row changes. An older TILL would change a lot without writing its trail',
    apply: () => undefined,
  },
  {
    generation: 62,
    name: 'u3-default-pin-bills.hold_stops: every existing workspace keeps setting a credit note off against a held bill (payment); in a new book a hold stops the set-off too. vendor_bill_hold_override (additive, made by the schema) keeps who paid a held bill and why',
    apply: u3Pin('bills.hold_stops', 62),
  },
  {
    generation: 63,
    name: 'u3-default-pin-fx.rate_check_percent: every existing workspace keeps storing a typed exchange rate without a word (0); a new book is told when it is far from the last one',
    apply: u3Pin('fx.rate_check_percent'),
  },
  {
    generation: 64,
    name: 'a00-terms-rule: how the days of a Zahlungsfrist are counted, the templates for new customers, the saved sets of lines and the corrections of an issued invoice (all made by the schema, NULL or empty); no stored row changes, so no due date moves',
    apply: () => {},
  },
  {
    generation: 65,
    name: 'a42-payout-lines: settlement_payout_line (additive, made by the schema): which payout a bank line took, and the answer that a line is no payout; no row changes. An older TILL would offer a payout a line took to a second line',
    apply: () => undefined,
  },
  {
    generation: 66,
    name: "u3-default-pin-inventory.lot.number_change: every existing workspace keeps changing the number of a lot at any time (always); in a new book it stays once a movement names the lot. With it the record of a lot (13 columns on lot, lot_field_change, lot_item_days; additive, made by the schema): an older TILL would write a backup without a lot's origin, days and trail, so it does not open the book",
    apply: u3Pin('inventory.lot.number_change'),
  },
  {
    generation: 67,
    name: 'a17-bill-cost: a posted supplier bill with a discount line, a split line or input VAT below zero gets its cost in the book currency from its own entry again (vendor_bill and its corrections, one audit row per bill); no entry changes',
    apply: repairBillBase,
  },
  {
    generation: 68,
    name: 'a12-draft-periods: recurring_draft_period (additive, made by the schema): which periods stand on a document of a Serie, and the customer reference of a Serie (NULL); no row changes. An older TILL would make a draft without them and could bill a period twice',
    apply: () => undefined,
  },
  {
    generation: 69,
    name: 'a47-prepayment-release: supplier_prepayment_application_release (additive, made by the schema): who took the set-off of a prepayment back, when and by which entry; no row changes. An older TILL would leave those rows out of a backup',
    apply: () => undefined,
  },
  {
    generation: 70,
    name: 'q04-pension-answer, q02-wage-paid-again: the pension fund figures and the answer that a person needs no fund, and the returned transfer a payment pays again (all made by the schema); no row changes. An older TILL would deduct from an exempt person and count a wage paid again twice, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 71,
    name: 'a16-held-back-taken-back: invoice_held_back takes the outcome withdrawn (a note taken back) in its CHECK; the table is rebuilt, rows and rowids unchanged. An older TILL could not read such a note',
    apply: heldBackTakenBack,
  },
  {
    generation: 72,
    name: "g04-restored-powers: restored_agent_power and content_by on an automation, a Serie and a Dauerbuchung (additive, made by the schema): what a restore switched off, and who wrote what a row does by itself; no row changes. An older TILL would let an agent rewrite such a row and leave `person` on it, so it does not open the book",
    apply: () => undefined,
  },
  {
    generation: 73,
    name: 'a12-serie-terms-rule: how the days of a Serie are counted (made by the schema, NULL is plain days); no row changes. An older TILL would print a wrong due day on its invoices, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 74,
    name: 'h01-planned-purchases: asset_plan (additive, made by the schema): what a company means to buy, an input of the depreciation forecast and the cash plan; no row changes. An older TILL would write a backup without it',
    apply: () => undefined,
  },
  {
    generation: 75,
    name: 'e02-job-share: employee_job_share (additive, made by the schema) gets one row for each person, the job share of the record since the beginning, and payroll_profile.working_time (additive) holds the working days agreed for a job share; no stored row changes',
    apply: openingJobShares,
  },
  {
    generation: 76,
    name: 'a24-cancel-right: cancelling a booking is a right of its own; every stored role that could cancel gets it, one audit row per role; no entry changes. An older TILL would cancel without asking for it, so it does not open the book',
    apply: giveCancelRight,
  },
  {
    generation: 77,
    name: 'n04-ceiling-moves: the limit of a rule that books on its own may move, each move a row; the guard of its grant is written anew and no row changes. An older TILL does not know the moves, so it does not open the book',
    apply: (db) => {
      db.exec('DROP TRIGGER IF EXISTS rule_autobook_grant_frozen');
      db.exec(GRANT_FROZEN_TRIGGER);
    },
  },
  {
    generation: 78,
    name: 'a12-serie-sends: auto_send and auto_send_by on a Serie and the table recurring_send, and by_person on a sent mail (additive, made by the schema, NULL is off): a Serie that mails the invoices it issues; no row changes. An older TILL would issue and never mail, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 79,
    name: 'u3-default-pin-stock.lot_reservation: every existing workspace keeps reserving items only (off); in a new book an order also reserves lots (first_expired). With it lot_reservation_change (additive, made by the schema): an older TILL would give away goods named for an order, so it does not open the book',
    apply: u3Pin('stock.lot_reservation'),
  },
  {
    generation: 80,
    name: 'u3-default-pin-bills.reclass_vat_box: every existing workspace keeps leaving the VAT line of a supplier bill that moves to another account and naming it (name); in a new book the line goes along',
    apply: u3Pin('bills.reclass_vat_box'),
  },
  {
    generation: 81,
    name: 'a11-mail-connection: the mailbox a company sends from and its changes (made by the schema); no row changes. An older TILL would carry the mailbox into a backup or a copy, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 82,
    name: 'a07-kept-return: vat_return_kept (additive, made by the schema): the return as it was filed; no row changes. Periods sealed before it get their row at the open, with the figures of that day. An older TILL would mark a period filed without keeping its return, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 83,
    name: 'g22-own-steps, a04-opening-draft: checklist_own_step, checklist_run_own_step, checklist_item_note and opening_draft (additive, made by the schema): steps a company added to its lists, and an opening position somebody is typing; no row changes. An older TILL would close a month that an own step holds, so it does not open the book',
    apply: () => undefined,
  },
  {
    generation: 84,
    name: 'a47-prepayment-uses: supplier_prepayment names the bill it came from (source_bill_id), and its bank account is empty then; every row keeps its values. With it the write-off, the taking back of a refund or a loss, the francs of an Anzahlung in another currency and the Skonto per VAT code (additive, made by the schema). An older TILL would count a lost Anzahlung as open, so it does not open the book',
    apply: prepaymentFromBill,
  },
];
