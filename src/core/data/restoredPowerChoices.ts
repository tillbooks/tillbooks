/**
 * G04 item 18, option C (the owner's pick of 24.12.2026): A PERSON SAYS RIGHT BY RIGHT WHAT THE AGENT MAY DO AGAIN, may change its value while
 * doing so, and may add a right the backup did not have.
 *
 * BEFORE THE RESTORE the choices name the rights of the BACKUP (`restore_backup {agentPowerChoices}`). Everything that can be checked
 * there is (`checkPowerChoices`), and one fault refuses the call with nothing written. They never go into the restore's transaction: that one
 * lands every right off, as always, and a right that is refused afterwards cannot undo a restored company. The restore only
 * translates them into the ids of the new company (`choicesInCopy`) and remembers them in its own answer.
 *
 * AFTER IT (`applyPowerChoices`, for the restore and for `apply_restored_agent_powers`) one choice is one call of the kind's OWN verb, through the
 * dispatch a direct call takes: its right, its refusals, its audit row, its transaction. This file decides nothing about a right;
 * it only knows which verb is asked. So one refusal keeps nothing else back, and no choice gets past what its page would refuse.
 *
 * ONCE. A choice that went through is remembered under the call's key and the right; the same call again answers it and touches nothing,
 * even when somebody has switched the right off since. A refused one is not remembered: it may go through later under the same key.
 */
import type Database from 'better-sqlite3';

import { holdingAfterCommit } from '../agent/afterCommit.js';
import { DIAL_CAPABILITIES } from '../agent/dial.js';
import { isTypedCeiling } from '../banking/autobook.js';
import type { WorkspaceContext } from '../context.js';
import { scheduleShapeRefusal } from '../ledger/vorlageSchedule.js';
import { requireString } from '../ledger/inputGuards.js';
import { err, ok, type Err, type Result } from '../result.js';
import { agentPowerClass, givesAgentMore } from '../settings/agentPowerSettings.js';
import { settingDef, valueFitsSchema, type SettingValue } from '../settings/registry.js';
import { getSetting } from '../settings/settings.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { AGENT_POWER_KINDS, holds, openPowerCount, openRowsOf, personOnly, powersInBackup, scheduleAgain, switchOnCall, toldRef, type AgentPowerKind, type OpenRow } from './restoredPowers.js';
import { noteRefusal, settleOpenRow } from './restoredPowerSettled.js';

/** Runs a verb through the shared dispatch, as the caller. */
export type PowerCall = (verb: string, input: Record<string, unknown>) => Result;

/** One right a person wants on, in the words of this company. */
export interface Wanted {
  readonly index: number;
  readonly kind: AgentPowerKind;
  readonly ref: string;
  readonly value?: unknown;
  /** The id of its row in the list, so it is that row or nothing: a right left off and opened again since has another, and an older word does not reach it. */
  readonly rowId?: string;
  /** Before a restore: the backup's list has it. */
  readonly listed?: true;
}

/** A choice of a restore, once its rows have their new ids. */
export interface ChoiceInCopy extends Wanted {
  readonly refInBackup: string;
  /** The restore listed it, so it is that open row or nothing: once a person has decided about the row, an older word does not come back. */
  readonly listed?: true;
  /** How the right stood when the restore ended (`standsAs`): a listed Serie saved with its switch off stays open in the list, yet somebody has said it. */
  readonly stoodAs: string;
}

/** What a restore remembers of its choices: as they were given (a repeated call must say the same), and as they apply here. */
export interface RememberedChoices {
  readonly given: string;
  readonly on: readonly ChoiceInCopy[];
}

/** Why one entry cannot be taken, before anything is asked of a verb. */
type Problem = { readonly reason: string } & Readonly<Record<string, unknown>>;

const VERB = 'apply_restored_agent_powers';

const isPlain = (v: unknown): v is Record<string, unknown> => Object.prototype.toString.call(v) === '[object Object]';

/**
 * The rows of `kind` a person could let the agent have, besides those a restore listed. The settings and the dial are no rows. Each condition
 * stands with the column it reads and with what holds where an older backup has no such column.
 */
