/**
 * C01 pipelines & stages: the configurable per-workspace funnel the deal spine hangs on.
 *
 * This IS the OP10 flexible surface for pipeline shape (spec §6b): each workspace defines its own
 * stage set per pipeline, including which stage flags `won`/`lost` and each stage's default
 * `probability`. The one FIXED mechanism threaded through it is the stage→status derivation: an
 * `outcome`-flagged stage closes a deal, and only `markDeal` may perform that move (spec §6b Fixed,
 * "one door"), so the configurable names can never smuggle a fourth terminal state past C02/C03.
 *
 * SEEDING IS A WRITE-SIDE ACT. `ensureDefaultPipeline` runs from `createDeal` (and nothing else):
 * a workspace that has never touched deals gets the default funnel the moment it mints its first
 * deal, and `deals_list`, a read verb, writes nothing ever (spec §2 US-C01.1 Empty, reconciled).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isStageOutcome } from './enums.js';
import { idempotentWrite } from './memo.js';
import { getSetting } from '../settings/index.js';

/** Whole days from 1 to 3650, or null (off): a stage's `rotDays` (US-C01.15 pipe-rot). */
function validRotDays(v: unknown): boolean {
  return v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 3650);
}

export interface PipelineRow {
  id: string;
  workspace_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  /** D235 W3 (US-C01.15): when the pipeline was archived; NULL while active. */
  archived_at?: string | null;
  /** D235 W5 (US-C01.15 pipe-weighted): 0 sums unweighted; NULL or 1 weighted (today's). */
  weighted?: number | null;
  /** D235 W5 (US-C01.16 lead-inbox): 1 on the one lead inbox pipeline. */
  is_lead_inbox?: number | null;
}

export interface StageRow {
  id: string;
  workspace_id: string;
  pipeline_id: string;
  name: string;
  sort: number;
  probability: number;
  outcome: string | null;
  created_at: string;
  updated_at: string;
  /** D235 W3 (US-C01.15): when the stage was archived; NULL while active. */
  archived_at?: string | null;
  /** D235 W5 (US-C01.15 pipe-rot): days a card may sit in the stage before it is marked idle; NULL is off. */
  rot_days?: number | null;
}

export function mapPipeline(row: PipelineRow) {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
    weighted: row.weighted !== 0,
    isLeadInbox: row.is_lead_inbox === 1,
  };
}

export function mapStage(row: StageRow) {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    name: row.name,
    sort: row.sort,
    probability: row.probability,
    outcome: row.outcome,
    archivedAt: row.archived_at ?? null,
    rotDays: row.rot_days ?? null,
  };
}

export function readPipeline(ctx: WorkspaceContext, pipelineId: string): PipelineRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM pipeline WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, pipelineId) as PipelineRow | undefined;
}

export function readStage(ctx: WorkspaceContext, stageId: string): StageRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM pipeline_stage WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, stageId) as StageRow | undefined;
}

export function listStages(ctx: WorkspaceContext, pipelineId: string): StageRow[] {
  return ctx.store.db
    .prepare(
      // D235 W3 (US-C01.15): an archived stage is off the board, out of the first-open and outcome picks.
      'SELECT * FROM pipeline_stage WHERE workspace_id = ? AND pipeline_id = ? AND archived_at IS NULL ORDER BY sort, created_at',
    )
    .all(ctx.workspaceId, pipelineId) as StageRow[];
}

/** The first non-terminal stage in sort order: where a new or reopened deal lands. */
export function firstOpenStage(ctx: WorkspaceContext, pipelineId: string): StageRow | undefined {
  return listStages(ctx, pipelineId).find((s) => s.outcome === null);
}

/** The pipeline's outcome stage for a terminal status, when the workspace configured one. */
export function outcomeStage(
  ctx: WorkspaceContext,
  pipelineId: string,
  outcome: string,
): StageRow | undefined {
  return listStages(ctx, pipelineId).find((s) => s.outcome === outcome);
}

