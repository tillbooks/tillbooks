/**
 * A15's reminder letter: a deterministic render over the FROZEN rows of an issued run, per debtor.
 *
 * NOTHING BINARY IS STORED, AND THE DEMAND IS FROZEN AT ISSUE (D73, owner-decided 31.07.2026).
 * Every FIGURE this letter states comes from issue-time snapshot columns (`overdue_minor`,
 * `principal_minor`, `demanded_fee_minor`, `interest_minor`) that no later write touches: in
 * particular, the C8 fee recovery flips `fee_booked` on the LEDGER side and never the demand, so a
 * reprint of a sent run states exactly the amounts that were mailed, which is what a dispute or a
 * Betreibung needs the reprint to be. A fee recovered after sending joins the NEXT escalation
 * letter (through A16's open item) or ordinary collection, never this one.
 *
 * THE PARTY BLOCKS ARE FROZEN TOO (D233, US-A15.7, superseding critic S4's "party blocks are current"):
 * `issue_dunning_run` writes one party snapshot per debtor (`dunning_item.party_snapshot`: the creditor
 * block, the creditor IBAN, the debtor block, the locale) in the issue transaction, and this render
 * reads it, so a reprint after a change of bank or address is the letter that was mailed and its QR
 * reference still pays to the IBAN it was made for (a QRR works only with its QR-IBAN). A run issued
 * before P2 has no snapshot: it renders today's party rows and says so ("Stand heute").
 * `get_dunning_pdf` remains a true READ (no artifact to version, the A08 export posture), and what
 * `send` retries render between transport attempts is byte-stable because nothing writes between them.
 *
 * THE PAYMENT PART IS PER INVOICE, NOT PER DEBTOR, and the reason is the reference regime: under a
 * QR-IBAN the QRR reference is mandatory and names ONE receivable, so an aggregated per-debtor QR
 * is structurally impossible there. Each overdue invoice therefore gets its own payment-part page,
 * amount = its still-open amount + its fee share, reference = the SAME QRR/SCOR the original
 * invoice carries (seeded from the invoice number, exactly as A11 seeds it), so an incoming payment
 * still matches the invoice through A14/A21. A QR that cannot be built (foreign currency, the v2.4
 * QR-IBAN CHF-only cutover, a charset the IG forbids) degrades to a named reason on the page,
 * never a crash and never a fabricated code: A11's rule that a false explanation on a real letter
 * is worse than none.
 *
 * THE ACCOUNT FREEZES AT ISSUE TOO, WHERE IT IS NOT THE INVOICE'S OWN (D251). An invoice issued with a payment
 * part lends the reminder its frozen account (D232). Where it cannot, or a later re-issue might not (an invoice
 * issued before S1a, or a frozen QR-IBAN on a non-CHF bill, whatever the run date), `issue_dunning_run` resolves it
 * ONCE and freezes it on the run's ITEM with the mode the item was issued under (`reminderAccountAtIssue`,
 * `dunning_item.reminder_account`). Every read and send follows the stored mode and account, never today's
 * setting or bank accounts, so a reprint is the letter that was issued. A D174 re-issue (a reversed fee, an unsent
 * letter) is a new letter: it resolves the account again under the same rule and mode, from the re-taken party
 * snapshot, on the re-issued letter's date (`reissueReminderAccounts`). An item with no stored value (a run issued
 * before D251, or one D251 does not decide) keeps the path it had. The account and the v2.4 cutover are judged by
 * the date the letter PRINTS (`letterDateOf`), which differs from the run date only on a letter re-issued under
 * `dunning.letter_date = today`: from 14.11.2026 no EUR bill names a QR-IBAN, a NULL-column item included (owner,
 * 26.11.2026, a deliberate departure from develop; it also moves a `current`-path EUR reminder of a run dated before the
 * cutover, re-issued on a letter dated from it, onto today's account in its currency, or none, see A11).
 *
 * The letter's fixed legal content (creditor block, overdue list, fee, Verzugszins note, payment
 * part) is the compliance floor G05 may later reskin but never omit (§6b). The register is Sie:
 * this is correspondence to a third party, not the Studio's own de-CH du surface.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { isValidIban, isQrIban } from '../setup/iban.js';
import {
  buildQrBillPayload,
  FrozenPaymentPartError,
  FROZEN_PAYMENT_PART_REASON,
  validateQrBill,
  buildQrrReference,
  buildScorReference,
  isQrCurrency,
  buildSwissQrCodeGraphic,
  renderSwissQrCodePdfOps,
  SwissQrPayloadTooLongError,
  QR_IBAN_CHF_ONLY_FROM,
  QR_CODE_DRAWN_LINE,
  PT_PER_MM,
} from '../sales/index.js';
import type { BuildQrBillInput, QrReferenceType, QrStructuredAddress } from '../sales/index.js';
import { readRun, letterDateOf, parsePartySnapshot, addDaysIso, erasedDebtorDocument } from './reads.js';
import type { ItemRow, PartySnapshot } from './reads.js';
import { letterPages, letterTextLines, letterTextOf } from './letterText.js';
// G05: the template seam (layout-only footer lines on the letter page; see the A11 note).
import { resolveRenderTemplate } from '../customization/documentTemplates.js';
// Verkauf S1a (D232, A11 US-A11.14): the reminder's ACCOUNT comes from the invoice's frozen payload, one source.
import { frozenAccountOf } from '../sales/issuedArtifacts.js';
import { cutoverAccount, resolveCreditorAccount } from '../sales/accountMapping.js';
import type { AccountSource, ResolvedAccount } from '../sales/accountMapping.js';
import { ibanCarryProblem } from '../sales/currencyAccount.js';
import { getSetting } from '../settings/settings.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { erasedRecordRefusal } from '../sales/erasure.js';

/** The QRR regime is CHF-only from the v2.4 cutover; the same constant A11 pins. */
const QR_REFERENCE_CURRENCY = 'CHF';

/** Where the payment-part page places the symbol: the same lower-left position A11 uses. */
const QR_X_PT = 20 * PT_PER_MM;
const QR_Y_PT = 15 * PT_PER_MM;

