/**
 * D236 ek-lc-from-bill: "Einstandskosten erfassen" on a posted supplier bill. The forwarder's or carrier's
 * bill opens the landed-cost voucher form with the bill picked (`/landed-costs?fromBill=<id>`), so its amount,
 * currency and rate fill the first cost line and the bill is linked (`sourceBillIds`). A seam, not a change
 * to the bill engine: the bill editor (area 07) mounts this one icon and nothing else.
 *
 * Shown for a posted bill only (the voucher validates a posted bill of the same supplier) and only to a
 * person who may write landed costs; the engine's `procurement.landed_cost` gate stays the real one.
 */
import { useNavigate } from 'react-router-dom';

import { IconButton } from '../../components/IconButton';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useT } from '../../i18n';

export interface LandedCostFromBillProps {
  billId: string;
  status: string;
  /** The bill's own reference, the tooltip's second line. */
  reference?: string | null;
}

export function LandedCostFromBill({ billId, status, reference }: LandedCostFromBillProps) {
  const t = useT();
  const navigate = useNavigate();
  const { can } = useCapabilities();
  if (status !== 'posted' || !can(CAP.procurementLandedCost)) return null;
  return (
    <IconButton
      icon="split"
      small
      name={t('landedCosts.fromBill.name')}
      context={reference !== undefined && reference !== null && reference !== '' ? reference : t('landedCosts.fromBill.context')}
      onClick={() => navigate(`/landed-costs?fromBill=${encodeURIComponent(billId)}`)}
    />
  );
}
