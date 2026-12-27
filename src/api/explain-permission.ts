/**
 * D213 (R10 of the MCP-first audit): `explain_permission { verb, input? }`, the one read that answers "may I
 * do this, and if not, what would let me". Before it, an agent learned its permissions by trying a write and
 * reading the refusal (`approveAt`, `ownerCanGrant`); a refusal costs a trace row, sometimes a Vorschlag, and
 * says nothing until it happens.
 *
 * It PREDICTS, it never acts: no trace row, no draft, no argument claim. It walks the same order the governed
 * dispatch walks (`planGoverned` in `agent-gate.ts`) over the same helpers, read-only:
 *   1. a person's act (`human-only` tag, `bookAgain`): refused for a governed seat;
 *   2. a settings write: its own route (`planAgentSettingsCall`): refuse, apply in an opened area, or a
 *      person-only Vorschlag;
 *   3. a preference write: the R5 rule (`prefs_set { forPerson }`);
 *   4. the A24 role check, then the dial family and level: execute, or draft a Vorschlag;
 *   5. how a draft is released: a click always, the D196 grant for the verbs of the grant families in force (D213 R3), the D209 owner word
 *      where it is on and the family not excluded.
 * The answer is about the call BEFORE the verb's own checks: a verb may still refuse a field or a state (the
 * parity matrix lists the input-keyed refusals it knows). `test/api/explain-permission.test.mjs` holds the
 * prediction to the real dispatch on a set of representative calls.
 */

import type { WorkspaceContext } from '../core/context.js';
import { missingWholeCopyRights, wholeCopyList, wholeCopyRefusalDetail } from '../core/access/wholeCopyList.js';
import { ok, err } from '../core/result.js';
import type { Result } from '../core/result.js';
import { capabilityFor, isGovernedSeat, memberChanges, planCopyRole, requiredCapabilitiesFor, roleAreaChange } from '../core/access/index.js';
import {
  governedDialCapability,
  dialCapabilityIsForceAsk,
  effectiveDialLevel,
  instanceEffectiveDialLevel,
  INSTANCE_WIDE_DIAL_ACTIONS,
} from '../core/agent/index.js';
import { OWN_CALL_REFUSED } from '../core/agent/dialMap.js';
import {
  activeAgentDecisionGrant,
  activeOwnerWordGrant,
  ownerWordExcludedFamilies,
  AGENT_DECISION_SETTING,
  OWNER_WORD_SETTING,
} from '../core/agent/decisionGrant.js';
import { planAgentSettingsCall } from '../core/settings/agentAccess.js';
import { agentKeyRefusal } from './idempotency-contract.js';
import { pairForCommit, REQUIRE_PREVIEW_DIGEST_SETTING } from './preview-digest.js';
import { callToolExclusion } from './batch-actions.js';
import { agentDecisionGrantFor, carriesOwnerWord, decisionLiftFor, DECISION_VERBS, GRANT_SETTING_GATED, grantExclusionFor, ownerCanGrantHint, ownerWordExclusionFor } from '../core/agent/decisionGrant.js';
import { decisionCallRefusal } from './decision-call.js';
import { AGENT_DECISION_FAMILIES_SETTING, grantFamilyOf } from '../core/agent/grantFamilies.js';
import { grantRejectNeedsReason } from '../core/agent/draftedActions.js';
import { getSetting } from '../core/settings/settings.js';
import { AGENT_SETUP_SETTING } from '../core/access/accessRank.js';
import { agentRestoreGrant, agentRestoreRefusal, agentSetupLetsThrough, type AccessChange } from '../core/access/accessWrite.js';
import { agentRestoreReasonRefusal, recordedBundleBook } from '../core/data/portability.js';
import type { Capability } from '../core/access/capabilities.js';
import { isTokenActor } from '../core/access/actors.js';
import { isPluginCallActor } from '../core/plugins/callScope.js';

/**
 * D196 item 8's one-call path, mirrored from `agent-gate.ts` (`ONE_CALL_UNDER_GRANT_VERBS`, `ONE_CALL_SETTING`).
 * Not imported: agent-gate loads the registry, which loads this file. `test/api/explain-permission.test.mjs`
 * pins both copies equal.
 */
export const EXPLAIN_ONE_CALL_VERBS: ReadonlySet<string> = new Set(['ignore_bank_line']);
export const EXPLAIN_ONE_CALL_SETTING = 'agent.ignore_under_grant';
import { explainPrefCall, notOwnSeat } from '../core/customization/prefs.js';
import { insightsSeatRefusal } from '../core/insights/index.js';
import { turnoverSeatRefusal } from '../core/settlement/index.js';
import type { ActionDef, ActionInput } from './registry.js';

