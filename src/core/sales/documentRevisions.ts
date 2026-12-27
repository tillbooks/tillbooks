/**
 * D315 (A10 US-A10.27): THE HISTORY OF A DRAFT. Every entry is stored at once and nobody is asked to save, so what was
 * there before must never be lost: each stored change of a draft writes one `document_revision` with what changed and
 * what it takes to rebuild the state after it. This module records; `documentHistory.ts` reads, takes back and restores.
 *
 * HOW A CHANGE GETS HERE. A writer runs inside `withRevision(ctx, documentId, act, write)`: the state is read before and
 * after, in the write's own transaction, and a difference is one revision. A write inside a write (a pull that calls
 * `updateDocument`) belongs to the outer act. A refused or replayed write changes nothing and records nothing.
 *
 * WHAT WAS NOT RECORDED IS STILL TOLD. The first recorded change also writes the state before it (`create`), so a draft
 * nobody edits costs nothing. A change made past this module (a script, a path not yet wrapped) shows as a difference
 * to the last stored state and is written as its own revision (`outside`) first, so no undo ever skips it.
 *
 * TYPING. Each pause in a text field is stored; what one person ADDS to one text within a minute of its first change
 * folds into one revision (`documents.history_fold`), so taking back one step takes back one thought. No word is lost by
 * it: a change that shortens or replaces what stood there is a step of its own, and the minute counts from the first
 * change (`at`), never from the last. A change of a governed seat (an agent, a token, a plugin) never folds: two of them
 * can share one actor, and nothing here could tell them apart.
 *
 * SIZE. A revision stores what differs from the state before it (`StoredState`), and a whole state again once the
 * differences since the last whole one are as large as it: 200 edits of 500 lines are hundreds of kB, not tens of MB.
 *
 * THE VERSION. `document.draft_version` counts the stored changes of a draft: +1 per act, in the act's transaction, never
 * less, so no undo and no price that comes back ever shows an old one (US-A10.31). It is never read out of the content.
 * `touchDraft` raises it before an answer is built; `withRevision` raises it for a writer that did not.
 *
 * LIFE. A deleted draft takes its history along. At issue the stored states are emptied: nothing of an issued document
 * can be taken back, and the list of changes stays readable. §H-TENANT on every query. No amount is computed here.
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isGovernedSeat } from '../access/capability.js';
import { readDocumentParts, type DocumentPart } from './documentParts.js';
import { captureDraftLines, snapshotDraftLinks, type DraftSourceLink } from './draftLineHooks.js';
import { captureLinks } from './orderInvoiceLink.js';
import { linesAtOrderTerms } from './orderDiscount.js';
import { tableRows, type TableRow } from './documentRows.js';
import { withPriceReason } from './priceChange.js';
import { DISCOUNT_COLUMNS, discountOf, discountSaid, type DiscountColumns } from './lineDiscount.js';

export type RevisionAct = 'create' | 'edit' | 'update' | 'pull' | 'unpull' | 'item_changes' | 'undo' | 'restore' | 'outside' | 'issue';

export const HISTORY_FOLD_SETTING = 'documents.history_fold';
/** How long one person's typing in one field counts as one change, in milliseconds from its first store. */
const FOLD_MS = 60_000;

/** The document columns a draft's history keeps, by the name an edit gives them. */
export const STATE_FIELDS = [
  ['contactId', 'contact_id'],
  ['currency', 'currency'],
  ['supplyDate', 'supply_date'],
  ['dueDate', 'due_date'],
  ['notes', 'notes'],
  ['intro', 'intro'],
  ['outro', 'outro'],
  ['title', 'title'],
  ['reference', 'customer_reference'],
  ['validUntil', 'valid_until'],
  ['costCenterId', 'cost_center_id'],
] as const;
export type StateField = (typeof STATE_FIELDS)[number][0];

