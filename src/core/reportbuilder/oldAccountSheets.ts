/**
 * Generation 43, once per book: report files from before TILL noted on a file whether it names payers.
 *
 * `reports_run` marks a file that carries the text of a settlement booking since 22.12.2026 (`report_runs.names_payers`,
 * `stored_file_blob.names_payers`, A42 §4.6). A file from before carries no mark, so an agent that may read files read
 * the names in it. A finished file does not say what it holds (a PDF is drawn, not text to search).
 *
 * So this marks EVERY kept file a report made before the marks, unless its run and its report still stand and prove a kind
 * that cannot name a payer. No run, no report, a kind nobody knows, a history with a hole: marked (coordinator,
 * 24.12.2026). The price is a harmless old file an agent cannot open; a person opens it as before. No file, no figure and
 * no booking changes.
 *
 * HOW A FILE CAME IN is what the book remembers of the upload, never its name: in every version so far a report uploads its
 * file under a key made of its own run (`<run>-file`), in the act that writes the file, and nothing in the company removes
 * that memory. A file a person or another part of TILL uploaded has another key or none, and is not touched.
 *
 * WITHOUT THAT MEMORY, in a company restored or copied from a backup (`core/data/portability.ts` leaves it out), the name a
 * file was stored under CLOSES it when it has the shape a report gives, `<report>-<run>.csv|pdf` (coordinator, 24.12.2026).
 * A restore writes the new id of a report or run into that name, and the shape counts there too.
 * A name never opens a file and never proves one harmless. A person's own download, uploaded again, is closed with it.
 * NOT FOUND: a sheet without that memory that was stored under another name, as in a masked copy that keeps its files
 * (`core/landscape/maskShape.ts` names each `datei-…`). Nothing in the book says what it is.
 *
 * BEFORE THE MARKS: the link from the file to its run is remembered the same way (`<run>-link`). It was refused, and so not
 * remembered, until the version after the marks (`retainedRunRepair.ts`). A file whose link is remembered was judged when
 * it was drawn, and keeps that answer.
 */

import type { Database } from 'better-sqlite3';

/**
 * The kinds there were when the marks came, as they stood then: the lists, and the statements without the account sheet
 * (`general_ledger`), the one report that prints the texts of bookings. Written out and not read from the catalogue: this
 * looks at the past, a kind added later proves nothing about it, and the store may not load the reports to open a book.
 */
const LISTS: ReadonlySet<string> = new Set(['contacts', 'items', 'ar_open_items', 'vendor_bills', 'draft_runs', 'recurring_schedules', 'retainers', 'sales_orders']);
const STATEMENTS: ReadonlySet<string> = new Set(['balance_sheet', 'income_statement', 'trial_balance']);

/** The stored name of a report's file. A restore mints ids under the name of their table, so either part may have that prefix. */
function runOfReportFile(filename: string): string | undefined {
  if (!/^(?:report|saved_reports)_[^/]+$/.test(filename) || !/\.(?:csv|pdf)$/.test(filename)) return undefined;
  const name = filename.slice(0, -4);
  // The last id of a run in it, with something behind its prefix; the first sign after `report_` is the report's own.
  for (const at of [name.lastIndexOf('-reportrun_', name.length - 12), name.lastIndexOf('-report_runs_', name.length - 14)].sort((a, b) => b - a)) {
    if (at > name.indexOf('_') + (name.startsWith('saved_') ? 9 : 1)) return name.includes('.', at) ? undefined : name.slice(at + 1);
  }
  return undefined;
}

interface ReportRow {
  ws: string;
  id: string;
  source: string;
  created: string;
  updated: string;
}

/** The reports that can never have drawn a payer, by what the book says of them from their first day on. */
function harmlessReports(db: Database): Set<string> {
  const reports = db.prepare('SELECT workspace_id AS ws, id, source, created_at AS created, updated_at AS updated FROM saved_reports').all() as ReportRow[];
  const states = db.prepare('SELECT version, state, actor, created_at AS at FROM saved_report_versions WHERE workspace_id = ? AND report_id = ? ORDER BY version');
  const sourceIn = (state: string): unknown => {
    try {
      return (JSON.parse(state) as { source?: unknown } | null)?.source;
    } catch {
      return undefined;
    }
  };
  const harmless = (r: ReportRow): boolean => {
    // A list never becomes a statement, nor the other way round (`reports_update`): the row alone proves it.
    if (LISTS.has(r.source)) return true;
    if (!STATEMENTS.has(r.source)) return false;
    // One statement can become another, so every state since the report was made has to be there and be harmless.
    const kept = states.all(r.ws, r.id) as { version: number; state: string; actor: string | null; at: string }[];
    // The first one was written with the report, by whoever made it. One without an actor was filled in at a later change, from
    // the report as it stood then: whole only when nothing had changed until then.
    const whole = kept.length === 0 ? r.updated === r.created : (kept[0]?.actor != null || kept[0]?.at === r.created) && kept.every((v, i) => v.version === i + 1);
    return whole && kept.every((v) => STATEMENTS.has(sourceIn(v.state) as string));
  };
  return new Set(reports.filter(harmless).map((r) => key(r.ws, r.id)));
}

const key = (ws: string, id: string): string => JSON.stringify([ws, id]);

