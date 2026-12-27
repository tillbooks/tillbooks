/**
 * G00 US-G00.8: the name a person gives a field is all they give. The key is made from it, never asked for and never shown.
 *
 * Two questions, two spellings. A KEY is Latin letters, digits and `_`: umlauts written out, everything else a gap. A NAME
 * is the same as another one when a person reads it so: upper or lower case and white space do not count, every sign does.
 * «m²» and «m³», «A+» and «A-», «Группа 1» and «Размер 1» are different names, «KUNDEN  GRUPPE» and «Kunden Gruppe» are one.
 * The page asks with this same file (`fieldModel.ts`), so what it says while a person types is what the engine answers.
 */

import { normalizeText } from '../text/normalize.js';

const WRITTEN_OUT: Readonly<Record<string, string>> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o' };

function words(name: string): string[] {
  const written = normalizeText(name, 'NFC').toLowerCase().replace(/[äöüßæœø]/g, (c) => WRITTEN_OUT[c] ?? c);
  const plain = normalizeText(written, 'NFD').replace(/[\u0300-\u036f]/g, '');
  return plain.split(/[^a-z0-9]+/).filter((w) => w !== '');
}

/** Signs that take no place on the screen (a soft hyphen, a zero-width space or joiner): nobody can see the difference. */
const UNSEEN = /[\u00ad\u200b-\u200d\u2060]/g;

/**
 * Two names answer the same here when they read the same: composed (NFC, which keeps ² and ³), without case and with one
 * blank for any white space. «ss» stands for the sharp s, as upper case writes it.
 */
export function sameName(name: string): string {
  return normalizeText(name, 'NFC').replace(UNSEEN, '').toLowerCase().replace(/\u00df/g, 'ss').replace(/ς/g, 'σ').replace(/\s+/g, ' ').trim();
}

/**
 * The names of a stored field that are texts, by language. A definition may hold anything under a language (a package, an
 * old row); what is no text is no name, and one of them must not stop a list, a comparison or the next write.
 */
export function textNames(labelI18n: unknown): Record<string, string> {
  if (typeof labelI18n !== 'object' || labelI18n === null || Array.isArray(labelI18n)) return {};
  return Object.fromEntries(Object.entries(labelI18n).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** The key made from a name: at most `max` signs, free of `taken`. */
export function keyFromName(name: string, taken: ReadonlySet<string>, max: number): string {
  const base = words(name).join('_');
  const stem = (/^[a-z]/.test(base) ? base : base === '' ? 'feld' : `feld_${base}`).slice(0, max).replace(/(?<!_)_+$/, '');
  if (!taken.has(stem)) return stem;
  for (let n = 2; ; n += 1) {
    const tail = `_${n}`;
    const key = `${stem.slice(0, max - tail.length).replace(/(?<!_)_+$/, '')}${tail}`;
    if (!taken.has(key)) return key;
  }
}

/**
 * What TILL already asks for on a record whose form has no definition of its own (`forms/defs.ts`): in German and in
 * English, as the record shows it. The columns of the record are compared as well, but they are English («vat number»).
 */
export const SHIPPED_NAMES: Readonly<Record<string, readonly string[]>> = {
  contact: [
    'Name', 'Art', 'Rolle', 'Strasse', 'Hausnummer', 'PLZ', 'Ort', 'Land', 'E-Mail', 'MWST-Nummer', 'Währung', 'Zahlungsfrist', 'Sprache', 'Segmente', 'Arbeitgeber',
    'Kind', 'Role', 'Street', 'House number', 'Postcode', 'City', 'Country', 'VAT number', 'Currency', 'Payment terms', 'Language', 'Segments', 'Employer',
  ],
  document: [
    'Kunde', 'Datum', 'Fällig am', 'Gültig bis', 'Währung', 'Titel', 'Kundenreferenz', 'Einleitung', 'Schlusstext', 'Notiz', 'Total',
    'Customer', 'Date', 'Due date', 'Valid until', 'Currency', 'Title', 'Customer reference', 'Introduction', 'Closing text', 'Note',
  ],
};
