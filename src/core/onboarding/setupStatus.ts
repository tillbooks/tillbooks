/**
 * `setup_status` (the Einrichten hub, owner pick of 02.12.2026): ONE READ that answers what is set up, what is
 * open, what each step unlocks, which questions are open, what an agent asked or proposed, and what to do next.
 * The Studio's two layouts (`areas`, `goals`) and an agent read the same answer.
 *
 * DERIVED, NEVER STORED. Every step's state is computed on this read from the books (`./setupProbes.ts`) and the
 * stored settings (`setup.*`, `areas.*`). Setup is never a gate: nothing here refuses anything, and nothing reads
 * this answer to decide whether a verb may run.
 *
 * MWST (D257, owner rule): B7 has no value until a person answers it. It is never suggested and never the next
 * step; B8 and B9 are the next step only once a person answered yes. A book a person already registered for VAT
 * (`workspace.vat_registered`) shows B7 done from that fact, never from a guess.
 *
 * §H-TENANT: every query names `ctx.workspaceId`. Read-only.
 */

import { ok } from '../result.js';
import type { Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting, settingInForce } from '../settings/settings.js';
import { settingDef } from '../settings/registry.js';
import { isGovernedSeat } from '../access/capability.js';
import { agentCopyRefused } from '../settlement/payerCopy.js';
import { BOOK_AREAS, bookAreaKey, type BookArea, type Betriebsart } from '../settings/bookAreas.js';
import {
  SETUP_AREAS,
  SETUP_AREA_LABELS,
  SETUP_NOTES,
  SETUP_OUTCOMES,
  SETUP_QUESTIONS,
  isPersonOnlyQuestionKey,
  SETUP_QUESTION_KEYS,
  SETUP_STEPS,
  UNANSWERED,
  VAT_QUESTION_KEY,
  VAT_STEP_IDS,
  betriebsartOf,
  isMover,
  parseMulti,
  suggestedAnswer,
  type SetupAnswers,
  type SetupArea,
  type SetupStepDef,
  type SetupText,
} from './setupCatalog.js';
import { addressVersion } from '../setup/addressVersion.js';
import { SETUP_AGENT_MAY_ANSWER_KEY, SETUP_SKIPPED_STEPS_KEY } from './setupSettings.js';
import { parseSkippedSteps, PERSON_ONLY_SKIP_STEPS } from './setupRules.js';
import { PROBE_FREE_STEPS, SETUP_DEFAULT_VALUES, probeAll, type SetupEvidence } from './setupProbes.js';

export type SetupStepState = 'done' | 'default' | 'open' | 'not_relevant' | 'unavailable' | 'locked';

/**
 * Critic S1 (A24): the steps whose evidence comes from a source a stricter read guards than `read_master_data`, and
 * that read. A seat without it gets the step `locked`: no evidence, no done or open (a "done" alone would say that
 * employees, members or backups exist), not counted, never next. The same read gates `asked` (`tasks.read`).
 */
export const SETUP_EVIDENCE_CAPABILITY: Readonly<Record<string, string>> = {
  E5: 'hr.read', // the employee roster (hr_employee_list)
  E7: 'mail.read', // the mail accounts (mail_accounts_list)
  T1: 'read_members', // members and invitations (list_members)
  T2: 'read_members',
  T4: 'manage_agent_dial', // the agent dial (get_agent_dial)
  S1: 'manage_data_export', // the backup history (list_backups)
  S2: 'manage_data_export', // and what a check of one found
};
const ASKED_CAPABILITY = 'tasks.read';
export type SetupShow = 'needed' | 'all';
export const SETUP_SHOW_VALUES: readonly SetupShow[] = ['needed', 'all'];

export interface SetupStatusInput {
  /** Only this area's steps (the counts and outcomes stay whole). */
  area?: string;
  /** `needed` (default): the steps this book needs plus the ones set aside; `all`: every step. */
  show?: string;
}

