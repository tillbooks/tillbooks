/**
 * Whether the official VAT form knows what a tax code says: its box for the kind, and its rate (A05 US-A05.10; V5 of 24.12.2026).
 *
 * Boxes: the ESTV form 0550 in every vintage. The last digit is the rate era: 2 and 3 are the eras of `VAT_RATE_ERAS`, and the return
 * picks between them from the day of the supply, so they are one here. 0 and 1 are the eras before 2018: the return leaves such a box
 * as it is, so it takes only a rate of that time. The boxes 32x and 33x of the Saldo form are the return's own, no code names them.
 * Rates: MWSTG Art. 25 Abs. 1, 2 and 4, read on Fedlex in the versions of 01.01.2010, 01.01.2011 and 01.05.2017.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { VAT_RATE_ERAS } from './rateEras.js';

export const TAX_CODE_CHECK_KEY = 'vat.code_check';

const TODAY = ['2', '3'];
const BEFORE_2018 = ['0', '1'];
const inEras = (stems: string[]): string[] => stems.flatMap((s) => [...TODAY, ...BEFORE_2018].map((era) => `${s}${era}`));
/** Kind `none` never reaches the return, so it has no box to judge. */
const BOXES: Record<string, readonly string[]> = {
  output: inEras(['30', '31', '34']),
  reverse_charge: inEras(['38']),
  // 415 and 420 lower the input tax: corrections and reductions booked with a code of their own.
  input: ['400', '405', '410', '415', '420'],
  import: ['400', '405'],
  zero: ['220', '221'],
  exempt: ['230'],
};
/** On the form too, but the return puts these codes into 220 or 230, so they are taken and not recommended (US-A07.17 enters such a figure). */
const TAKEN: Record<string, readonly string[]> = { zero: ['225', '280'], exempt: ['280'] };

type Rates = { normalBp: number; reducedBp: number; accommodationBp: number };
const OLD_RATES: Rates[] = [
  { normalBp: 760, reducedBp: 240, accommodationBp: 360 },
  { normalBp: 800, reducedBp: 250, accommodationBp: 380 },
];
const ROW: Record<string, (r: Rates) => number[]> = {
  '30': (r) => [r.normalBp],
  '31': (r) => [r.reducedBp],
  '34': (r) => [r.accommodationBp],
};
const every = (r: Rates): number[] => [r.normalBp, r.reducedBp, r.accommodationBp];

/** The rates a kind can carry in its box. */
function ratesFor(kind: string, formLine: string): number[] {
  if (kind === 'zero' || kind === 'exempt') return [0];
  const unique = (rates: number[]): number[] => [...new Set(rates)].sort((a, b) => a - b);
  if (kind === 'output' || kind === 'reverse_charge') {
    const eras: readonly Rates[] = BEFORE_2018.includes(formLine.slice(-1)) ? OLD_RATES : VAT_RATE_ERAS;
    return unique(eras.flatMap(ROW[formLine.slice(0, 2)] ?? every));
  }
  // 0: the tax is what the bill says. 10000: the whole line is tax, as on a customs assessment.
  return [0, ...unique([...OLD_RATES, ...VAT_RATE_ERAS].flatMap(every)), 10000];
}

/** Null when a form knows the code, or when the company takes every code. */
export function refuseCodeOffTheForm(ctx: WorkspaceContext, input: { kind: string; rateBp: number; formLine: string }): Result | null {
  const boxes = BOXES[input.kind];
  if (boxes === undefined || getSetting<string>(ctx, TAX_CODE_CHECK_KEY) === 'accept') return null;
  const said = { kind: input.kind, rateBp: input.rateBp, formLine: input.formLine, setting: TAX_CODE_CHECK_KEY };
  if (!boxes.includes(input.formLine) && !(TAKEN[input.kind] ?? []).includes(input.formLine)) {
    return err('tax_code_not_on_form', {
      field: 'formLine',
      ...said,
      allowedFormLines: boxes,
      reason: `The official VAT form has no box ${input.formLine} a code of kind ${input.kind} can report in.`,
      hint: 'Use one of allowedFormLines, or another kind.',
    });
  }
  const rates = ratesFor(input.kind, input.formLine);
  if (rates.includes(input.rateBp)) return null;
  return err('tax_code_not_on_form', {
    field: 'rateBp',
    ...said,
    allowedRatesBp: rates,
    reason: rates.length === 1 ? `A code of kind ${input.kind} carries no tax, so its rate is 0.` : `${input.rateBp / 100} % is no rate of box ${input.formLine} (MWSTG Art. 25).`,
    hint: `Use one of allowedRatesBp (basis points). A rate of a law TILL does not know yet: a person sets ${TAX_CODE_CHECK_KEY} to accept.`,
  });
}
