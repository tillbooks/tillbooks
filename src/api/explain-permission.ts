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
import { ok, err } from '../core/result.js';
import type { Result } from '../core/result.js';
import { capabilityFor, isGovernedSeat, requiredCapabilitiesFor } from '../core/access/index.js';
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

/**
 * D196 item 8's one-call path, mirrored from `agent-gate.ts` (`ONE_CALL_UNDER_GRANT_VERBS`, `ONE_CALL_SETTING`).
 * Not imported: agent-gate loads the registry, which loads this file. `test/api/explain-permission.test.mjs`
 * pins both copies equal.
 */
export const EXPLAIN_ONE_CALL_VERBS: ReadonlySet<string> = new Set(['ignore_bank_line']);
export const EXPLAIN_ONE_CALL_SETTING = 'agent.ignore_under_grant';
import { explainPrefCall, notOwnSeat } from '../core/customization/prefs.js';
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
  // R1 (N02): only a person confirms a second booking of a receipt; the dispatch refuses an agent's `bookAgain`
  // on any write before anything else, a preference write included (critic, 20.11.2026).
  if (governed && action.kind === 'write' && !noTenant && args.bookAgain !== undefined && args.bookAgain !== false) {
    return answer('refuse', 'human_only', { capabilities, field: 'bookAgain' }, [{ who: 'a person', what: 'only a person confirms a second booking of a receipt' }]);
  }
  // A47: nor does an agent answer for a person that a bill is paid beside an open Anzahlung.
  if (governed && action.kind === 'write' && !noTenant && args.seenPrepaymentIds !== undefined) {
    return answer('refuse', 'person_only', { capabilities, field: 'seenPrepaymentIds' }, [{ who: 'a person', what: 'only a person pays a bill beside an open Anzahlung' }]);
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
  if (!governed || action.kind === 'read') return answer('execute', action.kind === 'read' ? 'read' : 'person', { capabilities });

  // 1. A person's act. A `human-only` verb refuses the agent seat when it RUNS; at dial ask the dispatch drafts
  // it and a person's click runs it (critic, 20.11.2026: `confirm_statement_gap`). So it is refused only on the
  // paths below that would run it for the agent now.
  // A decision verb the owner's grant or word covers runs for the agent, its human-only tag notwithstanding (D196).
  const personsAct = action.consequenceTag === 'human-only' && !decisionDelegated('manage_agent_dial');
  const runsNow = (reason: string, more: Record<string, unknown>): Result =>
    personsAct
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
      'May I make this call, and if not, what would let me? verb is a tool name, input its arguments (optional; some rules read them). Answers verdict (execute, draft: a Vorschlag a person releases, refuse, or for approving or rejecting a Vorschlag decide_per_vorschlag: you may decide and each Vorschlag answers for itself), the reason, the A24 capabilities, the dial family and level, how a draft is released (click, grant, owner_word) and fixes: the setting or verb that would change it and who can. Reads only; the verb may still refuse a field or a state. A caller that is not a member is told only permission_denied (an invitee accepts its invite first).',
      ctxSchema({ verb: STR, input: { type: 'object' } }, ['verb']),
      (ctx, input) => explainPermission(ctx, getAction, input),
    ),
  ];
}
