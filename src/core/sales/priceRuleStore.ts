/**
 * D04.4a (spec §4.2, §4.9): PRICE RULES AS DRAFTS, and the one writer of their tables.
 *
 * A draft prices nothing: no document, no list and no deal reads these tables, only `price_explain` when its caller
 * names the draft (`priceRuleTry.ts`). So a draft may be unfinished, is changed in place and may be dropped.
 *  - SAID, NEVER ASSUMED. «Everybody» and «everything» are stored as such. A side without a value and without that
 *    mark is `open`, and so is one whose value is gone: a rule must never widen because something was deleted.
 *  - WHO WROTE WHAT is kept from the first write on (`price_rule_edit`): when rules start (D04.4b), nobody who wrote on
 *    one may be its second person.
 *  - `seq` is the age of a rule. Ids are random and two rules can be of one day.
 * `test/sales/price-rule-drafts.test.mjs` walks the sources: no other file writes these tables. §H-TENANT everywhere.
 */
import { containsText } from '../search/contains.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { CURRENCIES } from '../setup/enums.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { bookToday } from './documentNumbering.js';
import { keyedPriceAct } from './priceLists.js';
import { RULE_KINDS, RULE_STEPS, type RuleKind, type RuleStep } from './priceRuleMath.js';
import { segmentsInUse, segmentKey } from './segmentLists.js';

export const WHO_AXES = ['contact', 'segment'] as const;
export const WHAT_AXES = ['item', 'category', 'price_group', 'discount_group', 'supplier'] as const;
/** Axes the table can hold and no slice reads yet. */
const LATER_AXES = ['channel', 'warehouse', 'project', 'contract'];
const LATER_STEPS = ['hand', 'round', 'order', 'fee', 'lowest'];
export const PRICE_RULE_MAX_SCALE = 20;
export const PRICE_RULE_MAX_VALUES = 500;
const BP_MIN = -10_000;
const BP_MAX = 100_000;

export type RuleSide = 'who' | 'what' | 'except';
export interface AxisValue {
  axis: string;
  value: string;
}
export interface ScaleRow {
  /** Thousandths of the scale's unit; it counts from here on. */
  from: number;
  valueMinor?: number;
  valueBp?: number;
}

export interface PriceRuleInput {
  id?: string;
  rev?: number;
  name?: string | null;
  step?: string | null;
  kind?: string | null;
  valueMinor?: number | null;
  valueBp?: number | null;
  currency?: string | null;
  unit?: string | null;
  whoAll?: boolean;
  who?: AxisValue[] | null;
  whatAll?: boolean;
  what?: AxisValue[] | null;
  except?: AxisValue[] | null;
  where?: unknown;
  scale?: { unit?: string | null; rows?: ScaleRow[]; of?: string; scope?: string; graduated?: boolean } | null;
  validFrom?: string | null;
  validTo?: string | null;
  net?: boolean;
  alsoOnNet?: boolean;
  idempotencyKey?: string;
}

/** What a rule is stored as. `draft` prices nothing; from piece B of §4.11 on the others come from its start. */
export type StoredRuleState = 'draft' | 'waiting' | 'live' | 'rejected' | 'withdrawn';
/** What a rule is shown as: a stored `live` is read against today. */
export const SHOWN_RULE_STATES = ['draft', 'waiting', 'planned', 'live', 'over', 'rejected', 'withdrawn'] as const;
export type ShownRuleState = (typeof SHOWN_RULE_STATES)[number];

