/**
 * UI pass 25.11.2026, area 7: the small signs of a bill row (overdue, held, in a payment run, corrected), glyphs with
 * their words on hover and as their accessible name, never a sentence on the row. Shared by both Kreditoren layouts.
 * The signs sit inside a row that is itself the control, so they are images, not buttons.
 */
import { formatDate, useT } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { CashOutGlyph, ClockGlyph, WarnTriangleGlyph } from '../../components/icons';
import type { StatusKind } from '../../components/Status';
import { LockGlyph } from '../../components/states/glyphs';
import { VOCABULARY } from '../../components/icons';
import { billState, isDiscarded, type BillRun } from './billRow';
import type { VendorBill } from './model';

const DoneGlyph = VOCABULARY.done.glyph;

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
        <Sign words={bill.holdReasonGiven === false ? t('bills.work.step.held') : t('bills.panel.held', { reason: bill.holdReason ?? '' })} tone="warn">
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

/** The day without its year, in the person's own order: «29.12.». */
const shortDay = (iso: string): string => formatDate(iso).replace(/[-/]?\d{4}[-/]?/, '');

/**
 * THE STATE OF A BILL IN ONE PLAIN WORD, for the list whose opened row is lines (`payables.row_states = state_line`): the
 * same state the opened row says as its line, so the two never disagree. Only a hold carries a sign, in the warning ink,
 * and says who, why and since when; a settled bill its tick.
 */
export function BillWord({ bill, run, nameOf }: { bill: VendorBill; run: BillRun | null; nameOf: (id: string | null | undefined) => string | null }) {
  const t = useT();
  const state = billState(bill);
  const corrected = bill.corrected === true && <span className="bills-inrun">{t('bills.fix.corrected')}</span>;
  if (state === 'draft') return <span>{t('bills.status.draft')}</span>;
  if (state === 'void') return <span>{t(isDiscarded(bill) ? 'bills.word.discarded' : 'bills.status.void')}</span>;
  if (bill.openMinor <= 0) {
    return (
      <span className="bills-word">
        <DoneGlyph size={16} aria-hidden="true" className="bills-word-done" />
        {t('bills.word.paid')}
        {corrected}
      </span>
    );
  }
  if (state === 'held') {
    const who = nameOf(bill.heldBy);
    const why = bill.holdReasonGiven === false ? null : (bill.holdReason ?? null);
    const words = who !== null && why !== null ? t('bills.lines.heldBy', { name: who, reason: why }) : (who ?? why ?? t('bills.lines.vendorHeld'));
    return (
      <span className="bills-word" title={bill.heldAt == null ? words : t('bills.word.why', { who: words, day: formatDate(bookDayOf(bill.heldAt)) })}>
        <LockGlyph size={16} aria-hidden="true" className="bills-word-held" />
        {t('bills.word.held')}
      </span>
    );
  }
  const word =
    state === 'run'
      ? run === null
        ? t('bills.word.run')
        : t('bills.word.runOn', { day: shortDay(run.date) })
      : bill.displayStatus === 'partly_paid'
        ? t('bills.status.partly_paid')
        : t(bill.overdue ? 'bills.word.overdue' : 'bills.word.open');
  return (
    <span className="bills-word">
      {word}
      {corrected}
    </span>
  );
}
