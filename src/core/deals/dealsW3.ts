/**
 * D235 W3 (C01 §2b, US-C01.9 to US-C01.17): the deal's own field history, archive and copy, the reads the card
 * and the detail show (timeline, next task, chain), the deal CSV, and the lost reason list.
 *
 * NOTHING HERE POSTS (D92). A deal is CRUD over an estimate; these are its bookkeeping-free riders.
 *
 * THE HISTORY IS APPEND-ONLY. `deal_history` refuses UPDATE and DELETE by trigger (schema.ts); every write that
 * changes a stage, a value, a probability, a close date, a contact, a title, a status or the archive mark appends
 * one row per changed field, written by the verb that made the change, inside its transaction.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { csvCell } from '../sales/salesOrders.js';
import { readContact, resolveMergeChain } from '../sales/contact.js';
import { logActivity } from '../sales/contactActivity.js';
import { firstOpenStage } from './pipelines.js';
import { idempotentWrite } from './memo.js';

/** One changed field: what it was, what it is (text, `null` for empty). */
export interface DealChange {
  field: string;
  from: string | number | null;
  to: string | number | null;
}

const asText = (v: string | number | null): string | null => (v === null ? null : String(v));

/** Append one history row per changed field (§H-TENANT; within the caller's transaction). Unchanged fields write nothing. */
export function recordDealHistory(ctx: WorkspaceContext, dealId: string, verb: string, changes: readonly DealChange[]): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO deal_history (id, workspace_id, deal_id, verb, field, from_value, to_value, actor, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const at = ctx.clock.now();
  for (const c of changes) {
    const from = asText(c.from);
    const to = asText(c.to);
    if (from === to) continue;
    insert.run(ctx.ids.next('dhis'), ctx.workspaceId, dealId, verb, c.field, from, to, ctx.actor, at);
  }
}

interface DealBasics {
  id: string;
  status: string;
  archived_at: string | null;
  contact_id: string;
  pipeline_id: string;
  title: string;
  value_minor: number;
  currency: string;
  value_base_minor: number;
  fx_rate: string;
  expected_close_on: string | null;
}

