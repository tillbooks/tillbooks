/**
 * A12 US-A12.10: the one-off lines of a Serie, and which document each of them went with.
 *
 * THE RULE. A line is given in the transaction that creates the draft, and names that document. It is free as long as it names no
 * document, or one that is gone. It leaves the list when its document is no longer a draft. Only a create that makes a document
 * gives lines, and nothing is ever taken back, so a cancel, a changed cadence, an end or a crash needs no repair.
 *
 * This module reads: the stored list, the documents it names, and once per Serie the documents from before the list named any.
 * What is free is decided in `recurring.ts` (`freeOneOff`), and only `writeTemplateLines` there writes the list. §H-TENANT on
 * every statement.
 */
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { baseCurrencyOf } from '../fx/rates.js';
import type { RecurringLineInput } from './recurring.js';

/** The document a line went with. `from` is there when its figure was decided again in another currency as it was given. */
export interface OneOffDraft {
  documentId: string;
  /** The currency the line's figure is in. */
  currency: string;
  from?: { unitPriceMinor: number; currency: string };
}

/** A person has to say whether the line was billed: the book holds no answer (a draft from before the list named documents). */
export interface OneOffQuestion {
  reason: 'older_draft';
  documentId: string;
  /** Every document it may stand on, when there is more than one. */
  documentIds?: string[];
  currency: string;
}

/** A one-off line as it is stored. `draft` and `open` are the engine's alone: a caller's value is dropped. */
export type OneOffLine = RecurringLineInput & { id: string; draft?: OneOffDraft; open?: OneOffQuestion };

/** The columns this module reads of a Serie. */
export interface OneOffRow {
  id: string;
  currency: string | null;
  next_only?: string | null;
  one_off_draft?: string | null;
}

/** The acts that may have written `next_only`: each leaves one of these rows in the Serie's history. */
const LIST_ACTS = ['recurring_schedule_updated', 'recurring_change_planned', 'recurring_index_confirmed'] as const;

/** The outcomes that settle a period, as the partial unique index of the run log names them. */
const SETTLED = "('drafted', 'issued', 'discarded', 'skipped')";

