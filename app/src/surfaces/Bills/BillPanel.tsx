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
import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useIdempotencyKey } from '../../lib/idempotency';
import { useT, formatDate, formatMoney } from '../../i18n';
import { BelegPreview } from '../../components/BelegPreview';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { ErrorBanner, refusalText } from '../../components/states';
import { WarnTriangleGlyph } from '../../components/icons';
import { parseFiles } from '../Files/model';
import type { VendorBill } from './model';

export interface BillPanelProps {
  bill: VendorBill;
  workspaceId: string;
  baseCurrency: string;
  canPost: boolean;
  canPay: boolean;
  /** Open the bill in the editor (all of its verbs, the history). */
  onEdit: (bill: VendorBill) => void;
  /** One bill paid by hand: A14's matcher, seeded (D113). */
  onPay: (bill: VendorBill) => void;
  /** "Gutschrift erfassen" for this bill (A49). */
  onCredit: (billId: string) => void;
  /** A write landed: the list is read again. */
  onChanged: (billId: string) => void;
  /** Layout A shows the original behind an icon; layout C draws it beside the panel itself. */
  showOriginalToggle?: boolean;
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

/** The booking of the bill in Soll and Haben, the engine's figures in the posting currency. */
export function BillBooking({ bill, baseCurrency }: { bill: VendorBill; baseCurrency: string }) {
  const t = useT();
  const foreign = bill.currency !== baseCurrency && bill.baseGrossMinor !== null;
  const currency = foreign ? baseCurrency : bill.currency;
  const net = foreign ? (bill.baseNetMinor ?? bill.netMinor) : bill.netMinor;
  const tax = foreign ? (bill.baseTaxMinor ?? bill.taxAmountMinor) : bill.taxAmountMinor;
  const gross = foreign ? (bill.baseGrossMinor ?? bill.grossMinor) : bill.grossMinor;
  const payable = foreign ? (bill.basePayableMinor ?? bill.payableMinor) : bill.payableMinor;
  const expense = [bill.expenseAccountNumber, bill.expenseAccountName].filter((x) => x !== null && x !== '').join(' ');
  const money = (minor: number) => formatMoney(minor, currency);
  return (
    <div className="bill-booking" role="table" aria-label={bill.status === 'draft' ? t('bills.panel.bookingPlanned') : t('bills.panel.booking')}>
      <div role="row" className="bill-booking-head">
        <span role="columnheader">{t('bills.panel.account')}</span>
        <span role="columnheader" className="t-num">
          {t('bills.panel.debit')}
        </span>
        <span role="columnheader" className="t-num">
          {t('bills.panel.credit')}
        </span>
      </div>
      <div role="row">
        <span role="cell" className="bill-booking-acc" title={expense}>
          {expense}
        </span>
        <span role="cell" className="t-num">
          {money(net)}
        </span>
        <span role="cell" />
      </div>
      {tax !== 0 && (
        <div role="row">
          <span role="cell" className="bill-booking-acc">
            {t('bills.panel.inputVat', { code: bill.taxCode ?? '' })}
          </span>
          <span role="cell" className="t-num">
            {money(tax)}
          </span>
          <span role="cell" />
        </div>
      )}
      <div role="row">
        <span role="cell" className="bill-booking-acc">
          {t('bills.panel.payables')}
        </span>
        <span role="cell" />
        <span role="cell" className="t-num">
          {money(payable)}
        </span>
      </div>
      {bill.retentionMinor > 0 && (
        <div role="row">
          <span role="cell" className="bill-booking-acc">
            {t('bills.panel.retention')}
          </span>
          <span role="cell" />
          <span role="cell" className="t-num">
            {formatMoney(bill.retentionMinor, bill.currency)}
          </span>
        </div>
      )}
      <div role="row" className="bill-booking-sum">
        <span role="cell">{t('bills.panel.total')}</span>
        <span role="cell" className="t-num">
          {money(gross)}
        </span>
        <span role="cell" className="t-num">
          {money(gross)}
        </span>
      </div>
    </div>
  );
}

/** The head facts as a row of small word-over-figure pairs. */
function BillFacts({ bill, baseCurrency }: { bill: VendorBill; baseCurrency: string }) {
  const t = useT();
  const facts: [string, string][] = [
    [t('bills.vendor'), bill.vendorName ?? t('bills.unknownVendor')],
    [t('bills.column.billDate'), formatDate(bill.billDate)],
    [t('bills.dueDate'), bill.dueDate === null ? t('bills.noDueDate') : formatDate(bill.dueDate)],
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
  if (bill.status === 'posted' && bill.paidMinor !== 0) facts.push([t('bills.column.open'), formatMoney(bill.openMinor, bill.currency)]);
  if (bill.entryNumber !== null) facts.push([t('bills.panel.number'), bill.entryNumber]);
  if (bill.vendorReference !== null) facts.push([t('bills.column.vendorReference'), bill.vendorReference]);
  if (bill.paymentReference != null && bill.paymentReference !== '') facts.push([t('bills.panel.paymentReference'), bill.paymentReference]);
  if (bill.title !== null && bill.title !== '') facts.push([t('bills.panel.title'), bill.title]);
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

function Note({ text }: { text: string }) {
  return (
    <p className="bill-note" role="note">
      <WarnTriangleGlyph size={16} />
      <span>{text}</span>
    </p>
  );
}

export function BillPanel({ bill, workspaceId, baseCurrency, canPost, canPay, onEdit, onPay, onCredit, onChanged, showOriginalToggle = true }: BillPanelProps) {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  const reasonId = useId();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [holdOpen, setHoldOpen] = useState(false);
  const [holdReason, setHoldReason] = useState('');
  const [originalOpen, setOriginalOpen] = useState(false);
  const postKey = useIdempotencyKey(['panel-post', bill.id]);
  const holdKey = useIdempotencyKey(['panel-hold', bill.id, holdOpen ? holdReason : 'release']);
  const files = useBillFiles(workspaceId, bill.id, showOriginalToggle && originalOpen);

  const held = bill.holdReason != null && bill.holdReason !== '';
  const payable = bill.status === 'posted' && bill.openMinor > 0;
  const run = bill.liveBatchId ?? null;

  const call = async (action: 'post_vendor_bill' | 'set_vendor_bill_hold', input: Record<string, unknown>) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call(action, { workspaceId, vendorBillId: bill.id, ...input });
    setBusy(false);
    if (isErr(response.body)) {
      // Above the approval threshold the engine wants a second person: the editor holds that act.
      if (response.body.error === 'needs_approval') {
        onEdit(bill);
        return;
      }
      setFailure(response.body);
      return;
    }
    setHoldOpen(false);
    setHoldReason('');
    onChanged(bill.id);
  };

  const more: OverflowMenuItem[] = [];
  if (payable && run === null && !held) {
    more.push({ key: 'pay', label: canPay ? t('bills.pay') : t('bills.payDenied'), onSelect: () => onPay(bill), disabled: !canPay });
  }
  if (bill.status === 'posted') more.push({ key: 'credit', label: t('bills.credit.fromBill'), onSelect: () => onCredit(bill.id), disabled: !canPost });

  return (
    <div className="bill-panel" data-bill={bill.id}>
      <BillFacts bill={bill} baseCurrency={baseCurrency} />
      {held && <Note text={t('bills.panel.held', { reason: bill.holdReason ?? '' })} />}
      {bill.rejectedReason != null && bill.rejectedReason !== '' && <Note text={t('bills.panel.rejected', { reason: bill.rejectedReason })} />}
      {bill.status === 'void' && bill.voidReason !== null && bill.voidReason !== '' && <Note text={t('bills.panel.voided', { reason: bill.voidReason })} />}
      {bill.note !== null && bill.note !== '' && <p className="bill-panel-memo">{bill.note}</p>}

      <BillBooking bill={bill} baseCurrency={baseCurrency} />

      {failure !== null && <ErrorBanner error={failure} message={refusalText(t, failure)} />}

      {holdOpen && (
        <form
          className="bill-panel-hold"
          onSubmit={(event) => {
            event.preventDefault();
            if (holdReason.trim() === '') return;
            void call('set_vendor_bill_hold', { hold: true, reason: holdReason.trim(), idempotencyKey: holdKey });
          }}
        >
          <input
            id={reasonId}
            className="field"
            aria-label={t('bills.panel.holdReason')}
            placeholder={t('bills.panel.holdReason')}
            value={holdReason}
            autoFocus
            onChange={(event) => setHoldReason(event.target.value)}
          />
          <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || holdReason.trim() === ''}>
            {t('bills.panel.hold')}
          </button>
          <IconButton icon="close" small name={t('bills.views.cancel')} context={t('bills.panel.hold')} onClick={() => setHoldOpen(false)} />
        </form>
      )}

      <div className="bill-panel-acts">
        {bill.status === 'draft' && (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy || !canPost}
            title={!canPost ? t('bills.requiresBookkeeper') : undefined}
            onClick={() => void call('post_vendor_bill', { idempotencyKey: postKey })}
          >
            {t('bills.post')}
          </button>
        )}
        {bill.status === 'posted' && held && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy || !canPost}
            onClick={() => void call('set_vendor_bill_hold', { hold: false, idempotencyKey: holdKey })}
          >
            {t('bills.panel.release')}
          </button>
        )}
        {payable && !held && (
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => navigate(run === null ? '/creditor-payments' : `/creditor-payments?run=${encodeURIComponent(run)}`)}
            >
              {run === null ? t('bills.panel.toRun') : t('bills.openRun')}
            </button>
            {!holdOpen && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !canPost} onClick={() => setHoldOpen(true)}>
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
          {more.length > 0 && <OverflowMenu label={t('bills.rowActionsFor', { row: bill.vendorReference ?? t('bills.noReference') })} items={more} portal />}
        </span>
      </div>

      {showOriginalToggle && originalOpen && files !== null && (
        <BelegPreview workspaceId={workspaceId} files={files} title={t('bills.panel.original')} compact />
      )}
    </div>
  );
}
