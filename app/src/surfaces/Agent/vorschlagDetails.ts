/**
 * D167: what a Vorschlag (and a trace row) says about its arguments, in words. The owner's verdict on
 * the old Details ("I just get code") is the law here: NOTHING in this module ever returns JSON, a raw
 * snake_case key or a bare Rappen integer. A value it cannot humanise is left out, never dumped.
 *
 *  - `keyFigure`: the ONE figure the line shows on its face, the most telling one per verb kind.
 *  - `argumentRows`: the label and value pairs the Details disclosure shows, for a drafted payload
 *    and for a trace call's arguments alike.
 *  - `periodLabel`: a VAT or reporting period as words, "2026-Q1 (Jan. bis März)".
 *  - `bankLineOf`: the bank line a bank-line Vorschlag acts on, for the "Zur Bankzeile" link.
 */
import { parsePayoutSales, payoutSalesText } from '../Checklists/PayoutSales';
import { formatDate, formatMoney, type Locale } from '../../i18n';
import { formatMonth } from '../../lib/format';
import { VAT_PERIOD_LABEL } from '../../lib/vatPeriodLabel';
import { LABELLED_FIELDS, type DraftedAction, type TaughtPrice, type VorschlagFigures } from './model';
import { bookDayOf } from '../../lib/bookDay';
import { formatUnitPriceMicro } from '../../lib/decimalInput';
import { ITEM_UNITS } from '../Items/model';
import { deviationWords } from '../Documents/page/tell';
import { proposedDeleteTexts } from '../Backups/model';
import type { BackupFact } from './vorschlagView';

type T = (key: string, params?: Record<string, string | number>) => string;

/** One read-back row: a human label, a formatted value, and the raw value as tooltip where a name replaced it. */
export interface DetailRow {
  key: string;
  label: string;
  value: string;
  /** The raw value a resolved name replaced (an id), shown as the row's tooltip, never as text. */
  title?: string;
  /** Money renders with tabular figures. */
  money?: boolean;
  /** A way to change what the row says (the Freigabe row links to the agent's Berechtigungen). */
  link?: { to: string; label: string };
}

/** The payload keys whose text names the THING a Vorschlag is about (D167 polish 11). */
export const TITLE_KEYS: readonly string[] = ['description', 'text', 'memo', 'purpose'];

/**
 * D167 polish 11: a Vorschlag is titled by the thing it is about ("Büromaterial Papeterie Lindengrund"),
 * the entry's or payment's own text when the payload has one; the verb then moves to the meta line.
 */
export function payloadTitle(payload: Record<string, unknown>): { key: string; text: string } | null {
  for (const key of TITLE_KEYS) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim() !== '') return { key, text: v.trim() };
  }
  return null;
}

/** Keys that are transport plumbing, never a fact about the proposal. */
// N03: a mined rule's stored evidence and the slot guard are the engine's bookkeeping, said in their own rows or not at all.
// US-D00.72: `expected` is what the agent saw before; under the labels of the new values it would read as a second proposal.
// D197 (audit F-11): the agent's reason is quoted on the face, so its key never prints as "Agent reason".
const PLUMBING: ReadonlySet<string> = new Set(['workspaceId', 'idempotencyKey', 'confirmed', 'minedFacts', 'expectSlotStandardId', 'agentReason', 'seen', 'duplicateReasonFor', 'expected', 'lastWayBackSeen', 'fileStays']);

/** The bank-line verbs that carry a "Zur Bankzeile" link (A39). */
const BANK_LINE_VERBS: ReadonlySet<string> = new Set(['book_bank_line', 'ignore_bank_line', 'reopen_bank_line']);

/** The A39 booking targets the Studio names in words (`target.kind`). */
const TARGET_KINDS: ReadonlySet<string> = new Set(['accounts', 'open_item', 'payment_batch', 'existing_entry']);

/** How many rows one array (posting lines, booking legs) contributes before the rest are counted. */
const MAX_LIST_ROWS = 7;

