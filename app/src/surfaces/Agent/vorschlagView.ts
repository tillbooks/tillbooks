/**
 * D197: what ONE Vorschlag says on its row, read once and shared by the Vorschläge list and the Pendenzen
 * row, so the same proposal reads the same on both screens. Pure: no React, no fetching.
 *
 * `parseVorschlaege` reads `list_drafted_actions` (the existing `parseDrafted`) plus the facts the engine
 * adds at read time for this screen (`src/api/vorschlag-facts.ts`): the bank line's signed amount, date and
 * counterparty, a supplier IBAN change's old and new IBAN, a settings change's name, the batch reach, and
 * the evidence certainty the engine always sent and the Studio used to drop (audit F-10).
 *
 * `rowFacts` turns one into the row's cells: subject, kind in words, date, signed amount, certainty, Beleg.
 * Nothing is guessed: an absent fact is an empty cell.
 */
import { changeWords, newFieldWords, type FieldState } from '../Customization/fieldHistory';
import { historyFieldLabel, historyValueWords, type HistoryValue } from '../Items/itemHistoryWords';
import { formatDate, formatMoney, type Locale } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { VAT_PERIOD_LABEL } from '../../lib/vatPeriodLabel';
import { formatInstant } from '../../lib/instant';
import { entryHref, itemHref } from '../../lib/addresses';
import { LABELLED_VERBS, parseDrafted, type DraftedAction } from './model';
import { accountsPhrase, payloadAmount, payloadTitle, periodLabel, type AccountNameMap } from './vorschlagDetails';

type T = (key: string, params?: Record<string, string | number>) => string;

export type Certainty = 'sure' | 'learned' | 'check' | 'open';
export type VorschlagStatusKey = 'pending' | 'executed' | 'rejected' | 'stale';

export interface LineFacts {
  date: string | null;
  counterparty: string | null;
  text: string | null;
  amountMinor: number;
  currency: string;
}

export interface BankDetail {
  contactName: string | null;
  oldIban: string | null;
  newIban: string | null;
  /** The seat may not read master data: the supplier and the current IBAN are withheld, never "none". */
  withheld: boolean;
}

export interface SettingChange {
  key: string;
  label: { en: string; 'de-CH': string } | null;
  value: unknown;
  current?: unknown;
  /** The proposed value in words, from the engine's named values; absent when the setting names none. */
  valueLabel?: { en: string; 'de-CH': string };
  /** The value in force now in words, the same way. */
  currentLabel?: { en: string; 'de-CH': string };
}

/** D00 US-D00.25: a proposed put-back of one item field: whose, which, the value now and the value to come. */
export interface ItemRestore {
  itemName: string;
  field: string;
  current: HistoryValue;
  value: HistoryValue;
  currentLabel?: string;
  valueLabel?: string;
  currency?: string;
  unit?: string;
  alsoChanged: string[];
}

export interface TrackedStatus {
  kind: 'lot' | 'serial';
  current: string;
  value: string;
}

/** G00: the own field a proposal makes, changes or brings back: as it is (null: not there yet) and as it would be. */
export interface OwnFieldChange {
  entityKind: string;
  before: FieldState | null;
  after: FieldState | null;
  /** A new field the engine would refuse as things stand (both null): what was proposed, so the card still names it. */
  proposed?: FieldState;
}

/** A backup the agent proposes to delete: which one, and what goes with it. */
export interface BackupFact {
  kind: string;
  createdAt: string;
  status: string;
  restorable: boolean;
  lastWayBack: boolean;
}

