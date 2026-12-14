/**
 * A14 §3.1, the payment reference: three regimes, not one.
 *
 * A payment reference is the ONE input that can settle a match on its own, and it exists in only
 * two structured forms. Which one an invoice carries is decided by the IBAN it was issued against
 * (SIX "Swiss Implementation Guidelines for the QR-bill" v2.3, ch. 2.12 and Annex B, fetched
 * 2026-07-25 from six-group.com):
 *
 *  | Regime | When                                         | What matching may do    |
 *  |--------|----------------------------------------------|-------------------------|
 *  | QRR    | issued against a QR-IBAN                      | settle a match          |
 *  | SCOR   | issued against a normal IBAN, ISO 11649       | settle a match          |
 *  | NON    | issued against a normal IBAN, no reference    | RANK only, never settle |
 *
 * The third regime is the one a matching UI usually forgets and it is the common one for a
 * freelancer who never requested a QR-IBAN. So this module CLASSIFIES what it was given rather than
 * assuming a form, and it draws the single most important line on the whole surface:
 *
 *   **A 27-digit string whose check digit fails is a TYPO, and it is reported as one. It never
 *   silently degrades into free text, because free text ranks and a confident-looking amount-only
 *   match on a mistyped reference is how money lands on the wrong invoice.**
 *
 * ONE DERIVATION, not two. The check-digit primitives and the reference BUILDERS live in A11's
 * `src/core/sales/qrbill.ts`, because A11 issues the references this module recognises. A14
 * re-exports them rather than carrying a second copy: if the two ever disagreed about a check digit,
 * an invoice would quote a reference its own payment matcher rejects. What lives HERE is the part
 * A11 has no reason to own, which is the classification of whatever a payer, a bank advice or a
 * later camt import actually handed us.
 */

import {
  mod10RecursiveCheckDigit,
  isAllZeroQrrReference,
  isValidQrrReference,
  isValidScorReference,
  buildQrrReference,
  buildScorReference,
  iso11649CheckDigits,
} from '../sales/qrbill.js';

export {
  mod10RecursiveCheckDigit,
  isValidQrrReference,
  isValidScorReference,
  buildQrrReference,
  buildScorReference,
  iso11649CheckDigits,
};

/** How a reference was classified. `none` is the NON regime: nothing structured was given. */
export type ReferenceKind = 'qrr' | 'scor' | 'free_text' | 'none';

export interface ClassifiedReference {
  kind: ReferenceKind;
  /** The normalised value (spaces stripped, SCOR upper-cased), or null for `none`. */
  value: string | null;
  /** False only for a structured reference whose check digits fail. Free text is always valid. */
  valid: boolean;
  /**
   * `reference_check_digit` when a structured reference failed its own check, `qrr_all_zeros` for the QRR of
   * zeros only (its check digit is right, SIX forbids it: IG v2.3 ch. 2.12.1), else null.
   */
  error: string | null;
}

/**
 * Classify whatever the payer's advice, the e-banking screen, or a later camt import handed us.
 *
 * The order of the tests is the whole design. A 27-digit numeric string is COMMITTED to the QRR
 * regime before its check digit is examined, and an `RF`-shaped string is committed to SCOR the
 * same way, so a failing check digit comes back as `kind:'qrr'` with `valid:false` rather than
 * falling through to `free_text`. Only a string that was never structured to begin with is free
 * text, and free text is accepted quietly: it is a ranking hint, never an error.
 */
export function classifyReference(input: string | null | undefined): ClassifiedReference {
  if (typeof input !== 'string') return { kind: 'none', value: null, valid: true, error: null };
  const trimmed = input.trim();
  if (trimmed.length === 0) return { kind: 'none', value: null, valid: true, error: null };

  // A structured reference travels with blocking spaces on paper and without them on the wire.
  const compact = trimmed.replace(/\s+/g, '');

  if (/^\d{27}$/.test(compact)) {
    const valid = isValidQrrReference(compact);
    const error = valid ? null : isAllZeroQrrReference(compact) ? 'qrr_all_zeros' : 'reference_check_digit';
    return { kind: 'qrr', value: compact, valid, error };
  }
  if (/^[Rr][Ff]/.test(compact)) {
    const upper = compact.toUpperCase();
    const valid = isValidScorReference(upper);
    // `RF` alone, or `RF` plus junk, is not a Creditor Reference anybody typed on purpose: it is
    // free text that happens to start with two letters. Only an RF-SHAPED string is committed to
    // the SCOR regime and told its check digits are wrong.
    if (/^RF\d{2}[A-Z0-9]{1,21}$/.test(upper)) {
      return { kind: 'scor', value: upper, valid, error: valid ? null : 'reference_check_digit' };
    }
  }
  return { kind: 'free_text', value: trimmed, valid: true, error: null };
}

