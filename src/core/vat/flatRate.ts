/**
 * TAXED BY A FLAT RATE (US-A05.16, step 1): the ONE place that says which methods tax the gross turnover at a rate the ESTV
 * granted and deduct no input tax (MWSTG Art. 37 Abs. 1 to 3 the Saldosteuersatz, Abs. 5 the Pauschalsteuersatz).
 *
 * `pauschal` is no value a book can hold yet, so today this answers exactly what `method === 'saldo'` answered. A bare
 * comparison with a method value outside this file is refused by `test/vat/verwaltung/flat-rate-predicate.test.mjs`: a place that
 * does not know a new value would read it as «not Saldo» and deduct input tax.
 */
export const FLAT_RATE_METHODS = ['saldo', 'pauschal'] as const;

/** The type names the one value a book can hold; `pauschal` joins it with the value (US-A05.16, step 2). */
export function taxedByFlatRate(method: unknown): method is 'saldo' {
  return (FLAT_RATE_METHODS as readonly unknown[]).includes(method);
}