function parsed(json: string | null | undefined): unknown {
  if (typeof json !== 'string' || json.length === 0) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/** The id a line without one is read under: the same at every read, until the next write stores it. */
function readId(scheduleId: string, index: number, line: object): string {
  return `rtline_${createHash('sha256').update(`${scheduleId}:${index}:${JSON.stringify(line)}`).digest('hex').slice(0, 24)}`;
}

/** What the document is now: its status, or null when it is gone (A10 deletes a cancelled draft). */
export function documentStatus(ctx: WorkspaceContext, documentId: string): string | null {
  const row = ctx.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { status: string } | undefined;
  return row?.status ?? null;
}

interface OlderDocument {
  id: string;
  createdAt: string;
}

/**
 * The invoices of a Serie that still exist and whose period has not settled, draft or issued: from its run rows and from the keys
 * its runs create under, so also one whose run ended before it could write a row, and one whose period the cursor left.
 */
function unsettledDocuments(ctx: WorkspaceContext, scheduleId: string): OlderDocument[] {
  const { db } = ctx.store;
  const settled = new Set(
    db.prepare(`SELECT DISTINCT period_key FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND outcome IN ${SETTLED}`).pluck().all(ctx.workspaceId, scheduleId) as string[],
  );
  const named = db
    .prepare('SELECT period_key AS period, document_id AS id FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND document_id IS NOT NULL')
    .all(ctx.workspaceId, scheduleId) as { period: string; id: string }[];
  const prefix = `recurring:${scheduleId}:`;
  const keyed = db
    .prepare('SELECT key, result_json FROM idempotency WHERE workspace_id = ? AND verb = ? AND substr(key, 1, ?) = ?')
    .all(ctx.workspaceId, ctx.store.idempotencyScope('create_document'), prefix.length, prefix) as { key: string; result_json: string }[];
  for (const k of keyed) {
    const id = (parsed(k.result_json) as { document?: { id?: unknown } } | null)?.document?.id;
    if (typeof id === 'string') named.push({ period: k.key.slice(prefix.length), id });
  }
  const out = new Map<string, OlderDocument>();
  const read = db.prepare("SELECT id, created_at AS createdAt FROM document WHERE workspace_id = ? AND id = ? AND type = 'invoice'");
  for (const { period, id } of named) {
    if (settled.has(period) || out.has(id)) continue;
    const doc = read.get(ctx.workspaceId, id) as OlderDocument | undefined;
    if (doc !== undefined) out.set(id, doc);
  }
  return [...out.values()];
}

/**
 * Whether the Serie's history proves that nobody touched the list since the document was made. No row of an act that writes the
 * list means the history is not there to read (a restored book without it): that proves nothing.
 */
function untouchedSince(ctx: WorkspaceContext, scheduleId: string, createdAt: string): boolean {
  const acts = ctx.store.db
    .prepare(`SELECT at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'recurring_schedule' AND entity_id = ? AND action IN (${LIST_ACTS.map(() => '?').join(', ')})`)
    .pluck()
    .all(ctx.workspaceId, scheduleId, ...LIST_ACTS) as string[];
  const second = (at: string): string => at.slice(0, 19);
  return acts.length > 0 && acts.every((at) => second(at) < second(createdAt));
}

/**
 * The list of a Serie. One this build has not looked at yet (`one_off_draft` is null) is read as the look will store it: the old
 * build put the whole list on every draft, so with one unsettled document and nobody's act since, every line went with it; with an
 * act since, with several documents or with no history to read, a person is asked. Nothing is compared, and nothing guessed.
 */
export function listedOneOffs(ctx: WorkspaceContext, row: OneOffRow): OneOffLine[] {
  const raw = parsed(row.next_only);
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const lines = raw
    .filter((l): l is RecurringLineInput => typeof l === 'object' && l !== null)
    .map((l, index): OneOffLine => (typeof l.id === 'string' && l.id.length > 0 ? (l as OneOffLine) : { ...l, id: readId(row.id, index, l) }));
  if (typeof row.one_off_draft === 'string') return lines;
  const documents = unsettledDocuments(ctx, row.id);
  const [first] = documents;
  if (first === undefined) return lines;
  const currency = row.currency ?? baseCurrencyOf(ctx);
  if (documents.length === 1 && untouchedSince(ctx, row.id, first.createdAt)) return lines.map((l) => ({ ...l, draft: { documentId: first.id, currency } }));
  const open: OneOffQuestion = { reason: 'older_draft', documentId: first.id, ...(documents.length > 1 ? { documentIds: documents.map((d) => d.id) } : {}), currency };
  return lines.map((l) => ({ ...l, open }));
}

/** The documents an open line may stand on that still exist. */
export function questionedDocuments(ctx: WorkspaceContext, open: OneOffQuestion): string[] {
  return (open.documentIds ?? [open.documentId]).filter((id) => documentStatus(ctx, id) !== null);
}

/** Stores the last draft a run made ({} when none was made yet), which also says that the older documents were looked at. */
export function writeLastDraft(ctx: WorkspaceContext, scheduleId: string, last: { documentId: string; period: string; ahead: readonly string[] } | null): string {
  const json = JSON.stringify(last ?? {});
  ctx.store.db.prepare('UPDATE recurring_schedule SET one_off_draft = ? WHERE workspace_id = ? AND id = ?').run(json, ctx.workspaceId, scheduleId);
  return json;
}

/** The last draft a run made for this Serie, as `writeLastDraft` kept it; undefined when none was. */
export function lastDraft(ctx: WorkspaceContext, scheduleId: string): { documentId: string; period: string; ahead: string[] } | undefined {
  const json = ctx.store.db.prepare('SELECT one_off_draft FROM recurring_schedule WHERE workspace_id = ? AND id = ?').pluck().get(ctx.workspaceId, scheduleId);
  const last = (typeof json === 'string' ? parsed(json) : null) as { documentId?: unknown; period?: unknown; ahead?: unknown } | null;
  if (last === null || typeof last.documentId !== 'string' || typeof last.period !== 'string' || !Array.isArray(last.ahead)) return undefined;
  return { documentId: last.documentId, period: last.period, ahead: last.ahead as string[] };
}

/** What a run row says about the one-off lines on its document. */
export interface OneOffNote {
  nextOnlyLines: number;
  nextOnlyIds: string[];
  /** The figures that were decided again in the Serie's currency when the lines were given. */
  nextOnlyPrices?: { id: string; from: number; fromCurrency: string; to: number; toCurrency: string }[];
}

export function noteOf(bound: readonly OneOffLine[]): OneOffNote | null {
  if (bound.length === 0) return null;
  const prices = bound.flatMap((l) => (l.draft?.from === undefined ? [] : [{ id: l.id, from: l.draft.from.unitPriceMinor, fromCurrency: l.draft.from.currency, to: l.unitPriceMinor, toCurrency: l.draft.currency }]));
  return { nextOnlyLines: bound.length, nextOnlyIds: bound.map((l) => l.id), ...(prices.length > 0 ? { nextOnlyPrices: prices } : {}) };
}

/** The run rows of a Serie that record this line, with the document each names and whether the row settled its period. */
export function rowsRecording(ctx: WorkspaceContext, scheduleId: string, lineId: string): { documentId: string; settled: boolean }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT document_id AS documentId, outcome IN ${SETTLED} AS settled, note FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND document_id IS NOT NULL AND note IS NOT NULL AND instr(note, ?) > 0`,
    )
    .all(ctx.workspaceId, scheduleId, lineId) as { documentId: string; settled: number; note: string }[];
  return rows
    .filter((r) => {
      const ids = (parsed(r.note) as { nextOnlyIds?: unknown } | null)?.nextOnlyIds;
      return Array.isArray(ids) && ids.includes(lineId);
    })
    .map((r) => ({ documentId: r.documentId, settled: r.settled === 1 }));
}
