/**
 * THE ORIGIN GATE (G24 US-G24.46, slice K6b; rulings R33, R36, R38, R40, R43, R44, R46).
 *
 * The verbs that take caller-named lines admit only the origins that reach them today (D278), each bound to the input
 * it sends today; every other origin answers `origin_not_admitted` before any read or write. The check runs INSIDE the
 * verb (`gateOrigins` wraps `run` and `runAsync` of every def this table names), so every route that reaches the verb
 * meets it: `getAction(name).run`, an `ACTIONS` lookup, `runGoverned`, `governedRun`, `registryWrite`, an
 * `ActionInvoker`, `handleRest`, `callTool`, `call_tool` and a Vorschlag replay. The same judge runs at FILING
 * (`enqueueDraftedAction`'s first statements, and `runGovernedInner`'s first statement), so a call the gate would
 * refuse is refused, never filed.
 *
 * `origin_not_admitted` is an authority rule on the Fixed list, not a setting: a setting that let an origin outside
 * today's set post caller-named lines would be a door around the door (D306). The admitted set is today's, so no line
 * that posts today is refused.
 *
 * The table is keyed by verb and lives here, in `api/`, so no bank file is edited (lane note N3).
 */
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceContext } from '../core/context.js';
import { approvingActionIds } from '../core/agent/approving.js';
import { bindOriginAdmission, boundInput, isMintedOrigin, isRetiredOrigin, parseOriginRecord, seatOrigin } from '../core/origin.js';
import type { AdmissionPhase, DispatchOrigin, DispatchOriginKind, ScheduledStepId } from '../core/origin.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import { dauerbuchungDirectPostAdmits, dauerbuchungFilingAdmits, dauerbuchungReleaseAdmits } from '../core/ledger/vorlageSchedule.js';
import { autobookKey, autobookRequiresBeleg } from '../core/banking/autobook.js';
import { readBankTxnDetail } from '../core/banking/bankLines.js';
import type { BankTxnRow } from '../core/banking/bankLines.js';
import { fullLadderWhereRuleSpeaks, ruleRungAlone, ruleRungContext } from '../core/banking/bankProposals.js';
import { readLiveRule } from '../core/banking/bankStandards.js';
import { receiptExpected } from '../core/banking/belegEvidence.js';
import { assignmentVerdict } from '../core/banking/belegVerdict.js';
import type { ActionDef, ApiDeps } from './registry.js';

/** The refusal code. Fixed, never a setting (D306). */
export const ORIGIN_NOT_ADMITTED = 'origin_not_admitted';

/** One admitted origin of a gated verb: a kind, and for `scheduled` the one step. */
export type AdmittedOrigin = Exclude<DispatchOriginKind, 'scheduled'> | `scheduled:${ScheduledStepId}`;

/**
 * THE TABLE (today's set, D278; a changed row needs a non-author review of the diff). Each verb that takes lines a
 * caller names, with the origins that reach it today:
 *  - `post_entry` (also reached by `post_entries` and `call_tool`, whose inner call keeps the caller's origin): a
 *    seat's own call, the release of a Vorschlag, a stored G01 rule (the denylist does not name `post_entry`), and
 *    the Dauerbuchungen step;
 *  - `book_bank_line` (also reached by `book_bank_lines`): a seat, a release, and autobook (G01's denylist already
 *    refuses `rule`, `denylist.ts`);
 *  - `create_entry_for_txn` (a camt line booked to an account the person names): a seat and a release;
 *  - the opening positions, whose every line names an account the person or the imported source names:
 *    `set_opening_balances` and `import_opening_balances` admit a seat, a release and a stored G01 rule (G01's denylist
 *    names neither, so a rule reaches both today, D278); `set_bank_opening_balance` and `migration_commit_step` admit a
 *    seat and a release (the denylist refuses a rule on both, and no step, plugin or host reaches them today).
 * Which verbs belong here is not typed by hand: every `caller` entry of the caller census
 * (`test/ledger/posting-door-census.allow.json`) names the registered verbs that reach it, and the census reds one
 * that has no row here.
 */
