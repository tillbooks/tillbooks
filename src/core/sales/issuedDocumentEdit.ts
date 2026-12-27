/**
 * A10 US-A10.34: PUT A WORD RIGHT ON AN ISSUED INVOICE OR CREDIT NOTE (`issued_document_edit`), and the paper that shows it.
 *
 * The customer's reference, the title and the internal note, and nothing else: what the books and the VAT read is corrected
 * by a credit note or a cancellation. One row per changed word (`document_issued_change`); no UPDATE of `document`, of its
 * snapshot or of a file is made here.
 *
 * THE PAPER. As issued unless asked otherwise. `version: 'current'` draws the snapshot with the current title and reference
 * and the day they were changed («Geändert am»), the same number, amounts and QR code: a drawing, never stored. A cancelled
 * document has the issued paper alone.
 *
 * §H-TENANT on every query. Nothing here posts.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from './documentNumbering.js';
import { getDocumentNow } from './document.js';
import { documentSheet, documentSnapshotOf, issuedArtifacts, renderIssuedPdf, withLogo } from './issuedArtifacts.js';
import type { IssuedArtifacts, IssuedSnapshot } from './issuedArtifacts.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from './erasure.js';
import { ISSUED_CHANGE_FIELDS, currentWords, issuedChangesOf } from './issuedChanges.js';
import type { IssuedChangeField } from './issuedChanges.js';
import { lockedWrite } from './lineSets.js';

export const EDIT_AFTER_ISSUE_SETTING = 'documents.edit_after_issue';
export const SHEET_VERSIONS = ['issued', 'current'] as const;

/** The two documents this verb knows: they are issued, and their books are closed. */
const TYPES: ReadonlySet<string> = new Set(['invoice', 'credit_note']);
const FIELDS = Object.keys(ISSUED_CHANGE_FIELDS) as IssuedChangeField[];

interface Row {
  id: string;
  type: string;
  status: string;
  number: string | null;
  notes: string | null;
  title: string | null;
  customer_reference: string | null;
}

