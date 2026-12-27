/**
 * J02 US-J02.10: A DEPOSIT ON AN INVOICE, A CREDIT NOTE AND A CANCEL. What the document engine asks about containers; the
 * verbs are `containers.ts`. A leaf: it imports no document module.
 *
 * A deposit is a debt, never turnover (MWSTG Art. 18 Abs. 2 Bst. h): the line of a container books the deposit account and
 * carries no VAT. The line is stamped (`container_deposit`) when the invoice is issued, and the stamp counts from then on.
 * An item that is a container stays one whatever `containers.deposits` says by now, or a debt would turn into turnover
 * without a word; the setting opens the acts. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ensureCashAccount, isAccountRejection } from '../cash/accounts.js';
import { lossStanding } from '../payments/writeOffReads.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { committedQty } from './orderInvoiceLink.js';

/** `off` (default, as before) or `on`. */
export const CONTAINERS_SETTING = 'containers.deposits';
export const DEPOSIT_ACCOUNT_SETTING = 'containers.deposit_account';
export const MISSING_SETTING = 'containers.missing';
/** `full` (default): a crate or two travel without a pallet. `started`: a started pallet counts, as a started crate does. */
export const OUTER_SETTING = 'containers.outer';

/** `off` (default): somebody adds them. `on`: they come with the goods and follow their quantity (`containerFollow.ts`). */
export const FOLLOW_SETTING = 'containers.follow';

export const containersOn = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, CONTAINERS_SETTING) === 'on';

export const isContainer = (ctx: WorkspaceContext, itemId: string | null): boolean =>
  itemId !== null && ctx.store.db.prepare('SELECT 1 FROM container_item WHERE workspace_id = ? AND item_id = ? AND ended_at IS NULL').get(ctx.workspaceId, itemId) !== undefined;

/** A document line, as far as a deposit asks. */
export interface ContainerLine {
  position: number;
  item_id: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
}

/** Why a line cannot carry a deposit, or null. */
function wrongWith(line: ContainerLine): string | null {
  if (line.tax_code !== null && line.tax_code !== '' && line.tax_code !== 'none') return 'tax_code';
  if ((line.unit_num ?? 1) !== (line.unit_den ?? 1)) return 'unit';
  if (line.quantity_milli <= 0 || line.quantity_milli % 1000 !== 0) return 'whole_containers';
  if (line.unit_price_minor <= 0) return 'price';
  return line.line_total_minor === (line.quantity_milli / 1000) * line.unit_price_minor ? null : 'discount';
}

/**
 * Judge the containers of an invoice being issued and say which account each books, by position. Runs in the transaction of
 * the issue, so the account is made at its first use and is gone again when the issue fails.
 */
export function depositAccounts(ctx: WorkspaceContext, currency: string, lines: readonly ContainerLine[]): { refusal: Result } | { accounts: Map<number, string> } {
  const accounts = new Map<number, string>();
  const containers = lines.filter((l) => isContainer(ctx, l.item_id));
  if (containers.length === 0) return { accounts };
  for (const line of containers) {
    const reason = currency === baseCurrencyOf(ctx) ? wrongWith(line) : 'currency';
    if (reason !== null) return { refusal: err('deposit_line_invalid', { position: line.position, itemId: line.item_id, reason }) };
  }
  const account = ensureCashAccount(ctx, getSetting<string>(ctx, DEPOSIT_ACCOUNT_SETTING), 'Pfandgelder von Kunden', 'liability');
  if (isAccountRejection(account)) return { refusal: { ...account, setting: DEPOSIT_ACCOUNT_SETTING } as Result };
  for (const line of containers) accounts.set(line.position, account.id);
  return { accounts };
}

