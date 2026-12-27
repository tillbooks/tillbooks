/**
 * G24 K1 (US-G24.3, D305): THE CONFIGURATION LEDGER. One chokepoint every configuration writer calls.
 *
 * `recordConfigChange` appends ONE `config_change` row for one object's change: which area and object, the state
 * before and after (JSON; null for "nothing stored"), who (actor and seat), how it came about (direct, from a
 * package, a revert, the approval of a Vorschlag) and the per-area row it mirrors. It runs inside the writer's own
 * transaction and idempotency memo, so a replay of the verb answers the memo and writes no second row, and a
 * refusal that rolls the write back rolls the ledger row back with it.
 *
 * THE WRITERS (each pinned by `test/customization/config-ledger-census.test.mjs`): `applyChange` (settings, the
 * package's settings and the `access.*` keys), `writeFormLayout` (forms), `defineField`, `confirmField`,
 * `archiveField` and the revert's flag restore (fields), `writeCompanyFacts` (S2: the company's own IBAN, name, UID,
 * VAT method and currency, under `company.<field>`), the saved-view CRUD (views), the automation rule CRUD
 * (automations) and the document template CRUD (templates). A system write that keeps today's behaviour (an
 * upgrade pin, a seed) is not a configuration act and writes no row (US-G24.39).
 *
 * CHANGE SETS. One verb call is one change set (`cs_...`). `withConfigChangeSet` groups every row written inside it
 * (a package apply, a revert) under one set and stamps the source on each; the set id is minted lazily on the first
 * row, so an act that changes nothing leaves no set behind. Synchronous only, like `innerWrite`: the scope is
 * dynamic state per store.
 *
 * The READ side is here too: `configHistory` (the verb `config_history`) and the helpers the revert and the
 * resolver use. §H-TENANT: every statement names `ctx.workspaceId`.
 */

import { createHmac, randomBytes } from 'node:crypto';
import type { WorkspaceContext } from '../../context.js';
import type { SqliteStore } from '../../store/sqlite-store.js';
import { ok, err, type Result } from '../../result.js';
import { isGovernedSeat } from '../../access/capability.js';
import { isPluginCallActor } from '../../plugins/callScope.js';
import { approvingActionIds } from '../../agent/approving.js';
import { readCapabilityForKind } from '../../access/actionCapabilities.js';

/** The areas a configuration write belongs to (§H-ENUM, single point; mirrored by the table's CHECK). */
export const CONFIG_AREAS = ['settings', 'forms', 'fields', 'views', 'automations', 'templates'] as const;
export type ConfigArea = (typeof CONFIG_AREAS)[number];

/** What a row did to its object (mirrored by the table's CHECK). */
export const CONFIG_OPS = ['set', 'reset', 'create', 'update', 'delete', 'archive', 'unarchive', 'confirm', 'draft', 'enable', 'disable', 'default'] as const;
export type ConfigOp = (typeof CONFIG_OPS)[number];

export type ConfigSeat = 'person' | 'agent' | 'plugin' | 'system';
/** Where an act came from: a verb call, a package apply, a revert, or an automation firing (R27: the rule is its origin). */
export type ConfigSource = 'direct' | 'package' | 'revert' | 'automation';

export interface ConfigChangeInput {
  area: ConfigArea;
  /** The object's path: `settings.<key>`, `company.<field>` (S2, area `settings`), `bankAccounts.<id>.<field>` (B1, area `settings`), `forms.<kind>`, `fields.<kind>.<key>`, `views.<id>`, `automations.<id>`, `templates.<id>`. */
  object: string;
  op: ConfigOp;
  /** The state before, as JSON; null when nothing was stored (the default in force, or no object). */
  before: string | null;
  after: string | null;
  /** The per-area history row this change mirrors (`workspace_setting_change.id`, `form_layout_change.id`). */
  areaRowId?: string | null;
  /** Overrides the seat read from the actor (the settings layer passes the one it already judged). */
  seat?: ConfigSeat;
  /** The Vorschlag whose approval wrote this, when the caller knows it better than the approval marker. */
  vorschlag?: string | null;
  reason?: string;
}

