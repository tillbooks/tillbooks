/**
 * A24's nine verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` precedent).
 *
 * Eight are `ctxAction` registrations. `accept_invite` is the exception and has to be: the accepter
 * is not a member of anything yet, so there is no workspace on the input to resolve a capability
 * against and no capability to resolve. The TOKEN is the authorisation, exactly as it is in every
 * invite flow, and it expires. That makes it a `depsAction`, the same shape `create_workspace` uses
 * for the same structural reason.
 *
 * `whoami` IS THE ONLY VERB IN THIS REPO THAT ANSWERS A PERMISSION QUESTION, and that is a
 * deliberate constraint rather than an accident of scope. Three Studio gates used to read
 * `body.canPost`, `body.canManage` and `body.canUnlock` off `list_journal` and `list_period_locks`;
 * no payload has ever carried any of the three, so each read `undefined !== false` and every gate
 * stood open in every build that shipped. Bolting a permission field onto whatever list happens to
 * be on screen is what made that possible. One verb whose job is the answer is what stops it.
 *
 * As with `fx-actions.ts` and `support-actions.ts`, the helpers arrive as a parameter rather than an
 * import, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  acceptInvite,
  archiveRole,
  defineRole,
  inviteMember,
  listApiTokens,
  listMembers,
  listRoles,
  mintApiToken,
  revokeApiToken,
  revokeMember,
  setRole,
  whoami,
  setMemberSuspended,
  setMemberExpiry,
  explainMemberAccess,
  listActions,
  setRoleActionRights,
  copyRole,
  planAccessNeed,
  roleHistory,
  setMembers,
  prevalidateCopyRole,
  prevalidateDefineRole,
  prevalidateRoleArea,
  prevalidateSetMembers,
  setRoleArea,
  AREA_WORDS,
  MAX_MEMBERS_PER_CALL,
  ROLE_AREAS,
  ROLE_TEMPLATE_IDS,
} from '../core/access/index.js';
import { isAssignableRole } from '../core/access/index.js';
import type { ActionKind } from './actionKind.js';

export interface PermissionActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  depsAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (deps: ApiDeps, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  depsSchema(props: Record<string, unknown>, required: string[]): JsonSchema;
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
}

/** The A24 verbs, in append order. */
export function permissionActions(h: PermissionActionHelpers): readonly ActionDef[] {
  const { ctxAction, depsAction, ctxSchema, depsSchema, withPrevalidate, STR, INT } = h;
  const CAPABILITY_LIST = { type: 'array', items: STR } as const;

  return [
    ctxAction(
      'whoami',
      'read',
      'Report who this session is in a workspace: the actor, the role it holds, and the exact capabilities that role resolves to. The ONE source a client may use to pre-disable a write control. For a member it also names areas, the menu areas this book shows, and lockedPages (show) while the menu keeps pages this person cannot open (setting access.menu_by_role). For the governed agent seat it also carries agentDial, the effective approval-dial level per capability (auto executes, ask drafts), so an agent can predict whether a write will post or wait for approval without holding the owner-only get_agent_dial; while the owner switched on agent.approve_on_owner_word it also carries approveOnOwnerWord { rule, excludedFamilies }, the rule for approving Vorschläge the owner approved in their own message and the dial families that always wait for the owner\'s click (D209, setting agent.owner_word_excluded). While a second person works in the book and the one notice pointing to the Team profile is due (setting access.profile_hint, G23 US-G23.20), it carries profileHint: true, for the agent so it can mention the profile (apply it only through config_diff and a person\'s config_apply). While access.preview_as_role is on, a caller with manage_members may name asRole (a role id of list_roles) beside any read, this one included: the read answers as for a member of that role and never more than the caller may read (viewingAs names it); a write with asRole is refused preview_read_only.',
      ctxSchema({ asRole: STR }),
      (ctx) => whoami(ctx),
    ),
    ctxAction(
      'list_members',
      'read',
      'List everyone bound to this workspace, pending invites included and labelled as pending (a pending member holds no capability at all).',
      ctxSchema(),
      (ctx) => listMembers(ctx),
    ),
    ctxAction(
      'list_roles',
      'read',
      'List every assignable role with its resolved capability bundle and its member count, plus the capability registry. Each role also reads as one word per area (areas: kein, lesen, bearbeiten, freigeben, or teilweise where no word is true; the ticks export and verwalten; choices: the words that would be true if chosen; kein beside a tick: the role holds that tick alone and reads nothing there), its last change from the audit log (changedAt, changedBy), its origin when it was copied (the areas that differ now) and, while access.sod_mode is on, its conflicts. The answer carries the table once (areas: which rights a word stands for; readWith: the right of another area it is read with) and the templates for copy_role.',
      ctxSchema(),
      (ctx) => listRoles(ctx),
    ),
    ctxAction(
      'invite_member',
      'write:correctable:access',
      'Invite someone to this workspace with a role. Writes a pending membership and PREPARES the invite; TILL has no transport and never claims a send, so the token is handed back for the operator to deliver. kind (human, the default, or agent) says what the invitee is: an agent member is the governed seat, its writes draft under the approval dial and its calls land in the trace, on every door including a served one. expiresOn (YYYY-MM-DD) gives the membership a last day (an auditor until 31.03.); absent, it is open-ended. With access.grant_ceiling own_rights a non-owner may invite only to a role whose rights she holds (grant_ceiling); with access.sod_mode warn or refuse a role that combines a pair of access.sod_rules answers conflicts or is refused (sod_conflict).',
      ctxSchema({ email: STR, role: STR, displayName: STR, kind: STR, expiresOn: STR, idempotencyKey: STR }, [
        'email',
        'role',
        'idempotencyKey',
      ]),
      (ctx, input) => inviteMember(ctx, input),
    ),
    depsAction(
      'accept_invite',
      'write:correctable:pre-workspace',
      'Redeem an invite token: bind this session actor to the invited identity and activate the membership. Pre-workspace, because the accepter is not a member yet.',
      depsSchema({ token: STR }, ['token']),
      (deps, input) => acceptInvite(deps, input),
    ),
    ctxAction(
      'set_role',
      'write:reversible:access',
      "Change a member's role. It takes effect on their next call: nothing caches a capability resolution. Demoting the only remaining owner is refused (last_owner). expectedRole (optional): the role you saw; held no longer, member_role_moved.",
      ctxSchema({ memberId: STR, role: STR, expectedRole: STR }, ['memberId', 'role']),
      (ctx, input) => setRole(ctx, input),
    ),
    ctxAction(
      'revoke_member',
      'write:correctable:access',
      "Remove a member's access to this workspace. The person's identity survives, so re-inviting them restores their history. Revoking the only remaining owner is refused (last_owner).",
      ctxSchema({ memberId: STR }, ['memberId']),
      (ctx, input) => revokeMember(ctx, input),
    ),
    withPrevalidate(ctxAction(
      'define_role',
      'write:reversible:access',
      'Create a custom role, or reshape one of the three editable built-ins, as a named subset of the capability registry. A name outside the registry is refused (unknown_capability): a role can only ever recombine capabilities that already gate a real verb. With roleId, omitting capabilities leaves the rights as they are (a rename).',
      ctxSchema({ roleId: STR, name: STR, capabilities: CAPABILITY_LIST, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => defineRole(ctx, input),
    ), (ctx, input) => prevalidateDefineRole(ctx, input)),
    ctxAction(
      'archive_role',
      'write:correctable:access',
      'Soft-flag a custom role so it stops being offered. Never a delete, so historical attributions still resolve, and refused while any member still holds it (role_in_use).',
      ctxSchema({ roleId: STR, idempotencyKey: STR }, ['roleId', 'idempotencyKey']),
      (ctx, input) => archiveRole(ctx, input),
    ),
    // D278 V1, V2 and D281 V5 (Verwaltung, 17.12.2026): pause, last day, explain, action blocks.
    ctxAction(
      'set_member_suspended',
      'write:reversible:access',
      "Pause a member's access (suspended: true) or lift the pause (false). A paused member holds no right from her next call on, her API tokens included; role and history stay, so lifting restores exactly what she had. reason is an optional note, never required. The last active owner cannot be paused (last_owner). Absolute: the same state again writes nothing.",
      ctxSchema({ memberId: STR, suspended: { type: 'boolean' }, reason: STR }, ['memberId', 'suspended']),
      (ctx, input) => setMemberSuspended(ctx, input),
    ),
    ctxAction(
      'set_member_expiry',
      'write:reversible:access',
      "Give a membership a last day (expiresOn YYYY-MM-DD, inclusive), move it (Verlängern), or clear it (null: open-ended). From the next day the member holds no right and list_members says expired. The only active owner cannot be given a last day (last_owner). Absolute.",
      ctxSchema({ memberId: STR, expiresOn: { type: ['string', 'null'] } }, ['memberId']),
      (ctx, input) => setMemberExpiry(ctx, input),
    ),
    ctxAction(
      'explain_member_access',
      'read',
      'Explain access, in one of two directions. memberId: every right the member holds with its source (her role), her status and whether she holds them now (a paused, lapsed or pending member holds nothing), plus her segregation conflicts while access.sod_mode is on. capability or action (an action id is the verb name, po_send): who holds it now and from which role. Exactly one of the three.',
      ctxSchema({ memberId: STR, capability: STR, action: STR }),
      (ctx, input) => explainMemberAccess(ctx, input),
    ),
    ctxAction(
      'list_actions',
      'read',
      'The action catalogue for action rights (D281): every action id (the verb name, po_send) with the rights it needs, filtered by query (a part of the id). With roleId, which actions that role blocks. enabled says whether access.action_rights is on in this book (off: blocks are stored but not applied).',
      ctxSchema({ roleId: STR, query: STR }),
      (ctx, input) => listActions(ctx, input),
    ),
    ctxAction(
      'set_role_action_rights',
      'write:reversible:access',
      "Replace the actions a role blocks (blocked: a list of action ids, the verb names). While access.action_rights is on, a blocked action is refused for every member of the role at the one door (permission_denied with actionBlocked), by hand, by the agent, by a token and when a Vorschlag is approved. Owner and viewer carry no blocks (builtin_fixed); an unknown id is unknown_action. Freeing an action that joins a pair access.sod_mode refuses is sod_conflict; noWayBack names the pairs this change ended. Absolute: the same list again writes nothing.",
      ctxSchema({ roleId: STR, blocked: { type: 'array', items: STR } }, ['roleId', 'blocked']),
      (ctx, input) => setRoleActionRights(ctx, input, (roleId) => isAssignableRole(ctx, roleId)),
    ),
    // US-A24.28, US-A24.29, US-A24.88 (the pick of 23.12.2026): a role in words, a role by copy, several people at once.
    withPrevalidate(
      ctxAction(
        'set_role_area',
        'write:reversible:access',
        "Change one area of a role in the words list_roles answers. Exactly one of: word (kein, lesen, bearbeiten, freigeben; only a word the area offers), export or verwalten (true or false, the ticks beside the word), rights ({ give, take, block, unblock }: single rights, and beside them the single actions the role blocks, stored in one act; no area needed). A word grants and withdraws exactly the difference; kein also drops the two ticks; kein is refused (area_read_elsewhere) while another area's right still reads this one. Judged as define_role. Answers given, taken (blocked, unblocked) and every area that reads differently now, its word and the ticks that moved; rights with the pairs swapped takes it back, unless noWayBack names pairs the change ended while access.sod_mode refuses them. The same word again writes nothing.",
        ctxSchema(
          {
            roleId: STR,
            area: { type: 'string', enum: [...ROLE_AREAS] },
            word: { type: 'string', enum: [...AREA_WORDS] },
            export: { type: 'boolean' },
            verwalten: { type: 'boolean' },
            rights: { type: 'object', properties: { give: CAPABILITY_LIST, take: CAPABILITY_LIST, block: CAPABILITY_LIST, unblock: CAPABILITY_LIST }, additionalProperties: false },
          },
          ['roleId'],
        ),
        (ctx, input) => setRoleArea(ctx, input),
      ),
      (ctx, input) => prevalidateRoleArea(ctx, input),
    ),
    withPrevalidate(
      ctxAction(
        'copy_role',
        'write:reversible:access',
        "Create a role by copy: fromRoleId (any assignable role, its rights and its blocked actions) or template (revision, lohnstelle, kasse, leer). rights ({ give, take }) says what the copy holds differently. With memberId that person gets the new role in the same act (all or nothing, judged as set_role; before is the set_role that takes it back): a person's call only, an agent copies and then calls set_role. expectedRole: the role that person held when you planned it; held no longer, member_role_moved. The new role keeps its origin, so list_roles says where it differs. Judged as the definition of a new role. archive_role takes it back.",
        ctxSchema(
          {
            fromRoleId: STR,
            template: { type: 'string', enum: [...ROLE_TEMPLATE_IDS] },
            name: STR,
            rights: { type: 'object', properties: { give: CAPABILITY_LIST, take: CAPABILITY_LIST }, additionalProperties: false },
            memberId: STR,
            expectedRole: STR,
            idempotencyKey: STR,
          },
          ['name', 'idempotencyKey'],
        ),
        (ctx, input) => copyRole(ctx, input),
      ),
      (ctx, input) => prevalidateCopyRole(ctx, input),
    ),
    ctxAction(
      'plan_access_need',
      'read',
      "How to give one person exactly a need: memberId, may (rights she should hold) and mayNot (rights she should not). Answers today (which of them she holds), met (nothing to do) or proposals, the smallest first: role (another role that exists and gives nothing beyond the need), change (her role, for everybody who has it: people) and new_role (a copy for her alone). Each says every right given and taken, the areas that would read differently, its conflicts (access.sod_mode), why it would be refused today (refused), and the call that carries it out (action, input; copy_role still needs a name and an idempotencyKey). A right brings the reading it needs; without the reading an area is closed. may and mayNot that exclude each other answer need_contradicts_itself. Changes nothing.",
      ctxSchema({ memberId: STR, may: CAPABILITY_LIST, mayNot: CAPABILITY_LIST }, ['memberId']),
      (ctx, input) => planAccessNeed(ctx, input),
    ),
    ctxAction(
      'role_history',
      'read',
      'Who changed a role, when, and which kind of act it was (create, update, set_action_rights, archive), newest first, from the audit log. The log does not hold which rights a change moved.',
      ctxSchema({ roleId: STR }, ['roleId']),
      (ctx, input) => roleHistory(ctx, input),
    ),
    withPrevalidate(
      ctxAction(
        'set_members',
        'write:reversible:access',
        `Change several members in one act, all or nothing: changes is a list (up to ${MAX_MEMBERS_PER_CALL}) of { memberId, role?, expiresOn? (YYYY-MM-DD or null), suspended?, reason? (a note beside a pause) }. Each person is judged and audited as set_role, set_member_expiry and set_member_suspended do it; one refusal (last_owner, self_bound, owner_only) names the memberId and changes nobody. Answers changed and before: the changes that take it back, unless noWayBack names pairs an earlier role joins while access.sod_mode refuses them. The same call again writes nothing.`,
        ctxSchema(
          {
            changes: {
              type: 'array',
              maxItems: MAX_MEMBERS_PER_CALL,
              items: {
                type: 'object',
                properties: { memberId: STR, role: STR, expiresOn: { type: ['string', 'null'] }, suspended: { type: 'boolean' }, reason: STR },
                required: ['memberId'],
                additionalProperties: false,
              },
            },
          },
          ['changes'],
        ),
        (ctx, input) => setMembers(ctx, input),
      ),
      (ctx, input) => prevalidateSetMembers(ctx, input),
    ),
    // D264: personal API tokens. A person mints a bearer token for an agent or MCP client in this
    // workspace; the token acts as its own governed seat with the person's live rights here.
    ctxAction(
      'mint_api_token',
      'write:reversible:access',
      'Mint a personal API token for an agent or MCP client in this workspace. The token acts as its own agent seat (token:<id>) with exactly your rights here, read live, under the approval dial; it never reaches another workspace. The secret is in this answer only (token), stored hashed, never shown again: a replay under the same idempotencyKey answers token:null. expiresInDays 1 to the setting access.api_token_max_days (access.api_token_default_days, 90, when omitted); the setting access.api_tokens off refuses tokens_off. A person only: an agent seat cannot mint (person_only). Revoke with revoke_api_token.',
      ctxSchema({ label: STR, expiresInDays: INT, idempotencyKey: STR }, ['label', 'idempotencyKey']),
      (ctx, input) => mintApiToken(ctx, input),
    ),
    ctxAction(
      'list_api_tokens',
      'read',
      'List your own API tokens in this workspace (label, created, expires, last used, state active/expired/revoked), newest first, plus the token settings here (maxDays, defaultDays, enabled). all: true lists every member\'s tokens with their userId and needs manage_members. Never a secret. A person only.',
      ctxSchema({ all: { type: 'boolean' } }),
      (ctx, input) => listApiTokens(ctx, input),
    ),
    ctxAction(
      'revoke_api_token',
      'write:correctable:access',
      'Revoke one of your own API tokens, or, with manage_members, any member\'s token in this workspace (a leaked token without revoking the person). It stops working on its next request, an open MCP session included. A second revoke answers the same. The token row stays (revoked) so the audit trail keeps its name.',
      ctxSchema({ tokenId: STR }, ['tokenId']),
      (ctx, input) => revokeApiToken(ctx, input),
    ),
  ];
}
