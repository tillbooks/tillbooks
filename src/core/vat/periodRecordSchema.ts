/**
 * A07 US-A07.16 (vat-proof, 23.12.2026): a VAT period as a record of the shared entity registry (`vat_period`), so
 * the receipt of the ESTV hangs on it through E00's own `files_link`. Its own leaf file (no imports) so
 * `store/schema.ts` can concatenate it without loading the VAT engine (the `dueExtensionSchema.ts` precedent).
 *
 * A VIEW, NEVER A TABLE: a period is a fact of the calendar, computed when read (`filingPeriodsOfYear`), and stays
 * so. A stored row would be a second place that says which periods exist. The view gives the registry the one thing
 * it asks of a kind: does this record exist in this workspace.
 *
 * THE ID CARRIES THE WORKSPACE (`<workspace id>:<label>`): «2026-Q3» exists in every company, and an id that means
 * another record in the next workspace is what §H-TENANT forbids. `vat_periods` hands it out as `recordId`.
 */

/** From the first MWST year (1995, `MWST_FIRST_YEAR`) to 2099: the months, quarters, halves and years a return is filed for. */
export const VAT_PERIOD_RECORD_SCHEMA_SQL = `
CREATE VIEW IF NOT EXISTS vat_filing_period_record AS
WITH RECURSIVE mwst_year(y) AS (
  SELECT 1995 UNION ALL SELECT y + 1 FROM mwst_year WHERE y < 2099
), part(p) AS (VALUES ('Q1'), ('Q2'), ('Q3'), ('Q4'), ('H1'), ('H2'), ('Y'),
  ('M01'), ('M02'), ('M03'), ('M04'), ('M05'), ('M06'), ('M07'), ('M08'), ('M09'), ('M10'), ('M11'), ('M12'))
SELECT w.id || ':' || mwst_year.y || '-' || part.p AS id,
       w.id AS workspace_id,
       mwst_year.y || '-' || part.p AS period_label
  FROM workspace w, mwst_year, part;
`;

/** The id of a period's record in the entity registry. */
export function vatPeriodRecordId(workspaceId: string, label: string): string {
  return `${workspaceId}:${label}`;
}