const ADDABLE_ROW: Readonly<Record<Exclude<AgentPowerKind, 'setting' | 'dial'>, { readonly table: string; readonly where: readonly (readonly [column: string, sql: string, without: boolean])[] }>> = {
  autobook: { table: 'bank_standard', where: [['superseded_at', 'superseded_at IS NULL', true], ['scope', "scope = 'bank'", true]] },
  schedule: { table: 'bank_standard', where: [['superseded_at', 'superseded_at IS NULL', true], ['scope', "scope = 'manual'", false]] },
  series: { table: 'recurring_schedule', where: [['status', "status <> 'ended'", true]] },
  grounding: { table: 'contact', where: [['merged_into_id', 'merged_into_id IS NULL', true]] },
  automation: { table: 'automation_rule', where: [['archived', 'archived = 0', true]] },
};

function known(db: Database.Database, workspaceId: string, kind: AgentPowerKind, ref: string): boolean {
  if (kind === 'setting') return settingDef(ref) !== undefined && agentPowerClass(ref).is === 'widens';
  if (kind === 'dial') return DIAL_CAPABILITIES.includes(ref);
  const { table, where } = ADDABLE_ROW[kind];
  if (!holds(db, table, 'id', 'workspace_id')) return false;
  const read = where.filter(([column]) => holds(db, table, column));
  if (where.some((w) => !w[2] && !read.includes(w))) return false;
  return db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND id = ?${read.map(([, sql]) => ` AND ${sql}`).join('')}`).get(workspaceId, ref) !== undefined;
}

/**
 * One right, one name. A Dauerbuchung is called by its own id where a list has it and by its Vorlage where it is added: both mean the
 * series, the first version of the Vorlage. Every other right is its ref.
 */
export function nameOf(db: Database.Database, workspaceId: string, kind: AgentPowerKind, ref: string): string {
  if (kind !== 'schedule') return JSON.stringify([kind, ref]);
  const own = holds(db, 'vorlage_schedule', 'series_id') ? (db.prepare('SELECT series_id FROM vorlage_schedule WHERE workspace_id = ? AND id = ?').pluck().get(workspaceId, ref) as string | undefined) : undefined;
  const first = holds(db, 'bank_standard', 'replaces_id')
    ? (db
        .prepare(
          `WITH RECURSIVE v(id, before) AS (SELECT id, replaces_id FROM bank_standard WHERE workspace_id = ? AND id = ?
             UNION SELECT s.id, s.replaces_id FROM bank_standard s JOIN v ON s.id = v.before WHERE s.workspace_id = ?) SELECT id FROM v WHERE before IS NULL`,
        )
        .pluck()
        .get(workspaceId, own ?? ref, workspaceId) as string | undefined)
    : undefined;
  return JSON.stringify([kind, first ?? own ?? ref]);
}

/** How a right stands: it differs once somebody has said something about it since. */
function standsAs(db: Database.Database, workspaceId: string, kind: AgentPowerKind, ref: string): string {
  if (kind === 'autobook') return JSON.stringify(db.prepare('SELECT id, amount_ceiling_minor, suspended_at, revoked_at FROM rule_autobook_grant WHERE workspace_id = ? AND standard_id = ? ORDER BY rowid').all(workspaceId, ref));
  if (kind === 'schedule') {
    const series = (JSON.parse(nameOf(db, workspaceId, kind, ref)) as string[])[1];
    return JSON.stringify(db.prepare('SELECT id, status FROM vorlage_schedule WHERE workspace_id = ? AND series_id = ? ORDER BY rowid').all(workspaceId, series));
  }
  if (kind === 'automation') {
    // Switching a rule stands in the configuration ledger, and one switched to what it is already only in its own time.
    const at = db.prepare('SELECT updated_at FROM automation_rule WHERE workspace_id = ? AND id = ?').pluck().get(workspaceId, ref);
    return JSON.stringify([at ?? null, db.prepare('SELECT COUNT(*) FROM config_change WHERE workspace_id = ? AND object = ?').pluck().get(workspaceId, `automations.${ref}`)]);
  }
  return String(db.prepare('SELECT COUNT(*) FROM audit_log WHERE workspace_id = ? AND entity_id = ?').pluck().get(workspaceId, ref));
}

/** Which part of a Dauerbuchung an entry may change. The Vorlage and that it posts are what the right is. */
const RHYTHM = ['every', 'anchorDay', 'start', 'end', 'asks'];

/** The schedule an entry asks for: the listed one as it was, or one on a Vorlage, with what the entry changes. */
const scheduleInput = (db: Database.Database, workspaceId: string, ref: string, listed: boolean, value: unknown): Record<string, unknown> => ({
  ...(listed ? scheduleAgain(db, workspaceId, ref) : { vorlageId: ref, mode: 'post' }),
  ...(isPlain(value) ? value : {}),
});

/** Does `value` fit the right? `listed`: the restore listed it, so it has a value of its own already. */
function valueProblem(db: Database.Database, workspaceId: string, kind: AgentPowerKind, ref: string, value: unknown, listed: boolean): Problem | undefined {
  switch (kind) {
    case 'setting': {
      const schema = settingDef(ref)!.schema;
      if (value === undefined) return listed ? undefined : { reason: 'value_required', schema };
      return valueFitsSchema(schema, value) ? undefined : { reason: 'value_outside_schema', schema };
    }
    case 'autobook':
      return value === undefined || isTypedCeiling(value) ? undefined : { reason: 'ceiling_not_a_positive_whole_amount' };
    case 'schedule': {
      if (value === undefined && !listed) return { reason: 'value_required', fields: ['every', 'anchorDay', 'start'] };
      if (value !== undefined && !isPlain(value)) return { reason: 'value_invalid', fields: RHYTHM };
      const stray = Object.keys(value ?? {}).find((k) => !RHYTHM.includes(k));
      if (stray !== undefined) return { reason: 'value_invalid', field: stray, fields: RHYTHM };
      const refusal = scheduleShapeRefusal({ ...scheduleInput(db, workspaceId, ref, listed, value), idempotencyKey: 'x' });
      return refusal === undefined ? undefined : { reason: 'value_invalid', field: (refusal as { field?: unknown }).field ?? null };
    }
    default:
      return value === undefined ? undefined : { reason: 'takes_no_value' };
  }
}

const FIELDS = ['kind', 'ref', 'on', 'value'];

/**
 * The choices of a restore, held against the backup itself: all of them, or one refusal that names every faulty entry. A dial family never comes
 * along (D103), so it is switched on afterwards or not at all.
 */
export function checkPowerChoices(store: SqliteStore, bundle: Database.Database, workspaceId: string, given: unknown): { readonly refusal: Err } | { readonly on: readonly Wanted[] } {
  if (!Array.isArray(given)) return { refusal: err('invalid_input', { field: 'agentPowerChoices' }) as Err };
  const listed = powersInBackup(store, bundle, workspaceId);
  const seen = new Set<string>();
  const problems: Record<string, unknown>[] = [];
  const on: Wanted[] = [];
  const judge = (entry: unknown): Problem | Wanted | null => {
    if (!isPlain(entry)) return { reason: 'not_an_entry' };
    const stray = Object.keys(entry).find((k) => !FIELDS.includes(k));
    if (stray !== undefined) return { reason: 'unknown_field', field: stray };
    const { kind, ref, on: wanted, value } = entry;
    if (!AGENT_POWER_KINDS.includes(kind as AgentPowerKind)) return { reason: 'unknown_kind', allowed: [...AGENT_POWER_KINDS] };
    if (typeof ref !== 'string' || ref.length === 0) return { reason: 'unknown_right' };
    if (typeof wanted !== 'boolean') return { reason: 'on_or_off_missing' };
    const name = nameOf(bundle, workspaceId, kind as AgentPowerKind, ref);
    if (seen.has(name)) return { reason: 'said_twice' };
    seen.add(name);
    if (kind === 'dial') return { reason: 'dial_never_comes_along' };
    const k = kind as AgentPowerKind;
    const row = listed.find((p) => p.kind === k && nameOf(bundle, workspaceId, k, p.ref) === name);
    const inList = row !== undefined;
    if (!wanted) return !inList ? { reason: 'unknown_right' } : value !== undefined ? { reason: 'value_of_a_right_left_off' } : null;
    if (!inList && !known(bundle, workspaceId, k, ref)) return { reason: 'unknown_right' };
    return valueProblem(bundle, workspaceId, k, row?.ref ?? ref, value, inList) ?? { index: -1, kind: k, ref: row?.ref ?? ref, ...(inList ? { listed: true as const } : {}), ...(value === undefined ? {} : { value }) };
  };
  for (const [index, entry] of given.entries()) {
    const r = judge(entry);
    if (r === null) continue;
    if ('reason' in r) problems.push({ index, ...(isPlain(entry) ? { kind: entry['kind'], ref: entry['ref'] } : {}), ...r });
    else on.push({ ...r, index } as Wanted);
  }
  return problems.length > 0 ? { refusal: err('agent_power_choices_invalid', { field: 'agentPowerChoices', problems }) as Err } : { on };
}

/** The choices with the ids of the new company. A right without a new id keeps the old one, which names nothing here and is refused by name. */
export function choicesInCopy(db: Database.Database, workspaceId: string, on: readonly Wanted[], newId: (table: string, id: string) => string | undefined): ChoiceInCopy[] {
  const idOf: Record<AgentPowerKind, (ref: string) => string | undefined> = {
    setting: (key) => key,
    dial: (family) => family,
    autobook: (rule) => newId('bank_standard', rule),
    schedule: (id) => newId('vorlage_schedule', id) ?? newId('bank_standard', id),
    series: (id) => newId('recurring_schedule', id),
    grounding: (id) => newId('contact', id),
    automation: (id) => newId('automation_rule', id),
  };
  const open = openRowsOf(db, workspaceId);
  return on.map((w) => {
    const ref = idOf[w.kind](w.ref) ?? w.ref;
    const row = w.listed === true ? open.find((r) => r.kind === w.kind && nameOf(db, workspaceId, r.kind, toldRef(db, workspaceId, r) ?? r.ref) === nameOf(db, workspaceId, w.kind, ref)) : undefined;
    return { ...w, ref, refInBackup: w.ref, ...(row === undefined ? {} : { rowId: row.id }), stoodAs: standsAs(db, workspaceId, w.kind, ref) };
  });
}

/**
 * After the restore committed: the remembered choices applied in the new company, and its answer with what came of each. The answer
 * of a repeated call comes from the memo and goes the same way, so a restore that broke off in between is finished by it. `ctx` is
 * the caller's in the new company.
 */
export function finishRestoreChoices(ctx: WorkspaceContext, restored: Result, given: unknown, call: PowerCall): Result {
  const { agentPowerChoices, agentPowersOff, ...answer } = restored as unknown as { agentPowerChoices?: RememberedChoices; agentPowersOff?: number } & Record<string, unknown>;
  // The restore holds no claim on its arguments, so the memo says itself that this key restored with other choices.
  if (agentPowerChoices?.given !== (given === undefined ? undefined : JSON.stringify(given))) {
    return err('idempotency_key_conflict', { field: 'agentPowerChoices', reason: 'this key has restored a company with other choices', workspaceId: ctx.workspaceId });
  }
  if (agentPowerChoices === undefined) return restored;
  const inBackup = new Map(agentPowerChoices.on.map((w) => [w.index, w.refInBackup]));
  const items = applyPowerChoices(ctx, agentPowerChoices.on, `restore:${ctx.workspaceId}`, call).map((i) => ({ ...i, refInBackup: inBackup.get(i.index) }));
  const open = openPowerCount(ctx);
  return { ...answer, ...(open === 0 ? {} : { agentPowersOff: open }), agentPowerChoices: items } as unknown as Result;
}

export type AppliedPower = { index: number; kind?: AgentPowerKind; ref?: string } & ({ ok: true; as: 'on' | 'left_off'; verb: string } | { ok: false; refusal: Result });

/** Settings first: `rules.autobook` off refuses every booking rule. Then the dial, then the rest, each in the order it was said. */
const rank = (kind: AgentPowerKind): number => (kind === 'setting' ? 0 : kind === 'dial' ? 1 : 2);

/** A refusal about who asked or about the moment says nothing about the right, and is not kept on its row. */
const PASSING = new Set(['permission_denied', 'not_a_member', 'human_only', 'idempotency_key_conflict', 'store_busy', 'restored_power_not_open', 'book_held', 'schema_newer_than_runtime', 'workspace_archived']);

/** Each choice through its own verb; the answers in the order of `wanted`. `key` names this call for good (see ONCE above). */
export function applyPowerChoices(ctx: WorkspaceContext, wanted: readonly (Wanted | ChoiceInCopy)[], key: string, call: PowerCall): AppliedPower[] {
  const done = [...wanted].sort((a, b) => rank(a.kind) - rank(b.kind) || a.index - b.index).map((w) => applyOne(ctx, w, key, call));
  return done.sort((a, b) => a.index - b.index);
}

function applyOne(ctx: WorkspaceContext, w: Wanted | ChoiceInCopy, key: string, call: PowerCall): AppliedPower {
  const { index, kind, ref } = w;
  const refused = (refusal: Result): AppliedPower => ({ index, kind, ref, ok: false, refusal });
  const db = ctx.store.db;
  const name = nameOf(db, ctx.workspaceId, kind, ref);
  const memo = JSON.stringify([VERB, key, name]);
  const value = JSON.stringify(w.value ?? null);
  type Memo = { value: string; as: 'on' | 'left_off'; verb: string };
  const before = ctx.store.recallIdempotent<Memo>(ctx.workspaceId, memo, VERB);
  if (before !== undefined) {
    if (before.value !== value) return refused(err('idempotency_key_conflict', { field: 'value', reason: 'this key has switched the right on with another value' }));
    return { index, kind, ref, ok: true, as: before.as, verb: before.verb };
  }
  const openRow = (): OpenRow | undefined => openRowsOf(db, ctx.workspaceId).find((r) => r.kind === kind && nameOf(db, ctx.workspaceId, kind, toldRef(db, ctx.workspaceId, r) ?? r.ref) === name);
  const row = openRow();
  const changedSince = (): boolean => 'stoodAs' in w && w.stoodAs !== standsAs(db, ctx.workspaceId, kind, ref);
  if ((row === undefined && w.listed === true) || (w.rowId !== undefined && row?.id !== w.rowId)) return refused(err('restored_power_not_open', { reason: 'it is switched on already, was left off, or was changed since' }));
  // A restore that broke off is finished by the same call, perhaps days later: what somebody has said since stands.
  if (changedSince()) return refused(err('restored_power_not_open', { reason: 'it was changed since the restore' }));
  // A listed Dauerbuchung may be named by its Vorlage: from here on it is the row.
  const target = kind === 'schedule' && row !== undefined ? row.ref : ref;
  const problem: Problem | undefined = row === undefined && !known(db, ctx.workspaceId, kind, ref) ? { reason: 'unknown_right' } : valueProblem(db, ctx.workspaceId, kind, target, w.value, row !== undefined);
  if (problem !== undefined) return refused(err('agent_power_choices_invalid', { problems: [{ index, kind, ref, ...problem }] }));
  const { verb, input } = callFor(ctx, { ...w, ref: target }, row);
  const as = kind === 'setting' && !givesAgentMore(ref, input['value'] as SettingValue, getSetting<SettingValue>(ctx, ref)) ? 'left_off' : 'on';
  // The verb, the settled row and the memo stand or fall together; what the verb sets off (G01) waits for the commit.
  const result = holdingAfterCommit(() =>
    ctx.store.tx(() => {
      // Somebody else at the same file may have decided between the look above and this write.
      if (openRow()?.id !== row?.id || changedSince()) return err('restored_power_not_open', { reason: 'it was changed since' });
      const r = ctx.store.innerWrite(VERB, () => call(verb, { ...input, ...(kind === 'grounding' || kind === 'automation' ? {} : { idempotencyKey: `${key}:${kind}:${ref}` }) }));
      if (!r.ok) return r;
      // Most verbs settle the row themselves; a Dauerbuchung and a setting that stood on this value already do not.
      if (row !== undefined) settleOpenRow(ctx, row.id, as, w.value);
      ctx.store.rememberIdempotent<Memo>(ctx.workspaceId, memo, VERB, () => ({ value, as, verb }));
      return r;
    }),
  );
  if (result.ok) return { index, kind, ref, ok: true, as, verb };
  const { error, reason } = result as unknown as { error: string; reason?: unknown };
  if (row !== undefined && !PASSING.has(error)) noteRefusal(ctx, row.id, { error, ...(typeof reason === 'string' ? { reason } : {}) });
  return refused(result);
}

/** The one call of a right: what the list names for it (`switchOn`), with the value a person chose. */
function callFor(ctx: WorkspaceContext, w: Wanted, row: OpenRow | undefined): { verb: string; input: Record<string, unknown> } {
  const ceiling = w.kind === 'autobook' && w.value !== undefined ? { ceilingMinor: w.value } : {};
  if (w.kind === 'autobook' && row === undefined) return { verb: 'grant_rule_autobook', input: { standardId: w.ref, ...ceiling } };
  if (w.kind === 'schedule') return { verb: 'set_vorlage_schedule', input: scheduleInput(ctx.store.db, ctx.workspaceId, w.ref, row !== undefined, w.value) };
  const { verb, input } = switchOnCall(ctx, row ?? { id: '', kind: w.kind, ref: w.ref, was_json: null, refused_json: null, reopens: null, seen_ref: null });
  return { verb, input: { ...input, ...ceiling, ...(w.kind === 'setting' && w.value !== undefined ? { value: w.value } : {}) } };
}

/**
 * `apply_restored_agent_powers`: the rights of the list a person wants on, with the value they typed, and rights that are not in it. A person's
 * only. Answered one by one like the batch verbs: an entry nobody can read is refused as itself and the others run.
 */
export function applyRestoredAgentPowers(ctx: WorkspaceContext, input: { choices?: unknown; idempotencyKey?: unknown }, call: PowerCall): Result {
  const refused = personOnly(ctx);
  if (refused !== undefined) return refused;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const given = input.choices;
  if (!Array.isArray(given) || given.length === 0) return err('invalid_input', { field: 'choices', reason: 'choices is a non-empty list' });
  const max = getSetting<number>(ctx, 'agent.batch_max_items');
  if (given.length > max) return err('batch_too_large', { field: 'choices', count: given.length, max, setting: 'agent.batch_max_items' });
  const seen = new Set<string>();
  const faulty: AppliedPower[] = [];
  const wanted: Wanted[] = [];
  for (const [index, entry] of given.entries()) {
    const w = read(ctx, entry, index);
    const name = 'refusal' in w ? '' : nameOf(ctx.store.db, ctx.workspaceId, w.kind, w.ref);
    if ('refusal' in w) faulty.push({ index, ok: false, refusal: w.refusal });
    else if (seen.has(name)) faulty.push({ index, kind: w.kind, ref: w.ref, ok: false, refusal: err('duplicate_in_batch', { field: `choices[${index}]`, kind: w.kind, ref: w.ref }) });
    else wanted.push(w);
    seen.add(name);
  }
  const items = [...faulty, ...applyPowerChoices(ctx, wanted, input.idempotencyKey as string, call)].sort((a, b) => a.index - b.index);
  const okCount = items.filter((i) => i.ok).length;
  return ok({ items, count: items.length, okCount, refusedCount: items.length - okCount, open: openPowerCount(ctx) });
}

/** One entry: a row of the list by its id (also one that is settled, so a repeated call finds what it did), or a right by its name. */
function read(ctx: WorkspaceContext, entry: unknown, index: number): Wanted | { refusal: Err } {
  const bad = (problem: Problem): { refusal: Err } => ({ refusal: err('agent_power_choices_invalid', { problems: [{ index, ...problem }] }) as Err });
  if (!isPlain(entry)) return bad({ reason: 'not_an_entry' });
  const stray = Object.keys(entry).find((k) => !['id', 'kind', 'ref', 'value'].includes(k));
  if (stray !== undefined) return bad({ reason: 'unknown_field', field: stray });
  const { id, kind, ref, value } = entry;
  const withValue = value === undefined ? {} : { value };
  if (id !== undefined) {
    if (typeof id !== 'string' || kind !== undefined || ref !== undefined) return bad({ reason: 'id_or_kind_and_ref' });
    const db = ctx.store.db;
    const row = db.prepare('SELECT id, kind, ref FROM restored_agent_power WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as Pick<OpenRow, 'id' | 'kind' | 'ref'> | undefined;
    const told = row === undefined ? undefined : toldRef(db, ctx.workspaceId, row);
    if (row === undefined || told === undefined) return { refusal: err('restored_power_not_open', { id }) as Err };
    return { index, kind: row.kind, ref: told, rowId: id, ...withValue };
  }
  if (!AGENT_POWER_KINDS.includes(kind as AgentPowerKind)) return bad({ reason: 'unknown_kind', allowed: [...AGENT_POWER_KINDS] });
  if (typeof ref !== 'string' || ref.length === 0) return bad({ reason: 'unknown_right' });
  return { index, kind: kind as AgentPowerKind, ref, ...withValue };
}
