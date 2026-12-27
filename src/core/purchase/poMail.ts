/**
 * D236 Einkauf (row ek-send-mail, US-D02.54): `po_mail`, the order mailed to the supplier through Verkauf's send
 * (`sales_order_send`'s pattern, `src/core/sales/orderDocuments.ts`), on the same attempt seam
 * (`src/core/sales/sendAttempt.ts`, already keyed by the verb, so no generalisation was needed).
 *
 * WHAT leaves is the paper the order's current state is, and always the FILED one (OR 958f, MWSTG Art. 70):
 *  - a sent, received or closed order: the order at its current revision (revision 1 is the PDF `po_send` filed;
 *    a later revision is the amendment, ek-amd-notify, filed here once if `po_amendment_apply` did not);
 *  - a cancelled order that was sent: its Storno (ek-po-cancel), filed by `po_cancel`;
 *  - a draft, or a cancelled order that never left: `invalid_transition` (nothing was sent, so nothing to mail).
 *
 * P8: an agent never sends alone. Without the workspace dial (`posting_auto_issue`) the call needs
 * `confirmed: true` (`needs_confirmation`), and the agent dial (`dialMap.ts`) drafts it for a person.
 *
 * The send contract, as `sales_order_send`: every guard runs before the transport, the transport runs outside any
 * transaction, the intent is committed before it (a throw leaves `send_outcome_unknown` for that key), and only a
 * transport that said ok writes `mailed_at` / `mailed_to` / `mailed_file_id` and a `sent` dispatch row. A retry
 * under the same key replays the first result and transmits nothing. Every refusal before the transport writes
 * nothing but its own `degraded` log row. POSTS NOTHING. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getFileContent } from '../files/files.js';
import { recordDispatch } from '../customization/dispatch.js';
import { paperMailBody } from '../customization/paperMail.js';
import { autoSendEnabled, configuredRelayMode } from '../sales/invoice.js';
import { landMail, mailPaper, readSendAttempt } from '../sales/sendAttempt.js';
import type { MailedPaper } from '../sales/sendAttempt.js';
import { readPo } from './poShared.js';
import type { PoRow } from './poShared.js';
import { poHoldRefusal } from './orderHold.js';
import { filePoPdf, poMailHeadline, poPdfFilename } from './poPdf.js';

export const PO_MAIL_VERB = 'po_mail';

export interface PoMailInput {
  poId?: string;
  email?: string;
  confirmed?: boolean;
  idempotencyKey?: string;
}

/** Which paper the order's current state mails: the order (revision 1), an amendment (revision > 1) or the Storno. */
export type PoMailDocument = 'order' | 'amendment' | 'storno';

function documentOf(po: PoRow): PoMailDocument {
  if (po.status === 'cancelled') return 'storno';
  return po.revision > 1 ? 'amendment' : 'order';
}

/** The order was sent once (a cancelled draft never was, and has no Storno). */
function wasSent(ctx: WorkspaceContext, po: PoRow): boolean {
  const row = ctx.store.db.prepare('SELECT sent_at FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, po.id) as
    | { sent_at: string | null }
    | undefined;
  return (row?.sent_at ?? null) !== null || po.sent_artifact_ref !== null;
}

/** The filed E00 file of the paper the order's current state is, if one is filed (the head version). */
function filedPaper(ctx: WorkspaceContext, po: PoRow): string | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT f.id AS id FROM stored_file f
        WHERE f.workspace_id = ? AND f.entity_kind = 'po' AND f.entity_id = ? AND f.filename = ? AND f.pending_delete = 0
          AND NOT EXISTS (SELECT 1 FROM stored_file n WHERE n.workspace_id = f.workspace_id AND n.supersedes_id = f.id)
        ORDER BY f.created_at DESC, f.id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, po.id, poPdfFilename(po)) as { id: string } | undefined;
  return row?.id;
}