export interface SetupStepStatus {
  id: string;
  area: SetupArea;
  label: SetupText;
  state: SetupStepState;
  evidence: SetupEvidence | null;
  /** Set aside by a person ("Brauche ich nicht"); the state is `not_relevant`. */
  skipped: boolean;
  needs: string[];
  unlocks: string[];
  kind: SetupStepDef['kind'];
  /** Every field an inline step has (its form), in order. */
  fields: { field: string; label: SetupText; ask: SetupText }[];
  /** The fields still empty, with the question to ask. */
  missing: { field: string; label: SetupText; ask: SetupText }[];
  how: { verb: string | null; route: string | null; agent: SetupStepDef['agent'] };
  note: SetupText | null;
  /** A mover takes this over from the old system (the Datenübernahme). */
  fromMigration: boolean;
  /** What an inline step's fields hold today, so the form opens filled. */
  values: Record<string, string>;
  /** The address step only: send it back as `seen` with the address (`set_creditor_profile`). */
  addressVersion?: string;
}

export interface SetupOutcomeStatus {
  id: string;
  label: SetupText;
  state: 'ready' | 'missing' | 'unavailable';
  /** The steps still open; a nested list is "one of these". */
  missing: (string | string[])[];
  /** Every step it needs, in order (a nested list is "one of"). */
  needs: (string | string[])[];
}

export interface SetupQuestionStatus {
  key: string;
  label: SetupText;
  answers: { value: string; label: SetupText }[];
  multi: boolean;
  none: SetupText | null;
  /** The stored answer (`unanswered`, or `''` for an open list). */
  value: string;
  state: 'answered' | 'open';
  /** What the Betriebsart and the areas suggest while it is open; never for MWST, the source or the bookkeeper. */
  suggested: { value: string; from: 'betriebsart' | 'areas' } | null;
  /** Who may answer: a person only, an agent as a Vorschlag, or an agent directly. */
  agent: 'person_only' | 'proposal' | 'direct';
  parent: { key: string; when: string[] } | null;
  /** Shown now: no parent, or the parent's answer matches. */
  shown: boolean;
}

export interface SetupAskedTask {
  taskId: string;
  stepId: string;
  title: string;
  status: string;
  assigneeUserId: string | null;
  createdByUserId: string | null;
  createdAt: string;
}

export interface SetupProposal {
  actionId: string;
  key: string;
  value: unknown;
  actor: string;
  createdAt: string;
}

export type SetupStatusOk = {
  book: {
    betriebsart: Betriebsart | null;
    /**
     * Whether anyone chose the book's areas (a Betriebsart, or a switch under Einstellungen, Bereiche): any
     * `areas.*` setting stored. A blank book reads false, and the Studio shows "wählen" instead of naming the
     * defaults a custom choice (hub judge r3).
     */
    betriebsartChosen: boolean;
    source: string;
    mover: boolean;
    areas: BookArea[];
    vatRegistered: boolean;
  };
  outcomes: SetupOutcomeStatus[];
  areas: { id: SetupArea; label: SetupText; done: number; of: number; open: number }[];
  steps: SetupStepStatus[];
  questions: SetupQuestionStatus[];
  asked: SetupAskedTask[];
  proposals: SetupProposal[];
  /** The step that brings the nearest outcome within reach, or null. Never B7. */
  next: string | null;
  /** Relevant, available steps not done and not default: what the Übersicht row and the menu count. */
  openCount: number;
};

interface WorkspaceFacts {
  vat_registered: number;
  creditor_address: string | null;
  creditor_iban: string | null;
  legal_form: string | null;
  uid: string | null;
}

