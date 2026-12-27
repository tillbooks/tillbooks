/**
 * A rule that cannot work is refused when it is saved or switched on, not at 03:00 when nobody reads the answer. Only what is
 * certain is refused: an input the boundary asks for and the rule cannot give, or a condition that never holds because it
 * reads fields neither the event nor the record can have. An input the event's verb does not declare counts as one it never
 * has: a wrong name is far likelier than an integration that sends its own. A value that comes from the event may still be
 * missing at the time; that stays the run's to say.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { INTERPOLATION } from './condition.js';
import { automationEventRows, isScheduleEvent } from './events.js';

/** What a verb's boundary schema says of its top level. */
export interface VerbInputs {
  /** What the boundary itself refuses when it is not there; empty for a verb that judges its input itself. */
  readonly required: readonly string[];
  readonly properties: readonly string[];
}

interface Clause {
  readonly field: string;
  readonly op: string;
}

/** Handed over by `src/api/registry.ts` at module load, as the write verbs are (`registerWriteActions`). */
let inputsOf: ReadonlyMap<string, VerbInputs> = new Map();

export function registerVerbInputs(verbs: ReadonlyMap<string, VerbInputs>): void {
  inputsOf = verbs;
}

/** The run fills these two itself (`fire.ts`). */
const FILLED_BY_THE_RUN: ReadonlySet<string> = new Set(['workspaceId', 'idempotencyKey']);

/** What a cadence event says of itself (`tick.ts`). */
const SCHEDULE_FIELDS: ReadonlySet<string | undefined> = new Set([undefined, 'dueAt', 'ruleId']);

/** Judged over every verb that emits the event: what one of them can give, the event can have. */
function fieldProblem(ctx: WorkspaceContext, event: string, field: string): 'no_such_field' | 'no_own_field' | undefined {
  const rows = automationEventRows(event);
  // Unknown here, or raised by a plugin alone: nobody can say what it carries.
  if (rows.length === 0 || rows.some((row) => row.emittedBy === '' && row.part === undefined)) return undefined;
  const [root, first] = field.split('.');
  if (root === 'custom') {
    const known = ctx.store.db
      .prepare('SELECT DISTINCT entity_kind FROM custom_field_def WHERE workspace_id = ? AND key = ?')
      .pluck()
      .all(ctx.workspaceId, field.slice('custom.'.length));
    return rows.some((row) => (row.anyKind === true ? known.length > 0 : known.includes(row.entityKind))) ? undefined : 'no_own_field';
  }
  if (isScheduleEvent(event)) return root === 'schedule' && SCHEDULE_FIELDS.has(first) ? undefined : 'no_such_field';
  if (root === 'result' || rows.some((row) => row.part === root)) return undefined;
  if (root !== 'input') return 'no_such_field';
  // An event no single verb emits, or one act on several records, builds its input itself.
  const has = rows.some((row) => {
    const inputs = row.emittedBy === '' || row.eachOf !== undefined ? undefined : inputsOf.get(row.emittedBy);
    return first === undefined || inputs === undefined || inputs.properties.includes(first);
  });
  return has ? undefined : 'no_such_field';
}

/** Does a clause fail for certain on a field that is never there? Only `ne` and `empty` hold on it: nothing there is not `null` either. */
const failsOnNothing = ({ op }: Clause): boolean => op !== 'ne' && op !== 'empty';

/** Is an input the boundary asks for certain to be missing when the rule runs? */
function isMissing(ctx: WorkspaceContext, event: string, value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  // Text around the places always gives a text; places alone give nothing when every one of them is never there.
  if (typeof value !== 'string' || automationEventRows(event).length === 0 || value.replace(INTERPOLATION, '') !== '') return false;
  // A template reads the event, never the record's own fields.
  return [...value.matchAll(INTERPOLATION)].every(([, path = '']) => path.split('.')[0] === 'custom' || fieldProblem(ctx, event, path) !== undefined);
}

/** Why a rule of this shape can never work, or undefined. The shape itself has been judged before. */
export function neverWorks(ctx: WorkspaceContext, rule: { event: string; condition: unknown; tool: string; template: Record<string, unknown> }): Result | undefined {
  const missing = (inputsOf.get(rule.tool)?.required ?? []).filter((name) => !FILLED_BY_THE_RUN.has(name) && isMissing(ctx, rule.event, rule.template[name]));
  if (missing.length > 0) return err('action_input_missing', { tool: rule.tool, missing });
  const { all, any } = (rule.condition ?? {}) as { all?: Clause[]; any?: Clause[] };
  const dead = (all ?? any ?? []).flatMap((clause) => {
    const reason = failsOnNothing(clause) ? fieldProblem(ctx, rule.event, clause.field) : undefined;
    return reason === undefined ? [] : [{ reason, field: clause.field }];
  });
  // One dead clause ends an «all»; an «any» only ends when every clause is dead.
  return dead[0] !== undefined && (all !== undefined || dead.length === any?.length) ? err('invalid_condition', dead[0]) : undefined;
}