/**
 * An account's internal id ("acc_7be45fed-…"): never a fact a person reads (D167 browser walk: Details
 * printed "Konto acc_7be45fed-…"). One the chart could not name is left out. A CONTACT id the engine
 * could not name deliberately still shows (critic phase0-installable r2: whose IBAN is redirected must
 * stay visible), so only account ids are dropped.
 */
const INTERNAL_ID = /^acc_[0-9a-f]{6,}[0-9a-f-]*$/i;

/** Id to "6500 Verwaltungs- und Bürokosten", as `useAccountNames` reads the chart. */
export type AccountNameMap = ReadonlyMap<string, string>;

const NO_ACCOUNTS: AccountNameMap = new Map();


/**
 * A period label as words: a quarter or half-year names its months ("2026-Q1 (Jan. bis März)"), a
 * month reads "März 2026". Anything else comes back unchanged (it is already what the engine said).
 */
export function periodLabel(t: T, locale: Locale, period: string): string {
  const m = VAT_PERIOD_LABEL.exec(period);
  if (m !== null) {
    const part = m[2] as string;
    if (part === 'Y') return m[1] as string;
    if (part.startsWith('M')) return formatMonth(`${m[1]}-${part.slice(1)}`, locale);
    const [from, to] =
      part === 'H1' ? [1, 6] : part === 'H2' ? [7, 12] : [(Number(part.slice(1)) - 1) * 3 + 1, Number(part.slice(1)) * 3];
    return t('agent.line.period', { period, from: t(`agent.line.month.${from}`), to: t(`agent.line.month.${to}`) });
  }
  if (/^\d{4}-\d{2}$/.test(period)) return formatMonth(period, locale);
  return period;
}

/** A payload key as a label: its `agent.field.*` entry, else the key spaced and capitalised (never snake_case). */
export function fieldLabel(t: T, key: string): string {
  if (LABELLED_FIELDS.has(key)) return t(`agent.field.${key}`);
  const spaced = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isMoneyKey(key: string): boolean {
  return /Minor$/.test(key) || /Rappen$/.test(key);
}

/** A primitive value in words, or null when it is not one this module can say honestly. */
function valueOf(t: T, locale: Locale, key: string, value: unknown, currency: string): { text: string; money: boolean } | null {
  if (typeof value === 'number') {
    if (isMoneyKey(key)) return { text: formatMoney(value, currency), money: true };
    return { text: String(value), money: false };
  }
  if (typeof value === 'boolean') return { text: t(value ? 'agent.line.yes' : 'agent.line.no'), money: false };
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    if (key === 'period' || key === 'periodLabel') return { text: periodLabel(t, locale, value), money: false };
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return { text: formatDate(value), money: false };
    if (key === 'kind' && TARGET_KINDS.has(value)) return { text: t(`agent.line.targetKind.${value}`), money: false };
    // An entry's source in the Journal's own words ("manual" reads "Manuell", as the Quelle column says).
    if (key === 'source') {
      const said = t(`journal.source.${value}`);
      if (said !== `journal.source.${value}`) return { text: said, money: false };
    }
    // What a word about costs without MWST holds for, when nothing names the booking's supplier.
    if (key === 'scope') {
      const said = t(`agent.line.scope.${value}`);
      if (said !== `agent.line.scope.${value}`) return { text: said, money: false };
    }
    // How a filed VAT return showed its reductions, in the words of the setting.
    if (key === 'reductionsLine') {
      const said = t(`vat.return.reductionsWay.${value}`);
      if (said !== `vat.return.reductionsWay.${value}`) return { text: said, money: false };
    }
    if (key === 'fxRevaluation') {
      const said = t(`account.fxRevaluation.${value}`);
      if (said !== `account.fxRevaluation.${value}`) return { text: said, money: false };
    }
    if (INTERNAL_ID.test(value)) return null;
    return { text: value, money: false };
  }
  return null;
}

