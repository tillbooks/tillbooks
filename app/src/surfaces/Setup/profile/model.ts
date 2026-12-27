/**
 * The company profile by channel (owner pick of 23.12.2026, C «Pro Kanal»): who shows which value of the company, how a
 * typed value is read, and which verb stores it. A channel lists what the engine really prints there: invoices, quotes,
 * reminders and mails carry the name on invoices; purchase orders, the till and the VAT file the company name.
 */

import { paymentTermsRuleOf, termsWords, type PaymentTermsRule } from '../../../lib/paymentTerms';

export interface Address {
  street?: string;
  buildingNo?: string;
  zip?: string;
  town?: string;
  country?: string;
}

/** The profile as `get_company_profile` answers it; an unset value is null. */
export interface Profile {
  name?: string | null;
  legalForm?: string | null;
  baseCurrency?: string | null;
  fiscalYearStart?: string | null;
  vatMethod?: string | null;
  vatAccounting?: string | null;
  uid?: string | null;
  mwstNo?: string | null;
  creditorName?: string | null;
  /** Whether the next company name also becomes the name on invoices (`company.invoice_name_follows`, while the two are the same). */
  invoiceNameFollows?: boolean;
  creditorAddress?: Address | null;
  /** Goes back with an address as `seen`. */
  addressVersion?: string;
  creditorIban?: string | null;
  defaultPaymentTermsDays?: number | null;
  /** How those days are counted (A00 §12); absent is plain days. */
  defaultPaymentTermsRule?: string | null;
  /** True once an entry is posted: the engine then keeps currency and fiscal year. */
  ledgerLocked?: boolean;
  changeCount?: number;
  /** The company's own fields (G00) that hold a value. */
  customFields?: { key: string; type: string; labelI18n: Record<string, string>; value: unknown }[];
}

export interface Change {
  id: string;
  /** Fields changed by one write share it. */
  act: string;
  field: string;
  before: string | null;
  after: string | null;
  actor: string;
  proposedBy: string | null;
  at: string;
}

export const LEGAL_FORMS = ['einzelfirma', 'gmbh', 'ag', 'genossenschaft', 'verein', 'stiftung'] as const;
/** The forms nobody owns: no private account to offer (the engine's `FORMS_WITHOUT_OWNER`, `src/core/setup/enums.ts`). */
export const FORMS_WITHOUT_OWNER: ReadonlySet<string> = new Set(['genossenschaft', 'verein', 'stiftung']);

/** Every value a person may change here, named as the engine names it in the history. */
export const FIELDS = [
  'name', 'creditorName', 'street', 'buildingNo', 'zip', 'town', 'country', 'uid', 'mwstNo', 'defaultPaymentTermsDays', 'iban',
  'billerPid', 'legalForm', 'baseCurrency', 'fiscalYearStart',
] as const;
export type FieldKey = (typeof FIELDS)[number];
export type Values = Record<FieldKey, string>;
export const ADDRESS_FIELDS = ['street', 'buildingNo', 'zip', 'town', 'country'] as const;

export function valuesOf(p: Profile, billerPid: string): Values {
  const a = p.creditorAddress ?? {};
  return {
    name: p.name ?? '', creditorName: p.creditorName ?? '', street: a.street ?? '', buildingNo: a.buildingNo ?? '', zip: a.zip ?? '',
    town: a.town ?? '', country: a.country ?? '', uid: p.uid ?? '', mwstNo: p.mwstNo ?? '',
    defaultPaymentTermsDays: p.defaultPaymentTermsDays == null ? '' : termsValue(String(p.defaultPaymentTermsDays), paymentTermsRuleOf(p.defaultPaymentTermsRule)), iban: p.creditorIban ?? '',
    billerPid, legalForm: p.legalForm ?? '', baseCurrency: p.baseCurrency ?? 'CHF', fiscalYearStart: p.fiscalYearStart ?? '01-01',
  };
}

