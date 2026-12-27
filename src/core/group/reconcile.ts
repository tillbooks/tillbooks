/**
 * A46 (US-A46.16, .123, .124): what is open over the companies of a group, read only, through `groupReadGate`.
 *
 * `groupOpenItems` answers every open item of every company the caller may read, debtors and creditors, with the company
 * on each row, and per pair of companies what the one claims against what the other owes. `icDiffReport` judges those
 * pairs on a cut-off day against the group's tolerance.
 *
 * - The items are each company's own: `list_open_items` for the debtors, the supplier statement's items for the
 *   creditors. Nothing is worked out a second time here, and nothing is booked.
 * - An item belongs to a partner company only through the link the company itself holds (`ic_partner_set`): the one in
 *   force today, else the last that named the contact, so an ended link keeps its open invoices. A name is never compared (money code
 *   guesses no relation), and a company that never linked the other one reads `linked: false`, not a claim of zero.
 * - The list proves itself: per company and side its sum is held against the company's own account (1100, 2000), and what
 *   is left over is said (`notTied`). While anything is, no answer reads agreed.
 * - A pair has a direction (who claims, who owes) and one line per document currency. Currencies are never set off.
 * - A company the caller may not read is absent, with every pair it would be in; `hidden` says how many.
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { groupRateInForce } from '../fx/rateWindow.js';
import type { GroupCtx } from './groupCtx.js';
import type { MemberReader } from './reader.js';
import { ratesAnswer } from './fx.js';
import { needDepth, groupSetting } from './settings.js';
import { isDate, memberSpans } from './structure.js';

type Side = 'receivable' | 'payable';

interface GroupOpenItem {
  company: string;
  side: Side;
  kind: string;
  id: string | null;
  contactId: string | null;
  contactName: string | null;
  /** The other company of the group the item stands against, when the company linked its contact to it. */
  partnerCompanyId: string | null;
  reference: string | null;
  date: string | null;
  dueDate: string | null;
  currency: string;
  /** Positive is what the side is about: claimed on a receivable, owed on a payable. */
  openMinor: number;
  baseCurrency: string;
  baseOpenMinor: number;
}

interface PairLine {
  currency: string;
  claimMinor: number;
  debtMinor: number;
  differenceMinor: number;
}

interface Pair {
  claimantCompanyId: string;
  debtorCompanyId: string;
  /** Whether each side ever linked a contact to the other: without it, its items cannot be told apart. */
  linked: { claimant: boolean; debtor: boolean };
  lines: PairLine[];
}