/** The line columns a change of which is told, by the name an edit gives them. */
const LINE_FIELDS = [
  ['itemId', 'item_id'],
  ['description', 'description'],
  ['quantityMilli', 'quantity_milli'],
  ['unitPriceMinor', 'unit_price_minor'],
  ['priceOpen', 'price_open'],
  ['priceOrigin', 'price_origin'],
  ['taxCode', 'tax_code'],
  ['supplyDate', 'supply_date'],
  ['supplyPeriodEnd', 'supply_period_end'],
  ['optional', 'optional'],
  ['unit', 'unit'],
  ['costCenterId', 'cost_center_id'],
] as const;

const PART_FIELDS = ['body', 'label', 'hidden', 'lang', 'bound'] as const;

/** A stored line: every `document_line` column but the tenant and the document. */
export type StateLine = Record<string, string | number | null> & { id: string };

export interface DraftState {
  document: Record<StateField, string | null>;
  lines: StateLine[];
  parts: DocumentPart[];
  /** What the lines were linked to (a billed order line, hours, an expense), as the owning hook wrote it. */
  links: DraftSourceLink[];
}

export type RevisionChange =
  | { what: 'field'; field: StateField; before: unknown; after: unknown }
  | { what: 'line_added' | 'line_removed'; lineId: string; position: number; line: Record<string, unknown>; reason?: string }
  | { what: 'line_changed'; lineId: string; position: number; field: string; before: unknown; after: unknown; reason?: string }
  | { what: 'line_moved'; lineId: string; position: number }
  | { what: 'part_added' | 'part_removed'; partId: string; part: Record<string, unknown> }
  | { what: 'part_changed'; partId: string; field: string; before: unknown; after: unknown }
  | { what: 'part_moved'; partId: string }
  /** D346: a question of the issue somebody answered with a reason (`issueChecks.ts`). */
  | { what: 'question'; code: string; reason: string };

export interface RevisionRow {
  id: string;
  seq: number;
  act: RevisionAct;
  changes_json: string;
  state_json: string;
  undoes_id: string | null;
  actor: string | null;
  at: string;
}

/** The hook name of a link whose owner cannot bring it back (no `snapshot` on its hook). */
export const UNRESTORABLE = 'unrestorable:';

/**
 * The links of a draft as the history keeps them. A hook that captures links and has no `snapshot` cannot bring one
 * back: its linked lines are named all the same, so taking back a removal is refused instead of losing the link.
 */
function linksOf(ctx: WorkspaceContext, documentId: string): DraftSourceLink[] {
  const links = snapshotDraftLinks(ctx, documentId);
  // Only the hook that named a line brings its own link back: another link of that line is still lost.
  const named = new Set(links.map((l) => `${l.hook} ${l.lineId}`));
  const seen = new Set<string>();
  const add = (hook: string, captured: unknown): void => {
    if (!Array.isArray(captured)) return;
    for (const c of captured as { lineId?: unknown }[]) {
      if (typeof c?.lineId !== 'string' || named.has(`${hook} ${c.lineId}`) || seen.has(`${hook} ${c.lineId}`)) continue;
      seen.add(`${hook} ${c.lineId}`);
      links.push({ hook: `${UNRESTORABLE}${hook}`, lineId: c.lineId, data: {} });
    }
  };
  for (const [hook, captured] of captureDraftLines(ctx, documentId)) add(hook, captured);
  add('order', captureLinks(ctx, documentId));
  return links;
}

