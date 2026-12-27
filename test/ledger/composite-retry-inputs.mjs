/**
 * A24 US-A24.84 (SR-B): the inputs of the composite retry walk (`composite-refusal-retry.test.mjs`).
 *
 * The walk needs one valid call per write verb that posts. It does not invent them: it reuses the conformance
 * contract's `SCENARIOS` (one valid call per write verb, held complete by the conformance gate), runs each once in a
 * throwaway world, and keeps the verbs whose call posted a journal entry, with the months those entries are dated
 * in. A verb registered next month with a scenario that posts is walked with no edit here.
 *
 * Fixtures are the conformance contract's, synthetic by construction (invented names, the SIX sample IBANs).
 */

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { INNER_SCOPE_SEPARATOR } from '../../dist/core/store/sqlite-store.js';
import { K1_INTERNAL_POST_SCOPES, YEAR_CLOSE_POST_SCOPE } from '../../dist/core/ledger/postEntry.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';
import { manualPost } from '../api/support.mjs';

/** Every engine-internal posting scope: the walk must reach each one (the completeness rule). */
export const INTERNAL_POST_SCOPES = Object.freeze([YEAR_CLOSE_POST_SCOPE, ...K1_INTERNAL_POST_SCOPES]);

/**
 * The composites that REPORT a row they cannot book instead of refusing the call (US-A24.84 rule 4, D278: the
 * default is today's behaviour). Under a period lock such a call answers ok and names the row's code; its key keeps
 * that answer, and the post after the unlock comes under a new key: the same call, or the named step (`BOOKED_BY_STEP`). A posting rule's abort still stops
 * them whole (the second walk). Closed list: any other verb that answers ok under the lock without posting fails.
 */
export const PER_ROW_REPORTERS = Object.freeze({
  import_cash_book: 'a cash book import reports a row it cannot book (`skipped`, with the row code) and books the rest',
  import_settlement: 'a settlement import reports an event it cannot book (`outcome: refused`, with the code) and books the rest',
  pull_settlement: 'a settlement feed pull hands its events to the settlement import (`import`, the same per-event report): a refused event is `outcome: refused` with the code, and a later pull books it',
  answer_settlement_sale: 'the word about single sales is kept, and each sale the books refuse is NAMED (`refused`, with the code): the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  answer_settlement_rows: 'the rows taken in are kept, and each one the books refuse is NAMED (`refused`): the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  state_settlement_reading: 'the word about a reading is kept, and each row the books refuse is NAMED (`refused`): the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  state_settlement_numbers: 'the word about the numbers of a source is kept, and each sale the books refuse is NAMED (`refused`): the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  state_settlement_pair: 'the word about two sources is kept, and each sale the books refuse is NAMED (`refused`): the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  book_settlement_sales: 'the booking step names each sale the books refuse (`refused`) and books the others: the refused sale stays shown as answered and not booked (`settlement_pair_questions`, toBook) until `book_settlement_sales` books it (A43 §2d)',
  issue_dunning_run: 'a dunning run whose fee month is locked skips the fee and NAMES it (`feeSkippedReason: period_locked`, `src/core/dunning/run.ts:882-903`, §H-PERIOD by design) and still issues the run under its key; the fee posts through a later call under a new key',
  expense_claim_approve_many: 'a bulk approval reports each claim (`results[i]`, "one refusal never stops the others", `src/core/hr/claimViews.ts:80`) under one memo for the whole call, as the imports do',
});

/**
 * The acts whose word stands although the books refused its sale: the retry after the unlock is the named step
 * (`book_settlement_sales`, A43 §2d) on what `settlement_pair_questions` shows as answered and not booked. It must
 * show exactly one such line and post exactly what the act's own clean call posts. Closed list.
 */
export const BOOKED_BY_STEP = Object.freeze(['state_settlement_reading', 'answer_settlement_rows', 'state_settlement_numbers', 'state_settlement_pair']);

/** The named step for what the act left answered and not booked, under `idempotencyKey`. */
export function stepInput(w, idempotencyKey) {
  const shown = getAction('settlement_pair_questions').run(w.fx.deps, { workspaceId: w.fx.workspaceId });
  if (shown.ok !== true || shown.toBook.length !== 1) throw new Error(`exactly one line answered and not booked, got ${JSON.stringify(shown.toBook ?? shown)}`);
  const [{ system, processor, what, events, amountMinor }] = shown.toBook;
  return { workspaceId: w.fx.workspaceId, system, processor, what, expect: { events, amountMinor }, idempotencyKey };
}

/**
 * What a per-row reporter MAY write under a total lock besides its memo (`idempotency`, `idempotency_args`): the
 * tables its report and the locked row's setup commit inside the memo, read from the verbs' code (`entries.ts:293-301`
 * writes the register, its reasons and the cash account before the post; the settlement import keeps its feed rows;
 * the dunning run freezes its run and items). Any journal or other table outside this list is a booking that leaked.
 */
