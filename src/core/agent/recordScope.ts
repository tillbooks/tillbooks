/**
 * A24 US-A24.15 (security audit 12.2026, finding drafts-payroll; rebuilt after three critic FAILs): THE AGENT'S
 * RECORDS SHOW A PERSONNEL FIELD ONLY TO WHOEVER HOLDS ITS RIGHT.
 *
 * The payroll and personnel reads refuse a person's pay, the salary IBAN (`hr.payroll`) and the AHV number
 * (`hr.sensitive`) to a member without those rights, yet the same values came back on side paths under `read_books`:
 * a Vorschlag's payload, a traced call's arguments, the search index, and the free texts beside them. Three forward
 * fixes patched one path each; this is the boundary rebuilt, in three parts:
 *
 * 1. WHAT A RECORD NEEDS is decided once, by the one decider (`personnelNeeds.ts`), when the record is WRITTEN, and
 *    stored with it (`agent_action.needs_json`, `agent_call.needs_json`). `needsAtWrite` is the only reader of moving
 *    state: the two payroll settings as they stand, and the tool of the automation rule an update names.
 * 2. WHAT A READER SEES is one comparison of the reader's rights with those stored needs (`recordReader`). A read also
 *    asks the decider what the record would need as the settings stand NOW and holds both answers, so a later change
 *    only ever TIGHTENS an old record. A row written before the column existed has no stored needs: it is judged by
 *    everything the two settings have EVER been (the settings change history) and with no stored inner verb, so it
 *    fails closed.
 * 3. THE WHOLE RECORD goes through that one comparison: the arguments, the labels, the figures and every free text
 *    (the agent's reason, the decider's reason, the owner's quoted word). When anything of a record is withheld, all
 *    its free texts are withheld with it. Every reader of an agent record calls this file: `list_drafted_actions`,
 *    `get_agent_session`, the search index, the audit log's owner words; the attention hub reads the already scoped
 *    list, and no notification carries a record.
 *
 * Setting `access.agent_record_scope`: `by_right` (default) as above; `book_readers` shows every `read_books` holder
 * the whole record. It opens every personnel right, so choosing it needs every one of them (`PERSONNEL_RIGHTS`) and,
 * as for every access key, only an owner loosens it (`access/accessRank.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import type { Capability } from '../access/capabilities.js';
import { getSetting } from '../settings/settings.js';
import { payrollGlDetail } from '../payroll/glDetail.js';
import type { DraftHistoryEntry } from './draftHistory.js';
import { draftHistoryOf } from './draftHistory.js';
import { PERSONNEL_RIGHTS, UNREADABLE_NEEDS, judgeArgs, parseNeeds, personnelNeeds, tightenNeeds } from './personnelNeeds.js';
import type { JudgedArgs, PersonnelNeeds, PersonnelState } from './personnelNeeds.js';

export { NESTED_ARG_VERBS, PERSONNEL_RIGHTS } from './personnelNeeds.js';

/** The setting that decides who reads the arguments of the agent's records. */
export const AGENT_RECORD_SCOPE_SETTING = 'access.agent_record_scope';

const HR_MANAGE = 'hr.manage' as Capability;
const HR_SENSITIVE = 'hr.sensitive' as Capability;

/** Reads the settings once, and only when a rule asks for them. */
function lazyState(read: () => PersonnelState): PersonnelState {
  let state: PersonnelState | undefined;
  const get = (): PersonnelState => (state ??= read());
  return {
    get summary() {
      return get().summary;
    },
    get wageFileRights() {
      return get().wageFileRights;
    },
  };
}

const wageFileGate = (ctx: WorkspaceContext): Capability => (getSetting<string>(ctx, 'payroll.wage_file_gate') === 'hr.sensitive' ? HR_SENSITIVE : HR_MANAGE);

/** The two payroll settings as they stand. */
export function personnelStateNow(ctx: WorkspaceContext): PersonnelState {
  return lazyState(() => ({ summary: payrollGlDetail(ctx) === 'summary', wageFileRights: [wageFileGate(ctx)] }));
}

/** Was `key` ever `value` in this book (the settings change history)? */
function everWas(ctx: WorkspaceContext, key: string, value: string): boolean {
  const json = JSON.stringify(value);
  const row = ctx.store.db
    .prepare('SELECT 1 AS hit FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND (new_value_json = ? OR old_value_json = ?) LIMIT 1')
    .get(ctx.workspaceId, key, json, json) as { hit?: number } | undefined;
  return row?.hit === 1;
}