/** Escape a text string for a PDF literal (backslash and the two parentheses). */
function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** `CHF 1'234.55` for the letter body: the P11 print form, minor units in, apostrophe grouping. */
function letterMoney(minor: number, currency: string): string {
  const negative = minor < 0;
  const absolute = Math.abs(Math.trunc(minor));
  const whole = Math.floor(absolute / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${currency} ${negative ? '-' : ''}${whole}.${String(absolute % 100).padStart(2, '0')}`;
}

/** `31.12.2026` for the letter body. */
function letterDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return y !== undefined && m !== undefined && d !== undefined ? `${d}.${m}.${y}` : iso;
}

/** The letter title per escalation level: the vocabulary the debtor actually receives. */
export function letterTitle(level: number): string {
  const titles = ['Zahlungserinnerung', '2. Mahnung', '3. und letzte Mahnung'];
  return titles[Math.min(Math.max(level, 1), 3) - 1]!;
}

interface WorkspaceRow {
  creditor_name: string | null;
  creditor_address: string | null;
  creditor_iban: string | null;
}

interface ContactAddressRow {
  name: string;
  address_street: string | null;
  address_house_no: string | null;
  address_zip: string | null;
  address_city: string | null;
  address_country: string | null;
  email: string | null;
}

/** One page's text lines, rendered top-down from a y start with a fixed leading. */
function pageContent(lines: readonly { text: string; size?: number }[], extraOps?: string): string {
  let y = 780;
  const parts: string[] = [];
  for (const line of lines) {
    const size = line.size ?? 10;
    y -= size + 5;
    if (line.text.length > 0) {
      parts.push(`BT /F1 ${size} Tf 60 ${y} Td (${pdfEscape(line.text)}) Tj ET`);
    }
  }
  if (extraOps !== undefined) parts.push(extraOps);
  return parts.join('\n');
}

/** Assemble a minimal, valid multi-page PDF from per-page content streams (A11's builder, paged). */
function buildPdf(pages: readonly string[]): string {
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  // Object 1: catalog, object 2: pages, object 3: font; page/content pairs follow.
  const fontId = 3;
  let nextId = 4;
  for (const _ of pages) {
    pageObjectIds.push(nextId);
    nextId += 2;
  }
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  // /WinAnsiEncoding so the umlauts in the letter survive (critic C7): the content stream is
  // latin1, and a base-14 Type1 font with NO /Encoding resolves through StandardEncoding, where
  // 0xFC is `ae` and every ü on a Swiss reminder corrupts. Same fix, same reason, as
  // `src/core/reports/export.ts`; A11's invoice PDF shares the family defect and is filed with the
  // orchestrator rather than edited here (not this capability's file).
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  pages.forEach((content, i) => {
    const pageId = pageObjectIds[i]!;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${pageId + 1} 0 R >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return pdf;
}

interface QrPart {
  documentId: string;
  number: string | null;
  hasQr: boolean;
  reason: string | null;
  ops: string | null;
  amountMinor: number;
  currency: string;
  reference: string | null;
  /**
   * S1a: the IBAN the payment part names, and where it came from (`frozen`: the invoice's own account;
   * `legacy_live`: an invoice issued before S1a; `current`: today's account for an invoice issued without one;
   * `cutover_account`: D251 decision 3, the account in the currency for a frozen QR-IBAN invoice after the cutover).
   */
  iban: string | null;
  accountSource: AccountSourceOfPart | null;
  /** D251: the account (or the reason there is none) was frozen on this item at `issue_dunning_run`. */
  accountFrozenAtIssue: boolean;
  /** D251: the mode the item was issued under (`dunning_item.reminder_account`), or null when D251 decided nothing. */
  accountMode: ReminderAccountMode | null;
}

type AccountSourceOfPart = 'frozen' | 'legacy_live' | 'current' | 'cutover_account';

/**
 * D251 (decisions 2 and 3): the modes an item can be issued under. `freeze` and `profile_only` are
 * `dunning.legacy_reminder_account` (an invoice issued before S1a); `currency_account` and `frozen` are
 * `dunning.reminder_account_after_cutover` (a frozen QR-IBAN invoice on a non-CHF bill, whatever the run date).
 */
export type ReminderAccountMode = 'freeze' | 'profile_only' | 'currency_account' | 'frozen';

/**
 * D251: what `issue_dunning_run` froze on one reminder ITEM, as `dunning_item.reminder_account` stores it (JSON).
 * `rule` names the decision (`legacy`: 2, `cutover`: 3) and `mode` the value the item was issued under, which every
 * later read and send follows. Under `freeze` and `currency_account` the item also holds the account it asks to be
 * paid into (`iban`, the bank account row it is or null for the company IBAN, where it came from, the reference
 * type and the reference) or the named reason it has none (`none`). Under `profile_only` and `frozen` it holds the
 * mode only: the account is the party snapshot's, or the invoice's own. Written by two transactions only: the issue,
 * and the D174 re-issue of a letter nothing of which has left (`reissueReminderAccounts`, same rule and mode).
 */
export interface ReminderAccount {
  v: 1;
  rule: 'legacy' | 'cutover';
  mode: ReminderAccountMode;
  iban?: string | null;
  bankAccountId?: string | null;
  from?: AccountSource;
  referenceType?: QrReferenceType | null;
  reference?: string | null;
  none?: string;
}

const MODES_OF_RULE: Readonly<Record<ReminderAccount['rule'], readonly ReminderAccountMode[]>> = {
  legacy: ['freeze', 'profile_only'],
  cutover: ['currency_account', 'frozen'],
};

/**
 * Parse a stored reminder account: null when the item froze none (issued before D251, or nothing of D251 applies),
 * `unreadable` when the column holds anything the engine never writes (the item then has no payment part, never a
 * guess). Pure.
 */
export function parseReminderAccount(raw: string | null | undefined): ReminderAccount | null | 'unreadable' {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  let parsed: ReminderAccount;
  try {
    parsed = JSON.parse(raw) as ReminderAccount;
  } catch {
    return 'unreadable';
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1) return 'unreadable';
  const modes = parsed.rule === 'legacy' || parsed.rule === 'cutover' ? MODES_OF_RULE[parsed.rule] : undefined;
  return modes !== undefined && modes.includes(parsed.mode) ? parsed : 'unreadable';
}

/** `dunning.legacy_reminder_account` as an issue reads it, failing closed to the default `freeze`. */
function legacyReminderModeOf(ctx: WorkspaceContext): 'freeze' | 'profile_only' {
  return getSetting(ctx, 'dunning.legacy_reminder_account') === 'profile_only' ? 'profile_only' : 'freeze';
}

/** `dunning.reminder_account_after_cutover` as an issue reads it, failing closed to the default `currency_account`. */
function cutoverReminderModeOf(ctx: WorkspaceContext): 'currency_account' | 'frozen' {
  return getSetting(ctx, 'dunning.reminder_account_after_cutover') === 'frozen' ? 'frozen' : 'currency_account';
}

type Refusal = { ok: false; error: string };
const refused = (r: ResolvedAccount | Refusal): r is Refusal => (r as { ok?: boolean }).ok === false;

/** D251 decision 1 on a reminder, dated by its letter: `profileIban` unless the chosen or the one account replaces it. */
function accountAfterCutover(ctx: WorkspaceContext, profileIban: string | null, currency: string, runDate: string, documentId: string): ResolvedAccount | Refusal {
  return cutoverAccount(
    ctx,
    profileIban,
    currency,
    runDate,
    getSetting(ctx, 'invoices.bank_account_by_currency'),
    getSetting(ctx, 'invoices.currency_account_fallback'),
    { documentId },
  ) as ResolvedAccount | Refusal;
}

/** The reference a payment part on `iban` pairs with: QRR for a QR-IBAN, SCOR otherwise, seeded from the number. */
function referenceFor(iban: string | null, number: string | null): { referenceType: QrReferenceType | null; reference: string | null } {
  if (iban === null || !isValidIban(iban)) return { referenceType: null, reference: null };
  const referenceType: QrReferenceType = isQrIban(iban) ? 'QRR' : 'SCOR';
  if (number === null) return { referenceType, reference: null };
  return { referenceType, reference: referenceType === 'QRR' ? buildQrrReference(number) : buildScorReference(number) };
}

/** The account half of a frozen value: the account resolved, or the reason none can carry the run's bill. */
function heldAccountOf(r: ResolvedAccount | Refusal, currency: string, runDate: string, number: string | null): Partial<ReminderAccount> {
  if (refused(r)) return { none: r.error };
  // An account that cannot carry this bill (a QR-IBAN on a non-CHF bill from the cutover: no account in the
  // currency could take over, or `invoices.currency_account_fallback = off`) is frozen as that reason, so a masked
  // copy (whose test IBAN is never a QR-IBAN) can never give the item a payment part the book never had.
  if (r.iban !== null && ibanCarryProblem(r.iban, currency, runDate) === 'qr_iban_chf_only') return { none: 'qr_iban_chf_only' };
  return { iban: r.iban, bankAccountId: r.bankAccountId, from: r.source, ...referenceFor(r.iban, number) };
}

/**
 * D251: the value `issue_dunning_run` freezes on one item (`dunning_item.reminder_account`, JSON), or null when
 * D251 decides nothing for it (the item then reads the invoice's own frozen account, or under
 * `dunning.frozen_null_account` today's, exactly as before). Called once per item, inside the issue transaction;
 * `profileIban` is the IBAN the debtor's party snapshot froze in that same transaction. Reads the settings ONCE,
 * here: the mode it stores is the one every later read and send follows.
 *
 *  - An invoice issued before S1a: `dunning.legacy_reminder_account`. `freeze` (default): the profile IBAN, or
 *    from the v2.4 cutover the mapped or the one account in the item's currency (`cutoverAccount`), with its
 *    reference, or the reason there is none. `profile_only`: the mode alone (the party snapshot's IBAN, as before).
 *  - A frozen invoice whose account is a QR-IBAN on a non-CHF bill, WHATEVER the run date (D251 x D174: a run dated
 *    before the cutover can be re-issued on a letter dated after it, and that re-issue needs the mode):
 *    `dunning.reminder_account_after_cutover`. `currency_account` (default): from the cutover the account
 *    `cutoverAccount` names, with a SCOR reference from the invoice number (A14's `documentReferences` matches it to
 *    the invoice), or the reason there is none; before it the mode alone, which reads as the invoice's own frozen
 *    account (the letter the run always printed). `frozen`: the mode alone (D232's one source). The invoice keeps
 *    its v2.3 bill.
 */
export function reminderAccountAtIssue(
  ctx: WorkspaceContext,
  item: { documentId: string; currency: string; number: string | null },
  profileIban: string | null,
  runDate: string,
): string | null {
  const frozen = frozenAccountOf(ctx, item.documentId);
  if (frozen.kind === 'legacy_live') return freezeValue(ctx, 'legacy', legacyReminderModeOf(ctx), item, profileIban, runDate);
  if (frozen.kind !== 'frozen') return null;
  if (!cutoverCanReach(frozen.account.iban, item.currency)) return null;
  return freezeValue(ctx, 'cutover', cutoverReminderModeOf(ctx), item, frozen.account.iban, runDate);
}

/** A frozen account decision 3 can reach on some letter date: a QR-IBAN on a non-CHF bill (from the cutover on). */
function cutoverCanReach(iban: string, currency: string): boolean {
  return ibanCarryProblem(iban, currency, QR_IBAN_CHF_ONLY_FROM) === 'qr_iban_chf_only';
}

/**
 * A `cutover` value holding the mode alone under `currency_account`: stored by a run, or a re-issue, whose letter is
 * dated before the cutover, where the invoice's own frozen QR-IBAN still carries the bill. It reads as that account
 * (`heldItemAccount`); a re-issue dated from the cutover resolves it (`freezeValue`).
 */
function unresolvedCutover(held: ReminderAccount): boolean {
  return held.rule === 'cutover' && held.mode === 'currency_account' && held.iban === undefined && held.none === undefined;
}

/**
 * The stored value of one item under `rule` and `mode`, its account resolved from `baseIban` on `onDate`: the
 * company IBAN the letter's party snapshot holds (rule `legacy`), or the invoice's own frozen QR-IBAN (rule
 * `cutover`). Under `profile_only` and `frozen` the mode alone. Shared by the issue and by the D174 re-issue, so
 * a re-issue whose inputs did not move yields the very string the issue stored.
 */
function freezeValue(
  ctx: WorkspaceContext,
  rule: ReminderAccount['rule'],
  mode: ReminderAccountMode,
  item: { documentId: string; currency: string; number: string | null },
  baseIban: string | null,
  onDate: string,
): string {
  if (mode === 'profile_only' || mode === 'frozen') return JSON.stringify({ v: 1, rule, mode } satisfies ReminderAccount);
  // Decision 3 before the cutover: the invoice's own QR-IBAN carries the bill, so the mode alone (its own account).
  if (rule === 'cutover' && ibanCarryProblem(baseIban, item.currency, onDate) !== 'qr_iban_chf_only') {
    return JSON.stringify({ v: 1, rule, mode } satisfies ReminderAccount);
  }
  const held = heldAccountOf(accountAfterCutover(ctx, baseIban, item.currency, onDate, item.documentId), item.currency, onDate, item.number);
  return JSON.stringify({ v: 1, rule, mode, ...held } satisfies ReminderAccount);
}

/**
 * D251 x D174 (owner, 26.11.2026): a re-issued letter is a new letter, so the account each of its items froze is
 * resolved AGAIN when `refreezeUnsentWithoutFee` re-issues it, in that transaction, next to the party snapshot it
 * re-takes (D233). Each item keeps the rule and the mode it was ISSUED under (never today's
 * `dunning.legacy_reminder_account` or `dunning.reminder_account_after_cutover`); the account is resolved as a new
 * letter's is: from the company IBAN of the letter's party snapshot as it now stands (rule `legacy`) or from the
 * invoice's own frozen account (rule `cutover`), with today's bank accounts and `invoices.*` account keys, on the
 * date the re-issued letter prints (`letterDateOf`: the run date, or under `dunning.letter_date = today` the day of
 * the re-issue, which can lie after the v2.4 cutover when the run date does not). So from 14.11.2026 a EUR bill
 * never names a QR-IBAN, and the letter and its own row name one company IBAN.
 *
 * Writes only an item whose value moves; returns how many it rewrote. Never touches an item with no stored value
 * (a run issued before D251, or one D251 decided nothing for: develop's path), an unreadable one, a `cutover` item
 * whose invoice holds no frozen account (a masked copy), or a sent item. §H-TENANT on every statement. Idempotent:
 * the caller re-issues a letter once (only while an item still demands the fee), and the same inputs give the same
 * string. The caller has checked that nothing of the debtor's group has left.
 */
export function reissueReminderAccounts(ctx: WorkspaceContext, run: { id: string; run_date: string }, debtorId: string): number {
  const items = ctx.store.db
    .prepare(
      `SELECT id, document_id, currency, number, reminder_account, party_snapshot FROM dunning_item
        WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? AND sent_at IS NULL ORDER BY id`,
    )
    .all(ctx.workspaceId, run.id, debtorId) as Pick<ItemRow, 'id' | 'document_id' | 'currency' | 'number' | 'reminder_account' | 'party_snapshot'>[];
  if (!items.some((i) => i.reminder_account !== null && i.reminder_account !== undefined)) return 0;
  // The company IBAN the re-issued letter prints: its party snapshot's (the renderer reads the first one), else,
  // for a debtor with no snapshot, the profile's, exactly as `issue_dunning_run` chose it.
  const snapshot = items.map((i) => parsePartySnapshot(i.party_snapshot)).find((s) => s !== null) ?? null;
  const profileIban = snapshot !== null ? snapshot.creditorIban : workspaceCreditorIbanOf(ctx);
  const onDate = letterDateOf(ctx, run, debtorId);
  const update = ctx.store.db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE workspace_id = ? AND id = ? AND sent_at IS NULL');
  let rewritten = 0;
  for (const item of items) {
    const raw = item.reminder_account ?? null;
    const next = reminderAccountAtReissue(ctx, { documentId: item.document_id, currency: item.currency, number: item.number }, raw, profileIban, onDate);
    if (next === raw) continue;
    rewritten += update.run(next, ctx.workspaceId, item.id).changes;
  }
  return rewritten;
}

/** One item's value at a re-issue: its stored rule and mode, re-resolved; the stored string where none applies. */
function reminderAccountAtReissue(
  ctx: WorkspaceContext,
  item: { documentId: string; currency: string; number: string | null },
  raw: string | null,
  profileIban: string | null,
  onDate: string,
): string | null {
  const held = parseReminderAccount(raw);
  if (held === null || held === 'unreadable') return raw;
  if (held.rule === 'legacy') return freezeValue(ctx, 'legacy', held.mode, item, profileIban, onDate);
  const frozen = frozenAccountOf(ctx, item.documentId);
  if (frozen.kind !== 'frozen') return raw;
  return freezeValue(ctx, 'cutover', held.mode, item, frozen.account.iban, onDate);
}

/** The company profile's IBAN now: what the renderer reads for a debtor with no party snapshot. */
function workspaceCreditorIbanOf(ctx: WorkspaceContext): string | null {
  const ws = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as { creditor_iban: string | null } | undefined;
  return ws?.creditor_iban ?? null;
}

/**
 * The account a reminder item asks to be paid into (Verkauf S1a, D232, A11 US-A11.14; D251). Not gated by the
 * debtor's erasure: the creditor's data. `referenceType` and `reference` are null where the renderer derives them
 * from the IBAN and the invoice number (QRR for a QR-IBAN, SCOR otherwise), as it always has.
 */
type ItemAccount =
  | {
      kind: 'account';
      iban: string | null;
      creditor: QrStructuredAddress | null;
      referenceType: QrReferenceType | null;
      reference: string | null;
      source: AccountSourceOfPart;
      atIssue: boolean;
      mode: ReminderAccountMode | null;
    }
  | { kind: 'none'; reason: string; source: AccountSourceOfPart | null; atIssue: boolean; mode: ReminderAccountMode | null };

/**
 * One item's account. An item that froze a D251 value at issue follows it (`heldItemAccount`), whatever the
 * settings or the bank accounts say by now. Every other item takes the path it had before D251, unchanged:
 *  - an invoice issued with a payment part: the IBAN, the creditor and the reference parsed from its stored
 *    payload, never today's;
 *  - one issued before S1a (`legacy_live`): the IBAN the reminder's party snapshot froze (D233), else on a run
 *    issued before P2 today's creditor IBAN;
 *  - one issued without one: `dunning.frozen_null_account` (`none`, or `current` with one audit row).
 */
function itemAccount(ctx: WorkspaceContext, item: ItemRow, liveIban: string | null, liveCreditor: QrStructuredAddress | null, letterDate: string): ItemAccount {
  const held = parseReminderAccount(item.reminder_account);
  if (held === 'unreadable') return { kind: 'none', reason: 'reminder_account_unreadable', source: null, atIssue: true, mode: null };
  if (held !== null) return heldItemAccount(ctx, item, held, liveIban, liveCreditor, letterDate);
  return accountBeforeD251(ctx, item, liveIban, liveCreditor, letterDate);
}

/** The path every item had before D251 (`itemAccount`'s list), dated by the letter. */
function accountBeforeD251(ctx: WorkspaceContext, item: ItemRow, liveIban: string | null, liveCreditor: QrStructuredAddress | null, letterDate: string): ItemAccount {
  const frozen = frozenAccountOf(ctx, item.document_id);
  if (frozen.kind === 'frozen') {
    const a = frozen.account;
    return { kind: 'account', iban: a.iban, creditor: a.creditor, referenceType: a.referenceType, reference: a.reference, source: 'frozen', atIssue: false, mode: null };
  }
  if (frozen.kind === 'legacy_live') {
    return { kind: 'account', iban: liveIban, creditor: liveCreditor, referenceType: null, reference: null, source: 'legacy_live', atIssue: false, mode: null };
  }
  if (getSetting(ctx, 'dunning.frozen_null_account') !== 'current') return { kind: 'none', reason: 'issued_without_payment_part', source: null, atIssue: false, mode: null };
  const resolved = resolveCreditorAccount(ctx, item.currency, letterDate, getSetting(ctx, 'invoices.bank_account_by_currency'), getSetting(ctx, 'invoices.currency_account_fallback'), { documentId: item.document_id });
  if ((resolved as { ok?: boolean }).ok === false) return { kind: 'none', reason: (resolved as { error: string }).error, source: null, atIssue: false, mode: null };
  // The audit row is written by issue and by send (`recordCurrentAccountUse`), never here: this is a read.
  return {
    kind: 'account',
    iban: (resolved as { iban: string | null }).iban,
    creditor: liveCreditor,
    referenceType: null,
    reference: null,
    source: 'current',
    atIssue: false,
    mode: null,
  };
}

/**
 * D251: the account of an item that froze a value at issue, by the mode stored with it.
 *  - `freeze` (an invoice issued before S1a): the account frozen on the item, with the creditor block the party
 *    snapshot froze, or the reason there is none.
 *  - `profile_only`: the IBAN the party snapshot froze, the reminder as it printed before D251.
 *  - `currency_account` (a frozen QR-IBAN invoice after the cutover): the account frozen on the item and its SCOR
 *    reference, with the invoice's own frozen creditor block (on a masked environment copy, whose invoices hold no
 *    payment part, the party snapshot's masked one), or the reason there is none.
 *  - `frozen`, and `currency_account` with the mode alone (a letter dated before the cutover): the invoice's own
 *    frozen account (D232's one source); the renderer judges it by the letter date, so under `frozen` no payment
 *    part from the cutover. On a masked copy (no frozen account): from the cutover no payment part, before it the
 *    path the item had before D251.
 */
function heldItemAccount(
  ctx: WorkspaceContext,
  item: ItemRow,
  held: ReminderAccount,
  liveIban: string | null,
  liveCreditor: QrStructuredAddress | null,
  letterDate: string,
): ItemAccount {
  const mode = held.mode;
  if (held.rule === 'cutover') {
    const frozen = frozenAccountOf(ctx, item.document_id);
    if (mode === 'frozen' || unresolvedCutover(held)) {
      if (frozen.kind !== 'frozen') {
        if (letterDate < QR_IBAN_CHF_ONLY_FROM) return { ...accountBeforeD251(ctx, item, liveIban, liveCreditor, letterDate), mode };
        return { kind: 'none', reason: 'qr_iban_chf_only', source: 'frozen', atIssue: false, mode };
      }
      const a = frozen.account;
      return { kind: 'account', iban: a.iban, creditor: a.creditor, referenceType: a.referenceType, reference: a.reference, source: 'frozen', atIssue: false, mode };
    }
    if (held.none !== undefined) return { kind: 'none', reason: held.none, source: 'cutover_account', atIssue: true, mode };
    return {
      kind: 'account',
      iban: held.iban ?? null,
      creditor: frozen.kind === 'frozen' ? frozen.account.creditor : liveCreditor,
      referenceType: held.referenceType ?? null,
      reference: held.reference ?? null,
      source: 'cutover_account',
      atIssue: true,
      mode,
    };
  }
  if (mode === 'profile_only') {
    return { kind: 'account', iban: liveIban, creditor: liveCreditor, referenceType: null, reference: null, source: 'legacy_live', atIssue: false, mode };
  }
  if (held.none !== undefined) return { kind: 'none', reason: held.none, source: 'legacy_live', atIssue: true, mode };
  return {
    kind: 'account',
    iban: held.iban ?? null,
    creditor: liveCreditor,
    referenceType: held.referenceType ?? null,
    reference: held.reference ?? null,
    source: 'legacy_live',
    atIssue: true,
    mode,
  };
}

/**
 * The action of D251's "attempted" audit row: `reminder_account_attempted: <runId> <account>`, on the reminder ITEM,
 * where `<account>` is `bank_account:<id>` or `company_iban` (the company IBAN the item froze). Never the IBAN itself:
 * audit text is hash-chained and no environment copy can mask it, while the item's own column holding the IBAN is
 * masked (`landscape/sanitize.ts`).
 */
export const REMINDER_ACCOUNT_ATTEMPTED_ACTION = 'reminder_account_attempted';

/**
 * D251: the letter of one debtor is about to reach the relay, and its outcome may stay unknown (the relay throws,
 * the item stays `dispatching` and counts as sent). Written by `send_dunning_run` in the SAME transaction that
 * commits `dispatching`, BEFORE the relay is called: ONE audit row per item whose letter carries an account frozen
 * on it (`freeze` or `currency_account` with an account), naming the run and, through the item, that account. So
 * every attempt leaves one, whatever the relay then answers: a send the relay took, one it refused (`ok:false`,
 * which clears the marker) and one whose outcome stays unknown (it throws). The row records the attempt, not the
 * outcome; the dispatch record (`dispatches`) and the item's `sent_at` / `send_error` tell the outcomes apart.
 * Idempotent per item, run and account: a retry after `ok:false` writes nothing more.
 */
export function recordReminderAccountAttempt(ctx: WorkspaceContext, runId: string, items: readonly ItemRow[]): void {
  for (const item of items) {
    const held = parseReminderAccount(item.reminder_account);
    if (held === null || held === 'unreadable' || held.none !== undefined) continue;
    if (held.mode !== 'freeze' && held.mode !== 'currency_account') continue;
    if (typeof held.iban !== 'string' || held.iban.length === 0) continue;
    const account = typeof held.bankAccountId === 'string' && held.bankAccountId.length > 0 ? `bank_account:${held.bankAccountId}` : 'company_iban';
    const action = `${REMINDER_ACCOUNT_ATTEMPTED_ACTION}: ${runId} ${account}`;
    const recorded = ctx.store.db
      .prepare("SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action = ?")
      .get(ctx.workspaceId, item.id, action);
    if (recorded !== undefined) continue;
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      { entityKind: 'dunning_item', entityId: item.id, action, actor: ctx.actor, at: ctx.clock.now() },
    );
  }
}

/**
 * Verkauf S1a (`dunning.frozen_null_account` = `current`): one audit row per reminder ITEM (this invoice in this
 * run) whose letter asks to be paid into TODAY's account because its invoice was issued without a payment part
 * (critic minor 7: never one per render). Written by the two acts that put the letter out, `issue_dunning_run`
 * and `send_dunning_run`, inside their transactions; `get_dunning_pdf` is a true read and writes nothing
 * (integration critic minor 4a). Idempotent per item and run.
 */
export function recordCurrentAccountUse(ctx: WorkspaceContext, run: { id: string; run_date: string }, items: readonly ItemRow[]): void {
  if (getSetting(ctx, 'dunning.frozen_null_account') !== 'current') return;
  for (const item of items) {
    const frozen = frozenAccountOf(ctx, item.document_id);
    if (frozen.kind === 'frozen' || frozen.kind === 'legacy_live') continue;
    // Dated as the renderer dates it: the letter's own date (D251 x D174; the run date unless re-issued under today).
    const resolved = resolveCreditorAccount(ctx, item.currency, letterDateOf(ctx, run, item.debtor_id), getSetting(ctx, 'invoices.bank_account_by_currency'), getSetting(ctx, 'invoices.currency_account_fallback'), { documentId: item.document_id });
    if ((resolved as { ok?: boolean }).ok === false) continue;
    const action = `reminder_current_account: ${run.id}`;
    const recorded = ctx.store.db
      .prepare("SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document' AND entity_id = ? AND action = ?")
      .get(ctx.workspaceId, item.document_id, action);
    if (recorded !== undefined) continue;
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      { entityKind: 'document', entityId: item.document_id, action, actor: ctx.actor, at: ctx.clock.now() },
    );
  }
}

/** Resolve one item's payment part, or the named reason it has none. Never throws, never invents. */
function resolveItemQr(
  ctx: WorkspaceContext,
  item: ItemRow,
  account: ItemAccount,
  debtor: QrStructuredAddress,
  letterDate: string,
): QrPart {
  const iban = account.kind === 'none' ? null : account.iban;
  const creditor = account.kind === 'none' ? null : account.creditor;
  // THE PAYMENT PART ASKS FOR THE FROZEN DEMAND (C6 + D73): the item's open claim plus the fee
  // exactly as it stood at issue (`demanded_fee_minor`, which equals the fee iff it booked then).
  // A period-skipped fee is deferred, not demanded, and a recovery later never changes this slip:
  // a customer who scans it must never overpay into an unexplained Guthaben, and a reprint must be
  // the mailed slip.
  const amountMinor = item.overdue_minor + item.demanded_fee_minor;
  const base: Omit<QrPart, 'hasQr' | 'reason' | 'ops' | 'reference' | 'iban'> = {
    documentId: item.document_id,
    number: item.number,
    amountMinor,
    currency: item.currency,
    accountSource: account.source,
    accountFrozenAtIssue: account.atIssue,
    accountMode: account.mode,
  };
  const none = (reason: string): QrPart => ({ ...base, hasQr: false, reason, ops: null, reference: null, iban: null });
  if (account.kind === 'none') return none(account.reason);

  if (iban === null || iban.length === 0 || !isValidIban(iban)) return none('needs_qr_iban');
  if (creditor === null) return none('needs_creditor_address');
  if (!isQrCurrency(item.currency)) return none('unsupported_currency');
  if (amountMinor <= 0) return none('zero_open');
  if (item.number === null) return none('no_invoice_number');
  if (isQrIban(iban) && item.currency !== QR_REFERENCE_CURRENCY && letterDate >= QR_IBAN_CHF_ONLY_FROM) {
    return none('qr_iban_chf_only');
  }

  // A frozen account (the invoice's, or the one this item froze at issue, D251): the reference it was frozen with;
  // else derived as before, QRR for a QR-IBAN and SCOR otherwise, from the invoice number.
  const referenceType: QrReferenceType = account.referenceType ?? (isQrIban(iban) ? 'QRR' : 'SCOR');
  const reference =
    account.reference ?? (referenceType === 'QRR' ? buildQrrReference(item.number) : buildScorReference(item.number));

  const qrInput: BuildQrBillInput = {
    iban,
    creditor,
    amountMinor,
    currency: item.currency,
    debtor,
    referenceType,
    reference,
    unstructuredMessage: `${letterTitle(item.level)} Rechnung ${item.number}`,
    billingInfo: null,
    ebillIdentifier: null,
  };
  const issues = validateQrBill(qrInput);
  if (issues.length > 0) return none(`invalid_qr_bill:${issues[0]!.field}`);

  try {
    const payload = buildQrBillPayload(ctx, qrInput).swissQrPayload;
    const symbol = buildSwissQrCodeGraphic(payload);
    const ops = renderSwissQrCodePdfOps(symbol, { xPt: QR_X_PT, yPt: QR_Y_PT });
    return { ...base, hasQr: true, reason: null, ops, reference, iban };
  } catch (e) {
    if (e instanceof SwissQrPayloadTooLongError) return none('swiss_qr_payload_too_long');
    // Guard 2 at this boundary: named, never an unexpected error (critic minor 11).
    if (e instanceof FrozenPaymentPartError) return none(FROZEN_PAYMENT_PART_REASON);
    throw e;
  }
}

type Parties =
  | { ok: true; creditor: QrStructuredAddress; debtor: QrStructuredAddress; creditorIban: string | null; debtorEmail: string | null }
  | { ok: false; result: Result };

/** D233 (US-A15.7): the party blocks frozen at issue. */
function partiesFromSnapshot(snap: PartySnapshot): Parties {
  return { ok: true, creditor: { ...snap.creditor }, debtor: { ...snap.debtor }, creditorIban: snap.creditorIban, debtorEmail: snap.debtorEmail };
}

/** The party blocks as they stand today: a run issued before P2 (no snapshot). */
function liveParties(ctx: WorkspaceContext, runId: string, debtorId: string): Parties {
  const ws = ctx.store.db
    .prepare('SELECT creditor_name, creditor_address, creditor_iban FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as WorkspaceRow | undefined;
  if (ws === undefined || ws.creditor_name === null || ws.creditor_address === null) {
    return { ok: false, result: err('needs_creditor_address', { runId }) };
  }
  const creditorParsed = JSON.parse(ws.creditor_address) as {
    street?: string;
    buildingNo?: string;
    zip?: string;
    town?: string;
    country?: string;
  };
  const contact = ctx.store.db
    .prepare(
      `SELECT name, address_street, address_house_no, address_zip, address_city, address_country, email
         FROM contact WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, debtorId) as ContactAddressRow | undefined;
  if (contact === undefined) return { ok: false, result: err('not_found', { debtorId }) };
  return {
    ok: true,
    creditor: {
      name: ws.creditor_name,
      street: creditorParsed.street ?? null,
      buildingNo: creditorParsed.buildingNo ?? null,
      postalCode: creditorParsed.zip ?? '',
      town: creditorParsed.town ?? '',
      country: creditorParsed.country ?? '',
    },
    debtor: {
      name: contact.name,
      street: contact.address_street,
      buildingNo: contact.address_house_no,
      postalCode: contact.address_zip ?? '',
      town: contact.address_city ?? '',
      country: contact.address_country ?? '',
    },
    creditorIban: ws.creditor_iban,
    debtorEmail: contact.email,
  };
}

