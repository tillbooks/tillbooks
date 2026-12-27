/**
 * A03 §3b (`vat-warn`): the one line that says a booking went into a VAT return that is ready, whatever page made it. It
 * stays until it is closed (news is not an undo), and its door is the return itself, whose export step stands open again.
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useT } from '../i18n';
import { onReadyReturn, type ReadyReturnNotice } from '../lib/readyReturn';
import { periodTitle } from '../lib/vatPeriodLabel';
import { DecisionToast, type ToastState } from '../surfaces/Agent/DecisionToast';

export function ReadyReturnToast() {
  const t = useT();
  const navigate = useNavigate();
  const [shown, setShown] = useState<{ id: number; notice: ReadyReturnNotice } | null>(null);
  useEffect(() => onReadyReturn((notices) => setShown((last) => ({ id: (last?.id ?? 0) + 1, notice: notices[notices.length - 1]! }))), []);
  const close = useCallback(() => setShown(null), []);
  const toast: ToastState | null =
    shown === null
      ? null
      : {
          id: shown.id,
          tone: 'warn',
          stays: true,
          message: t(`states.vatReady.${shown.notice.by}`, { period: periodTitle(shown.notice.period) }),
          undo: {
            label: t('states.vatReady.open'),
            run: () => {
              close();
              navigate(`/mwst?period=${encodeURIComponent(shown.notice.period)}`);
            },
          },
        };
  return <DecisionToast toast={toast} onDone={close} />;
}
