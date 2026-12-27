/**
 * US-A12.29: A SERIE THAT SENDS ITS OWN INVOICE (owner, 26.12.2026: a setting per Serie, off by default).
 *
 * THE RULE: TILL sends by itself only an invoice that equals the last one a person sent from this Serie, apart from its number, its
 * dates and its period (`sameAsLast.ts`). Every other invoice is issued, waits as a task, and a person sends it; that one is then the
 * measure. So a changed address, text, price or term never leaves unseen, whoever changed it and by whatever verb.
 *
 * A person switches it on, with the right to send; at every run that person is judged again, because a right may be gone by then. The
 * mail leaves in that person's name, through `send_invoice`, and only from the scheduler's own run.
 *
 * `recurring_send` is append-only: `due` is written in the transaction that settles the period, `sent` or `failed` after the
 * mail. Nothing is mailed a second time by itself: whatever does not end as `sent` is a task for a person (`unsentInvoices`), a
 * run that broke off between the two rows included, because then nobody can say whether the mail left.
 */
import type { WorkspaceContext } from '../context.js';
import type { ActionInvoker } from '../automation/fire.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { isPerson } from '../access/contentAuthor.js';
import { heldCapabilityFor, isGovernedSeat, isProvisioned } from '../access/capability.js';
import { SEND_ONLY_IF, type SendJudge } from '../sales/invoice.js';
import { differsFromLast, type SendBasis, type SendDifference } from './sameAsLast.js';

/** The columns of a Serie this file reads and writes. */
export interface SendsItself {
  id: string;
  auto_issue: number;
  auto_send?: number | null;
  /** Who switched it on: the mail leaves in their name. */
  auto_send_by?: string | null;
}

/** The switch as it is stored: on names who switched it on. */
export type SendSwitch = { on: true; by: string } | { on: false };

/** Why an invoice of a Serie that sends by itself waits for a person. Stored with it for good: nothing held leaves later by itself. */
export type SendHeld = 'nobody_allowed' | 'one_off' | 'catch_up' | 'broke_off' | 'run_by_hand' | SendDifference;

/** Asked about a named person, so a role somebody is looking through changes nothing about it. A book without members has one: its owner. */
const maySend = (ctx: WorkspaceContext, actor: string | null | undefined): actor is string =>
  typeof actor === 'string' && isPerson(ctx, actor) && (isProvisioned(ctx.store, ctx.workspaceId) ? heldCapabilityFor(ctx.store, ctx.workspaceId, actor, 'send') : actor === 'studio');

const sends = (s: SendsItself): boolean => s.auto_send === 1 && s.auto_issue === 1;

/** What a client is told about the switch: on, and whether nobody who may send stands behind it any more. */
export function sendAnswer(ctx: WorkspaceContext, s: SendsItself & { status: string }): { autoSend: boolean; sendHeldFor?: 'nobody_allowed' } {
  return { autoSend: sends(s), ...(sends(s) && s.status !== 'ended' && !maySend(ctx, s.auto_send_by) ? { sendHeldFor: 'nobody_allowed' as const } : {}) };
}

/**
 * The switch a call asks for. `issues`: whether the Serie issues by itself once the call is stored; without it there is nothing to
 * send, so `true` is refused and a Serie that stops issuing stops sending. Switched on by a person's own act, or by a proposal a
 * person approved; an agent, a rule or a plugin under any dial is refused. A form that sends the switch as it stands changes nothing,
 * unless the person behind it lost the right and the one who saves has it.
 */
export function judgeSend(
  ctx: WorkspaceContext,
  asked: unknown,
  issues: boolean,
  now: Pick<SendsItself, 'auto_send' | 'auto_send_by'> | null,
): { ok: true; write?: SendSwitch } | { ok: false; result: Result } {
  if (asked !== undefined && typeof asked !== 'boolean') return { ok: false, result: err('invalid_input', { field: 'autoSend' }) };
  const wasOn = now?.auto_send === 1;
  if (asked === true && !issues) return { ok: false, result: err('invalid_input', { field: 'autoSend', reason: 'needs_auto_issue' }) };
  if (asked === false || !issues) return wasOn ? { ok: true, write: { on: false } } : { ok: true };
  if (asked === undefined) return { ok: true };
  if (wasOn && maySend(ctx, now?.auto_send_by)) return { ok: true };
  const byPerson = !isGovernedSeat(ctx.store, ctx.actor) && (ctx.origin.kind === 'release' || !['rule', 'plugin', 'scheduled'].includes(ctx.origin.kind));
  if (byPerson && maySend(ctx, ctx.actor) && ctx.capabilities.assert('send').ok) return { ok: true, write: { on: true, by: ctx.actor } };
  if (wasOn) return { ok: true };
  return byPerson
    ? { ok: false, result: err('permission_denied', { capability: 'send', field: 'autoSend' }) }
    : { ok: false, result: err('human_only', { field: 'autoSend', reason: 'only a person lets a Serie send its invoices by itself' }) };
}