interface Scope {
  workspaceId: string;
  source: ConfigSource;
  sourceRef: string | null;
  packageName: string | null;
  reason: string;
  id: string | null;
  seq: number;
  /** Set per row by the revert just before the writer runs: the later change a person chose to overwrite. */
  overwrote: string | null;
  /**
   * K1R3-1: on an automation scope, the Vorschlag this firing REPLAYS: the approved `retry_automation_run` whose
   * approval opened the scope (a retry door opened inside that approval). Null for an event firing, and for any
   * scope opened outside such an approval.
   */
  replays: string | null;
}

const SCOPES = new WeakMap<SqliteStore, Scope[]>();

function currentScope(ctx: WorkspaceContext): Scope | undefined {
  const stack = SCOPES.get(ctx.store);
  const top = stack?.[stack.length - 1];
  return top !== undefined && top.workspaceId === ctx.workspaceId ? top : undefined;
}

/** The seat of this call: a plugin call, a governed seat (the agent, a token, an agent member), the system, a person. */
export function seatOf(ctx: WorkspaceContext): ConfigSeat {
  if (isPluginCallActor(ctx.actor)) return 'plugin';
  if (isGovernedSeat(ctx.store, ctx.actor)) return 'agent';
  if (ctx.actor === 'system') return 'system';
  return 'person';
}