export const registered = (p: Profile): boolean => p.vatMethod != null && p.vatMethod !== 'none';
/** Nothing stored counts as following: the engine then takes the company name. */
export const nameFollows = (p: Profile, v: Values): boolean => v.creditorName === '' || (v.creditorName === v.name && p.invoiceNameFollows !== false);
export const vatNoFollows = (v: Values): boolean => v.uid !== '' && v.mwstNo === `${v.uid} MWST`;
export const hasAddress = (v: Values): boolean => ADDRESS_FIELDS.every((f) => f === 'buildingNo' || v[f] !== '');
export const ibanSpaced = (iban: string): string => iban.replace(/\s/g, '').replace(/(.{4})(?=.)/g, '$1 ');
export const isQrIban = (iban: string): boolean => {
  const iid = Number(iban.replace(/\s/g, '').slice(4, 9));
  return iid >= 30000 && iid <= 31999;
};
/** Days and how they are counted are one answer: «30», or «30 month_end_days», as the history writes it. */
export const termsValue = (days: string, rule: PaymentTermsRule): string => (rule === 'days' || !/^\d+$/.test(days) ? days : `${days} ${rule}`);
export function termsOf(value: string): { days: string; rule: PaymentTermsRule } {
  const m = /^(\d+) (month_end_days|days_month_end)$/.exec(value);
  return m === null ? { days: value, rule: 'days' } : { days: m[1]!, rule: m[2] as PaymentTermsRule };
}
/** The value as the page writes it. */
export function shown(t: Parameters<typeof termsWords>[0], field: FieldKey, value: string): string {
  if (field === 'iban') return ibanSpaced(value);
  if (field !== 'defaultPaymentTermsDays') return value;
  const { days, rule } = termsOf(value);
  return /^\d+$/.test(days) ? termsWords(t, Number(days), rule) : value;
}

/* ---- channels ---------------------------------------------------------------------------------------------------- */

export type RowKey = 'name' | 'invoiceName' | 'street' | 'zip' | 'uid' | 'mwstNo' | 'terms' | 'iban' | 'country' | 'billerPid' | 'transfer' | 'vatMethod' | 'legalForm' | 'baseCurrency' | 'fiscalYearStart' | 'custom';
/** The rows a field stands in: an invoice carries the company name until it has a name of its own. */
export const ROW_OF: Record<FieldKey, readonly RowKey[]> = {
  name: ['name'], creditorName: ['invoiceName'], street: ['street'], buildingNo: ['street'], zip: ['zip'], town: ['zip'], country: ['country'], uid: ['uid'], mwstNo: ['mwstNo'],
  defaultPaymentTermsDays: ['terms'], iban: ['iban'], billerPid: ['billerPid'], legalForm: ['legalForm'], baseCurrency: ['baseCurrency'], fiscalYearStart: ['fiscalYearStart'],
};

export type ChannelId = 'documents' | 'qr' | 'ebill' | 'vat' | 'mail' | 'orders' | 'books';
export type Missing = 'address' | 'iban' | 'uid' | 'mwstNo' | 'vatMethod';

export interface Channel {
  id: ChannelId;
  rows: RowKey[];
  missing: Missing | null;
  /** In place of «bereit»: not set up, or shown to nobody outside, or complete with nothing to send it (no build has an eBill connector yet). */
  quiet: 'off' | 'unsent' | 'internal' | null;
}

/** The field that fixes a gap, and the channel it stands in. */
export const FIX: Record<Missing, { channel: ChannelId; field: RowKey }> = {
  address: { channel: 'documents', field: 'street' },
  iban: { channel: 'qr', field: 'iban' },
  uid: { channel: 'vat', field: 'uid' },
  mwstNo: { channel: 'documents', field: 'mwstNo' },
  vatMethod: { channel: 'vat', field: 'vatMethod' },
};

