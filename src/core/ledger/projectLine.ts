/**
 * D285 KR1 (US-A01.K28, pt-line): the project on the journal line.
 *
 * Three pieces, one module:
 *
 *  1. THE COLUMN. `journal_line.project_id` (ADDITIVE_COLUMNS, `ALTER TABLE ADD COLUMN`, nullable, no default, never a
 *     table rebuild: a rebuild re-inserts posted lines and `journal_line_no_insert_posted` aborts that, N13). A new line
 *     takes `project` through `post_entry`, `save_draft` and `compose_entry` while `ledger.project_on_line` is `on`.
 *  2. THE LINK. A line posted before the column existed is frozen (`journal_line_no_update_posted`), so writing a
 *     project into it is refused by construction and relaxing the trigger is not allowed (KR-1). Its project lives in
 *     the INSERT-ONLY link table `journal_line_project`, filled from the five side tables that already name a project
 *     (`vendor_bill` with its lines and splits, `expense_line`, the wage journal's project per line as source
 *     `wage_line`, read through the payroll door, `time_entry` through its invoice line, `po_line`, which books no
 *     line) by `project_line_link`, after the dry run `project_line_link_preview`. A row is never updated or deleted
 *     (two triggers); a second run inserts nothing for a line already linked (the key exists and the plan skips it).
 *  3. THE READER. `projectOfLine(ctx, lineId)` answers the column, else the link, else none, inside the caller's
 *     workspace (§H-TENANT: a line of another workspace answers none, never its project). Every read of ONE line's
 *     project goes through it (`get_entry`, `compose_entry` decompose, `reverse_entry`'s mirror, the link run). The
 *     Projekterfolg (`../costing/components.ts`, KR1-C1) is the one deliberate exception: it counts the side tables
 *     itself, so it reads the COLUMN of lines no side table owns, never a link (a link only restates a side row it
 *     already counts).
 *
 * The rules a new line's project is held to (`projectLineRule`): the setting must be `on` (else `feature_off`), the
 * project must be one of this workspace (else `not_found`), and the line must be a P&L line, an account of type income
 * or expense (else `project_not_allowed`): the project is never on a counter or balance line. A reversal is exempt
 * from the setting only: it mirrors what its line carries. A closed project is accepted, as a bill or Spesen line on
 * one is today (ruling KR1-R3): B00 has no per-project posting switch yet.
 *
 * Browser-pure (no `node:` import): `postEntry` imports it and its runtime closure is held browser-pure by
 * `test/style/studio-sees-payloads.test.mjs`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { requireString } from './inputGuards.js';
import { wageLineProjects } from '../payroll/lineProject.js';

/** The setting that lets a new line take a project (D285 KR1). Default `off`: today, no line carries one. */
export const PROJECT_ON_LINE_KEY = 'ledger.project_on_line';

/** The account types a project may sit on: the Erfolgsrechnung's. */
export const PROJECT_LINE_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['income', 'expense']);

export { PROJECT_LINE_SCHEMA_SQL } from './projectLineSchema.js';

// --- The reader ------------------------------------------------------------------------------------------------------

/**
 * THE reader: the project of one journal line, the column, else the link, else null. §H-TENANT: the line is read only
 * through an entry of the caller's workspace, and the link only under the caller's workspace id, so a line or a link
 * of another workspace answers null.
 */
export function projectOfLine(ctx: WorkspaceContext, lineId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT l.project_id AS col,
              (SELECT p.project_id FROM journal_line_project p WHERE p.workspace_id = e.workspace_id AND p.line_id = l.id) AS link
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, lineId) as { col: string | null; link: string | null } | undefined;
  if (row === undefined) return null;
  return row.col ?? row.link ?? null;
}

