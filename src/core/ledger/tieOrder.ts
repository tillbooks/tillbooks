/**
 * THE ORDER OF LINES THAT TIE (owner, 26.12.2026).
 *
 * Several reads pick one line, account or cost centre of an entry where two are equal in amount: the account a journal
 * row names for a side, the cost centre that takes the rest Rappen of a discount or a supplier credit. They used to
 * take "the one booked first", by the place of the line in the table. A book does not record that place: a company
 * restored by 1.0.0-beta.7 to beta.11 holds the lines of an entry sorted by account, so the company and its copy
 * answered differently, and a Rappen went to another cost centre.
 *
 * THE RULE, ONCE: what ties on amount is decided by what a restore copies as data, never by a place and never by an
 * id. The lowest account number first, then the lowest cost centre code (a line without a cost centre before any
 * code), then the lowest tax code (a line without one first). Text is compared by code unit, the same in SQLite's
 * default order and here, so a read that sorts in SQL and one that sorts in memory agree.
 *
 * Reads only. What is posted stays as it is; only what is read or posted from now on follows the rule.
 */

export interface TieFields {
  /** The account's number. */
  number?: string | null;
  /** The cost centre's code; null or absent for a line without one. */
  costCentreCode?: string | null;
  taxCode?: string | null;
}

const text = (v: string | null | undefined): string => v ?? '';
const byUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Negative when `a` comes before `b` among lines that tie; zero when the rule cannot tell them apart. */
export function compareTie(a: TieFields, b: TieFields): number {
  return byUnit(text(a.number), text(b.number)) || byUnit(text(a.costCentreCode), text(b.costCentreCode)) || byUnit(text(a.taxCode), text(b.taxCode));
}

/**
 * The same rule as ORDER BY terms. Each argument is the SQL of one field, or null where the read has none; a grouped
 * read passes its group's columns. `COLLATE BINARY` pins the comparison whatever a column declares.
 */
export function tieOrderSql(fields: { number?: string | null; costCentreCode?: string | null; taxCode?: string | null }): string {
  const terms = [fields.number, fields.costCentreCode, fields.taxCode].filter((f): f is string => typeof f === 'string').map((f) => `COALESCE(${f}, '') COLLATE BINARY`);
  if (terms.length === 0) throw new Error('tieOrderSql: no field to order by');
  return terms.join(', ');
}
