/**
 * D178 point 7, THE PER-PERSON PREFERENCE VERBS: `prefs_list`, `prefs_get`, `prefs_set`, `prefs_reset`.
 *
 * A preference belongs to ONE ACTOR, the saved-view rule (`./views.ts`): the owner is the session actor,
 * never an input field. No verb here takes an actor or a user id, and every statement is keyed by
 * `ctx.actor`, so "an actor reads and writes only its own preferences" holds by construction rather than
 * by a check somebody could forget to write. A personal saved view is the precedent; G00 spec §10.
 *
 * THE SCOPE RULE (spec §10.3). A def's `scope` decides the table:
 *  - `person` rows (`person_pref`) are keyed by (actor, key) and carry NO `workspace_id`: a theme follows
 *    the person across every mandate of the book. The tenant still gates the call (the actor must belong
 *    to the workspace it names), and the registry admits only look-and-arrangement defs at this scope.
 *  - `workspace` rows (`person_workspace_pref`) are keyed by (workspace, actor, key), §H-TENANT on every
 *    statement.
 *
 * ONE ROW PER OVERRIDE. A preference with no row reads its default; a stored value that no longer fits its
 * def (a later build narrowed it) reads as the default and is listed `stale`, so a read never throws.
 *
 * NO HISTORY, NO AUDIT ROW, NO IDEMPOTENCY KEY (spec §10.3). A preference changes nothing in the books and
 * nothing another person sees (the D160 `ui-state` exemption). Both writes are absolute setters: a set to
 * the value in force, or a reset with nothing stored, writes nothing, so a replay moves no row.
 *
 * ACCESS (spec §10.4). Ungated at the A24 boundary and asserted HERE: the caller must be a member of the
 * workspace (any role, a custom role with an empty bundle included), or the local operator on an
 * unprovisioned workspace. A plugin call runs as the member who installed it, so it may read but never
 * write that member's preferences (the `notifications_set_preference` ruling, critic N4).
 *
 * WHOSE PREFERENCE (D213, R5 of the MCP-first audit). `forPerson` names the person whose preference a call
 * reads or writes; absent, it is the caller's own. An agent has no Studio to look at, so its own rows
 * changed nothing anybody sees: before D213 an agent's `prefs_set` answered `changed: true` while the
 * owner's layout stayed where it was. Now:
 *  - a person reads and writes only their own (`forPerson` naming someone else is `pref_not_yours`);
 *  - a governed seat (the agent) may READ a person's preferences, and may WRITE their look and arrangement
 *    (only the keys in `AGENT_MAY_SET_PREFS`, opt-in) while the owner keeps `agent.may_set_person_prefs` on
 *    (default on) in EVERY workspace that person belongs to, because a person-scope preference follows them
 *    into each one. Everything else, above all what decides whether something waiting is shown, stays the
 *    person's own. Without `forPerson` an agent's write is refused `pref_not_yours` with the persons it may
 *    name, never written to its own row;
 *  - a plugin call never names another person, for a read either (security review, 20.11.2026).
 *
 * THE REGISTRY IS A PARAMETER (defaulting to the live one) so the suites can drive the `workspace` scope
 * and every schema shape through the real verbs before an area ships a def of that kind.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { SERVED_STRANGER_ACTOR } from '../access/actors.js';
import { isGovernedSeat, isProvisioned, memberFor } from '../access/capability.js';
import { AGENT_MAY_SET_PREFS, AGENT_WRITES_THROUGH } from './prefDefs/agentAccess.js';
import { getSetting } from '../settings/settings.js';
import { settingDef } from '../settings/registry.js';
import { isPluginCallActor } from '../plugins/callScope.js';
import { seesPayers } from '../settlement/entryText.js';
import { aliasOf, maskChart, unmasked, type BoardReader } from '../settlement/turnoverMask.js';
import {
  PREF_DEFS,
  assertPrefDefs,
  prefJsonProblem,
  prefValueFits,
  type LocalisedText,
  type PrefArea,
  type PrefDef,
  type PrefSchema,
  type PrefScope,
  type PrefValue,
} from './prefDefs/index.js';

/** What `prefs_list` and `prefs_get` say about one preference, for the calling actor. */
export type PrefView = {
  key: string;
  value: PrefValue;
  default: PrefValue;
  /** The setting that holds what the company starts with; `default` is then its value. Null: there is none. */
  companySetting: string | null;
  /** No stored value is in force: the default applies. */
  isDefault: boolean;
  /** A stored value exists but no longer fits the def, so it is ignored and the default applies. */
  stale: boolean;
  scope: PrefScope;
  schema: PrefSchema;
  area: PrefArea;
  label: LocalisedText;
  description: LocalisedText;
  /** An enum's per-value labels (en and de-CH); null for every other shape. */
  valueLabels: Readonly<Record<string, LocalisedText>> | null;
  updatedAt: string | null;
};