/** Stamp the deposits of an invoice, in the transaction of its issue. */
export function stampDeposits(ctx: WorkspaceContext, documentId: string, lines: readonly ContainerLine[], accounts: ReadonlyMap<number, string>): void {
  for (const line of lines) {
    const account = accounts.get(line.position);
    if (account === undefined) continue;
    ctx.store.db
      .prepare('INSERT INTO container_deposit (id, workspace_id, document_id, position, item_id, qty, unit_minor, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('ctndep'), ctx.workspaceId, documentId, line.position, line.item_id, line.quantity_milli / 1000, line.unit_price_minor, account);
  }
}

/** One deposit line of an invoice: how many containers, what each cost, and how many of them were kept. */
export interface DepositPosition {
  id: string;
  qty: number;
  unitMinor: number;
  kept: number;
}

/** The positions of an invoice that charged a deposit, with how many containers of each were kept. */
export function depositPositions(ctx: WorkspaceContext, documentId: string): Map<number, DepositPosition> {
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id, d.position, d.qty, d.unit_minor AS unitMinor, COALESCE((SELECT SUM(l.qty) FROM container_keep_line l JOIN container_keep k ON k.workspace_id = l.workspace_id AND k.id = l.keep_id
                                            WHERE l.workspace_id = d.workspace_id AND l.deposit_id = d.id AND k.taken_back_at IS NULL), 0) AS kept
         FROM container_deposit d WHERE d.workspace_id = ? AND d.document_id = ?`,
    )
    .all(ctx.workspaceId, documentId) as ({ position: number } & DepositPosition)[];
  return new Map(rows.map(({ position, ...d }) => [position, d]));
}

/**
 * How many containers of a deposit line are out, day by day: `[day, out at the end of it]`, only the days on which it
 * changed. Read from the entries, as the balance of a past day is: an invoice, a credit note and a kept deposit count from
 * the day of their entry to the day it was reversed.
 */
export function outByDay(ctx: WorkspaceContext, deposit: { id: string; documentId: string; position: number; qty: number }): [string, number][] {
  const moves = ctx.store.db
    .prepare(
      `WITH act(entry, delta) AS (
         SELECT doc.posted_entry_id, @qty FROM document doc WHERE doc.workspace_id = @ws AND doc.id = @doc
         UNION ALL
         SELECT cn.posted_entry_id, -cl.quantity_milli / 1000 FROM document_line cl JOIN document cn ON cn.workspace_id = cl.workspace_id AND cn.id = cl.document_id
          WHERE cl.workspace_id = @ws AND cn.credited_document_id = @doc AND cn.type = 'credit_note' AND cl.credited_line_position = @position
         UNION ALL
         SELECT k.entry_id, -l.qty FROM container_keep_line l JOIN container_keep k ON k.workspace_id = l.workspace_id AND k.id = l.keep_id
          WHERE l.workspace_id = @ws AND l.deposit_id = @id)
       SELECT day, SUM(delta) AS delta FROM (
         SELECT e.date AS day, act.delta FROM act JOIN journal_entry e ON e.workspace_id = @ws AND e.id = act.entry
         UNION ALL
         SELECT r.date, -act.delta FROM act JOIN journal_entry r ON r.workspace_id = @ws AND r.reverses_entry_id = act.entry)
        GROUP BY day ORDER BY day`,
    )
    .all({ ws: ctx.workspaceId, id: deposit.id, doc: deposit.documentId, position: deposit.position, qty: deposit.qty }) as { day: string; delta: number }[];
  let out = 0;
  return moves.map((m) => [m.day, (out += m.delta)]);
}

/** The fewest that are out on `day` and on every day after it: what an act dated that day may take. */
export function outFrom(days: readonly [string, number][], day: string): number {
  const before = days.filter(([d]) => d <= day).at(-1)?.[1] ?? 0;
  return Math.max(0, days.reduce((least, [d, out]) => (d > day ? Math.min(least, out) : least), before));
}

/** The loss that stands against the deposits of an invoice, or null: no deposit on it, or nothing written off. */
export function lossAgainstDeposits(ctx: WorkspaceContext, documentId: string): { minor: number; paymentIds: string[] } | null {
  if (depositPositions(ctx, documentId).size === 0) return null;
  const loss = lossStanding(ctx, documentId);
  return loss.minor > 0 ? loss : null;
}

/**
 * What a loss takes from each deposit line, so that no money is paid back that never came in: the whole loss, on every
 * line, and the containers that were kept, for they are paid for first. The books put the loss on the goods (it lowers
 * their VAT); here it only holds a deposit back until the payment with the loss is reversed.
 */
export function deniedByLoss(ctx: WorkspaceContext, documentId: string): Map<number, number> {
  const loss = lossAgainstDeposits(ctx, documentId);
  if (loss === null) return new Map();
  return new Map([...depositPositions(ctx, documentId)].map(([position, d]) => [position, Math.min(d.qty * d.unitMinor, d.kept * d.unitMinor + loss.minor)]));
}

/**
 * The deposits in the net of an issued invoice or credit note `d` (a row of `document`), as SQL: a read that takes the net
 * of documents for turnover subtracts it.
 */
export const DEPOSITS_IN_NET_SQL = `(COALESCE((SELECT SUM(cd.qty * cd.unit_minor) FROM container_deposit cd WHERE cd.workspace_id = d.workspace_id AND cd.document_id = d.id), 0)
  + COALESCE((SELECT SUM(cl.line_total_minor) FROM container_deposit cd JOIN document_line cl ON cl.workspace_id = cd.workspace_id AND cl.credited_line_position = cd.position
               WHERE cd.workspace_id = d.workspace_id AND cd.document_id = d.credited_document_id AND cl.document_id = d.id), 0))`;

/** What a refusal `deposit_written_off` says beside the amounts: how much was lost, with which payments, and the way out. */
export const depositLossDetail = (loss: { minor: number; paymentIds: string[] }): Record<string, unknown> => ({
  writtenOffMinor: loss.minor,
  paymentIds: loss.paymentIds,
  reason: 'the customer never paid this deposit in full, the rest was written off',
  hint: 'reverse the payment that wrote it off (reverse_payment, or reopen_bank_line for a bank line), then the containers come back',
});

/** An invoice with a deposit kept from it is not cancelled: the kept money would be a debt again and turnover at once. */
export function keptRefusal(ctx: WorkspaceContext, documentId: string): Result | null {
  const keeps = ctx.store.db
    .prepare(
      `SELECT DISTINCT k.id FROM container_keep k JOIN container_keep_line l ON l.workspace_id = k.workspace_id AND l.keep_id = k.id
         JOIN container_deposit d ON d.workspace_id = l.workspace_id AND d.id = l.deposit_id
        WHERE k.workspace_id = ? AND d.document_id = ? AND k.taken_back_at IS NULL ORDER BY k.rowid`,
    )
    .pluck()
    .all(ctx.workspaceId, documentId) as string[];
  return keeps.length === 0 ? null : err('containers_kept', { documentId, keepIds: keeps, reason: 'take back the kept deposits first (container_keep, takeBack: true), then cancel the invoice' });
}

export interface ContainerNeed {
  itemId: string;
  needed: number;
  standing: number;
  /** Whether anything on the document travels in it, however little. */
  carries: boolean;
}

export interface FollowRow {
  itemId: string;
  lineId: string | null;
  quantityMilli: number | null;
  state: 'follows' | 'hand' | 'gone';
}
export const containersFollow = (ctx: WorkspaceContext): boolean => containersOn(ctx) && getSetting<string>(ctx, FOLLOW_SETTING) === 'on';
export const followRows = (ctx: WorkspaceContext, documentId: string): FollowRow[] =>
  ctx.store.db.prepare('SELECT item_id AS itemId, line_id AS lineId, quantity_milli AS quantityMilli, state FROM container_follow WHERE workspace_id = ? AND document_id = ? ORDER BY rowid').all(ctx.workspaceId, documentId) as FollowRow[];

/**
 * What a read of an invoice draft says of its container lines, by line id: that the number follows the goods or was set by
 * hand (`containers.follow`), or only that it is a deposit.
 */
export function containerMarks(ctx: WorkspaceContext, doc: { id: string; type: string; status: string }, lines: readonly { id: string; item_id: string | null }[]): Map<string, 'follows' | 'hand' | 'deposit'> {
  if (doc.type !== 'invoice' || doc.status !== 'draft' || !containersOn(ctx)) return new Map();
  const follow = containersFollow(ctx);
  const following = new Set(follow ? followRows(ctx, doc.id).filter((r) => r.state === 'follows').map((r) => r.lineId) : []);
  return new Map(lines.filter((l) => isContainer(ctx, l.item_id)).map((l) => [l.id, !follow ? 'deposit' : following.has(l.id) ? 'follows' : 'hand']));
}

/**
 * The containers an order of this invoice has as lines of its own: the order says when they are billed, so none comes by
 * itself beside them. What this invoice lacks of them is said as missing.
 */
export const orderedContainers = (ctx: WorkspaceContext, documentId: string): Set<string> =>
  new Set(
    ctx.store.db
      .prepare(
        `SELECT DISTINCT o.item_id FROM so_line_invoice i JOIN so_line l ON l.workspace_id = i.workspace_id AND l.id = i.so_line_id
           JOIN so_line o ON o.workspace_id = l.workspace_id AND o.sales_order_id = l.sales_order_id WHERE i.workspace_id = ? AND i.invoice_id = ? AND o.item_id IS NOT NULL`,
      )
      .pluck()
      .all(ctx.workspaceId, documentId) as string[],
  );

/** An invoice of an order, as the count over the order sees it. `hand`: containers whose number there was set by hand. */
interface Member {
  as: 'issued' | 'draft' | 'asked';
  lines: readonly ContainerLine[];
  hand: ReadonlySet<string>;
}

const handOf = (ctx: WorkspaceContext, documentId: string): Set<string> => new Set(followRows(ctx, documentId).filter((r) => r.state !== 'follows').map((r) => r.itemId));

/**
 * The live invoices of the orders of this one, itself in its place: the issued ones, then the drafts as they were made.
 * What a credit note gave back to be billed again is no longer on them.
 */
function membersOf(ctx: WorkspaceContext, asked: { id: string } & Member): Member[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT o.invoice_id AS id, d.status, d.rowid AS made FROM so_line_invoice i JOIN so_line l ON l.workspace_id = i.workspace_id AND l.id = i.so_line_id
         JOIN so_line s ON s.workspace_id = l.workspace_id AND s.sales_order_id = l.sales_order_id
         JOIN so_line_invoice o ON o.workspace_id = s.workspace_id AND o.so_line_id = s.id
         JOIN document d ON d.workspace_id = o.workspace_id AND d.id = o.invoice_id AND d.type = 'invoice' AND d.status <> 'cancelled'
        WHERE i.workspace_id = ? AND i.invoice_id = ? ORDER BY d.status = 'draft', made`,
    )
    .all(ctx.workspaceId, asked.id) as { id: string; status: string }[];
  const net = ctx.store.db.prepare(
    `SELECT item_id, quantity_milli, unit_num, unit_den FROM document_line WHERE workspace_id = @ws AND document_id = @id
     UNION ALL
     SELECT dl.item_id, -dl.quantity_milli, dl.unit_num, dl.unit_den FROM document d JOIN document_line dl ON dl.workspace_id = d.workspace_id AND dl.document_id = d.id
      WHERE d.workspace_id = @ws AND d.credited_document_id = @id AND d.type = 'credit_note' AND d.status NOT IN ('draft', 'cancelled')
        AND (d.order_effect = 'bill_again' OR EXISTS (SELECT 1 FROM so_line_invoice c WHERE c.workspace_id = d.workspace_id AND c.invoice_id = d.id AND c.invoice_line_id = dl.id))`,
  );
  return rows.map((r) => (r.id === asked.id ? asked : { as: r.status === 'draft' ? 'draft' : 'issued', lines: net.all({ ws: ctx.workspaceId, id: r.id }) as ContainerLine[], hand: handOf(ctx, r.id) }));
}

