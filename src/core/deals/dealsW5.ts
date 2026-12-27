/**
 * D235 W5 (C01 §2b): the Add now off rows. Every one sits behind a setting or a record field whose default keeps
 * today's behaviour (D172):
 *
 * - US-C01.10 deal-owner, deal-participants, deal-source: `deal.owner_id`, `deal.participant_ids`, `deal.source`
 *   (from `deals.sources`). The Studio shows them under `deals.more_fields = shown` (default `hidden`), the plain
 *   workspace key that stands in for the G23 form group `deal.more` until G23 carries it; the verbs take them always.
 * - US-C01.11 deal-delete: `deals_delete` under `deals.allow_delete = on` (default `off`).
 * - US-C01.15 pipe-weighted, pipe-rot: `pipeline.weighted` (default weighted) and `pipeline_stage.rot_days`
 *   (default none).
 * - US-C01.16 lead-inbox, lead-convert: `deals.leads = on` (default `off`) lets one pipeline be the lead inbox;
 *   `deals_move.pipelineId` moves a deal across pipelines. No second record kind (choice 8).
 * - US-C01.17 lost-required: `deals.lost_reason_required = on` (default `off`, D204).
 * - US-C01.19 deal-merge: `deals_merge` under `deals.allow_merge = on` (default `off`).
 * - US-C01.20 act-types: `deals.activity_types` (default today's five kinds).
 *
 * NOTHING HERE POSTS (D92). The history stays append-only: a merge writes new rows onto both deals and rewrites
 * none, and a delete refuses `has_links` while a deal has any history at all.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { logActivity } from '../sales/contactActivity.js';
import { firstOpenStage, readPipeline, readStage, listStages } from './pipelines.js';
import type { PipelineRow } from './pipelines.js';
import { idempotentWrite } from './memo.js';
import { recordDealHistory } from './dealsW3.js';

const splitList = (raw: string): string[] =>
  raw
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '');

// --- Owner, participants, source (US-C01.10) -------------------------------------------------------

export interface DealMoreInput {
  ownerId?: string | null;
  participantIds?: string[] | null;
  source?: string | null;
}

export interface DealMore {
  ownerId?: string | null;
  participantIds?: string[] | null;
  source?: string | null;
}

/** The workspace's deal sources (`deals.sources`, semicolon-separated). */
export function dealSourceList(ctx: WorkspaceContext): string[] {
  return splitList(getSetting<string>(ctx, 'deals.sources'));
}

/**
 * Validate the owner, the participants and the source of a deal. The owner is an accepted member of this
 * workspace; a participant is a person of the deal's company (C00 `company_contact_id`); the source is an entry of
 * `deals.sources`. `null` clears a field; a field left out is not touched. A refusal answers `invalid_input`.
 */
export function validateDealMore(ctx: WorkspaceContext, input: DealMoreInput, contactId: string): Result | { more: DealMore } {
  const more: DealMore = {};
  if (input.ownerId !== undefined) {
    if (input.ownerId === null || input.ownerId === '') more.ownerId = null;
    else {
      const member = typeof input.ownerId === 'string'
        ? ctx.store.db
            .prepare('SELECT 1 FROM workspace_member WHERE workspace_id = ? AND user_id = ? AND accepted_at IS NOT NULL')
            .get(ctx.workspaceId, input.ownerId)
        : undefined;
      if (member === undefined) return err('invalid_input', { field: 'ownerId', reason: 'a member of this workspace' });
      more.ownerId = input.ownerId;
    }
  }
  if (input.participantIds !== undefined) {
    if (input.participantIds === null) more.participantIds = null;
    else {
      if (!Array.isArray(input.participantIds)) return err('invalid_input', { field: 'participantIds', reason: 'a list of contact ids' });
      if (input.participantIds.length > 20) return err('invalid_input', { field: 'participantIds', maxItems: 20 });
      const ids: string[] = [];
      const person = ctx.store.db.prepare('SELECT company_contact_id FROM contact WHERE workspace_id = ? AND id = ?');
      for (const [i, id] of input.participantIds.entries()) {
        const row = typeof id === 'string' ? (person.get(ctx.workspaceId, id) as { company_contact_id: string | null } | undefined) : undefined;
        if (row === undefined || row.company_contact_id !== contactId) {
          return err('invalid_input', { field: `participantIds[${i}]`, reason: 'a person of the deal\'s company' });
        }
        if (!ids.includes(id)) ids.push(id);
      }
      more.participantIds = ids.length === 0 ? null : ids;
    }
  }
  if (input.source !== undefined) {
    if (input.source === null || input.source === '') more.source = null;
    else {
      const list = dealSourceList(ctx);
      if (typeof input.source !== 'string' || !list.includes(input.source.trim())) {
        return err('invalid_input', { field: 'source', reason: 'an entry of deals.sources', allowed: list });
      }
      more.source = input.source.trim();
    }
  }
  return { more };
}

