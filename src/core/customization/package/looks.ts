/**
 * G24 US-G24.37, the first two layers a package gained: saved VIEWS and AUTOMATION RULES (gap anpassun-5: a second
 * company starts with the views and the rules of the first).
 *
 * WHAT MAY LEAVE A BOOK. A package carries configuration, never a record. A view that filters by one customer, or a rule
 * that books on one account, names a record of this book: it would be empty or wrong in another one, so it stays and the
 * export says so (`names_a_record`). A string is a record's id when this book holds a row with that id: asked of the
 * tables, not guessed from its shape, plus every key called `...Id` with a fixed value. Nor does it carry a secret
 * (`names_a_secret`). An export shows no more than the lists do: a rule only to who may read the automations AND could have made
 * its call (`withheldCapability`), a personal view only to its owner, and only when they ask for it (`ownViews`).
 *
 * WHAT ARRIVES. A view is shared again, or personal to the person who applies the package. A rule arrives SWITCHED OFF and
 * belongs to whoever applied it, with their rights: a person switches each one on. Both are written through the very
 * functions the hand uses (`createSavedView`, `createAutomationRule`), so nothing gets in that could not be typed.
 */
import { readCapabilityForKind } from '../../access/actionCapabilities.js';
import { stampImportedRule } from '../../access/contentAuthor.js';
import { withheldCapability } from '../../automation/disclosure.js';
import { createAutomationRule, disableAutomationRule, ruleProblem, updateAutomationRule } from '../../automation/rules.js';
import type { WorkspaceContext } from '../../context.js';
import type { Result } from '../../result.js';
import { SEATED_ACTORS } from '../../access/actors.js';
import { SHIPPED_CATEGORY_IDS } from '../../hr/categories.js';
import { SET_BY_ENGINE } from '../../automation/sameRule.js';
import { readWhen } from '../../automation/when.js';
import { workspaceRowsWhere } from '../../data/portability.js';
import { tillTables } from '../../store/schemaShape.js';
import { createSavedView, updateSavedView, viewNameWord, viewProblem } from '../views.js';
import { canonicalJson } from './canonical.js';

export interface ViewSpec {
  entityKind: string;
  /** The table of the Studio it belongs to; absent: a view of the kind's list verb. */
  tableId?: string;
  name: string;
  filters: Record<string, unknown>;
  sort: unknown[];
  columns: string[];
  layout: string;
  isDefault: boolean;
  widths?: Record<string, number>;
  /** Somebody's own view: it becomes the own view of the person who applies the package. */
  personal?: true;
}