/** How many of a container the orders of this invoice have that no live invoice bills. */
function openOnOrders(ctx: WorkspaceContext, documentId: string, itemId: string): number {
  const lines = ctx.store.db
    .prepare(
      `SELECT DISTINCT o.id, o.qty, COALESCE(o.unit_num, 1) AS num, COALESCE(o.unit_den, 1) AS den FROM so_line_invoice i JOIN so_line l ON l.workspace_id = i.workspace_id AND l.id = i.so_line_id
         JOIN so_line o ON o.workspace_id = l.workspace_id AND o.sales_order_id = l.sales_order_id WHERE i.workspace_id = ? AND i.invoice_id = ? AND o.item_id = ?`,
    )
    .all(ctx.workspaceId, documentId, itemId) as { id: string; qty: number; num: number; den: number }[];
  return lines.reduce((n, l) => n + Math.floor((Math.max(0, l.qty - committedQty(ctx, l.id)) * l.num) / (l.den * 1000)), 0);
}

/** A container and what it holds, how many of each. */
interface Holding {
  container: string;
  item: string;
  qty: number;
}

/** What the containers hold, the inner one before what carries it: the crate, then its pallet. */
function holdingsOf(ctx: WorkspaceContext): { holds: Holding[]; containers: string[] } {
  const holds = ctx.store.db
    .prepare(
      `SELECT c.container_item_id AS container, c.item_id AS item, c.qty FROM container_content c
         JOIN container_item i ON i.workspace_id = c.workspace_id AND i.item_id = c.container_item_id AND i.ended_at IS NULL
        WHERE c.workspace_id = ? ORDER BY c.rowid`,
    )
    .all(ctx.workspaceId) as Holding[];
  const containers = new Set<string>();
  const visit = (container: string): void => {
    for (const h of holds) if (h.container === container && !containers.has(h.item) && holds.some((o) => o.container === h.item)) visit(h.item);
    containers.add(container);
  };
  for (const h of holds) if (!containers.has(h.container)) visit(h.container);
  return { holds, containers: [...containers] };
}