/** A listed Vorschlag with the facts this screen reads (all optional: an older engine sends none). */
export interface VorschlagItem extends DraftedAction {
  lineFacts?: LineFacts | null;
  bankDetail?: BankDetail;
  setting?: SettingChange;
  itemRestore?: ItemRestore;
  /** A lot's or a serial number's status now and to come. */
  trackedStatus?: TrackedStatus;
  fieldChange?: OwnFieldChange;
  backup?: BackupFact;
  batchable: boolean;
  /** The engine's evidence certainty on a pending `book_bank_line` row, else null. */
  certainty: Certainty | null;
  /** The engine's evidence reasons (`agrees`, `differs_from_engine`, ...), for the detail's evidence lines. */
  evidenceReasons: string[];
  resolvedAt: string | null;
  resolvedBy: string | null;
  closureKind: string | null;
  /** D196: the decision the agent took under the owner's grant (from the row's history), else null. */
  decidedUnderGrant?: DecidedUnderGrant | null;
  /** D209: the owner's words the agent approved this Vorschlag on (from the row's history), else null. */
  decidedOnOwnerWord?: DecidedOnOwnerWord | null;
  /**
   * D216 W8: what approving this bank-line Vorschlag without an edit posts as its booking text (\`bank.booking_text\`),
   * from an engine that knows it; null (or absent) when the engine's default stands. The agent's own text stays in
   * \`payload\` as its proposal.
   */
  postsText?: string | null;
  bookingTextMode?: string;
  /** D261: on a batchable row, the engine's answer whether approving it mints a journal entry (a paid run does not). */
  posts?: boolean;
}

/** D209: the owner's words, verbatim, when they were said, and who switched the setting on. */
export interface DecidedOnOwnerWord {
  quote: string;
  saidAt: string;
  grantedBy: string;
}

/** D209: the row history's `decided_on_owner_word` entry, or null (an absent or malformed history is none). */
export function decidedOnOwnerWordOf(history: unknown): DecidedOnOwnerWord | null {
  if (!Array.isArray(history)) return null;
  for (const raw of history) {
    const e = record(raw);
    if (e.event !== 'decided_on_owner_word') continue;
    if (typeof e.quote !== 'string' || typeof e.saidAt !== 'string' || typeof e.grantedBy !== 'string') continue;
    return { quote: e.quote, saidAt: e.saidAt, grantedBy: e.grantedBy };
  }
  return null;
}

/** D209: who decided a Vorschlag, as the "Entschieden" facet groups it; null while it is open. */
export function decidedByOf(item: Pick<VorschlagItem, 'resolvedAt' | 'decidedUnderGrant' | 'decidedOnOwnerWord'>): 'person' | 'agent' | 'ownerWord' | null {
  if (item.resolvedAt === null) return null;
  if (item.decidedOnOwnerWord) return 'ownerWord';
  if (item.decidedUnderGrant) return 'agent';
  return 'person';
}

/** D196: one decision the agent took under the owner's grant, and the grant it rode. */
export interface DecidedUnderGrant {
  decision: 'approved' | 'rejected';
  grantedBy: string;
  grantedAt: string;
}

/** D196: the row history's `decided_under_grant` entry, or null (an absent or malformed history is none). */
export function decidedUnderGrantOf(history: unknown): DecidedUnderGrant | null {
  if (!Array.isArray(history)) return null;
  for (const raw of history) {
    const e = record(raw);
    if (e.event !== 'decided_under_grant') continue;
    if ((e.decision !== 'approved' && e.decision !== 'rejected') || typeof e.grantedBy !== 'string' || typeof e.grantedAt !== 'string') continue;
    return { decision: e.decision, grantedBy: e.grantedBy, grantedAt: e.grantedAt };
  }
  return null;
}

/**
 * Who decided (or granted), in words, never the raw actor id (D197, DESIGN.md "humanize machine labels"): the
 * Studio seat, the agent, TILL itself, or a person. A served member's id is not a name, so it reads as a person.
 */
export function actorWords(t: T, actor: string | null): string {
  if (actor === 'studio') return t('agent.vq.who.studio');
  if (actor === 'agent') return t('agent.vq.who.agent');
  if (actor === 'system') return t('agent.vq.who.system');
  return t('agent.vq.who.person');
}

export interface VorschlaegeAnswer {
  items: VorschlagItem[];
  /** The setting `attention.approval_batch_mode`, as the engine reads it (default `tick`). */
  batchMode: 'tick' | 'single' | 'all_with_confirm';
}

/** The supplier IBAN change: never batchable, always confirmed (the fresh-eyes judge, D197). */
export const IBAN_CHANGE_VERB = 'set_creditor_bank_profile';

