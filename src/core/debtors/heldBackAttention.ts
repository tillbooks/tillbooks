/**
 * D344 part 2 (US-A16.23), G15: an amount held back comes up in Pendenzen on its follow-up day, and an amount the company
 * accepted until a credit note or a write-off has taken it off. Links only.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { bookToday } from '../time/day.js';
import { acceptedStillOpen, heldBackDue } from './heldBack.js';

/** Hoisted const, so the audit-vocabulary scraper does not read the provider as an audit emitter. */
const DOCUMENT_ENTITY_KIND = 'document';

export const heldBackDueProvider: QueueProvider = {
  queueId: 'held_back_due',
  labelKey: 'attention.queue.heldBackDue',
  area: 'sales',
  kind: 'do',
  readCapability: 'read_sales',
  rank: 24,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/documents',
  count(ctx: WorkspaceContext): number {
    return heldBackDue(ctx, bookToday(ctx)).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const today = bookToday(ctx);
    return heldBackDue(ctx, today)
      .slice(0, opts.limit)
      .map((v): AttentionItem => ({
        queueId: 'held_back_due',
        entityKind: DOCUMENT_ENTITY_KIND,
        // One invoice can carry several, and none may hide behind a draft waiting on the same invoice.
        entityId: `${v.documentId}:${v.heldBackId}`,
        titleKey: 'attention.item.heldBackDue.title',
        titleParams: { invoice: v.number ?? '' },
        ...(v.assigneeName !== null
          ? { subtitleKey: 'attention.item.heldBackDue.subtitleFor', subtitleParams: { customer: v.customerName ?? '', person: v.assigneeName } }
          : { subtitleKey: 'attention.item.heldBackDue.subtitle', subtitleParams: { customer: v.customerName ?? '' } }),
        amountMinor: v.standingMinor,
        currency: v.currency,
        since: v.recordedAt,
        dueAt: v.followUpOn as string,
        urgency: (v.followUpOn as string) < today ? 'overdue' : 'due',
        deepLink: { route: `/documents/${v.documentId}`, params: {} },
      }));
  },
};

/** The way to the credit note: the invoice opens with the form for a person who may issue. */
export const heldBackAcceptedProvider: QueueProvider = {
  queueId: 'held_back_accepted',
  labelKey: 'attention.queue.heldBackAccepted',
  area: 'sales',
  kind: 'do',
  readCapability: 'read_sales',
  rank: 23,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/documents',
  count(ctx: WorkspaceContext): number {
    return acceptedStillOpen(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return acceptedStillOpen(ctx)
      .slice(0, opts.limit)
      .map((v): AttentionItem => ({
        queueId: 'held_back_accepted',
        entityKind: DOCUMENT_ENTITY_KIND,
        entityId: `${v.documentId}:accepted`,
        titleKey: 'attention.item.heldBackAccepted.title',
        titleParams: { invoice: v.number ?? '' },
        subtitleKey: 'attention.item.heldBackAccepted.subtitle',
        subtitleParams: { customer: v.customerName ?? '' },
        amountMinor: v.amountMinor,
        currency: v.currency,
        since: v.acceptedAt,
        urgency: 'open',
        deepLink: { route: `/documents/${v.documentId}`, params: { act: 'credit_note' } },
      }));
  },
};
