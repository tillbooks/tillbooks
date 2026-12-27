/**
 * D282 points 10 to 12 (Lohn L2, Q00 "Shadow payroll", "The tables"): THE ONE SCHEMA FUNCTION OF THE IN-HOUSE
 * PAYROLL. Every in-house table is declared ONCE here as a column list; its live twin (in the book, written only
 * under `payroll.mode = inhouse` and by the switch) and its shadow twin (in the workspace's shadow FILE, written only
 * under `handoff`) are both rendered from that one list, so the two can never drift. The shadow rendering strips every
 * `REFERENCES` clause (SQLite has no foreign key across database files; r5 critic N1): a shadow row's reference into
 * the book is resolved by the shadow reads (`references.ts`) and flagged `reference_missing`, never enforced.
 *
 * Two tables exist only in the shadow file and have no live twin: `payroll_shadow_audit` (the A03 audit of a shadow
 * write, the same columns and hash chain as `audit_log`) and `payroll_shadow_replays` (the replay memo and key record
 * of a shadow verb, the shadow's `idempotency` and `idempotency_args`). A live write keeps the book's own.
 *
 * Every table is append-only (a BEFORE UPDATE and a BEFORE DELETE trigger raise), in both realms, the run drafts too: a
 * change of a draft is its next version (R-L74). Slice L2 declares the wage-type catalogue and the statutory overrides;
 * every later slice adds its tables here, twin included. The released runs (`LIVE_ONLY_TABLES`) have no twin: a
 * `handoff` book never holds one, so the shadow schema does not declare them.
 *
 * Pure: no store, no file. `shadowStore.ts` runs `shadowSchemaSql()` on the shadow connection, `realm.ts` runs
 * `liveSchemaSql()` on the book connection (and only in the live realm).
 */

/** One column: its name and its SQL type with constraints (a `REFERENCES` clause only on the live side). */
export interface InhouseColumn {
  readonly name: string;
  readonly sql: string;
}

/** One in-house table pair: the logical name, its columns, and its table-level constraints. */
export interface InhouseTable {
  /** The logical name: the live table is `payroll_<name>`, its twin `payroll_shadow_<name>`. */
  readonly name: string;
  readonly columns: readonly InhouseColumn[];
  readonly constraints: readonly string[];
  /** Columns that name a book row, with the book table each names (for `reference_missing`). */
  readonly bookRefs: readonly { readonly column: string; readonly table: string; readonly by: 'id' | 'number' }[];
}

const col = (name: string, sql: string): InhouseColumn => ({ name, sql });

/** L6 (US-Q04.51), what a pension fund notified for a person, of a year: its contributions, or the insured wage. */
const PENSION_COLUMNS: readonly InhouseColumn[] = ['insured_year_minor', 'employee_year_minor', 'employer_year_minor'].map((name) => col(name, `INTEGER CHECK (${name} IS NULL OR ${name} >= 0)`));

/** L6, of the kind `bvg_not_insured`: why the person needs no pension fund (BVV 2 Art. 1j). */
const GROUND_COLUMN: InhouseColumn = col('ground', "TEXT CHECK (ground IS NULL OR ground IN ('fixed_term','exempt'))");

/** The columns a draft line and a line of a released run share (US-Q04.38): one amount and what it was computed from. */
const RUN_LINE_COLUMNS: readonly InhouseColumn[] = [
  col('position', 'INTEGER NOT NULL'),
  col('employee_id', 'TEXT NOT NULL REFERENCES employee(id)'),
  col('employment', 'INTEGER CHECK (employment IS NULL OR employment BETWEEN 1 AND 9)'),
  // The last two are the lines of L5 and L6.
  col('origin', "TEXT NOT NULL CHECK (origin IN ('basis','recurring','entry','deduction','employer'))"),
  col('source_id', 'TEXT'),
  // Of a correction: the released line this one takes back (minus old).
  col('reverses_line_id', 'TEXT'),
  col('wagetype_id', 'TEXT'),
  col('wagetype_number', 'TEXT'),
  col('label', 'TEXT'),
  col('line_kind', "TEXT NOT NULL CHECK (line_kind IN ('cash','in_kind','flat_allowance'))"),
  col('from_day', 'TEXT'),
  col('to_day', 'TEXT'),
  col('rate_minor', 'INTEGER'),
  col('share_num', 'INTEGER'),
  col('share_den', 'INTEGER'),
  col('amount_minor', 'INTEGER NOT NULL'),
  col('account_number', 'TEXT'),
  col('cost_center_id', 'TEXT REFERENCES cost_center(id)'),
  col('project_id', 'TEXT REFERENCES project(id)'),
  col('phase_id', 'TEXT REFERENCES project_phase(id)'),
  col('reference_missing', 'INTEGER NOT NULL DEFAULT 0 CHECK (reference_missing IN (0,1))'),
  // R-L39: written by L5 under `payroll.catchup_shortfall = as_negative_net`; 0 until then.
  col('catchup_as_negative_net', 'INTEGER NOT NULL DEFAULT 0 CHECK (catchup_as_negative_net IN (0,1))'),
];