/** The state of a draft now; null when the document is not a draft of this workspace. */
export function readDraftState(ctx: WorkspaceContext, documentId: string): DraftState | null {
  const doc = ctx.store.db.prepare("SELECT * FROM document WHERE workspace_id = ? AND id = ? AND status = 'draft'").get(ctx.workspaceId, documentId) as
    | Record<string, string | null>
    | undefined;
  if (doc === undefined) return null;
  const rows = ctx.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(ctx.workspaceId, documentId) as StateLine[];
  // D04.3a: an amount does not say by itself whether it is the share of an order line.
  const shares = linesAtOrderTerms(ctx, documentId);
  const lines = rows.map((r) => {
    const { workspace_id: _w, document_id: _d, position: _p, ...line } = r;
    void _w;
    void _d;
    void _p;
    // D04.3a: a line without a discount is kept as it was before there was one.
    for (const column of DISCOUNT_COLUMNS) if (line[column] === null) delete line[column];
    if (shares.has(r.id)) line.at_order_terms = 1;
    return line as StateLine;
  });
  return {
    document: Object.fromEntries(STATE_FIELDS.map(([field, column]) => [field, doc[column] ?? null])) as DraftState['document'],
    lines,
    parts: readDocumentParts(ctx, documentId),
    links: linksOf(ctx, documentId),
  };
}

/** The keys of `kept` that did not keep their order from one list to the other (the fewest that had to move). */
function movedIds(before: readonly string[], after: readonly string[]): string[] {
  const at = new Map(before.map((id, i) => [id, i]));
  const common = after.filter((id) => at.has(id));
  // The longest run that kept its order stays; the rest moved. O(n log n).
  const tails: number[] = [];
  const back: number[] = [];
  common.forEach((id, i) => {
    const v = at.get(id) as number;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((at.get(common[tails[mid] as number] as string) as number) < v) lo = mid + 1;
      else hi = mid;
    }
    back[i] = lo > 0 ? (tails[lo - 1] as number) : -1;
    tails[lo] = i;
  });
  const stay = new Set<string>();
  for (let i = tails.length > 0 ? (tails[tails.length - 1] as number) : -1; i >= 0; i = back[i] as number) stay.add(common[i] as string);
  return common.filter((id) => !stay.has(id));
}

/** What stands in the discount field of a line, as its answers say it; null without one. */
function discountShown(l: StateLine): unknown {
  const d = discountOf(l as DiscountColumns);
  return d === null ? null : discountSaid(d);
}

const lineShown = (l: StateLine): Record<string, unknown> => ({
  description: l.description ?? null,
  itemId: l.item_id ?? null,
  quantityMilli: l.quantity_milli,
  unitPriceMinor: l.unit_price_minor,
});
const partShown = (p: DocumentPart): Record<string, unknown> => ({ kind: p.kind, place: p.place, label: p.label, body: p.body });

const flag = (field: string, value: unknown): unknown => (field === 'priceOpen' || field === 'optional' ? value === 1 : (value ?? null));

/** What changed from one state to the next, in document order. */
export function changesBetween(before: DraftState, after: DraftState): RevisionChange[] {
  const out: RevisionChange[] = [];
  for (const [field] of STATE_FIELDS) {
    if ((before.document[field] ?? null) !== (after.document[field] ?? null)) out.push({ what: 'field', field, before: before.document[field] ?? null, after: after.document[field] ?? null });
  }
  const was = new Map(before.lines.map((l, i) => [l.id, { l, position: i + 1 }]));
  const is = new Map(after.lines.map((l, i) => [l.id, { l, position: i + 1 }]));
  for (const { l, position } of was.values()) if (!is.has(l.id)) out.push({ what: 'line_removed', lineId: l.id, position, line: lineShown(l) });
  for (const { l, position } of is.values()) {
    const old = was.get(l.id)?.l;
    if (old === undefined) {
      out.push({ what: 'line_added', lineId: l.id, position, line: lineShown(l) });
      continue;
    }
    for (const [field, column] of LINE_FIELDS) {
      const a = flag(field, old[column]);
      const b = flag(field, l[column]);
      if (a !== b) out.push({ what: 'line_changed', lineId: l.id, position, field, before: a, after: b });
    }
    const [had, has] = [discountShown(old), discountShown(l)];
    if (JSON.stringify(had) !== JSON.stringify(has)) out.push({ what: 'line_changed', lineId: l.id, position, field: 'discount', before: had, after: has });
  }
  const partWas = new Map(before.parts.map((p) => [p.id, p]));
  const partIs = new Map(after.parts.map((p) => [p.id, p]));
  for (const p of partWas.values()) if (!partIs.has(p.id)) out.push({ what: 'part_removed', partId: p.id, part: partShown(p) });
  for (const p of partIs.values()) {
    const old = partWas.get(p.id);
    if (old === undefined) {
      out.push({ what: 'part_added', partId: p.id, part: partShown(p) });
      continue;
    }
    for (const field of PART_FIELDS) if (old[field] !== p[field]) out.push({ what: 'part_changed', partId: p.id, field, before: old[field], after: p[field] });
  }
  const order = (s: DraftState): string[] => [
    ...s.parts.filter((p) => p.place === 'head').map((p) => p.id),
    '\u0000table',
    ...tableRows(s.lines.map((l) => l.id), s.parts).map((r: TableRow) => r.id),
    '\u0000foot',
    ...s.parts.filter((p) => p.place === 'foot').map((p) => p.id),
  ];
  for (const id of movedIds(order(before), order(after))) {
    const line = is.get(id);
    if (line !== undefined) out.push({ what: 'line_moved', lineId: id, position: line.position });
    else if (partIs.has(id)) out.push({ what: 'part_moved', partId: id });
  }
  return out;
}

