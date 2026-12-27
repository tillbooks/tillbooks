/**
 * The bank balances of a year (G22 §12, the owner's pick of 24.12.2026): what the page reads off the engine's lines and
 * how it writes one back. No status is worked out here: equal, different, open and unclear are the engine's words.
 */
import { formatMoney } from '../../i18n';
import { bankLinesOf, type BankLineView, type ItemView } from '../Checklists/model';
import type { PeriodView } from './model';

export const POINT = 'bank_balance_matches';

export const pointOf = (view: PeriodView): ItemView | undefined => view.checklist.items.find((i) => i.itemId === POINT);

/** The lines of the point, null where the answer has none: a year sealed before the rule. */
export function linesOf(view: PeriodView): BankLineView[] | null {
  return bankLinesOf(pointOf(view)?.validationResult?.figures, true);
}

export interface Tally {
  total: number;
  differs: number;
  missing: number;
  unclear: number;
}

/** An empty account that did not move is shown on request and asks for nothing. */
export function tallyOf(lines: readonly BankLineView[]): Tally {
  const asked = lines.filter((l) => !l.quiet);
  const having = (status: string) => asked.filter((l) => l.status === status).length;
  return { total: asked.length, differs: having('differs'), missing: having('missing'), unclear: having('unclear') };
}

/** What the open step says about its lines: a key of `closing.balances.step` and its count. Null: the step's own word stands. */
export function stepWordOf(view: PeriodView): { key: string; count: number; warn: boolean } | null {
  const lines = linesOf(view);
  if (lines === null) return null;
  const { differs, missing, unclear } = tallyOf(lines);
  if (differs > 0) return { key: differs === 1 ? 'differsOne' : 'differs', count: differs, warn: true };
  if (missing > 0 && unclear === 0) return { key: missing === 1 ? 'missingOne' : 'missing', count: missing, warn: false };
  if (missing + unclear === 0) return null;
  return { key: missing === 0 ? 'unclear' : 'open', count: missing + unclear, warn: false };
}

const digitsOf = (currency: string): number => new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;

/** The figure alone, as the fields and the plain cells show it. */
export const figure = (minor: number, currency: string): string => `${minor < 0 ? '−' : ''}${formatMoney(Math.abs(minor), currency).slice(currency.length + 1)}`;

/** What a person typed, in minor units: apostrophes and spaces are thousands, one point or comma the decimals. Null: no amount. */
export function readFigure(raw: string, currency: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw.replace(/[\s'’]/g, '').replace(',', '.').replace('−', '-'));
  if (m === null) return null;
  const digits = digitsOf(currency);
  const cents = m[3] ?? '';
  // The books keep two decimals; «1.230» is a thousand to some and one and a bit to others, so it is asked again.
  if (cents.length > Math.max(2, digits) || /[1-9]/.test(cents.slice(Math.min(2, digits)))) return null;
  const minor = Number(m[2]) * 100 + Number(cents.slice(0, 2).padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return null;
  return m[1] === '-' && minor !== 0 ? -minor : minor;
}

/** The engine's words for one line (§12.3): `1025 EUR 1000.00`, `… ok`, `… open`, `… empty`. */
export function sayFigure(line: BankLineView, minor: number | null): string {
  if (minor === null) return say(line, 'empty');
  const digits = digitsOf(line.currency);
  const cents = String(Math.abs(minor) % 100).padStart(2, '0');
  return say(line, `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}${digits === 0 && cents === '00' ? '' : `.${cents.padEnd(digits, '0')}`}`);
}
export const say = (line: BankLineView, words: string): string => `${line.key} ${words}`;
export const sayOk = (line: BankLineView): string => say(line, `ok ${line.note ?? ''}`.trim());

/** Take a figure over that was typed for other bank accounts: where the books cannot say the amount, that confirms it. */
export const sayProposal = (line: BankLineView, minor: number): string => `${sayFigure(line, minor)}${line.booksMinor === null ? ' ok' : ''}`;

/** What brings a line back to how it stands now, the confirmation of its figure included. */
export function sayAsNow(line: BankLineView): string {
  const now = sayFigure(line, line.from === 'typed' ? line.bankMinor : line.typedMinor);
  return line.status === 'confirmed' && line.from === 'typed' ? `${now} ${`ok ${line.note ?? ''}`.trim()}` : now;
}
