/**
 * THE ACTS OF ONE OPENED BILL, the same whatever form the opened row has (`payables.row_open`): the overview
 * (`BillPanel`) and the lines (`BillLines`) call the engine's verbs through this one place, so neither can drift from the
 * other. "Buchen" is `post_vendor_bill` with the stamp of the bill on screen; a hold asks its reason in place; a new due
 * date, a correction and the parts each have their small form. Above the approval threshold the engine answers
 * `needs_approval` and the editor opens, where the second person's act lives.
 *
 * A HOLD ASKS NOTHING (`bills.hold_reason = none`, the owner's pick of 26.12.2026): «Sperren», «Sperre aufheben» and
 * letting a bill without its papers through act at the press. Under `typed` each asks its reason first, as before.
 */
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { useSetting } from '../../lib/useSetting';
import { isErr, type Err } from '../../lib/client';
import { useIdempotencyKey } from '../../lib/idempotency';
import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { holdMoved } from './holdCheck';
import { parseBill, type VendorBill } from './model';
import { BillPartsForm } from './BillParts';

export interface BillActsInput {
  bill: VendorBill;
  workspaceId: string;
  baseCurrency: string;
  canPost: boolean;
  canPay: boolean;
  onEdit: (bill: VendorBill, leftBehind?: readonly string[]) => void;
  onPay: (bill: VendorBill) => void;
  onCredit: (billId: string) => void;
  onChanged: (billId: string) => void;
  /** Where a correction's new draft goes; without it the editor opens on it. */
  onCorrected?: (draft: VendorBill, answer: Record<string, unknown>) => void;
  /** The caller keeps the bill as shown until the person reads it again; without it a bill that moved is read at once. */
  keepsShown?: boolean;
}

/** The verbs a press on a bill can call. */
type BillVerb = 'post_vendor_bill' | 'set_vendor_bill_hold' | 'change_vendor_bill_due_date' | 'correct_vendor_bill' | 'set_vendor_bill_parts' | 'void_vendor_bill' | 'remove_payment_batch_item';