interface MoreCells {
  owner_id?: string | null;
  participant_ids?: string | null;
  source?: string | null;
  merged_into?: string | null;
}

const participantsOf = (cell: string | null | undefined): string[] => {
  if (cell === null || cell === undefined || cell === '') return [];
  try {
    const parsed: unknown = JSON.parse(cell);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
};

/** The read half: the deal's owner, participants, source and merge pointer. */
export function moreOf(row: MoreCells) {
  return {
    ownerId: row.owner_id ?? null,
    participantIds: participantsOf(row.participant_ids),
    source: row.source ?? null,
    mergedInto: row.merged_into ?? null,
  };
}

/** Write the validated fields (within the caller's transaction) and append their history. */
export function writeDealMore(ctx: WorkspaceContext, dealId: string, verb: string, more: DealMore, before: MoreCells): void {
  const db = ctx.store.db;
  const changes = [];
  if (more.ownerId !== undefined) {
    db.prepare('UPDATE deal SET owner_id = ? WHERE workspace_id = ? AND id = ?').run(more.ownerId, ctx.workspaceId, dealId);
    changes.push({ field: 'ownerId', from: before.owner_id ?? null, to: more.ownerId });
  }
  if (more.participantIds !== undefined) {
    const cell = more.participantIds === null ? null : JSON.stringify(more.participantIds);
    db.prepare('UPDATE deal SET participant_ids = ? WHERE workspace_id = ? AND id = ?').run(cell, ctx.workspaceId, dealId);
    changes.push({ field: 'participantIds', from: participantsOf(before.participant_ids).join(', ') || null, to: (more.participantIds ?? []).join(', ') || null });
  }
  if (more.source !== undefined) {
    db.prepare('UPDATE deal SET source = ? WHERE workspace_id = ? AND id = ?').run(more.source, ctx.workspaceId, dealId);
    changes.push({ field: 'source', from: before.source ?? null, to: more.source });
  }
  if (verb !== 'deals_create') recordDealHistory(ctx, dealId, verb, changes);
}

// --- Delete (US-C01.11, row deal-delete) ----------------------------------------------------------

/** The notes C01 itself writes for a deal that has had nothing else happen to it. */
const OWN_NOTE_PREFIXES = ['Deal angelegt: ', 'Deal kopiert: '];

interface DeleteRow {
  id: string;
  contact_id: string;
  title: string;
  quote_id: string | null;
}

/**
 * Delete a deal made by mistake, under `deals.allow_delete = on`. Only a deal that nothing points to: no quote, no
 * logged activity (beyond C01's own creation note), no task, no field history, no own field value and no deal merged
 * into it; else `has_links` names what is there, and archive is the way. Under `off` (default) `invalid_state`.
 * The deal's lines go with it; its creation note stays on the contact timeline (the stream is append-only) and a
 * note records the delete.
 */
export function deleteDeal(ctx: WorkspaceContext, input: { dealId: string; idempotencyKey?: string }): Result {
  if (getSetting<string>(ctx, 'deals.allow_delete') !== 'on') {
    return err('invalid_state', { reason: 'deals.allow_delete is off', setting: 'deals.allow_delete', way: 'deals_archive' });
  }
  const db = ctx.store.db;
  // The census runs INSIDE the delete's transaction, so nothing can link the deal between the check and the DELETE.
  const run = (): Result => {
    const deal = db.prepare('SELECT id, contact_id, title, quote_id FROM deal WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.dealId) as DeleteRow | undefined;
    if (deal === undefined) return err('not_found', { dealId: input.dealId });
    const links = dealLinks(ctx, deal);
    if (links.length > 0) return err('has_links', { dealId: deal.id, links, way: 'deals_archive' });
    db.prepare('DELETE FROM deal_line WHERE workspace_id = ? AND deal_id = ?').run(ctx.workspaceId, deal.id);
    db.prepare('DELETE FROM deal WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, deal.id);
    logActivity(ctx, { contactId: deal.contact_id, kind: 'note', body: `Deal gelöscht: ${deal.title}` });
    return ok({ dealId: deal.id, deleted: true, deletedDealId: deal.id });
  };
  return idempotentWrite(ctx, 'deals_delete', input.idempotencyKey, run);
}

/**
 * Everything that points at a deal, by kind: the quote link on either side (`deal.quote_id`, `document.deal_id`), a
 * logged activity (beyond C01's own creation note), a task, a filed file, the field history, an own field value, a
 * deal merged into it. The deal's own lines are its content, not a link: they go with it.
 */
function dealLinks(ctx: WorkspaceContext, deal: DeleteRow): string[] {
  const db = ctx.store.db;
  const any = (sql: string): boolean => db.prepare(sql).get(ctx.workspaceId, deal.id) !== undefined;
  const links: string[] = [];
  if (deal.quote_id !== null || any('SELECT 1 FROM document WHERE workspace_id = ? AND deal_id = ? LIMIT 1')) links.push('document');
  const notes = db.prepare('SELECT kind, body FROM contact_activity WHERE workspace_id = ? AND deal_id = ?').all(ctx.workspaceId, deal.id) as { kind: string; body: string }[];
  if (notes.some((n) => n.kind !== 'note' || !OWN_NOTE_PREFIXES.some((p) => n.body.startsWith(p)))) links.push('activity');
  if (any(`SELECT 1 FROM task WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ? LIMIT 1`)) links.push('task');
  if (any(`SELECT 1 FROM stored_file WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ? LIMIT 1`)) links.push('file');
  if (any('SELECT 1 FROM deal_history WHERE workspace_id = ? AND deal_id = ? LIMIT 1')) links.push('history');
  if (any(`SELECT 1 FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ? LIMIT 1`)) links.push('fields');
  if (any('SELECT 1 FROM deal WHERE workspace_id = ? AND merged_into = ? LIMIT 1')) links.push('merged');
  return links;
}

// --- Merge (US-C01.19, row deal-merge) ------------------------------------------------------------

interface MergeRow {
  id: string;
  contact_id: string;
  title: string;
  status: string;
  archived_at: string | null;
  merged_into: string | null;
  quote_id: string | null;
}

/** Re-freezes the survivor's value from its lines once the merged deal's lines moved onto it. */
export type RevalueDeal = (dealId: string) => Result;

/**
 * Merge two deals of one contact under `deals.allow_merge = on`: everything that names the second deal moves onto
 * the survivor (activities, tasks, the quote link on both sides, documents by `deal_id`, files, own field values,
 * lines), both histories stay (append-only) and each gains rows naming the other, and the second deal is archived
 * with `merged_into` pointing at the survivor. The reason is required and kept in both histories.
 */
export function mergeDeals(
  ctx: WorkspaceContext,
  input: { survivorId: string; mergedId: string; reason?: string; idempotencyKey?: string },
  revalue: RevalueDeal,
): Result {
  // A replay with the same key answers the stored first result before any state guard: the merge it repeats has
  // already archived the second deal, so the guards below would answer already_merged to the caller's own retry.
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'deals_merge');
    if (replayed !== undefined) return replayed;
  }
  if (getSetting<string>(ctx, 'deals.allow_merge') !== 'on') return err('merge_disabled', { setting: 'deals.allow_merge' });
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason === '') return err('invalid_input', { field: 'reason', reason: 'a reason is required' });
  if (reason.length > 500) return err('invalid_input', { field: 'reason', maxLength: 500 });
  if (input.survivorId === input.mergedId) return err('invalid_input', { field: 'mergedId', reason: 'the same deal twice' });
  const read = ctx.store.db.prepare('SELECT id, contact_id, title, status, archived_at, merged_into, quote_id FROM deal WHERE workspace_id = ? AND id = ?');
  const survivor = read.get(ctx.workspaceId, input.survivorId) as MergeRow | undefined;
  if (survivor === undefined) return err('not_found', { dealId: input.survivorId });
  const merged = read.get(ctx.workspaceId, input.mergedId) as MergeRow | undefined;
  if (merged === undefined) return err('not_found', { dealId: input.mergedId });
  if (merged.merged_into !== null) return err('already_merged', { dealId: merged.id, mergedInto: merged.merged_into });
  if (survivor.merged_into !== null) return err('already_merged', { dealId: survivor.id, mergedInto: survivor.merged_into });
  if (merged.archived_at !== null || merged.status !== 'open') return err('invalid_input', { field: 'mergedId', reason: 'an open, unarchived deal' });
  if (survivor.archived_at !== null) return err('invalid_input', { field: 'survivorId', reason: 'an unarchived deal' });
  if (merged.contact_id !== survivor.contact_id) return err('invalid_input', { field: 'mergedId', reason: 'deals of two contacts' });

  const run = (): Result => {
    const db = ctx.store.db;
    const now = ctx.clock.now();
    // A deal links one quote; a quote counts from either side of the link (deal.quote_id, document.deal_id). Read
    // inside the transaction, as every move below.
    const quotesOf = (row: MergeRow): Set<string> => {
      const ids = new Set<string>(row.quote_id === null ? [] : [row.quote_id]);
      for (const q of db.prepare(`SELECT id FROM document WHERE workspace_id = ? AND type = 'quote' AND deal_id = ?`).all(ctx.workspaceId, row.id) as { id: string }[]) ids.add(q.id);
      return ids;
    };
    if (quotesOf(merged).size > 0 && quotesOf(survivor).size > 0) {
      return err('invalid_input', { field: 'mergedId', reason: 'both deals carry a quote; a deal links one quote' });
    }
    const movedActivities = db.prepare('UPDATE contact_activity SET deal_id = ? WHERE workspace_id = ? AND deal_id = ?').run(survivor.id, ctx.workspaceId, merged.id).changes;
    const movedTasks = db.prepare(`UPDATE task SET entity_id = ? WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ?`).run(survivor.id, ctx.workspaceId, merged.id).changes;
    // Every other row that names the deal moves too: documents linked by deal_id (quotes, orders, invoices), filed
    // files, and own field values the survivor does not carry itself (the survivor's own value wins and the merged
    // one is dropped, named in fieldsDropped). The merged deal's own history stays: it is append-only (schema.ts).
    // A draft of the merged deal is written here, so it is another version (US-A10.31); an issued document keeps its own.
    db.prepare("UPDATE document SET draft_version = draft_version + 1 WHERE workspace_id = ? AND deal_id = ? AND status = 'draft'").run(ctx.workspaceId, merged.id);
    const movedDocuments = db.prepare('UPDATE document SET deal_id = ? WHERE workspace_id = ? AND deal_id = ?').run(survivor.id, ctx.workspaceId, merged.id).changes;
    const movedFiles = db.prepare(`UPDATE stored_file SET entity_id = ? WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ?`).run(survivor.id, ctx.workspaceId, merged.id).changes;
    const fieldsDropped = (db
      .prepare(
        `SELECT field_def_id FROM custom_field_value m WHERE m.workspace_id = ? AND m.entity_kind = 'deal' AND m.entity_id = ?
            AND EXISTS (SELECT 1 FROM custom_field_value s WHERE s.workspace_id = m.workspace_id AND s.field_def_id = m.field_def_id AND s.entity_id = ?)`,
      )
      .all(ctx.workspaceId, merged.id, survivor.id) as { field_def_id: string }[]).map((r) => r.field_def_id);
    db.prepare(
      `DELETE FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ?
          AND field_def_id IN (SELECT field_def_id FROM custom_field_value WHERE workspace_id = ? AND entity_id = ?)`,
    ).run(ctx.workspaceId, merged.id, ctx.workspaceId, survivor.id);
    db.prepare(`UPDATE custom_field_value SET entity_id = ? WHERE workspace_id = ? AND entity_kind = 'deal' AND entity_id = ?`).run(survivor.id, ctx.workspaceId, merged.id);
    const quoteMoved = merged.quote_id !== null;
    if (quoteMoved) {
      db.prepare('UPDATE deal SET quote_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(merged.quote_id, now, ctx.workspaceId, survivor.id);
      db.prepare('UPDATE deal SET quote_id = NULL WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, merged.id);
    }
    // The lines move too. A survivor without lines first gets one text line carrying its own typed value, so its
    // value becomes the sum of both (a deal with lines is worth their net sum, US-C01.7); that line has no VAT
    // code, and a quote seeded from it answers needs_tax_code at issue (the D03 chokepoint), never 0 %.
    const count = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM deal_line WHERE workspace_id = ? AND deal_id = ?').get(ctx.workspaceId, id) as { n: number }).n;
    const mergedLines = count(merged.id);
    if (mergedLines > 0) {
      const currency = db.prepare('SELECT id, currency FROM deal WHERE workspace_id = ? AND id IN (?, ?)').all(ctx.workspaceId, survivor.id, merged.id) as { id: string; currency: string }[];
      if (new Set(currency.map((c) => c.currency)).size > 1) {
        return err('invalid_input', { field: 'mergedId', reason: 'deals with lines in two currencies' });
      }
      if (count(survivor.id) === 0) {
        const own = db.prepare('SELECT title, value_minor FROM deal WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, survivor.id) as { title: string; value_minor: number };
        if (own.value_minor > 0) {
          db.prepare(
            `INSERT INTO deal_line (id, workspace_id, deal_id, position, item_id, description, quantity_milli, unit_price_minor, tax_code, created_at)
             VALUES (?, ?, ?, 1, NULL, ?, 1000, ?, NULL, ?)`,
          ).run(ctx.ids.next('dline'), ctx.workspaceId, survivor.id, own.title, own.value_minor, now);
        }
      }
      db.prepare('UPDATE deal_line SET deal_id = ?, position = position + ? WHERE workspace_id = ? AND deal_id = ?').run(survivor.id, count(survivor.id), ctx.workspaceId, merged.id);
      const revalued = revalue(survivor.id);
      if (!revalued.ok) return revalued;
    }
    const linesMoved = mergedLines;
    db.prepare('UPDATE deal SET archived_at = ?, merged_into = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(now, survivor.id, now, ctx.workspaceId, merged.id);
    recordDealHistory(ctx, survivor.id, 'deals_merge', [
      { field: 'mergedFrom', from: null, to: merged.id },
      { field: 'mergeReason', from: null, to: reason },
    ]);
    recordDealHistory(ctx, merged.id, 'deals_merge', [
      { field: 'mergedInto', from: null, to: survivor.id },
      { field: 'archived', from: 'no', to: 'yes' },
      { field: 'mergeReason', from: null, to: reason },
    ]);
    logActivity(ctx, {
      contactId: survivor.contact_id,
      dealId: survivor.id,
      kind: 'note',
      body: `Deal zusammengeführt: ${merged.title} in ${survivor.title} (${reason})`,
    });
    return ok({
      survivorId: survivor.id,
      mergedId: merged.id,
      mergedDealId: merged.id,
      movedActivities,
      movedTasks,
      quoteMoved,
      movedDocuments,
      movedFiles,
      linesMoved,
      fieldsDropped,
    });
  };
  return idempotentWrite(ctx, 'deals_merge', input.idempotencyKey, run);
}

// --- Activity types (US-C01.20, row act-types) ----------------------------------------------------

const BUILT_IN_LABELS: Readonly<Record<string, string>> = {
  Notiz: 'note',
  Anruf: 'call',
  'E-Mail': 'email',
  Termin: 'meeting',
  Aufgabe: 'task',
};
const KINDS = new Set(['note', 'call', 'email', 'meeting', 'task']);

export interface ActivityType {
  label: string;
  kind: string;
}

/**
 * The workspace's activity types (`deals.activity_types`): each entry `Label=kind` or a built-in label (Notiz,
 * Anruf, E-Mail, Termin, Aufgabe). The stored kind stays the OP5 enum, so every reader of it is unchanged. An entry
 * whose kind is not one of the five is not a type: it lands in `invalid`, and an activity cannot name it.
 */
export function activityTypes(ctx: WorkspaceContext): { types: ActivityType[]; invalid: string[] } {
  const types: ActivityType[] = [];
  const invalid: string[] = [];
  for (const entry of splitList(getSetting<string>(ctx, 'deals.activity_types'))) {
    const eq = entry.indexOf('=');
    const label = (eq === -1 ? entry : entry.slice(0, eq)).trim();
    const kind = eq === -1 ? BUILT_IN_LABELS[label] : entry.slice(eq + 1).trim();
    if (label === '' || kind === undefined || !KINDS.has(kind)) invalid.push(entry);
    else if (!types.some((t) => t.label === label)) types.push({ label, kind });
  }
  return { types, invalid };
}

/** Resolve an activity's `type` label to its stored kind; answers the refusal for a label not on the list. */
export function resolveActivityType(ctx: WorkspaceContext, type: unknown, kind: unknown): Result | ActivityType {
  const { types } = activityTypes(ctx);
  const found = typeof type === 'string' ? types.find((t) => t.label === type.trim()) : undefined;
  if (found === undefined) return err('invalid_input', { field: 'type', reason: 'an entry of deals.activity_types', allowed: types.map((t) => t.label) });
  if (kind !== undefined && kind !== found.kind) return err('invalid_input', { field: 'kind', reason: `the type ${found.label} is a ${found.kind}` });
  return found;
}

// --- Lead inbox and the move across pipelines (US-C01.16) -----------------------------------------

/** True when `deals.leads` is on. */
export function leadsOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'deals.leads') === 'on';
}

const LEAD_STAGES: readonly { name: string; probability: number; outcome: string | null }[] = [
  { name: 'Neu', probability: 5, outcome: null },
  { name: 'In Prüfung', probability: 10, outcome: null },
  { name: 'Verworfen', probability: 0, outcome: 'lost' },
];

/** The workspace's active lead inbox, if any. */
export function readLeadInbox(ctx: WorkspaceContext): PipelineRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM pipeline WHERE workspace_id = ? AND is_lead_inbox = 1 AND archived_at IS NULL ORDER BY created_at LIMIT 1')
    .get(ctx.workspaceId) as PipelineRow | undefined;
}

/** The lead inbox, seeded once (a write-side act, like the default funnel): "Leads" with Neu, In Prüfung, Verworfen. */
export function ensureLeadInbox(ctx: WorkspaceContext): PipelineRow {
  const existing = readLeadInbox(ctx);
  if (existing !== undefined) return existing;
  const now = ctx.clock.now();
  const id = ctx.ids.next('pipeline');
  ctx.store.db
    .prepare('INSERT INTO pipeline (id, workspace_id, name, created_at, updated_at, is_lead_inbox) VALUES (?, ?, ?, ?, ?, 1)')
    .run(id, ctx.workspaceId, 'Leads', now, now);
  LEAD_STAGES.forEach((stage, index) => {
    ctx.store.db
      .prepare(
        `INSERT INTO pipeline_stage (id, workspace_id, pipeline_id, name, sort, probability, outcome, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('stage'), ctx.workspaceId, id, stage.name, index, stage.probability, stage.outcome, now, now);
  });
  return readPipeline(ctx, id) as PipelineRow;
}

/**
 * Where a deal lands when it moves into another pipeline: the named stage of that pipeline, else its first open
 * stage. An archived pipeline or stage, a stage of another pipeline, or a terminal stage refuses.
 */
export function crossPipelineTarget(ctx: WorkspaceContext, pipelineId: string, stageId: string | undefined): Result | { stageId: string; probability: number; name: string } {
  const pipeline = readPipeline(ctx, pipelineId);
  if (pipeline === undefined) return err('not_found', { pipelineId });
  if (pipeline.archived_at != null) return err('invalid_input', { field: 'pipelineId', reason: 'an archived pipeline' });
  if (stageId !== undefined) {
    const stage = readStage(ctx, stageId);
    if (stage === undefined || stage.pipeline_id !== pipeline.id) return err('stage_not_in_pipeline', { stageId, pipelineId: pipeline.id });
    if (stage.outcome !== null) return err('terminal_stage_use_mark', { stageId: stage.id, outcome: stage.outcome });
    if (stage.archived_at != null) return err('invalid_input', { field: 'stageId', reason: 'an archived stage', stageId: stage.id });
    return { stageId: stage.id, probability: stage.probability, name: stage.name };
  }
  const first = firstOpenStage(ctx, pipeline.id);
  if (first === undefined) return err('pipeline_has_no_open_stage', { pipelineId: pipeline.id });
  return { stageId: first.id, probability: first.probability, name: first.name };
}

// --- Idle deals (US-C01.15, row pipe-rot) ---------------------------------------------------------

const DAY_MS = 86_400_000;

/**
 * How many whole days an open deal has sat in its current stage (since its last stage change, else its creation),
 * and whether that is longer than the stage's `rot_days`. A stage without `rot_days` never marks a card.
 */
export function idleOf(ctx: WorkspaceContext, deal: { id: string; status: string; stage_id: string; created_at: string }, rotDays: number | null): { idleDays: number; rotting: boolean } | null {
  if (deal.status !== 'open') return null;
  const last = ctx.store.db
    .prepare(`SELECT MAX(at) AS at FROM deal_history WHERE workspace_id = ? AND deal_id = ? AND field = 'stageId'`)
    .get(ctx.workspaceId, deal.id) as { at: string | null };
  const since = last.at ?? deal.created_at;
  const idleDays = Math.max(0, Math.floor((Date.parse(ctx.clock.now()) - Date.parse(since)) / DAY_MS));
  return { idleDays, rotting: rotDays !== null && idleDays > rotDays };
}

/** True when a pipeline sums unweighted (`weighted = 0`, US-C01.15 pipe-weighted). */
export function isUnweighted(row: { weighted?: number | null }): boolean {
  return row.weighted === 0;
}

/** The workspace's stages by id with their `rot_days` (for the board read). */
export function rotDaysByStage(ctx: WorkspaceContext, pipelineId: string): Map<string, number | null> {
  return new Map(listStages(ctx, pipelineId).map((s) => [s.id, (s as { rot_days?: number | null }).rot_days ?? null]));
}
