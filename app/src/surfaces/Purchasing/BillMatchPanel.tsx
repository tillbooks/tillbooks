/**
 * The three-way match on the A17 vendor-bill detail (spec §6: the match panel is NOT a new screen), mounted with a
 * single line in A17's `BillEditor`. Since D236 (row ek-use-two-matches) it hosts I04's one `ThreeWayMatchPanel`
 * instead of running its own D02 `match_bill` flow, so the bill editor and the exceptions screen run the same
 * engine, the same tolerance and the same capability gates: the Override button follows
 * `purchasing.match_override` (ek-match-override, it had no check here before), the bill's supplier's orders are
 * offered to pick from (ek-match-po-pick), a saved match is shown and can be reversed (ek-match-saved), and the
 * pay-gate mark shows on the bill (ek-use-pay-gate). It posts nothing.
 */
import { ThreeWayMatchPanel } from '../ThreeWayMatch/ThreeWayMatchPanel';

export interface BillMatchPanelProps {
  billId: string;
  vendorId: string;
  /** Called after a match is recorded or reversed, so the bill detail can refresh. */
  onMatched?: () => void;
}

export function BillMatchPanel({ billId, vendorId, onMatched }: BillMatchPanelProps) {
  return <ThreeWayMatchPanel billId={billId} vendorId={vendorId} {...(onMatched !== undefined ? { onMatched } : {})} />;
}

export default BillMatchPanel;
