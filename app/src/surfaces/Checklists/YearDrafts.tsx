/**
 * What still waits in a year being closed (G22 §11.6, D334): one act per kind of record, its number on it, leading to the
 * list where it is booked or dropped. The refusal of the seal and the year's open point «Keine Entwürfe» show the same.
 */
import { Link } from 'react-router-dom';

import { useT } from '../../i18n';
import { YEAR_DRAFT_KINDS, type YearDraftKind, type YearDraftView } from './model';

/** An accrual or a provision is worked through in the month it is dated in, where its step lists the whole month. */
export const accrualMonth = (dated: string): string => `/abschluss?${new URLSearchParams({ period: dated.slice(0, 7), step: 'accruals' }).toString()}`;

const LIST_OF: Readonly<Record<YearDraftKind, string | ((dated: string) => string)>> = {
  journal_entry: '/journal?status=draft',
  accrual: accrualMonth,
  provision: accrualMonth,
  vendor_bill: '/bills?status=draft',
  vendor_credit: '/bills?tab=credits',
  expense_claim: '/personal?tab=claims',
  inventory_valuation_run: '/inventory-valuation-runs',
  stocktake_session: '/cycle-counts',
  cycle_count_session: '/cycle-counts',
  goods_receipt_doc: '/goods-receipts',
  goods_receipt_doc_line: '/goods-receipts',
  supplier_return: '/supplier-returns',
  landed_cost_voucher: '/landed-costs',
  reconciliation_match: '/attention',
  settlement_reading_row: '/umsatz',
  settlement_feed_event: '/umsatz',
};

/** Where a kind is worked through. */
export function yearDraftHref(waiting: Pick<YearDraftView, 'kind' | 'dated'>): string {
  const list = LIST_OF[waiting.kind];
  return typeof list === 'string' ? list : list(waiting.dated);
}

export function YearDrafts({ kinds }: { kinds: readonly YearDraftView[] }) {
  const t = useT();
  return (
    <>
      {YEAR_DRAFT_KINDS.flatMap((kind) => kinds.filter((k) => k.kind === kind)).map((k) => (
        <Link key={k.kind} className="btn btn--secondary btn--sm" to={yearDraftHref(k)}>
          {t(`checklists.yearDraft.${k.kind}`)} <span className="t-num">{k.count}</span>
        </Link>
      ))}
    </>
  );
}