export const ORIGIN_RULES: Readonly<Record<string, readonly AdmittedOrigin[]>> = Object.freeze({
  post_entry: Object.freeze(['seat', 'release', 'rule', 'scheduled:dauerbuchungen'] as const),
  book_bank_line: Object.freeze(['seat', 'release', 'scheduled:autobook'] as const),
  create_entry_for_txn: Object.freeze(['seat', 'release'] as const),
  set_opening_balances: Object.freeze(['seat', 'release', 'rule'] as const),
  import_opening_balances: Object.freeze(['seat', 'release', 'rule'] as const),
  set_bank_opening_balance: Object.freeze(['seat', 'release'] as const),
  migration_commit_step: Object.freeze(['seat', 'release'] as const),
});

/** The origin of a dispatch. An untyped caller (an embedder, a test harness) that passes none is the embedder's seat. */
export function originOf(deps: ApiDeps): DispatchOrigin {
  // Mint row (origin census): the embedder default. Every typed construction in `src/` names its origin (the
  // compiler refuses one without), so only an in-process caller outside the type system arrives here, and it is a
  // seat acting as `deps.actor`, exactly as before K6b.
  return (deps as Partial<ApiDeps>).origin ?? seatOrigin(deps.actor, 'embedder');
}

function admittedKey(origin: DispatchOrigin): AdmittedOrigin {
  return origin.kind === 'scheduled' ? `scheduled:${origin.step}` : origin.kind;
}

function refusal(verb: string, origin: DispatchOrigin, reason: string): Result {
  return err(ORIGIN_NOT_ADMITTED, {
    verb,
    kind: origin.kind,
    ...(origin.kind === 'scheduled' ? { step: origin.step } : {}),
    ...(origin.kind === 'rule' ? { ruleId: origin.ruleId, ...(origin.firing === 'retry' ? { runId: origin.runId } : {}) } : {}),
    ...(origin.kind === 'release' ? { actionId: origin.actionId } : {}),
    reason,
    message: `${verb} does not admit a call that began as ${origin.kind}${origin.kind === 'scheduled' ? ` (${origin.step})` : ''}: ${reason}.`,
  });
}

/** An enabled G01 rule of this workspace whose action tool is this verb and whose author is the actor. */
function firingBound(ctx: WorkspaceContext, verb: string, origin: Extract<DispatchOrigin, { firing: 'event' }>, actor: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT action_tool, enabled, created_by FROM automation_rule WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, origin.ruleId) as { action_tool: string; enabled: number; created_by: string } | undefined;
  if (row === undefined) return 'rule_unknown';
  if (row.action_tool !== verb) return 'input_not_bound';
  if (row.created_by !== actor) return 'input_not_bound';
  // "Enabled" is read at the firing, never again at a retry or a release (round 10 LOW 3, D278).
  if (row.enabled !== 1) return 'rule_disabled';
  return null;
}

/**
 * The retry of an earlier firing (critic K6B-R3-L1): judged against the stored `automation_run` row it finishes, never
 * against the rule as it is now, because a person may have edited, disabled or archived the rule since and the retry
 * still finishes what the firing began (D278). It carries nothing but that row: a run of this workspace and this rule
 * that is still stuck (`running`), its verb, its stored actor, and exactly its stored input
 * (`retryAutomationRun` restates the workspace on it, as here).
 */
