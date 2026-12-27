/**
 * J02 US-J02.10 (row stock-dep): containers with a deposit, and what each customer still has.
 *
 *  - `container_set` says which item is a container and what travels in it; `container_list` reads it.
 *  - `container_fill` puts the containers of a draft invoice's goods on it; `container_missing` says which and for how much.
 *  - `container_follow` lets a container line follow the goods again (`containerFollow.ts`).
 *  - `container_return` pays deposits back, as credit notes against the very invoices that charged them.
 *  - `container_keep` books a deposit that is kept, or takes that back.
 *  - `container_balance` says what is still out, and what a slip (so many back, so many lost) would book.
 *
 * `containers.deposits` is off by default. What is out is READ (`stillOut`): the stamped invoice lines, less the credit notes
 * against them, less what was kept. So a deposit is paid back or kept once, whatever key it comes under. Containers that are
 * out can come back or be kept after the feature is switched off again. Every act judges and writes under one write lock; a
 * refusal writes nothing and is never remembered. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { buildVatLines } from '../vat/applyVat.js';
import type { VatJournalLine } from '../vat/applyVat.js';
import { needsTaxCode, vatRegisteredOn } from '../vat/needsTaxCode.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { reverseOwnedEntry } from '../ledger/reverseEntry.js';
import { salesCodeProblem } from './itemSalesCode.js';
import { createCreditNote, issueCreditNote } from './creditNote.js';
import { compose, documentEdit } from './documentEdit.js';
import { documentDayOf } from './documentNumbering.js';
import { containerLine, followContainers } from './containerFollow.js';
import { linkTaken, takeFromOrders, type TakenFromOrder } from './containerOrders.js';
import { draftAnswer } from './documentHistory.js';
import { withRevision } from './documentRevisions.js';
import { accountByNumber, defaultRevenueAccount } from './invoice.js';
import { CONTAINERS_SETTING, FOLLOW_SETTING, MISSING_SETTING, containersFollow, containersOn, followRows, lackingContainers, orderedContainers, deniedByLoss, depositLossDetail, isContainer, lossAgainstDeposits, outByDay, outFrom, type ContainerLine } from './containerDeposits.js';

export const RETURN_NOTE_SETTING = 'containers.return_note';
export const KEPT_ACCOUNT_SETTING = 'containers.kept_account';
/** Whose entry it is, for `reverse_entry` (`OWNED_REVERSAL_SOURCES`). */
export const CONTAINER_KEEP_OWNER = 'container_keep';
const MOST_LINES = 200;
const MOST_ROWS = 500;
const MOST_REASON = 500;
const NOT_TAXED = 'none';

class ContainerAbort {
  constructor(readonly result: Result) {}
}
const refuse = (code: string, detail: Record<string, unknown> = {}): never => {
  throw new ContainerAbort(err(code, detail));
};
const must = <T extends Result>(r: T): T & { ok: true } => {
  if (!r.ok) throw new ContainerAbort(r);
  return r as T & { ok: true };
};

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const nameOf = (ctx: WorkspaceContext, table: 'item' | 'contact', id: string): string | null =>
  (ctx.store.db.prepare(`SELECT name FROM ${table} WHERE workspace_id = ? AND id = ?`).pluck().get(ctx.workspaceId, id) as string | undefined) ?? null;

/** Off and nothing was ever charged: the feature does not exist in this book. */
function closed(ctx: WorkspaceContext, alsoWhenOut: boolean): Result | null {
  if (containersOn(ctx)) return null;
  const used = !alsoWhenOut && ctx.store.db.prepare('SELECT 1 FROM container_deposit WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId) !== undefined;
  return used ? null : err('setting_off', { setting: CONTAINERS_SETTING });
}

/** One write: judged and written in one transaction, only the write remembered. */
function act(ctx: WorkspaceContext, verb: string, capability: 'manage_master_data' | 'issue' | 'post', key: unknown, whileOff: boolean, body: () => Result): Result {
  const capable = ctx.capabilities.assert(capability);
  if (!capable.ok) return capable;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  try {
    return ctx.store.tx(() => {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
      if (replay !== undefined) return replay;
      const off = closed(ctx, !whileOff);
      if (off !== null) return off;
      return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => must(body()));
    });
  } catch (e) {
    if (e instanceof ContainerAbort) return e.result;
    throw e;
  }
}

// --- what is a container ---------------------------------------------------------------------------------------------

export interface ContainerSetInput {
  itemId?: unknown;
  isContainer?: unknown;
  keptTaxCode?: unknown;
  holds?: { itemId?: unknown; qty?: unknown }[];
  idempotencyKey?: unknown;
}

function containerView(ctx: WorkspaceContext, itemId: string): Record<string, unknown> {
  const row = ctx.store.db
    .prepare(
      `SELECT i.name, i.default_unit_price_minor AS depositMinor, i.currency, c.kept_tax_code AS keptTaxCode, c.ended_at AS endedAt
         FROM container_item c JOIN item i ON i.workspace_id = c.workspace_id AND i.id = c.item_id WHERE c.workspace_id = ? AND c.item_id = ?`,
    )
    .get(ctx.workspaceId, itemId) as { name: string; depositMinor: number; currency: string; keptTaxCode: string | null; endedAt: string | null };
  const holds = ctx.store.db
    .prepare(
      `SELECT c.item_id AS itemId, i.name AS itemName, c.qty FROM container_content c JOIN item i ON i.workspace_id = c.workspace_id AND i.id = c.item_id
        WHERE c.workspace_id = ? AND c.container_item_id = ? ORDER BY c.rowid`,
    )
    .all(ctx.workspaceId, itemId);
  return { itemId, itemName: row.name, isContainer: row.endedAt === null, depositMinor: row.depositMinor, currency: row.currency, keptTaxCode: row.keptTaxCode, holds };
}

/** Whether `from` travels in `to`, directly or in something that does. */
function travelsIn(ctx: WorkspaceContext, from: string, to: string): boolean {
  return (
    ctx.store.db
      .prepare(
        `WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT c.container_item_id FROM container_content c JOIN up ON c.item_id = up.id WHERE c.workspace_id = ?)
         SELECT 1 FROM up WHERE id = ? AND id <> ?`,
      )
      .get(from, ctx.workspaceId, to, from) !== undefined
  );
}

