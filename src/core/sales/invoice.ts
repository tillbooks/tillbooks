/**
 * A11, invoice: the invoice-scoped half of the A10 document lifecycle.
 *
 * A10 owns the state machine, the gap-free numbering, and the transition/idempotency machinery. A11
 * plugs into A10's poster seam (`registerDocumentPoster('invoice', ...)`, done in `index.ts`) and adds
 * the three genuinely invoice-shaped concerns:
 *
 *  - `buildInvoicePosting` (the A10 `onIssue` delegate, Pattern P3): the ONE place invoicing posts.
 *    It composes A06's `buildVatLines` per position into a single balanced entry (gross Debitoren
 *    1100 / net revenue per item account / output VAT 2200) and posts it through A02 `postEntry`, the
 *    single posting path. It never re-checks the balance (A02's §H-LEDGER owns that) and never opens a
 *    second posting path. `onCancel` reverses via A02 (§H-AUDIT), never deletes.
 *  - `buildQrBill` (qrbill.ts does the statutory encoding): resolves the workspace creditor + customer
 *    into a Swiss QR Code payload, choosing QRR (QR-IBAN) or SCOR (plain IBAN), D31 eBill/Swico
 *    emitted.
 *  - `renderInvoicePdf` + `sendInvoice`: the PDF artifact and the email channel (OP4).
 *
 * `issueInvoice`/`sendInvoice` are thin invoice wrappers over A10's `transitionDocument`; there is no
 * `createInvoice`/`getInvoice` MCP tool (D14): create/read/list ride A10's generic document verbs.
 */

import { accountByNumber, DEFAULT_REVENUE_ACCOUNT_KEY, defaultRevenueAccount, revenueAccountFor } from './revenueAccount.js';
import { DRAFT_ACCOUNT_CHANGE_KEY, planDraftAccounts, type DraftAccountChoice } from './draftAccount.js';
import { itemCostAt } from './lineStamp.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { statesConversionBasis } from '../ledger/postEntry.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { allocateBase, RATE_ONE } from '../fx/rateMath.js';
import { reverseOwnedEntry, DOCUMENT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import { costCentreOf } from './documentCostCentre.js';
import { EARLIEST_RATE_ERA_FROM } from '../vat/rateEras.js';
import { getSetting } from '../settings/settings.js';
import { needsTaxCode } from '../vat/needsTaxCode.js';
import { showsOutputVat, vatOutsideDuty } from '../vat/outsideDuty.js';
import { outsideVatDuty } from '../vat/saldoGenerations.js';
// D232 S3a: the issue-time half of the sales-line guards (US-A10.7 direction, US-A10.14 period).
import { judgeLinePeriod, wrongVatDirection } from './lineGuards.js';
import { transitionDocument, getDocument, assertTransition, lineSupplyDate, ISSUE_DAY } from './document.js';
import { UNATTENDED } from './customerStanding.js';
import { bookToday, formatDocumentNumber } from './documentNumbering.js';
import { stampSetBases } from './itemComponents.js';
import type { DocumentRow, DocumentPoster, DocumentStatus } from './document.js';
import { isValidIban, isQrIban } from '../setup/iban.js';
import {
  buildQrBillPayload,
  FrozenPaymentPartError,
  FROZEN_PAYMENT_PART_REASON,
  validateQrBill,
  buildQrrReference,
  buildScorReference,
  isQrCurrency,
  buildSwicoS1,
  bpToPercentString,
  formatQrAmount,
} from './qrbill.js';
import type { BuildQrBillInput, QrStructuredAddress, QrReferenceType } from './qrbill.js';
import {
  renderSwissQrCodePdfOps,
  swissQrGraphicSizePt,
  buildSwissQrCodeGraphic,
  SwissQrPayloadTooLongError,
  PT_PER_MM,
} from './swiss-qr-graphic.js';
import type { SwissQrCodeGraphic } from './swiss-qr-graphic.js';
// G05: the template seam. Layout-only (footer lines in the resolved locale); it never sees the QR
// payload, and the byte-identity of the payload under any template is asserted by test.
import { loggedMail, mailTextOf, recordDispatch } from '../customization/dispatch.js';
import type { MailText } from '../customization/dispatch.js';
import { personsOwnAct } from '../access/contentAuthor.js';
// Verkauf S1a (D232): the write-once artifacts of an issued invoice and the chokepoint that serves them.
import { issuedArtifacts, writeIssuedArtifacts, hasDocumentSnapshot } from './issuedArtifacts.js';
import type { IssuedSnapshot } from './issuedArtifacts.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { depositAccounts, missingContainers, stampDeposits } from './containerDeposits.js';
import type { IssueCollector } from './issueChecks.js';
import type { VatTraceRow } from './vatRows.js';

/**
 * The date from which the Swiss QR-bill's QR-IBAN and QR reference (QRR) are CHF-only.
 *
 * SIX Swiss Implementation Guidelines for the QR-bill **v2.4**, cover page: "Version 2.4, valid from
 * 14 November 2026" (verified against ig-qr-bill-v2.4-en.pdf on six-group.com, 2026-07-25). The rule
 * itself appears four times in that document: ch. 2.10 on the QR-IBAN, "It can only be used for
 * invoicing and payments in CHF"; ch. 4.3.2 on the QR reference, "It can only be used for invoicing
 * in CHF"; the QRCH+RmtInf++Ref data element, "May only be used for invoices in CHF"; and the change
 * note for EUR invoicing, "only the combination IBAN/SCOR reference and IBAN/unstructured message is
 * possible".
 *
 * Two qualifications, both from the same document and both deliberately NOT flattened away here:
 * v2.3 remains valid until November 2027, so this is an overlapping window rather than a flag day;
 * and SIX says nothing at all about what a creditor holding only a QR-IBAN should do for a EUR bill
 * after the cutover. TILL therefore refuses the QR-BILL (never the invoice, never the posting) and
 * names the remedy, rather than emitting a payment part that a v2.4 bank will reject.
 */
export const QR_IBAN_CHF_ONLY_FROM = '2026-11-14';

/** The currency the Swiss QR-bill's QR-IBAN / QR reference is restricted to from the cutover. */
const QR_REFERENCE_CURRENCY = 'CHF';

/** The KMU chart accounts A11 books against (spec §2/US-A11.1). */
const DEBTOR_ACCOUNT = '1100';
export { accountByNumber, defaultRevenueAccount, revenueAccountFor };

/**
 * S3a critic (MAJOR 1): `accountByNumber` ignores `archived` and `postEntry` does not refuse an archived
 * account, so the key's account archived after it was set would still take every free line. The id of the
 * key's account when it is ARCHIVED, else null (§H-TENANT: this workspace's chart only).
 */
function archivedDefaultRevenueAccount(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT id, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, defaultRevenueAccount(ctx)) as { id: string; archived: number } | undefined;
  return row !== undefined && row.archived === 1 ? row.id : null;
}

/**
 * D270 (owner, 12.12.2026): the `needs_tax_code` re-check ON THE ISSUE DAY. A draft written while the book was not
 * VAT-registered carries lines without a code (none was needed then); issued after the registration date such a line
 * posts with no code at all, and the MWST return reads only coded lines (`../vat/abrechnung.ts`), so its turnover is
 * MISSING FROM THE RETURN (Ziffer 200), not merely untaxed. `refuse` (default, for that reason): the issue asks the one
 * chokepoint (`../vat/needsTaxCode.ts`) on the issue day and refuses before anything is written. `allow`: the issue
 * posts as before D270, and its result carries the warning `uncoded_line_not_in_vat_return` (critic F1).
 */
export const ISSUE_WITHOUT_TAX_CODE_KEY = 'invoices.issue_without_tax_code';

/** D270 critic F1: the code of the warning an `allow` issue carries when the re-check would have refused. */
export const UNCODED_LINE_NOT_IN_VAT_RETURN = 'uncoded_line_not_in_vat_return';

/**
 * The warning on an issue result (the `warnings[]` shape every sales write returns, see `withWarnings` in
 * `document.ts`): the invoice, every uncoded line's position, the day judged and the setting that let it through.
 */
export interface UncodedLineWarning {
  code: typeof UNCODED_LINE_NOT_IN_VAT_RETURN;
  invoiceId: string;
  positions: number[];
  issueDay: string;
  setting: typeof ISSUE_WITHOUT_TAX_CODE_KEY;
}

/**
 * The ONE issue-day judgement (setting read once): `refusal` under `refuse`, `warning` under `allow`, both null when
 * every line carries a code or the book is not VAT-registered on `issueDay`. `issueDay` is the day the issue act
 * already read (A10's `issue_date`), never a second clock read. The refusal names the first line (`position`,
 * `field`, as every `needs_tax_code` does), every uncoded line (`positions`), the day judged and the setting. A pure
 * read.
 */
export function issueDayTaxCodeJudgement(
  ctx: WorkspaceContext,
  doc: Pick<DocumentRow, 'id'>,
  lines: readonly { position: number; tax_code: string | null }[],
  issueDay: string,
): { refusal: Result | null; warning: UncodedLineWarning | null } {
  const missing = needsTaxCode(ctx, lines.map((l) => ({ taxCode: l.tax_code })), { invoiceId: doc.id, issueDay }, issueDay);
  if (missing === null) return { refusal: null, warning: null };
  const isUncoded = (l: { tax_code: string | null }): boolean => typeof l.tax_code !== 'string' || l.tax_code.length === 0;
  const positions = lines.filter(isUncoded).map((l) => l.position);
  if (getSetting<string>(ctx, ISSUE_WITHOUT_TAX_CODE_KEY) === 'allow') {
    return {
      refusal: null,
      warning: { code: UNCODED_LINE_NOT_IN_VAT_RETURN, invoiceId: doc.id, positions, issueDay, setting: ISSUE_WITHOUT_TAX_CODE_KEY },
    };
  }
  const index = lines.findIndex(isUncoded);
  return {
    refusal: {
      ...missing,
      position: lines[index]?.position ?? index + 1,
      field: `lines[${index}].taxCode`,
      positions,
      setting: ISSUE_WITHOUT_TAX_CODE_KEY,
    } as Result,
    warning: null,
  };
}

/** The refusal half of `issueDayTaxCodeJudgement`, or null (under `allow` always null). */
export function issueDayTaxCodeRefusal(
  ctx: WorkspaceContext,
  doc: Pick<DocumentRow, 'id'>,
  lines: readonly { position: number; tax_code: string | null }[],
  issueDay: string,
): Result | null {
  return issueDayTaxCodeJudgement(ctx, doc, lines, issueDay).refusal;
}

interface DocumentLineRow {
  id: string;
  document_id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  /** US-A10.14: the end of the service period (absent on a store read before the column). */
  supply_period_end?: string | null;
  /** US-A11.33: the line's own cost centre; else the document's (`costCentreOf`). */
  cost_center_id?: string | null;
}

interface WorkspaceQrRow {
  creditor_name: string | null;
  creditor_address: string | null;
  mwst_no: string | null;
  base_currency: string;
}

interface ContactRow {
  name: string;
  address_street: string | null;
  address_house_no: string | null;
  address_zip: string | null;
  address_city: string | null;
  address_country: string | null;
  email: string | null;
}
function readLines(ctx: WorkspaceContext, documentId: string): DocumentLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, id')
    .all(ctx.workspaceId, documentId) as DocumentLineRow[];
}

/**
 * D235 W1 (US-D03.22, ord-totals): THE ONE output-VAT computation of a sales line. The invoice posts it at issue
 * (`buildInvoicePosting`) and a sales order shows its totals through it (`orderTotalsOf`), so the order and the
 * invoice it becomes can never compute a different VAT. The line's gross is its debtor leg (the ONE debit
 * buildVatLines books against the counter account); its tax is gross minus net. Throws buildVatLines' structured
 * cause (an unknown code, a missing VAT account), which each caller turns into its own answer.
 */
export function outputLineVat(
  ctx: WorkspaceContext,
  input: { counterAccount: string; revenueAccount: string; netMinor: number; taxCode: string | null; supplyDate: string | null; costCenterId?: string | null },
): { vatLines: ReturnType<typeof buildVatLines>; grossMinor: number; taxMinor: number } {
  const vatLines = buildVatLines(ctx, {
    counterAccount: input.counterAccount,
    revenueOrExpenseAccount: input.revenueAccount,
    amountMinor: input.netMinor,
    amountIsGross: false,
    taxCode: input.taxCode,
    direction: 'output',
    supplyDate: input.supplyDate,
    // US-A11.33: on the revenue leg only; the builder never puts one on the counter or on 2200 (A02).
    ...(input.costCenterId != null ? { costCenterId: input.costCenterId } : {}),
  });
  const debtorLeg = vatLines.find((l) => l.account === input.counterAccount && typeof l.debit === 'number');
  const grossMinor = debtorLeg?.debit ?? input.netMinor;
  return { vatLines, grossMinor, taxMinor: grossMinor - input.netMinor };
}

/**
 * D235 W1 (US-D03.22): the totals of a set of sales lines, net, VAT per code and gross, exactly as an invoice of
 * them would post (`outputLineVat`, per line, no 5-Rappen rounding). Null when a line cannot be priced (an unknown
 * code, a missing account): the order then shows no totals rather than a guess.
 */