/** D04.2: which trace a line points to is no change of a draft: the same price asked on another day is another row. V7: nor is the account it was written with. */
const NO_CHANGE: ReadonlySet<string> = new Set(['price_trace_id', 'written_account_id']);

/** Whether two states are the same draft, in everything stored (a stamp and a link too, which no change names) but `NO_CHANGE`. */
export function sameState(a: DraftState, b: DraftState): boolean {
  return canonical(a) === canonical(b);
}

const stampsOf = (s: DraftState): string => JSON.stringify(s.lines.map((l) => [l.id, l.written_account_id ?? null]));

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    // A column added since the older state was stored is NULL there: absent and null are the same.
    const entries = Object.entries(value as Record<string, unknown>).filter(([k, v]) => v !== null && v !== undefined && !NO_CHANGE.has(k));
    return `{${entries.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The stored revisions of a document, oldest first. */
export function readRevisions(ctx: WorkspaceContext, documentId: string): RevisionRow[] {
  return ctx.store.db
    .prepare('SELECT id, seq, act, changes_json, state_json, undoes_id, actor, at FROM document_revision WHERE workspace_id = ? AND document_id = ? ORDER BY seq')
    .all(ctx.workspaceId, documentId) as RevisionRow[];
}

/**
 * The difference of a state to the one before it, as `state_json` stores it: the fields, lines and parts that changed,
 * each whole, and an order or the links only when they changed. A line or part that is gone is missing in the order.
 */
interface StateDiff {
  diff: 1;
  document?: Partial<DraftState['document']>;
  lines?: StateLine[];
  lineIds?: string[];
  parts?: DocumentPart[];
  partIds?: string[];
  links?: DraftSourceLink[];
}
type StoredState = DraftState | StateDiff | Record<string, never>;

const idsOf = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);

function changedRows<T extends { id: string }>(before: readonly T[], after: readonly T[]): { rows?: T[]; ids?: string[] } {
  const was = new Map(before.map((x) => [x.id, JSON.stringify(x)]));
  const rows = after.filter((x) => was.get(x.id) !== JSON.stringify(x));
  const ids = idsOf(after);
  return { ...(rows.length > 0 ? { rows } : {}), ...(JSON.stringify(ids) !== JSON.stringify(idsOf(before)) ? { ids } : {}) };
}

function diffOf(before: DraftState, after: DraftState): StateDiff {
  const fields = STATE_FIELDS.map(([f]) => f).filter((f) => (before.document[f] ?? null) !== (after.document[f] ?? null));
  const lines = changedRows(before.lines, after.lines);
  const parts = changedRows(before.parts, after.parts);
  return {
    diff: 1,
    ...(fields.length > 0 ? { document: Object.fromEntries(fields.map((f) => [f, after.document[f] ?? null])) } : {}),
    ...(lines.rows !== undefined ? { lines: lines.rows } : {}),
    ...(lines.ids !== undefined ? { lineIds: lines.ids } : {}),
    ...(parts.rows !== undefined ? { parts: parts.rows } : {}),
    ...(parts.ids !== undefined ? { partIds: parts.ids } : {}),
    ...(JSON.stringify(before.links) !== JSON.stringify(after.links) ? { links: after.links } : {}),
  };
}

function withRows<T extends { id: string }>(before: readonly T[], rows: readonly T[] | undefined, ids: readonly string[] | undefined): T[] {
  const all = new Map(before.map((x) => [x.id, x]));
  for (const row of rows ?? []) all.set(row.id, row);
  return (ids ?? idsOf(before)).flatMap((id) => all.get(id) ?? []);
}

/** The states of a run of revisions that starts with a whole one, by index; null where none can be read (issued). */
export function statesOf(rows: readonly Pick<RevisionRow, 'state_json'>[]): (DraftState | null)[] {
  let last: DraftState | null = null;
  return rows.map((row) => {
    const stored = JSON.parse(row.state_json) as StoredState;
    if ('diff' in stored) {
      const d = stored as StateDiff;
      if (last === null) return null;
      last = {
        document: { ...last.document, ...d.document },
        lines: withRows(last.lines, d.lines, d.lineIds),
        parts: withRows(last.parts, d.parts, d.partIds),
        links: d.links ?? last.links,
      };
    } else last = (stored as Partial<DraftState>).document === undefined ? null : (stored as DraftState);
    return last;
  });
}

/** The last revision with the states it and the one before it stored, and what the differences since a whole one weigh. */
interface Tail {
  row: RevisionRow;
  state: DraftState | null;
  before: DraftState | null;
  /** Characters of the last whole state, and of the differences stored since. */
  whole: number;
  since: number;
}

function tailOf(ctx: WorkspaceContext, documentId: string): Tail | undefined {
  // From the last whole state before the last revision on, so the state before that revision can be read too.
  const rows = ctx.store.db
    .prepare(
      `SELECT id, seq, act, changes_json, state_json, undoes_id, actor, at FROM document_revision
        WHERE workspace_id = ? AND document_id = ?
          AND seq >= COALESCE((SELECT MAX(w.seq) FROM document_revision w WHERE w.workspace_id = ? AND w.document_id = ? AND substr(w.state_json, 1, 8) <> '{"diff":'
                                  AND w.seq < (SELECT MAX(m.seq) FROM document_revision m WHERE m.workspace_id = ? AND m.document_id = ?)), 0)
        ORDER BY seq`,
    )
    .all(ctx.workspaceId, documentId, ctx.workspaceId, documentId, ctx.workspaceId, documentId) as RevisionRow[];
  const row = rows[rows.length - 1];
  if (row === undefined) return undefined;
  const states = statesOf(rows);
  const wholeAt = rows.reduce((at, r, i) => (r.state_json.startsWith('{"diff":') ? at : i), 0);
  return {
    row,
    state: states[states.length - 1] ?? null,
    before: states[states.length - 2] ?? null,
    whole: (rows[wholeAt] as RevisionRow).state_json.length,
    since: rows.slice(wholeAt + 1).reduce((n, r) => n + r.state_json.length, 0),
  };
}

/** Whether the draft moved past its history since the last stored state. */
export function movedOutside(ctx: WorkspaceContext, documentId: string, now: DraftState): boolean {
  const state = tailOf(ctx, documentId)?.state ?? null;
  return state !== null && !sameState(state, now);
}

function insertRevision(
  ctx: WorkspaceContext,
  documentId: string,
  row: { act: RevisionAct; changes: RevisionChange[]; state: DraftState; undoesId?: string | null; actor?: string | null; at?: string },
): string {
  const id = ctx.ids.next('drev');
  const tail = tailOf(ctx, documentId);
  const whole = JSON.stringify(row.state);
  const diff = tail?.state == null ? null : JSON.stringify(diffOf(tail.state, row.state));
  const stored = diff === null || (tail as Tail).since + diff.length > (tail as Tail).whole ? whole : diff;
  const seq = ((ctx.store.db.prepare('SELECT MAX(seq) AS n FROM document_revision WHERE workspace_id = ? AND document_id = ?').get(ctx.workspaceId, documentId) as { n: number | null }).n ?? 0) + 1;
  ctx.store.db
    .prepare('INSERT INTO document_revision (id, workspace_id, document_id, seq, act, changes_json, state_json, undoes_id, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, documentId, seq, row.act, JSON.stringify(row.changes), stored, row.undoesId ?? null, row.actor === undefined ? ctx.actor : row.actor, row.at ?? ctx.clock.now());
  return id;
}

/** The one place a single changed field names, or null when a revision changed more than one thing. */
function oneField(changes: readonly RevisionChange[]): string | null {
  const c = changes.length === 1 ? changes[0] : undefined;
  if (c === undefined) return null;
  if (c.what === 'field') return `document ${c.field}`;
  if (c.what === 'line_changed') return `${c.lineId} ${c.field}`;
  if (c.what === 'part_changed') return `${c.partId} ${c.field}`;
  return null;
}

/** Whether `next` still holds everything `was` said, with something added in one place. */
function onlyAdds(was: unknown, next: unknown): boolean {
  if (was === null || was === '') return typeof next === 'string';
  if (typeof was !== 'string' || typeof next !== 'string' || next.length < was.length) return false;
  let start = 0;
  while (start < was.length && was[start] === next[start]) start += 1;
  let end = 0;
  while (end < was.length - start && was[was.length - 1 - end] === next[next.length - 1 - end]) end += 1;
  return start + end === was.length;
}

/** Fold this change into the last revision when it goes on writing the same text; answers its id, or null. */
function fold(ctx: WorkspaceContext, documentId: string, act: RevisionAct, changes: RevisionChange[], state: DraftState): string | null {
  if (act !== 'edit' || getSetting<string>(ctx, HISTORY_FOLD_SETTING) === 'off' || isGovernedSeat(ctx.store, ctx.actor)) return null;
  const tail = tailOf(ctx, documentId);
  if (tail === undefined || tail.before === null || tail.row.act !== 'edit' || tail.row.actor !== ctx.actor) return null;
  const last = tail.row;
  // `at` is the first change of the step and stays it, so a step is never longer than the time.
  const since = Date.parse(ctx.clock.now()) - Date.parse(last.at);
  if (!(since >= 0 && since <= FOLD_MS)) return null;
  const before = JSON.parse(last.changes_json) as RevisionChange[];
  const field = oneField(changes);
  if (field === null || field !== oneField(before)) return null;
  const [was, is] = [before[0], changes[0]] as { before: unknown; after: unknown }[] as [{ before: unknown; after: unknown }, { before: unknown; after: unknown }];
  if (!onlyAdds(was.after, is.after)) return null;
  const joined = { ...is, before: was.before };
  if (joined.before === joined.after) return null; // typed back to where it began: two entries, nothing hidden
  const stored = last.state_json.startsWith('{"diff":') ? diffOf(tail.before, state) : state;
  ctx.store.db
    .prepare('UPDATE document_revision SET changes_json = ?, state_json = ? WHERE workspace_id = ? AND id = ?')
    .run(JSON.stringify([joined]), JSON.stringify(stored), ctx.workspaceId, last.id);
  return last.id;
}

const withReason = (changes: RevisionChange[], reason: string | undefined): RevisionChange[] | null => (reason === undefined ? changes : withPriceReason(changes, reason.trim()));

/** One open act on a draft: the stored rows as it found them, and whether it has raised the version. */
interface OpenAct {
  rows: string;
  raised: boolean;
}
/** The acts that are open per store: a write inside one belongs to it. */
const OPEN = new WeakMap<object, Map<string, OpenAct>>();
const actKey = (ctx: WorkspaceContext, documentId: string): string => `${ctx.workspaceId} ${documentId}`;

/** Everything stored of a draft, to see whether an act wrote anything. The version itself is left out. */
function storedRows(ctx: WorkspaceContext, documentId: string): string {
  const doc = ctx.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as Record<string, unknown> | undefined;
  const all = (table: 'document_line' | 'document_part') => ctx.store.db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND document_id = ? ORDER BY id`).all(ctx.workspaceId, documentId) as Record<string, unknown>[];
  const lines = all('document_line').map((l) => Object.fromEntries(Object.entries(l).filter(([k]) => !NO_CHANGE.has(k))));
  return JSON.stringify([{ ...doc, draft_version: null }, lines, all('document_part')]);
}