const CERTAINTIES: ReadonlySet<string> = new Set(['sure', 'learned', 'check', 'open']);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

function parseLineFacts(raw: unknown): LineFacts | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const f = record(raw);
  if (typeof f.amountMinor !== 'number' || !Number.isFinite(f.amountMinor) || typeof f.currency !== 'string') return null;
  return { date: str(f.date), counterparty: str(f.counterparty), text: str(f.text), amountMinor: f.amountMinor, currency: f.currency };
}

function parseBankDetail(raw: unknown): BankDetail | undefined {
  if (raw === undefined || raw === null) return undefined;
  const f = record(raw);
  return { contactName: str(f.contactName), oldIban: str(f.oldIban), newIban: str(f.newIban), withheld: f.withheld === true };
}

function parseSetting(raw: unknown): SettingChange | undefined {
  const f = record(raw);
  if (typeof f.key !== 'string') return undefined;
  const label = record(f.label);
  return {
    key: f.key,
    label: typeof label.en === 'string' && typeof label['de-CH'] === 'string' ? { en: label.en, 'de-CH': label['de-CH'] } : null,
    value: f.value,
    ...('current' in f ? { current: f.current } : {}),
    ...(localised(f.valueLabel) !== undefined ? { valueLabel: localised(f.valueLabel)! } : {}),
    ...(localised(f.currentLabel) !== undefined ? { currentLabel: localised(f.currentLabel)! } : {}),
  };
}

function parseItemRestore(raw: unknown): ItemRestore | undefined {
  const f = record(raw);
  if (typeof f.itemName !== 'string' || typeof f.field !== 'string') return undefined;
  return {
    itemName: f.itemName,
    field: f.field,
    current: (f.current as HistoryValue | undefined) ?? null,
    value: (f.value as HistoryValue | undefined) ?? null,
    ...(typeof f.currentLabel === 'string' ? { currentLabel: f.currentLabel } : {}),
    ...(typeof f.valueLabel === 'string' ? { valueLabel: f.valueLabel } : {}),
    ...(typeof f.currency === 'string' ? { currency: f.currency } : {}),
    ...(typeof f.unit === 'string' ? { unit: f.unit } : {}),
    alsoChanged: Array.isArray(f.alsoChanged) ? f.alsoChanged.filter((x): x is string => typeof x === 'string') : [],
  };
}

/** The value now or the value to come in words: the name behind an id, else the item page's own words. */
export function itemRestoreWords(t: T, r: ItemRestore, which: 'current' | 'value'): string {
  return (which === 'current' ? r.currentLabel : r.valueLabel) ?? historyValueWords(t, r.field, r[which], r);
}

function parseTrackedStatus(raw: unknown): TrackedStatus | undefined {
  const f = record(raw);
  if ((f.kind !== 'lot' && f.kind !== 'serial') || typeof f.current !== 'string' || typeof f.value !== 'string') return undefined;
  return { kind: f.kind, current: f.current, value: f.value };
}

export function parseBackup(raw: unknown): BackupFact | undefined {
  const f = record(raw);
  if (typeof f.kind !== 'string' || typeof f.createdAt !== 'string' || typeof f.status !== 'string') return undefined;
  return { kind: f.kind, createdAt: f.createdAt, status: f.status, restorable: f.restorable === true, lastWayBack: f.lastWayBack === true };
}

/** The status of a lot or a serial number in the words of its own page. */
export function trackedStatusWords(t: T, kind: TrackedStatus['kind'], status: string): string {
  const key = `lotSerial.${kind}Status.${status}`;
  const word = t(key);
  return word === key ? status : word;
}

function parseFieldChange(raw: unknown, payload: unknown): OwnFieldChange | undefined {
  const f = record(raw);
  if (typeof f.entityKind !== 'string') return undefined;
  const state = (v: unknown): FieldState | null => (v === null || v === undefined ? null : (record(v) as FieldState));
  const [before, after] = [state(f.before), state(f.after)];
  if (before !== null || after !== null) return { entityKind: f.entityKind, before, after };
  return { entityKind: f.entityKind, before, after, proposed: { labelI18n: record(record(payload).labelI18n) } as FieldState };
}

