/**
 * D346 (A11 US-A11.30 to .34): EVERYTHING TILL ASKS BEFORE AN INVOICE GOES OUT. One module, called at one place of the
 * issue (`transitionDocument`), before its transaction and again under the write lock, so every way an invoice is issued
 * meets the same questions: the Studio, an agent, the A12 tick, a released Vorschlag, a batch, the till. A new question is
 * a row of `questions` here, never a check beside it.
 *
 * EVERY QUESTION IS A SETTING AND EVERY ONE IS OFF (D172). Off, nothing is read and nothing is said: the answer is byte
 * for byte what it was. `warn` names it in `warnings[]`. `reason` refuses by name until `overrideReason` says why, the way
 * `documents.agreed_price_differs` does (US-A10.32). `refuse` takes no reason.
 *
 * ONE REFUSAL NAMES THEM ALL, so nobody is asked twice, and the refusal of a differing order price names them too
 * (`alsoAsked`): one reason never passes a question nobody was shown. What a reason passed stays in the answer.
 *
 * READS ONLY. §H-TENANT on every query. A refusal here writes nothing and is never memoised. What was accepted is written
 * by `recordIssueReasons`, inside the transaction of the issue.
 */
import { customerReferencesOf } from './issuedChanges.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { costCentreOf } from './documentCostCentre.js';
import { recordIssueRevision, type RevisionChange } from './documentRevisions.js';
import { mergeIdentityRows, readContact, REFERENCE_REQUIRED_SETTING, resolveMergeChain } from './contact.js';
import type { DocumentRow } from './document.js';
import { explainedAtIssue, PRICE_CHANGE_SETTING, unexplainedPriceChanges } from './priceChange.js';
import { orderIssueGuard, OVERRIDE_REASON_MAX } from './orderInvoiceLink.js';

export const DATE_CHECK_SETTING = 'invoices.date_check';
export const DUPLICATE_CHECK_SETTING = 'invoices.duplicate_check';
export const COST_CENTRE_REQUIRED_SETTING = 'invoices.cost_centre_required';
export const REFERENCE_REQUIRED_FOR_SETTING = 'invoices.reference_required_for';

/** How hard a question is asked. `off` is never carried: a question that is off is not raised. */
export type IssueMode = 'warn' | 'reason' | 'refuse';

export interface IssueQuestion {
  code: string;
  setting: string;
  mode: IssueMode;
  detail: Record<string, unknown>;
  /** What the history says when a reason passed it; left out, the question itself. */
  changes?: ((reason: string) => RevisionChange[]) | undefined;
}

/** What `issue_preview` hears instead of a refusal: the questions that would stop the issue, which then goes on. */
export interface IssueCollector {
  refusals: Err[];
}

export interface IssueJudgeInput {
  overrideReason?: string | undefined;
  /** The day the invoice is dated on; read only by a question that needs it. */
  issueDay: () => string;
  /** The due date it leaves with, for that day. */
  dueDate: (issueDay: string) => string | null;
  collect?: IssueCollector | undefined;
}

type Ask = (ctx: WorkspaceContext, doc: DocumentRow, input: IssueJudgeInput) => Pick<IssueQuestion, 'code' | 'detail' | 'changes'>[];

/** The same day of another year; 29.02. falls on 28.02. */
function yearsFrom(day: string, years: number): string {
  const there = `${String(Number(day.slice(0, 4)) + years).padStart(4, '0')}${day.slice(4)}`;
  return there.endsWith('-02-29') && new Date(`${there}T00:00:00Z`).toISOString().slice(0, 10) !== there ? `${there.slice(0, 8)}28` : there;
}