interface LineLike {
  account?: unknown;
  accountId?: unknown;
  debit?: unknown;
  credit?: unknown;
  amountMinor?: unknown;
  taxCode?: unknown;
}

function listRows(t: T, key: string, list: unknown[], currency: string, accounts: AccountNameMap): DetailRow[] {
  const rows: DetailRow[] = [];
  list.slice(0, MAX_LIST_ROWS).forEach((raw, index) => {
    if (raw === null || typeof raw !== 'object') return;
    // D221 (critic r1, not checked): a payout rule's kept account move { kind, fromAccountId, accountId } reads as one
    // line, "Servicegebühr: 6940 Zahlungsgebühren → 6575 Software-Abos", never left out for having no amount.
    const move = raw as { kind?: unknown; fromAccountId?: unknown; accountId?: unknown };
    if (typeof move.kind === 'string' && typeof move.fromAccountId === 'string' && typeof move.accountId === 'string') {
      const kindKey = `umsatz.kind.${move.kind}`;
      const kindWord = t(kindKey) === kindKey ? move.kind : t(kindKey);
      const from = accounts.get(move.fromAccountId) ?? move.fromAccountId;
      const to = accounts.get(move.accountId) ?? move.accountId;
      rows.push({ key: `${key}-${index}`, label: t('agent.field.payoutMove'), value: `${kindWord}: ${from} → ${to}`, title: `${move.fromAccountId} → ${move.accountId}` });
      return;
    }
    const line = raw as LineLike;
    const account = typeof line.account === 'string' ? line.account : typeof line.accountId === 'string' ? line.accountId : null;
    if (account === null) return;
    // D167 polish 11: each leg is ONE line, "Soll · 6500 Verwaltungs- und Bürokosten · CHF 48.50": the side
    // as its label, the account in words and the money as its value; the id rides only as the tooltip.
    let side: string | null = null;
    let money: number | null = null;
    if (typeof line.debit === 'number' && line.debit > 0) [side, money] = [t('agent.field.soll'), line.debit];
    else if (typeof line.credit === 'number' && line.credit > 0) [side, money] = [t('agent.field.haben'), line.credit];
    else if (typeof line.amountMinor === 'number') [side, money] = [t('agent.field.accountId'), Math.abs(line.amountMinor)];
    if (side === null || money === null) return;
    const name = accounts.get(account) ?? t('agent.field.accountId');
    let value = `${name} · ${formatMoney(money, currency)}`;
    if (typeof line.taxCode === 'string' && line.taxCode.length > 0) value = `${value} · ${line.taxCode}`;
    rows.push({ key: `${key}-${index}`, label: side, value, title: account });
  });
  if (list.length > MAX_LIST_ROWS) {
    rows.push({ key: `${key}-more`, label: '', value: t('agent.line.moreRows', { n: list.length - MAX_LIST_ROWS }) });
  }
  return rows;
}

/**
 * The arguments of a proposal or a call as label and value pairs. Primitives are labelled and
 * formatted; a posting's `lines` and a booking's `target.legs` read as account plus amount; a nested
 * object (a bank booking's `target`) is read one level down; whatever is left that is not a fact a
 * person can read (a deeper structure) is left out rather than printed as code.
 */