function retryBound(ctx: WorkspaceContext, verb: string, origin: Extract<DispatchOrigin, { firing: 'retry' }>, input: Record<string, unknown>, actor: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT rule_id, status, action_tool, action_input, actor FROM automation_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, origin.runId) as { rule_id: string; status: string; action_tool: string; action_input: string; actor: string } | undefined;
  if (row === undefined) return 'run_unknown';
  if (row.status !== 'running') return 'run_not_stuck';
  if (row.rule_id !== origin.ruleId || row.action_tool !== verb || row.actor !== actor) return 'input_not_bound';
  let stored: Record<string, unknown>;
  try {
    stored = JSON.parse(row.action_input) as Record<string, unknown>;
  } catch {
    return 'input_not_bound';
  }
  stored['workspaceId'] = ctx.workspaceId;
  return isDeepStrictEqual(input, stored) ? null : 'input_not_bound';
}

/** The keys `runAutobookStep` hands `book_bank_line` (`banking/autobook.ts`, read only): nothing else is its input. */
const AUTOBOOK_INPUT_KEYS = new Set(['workspaceId', 'bankTxnId', 'target', 'idempotencyKey', 'attach']);

/** A value as JSON with every object's keys sorted, so two targets compare by content, never by key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Autobook posts only what `runAutobookStep` passes today (lane note N3: the bank files are read, never edited): a bank
 * line of this workspace on the run key of a stored, live grant whose granter is the actor, with the TARGET the
 * grant's live Buchungsregel proposes for that line, read here from the same full ladder the step reads
 * (`fullLadderWhereRuleSpeaks`), never typed by the caller. The line must be the rule's own (the ladder names this
 * rule, sure, by its standard or computed reason), within the grant's ceiling and currency, and the input may carry no
 * key the step does not send. A kept port or a step that reuses the autobook origin with another target, another
 * line, another rule's line or an amount over the ceiling answers `input_not_bound`.
 *
 * Critic K6B-L8: the rule's own text must take the line (the step's `ownIds`: the rule rung alone names this rule),
 * and `attach` is what the step sends, never the caller's: under `rules.autobook_requires_beleg = on`, where the line
 * expects a receipt, exactly the files of the line's assigned receipt (`assignmentVerdict`, `book`); anywhere else
 * no `attach` at all. The step reads the same setting and verdict, so whatever it sends today is admitted.
 */
