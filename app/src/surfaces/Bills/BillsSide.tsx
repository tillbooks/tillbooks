/**
 * UI pass 25.11.2026, area 7, layout C "Liste und Rechnung nebeneinander" (`payables.page_layout` = `side`): the bills
 * on the left as one button each (supplier and open amount, under them the number, the due date and the signs), the
 * chosen bill on the right with its original beside the facts, the booking and the acts (the shared `BillPanel`).
 * With no bill chosen the right side shows the aging tiles. On a narrow window the two stack, the bill under the list.
 *
 * The rows are the same answer layout A lists (the engine's search, filters and view); only the drawing differs.
 */
import type { ReactNode } from 'react';

import { useT, formatDate, formatMoney } from '../../i18n';
import { BelegPreview } from '../../components/BelegPreview';
import { Status } from '../../components/Status';
import { Skeleton } from '../../components/states';
import { BillSigns, billStatusKind } from './BillSigns';
import { BillPanel, useBillFiles, type BillPanelProps } from './BillPanel';
import { billOnDay, changedSince, type VendorBill } from './model';

/** The 40-row window of the side list (the mockup's "40 Zeilen"); the rest waits behind "Weitere zeigen". */
export const SIDE_PAGE = 40;

function SidePane({ bill, ...rest }: Omit<BillPanelProps, 'showOriginalToggle'>) {
  const t = useT();
  const files = useBillFiles(rest.workspaceId, bill.id, true);
  return (
    <div className="bills-side-pane" aria-label={t('bills.side.pane', { row: bill.vendorReference ?? bill.vendorName ?? '' })} role="region">
      <div className="bills-side-paper">
        {files === null ? (
          <Skeleton rows={4} />
        ) : (
          <BelegPreview workspaceId={rest.workspaceId} files={files} title={t('bills.panel.original')} compact />
        )}
      </div>
      <div className="bills-side-body">
        <div className="bills-side-head">
          <b>{bill.entryNumber ?? bill.vendorReference ?? t('bills.noReference')}</b>
          <Status kind={billStatusKind(billOnDay(bill))} label={t(`bills.status.${billOnDay(bill).displayStatus}`)} />
        </div>
        <BillPanel bill={bill} {...rest} showOriginalToggle={false} />
      </div>
    </div>
  );
}

export function BillsSide({
  bills,
  loading,
  selectedId,
  onSelect,
  limit,
  onMore,
  empty,
  idle,
  panel,
}: {
  /** The bills as the engine answered them; on a past day the rows show the day, the pane acts on today's bill. */
  bills: readonly VendorBill[];
  loading: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  limit: number;
  onMore: () => void;
  /** The empty state when the answer holds no bill. */
  empty: ReactNode;
  /** What the right side shows with no bill chosen (the aging tiles). */
  idle: ReactNode;
  panel: Omit<BillPanelProps, 'bill' | 'showOriginalToggle'>;
}) {
  const t = useT();
  const selected = bills.find((b) => b.id === selectedId) ?? null;
  const visible = bills.slice(0, Math.max(limit, selected === null ? 0 : bills.indexOf(selected) + 1));
  return (
    <div className="bills-side">
      <div className="bills-side-list">
        {loading ? (
          <Skeleton rows={6} />
        ) : bills.length === 0 ? (
          empty
        ) : (
          <ul aria-label={t('bills.list.caption')}>
            {visible.map((bill) => ({ bill, shown: billOnDay(bill) })).map(({ bill, shown }) => (
              <li key={bill.id}>
                <button
                  type="button"
                  className={bill.id === selectedId ? 'bills-side-row bills-side-row--on' : 'bills-side-row'}
                  aria-pressed={bill.id === selectedId}
                  aria-label={t('bills.rowOpen', { row: bill.vendorReference ?? t('bills.noReference') })}
                  onClick={() => onSelect(bill.id === selectedId ? null : bill.id)}
                >
                  <span className="bills-side-vendor">{bill.vendorName ?? t('bills.unknownVendor')}</span>
                  <span className="t-num">{formatMoney(shown.status === 'posted' ? shown.openMinor : shown.grossMinor, bill.currency)}</span>
                  <span className="bills-side-sub">
                    {bill.entryNumber !== null && <span>{bill.entryNumber}</span>}
                    {bill.dueDate !== null && <span>{formatDate(bill.dueDate)}</span>}
                    {changedSince(bill) && <span className="t-num">{t('bills.openToday', { amount: formatMoney(bill.openMinor, bill.currency) })}</span>}
                    <BillSigns bill={shown} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {!loading && bills.length > visible.length && (
          <button type="button" className="btn btn--ghost btn--sm" onClick={onMore}>
            {t('bills.side.more', { n: bills.length - visible.length })}
          </button>
        )}
      </div>
      {selected !== null ? <SidePane bill={selected} {...panel} /> : <div className="bills-side-idle">{idle}</div>}
    </div>
  );
}
