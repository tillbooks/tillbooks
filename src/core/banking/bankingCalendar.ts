/**
 * D237 (kr-pay-exec-date, Fehler; decision 11): the banking days a payment run may be executed on.
 *
 * A CHF run settles through SIC, a EUR run through TARGET2 (the euro system's settlement days). A run's
 * requested execution date is never in the past, and a weekend or a closing day of the run's system moves
 * to the next banking day (or is refused, `creditor_payments.non_banking_day`).
 *
 * The closing days, besides Saturday and Sunday:
 *  - SIC (SIX Interbank Clearing): 1 and 2 January, Good Friday, Easter Monday, Ascension Day, Whit Monday,
 *    1 August, 25 and 26 December.
 *  - TARGET2: 1 January, Good Friday, Easter Monday, 1 May, 25 and 26 December (ECB, the TARGET closing days).
 * Recorded as an open point for the money critic: the SIC list was taken from the SIX holiday calendar as
 * published for the current year and is the set SIX has kept for years; a bank may close on more days
 * (a cantonal holiday), which it then shifts itself.
 *
 * Pure functions over ISO dates, no clock and no store.
 */

/** Easter Sunday of a Gregorian year (the anonymous Gregorian algorithm), as a UTC date. */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function plusDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86_400_000);
}

/** The settlement systems a run's currency settles through. */
export type SettlementSystem = 'SIC' | 'TARGET2';

export function settlementSystemFor(currency: string): SettlementSystem {
  return currency === 'EUR' ? 'TARGET2' : 'SIC';
}

/** The closing days (not weekends) of `system` in `year`, as ISO dates. */
export function closingDays(system: SettlementSystem, year: number): ReadonlySet<string> {
  const easter = easterSunday(year);
  const goodFriday = iso(plusDays(easter, -2));
  const easterMonday = iso(plusDays(easter, 1));
  const y = String(year).padStart(4, '0');
  if (system === 'TARGET2') {
    return new Set([`${y}-01-01`, goodFriday, easterMonday, `${y}-05-01`, `${y}-12-25`, `${y}-12-26`]);
  }
  return new Set([
    `${y}-01-01`,
    `${y}-01-02`,
    goodFriday,
    easterMonday,
    iso(plusDays(easter, 39)), // Ascension Day
    iso(plusDays(easter, 50)), // Whit Monday
    `${y}-08-01`,
    `${y}-12-25`,
    `${y}-12-26`,
  ]);
}

/** Is `day` a banking day of `system`? A weekend or a closing day is not. */
export function isBankingDay(system: SettlementSystem, day: string): boolean {
  const d = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return false;
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !closingDays(system, d.getUTCFullYear()).has(day);
}

/** `day` itself when it is a banking day, else the next one. */
export function nextBankingDay(system: SettlementSystem, day: string): string {
  let d = new Date(`${day}T00:00:00.000Z`);
  for (let i = 0; i < 15; i += 1) {
    const candidate = iso(d);
    if (isBankingDay(system, candidate)) return candidate;
    d = plusDays(d, 1);
  }
  return iso(d);
}