export interface RenderDunningPdfInput {
  runId?: string;
  debtorId?: string;
  /** G05 preview override only: render under this template instead of the run's frozen snapshot. */
  templateId?: string;
}

/**
 * The letter for one debtor of one issued run: page 1 the reminder, then one payment-part page per
 * overdue invoice. A `proposed` run has no letter (M-1's shape: the figures have not frozen), and
 * a missing creditor block refuses with the A00 CTA rather than printing a letter with no sender.
 */
export function renderDunningPdf(ctx: WorkspaceContext, input: RenderDunningPdfInput): Result {
  const guard = requireString(input.runId, 'runId') ?? requireString(input.debtorId, 'debtorId');
  if (guard) return guard;

  const run = readRun(ctx, input.runId as string);
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.status === 'proposed') {
    return err('not_available', { runId: run.id, status: run.status, reason: 'proposed_run_has_no_letter' });
  }

  const items = ctx.store.db
    .prepare(
      `SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ?
        ORDER BY due_date, number`,
    )
    .all(ctx.workspaceId, run.id, input.debtorId) as ItemRow[];
  if (items.length === 0) return err('not_found', { runId: run.id, debtorId: input.debtorId });

  // C00 x D233 (integration critic blocker): the party snapshot frozen at issue still names an erased debtor
  // (name, address, email). It is the retained record (OR 958f), so S1a's rule applies exactly: a person
  // holding `export` reads it back, every agent seat and every other caller get `permission_denied`.
  const erasedDocument = erasedDebtorDocument(ctx, input.debtorId as string, items);
  if (erasedDocument !== null) {
    const refused = erasedRecordRefusal(ctx, erasedDocument);
    if (refused !== null) return { ...refused, runId: run.id, debtorId: input.debtorId } as Result;
  }

  // D233 (US-A15.7): the snapshot frozen at issue wins; a run issued before P2 reads today's rows.
  const snapshot = items.map((i) => parsePartySnapshot(i.party_snapshot)).find((x) => x !== null) ?? null;
  const parties = snapshot !== null ? partiesFromSnapshot(snapshot) : liveParties(ctx, run.id, input.debtorId as string);
  if (!parties.ok) return parties.result;
  const { creditor, debtor, creditorIban, debtorEmail } = parties;
  const creditorName = creditor.name;
  const debtorName = debtor.name;
  const letterDay = letterDateOf(ctx, run, input.debtorId as string);

  const level = Math.max(...items.map((i) => i.level));
  // C6 + D73: every figure on this letter is the FROZEN demand. `demanded_fee_minor` is the fee as
  // it stood at issue; a period-skipped fee is on the record but in no total, no fee line and no
  // payment part, and a recovery later books it without ever revisiting this letter.
  const demandedFee = (i: ItemRow) => i.demanded_fee_minor;
  const totalsByCurrency = new Map<string, number>();
  for (const i of items) {
    totalsByCurrency.set(i.currency, (totalsByCurrency.get(i.currency) ?? 0) + i.overdue_minor + demandedFee(i));
  }
  const feeTotal = items.reduce((n, i) => n + demandedFee(i), 0);
  // D233 (US-A15.10): the note is one figure per currency, as the totals are (Section H-FX: never summed
  // across currencies).
  const interestByCurrency = new Map<string, { minor: number; from: string | null }>();
  for (const i of items) {
    if ((i.interest_minor ?? 0) <= 0) continue;
    const cur = interestByCurrency.get(i.currency) ?? { minor: 0, from: null };
    cur.minor += i.interest_minor ?? 0;
    if (i.interest_from !== null && (cur.from === null || i.interest_from < cur.from)) cur.from = i.interest_from;
    interestByCurrency.set(i.currency, cur);
  }
  // D233 (US-A15.8): the pay-by date per item, the letter date plus the window frozen at issue.
  const payBy = (i: ItemRow): string | null => (i.deadline_days === null ? null : addDaysIso(letterDay, i.deadline_days));
  const payByDates = [...new Set(items.map(payBy).filter((d): d is string => d !== null))];

  const ownText = letterTextOf(items);
  // Page 1: the reminder. Fixed legal content: sender, recipient, date, title, the overdue list,
  // fee, interest note, and the request to pay.
  const letter: { text: string; size?: number }[] = [
    { text: creditorName, size: 11 },
    { text: `${creditor.street ?? ''} ${creditor.buildingNo ?? ''}`.trim() },
    { text: `${creditor.postalCode} ${creditor.town}`.trim() },
    { text: '' },
    { text: debtorName },
    { text: `${debtor.street ?? ''} ${debtor.buildingNo ?? ''}`.trim() },
    { text: `${debtor.postalCode} ${debtor.town}`.trim() },
    { text: '' },
    { text: `${creditor.town}, ${letterDate(letterDay)}` },
    { text: '' },
    { text: letterTitle(level), size: 14 },
    { text: '' },
    { text: 'Sehr geehrte Damen und Herren' },
    { text: '' },
    // D344 (US-A15.33): what a person added to this one letter before it was issued.
    ...(ownText === null ? [] : [...letterTextLines(ownText), { text: '' }]),
    { text: 'Für die folgenden Rechnungen konnten wir noch keinen Zahlungseingang feststellen:' },
    { text: '' },
  ];
  for (const i of items) {
    const due = i.due_date === null ? '' : `, fällig am ${letterDate(i.due_date)}`;
    // N5: earlier Mahngebühren are ITEMISED, never silently folded into the invoice's own figure.
    // `principal_minor = 0` ON AN ISSUED ITEM MEANS "NOT SNAPSHOTTED", NOT "PAID" (critic S2): fall
    // back to `overdue_minor`, which reproduces the pre-D73 letter exactly.
    const principalMinor = i.principal_minor > 0 ? i.principal_minor : i.overdue_minor;
    const priorFees = i.overdue_minor - principalMinor;
    const open =
      priorFees > 0
        ? `offen ${letterMoney(principalMinor, i.currency)}, zzgl. bereits verrechnete Mahngebühren ${letterMoney(priorFees, i.currency)}`
        : `offen ${letterMoney(i.overdue_minor, i.currency)}`;
    const until = payBy(i);
    letter.push({
      text: `Rechnung ${i.number ?? i.document_id}${due}: ${open} (${i.days_overdue} Tage überfällig)${until === null ? '' : `, zahlbar bis ${letterDate(until)}`}`,
    });
  }
  letter.push({ text: '' });
  if (feeTotal > 0) {
    const feeCurrency = items.find((i) => demandedFee(i) > 0)?.currency ?? 'CHF';
    letter.push({ text: `Mahngebühr: ${letterMoney(feeTotal, feeCurrency)}` });
  }
  for (const [currency, total] of totalsByCurrency) {
    letter.push({ text: `Total offener Betrag: ${letterMoney(total, currency)}`, size: 11 });
  }
  if (interestByCurrency.size > 0) {
    letter.push({ text: '' });
    for (const [currency, note] of interestByCurrency) {
      const since = note.from === null ? '' : ` seit ${letterDate(note.from)}`;
      letter.push({
        text: `Hinweis: Der aufgelaufene Verzugszins (Art. 104 OR)${since} beträgt ${letterMoney(note.minor, currency)}. Er ist in den obigen Beträgen nicht enthalten.`,
      });
    }
  }
  // One Swiss QR Code page per invoice, resolved here so the letter can say truthfully what follows.
  // This renderer draws the Swiss QR Code alone, not the SIX payment part with its receipt, so the
  // letter no longer promises "beiliegende Zahlteile" (critic phase0-installable r2, R2-4; the invoice
  // PDF's own line is `QR_CODE_DRAWN_LINE`, reused on each page below).
  // S1a's per-invoice frozen account wins (US-A11.14); an invoice issued before S1a falls back to the
  // reminder's party snapshot (D233, US-A15.7), else, on a run issued before P2, to today's rows.
  // D251 x D174 (owner, 26.11.2026): the account and the v2.4 cutover are judged by the date the letter PRINTS,
  // the run date unless the letter was re-issued under `dunning.letter_date = today` (then the re-issue day). From
  // 14.11.2026 no EUR bill names a QR-IBAN, a re-issued letter of an older run included.
  const qrParts = items.map((i) => resolveItemQr(ctx, i, itemAccount(ctx, i, creditorIban, creditor, letterDay), debtor, letterDay));
  const withCode = qrParts.filter((p) => p.hasQr).length;
  letter.push({ text: '' });
  letter.push({
    text:
      payByDates.length === 1
        ? `Wir bitten Sie, den offenen Betrag bis ${letterDate(payByDates[0]!)} zu begleichen.`
        : payByDates.length > 1
          ? 'Wir bitten Sie, die offenen Beträge bis zu den genannten Daten zu begleichen.'
          : 'Wir bitten Sie, den offenen Betrag zu begleichen.',
  });
  if (withCode > 0) {
    letter.push({
      text:
        withCode === qrParts.length
          ? 'Auf den folgenden Seiten steht zu jeder Rechnung ein Swiss QR Code zum Bezahlen'
          : 'Auf den folgenden Seiten steht zu jeder Rechnung, wo verfügbar, ein Swiss QR Code zum Bezahlen',
    });
    letter.push({ text: '(ohne Zahlteil und Empfangsschein).' });
  }
  letter.push({ text: 'Sollte sich Ihre Zahlung mit diesem Schreiben kreuzen, betrachten Sie es bitte als gegenstandslos.' });
  letter.push({ text: '' });
  letter.push({ text: 'Freundliche Grüsse' });
  letter.push({ text: creditorName });
  if (snapshot === null) {
    // D233 (US-A15.7, boundary): a run issued before P2 froze no party blocks; say so on the reprint.
    letter.push({ text: '' });
    letter.push({ text: 'Adressen und Konto: Stand heute', size: 8 });
  }
  // G05: the template seam, the A11 shape. Footer lines only, resolved from the snapshot frozen at
  // issue (or the preview override). Every FIGURE above stays the frozen demand, and the per-invoice
  // QR pages below are untouched: the footer joins the letter page, never a QR page.
  const tpl = resolveRenderTemplate(ctx, {
    documentKind: 'dunning_run',
    table: 'dunning_run',
    rowId: run.id,
    ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
    contactId: input.debtorId ?? null,
  });
  if (tpl.footerLines.length > 0) {
    letter.push({ text: '' });
    for (const line of tpl.footerLines) letter.push({ text: line, size: 9 });
  }

  // One page per invoice: the Swiss QR Code when there is one, else the honest reason.
  const pages: string[] = ownText === null ? [pageContent(letter)] : letterPages(letter).map((lines) => pageContent(lines));
  for (const part of qrParts) {
    const head: { text: string; size?: number }[] = [
      { text: `Rechnung ${part.number ?? part.documentId}`, size: 12 },
      { text: `Betrag: ${letterMoney(part.amountMinor, part.currency)}` },
      part.reference !== null ? { text: `Referenz: ${part.reference}` } : { text: '' },
      part.hasQr
        ? { text: QR_CODE_DRAWN_LINE['de-CH'] }
        : { text: `Swiss QR Code nicht verfügbar (${part.reason ?? 'unbekannt'}).` },
      part.hasQr ? { text: '' } : { text: 'Bitte überweisen Sie den Betrag auf das Konto, das auf der ursprünglichen Rechnung steht.' },
    ];
    pages.push(pageContent(head, part.ops ?? undefined));
  }

  const pdf = buildPdf(pages);
  const pdfBase64 = Buffer.from(pdf, 'latin1').toString('base64');
  return ok({
    pdf: {
      base64: pdfBase64,
      byteLength: Buffer.byteLength(pdf, 'latin1'),
      pages: pages.length,
      level,
      debtorEmail,
      qrParts: qrParts.map((p) => ({
        documentId: p.documentId,
        number: p.number,
        amountMinor: p.amountMinor,
        currency: p.currency,
        hasQr: p.hasQr,
        reason: p.reason,
        reference: p.reference,
        iban: p.iban,
        accountSource: p.accountSource,
        accountFrozenAtIssue: p.accountFrozenAtIssue,
        accountMode: p.accountMode,
      })),
    },
  });
}
