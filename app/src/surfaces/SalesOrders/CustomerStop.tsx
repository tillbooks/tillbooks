/**
 * A draft order for a customer who is blocked or paused (C00 D343; the owner's pick «In der Tabelle», 25.12.2026, story
 * O6 of `docs/ux/offene-posten-3-frame.md`): it is said beside the customer BEFORE the order is confirmed, and going on
 * all the same is one pick from the company's reasons (setting `contacts.override_reasons`), never a typed sentence.
 *
 * The engine decides. This asks `contacts_standing` for exactly what confirming this draft will be told, so the page
 * never says something else than the confirmation; the confirmation is judged again when it runs. A customer who is
 * only late or over the limit is not said here unless the company switched that notice on (`contacts.late_notice`,
 * `contacts.limit_notice`, both off by default): the confirmation's own answer then says it.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { LockGlyph } from '../../components/icons/marks';
import { Select } from '../../components/Select';
import { Status } from '../../components/Status';

interface Stop {
  state: 'active' | 'blocked' | 'inactive' | 'paused';
  since: string | null;
  pausedTo: string | null;
  activeUntil: string | null;
  /** What the customer owes past its day; null when the engine could not read it. */
  overdue: { minor: number; currency: string } | null;
  /** A reason lets the confirmation through. */
  needsReason: boolean;
  /** No reason helps here (`contacts.override_standing`). */
  refused: boolean;
  reasons: string[];
}

const KNOWN = new Set(['payment_on_the_way', 'pays_in_advance', 'agreed']);
const day = (v: unknown): string | null => (typeof v === 'string' && v.length >= 10 ? v.slice(0, 10) : null);

export interface CustomerStop {
  /** Beside the customer's name: «gesperrt seit …», or nothing. */
  mark: ReactNode;
  /** The line below: «Trotzdem, weil» with its list, and what is overdue; null when no reason is asked or the person may not confirm. */
  why: ReactNode | null;
  /** The reason picked, for the message after the confirmation. */
  reason: string | null;
  /** Why the order cannot be confirmed yet, in words; null when it can. */
  holds: string | null;
  /** What the confirmation sends beside its own input. */
  input: { overrideCustomer?: true; overrideReason?: string };
}

const NONE: CustomerStop = { mark: null, why: null, reason: null, holds: null, input: {} };

export function useCustomerStop({ workspaceId, salesOrderId, contactId, status, mayConfirm, version }: { workspaceId: string | null; salesOrderId: string | null; contactId: string | null; status: string | null; mayConfirm: boolean; /** Moves when the order was read again. */ version: unknown }): CustomerStop {
  const { t } = useI18n();
  const client = useClient();
  const [stop, setStop] = useState<{ of: string; stop: Stop } | null>(null);
  const [picked, setPicked] = useState<{ of: string; words: string } | null>(null);
  const draft = status === 'draft';
  // The block itself stays said after the confirmation; what confirming asks only concerns a draft.
  const said = status !== null && status !== 'cancelled';

  // A reason answers one confirmation: an order that becomes a draft again asks for it anew (US-D03.56).
  useEffect(() => {
    if (status !== null && !draft) setPicked(null);
  }, [status, draft]);

  useEffect(() => {
    if (workspaceId === null || salesOrderId === null || contactId === null || !said) return undefined;
    let live = true;
    void client.call('contacts_standing', { workspaceId, contactId, ...(draft ? { documentType: 'order', salesOrderId } : {}) }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) return setStop(null);
      const b = body as Record<string, unknown>;
      const block = b.block as { at?: unknown } | null | undefined;
      const asked = (b.newDocument ?? {}) as { needsReason?: unknown; refused?: unknown; overrideReasons?: unknown; reasons?: unknown };
      // Only what a person decided for this customer is said here; a notice the book worked out is the confirmation's to say.
      const stops = Array.isArray(asked.reasons) && (asked.reasons as { code?: unknown }[]).some((r) => r.code === 'customer_blocked' || r.code === 'customer_paused' || r.code === 'customer_inactive');
      setStop({
        of: salesOrderId,
        stop: {
          state: b.state === 'blocked' || b.state === 'inactive' || b.state === 'paused' ? b.state : 'active',
          since: day(block?.at),
          pausedTo: day(b.pausedTo),
          activeUntil: day(b.activeUntil),
          overdue: typeof b.overdueMinor === 'number' && typeof b.baseCurrency === 'string' ? { minor: b.overdueMinor, currency: b.baseCurrency } : null,
          needsReason: stops && asked.needsReason === true,
          refused: stops && asked.refused === true,
          reasons: Array.isArray(asked.overrideReasons) ? (asked.overrideReasons as unknown[]).filter((r): r is string => typeof r === 'string') : [],
        },
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, salesOrderId, contactId, draft, said, version]);

  if (salesOrderId === null || !said || stop === null || stop.of !== salesOrderId) return NONE;
  const s = stop.stop;
  const mark =
    s.state === 'blocked' ? (
      <span className="so-stop-mark">
        <LockGlyph size={14} aria-hidden="true" />
        {s.since === null ? t('so.stop.blocked') : t('so.stop.blockedSince', { date: formatDate(s.since) })}
      </span>
    ) : s.state === 'paused' && s.pausedTo !== null ? (
      <Status kind="warn" label={t('so.stop.pausedUntil', { date: formatDate(s.pausedTo) })} />
    ) : s.state === 'inactive' && s.activeUntil !== null ? (
      <Status kind="warn" label={t('so.stop.endedOn', { date: formatDate(s.activeUntil) })} />
    ) : null;
  if (draft && s.refused) return { mark, why: null, reason: null, holds: mayConfirm ? t('so.stop.noReasonHelps') : null, input: {} };
  if (!draft || !s.needsReason || !mayConfirm) return { mark, why: null, reason: null, holds: null, input: {} };

  const words = picked?.of === salesOrderId ? picked.words : null;
  const label = (code: string) => (KNOWN.has(code) ? t(`so.stop.reason.${code}`) : code);
  const why = (
    <>
      <div>
        <dt>{t('so.stop.why')}</dt>
        <dd>
          <Select
            className="so-stop-why"
            ariaLabel={t('so.stop.why')}
            placeholder={t('so.stop.pick')}
            noActiveWhileEmpty
            tickBefore
            popMinWidth={200}
            value={words ?? ''}
            options={s.reasons.map((code) => ({ value: label(code), label: label(code) }))}
            onChange={(chosen) => setPicked({ of: salesOrderId, words: chosen })}
          />
        </dd>
      </div>
      {s.overdue !== null && (
        <div>
          <dt>{t('so.stop.overdue')}</dt>
          <dd className="so-stop-sum t-num">{formatMoney(s.overdue.minor, s.overdue.currency)}</dd>
        </div>
      )}
    </>
  );
  return { mark, why, reason: words, holds: words === null ? t('so.stop.pickFirst') : null, input: words === null ? {} : { overrideCustomer: true, overrideReason: words } };
}
