/**
 * WHAT TILL ANSWERS ITSELF ABOUT OPEN ITEMS (round 2412-3, the owner's picked page), on the Übersicht and on Offene Posten:
 * «Was ist überfällig?», «Was ist heute zu tun?», «Wer schuldet am meisten?», and of the opened row «Was ist mit R-… passiert?»
 * and «Welche Guthaben gibt es?».
 *
 * The design was read by two Claudes that did not write it before a line of this existed
 * (`docs/planning/lane-rulings/agent-answers-paper.md`). Its laws, each of which an earlier build broke:
 *
 *  - NOTHING IS COUNTED OR SUMMED HERE. What a customer still owes after the invoice's own credit notes is the engine's figure
 *    (`aging_report.claims`, A16); the largest debtors are the work list's own rows.
 *  - EVERY READ IS MADE AT THE MOMENT OF THE QUESTION, for the book's own today (no `asOf` is sent), never taken from the page.
 *  - A figure that is not known is NOT SAID, never shown as zero; a read that failed makes the whole answer an error, never a
 *    shorter answer that looks whole; a missing right is said as a missing right.
 */
import type { AgentAnswer, AnswerRow } from '../../../app/agent/store';
import { formatDate, formatMoney } from '../../../i18n';
import { documentHref } from '../../../lib/addresses';
import { UNREADABLE_ANSWER, type Err, type TillClient } from '../../../lib/client';

/** The queue of bank lines that wait (`attention_summary.queues[]`, D271). The row says exactly this count. */
const BANK_QUEUE = 'bank_lines_waiting';

type T = (key: string, vars?: Record<string, string | number>) => string;

interface ClaimSum {
  count: number;
  baseMinor: number;
  feeOnlyCount: number;
  feeOnlyBaseMinor: number;
}
export interface Claims {
  asOf: string;
  currency: string;
  overdue: ClaimSum & { creditedBaseMinor: number; oldest: { number: string | null; documentId: string | null; daysOverdue: number; baseMinor: number; feeOnly: boolean } | null };
  dueOnDay: ClaimSum;
}

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const count = (v: unknown): v is number => whole(v) && v >= 0;
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

function sumOf(v: unknown): ClaimSum | null {
  if (!record(v) || !count(v.count) || !whole(v.baseMinor) || !count(v.feeOnlyCount) || !whole(v.feeOnlyBaseMinor) || v.feeOnlyCount > v.count) return null;
  return { count: v.count, baseMinor: v.baseMinor, feeOnlyCount: v.feeOnlyCount, feeOnlyBaseMinor: v.feeOnlyBaseMinor };
}

/** Read `aging_report` strictly: an answer without the block (an older engine) or with a field that is not a figure is unreadable. */
export function claimsOf(body: unknown): Claims | null {
  if (!record(body) || body.ok !== true || typeof body.asOf !== 'string' || typeof body.baseCurrency !== 'string' || !record(body.claims)) return null;
  const overdue = sumOf(body.claims.overdue);
  const dueOnDay = sumOf(body.claims.dueOnDay);
  const more = body.claims.overdue as Record<string, unknown>;
  if (overdue === null || dueOnDay === null || !whole(more.creditedBaseMinor)) return null;
  const o = more.oldest;
  let oldest: Claims['overdue']['oldest'] = null;
  if (o !== null) {
    if (!record(o) || !count(o.daysOverdue) || !whole(o.baseMinor) || typeof o.feeOnly !== 'boolean') return null;
    oldest = { number: typeof o.number === 'string' ? o.number : null, documentId: typeof o.documentId === 'string' ? o.documentId : null, daysOverdue: o.daysOverdue, baseMinor: o.baseMinor, feeOnly: o.feeOnly };
  }
  if ((overdue.count === 0) !== (oldest === null)) return null;
  return { asOf: body.asOf, currency: body.baseCurrency, overdue: { ...overdue, creditedBaseMinor: more.creditedBaseMinor, oldest }, dueOnDay };
}

type Read<V> = { at: 'ok'; value: V } | { at: 'denied' } | { at: 'failed'; error: Err };

