/**
 * A09, customers & items: invoicing-lite master data (no ledger posting).
 */

export {
  createContact,
  updateContact,
  archiveContact,
  unarchiveContact,
  getContact,
  listContacts,
  tagContact,
  CONTACT_KINDS,
} from './contact.js';
export type { CreateContactInput, ContactPatch, ContactAddress } from './contact.js';

// C00, the CRM extension of A09: the OP5 activity log, dedupe/merge and revDSG anonymise.
export { logActivity, contactTimeline, ACTIVITY_KINDS } from './contactActivity.js';
export { mergeContacts, anonymiseContact } from './contactMerge.js';
export { setHeadOffice, headOfficeShapeRefusal } from './headOffice.js';
export { importContacts, checkContactImport } from './contactImport.js';
export { createContactVerb, deleteContactTemplate, listContactTemplates, saveContactTemplate } from './contactTemplates.js';

export { createItem, updateItem, archiveItem, unarchiveItem, deleteItem, getItem, listItems } from './item.js';
export type { CreateItemInput, ItemPatch, ListItemsFilter } from './item.js';
export { ITEM_LIST_SORTS, ITEM_LIST_MISSING, ITEM_LIST_STATUSES, ITEM_TEXT_MAX } from './item.js';
// D00 S5a: the bulk set, its act record and the way back.
export { itemsBulkUpdate, selectionDigest, recordItemBulkAct, BULK_FIELDS, BULK_MAX_SETTING, ITEM_BULK_ACT_KINDS } from './itemBulk.js';
export type { ItemsBulkUpdateOk, ItemsBulkUpdateInput, ItemChange, ItemBulkActKind } from './itemBulk.js';
// D00 S6: the agent upsert, the import, the catalog money columns.
export { itemsUpsert, UPSERT_FIELDS } from './itemUpsert.js';
export type { ItemsUpsertOk, ItemRowResult } from './itemUpsert.js';
export { itemsImportPreview, itemsImportCommit, parsePriceCell, IMPORT_COLUMNS, IMPORT_TEMPLATE_CSV } from './itemImport.js';
export type { ItemsImportPreviewOk } from './itemImport.js';
export { ITEM_MONEY_COLUMNS, ITEM_COLUMN_WAIVERS, ITEM_MONEY_CHILD_TABLES, isItemMoneyColumn, ITEM_SITE_MONEY_COLUMNS, ITEM_SITE_COLUMN_WAIVERS } from './itemMoneyColumns.js';
// D00 slice G3 (D289): the item per warehouse and the one moves-stock answer.
export { itemSiteSet, itemSiteList, itemResolve, movesStock, ITEM_STOCK_TYPES, SITE_STOCK_TYPES, BLOCK_LEVELS, ALLOW_NEGATIVE_VALUES } from './itemSite.js';
export { itemCopyToSites, ITEM_COPY_GROUPS } from './itemCopy.js';
// D00 US-D00.9: turnover, quantity and margin per item (a read model, posts nothing).
export { itemSalesSummary, itemStatsRange, ITEM_STATS_PERIODS } from './itemStats.js';
export type { ItemSalesSummaryOk, ItemSalesFigure, ItemSalesCurrencyFigure, ItemStatsPeriod } from './itemStats.js';

// D00, the products/items master: the item enums, the category tree, and the price lists + resolver.
export { ITEM_KINDS, ITEM_UNITS, ITEM_STATUSES, PRICE_LIST_SCOPES, isItemKind, isItemUnit, isItemStatus } from './itemEnums.js';
export type { ItemKind, ItemUnit, ItemStatus, PriceListScope } from './itemEnums.js';
export { upsertItemCategory, deleteItemCategory, listItemCategories } from './itemCategories.js';
export type { UpsertCategoryInput } from './itemCategories.js';
export {
  upsertPriceList,
  setPriceListPrice,
  unsetPriceListPrice,
  deletePriceList,
  listPriceLists,
  getPriceList,
  resolvePrice,
  priceListPriceAt,
} from './priceLists.js';
export { chargedPriceAnswer } from './chargedPrice.js';
export { explainPrice } from './priceExplain.js';
export { listPriceRules, priceSheet } from './priceRules.js';
export { draftPriceRule, dropPriceRule, getPriceRule } from './priceRuleStore.js';
export type { PriceRuleInput } from './priceRuleStore.js';
export type { PriceRulesInput } from './priceRules.js';
export type { PriceExplainInput } from './priceExplain.js';
export type { UpsertPriceListInput, SetPriceInput, UnsetPriceInput, ResolvePriceInput } from './priceLists.js';
export { itemPriceOn } from './lineFill.js';

