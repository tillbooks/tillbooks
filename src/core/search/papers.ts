/**
 * What a person remembers of a paper: the customer, an amount, a day, a word of a line («Muster 1250»). The readers of the four
 * paper kinds (offers, invoices and credit notes; supplier bills; orders; purchase orders) and of the kinds a person knows by a
 * name that stands elsewhere (employee, retainer, recurring invoice). Same contract as `records.ts`: one tenant-scoped SELECT per
 * kind, newest first, at most `RECORD_SCAN_LIMIT` rows; `recordQuery.ts` decides what matches.
 *
 * THE JOIN FENCE: what a kind borrows from another kind is read only by a caller who may read that one too. A contact's name needs
 * `read_master_data`, what goods cost needs `ITEM_COSTS_CAPABILITY`. Without the right it is neither shown NOR matched, because a
 * hit on a withheld name would confirm it. An employee is found by name alone, never by an AHV number, a wage or a claim.
 */

import type { WorkspaceContext } from '../context.js';
import type { Capability } from '../access/capabilities.js';
import { ITEM_COSTS_CAPABILITY } from '../access/itemCosts.js';
import { correctedWordSql } from '../sales/issuedChanges.js';
import { searchText } from './recordQuery.js';
import { RECORD_SCAN_LIMIT, amountList, type RecordCandidate, type RecordReader } from './candidate.js';

const mayRead = (ctx: WorkspaceContext, capability: Capability): boolean => ctx.capabilities.assert(capability).ok;

interface PaperRow {
  id: string;
  title: string | null;
  created_at: string;
  contact: string | null;
  /** The paper's own words: its number or name, its lines. `title` may fall back to a word nobody wrote (`invoice`), so it is not read. */
  words: string | null;
  day: string | null;
  days: string | null;
  amount: number | null;
  amounts: string | null;
  currency: string | null;
}

/** `sql` selects a `PaperRow` (a kind without a title is called by its contact, else by its kind) with `:contact` and `:costs` as 1 or 0, so a withheld value never leaves the database. */
function paperReader(kind: string, sql: string): RecordReader {
  return (ctx) => {
    const rows = ctx.store.db.prepare(`${sql} ORDER BY p.created_at DESC, p.id LIMIT :limit`).all({
      ws: ctx.workspaceId,
      limit: RECORD_SCAN_LIMIT,
      contact: mayRead(ctx, 'read_master_data') ? 1 : 0,
      costs: mayRead(ctx, ITEM_COSTS_CAPABILITY) ? 1 : 0,
    }) as PaperRow[];
    return rows.map((r): RecordCandidate => ({
      id: r.id,
      title: r.title ?? r.contact ?? kind,
      createdAt: r.created_at,
      ...(r.contact !== null && r.title !== null ? { snippet: r.contact } : {}),
      ...(r.title === null ? { borrowed: true as const } : {}),
      ...(r.day !== null ? { date: r.day } : {}),
      ...(r.amount !== null ? { amountMinor: r.amount } : {}),
      ...(r.amount !== null && r.currency !== null ? { currency: r.currency } : {}),
      text: searchText([r.contact, r.words]),
      amounts: [...(r.amount !== null && r.amount !== 0 ? [r.amount] : []), ...amountList(r.amounts)],
      dates: (r.days ?? '').split(' ').filter((d) => d !== ''),
    }));
  };
}

/** The name of the contact a paper is for, or null without the right. `:costs` stands in every question, since every name must be bound. */
const contactOf = (column: string): string =>
  `CASE WHEN :contact = 1 THEN (SELECT c.name FROM contact c WHERE c.workspace_id = p.workspace_id AND c.id = p.${column}) END AS contact`;
const ofWorkspace = 'p.workspace_id = :ws AND :costs IS NOT NULL';

