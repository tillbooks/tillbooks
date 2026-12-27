/**
 * UI pass 25.11.2026, area 7: ONE BILL, OPENED. The body both Kreditoren layouts show: under its row in layout A
 * "Liste mit Zeile" (the owner's pick), beside the original in layout C "Liste und Rechnung nebeneinander"
 * (`payables.page_layout`). The head facts, the notes that need the person (a hold, a rejection, a storno), the
 * booking in Soll and Haben, and the acts.
 *
 * EVERY FIGURE IS THE ENGINE'S. The booking lines are the bill's own `netMinor`, `taxAmountMinor`, `payableMinor`,
 * `retentionMinor` and `grossMinor` (their base twins for a foreign bill), printed as sent; nothing is added up here.
 *
 * THE ACTS ARE THE ENGINE'S VERBS, called as they are. "Buchen" (`post_vendor_bill`) is the one brass button and the
 * one posting click; a draft above the approval threshold is refused `needs_approval` by the engine, and the panel
 * then opens the editor, where the second person's "Freigeben und buchen" lives. "Sperren" asks its reason in place
 * (`set_vendor_bill_hold`), "Sperre aufheben" frees it. Paying goes to the run (`/creditor-payments`) or, for one
 * bill by hand, to A14's matcher; both are quiet. Everything else is in the editor, one icon away.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { billHref, contactHref, payBillHref, paymentRunHref } from '../../lib/addresses';
import { useT, formatDate, formatMoney } from '../../i18n';
import { BelegPreview } from '../../components/BelegPreview';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { ErrorBanner, refusalText } from '../../components/states';
import { WarnTriangleGlyph } from '../../components/icons';
import { parseFiles } from '../Files/model';
import { OwnRecordFields } from '../Customization/OwnRecordFields';
import { amountText } from '../OpenItems/paySelection';
import { parseBill, type VendorBill } from './model';
import { BillPartsTable } from './BillParts';
import { useBillPanelActs } from './useBillPanelActs';
import { useTypoLine } from './billTypo';

export interface BillPanelProps {
  bill: VendorBill;
  workspaceId: string;
  baseCurrency: string;
  canPost: boolean;
  canPay: boolean;
  /** Open the bill in the editor (all of its verbs, the history). */
  /** `leftBehind`: what a correction could not take along to the draft it opens (D340). */
  onEdit: (bill: VendorBill, leftBehind?: readonly string[]) => void;
  /** One bill paid by hand: A14's matcher, seeded (D113). */
  onPay: (bill: VendorBill) => void;
  /** "Gutschrift erfassen" for this bill (A49). */
  onCredit: (billId: string) => void;
  /** The other bill with the same number (only where the list says it, «Nach Arbeit»). */
  onOpenOther?: (billId: string) => void;
  /** A write landed: the list is read again. */
  onChanged: (billId: string) => void;
  /** Layout A shows the original behind an icon; layout C draws it beside the panel itself. */
  showOriginalToggle?: boolean;
  /** The past day the list shows, or null: the panel then names both open amounts; its acts are always today's. */
  day?: string | null;
}