/** The same reader for every line of one entry of this workspace, keyed by line id (lines with no project absent). */
export function projectsOfEntry(ctx: WorkspaceContext, entryId: string): Map<string, string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.project_id AS col,
              (SELECT p.project_id FROM journal_line_project p WHERE p.workspace_id = e.workspace_id AND p.line_id = l.id) AS link
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.id = ?`,
    )
    .all(ctx.workspaceId, entryId) as { id: string; col: string | null; link: string | null }[];
  const out = new Map<string, string>();
  for (const r of rows) {
    const p = r.col ?? r.link;
    if (p !== null) out.set(r.id, p);
  }
  return out;
}

// --- The rule a new line is held to ----------------------------------------------------------------------------------

interface ProjectLineInput {
  account: string;
  project?: string;
}

/** The shape check, shared with every path that writes a line: a project is a non-empty string or absent. */
export function projectShapeError(line: { account: string; project?: unknown }): Err | null {
  if (line.project === undefined) return null;
  if (typeof line.project !== 'string' || line.project.length === 0) {
    return err('invalid_line', { account: line.account, reason: 'project must be a non-empty string' });
  }
  return null;
}

/**
 * The project rules of a new or draft line: the setting (unless `carried`, a reversal mirroring its line), the
 * project of this workspace (`not_found`), and a P&L account (`project_not_allowed`). Returns null when every line
 * passes, and before any read when no line names a project (today's postings read nothing more).
 */
export function projectLineRule(ctx: WorkspaceContext, lines: readonly ProjectLineInput[], opts: { carried: boolean }): Err | null {
  const tagged = lines.filter((l) => l.project !== undefined);
  if (tagged.length === 0) return null;
  if (!opts.carried && getSetting<string>(ctx, PROJECT_ON_LINE_KEY) !== 'on') {
    return err('feature_off', { setting: PROJECT_ON_LINE_KEY, field: 'project' });
  }
  for (const line of tagged) {
    const project = ctx.store.db
      .prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.project) as { id: string } | undefined;
    if (project === undefined) return err('not_found', { project: line.project });
    const account = ctx.store.db
      .prepare('SELECT number, type FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.account) as { number: string; type: string } | undefined;
    // An unknown account is the line validator's refusal (`invalid_account`), which runs first.
    if (account !== undefined && !PROJECT_LINE_ACCOUNT_TYPES.has(account.type)) {
      return err('project_not_allowed', {
        account: line.account,
        accountNumber: account.number,
        accountType: account.type,
        project: line.project,
        reason: 'a project sits on an income or expense line, never on a balance line',
      });
    }
  }
  return null;
}

// --- The link run ----------------------------------------------------------------------------------------------------

/** The side tables, in the order a line named by two of them takes its source from. */
export const PROJECT_LINK_SOURCES = ['vendor_bill', 'expense_line', 'wage_line', 'time_entry', 'po_line', 'reversal'] as const;
export type ProjectLinkSource = (typeof PROJECT_LINK_SOURCES)[number];

/** One part of a side row: on this account (and cost centre, unless `anyCostCentre`), this project or none. */
interface Part {
  entryId: string;
  account: string;
  costCentre: string | null;
  anyCostCentre: boolean;
  project: string | null;
}

/** A P&L line of a posted entry of this workspace, with what it already carries. */
interface PnlLine {
  id: string;
  entryId: string;
  account: string;
  costCentre: string | null;
  debit: number;
  credit: number;
  carried: string | null;
}

export interface ProjectLinkSourceCount {
  source: ProjectLinkSource;
  /** Lines this source links (preview) or linked (run). */
  lines: number;
  /** Lines this source names that are listed for a person (more than one candidate). */
  listed: number;
  /** Side rows naming a project whose entry has no P&L line they match (nothing to link, reported honestly). */
  unmatched: number;
  /** Why a source links nothing by construction (the PO line books no journal line). */
  note?: string;
}

export interface ProjectLinkListed {
  lineId: string;
  entryId: string;
  account: string;
  costCenter: string | null;
  /** Every project the side tables name for this line; null is a matching part that names none. */
  candidates: (string | null)[];
  sources: ProjectLinkSource[];
}

export interface ProjectLinkPlan {
  links: { lineId: string; projectId: string; source: ProjectLinkSource }[];
  sources: ProjectLinkSourceCount[];
  listed: ProjectLinkListed[];
  /** P&L lines a source named that already carry a project (column or link): skipped, never re-linked. */
  alreadyCarried: number;
}

/** Every posted P&L line of the given entries of this workspace, keyed by entry. */
function pnlLinesOf(ctx: WorkspaceContext, entryIds: ReadonlySet<string>): Map<string, PnlLine[]> {
  const out = new Map<string, PnlLine[]>();
  if (entryIds.size === 0) return out;
  const stmt = ctx.store.db.prepare(
    `SELECT l.id, l.entry_id, l.account_id, l.cost_center_id, l.debit_minor, l.credit_minor,
            COALESCE(l.project_id, (SELECT p.project_id FROM journal_line_project p WHERE p.workspace_id = e.workspace_id AND p.line_id = l.id)) AS carried
       FROM journal_line l
       JOIN journal_entry e ON e.id = l.entry_id
       JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
      WHERE e.workspace_id = ? AND e.id = ? AND e.status = 'posted' AND a.type IN ('income', 'expense')
      ORDER BY l.rowid`,
  );
  for (const entryId of entryIds) {
    const rows = stmt.all(ctx.workspaceId, entryId) as {
      id: string;
      entry_id: string;
      account_id: string;
      cost_center_id: string | null;
      debit_minor: number;
      credit_minor: number;
      carried: string | null;
    }[];
    out.set(
      entryId,
      rows.map((r) => ({ id: r.id, entryId: r.entry_id, account: r.account_id, costCentre: r.cost_center_id, debit: r.debit_minor, credit: r.credit_minor, carried: r.carried })),
    );
  }
  return out;
}

function columnExists(ctx: WorkspaceContext, table: string, column: string): boolean {
  return (ctx.store.db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
}

/** `vendor_bill`: each part (a split, else the line, else the head) with its effective project (the B03 rule). */
function billParts(ctx: WorkspaceContext): Part[] {
  const bills = ctx.store.db
    .prepare(
      `SELECT b.id, b.entry_id, b.expense_account_id, b.cost_center_id, b.project_id
         FROM vendor_bill b JOIN journal_entry e ON e.id = b.entry_id AND e.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? AND b.entry_id IS NOT NULL AND e.status = 'posted'`,
    )
    .all(ctx.workspaceId) as { id: string; entry_id: string; expense_account_id: string; cost_center_id: string | null; project_id: string | null }[];
  const lineStmt = ctx.store.db.prepare(
    'SELECT account_id, cost_center_id, project_id, splits_json FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position',
  );
  const parts: Part[] = [];
  for (const b of bills) {
    const lines = lineStmt.all(ctx.workspaceId, b.id) as { account_id: string; cost_center_id: string | null; project_id: string | null; splits_json: string | null }[];
    const own: Part[] = [];
    if (lines.length === 0) {
      own.push({ entryId: b.entry_id, account: b.expense_account_id, costCentre: b.cost_center_id, anyCostCentre: false, project: b.project_id });
    } else {
      for (const l of lines) {
        const lineProject = l.project_id ?? b.project_id;
        let splits: { costCenterId?: string; projectId?: string }[] = [];
        if (l.splits_json !== null) {
          try {
            const parsed = JSON.parse(l.splits_json) as unknown;
            if (Array.isArray(parsed)) splits = parsed as { costCenterId?: string; projectId?: string }[];
          } catch {
            splits = [];
          }
        }
        if (splits.length === 0) {
          own.push({ entryId: b.entry_id, account: l.account_id, costCentre: l.cost_center_id, anyCostCentre: false, project: lineProject });
          continue;
        }
        for (const sp of splits) {
          own.push({ entryId: b.entry_id, account: l.account_id, costCentre: sp.costCenterId ?? null, anyCostCentre: false, project: sp.projectId ?? lineProject });
        }
      }
    }
    // A bill that names no project anywhere is no side row of this source.
    if (own.some((p) => p.project !== null)) parts.push(...own);
  }
  return parts;
}

/** `expense_line`: each posted line of a posted claim (not the payroll class, which posts nothing here). */
function claimParts(ctx: WorkspaceContext): Part[] {
  const salaryClass = columnExists(ctx, 'expense_line', 'lohnausweis_class') ? " AND (l.lohnausweis_class IS NULL OR l.lohnausweis_class NOT IN ('salary', 'private'))" : '';
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id AS claim_id, c.posted_entry_id, l.expense_account_id, l.cost_center_id, l.project_id
         FROM expense_line l
         JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
         JOIN journal_entry e ON e.id = c.posted_entry_id AND e.workspace_id = c.workspace_id
        WHERE l.workspace_id = ? AND c.posted_entry_id IS NOT NULL AND e.status = 'posted' AND l.expense_account_id IS NOT NULL${salaryClass}`,
    )
    .all(ctx.workspaceId) as { claim_id: string; posted_entry_id: string; expense_account_id: string; cost_center_id: string | null; project_id: string | null }[];
  const tagged = new Set(rows.filter((r) => r.project_id !== null).map((r) => r.claim_id));
  return rows
    .filter((r) => tagged.has(r.claim_id))
    .map((r) => ({ entryId: r.posted_entry_id, account: r.expense_account_id, costCentre: r.cost_center_id, anyCostCentre: false, project: r.project_id }));
}