export const PER_ROW_WRITES = Object.freeze({
  import_cash_book: ['cash_reason', 'cash_register', 'account'],
  import_settlement: ['settlement_feed_event', 'settlement_feed_flag', 'settlement_feed_outcome', 'settlement_event_document'],
  pull_settlement: ['settlement_feed_event', 'settlement_feed_flag', 'settlement_feed_outcome', 'settlement_event_document', 'settlement_feed_payout_ref', 'settlement_pull'],
  answer_settlement_sale: ['audit_head', 'audit_log', 'settlement_feed_outcome', 'settlement_sale_answer'],
  answer_settlement_rows: ['settlement_feed_event', 'settlement_feed_flag', 'settlement_feed_outcome', 'settlement_event_document', 'settlement_reading_row'],
  state_settlement_reading: ['audit_head', 'audit_log', 'settlement_feed_event', 'settlement_feed_flag', 'settlement_feed_outcome', 'settlement_event_document', 'settlement_reading_row', 'settlement_source_statement'],
  state_settlement_numbers: ['audit_head', 'audit_log', 'settlement_feed_outcome', 'settlement_source_statement'],
  state_settlement_pair: ['audit_head', 'audit_log', 'settlement_feed_outcome', 'settlement_source_statement'],
  book_settlement_sales: ['settlement_feed_outcome'],
  issue_dunning_run: ['dunning_item', 'dunning_run'],
  expense_claim_approve_many: [],
});

/** The memo's own tables: every verb's call may write these. */
export const MEMO_TABLES = Object.freeze(['idempotency', 'idempotency_args']);

/**
 * The verbs whose refusal for a locked month is their OWN code, not `period_locked` itself (the walk's "the
 * verb's own refusal code"). Closed list, each with the exact code, and the cause it must carry where it wraps one.
 */
export const LOCK_ANSWERS = Object.freeze({
  asset_import: {
    code: 'import_row_failed',
    cause: 'period_locked',
    reason: 'an asset import refuses whole and names the row and its cause (`{ index, number, cause }`)',
  },
  vat_settlement_post: {
    code: 'period_not_filed',
    cause: undefined,
    reason:
      'the settlement posts into a month its filing locked (`reason: vat_filed`) and honours only a year-close seal, which can only take that lock\'s place (`period_lock` PRIMARY KEY (workspace_id, period)): the sealed month is no longer filed. The rule walk covers its posting',
  },
});

/**
 * The verbs that write journal rows but POST nothing: the walk's subject is a posting, so they are not walked.
 * Closed list, held true both ways by the walk's own test: every verb whose scenario wrote only drafts is named
 * here, and every name here still writes only drafts (an exemption cannot hide a post, nor go stale).
 */
export const NO_POSTING = Object.freeze({
  save_draft: 'saves a DRAFT (`journal_entry.status = draft`): nothing is in the books, no period lock or posting rule applies, and the post that follows is `post_draft` or `post_entry`, which the walk covers',
});

/**
 * The verbs that create the book they post into: a period lock is a row of that book (`period_lock.workspace_id`
 * REFERENCES `workspace(id)`), so no lock can exist before the call and the lock walk cannot arrange one. The rule
 * walk still covers them. Closed list, held true by the walk's own test: each name posts only into a book absent
 * from the fresh world, and any other verb whose posts land in a book that does not yet exist fails the lock walk.
 */
export const CREATES_ITS_BOOK = Object.freeze({
  create_demo_workspace: 'mints a NEW demo workspace and posts its sample invoices into it (`createDemoWorkspace`, `src/core/onboarding/demo.ts:90`); the book, and so any lock on it, is born inside the call',
});

/**
 * Arrangements the walk adds to a conformance scenario so that its call POSTS (an engine-internal scope a fixture
 * must reach, the completeness rule). Run before the scenario, in the same fresh world.
 */
export const WALK_SETUP = Object.freeze({
  // The conformance book has no profit and loss in 2026, so `close_year` closes it with nothing to post
  // (`closingEntryId: null`) and `close_year_internal` is never reached. One expense entry gives it a result.
  // `issue_dunning_run` posts a fee only when a level books one (`bookFee`); the conformance scenario's config books
  // none, so the walk would never reach the fee's posting (and the run's skip under a lock, `run.ts:892-898`).
  issue_dunning_run: (fx) => {
    const cfg = fx.call('set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3600') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'sr-b-dunning-cfg',
    });
    if (cfg.ok !== true) throw new Error(`the issue_dunning_run fee config did not save: ${JSON.stringify(cfg)}`);
  },
  close_year: (fx) => {
    const seeded = fx.call('post_entry', manualPost(fx.accId, 'sr-b-close-year-seed'));
    if (seeded.ok !== true) throw new Error(`the close_year seed did not post: ${JSON.stringify(seeded)}`);
  },
});

/** A fresh world for `verb`: the conformance fixture, the walk's arrangement, the scenario's setup run, and its input. */
export function world(verb) {
  const fx = fixture();
  WALK_SETUP[verb]?.(fx);
  const input = SCENARIOS[verb](fx);
  const run = (given = input) => getAction(verb).run(seatFor(fx, verb), given);
  return { fx, input, run, db: fx.deps.store.db };
}

const maxEntryRowid = (db) => db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM journal_entry').get().n;

