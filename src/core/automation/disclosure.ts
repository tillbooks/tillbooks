/**
 * G01 §4, the disclosure gate: `read_automations` buys the AUTOMATION facts, never another domain's data.
 *
 * THE DEFECT THIS EXISTS FOR, measured on 29.07.2026 with the shipped `viewer` role. A viewer holds
 * `read_books`, `read_vat`, `read_sales`, `read_master_data` and `read_automations`, and is denied
 * exactly one read domain: `read_members`. A rule whose action is `invite_member` is exactly a
 * `read_members`-domain write, and its payload carries the invitee's email address. The viewer was
 * refused `list_members` and then read `geheim.treuhaender@kanzlei.ch` straight out of
 * `get_automation_run`. The same string was equally readable through `get_automation_rule`, because
 * the rule carries the configured template and the run carries the resolved one, so a fix to the run
 * log alone would have closed a door and left the window open one verb over.
 *
 * WHY THE BOUNDARY CANNOT DO THIS, which is true and is not a reason to leave it undone. A24 gates on
 * the verb and its INPUT; the domain a run touched is a property of the ROW (`action_tool`), which the
 * boundary never sees. That is the same limit `unlock_period` is written around, and this repo's
 * answer to it is already established twice: `unlock_period`'s second gate is state-dependent and
 * lives in the engine, and the saved-view writes assert inside `core/customization/views.ts`. This is
 * the third instance of the same pattern, not a new one.
 *
 * WITHHOLD, DO NOT OMIT, AND SAY SO. A row that carries `actionInput: null, withheld: 'read_members'`
 * states a fact: this firing happened, and its payload belongs to a domain you cannot read. The
 * objection that "a redacted log lies about what was sent" has it backwards. What lies is a log
 * presenting itself as scoped to `read_automations` while serving four other domains' payloads. The
 * automation facts a person needs to supervise the subsystem (what fired, when, as whom, with what
 * outcome and which rejection code) are all still there, and none of them belong to another domain.
 *
 * IT REUSES A24's OWN MAP RATHER THAN RESTATING POLICY. `requiredCapabilitiesFor` is the same
 * function the registry boundary calls, so a capability that appends a verb next month is covered
 * here with nobody editing this file, and the answer here can never disagree with the answer there.
 *
 * THE BAR IS THE ACTION'S OWN CAPABILITY, NOT THE TARGET DOMAIN'S READ CAPABILITY, and this is a
 * deliberate divergence from the shape the critic sketched (`withheld: 'read_members'`). The rule
 * here is: YOU MAY SEE WHAT WAS SENT IF AND ONLY IF YOU COULD HAVE SENT IT YOURSELF. Naming the read
 * domain instead would be better calibrated (a Treuhänder holding `read_members` but not
 * `manage_members` can already see that email in `list_members`, and is refused it here), and it was
 * rejected anyway, because there is no write-verb-to-read-domain map in this repo and building one
 * would be a SECOND policy point beside A24's, maintained by hand, silently wrong for every verb
 * somebody forgot. That is precisely the failure mode that produced both of this week's findings:
 * G1's false exemption and `readCapabilityForKind`'s silent `default:`. A derived answer that is a
 * little too strict beats a hand-kept one that is occasionally too loose, on a subsystem whose whole
 * job is writing to the ledger when nobody is watching.
 *
 * THE COST IS REAL AND IS ACCEPTED: a `viewer` supervising the Verlauf now sees no payloads at all,
 * because a viewer holds no write capability. It still sees every automation fact (which rule, which
 * event, which tool, which status, which rejection code, as whom, when), which is what supervising
 * the subsystem needs, and the withheld field names what would unlock the rest.
 *
 * WHAT IT DELIBERATELY DOES NOT COVER, stated so it is a bounded decision rather than an oversight.
 * The TRIGGER side (`eventRef`, and a condition predicate over the event payload) can name an entity
 * id in a domain the reader lacks: `journal.posted:entry_5` tells a reader without `read_books` that
 * an entry exists. That is an opaque id and not content. The action payload is where the DATA is, it is
 * exactly derivable, and it is what was measured. (What a rule READS of its event is judged: US-G01.8, below.)
 *
 * THE PERSONNEL FIELDS ARE THE ONE EXCEPTION TO "THE VERB IS THE BAR" (A24 US-A24.15, security audit 12.2026, critic
 * r3 F5). A verb can carry a field that needs a NARROWER right than the verb itself: `hr_employee_upsert` asks
 * `hr.manage`, its AHV number asks `hr.sensitive`. An `hr.manage` holder could not have sent THAT field, so the
 * verb-level bar alone showed them the AHV number of a rule's template, while the agent's Vorschlag of the same rule
 * withheld it. The answer is not a second table here: the one personnel decider (`agent/personnelNeeds.ts`) that
 * scopes the agent's records is asked the same question, and a template or a resolved input with any personnel field
 * the caller may not read is withheld whole, naming that field's right. A rule and a run store no needs of their own
 * (the rule's tool and template are replaced together, so the row is its own record), and the only state that moves
 * under them is two payroll settings, which are judged by the strictest they have ever been (`personnelStateEver`).
 *
 * A RUN IS NOT ITS RULE (critic v2-r1 F1). A template's `{{...}}` placeholders and a condition's fields read the
 * payload of the EVENT, which is the emitting verb's input and answer: another verb's record, carried by a
 * placeholder instead of a verb name. For `agent_action.executed` it is the stored answer of the agent's Vorschlag,
 * for `absence.recorded` the absence's kind and note. The tool-level gate above never sees that, so the event is
 * judged where the run is written (`fire.ts`), with the same decider:
 *
 * - `eventNeeds` says what each part of the payload needs: the emitting verb's needs on `input`, the rights of that
 *   call on `result` (an answer echoes its call) plus the table's answer rows, and for an event about a Vorschlag
 *   the Vorschlag's own record (its stored needs, through the record reader);
 * - a rule whose condition or template READS a path its author may not read does not run: the run is recorded
 *   `failed`, `template_withheld`, before the condition is even answered (a skip would tell the author one bit);
 * - what the template did read is stored with the run (`automation_run.needs_json`), and a reader of the run log is
 *   compared with it. A run from before the column is judged by its event: one that can carry personnel data needs
 *   every personnel right (fail closed).
 *
 * `access.agent_record_scope = book_readers` opens none of this: the key is about the agent's records, not G01's.
 *
 * THE SINK, NOT THE RECIPIENT (D321, owner 22.12.2026, after three critic FAILs on the route-by-route design). The
 * earlier fix judged each delivery route (who gets the notification), and every critic found the next route: a task
 * assignee, an edited rule, a retry. A fired verb stores what its template copied where that verb's readers read it,
 * so the one question that covers every route is asked of the ACTION: does the verb itself require the right the
 * copied data needs? `sinkRefusedBy` judges the action as a reader who holds exactly the rights
 * `requiredCapabilitiesFor(action, resolvedInput)` names, against the same stored needs a reader of the run is
 * compared with. A notification, a task, a mail or a comment requires no personnel right, so none of them carries
 * personnel text for ANY author or recipient; an HR verb that requires the right does. The Spesen need of D320 is
 * judged the same way. A refused run is `failed`, `personnel_sink_refused`, stores no input, and names the right.
 *
 * A FILE, A TOKEN OR A SECRET IN THE EVENT IS JUDGED THE SAME WAY (24.12.2026, `contentNeeds`). The answer of a verb can
 * carry a whole file (a payment file) or a one-time access link, which the rest of the book gives only to whoever holds
 * the verb's own rights. So such a field needs those rights, and as no field of any action is listed as its sink, no rule
 * copies it anywhere. It is recognised by its name, so a verb added later is covered without a list. No setting opens it.
 *
 * EVERYTHING ELSE ASKS THE RIGHT TO READ IT (US-G01.8, owner 24.12.2026, `eventReads.ts`). The needs above are about
 * data narrower than its verb. The rest of an event (an invoice, a bank line, a deal) needs the right of the page that
 * shows it, from the rule's AUTHOR: at the save where it is certain, at every firing, and again on the day a waiting or
 * stuck run is sent. What the template read is stored beside the needs (`reads`), and a reader of the run log needs it
 * too. It is no sink rule: an author who may read an invoice may let a rule put its number into a task. No setting.
 *
 * Setting `automation.personnel_flow` (D172): `hr_actions` (default) is the sink rule; `never` refuses every rule
 * whose condition or template reads such a field at all (the sink then holds no right). Loosening is owner-only.
 * The author's own rights still come first (`template_withheld`), and the save path asks the same question where the
 * event's needs are knowable (`saveTimeSinkRefusal`); the fire path stays the authority.
 */