export function salesLineTotals(
  ctx: WorkspaceContext,
  lines: readonly { itemId: string | null; netMinor: number; taxCode: string | null; supplyDate: string | null }[],
): { netMinor: number; taxMinor: number; grossMinor: number; byCode: { taxCode: string | null; netMinor: number; taxMinor: number }[] } | null {
  const debtor = accountByNumber(ctx, DEBTOR_ACCOUNT);
  if (debtor === undefined) return null;
  const codes = new Map<string, { taxCode: string | null; netMinor: number; taxMinor: number }>();
  let net = 0;
  let tax = 0;
  try {
    for (const l of lines) {
      const revenue = revenueAccountFor(ctx, { item_id: l.itemId });
      if (revenue === undefined) return null;
      const v = outputLineVat(ctx, { counterAccount: debtor, revenueAccount: revenue, netMinor: l.netMinor, taxCode: l.taxCode, supplyDate: l.supplyDate });
      net += l.netMinor;
      tax += v.taxMinor;
      const key = l.taxCode ?? '';
      const row = codes.get(key) ?? { taxCode: l.taxCode, netMinor: 0, taxMinor: 0 };
      row.netMinor += l.netMinor;
      row.taxMinor += v.taxMinor;
      codes.set(key, row);
    }
  } catch {
    return null;
  }
  return { netMinor: net, taxMinor: tax, grossMinor: net + tax, byCode: [...codes.values()] };
}

/**
 * What the issue of these lines would stamp, line by line, from the computation it posts with (`outputLineVat`), for the
 * paper of a draft, a quote and an order. A book that lacks the account a line would book to computes the same VAT
 * without one. A line whose VAT does not resolve states none, and its issue refuses.
 */
export function plannedVatTraces(ctx: WorkspaceContext, lines: readonly { itemId: string | null; netMinor: number; taxCode: string | null; supplyDate: string | null }[]): VatTraceRow[] {
  const debtor = accountByNumber(ctx, DEBTOR_ACCOUNT);
  return lines.map((l) => {
    const tax = (): number => {
      const revenue = revenueAccountFor(ctx, { item_id: l.itemId });
      if (debtor !== undefined && revenue !== undefined) {
        try {
          return outputLineVat(ctx, { counterAccount: debtor, revenueAccount: revenue, netMinor: l.netMinor, taxCode: l.taxCode, supplyDate: l.supplyDate }).taxMinor;
        } catch {
          // The issue names what is wrong; the paper of a draft goes on without it.
        }
      }
      const plain = computeLineTax(ctx, { amountMinor: l.netMinor, amountIsGross: false, taxCode: l.taxCode, supplyDate: l.supplyDate });
      return plain.ok && plain.kind === 'output' ? (plain.taxMinor as number) : 0;
    };
    return { taxCode: l.taxCode, supplyDate: l.supplyDate, baseMinor: l.netMinor, taxMinor: tax() };
  });
}

/** What a stored line comes to: its net, after its discount (D04.3a). */
const amountOf = (line: DocumentLineRow): number => line.line_total_minor;

/**
 * The A10 `onIssue` poster delegate (Pattern P3): build the balanced VAT-traced entry for an issued
 * invoice and post it through A02 `postEntry`. Runs INSIDE the transition A10 opened, so numbering and
 * posting commit or roll back together. Returns `ok({ postedEntryId })` or a structured P9 rejection
 * (which aborts the whole transition: no number consumed, §H-PERIOD honoured by postEntry itself).
 *
 * Composition: each position is expanded by A06's `buildVatLines` (direction 'output', counter = 1100
 * Debitoren, revenue = the item's account) into its own balanced triple (debtor gross / revenue net +
 * trace / output VAT 2200). Concatenated, the whole entry balances line-by-line, carries one
 * §H-VAT-TRACE per revenue leg, and A02's own §H-LEDGER check owns the final Sigma-debit==Sigma-credit
 * assertion (A11 does not re-check it).
 */
