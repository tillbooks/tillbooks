/**
 * G24 K1 (US-G24.4, D305): THE WAY BACK. `config_revert` takes one change set of the configuration ledger back.
 *
 * THE INVERSE IS A NEW CHANGE SET. Every row of the set is undone in reverse order, through the writer of its own
 * area and that writer's own rules (a setting through `restoreSettingForRevert`: human-only, capability, control
 * gate, schema, the key's rule; a form through `canonicalLayout` and `writeFormLayout`; a field through G00's
 * `defineField` and the flag restore). Every write lands in ONE new change set of source `revert` naming the set it
 * takes back. The old rows are never touched: the ledger is append-only.
 *
 * A ROW APPLIES ONLY WHILE NOTHING TOUCHED ITS OBJECT SINCE. Two tests, either one is enough to stop it: a later act
 * on the object in the ledger (so a later change back to the very same value still counts, the ABA case of the
 * round-2 paper critic, K3b-2), and a live value other than the change's `after` (so a change the ledger never saw,
 * an older build or a system pin, still counts). A row whose object moved since is left as it is and named
 * (`changed_since`, with who and when). An agent never overwrites it; a
 * person may, in one further act of their own: `overwrite` names the rows, and each restored one records the later
 * change it overwrote. An `overwrite` is never drafted as a Vorschlag (the pre-draft screen refuses it for a governed
 * seat) and never replayed from one (the approval of a stored Vorschlag carrying it is refused `human_only`), K1C-1. A row whose object already holds `before` needs no write (`alreadyRestored`).
 *
 * WHAT K1 DOES NOT RESTORE (named in `notRestored`, nothing forced): a runtime key (`runtime_key`: counters never
 * move back, US-G24.5) and any other setting a package does not carry (`not_portable`); a fact of the company
 * (`company.<field>`, S2) or a row of views, automation rules or templates (`layer_not_in_package`, until K2 brings their package layers; `wayBack` names the area's own
 * verbs); a row an agent may not apply directly (`person_only`, see below); a row its area's own rule refuses (the
 * rule's code). Nothing restorable: the verb refuses `revert_partial` and writes nothing. Some: it applies those
 * and answers `outcome: 'revert_partial'`.
 *
 * THE AGENT UNTIL K3b (`judgeConfigWrite`, `config.agent_apply`). The verb is dial-governed under `customize`. Inside
 * it a governed seat applies only rows it could apply through that family by hand: a setting whose dial family is
 * `customize`, neither human-only nor on the money path; a form; a field, except releasing a draft field (a
 * person's act, P8). Every other row is `person_only`. This narrows, never widens, what the agent can do today.
 *
 * Idempotent on rows: the call's key memoises the answer, so a replay writes nothing. §H-TENANT: a change set of
 * another workspace reads as unknown (`unknown_change_set`), the same answer as one that never existed.
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err, type Err, type Result } from '../../result.js';
import { isGovernedSeat } from '../../access/capability.js';
import { settingDef, type SettingDef } from '../../settings/registry.js';
import { currentSettingState, restoreSettingForRevert } from '../../settings/settings.js';
import { isMoneyPathSetting } from '../../settings/moneyPath.js';
import { bankAccountWayBack } from '../../banking/bankAccountTrace.js';
import { companyWayBack } from '../../setup/companyTrace.js';
import { formDef } from '../forms/defs.js';
import { admissibleStoredLayout, canonicalLayout, EMPTY_LAYOUT, writeFormLayout } from '../forms/layouts.js';
import { currentFieldStateJson, defineField, restoreFieldFlags, type FieldState } from '../fields.js';
import { textNames } from '../fieldNames.js';
import { approvingVorschlag, changeSetRows, changeSince, seatOf, withConfigChangeSet, type ConfigArea, type ConfigChangeRow } from './ledger.js';

/** Why one row was not restored (§H-ENUM, single point). */
export const REVERT_CAUSES = ['changed_since', 'runtime_key', 'not_portable', 'layer_not_in_package', 'person_only', 'unknown_config_object', 'refused'] as const;
export type RevertCause = (typeof REVERT_CAUSES)[number];

