/**
 * UI pass 25.11.2026, area 7: the small signs of a bill row (overdue, held, in a payment run, corrected), glyphs with
 * their words on hover and as their accessible name, never a sentence on the row. Shared by both Kreditoren layouts.
 * The signs sit inside a row that is itself the control, so they are images, not buttons.
 */
import { useT } from '../../i18n';
import { CashOutGlyph, ClockGlyph, WarnTriangleGlyph } from '../../components/icons';
import type { StatusKind } from '../../components/Status';
import type { VendorBill } from './model';

/** The Status kind for a bill's display word (K-22). An open bill past its due date needs attention. */
export function billStatusKind(bill: VendorBill): StatusKind {
  if (bill.overdue && bill.openMinor > 0) return 'warn';
  switch (bill.displayStatus) {
    case 'paid':
      return 'success';
    case 'void':
      return 'inactive';
    case 'posted':
    case 'partly_paid':
      return 'pending';
    default:
      return 'neutral';
  }
}

function Sign({ words, tone, children }: { words: string; tone?: 'warn'; children: React.ReactNode }) {
  return (
    <span className={tone === 'warn' ? 'bill-sign bill-sign--warn' : 'bill-sign'} role="img" aria-label={words} title={words}>
      {children}
    </span>
  );
}

export function BillSigns({ bill }: { bill: VendorBill }) {
  const t = useT();
  const overdue = bill.status === 'posted' && bill.overdue && bill.openMinor > 0;
  const held = bill.holdReason != null && bill.holdReason !== '';
  const inRun = bill.liveBatchId != null && bill.status === 'posted';
  if (!overdue && !held && !inRun && bill.corrected !== true) return null;
  return (
    <span className="bill-signs">
      {overdue && (
        <Sign words={t('bills.overdueDays', { n: bill.daysOverdue })} tone="warn">
          <ClockGlyph size={14} />
        </Sign>
      )}
      {held && (
        <Sign words={t('bills.panel.held', { reason: bill.holdReason ?? '' })} tone="warn">
          <WarnTriangleGlyph size={14} />
        </Sign>
      )}
      {inRun && (
        <Sign words={t('bills.inRun')}>
          <CashOutGlyph size={14} />
        </Sign>
      )}
      {bill.corrected === true && <span className="bills-inrun">{t('bills.fix.corrected')}</span>}
    </span>
  );
}