export function setContainer(ctx: WorkspaceContext, input: ContainerSetInput): Result {
  return act(ctx, 'container_set', 'manage_master_data', input.idempotencyKey, false, () => {
    const { itemId } = input;
    const item =
      typeof itemId !== 'string'
        ? undefined
        : (ctx.store.db.prepare('SELECT id, default_tax_code AS code FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { id: string; code: string | null } | undefined);
    if (item === undefined) return refuse('not_found', { itemId: itemId ?? null });
    const old = ctx.store.db.prepare('SELECT kept_tax_code AS code FROM container_item WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, item.id) as { code: string | null } | undefined;
    const is = input.isContainer ?? true;
    if (typeof is !== 'boolean') return refuse('invalid_input', { field: 'isContainer' });
    const at = ctx.clock.now();
    if (!is) {
      if (old === undefined) return refuse('invalid_input', { field: 'isContainer', reason: 'not a container' });
      const out = openDeposits(ctx, { itemId: item.id }).reduce((n, d) => n + d.stillOut, 0);
      if (out > 0) return refuse('containers_still_out', { itemId: item.id, stillOut: out });
      ctx.store.db.prepare('UPDATE container_item SET ended_at = COALESCE(ended_at, ?) WHERE workspace_id = ? AND item_id = ?').run(at, ctx.workspaceId, item.id);
      ctx.store.db.prepare('DELETE FROM container_content WHERE workspace_id = ? AND (container_item_id = ? OR item_id = ?)').run(ctx.workspaceId, item.id, item.id);
      ctx.audit.record({ entityKind: 'container', entityId: item.id, action: 'end', actor: ctx.actor, at });
      return ok({ container: containerView(ctx, item.id) });
    }
    if (item.code !== null && item.code !== '' && item.code !== NOT_TAXED) return refuse('container_has_tax', { itemId: item.id, taxCode: item.code, reason: 'a deposit has no VAT: set the sales code of the item to none' });
    const kept = input.keptTaxCode === undefined ? (old?.code ?? null) : input.keptTaxCode;
    if (kept !== null) {
      if (typeof kept !== 'string') return refuse('invalid_input', { field: 'keptTaxCode' });
      judgeCode(ctx, kept, 'keptTaxCode');
    }
    if (old === undefined) {
      ctx.store.db
        .prepare('INSERT INTO container_item (id, workspace_id, item_id, kept_tax_code, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('ctn'), ctx.workspaceId, item.id, kept, at, ctx.actor);
    } else {
      ctx.store.db.prepare('UPDATE container_item SET kept_tax_code = ?, ended_at = NULL WHERE workspace_id = ? AND item_id = ?').run(kept, ctx.workspaceId, item.id);
    }
    if (input.holds !== undefined) {
      if (!Array.isArray(input.holds) || input.holds.length > MOST_LINES) return refuse('invalid_input', { field: 'holds', max: MOST_LINES });
      ctx.store.db.prepare('DELETE FROM container_content WHERE workspace_id = ? AND container_item_id = ?').run(ctx.workspaceId, item.id);
      const seen = new Set<string>();
      for (const [index, raw] of input.holds.entries()) {
        const h = raw ?? {};
        if (typeof h.itemId !== 'string' || nameOf(ctx, 'item', h.itemId) === null) return refuse('not_found', { itemId: h.itemId ?? null, index });
        if (!whole(h.qty)) return refuse('invalid_qty', { index, qty: h.qty ?? null });
        if (seen.has(h.itemId)) return refuse('invalid_input', { field: 'holds', index, reason: 'the same item twice' });
        if (h.itemId === item.id || travelsIn(ctx, item.id, h.itemId)) return refuse('invalid_input', { field: 'holds', index, reason: 'a container never holds itself' });
        seen.add(h.itemId);
        ctx.store.db.prepare('INSERT INTO container_content (id, workspace_id, container_item_id, item_id, qty) VALUES (?, ?, ?, ?, ?)').run(ctx.ids.next('ctnhold'), ctx.workspaceId, item.id, h.itemId, h.qty);
      }
    }
    ctx.audit.record({ entityKind: 'container', entityId: item.id, action: old === undefined ? 'create' : 'update', actor: ctx.actor, at });
    return ok({ container: containerView(ctx, item.id) });
  });
}

export function listContainers(ctx: WorkspaceContext): Result {
  const off = closed(ctx, false);
  if (off !== null) return off;
  const ids = ctx.store.db
    .prepare('SELECT c.item_id FROM container_item c JOIN item i ON i.workspace_id = c.workspace_id AND i.id = c.item_id WHERE c.workspace_id = ? AND c.ended_at IS NULL ORDER BY i.name, i.id')
    .pluck()
    .all(ctx.workspaceId) as string[];
  return ok({ containers: ids.map((id) => containerView(ctx, id)) });
}

// --- on the invoice ---------------------------------------------------------------------------------------------------

/** The lines of a draft invoice, or why no container goes on it. */
function draftInvoice(ctx: WorkspaceContext, documentId: unknown): { id: string; currency: string; version: number; lines: ContainerLine[] } {
  const doc =
    typeof documentId !== 'string'
      ? undefined
      : (ctx.store.db.prepare('SELECT id, type, status, currency, draft_version AS version FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { id: string; type: string; status: string; currency: string; version: number } | undefined);
  if (doc === undefined) return refuse('not_found', { documentId: documentId ?? null });
  if (doc.type !== 'invoice' || doc.status !== 'draft') return refuse('invalid_state', { documentId: doc.id, type: doc.type, status: doc.status, reason: 'containers go on a draft invoice' });
  return { ...doc, lines: ctx.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(ctx.workspaceId, doc.id) as ContainerLine[] };
}

interface MissingContainer {
  itemId: string;
  itemName: string | null;
  qty: number;
}
const missingOn = (ctx: WorkspaceContext, doc: { id: string; lines: readonly ContainerLine[] }): MissingContainer[] =>
  lackingContainers(ctx, doc.id, doc.lines).map((n) => ({ itemId: n.itemId, itemName: nameOf(ctx, 'item', n.itemId), qty: n.needed - n.standing }));

interface FillPlan {
  ops: Record<string, unknown>[];
  /** The containers an order of this invoice has as lines of its own: they never follow the goods. */
  ordered: ReadonlySet<string>;
  /** Which op puts which container on, and what of it an order bills with it. */
  parts: { ref: string; itemId: string; taken: TakenFromOrder | null }[];
}

/**
 * The lines that put them on the draft: from the order that has them, the rest as lines of their own. One place:
 * `container_missing` shows what `container_fill` writes.
 */
function fillPlan(ctx: WorkspaceContext, doc: { id: string; currency: string }, missing: readonly MissingContainer[]): { refused: Result } | FillPlan {
  const plan: FillPlan = { ops: [], ordered: orderedContainers(ctx, doc.id), parts: [] };
  const add = (itemId: string, line: Record<string, unknown>, taken: TakenFromOrder | null): void => {
    const ref = `c${plan.parts.length}`;
    plan.ops.push({ op: 'line_add', ref, line });
    plan.parts.push({ ref, itemId, taken });
  };
  for (const m of missing) {
    const from = takeFromOrders(ctx, doc, m.itemId, m.qty);
    if ('refused' in from) return from;
    for (const t of from.taken) add(m.itemId, t.line, t);
    if (from.rest > 0) add(m.itemId, containerLine(ctx, m.itemId, from.rest * 1000), null);
  }
  return plan;
}

/** One step of the draft's history that this act writes, with what it answers. */
function step(ctx: WorkspaceContext, documentId: string, write: () => { refused: Result } | { warnings: unknown[] }): Record<string, unknown> {
  let revisionId: string | null = null;
  let warnings: unknown[] = [];
  const run = (): Result => {
    const done = write();
    if ('refused' in done) return done.refused;
    warnings = done.warnings;
    return ok({});
  };
  must(withRevision(ctx, documentId, 'edit', run, { onRecorded: (id) => (revisionId = id) }));
  return { document: must(draftAnswer(ctx, documentId, {})).document, revisionId, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** These containers follow the goods from now on: one step of the draft's history. */
const followAgain = (ctx: WorkspaceContext, documentId: string, itemIds: readonly string[]): Record<string, unknown> => step(ctx, documentId, () => followContainers(ctx, documentId, { again: itemIds }));

/** `container_follow`: the pencil on a container line. Its number is again what the goods need. */
export function followLine(ctx: WorkspaceContext, input: { documentId?: unknown; lineId?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'container_follow', 'issue', input.idempotencyKey, false, () => {
    if (!containersFollow(ctx)) return refuse('setting_off', { setting: FOLLOW_SETTING });
    const doc = draftInvoice(ctx, input.documentId);
    const line = (doc.lines as (ContainerLine & { id: string })[]).find((l) => l.id === input.lineId);
    if (line === undefined) return refuse('not_found', { lineId: input.lineId ?? null });
    if (line.item_id === null || !isContainer(ctx, line.item_id)) return refuse('invalid_input', { field: 'lineId', reason: 'not the line of a container' });
    if ((line.unit_num ?? 1) !== (line.unit_den ?? 1)) return refuse('invalid_input', { field: 'lineId', reason: 'a container is counted in pieces; change the unit of the line first' });
    if (followRows(ctx, doc.id).some((r) => r.lineId === line.id && r.state === 'follows')) return ok({ documentId: doc.id, itemId: line.item_id, revisionId: null });
    return ok({ documentId: doc.id, itemId: line.item_id, ...followAgain(ctx, doc.id, [line.item_id]) });
  });
}

/** What an order of this invoice has goes on with its link, the rest as before: following the goods, or as lines. */
function fillFromOrders(ctx: WorkspaceContext, doc: { id: string; currency: string }, added: readonly MissingContainer[], follows: boolean): { refused: Result } | { warnings: unknown[] } {
  const plan = fillPlan(ctx, doc, added);
  if ('refused' in plan) return plan;
  const own = plan.parts.map((p) => !follows || plan.ordered.has(p.itemId));
  const done = compose(ctx, doc.id, plan.ops.filter((_op, i) => own[i]));
  if ('refused' in done) return done;
  linkTaken(ctx, doc.id, plan.parts.flatMap((p) => (p.taken === null ? [] : [{ ...p.taken, lineId: done.d.refs.get(p.ref) as string }])));
  const warnings = (done.answer as { warnings?: unknown[] }).warnings ?? [];
  if (!follows) return { warnings };
  const followed = followContainers(ctx, doc.id, { again: added.map((a) => a.itemId).filter((id) => !plan.ordered.has(id)) });
  return 'refused' in followed ? followed : { warnings: [...warnings, ...followed.warnings] };
}

export function fillContainers(ctx: WorkspaceContext, input: { documentId?: unknown; itemIds?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'container_fill', 'issue', input.idempotencyKey, false, () => {
    const only = input.itemIds;
    if (only !== undefined && (!Array.isArray(only) || only.length === 0 || only.some((id) => typeof id !== 'string' || id.length === 0))) return refuse('invalid_input', { field: 'itemIds' });
    const doc = draftInvoice(ctx, input.documentId);
    const added = missingOn(ctx, doc).filter((m) => only === undefined || (only as string[]).includes(m.itemId));
    if (added.length === 0) return ok({ documentId: doc.id, added });
    const follows = containersFollow(ctx) && doc.currency === baseCurrencyOf(ctx);
    const ordered = orderedContainers(ctx, doc.id);
    if (added.some((a) => ordered.has(a.itemId))) return ok({ documentId: doc.id, added, ...step(ctx, doc.id, () => fillFromOrders(ctx, doc, added, follows)) });
    if (follows) return ok({ documentId: doc.id, added, ...followAgain(ctx, doc.id, added.map((a) => a.itemId)) });
    const plan = fillPlan(ctx, doc, added);
    if ('refused' in plan) throw new ContainerAbort(plan.refused as Err);
    const edited = must(ctx.store.innerWrite('container_fill', () => documentEdit(ctx, { documentId: doc.id, ops: plan.ops, idempotencyKey: ctx.ids.next('ctnfill') })));
    return ok({ documentId: doc.id, added, document: edited.document, revisionId: edited.revisionId ?? null });
  });
}

/**
 * What `container_fill` would put on a draft invoice, and what it would cost: the edit itself runs and is rolled back.
 * Nothing is named where the company wants nothing said. A price that cannot be worked out leaves the amounts null and is
 * named in `problem`, in the words `container_fill` would refuse with.
 */
export function missingOnDraft(ctx: WorkspaceContext, input: { documentId?: unknown }): Result {
  const off = closed(ctx, true);
  if (off !== null) return off;
  try {
    const doc = draftInvoice(ctx, input.documentId);
    const level = getSetting<string>(ctx, MISSING_SETTING);
    const missing = level === 'off' ? [] : missingOn(ctx, doc);
    const base = { documentId: doc.id, draftVersion: doc.version, missing: level, count: missing.reduce((n, m) => n + m.qty, 0), currency: doc.currency };
    if (missing.length === 0) return ok({ ...base, containers: [], amountMinor: 0, problem: null });
    const plan = fillPlan(ctx, doc, missing);
    const tried = ('refused' in plan ? plan.refused : ctx.store.discardingChanges(() => documentEdit(ctx, { documentId: doc.id, ops: plan.ops, preview: true }))) as unknown as Record<string, unknown> & { ok: boolean };
    if (!tried.ok) {
      const { ok: _ok, ...problem } = tried;
      return ok({ ...base, containers: missing.map((m) => ({ ...m, unitMinor: null, amountMinor: null })), amountMinor: null, problem });
    }
    const refs = tried.refs as Record<string, string>;
    const lines = new Map((tried.lines as { id: string; unitPriceMinor: number; lineTotalMinor: number }[]).map((l) => [l.id, l]));
    const containers = missing.map((m) => {
      const own = ('refused' in plan ? [] : plan.parts).filter((p) => p.itemId === m.itemId).map((p) => lines.get(refs[p.ref] as string) as { unitPriceMinor: number; lineTotalMinor: number });
      const unitMinor = own[0]?.unitPriceMinor ?? null;
      // Some at the price of the order, some at today's: no one price stands for them, the amount does.
      return { ...m, unitMinor: own.every((l) => l.unitPriceMinor === unitMinor) ? unitMinor : null, amountMinor: own.reduce((n, l) => n + l.lineTotalMinor, 0) };
    });
    return ok({ ...base, containers, amountMinor: containers.reduce((n, c) => n + c.amountMinor, 0), problem: null });
  } catch (e) {
    if (e instanceof ContainerAbort) return e.result;
    throw e;
  }
}

// --- what is out ------------------------------------------------------------------------------------------------------

interface Deposit {
  id: string;
  documentId: string;
  number: string | null;
  contactId: string;
  day: string;
  position: number;
  itemId: string;
  qty: number;
  unitMinor: number;
  accountId: string;
  back: number;
  kept: number;
  stillOut: number;
  /** Of those still out, how many wait in draft credit notes. */
  inDrafts: number;
}

/**
 * Every stamped deposit of issued invoices, with what came back and what was kept, oldest invoice first. As of a day: an
 * invoice or a credit note counts from the day of its entry to the day that entry was reversed, a kept deposit likewise.
 */
function deposits(ctx: WorkspaceContext, of: { contactId?: string; itemId?: string }, asOf: string | null): Deposit[] {
  const until = asOf ?? '9999-12-31';
  // The entry of a document stands on `until`: booked by then, and not reversed by then.
  const stands = (doc: string): string =>
    `EXISTS (SELECT 1 FROM journal_entry e WHERE e.workspace_id = ${doc}.workspace_id AND e.id = ${doc}.posted_entry_id AND e.date <= @until
              AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.date <= @until))`;
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id, d.document_id AS documentId, doc.number, doc.contact_id AS contactId, doc.issue_date AS day, d.position, d.item_id AS itemId, d.qty, d.unit_minor AS unitMinor,
              d.account_id AS accountId,
              COALESCE((SELECT SUM(cl.quantity_milli) FROM document_line cl JOIN document cn ON cn.workspace_id = cl.workspace_id AND cn.id = cl.document_id
                         WHERE cl.workspace_id = d.workspace_id AND cn.credited_document_id = d.document_id AND cn.type = 'credit_note'
                           AND cl.credited_line_position = d.position AND ${stands('cn')}), 0) / 1000 AS back,
              COALESCE((SELECT SUM(cl.quantity_milli) FROM document_line cl JOIN document cn ON cn.workspace_id = cl.workspace_id AND cn.id = cl.document_id
                         WHERE cl.workspace_id = d.workspace_id AND cn.credited_document_id = d.document_id AND cn.type = 'credit_note' AND cn.status = 'draft'
                           AND cl.credited_line_position = d.position), 0) / 1000 AS inDrafts,
              COALESCE((SELECT SUM(l.qty) FROM container_keep_line l JOIN container_keep k ON k.workspace_id = l.workspace_id AND k.id = l.keep_id
                         WHERE l.workspace_id = d.workspace_id AND l.deposit_id = d.id AND k.on_day <= @until
                           AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = k.workspace_id AND r.id = k.reversal_id AND r.date <= @until)), 0) AS kept
         FROM container_deposit d JOIN document doc ON doc.workspace_id = d.workspace_id AND doc.id = d.document_id
        WHERE d.workspace_id = @ws AND (@contact IS NULL OR doc.contact_id = @contact) AND (@item IS NULL OR d.item_id = @item) AND ${stands('doc')}
        ORDER BY doc.issue_date, doc.number, d.position`,
    )
    .all({ ws: ctx.workspaceId, until, contact: of.contactId ?? null, item: of.itemId ?? null }) as Omit<Deposit, 'stillOut'>[];
  return rows.map((r) => {
    const stillOut = r.qty - r.back - r.kept;
    return { ...r, stillOut, inDrafts: Math.min(r.inDrafts, stillOut) };
  });
}

const openDeposits = (ctx: WorkspaceContext, of: { contactId?: string; itemId?: string }): Deposit[] => deposits(ctx, of, null).filter((d) => d.stillOut > 0);

interface Taken {
  deposit: Deposit;
  qty: number;
}
export interface ContainerLinesInput {
  contactId?: unknown;
  lines?: { itemId?: unknown; qty?: unknown }[];
}

/**
 * How many containers of each deposit may go back to the customer beside a loss: all that are out, less what the loss holds
 * back. Whole containers only, and none of an invoice whose loss forbids every credit note (`payments.credit_after_write_off`).
 */
function payableBeside(ctx: WorkspaceContext, rows: readonly Deposit[]): Map<string, number> {
  const refuses = getSetting<string>(ctx, 'payments.credit_after_write_off') === 'refuse';
  const lost = new Map([...new Set(rows.map((d) => d.documentId))].map((id) => [id, lossAgainstDeposits(ctx, id) === null ? null : deniedByLoss(ctx, id)]));
  return new Map(
    rows.map((d) => {
      const denied = lost.get(d.documentId) ?? null;
      if (denied === null) return [d.id, d.stillOut];
      return [d.id, refuses || d.unitMinor <= 0 ? 0 : Math.floor(payableMinorOf(d, denied) / d.unitMinor)];
    }),
  );
}

/** What of a deposit line can still be paid back beside a loss, in money. */
const payableMinorOf = (d: Deposit, denied: ReadonlyMap<number, number>): number => Math.max(0, (d.qty - d.back - d.inDrafts) * d.unitMinor - (denied.get(d.position) ?? 0));

/**
 * The deposits a call takes, oldest invoice first. More than the customer has is refused with what is out. Dated back
 * (`onDay`), it takes only what was out on that day and on every day since: a container that had come back by then, or was
 * kept already, would be counted twice in between. The refusal names the first day that works.
 *
 * On the way back (`forWayBack`) a deposit that a loss holds back is passed over when newer ones suffice: nobody can tell one
 * crate from another, and the customer has paid for those. When they do not suffice, the oldest are taken as ever, and the
 * refusal names the loss.
 *
 * `beside` is what the same slip counts as coming back and has not booked yet: it is passed over. On an invoice with a loss
 * so is what those containers need to stay payable, for a kept one lowers what may go back (`deniedByLoss`).
 */
function take(ctx: WorkspaceContext, input: ContainerLinesInput, onDay: string, forWayBack: boolean, beside: readonly Taken[] = []): { contactId: string; taken: Taken[] } {
  const { contactId } = input;
  if (typeof contactId !== 'string' || nameOf(ctx, 'contact', contactId) === null) return refuse('not_found', { contactId: contactId ?? null });
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MOST_LINES) return refuse('invalid_input', { field: 'lines', max: MOST_LINES });
  const taken: Taken[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of input.lines.entries()) {
    const l = raw ?? {};
    if (typeof l.itemId !== 'string' || nameOf(ctx, 'item', l.itemId) === null) return refuse('not_found', { itemId: l.itemId ?? null, index });
    if (!whole(l.qty)) return refuse('invalid_qty', { index, qty: l.qty ?? null });
    if (seen.has(l.itemId)) return refuse('invalid_input', { field: 'lines', index, reason: 'the same item twice' });
    seen.add(l.itemId);
    const wanted = l.qty;
    const open = openDeposits(ctx, { contactId, itemId: l.itemId }).map((deposit) => ({ deposit, days: outByDay(ctx, deposit) }));
    const aside = new Map(beside.map((t) => [t.deposit.id, t.qty]));
    const payableNow = aside.size === 0 ? null : payableBeside(ctx, open.map(({ deposit }) => deposit));
    const lessBeside = (deposit: Deposit, qty: number): number => {
      const waits = aside.get(deposit.id) ?? 0;
      const loses = waits > 0 && lossAgainstDeposits(ctx, deposit.documentId) !== null;
      return Math.max(0, loses ? Math.min(qty - waits, (payableNow?.get(deposit.id) ?? 0) - waits) : qty - waits);
    };
    /** What can be taken of each deposit on a day, less what waits in drafts or stands beside. */
    const free = (day: string): Taken[] => open.map(({ deposit, days }) => ({ deposit, qty: lessBeside(deposit, outFrom(days, day) - deposit.inDrafts) }));
    const sum = (rows: readonly Taken[]): number => rows.reduce((n, r) => n + r.qty, 0);
    const fill = (rows: readonly Taken[]): Taken[] => {
      let left = wanted;
      return rows.flatMap((r) => {
        const qty = Math.min(left, r.qty);
        left -= qty;
        return qty > 0 ? [{ deposit: r.deposit, qty }] : [];
      });
    };
    const now = open.map(({ deposit }) => ({ deposit, qty: lessBeside(deposit, deposit.stillOut - deposit.inDrafts) }));
    const stillOut = open.reduce((n, { deposit }) => n + deposit.stillOut, 0);
    if (sum(now) < wanted) {
      const inDrafts = open.reduce((n, { deposit }) => n + deposit.inDrafts, 0);
      return refuse('containers_not_out', { index, itemId: l.itemId, requested: wanted, stillOut, inDrafts, ...(aside.size > 0 ? { free: sum(now) } : {}) });
    }
    const then = free(onDay);
    if (sum(then) < wanted) {
      const firstDay = [...new Set(open.flatMap(({ days }) => days.map(([day]) => day)))].sort().find((day) => day > onDay && sum(free(day)) >= wanted) ?? null;
      const early = fill(now).find((t) => t.deposit.day > onDay);
      if (early !== undefined) return refuse('invalid_input', { field: 'onDay', reason: 'before_the_invoice', invoiceNumber: early.deposit.number, issuedOn: early.deposit.day, firstDay });
      return refuse('containers_not_out_then', { index, itemId: l.itemId, requested: wanted, onDay, outThen: sum(then), stillOut, firstDay });
    }
    if (forWayBack) {
      const payable = payableBeside(ctx, then.map((t) => t.deposit));
      const paid = then.map((t) => ({ deposit: t.deposit, qty: Math.min(t.qty, payable.get(t.deposit.id) ?? 0) }));
      taken.push(...fill(sum(paid) >= wanted ? paid : then));
      continue;
    }
    taken.push(...fill(then));
  }
  return { contactId, taken };
}

/**
 * What a proposal to pay back or to keep rests on (`vorschlagPin.ts`), for one item of it: which deposits it takes, and
 * everything of that item that came back, was kept or waits in a draft by now. A newer invoice, or another container, is
 * neither.
 */
export function containersAsked(ctx: WorkspaceContext, asked: { contactId: string; itemId: string; qty: number; onDay: string | null; back: boolean; beside?: number }): unknown {
  const { contactId, itemId, qty, onDay, back } = asked;
  const moved = deposits(ctx, { contactId, itemId }, null).filter((d) => d.back + d.kept + d.inDrafts > 0);
  let takes: unknown;
  try {
    const beside = asked.beside === undefined ? [] : goesBack(ctx, { contactId, lines: [{ itemId, qty: asked.beside }] });
    takes = take(ctx, { contactId, lines: [{ itemId, qty }] }, onDay ?? bookToday(ctx), back, beside).taken.map((t) => [t.deposit.id, t.qty]);
  } catch (e) {
    if (!(e instanceof ContainerAbort)) throw e;
    takes = (e.result as Err).error;
  }
  return [takes, moved.map((d) => [d.id, d.back, d.kept, d.inDrafts])];
}

const reasonOf = (reason: unknown): string | null => {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string' || reason.trim().length > MOST_REASON) return refuse('invalid_input', { field: 'reason', maxLength: MOST_REASON });
  return reason.trim() === '' ? null : reason.trim();
};

// --- back -------------------------------------------------------------------------------------------------------------

export interface ContainerReturnInput extends ContainerLinesInput {
  reason?: unknown;
  idempotencyKey?: unknown;
}

/** A deposit the customer never paid is not paid back, not even as a draft: said here, with the payment that lost it. */
function refuseLost(ctx: WorkspaceContext, parts: readonly Taken[]): void {
  const { documentId, number } = (parts[0] as Taken).deposit;
  const loss = lossAgainstDeposits(ctx, documentId);
  if (loss === null) return;
  const denied = deniedByLoss(ctx, documentId);
  for (const { deposit: d, qty } of parts) {
    const payableMinor = payableMinorOf(d, denied);
    if (qty * d.unitMinor > payableMinor) {
      refuse('deposit_written_off', { fromInvoiceId: documentId, invoiceNumber: number, position: d.position, itemId: d.itemId, requestedMinor: qty * d.unitMinor, payableMinor, ...depositLossDetail(loss) });
    }
  }
  // The credit note itself would be refused (`createCreditNote`): said before anything is written, so a plan says it too.
  if (getSetting<string>(ctx, 'payments.credit_after_write_off') === 'refuse') {
    refuse('invoice_not_creditable', { fromInvoiceId: documentId, invoiceNumber: number, reason: 'written_off', setting: 'payments.credit_after_write_off', hint: depositLossDetail(loss).hint });
  }
}

const perInvoice = (taken: readonly Taken[]): Map<string, Taken[]> => {
  const byInvoice = new Map<string, Taken[]>();
  for (const t of taken) byInvoice.set(t.deposit.documentId, [...(byInvoice.get(t.deposit.documentId) ?? []), t]);
  return byInvoice;
};

/** The deposits that go back for these lines, judged as the act judges them. */
function goesBack(ctx: WorkspaceContext, input: ContainerLinesInput): Taken[] {
  const { taken } = take(ctx, input, documentDayOf(ctx, ctx.clock.now()), true);
  for (const parts of perInvoice(taken).values()) refuseLost(ctx, parts);
  return taken;
}

const depositMinorOf = (parts: readonly Taken[]): number => parts.reduce((n, t) => n + t.qty * t.deposit.unitMinor, 0);

export function returnContainers(ctx: WorkspaceContext, input: ContainerReturnInput): Result {
  return act(ctx, 'container_return', 'issue', input.idempotencyKey, true, () => {
    const reason = reasonOf(input.reason) ?? 'Leergut zurück';
    const taken = goesBack(ctx, input);
    const issue = getSetting<string>(ctx, RETURN_NOTE_SETTING) === 'issue';
    const creditNotes = [...perInvoice(taken)].map(([fromInvoiceId, parts]) =>
      ctx.store.innerWrite('container_return', () => {
        const created = must(
          createCreditNote(ctx, {
            fromInvoiceId,
            mode: 'partial',
            lines: parts.map((t) => ({ position: t.deposit.position, quantityMilli: t.qty * 1000 })),
            orderEffect: 'none',
            reason,
            idempotencyKey: ctx.ids.next('ctnret'),
          }),
        );
        const id = (created.document as { id: string }).id;
        const issued: Record<string, unknown> = issue ? must(issueCreditNote(ctx, { creditNoteId: id, idempotencyKey: ctx.ids.next('ctnret') })) : {};
        const note = ctx.store.db.prepare('SELECT id, number, status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { id: string; number: string | null; status: string };
        return {
          creditNoteId: note.id,
          number: note.number,
          status: note.status,
          invoiceId: fromInvoiceId,
          invoiceNumber: (parts[0] as Taken).deposit.number,
          amountMinor: depositMinorOf(parts),
          lines: parts.map((t) => ({ itemId: t.deposit.itemId, itemName: nameOf(ctx, 'item', t.deposit.itemId), qty: t.qty, unitMinor: t.deposit.unitMinor })),
          // Whether a partner company got it too, or why not (A46 K3).
          ...(issued.icMirror === undefined ? {} : { icMirror: issued.icMirror }),
        };
      }),
    );
    return ok({ contactId: input.contactId, creditNotes, amountMinor: creditNotes.reduce((n, c) => n + c.amountMinor, 0) });
  });
}

// --- kept -------------------------------------------------------------------------------------------------------------

export interface ContainerKeepInput extends ContainerLinesInput {
  onDay?: unknown;
  taxCode?: unknown;
  /** What the same slip counts as coming back and has not booked yet: those containers are passed over. */
  beside?: ContainerLinesInput['lines'];
  reason?: unknown;
  keepId?: unknown;
  takeBack?: unknown;
  idempotencyKey?: unknown;
}

function judgeCode(ctx: WorkspaceContext, code: string, field: string): void {
  if (code === NOT_TAXED) return;
  if (ctx.store.db.prepare('SELECT 1 FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) === undefined) refuse('unknown_tax_code', { taxCode: code, field });
  const problem = salesCodeProblem(ctx, code);
  if (problem !== null) refuse(problem, { taxCode: code, field });
}

function keptAccount(ctx: WorkspaceContext): string {
  const stated = getSetting<string>(ctx, KEPT_ACCOUNT_SETTING).trim();
  const number = stated === '' ? defaultRevenueAccount(ctx) : stated;
  const id = accountByNumber(ctx, number);
  const row = id === undefined ? undefined : (ctx.store.db.prepare('SELECT type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { type: string; archived: number });
  if (id === undefined || row === undefined || row.archived === 1) return refuse('needs_account', { number, setting: KEPT_ACCOUNT_SETTING });
  if (row.type !== 'income') return refuse('account_type_mismatch', { number, expected: 'income', actual: row.type, setting: KEPT_ACCOUNT_SETTING });
  return id;
}

function besideOf(ctx: WorkspaceContext, input: ContainerKeepInput): Taken[] {
  if (input.beside === undefined || input.beside === null || (Array.isArray(input.beside) && input.beside.length === 0)) return [];
  try {
    return goesBack(ctx, { contactId: input.contactId, lines: input.beside });
  } catch (e) {
    if (e instanceof ContainerAbort) throw new ContainerAbort({ ...e.result, beside: true } as Err);
    throw e;
  }
}

/** The entry of kept deposits: each with its code, the lines to book, the amount and the tax in it. */
function priceKept(ctx: WorkspaceContext, taken: readonly Taken[], taxCode: unknown, day: string): { coded: (Taken & { code: string | null })[]; lines: VatJournalLine[]; amountMinor: number; taxMinor: number } {
  if (taxCode !== undefined && taxCode !== null && typeof taxCode !== 'string') return refuse('invalid_input', { field: 'taxCode' });
  const registered = vatRegisteredOn(ctx, day);
  const codeOf = (itemId: string): string | null => {
    if (!registered) return null;
    const code = taxCode ?? keptCodeOf(ctx, itemId);
    const missing = needsTaxCode(ctx, [{ taxCode: code }], { itemId, reason: 'say how the kept deposit is taxed: taxCode here, or keptTaxCode of the container; none is a code too' }, day);
    if (missing !== null) throw new ContainerAbort({ ...missing, field: 'taxCode' } as Err);
    judgeCode(ctx, code as string, 'taxCode');
    return code;
  };
  // One block per debt account and code: the tax is taken out of the whole amount once, never per crate.
  const revenue = keptAccount(ctx);
  const blocks = new Map<string, { account: string; code: string | null; amountMinor: number }>();
  const coded = taken.map((t) => ({ ...t, code: codeOf(t.deposit.itemId) }));
  for (const t of coded) {
    const key = JSON.stringify([t.deposit.accountId, t.code]);
    const block = blocks.get(key) ?? { account: t.deposit.accountId, code: t.code, amountMinor: 0 };
    block.amountMinor += t.qty * t.deposit.unitMinor;
    blocks.set(key, block);
  }
  const lines: VatJournalLine[] = [];
  let amountMinor = 0;
  let netMinor = 0;
  for (const b of blocks.values()) {
    let built: VatJournalLine[];
    try {
      built = buildVatLines(ctx, { counterAccount: b.account, revenueOrExpenseAccount: revenue, amountMinor: b.amountMinor, amountIsGross: true, taxCode: b.code, direction: 'output', supplyDate: day });
    } catch (e) {
      return refuse('vat_build_failed', { taxCode: b.code, reason: e instanceof Error ? e.message : String(e) });
    }
    lines.push(...built);
    amountMinor += b.amountMinor;
    netMinor += built.filter((l) => l.account === revenue).reduce((n, l) => n + (l.credit ?? 0) - (l.debit ?? 0), 0);
  }
  return { coded, lines, amountMinor, taxMinor: amountMinor - netMinor };
}

const keptCodeOf = (ctx: WorkspaceContext, itemId: string): string | null =>
  (ctx.store.db.prepare('SELECT kept_tax_code FROM container_item WHERE workspace_id = ? AND item_id = ?').pluck().get(ctx.workspaceId, itemId) as string | null | undefined) ?? null;

export function keepContainers(ctx: WorkspaceContext, input: ContainerKeepInput): Result {
  return act(ctx, 'container_keep', 'post', input.idempotencyKey, true, () => {
    if (input.takeBack !== undefined && typeof input.takeBack !== 'boolean') return refuse('invalid_input', { field: 'takeBack' });
    const today = bookToday(ctx);
    const day = input.onDay ?? today;
    if (typeof day !== 'string' || !isCalendarDay(day) || day > today) return refuse('invalid_input', { field: 'onDay', reason: 'a day as YYYY-MM-DD, not after today' });
    if (input.takeBack === true) return takeKeepBack(ctx, input.keepId, day);
    if (input.keepId !== undefined) return refuse('invalid_input', { field: 'keepId', reason: 'only with takeBack: true' });

    const reason = reasonOf(input.reason);
    const beside = besideOf(ctx, input);
    const { contactId, taken } = take(ctx, input, day, false, beside);
    const { coded, lines, amountMinor, taxMinor } = priceKept(ctx, taken, input.taxCode, day);
    const posted = must(
      postEventInternalChecked(
        ctx,
        'container deposit kept',
        { date: day, description: `Pfand behalten: ${nameOf(ctx, 'contact', contactId) ?? contactId}`.slice(0, 500), lines, source: 'manual', idempotencyKey: ctx.ids.next('ctnkeep') },
        'container_keep_internal',
      ),
    );
    const id = ctx.ids.next('ctnkeep');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('INSERT INTO container_keep (id, workspace_id, on_day, entry_id, amount_minor, tax_minor, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, day, posted.entryId, amountMinor, taxMinor, reason, at, ctx.actor);
    for (const t of coded) {
      ctx.store.db.prepare('INSERT INTO container_keep_line (id, workspace_id, keep_id, deposit_id, qty, tax_code) VALUES (?, ?, ?, ?, ?, ?)').run(ctx.ids.next('ctnkl'), ctx.workspaceId, id, t.deposit.id, t.qty, t.code);
    }
    ctx.audit.record({ entityKind: 'container_keep', entityId: id, action: 'create', actor: ctx.actor, at });
    return ok({ keep: keepView(ctx, id) });
  });
}

function takeKeepBack(ctx: WorkspaceContext, keepId: unknown, day: string): Result {
  const keep =
    typeof keepId !== 'string'
      ? undefined
      : (ctx.store.db.prepare('SELECT id, on_day, entry_id, taken_back_at FROM container_keep WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, keepId) as
          | { id: string; on_day: string; entry_id: string; taken_back_at: string | null }
          | undefined);
  if (keep === undefined) return refuse('not_found', { keepId: keepId ?? null });
  if (keep.taken_back_at !== null) return refuse('invalid_transition', { from: 'taken_back', to: 'taken_back', keepId: keep.id });
  if (day < keep.on_day) return refuse('invalid_input', { field: 'onDay', reason: 'before_it_was_kept', keptOn: keep.on_day });
  const reversed = must(reverseOwnedEntry(ctx, { entryId: keep.entry_id, date: day, idempotencyKey: ctx.ids.next('ctnkeep') }, CONTAINER_KEEP_OWNER));
  const at = ctx.clock.now();
  ctx.store.db
    .prepare('UPDATE container_keep SET reversal_id = ?, taken_back_at = ?, taken_back_by = ? WHERE workspace_id = ? AND id = ?')
    .run(reversed.reversalId, at, ctx.actor, ctx.workspaceId, keep.id);
  ctx.audit.record({ entityKind: 'container_keep', entityId: keep.id, action: 'take_back', actor: ctx.actor, at });
  return ok({ keep: keepView(ctx, keep.id) });
}

function keepView(ctx: WorkspaceContext, id: string): Record<string, unknown> {
  const k = ctx.store.db.prepare('SELECT * FROM container_keep WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as Record<string, string | number | null>;
  const lines = ctx.store.db
    .prepare(
      `SELECT d.item_id AS itemId, i.name AS itemName, l.qty, d.unit_minor AS unitMinor, l.tax_code AS taxCode, d.document_id AS invoiceId, doc.number AS invoiceNumber, doc.contact_id AS contactId
         FROM container_keep_line l JOIN container_deposit d ON d.workspace_id = l.workspace_id AND d.id = l.deposit_id
         JOIN document doc ON doc.workspace_id = d.workspace_id AND doc.id = d.document_id JOIN item i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
        WHERE l.workspace_id = ? AND l.keep_id = ? ORDER BY l.rowid`,
    )
    .all(ctx.workspaceId, id) as { contactId: string }[];
  return {
    id,
    contactId: lines[0]?.contactId ?? null,
    onDay: k.on_day,
    amountMinor: k.amount_minor,
    taxMinor: k.tax_minor,
    entryId: k.entry_id,
    reason: k.reason,
    createdAt: k.created_at,
    createdBy: k.created_by,
    takenBackAt: k.taken_back_at,
    takenBackOn: k.reversal_id === null ? null : ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').pluck().get(ctx.workspaceId, k.reversal_id),
    takenBackBy: k.taken_back_by,
    reversalId: k.reversal_id,
    lines: lines.map(({ contactId: _one, ...l }) => l),
  };
}

// --- what a slip would book ----------------------------------------------------------------------------------------------

/** What `body` refuses, as a value; null when it does not. */
function refusalOf(body: () => void): Err | null {
  try {
    body();
    return null;
  } catch (e) {
    if (e instanceof ContainerAbort) return e.result as Err;
    throw e;
  }
}

/** The same container at the same price is one line, whichever invoices charged it. */
function planLines(ctx: WorkspaceContext, parts: readonly Taken[]): { itemId: string; itemName: string | null; qty: number; unitMinor: number; amountMinor: number }[] {
  const sums = new Map<string, { itemId: string; unitMinor: number; qty: number }>();
  for (const { deposit: d, qty } of parts) {
    const key = JSON.stringify([d.itemId, d.unitMinor]);
    sums.set(key, { itemId: d.itemId, unitMinor: d.unitMinor, qty: (sums.get(key)?.qty ?? 0) + qty });
  }
  return [...sums.values()].map((l) => ({ itemId: l.itemId, itemName: nameOf(ctx, 'item', l.itemId), qty: l.qty, unitMinor: l.unitMinor, amountMinor: l.qty * l.unitMinor }));
}

const asLines = (v: ContainerLinesInput['lines']): NonNullable<ContainerLinesInput['lines']> => (v === undefined ? [] : v);

/**
 * What a slip would book, before anyone books it: `back` as `container_return` and `kept` as `container_keep` beside it would,
 * from the same code, so the figures a person reads are those of the documents. Nothing is written. What the act would refuse
 * stands in `refusal`, beside the lines as far as they are known.
 */
function slipPlan(ctx: WorkspaceContext, input: { contactId: string; back?: ContainerLinesInput['lines']; kept?: ContainerLinesInput['lines']; onDay?: unknown; taxCode?: unknown }): Record<string, unknown> {
  const today = bookToday(ctx);
  const onDay = (input.onDay as string | undefined) ?? today;
  let back: Taken[] = [];
  const backRefusal =
    asLines(input.back).length === 0
      ? null
      : refusalOf(() => {
          back = take(ctx, { contactId: input.contactId, lines: asLines(input.back) }, documentDayOf(ctx, ctx.clock.now()), true).taken;
          for (const parts of perInvoice(back).values()) refuseLost(ctx, parts);
        });
  let kept: Taken[] = [];
  let taxMinor: number | null = null;
  let codes: (string | null)[] = [];
  const keptLines = { contactId: input.contactId, lines: asLines(input.kept) };
  const keptRefusal =
    keptLines.lines.length === 0
      ? null
      : refusalOf(() => {
          // On a day that does not work the lines are those of today: only the day is wrong.
          kept = take(ctx, keptLines, today, false, back).taken;
          codes = [...new Set(kept.map((t) => (typeof input.taxCode === 'string' ? input.taxCode : keptCodeOf(ctx, t.deposit.itemId))))];
          kept = take(ctx, keptLines, onDay, false, back).taken;
          const priced = priceKept(ctx, kept, input.taxCode, onDay);
          taxMinor = priced.taxMinor;
          must(assertOpenForLines(ctx, onDay, priced.lines));
          // The act refuses the loss when what the same slip counts as coming back cannot go back.
          if (backRefusal !== null) throw new ContainerAbort({ ...backRefusal, beside: true } as Err);
        });
  return {
    back: {
      creditNotes: [...perInvoice(back)].map(([invoiceId, parts]) => ({ invoiceId, invoiceNumber: (parts[0] as Taken).deposit.number, amountMinor: depositMinorOf(parts), lines: planLines(ctx, parts) })),
      amountMinor: depositMinorOf(back),
      refusal: backRefusal,
    },
    // The same by invoice line: how many of each deposit go back and are kept.
    takes: [...new Map([...back, ...kept].map((t) => [t.deposit.id, t.deposit])).values()].map((d) => ({
      documentId: d.documentId,
      position: d.position,
      back: back.find((t) => t.deposit.id === d.id)?.qty ?? 0,
      kept: kept.find((t) => t.deposit.id === d.id)?.qty ?? 0,
    })),
    kept: { onDay, taxed: vatRegisteredOn(ctx, onDay), taxCodes: codes, lines: planLines(ctx, kept), amountMinor: depositMinorOf(kept), taxMinor, refusal: keptRefusal },
  };
}

/** The credit notes that bring containers of a customer back: what stands on the day, and the drafts of today. Newest first. */
function notesOf(ctx: WorkspaceContext, contactId: string, itemId: string | null, asOf: string | null): Record<string, unknown>[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT cn.id, cn.number, cn.status, cn.issue_date AS issuedOn, cn.created_at AS createdAt, e.date AS bookedOn, inv.id AS invoiceId, inv.number AS invoiceNumber,
              d.position, d.item_id AS itemId, i.name AS itemName, cl.quantity_milli / 1000 AS qty, d.unit_minor AS unitMinor,
              (SELECT COUNT(*) FROM document_line ol WHERE ol.workspace_id = cn.workspace_id AND ol.document_id = cn.id) AS allLines,
              (SELECT COUNT(*) FROM document_line ol JOIN container_deposit od ON od.workspace_id = ol.workspace_id AND od.document_id = inv.id AND od.position = ol.credited_line_position
                WHERE ol.workspace_id = cn.workspace_id AND ol.document_id = cn.id) AS containerLines
         FROM document cn JOIN document inv ON inv.workspace_id = cn.workspace_id AND inv.id = cn.credited_document_id
         JOIN document_line cl ON cl.workspace_id = cn.workspace_id AND cl.document_id = cn.id
         JOIN container_deposit d ON d.workspace_id = cn.workspace_id AND d.document_id = inv.id AND d.position = cl.credited_line_position
         JOIN item i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
         LEFT JOIN journal_entry e ON e.workspace_id = cn.workspace_id AND e.id = cn.posted_entry_id
        WHERE cn.workspace_id = @ws AND cn.type = 'credit_note' AND inv.contact_id = @contact AND cl.quantity_milli >= 1000 AND (@item IS NULL OR d.item_id = @item)
          AND ((@asOf IS NULL AND cn.status = 'draft')
               OR (e.date <= COALESCE(@asOf, '9999-12-31') AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id
                                                                            AND r.date <= COALESCE(@asOf, '9999-12-31'))))
        ORDER BY cn.rowid DESC, d.position`,
    )
    .all({ ws: ctx.workspaceId, contact: contactId, item: itemId, asOf }) as {
    id: string; number: string | null; status: string; issuedOn: string | null; createdAt: string; bookedOn: string | null; invoiceId: string; invoiceNumber: string | null;
    position: number; itemId: string; itemName: string; qty: number; unitMinor: number; allLines: number; containerLines: number;
  }[];
  const notes = new Map<string, typeof rows>();
  for (const r of rows) notes.set(r.id, [...(notes.get(r.id) ?? []), r]);
  return [...notes.values()]
    .map((lines) => {
      const n = lines[0] as (typeof rows)[number];
      return {
        creditNoteId: n.id,
        number: n.number,
        status: n.status,
        day: n.bookedOn ?? n.issuedOn ?? documentDayOf(ctx, n.createdAt),
        invoiceId: n.invoiceId,
        invoiceNumber: n.invoiceNumber,
        amountMinor: lines.reduce((sum, l) => sum + l.qty * l.unitMinor, 0),
        // A credit note may give goods back too: whoever cancels it cancels those with it.
        withGoods: n.allLines > n.containerLines,
        lines: lines.map((l) => ({ position: l.position, itemId: l.itemId, itemName: l.itemName, qty: l.qty, unitMinor: l.unitMinor })),
      };
    })
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
    .slice(0, MOST_ROWS);
}

// --- what each customer still has ----------------------------------------------------------------------------------------

export interface ContainerBalanceInput {
  contactId?: unknown;
  itemId?: unknown;
  asOf?: unknown;
  back?: ContainerLinesInput['lines'];
  kept?: ContainerLinesInput['lines'];
  onDay?: unknown;
  taxCode?: unknown;
}

/** The slip of a question, judged for its shape: null when it is a slip or none was asked. */
function slipProblem(ctx: WorkspaceContext, input: ContainerBalanceInput): Result | null {
  if (input.back === undefined && input.kept === undefined) return null;
  if (typeof input.contactId !== 'string') return err('invalid_input', { field: 'contactId', reason: 'back and kept are the slip of one customer' });
  if (input.asOf !== undefined) return err('invalid_input', { field: 'asOf', reason: 'a slip books from today' });
  for (const field of ['back', 'kept'] as const) if (input[field] !== undefined && !Array.isArray(input[field])) return err('invalid_input', { field });
  const { onDay } = input;
  if (onDay !== undefined && (typeof onDay !== 'string' || !isCalendarDay(onDay) || onDay > bookToday(ctx))) return err('invalid_input', { field: 'onDay', reason: 'a day as YYYY-MM-DD, not after today' });
  return null;
}

export function containerBalance(ctx: WorkspaceContext, input: ContainerBalanceInput): Result {
  const off = closed(ctx, false);
  if (off !== null) return off;
  for (const field of ['contactId', 'itemId'] as const) if (input[field] !== undefined && typeof input[field] !== 'string') return err('invalid_input', { field });
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !isCalendarDay(input.asOf))) return err('invalid_input', { field: 'asOf', reason: 'a day as YYYY-MM-DD' });
  const slip = slipProblem(ctx, input);
  if (slip !== null) return slip;
  const of = { ...(typeof input.contactId === 'string' ? { contactId: input.contactId } : {}), ...(typeof input.itemId === 'string' ? { itemId: input.itemId } : {}) };
  const asOf = (input.asOf as string | undefined) ?? null;
  const all = deposits(ctx, of, asOf);
  const groups = new Map<string, Deposit[]>();
  for (const d of all) groups.set(JSON.stringify([d.contactId, d.itemId]), [...(groups.get(JSON.stringify([d.contactId, d.itemId])) ?? []), d]);
  const sum = (rows: readonly Deposit[], f: (d: Deposit) => number): number => rows.reduce((n, d) => n + f(d), 0);
  const rows = [...groups.values()].map((g) => {
    const first = g[0] as Deposit;
    return {
      contactId: first.contactId,
      contactName: nameOf(ctx, 'contact', first.contactId),
      itemId: first.itemId,
      itemName: nameOf(ctx, 'item', first.itemId),
      out: sum(g, (d) => d.qty),
      back: sum(g, (d) => d.back),
      kept: sum(g, (d) => d.kept),
      stillOut: sum(g, (d) => d.stillOut),
      depositMinor: sum(g, (d) => d.stillOut * d.unitMinor),
      // The drafts of today say nothing about an earlier day.
      ...(asOf === null ? { inDrafts: sum(g, (d) => d.inDrafts) } : {}),
      since: g.find((d) => d.stillOut > 0)?.day ?? null,
    };
  });
  rows.sort((a, b) => b.depositMinor - a.depositMinor || (a.contactName ?? '').localeCompare(b.contactName ?? '', 'de-CH') || (a.itemName ?? '').localeCompare(b.itemName ?? '', 'de-CH'));
  const one = typeof input.contactId === 'string';
  const keeps = one
    ? (ctx.store.db
        .prepare(
          `SELECT DISTINCT k.id FROM container_keep k JOIN container_keep_line l ON l.workspace_id = k.workspace_id AND l.keep_id = k.id
             JOIN container_deposit d ON d.workspace_id = l.workspace_id AND d.id = l.deposit_id JOIN document doc ON doc.workspace_id = d.workspace_id AND doc.id = d.document_id
            WHERE k.workspace_id = ? AND doc.contact_id = ? AND k.on_day <= ? ORDER BY k.on_day DESC, k.rowid DESC LIMIT ${MOST_ROWS}`,
        )
        .pluck()
        .all(ctx.workspaceId, input.contactId, asOf ?? '9999-12-31') as string[])
    : [];
  return ok({
    asOf,
    rows: rows.slice(0, MOST_ROWS),
    total: rows.length,
    stillOut: sum(all, (d) => d.stillOut),
    depositMinor: sum(all, (d) => d.stillOut * d.unitMinor),
    // One customer: which invoices the containers went out with, and what was kept.
    ...(one
      ? {
          invoices: all.slice(-MOST_ROWS).map((d) => ({ documentId: d.documentId, number: d.number, day: d.day, position: d.position, itemId: d.itemId, itemName: nameOf(ctx, 'item', d.itemId), qty: d.qty, unitMinor: d.unitMinor, back: d.back, kept: d.kept, stillOut: d.stillOut, ...(asOf === null ? { inDrafts: d.inDrafts } : {}) })),
          notes: notesOf(ctx, input.contactId as string, of.itemId ?? null, asOf),
          keeps: keeps.map((id) => keepView(ctx, id)),
          ...(input.back !== undefined || input.kept !== undefined ? { plan: slipPlan(ctx, { ...input, contactId: input.contactId as string }) } : {}),
        }
      : {}),
  });
}

/** Whether an item is a container now, for the callers outside. */
export { isContainer };