/**
 * Raise the version of a draft whose act has written something, once per act. A writer calls it before it reads its
 * answer, so the answer names the version the act leaves behind. Outside an act it does nothing.
 */
export function touchDraft(ctx: WorkspaceContext, documentId: string): void {
  const act = OPEN.get(ctx.store)?.get(actKey(ctx, documentId));
  if (act === undefined || act.raised || storedRows(ctx, documentId) === act.rows) return;
  ctx.store.db.prepare("UPDATE document SET draft_version = draft_version + 1 WHERE workspace_id = ? AND id = ? AND status = 'draft'").run(ctx.workspaceId, documentId);
  act.raised = true;
}

/**
 * The refusal of an act that names the version it was decided on (`expectVersion`) when the stored draft is another
 * one: `draft_changed` with the current version, so a screen reads again instead of issuing what nobody saw. Null when
 * nothing is stated, the version still holds, or the document is no draft (its own refusal says so).
 */
export function draftVersionRefusal(ctx: WorkspaceContext, documentId: string, expectVersion: unknown): Result | null {
  if (expectVersion === undefined) return null;
  if (!Number.isSafeInteger(expectVersion) || (expectVersion as number) < 1) return err('invalid_input', { field: 'expectVersion', reason: 'the draftVersion a read answered' });
  const now = ctx.store.db.prepare("SELECT draft_version AS v FROM document WHERE workspace_id = ? AND id = ? AND status = 'draft'").get(ctx.workspaceId, documentId) as { v: number } | undefined;
  if (now === undefined || now.v === expectVersion) return null;
  return err('draft_changed', { documentId, expected: expectVersion, draftVersion: now.v, reason: 'the draft was changed since it was read: read it again and decide on what it holds now' });
}