/** US-A11.30: a due date before the issue date, and a supply date more than a year away from it. */
const dates: Ask = (ctx, doc, input) => {
  const issueDate = input.issueDay();
  const out: ReturnType<Ask> = [];
  const dueDate = input.dueDate(issueDate);
  if (dueDate !== null && dueDate !== '' && dueDate.slice(0, 10) < issueDate) out.push({ code: 'due_before_issue', detail: { issueDate, dueDate } });
  const earliest = yearsFrom(issueDate, -1);
  const latest = yearsFrom(issueDate, 1);
  const places: { position: number | null; field: 'supplyDate' | 'supplyPeriodEnd'; date: string }[] = [];
  const look = (position: number | null, field: 'supplyDate' | 'supplyPeriodEnd', value: string | null | undefined): void => {
    const date = (value ?? '').slice(0, 10);
    if (date !== '' && (date < earliest || date > latest)) places.push({ position, field, date });
  };
  look(null, 'supplyDate', doc.supply_date);
  const lines = ctx.store.db
    .prepare('SELECT position, supply_date, supply_period_end FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, doc.id) as { position: number; supply_date: string | null; supply_period_end: string | null }[];
  for (const l of lines) {
    look(l.position, 'supplyDate', l.supply_date);
    look(l.position, 'supplyPeriodEnd', l.supply_period_end);
  }
  if (places.length > 0) out.push({ code: 'supply_date_far', detail: { issueDate, dates: places, count: places.length } });
  return out;
};

/** The most earlier invoices one warning names; `count` says how many there are. */
const NAMED_TWINS = 5;

/**
 * US-A11.31: an issued invoice to the same customer with the same reference, net amount and currency. The invoices one Serie
 * made for its other periods are no twins: each has the Serie's reference and its amount (US-A12.15).
 */
const duplicates: Ask = (ctx, doc) => {
  const reference = (doc.customer_reference ?? '').trim();
  if (reference === '' || doc.contact_id === null) return [];
  const contact = readContact(ctx, doc.contact_id);
  if (contact === undefined) return [];
  // Merged contacts are one customer: the survivor and every row merged into it.
  const same = mergeIdentityRows(ctx, resolveMergeChain(ctx, contact).id);
  const rows = ctx.store.db
    .prepare(
      `SELECT id, number, issue_date AS issueDate FROM document
        WHERE workspace_id = ? AND type = 'invoice' AND status NOT IN ('draft', 'cancelled') AND id <> ?
          AND currency = ? AND subtotal_minor = ?
          AND contact_id IN (${same.map(() => '?').join(', ')})
          AND NOT EXISTS (SELECT 1 FROM recurring_draft_period mine JOIN recurring_draft_period theirs
                             ON theirs.workspace_id = mine.workspace_id AND theirs.schedule_id = mine.schedule_id
                           WHERE mine.workspace_id = document.workspace_id AND mine.document_id = ? AND theirs.document_id = document.id)
        ORDER BY issue_date DESC, number DESC`,
    )
    .all(ctx.workspaceId, doc.id, doc.currency, doc.subtotal_minor, ...same, doc.id) as { id: string; number: string | null; issueDate: string | null }[];
  // By the reference on the paper and by the one put right since. Compared here, not in SQL: its lower() leaves umlauts alone.
  const twins = rows.filter((r) => customerReferencesOf(ctx, r.id).some((known) => known.toLowerCase() === reference.toLowerCase()));
  if (twins.length === 0) return [];
  return [
    {
      code: 'possible_duplicate',
      detail: {
        reference,
        currency: doc.currency,
        subtotalMinor: doc.subtotal_minor,
        documents: twins.slice(0, NAMED_TWINS).map((t) => ({ documentId: t.id, number: t.number, issueDate: t.issueDate })),
        count: twins.length,
      },
    },
  ];
};

/**
 * US-A11.32: a customer who asks for their own number on every invoice. The mark of the customer decides; where there is
 * none, the company does: only the marked ones (default), or everybody.
 */
const reference: Ask = (ctx, doc) => {
  if ((doc.customer_reference ?? '').trim() !== '' || doc.contact_id === null) return [];
  const contact = readContact(ctx, doc.contact_id);
  if (contact === undefined) return [];
  const own = resolveMergeChain(ctx, contact);
  const mark = own.requires_reference ?? null;
  const asked = mark === null ? getSetting<string>(ctx, REFERENCE_REQUIRED_FOR_SETTING) === 'all' : mark === 1;
  return asked ? [{ code: 'reference_missing', detail: { field: 'reference', contactId: own.id, marked: mark === 1 } }] : [];
};

/** US-A11.33: a line that books an amount under no cost centre, neither its own nor the document's. */
const costCentre: Ask = (ctx, doc) => {
  const lines = ctx.store.db
    .prepare(
      // A deposit is a debt, not revenue: its line has no cost centre to ask for (US-J02.10).
      `SELECT l.position, l.line_total_minor, l.cost_center_id FROM document_line l
        WHERE l.workspace_id = ? AND l.document_id = ?
          AND NOT EXISTS (SELECT 1 FROM container_item c WHERE c.workspace_id = l.workspace_id AND c.item_id = l.item_id AND c.ended_at IS NULL)
        ORDER BY l.position`,
    )
    .all(ctx.workspaceId, doc.id) as { position: number; line_total_minor: number; cost_center_id: string | null }[];
  const positions = lines.filter((l) => l.line_total_minor !== 0 && costCentreOf(l, doc) === null).map((l) => l.position);
  return positions.length === 0 ? [] : [{ code: 'cost_centre_missing', detail: { field: 'costCenterId', positions, count: positions.length } }];
};

/** US-A11.34: a price that is not the one the line began with, and nobody said why. */
const priceChange: Ask = (ctx, doc) => {
  const lines = unexplainedPriceChanges(ctx, doc.id);
  return lines.length === 0 ? [] : [{ code: 'price_change_unexplained', detail: { lines, count: lines.length }, changes: (reason) => explainedAtIssue(lines, reason) }];
};

/** Every question, in the order it is named. */
// Built when asked: `contact.ts` reaches this module on some ways in, and its setting is not there yet at load.
const questions = (): readonly { setting: string; ask: Ask }[] => [
  { setting: DATE_CHECK_SETTING, ask: dates },
  { setting: DUPLICATE_CHECK_SETTING, ask: duplicates },
  { setting: REFERENCE_REQUIRED_SETTING, ask: reference },
  { setting: COST_CENTRE_REQUIRED_SETTING, ask: costCentre },
  { setting: PRICE_CHANGE_SETTING, ask: priceChange },
];

/** What is asked of this invoice under the settings of its book. A question that is off reads nothing. */
export function issueQuestions(ctx: WorkspaceContext, doc: DocumentRow, input: IssueJudgeInput): IssueQuestion[] {
  return questions().flatMap(({ setting, ask }) => {
    const mode = getSetting<string>(ctx, setting);
    if (mode !== 'warn' && mode !== 'reason' && mode !== 'refuse') return [];
    return ask(ctx, doc, input).map((q) => ({ ...q, setting, mode }));
  });
}

const named = (q: IssueQuestion): Record<string, unknown> => ({ code: q.code, setting: q.setting, ...q.detail });

/** What the judge lets pass: the warnings of the answer, and the questions the reason answered (to be recorded). */
export interface IssueJudged {
  /** The answer of the order guard (`orderIssueGuard`), as it gave it. */
  order: Result;
  warnings: unknown[];
  accepted: IssueQuestion[];
  reason: string | null;
}

/**
 * Judge the issue of an invoice: what it bills on an order or a quote (`orderIssueGuard`), then every question. A plain
 * read. With `collect` a question that would stop the issue is noted there and the issue goes on (`issue_preview`, which
 * is rolled back); every other refusal still stops it.
 */
export function judgeIssue(ctx: WorkspaceContext, doc: DocumentRow, input: IssueJudgeInput): { ok: true; judged: IssueJudged } | { ok: false; refusal: Result } {
  const { collect } = input;
  if (collect !== undefined) collect.refusals.length = 0;
  const reason = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
  const asked = issueQuestions(ctx, doc, input);
  const stopping = asked.filter((q) => q.mode !== 'warn');
  let order = orderIssueGuard(ctx, doc.id, input.overrideReason);
  if (!order.ok) {
    const refused = stopping.some((q) => q.mode === 'refuse');
    // `overrideWith` stands for a reason that passes; it does not while the company refuses one of the questions.
    const { overrideWith, ...bare } = order as Result & { overrideWith?: unknown };
    const refusal = stopping.length > 0 ? ({ ...(refused || overrideWith === undefined ? bare : order), alsoAsked: stopping.map(named) } as Result) : order;
    if (collect === undefined || order.error !== 'order_line_differs') return { ok: false, refusal };
    collect.refusals.push(refusal as Err);
    order = orderIssueGuard(ctx, doc.id, 'issue_preview');
    if (!order.ok) return { ok: false, refusal: order };
  }
  if (stopping.length > 0 && reason.length > OVERRIDE_REASON_MAX) return { ok: false, refusal: err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX }) };
  const hard = stopping.filter((q) => q.mode === 'refuse');
  const open = reason === '' ? stopping : hard;
  if (open.length > 0) {
    const first = (hard[0] ?? open[0]) as IssueQuestion;
    const refusal = err(first.code, {
      documentId: doc.id,
      setting: first.setting,
      ...first.detail,
      questions: open.map(named),
      // No reason passes a question the company refuses.
      ...(hard.length === 0 ? { warning: true, overrideWith: 'overrideReason' } : {}),
    });
    if (collect === undefined) return { ok: false, refusal };
    collect.refusals.push(refusal);
  }
  const accepted = reason === '' ? [] : stopping.filter((q) => q.mode === 'reason');
  return {
    ok: true,
    judged: {
      order,
      warnings: [...asked.filter((q) => q.mode === 'warn').map(named), ...accepted.map((q) => ({ ...named(q), overrideReason: reason }))],
      accepted,
      reason: accepted.length > 0 ? reason : null,
    },
  };
}

/** Hoisted, so the kind is one place (the audit vocabulary reads `entityKind: <IDENT>` too). */
const QUESTION_KIND = 'document';

/**
 * Keep what a reason passed, inside the transaction of the issue: one entry of the document's history (`document_history`)
 * with the reason beside each question, and one audit row, as `recordOrderOverride` does for a differing order price.
 */
export function recordIssueReasons(ctx: WorkspaceContext, documentId: string, judged: IssueJudged, at: string): void {
  const { reason, accepted } = judged;
  if (reason === null) return;
  recordIssueRevision(ctx, documentId, accepted.flatMap((q): RevisionChange[] => q.changes?.(reason) ?? [{ what: 'question', code: q.code, reason }]), at);
  ctx.audit.record({ entityKind: QUESTION_KIND, entityId: documentId, action: 'issue_question_override', actor: ctx.actor, at });
}

/** The judge's own answer for a document that is no invoice: nothing is asked. */
export const NOTHING_ASKED: IssueJudged = { order: ok({}), warnings: [], accepted: [], reason: null };