/** A stored rule. `open`: what a draft still needs. `empty`: a group or segment nobody carries any more. */
export interface PriceRuleDraft {
  id: string;
  seq: number;
  rev: number;
  state: StoredRuleState;
  name: string | null;
  step: RuleStep | null;
  kind: RuleKind | null;
  valueMinor: number | null;
  valueBp: number | null;
  currency: string | null;
  unit: string | null;
  whoAll: boolean;
  who: AxisValue[];
  whatAll: boolean;
  what: AxisValue[];
  except: AxisValue[];
  scale: { unit: string | null; rows: ScaleRow[] } | null;
  validFrom: string | null;
  validTo: string | null;
  net: boolean;
  alsoOnNet: boolean;
  createdBy: string | null;
  createdAt: string;
  open: string[];
  gone?: (AxisValue & { side: RuleSide })[];
  empty?: (AxisValue & { side: RuleSide })[];
  actsOnOwnPrice?: true;
  // Who did what with a rule that is no draft any more, each only where it happened.
  startedBy?: string;
  startedAt?: string;
  decidedBy?: string;
  decidedAt?: string;
  stoppedBy?: string;
  stoppedAt?: string;
  stopReason?: string;
  closeRequestedBy?: string;
  closeRequestedAt?: string;
  closeLastDay?: string;
  closeWithdraw?: true;
}

interface RuleRow {
  id: string;
  seq: number;
  rev: number;
  state: string;
  name: string | null;
  step: string | null;
  kind: string | null;
  value_minor: number | null;
  value_bp: number | null;
  currency: string | null;
  unit: string | null;
  who_all: number;
  what_all: number;
  scale_unit: string | null;
  valid_from: string | null;
  valid_to: string | null;
  net: number;
  also_on_net: number;
  created_by: string | null;
  created_at: string;
  started_by: string | null;
  started_at: string | null;
  decided_by: string | null;
  decided_at: string | null;
  stopped_by: string | null;
  stopped_at: string | null;
  stop_reason: string | null;
  close_requested_by: string | null;
  close_requested_at: string | null;
  close_last_day: string | null;
  close_withdraw: number | null;
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function priceRulesOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'items.price.rules') === 'on';
}
const switchedOff = (): Result => err('setting_off', { setting: 'items.price.rules' });

// --- What a value names ------------------------------------------------------------------------------

const TABLE_OF: Record<string, string> = { contact: 'contact', supplier: 'contact', item: 'item', category: 'item_category' };
const GROUP_COLUMN: Record<string, string> = { price_group: 'price_group', discount_group: 'discount_group' };

