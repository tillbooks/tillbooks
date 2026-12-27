/**
 * D344 part 2: the calls that carry typed words about a customer beside an invoice («liegt im Spital»), and the one rule
 * that keeps those words with the right person: THEY STAND ONLY BESIDE AN ISSUED INVOICE.
 *
 * A draft can go from one customer to another and can be deleted, so a word typed beside it belongs to whoever held it at
 * that moment, and after an erasure nobody can tell any more who that was. An issued invoice keeps its customer. So a call of
 * these acts on anything else is refused before it becomes a proposal, and its row in the agent's record keeps no word of
 * it: no erasure has to find out later whose they were.
 *
 * A leaf: SQL and one setting only, so the agent's record (`../agent/trace.ts`) can ask it too. §H-TENANT on every query.
 */

import { containsText } from '../search/contains.js';
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import type { Result } from '../result.js';

/** The acts whose `reason` and `note` are typed words about a customer. */
export const CASE_ACTS: ReadonlySet<string> = new Set([
  'extend_invoice_due_date', 'list_invoice_due_extensions', 'record_held_back', 'settle_held_back', 'list_held_back',
  'dunning_run_edit', 'dunning_run_exclude', 'mark_dunning_letter_posted',
]);
/** Always somebody's words, whatever act they stand in. */
export const CASE_WORDS: ReadonlySet<string> = new Set(['letterText', 'letter_text', 'settleNote', 'settle_note', 'overrideReason', 'override_reason']);

/** The parts of an answer whose `reason` is typed whatever act gave it (the view of a reminder run), and those where it is a code. */
export const CASE_TYPED_PARTS: ReadonlySet<string> = new Set(['edits', 'netCreditsOverride']);
export const CASE_CODED_PARTS: ReadonlySet<string> = new Set(['changedItems', 'heldForMoreTime', 'notReminded', 'outcomes']);

export interface InvoiceRow {
  id: string;
  type: string;
  status: string;
  number: string | null;
  due_date: string | null;
}

/** §H-TENANT: an issued invoice of this workspace, or the refusal that names why it is none. */
export function issuedInvoice(ctx: WorkspaceContext, documentId: string): InvoiceRow | Result {
  const row = ctx.store.db
    .prepare('SELECT id, type, status, number, due_date FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as InvoiceRow | undefined;
  if (row === undefined) return err('not_found', { documentId });
  if (row.type !== 'invoice') return err('not_an_invoice', { documentId, type: row.type });
  if (row.status === 'draft') return err('not_issued', { documentId });
  return row;
}

export const HELD_BACK_REASONS_SETTING = 'open_items.held_back_reasons';
/** The reason codes the company offers. */
export function heldBackReasons(ctx: WorkspaceContext): string[] {
  return [...new Set(String(getSetting<string>(ctx, HELD_BACK_REASONS_SETTING) ?? '').split(',').map((s) => s.trim()).filter((s) => s !== ''))];
}
/** Words where one of the company's reason codes belongs («liegt im Spital»). One the company offers, or offered when it was used, is a code. */
const isProse = (ctx: WorkspaceContext, reasonCode: unknown): boolean =>
  typeof reasonCode === 'string' && /\S\s+\S/u.test(reasonCode) && !heldBackReasons(ctx).includes(reasonCode.trim()) &&
  ctx.store.db.prepare('SELECT 1 FROM invoice_held_back WHERE workspace_id = ? AND reason_code = ? LIMIT 1').get(ctx.workspaceId, reasonCode.trim()) === undefined;

/** Why a call of these acts names nothing its words could stand beside, or undefined. Asked before it becomes a proposal. */
export function caseCallRefusal(ctx: WorkspaceContext, input: unknown): Result | undefined {
  const { documentId, heldBackId, debtorId, reasonCode } = (input ?? {}) as Record<string, unknown>;
  // Named in another field or shape, it would be read by nobody and its words would stand beside no known customer.
  if (![documentId, heldBackId, debtorId].some((id) => typeof id === 'string' && id.trim() !== '')) return err('invalid_input', { field: 'documentId' });
  if (typeof documentId === 'string') {
    const invoice = issuedInvoice(ctx, documentId);
    if ('ok' in invoice) return invoice;
  }
  if (typeof heldBackId === 'string') {
    const known = ctx.store.db.prepare('SELECT 1 FROM invoice_held_back WHERE workspace_id = ? AND held_back_id = ? LIMIT 1').get(ctx.workspaceId, heldBackId);
    if (known === undefined) return err('not_found', { heldBackId });
  }
  // A name or a number where the id belongs: nothing would find the words again after an erasure.
  if (typeof debtorId === 'string' && ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, debtorId) === undefined) return err('not_found', { debtorId });
  if (isProse(ctx, reasonCode)) return err('unknown_reason', { field: 'reasonCode', allowed: heldBackReasons(ctx) });
  return undefined;
}

const isWord = (key: string): boolean => key === 'reason' || key === 'reasonCode' || key === 'note' || key === 'agentReason' || CASE_WORDS.has(key);
/** Does the call name, in the field made for it, what its words may stand beside: an issued invoice, a record on one, or a customer? */
const namesItsPlace = (ctx: WorkspaceContext, o: Record<string, unknown>): boolean => caseCallRefusal(ctx, o) === undefined;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function scrubbed(ctx: WorkspaceContext, value: unknown, act: boolean, taken: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => scrubbed(ctx, v, act, taken));
  if (value === null || typeof value !== 'object') return value;
  const o = value as Record<string, unknown>;
  // `call_tool` and `explain_permission` carry the act by its name beside its input.
  const here = act || [o['name'], o['verb']].some((v) => typeof v === 'string' && CASE_ACTS.has(v));
  // The object that carries the act by its name holds the input one level further down; its own words count with that input.
  const stray = here && !namesItsPlace(ctx, o) && !Object.values(o).some((v) => isRecord(v) && namesItsPlace(ctx, v));
  return Object.fromEntries(
    Object.entries(o).map(([key, v]) => {
      if (!stray || !isWord(key) || v === '' || v === null) return [key, scrubbed(ctx, v, here, taken)];
      if (typeof v === 'string' && v.trim().length >= 3) taken.add(v.trim());
      return [key, { omitted: true }];
    }),
  );
}

/** Any other text of the call that repeats a word just taken out: the caller's own key, the agent's reason. */
function withoutRepeats(value: unknown, taken: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return [...taken].some((w) => containsText(value, w) || containsText(value, JSON.stringify(w).slice(1, -1))) ? { omitted: true } : value;
  if (Array.isArray(value)) return value.map((v) => withoutRepeats(v, taken));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, withoutRepeats(v, taken)]));
}

/** The arguments of a recorded call, without the words of one that named no issued invoice. Anything else comes back as it is. */
export function withoutStrayCaseWords(ctx: WorkspaceContext, verb: string, argsJson: string): string {
  if (!CASE_ACTS.has(verb) && ![...CASE_ACTS].some((a) => containsText(argsJson, a))) return argsJson;
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return argsJson;
  }
  const taken = new Set<string>();
  const kept = scrubbed(ctx, args, CASE_ACTS.has(verb), taken);
  return JSON.stringify(taken.size === 0 ? kept : withoutRepeats(kept, taken));
}
