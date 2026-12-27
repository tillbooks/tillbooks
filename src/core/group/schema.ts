/**
 * A46 K1 (§3.3, §4.0): the group's own tables, declared in ONE list.
 *
 * These are the tables A46 creates, not doors of the old house. Every one carries `group_id TEXT NOT
 * NULL` and no `workspace_id` column (a row that names one company names it `company_workspace_id`,
 * never `workspace_id`), so today's tenant suites, which key by `workspace_id`, never take a group row
 * for a company row. `test/konzern/group-guard.test.mjs` introspects a fresh file and holds both
 * properties, and holds every table the SQL of `port.ts` names to this list.
 *
 * A new group table joins this list in the commit that creates it.
 *
 * The group's head row lives in `group_def`, not in a table called `group`: `group` is an SQL keyword,
 * and every generic walker of this file (backups, environment copies, the census) would have to quote it.
 */
export const GROUP_TABLES = [
  'group_def',
  'group_member',
  'group_history',
  'group_grant',
  'group_setting',
  'group_audit',
  'group_idempotency',
  // A46 K2 (§4.0 «K2 tables»): the Konzern chart, the mapping, the partner rows and the group rates.
  'group_account',
  'account_mapping',
  'ic_partner',
  'group_rate',
] as const;

export type GroupTable = (typeof GROUP_TABLES)[number];

/** The two group rights (§3.4). Neither is a workspace membership: granting one provisions no company. */
export const GROUP_RIGHTS = ['group.view', 'group.managers'] as const;
export type GroupRight = (typeof GROUP_RIGHTS)[number];

/** How a member enters the consolidation (US-A46.30). v1: `full` and `excluded`; the others need depth `statutory`. */
export const GROUP_METHODS = ['full', 'excluded'] as const;
export const GROUP_METHODS_LATER = ['proportional', 'equity'] as const;

/** "From the start of the group's books" (US-A46.28 Empty): stored as this date so the natural key has no NULL. */
export const GROUP_START = '0001-01-01';