/** The Vorschlag of THIS workspace whose approval is running right now, or null. */
export function approvingVorschlag(ctx: WorkspaceContext): string | null {
  for (const id of approvingActionIds()) {
    const row = ctx.store.db.prepare('SELECT 1 AS one FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id);
    if (row !== undefined) return id;
  }
  return null;
}

/**
 * Is a person making this change by hand, right now: a person's seat, no approval of a Vorschlag running, and no package,
 * revert or automation around it (an automation fires under its author's name, so the seat alone does not say so). Such a
 * change stands in the ledger as seat `person`, source `direct`, without a Vorschlag.
 */
export function byHand(ctx: WorkspaceContext): boolean {
  const around = SCOPES.get(ctx.store) ?? [];
  return seatOf(ctx) === 'person' && approvingVorschlag(ctx) === null && !around.some((s) => s.workspaceId === ctx.workspaceId && s.source !== 'direct');
}

/**
 * K1R2-2: the Vorschlag a ledger row names is only the one being REPLAYED by this write. A write made inside an
 * automation firing (a scope of source `automation` anywhere on this workspace's stack) is the rule's act, not the
 * approval's: the approval of an unrelated Vorschlag (a `post_entry` whose posting fires the rule) is not named on
 * it. `approvingVorschlag` itself stays as wide as it is, because the overwrite refusal (K1C-1) must fail closed.
 */
function replayedVorschlag(ctx: WorkspaceContext): string | null {
  const stack = SCOPES.get(ctx.store) ?? [];
  // K1R3-1: the INNERMOST automation scope decides. An event firing names no Vorschlag; a retry the approval of
  // its own Vorschlag opened names that Vorschlag (recorded when the scope opened, see `retryReplays`).
  for (let i = stack.length - 1; i >= 0; i--) {
    const s = stack[i]!;
    if (s.workspaceId === ctx.workspaceId && s.source === 'automation') return s.replays;
  }
  return approvingVorschlag(ctx);
}

/**
 * K1R3-1: the Vorschlag a retry scope replays. Only the approval of a `retry_automation_run` Vorschlag of this
 * workspace counts, and only when no automation scope is already open here (a retry inside a firing is the
 * firing's act, so it names nothing, as K1R2-2 rules for the firing itself).
 */
function retryReplays(ctx: WorkspaceContext): string | null {
  const stack = SCOPES.get(ctx.store) ?? [];
  if (stack.some((s) => s.workspaceId === ctx.workspaceId && s.source === 'automation')) return null;
  for (const id of approvingActionIds()) {
    const row = ctx.store.db
      .prepare("SELECT 1 AS one FROM agent_action WHERE workspace_id = ? AND id = ? AND action_tool = 'retry_automation_run'")
      .get(ctx.workspaceId, id);
    if (row !== undefined) return id;
  }
  return null;
}

/**
 * THE CHOKEPOINT. Appends one row for one object's change, in the caller's transaction. Returns the row id and its
 * change set. Each writer calls it only when it changed something (its own no-op answers before any write).
 */
export function recordConfigChange(ctx: WorkspaceContext, input: ConfigChangeInput): { id: string; changeSet: string } {
  const scope = currentScope(ctx);
  let changeSet: string;
  let seq: number;
  if (scope !== undefined) {
    if (scope.id === null) scope.id = ctx.ids.next('cs');
    changeSet = scope.id;
    seq = ++scope.seq;
  } else {
    changeSet = ctx.ids.next('cs');
    seq = 1;
  }
  const id = ctx.ids.next('cfc');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO config_change
         (id, workspace_id, change_set, seq, area, object, op, before_json, after_json, actor, seat, source, source_ref,
          package_name, vorschlag, slider_set_by, overwrote, area_row_id, reason, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      changeSet,
      seq,
      input.area,
      input.object,
      input.op,
      input.before,
      input.after,
      ctx.actor,
      input.seat ?? seatOf(ctx),
      scope?.source ?? 'direct',
      scope?.sourceRef ?? null,
      scope?.packageName ?? null,
      input.vorschlag !== undefined ? input.vorschlag : replayedVorschlag(ctx),
      scope?.overwrote ?? null,
      input.areaRowId ?? null,
      input.reason ?? scope?.reason ?? '',
      now,
    );
  return { id, changeSet };
}

class RefusalRollback {
  constructor(readonly result: Result) {}
}

/**
 * K1C-6: a configuration writer's transaction that ROLLS BACK ON A REFUSAL. `ctx.store.tx` commits whatever `run`
 * wrote when `run` RETURNS a refusal (only a throw rolls back), so a refusal found after a write (a logo link the
 * file store refuses after the template INSERT) used to commit the write without its ledger row. Here any answer
 * other than ok throws inside the transaction (a savepoint when one is open, so a caller's memo still records the
 * refusal) and the refusal is answered with nothing written: the write and the answer always agree.
 */
export function configWriteTx<R extends Result>(ctx: WorkspaceContext, run: () => R): R {
  try {
    return ctx.store.tx(() => {
      const res = run();
      if (res.ok !== true) throw new RefusalRollback(res);
      return res;
    });
  } catch (e) {
    if (e instanceof RefusalRollback) return e.result as R;
    throw e;
  }
}

/**
 * Run `fn` with every configuration row it writes grouped in ONE change set of `source` (a package apply, a revert,
 * or `direct` for one verb call that writes several objects through their own writers, K1C-5: one call, one set).
 * Answers `fn`'s result and the change set's id (null when `fn` wrote no row). Synchronous only.
 */
export function withConfigChangeSet<T>(
  ctx: WorkspaceContext,
  meta:
    | {
        source: Exclude<ConfigSource, 'direct'>;
        sourceRef: string;
        packageName?: string | null;
        reason?: string;
        /** K1R3-1: on an automation scope, whether an event fired it or the retry door re-drove it. */
        firing?: 'event' | 'retry';
      }
    | { source: 'direct'; sourceRef?: null; reason?: string },
  fn: (scope: { setOverwrote(changeId: string | null): void; current(): string | null }) => T,
): { result: T; changeSet: string | null } {
  const replays = meta.source === 'automation' && 'firing' in meta && meta.firing === 'retry' ? retryReplays(ctx) : null;
  const scope: Scope = {
    workspaceId: ctx.workspaceId,
    source: meta.source,
    sourceRef: meta.sourceRef ?? null,
    packageName: 'packageName' in meta ? (meta.packageName ?? null) : null,
    reason: meta.reason ?? '',
    id: null,
    seq: 0,
    overwrote: null,
    replays,
  };
  const stack = SCOPES.get(ctx.store) ?? [];
  SCOPES.set(ctx.store, stack);
  stack.push(scope);
  try {
    const result = fn({
      setOverwrote(changeId) {
        scope.overwrote = changeId;
      },
      current() {
        return scope.id;
      },
    });
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('withConfigChangeSet: the writer returned a promise; configuration writes are synchronous');
    }
    return { result, changeSet: scope.id };
  } finally {
    stack.pop();
  }
}