export type PrefsListOk = { prefs: PrefView[]; areas: PrefArea[] };
export type PrefsGetOk = { pref: PrefView };
export type PrefsSetOk = {
  key: string;
  value: PrefValue;
  previousValue: PrefValue;
  isDefault: boolean;
  changed: boolean;
};
export type PrefsResetOk = { reset: string[]; changed: boolean };

/** A registry the verbs read: the defs, by key, and the areas in order. Built and asserted once. */
export interface PrefRegistry {
  readonly defs: readonly PrefDef[];
  readonly byKey: ReadonlyMap<string, PrefDef>;
  readonly areas: readonly PrefArea[];
}

/** Build (and assert) a registry over `defs`. The live one is built once at module load. */
export function prefRegistry(defs: readonly PrefDef[]): PrefRegistry {
  assertPrefDefs(defs);
  // A company start that could hold a value the preference refuses would be ignored in silence.
  for (const d of defs) {
    if (d.companySetting === undefined) continue;
    const setting = settingDef(d.companySetting);
    if (setting === undefined || canonical(setting.schema) !== canonical(d.schema) || !sameValue(setting.default, d.default)) {
      throw new Error(`preference registry: '${d.key}' and its company setting '${d.companySetting}' differ`);
    }
  }
  const areas: PrefArea[] = [];
  for (const d of defs) if (!areas.some((a) => a.id === d.area.id)) areas.push(d.area);
  return { defs, byKey: new Map(defs.map((d) => [d.key, d])), areas };
}

const LIVE: PrefRegistry = prefRegistry(PREF_DEFS);

// --- the seat ---------------------------------------------------------------------------------------

/**
 * Membership, asserted in the engine (the verbs are `ungated(...)` at the boundary, spec §10.4). A
 * capability would be the wrong gate: a custom role with an empty bundle must still pick its own theme.
 * The order mirrors `capabilityFor`: the served stranger holds nothing; an unprovisioned workspace admits
 * the local operator who holds the file and nobody who came through the served door; otherwise the actor
 * must be an accepted member.
 */
export function notOwnSeat(ctx: WorkspaceContext): Result<never> | undefined {
  const refused = err('permission_denied', { capability: null, role: null, reason: 'not_a_member' }) as Result<never>;
  if (ctx.actor === SERVED_STRANGER_ACTOR) return refused;
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return ctx.identitySource === 'served_subject' ? refused : undefined;
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  return member !== undefined && member.accepted ? undefined : refused;
}

/** A plugin call carries its installer's actor: it has no preferences of its own to change. */
function pluginWrite(ctx: WorkspaceContext): Result<never> | undefined {
  return isPluginCallActor(ctx.actor) ? (err('capability_forbidden', { reason: 'needs_a_person' }) as Result<never>) : undefined;
}

// --- whose preference (D213, R5) -------------------------------------------------------------------

/** D213 (R5): the setting that lets a governed seat set a person's look-and-arrangement preferences. */
export const AGENT_SETS_PERSON_PREFS_SETTING = 'agent.may_set_person_prefs';

/** The local Studio operator's actor (`SEATED_ACTORS`): the person on a book nobody was invited to yet. */
const LOCAL_PERSON = 'studio';