function autobookBound(ctx: WorkspaceContext, input: Record<string, unknown>, actor: string): string | null {
  const key = input['idempotencyKey'];
  const lineId = input['bankTxnId'];
  if (typeof key !== 'string' || typeof lineId !== 'string') return 'input_not_bound';
  if (Object.keys(input).some((k) => !AUTOBOOK_INPUT_KEYS.has(k))) return 'input_not_bound';
  const grants = ctx.store.db
    .prepare(
      'SELECT id, standard_id, amount_ceiling_minor, ceiling_currency FROM rule_autobook_grant WHERE workspace_id = ? AND granted_by = ? AND suspended_at IS NULL AND revoked_at IS NULL',
    )
    .all(ctx.workspaceId, actor) as { id: string; standard_id: string; amount_ceiling_minor: number; ceiling_currency: string }[];
  const grant = grants.find((g) => key === autobookKey(g.id, lineId));
  if (grant === undefined) return 'input_not_bound';
  const line = ctx.store.db.prepare('SELECT * FROM bank_txn WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lineId) as BankTxnRow | undefined;
  if (line === undefined) return 'input_not_bound';
  if (line.currency !== grant.ceiling_currency || line.amount_minor > grant.amount_ceiling_minor) return 'input_not_bound';
  const rule = readLiveRule(ctx, grant.standard_id);
  if (rule === undefined) return 'input_not_bound';
  const full = fullLadderWhereRuleSpeaks(ctx, line, readBankTxnDetail(ctx, line.id));
  if (full === null || full.reasonParams['standardId'] !== rule.id) return 'input_not_bound';
  if ((full.reasonCode !== 'standard' && full.reasonCode !== 'rule_computed') || full.certainty !== 'sure') return 'input_not_bound';
  if (full.target === null || full.target.kind === 'ignore') return 'input_not_bound';
  if (canonical(full.target) !== canonical(input['target'])) return 'input_not_bound';
  // The rule's own text takes the line (the step skips a line another rule of the counterparty takes).
  const own = ruleRungAlone(ctx, ruleRungContext(ctx), line, readBankTxnDetail(ctx, line.id));
  const ownIds = own === null ? [] : own.reasonCode === 'several_rules' ? ((own.reasonParams['standardIds'] as readonly string[] | undefined) ?? []) : [own.reasonParams['standardId']];
  if (!ownIds.includes(rule.id)) return 'input_not_bound';
  // The receipt the step attaches, or none.
  const expects = autobookRequiresBeleg(ctx) && receiptExpected(ctx, line, full.target);
  if (!expects) return input['attach'] === undefined ? null : 'input_not_bound';
  const beleg = assignmentVerdict(ctx, line, full.target);
  if (beleg.kind !== 'book') return 'input_not_bound';
  return canonical(beleg.files) === canonical(input['attach']) ? null : 'input_not_bound';
}

/** Judge a recorded FILING origin at a release (round 9 K6b-R9-1, ruling R40): never the approver against the filer. */
function filingBound(ctx: WorkspaceContext, verb: string, rules: readonly AdmittedOrigin[], actionId: string, input: Record<string, unknown>): string | null {
  const row = ctx.store.db
    .prepare('SELECT action_tool, actor, filing_origin_json FROM agent_action WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, actionId) as { action_tool: string; actor: string; filing_origin_json: string | null } | undefined;
  if (row === undefined || row.action_tool !== verb) return 'release_not_this_verb';
  // A Vorschlag filed before K6b has no recorded origin: admitted by its tool and its stored filer, as today (D278).
  if (row.filing_origin_json === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(row.filing_origin_json) as unknown;
  } catch {
    raw = undefined;
  }
  const filed = parseOriginRecord(raw);
  if (filed === null) return 'filing_origin_malformed';
  if (!rules.includes(admittedKey(filed))) return 'filing_origin_not_admitted';
  switch (filed.kind) {
    case 'seat':
      // A seat filing is bound to its recorded filer.
      return filed.actor === row.actor ? null : 'filing_origin_not_admitted';
    case 'scheduled':
      if (filed.step === 'dauerbuchungen') return dauerbuchungReleaseAdmits(ctx, input);
      return autobookBound(ctx, input, row.actor);
    case 'rule':
      return null;
    default:
      return 'filing_origin_not_admitted';
  }
}

/**
 * The one judge: `undefined` when `verb` is not gated or `origin` is admitted for this input, else the refusal.
 * `phase` is `run` for a call of the wrapped verb, `filing` for a Vorschlag being filed.
 */
export function admitOrigin(
  verb: string,
  origin: DispatchOrigin,
  input: Record<string, unknown>,
  at: { phase: AdmissionPhase; actor: string; workspaceId: string; ctx: WorkspaceContext },
): Result | undefined {
  const rules = ORIGIN_RULES[verb];
  if (rules === undefined) return undefined;
  // Critic K6B-R4-M1: only the object a constructor made is an origin. Nothing of any other object is read, or answered.
  if (!isMintedOrigin(origin)) {
    return err(ORIGIN_NOT_ADMITTED, { verb, kind: null, reason: 'origin_not_minted', message: `${verb} does not admit a call whose origin no constructor minted: origin_not_minted.` });
  }
  if (isRetiredOrigin(origin)) return refusal(verb, origin, 'origin_retired');
  // At filing, a release cannot file (it replays); every other origin is judged by its own row.
  if (!rules.includes(admittedKey(origin))) return refusal(verb, origin, 'not_admitted');
  const { ctx, actor } = at;
  let miss: string | null = null;
  switch (origin.kind) {
    case 'seat':
      // A seat's own input, only while the origin's actor is the dispatch's actor.
      miss = origin.actor === actor ? null : 'seat_not_own';
      break;
    case 'rule':
      miss = origin.firing === 'event' ? firingBound(ctx, verb, origin, actor) : retryBound(ctx, verb, origin, input, actor);
      break;
    case 'release':
      if (at.phase === 'filing') miss = 'not_admitted';
      else if (!approvingActionIds().includes(origin.actionId)) miss = 'release_not_approving';
      else miss = filingBound(ctx, verb, rules, origin.actionId, input);
      break;
    case 'scheduled':
      if (origin.step === 'dauerbuchungen') {
        miss = at.phase === 'filing' ? dauerbuchungFilingAdmits(ctx, input) : dauerbuchungDirectPostAdmits(ctx, input, actor);
      } else {
        miss = autobookBound(ctx, input, actor);
      }
      break;
    default:
      miss = 'not_admitted';
  }
  return miss === null ? undefined : refusal(verb, origin, miss);
}

bindOriginAdmission(admitOrigin);

/** The mark `gateOrigins` leaves on a def it wrapped (the list test asserts every gated def carries it). */
export const ORIGIN_GATED: unique symbol = Symbol('till.originGated');

type Gated = ActionDef & { [ORIGIN_GATED]?: true };

/** The engine context the judge reads: the dispatch's actor and workspace on the dispatch's store. */
function judgeAt(deps: ApiDeps, input: Record<string, unknown>, ctxFor: (deps: ApiDeps, workspaceId: string) => WorkspaceContext) {
  const workspaceId = typeof input['workspaceId'] === 'string' ? (input['workspaceId'] as string) : '';
  return { phase: 'run' as const, actor: deps.actor, workspaceId, ctx: ctxFor(deps, workspaceId) };
}

let contextFor: ((deps: ApiDeps, workspaceId: string) => WorkspaceContext) | null = null;

/** Bound once by the registry (`wiredContext`), so this module never imports the registry's values. */
export function bindOriginContext(fn: (deps: ApiDeps, workspaceId: string) => WorkspaceContext): void {
  contextFor = fn;
}

/**
 * Wrap `run` and `runAsync` of a def `ORIGIN_RULES` names, in place; a def the table does not name is left as it is.
 * THE ONLY reader of a gated def's unwrapped `run` (the origin census reds any other reference).
 */
export function gateOrigins(def: ActionDef): ActionDef {
  if (ORIGIN_RULES[def.name] === undefined || (def as Gated)[ORIGIN_GATED] === true) return def;
  const run = def.run.bind(def);
  const runAsync = def.runAsync?.bind(def);
  // K6B-R2-M1: a bound origin's input is copied to own plain data once, and that copy is both judged and handed to the
  // verb, so the verb can read nothing the gate did not judge.
  const check = (deps: ApiDeps, given: Record<string, unknown>): { refused: Result } | { input: Record<string, unknown> } => {
    if (contextFor === null) throw new Error('origin gate used before the registry bound its context');
    const origin = originOf(deps);
    const input = boundInput(origin, given);
    if (input === null) return { refused: refusal(def.name, origin, 'input_not_plain') };
    const refused = admitOrigin(def.name, origin, input, judgeAt(deps, input, contextFor));
    return refused !== undefined ? { refused } : { input };
  };
  def.run = (deps, input) => {
    const judged = check(deps, input as Record<string, unknown>);
    return 'refused' in judged ? (judged.refused as ReturnType<typeof run>) : run(deps, judged.input as typeof input);
  };
  if (runAsync !== undefined) {
    def.runAsync = async (deps, input) => {
      const judged = check(deps, input as Record<string, unknown>);
      return 'refused' in judged ? (judged.refused as Awaited<ReturnType<typeof runAsync>>) : runAsync(deps, judged.input as typeof input);
    };
  }
  (def as Gated)[ORIGIN_GATED] = true;
  return def;
}

/** Whether a def carries the gate's mark. */
export function isOriginGated(def: ActionDef): boolean {
  return (def as Gated)[ORIGIN_GATED] === true;
}
