/**
 * What `list_members`, `list_roles` and `list_actions` answer for the page Zugriff, and the words the page makes of it.
 *
 * NO TABLE OF RIGHTS LIVES HERE. Which rights a word stands for, which words an area offers and how a role reads is the
 * engine's (`src/core/access/areaWords.ts`), answered by `list_roles`. The one place the page needs it before the engine
 * has been asked, a change collected for «Speichern» (`admin.role_save = button`), runs that same module (`pendingAreas`).
 */
import { readAreas, withTick, withWord } from '../../../../src/core/access/areaWords.js';
import type { AreaEntry, AreaState, AreaStep, AreaWord, RoleArea } from '../../../../src/core/access/areaWords.js';
import type { Capability } from '../../../../src/core/access/capabilities.js';

export type { AreaEntry, AreaState, AreaStep, AreaWord, RoleArea };
export type Tick = 'export' | 'verwalten';

/** One member row, exactly as `list_members` returns it. Nothing here is derived in the browser. */
export interface MemberDto {
  memberId: string;
  userId: string;
  email: string | null;
  displayName: string | null;
  actorId: string | null;
  role: string;
  /** D278 V1: `suspended` (paused by a person) and `expired` (its last day passed) hold no right. */
  status: 'pending' | 'active' | 'suspended' | 'expired';
  invitedAt: string;
  acceptedAt: string | null;
  suspendedAt?: string | null;
  expiresOn?: string | null;
  /** D281 V2: the member's last audited act in these books, or null. */
  lastActiveAt?: string | null;
  /** D281 V4: the `access.sod_rules` pairs the member's role combines, only while `access.sod_mode` is on. */
  conflicts?: readonly string[];
  /** D123 / M01 US-M01.3: `human` or `agent`, the inviter's declaration, a property of the identity. */
  kind?: 'human' | 'agent';
}

/** One role, exactly as `list_roles` returns it. */
export interface RoleDto {
  id: string;
  name: string;
  isBuiltin: boolean;
  /** `owner` and `viewer`: the two anchors. Read-only, never a control that would refuse. */
  isFixed: boolean;
  capabilities: readonly string[];
  archived: boolean;
  memberCount: number;
  /** The role in the engine's words, one entry per area (US-A24.29). */
  areas?: readonly AreaState[];
  /** Blocked actions per area, only while `access.action_rights` is on. */
  blockedByArea?: Readonly<Record<string, number>>;
  /** The pairs the role combines, only while `access.sod_mode` is on. */
  conflicts?: readonly string[];
  changedAt?: string;
  changedBy?: string | null;
  origin?: { kind: 'role' | 'template'; id: string; differs: readonly RoleArea[] };
}

export interface RoleTemplateDto {
  id: string;
}

/** The action catalogue (D281 V5) and whether `access.action_rights` is on. */
export interface ActionCatalogue {
  enabled: boolean;
  actions: readonly { id: string; capabilities?: readonly string[]; area?: string }[];
}

type T = (key: string, params?: Record<string, string | number>) => string;

/**
 * A role's label. A BUILT-IN resolves through `tStrict` so `treuhaender` reads "Treuhänder"; a
 * CUSTOM role is a name its own operator typed, so it renders verbatim and is never sent through a
 * lookup that would either throw in dev or humanise it into something they did not write.
 */
export function roleLabel(role: RoleDto | undefined, tStrict: (key: string) => string, fallback = ''): string {
  if (role === undefined) return fallback;
  return role.isBuiltin ? tStrict(`members.role.${role.id}`) : role.name;
}

/**
 * The label for a D13 session actor, which is a TRANSPORT and not a person.
 *
 * Both seated actors reach this function with a null name and a null email (see `seatOwner`), so
 * before D50 they would both have rendered as the same "this installation" string and an operator
 * could not have told the Studio's own seat from the MCP agent's. That is precisely the row D50
 * requires to be discoverable, so each one is named.
 *
 * A map rather than a `members.actor.${id}` lookup, because the actor id is a string the engine may
 * one day fill with a real subject (`treuhand:mueller`), and a template lookup would then throw in
 * dev on a value that is perfectly valid. An unknown actor falls back to the generic label.
 */