function workspaceFacts(ctx: WorkspaceContext): WorkspaceFacts {
  return (ctx.store.db
    .prepare('SELECT vat_registered, creditor_address, creditor_iban, legal_form, uid FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as WorkspaceFacts | undefined) ?? { vat_registered: 0, creditor_address: null, creditor_iban: null, legal_form: null, uid: null };
}

/**
 * The steps set aside. A person-only step (the MWST steps) counts as set aside only while the list was last written
 * by a person (security review, 02.12.2026): a list an agent seat or a plugin wrote, or one written before the
 * engine refused such a skip, never hides the VAT path. Fails closed: an unknown writer is not a person.
 */
function skippedInForce(ctx: WorkspaceContext): Set<string> {
  const inForce = settingInForce(ctx, SETUP_SKIPPED_STEPS_KEY);
  const skipped = parseSkippedSteps(inForce.value);
  const byPerson = inForce.updatedBy !== null && !isGovernedSeat(ctx.store, inForce.updatedBy);
  if (!byPerson) for (const id of PERSON_ONLY_SKIP_STEPS) skipped.delete(id);
  return skipped;
}

/** The book areas switched on (the Betriebsart is read back from them by `betriebsartOf`). */
export function areasOn(ctx: WorkspaceContext): Set<BookArea> {
  const on = new Set<BookArea>();
  for (const a of BOOK_AREAS) if (getSetting<boolean>(ctx, bookAreaKey(a)) === true) on.add(a);
  return on;
}

/** Whether any area switch was ever stored (a Betriebsart applied, or one switch set): the defaults alone are no choice. */
export function areasChosen(ctx: WorkspaceContext): boolean {
  return BOOK_AREAS.some((a) => settingInForce(ctx, bookAreaKey(a)).overridden);
}

function storedAnswers(ctx: WorkspaceContext): Map<string, string> {
  const out = new Map<string, string>();
  for (const key of SETUP_QUESTION_KEYS) out.set(key, String(getSetting(ctx, key)));
  return out;
}

function isAnswered(multi: boolean, value: string): boolean {
  return multi ? parseMulti(value).answered : value !== UNANSWERED;
}

/** The effective answers the relevance rules read: stored, else suggested, else open. MWST: stored only. */
function effectiveAnswers(stored: Map<string, string>, areas: Set<BookArea>, betriebsart: Betriebsart | null, vatRegistered: boolean): SetupAnswers {
  const eff = (key: string): string => {
    const v = stored.get(key) ?? UNANSWERED;
    if (v !== UNANSWERED) return v;
    return suggestedAnswer(key, areas, betriebsart) ?? UNANSWERED;
  };
  const list = (key: string): { answered: boolean; values: Set<string> } => {
    const v = stored.get(key) ?? '';
    if (parseMulti(v).answered) return parseMulti(v);
    const s = suggestedAnswer(key, areas, betriebsart);
    return s === null ? { answered: false, values: new Set() } : parseMulti(s);
  };
  const channels = list('setup.channels');
  const vatStored = stored.get(VAT_QUESTION_KEY) ?? UNANSWERED;
  return {
    source: eff('setup.source'),
    history: eff('setup.history'),
    sells: eff('setup.sells'),
    stock: eff('setup.stock'),
    priceGroups: eff('setup.price_groups'),
    timeBilling: eff('setup.time_billing'),
    channels: channels.values,
    channelsAnswered: channels.answered,
    currencies: eff('setup.currencies'),
    suppliers: eff('setup.suppliers'),
    purchaseOrders: eff('setup.purchase_orders'),
    staff: eff('setup.staff'),
    bookkeeper: eff('setup.bookkeeper'),
    agent: eff('setup.agent'),
    connect: list('setup.connect').values,
    assets: eff('setup.assets'),
    costCentres: eff('setup.cost_centres'),
    // A registered book is VAT-liable by the books' own fact (a person registered it); otherwise the stored answer.
    vatLiable: vatRegistered ? 'yes' : vatStored,
    areas,
  };
}

function suggestionFrom(key: string, betriebsart: Betriebsart | null): 'betriebsart' | 'areas' {
  return key === 'setup.sells' && betriebsart !== null ? 'betriebsart' : 'areas';
}

function addressFields(json: string | null): Record<string, string> {
  if (json === null || json === '') return {};
  try {
    const a = JSON.parse(json) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const f of ['street', 'buildingNo', 'zip', 'town', 'country']) if (typeof a[f] === 'string') out[f] = a[f] as string;
    return out;
  } catch {
    return {};
  }
}

function valuesOf(ctx: WorkspaceContext, step: SetupStepDef, facts: WorkspaceFacts): Record<string, string> {
  switch (step.id) {
    case 'F2':
      return addressFields(facts.creditor_address);
    case 'F3':
      return { ...(facts.legal_form ? { legalForm: facts.legal_form } : {}), ...(facts.uid ? { uid: facts.uid } : {}) };
    case 'V4':
      return facts.creditor_iban ? { iban: facts.creditor_iban } : {};
    case 'Z1': {
      // The account the new Bankkonto is proposed to link to: 1020 of the chart, else the next of 1020 to 1029 no live
      // Bankkonto uses. A proposal only: the form shows it filled, a person (or an agent) may name another one.
      const free = ctx.store.db.prepare(
        `SELECT a.id FROM account a
          WHERE a.workspace_id = ? AND a.type = 'asset' AND a.archived = 0 AND a.number BETWEEN '1020' AND '1029' AND length(a.number) = 4
            AND NOT EXISTS (SELECT 1 FROM bank_account b WHERE b.workspace_id = a.workspace_id AND b.ledger_account_id = a.id AND b.archived = 0)
          ORDER BY a.number LIMIT 1`,
      ).get(ctx.workspaceId) as { id: string } | undefined;
      return free === undefined ? {} : { ledgerAccountId: free.id };
    }
    default:
      return {};
  }
}

function needsOf(list: readonly (string | readonly string[])[]): (string | string[])[] {
  return list.map((n) => (typeof n === 'string' ? n : [...n]));
}

/** The whole read. */
export function setupStatus(ctx: WorkspaceContext, input: SetupStatusInput = {}): Result<SetupStatusOk> {
  // A24 in the engine too (the registry's map asks the same): an embedder calling it directly needs the right.
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const show: SetupShow = input.show === 'all' ? 'all' : 'needed';
  const onlyArea = typeof input.area === 'string' && (SETUP_AREAS as readonly string[]).includes(input.area) ? (input.area as SetupArea) : null;

  const facts = workspaceFacts(ctx);
  const vatRegistered = facts.vat_registered === 1;
  const areas = areasOn(ctx);
  const betriebsart = betriebsartOf(areas);
  const stored = storedAnswers(ctx);
  const answers = effectiveAnswers(stored, areas, betriebsart, vatRegistered);
  const skipped = skippedInForce(ctx);
  const evidence = probeAll(ctx);
  const holds = (capability: string): boolean => ctx.capabilities.assert(capability).ok;
  const lockedSteps = new Set(Object.entries(SETUP_EVIDENCE_CAPABILITY).filter(([, cap]) => !holds(cap)).map(([id]) => id));
  const agentMode = getSetting<string>(ctx, SETUP_AGENT_MAY_ANSWER_KEY) === 'direct' ? 'direct' : 'proposal';
  // Hub judge r5: "Name und Betriebsart" stands on TILL's default only once the Betriebsart is chosen; on a blank
  // book (nobody chose its areas) it is open, like the "wählen" row in Dein Betrieb.
  const kindChosen = areasChosen(ctx);

  // --- every step's state -----------------------------------------------------------------------------------
  const state = new Map<string, SetupStepState>();
  const ev = new Map<string, SetupEvidence | null>();
  const vatStored = stored.get(VAT_QUESTION_KEY) ?? UNANSWERED;
  for (const step of SETUP_STEPS) {
    let e: SetupEvidence | null = evidence.get(step.id) ?? null;
    if (step.id === 'B7') {
      e = vatRegistered ? { value: 'registered' } : vatStored === 'yes' || vatStored === 'no' ? { value: vatStored } : null;
    }
    ev.set(step.id, e);
    if (step.unavailable === true) state.set(step.id, 'unavailable');
    else if (lockedSteps.has(step.id) && (skipped.has(step.id) || !step.relevant(answers))) state.set(step.id, 'not_relevant');
    else if (lockedSteps.has(step.id)) {
      ev.set(step.id, null);
      state.set(step.id, 'locked');
    }
    else if (skipped.has(step.id) || !step.relevant(answers)) state.set(step.id, 'not_relevant');
    else if (e !== null) state.set(step.id, 'done');
    else if (step.id === 'F1' && !kindChosen) state.set(step.id, 'open');
    else if (step.hasDefault === true) {
      state.set(step.id, 'default');
      const named = SETUP_DEFAULT_VALUES[step.id];
      if (named !== undefined) ev.set(step.id, named(ctx));
    } else state.set(step.id, 'open');
  }
  // G1 "Bereit" is derived: done once every step it needs is done or default.
  if (state.get('G1') === 'open') {
    const g1 = SETUP_STEPS.find((s) => s.id === 'G1')!;
    if (g1.needs.every((n) => state.get(n) === 'done' || state.get(n) === 'default')) state.set('G1', 'done');
  }
  const satisfied = (id: string): boolean => state.get(id) === 'done' || state.get(id) === 'default';

  // --- the outcomes -----------------------------------------------------------------------------------------
  const outcomes: SetupOutcomeStatus[] = [];
  for (const o of SETUP_OUTCOMES) {
    if (!o.relevant(answers)) continue;
    const needs = needsOf(o.needs(answers));
    const missing: (string | string[])[] = [];
    let unavailable = false;
    for (const n of needs) {
      if (typeof n === 'string') {
        if (satisfied(n)) continue;
        if (state.get(n) === 'unavailable') unavailable = true;
        missing.push(n);
      } else {
        if (n.some(satisfied)) continue;
        if (n.every((id) => state.get(id) === 'unavailable')) unavailable = true;
        missing.push(n);
      }
    }
    outcomes.push({ id: o.id, label: o.label, needs, missing, state: missing.length === 0 ? 'ready' : unavailable ? 'unavailable' : 'missing' });
  }

  // --- the steps the answer lists ----------------------------------------------------------------------------
  const steps: SetupStepStatus[] = [];
  for (const step of SETUP_STEPS) {
    const s = state.get(step.id)!;
    if (show === 'needed' && s === 'not_relevant' && !skipped.has(step.id)) continue;
    if (onlyArea !== null && step.area !== onlyArea) continue;
    const values = step.kind === 'fields' ? valuesOf(ctx, step, facts) : {};
    const missing = s === 'open' ? (step.fields ?? []).filter((f) => !(f.field in values) || values[f.field] === '').map((f) => ({ field: f.field, label: f.label, ask: f.ask })) : [];
    steps.push({
      id: step.id,
      area: step.area,
      label: step.label,
      state: s,
      evidence: ev.get(step.id) ?? null,
      skipped: skipped.has(step.id),
      needs: [...step.needs],
      unlocks: [...step.unlocks],
      kind: step.kind,
      fields: (step.fields ?? []).map((f) => ({ field: f.field, label: f.label, ask: f.ask })),
      missing,
      how: { verb: step.verb, route: step.route, agent: step.verb === 'create_backup' && agentCopyRefused(ctx) ? 'person_only' : step.agent },
      note: step.note === undefined ? null : SETUP_NOTES[step.note],
      fromMigration: step.fromMigration === true && isMover(answers),
      values,
      ...(step.id === 'F2' ? { addressVersion: addressVersion(ctx, facts.creditor_address) } : {}),
    });
  }

  // --- the area counts (always whole, whatever the filter) --------------------------------------------------
  const areaRows: SetupStatusOk['areas'] = [];
  for (const id of SETUP_AREAS) {
    const counted = SETUP_STEPS.filter((s) => s.area === id && (state.get(s.id) === 'done' || state.get(s.id) === 'default' || state.get(s.id) === 'open'));
    if (counted.length === 0 && show === 'needed') continue;
    const done = counted.filter((s) => satisfied(s.id)).length;
    areaRows.push({ id, label: SETUP_AREA_LABELS[id], done, of: counted.length, open: counted.length - done });
  }
  const openCount = SETUP_STEPS.filter((s) => state.get(s.id) === 'open').length;

  // --- the questions --------------------------------------------------------------------------------------
  // A follow-up shows only once its parent HOLDS the triggering answer, the stored one a person sees on the parent
  // (hub judge r3): an answer TILL inferred from the areas never opens a follow-up under a parent that still reads
  // wählen. The inference keeps deciding which STEPS are relevant; it never decides what the questionnaire shows.
  const shownByKey = new Map<string, boolean>();
  const questions: SetupQuestionStatus[] = SETUP_QUESTIONS.map((q) => {
    const multi = q.multi === true;
    const value = stored.get(q.key) ?? (multi ? '' : UNANSWERED);
    const answered = isAnswered(multi, value);
    const s = answered || q.personOnly === true || q.key === 'setup.source' || q.key === 'setup.bookkeeper' ? null : suggestedAnswer(q.key, areas, betriebsart);
    let shown = true;
    if (q.parent !== undefined) {
      const held = stored.get(q.parent.key) ?? UNANSWERED;
      shown = shownByKey.get(q.parent.key) !== false && q.parent.when.includes(held);
    }
    shownByKey.set(q.key, shown);
    return {
      key: q.key,
      label: q.label,
      answers: q.answers.map((a) => ({ value: a.value, label: a.label })),
      multi,
      none: q.none ?? null,
      value,
      state: answered ? 'answered' : 'open',
      suggested: s === null ? null : { value: s, from: suggestionFrom(q.key, betriebsart) },
      agent: q.personOnly === true ? 'person_only' : agentMode,
      parent: q.parent === undefined ? null : { key: q.parent.key, when: [...q.parent.when] },
      shown,
    };
  });

  // --- what an agent asked (a task on a step) and proposed (a pending settings Vorschlag) ------------------
  // Critic S1: a task's title, assignee and author are the tasks read's to show; a seat without it sees none.
  const asked = !holds(ASKED_CAPABILITY) ? [] : (ctx.store.db
    .prepare(
      `SELECT id, entity_id, title, status, assignee_user_id, created_by_user_id, created_at FROM task
        WHERE workspace_id = ? AND entity_kind = 'setup_step' AND status IN ('open', 'doing')
        ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId) as { id: string; entity_id: string; title: string; status: string; assignee_user_id: string | null; created_by_user_id: string | null; created_at: string }[]).map((r) => ({
    taskId: r.id,
    stepId: r.entity_id,
    title: r.title,
    status: r.status,
    assigneeUserId: r.assignee_user_id,
    createdByUserId: r.created_by_user_id,
    createdAt: r.created_at,
  }));

  const proposals: SetupProposal[] = [];
  const pending = ctx.store.db
    .prepare(
      `SELECT id, actor, payload_json, created_at FROM agent_action
        WHERE workspace_id = ? AND status = 'pending' AND action_tool = 'settings_set'
          AND json_extract(payload_json, '$.key') IN (${SETUP_QUESTION_KEYS.map(() => '?').join(', ')})
        ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, ...SETUP_QUESTION_KEYS) as { id: string; actor: string; payload_json: string; created_at: string }[];
  for (const r of pending) {
    try {
      const p = JSON.parse(r.payload_json) as { key: string; value: unknown };
      // Critic B1 (b): the hub confirms these in ONE click, so only keys an agent may propose ride along. A
      // person-only key (the MWST question, any human-only setting) never does; its old Vorschlag waits in the
      // Vorschläge list, where its approval is refused.
      if (settingDef(p.key)?.humanOnly === true || isPersonOnlyQuestionKey(p.key)) continue;
      proposals.push({ actionId: r.id, key: p.key, value: p.value, actor: r.actor, createdAt: r.created_at });
    } catch {
      // A payload that cannot be read is not shown as a proposal; the Vorschläge list still holds it.
    }
  }

  return ok({
    book: { betriebsart, betriebsartChosen: areasChosen(ctx), source: stored.get('setup.source') ?? UNANSWERED, mover: isMover(answers), areas: [...areas], vatRegistered },
    outcomes,
    areas: areaRows,
    steps,
    questions,
    asked,
    proposals,
    next: nextStep(state, outcomes, answers.vatLiable === 'yes' && !vatRegistered ? true : vatStored === 'yes'),
    openCount,
  });
}

/**
 * The step to suggest: an open step whose prerequisites are done, taken from the outcome with the fewest steps
 * missing (the nearest one), else the first such step in catalog order. B7 never; B8 and B9 only once a person
 * answered the MWST question yes.
 */
function nextStep(state: Map<string, SetupStepState>, outcomes: SetupOutcomeStatus[], vatAnsweredYes: boolean): string | null {
  const allowed = (id: string): boolean => {
    if (state.get(id) !== 'open') return false;
    if (id === 'B7') return false;
    if (VAT_STEP_IDS.includes(id) && !vatAnsweredYes) return false;
    const def = SETUP_STEPS.find((s) => s.id === id)!;
    return def.needs.every((n) => state.get(n) !== 'open');
  };
  const nearest = outcomes.filter((o) => o.state === 'missing').sort((a, b) => a.missing.length - b.missing.length);
  for (const o of nearest) {
    for (const m of o.missing) {
      const ids = typeof m === 'string' ? [m] : m;
      const hit = ids.find(allowed);
      if (hit !== undefined) return hit;
    }
  }
  return SETUP_STEPS.map((s) => s.id).find(allowed) ?? null;
}

/** For the test that every step is either probed or has a literal reason. */
export const SETUP_PROBE_FREE_STEPS = PROBE_FREE_STEPS;
