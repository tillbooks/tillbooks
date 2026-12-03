/**
 * D240 (area 10): the additive columns of the PEOPLE half of E02 (`employee`, `absence`). Kept apart from
 * `schema.ts` (the claim half) so the two halves of the build never edit one list. Nullable or defaulted,
 * so every existing row reads as before.
 */

export const HR_PEOPLE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // US-E02.9 / US-E02.12 (sp-rep-approver, sp-emp-defaults): who approves the person's claims, and the cost
  // centre and project their lines take as a suggestion.
  { table: 'employee', column: 'approver_actor', ddl: 'approver_actor TEXT' },
  { table: 'employee', column: 'default_cost_center_id', ddl: 'default_cost_center_id TEXT' },
  { table: 'employee', column: 'default_project_id', ddl: 'default_project_id TEXT' },
  // US-E02.12 (sp-abs-halfday, sp-abs-open-end, sp-abs-hours): a half day, an absence with no end yet, hours.
  { table: 'absence', column: 'half_day', ddl: 'half_day TEXT' },
  { table: 'absence', column: 'open_end', ddl: 'open_end INTEGER NOT NULL DEFAULT 0' },
  { table: 'absence', column: 'hours_milli', ddl: 'hours_milli INTEGER' },
  { table: 'absence', column: 'cancelled_at', ddl: 'cancelled_at TEXT' },
];