/** The people of this workspace whose preferences a call may name: accepted human members, else the local operator. */
export function prefPersons(ctx: WorkspaceContext): string[] {
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return [LOCAL_PERSON];
  const rows = ctx.store.db
    .prepare(
      `SELECT u.actor_id AS actor FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.accepted_at IS NOT NULL ORDER BY m.accepted_at, u.actor_id`,
    )
    .all(ctx.workspaceId) as { actor: string }[];
  return rows.map((r) => r.actor).filter((a) => !isGovernedSeat(ctx.store, a));
}

function notYours(reason: string, extra: Record<string, unknown> = {}): Result<never> {
  return err('pref_not_yours', { reason, ...extra }) as Result<never>;
}

/**
 * The context whose actor's rows a call reads or writes: the caller's own, or the person `forPerson` names
 * when the caller may act for them. The written key is checked against `AGENT_MAY_SET_PREFS` by the caller.
 */
function prefSubject(
  ctx: WorkspaceContext,
  input: { forPerson?: unknown },
  mode: 'read' | 'write',
): { ctx: WorkspaceContext } | { refusal: Result<never> } {
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const named = input.forPerson;
  if (named !== undefined && (typeof named !== 'string' || named.length === 0)) return { refusal: err('invalid_input', { field: 'forPerson' }) as Result<never> };
  if (named === undefined || named === ctx.actor) {
    // An agent's own rows are invisible to everyone: a write there would answer "changed" and change nothing.
    if (governed && mode === 'write') return { refusal: notYours('name_the_person', { field: 'forPerson', persons: prefPersons(ctx) }) };
    return { ctx };
  }
  if (!governed || isPluginCallActor(ctx.actor)) return { refusal: notYours('another_person', { forPerson: named }) };
  const persons = prefPersons(ctx);
  if (!persons.includes(named)) return { refusal: notYours('not_a_person', { forPerson: named, persons }) };
  if (mode === 'write') {
    const closed = workspacesNotGranting(ctx, named);
    if (closed.length > 0) {
      // Name only the workspaces the caller is a member of itself: another mandate's id and its setting are
      // not the caller's to learn (critic, 20.11.2026).
      const visible = closed.filter((id) => notOwnSeat({ ...ctx, workspaceId: id }) === undefined);
      return {
        refusal: notYours('not_granted', {
          forPerson: named,
          setting: AGENT_SETS_PERSON_PREFS_SETTING,
          ...(closed.includes(ctx.workspaceId) || visible.length === 0 ? {} : { workspaces: visible }),
          ownerCanGrant: { setting: AGENT_SETS_PERSON_PREFS_SETTING, value: 'on' },
        }),
      };
    }
  }
  return { ctx: { ...ctx, actor: named } };
}

/**
 * The workspaces of the named person where the owner switched `agent.may_set_person_prefs` off. A person-scope
 * preference follows the person into every one of them, so each must allow it (security review, 20.11.2026);
 * checked for a workspace-scope preference too, which keeps the rule one rule. The local operator on a book
 * nobody was invited to is the person of every unprovisioned workspace.
 */
function workspacesNotGranting(ctx: WorkspaceContext, person: string): string[] {
  const member = ctx.store.db
    .prepare(
      `SELECT m.workspace_id AS id FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE u.actor_id = ? AND m.accepted_at IS NOT NULL`,
    )
    .all(person) as { id: string }[];
  const ids = new Set(member.map((r) => r.id));
  ids.add(ctx.workspaceId);
  if (person === LOCAL_PERSON) {
    for (const w of ctx.store.db.prepare('SELECT id FROM workspace').all() as { id: string }[]) {
      if (!isProvisioned(ctx.store, w.id)) ids.add(w.id);
    }
  }
  return [...ids].sort().filter((id) => getSetting<string>({ ...ctx, workspaceId: id }, AGENT_SETS_PERSON_PREFS_SETTING) !== 'on');
}

// --- the stored rows --------------------------------------------------------------------------------

interface StoredRow {
  key: string;
  value_json: string;
  updated_at: string;
}

