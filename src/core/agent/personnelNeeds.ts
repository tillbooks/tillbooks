/**
 * A24 US-A24.15 (security audit 12.2026, finding drafts-payroll; rebuilt after three critic FAILs): THE ONE DECIDER OF
 * WHICH RIGHT A PERSONNEL FIELD NEEDS.
 *
 * `personnelNeeds(verb, args, state)` answers, for one call of one verb, the rights a reader needs for the whole
 * record and for each field of it. It knows no reader: the answer is a fact about the RECORD, so it is computed once,
 * when the record is written, and stored beside it (`needs_json` on `agent_action` and `agent_call`). A read then only
 * compares the reader's rights with the stored needs (`recordScope.ts`); it never asks a setting or another table what
 * the record meant.
 *
 * Everything that answers "who may see this personnel field" reads this file:
 *
 * - the agent's records (a Vorschlag, a traced call, the search index, the audit log's owner words): `recordScope.ts`;
 * - G01's disclosure gate (a rule's template, a run's resolved input): `automation/disclosure.ts`;
 * - the payroll answers (`payroll/fieldMap.ts`, `maskPayrollOutcome`): the same table, its `answer` side;
 * - the engines' own masks name their right once, in the module that owns the field (`AHV_NUMBER_RIGHT` in
 *   `hr/enums.ts`, `SENSITIVE_PROFILE_RIGHT` in `payroll/profileFields.ts`), and the table reads it from there.
 *
 * So a field cannot need one right on a card and another in a rule, a run or an answer.
 */

import type { Capability } from '../access/capabilities.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { AHV_NUMBER_RIGHT, EMPLOYEE_INPUT_KEYS } from '../hr/enums.js';
import { PROFILE_FIELDS, SENSITIVE_PROFILE_RIGHT } from '../payroll/profileFields.js';
import { isCalendarPeriod } from '../payroll/glDetail.js';

const HR_READ = 'hr.read' as Capability;
const HR_MANAGE = 'hr.manage' as Capability;
const HR_PAYROLL = 'hr.payroll' as Capability;
const HR_SENSITIVE = 'hr.sensitive' as Capability;

/**
 * Every personnel right. One list: the rights a record can need, the rights an unreadable record needs (fail closed),
 * and the rights `access.agent_record_scope = book_readers` asks of whoever chooses it (the key opens all of them, so
 * it asks all of them; critic r2 F4, r3 F1).
 */
export const PERSONNEL_RIGHTS: readonly Capability[] = Object.freeze([HR_READ, HR_MANAGE, HR_PAYROLL, HR_SENSITIVE]);
const IS_PERSONNEL: ReadonlySet<string> = new Set(PERSONNEL_RIGHTS);

/** Arguments that never carry personnel data and that a card needs to stay usable. */
export const ALWAYS_SHOWN: ReadonlySet<string> = new Set(['workspaceId', 'idempotencyKey']);

/** The agent's own sentence about its call: a free text of the record, at every nesting level. */
const AGENT_TEXT_KEY = 'agentReason';

/**
 * What the two payroll settings said when the record was written. `summary`: `payroll.gl_detail = summary` (D296: the
 * per-person lines sit behind hr.payroll). `wageFileRights`: the right(s) the provider wage file reads back under
 * (`payroll.wage_file_gate`).
 */
export interface PersonnelState {
  readonly summary: boolean;
  readonly wageFileRights: readonly Capability[];
}

/** One row of the field table: the dotted `path` (a part ending in `[]` walks every element) needs `right`. */
export interface PersonnelFieldRule {
  readonly path: string;
  readonly right: Capability;
  /** Where the field sits: the verb's arguments, its answer, or both under the same name. */
  readonly side: 'args' | 'answer' | 'both';
  /** Applies only under `payroll.gl_detail = summary`. */
  readonly when?: 'summary';
  /** The right is the wage file gate's, not `right`. */
  readonly rightBy?: 'wage_file_gate';
  /** When set, only a value it calls detail is withheld (SR-C: a period that is not a calendar period). */
  readonly detail?: (value: unknown) => boolean;
}

