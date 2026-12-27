/**
 * A46 K3 (§3.1 point 2, §4.0, §4.1b): the hand-over between two companies of one group. `ic_outbox` is the ONE table both
 * sides see: `icOutboxSend` is its only writer, the readers below its only readers (US-A46.54, a scan of `src/`).
 *
 * - The sender is always the seat (`from_workspace` = `ctx.workspaceId`, never an input). A send writes one row here and
 *   nothing in any other company: the receiver finds the item in its own inbox and acts in its own seat.
 * - Append-only. A document is there once per partner (the natural key), whoever sends it and with whatever key.
 * - No status is stored: an item's state is read from the rows that answer it.
 * - Everything a side reads is bound to its seat, as sender or as addressee; any other id answers `not_found`.
 */
import { createHash } from 'node:crypto';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { canonicalJson } from '../store/idempotencyArgs.js';
import { contactSurvivorIn, groupFactsOf } from './groupFacts.js';
import { icCaptureOfItem } from './inboxLink.js';

export const IC_OUTBOX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ic_outbox (
  id               TEXT NOT NULL PRIMARY KEY,
  group_id         TEXT NOT NULL,
  from_workspace   TEXT NOT NULL REFERENCES workspace(id),
  to_workspace     TEXT NOT NULL REFERENCES workspace(id),
  kind             TEXT NOT NULL CHECK (kind IN ('invoice','credit_note','journal','payment_on_behalf','recharge','loan_interest','netting','cancel','reject','receipt_taken','receipt_booked')),
  subject_id       TEXT NOT NULL,
  document_number  TEXT,
  sender_uid       TEXT,
  payload_json     TEXT NOT NULL,
  content_hash     TEXT NOT NULL,
  pdf              BLOB,
  pdf_sha256       TEXT,
  sent_by          TEXT NOT NULL,
  at               TEXT NOT NULL,
  CHECK (from_workspace <> to_workspace),
  CHECK ((pdf IS NULL) = (pdf_sha256 IS NULL)),
  UNIQUE (from_workspace, to_workspace, kind, subject_id)
);

CREATE INDEX IF NOT EXISTS ic_outbox_inbox ON ic_outbox (to_workspace, at);
CREATE INDEX IF NOT EXISTS ic_outbox_answers ON ic_outbox (subject_id);

CREATE TRIGGER IF NOT EXISTS ic_outbox_no_update
BEFORE UPDATE ON ic_outbox
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS ic_outbox_no_delete
BEFORE DELETE ON ic_outbox
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
`;

/**
 * The hand-over's table by name, for the code outside this file that must place it: a backup leaves it out (like the
 * group itself, an item belongs to two companies, and a restored copy is neither of them), an erasure names it.
 */
export const IC_OUTBOX_TABLE = 'ic_outbox';
export const IC_PAPER_LINK = 'ic_outbox.subject_id';

/** How many items a company sent or was sent: what its backup says it does not carry. */
export function icItemCount(db: WorkspaceContext['store']['db'], company: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM ic_outbox WHERE kind IN ('invoice', 'credit_note') AND (from_workspace = ? OR to_workspace = ?)").get(company, company) as { n: number }).n;
}

/** How many of these documents of a company were handed over with their paper: what an erasure says it keeps. */
export function icPapersOf(db: WorkspaceContext['store']['db'], company: string, contactIds: readonly string[]): number {
  if (contactIds.length === 0) return 0;
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM ic_outbox o JOIN document d ON d.workspace_id = o.from_workspace AND d.id = o.subject_id
                 WHERE o.from_workspace = ? AND o.pdf IS NOT NULL AND d.contact_id IN (${contactIds.map(() => '?').join(', ')})`)
      .get(company, ...contactIds) as { n: number }
  ).n;
}

/** The kinds that are an item of their own; the others answer one. */
export const IC_DOCUMENT_KINDS = ['invoice', 'credit_note'] as const;
export type IcDocumentKind = (typeof IC_DOCUMENT_KINDS)[number];
export const IC_ANSWER_KINDS = ['cancel', 'reject', 'receipt_taken', 'receipt_booked'] as const;
export type IcAnswerKind = (typeof IC_ANSWER_KINDS)[number];
export type IcItemState = 'sent' | 'taken' | 'booked' | 'rejected' | 'cancelled';

