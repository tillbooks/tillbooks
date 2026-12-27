/** The Journal's words for a kind, a day and an amount, shared by its rows and its opened booking. */
import type { Locale } from '../../i18n';
import { formatDate, formatMoney, formatPrefsNow } from '../../i18n';

/** The figure alone: the column says the currency. */
export const figure = (minor: number): string => formatMoney(minor, '').trim();

/** `22.12.` in the Swiss format, the whole date in any other or in another year than `year`. */
export function shortDay(iso: string, year: string): string {
  if (formatPrefsNow().dateFormat !== 'ch' || iso.slice(0, 4) !== year) return formatDate(iso);
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
}

/** The days a fold spans: `01. bis 22.12.`, or the one day. `join` words the span. */
export function shortSpan(from: string, to: string, year: string, join: (from: string, to: string) => string): string {
  const end = shortDay(to, year);
  if (from === to) return end;
  const sameMonth = from.slice(0, 7) === to.slice(0, 7) && end.length === 6;
  return join(sameMonth ? `${from.slice(8, 10)}.` : shortDay(from, year), end);
}

/** `Dienstag, 22. Dezember`; with its year where the period spans more than one. */
export function dayTitle(iso: string, locale: Locale, withYear: boolean): string {
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(`${iso}T00:00:00Z`));
}

/** The time of a moment on this machine, `15:04`. */
export function clock(at: string): string {
  return new Intl.DateTimeFormat('de-CH', { hour: '2-digit', minute: '2-digit' }).format(new Date(at));
}

export function kindWords(t: (key: string) => string, kind: string, many = false): string {
  return t(`journal.kind.${kind}.${many ? 'many' : 'one'}`);
}

/** What a booking is called: its text, or its kind where it has none or this seat may not read it. */
export function entryWords(t: (key: string) => string, entry: { readonly description: string | null; readonly kind?: string | null; readonly source: string }): string {
  return entry.description !== null && entry.description !== '' ? entry.description : kindWords(t, entry.kind ?? entry.source);
}
