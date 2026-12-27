/**
 * A46 K3 (US-A46.3, .4, .100), the sales side of the hand-over to a partner company: what an issued invoice or Gutschrift
 * says to it, built from what the issue froze (`document_snapshot`), and what a cancelled one takes back. The hand-over
 * itself is `src/core/intercompany/outbox.ts`; nothing here writes into another company.
 *
 * `group.ic_mirror` is `off` by default: then no line of this file runs but the reading of that setting, and a cancel
 * looks for an item of the document it cancels (none on such a book).
 *
 * The mirror never refuses the sender's own issue: what keeps a document back is a word in the answer (`icMirror`).
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { MAX_FILE_BYTES } from '../files/files.js';
import { groupFactsOf } from '../intercompany/groupFacts.js';
import { icItemGet, icOutboxSend, icPartnerOfContact, icSentItemOf } from '../intercompany/outbox.js';
import type { IcDocumentKind } from '../intercompany/outbox.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from './erasure.js';
import type { DocumentRow } from './document.js';
import { issuedCreditNotePdf, issuedSnapshotOf } from './issuedArtifacts.js';
import type { IssuedSnapshot } from './issuedArtifacts.js';
import { renderInvoicePdf } from './invoice.js';
import { postedVatTraces, vatStatementOf } from './vatRows.js';

/** What the issue says about the partner: sent, or why not. Absent for a customer that is no group company. */
export type IcMirrorAnswer =
  | { state: 'sent'; itemId: string; partnerCompanyId: string; withoutPdf?: string }
  | { state: 'not_sent'; reason: 'unknown_partner' | 'ambiguous_partner' | 'original_not_sent' | 'no_snapshot' | 'vat_not_as_booked' | 'permission_denied' };

const isMirrored = (type: string): type is IcDocumentKind => type === 'invoice' || type === 'credit_note';

const mirrorOn = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'group.ic_mirror') === 'draft';

interface VatPerCode {
  code: string | null;
  rateBp: number | null;
  netMinor: number;
  taxMinor: number;
}

/**
 * Base and tax per tax code as the document's own entry stamped them: a Gutschrift that closes a rate books a Rappen no
 * line shows, under the code the poster chose, and only the entry knows which. Never worked out here. What carries no
 * code stands under none, so the rows add up to the document's net. No line states its own tax: nothing books it.
 */
function vatPerCode(ctx: WorkspaceContext, doc: DocumentRow, s: IssuedSnapshot): VatPerCode[] | null {
  if (doc.posted_entry_id === null) return null;
  const rows = new Map<string, VatPerCode>();
  let traced = 0;
  for (const t of postedVatTraces(ctx, doc.posted_entry_id, doc.type === 'credit_note' ? -1 : 1)) {
    const { rateBp } = vatStatementOf(ctx, t.taxCode, t.supplyDate);
    const key = JSON.stringify([t.taxCode, rateBp]);
    const row = rows.get(key) ?? { code: t.taxCode, rateBp, netMinor: 0, taxMinor: 0 };
    row.netMinor += t.baseMinor;
    row.taxMinor += t.taxMinor;
    traced += t.baseMinor;
    rows.set(key, row);
  }
  const rest = s.head.subtotalMinor - traced;
  if (rest !== 0) rows.set('none', { code: null, rateBp: null, netMinor: rest, taxMinor: 0 });
  const vat = [...rows.values()].filter((r) => r.netMinor !== 0 || r.taxMinor !== 0);
  return vat.reduce((n, r) => n + r.taxMinor, 0) === s.head.taxMinor ? vat : null;
}