const read = (ctx: WorkspaceContext, documentId: string): Row | undefined =>
  ctx.store.db.prepare('SELECT id, type, status, number, notes, title, customer_reference FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as Row | undefined;

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const word = (v: string | null | undefined): string | null => (v === undefined || v === null || v === '' ? null : v);

/** Whether this is a document whose words can be other than issued; the same answer for the write and for the paper. */
function changeable(doc: Row | undefined, documentId: string): Result | null {
  if (doc === undefined) return err('not_found', { documentId });
  if (!TYPES.has(doc.type)) return err('not_available', { documentId, type: doc.type, reason: 'only_an_issued_invoice_or_credit_note' });
  if (doc.status === 'draft' || doc.number === null) return err('not_issued', { documentId, verb: 'document_edit' });
  if (doc.status === 'cancelled') return err('document_cancelled', { documentId });
  return null;
}

export function editIssuedDocument(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const { documentId, fields, reason, idempotencyKey } = input;
  if (!isId(documentId)) return err('invalid_input', { field: 'documentId' });
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields) || Object.keys(fields).length === 0) return err('invalid_input', { field: 'fields', allowed: FIELDS });
  if (reason !== undefined && reason !== null && typeof reason !== 'string') return err('invalid_input', { field: 'reason' });
  if (getSetting<string>(ctx, EDIT_AFTER_ISSUE_SETTING) !== 'on') return err('setting_off', { setting: EDIT_AFTER_ISSUE_SETTING, value: 'off' });
  const stated = fields as Record<string, unknown>;
  const fixed = Object.keys(stated).filter((f) => !(FIELDS as string[]).includes(f));
  if (fixed.length > 0) return err('field_fixed_at_issue', { field: fixed[0], fields: fixed, changeable: FIELDS, wayOut: ['create_credit_note', 'transition_document'] });
  for (const f of FIELDS) if (stated[f] !== undefined && stated[f] !== null && typeof stated[f] !== 'string') return err('invalid_input', { field: `fields.${f}` });

  const judge = (): Result | null => {
    const no = changeable(read(ctx, documentId), documentId);
    if (no !== null) return no;
    // Nobody writes new words about a person who was erased.
    return isContactErased(ctx, documentContactOf(ctx, documentId)) ? err('not_available', { documentId, reason: 'contact_erased' }) : null;
  };

  const written = lockedWrite(ctx, 'issued_document_edit', idempotencyKey, () => {
    const no = judge();
    if (no !== null) return no;
    const now = currentWords(ctx, read(ctx, documentId)!);
    const changed = FIELDS.filter((f) => stated[f] !== undefined && word(stated[f] as string | null) !== word(now[ISSUED_CHANGE_FIELDS[f]]));
    const at = ctx.clock.now();
    const insert = ctx.store.db.prepare(
      `INSERT INTO document_issued_change (id, workspace_id, document_id, seq, field, old_value, new_value, reason, changed_on, actor, created_at)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM document_issued_change WHERE workspace_id = ? AND document_id = ?), ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of changed) {
      insert.run(ctx.ids.next('dic'), ctx.workspaceId, documentId, ctx.workspaceId, documentId, f, word(now[ISSUED_CHANGE_FIELDS[f]]), word(stated[f] as string | null), word(reason as string | null | undefined), bookToday(ctx), ctx.actor, at);
    }
    return ok({ documentId, changed });
  });
  if (!written.ok) return written;
  // Remembered is which words changed, never the words (`erasedWords.ts`): the answer is read, also when the call comes again.
  const view = getDocumentNow(ctx, { documentId });
  return view.ok ? ok({ ...view, changed: (written as unknown as { changed: IssuedChangeField[] }).changed }) : view;
}

/** The snapshot with the title and the reference as they stand now, and the day of the last change of what differs from the paper. */
function currentPaper(ctx: WorkspaceContext, documentId: string): { amend: (s: IssuedSnapshot) => IssuedSnapshot; amendedOn: string | null } {
  const row = read(ctx, documentId)!;
  const now = currentWords(ctx, row);
  const differs = (['title', 'reference'] as const).filter((f) => word(now[ISSUED_CHANGE_FIELDS[f]]) !== word(row[ISSUED_CHANGE_FIELDS[f]]));
  const amendedOn = issuedChangesOf(ctx, documentId).filter((c) => (differs as string[]).includes(c.field)).at(-1)?.changed_on ?? null;
  return {
    amendedOn,
    amend: (s) => (amendedOn === null || s.sheet === undefined ? s : { ...s, sheet: { ...s.sheet, title: word(now.title), reference: word(now.customer_reference), amendedOn } }),
  };
}

const noDrawing = (documentId: string): Result => err('not_available', { documentId, reason: 'issued_before_the_sheet', version: 'issued' });

/** `document_sheet` with `version`: the paper as issued (the same answer as without it), or as it would read today. */
export function documentSheetVersion(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const { documentId, version, include } = input;
  const plain = (): Result => documentSheet(ctx, { documentId: documentId as string, include });
  if (version === undefined || version === 'issued') return plain();
  if (version !== 'current') return err('invalid_input', { field: 'version', allowed: [...SHEET_VERSIONS] });
  if (!isId(documentId)) return plain();
  const no = changeable(read(ctx, documentId), documentId);
  if (no !== null) return no;
  const { amend, amendedOn } = currentPaper(ctx, documentId);
  const sheet = documentSheet(ctx, { documentId, include }, amend);
  if (!sheet.ok) return sheet;
  return (sheet as unknown as { source: string }).source === 'stored_drawing' ? noDrawing(documentId) : ok({ ...sheet, version, amendedOn });
}

/** `get_document include: ['pdf_current']`: the PDF of that paper. Drawn on every read; the file of the issue is `pdf`. */
export function currentPaperPdf(ctx: WorkspaceContext, documentId: string): Result {
  const doc = read(ctx, documentId);
  const no = changeable(doc, documentId);
  if (no !== null) return no;
  let snapshot = documentSnapshotOf(ctx, documentId) ?? null;
  let payload: string | null = null;
  if (doc!.type === 'invoice') {
    const served = issuedArtifacts(ctx, documentId);
    if (!served.ok) return served;
    const a = served as unknown as IssuedArtifacts;
    snapshot = a.snapshot;
    payload = a.qr?.swissQrPayload ?? null;
  } else if (isContactErased(ctx, documentContactOf(ctx, documentId))) {
    const refused = erasedRecordRefusal(ctx, documentId);
    if (refused !== null) return refused;
  }
  if (snapshot === null || snapshot.sheet === undefined) return noDrawing(documentId);
  const { amend, amendedOn } = currentPaper(ctx, documentId);
  return ok({ pdf: { ...renderIssuedPdf(amend(snapshot), payload, withLogo(ctx, snapshot.template)), amendedOn } });
}