export function channelsOf(p: Profile, v: Values): Channel[] {
  // One name is one field: the company name, until invoices carry a name of their own.
  const printed: RowKey = nameFollows(p, v) ? 'name' : 'invoiceName';
  const vat = registered(p);
  return [
    { id: 'documents', rows: [printed, 'street', 'zip', ...(['', 'CH'].includes(v.country) ? [] : (['country'] as const)), 'uid', 'mwstNo', 'terms'], missing: !hasAddress(v) ? 'address' : vat && v.mwstNo === '' ? 'mwstNo' : null, quiet: null },
    { id: 'qr', rows: ['invoiceName', 'iban', 'street', 'zip', 'country'], missing: v.iban === '' ? 'iban' : !hasAddress(v) ? 'address' : null, quiet: null },
    { id: 'ebill', rows: ['billerPid', 'invoiceName', 'transfer'], missing: v.billerPid !== '' && v.iban === '' ? 'iban' : null, quiet: v.billerPid === '' ? 'off' : 'unsent' },
    { id: 'vat', rows: ['name', 'uid', 'mwstNo', 'vatMethod'], missing: p.vatMethod == null ? 'vatMethod' : vat && v.uid === '' ? 'uid' : null, quiet: null },
    { id: 'mail', rows: [printed], missing: null, quiet: null },
    { id: 'orders', rows: ['name', 'mwstNo'], missing: null, quiet: null },
    { id: 'books', rows: ['legalForm', 'baseCurrency', 'fiscalYearStart', ...((p.customFields ?? []).length > 0 ? (['custom'] as const) : [])], missing: null, quiet: 'internal' },
  ];
}

export const firstMissing = (channels: readonly Channel[]): Missing | null => channels.find((c) => c.missing !== null)?.missing ?? null;

/* ---- reading what was typed -------------------------------------------------------------------------------------- */

/** What a typed value becomes, or the word (`company.why.*`) for why it is none. */
export type Read = { value: string } | { why: string };

function ibanFits(iban: string): boolean {
  const digits = `${iban.slice(4)}${iban.slice(0, 4)}`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

export function read(field: FieldKey, raw: string): Read {
  const text = raw.trim().replace(/\s+/g, ' ');
  const atMost = (n: number): Read => (text.length > n ? { why: `max${n}` } : { value: text });
  switch (field) {
    case 'name':
      return text === '' ? { why: 'name' } : { value: text };
    case 'creditorName':
    case 'street':
      return atMost(70);
    case 'buildingNo':
    case 'zip':
      return atMost(16);
    case 'town':
      return atMost(35);
    case 'uid': {
      if (text === '') return { value: '' };
      const m = /^CHE[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})(?:\s*(?:HR\/)?(?:MWST|TVA|IVA|VAT))?$/i.exec(text);
      return m === null ? { why: 'uid' } : { value: `CHE-${m[1]}.${m[2]}.${m[3]}` };
    }
    case 'mwstNo': {
      if (text === '') return { value: '' };
      const m = /^CHE[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})(?:\s*(?:HR\/)?(?:MWST|TVA|IVA|VAT))?$/i.exec(text);
      // The suffix is stored in the one form every export takes.
      return m === null ? { why: 'mwstNo' } : { value: `CHE-${m[1]}.${m[2]}.${m[3]} MWST` };
    }
    case 'iban': {
      const iban = text.replace(/\s/g, '').toUpperCase();
      if (iban === '') return { value: '' };
      if (!/^(CH|LI)/.test(iban)) return { why: 'ibanCountry' };
      if (iban.length !== 21) return { why: 'ibanLength' };
      return ibanFits(iban) ? { value: iban } : { why: 'ibanDigits' };
    }
    case 'defaultPaymentTermsDays': {
      if (text === '') return { value: '' };
      const { days, rule } = termsOf(text);
      return /^\d{1,3}$/.test(days) && Number(days) <= 365 ? { value: termsValue(String(Number(days)), rule) } : { why: 'terms' };
    }
    case 'billerPid': {
      const id = text.replace(/\s/g, '');
      return id === '' || /^41\d{15}$/.test(id) ? { value: id } : { why: 'billerPid' };
    }
    case 'baseCurrency':
      return /^[A-Za-z]{3}$/.test(text) ? { value: text.toUpperCase() } : { why: 'currency' };
    default:
      return { value: text };
  }
}

