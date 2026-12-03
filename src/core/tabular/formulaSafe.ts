/**
 * CSV injection (CWE-1236), one rule for every hand-written CSV cell writer in the engine: a text a spreadsheet would
 * read as a formula (a lead of = + - @ tab or CR) gets a leading apostrophe. A plain number (an integer Rappen amount,
 * or a decimal franc amount such as "-18.40") is never a formula and stays as it is. The caller quotes afterwards.
 * The same rule as the Studio's `app/src/lib/csv.ts` `csvCell` and the engine's `sales/salesOrders.ts` `csvCell`.
 */
export function formulaSafe(text: string): string {
  return /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text;
}
