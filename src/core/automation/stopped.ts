/**
 * G01 US-G01.7: A RULE THAT STOPS SAYS SO.
 *
 * A rule whose action is refused writes a failed run and tries again at its next occasion. Nobody was told: the rule
 * looked switched on, and the reason stood in a log nobody opens. This file reads that log and answers one question,
 * «does this rule still do its work?», for the rule list and for Pendenzen.
 *
 * STOPPED means: the rule is on, and the last time it acted it failed, or its run hangs (`running` for longer than any
 * action takes, which is what a crash in the middle leaves). It ends by itself with the next run that succeeds, or when
 * the rule is changed or switched off; there is nothing to tick off. A false condition, a loop that was stopped or work
 * another rule had done already is no failure and neither starts nor ends it.
 *
 * Nothing is stored here (Pattern P5): the run row holds the code (`error_code`) and, for personnel data, the right that
 * was missing (`refusedRightOf`). `automation.failure_notice` keeps the message out of Pendenzen; the list says it always.
 */
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

export const FAILURE_NOTICE_SETTING = 'automation.failure_notice';
/** An action is one synchronous call; a run that is still under way after this long belongs to a process that died. */
const HANGS_AFTER_MS = 15 * 60_000;
/** Hoisted, so the audit-vocabulary scraper does not read this provider as an audit emitter. */
const RULE_ENTITY_KIND = 'automation_rule';

export interface RuleStop {
  /** The first failure since the rule last worked. */
  readonly since: string;
  /** How many runs failed since then. */
  readonly times: number;
  /** The last run's own code, as the refused verb gave it; `run_hangs` for one that never came back. */
  readonly error: string;
  readonly runId: string;
}

interface StopRow {
  id: string;
  name: string;
  run_id: string;
  status: string;
  error_code: string | null;
  since: string;
  times: number;
}

/**
 * The rules that stopped, the longest first. `ruleId` asks for one of them. Two steps, so the cost is one look at the
 * last run of a rule, and one walk over the log of a rule that failed: a rule on an import can fail ten thousand times.
 */
function stoppedRows(ctx: WorkspaceContext, ruleId: string | null): StopRow[] {
  const { db } = ctx.store;
  const hung = new Date(Date.parse(ctx.clock.now()) - HANGS_AFTER_MS).toISOString();
  const failing = db
    .prepare(
      `SELECT r.id, r.name, l.id AS run_id, l.status, l.error_code
         FROM automation_rule r
         JOIN automation_run l ON l.rowid = (SELECT x.rowid FROM automation_run x
                WHERE x.workspace_id = r.workspace_id AND x.rule_id = r.id AND x.status IN ('ok', 'failed', 'running')
                ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1)
        WHERE r.workspace_id = @ws AND r.enabled = 1 AND r.archived = 0 AND (@rule IS NULL OR r.id = @rule)
          AND (l.status = 'failed' OR (l.status = 'running' AND l.started_at <= @hung)) AND l.started_at >= r.updated_at`,
    )
    .all({ ws: ctx.workspaceId, rule: ruleId, hung }) as Omit<StopRow, 'since' | 'times'>[];
  const lastOk = db.prepare("SELECT started_at, rowid AS row FROM automation_run WHERE workspace_id = ? AND rule_id = ? AND status = 'ok' ORDER BY started_at DESC, rowid DESC LIMIT 1");
  const sinceThen = db.prepare(
    "SELECT MIN(started_at) AS since, COUNT(*) AS times FROM automation_run WHERE workspace_id = ? AND rule_id = ? AND status IN ('failed', 'running') AND (started_at > ? OR (started_at = ? AND rowid > ?))",
  );
  return failing
    .map((rule) => {
      const ok = lastOk.get(ctx.workspaceId, rule.id) as { started_at: string; row: number } | undefined;
      return { ...rule, ...(sinceThen.get(ctx.workspaceId, rule.id, ok?.started_at ?? '', ok?.started_at ?? '', ok?.row ?? 0) as { since: string; times: number }) };
    })
    .sort((a, b) => (a.since === b.since ? (a.id < b.id ? -1 : 1) : a.since < b.since ? -1 : 1));
}

const codeOf = (row: StopRow): string => (row.status === 'running' ? 'run_hangs' : row.error_code ?? 'unexpected_error');

/** Whether this rule stopped, for the rule's own answer. */
export function stopOf(ctx: WorkspaceContext, ruleId: string): RuleStop | null {
  const [row] = stoppedRows(ctx, ruleId);
  return row === undefined ? null : { since: row.since, times: row.times, error: codeOf(row), runId: row.run_id };
}

const items = (ctx: WorkspaceContext): StopRow[] => (getSetting<boolean>(ctx, FAILURE_NOTICE_SETTING) === false ? [] : stoppedRows(ctx, null));

export const ruleStoppedProvider: QueueProvider = {
  queueId: 'automation_stopped',
  labelKey: 'attention.queue.automationStopped',
  area: 'system',
  kind: 'do',
  readCapability: 'read_automations',
  rank: 33,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/automations',
  count: (ctx) => items(ctx).length,
  list: (ctx, { limit }) =>
    items(ctx)
      .slice(0, limit)
      .map(
        (row): AttentionItem => ({
          queueId: 'automation_stopped',
          entityKind: RULE_ENTITY_KIND,
          entityId: row.id,
          titleKey: 'attention.item.automationStopped.title',
          titleParams: { rule: row.name, count: row.times },
          since: row.since,
          urgency: 'open',
          deepLink: { route: '/automations', params: {} },
          reasonCode: codeOf(row),
        }),
      ),
};