export function argumentRows(
  t: T,
  locale: Locale,
  args: Record<string, unknown>,
  names: Record<string, string> = {},
  omit: ReadonlySet<string> = new Set(),
  accounts: AccountNameMap = NO_ACCOUNTS,
): DetailRow[] {
  const currency = typeof args.currency === 'string' && args.currency.length === 3 ? args.currency : 'CHF';
  const rows: DetailRow[] = [];
  const visit = (record: Record<string, unknown>, prefix: string) => {
    for (const [key, value] of Object.entries(record)) {
      if (PLUMBING.has(key) || omit.has(key)) continue;
      // The seal of a year over what waits for its payout: the page's own words, not bare figures.
      const waits = key === 'payoutSalesSeen' ? parsePayoutSales(value) : null;
      if (waits !== null) {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: payoutSalesText(t, waits, currency) });
        continue;
      }
      // A42 §18: from which day a clearing account counts; each account of the list with its day, in one row.
      if (key === 'clearingFrom' && value === 'beginning') {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: t('agent.line.fromBeginning') });
        continue;
      }
      if (key === 'clearingDays' && Array.isArray(value)) {
        const said = (value as { accountId?: unknown; from?: unknown }[]).map((d) => {
          const id = typeof d?.accountId === 'string' ? d.accountId : '';
          return `${accounts.get(id) ?? id}: ${typeof d?.from === 'string' ? formatDate(d.from) : t('agent.line.fromBeginning')}`;
        });
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: said.join(', ') });
        continue;
      }
      // A list of plain words (the currencies a year is closed without) reads as one row.
      if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && /^[A-Z]{3}$/.test(v))) {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: value.join(', ') });
        continue;
      }
      // The lines of a Lieferschein an act takes back: in words, else how many. Never nothing, it is not the whole note.
      if (key === 'dnLineIds' && Array.isArray(value)) {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: names[key] ?? String(value.length) });
        continue;
      }
      if (Array.isArray(value)) {
        rows.push(...listRows(t, `${prefix}${key}`, value, currency, accounts));
        continue;
      }
      if (value !== null && typeof value === 'object') {
        if (prefix === '') visit(value as Record<string, unknown>, `${key}.`);
        continue;
      }
      // An emptied last day is what the person approves, so it is said; a status reads in the lot's or the piece's words.
      if (value === null && key === 'expiryDate') {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: t('agent.line.noDate') });
        continue;
      }
      // So is every other field a change empties: approving it wipes what stands there.
      if (value === null && prefix === 'patch.') {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: t('item.history.empty') });
        continue;
      }
      const tracked = key === 'status' ? (typeof args.lotId === 'string' ? 'lotStatus' : typeof args.serialId === 'string' ? 'serialStatus' : null) : null;
      if (tracked !== null && typeof value === 'string') {
        const word = t(`lotSerial.${tracked}.${value}`);
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: word === `lotSerial.${tracked}.${value}` ? value : word });
        continue;
      }
      const name = names[key];
      if (name !== undefined && name.length > 0) {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: name, title: String(value) });
        continue;
      }
      const account = typeof value === 'string' ? accounts.get(value) : undefined;
      if (account !== undefined) {
        rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: account, title: value as string });
        continue;
      }
      const said = valueOf(t, locale, key, value, currency);
      if (said === null) continue;
      rows.push({ key: `${prefix}${key}`, label: fieldLabel(t, key), value: said.text, money: said.money });
    }
  };
  visit(args, '');
  return rows;
}

/** The money a payload moves when no figure was pinned: a posting's debits, a booking's legs, an amount. */
export function payloadAmount(payload: Record<string, unknown>): number | null {
  const lines = Array.isArray(payload.lines) ? (payload.lines as LineLike[]) : [];
  if (lines.length > 0) {
    const debits = lines.reduce((sum, l) => sum + (typeof l.debit === 'number' ? l.debit : 0), 0);
    return debits > 0 ? debits : null;
  }
  const target = payload.target;
  if (target !== null && typeof target === 'object' && Array.isArray((target as { legs?: unknown }).legs)) {
    const legs = (target as { legs: LineLike[] }).legs;
    const sum = legs.reduce((s, l) => s + (typeof l.amountMinor === 'number' ? l.amountMinor : 0), 0);
    return sum !== 0 ? Math.abs(sum) : null;
  }
  if (typeof payload.amountMinor === 'number') return payload.amountMinor;
  return null;
}

/**
 * The ONE figure on the line's face. The pinned figures lead (D162: they are what the approval is
 * pinned to): the total a document comes to, else its amount, with the counterparty as context; then a
 * period (a VAT filing is about a period); then the money the payload moves. Null when there is none:
 * an absent figure is honest, an invented one is not.
 */
