/**
 * DOES THIS BOOKING HAVE ITS RECEIPT: the one answer the Journal, the MWST period check, the review and the Bank list
 * give (defect of 23.12.2026: a vendor bill with its PDF read «attached» in the Journal and «without receipt» in the
 * MWST check, because each reader kept its own list of places to look).
 *
 * TWO QUESTIONS, kept apart:
 *  - does it HAVE one? Answered here, once: `RECEIPT_PLACES` is the only list of the records whose files count, and
 *    `receiptEvidenceOf` says what stands as the receipt where no file does.
 *  - is one EXPECTED? Each page's own scope: the Journal marks by `ledger.receipt_expected`, the MWST check asks for
 *    every booking on the return, the Bank list for lines booked to accounts, the review for what came from outside.
 *
 * WHAT STANDS AS A RECEIPT, in this order: a file; the company's own sales document (an invoice or credit note TILL
 * issued is its own voucher); the bank statement (`STATEMENT_COVERS_SQL`); for a reversal, what the entry it takes back
 * stands on. The second and the fourth follow `ledger.receipt_without_file`.
 *
 * WHO READS WHAT. That a receipt is there, and how many, is a fact of the booking and is said to whoever reads the
 * booking. WHERE it hangs names another record, so `receiptPlacesOf` says of each place whether this seat may read it.
 *
 * §H-TENANT: every table below is bound to the workspace of the file or of the caller.
 */
import type { WorkspaceContext } from '../context.js';
import { STATEMENT_IS_VOUCHER_SQL } from '../accounts/accounts.js';
import { getSetting } from '../settings/settings.js';
import { IS_HEAD } from './head.js';

interface ReceiptPlace {
  /** The entity kind the files hang on. */
  kind: string;
  /** The read right the record's own verbs ask for: without it the place is counted and never named. */
  capability: 'read_sales' | 'read_books' | 'hr.read';
  /** The tables that tie the record to its entry; the first one is `r` and carries `workspace_id`. */
  from: string;
  entry: string;
  id: string;
  where?: string;
}

/**
 * The records a booking is made from whose own files are its receipts. The Journal's order: it is the order the places
 * are shown in. A bank line is reached by the entry its decision booked, else by the payment it booked.
 */
const RECEIPT_PLACES: readonly ReceiptPlace[] = [
  { kind: 'document', capability: 'read_sales', from: 'document r', entry: 'r.posted_entry_id', id: 'r.id' },
  { kind: 'vendor_bill', capability: 'read_books', from: 'vendor_bill r', entry: 'r.entry_id', id: 'r.id' },
  { kind: 'vendor_bill', capability: 'read_books', from: 'vendor_bill_correction r', entry: 'r.entry_id', id: 'r.vendor_bill_id' },
  { kind: 'bank_txn', capability: 'read_sales', from: 'bank_line_decision r', entry: 'r.entry_id', id: 'r.bank_txn_id', where: 'r.superseded_at IS NULL' },
  {
    kind: 'bank_txn',
    capability: 'read_sales',
    from: 'bank_line_decision r CROSS JOIN payment p ON p.id = r.payment_id AND p.workspace_id = r.workspace_id',
    entry: 'p.journal_entry_id',
    id: 'r.bank_txn_id',
    where: 'r.superseded_at IS NULL AND r.entry_id IS NULL',
  },
  { kind: 'payment', capability: 'read_sales', from: 'payment r', entry: 'r.journal_entry_id', id: 'r.id' },
  { kind: 'expense_claim', capability: 'hr.read', from: 'expense_claim r', entry: 'r.posted_entry_id', id: 'r.id' },
  // The files of an asset are the receipt of its purchase. A later cost, its sale or a depreciation has its own.
  { kind: 'asset', capability: 'read_books', from: 'asset_transaction r', entry: 'r.journal_entry_id', id: 'r.asset_id', where: "r.type IN ('acquisition', 'expensed')" },
];