/** A write that is part of making a draft: no step of its history and no new version of it. */
export function quietly<T>(ctx: WorkspaceContext, documentId: string, write: () => T): T {
  const open = OPEN.get(ctx.store) ?? new Map<string, OpenAct>();
  OPEN.set(ctx.store, open);
  const key = actKey(ctx, documentId);
  if (open.has(key)) return write();
  open.set(key, { rows: '', raised: true });
  try {
    return write();
  } finally {
    open.delete(key);
  }
}

/**
 * Run a write on a draft and record what it changed as one revision, in one transaction. `onRecorded` hears the id of
 * the revision (null: nothing changed). A document that is not a draft, before or after, records nothing.
 */
export function withRevision(
  ctx: WorkspaceContext,
  documentId: string,
  act: RevisionAct,
  write: () => Result,
  options: { undoesId?: string; onRecorded?: (revisionId: string | null) => void; priceReason?: string | undefined } = {},
): Result {
  return ctx.store.tx((): Result => {
    const open = OPEN.get(ctx.store) ?? new Map<string, OpenAct>();
    OPEN.set(ctx.store, open);
    const key = actKey(ctx, documentId);
    if (open.has(key)) return write();
    const before = readDraftState(ctx, documentId);
    if (before === null) return write();
    open.set(key, { rows: storedRows(ctx, documentId), raised: false });
    let result: Result;
    try {
      result = write();
      if (result.ok) touchDraft(ctx, documentId);
    } finally {
      open.delete(key);
    }
    if (!result.ok) return result;
    const after = readDraftState(ctx, documentId);
    const changes = after === null ? [] : withReason(changesBetween(before, after), options.priceReason);
    // A refusal here rolls back with the act (`onDraft`).
    if (changes === null) return err('invalid_input', { field: 'priceReason', reason: 'this edit changes no price, so there is nothing to give a reason for' });
    // V7: a state that comes back with the account its lines were written with, and nothing else, is an entry too: the next undo builds on it.
    const stampsBack = after !== null && (act === 'restore' || act === 'undo') && stampsOf(before) !== stampsOf(after);
    if (after === null || (sameState(before, after) && !stampsBack)) {
      options.onRecorded?.(null);
      return result;
    }
    const last = tailOf(ctx, documentId);
    if (last === undefined) {
      const born = ctx.store.db
        .prepare('SELECT actor, at FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at, rowid LIMIT 1')
        .get(ctx.workspaceId, documentId) as { actor: string | null; at: string } | undefined;
      insertRevision(ctx, documentId, { act: 'create', changes: [], state: before, ...(born !== undefined ? { actor: born.actor, at: born.at } : {}) });
    } else {
      const stored = last.state;
      if (stored !== null && !sameState(stored, before)) insertRevision(ctx, documentId, { act: 'outside', changes: changesBetween(stored, before), state: before, actor: null });
    }
    const id =
      (options.undoesId === undefined ? fold(ctx, documentId, act, changes, after) : null) ??
      insertRevision(ctx, documentId, { act, changes, state: after, ...(options.undoesId !== undefined ? { undoesId: options.undoesId } : {}) });
    options.onRecorded?.(id);
    return result;
  });
}