export function keyFigure(t: T, locale: Locale, action: DraftedAction): string | null {
  const f = action.figures ?? null;
  const parts: string[] = [];
  if (f !== null) {
    const currency = f.currency ?? 'CHF';
    const money = f.grossMinor ?? f.amountMinor;
    if (f.counterparty !== null) parts.push(f.counterparty);
    if (money !== null) parts.push(formatMoney(money, currency));
    else if (f.number !== null) parts.push(f.number);
    if (parts.length > 0) return parts.join(' · ');
  }
  const period = action.payload.period;
  if (typeof period === 'string' && period.length > 0) return periodLabel(t, locale, period);
  const amount = payloadAmount(action.payload);
  if (amount !== null) {
    const currency = typeof action.payload.currency === 'string' ? action.payload.currency : 'CHF';
    return formatMoney(amount, currency);
  }
  return null;
}

/** "6500 Verwaltungs- und Bürokosten", else "Konto": an account in words, never its id (item 7). */
function accountWords(t: T, accounts: AccountNameMap, id: unknown): string {
  return typeof id === 'string' ? (accounts.get(id) ?? t('agent.field.accountId')) : t('agent.field.accountId');
}

/**
 * D162 point 1 at the line's face (security review of D167): WHAT YOU APPROVE IS WHAT RUNS, so the
 * pinned essentials of an act that books or moves money are on the line itself, never only behind
 * Details: the accounts in words ("6500 Büromaterial an 1020 Bank", or "3 Konten" past two legs; a
 * bank booking "auf 6570 Informatik"), the counterparty and the recipient the pin names, and the total.
 * The pinned figures (D162) lead; where nothing is pinned the payload is read, its accounts resolved
 * through the chart's names. Null when the act carries none of these: the line then shows `keyFigure`.
 */
/**
 * D197: the accounts an act books, in words, for the row's face: "6500 Büromaterial an 1020 Bank" for a
 * posting of two lines, the one account of a bank booking ("6570 Informatik", or "auf 6570 Informatik" with
 * `onto`), "3 Konten" past that; null when the act names no account.
 */
export function accountsPhrase(t: T, action: DraftedAction, accounts: AccountNameMap = NO_ACCOUNTS, onto = true): string | null {
  const p = action.payload;
  const lines = Array.isArray(p.lines) ? (p.lines as LineLike[]).filter((l) => l !== null && typeof l === 'object') : [];
  const target = p.target !== null && typeof p.target === 'object' ? (p.target as { kind?: unknown; legs?: unknown }) : null;
  const legs = target !== null && Array.isArray(target.legs) ? (target.legs as LineLike[]).filter((l) => l !== null && typeof l === 'object') : [];
  if (lines.length === 2) {
    const debit = lines.find((l) => typeof l.debit === 'number' && l.debit > 0) ?? lines[0];
    const credit = lines.find((l) => l !== debit) ?? lines[1];
    return t('agent.line.essentials.pair', { debit: accountWords(t, accounts, debit?.account ?? debit?.accountId), credit: accountWords(t, accounts, credit?.account ?? credit?.accountId) });
  }
  if (lines.length > 2) return t('agent.line.essentials.many', { count: lines.length });
  if (legs.length === 1) {
    const account = accountWords(t, accounts, legs[0]?.accountId ?? legs[0]?.account);
    return onto ? t('agent.line.essentials.onto', { account }) : account;
  }
  if (legs.length > 1) return t('agent.line.essentials.many', { count: legs.length });
  return null;
}