export interface RuleSpec {
  name: string;
  /** The event, and where the rule names them its days, its hour and its waiting (`automation/when.ts`). */
  trigger: Record<string, unknown>;
  condition: unknown;
  action: { tool: string; inputTemplate: Record<string, unknown> };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Two rules that do the same are one, whatever they are called and whatever they say where the engine writes itself (`sameRule.ts`). */
export const ruleMeaning = (r: RuleSpec): string => {
  const inputTemplate = Object.fromEntries(Object.entries(r.action.inputTemplate).filter(([k]) => !SET_BY_ENGINE.includes(k)));
  return canonicalJson([r.trigger, r.condition, { ...r.action, inputTemplate }]);
};
export const viewPath = (v: ViewSpec): string => `views.${v.entityKind}.${v.tableId ?? 'list'}.${v.personal === true ? 'own.' : ''}${v.name}`;
/** Two views of one table by one name, which `nameProblem` refuses to the second. */
export const viewsClash = (a: ViewSpec, b: ViewSpec): boolean =>
  a.tableId !== undefined && a.tableId === b.tableId && a.entityKind === b.entityKind && viewNameWord(a.name) === viewNameWord(b.name);
export const rulePath = (r: RuleSpec): string => `automations.${r.name}`;

/** No widths and none set are one thing, so a view without them compares equal and clears those of the view it changes. */
const widthsOf = (widths: Record<string, number> | undefined): { widths?: Record<string, number> } => (widths === undefined || Object.keys(widths).length === 0 ? {} : { widths });

/** The time as the engine stores it (weekdays in order, empty values gone); what does not fit stays as sent and is refused by the plan. */
function triggerOf(trigger: Record<string, unknown>): Record<string, unknown> {
  const when = readWhen(trigger.event as string, trigger);
  return 'refusal' in when ? trigger : { event: trigger.event, ...(when.json === null ? {} : (JSON.parse(when.json) as Record<string, unknown>)) };
}

/** The layer as sent, or why it is none. Meaning is judged by the plan (`viewProblem`, `ruleProblem`), as by hand. */
export function readViews(raw: unknown): ViewSpec[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ViewSpec[] = [];
  for (const v of raw as unknown[]) {
    if (!isObject(v) || typeof v.entityKind !== 'string' || typeof v.name !== 'string') return null;
    if ((v.tableId !== undefined && typeof v.tableId !== 'string') || (v.widths !== undefined && !isObject(v.widths))) return null;
    if (!isObject(v.filters ?? {}) || !Array.isArray(v.sort ?? []) || !Array.isArray(v.columns ?? []) || typeof (v.layout ?? 'table') !== 'string') return null;
    const spec: ViewSpec = {
      entityKind: v.entityKind,
      ...(v.tableId !== undefined ? { tableId: v.tableId as string } : {}),
      name: v.name,
      filters: (v.filters ?? {}) as Record<string, unknown>,
      sort: (v.sort ?? []) as unknown[],
      columns: (v.columns ?? []) as string[],
      layout: (v.layout ?? 'table') as string,
      isDefault: v.isDefault === true,
      ...widthsOf(v.widths as Record<string, number> | undefined),
      ...(v.personal === true ? { personal: true as const } : {}),
    };
    if (!out.some((o) => viewPath(o) === viewPath(spec))) out.push(spec);
  }
  return out;
}

export function readRules(raw: unknown): RuleSpec[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RuleSpec[] = [];
  for (const r of raw as unknown[]) {
    if (!isObject(r) || typeof r.name !== 'string' || !isObject(r.trigger) || typeof r.trigger.event !== 'string') return null;
    if (!isObject(r.action) || typeof r.action.tool !== 'string' || !isObject(r.action.inputTemplate ?? {})) return null;
    const spec: RuleSpec = { name: r.name, trigger: triggerOf(r.trigger), condition: r.condition ?? null, action: { tool: r.action.tool, inputTemplate: (r.action.inputTemplate ?? {}) as Record<string, unknown> } };
    if (!out.some((o) => ruleMeaning(o) === ruleMeaning(spec))) out.push(spec);
  }
  return out;
}

// --- what this book holds -----------------------------------------------------------------------------------

export interface HeldView {
  readonly id: string;
  readonly spec: ViewSpec;
}
export interface HeldRule {
  readonly id: string;
  readonly enabled: boolean;
  readonly spec: RuleSpec;
}

interface ViewRow { id: string; entity_kind: string; name: string; owner_actor: string | null; filters: string; sort: string; columns: string; layout: string; is_default: number; table_id: string | null; widths: string | null }

/** The shared views and this person's own, of the kinds they may read: what `list_saved_views` shows them. */
export function heldViews(ctx: WorkspaceContext): HeldView[] {
  const rows = ctx.store.db
    .prepare('SELECT * FROM saved_view WHERE workspace_id = ? AND (owner_actor IS NULL OR owner_actor = ?) ORDER BY entity_kind, table_id, name, id')
    .all(ctx.workspaceId, ctx.actor) as ViewRow[];
  const mayRead = (kind: string): boolean => ctx.capabilities.assert(readCapabilityForKind(kind)).ok;
  return rows.filter((r) => mayRead(r.entity_kind)).map((r) => ({
    id: r.id,
    spec: {
      entityKind: r.entity_kind,
      ...(r.table_id !== null ? { tableId: r.table_id } : {}),
      name: r.name,
      filters: JSON.parse(r.filters) as Record<string, unknown>,
      sort: JSON.parse(r.sort) as unknown[],
      columns: JSON.parse(r.columns) as string[],
      layout: r.layout,
      isDefault: r.is_default === 1,
      ...widthsOf(r.widths === null ? undefined : (JSON.parse(r.widths) as Record<string, number>)),
      ...(r.owner_actor !== null ? { personal: true as const } : {}),
    },
  }));
}

interface RuleRow { id: string; name: string; trigger_event: string; trigger_at: string | null; condition: string; action_tool: string; action_input: string; enabled: number }

/**
 * The rules this person may read in full, and the names of those they may not. The seeds every company is born with
 * (`builtin:`) are no configuration of this one: they are asked for apart (`shipped`). `left` stays empty for who may not see the automations at all.
 */
export function heldRules(ctx: WorkspaceContext, shipped = false): { held: HeldRule[]; left: string[] } {
  if (!ctx.capabilities.assert('read_automations').ok) return { held: [], left: [] };
  const rows = ctx.store.db
    .prepare("SELECT id, name, trigger_event, trigger_at, condition, action_tool, action_input, enabled FROM automation_rule WHERE workspace_id = ? AND archived = 0 AND (id LIKE 'builtin:%') = ? ORDER BY created_at, id")
    .all(ctx.workspaceId, shipped ? 1 : 0) as RuleRow[];
  const held: HeldRule[] = [];
  const left: string[] = [];
  for (const r of rows) {
    try {
      const inputTemplate = JSON.parse(r.action_input) as Record<string, unknown>;
      if (withheldCapability(ctx, r.action_tool, inputTemplate) !== undefined) {
        left.push(r.name);
        continue;
      }
      const at = r.trigger_at === null ? {} : (JSON.parse(r.trigger_at) as Record<string, unknown>);
      held.push({ id: r.id, enabled: r.enabled === 1, spec: { name: r.name, trigger: { event: r.trigger_event, ...at }, condition: JSON.parse(r.condition) as unknown, action: { tool: r.action_tool, inputTemplate } } });
    } catch {
      left.push(r.name);
    }
  }
  return { held, left };
}

// --- what may leave ------------------------------------------------------------------------------------------

/**
 * Placeholders are filled from the event of the book the rule runs in. True when the text holds two opening braces,
 * then no closing brace, then two closing ones. A plain scan, linear in the length of the text: every opening pair
 * before the same closing brace shares that brace, so the scan goes on behind it and reads no place twice.
 */
export function hasPlaceholder(text: string): boolean {
  let from = 0;
  for (;;) {
    const open = text.indexOf('{{', from);
    if (open < 0) return false;
    const close = text.indexOf('}', open + 2);
    if (close < 0) return false;
    if (text[close + 1] === '}') return true;
    from = close + 1;
  }
}
const SECRET_KEY = /(token|secret|password|passwort|passphrase|api_?key|private_?key)$/i;

/** Every fixed text in a value, with the key it stands under; the keys of an object are texts too. */
function texts(value: unknown, key: string, into: { key: string; text: string }[]): { key: string; text: string }[] {
  if (typeof value === 'string') into.push({ key, text: value });
  else if (Array.isArray(value)) for (const v of value) texts(v, key, into);
  else if (isObject(value)) for (const [k, v] of Object.entries(value)) {
    into.push({ key: '', text: k });
    texts(v, k, into);
  }
  return into;
}

/**
 * Does this BOOK hold a row called `text`? Asked of every table with an `id`, so an account, a contact or a member all
 * answer, and of this company's rows alone, the way a backup finds them: an export says nothing about another one's ids.
 */
function isRecordId(ctx: WorkspaceContext): (text: string) => boolean {
  const { db } = ctx.store;
  const hasId = (table: string): boolean =>
    (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[]).some((c) => c.name === 'id' && c.type === 'TEXT');
  const asked = tillTables(db).filter(hasId).map((name) => {
    const own = name === 'user' ? { clause: 'id IN (SELECT user_id FROM workspace_member WHERE workspace_id = ?)', params: [ctx.workspaceId] } : workspaceRowsWhere(db, name, ctx.workspaceId);
    return { ask: db.prepare(`SELECT 1 FROM "${name.replace(/"/g, '""')}" WHERE id = ? AND (${own.clause}) LIMIT 1`), params: own.params };
  });
  const known = new Map<string, boolean>();
  return (text) => {
    if (text.length === 0 || text.length > 200 || SHIPPED_IDS.has(text)) return false;
    let found = known.get(text);
    if (found === undefined) {
      found = text === ctx.workspaceId || asked.some(({ ask, params }) => ask.get(text, ...params) !== undefined);
      known.set(text, found);
    }
    return found;
  };
}

/** Ids TILL gives out itself, the same in every company: the two local seats and the expense categories it ships. */
const SHIPPED_IDS: ReadonlySet<string> = new Set([...SEATED_ACTORS, ...SHIPPED_CATEGORY_IDS]);

/** The longest id in parts: `<kind>_<uuid>` has five, and room for a composed one. */
const ID_PARTS = 9;

/**
 * The text whole, and every stretch of it that could be an id. TILL names a row `<kind>_<number or uuid>` (`core/ids.ts`), so a
 * stretch begins with a part that holds `_` and has a digit; `:` and `-` stand inside an id and beside one.
 */
function* stretches(text: string): Generator<string> {
  yield text;
  for (const word of text.split(/[^A-Za-z0-9_:-]+/)) {
    const parts = word.split(/([:-])/);
    for (let from = 0; from < parts.length; from += 2) {
      if (!parts[from]?.includes('_')) continue;
      for (let to = from; to < parts.length && to < from + 2 * ID_PARTS; to += 2) {
        const stretch = parts.slice(from, to + 1).join('');
        if (/\d/.test(stretch)) yield stretch;
      }
    }
  }
}

function reasonToStay(parts: unknown, isId: (text: string) => boolean): string | null {
  for (const { key, text } of texts(parts, '', [])) {
    // An id can stand in the middle of a title, beside a placeholder.
    for (const stretch of stretches(text)) if (isId(stretch)) return 'names_a_record';
    if (text === '' || hasPlaceholder(text)) continue;
    if (SECRET_KEY.test(key)) return 'names_a_secret';
    if (/(^|[a-z_])(Id|Ids|_id|_ids)$/.test(key) || key === 'id') {
      if (!SHIPPED_IDS.has(text)) return 'names_a_record';
    }
  }
  return null;
}

/** The two layers of an export, and what stayed behind with its reason. */
export function exportLooks(ctx: WorkspaceContext, ownViews: boolean): { views: ViewSpec[]; automations: RuleSpec[]; skipped: { path: string; why: string }[] } {
  const isId = isRecordId(ctx);
  const skipped: { path: string; why: string }[] = [];
  const views: ViewSpec[] = [];
  // The shared ones first: an own view by the name of a shared one on the same table is the one that stays behind.
  const held = heldViews(ctx).sort((a, b) => Number(a.spec.personal === true) - Number(b.spec.personal === true));
  for (const { spec } of held) {
    if (spec.personal === true && !ownViews) continue;
    const why = viewProblem(spec) !== undefined ? 'value_no_longer_fits' : reasonToStay([spec.name, spec.filters, spec.sort], isId);
    if (why !== null) skipped.push({ path: viewPath(spec), why });
    else if (views.some((v) => viewsClash(v, spec))) skipped.push({ path: viewPath(spec), why: 'name_taken' });
    else if (!views.some((v) => viewPath(v) === viewPath(spec))) views.push(spec);
  }
  const { held: rules, left } = heldRules(ctx);
  for (const name of left) skipped.push({ path: `automations.${name}`, why: 'no_right_to_read' });
  const automations: RuleSpec[] = [];
  for (const { spec } of rules) {
    // A rule this build would not take by hand (an action since forbidden to rules) does not travel either.
    const why = ruleProblem(ctx, spec) !== undefined ? 'rule' : reasonToStay([spec.name, spec.condition, spec.action.inputTemplate], isId);
    if (why !== null) skipped.push({ path: rulePath(spec), why });
    else if (!automations.some((r) => ruleMeaning(r) === ruleMeaning(spec))) automations.push(spec);
  }
  return { views, automations, skipped };
}

// --- what arrives --------------------------------------------------------------------------------------------

export const viewInput = (v: ViewSpec): Parameters<typeof createSavedView>[1] => ({
  entityKind: v.entityKind,
  name: v.name,
  filters: v.filters,
  sort: v.sort,
  columns: v.columns,
  layout: v.layout,
  shared: v.personal !== true,
  isDefault: v.isDefault,
  ...(v.tableId !== undefined ? { tableId: v.tableId } : {}),
  ...(v.widths !== undefined ? { widths: v.widths } : {}),
});

export const viewPatch = (v: ViewSpec): Parameters<typeof updateSavedView>[1]['patch'] => ({
  filters: v.filters,
  sort: v.sort,
  columns: v.columns,
  layout: v.layout,
  isDefault: v.isDefault,
  ...(v.tableId !== undefined ? { widths: v.widths ?? {} } : {}),
});

export const ruleInput = (r: RuleSpec): Parameters<typeof createAutomationRule>[1] => ({ name: r.name, trigger: r.trigger as { event: string }, condition: r.condition, action: r.action, enabled: false });

/** Every key of the time is named, so a day the package does not name goes. */
export const rulePatch = (r: RuleSpec): Record<string, unknown> => ({ trigger: { weekdays: null, monthDay: null, time: null, afterDays: null, ...r.trigger }, condition: r.condition, action: r.action });

export function writeView(ctx: WorkspaceContext, spec: ViewSpec, id: string | null): Result {
  return id === null ? createSavedView(ctx, viewInput(spec)) : updateSavedView(ctx, { viewId: id, patch: viewPatch(spec) });
}

/** A changed rule is switched off with the change, as a new one arrives: nobody of this company has read it yet. */
export function writeRule(ctx: WorkspaceContext, spec: RuleSpec, id: string | null): Result {
  let written: Result;
  if (id === null) written = createAutomationRule(ctx, ruleInput(spec));
  else {
    const off = disableAutomationRule(ctx, { ruleId: id });
    written = off.ok ? updateAutomationRule(ctx, { ruleId: id, patch: rulePatch(spec) }, true) : off;
  }
  if (written.ok) stampImportedRule(ctx, (written.rule as { ruleId: string }).ruleId);
  return written;
}
