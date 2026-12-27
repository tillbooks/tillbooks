/**
 * `resolve_settlement_event`: a PERSON answers for ONE settlement event (the D172 per-call override), audited by
 * who and when; a reason is optional (D203 point 5, D204 point 4: never asked) and kept when given, an empty text
 * when not (the columns stay NOT NULL, no table rebuild). Two tracks, each append-only, the latest row deciding:
 *
 *  - THE TEST TRACK (D198 stateless check S5, `settlement_test_resolution`, read by `flags.ts`): `not_test`
 *    clears the test status of the named event and of every event sharing one of its key values (the answer
 *    lists every observed event it now clears; a later document carrying them books them); `reopen_test`
 *    returns them to their flags.
 *  - THE OVERRIDE (the owner's answer of 12.11.2026, "Just apply an override functionality. Keep it simple",
 *    `settlement_event_override`): `handled_outside` marks the event handled outside the import (a person
 *    booked it by hand, or it needs no booking): the import books nothing for it (`skipped`, reason
 *    `handled_outside`) and the pre-filing check does not list it `missing`. `withdraw_handled` takes that
 *    back. It books nothing. With `entryId` (A43 §2c) it names the entry a person booked the event with by hand: posted,
 *    standing, of this company, moving the source's clearing account by the event's amount, and no other event's booking. The
 *    event is then on the books by that entry, for as long as it stands: reversed, the event is `missing` again, and
 *    `withdraw_handled` with the same `entryId` takes a wrong link back. The row keeps how many restatements the event had when it
 *    was written (`amendments_seen`): a restatement arriving later lists the event `override_check` until a
 *    person sets the override again (or withdraws it and the import books it).
 *
 * A PERSON'S DECISION, DRAFTABLE (D213 R9, owner 20.11.2026: "a factual answer the owner can give in chat"): an agent
 * seat's call is a Vorschlag under the dial `post` (default ask), and a person's approval runs it as that person, or
 * the owner's word does (D213 P4a: the replay of that very Vorschlag, `decisionReplayCovers`). The agent's own call
 * (the dial at auto) is refused `human_only`; the pre-draft check (`prevalidateResolveSettlementEvent`) reads
 * everything else. Capability `post`. The verb refuses an event id the source never showed TILL. Its check and its
 * write run in ONE IMMEDIATE transaction (the store's outermost `tx`), and the import reads both tracks
 * inside its own per-event transaction, so a concurrent pull cannot book between them. A refused call writes
 * nothing and memoises nothing (the refusal is thrown out of the memo), so the same key works once it is
 * fixed.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isGovernedSeat } from '../access/index.js';
import { readSource, readStoredTemplate } from './template.js';
import { decidingTestResolution, flaggedTest, keyValuesOf, testResolutionsOf } from './flags.js';
import { latestStatedOf, restatementsOf } from './restated.js';
import { bookedByLines, isSaleKind, linesOfEntry, recordBooking, standsIn } from './bookings.js';
import type { SaleBooking } from './bookings.js';
import { PAYOUT_KINDS } from './revenueAccounts.js';
import { clearingAccountOfEntry, clearingListOf } from './clearingDays.js';
import type { ClearingList } from './clearingDays.js';
import { noteClearing, NOT_TAKEN_BACK } from './clearingMoney.js';
import type { PaidFor } from './clearingMoney.js';
import { handledOutsideOf, standingMarksOf } from './overrides.js';
import { InvoiceQuestions } from './saleInvoice.js';
import { judge } from './saleJudge.js';
import type { BookedName } from './saleJudge.js';
import { SourcePairs } from './salePair.js';
import type { SourceName } from './salePair.js';
import { decisionReplayCovers } from '../agent/decisionGrant.js';

/** The two answers of the test track (D198 stateless check S5). */
export const TEST_RESOLUTIONS = ['not_test', 'reopen_test'] as const;
export type TestResolution = (typeof TEST_RESOLUTIONS)[number];
/** The two answers of the override (the owner's answer of 12.11.2026). */
export const OVERRIDE_RESOLUTIONS = ['handled_outside', 'withdraw_handled'] as const;
export type OverrideResolution = (typeof OVERRIDE_RESOLUTIONS)[number];
/** Every answer `resolve_settlement_event` takes. */
export const SETTLEMENT_RESOLUTIONS = [...TEST_RESOLUTIONS, ...OVERRIDE_RESOLUTIONS] as const;
export type SettlementResolution = (typeof SETTLEMENT_RESOLUTIONS)[number];

