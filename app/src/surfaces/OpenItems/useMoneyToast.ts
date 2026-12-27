/**
 * What the page says after money moved, and the way back (`open-items-2`: book at once, undo after).
 *
 * «Stornieren» is `reverse_payment`: a reversing entry, never a deletion, and the engine refuses it where a period is
 * closed or a refund stands on the payment. ONE KEY PER PAYMENT, so a double click or a press after a lost answer
 * reverses once; a payment the engine already knows as reversed is the wish fulfilled.
 *
 * AN ASSIGNED CREDIT HAS NO «STORNIEREN»: the engine has no act that takes only the assignment back, and reversing the
 * whole receipt from here would undo more than the person did.
 */
import { useCallback, useRef, useState } from 'react';

import { formatMoney, useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import type { ToastState } from '../Agent/DecisionToast';
import { reversePaymentRequest } from '../Payments/intent';
import type { AssignedCredit } from './PayBlock';
import type { BookedPayment } from './PayLine';
import { amountText } from './paySelection';

export function useMoneyToast(workspaceId: string | null, onChanged: () => void) {
  const t = useT();
  const client = useClient();
  const [toast, setToast] = useState<ToastState | null>(null);
  const seq = useRef(0);
  const reversing = useRef(false);
  const say = useCallback((next: Omit<ToastState, 'id'>) => setToast({ id: (seq.current += 1), ...next }), []);
  const done = useCallback(() => setToast(null), []);

  const booked = useCallback(
    (payment: BookedPayment) => {
      const idempotencyKey = crypto.randomUUID();
      const undo = { label: t('openItems.pay.reverse'), run: () => void reverse() };
      const reverse = async () => {
        if (reversing.current || workspaceId === null) return;
        reversing.current = true;
        const response = await client.call('reverse_payment', reversePaymentRequest({ workspaceId, paymentId: payment.paymentId, idempotencyKey }));
        reversing.current = false;
        if (!isErr(response.body) || response.body.error === 'already_reversed') {
          say({ tone: 'success', message: t('openItems.pay.reversed') });
          onChanged();
          return;
        }
        const lost = response.body.error === 'transport_error' || response.status >= 500;
        // A payment that settles a bank line is taken back there (`owned_by`); a second press here could not help.
        const bank = response.body.error === 'owned_by';
        say({ tone: 'warn', message: t(lost ? 'openItems.pay.reversalUnknown' : bank ? 'openItems.pay.notReversedBank' : 'openItems.pay.notReversed'), ...(bank ? {} : { undo }) });
      };
      const rest = (minor: number) => (payment.owedCurrency === undefined ? amountText(minor) : formatMoney(minor, payment.owedCurrency));
      const words = [
        t(payment.late ? 'openItems.pay.bookedLate' : 'openItems.pay.booked', { amount: formatMoney(payment.amountMinor, payment.currency) }),
        ...((payment.owedAfterMinor ?? 0) > 0 ? [t('openItems.pay.left', { amount: rest(payment.owedAfterMinor as number) })] : []),
        ...((payment.creditMinor ?? 0) > 0 ? [t('openItems.pay.credit', { amount: rest(payment.creditMinor as number) })] : []),
      ];
      say({ tone: 'success', message: words.join(', '), undo });
    },
    [client, workspaceId, onChanged, say, t],
  );

  const assigned = useCallback(
    (credit: AssignedCredit) =>
      say({
        tone: 'success',
        message: [t('openItems.pay.assigned', { amount: formatMoney(credit.amountMinor, credit.currency) }), ...((credit.owedAfterMinor ?? 0) > 0 ? [t('openItems.pay.left', { amount: amountText(credit.owedAfterMinor as number) })] : [])].join(', '),
      }),
    [say, t],
  );

  return { toast, done, say, booked, assigned };
}
