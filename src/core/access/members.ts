/**
 * A24 §4, membership: `whoami`, `listMembers`, `inviteMember`, `acceptInvite`, `setRole`,
 * `revokeMember`.
 *
 * `whoami` IS THE STUDIO'S ONLY PERMISSION SOURCE, and that is worth stating here because the
 * alternative already shipped and was wrong. Three Studio gates used to read `body.canPost`,
 * `body.canManage` and `body.canUnlock` off `list_journal` and `list_period_locks`. No payload has
 * ever carried any of the three, so each expression evaluated `undefined !== false` and every gate
 * stood open in every build. The lesson is not "declare the payload" (that is how they were found);
 * it is that a permission answer must come from ONE verb whose job is to answer it, rather than
 * being bolted onto whatever list happened to be on screen. `whoami` is that verb, and no other
 * payload in this repo will carry a permission field.
 *
 * A PENDING MEMBER HOLDS NOTHING. `accepted_at IS NULL` resolves exactly like "not a member" in
 * `capability.ts`, so an invite grants no access until it is redeemed. That matters more here than
 * it looks: the invite is delivered by the operator (P8, there is no transport in the MIT core), so
 * the window between writing the row and the invitee actually holding the grant can be days.
 */

import { applyAccessChange } from './accessWrite.js';
import { makeContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import { requireString, optionalText } from '../ledger/inputGuards.js';
import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS, OWNER_ROLE } from './capabilities.js';
import { isMemberKind, MEMBER_KINDS, SERVED_STRANGER_ACTOR } from './actors.js';
import type { MemberKind } from './actors.js';
import { isGovernedSeat, isProvisioned, memberFor, membershipLapsed, membershipToday, resolveCapabilities } from './capability.js';
import { isAssignableRole } from './roles.js';
import { DIAL_CAPABILITIES, effectiveDialLevel } from '../agent/dial.js';
import type { DialLevel } from '../agent/dial.js';
import { activeOwnerWordGrant, ownerWordExcludedFamilies, OWNER_WORD_RULE } from '../agent/decisionGrant.js';
import { sodConflictsOf, sodMode, noWayBackTo, roleMoved } from './accessRules.js';
import { isActionId } from './sodRules.js';
import { requiredCapabilitiesFor } from './actionCapabilities.js';
import { bookMenuOf } from '../settings/bookMenu.js';
import { roleViewOf } from './roleView.js';
import { profileHintDue } from './profileHint.js';

/** How long an unredeemed invite stays valid, in days. */
export const INVITE_VALIDITY_DAYS = 14;

export interface MemberView {
  memberId: string;
  userId: string;
  email: string | null;
  displayName: string | null;
  /** The D13 session actor this member is recognised by, or null while the invite is pending. */
  actorId: string | null;
  /** M01 US-M01.3: a person or a machine. An `agent` member is the governed seat (F-08 d). */
  kind: MemberKind;
  role: string;
  /**
   * D278 V1: `suspended` (paused, US-M01.13) and `expired` (past its last day, US-A24.39) join the two
   * states of before; both hold no capability. Pending wins over both: an invite not yet redeemed is pending.
   */
  status: 'pending' | 'active' | 'suspended' | 'expired';
  invitedAt: string;
  acceptedAt: string | null;
  /** When the membership was paused, or null. */
  suspendedAt: string | null;
  /** The note given with the pause, or null (D287: never required). */
  suspendReason: string | null;
  /** The membership's last day (`YYYY-MM-DD`, inclusive), or null for open-ended (today's behaviour). */
  expiresOn: string | null;
  /** D278 V2 (US-A24.50): the member's last recorded act in this workspace (the audit trail), or null. */
  lastActiveAt: string | null;
}

interface MemberRow {
  member_id: string;
  user_id: string;
  email: string | null;
  display_name: string | null;
  actor_id: string | null;
  kind: string;
  role: string;
  invited_at: string;
  accepted_at: string | null;
  suspended_at: string | null;
  suspend_reason: string | null;
  expires_on: string | null;
  last_active_at: string | null;
}

function memberStatus(row: MemberRow): MemberView['status'] {
  if (row.accepted_at === null) return 'pending';
  if (row.suspended_at !== null) return 'suspended';
  if (membershipLapsed(row.expires_on)) return 'expired';
  return 'active';
}

function toMemberView(row: MemberRow): MemberView {
  return {
    memberId: row.member_id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    actorId: row.actor_id,
    kind: isMemberKind(row.kind) ? row.kind : 'human',
    role: row.role,
    status: memberStatus(row),
    invitedAt: row.invited_at,
    acceptedAt: row.accepted_at,
    suspendedAt: row.suspended_at,
    suspendReason: row.suspend_reason,
    expiresOn: row.expires_on,
    lastActiveAt: row.last_active_at,
  };
}

/** §H-TENANT: the workspace is the whole predicate, never a filter applied afterwards. */
/**
 * The members as the engine names them inside another answer (who does a closing step), ungated: a name beside a record
 * is what `describeActor` already gives a reader of the books. A caller that ANSWERS the member list uses `listMembers`.
 */
export function membersForNaming(ctx: WorkspaceContext): readonly MemberView[] {
  return readMembers(ctx).map(toMemberView);
}

