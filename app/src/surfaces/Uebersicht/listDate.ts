/**
 * The short list date (D216 Z9, TT.MM.), shared by the Übersicht's cards; moved out of `Uebersicht.tsx` so `Kpi.tsx`
 * and `BankTile.tsx` can use it without importing the page.
 */
/** A date without its year, in the person's date format: "20.11.", "11-20", "11/20". */
export function shortDate(full: string): string {
  const ch = /^(\d{2})\.(\d{2})\.\d{4}$/.exec(full);
  if (ch !== null) return `${ch[1]}.${ch[2]}.`;
  const iso = /^\d{4}-(\d{2})-(\d{2})$/.exec(full);
  if (iso !== null) return `${iso[1]}-${iso[2]}`;
  const us = /^(\d{2})\/(\d{2})\/\d{4}$/.exec(full);
  if (us !== null) return `${us[1]}/${us[2]}`;
  return full;
}

/**
 * D216 U3: a money text with the true minus (U+2212) the preview sets, never the hyphen: "-184.00" and
 * "CHF -184.00" read "−184.00" and "CHF −184.00". Only a hyphen right before a digit changes.
 */
export function trueMinus(text: string): string {
  return text.replace(/-(?=\d)/g, '\u2212');
}