/**
 * K1C-10: run one verb's writes in ONE change set. Inside an open scope (a package apply, a revert, a composite
 * verb) the rows join that scope's set; otherwise a `direct` set is opened for this call, so a write and the side
 * effects it has on other objects (the defaults it clears) are one act a reader and a revert see together.
 */
export function inOneChangeSet<T>(ctx: WorkspaceContext, fn: () => T): T {
  if (currentScope(ctx) !== undefined) return fn();
  return withConfigChangeSet(ctx, { source: 'direct' }, () => fn()).result;
}

// --- the read side ----------------------------------------------------------------------------------------------

export interface ConfigChangeRow {
  id: string;
  change_set: string;
  seq: number;
  area: ConfigArea;
  object: string;
  op: ConfigOp;
  before_json: string | null;
  after_json: string | null;
  actor: string;
  seat: ConfigSeat;
  source: ConfigSource;
  source_ref: string | null;
  package_name: string | null;
  vorschlag: string | null;
  slider_set_by: string | null;
  overwrote: string | null;
  area_row_id: string | null;
  reason: string;
  at: string;
}

/** The rows of one change set of THIS workspace, in order; empty when the set is unknown here (§H-TENANT). */
export function changeSetRows(ctx: WorkspaceContext, changeSet: string): ConfigChangeRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM config_change WHERE workspace_id = ? AND change_set = ? ORDER BY seq')
    .all(ctx.workspaceId, changeSet) as ConfigChangeRow[];
}

/** The newest row for `object` in this workspace, or undefined. */
export function latestChangeFor(ctx: WorkspaceContext, object: string): ConfigChangeRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM config_change WHERE workspace_id = ? AND object = ? ORDER BY at DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId, object) as ConfigChangeRow | undefined;
}

/**
 * The newest row for `object` written AFTER the row `afterId` (by insertion order), leaving out the rows of the change
 * sets named in `exclude` (the set being taken back, and the revert's own set while it writes), or undefined.
 */