const rule = (side: PersonnelFieldRule['side'], right: Capability, ...paths: string[]): PersonnelFieldRule[] => paths.map((path) => ({ path, right, side }));
const underSummary = (side: PersonnelFieldRule['side'], ...paths: string[]): PersonnelFieldRule[] => paths.map((path) => ({ path, right: HR_PAYROLL, side, when: 'summary' as const }));

/**
 * THE FIELD TABLE. Per verb, the fields that need a right beyond the verb's own gate, on its arguments, its answer or
 * both. A new personnel field is one row here, and every reader above follows.
 */
export const PERSONNEL_FIELDS: Readonly<Record<string, readonly PersonnelFieldRule[]>> = Object.freeze({
  // The AHV number (AHVG Art. 50e): the right is the employee module's own.
  hr_employee_upsert: rule('args', AHV_NUMBER_RIGHT, 'employee.ahvNr', 'ahvNr'),
  // Critic r1 F2: the profile's sensitive fields (Q04, `profileFields.ts`), built from the list, never copied.
  payroll_profile_set: PROFILE_FIELDS.filter((f) => f.sensitive).map((f) => ({ path: `profile.${f.key}`, right: SENSITIVE_PROFILE_RIGHT, side: 'args' as const })),
  // The caller's free texts may name a person (D173, D204), in the call and in its answer alike; critic r1 F3: under
  // summary the per-person lines, the entry text and the reference too.
  wage_journal_post: [...rule('both', HR_PAYROLL, 'supplementaryReason', 'runKindReason'), ...underSummary('args', 'lines', 'description', 'ref')],
  wage_journal_reverse: rule('both', HR_PAYROLL, 'reason'),
  payroll_settlement_post: underSummary('args', 'description', 'period'),
  // Critic r1 F4: the provider wage file's bytes read back under its own gate.
  wage_file_upload: [{ path: 'contentBase64', right: HR_MANAGE, side: 'args', rightBy: 'wage_file_gate' }],
  // The advance names its person, the salary IBAN and the payment file (Q02).
  payroll_advance_post: rule('answer', HR_PAYROLL, 'advance.employeeName', 'advance.creditorIban', 'preview.employeeName', 'preview.creditorIban', 'xmlBase64'),
  payroll_net_pay: rule('answer', HR_PAYROLL, 'xmlBase64'),
  // An erasure says where the person is still named: that a wage record does is for payroll only.
  contacts_anonymise: rule('answer', HR_PAYROLL, 'leftInPayroll'),
  // D296 (code critic 19.12.2026 F1, F2): the text a `summary` posting kept out of the entry, read back by two reads.
  list_payroll_handoffs: rule('answer', HR_PAYROLL, 'handoffs[].reversalReason'),
  list_payroll_settlements: [
    ...rule('answer', HR_PAYROLL, 'settlements[].description'),
    // SR-C (US-A24.87): under summary a period that is not a calendar period may name a person.
    { path: 'settlements[].period', right: HR_PAYROLL, side: 'answer', when: 'summary', detail: (v: unknown) => !isCalendarPeriod(v) },
  ],
});

/** The rows of `verb` that apply on `side` under `state`, each with the rights it needs. */
export function personnelFieldRules(verb: string, side: 'args' | 'answer', state: PersonnelState): { path: string; rights: readonly Capability[]; detail?: (value: unknown) => boolean }[] {
  const out: { path: string; rights: readonly Capability[]; detail?: (value: unknown) => boolean }[] = [];
  for (const r of PERSONNEL_FIELDS[verb] ?? []) {
    if (r.side !== side && r.side !== 'both') continue;
    if (r.when === 'summary' && !state.summary) continue;
    out.push({ path: r.path, rights: r.rightBy === 'wage_file_gate' ? state.wageFileRights : [r.right], ...(r.detail !== undefined ? { detail: r.detail } : {}) });
  }
  return out;
}