/** The area's own verbs, for a layer K1 does not restore (US-G24.4 names the way back). */
const WAY_BACK_BY_AREA: Partial<Record<ConfigArea, readonly string[]>> = {
  views: ['create_saved_view', 'update_saved_view', 'delete_saved_view'],
  automations: ['update_automation_rule', 'enable_automation_rule', 'disable_automation_rule', 'archive_automation_rule'],
  templates: ['update_document_template', 'set_default_document_template', 'archive_document_template'],
};

export interface NotRestored {
  rowId: string;
  object: string;
  area: ConfigArea;
  cause: RevertCause;
  /** `refused`: the area rule's own code (`type_immutable`, `belegnummer_display_clash`, ...). */
  code?: string;
  /** `changed_since`: the later change (its ledger row, when the ledger has one), who and when. */
  changeId?: string | null;
  changedBy?: string | null;
  changedAt?: string | null;
  /** `layer_not_in_package`: the area's own verbs. */
  wayBack?: readonly string[];
  detail?: Record<string, unknown>;
}

export type ConfigRevertOk = {
  /** The change set taken back. */
  reverted: string;
  outcome: 'reverted' | 'revert_partial';
  /** The NEW change set holding the inverse rows; null when nothing needed a write. */
  changeSet: string | null;
  restored: { rowId: string; object: string; overwrote: string | null }[];
  alreadyRestored: { rowId: string; object: string }[];
  notRestored: NotRestored[];
};