/** Read beside the kind's own columns in `searchGlobal`: more of a named kind, never instead of it. */
export const PAPER_READERS: Readonly<Record<string, RecordReader>> = {
  document: paperReader(
    'document',
    `SELECT p.id, COALESCE(p.number, p.type) AS title, p.created_at, ${contactOf('contact_id')},
            concat_ws(' ', p.number, p.title, p.customer_reference, p.notes,
              ${correctedWordSql('p', 'title')}, ${correctedWordSql('p', 'reference')}, ${correctedWordSql('p', 'notes')},
              (SELECT group_concat(l.description, ' ') FROM document_line l WHERE l.workspace_id = p.workspace_id AND l.document_id = p.id)) AS words,
            p.issue_date AS day, concat_ws(' ', p.issue_date, p.due_date, p.valid_until) AS days,
            p.total_minor AS amount,
            concat_ws(',', p.subtotal_minor,
              (SELECT group_concat(l.line_total_minor) FROM document_line l WHERE l.workspace_id = p.workspace_id AND l.document_id = p.id)) AS amounts,
            p.currency
       FROM document p WHERE ${ofWorkspace}`,
  ),
  vendor_bill: paperReader(
    'vendor_bill',
    `SELECT p.id, COALESCE(p.vendor_reference, p.bill_date) AS title, p.created_at, ${contactOf('contact_id')},
            concat_ws(' ', p.vendor_reference, p.title, p.note, p.receipt_ref, p.payment_reference,
              (SELECT group_concat(l.text, ' ') FROM vendor_bill_line l WHERE l.workspace_id = p.workspace_id AND l.vendor_bill_id = p.id)) AS words,
            p.bill_date AS day, concat_ws(' ', p.bill_date, p.due_date) AS days,
            p.gross_minor AS amount, concat_ws(',', p.net_minor, p.payable_minor) AS amounts, p.currency
       FROM vendor_bill p WHERE ${ofWorkspace}`,
  ),
  sales_order: paperReader(
    'sales_order',
    `SELECT p.id, p.number AS title, p.created_at, ${contactOf('contact_id')},
            concat_ws(' ', p.number, p.customer_reference, p.notes,
              (SELECT group_concat(l.description, ' ') FROM so_line l WHERE l.workspace_id = p.workspace_id AND l.sales_order_id = p.id)) AS words,
            p.order_date AS day, concat_ws(' ', p.order_date, p.expected_on) AS days,
            NULL AS amount, NULL AS amounts, p.currency
       FROM sales_order p WHERE ${ofWorkspace}`,
  ),
  po: paperReader(
    'po',
    `SELECT p.id, p.number AS title, p.created_at, ${contactOf('supplier_contact_id')},
            concat_ws(' ', p.number, p.supplier_reference, p.note,
              (SELECT group_concat(l.description, ' ') FROM po_line l WHERE l.workspace_id = p.workspace_id AND l.po_id = p.id)) AS words,
            p.order_date AS day, concat_ws(' ', p.order_date, p.expected_on) AS days,
            CASE WHEN :costs = 1 THEN p.total_rappen END AS amount, NULL AS amounts, p.currency
       FROM purchase_order p WHERE ${ofWorkspace}`,
  ),
};

/** Kinds that are records only (`SEARCHABLE_RECORD_KINDS`): their own fields of the workspace are not searched. */
export const NAMED_RECORD_READERS: Readonly<Record<string, RecordReader>> = {
  employee: (ctx) =>
    (
      ctx.store.db
        .prepare('SELECT id, first_name, last_name, created_at FROM employee WHERE workspace_id = ? AND archived = 0 ORDER BY created_at DESC, id LIMIT ?')
        .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as { id: string; first_name: string; last_name: string; created_at: string }[]
    ).map((r) => ({
      id: r.id,
      title: `${r.first_name} ${r.last_name}`.trim(),
      createdAt: r.created_at,
      text: searchText([r.first_name, r.last_name]),
      amounts: [],
      dates: [],
    })),
  retainer: paperReader(
    'retainer',
    `SELECT p.id, p.name AS title, p.created_at, ${contactOf('contact_id')},
            concat_ws(' ', p.name, p.fee_text) AS words, p.starts_on AS day, concat_ws(' ', p.starts_on, p.ends_on) AS days,
            p.fee_rappen AS amount, NULL AS amounts, p.currency
       FROM retainer p WHERE ${ofWorkspace}`,
  ),
  recurring_schedule: paperReader(
    'recurring_schedule',
    `SELECT p.id, p.name AS title, p.created_at, ${contactOf('contact_id')},
            concat_ws(' ', p.name, p.notes) AS words, p.next_run_date AS day, concat_ws(' ', p.next_run_date, p.end_date) AS days,
            NULL AS amount, NULL AS amounts, p.currency
       FROM recurring_schedule p WHERE ${ofWorkspace}`,
  ),
};
