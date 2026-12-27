/**
 * `exchange_rate_correct` (G22 §11.5, D315): change or take back a rate a PERSON typed, while nothing has used it.
 *
 * `record_exchange_rate` stays write-once: a stored rate may have priced a posting, and a posting's rate never changes
 * under it. This verb opens the one gap that costs nothing: a manual rate no record of the book carries. "Used" is
 * read from the records themselves, on the side of refusing: the same currency at the same rate anywhere counts, also
 * where that rate was typed by hand, and so does a revaluation of a period end the rate can have priced (its entries
 * are in the base currency and carry no rate) or an agent's proposal in that currency that still waits. A day in a locked period is closed for its rates too.
 *
 * Every change is a row in `exchange_rate_change`, append-only: old value, new value, who, when.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { tillTables } from '../store/schemaShape.js';
import { revaluesAfterReversal } from './revaluation.js';
import { typedRateWarnings } from './typedRate.js';
import { formatRate, parseRate, RATE_DECIMALS, RATE_MAX_SCALED } from './rateMath.js';

/**
 * Every column of the schema that stamps an applied rate. `currency` null: the row names no currency of its own, so an
 * equal rate alone counts as used. `RATE_STAMP_EXEMPT` holds the rest; a test reads the schema and fails on a column in
 * neither. `live`: which rows still stand on the rate, where a table keeps the ones taken back.
 */
export const RATE_STAMPS: readonly { readonly table: string; readonly rate: string; readonly currency: string | null; readonly live?: string }[] = [
  { table: 'document', rate: 'migrated_fx_rate', currency: 'currency', live: "status <> 'cancelled'" },
  { table: 'payment', rate: 'fx_rate', currency: 'currency' },
  { table: 'vendor_bill', rate: 'fx_rate', currency: 'currency' },
  { table: 'vendor_credit', rate: 'fx_rate', currency: 'currency' },
  { table: 'supplier_prepayment', rate: 'fx_rate', currency: 'currency' },
  { table: 'project', rate: 'fx_rate', currency: 'currency' },
  { table: 'deal', rate: 'fx_rate', currency: 'currency' },
  { table: 'sales_order', rate: 'fx_rate', currency: 'currency' },
  { table: 'so_line', rate: 'fx_rate', currency: null },
  { table: 'purchase_order', rate: 'fx_rate', currency: 'currency' },
  { table: 'po_amendment', rate: 'fx_rate', currency: null },
  { table: 'expense_line', rate: 'fx_rate', currency: 'currency' },
  { table: 'retainer_draws', rate: 'fx_rate', currency: 'currency' },
  { table: 'remittance_advice', rate: 'fx_rate', currency: 'currency' },
  { table: 'remittance_advice_line', rate: 'fx_rate', currency: 'currency' },
  { table: 'asset', rate: 'purchase_fx_rate', currency: 'purchase_currency' },
  { table: 'goods_receipt_doc_line', rate: 'fx_rate', currency: null },
  { table: 'landed_cost_voucher', rate: 'fx_rate', currency: 'currency' },
  { table: 'cash_takings', rate: 'fx_rate', currency: null },
];

/** `journal_line` is asked through its entry (it carries no workspace); the bank's own stated rates came from no row here. */
export const RATE_STAMP_EXEMPT: readonly string[] = ['journal_line.fx_rate', 'bank_txn_fact.fx_rate', 'bank_txn_fact.fx_effective_rate'];

const TAKEN_OVER =
  'an open item taken over from another system stands at this rate: if the rate is wrong, reverse its payments, cancel that open item, correct the rate, and import the item again under another number';

interface RateRow {
  id: string;
  base_currency: string;
  quote_currency: string;
  rate: string;
  as_of: string;
  source: string;
}