export interface ExplainPermissionHelpers {
  ctxAction: (name: string, kind: 'read', summary: string, schema: never, call: (ctx: WorkspaceContext, input: ActionInput) => Result) => ActionDef;
  ctxSchema: (props: Record<string, unknown>, required?: string[]) => never;
  getAction: (name: string) => ActionDef | undefined;
  STR: { readonly type: 'string' };
}

/** What the call would do: run now, become a Vorschlag a person (or a grant) releases, or be refused. */
/**
 * What the call would do: run now, become a Vorschlag a person (or a grant) releases, or be refused. A DECISION
 * (approve or reject a Vorschlag) answers `decide_per_vorschlag` when this seat may decide at all: the outcome then
 * depends on the Vorschlag itself (its state, its family, the record pin, the replay), which the call answers.
 */
export type PermissionVerdict = 'execute' | 'draft' | 'refuse' | 'decide_per_vorschlag';

/** One way to change the verdict, and who can take it. */
export interface PermissionFix {
  setting?: string;
  value?: string;
  verb?: string;
  input?: Record<string, unknown>;
  /** Who can make the change: `you` (the caller), `a person` (in the Studio or a person's own call). */
  who: 'you' | 'a person';
  what: string;
}

const PERSON_GOVERNS = 'a person who holds manage_agent_dial';

/**
 * How a Vorschlag of this call can be released besides a person's click, read with the ENGINE's own predicates on
 * the Vorschlag this call would draft (P8 re-cut: never a copied list): the grant where `grantExclusionFor` lets
 * it, the owner's word where `ownerWordExclusionFor` lets it and the verb is not a person's act. Either replay still
 * runs as the agent, with its role and the verb's own person checks.
 */
function releasePaths(ctx: WorkspaceContext, action: ActionDef, args: Record<string, unknown>, family: string | undefined): { release: string[]; fixes: PermissionFix[] } {
  const release = ['click'];
  const fixes: PermissionFix[] = [];
  const row = { actor: ctx.actor, action_tool: action.name, dial_capability: family ?? null, payload_json: JSON.stringify(args) };
  const outside = grantExclusionFor('approve', row, ctx);
  if (outside === null) {
    if (activeAgentDecisionGrant(ctx)?.scope === 'decide') release.push('grant');
    else fixes.push({ setting: AGENT_DECISION_SETTING, value: 'decide', who: 'a person', what: `the agent approves its own ${action.name} Vorschläge` });
  } else if (outside === 'family_not_granted') {
    // D213 R3: the verb is in a grant family the owner has not opened; the engine's own family names the fix.
    const family = grantFamilyOf(action.name);
    if (family !== null) fixes.push({ setting: AGENT_DECISION_FAMILIES_SETTING, value: family, who: 'a person', what: `the grant reaches ${family} Vorschläge (with ${AGENT_DECISION_SETTING} = decide)` });
  } else if (outside === 'agent_supplied_file') {
    // D213 P4a (flip critic L3): the verb is gated on a further human-only setting the owner switched off.
    const gate = GRANT_SETTING_GATED[action.name];
    if (gate !== undefined) fixes.push({ setting: gate, value: 'on', who: 'a person', what: `the grant books a ${action.name} of a file the agent supplied` });
  }
  if (family !== undefined && action.consequenceTag !== 'human-only' && ownerWordExclusionFor(ctx, row, ownerWordExcludedFamilies(ctx)) === null) {
    if (activeOwnerWordGrant(ctx) !== null) release.push('owner_word');
    else fixes.push({ setting: OWNER_WORD_SETTING, value: 'on', who: 'a person', what: 'the agent approves a Vorschlag the owner approved in their own words' });
  }
  return { release, fixes };
}

/** Whether a live Vorschlag of this verb already holds the call's key (a replay answers it, `agent-gate.ts`). */
function draftHoldsKey(ctx: WorkspaceContext, verb: string, key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  return ctx.store.db
    .prepare("SELECT 1 AS p FROM agent_action WHERE workspace_id = ? AND action_tool = ? AND idempotency_key = ? AND status <> 'stale'")
    .get(ctx.workspaceId, verb, key) !== undefined;
}