/** The right each kind needs in the SENDING seat, fixed here and never an input (§4.1b step 1). */
const KIND_RIGHT: Readonly<Record<IcDocumentKind | IcAnswerKind, Parameters<WorkspaceContext['capabilities']['assert']>[0]>> = {
  invoice: 'issue',
  credit_note: 'issue',
  cancel: 'issue',
  reject: 'manage_files',
  receipt_taken: 'manage_files',
  receipt_booked: 'post',
};

/**
 * From which state each answer is accepted (§4.2, state table), read inside the write's own transaction, so of two
 * racing answers the second decides by the first. An answer already given is answered with itself.
 */
const MAY_ANSWER: Readonly<Record<IcAnswerKind, readonly IcItemState[]>> = {
  cancel: ['sent'],
  reject: ['sent', 'taken'],
  receipt_taken: ['sent'],
  receipt_booked: ['taken'],
};

interface OutboxRow {
  id: string;
  from_workspace: string;
  to_workspace: string;
  kind: string;
  subject_id: string;
  document_number: string | null;
  sender_uid: string | null;
  payload_json: string;
  content_hash: string;
  pdf_sha256: string | null;
  sent_by: string;
  at: string;
}

const COLUMNS = 'id, from_workspace, to_workspace, kind, subject_id, document_number, sender_uid, payload_json, content_hash, pdf_sha256, sent_by, at';

export interface IcItem {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly subjectId: string;
  readonly documentNumber: string | null;
  readonly state: IcItemState;
  readonly at: string;
}

/** The answers to an item, oldest first, each only from the side that may give it. */
function answersOf(ctx: WorkspaceContext, item: OutboxRow): OutboxRow[] {
  return ctx.store.db
    .prepare(
      `SELECT ${COLUMNS} FROM ic_outbox
        WHERE subject_id = ? AND ((kind = 'cancel' AND from_workspace = ? AND to_workspace = ?)
           OR (kind IN ('reject', 'receipt_taken', 'receipt_booked') AND from_workspace = ? AND to_workspace = ?))
        ORDER BY rowid`,
    )
    .all(item.id, item.from_workspace, item.to_workspace, item.to_workspace, item.from_workspace) as OutboxRow[];
}

function stateOf(answers: readonly OutboxRow[]): IcItemState {
  const has = (kind: IcAnswerKind): boolean => answers.some((a) => a.kind === kind);
  if (has('receipt_booked')) return 'booked';
  if (has('reject')) return 'rejected';
  if (has('cancel')) return 'cancelled';
  return has('receipt_taken') ? 'taken' : 'sent';
}

const itemOf = (ctx: WorkspaceContext, row: OutboxRow): IcItem => ({
  id: row.id,
  from: row.from_workspace,
  to: row.to_workspace,
  kind: row.kind,
  subjectId: row.subject_id,
  documentNumber: row.document_number,
  state: stateOf(answersOf(ctx, row)),
  at: row.at,
});

