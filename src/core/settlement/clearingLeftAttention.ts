/**
 * G15, `settlement_clearing_left` (26.12.2026): money a source left on a clearing account it gave up (A42 section 18), for
 * which the book offers the entry that moves it. A person who never opens the booking template after the change would see
 * two accounts off by the same amount and no word why. The Pendenz opens the template, where the offer stands with its
 * button. It books nothing and settles nothing: it is gone once the entry is posted or the balance is 0.00, and it never
 * shows a balance of 0.00 or one the book only names. `settlement.clearing_left_pendenz`: `show` (the default) opens the template, `book` lets the
 * Studio book it in the row (option `move_here`; every other reader follows the same link), `account` and `hide` give no Pendenz.
 * One workspace (section H-TENANT), read only.
 */
import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { clearingLeftPlace, clearingOffers, type ClearingOffer } from './clearingQuestion.js';

/** Hoisted const, so the audit-vocabulary scraper does not read this provider as an audit emitter. */
const CLEARING_ENTITY_KIND = 'settlement_clearing_account';

const shown = (ctx: WorkspaceContext, place = clearingLeftPlace(ctx)): ClearingOffer[] => (place === 'show' || place === 'book' ? clearingOffers(ctx) : []);

export const settlementClearingLeftProvider: QueueProvider = {
  queueId: 'settlement_clearing_left',
  labelKey: 'attention.queue.settlementClearingLeft',
  area: 'bank',
  kind: 'do',
  readCapability: 'read_books',
  rank: 14,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/umsatz',
  count: (ctx) => shown(ctx).length,
  list(ctx, opts) {
    const currency = baseCurrencyOf(ctx);
    const place = clearingLeftPlace(ctx);
    return shown(ctx, place)
      .slice(0, opts.limit)
      .map((r): AttentionItem => {
        const deepLink = { route: '/umsatz', params: { tab: 'regeln', system: r.system, processor: r.processor } };
        return {
          queueId: 'settlement_clearing_left',
          entityKind: CLEARING_ENTITY_KIND,
          entityId: `${r.system}:${r.processor}:${r.accountId}`,
          titleKey: 'attention.item.settlementClearingLeft.title',
          titleParams: { account: r.accountNumber, processor: r.processor, to: r.transfer.lines[0]?.account === r.accountId ? r.accountNumber : (r.to?.accountNumber ?? '') },
          amountMinor: r.balanceMinor,
          currency,
          since: r.transfer.date,
          urgency: 'open',
          deepLink,
          decisionOptions: [{ id: place === 'book' ? 'move_here' : 'open', verb: null, labelKey: 'attention.act.openTemplate', role: 'link', input: {}, deepLink }],
        };
      });
  },
};