export function useBillPanelActs({ bill, workspaceId, baseCurrency, canPost, canPay, onEdit, onPay, onCredit, onChanged, onCorrected, keepsShown = false }: BillActsInput) {
  const t = useT();
  const client = useClient();
  const reasonId = useId();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [holdOpen, setHoldOpen] = useState(false);
  const [holdReason, setHoldReason] = useState('');
  /** The form asks why the bill is let through, not why it is held; and what follows once it is. */
  const [lifting, setLifting] = useState(false);
  const afterLift = useRef<(() => void) | undefined>(undefined);
  const [fixOpen, setFixOpen] = useState(false);
  const [fixReason, setFixReason] = useState('');
  const [dueOpen, setDueOpen] = useState(false);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [dueReason, setDueReason] = useState('');
  /** One key per question, kept until it is answered: a second press or a lost answer acts once, the same act later is a new one. */
  const keys = useRef(new Map<string, string>());
  const sending = useRef(false);
  const asksReason = useSetting(workspaceId, 'bills.hold_reason') === 'typed';
  const fixKey = useIdempotencyKey(['panel-fix', bill.id, fixReason]);
  const dueKey = useIdempotencyKey(['panel-due', bill.id, bill.dueDate ?? '', dueDate ?? '', dueReason]);

  const [partsOpen, setPartsOpen] = useState(false);
  // One key per opened form and content: a retry replays, a second agreement of the same parts later is a new act.
  const partsKey = useRef('');

  const held = bill.holdReason != null && bill.holdReason !== '';
  // D342: held by papers the supplier owes, not by a person: this bill goes through with a reason, the papers stay owed.
  const byPapers = bill.heldByPapers === true;
  const payable = bill.status === 'posted' && bill.openMinor > 0;
  const run = bill.liveBatchId ?? null;
  const draft = bill.status === 'draft' ? (bill.work ?? null) : null;
  // Two bills with one number: look at the other one first. The posting stays possible, it is no longer the obvious press.
  const twin = draft?.sameNumber ?? null;
  // What it will cost is not known, so there is nothing to post yet: the rate comes first.
  const unpriced = draft !== null && draft.baseMinor === null && bill.currency !== baseCurrency;

  const openForm = (lift: boolean, then?: () => void) => {
    setLifting(lift);
    afterLift.current = then;
    setDueOpen(false);
    setFixOpen(false);
    setPartsOpen(false);
    setHoldOpen(true);
  };
  const openDue = () => {
    setHoldOpen(false);
    setFixOpen(false);
    setPartsOpen(false);
    setDueDate(bill.dueDate);
    setDueOpen(true);
  };
  const openParts = () => {
    setHoldOpen(false);
    setFixOpen(false);
    setDueOpen(false);
    partsKey.current = crypto.randomUUID();
    setPartsOpen(true);
  };
  const close = () => {
    setHoldOpen(false);
    setHoldReason('');
    setDueOpen(false);
    setDueReason('');
    setFixOpen(false);
    setPartsOpen(false);
  };

  /**
   * One verb on this bill. `then` hears the answer of a press that went through; a refusal stands in `failure`. The key is
   * the caller's (a form's), or one per question.
   */
  const call = async (action: BillVerb, input: Record<string, unknown>, then?: (body: Record<string, unknown>) => void) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    // A lift takes the hold on screen and no other: one that took its place meanwhile is read first, never lifted unseen.
    if (action === 'set_vendor_bill_hold' && input.hold === false) {
      const moved = await holdMoved(client, workspaceId, bill);
      if (moved !== null) {
        sending.current = false;
        setBusy(false);
        setFailure(moved);
        if (!keepsShown) onChanged(bill.id);
        return;
      }
    }
    const question = JSON.stringify([action, bill.id, input]);
    const idempotencyKey = (input.idempotencyKey as string | undefined) ?? keys.current.get(question) ?? crypto.randomUUID();
    keys.current.set(question, idempotencyKey);
    const response = await client.call(action, { workspaceId, vendorBillId: bill.id, ...input, idempotencyKey });
    sending.current = false;
    setBusy(false);
    const lost = isErr(response.body) && (response.body.error === 'transport_error' || response.status >= 500);
    if (!lost) keys.current.delete(question);
    if (isErr(response.body)) {
      // Above the approval threshold the engine wants a second person: the editor holds that act.
      if (response.body.error === 'needs_approval') {
        onEdit(bill);
        return;
      }
      // The company asks for a reason and this page had not read so yet: the field for it opens.
      if (response.body.error === 'needs_reason' && action === 'set_vendor_bill_hold') {
        openForm(input.hold === false, then === undefined ? undefined : () => then({}));
        return;
      }
      // No answer: who shows it says so, never that nothing happened.
      setFailure(lost ? { ...response.body, noAnswer: action } : response.body);
      return;
    }
    close();
    then?.(response.body as Record<string, unknown>);
    onChanged(bill.id);
    // The corrected bill opens as the draft it now is, ready to be put right.
    const draft = action === 'correct_vendor_bill' ? parseBill((response.body as { vendorBill?: unknown }).vendorBill) : null;
    if (draft === null) return;
    const left = (response.body as { notCarried?: unknown }).notCarried;
    const behind = Array.isArray(left) ? left.filter((x): x is string => typeof x === 'string') : [];
    // What did not follow has to be read before the draft is posted: the editor says it.
    if (onCorrected === undefined || behind.length > 0) onEdit(draft, behind);
    else onCorrected(draft, response.body as Record<string, unknown>);
  };

  const dueReady = dueDate !== null && dueDate !== bill.dueDate && dueDate >= bill.billDate && (bill.dueChange !== 'reason' || dueReason.trim() !== '');

  const more: OverflowMenuItem[] = [];
  if (payable && run === null && !held) {
    more.push({ key: 'pay', label: canPay ? t('bills.pay') : t('bills.payDenied'), onSelect: () => onPay(bill), disabled: !canPay });
  }
  if (bill.canCorrect === true) {
    more.push({
      key: 'fix',
      label: t('bills.panel.correct'),
      onSelect: () => {
        setHoldOpen(false);
        setDueOpen(false);
        setPartsOpen(false);
        setFixOpen(true);
      },
      disabled: !canPost,
    });
  }
  if (bill.dueChange !== undefined) {
    more.push({
      key: 'due',
      label: t('bills.panel.changeDue'),
      onSelect: openDue,
      disabled: !canPost,
    });
  }
  if (bill.partsChange === true) {
    more.push({
      key: 'parts',
      label: t((bill.parts ?? []).length > 0 ? 'bills.parts.change' : 'bills.parts.title'),
      onSelect: openParts,
      disabled: !canPost,
    });
  }
  if (bill.status === 'posted') more.push({ key: 'credit', label: t('bills.credit.fromBill'), onSelect: () => onCredit(bill.id), disabled: !canPost });


  /** Escape closes the form, not the row it stands in. */
  const onFormKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    close();
  };

  /** The small form of the act in hand (a hold's reason, a correction, a new due date, the parts), or nothing. */
  const forms: ReactNode = (
    <>
      {holdOpen && (
        <form
          className="bill-panel-hold"
          onKeyDown={onFormKey}
          onSubmit={(event) => {
            event.preventDefault();
            if (holdReason.trim() === '') return;
            void call('set_vendor_bill_hold', { hold: !lifting, reason: holdReason.trim() }, lifting ? afterLift.current : undefined);
          }}
        >
          <input
            id={reasonId}
            className="field"
            aria-label={t(lifting ? 'bills.panel.waiveReason' : 'bills.panel.holdReason')}
            placeholder={t(lifting ? 'bills.panel.waiveReason' : 'bills.panel.holdReason')}
            value={holdReason}
            autoFocus
            onChange={(event) => setHoldReason(event.target.value)}
          />
          <button type="submit" className="btn btn--secondary" disabled={busy || holdReason.trim() === ''} title={holdReason.trim() === '' ? t('bills.panel.reasonFirst') : undefined}>
            {t(lifting ? 'bills.panel.waive' : 'bills.panel.hold')}
          </button>
          <IconButton icon="close" small name={t('bills.views.cancel')} context={t(lifting ? 'bills.panel.waive' : 'bills.panel.hold')} onClick={() => setHoldOpen(false)} />
        </form>
      )}

      {fixOpen && (
        <form
          className="bill-panel-hold"
          onKeyDown={onFormKey}
          onSubmit={(event) => {
            event.preventDefault();
            void call('correct_vendor_bill', { ...(fixReason.trim() === '' ? {} : { reason: fixReason.trim() }), idempotencyKey: fixKey });
          }}
        >
          <input
            className="field"
            aria-label={t('bills.panel.reasonFree')}
            placeholder={t('bills.panel.reasonFree')}
            value={fixReason}
            autoFocus
            onChange={(event) => setFixReason(event.target.value)}
          />
          <button type="submit" className="btn btn--secondary" disabled={busy}>
            {t('bills.panel.correctDo')}
          </button>
          <IconButton icon="close" small name={t('bills.views.cancel')} context={t('bills.panel.correct')} onClick={() => setFixOpen(false)} />
        </form>
      )}

      {dueOpen && (
        <form
          className="bill-panel-hold bill-panel-due"
          onKeyDown={onFormKey}
          onSubmit={(event) => {
            event.preventDefault();
            if (!dueReady) return;
            void call('change_vendor_bill_due_date', {
              dueDate,
              ...(dueReason.trim() === '' ? {} : { reason: dueReason.trim() }),
              idempotencyKey: dueKey,
            });
          }}
        >
          <DateField draft autoFocus ariaLabel={t('bills.panel.newDue')} value={dueDate} min={bill.billDate} onChange={setDueDate} />
          <input
            className="field"
            aria-label={t(bill.dueChange === 'reason' ? 'bills.panel.dueReason' : 'bills.panel.reasonFree')}
            placeholder={t(bill.dueChange === 'reason' ? 'bills.panel.dueReason' : 'bills.panel.reasonFree')}
            required={bill.dueChange === 'reason'}
            value={dueReason}
            onChange={(event) => setDueReason(event.target.value)}
          />
          <button type="submit" className="btn btn--secondary" disabled={busy || !dueReady} title={dueReady ? undefined : t(dueDate === null || dueDate === bill.dueDate ? 'bills.panel.dueChoose' : 'bills.panel.dueReasonNeeded')}>
            {t('bills.panel.changeDue')}
          </button>
          <IconButton icon="close" small name={t('bills.views.cancel')} context={t('bills.panel.changeDue')} onClick={() => setDueOpen(false)} />
        </form>
      )}

      {partsOpen && (
        <BillPartsForm key={bill.id} bill={bill} busy={busy} onClose={() => setPartsOpen(false)} onSave={(parts) => void call('set_vendor_bill_parts', { parts, idempotencyKey: `${partsKey.current}:${JSON.stringify(parts)}` })} />
      )}
    </>
  );

  /** "Buchen", with the stamp of the bill on screen: the engine books that bill or refuses `approval_version_mismatch`. */
  const post = (then?: () => void) => void call('post_vendor_bill', typeof bill.approvalFingerprint === 'string' ? { expectedFingerprint: bill.approvalFingerprint } : {}, then);
  /** "Sperre aufheben", and letting a bill through whose papers are missing: that one asks why where the company asks for reasons. */
  const release = (then?: () => void) => (byPapers && asksReason ? openForm(true, then) : void call('set_vendor_bill_hold', { hold: false }, then));
  /** "Sperren": at once, or its reason first. */
  const openHold = () => (asksReason ? openForm(false) : void call('set_vendor_bill_hold', { hold: true }));

  return { busy, failure, held, byPapers, payable, run, draft, twin, unpriced, more, forms, holdOpen, partsOpen, asksReason, call, closeForms: close, clear: () => setFailure(null), post, release, openHold, openDue, openParts };
}
