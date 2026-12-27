/**
 * US-A12.29: IS THIS INVOICE THE LAST ONE A PERSON SENT, WITH ANOTHER NUMBER AND ANOTHER PERIOD?
 *
 * What is compared is what leaves: the frozen paper (`document_snapshot`), the address and the resolved mail. So it does not matter who
 * changed what, by which verb, or whether it was changed back since. Every key of the paper that is not left out by name here is
 * compared, so a field the paper gains later is compared from its first day. The words of the period are never cut out of a text: the
 * run notes how each line read, and how it reads with a mark in their place.
 */
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { mailTextOf, sentByAPerson, type SentMail } from '../customization/dispatch.js';
import { documentSnapshotOf, type IssuedSnapshot } from '../sales/issuedArtifacts.js';
import { currentWords } from '../sales/issuedChanges.js';
import { contactTerms, deriveDueDate, storedTermsRule, workspaceDefaultTerms } from '../setup/paymentTerms.js';
import { addDays, occurrenceAt } from './dates.js';
import type { RecurringInterval } from './enums.js';

/** What a run notes of an invoice of a Serie that sends by itself (`recurring_run_log.note.sends`). */
export interface SendBasis {
  /** The days to pay and their rule as they apply, the customer's or the company's own where the Serie has none. */
  terms: { days: number | null; rule: string | null };
  rhythm: { interval: string; customDays: number | null; count: number; monthlyRule: string | null; timing: string };
  /** Per line: the digest of its text as printed, and with a mark for the words of the period; the first and the last day of the period. */
  lines: { printed: string; marked: string; from: string; to: string | null }[];
  /** The periods on it, the first one first. */
  periods: string[];
  /** How the period is worded and dated on a line: `recurring.line_period_text` and `recurring.line_service_period`. */
  wording: string[];
}

export type SendDifference = 'no_sent_invoice' | 'previous_not_sent' | 'customer_differs' | 'positions_differ' | 'mail_differs' | 'company_differs' | 'terms_differ' | 'rhythm_differs';

/** The line text with its period: the Serie's own `{Periode}` placeholder filled in place, else appended. */
export function withPeriod(description: string | null | undefined, words: string | null): string | null | undefined {
  if (words === null) return description;
  if (typeof description !== 'string' || description.trim().length === 0) return words;
  if (description.includes('{Periode}')) return description.split('{Periode}').join(words);
  return `${description}, ${words}`;
}

const PERIOD_MARK = '\u0000';
const digest = (text: string | null | undefined): string => createHash('sha256').update(JSON.stringify(text ?? null)).digest('hex');

/** What the run notes of one line it writes. */
export function basisLine(description: string | null | undefined, words: string | null, from: string, to: string | null): SendBasis['lines'][number] {
  return { printed: digest(withPeriod(description, words)), marked: digest(withPeriod(description, words === null ? null : PERIOD_MARK)), from, to };
}

interface Billed {
  documentId: string;
  basis: SendBasis | null;
  oneOff: boolean;
}

