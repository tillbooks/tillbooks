/**
 * G23 (D227 layer 3, D230): THE FORM LAYOUTS. A workspace's choice per record kind, over the code definition
 * (`./defs.ts`): which groups show and in which order, which fields the form requires, which fields start
 * prefilled. A person may hide more for themself (the pref `forms.hidden_groups`, G00 §10).
 *
 * OFF BY DEFAULT (D228 point 8, 23.11.2026): a group the definition marks `defaultHidden` is hidden in the standard
 * layout and shows only when the workspace names it in `shown`. A layout stores what differs from the standard, so
 * `hidden` lists standard groups switched off and `shown` lists off groups switched on; a layout stored before a
 * group existed therefore keeps it off. A retirement may MERGE groups (several old keys, one successor): the
 * merged keys collapse to the one successor instead of reading as a group named twice.
 *
 * A FORM-REQUIRED FIELD IS REQUIRED BY THE FORM (D230 point 1, the Salesforce page-layout rule): the Studio
 * editor and every agent that reads `forms_get` honour it; the record verbs do not refuse it. Nothing here
 * changes what posts: a prefill is a closed list of non-money fields (`./defs.ts`).
 *
 * Every change is audited and idempotent on rows, the `settings_set` shape (D172): one `form_layout` row (or
 * none), one append-only `form_layout_change` row, one A03 chain row under the `workspace_setting` kind (the A03
 * Objekt vocabulary already names it), all in ONE transaction under the idempotency key. A layout equal to the
 * code default is never stored. §H-TENANT: every statement names `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err, type Err, type Result } from '../../result.js';
import { isGovernedSeat } from '../../access/capability.js';
import { isPluginCallActor } from '../../plugins/callScope.js';
import { approvingActionIds } from '../../agent/approving.js';
import { recordConfigChange } from '../package/ledger.js';
import type { LocalisedText } from '../../settings/registry.js';
import { FORM_DEFS, formDef, formField, isLockedGroup, type FormDef, type FormGroupDef } from './defs.js';

/** The pref that carries a person's own hidden groups, per kind (`../prefDefs/forms.ts`). */
export const FORMS_HIDDEN_GROUPS_PREF = 'forms.hidden_groups';

export interface FormLayout {
  order: string[];
  hidden: string[];
  required: string[];
  prefill: Record<string, string>;
  /** Groups the standard keeps off (`defaultHidden`) that this workspace switches on. */
  shown?: string[];
}

export const EMPTY_LAYOUT: FormLayout = Object.freeze({ order: [], hidden: [], required: [], prefill: {}, shown: [] }) as FormLayout;

/** A problem with one member of a layout. */
export interface LayoutProblem {
  code: 'unknown_form_member' | 'form_group_locked' | 'required_field_hidden' | 'invalid_form_layout';
  member: string;
  reason?: string;
  group?: string;
}

function stringList(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  return v as string[];
}

/** A key mapped through a retirement map: the live key, `null` (retired without successor) or undefined (unknown). */
function mapKey(live: (k: string) => boolean, retired: Readonly<Record<string, string | null>>, key: string): string | null | undefined {
  if (live(key)) return key;
  if (key in retired) return retired[key] ?? null;
  return undefined;
}

/**
 * Validate and canonicalise a layout given by a caller. `retiredDropped` lists members retired WITHOUT a
 * successor: `mode: 'verb'` refuses them (`unknown_form_member`), `mode: 'package'` drops and lists them (U2).
 * The canonical order is the RESOLVED full order, or `[]` when that is the code order.
 */