export function changeSince(ctx: WorkspaceContext, object: string, afterId: string, exclude: readonly string[] = []): ConfigChangeRow | undefined {
  const notIn = exclude.length === 0 ? '' : ` AND change_set NOT IN (${exclude.map(() => '?').join(', ')})`;
  return ctx.store.db
    .prepare(
      `SELECT * FROM config_change
        WHERE workspace_id = ? AND object = ?
          AND rowid > (SELECT rowid FROM config_change WHERE workspace_id = ? AND id = ?)${notIn}
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, object, ctx.workspaceId, afterId, ...exclude) as ConfigChangeRow | undefined;
}

function parsed(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
}

/** One row as `config_history` answers it. */
export interface ConfigChangeView {
  id: string;
  changeSet: string;
  seq: number;
  area: ConfigArea;
  object: string;
  op: ConfigOp;
  /** The state before and after (null: nothing was stored, the default or no object). */
  before: unknown;
  after: unknown;
  actor: string;
  seat: ConfigSeat;
  source: ConfigSource;
  /** The package digest (`source: package`) or the change set taken back (`source: revert`). */
  sourceRef: string | null;
  packageName: string | null;
  /** The Vorschlag a person approved when this ran as its approval. */
  vorschlag: string | null;
  /** US-G24.29 (K3b): the person who set the apply slider an agent applied under. Empty until K3b. */
  sliderSetBy: string | null;
  /** A person's revert that restored this object although it had moved since: the later change it overwrote. */
  overwrote: string | null;
  areaRowId: string | null;
  reason: string | null;
  at: string;
}

export function viewOfChange(r: ConfigChangeRow): ConfigChangeView {
  return {
    id: r.id,
    changeSet: r.change_set,
    seq: r.seq,
    area: r.area,
    object: r.object,
    op: r.op,
    before: parsed(r.before_json),
    after: parsed(r.after_json),
    actor: r.actor,
    seat: r.seat,
    source: r.source,
    sourceRef: r.source_ref,
    packageName: r.package_name,
    vorschlag: r.vorschlag,
    sliderSetBy: r.slider_set_by,
    overwrote: r.overwrote,
    areaRowId: r.area_row_id,
    reason: r.reason.length > 0 ? r.reason : null,
    at: r.at,
  };
}

export const CONFIG_HISTORY_DEFAULT_LIMIT = 50;
export const CONFIG_HISTORY_MAX_LIMIT = 200;

export interface ConfigHistoryInput {
  object?: unknown;
  area?: unknown;
  actor?: unknown;
  changeSet?: unknown;
  limit?: unknown;
  before?: unknown;
}

export type ConfigHistoryOk = {
  changes: ConfigChangeView[];
  nextBefore: string | null;
  /** Rows of this page's span the reader may not read through their area's own read verb (K1C-3): only counted. */
  hidden: number;
};

/**
 * K1C-3 (ruling R27): the capability a row's area asks of a reader through its OWN read verb. Settings, form layouts
 * and document templates: `read_master_data` (settings_history, forms_history, list_document_templates). Custom
 * fields and shared saved views: the read domain of their record kind (list_field_defs, list_saved_views). Automation
 * rules: `read_automations` (list_automation_rules).
 */
function readCapabilityForRow(row: ConfigChangeRow): string {
  switch (row.area) {
    case 'fields':
      return readCapabilityForKind(row.object.split('.')[1]);
    case 'views': {
      const state = row.after_json ?? row.before_json;
      let kind: unknown;
      try {
        kind = state === null ? undefined : (JSON.parse(state) as { entityKind?: unknown }).entityKind;
      } catch {
        kind = undefined;
      }
      return readCapabilityForKind(kind);
    }
    case 'automations':
      return 'read_automations';
    default:
      return 'read_master_data';
  }
}

/**
 * K1R2-3: the read right an `object` filter itself names, where the object says which: a field's record kind, the
 * rule area, the areas read through `read_master_data`. Null where it does not (a shared view's id names no record
 * kind; a bare area prefix such as `fields.` spans kinds and is counted like an `area` filter).
 */
function readCapabilityForObjectFilter(object: string): string | null {
  const [area, kind] = object.split('.');
  if (kind === undefined || kind === '') return null;
  switch (area) {
    case 'fields':
      return readCapabilityForKind(kind);
    case 'automations':
      return 'read_automations';
    case 'settings':
    case 'company':
    case 'forms':
    case 'templates':
      return 'read_master_data';
    default:
      return null;
  }
}

/**
 * `config_history`: the ledger, newest first, across every area, filtered by object (an exact path, or a prefix
 * ending in `.`), area, actor or change set. Paged like `settings_history` (`before` = the previous page's
 * `nextBefore`). A pure read, tenant-scoped: another workspace's change set reads as an empty list.
 */
export function configHistory(ctx: WorkspaceContext, input: ConfigHistoryInput): Result<ConfigHistoryOk> {
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  const where: string[] = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  const text = (v: unknown): string | null | 'bad' => {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string' || v.length === 0) return 'bad';
    return v;
  };
  const object = text(input.object);
  if (object === 'bad') return err('invalid_input', { field: 'object' });
  if (object !== null) {
    if (object.endsWith('.')) {
      where.push('substr(object, 1, ?) = ?');
      params.push(object.length, object);
    } else {
      where.push('object = ?');
      params.push(object);
    }
  }
  // K1R2-3: no existence oracle. A filter naming an object the reader may not read through the area's own verb is
  // refused with that verb's right before anything is read (as config_resolve refuses it), so a guessed key and a
  // real one answer the same; and under an exact object filter a hidden row is never counted (a view's id names no
  // record kind to refuse on), so the count never answers yes or no for one object.
  const exactObject = object !== null && !object.endsWith('.');
  if (object !== null) {
    const objectCapability = readCapabilityForObjectFilter(object);
    if (objectCapability !== null) {
      const readable = ctx.capabilities.assert(objectCapability);
      if (!readable.ok) return readable;
    }
  }
  const area = text(input.area);
  if (area === 'bad' || (area !== null && !(CONFIG_AREAS as readonly string[]).includes(area))) {
    return err('invalid_input', { field: 'area', allowed: [...CONFIG_AREAS] });
  }
  if (area !== null) {
    where.push('area = ?');
    params.push(area);
  }
  const actor = text(input.actor);
  if (actor === 'bad') return err('invalid_input', { field: 'actor' });
  if (actor !== null) {
    where.push('actor = ?');
    params.push(actor);
  }
  const changeSet = text(input.changeSet);
  if (changeSet === 'bad') return err('invalid_input', { field: 'changeSet' });
  if (changeSet !== null) {
    where.push('change_set = ?');
    params.push(changeSet);
  }
  let limit = CONFIG_HISTORY_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > CONFIG_HISTORY_MAX_LIMIT) {
      return err('invalid_input', { field: 'limit', min: 1, max: CONFIG_HISTORY_MAX_LIMIT });
    }
    limit = input.limit;
  }
  const before = text(input.before);
  if (before === 'bad') return err('invalid_input', { field: 'before' });
  if (before !== null) {
    const anchor = ctx.store.db.prepare('SELECT rowid AS r FROM config_change WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, before) as
      | { r: number }
      | undefined;
    if (anchor === undefined) return err('invalid_input', { field: 'before', reason: 'not a change of this workspace' });
    where.push('rowid < ?');
    params.push(anchor.r);
  }
  // K1C-3: a row is answered only to a reader who may read its object through the area's own read verb; the rest of
  // the span is counted, never shown. The page fills up to `limit` readable rows.
  const allowed = new Map<string, boolean>();
  const mayRead = (row: ConfigChangeRow): boolean => {
    const capability = readCapabilityForRow(row);
    let yes = allowed.get(capability);
    if (yes === undefined) {
      yes = ctx.capabilities.assert(capability).ok;
      allowed.set(capability, yes);
    }
    return yes;
  };
  const page: ConfigChangeRow[] = [];
  let hidden = 0;
  let last: ConfigChangeRow | undefined;
  let more = false;
  // In batches (an open iterator would keep the connection busy while the capability check reads it).
  const batch = ctx.store.db.prepare(
    `SELECT rowid AS rid, * FROM config_change WHERE ${where.join(' AND ')} AND rowid < ? ORDER BY rowid DESC LIMIT ?`,
  );
  let cursor = Number.MAX_SAFE_INTEGER;
  scan: for (;;) {
    const rows = batch.all(...params, cursor, limit + 1) as (ConfigChangeRow & { rid: number })[];
    for (const row of rows) {
      if (page.length === limit) {
        more = true;
        break scan;
      }
      last = row;
      cursor = row.rid;
      if (mayRead(row)) page.push(row);
      else if (!exactObject) hidden += 1;
    }
    if (rows.length < limit + 1) break;
  }
  return ok<ConfigHistoryOk>({
    changes: page.map(viewOfChange),
    nextBefore: more ? (last?.id ?? null) : null,
    hidden,
  });
}

/**
 * K1C-9 (ruling R27): a digest of `text` keyed per book (HMAC-SHA256 under the book's own random key, made on first
 * use in the caller's transaction). The ledger records a withheld value (an automation rule's input template) this
 * way: two states still compare equal or not, but a reader cannot confirm a guess by hashing it, because the key never
 * leaves the book (no package and no read verb carries it; a book snapshot carries it as part of the book, and every
 * environment copy randomises it, landscape `SECRET_COLUMNS`).
 */
export function keyedDigest(ctx: WorkspaceContext, text: string): string {
  const db = ctx.store.db;
  let row = db.prepare('SELECT secret FROM config_ledger_key WHERE workspace_id = ?').get(ctx.workspaceId) as { secret: string } | undefined;
  if (row === undefined) {
    db.prepare('INSERT OR IGNORE INTO config_ledger_key (workspace_id, secret, created_at) VALUES (?, ?, ?)').run(
      ctx.workspaceId,
      randomBytes(32).toString('hex'),
      ctx.clock.now(),
    );
    row = db.prepare('SELECT secret FROM config_ledger_key WHERE workspace_id = ?').get(ctx.workspaceId) as { secret: string };
  }
  return createHmac('sha256', row.secret).update(text).digest('hex');
}

/** Canonical JSON of a plain value: sorted object keys, so two equal states compare equal as text. */
export function stateJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}