export function buildInvoicePosting(ctx: WorkspaceContext, doc: DocumentRow, options: { draftAccount?: DraftAccountChoice; collect?: IssueCollector } = {}): Result {
  const { collect } = options;
  const lines = readLines(ctx, doc.id);
  if (lines.length === 0) return err('needs_lines', { documentId: doc.id });

  const debtor = accountByNumber(ctx, DEBTOR_ACCOUNT);
  if (debtor === undefined) return err('missing_account', { account: DEBTOR_ACCOUNT });

  // The issue date A10 hands over (its document-zone day, read once with the number), so the entry, the FX date and
  // the stored `issue_date` are one day; the book's day of the clock only for a direct caller that passes none
  // (sales-book-day: never the UTC day).
  const entryDate = doc.issue_date ?? bookToday(ctx);

  // D270: a line without a VAT code is judged again on the issue day, the day the entry is dated, before anything is
  // written (a refusal aborts the issue: no number, no entry). Every issue path runs here (Studio, agent, A12 tick).
  // Under `allow` the issue goes on and says so (critic F1): the warning rides the poster's answer, which A10 passes on.
  const taxCodeJudgement = issueDayTaxCodeJudgement(ctx, doc, lines, entryDate);
  if (taxCodeJudgement.refusal !== null) return taxCodeJudgement.refusal;

  // D00 S4a (US-D00.18): every SET line passes the Art. 19 test here, inside the issue transaction, at its supply
  // date with its own code, and its basis is recorded on the line; a refusal aborts the issue (no number, no entry,
  // the stamps roll back). One function for every issue path: Studio, agent, A12 auto-issue (`issue_invoice`).
  const sets = stampSetBases(
    ctx,
    lines.map((l) => ({ id: l.id, position: l.position, item_id: l.item_id, tax_code: l.tax_code, supplyDate: lineSupplyDate(l, doc) ?? entryDate })),
  );
  if (!sets.ok) return sets;

  // §H-FX / US-A11.3. A non-CHF invoice posts in base CHF at the rate that governs the INVOICE DATE,
  // which is this same `entryDate` (A10 stamps `issue_date` from it in the same transaction).
  //
  // That date is not a convenience. MWSTV Art. 45 Abs. 1 (SR 641.201) requires conversion "im
  // Zeitpunkt der Entstehung der Steuerforderung", and MWSTG Art. 40 puts that moment, for a
  // taxpayer accounting nach vereinbarten Entgelten, at the Rechnungsstellung. So the sales side
  // converts at the invoice date, full stop; the purchase side (A17) will convert at the date the
  // invoice was RECEIVED, which is a different date for the same transaction, by design.
  //
  // The rate itself is resolved by A19's store, never invented here. No admissible rate means the
  // whole issue aborts (no number consumed, no entry, no totals rewritten), and the rejection names
  // the pair, the date and the verb that fixes it. This is a configuration state a user can clear in
  // one call, NOT the permanent floor this branch used to describe.
  const workspaceBase = baseCurrencyOf(ctx);
  const resolution = resolveFxRate(ctx, { currency: doc.currency, date: entryDate });
  if (!resolution.ok) return resolution;
  const fx = resolution.resolved;

  const journalLines: {
    account: string;
    debit?: number;
    credit?: number;
    costCenter?: string;
    taxCode?: string;
    taxBase?: number;
    taxAmount?: number;
    supplyDate?: string;
  }[] = [];

  // J02 US-J02.10: the line of a container carries a deposit, a debt and never turnover, whatever account its item names.
  const deposits = depositAccounts(ctx, doc.currency, lines);
  if ('refusal' in deposits) return deposits.refusal;
  const leftBehind = missingContainers(ctx, doc.id, lines);
  if (leftBehind.refusal !== null) {
    // `issue_preview` names it and shows the booking all the same; every real issue stops here.
    if (collect === undefined) return leftBehind.refusal;
    collect.refusals.push(leftBehind.refusal as Err);
  }
  stampDeposits(ctx, doc.id, lines, deposits.accounts);

  // B-1: the QR-bill and the PDF read `document.total_minor`, and the books post GROSS to 1100, so
  // the two must be the SAME figure. The per-line net and gross are accumulated here (the gross is
  // the debtor leg buildVatLines just built) and persisted below, inside the issue transaction.
  let subtotalMinor = 0;
  let taxMinor = 0;

  // V7 (US-A11.38): a draft line whose revenue account is another one since it was written. A deposit books its own.
  const draftAccounts = planDraftAccounts(ctx, lines.filter((l) => !deposits.accounts.has(l.position)), entryDate, options.draftAccount);
  if (draftAccounts.ask.length > 0) {
    return err('draft_account_changed', {
      documentId: doc.id,
      lines: draftAccounts.ask,
      settingKey: DRAFT_ACCOUNT_CHANGE_KEY,
      hint: "the revenue account of these lines changed since the draft was written: issue with draftAccount 'keep' (the account the draft was written with) or 'follow' (the account of today)",
    });
  }
  if (options.draftAccount !== undefined && draftAccounts.moved.length > 0) {
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      {
        entityKind: 'document',
        entityId: doc.id,
        action: `draft account: ${options.draftAccount} (${draftAccounts.moved.map((m) => `position ${m.position}: written with ${m.draftAccount}, now ${m.itemAccount}`).join('; ')})`,
        actor: ctx.actor,
        at: ctx.clock.now(),
      },
    );
  }

  for (const line of lines) {
    // US-A10.7: a draft written before the direction rule, or a code redefined since its write, never posts.
    const direction = wrongVatDirection(ctx, line.tax_code, line.position);
    if (direction !== null) return direction;
    // US-A10.14: the period against the FULLY resolved start (line, document, issue date), which the write
    // could not know when the line had no date of its own. A proposed-era warning is not re-raised here.
    const periodRefusal = judgeLinePeriod(
      ctx,
      { taxCode: line.tax_code, supplyDate: line.supply_date, supplyPeriodEnd: line.supply_period_end ?? null },
      lineSupplyDate(line, doc) ?? entryDate,
      line.position,
      [],
    );
    if (periodRefusal !== null) return periodRefusal;
    const revenue = deposits.accounts.get(line.position) ?? draftAccounts.keep.get(line.id) ?? revenueAccountFor(ctx, line);
    if (revenue === undefined) {
      return err('missing_account', { account: defaultRevenueAccount(ctx), setting: DEFAULT_REVENUE_ACCOUNT_KEY });
    }
    // The line fell back to the key's account and that account is archived: refuse by name, never post.
    const archivedDefault = archivedDefaultRevenueAccount(ctx);
    if (archivedDefault !== null && revenue === archivedDefault) {
      return err('account_archived', { account: defaultRevenueAccount(ctx), setting: DEFAULT_REVENUE_ACCOUNT_KEY, position: line.position });
    }
    // A13: stamp the account this line books, inside the issue transaction (a refusal below rolls
    // the stamp back with everything else). A Gutschrift reads it through its line attribution, so
    // the credit nets on the account the sale was booked to even after the item's account changes.
    ctx.store.db
      .prepare('UPDATE document_line SET revenue_account_id = ? WHERE workspace_id = ? AND id = ?')
      .run(revenue, ctx.workspaceId, line.id);
    // D00 US-D00.56 (R1): the line keeps the cost of its issue day (`itemCostAt`), read by `item_sales_summary`'s
    // margin; written once, inside the issue transaction, never on the customer's document.
    const lineCost = itemCostAt(ctx, line.item_id);
    if (lineCost.costSource !== null) {
      ctx.store.db
        .prepare('UPDATE document_line SET cost_price_minor = ?, cost_source = ? WHERE workspace_id = ? AND id = ? AND cost_source IS NULL')
        .run(lineCost.costPriceMinor, lineCost.costSource, ctx.workspaceId, line.id);
    }
    // A10 US-A10.28: a stated 0.00 is a price (a free item). The line prints and books nothing, so it has no VAT entry.
    if (amountOf(line) === 0) continue;
    try {
      const netMinor = amountOf(line);
      // A11 prices with `supply_date ?? null`, which falls back to the code's STORED rate; A02's
      // `reconcileAndStampVat` re-prices the same leg with `supplyDate ?? input.date`, which resolves
      // the rate from the ENTRY DATE's era (F2). For every seeded code the two agree, because the
      // stored rate IS the current era's rate. For a workspace-defined HISTORIC code with no
      // Leistungsdatum they disagree, and the invoice died on A02's `vat_trace_unreconciled`, an
      // error naming account 2200 and two Rappen figures: fail-closed but unactionable.
      //
      // The disagreement is a genuine ambiguity, not a bug to paper over. Pricing at the code's rate
      // ignores the entry date that F2 says governs; pricing at the entry date's rate overrides the
      // rate the operator picked the code FOR. Only the operator can settle it, and the fact that
      // settles it is the Leistungsdatum. So the refusal stands and is simply made legible here,
      // before anything is posted. A02 keeps the last word: this is a better message in front of its
      // gate, not a second opinion about the rate.
      const vatDay = lineSupplyDate(line, doc) ?? entryDate;
      if (outsideVatDuty(ctx, vatDay) && showsOutputVat(ctx, line.tax_code, vatDay)) {
        return { ...vatOutsideDuty(line.tax_code, vatDay), documentId: doc.id, position: line.position };
      }
      const ambiguous = supplyDateAmbiguity(ctx, { ...line, supply_date: lineSupplyDate(line, doc) }, netMinor, entryDate);
      if (ambiguous !== null) return ambiguous;
      const { vatLines, grossMinor } = outputLineVat(ctx, {
        counterAccount: debtor,
        revenueAccount: revenue,
        netMinor,
        taxCode: line.tax_code,
        supplyDate: lineSupplyDate(line, doc), // D164: line ?? document ?? issue date, the ONE rule
        costCenterId: costCentreOf(line, doc),
      });
      journalLines.push(...vatLines);
      subtotalMinor += netMinor;
      taxMinor += grossMinor - netMinor;
    } catch (e) {
      // buildVatLines throws a structured cause (unknown code, missing VAT account) rather than
      // returning a Result; surface it as a P9 rejection so the transition aborts cleanly.
      const reason = e instanceof Error ? e.message : String(e);
      return err('vat_build_failed', { line: line.position, reason, ...eraDetail(reason, lineSupplyDate(line, doc)) });
    }
  }

  // Nothing but free lines: there is no entry to post, and an invoice without one is refused as it always was.
  if (journalLines.length === 0) return err('invalid_line', { documentId: doc.id, reason: 'every line of this invoice is 0.00, so there is nothing to book' });

  // Persist the VAT total and the GROSS total on the document (B-1). This runs inside the issue
  // transaction A10 opened, so a failed post rolls it back with everything else. The schema comment
  // "A11 fills tax" is made true here; the QR `Amt` and the PDF then read the gross.
  ctx.store.db
    .prepare('UPDATE document SET subtotal_minor = ?, tax_minor = ?, total_minor = ? WHERE workspace_id = ? AND id = ?')
    .run(subtotalMinor, taxMinor, subtotalMinor + taxMinor, ctx.workspaceId, doc.id);

  // §7 P3, and B-1. The key A11 posts under is MINTED, not derived. `invoice-post-<id>` was
  // computable by anyone holding the document id, so any caller with the `post` capability could
  // occupy it first and A02's §H-IDEMPOTENT would hand that squatter's entry back here as though
  // A11 had written it. Deriving the key bought nothing: the issue transition runs inside ONE A10
  // transaction, so replay protection comes from the document state machine plus A10's own
  // `transition_document` memo, never from this key. Minting follows the pattern `reverseEntry` and
  // `transitionDocument` already use (put the key in a namespace outside callers cannot address);
  // the `invoice-post-<id>-` prefix keeps it greppable, and the document's `posted_entry_id` remains
  // the link between invoice and entry.
  const postingKey = `invoice-post-${doc.id}-${ctx.ids.next('ipk')}`;

  const posted = postEvent(ctx, 'invoice issued', {
    date: entryDate,
    source: 'invoice',
    ...(doc.number !== null ? { ref: doc.number } : {}),
    description: `Rechnung ${doc.number ?? doc.id}`,
    idempotencyKey: postingKey,
    lines: journalLines,
    // The rate is passed EXPLICITLY rather than re-resolved inside postEntry, so the figures the
    // document persists and the figures the ledger posts cannot be priced by two different rates
    // if the store changes between the two calls.
    ...(doc.currency !== workspaceBase ? { currency: doc.currency, fxRate: fx.rate } : {}),
  });
  if (!posted.ok) return posted;

  // §H-FX widens the identity below rather than weakening it: the transaction amount, the base CHF
  // amount, the currency and the resolved rate are ALL part of what makes the entry ours, so a
  // squatter's CHF entry cannot stand in for a EUR invoice by happening to carry the right integer.
  // The entry that comes back is still VERIFIED to be the entry A11 just built, not trusted,
  // because unguessability is a defence and not a guarantee: a deterministic id generator, a leaked
  // key, or a future re-derivation would all put a foreign entry back on this line. There is
  // deliberately no separate "is this key already occupied" pre-check in front of it. That check
  // would shadow this one (an occupied key would never reach it), leaving the real verification as
  // untested defensive code, which is precisely how the one-aggregate guard below got shipped. One
  // mechanism, exercised by the attack tests, beats two where only the weaker one runs.
  //
  // The predecessor of this check compared ONE aggregate (the summed 1100 debit) and an independent
  // critic walked through it three ways, because that number says nothing about the counter-accounts
  // (revenue and output VAT both missing), nothing about credits on the same account (a receivable
  // netting to zero behind a CHF 1081.00 QR-bill), and nothing about the date (a posting parked in a
  // prior financial year, past its period lock). So the identity checked here is provenance, period
  // and the FULL line set: source, ref, date, and every posted row matched against the prepared
  // journal lines as a multiset. A mismatch aborts the whole transition (no number consumed, no
  // status change, no partial write), which is the right answer whether the cause is a squatter or a
  // future refactor that quietly changes what gets posted.
  // What A02 will have written, asked with A02's OWN predicate rather than a second copy of it: a
  // base-currency posting stores a NULL rate (nothing converted), a foreign-currency posting stores
  // the basis it converted on, including at a pegged rate of exactly 1. Re-deriving the rule here was
  // how the pegged case desynchronised: A11 predicted NULL, A02 wrote NULL, and both were wrong
  // together, which is the only way a prediction check fails silently (§H-FX,
  // docs/specs/03-fx-foundation.md section 13).
  const expectedRate = statesConversionBasis({ currency: doc.currency, baseCurrency: workspaceBase })
    ? fx.rate
    : null;
  const mismatch = verifyPostedEntryIsOurs(ctx, posted.entryId as string, {
    source: 'invoice',
    date: entryDate,
    ref: doc.number,
    currency: doc.currency,
    fxRate: expectedRate,
    rateScaled: fx.rateScaled,
    lines: journalLines,
  });
  const expectedGross = subtotalMinor + taxMinor;
  // What the books actually hold, read back for the rejection payload and for the FX summary below.
  // This aggregate does not GUARD anything: the one-aggregate guard it descends from was defeated
  // three ways by an independent critic and is superseded by the full-row identity check above.
  //
  // `INDEXED BY journal_line_entry` is doing real work here and is not decoration. Both columns in
  // the WHERE are indexed, and the store deliberately collects NO table statistics (ANALYZE is a
  // write, and D12 puts a second writer on the file: the full reasoning is on `SqliteStore.close()`).
  // With nothing to compare selectivity against, the planner picks journal_line_account, so this
  // read walks EVERY line ever posted to the debtor account and grows with the book. The entry index
  // is three rows, once. Re-measured on this branch, 10'000 entries / 30'000 lines, file-backed,
  // 21 interleaved rounds of 500 calls, median round: 93.1 us as-is, 2.6 us hinted, 36x. A full
  // ANALYZE reaches only 7.5 us, so the hint BEATS the statistics it substitutes for, and it takes
  // no lock and cannot go stale.
  //
  // `INDEXED BY` is a hard constraint, not a hint: drop journal_line_entry and this statement stops
  // PREPARING rather than quietly degrading. That is the behaviour we want on the money path, and it
  // is safe because the index set is pinned by an exact-match assertion in
  // test/core/journal-line-indexes.test.mjs, which turns red before this ever could.
  const receivable = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(debit_minor), 0) AS txn,
              COALESCE(SUM(base_debit_minor), 0) AS base
         FROM journal_line INDEXED BY journal_line_entry WHERE entry_id = ? AND account_id = ?`,
    )
    .get(posted.entryId, debtor) as { txn: number; base: number };
  if (mismatch !== null) {
    return err('posting_key_conflict', {
      documentId: doc.id,
      entryId: posted.entryId,
      expectedReceivableMinor: expectedGross,
      postedReceivableMinor: receivable.txn,
      expectedCurrency: doc.currency,
      expectedFxRate: expectedRate,
      postedReceivableBaseMinor: receivable.base,
      baseCurrency: workspaceBase,
      mismatch,
      reason: 'the entry under this invoice posting key is not this invoice: refusing to issue against it',
    });
  }
  const issueWarnings = [taxCodeJudgement.warning, leftBehind.warning].filter((w) => w !== null);
  return ok({
    postedEntryId: posted.entryId,
    // D270 critic F1: an uncoded line issued under `allow` is missing from the MWST return; the caller is told.
    ...(issueWarnings.length > 0 ? { warnings: issueWarnings } : {}),
    // §9 DoD, said out loud to the caller: what was billed, at what rate, and what the books hold.
    ...(doc.currency === workspaceBase
      ? {}
      : {
          currency: doc.currency,
          fxRate: fx.rate,
          fxRateAsOf: fx.rateAsOf,
          totalMinor: expectedGross,
          totalBaseMinor: receivable.base,
          baseCurrency: workspaceBase,
        }),
  });
}

/** Error S6: a date before the first VAT rate TILL knows names itself and that first day, so it can be corrected. */
function eraDetail(reason: string, supplyDate: string | null): Record<string, unknown> {
  return reason === 'rate_era_unknown' ? { field: 'supplyDate', supplyDate, earliestKnownDay: EARLIEST_RATE_ERA_FROM } : {};
}

/**
 * Does this position's tax code price differently under A11's fallback (the code's stored rate) than
 * under A02's (the entry date's era rate)? Returns the P9 rejection naming the position, the code,
 * both rates and the fix, or null when the two agree (every seeded current-era code, and every line
 * that carries its own Leistungsdatum, where both sides use the same date).
 */
function supplyDateAmbiguity(
  ctx: WorkspaceContext,
  line: { position: number; tax_code: string | null; supply_date: string | null },
  netMinor: number,
  entryDate: string,
): Result | null {
  // A line with its own Leistungsdatum is unambiguous by construction: both sides price on that date.
  if (line.supply_date !== null) return null;
  if (line.tax_code === null || line.tax_code === 'none') return null;

  const asPriced = computeLineTax(ctx, {
    amountMinor: netMinor,
    amountIsGross: false,
    taxCode: line.tax_code,
    supplyDate: null,
  });
  const asReconciled = computeLineTax(ctx, {
    amountMinor: netMinor,
    amountIsGross: false,
    taxCode: line.tax_code,
    supplyDate: entryDate,
  });
  // A code that does not resolve is not this check's business: `buildVatLines` reports it as
  // `vat_build_failed` a few lines below, with its own structured cause.
  if (!asPriced.ok || !asReconciled.ok) return null;
  if (asPriced.rateBp === asReconciled.rateBp) return null;

  return err('needs_supply_date', {
    position: line.position,
    taxCode: line.tax_code,
    codeRateBp: asPriced.rateBp,
    entryDateRateBp: asReconciled.rateBp,
    entryDate,
    reason:
      'this tax code carries a rate from a different era than the invoice date, so the position needs its Leistungsdatum (supply date) to say which era applies',
  });
}

/**
 * Reproduce, exactly, the base amounts `postEntry` will store for a set of prepared lines at a rate.
 *
 * This is not a second implementation of the conversion: it calls `allocateBase`, the same pure
 * function `applyFx` calls, with the same per-SIDE partition in the same line order. §H-FX converts
 * once per side on the side TOTAL and allocates back by largest remainder, so a per-line base amount
 * is NOT the line's own amount times the rate, and any check that assumes it is will be right for
 * CHF and quietly wrong for everything else (see docs/specs/03-fx-foundation.md section 6).
 *
 * The `RATE_ONE` short-circuit below is ARITHMETIC, not disclosure: at a rate of 1 the allocation is
 * the identity in integer arithmetic, so base == transaction bit for bit, exactly as the pre-FX
 * engine stored it. `postEntry`'s `applyFx` skips the allocation on the same condition, so the two
 * agree line for line. Whether the ROW then states a conversion basis is a separate question with a
 * separate predicate (`statesConversionBasis`): a pegged EUR invoice takes this short-circuit and
 * still stamps its rate.
 */
function expectedBaseAmounts(
  lines: readonly { debit?: number; credit?: number }[],
  rateScaled: bigint,
): { baseDebit: number; baseCredit: number }[] {
  const out = lines.map((l) => ({ baseDebit: l.debit ?? 0, baseCredit: l.credit ?? 0 }));
  if (rateScaled === RATE_ONE) return out;

  // `postEntry` partitions on `debit > 0`, and this mirrors that predicate rather than re-deriving
  // it, because the two must agree line for line or the check is noise. The partition is total and
  // unambiguous by the time it runs: `validatePostingLines` rejects any line where
  // `(debit > 0) === (credit > 0)` (`invalid_line`, "each line is exactly one of debit or credit")
  // before `applyFx` is ever called, so a line that is zero on BOTH sides cannot reach either
  // partition. There is no "a zero-debit line lands on the credit side" agreement to observe here:
  // every surviving line has exactly one positive side, and `debit > 0` names it.
  const debitIdx: number[] = [];
  const creditIdx: number[] = [];
  lines.forEach((l, i) => ((l.debit ?? 0) > 0 ? debitIdx : creditIdx).push(i));

  const spread = (idx: number[], pick: (i: number) => number, put: (i: number, v: number) => void): void => {
    const allocated = allocateBase(idx.map(pick), rateScaled);
    idx.forEach((i, k) => put(i, allocated[k] as number));
  };
  spread(
    debitIdx,
    (i) => lines[i]?.debit ?? 0,
    (i, v) => {
      const row = out[i] as { baseDebit: number; baseCredit: number };
      row.baseDebit = v;
      row.baseCredit = 0;
    },
  );
  spread(
    creditIdx,
    (i) => lines[i]?.credit ?? 0,
    (i, v) => {
      const row = out[i] as { baseDebit: number; baseCredit: number };
      row.baseCredit = v;
      row.baseDebit = 0;
    },
  );
  return out;
}

/**
 * Is `entryId` the entry A11 just built? Returns null when it is, or a short reason naming the first
 * clause that failed.
 *
 * The comparison is on the money-bearing dimensions A11 controls: `source='invoice'`, the invoice's
 * own `ref` and `date`, and the full row multiset of the posted lines against the prepared ones.
 *
 * §H-FX widens what "the full row" means, and this is the part the CHF-only version got wrong. A
 * foreign-currency row carries THREE money facts, not one: the transaction amount (what happened),
 * the base CHF amount (what the books hold) and the rate that turned one into the other. Comparing
 * a bare integer against `base_debit_minor` was right only because at rate 1 the two coincide. It
 * had two failure modes the moment a rate other than 1 existed:
 *
 *   - every legitimate EUR invoice refused, because the prepared TRANSACTION amount (EUR 1081.00)
 *     never equals the posted BASE amount (CHF 1017.44);
 *   - and, had the comparison simply been moved to the transaction columns, a squatter's CHF entry
 *     carrying the same integer would have passed, booking CHF 1081.00 for a receivable really
 *     worth CHF 1017.44, with no rate stored and nothing recording that the debt is in euros.
 *
 * So all five dimensions are compared per row: account, transaction debit/credit, base debit/credit,
 * `currency` and `fx_rate`, and (US-A11.33) the cost centre. The base figures are the ones `postEntry` will itself compute
 * (`expectedBaseAmounts`, the same `allocateBase` call), which also makes this an end-to-end check on
 * the allocation rather than a restatement of it: a future refactor that changes how the converted
 * total is spread over the lines reddens here.
 *
 * The stored VAT trace is deliberately NOT compared: A02 owns it (`reconcileAndStampVat` recomputes
 * and re-stamps the canonical base/tax, and rejects an entry whose 2200/1170 movements do not
 * reconcile), so re-asserting it here would duplicate A02's check and break the moment its canonical
 * rounding legitimately differs from the hint A11 handed in.
 */
export function verifyPostedEntryIsOurs(
  ctx: WorkspaceContext,
  entryId: string,
  expected: {
    /** The engine source the entry must carry ('invoice' for A11, 'credit_note' for A13). */
    source: string;
    date: string;
    ref: string | null;
    currency: string;
    fxRate: string | null;
    rateScaled: bigint;
    lines: { account: string; debit?: number; credit?: number; costCenter?: string }[];
    /**
     * A13 (§4b.3): the per-line STATED base amounts, aligned with `lines`, for an entry posted
     * through the stated-base seam. When present the expected base figures ARE these statements
     * (that is what `postEntry` stored); absent, they are re-derived through the same
     * `allocateBase` call the posting used, exactly as before.
     */
    statedBases?: number[];
  },
): string | null {
  const entry = ctx.store.db
    .prepare('SELECT date, ref, source, status FROM journal_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, entryId) as { date: string; ref: string | null; source: string; status: string } | undefined;
  if (entry === undefined) return 'entry_not_in_workspace';
  if (entry.source !== expected.source) return `source:${entry.source}`;
  if (entry.status !== 'posted') return `status:${entry.status}`;
  if (entry.date !== expected.date) return `date:${entry.date}`;
  if ((entry.ref ?? null) !== (expected.ref ?? null)) return `ref:${entry.ref ?? 'null'}`;

  // The line multiset. Counting per full row catches a row that is missing, extra, booked to a
  // foreign account, duplicated, denominated in the wrong currency, or converted at the wrong rate,
  // and it is order-independent because the insert order of `journal_line` is not part of the
  // contract. The currency and the rate ride INSIDE the key rather than being checked separately, so
  // there is no row the multiset accepts and a later loop would have had to catch.
  const stated = expected.statedBases;
  const base =
    stated !== undefined
      ? expected.lines.map((l, i) =>
          (l.debit ?? 0) > 0
            ? { baseDebit: stated[i] ?? 0, baseCredit: 0 }
            : { baseDebit: 0, baseCredit: stated[i] ?? 0 },
        )
      : expectedBaseAmounts(expected.lines, expected.rateScaled);
  // Named only where there is one, so an entry without a cost centre reads as before.
  const centre = (id: string | null | undefined): string => (id == null ? '' : `|${id}`);
  const tally = new Map<string, number>();
  const bump = (key: string, by: number): void => {
    tally.set(key, (tally.get(key) ?? 0) + by);
  };
  expected.lines.forEach((line, i) => {
    const b = base[i] as { baseDebit: number; baseCredit: number };
    bump(
      `${line.account}|${line.debit ?? 0}|${line.credit ?? 0}|${b.baseDebit}|${b.baseCredit}|${expected.currency}|${expected.fxRate ?? ''}${centre(line.costCenter)}`,
      1,
    );
  });
  const postedRows = ctx.store.db
    .prepare(
      `SELECT account_id, debit_minor AS d, credit_minor AS c,
              base_debit_minor AS bd, base_credit_minor AS bc, currency, fx_rate, cost_center_id AS cc
         FROM journal_line WHERE entry_id = ?`,
    )
    .all(entryId) as {
    account_id: string;
    d: number;
    c: number;
    bd: number;
    bc: number;
    currency: string;
    fx_rate: string | null;
    cc: string | null;
  }[];
  for (const row of postedRows) {
    bump(`${row.account_id}|${row.d}|${row.c}|${row.bd}|${row.bc}|${row.currency}|${row.fx_rate ?? ''}${centre(row.cc)}`, -1);
  }
  for (const [key, count] of tally) {
    if (count !== 0) return `lines:${key}:${count > 0 ? 'missing' : 'unexpected'}`;
  }
  return null;
}

/**
 * The registered invoice poster. `onIssue` posts; `onCancel` reverses the posted entry via A02
 * (§H-AUDIT), never deletes. Registered into A10's seam by `index.ts`.
 */
export const invoicePoster: DocumentPoster = {
  posts: true,
  onIssue: (ctx, doc, options) => buildInvoicePosting(ctx, doc, options),
  // Verkauf S1a (D232): the write-once artifacts, in the issue transaction (A10 US-A10.6).
  onIssued: (ctx, doc) => writeIssuedArtifacts(ctx, doc),
  onCancel: (ctx, doc) => {
    if (doc.posted_entry_id === null) return ok({});
    const reversed = reverseOwnedEntry(ctx, {
      entryId: doc.posted_entry_id,
      idempotencyKey: `doc-cancel-${doc.id}`,
    }, DOCUMENT_REVERSAL_OWNER);
    if (!reversed.ok) return reversed;
    return ok({ reversalEntryId: reversed.reversalId });
  },
};

// --- QR-bill resolution ------------------------------------------------------------------------

function readWorkspaceQr(ctx: WorkspaceContext): WorkspaceQrRow | undefined {
  return ctx.store.db
    .prepare('SELECT creditor_name, creditor_address, mwst_no, base_currency FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as WorkspaceQrRow | undefined;
}

function readContact(ctx: WorkspaceContext, contactId: string): ContactRow | undefined {
  return ctx.store.db
    .prepare(
      'SELECT name, address_street, address_house_no, address_zip, address_city, address_country, email FROM contact WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, contactId) as ContactRow | undefined;
}

function creditorToQrAddress(name: string, addressJson: string): QrStructuredAddress {
  const a = JSON.parse(addressJson) as { street?: string; buildingNo?: string; zip?: string; town?: string; country?: string };
  return {
    name,
    street: a.street ?? null,
    buildingNo: a.buildingNo ?? null,
    postalCode: a.zip ?? '',
    town: a.town ?? '',
    country: a.country ?? '',
  };
}

function contactToQrAddress(contact: ContactRow): QrStructuredAddress {
  return {
    name: contact.name,
    street: contact.address_street,
    buildingNo: contact.address_house_no,
    postalCode: contact.address_zip ?? '',
    town: contact.address_city ?? '',
    country: contact.address_country ?? '',
  };
}

/** Round half away from zero in exact integer arithmetic (P2), the same split A06 posts with. */
function roundHalfAwayFromZero(numer: number, denom: number): number {
  const sign = numer < 0 ? -1 : 1;
  const a = Math.abs(numer);
  return sign * Math.floor((a + Math.trunc(denom / 2)) / denom);
}

/**
 * The Swico S1 /32/ VAT details, built so the RECIPIENT's arithmetic lands back on the QR `Amt`.
 *
 * IG v2.3 Annex D Table 30 (fetched 2026-07-25, ig-qr-bill-v2.3-en.pdf page 69):
 *   "VAT details contain either: a single percentage that is to be applied to the whole invoiced
 *    amount, or a list of the VAT amounts, defined by a percentage rate and a net amount... If a
 *    list is given, the total of the net amounts and the VAT calculated on them must correspond to
 *    the amount in the QR Code."
 *
 * The old version skipped every 0%/exempt position (`if (rateBp <= 0) continue`). On a mixed
 * invoice that left ONE positive rate standing, which then emitted the single-percentage form, and
 * the single-percentage form applies to the WHOLE invoiced amount: an invoice of 500 export + 300
 * exempt + 1000 at 8.1% declared `/32/8.1` against an `Amt` of 1881.00, so the recipient derived
 * 140.94 of VAT where 81.00 was owed. The list form had the mirror bug: the untaxed 500.00 was
 * simply missing, so the list totalled 1127.68 against an `Amt` of 1627.68.
 *
 * Zero-rated and exempt positions belong IN the list at rate 0. SIX's own Example 2 shows exactly
 * that: `/32/3.7:400.19;7.7:553.39;0:14`.
 *
 * The reconciliation is an INVARIANT, checked here rather than assumed: the per-rate nets are
 * pooled, the recipient's derivation is recomputed on them, and the tag is emitted only when it
 * reproduces both the posted `Amt` and the posted VAT to the Rappen. When it cannot (a line whose
 * VAT will not resolve, an import-tax line whose amount belongs in /33/ and not /32/, or a rounding
 * shape the two-decimal list cannot express), the tag is OMITTED: Table 29 says "a tag with no data
 * is the equivalent of an omitted tag", and no statement beats a wrong one on a payment part.
 */
function swicoVatDetails(
  ctx: WorkspaceContext,
  lines: DocumentLineRow[],
  totalMinor: number,
  taxMinor: number,
  document: { supply_date?: string | null } = {},
): string | null {
  const byRate = new Map<number, number>();
  for (const line of lines) {
    // A free line books nothing, so its rate states nothing either.
    if (amountOf(line) === 0) continue;
    const computed = computeLineTax(ctx, {
      amountMinor: amountOf(line),
      amountIsGross: false,
      taxCode: line.tax_code,
      // D164: the same date the posting priced this line at.
      supplyDate: lineSupplyDate(line, document),
    });
    // A line whose VAT will not resolve leaves a hole in the reconciliation, so nothing is statable.
    if (!computed.ok) return null;
    // Einfuhrsteuer is a pure tax amount with no rate-bearing net: Table 30 puts it in /33/, and
    // pooling it into /32/ at rate 0 would understate the declared total by its own tax.
    if (computed.kind === 'import') return null;
    const rateBp = computed.rateBp as number;
    byRate.set(rateBp, (byRate.get(rateBp) ?? 0) + (computed.netMinor as number));
  }
  if (byRate.size === 0) return null;

  const entries = [...byRate.entries()].sort((a, b) => a[0] - b[0]);

  // The recipient's own derivation over the list, in integer Rappen.
  let declaredMinor = 0;
  let derivedTaxMinor = 0;
  for (const [rateBp, netMinor] of entries) {
    const vatMinor = roundHalfAwayFromZero(netMinor * rateBp, 10000);
    declaredMinor += netMinor + vatMinor;
    derivedTaxMinor += vatMinor;
  }
  if (declaredMinor !== totalMinor || derivedTaxMinor !== taxMinor) return null;

  if (entries.length === 1) {
    const [rateBp] = entries[0]!;
    // The idiomatic single-percentage form (IG Example 1), but only when splitting the WHOLE
    // invoiced amount at that rate actually reproduces the VAT the books posted. A 0% invoice is
    // the degenerate case of the same statement: 0% of the whole amount is the posted zero.
    if (rateBp === 0) return bpToPercentString(0);
    const grossSplitTax = roundHalfAwayFromZero(totalMinor * rateBp, 10000 + rateBp);
    if (grossSplitTax === taxMinor) return bpToPercentString(rateBp);
  }

  return entries
    .map(([rateBp, netMinor]) => `${bpToPercentString(rateBp)}:${formatQrAmount(netMinor)}`)
    .join(';');
}

/**
 * The Swico S1 /40/ payment condition, derived from the document's own due date (MINOR 3).
 *
 * IG v2.3 Annex D Table 30: "The indication with a percentage rate equal to zero defines the default
 * payment date of the invoice (e.g. '0:30' for 30 days net)", and, on /11/: "Together with the field
 * /40/0:n, a maturity date of the invoice can be calculated (payable within n days after the voucher
 * date)." Without it an eBill network partner cannot derive `dueDate` from the payload at all.
 *
 * Discounts are not modelled anywhere in A11, so the only condition TILL can state truthfully is the
 * net term. No due date, or a due date on/before the voucher date, emits NOTHING: an absent tag is
 * honest, an invented or negative term is not.
 */
function swicoPaymentConditions(issueDate: string | null, dueDate: string | null): string | null {
  if (issueDate === null || dueDate === null) return null;
  const from = Date.parse(`${issueDate}T00:00:00Z`);
  const to = Date.parse(`${dueDate}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  const days = Math.round((to - from) / 86_400_000);
  if (days <= 0) return null;
  return `0:${days}`;
}

