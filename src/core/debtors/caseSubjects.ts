/**
 * D344 part 2: which invoices, amounts held back and reminder runs words typed about a person can stand beside. The rows
 * as they are now do not say it all (critic round 3 S2): an invoice is taken out of a run, a run is discarded or drops a line at
 * its issue. What still says so are the append-only record of the changes and the kept answers of earlier calls. An
 * issued invoice keeps its customer, and beside a draft no such word is ever kept (`./caseCalls.ts`). §H-TENANT on every table of every read.
 */

import type { WorkspaceContext } from '../context.js';

export interface CaseSubjects {
  /** The records of amounts held back on their invoices. */
  readonly heldBack: readonly string[];
  /** The reminder runs that name or ever named them, by their own id or by the id of the proposal that made them. */
  readonly runs: ReadonlySet<string>;
  /**
   * Every run the book has or had, and the proposals whose answer says whom they reached. A call for a run that names none of
   * them reached nobody, so nobody can say whom its reason was about. Undefined where nobody could have meant them: they
   * never had an issued invoice.
   */
  readonly allRuns: ReadonlySet<string> | undefined;
  /** Why credits were handled another way when that left everybody out: kept without a run, so it may be about anybody. */
  readonly withoutRun: readonly string[];
}

type Json = Record<string, unknown>;

const parsedCopy = (json: string | null): unknown => {
  try {
    return json === null ? undefined : JSON.parse(json);
  } catch {
    return undefined; // Not a record of ours: the prose sweeps read it as text.
  }
};

const namesOneOf = (value: unknown, ids: ReadonlySet<string>): boolean =>
  typeof value === 'string' ? ids.has(value) : value !== null && typeof value === 'object' && Object.values(value).some((v) => namesOneOf(v, ids));

function eachObject(value: unknown, visit: (o: Json) => void): void {
  if (value === null || typeof value !== 'object') return;
  if (!Array.isArray(value)) visit(value as Json);
  for (const v of Object.values(value)) eachObject(v, visit);
}

/** The kept answers that name a reminder run. */
function answersNamingRuns(ctx: WorkspaceContext, runId?: string): { id: string | null; answer: unknown }[] {
  const like = runId === undefined ? '%"runId"%' : `%${JSON.stringify(runId)}%`;
  return (ctx.store.db
    .prepare(
      `SELECT NULL AS id, result_json AS answer FROM idempotency WHERE workspace_id = ? AND verb LIKE '%dunning_run' AND result_json LIKE ?
       UNION ALL SELECT id, result_json FROM agent_action WHERE workspace_id = ? AND action_tool LIKE '%dunning_run' AND result_json LIKE ?`,
    )
    .all(ctx.workspaceId, like, ctx.workspaceId, like) as { id: string | null; answer: string }[]).map((r) => ({ id: r.id, answer: parsedCopy(r.answer) }));
}

/** The runs that name these contacts in their rows: a line, a recorded change, or a credit that left them out. */
function runsOfRows(ctx: WorkspaceContext, contactIds: readonly string[]): string[] {
  const marks = contactIds.map(() => '?').join(', ');
  return (ctx.store.db
    .prepare(
      `SELECT run_id AS id FROM dunning_item WHERE workspace_id = ? AND debtor_id IN (${marks})
       UNION SELECT e.run_id FROM dunning_run_edit e JOIN document d ON d.id = e.document_id AND d.workspace_id = e.workspace_id
              WHERE e.workspace_id = ? AND d.contact_id IN (${marks})
       UNION SELECT run_id FROM dunning_credit WHERE workspace_id = ? AND run_id IS NOT NULL AND debtor_id IN (${marks})`,
    )
    .all(ctx.workspaceId, ...contactIds, ctx.workspaceId, ...contactIds, ctx.workspaceId, ...contactIds) as { id: string }[]).map((r) => r.id);
}

function everyRun(ctx: WorkspaceContext, answers: readonly { id: string | null; answer: unknown }[]): Set<string> {
  const all = new Set((ctx.store.db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string }[]).map((r) => r.id));
  for (const { id, answer } of answers) {
    eachObject(answer, (o) => {
      // A run that was discarded left its row, never the answers that named it.
      if (typeof o['runId'] === 'string') all.add(o['runId']);
      if (id !== null && (typeof o['runId'] === 'string' || (Array.isArray(o['leftOut']) && o['leftOut'].length > 0))) all.add(id);
    });
  }
  return all;
}

export function caseSubjectsOf(ctx: WorkspaceContext, contactIds: readonly string[]): CaseSubjects {
  if (contactIds.length === 0) return { heldBack: [], runs: new Set(), allRuns: undefined, withoutRun: [] };
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const marks = contactIds.map(() => '?').join(', ');
  const idsOf = (sql: string): string[] => (db.prepare(sql).all(ws, ...contactIds) as { id: string }[]).map((r) => r.id);
  const heldBack = idsOf(
    `SELECT DISTINCT x.held_back_id AS id FROM invoice_held_back x JOIN document d ON d.id = x.document_id AND d.workspace_id = x.workspace_id
      WHERE x.workspace_id = ? AND d.contact_id IN (${marks})`,
  );
  const ids = new Set([...contactIds, ...heldBack, ...idsOf(`SELECT id FROM document WHERE workspace_id = ? AND contact_id IN (${marks})`)]);

  const runs = new Set(runsOfRows(ctx, contactIds));
  const answers = answersNamingRuns(ctx);
  for (const { answer } of answers) {
    eachObject(answer, (o) => {
      if (typeof o['runId'] === 'string' && namesOneOf(o, ids)) runs.add(o['runId']);
    });
  }
  // The recorded call behind a proposal names neither the run nor the person, only the proposal.
  for (const { id, answer } of answers) if (id !== null && (namesOneOf(answer, runs) || namesOneOf(answer, ids))) runs.add(id);
  const invoiced = idsOf(`SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND status <> 'draft' AND contact_id IN (${marks}) LIMIT 1`).length > 0;
  if (!invoiced) return { heldBack, runs, allRuns: undefined, withoutRun: [] };
  const alone = db.prepare('SELECT override_reason AS reason FROM dunning_credit WHERE workspace_id = ? AND run_id IS NULL AND override_reason IS NOT NULL').all(ws) as { reason: string }[];
  return { heldBack, runs, allRuns: everyRun(ctx, answers), withoutRun: alone.map((r) => r.reason) };
}

/**
 * Every invoice a run holds or ever held, for a word typed about the whole run: its lines, the recorded changes, the
 * credits that left somebody out, and the kept answers that listed its lines.
 */
export function invoicesEverOnRun(ctx: WorkspaceContext, runId: string): Set<string> {
  const out = new Set(
    (ctx.store.db
      .prepare(
        `SELECT document_id AS id FROM dunning_item WHERE workspace_id = ? AND run_id = ?
         UNION SELECT document_id FROM dunning_run_edit WHERE workspace_id = ? AND run_id = ?
         UNION SELECT j.value FROM dunning_credit c, json_each(c.document_ids) j WHERE c.workspace_id = ? AND c.run_id = ? AND c.document_ids IS NOT NULL`,
      )
      .all(ctx.workspaceId, runId, ctx.workspaceId, runId, ctx.workspaceId, runId) as { id: string }[]).map((r) => r.id),
  );
  for (const { answer } of answersNamingRuns(ctx, runId)) {
    eachObject(answer, (o) => {
      if (o['runId'] !== runId || !Array.isArray(o['items'])) return;
      for (const i of o['items'] as Json[]) if (typeof i?.['documentId'] === 'string') out.add(i['documentId']);
    });
  }
  return out;
}