function readBasics(ctx: WorkspaceContext, dealId: string): DealBasics | undefined {
  return ctx.store.db
    .prepare('SELECT id, status, archived_at, contact_id, pipeline_id, title, value_minor, currency, value_base_minor, fx_rate, expected_close_on FROM deal WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, dealId) as DealBasics | undefined;
}

// --- Archive (US-C01.11, row deal-archive) ---------------------------------------------------------

/**
 * Archive or unarchive a deal: an archived deal leaves the board and the open forecast, keeps its timeline and its
 * history, and a won archived deal still counts in vs-actual (history is never rewritten). A re-archive of an
 * archived deal is a state assertion and writes nothing.
 */
export function setDealArchived(
  ctx: WorkspaceContext,
  input: { dealId: string; idempotencyKey?: string },
  archived: boolean,
): Result {
  const deal = readBasics(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  const verb = archived ? 'deals_archive' : 'deals_unarchive';
  const run = (): Result => {
    if ((deal.archived_at !== null) === archived) {
      return ok({ dealId: deal.id, archivedAt: deal.archived_at, archivedDealId: null });
    }
    const at = archived ? ctx.clock.now() : null;
    ctx.store.db.prepare('UPDATE deal SET archived_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(at, ctx.clock.now(), ctx.workspaceId, deal.id);
    recordDealHistory(ctx, deal.id, verb, [{ field: 'archived', from: deal.archived_at === null ? 'no' : 'yes', to: archived ? 'yes' : 'no' }]);
    return ok({ dealId: deal.id, archivedAt: at, archivedDealId: archived ? deal.id : null });
  };
  return idempotentWrite(ctx, verb, input.idempotencyKey, run);
}

// --- Duplicate (US-C01.11, row deal-duplicate) -----------------------------------------------------

/**
 * Copy a deal (title, value with its frozen FX trio, lines, expected close) into the first open stage of its
 * pipeline, optionally for another contact. The copy is a new open deal; its quote, status, close day and history
 * are not copied. The FX trio is copied as frozen (the copy is the same estimate), never re-derived.
 */
export function duplicateDeal(
  ctx: WorkspaceContext,
  input: { dealId: string; contactId?: string; title?: string; idempotencyKey?: string },
): Result {
  const deal = readBasics(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  let contactId = deal.contact_id;
  if (input.contactId !== undefined) {
    const contact = readContact(ctx, input.contactId);
    if (contact === undefined) return err('contact_not_found', { contactId: input.contactId });
    contactId = resolveMergeChain(ctx, contact).id;
  }
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.trim() === '')) return err('invalid_input', { field: 'title' });
  const run = (): Result => {
    const stage = firstOpenStage(ctx, deal.pipeline_id);
    if (stage === undefined) return err('pipeline_has_no_open_stage', { pipelineId: deal.pipeline_id });
    const id = ctx.ids.next('deal');
    const now = ctx.clock.now();
    const title = input.title?.trim() ?? deal.title;
    ctx.store.db
      .prepare(
        `INSERT INTO deal (
           id, workspace_id, contact_id, pipeline_id, stage_id, title, status,
           probability, probability_overridden, value_minor, currency, value_base_minor, fx_rate,
           expected_close_on, lost_reason, quote_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(id, ctx.workspaceId, contactId, deal.pipeline_id, stage.id, title, stage.probability, deal.value_minor, deal.currency, deal.value_base_minor, deal.fx_rate, deal.expected_close_on, now, now);
    const lines = ctx.store.db
      .prepare('SELECT position, item_id, description, quantity_milli, unit_price_minor, tax_code FROM deal_line WHERE workspace_id = ? AND deal_id = ? ORDER BY position')
      .all(ctx.workspaceId, deal.id) as { position: number; item_id: string | null; description: string | null; quantity_milli: number; unit_price_minor: number; tax_code: string | null }[];
    const insertLine = ctx.store.db.prepare(
      `INSERT INTO deal_line (id, workspace_id, deal_id, position, item_id, description, quantity_milli, unit_price_minor, tax_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // The labels travel with the copy (US-C01.10).
    ctx.store.db
      .prepare('UPDATE deal SET labels = (SELECT d.labels FROM deal d WHERE d.workspace_id = ? AND d.id = ?) WHERE workspace_id = ? AND id = ?')
      .run(ctx.workspaceId, deal.id, ctx.workspaceId, id);
    for (const l of lines) insertLine.run(ctx.ids.next('dline'), ctx.workspaceId, id, l.position, l.item_id, l.description, l.quantity_milli, l.unit_price_minor, l.tax_code, now);
    logActivity(ctx, { contactId, dealId: id, kind: 'note', body: `Deal kopiert: ${title}` });
    return ok({ dealId: id, duplicatedFromId: deal.id });
  };
  return idempotentWrite(ctx, 'deals_duplicate', input.idempotencyKey, run);
}

// --- History read (US-C01.12, row deal-history) ----------------------------------------------------

/** Who changed what on a deal, oldest first (P5). */
export function dealHistory(ctx: WorkspaceContext, input: { dealId: string }): Result {
  const deal = readBasics(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  const rows = ctx.store.db
    .prepare('SELECT verb, field, from_value, to_value, actor, at FROM deal_history WHERE workspace_id = ? AND deal_id = ? ORDER BY at, rowid')
    .all(ctx.workspaceId, deal.id) as { verb: string; field: string; from_value: string | null; to_value: string | null; actor: string; at: string }[];
  return ok({
    dealId: deal.id,
    history: rows.map((r) => ({ verb: r.verb, field: r.field, from: r.from_value, to: r.to_value, actor: r.actor, at: r.at })),
  });
}

// --- Read riders for deals_list (US-C01.12, .14) ---------------------------------------------------

export interface NextTask {
  id: string;
  title: string;
  dueAt: string | null;
  reminderAt: string | null;
}

/** The next open E03 task linked to a deal (act-next): the earliest due or reminder day first, undated last. */
export function nextTaskOf(ctx: WorkspaceContext, dealId: string): NextTask | null {
  const row = ctx.store.db
    .prepare(
      `SELECT id, title, due_at, reminder_at FROM task
        WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ? AND status IN ('open', 'doing')
        ORDER BY COALESCE(due_at, reminder_at) IS NULL, COALESCE(due_at, reminder_at), created_at LIMIT 1`,
    )
    .get(ctx.workspaceId, dealId) as { id: string; title: string; due_at: string | null; reminder_at: string | null } | undefined;
  return row === undefined ? null : { id: row.id, title: row.title, dueAt: row.due_at, reminderAt: row.reminder_at };
}

/** The deal's own timeline (deal-timeline): the contact activities stamped with its id, newest first. */
export function timelineOf(ctx: WorkspaceContext, dealId: string): { id: string; kind: string; typeLabel: string | null; body: string; occurredAt: string }[] {
  const rows = ctx.store.db
    .prepare('SELECT id, kind, type_label, body, occurred_at FROM contact_activity WHERE workspace_id = ? AND deal_id = ? ORDER BY occurred_at DESC, rowid DESC LIMIT 100')
    .all(ctx.workspaceId, dealId) as { id: string; kind: string; type_label: string | null; body: string; occurred_at: string }[];
  // D235 W5 (US-C01.20): an own activity type's label rides beside the stored kind.
  return rows.map((r) => ({ id: r.id, kind: r.kind, typeLabel: r.type_label ?? null, body: r.body, occurredAt: r.occurred_at }));
}

export interface DealChain {
  quote: { id: string; number: string | null; status: string } | null;
  orders: { id: string; number: string | null; status: string }[];
  invoices: { id: string; number: string | null; status: string }[];
}

/**
 * The deal's chain (use-deal-chain): its quote, the D03 orders raised from that quote, and the invoices reached
 * from either (an A10 conversion's `source_document_id`, directly or through an A10 order document, and a D03
 * order's invoiced lines). A read; it judges nothing.
 */
export function chainOf(ctx: WorkspaceContext, quoteId: string | null): DealChain {
  // The chain names documents (numbers and statuses), so it needs `read_sales` like the documents themselves; a
  // deals-only caller sees an empty chain, never another domain's documents.
  if (quoteId === null || !readsSales(ctx)) return { quote: null, orders: [], invoices: [] };
  const db = ctx.store.db;
  const quote = db.prepare('SELECT id, number, status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, quoteId) as DealChain['quote'] | undefined;
  const orders = db
    .prepare('SELECT id, number, status FROM sales_order WHERE workspace_id = ? AND quote_id = ? ORDER BY created_at')
    .all(ctx.workspaceId, quoteId) as DealChain['orders'];
  const invoices = db
    .prepare(
      `SELECT d.id, d.number, d.status FROM document d
        WHERE d.workspace_id = ? AND d.type = 'invoice' AND (
              d.source_document_id = ?
           OR d.source_document_id IN (SELECT o.id FROM document o WHERE o.workspace_id = d.workspace_id AND o.type = 'order' AND o.source_document_id = ?)
           OR d.id IN (SELECT sli.invoice_id FROM so_line_invoice sli
                         JOIN so_line sl ON sl.workspace_id = sli.workspace_id AND sl.id = sli.so_line_id
                         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
                        WHERE sli.workspace_id = d.workspace_id AND so.quote_id = ?))
        ORDER BY d.created_at`,
    )
    .all(ctx.workspaceId, quoteId, quoteId, quoteId) as DealChain['invoices'];
  return { quote: quote ?? null, orders, invoices };
}

// --- CSV (US-C01.13, the deal half of list-export) -------------------------------------------------

export interface DealCsvRow {
  title: string;
  contactName: string;
  stageName: string;
  status: string;
  valueMinor: number;
  currency: string;
  weightedMinor: number;
  expectedCloseOn: string | null;
  /** The book's day of the close (the caller cuts it through the chokepoint). */
  closedOn: string | null;
}

/** The deal CSV: semicolon-separated, every cell through the shared formula guard `csvCell` (never a CSV without it). */
export function dealsCsv(rows: readonly DealCsvRow[], baseCurrency: string): string {
  const money = (minor: number) => (minor / 100).toFixed(2);
  const header = ['Titel', 'Kontakt', 'Phase', 'Status', 'Wert', 'Währung', `Gewichtet (${baseCurrency})`, 'Erwarteter Abschluss', 'Abgeschlossen am'];
  const lines = rows.map((r) => [r.title, r.contactName, r.stageName, r.status, money(r.valueMinor), r.currency, money(r.weightedMinor), r.expectedCloseOn ?? '', r.closedOn ?? '']);
  return [header, ...lines].map((cells) => cells.map((c) => csvCell(c)).join(';')).join('\r\n');
}

// --- Lost reasons (US-C01.17, row lost-list) -------------------------------------------------------

/** The workspace's lost reasons (`deals.lost_reasons`, semicolon-separated), trimmed, empties dropped. */
export function lostReasonList(ctx: WorkspaceContext): string[] {
  const raw = getSetting<string>(ctx, 'deals.lost_reasons');
  return raw
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * Check a lost reason against `deals.lost_reason_mode`: `list_or_free` (default) takes a list entry or free text,
 * `free` any text, `list` only an entry of the list. No reason is allowed (D204) unless `deals.lost_reason_required = on`.
 * Answers the refusal or null.
 */
export function refuseLostReason(ctx: WorkspaceContext, reason: string | null): Result | null {
  // D235 W5 (US-C01.17, lost-required): under deals.lost_reason_required = on a lost mark names a reason.
  if (reason === null && getSetting<string>(ctx, 'deals.lost_reason_required') === 'on') {
    return err('invalid_input', { field: 'lostReason', reason: 'required (deals.lost_reason_required)' });
  }
  if (reason === null) return null;
  if (getSetting<string>(ctx, 'deals.lost_reason_mode') !== 'list') return null;
  const list = lostReasonList(ctx);
  if (list.includes(reason)) return null;
  return err('invalid_input', { field: 'lostReason', reason: 'an entry of deals.lost_reasons', allowed: list });
}

// --- The contact's sales state (US-C01.14, row id-lifecycle) ---------------------------------------

/**
 * Derived, never stored: "customer" since the issue day of the contact's first ISSUED invoice (a draft or a cancelled
 * one does not count); else "prospect" while the contact has an open deal; else null.
 *
 * THE INVOICE HALF NEEDS `read_sales`. `deals_list` gates on `deals.read` only, so the invoice dates are read only
 * when the caller also holds the capability that reads invoices (`get_document`'s `read_sales`); without it the
 * answer is the deal-only state ("prospect" or null), and nothing says whether the contact was ever invoiced.
 */
export function contactLifecycle(ctx: WorkspaceContext, contactId: string): { state: 'customer'; since: string } | { state: 'prospect' } | null {
  if (!readsSales(ctx)) return dealOnlyLifecycle(ctx, contactId);
  const first = ctx.store.db
    .prepare(
      `SELECT MIN(issue_date) AS since FROM document
        WHERE workspace_id = ? AND contact_id = ? AND type = 'invoice' AND status NOT IN ('draft', 'cancelled') AND issue_date IS NOT NULL`,
    )
    .get(ctx.workspaceId, contactId) as { since: string | null };
  if (first.since !== null) return { state: 'customer', since: first.since };
  return dealOnlyLifecycle(ctx, contactId);
}

/** True when the caller may read sales documents (quotes, orders, invoices): `read_sales`, as `get_document`. */
export function readsSales(ctx: WorkspaceContext): boolean {
  return ctx.capabilities.assert('read_sales').ok;
}

/** The part of the sales state that deals alone say: "prospect" while the contact has an open deal, else null. */
function dealOnlyLifecycle(ctx: WorkspaceContext, contactId: string): { state: 'prospect' } | null {
  const open = ctx.store.db
    .prepare(`SELECT 1 FROM deal WHERE workspace_id = ? AND contact_id = ? AND status = 'open' AND archived_at IS NULL LIMIT 1`)
    .get(ctx.workspaceId, contactId);
  return open === undefined ? null : { state: 'prospect' };
}

// --- Labels (US-C01.10, row deal-labels) -----------------------------------------------------------

/** Validate a deal's labels: a list of texts, each trimmed and at most 40 characters, at most 20, deduplicated. */
export function normaliseLabels(raw: unknown): Result | { labels: string[] } {
  if (!Array.isArray(raw)) return err('invalid_input', { field: 'labels', reason: 'a list of texts' });
  const out: string[] = [];
  for (const [i, v] of raw.entries()) {
    if (typeof v !== 'string') return err('invalid_input', { field: `labels[${i}]` });
    const label = v.trim();
    if (label === '') continue;
    if (label.length > 40) return err('invalid_input', { field: `labels[${i}]`, maxLength: 40 });
    if (!out.some((o) => o.toLowerCase() === label.toLowerCase())) out.push(label);
  }
  if (out.length > 20) return err('invalid_input', { field: 'labels', maxItems: 20 });
  return { labels: out };
}

/** A stored labels cell read back as a list (NULL or unreadable is none). */
export function labelsOf(cell: string | null | undefined): string[] {
  if (cell === null || cell === undefined || cell === '') return [];
  try {
    const parsed: unknown = JSON.parse(cell);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}
