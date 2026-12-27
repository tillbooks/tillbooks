/**
 * D346 (A11 US-A11.35): WHAT THE ISSUE WOULD BOOK. `issue_preview` runs the real issue of a draft invoice or credit note
 * inside a transaction that is always rolled back, and answers the entry it made. There is no second calculation that could
 * say something else than the booking.
 *
 * NOTHING STAYS: no number, no row, no kept answer (it passes no idempotency key), and nothing leaves the machine (an issue
 * sends nothing). A question the company asks before an issue (`issueChecks.ts`) is listed and the entry is shown all the
 * same; a refusal of another kind (a locked period, a missing rate) is listed and leaves no entry.
 */
import { DRAFT_ACCOUNT_CHOICES, isDraftAccountChoice } from './draftAccount.js';
import { invoiceClearedByDisposal } from '../assets/invoiceClearing.js';
import type { WorkspaceContext } from '../context.js';
import { documentWaitsForFields } from '../customization/ownValues.js';
import { requireString } from '../ledger/inputGuards.js';
import { readEntry } from '../ledger/reads.js';
import { err, ok, type Err, type Result } from '../result.js';
import { transitionDocument } from './document.js';
import type { IssueCollector } from './issueChecks.js';

class PreviewRollback {}

/** A line of the entry with the names a person reads it by; every query carries the workspace. */
function namedLines(ctx: WorkspaceContext, entryId: string): { entry: Record<string, unknown> } | null {
  const read = readEntry(ctx, { entryId });
  if (!read.ok) return null;
  const account = ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?');
  const centre = ctx.store.db.prepare('SELECT code, name FROM cost_center WHERE workspace_id = ? AND id = ?');
  const lines = read.lines.map(({ id: _id, entryId: _entry, ...line }) => {
    const a = account.get(ctx.workspaceId, line.account) as { number: string; name: string } | undefined;
    const c = line.costCenter === null ? undefined : (centre.get(ctx.workspaceId, line.costCenter) as { code: string; name: string } | undefined);
    return { ...line, accountNumber: a?.number ?? null, accountName: a?.name ?? null, costCenterCode: c?.code ?? null, costCenterName: c?.name ?? null };
  });
  const { date, description, descriptionHidden } = read.entry as unknown as Record<string, unknown>;
  return { entry: { date, description, ...(descriptionHidden === undefined ? {} : { descriptionHidden }), lines } };
}

/** `issue_preview`: the entry, the number and the questions of the issue, without issuing. */
export function issuePreview(ctx: WorkspaceContext, input: { documentId: string; overrideReason?: unknown; overrideCustomer?: unknown; draftAccount?: unknown }): Result {
  const guard = requireString(input.documentId, 'documentId');
  if (guard) return guard;
  if (input.overrideReason !== undefined && typeof input.overrideReason !== 'string') return err('invalid_input', { field: 'overrideReason' });
  if (input.draftAccount !== undefined && !isDraftAccountChoice(input.draftAccount)) return err('invalid_input', { field: 'draftAccount', allowed: [...DRAFT_ACCOUNT_CHOICES] });
  const doc = ctx.store.db
    .prepare('SELECT type, status, credited_document_id FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.documentId) as { type: string; status: string; credited_document_id: string | null } | undefined;
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  if (doc.type !== 'invoice' && doc.type !== 'credit_note') return err('nothing_to_book', { documentId: input.documentId, type: doc.type });
  if (doc.status !== 'draft') return err('not_a_draft', { documentId: input.documentId, status: doc.status });

  const base = { documentId: input.documentId, type: doc.type };
  const collect: IssueCollector = { refusals: [] };
  // The verbs that issue ask this before they start, so the issue below cannot say it.
  const waits = documentWaitsForFields(ctx, input.documentId);
  const stands = (): Err[] => [...(waits !== undefined && !waits.ok ? [waits] : []), ...collect.refusals];
  let answer: Result | undefined;
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        const cleared = doc.credited_document_id === null ? null : invoiceClearedByDisposal(ctx, doc.credited_document_id);
        const issued = transitionDocument(
          ctx,
          { documentId: input.documentId, to: 'issued', ...(input.overrideReason === undefined ? {} : { overrideReason: input.overrideReason as string }), ...(input.draftAccount === undefined ? {} : { draftAccount: input.draftAccount as 'keep' | 'follow' }), ...(input.overrideCustomer === true ? { overrideCustomer: true } : {}) },
          { collect },
        );
        if (issued.ok) {
          const row = ctx.store.db
            .prepare('SELECT number, issue_date, due_date, posted_entry_id FROM document WHERE workspace_id = ? AND id = ?')
            .get(ctx.workspaceId, input.documentId) as { number: string; issue_date: string; due_date: string | null; posted_entry_id: string | null };
          const booked = row.posted_entry_id === null ? null : namedLines(ctx, row.posted_entry_id);
          answer = ok({
            ...base,
            issuable: stands().length === 0,
            number: row.number,
            issueDate: row.issue_date,
            dueDate: row.due_date,
            entry: booked?.entry ?? null,
            warnings: [...((issued as { warnings?: unknown[] }).warnings ?? []), ...(cleared === null ? [] : [cleared])],
            refusals: stands().map(({ ok: _ok, ...refusal }) => refusal),
          });
        } else {
          const { ok: _ok, ...stop } = issued as Record<string, unknown>;
          answer = ok({ ...base, issuable: false, number: null, issueDate: null, dueDate: null, entry: null, warnings: [], refusals: [...stands().map(({ ok: _no, ...refusal }) => refusal), stop] });
        }
        throw new PreviewRollback();
      }),
    );
  } catch (e) {
    if (!(e instanceof PreviewRollback)) throw e;
  }
  return answer as Result;
}
