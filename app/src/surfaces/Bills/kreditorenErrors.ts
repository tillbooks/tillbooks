/**
 * Area 07, round 2: every refusal of the credit note, Anzahlung, import and report verbs in words,
 * through the shared `refusalText` (the one door, critic R5-1). The key is chosen per code AND per the
 * engine's own detail (`field`, `reason`, `role`), because one code (`invalid_input`) carries many
 * different fixes. A code with no sentence here falls to the shared `errors.<code>`, then to its code in
 * a neutral line, never to a retry sentence a retry will not change.
 */
import { formatDate, formatMoney } from '../../i18n';
import { refusalText } from '../../components/states';
import type { Err } from '../../lib/client';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function keyOf(error: Err): string | undefined {
  const field = typeof error.field === 'string' ? error.field : '';
  const reason = typeof error.reason === 'string' ? error.reason : '';
  switch (error.error) {
    case 'needs_anzahlung_account':
      return 'bills.kerr.needsAnzahlungAccount';
    case 'needs_bank_account':
      return 'bills.kerr.needsBankAccount';
    case 'needs_input_tax_code':
      return 'bills.kerr.needsInputTaxCode';
    case 'needs_tax_code':
      return 'bills.kerr.needsTaxCode';
    case 'tax_code_not_valid_yet':
      return 'bills.error.taxCodeNotValidYet';
    case 'needs_vendor':
      return 'bills.kerr.needsVendor';
    case 'needs_account':
      if (error.role === 'purchaseSkonto') return 'bills.kerr.needs4900';
      if (error.role === 'payable') return 'bills.kerr.needs2000';
      if (reason === 'reserved_account') return 'bills.kerr.reservedAccount';
      return 'bills.kerr.needsAccount';
    case 'unsupported':
      return 'bills.kerr.unsupportedCode';
    case 'needs_fx_rate':
      return 'bills.kerr.needsRate';
    case 'over_credit':
      return typeof error.taxCode === 'string' ? 'bills.kerr.creditAboveCode' : 'bills.kerr.creditAboveBill';
    case 'not_a_draft':
      return 'bills.kerr.notADraft';
    case 'already_void':
      return 'bills.kerr.alreadyVoid';
    case 'already_refunded':
      return 'bills.kerr.alreadyRefunded';
    case 'already_settled':
      return 'bills.kerr.alreadySettled';
    case 'invalid_payment_reference':
      return 'bills.error.invalidPaymentReference';
    case 'in_payment_run':
      return typeof error.vendorCreditId === 'string' ? 'bills.kerr.creditInPaymentRun' : 'bills.kerr.inPaymentRun';
    case 'bill_on_hold':
      return 'bills.kerr.billOnHold';
    case 'vendor_on_hold':
      return 'bills.kerr.vendorOnHold';
    case 'period_locked':
      return 'bills.kerr.periodLocked';
    case 'duplicate_bill':
      return 'bills.kerr.duplicateBill';
    case 'not_found':
      return 'bills.kerr.notFound';
    case 'already_imported':
      return 'bills.kerr.alreadyImported';
    case 'invalid_input':
      if (field === 'amountMinor' && reason.startsWith('the credit exceeds')) return 'bills.kerr.creditAboveBill';
      if (field === 'correctsBillId') return 'bills.kerr.billNotPosted';
      if (field === 'purchaseOrderId') return 'bills.kerr.needsOrder';
      if (field === 'date') return typeof error.earliestDate === 'string' ? 'bills.kerr.dateTaken' : 'bills.kerr.dateBefore';
      if (field === 'to') return 'bills.kerr.toBeforeFrom';
      if (field === 'asOf') return 'bills.kerr.asOfFuture';
      if (field === 'csv') return 'bills.kerr.csv';
      if (reason.startsWith('above the bill')) return 'bills.kerr.aboveBillOpen';
      if (reason.startsWith('above the')) return 'bills.kerr.aboveOpen';
      if (reason.startsWith('another supplier')) return 'bills.kerr.otherSupplier';
      if (reason === 'another currency') return 'bills.kerr.otherCurrency';
      if (reason === 'the same bill twice') return 'bills.kerr.sameBillTwice';
      if (reason === 'not_posted') return 'bills.kerr.billNotPosted';
      if (field === 'amountMinor') return 'bills.kerr.amount';
      return undefined;
    default:
      return undefined;
  }
}

export function kreditorenErrorMessage(t: Translate, error: Err): string {
  const key = keyOf(error);
  const open = typeof error.openMinor === 'number' ? error.openMinor : null;
  return refusalText(t, error, {
    ...(key === undefined ? {} : { keys: { [error.error]: key } }),
    params: {
      number: typeof error.number === 'string' ? error.number : typeof error.accountNumber === 'string' ? error.accountNumber : '',
      open: open === null ? '' : formatMoney(open, typeof error.currency === 'string' ? error.currency : 'CHF'),
      date: typeof error.date === 'string' ? formatDate(error.date) : '',
      code: typeof error.taxCode === 'string' ? error.taxCode : '',
      earliest: typeof error.earliestDate === 'string' ? formatDate(error.earliestDate) : '',
      line: typeof error.line === 'number' ? error.line : '',
    },
    fallbackText: t('bills.error.unmapped', { code: error.error }),
  });
}