/** An item the seat sent or was sent; anything else is not there. */
function rowOf(ctx: WorkspaceContext, id: string): OutboxRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM ic_outbox WHERE id = ? AND kind IN ('invoice', 'credit_note') AND (from_workspace = ? OR to_workspace = ?)`)
    .get(id, ctx.workspaceId, ctx.workspaceId) as OutboxRow | undefined;
}

/** The document of an item as the sender froze it: the fields the receiver's side reads. */
export interface IcPayload {
  readonly number: string | null;
  readonly issueDate: string;
  readonly dueDate: string | null;
  readonly supplyDate: string | null;
  readonly currency: string;
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly vat: readonly { readonly code: string | null; readonly rateBp: number | null; readonly netMinor: number; readonly taxMinor: number }[];
  readonly lines: readonly { readonly description: string; readonly lineTotalMinor: number; readonly taxCode: string | null; readonly rateBp: number | null; readonly supplyDate?: string | null }[];
  readonly creditor: { readonly name: string };
  readonly payment: { readonly iban: string; readonly referenceType: string; readonly reference: string | null } | null;
}

export interface IcReceived extends IcItem {
  readonly payload: IcPayload;
}

/** An item in this seat's own inbox with its document; anything else is not there. */
export function icReceivedItem(ctx: WorkspaceContext, id: unknown): IcReceived | undefined {
  const row = typeof id === 'string' ? rowOf(ctx, id) : undefined;
  return row === undefined || row.to_workspace !== ctx.workspaceId ? undefined : { ...itemOf(ctx, row), payload: JSON.parse(row.payload_json) as IcPayload };
}

/** The paper of an item in this seat's own inbox, or null when it came without one. */
export function icReceivedPaper(ctx: WorkspaceContext, id: string): Uint8Array | null {
  const row = ctx.store.db.prepare('SELECT pdf FROM ic_outbox WHERE id = ? AND to_workspace = ?').get(id, ctx.workspaceId) as { pdf: Uint8Array | null } | undefined;
  return row?.pdf ?? null;
}

/** The SHA-256 of that paper, or null. */
export function icReceivedPaperHash(ctx: WorkspaceContext, id: string): string | null {
  const row = ctx.store.db.prepare('SELECT pdf_sha256 FROM ic_outbox WHERE id = ? AND to_workspace = ?').get(id, ctx.workspaceId) as { pdf_sha256: string | null } | undefined;
  return row?.pdf_sha256 ?? null;
}

/** The invoices one partner sent to this seat, oldest first. */
export function icInvoicesFrom(ctx: WorkspaceContext, partner: string): IcReceived[] {
  const rows = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM ic_outbox WHERE to_workspace = ? AND from_workspace = ? AND kind = 'invoice' ORDER BY rowid`)
    .all(ctx.workspaceId, partner) as OutboxRow[];
  return rows.map((row) => ({ ...itemOf(ctx, row), payload: JSON.parse(row.payload_json) as IcPayload }));
}

