/**
 * THE STATE OF AN OPENED BILL, AS ONE LINE (`payables.row_states = state_line`, the owner's pick of 26.12.2026 «One state
 * line, then your lines»): a draft, a hold, a payment run or a storno is one line on the columns of the list, with the one
 * act that ends it. After that act its place says what was done («✓ gebucht»), with «Rückgängig» where the engine has a way
 * back. What the page said about it before the press never stands beside what it is now.
 */
import type { ReactNode } from 'react';

import { contactHref, paymentRunHref } from '../../lib/addresses';
import { bookDayOf } from '../../lib/bookDay';
import { formatDate, useT } from '../../i18n';
import { VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { RowLine } from '../../components/RowLines';
import { OffButton } from '../OpenItems/OffButton';
import { amountText } from '../OpenItems/paySelection';
import { papersWords } from './BillPanel';
import { isDiscarded, ownHold, type BillRun } from './billRow';
import type { VendorBill } from './model';

const DoneGlyph = VOCABULARY.done.glyph;

/** «✓ gebucht»: what a press in this row did. */
export function Done({ children }: { children: ReactNode }) {
  return (
    <span className="row-line-ok">
      <DoneGlyph size={16} aria-hidden="true" />
      {children}
    </span>
  );
}

/** One act of a line: works, or off with its cause (a padlock when a right is missing). */
export function LineButton({ words, onPress, busy = false, brass = false, noRight, off }: { words: string; onPress: () => void; busy?: boolean; /** Only what posts. */ brass?: boolean; noRight?: string | undefined; off?: string | undefined }) {
  if (noRight !== undefined) return <OffButton label={words} reason={noRight} lock tall brass={brass} />;
  if (off !== undefined) return <OffButton label={words} reason={off} tall brass={brass} />;
  return (
    <button type="button" className={`btn ${brass ? 'btn--primary' : 'btn--secondary'}`} disabled={busy} aria-busy={busy || undefined} onClick={(event) => { if (event.detail <= 1) onPress(); }}>
      {words}
    </button>
  );
}

/** Something to know before the act, in the warning ink's glyph: a refusal, a changed bill, an account abroad. */
export function WarnLine({ text, act }: { text: ReactNode; act?: ReactNode }) {
  return (
    <RowLine
      className="row-line--warn"
      what={
        <span role={act === undefined ? 'note' : 'alert'}>
          <WarnTriangleGlyph size={16} aria-hidden="true" />
          {text}
        </span>
      }
      act={act}
    />
  );
}

export interface StateLineProps {
  bill: VendorBill;
  baseCurrency: string;
  canPost: boolean;
  canPay: boolean;
  busy: boolean;
  /** A seat's name, or null where nobody is known. */
  nameOf: (id: string | null | undefined) => string | null;
  /** To another page: «Zurück» finds the row open again. */
  onLeave: (href: string) => void;
}

/** An amount in another currency than the list's names it. */
const money = (minor: number, currency: string, base: string) => `${currency !== base ? `${currency} ` : ''}${amountText(minor)}`;

/** A draft: what was recorded, by whom, and «Buchen», or the step that comes before it. */
export function DraftLine({ bill, baseCurrency, canPost, busy, nameOf, onPost, onEdit }: StateLineProps & { onPost: () => void; onEdit: () => void }) {
  const t = useT();
  const work = bill.work ?? null;
  const by = nameOf(bill.createdBy);
  const twin = work?.sameNumber ?? null;
  const unpriced = work !== null && work.baseMinor === null && bill.currency !== baseCurrency;
  const lines = bill.lineCount ?? 0;
  const facts = [
    lines === 0 ? null : lines === 1 ? t('bills.lines.positionOne') : t('bills.lines.positions', { n: lines }),
    by === null ? null : t('bills.lines.by', { name: by }),
    twin === null ? null : t('bills.lines.twin', { number: twin.vendorReference ?? '' }),
    bill.rejectedReason ? t('bills.lines.sentBack', { reason: bill.rejectedReason }) : null,
  ].filter((x) => x !== null);
  const noRight = canPost ? undefined : t('bills.lines.noRightPost');
  return (
    <RowLine
      what={t('bills.lines.draft')}
      detail={facts.join(', ')}
      date={formatDate(bookDayOf(bill.createdAt))}
      amount={money(bill.grossMinor, bill.currency, baseCurrency)}
      act={
        work?.step === 'approve' ? (
          <LineButton words={t('bills.work.step.approve')} busy={busy} noRight={noRight} off={work.ownDraft ? t('bills.error.approvalByDrafter') : undefined} onPress={onEdit} />
        ) : unpriced ? (
          <LineButton words={t('bills.panel.rate')} busy={busy} noRight={noRight} onPress={onEdit} />
        ) : (
          // Two bills with one number: look at the other one first. The posting stays possible, it is no longer the obvious press.
          <LineButton words={t('bills.post')} busy={busy} brass={twin === null} noRight={noRight} onPress={onPost} />
        )
      }
    />
  );
}

/** A hold: who, why where a reason was given, since when. A paid bill has nothing left to release. */
export function HoldLine({ bill, canPay, busy, nameOf, onLeave, onRelease }: StateLineProps & { onRelease: () => void }) {
  const t = useT();
  const noRight = canPay ? undefined : t('bills.lines.noRightSetOff');
  const settled = bill.openMinor <= 0;
  if (!ownHold(bill) && bill.heldByPapers !== true) {
    // The supplier is on hold, not this bill: releasing it here would free every bill of the supplier.
    return <RowLine what={t('bills.lines.hold')} detail={t('bills.lines.vendorHeld')} act={<LineButton words={t('bills.lines.openVendor')} onPress={() => onLeave(contactHref(bill.vendorId, 'finance'))} />} />;
  }
  const papers = bill.heldByPapers === true;
  const who = papers ? null : nameOf(bill.heldBy);
  const why = papers || bill.holdReasonGiven === false ? null : (bill.holdReason ?? null);
  return (
    <RowLine
      what={t('bills.lines.hold')}
      detail={papers ? t('bills.lines.papers', { papers: papersWords(t, bill.papersOwed ?? []) }) : who !== null && why !== null ? t('bills.lines.heldBy', { name: who, reason: why }) : (who ?? why ?? '')}
      date={papers || bill.heldAt == null ? null : formatDate(bookDayOf(bill.heldAt))}
      act={settled ? undefined : <LineButton words={t('bills.lines.release')} busy={busy} noRight={noRight} onPress={onRelease} />}
    />
  );
}

/** A bill in a payment run: out of it while no file was made; with a file the run's own page asks first. */
export function InRunLine({ bill, run, canPay, busy, baseCurrency, nameOf, onLeave, onTakeOut }: StateLineProps & { run: BillRun | null; onTakeOut: (run: BillRun) => void }) {
  const t = useT();
  const by = nameOf(run?.createdBy);
  return (
    <RowLine
      what={t('bills.lines.run')}
      detail={by === null ? '' : t('bills.lines.runBy', { name: by })}
      date={run === null ? null : formatDate(run.date)}
      amount={run === null ? null : money(run.amountMinor, run.currency, baseCurrency)}
      act={
        run?.status === 'draft' ? (
          <LineButton words={t('bills.lines.takeOut')} busy={busy} noRight={canPay ? undefined : t('bills.lines.noRightSetOff')} onPress={() => onTakeOut(run)} />
        ) : (
          <LineButton words={t('bills.act.run')} onPress={() => onLeave(paymentRunHref(run?.id ?? (bill.liveBatchId as string)))} />
        )
      }
    />
  );
}

/** A bill that counts for nothing any more: thrown away as a draft, or taken back with a reversing entry. */
export function VoidLine({ bill, baseCurrency }: Pick<StateLineProps, 'bill' | 'baseCurrency'>) {
  const t = useT();
  if (isDiscarded(bill)) return <RowLine what={t('bills.lines.draft')} detail={t('bills.lines.discarded')} />;
  return (
    <RowLine
      what={t('bills.lines.bill')}
      detail={bill.voidReason ? t('bills.lines.voidedWhy', { reason: bill.voidReason }) : t('bills.lines.voided')}
      amount={money(bill.grossMinor, bill.currency, baseCurrency)}
    />
  );
}