export interface ConfigRevertInput {
  changeSet?: unknown;
  overwrite?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

class Refused {
  constructor(readonly result: Err) {}
}

class RowRefused {
  constructor(readonly outcome: Outcome) {}
}

type Outcome = { kind: 'restored'; overwrote: string | null } | { kind: 'already' } | { kind: 'not'; entry: NotRestored };

/** The live state of a row's object and who set it, or null when the object is not one K1 restores. */
interface Live {
  json: string | null;
  by: string | null;
  at: string | null;
}

function notRestored(row: ConfigChangeRow, cause: RevertCause, extra: Partial<NotRestored> = {}): Outcome {
  return { kind: 'not', entry: { rowId: row.id, object: row.object, area: row.area, cause, ...extra } };
}

/** `changed_since` for a row whose object moved: the later ledger row when there is one, else the live row's stamp. */
function changedSince(row: ConfigChangeRow, live: Live, later: ConfigChangeRow | undefined): Outcome {
  return notRestored(row, 'changed_since', {
    changeId: later?.id ?? null,
    changedBy: later?.actor ?? live.by,
    changedAt: later?.at ?? live.at,
  });
}

function refusal(row: ConfigChangeRow, res: Err): Outcome {
  const { ok: _ok, error, ...detail } = res as Err & Record<string, unknown>;
  return notRestored(row, 'refused', { code: error, detail });
}

function isArchivedField(json: string | null): boolean {
  if (json === null) return false;
  try {
    return (JSON.parse(json) as FieldState).archived === true;
  } catch {
    return false;
  }
}

/** The agent's interim rule (until K3b): may a governed seat restore this setting directly? */
function agentMaySet(def: SettingDef): boolean {
  return def.humanOnly !== true && def.askFirst !== true && !isMoneyPathSetting(def) && def.dialCapability === 'customize';
}

/**
 * What K1 never restores, whatever the state of the book: a layer K2 brings, an unknown object, a runtime key, a
 * setting a package does not carry. Decided from the row alone, so the pre-draft screen and the revert agree.
 */
function staticRefusal(row: ConfigChangeRow): Outcome | null {
  // S2: the company's own facts (`company.<field>`) are no registry setting; their own verb takes one back.
  const company = companyWayBack(row.object);
  if (company !== null) return notRestored(row, 'layer_not_in_package', { wayBack: company });
  // B1: a Bankkonto's IBAN, currency and link (`bankAccounts.<id>.<field>`) the same way.
  const bankAccount = bankAccountWayBack(row.object);
  if (bankAccount !== null) return notRestored(row, 'layer_not_in_package', { wayBack: bankAccount });
  const wayBack = WAY_BACK_BY_AREA[row.area];
  if (wayBack !== undefined) return notRestored(row, 'layer_not_in_package', { wayBack });
  if (row.area === 'settings') {
    const def = settingDef(row.object.slice('settings.'.length));
    if (def === undefined || def.holder === 'group') return notRestored(row, 'unknown_config_object');
    if (def.runtime === true) return notRestored(row, 'runtime_key');
    if (def.portable !== undefined) return notRestored(row, 'not_portable', { detail: { portable: def.portable } });
    return null;
  }
  if (row.area === 'forms') return formDef(row.object.slice('forms.'.length)) === undefined ? notRestored(row, 'unknown_config_object') : null;
  const [, kind, key] = row.object.split('.');
  return kind === undefined || key === undefined ? notRestored(row, 'unknown_config_object') : null;
}

/** The live state of a row's object as the area's own writer reads it, and what the restore of that area needs. */
interface LiveRead {
  live: Live;
  setting?: SettingDef;
  formKind?: string;
  field?: { kind: string; key: string };
}

function readLive(ctx: WorkspaceContext, row: ConfigChangeRow): LiveRead | Outcome {
  if (row.area === 'settings') {
    const def = settingDef(row.object.slice('settings.'.length));
    if (def === undefined) return notRestored(row, 'unknown_config_object');
    return { live: currentSettingState(ctx, def.key), setting: def };
  }
  if (row.area === 'forms') {
    const def = formDef(row.object.slice('forms.'.length));
    if (def === undefined) return notRestored(row, 'unknown_config_object');
    const stored = admissibleStoredLayout(ctx, def);
    return { live: { json: stored?.row.layout_json ?? null, by: stored?.row.updated_by ?? null, at: stored?.row.updated_at ?? null }, formKind: def.entityKind };
  }
  const [, kind, key] = row.object.split('.');
  if (kind === undefined || key === undefined) return notRestored(row, 'unknown_config_object');
  return { live: { json: currentFieldStateJson(ctx, kind, key), by: null, at: null }, field: { kind, key } };
}

/**
 * Where one row stands now: refused whatever the book holds, already restored, moved since, or clear to restore.
 * K1R2-1, K1R2-4: the ONE answer the revert and its pre-draft screen both read, so the screen never says otherwise
 * than the approval would.
 */
type Standing =
  | { kind: 'not'; entry: NotRestored }
  | { kind: 'already' }
  | { kind: 'moved'; read: LiveRead; later: ConfigChangeRow | undefined }
  | { kind: 'clear'; read: LiveRead };

function rowStanding(ctx: WorkspaceContext, row: ConfigChangeRow, exclude: readonly string[]): Standing {
  // Refuse what K1 never restores, then read the live state, before anything is compared.
  const fixed = staticRefusal(row);
  if (fixed !== null && fixed.kind === 'not') return fixed;
  const read = readLive(ctx, row);
  if ('kind' in read) {
    if (read.kind === 'not') return read;
    throw new Error('readLive answers a live state or a refusal');
  }
  const live = read.live;
  // A field that was created has no "nothing" to go back to: its way back is the archived definition.
  const holdsBefore = row.area === 'fields' && row.before_json === null ? isArchivedField(live.json) : live.json === row.before_json;
  if (holdsBefore) return { kind: 'already' };
  // Moved since: a later act on the object in the ledger (decided from the ledger, so a later change back to the
  // same value still counts: the ABA case of the round-2 paper critic, K3b-2), or a live value other than `after`
  // (a change the ledger never saw: an older build, a system pin). `exclude` holds the set being taken back and the
  // revert's own set: they are not "later".
  const later = changeSince(ctx, row.object, row.id, exclude);
  if (later !== undefined || live.json !== row.after_json) return { kind: 'moved', read, later };
  return { kind: 'clear', read };
}

/**
 * K1C-7, K1R2-1, K1R2-4: how a row would answer a revert an agent drafts, read now from `rowStanding`: `already`
 * (restored already, as the engine answers it), the refusal it can only meet, or null when it might be restored. A
 * moved row is a refusal for good: lineage never un-happens, an agent never overwrites, and the approval of a
 * Vorschlag refuses `overwrite` (K1C-1).
 */
function draftStanding(ctx: WorkspaceContext, row: ConfigChangeRow): 'already' | NotRestored | null {
  const s = rowStanding(ctx, row, [row.change_set]);
  if (s.kind === 'not') return s.entry;
  if (s.kind === 'already') return 'already';
  if (s.kind === 'moved') {
    const moved = changedSince(row, s.read.live, s.later);
    return moved.kind === 'not' ? moved.entry : null;
  }
  return null;
}

function revertRow(
  ctx: WorkspaceContext,
  row: ConfigChangeRow,
  overwrite: ReadonlySet<string>,
  reason: string,
  scope: { setOverwrote(id: string | null): void; current(): string | null },
): Outcome {
  const setOverwrote = (id: string | null): void => scope.setOverwrote(id);
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const exclude = [row.change_set, ...(scope.current() !== null ? [scope.current() as string] : [])];
  const standing = rowStanding(ctx, row, exclude);
  if (standing.kind === 'not' || standing.kind === 'already') return standing;
  let overwrote: string | null = null;
  if (standing.kind === 'moved') {
    // An agent never overwrites a later change; a person may, naming the row.
    if (governed || !overwrite.has(row.id)) return changedSince(row, standing.read.live, standing.later);
    overwrote = standing.later?.id ?? null;
  }
  const { live, setting: settingDefOf, formKind, field } = standing.read;

  setOverwrote(overwrote);
  try {
    if (settingDefOf !== undefined) {
      if (governed && !agentMaySet(settingDefOf)) return notRestored(row, 'person_only');
      const res = restoreSettingForRevert(ctx, settingDefOf, row.before_json, reason);
      if ('error' in res) return refusal(row, res);
      return { kind: 'restored', overwrote };
    }
    if (formKind !== undefined) {
      const def = formDef(formKind);
      if (def === undefined) return notRestored(row, 'unknown_config_object');
      const how = { seat: seatOf(ctx), via: governed ? ('dial' as const) : ('direct' as const), capability: 'config_revert' };
      if (row.before_json === null) {
        writeFormLayout(ctx, def, { ...EMPTY_LAYOUT }, 'reset', reason, how);
        return { kind: 'restored', overwrote };
      }
      let raw: unknown;
      try {
        raw = JSON.parse(row.before_json) as unknown;
      } catch {
        raw = null;
      }
      const res = canonicalLayout(def, raw, 'verb');
      if ('problem' in res) return notRestored(row, 'refused', { code: res.problem.code, detail: { ...res.problem } });
      writeFormLayout(ctx, def, res.layout, 'set', reason, how);
      return { kind: 'restored', overwrote };
    }
    const f = field as { kind: string; key: string };
    const capable = ctx.capabilities.assert('manage_custom_fields');
    if (!capable.ok) return refusal(row, capable as Err);
    const current: FieldState | null = live.json === null ? null : (JSON.parse(live.json) as FieldState);
    if (row.before_json === null) {
      const res = restoreFieldFlags(ctx, f.kind, f.key, { archived: true, draft: current?.draft ?? false });
      if (!res.ok) return refusal(row, res as Err);
      return { kind: 'restored', overwrote };
    }
    const before = JSON.parse(row.before_json) as FieldState;
    // Releasing a draft field is a person's act (G00 P8): an agent does not make one live by a revert.
    if (governed && !before.draft && current?.draft === true) return notRestored(row, 'person_only');
    const specOf = (s: FieldState | null): string =>
      s === null ? '' : JSON.stringify([s.labelI18n, s.type, s.options, s.required, s.defaultValue, s.sort]);
    if (specOf(current) !== specOf(before)) {
      const res = defineField(ctx, {
        entityKind: f.kind,
        key: f.key,
        labelI18n: textNames(before.labelI18n),
        type: before.type,
        ...(before.options !== null ? { options: before.options } : {}),
        required: before.required,
        ...(before.defaultValue !== null && before.defaultValue !== undefined ? { defaultValue: before.defaultValue } : {}),
        sort: before.sort,
      });
      if (!res.ok) return refusal(row, res as Err);
    }
    const flags = restoreFieldFlags(ctx, f.kind, f.key, { archived: before.archived, draft: before.draft });
    if (!flags.ok) return refusal(row, flags as Err);
    return { kind: 'restored', overwrote };
  } finally {
    setOverwrote(null);
  }
}

/**
 * `config_revert`: take one change set back (US-G24.4). `overwrite` (a person only) names rows, by their `cfc_` id,
 * to restore although their object moved since. Needs `manage_settings`; every row also needs its own right.
 */
type ParsedRevert = { changeSet: string; overwrite: string[]; reason: string | null; idempotencyKey: string };

function parseRevertInput(input: ConfigRevertInput): ParsedRevert | Err {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.changeSet !== 'string' || input.changeSet.length === 0) return err('invalid_input', { field: 'changeSet' });
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
  let overwrite: string[] = [];
  if (input.overwrite !== undefined && input.overwrite !== null) {
    if (!Array.isArray(input.overwrite) || !input.overwrite.every((v) => typeof v === 'string' && v.length > 0)) {
      return err('invalid_input', { field: 'overwrite', reason: 'a list of config_change row ids (cfc_...)' });
    }
    overwrite = input.overwrite as string[];
  }
  return { changeSet: input.changeSet, overwrite, reason: typeof input.reason === 'string' ? input.reason : null, idempotencyKey: input.idempotencyKey };
}