/** The item this seat sent for one of its own documents, or undefined. A document has one partner, so at most one. */
export function icSentItemOf(ctx: WorkspaceContext, kind: IcDocumentKind, documentId: string): IcItem | undefined {
  const row = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM ic_outbox WHERE from_workspace = ? AND kind = ? AND subject_id = ? ORDER BY rowid LIMIT 1`)
    .get(ctx.workspaceId, kind, documentId) as OutboxRow | undefined;
  return row === undefined ? undefined : itemOf(ctx, row);
}

/**
 * The partner company a contact of this seat stands for on `onDate`, by the seat's own partner rows. `none`: an ordinary
 * contact. `gone`: the partner is no member that day. `ambiguous`: two partners name this contact (after a merge); never a guess.
 */
export function icPartnerOfContact(ctx: WorkspaceContext, contactId: string, onDate: string): { partner: string } | 'none' | 'gone' | 'ambiguous' {
  const facts = groupFactsOf(ctx, onDate, 'intercompany');
  if (facts === null) return 'none';
  // Both sides of the comparison follow a merge: the document may still name the contact that was merged away.
  const living = contactSurvivorIn(ctx, contactId);
  const partners = facts.partners.filter((p) => p.contactId !== null && p.contactId === living);
  if (partners.length === 0) return 'none';
  if (partners.length > 1) return 'ambiguous';
  const partner = (partners[0] as { partnerCompanyId: string }).partnerCompanyId;
  return facts.members.includes(partner) ? { partner } : 'gone';
}

export interface IcDocumentSend {
  readonly kind: IcDocumentKind;
  readonly to: string;
  /** The sender's own document id. */
  readonly subjectId: string;
  /** The day both companies must be members (the document's own). */
  readonly onDate: string;
  readonly payload: Record<string, unknown>;
  readonly pdf: Uint8Array | null;
}

export interface IcAnswerSend {
  readonly kind: IcAnswerKind;
  /** The item answered. The addressee is its other side, never an input. */
  readonly itemId: string;
  readonly payload?: Record<string, unknown>;
}

/**
 * THE one write (§4.1b). A document needs the grant of exchange on its day: both companies in one group at
 * `intercompany` or deeper, and a partner row of the seat naming the receiver. An answer needs none of it: the exchange
 * was granted when the item was sent, and a group that ended must not leave an item nobody can close.
 */
export function icOutboxSend(ctx: WorkspaceContext, input: IcDocumentSend | IcAnswerSend): Result<{ item: IcItem; created: boolean }> {
  const refused = (r: Result): Result<{ item: IcItem; created: boolean }> => r as Result<{ item: IcItem; created: boolean }>;
  const allowed = ctx.capabilities.assert(KIND_RIGHT[input.kind]);
  if (!allowed.ok) return refused(allowed);
  return ctx.store.tx(() => {
    let to: string;
    let groupId: string;
    let subjectId: string;
    let number: string | null = null;
    let uid: string | null = null;
    let pdf: Uint8Array | null = null;
    if ('itemId' in input) {
      const item = rowOf(ctx, input.itemId);
      const own = input.kind === 'cancel' ? item?.from_workspace : item?.to_workspace;
      if (item === undefined || own !== ctx.workspaceId) return refused(err('not_found', { itemId: input.itemId }));
      const state = stateOf(answersOf(ctx, item));
      const said = answersOf(ctx, item).some((a) => a.kind === input.kind);
      if (!said && !MAY_ANSWER[input.kind].includes(state)) return refused(err(state === 'booked' ? 'already_booked' : 'already_closed', { itemId: item.id, state }));
      to = input.kind === 'cancel' ? item.to_workspace : item.from_workspace;
      groupId = (ctx.store.db.prepare('SELECT group_id FROM ic_outbox WHERE id = ?').get(item.id) as { group_id: string }).group_id;
      subjectId = item.id;
      number = item.document_number;
    } else {
      const facts = groupFactsOf(ctx, input.onDate, 'intercompany');
      if (facts === null || !facts.members.includes(input.to) || !facts.partners.some((p) => p.partnerCompanyId === input.to)) {
        return refused(err('unknown_partner', { field: 'to' }));
      }
      to = input.to;
      groupId = facts.groupId;
      subjectId = input.subjectId;
      number = typeof input.payload.number === 'string' ? input.payload.number : null;
      const creditor = input.payload.creditor as { uid?: unknown } | undefined;
      uid = typeof creditor?.uid === 'string' ? creditor.uid : null;
      pdf = input.pdf;
    }
    const payloadJson = canonicalJson(input.payload ?? {});
    const contentHash = createHash('sha256').update(payloadJson).digest('hex');
    const inserted = ctx.store.db
      .prepare(
        `INSERT INTO ic_outbox (id, group_id, from_workspace, to_workspace, kind, subject_id, document_number, sender_uid, payload_json, content_hash, pdf, pdf_sha256, sent_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (from_workspace, to_workspace, kind, subject_id) DO NOTHING`,
      )
      .run(
        ctx.ids.next('icdoc'), groupId, ctx.workspaceId, to, input.kind, subjectId, number, uid, payloadJson, contentHash,
        pdf, pdf === null ? null : createHash('sha256').update(pdf).digest('hex'), ctx.actor, ctx.clock.now(),
      );
    const row = ctx.store.db
      .prepare(`SELECT ${COLUMNS} FROM ic_outbox WHERE from_workspace = ? AND to_workspace = ? AND kind = ? AND subject_id = ?`)
      .get(ctx.workspaceId, to, input.kind, subjectId) as OutboxRow;
    // A receipt says that something happened, once; a second one says the same thing.
    if (row.content_hash !== contentHash && input.kind !== 'receipt_taken' && input.kind !== 'receipt_booked') {
      return refused(err('document_number_conflict', { itemId: row.id, storedHash: row.content_hash, givenHash: contentHash }));
    }
    const about = 'itemId' in input ? (rowOf(ctx, input.itemId) as OutboxRow) : row;
    return ok({ item: itemOf(ctx, about), created: inserted.changes === 1 });
  });
}

const LIST_MAX = 200;

/** One side's items, newest first: what this seat sent, or what lies in its inbox. */
export function icItems(ctx: WorkspaceContext, input: { direction: string; state?: string; limit?: number; before?: string }): Result {
  if (input.direction !== 'sent' && input.direction !== 'received') return err('invalid_input', { field: 'direction', allowed: ['sent', 'received'] });
  const states: readonly IcItemState[] = ['sent', 'taken', 'booked', 'rejected', 'cancelled'];
  if (input.state !== undefined && !states.includes(input.state as IcItemState)) return err('invalid_input', { field: 'state', allowed: [...states] });
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) return err('invalid_input', { field: 'limit', min: 1, max: LIST_MAX });
  const side = input.direction === 'sent' ? 'from_workspace' : 'to_workspace';
  let from = Number.MAX_SAFE_INTEGER;
  if (input.before !== undefined) {
    const at = ctx.store.db.prepare(`SELECT rowid AS n FROM ic_outbox WHERE id = ? AND ${side} = ?`).get(input.before, ctx.workspaceId) as { n: number } | undefined;
    if (at === undefined) return err('not_found', { field: 'before', itemId: input.before });
    from = at.n;
  }
  const rows = ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM ic_outbox WHERE ${side} = ? AND kind IN ('invoice', 'credit_note') AND rowid < ? ORDER BY rowid DESC`)
    .iterate(ctx.workspaceId, from) as Iterable<OutboxRow>;
  const items: Record<string, unknown>[] = [];
  let more = false;
  for (const row of rows) {
    const item = itemOf(ctx, row);
    if (input.state !== undefined && item.state !== input.state) continue;
    if (items.length === limit) {
      more = true;
      break;
    }
    items.push(summaryOf(ctx, row, item));
  }
  return ok({ items, nextBefore: more ? items[items.length - 1]?.itemId : null });
}

