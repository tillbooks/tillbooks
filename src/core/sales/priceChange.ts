/**
 * D346 (A11 US-A11.34): WHY A PRICE WAS CHANGED AFTER IT WAS FILLED IN. A price that no longer is the one a line of an
 * invoice began with is named or asked about at the issue (`documents.price_change_reason`). The reason is given while the
 * draft is edited (`document_edit`, `priceReason`) or at the issue; either way it stands in the draft's history.
 *
 * WHERE A PRICE BEGAN: the price the article filled (`filled_price_minor`), else the first price the draft stored, read off
 * the history every writer of a draft leaves. Another article, unit or currency, and a first price on a line that had none,
 * begin that history anew.
 *
 * ONE QUESTION FOR ONE DIFFERENCE. A line billed from an order, or converted from a quote, is held against that price by its
 * own rule (`orderIssueGuard`, `documents.agreed_price_differs`) and is never asked about here. A price the price list
 * calculated is the filled one, so it is never asked about: the list moved it, nobody decided it. A discount of the line
 * (`lineDiscount.ts`) leaves the price as it was and is told by its own name, so it is not asked about either.
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { sourceAgreed } from './agreedPrice.js';
import type { RevisionChange } from './documentRevisions.js';
import { readPriceLines } from './linePrice.js';

export const PRICE_CHANGE_SETTING = 'documents.price_change_reason';
/** The longest reason, as `overrideReason` takes it (`OVERRIDE_REASON_MAX`). */
const REASON_MAX = 500;

/** A line whose price is not the one it began with, and that nobody has given a reason for. */
export interface PriceChange {
  lineId: string;
  position: number;
  firstPriceMinor: number;
  unitPriceMinor: number;
}

/** What makes a line's price begin anew. */
const NEW_START = ['itemId', 'unit', 'priceOpen'];

interface Track {
  /** The price it began with, once a change has told it; undefined: it has not moved since its start. */
  first?: number | undefined;
  /** The prices somebody gave a reason for. */
  explained: Set<number>;
}

/** The unexplained price changes of a draft, by position. */
export function unexplainedPriceChanges(ctx: WorkspaceContext, documentId: string): PriceChange[] {
  const tracks = new Map<string, Track>();
  const trackOf = (id: string): Track => {
    const t = tracks.get(id) ?? { explained: new Set<number>() };
    tracks.set(id, t);
    return t;
  };
  const lines = readPriceLines(ctx, documentId);
  const revisions = ctx.store.db
    .prepare('SELECT changes_json FROM document_revision WHERE workspace_id = ? AND document_id = ? ORDER BY seq')
    .all(ctx.workspaceId, documentId) as { changes_json: string }[];
  for (const { changes_json } of revisions) {
    const changes = JSON.parse(changes_json) as RevisionChange[];
    const currency = changes.some((c) => c.what === 'field' && c.field === 'currency');
    const anew = new Set(changes.flatMap((c) => (c.what === 'line_changed' && NEW_START.includes(c.field) ? [c.lineId] : [])));
    for (const id of currency ? lines.map((l) => l.id) : anew) trackOf(id).first = undefined;
    for (const c of changes) {
      if (c.what === 'line_added' && c.reason !== undefined) trackOf(c.lineId).explained.add(c.line.unitPriceMinor as number);
      if (c.what !== 'line_changed' || c.field !== 'unitPriceMinor') continue;
      const t = trackOf(c.lineId);
      t.first ??= (currency || anew.has(c.lineId) ? c.after : c.before) as number;
      if (c.reason !== undefined) t.explained.add(c.after as number);
    }
  }
  const billsOrder = ctx.store.db.prepare('SELECT 1 FROM so_line_invoice WHERE workspace_id = ? AND invoice_line_id = ? LIMIT 1');
  return lines.flatMap((l) => {
    if (l.price_open === 1) return [];
    const t = tracks.get(l.id);
    // Every writer keeps the filled price that of the article and the unit the line has now; a calculated price equals it.
    const first = l.filled_price_minor ?? t?.first;
    if (first == null || first === l.unit_price_minor || t?.explained.has(l.unit_price_minor) === true) return [];
    if (billsOrder.get(ctx.workspaceId, l.id) !== undefined || sourceAgreed(ctx, l.id) !== null) return [];
    return [{ lineId: l.id, position: l.position, firstPriceMinor: first, unitPriceMinor: l.unit_price_minor }];
  });
}

/** What the history says when the issue was given the reason. */
export const explainedAtIssue = (changes: readonly PriceChange[], reason: string): RevisionChange[] =>
  changes.map((c) => ({ what: 'line_changed', lineId: c.lineId, position: c.position, field: 'unitPriceMinor', before: c.firstPriceMinor, after: c.unitPriceMinor, reason }));

/** A `priceReason` that cannot be taken: while nobody asks for one, or no text. Null: fine, or none given. */
export function priceReasonRefusal(ctx: WorkspaceContext, value: unknown): Err | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > REASON_MAX) return err('invalid_input', { field: 'priceReason', maxLength: REASON_MAX });
  if (getSetting<string>(ctx, PRICE_CHANGE_SETTING) !== 'off') return null;
  return err('setting_off', { field: 'priceReason', setting: PRICE_CHANGE_SETTING, reason: 'the company does not ask why a price was changed: choose warn or reason there first' });
}

/** The changes of one edit with the reason beside every price it set. Null: it set none, so there is nothing to explain. */
export function withPriceReason(changes: readonly RevisionChange[], reason: string): RevisionChange[] | null {
  let told = false;
  const out = changes.map((c): RevisionChange => {
    if (c.what !== 'line_added' && !(c.what === 'line_changed' && c.field === 'unitPriceMinor')) return c;
    told = true;
    return { ...c, reason };
  });
  return told ? out : null;
}