/** The unstructured message and the billing information share this many characters (IG v2.4, table 8, AddInf). */
const ADD_INF_MAX = 140;

/** What the QR input reads from an invoice's head. */
interface QrHead {
  id: string;
  number: string | null;
  currency: string;
  taxMinor: number;
  totalMinor: number;
  contactId: string | null;
  issueDate: string | null;
  dueDate: string | null;
  supplyDate?: string | null;
}

/**
 * The QR input of an invoice's LIVE rows, checked, or the refusal. Not a payload: only `buildQrBillFromLiveRows` turns it
 * into one. `numberSeed` seeds the reference: the invoice's number, or a stand-in for a draft (`draftPaymentPartInput`).
 */
function qrInputFromLiveRows(ctx: WorkspaceContext, document: QrHead, numberSeed: string, account: { iban: string | null }): Result {
  const invoiceId = document.id;
  const ws = readWorkspaceQr(ctx);
  if (ws === undefined) return err('workspace_not_found', { workspaceId: ctx.workspaceId });

  // S1a: the IBAN is the one the caller resolved (the issue writer: `resolveCreditorAccount`; `legacy_live`:
  // `cutoverAccount`, `workspace.creditor_iban` unless D251 names another). This function reads no account itself.
  const iban = account.iban;
  // M9: needs_qr_iban fires ONLY when there is no IBAN of any kind (the column is the sole creditor
  // IBAN store today). A plain IBAN would yield SCOR; a QR-IBAN yields QRR. The error CODE still
  // says qr_iban because it is a published wire code the Studio maps; the COLUMN it reads no longer
  // does, since it never held only QR-IBANs after M-2.
  if (iban === null || iban.length === 0) return err('needs_qr_iban', { documentId: invoiceId });
  if (!isValidIban(iban)) return err('needs_qr_iban', { documentId: invoiceId, reason: 'invalid_iban' });

  if (ws.creditor_name === null || ws.creditor_address === null) {
    return err('needs_creditor_address', { documentId: invoiceId });
  }
  if (!isQrCurrency(document.currency)) {
    return err('unsupported_currency', { documentId: invoiceId, currency: document.currency });
  }
  // m-3: the IG treats an empty Amt as an OPEN QR-bill, payable with any amount the payer types.
  // That is right for a donation slip and wrong for an invoice: a zero-total invoice has nothing to
  // collect, so emitting an open QR would invite an arbitrary payment against a CHF 0.00 receivable.
  // Deliberate refusal, never a silent open amount; the plain PDF (no payment part) still renders.
  if (document.totalMinor <= 0) {
    return err('zero_total', { documentId: invoiceId, reason: 'qr_bill_would_be_open_amount' });
  }
  if (document.contactId === null) return err('needs_customer', { documentId: invoiceId });
  const contact = readContact(ctx, document.contactId);
  if (contact === undefined) return err('needs_customer', { documentId: invoiceId });

  // The reference type used to be a pure function of the IBAN kind. From the v2.4 cutover it is a
  // function of the IBAN kind AND the currency: a QR-IBAN, and therefore the QRR reference it
  // mandates, is CHF-only (see QR_IBAN_CHF_ONLY_FROM for the four citations).
  //
  // A workspace holds exactly ONE creditor IBAN today, so a QR-IBAN-only creditor billing in EUR on
  // or after the cutover has no conformant payment part available at all. That is refused here,
  // explicitly and readably, rather than discovered by a customer whose bank rejects the slip. The
  // INVOICE is unaffected: it still issues, still posts, and still renders as a PDF without a
  // payment part, exactly as it does for any other currency the QR-bill cannot carry.
  //
  // The bill is dated by its own issue date, not by today, so re-rendering a bill issued before the
  // cutover keeps producing the bill that was actually sent.
  // A document without an issue date (none reaches here through A10) is dated on the book's day (sales-book-day).
  const billDate = document.issueDate ?? bookToday(ctx);
  if (isQrIban(iban) && document.currency !== QR_REFERENCE_CURRENCY && billDate >= QR_IBAN_CHF_ONLY_FROM) {
    return err('qr_iban_chf_only', {
      documentId: invoiceId,
      currency: document.currency,
      issueDate: billDate,
      effectiveFrom: QR_IBAN_CHF_ONLY_FROM,
      guideline: 'SIX Implementation Guidelines QR-bill v2.4, ch. 2.10 / 4.3.2',
      remedy: `bill this invoice against a plain IBAN (SCOR reference); a QR-IBAN carries CHF only. Keep exactly one active ${document.currency} bank account with a plain CH or LI IBAN (invoices.currency_account_fallback = use), or name one in invoices.bank_account_by_currency`,
      note: 'v2.3 remains valid until November 2027, so a bill already sent under it stays payable',
    });
  }
  const referenceType: QrReferenceType = isQrIban(iban) ? 'QRR' : 'SCOR';
  // The reference is seeded from the REAL number only (the draft gate above guarantees it exists),
  // so it is stable for the life of the issued invoice: re-rendering can never change it (M-1).
  const reference =
    referenceType === 'QRR' ? buildQrrReference(numberSeed) : buildScorReference(numberSeed);

  const lines = readLines(ctx, document.id);
  const voucherDate = billDate;
  const billing =
    document.number !== null
      ? buildSwicoS1({
          invoiceNumber: document.number,
          invoiceDate: voucherDate,
          vatNumber: ws.mwst_no,
          // The /32/ tag reconciles to `Amt` and to the posted VAT, or it is omitted entirely.
          vatRatePercent: swicoVatDetails(ctx, lines, document.totalMinor, document.taxMinor, { supply_date: document.supplyDate ?? null }),
          paymentConditions: swicoPaymentConditions(document.issueDate, document.dueDate),
        })
      : null;

  // The billing information is optional, the payment part is not: both share 140 characters (IG table 8, AddInf), and a
  // text that does not fit beside the message is left out of the code instead of taking the payment part with it. Said in
  // the sheet's warnings (`billing_info_left_out`).
  const unstructuredMessage = document.number !== null ? `Rechnung ${document.number}` : null;
  const billingLeftOut = billing !== null && (unstructuredMessage ?? '').length + billing.length > ADD_INF_MAX;
  const billingInfo = billingLeftOut ? null : billing;

  const qrInput: BuildQrBillInput = {
    iban,
    creditor: creditorToQrAddress(ws.creditor_name, ws.creditor_address),
    // Always the concrete gross (the zero-total guard above ran): an invoice never emits the
    // IG's open (amount-less) form, which is for donation-style slips, not receivables.
    amountMinor: document.totalMinor,
    currency: document.currency,
    debtor: contactToQrAddress(contact),
    referenceType,
    reference,
    unstructuredMessage,
    billingInfo,
    ebillIdentifier: contact.email,
  };

  const issues = validateQrBill(qrInput);
  if (issues.length > 0) {
    // A structural miss on the creditor/customer address is the fixable-address case (M10), named so
    // the GUI can point at the field instead of falling back to an unstructured address.
    const addressIssue = issues.find((i) => i.field.startsWith('creditor') || i.field.startsWith('debtor'));
    if (addressIssue !== undefined) {
      const which = addressIssue.field.startsWith('creditor') ? 'needs_creditor_address' : 'needs_customer_address';
      return err(which, { documentId: invoiceId, field: addressIssue.field, reason: addressIssue.reason });
    }
    return err('invalid_qr_bill', { documentId: invoiceId, issues });
  }

  return ok({ qrInput, billingLeftOut });
}