/** The files linked to the bill (its Beleg), read when asked. Null while unread, [] when none. */
export function useBillFiles(workspaceId: string, billId: string, enabled: boolean): { fileId: string; filename: string }[] | null {
  const client = useClient();
  const [files, setFiles] = useState<{ billId: string; list: { fileId: string; filename: string }[] } | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void client.call('files_list_linked', { workspaceId, entityKind: 'vendor_bill', entityId: billId }).then((response) => {
      if (!live) return;
      const parsed = isErr(response.body) ? null : parseFiles(response.body);
      setFiles({ billId, list: (parsed ?? []).map((f) => ({ fileId: f.id, filename: f.filename })) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, billId, enabled]);
  return files !== null && files.billId === billId ? files.list : null;
}

type Words = (key: string, vars?: Record<string, string | number>) => string;

export interface BookingRow {
  account: string;
  /** Null: the other side. A string is a figure in another currency than the booking's, said with it. */
  debit: number | null;
  credit: number | string | null;
}

/** The booking of the bill, row by row: the engine's figures in the posting currency, nothing added up here. */
export function bookingRows(t: Words, bill: VendorBill, baseCurrency: string): { currency: string; rows: BookingRow[]; grossMinor: number } {
  const foreign = bill.currency !== baseCurrency && bill.baseGrossMinor !== null;
  const currency = foreign ? baseCurrency : bill.currency;
  const net = foreign ? (bill.baseNetMinor ?? bill.netMinor) : bill.netMinor;
  const tax = foreign ? (bill.baseTaxMinor ?? bill.taxAmountMinor) : bill.taxAmountMinor;
  const gross = foreign ? (bill.baseGrossMinor ?? bill.grossMinor) : bill.grossMinor;
  const payable = foreign ? (bill.basePayableMinor ?? bill.payableMinor) : bill.payableMinor;
  const expense = [bill.expenseAccountNumber, bill.expenseAccountName].filter((x) => x !== null && x !== '').join(' ');
  return {
    currency,
    grossMinor: gross,
    rows: [
      { account: expense, debit: net, credit: null },
      ...(tax !== 0 ? [{ account: t('bills.panel.inputVat', { code: bill.taxCode ?? '' }), debit: tax, credit: null }] : []),
      { account: t('bills.panel.payables'), debit: null, credit: payable },
      ...(bill.retentionMinor > 0 ? [{ account: t('bills.panel.retention'), debit: null, credit: bill.currency === currency ? bill.retentionMinor : formatMoney(bill.retentionMinor, bill.currency) }] : []),
    ],
  };
}

/** The booking of the bill in Soll and Haben, the engine's figures in the posting currency. */
export function BillBooking({ bill, baseCurrency }: { bill: VendorBill; baseCurrency: string }) {
  const t = useT();
  const { currency, rows, grossMinor } = bookingRows(t, bill, baseCurrency);
  return (
    <div className="bill-booking" role="table" aria-label={bill.status === 'draft' ? t('bills.panel.bookingPlanned') : t('bills.panel.booking')}>
      <div role="row" className="bill-booking-head">
        <span role="columnheader">{t('bills.panel.account')}</span>
        <span role="columnheader" className="t-num">
          {t('bills.panel.debit')} {currency}
        </span>
        <span role="columnheader" className="t-num">
          {t('bills.panel.credit')} {currency}
        </span>
      </div>
      {rows.map((row, i) => (
        <div role="row" key={i}>
          <span role="cell" className="bill-booking-acc" {...(i === 0 ? { title: row.account } : {})}>
            {row.account}
          </span>
          {row.debit === null ? <span role="cell" /> : <span role="cell" className="t-num">{amountText(row.debit)}</span>}
          {row.credit === null ? <span role="cell" /> : <span role="cell" className="t-num">{typeof row.credit === 'string' ? row.credit : amountText(row.credit)}</span>}
        </div>
      ))}
      <div role="row" className="bill-booking-sum">
        <span role="cell">{t('bills.panel.total')}</span>
        <span role="cell" className="t-num">
          {amountText(grossMinor)}
        </span>
        <span role="cell" className="t-num">
          {amountText(grossMinor)}
        </span>
      </div>
    </div>
  );
}

/** The head facts as a row of small word-over-figure pairs. */
export function BillFacts({ bill, workspaceId, baseCurrency, day, skip }: { bill: VendorBill; workspaceId: string; baseCurrency: string; day: string | null; /** Facts the row above already says: `vendor`, `due`, `number`. */ skip?: ReadonlySet<string> }) {
  const t = useT();
  const client = useClient();
  const other = bill.replacedByBillId ?? bill.replacesBillId;
  // Both bills carry the supplier's reference, so the other one is named by its own Beleg-Nr.
  const [otherNumber, setOtherNumber] = useState<string | null>(null);
  useEffect(() => {
    setOtherNumber(null);
    if (other === undefined) return undefined;
    let live = true;
    void client.call('get_vendor_bill', { workspaceId, vendorBillId: other }).then((response) => {
      const read = isErr(response.body) ? null : parseBill((response.body as { vendorBill?: unknown }).vendorBill);
      if (live) setOtherNumber(read?.entryNumber ?? null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, other]);
  // Due in parts: the day alone would read as if the whole amount were due then.
  const nextPart = bill.parts?.find((p) => p.openMinor > 0);
  const facts: [string, ReactNode][] = [
    ...(skip?.has('vendor') ? [] : [[t('bills.vendor'), bill.vendorName ?? t('bills.unknownVendor')] as [string, ReactNode]]),
    [t('bills.column.billDate'), formatDate(bill.billDate)],
    // Due in parts is never left out: the day alone in the row would read as if the whole amount were due then.
    ...(skip?.has('due') && nextPart === undefined ? [] : [[t('bills.dueDate'), nextPart !== undefined ? `${formatDate(nextPart.dueDate)}: ${formatMoney(nextPart.openMinor, bill.currency)}` : bill.dueDate === null ? t('bills.noDueDate') : formatDate(bill.dueDate)] as [string, ReactNode]]),
    [
      t('bills.panel.amount'),
      bill.currency !== baseCurrency && bill.baseGrossMinor !== null && bill.fxRate !== null
        ? t('bills.panel.amountFx', {
            amount: formatMoney(bill.grossMinor, bill.currency),
            rate: bill.fxRate,
            base: formatMoney(bill.baseGrossMinor, baseCurrency),
          })
        : formatMoney(bill.grossMinor, bill.currency),
    ],
  ];
  const base = bill.work?.baseMinor ?? null;
  if (bill.status === 'draft' && bill.currency !== baseCurrency && base !== null) facts.push([t('bills.panel.amountBase', { currency: baseCurrency }), formatMoney(base, baseCurrency)]);
  if (day !== null && bill.onDay != null) {
    // A list of a past day: what was open on it, and what is open (and can be paid) today.
    facts.push([t('bills.column.openOn', { date: formatDate(day) }), formatMoney(bill.onDay.openMinor, bill.currency)]);
    facts.push([t('bills.column.openToday'), formatMoney(bill.openMinor, bill.currency)]);
  } else if (bill.status === 'posted' && bill.paidMinor !== 0) facts.push([t('bills.column.open'), formatMoney(bill.openMinor, bill.currency)]);
  if (bill.entryNumber !== null && !skip?.has('number')) facts.push([t('bills.panel.number'), bill.entryNumber]);
  if (bill.vendorReference !== null) facts.push([t('bills.column.vendorReference'), bill.vendorReference]);
  if (bill.paymentReference != null && bill.paymentReference !== '') facts.push([t('bills.panel.paymentReference'), bill.paymentReference]);
  if (bill.title !== null && bill.title !== '') facts.push([t('bills.panel.title'), bill.title]);
  if (other !== undefined) {
    facts.push([
      t(bill.replacedByBillId !== undefined ? 'bills.panel.replacedBy' : 'bills.panel.replaces'),
      <Link key="other" className="link-inline" to={billHref(other)}>
        {otherNumber ?? t('bills.panel.open')}
      </Link>,
    ]);
  }
  return (
    <dl className="bill-facts">
      {facts.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Note({ text, vendorId, children }: { text: string; /** Leads to «Finanzen» of this supplier, where what the note names is put right. */ vendorId?: string; children?: ReactNode }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <p className="bill-note" role="note">
      <WarnTriangleGlyph size={16} />
      <span>
        {text} {children}
      </span>
      {vendorId !== undefined && (
        <IconButton icon="open" small name={t('bills.panel.toVendor')} context="" onClick={() => navigate(contactHref(vendorId, 'finance'))} />
      )}
    </p>
  );
}

/** What is owed, by name; a paper that ran out says when. */
export function papersWords(t: (key: string, vars?: Record<string, string | number>) => string, owed: readonly { name: string; validUntil: string | null }[]): string {
  return owed.map((p) => (p.validUntil === null ? p.name : t('bills.panel.paperExpired', { name: p.name, date: formatDate(p.validUntil) }))).join(', ');
}

/**
 * What needs the person before they act: a hold, papers owed, an account abroad, a rejection, a storno, a value that looks
 * mistyped, a second bill with the same number, a missing rate. The same notes in both forms of the opened row.
 */
export function BillNotes({ bill, baseCurrency, onOpenOther, heldElsewhere = false }: { bill: VendorBill; baseCurrency: string; onOpenOther?: (billId: string) => void; /** The hold has a line of its own with its act. */ heldElsewhere?: boolean }) {
  const t = useT();
  const typoLine = useTypoLine();
  const held = bill.holdReason != null && bill.holdReason !== '';
  const byPapers = bill.heldByPapers === true;
  const draft = bill.status === 'draft' ? (bill.work ?? null) : null;
  const twin = draft?.sameNumber ?? null;
  const unpriced = draft !== null && draft.baseMinor === null && bill.currency !== baseCurrency;
  return (
    <div className="bill-notes">
      {held && !byPapers && !heldElsewhere && <Note text={bill.holdReasonGiven === false ? t('bills.work.step.held') : t('bills.panel.held', { reason: bill.holdReason ?? '' })} />}
      {(bill.papersOwed ?? []).length > 0 && (
        <Note text={t(byPapers ? 'bills.panel.papersHold' : 'bills.panel.papersOwed', { papers: papersWords(t, bill.papersOwed ?? []) })} vendorId={bill.vendorId} />
      )}
      {bill.accountAbroad !== undefined && <Note text={t('bills.panel.accountAbroad', { country: bill.accountAbroad })} vendorId={bill.vendorId} />}
      {bill.rejectedReason != null && bill.rejectedReason !== '' && <Note text={t('bills.panel.rejected', { reason: bill.rejectedReason })} />}
      {bill.status === 'void' && bill.voidReason !== null && bill.voidReason !== '' && <Note text={t('bills.panel.voided', { reason: bill.voidReason })} />}
      {(bill.unusualValues ?? []).map((u) => <Note key={u.field} text={typoLine(u)} />)}
      {twin !== null && (
        <Note text={t('bills.panel.twin')}>
          <button type="button" className="bills-left-open" onClick={() => onOpenOther?.(twin.vendorBillId)}>
            {t('bills.panel.twinOpen', { number: twin.vendorReference ?? '' })}
          </button>
        </Note>
      )}
      {unpriced && <Note text={t('bills.panel.rateNote', { currency: baseCurrency })} />}
    </div>
  );
}

export function BillPanel({ bill, workspaceId, baseCurrency, canPost, canPay, onEdit, onPay, onCredit, onOpenOther, onChanged, showOriginalToggle = true, day = null }: BillPanelProps) {
  const t = useT();
  const navigate = useNavigate();
  const [originalOpen, setOriginalOpen] = useState(false);
  const files = useBillFiles(workspaceId, bill.id, showOriginalToggle && originalOpen);
  const { busy, failure, held, byPapers, payable, run, draft, twin, unpriced, more, forms, holdOpen, partsOpen, post, release, openHold } = useBillPanelActs({ bill, workspaceId, baseCurrency, canPost, canPay, onEdit, onPay, onCredit, onChanged });

  return (
    <div className="bill-panel" data-bill={bill.id}>
      <BillFacts bill={bill} workspaceId={workspaceId} baseCurrency={baseCurrency} day={day} />
      <BillNotes bill={bill} baseCurrency={baseCurrency} {...(onOpenOther === undefined ? {} : { onOpenOther })} />
      {bill.note !== null && bill.note !== '' && <p className="bill-panel-memo">{bill.note}</p>}

      {(bill.parts ?? []).length > 0 && !partsOpen && <BillPartsTable bill={bill} />}
      <OwnRecordFields workspaceId={workspaceId} entityKind="vendor_bill" entityId={bill.id} />

      <BillBooking bill={bill} baseCurrency={baseCurrency} />

      {failure !== null && (
        <ErrorBanner
          error={failure}
          message={failure.error === 'approval_version_mismatch' ? t('bills.error.approvalVersionMismatch') : failure.reason === 'bill_of_an_order' ? t('bills.kerr.billOfOrder') : refusalText(t, failure)}
        />
      )}

      {forms}

      <div className="bill-panel-acts">
        {/* Above the threshold a second person approves it, in the editor; who entered it reads why it is not them. */}
        {bill.work?.step === 'approve' && (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy || !canPost || bill.work.ownDraft}
            title={bill.work.ownDraft ? t('bills.error.approvalByDrafter') : !canPost ? t('bills.requiresBookkeeper') : undefined}
            onClick={() => onEdit(bill)}
          >
            {t('bills.work.step.approve')}
          </button>
        )}
        {unpriced && draft?.step !== 'approve' && (
          <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !canPost} title={!canPost ? t('bills.requiresBookkeeper') : undefined} onClick={() => onEdit(bill)}>
            {t('bills.panel.rate')}
          </button>
        )}
        {bill.status === 'draft' && !unpriced && bill.work?.step !== 'approve' && (
          <button
            type="button"
            className={`btn ${twin === null ? 'btn--primary' : 'btn--secondary'} btn--sm`}
            disabled={busy || !canPost}
            title={!canPost ? t('bills.requiresBookkeeper') : undefined}
            onClick={() => post()}
          >
            {t('bills.post')}
          </button>
        )}
        {bill.status === 'posted' && held && !(byPapers && holdOpen) && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy || !canPay}
            title={!canPay ? t('bills.needsPayRight') : undefined}
            onClick={() => release()}
          >
            {t(byPapers ? 'bills.panel.waive' : 'bills.panel.release')}
          </button>
        )}
        {payable && !held && (
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => navigate(run === null ? payBillHref(bill.id) : paymentRunHref(run))}
            >
              {run === null ? t('bills.panel.toRun') : t('bills.openRun')}
            </button>
            {!holdOpen && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !canPay} title={!canPay ? t('bills.needsPayRight') : undefined} onClick={openHold}>
                {t('bills.panel.hold')}
              </button>
            )}
          </>
        )}
        <span className="bill-panel-icons">
          {showOriginalToggle && (
            <IconButton
              icon="attach"
              small
              name={originalOpen ? t('bills.panel.originalHide') : t('bills.panel.original')}
              context=""
              aria-expanded={originalOpen}
              onClick={() => setOriginalOpen((v) => !v)}
            />
          )}
          <IconButton icon="edit" small name={t('bills.panel.edit')} context="" onClick={() => onEdit(bill)} />
          {more.length > 0 && <OverflowMenu label={t('bills.rowActionsFor', { row: bill.vendorReference ?? t('bills.noReference') })} items={more} />}
        </span>
      </div>

      {showOriginalToggle && originalOpen && files !== null && (
        <BelegPreview workspaceId={workspaceId} files={files} title={t('bills.panel.original')} compact />
      )}
    </div>
  );
}