const denied = (status: number, body: Err) => status === 403 || body.error === 'permission_denied' || body.error === 'forbidden';

async function read<V>(client: TillClient, verb: string, input: Record<string, unknown>, parse: (body: unknown) => V | null): Promise<Read<V>> {
  let answered: { status: number; body: unknown };
  try {
    answered = await client.call(verb as never, input as never);
  } catch {
    return { at: 'failed', error: UNREADABLE_ANSWER };
  }
  const body = answered.body;
  if (record(body) && body.ok === false) return denied(answered.status, body as unknown as Err) ? { at: 'denied' } : { at: 'failed', error: body as unknown as Err };
  const value = parse(body);
  return value === null ? { at: 'failed', error: UNREADABLE_ANSWER } : { at: 'ok', value };
}

/** The figure alone, where the row above or below names the currency (as on the picked page). */
const formatAmount = (minor: number, currency: string) => formatMoney(minor, currency).slice(currency.length + 1);
const plural = (t: T, key: string, n: number) => t(`openAsk.${key}.${n === 1 ? 'one' : 'other'}`, { count: n });
const noRight = (t: T): AgentAnswer => ({ ok: true, rows: [{ label: t('openAsk.noRight') }] });

/** «Was ist überfällig?» */
export async function overdueAnswer(client: TillClient, workspaceId: string, t: T): Promise<AgentAnswer> {
  const got = await read(client, 'aging_report', { workspaceId }, claimsOf);
  if (got.at === 'denied') return noRight(t);
  if (got.at === 'failed') return { ok: false, error: got.error };
  const { overdue, currency } = got.value;
  const money = (minor: number) => formatMoney(minor, currency);
  const invoices = overdue.count - overdue.feeOnlyCount;
  const rows: AnswerRow[] = [];
  if (overdue.count === 0) rows.push({ label: t('openAsk.nothingOverdue') });
  if (invoices > 0) rows.push({ label: plural(t, 'invoices', invoices), value: money(overdue.baseMinor - overdue.feeOnlyBaseMinor) });
  if (overdue.feeOnlyCount > 0) rows.push({ label: plural(t, 'fees', overdue.feeOnlyCount), value: money(overdue.feeOnlyBaseMinor) });
  const oldest = overdue.oldest;
  if (oldest !== null) {
    // The days are the invoice's, since its due date: of a fee that is left, the note says whose they are.
    const days = plural(t, oldest.feeOnly ? 'daysFee' : 'days', oldest.daysOverdue);
    rows.push({
      label: t('openAsk.oldest'),
      note: oldest.number === null ? days : `${oldest.number}, ${days}`,
      value: formatAmount(oldest.baseMinor, currency),
      ...(oldest.documentId === null ? {} : { to: documentHref(oldest.documentId) }),
    });
  }
  // What the invoices' own credit notes take off the sum the tile shows: said only when it is an amount taken off.
  if (overdue.creditedBaseMinor > 0) rows.push({ label: t('openAsk.credited'), value: money(overdue.creditedBaseMinor) });
  return { ok: true, rows };
}

/** What waits, as `attention_summary` says it now. A queue it does not list is empty or not the person's to see: not said. */
export function waitingOf(body: unknown): { waiting: number | null; bank: number | null } | null {
  if (!record(body) || body.ok !== true || body.incomplete === true || (Array.isArray(body.failed) && body.failed.length > 0) || !Array.isArray(body.queues)) return null;
  if (body.total !== null && !count(body.total)) return null;
  const row = (body.queues as unknown[]).find((q) => record(q) && q.queueId === BANK_QUEUE);
  if (row !== undefined && !(record(row) && count(row.count))) return null;
  return { waiting: body.total as number | null, bank: row === undefined ? null : ((row as Record<string, unknown>).count as number) };
}

