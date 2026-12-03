/**
 * D234 slice W0, US-B04.9: the words a Mandat invoice shows the customer. A line reads "Pauschale Juni
 * 2026" ("Pauschale 2. Quartal 2026" for a quarter) in the contact's language (C00 `lang`: de-CH, fr-CH,
 * it-CH, en; de-CH when unset), never a machine key ("2026-06") or an internal word ("Retainer",
 * "Mandat"). An over-cap line names its hours and its rate ("Zusatzaufwand Juni 2026, 3.75 Std. à CHF
 * 160.00"). Pure: no store, no clock.
 *
 * The line VALUE is never derived from these words: the overage line stays one unit at B02's round-once
 * value (P2), so the hours and the rate are named in the text and the amount is never re-rounded from
 * quantity times rate.
 */

import type { RetainerPeriod } from './enums.js';

export type MandateLang = 'de-CH' | 'fr-CH' | 'it-CH' | 'en';

/** The contact's correspondence language, de-CH for an unset or unknown value. */
export function mandateLang(lang: string | null | undefined): MandateLang {
  return lang === 'fr-CH' || lang === 'it-CH' || lang === 'en' ? lang : 'de-CH';
}

const MONTHS: Record<MandateLang, readonly string[]> = {
  'de-CH': ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'],
  'fr-CH': ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],
  'it-CH': ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

const WORDS: Record<MandateLang, { fee: string; overage: string; hours: string; at: string }> = {
  'de-CH': { fee: 'Pauschale', overage: 'Zusatzaufwand', hours: 'Std.', at: 'à' },
  'fr-CH': { fee: 'Forfait', overage: 'Travail supplémentaire', hours: 'h', at: 'à' },
  'it-CH': { fee: 'Forfait', overage: 'Lavoro supplementare', hours: 'ore', at: 'a' },
  en: { fee: 'Flat fee', overage: 'Additional work', hours: 'h', at: 'at' },
};

/** "Juni 2026", "2. Quartal 2026", "juin 2026", "2e trimestre 2026", "June 2026", "Q2 2026". */
export function periodLabel(period: RetainerPeriod, periodKey: string, lang: MandateLang): string {
  const year = periodKey.slice(0, 4);
  if (period === 'monthly') {
    const month = Number(periodKey.slice(5, 7));
    return `${MONTHS[lang][month - 1] ?? periodKey} ${year}`;
  }
  // D234 W1 (US-B04.17): "1. Halbjahr 2026", "1er semestre 2026", "H1 2026"; a year reads as itself.
  if (period === 'yearly') return year;
  if (period === 'half_yearly') {
    const h = Number(periodKey.slice(6));
    if (lang === 'de-CH') return `${h}. Halbjahr ${year}`;
    if (lang === 'fr-CH') return `${h === 1 ? '1er' : '2e'} semestre ${year}`;
    if (lang === 'it-CH') return `${h}° semestre ${year}`;
    return `H${h} ${year}`;
  }
  const q = Number(periodKey.slice(6));
  if (lang === 'de-CH') return `${q}. Quartal ${year}`;
  if (lang === 'fr-CH') return `${q === 1 ? '1er' : `${q}e`} trimestre ${year}`;
  if (lang === 'it-CH') return `${q}° trimestre ${year}`;
  return `Q${q} ${year}`;
}

/** The fee line: "Pauschale Juni 2026". */
export function feeLineText(period: RetainerPeriod, periodKey: string, lang: MandateLang): string {
  return `${WORDS[lang].fee} ${periodLabel(period, periodKey, lang)}`;
}

/** Hours with two decimals from the exact minutes, in the language's number format. */
export function hoursText(minutes: number, lang: MandateLang): string {
  return (minutes / 60).toLocaleString(lang, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** A rate in its currency with two decimals: "CHF 160.00". */
export function rateText(currency: string, rateMinor: number, lang: MandateLang): string {
  const amount = (rateMinor / 100).toLocaleString(lang, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency} ${amount}`;
}

/** An over-cap line: "Zusatzaufwand Juni 2026, 3.75 Std. à CHF 160.00". `worked` names the period the
 *  time was worked in (a Nachtrag's own period, US-B04.12), which is the billed period otherwise. */
export function overageLineText(
  period: RetainerPeriod,
  workedPeriodKey: string,
  minutes: number,
  currency: string,
  rateMinor: number,
  lang: MandateLang,
): string {
  const w = WORDS[lang];
  return `${w.overage} ${periodLabel(period, workedPeriodKey, lang)}, ${hoursText(minutes, lang)} ${w.hours} ${w.at} ${rateText(currency, rateMinor, lang)}`;
}