/**
 * What the payment part of a DRAFT would carry (`document_sheet`), judged by every check its issue applies: the same input
 * with the figures its issue would book (`as`) and a stand-in number of the series, encoded and measured. Neither the
 * payload nor the reference leaves this function: those exist from the issue on (M-1). Answers the issue's own refusal
 * when the invoice would have no payment part. The caller prints it struck through (`sheet/paymentPart.ts`).
 */
export function draftPaymentPartInput(
  ctx: WorkspaceContext,
  invoiceId: string,
  iban: string | null,
  as: { totalMinor: number; taxMinor: number; issueDate: string; dueDate: string | null },
): Result {
  const view = getDocument(ctx, { documentId: invoiceId });
  if (!view.ok) return view;
  const document = view.document as QrHead & { type: string; status: string };
  if (document.type !== 'invoice') return err('not_an_invoice', { documentId: invoiceId });
  const number = formatDocumentNumber('invoice', as.issueDate.slice(0, 4), 0);
  const input = qrInputFromLiveRows(ctx, { ...document, ...as, number }, number, { iban });
  if (!input.ok) return input;
  const { qrInput: q, billingLeftOut } = input as unknown as { qrInput: BuildQrBillInput; billingLeftOut: boolean };
  try {
    buildSwissQrCodeGraphic(buildQrBillPayload(ctx, q).swissQrPayload);
  } catch (e) {
    if (!(e instanceof SwissQrPayloadTooLongError)) throw e;
    return err('swiss_qr_payload_too_long', { documentId: invoiceId });
  }
  return ok({ iban: q.iban, creditor: q.creditor, debtor: q.debtor, currency: q.currency, billingLeftOut });
}

/**
 * Resolve a workspace + issued invoice into a Swiss QR-bill payload (qrbill.ts encodes it). Returns:
 *  - `needs_qr_iban` when NO IBAN of any kind is configured (M9); a plain PDF can still be produced.
 *  - `needs_creditor_address` / `needs_customer` / `needs_customer_address` when a structured address
 *    is incomplete (M10: a flagged, fixable error, never an unstructured fallback).
 *  - `unsupported_currency` when the invoice is not CHF/EUR (M13).
 *  - `invalid_qr_bill` (with the structural issues) if validation fails.
 * Reference: QRR (mod-10) when the stored IBAN is a QR-IBAN, else SCOR (ISO 11649). D31: the eBill
 * AltPmt (from the customer email) and Swico S1 StrdBkgInf are emitted when their data exists.
 */
export function buildQrBillFromLiveRows(ctx: WorkspaceContext, invoiceId: string, account: { iban: string | null }): Result {
  // Verkauf S1a (D232, A11 US-A11.14), GUARD 1: this is the one function that turns an invoice's LIVE rows into
  // a QR input, so it refuses once the invoice's artifacts are frozen. Its only callers are the issue writer
  // (inside the issue transaction, before its INSERT) and the `legacy_live` path of an invoice issued before
  // S1a. A read of the database at run time: no spread, cast or wrapper reaches past it.
  if (hasDocumentSnapshot(ctx, invoiceId)) {
    return err('invalid_state', { documentId: invoiceId, reason: 'issued_artifacts_frozen' });
  }
  const view = getDocument(ctx, { documentId: invoiceId });
  if (!view.ok) return view;
  const document = view.document as {
    id: string;
    type: string;
    number: string | null;
    status: string;
    currency: string;
    subtotalMinor: number;
    taxMinor: number;
    totalMinor: number;
    contactId: string | null;
    issueDate: string | null;
    dueDate: string | null;
    supplyDate?: string | null;
  };
  if (document.type !== 'invoice') return err('not_an_invoice', { documentId: invoiceId });

  // M-1: a DRAFT has no QR-bill. A draft-time reference would be fabricated from the internal doc id
  // and CHANGE on issue (the real number seeds it), and the rendered QR would be fully payable with
  // an unstable reference. The editor shows QR-READINESS instead; the QR exists from `issued` on.
  if (document.status === 'draft' || document.number === null) {
    return err('not_available', { documentId: invoiceId, status: document.status, reason: 'draft_has_no_qr_bill' });
  }

  const input = qrInputFromLiveRows(ctx, document, document.number, account);
  if (!input.ok) return input;
  const qrInput = (input as unknown as { qrInput: BuildQrBillInput }).qrInput;
  let bill;
  try {
    bill = buildQrBillPayload(ctx, qrInput);
  } catch (e) {
    // Guard 2 (./qrbill.ts) at a boundary: the code, never an unexpected error (critic minor 11).
    if (e instanceof FrozenPaymentPartError) return err('invalid_state', { documentId: invoiceId, reason: FROZEN_PAYMENT_PART_REASON, frozenDocumentId: e.documentId, field: e.field });
    throw e;
  }
  return ok({ qr: bill, qrInput, billingLeftOut: (input as unknown as { billingLeftOut: boolean }).billingLeftOut });
}