interface Positions {
  asOf: string;
  items: GroupOpenItem[];
  /** Null below the depth `intercompany`: no company holds a partner link in force there. So are the next two. */
  pairs: Pair[] | null;
  /** A company without a link in force to the one that links it: what it books with that one now cannot be told apart. */
  notLinked: { companyWorkspaceId: string; partnerCompanyId: string }[] | null;
  /** Contacts with open items that stand for more than one partner company after a merge. */
  unclear: { companyWorkspaceId: string; contactId: string; contactName: string | null; items: number }[] | null;
  companies: { company: string; baseCurrency: string }[];
  /** Per company and side what the items do not explain of the account, in the book's currency. Empty: every list ties. */
  notTied: { companyWorkspaceId: string; side: Side; differenceMinor: number; currency: string }[];
  hidden: number;
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const minor = (v: unknown): number => (typeof v === 'number' ? v : 0);
const rowsOf = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

/** The day asked for, or the group's today. A later day is refused: nobody knows yet what will be open then. */
function dayOf(gctx: GroupCtx, asOf: unknown): string | Result {
  const today = gctx.today();
  if (asOf === undefined) return today;
  if (!isDate(asOf)) return err('invalid_input', { field: 'asOf' });
  if (asOf > today) return err('invalid_input', { field: 'asOf', reason: 'open items are of a past or present day' });
  return asOf;
}

/** What a company's own links say (`ic_partner_set`). Every contact is the one that lives after a merge. */
interface Links {
  /** Contact to partner company, only where the book leaves no doubt. */
  partnerOf: ReadonlyMap<string, string>;
  /** Contacts that were merged out of the contacts of several partner companies, with those companies. */
  unclear: ReadonlyMap<string, ReadonlySet<string>>;
  /** The partner companies it links now, and those it ever linked. */
  now: ReadonlySet<string>;
  ever: ReadonlySet<string>;
}

/**
 * One contact stands for the partner whose link names it, or, when none does any more, for the last one that did. A merge
 * can put the contacts of two partners into one; their invoices then stand on one contact and nothing in the book says
 * whose each was. So a contact that several linked ones were merged into stands for a partner only when all their links,
 * ended ones too, ever named the same one; else for nobody, whatever is linked later, and that is said (`unclear`).
 */
function linksOf(gctx: GroupCtx, member: MemberReader): Links {
  const rows = gctx.port.partners(gctx.groupId).filter((r) => r.companyWorkspaceId === member.company);
  const latest = new Map(rows.map((r) => [r.partnerCompanyId, r.seq]));
  const now = new Set<string>();
  const byContact = new Map<string, { partner: string; at: string; inForce: boolean }[]>();
  for (const r of rows) {
    if (r.contactId === null) continue;
    const inForce = latest.get(r.partnerCompanyId) === r.seq;
    if (inForce) now.add(r.partnerCompanyId);
    byContact.set(r.contactId, [...(byContact.get(r.contactId) ?? []), { partner: r.partnerCompanyId, at: r.at, inForce }]);
  }
  /** The linked contacts behind each one that lives. */
  const behind = new Map<string, string[]>();
  for (const contactId of byContact.keys()) {
    const found = member.contact(contactId);
    const alive = (found.ok ? text((found.contact as { id?: unknown }).id) : null) ?? contactId;
    behind.set(alive, [...(behind.get(alive) ?? []), contactId]);
  }
  const partnerOf = new Map<string, string>();
  const unclear = new Map<string, ReadonlySet<string>>();
  for (const [alive, contacts] of behind) {
    const links = contacts.flatMap((id) => byContact.get(id)!);
    const inForce = links.filter((l) => l.inForce);
    const last = links.reduce((at, l) => (l.at > at ? l.at : at), '');
    // One contact: its links in force, else the newest. Several made one: every link they ever had.
    const says = new Set((contacts.length > 1 ? links : inForce.length > 0 ? inForce : links.filter((l) => l.at === last)).map((l) => l.partner));
    if (says.size === 1) partnerOf.set(alive, [...says][0]!);
    else unclear.set(alive, says);
  }
  return { partnerOf, unclear, now, ever: new Set(rows.filter((r) => r.contactId !== null).map((r) => r.partnerCompanyId)) };
}

function itemsOf(member: MemberReader, asOf: string, partners: ReadonlyMap<string, string>, shown: ReadonlySet<string>): { items: GroupOpenItem[]; baseCurrency: string; left: Record<Side, number> } | Result {
  const claims = member.openItems({ asOf });
  if (!claims.ok) return claims;
  const debts = member.payables({ asOf });
  if (!debts.ok) return debts;
  const baseCurrency = text(claims.baseCurrency) ?? '';
  const partnerOf = (contactId: string | null): string | null => {
    const partner = contactId === null ? undefined : partners.get(contactId);
    return partner !== undefined && shown.has(partner) ? partner : null;
  };
  const row = (side: Side, r: Record<string, unknown>, own: { id: unknown; contactId: unknown; contactName: unknown; reference: unknown; date: unknown }): GroupOpenItem => ({
    company: member.company,
    side,
    kind: text(r.kind) ?? '',
    id: text(own.id),
    contactId: text(own.contactId),
    contactName: text(own.contactName),
    partnerCompanyId: partnerOf(text(own.contactId)),
    reference: text(own.reference),
    date: text(own.date),
    dueDate: text(r.dueDate),
    currency: text(r.currency) ?? baseCurrency,
    openMinor: minor(r.openMinor),
    baseCurrency,
    baseOpenMinor: minor(r.baseOpenMinor),
  });
  return {
    baseCurrency,
    left: { receivable: minor(claims.reconciliationDifferenceMinor), payable: minor(debts.reconciliationDifferenceMinor) },
    items: [
      ...rowsOf(claims.items).map((r) => row('receivable', r, { id: r.documentId ?? r.paymentId, contactId: r.customerId, contactName: r.customerName, reference: r.number, date: r.issueDate })),
      ...rowsOf(debts.items).map((r) => row('payable', r, { id: r.id, contactId: r.vendorId, contactName: r.vendorName, reference: r.reference, date: r.date })),
    ],
  };
}

/** By due date, the ones without a day last, then company and id: the same call answers the same order. */
function byDue(a: GroupOpenItem, b: GroupOpenItem): number {
  const key = (i: GroupOpenItem): string => [i.dueDate ?? '9999-12-31', i.company, i.side, i.date ?? '', i.id ?? ''].join('|');
  const [x, y] = [key(a), key(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

function pairsOf(items: readonly GroupOpenItem[], linked: (from: string, to: string) => boolean): Pair[] {
  const pairs = new Map<string, { claimant: string; debtor: string; lines: Map<string, PairLine> }>();
  for (const item of items) {
    if (item.partnerCompanyId === null) continue;
    const [claimant, debtor] = item.side === 'receivable' ? [item.company, item.partnerCompanyId] : [item.partnerCompanyId, item.company];
    const pair = pairs.get(`${claimant}|${debtor}`) ?? { claimant, debtor, lines: new Map<string, PairLine>() };
    const line = pair.lines.get(item.currency) ?? { currency: item.currency, claimMinor: 0, debtMinor: 0, differenceMinor: 0 };
    if (item.side === 'receivable') line.claimMinor += item.openMinor;
    else line.debtMinor += item.openMinor;
    line.differenceMinor = line.claimMinor - line.debtMinor;
    pair.lines.set(item.currency, line);
    pairs.set(`${claimant}|${debtor}`, pair);
  }
  return [...pairs.keys()].sort().map((key) => {
    const { claimant, debtor, lines } = pairs.get(key)!;
    return {
      claimantCompanyId: claimant,
      debtorCompanyId: debtor,
      linked: { claimant: linked(claimant, debtor), debtor: linked(debtor, claimant) },
      lines: [...lines.keys()].sort().map((currency) => lines.get(currency)!),
    };
  });
}

const NO_LINKS: Links = { partnerOf: new Map(), unclear: new Map(), now: new Set(), ever: new Set() };

function positions(gctx: GroupCtx, asOf: string): Positions | Result {
  const history = gctx.port.history(gctx.groupId);
  const companies = gctx.port
    .memberRows(gctx.groupId)
    .filter((m) => m.kind === 'instance' && memberSpans(history, m.companyWorkspaceId, asOf, asOf).length > 0)
    .map((m) => m.companyWorkspaceId);
  const withPairs = needDepth(gctx, 'intercompany') === undefined;
  const opened = gctx.read({
    groupId: gctx.groupId,
    actor: gctx.actor,
    identitySource: gctx.identitySource,
    companies,
    readers: withPairs ? ['openItems', 'payables', 'contact'] : ['openItems', 'payables'],
  });
  if (!opened.ok) return opened;
  const { admitted, hidden } = opened.answer;
  const shown = new Set(admitted.map((m) => m.company));
  const items: GroupOpenItem[] = [];
  const read: Positions['companies'] = [];
  const notTied: Positions['notTied'] = [];
  const links = new Map<string, Links>();
  const unclear = new Map<string, NonNullable<Positions['unclear']>[number]>();
  for (const member of admitted) {
    const own = withPairs ? linksOf(gctx, member) : NO_LINKS;
    links.set(member.company, own);
    const answer = itemsOf(member, asOf, own.partnerOf, shown);
    if ('ok' in answer) return answer;
    items.push(...answer.items);
    read.push({ company: member.company, baseCurrency: answer.baseCurrency });
    for (const side of ['receivable', 'payable'] as const) {
      if (answer.left[side] !== 0) notTied.push({ companyWorkspaceId: member.company, side, differenceMinor: answer.left[side], currency: answer.baseCurrency });
    }
    for (const i of answer.items) {
      // Of partners the caller may not see at all it is an item like any other of theirs: no partner, and no word why.
      if (i.contactId === null || ![...(own.unclear.get(i.contactId) ?? [])].some((partner) => shown.has(partner))) continue;
      const row = unclear.get(`${i.company}|${i.contactId}`) ?? { companyWorkspaceId: i.company, contactId: i.contactId, contactName: i.contactName, items: 0 };
      row.items += 1;
      unclear.set(`${i.company}|${i.contactId}`, row);
    }
  }
  const linked = (from: string, to: string): boolean => links.get(from)?.ever.has(to) === true;
  const notLinked = [...links].flatMap(([company, own]) =>
    [...own.now].filter((partner) => links.get(partner)?.now.has(company) === false).map((partner) => ({ companyWorkspaceId: partner, partnerCompanyId: company })),
  );
  return {
    asOf,
    items: items.sort(byDue),
    pairs: withPairs ? pairsOf(items, linked) : null,
    notLinked: withPairs ? notLinked : null,
    unclear: withPairs ? [...unclear.values()] : null,
    companies: read,
    notTied,
    hidden,
  };
}

const sumOf = (items: readonly GroupOpenItem[], side: Side): number => items.reduce((n, i) => (i.side === side ? n + i.baseOpenMinor : n), 0);

/** `group_open_items(groupId, asOf?, withinGroup?)`. */
export function groupOpenItems(gctx: GroupCtx, input: { asOf?: unknown; withinGroup?: unknown }): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  if (input.withinGroup !== undefined && typeof input.withinGroup !== 'boolean') return err('invalid_input', { field: 'withinGroup' });
  const asOf = dayOf(gctx, input.asOf);
  if (typeof asOf !== 'string') return asOf;
  const read = positions(gctx, asOf);
  if ('ok' in read) return read;
  const items = input.withinGroup === true ? read.items.filter((i) => i.partnerCompanyId !== null) : read.items;
  const totals = (of: readonly GroupOpenItem[]): { receivableMinor: number; payableMinor: number } => ({ receivableMinor: sumOf(of, 'receivable'), payableMinor: sumOf(of, 'payable') });
  const oneCurrency = new Set(read.companies.map((c) => c.baseCurrency)).size <= 1;
  return ok({
    groupId: gctx.groupId,
    asOf,
    companies: read.companies.map((c) => ({ ...c, ...totals(items.filter((i) => i.company === c.company)) })),
    items,
    total: oneCurrency ? { currency: read.companies[0]?.baseCurrency ?? null, ...totals(items) } : null,
    totalsWithheld: oneCurrency ? null : 'mixed_currency',
    pairs: read.pairs,
    notLinked: read.notLinked,
    unclear: read.unclear,
    notTied: read.notTied,
    hidden: read.hidden,
    companiesRead: read.companies.length,
  });
}

/**
 * `ic_diff_report(groupId, asOf?)`: every pair with its difference, judged against `group.ic_tolerance_minor`.
 *
 * The tolerance is an amount in the group's currency: a difference in another one is translated first, at the group's own
 * rate of the day (`group_rate_set`), and without a rate it stays a difference with the hint `missing_fx_rate`, never
 * agreed. `group.ic_tolerance_currency` `document` reads the tolerance in the document's currency instead. A side that
 * never linked the other company cannot be compared: `not_linked`, naming whose link is missing. The whole answer reads
 * `agreed` only when no pair, no missing link and no unclear contact is left and every list read ties to its account;
 * `reasons` says which of them is.
 */
export function icDiffReport(gctx: GroupCtx, input: { asOf?: unknown }): Result {
  const depth = needDepth(gctx, 'intercompany');
  if (depth !== undefined) return depth;
  const asOf = dayOf(gctx, input.asOf);
  if (typeof asOf !== 'string') return asOf;
  const read = positions(gctx, asOf);
  if ('ok' in read) return read;
  const currency = gctx.port.groupById(gctx.groupId)?.currency ?? 'CHF';
  const toleranceMinor = Number(groupSetting(gctx, 'group.ic_tolerance_minor'));
  const toleranceCurrency = String(groupSetting(gctx, 'group.ic_tolerance_currency'));
  const rates = ratesAnswer(gctx.port.rates(gctx.groupId));
  const inGroupCurrency = (from: string, amount: number): number | null => {
    if (from === currency || amount === 0) return amount;
    const scaled = parseRate(groupRateInForce(rates, from, currency, asOf)?.rate);
    return scaled === null ? null : Math.sign(amount) * convertMinor(Math.abs(amount), scaled);
  };
  const pairs = (read.pairs ?? []).map((pair) => {
    const items = read.items.filter(
      (i) =>
        (i.side === 'receivable' && i.company === pair.claimantCompanyId && i.partnerCompanyId === pair.debtorCompanyId) ||
        (i.side === 'payable' && i.company === pair.debtorCompanyId && i.partnerCompanyId === pair.claimantCompanyId),
    );
    const lines = pair.lines.map((line) => {
      const differenceGroupMinor = inGroupCurrency(line.currency, line.differenceMinor);
      const judged = toleranceCurrency === 'document' ? line.differenceMinor : differenceGroupMinor;
      const agreed = line.differenceMinor === 0 || (judged !== null && Math.abs(judged) <= toleranceMinor);
      const status = !pair.linked.claimant || !pair.linked.debtor ? 'not_linked' : agreed ? 'agreed' : 'difference';
      return { ...line, differenceGroupMinor, status, ...(differenceGroupMinor === null ? { hint: 'missing_fx_rate' } : {}) };
    });
    // The items of a currency that agrees are not repeated: the report says where to look.
    const open = new Set(lines.filter((l) => l.status !== 'agreed').map((l) => l.currency));
    return { ...pair, lines, agreed: open.size === 0, items: items.filter((i) => open.has(i.currency)) };
  });
  // Why it is not agreed. Money that stands in an account and in no item could belong to any pair, so it is a reason too.
  const statuses = new Set(pairs.flatMap((p) => p.lines.map((l) => l.status)));
  const reasons = [
    ...(statuses.has('difference') ? ['difference'] : []),
    ...(statuses.has('not_linked') || (read.notLinked ?? []).length > 0 ? ['not_linked'] : []),
    ...((read.unclear ?? []).length > 0 ? ['unclear'] : []),
    ...(read.notTied.length > 0 ? ['not_tied'] : []),
  ];
  return ok({
    groupId: gctx.groupId,
    asOf,
    currency,
    toleranceMinor,
    toleranceCurrency,
    pairs,
    notLinked: read.notLinked,
    unclear: read.unclear,
    notTied: read.notTied,
    agreed: reasons.length === 0,
    reasons,
    hidden: read.hidden,
    companiesRead: read.companies.length,
  });
}