function readMembers(ctx: WorkspaceContext): MemberRow[] {
  return ctx.store.db
    .prepare(
      `SELECT m.id AS member_id, m.user_id, u.email, u.display_name, u.actor_id, u.kind,
              m.role, m.invited_at, m.accepted_at, m.suspended_at, m.suspend_reason, m.expires_on,
              (SELECT MAX(a.at) FROM audit_log a
                WHERE a.workspace_id = m.workspace_id AND a.actor = u.actor_id) AS last_active_at
         FROM workspace_member m
         JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ?
        ORDER BY m.invited_at, m.id`,
    )
    .all(ctx.workspaceId) as MemberRow[];
}

/**
 * How many ACTIVE owners this workspace has: accepted, not paused, not past their last day. The `last_owner`
 * rail reads exactly this (D278 V1: before, "accepted" alone; a paused owner holds nothing, so it no longer
 * counts as the somebody who can still grant `manage_members`).
 */
export function activeOwnerCount(ctx: WorkspaceContext): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM workspace_member
        WHERE workspace_id = ? AND role = ? AND accepted_at IS NOT NULL AND suspended_at IS NULL
          AND (expires_on IS NULL OR expires_on >= ?)`,
    )
    .get(ctx.workspaceId, OWNER_ROLE, membershipToday()) as { n: number };
  return row.n;
}

/** Is this stored membership an active owner (the one `activeOwnerCount` counts)? */
export function isActiveOwnerRow(row: { role: string; accepted_at: string | null; suspended_at?: string | null; expires_on?: string | null }): boolean {
  return row.role === OWNER_ROLE && row.accepted_at !== null && (row.suspended_at ?? null) === null && !membershipLapsed(row.expires_on ?? null);
}

/** A calendar date `YYYY-MM-DD` that exists (31.02. does not). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Does this actor hold an ACCEPTED membership in ANY workspace? (D111, served-mode create gate.)
 *
 * This is a membership-EXISTENCE query, deliberately NOT a second capability resolver (`capabilityFor`
 * stays the only place that answers "may this actor do X in workspace W"). It answers a different,
 * narrower question the pre-workspace `create_workspace` verb needs and cannot ask of `capabilityFor`,
 * because there is no workspace to resolve against yet: "is this subject seated ANYWHERE?"
 *
 * `accepted_at IS NOT NULL` is the same "seated, not merely pending" predicate `memberFor` uses: a
 * pending invitee holds nothing, so it is not "already seated in at least one workspace" (D111). The
 * join on `user.actor_id = ?` is the D13 seam A24 resolves on, so a served `member:<user_id>` matches
 * its own accepted rows and the `SERVED_STRANGER_ACTOR` sentinel (bound to no `user`) matches nothing.
 */
export function holdsAnyMembership(store: SqliteStore, actor: string): boolean {
  const row = store.db
    .prepare(
      `SELECT 1 AS present
         FROM workspace_member m
         JOIN user u ON u.id = m.user_id
        WHERE u.actor_id = ? AND m.accepted_at IS NOT NULL
          -- D278 V1 (critic F4): a paused or lapsed seat is not "seated" either.
          AND m.suspended_at IS NULL AND (m.expires_on IS NULL OR m.expires_on >= ?)
        LIMIT 1`,
    )
    .get(actor, membershipToday()) as { present: number } | undefined;
  return row !== undefined;
}

/**
 * Claim an unprovisioned workspace, seating EVERY D13 actor as an accepted `owner`.
 *
 * This is the one moment a workspace stops being ungated, and it is deliberately attached to the
 * FIRST INVITE rather than to a separate "claim" verb. An owner reaching for the Members screen to
 * add a bookkeeper is exactly the person who should be the owner, and asking them to first claim a
 * workspace they have been using alone for months is a step whose only content is a tautology. The
 * alternative, seating nobody, locks the operator out of their own books the instant the second
 * person is invited.
 *
 * WHY ALL OF THEM AND NOT JUST THE CALLER (D50, owner-decided 29.07.2026). Seating `ctx.actor` alone
 * was measurably a silent lockout, and it landed on the product's core promise. D13 models the actor
 * as the closed set `{studio, agent}`, so the owner's first invite FROM THE STUDIO made the matrix
 * authoritative with only `studio` in it, and every subsequent `till mcp` call lost every write:
 *
 *     agent post (unprovisioned) = true
 *     studio invite              = true
 *     agent post (after invite)  = false permission_denied capability=post role=null
 *
 * Nothing in the invite result, in `whoami` or on the Members surface said so. In an MCP-first
 * product that is the highest-traffic consequence of A24 landing at all.
 *
 * THE COST, WHICH IS REAL AND IS MADE VISIBLE RATHER THAN HIDDEN. The agent starts as an owner, so
 * whoever reaches the MCP socket holds every capability until the operator narrows them. That is
 * defensible only because holding the socket already means holding the SQLite file, which is the
 * same trust boundary the embedder argument in `capability.ts` rests on. It is NOT a reason to leave
 * anything else open, and it is not folklore: the agent is a row in `workspace_member`, so it shows
 * up on the Members surface with its own role selector and its own revoke button, exactly like a
 * person. Narrowing it to `agent` or `viewer`, or revoking it outright, is one click.
 *
 * IT COUNTS TOWARD `last_owner`, deliberately. The rail exists so a workspace can never reach a state
 * where nobody can grant `manage_members` again, and an accepted `owner` reachable over the MCP
 * socket is such a somebody. So after provisioning there are TWO accepted owners: the operator can
 * revoke the agent, and is then refused when they try to revoke themselves. That is the rail doing
 * its job, on a count that is now honest about who really holds the workspace.
 *
 * A no-op once any member row exists.
 */
export function seatFirstOwner(ctx: WorkspaceContext): string | undefined {
  if (isProvisioned(ctx.store, ctx.workspaceId)) return undefined;
  // The rows are written by `accessWrite.ts` (`system.seat_first_owner`), allowed only while the book is unprovisioned.
  const seated = applyAccessChange(ctx, { kind: 'system.seat_first_owner' });
  if (!seated.ok) return undefined;
  return (seated as unknown as { memberId: string | null }).memberId ?? undefined;
}

/**
 * Who the caller is here, what role they hold, and exactly which capabilities that resolves to.
 *
 * `provisioned:false` is reported rather than hidden behind a synthetic owner grant, because the
 * Studio needs to say two different things: "you are the owner" and "nobody has claimed this
 * workspace yet, so everything is open and inviting anyone will make you the owner".
 */
export function whoami(ctx: WorkspaceContext): Result {
  const view = roleViewOf(ctx.workspaceId, ctx.actor);
  const mine = ownWhoami(ctx);
  if (view === null || view === 'elsewhere' || !mine.ok) return mine;
  // US-A24.32: the caller stays the caller (actor, member, user); the role and what it opens are the viewed role's, as far
  // as the caller holds it, and `viewingAs` says that this is a view. The caller's own dial and notices are not the role's.
  const { agentDial: _dial, approveOnOwnerWord: _word, profileHint: _hint, ...answer } = mine as unknown as Record<string, unknown>;
  const own = new Set(answer['capabilities'] as readonly Capability[]);
  const capabilities = resolveCapabilities(ctx.store, ctx.workspaceId, view.roleId).filter((c) => own.has(c));
  return ok({ ...answer, role: view.roleId, capabilities, viewingAs: view.roleId });
}

function ownWhoami(ctx: WorkspaceContext): Result {
  // A35 critic F1: the ADVERTISEMENT stays honest with the decision point. `capabilityFor` runs a
  // step 0 that denies the governed seat its own governor (`manage_agent_dial`) before any role
  // resolution, so whoami subtracts the same capability for the same seat: a Studio (or any client)
  // reading whoami must never render a control the engine will refuse. F-08 (d): the seat is
  // `isGovernedSeat` (the local `agent` OR a served member of kind `agent`), the same rule step 0 reads.
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const advertise = (bundle: readonly Capability[]): readonly Capability[] =>
    governed ? bundle.filter((c) => c !== 'manage_agent_dial') : bundle;

  // F-08 / A35 critic F1's second honest route: THE GOVERNED SEAT MAY READ THE LEVELS THAT GOVERN IT,
  // without ever holding its governor. `get_agent_dial` stays denied to this seat (it is the owner's
  // view, rides `manage_agent_dial`, and carries the attribution rows); this is the levels ONLY, the
  // EFFECTIVE level per capability (what the next write will do: `auto` executes, `ask` drafts), and
  // it is attached to the one read every agent already makes first (J3.10, J5.1, J6.6 all open with
  // `whoami`). Chosen over a new verb because it adds no verb to the census, no second permission
  // question, and no round trip: the answer rides the call that asks "what may I do here". Absent for
  // every other seat, so a human's payload is byte-compatible with before.
  //
  // Governance critic F2 (2026-09-05): the dial is THIS workspace's configuration, and a governed seat
  // that is not seated here holds nothing (M01 F1, D111). So the levels are computed lazily and spread
  // on the SEATED branches only (the local unprovisioned owner and the accepted member), never on the
  // not-a-member branch: a served agent member of mandate A reading `whoami` on mandate B used to get
  // B's grants (`post: auto`) beside `role: null`, on `/mcp` and on the REST twin alike.
  // D209: while the owner's setting `agent.approve_on_owner_word` is live, the governed seat also reads the one
  // rule for approving on the owner's word, on the same read it makes first (absent otherwise, so every other
  // payload is byte-compatible with before). Its amendment (18.11.2026): `excludedFamilies`, the dial families in
  // force that the owner's word never approves (`agent.owner_word_excluded`), so the agent knows before it tries.
  const dialFor = (): { agentDial?: Record<string, DialLevel>; approveOnOwnerWord?: { rule: string; excludedFamilies: string[] } } =>
    governed
      ? {
          agentDial: Object.fromEntries(DIAL_CAPABILITIES.map((c) => [c, effectiveDialLevel(ctx, c).effective])),
          ...(activeOwnerWordGrant(ctx) !== null ? { approveOnOwnerWord: { rule: OWNER_WORD_RULE, excludedFamilies: DIAL_CAPABILITIES.filter((c) => ownerWordExcludedFamilies(ctx).has(c)) } } : {}),
        }
      : {};

  // M01: the two additive fields every branch carries. `identitySource` defaults to `local_client`
  // (a laptop session), `subject` is the proxy-attested subject in served mode and null locally. Keys
  // are camelCase to match the existing `isMember`/`memberId` payload; the VALUES are the §H-ENUM
  // `IdentitySource` strings. Local payloads are byte-compatible except for these two fields.
  const identity = {
    identitySource: ctx.identitySource ?? 'local_client',
    subject: ctx.subject ?? null,
  } as const;

  // Read once and report the SAME value from every branch (§H-TENANT honesty): a served non-member of
  // an unprovisioned foreign workspace must not be told `provisioned:true`.
  const provisioned = isProvisioned(ctx.store, ctx.workspaceId);

  // M01: the SERVED STRANGER (authenticated by the proxy, matched to no `user.subject`) must read
  // exactly as "signed in, not a member", REGARDLESS of provisioning. `capabilityFor` denies it even
  // on an unprovisioned workspace (step 0-b), so advertising the open bundle here would be the exact
  // whoami-lies-to-the-Studio defect A35 F1 forbids. This is the one verb a stranger reaches, and it
  // must render the not-a-member state that names the subject and points at an invite (US-M01.4 error).
  if (ctx.actor === SERVED_STRANGER_ACTOR) {
    return ok({
      actor: ctx.actor,
      ...identity,
      provisioned,
      isMember: false,
      memberId: null,
      userId: null,
      role: null,
      capabilities: [] as readonly Capability[],
    });
  }

  // M01 critic F1: the unprovisioned OWNER advertisement is LOCAL-ONLY, mirroring `capabilityFor` step 1.
  // The open bundle exists for the persona-F solo owner who holds the SQLite file; a SERVED subject reaches
  // this engine across the proxy and does NOT hold the file, so a served member of ANOTHER mandate must
  // never be advertised owner on a workspace nobody has claimed yet. It falls through to `memberFor` below,
  // which finds no membership in THIS workspace and renders the not-a-member state. Advertising the owner
  // bundle to a served non-member here would be the whoami-lies-to-the-Studio defect A35 F1 forbids, and
  // the write it advertised would be refused by `capabilityFor` anyway.
  if (!provisioned && identity.identitySource === 'local_client') {
    return ok({
      actor: ctx.actor,
      ...identity,
      provisioned: false,
      isMember: false,
      memberId: null,
      userId: null,
      role: OWNER_ROLE,
      capabilities: advertise(CAPABILITY_IDS),
      ...dialFor(),
    });
  }

  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  // D278 V1 (US-M01.13, US-A24.39): a seated member who is PAUSED or past her last day holds nothing, and says
  // why, so the Studio renders «Dein Zugang ist pausiert» instead of the not-a-member page. No dial levels.
  if (member !== undefined && member.accepted && (member.suspended || member.expired)) {
    return ok({
      actor: ctx.actor,
      ...identity,
      provisioned,
      isMember: true,
      memberId: member.memberId,
      userId: member.userId,
      role: member.role,
      capabilities: [] as readonly Capability[],
      ...(member.suspended ? { suspended: true } : { expired: true }),
    });
  }
  if (member === undefined || !member.accepted) {
    return ok({
      actor: ctx.actor,
      ...identity,
      provisioned,
      isMember: false,
      memberId: member?.memberId ?? null,
      userId: member?.userId ?? null,
      role: null,
      capabilities: [] as readonly Capability[],
      // No `agentDial` here (critic F2): a seat that holds nothing in this workspace reads none of
      // its configuration, the dial included.
    });
  }

  return ok({
    actor: ctx.actor,
    ...identity,
    provisioned,
    isMember: true,
    memberId: member.memberId,
    userId: member.userId,
    role: member.role,
    capabilities: advertise(resolveCapabilities(ctx.store, ctx.workspaceId, member.role)),
    // start-1 (22.12.2026): the names of the areas this book's menu shows, so a person without the right to read the
    // settings still gets the book's own menu. On this branch only: a stranger, a non-member, a pending or paused
    // person and an unprovisioned book read exactly what they read before.
    ...bookMenuOf(ctx),
    ...dialFor(),
    // G23 US-G23.20 (D278.3): while the one notice pointing to the Team profile is due for this caller (for the agent:
    // for a person who has not closed it), so the Studio shows it and an agent can mention it. Absent otherwise, so
    // every other payload is byte-compatible with before. Only a seated member can be due: an unprovisioned book has no
    // second person.
    ...(profileHintDue(ctx) ? { profileHint: true } : {}),
  });
}

/**
 * Everyone bound to this workspace, pending invites included and labelled as such. D278 V4: while `access.sod_mode`
 * is not `off`, each member whose role combines a pair of `access.sod_rules` carries `conflicts` (absent otherwise,
 * so the payload of a book that switched nothing is the payload of before plus the V1/V2 fields).
 */
export function listMembers(ctx: WorkspaceContext): Result {
  const views = readMembers(ctx).map(toMemberView);
  if (sodMode(ctx) === 'off') return ok({ members: views });
  const byRole = new Map<string, string[]>();
  const conflictsOf = (role: string): string[] => {
    const known = byRole.get(role);
    if (known !== undefined) return known;
    const found = sodConflictsOf(ctx, role, resolveCapabilities(ctx.store, ctx.workspaceId, role));
    byRole.set(role, found);
    return found;
  };
  return ok({ members: views.map((m) => { const c = conflictsOf(m.role); return c.length > 0 ? { ...m, conflicts: c } : m; }) });
}

export interface InviteMemberInput {
  email?: string;
  role?: string;
  displayName?: string;
  /**
   * M01 US-M01.3 (F-08 d): `human` (default) or `agent`. The INVITER says what the invitee is; the
   * session that later accepts never declares it. An `agent` member is the governed seat wherever it
   * enters (the dial drafts its writes, the trace records its calls, it never holds `manage_agent_dial`).
   */
  kind?: string;
  /** D278 V1 (US-A24.39): the membership's last day, `YYYY-MM-DD`; absent = open-ended (today). */
  expiresOn?: string | null;
  idempotencyKey?: string;
}

/**
 * Write a pending membership and prepare the invite the OPERATOR delivers (P8, outbound).
 *
 * NOTHING IS SENT, and the answer says so. There is no transport in the MIT core (see
 * `EmailRelayPort` in `core/context.ts`: a local-first engine that shipped its own SMTP client
 * would be claiming a delivery guarantee it cannot make offline), so this returns the token and the
 * recipient and reports `delivery: 'prepared'`. Claiming a send TILL cannot observe is the exact
 * dishonesty `sendInvoice` already refuses.
 */
export function inviteMember(ctx: WorkspaceContext, input: InviteMemberInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;

  const guard =
    requireString(input.email, 'email') ??
    requireString(input.role, 'role') ??
    optionalText(input.displayName, 'displayName') ??
    // D156 critic F1: the schema requires the key, so the engine does too.
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const email = (input.email as string).trim().toLowerCase();
  const role = input.role as string;
  // §H-ENUM: an unknown kind is refused structurally (the `unknown_role` shape), never coerced.
  if (input.kind !== undefined && !isMemberKind(input.kind)) {
    return err('invalid_input', { field: 'kind', allowed: [...MEMBER_KINDS] });
  }
  const kind: MemberKind = isMemberKind(input.kind) ? input.kind : 'human';

  const key = input.idempotencyKey;
  const hasKey = typeof key === 'string' && key.length > 0;
  if (hasKey) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'invite_member');
    if (replayed !== undefined) return replayed;
  }

  if (!isAssignableRole(ctx, role)) return err('unknown_role', { role });
  const expiresOn = input.expiresOn ?? null;
  if (expiresOn !== null && !isCalendarDate(expiresOn)) return err('invalid_input', { field: 'expiresOn', format: 'YYYY-MM-DD' });
  // Who may grant what (person only, the ceiling, the owner's bounds, the segregation pairs) is judged by
  // `applyAccessChange`; on an unprovisioned book its writer seats the D13 owners first (D50).

  const existingUser = ctx.store.db
    .prepare('SELECT id, kind FROM user WHERE email = ?')
    .get(email) as { id: string; kind: string } | undefined;
  /**
   * F-11 / J8.8 (friction ledger, 2026-09-06): the pending member row a re-invite REPLACES.
   *
   * A pending membership whose every invite has expired is not "already a member", it is a dead
   * end: the invitee cannot redeem (`invite_expired`) and the owner could not re-invite
   * (`already_member`), so neither side had a way out. Such a row is replaced in place: the SAME
   * member id, a fresh token, the role of the new invite, `invited_at` moved to now. An ACCEPTED
   * membership, or a pending one whose invite is still live, stays `already_member` exactly as
   * before: this widens nothing for a seated member and mints no second token beside a live one.
   */
  if (existingUser !== undefined) {
    const already = ctx.store.db
      .prepare('SELECT id, accepted_at FROM workspace_member WHERE workspace_id = ? AND user_id = ?')
      .get(ctx.workspaceId, existingUser.id) as { id: string; accepted_at: string | null } | undefined;
    if (already !== undefined) {
      const liveInvite = ctx.store.db
        .prepare(
          'SELECT token FROM invite WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND expires_at >= ? LIMIT 1',
        )
        .get(ctx.workspaceId, email, ctx.clock.now()) as { token: string } | undefined;
      if (already.accepted_at !== null || liveInvite !== undefined) {
        return err('already_member', { email, memberId: already.id });
      }
    }
    // The kind is a property of the IDENTITY, not of one membership: one email is one principal
    // across every mandate on this machine (see the schema note on `user`). An invite that would
    // re-declare a person as a machine, or a machine as a person, is refused rather than silently
    // rewriting whether the dial governs every workspace that identity already sits in.
    if (input.kind !== undefined && existingUser.kind !== kind) {
      return err('member_kind_mismatch', { email, kind: existingUser.kind, requested: kind });
    }
  }
  const run = (): Result =>
    applyAccessChange(ctx, {
      kind: 'member.invite',
      email,
      role,
      displayName: (input.displayName as string | undefined) ?? null,
      memberKind: kind,
      expiresOn,
    });

  return hasKey
    ? ctx.store.rememberIdempotent(ctx.workspaceId, key as string, 'invite_member', run)
    : run();
}

export interface AcceptInviteDeps {
  store: SqliteStore;
  clock: Clock;
  ids: IdGen;
  actor: string;
  /**
   * M01: the proxy-attested subject, present ONLY in served mode. Its presence is what switches
   * `acceptInvite` from D13 actor binding (local) to subject binding (served): the invited email must
   * match this subject (`invite_subject_mismatch`), and the accepted `user` is bound by `subject` +
   * `actor_id = member:<user_id>` rather than by the session's D13 actor. Absent on every local install.
   */
  subject?: string | undefined;
}

/**
 * Redeem an invite: bind the CALLING actor to the invited identity and activate the membership.
 *
 * PRE-WORKSPACE by necessity, which is why it is a `depsAction` and not a ctx verb: the accepter is
 * not a member of anything yet, so there is no capability to resolve and no workspace to resolve it
 * against. The token IS the authorisation, exactly as it is in every invite flow, and it expires.
 *
 * `actor_already_bound` is the one rejection worth explaining. In the local tier the actor set is
 * D13's closed registry (`studio`, `agent`), so two different invited people cannot both be `studio`
 * on one machine without one silently becoming the other. Refusing is the only honest answer
 * available without authentication, and it is the rejection a cloud tier with real subjects never
 * sees.
 *
 * `actor_already_member` IS NEW, AND D50 IS WHY. Provisioning now seats BOTH D13 actors, so on a
 * local install `studio` and `agent` are already accepted members before any invite is written, and
 * an accept from either of them can no longer succeed. That is not a regression to route around: it
 * is what "the agent is a seated member you narrow or revoke" means. What WOULD be a regression is
 * answering `actor_already_bound` ("this session belongs to another person, accept from the session
 * it was meant for") to an operator who is looking straight at the agent's own row on the Members
 * surface. So the case is told apart and named: this session already has access HERE, at this role,
 * and the move is `set_role` on the row it already has.
 *
 * The invite itself is untouched by the refusal. It stays pending and stays redeemable by an actor
 * that is not seated, which is the `treuhand:mueller`-shaped subject `src/api/session.ts` describes
 * and the shape a cloud tier will bring.
 *
 * ONE IMMEDIATE TRANSACTION. The accept is three writes: the user's binding, the membership's
 * `accepted_at` and the invite's `accepted_at`. As bare autocommit statements, a lock wait that timed
 * out on the last one left the membership active and the invite pending, and the retry the banner
 * asks for was refused (`actor_already_member`), so the invite was never marked accepted (critic R2,
 * probe q7). Under `store.tx` the three commit together or not at all, the checks above them run on
 * the same snapshot under the write lock, and a lock wait can only time out at the BEGIN, before
 * anything is written.
 */
export function acceptInvite(deps: AcceptInviteDeps, input: { token?: unknown }): Result {
  return deps.store.tx(() => acceptInviteUnderLock(deps, input));
}

/** The body of `acceptInvite`, run inside its one transaction. */
function acceptInviteUnderLock(deps: AcceptInviteDeps, input: { token?: unknown }): Result {
  const guard = requireString(input.token, 'token');
  if (guard) return guard;
  const token = input.token as string;

  const invite = deps.store.db
    .prepare('SELECT token, workspace_id, email, role, expires_at, accepted_at FROM invite WHERE token = ?')
    .get(token) as
    | { token: string; workspace_id: string; email: string; role: string; expires_at: string; accepted_at: string | null }
    | undefined;
  if (invite === undefined) return err('invite_not_found', { token });

  // M01, SERVED MODE ONLY: the accepting session's proxy-attested subject must match the invited email
  // (case-insensitive; `invite.email` is stored lowercased). This is the rung A24 §3 could not reach on
  // a local install ("a member's identity is only as strong as the transport that declares it"): with a
  // proxy vouching for the subject, a bearer-token invite is no longer redeemable by any signed-in
  // stranger who holds the token (US-M01.2 error, Alice cannot redeem Bob's token). Checked BEFORE the
  // replay and expiry branches so a wrong subject learns nothing about the invite's state either.
  // `deps.subject` is present ONLY in served mode, so a local accept skips this entirely and behaves
  // exactly as before.
  if (deps.subject !== undefined) {
    const attested = deps.subject.trim().toLowerCase();
    if (attested !== invite.email) {
      return err('invite_subject_mismatch', { subject: deps.subject, email: invite.email });
    }
  }

  const now = deps.clock.now();
  if (invite.accepted_at !== null) {
    // A replay of a completed accept settles to the same state rather than rejecting: this verb is
    // absolute (§H-IDEMPOTENT) and carries no key, so the second call must be the first call's answer.
    //
    // F-11 critic F3: "settles to the same state" is only `ok` while that state is STILL a seat. A
    // redeemed token replayed after the member was revoked (no row) or revoked-then-re-invited (a new
    // PENDING row, `accepted_at IS NULL`) used to answer `ok` while seating nobody, and the Studio,
    // reading any `ok` as success, silently re-rendered the not-a-member page. So the replay settles to
    // `ok` ONLY when the membership for this email in this workspace is currently ACCEPTED; otherwise the
    // token is spent for a seat that no longer exists and the honest answer is the same "invalid code"
    // refusal a stranger's bad token gets.
    const member = deps.store.db
      .prepare(
        `SELECT m.id, m.accepted_at FROM workspace_member m JOIN user u ON u.id = m.user_id
          WHERE m.workspace_id = ? AND u.email = ?`,
      )
      .get(invite.workspace_id, invite.email) as { id: string; accepted_at: string | null } | undefined;
    if (member === undefined || member.accepted_at === null) {
      return err('invite_not_found', { token });
    }
    return ok({ workspaceId: invite.workspace_id, role: invite.role, memberId: member.id });
  }
  if (invite.expires_at < now) return err('invite_expired', { token, expiresAt: invite.expires_at });

  const user = deps.store.db
    .prepare('SELECT id, actor_id FROM user WHERE email = ?')
    .get(invite.email) as { id: string; actor_id: string | null } | undefined;
  if (user === undefined) return err('invite_not_found', { token });

  // Told apart BEFORE the generic clash, because after D50 this is the common case on a local
  // install and the generic answer would be actively misleading. See the module note.
  const seated = memberFor(deps.store, invite.workspace_id, deps.actor);
  if (seated !== undefined && seated.accepted) {
    return err('actor_already_member', {
      actor: deps.actor,
      memberId: seated.memberId,
      role: seated.role,
    });
  }

  const clash = deps.store.db
    .prepare('SELECT id FROM user WHERE actor_id = ? AND id <> ?')
    .get(deps.actor, user.id) as { id: string } | undefined;
  if (clash !== undefined) return err('actor_already_bound', { actor: deps.actor });

  const member = deps.store.db
    .prepare('SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?')
    .get(invite.workspace_id, user.id) as { id: string } | undefined;
  if (member === undefined) return err('invite_not_found', { token });

  // M01: in served mode the identity is the SUBJECT, so the user is bound by `subject` and stamps with
  // the stable `member:<user_id>` actor (which equals what `resolveServedActor` will compute on the
  // subject's next request, so `memberFor` resolves it). In local mode the D13 actor is bound into
  // `actor_id`. The writes and the judgement (the INVITER re-judged in `invite.workspace_id`, a bound
  // identity never rebound: `actor_rebind`) are `accessWrite.ts`'s (`member.accept`).
  const ctx = makeContext(deps.store, {
    workspaceId: invite.workspace_id,
    actor: deps.actor,
    ids: deps.ids,
    clock: deps.clock,
    ...(deps.subject !== undefined ? { subject: deps.subject, identitySource: 'served_subject' as const } : {}),
  });
  return applyAccessChange(ctx, { kind: 'member.accept', token, ...(deps.subject !== undefined ? { subject: deps.subject } : {}) });
}

export interface SetRoleInput {
  memberId?: string;
  role?: string;
  /** The role the caller saw; the person holding another one now, it is refused (`roleMoved`). */
  expectedRole?: unknown;
}

/**
 * Change a member's role. Takes effect on their NEXT call, because nothing caches a resolution.
 *
 * `last_owner` fires on demoting the only accepted owner, for the same reason `revokeMember` has
 * the rail: a workspace with no owner cannot grant `manage_members` to anyone ever again, and no
 * verb in this engine can repair that from inside.
 */
export function setRole(ctx: WorkspaceContext, input: SetRoleInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;

  const guard = requireString(input.memberId, 'memberId') ?? requireString(input.role, 'role');
  if (guard) return guard;
  const memberId = input.memberId as string;
  const role = input.role as string;

  if (!isAssignableRole(ctx, role)) return err('unknown_role', { role });

  const row = ctx.store.db
    .prepare('SELECT role, accepted_at, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, memberId) as { role: string; accepted_at: string | null; suspended_at: string | null; expires_on: string | null } | undefined;
  if (row === undefined) return err('member_not_found', { memberId });
  const moved = roleMoved(memberId, row.role, input.expectedRole);
  if (moved !== null) return moved;

  if (row.role === role) return ok({ memberId, role });
  // Person only, the last anchor, the ceiling, the owner's bounds and the pairs: the judge of `applyAccessChange`.
  const done = applyAccessChange(ctx, { kind: 'member.role', memberId, role });
  return done.ok ? { ...done, ...noWayBackTo(ctx, row.role) } : done;
}

/**
 * Remove a member's access.
 *
 * The row is DELETED rather than soft-flagged, which is the opposite of `archiveRole`, and the
 * asymmetry is deliberate. A role is referenced by historical `created_by` stamps and must stay
 * resolvable to a name; a membership is a live grant and nothing but the grant, and the audit trail
 * already holds who did what under it. Keeping a revoked grant as a row would leave a thing that
 * looks like access in the table access is read from, which is the wrong shape for the one table in
 * this schema whose absence is the security property.
 *
 * The `user` row survives, so re-inviting the same person restores their history.
 */
export function revokeMember(ctx: WorkspaceContext, input: { memberId?: string }): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;

  const guard = requireString(input.memberId, 'memberId');
  if (guard) return guard;
  const memberId = input.memberId as string;

  const row = ctx.store.db
    .prepare('SELECT role, accepted_at, suspended_at, expires_on, user_id FROM workspace_member WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, memberId) as
    | { role: string; accepted_at: string | null; suspended_at: string | null; expires_on: string | null; user_id: string }
    | undefined;
  // A replay of a completed revoke settles rather than rejecting (§H-IDEMPOTENT): this verb is
  // absolute, so the second call must answer what the first one made true.
  if (row === undefined) return ok({ memberId, revoked: true });
  // The writer (`member.revoke`) deletes the row, expires the address's un-accepted invites (F-11 critic F1: a
  // cancelled invitation must not redeem into a later membership), revokes the person's API tokens in this book
  // (D264) and leaves the tombstone `member_revocation` (clause 4). The last anchor and who may revoke whom: the judge.
  return applyAccessChange(ctx, { kind: 'member.revoke', memberId });
}

export interface SetMemberSuspendedInput {
  memberId?: unknown;
  suspended?: unknown;
  reason?: unknown;
}

/**
 * D278 V1 (US-M01.13): pause a membership, or lift the pause. Absolute (a replay of the same state writes nothing).
 *
 * A paused member holds no capability from her next call on (`capabilityFor`), her API tokens with her; the row, its
 * role and its history stay, so lifting the pause restores exactly what she had. The reason is a note, never
 * required (D287 point 6): the Studio offers the field only when `audit.ask_reason` is `optional`. The last active
 * owner cannot be paused (`last_owner`), the same rail `set_role` and `revoke_member` keep.
 */
export function setMemberSuspended(ctx: WorkspaceContext, input: SetMemberSuspendedInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const guard = requireString(input.memberId, 'memberId') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (typeof input.suspended !== 'boolean') return err('invalid_input', { field: 'suspended' });
  const memberId = input.memberId as string;
  const suspended = input.suspended;
  const row = ctx.store.db
    .prepare('SELECT role, accepted_at, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, memberId) as { role: string; accepted_at: string | null; suspended_at: string | null; expires_on: string | null } | undefined;
  if (row === undefined) return err('member_not_found', { memberId });
  if ((row.suspended_at !== null) === suspended) return ok({ memberId, suspended, changed: false });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return applyAccessChange(ctx, { kind: 'member.suspend', memberId, suspended, reason });
}

export interface SetMemberExpiryInput {
  memberId?: unknown;
  expiresOn?: unknown;
}

/**
 * D278 V1 (US-A24.39): give a membership a last day (`YYYY-MM-DD`, inclusive), move it, or clear it (null =
 * open-ended, today's behaviour). From the day after, the member holds nothing (`capabilityFor`) and the roster
 * says «abgelaufen»; «Verlängern» is this verb with a later date. Absolute. The last active owner cannot be given a
 * date that has already passed, nor any date while she is the only one (`last_owner`): the book must keep one
 * owner who does not lapse.
 */
export function setMemberExpiry(ctx: WorkspaceContext, input: SetMemberExpiryInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const guard = requireString(input.memberId, 'memberId');
  if (guard) return guard;
  const memberId = input.memberId as string;
  const expiresOn = input.expiresOn ?? null;
  if (expiresOn !== null && !isCalendarDate(expiresOn)) return err('invalid_input', { field: 'expiresOn', format: 'YYYY-MM-DD' });
  const row = ctx.store.db
    .prepare('SELECT role, accepted_at, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, memberId) as { role: string; accepted_at: string | null; suspended_at: string | null; expires_on: string | null } | undefined;
  if (row === undefined) return err('member_not_found', { memberId });
  if (row.expires_on === expiresOn) return ok({ memberId, expiresOn, changed: false });
  return applyAccessChange(ctx, { kind: 'member.expiry', memberId, expiresOn: expiresOn as string | null });
}

/** One right a member holds, with where it comes from (D278 V2, US-A24.43). */
export interface AccessSource {
  kind: 'role';
  roleId: string;
}

/**
 * D278 V2 (US-A24.43, frame rows 2.5, 2.6, 7.1): what a member may do and where each right comes from, or, given a
 * right or an action id instead, who holds it and from where (the reverse lookup «Wer darf ...»).
 *
 * A right comes from exactly one place in this run: the member's role (multiple roles, overrides and account rules
 * are later rows; when they land they add a `kind` here). A paused, lapsed or pending member holds nothing and the
 * answer says so (`holds: false`) while still naming the role she would hold. Read-only, gated `read_members`.
 */
export function explainMemberAccess(ctx: WorkspaceContext, input: { memberId?: unknown; capability?: unknown; action?: unknown }): Result {
  const given = [input.memberId, input.capability, input.action].filter((x) => x !== undefined && x !== null && x !== '');
  if (given.length !== 1) return err('invalid_input', { field: 'memberId', reason: 'exactly one of memberId, capability, action' });
  const members = readMembers(ctx).map(toMemberView);
  if (typeof input.memberId === 'string') {
    const m = members.find((x) => x.memberId === input.memberId);
    if (m === undefined) return err('member_not_found', { memberId: input.memberId });
    const bundle = m.role === OWNER_ROLE ? CAPABILITY_IDS : resolveCapabilities(ctx.store, ctx.workspaceId, m.role);
    const source: AccessSource = { kind: 'role', roleId: m.role };
    return ok({
      memberId: m.memberId,
      role: m.role,
      status: m.status,
      holds: m.status === 'active',
      capabilities: bundle.map((capability) => ({ capability, source })),
      ...(sodMode(ctx) === 'off' ? {} : { conflicts: sodConflictsOf(ctx, m.role, bundle) }),
    });
  }
  const isCap = typeof input.capability === 'string';
  const target = (isCap ? input.capability : input.action) as string;
  if (typeof target !== 'string') return err('invalid_input', { field: isCap ? 'capability' : 'action' });
  if (isCap && !(CAPABILITY_IDS as readonly string[]).includes(target)) return err('unknown_capability', { capability: target });
  const needs: readonly Capability[] = isCap ? [target as Capability] : actionNeedsFor(target);
  if (!isCap && needs === UNKNOWN_ACTION) return err('unknown_action', { action: target });
  const holders = members
    .filter((m) => m.status === 'active')
    .filter((m) => {
      const bundle = m.role === OWNER_ROLE ? CAPABILITY_IDS : resolveCapabilities(ctx.store, ctx.workspaceId, m.role);
      return needs.every((c) => bundle.includes(c));
    })
    .map((m) => ({ memberId: m.memberId, displayName: m.displayName, email: m.email, actorId: m.actorId, kind: m.kind, role: m.role, source: { kind: 'role', roleId: m.role } as AccessSource }));
  return ok({ ...(isCap ? { capability: target } : { action: target, capabilities: [...needs] }), holders });
}

const UNKNOWN_ACTION: readonly Capability[] = Object.freeze([]) as readonly Capability[];
function actionNeedsFor(action: string): readonly Capability[] {
  if (!isActionId(action)) return UNKNOWN_ACTION;
  try {
    return [...requiredCapabilitiesFor(action, {})];
  } catch {
    return [];
  }
}