function storedRow(ctx: WorkspaceContext, def: PrefDef): StoredRow | undefined {
  return def.scope === 'person'
    ? (ctx.store.db
        .prepare('SELECT key, value_json, updated_at FROM person_pref WHERE actor = ? AND key = ?')
        .get(ctx.actor, def.key) as StoredRow | undefined)
    : (ctx.store.db
        .prepare('SELECT key, value_json, updated_at FROM person_workspace_pref WHERE workspace_id = ? AND actor = ? AND key = ?')
        .get(ctx.workspaceId, ctx.actor, def.key) as StoredRow | undefined);
}

/** Every stored row of this actor that a list may read, by scope: two indexed reads, never one per def. */
function storedRows(ctx: WorkspaceContext): { person: Map<string, StoredRow>; workspace: Map<string, StoredRow> } {
  const person = ctx.store.db.prepare('SELECT key, value_json, updated_at FROM person_pref WHERE actor = ?').all(ctx.actor) as StoredRow[];
  const workspace = ctx.store.db
    .prepare('SELECT key, value_json, updated_at FROM person_workspace_pref WHERE workspace_id = ? AND actor = ?')
    .all(ctx.workspaceId, ctx.actor) as StoredRow[];
  return { person: new Map(person.map((r) => [r.key, r])), workspace: new Map(workspace.map((r) => [r.key, r])) };
}

/** The stored value when it parses and fits the def; undefined otherwise (the default applies). */
function storedValue(def: PrefDef, row: StoredRow | undefined): PrefValue | undefined {
  if (row === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return undefined;
  }
  return prefValueFits(def.schema, parsed) ? parsed : undefined;
}

/** Key order is not meaning: two JSON objects with the same members are the same preference. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** The def as it stands in this company: where a workspace setting carries the default, that setting's value. */
function inCompany(ctx: WorkspaceContext, def: PrefDef): PrefDef {
  if (def.companyDefault === undefined) return def;
  const set = getSetting(ctx, def.companyDefault);
  return prefValueFits(def.schema, set) ? { ...def, default: set } : def;
}

/** What applies while the person has not chosen: the company's start (this workspace's own), else the shipped default. */
function defaultFor(ctx: WorkspaceContext, def: PrefDef): PrefValue {
  return def.companySetting === undefined ? def.default : getSetting(ctx, def.companySetting);
}

function viewOf(ctx: WorkspaceContext, def: PrefDef, row: StoredRow | undefined): PrefView {
  const stored = storedValue(def, row);
  const fallback = defaultFor(ctx, def);
  return {
    key: def.key,
    value: stored ?? fallback,
    default: fallback,
    companySetting: def.companySetting ?? null,
    isDefault: stored === undefined,
    stale: row !== undefined && stored === undefined,
    scope: def.scope,
    schema: def.schema,
    area: def.area,
    label: def.label,
    description: def.description,
    valueLabels: def.valueLabels ?? null,
    updatedAt: stored === undefined ? null : (row?.updated_at ?? null),
  };
}

// --- the humanised refusals -------------------------------------------------------------------------

/** Edit distance, for the "did you mean" an agent gets with an unknown key. Keys are short. */
function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const up = prev[j] ?? 0;
      prev[j] = Math.min(up + 1, (prev[j - 1] ?? 0) + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length] ?? 0;
}

/** The known key a caller most likely meant: the bare name of a key, else the nearest by edit distance. */
export function suggestPrefKey(input: string, registry: PrefRegistry = LIVE): string | null {
  const keys = registry.defs.map((d) => d.key);
  const byName = keys.find((k) => k.endsWith(`.${input}`));
  if (byName !== undefined) return byName;
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const k of keys) {
    const score = distance(input, k);
    if (score < bestScore) {
      best = k;
      bestScore = score;
    }
  }
  return best !== null && bestScore <= Math.max(2, Math.floor(best.length / 3)) ? best : null;
}

function unknownPref(key: string, registry: PrefRegistry): Result<never> {
  return err('unknown_pref', {
    key,
    suggestion: suggestPrefKey(key, registry),
    known: registry.defs.map((d) => d.key),
  }) as Result<never>;
}