const RUN_LINE_REFS: InhouseTable['bookRefs'] = [
  { column: 'employee_id', table: 'employee', by: 'id' },
  { column: 'account_number', table: 'account', by: 'number' },
  { column: 'cost_center_id', table: 'cost_center', by: 'id' },
  { column: 'project_id', table: 'project', by: 'id' },
  { column: 'phase_id', table: 'project_phase', by: 'id' },
];

/** The sums of a calculation (US-Q04.37): the gross wage, the deductions, the net to pay, the employer's cost on top. */
const RUN_SUM_COLUMNS: readonly InhouseColumn[] = ['gross_minor', 'deductions_minor', 'net_minor', 'employer_minor'].map((n) => col(n, 'INTEGER'));

/**
 * The in-house tables (Q00 "The tables"): the wage-type catalogue and the statutory overrides (L2), the insurer
 * contracts, person pay and the year opening (L3), the imported year values and the run drafts (L4).
 */
export const INHOUSE_TABLES: readonly InhouseTable[] = Object.freeze([
  {
    name: 'wagetypes',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('number', 'TEXT NOT NULL'),
      col('version', 'INTEGER NOT NULL'),
      col('name', 'TEXT NOT NULL'),
      col('kind', "TEXT NOT NULL CHECK (kind IN ('cash','in_kind','flat_allowance'))"),
      col('ahv', 'INTEGER NOT NULL CHECK (ahv IN (0,1))'),
      col('alv', 'INTEGER NOT NULL CHECK (alv IN (0,1))'),
      col('uvg', 'INTEGER NOT NULL CHECK (uvg IN (0,1))'),
      col('fak', 'INTEGER NOT NULL CHECK (fak IN (0,1))'),
      col('ktg', 'INTEGER NOT NULL CHECK (ktg IN (0,1))'),
      col('qst', 'INTEGER NOT NULL CHECK (qst IN (0,1))'),
      // BVG is a list per insurer contract (Swissdec 6.0.1 §5.1.2): 'all', 'none' or a JSON array of contract ids.
      col('bvg', 'TEXT NOT NULL'),
      col('la_ziffer', 'TEXT'),
      col('qst_category', 'TEXT'),
      col('run_kind', 'TEXT'),
      col('in_kind_rule', 'TEXT'),
      col('account_number', 'TEXT NOT NULL'),
      col('cost_center_id', 'TEXT REFERENCES cost_center(id)'),
      col('project_id', 'TEXT REFERENCES project(id)'),
      col('phase_id', 'TEXT REFERENCES project_phase(id)'),
      col('seeded', 'INTEGER NOT NULL DEFAULT 0'),
      col('retired', 'INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1))'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: ['UNIQUE (workspace_id, number, version)'],
    bookRefs: [
      { column: 'account_number', table: 'account', by: 'number' },
      { column: 'cost_center_id', table: 'cost_center', by: 'id' },
      { column: 'project_id', table: 'project', by: 'id' },
      { column: 'phase_id', table: 'project_phase', by: 'id' },
    ],
  },
  {
    name: 'statutory_values',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('key', 'TEXT NOT NULL'),
      col('year', 'INTEGER NOT NULL'),
      col('valid_from', 'TEXT NOT NULL'),
      col('canton', 'TEXT'),
      col('value', 'TEXT NOT NULL'),
      col('note', 'TEXT NOT NULL'),
      col('source', 'TEXT'),
      col('file_id', 'TEXT REFERENCES stored_file(id)'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [],
    bookRefs: [{ column: 'file_id', table: 'stored_file', by: 'id' }],
  },
  {
    // L3 (US-Q04.31): a contract (dated versions of one `contract_id`), its rates of a year, and a person's link to it.
    name: 'insurers',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('record', "TEXT NOT NULL CHECK (record IN ('contract','rates','link'))"),
      col('contract_id', 'TEXT NOT NULL'),
      col('kind', "TEXT CHECK (kind IS NULL OR kind IN ('ausgleichskasse','fak','uvg','uvgz','ktg','bvg'))"),
      col('name', 'TEXT'),
      col('contract_number', 'TEXT'),
      col('employee_id', 'TEXT REFERENCES employee(id)'),
      col('code', 'TEXT'),
      col('year', 'INTEGER'),
      col('rates_json', 'TEXT'),
      col('valid_from', 'TEXT NOT NULL'),
      col('valid_to', 'TEXT'),
      col('replaces_id', 'TEXT'),
      col('withdrawn', 'INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0,1))'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [
      'UNIQUE (workspace_id, replaces_id)',
      "CHECK (record <> 'contract' OR (kind IS NOT NULL AND name IS NOT NULL))",
      "CHECK (record <> 'rates' OR (year IS NOT NULL AND rates_json IS NOT NULL))",
      "CHECK (record <> 'link' OR employee_id IS NOT NULL)",
    ],
    bookRefs: [{ column: 'employee_id', table: 'employee', by: 'id' }],
  },
  {
    // L3 (US-Q04.30, .32 to .35): one dated statement about a person's pay per row, never a `payroll_profile` version.
    // The CHECK names the kinds of later slices too (holiday percent L10, KTG wait L8), so they need no rebuild.
    name: 'person_pay',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('employee_id', 'TEXT NOT NULL REFERENCES employee(id)'),
      col('kind', "TEXT NOT NULL CHECK (kind IN ('basis','recurring','ahv_waiver','small_wage','apprentice','family_member','other_jobs','bvg_plan','bvg_not_insured','holiday_pct','ktg_wait'))"),
      // The employment of a basis, a recurring item or an apprentice contract; null for a statement about the person.
      col('employment', 'INTEGER CHECK (employment IS NULL OR employment BETWEEN 1 AND 9)'),
      col('item_id', 'TEXT'),
      col('valid_from', 'TEXT NOT NULL'),
      col('valid_to', 'TEXT'),
      col('basis', "TEXT CHECK (basis IS NULL OR basis IN ('monthly','hourly'))"),
      col('direction', "TEXT CHECK (direction IS NULL OR direction IN ('addition','deduction'))"),
      col('label', 'TEXT'),
      col('wagetype_number', 'TEXT'),
      col('account_number', 'TEXT'),
      col('amount_minor', 'INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0)'),
      col('pct', 'TEXT'),
      col('days', 'INTEGER'),
      col('flag', 'INTEGER CHECK (flag IS NULL OR flag IN (0,1))'),
      col('plan', 'TEXT'),
      ...PENSION_COLUMNS,
      GROUND_COLUMN,
      col('contract_id', 'TEXT'),
      col('cost_center_id', 'TEXT REFERENCES cost_center(id)'),
      col('project_id', 'TEXT REFERENCES project(id)'),
      col('phase_id', 'TEXT REFERENCES project_phase(id)'),
      // The day the person declared a waiver or a request, and the payment day that decided whether it was in time.
      col('declared_on', 'TEXT'),
      col('deadline_on', 'TEXT'),
      col('origin', "TEXT NOT NULL DEFAULT 'entry' CHECK (origin IN ('entry','year_open'))"),
      // The waiver a year opening carried over: a carried row stands only while that row stands.
      col('carried_from', 'TEXT'),
      col('replaces_id', 'TEXT'),
      col('withdrawn', 'INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0,1))'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [
      // A row is corrected or ended once; the next correction names the newer row.
      'UNIQUE (workspace_id, replaces_id)',
      "CHECK (kind <> 'basis' OR (basis IS NOT NULL AND amount_minor IS NOT NULL AND employment IS NOT NULL))",
      "CHECK (kind <> 'recurring' OR (item_id IS NOT NULL AND direction IS NOT NULL AND amount_minor IS NOT NULL AND employment IS NOT NULL))",
    ],
    bookRefs: [
      { column: 'employee_id', table: 'employee', by: 'id' },
      { column: 'account_number', table: 'account', by: 'number' },
      { column: 'cost_center_id', table: 'cost_center', by: 'id' },
      { column: 'project_id', table: 'project', by: 'id' },
      { column: 'phase_id', table: 'project_phase', by: 'id' },
    ],
  },
  {
    // L3 (US-Q04.42): one row per confirmation of a payroll year: the values confirmed, as they stood.
    name: 'years',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('year', 'INTEGER NOT NULL'),
      col('confirmed_json', 'TEXT NOT NULL'),
      col('waivers_carried', 'INTEGER NOT NULL DEFAULT 0 CHECK (waivers_carried >= 0)'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [],
    bookRefs: [],
  },
  {
    // L4 (US-Q05.9): the year values of the provider before TILL. One `file` row holds the file as it came, its digest and
    // the column map; one `person` row per person names it in `import_id`. A new import replaces a `file` row.
    name: 'ytd',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('record', "TEXT NOT NULL CHECK (record IN ('file','person'))"),
      col('import_id', 'TEXT NOT NULL'),
      col('year', 'INTEGER NOT NULL'),
      col('through_month', 'TEXT NOT NULL'),
      col('employee_id', 'TEXT REFERENCES employee(id)'),
      col('gross_minor', 'INTEGER'),
      col('ahv_base_minor', 'INTEGER'),
      col('deductions_minor', 'INTEGER'),
      // Further year values the file carries (ALV, UVG, BVG and QST base), for the slices that compute with them.
      col('values_json', 'TEXT'),
      col('file_name', 'TEXT'),
      col('content_base64', 'TEXT'),
      col('sha256', 'TEXT NOT NULL'),
      col('column_map_json', 'TEXT'),
      col('replaces_id', 'TEXT'),
      col('withdrawn', 'INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0,1))'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [
      'UNIQUE (workspace_id, replaces_id)',
      'UNIQUE (workspace_id, import_id, employee_id)',
      "CHECK (record <> 'person' OR (employee_id IS NOT NULL AND gross_minor IS NOT NULL AND ahv_base_minor IS NOT NULL AND deductions_minor IS NOT NULL))",
      "CHECK (record <> 'file' OR withdrawn = 1 OR (content_base64 IS NOT NULL AND column_map_json IS NOT NULL))",
    ],
    bookRefs: [{ column: 'employee_id', table: 'employee', by: 'id' }],
  },
  {
    // L4 (US-Q04.36, R-L74): a run before its release. One row per step: a change is the next version, so who changed
    // what, when, from which value to which stays readable.
    name: 'run_drafts',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('draft_id', 'TEXT NOT NULL'),
      col('version', 'INTEGER NOT NULL CHECK (version >= 1)'),
      col('step', "TEXT NOT NULL CHECK (step IN ('created','calculated','reviewed','released','discarded'))"),
      col('run_month', 'TEXT NOT NULL'),
      col('run_kind', "TEXT NOT NULL CHECK (run_kind IN ('regular','correction'))"),
      // The released run this draft corrects (kind correction) or takes the place of (a reopened month).
      col('corrects_run_id', 'TEXT'),
      col('reopens_run_id', 'TEXT'),
      // What a person entered (one-off lines, people left out).
      col('inputs_json', 'TEXT NOT NULL'),
      // The calculation: everything it read, frozen (US-Q02.20). A reviewed or released row names it.
      col('record_json', 'TEXT'),
      col('calculated_id', 'TEXT'),
      ...RUN_SUM_COLUMNS,
      col('run_id', 'TEXT'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [
      'UNIQUE (workspace_id, draft_id, version)',
      "CHECK (step <> 'calculated' OR (record_json IS NOT NULL AND gross_minor IS NOT NULL AND net_minor IS NOT NULL))",
      "CHECK (step NOT IN ('reviewed','released') OR calculated_id IS NOT NULL)",
      "CHECK ((step = 'released') = (run_id IS NOT NULL))",
    ],
    bookRefs: [],
  },
  {
    name: 'run_draft_lines',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      // The `calculated` row of `run_drafts` the line belongs to.
      col('calculated_id', 'TEXT NOT NULL'),
      ...RUN_LINE_COLUMNS,
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: ['UNIQUE (workspace_id, calculated_id, position)'],
    bookRefs: RUN_LINE_REFS,
  },
] as InhouseTable[]);

/**
 * What a company may decide about the contributions of a year, by column of `payroll_year_choices`: the setting is
 * `payroll.<column>`, its values are these (`test/payroll/lohn-l5-year-choices.test.mjs` holds the two together).
 */
export const YEAR_CHOICES = Object.freeze({
  alv_ceiling_method: ['cumulative', 'monthly'],
  small_wage_rule: ['agreed_year', 'when_crossed'],
  small_wage_catchup: ['month_crossed', 'year_end'],
  catchup_shortfall: ['claim', 'as_negative_net'],
  household_employer: ['off', 'on'],
  culture_employer: ['off', 'on'],
  refund_order: ['newest_first', 'oldest_first'],
  fund_change_in_month: ['ask', 'last_day', 'first_day'],
  bvg_part_month: ['on_the_15th', 'days', 'full_month'],
  bvg_wage_change: ['from_change', 'next_january'],
  bvg_own_credits: ['off', 'on'],
} as const);
export type YearChoiceColumn = keyof typeof YEAR_CHOICES;

/** The choices L6 added to a table that stood: a row from before reads the default. */
const CHOICES_SINCE_L6: readonly YearChoiceColumn[] = ['bvg_part_month', 'bvg_wage_change', 'bvg_own_credits'];
const choiceColumn = (name: YearChoiceColumn): InhouseColumn => {
  const values: readonly string[] = YEAR_CHOICES[name];
  return col(name, `TEXT NOT NULL ${CHOICES_SINCE_L6.includes(name) ? `DEFAULT '${values[0]}' ` : ''}CHECK (${name} IN (${values.map((v) => `'${v}'`).join(',')}))`);
};

/** The columns that joined a table after its slice, by table: a book or a trial payroll file from before lacks them. */
const JOINED_COLUMNS: Readonly<Record<string, readonly { readonly column: InhouseColumn; readonly reads: string }[]>> = {
  person_pay: [...PENSION_COLUMNS, GROUND_COLUMN].map((column) => ({ column, reads: 'NULL' })),
  year_choices: CHOICES_SINCE_L6.map((name) => ({ column: choiceColumn(name), reads: `'${YEAR_CHOICES[name][0]}'` })),
};

/** What a stored table lacks of today's shape, and as what a row from before reads it. `table`: without the realm's prefix. */
export function columnsMissing(db: { pragma(source: string): unknown }, table: string, stored: string): { readonly name: string; readonly ddl: string; readonly reads: string }[] {
  const joined = JOINED_COLUMNS[table] ?? [];
  if (joined.length === 0) return [];
  const held = new Set((db.pragma(`table_info(${stored})`) as { name: string }[]).map((c) => c.name));
  return held.size === 0 ? [] : joined.filter((j) => !held.has(j.column.name)).map(({ column, reads }) => ({ name: column.name, ddl: `ALTER TABLE ${stored} ADD COLUMN ${column.name} ${stripReferences(column.sql)}`, reads }));
}

/**
 * L4 (US-Q04.36): the released runs, written once by `payroll_run_release` and never changed. Live only (Q00 "The
 * tables"): the shadow has no such table, so no run of a `handoff` book can be released, by any path.
 */
export const LIVE_ONLY_TABLES: readonly InhouseTable[] = Object.freeze([
  {
    name: 'runs',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('run_month', 'TEXT NOT NULL'),
      col('run_kind', "TEXT NOT NULL CHECK (run_kind IN ('regular','correction'))"),
      col('draft_id', 'TEXT NOT NULL'),
      col('calculated_id', 'TEXT NOT NULL REFERENCES payroll_run_drafts(id)'),
      col('corrects_run_id', 'TEXT REFERENCES payroll_runs(id)'),
      // A reopened month: this run takes the place of the one named, which was neither posted nor paid.
      col('replaces_run_id', 'TEXT REFERENCES payroll_runs(id)'),
      col('record_json', 'TEXT NOT NULL'),
      ...RUN_SUM_COLUMNS.map((c) => col(c.name, 'INTEGER NOT NULL')),
      col('reviewed_by', 'TEXT NOT NULL'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: [
      'UNIQUE (workspace_id, draft_id)',
      'UNIQUE (workspace_id, replaces_run_id)',
      "CHECK ((run_kind = 'correction') = (corrects_run_id IS NOT NULL))",
    ],
    bookRefs: [],
  },
  {
    name: 'run_lines',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('run_id', 'TEXT NOT NULL REFERENCES payroll_runs(id)'),
      ...RUN_LINE_COLUMNS,
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: ['UNIQUE (workspace_id, run_id, position)'],
    bookRefs: RUN_LINE_REFS,
  },
  {
    // L5 (paper 5, slice B): the company's choices a year is settled with. The first release of the year writes a row, a
    // person's change is the next one, and the newest counts for the whole year.
    name: 'year_choices',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('year', 'INTEGER NOT NULL'),
      ...Object.keys(YEAR_CHOICES).map((name) => choiceColumn(name as YearChoiceColumn)),
      col('origin', "TEXT NOT NULL CHECK (origin IN ('first_release','person'))"),
      col('run_id', 'TEXT REFERENCES payroll_runs(id)'),
      col('reason', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: ["CHECK ((origin = 'first_release') = (run_id IS NOT NULL))"],
    bookRefs: [],
  },
  {
    // L7: the rows of the book a run was posted and paid as. The kinds of the pay step stand in the CHECK already.
    name: 'run_links',
    columns: [
      col('id', 'TEXT PRIMARY KEY'),
      col('workspace_id', 'TEXT NOT NULL REFERENCES workspace(id)'),
      col('run_id', 'TEXT NOT NULL REFERENCES payroll_runs(id)'),
      col('kind', "TEXT NOT NULL CHECK (kind IN ('journal','pay_request','pay','answer'))"),
      col('target_id', 'TEXT NOT NULL'),
      // Of a payment: the runs it covers, and what was said about other payments of the month. An answer nothing was paid with stands alone.
      col('payment_json', 'TEXT'),
      col('created_by', 'TEXT NOT NULL'),
      col('created_at', 'TEXT NOT NULL'),
    ],
    constraints: ['UNIQUE (workspace_id, kind, target_id)'],
    bookRefs: [],
  },
] as InhouseTable[]);

/** Every table of the live realm: the twins' live side and the live-only ones. */
export const LIVE_TABLES: readonly InhouseTable[] = Object.freeze([...INHOUSE_TABLES, ...LIVE_ONLY_TABLES]);

/** The live (book) table name of a logical table. */
export const liveName = (name: string): string => `payroll_${name}`;
/** The shadow (file) table name of a logical table. */
export const shadowName = (name: string): string => `payroll_shadow_${name}`;

/** The shadow-only tables (no live twin). */
export const SHADOW_AUDIT_TABLE = 'payroll_shadow_audit';
export const SHADOW_REPLAYS_TABLE = 'payroll_shadow_replays';

// The DDL carries no `IF NOT EXISTS`: the shadow store and the realm create only the tables a connection lacks
// (`shadowStore.ts`, `realm.ts`), and the payroll door lint reads each literal table name below.
const SHADOW_AUDIT_SQL = `
CREATE TABLE payroll_shadow_audit (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  entity_kind  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  action       TEXT NOT NULL,
  actor        TEXT,
  at           TEXT NOT NULL,
  prev_hash    TEXT,
  hash         TEXT NOT NULL
);`;
const SHADOW_REPLAYS_SQL = `
CREATE TABLE payroll_shadow_replays (
  workspace_id TEXT NOT NULL,
  verb         TEXT NOT NULL,
  idem_key     TEXT NOT NULL,
  args_json    TEXT NOT NULL,
  answer_json  TEXT NOT NULL,
  at           TEXT NOT NULL,
  PRIMARY KEY (workspace_id, verb, idem_key)
);`;

/** Strip every `REFERENCES <table>(<col>)` clause (with its optional ON ... actions) from a column's SQL. */
export function stripReferences(sql: string): string {
  return sql.replace(/\s+REFERENCES\s+\w+\s*\([^)]*\)(\s+ON\s+(DELETE|UPDATE)\s+(CASCADE|RESTRICT|NO ACTION|SET NULL|SET DEFAULT))*/gi, '').trim();
}

function appendOnlyTriggers(table: string): string {
  return `
CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`;
}

function tableSql(t: InhouseTable, realm: 'live' | 'shadow'): string {
  const name = realm === 'live' ? liveName(t.name) : shadowName(t.name);
  const cols = t.columns.map((c) => `  ${c.name} ${realm === 'live' ? c.sql : stripReferences(c.sql)}`);
  const body = [...cols, ...t.constraints.map((c) => `  ${c}`)].join(',\n');
  return `CREATE TABLE ${name} (\n${body}\n);${appendOnlyTriggers(name)}`;
}

/**
 * The kinds of `person_pay` stand in a CHECK, which SQLite changes only with the table: one from before «not insured» is made again with every
 * row and its rowid. Told by the CHECK itself, so a table of today is left alone. In the caller's transaction, after `columnsMissing`.
 */
export function renewPersonPay(db: { prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] }; exec(sql: string): unknown; pragma(source: string): unknown }, realm: 'live' | 'shadow'): void {
  const table = INHOUSE_TABLES.find((t) => t.name === 'person_pay')!;
  const name = realm === 'live' ? liveName(table.name) : shadowName(table.name);
  const stored = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string } | undefined;
  if (stored === undefined || stored.sql.includes("'bvg_not_insured'")) return;
  const columns = (db.pragma(`table_info(${name})`) as { name: string }[]).map((c) => c.name).join(', ');
  const rows = (): string => JSON.stringify(db.prepare(`SELECT rowid AS at, ${columns} FROM ${name} ORDER BY rowid`).all());
  const before = rows();
  db.exec(`CREATE TABLE ${name}_staging AS SELECT rowid AS staged_at, ${columns} FROM ${name}`);
  db.exec(`DROP TABLE ${name}`);
  db.exec(tableSql(table, realm));
  db.exec(`INSERT INTO ${name} (rowid, ${columns}) SELECT staged_at, ${columns} FROM ${name}_staging ORDER BY staged_at`);
  db.exec(`DROP TABLE ${name}_staging`);
  if (rows() !== before) throw new Error(`the renewal of ${name} changed a row`);
}

/** One shadow table and its DDL (table plus append-only triggers). */
export interface TableDdl {
  readonly name: string;
  readonly sql: string;
}

/** The DDL of every shadow table, one entry per table (the twins and the two shadow-only tables). */
export function shadowTablesDdl(): TableDdl[] {
  return [
    ...INHOUSE_TABLES.map((t) => ({ name: shadowName(t.name), sql: tableSql(t, 'shadow') })),
    { name: SHADOW_AUDIT_TABLE, sql: `${SHADOW_AUDIT_SQL}${appendOnlyTriggers(SHADOW_AUDIT_TABLE)}` },
    { name: SHADOW_REPLAYS_TABLE, sql: `${SHADOW_REPLAYS_SQL}${appendOnlyTriggers(SHADOW_REPLAYS_TABLE)}` },
  ];
}

/** The DDL of every shadow table (the twins and the two shadow-only tables), for the shadow connection only. */
export function shadowSchemaSql(): string {
  return shadowTablesDdl().map((t) => t.sql).join('\n');
}

/** The DDL of every live in-house table, one entry per table, for the book connection in the live realm only. */
export function liveTablesDdl(): TableDdl[] {
  return LIVE_TABLES.map((t) => ({ name: liveName(t.name), sql: tableSql(t, 'live') }));
}

/** The shadow tables a shadow file holds, derived from the schema function (never typed): twins and shadow-only. */
export function shadowTableNames(): string[] {
  return [...INHOUSE_TABLES.map((t) => shadowName(t.name)), SHADOW_AUDIT_TABLE, SHADOW_REPLAYS_TABLE].sort();
}

/** The live in-house tables, derived from the schema function. */
export function liveTableNames(): string[] {
  return LIVE_TABLES.map((t) => liveName(t.name)).sort();
}
