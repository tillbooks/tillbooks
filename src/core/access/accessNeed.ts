/**
 * A24 US-A24.89 (the owner's pick of 23.12.2026, view C «Fragen»): a need in rights, «Anna Keller may issue invoices but not
 * pay», answered with the smallest ways there and what each would change. A READ.
 *
 * NO WRITER HERE. A proposal names the verb and the input that carry it out (`set_role`, `set_role_area`, `copy_role` with the
 * person), and those verbs judge again when they run. `refused` is the judge's own answer today, so a way that cannot be
 * taken is never offered as one that can. Nothing is ever proposed that gives the owner role.
 */

import { fitsWithin, judgeAccessChange, predictSeatWith } from './accessWrite.js';
import type { AccessChange } from './accessWrite.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { requireString } from '../ledger/inputGuards.js';
import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS, OWNER_ROLE, VIEWER_ROLE, isCapability, isFixedRole } from './capabilities.js';
import { isGovernedSeat, resolveCapabilities } from './capability.js';
import { blockedActionsOf, sodCheck } from './accessRules.js';
import { ROLE_AREAS, areaEntry, placeOfRight, withWord, wordOf } from './areaWords.js';
import type { AreaReading, RoleArea } from './areaWords.js';

export interface AccessNeedInput {
  memberId?: unknown;
  may?: unknown;
  mayNot?: unknown;
}

export interface AccessNeedProposal {
  /** `role`: another role that exists. `change`: this person's role is changed for everybody who has it. `new_role`: a copy of it, for this person. */
  readonly kind: 'role' | 'change' | 'new_role';
  readonly roleId: string;
  /** The rights this person would gain and lose. Both hold everything that changes, not only what was asked. */
  readonly give: readonly Capability[];
  readonly take: readonly Capability[];
  /** The areas that would read differently, each with its word today and afterwards. */
  readonly areas: readonly { readonly area: RoleArea; readonly from: AreaReading; readonly to: AreaReading }[];
  /** How many people it changes. */
  readonly people: number;
  /** The pairs the role would combine, while `access.sod_mode` is on. */
  readonly conflicts?: readonly string[];
  /** Why the judge would refuse it today; for an agent, what a person who approves its Vorschlag would meet. */
  readonly refused?: string;
  /** The call that carries it out. `copy_role` still needs a `name` and an `idempotencyKey`. */
  readonly action: 'set_role' | 'set_role_area' | 'copy_role';
  readonly input: Readonly<Record<string, unknown>>;
}

const isErr = (v: unknown): v is Err => (v as { ok?: unknown } | null)?.ok === false;

function rightList(value: unknown, field: string): Capability[] | Err {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return err('invalid_input', { field });
  const unknown = value.find((c) => !isCapability(c));
  if (unknown !== undefined) return err('unknown_capability', { capability: unknown });
  return [...new Set(value as Capability[])];
}

/** The rights after the need: what was asked, and the reading a right needs to be of use; without the reading, the area is closed. */
export function rightsAfterNeed(held: ReadonlySet<Capability>, may: readonly Capability[], mayNot: readonly Capability[]): Set<Capability> | Err {
  let next = new Set(held);
  for (const right of mayNot) {
    const { area, step } = placeOfRight(right);
    // Who may not read an area keeps nothing there: a right over what one cannot see is none.
    if (step === 'lesen' && areaEntry(area).rights.filter((r) => r.step === 'lesen').every((r) => r.id === right || mayNot.includes(r.id) || !next.has(r.id))) {
      next = withWord(area, 'kein', next);
    }
    next.delete(right);
  }
  for (const right of may) {
    const { area, step } = placeOfRight(right);
    const entry = areaEntry(area);
    if (step !== 'lesen') {
      const reading = entry.rights.filter((r) => r.step === 'lesen').map((r) => r.id);
      if (reading.length > 0 && !reading.some((r) => next.has(r))) for (const r of reading) next.add(r);
      if (entry.readWith !== undefined) next.add(entry.readWith);
    }
    next.add(right);
  }
  const both = mayNot.find((c) => next.has(c)) ?? may.find((c) => !next.has(c));
  return both === undefined ? next : err('need_contradicts_itself', { capability: both });
}

function areasBetween(before: ReadonlySet<Capability>, after: ReadonlySet<Capability>): AccessNeedProposal['areas'] {
  return ROLE_AREAS.map((area) => ({ area, from: wordOf(area, before), to: wordOf(area, after) })).filter((a) => a.from !== a.to);
}