// A10, the document lifecycle: the single P7 state machine (quote/order/invoice/credit_note).
export {
  createDocument,
  updateDocument,
  transitionDocument,
  convertDocument,
  getDocument,
  getDocumentNow,
  listDocuments,
  countDocuments,
  assertTransition,
  registerDocumentPoster,
  createMigratedDocument,
  refuseTakenNumbers,
  copyLine,
  convertLineSet,
  conversionTargets,
  duplicateDocument,
  planDuplicate,
  DUPLICATE_PRICES_KEY,
  isOrigin,
  DOCUMENT_TYPES,
  DOCUMENT_STATUSES,
  DOCUMENT_ORIGINS,
  DOCUMENT_LIST_CEILING,
} from './document.js';
export type {
  DocumentType,
  DocumentStatus,
  Origin,
  DocumentPoster,
  DocumentRow,
  CreateDocumentInput,
  UpdateDocumentPatch,
  DocumentLineInput,
  CreateMigratedDocumentInput,
  MigratedDocumentLineInput,
} from './document.js';

// C02, quotes / proposals: thin wrappers over A10's shared document machine (no new tables, no
// posting path). The engine module uses node:crypto for the OP4 accept token; it is Node-only and
// reached only by the API layer, never runtime-imported by the Studio (the browser-purity guard).
export {
  createQuote,
  updateQuote,
  sendQuote,
  acceptQuote,
  transitionDocumentVerb,
  declineQuote,
  sweepExpiredQuotes,
  reviseQuote,
  convertQuote,
  getQuote,
  listQuotes,
  countQuotes,
  quoteFigures,
  QUOTE_CONVERT_TARGETS,
} from './quotes.js';
export type {
  CreateQuoteInput,
  UpdateQuoteInput,
  SendQuoteInput,
  AcceptQuoteInput,
  DeclineQuoteInput,
  SweepExpiredInput,
  ReviseQuoteInput,
  ConvertQuoteInput,
  ListQuotesInput,
  QuoteLineInput,
  QuoteConvertTarget,
  QuoteFigures,
} from './quotes.js';

// A11, invoice: the invoice-scoped verbs + the QR-bill/PDF statutory core. Importing this module
// registers A11's `onIssue` poster into A10's seam (below), the ONE place invoicing gains a posting
// path (P3). Every surface that reaches A10's `transitionDocument(..., 'issued')` for an invoice now
// posts the balanced VAT entry through it.
import { invoicePoster } from './invoice.js';
import { registerDocumentPoster } from './document.js';

registerDocumentPoster('invoice', invoicePoster);

// A13, credit notes: importing this module registers A13's `onIssue` poster into A10's seam, the
// ONE place a Gutschrift gains a posting path (P3). `onCancel` reverses via A02 (§H-AUDIT).
import { creditNotePoster } from './creditNote.js';

registerDocumentPoster('credit_note', creditNotePoster);

// C02 US-C02.7: a quote posts nothing, and freezes its paper as it is sent.
import { quotePoster } from './quotes.js';

registerDocumentPoster('quote', quotePoster);

export {
  createCreditNote,
  issueCreditNote,
  buildCreditNotePosting,
  renderCreditNotePdf,
  creditNotePoster,
  apportionNet,
} from './creditNote.js';
export type { CreateCreditNoteInput } from './creditNote.js';

export {
  buildInvoicePosting,
  buildQrBill,
  renderInvoicePdf,
  issueInvoice,
  sendInvoice,
  invoiceEmailSubject,
  invoicePoster,
  QR_IBAN_CHF_ONLY_FROM,
  QR_CODE_DRAWN_LINE,
  buildQrBillFromLiveRows,
} from './invoice.js';

// Verkauf S1a (D232): the write-once artifacts of an issued invoice and the one chokepoint that serves them.
export { issuedArtifacts, renderIssuedPdf, parseFrozenAccount, documentSnapshotOf, isContactErased, issuedSnapshotView, quoteWasSent } from './issuedArtifacts.js';
export type { IssuedSnapshot, IssuedArtifacts } from './issuedArtifacts.js';

export {
  buildQrBillPayload,
  FrozenPaymentPartError,
  FROZEN_PAYMENT_PART_REASON,
  validateQrBill,
  QR_NOTIFICATION_TEXT,
  isQrNotification,
  buildQrrReference,
  isValidQrrReference,
  isAllZeroQrrReference,
  buildScorReference,
  isValidScorReference,
  mod10RecursiveCheckDigit,
  iso11649CheckDigits,
  buildSwicoS1,
  validateSwicoS1,
  SwicoS1InputError,
  swicoEscape,
  bpToPercentString,
  formatQrAmount,
  isQrCurrency,
  isQrPermittedCodePoint,
  firstDisallowedQrChar,
  QrPayloadCharsetError,
  SWISS_QR_IG_VERSION,
} from './qrbill.js';
export type { BuildQrBillInput, QrBill, QrStructuredAddress, QrReferenceType, SwicoS1Input, SwicoS1Issue, QrGuardContext } from './qrbill.js';