/** The predicted answer for one call by the caller's own seat. Reads only. */
export function explainPermission(ctx: WorkspaceContext, getAction: (name: string) => ActionDef | undefined, input: ActionInput): Result {
  const verb = input.verb;
  if (typeof verb !== 'string' || verb.length === 0) return err('invalid_input', { field: 'verb' });
  const action = getAction(verb);
  if (action === undefined) return err('unknown_action', { action: verb, find: 'get_api_catalog { query }' });
  if (input.input !== undefined && (input.input === null || typeof input.input !== 'object' || Array.isArray(input.input))) {
    return err('invalid_input', { field: 'input', reason: 'the call\'s input as an object' });
  }
  // A non-member is told only that it is not one (the plain refusal every ctx read gives it). Anything more
  // would read the book's settings, dial and members on behalf of somebody who holds none of them.
  const seat = notOwnSeat(ctx);
  if (seat !== undefined) return seat;
  const args: Record<string, unknown> = { ...((input.input as Record<string, unknown> | undefined) ?? {}), workspaceId: ctx.workspaceId };
  // `call_tool` runs the verb it names through the same door (critic r2): the answer is that verb's, or the
  // refusal `call_tool` gives a verb that keeps its own tool.
  if (verb === 'call_tool' && typeof args.name === 'string') {
    const inner = getAction(args.name);
    if (inner === undefined) return err('unknown_action', { action: args.name, find: 'get_api_catalog { query }' });
    const excluded = callToolExclusion(inner);
    if (excluded !== undefined) return ok({ verb, kind: action.kind, seat: { actor: ctx.actor, governed: isGovernedSeat(ctx.store, ctx.actor) }, beforeVerbChecks: true, verdict: 'refuse', reason: 'call_tool_not_dispatchable', excludedBecause: excluded, fixes: [{ verb: args.name, who: 'you', what: `call ${args.name} on its own tool` }] });
    const innerArgs = (args.args !== null && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {}) as Record<string, unknown>;
    // The inner verb acts in the workspace ITS arguments name (critic r3): an answer about another workspace's
    // dial or roles from this one would be wrong, so it is asked there, and a missing tenant is the real refusal.
    if ('workspaceId' in inner.inputSchema.properties) {
      const innerWs = innerArgs.workspaceId;
      if (typeof innerWs !== 'string' || innerWs.length === 0) {
        return ok({ verb, kind: action.kind, seat: { actor: ctx.actor, governed: isGovernedSeat(ctx.store, ctx.actor) }, beforeVerbChecks: true, verdict: 'refuse', reason: 'invalid_input', field: 'args.workspaceId', fixes: [{ who: 'you', what: 'name the workspace in args.workspaceId' }] });
      }
      if (innerWs !== ctx.workspaceId) {
        return err('invalid_input', { field: 'workspaceId', reason: 'ask in the workspace the nested call acts in: explain_permission { workspaceId: args.workspaceId, ... }', actsIn: innerWs });
      }
    }
    const nested = explainPermission(ctx, getAction, { verb: args.name, input: innerArgs });
    return nested.ok ? ok({ ...nested, via: 'call_tool' }) : nested;
  }
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const base = {
    verb,
    kind: action.kind,
    ...(action.consequenceTag !== undefined ? { consequenceTag: action.consequenceTag } : {}),
    ...(action.reversibility !== undefined ? { reversibility: action.reversibility } : {}),
    seat: { actor: ctx.actor, governed },
    beforeVerbChecks: true,
  };
  const answer = (verdict: PermissionVerdict, reason: string, more: Record<string, unknown> = {}, fixes: PermissionFix[] = []): Result =>
    ok({ ...base, verdict, reason, ...more, fixes });

  // A governed settings write plans its route first: a proposal of a protected key lifts A24 step 0 for its
  // own check (`planSettingsRoute`), so the role check below must know it.
  const settings = governed && action.kind === 'write' ? planAgentSettingsCall(ctx, verb, args) : null;
  const delegated = settings !== null && settings.route !== 'standing' && settings.route !== 'dial' && (settings.route === 'propose' || settings.delegated);

  // The A24 role check every door runs (`assertActionCapability`), for every seat.
  const needed = requiredCapabilitiesFor(verb, args);
  // D196 / D209: for a decision verb the owner's grant or word lifts step 0 of `manage_agent_dial` at the A24
  // boundary: the registry's own read (`decisionLiftFor`), shared, and the seat's role still decides.
  const decisionDelegated = (c: string): boolean =>
    c === 'manage_agent_dial' && DECISION_VERBS[verb] !== undefined && governed && decisionLiftFor(ctx, verb, args as { ownerWord?: unknown }) !== null;
  const missing = needed.filter((c) => !capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, c, ctx.identitySource, delegated || decisionDelegated(c)));
  const capabilities = needed.map((c) => ({ capability: c, held: !missing.includes(c) }));
  if (missing.length > 0) {
    const governor = missing.includes('manage_agent_dial') && governed;
    return answer(
      'refuse',
      'permission_denied',
      { capabilities },
      governor
        ? DECISION_VERBS[verb] !== undefined
          ? [{ setting: ownerCanGrantHint(verb).setting, value: ownerCanGrantHint(verb).value, who: 'a person', what: `the owner lets the agent decide Vorschläge (${ownerCanGrantHint(verb).where}); until then a person decides it` }]
          : [{ who: 'a person', what: `${verb} governs the agent itself: only a person decides it (in the Studio)` }]
        : [{ verb: 'set_role', who: 'a person', what: `a role that holds ${missing.join(', ')} (Studio > Mitglieder)` }],
    );
  }
  // A verb that takes no workspace (`create_workspace`, `restore_backup`, ...) has no tenant at call time: the
  // dispatch passes it to the verb unchanged (`planGoverned`), so no dial, draft or bookAgain rule applies.
  // `call_tool` acts in the workspace of the verb it nests, so it is a tenant call like any other.
  const noTenant = verb !== 'call_tool' && !('workspaceId' in action.inputSchema.properties) && !('token' in action.inputSchema.properties);
  // D213 (R12): the doors' check, BEFORE the governed dispatch (and so before its bookAgain rule): an agent names every write that takes a key.
  const keyRefusal = agentKeyRefusal(ctx, action, args);
  if (keyRefusal !== undefined && !keyRefusal.ok) {
    return answer('refuse', 'idempotency_key_required', { capabilities, refusal: keyRefusal }, [{ who: 'you', what: 'pass an idempotencyKey of your own' }]);
  }
  // A46 K1: a verb judged by its own door instead of A24 (the group verbs, against `group_grant`) is asked THAT
  // door, the very function its run asks (`ActionDef.door`), for every seat and for reads too, so the prediction
  // can never drift from the rule the call applies. The door reads only.
  // The host's local-file grant travels as a yes or no (`fileHolder`), so the file holder is predicted as it is judged.
  const localFiles = ctx.fileHolder === true ? { localFiles: { home: '' } } : {};
  const door = action.door?.({ store: ctx.store, clock: ctx.clock, ids: ctx.ids, actor: ctx.actor, origin: ctx.origin, identitySource: ctx.identitySource, ...localFiles }, args);
  if (door !== undefined && !door.ok) {
    return answer('refuse', door.error, { capabilities, refusal: door });
  }
  // R1 (N02): only a person confirms a second booking of a receipt; the dispatch refuses an agent's `bookAgain`
  // on any write before anything else, a preference write included (critic, 20.11.2026).
  if (governed && action.kind === 'write' && !noTenant && args.bookAgain !== undefined && args.bookAgain !== false) {
    return answer('refuse', 'human_only', { capabilities, field: 'bookAgain' }, [{ who: 'a person', what: 'only a person confirms a second booking of a receipt' }]);
  }
  // Lohn L2 (Q00 "Shadow payroll" point 1): the dispatch refuses a governed seat every shadow-realm write before the
  // dial is asked and drafts nothing, so no dial, grant or word releases it.
  if (governed && action.kind === 'write' && action.realm === 'shadow') {
    return answer('refuse', 'person_only', { capabilities }, [{ who: 'a person', what: `${verb} is payroll set-up: ask your person to do it` }]);
  }
  // D213 (R13): with `agent.require_preview_digest` on, a paired commit without the preview's digest is refused,
  // run now or drafted (`preview-digest.ts`). The stale check itself needs the recompute, so it is not predicted.
  const pair = governed && action.kind === 'write' ? pairForCommit(verb) : undefined;
  // A resend under a key a live Vorschlag holds answers that Vorschlag, unchecked (critic r2): not refused.
  if (pair !== undefined && args.expectPreviewSha256 === undefined && !draftHoldsKey(ctx, verb, args.idempotencyKey)
    && getSetting<string>(ctx, REQUIRE_PREVIEW_DIGEST_SETTING) === 'on') {
    return answer('refuse', 'preview_digest_required', { capabilities, preview: pair.preview }, [
      { verb: pair.preview, who: 'you', what: `call ${pair.preview} with the same input, show the person its answer, and pass its previewSha256 as expectPreviewSha256` },
    ]);
  }
  // A decision by a governed seat past the boundary (P8 re-cut, the paper critic of 21.11.2026): what the call
  // refuses for EVERY Vorschlag is answered here (`decisionCallRefusal`, pinned to the engine by a test); what
  // depends on one Vorschlag is the call's to answer, never copied here.
  if (DECISION_VERBS[verb] !== undefined) {
    const callRefusal = decisionCallRefusal(ctx, verb, args);
    if (callRefusal !== undefined && !callRefusal.ok) {
      return answer('refuse', callRefusal.error, { capabilities, refusal: callRefusal }, [{ who: 'a person', what: 'a person decides Vorschläge in the Studio' }]);
    }
    const rejecting = verb === 'reject_drafted_action' || verb === 'reject_drafted_actions';
    const reasonGiven = typeof args.reason === 'string' && args.reason.trim().length > 0;
    return ok({
      ...base,
      verdict: 'decide_per_vorschlag' as PermissionVerdict,
      reason: !governed ? 'person' : carriesOwnerWord(args as { ownerWord?: unknown }) ? 'owner_word' : 'grant',
      capabilities,
      perVorschlag: 'each Vorschlag answers for itself: its state, its family (the grant and the owner\'s word exclude some), the record it was drafted on, and its replay, which runs as you',
      ...(governed && rejecting && !reasonGiven && grantRejectNeedsReason(ctx) ? { reasonRequired: true } : {}),
      fixes: [],
    });
  }
  // A preference call, by any seat and for reads too: the verbs' own plan (`planPrefCall`, R5), so the answer
  // is the verb's (critic, 20.11.2026: a person naming someone else, a read naming nobody).
  const pref = explainPrefCall(ctx, verb, args);
  if (pref !== null) {
    if (pref.ok) return answer('execute', governed && action.kind === 'write' ? 'person_pref' : action.kind === 'read' ? 'read' : 'person', { capabilities, forPerson: pref.forPerson });
    return answer('refuse', pref.refusal.error, { capabilities, refusal: pref.refusal }, pref.fixes);
  }
  // D303 point 5: an Insights write asks the verbs' own seat check (`insightsSeatRefusal`), for every seat: the
  // person's acts (Gesehen, Zurück auf Standard, X on a seen chart) and the charts the seat may not read.
  if (action.kind === 'write' && verb.startsWith('insights_')) {
    const seat = insightsSeatRefusal(ctx, verb, args);
    if (seat !== undefined && !seat.ok) {
      const personal = seat.error === 'pref_not_yours';
      return answer('refuse', seat.error, { capabilities, refusal: seat }, personal ? [{ who: 'a person', what: `${verb} is the person's act on their board: ask them to do it in Insights` }] : []);
    }
  }
  // The Umsatz board asks its own seat check the same way (`turnoverSeatRefusal`).
  if (action.kind === 'write' && verb.startsWith('turnover_')) {
    const seat = turnoverSeatRefusal(ctx, verb, args);
    if (seat !== undefined && !seat.ok) {
      const personal = seat.error === 'pref_not_yours';
      return answer('refuse', seat.error, { capabilities, refusal: seat }, personal ? [{ who: 'a person', what: `${verb} is the person's act on their Umsatz page: ask them to do it there` }] : []);
    }
  }
  if (!governed || action.kind === 'read') return answer('execute', action.kind === 'read' ? 'read' : 'person', { capabilities });

  // L3 (small-settings critic): an agent restore under a live `access.agent_restore` grant is predicted by the engine's
  // own judge (`agentRestoreRefusal`) in the book the bundle was recorded for, read from the `backups` table only (no
  // file is opened). Anything else keeps today's `person_only` prediction below, never less strict than the engine.
  if (verb === 'restore_backup') {
    const predicted = predictAgentRestore(ctx, args);
    if (predicted !== null && !predicted.ok) {
      return answer('refuse', predicted.error, { capabilities, refusal: predicted }, [{ who: 'a person', what: 'a person restores it, or gives the agent a role there that may back up the book' }]);
    }
    if (predicted !== null) {
      // L-A / ruling S2: what only the call can judge, named instead of read (a prediction opens no file).
      return answer('execute', 'agent_restore', {
        capabilities,
        setting: 'access.agent_restore',
        book: predicted.book,
        actsFor: predicted.actsFor,
        rootBookJudgesAtCall: true,
        checkedAtCall: AGENT_RESTORE_CHECKED_AT_CALL,
      });
    }
  }

  // 1. A person's act. A `human-only` verb refuses the agent seat when it RUNS; at dial ask the dispatch drafts
  // it and a person's click runs it (critic, 20.11.2026: `confirm_statement_gap`). So it is refused only on the
  // paths below that would run it for the agent now.
  // A decision verb the owner's grant or word covers runs for the agent, its human-only tag notwithstanding (D196).
  const personsAct = action.consequenceTag === 'human-only' && !decisionDelegated('manage_agent_dial');
  // The one Selbstbindungs-Riegel: a governed seat that reaches an access write as itself is refused `person_only` by
  // `applyAccessChange` (step 2), whatever its dial says.
  const accessAct = judgesAccess(verb, args) && !agentSetupPasses(ctx, verb, args);
  const runsNow = (reason: string, more: Record<string, unknown>): Result =>
    accessAct
      ? answer('refuse', 'person_only', { capabilities, ...more }, [{ who: 'a person', what: `${verb} changes who may act: ask your person to do it in the Studio` }])
      : personsAct
        ? answer('refuse', 'human_only', { capabilities, ...more }, [{ who: 'a person', what: `${verb} is a person's act: ask your person to do it in the Studio` }])
        : answer('execute', reason, { capabilities, ...more });

  if (noTenant) return runsNow('pre_workspace', {});

  // 2. A settings write takes its own route.
  if (settings !== null) {
    if (settings.route === 'refuse') return answer('refuse', settings.result.error, { capabilities, refusal: settings.result });
    if (settings.route === 'unchanged') return answer('execute', 'unchanged', { capabilities });
    if (settings.route === 'standing') return answer('execute', 'settings_area_open', { capabilities, area: settings.area });
    if (settings.route === 'propose') {
      // Only a protected (person-only) setting waits for a click and nothing else; a Vorschlag drafted for any
      // other reason (an opened area's strong default) is released like every draft (P8 critic r5 F2).
      if (settings.reason === 'person_only') {
        return answer('draft', settings.reason, { capabilities, dialCapability: settings.dialCapability, release: ['click'] }, [
          { who: 'a person', what: 'a protected setting: the Vorschlag waits for a person\'s click' },
        ]);
      }
      const paths = releasePaths(ctx, action, args, settings.dialCapability);
      return answer('draft', settings.reason, { capabilities, dialCapability: settings.dialCapability, release: paths.release }, paths.fixes);
    }
  }

  // 4. The dial.
  const family = settings?.route === 'dial' ? settings.dialCapability : governedDialCapability(ctx, verb, args);
  if (family === undefined) return runsNow('ungoverned', {});
  const level = INSTANCE_WIDE_DIAL_ACTIONS.has(verb) ? instanceEffectiveDialLevel(ctx, family) : effectiveDialLevel(ctx, family).effective;
  const forceAsk = dialCapabilityIsForceAsk(ctx, family);
  if (level === 'auto' && !forceAsk) {
    // D213 P4a: a verb that refuses the agent's own call at any dial (`OWN_CALL_REFUSED`, the engine's list).
    const refusedOwn = OWN_CALL_REFUSED[verb];
    if (refusedOwn !== undefined) {
      return answer('refuse', refusedOwn, { capabilities, dialCapability: family, level }, [{ who: 'a person', what: `${verb} is decided by a person, or by the owner's grant or word on a Vorschlag; set the ${family} dial back to ask so the agent proposes it` }]);
    }
    return runsNow('dial_auto', { dialCapability: family, level });
  }

  // D196 item 8: a dial-asked `ignore_bank_line` under the owner's live decide grant is drafted AND approved in
  // the same call (`decideInOneCall`), so it executes (critic, 20.11.2026). THE ONE REMAINING COPY of an engine rule
  // here: `decideInOneCall` lives in agent-gate.ts (D212's file); sharing it is recorded for P4. Mirrors its conditions;
  // the remaining two (the draft is pending, it is this seat's own) hold for a fresh call.
  if (!forceAsk && EXPLAIN_ONE_CALL_VERBS.has(verb) && getSetting<string>(ctx, EXPLAIN_ONE_CALL_SETTING) === 'one_call'
    && agentDecisionGrantFor(ctx, 'approve_drafted_action') !== null
    // The approval the one call takes still meets the grant's own exclusions on the Vorschlag it drafts (the
    // families setting, D213 P4a): read with the engine's predicate, never copied (critic of the P4a re-cut).
    && grantExclusionFor('approve', { actor: ctx.actor, action_tool: verb, dial_capability: family ?? null, payload_json: JSON.stringify(args) }, ctx) === null
    && capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, 'manage_agent_dial', ctx.identitySource, true)
    // A key a Vorschlag already holds answers that Vorschlag (critic r2, LOW): not a fresh call.
    && !draftHoldsKey(ctx, verb, args.idempotencyKey)) {
    return answer('execute', 'one_call_under_grant', { capabilities, dialCapability: family, level });
  }

  // 5. How the Vorschlag is released.
  const { release, fixes } = releasePaths(ctx, action, args, family);
  const dialFix: PermissionFix[] = forceAsk
    ? []
    : [{ verb: 'set_agent_dial', input: { capability: family, level: 'auto' }, who: 'a person', what: `the agent runs ${family} calls itself (${PERSON_GOVERNS}; "Freigeben und künftig automatisch" on a Vorschlag does the same)` }];
  return answer('draft', forceAsk ? 'force_ask' : 'dial_ask', { capabilities, dialCapability: family, level, forceAsk, release }, [...dialFix, ...fixes]);
}