const SEATED_ACTOR_LABEL: Readonly<Record<string, string>> = {
  studio: 'members.actor.studio',
  agent: 'members.actor.agent',
};

/** A person's name, their email, or, for a local session identity, the actor the engine knows. */
export function personLabel(member: MemberDto, t: T): string {
  if (member.displayName !== null && member.displayName !== '') return member.displayName;
  if (member.email !== null && member.email !== '') return member.email;
  const actorKey = member.actorId !== null ? SEATED_ACTOR_LABEL[member.actorId] : undefined;
  return t(actorKey ?? 'members.localSession');
}

/** Who an audit row names: the member with that seat, a seated actor, or somebody no longer in the list. */
export function actorLabel(actor: string | null | undefined, members: readonly MemberDto[], t: T): string {
  if (actor === null || actor === undefined) return '';
  const member = members.find((m) => m.actorId === actor);
  if (member !== undefined) return personLabel(member, t);
  if (actor.startsWith('token:')) return t('members.actor.token');
  const seated = SEATED_ACTOR_LABEL[actor];
  return t(seated ?? 'members.actor.gone');
}

/** How an area reads in a role: the word, then the ticks, then what the single activities change. */
export function areaText(state: AreaState, blocked: number, t: T): string {
  const ticks: string[] = [];
  for (const tick of ['export', 'verwalten'] as const) {
    if (state[tick] === 'all') ticks.push(t(`members.step.${tick}`));
    else if (state[tick] === 'some') ticks.push(t('members.area.partTick', { tick: t(`members.step.${tick}`) }));
  }
  // «kein Zugang, verwalten» would contradict itself: a tick alone is what the role has there.
  const word = state.word === 'kein' && ticks.length > 0 ? [] : [t(`members.word.${state.word}`)];
  return [...word, ...ticks, ...(blocked > 0 ? [t('members.area.adjusted')] : [])].join(', ');
}

/**
 * The areas a role approves in, `part` where the area reads «teilweise» and the role holds some right to approve there:
 * a line of the list never says less than the role may do. `all` where every area that has the word reads «freigeben».
 */
export function approvesIn(role: RoleDto, table: readonly AreaEntry[]): 'all' | { area: RoleArea; part: boolean }[] {
  const possible = table.filter((e) => e.words.includes('freigeben'));
  const held = new Set(role.capabilities);
  const areas = possible.flatMap((entry) => {
    const word = role.areas?.find((s) => s.area === entry.id)?.word;
    if (word === 'freigeben') return [{ area: entry.id, part: false }];
    return entry.rights.some((r) => r.step === 'freigeben' && held.has(r.id)) ? [{ area: entry.id, part: true }] : [];
  });
  return possible.length > 0 && areas.length === possible.length && areas.every((a) => !a.part) ? 'all' : areas;
}

/** A change not stored yet (`admin.role_save = button`), read by the engine's own module. */
export const pendingAreas = (rights: ReadonlySet<string>): readonly AreaState[] => readAreas(rights as ReadonlySet<Capability>);
export const wordChosen = (area: RoleArea, word: AreaWord, rights: ReadonlySet<string>): Set<string> => new Set(withWord(area, word, rights as ReadonlySet<Capability>));
export const tickChosen = (area: RoleArea, tick: Tick, on: boolean, rights: ReadonlySet<string>): Set<string> => new Set(withTick(area, tick, on, rights as ReadonlySet<Capability>));

export interface RoleChange {
  give?: readonly string[];
  take?: readonly string[];
}

/** What to give and to take to get from one set of rights to another. */
export function difference(before: Iterable<string>, after: Iterable<string>): { give: string[]; take: string[] } {
  const b = new Set(before);
  const a = new Set(after);
  return { give: [...a].filter((c) => !b.has(c)), take: [...b].filter((c) => !a.has(c)) };
}

