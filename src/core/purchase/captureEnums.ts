/**
 * A31, document capture: the §H-ENUM single-source vocabularies.
 *
 * Every enum a capture row can carry lives here and NOWHERE else, because provenance stops being
 * evidence the moment a second file can disagree about what `qr` means or which mime the queue
 * accepts. `docs/specs/specs/A31-document-capture.md` §6b fixes each of these as non-customizable:
 * a workspace-defined provenance value would turn the audit trail into dialect.
 *
 * These are consumed by the engine (`capture.ts`, `captureParse.ts`), by the schema's CHECK
 * constraints (`captureSchema.ts`), and by the action layer's input validation. One definition, so a
 * new field key is one edit here plus the schema, never a grep across the surface.
 */

/** The capture lifecycle. `needs_review` is the only non-terminal state (§4 state machine). */
export const CAPTURE_STATUSES = ['needs_review', 'committed', 'discarded'] as const;
export type CaptureStatus = (typeof CAPTURE_STATUSES)[number];
export function isCaptureStatus(v: unknown): v is CaptureStatus {
  return typeof v === 'string' && (CAPTURE_STATUSES as readonly string[]).includes(v);
}

/**
 * The field keys a capture may propose. Every extracted value lands under exactly one of these, so a
 * caller (agent or operator) that names anything else is refused `unknown_field_key` structurally
 * rather than storing a value no reader can interpret.
 */
export const CAPTURE_FIELD_KEYS = [
  'vendor_name',
  'vendor_uid',
  'vendor_contact_id',
  'iban',
  'reference',
  'reference_type',
  'amount',
  'currency',
  'invoice_no',
  'invoice_date',
  'due_date',
  'customer_reference',
  'vat_rate',
  'vat_breakdown',
  'import_vat',
  'payment_conditions',
  'expense_account_id',
  'tax_code',
  'doc_type',
  // A31 §0a item 13: emitted only by a supplied QR payload (the structured creditor address as
  // `{street?, buildingNumber?, postalCode, town, country}`, and the unstructured message `Ustrd`).
  'vendor_address',
  'payment_message',
  // A41.4 (D184): the VAT amount the receipt prints, `{ minor, currency }`. Stated by an agent or a person
  // (`capture_extract`); no QR or Swico tag carries it. Compared with the computed VAT, never booked.
  'vat_amount',
  // D237 (kr-use-swico-31): the Leistungsdatum from Swico `/31/` (or typed by a person), which prices the VAT.
  'supply_date',
  // The printed-figures check (16.12.2026): the net the paper prints, `{ minor, currency }`, read on its own so
  // net + VAT = total can be held at commit. Never booked (TILL computes the net); never read by the bank matcher.
  'net_amount',
  // The cash rounding the paper prints ("Rundung"), `{ minor, currency }`, signed, at most 2 Rappen either way.
  'rounding_amount',
] as const;
/** The money fields, and the one shape they take. */
export const CAPTURE_MONEY_KEYS: readonly string[] = ['amount', 'vat_amount', 'net_amount', 'rounding_amount'];
export const CAPTURE_MONEY_SHAPE = '{ "minor": 5405, "currency": "CHF" }: minor is a whole number of the smallest unit (54.05 is 5405), never text';
export type CaptureFieldKey = (typeof CAPTURE_FIELD_KEYS)[number];
export function isCaptureFieldKey(v: unknown): v is CaptureFieldKey {
  return typeof v === 'string' && (CAPTURE_FIELD_KEYS as readonly string[]).includes(v);
}

/** How sure a source is of a value. Deterministic sources assert `high`; a human assertion is `high` too. */
export const CAPTURE_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type CaptureConfidence = (typeof CAPTURE_CONFIDENCES)[number];
export function isCaptureConfidence(v: unknown): v is CaptureConfidence {
  return typeof v === 'string' && (CAPTURE_CONFIDENCES as readonly string[]).includes(v);
}

/**
 * Where a value came from. The rank order used by the merge rules is DERIVED from this list in
 * `capture.ts`, not restated: `qr`/`swico` are deterministic (equal top rank), `agent` consumes
 * context a local pass does not, and `operator` is terminal against any non-operator source.
 */
export const CAPTURE_PROVENANCES = ['qr', 'swico', 'local_model', 'agent', 'operator'] as const;
export type CaptureProvenance = (typeof CAPTURE_PROVENANCES)[number];
export function isCaptureProvenance(v: unknown): v is CaptureProvenance {
  return typeof v === 'string' && (CAPTURE_PROVENANCES as readonly string[]).includes(v);
}

/** The two commit targets, the single source that also types the `target_kind` column (§4). */
export const CAPTURE_TARGET_KINDS = ['vendor_bill', 'expense_line'] as const;
export type CaptureTargetKind = (typeof CAPTURE_TARGET_KINDS)[number];
export function isCaptureTargetKind(v: unknown): v is CaptureTargetKind {
  return typeof v === 'string' && (CAPTURE_TARGET_KINDS as readonly string[]).includes(v);
}

/**
 * The mime types the capture queue accepts. E00 accepts any mime; the queue does not, because a
 * capture is a business document and a `.mp4` is a mis-wired upload. Widening this set is a spec
 * change, never a config (§4 scope degradation).
 */
export const CAPTURE_ACCEPTED_MIMES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/tiff',
] as const;
export type CaptureAcceptedMime = (typeof CAPTURE_ACCEPTED_MIMES)[number];
export function isCaptureAcceptedMime(v: unknown): v is CaptureAcceptedMime {
  return typeof v === 'string' && (CAPTURE_ACCEPTED_MIMES as readonly string[]).includes(v);
}

/** The value set of the `doc_type` field key, pre-selecting the review pane's target toggle. */
export const CAPTURE_DOC_TYPES = ['vendor_bill', 'expense', 'other'] as const;
export type CaptureDocType = (typeof CAPTURE_DOC_TYPES)[number];
export function isCaptureDocType(v: unknown): v is CaptureDocType {
  return typeof v === 'string' && (CAPTURE_DOC_TYPES as readonly string[]).includes(v);
}

/**
 * The sources that may supply a QR payload to `capture_extract` (spec §0a item 9). The provenance of
 * what lands is the source itself, WHO asserted the value: a supplied payload never lands `qr`/`swico`,
 * which mean "read from the stored bytes" (§0a item 10).
 */
export const CAPTURE_QR_PAYLOAD_SOURCES = ['operator', 'agent'] as const;
export type CaptureQrPayloadSource = (typeof CAPTURE_QR_PAYLOAD_SOURCES)[number];
export function isCaptureQrPayloadSource(v: unknown): v is CaptureQrPayloadSource {
  return typeof v === 'string' && (CAPTURE_QR_PAYLOAD_SOURCES as readonly string[]).includes(v);
}

/** The longest `decoder` label a supplied payload may carry (`phone-scanner`, `plugin:<id>`, ...). */
export const CAPTURE_QR_DECODER_MAX = 64;