/** What the field is called now, or would be when it is new. */
export function ownFieldName(locale: Locale, change: OwnFieldChange): string | null {
  const names = (change.before ?? change.after ?? change.proposed)?.labelI18n ?? {};
  return str(names[locale]) ?? str(names['de-CH']) ?? str(names['en']);
}

/** What the proposal does to the field, in the words of its own page; null when the engine would refuse it as things stand. */
export function ownFieldWords(t: T, change: OwnFieldChange): string | null {
  if (change.after === null) return null;
  const said = change.before === null ? newFieldWords(change.after, t) : changeWords(change.before, change.after, t);
  return said.length > 0 ? said.join(', ') : null;
}

function localised(raw: unknown): { en: string; 'de-CH': string } | undefined {
  const r = record(raw);
  return typeof r.en === 'string' && typeof r['de-CH'] === 'string' ? { en: r.en, 'de-CH': r['de-CH'] } : undefined;
}

/**
 * A setting's proposed (or current) value in words: the engine's named value first, so a setup answer reads
 * Nein and never a quoted enum; else the generic words of `settingValueWords`.
 */
export function settingChangeWords(t: T, locale: Locale, setting: SettingChange, which: 'value' | 'current'): string {
  const named = which === 'value' ? setting.valueLabel : setting.currentLabel;
  if (named !== undefined) return named[locale === 'en' ? 'en' : 'de-CH'];
  return settingValueWords(t, which === 'value' ? setting.value : setting.current);
}

/** One listed Vorschlag's extra facts, from the raw row. */
export function itemOf(action: DraftedAction, raw: unknown): VorschlagItem {
  const r = record(raw);
  const evidence = record(r.evidence);
  const certainty = typeof evidence.certainty === 'string' && CERTAINTIES.has(evidence.certainty) ? (evidence.certainty as Certainty) : null;
  const lineFacts = parseLineFacts(r.lineFacts);
  const bankDetail = parseBankDetail(r.bankDetail);
  const setting = parseSetting(r.setting);
  const itemRestore = parseItemRestore(r.itemRestore);
  const trackedStatus = parseTrackedStatus(r.trackedStatus);
  const fieldChange = parseFieldChange(r.fieldChange, r.payload);
  const backup = parseBackup(r.backup);
  return {
    ...action,
    ...(lineFacts !== undefined ? { lineFacts } : {}),
    ...(bankDetail !== undefined ? { bankDetail } : {}),
    ...(setting !== undefined ? { setting } : {}),
    ...(itemRestore !== undefined ? { itemRestore } : {}),
    ...(trackedStatus !== undefined ? { trackedStatus } : {}),
    ...(fieldChange !== undefined ? { fieldChange } : {}),
    ...(backup !== undefined ? { backup } : {}),
    // Never a supplier IBAN change, whatever a row says (the judge): it is confirmed one by one.
    batchable: r.batchable === true && action.actionTool !== IBAN_CHANGE_VERB,
    certainty,
    evidenceReasons: Array.isArray(evidence.reasons) ? evidence.reasons.filter((x): x is string => typeof x === 'string') : [],
    resolvedAt: str(r.resolvedAt),
    resolvedBy: str(r.resolvedBy),
    closureKind: str(r.closureKind),
    decidedUnderGrant: decidedUnderGrantOf(r.history),
    decidedOnOwnerWord: decidedOnOwnerWordOf(r.history),
    ...(typeof r.postsText === 'string' || r.postsText === null ? { postsText: r.postsText as string | null } : {}),
    ...(typeof r.bookingTextMode === 'string' ? { bookingTextMode: r.bookingTextMode } : {}),
    ...(typeof r.posts === 'boolean' ? { posts: r.posts } : {}),
  };
}

/** The whole answer: every row with its facts, and the batch setting. */
export function parseVorschlaege(body: unknown): VorschlaegeAnswer {
  const list = record(body).actions;
  const raws = Array.isArray(list) ? list : [];
  const parsed = parseDrafted(body);
  const mode = record(body).approvalBatchMode;
  return {
    items: parsed.map((a, i) => itemOf(a, raws[i])),
    batchMode: mode === 'single' || mode === 'all_with_confirm' ? mode : 'tick',
  };
}