export function essentials(t: T, locale: Locale, action: DraftedAction, accounts: AccountNameMap = NO_ACCOUNTS): string | null {
  const parts: string[] = [];
  const p = action.payload;
  const phrase = accountsPhrase(t, action, accounts);
  if (phrase !== null) parts.push(phrase);
  const f = action.figures ?? null;
  if (f !== null && f.counterparty !== null) parts.push(f.counterparty);
  if (f !== null && f.recipient !== null) parts.push(t('agent.line.essentials.recipient', { recipient: f.recipient }));
  // The total leads (D167 follow-up): the meta line cuts from the end, and the money is the one figure a
  // person must see before Genehmigen.
  const pinned = f !== null ? (f.grossMinor ?? f.amountMinor) : null;
  if (pinned !== null && f !== null) parts.unshift(formatMoney(pinned, f.currency ?? 'CHF'));
  else {
    const amount = payloadAmount(p);
    if (amount !== null) parts.unshift(formatMoney(amount, typeof p.currency === 'string' ? p.currency : 'CHF'));
  }
  void locale;
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** The bank line a bank-line Vorschlag acts on, or null for any other verb. */
export function bankLineOf(action: DraftedAction): string | null {
  if (!BANK_LINE_VERBS.has(action.actionTool)) return null;
  const id = action.payload.bankTxnId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** D207: the Buchungsregel "Freigeben und künftig automatisch" saves, built from the APPROVED legs. */
export interface RuleRecipe {
  legs: { accountId: string; taxCode: string | null; amount: { kind: 'rest' } }[];
  viaAccountId: string | null;
}

/**
 * D207 (critic F1): the rule a bank booking Vorschlag stands for, read off the Vorschlag the person approves,
 * never off a booking re-read later. Only a booking of the WHOLE line to ONE account (with its own MWST code, or
 * none) is automated faithfully: the rule books every later line to that account and code. A split would make a
 * rule that asks an amount every time (or guesses a proportion), so it gets no third icon: Freigeben only. Any
 * other target (an open item, a rule already, a match) carries none either.
 */
export function ruleRecipeOf(action: Pick<DraftedAction, 'actionTool' | 'payload'>): RuleRecipe | null {
  if (action.actionTool !== 'book_bank_line' || typeof action.payload.bankTxnId !== 'string') return null;
  const target = action.payload.target;
  if (target === null || typeof target !== 'object') return null;
  const t = target as { kind?: unknown; legs?: unknown; viaAccountId?: unknown };
  if (t.kind !== 'accounts' || !Array.isArray(t.legs) || t.legs.length !== 1) return null;
  const leg = t.legs[0] as LineLike | null;
  if (leg === null || typeof leg !== 'object') return null;
  const accountId = typeof leg.accountId === 'string' ? leg.accountId : typeof leg.account === 'string' ? leg.account : null;
  if (accountId === null || accountId === '') return null;
  const taxCode = typeof leg.taxCode === 'string' && leg.taxCode !== '' ? leg.taxCode : null;
  const viaAccountId = typeof t.viaAccountId === 'string' && t.viaAccountId !== '' ? t.viaAccountId : null;
  return { legs: [{ accountId, taxCode, amount: { kind: 'rest' } }], viaAccountId };
}

/** Does this Vorschlag carry the third icon (`ruleRecipeOf` answers a rule)? */
export function automatable(action: Pick<DraftedAction, 'actionTool' | 'payload'>): boolean {
  return ruleRecipeOf(action) !== null;
}

/** D207: one proposed booking leg in words: "6570 Informatik 27.92 (VB81)". */
export interface BookingLeg {
  account: string;
  amount: string | null;
  taxCode: string | null;
}

/** The legs a bank booking Vorschlag proposes, in words; empty when it books to no accounts. */
export function bookingLegs(t: T, action: Pick<DraftedAction, 'payload'>, accounts: AccountNameMap = NO_ACCOUNTS, currency = 'CHF'): BookingLeg[] {
  const target = action.payload.target;
  if (target === null || typeof target !== 'object') return [];
  const legs = (target as { legs?: unknown }).legs;
  if (!Array.isArray(legs)) return [];
  return (legs as LineLike[])
    .filter((l) => l !== null && typeof l === 'object')
    .map((l) => ({
      account: accountWords(t, accounts, l.accountId ?? l.account),
      amount: typeof l.amountMinor === 'number' ? formatMoney(Math.abs(l.amountMinor), currency) : null,
      taxCode: typeof l.taxCode === 'string' && l.taxCode !== '' ? l.taxCode : null,
    }));
}

/** The pinned figures (D162) as read-back rows, only the ones the engine could derive. */
export function figureRows(t: T, f: VorschlagFigures, locale: Locale): DetailRow[] {
  const currency = f.currency ?? 'CHF';
  const rows: DetailRow[] = [];
  if (f.amountMinor !== null) {
    rows.push({ key: '__amount', label: f.amountBasis === 'net' ? t('agent.card.figure.net') : t('agent.field.amount'), value: formatMoney(f.amountMinor, currency), money: true });
  }
  (f.amountParts ?? []).forEach((p, i) =>
    rows.push({ key: `__part${i}`, label: p.booked ? t('agent.card.figure.ofWhich') : t('agent.card.figure.onlyNamed'), value: `${formatMoney(p.amountRappen, currency)}: ${p.text[locale]}` }));
  if (f.taxMinor !== null && f.grossMinor !== null) {
    rows.push({ key: '__vat', label: t('agent.card.figure.vat'), value: formatMoney(f.taxMinor, currency), money: true });
    rows.push({ key: '__gross', label: t('agent.card.figure.gross'), value: formatMoney(f.grossMinor, currency), money: true });
  }
  if (f.number !== null || f.numberPending) rows.push({ key: '__number', label: t('agent.card.figure.number'), value: f.number ?? t('agent.card.figure.draft') });
  if (f.counterparty !== null) rows.push({ key: '__counterparty', label: t('agent.card.figure.counterparty'), value: f.counterparty });
  if (f.recipient !== null) rows.push({ key: '__recipient', label: t('agent.card.figure.recipient'), value: f.recipient });
  if (f.lineCount !== null) rows.push({ key: '__lines', label: t('agent.card.figure.lines'), value: String(f.lineCount) });
  (f.departures ?? []).forEach((d, i) => rows.push({ key: `__departs${i}`, label: t(d.agreedOn === 'quote' ? 'beleg.issued.quote' : 'beleg.issued.agreed'), value: deviationWords(t, d) }));
  return rows;
}

/** D02 7e (C-8): each price the act states or teaches, in one sentence with its unit, its item and whose word it is. */
function taughtPriceRows(t: T, prices: readonly TaughtPrice[]): DetailRow[] {
  return prices.map((p, i) => {
    const name = (ITEM_UNITS as readonly string[]).includes(p.unit ?? '') ? t(`item.unit.${p.unit}`) : (p.unit ?? '');
    const unit = name === '' ? '' : p.factor > 1 ? t('agent.card.figure.pack', { unit: name, factor: p.factor }) : name;
    const per = [p.priceUnit > 1 ? String(p.priceUnit) : '', unit].filter((v) => v !== '').join(' ');
    const amount = `${p.currency} ${formatUnitPriceMicro(p.unitPriceMicro)}`;
    const date = p.on === null ? '' : formatDate(p.on);
    const who = p.who ?? t('agent.card.figure.saidByPerson');
    const source = p.by === 'paper' ? t('agent.card.figure.paperOf', { ref: p.ref ?? '', date }) : date === '' ? who : t('agent.card.figure.saidOn', { who, date });
    const words = { price: per === '' ? amount : t('agent.card.figure.pricePer', { price: amount, unit: per }), supplier: p.supplier ?? '–', item: p.item ?? '–', source };
    return p.kind === 'taught'
      ? { key: `__taught${i}`, label: t('agent.card.figure.taughtPrice'), value: t('agent.card.figure.taughtPriceIs', words) }
      : { key: `__stated${i}`, label: t('agent.card.figure.statedPrice'), value: t('agent.card.figure.statedPriceIs', words) };
  });
}

/** US-D00.14a: the payload with the lines the item completes read as they would be booked, never as empty lines. */
function withFilledLines(action: Pick<DraftedAction, 'payload' | 'filledLines'>): Record<string, unknown> {
  const { payload, filledLines } = action;
  if (filledLines === undefined || !Array.isArray(payload.lines)) return payload;
  const lines = payload.lines.map((line: unknown, i) => {
    const filled = filledLines.find((f) => f.position === i + 1);
    return filled === undefined ? line : { ...(line as object), accountId: filled.accountId, taxCode: filled.taxCode, amountMinor: filled.amountMinor };
  });
  return { ...payload, lines };
}

/** The Freigabe level as `get_agent_dial` read it, for the read-back's last row. */
export interface ReadbackLevel {
  effective: 'ask' | 'auto';
  strongDefault: boolean;
}

/**
 * The read-back of a Vorschlag (D167 Details, D197 the detail pane): the pinned figures, the payload in
 * words, who proposed it when, and the Freigabe level READ from the dial. Never JSON, never the verb in
 * code, never the title's own text again.
 */
export function readbackRows(
  t: T,
  locale: Locale,
  action: DraftedAction,
  opts: { accountNames?: AccountNameMap; level?: ReadbackLevel | null; extra?: DetailRow[]; omit?: readonly string[] } = {},
): DetailRow[] {
  const figures = action.figures ?? null;
  const rows: DetailRow[] = [...(opts.extra ?? [])];
  const omit = new Set<string>(opts.omit ?? []);
  if (bankLineOf(action) !== null) omit.add('bankTxnId'); // the link names the line; its id is no fact for a person
  const thing = payloadTitle(action.payload);
  if (thing !== null) omit.add(thing.key);
  omit.add('source');
  if (action.actionTool === 'delete_backup' && !omit.has('backupId')) {
    // The title names the backup; what goes with it is what the person decides on. Its id is no fact for a person.
    omit.add('backupId');
    const backup = (action as { backup?: BackupFact }).backup;
    if (backup !== undefined) rows.push({ key: '__backup', label: t(`data.kind.${backup.kind}`), value: proposedDeleteTexts(t, backup, action.payload).join(' ') });
  }
  const hasLegs = Array.isArray(action.payload.lines) || (action.payload.target !== null && typeof action.payload.target === 'object' && Array.isArray((action.payload.target as { legs?: unknown }).legs));
  if (figures !== null) {
    rows.push(...figureRows(t, figures, locale));
  } else {
    const lead = hasLegs ? null : payloadAmount(action.payload);
    if (lead !== null) {
      const currency = typeof action.payload.currency === 'string' ? action.payload.currency : 'CHF';
      rows.push({ key: '__lead', label: t('agent.field.amount'), value: formatMoney(lead, currency), money: true });
      omit.add('amountMinor');
    }
  }
  rows.push(...taughtPriceRows(t, action.taughtPrices ?? []));
  rows.push(...(action.otherPlaces ?? []).map((p, i) => ({ key: `__place${i}`, label: t('agent.card.figure.otherPlace'), value: t('agent.card.figure.otherPlaceIs', { item: p.item ?? String(p.position), place: p.goesTo ?? t('agent.card.figure.noPlace'), agreed: p.agreed ?? '–' }) })));
  rows.push(...argumentRows(t, locale, withFilledLines(action), action.payloadLabels ?? {}, omit, opts.accountNames ?? NO_ACCOUNTS));
  const date = action.createdAt.length >= 10 ? formatDate(bookDayOf(action.createdAt)) : action.createdAt;
  rows.push({ key: '__proposed', label: t('agent.line.proposed'), value: t('agent.line.proposedValue', { date, actor: t('agent.line.agentActor') }) });
  const level = opts.level ?? null;
  if (level !== null) {
    const word = level.effective === 'auto' ? t('agent.line.levelAuto') : level.strongDefault ? t('agent.line.levelAskAlways') : t('agent.line.levelAsk');
    rows.push({ key: '__level', label: t('agent.line.level'), value: word, link: { to: '/agent?tab=berechtigungen', label: t('agent.line.levelLink') } });
  }
  return rows;
}