/** Whether something in this book answers to the value now. */
function carried(ctx: WorkspaceContext, v: AxisValue, segments: () => Set<string>): boolean {
  const table = TABLE_OF[v.axis];
  if (table !== undefined) return ctx.store.db.prepare(`SELECT 1 AS x FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, v.value) !== undefined;
  if (v.axis === 'segment') return segments().has(segmentKey(v.value));
  return ctx.store.db.prepare(`SELECT 1 AS x FROM item WHERE workspace_id = ? AND ${GROUP_COLUMN[v.axis] as string} = ? LIMIT 1`).get(ctx.workspaceId, v.value) !== undefined;
}

/** Up to five things of this book the caller may have meant: ids by their name, groups and segments by their word. */
function near(ctx: WorkspaceContext, v: AxisValue, segments: () => Set<string>): unknown[] {
  const wanted = v.value.trim().toLowerCase();
  const alike = (s: string): boolean => containsText(s.toLowerCase(), wanted) || containsText(wanted, s.toLowerCase()) || s.toLowerCase().slice(0, 3) === wanted.slice(0, 3);
  const table = TABLE_OF[v.axis];
  if (table !== undefined) {
    return (ctx.store.db.prepare(`SELECT id, name FROM ${table} WHERE workspace_id = ? ORDER BY name, id`).all(ctx.workspaceId) as { id: string; name: string | null }[])
      .filter((r) => text(r.name) && alike(r.name))
      .slice(0, 5);
  }
  const words = v.axis === 'segment'
    ? [...segments()]
    : (ctx.store.db.prepare(`SELECT DISTINCT ${GROUP_COLUMN[v.axis] as string} AS g FROM item WHERE workspace_id = ? ORDER BY 1`).all(ctx.workspaceId) as { g: string | null }[]).map((r) => r.g).filter(text);
  return words.filter(alike).slice(0, 5);
}

function memoSegments(ctx: WorkspaceContext): () => Set<string> {
  let found: Set<string> | undefined;
  return () => (found ??= segmentsInUse(ctx));
}

// --- Reading -----------------------------------------------------------------------------------------

const COLUMNS = 'id, seq, rev, state, name, step, kind, value_minor, value_bp, currency, unit, who_all, what_all, scale_unit, valid_from, valid_to, net, also_on_net, created_by, created_at, started_by, started_at, decided_by, decided_at, stopped_by, stopped_at, stop_reason, close_requested_by, close_requested_at, close_last_day, close_withdraw';

function view(ctx: WorkspaceContext, r: RuleRow, segments: () => Set<string>): PriceRuleDraft {
  const axes = ctx.store.db
    .prepare('SELECT side, axis, value FROM price_rule_axis WHERE workspace_id = ? AND rule_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, r.id) as unknown as (AxisValue & { side: RuleSide })[];
  const rows = (ctx.store.db.prepare('SELECT from_value, value_minor, value_bp FROM price_rule_scale WHERE workspace_id = ? AND rule_id = ? ORDER BY from_value').all(ctx.workspaceId, r.id) as { from_value: number; value_minor: number | null; value_bp: number | null }[])
    .map((x) => ({ from: x.from_value, ...(x.value_minor !== null ? { valueMinor: x.value_minor } : {}), ...(x.value_bp !== null ? { valueBp: x.value_bp } : {}) }));
  const side = (s: RuleSide): AxisValue[] => axes.filter((a) => a.side === s).map(({ axis, value }) => ({ axis, value }));
  const missing = axes.filter((a) => !carried(ctx, a, segments));
  const gone = missing.filter((a) => TABLE_OF[a.axis] !== undefined);
  const empty = missing.filter((a) => TABLE_OF[a.axis] === undefined);
  const [who, what] = [side('who'), side('what')];
  const open: string[] = [];
  if (!text(r.name) && r.state === 'draft') open.push('name');
  if (r.step === null) open.push('step');
  if (r.kind === null) open.push('kind');
  if (rows.length === 0 && r.value_minor === null && r.value_bp === null) open.push('value');
  if (r.kind !== null && r.kind !== 'percent' && r.currency === null) open.push('currency');
  if (r.who_all !== 1 && who.length === 0) open.push('who');
  if (r.what_all !== 1 && what.length === 0) open.push('what');
  if (gone.length > 0 && r.state === 'draft') open.push('value_gone');
  return {
    id: r.id,
    seq: r.seq,
    rev: r.rev,
    state: r.state as StoredRuleState,
    name: r.name,
    step: r.step as RuleStep | null,
    kind: r.kind as RuleKind | null,
    valueMinor: r.value_minor,
    valueBp: r.value_bp,
    currency: r.currency,
    unit: r.unit,
    whoAll: r.who_all === 1,
    who,
    whatAll: r.what_all === 1,
    what,
    except: side('except'),
    scale: rows.length === 0 ? null : { unit: r.scale_unit, rows },
    validFrom: r.valid_from,
    validTo: r.valid_to,
    net: r.net === 1,
    alsoOnNet: r.also_on_net === 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
    open,
    ...(gone.length > 0 ? { gone } : {}),
    ...(empty.length > 0 ? { empty } : {}),
    ...(r.step === 'discount' && who.length > 0 ? { actsOnOwnPrice: true as const } : {}),
    ...(r.started_by !== null ? { startedBy: r.started_by } : {}),
    ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
    ...(r.decided_by !== null ? { decidedBy: r.decided_by } : {}),
    ...(r.decided_at !== null ? { decidedAt: r.decided_at } : {}),
    ...(r.stopped_by !== null ? { stoppedBy: r.stopped_by } : {}),
    ...(r.stopped_at !== null ? { stoppedAt: r.stopped_at } : {}),
    ...(r.stop_reason !== null ? { stopReason: r.stop_reason } : {}),
    ...(r.close_requested_by !== null ? { closeRequestedBy: r.close_requested_by } : {}),
    ...(r.close_requested_at !== null ? { closeRequestedAt: r.close_requested_at } : {}),
    ...(r.close_last_day !== null ? { closeLastDay: r.close_last_day } : {}),
    ...(r.close_withdraw === 1 ? { closeWithdraw: true as const } : {}),
  };
}

/**
 * A rule as a person reads it: `live` is planned before its first day and over after its last. One stopped before its
 * first day has its last day before the first (§4.11 rule 6): it never acts, so it is over, not planned.
 */
export function shownRule(rule: PriceRuleDraft, today: string): Omit<PriceRuleDraft, 'state'> & { state: ShownRuleState } {
  if (rule.state !== 'live') return { ...rule, state: rule.state };
  const { validFrom, validTo } = rule;
  const over = validTo !== null && (validTo < today || (validFrom !== null && validTo < validFrom));
  return { ...rule, state: over ? 'over' : validFrom !== null && validFrom > today ? 'planned' : 'live' };
}

function rowOf(ctx: WorkspaceContext, id: string): RuleRow | undefined {
  return ctx.store.db.prepare(`SELECT ${COLUMNS} FROM price_rule WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as RuleRow | undefined;
}

export function readPriceRule(ctx: WorkspaceContext, id: string): PriceRuleDraft | undefined {
  const row = rowOf(ctx, id);
  return row === undefined ? undefined : view(ctx, row, memoSegments(ctx));
}

/** Every rule of the book that is no draft, oldest first. */
export function listStartedRules(ctx: WorkspaceContext): PriceRuleDraft[] {
  const segments = memoSegments(ctx);
  return (ctx.store.db.prepare(`SELECT ${COLUMNS} FROM price_rule WHERE workspace_id = ? AND state <> 'draft' ORDER BY seq`).all(ctx.workspaceId) as unknown as RuleRow[]).map((r) => view(ctx, r, segments));
}

/** Every draft of the book, oldest first. */
export function listPriceRuleDrafts(ctx: WorkspaceContext): PriceRuleDraft[] {
  const segments = memoSegments(ctx);
  return (ctx.store.db.prepare(`SELECT ${COLUMNS} FROM price_rule WHERE workspace_id = ? AND state = 'draft' ORDER BY seq`).all(ctx.workspaceId) as unknown as RuleRow[]).map((r) => view(ctx, r, segments));
}

/** `price_rules_get`: one rule, and who wrote what on it. */
export function getPriceRule(ctx: WorkspaceContext, input: { id: string }): Result {
  if (!priceRulesOn(ctx)) return switchedOff();
  if (!text(input.id)) return err('invalid_input', { field: 'id' });
  const rule = readPriceRule(ctx, input.id);
  if (rule === undefined) return err('not_found', { ruleId: input.id });
  const edits = ctx.store.db
    .prepare('SELECT rev, actor, at, change_json FROM price_rule_edit WHERE workspace_id = ? AND rule_id = ? ORDER BY rev')
    .all(ctx.workspaceId, input.id) as { rev: number; actor: string; at: string; change_json: string }[];
  return ok({ rule: shownRule(rule, bookToday(ctx)), edits: edits.map((e) => ({ rev: e.rev, actor: e.actor, at: e.at, change: JSON.parse(e.change_json) as unknown })) });
}

// --- Writing -----------------------------------------------------------------------------------------

const FIELDS = new Set(['id', 'rev', 'name', 'step', 'kind', 'valueMinor', 'valueBp', 'currency', 'unit', 'whoAll', 'who', 'whatAll', 'what', 'except', 'where', 'scale', 'validFrom', 'validTo', 'net', 'alsoOnNet', 'idempotencyKey']);

/** What the rule says after this write, before it is stored. */
type Merged = Omit<PriceRuleDraft, 'id' | 'seq' | 'rev' | 'state' | 'createdBy' | 'createdAt' | 'open' | 'gone' | 'empty' | 'actsOnOwnPrice'>;
const EMPTY: Merged = {
  name: null, step: null, kind: null, valueMinor: null, valueBp: null, currency: null, unit: null, whoAll: false, who: [], whatAll: false, what: [], except: [],
  scale: null, validFrom: null, validTo: null, net: false, alsoOnNet: false,
};

function readSide(ctx: WorkspaceContext, side: RuleSide, raw: unknown, before: readonly AxisValue[], segments: () => Set<string>): AxisValue[] | Result {
  if (raw === null) return [];
  if (!Array.isArray(raw)) return err('invalid_input', { field: side });
  if (raw.length > PRICE_RULE_MAX_VALUES) return err('price_rule_too_many_values', { field: side, max: PRICE_RULE_MAX_VALUES });
  const allowed: readonly string[] = side === 'who' ? WHO_AXES : WHAT_AXES;
  const out: AxisValue[] = [];
  for (const entry of raw as unknown[]) {
    const v = entry as Partial<AxisValue> | null;
    if (typeof v !== 'object' || v === null || !text(v.axis) || !text(v.value)) return err('invalid_input', { field: side });
    if (!allowed.includes(v.axis)) {
      const elsewhere = [...WHO_AXES, ...WHAT_AXES, ...LATER_AXES].includes(v.axis);
      return elsewhere ? err('price_rule_axis_not_built', { field: side, axis: v.axis, allowed }) : err('invalid_input', { field: side, axis: v.axis, allowed });
    }
    const value: AxisValue = { axis: v.axis, value: v.value };
    const has = (list: readonly AxisValue[]): boolean => list.some((x) => x.axis === value.axis && x.value === value.value);
    if (has(out)) continue;
    // What the draft names already may stay, also when it is gone meanwhile: it then reads as `open`.
    if (!has(before) && !carried(ctx, value, segments)) return err('price_rule_value_unknown', { field: side, ...value, near: near(ctx, value, segments) });
    out.push(value);
  }
  return out;
}

const refusal = (v: unknown): v is Result => typeof v === 'object' && v !== null && 'ok' in v;

/** The amount or percent of a rule or of one row of its scale: the right one for the kind, in its range and direction. */
function valueFault(kind: RuleKind | null, step: RuleStep | null, v: { valueMinor?: number | null; valueBp?: number | null }, where: Record<string, unknown>): Result | undefined {
  const { valueMinor = null, valueBp = null } = v;
  const bad = (field: string, reason: string): Result => err('invalid_input', { field, reason, ...where });
  if (valueMinor !== null && !Number.isSafeInteger(valueMinor)) return bad('valueMinor', 'whole Rappen');
  if (valueBp !== null && (!Number.isSafeInteger(valueBp) || valueBp < BP_MIN || valueBp > BP_MAX)) return bad('valueBp', `basis points from ${BP_MIN} to ${BP_MAX}`);
  if (valueMinor !== null && valueBp !== null) return bad('valueBp', 'either valueMinor or valueBp');
  if (kind === null) return undefined;
  if (kind === 'percent' && valueMinor !== null) return bad('valueMinor', 'a percent is stated in valueBp');
  if (kind !== 'percent' && valueBp !== null) return bad('valueBp', 'an amount or a price is stated in valueMinor');
  const field = kind === 'percent' ? 'valueBp' : 'valueMinor';
  const value = kind === 'percent' ? valueBp : valueMinor;
  if (value === null) return undefined;
  if (kind === 'price') return value < 0 ? bad(field, 'a price is 0 or more') : undefined;
  if (step === 'surcharge') return value <= 0 ? bad(field, 'a surcharge is above 0') : undefined;
  if (step !== null) return value >= 0 ? bad(field, 'a discount is below 0') : undefined;
  return value === 0 ? bad(field, 'not 0') : undefined;
}

function readScale(raw: PriceRuleInput['scale']): Merged['scale'] | Result {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return err('invalid_input', { field: 'scale' });
  for (const field of Object.keys(raw)) if (!['unit', 'rows', 'of', 'scope', 'graduated'].includes(field)) return err('invalid_input', { field: `scale.${field}`, reason: 'unknown_field' });
  if ((raw.of !== undefined && raw.of !== 'qty') || (raw.scope !== undefined && raw.scope !== 'line') || raw.graduated === true) {
    return err('price_rule_scale_not_built', { reason: 'by quantity on one line, the whole quantity at the row it reaches' });
  }
  if (raw.unit !== undefined && raw.unit !== null && !text(raw.unit)) return err('invalid_input', { field: 'scale.unit' });
  if (!Array.isArray(raw.rows)) return err('invalid_input', { field: 'scale.rows' });
  if (raw.rows.length === 0) return null;
  if (raw.rows.length > PRICE_RULE_MAX_SCALE) return err('invalid_input', { field: 'scale.rows', max: PRICE_RULE_MAX_SCALE });
  const rows: ScaleRow[] = [];
  for (const [i, r] of raw.rows.entries()) {
    if (typeof r !== 'object' || r === null || !Number.isSafeInteger(r.from) || r.from <= 0) return err('invalid_input', { field: 'scale.rows', row: i, reason: 'from is a quantity above 0, in thousandths' });
    if (rows.some((x) => x.from === r.from)) return err('invalid_input', { field: 'scale.rows', row: i, reason: 'two rows from one quantity' });
    const values = Object.entries(r).filter(([k, v]) => k !== 'from' && v !== undefined && v !== null);
    if (values.length !== 1 || !['valueMinor', 'valueBp'].includes((values[0] as [string, unknown])[0])) return err('invalid_input', { field: 'scale.rows', row: i, reason: 'from and one of valueMinor or valueBp in each row' });
    // Its range and direction are checked with the rule's own value (`valueFault`).
    rows.push({ from: r.from, ...Object.fromEntries(values) });
  }
  return { unit: raw.unit?.trim() ?? null, rows: rows.sort((a, b) => a.from - b.from) };
}

/** The draft as it would stand after this write, or the first thing that cannot be. */
function merge(ctx: WorkspaceContext, before: Merged, input: PriceRuleInput): Merged | Result {
  const next: Merged = { ...before };
  const given = (k: keyof PriceRuleInput): boolean => input[k] !== undefined;
  const segments = memoSegments(ctx);

  if (given('where') && !(Array.isArray(input.where) && input.where.length === 0) && input.where !== null) return err('price_rule_axis_not_built', { field: 'where' });
  for (const k of ['name', 'currency', 'unit'] as const) {
    if (!given(k)) continue;
    if (input[k] !== null && !text(input[k])) return err('invalid_input', { field: k });
    next[k] = input[k] === null ? null : (input[k] as string).trim();
  }
  if (next.name !== null && next.name.length > 120) return err('invalid_input', { field: 'name', max: 120 });
  if (given('currency') && next.currency !== null && !CURRENCIES.has(next.currency)) return err('invalid_input', { field: 'currency' });
  for (const k of ['whoAll', 'whatAll', 'net', 'alsoOnNet'] as const) {
    if (!given(k)) continue;
    if (typeof input[k] !== 'boolean') return err('invalid_input', { field: k });
    next[k] = input[k] as boolean;
  }

  if (given('step')) {
    const step = input.step ?? null;
    if (step === 'base') return err('price_rule_base_in_list', { use: 'price_lists_set_price' });
    if (step !== null && LATER_STEPS.includes(step)) return err('price_rule_kind_not_built', { step, allowed: RULE_STEPS });
    if (step !== null && !(RULE_STEPS as readonly string[]).includes(step)) return err('invalid_input', { field: 'step', allowed: RULE_STEPS });
    next.step = step as RuleStep | null;
  }
  if (given('kind')) {
    const kind = input.kind ?? null;
    if (kind !== null && !text(kind)) return err('invalid_input', { field: 'kind', allowed: RULE_KINDS });
    if (kind === 'lump' || kind === 'margin') return err('price_rule_kind_misplaced', { kind, step: next.step, allowed: RULE_KINDS });
    if (kind !== null && !(RULE_KINDS as readonly string[]).includes(kind)) return err('price_rule_kind_not_built', { kind, allowed: RULE_KINDS });
    // What belonged to the other kind goes with it: a percent has no currency, a price no percent.
    if (kind !== before.kind && before.kind !== null) {
      if ((kind === 'percent') !== (before.kind === 'percent')) {
        next.valueMinor = null;
        next.valueBp = null;
        next.scale = null;
      }
      if (kind === 'percent') [next.currency, next.unit] = [given('currency') ? next.currency : null, given('unit') ? next.unit : null];
      if (kind !== 'price' && !given('net')) next.net = false;
    }
    next.kind = kind as RuleKind | null;
  }
  if (next.step === 'surcharge' && next.kind === 'price') return err('price_rule_kind_misplaced', { kind: 'price', step: 'surcharge', allowed: ['percent', 'amount'] });
  if (next.kind === 'percent' && next.currency !== null) return err('invalid_input', { field: 'currency', reason: 'a percent has none' });
  if (next.kind === 'percent' && next.unit !== null) return err('invalid_input', { field: 'unit', reason: 'a percent has none' });
  if (given('step') && !given('net') && next.step !== 'customer') next.net = false;
  if (next.net && ((next.kind !== null && next.kind !== 'price') || (next.step !== null && next.step !== 'customer'))) return err('invalid_input', { field: 'net', reason: 'only a price of the step customer is net' });

  if (given('valueMinor')) next.valueMinor = input.valueMinor ?? null;
  if (given('valueBp')) next.valueBp = input.valueBp ?? null;
  if (given('scale')) {
    const scale = readScale(input.scale);
    if (refusal(scale)) return scale;
    next.scale = scale;
  }
  if (next.scale !== null && (next.valueMinor !== null || next.valueBp !== null)) return err('price_rule_value_and_scale');
  const fault = valueFault(next.kind, next.step, next, {});
  if (fault !== undefined) return fault;
  for (const [i, r] of (next.scale?.rows ?? []).entries()) {
    const f = valueFault(next.kind, next.step, r, { row: i }) ?? ((r.valueBp === undefined) !== (next.scale?.rows[0]?.valueBp === undefined) ? err('invalid_input', { field: 'scale.rows', row: i, reason: 'one kind for all rows' }) : undefined);
    if (f !== undefined) return f;
  }

  for (const k of ['validFrom', 'validTo'] as const) {
    if (!given(k)) continue;
    const v = input[k] ?? null;
    if (v !== null && (typeof v !== 'string' || v.length !== 10 || !isValidRateDate(v))) return err('invalid_input', { field: k, reason: 'a day, YYYY-MM-DD' });
    next[k] = v;
  }
  if (next.validFrom !== null && next.validTo !== null && next.validTo < next.validFrom) return err('invalid_input', { field: 'validTo', reason: 'before validFrom' });

  for (const side of ['who', 'what', 'except'] as const) {
    if (!given(side)) continue;
    const values = readSide(ctx, side, input[side], before[side], segments);
    if (refusal(values)) return values;
    next[side] = values;
  }
  if (new Set(next.who.map((v) => v.axis)).size > 1) return err('price_rule_who_mixed');
  if (next.whoAll && next.who.length > 0) return err('price_rule_all_and_some', { field: 'who' });
  if (next.whatAll && next.what.length > 0) return err('price_rule_all_and_some', { field: 'what' });
  if (next.step === 'customer' && next.whoAll) return err('price_rule_customer_missing', { use: 'discount' });
  return next;
}

/** `price_rules_draft`: write a new draft, or change one (`id` and the `rev` that was read). */
export function draftPriceRule(ctx: WorkspaceContext, input: PriceRuleInput): Result {
  const run = (): Result => {
    if (!priceRulesOn(ctx)) return switchedOff();
    for (const field of Object.keys(input)) if (!FIELDS.has(field) && field !== 'workspaceId') return err('invalid_input', { field, reason: 'unknown_field' });
    const db = ctx.store.db;
    const existing = input.id === undefined ? undefined : text(input.id) ? rowOf(ctx, input.id) : undefined;
    if (input.id !== undefined) {
      if (existing === undefined) return err('not_found', { ruleId: input.id });
      if (!Number.isInteger(input.rev)) return err('invalid_input', { field: 'rev', reason: 'the rev that was read' });
      if (existing.rev !== input.rev) return err('price_rule_changed', { ruleId: existing.id, rev: existing.rev });
      if (existing.state !== 'draft') return err('price_rule_not_a_draft', { ruleId: existing.id, state: existing.state });
    }
    const before = existing === undefined ? undefined : view(ctx, existing, memoSegments(ctx));
    const next = merge(ctx, before ?? EMPTY, input);
    if (refusal(next)) return next;

    const now = ctx.clock.now();
    const values = [next.name, next.step, next.kind, next.valueMinor, next.valueBp, next.currency, next.unit, next.whoAll ? 1 : 0, next.whatAll ? 1 : 0, next.scale?.unit ?? null, next.validFrom, next.validTo, next.net ? 1 : 0, next.alsoOnNet ? 1 : 0];
    const id = existing?.id ?? ctx.ids.next('price_rule');
    const rev = (existing?.rev ?? 0) + 1;
    if (existing === undefined) {
      const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM price_rule WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number }).n;
      db.prepare(
        `INSERT INTO price_rule (id, workspace_id, seq, rev, name, step, kind, value_minor, value_bp, currency, unit, who_all, what_all, scale_unit, valid_from, valid_to, net, also_on_net, state, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      ).run(id, ctx.workspaceId, seq, rev, ...values, ctx.actor, now);
    } else {
      db.prepare(
        `UPDATE price_rule SET rev = ?, name = ?, step = ?, kind = ?, value_minor = ?, value_bp = ?, currency = ?, unit = ?, who_all = ?, what_all = ?, scale_unit = ?, valid_from = ?, valid_to = ?, net = ?, also_on_net = ?
          WHERE workspace_id = ? AND id = ?`,
      ).run(rev, ...values, ctx.workspaceId, id);
      db.prepare('DELETE FROM price_rule_axis WHERE workspace_id = ? AND rule_id = ?').run(ctx.workspaceId, id);
      db.prepare('DELETE FROM price_rule_scale WHERE workspace_id = ? AND rule_id = ?').run(ctx.workspaceId, id);
    }
    const axis = db.prepare('INSERT INTO price_rule_axis (id, workspace_id, rule_id, side, axis, value) VALUES (?, ?, ?, ?, ?, ?)');
    for (const side of ['who', 'what', 'except'] as const) for (const v of next[side]) axis.run(ctx.ids.next('price_rule_axis'), ctx.workspaceId, id, side, v.axis, v.value);
    const scale = db.prepare("INSERT INTO price_rule_scale (id, workspace_id, rule_id, of, scope, from_value, value_minor, value_bp) VALUES (?, ?, ?, 'qty', 'line', ?, ?, ?)");
    for (const r of next.scale?.rows ?? []) scale.run(ctx.ids.next('price_rule_scale'), ctx.workspaceId, id, r.from, r.valueMinor ?? null, r.valueBp ?? null);
    const change = Object.fromEntries(Object.entries(input).filter(([k]) => !['id', 'rev', 'idempotencyKey', 'workspaceId'].includes(k)));
    db.prepare('INSERT INTO price_rule_edit (id, workspace_id, rule_id, rev, actor, at, change_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ctx.ids.next('price_rule_edit'), ctx.workspaceId, id, rev, ctx.actor, now, JSON.stringify(change));
    return ok({ rule: readPriceRule(ctx, id) });
  };
  return keyedPriceAct(ctx, input.idempotencyKey, 'price_rules_draft', run);
}

/** `price_rules_drop`: a draft goes with all its rows. Nothing ever used it. */
export function dropPriceRule(ctx: WorkspaceContext, input: { id: string; rev: number; idempotencyKey?: string }): Result {
  const run = (): Result => {
    if (!priceRulesOn(ctx)) return switchedOff();
    const row = text(input.id) ? rowOf(ctx, input.id) : undefined;
    if (row === undefined) return err('not_found', { ruleId: input.id });
    if (row.rev !== input.rev) return err('price_rule_changed', { ruleId: row.id, rev: row.rev });
    if (row.state !== 'draft') return err('price_rule_not_a_draft', { ruleId: row.id, state: row.state });
    for (const table of ['price_rule_axis', 'price_rule_scale', 'price_rule_edit']) ctx.store.db.prepare(`DELETE FROM ${table} WHERE workspace_id = ? AND rule_id = ?`).run(ctx.workspaceId, row.id);
    ctx.store.db.prepare('DELETE FROM price_rule WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
    return ok({ dropped: row.id });
  };
  return keyedPriceAct(ctx, input.idempotencyKey, 'price_rules_drop', run);
}