export function canonicalLayout(
  def: FormDef,
  raw: unknown,
  mode: 'verb' | 'package',
): { layout: FormLayout; retired: string[] } | { problem: LayoutProblem } {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    return { problem: { code: 'invalid_form_layout', member: 'layout', reason: 'a layout is an object { order, hidden, required, prefill, shown }' } };
  }
  const r = (raw ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!['order', 'hidden', 'required', 'prefill', 'shown'].includes(k)) return { problem: { code: 'invalid_form_layout', member: k, reason: 'unknown part' } };
  }
  const retired: string[] = [];
  const groupLive = (k: string) => def.groups.some((g) => g.key === k);
  const fieldLive = (k: string) => formField(def, k) !== undefined;
  const mapGroups = (list: string[], part: string): string[] | LayoutProblem => {
    const out: string[] = [];
    for (const k of list) {
      const m = mapKey(groupLive, def.retiredGroups, k);
      if (m === undefined || (m === null && mode === 'verb')) return { code: 'unknown_form_member', member: k, reason: `${part}: not a group of ${def.entityKind}` };
      if (m === null) {
        retired.push(k);
        continue;
      }
      // A merging retirement: an old key whose successor is already listed collapses into it.
      if (out.includes(m) && m !== k) continue;
      if (out.includes(m)) return { code: 'invalid_form_layout', member: m, reason: `${part}: named twice` };
      out.push(m);
    }
    return out;
  };
  const mapFields = (list: string[], part: string): string[] | LayoutProblem => {
    const out: string[] = [];
    for (const k of list) {
      const m = mapKey(fieldLive, def.retiredFields, k);
      if (m === undefined || (m === null && mode === 'verb')) return { code: 'unknown_form_member', member: k, reason: `${part}: not a field of ${def.entityKind}` };
      if (m === null) {
        retired.push(k);
        continue;
      }
      if (out.includes(m)) return { code: 'invalid_form_layout', member: m, reason: `${part}: named twice` };
      out.push(m);
    }
    return out;
  };
  const orderIn = stringList(r.order);
  const hiddenIn = stringList(r.hidden);
  const requiredIn = stringList(r.required);
  const shownIn = stringList(r.shown);
  if (orderIn === null || hiddenIn === null || requiredIn === null || shownIn === null) {
    return { problem: { code: 'invalid_form_layout', member: 'layout', reason: 'order, hidden, required and shown are lists of keys' } };
  }
  const order = mapGroups(orderIn, 'order');
  if (!Array.isArray(order)) return { problem: order };
  const hidden = mapGroups(hiddenIn, 'hidden');
  if (!Array.isArray(hidden)) return { problem: hidden };
  const required = mapFields(requiredIn, 'required');
  if (!Array.isArray(required)) return { problem: required };
  const shown = mapGroups(shownIn, 'shown');
  if (!Array.isArray(shown)) return { problem: shown };
  for (const k of shown) {
    const g = def.groups.find((x) => x.key === k) as FormGroupDef;
    if (g.defaultHidden !== true) return { problem: { code: 'invalid_form_layout', member: k, reason: 'shown: this group is on in the standard layout' } };
    if (hidden.includes(k)) return { problem: { code: 'invalid_form_layout', member: k, reason: 'shown and hidden at once' } };
  }
  for (const k of required) {
    const f = formField(def, k);
    if (f === undefined || !f.field.requirable) return { problem: { code: 'invalid_form_layout', member: k, reason: 'this field cannot be required' } };
  }
  for (const k of hidden) {
    const g = def.groups.find((x) => x.key === k) as FormGroupDef;
    if (isLockedGroup(g)) return { problem: { code: 'form_group_locked', member: k } };
    const req = g.fields.find((f) => required.includes(f.key));
    if (req !== undefined) return { problem: { code: 'required_field_hidden', member: req.key, group: k } };
  }
  const prefill: Record<string, string> = {};
  if (r.prefill !== undefined && r.prefill !== null) {
    if (typeof r.prefill !== 'object' || Array.isArray(r.prefill)) return { problem: { code: 'invalid_form_layout', member: 'prefill', reason: 'an object of field to value' } };
    for (const [k, v] of Object.entries(r.prefill as Record<string, unknown>)) {
      const m = mapKey(fieldLive, def.retiredFields, k);
      if (m === undefined || (m === null && mode === 'verb')) return { problem: { code: 'unknown_form_member', member: k, reason: `prefill: not a field of ${def.entityKind}` } };
      if (m === null) {
        retired.push(k);
        continue;
      }
      const f = formField(def, m)?.field;
      if (f?.prefill === undefined) return { problem: { code: 'invalid_form_layout', member: m, reason: 'this field has no prefill' } };
      if (typeof v !== 'string' || !f.prefill.values.includes(v)) return { problem: { code: 'invalid_form_layout', member: m, reason: `prefill is one of ${f.prefill.values.join(', ')}` } };
      prefill[m] = v;
    }
  }
  const fullOrder = [...order, ...def.groups.map((g) => g.key).filter((k) => !order.includes(k))];
  const codeOrder = def.groups.map((g) => g.key);
  const sameAsCode = fullOrder.every((k, i) => k === codeOrder[i]);
  const sortedPrefill: Record<string, string> = {};
  for (const k of Object.keys(prefill).sort()) sortedPrefill[k] = prefill[k] as string;
  return {
    layout: { order: sameAsCode ? [] : fullOrder, hidden: [...hidden].sort(), required: [...required].sort(), prefill: sortedPrefill, shown: [...shown].sort() },
    retired,
  };
}