/**
 * THE OBJECTS THE TABLE WALKS (critic v2-r1 F2). A field rule names a path inside an opaque argument object
 * (`employee.ahvNr`); a value in a shape the rule cannot walk used to be shown. So, per verb, the keys the verb reads
 * of each such object: an object that is not an object (a JSON string, a list) or that carries any other key
 * (`employee.ahv_nr`) is withheld WHOLE, with every right the rules inside it name. Fail closed, like the rest.
 */
const PERSONNEL_OBJECT_KEYS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = Object.freeze({
  hr_employee_upsert: { employee: EMPLOYEE_INPUT_KEYS },
  payroll_profile_set: { profile: PROFILE_FIELDS.map((f) => f.key) },
});

/** The needs on the parents of `verb`'s field rules whose value in `args` the rules cannot walk. */
function unwalkableParents(verb: string, args: Record<string, unknown>, state: PersonnelState): { path: string; rights: Capability[] }[] {
  const byParent = new Map<string, Set<Capability>>();
  for (const r of personnelFieldRules(verb, 'args', state)) {
    const parts = r.path.split('.');
    // Every ancestor of the field is an object the rule has to walk.
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('.');
      const rights = byParent.get(parent) ?? new Set<Capability>();
      for (const c of r.rights) rights.add(c);
      byParent.set(parent, rights);
    }
  }
  const out: { path: string; rights: Capability[] }[] = [];
  for (const [parent, rights] of byParent) {
    const value = at(args, parent.replace(/\[\]/g, '').split('.'));
    if (value === undefined || value === null) continue;
    const list = parent.endsWith('[]');
    const known = PERSONNEL_OBJECT_KEYS[verb]?.[parent];
    const walkable = list ? Array.isArray(value) : typeof value === 'object' && !Array.isArray(value) && (known === undefined || Object.keys(value as object).every((k) => known.includes(k)));
    if (!walkable) out.push({ path: parent.replace(/\[\]/g, ''), rights: [...rights] });
  }
  return out;
}

/**
 * Critic r1 F7: verbs whose whole card a roster reader (hr.read) may see apart from their field rules, although the
 * write itself needs hr.manage. Absences stay withheld whole: their kind can be health data (revDSG Art. 5).
 */
const ROSTER_READABLE: ReadonlySet<string> = new Set(['hr_employee_upsert']);

/**
 * Critic r2 F1/F2: the verbs whose arguments carry ANOTHER verb's arguments, with where the inner verb's name and
 * arguments sit. The inner arguments need what the named verb needs; a name that cannot be read needs every personnel
 * right (fail closed). `test/agent/record-scope-nesting-guard.test.mjs` fails when a verb whose schema names another
 * verb is missing here. `whole`: the outer record is only a dispatcher (call_tool), so the inner verdict is the
 * record's verdict; otherwise only the carried arguments are withheld. `nameFromRecord`: the record may leave the name
 * out because another row holds it (an update keeps the rule's tool); the writer resolves it ONCE, when the record is
 * written, and stores it with the needs (critic r3 F3), so no later change of that row moves the verdict.
 */
export interface NestedArgs {
  readonly name: string;
  readonly args: string;
  readonly whole: boolean;
  readonly nameFromRecord?: 'automation_rule';
}

export const NESTED_ARG_VERBS: Readonly<Record<string, NestedArgs>> = Object.freeze({
  call_tool: { name: 'name', args: 'args', whole: true },
  explain_permission: { name: 'verb', args: 'input', whole: false },
  create_automation_rule: { name: 'action.tool', args: 'action.inputTemplate', whole: false },
  update_automation_rule: { name: 'patch.action.tool', args: 'patch.action.inputTemplate', whole: false, nameFromRecord: 'automation_rule' },
});