/**
 * The QR-bill of an invoice, SERVED (Verkauf S1a, D232): for an issued invoice the payload frozen at issue,
 * through the chokepoint `issuedArtifacts`; for one issued before S1a (`legacy_live`) today's live build. A
 * draft has none (M-1). Every caller (the issue summary, `get_document include:['qr']`, the eBill, the portal)
 * reads through here, so none of them can rebuild an issued payment part.
 */
export function buildQrBill(ctx: WorkspaceContext, invoiceId: string): Result {
  const view = getDocument(ctx, { documentId: invoiceId });
  if (!view.ok) return view;
  const document = view.document as { type: string; status: string; number: string | null };
  if (document.type !== 'invoice') return err('not_an_invoice', { documentId: invoiceId });
  if (document.status === 'draft' || document.number === null) {
    return err('not_available', { documentId: invoiceId, status: document.status, reason: 'draft_has_no_qr_bill' });
  }
  const served = issuedArtifacts(ctx, invoiceId);
  if (!served.ok) return served;
  const a = served as unknown as { qr: unknown; qrUnavailable: { code: string; detail: string; fields?: Record<string, unknown> } | null; legacyLive: boolean; qrError?: Result };
  if (a.qr !== null) return ok({ qr: a.qr });
  if (a.qrError !== undefined) return a.qrError;
  const gap = a.qrUnavailable ?? { code: 'unknown', detail: 'unknown' };
  if (gap.code === 'document_cancelled') return err('document_cancelled', { documentId: invoiceId, detail: gap.detail });
  return err(gap.code, { reason: 'issued_without_payment_part', ...(gap.fields ?? {}), documentId: invoiceId, detail: gap.detail, frozen: true });
}

// --- PDF rendering -----------------------------------------------------------------------------

/**
 * Escape a text string for a PDF literal (the minimal set: backslash and the two parentheses).
 */
export function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Where the Swiss QR Code's outer edge (the 46 mm symbol plus its 5 mm quiet zone) is placed on the
 * A4 page, as the LEFT and BOTTOM edges in PDF points.
 *
 * This is a placement, not a payment part. IG chapter 6 fixes the SYMBOL (46 x 46 mm, the 5 mm
 * border, the 7 x 7 mm recognition symbol) and `swiss-qr-graphic.ts` draws exactly that; the
 * millimetre-exact receipt/payment-part grid of the Style Guide (the 62 mm receipt column, the
 * perforation, the field blocks) is still NOT drawn, and nothing here should be read as claiming it.
 * The code sits in the lower-left of the page where the payment part will eventually begin, far
 * enough from the body text that the quiet zone is genuinely unprinted.
 */
const QR_GRAPHIC_X_PT = 20 * PT_PER_MM;
const QR_GRAPHIC_Y_PT = 15 * PT_PER_MM;

/**
 * The line the invoice PDF prints when the Swiss QR Code IS drawn (critic phase0-installable r1). It
 * used to read "Swiss QR-bill: payment part enclosed", which claims more than the page carries: this
 * renderer draws the Swiss QR Code alone (the symbol in the lower left), not the SIX payment part
 * with its receipt, scissors line and text blocks. So the line says what is there and what is not.
 * English for an `en` template locale, de-CH otherwise (the built-in default, like "Rechnung").
 */
export const QR_CODE_DRAWN_LINE: Readonly<Record<'de-CH' | 'en', string>> = {
  'de-CH': 'Swiss QR Code zum Bezahlen unten links (ohne Zahlteil und Empfangsschein)',
  en: 'Swiss QR Code for payment, lower left (no payment part or receipt)',
};

/** What the PDF renderer resolved about the payment part: the drawn graphic, or the reason there is none. */
export interface QrGraphicOutcome {
  payload: string | null;
  ops: string | null;
  /** The machine code + human detail behind a missing payment part. Null when one was drawn. */
  unavailable: { code: string; detail: string } | null;
  /** The encoded symbol's measurements, for a caller that has to act on a too-dense code. */
  graphic: {
    version: number;
    moduleCount: number;
    moduleSizeMm: number;
    meetsMinimumModuleSize: boolean;
    sizePt: number;
  } | null;
  /** The symbol itself, for the renderer that draws the whole payment part; never leaves the engine. */
  symbol: SwissQrCodeGraphic | null;
}

/**
 * Draw a payload into the Swiss QR Code, or name why the symbol cannot carry it. Pure.
 *
 * The SYMBOL can refuse a payload that passed every field-level check of `buildQrBill`: `validateQrBill` caps
 * each field but nothing caps their SUM, and IG chapter 6.2 caps the code itself at 997 characters / UTF-8 bytes.
 * A long creditor address plus a full 140-character AddInf plus an eBill AltPmt can clear every field cap and
 * still overflow the symbol, which gets its own named cause rather than arriving as `unknown`.
 */
export function qrGraphicFromPayload(payload: string): QrGraphicOutcome {
  try {
    // The symbol is built ONCE and then handed to the renderer, rather than built here for its
    // measurements and rebuilt inside the renderer from the payload. Encoding is by far the most
    // expensive thing on this path, and this one runs on every issued invoice and every PDF
    // re-render, not on a page view. `renderSwissQrCodePdfOps` takes either form and draws the same
    // operators from both, so nothing about the printed code depends on which arm was used.
    const symbol = buildSwissQrCodeGraphic(payload);
    const ops = renderSwissQrCodePdfOps(symbol, { xPt: QR_GRAPHIC_X_PT, yPt: QR_GRAPHIC_Y_PT });
    return {
      payload,
      ops,
      unavailable: null,
      symbol,
      graphic: {
        version: symbol.version,
        moduleCount: symbol.moduleCount,
        moduleSizeMm: symbol.moduleSizeMm,
        // IG 6.3 wants at least 0.4 mm per printed module and IG 6.4 fixes the code at 46 mm for
        // every version, which the guideline itself cannot satisfy at version 25 (46/117 = 0.393).
        // The flag is reported, never acted on by refusing: a caller who shortens the additional
        // information gets a code back under the floor, and a caller who does not still gets a code.
        meetsMinimumModuleSize: symbol.meetsMinimumModuleSize,
        sizePt: swissQrGraphicSizePt(),
      },
    };
  } catch (error) {
    if (error instanceof SwissQrPayloadTooLongError) {
      // A payload the symbol cannot carry is a payment part that does not exist. Saying so, and
      // shipping no QR comment either, keeps `hasQrBill` telling the truth and keeps `sendInvoice`
      // from mailing an invoice whose payment part is a claim rather than a code.
      return {
        payload: null,
        ops: null,
        unavailable: { code: 'swiss_qr_payload_too_long', detail: error.message },
        graphic: null,
        symbol: null,
      };
    }
    throw error;
  }
}

/**
 * Render the invoice as a minimal single-page PDF that lays out the payment-part / receipt fields
 * (creditor, debtor, amount, reference) as text, DRAWS the scannable Swiss QR Code, and EMBEDS the
 * raw Swiss QR Code payload as document metadata, so `get_document(include:['pdf','qr'])` returns a
 * self-describing artifact.
 *
 * Honestly scoped, and the scope moved: the code itself is now real (a genuine ISO/IEC 18004 symbol
 * at 46 mm with the 5 mm border and the 7 x 7 mm recognition symbol, proven by decoding the rendered
 * operators with an independent reader). What is still NOT drawn is the millimetre-exact SIX
 * payment-part/receipt GEOMETRY around it, and any G05 branding. Nothing here is SIX-certified:
 * scanning against the SIX reference validator is an open item and a process with SIX, not a
 * property of this file. PDF/A-3b (A32-OI1) is DEFERRED per D31 and is NOT claimed here.
 */
/** The PDF artifact an invoice render answers, issued (served) or `legacy_live` (drawn live). */
export interface InvoicePdf {
  base64: string;
  byteLength: number;
  hasQrBill: boolean;
  qrUnavailable: { code: string; detail: string } | null;
  qrGraphic: QrGraphicOutcome['graphic'];
  pdfaProfile: null;
  templateApplied: string | null;
  templateLocale: string;
  /** S1a: the bytes are the ones stored at issue (`documents.archive_pdf`). */
  stored?: boolean;
  storedFileId?: string;
  /** S1a: a template preview re-drew it from the snapshot with another layout. */
  rerendered?: boolean;
  /** S1a: issued before the freeze, drawn from today's data ("Stand heute"). */
  legacyLive?: boolean;
}

/**
 * The invoice PDF, SERVED (Verkauf S1a, D232): an issued invoice's bytes come from the chokepoint
 * `issuedArtifacts` (the stored bytes, or the pure re-draw from its snapshot), never a rebuild from live rows.
 * `templateId` is the template preview: a re-draw from the snapshot with that layout, `rerendered: true`. A cancelled
 * invoice is drawn marked and without its payment part; `asIssued` reads the paper as it went out (US-A11.23).
 */
export function renderInvoicePdf(
  ctx: WorkspaceContext,
  invoiceId: string,
  opts?: { templateId?: string; asIssued?: boolean },
): Result {
  const view = getDocument(ctx, { documentId: invoiceId });
  if (!view.ok) return view;
  const document = view.document as { type: string; number: string | null; status: string };
  if (document.type !== 'invoice') return err('not_an_invoice', { documentId: invoiceId });
  if (document.status === 'draft' || document.number === null) {
    return err('not_available', { documentId: invoiceId, status: document.status, reason: 'draft_has_no_invoice_pdf' });
  }
  const served = issuedArtifacts(ctx, invoiceId, { withPdf: true, ...opts });
  if (!served.ok) return served;
  return ok({ pdf: (served as unknown as { pdf: InvoicePdf }).pdf });
}

/**
 * Draw an issued invoice's PDF from its snapshot and its stored payload. PURE (no `ctx`): the renderer of
 * `renderIssuedPdf` (./issuedArtifacts.ts) and of the archived bytes, so the stored PDF and a re-draw match, and
 * of a `legacy_live` invoice's PDF (`legacyLive`: the head from its live row, the payload of its one build). The
 * G05 template seam contributes only the footer lines and their locale; the QR payload never passes through it.
 */
export function drawInvoicePdf(
  snapshot: Pick<IssuedSnapshot, 'head' | 'qrUnavailable'>,
  qrPayload: string | null,
  template: { templateId: string | null; locale: string; footerLines: readonly string[] },
  /** The word a cancelled invoice carries below its number; null on every other one. */
  mark: string | null = null,
): InvoicePdf {
  const qr: QrGraphicOutcome =
    qrPayload === null
      ? { payload: null, ops: null, unavailable: snapshot.qrUnavailable ?? { code: 'unknown', detail: 'unknown' }, graphic: null, symbol: null }
      : qrGraphicFromPayload(qrPayload);
  return drawPdf({ number: snapshot.head.number, currency: snapshot.head.currency, totalMinor: snapshot.head.totalMinor }, qr, template, mark);
}