/**
 * The journal entries POSTED since `rowid` (any workspace: a verb may act in a book it creates). A draft is not a
 * posting (`NO_POSTING`), so it is not counted: neither as a verb's post nor as a retry's.
 */
export function entriesSince(db, rowid) {
  return db
    .prepare("SELECT id, workspace_id AS workspaceId, date FROM journal_entry WHERE rowid > ? AND status <> 'draft' ORDER BY rowid")
    .all(rowid);
}

/** The journal rows of any status written since `rowid`, for the `NO_POSTING` check. */
const rowsSince = (db, rowid) => db.prepare('SELECT status FROM journal_entry WHERE rowid > ?').all(rowid);

/** Whether `workspaceId` is a book of the world (the period lock's foreign key). */
export function bookExists(db, workspaceId) {
  return db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) !== undefined;
}

export { maxEntryRowid };

/**
 * The walked verbs: every write verb whose scenario carries an idempotency key and whose call posted at least
 * one journal entry, each with the months (`YYYY-MM`) and workspaces of the entries it posted. Computed once.
 */
let discovered;
export function postingVerbs() {
  discovered ??= discover();
  return discovered.posting;
}

/** The write verbs whose scenario wrote journal rows, every one a draft: the set `NO_POSTING` must name. */
export function draftOnlyVerbs() {
  discovered ??= discover();
  return discovered.draftOnly;
}

function discover() {
  const out = [];
  const draftOnly = [];
  for (const action of ACTIONS.filter((a) => a.kind === 'write')) {
    const scenario = SCENARIOS[action.name];
    if (scenario === undefined) continue;
    let w;
    try {
      w = world(action.name);
    } catch (e) {
      // A scenario that cannot be built is a verb the walk would silently skip: fail loudly, naming it.
      throw new Error(`composite walk discovery: the scenario of ${action.name} cannot be built: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      if (typeof w.input.idempotencyKey !== 'string' || w.input.idempotencyKey.length === 0) continue;
      const from = maxEntryRowid(w.db);
      const first = w.run();
      // A write scenario that answers not-ok is a broken scenario too (the conformance gate asserts ok).
      if (first.ok !== true) throw new Error(`composite walk discovery: the scenario of ${action.name} answers not ok: ${JSON.stringify(first).slice(0, 300)}`);
      const posted = entriesSince(w.db, from);
      if (posted.length === 0) {
        const rows = rowsSince(w.db, from);
        if (rows.length > 0 && rows.every((r) => r.status === 'draft')) draftOnly.push(action.name);
        continue;
      }
      const locks = [...new Set(posted.map((e) => `${e.workspaceId}\u0000${e.date.slice(0, 7)}`))].map((s) => {
        const [workspaceId, month] = s.split('\u0000');
        return { workspaceId, month };
      });
      out.push({ verb: action.name, locks, posts: posted.length });
    } finally {
      w.fx.deps.store.close();
    }
  }
  return { posting: out, draftOnly };
}

/**
 * Lock the months a verb posts into: a HARD lock with the year-close seal's reason, the one lock every posting
 * source honours (`previewPostingLines`: a close entry and the MWST settlement post over a soft or filing lock, never
 * into a year-close seal). Written to `period_lock` directly, because `unlock_period` refuses a seal by design and the
 * walk must lift it again. The lock is the test's own state, set before the first snapshot and lifted after the second.
 * A month the scenario had already locked (a filing lock) keeps its row aside: `unlock` puts it back as it was.
 * Returns that set-aside state.
 */
export function lock(db, locks) {
  const prior = db.prepare('SELECT * FROM period_lock WHERE workspace_id = ? AND period = ?');
  const saved = locks.map((l) => prior.get(l.workspaceId, l.month)).filter((r) => r !== undefined);
  const put = db.prepare(
    "INSERT OR REPLACE INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, ?, 'hard', '2026-07-16T00:00:00.000Z', 'sr-b-walk', 'year_close')",
  );
  for (const l of locks) put.run(l.workspaceId, l.month);
  return saved;
}

/** Lift what `lock` set, and put back the rows it set aside. */
export function unlock(db, locks, saved = []) {
  const del = db.prepare('DELETE FROM period_lock WHERE workspace_id = ? AND period = ?');
  for (const l of locks) del.run(l.workspaceId, l.month);
  const put = db.prepare('INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, ?, ?, ?, ?, ?)');
  for (const r of saved) put.run(r.workspace_id, r.period, r.kind, r.locked_at, r.locked_by, r.reason);
}

/** Every idempotency scope recorded in the world, the innermost segment of each (`<composite>>scope` -> `scope`). */
export function recordedScopes(db) {
  return db
    .prepare('SELECT DISTINCT verb FROM idempotency')
    .all()
    .map((r) => r.verb.split(INNER_SCOPE_SEPARATOR).at(-1));
}

/** The whole database, table by table (the conformance gate's snapshot), for "the refusal wrote nothing". */
export function snapshotByTable(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const t of tables) out[t] = JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all());
  return out;
}

/** The tables whose rows differ between two snapshots. */
export function changedTables(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((n) => before[n] !== after[n]).sort();
}