/**
 * «8004 Zürich» in the field of the postcode is the postcode and the town. Outside Switzerland and Liechtenstein only where
 * a whole word follows: «1012 AB» is a Dutch postcode, and its two letters stay with it where the town follows too.
 */
export function splitTown(raw: string, country: string): { zip: string; town: string } | null {
  const swiss = country === 'CH' || country === 'LI';
  const dutch = country === 'NL' ? /^\s*(\d{4})\s?([A-Za-z]{2})\s+(\p{L}.*)$/u.exec(raw) : null;
  if (dutch !== null) return { zip: `${dutch[1]} ${dutch[2]!.toUpperCase()}`, town: dutch[3]!.trim() };
  const m = (swiss ? /^\s*(?:(?:CH|LI|FL)-?)?(\d{4})\s+(\D.*)$/ : /^\s*(?:[A-Z]{1,2}-)?(\d{4,5})\s+(\D*\p{L}{3}.*)$/u).exec(raw);
  return m === null ? null : { zip: m[1] as string, town: (m[2] as string).trim() };
}

/* ---- storing ----------------------------------------------------------------------------------------------------- */

export interface Write {
  verb: string;
  input: Record<string, unknown>;
}

/** The two values that go along with another one: the name on invoices with the company name, the VAT number with the UID. */
export type Follower = 'creditorName' | 'mwstNo';
export const LEAD: Record<Follower, 'name' | 'uid'> = { creditorName: 'name', mwstNo: 'uid' };

/**
 * The one call that stores a change of this field. An address goes as a whole. What goes along with a value is a word to
 * the engine, never a value the page worked out: `same` where the person chose it, otherwise as long as nobody set it apart.
 */
export function writeOf(next: Values, field: FieldKey, like: readonly Follower[], numberGiven: boolean): Write {
  if ((ADDRESS_FIELDS as readonly string[]).includes(field))
    return { verb: 'set_creditor_profile', input: { address: Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, next[f]])) } };
  const value = next[field];
  switch (field) {
    case 'name':
      return { verb: 'update_company_profile', input: { name: value, ...(like.includes('creditorName') ? { invoiceName: 'same' } : {}) } };
    case 'uid':
      return { verb: 'update_company_profile', input: { uid: value === '' ? null : value, ...(numberGiven ? {} : { vatNumber: like.includes('mwstNo') ? 'same' : 'follow' }) } };
    case 'creditorName':
      return value === '' ? followOf('creditorName') : { verb: 'set_creditor_profile', input: { creditorName: value } };
    case 'iban':
      return { verb: 'set_creditor_profile', input: value === '' ? { removeIban: true } : { iban: value } };
    case 'billerPid':
      return { verb: 'set_ebill_config', input: value === '' ? { remove: true } : { billerPid: value } };
    case 'baseCurrency':
    case 'fiscalYearStart':
      return { verb: 'set_fiscal_config', input: { [field]: value } };
    case 'defaultPaymentTermsDays': {
      const { days, rule } = termsOf(value);
      // No days take the rule along; days say theirs, so none of before stays with them.
      return { verb: 'update_company_profile', input: days === '' ? { defaultPaymentTermsDays: null } : { defaultPaymentTermsDays: Number(days), defaultPaymentTermsRule: rule } };
    }
    default:
      return { verb: 'update_company_profile', input: { [field]: value === '' ? null : value } };
  }
}

/** «wie Firmenname», «wie UID» on its own: the engine takes what stands there when the call runs. */
export const followOf = (field: Follower): Write => ({ verb: 'update_company_profile', input: field === 'creditorName' ? { invoiceName: 'same' } : { vatNumber: 'same' } });