/** «Was ist heute zu tun?» */
export async function todayAnswer(client: TillClient, workspaceId: string, t: T): Promise<AgentAnswer> {
  const [waits, aging] = await Promise.all([read(client, 'attention_summary', { workspaceId, topLimit: 1 }, waitingOf), read(client, 'aging_report', { workspaceId }, claimsOf)]);
  if (waits.at === 'failed') return { ok: false, error: waits.error };
  if (aging.at === 'failed') return { ok: false, error: aging.error };
  const rows: AnswerRow[] = [];
  if (waits.at === 'ok') {
    if (waits.value.waiting !== null) rows.push({ label: t('openAsk.inbox'), value: String(waits.value.waiting), to: '/attention' });
    if (waits.value.bank !== null) rows.push({ label: t('openAsk.bank'), value: String(waits.value.bank), to: '/bank' });
  }
  if (aging.at === 'ok') {
    rows.push({ label: t('openAsk.dueToday'), value: String(aging.value.dueOnDay.count - aging.value.dueOnDay.feeOnlyCount), to: '/open-items' });
  }
  return { ok: true, rows: rows.length === 0 ? [{ label: t('openAsk.nothingToday') }] : rows };
}

interface Debtor {
  name: string;
  baseMinor: number;
  /** The one invoice the figure is, and nothing else: no credit, no second invoice, no mere fee, no other currency. */
  only: { number: string; documentId: string } | null;
  /** Something of it is in another currency: then the figure names its own. */
  foreign: boolean;
}
/**
 * The work list's own customer rows that still owe, largest first. A row without a customer and without a number is no row
 * here, and neither is one no invoice asks anything of: a Rappen of rounding, or a refund paid out and not matched yet.
 */
export function debtorsOf(body: unknown): { asOf: string; currency: string; rows: Debtor[] } | null {
  if (!record(body) || body.ok !== true || typeof body.asOf !== 'string' || typeof body.baseCurrency !== 'string' || !Array.isArray(body.worklist)) return null;
  const items = Array.isArray(body.items) ? (body.items as unknown[]).filter(record) : [];
  const rows: Debtor[] = [];
  for (const group of body.worklist as unknown[]) {
    if (!record(group) || !Array.isArray(group.customers)) return null;
    for (const c of group.customers as unknown[]) {
      if (!record(c) || !whole(c.baseOpenMinor) || !Array.isArray(c.claims) || !Array.isArray(c.dueByCurrency)) return null;
      const asks = (c.dueByCurrency as unknown[]).some((d) => record(d) && whole(d.amountMinor) && d.amountMinor > 0);
      const first = (c.claims as unknown[]).find((x) => record(x) && typeof x.number === 'string') as { number: string } | undefined;
      const name = typeof c.customerName === 'string' && c.customerName !== '' ? c.customerName : (first?.number ?? null);
      if (!asks || c.baseOpenMinor <= 0 || name === null) continue;
      const claims = (c.claims as unknown[]).filter(record);
      const foreign = claims.some((x) => x.currency !== body.baseCurrency);
      const one = claims.length === 1 && !foreign && record(claims[0]!.reminder) && Array.isArray(c.credits) && c.credits.length === 0 ? claims[0]! : null;
      const item = one === null ? undefined : items.find((i) => i.documentId === one.documentId && i.kind === 'document' && i.direction === 'incoming');
      const itself = one !== null && item !== undefined && whole(item.dunningFeeMinor) && whole(one.dueMinor) && one.dueMinor === c.baseOpenMinor && one.dueMinor - item.dunningFeeMinor > 0;
      const only = itself && typeof one.number === 'string' && typeof one.documentId === 'string' ? { number: one.number, documentId: one.documentId } : null;
      rows.push({ name, baseMinor: c.baseOpenMinor, only, foreign });
    }
  }
  rows.sort((a, b) => b.baseMinor - a.baseMinor || a.name.localeCompare(b.name, 'de-CH'));
  return { asOf: body.asOf, currency: body.baseCurrency, rows };
}