/** Does a waiting proposal name, by its id, a record this book holds in the currency? Every table that states one is asked. §H-TENANT. */
function namedByCard(ctx: WorkspaceContext, currency: string): boolean {
  const db = ctx.store.db;
  const cards = db
    .prepare("SELECT payload_json FROM agent_action WHERE workspace_id = ? AND status = 'pending' AND committed_at IS NULL")
    .all(ctx.workspaceId) as { payload_json: string }[];
  const named = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') named.add(value);
    else if (typeof value === 'object' && value !== null) Object.values(value).forEach(walk);
  };
  for (const c of cards) walk(JSON.parse(c.payload_json));
  if (named.size === 0) return false;
  const stated: { tbl: string; col: string }[] = [];
  for (const tbl of tillTables(db)) {
    if (tbl === 'exchange_rate' || tbl === 'exchange_rate_change') continue;
    const columns = (db.pragma(`table_info(${JSON.stringify(tbl)})`) as { name: string }[]).map((c) => c.name);
    if (!columns.includes('id') || !columns.includes('workspace_id')) continue;
    for (const col of columns) if (/currency$/i.test(col)) stated.push({ tbl, col });
  }
  const ids = JSON.stringify([...named]);
  return stated.some(
    ({ tbl, col }) => db.prepare(`SELECT 1 FROM "${tbl}" WHERE workspace_id = ? AND "${col}" = ? AND id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(ctx.workspaceId, currency, ids) !== undefined,
  );
}

/** §H-TENANT on every read. Names the first record that carries the rate, null when none does. */
function usedBy(ctx: WorkspaceContext, row: RateRow): string | null {
  const db = ctx.store.db;
  const line = db
    .prepare(
      `SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.currency = ? AND l.fx_rate = ? LIMIT 1`,
    )
    .get(ctx.workspaceId, row.base_currency, row.rate);
  if (line !== undefined) return 'journal_line';
  // A daily rate reaches a closing day by seven days and a monthly one its month (`resolveFxRate`), so 31 days cover both.
  // A reversed revaluation no longer stands on its rate, and correcting that rate is what a new one is for.
  const run = db
    .prepare(`SELECT 1 FROM fx_revaluation WHERE workspace_id = ? AND period_end >= ? AND period_end <= date(?, '+31 days') ${revaluesAfterReversal(ctx) ? 'AND reversed_at IS NULL' : ''} LIMIT 1`)
    .get(ctx.workspaceId, row.as_of, row.as_of);
  if (run !== undefined) return 'fx_revaluation';
  // A proposal that waits for a person was drafted at this rate, and nobody approves other figures than its card shows: it
  // is decided first. What names the currency counts, a waiting revaluation, which names only its day, and a proposal that
  // names a record held in the currency (a bank line, a bill) by its id.
  const card = db
    .prepare(
      `SELECT 1 FROM agent_action
        WHERE workspace_id = ? AND status = 'pending' AND committed_at IS NULL
          AND (instr(payload_json || COALESCE(pin_json, ''), ?) > 0 OR action_tool = 'post_fx_revaluation') LIMIT 1`,
    )
    .get(ctx.workspaceId, `"${row.base_currency}"`);
  if (card !== undefined || namedByCard(ctx, row.base_currency)) return 'agent_action';
  for (const s of RATE_STAMPS) {
    const live = s.live === undefined ? '' : ` AND ${s.live}`;
    const hit =
      s.currency === null
        ? db.prepare(`SELECT 1 FROM ${s.table} WHERE workspace_id = ? AND ${s.rate} = ?${live} LIMIT 1`).get(ctx.workspaceId, row.rate)
        : db.prepare(`SELECT 1 FROM ${s.table} WHERE workspace_id = ? AND ${s.currency} = ? AND ${s.rate} = ?${live} LIMIT 1`).get(ctx.workspaceId, row.base_currency, row.rate);
    if (hit !== undefined) return s.table;
  }
  return null;
}

export interface CorrectExchangeRateInput {
  rateId: string;
  /** The new rate as a decimal string, or `null` to take the rate back. */
  rate: string | null;
  idempotencyKey: string;
}

export function correctExchangeRate(ctx: WorkspaceContext, input: CorrectExchangeRateInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey') ?? requireString(input.rateId, 'rateId');
  if (guard) return guard;
  const scaled = input.rate === null ? null : typeof input.rate === 'string' ? parseRate(input.rate) : null;
  if (input.rate !== null && scaled === null) {
    return err('invalid_input', { field: 'rate', reason: `null, or a positive decimal string with at most ${RATE_DECIMALS} places and no larger than ${formatRate(RATE_MAX_SCALED)}` });
  }
  // The answer of a finished call comes first: a rate that was taken back is no longer there to be judged again.
  const done = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'exchange_rate_correct');
  if (done !== undefined) return done;

  // Judged under the write lock: whatever the other process on this file booked at the rate meanwhile counts as its use.
  return ctx.store.tx(() => {
    const meanwhile = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'exchange_rate_correct');
    if (meanwhile !== undefined) return meanwhile;
    const row = ctx.store.db
      .prepare('SELECT id, base_currency, quote_currency, rate, as_of, source FROM exchange_rate WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.rateId) as RateRow | undefined;
    if (row === undefined) return err('not_found', { rateId: input.rateId });
    if (row.source !== 'manual') return err('rate_not_manual', { rateId: row.id, source: row.source, reason: 'an imported rate is the published figure: record your own under source manual' });
    const next = scaled === null ? null : formatRate(scaled);
    const answer = { rateId: row.id, baseCurrency: row.base_currency, asOf: row.as_of, rate: next, previousRate: row.rate };
    if (next !== row.rate) {
      const open = ctx.periods.assertOpen(row.as_of);
      if (!open.ok) return open;
      const user = usedBy(ctx, row);
      if (user !== null) return err('rate_in_use', { rateId: row.id, usedBy: user, storedRate: row.rate, reason: user === 'document' ? TAKEN_OVER : 'a record of the book already carries this rate: record the right one under another day' });
    }

    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'exchange_rate_correct', () => {
      if (next === row.rate) return ok(answer);
      const at = ctx.clock.now();
      if (scaled === null) ctx.store.db.prepare('DELETE FROM exchange_rate WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
      else ctx.store.db.prepare('UPDATE exchange_rate SET rate = ?, rate_scaled = ? WHERE workspace_id = ? AND id = ?').run(next, scaled, ctx.workspaceId, row.id);
      ctx.store.db
        .prepare(
          `INSERT INTO exchange_rate_change (id, workspace_id, rate_id, base_currency, quote_currency, as_of, old_rate, new_rate, changed_at, changed_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('fxchange'), ctx.workspaceId, row.id, row.base_currency, row.quote_currency, row.as_of, row.rate, next, at, ctx.actor);
      ctx.audit.record({ entityKind: 'exchange_rate', entityId: row.id, action: next === null ? 'withdraw' : 'correct', actor: ctx.actor, at });
      const warnings = next === null ? [] : typedRateWarnings(ctx, { baseCurrency: row.base_currency, quoteCurrency: row.quote_currency, rate: next, asOf: row.as_of, source: row.source, exceptRateId: row.id });
      return ok({ ...answer, ...(warnings.length > 0 ? { warnings } : {}) });
    });
  });
}