/**
 * The verbs whose arguments carry a person's sentence ABOUT another record (critic r3 F4): the decider's reason, the
 * owner's quoted word, the edited booking text. Such a text is withheld from a reader the named record withholds
 * anything from. `ids`: where the record id(s) sit; `texts`: the argument keys that are that sentence.
 */
export const RECORD_TEXT_VERBS: Readonly<Record<string, { readonly ids: string; readonly texts: readonly string[] }>> = Object.freeze({
  // `agentReason` (critic v2-r1 F3): the agent's own sentence on a decision call is a sentence about that Vorschlag.
  approve_drafted_action: { ids: 'actionId', texts: ['ownerWord', 'text', AGENT_TEXT_KEY] },
  reject_drafted_action: { ids: 'actionId', texts: ['reason', AGENT_TEXT_KEY] },
  approve_drafted_actions: { ids: 'ids', texts: ['ownerWord', AGENT_TEXT_KEY] },
  reject_drafted_actions: { ids: 'ids', texts: ['reason', AGENT_TEXT_KEY] },
});

/**
 * One need of a record. `path`: the dotted argument path, `''` for every argument. `rights`: all of them are needed.
 * `roster`: a reader who misses only hr.manage but holds hr.read passes (ROSTER_READABLE). `text`: a free text of the
 * record, withheld as soon as anything else of the record is. `refs`: withheld when any of these Vorschläge withholds
 * anything from the reader.
 */
export interface Need {
  readonly path: string;
  readonly rights: readonly Capability[];
  readonly roster?: true;
  readonly text?: true;
  readonly refs?: readonly string[];
}

/** The stored needs of one record. `inner`: the verb resolved for a nested carrier, keyed by its arguments' path. */
export interface PersonnelNeeds {
  readonly v: 1;
  readonly needs: readonly Need[];
  readonly inner?: Readonly<Record<string, string>>;
}

/** The needs of a record nobody can judge: every argument needs every personnel right. */
export const UNREADABLE_NEEDS: PersonnelNeeds = Object.freeze({ v: 1, needs: [{ path: '', rights: PERSONNEL_RIGHTS }] });