interface Part {
  n: bigint;
  d: bigint;
}
const NONE: Part = { n: 0n, d: 1n };
const plus = (a: Part, b: Part): Part => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
const ceil = (x: Part): number => Number((x.n + x.d - 1n) / x.d);

/**
 * How many of a container the goods of a document travel in, how many stand on it. `travels` says how many of the inner
 * containers travel on this document; of goods it is what stands there. Goods share a container by their part of it, and a
 * started one counts whole. What carries other containers (a pallet of crates) counts when it is full, or started with
 * `containers.outer` = `started`.
 */
function countOf(ctx: WorkspaceContext, holds: readonly Holding[], container: string, lines: readonly ContainerLine[], travels: ReadonlyMap<string, number>): ContainerNeed {
  const on = (item: string): Part =>
    lines.filter((l) => l.item_id === item).reduce((sum, l) => plus(sum, { n: BigInt(l.quantity_milli) * BigInt(l.unit_num ?? 1), d: 1000n * BigInt(l.unit_den ?? 1) }), NONE);
  let part = NONE;
  let loose = NONE;
  for (const h of holds) {
    if (h.container !== container) continue;
    const inner = travels.get(h.item);
    const t = inner === undefined ? on(h.item) : { n: BigInt(inner), d: 1n };
    const share = { n: t.n, d: t.d * BigInt(h.qty) };
    part = plus(part, share);
    if (inner === undefined) loose = plus(loose, share);
  }
  const started = getSetting<string>(ctx, OUTER_SETTING) === 'started';
  return { itemId: container, needed: started ? ceil(part) : Math.max(ceil(loose), Number(part.n / part.d)), standing: ceil(on(container)), carries: part.n > 0n };
}