function resolveDef(input: { key?: unknown }, registry: PrefRegistry): { def: PrefDef } | { refusal: Result<never> } {
  if (typeof input.key !== 'string' || input.key.length === 0) return { refusal: err('invalid_input', { field: 'key' }) as Result<never> };
  const def = registry.byKey.get(input.key);
  return def === undefined ? { refusal: unknownPref(input.key, registry) } : { def };
}


// --- one plan for the four verbs and for explain_permission (D213, R5 + R10) -------------------------

/** The four preference verbs. */
export type PrefVerb = 'prefs_list' | 'prefs_get' | 'prefs_set' | 'prefs_reset';
const PREF_VERBS: ReadonlySet<string> = new Set(['prefs_list', 'prefs_get', 'prefs_set', 'prefs_reset']);

/** What a preference call may touch: whose rows (`ctx`) and which definitions, or why it may not. */
export type PrefPlan = { ctx: WorkspaceContext; defs: readonly PrefDef[] } | { refusal: Result<never> };

/**
 * Every check a preference verb runs before it reads or writes a row, in the verb's own order: membership,
 * the key or area, a plugin write, whose preference (`prefSubject`), and for a person's preference named by an
 * agent, only the keys it may set (`AGENT_MAY_SET_PREFS`). The verbs run this and then do their work, and
 * `explain_permission` runs the same function, so the prediction cannot drift from the verb (critic,
 * 20.11.2026: a parallel copy had). Reads only. The value check of `prefs_set` stays in the verb.
 */
export function planPrefCall(
  caller: WorkspaceContext,
  verb: PrefVerb,
  input: { key?: unknown; area?: unknown; forPerson?: unknown },
  registry: PrefRegistry = LIVE,
  agentKeys: ReadonlySet<string> = AGENT_MAY_SET_PREFS,
): PrefPlan {
  const seat = notOwnSeat(caller);
  if (seat !== undefined) return { refusal: seat };
  const write = verb === 'prefs_set' || verb === 'prefs_reset';
  const areaDefs = (): { defs: readonly PrefDef[] } | { refusal: Result<never> } => {
    if (typeof input.area !== 'string' || input.area.length === 0) return { refusal: err('invalid_input', { field: 'area' }) as Result<never> };
    const area = input.area;
    if (!registry.areas.some((a) => a.id === area)) return { refusal: err('unknown_pref_area', { area, known: registry.areas.map((a) => a.id) }) as Result<never> };
    return { defs: registry.defs.filter((d) => d.area.id === area) };
  };
  if (!write) {
    const subject = prefSubject(caller, input, 'read');
    if ('refusal' in subject) return subject;
    if (verb === 'prefs_get') {
      const resolved = resolveDef(input, registry);
      return 'refusal' in resolved ? resolved : { ctx: subject.ctx, defs: [resolved.def] };
    }
    if (input.area === undefined) return { ctx: subject.ctx, defs: registry.defs };
    const picked = areaDefs();
    return 'refusal' in picked ? picked : { ctx: subject.ctx, defs: picked.defs };
  }
  let defs: readonly PrefDef[];
  if (verb === 'prefs_set') {
    const resolved = resolveDef(input, registry);
    if ('refusal' in resolved) return resolved;
    defs = [resolved.def];
  } else {
    const hasKey = input.key !== undefined;
    if (hasKey === (input.area !== undefined)) return { refusal: err('invalid_input', { field: hasKey ? 'area' : 'key', reason: 'exactly_one_of_key_or_area' }) as Result<never> };
    if (hasKey) {
      const resolved = resolveDef(input, registry);
      if ('refusal' in resolved) return resolved;
      defs = [resolved.def];
    } else {
      const picked = areaDefs();
      if ('refusal' in picked) return picked;
      defs = picked.defs;
    }
  }
  const plugin = pluginWrite(caller);
  if (plugin !== undefined) return { refusal: plugin };
  const subject = prefSubject(caller, input, 'write');
  if ('refusal' in subject) return subject;
  if (subject.ctx.actor === caller.actor) return { ctx: subject.ctx, defs };
  // Acting for a person: only the keys an agent may set; the person's own-only preferences stay as they are.
  const own = defs.filter((d) => !agentKeys.has(d.key));
  if (own.length > 0 && own.length === defs.length) {
    // A key the agent writes through its own verbs names them, so the refusal says where to go.
    const use = [...new Set(own.flatMap((d) => AGENT_WRITES_THROUGH.get(d.key) ?? []))];
    const through = use.length > 0 ? { use } : {};
    return {
      refusal: verb === 'prefs_set'
        ? notYours('person_only', { key: own[0]!.key, forPerson: subject.ctx.actor, ...through })
        : notYours('person_only', { keys: own.map((d) => d.key), forPerson: subject.ctx.actor, ...through }),
    };
  }
  return { ctx: subject.ctx, defs: defs.filter((d) => agentKeys.has(d.key)) };
}