function at(node: unknown, parts: readonly string[]): unknown {
  let cur = node;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const join = (prefix: string, path: string): string => (prefix === '' ? path : path === '' ? prefix : `${prefix}.${path}`);

export interface NeedsOptions {
  /**
   * The inner verb of a carrier that leaves the name out, by the full path of its carried arguments: the writer reads
   * the named row, a reader passes what the writer stored. Undefined: unknown, so the carried arguments need every
   * personnel right.
   */
  readonly innerVerb?: (argsPath: string, source: 'automation_rule', args: Record<string, unknown>) => string | undefined;
}

/**
 * THE DECIDER. The needs of one call of `verb` with `args` under `state`. Pure: no reader, no database. Never throws;
 * a verb without an A24 rule (a retired or unknown verb in an old row) needs every personnel right (critic r1 F6).
 */
export function personnelNeeds(verb: string, args: Record<string, unknown>, state: PersonnelState, options: NeedsOptions = {}): PersonnelNeeds {
  const needs: Need[] = [];
  const inner: Record<string, string> = {};
  collect(verb, args, state, options, '', 0, needs, inner);
  return Object.keys(inner).length > 0 ? { v: 1, needs, inner } : { v: 1, needs };
}

function collect(verb: string, args: Record<string, unknown>, state: PersonnelState, options: NeedsOptions, prefix: string, depth: number, needs: Need[], inner: Record<string, string>): void {
  if (typeof args[AGENT_TEXT_KEY] === 'string') needs.push({ path: join(prefix, AGENT_TEXT_KEY), rights: [], text: true });
  const nest = NESTED_ARG_VERBS[verb];
  if (nest !== undefined) {
    const carried = at(args, nest.args.split('.'));
    if (carried === undefined || carried === null) return;
    // A dispatcher's record is the inner call's record: its verdict covers every argument.
    const argsPath = join(prefix, nest.args);
    const target = nest.whole ? prefix : argsPath;
    const named = at(args, nest.name.split('.'));
    const name = typeof named === 'string' ? named : named === undefined && nest.nameFromRecord !== undefined ? options.innerVerb?.(argsPath, nest.nameFromRecord, args) : undefined;
    if (typeof name !== 'string' || depth > 3 || typeof carried !== 'object' || Array.isArray(carried)) {
      needs.push({ path: target, rights: PERSONNEL_RIGHTS });
      return;
    }
    if (typeof named !== 'string') inner[argsPath] = name;
    const innerNeeds: Need[] = [];
    collect(name, carried as Record<string, unknown>, state, options, argsPath, depth + 1, innerNeeds, inner);
    // The inner verb's whole-record need is the carrier's need on the carried arguments (or on the whole dispatcher).
    for (const n of innerNeeds) needs.push(n.path === argsPath && n.text !== true ? { ...n, path: target } : n);
    return;
  }
  let required: readonly Capability[];
  try {
    required = requiredCapabilitiesFor(verb, args);
  } catch {
    needs.push({ path: prefix, rights: PERSONNEL_RIGHTS });
    return;
  }
  const whole = required.filter((c) => IS_PERSONNEL.has(c));
  if (whole.length > 0) needs.push({ path: prefix, rights: whole, ...(ROSTER_READABLE.has(verb) ? { roster: true as const } : {}) });
  for (const r of personnelFieldRules(verb, 'args', state)) needs.push({ path: join(prefix, r.path), rights: r.rights });
  for (const p of unwalkableParents(verb, args, state)) needs.push({ path: join(prefix, p.path), rights: p.rights });
  const about = RECORD_TEXT_VERBS[verb];
  if (about !== undefined) {
    const named = args[about.ids];
    const refs = (Array.isArray(named) ? named : [named]).filter((id): id is string => typeof id === 'string' && id !== '');
    if (refs.length > 0) for (const key of about.texts) needs.push({ path: join(prefix, key), rights: [], refs });
  }
}

/** Two sets of needs as one: every need of both holds (a union only ever tightens). */
export function tightenNeeds(a: PersonnelNeeds, b: PersonnelNeeds): PersonnelNeeds {
  const seen = new Set<string>();
  const needs: Need[] = [];
  for (const n of [...a.needs, ...b.needs]) {
    const key = JSON.stringify([n.path, [...n.rights].sort(), n.roster === true, n.text === true, n.refs ?? []]);
    if (seen.has(key)) continue;
    seen.add(key);
    needs.push(n);
  }
  const inner = { ...(b.inner ?? {}), ...(a.inner ?? {}) };
  return Object.keys(inner).length > 0 ? { v: 1, needs, inner } : { v: 1, needs };
}

/** The stored form read back; null when it is absent or not a needs record (the caller then fails closed). */
export function parseNeeds(raw: string | null | undefined): PersonnelNeeds | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; needs?: unknown; inner?: unknown };
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.needs)) return null;
    for (const n of parsed.needs as Need[]) {
      if (n === null || typeof n !== 'object' || typeof n.path !== 'string' || !Array.isArray(n.rights) || n.rights.some((r) => typeof r !== 'string')) return null;
      if (n.refs !== undefined && (!Array.isArray(n.refs) || n.refs.some((r) => typeof r !== 'string'))) return null;
    }
    return parsed as PersonnelNeeds;
  } catch {
    return null;
  }
}

export interface Withheld {
  readonly path: string;
  readonly capability: Capability;
}

export interface JudgedArgs {
  /** The arguments as this reader may read them (the input itself when nothing is withheld). */
  readonly args: Record<string, unknown>;
  /** The right that withheld every argument, or null when they are shown (whole or in part). */
  readonly withheldBy: Capability | null;
  /** The withheld fields, each with the right it needs; empty when nothing is withheld. */
  readonly withheld: readonly Withheld[];
}

/**
 * `node` with the value at `parts` replaced by `mark`, copying only the objects on the way (the input is never
 * changed). `hit` says whether a value stood there. A part ending in `[]` walks every element of that list.
 */