/** A verb in words: its catalogue label, else the name spaced (never snake_case). */
export function verbWords(t: T, verb: string): string {
  return LABELLED_VERBS.has(verb) ? t(`agent.verb.${verb}`) : verb.replace(/_/g, ' ');
}

/** The act of one Vorschlag in words. The two answers about a payout are opposites, so the words say which one is proposed. */
export function actWords(t: T, item: Pick<VorschlagItem, 'actionTool' | 'payload'>): string {
  if (item.actionTool === 'answer_bank_line_payout') return t(item.payload.answer === 'ask' ? 'agent.vq.payoutAsk' : 'agent.vq.payoutNone');
  return verbWords(t, item.actionTool);
}

/** The enum values of the settings the agent proposes most, said in words (`agent.vq.settingValue.*`). */
const SETTING_VALUE_WORDS: ReadonlySet<string> = new Set([
  'suggest', 'book', 'bulk', 'off', 'on', 'tick', 'single', 'all_with_confirm', 'engine', 'refuse', 'warn', 'reverse', 'keep', 'guthaben', 'anzahlung', 'ask', 'auto',
]);

/**
 * A setting value in words: yes/no for a switch, a known enum value in words, a number as written; an enum
 * value the Studio has no words for is quoted, so it reads as a value and never as prose.
 */
export function settingValueWords(t: T, value: unknown): string {
  if (typeof value === 'boolean') return t(value ? 'agent.line.yes' : 'agent.line.no');
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (SETTING_VALUE_WORDS.has(value)) return t(`agent.vq.settingValue.${value}`);
    return t('agent.vq.quoted', { text: value.replace(/_/g, ' ') });
  }
  return String(value);
}

/** Straight quotes in a label become the locale's typographic ones: 'x' reads «x» (de-CH), “x” (en). */
export function typographicQuotes(locale: Locale, text: string): string {
  const [open, close] = locale === 'en' ? ['\u201c', '\u201d'] : ['\u00ab', '\u00bb'];
  return text.replace(/'([^']+)'/g, `${open}$1${close}`).replace(/"([^"]+)"/g, `${open}$1${close}`);
}