/**
 * D213 (R10): what `explain_permission` says about a preference call by this seat. Null for any other verb;
 * otherwise whose preference it would be, or the refusal the verb answers and its fixes. `planPrefCall`, read-only.
 */
export function explainPrefCall(
  ctx: WorkspaceContext,
  verb: string,
  input: Readonly<Record<string, unknown>>,
): null | { ok: true; forPerson: string } | { ok: false; refusal: { error: string; [k: string]: unknown }; fixes: { setting?: string; value?: string; who: 'you' | 'a person'; what: string }[] } {
  if (!PREF_VERBS.has(verb)) return null;
  const plan = planPrefCall(ctx, verb as PrefVerb, input);
  if ('ctx' in plan) return { ok: true, forPerson: plan.ctx.actor };
  const refusal = plan.refusal as unknown as { error: string; reason?: string; [k: string]: unknown };
  const fixes =
    refusal.reason === 'name_the_person'
      ? [{ who: 'you' as const, what: 'pass forPerson, the person whose screen you arrange' }]
      : refusal.reason === 'not_granted'
        ? [{ setting: AGENT_SETS_PERSON_PREFS_SETTING, value: 'on', who: 'a person' as const, what: 'the agent arranges a person\'s screen' }]
        : refusal.reason === 'person_only'
          ? [{ who: 'a person' as const, what: 'only the person sets it, in Meine Einstellungen' }]
          : [];
  return { ok: false, refusal, fixes };
}

// --- the verbs --------------------------------------------------------------------------------------

/** Every preference of the calling actor (optionally one area), with its value, default and texts. */
export function prefsList(caller: WorkspaceContext, input: { area?: unknown; forPerson?: unknown } = {}, registry: PrefRegistry = LIVE): Result<PrefsListOk> {
  const plan = planPrefCall(caller, 'prefs_list', input, registry);
  if ('refusal' in plan) return plan.refusal;
  const { ctx } = plan;
  const defs = plan.defs.map((d) => inCompany(ctx, d));
  const rows = storedRows(ctx);
  const prefs = defs.map((d) => seenBy(caller, viewOf(ctx, d, (d.scope === 'person' ? rows.person : rows.workspace).get(d.key))));
  const areas = registry.areas.filter((a) => defs.some((d) => d.area.id === a.id));
  return ok<PrefsListOk>({ prefs, areas });
}

/**
 * What this reader may see of a preference. The Umsatz board can name a customer (a filter, a title a person wrote), so
 * an agent that may not see who paid reads it here as `turnover_board_get` shows it to it (`turnoverMask.ts`).
 */
function seenBy(caller: WorkspaceContext, view: PrefView): PrefView {
  if (view.key !== 'turnover.board' || !Array.isArray(view.value) || view.value.length === 0) return view;
  const reader = turnoverReader(caller);
  return { ...view, value: view.value.map((c) => maskChart(c, reader)) };
}

/** What this caller may read off an Umsatz board: a person everything their role shows, an agent what the company shows it. */
export function turnoverReader(caller: WorkspaceContext): BoardReader {
  const person = !isGovernedSeat(caller.store, caller.actor);
  const payers = seesPayers(caller);
  const contacts = caller.capabilities.assert('read_master_data').ok;
  return { payers, contacts, titles: person || (payers && contacts), ...(person ? { alias: (key: string) => aliasOf(caller, key) } : {}) };
}

