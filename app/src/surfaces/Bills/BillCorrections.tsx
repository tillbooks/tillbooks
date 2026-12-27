/**
 * Area 07, round 2 (D237, US-A17.14 and US-A17.6): correcting a POSTED bill without a storno, from the
 * bill drawer. Three rare acts, so they sit under the drawer's Mehr (DESIGN.md "Surface hierarchy":
 * rare drawer actions move under Mehr), each opening one small form in place:
 *
 *  - Referenz korrigieren: `update_vendor_bill_reference`. The supplier's invoice number and the
 *    payment reference a run sends; neither is an accounting figure, so nothing is booked.
 *  - Umbuchen: `reclassify_vendor_bill`. Another expense account or cost centre, one reclassification
 *    entry today; 2000 and the amount of the Vorsteuer stay untouched. When the new account belongs to the other
 *    Vorsteuer Ziffer (400 against 405), a field shows which one, filled in by what the engine would do, and the
 *    same button books it (picked 26.12.2026, `docs/ux/bill-reclass-vat-field-sheet.md`).
 *  - MWST korrigieren: `correct_vendor_bill_vat`. Another input code (or none) on the SAME gross; the
 *    engine answers the Vorsteuer delta, and that delta is said in one line afterwards.
 *
 * Each act holds ONE idempotency key from the moment its form opens until it succeeds (D153: one key per
 * act), so a retry after a lost answer replays rather than booking a second correction. The optional
 * reason appears only when the workspace asks for one (`audit.ask_reason = optional`, D204).
 *
 * Every refusal reads in words through the drawer's own `billErrorMessage`, `changes_payable` and
 * `needs_input_tax_code` included.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { ErrorBanner } from '../../components/states';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import type { CostCenterOption, TaxCodeOption, VendorBill } from './model';

type Mode = 'reference' | 'reclass' | 'vat' | 'retention';

export interface BillCorrectionsProps {
  bill: VendorBill;
  accounts: { id: string; number: string; name: string }[];
  costCenters: CostCenterOption[];
  taxCodes: TaxCodeOption[];
  /** False for an actor without `post`: the menu is offered disabled, never shown and then refused. */
  canPost: boolean;
  /** Wording of a refusal: the drawer's own catalogue. */
  errorText: (error: Err) => string;
  /** A correction landed: the list re-reads, so the drawer shows the new coding. */
  onChanged: (billId: string) => void;
  /** "Gutschrift erfassen" from this bill (A49): the credit note's form, the bill prefilled. */
  onCreateCredit?: (billId: string) => void;
}

const VAT_LINES = ['400', '405'] as const;
type VatLine = (typeof VAT_LINES)[number];
const isVatLine = (v: unknown): v is VatLine => v === '400' || v === '405';

/** The engine's word on the Vorsteuer Ziffer of a move, before it (`vendor_bill_reclass_vat`) and after it (`vatCode`). */
interface VatMove {
  stands: VatLine;
  fits: VatLine;
  amountMinor: number;
  /** Before: the Ziffer goes along without a word. After: it went. */
  follows: boolean;
  /** The Ziffer cannot go along, whatever is chosen. */
  fixed: boolean;
}