export function explainPermissionActions(h: ExplainPermissionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, getAction, STR } = h;
  return [
    ctxAction(
      'explain_permission',
      'read',
      'May I make this call, and if not, what would let me? verb is a tool name, input its arguments (optional; some rules read them). Answers verdict (execute, draft: a Vorschlag a person releases, refuse, or for approving or rejecting a Vorschlag decide_per_vorschlag: you may decide and each Vorschlag answers for itself), the reason, the A24 capabilities, the dial family and level, how a draft is released (click, grant, owner_word) and fixes: the setting or verb that would change it and who can. Reads only; the verb may still refuse a field or a state, and checkedAtCall names what only the call judges (an agent restore: bundle_files, root_book). A caller that is not a member is told only permission_denied (an invitee accepts its invite first).',
      ctxSchema({ verb: STR, input: { type: 'object' } }, ['verb']),
      (ctx, input) => explainPermission(ctx, getAction, input),
    ),
  ];
}

/** The verbs whose write goes through `applyAccessChange` for these arguments (the judge refuses a governed seat). */
const ACCESS_JUDGED_VERBS = new Set([
  'invite_member',
  'set_role',
  'revoke_member',
  'define_role',
  'archive_role',
  'set_member_suspended',
  'set_member_expiry',
  'set_role_action_rights',
  'set_role_area',
  'copy_role',
  'set_members',
  'mint_api_token',
  'revoke_api_token',
  'env_copy',
  // Clause 5 (critic V2): the copier judges every book a reset of a copy environment re-copies.
  'env_reset',
  'migration_create_testmandant',
]);