export function withholdPath(node: unknown, parts: readonly string[], mark: unknown, detail?: (value: unknown) => boolean): { node: unknown; hit: boolean } {
  if (parts.length === 0 || node === null || typeof node !== 'object' || Array.isArray(node)) return { node, hit: false };
  const head = parts[0] as string;
  const rest = parts.slice(1);
  const each = head.endsWith('[]') && rest.length > 0;
  const name = each ? head.slice(0, -2) : head;
  const obj = node as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, name)) return { node, hit: false };
  const value = obj[name];
  if (value === undefined || value === null) return { node, hit: false };
  if (each) {
    if (!Array.isArray(value)) return { node, hit: false };
    let hit = false;
    const next = value.map((item) => {
      const r = withholdPath(item, rest, mark, detail);
      hit = hit || r.hit;
      return r.node;
    });
    return hit ? { node: { ...obj, [name]: next }, hit } : { node, hit: false };
  }
  if (rest.length === 0) {
    if (detail !== undefined && !detail(value)) return { node, hit: false };
    return { node: { ...obj, [name]: mark }, hit: true };
  }
  const r = withholdPath(value, rest, mark, detail);
  return r.hit ? { node: { ...obj, [name]: r.node }, hit: true } : { node, hit: false };
}

function withholdAll(args: Record<string, unknown>, missing: Capability): JudgedArgs {
  const shown: Record<string, unknown> = {};
  const withheld: Withheld[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (ALWAYS_SHOWN.has(key)) shown[key] = value;
    else {
      shown[key] = { withheld: missing };
      withheld.push({ path: key, capability: missing });
    }
  }
  return { args: shown, withheldBy: missing, withheld };
}

/** The right of `need` this reader misses, or undefined when the reader passes it. */
export function missingOf(need: Need, holds: (c: Capability) => boolean, refWithheld: (actionId: string) => Capability | null): Capability | undefined {
  const missing = need.rights.filter((c) => !holds(c));
  if (missing.length > 0 && !(need.roster === true && missing.every((c) => c === HR_MANAGE) && holds(HR_READ))) return missing[0];
  for (const ref of need.refs ?? []) {
    const by = refWithheld(ref);
    if (by !== null) return by;
  }
  return undefined;
}

/**
 * THE VERDICT: `args` as a reader with `holds` may read them under `needs`. A withheld field reads
 * `{ withheld: <right> }`. When anything is withheld, every free text of the record is withheld with it (critic r2 F5,
 * r3 F4): prose beside a withheld field may name what the field holds.
 */
export function judgeArgs(args: Record<string, unknown>, needs: PersonnelNeeds, holds: (c: Capability) => boolean, refWithheld: (actionId: string) => Capability | null = () => null): JudgedArgs {
  let whole: Capability | undefined;
  const fields: { need: Need; missing: Capability }[] = [];
  for (const need of needs.needs) {
    if (need.text === true) continue;
    const missing = missingOf(need, holds, refWithheld);
    if (missing === undefined) continue;
    if (need.path === '') whole ??= missing;
    else fields.push({ need, missing });
  }
  if (whole !== undefined) return withholdAll(args, whole);
  let current: Record<string, unknown> = args;
  const withheld: Withheld[] = [];
  for (const { need, missing } of fields) {
    const r = withholdPath(current, need.path.split('.'), { withheld: missing });
    if (!r.hit) continue;
    current = r.node as Record<string, unknown>;
    withheld.push({ path: need.path, capability: missing });
  }
  const first = withheld[0];
  if (first !== undefined) {
    for (const need of needs.needs) {
      if (need.text !== true) continue;
      const r = withholdPath(current, need.path.split('.'), { withheld: first.capability });
      if (!r.hit) continue;
      current = r.node as Record<string, unknown>;
      withheld.push({ path: need.path, capability: first.capability });
    }
  }
  return { args: current, withheldBy: null, withheld };
}