/** The document as the partner reads it: only what stands on the paper, every figure as the issue booked it. */
function paperOf(kind: IcDocumentKind, s: IssuedSnapshot, vat: VatPerCode[], credits: { documentId: string; number: string | null } | null): Record<string, unknown> {
  return {
    version: 1,
    kind,
    documentId: s.documentId,
    number: s.head.number,
    issueDate: s.head.issueDate,
    dueDate: s.head.dueDate,
    supplyDate: s.head.supplyDate,
    currency: s.head.currency,
    subtotalMinor: s.head.subtotalMinor,
    taxMinor: s.head.taxMinor,
    totalMinor: s.head.totalMinor,
    lines: s.lines.map((l) => ({
      position: l.position,
      description: l.description,
      itemNumber: l.itemNumber ?? null,
      quantityMilli: l.quantityMilli,
      unit: l.unit ?? null,
      unitPriceMinor: l.unitPriceMinor,
      lineTotalMinor: l.lineTotalMinor,
      taxCode: l.taxCode,
      rateBp: l.rateBp,
      ...(l.discount === undefined ? {} : { discount: { percentBp: l.discount.percentBp, discountMinor: l.discount.discountMinor } }),
      supplyDate: l.supplyDate,
      supplyPeriodEnd: l.supplyPeriodEnd,
    })),
    vat,
    creditor: { name: s.creditor.name, address: s.creditor.address, uid: s.creditor.uid, mwstNo: s.creditor.mwstNo },
    // As the payment part encodes it, never re-formatted (US-A46.96).
    payment: s.bank === null ? null : { iban: s.bank.iban, referenceType: s.bank.referenceType, reference: s.bank.reference, currency: s.bank.currency },
    ...(credits === null ? {} : { credits }),
  };
}

/** The bytes the customer gets, or why the partner reads the figures alone. */
function pdfOf(ctx: WorkspaceContext, doc: DocumentRow): { bytes: Uint8Array } | { without: string } {
  const drawn = doc.type === 'invoice' ? renderInvoicePdf(ctx, doc.id) : issuedCreditNotePdf(ctx, doc.id, {});
  if (!drawn.ok) return { without: drawn.error };
  const bytes = Buffer.from((drawn.pdf as { base64: string }).base64, 'base64');
  return bytes.byteLength > MAX_FILE_BYTES ? { without: 'file_too_large' } : { bytes };
}

/** Send one issued document of this seat to its partner, or say why not. Null: the customer is no group company. */
function send(ctx: WorkspaceContext, doc: DocumentRow): IcMirrorAnswer | null {
  const kind = doc.type as IcDocumentKind;
  const existing = icSentItemOf(ctx, kind, doc.id);
  if (existing !== undefined) return { state: 'sent', itemId: existing.id, partnerCompanyId: existing.to };
  if (doc.contact_id === null || doc.issue_date === null) return null;
  const partner = icPartnerOfContact(ctx, doc.contact_id, doc.issue_date);
  if (partner === 'none') return null;
  if (partner === 'gone') return { state: 'not_sent', reason: 'unknown_partner' };
  if (partner === 'ambiguous') return { state: 'not_sent', reason: 'ambiguous_partner' };
  const snapshot = issuedSnapshotOf(ctx, doc.id);
  if (snapshot === undefined) return { state: 'not_sent', reason: 'no_snapshot' };
  let credits: { documentId: string; number: string | null } | null = null;
  if (kind === 'credit_note') {
    // A credit for a paper the partner never got would be a credit for nothing in its book (US-A46.4 Empty).
    const original = doc.credited_document_id === null ? undefined : icSentItemOf(ctx, 'invoice', doc.credited_document_id);
    if (original === undefined || original.to !== partner.partner) return { state: 'not_sent', reason: 'original_not_sent' };
    credits = { documentId: original.subjectId, number: original.documentNumber };
  }
  // An item cannot be corrected once it is sent: figures the entry does not bear out stay here.
  const vat = vatPerCode(ctx, doc, snapshot);
  if (vat === null) return { state: 'not_sent', reason: 'vat_not_as_booked' };
  const pdf = pdfOf(ctx, doc);
  // Nor can a paper be added later: who may not read it (an erased customer) does not send it without.
  if ('without' in pdf && pdf.without === 'permission_denied') return { state: 'not_sent', reason: 'permission_denied' };
  const sent = icOutboxSend(ctx, {
    kind,
    to: partner.partner,
    subjectId: doc.id,
    onDate: doc.issue_date,
    payload: paperOf(kind, snapshot, vat, credits),
    pdf: 'bytes' in pdf ? pdf.bytes : null,
  });
  if (!sent.ok) return { state: 'not_sent', reason: sent.error === 'permission_denied' ? 'permission_denied' : 'unknown_partner' };
  ctx.audit.record({ entityKind: 'document', entityId: doc.id, action: 'ic_send', actor: ctx.actor, at: ctx.clock.now() });
  return { state: 'sent', itemId: sent.item.id, partnerCompanyId: partner.partner, ...('without' in pdf ? { withoutPdf: pdf.without } : {}) };
}