/** The containers the goods of a document travel in, and how many stand on it. Of those in `byHand` only what stands there travels on. */
export function containerNeeds(ctx: WorkspaceContext, lines: readonly ContainerLine[], byHand: ReadonlySet<string> = new Set()): ContainerNeed[] {
  const { holds, containers } = holdingsOf(ctx);
  const travels = new Map<string, number>();
  const needs = containers.map((container) => {
    const need = countOf(ctx, holds, container, lines, travels);
    travels.set(container, byHand.has(container) ? need.standing : Math.max(need.needed, need.standing));
    return need;
  });
  return needs.filter((n) => n.carries || n.standing > 0);
}

/**
 * What of its containers a draft lacks. Every live invoice of its orders goes through one and the same count, this one
 * too: container after container, the inner one first, and a container travels where it is charged.
 *
 * Of a container the order has as a line of its own, what one invoice charges beyond its own goods covers what the others
 * lack: the issued ones first, then the drafts in the order they were made, so every draft is told the same. What an
 * issued invoice still lacks comes on a later one: from what the order has open, and when that does not reach for all, on
 * this one. A draft without an order, and a container no order has, count for themselves.
 *
 * A number set by hand while the containers follow the goods is meant so: it lacks nothing, and only what stands there
 * travels on. Where the company issues no invoice without its containers, that lacks them all the same, on every invoice.
 */