// A11, the SCANNABLE graphic. `qrbill.ts` says WHAT to encode; this says what the customer actually
// scans, in the two forms that reach one: PDF content-stream operators for the invoice artifact, and
// an SVG for the Studio's payment panel. Public because the payment part is not an internal detail:
// a caller assembling its own document (G05 layouts, A32 eBill, a third-party PDF pipeline) has to
// be able to draw the same symbol rather than reinvent it and drift from the guideline.
// STRUCTURAL conformance against the cited SIX guideline plus a proven decoder round trip is the
// whole claim; SIX certification is a process with SIX and is NOT asserted anywhere.
export {
  renderSwissQrCodeSvg,
  renderSwissQrCodePdfOps,
  buildSwissQrCodeGraphic,
  swissQrGraphicSizeMm,
  swissQrGraphicSizePt,
  SwissQrPayloadTooLongError,
  SWISS_QR_CODE_SIZE_MM,
  SWISS_QR_QUIET_ZONE_MM,
  SWISS_QR_CROSS_SIZE_MM,
  SWISS_QR_MIN_MODULE_SIZE_MM,
  SWISS_QR_MAX_PAYLOAD_CHARS,
  PT_PER_MM,
} from './swiss-qr-graphic.js';
export type {
  SwissQrCodeGraphic,
  SwissQrRenderOptions,
  SwissQrSvgOptions,
  SwissQrPdfOptions,
} from './swiss-qr-graphic.js';

// D03, sales orders & delivery notes: the order -> delivery -> invoice fulfilment bridge. Five
// operational tables, no posting path (invoicing delegates to A10 createDocument, P3), issue
// movements minted only through D01 stock.move (OP2).
export {
  createSalesOrder,
  salesOrderFromQuote,
  confirmSalesOrder,
  unconfirmSalesOrder,
  cancelSalesOrder,
  salesOrderInvoice,
  updateSalesOrder,
  closeSalesOrderRemainder,
  salesOrderHistory,
  duplicateSalesOrder,
  holdSalesOrder,
  releaseSalesOrder,
  listSalesOrders,
  countSalesOrders,
  getSalesOrder,
  listBackorders,
  SALES_ORDER_STATUSES,
} from './salesOrders.js';
export { setOrderDates } from './orderDates.js';
export { reserveLots } from './lotReservations.js';
export { proposeOrderDates } from './orderPromise.js';
export { salesOrderPickingList } from './pickingList.js';
export { callOffSalesAgreement, closeSalesAgreement, listSalesAgreements, saveSalesAgreement } from './salesAgreements.js';
export { itemSubstituteList, itemSubstituteSet } from './itemSubstitutes.js';
export { customerDaysLeftList, customerDaysLeftSet } from './customerDaysLeft.js';
export { createDeliveryNote, issueDeliveryNote, renderDeliveryNote, reverseDeliveryNote, notifyDeliveryNote, setDeliveryShipping } from './deliveryNotes.js';
export { deliveryLots } from './deliveryTracking.js';
export { salesOrderYearEndAccruals } from './yearEndAccrual.js';
export type { SoYearEndAccrualProposal, SoYearEndAccrualsOk } from './yearEndAccrual.js';
export { renderSalesOrder, sendSalesOrder } from './orderDocuments.js';
export { SO_STATUSES, DN_STATUSES } from './salesOrderEnums.js';

// A32, eBill issuing: package an issued invoice as an outward-facing eBill delivery payload (OP4,
// cloud-tier transmit), carrying A11's QR reference. Posts nothing (P3 by absence).
export {
  setEbillConfig,
  getEbillConfig,
  prepareEbill,
  transmitEbill,
  getEbillDeliveryStatus,
  mirrorEbillPartnerStatus,
  asEbillDeliveryStatus,
} from './ebill.js';
export type { EbillRenderDeps } from './ebill.js';
export {
  EBILL_DELIVERY_STATUS,
  EBILL_FORMAT,
  EBILL_BC_FUNCTION,
  EBILL_PARTNER_STATUS,
  BILLER_PID_PATTERN,
  EBILL_MAX_PAYLOAD_BYTES,
  EBILL_REQUIRED_PDFA_PROFILE,
  isEbillDeliveryStatus,
} from './ebillEnums.js';
export type { EbillDeliveryStatus, EbillFormat, EbillBcFunction, EbillPartnerStatus } from './ebillEnums.js';
export { EBILL_SCHEMA_SQL } from './ebillSchema.js';
// D00 S4a (US-D00.18): sets on quotes and invoices (no stock), the one VAT test and the one component writer.
export { setItemComponents, checkSetLine, weighComponents, judgeShares, readComponents, isSetItem, setInUse, predominanceThresholdOn, SET_PREDOMINANCE_THRESHOLDS, SET_COMPONENTS_MAX } from './itemComponents.js';
export type { ItemComponentsSetInput, ItemComponentsSetOk, SetBasis, SetBasisComponent, SetComponent, SetCheckOk } from './itemComponents.js';