/**
 * The strictest the two payroll settings have EVER been in this book: what a record with no stored needs is judged
 * by, because nobody knows how they stood when it was written (critic r2 F3: a month posted under summary stays a
 * summary for good). Also G01's state: a rule and a run store no needs of their own (`automation/disclosure.ts`).
 */
export function personnelStateEver(ctx: WorkspaceContext): PersonnelState {
  return lazyState(() => {
    const gate = wageFileGate(ctx);
    const rights = new Set<Capability>([gate]);
    if (everWas(ctx, 'payroll.wage_file_gate', 'hr.sensitive')) rights.add(HR_SENSITIVE);
    if (gate === HR_SENSITIVE && everWas(ctx, 'payroll.wage_file_gate', 'hr.manage')) rights.add(HR_MANAGE);
    return { summary: payrollGlDetail(ctx) === 'summary' || everWas(ctx, 'payroll.gl_detail', 'summary'), wageFileRights: [...rights] };
  });
}

/** The tool of the automation rule a record names, as it stands (asked only when a record is written or its act runs). */
function ruleToolNow(ctx: WorkspaceContext, args: Record<string, unknown>): string | undefined {
  const ruleId = args['ruleId'];
  if (typeof ruleId !== 'string') return undefined;
  const row = ctx.store.db.prepare('SELECT action_tool FROM automation_rule WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ruleId) as { action_tool?: unknown } | undefined;
  return typeof row?.action_tool === 'string' ? row.action_tool : undefined;
}

/**
 * THE WRITE SIDE: what a record of `verb` with `args` needs, as things stand at this moment. Called once when the
 * record is written (and once more when its act runs, `tightenStoredNeeds`). Never throws: a record that cannot be
 * judged needs every personnel right.
 */
export function needsAtWrite(ctx: WorkspaceContext, verb: string, args: unknown): PersonnelNeeds {
  try {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return UNREADABLE_NEEDS;
    return personnelNeeds(verb, args as Record<string, unknown>, personnelStateNow(ctx), { innerVerb: (_path, _source, carrier) => ruleToolNow(ctx, carrier) });
  } catch {
    return UNREADABLE_NEEDS;
  }
}

/** `needsAtWrite` as the stored column's text. `argsJson` is the record's arguments as stored. */
export function needsJsonAtWrite(ctx: WorkspaceContext, verb: string, argsJson: string): string {
  let args: unknown;
  try {
    args = JSON.parse(argsJson) as unknown;
  } catch {
    args = undefined;
  }
  return JSON.stringify(needsAtWrite(ctx, verb, args));
}

/** The needs a row without stored needs is judged by: everything the settings ever were, no inner verb. */
function legacyNeeds(ctx: WorkspaceContext, verb: string, args: Record<string, unknown>): PersonnelNeeds {
  try {
    return personnelNeeds(verb, args, personnelStateEver(ctx));
  } catch {
    return UNREADABLE_NEEDS;
  }
}

function parsedObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * A Vorschlag's act runs (its approval): the settings, or the rule an update names, may have moved since it was
 * drafted (drafted under per_person, posted under summary), so the needs of the row and of its drafting call(s) are
 * tightened by what the act needs NOW. A need is only ever added: the inner verb stored at the draft stays, and a rule
 * that moved to another tool adds that tool's needs beside it. Called inside the approval's own transaction.
 */
export function tightenStoredNeeds(ctx: WorkspaceContext, actionId: string): void {
  const db = ctx.store.db;
  const tighten = (verb: string, argsJson: string, stored: string | null): string => {
    const args = parsedObject(argsJson);
    if (args === null) return JSON.stringify(UNREADABLE_NEEDS);
    const before = stored === null ? legacyNeeds(ctx, verb, args) : (parseNeeds(stored) ?? UNREADABLE_NEEDS);
    return JSON.stringify(tightenNeeds(before, needsAtWrite(ctx, verb, args)));
  };
  const action = db.prepare('SELECT action_tool, payload_json, needs_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, actionId) as
    | { action_tool: string; payload_json: string; needs_json: string | null }
    | undefined;
  if (action !== undefined) {
    db.prepare('UPDATE agent_action SET needs_json = ? WHERE workspace_id = ? AND id = ?').run(tighten(action.action_tool, action.payload_json, action.needs_json), ctx.workspaceId, actionId);
  }
  const calls = db.prepare('SELECT id, verb, args_json, needs_json FROM agent_call WHERE workspace_id = ? AND agent_action_id = ?').all(ctx.workspaceId, actionId) as {
    id: string;
    verb: string;
    args_json: string;
    needs_json: string | null;
  }[];
  const update = db.prepare('UPDATE agent_call SET needs_json = ? WHERE workspace_id = ? AND id = ?');
  for (const c of calls) update.run(tighten(c.verb, c.args_json, c.needs_json), ctx.workspaceId, c.id);
}

/** One record as one reader may read it. */
export interface ScopedRecord extends JudgedArgs {
  /** The right that withholds the record's free texts (anything of the record is withheld), or null. */
  readonly textsWithheldBy: Capability | null;
}

/** THE READ SIDE: one reader's rights, compared with the stored needs of each record it is shown. */
export interface RecordReader {
  /** The arguments of a record of `verb` as this reader may read them. `needsJson`: the row's stored needs. */
  scope(verb: string, args: Record<string, unknown>, needsJson: string | null | undefined): ScopedRecord;
  /** The right that withholds anything of the Vorschlag `actionId` from this reader, or null (also: no such row). */
  actionWithheldBy(actionId: string): Capability | null;
}

const shown = (args: Record<string, unknown>): ScopedRecord => ({ args, withheldBy: null, withheld: [], textsWithheldBy: null });
const OPEN_READER: RecordReader = { scope: (_verb, args) => shown(args), actionWithheldBy: () => null };

/**
 * The reader of `ctx`'s caller. One per answer: it reads the scope setting and each right once. Never throws; a
 * record it cannot judge is withheld from a reader who lacks any personnel right.
 */
export function recordReader(ctx: WorkspaceContext, options: { readonly scopeKey?: boolean } = {}): RecordReader {
  // `scopeKey: false` (G01, `automation/disclosure.ts`): `book_readers` opens the agent's own records, nothing else.
  if (options.scopeKey !== false && getSetting<string>(ctx, AGENT_RECORD_SCOPE_SETTING) === 'book_readers') return OPEN_READER;
  const held = new Map<string, boolean>();
  const holds = (capability: Capability): boolean => {
    if (!held.has(capability)) held.set(capability, ctx.capabilities.assert(capability).ok);
    return held.get(capability) as boolean;
  };
  // A reader who holds every personnel right is withheld nothing, so no row needs judging (one person, an owner).
  if (PERSONNEL_RIGHTS.every(holds)) return OPEN_READER;
  const now = personnelStateNow(ctx);
  const actions = new Map<string, Capability | null>();
  const actionRow = ctx.store.db.prepare('SELECT action_tool, payload_json, needs_json FROM agent_action WHERE workspace_id = ? AND id = ?');
  const reader: RecordReader = {
    scope(verb, args, needsJson) {
      let needs: PersonnelNeeds;
      try {
        if (needsJson === null || needsJson === undefined) needs = legacyNeeds(ctx, verb, args);
        else {
          const stored = parseNeeds(needsJson);
          needs = stored === null ? UNREADABLE_NEEDS : tightenNeeds(stored, personnelNeeds(verb, args, now, { innerVerb: (path) => stored.inner?.[path] }));
        }
      } catch {
        needs = UNREADABLE_NEEDS;
      }
      const judged = judgeArgs(args, needs, holds, (id) => reader.actionWithheldBy(id));
      return { ...judged, textsWithheldBy: judged.withheldBy ?? judged.withheld[0]?.capability ?? null };
    },
    actionWithheldBy(actionId) {
      const known = actions.get(actionId);
      if (known !== undefined) return known;
      // A record that names itself (through a chain of decisions) is not withheld by itself.
      actions.set(actionId, null);
      const row = actionRow.get(ctx.workspaceId, actionId) as { action_tool: string; payload_json: string; needs_json: string | null } | undefined;
      let by: Capability | null = null;
      if (row !== undefined) {
        const payload = parsedObject(row.payload_json);
        by = payload === null ? (PERSONNEL_RIGHTS.find((c) => !holds(c)) ?? null) : reader.scope(row.action_tool, payload, row.needs_json).textsWithheldBy;
      }
      actions.set(actionId, by);
      return by;
    },
  };
  return reader;
}

/** A history entry as a reader gets it: a withheld sentence reads empty, and the entry names the right. */
export type ScopedHistoryEntry = DraftHistoryEntry & { withheld?: Capability };

const hasText = (entry: DraftHistoryEntry): boolean => typeof (entry as Record<string, unknown>)['quote'] === 'string' || typeof (entry as Record<string, unknown>)['reason'] === 'string';

/** The free texts of a Vorschlag's history (`quote`, `reason`) withheld by `by`; the facts (who, when, which) stay. */
export function scopeHistory(history: readonly DraftHistoryEntry[], by: Capability | null): ScopedHistoryEntry[] {
  if (by === null) return [...history];
  return history.map((entry) => {
    if (!hasText(entry)) return entry;
    const e = entry as Record<string, unknown>;
    return { ...entry, ...(typeof e['quote'] === 'string' ? { quote: '' } : {}), ...(typeof e['reason'] === 'string' ? { reason: '' } : {}), withheld: by } as ScopedHistoryEntry;
  });
}

/** Everything of a stored Vorschlag that a reader may be shown. */
export interface DraftRecordInput {
  readonly verb: string;
  readonly payload: Record<string, unknown>;
  readonly needsJson: string | null | undefined;
  readonly figures: unknown;
  readonly rejectReason: string | null;
  readonly historyJson: string | null;
  /** The names behind the ids of a payload (asked with the SCOPED payload, so a withheld id resolves to nothing). */
  readonly labelsOf: (payload: Record<string, unknown>) => Record<string, string>;
}

export interface ScopedDraftRecord<F> {
  readonly payload: Record<string, unknown>;
  /** Present when anything is withheld: the withheld fields and free texts, and the (first) right they need. */
  readonly withheld?: { readonly fields: readonly string[]; readonly capability: Capability };
  readonly payloadLabels: Record<string, string>;
  readonly agentReason: string | null;
  readonly figures: F | null;
  readonly rejectReason: string | null;
  readonly history: ScopedHistoryEntry[];
}

/**
 * THE ROW-LEVEL WRAPPER: a whole Vorschlag as `reader` gets it. A payload withheld whole takes its labels and figures
 * with it; a record withheld in any part takes every free text with it (the agent's reason, the decider's reason, the
 * history's quotes).
 */
export function scopeDraftRecord<F>(reader: RecordReader, row: DraftRecordInput & { readonly figures: F | null }): ScopedDraftRecord<F> {
  const scoped = reader.scope(row.verb, row.payload, row.needsJson);
  const whole = scoped.withheldBy !== null;
  const by = scoped.textsWithheldBy;
  const history = draftHistoryOf(row.historyJson);
  const fields = scoped.withheld.map((w) => w.path);
  if (by !== null) {
    if (row.rejectReason !== null) fields.push('rejectReason');
    if (history.some(hasText)) fields.push('history');
  }
  const reason = scoped.args['agentReason'];
  return {
    payload: scoped.args,
    ...(by !== null ? { withheld: { fields, capability: by } } : {}),
    payloadLabels: whole ? {} : row.labelsOf(scoped.args),
    // N01 US-N01.8: the agent's own sentence on why it proposes this; null when it gave none or it is withheld.
    agentReason: by === null && typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null,
    figures: whole ? null : row.figures,
    rejectReason: by === null ? row.rejectReason : null,
    history: scopeHistory(history, by),
  };
}

/** A traced call as stored. */
export interface CallRecordInput {
  readonly verb: string;
  readonly argsJson: string;
  readonly needsJson: string | null | undefined;
  /** The Vorschlag this call drafted, or null. */
  readonly actionId: string | null;
}

export interface ScopedCallRecord {
  readonly args: Record<string, unknown>;
  readonly withheld?: { readonly fields: readonly string[]; readonly capability: Capability };
  /** The right that withholds the free texts beside the call (the decider's reason, the owner's word), or null. */
  readonly textsWithheldBy: Capability | null;
}

/**
 * THE ROW-LEVEL WRAPPER of the trace. The texts beside a drafting call (the decision's reason, the owner's word)
 * belong to the Vorschlag too, so they are withheld when either record withholds anything.
 */
export function scopeCallRecord(reader: RecordReader, row: CallRecordInput): ScopedCallRecord {
  const args = parsedObject(row.argsJson);
  // Arguments that do not read are shown as none, and judged as a record nobody can judge.
  const scoped = args === null ? reader.scope('', {}, '') : reader.scope(row.verb, args, row.needsJson);
  const by = scoped.textsWithheldBy ?? (row.actionId !== null ? reader.actionWithheldBy(row.actionId) : null);
  const first = scoped.withheldBy ?? scoped.withheld[0]?.capability;
  return {
    args: scoped.args,
    ...(first !== undefined ? { withheld: { fields: scoped.withheld.map((w) => w.path), capability: first } } : {}),
    textsWithheldBy: by,
  };
}