/** The issue's last step, inside its transaction: the document and its item land together or not at all. */
export function mirrorIssued(ctx: WorkspaceContext, doc: DocumentRow): { icMirror?: IcMirrorAnswer } {
  if (!isMirrored(doc.type) || !mirrorOn(ctx)) return {};
  const answer = send(ctx, doc);
  return answer === null ? {} : { icMirror: answer };
}

/**
 * A cancel of an issued document whose item lies at the partner (§4.2, state table), inside the cancel's transaction:
 * not taken yet, the item is withdrawn with it; taken or booked, the cancel is refused as a whole, because the partner's
 * bill would stand against nothing. An item the partner sent back is closed on both sides and the partner holds nothing
 * of it, so the own cancel goes through and says nothing more. Whatever `group.ic_mirror` says
 * now: the item was sent. Once the two are no longer in one group nothing holds the sender back (D278).
 */
export function mirrorCancelled(ctx: WorkspaceContext, doc: DocumentRow, today: string): Result {
  const item = isMirrored(doc.type) ? icSentItemOf(ctx, doc.type, doc.id) : undefined;
  if (item === undefined || item.state === 'rejected' || item.state === 'cancelled') return ok({});
  if (item.state === 'sent') return icOutboxSend(ctx, { kind: 'cancel', itemId: item.id });
  const together = groupFactsOf(ctx, today, 'intercompany')?.members.includes(item.to) === true;
  return together ? taken(doc, item.id, item.state) : ok({});
}

const taken = (doc: DocumentRow, itemId: string, state: string): Err =>
  err('ic_item_taken', { documentId: doc.id, itemId, state, wayOut: state === 'booked' ? 'issue_credit_note' : 'partner_rejects' });

/**
 * `ic_document_get`. The sender's own copy of the paper falls under the erasure of its debtor like the document's own PDF
 * (`issuedArtifacts`): after it only a person holding `export` reads it, never an agent.
 */
export function icDocumentGet(ctx: WorkspaceContext, input: { itemId: string; direction: string; includePdf?: boolean }): Result {
  const read = icItemGet(ctx, input);
  if (!read.ok || input.direction !== 'sent' || input.includePdf !== true) return read;
  const documentId = String((read.item as { documentId: string }).documentId);
  const refused = isContactErased(ctx, documentContactOf(ctx, documentId)) ? erasedRecordRefusal(ctx, documentId) : null;
  return refused ?? read;
}

/** `ic_document_send`: hand a document over that the issue did not (issued before the mirror was on, or before the link). */
export function icDocumentSend(ctx: WorkspaceContext, input: { documentId: string; idempotencyKey: string }): Result {
  if (typeof input.documentId !== 'string' || input.documentId.length === 0) return err('invalid_input', { field: 'documentId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'ic_document_send');
  if (replayed !== undefined) return replayed;
  return ctx.store.tx(() => {
    const doc = ctx.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.documentId) as DocumentRow | undefined;
    if (doc === undefined) return err('not_found', { documentId: input.documentId });
    if (!isMirrored(doc.type)) return err('invalid_input', { field: 'documentId', reason: 'not_a_mirrored_kind', type: doc.type });
    if (doc.status === 'draft' || doc.status === 'cancelled') return err('invalid_state', { documentId: doc.id, status: doc.status });
    if (!mirrorOn(ctx)) return err('invalid_input', { field: 'group.ic_mirror', reason: 'ic_mirror_off' });
    const before = icSentItemOf(ctx, doc.type, doc.id);
    const answer = send(ctx, doc);
    if (answer === null) return err('unknown_partner', { documentId: doc.id });
    if (answer.state === 'not_sent') return err(answer.reason === 'permission_denied' ? 'permission_denied' : ['no_snapshot', 'vat_not_as_booked', 'original_not_sent'].includes(answer.reason) ? 'invalid_state' : 'unknown_partner', { documentId: doc.id, reason: answer.reason });
    // Only what was sent is remembered under the key: a refusal is judged again when its cause is gone.
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'ic_document_send', () => ok({ ...answer, alreadySent: before !== undefined }));
  });
}
