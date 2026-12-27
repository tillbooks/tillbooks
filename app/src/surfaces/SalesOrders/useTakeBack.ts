/**
 * What the page says after an order was confirmed, and the way back (US-D03.56, the owner's pick of 25.12.2026).
 *
 * The engine decides: it refuses as soon as anything followed the confirmation, and its reason is said in words. ONE KEY
 * PER CONFIRMATION, so a double click or a press after a lost answer takes it back once. The way back is offered again
 * only after a lost answer; a refusal would only be refused again.
 */
import { useCallback, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { refusalText } from '../../components/states';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import type { ToastState } from '../Agent/DecisionToast';

const FOLLOWED: ReadonlySet<unknown> = new Set(['delivery_note', 'invoice', 'purchase', 'accrual', 'remainder_closed', 'confirmation_paper']);

export function useTakeBack(workspaceId: string | null, onChanged: () => void) {
  const t = useT();
  const client = useClient();
  const [toast, setToast] = useState<ToastState | null>(null);
  const seq = useRef(0);
  const running = useRef(false);
  // The message outlives the drawing it was made in: it calls what the page holds now.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const done = useCallback(() => setToast(null), []);

  const confirmed = useCallback(
    (salesOrderId: string, reason: string | null) => {
      const say = (next: Omit<ToastState, 'id'>) => setToast({ id: (seq.current += 1), ...next });
      const idempotencyKey = crypto.randomUUID();
      const undo = { label: t('so.toast.undo'), run: () => void takeBack() };
      const takeBack = async () => {
        if (running.current || workspaceId === null) return;
        running.current = true;
        const { status, body } = await client.call('sales_order_unconfirm', { workspaceId, salesOrderId, idempotencyKey });
        running.current = false;
        if (!isErr(body)) say({ tone: 'success', message: t('so.toast.takenBack') });
        else if (body.error === 'transport_error' || status >= 500) return say({ tone: 'warn', message: t('so.toast.takeBackUnknown'), undo });
        else {
          const keys = { permission_denied: 'so.error.permissionDenied.write', ...(FOLLOWED.has(body.reason) ? { confirmation_followed: `so.toast.followed.${String(body.reason)}` } : {}) };
          say({ tone: 'warn', message: refusalText(t, body, { own: 'so.error', known: ['invalid_transition'], keys }) });
        }
        changed.current();
      };
      say({ tone: 'success', message: reason === null ? t('so.toast.confirmed') : t('so.toast.confirmedWhy', { reason }), undo });
    },
    [client, workspaceId, t],
  );

  return { toast, done, confirmed };
}