/** «Wer schuldet am meisten?» */
export async function debtorsAnswer(client: TillClient, workspaceId: string, t: T): Promise<AgentAnswer> {
  const got = await read(client, 'list_open_items', { workspaceId, worklist: true }, debtorsOf);
  if (got.at === 'denied') return noRight(t);
  if (got.at === 'failed') return { ok: false, error: got.error };
  const { rows, currency } = got.value;
  if (rows.length === 0) return { ok: true, rows: [{ label: t('openAsk.nobodyOwes') }] };
  return { ok: true, rows: [...rows.slice(0, 3).map((r) => ({
        label: r.name,
        ...(r.only !== null ? { note: r.only.number, to: documentHref(r.only.documentId) } : {}),
        value: r.foreign ? formatMoney(r.baseMinor, currency) : formatAmount(r.baseMinor, currency),
      }))] };
}

interface Statement {
  currency: string;
  lines: { account: string; minor: number }[];
  sumMinor: number;
}
/** The section «Nettoerlöse» of the Erfolgsrechnung: the figure of the box is its subtotal (`revenueTile`, A08), never added up here. */
export function revenueOf(body: unknown): Statement | null {
  if (!record(body) || body.ok !== true || typeof body.baseCurrency !== 'string' || !Array.isArray(body.sections)) return null;
  const section = (body.sections as unknown[]).find((x) => record(x) && x.key === 'netto_erloese');
  if (!record(section) || !Array.isArray(section.lines) || !whole(section.subtotalMinor)) return null;
  const lines: Statement['lines'] = [];
  for (const l of section.lines as unknown[]) {
    if (!record(l) || !whole(l.amountMinor) || !record(l.account) || typeof l.account.number !== 'string' || typeof l.account.name !== 'string') return null;
    lines.push({ account: `${l.account.number} ${l.account.name}`, minor: l.amountMinor });
  }
  return { currency: body.baseCurrency, lines, sumMinor: section.subtotalMinor };
}

/** «Woraus entsteht der Umsatz?»: of the open figure's own days. */
export async function revenueAnswer(client: TillClient, workspaceId: string, range: { from: string; to: string }, t: T): Promise<AgentAnswer> {
  const got = await read(client, 'income_statement', { workspaceId, periodStart: range.from, periodEnd: range.to }, revenueOf);
  if (got.at === 'denied') return noRight(t);
  if (got.at === 'failed') return { ok: false, error: got.error };
  const { currency, lines, sumMinor } = got.value;
  const signed = (text: string) => text.replace('-', '−');
  return {
    ok: true,
    rows: [
      ...lines.map((l) => ({ label: l.account, value: signed(formatAmount(l.minor, currency)) })),
      { label: t('openAsk.together'), note: t('openAsk.range', { from: formatDate(range.from), to: formatDate(range.to) }), value: signed(formatMoney(sumMinor, currency)), total: true as const },
    ],
  };
}

/** The row that is open: its invoice, or null on a customer's row, and its customer. */
export interface OpenedRow {
  documentId: string | null;
  number: string | null;
  customerId: string | null;
}

