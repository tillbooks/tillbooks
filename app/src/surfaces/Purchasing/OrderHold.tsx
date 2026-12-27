/**
 * D353 (D02 §7g): an order on hold, in words, with the one act that ends it. The engine refuses what a held order may
 * not do; this file only says so and offers `po_hold` and `po_release`.
 */
import { useState } from 'react';

import { formatDate, useT } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { Field } from '../../components/Field';
import { Status } from '../../components/Status';

export interface OrderHoldInfo {
  reason: string | null;
  since: string | null;
  by: string | null;
  stopsReceipts: boolean;
}

/** The mark beside the order's status. */
export function HoldMark({ hold }: { hold: OrderHoldInfo | null | undefined }) {
  const t = useT();
  return hold ? <Status kind="warn" label={t('po.hold.mark')} /> : null;
}

/** The reason and since when, with the release beside it. */
export function HoldNotice({ hold, onRelease }: { hold: OrderHoldInfo | null | undefined; onRelease?: () => void }) {
  const t = useT();
  if (!hold) return null;
  const since = hold.since === null ? '' : formatDate(bookDayOf(hold.since));
  return (
    <div className="po-hold" role="status">
      <Status kind="warn" label={t('po.hold.said', { day: since, reason: hold.reason ?? '' })} />
      {onRelease !== undefined && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onRelease}>
          {t('po.hold.release')}
        </button>
      )}
    </div>
  );
}

/** The reason a hold needs, asked where the order is open. */
export function HoldForm({ onHold, onClose }: { onHold: (reason: string) => void; onClose: () => void }) {
  const t = useT();
  const [reason, setReason] = useState('');
  return (
    <form
      className="po-cancel"
      aria-label={t('po.hold.hold')}
      onSubmit={(e) => {
        e.preventDefault();
        if (reason.trim() !== '') onHold(reason.trim());
      }}
    >
      <Field label={t('po.hold.reason')} size="full">
        <input className="field" type="text" required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <span className="po-acts">
        <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>
          {t('po.action.back')}
        </button>
        <button type="submit" className="btn btn--secondary btn--sm" disabled={reason.trim() === ''}>
          {t('po.hold.hold')}
        </button>
      </span>
    </form>
  );
}