/**
 * D278 (critic V): under `access.agent_setup` = `as_today` (the default) the judge lets the agent seat through on what
 * it could do before the Riegel. An access verb is predicted by the engine's own rule (`agentSetupLetsThrough`) on the
 * change its arguments name; D258's copy only at a masked level (the copy-level gate refuses the rest); a restore stays
 * `person_only` (a prediction never reads the bundle): never less strict than the engine.
 */
function agentSetupPasses(ctx: WorkspaceContext, verb: string, args: Record<string, unknown>): boolean {
  if (isTokenActor(ctx.actor) || isPluginCallActor(ctx.actor)) return false;
  if (getSetting<string>(ctx, AGENT_SETUP_SETTING) !== 'as_today') return false;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  if (verb === 'set_members') {
    // All or nothing: the act passes only when every single change of it does.
    const changes = memberChanges(ctx, args);
    return changes === null || changes.every((c) => agentSetupLetsThrough(ctx, c));
  }
  const change = ((): AccessChange | null => {
    switch (verb) {
      case 'set_role_area':
        return roleAreaChange(ctx, args);
      case 'copy_role': {
        // Giving the copy to a person in the same act is a person's call (`prevalidateCopyRole`).
        if (args.memberId !== undefined) return null;
        const plan = planCopyRole(ctx, args);
        return 'ok' in plan ? null : plan;
      }
      case 'set_role':
        return { kind: 'member.role', memberId: str(args.memberId), role: str(args.role) };
      case 'revoke_member':
        return { kind: 'member.revoke', memberId: str(args.memberId) };
      case 'set_member_suspended':
        return { kind: 'member.suspend', memberId: str(args.memberId), suspended: args.suspended === true };
      case 'set_member_expiry':
        return { kind: 'member.expiry', memberId: str(args.memberId), expiresOn: typeof args.expiresOn === 'string' ? args.expiresOn : null };
      case 'set_role_action_rights':
        return { kind: 'role.blocks', roleId: str(args.roleId), blocked: list(args.blocked) };
      case 'define_role':
        return typeof args.roleId === 'string'
          ? { kind: 'role.define', roleId: args.roleId, capabilities: list(args.capabilities) as Capability[] }
          : { kind: 'role.define', capabilities: list(args.capabilities) as Capability[] };
      case 'archive_role':
        return { kind: 'role.archive', roleId: str(args.roleId) };
      case 'revoke_api_token':
        return { kind: 'token.revoke', tokenId: str(args.tokenId), at: '' };
      case 'migration_create_testmandant':
        return { kind: 'workspace.copy_from', source: ctx.workspaceId, via: 'testmandant' };
      default:
        return null;
    }
  })();
  if (change !== null) return agentSetupLetsThrough(ctx, change);
  switch (verb) {
    case 'env_reset':
      // A reset re-copies at the environment's stored level, which only the engine reads; under as_today the access
      // judge lets the agent through, and D258's own gate answers a raw level.
      return true;
    case 'env_copy':
    case 'env_create':
      // Only a masked level without kept secrets: D258 refuses the agent a raw or secret-keeping copy whatever this says.
      return (verb === 'env_copy' || args.policy === 'copy') && (args.sanitize === 'pseudonymize' || args.sanitize === 'structure_synthetic') && args.retainSecrets !== true;
    default:
      return false;
  }
}