/**
 * A record that NAMES its receipt file (A17 `receipt_ref`, E02 `receipt_document_id`). A pointer written since N02 files
 * the paper on the record as well; an older one only names it. The pointer is never taken back: move the paper to the
 * bill it belongs to, and the first bill still names it (critic of 23.12.2026). So a pointer counts only while the paper
 * it names was never filed anywhere (`NEVER_FILED`); once it was, where it hangs is the answer. It stands for the
 * paper's current version, and for nothing where the record already holds the same bytes.
 */
const RECEIPT_POINTERS: readonly { from: string; entry: string; file: string; holder: { kind: string; id: string } }[] = [
  { from: 'vendor_bill r', entry: 'r.entry_id', file: 'r.receipt_ref', holder: { kind: 'vendor_bill', id: 'r.id' } },
  // The entry of its correction stands on the same paper, as it does on the files of the bill (`RECEIPT_PLACES`).
  {
    from: 'vendor_bill_correction k CROSS JOIN vendor_bill r ON r.id = k.vendor_bill_id AND r.workspace_id = k.workspace_id',
    entry: 'k.entry_id',
    file: 'r.receipt_ref',
    holder: { kind: 'vendor_bill', id: 'r.id' },
  },
  {
    from: 'expense_line r CROSS JOIN expense_claim c ON c.id = r.claim_id AND c.workspace_id = r.workspace_id',
    entry: 'c.posted_entry_id',
    file: 'r.receipt_document_id',
    holder: { kind: 'expense_claim', id: 'c.id' },
  },
];

/** Never linked to a record: a file that was linked and let go again keeps who did it (`linked_by`). */
const NEVER_FILED = (f: string): string => `${f}.entity_kind IS NULL AND ${f}.linked_by IS NULL`;

/**
 * The FROM and WHERE of the papers records of one kind only name: `r` is the record's row, `f` the paper's current
 * version. Bound to the record's workspace.
 */
function namedPapersSql(p: (typeof RECEIPT_POINTERS)[number]): string {
  return `${p.from} CROSS JOIN stored_file named CROSS JOIN stored_file f
      WHERE named.id = ${p.file} AND named.workspace_id = r.workspace_id AND ${NEVER_FILED('named')}
        AND f.workspace_id = r.workspace_id AND ${NEVER_FILED('f')}
        AND f.id = (WITH RECURSIVE chain(id, step) AS (
              SELECT named.id, 0
              UNION ALL
              SELECT s.id, chain.step + 1 FROM chain CROSS JOIN stored_file s
               WHERE s.workspace_id = r.workspace_id AND s.supersedes_id = chain.id)
            SELECT id FROM chain ORDER BY step DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM stored_file h
                         WHERE h.workspace_id = r.workspace_id AND h.entity_kind = '${p.holder.kind}' AND h.entity_id = ${p.holder.id}
                           AND h.sha256 = f.sha256 AND ${IS_HEAD('h')})`;
}

/**
 * SQL: the ids of the papers the record `kind` + `idExpr` only names, or null for a kind that names none. The record's
 * own file list shows them (`listLinkedFiles`), so whatever counts here can be opened there.
 */
export function NAMED_PAPERS_SQL(kind: string, idExpr: string, wsExpr: string): string | null {
  const p = RECEIPT_POINTERS.find((x) => x.holder.kind === kind);
  return p === undefined ? null : `SELECT f.id FROM ${namedPapersSql(p)} AND r.workspace_id = ${wsExpr} AND ${p.holder.id} = ${idExpr}`;
}

/**
 * SQL: every (ws, entry_id, file_id) where the current version of a file is a receipt of an entry. A file can come
 * twice (a bill and its correction on one entry, two lines of a claim naming one paper), so a reader counts DISTINCT
 * file ids. Driven from the files, whose index and the records' own keys carry it: `document`, `vendor_bill` and
 * `payment` have no index on their entry. `ws` narrows it to one workspace; without it the rows of every workspace
 * come, each saying whose it is.
 */