/** One preference of the calling actor. An unknown key is refused with the key it most likely meant. */
export function prefsGet(caller: WorkspaceContext, input: { key?: unknown; forPerson?: unknown }, registry: PrefRegistry = LIVE): Result<PrefsGetOk> {
  const r = prefsGetWhole(caller, input, registry);
  return r.ok ? ok<PrefsGetOk>({ pref: seenBy(caller, r.pref) }) : r;
}

/** `prefsGet` as it is stored, for the engine's own use (the Umsatz board masks its answers itself); never an answer. */
export function prefsGetWhole(caller: WorkspaceContext, input: { key?: unknown; forPerson?: unknown }, registry: PrefRegistry = LIVE): Result<PrefsGetOk> {
  const plan = planPrefCall(caller, 'prefs_get', input, registry);
  if ('refusal' in plan) return plan.refusal;
  const ctx = plan.ctx;
  const def = inCompany(ctx, plan.defs[0]!);
  return ok<PrefsGetOk>({ pref: viewOf(ctx, def, storedRow(ctx, def)) });
}

export interface PrefsSetInput {
  key?: unknown;
  value?: unknown;
  /** D213 (R5): the person whose preference this is; absent, the caller's own. */
  forPerson?: unknown;
}

/**
 * Set one preference of the calling actor. The value must fit the def's schema exactly
 * (`invalid_pref_value`, naming the schema and, for `json`, why). A set to the value in force writes
 * nothing; while no value is stored, a set to the default is that case, except where the company sets the start
 * (`companySetting`): there a choice is always kept, or the company's next change would undo it.
 */
export function prefsSet(caller: WorkspaceContext, input: PrefsSetInput, registry: PrefRegistry = LIVE): Result<PrefsSetOk> {
  if (input.key !== 'turnover.board' || !Array.isArray(input.value)) return setPref(caller, input, registry, AGENT_MAY_SET_PREFS);
  // The Umsatz board takes here what its own verbs take: no customer its writer cannot see (`turnoverMask.ts`).
  const reader = turnoverReader(caller);
  const value = (input.value as unknown[]).map((c) => (typeof c === 'object' && c !== null && !Array.isArray(c) ? unmasked(caller, c as Record<string, unknown>, reader) : c));
  if (value.includes(undefined)) return err('invalid_chart', { field: 'only.customer', reason: 'customer_hidden' });
  const r = setPref(caller, { ...input, value }, registry, AGENT_MAY_SET_PREFS);
  const seen = (v: unknown): PrefValue => (Array.isArray(v) ? v.map((c) => maskChart(c, reader)) : v) as PrefValue;
  // A refusal says what was sent, with the aliases it was sent with.
  if (!r.ok) return 'value' in r ? ({ ...(r as object), value: input.value } as unknown as Result<PrefsSetOk>) : r;
  return { ...r, value: seen(r.value), previousValue: seen(r.previousValue) };
}

/**
 * D303 point 5: the one write of a key in `AGENT_WRITES_THROUGH` for the person an agent names, every other rule of
 * `prefs_set` unchanged (membership, the seat, `agent.may_set_person_prefs`, the value's schema). Only the key's own
 * verbs call it (`src/core/insights/board.ts`, `src/core/settlement/turnoverBoard.ts`, pinned by `test/insights/board-write-path.test.mjs`): they mark the
 * agent's change before they write, which the generic verb cannot.
 */
export function prefsSetThrough(caller: WorkspaceContext, input: PrefsSetInput & { key: string }): Result<PrefsSetOk> {
  if (!AGENT_WRITES_THROUGH.has(input.key)) return err('invalid_input', { field: 'key', reason: 'not_written_through' });
  return setPref(caller, input, LIVE, throughKeys(input.key));
}

function throughKeys(key: string): ReadonlySet<string> {
  return AGENT_WRITES_THROUGH.has(key) ? new Set([...AGENT_MAY_SET_PREFS, key]) : AGENT_MAY_SET_PREFS;
}

