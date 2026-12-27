/**
 * A46 K3 (§4.0, §4.2): which draft or bill of the receiver stands for an item of its inbox. A company table of the
 * RECEIVER, written only in its own seat, and the ONE answer to that question: a bill that only looks like the item is
 * asked about, never acted on (the new cut of 25.12.2026). The draft made by the take leads to its bill by itself; a bill
 * a person names stands in `vendor_bill_id` and then counts instead of the draft. A link is never deleted, and it moves
 * only away from something that no longer stands for it: a discarded draft, a voided bill, or a draft that was closed
 * without a bill of its own (another booking took its paper; which one, `icPaperOn` reads from the books). So an item
 * never has two.
 */
import type { WorkspaceContext } from '../context.js';

export const IC_INBOX_LINK_TABLE = 'ic_inbox_link';

export const IC_INBOX_LINK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ic_inbox_link (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  outbox_id     TEXT NOT NULL,
  capture_id    TEXT,
  vendor_bill_id TEXT,
  linked_by     TEXT NOT NULL,
  at            TEXT NOT NULL,
  UNIQUE (workspace_id, outbox_id),
  UNIQUE (workspace_id, capture_id),
  UNIQUE (workspace_id, vendor_bill_id),
  CHECK (capture_id IS NOT NULL OR vendor_bill_id IS NOT NULL)
);

CREATE TRIGGER IF NOT EXISTS ic_inbox_link_moves_only
BEFORE UPDATE ON ic_inbox_link
WHEN NEW.workspace_id <> OLD.workspace_id OR NEW.outbox_id <> OLD.outbox_id
  OR NOT (
    EXISTS (SELECT 1 FROM vendor_bill b WHERE b.workspace_id = OLD.workspace_id AND b.status = 'void'
              AND b.id = COALESCE(OLD.vendor_bill_id, (SELECT c.target_id FROM captures c WHERE c.workspace_id = OLD.workspace_id AND c.id = OLD.capture_id AND c.target_kind = 'vendor_bill')))
    OR (OLD.vendor_bill_id IS NULL AND EXISTS (SELECT 1 FROM captures c WHERE c.workspace_id = OLD.workspace_id AND c.id = OLD.capture_id
              AND (c.status = 'discarded' OR (c.status = 'committed' AND COALESCE(c.target_kind, '') <> 'vendor_bill')))))
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS ic_inbox_link_no_delete
BEFORE DELETE ON ic_inbox_link
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
`;

export interface IcLink {
  readonly captureId: string | null;
  /** The bill that stands for the item: the one a person named, else the one its draft was committed into. */
  readonly billId: string | null;
  readonly billVoid: boolean;
  /** The state of the draft, when it is the draft that counts. */
  readonly draft: 'needs_review' | 'committed' | 'discarded' | null;
}

/** What stands for an item here, or undefined: it was not taken. */
export function icLinkOf(ctx: WorkspaceContext, itemId: string): IcLink | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT l.capture_id, l.vendor_bill_id AS named, c.status, CASE WHEN c.target_kind = 'vendor_bill' THEN c.target_id END AS made
         FROM ic_inbox_link l LEFT JOIN captures c ON c.workspace_id = l.workspace_id AND c.id = l.capture_id
        WHERE l.workspace_id = ? AND l.outbox_id = ?`,
    )
    .get(ctx.workspaceId, itemId) as { capture_id: string | null; named: string | null; status: IcLink['draft']; made: string | null } | undefined;
  if (row === undefined) return undefined;
  const billId = row.named ?? row.made;
  const bill = billId === null ? undefined : (ctx.store.db.prepare('SELECT status FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, billId) as { status: string } | undefined);
  return { captureId: row.capture_id, billId, billVoid: bill?.status === 'void', draft: row.named === null ? row.status : null };
}

/** The draft of an item, or undefined. */
export function icCaptureOfItem(ctx: WorkspaceContext, itemId: string): string | undefined {
  return icLinkOf(ctx, itemId)?.captureId ?? undefined;
}

/** The item a draft stands for, or undefined: an ordinary receipt. */
export function icItemOfCapture(ctx: WorkspaceContext, captureId: string): string | undefined {
  return (ctx.store.db.prepare('SELECT outbox_id FROM ic_inbox_link WHERE workspace_id = ? AND capture_id = ? AND vendor_bill_id IS NULL').get(ctx.workspaceId, captureId) as { outbox_id: string } | undefined)?.outbox_id;
}

/** The item a bill stands for, or undefined: an ordinary bill. */
export function icItemOfLinkedBill(ctx: WorkspaceContext, billId: string): string | undefined {
  return (
    ctx.store.db
      .prepare(
        `SELECT l.outbox_id FROM ic_inbox_link l LEFT JOIN captures c ON c.workspace_id = l.workspace_id AND c.id = l.capture_id
          WHERE l.workspace_id = ? AND COALESCE(l.vendor_bill_id, CASE WHEN c.target_kind = 'vendor_bill' THEN c.target_id END) = ?`,
      )
      .get(ctx.workspaceId, billId) as { outbox_id: string } | undefined
  )?.outbox_id;
}

/** Link an item to its draft or to a named bill, or move the link away from a dead one (the trigger refuses any other move). */
export function icLinkItem(ctx: WorkspaceContext, itemId: string, to: { captureId: string } | { vendorBillId: string }): void {
  const at = ctx.clock.now();
  if ('captureId' in to) {
    ctx.store.db
      .prepare(
        `INSERT INTO ic_inbox_link (workspace_id, outbox_id, capture_id, vendor_bill_id, linked_by, at) VALUES (?, ?, ?, NULL, ?, ?)
         ON CONFLICT (workspace_id, outbox_id) DO UPDATE SET capture_id = excluded.capture_id, vendor_bill_id = NULL, linked_by = excluded.linked_by, at = excluded.at`,
      )
      .run(ctx.workspaceId, itemId, to.captureId, ctx.actor, at);
    return;
  }
  ctx.store.db
    .prepare(
      `INSERT INTO ic_inbox_link (workspace_id, outbox_id, capture_id, vendor_bill_id, linked_by, at) VALUES (?, ?, NULL, ?, ?, ?)
       ON CONFLICT (workspace_id, outbox_id) DO UPDATE SET vendor_bill_id = excluded.vendor_bill_id, linked_by = excluded.linked_by, at = excluded.at`,
    )
    .run(ctx.workspaceId, itemId, to.vendorBillId, ctx.actor, at);
}