function entryReceiptsSql(ws?: string): string {
  const own = ws === undefined ? '' : ` AND f.workspace_id = ${ws}`;
  const head = `${IS_HEAD('f')}${own}`;
  return [
    `SELECT f.workspace_id AS ws, f.entity_id AS entry_id, f.id AS file_id FROM stored_file f
      WHERE f.entity_kind = 'journal_entry' AND f.entity_id IS NOT NULL AND ${head}`,
    ...RECEIPT_PLACES.map(
      (p) => `SELECT f.workspace_id, ${p.entry}, f.id FROM stored_file f CROSS JOIN ${p.from}
      WHERE f.entity_kind = '${p.kind}' AND ${p.id} = f.entity_id AND r.workspace_id = f.workspace_id
        AND ${p.entry} IS NOT NULL${p.where === undefined ? '' : ` AND ${p.where}`} AND ${head}`,
    ),
    ...RECEIPT_POINTERS.map(
      (p) => `SELECT f.workspace_id, ${p.entry}, f.id FROM ${namedPapersSql(p)}
        AND ${p.entry} IS NOT NULL${ws === undefined ? '' : ` AND r.workspace_id = ${ws}`}`,
    ),
  ].join('\n UNION ALL ');
}

/**
 * SQL, true when the bank line `lineExpr` holds a receipt: a file on the line itself, or any receipt of the entry
 * `entryExpr` its decision booked. Always 1 or 0, so it can stand under a NOT. The set of receipted entries is read once
 * per statement, not once per line. The CASE is what keeps that true under a NOT: SQLite turns a bare `NOT (... IN ...)`
 * into NOT IN and then walks the whole set for a NULL at every line (measured with 5'000 lines: 1'100 ms, not 17).
 */
export function LINE_HAS_RECEIPT_SQL(lineExpr: string, entryExpr: string, wsExpr: string): string {
  return `(CASE WHEN EXISTS (
        SELECT 1 FROM stored_file lf
         WHERE lf.workspace_id = ${wsExpr} AND ${IS_HEAD('lf')} AND lf.entity_kind = 'bank_txn' AND lf.entity_id = ${lineExpr})
      OR (${entryExpr} IS NOT NULL AND (${wsExpr}, ${entryExpr}) IN (SELECT er.ws, er.entry_id FROM (${entryReceiptsSql()}) er)) THEN 1 ELSE 0 END)`;
}

/**
 * D142 amendment (owner, 28.09.2026): SQL, true when every leg of the booking entry `entryExpr` other than
 * the line's Bankkonto leg sits on an account whose voucher is the bank statement ("Beleg = Kontoauszug").
 * Such a line needs no Beleg of its own; a split with one unflagged leg still does. Tenant-bound through
 * the entry and the account.
 */
export function STATEMENT_COVERS_SQL(entryExpr: string, bankAccountExpr: string, wsExpr: string): string {
  return `(${entryExpr} IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM journal_line sjl
        JOIN journal_entry sje ON sje.id = sjl.entry_id AND sje.workspace_id = ${wsExpr}
        JOIN account sa ON sa.id = sjl.account_id AND sa.workspace_id = ${wsExpr}
        JOIN bank_account sba ON sba.workspace_id = ${wsExpr} AND sba.id = ${bankAccountExpr}
       WHERE sjl.entry_id = ${entryExpr} AND sjl.account_id != sba.ledger_account_id
         AND NOT ${STATEMENT_IS_VOUCHER_SQL('sa')}))`;
}

const IDS = '(SELECT value FROM json_each(@ids))';