export function isDefaultLayout(l: FormLayout): boolean {
  return l.order.length === 0 && l.hidden.length === 0 && l.required.length === 0 && Object.keys(l.prefill).length === 0 && (l.shown ?? []).length === 0;
}

/**
 * The canonical JSON of a layout: keys in a fixed order (the stored text and the package text). `shown` is written
 * only when it names a group, so every layout stored before it existed keeps its exact text.
 */
export function layoutJson(l: FormLayout): string {
  const shown = l.shown ?? [];
  return JSON.stringify({ hidden: l.hidden, order: l.order, prefill: l.prefill, required: l.required, ...(shown.length > 0 ? { shown } : {}) });
}

interface StoredLayoutRow {
  layout_json: string;
  updated_at: string;
  updated_by: string;
}

function storedLayoutRow(ctx: WorkspaceContext, kind: string): StoredLayoutRow | undefined {
  return ctx.store.db
    .prepare('SELECT layout_json, updated_at, updated_by FROM form_layout WHERE workspace_id = ? AND entity_kind = ?')
    .get(ctx.workspaceId, kind) as StoredLayoutRow | undefined;
}

/**
 * The stored layout as THIS build admits it, member by member (the D172 stale rule): a member a later build
 * retired without successor, locked or no longer admits is dropped and named in `stale`, so a read never
 * throws. Null when the workspace stores no layout for the kind.
 */
