/** The values of own fields between the book and the page: what a value reads as, and what a typed text means. */
import { formatDate, groupThousands, parseDateAs, type DateFormat, type I18n } from '../../i18n';
import type { FieldDefDto } from './CustomFieldRow';

type T = I18n['t'];

/** Nothing stands in the field (`ownValues.ts` has the same rule). */
export const isEmptyValue = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);

/** A compulsory field without a value. A box that is not ticked says no, so it is never empty. */
export const lacksValue = (def: FieldDefDto, value: unknown): boolean => def.required && def.type !== 'bool' && isEmptyValue(value);

export const isTyped = (type: string): boolean => type !== 'bool' && type !== 'select' && type !== 'multiselect';

/** An integer of Rappen as an amount in its digits: never through a float. */
function amountDigits(minor: number): string {
  const digits = String(Math.abs(minor)).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** The value in words, '' for none. A reference is said by the name `nameOf` knows. */
export function valueWords(t: T, def: FieldDefDto, value: unknown, nameOf: (id: string) => string = (id) => id): string {
  if (def.type === 'bool') return t(value === true ? 'customization.fields.yes' : 'customization.fields.no');
  if (isEmptyValue(value)) return '';
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (def.type === 'money' && typeof value === 'number') {
    const [whole = '0', cents = '00'] = amountDigits(value).split('.');
    return `${value < 0 ? '-' : ''}${groupThousands(whole)}.${cents}`;
  }
  if (def.type === 'date' && typeof value === 'string') return formatDate(value);
  if (def.type === 'contact_ref') return nameOf(String(value));
  return String(value);
}

/** The value as the text a field opens with. */
export function valueText(def: FieldDefDto, value: unknown): string {
  if (isEmptyValue(value)) return '';
  if (def.type === 'money' && typeof value === 'number') return `${value < 0 ? '-' : ''}${amountDigits(value)}`;
  if (def.type === 'date' && typeof value === 'string') return formatDate(value);
  return String(value);
}

const NUMBER = /^-?\d+(\.\d+)?$/;
const MONEY = /^-?\d+(\.\d{1,2})?$/;

/** What a typed text means for this field: the value to store (null for an emptied field), or why it is none. */
export function readTyped(t: T, def: FieldDefDto, text: string, format: DateFormat): { value: unknown } | { error: string } {
  const raw = text.trim();
  if (raw === '') return { value: null };
  if (def.type === 'date') {
    const iso = parseDateAs(raw, format) ?? parseDateAs(raw, 'iso');
    return iso === null ? { error: t('date.unreadable', { format: t(`date.placeholder.${format}`) }) } : { value: iso };
  }
  if (def.type !== 'number' && def.type !== 'money') return { value: raw };
  let digits = raw.replace(/[\s'’\u00a0\u202f]/g, '').replace(/^[−–]/, '-');
  // «1,000» is a thousand to one reader and one to the other: refused, as an amount written so is.
  if (/,\d{3}$/.test(digits)) return { error: t(def.type === 'number' ? 'customization.record.notNumber' : 'customization.record.notAmount') };
  if (!digits.includes('.') && digits.split(',').length === 2) digits = digits.replace(',', '.');
  if (def.type === 'number') {
    const n = NUMBER.test(digits) ? Number(digits) : NaN;
    return Number.isFinite(n) ? { value: n } : { error: t('customization.record.notNumber') };
  }
  if (!MONEY.test(digits)) return { error: t('customization.record.notAmount') };
  const [whole = '0', cents = ''] = digits.replace('-', '').split('.');
  const minor = Number(whole) * 100 + Number(cents.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return { error: t('customization.record.notAmount') };
  return { value: digits.startsWith('-') && minor !== 0 ? -minor : minor };
}