/**
 * The default funnel, seeded ONCE per workspace by the first deal write when no pipeline exists.
 * Stage names are workspace DATA from that moment on (de-CH, the product's home register, and
 * freely renameable through `pipeline_stages_upsert`); the probabilities are conventional defaults,
 * not statutory figures.
 */
const DEFAULT_STAGES: readonly { name: string; probability: number; outcome: string | null }[] = [
  { name: 'Lead', probability: 10, outcome: null },
  { name: 'Qualifiziert', probability: 35, outcome: null },
  { name: 'Offerte', probability: 60, outcome: null },
  { name: 'Gewonnen', probability: 100, outcome: 'won' },
  { name: 'Verloren', probability: 0, outcome: 'lost' },
];

export function ensureDefaultPipeline(ctx: WorkspaceContext): PipelineRow {
  const existing = ctx.store.db
    // D235 W5 (US-C01.16): the lead inbox is never the default funnel.
    .prepare('SELECT * FROM pipeline WHERE workspace_id = ? AND archived_at IS NULL AND is_lead_inbox IS NOT 1 ORDER BY created_at LIMIT 1')
    .get(ctx.workspaceId) as PipelineRow | undefined;
  if (existing !== undefined) return existing;

  const now = ctx.clock.now();
  const id = ctx.ids.next('pipeline');
  ctx.store.db
    .prepare('INSERT INTO pipeline (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, 'Pipeline', now, now);
  DEFAULT_STAGES.forEach((stage, index) => {
    ctx.store.db
      .prepare(
        `INSERT INTO pipeline_stage (id, workspace_id, pipeline_id, name, sort, probability, outcome, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('stage'), ctx.workspaceId, id, stage.name, index, stage.probability, stage.outcome, now, now);
  });
  return readPipeline(ctx, id) as PipelineRow;
}

// --- The §6b write pair -------------------------------------------------------------------------

export interface UpsertPipelineInput {
  pipelineId?: string;
  name?: string;
  /** D235 W3 (US-C01.15, pipe-archive): true archives the pipeline, false brings it back. */
  archived?: boolean;
  /** D235 W5 (US-C01.15, pipe-weighted): false shows the pipeline unweighted on the board and in C03. */
  weighted?: boolean;
  /** D235 W5 (US-C01.16, lead-inbox): true makes this the lead inbox (under `deals.leads = on`; one per workspace). */
  isLeadInbox?: boolean;
  idempotencyKey?: string;
}

/** Create a pipeline, or rename an existing one by its id. */
export function upsertPipeline(ctx: WorkspaceContext, input: UpsertPipelineInput): Result {
  if (input.weighted !== undefined && typeof input.weighted !== 'boolean') return err('invalid_input', { field: 'weighted' });
  if (input.isLeadInbox !== undefined && typeof input.isLeadInbox !== 'boolean') return err('invalid_input', { field: 'isLeadInbox' });
  if (input.isLeadInbox === true && getSetting<string>(ctx, 'deals.leads') !== 'on') {
    return err('invalid_state', { reason: 'deals.leads is off', setting: 'deals.leads' });
  }
  // The W5 record fields (each absent leaves the row as it is).
  const writeFlags = (id: string): Result | null => {
    if (input.weighted !== undefined) {
      ctx.store.db.prepare('UPDATE pipeline SET weighted = ? WHERE workspace_id = ? AND id = ?').run(input.weighted ? 1 : 0, ctx.workspaceId, id);
    }
    if (input.isLeadInbox !== undefined) {
      if (input.isLeadInbox) {
        const other = ctx.store.db
          .prepare('SELECT id FROM pipeline WHERE workspace_id = ? AND is_lead_inbox = 1 AND archived_at IS NULL AND id <> ?')
          .get(ctx.workspaceId, id) as { id: string } | undefined;
        if (other !== undefined) return err('invalid_input', { field: 'isLeadInbox', reason: 'one lead inbox per workspace', pipelineId: other.id });
      }
      ctx.store.db.prepare('UPDATE pipeline SET is_lead_inbox = ? WHERE workspace_id = ? AND id = ?').run(input.isLeadInbox ? 1 : null, ctx.workspaceId, id);
    }
    return null;
  };
  const run = (): Result => {
    if (input.pipelineId !== undefined) {
      const row = readPipeline(ctx, input.pipelineId);
      if (row === undefined) return err('not_found', { pipelineId: input.pipelineId });
      if (typeof input.name === 'string' && input.name.trim().length > 0) {
        ctx.store.db
          .prepare('UPDATE pipeline SET name = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
          .run(input.name.trim(), ctx.clock.now(), ctx.workspaceId, row.id);
      }
      if (input.archived !== undefined && (row.archived_at != null) !== input.archived) {
        ctx.store.db
          .prepare('UPDATE pipeline SET archived_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
          .run(input.archived ? ctx.clock.now() : null, ctx.clock.now(), ctx.workspaceId, row.id);
      }
      const flagged = writeFlags(row.id);
      if (flagged !== null) return flagged;
      return ok({ pipelineId: row.id, pipeline: mapPipeline(readPipeline(ctx, row.id) as PipelineRow), created: false });
    }
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      return err('invalid_input', { field: 'name' });
    }
    const now = ctx.clock.now();
    const id = ctx.ids.next('pipeline');
    ctx.store.db
      .prepare('INSERT INTO pipeline (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, input.name.trim(), now, now);
    const flagged = writeFlags(id);
    if (flagged !== null) return flagged;
    return ok({ pipelineId: id, pipeline: mapPipeline(readPipeline(ctx, id) as PipelineRow), created: true });
  };

  return idempotentWrite(ctx, 'pipelines_upsert', input.idempotencyKey, run);
}

export interface UpsertStageInput {
  pipelineId: string;
  stageId?: string;
  name?: string;
  sort?: number;
  probability?: number;
  /** 'won' | 'lost' to flag a terminal stage, null to clear the flag, absent to leave it. */
  outcome?: string | null;
  /** D235 W3 (US-C01.15, pipe-archive): true archives the stage (refused stage_has_deals while open deals sit in it,
   * unless `moveToStageId` names an open stage of the same pipeline they move to), false brings it back. */
  archived?: boolean;
  moveToStageId?: string;
  /** D235 W5 (US-C01.15, pipe-rot): days before a card in the stage is marked idle (1 to 3650); null turns it off. */
  rotDays?: number | null;
  idempotencyKey?: string;
}

/**
 * Create a stage on a pipeline, or patch one by its id (name, sort, default probability, outcome
 * flag). A stage's `probability` is validated 0-100 HERE, the one place a default enters the system
 * (spec §2 US-C01.1 Boundary: never silently clamped later).
 */
export function upsertPipelineStage(ctx: WorkspaceContext, input: UpsertStageInput): Result {
  const pipeline = readPipeline(ctx, input.pipelineId);
  if (pipeline === undefined) return err('not_found', { pipelineId: input.pipelineId });
  if (input.probability !== undefined) {
    if (!Number.isInteger(input.probability) || input.probability < 0 || input.probability > 100) {
      return err('invalid_input', { field: 'probability' });
    }
  }
  if (input.outcome !== undefined && input.outcome !== null && !isStageOutcome(input.outcome)) {
    return err('invalid_input', { field: 'outcome', allowed: ['won', 'lost', null] });
  }
  if (input.rotDays !== undefined && !validRotDays(input.rotDays)) return err('invalid_input', { field: 'rotDays', reason: 'whole days from 1 to 3650, or null' });
  const writeRot = (id: string): void => {
    if (input.rotDays !== undefined) ctx.store.db.prepare('UPDATE pipeline_stage SET rot_days = ? WHERE workspace_id = ? AND id = ?').run(input.rotDays, ctx.workspaceId, id);
  };

  const run = (): Result => {
    const now = ctx.clock.now();
    if (input.stageId !== undefined) {
      const row = readStage(ctx, input.stageId);
      if (row === undefined || row.pipeline_id !== pipeline.id) {
        return err('not_found', { stageId: input.stageId });
      }
      if (input.archived === true && row.archived_at == null) {
        // The won and lost stages close deals; they stay while the pipeline is active.
        if (row.outcome !== null && pipeline.archived_at == null) {
          return err('invalid_input', { field: 'archived', reason: 'an outcome stage of an active pipeline', stageId: row.id });
        }
        const open = ctx.store.db
          .prepare(`SELECT id, stage_id, probability, probability_overridden FROM deal WHERE workspace_id = ? AND stage_id = ? AND status = 'open'`)
          .all(ctx.workspaceId, row.id) as { id: string; stage_id: string; probability: number; probability_overridden: number }[];
        if (open.length > 0) {
          if (input.moveToStageId === undefined) return err('stage_has_deals', { stageId: row.id, openDeals: open.length });
          const target = readStage(ctx, input.moveToStageId);
          if (target === undefined || target.pipeline_id !== pipeline.id || target.outcome !== null || target.archived_at != null || target.id === row.id) {
            return err('invalid_input', { field: 'moveToStageId', moveToStageId: input.moveToStageId });
          }
          const move = ctx.store.db.prepare('UPDATE deal SET stage_id = ?, probability = ?, updated_at = ? WHERE workspace_id = ? AND id = ?');
          const trail = ctx.store.db.prepare(
            `INSERT INTO deal_history (id, workspace_id, deal_id, verb, field, from_value, to_value, actor, at)
             VALUES (?, ?, ?, 'pipeline_stages_upsert', 'stageId', ?, ?, ?, ?)`,
          );
          for (const d of open) {
            move.run(target.id, d.probability_overridden === 1 ? d.probability : target.probability, now, ctx.workspaceId, d.id);
            trail.run(ctx.ids.next('dhis'), ctx.workspaceId, d.id, row.id, target.id, ctx.actor, now);
          }
        }
      }
      if (input.archived !== undefined && (row.archived_at != null) !== input.archived) {
        ctx.store.db
          .prepare('UPDATE pipeline_stage SET archived_at = ? WHERE workspace_id = ? AND id = ?')
          .run(input.archived ? now : null, ctx.workspaceId, row.id);
      }
      ctx.store.db
        .prepare(
          `UPDATE pipeline_stage
              SET name = ?, sort = ?, probability = ?, outcome = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(
          typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : row.name,
          input.sort ?? row.sort,
          input.probability ?? row.probability,
          input.outcome === undefined ? row.outcome : input.outcome,
          now,
          ctx.workspaceId,
          row.id,
        );
      writeRot(row.id);
      return ok({ stageId: row.id, stage: mapStage(readStage(ctx, row.id) as StageRow), created: false });
    }
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      return err('invalid_input', { field: 'name' });
    }
    const id = ctx.ids.next('stage');
    const maxSort = ctx.store.db
      .prepare('SELECT COALESCE(MAX(sort), -1) AS s FROM pipeline_stage WHERE workspace_id = ? AND pipeline_id = ?')
      .get(ctx.workspaceId, pipeline.id) as { s: number };
    ctx.store.db
      .prepare(
        `INSERT INTO pipeline_stage (id, workspace_id, pipeline_id, name, sort, probability, outcome, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        pipeline.id,
        input.name.trim(),
        input.sort ?? maxSort.s + 1,
        input.probability ?? 0,
        input.outcome ?? null,
        now,
        now,
      );
    writeRot(id);
    return ok({ stageId: id, stage: mapStage(readStage(ctx, id) as StageRow), created: true });
  };

  return idempotentWrite(ctx, 'pipeline_stages_upsert', input.idempotencyKey, run);
}