/**
 * K1C-1: `overwrite` is a person's own act, refused `human_only` for a governed seat AND for the replay of a stored
 * Vorschlag (a person's one click on an agent's draft runs as the person, so the seat test alone would let the
 * agent's overwrite through). Fail closed twice: the pre-draft screen refuses it before anything is drafted, and the
 * engine refuses it again at the approval of a Vorschlag stored before this rule existed.
 */
function overwriteRefusal(ctx: WorkspaceContext, overwrite: readonly string[]): Err | null {
  if (overwrite.length === 0) return null;
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const vorschlag = approvingVorschlag(ctx);
  if (!governed && vorschlag === null) return null;
  return err('human_only', {
    field: 'overwrite',
    reason: 'person_only',
    ...(vorschlag !== null ? { vorschlag } : {}),
    message: 'only a person overwrites a change made since, in their own act; an agent names the conflict and never drafts an overwrite',
  }) as Err;
}

/**
 * The pre-draft screen of `config_revert` (D158, `withPrevalidate`): what refuses here is never drafted as a
 * Vorschlag. An agent's `overwrite` (K1C-1) and a change set this workspace does not hold (K1C-7: a Vorschlag
 * that could only fail is never queued, D202) are refused at once.
 */
export function screenConfigRevert(ctx: WorkspaceContext, input: ConfigRevertInput): Err | null {
  const parsed = parseRevertInput(input);
  if ('error' in parsed) return parsed;
  const refused = overwriteRefusal(ctx, parsed.overwrite);
  if (refused !== null) return refused;
  const rows = changeSetRows(ctx, parsed.changeSet);
  if (rows.length === 0) return err('unknown_change_set', { changeSet: parsed.changeSet }) as Err;
  // K1C-7: a set none of whose rows a drafted revert could ever restore answers now what its approval would answer,
  // row by row from the engine's own `rowStanding` (K1R2-1: an already restored row is named so, never refused;
  // K1R2-4: a row whose live value moved outside the ledger is refused as the engine refuses it). A set every row of
  // which is already restored is drafted: its approval answers ok with nothing written, as the engine does.
  const standings = [...rows].reverse().map((row) => ({ row, s: draftStanding(ctx, row) }));
  if (standings.every(({ s }) => s !== null)) {
    const notRestoredRows = standings.flatMap(({ s }) => (s !== null && s !== 'already' ? [s] : []));
    const alreadyRestored = standings.filter(({ s }) => s === 'already').map(({ row }) => ({ rowId: row.id, object: row.object }));
    if (notRestoredRows.length > 0) return err('revert_partial', { changeSet: parsed.changeSet, notRestored: notRestoredRows, alreadyRestored }) as Err;
  }
  return null;
}