/** The last day of a period ("2026-Q1" -> "2026-03-31", "2026-H2" -> "2026-12-31", "2026-03" -> "2026-03-31"). */
export function periodEnd(period: string): string | null {
  const q = VAT_PERIOD_LABEL.exec(period);
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  let year: number;
  let month: number;
  if (q !== null) {
    year = Number(q[1]);
    const part = q[2] as string;
    month = part === 'H1' ? 6 : part === 'H2' || part === 'Y' ? 12 : Number(part.slice(1)) * (part.startsWith('M') ? 1 : 3);
  } else if (m !== null) {
    year = Number(m[1]);
    month = Number(m[2]);
  } else if (/^\d{4}$/.test(period)) {
    year = Number(period);
    month = 12;
  } else return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

const DATE_KEYS: readonly string[] = ['date', 'billDate', 'invoiceDate', 'documentDate', 'bookingDate', 'valueDate', 'issueDate'];

/**
 * The record's business date (D197 judge, point 10): the bank date of a bank line, the document date of a
 * posting or a bill, the end of a filed period. Null when the act has none (a setting, a contact, an IBAN):
 * the row then shows the proposal date, dim.
 */
export function businessDate(item: Pick<VorschlagItem, 'lineFacts' | 'payload'>): string | null {
  const line = item.lineFacts ?? null;
  if (line !== null && line.date !== null) return line.date;
  for (const key of DATE_KEYS) {
    const v = item.payload[key];
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  }
  const period = item.payload.period;
  if (typeof period === 'string') return periodEnd(period);
  return null;
}

/**
 * Where the record a Vorschlag acts on lives, for the "Zum Datensatz" way on of a changed one: the bank line,
 * the supplier's bills, the entry. Null when the record has no route.
 */
export function recordRouteOf(item: Pick<VorschlagItem, 'payload' | 'actionTool'>): string | null {
  const p = item.payload;
  // Its entryId is an entry of the item history, never one of the journal.
  if (item.actionTool === 'item_history_restore') return typeof p.itemId === 'string' ? itemHref(p.itemId) : null;
  if (item.actionTool === 'define_field' || item.actionTool === 'update_field' || item.actionTool === 'restore_field') return '/customization';
  if (typeof p.lotId === 'string' || typeof p.serialId === 'string') return '/lot-serial-tracking';
  if (typeof p.bankTxnId === 'string' && p.bankTxnId !== '') return `/bank?line=${encodeURIComponent(p.bankTxnId)}`;
  if (typeof p.entryId === 'string' && p.entryId !== '') return entryHref(p.entryId);
  if (typeof p.vendorId === 'string' && p.vendorId !== '') return `/bills?vendor=${encodeURIComponent(p.vendorId)}`;
  return null;
}

/** The cells of one row. */
export interface RowFacts {
  /** The counterparty, the drafted thing's own text, the supplier, the setting: what it is about. */
  subject: string;
  /** What the agent wants to do, in words ("Bankzeile buchen"). */
  kind: string;
  /** `dd.mm.yyyy`, or null: the record's business date, else the proposal date. */
  date: string | null;
  /** The date is the proposal's (the record has no business date): it reads dim. */
  dateIsProposal?: boolean;
  /** Signed where the engine knows the direction (a bank line); null when the act moves no money. */
  amountMinor: number | null;
  currency: string;
  certainty: Certainty | null;
  hasBeleg: boolean;
  /** Money in or out, from a bank line's sign; null when unknown. */
  direction: 'in' | 'out' | null;
  /** The record changed since the proposal: approving would run nothing. */
  stale: boolean;
  /** A supplier IBAN change: its kind (old and new IBAN) stays on the face at every width (the judge). */
  ibanChange?: boolean;
}

/** The subject of a row, never the bare verb when anything better is known (audit F-03). */
export function subjectOf(t: T, locale: Locale, item: VorschlagItem): string {
  const line = item.lineFacts ?? null;
  if (line !== null && line.counterparty !== null) return line.counterparty;
  const thing = payloadTitle(item.payload);
  if (thing !== null) return thing.text;
  if (line !== null && line.text !== null) return line.text;
  if (item.bankDetail !== undefined) return item.bankDetail.contactName ?? item.payloadLabels?.vendorId ?? t('agent.vq.ibanUnknownSupplier');
  if (item.itemRestore !== undefined) return item.itemRestore.itemName;
  const ownField = item.fieldChange === undefined ? null : ownFieldName(locale, item.fieldChange);
  if (ownField !== null) return ownField;
  if (item.backup !== undefined) return `${t(`data.kind.${item.backup.kind}`)} ${formatInstant(item.backup.createdAt)}`;
  if (item.setting !== undefined) {
    const label = typographicQuotes(locale, item.setting.label?.[locale === 'en' ? 'en' : 'de-CH'] ?? item.setting.key);
    const value = settingChangeWords(t, locale, item.setting, 'value');
    // A question label already ends its sentence: "Hast du Mitarbeitende? Nein", never "?:".
    if (/[?]\s*$/.test(label)) return `${label.trimEnd()} ${value}`;
    return t('agent.vq.settingSubject', { setting: label, value });
  }
  const f = item.figures ?? null;
  if (f !== null && f.counterparty !== null) return f.counterparty;
  // What the act is about, as the engine named it: a supplier's bill, a customer's payment, a lot or a piece of an item.
  const labels = item.payloadLabels ?? {};
  for (const key of ['vendorId', 'contactId', 'customerId', 'debtorId', 'lotId', 'serialId']) {
    const name = labels[key];
    if (typeof name === 'string' && name !== '') return name;
  }
  // A filing or a report is about a period: "2026-Q1 (Jan. bis März)", the act in words beside it.
  if (typeof item.payload.period === 'string' && item.payload.period !== '') return periodLabel(t, locale, item.payload.period);
  return actWords(t, item);
}

/**
 * What the row says beside its subject (D162 point 1: what you approve is on the face, never only behind
 * Details): the accounts an act books, the counterparty and the recipient the pin names (each once: not the
 * subject again), a supplier IBAN change's old and new IBAN (the judge); else the act in words.
 */
export function kindOf(t: T, item: VorschlagItem, accounts?: AccountNameMap, subject?: string): string {
  if (item.bankDetail !== undefined) {
    return t('agent.vq.ibanRow', { old: oldIbanText(t, item.bankDetail), new: item.bankDetail.newIban ?? '' });
  }
  if (item.itemRestore !== undefined) {
    const r = item.itemRestore;
    return t('agent.vq.itemRestoreRow', { field: historyFieldLabel(t, r.field), now: itemRestoreWords(t, r, 'current'), then: itemRestoreWords(t, r, 'value') });
  }
  if (item.trackedStatus !== undefined) {
    const { kind, current, value } = item.trackedStatus;
    return `${trackedStatusWords(t, kind, current)} → ${trackedStatusWords(t, kind, value)}`;
  }
  const ownField = item.fieldChange === undefined ? null : ownFieldWords(t, item.fieldChange);
  if (ownField !== null) return ownField;
  const parts: string[] = [];
  const phrase = accountsPhrase(t, item, accounts, false);
  if (phrase !== null) parts.push(phrase);
  const f = item.figures ?? null;
  if (f !== null && f.counterparty !== null && f.counterparty !== subject) parts.push(f.counterparty);
  if (f !== null && f.recipient !== null) parts.push(t('agent.line.essentials.recipient', { recipient: f.recipient }));
  return parts.length > 0 ? parts.join(' · ') : actWords(t, item);
}

export function rowFacts(t: T, locale: Locale, item: VorschlagItem, accounts?: AccountNameMap, subjectOverride?: string): RowFacts {
  const line = item.lineFacts ?? null;
  const f = item.figures ?? null;
  let amountMinor: number | null = null;
  let currency = 'CHF';
  if (line !== null) {
    amountMinor = line.amountMinor;
    currency = line.currency;
  } else if (f !== null && (f.grossMinor ?? f.amountMinor) !== null) {
    amountMinor = f.grossMinor ?? f.amountMinor;
    currency = f.currency ?? 'CHF';
  } else {
    amountMinor = payloadAmount(item.payload);
    if (typeof item.payload.currency === 'string' && item.payload.currency.length === 3) currency = item.payload.currency;
  }
  const business = businessDate(item);
  const rawDate = business ?? item.createdAt;
  const date = typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? formatDate(bookDayOf(rawDate)) : null;
  const subject = subjectOverride ?? subjectOf(t, locale, item);
  return {
    subject,
    kind: kindOf(t, item, accounts, subject),
    date,
    dateIsProposal: business === null,
    amountMinor,
    currency,
    certainty: item.certainty,
    hasBeleg: (item.belege?.length ?? 0) > 0,
    direction: line === null ? null : line.amountMinor < 0 ? 'out' : 'in',
    stale: item.status === 'pending' && item.changedSinceProposal === true,
    ibanChange: item.bankDetail !== undefined,
  };
}

/** The money a row shows, for search: "CHF -45.00" and "45.00" both find it. */
export function searchText(t: T, locale: Locale, item: VorschlagItem, accounts?: AccountNameMap): string {
  const r = rowFacts(t, locale, item, accounts);
  const money = r.amountMinor === null ? '' : `${formatMoney(r.amountMinor, r.currency)} ${formatMoney(Math.abs(r.amountMinor), r.currency)}`;
  return [r.subject, r.kind, actWords(t, item), r.date ?? '', money, item.agentReason ?? '', item.lineFacts?.text ?? ''].join(' ').toLowerCase();
}

/** The current IBAN as the row and the detail say it: the IBAN, "keine" when none is set, "nicht sichtbar" when withheld. */
export function oldIbanText(t: (key: string) => string, d: BankDetail): string {
  if (d.oldIban !== null) return d.oldIban;
  return d.withheld ? t('agent.vq.ibanWithheld') : t('agent.vq.ibanNone');
}