import { containsText } from '../search/contains.js';
import { STATUS_CHANGED_EVENT } from '../customization/process/statusFrame.js';
import type { Capability } from '../access/capabilities.js';
import { CAPABILITY_FOR_ACTION, MAY_NEED_FOR_DYNAMIC, requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { CAPABILITY_IDS } from '../access/capabilities.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { NESTED_ARG_VERBS, PERSONNEL_RIGHTS, judgeArgs, missingOf, parseNeeds, personnelFieldRules, personnelNeeds, withholdPath } from '../agent/personnelNeeds.js';
import type { Need, PersonnelNeeds } from '../agent/personnelNeeds.js';
import { capabilityPort } from '../access/capability.js';
import { needsAtWrite, personnelStateEver, personnelStateNow, recordReader } from '../agent/recordScope.js';
import { automationEventDef } from './events.js';
import { missingRightOf, needBehind, rightsForWholeEvent, rightsKnownToRead, rightsToRead } from './eventReads.js';
import type { CarriedCall, MissingRight, ReadNeed, Reader } from './eventReads.js';

/**
 * The first capability the caller lacks for this row's action, or undefined when it may see it all.
 *
 * FAILS CLOSED ON EVERY UNCERTAINTY, and there are two. `requiredCapabilitiesFor` throws on a verb
 * with no declared rule, which a stored row can name after a verb is renamed or retired; and a stored
 * payload may not parse. Both answer `manage_custom_fields`, the capability no built-in role holds,
 * which is the same fail-closed answer `readCapabilityForKind` gives an unknown entity kind. A row
 * naming a verb this build cannot resolve is a row whose domain is unknown, and an unknown domain is
 * never a readable one.
 */
export function withheldCapability(
  ctx: WorkspaceContext,
  actionTool: string,
  actionInput: Record<string, unknown>,
): Capability | undefined {
  let required: readonly Capability[];
  try {
    required = requiredCapabilitiesFor(actionTool, actionInput);
  } catch {
    return 'manage_custom_fields';
  }
  for (const capability of required) {
    if (!ctx.capabilities.assert(capability).ok) return capability;
  }
  // The field level, by the one personnel decider (see the header): a narrower field, or another verb's arguments
  // carried inside this one's, withholds the payload with the right that field needs.
  try {
    const judged = judgeArgs(actionInput, personnelNeeds(actionTool, actionInput, personnelStateEver(ctx)), (capability) => ctx.capabilities.assert(capability).ok);
    return judged.withheldBy ?? judged.withheld[0]?.capability;
  } catch {
    return 'manage_custom_fields';
  }
}

/** The entity kind of an event about a Vorschlag: its payload carries that record's stored answer and texts. */
const VORSCHLAG_ENTITY_KIND = 'agent_action';
/** What an answer about a Vorschlag says that is not the record's content. */
const VORSCHLAG_FACTS: ReadonlySet<string> = new Set(['ok', 'actionId', 'status']);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A table path as a payload path: a list part (`lines[]`) is its list. */
const plain = (path: string): string => path.replace(/\[\]/g, '');

/** One occurrence, as far as its personnel needs go. */
export interface EventSource {
  /** The registered event; undefined only where a test judges a bare payload. */
  readonly event?: string | undefined;
  /** The verb whose success emitted the event; undefined for an engine-built payload (a schedule, a status change). */
  readonly emittedBy?: string | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId: string;
  readonly payload: Record<string, unknown>;
}

/**
 * What each part of an event's payload needs, as payload paths (`input...`, `result...`). The one decider answers:
 * the emitting verb's needs on its input (a carrier's inner verb resolved now), the rights that call needs on its
 * answer, the table's answer rows, and for a Vorschlag event a reference to the Vorschlag's own record.
 */
export function eventNeeds(ctx: WorkspaceContext, ev: EventSource): Need[] {
  const needs: Need[] = [];
  const input = isObject(ev.payload['input']) ? ev.payload['input'] : {};
  const result = isObject(ev.payload['result']) ? ev.payload['result'] : {};
  if (ev.emittedBy !== undefined && ev.emittedBy !== '') {
    const echoed = new Set<Capability>();
    for (const need of needsAtWrite(ctx, ev.emittedBy, input).needs) {
      needs.push({ ...need, path: need.path === '' ? 'input' : `input.${plain(need.path)}` });
      // The answer echoes the call: it needs every right a part of the call that is THERE needs.
      if (need.text !== true && (need.path === '' || withholdPath(input, need.path.split('.'), null).hit)) for (const c of need.rights) echoed.add(c);
    }
    if (echoed.size > 0) needs.push({ path: 'result', rights: [...echoed] });
    for (const r of personnelFieldRules(ev.emittedBy, 'answer', personnelStateNow(ctx))) needs.push({ path: `result.${plain(r.path)}`, rights: r.rights });
  }
  if (ev.emittedBy !== undefined && ev.emittedBy !== '') {
    // Spesen (owner, 22.12.2026, D320): an expense claim is not personnel data beyond the Spesen rights, so whoever
    // holds the Spesen right of the verb that emitted the event reads it through a rule; an author without it does
    // not (critic v2-r2 F3). The verb's input and its answer both need that right.
    let spesen: Capability[] = [];
    try {
      spesen = requiredCapabilitiesFor(ev.emittedBy, input).filter((c) => c.startsWith('spesen.'));
    } catch {
      spesen = [];
    }
    if (spesen.length > 0) for (const path of ['input', 'result']) needs.push({ path, rights: spesen });
  }
  if (ev.entityKind === VORSCHLAG_ENTITY_KIND) {
    // Everything the answer says beyond the bare facts is the Vorschlag's record: withheld with it. The record's
    // stored needs know the personnel rights only, so the Spesen right of the drafted verb is asked here (critic
    // v3-r1 F2: an approved `expense_claim_approve` answered with the claim, and D320's need was never asked).
    const spesen = vorschlagSpesenRights(ctx, ev.entityId);
    for (const key of Object.keys(result)) {
      if (VORSCHLAG_FACTS.has(key)) continue;
      needs.push({ path: `result.${key}`, rights: [], refs: [ev.entityId] });
      if (spesen.length > 0) needs.push({ path: `result.${key}`, rights: spesen });
    }
    // The answer of the drafted verb is stored whole under `result.result`: its own answer rows count there as they do for the
    // verb's own event above (critic 26.12.2026: the card's stored needs know the call, not the answer).
    for (const r of vorschlagAnswerRules(ctx, ev.entityId)) needs.push({ path: `result.result.${plain(r.path)}`, rights: r.rights });
  }
  return needs;
}

/**
 * A field that carries a file or opens a door, by its name: `xmlBase64`, `content`, `tokenOnce`, `acceptToken`, `consentUrl`.
 * `test/automation/content-sink.test.mjs` fails when the engine gains a field of that kind this pattern does not know.
 */
export const CONTENT_FIELD =
  /(?:base64|csv|tokens?|tokenonce|secret|password|passphrase|apikey|privatekey)$|^(?:xml|xmltext|content|consenturl|consentref|accepturl|locallink)$/i;
/** What a content field needs when the verb behind it cannot be read, or asks for no right: the right no built-in role but the owner holds. */
const UNKNOWN_CONTENT: readonly Capability[] = ['manage_custom_fields'];

/**
 * What the files, tokens and secrets of an event need: every right of the verb whose input or answer carries them (of
 * the drafted verb, for a Vorschlag's answer). A text that repeats a token (a link with the token in it) needs the same.
 */
export function contentNeeds(ctx: WorkspaceContext, ev: EventSource): Need[] {
  const paths = new Set<string>();
  const texts: { path: string; text: string }[] = [];
  const secrets = new Set<string>();
  const walk = (node: unknown, path: string, protectedHere: boolean): void => {
    if (typeof node === 'string') {
      if (protectedHere && node !== '') {
        paths.add(path);
        secrets.add(node);
      } else texts.push({ path, text: node });
    } else if (node !== null && typeof node === 'object') {
      // A backup's `schemaShape` names tables and columns (`api_token`): names, never a value.
      for (const [key, value] of Object.entries(node)) if (key !== 'schemaShape') walk(value, path === '' ? key : `${path}.${key}`, protectedHere || CONTENT_FIELD.test(key));
    }
  };
  walk({ input: ev.payload['input'], result: ev.payload['result'] }, '', false);
  if (paths.size === 0) return [];
  // Eight characters: shorter than any token TILL mints, long enough that no ordinary word is taken for one.
  const repeated = [...secrets].filter((secret) => secret.length >= 8);
  for (const { path, text } of texts) if (repeated.some((secret) => text.length >= secret.length && containsText(text, secret))) paths.add(path);
  const input = isObject(ev.payload['input']) ? ev.payload['input'] : {};
  const rights = ev.entityKind === VORSCHLAG_ENTITY_KIND ? (vorschlagRights(ctx, ev.entityId) ?? []) : verbRights(ev.emittedBy, input);
  return [...paths].map((path) => ({ path, rights: rights.length > 0 ? rights : UNKNOWN_CONTENT }));
}

function verbRights(verb: string | undefined, input: Record<string, unknown>): readonly Capability[] {
  try {
    return verb === undefined || verb === '' ? [] : requiredCapabilitiesFor(verb, input);
  } catch {
    return [];
  }
}

const IS_SPESEN = (c: string): boolean => c.startsWith('spesen.');
/** Every Spesen right: what a record needs whose verb cannot be read (fail closed). */
const SPESEN_RIGHTS: readonly Capability[] = CAPABILITY_IDS.filter(IS_SPESEN);

/** The Spesen rights the verb a Vorschlag drafted requires for its stored payload (D320); none for a row that is not there. */
function vorschlagSpesenRights(ctx: WorkspaceContext, actionId: string): readonly Capability[] {
  return vorschlagRights(ctx, actionId)?.filter(IS_SPESEN) ?? SPESEN_RIGHTS;
}

/** The answer rows of the verb a Vorschlag drafted (`PERSONNEL_FIELDS`), the carrier's own and its inner verb's; none for a row that is not there. */
function vorschlagAnswerRules(ctx: WorkspaceContext, actionId: string): { path: string; rights: readonly Capability[] }[] {
  const row = ctx.store.db.prepare('SELECT action_tool, payload_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, actionId) as
    | { action_tool: string; payload_json: string }
    | undefined;
  if (row === undefined) return [];
  const verbs = [row.action_tool];
  try {
    let args = JSON.parse(row.payload_json) as unknown;
    for (let depth = 0; depth < 4 && isObject(args) && NESTED_ARG_VERBS[verbs.at(-1) as string] !== undefined; depth += 1) {
      const nest = NESTED_ARG_VERBS[verbs.at(-1) as string] as { name: string; args: string };
      const inner = readDotted(args, nest.name);
      if (typeof inner !== 'string') break;
      verbs.push(inner);
      args = readDotted(args, nest.args);
    }
  } catch {
    // A payload that does not parse names no inner verb.
  }
  const state = personnelStateNow(ctx);
  return verbs.flatMap((verb) => personnelFieldRules(verb, 'answer', state));
}

/** Every right the verb a Vorschlag drafted requires for its stored payload; none for a row that is not there, null when it cannot be read. */
function vorschlagRights(ctx: WorkspaceContext, actionId: string): readonly Capability[] | null {
  const call = draftedCall(ctx, actionId);
  if (call === undefined) return [];
  if (call === null) return null;
  try {
    return requiredCapabilitiesFor(call.verb, call.input);
  } catch {
    return null;
  }
}

/** The verb a Vorschlag drafted and its stored arguments; undefined for a row that is not there, null when it cannot be read. */
function draftedCall(ctx: WorkspaceContext, actionId: string): CarriedCall | undefined {
  const row = ctx.store.db.prepare('SELECT action_tool, payload_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, actionId) as
    | { action_tool: string; payload_json: string }
    | undefined;
  if (row === undefined) return undefined;
  try {
    const payload = JSON.parse(row.payload_json) as unknown;
    if (!isObject(payload)) return null;
    // A carrier (`call_tool`) names the verb that really runs.
    let verb = row.action_tool;
    let args: Record<string, unknown> = payload;
    for (let depth = 0; depth < 4 && NESTED_ARG_VERBS[verb] !== undefined; depth += 1) {
      const nest = NESTED_ARG_VERBS[verb] as { name: string; args: string };
      const inner = readDotted(args, nest.name);
      const carried = readDotted(args, nest.args);
      if (typeof inner !== 'string' || !isObject(carried)) return null;
      verb = inner;
      args = carried;
    }
    return { verb, input: args };
  } catch {
    return null;
  }
}

/** `time.rates_visible` = managers: the time list shows rates only with a manager's right. */
const readerOf = (ctx: WorkspaceContext, holds: (right: Capability) => boolean): Reader => ({ holds, hidesRates: getSetting<string>(ctx, 'time.rates_visible') !== 'all' });

/** What reading `paths` of this occurrence needs (US-G01.8, `eventReads.ts`). */
function readNeeds(ctx: WorkspaceContext, ev: EventSource, paths: Iterable<string>): readonly ReadNeed[] {
  if (ev.event === undefined) return [];
  const change = ev.event === STATUS_CHANGED_EVENT ? ev.payload['change'] : undefined;
  const family = isObject(change) && typeof change['family'] === 'string' ? change['family'] : undefined;
  return rightsToRead(ev.event, paths, { kind: ev.entityKind, family, verb: ev.emittedBy }, () => {
    if (ev.entityKind === VORSCHLAG_ENTITY_KIND) return draftedCall(ctx, ev.entityId) ?? null;
    return ev.emittedBy === undefined || ev.emittedBy === '' ? null : { verb: ev.emittedBy, input: isObject(ev.payload['input']) ? ev.payload['input'] : {} };
  });
}

function readDotted(node: unknown, path: string): unknown {
  let cur = node;
  for (const part of path.split('.')) {
    if (!isObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

const touches = (read: string, need: string): boolean => read === need || read.startsWith(`${need}.`) || need.startsWith(`${read}.`);

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

/** Every payload path a template's placeholders read. */
export function templateReads(template: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof template === 'string') for (const m of template.matchAll(PLACEHOLDER)) into.add(m[1] as string);
  else if (Array.isArray(template)) for (const v of template) templateReads(v, into);
  else if (isObject(template)) for (const v of Object.values(template)) templateReads(v, into);
  return into;
}

/** The fields a condition's clauses name, as written. */
function conditionFields(condition: unknown): Set<string> {
  const reads = new Set<string>();
  if (!isObject(condition)) return reads;
  const clauses = condition['all'] ?? condition['any'];
  if (!Array.isArray(clauses)) return reads;
  for (const clause of clauses) {
    const field = isObject(clause) ? clause['field'] : undefined;
    if (typeof field === 'string') reads.add(field);
  }
  return reads;
}

/**
 * Every payload path a condition's clauses read. A `custom.` field reads the event's entity itself, so it counts as
 * a read of the whole input.
 */
export function conditionReads(condition: unknown): Set<string> {
  return new Set([...conditionFields(condition)].map((field) => (field.startsWith('custom.') ? 'input' : field)));
}

export interface EventVerdict {
  /** The right the rule's author misses for something the condition or the template reads, or null. */
  readonly withheldBy: MissingRight | null;
  /** What a reader of the run needs: everything the template read of the event (the stored column's text). */
  readonly needsJson: string;
  /** What reading the TEMPLATE's copy needs (US-G01.8), stored beside the needs (`withReads`). */
  readonly reads: readonly ReadNeed[];
  /** What the condition read of the event. Never stored: `automation.personnel_flow = never` asks it. */
  readonly conditionNeedsJson: string;
}

const NO_NEEDS = JSON.stringify({ v: 1, needs: [] } satisfies PersonnelNeeds);

/**
 * THE FIRE-TIME JUDGEMENT. `actor` is the rule's author, whose rights the run executes under. Never throws: an event
 * that cannot be judged is one its author may not read unless they hold every personnel right.
 */
export function judgeEventForRule(ctx: WorkspaceContext, actor: string, ev: EventSource, condition: unknown, template: unknown): EventVerdict {
  const reads = templateReads(template);
  const conditional = conditionReads(condition);
  if (reads.size === 0 && conditional.size === 0) return { withheldBy: null, needsJson: NO_NEEDS, reads: [], conditionNeedsJson: NO_NEEDS };
  const port = capabilityPort(ctx.store, ctx.workspaceId, actor);
  const holds = (capability: Capability): boolean => port.assert(capability).ok;
  const refused = (withheldBy: MissingRight): EventVerdict => ({ withheldBy, needsJson: NO_NEEDS, reads: [], conditionNeedsJson: NO_NEEDS });
  try {
    const contents = contentNeeds(ctx, ev);
    const needs = eventNeeds(ctx, ev);
    const reader = recordReader({ ...ctx, actor, capabilities: port }, { scopeKey: false });
    const data = touchedBy(needs);
    // Beside the data, never merged with it: the agent's sentence follows the data of its event, not the file.
    const touched = (path: string): Need[] => [...data(path), ...contents.filter((need) => touches(path, need.path))];
    // A `custom.` clause is stored as a read of the whole input, and it reads no file in it.
    const asked = (path: string): Need[] => (path === 'input' ? data(path) : touched(path));
    for (const need of [...[...conditional].flatMap(asked), ...[...reads].flatMap(touched)]) {
      const missing = missingOf(need, holds, (id) => reader.actionWithheldBy(id));
      if (missing !== undefined) return refused(missing);
    }
    const copied = readNeeds(ctx, ev, reads);
    const author = readerOf(ctx, holds);
    const unread = missingRightOf(readNeeds(ctx, ev, conditionFields(condition)), author) ?? missingRightOf(copied, author);
    if (unread !== undefined) return refused(unread);
    return { withheldBy: null, needsJson: fieldNeedsOf(touched, template), reads: copied, conditionNeedsJson: storedNeedsOf(asked, conditional) };
  } catch {
    // Nobody can say what this event needs: every right there is, so only the owner's rule runs on it.
    const missing = CAPABILITY_IDS.find((c) => !holds(c));
    return { withheldBy: missing ?? null, needsJson: EVERY_RIGHT, reads: UNKNOWN_CONTENT, conditionNeedsJson: conditional.size > 0 ? EVERY_RIGHT : NO_NEEDS };
  }
}

const EVERY_RIGHT = JSON.stringify({ v: 1, needs: [{ path: '', rights: PERSONNEL_RIGHTS }] } satisfies PersonnelNeeds);

/**
 * The needs a read of `path` touches. A text need (the agent's sentence) follows its record: it is readable only when
 * everything else of the event is, so it reads as every other need at once.
 */
function touchedBy(needs: readonly Need[]): (path: string) => Need[] {
  const others = needs.filter((n) => n.text !== true);
  const everything: Need = { path: '', rights: [...new Set(others.flatMap((n) => n.rights))], refs: [...new Set(others.flatMap((n) => n.refs ?? []))] };
  return (path) => needs.filter((n) => touches(path, n.path)).map((n) => (n.text === true ? { ...everything, path: n.path } : n));
}

/** Everything the reads of `paths` need, as needs on the action field `field`: the rights, and the Vorschläge they follow. */
function needsOn(touched: (path: string) => Need[], paths: ReadonlySet<string>, field: string): Need[] {
  const rights = new Set<Capability>();
  const refs = new Set<string>();
  for (const path of paths) {
    for (const need of touched(path)) {
      for (const c of need.rights) rights.add(c);
      for (const id of need.refs ?? []) refs.add(id);
    }
  }
  const stored: Need[] = [];
  if (rights.size > 0) stored.push({ path: field, rights: [...rights] });
  if (refs.size > 0) stored.push({ path: field, rights: [], refs: [...refs] });
  return stored;
}

/** Everything the reads of `paths` need, on no field in particular (a condition). */
function storedNeedsOf(touched: (path: string) => Need[], paths: ReadonlySet<string>): string {
  return JSON.stringify({ v: 1, needs: needsOn(touched, paths, '') } satisfies PersonnelNeeds);
}

/**
 * THE STORED NEEDS OF A RUN, PER ACTION FIELD (critic v3-r1 F1). Each need's `path` is the field of the action's
 * input whose template read the event (`notes`, `employee.lastName`, `lines.0.text`), so the sink rule can ask where
 * the copy lands, not only that one was made. A reader of the run is compared with all of them, as before.
 */
function fieldNeedsOf(touched: (path: string) => Need[], template: unknown): string {
  const needs: Need[] = [];
  const walk = (node: unknown, field: string): void => {
    if (typeof node === 'string') needs.push(...needsOn(touched, templateReads(node), field));
    else if (Array.isArray(node)) node.forEach((v, i) => walk(v, field === '' ? String(i) : `${field}.${i}`));
    else if (isObject(node)) for (const [k, v] of Object.entries(node)) walk(v, field === '' ? k : `${field}.${k}`);
  };
  walk(template, '');
  return JSON.stringify({ v: 1, needs } satisfies PersonnelNeeds);
}

/** Events with no single emitting verb whose payload is still a verb's `{ input, result }`. */
const VERB_PAYLOAD_EVENTS: ReadonlySet<string> = new Set([STATUS_CHANGED_EVENT]);

/** Every right an event of unknown content can need: the personnel rights and the Spesen rights. */
const EVERY_EVENT_RIGHT: readonly Capability[] = [...PERSONNEL_RIGHTS, ...SPESEN_RIGHTS];

/**
 * The rights an occurrence of `triggerEvent` can need at all; none when it carries neither personnel nor Spesen
 * data. Asked for a run with no stored needs (written before the column): such a run needs all of them.
 */
function legacyEventRights(ctx: WorkspaceContext, triggerEvent: string): readonly Capability[] {
  const def = automationEventDef(triggerEvent);
  // An event this build does not know has an unknown payload.
  if (def === undefined) return EVERY_EVENT_RIGHT;
  if (def.entityKind === VORSCHLAG_ENTITY_KIND) return EVERY_EVENT_RIGHT;
  // `document.status_changed` names no verb in the registry but carries the emitting verb's `{ input, result }`
  // (critic v2-r2 F1): an old run of it, stored before its needs, may hold anything that verb said. Fail closed.
  if (VERB_PAYLOAD_EVENTS.has(triggerEvent)) return EVERY_EVENT_RIGHT;
  if (def.emittedBy === '') return [];
  try {
    const state = personnelStateEver(ctx);
    const personnel = personnelNeeds(def.emittedBy, {}, state).needs.length > 0 || personnelFieldRules(def.emittedBy, 'answer', state).length > 0;
    // Critic v3-r1 F3: the Spesen need of D320 too. Every Spesen right the emitting verb can require, for any input.
    const rule = CAPABILITY_FOR_ACTION[def.emittedBy];
    const spesen = (typeof rule === 'function' ? (MAY_NEED_FOR_DYNAMIC[def.emittedBy] ?? SPESEN_RIGHTS) : requiredCapabilitiesFor(def.emittedBy, {})).filter(IS_SPESEN);
    return [...(personnel ? PERSONNEL_RIGHTS : []), ...spesen];
  } catch {
    return EVERY_EVENT_RIGHT;
  }
}

/**
 * THE READ SIDE OF A RUN: the right the caller misses for what this run copied from its event, or undefined. `needsJson`
 * is the run's stored needs; a run without them (written before the column) is judged by its event, and one that can
 * carry personnel data needs every personnel right.
 */
export function runWithheldCapability(ctx: WorkspaceContext, triggerEvent: string, needsJson: string | null | undefined): Capability | undefined {
  const holds = (capability: Capability): boolean => ctx.capabilities.assert(capability).ok;
  const everyRight = (): Capability | undefined => PERSONNEL_RIGHTS.find((c) => !holds(c));
  try {
    if (needsJson === null || needsJson === undefined) return legacyEventRights(ctx, triggerEvent).find((c) => !holds(c));
    const stored = parseNeeds(needsJson);
    if (stored === null) return everyRight();
    const reader = recordReader(ctx, { scopeKey: false });
    for (const need of stored.needs) {
      const missing = missingOf(need, holds, (id) => reader.actionWithheldBy(id));
      if (missing !== undefined) return missing;
    }
    return undefined;
  } catch {
    return everyRight();
  }
}

/** The stored needs of a run, with the rights that read what it copied (US-G01.8). */
export const withReads = (needsJson: string, reads: readonly ReadNeed[]): string => JSON.stringify({ ...(JSON.parse(needsJson) as Record<string, unknown>), reads });

/**
 * The right `ctx`'s caller misses to read what this run copied from its event (US-G01.8), or undefined: asked of a reader
 * of the run log, and of the author again before a waiting or stuck run is sent. A run from before the rights were kept
 * is judged by everything its event can ask; one that sent nothing holds nothing.
 */
export function runUnreadableBy(ctx: WorkspaceContext, run: { readonly trigger_event: string; readonly action_input: string; readonly needs_json?: string | null }): MissingRight | undefined {
  if (run.action_input === '{}') return undefined;
  let stored: unknown;
  try {
    stored = (JSON.parse(run.needs_json ?? 'null') as { reads?: unknown } | null)?.reads;
  } catch {
    stored = undefined;
  }
  const needs = Array.isArray(stored) && stored.every((c) => typeof c === 'string') ? (stored as string[]) : rightsForWholeEvent(run.trigger_event);
  return missingRightOf(needs, readerOf(ctx, (c) => ctx.capabilities.assert(c).ok));
}

/**
 * The right `author` misses to read what a rule reads, as far as that is certain before it fires (US-G01.8): asked when
 * a rule is saved or switched on, and answered with the rule, so that a rule that cannot run says so before its first occasion.
 */
export function authorMissesRight(ctx: WorkspaceContext, author: string, rule: { readonly event: string; readonly condition: unknown; readonly template: unknown }): MissingRight | undefined {
  const needs = rightsKnownToRead(rule.event, [...templateReads(rule.template), ...conditionFields(rule.condition)]);
  if (needs.length === 0) return undefined;
  const port = capabilityPort(ctx.store, ctx.workspaceId, author);
  return missingRightOf(needs, readerOf(ctx, (c) => port.assert(c).ok));
}

/** Does `author` still lack the right a refused run of a rule on `event` named? */
export function authorLacks(ctx: WorkspaceContext, author: string, event: string, right: MissingRight): boolean {
  const port = capabilityPort(ctx.store, ctx.workspaceId, author);
  return missingRightOf([needBehind(event, right)], readerOf(ctx, (c) => port.assert(c).ok)) !== undefined;
}

/** The mark a run claimed under the file rule carries in `needs_json`: it holds no file. Written by `claimRun` alone. */
export const withFileRuleMark = (needsJson: string): string => JSON.stringify({ ...(JSON.parse(needsJson) as Record<string, unknown>), noFile: true });

function carriesFileRuleMark(needsJson: string | null): boolean {
  try {
    return (JSON.parse(needsJson ?? 'null') as { noFile?: unknown } | null)?.noFile === true;
  } catch {
    return false;
  }
}

/**
 * Was this run claimed before the file rule, with an input that may hold anything its event said? Decided by the mark
 * alone, never by the text or by the rule of today: a token can look like an id, and a rule can be edited (G01).
 */
export function isFromBeforeFileRule(run: { readonly action_input: string; readonly needs_json?: string | null }): boolean {
  return run.action_input !== '{}' && !carriesFileRuleMark(run.needs_json ?? null);
}

/** The first right the caller misses to read such a run's input: every right there is, so the owner reads it. */
export function oldRunWithheldBy(ctx: WorkspaceContext): Capability | undefined {
  return [...UNKNOWN_CONTENT, ...CAPABILITY_IDS].find((c) => !ctx.capabilities.assert(c).ok);
}

/** The setting that decides where an automation rule may copy personnel data (D321). */
export const PERSONNEL_FLOW_SETTING = 'automation.personnel_flow';

/** The run code of a rule refused by the sink rule (or by `never`), at save, at fire and at a retry. */
export const SINK_REFUSED = 'personnel_sink_refused';

/** The rights the action itself requires for this input: what the sink's own readers are known to hold. None when unknown. */
export function sinkRights(actionTool: string, input: Record<string, unknown>): readonly Capability[] {
  try {
    return requiredCapabilitiesFor(actionTool, input);
  } catch {
    return [];
  }
}

/** `ctx` as a reader who holds exactly `rights`: the sink of a fired action. */
function holderOf(ctx: WorkspaceContext, rights: readonly Capability[]): WorkspaceContext {
  const held: ReadonlySet<string> = new Set(rights);
  return { ...ctx, capabilities: { assert: (capability: string) => (held.has(capability) ? ok({}) : err('permission_denied', { capability })) } };
}

/**
 * WHERE A COPY MAY LAND (critic v3-r1 F1). The right to CALL an action says nothing about who READS what it stores:
 * `hr_employee_upsert` asks `hr.manage` and writes a name the roster shows under `hr.read` and, with a contact, under
 * `read_master_data`; an absence or a claim is read by the person it belongs to; a custom field reads under the
 * entity's read right. So the sink is judged per FIELD, and the list is fail closed: a field that is not here takes
 * no copy of personnel or Spesen data, whatever its verb requires.
 *
 * `lookup`: the field only selects an existing row (an id the verb resolves or refuses); nothing of the copy is
 * stored, so it takes a need of the family (`hr.*` or `spesen.*`) its verb requires a right of. Its name ends in
 * `Id` or `Ids` (the guard test asks that), so a `note` cannot be marked a lookup by mistake. A list of rights: every reader of what the field stores
 * holds all of them (none qualifies today: each free text an HR or Spesen verb stores is read by a wider right or by
 * the person the row belongs to). An entry with no field says the verb was looked at and takes nothing.
 * `test/automation/personnel-sink-fields.test.mjs` fails when an automatable verb that can require a personnel or
 * Spesen right is missing here.
 */
export type SinkField = 'lookup' | 'own_record' | readonly Capability[];
const LOOKUP = 'lookup' as const;
/** A lookup that takes the id only while the action's `entityKind` is the kind of the event's own record. */
const OWN_RECORD = 'own_record' as const;
export const SINK_FIELDS: Readonly<Record<string, Readonly<Record<string, SinkField>>>> = Object.freeze({
  // Absences: the id, and the person a new absence is recorded for. `kind`, the dates and `notes` are read by that
  // person too (their own absences), so a copy from another person's absence may not land there.
  hr_absence_record: { employeeId: LOOKUP },
  hr_absence_end: { absenceId: LOOKUP },
  hr_absence_cancel: { absenceId: LOOKUP },
  payroll_absence_detail_set: { absenceId: LOOKUP },
  hr_employee_archive: { employeeId: LOOKUP },
  // The roster is read under hr.read, a linked contact under read_master_data.
  hr_employee_upsert: {},
  hr_employments_set: { employeeId: LOOKUP },
  // Read by everyone who reads the roster's categories, the payroll year, the files.
  expense_category_upsert: {},
  payroll_ahv_declared_set: {},
  payroll_profile_set: {},
  payroll_bexio_employees_import: {},
  payroll_handoff_export: {},
  payroll_slip_file: {},
  wage_file_upload: {},
  // Claims: the id of the claim or the line. A title or a line text is read by the claim's own person.
  expense_claim_create: { employeeId: LOOKUP },
  expense_claim_submit: { claimId: LOOKUP },
  expense_claim_cancel: { claimId: LOOKUP },
  expense_claim_duplicate: { claimId: LOOKUP },
  expense_claim_approve: { claimId: LOOKUP },
  expense_claim_approve_many: { claimIds: LOOKUP },
  expense_claim_reject: { claimId: LOOKUP },
  expense_claim_return: { claimId: LOOKUP },
  expense_claim_reimburse: { claimId: LOOKUP },
  expense_advance_pay: {},
  expense_debt_settle: { claimId: LOOKUP },
  expense_line_upsert: { claimId: LOOKUP },
  expense_line_delete: { claimId: LOOKUP, lineId: LOOKUP },
  expense_line_split: { claimId: LOOKUP, lineId: LOOKUP },
  // Input-keyed verbs that can require a personnel or Spesen right for some input: what they store reads under the
  // entity's READ right (`hr.read` for an employee, an absence, a claim), never the right the copy needs.
  // `entityId` selects the record a FIXED value is set on; `value` takes no copy. Only the event's own kind: a value
  // set on the PERSON of an absence is read by everyone with `hr.read` (critic v3-r3 F1).
  set_field_value: { entityId: OWN_RECORD },
  files_link: {},
  capture_commit: {},
  create_saved_view: {},
  compose_entry: {},
  list_field_defs: {},
  list_field_values: {},
  list_saved_views: {},
});

/** The rights of one family: a verb that requires any right of a family acts inside that domain. */
const FAMILIES: readonly (readonly Capability[])[] = [PERSONNEL_RIGHTS, SPESEN_RIGHTS];

/** The entry of the action field `path` in `fields`; one element of a listed id list (`claimIds.0`) is that list's. */
function sinkFieldOf(fields: Readonly<Record<string, SinkField>>, path: string): SinkField | undefined {
  for (const key of [path, path.replace(/\.\d+$/, '')]) if (Object.prototype.hasOwnProperty.call(fields, key)) return fields[key];
  return undefined;
}

/**
 * The per-field judgement, whatever the setting says: the right a need of `stored` asks that `actionTool` may not
 * take in the field it lands in, or undefined. See `sinkRefusedBy`.
 */
function fieldRefusedBy(ctx: WorkspaceContext, actionTool: string, input: Record<string, unknown>, stored: PersonnelNeeds, author: WorkspaceContext | undefined, triggerEvent: string): Capability | undefined {
  const nobody = holderOf(ctx, []);
  const required = sinkRights(actionTool, input);
  const verb = holderOf(ctx, required);
  // An id that only selects a row stores nothing of the copy, so the verb need not require the very right the event
  // needs (a submitted claim needs spesen.submit, its approval requires spesen.approve): a right of the same family
  // is enough (critic v3-r2 F1). The author's own rights are asked where the rule is judged as its author.
  const family = holderOf(ctx, FAMILIES.filter((f) => f.some((c) => required.includes(c))).flat());
  const fields = SINK_FIELDS[actionTool] ?? {};
  // An event with no kind of its own (a status change) names no own record here: refused.
  const ownKind = automationEventDef(triggerEvent)?.entityKind;
  const ownRecord = ownKind !== undefined && ownKind !== '' && input.entityKind === ownKind;
  const missingFor = (who: WorkspaceContext, need: Need): Capability | undefined => {
    const reader = recordReader(who, { scopeKey: false });
    return missingOf(need, (c) => who.capabilities.assert(c).ok, (id) => reader.actionWithheldBy(id));
  };
  for (const need of stored.needs) {
    const asked = missingFor(nobody, need);
    // A need that asks nothing (a Vorschlag whose record needs no right) lands anywhere.
    if (asked === undefined) continue;
    const field = sinkFieldOf(fields, need.path);
    if (field === undefined) return asked;
    if (field === OWN_RECORD && !ownRecord) return asked;
    if (field === LOOKUP || field === OWN_RECORD) {
      const byFamily = missingFor(family, need);
      if (byFamily !== undefined) return byFamily;
      const byAuthor = author === undefined ? undefined : missingFor(author, need);
      if (byAuthor !== undefined) return byAuthor;
      continue;
    }
    const byVerb = missingFor(verb, need) ?? missingFor(holderOf(ctx, field), need);
    if (byVerb !== undefined) return byVerb;
  }
  return undefined;
}

/**
 * THE SINK RULE (D321, per field since critic v3-r1 F1). The right the action `actionTool` does not cover for what
 * the run copied from its event (`needsJson`, the run's stored needs, one per action field), or undefined when the
 * copy may flow. The field the copy lands in must be listed in `SINK_FIELDS`. A `lookup` field (an id that selects
 * an existing row) takes it when the action requires a right of the same family (`hr.*` or `spesen.*`) as the need;
 * any other listed field when the action requires the very right AND every reader of the field holds it. Under
 * `automation.personnel_flow = never` nothing flows. Used where the run is claimed and again at a retry; the
 * author's own rights are judged beside it (`judgeEventForRule`, the retry's author check). A run without stored
 * needs (from before the column) of an event that can carry such data, and a need on no field, are refused.
 */
export function sinkRefusedBy(ctx: WorkspaceContext, actionTool: string, input: Record<string, unknown>, triggerEvent: string, needsJson: string | null | undefined): Capability | undefined {
  const nobody = holderOf(ctx, []);
  const stored = parseNeeds(needsJson);
  if (stored === null || getSetting<string>(ctx, PERSONNEL_FLOW_SETTING) === 'never') return runWithheldCapability(nobody, triggerEvent, needsJson);
  try {
    return fieldRefusedBy(ctx, actionTool, input, stored, undefined, triggerEvent);
  } catch {
    return runWithheldCapability(nobody, triggerEvent, needsJson) ?? PERSONNEL_RIGHTS[0];
  }
}

/**
 * `automation.personnel_flow = never`: the right a field needs that the rule's condition or template reads, or
 * undefined (also under `hr_actions`). Asked BEFORE the condition is answered: such a rule does not run at all.
 */
export function neverRefusedBy(ctx: WorkspaceContext, triggerEvent: string, verdict: EventVerdict): Capability | undefined {
  if (getSetting<string>(ctx, PERSONNEL_FLOW_SETTING) !== 'never') return undefined;
  const nobody = holderOf(ctx, []);
  return runWithheldCapability(nobody, triggerEvent, verdict.needsJson) ?? runWithheldCapability(nobody, triggerEvent, verdict.conditionNeedsJson);
}

/** The stored needs of a refused run: what the template read, and the right the sink lacked (`refusedRight`). */
export function refusedNeedsJson(needsJson: string, right: MissingRight): string {
  const stored = parseNeeds(needsJson);
  return JSON.stringify({ v: 1, needs: stored?.needs ?? [{ path: '', rights: PERSONNEL_RIGHTS }], sinkNeeds: right });
}

/** The right a refused run names (`refusedNeedsJson`), or null. */
export function refusedRightOf(needsJson: string | null | undefined): MissingRight | null {
  if (typeof needsJson !== 'string') return null;
  try {
    const right = (JSON.parse(needsJson) as { sinkNeeds?: unknown }).sinkNeeds;
    return typeof right === 'string' ? (right as MissingRight) : null;
  } catch {
    return null;
  }
}

/** A save-time refusal: the right, and whether another value of `automation.personnel_flow` would let the rule through. */
export interface SaveRefusal {
  needs: Capability;
  settingHelps: boolean;
}

/** A verb whose A24 rule reads its input: what it requires is not known before the input is. */
const inputKeyed = (verb: string): boolean => typeof CAPABILITY_FOR_ACTION[verb] === 'function';

/**
 * THE SAME QUESTION AT SAVE TIME, where it can be answered: the right the rule's action would have to require for
 * what its template (under `never`: its condition too) reads of `triggerEvent`, or undefined. Only what is knowable
 * without an occurrence is judged: an event one verb emits, whose rights do not depend on its input. The action is
 * judged per field (`SINK_FIELDS`), which needs no occurrence. Everything else waits for the firing, which stays the authority; so a
 * refusal here is one every firing would repeat, and the author learns at once. Never throws.
 */
export function saveTimeSinkRefusal(ctx: WorkspaceContext, triggerEvent: string, condition: unknown, actionTool: string, template: Record<string, unknown>): SaveRefusal | undefined {
  try {
    const def = automationEventDef(triggerEvent);
    if (def === undefined || def.emittedBy === '' || VERB_PAYLOAD_EVENTS.has(triggerEvent) || inputKeyed(def.emittedBy)) return undefined;
    const never = getSetting<string>(ctx, PERSONNEL_FLOW_SETTING) === 'never';
    const reads = templateReads(template);
    if (never) for (const path of conditionReads(condition)) reads.add(path);
    if (reads.size === 0) return undefined;
    // No occurrence yet: the needs of the verb's bare call. A Vorschlag's own record is known only at the firing.
    const needs = eventNeeds(ctx, { emittedBy: def.emittedBy, entityKind: def.entityKind, entityId: '', payload: { input: {}, result: {} } }).filter((n) => n.refs === undefined);
    // A file or a token is known by its name, so a placeholder that names one is refused here too. Whose file a Vorschlag's answer holds waits for the firing.
    if (def.entityKind !== VORSCHLAG_ENTITY_KIND) {
      const rights = verbRights(def.emittedBy, {});
      for (const path of templateReads(template)) if (path.split('.').some((part) => CONTENT_FIELD.test(part))) needs.push({ path, rights: rights.length > 0 ? rights : UNKNOWN_CONTENT });
    }
    if (needs.length === 0) return undefined;
    const touched = touchedBy(needs);
    // The saver is the rule's author from here on: an id they could not read the event for selects nothing.
    const byField = fieldRefusedBy(ctx, actionTool, template, parseNeeds(fieldNeedsOf(touched, template)) ?? { v: 1, needs: [] }, ctx, triggerEvent);
    if (!never) return byField === undefined ? undefined : { needs: byField, settingHelps: false };
    const byNever = runWithheldCapability(holderOf(ctx, []), triggerEvent, storedNeedsOf(touched, reads));
    // The setting is named only when changing it would let this rule through.
    return byNever === undefined ? undefined : { needs: byNever, settingHelps: byField === undefined };
  } catch {
    return undefined;
  }
}