/**
 * The changes of one role that are collected for «Speichern» (`admin.role_save = button`): only what this person moved.
 * The role is read again while they wait, and a right somebody else withdrew meanwhile is then not in this draft.
 */
export interface PendingRole {
  rights: { give: string[]; take: string[] };
  actions: { give: string[]; take: string[] };
}

/**
 * One more choice, read from the role as it is on the page now. Null: nothing is moved any more. While the blocked activities are
 * not known (`stored` null), the ones that `waiting` holds stay as they are: they are neither stored nor given up.
 */
export function collected(role: RoleDto, stored: readonly string[] | null, rights: Iterable<string>, blocked: readonly string[] | null, waiting?: PendingRole | null): PendingRole | null {
  const none = { give: [], take: [] };
  const next = { rights: difference(role.capabilities, rights), actions: stored === null ? (waiting?.actions ?? none) : blocked === null ? none : difference(stored, blocked) };
  return changesIn(next) === 0 ? null : next;
}

const changesIn = (p: PendingRole): number => p.rights.give.length + p.rights.take.length + p.actions.give.length + p.actions.take.length;
const moved = (now: readonly string[], d: { give: string[]; take: string[] }): string[] => [...new Set([...now.filter((x) => !d.take.includes(x)), ...d.give])];

/** The draft laid over the role as it is now: what the role would hold, and what is still to be stored. Null: nothing. */
export function draftOf(role: RoleDto, stored: readonly string[] | null, pending: PendingRole | null | undefined): { rights: Set<string>; blocked: string[] | null; change: PendingRole } | null {
  if (pending === null || pending === undefined) return null;
  const rights = new Set(moved(role.capabilities, pending.rights));
  const blocked = stored === null || pending.actions.give.length + pending.actions.take.length === 0 ? null : moved(stored, pending.actions);
  const change = collected(role, stored, rights, blocked, pending);
  return change === null ? null : { rights, blocked, change };
}

/** Activities wait to be stored, and what the role blocks today is not known (not read yet, or the read failed): «Speichern» would leave them out. */
export function unread(stored: readonly string[] | null, pending: PendingRole | null | undefined): boolean {
  return stored === null && pending !== null && pending !== undefined && pending.actions.give.length + pending.actions.take.length > 0;
}

/** What «Speichern» sends. */
export function saveOf(draft: { blocked: string[] | null; change: PendingRole }, stored: readonly string[] | null): { give: string[]; take: string[]; blocked: { before: string[]; after: string[] } | null } {
  return { ...draft.change.rights, blocked: draft.blocked === null || stored === null ? null : { before: [...stored], after: draft.blocked } };
}

/** How many changes wait: one per area whose own rights change (an area that only reads differently is no second one), one per activity. */
export function pendingCount(change: PendingRole, table: readonly AreaEntry[]): number {
  const rights = new Set([...change.rights.give, ...change.rights.take]);
  return table.filter((e) => e.rights.some((r) => rights.has(r.id))).length + change.actions.give.length + change.actions.take.length;
}

/** The pairs a role combines, by the area each half stands in, so the eye finds the word to change. */
export function conflictsByArea(role: RoleDto, table: readonly AreaEntry[], catalogue: ActionCatalogue): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const pair of role.conflicts ?? []) {
    for (const part of pair.split('+')) {
      const area = table.find((e) => e.rights.some((r) => r.id === part))?.id ?? catalogue.actions.find((a) => a.id === part)?.area;
      if (area === undefined) continue;
      const pairs = found.get(area) ?? [];
      if (!pairs.includes(pair)) found.set(area, [...pairs, pair]);
    }
  }
  return found;
}

/** «Kasse 2» for a copy of «Kasse», the first number nobody uses. */
export function copyName(source: string, taken: readonly string[]): string {
  const base = source.replace(/ \d+$/, '');
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) if (!used.has(`${base} ${n}`)) return `${base} ${n}`;
}