/** A deleted draft takes its history along. */
export function deleteRevisions(ctx: WorkspaceContext, documentId: string): void {
  ctx.store.db.prepare('DELETE FROM document_revision WHERE workspace_id = ? AND document_id = ?').run(ctx.workspaceId, documentId);
}

/**
 * D346: what somebody gave a reason for at the issue, as the last entry of the draft's history. It stores no state: nothing
 * of an issued document is taken back. A draft nobody changed gets its beginning first, so the history still starts there.
 */
export function recordIssueRevision(ctx: WorkspaceContext, documentId: string, changes: readonly RevisionChange[], at: string): void {
  const insert = ctx.store.db.prepare("INSERT INTO document_revision (id, workspace_id, document_id, seq, act, changes_json, state_json, undoes_id, actor, at) VALUES (?, ?, ?, ?, ?, ?, '{}', NULL, ?, ?)");
  let last = (ctx.store.db.prepare('SELECT MAX(seq) AS n FROM document_revision WHERE workspace_id = ? AND document_id = ?').get(ctx.workspaceId, documentId) as { n: number | null }).n;
  if (last === null) {
    const born = ctx.store.db
      .prepare('SELECT actor, at FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at, rowid LIMIT 1')
      .get(ctx.workspaceId, documentId) as { actor: string | null; at: string } | undefined;
    last = 1;
    insert.run(ctx.ids.next('drev'), ctx.workspaceId, documentId, last, 'create', '[]', born?.actor ?? null, born?.at ?? at);
  }
  insert.run(ctx.ids.next('drev'), ctx.workspaceId, documentId, last + 1, 'issue', JSON.stringify(changes), ctx.actor, at);
}

/** At issue: the stored states go, the changes stay readable. */
export function sealRevisions(ctx: WorkspaceContext, documentId: string): void {
  ctx.store.db.prepare("UPDATE document_revision SET state_json = '{}' WHERE workspace_id = ? AND document_id = ?").run(ctx.workspaceId, documentId);
}
