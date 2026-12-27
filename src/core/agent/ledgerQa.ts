/**
 * A26 US-A26.6, `ledgerQa`: answer a question from the existing read models (P5), never by
 * recomputing money the statutory owners already compute.
 *
 * A question about turnover or open debtors is answered when it is, whole, one of the sentences of
 * `questionSentences.ts`; anything else is refused, never answered without a word it holds. The answers come from the
 * net sales of the income statement (its own section, without the closing entry of `close_year`), A16's `listOpenItems`
 * for the OP figure, and A07's `computeVatReturn` for the VAT figure. The last two are COMPOSED rather than
 * reimplemented, so A16 and A07 stay the single owners of their numbers (§4: "the agent never does money math itself").
 * READ-ONLY: it writes nothing and answers the same twice (readOnlyHint).
 */

import { normalizeText } from '../text/normalize.js';
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { listOpenItems } from '../debtors/index.js';
import { vatReturnFor } from '../vat/index.js';
import { fiscalStartOf, todayOf } from '../insights/data.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isIsoDate } from '../recurring/dates.js';
import { isRevenueAccount } from '../settlement/revenueAccounts.js';
import { readQuestion } from './questionSentences.js';

export interface LedgerQaInput {
  question?: unknown;
  periodStart?: unknown;
  periodEnd?: unknown;
}

type Intent = 'revenue' | 'open_items' | 'vat' | 'unclear' | 'unknown';

const VAT_WORDS = /mwst|mehrwertsteuer|umsatzsteuer|\bvat\b|steuer|abrechnung/;

/**
 * What a question is about, by its words alone: this decides only how one that is no known sentence is refused, and
 * which questions go to the VAT figure. `unclear` names a figure and VAT together. Deterministic, no model in the core.
 */
export function classifyQuestion(question: string): Intent {
  const q = normalizeText(question, 'NFC').toLowerCase();
  const vat = VAT_WORDS.test(q);
  const rest = q.replace(/umsatzsteuer/g, '');
  const figure = /(umsatz|ertrag|turnover|revenue|einnahmen)/.test(rest) ? 'revenue' : /(offenen? (posten|rechnungen)|debitoren|open (items|invoices)|outstanding|receivab)/.test(rest) ? 'open_items' : undefined;
  if (vat) return figure === undefined ? 'vat' : 'unclear';
  return figure ?? 'unknown';
}

/** Sentences that work, for whoever asked one that does not. */
export const QUESTION_EXAMPLES = ['Umsatz letztes Jahr', 'Offene Debitoren per heute'] as const;

const day = (iso: string): string => iso.split('-').reverse().join('.');

/** An amount in the company's own currency. */
function fmt(ctx: WorkspaceContext, minor: number): string {
  const sign = minor < 0 ? '-' : '';
  return `${sign}${baseCurrencyOf(ctx)} ${(Math.abs(minor) / 100).toFixed(2)}`;
}