export function admissibleStoredLayout(ctx: WorkspaceContext, def: FormDef): { layout: FormLayout; stale: string[]; row: StoredLayoutRow } | null {
  const row = storedLayoutRow(ctx, def.entityKind);
  if (row === undefined) return null;
  let parsed: Record<string, unknown> = {};
  try {
    const p = JSON.parse(row.layout_json) as unknown;
    if (p !== null && typeof p === 'object' && !Array.isArray(p)) parsed = p as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const stale: string[] = [];
  const keep: Record<string, unknown> = { order: [], hidden: [], required: [], prefill: {}, shown: [] };
  // Members one by one: each is kept only when the layout with it still validates.
  const parts: Array<['order' | 'hidden' | 'required' | 'shown', unknown]> = [
    ['order', parsed.order],
    ['required', parsed.required],
    ['hidden', parsed.hidden],
    ['shown', parsed.shown],
  ];
  for (const [part, list] of parts) {
    for (const m of Array.isArray(list) ? list : []) {
      const trial = { ...keep, [part]: [...(keep[part] as unknown[]), m] };
      const res = canonicalLayout(def, trial, 'package');
      if ('problem' in res || res.retired.length > 0) stale.push(`${part}:${String(m)}`);
      else keep[part] = trial[part];
    }
  }
  const pre = parsed.prefill;
  if (pre !== null && typeof pre === 'object' && !Array.isArray(pre)) {
    for (const [k, v] of Object.entries(pre as Record<string, unknown>)) {
      const trial = { ...keep, prefill: { ...(keep.prefill as Record<string, unknown>), [k]: v } };
      const res = canonicalLayout(def, trial, 'package');
      if ('problem' in res || res.retired.length > 0) stale.push(`prefill:${k}`);
      else keep.prefill = trial.prefill;
    }
  }
  const res = canonicalLayout(def, keep, 'package');
  return { layout: 'problem' in res ? { ...EMPTY_LAYOUT } : res.layout, stale, row };
}

function personHidden(ctx: WorkspaceContext, kind: string): string[] {
  const row = ctx.store.db
    .prepare('SELECT value_json FROM person_workspace_pref WHERE workspace_id = ? AND actor = ? AND key = ?')
    .get(ctx.workspaceId, ctx.actor, FORMS_HIDDEN_GROUPS_PREF) as { value_json: string } | undefined;
  if (row === undefined) return [];
  try {
    const v = JSON.parse(row.value_json) as Record<string, unknown>;
    const list = v?.[kind];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export interface ResolvedField {
  key: string;
  label: LocalisedText;
  alwaysRequired: boolean;
  requirable: boolean;
  required: boolean;
  requiredBy: 'form' | 'workspace' | null;
  prefillValues: readonly string[] | null;
  prefill: string | null;
}

export interface ResolvedGroup {
  key: string;
  label: LocalisedText;
  locked: boolean;
  hidden: boolean;
  /** `standard`: an off-by-default group the workspace has not switched on (D228 point 8). */
  hiddenBy: 'workspace' | 'standard' | 'person' | null;
  /** Off in the standard layout (the definition's `defaultHidden`). */
  defaultHidden: boolean;
  /** When the group shows on a record at all (`FormGroupPresence`), or null for always. */
  presence: string | null;
  /** Whether the person may hide it for themself: not locked and no field the workspace requires. */
  personMayHide: boolean;
  fields: ResolvedField[];
}

export interface ResolvedForm {
  entityKind: string;
  label: LocalisedText;
  groups: ResolvedGroup[];
  workspace: { layout: FormLayout; updatedAt: string; updatedBy: string } | null;
  person: { hidden: string[] };
  stale: string[];
}

/** THE RESOLVER: the code definition, the workspace layout and the person's hide, read every time. */
export function resolveForm(ctx: WorkspaceContext, def: FormDef): ResolvedForm {
  const stored = admissibleStoredLayout(ctx, def);
  const layout = stored?.layout ?? EMPTY_LAYOUT;
  const codeOrder = def.groups.map((g) => g.key);
  const order = layout.order.length === 0 ? codeOrder : [...layout.order, ...codeOrder.filter((k) => !layout.order.includes(k))];
  const mine = personHidden(ctx, def.entityKind);
  const groups: ResolvedGroup[] = order.map((key) => {
    const g = def.groups.find((x) => x.key === key) as FormGroupDef;
    const locked = isLockedGroup(g);
    const holdsRequired = g.fields.some((f) => layout.required.includes(f.key));
    const personMayHide = !locked && !holdsRequired;
    const byWorkspace = layout.hidden.includes(key);
    const byStandard = !byWorkspace && g.defaultHidden === true && !(layout.shown ?? []).includes(key);
    const byPerson = !byWorkspace && !byStandard && personMayHide && mine.includes(key);
    return {
      key,
      label: g.label,
      locked,
      hidden: byWorkspace || byStandard || byPerson,
      hiddenBy: byWorkspace ? 'workspace' : byStandard ? 'standard' : byPerson ? 'person' : null,
      defaultHidden: g.defaultHidden === true,
      presence: g.presence ?? null,
      personMayHide,
      fields: g.fields.map((f) => {
        const ws = layout.required.includes(f.key);
        return {
          key: f.key,
          label: f.label,
          alwaysRequired: f.alwaysRequired,
          requirable: f.requirable,
          required: f.alwaysRequired || ws,
          requiredBy: f.alwaysRequired ? 'form' : ws ? 'workspace' : null,
          prefillValues: f.prefill?.values ?? null,
          prefill: layout.prefill[f.key] ?? null,
        };
      }),
    };
  });
  return {
    entityKind: def.entityKind,
    label: def.label,
    groups,
    workspace: stored === null ? null : { layout: stored.layout, updatedAt: stored.row.updated_at, updatedBy: stored.row.updated_by },
    person: { hidden: mine.filter((k) => groups.some((g) => g.key === k && g.hiddenBy === 'person')) },
    stale: stored?.stale ?? [],
  };
}

// --- the verbs ----------------------------------------------------------------------------------------------

export type FormsListOk = { forms: { entityKind: string; label: LocalisedText; customized: boolean }[] };
export type FormsGetOk = { form: ResolvedForm };
export type FormsSetOk = { entityKind: string; layout: FormLayout; previous: FormLayout; customized: boolean; changed: boolean; changeId: string | null };

export function formsList(ctx: WorkspaceContext): Result<FormsListOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  return ok<FormsListOk>({
    forms: FORM_DEFS.map((d) => ({ entityKind: d.entityKind, label: d.label, customized: storedLayoutRow(ctx, d.entityKind) !== undefined })),
  });
}

function knownDef(entityKind: unknown): FormDef | Err {
  if (typeof entityKind !== 'string' || entityKind.length === 0) return err('invalid_input', { field: 'entityKind' }) as Err;
  const def = formDef(entityKind);
  return def ?? (err('unknown_form', { entityKind, known: FORM_DEFS.map((d) => d.entityKind) }) as Err);
}

export function formsGet(ctx: WorkspaceContext, input: { entityKind?: unknown }): Result<FormsGetOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const def = knownDef(input.entityKind);
  if ('ok' in def) return def;
  return ok<FormsGetOk>({ form: resolveForm(ctx, def) });
}

/** How a form change came about (the D202 provenance shape). */
export interface FormProvenance {
  seat: 'person' | 'agent' | 'plugin' | 'system';
  via: 'direct' | 'vorschlag' | 'dial' | 'package';
  capability: string;
}

function provenance(ctx: WorkspaceContext, verb: string, kind: string): FormProvenance {
  if (isPluginCallActor(ctx.actor)) return { seat: 'plugin', via: 'dial', capability: 'dial:customize' };
  if (isGovernedSeat(ctx.store, ctx.actor)) return { seat: 'agent', via: 'dial', capability: 'dial:customize' };
  const seat = ctx.actor === 'system' ? 'system' : 'person';
  for (const id of approvingActionIds()) {
    const row = ctx.store.db
      .prepare("SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ? AND action_tool IN ('forms_set', 'forms_reset')")
      .get(ctx.workspaceId, id) as { payload_json: string } | undefined;
    if (row === undefined) continue;
    try {
      if ((JSON.parse(row.payload_json) as { entityKind?: unknown }).entityKind === kind) return { seat, via: 'vorschlag', capability: 'manage_settings' };
    } catch {
      continue;
    }
  }
  return { seat, via: 'direct', capability: verb === 'config_apply' ? 'config_apply' : 'manage_settings' };
}

/**
 * Write a layout (or remove it, for a default) with its history and A03 rows. Inside the caller's transaction
 * and memo. Unchanged: answers `changed: false` and writes nothing.
 */
export function writeFormLayout(
  ctx: WorkspaceContext,
  def: FormDef,
  next: FormLayout,
  kind: 'set' | 'reset',
  reason: string,
  how: FormProvenance,
): FormsSetOk {
  const before = admissibleStoredLayout(ctx, def);
  const previous = before?.layout ?? { ...EMPTY_LAYOUT };
  const nextIsDefault = isDefaultLayout(next);
  const unchanged = before === null ? nextIsDefault : !nextIsDefault && layoutJson(next) === before.row.layout_json;
  if (unchanged) {
    return { entityKind: def.entityKind, layout: previous, previous, customized: before !== null, changed: false, changeId: null };
  }
  const now = ctx.clock.now();
  if (nextIsDefault) {
    ctx.store.db.prepare('DELETE FROM form_layout WHERE workspace_id = ? AND entity_kind = ?').run(ctx.workspaceId, def.entityKind);
  } else {
    ctx.store.db
      .prepare(
        `INSERT INTO form_layout (workspace_id, entity_kind, layout_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, entity_kind) DO UPDATE SET layout_json = excluded.layout_json,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(ctx.workspaceId, def.entityKind, layoutJson(next), now, ctx.actor);
  }
  const changeId = ctx.ids.next('flc');
  ctx.store.db
    .prepare(
      `INSERT INTO form_layout_change (id, workspace_id, entity_kind, kind, old_json, new_json, reason, actor, at, seat, via, capability)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(changeId, ctx.workspaceId, def.entityKind, kind, before?.row.layout_json ?? null, nextIsDefault ? null : layoutJson(next), reason, ctx.actor, now, how.seat, how.via, how.capability);
  // G24 K1 (US-G24.3): the configuration ledger's row, naming this history row, in the same transaction.
  recordConfigChange(ctx, {
    area: 'forms',
    object: `forms.${def.entityKind}`,
    op: kind,
    before: before?.row.layout_json ?? null,
    after: nextIsDefault ? null : layoutJson(next),
    areaRowId: changeId,
    seat: how.seat,
    reason,
  });
  ctx.audit.record({ entityKind: 'workspace_setting', entityId: `form_layout:${def.entityKind}`, action: 'update', actor: ctx.actor, at: now });
  return { entityKind: def.entityKind, layout: nextIsDefault ? { ...EMPTY_LAYOUT } : next, previous, customized: !nextIsDefault, changed: true, changeId };
}

function reasonOf(input: { reason?: unknown }): string | Err {
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
    return err('invalid_input', { field: 'reason', reason: 'a reason is optional text' }) as Err;
  }
  return typeof input.reason === 'string' ? input.reason.trim() : '';
}

/** The pure screen of a `forms_set` (no capability, no write): the pre-draft check of a governed seat. */
export function screenFormsSet(input: { entityKind?: unknown; layout?: unknown; idempotencyKey?: unknown }): Err | null {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' }) as Err;
  const def = knownDef(input.entityKind);
  if ('ok' in def) return def;
  const res = canonicalLayout(def, input.layout, 'verb');
  return 'problem' in res ? (err(res.problem.code, { entityKind: def.entityKind, ...res.problem }) as Err) : null;
}

export interface FormsSetInput {
  entityKind?: unknown;
  layout?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

/** Replace a workspace's layout of one form (each part optional; absent = the code's). */
export function formsSet(ctx: WorkspaceContext, input: FormsSetInput): Result<FormsSetOk> {
  const screened = screenFormsSet(input);
  if (screened !== null) return screened;
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  const reason = reasonOf(input);
  if (typeof reason !== 'string') return reason;
  const def = formDef(input.entityKind) as FormDef;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result<FormsSetOk>>(ctx.workspaceId, key, 'forms_set');
  if (replayed !== undefined) return replayed;
  const res = canonicalLayout(def, input.layout, 'verb') as { layout: FormLayout };
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'forms_set', () =>
    ok<FormsSetOk>(writeFormLayout(ctx, def, res.layout, 'set', reason, provenance(ctx, 'forms_set', def.entityKind))),
  );
}

/** Return one form to the code definition (removes the workspace's layout). */
export function formsReset(ctx: WorkspaceContext, input: { entityKind?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result<FormsSetOk> {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const def = knownDef(input.entityKind);
  if ('ok' in def) return def;
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  const reason = reasonOf(input);
  if (typeof reason !== 'string') return reason;
  const replayed = ctx.store.recallIdempotent<Result<FormsSetOk>>(ctx.workspaceId, input.idempotencyKey, 'forms_reset');
  if (replayed !== undefined) return replayed;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'forms_reset', () =>
    ok<FormsSetOk>(writeFormLayout(ctx, def, { ...EMPTY_LAYOUT }, 'reset', reason, provenance(ctx, 'forms_reset', def.entityKind))),
  );
}

/** The package's writer of one form layout (screened before, inside the package's transaction). */
export function writeFormLayoutFromPackage(ctx: WorkspaceContext, def: FormDef, layout: FormLayout, reason: string): FormsSetOk {
  const how = provenance(ctx, 'config_apply', def.entityKind);
  return writeFormLayout(ctx, def, layout, 'set', reason, { ...how, via: 'package', capability: 'config_apply' });
}

export interface FormChangeView {
  id: string;
  entityKind: string;
  kind: 'set' | 'reset';
  old: FormLayout | null;
  new: FormLayout | null;
  actor: string;
  at: string;
  seat: string;
  via: string;
  capability: string;
  reason: string | null;
}

export type FormsHistoryOk = { changes: FormChangeView[]; nextBefore: string | null };

function parseLayout(json: string | null): FormLayout | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as FormLayout;
  } catch {
    return null;
  }
}

/** Who changed which form, from what to what, when and how: newest first, paged by `before`. */
export function formsHistory(ctx: WorkspaceContext, input: { entityKind?: unknown; limit?: unknown; before?: unknown }): Result<FormsHistoryOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const where = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (input.entityKind !== undefined && input.entityKind !== null) {
    const def = knownDef(input.entityKind);
    if ('ok' in def) return def;
    where.push('entity_kind = ?');
    params.push(def.entityKind);
  }
  let limit = 50;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) return err('invalid_input', { field: 'limit', min: 1, max: 200 });
    limit = input.limit;
  }
  if (input.before !== undefined && input.before !== null) {
    if (typeof input.before !== 'string' || input.before.length === 0) return err('invalid_input', { field: 'before' });
    const anchor = ctx.store.db.prepare('SELECT at, id FROM form_layout_change WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.before) as
      | { at: string; id: string }
      | undefined;
    if (anchor === undefined) return err('invalid_input', { field: 'before', reason: 'not a change of this workspace' });
    where.push('(at < ? OR (at = ? AND id < ?))');
    params.push(anchor.at, anchor.at, anchor.id);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM form_layout_change WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...params, limit + 1) as {
    id: string;
    entity_kind: string;
    kind: 'set' | 'reset';
    old_json: string | null;
    new_json: string | null;
    reason: string;
    actor: string;
    at: string;
    seat: string;
    via: string;
    capability: string;
  }[];
  const page = rows.slice(0, limit);
  return ok<FormsHistoryOk>({
    changes: page.map((r) => ({
      id: r.id,
      entityKind: r.entity_kind,
      kind: r.kind,
      old: parseLayout(r.old_json),
      new: parseLayout(r.new_json),
      actor: r.actor,
      at: r.at,
      seat: r.seat,
      via: r.via,
      capability: r.capability,
      reason: r.reason === '' ? null : r.reason,
    })),
    nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  });
}
