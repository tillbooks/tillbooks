/**
 * A24, access control: the single authorization decision point and the membership it decides from.
 *
 * The barrel is the only thing `src/api/` imports from, the same rule every other engine module
 * follows. `capabilityFor` is the one resolver; a second one is what §6b forbids outright.
 */

export {
  CAPABILITIES,
  CAPABILITY_IDS,
  RESERVED_CAPABILITIES,
  BUILTIN_ROLE_DEFAULTS,
  EDITABLE_BUILTIN_ROLES,
  FIXED_ROLES,
  OWNER_ROLE,
  VIEWER_ROLE,
  // Exported for `test/access/permission-boundary.test.mjs`, which derives "may a viewer legitimately
  // pass this verb's gate" rather than assuming every gated write refuses one. A hand-kept list in
  // the suite would drift from the bundle the engine actually resolves.
  VIEWER_CAPABILITIES,
  defaultCapabilitiesFor,
  isBuiltinRole,
  isCapability,
  isFixedRole,
} from './capabilities.js';
export type { Capability, CapabilityGroup, BuiltinRole } from './capabilities.js';

export {
  SEATED_ACTORS,
  AGENT_ACTOR,
  isSeatedActor,
  seatingOrder,
  SERVED_MEMBER_ACTOR_PREFIX,
  servedMemberActor,
  SERVED_STRANGER_ACTOR,
  TOKEN_ACTOR_PREFIX,
  tokenActor,
  isTokenActor,
  IDENTITY_SOURCES,
  MEMBER_KINDS,
  isMemberKind,
} from './actors.js';
export type { IdentitySource, MemberKind } from './actors.js';

export {
  assertCapability,
  bindingActive,
  membershipLapsed,
  membershipToday,
  capabilityFor,
  capabilityPort,
  isProvisioned,
  memberFor,
  parseCapabilities,
  resolveCapabilities,
  isGovernedSeat,
} from './capability.js';
export type { MemberBinding } from './capability.js';
export { withinRoleView } from './roleView.js';

export {
  CAPABILITY_FOR_ACTION,
  MINIMUM_CAPABILITIES_FOR_DYNAMIC,
  assertActionInvokersAreGated,
  assertEveryActionIsGated,
  assertEveryEntityKindHasAReadDomain,
  isUngated,
  readCapabilityForKind,
  requiredCapabilitiesFor,
  ungated,
} from './actionCapabilities.js';
export type { CapabilityRule, ExemptionShape, GatedAction, Ungated } from './actionCapabilities.js';

export { AREA_TABLE, AREA_WORDS, ROLE_AREAS, ROLE_TEMPLATE_IDS, areaState, placeOfRight, readAreas, rightsOfWord, templateRights, withTick, withWord, wordOf } from './areaWords.js';
export type { AreaReading, AreaState, AreaStep, AreaWord, RoleArea } from './areaWords.js';
export { planAccessNeed, rightsAfterNeed } from './accessNeed.js';
export { copyRole, planCopyRole, prevalidateCopyRole, prevalidateRoleArea, roleAreaChange, roleHistory, setRoleArea } from './roleAreas.js';
export { MAX_MEMBERS_PER_CALL, memberChanges, prevalidateSetMembers, setMembers } from './membersBulk.js';

export {
  archiveRole,
  capabilitiesOfRole,
  defineRole,
  prevalidateDefineRole,
  isAssignableRole,
  listRoles,
  seedBuiltinRoles,
} from './roles.js';
export type { RoleView, DefineRoleInput, ArchiveRoleInput } from './roles.js';

export {
  INVITE_VALIDITY_DAYS,
  acceptInvite,
  holdsAnyMembership,
  inviteMember,
  listMembers,
  membersForNaming,
  revokeMember,
  seatFirstOwner,
  setRole,
  whoami,
  setMemberSuspended,
  setMemberExpiry,
  explainMemberAccess,
} from './members.js';
export {
  actionBlockRefusal,
  listActions,
  setRoleActionRights,
  sodCheck,
  parseSodRules,
  ACTION_RIGHTS_SETTING,
  PREVIEW_AS_ROLE_SETTING,
} from './accessRules.js';
export { SOD_RULES_TEMPLATE } from './sodTemplate.js';
export type { MemberView, InviteMemberInput, SetRoleInput, AcceptInviteDeps, SetMemberSuspendedInput, SetMemberExpiryInput } from './members.js';

export { ACCESS_SCHEMA_SQL } from './schema.js';

// D264: personal API tokens (mint, list, revoke) and the served door's check.
export {
  mintApiToken,
  listApiTokens,
  revokeApiToken,
  verifyApiToken,
  parseToken,
  formatToken,
  TOKEN_PREFIX,
  TOKEN_MAX_DAYS_SETTING,
  TOKEN_DEFAULT_DAYS,
} from './tokens.js';
export type { TokenCheck, ApiTokenView } from './tokens.js';