/**
 * The refusal a write of `key` for this seat would meet (membership, a plugin write, whose preference: the agent
 * names the person, the owner's `agent.may_set_person_prefs`, the keys it may set), or undefined: EXACTLY the plan
 * `prefsSet` / `prefsSetThrough` run, read-only. The Insights verbs ask it before they change anything, and so does
 * `explain_permission`, through `insightsSeatRefusal` (D303, the round-3 critic of 20.12.2026).
 */
export function prefWriteRefusal(caller: WorkspaceContext, key: string, forPerson?: unknown): Result<never> | undefined {
  const plan = planPrefCall(caller, 'prefs_set', { key, ...(forPerson !== undefined ? { forPerson } : {}) }, LIVE, throughKeys(key));
  return 'refusal' in plan ? plan.refusal : undefined;
}

function setPref(caller: WorkspaceContext, input: PrefsSetInput, registry: PrefRegistry, agentKeys: ReadonlySet<string>): Result<PrefsSetOk> {
  const plan = planPrefCall(caller, 'prefs_set', input, registry, agentKeys);
  if ('refusal' in plan) return plan.refusal;
  const ctx = plan.ctx;
  const def = inCompany(ctx, plan.defs[0]!);
  if (!('value' in input) || input.value === undefined) return err('invalid_input', { field: 'value' });
  const next = input.value;
  if (!prefValueFits(def.schema, next)) {
    const reason = def.schema.type === 'json' ? prefJsonProblem(def.schema, next) : 'does_not_fit';
    return err('invalid_pref_value', { key: def.key, value: next, schema: def.schema, reason: reason ?? 'does_not_fit' });
  }
  return ctx.store.tx(() => {
    const row = storedRow(ctx, def);
    const before = storedValue(def, row);
    const fallback = defaultFor(ctx, def);
    const previousValue = before ?? fallback;
    const unchanged = before !== undefined ? sameValue(before, next) : row === undefined && def.companySetting === undefined && sameValue(next, fallback);
    if (unchanged) {
      return ok<PrefsSetOk>({ key: def.key, value: previousValue, previousValue, isDefault: before === undefined, changed: false });
    }
    const now = ctx.clock.now();
    const json = JSON.stringify(next);
    if (def.scope === 'person') {
      ctx.store.db
        .prepare(
          `INSERT INTO person_pref (actor, key, value_json, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(actor, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(ctx.actor, def.key, json, now);
    } else {
      ctx.store.db
        .prepare(
          `INSERT INTO person_workspace_pref (workspace_id, actor, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, actor, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(ctx.workspaceId, ctx.actor, def.key, json, now);
    }
    return ok<PrefsSetOk>({ key: def.key, value: next as PrefValue, previousValue, isDefault: false, changed: true });
  });
}

export interface PrefsResetInput {
  key?: unknown;
  area?: unknown;
  /** D213 (R5): the person whose preferences these are; absent, the caller's own. */
  forPerson?: unknown;
}

/**
 * Return one preference, or every preference of one area, to its default by removing the calling actor's
 * stored values. Exactly one of `key` and `area`. A reset with nothing stored writes nothing.
 */
export function prefsReset(caller: WorkspaceContext, input: PrefsResetInput, registry: PrefRegistry = LIVE): Result<PrefsResetOk> {
  const plan = planPrefCall(caller, 'prefs_reset', input, registry);
  if ('refusal' in plan) return plan.refusal;
  const { ctx, defs } = plan;
  return ctx.store.tx(() => {
    const reset: string[] = [];
    for (const def of defs) {
      const removed =
        def.scope === 'person'
          ? ctx.store.db.prepare('DELETE FROM person_pref WHERE actor = ? AND key = ?').run(ctx.actor, def.key).changes
          : ctx.store.db
              .prepare('DELETE FROM person_workspace_pref WHERE workspace_id = ? AND actor = ? AND key = ?')
              .run(ctx.workspaceId, ctx.actor, def.key).changes;
      if (removed > 0) reset.push(def.key);
    }
    return ok<PrefsResetOk>({ reset, changed: reset.length > 0 });
  });
}