/** The other invoices of a Serie, the newest period first; the periods one invoice bills ahead stand on its own first row. */
function otherInvoices(ctx: WorkspaceContext, scheduleId: string, documentId: string): Billed[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT document_id AS documentId, note FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND document_id IS NOT NULL AND document_id <> ? AND outcome IN ('issued', 'drafted')
        ORDER BY period_key DESC, rowid DESC`,
    )
    .all(ctx.workspaceId, scheduleId, documentId) as { documentId: string; note: string | null }[];
  return rows.flatMap((r) => {
    const note = (r.note === null ? {} : JSON.parse(r.note)) as { sends?: SendBasis; nextOnlyLines?: number; prebilledWith?: string };
    return note.prebilledWith !== undefined ? [] : [{ documentId: r.documentId, basis: note.sends ?? null, oneOff: (note.nextOnlyLines ?? 0) > 0 }];
  });
}

/**
 * The mail an invoice went out with, where a person sent it or this rule did; null where it did not go, or is cancelled or credited:
 * whoever takes an invoice back does not want the next one to leave like it.
 */
function mailedAs(ctx: WorkspaceContext, documentId: string): SentMail | null {
  const taken = ctx.store.db
    .prepare(
      `SELECT 1 FROM document d WHERE d.workspace_id = ? AND d.id = ? AND (d.status IN ('draft', 'cancelled')
          OR EXISTS (SELECT 1 FROM document c WHERE c.workspace_id = d.workspace_id AND c.credited_document_id = d.id AND c.type = 'credit_note' AND c.status <> 'cancelled'))`,
    )
    .get(ctx.workspaceId, documentId);
  if (taken !== undefined) return null;
  const byRun = ctx.store.db.prepare("SELECT 1 FROM recurring_send WHERE workspace_id = ? AND document_id = ? AND outcome = 'sent'").get(ctx.workspaceId, documentId) !== undefined;
  return sentByAPerson(ctx, documentId, byRun);
}

/** The terms that apply to an invoice of this Serie, as `documentDueDate` finds them. */
export function termsInForce(ctx: WorkspaceContext, contactId: string, days: number | null, rule: string | null): SendBasis['terms'] {
  const own = contactTerms(ctx, contactId);
  const found = days !== null ? { days, rule } : own.days !== null ? own : workspaceDefaultTerms(ctx);
  return { days: found.days, rule: storedTermsRule(found.rule) };
}

/** Keys in one order, so two papers written by the same rules read the same. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );

interface Paper {
  positions: string;
  customer: string;
  company: string;
}

/**
 * A paper without what changes from one period to the next, in the three groups a person is told. Null where it is not what the run
 * noted: a text, a day or a due date somebody changed on the draft.
 */
function paperOf(ctx: WorkspaceContext, documentId: string, basis: SendBasis): Paper | null {
  const snapshot = documentSnapshotOf(ctx, documentId);
  if (snapshot?.sheet === undefined || snapshot.lines.length !== basis.lines.length) return null;
  const { documentId: _id, head, lines, debtor, bank, sheet, vatByRate, ...rest } = snapshot as IssuedSnapshot & { sheet: NonNullable<IssuedSnapshot['sheet']> };
  const { number: _number, issueDate, dueDate, supplyDate, ...figures } = head;
  const asNoted = basis.lines.every((b, i) => {
    const l = lines[i]!;
    return digest(l.description) === b.printed && l.supplyDate === b.from && l.supplyPeriodEnd === b.to;
  });
  const { days, rule } = basis.terms;
  if (!asNoted || dueDate !== deriveDueDate({ documentDate: issueDate, contactTermsDays: days, contactTermsRule: rule }).dueDate) return null;
  if (supplyDate !== null && supplyDate !== basis.periods[0]) return null;
  const positionOf = new Map(lines.map((l) => [l.id, l.position]));
  const { recipientCountry, senderCountry, title, reference, parts, ...texts } = sheet;
  // US-A10.34: a title or a reference corrected after the issue is no word anybody sent, and says that the paper that left was wrong.
  const now = currentWords(ctx, { id: documentId, status: 'issued', title, customer_reference: reference, notes: null });
  if (now.title !== title || now.customer_reference !== reference) return null;
  const { reference: _reference, ...account } = bank ?? { reference: null };
  return {
    positions: canonical({
      figures,
      vatByRate,
      dated: supplyDate !== null,
      lines: lines.map(({ id: _line, description: _text, supplyDate: _from, supplyPeriodEnd: _to, ...l }, i) => ({ ...l, text: basis.lines[i]!.marked })),
      texts: { ...texts, title, reference },
      parts: parts.map(({ id: _part, afterLineId, ...p }) => ({ ...p, after: afterLineId === null ? null : (positionOf.get(afterLineId) ?? afterLineId) })),
    }),
    customer: canonical({ debtor, recipientCountry }),
    company: canonical({ rest, account: bank === null ? null : account, senderCountry }),
  };
}

/** A new period starts a whole interval after the newest one billed; else somebody moved the start to bill again sooner. */
function keepsItsRhythm(basis: SendBasis, last: SendBasis): boolean {
  const { interval, customDays, count, monthlyRule } = last.rhythm;
  const from = last.periods.at(-1)!;
  const next = occurrenceAt(from, interval as RecurringInterval, customDays, 1, { count });
  // A rule such as «first working day» moves the day inside the month.
  const slack = monthlyRule === null || monthlyRule === 'day' ? 0 : 6;
  return basis.periods[0]! >= addDays(next, -slack);
}

/**
 * What makes this invoice another one than the last, or null. The one directly before it counts: it must have gone out by a person's
 * hand or by this rule, so an old price or address never comes back to life. An invoice with one-off lines is passed over, and must
 * have gone out too.
 */
export function differsFromLast(ctx: WorkspaceContext, scheduleId: string, documentId: string, basis: SendBasis, mail: { to: string; subject: string; body: string }): SendDifference | null {
  let last: Billed | undefined;
  let sent: SentMail | null = null;
  const before = otherInvoices(ctx, scheduleId, documentId);
  for (const b of before) {
    sent = mailedAs(ctx, b.documentId);
    if (sent === null) return before.length === 1 ? 'no_sent_invoice' : 'previous_not_sent';
    if (b.basis === null) return 'no_sent_invoice';
    if (b === before[0] && !keepsItsRhythm(basis, b.basis)) return 'rhythm_differs';
    if (b.oneOff) continue;
    last = b;
    break;
  }
  if (last === undefined || last.basis === null || sent === null) return 'no_sent_invoice';
  if (canonical(last.basis.rhythm) !== canonical(basis.rhythm) || last.basis.periods.length !== basis.periods.length) return 'rhythm_differs';
  if (canonical(last.basis.terms) !== canonical(basis.terms)) return 'terms_differ';
  const was = paperOf(ctx, last.documentId, last.basis);
  const now = paperOf(ctx, documentId, basis);
  if (was === null || now === null) return 'positions_differ';
  if (was.customer !== now.customer || sent.to !== mail.to) return 'customer_differs';
  if (was.positions !== now.positions || canonical(last.basis.wording) !== canonical(basis.wording)) return 'positions_differ';
  if (was.company !== now.company) return 'company_differs';
  // The text itself is the one of the last mail, and so is what it says once it is filled in: a name in it can change on its own.
  // The mail about to leave was read before this question, so it is held against today's text as well.
  const reads = (id: string, as: { subject: string; body: string }): boolean => {
    const today = mailTextOf(ctx, { documentKind: 'invoice', documentId: id });
    return today !== null && today.textDigest === sent.textDigest && today.subject === as.subject && today.body === as.body;
  };
  return reads(last.documentId, sent) && reads(documentId, mail) ? null : 'mail_differs';
}