/** The reference fields of a supplier bill, as A17's read model and the open-payables read carry them. */
export interface BillReferenceFields {
  paymentReferenceKind?: string | null;
  paymentReference?: string | null;
  vendorReference?: string | null;
}

/**
 * D237: the reference a payment run sends for a supplier bill. A stated payment reference (the capture or a
 * person stated it) wins and is checked again, because one stored before 13.12.2026 may be the all-zero QRR
 * SIX forbids (IG v2.3 ch. 2.12.1); a bill with none classifies its invoice number as it always did.
 *
 * ONE rule for the run's draft (`createPaymentBatch`) and for the two views that predict it
 * (`listPayableOpenItems` and the liquidity plan's draft), so a view can never call a bill ready that the
 * draft then refuses.
 */
export function classifyBillReference(bill: BillReferenceFields): ClassifiedReference {
  const stated = bill.paymentReferenceKind ?? null;
  if (stated === 'none') return { kind: 'none', value: null, valid: true, error: null };
  if (stated === 'qrr' || stated === 'scor') {
    const value = bill.paymentReference ?? null;
    if (value === null) return { kind: stated, value: null, valid: false, error: 'reference_check_digit' };
    if (stated === 'qrr') {
      const valid = isValidQrrReference(value);
      const error = valid ? null : isAllZeroQrrReference(value) ? 'qrr_all_zeros' : 'reference_check_digit';
      return { kind: 'qrr', value, valid, error };
    }
    const valid = isValidScorReference(value);
    return { kind: 'scor', value, valid, error: valid ? null : 'reference_check_digit' };
  }
  return classifyReference(bill.vendorReference ?? undefined);
}

/** Why a payment run refuses a bill's reference: the codes `createPaymentBatch` returns, by name. */
export type BillReferenceRefusal = 'needs_qrr_reference' | 'invalid_reference' | 'invalid_scor_reference';

/**
 * D237: does a payment run refuse this bill's reference, given the creditor account it pays to? ONE rule for
 * the run's draft (`createPaymentBatch`) and the liquidity plan's draft, so the plan never calls a bill
 * draftable that the run then refuses (which would roll back every run of the plan draft).
 *
 * - An RF reference that fails its check digits is refused, stated or not: it is never sent as free text,
 *   where the supplier cannot match it.
 * - A QR-IBAN needs a valid QRR (SIX IG CH16/CH17); a QRR on a plain IBAN is refused, never downgraded.
 */
export function billReferenceRefusal(
  bill: BillReferenceFields,
  isQrIban: boolean,
): { code: BillReferenceRefusal; classified: ClassifiedReference } | null {
  const classified = classifyBillReference(bill);
  if (classified.kind === 'scor' && !classified.valid) return { code: 'invalid_scor_reference', classified };
  if (isQrIban) return classified.kind === 'qrr' && classified.valid ? null : { code: 'needs_qrr_reference', classified };
  if (classified.kind === 'qrr') return { code: 'invalid_reference', classified };
  return null;
}

/**
 * Redisplay a reference the way it is printed (PT3). The QR reference groups in blocks of FIVE with
 * the partial group at the LEFT: verified against the guidelines' own figure, which prints the
 * 27-digit example as `21 00000 00003 13947 14300 09017`. The Creditor Reference groups in blocks
 * of four from the left, the ISO 11649 convention it shares with the IBAN.
 */
export function formatReference(kind: ReferenceKind, value: string): string {
  if (kind === 'qrr') {
    const head = value.length % 5;
    const groups: string[] = [];
    if (head > 0) groups.push(value.slice(0, head));
    for (let i = head; i < value.length; i += 5) groups.push(value.slice(i, i + 5));
    return groups.join(' ');
  }
  if (kind === 'scor') {
    return (value.match(/.{1,4}/g) ?? [value]).join(' ');
  }
  return value;
}