/** The receiver's own draft of an item it took. */
function captureOf(ctx: WorkspaceContext, itemId: string): { captureId?: string } {
  const captureId = icCaptureOfItem(ctx, itemId);
  return captureId === undefined ? {} : { captureId };
}

function summaryOf(ctx: WorkspaceContext, row: OutboxRow, item: IcItem): Record<string, unknown> {
  const p = JSON.parse(row.payload_json) as { currency?: string; totalMinor?: number; issueDate?: string; dueDate?: string | null };
  const sent = row.from_workspace === ctx.workspaceId;
  return {
    itemId: item.id,
    direction: sent ? 'sent' : 'received',
    kind: item.kind,
    partnerCompanyId: sent ? item.to : item.from,
    // The sender's own id means nothing in the other book.
    ...(sent ? { documentId: item.subjectId } : captureOf(ctx, item.id)),
    documentNumber: item.documentNumber,
    issueDate: p.issueDate ?? null,
    dueDate: p.dueDate ?? null,
    currency: p.currency ?? null,
    totalMinor: p.totalMinor ?? null,
    state: item.state,
    sentAt: item.at,
    hasPdf: row.pdf_sha256 !== null,
  };
}

/** One item with the document as it was sent and what happened to it since. The PDF only when asked for. */
export function icItemGet(ctx: WorkspaceContext, input: { itemId: string; direction: string; includePdf?: boolean }): Result {
  if (input.direction !== 'sent' && input.direction !== 'received') return err('invalid_input', { field: 'direction', allowed: ['sent', 'received'] });
  const row = typeof input.itemId === 'string' ? rowOf(ctx, input.itemId) : undefined;
  const side = input.direction === 'sent' ? row?.from_workspace : row?.to_workspace;
  if (row === undefined || side !== ctx.workspaceId) return err('not_found', { itemId: input.itemId });
  const answers = answersOf(ctx, row);
  const { documentId: _own, credits, ...document } = JSON.parse(row.payload_json) as Record<string, unknown> & { credits?: { documentId: string; number: string | null } };
  // A credit note names the item of its invoice, which both sides can open; the sender's own ids stay on its side.
  const credited = credits === undefined ? undefined : (ctx.store.db
    .prepare("SELECT id FROM ic_outbox WHERE from_workspace = ? AND to_workspace = ? AND kind = 'invoice' AND subject_id = ?")
    .get(row.from_workspace, row.to_workspace, credits.documentId) as { id: string } | undefined);
  const pdf = input.includePdf === true && row.pdf_sha256 !== null
    ? (ctx.store.db.prepare('SELECT pdf FROM ic_outbox WHERE id = ?').get(row.id) as { pdf: Uint8Array }).pdf
    : null;
  return ok({
    item: summaryOf(ctx, row, itemOf(ctx, row)),
    document: { ...document, ...(credits === undefined ? {} : { credits: { itemId: credited?.id ?? null, number: credits.number } }) },
    history: [{ event: 'sent', at: row.at }, ...answers.map((a) => ({ event: a.kind, at: a.at, ...reasonOf(a) }))],
    ...(pdf === null ? {} : { pdfBase64: Buffer.from(pdf).toString('base64') }),
  });
}

function reasonOf(answer: OutboxRow): { reason?: string } {
  const reason = (JSON.parse(answer.payload_json) as { reason?: unknown }).reason;
  return typeof reason === 'string' ? { reason } : {};
}