function mailOnce(ctx: WorkspaceContext, input: PoMailInput): Result {
  if (typeof input.poId !== 'string' || input.poId.length === 0) return err('invalid_input', { field: 'poId', transmitted: false });
  const scopedKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? JSON.stringify([input.poId, input.idempotencyKey]) : undefined;
  if (scopedKey !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, PO_MAIL_VERB);
    if (replay !== undefined) return replay;
  }
  // A prior attempt under this key reached the transport and its outcome is unknown: never retried blind.
  const priorAttempt = scopedKey === undefined ? undefined : readSendAttempt(ctx, PO_MAIL_VERB, scopedKey);
  if (priorAttempt?.phase === 'settled') return priorAttempt.answer;
  if (priorAttempt?.phase === 'dispatching') {
    return err('send_outcome_unknown', {
      poId: input.poId,
      transmitted: null,
      email: priorAttempt.to,
      reason: 'a prior attempt reached the transport and its outcome is unknown; resolve it by hand',
    });
  }
  const po = readPo(ctx, input.poId);
  if (po === undefined) return err('not_found', { poId: input.poId, transmitted: false });
  const document = documentOf(po);
  const headline = poMailHeadline(ctx, po.id);
  const subject = headline?.subject ?? po.number;
  const locale = headline?.lang ?? 'de-CH';
  const body = paperMailBody(ctx, locale, subject);
  const log = (outcome: string, recipient: string | null, degradeReason?: string): void =>
    recordDispatch(ctx, {
      // The log's `document_id` is a foreign key to A10's `document`, which an order is not: the row names the order
      // by its number in the subject, and `contactId` ties it to the supplier.
      documentKind: 'purchase_order',
      contactId: po.supplier_contact_id,
      recipientEmail: recipient,
      channel: 'smtp',
      locale,
      subjectResolved: subject,
      bodyResolved: body,
      defaulted: true,
      outcome,
      ...(degradeReason !== undefined ? { degradeReason } : {}),
    });
  const paper: MailedPaper = {
    verb: PO_MAIL_VERB,
    paperId: po.id,
    scopedKey,
    record: ({ to, artifactDocumentId: fileId = null }) => {
      ctx.store.db
        .prepare('UPDATE purchase_order SET mailed_at = ?, mailed_to = ?, mailed_file_id = ? WHERE workspace_id = ? AND id = ?')
        .run(ctx.clock.now(), to, fileId, ctx.workspaceId, po.id);
      log('sent', to);
      return ok({ po: { id: po.id, number: po.number }, document, transmitted: true, sentTo: to, fileId, mailedPoId: po.id });
    },
  };
  // The mail left under this key but its records did not land: land them, mail nothing (the send_invoice reconciliation).
  if (priorAttempt?.phase === 'transmitted') return landMail(ctx, paper);

  if (po.status === 'draft') return err('invalid_transition', { poId: po.id, status: po.status, reason: 'send the order (po_send) before mailing it', transmitted: false });
  if (po.status === 'cancelled' && !wasSent(ctx, po)) {
    return err('invalid_transition', { poId: po.id, status: po.status, reason: 'a cancelled draft was never sent and has no Storno', transmitted: false });
  }
  // D353: a held order is not mailed. The Storno of a cancelled one still leaves (a cancelled order is not held).
  const held = poHoldRefusal(ctx, po, 'send');
  if (held !== null) return { ...held, transmitted: false } as Result;
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', { poId: po.id, transmitted: false, reason: 'outbound_send_requires_confirmation' });
  }
  let email = typeof input.email === 'string' && input.email.trim() !== '' ? input.email.trim() : null;
  if (email === null) {
    const contact = ctx.store.db.prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, po.supplier_contact_id) as
      | { email: string | null }
      | undefined;
    email = typeof contact?.email === 'string' && contact.email.length > 0 ? contact.email : null;
  }
  if (email === null) {
    log('degraded', null, 'needs_supplier_email');
    return err('needs_supplier_email', { poId: po.id, supplierContactId: po.supplier_contact_id, transmitted: false });
  }
  const relay = ctx.emailRelay;
  if (relay === undefined) {
    const configured = configuredRelayMode(ctx);
    log('degraded', email, configured === null ? 'needs_email_config' : 'needs_email_transport');
    return configured === null
      ? err('needs_email_config', { poId: po.id, email, transmitted: false })
      : err('needs_email_transport', { poId: po.id, email, transmitted: false, configured });
  }

  // File (or find) the paper that leaves BEFORE the transport, so what the supplier gets is what is filed. The
  // filing is the send's preparation, never the send: it does not mark an approval's act as run.
  let fileId = filedPaper(ctx, po);
  if (fileId === undefined) {
    const filed = ctx.store.withoutCommitMark(() =>
      ctx.store.tx(() => {
        const r = filePoPdf(ctx, po.id);
        if (!r.ok) throw new PaperAbort(r);
        return r;
      }),
    );
    fileId = (filed as unknown as { fileId: string }).fileId;
  }
  const stored = getFileContent(ctx, { fileId });
  const pdfBase64 = stored.ok ? (stored as unknown as { contentBase64?: unknown }).contentBase64 : undefined;
  if (typeof pdfBase64 !== 'string') return err('not_found', { poId: po.id, fileId, reason: 'the filed paper could not be read', transmitted: false });

  const to = email;
  const mailed = mailPaper(ctx, paper, { to, artifactDocumentId: fileId }, () => relay.send({ to, subject, body, pdfBase64 }));
  if (mailed.state === 'open') return err(mailed.error, { poId: po.id, email: to, transmitted: false });
  if (mailed.state === 'mailed') return mailed.answer;
  log('failed', to, mailed.reason);
  return err('email_send_failed', { poId: po.id, transmitted: false, reason: mailed.reason });
}

/** Carries a refused filing out of its transaction so it rolls back. */
class PaperAbort extends Error {
  constructor(readonly result: Result) {
    super('paper_abort');
  }
}

/** `po_mail` (D236 ek-send-mail): mail the filed order, amendment or Storno to the supplier. */
export function poMail(ctx: WorkspaceContext, input: PoMailInput): Result {
  try {
    return mailOnce(ctx, input);
  } catch (e) {
    if (e instanceof PaperAbort) return { ...e.result, transmitted: false } as Result;
    throw e;
  }
}