/** One sentence per refusal, for an agent or a person reading the answer. */
export const RESOLUTION_REFUSALS: Readonly<Record<string, string>> = {
  human_only: 'only a person resolves a settlement event; an agent\'s call becomes a Vorschlag a person approves',
  event_not_observed: 'this source never showed TILL an event with this id',
  override_not_active: 'this event carries no active handled_outside override to withdraw',
  entry_not_found: 'there is no posted entry with this id in this company',
  entry_reversed: 'this entry was reversed: link one that stands',
  entry_of_another_event: 'this entry books another event of a settlement source already',
  entry_amount: 'this entry does not move the clearing account of the source by the amount of the event',
  entry_not_linked: 'nobody linked this entry to the event by hand, so there is no link to take back',
  settlement_template_missing: 'the source has no booking template yet, so its clearing account is not known (set_settlement_template)',
  booked_with_payout: 'this event was booked with its payout (entryId); while that booking stands it can be neither overridden nor withdrawn: reverse the booking to bring the event back to the import',
};

export interface ResolveSettlementEventInput {
  system?: unknown;
  processor?: unknown;
  eventId?: unknown;
  resolution?: unknown;
  /** With `handled_outside` or `withdraw_handled`: the entry that books the event by hand. */
  entryId?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

interface Prepared {
  system: string;
  processor: string;
  eventId: string;
  resolution: SettlementResolution;
  entryId: string | null;
  reason: string;
}

export type ResolveSettlementEventOk = {
  resolutionId: string;
  system: string;
  processor: string;
  eventId: string;
  resolution: SettlementResolution;
  /**
   * `not_test`: the observed events this answer now clears; `reopen_test`: those it returns to their flags;
   * the override answers decide for the named event only and list nothing.
   */
  events: { eventId: string; kind: string; day: string; amountMinor: number }[];
  /** With a linked entry: what the check before filing names the sale now, by the table of `saleJudge.ts`, or null. The link holds either way. */
  bookedOtherwise?: BookedName | null;
};

function isErr<T>(x: T | Err): x is Err {
  return (x as { ok?: unknown }).ok === false;
}

function refuse(code: string, extra: Record<string, unknown> = {}): Err {
  return err(code, { ...extra, reason: RESOLUTION_REFUSALS[code] ?? code }) as Err;
}

/** Thrown inside the memo to roll it back and answer a state refusal outside it. */
class ResolutionAbort extends Error {
  constructor(readonly refusal: Err) {
    super(refusal.error);
  }
}

function prepare(ctx: WorkspaceContext, input: ResolveSettlementEventInput): Prepared | Err {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable as Err;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' }) as Err;
  const source = readSource(input);
  if (isErr(source)) return source;
  if (typeof input.eventId !== 'string' || input.eventId.trim().length === 0 || input.eventId.trim().length > 200) {
    return err('invalid_input', { field: 'eventId', reason: 'the event id as the feed states it' }) as Err;
  }
  if (typeof input.resolution !== 'string' || !(SETTLEMENT_RESOLUTIONS as readonly string[]).includes(input.resolution)) {
    return err('invalid_input', { field: 'resolution', reason: `one of ${SETTLEMENT_RESOLUTIONS.join(', ')}` }) as Err;
  }
  const entryId = input.entryId ?? null;
  if (entryId !== null && (typeof entryId !== 'string' || entryId.trim().length === 0)) return err('invalid_input', { field: 'entryId', reason: 'the id of the posted entry that books the event' }) as Err;
  if (entryId !== null && !(OVERRIDE_RESOLUTIONS as readonly string[]).includes(input.resolution)) {
    return err('invalid_input', { field: 'entryId', reason: 'only with handled_outside or withdraw_handled' }) as Err;
  }
  // D203 point 5: the reason is optional; absent, null or blank is stored as an empty text (who and when stay).
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) {
    return err('invalid_input', { field: 'reason', reason: 'optional; a line of at most 500 characters, kept with the resolution' }) as Err;
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  return { system: source.system, processor: source.processor, eventId: input.eventId.trim(), resolution: input.resolution as SettlementResolution, entryId: entryId === null ? null : (entryId as string).trim(), reason };
}

function wasSeen(ctx: WorkspaceContext, system: string, processor: string, eventId: string): boolean {
  const observed = ctx.store.db
    .prepare('SELECT 1 AS s FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? LIMIT 1')
    .get(ctx.workspaceId, system, processor, eventId);
  if (observed !== undefined) return true;
  if (
    ctx.store.db
      .prepare('SELECT 1 AS s FROM settlement_feed_flag WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? LIMIT 1')
      .get(ctx.workspaceId, system, processor, eventId) !== undefined
  ) {
    return true;
  }
  // A reader refusal (S3) is in the log only: a person may still mark it handled outside the import.
  return (
    ctx.store.db
      .prepare('SELECT 1 AS s FROM settlement_feed_outcome WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? LIMIT 1')
      .get(ctx.workspaceId, system, processor, eventId) !== undefined
  );
}

/**
 * Did a person link this entry to the event, or did TILL mark it when it booked? A sale's or refund's link is kept as such. A
 * payout itself TILL never marks, only its parts. Any other event's link is known by the row of its money (`noteClearing`); one
 * from before those rows were kept cannot be told from TILL's mark, and only reversing the entry takes it back.
 */
const linkedByHand = (ctx: WorkspaceContext, system: string, processor: string, eventId: string, entryId: string): boolean =>
  ctx.store.db
    .prepare(
      `SELECT 1 FROM settlement_booking WHERE workspace_id = @ws AND source_system = @system AND source_processor = @processor AND event_id = @eventId AND entry_id = @entryId AND made_by = 'hand'
        UNION ALL SELECT 1 FROM settlement_feed_event WHERE workspace_id = @ws AND source_system = @system AND source_processor = @processor AND event_id = @eventId AND kind IN (${[...PAYOUT_KINDS].map((k) => `'${k}'`).join(', ')})
        UNION ALL SELECT 1 FROM settlement_clearing_entry r JOIN settlement_event_override o ON o.workspace_id = r.workspace_id AND o.id = r.link_id
         WHERE r.workspace_id = @ws AND r.entry_id = @entryId AND o.source_system = @system AND o.source_processor = @processor AND o.event_id = @eventId LIMIT 1`,
    )
    .get({ ws: ctx.workspaceId, system, processor, eventId, entryId }) !== undefined;

/** The entry a person booked an event with, checked, and what its lines say the event was booked as; else the refusal. */
function linkOf(ctx: WorkspaceContext, system: string, processor: string, eventId: string, entryId: string): Pick<SaleBooking, 'as' | 'of' | 'word' | 'amountMinor' | 'vatMinor'> & { kind: string; clearing: string; pays: PaidFor[] } | Err {
  const db = ctx.store.db;
  const at = { system, processor, eventId, entryId };
  if (db.prepare("SELECT 1 FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'posted' AND reverses_entry_id IS NULL").get(ctx.workspaceId, entryId) === undefined) return refuse('entry_not_found', at);
  if (!standsIn(ctx, entryId)) return refuse('entry_reversed', at);
  const taken = db
    .prepare(
      `SELECT 1 FROM settlement_event WHERE workspace_id = @ws AND entry_id = @entryId
        UNION ALL SELECT 1 FROM settlement_event_override o WHERE o.workspace_id = @ws AND o.entry_id = @entryId AND NOT (o.source_system = @system AND o.source_processor = @processor AND o.event_id = @eventId)
           AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK} LIMIT 1`,
    )
    .get({ ws: ctx.workspaceId, ...at });
  if (taken !== undefined) return refuse('entry_of_another_event', at);
  const template = readStoredTemplate(ctx, system, processor)?.template;
  if (template === undefined) return refuse('settlement_template_missing', { system, processor });
  const stated = latestStatedOf(ctx, system, processor, eventId)?.figures;
  const lines = linesOfEntry(ctx, entryId);
  // The clearing account of the entry's day, else the one of the source's the entry touches (A42 §18).
  const clearing = clearingAccountOfEntry(ctx, clearingListOf(ctx, system, processor) as ClearingList, entryId);
  const moved = lines.filter((l) => l.accountId === clearing).reduce((sum, l) => sum + l.signedMinor, 0);
  if (stated === undefined || moved === 0 || moved !== stated.amountMinor) return refuse('entry_amount', { ...at, amountMinor: stated?.amountMinor ?? null, movedMinor: moved });
  const figures = { kind: stated.kind, amountMinor: stated.amountMinor, vatMinor: stated.vatMinor, clearing, pays: [] };
  if (db.prepare('SELECT 1 FROM payment WHERE workspace_id = ? AND journal_entry_id = ?').get(ctx.workspaceId, entryId) !== undefined) return { ...figures, as: 'pays_invoice', of: null, word: null };
  const { day } = db.prepare('SELECT date AS day FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as { day: string };
  const own = lines.filter((l) => l.accountId !== clearing);
  const { on, ...as } = bookedByLines(ctx, { system, processor }, own, 'hand', day);
  const pays = !isSaleKind(stated.kind) || as.of === null || on === null ? [] : [{ of: as.of, accountId: on, amountMinor: own.reduce((sum, l) => sum + (l.accountId === on ? l.signedMinor : 0), 0) }];
  return { ...figures, ...as, pays };
}

/** What the table makes of a sale and the entry a person just linked to it. */
function nameOfLink(ctx: WorkspaceContext, s: SourceName, eventId: string, link: Pick<SaleBooking, 'as' | 'of' | 'word'>): BookedName | null {
  const e = ctx.store.db
    .prepare('SELECT event_id AS eventId, kind, day, amount_minor AS amountMinor FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?')
    .get(ctx.workspaceId, s.system, s.processor, eventId) as { eventId: string; kind: string; day: string; amountMinor: number } | undefined;
  if (e === undefined || !isSaleKind(e.kind)) return null;
  const pairs = new SourcePairs(ctx);
  return judge(pairs, s, { ...link, madeBy: 'hand' }, pairs.saysOf(new InvoiceQuestions(ctx, s.system, s.processor), e)).name;
}

// The readers of the answers per event live in `overrides.ts` (A42 added the inclusion rows); re-exported here
// for the callers that imported them from this module.
export { activeOverridesOf, handledOutsideOf } from './overrides.js';
export type { ActiveOverride } from './overrides.js';

/** `resolve_settlement_event` (module header). */
export function resolveSettlementEvent(ctx: WorkspaceContext, input: ResolveSettlementEventInput): Result<ResolveSettlementEventOk> {
  const prepared = prepare(ctx, input);
  if (isErr(prepared)) return prepared;
  // D213 R9: a person's act. The agent's call is drafted before this runs; a governed seat never executes it on its
  // own call. D213 P4a: the replay of the owner's decision on this very Vorschlag (their words) runs.
  if (isGovernedSeat(ctx.store, ctx.actor) && !decisionReplayCovers(ctx, 'resolve_settlement_event', input as Record<string, unknown>)) return refuse('human_only');
  const { system, processor, eventId, resolution, entryId, reason } = prepared;
  const scopedKey = JSON.stringify(['resolve_settlement_event', system, processor, input.idempotencyKey]);
  const replay = ctx.store.recallIdempotent<Result<ResolveSettlementEventOk>>(ctx.workspaceId, scopedKey, 'resolve_settlement_event');
  if (replay !== undefined) return replay;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'resolve_settlement_event', () => {
      if (!wasSeen(ctx, system, processor, eventId)) throw new ResolutionAbort(refuse('event_not_observed', { system, processor, eventId }));
      const now = ctx.clock.now();
      const resolutionId = ctx.ids.next('stlres');
      if (resolution === 'handled_outside' || resolution === 'withdraw_handled') {
        // D216 W3, critic F1: an event TILL booked with its payout comes back only by reversing that booking. While
        // ANY mark of it stands, neither answer of the override is taken: a withdraw would let the import book it a
        // second time, and an override on top of the mark is a later row that could be withdrawn the same way.
        const marks = standingMarksOf(ctx, system, processor, eventId).get(eventId) ?? [];
        const takesBack = resolution === 'withdraw_handled' && entryId !== null;
        if (takesBack && !(marks.includes(entryId) && linkedByHand(ctx, system, processor, eventId, entryId))) throw new ResolutionAbort(refuse('entry_not_linked', { system, processor, eventId, entryId }));
        if (marks.length > 0 && !takesBack) throw new ResolutionAbort(refuse('booked_with_payout', { system, processor, eventId, entryId: marks[0], entryIds: marks }));
        const active = handledOutsideOf(ctx, system, processor, eventId).get(eventId);
        if (resolution === 'withdraw_handled' && !takesBack && active === undefined) {
          throw new ResolutionAbort(refuse('override_not_active', { system, processor, eventId }));
        }
        const link = resolution === 'handled_outside' && entryId !== null ? linkOf(ctx, system, processor, eventId, entryId) : null;
        if (link !== null && isErr(link)) throw new ResolutionAbort(link);
        const seen = restatementsOf(ctx, system, processor, eventId).get(eventId)?.length ?? 0;
        ctx.store.db
          .prepare(
            `INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(resolutionId, ctx.workspaceId, system, processor, eventId, resolution, seen, reason, ctx.actor, now, entryId);
        if (link !== null && entryId !== null) {
          const { clearing, pays, ...as } = link;
          recordBooking(ctx, { system, processor }, { ...as, eventId, entryId, madeBy: 'hand' });
          noteClearing(ctx, entryId, { system, processor, accountId: clearing }, pays, resolutionId);
        }
        ctx.audit.record({ entityKind: 'settlement_event_override', entityId: resolutionId, action: 'create', actor: ctx.actor, at: now });
        const bookedOtherwise = link === null ? null : nameOfLink(ctx, { system, processor }, eventId, link);
        return ok<ResolveSettlementEventOk>({ resolutionId, system, processor, eventId, resolution, events: [], ...(link === null ? {} : { bookedOtherwise }) });
      }
      const keys = keyValuesOf(ctx, system, processor, eventId);
      ctx.store.db
        .prepare(
          `INSERT INTO settlement_test_resolution (id, workspace_id, source_system, source_processor, event_id, resolution, key_values_json, reason, actor, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(resolutionId, ctx.workspaceId, system, processor, eventId, resolution, JSON.stringify(keys), reason, ctx.actor, now);
      ctx.audit.record({ entityKind: 'settlement_test_resolution', entityId: resolutionId, action: 'create', actor: ctx.actor, at: now });
      // Every observed event of the source this row now decides, among those its flags mark test.
      const rows = testResolutionsOf(ctx, system, processor);
      const observed = ctx.store.db
        .prepare(`SELECT event_id, kind, day, amount_minor FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? ORDER BY day, rowid`)
        .all(ctx.workspaceId, system, processor) as { event_id: string; kind: string; day: string; amount_minor: number }[];
      const events = observed
        .filter((o) => flaggedTest(ctx, system, processor, o.event_id))
        .filter((o) => decidingTestResolution(rows, o.event_id, keyValuesOf(ctx, system, processor, o.event_id), (n) => keyValuesOf(ctx, system, processor, n))?.id === resolutionId)
        .map((o) => ({ eventId: o.event_id, kind: o.kind, day: o.day, amountMinor: o.amount_minor }));
      return ok<ResolveSettlementEventOk>({ resolutionId, system, processor, eventId, resolution, events });
    });
  } catch (x) {
    if (x instanceof ResolutionAbort) return x.refusal as Result<ResolveSettlementEventOk>;
    throw x;
  }
}

/**
 * D158: the verb's own validation, nothing written, for the transport seam to run before it drafts a governed
 * seat's call (D213 R9). `human_only` is NOT checked here: the agent's call becomes a Vorschlag, a person decides.
 */
export function prevalidateResolveSettlementEvent(ctx: WorkspaceContext, input: ResolveSettlementEventInput): Result | undefined {
  const prepared = prepare(ctx, input);
  return isErr(prepared) ? prepared : undefined;
}
