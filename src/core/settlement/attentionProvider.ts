/**
 * D212 phase B (D216 W3), THE PENDENZ OF A PAYOUT OF 0.00: a processor paid nothing out (a sale whose fees and
 * transfer used up its whole gross), so no bank line will ever carry its members, and the sale's output VAT is
 * still owed in its quarter. One item per such payout whose members the import has not booked
 * (`openZeroPayouts`), with the same breakdown a bank line shows and one exit: `book_settlement_payout` with the
 * plan's digest. Gone once the members are booked (by this, by an import, or kept off by a person).
 *
 * The SAME queue carries the second Pendenz (the orchestrator's answer of 20.11.2026): per source, the open events no
 * bank line will carry (no payout, a payout never shown, or one with money and no bank line), older than
 * `settlement.open_event_grace_days`, booked by the same verb with `throughDay`.
 *
 * A pure read over the settlement tables, fenced by `workspace_id` (§H-TENANT); it posts nothing. Registered in
 * `ATTENTION_PROVIDERS` as one line. The entity kind is a hoisted const (the audit-vocabulary scraper must not
 * read a provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { CONSEQUENCE_FOR_ACTION, DIAL_CAPABILITY_FOR_ACTION } from '../agent/dialMap.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { openEventsWithoutBankLine, openZeroPayouts } from './payoutBreakdown.js';

const SETTLEMENT_PAYOUT_ENTITY_KIND = 'settlement_payout';

export const settlementZeroPayoutProvider: QueueProvider = {
  queueId: 'settlement_payout_open',
  labelKey: 'attention.queue.settlementPayoutOpen',
  area: 'bank',
  kind: 'do',
  // Its exit posts (`book_settlement_payout`, `post`); the read itself is the settlement read (`read_books`).
  readCapability: 'read_books',
  rank: 13,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/umsatz',
  count(ctx: WorkspaceContext): number {
    return openZeroPayouts(ctx).length + openEventsWithoutBankLine(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const currency = baseCurrencyOf(ctx);
    const consequenceKey = DIAL_CAPABILITY_FOR_ACTION['book_settlement_payout'] === undefined ? null : `agent.consequence.${DIAL_CAPABILITY_FOR_ACTION['book_settlement_payout']}`;
    const openEvents = openEventsWithoutBankLine(ctx).map((o): AttentionItem => ({
      queueId: 'settlement_payout_open',
      entityKind: SETTLEMENT_PAYOUT_ENTITY_KIND,
      entityId: `${o.system}:${o.processor}:open`,
      titleKey: 'attention.item.settlementOpenEvents.title',
      titleParams: { processor: o.processor, count: o.bookedCount, through: o.throughDay },
      amountMinor: o.bookedMinor,
      currency,
      since: o.plan.members[0]?.day ?? o.throughDay,
      urgency: 'open',
      deepLink: { route: '/umsatz', params: { system: o.system, processor: o.processor } },
      decisionOptions: [
        {
          id: 'book',
          verb: 'book_settlement_payout',
          labelKey: 'attention.act.bookPayout',
          role: 'primary',
          capability: 'post',
          input: {
            system: o.system,
            processor: o.processor,
            throughDay: o.throughDay,
            planSha256: o.plan.planSha256,
            idempotencyKey: `attention:book-open:${ctx.workspaceId}:${o.system}:${o.processor}:${o.throughDay}:${o.plan.planSha256.slice(0, 16)}`,
          },
        },
        { id: 'open', verb: null, labelKey: 'attention.act.openUmsatz', role: 'link', input: {}, deepLink: { route: '/umsatz', params: { system: o.system, processor: o.processor } } },
      ],
      reasonCode: o.plan.mode,
      consequenceKey,
      consequence: CONSEQUENCE_FOR_ACTION['book_settlement_payout'] ?? null,
    }));
    const zero = openZeroPayouts(ctx)
      .map((p): AttentionItem => ({
        queueId: 'settlement_payout_open',
        entityKind: SETTLEMENT_PAYOUT_ENTITY_KIND,
        entityId: `${p.system}:${p.processor}:${p.payoutEventId}`,
        titleKey: 'attention.item.settlementPayoutOpen.title',
        titleParams: { processor: p.processor, day: p.day, count: p.bookedCount },
        amountMinor: p.bookedMinor,
        currency,
        since: p.day,
        urgency: 'open',
        deepLink: { route: '/umsatz', params: { system: p.system, processor: p.processor, payout: p.payoutEventId } },
        decisionOptions: [
          {
            id: 'book',
            verb: 'book_settlement_payout',
            labelKey: 'attention.act.bookPayout',
            role: 'primary',
            capability: 'post',
            input: {
              system: p.system,
              processor: p.processor,
              payoutEventId: p.payoutEventId,
              planSha256: p.plan.planSha256,
              idempotencyKey: `attention:book-payout:${ctx.workspaceId}:${p.system}:${p.processor}:${p.payoutEventId}:${p.plan.planSha256.slice(0, 16)}`,
            },
          },
          { id: 'open', verb: null, labelKey: 'attention.act.openUmsatz', role: 'link', input: {}, deepLink: { route: '/umsatz', params: { system: p.system, processor: p.processor } } },
        ],
        reasonCode: p.plan.mode,
        consequenceKey,
        consequence: CONSEQUENCE_FOR_ACTION['book_settlement_payout'] ?? null,
      }));
    return [...zero, ...openEvents].slice(0, opts.limit);
  },
};