/** The one page layout every invoice PDF is drawn with (`drawInvoicePdf`). Pure. */
function drawPdf(
  head: { number: string | null; currency: string; totalMinor: number },
  qr: QrGraphicOutcome,
  tpl: { templateId: string | null; locale: string; footerLines: readonly string[] },
  mark: string | null,
): InvoicePdf {
  const amount = (head.totalMinor / 100).toFixed(2);
  // The printed reason is the reason the ENGINE gave (never a guess): the cause named at issue, or the live
  // build's refusal for a `legacy_live` invoice.
  const bodyLines = [
    `Rechnung ${head.number ?? ''}`,
    ...(mark === null ? [] : [mark]),
    `Betrag: ${head.currency} ${amount}`,
    qr.unavailable === null
      ? QR_CODE_DRAWN_LINE[tpl.locale === 'en' ? 'en' : 'de-CH']
      : `QR-bill: not available (${qr.unavailable.detail})`,
  ];

  const text = bodyLines
    .map((line, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${pdfEscape(line)}) Tj ET`)
    .join('\n');
  // The footer occupies a fixed y-band (240pt, stepping down 14pt for at most MAX_FOOTER_LINES lines), clear of
  // the QR zone. Layout only: the QR ops below are appended verbatim, after the footer, unchanged.
  const footerOps = tpl.footerLines
    .map((line, i) => `BT /F1 9 Tf 60 ${240 - i * 14} Td (${pdfEscape(line)}) Tj ET`)
    .join('\n');
  const body = footerOps.length === 0 ? text : `${text}\n${footerOps}`;
  const content = qr.ops === null ? body : `${body}\n${qr.ops}`;
  // The QR payload also rides as a PDF comment line, emitted only when a real symbol was drawn.
  const pdf = buildMinimalPdf(content, qr.payload);
  return {
    base64: Buffer.from(pdf, 'latin1').toString('base64'),
    byteLength: Buffer.byteLength(pdf, 'latin1'),
    hasQrBill: qr.payload !== null,
    qrUnavailable: qr.unavailable,
    qrGraphic: qr.graphic,
    pdfaProfile: null,
    templateApplied: tpl.templateId,
    templateLocale: tpl.locale,
  };
}

/** Assemble a minimal, valid single-page PDF from a content stream, with the QR payload as a comment. */
export function buildMinimalPdf(content: string, qrPayload: string | null): string {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    // /WinAnsiEncoding so the umlauts on the invoice survive: the content stream is latin1, and a
    // base-14 Type1 font with NO /Encoding resolves through StandardEncoding, where 0xFC is `ae`
    // and every ü in a Swiss address or line description corrupts. Same fix, same reason, as
    // `src/core/reports/export.ts` and `src/core/dunning/pdf.ts` (A15 critic, filed against A11).
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];

  let pdf = '%PDF-1.4\n';
  if (qrPayload !== null) {
    // A PDF comment carrying the exact Swiss QR payload (newlines escaped) so the artifact is
    // self-describing and testable without decoding a QR graphic.
    pdf += `%SwissQR:${qrPayload.replace(/\r?\n/g, '\\n')}\n`;
  }
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return pdf;
}

// --- Verbs -------------------------------------------------------------------------------------

/**
 * Issue an invoice: A10's `transitionDocument(..., 'issued')` runs the guard + gap-free numbering and
 * invokes A11's registered poster (which posts the balanced VAT entry) atomically. On success the QR
 * summary is attached (or the `needs_qr_iban` reason surfaced) so the caller learns issue + QR state
 * in one round-trip. Idempotent on `idempotencyKey` (§H-IDEMPOTENT via A10).
 */
export function issueInvoice(
  ctx: WorkspaceContext,
  input: { invoiceId: string; idempotencyKey?: string; overrideReason?: string; overrideCustomer?: boolean; expectVersion?: number; draftAccount?: DraftAccountChoice; [ISSUE_DAY]?: string; [UNATTENDED]?: true },
): Result {
  // The A12 tick hands the day it priced on under the in-process `ISSUE_DAY` key (sales-book-day); every other
  // caller (Studio, agent, REST) cannot set it, and the issue reads the clock once as before.
  const handed = input[ISSUE_DAY];
  const transition = transitionDocument(
    ctx,
    {
      documentId: input.invoiceId,
      to: 'issued',
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      // D235 W0 (inv-edit-guard): why a line made from a sales order differs from its order line (audited).
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      ...(input.overrideCustomer !== undefined ? { overrideCustomer: input.overrideCustomer } : {}),
      ...(input.expectVersion !== undefined ? { expectVersion: input.expectVersion } : {}),
      ...(input.draftAccount !== undefined ? { draftAccount: input.draftAccount } : {}),
    },
    { ...(typeof handed === 'string' ? { issueDay: handed } : {}), ...(input[UNATTENDED] === true ? { unattended: true } : {}) },
  );
  if (!transition.ok) return transition;
  // D235 W0: `sales_order.invoiced` fires when this issue brought its order to `invoiced` (an issued invoice).
  const invoicedOrder = ctx.store.db
    .prepare(
      `SELECT DISTINCT so.id FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND so.status = 'invoiced' LIMIT 1`,
    )
    .get(ctx.workspaceId, input.invoiceId) as { id: string } | undefined;

  const qr = buildQrBill(ctx, input.invoiceId);
  const qrSummary = qr.ok
    ? { available: true, ...(qr.qr as object) }
    : { available: false, reason: qr.error };
  return ok({ ...transition, qr: qrSummary, invoicedOrderId: invoicedOrder?.id ?? null });
}

/** Abort the send transaction so a relay/transition failure is never memoised as the key's result. */
class SendAbort {
  constructor(public readonly result: Result) {}
}

/**
 * The idempotency verb the send's INTENT is recorded under, distinct from the completed result. The
 * `send_invoice` verb holds the finished outcome; this one holds the fact that a transport call was
 * about to happen (`dispatching`) or has happened but its records have not landed (`transmitted`).
 */
const SEND_ATTEMPT_VERB = 'send_invoice_attempt';

/** `mail`: the words handed to the transport, for the log a reconcile writes (US-A11.24); absent on an older attempt. */
type SendAttempt = { phase: 'dispatching' | 'transmitted'; to: string; mail?: MailText };

/**
 * US-A12.29, ENGINE-ONLY: a Serie that sends by itself judges the very mail that is about to leave, in the transaction that claims it.
 * Answers why it may not leave, or null. A symbol, so no outside input carries it.
 */
export const SEND_ONLY_IF: unique symbol = Symbol('till.sales.sendOnlyIf');
export type SendJudge = (mail: { to: string; subject: string; body: string }) => string | null;

/** How long an open attempt counts as a mail that is leaving right now. After that a person may send again; a Serie or an agent never does. */
const SEND_RUNS_MS = 10 * 60 * 1000;

/** The refusal of an open attempt to mail this invoice: a running one holds everybody, a doubtful one whoever is not a person at the screen. */
function openAttempt(ctx: WorkspaceContext, invoiceId: string, person: boolean): 'send_running' | 'send_outcome_unknown' | null {
  const rows = ctx.store.db
    .prepare(`SELECT created_at AS at FROM idempotency WHERE workspace_id = ? AND verb LIKE ? AND (CASE WHEN json_valid(key) THEN json_extract(key, '$[0]') END) = ?`)
    .all(ctx.workspaceId, `%${SEND_ATTEMPT_VERB}`, invoiceId) as { at: string }[];
  // The distance and not the age: an attempt from a day the clock was wrong lies in the future and holds nobody up.
  if (rows.some((r) => Math.abs(Date.parse(ctx.clock.now()) - Date.parse(r.at)) < SEND_RUNS_MS)) return 'send_running';
  return rows.length > 0 && !person ? 'send_outcome_unknown' : null;
}

/** An attempt of another call whose mail left and whose records did not land. */
function leftUnrecorded(ctx: WorkspaceContext, invoiceId: string): SendAttempt | undefined {
  const row = ctx.store.db
    .prepare(`SELECT result_json AS attempt FROM idempotency WHERE workspace_id = ? AND verb LIKE ? AND (CASE WHEN json_valid(key) THEN json_extract(key, '$[0]') END) = ? AND json_extract(result_json, '$.phase') = 'transmitted' ORDER BY rowid DESC LIMIT 1`)
    .get(ctx.workspaceId, `%${SEND_ATTEMPT_VERB}`, invoiceId) as { attempt: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.attempt) as SendAttempt);
}

/** The invoice is recorded as sent, so no attempt of it is open any more, whichever call left it. */
function clearSendAttempts(ctx: WorkspaceContext, invoiceId: string): void {
  ctx.store.db.prepare(`DELETE FROM idempotency WHERE workspace_id = ? AND verb LIKE ? AND (CASE WHEN json_valid(key) THEN json_extract(key, '$[0]') END) = ?`).run(ctx.workspaceId, `%${SEND_ATTEMPT_VERB}`, invoiceId);
}

/** Read the durable attempt record for a key, if one survived a prior crash. */
function readSendAttempt(ctx: WorkspaceContext, scopedKey: string): SendAttempt | undefined {
  return ctx.store.recallIdempotent<SendAttempt>(ctx.workspaceId, scopedKey, SEND_ATTEMPT_VERB);
}

/** Write or advance the attempt record in its OWN committed transaction, outside the send's unit. */
function writeSendAttempt(ctx: WorkspaceContext, scopedKey: string, attempt: SendAttempt): void {
  // The scope through the store (K1): inside a composite's `innerWrite` the attempt record must sit
  // where `readSendAttempt`'s `recallIdempotent` looks for it, never in the bare public scope.
  const scope = ctx.store.idempotencyScope(SEND_ATTEMPT_VERB);
  ctx.store.tx(() => {
    ctx.store.db
      .prepare('DELETE FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?')
      .run(ctx.workspaceId, scope, scopedKey);
    ctx.store.db
      .prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctx.workspaceId, scopedKey, scope, JSON.stringify(attempt), ctx.clock.now());
  });
}

/** Clear the attempt record: only ever after a transport said, definitively, that nothing was sent. */
function clearSendAttempt(ctx: WorkspaceContext, scopedKey: string): void {
  const scope = ctx.store.idempotencyScope(SEND_ATTEMPT_VERB);
  ctx.store.tx(() => {
    ctx.store.db
      .prepare('DELETE FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?')
      .run(ctx.workspaceId, scope, scopedKey);
  });
}

/**
 * Send an issued invoice by email (OP4). Renders the PDF, attaches it, dispatches via the injected
 * relay, records `sent_to_email`, and transitions the document to `sent` via A10.
 *
 * THE RULE (US-A11.5): no path here may write a `sent` status record, set `sent_to_email`, or return
 * `transmitted: true` without a real transmission having occurred. Every rejection states
 * `transmitted: false` explicitly, which is the shape the spec words for `needs_email_config`.
 *
 * Honest P9 degradation, status stays `issued` and the PDF stays downloadable in every case:
 *  - `needs_customer_email` (M17): no recipient on file.
 *  - `needs_email_config` (M18): no transport wired at all.
 *  - `needs_email_transport`: `workspace.email_relay` names a relay but no transport is wired. This
 *    used to be the silent failure: it returned a `{ok:true}` STUB, so `sendInvoice` reported
 *    success and appended a `sent` row with no email ever sent. There is no transport in the MIT
 *    core, deliberately (see `EmailRelayPort`), so a configured mode alone can never mean "sent".
 *  - `needs_confirmation` (M15/P8): outbound is draft-by-default.
 *
 * M-2 ordering: the transmission is the ONE irreversible act, so EVERY guard runs before
 * `relay.send`.
 *
 * m-1 ordering (the outbound effect is not transactional): the transport call is made OUTSIDE any
 * transaction, and the intent to call it is committed BEFORE it. A rollback after a successful
 * transmission used to erase the record of it and let the retry send a second email. The attempt
 * record now survives the rollback and drives the retry:
 *  - `dispatching` and no completed result: the outcome is UNKNOWN, so the retry refuses with
 *    `send_outcome_unknown` rather than gambling on a duplicate.
 *  - `transmitted`: the mail definitively went out but its records did not land, so the retry
 *    reconciles by writing them, transmitting nothing.
 *  - an `{ok:false}` transport (nothing left the building) clears the attempt, so a later retry may
 *    transmit once the fault clears.
 */
export function sendInvoice(
  ctx: WorkspaceContext,
  input: { invoiceId: string; email?: string; idempotencyKey?: string; confirmed?: boolean; withoutPaymentPartReason?: string; [SEND_ONLY_IF]?: SendJudge },
): Result {
  // Verkauf S1a (D232, A11 US-A11.6): sending an invoice without a payment part anyway is a per-call override
  // with a required, audited reason (D172). An empty reason is refused before anything else.
  if (input.withoutPaymentPartReason !== undefined && (typeof input.withoutPaymentPartReason !== 'string' || input.withoutPaymentPartReason.trim() === '')) {
    return err('invalid_input', { field: 'withoutPaymentPartReason', reason: 'a reason is required to send an invoice without a payment part', transmitted: false });
  }
  // The send's idempotency identity is (this invoice, this key), the transitionDocument pattern.
  const scopedKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? JSON.stringify([input.invoiceId, input.idempotencyKey])
      : undefined;

  // A call without a key leaves its attempt too, so a second mail of the same invoice sees that one is leaving.
  const attemptKey = scopedKey ?? JSON.stringify([input.invoiceId]);

  // Replay a COMPLETED send before any guard: retrying a committed send returns the original result
  // (and transmits nothing) instead of tripping the status guard on `sent`.
  if (scopedKey !== undefined) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'send_invoice');
    if (replayed !== undefined) return replayed;
  }

  // An unresolved prior attempt outranks every guard below, because it is the one thing that can
  // make a second transport call a duplicate email rather than a first send.
  const priorAttempt = scopedKey === undefined ? undefined : readSendAttempt(ctx, scopedKey);
  if (priorAttempt?.phase === 'dispatching') {
    return err('send_outcome_unknown', {
      documentId: input.invoiceId,
      transmitted: null,
      email: priorAttempt.to,
      reason: 'a prior attempt reached the transport and its outcome is unknown; resolve it by hand',
    });
  }

  const view = getDocument(ctx, { documentId: input.invoiceId });
  if (!view.ok) return view;
  const document = view.document as { type: string; status: string; contactId: string | null };
  if (document.type !== 'invoice') return err('not_an_invoice', { documentId: input.invoiceId, transmitted: false });

  /**
   * The post-transmission records, committed as one unit. Never reached without a real send.
   * `recipient` is the address the mail actually LEFT for: on the reconcile of a prior transmitted
   * attempt that is the attempt's own `to`, never the contact's email as it reads now (D165 round 2,
   * independent critic finding 2: a rewrite between the send and the reconcile was recorded as the
   * recipient of a mail it never received). `mail` is the words it left with, for the same reason.
   */
  let withoutPaymentPartAudit: string | null = null;
  // Another call mailed this very invoice and broke off before it was recorded: whoever sends next records that mail and makes no
  // second one. A Serie does not decide that, it waits for a person.
  const foreign = priorAttempt === undefined && document.status === 'issued' && input[SEND_ONLY_IF] === undefined ? leftUnrecorded(ctx, input.invoiceId) : undefined;
  const recordSent = (recipient: string, mail: MailText): Result => {
    const run = (): Result => {
      if (withoutPaymentPartAudit !== null) {
        appendAuditLog(
          { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
          { entityKind: 'document', entityId: input.invoiceId, action: `send_without_payment_part: ${withoutPaymentPartAudit.slice(0, 200)}`, actor: ctx.actor, at: ctx.clock.now() },
        );
      }
      ctx.store.db
        .prepare('UPDATE document SET sent_to_email = ? WHERE workspace_id = ? AND id = ?')
        .run(recipient, ctx.workspaceId, input.invoiceId);
      const transition = transitionDocument(ctx, { documentId: input.invoiceId, to: 'sent' });
      if (!transition.ok) throw new SendAbort(transition);
      // G05 §10: the log row lands IN THE SAME WRITE as the send's own status transition (spec
      // §10.4), so a send that recorded its outcome also recorded its log row, or neither landed.
      // The row records exactly the words that left (US-A11.24).
      recordDispatch(ctx, {
        documentKind: 'invoice',
        documentId: input.invoiceId,
        contactId: document.contactId,
        recipientEmail: recipient,
        channel: 'smtp',
        ...loggedMail(mail),
        outcome: 'sent',
        // A mail that is only recorded now is nobody's word about this invoice: who sent it is not known any more.
        byRun: input[SEND_ONLY_IF] !== undefined || priorAttempt !== undefined || foreign !== undefined,
      });
      // `recordedEarlier`: this call mailed nothing, it records the mail an earlier one sent, to the address that one had.
      return ok({ ...transition, sentToEmail: recipient, transmitted: true, ...(priorAttempt === undefined && foreign === undefined ? {} : { recordedEarlier: true }) });
    };
    try {
      if (scopedKey !== undefined) {
        const result = ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'send_invoice', run);
        // The completed result is now the durable record; the attempt row has served its purpose.
        ctx.store.tx(() => clearSendAttempts(ctx, input.invoiceId));
        return result;
      }
      return ctx.store.tx(() => {
        const result = run();
        clearSendAttempts(ctx, input.invoiceId);
        return result;
      });
    } catch (e) {
      if (e instanceof SendAbort) return { ...e.result, transmitted: true };
      throw e;
    }
  };

  // A prior attempt that definitively TRANSMITTED, whose records did not land: reconcile without
  // touching the transport again. FIRST, before every guard below (D165 follow-up, the security
  // review's fail-open state drift): the mail left, so a guard about sending (confirmation, the
  // customer's email as it reads now, the PDF or QR part as they render now) must not answer
  // `transmitted: false` and leave the invoice `issued`, as if nothing had gone out and a send under
  // another key were still the first. The transition inside still refuses an invoice that cannot be
  // `sent` (cancelled meanwhile), and then says `transmitted: true`.
  // An attempt from before US-A11.24 left with the bare number as its subject and no text: recorded as that.
  const left = priorAttempt?.phase === 'transmitted' ? priorAttempt : foreign;
  if (left !== undefined) {
    return recordSent(left.to, left.mail ?? { subject: invoiceEmailSubject(readInvoiceNumber(ctx, input.invoiceId)), body: '', locale: 'de-CH', defaulted: true });
  }

  // Status legality BEFORE any side effect: a draft (or cancelled) invoice transmits ZERO emails.
  // This is the same guard the transition inside will re-check; running it first keeps the
  // `illegal_transition` from arriving only after the email left the building.
  const legal = assertTransition(document.status as DocumentStatus, 'sent', 'invoice');
  if (!legal.ok) return { ...legal, transmitted: false };

  // US-A11.24: the words `dispatch_preview` shows, resolved once; the transport, the attempt and every log row take these.
  const mail = mailTextOf(ctx, { documentKind: 'invoice', documentId: input.invoiceId });
  if (mail === null) return err('document_cancelled', { documentId: input.invoiceId, transmitted: false });

  // P8 (M15): sending is outbound and draft-by-default. Unless the workspace's `posting.autoIssue`
  // dial is on OR a human passed `confirmed`, the outbound step waits for a human.
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', {
      documentId: input.invoiceId,
      transmitted: false,
      reason: 'outbound_send_requires_confirmation',
    });
  }

  // M17: resolve the recipient (explicit override, else the contact's email); preserve typed input.
  let email = input.email ?? null;
  if (email === null && document.contactId !== null) {
    const contact = ctx.store.db
      .prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, document.contactId) as { email: string | null } | undefined;
    email = contact?.email ?? null;
  }
  if (email === null || email.length === 0) {
    // G05 §10: an attempt that sent nothing is exactly what the "never arrived" conversation needs
    // to see, so the refusal is logged as a degraded dispatch. Log-only: the refusal is unchanged.
    recordDispatch(ctx, {
      documentKind: 'invoice',
      documentId: input.invoiceId,
      contactId: document.contactId,
      recipientEmail: null,
      channel: 'smtp',
      ...loggedMail(mail),
      outcome: 'degraded',
      degradeReason: 'needs_customer_email',
    });
    return err('needs_customer_email', { documentId: input.invoiceId, transmitted: false });
  }

  const pdf = renderInvoicePdf(ctx, input.invoiceId);
  if (!pdf.ok) return { ...pdf, transmitted: false };

  // An invoice with no payment part is not one a Swiss customer can pay, and `renderInvoicePdf`
  // returns `ok` for it (the PDF is a valid artifact, it just carries no QR). Sending it anyway is
  // how a false explanation used to reach the customer while the document advanced to `sent`, so
  // this refuses instead, naming the cause the operator has to fix. It fails CLOSED: the failures
  // that reach here are all data defects (no IBAN, an unstructured or incomplete address, a
  // character the IG forbids), never a legitimate "this invoice wants no QR".
  const overrideReason = input.withoutPaymentPartReason?.trim();
  if ((pdf.pdf as { hasQrBill: boolean }).hasQrBill !== true && overrideReason === undefined) {
    // The cause comes from the render that just ran, not from a second `buildQrBill` call. The
    // second call was a second source of truth: once the SYMBOL could refuse a payload `buildQrBill`
    // had accepted, re-deriving the cause answered `unknown` for exactly the failure the operator
    // most needs named.
    const gap = (pdf.pdf as { qrUnavailable: { code: string; detail: string } | null }).qrUnavailable;
    return err('needs_qr_bill', {
      documentId: input.invoiceId,
      transmitted: false,
      reason: gap?.code ?? 'unknown',
      detail: gap?.detail ?? 'unknown',
    });
  }
  // The audited override (D172): the reason is written into the hash-chained audit log in the same write that
  // records the send, AFTER the transport succeeded (critic minor 8), so a refused or failed send leaves none.
  if ((pdf.pdf as { hasQrBill: boolean }).hasQrBill !== true && overrideReason !== undefined) withoutPaymentPartAudit = overrideReason;
  const to = email;

  // M18/OP4: the transport. A `workspace.email_relay` mode with nothing wired behind it is named
  // explicitly rather than stubbed, so a configured-but-inert relay can never look like a send.
  const relay = ctx.emailRelay;
  if (relay === undefined) {
    const configured = configuredRelayMode(ctx);
    // G05 §10: a degraded attempt is logged with the verb's own P9 reason before the refusal
    // returns unchanged.
    recordDispatch(ctx, {
      documentKind: 'invoice',
      documentId: input.invoiceId,
      contactId: document.contactId,
      recipientEmail: to,
      channel: 'smtp',
      ...loggedMail(mail),
      outcome: 'degraded',
      degradeReason: configured === null ? 'needs_email_config' : 'needs_email_transport',
    });
    return configured === null
      ? err('needs_email_config', { documentId: input.invoiceId, email, transmitted: false })
      : err('needs_email_transport', {
          documentId: input.invoiceId,
          email,
          transmitted: false,
          configured,
          reason: 'workspace.email_relay names a relay but no transport is wired into the context',
        });
  }

  // Commit the INTENT before the irreversible act, so a crash between the two is recoverable. The
  // intent and its retraction below are the send's own bookkeeping, not the send: they never mark an
  // approval's act as having run (D165, `withoutCommitMark`), so an approval whose relay answered that
  // nothing left stays rejectable. A transport that THROWS leaves the outcome unknown, and that marks.
  // US-A12.29: ONE claim for every way an invoice is mailed. The status, the open attempts and a Serie's own question are read in the
  // transaction that writes it, so two senders at once mail one invoice once.
  const refused = ctx.store.withoutCommitMark(() =>
    ctx.store.tx((): Result | null => {
      const now = ctx.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.invoiceId) as { status: string } | undefined;
      const still = assertTransition((now?.status ?? 'cancelled') as DocumentStatus, 'sent', 'invoice');
      if (!still.ok) return { ...still, transmitted: false };
      const judge = input[SEND_ONLY_IF];
      const open = openAttempt(ctx, input.invoiceId, judge === undefined && personsOwnAct(ctx));
      if (open !== null) return err(open, { documentId: input.invoiceId, transmitted: false });
      const reason = judge?.({ to, subject: mail.subject, body: mail.body }) ?? null;
      if (reason !== null) return err('send_waits_for_person', { documentId: input.invoiceId, transmitted: false, reason });
      writeSendAttempt(ctx, attemptKey, { phase: 'dispatching', to });
      return null;
    }),
  );
  if (refused !== null) return refused;

  // The transport runs OUTSIDE any transaction: an outbound side effect cannot live inside something
  // that can roll back after it. A throw here leaves the attempt at `dispatching` (outcome unknown).
  let sent: ReturnType<typeof relay.send>;
  try {
    sent = relay.send({
      to,
      subject: mail.subject,
      body: mail.body,
      pdfBase64: (pdf.pdf as { base64: string }).base64,
    });
  } catch (e) {
    markUnknownOutcome(ctx);
    throw e;
  }

  if (!sent.ok) {
    // The port contract: `{ok:false}` means nothing left the building, so the intent is retractable
    // and a later retry with the same key may transmit once the fault clears.
    ctx.store.withoutCommitMark(() => clearSendAttempt(ctx, attemptKey));
    // G05 §10: the failed attempt is a log row too, with the transport's own reason.
    recordDispatch(ctx, {
      documentKind: 'invoice',
      documentId: input.invoiceId,
      contactId: document.contactId,
      recipientEmail: to,
      channel: 'smtp',
      ...loggedMail(mail),
      outcome: 'failed',
      degradeReason: sent.reason,
    });
    return err('email_send_failed', {
      documentId: input.invoiceId,
      transmitted: false,
      reason: sent.reason,
    });
  }

  // It went out. Record that fact durably BEFORE attempting the bookkeeping, so a fault in the
  // bookkeeping can never be mistaken for "nothing was sent".
  writeSendAttempt(ctx, attemptKey, { phase: 'transmitted', to, mail });
  return recordSent(to, mail);
}

/**
 * D165: a transport that threw may or may not have sent, so an approval replaying this send must count
 * as having run (`commitMarkNow`). Best effort: the transport's own error is the one the caller sees.
 */
function markUnknownOutcome(ctx: WorkspaceContext): void {
  try {
    ctx.store.commitMarkNow();
  } catch {
    // The transport's error is rethrown by the caller; a failed stamp must not replace it.
  }
}

/** The configured relay MODE, which is a setting and never by itself a transport. */
export function configuredRelayMode(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT email_relay AS mode FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { mode: string | null } | undefined;
  return row?.mode == null || row.mode.length === 0 ? null : row.mode;
}

/** The issued invoice's number (the send path only runs post-issue, so it exists). */
function readInvoiceNumber(ctx: WorkspaceContext, invoiceId: string): string {
  const row = ctx.store.db
    .prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, invoiceId) as { number: string | null } | undefined;
  return row?.number ?? '';
}

/**
 * The subject every invoice mail had before US-A11.24 (`mailTextOf` resolves it now). It is still what a send records
 * whose mail left under the old words and whose records did not land.
 */
export function invoiceEmailSubject(invoiceNumber: string, locale: 'de-CH' | 'en' = 'de-CH'): string {
  const templates: Record<'de-CH' | 'en', (n: string) => string> = {
    'de-CH': (n) => (n.length > 0 ? `Rechnung ${n}` : 'Rechnung'),
    en: (n) => (n.length > 0 ? `Invoice ${n}` : 'Invoice'),
  };
  return templates[locale](invoiceNumber);
}

/**
 * The P8 outbound approval dial (M15). `workspace.posting_auto_issue = 1` lets an agent send without a
 * per-invoice human confirmation; 0/NULL (the safe default) makes the outbound step wait.
 */
export function autoSendEnabled(ctx: WorkspaceContext): boolean {
  const row = ctx.store.db
    .prepare('SELECT posting_auto_issue AS v FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { v: number | null } | undefined;
  return row?.v === 1;
}

// The relay port itself lives on `WorkspaceContext` as `EmailRelayPort` (context.ts): a typed,
// injected seam like the clock and the ids, not an untyped cast. There is deliberately NO transport
// in the MIT core, and there is deliberately no stub standing in for one: the `{ok:true}` stub that
// used to answer for a configured `workspace.email_relay` is what let the audit trail lie.