/** Whoever lets a paused Serie run again, or lifts its end, lets it mail on: without the right to send, its mails wait until somebody with it switches them on. */
export function runsAgain(ctx: WorkspaceContext, s: SendsItself): void {
  if (!sends(s) || maySend(ctx, ctx.actor)) return;
  ctx.store.db.prepare('UPDATE recurring_schedule SET auto_send_by = NULL WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, s.id);
}

export function writeSend(ctx: WorkspaceContext, scheduleId: string, write: SendSwitch | undefined): void {
  if (write === undefined) return;
  ctx.store.db
    .prepare('UPDATE recurring_schedule SET auto_send = ?, auto_send_by = ? WHERE workspace_id = ? AND id = ?')
    .run(write.on ? 1 : 0, write.on ? write.by : null, ctx.workspaceId, scheduleId);
  ctx.audit.record({
    entityKind: 'recurring_schedule',
    entityId: scheduleId,
    action: write.on ? 'recurring_send_switched_on' : 'recurring_send_switched_off',
    actor: ctx.actor,
    at: ctx.clock.now(),
  });
}

type SendOutcome = 'due' | 'sent' | 'failed';

function recordSend(ctx: WorkspaceContext, scheduleId: string, period: string, documentId: string, outcome: SendOutcome, error: string | null = null): void {
  ctx.store.db
    .prepare('INSERT INTO recurring_send (id, workspace_id, schedule_id, period_key, document_id, outcome, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('rsend'), ctx.workspaceId, scheduleId, period, documentId, outcome, error, ctx.clock.now());
}

/** In the transaction that settles the period: this invoice is to be mailed, if the Serie still says so and no person was faster. */
export function planSend(ctx: WorkspaceContext, scheduleId: string, period: string, documentId: string): boolean {
  const on = ctx.store.db
    .prepare("SELECT 1 FROM recurring_schedule s JOIN document d ON d.workspace_id = s.workspace_id AND d.id = ? AND d.status = 'issued' WHERE s.workspace_id = ? AND s.id = ? AND s.auto_send = 1")
    .get(documentId, ctx.workspaceId, scheduleId);
  if (on === undefined) return false;
  recordSend(ctx, scheduleId, period, documentId, 'due');
  return true;
}

/** What the run knows about the invoice it settled. */
export interface SettledForSend {
  period: string;
  documentId: string;
  basis: SendBasis;
  /** Set where the invoice waits whatever it says: one-off lines, a run by hand, one of several, an issue whose settle was lost. */
  held: SendHeld | null;
}

/** Mails the invoice `planSend` named and writes down what became of it. Never throws: the invoice stands whatever the mail does. */
export function sendPlanned(ctx: WorkspaceContext, invoke: ActionInvoker, s: SendsItself, settled: SettledForSend): { sent: true } | { sent: false; error: string } {
  let error: string | null;
  try {
    error = settled.held ?? (maySend(ctx, s.auto_send_by) ? mailed(ctx, invoke, s, s.auto_send_by, settled) : 'nobody_allowed');
  } catch {
    error = 'send_outcome_unknown';
  }
  recordSend(ctx, s.id, settled.period, settled.documentId, error === null ? 'sent' : 'failed', error);
  return error === null ? { sent: true } : { sent: false, error };
}

function mailed(ctx: WorkspaceContext, invoke: ActionInvoker, s: SendsItself, by: string, { period, documentId, basis }: SettledForSend): string | null {
  const res = invoke(
    'send_invoice',
    {
      workspaceId: ctx.workspaceId,
      invoiceId: documentId,
      // The person's word is the switch, so the run does not ask again.
      confirmed: true,
      idempotencyKey: `recurring_send:${s.id}:${period}`,
      [SEND_ONLY_IF]: (mail: Parameters<SendJudge>[0]) => (stillOn(ctx, s.id, by) ? differsFromLast(ctx, s.id, documentId, basis, mail) : 'nobody_allowed'),
    },
    by,
  );
  if (res.ok) return null;
  const { transmitted, reason } = res as { transmitted?: unknown; reason?: unknown };
  if (res.error === 'send_waits_for_person') return String(reason);
  // `unexpected_error` is what the registry makes of a transport that threw: nobody can say whether the mail left.
  return res.error === 'unexpected_error' || transmitted === true || transmitted === null ? 'send_outcome_unknown' : res.error;
}

/** Asked in the transaction that claims the mail: somebody may have switched it off since the run read the Serie. */
function stillOn(ctx: WorkspaceContext, scheduleId: string, by: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM recurring_schedule WHERE workspace_id = ? AND id = ? AND auto_send = 1 AND auto_send_by = ?').get(ctx.workspaceId, scheduleId, by) !== undefined && maySend(ctx, by);
}

export interface UnsentInvoice {
  scheduleId: string;
  serie: string;
  documentId: string;
  number: string | null;
  error: string;
  at: string;
}

/** The invoices a Serie was to mail and did not, while they still wait: sent or cancelled by a person, they leave. */
export function unsentInvoices(ctx: WorkspaceContext): UnsentInvoice[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT x.schedule_id AS scheduleId, COALESCE(s.name, c.name, s.id) AS serie, d.id AS documentId, d.number AS number, x.outcome AS outcome, x.error AS error, x.at AS at
         FROM recurring_send x
         JOIN recurring_schedule s ON s.workspace_id = x.workspace_id AND s.id = x.schedule_id
         JOIN document d ON d.workspace_id = x.workspace_id AND d.id = x.document_id AND d.status = 'issued'
         LEFT JOIN contact c ON c.workspace_id = s.workspace_id AND c.id = s.contact_id
        WHERE x.workspace_id = ? AND x.outcome <> 'sent'
          AND x.rowid = (SELECT MAX(y.rowid) FROM recurring_send y WHERE y.workspace_id = x.workspace_id AND y.document_id = x.document_id)
        ORDER BY x.at, x.rowid`,
    )
    .all(ctx.workspaceId) as (Omit<UnsentInvoice, 'error'> & { outcome: SendOutcome; error: string | null })[];
  return rows.map(({ outcome, error, ...r }) => ({ ...r, error: outcome === 'due' ? 'send_outcome_unknown' : (error ?? 'send_outcome_unknown') }));
}

/** What became of the mail of each invoice of one Serie, by document. */
export function sendsOf(ctx: WorkspaceContext, scheduleId: string): Map<string, { outcome: SendOutcome; error: string | null }> {
  const rows = ctx.store.db
    .prepare('SELECT document_id AS documentId, outcome, error FROM recurring_send WHERE workspace_id = ? AND schedule_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, scheduleId) as { documentId: string | null; outcome: SendOutcome; error: string | null }[];
  return new Map(rows.flatMap((r) => (r.documentId === null ? [] : [[r.documentId, { outcome: r.outcome, error: r.error }] as const])));
}

/** The active Serien whose sending is on and behind whom nobody stands who may send. */
export function heldSerien(ctx: WorkspaceContext): { id: string; serie: string; since: string }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id AS id, COALESCE(s.name, c.name, s.id) AS serie, s.updated_at AS since, s.auto_send_by AS standsBehind
         FROM recurring_schedule s LEFT JOIN contact c ON c.workspace_id = s.workspace_id AND c.id = s.contact_id
        WHERE s.workspace_id = ? AND s.status = 'active' AND s.auto_send = 1 AND s.auto_issue = 1 ORDER BY s.created_at, s.rowid`,
    )
    .all(ctx.workspaceId) as { id: string; serie: string; since: string; standsBehind: string | null }[];
  return rows.filter((r) => !maySend(ctx, r.standsBehind)).map(({ standsBehind: _by, ...r }) => r);
}
