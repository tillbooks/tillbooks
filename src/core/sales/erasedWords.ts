/**
 * A10 US-A10.33 and US-A10.34: WHERE THE WORDS OF A SAVED SET AND OF A CORRECTION ARE STORED, AND HOW THEY GO.
 *
 * The words live in their own tables (`line_set`, `line_set_row`, `document_issued_change`). Everything else is kept free of
 * them where it is written, so that an erasure has nothing to search for:
 *
 *   the answer under a key    `line_set_save` and `issued_document_edit` remember the record and what changed, and build the
 *                             answer by reading it. Every other write answers a document as issued (`getDocument`).
 *   the agent's record        a call of these verbs, wrapped or not, keeps how long a text was (`tracePrivacy.ts`).
 *
 * Two copies cannot be avoided: a proposal must hold the words until somebody decides, and the log of an automation run says
 * what was sent. Both are found by their SUBJECT, the record named at the top of the input or of the answer, never by a
 * mention further down and never by a text. They are emptied to the ids they name when the customer is erased, and when a set
 * leaves its customer (deleted, or given to somebody else), because afterwards nothing says whose it was.
 *
 * §H-TENANT on every query. Runs inside the caller's transaction.
 */
import type { WorkspaceContext } from '../context.js';
import { WORDED_VERBS } from '../agent/tracePrivacy.js';

const NAMES = ['workspaceId', 'documentId', 'lineSetId', 'contactId'] as const;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const read = (json: string | null): Json => {
  if (json === null) return {};
  try {
    const v = JSON.parse(json) as unknown;
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
};

/** The records an input or an answer is about. */
function subjectsOf(o: Json): string[] {
  const doc = isObject(o.document) ? o.document : {};
  const set = isObject(o.lineSet) ? o.lineSet : {};
  return [o.documentId, o.lineSetId, o.contactId, doc.id, set.id, set.contactId].filter((v): v is string => typeof v === 'string');
}
const idsAlone = (o: Json): string => JSON.stringify(Object.fromEntries(NAMES.flatMap((k) => (typeof o[k] === 'string' ? [[k, o[k]]] : []))));

/** Empties the proposals and the automation runs of the worded verbs that are about one of `ids`. Answers how many. */
export function emptyStoredWords(ctx: WorkspaceContext, ids: ReadonlySet<string>): number {
  if (ids.size === 0) return 0;
  const { db } = ctx.store;
  const verbs = [...WORDED_VERBS];
  const marks = verbs.map(() => '?').join(', ');
  const about = (...of: Json[]): boolean => of.some((o) => subjectsOf(o).some((id) => ids.has(id)));
  let emptied = 0;

  const actions = db.prepare(`SELECT id, payload_json AS payload, result_json AS result, history_json AS history FROM agent_action WHERE workspace_id = ? AND action_tool IN (${marks})`).all(ctx.workspaceId, ...verbs) as {
    id: string;
    payload: string;
    result: string | null;
    history: string | null;
  }[];
  const setAction = db.prepare('UPDATE agent_action SET payload_json = ?, result_json = ?, reject_reason = NULL, history_json = ? WHERE workspace_id = ? AND id = ?');
  for (const row of actions) {
    const payload = read(row.payload);
    const result = read(row.result);
    if (!about(payload, result)) continue;
    // What happened to the proposal stays, the sentences said about it go with it. One that still waits says nothing to
    // write any more, so approving it is refused.
    const history = row.history === null ? null : JSON.stringify((JSON.parse(row.history) as Json[]).map(({ quote: _quote, reason: _reason, ...what }) => what));
    const answer = row.result === null ? null : JSON.stringify({ ok: result.ok === true, ...(JSON.parse(idsAlone({ ...result, documentId: result.documentId ?? (result.document as Json | undefined)?.id })) as Json), erased: true });
    setAction.run(idsAlone(payload), answer, history, ctx.workspaceId, row.id);
    emptied += 1;
  }

  const runs = db.prepare(`SELECT id, event_ref AS ref, action_input AS input FROM automation_run WHERE workspace_id = ? AND action_tool IN (${marks})`).all(ctx.workspaceId, ...verbs) as { id: string; ref: string; input: string }[];
  const setRun = db.prepare('UPDATE automation_run SET action_input = ? WHERE workspace_id = ? AND id = ?');
  for (const row of runs) {
    const input = read(row.input);
    // `event_ref` is `<event>:<record>[:<caller key>]`: the record the rule fired on is a subject, too.
    if (!about(input) && !ids.has(row.ref.split(':')[1] ?? '')) continue;
    setRun.run(idsAlone(input), ctx.workspaceId, row.id);
    emptied += 1;
  }
  return emptied;
}