/** Turnover is the net sales of the income statement: its own section, discounts granted taken off, other income not in it. */
function revenueBetween(ctx: WorkspaceContext, start: string, end: string): { minor: number; entryIds: string[] } {
  const accounts = (ctx.store.db.prepare('SELECT id, number, type FROM account WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; number: string; type: string }[])
    .filter(isRevenueAccount)
    .map((a) => a.id);
  const from = `FROM journal_entry je JOIN journal_line jl ON jl.entry_id = je.id
        WHERE je.workspace_id = ? AND je.status = 'posted' AND je.source <> 'close'
          AND jl.account_id IN (SELECT value FROM json_each(?)) AND je.date >= ? AND je.date <= ?`;
  const args = [ctx.workspaceId, JSON.stringify(accounts), start, end];
  const { minor } = ctx.store.db.prepare(`SELECT COALESCE(SUM(jl.base_credit_minor - jl.base_debit_minor), 0) AS minor ${from}`).get(...args) as { minor: number };
  const ids = ctx.store.db.prepare(`SELECT DISTINCT je.id AS id, je.date AS date ${from} ORDER BY je.date DESC LIMIT 50`).all(...args) as { id: string }[];
  return { minor, entryIds: ids.map((r) => r.id) };
}

export function ledgerQa(ctx: WorkspaceContext, input: LedgerQaInput): Result {
  if (typeof input.question !== 'string' || input.question.trim().length === 0) {
    return err('invalid_input', { field: 'question' });
  }
  for (const field of ['periodStart', 'periodEnd'] as const) {
    if (input[field] !== undefined && !isIsoDate(input[field])) return err('invalid_input', { field });
  }
  const given = { from: input.periodStart as string | undefined, to: input.periodEnd as string | undefined };
  if (given.from !== undefined && given.to !== undefined && given.from > given.to) return err('invalid_period', { periodStart: given.from, periodEnd: given.to });
  const sent = given.from !== undefined || given.to !== undefined;
  const today = todayOf(ctx);
  const read = readQuestion(input.question, today, fiscalStartOf(ctx));

  if (read?.figure === 'revenue') {
    // Dates that were sent take the place of the period, never of the rest of the sentence.
    const from = sent ? given.from : read.window?.from;
    const to = sent ? given.to : read.window?.to;
    const { minor, entryIds } = revenueBetween(ctx, from ?? '0001-01-01', to ?? '9999-12-31');
    const span = [from === undefined ? '' : ` von ${day(from)}`, to === undefined ? '' : ` bis ${day(to)}`].join('');
    return ok({
      intent: 'revenue',
      answer: `Umsatz${sent || read.year === undefined ? '' : ` ${read.year}`}${span === '' ? ' aller Jahre' : span}: ${fmt(ctx, minor)}`,
      figures: { revenueMinor: minor },
      ...(from === undefined ? {} : { periodStart: from }),
      ...(to === undefined ? {} : { periodEnd: to }),
      entryIds,
    });
  }

  if (read?.figure === 'open_items') {
    // Open debtors stand on one day, the last one sent; a first day alone says none.
    if (sent && given.to === undefined) return err('invalid_input', { field: 'periodEnd' });
    const asOf = given.to ?? read.asOf ?? today;
    if (asOf > today) return err('invalid_period', { periodEnd: asOf, latest: today });
    const op = listOpenItems(ctx, asOf === today ? {} : { asOf });
    if (!op.ok) return op;
    // The total in the company's currency: `totalOpenMinor` adds up the amounts of every currency as they stand.
    const totalOpenMinor = typeof op.baseTotalOpenMinor === 'number' ? op.baseTotalOpenMinor : 0;
    const items = Array.isArray(op.items) ? (op.items as { documentId?: string }[]) : [];
    const entryIds = items.map((i) => i.documentId).filter((d): d is string => typeof d === 'string');
    return ok({
      intent: 'open_items',
      answer: `Offene Debitoren per ${day(asOf)}: ${fmt(ctx, totalOpenMinor)} (${items.length} Positionen)`,
      figures: { totalOpenMinor, count: items.length },
      asOf,
      entryIds,
    });
  }

  const intent = classifyQuestion(input.question);
  if (intent === 'unclear' || (sent && (intent === 'revenue' || intent === 'open_items'))) {
    return err('needs_question', { examples: QUESTION_EXAMPLES, reason: 'The question holds something that is not understood, so no figure is given. Ask for one figure alone; the days can be sent as periodStart and periodEnd (YYYY-MM-DD).' });
  }
  if (intent === 'revenue' || intent === 'open_items') {
    return err('needs_period', { examples: QUESTION_EXAMPLES, reason: 'The question is none of the known sentences, so no figure is given. Ask for one figure and one period (Umsatz Q2 2026, Umsatz im Juni, Offene Debitoren per 31.12.2025), or for the figure alone with periodStart and periodEnd (YYYY-MM-DD).' });
  }

  if (intent === 'vat') {
    if (typeof input.periodStart !== 'string' || typeof input.periodEnd !== 'string') {
      return err('needs_period', { reason: 'A VAT question needs periodStart and periodEnd (YYYY-MM-DD).' });
    }
    const vat = vatReturnFor(ctx, 'ledger_question', { periodStart: input.periodStart, periodEnd: input.periodEnd });
    if (!vat.ok) return vat;
    const payableMinor = typeof vat.payableMinor === 'number' ? vat.payableMinor : 0;
    const creditMinor = typeof vat.creditMinor === 'number' ? vat.creditMinor : 0;
    const answer =
      payableMinor > 0
        ? `MWST-Schuld: ${fmt(ctx, payableMinor)}`
        : creditMinor > 0
          ? `MWST-Guthaben: ${fmt(ctx, creditMinor)}`
          : `MWST: ${fmt(ctx, 0)}`;
    return ok({ intent, answer, basis: vat.basis, figures: { payableMinor, creditMinor }, entryIds: [] });
  }

  return ok({
    intent,
    answer: 'Diese Frage kann ich noch nicht aus den Zahlen beantworten (Umsatz, offene Posten, MWST).',
    figures: {},
    entryIds: [],
    unresolved: true,
  });
}