export function lackingContainers(ctx: WorkspaceContext, documentId: string, lines: readonly ContainerLine[]): ContainerNeed[] {
  const { holds, containers } = holdingsOf(ctx);
  const ordered = orderedContainers(ctx, documentId);
  const asked: { id: string } & Member = { id: documentId, as: 'asked', lines, hand: containersFollow(ctx) ? handOf(ctx, documentId) : new Set() };
  const strict = getSetting<string>(ctx, MISSING_SETTING) === 'refuse';
  const members = (containers.some((c) => ordered.has(c)) ? membersOf(ctx, asked) : [asked]).map((m) => ({ ...m, travels: new Map<string, number>() }));
  const lacking: ContainerNeed[] = [];
  for (const item of containers) {
    const counted = members.map((m) => ({ m, need: countOf(ctx, holds, item, m.lines, m.travels) }));
    const shared = ordered.has(item);
    let free = shared ? counted.reduce((n, { need }) => n + Math.max(0, need.standing - need.needed), 0) : 0;
    let leftOut = 0;
    for (const { m, need } of counted) {
      const meant = m.hand.has(item) && !strict;
      let lacks = meant ? 0 : Math.max(0, need.needed - need.standing);
      const covered = Math.min(free, lacks);
      free -= covered;
      lacks -= covered;
      if (m.as === 'issued' && shared) {
        leftOut += lacks;
        lacks = 0;
      }
      if (m.as === 'asked') {
        // The order bills what it has open, for these goods first. When that is too little for all, nobody else says the rest.
        if (leftOut > 0 && !meant && lacks + leftOut > openOnOrders(ctx, documentId, item)) lacks += leftOut;
        if (lacks > 0) lacking.push({ ...need, needed: need.standing + lacks });
      }
      m.travels.set(item, m.hand.has(item) ? need.standing : need.standing + lacks);
    }
  }
  return lacking;
}

/** What the issue says about goods that leave without their containers: a refusal, a warning or nothing. */
export function missingContainers(ctx: WorkspaceContext, documentId: string, lines: readonly ContainerLine[]): { refusal: Result | null; warning: Record<string, unknown> | null } {
  const level = getSetting<string>(ctx, MISSING_SETTING);
  if (level === 'off' || !containersOn(ctx)) return { refusal: null, warning: null };
  const missing = lackingContainers(ctx, documentId, lines);
  if (missing.length === 0) return { refusal: null, warning: null };
  if (level === 'refuse') return { refusal: err('containers_missing', { containers: missing, setting: MISSING_SETTING, hint: 'container_fill puts them on the draft' }), warning: null };
  return { refusal: null, warning: { code: 'containers_missing', containers: missing } };
}