/**
 * `config_revert`: take one change set back (US-G24.4). `overwrite` (a person only, in their own act) names rows,
 * by their `cfc_` id, to restore although their object moved since. Needs `manage_settings`; every row also needs
 * its own right.
 */
export function configRevert(ctx: WorkspaceContext, input: ConfigRevertInput): Result<ConfigRevertOk> {
  const parsed = parseRevertInput(input);
  if ('error' in parsed) return parsed;
  const overwrite = parsed.overwrite;
  // An agent's revert never overwrites a later change (K3b-4): refused here for a governed seat and for the
  // approval of a Vorschlag (K1C-1); the pre-draft screen refuses it before a Vorschlag is drafted at all.
  const refused = overwriteRefusal(ctx, overwrite);
  if (refused !== null) return refused;
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  const key = parsed.idempotencyKey;
  const replayed = ctx.store.recallIdempotent<Result<ConfigRevertOk>>(ctx.workspaceId, key, 'config_revert');
  if (replayed !== undefined) return replayed;
  const changeSet = parsed.changeSet;
  const rows = changeSetRows(ctx, changeSet);
  if (rows.length === 0) return err('unknown_change_set', { changeSet });
  const ids = new Set(rows.map((r) => r.id));
  const foreign = overwrite.filter((id) => !ids.has(id));
  if (foreign.length > 0) return err('invalid_input', { field: 'overwrite', reason: 'not a row of this change set', rows: foreign });
  const reason = `revert ${changeSet}${parsed.reason !== null && parsed.reason.trim() !== '' ? `: ${parsed.reason.trim()}` : ''}`;
  const overwriteSet = new Set(overwrite);
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'config_revert', () => {
      const restored: ConfigRevertOk['restored'] = [];
      const alreadyRestored: ConfigRevertOk['alreadyRestored'] = [];
      const notRestoredRows: NotRestored[] = [];
      const { changeSet: written } = withConfigChangeSet(ctx, { source: 'revert', sourceRef: changeSet, reason }, (scope) => {
        for (const row of [...rows].reverse()) {
          // Each row in its own savepoint: a row the area refuses after a partial write (a field whose definition
          // was restored but whose flag cannot be) leaves nothing behind.
          let outcome: Outcome;
          try {
            outcome = ctx.store.tx(() => {
              const o = revertRow(ctx, row, overwriteSet, reason, scope);
              if (o.kind === 'not') throw new RowRefused(o);
              return o;
            });
          } catch (e) {
            if (!(e instanceof RowRefused)) throw e;
            outcome = e.outcome;
          }
          if (outcome.kind === 'restored') restored.push({ rowId: row.id, object: row.object, overwrote: outcome.overwrote });
          else if (outcome.kind === 'already') alreadyRestored.push({ rowId: row.id, object: row.object });
          else notRestoredRows.push(outcome.entry);
        }
      });
      // Nothing restorable: refuse, and roll back (nothing was written, but say so by construction).
      if (restored.length === 0 && notRestoredRows.length > 0) {
        throw new Refused(err('revert_partial', { changeSet, notRestored: notRestoredRows, alreadyRestored }) as Err);
      }
      return ok<ConfigRevertOk>({
        reverted: changeSet,
        outcome: notRestoredRows.length > 0 ? 'revert_partial' : 'reverted',
        changeSet: restored.length > 0 ? written : null,
        restored,
        alreadyRestored,
        notRestored: notRestoredRows,
      });
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}