/** How to give one person a need. The smallest change first: one person before several, then the fewest rights moved. */
export function planAccessNeed(ctx: WorkspaceContext, input: AccessNeedInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  // The answer names a person's role and its rights, as `list_members` and `list_roles` do.
  const reads = ctx.capabilities.assert('read_members');
  if (!reads.ok) return reads;
  const guard = requireString(input.memberId as string, 'memberId');
  if (guard) return guard;
  const may = rightList(input.may, 'may');
  if (isErr(may)) return may;
  const mayNot = rightList(input.mayNot, 'mayNot');
  if (isErr(mayNot)) return mayNot;
  if (may.length + mayNot.length === 0) return err('invalid_input', { field: 'may' });
  const twice = may.find((c) => mayNot.includes(c));
  if (twice !== undefined) return err('need_contradicts_itself', { capability: twice });

  const db = ctx.store.db;
  const memberId = input.memberId as string;
  const member = db.prepare('SELECT role FROM workspace_member WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, memberId) as { role: string } | undefined;
  if (member === undefined) return err('member_not_found', { memberId });
  const bundle = (roleId: string): Set<Capability> => new Set(roleId === OWNER_ROLE ? CAPABILITY_IDS : resolveCapabilities(ctx.store, ctx.workspaceId, roleId));
  const held = bundle(member.role);
  const today = [...may, ...mayNot].map((capability) => ({ capability, holds: held.has(capability) }));
  const after = rightsAfterNeed(held, may, mayNot);
  if (isErr(after)) return after;
  const give = [...after].filter((c) => !held.has(c));
  const take = [...held].filter((c) => !after.has(c));
  const head = { memberId, roleId: member.role, today };
  if (give.length + take.length === 0) return ok({ ...head, met: true, proposals: [] });

  const proposals: AccessNeedProposal[] = [];
  const conflictsOf = (roleId: string | null, rights: ReadonlySet<Capability>, blocks?: readonly string[]) => {
    const { conflicts } = sodCheck(ctx, roleId, [...rights], blocks);
    return conflicts.length > 0 ? { conflicts } : {};
  };
  const judged = (change: AccessChange): Err | null => {
    const j = judgeAccessChange(ctx, change);
    return isErr(j) ? j : null;
  };
  // An agent's change to access becomes a Vorschlag, so «only a person» refuses nothing here; the pairs still do.
  const agent = isGovernedSeat(ctx.store, ctx.actor);
  const refusedBy = (refusal: Err | null, roleId: string | null, rights: ReadonlySet<Capability>, blocks?: readonly string[]) => {
    const met = agent && refusal?.error === 'person_only' ? sodCheck(ctx, roleId, [...rights], blocks).refusal : refusal;
    return met === null ? {} : { refused: met.error };
  };
  const heldBlocks = blockedActionsOf(ctx, member.role);

  // A role that exists and gives nothing beyond the need: the one that takes the least from this person. A role that frees
  // an activity this person's role blocks, or blocks one more, is not such a way: neither was asked for.
  const roles = db.prepare('SELECT id FROM role_def WHERE workspace_id = ? AND archived = 0').all(ctx.workspaceId) as { id: string }[];
  const fitting = [...new Set([VIEWER_ROLE, ...roles.map((r) => r.id)])]
    .filter((id) => id !== OWNER_ROLE && id !== member.role)
    .map((id) => ({ id, rights: bundle(id) }))
    .filter(({ rights }) => may.every((c) => rights.has(c)) && !mayNot.some((c) => rights.has(c)) && [...rights].every((c) => after.has(c)))
    .filter(({ id, rights }) => {
      const blocks = blockedActionsOf(ctx, id);
      return fitsWithin({ caps: rights, blocks }, { caps: after, blocks: heldBlocks }) && [...blocks].every((action) => heldBlocks.has(action));
    })
    .sort((a, b) => b.rights.size - a.rights.size || (a.id < b.id ? -1 : 1))[0];
  if (fitting !== undefined) {
    proposals.push({
      kind: 'role',
      roleId: fitting.id,
      give: [...fitting.rights].filter((c) => !held.has(c)),
      take: [...held].filter((c) => !fitting.rights.has(c)),
      areas: areasBetween(held, fitting.rights),
      people: 1,
      ...conflictsOf(fitting.id, fitting.rights),
      ...refusedBy(judged({ kind: 'member.role', memberId, role: fitting.id }), fitting.id, fitting.rights),
      action: 'set_role',
      input: { memberId, role: fitting.id, expectedRole: member.role },
    });
  }

  const holders = (db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ? AND role = ?').get(ctx.workspaceId, member.role) as { n: number }).n;
  const areas = areasBetween(held, after);
  if (!isFixedRole(member.role)) {
    proposals.push({
      kind: 'change',
      roleId: member.role,
      give,
      take,
      areas,
      people: holders,
      ...conflictsOf(member.role, after),
      ...refusedBy(judged({ kind: 'role.define', roleId: member.role, capabilities: [...after] }), member.role, after),
      action: 'set_role_area',
      input: { roleId: member.role, rights: { give, take } },
    });
  }
  const blocked = isFixedRole(member.role) ? [] : [...heldBlocks];
  proposals.push({
    kind: 'new_role',
    roleId: member.role,
    give,
    take,
    areas,
    people: 1,
    ...conflictsOf(null, after, blocked),
    ...refusedBy(
      judged({ kind: 'role.define', name: 'Vorschlag', capabilities: [...after], blocked, copiedFrom: member.role }) ??
        predictSeatWith(ctx, memberId, { caps: after, blocks: new Set(blocked) }),
      null,
      after,
      blocked,
    ),
    action: 'copy_role',
    // A governed seat copies the role and gives it in a second call (`prevalidateCopyRole` says why).
    input: { fromRoleId: member.role, rights: { give, take }, ...(isGovernedSeat(ctx.store, ctx.actor) ? {} : { memberId, expectedRole: member.role }) },
  });

  const moved = (p: AccessNeedProposal) => p.give.length + p.take.length;
  const order = { change: 0, role: 1, new_role: 2 } as const;
  proposals.sort((a, b) => Number(a.refused !== undefined) - Number(b.refused !== undefined) || a.people - b.people || moved(a) - moved(b) || order[a.kind] - order[b.kind]);
  return ok({ ...head, met: false, proposals });
}