/** The receipt files of each entry (current versions, each once), oldest first. An entry without one is absent. */
export function receiptFilesOf(ctx: WorkspaceContext, entryIds: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (entryIds.length === 0) return out;
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT x.entry_id, x.file_id FROM (${entryReceiptsSql('@ws')}) x
         JOIN stored_file s ON s.id = x.file_id AND s.workspace_id = @ws
        WHERE x.entry_id IN ${IDS} ORDER BY s.created_at, s.rowid`,
    )
    .all({ ws: ctx.workspaceId, ids: JSON.stringify(entryIds) }) as { entry_id: string; file_id: string }[];
  for (const r of rows) {
    const held = out.get(r.entry_id);
    if (held === undefined) out.set(r.entry_id, [r.file_id]);
    else held.push(r.file_id);
  }
  return out;
}

/** The places an entry's receipts may hang on: the entry itself, then the records it was booked from this seat may read. */
export function receiptPlacesOf(ctx: WorkspaceContext, entryId: string): { kind: string; id: string }[] {
  const out = [{ kind: 'journal_entry', id: entryId }];
  for (const p of RECEIPT_PLACES) {
    if (!ctx.capabilities.assert(p.capability).ok) continue;
    const rows = ctx.store.db
      .prepare(`SELECT ${p.id} AS id FROM ${p.from} WHERE r.workspace_id = @ws AND ${p.entry} = @entry${p.where === undefined ? '' : ` AND ${p.where}`}`)
      .all({ ws: ctx.workspaceId, entry: entryId }) as { id: string }[];
    for (const { id } of rows) if (!out.some((o) => o.kind === p.kind && o.id === id)) out.push({ kind: p.kind, id });
  }
  return out;
}

/** `ledger.receipt_without_file`: what stands as a receipt although no file hangs on it. */
export type ReceiptWithoutFile = 'documents_and_reversals' | 'documents' | 'none';

export function receiptWithoutFile(ctx: WorkspaceContext): { ownDocuments: boolean; reversals: boolean } {
  const value = getSetting<ReceiptWithoutFile>(ctx, 'ledger.receipt_without_file');
  return { ownDocuments: value !== 'none', reversals: value === 'documents_and_reversals' };
}

/** What stands as an entry's receipt, or null when nothing does. */
export type ReceiptStands = 'file' | 'document' | 'statement' | 'reversal' | null;

/** The period being filed, first and last day. */
export interface ReceiptPeriod {
  start: string;
  end: string;
}

export interface ReceiptEvidence {
  /** Current versions of the files that are its receipts. */
  count: number;
  stands: ReceiptStands;
}

/**
 * What stands as the receipt of each entry.
 *
 * REVERSALS. An entry and the reversal that takes it back cancel within one `period`, and neither asks. Across periods
 * each stands on its own return, whichever comes first (a reversal without a date is booked today, so the void of a bill
 * dated ahead comes BEFORE it): the entry still asks on its return, and the reversal, which changes the tax of the other
 * one, stands on what the FIRST entry of its chain stands on. So one paper settles both, and a reversal of a booking nobody can prove asks too. A reversal can itself be reversed,
 * and the first entry then stands again: an entry that puts another one back in needs what that one needs. Without a
 * `period` every reversal counts, whatever its day.
 */
export function receiptEvidenceOf(ctx: WorkspaceContext, entryIds: readonly string[], opts: { period?: ReceiptPeriod } = {}): Map<string, ReceiptEvidence> {
  const out = new Map<string, ReceiptEvidence>();
  if (entryIds.length === 0) return out;
  const { ownDocuments, reversals } = receiptWithoutFile(ctx);
  const chain = reversals ? reversalChain(ctx, entryIds, opts.period) : null;
  const asked = [...new Set([...entryIds, ...(chain?.roots ?? [])])];
  const files = receiptFilesOf(ctx, asked);
  const bound = { ws: ctx.workspaceId, ids: JSON.stringify(asked) };
  const idsOf = (sql: string): Set<string> => new Set((ctx.store.db.prepare(sql).all(bound) as { id: string }[]).map((r) => r.id));
  const issued = ownDocuments ? idsOf(`SELECT posted_entry_id AS id FROM document WHERE workspace_id = @ws AND posted_entry_id IN ${IDS}`) : new Set<string>();
  const covered = idsOf(
    `SELECT d.entry_id AS id FROM bank_line_decision d
       JOIN bank_txn t ON t.id = d.bank_txn_id AND t.workspace_id = d.workspace_id
      WHERE d.workspace_id = @ws AND d.entry_id IN ${IDS} AND d.superseded_at IS NULL AND d.target_kind = 'accounts'
        AND ${STATEMENT_COVERS_SQL('d.entry_id', 't.bank_account_id', 't.workspace_id')}`,
  );
  const own = (id: string): ReceiptStands => (files.has(id) ? 'file' : issued.has(id) ? 'document' : covered.has(id) ? 'statement' : null);
  for (const id of entryIds) {
    let stands = own(id);
    if (stands === null && chain !== null) {
      const root = chain.rootOf.get(id);
      if (chain.cancels.has(id) || chain.takenBack(id) || (root !== undefined && own(root) !== null)) stands = 'reversal';
    }
    out.set(id, { count: files.get(id)?.length ?? 0, stands });
  }
  return out;
}

interface ReversalChain {
  /** The reversals that take out a figure of the same period. */
  cancels: ReadonlySet<string>;
  /** Each reversal with the first entry of its chain. */
  rootOf: ReadonlyMap<string, string>;
  roots: readonly string[];
  /** Does a reversal of this entry, dated in the period, stand? */
  takenBack: (entryId: string) => boolean;
}

function reversalChain(ctx: WorkspaceContext, entryIds: readonly string[], period: ReceiptPeriod | undefined): ReversalChain {
  const bound = { ws: ctx.workspaceId, ids: JSON.stringify(entryIds) };
  const from = period?.start ?? '';
  const to = period?.end ?? '9999-12-31';
  // Up: how many reversals lie between an entry and the first one of its chain, and the day of the one it reverses.
  const up = ctx.store.db
    .prepare(
      `WITH RECURSIVE up(id, at, depth) AS (
         SELECT e.id, e.id, 0 FROM journal_entry e WHERE e.workspace_id = @ws AND e.id IN ${IDS} AND e.reverses_entry_id IS NOT NULL
         UNION
         SELECT up.id, e.reverses_entry_id, up.depth + 1 FROM up CROSS JOIN journal_entry e
          WHERE e.id = up.at AND e.workspace_id = @ws AND e.reverses_entry_id IS NOT NULL
       )
       SELECT up.id, up.at AS root, MAX(up.depth) AS depth,
              (SELECT p.date FROM journal_entry e JOIN journal_entry p ON p.id = e.reverses_entry_id AND p.workspace_id = e.workspace_id
                WHERE e.id = up.id AND e.workspace_id = @ws) AS taken
         FROM up GROUP BY up.id`,
    )
    .all(bound) as { id: string; root: string; depth: number; taken: string | null }[];
  const cancels = new Set<string>();
  const rootOf = new Map<string, string>();
  for (const r of up) {
    if (r.depth === 0) continue;
    rootOf.set(r.id, r.root);
    if (r.depth % 2 === 1 && r.taken !== null && r.taken >= from && r.taken <= to) cancels.add(r.id);
  }
  // Down: the posted reversals under the entries asked about, dated in the period.
  const down = ctx.store.db
    .prepare(
      `WITH RECURSIVE down(id, origin) AS (
         SELECT r.id, r.reverses_entry_id FROM journal_entry r
          WHERE r.workspace_id = @ws AND r.reverses_entry_id IN ${IDS} AND r.status = 'posted' AND r.date BETWEEN @from AND @to
         UNION
         SELECT r.id, r.reverses_entry_id FROM down CROSS JOIN journal_entry r
          WHERE r.workspace_id = @ws AND r.reverses_entry_id = down.id AND r.status = 'posted' AND r.date BETWEEN @from AND @to
       )
       SELECT id, origin FROM down`,
    )
    .all({ ...bound, from, to }) as { id: string; origin: string }[];
  const by = new Map<string, string[]>();
  for (const r of down) by.set(r.origin, [...(by.get(r.origin) ?? []), r.id]);
  const takenBack = (id: string): boolean => (by.get(id) ?? []).some((r) => !takenBack(r));
  return { cancels, rootOf, roots: [...rootOf.values()], takenBack };
}