function parseVatMove(body: unknown): VatMove | null {
  const raw = (body as { vatCode?: unknown } | null)?.vatCode;
  if (raw === null || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (!isVatLine(v.standsFormLine) || !isVatLine(v.proposedFormLine) || typeof v.vorsteuerMinor !== 'number') return null;
  return { stands: v.standsFormLine, fits: v.proposedFormLine, amountMinor: v.vorsteuerMinor, follows: v.follows === true || v.followed === true, fixed: v.refusal !== undefined };
}

const REFERENCE_KINDS = ['none', 'qrr', 'scor'] as const;

export function BillCorrections({ bill, accounts, costCenters, taxCodes, canPost, errorText, onChanged, onCreateCredit }: BillCorrectionsProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const askReason = useAskReason();

  const [mode, setMode] = useState<Mode | null>(null);
  const [actKey, setActKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [done, setDone] = useState<{ mode: Mode; deltaMinor?: number; vat?: VatMove | null } | null>(null);
  const [reason, setReason] = useState('');

  const [reference, setReference] = useState(bill.vendorReference ?? '');
  const [refKind, setRefKind] = useState<string>(bill.paymentReferenceKind ?? 'none');
  const [payRef, setPayRef] = useState(bill.paymentReference ?? '');
  const [payMessage, setPayMessage] = useState(bill.paymentMessage ?? '');
  const [accountId, setAccountId] = useState(bill.expenseAccountId);
  const [costCenterId, setCostCenterId] = useState(bill.costCenterId ?? '');
  const [taxCode, setTaxCode] = useState('');
  // `undefined`: the engine is still being asked about the chosen account.
  const [vatMove, setVatMove] = useState<VatMove | null | undefined>(null);
  const [vatLine, setVatLine] = useState<VatLine | null>(null);
  // D237 (kr-line-retention): when the released Garantierückbehalt is due.
  const [retentionDue, setRetentionDue] = useState('');

  const open = useCallback(
    (next: Mode) => {
      setMode(next);
      setFailure(null);
      setDone(null);
      setReason('');
      setActKey(crypto.randomUUID());
      setReference(bill.vendorReference ?? '');
      setRefKind(bill.paymentReferenceKind ?? 'none');
      setPayRef(bill.paymentReference ?? '');
      setPayMessage(bill.paymentMessage ?? '');
      setAccountId(bill.expenseAccountId);
      setCostCenterId(bill.costCenterId ?? '');
      setTaxCode('');
      setRetentionDue('');
    },
    [bill],
  );

  const asksVat = mode === 'reclass' && accountId !== bill.expenseAccountId;
  useEffect(() => {
    setVatLine(null);
    if (!asksVat || workspaceId === null) {
      setVatMove(null);
      return;
    }
    let current = true;
    setVatMove(undefined);
    // Without an answer the form stays as it was: the booking goes by the company's setting and says what it did.
    void client.call('vendor_bill_reclass_vat', { workspaceId, vendorBillId: bill.id, expenseAccountId: accountId }).then(
      (response) => {
        if (!current) return;
        const move = isErr(response.body) ? null : parseVatMove(response.body);
        setVatMove(move);
        setVatLine(move === null || move.fixed ? null : move.follows ? move.fits : move.stands);
      },
      () => current && setVatMove(null),
    );
    return () => {
      current = false;
    };
  }, [asksVat, accountId, bill.id, client, workspaceId]);

  const send = useCallback(
    async (action: 'update_vendor_bill_reference' | 'reclassify_vendor_bill' | 'correct_vendor_bill_vat' | 'release_bill_retention', input: Record<string, unknown>) => {
      if (workspaceId === null || mode === null) return;
      setBusy(true);
      setFailure(null);
      const why = askReason && action !== 'release_bill_retention' ? optionalReason(reason) : undefined;
      const response = await client.call(action, {
        workspaceId,
        vendorBillId: bill.id,
        ...input,
        ...(why === undefined ? {} : { reason: why }),
        idempotencyKey: actKey,
      });
      setBusy(false);
      if (isErr(response.body)) {
        setFailure(response.body);
        return;
      }
      const delta = (response.body as { vorsteuerDeltaMinor?: unknown }).vorsteuerDeltaMinor;
      setDone({ mode, ...(typeof delta === 'number' ? { deltaMinor: delta } : {}), ...(mode === 'reclass' ? { vat: parseVatMove(response.body) } : {}) });
      setMode(null);
      setActKey(crypto.randomUUID());
      onChanged(bill.id);
    },
    [client, workspaceId, mode, bill.id, askReason, reason, actKey, onChanged],
  );

  const items: OverflowMenuItem[] = [
    { key: 'reference', label: t('bills.fix.reference'), onSelect: () => open('reference'), disabled: !canPost },
    { key: 'reclass', label: t('bills.fix.reclass'), onSelect: () => open('reclass'), disabled: !canPost },
    ...(bill.withoutBill === true ? [] : [{ key: 'vat', label: t('bills.fix.vat'), onSelect: () => open('vat'), disabled: !canPost }]),
    // kr-line-retention: a withheld retention not yet released becomes its own open item.
    ...(bill.retentionMinor > 0 && bill.retentionReleaseBillId === null
      ? [{ key: 'retention', label: t('bills.fix.retention', { amount: formatMoney(bill.retentionMinor, bill.currency) }), onSelect: () => open('retention'), disabled: !canPost }]
      : []),
    ...(onCreateCredit !== undefined
      ? [{ key: 'credit', label: t('bills.credit.fromBill'), onSelect: () => onCreateCredit(bill.id), disabled: !canPost }]
      : []),
  ];

  const currentCode = bill.taxCode ?? 'none';
  const codeOptions = [
    { value: 'none', label: t('bills.noVat') },
    ...taxCodes.map((c) => ({ value: c.code, label: c.label })),
  ].filter((o) => o.value !== currentCode);

  const reasonField = askReason ? (
    <Field label={t('bills.fix.reason')} id="bill-fix-reason">
      <input className="field" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
    </Field>
  ) : null;

  return (
    <>
      <OverflowMenu label={t('bills.fix.menu')} items={items} className="bill-frozen-more" />
      {done !== null && (
        <p className="bill-fix-done" role="status">
          {done.mode === 'vat' && done.deltaMinor !== undefined
            ? t('bills.fix.vatDone', { delta: formatMoney(done.deltaMinor, bill.currency) })
            : done.vat != null
              ? t(done.vat.follows ? 'bills.fix.vatLineMoved' : 'bills.fix.vatLineStays', { amount: formatMoney(done.vat.amountMinor, bill.currency), line: done.vat.follows ? done.vat.fits : done.vat.stands })
              : t(`bills.fix.done.${done.mode}`)}
        </p>
      )}
      {mode !== null && (
        <form
          className="bill-void-confirm bill-fix"
          aria-labelledby="bill-fix-question"
          onSubmit={(event) => {
            event.preventDefault();
            if (mode === 'reference') {
              void send('update_vendor_bill_reference', {
                vendorReference: reference.trim(),
                paymentReferenceKind: refKind,
                ...(refKind === 'none' ? {} : { paymentReference: payRef.trim() }),
                ...(payMessage.trim() === '' ? {} : { paymentMessage: payMessage.trim() }),
              });
            } else if (mode === 'reclass') {
              void send('reclassify_vendor_bill', {
                ...(accountId !== bill.expenseAccountId ? { expenseAccountId: accountId } : {}),
                ...(costCenterId !== (bill.costCenterId ?? '') ? { costCenterId: costCenterId === '' ? null : costCenterId } : {}),
                ...(vatLine !== null && vatMove != null ? { vatBox: vatLine === vatMove.fits ? 'follow' : 'name' } : {}),
              });
            } else if (mode === 'retention') {
              if (retentionDue !== '') void send('release_bill_retention', { dueDate: retentionDue });
            } else if (taxCode !== '') {
              void send('correct_vendor_bill_vat', { taxCode });
            }
          }}
        >
          <p id="bill-fix-question" className="bill-void-question">
            {t(`bills.fix.question.${mode}`)}
          </p>
          {failure !== null && <ErrorBanner error={failure} message={errorText(failure)} />}
          {mode === 'reference' && (
            <>
              <Field label={t('bills.vendorReference')} id="bill-fix-ref">
                <input className="field" value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} />
              </Field>
              <Field label={t('bills.fix.refKind')}>
                <Select
                  value={refKind}
                  onChange={setRefKind}
                  options={REFERENCE_KINDS.map((k) => ({ value: k, label: t(`bills.fix.refKinds.${k}`) }))}
                  ariaLabel={t('bills.fix.refKind')}
                />
              </Field>
              {refKind !== 'none' && (
                <Field label={t('bills.fix.payRef')} id="bill-fix-payref">
                  <input className="field t-num" value={payRef} maxLength={40} onChange={(event) => setPayRef(event.target.value)} />
                </Field>
              )}
              <Field label={t('bills.fix.payMessage')} id="bill-fix-message">
                <input className="field" value={payMessage} maxLength={140} onChange={(event) => setPayMessage(event.target.value)} />
              </Field>
            </>
          )}
          {mode === 'reclass' && (
            <>
              <Field label={t('bills.expenseAccount')}>
                <Select
                  value={accountId}
                  onChange={setAccountId}
                  options={[
                    ...accounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
                    ...(accounts.some((a) => a.id === accountId) ? [] : [{ value: accountId, label: bill.expenseAccountNumber ?? accountId }]),
                  ]}
                  ariaLabel={t('bills.expenseAccount')}
                />
              </Field>
              {vatLine !== null && (
                <Field label={t('bills.fix.vatLine')}>
                  <Select
                    value={vatLine}
                    onChange={(v) => isVatLine(v) && setVatLine(v)}
                    options={VAT_LINES.map((line) => ({ value: line, label: t(`bills.fix.vatLines.${line}`) }))}
                    ariaLabel={t('bills.fix.vatLine')}
                  />
                </Field>
              )}
              {costCenters.length > 0 && (
                <Field label={t('bills.costCenter')}>
                  <Select
                    value={costCenterId}
                    onChange={setCostCenterId}
                    options={[
                      { value: '', label: t('bills.noCostCenter') },
                      ...costCenters.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` })),
                    ]}
                    ariaLabel={t('bills.costCenter')}
                  />
                </Field>
              )}
            </>
          )}
          {mode === 'retention' && (
            <Field label={t('bills.fix.retentionDue')} id="bill-fix-retention-due">
              <DateField draft value={retentionDue || null} onChange={(iso) => setRetentionDue(iso ?? '')} />
            </Field>
          )}
          {mode === 'vat' && (
            <Field label={t('bills.fix.newVat')}>
              <Select
                value={taxCode}
                onChange={setTaxCode}
                placeholder={t('bills.chooseVat')}
                options={codeOptions}
                ariaLabel={t('bills.fix.newVat')}
              />
            </Field>
          )}
          {mode !== 'retention' && reasonField}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setMode(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="submit"
              className="btn btn--secondary btn--sm"
              disabled={
                busy ||
                !canPost ||
                (mode === 'vat' && taxCode === '') ||
                (mode === 'retention' && retentionDue === '') ||
                (mode === 'reclass' && vatMove === undefined) ||
                (mode === 'reclass' && accountId === bill.expenseAccountId && costCenterId === (bill.costCenterId ?? '')) ||
                (mode === 'reference' && refKind !== 'none' && payRef.trim() === '')
              }
            >
              {t(`bills.fix.submit.${mode}`)}
            </button>
          </span>
        </form>
      )}
    </>
  );
}
