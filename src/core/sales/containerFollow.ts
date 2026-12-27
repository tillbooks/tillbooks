/**
 * J02 US-J02.10, `containers.follow` = `on` (off by default): THE CONTAINERS COME WITH THE GOODS. After every edit of an
 * invoice draft's lines, and when one is made, the lines of its containers are written to what the goods need, in the
 * transaction and the one step of history of that edit: an undo takes back both.
 *
 * What somebody did by hand stays. A changed number is `hand`, a line taken away `gone`; a container line that was typed
 * has no row and is by hand too, so nothing comes beside it, and neither beside one that the order of this invoice has. `container_follow` and `container_fill` make it follow again.
 *
 * A deposit is issued in the company's currency only, so nothing comes onto another draft. A container whose price cannot
 * be worked out never stops the edit of the goods: it stays out, and `container_missing` and the issue say so.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { containerNeeds, containersFollow, followRows, orderedContainers, type ContainerLine, type FollowRow } from './containerDeposits.js';
import { compose } from './documentEdit.js';
import { quietly } from './documentRevisions.js';
import { registerDraftLineHook, type DraftWritten } from './draftLineHooks.js';
import { itemLineText, type LineTextSource } from './lineFill.js';

type Line = ContainerLine & { id: string };

/** A container goes onto a draft without VAT, at its calculated price, with the text a picked item brings. */
export function containerLine(ctx: WorkspaceContext, itemId: string, quantityMilli: number): Record<string, unknown> {
  // Without a text the paper prints an empty line.
  const item = ctx.store.db.prepare('SELECT name, description FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { name: string; description: string | null };
  return { itemId, description: itemLineText(item, getSetting<LineTextSource>(ctx, 'items.line.text_source')), quantityMilli, taxCode: 'none', price: 'calculated' };
}

function writeRows(ctx: WorkspaceContext, documentId: string, rows: Iterable<FollowRow>): void {
  ctx.store.db.prepare('DELETE FROM container_follow WHERE workspace_id = ? AND document_id = ?').run(ctx.workspaceId, documentId);
  const put = ctx.store.db.prepare('INSERT INTO container_follow (id, workspace_id, document_id, item_id, line_id, quantity_milli, state) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) put.run(ctx.ids.next('ctnfollow'), ctx.workspaceId, documentId, r.itemId, r.lineId, r.quantityMilli, r.state);
}

const linesOf = (ctx: WorkspaceContext, documentId: string): Line[] =>
  ctx.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(ctx.workspaceId, documentId) as Line[];
/** Counted in the stock unit: only such a line can take a number of containers. */
const plain = (l: Line): boolean => (l.unit_num ?? 1) === (l.unit_den ?? 1);

class Refused {
  constructor(readonly result: Result) {}
}

/** One op of its own, undone whole when it is refused: the line it wrote, or the refusal. */
function writeOne(ctx: WorkspaceContext, documentId: string, op: Record<string, unknown>): { lineId: string | null; warnings: unknown[] } | { refused: Result } {
  try {
    return ctx.store.tx(() => {
      const done = compose(ctx, documentId, [op]);
      if ('refused' in done) throw new Refused(done.refused);
      return { lineId: done.d.refs.get('c') ?? null, warnings: (done.answer as { warnings?: unknown[] }).warnings ?? [] };
    });
  } catch (e) {
    if (e instanceof Refused) return { refused: e.result };
    throw e;
  }
}

/**
 * What this edit decided about the containers, also while nothing is written (the setting off, another currency). Only an
 * edit that names the line decides: whole lines may come from somebody who never saw a container, or saw an old number,
 * so the numbers in `rows` stay and are written back; a container they leave out begins anew. Answers the containers whose number was just given.
 */
function judge(rows: Map<string, FollowRow>, lines: readonly Line[], since: DraftWritten | undefined, writes: boolean): string[] {
  const isNew = (id: string): boolean => since !== undefined && !since.born && since.isNew(id);
  const whole = since?.born === false && since.decided === undefined;
  const decided = (id: string | null): boolean => id !== null && since?.born === false && since.decided?.(id) === true;
  const given: string[] = [];
  for (const row of [...rows.values()]) {
    if (row.state === 'gone') {
      if (lines.some((l) => l.item_id === row.itemId)) rows.delete(row.itemId);
      continue;
    }
    // The same container written anew by an edit that sends lines without their ids. One that stood beside it is another line.
    const line = lines.find((l) => l.id === row.lineId && l.item_id === row.itemId) ?? lines.find((l) => l.item_id === row.itemId && isNew(l.id));
    if (line === undefined) {
      if (decided(row.lineId)) Object.assign(row, { state: 'gone', lineId: null, quantityMilli: null });
      else rows.delete(row.itemId);
      continue;
    }
    const says = decided(row.lineId);
    row.lineId = line.id;
    if (!says) {
      // A number in another unit cannot be written back. Where whole lines were sent, such a line is one that somebody typed.
      if (row.quantityMilli === null ? whole : !plain(line)) rows.delete(row.itemId);
      // While nothing is written, the line has a number nobody set on the page: it counts as typed.
      else if (row.state === 'hand' && !writes && line.quantity_milli !== row.quantityMilli) rows.delete(row.itemId);
      else if (row.state === 'follows') row.quantityMilli = line.quantity_milli;
    } else if (!plain(line)) Object.assign(row, { state: 'hand', quantityMilli: null });
    else if (line.quantity_milli !== row.quantityMilli) {
      if (row.state === 'follows') given.push(row.itemId);
      Object.assign(row, { state: 'hand', quantityMilli: line.quantity_milli });
    }
  }
  return given;
}

/** The lines whose number was set by hand and came with another one. `lines` are changed to the numbers that were set. */
function putBack(rows: Map<string, FollowRow>, lines: Line[]): FollowRow[] {
  const out: FollowRow[] = [];
  for (const row of rows.values()) {
    const at = lines.findIndex((l) => l.id === row.lineId);
    if (row.state !== 'hand' || row.quantityMilli === null || at === -1 || (lines[at] as Line).quantity_milli === row.quantityMilli) continue;
    out.push(row);
    lines[at] = { ...(lines[at] as Line), quantity_milli: row.quantityMilli };
  }
  return out;
}

/**
 * Write the container lines of a draft to what its goods need. `again`: these containers follow from now on, whatever was
 * done by hand, and a price that cannot be worked out for one of them is answered as the refusal it is.
 */
export function followContainers(ctx: WorkspaceContext, documentId: string, of: { since?: DraftWritten; again?: readonly string[] } = {}): { refused: Result } | { warnings: unknown[] } {
  const nothing = { warnings: [] };
  const on = containersFollow(ctx);
  const rows = new Map(followRows(ctx, documentId).map((r) => [r.itemId, r]));
  if (!on && rows.size === 0) return nothing;
  const doc = ctx.store.db.prepare('SELECT type, status, currency FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { type: string; status: string; currency: string } | undefined;
  if (doc?.type !== 'invoice' || doc.status !== 'draft') return nothing;
  const home = doc.currency === baseCurrencyOf(ctx);
  if (!home && of.again !== undefined) return { refused: err('invalid_state', { documentId, currency: doc.currency, reason: 'a deposit is charged in the currency of the company' }) };
  const lines = linesOf(ctx, documentId);
  const ordered = orderedContainers(ctx, documentId);
  const given = judge(rows, lines, of.since, on && home);
  const back = on && home ? putBack(rows, lines) : [];
  const follow = (line: Line): void => void rows.set(line.item_id as string, { itemId: line.item_id as string, lineId: line.id, quantityMilli: line.quantity_milli, state: 'follows' });
  for (const itemId of of.again ?? []) {
    const line = lines.find((l) => l.id === rows.get(itemId)?.lineId && plain(l)) ?? lines.find((l) => l.item_id === itemId && plain(l));
    if (line === undefined) rows.delete(itemId);
    else follow(line);
  }
  /** The needs, with what other lines of a container stand there: a line that follows is what they leave over. */
  const needs = () => {
    const own = new Set([...rows.values()].filter((r) => r.state === 'follows').map((r) => r.lineId));
    const hands = new Set([...[...ordered].filter((id) => !rows.has(id)), ...[...rows.values()].filter((r) => r.state !== 'follows').map((r) => r.itemId)]);
    return new Map(containerNeeds(ctx, lines.filter((l) => !own.has(l.id)), hands).map((n) => [n.itemId, n]));
  };
  if (of.since?.born === true) {
    // A copied line with the very number the goods need follows like one that came by itself.
    for (const n of needs().values()) {
      const [line, second] = lines.filter((l) => l.item_id === n.itemId);
      if (!ordered.has(n.itemId) && line !== undefined && second === undefined && plain(line) && n.needed > 0 && line.quantity_milli === n.needed * 1000) follow(line);
    }
  }
  // A number given is by hand when it is another than the goods need.
  const counted = needs();
  for (const itemId of given) {
    const line = lines.find((l) => l.id === rows.get(itemId)?.lineId) as Line;
    const need = counted.get(itemId);
    if (need !== undefined && plain(line) && need.needed > 0 && need.standing === need.needed) follow(line);
  }
  // A line taken away was about these goods: without any that travel in it, the next ones begin anew.
  for (const row of [...rows.values()]) if (row.state === 'gone' && counted.get(row.itemId)?.carries !== true) rows.delete(row.itemId);
  if (!on || !home) {
    writeRows(ctx, documentId, rows.values());
    return nothing;
  }
  const wanted = needs();
  const warnings: unknown[] = [];
  for (const row of back) {
    if (row.state !== 'hand') continue;
    const done = writeOne(ctx, documentId, { op: 'line_set', lineId: row.lineId, fields: { quantityMilli: row.quantityMilli } });
    if ('refused' in done) rows.delete(row.itemId);
    else warnings.push(...done.warnings);
  }
  for (const itemId of new Set([...wanted.keys(), ...rows.keys()])) {
    const row = rows.get(itemId);
    const asked = of.again?.includes(itemId) === true;
    const need = wanted.get(itemId);
    const quantityMilli = Math.max(0, (need?.needed ?? 0) - (need?.standing ?? 0)) * 1000;
    if (row === undefined ? quantityMilli === 0 || (!asked && (ordered.has(itemId) || lines.some((l) => l.item_id === itemId))) : row.state !== 'follows' || row.quantityMilli === quantityMilli) continue;
    const op =
      row === undefined
        ? { op: 'line_add', ref: 'c', line: containerLine(ctx, itemId, quantityMilli) }
        : quantityMilli === 0
          ? { op: 'line_remove', lineId: row.lineId }
          : { op: 'line_set', lineId: row.lineId, fields: { quantityMilli } };
    const done = writeOne(ctx, documentId, op);
    if ('refused' in done) {
      if (asked) return { refused: done.refused };
      continue;
    }
    warnings.push(...done.warnings);
    if (quantityMilli === 0) rows.delete(itemId);
    else rows.set(itemId, { itemId, lineId: row?.lineId ?? done.lineId, quantityMilli, state: 'follows' });
  }
  writeRows(ctx, documentId, rows.values());
  return { warnings };
}

const HOOK = 'j02-containers';
registerDraftLineHook({
  name: HOOK,
  follow: (ctx, documentId, since) => {
    // What comes with a new draft is part of making it, no change of it.
    const done = since.born ? quietly(ctx, documentId, () => followContainers(ctx, documentId, { since })) : followContainers(ctx, documentId, { since });
    return 'warnings' in done ? done.warnings : [];
  },
  snapshot: (ctx, documentId) => followRows(ctx, documentId).map((r) => ({ lineId: r.lineId ?? '', data: { itemId: r.itemId, quantityMilli: r.quantityMilli, state: r.state } })),
  restore: (ctx, documentId, links) => {
    writeRows(ctx, documentId, links.map((l) => ({ ...(l.data as unknown as FollowRow), lineId: l.lineId === '' ? null : l.lineId })));
    return null;
  },
  beforeDelete: (ctx, documentId) => {
    writeRows(ctx, documentId, []);
    return [];
  },
});
