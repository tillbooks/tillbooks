/**
 * I1 (benchmark of 23.12.2026), the G15 queue `captures_waiting`: the receipts under review in the Belegeingang.
 *
 * WHY. Pendenzen said «Nichts wartet» while a supplier's bill lay in the Belegeingang, so it could be paid late. Each
 * capture under review is one row that opens it, with the supplier, the amount and the due day where the paper says them
 * (the live fields; nothing is guessed). `overdue` after its due day, `due` on it, else `open`.
 *
 * WHAT WAITS is exactly what the Belegeingang holds under review, also while a Vorschlag about the receipt waits: the
 * receipt leaves when it is booked or discarded, never before, so this number is the page's own and no receipt is ever
 * hidden by a proposal that is then turned down, or that never closes it. (A first cut left out the receipts a Vorschlag
 * «carries»; two critics found ways to carry one it did not know.) The due order is kept by the hub, which reads the
 * whole queue and never sorts inside it.
 * `attention.receipts` (D172, on) set to off lists none.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); registered in `ATTENTION_PROVIDERS` as one line. The entity kind is
 * a hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter).
 */
import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { calendarDay, currencyCode, statedCurrency } from '../banking/belegFigures.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { fileNameFor, hiddenBelege } from '../settlement/payerBelege.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';

/** The workspace setting that lists the waiting receipts (D172). */
export const RECEIPTS_SETTING = 'attention.receipts';

const QUEUE_ID = 'captures_waiting';
const CAPTURE_ENTITY_KIND = 'capture';
const ROUTE = '/capture-inbox';

/** The one rule of what waits, for the count and the list: the receipts under review, as the Belegeingang counts them. */
const WAITING = "c.workspace_id = ? AND c.status = 'needs_review'";

const on = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, RECEIPTS_SETTING) === 'on';

interface WaitingRow {
  id: string;
  created_at: string;
  filename: string | null;
  storageRef: string | null;
  vendor: string | null;
  amount: string | null;
  currency: string | null;
  due: string | null;
}

function parsed(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * The currency of an amount: its own, else the one the receipt states, else the book's. A stated one that is no code (`Fr.`) is
 * never read as the book's own (`captureFieldGuard.ts`): null, and no amount is shown. Small letters are the code they spell.
 */
function currencyFor(own: unknown, receipt: unknown, base: string): string | null {
  const stated = statedCurrency(own, receipt);
  return stated === undefined ? base : currencyCode(stated);
}

function waitingItems(ctx: WorkspaceContext): AttentionItem[] {
  const today = bookToday(ctx);
  const base = baseCurrencyOf(ctx);
  const field = (key: string): string =>
    `(SELECT f.value FROM capture_fields f WHERE f.workspace_id = c.workspace_id AND f.capture_id = c.id AND f.key = '${key}' AND f.superseded = 0)`;
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id, c.created_at, ${field('vendor_name')} AS vendor, ${field('amount')} AS amount, ${field('currency')} AS currency, ${field('due_date')} AS due,
              s.filename AS filename, s.storage_ref AS storageRef
         FROM captures c LEFT JOIN stored_file s ON s.workspace_id = c.workspace_id AND s.id = c.document_id WHERE ${WAITING} ORDER BY c.created_at, c.rowid`,
    )
    .all(ctx.workspaceId) as WaitingRow[];
  // The same bytes may be the Beleg of a settlement booking, whose name can say who paid (`settlement.agent_sees_belege`).
  const hidden = hiddenBelege(ctx);
  const nameOf = (r: WaitingRow): string => (r.filename === null || r.storageRef === null ? '' : (fileNameFor(hidden, r.storageRef, r.filename).filename ?? ''));
  return rows
    .map((r) => {
      const vendor = parsed(r.vendor);
      const amount = parsed(r.amount) as { minor?: unknown; currency?: unknown } | null | undefined;
      const currency = currencyFor(amount?.currency, parsed(r.currency), base);
      return {
        row: r,
        due: calendarDay(parsed(r.due)),
        vendor: typeof vendor === 'string' && vendor.trim() !== '' ? vendor.trim() : null,
        money: Number.isSafeInteger(amount?.minor) && currency !== null ? { amountMinor: amount?.minor as number, currency } : {},
      };
    })
    // The bill to pay first leads; then those without a day, the one that waits longest first (the sort is stable).
    .sort((a, b) => ((a.due ?? '9999-12-31') < (b.due ?? '9999-12-31') ? -1 : (a.due ?? '9999-12-31') > (b.due ?? '9999-12-31') ? 1 : 0))
    .map(({ row, due, vendor, money }): AttentionItem => {
      const deepLink = { route: ROUTE, params: { capture: row.id } };
      return {
        queueId: QUEUE_ID,
        entityKind: CAPTURE_ENTITY_KIND,
        entityId: row.id,
        ...(vendor === null
          ? { titleKey: 'attention.item.captureWaiting.titleFile', titleParams: { file: nameOf(row) } }
          : { titleKey: 'attention.item.captureWaiting.title', titleParams: { vendor } }),
        ...money,
        since: row.created_at,
        ...(due === null ? {} : { dueAt: due }),
        urgency: due === null || due > today ? 'open' : due < today ? 'overdue' : 'due',
        deepLink,
        decisionOptions: [{ id: 'open', verb: null, labelKey: 'attention.act.openCapture', role: 'link', input: {}, deepLink }],
      };
    });
}

export const capturesWaitingProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.capturesWaiting',
  area: 'purchasing',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 26,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: ROUTE,
  count(ctx: WorkspaceContext): number {
    if (!on(ctx)) return 0;
    return (ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM captures c WHERE ${WAITING}`).get(ctx.workspaceId) as { n: number }).n;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return on(ctx) ? waitingItems(ctx).slice(0, opts.limit) : [];
  },
};
