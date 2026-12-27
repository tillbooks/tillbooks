/** Numbers as the page writes and reads them. Never computes an amount: every one comes from the engine. */

const grouped = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, "'");

/** Minor units without the currency, under a head that names it: 14'850.00. */
export function amountText(minor: number): string {
  const abs = Math.abs(Math.trunc(minor));
  return `${minor < 0 ? '-' : ''}${grouped(String(Math.floor(abs / 100)))}.${String(abs % 100).padStart(2, '0')}`;
}

/** Thousandths as a person writes them: 1, 2.5, 1'200. */
export function quantityText(milli: number): string {
  const abs = Math.abs(milli);
  const rest = String(abs % 1000).padStart(3, '0').replace(/0+$/, '');
  return `${milli < 0 ? '-' : ''}${grouped(String(Math.floor(abs / 1000)))}${rest === '' ? '' : `.${rest}`}`;
}

const plain = (text: string) => text.trim().replace(/[\s'\u2019]/g, '').replace(',', '.');

/** A price in minor units; null when the text is no price. */
export function readAmount(text: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(plain(text));
  if (m === null) return null;
  const v = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(v) ? (m[1] === '-' ? -v : v) : null;
}

/** A quantity in thousandths; null when the text is none. */
export function readQuantity(text: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,3}))?$/.exec(plain(text));
  if (m === null) return null;
  const v = Number(m[2]) * 1000 + Number((m[3] ?? '').padEnd(3, '0'));
  return Number.isSafeInteger(v) ? (m[1] === '-' ? -v : v) : null;
}

export interface SmartLine {
  quantityMilli: number | null;
  /** A unit the page knows from the articles. */
  unit: string | null;
  /** The article that is looked for: everything but the figures and the unit. */
  words: string;
  /** What a line without an article says. It has no unit of its own, so the unit stays in its words. */
  text: string;
  unitPriceMinor: number | null;
}
/** As a year it says when, not how many: the ten before `year` and the ten after. */
const isYear = (digits: string, year: number) => /^\d{4}$/.test(digits) && Math.abs(Number(digits) - year) <= 10;

/** «30 m Kupferrohr à 27.30»: what one typed line says. «2026 Jahresabschluss» has no quantity; «2026 x Flyer» has. */
export function readSmartLine(text: string, units: readonly string[], year: number): SmartLine {
  let rest = text.trim();
  let unitPriceMinor: number | null = null;
  const at = /\s(?:à|a|@|zu)\s+([\d'.,]+)\s*$/i.exec(rest);
  if (at !== null) {
    const p = readAmount(at[1] as string);
    if (p !== null) {
      unitPriceMinor = p;
      rest = rest.slice(0, at.index).trim();
    }
  }
  let quantityMilli: number | null = null;
  let unit: string | null = null;
  let free = rest;
  const lead = /^([\d'.,]+)(\s*(?:x\s+|×\s*)|\s+)(.+)$/i.exec(rest);
  if (lead !== null) {
    const q = readQuantity(lead[1] as string);
    const times = (lead[2] as string).trim() !== '';
    if (q !== null) {
      const after = (lead[3] as string).trim();
      const word = /^(\S+)\s+(.+)$/.exec(after);
      const known = word === null ? undefined : units.find((u) => u.toLowerCase() === (word[1] as string).toLowerCase().replace(/\.$/, ''));
      if (times || known !== undefined || !isYear(lead[1] as string, year)) {
        quantityMilli = q;
        rest = free = after;
      }
      if (known !== undefined && word !== null) {
        unit = known;
        rest = word[2] as string;
      }
    }
  }
  return { quantityMilli, unit, words: rest, text: free, unitPriceMinor };
}