/**
 * `time_entry`: through `invoice_line_id`, the issued invoice's revenue lines. Every line of such an invoice is a part
 * on its revenue account (any cost centre): a line with time names the project of its time, one without names none.
 */
function timeParts(ctx: WorkspaceContext): Part[] {
  if (!columnExists(ctx, 'time_entry', 'invoice_line_id')) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT d.posted_entry_id, dl.id AS doc_line_id, dl.revenue_account_id,
              (SELECT GROUP_CONCAT(DISTINCT te.project_id) FROM time_entry te WHERE te.workspace_id = dl.workspace_id AND te.invoice_line_id = dl.id) AS projects
         FROM document_line dl
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
         JOIN journal_entry e ON e.id = d.posted_entry_id AND e.workspace_id = d.workspace_id
        WHERE dl.workspace_id = ? AND d.posted_entry_id IS NOT NULL AND e.status = 'posted' AND dl.revenue_account_id IS NOT NULL
          AND d.id IN (SELECT dl2.document_id FROM document_line dl2 JOIN time_entry t2 ON t2.invoice_line_id = dl2.id AND t2.workspace_id = dl2.workspace_id WHERE dl2.workspace_id = ?)`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as { posted_entry_id: string; doc_line_id: string; revenue_account_id: string; projects: string | null }[];
  const parts: Part[] = [];
  for (const r of rows) {
    const projects = r.projects === null ? [null] : r.projects.split(',');
    for (const project of projects) {
      parts.push({ entryId: r.posted_entry_id, account: r.revenue_account_id, costCentre: null, anyCostCentre: true, project });
    }
  }
  return parts;
}

/**
 * `wage_line`: the wage journal's project per line, read through the payroll door (`wageLineProjects`, D296 lint (a)).
 * The row at `lineIndex` names the line at that position of the post's entry, when the account and both amounts agree
 * (the wage journal posts its prepared lines one to one, in order). A row that does not agree is reported unmatched,
 * never guessed.
 */
function wageLinks(ctx: WorkspaceContext): { byLine: Map<string, string>; unmatched: number; entries: Set<string> } {
  const byLine = new Map<string, string>();
  const entries = new Set<string>();
  let unmatched = 0;
  const rows = wageLineProjects(ctx);
  const lineStmt = ctx.store.db.prepare(
    `SELECT l.id, l.account_id, l.debit_minor, l.credit_minor, a.type
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
       JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
      WHERE e.workspace_id = ? AND e.id = ? AND e.status = 'posted' ORDER BY l.rowid`,
  );
  const cache = new Map<string, { id: string; account_id: string; debit_minor: number; credit_minor: number; type: string }[]>();
  for (const r of rows) {
    let lines = cache.get(r.postedEntryId);
    if (lines === undefined) {
      lines = lineStmt.all(ctx.workspaceId, r.postedEntryId) as { id: string; account_id: string; debit_minor: number; credit_minor: number; type: string }[];
      cache.set(r.postedEntryId, lines);
    }
    const line = lines[r.lineIndex];
    if (
      line === undefined ||
      line.account_id !== r.accountId ||
      line.debit_minor !== r.debitMinor ||
      line.credit_minor !== r.creditMinor ||
      !PROJECT_LINE_ACCOUNT_TYPES.has(line.type)
    ) {
      unmatched += 1;
      continue;
    }
    byLine.set(line.id, r.projectId);
    entries.add(r.postedEntryId);
  }
  return { byLine, unmatched, entries };
}

interface Candidates {
  projects: Set<string | null>;
  sources: Set<ProjectLinkSource>;
}

/**
 * The dry run, and the plan `project_line_link` inserts: per source the P&L lines it names, linked when every part
 * that matches a line names the same one project, listed for a person otherwise. Reads only.
 */
export function planProjectLinks(ctx: WorkspaceContext): ProjectLinkPlan {
  const candidates = new Map<string, Candidates>();
  const lineInfo = new Map<string, PnlLine>();
  const counts = new Map<ProjectLinkSource, ProjectLinkSourceCount>(
    PROJECT_LINK_SOURCES.map((s) => [s, { source: s, lines: 0, listed: 0, unmatched: 0 }]),
  );
  let alreadyCarried = 0;
  const carriedSeen = new Set<string>();

  const name = (line: PnlLine, source: ProjectLinkSource, project: string | null): void => {
    lineInfo.set(line.id, line);
    if (line.carried !== null) {
      if (!carriedSeen.has(line.id)) {
        carriedSeen.add(line.id);
        alreadyCarried += 1;
      }
      return;
    }
    const c = candidates.get(line.id) ?? { projects: new Set<string | null>(), sources: new Set<ProjectLinkSource>() };
    c.projects.add(project);
    c.sources.add(source);
    candidates.set(line.id, c);
  };

  // The part sources: a part names every P&L line of its entry on its account (and cost centre).
  const partSources: [ProjectLinkSource, Part[]][] = [
    ['vendor_bill', billParts(ctx)],
    ['expense_line', claimParts(ctx)],
    ['time_entry', timeParts(ctx)],
  ];
  const wage = wageLinks(ctx);
  const entryIds = new Set<string>([...wage.entries]);
  for (const [, parts] of partSources) for (const p of parts) entryIds.add(p.entryId);
  const pnl = pnlLinesOf(ctx, entryIds);

  for (const [source, parts] of partSources) {
    for (const part of parts) {
      const lines = (pnl.get(part.entryId) ?? []).filter((l) => l.account === part.account && (part.anyCostCentre || l.costCentre === part.costCentre));
      if (lines.length === 0) {
        if (part.project !== null) (counts.get(source) as ProjectLinkSourceCount).unmatched += 1;
        continue;
      }
      for (const l of lines) name(l, source, part.project);
    }
  }
  (counts.get('wage_line') as ProjectLinkSourceCount).unmatched = wage.unmatched;
  const byId = new Map<string, PnlLine>();
  for (const lines of pnl.values()) for (const l of lines) byId.set(l.id, l);
  for (const [lineId, project] of wage.byLine) {
    const line = byId.get(lineId);
    if (line !== undefined) name(line, 'wage_line', project);
  }

  // Decide each line named by a side table: one project and no part without one links; anything else is listed.
  const links: ProjectLinkPlan['links'] = [];
  const listed: ProjectLinkListed[] = [];
  for (const [lineId, c] of candidates) {
    const projects = [...c.projects];
    const sources = PROJECT_LINK_SOURCES.filter((s) => c.sources.has(s));
    const named = projects.filter((p): p is string => p !== null);
    if (named.length === 0) continue; // only parts without a project: nothing to link, nothing to ask
    const line = lineInfo.get(lineId) as PnlLine;
    if (projects.length === 1) {
      const source = sources[0] as ProjectLinkSource;
      links.push({ lineId, projectId: named[0] as string, source });
      (counts.get(source) as ProjectLinkSourceCount).lines += 1;
      continue;
    }
    listed.push({ lineId, entryId: line.entryId, account: line.account, costCenter: line.costCentre, candidates: projects.sort((a, b) => String(a).localeCompare(String(b))), sources });
    for (const s of sources) (counts.get(s) as ProjectLinkSourceCount).listed += 1;
  }

  // A posted reversal of a linked line follows its target, so the two net to zero on the project.
  const planned = new Map(links.map((l) => [l.lineId, l.projectId]));
  const reversals = ctx.store.db
    .prepare(
      `SELECT r.id AS reversal_id, r.reverses_entry_id AS target_id
         FROM journal_entry r
        WHERE r.workspace_id = ? AND r.status = 'posted' AND r.reverses_entry_id IS NOT NULL`,
    )
    .all(ctx.workspaceId) as { reversal_id: string; target_id: string }[];
  if (reversals.length > 0) {
    const both = new Set<string>();
    for (const r of reversals) {
      both.add(r.reversal_id);
      both.add(r.target_id);
    }
    const lines = pnlLinesOf(ctx, both);
    for (const r of reversals) {
      const targetLines = lines.get(r.target_id) ?? [];
      const projectOf = (l: PnlLine): string | null => l.carried ?? planned.get(l.id) ?? null;
      if (!targetLines.some((l) => projectOf(l) !== null)) continue;
      for (const rl of lines.get(r.reversal_id) ?? []) {
        const mirrors = targetLines.filter(
          (t) => t.account === rl.account && t.costCentre === rl.costCentre && t.debit === rl.credit && t.credit === rl.debit,
        );
        const projects = new Set(mirrors.map(projectOf));
        if (mirrors.length === 0 || !mirrors.some((t) => projectOf(t) !== null)) continue;
        if (rl.carried !== null) {
          alreadyCarried += 1;
          continue;
        }
        if (projects.size === 1) {
          links.push({ lineId: rl.id, projectId: [...projects][0] as string, source: 'reversal' });
          (counts.get('reversal') as ProjectLinkSourceCount).lines += 1;
        } else {
          listed.push({
            lineId: rl.id,
            entryId: rl.entryId,
            account: rl.account,
            costCenter: rl.costCentre,
            candidates: [...projects].sort((a, b) => String(a).localeCompare(String(b))),
            sources: ['reversal'],
          });
          (counts.get('reversal') as ProjectLinkSourceCount).listed += 1;
        }
      }
    }
  }

  (counts.get('po_line') as ProjectLinkSourceCount).note = 'a purchase order line books no journal line; the bill made from it carries the project (vendor_bill)';
  return { links, sources: PROJECT_LINK_SOURCES.map((s) => counts.get(s) as ProjectLinkSourceCount), listed, alreadyCarried };
}

export type ProjectLinkPreviewOk = {
  readonly dryRun: true;
  readonly linkCount: number;
  readonly sources: readonly ProjectLinkSourceCount[];
  readonly listed: readonly ProjectLinkListed[];
  readonly alreadyCarried: number;
};

/** `project_line_link_preview`: the dry run. Writes nothing. */
export function previewProjectLinks(ctx: WorkspaceContext): Result<ProjectLinkPreviewOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const plan = planProjectLinks(ctx);
  return ok<ProjectLinkPreviewOk>({ dryRun: true, linkCount: plan.links.length, sources: plan.sources, listed: plan.listed, alreadyCarried: plan.alreadyCarried });
}

export type ProjectLinkRunOk = {
  readonly dryRun: false;
  readonly inserted: number;
  readonly sources: readonly ProjectLinkSourceCount[];
  readonly listed: readonly ProjectLinkListed[];
  readonly alreadyCarried: number;
};

/**
 * `project_line_link`: insert the link rows the dry run names, in one transaction, under the idempotency key (a replay
 * answers the first result). Insert only: a line already carrying a project is skipped, so a second run over the same
 * books inserts 0. No journal line is touched.
 */
export function runProjectLinks(ctx: WorkspaceContext, input: { idempotencyKey: string }): Result<ProjectLinkRunOk> {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_line_link', () => {
    const plan = planProjectLinks(ctx);
    const at = ctx.clock.now();
    const insert = ctx.store.db.prepare(
      'INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)',
    );
    // KR1-C3: one audit row per link, keyed by the line it links (the link row beside it names the project, the
    // source, the time and the actor), so "who linked line X" is answered by the line's own audit row.
    for (const link of plan.links) {
      insert.run(ctx.workspaceId, link.lineId, link.projectId, link.source, at, ctx.actor);
      ctx.audit.record({ entityKind: 'journal_line_project', entityId: link.lineId, action: 'create', actor: ctx.actor, at });
    }
    return ok<ProjectLinkRunOk>({ dryRun: false, inserted: plan.links.length, sources: plan.sources, listed: plan.listed, alreadyCarried: plan.alreadyCarried });
  });
}