/** Answers how many runs and file contents it marked. */
export function markOldAccountSheets(db: Database): { runs: number; files: number } {
  const harmless = harmlessReports(db);
  // The runs whose file was judged when it was drawn: their link is remembered, and it was the report that made it.
  const judged = new Set(
    (
      db
        .prepare(
          `SELECT i.workspace_id AS ws, json_extract(i.key, '$[1]') AS link FROM idempotency i
            WHERE i.verb = 'files_link' AND json_valid(i.key) AND json_extract(i.key, '$[1]') GLOB 'reportrun_*-link'
              AND NOT EXISTS (SELECT 1 FROM idempotency_args a WHERE a.workspace_id = i.workspace_id AND a.verb = i.verb AND a.caller_key = json_extract(i.key, '$[1]'))`,
        )
        .all() as { ws: string; link: string }[]
    ).map((r) => key(r.ws, r.link.slice(0, -'-link'.length))),
  );
  const runs = db.prepare('SELECT workspace_id AS ws, id, report_id AS report, document_id AS file, names_payers AS named FROM report_runs').all() as { ws: string; id: string; report: string; file: string | null; named: number }[];
  const proven = new Set(runs.filter((r) => harmless.has(key(r.ws, r.report))).map((r) => key(r.ws, r.id)));
  const open = (ws: string, run: string): boolean => !judged.has(key(ws, run)) && !proven.has(key(ws, run));

  const markRun = db.prepare('UPDATE report_runs SET names_payers = 1 WHERE workspace_id = ? AND id = ? AND names_payers = 0');
  const markContent = db.prepare('UPDATE stored_file_blob SET names_payers = 1 WHERE workspace_id = ? AND sha256 = ? AND names_payers = 0');
  const contentOf = db.prepare('SELECT storage_ref AS content FROM stored_file WHERE workspace_id = ? AND id = ?');
  const done = { runs: 0, files: 0 };
  for (const r of runs) {
    if (r.named !== 0 || !open(r.ws, r.id)) continue;
    done.runs += markRun.run(r.ws, r.id).changes;
    const file = r.file === null ? undefined : (contentOf.get(r.ws, r.file) as { content: string } | undefined);
    if (file !== undefined) done.files += markContent.run(r.ws, file.content).changes;
  }
  // Every upload a report made, its run gone or not. A key somebody sent with an upload of their own is not a report's.
  const uploads = db
    .prepare(
      `SELECT i.workspace_id AS ws, i.key AS upload, CASE WHEN json_valid(i.result_json) THEN json_extract(i.result_json, '$.file.sha256') END AS content,
              CASE WHEN json_valid(i.result_json) THEN json_extract(i.result_json, '$.file.id') END AS file
         FROM idempotency i
        WHERE i.verb = 'files_upload' AND i.key GLOB 'reportrun_*-file'
          AND NOT EXISTS (SELECT 1 FROM idempotency_args a WHERE a.workspace_id = i.workspace_id AND a.verb = i.verb AND a.caller_key = i.key)`,
    )
    .all() as { ws: string; upload: string; content: unknown; file: unknown }[];
  for (const u of uploads) {
    if (!open(u.ws, u.upload.slice(0, -'-file'.length))) continue;
    // By its content: a copy of the file, or another filing of the same bytes, holds the same names.
    const stored = typeof u.file === 'string' ? (contentOf.get(u.ws, u.file) as { content: string } | undefined)?.content : undefined;
    for (const content of new Set([u.content, stored])) if (typeof content === 'string') done.files += markContent.run(u.ws, content).changes;
  }
  // What the book remembers nothing of, by the shape of its stored name (header). Asked of the file and of the run in its
  // name: a report's own upload that is remembered was decided above, whatever is stored under its name.
  const remembered = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT workspace_id AS ws, json_extract(result_json, '$.file.id') AS file FROM idempotency
            WHERE verb IN ('files_upload', 'files_new_version', 'files_upload_commit') AND json_valid(result_json)`,
        )
        .all() as { ws: string; file: unknown }[]
    ).flatMap((r) => (typeof r.file === 'string' ? [key(r.ws, r.file)] : [])),
  );
  const uploadOf = new Set(uploads.filter((u) => typeof u.content === 'string').map((u) => key(u.ws, u.upload.slice(0, -'-file'.length))));
  // What a run that stands and is proven, or was judged, has filed: known by the link in the run, not by the name. By its
  // content, as the same bytes filed once more hold no name either.
  const known = new Set(
    runs.flatMap((r) => {
      const file = r.file === null || open(r.ws, r.id) ? undefined : (contentOf.get(r.ws, r.file) as { content: string } | undefined);
      return file === undefined ? [] : [key(r.ws, file.content)];
    }),
  );
  const files = db.prepare("SELECT workspace_id AS ws, id, filename, storage_ref AS content FROM stored_file WHERE filename GLOB '*report*_*-report*_*.*'").all() as { ws: string; id: string; filename: string; content: string }[];
  for (const f of files) {
    const run = runOfReportFile(f.filename);
    if (run === undefined || remembered.has(key(f.ws, f.id)) || uploadOf.has(key(f.ws, run)) || known.has(key(f.ws, f.content))) continue;
    done.files += markContent.run(f.ws, f.content).changes;
  }
  return done;
}