/**
 * L-A / ruling S2 (small-settings critic round 2): what an agent restore's `execute` prediction cannot see, because it
 * reads no file, and the call judges again. `bundle_files`: the staged snapshot's own hash against the one this ledger
 * recorded (D258: swapped files refuse `raw_copy_needs_person`) and its whole-copy list. The roles and access settings
 * of the copy come from the live source (ruling S6), so nothing in the bundle can widen the seat. `root_book`: a book whose root sits in another ledger (a landscape copy) is
 * judged there, its grant and the agent's seat included. Everything the prediction can read stays never less strict.
 */
export const AGENT_RESTORE_CHECKED_AT_CALL: readonly string[] = Object.freeze(['bundle_files', 'root_book']);

/**
 * L3: the engine's answer to an agent's `restore_backup`, where it can be read without a file: null keeps today's
 * `person_only` prediction (a token or plugin call, a bundle this ledger did not record, no live grant in its book). A
 * book copied from another environment is judged again in its ROOT book at the call (`rootBookJudgesAtCall`), and the
 * bundle's files are read only there (`AGENT_RESTORE_CHECKED_AT_CALL`).
 */
function predictAgentRestore(ctx: WorkspaceContext, args: Record<string, unknown>): { ok: true; book: string; actsFor: string } | { ok: false; error: string } | null {
  if (isTokenActor(ctx.actor) || isPluginCallActor(ctx.actor)) return null;
  if (typeof args.source !== 'string' || args.source.length === 0) return null;
  const book = recordedBundleBook(ctx.store.db, args.source);
  if (book === undefined) return null;
  const inBook: WorkspaceContext = { ...ctx, workspaceId: book };
  const grant = agentRestoreGrant(inBook);
  if (grant === null) return null;
  const refusal = agentRestoreRefusal(inBook, book);
  if (refusal !== null) return refusal.error === 'person_only' ? null : refusal;
  // C5: the whole-copy list of the LIVE book, readable without a file; the snapshot's own list is `bundle_files`.
  const list = wholeCopyList(ctx.store.db, book);
  const missing = missingWholeCopyRights(ctx.store, book, ctx.actor, list);
  if (missing.length > 0) return err('permission_denied', wholeCopyRefusalDetail(book, missing)) as { ok: false; error: string };
  // Only a confirmed restore reaches the load (P8: an unconfirmed one returns a plan); its reason is judged there.
  if (args.confirmed === true) {
    const reason = agentRestoreReasonRefusal(args.reason);
    if (reason !== null && !reason.ok) return reason as { ok: false; error: string };
  }
  return { ok: true, book, actsFor: grant.actsFor };
}

function judgesAccess(verb: string, args: Record<string, unknown>): boolean {
  if (ACCESS_JUDGED_VERBS.has(verb)) return true;
  if (verb === 'env_create') return args.policy === 'copy';
  if (verb === 'settings_set' || verb === 'settings_reset' || verb === 'config_apply') return typeof args.key === 'string' && args.key.startsWith('access.');
  // Clause 5: a bundle whose book is on this install is a copy of that book (`portability.ts`, step 0). Which book a
  // bundle holds is known only by reading it, and a prediction never touches the filesystem (security review,
  // 18.12.2026: a caller-named path is no read oracle), so a governed seat's restore is predicted person_only always:
  // never less strict than the engine.
  if (verb === 'restore_backup') return true;
  return false;
}