interface Amount {
  currency: string;
  minor: number;
}
interface Credit extends Amount {
  number: string | null;
  /** `note`: a credit note; `payment`: what of a payment is not assigned; `of`: what is left over on an invoice (too much credited, a released bank fee). */
  what: 'note' | 'payment' | 'of';
  date: string | null;
}
/** A credit note its open invoice has taken off already: no money that waits, and still no «no credit». */
interface Used extends Amount {
  number: string | null;
  invoice: string | null;
}
export interface OpenedFacts {
  asOf: string;
  /** Null once nothing is open on it any more. */
  invoice: { issueDate: string | null; dueDate: string | null; daysOverdue: number; currency: string; dueMinor: number; level: number; reminded: string | null; feeOnly: boolean } | null;
  credits: Credit[];
  used: Used[];
  /** The work list's own sums, never added up here. */
  creditSums: Amount[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** What the work list says of one opened row now. A shape that is not the work list's is unreadable, never half an answer. */
export const openedOf =
  (opened: OpenedRow) =>
  (body: unknown): OpenedFacts | null => {
    if (!record(body) || body.ok !== true || typeof body.asOf !== 'string' || !Array.isArray(body.worklist) || !Array.isArray(body.items)) return null;
    const items = (body.items as unknown[]).filter(record);
    const facts: OpenedFacts = { asOf: body.asOf, invoice: null, credits: [], used: [], creditSums: [] };
    for (const group of body.worklist as unknown[]) {
      if (!record(group) || !Array.isArray(group.customers)) return null;
      for (const c of group.customers as unknown[]) {
        if (!record(c) || !Array.isArray(c.claims) || !Array.isArray(c.credits)) return null;
        const claims = (c.claims as unknown[]).filter(record);
        const own = opened.documentId === null ? undefined : claims.find((x) => x.documentId === opened.documentId && record(x.reminder));
        // Without a customer an invoice stands alone: then the row is found by its invoice.
        if (own === undefined && (opened.customerId === null || c.customerId !== opened.customerId)) continue;
        if (own !== undefined) {
          if (!whole(own.dueMinor) || !count(own.daysOverdue) || typeof own.currency !== 'string') return null;
          const reminder = own.reminder as Record<string, unknown>;
          if (!count(reminder.level)) return null;
          const item = items.find((i) => i.documentId === opened.documentId && i.kind === 'document' && i.direction === 'incoming');
          if (item === undefined || !whole(item.dunningFeeMinor)) return null;
          // Nothing of the invoice itself is left, only a booked fee (`feeOnlyClaim`, `src/core/debtors/worklist.ts`).
          const feeOnly = own.dueMinor - item.dunningFeeMinor <= 0;
          // A pair its credit note covers whole, or more than covers, is no open invoice.
          if (own.dueMinor > 0) facts.invoice = { issueDate: text(item.issueDate), dueDate: text(own.dueDate), daysOverdue: own.daysOverdue, currency: own.currency, dueMinor: own.dueMinor, level: reminder.level, reminded: text(reminder.on), feeOnly };
        }
        for (const x of c.credits as unknown[]) {
          if (!record(x) || typeof x.currency !== 'string' || !whole(x.amountMinor)) return null;
          facts.creditSums.push({ currency: x.currency, minor: x.amountMinor });
        }
        for (const x of claims) {
          if (!whole(x.dueMinor) || typeof x.currency !== 'string') return null;
          const payment = text(x.paymentId) !== null;
          // As the work list counts them: what is below zero, and any payment without an invoice, a payment out included.
          if (x.dueMinor === 0 || (x.dueMinor > 0 && !payment)) continue;
          const mine = items.filter((i) => (payment ? i.paymentId === x.paymentId : i.documentId === x.documentId && i.paymentId == null));
          const paper = mine.length === 1 ? mine[0]! : null;
          // A credit note is a document that is no invoice. Everything else under an invoice's number is left over on it, without a day of its own.
          const what = payment ? 'payment' : paper !== null && paper.kind === 'document' && !record(x.reminder) ? 'note' : 'of';
          facts.credits.push({ currency: x.currency, minor: 0 - x.dueMinor, number: text(x.number), what, date: what === 'of' || paper === null ? null : text(paper.issueDate) });
        }
      }
    }
    // More credited than was open: what is left over stands above as «Guthaben aus R-…», so its credit notes are not named again.
    const over = new Set(
      (body.worklist as { customers: { claims: unknown[] }[] }[]).flatMap((g) => g.customers.flatMap((c) => c.claims.filter((x): x is Record<string, unknown> => record(x) && record(x.reminder) && whole(x.dueMinor) && x.dueMinor < 0).map((x) => x.documentId))),
    );
    for (const i of items) {
      const invoice = i.creditedDocumentId == null ? undefined : items.find((x) => x.documentId === i.creditedDocumentId && x.kind === 'document' && x.direction === 'incoming');
      if (invoice === undefined || over.has(invoice.documentId) || (opened.customerId === null ? i.creditedDocumentId !== opened.documentId : i.customerId !== opened.customerId)) continue;
      if (!whole(i.openMinor) || typeof i.currency !== 'string') return null;
      if (i.openMinor < 0) facts.used.push({ currency: i.currency, minor: 0 - i.openMinor, number: text(i.number), invoice: text(invoice.number) });
    }
    return facts;
  };

async function openedRead(client: TillClient, workspaceId: string, opened: OpenedRow): Promise<Read<OpenedFacts>> {
  return read(client, 'list_open_items', { workspaceId, worklist: true }, openedOf(opened));
}

/** «Was ist mit R-… passiert?» */
export async function happenedAnswer(client: TillClient, workspaceId: string, opened: OpenedRow, t: T): Promise<AgentAnswer> {
  const got = await openedRead(client, workspaceId, opened);
  if (got.at === 'denied') return noRight(t);
  if (got.at === 'failed') return { ok: false, error: got.error };
  const { invoice, creditSums, asOf } = got.value;
  if (invoice === null) return { ok: true, rows: [{ label: t('openAsk.notOpen') }] };
  const rows: AnswerRow[] = [];
  if (invoice.issueDate !== null) rows.push({ label: t('openAsk.issued'), value: formatDate(invoice.issueDate) });
  if (invoice.dueDate !== null) rows.push({ label: t('openAsk.due'), value: formatDate(invoice.dueDate) });
  if (invoice.level > 0) rows.push({ label: t('openAsk.reminder', { level: invoice.level }), ...(invoice.reminded === null ? {} : { value: formatDate(invoice.reminded) }) });
  // Money of the customer that no invoice uses yet: in its own currency, and only where there is some.
  for (const c of creditSums) if (c.minor > 0) rows.push({ label: t('openAsk.credit'), note: t('openAsk.unassigned'), value: formatMoney(c.minor, c.currency) });
  const since = invoice.feeOnly ? t('openAsk.feeOnly') : invoice.dueDate === null ? null : invoice.daysOverdue > 0 ? plural(t, 'dueSince', invoice.daysOverdue) : invoice.dueDate === asOf ? t('openAsk.dueNow') : invoice.dueDate > asOf ? t('openAsk.notDue') : null;
  rows.push({ label: t('openAsk.open'), ...(since === null ? {} : { note: since }), value: formatMoney(invoice.dueMinor, invoice.currency) });
  return { ok: true, rows };
}

/** «Welche Guthaben gibt es?»: of the opened row's customer. */
export async function creditsAnswer(client: TillClient, workspaceId: string, opened: OpenedRow, t: T): Promise<AgentAnswer> {
  const got = await openedRead(client, workspaceId, opened);
  if (got.at === 'denied') return noRight(t);
  if (got.at === 'failed') return { ok: false, error: got.error };
  const { credits, creditSums, used } = got.value;
  // S11: a payment out stands below zero, with the minus of a figure.
  const signed = (c: Amount) => formatMoney(c.minor, c.currency).replace('-', '−');
  // As on the picked page: the sum names the currency, the rows above it need not, unless there are several.
  const one = creditSums.length === 1 && credits.every((c) => c.currency === creditSums[0]!.currency);
  const plain = (c: Amount) => (one ? formatAmount(c.minor, c.currency).replace('-', '−') : signed(c));
  const label = (c: Credit) =>
    c.what === 'payment' ? t(c.minor < 0 ? 'openAsk.paidOut' : 'openAsk.paidIn') : c.number === null ? t('openAsk.credit') : t(c.what === 'of' ? 'openAsk.creditOf' : 'openAsk.creditNote', { number: c.number });
  return {
    ok: true,
    rows: [
      ...(credits.length === 0 ? [{ label: t(used.length === 0 ? 'openAsk.noCredit' : 'openAsk.noneFree') }] : []),
      ...credits.map((c) => ({ label: label(c), ...(c.date === null ? {} : { note: formatDate(c.date) }), value: plain(c) })),
      ...creditSums.map((c) => ({ label: t('openAsk.unassignedSum'), value: signed(c), total: true as const })),
      ...used.map((c) => ({ label: c.number === null ? t('openAsk.credit') : t('openAsk.creditNote', { number: c.number }), note: c.invoice === null ? t('openAsk.used') : t('openAsk.usedOn', { number: c.invoice }), value: signed(c) })),
    ],
  };
}
