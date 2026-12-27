/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A18.16, row kr-pay-status-report: read the bank's status report
 * (`pain.002.001.10`, the Customer Payment Status Report) for a payment run TILL generated, and reopen what the bank
 * rejected, with the bank's reason.
 *
 *  - The report names the run by its frozen `MsgId` (`OrgnlMsgId`) and each transfer by its frozen `EndToEndId`
 *    (`OrgnlEndToEndId`), the references A18 freezes at creation; an unknown `MsgId` is `not_found`.
 *  - A rejected TRANSFER (`TxSts` RJCT) of a run not yet marked paid leaves the run: the run is rewritten without it
 *    (`remove_payment_batch_item`), so the bill is payable again and no file carries it. Of a PAID run, the item's
 *    payment is reversed (`reverse_payment`), so the bill reopens and 2000 with it.
 *  - A rejected FILE (`GrpSts` RJCT, or every transfer rejected) of a run not yet paid discards the run; of a paid run,
 *    every item's payment is reversed.
 *  - Every report read leaves one append-only `payment_status_report` row (the run, the statuses, the reasons), and a
 *    second import of the same report changes nothing (idempotent on the report's own `MsgId`).
 *
 *  - Credit notes a run set off (US-A18.24) go with it: a discarded run and a transfer taken out release them. Of a PAID run
 *    they stand, because the supplier has been told; the answer names them (`setOffsStanding`).
 *
 * The status report arrives over EBICS in `ebics-wire` (A33); this is the file door for a report downloaded from
 * e-banking. Accepted statuses (ACCP, ACSC, ACWC, PART for the accepted part) change nothing.
 */
import { blocksBetween } from '../text/between.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { reversePayment, PAYMENT_INTENTS } from '../payments/index.js';
import { removePaymentBatchItem, discardPaymentBatch } from './pain001.js';
import { setOffStands, setOffsOfRun } from '../purchase/runSetOffs.js';
import { fixedPattern } from '../text/pattern.js';

interface TxStatus {
  endToEndId: string;
  status: string;
  reason: string | null;
  info: string | null;
}

function tag(xml: string, name: string): string | null {
  const m = fixedPattern(`<(?:[A-Za-z0-9]+:)?${name}>([^<]*)</(?:[A-Za-z0-9]+:)?${name}>`).exec(xml);
  return m === null ? null : (m[1] as string).trim();
}

/** The parts of a pain.002 TILL acts on. Namespace prefixes tolerated; anything else is ignored. */
export function parsePain002(xml: string): { msgId: string | null; originalMsgId: string | null; groupStatus: string | null; groupReason: string | null; transactions: TxStatus[] } | null {
  if (!/CstmrPmtStsRpt/.test(xml)) return null;
  const [grp] = blocksBetween(xml, /<(?:[A-Za-z0-9]+:)?OrgnlGrpInfAndSts>/g, /<\/(?:[A-Za-z0-9]+:)?OrgnlGrpInfAndSts>/g);
  const grpXml = grp?.inner ?? '';
  const transactions: TxStatus[] = [];
  for (const { inner: block } of blocksBetween(xml, /<(?:[A-Za-z0-9]+:)?TxInfAndSts>/g, /<\/(?:[A-Za-z0-9]+:)?TxInfAndSts>/g)) {
    const endToEndId = tag(block, 'OrgnlEndToEndId');
    const status = tag(block, 'TxSts');
    if (endToEndId === null || status === null) continue;
    transactions.push({ endToEndId, status, reason: tag(block, 'Cd'), info: tag(block, 'AddtlInf') });
  }
  return {
    msgId: tag(xml.slice(0, xml.indexOf('OrgnlGrpInfAndSts') > 0 ? xml.indexOf('OrgnlGrpInfAndSts') : xml.length), 'MsgId'),
    originalMsgId: tag(grpXml, 'OrgnlMsgId'),
    groupStatus: tag(grpXml, 'GrpSts'),
    groupReason: tag(grpXml, 'Cd'),
    transactions,
  };
}

export interface ImportPain002Input {
  /** The report as text, or base64 in `contentBase64`. */
  xml?: string;
  contentBase64?: string;
  idempotencyKey: string;
}

export function importPain002(ctx: WorkspaceContext, input: ImportPain002Input): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  let xml = typeof input.xml === 'string' ? input.xml : null;
  if (xml === null && typeof input.contentBase64 === 'string') xml = Buffer.from(input.contentBase64, 'base64').toString('utf8');
  if (xml === null || xml.trim() === '') return err('invalid_input', { field: 'xml', reason: 'the pain.002 status report, as text or contentBase64' });
  const report = parsePain002(xml);
  if (report === null || report.originalMsgId === null) return err('invalid_input', { field: 'xml', reason: 'not a pain.002 status report with an OrgnlMsgId' });

  const scopedKey = JSON.stringify(['import_pain002', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'import_pain002');
  if (replayed !== undefined) return replayed;
  const batch = ctx.store.db
    .prepare('SELECT id, status FROM payment_batch WHERE workspace_id = ? AND msg_id = ?')
    .get(ctx.workspaceId, report.originalMsgId) as { id: string; status: string } | undefined;
  if (batch === undefined) return err('not_found', { field: 'OrgnlMsgId', msgId: report.originalMsgId, hint: 'no payment run of this book carries that MsgId' });
  // The same report read twice: its own MsgId (or, without one, the run and the statuses) is already recorded.
  const fingerprint = report.msgId ?? `${report.originalMsgId}|${report.groupStatus}|${report.transactions.map((t) => `${t.endToEndId}:${t.status}`).join(',')}`;
  const seen = ctx.store.db
    .prepare('SELECT id FROM payment_status_report WHERE workspace_id = ? AND report_ref = ?')
    .get(ctx.workspaceId, fingerprint) as { id: string } | undefined;
  if (seen !== undefined) return err('already_imported', { reportId: seen.id, batchId: batch.id });

  const items = ctx.store.db
    .prepare('SELECT id, vendor_bill_id, end_to_end_id, posted_payment_id FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ? ORDER BY seq')
    .all(ctx.workspaceId, batch.id) as { id: string; vendor_bill_id: string; end_to_end_id: string; posted_payment_id: string | null }[];
  const byE2e = new Map(items.map((i) => [i.end_to_end_id, i]));
  const unknown = report.transactions.filter((t) => !byE2e.has(t.endToEndId)).map((t) => t.endToEndId);
  if (unknown.length > 0) return err('not_found', { field: 'OrgnlEndToEndId', endToEndIds: unknown, batchId: batch.id });
  const rejectedTx = report.transactions.filter((t) => t.status === 'RJCT');
  const fileRejected = report.groupStatus === 'RJCT' || (rejectedTx.length > 0 && rejectedTx.length === items.length);
  const rejected = fileRejected
    ? items.map((i) => ({ item: i, reason: report.transactions.find((t) => t.endToEndId === i.end_to_end_id)?.reason ?? report.groupReason, info: null as string | null }))
    : rejectedTx.map((t) => ({ item: byE2e.get(t.endToEndId) as (typeof items)[number], reason: t.reason, info: t.info }));

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'import_pain002', () =>
    ctx.store.innerWrite('import_pain002', () => {
      const actions: Record<string, unknown>[] = [];
      let standing: Record<string, unknown>[] = [];
      if (rejected.length > 0 && batch.status !== 'discarded') {
        if (batch.status === 'paid') {
          for (const r of rejected) {
            if (r.item.posted_payment_id === null) continue;
            const rev = reversePayment(ctx, { paymentId: r.item.posted_payment_id, intent: PAYMENT_INTENTS.reverse, idempotencyKey: `pain002-${ctx.ids.next('p2r')}` });
            if (!rev.ok) throw new Pain002Abort(rev);
            actions.push({ vendorBillId: r.item.vendor_bill_id, action: 'payment_reversed', paymentId: r.item.posted_payment_id, reason: r.reason });
          }
          standing = setOffsOfRun(ctx, batch.id)
            .filter(setOffStands)
            .map((s) => ({ applicationId: s.applicationId, vendorCreditId: s.vendorCreditId, creditReference: s.vendorReference, vendorBillId: s.vendorBillId, amountMinor: s.amountMinor }));
        } else if (fileRejected) {
          const d = discardPaymentBatch(ctx, { batchId: batch.id, confirmation: true, idempotencyKey: `pain002-${ctx.ids.next('p2r')}` });
          if (!d.ok) throw new Pain002Abort(d);
          for (const r of rejected) actions.push({ vendorBillId: r.item.vendor_bill_id, action: 'run_discarded', reason: r.reason });
          if (d.releasedSetOffs !== undefined) actions.push({ action: 'credits_released', releasedSetOffs: d.releasedSetOffs });
        } else {
          let current = batch.id;
          for (const r of rejected) {
            const removed = removePaymentBatchItem(ctx, { batchId: current, vendorBillId: r.item.vendor_bill_id, confirmation: true, idempotencyKey: `pain002-${ctx.ids.next('p2r')}` });
            if (!removed.ok) throw new Pain002Abort(removed);
            const next = (removed as unknown as { batchId?: string | null }).batchId ?? null;
            actions.push({ vendorBillId: r.item.vendor_bill_id, action: 'taken_out_of_run', reason: r.reason, info: r.info, newBatchId: next, ...(removed.releasedSetOffs !== undefined ? { releasedSetOffs: removed.releasedSetOffs } : {}) });
            if (next === null) break;
            current = next;
          }
        }
      }
      const id = ctx.ids.next('pstr');
      ctx.store.db
        .prepare(
          `INSERT INTO payment_status_report (id, workspace_id, batch_id, report_ref, original_msg_id, group_status, statuses_json, actions_json, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, batch.id, fingerprint, report.originalMsgId, report.groupStatus, JSON.stringify(report.transactions), JSON.stringify(actions), ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'payment_batch', entityId: batch.id, action: 'status_report', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ reportId: id, batchId: batch.id, groupStatus: report.groupStatus, rejected: rejected.length, actions, ...(standing.length > 0 ? { setOffsStanding: standing } : {}) });
    }),
  );
}

class Pain002Abort extends Error {
  constructor(readonly result: Result) {
    super('pain002_abort');
  }
}

/** The guarded entry: an inner refusal aborts the whole import (nothing half-applied). */
export function importPain002Guarded(ctx: WorkspaceContext, input: ImportPain002Input): Result {
  try {
    return importPain002(ctx, input);
  } catch (e) {
    if (e instanceof Pain002Abort) return e.result;
    throw e;
  }
}
