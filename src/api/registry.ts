/**
 * Phase E, the shared action registry: parity by construction.
 *
 * Every agent-facing verb is exposed exactly ONCE here, as an `ActionDef`. The MCP stdio server
 * (`mcp.ts`) and the REST twins (`rest.ts`) are two thin adapters over this SAME array: each looks up
 * an action by name and calls `action.run`, so the two faces cannot drift. Adding a verb is a single
 * append here; both surfaces pick it up for free.
 *
 * `run` is the one place a verb is invoked. It maps a camelCase input object straight through to the
 * engine verb, building the `WorkspaceContext` with the REAL A03 ledger ports (so a post stamps the
 * hash-chained audit log and honours period locks) for ctx-based verbs, or calling the deps-based
 * setup verbs (`create_workspace`, `bootstrap_workspace`) with `{ store, clock, ids, actor }` directly.
 */

import { advertisedRequired, keyIsOptional, refuseKeylessAgentCall } from './idempotency-contract.js';
import { installPreviewDigests } from './preview-digest.js';
import { ok, err, type OkFields, type Result } from '../core/result.js';
import { bookToday, inBookAct } from '../core/time/day.js';
import { icItems } from '../core/intercompany/outbox.js';
import { icDocumentGet, icDocumentSend } from '../core/sales/icMirror.js';
import { icDocumentReject, icDocumentTake } from '../core/purchase/icTake.js';
import { icVatMapList, icVatMapSet, seatGroupAnswer, seatGroupOffAnswer } from '../core/intercompany/vatMap.js';
import { bindPort as bindGroupPort } from '../core/group/port.js';
import { grantHonoured } from '../core/group/settings.js';
import type { SqliteStore } from '../core/store/sqlite-store.js';
import type { AdoptedBookUnavailable } from './db-path.js';
import { isBusyError } from '../core/store/sqlite-store.js';
import { SchemaNewerThanRuntimeError, SCHEMA_NEWER_THAN_RUNTIME, refusalFields } from '../core/store/generation.js';
import { BOOK_HELD, BookHeldError } from '../core/store/hold.js';
import { claimIdempotencyArgs, declareVerbFreeText, type ClaimSite, type FreeTextPolicy } from '../core/store/idempotencyArgs.js';
import { verbArgsIdentity, freeTextPolicy } from '../core/agent/argsIdentity.js';
import { ACCOUNT_REF, EXPECT_VERSION, lineFieldRefusal, withNestedFieldSetting, normalizeAccountRefs, schemaHasAccountRefs, translateCommonNames } from './input-boundary.js';
import { takesRate, withRateField } from './rate-field.js';
import { batchActions } from './batch-actions.js';
import type { Clock } from '../core/clock.js';
import type { IdGen } from '../core/ids.js';
import type {
  WorkspaceContext,
  EmailRelayPort,
  SignTransmitterPort,
  EbillTransmitterPort,
  EbicsTransportPort,
  EbicsKeystorePort,
  ManagedChannelPort,
  SettlementFeedPort,
  ShopChannelPort,
} from '../core/context.js';
import type { DiagnosticsPort } from '../core/ports.js';
import { makeContext } from '../core/context.js';
import type { DispatchOrigin } from '../core/origin.js';
import { bindOriginContext, gateOrigins, originOf } from './origin.js';
import { inWorkspaceScope } from '../core/egress/connections.js';
import { postEntryFromTemplate, prevalidatePostEntryFromTemplate } from '../core/banking/bankTemplates.js';
import { withAttach, type LocalFileGrant, type DraftAttachPrep } from '../core/files/index.js';
import { ReceiptGuardAbort, withReceiptOverride } from '../core/files/receiptGuard.js';
import { CALLER_SOURCES, MANUAL_DOOR, PostingRuleAbort } from '../core/ledger/postEntry.js';
import { StatusMoveRefused } from '../core/customization/process/statusDoor.js';
import { approvingActionIds } from '../core/agent/approving.js';
import { afterCommit } from '../core/agent/afterCommit.js';
import { chatBelegeActions, attachable } from './chat-belege-actions.js';
import { closeMonthGuarded, closeYearGuarded, lockPeriodGuarded, prevalidateCloseMonth, prevalidateCloseYear } from '../core/checklists/index.js';

import {
  ledgerPorts,
  postEntry,
  prevalidatePostEntry,
  reverseEntry,
  saveDraft,
  deleteDraft,
  getEntry,
  journalSummary,
  listJournal,
  reopenMonth,
  unlockPeriod,
  getAuditLog,
  listPeriodLocks,
  previewProjectLinks,
  runProjectLinks,
} from '../core/ledger/index.js';
import { prevalidateDeleteDraft } from '../core/ledger/draft.js';
import { prevalidateReverseEntry } from '../core/ledger/reverseEntry.js';
import {
  createWorkspace,
  bootstrapWorkspace,
  setFiscalConfig,
  setVatMethod,
  prevalidateCreditorProfile,
  prevalidateCompanyProfile,
  setCreditorProfile,
  getCompanyProfile,
  updateCompanyProfile,
} from '../core/setup/index.js';
import {
  createAccount,
  updateAccount,
  archiveAccount,
  unarchiveAccount,
  deleteAccount,
  listAccounts,
  createCostCenter,
  archiveCostCenter,
  unarchiveCostCenter,
  deleteCostCenter,
  listCostCenters,
  accountAxisRuleSet,
  axisMissingList,
} from '../core/accounts/index.js';
import {
  seedTaxCodes,
  configureVat,
  prevalidateConfigureVat,
  getVatConfig,
  listSaldoGenerations,
  setSaldoDeclarationBasis,
  upsertTaxCode,
  deactivateTaxCode,
  reactivateTaxCode,
  setAccountTaxDefault,
  computeLineTax,
  exportVatReturnEch0217,
  markVatPeriodFiled,
  prevalidateMarkVatPeriodFiled,
  settleReductionsLine,
  saldoEligibility,
  extendVatDueDate,
  vatPeriodChecks,
  VAT_PERIOD_LABEL_PATTERN,
  stateReversalMethod,
  statementAnswers,
  withAcrossInputs,
  VAT_REDUCTIONS_LINES,
  vatReturnFor,
} from '../core/vat/index.js';
import { markVatPaid, vatPeriodsWithPaid } from '../core/vat/markPaid.js';
import { listVatNoCode, stateVatNoCode } from '../core/vat/noCode.js';
import { prevalidateVatNoCode, NO_CODE_SCOPES } from '../core/vat/noCodeJudge.js';
import { fxActions } from './fx-actions.js';
import { accrualActions, vatSettlementActions } from './accrual-actions.js';
import { paymentActions } from './payment-actions.js';
import { debtorActions } from './debtor-actions.js';
import { receivableCaseActions } from './receivable-case-actions.js';
import { bankActions } from './bank-actions.js';
import { reportActions } from './report-actions.js';
import { openingActions } from './opening-actions.js';
import { supportActions } from './support-actions.js';
import { migrationMapActions } from './migration-map-actions.js';
import { migrationActions } from './migration-actions.js';
// G11 Eröffnungsprüfung
import { migrationCheckActions } from './migration-check-actions.js';
import { migrationOpenItemsActions } from './migration-open-items-actions.js';
// G12 Testmandant
import { migrationTestmandantActions } from './migration-testmandant-actions.js';
// G03 onboarding & demo workspace
import { onboardingActions } from './onboarding-actions.js';
// G13 GL archive
import { glArchiveActions } from './gl-archive-actions.js';
// G19 extraction companion (guides + export-completeness manifest)
import { migrationExtractionActions } from './migration-extraction-actions.js';
import { migrationProjectActions } from './migration-project-actions.js';
// G22 checklists (D127): the MWST-Periode checklist and its siblings.
import { checklistActions } from './checklist-actions.js';
import { closingActions } from './closing-actions.js';
import { withReadyReturnAct } from '../core/ledger/readyReturn.js';
import { vatReturnActions } from './vat-actions.js';
import { permissionActions } from './permission-actions.js';
import { customizationActions } from './customization-actions.js';
import { documentTemplateActions } from './document-template-actions.js';
import { dispatchActions } from './dispatch-actions.js';
import { automationActions } from './automation-actions.js';
import { contactActions } from './contact-actions.js';
import { taskActions } from './task-actions.js';
import { notificationActions } from './notification-actions.js';
import { pluginActions } from './plugin-actions.js';
import {
  registerMoneyPathTools,
  registerCoreToolNames,
  registerDispatcherTools,
} from '../core/plugins/index.js';
import { dealActions } from './deal-actions.js';
import { quoteActions } from './quote-actions.js';
import { documentEditActions } from './document-edit-actions.js';
import { lineSetActions } from './line-set-actions.js';
import { issuedDocumentActions } from './issued-document-actions.js';
import { currentPaperPdf } from '../core/sales/issuedDocumentEdit.js';
import { forecastActions } from './forecast-actions.js';
import { searchActions } from './search-actions.js';
import { fileActions } from './file-actions.js';
import { signActions } from './sign-actions.js';
import { portalActions } from './portal-actions.js';
import { vendorPortalActions } from './vendor-portal-actions.js';
import { itemActions } from './item-actions.js';
import { shopActions } from './shop-actions.js';
import { cashActions } from './cash-actions.js';
import { cashBookActions } from './cash-book-actions.js';
import { cashCountActions } from './cash-count-actions.js';
import { cashTakingsActions } from './cash-takings-actions.js';
import { posActions } from './pos-actions.js';
import { cashAdminActions } from './cash-admin-actions.js';
import { assetActions } from './asset-actions.js';
import { maintenanceActions } from './maintenance-actions.js';
import { assetReportsActions } from './asset-reports-actions.js';
import { assetImportActions } from './asset-import-actions.js';
import { assetAutomationActions } from './asset-automation-actions.js';
import { requisitionActions } from './requisition-actions.js';
import { inventoryActions } from './inventory-actions.js';
import { trackingActions } from './tracking-actions.js';
import { movementActions } from './movement-actions.js';
import { containerActions } from './container-actions.js';
import { stocktakeActions } from './stocktake-actions.js';
import { inventoryAdjustActions } from './inventory-adjust-actions.js';
// I02 goods receipt
import { receiptActions } from './receipt-actions.js';
import { valuationActions } from './valuation-actions.js';
import { valuationRunActions } from './valuation-run-actions.js';
import { landedCostActions } from './landed-cost-actions.js';
import { swissFormsActions } from './swiss-forms-actions.js';
import { threeWayMatchActions } from './three-way-match-actions.js';
import { supplierPerformanceActions } from './supplier-performance-actions.js';
import { procurementAnalyticsActions } from './procurement-analytics-actions.js';
// D236 Einkauf (supplier slice): supplier ranking, price list and PO import and export.
import { supplierPriceActions } from './supplier-price-actions.js';
import { orderAdviceActions } from './order-advice-actions.js';
// --- D236 Einkauf (A55 supplier returns)
import { supplierReturnActions } from './supplier-return-actions.js';
import { inventoryAgentActions } from './inventory-agent-actions.js';
import { projectActions } from './project-actions.js';
import { timeActions } from './time-actions.js';
import { billingActions } from './billing-actions.js';
import { retainerActions } from './retainer-actions.js';
import { costingActions } from './costing-actions.js';
import { dashboardActions } from './dashboard-actions.js';
import { attentionActions } from './attention-actions.js';
import { guidanceActions } from './guidance-actions.js';
import { deliveryActions } from './delivery-actions.js';
import { companiesActions } from './companies-actions.js';
import { groupActions } from './group-actions.js';
import { instanceActions } from './instance-actions.js';
import { syncActions } from './sync-actions.js';
import { moveActions } from './move-actions.js';
import { envActions } from './env-actions.js';
import { reportBuilderActions } from './report-builder-actions.js';
import { stockActions } from './stock-actions.js';
import { salesOrderActions } from './sales-order-actions.js';
import { purchaseOrderActions } from './purchase-order-actions.js';
import { poAmendmentActions } from './po-amendment-actions.js';
import { purchaseActions } from './purchase-actions.js';
import { captureActions } from './capture-actions.js';
import { payrollActions } from './payroll-actions.js';
import { payrollReportActions } from './payroll-report-actions.js';
import { payrollProfileActions } from './payroll-profile-actions.js';
import { payrollInhouseActions } from './payroll-inhouse-actions.js';
import { declareInputSchema } from '../core/agent/keptArgs.js';
import { markKnownVerbs, shadowPersonOnlyRefusal } from '../core/agent/trace.js';
import { payrollPayoutActions } from './payroll-payout-actions.js';
import { ebillActions } from './ebill-actions.js';
import { ebicsActions } from './ebics-actions.js';
import { hrActions } from './hr-actions.js';
import { mailActions } from './mail-actions.js';
import { voiceActions } from './voice-actions.js';
import { draftActions } from './draft-actions.js';
import { composeActions } from './compose-actions.js';
import { journalNumberingActions } from './journal-numbering-actions.js';
import { postingDoorActions } from './posting-door-actions.js';
import { documentSheetActions } from './document-sheet-actions.js';
import { numberRangesActions } from './number-ranges-actions.js';
import { approvalActions } from './approval-actions.js';
import { egressActions } from './egress-actions.js';
import { dunningActions } from './dunning-actions.js';
import { recurringActions } from './recurring-actions.js';
import { qrMatchActions } from './qr-match-actions.js';
import { camtActions } from './camt-actions.js';
import { settlementActions } from './settlement-actions.js';
import { settlementFormatActions } from './settlement-format-actions.js';
import { bankInboxActions } from './bank-inbox-actions.js';
import { belegActions } from './beleg-actions.js';
import { ruleLearningActions } from './rule-learning-actions.js';
import { autopilotActions } from './autopilot-actions.js';
import { pain001Actions } from './pain001-actions.js';
import { getPaymentBatch } from '../core/banking/pain001.js';
import { liquidityActions } from './liquidity-actions.js';
import { settingsActions } from './settings-actions.js';
import { releasesActions } from './releases-actions.js';
import { prefsActions } from './prefs-actions.js';
import { insightsActions } from './insights-actions.js';
import { turnoverActions } from './turnover-actions.js';
import { configActions } from './config-actions.js';
import { hausbuchActions } from './hausbuch-actions.js';
import { workspaceActions } from './workspace-actions.js';
import { reviewActions } from './review-actions.js';
import { agentActions } from './agent-actions.js';
import { agentOversightActions } from './agent-oversight-actions.js';
import { explainPermissionActions } from './explain-permission.js';
import { CONSEQUENCE_FOR_ACTION } from '../core/agent/index.js';
// Imported from the module, not the barrel: the registry's own boundary check, not a verb's engine.
import { dialCapabilitiesForVerb } from '../core/agent/dialMap.js';
import { REVERSIBILITY_LEVELS } from '../core/agent/consequences.js';
import { CONSEQUENCE_TAGS } from '../core/agent/consequenceTag.js';
import { wayBackProblems } from '../core/agent/wayBack.js';
import type { ActionKind, ConsequenceTag, Reversibility } from './actionKind.js';
import { dataActions } from './data-actions.js';
import type { CatalogAction } from '../core/data/index.js';
import { actionBlockRefusal, assertCapability, assertEveryActionIsGated, capabilityPort, isGovernedSeat, requiredCapabilitiesFor } from '../core/access/index.js';
import { CapabilityOutOfRangeError } from '../core/access/actionCapabilities.js';
export { CapabilityOutOfRangeError } from '../core/access/actionCapabilities.js';
import type { Capability } from '../core/access/capabilities.js';
import { maskPayrollOutcome } from '../core/payroll/fieldMap.js';
import { withOwnerWords } from '../core/agent/draftedActions.js';
import { DECISION_VERBS, OWNER_WORD_VERBS, carriesOwnerWord, decisionLiftFor, isGrantableAgentSeat, ownerCanGrantHint, ownerWordHint } from '../core/agent/decisionGrant.js';
import {
  dispatchAutomationEvent,
  eventsEmittedBy,
  registerVerbInputs,
  registerWriteActions,
} from '../core/automation/index.js';
import { clockMayAsk } from '../core/automation/index.js';
import type { ActionInvoker } from '../core/automation/index.js';
import { registerViewFilters } from '../core/customization/viewFilters.js';
import { collectStatusChanges, committedChanges, type StatusChange } from '../core/customization/process/statusFrame.js';
import { dispatchStatusChanges } from '../core/customization/process/statusEvents.js';
import { collectStockWrites, type LowStockCrossing } from '../core/stock/crossingFrame.js';
import { dispatchLowStock } from '../core/stock/lowStockEvents.js';
import { currentStatus } from '../core/customization/process/statusDoor.js';
import { FAMILY_DEFS, type StatusFamily } from '../core/customization/process/statusFamilies.js';
import { postedBankLedgerLegs } from '../core/banking/automationGuard.js';
import {
  createContactVerb,
  updateContact,
  archiveContact,
  unarchiveContact,
  getContact,
  listContacts,
  createItem,
  updateItem,
  archiveItem,
  unarchiveItem,
  getItem,
  listItems,
  createDocument,
  updateDocument,
  transitionDocumentVerb,
  convertDocument,
  duplicateDocument,
  DUPLICATE_PRICES_KEY,
  getDocumentNow,
  listDocuments,
  issueInvoice,
  sendInvoice,
  buildQrBill,
  renderInvoicePdf,
  issuedSnapshotView,
  quoteWasSent,
  createCreditNote,
  issueCreditNote,
  renderCreditNotePdf,
} from '../core/sales/index.js';
import { erasedContactInInput } from '../core/sales/erasedContacts.js';
import { issuePreview } from '../core/sales/issuePreview.js';
import { withItemAct } from '../core/sales/itemHistoryLedger.js';
import { keySpent } from '../core/sales/itemExpected.js';
import { documentWaitsForFields } from '../core/customization/ownValues.js';
import { ISSUE_DAY } from '../core/sales/document.js';
import { fieldAnswerForReader } from '../core/customization/fields.js';
import { CUSTOM_FIELDS, creatingWithOwnFields, ownFieldsRefusal } from './own-fields.js';
import { updateItemExpectedProblem } from '../core/sales/item.js';
import { updateContactProblem } from '../core/sales/contact.js';
import { listTaxCodesWithWords } from '../core/sales/vatRows.js';
import { getSetting } from '../core/settings/index.js';
import { ATTACH, CONTACT_EXPECTED, CONTACT_PATCH_EXTRA, CREDITOR_ADDRESS_NAMES, ENTRY_TEMPLATE, ITEM_EXPECTED, LINE_BLOCK_OVERRIDE, LINE_DISCOUNT, LINE_STAMPS, PAYMENT_TERMS_RULE } from './nested-schemas.js';
import { CUSTOMER_REASON, OVERRIDE_CUSTOMER } from './customer-standing-inputs.js';

/** V7 (US-A11.38): what one issue says about a draft line whose item moved to another revenue account. */
const DRAFT_ACCOUNT = { type: 'string', enum: ['keep', 'follow'], description: "Only after the refusal draft_account_changed, or to decide ahead: 'keep' books each such line on the account the draft was written with, 'follow' on the account of today. Audited. A person's answer: an agent leaves it out and asks (invoices.draft_account_agent_answer)." } as const;

/** What a single request is handed: the store and seams, plus the actor to stamp. Per-request. */
export interface ApiDeps {
  /** Set by the scheduler alone, for the one `create_backup` it makes: the day that backup is for (G04 item 18). No input reaches it. */
  backupDueOn?: string | undefined;
  store: SqliteStore;
  clock: Clock;
  ids: IdGen;
  actor: string;
  /**
   * G24 K6b (US-G24.46, rulings R33, R36, R40): where this dispatch began. Minted only at a counted place (the
   * transports per request or session, the scheduler per step, the G01 firing, the Vorschlag replay, the host's base
   * deps) and carried unchanged by `{ ...deps, actor }`. Required, so every typed construction in `src/` names it;
   * an untyped in-process caller (an embedder of the library, a test harness) that passes none is the embedder's
   * seat acting as `actor` (`originOf`), which is what it was before K6b.
   */
  origin: DispatchOrigin;
  /**
   * D166 point 8 (critic N1): set by `till up` while the ADOPTED book could not be opened and the
   * process runs on an in-memory stand-in. The transport dispatch (`runGoverned`, `agent-gate.ts`, the
   * one door both faces call) then refuses every verb but `delivery_status` with
   * `adopted_book_unavailable`, so nothing, an agent included, writes into a book that is not the
   * person's. Absent everywhere else.
   */
  adoptedBookUnavailable?: AdoptedBookUnavailable | undefined;
  /**
   * M01: the proxy-attested subject in served mode, absent locally. Set per request by the transport
   * (see `served-mode.ts`), threaded onto `WorkspaceContext` so `whoami` can name it. Never consulted
   * for authorization: the `actor` is what A24 gates on.
   */
  subject?: string | undefined;
  /** M01: how identity was established (`local_client` by default, `served_subject` in served mode). */
  identitySource?: import('../core/access/index.js').IdentitySource | undefined;
  /**
   * The outbound email transport, when the HOST wired one. Absent means there is no transport, and
   * `send_invoice` then degrades honestly rather than claiming a send: there is no transport in the
   * MIT core by design, and a configured `workspace.email_relay` mode alone can never mean "sent".
   *
   * This is the seam a host fills. `EmailRelayPort` lives on `WorkspaceContext` and `makeContext`
   * carries it through, but `ApiDeps` is what MCP, the REST twins and the Studio bridge all hand to
   * `action.run`, so without it here the port was unreachable from every shipped surface.
   */
  emailRelay?: EmailRelayPort | undefined;
  /** The E01 e-sign transmitter (OP4), when the host wired one. Absent in the MIT core. */
  signTransmitter?: SignTransmitterPort | undefined;
  /** A32's eBill connector (OP4), when the host wired one. Absent in the MIT core: transmit degrades to cloud_tier. */
  ebillTransmitter?: EbillTransmitterPort | undefined;
  /** A33's EBICS transport (OP4), when the host wired one. Absent means the channel's network steps degrade honestly. */
  ebicsTransport?: EbicsTransportPort | undefined;
  /** A33's key custody seam. Absent means the core's in-process `defaultEbicsKeystore`. */
  ebicsKeystore?: EbicsKeystorePort | undefined;
  /**
   * D142: the host's off-thread runner for `bank_sync`. `till up` wires one that runs the whole verb in a
   * `worker_threads` worker on its own SQLite connection (`bank-sync-offload.ts`), so the process keeps
   * answering while the bank wire waits. Absent (stdio MCP, the suites, `till serve`) the verb runs in
   * process, exactly as before. Only doors that can await use it (`runAsync`, `runGovernedAsync`).
   */
  bankSyncRunner?: ((deps: ApiDeps, input: ActionInput) => Promise<Result>) | undefined;
  /**
   * D143 critic F1: the same off-thread runner for the scheduler's daily activation check (an HPB-only
   * probe, `checkBankActivation`), so no tick blocks the process on the wire. Not a verb and not
   * reachable from any door: only `scheduler.ts` calls it, with `{workspaceId, connectionId, now}`, and it
   * answers `ok({report})`. Absent (the suites, an in-memory book) the probe runs in process.
   */
  bankActivationRunner?: ((deps: ApiDeps, input: ActionInput) => Promise<Result>) | undefined;
  /** A37's managed connectivity relay (OP4, owner-gated). Absent means the cloud tier is off: managed actions degrade to cloud_tier. */
  managedChannel?: ManagedChannelPort | undefined;
  /** D198: the settlement feed's fetch and token store (`SettlementFeedPort`), when the host wired one. */
  settlementFeed?: SettlementFeedPort | undefined;
  /** P00 S1: the shop channel's credential store and Admin API calls (`ShopChannelPort`), when the host wired one. */
  shopChannel?: ShopChannelPort | undefined;
  /**
   * G08's seam. Absent means nothing is recorded, which is the correct default for an embedder that
   * wired no host: the core notices a defect, it does not decide whether to write one down.
   */
  diagnostics?: DiagnosticsPort | undefined;
  /** G08: the `~/.till/` directory, injected so tests never touch the developer's home. */
  supportDir?: string | undefined;
  /**
   * O01 small notice: the npm registry reader `get_update_status` asks once a day when `releases.update_check` is
   * `on`. Absent means Node's fetch (`fetchReleaseFeed`); a suite injects a recorder so it never reaches the network.
   */
  releaseFeed?: import('../core/releases/updateCheck.js').ReleaseFeedPort | undefined;
  /**
   * US-A22.9: who `load_exchange_rates` and the daily load ask for the published rates, while `fx.rates_load` is on.
   * Absent means the BAZG over HTTPS (`publishedRateFeed`); a suite injects its own so it never reaches the network.
   */
  rateFeed?: import('../core/fx/rateFeedHost.js').RateFeedPort | undefined;
  /**
   * O01 §2d: where a face with no support folder of its own (an agent's stdio server) READS what the Studio's TILL last
   * heard from npm, so the agent sees a warning too. Read only: such a face asks nothing and writes nothing there.
   */
  updateCacheDir?: string | undefined;
  /**
   * O01 §2d (the pick of 26.12.2026): the installer of a repair, when the host wired one. Absent means a repair cannot
   * install by itself here: `get_update_status` says `install.state: unavailable` and the two repair verbs answer the same.
   */
  repairInstall?: import('../core/releases/repairInstall.js').RepairInstallPort | undefined;
  /**
   * O01 §2e: told about every verb a door dispatches (`runGoverned`), with its kind and whether the seat is governed
   * (an agent, a token, a plugin). `till up` wires it so the installer of a repair can tell a quiet moment. It only
   * listens: what it does can neither change nor refuse the call.
   */
  verbSeen?: ((seen: { name: string; kind: 'read' | 'write'; governed: boolean }) => void) | undefined;
  /**
   * What kind of install the host is (`npx`, `global` or `other`), when the host knows better than the place this
   * module was loaded from. Absent means that place (`runningInstallKind`). A suite sets it to stand for an npm install.
   */
  installKind?: import('../core/releases/updateCheck.js').InstallKind | undefined;
  /** G04: the backup-bundle directory, injected so tests never write into the developer's home. */
  backupDir?: string | undefined;
  /**
   * A35: the stable per-connection key of an MCP session, minted by the transport (one connection is
   * one session). Absent for connectionless callers (the REST twins): the recorder's idle-gap rule
   * applies. Never client-supplied: a client that could pick its session could hide a call.
   */
  agentTransportKey?: string | undefined;
  /** A35: the client name captured at `initialize`, rendered as the session's provenance line. */
  agentClientLabel?: string | undefined;
  /**
   * N02 (D183): the host's grant to read a receipt by PATH (`sourcePath` on `files_upload`,
   * `capture_document` and the four acts' `attach`) and to watch the Belegeingang folder. Only the two
   * LOCAL hosts set it: `till mcp` over stdio and `till up` outside served mode. Absent everywhere else
   * (`till serve`, served mode, an embedder, the suites), and its absence IS the refusal
   * `source_path_local_only`: fail closed, so a served TILL never reads the server's disk for a caller.
   */
  localFiles?: LocalFileGrant | undefined;
  /**
   * Clause 5 (re-cut 10.2): an explicit, named opt-in for an in-process embedder (a harness, a script that holds the
   * ledger itself). No face sets it: not `till up`, `till serve`, served mode, REST or MCP. It keeps today's answer
   * only where clause 5 has nothing to judge by (a book nobody has seated, an import with no root on this install).
   */
  embedder?: true | undefined;
  /**
   * M01 (critic M1 on the instance table): this call is an INTERNAL REPLAY, an automation firing (`invokerFor`) or a
   * scheduler write (`registryWrite`), running as a stored actor rather than as the caller in front of a face. Set
   * only by those two paths, never by a transport or request input. Such a call is never the file holder.
   */
  replay?: true | undefined;
}

/** A tool input, decoded from JSON. camelCase keys map straight through to the engine verb. */
export type ActionInput = Record<string, unknown>;

/** A minimal JSON Schema for a tool's input (field names + types; the workspace id where required). */
export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: boolean;
}

/**
 * One agent-facing verb, as both faces see it.
 *
 * WHY THIS IS GENERIC, AND WHY THE DEFAULTS MATTER MORE THAN THE PARAMETERS.
 *
 * `run` used to be typed `(deps, input) => Result`, the OPEN `Result`. `src/core/result.ts` made the
 * success payload declarable (`Result<PostEntryOk>`) and `postEntry` declared one, but this line then
 * threw it away: the dispatcher BOTH surfaces go through erased every declared payload on its way to
 * the wire, so nothing downstream of here could state what a tool answers with. That is the last
 * type-level link in this repo's longest-running defect family, "the Studio assumed a shape the
 * engine never sends".
 *
 * `N` and `T` both DEFAULT to what was written here before (`string`, `OkFields`), so a bare
 * `ActionDef` means exactly what it always meant: every one of the five action-group modules, both
 * adapters, `ACTIONS` itself and every suite compile unchanged. Declaring a payload stays a per-verb
 * decision, made one verb at a time, and an undeclared verb pays nothing.
 *
 * `N` carries the snake_case tool NAME as a literal, which is the half `app/src/lib/payloads.ts`
 * could not derive: the Studio had to hand-write `post_entry: PayloadOf<typeof postEntry>` because
 * nothing at the dispatcher tied that wire name to that payload. With the name on the type, the
 * binding is read off the definition instead of restated beside it.
 *
 * An INTERFACE is safe here, unlike `Ok` in `src/core/result.ts`, and the difference is worth
 * stating because it looks like the same trap. There, the payload type had to be a type ALIAS: an
 * interface is denied the implicit index signature, so `Ok<PostEntryOk>` would have stopped being
 * assignable to the open `Ok` the other verbs return. That constraint is on `T` (a type ALIAS is
 * still what a payload must be declared as), not on the container: nothing requires `ActionDef` to
 * satisfy `Record<string, unknown>`, and `ActionDef<'post_entry', PostEntryOk>` is assignable to
 * `ActionDef` through ordinary property and return-type covariance. `test/api/wire-payload-binding.test.mjs`
 * proves that assignability rather than assuming it.
 */
export interface ActionDef<N extends string = string, T extends OkFields = OkFields> {
  /** snake_case tool name, e.g. `post_entry`. Stable: this IS the §H-ENUM tool identity. */
  name: N;
  /**
   * `read` tools carry `readOnlyHint` on MCP; `write` tools do not. Always the plain split: a
   * registration's `write:<class>` lands here as `write` and its class on `reversibility`.
   */
  kind: 'read' | 'write';
  /**
   * D159: how far this write can be undone (`reversible`, `correctable`, `final`), declared on its
   * registration line as `write:<class>:<tag>` and split off by `ctxAction` / `depsAction`. Set on every
   * write (the load assert `assertEveryWriteIsClassified` refuses a write without it), absent on a read.
   * The MCP adapter derives `destructiveHint` and `_meta['tillbooks/reversibility']` from it.
   */
  reversibility?: Reversibility;
  /**
   * D160: what this write touches, the closed consequence tag (`books`, `statutory`, `outbound`, `access`,
   * `erase`, or one of the exemption reasons), declared as the third part of `write:<class>:<tag>`. Set on
   * every write, absent on a read. Named `consequenceTag` because `consequence` is already the A35 sentence
   * below, read by the catalog and the MCP description.
   */
  consequenceTag?: ConsequenceTag;
  /** One-line human description surfaced as the MCP tool description. */
  summary: string;
  /**
   * A35/G16: the consequence sentence beside `summary` on money-path writes: what the write
   * IRREVERSIBLY does, for a human deciding whether to run or approve it. One field, three
   * consumers (the palette's review step, the Vorschlag card, an MCP client's confirmation prose).
   * Populated from `CONSEQUENCE_FOR_ACTION` after `ACTIONS` is built; absent on everything else.
   */
  consequence?: string;
  /** The tool's input schema. */
  inputSchema: JsonSchema;
  /** The SINGLE invocation of the underlying verb. Both MCP and REST call exactly this. */
  run(deps: ApiDeps, input: ActionInput): Result<T>;
  /**
   * D142: the same verb for a door that can AWAIT (the MCP handler, the REST face, the scheduler). Set
   * only on a verb whose host may run it off the main thread (`bank_sync`); every other verb has none
   * and the awaiting doors fall back to `run`. It never changes what the verb answers, only where it runs.
   */
  runAsync?(deps: ApiDeps, input: ActionInput): Promise<Result<T>>;
  /**
   * D158: the verb's own validation, with nothing written. The transport seam (`agent-gate.ts`) runs
   * it for a dial-governed call BEFORE it drafts, so an input the verb would refuse is refused with the
   * verb's own Result, drafted or direct, on every face, instead of queuing a Vorschlag the approval
   * replay can only fail. Undefined means "the verb would accept it" (or would replay its key); set
   * only through `withPrevalidate`, on a verb whose validation can run without writing.
   */
  prevalidate?(deps: ApiDeps, input: ActionInput): Result | undefined;
  /**
   * A07 §15: what a drafted call must say although its caller left it out, so the Vorschlag shows and keeps a choice that
   * would otherwise be made at the approval. The transport seam calls `settle` before `prevalidate`: the input to draft, or
   * a refusal that drafts nothing. A call under a key a live Vorschlag already holds takes that Vorschlag's `fields`
   * instead, so a resend stays the same call. Reads only.
   */
  completeDraft?: { readonly fields: readonly string[]; settle(ctx: WorkspaceContext, input: ActionInput): { input: ActionInput } | Result };
  /**
   * A46 K1: the door of a verb judged by its own rule instead of A24 (the group verbs, against `group_grant`,
   * `src/api/group-actions.ts`): the refusal the call gives before it acts, or undefined when the call passes.
   * The verb's run asks this same function, and `explain_permission` asks it for its prediction, so the two can
   * never disagree about who may call. Reads only.
   */
  door?(deps: ApiDeps, input: ActionInput): Result | undefined;
  /**
   * N01 critic: this verb DISPATCHES other verbs by name (the batches, `call_tool`). A caller that checks
   * only the outer name (the plugin bridge) must refuse it (`registerDispatcherTools`).
   */
  dispatches?: true;
  /**
   * Lohn L2 (D282 point 10, Q00 "Shadow payroll"): this verb works in the payroll realm of the book's mode, the
   * workspace's shadow file under `handoff` (`src/core/payroll/inhouse/realm.ts`). Its dispatch holds no argument
   * claim and fires no G01 or delegated event in the book (the shadow keeps its own replays and audit); a governed
   * seat's write is refused `person_only` before the dial (`agent-gate.ts`); its call rows keep field names only
   * (`markShadowRealmVerb`); `call_tool` refuses it. Set only by `shadowRealm` in `./payroll-inhouse-actions.ts`.
   */
  realm?: 'shadow';
  /**
   * N02 (D183): what a drafted call stores BEFORE its Vorschlag is queued, and the payload the Vorschlag
   * then carries. The transport seam calls it after `prevalidate`, with the governed seat's context: it
   * may answer a refusal (nothing is queued), nothing (the draft queues exactly as before), or a
   * preparation whose `stage` runs inside the draft's transaction (storing a `sourcePath` receipt
   * pending and rewriting the payload to `{fileId}`) and whose `settle` binds what it stored to the
   * Vorschlag. Set only through `attachable` (`./chat-belege-actions.ts`).
   */
  prepareDraft?(deps: ApiDeps, ctx: WorkspaceContext, input: ActionInput): DraftAttachPrep | Result | undefined;
  /**
   * D213 (R13): what runs AROUND the verb's own call, inside `ctxAction`'s dispatch: after the tenant check,
   * the A24 gate, the archive check, the input boundary and the argument claim, before the G01 emits. Set only
   * by `installPreviewDigests` (`./preview-digest.ts`) on a write paired with a preview: it checks
   * `expectPreviewSha256` against the preview recomputed now, inside the act's own transaction, and refuses
   * `preview_stale` with nothing written. Here and not at the doors, so an approval's replay of a drafted call
   * (which runs `run` again with the stored arguments) is checked too. `proceed` is the verb's own call.
   */
  aroundCommit?(deps: ApiDeps, input: ActionInput, proceed: () => Result): Result;
}

/**
 * D213 (R13): the actions built by `ctxAction`, the only ones whose dispatch calls `aroundCommit`. The
 * preview-digest install refuses a pairing whose commit is not one of them, so a hook is never set where
 * nothing would run it (fail closed).
 */
const AROUND_COMMIT_DISPATCH = new WeakSet<ActionDef>();

/** Whether `a`'s dispatch runs `aroundCommit` (see above). */
export function dispatchRunsAroundCommit(a: ActionDef): boolean {
  return AROUND_COMMIT_DISPATCH.has(a);
}

/**
 * D158: attach a verb's pure pre-draft validation (`ActionDef.prevalidate`). The check receives the
 * same wired context the verb itself gets and runs inside the same throw guard, so an exception in it
 * is a structured Result like any other; an ok answer counts as "accepted".
 */
export function withPrevalidate<D extends ActionDef>(
  def: D,
  check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined,
): D {
  def.prevalidate = (deps, input) => {
    // N01 US-N01.5: the screen runs under the same argument claim as the verb, so a key already spent
    // on different arguments is refused here, before a Vorschlag is drafted, not at its approval.
    const outcome = guarded(
      def.name,
      () =>
        claimIdempotencyArgs(
          deps.store,
          claimSite(def.name, input, def.inputSchema),
          () => verbArgsIdentity(def.name, input),
          () => policyFor(deps, input),
          () => check(ctxOf(deps, input), input) ?? ok({}),
        ),
      deps,
    );
    return outcome.ok ? undefined : outcome;
  };
  return def;
}

/**
 * N01: THE GOVERNED DISPATCH, BOUND LATE. The batch verbs (`book_bank_lines`, `post_entries`,
 * `approve_drafted_actions`) and `call_tool` run each item through the SAME transport seam a single call
 * takes (`runGoverned`, `agent-gate.ts`), so the dial, the A24 gate, the trace and the input boundary hold
 * per item. The gate imports this module, so this module cannot import the gate; the gate binds itself here
 * when it loads (`bindGovernedDispatch`), which every transport (MCP, REST, the local router) does.
 *
 * FAIL-CLOSED WHEN UNBOUND: a caller that loaded the registry without the gate (an embedder, a suite
 * driving `action.run`) gets the verb's own `run` for a seat the dial does not govern, which is exactly what
 * `runGoverned` is for that seat, and `governed_dispatch_unavailable` for a governed seat, never an
 * ungoverned agent write.
 */
type GovernedDispatch = (deps: ApiDeps, action: ActionDef, input: ActionInput) => Result;
let governedDispatch: GovernedDispatch | undefined;

/** Called once by `agent-gate.ts` at load. */
export function bindGovernedDispatch(dispatch: GovernedDispatch): void {
  governedDispatch = dispatch;
}

/** Run `tool` with `input` through the governed dispatch under `deps`' seat (see above). */
function governedRun(deps: ApiDeps, tool: string, input: ActionInput): Result {
  const action = getAction(tool);
  if (action === undefined) return err('unknown_action', { action: tool });
  // D213 (R12): a nested call (`call_tool`, the batch verbs) meets the doors' key rule too.
  const keyRefusal = refuseKeylessAgentCall(deps, action, input);
  if (keyRefusal !== undefined) return keyRefusal;
  if (governedDispatch !== undefined) return governedDispatch(deps, action, input);
  if (isGovernedSeat(deps.store, deps.actor)) return err('governed_dispatch_unavailable', { action: tool });
  return action.run(deps, input);
}

/**
 * N01 US-N01.1: the input boundary's account resolution for a caller OTHER than the verb's own `run` (the
 * transport seam, before it screens and drafts a governed call), so a Vorschlag stores ids exactly as a
 * direct call would hand them to the verb. A call without a workspace, or to a verb that takes no account,
 * comes back untouched; `run` resolves again on the approval replay, which an id passes unchanged.
 */
export function normalizeActionInput(
  deps: ApiDeps,
  action: ActionDef,
  input: ActionInput,
): { ok: true; input: ActionInput } | { ok: false; error: Result } {
  if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0) return { ok: true, input };
  if (!schemaHasAccountRefs(action.inputSchema)) return { ok: true, input };
  const normalized = normalizeAccountRefs(ctxOf(deps, input), action.inputSchema, input);
  return normalized.ok ? normalized : { ok: false, error: normalized.error };
}

/**
 * N01 US-N01.5: where a ctx verb's argument identity is recorded and looked up (`ClaimSite`). The
 * workspace is the one `ctxAction` has already authenticated the actor in, EXCEPT on a call that
 * authenticates by `token` (the verb resolves its tenant from the token, so the `workspaceId` it names
 * proves nothing yet): that call is unclaimed (security review). A pre-workspace verb passes
 * `workspaceId: null` itself (`depsAction`).
 */
function claimSite(verb: string, input: ActionInput, schema: JsonSchema): ClaimSite {
  const tokenAuthenticated = 'token' in schema.properties && typeof input.token === 'string' && input.token.length > 0;
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.length > 0 && !tokenAuthenticated ? input.workspaceId : null;
  return { verb, workspaceId, input };
}

/**
 * A46 K1: where a GROUP verb's argument identity is recorded (`ClaimSite`). A group is no workspace and a group
 * verb names no authenticated one, so its claim is keyed on the calling SEAT, `deps.actor`, which the transport
 * sets and no argument names: the caller-scoped key the group's own memo holds (critic K1 LOW-4). No caller can
 * pre-claim another seat's key, and the check may run before the group door, because it compares only this
 * seat's own earlier arguments and says nothing about any group or company. The prefix keeps the scope apart
 * from every workspace id.
 */
export function seatClaimScope(actor: string): string {
  return `seat:${actor}`;
}

/** Run a group write under its argument claim, the one N01 path (`claimIdempotencyArgs`), keyed on the seat. */
function seatClaim(deps: ApiDeps, verb: string, input: ActionInput, run: () => Result): Result {
  return claimIdempotencyArgs(deps.store, { verb, workspaceId: seatClaimScope(deps.actor), input }, () => verbArgsIdentity(verb, input), () => 'exclude', run);
}

/** N01: the workspace's free-text policy (`idempotency.hash_free_text`); the default without a workspace. */
function policyFor(deps: ApiDeps, input: ActionInput): FreeTextPolicy {
  return typeof input.workspaceId === 'string' && input.workspaceId.length > 0 ? freeTextPolicy(ctxOf(deps, input)) : 'exclude';
}

/**
 * Build a wired `WorkspaceContext` for a ctx-based verb: real A03 period + audit ports, and, since
 * A24, the real capability port.
 *
 * THE CAPABILITY PORT USED TO BE MISSING HERE, and its absence was invisible by construction.
 * `makeContext` falls back to `allowAllCapabilities` (`core/ports.ts`), so the twelve
 * `ctx.capabilities.assert(...)` call sites that A02, A03 and A14 have carried since Wave 0 all
 * returned ok, on every call, in every build that ever shipped. Nothing was broken and nothing was
 * enforced: the call sites existed exactly so there would be no bypass to retrofit, and the
 * retrofit is this line.
 */
/**
 * N02 (D183): the same wired context a ctx verb gets, for the one engine call that is deliberately NOT a
 * verb (the drop page's redemption, `drop-face.ts`): real audit and period ports, the real capability port.
 */
export function wiredContext(deps: ApiDeps, workspaceId: string): WorkspaceContext {
  return ctxOf(deps, { workspaceId });
}

function ctxOf(deps: ApiDeps, input: ActionInput): WorkspaceContext {
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : '';
  return makeContext(deps.store, {
    workspaceId,
    actor: deps.actor,
    // G24 K6b: the dispatch's origin rides onto every engine context the verb builds.
    origin: originOf(deps),
    clock: deps.clock,
    ids: deps.ids,
    capabilities: capabilityPort(deps.store, workspaceId, deps.actor, deps.identitySource),
    // M01: carried through only when served mode set them, so a local ctx stays absent (not an explicit
    // undefined) under exactOptionalPropertyTypes.
    ...(deps.subject !== undefined ? { subject: deps.subject } : {}),
    ...(deps.identitySource !== undefined ? { identitySource: deps.identitySource } : {}),
    // Clause 5 (re-cut 2.1): the local-file grant, host-set by `till up` only for a local loopback bind.
    ...(deps.localFiles !== undefined ? { fileHolder: true } : {}),
    ...(deps.embedder === true ? { embedder: true } : {}),
    ...ledgerPorts({ store: deps.store, workspaceId, ids: deps.ids }),
    // Spread only when the host wired one: under `exactOptionalPropertyTypes` an explicit
    // `undefined` is not the same as absent, and "absent" is what the honest degradation reads.
    ...(deps.emailRelay !== undefined ? { emailRelay: deps.emailRelay } : {}),
    ...(deps.signTransmitter !== undefined ? { signTransmitter: deps.signTransmitter } : {}),
    ...(deps.ebillTransmitter !== undefined ? { ebillTransmitter: deps.ebillTransmitter } : {}),
    ...(deps.ebicsTransport !== undefined ? { ebicsTransport: deps.ebicsTransport } : {}),
    ...(deps.ebicsKeystore !== undefined ? { ebicsKeystore: deps.ebicsKeystore } : {}),
    ...(deps.managedChannel !== undefined ? { managedChannel: deps.managedChannel } : {}),
    ...(deps.settlementFeed !== undefined ? { settlementFeed: deps.settlementFeed } : {}),
    ...(deps.shopChannel !== undefined ? { shopChannel: deps.shopChannel } : {}),
  });
}

// A cast that documents intent: the JSON input object is handed to the verb as its typed input. The
// engine verbs read the fields they need and ignore the rest (workspaceId included), so passing the
// whole object through is safe and is what keeps the mapping a straight camelCase pass-through.
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/**
 * Convert any thrown exception into a structured Result. A verb should always RETURN its rejection
 * (P9, result.ts), but a type-invalid input the schema did not catch (a null id, an object where a
 * string was expected, a missing tenant) can still throw inside the engine or the SQLite driver. If
 * that escaped, it would be a 500 on REST and a JSON-RPC protocol error on MCP: the ONE way the two
 * faces could diverge. Catching it HERE, in the shared dispatch both adapters call, keeps every input
 * mapping to a Result and keeps the faces identical.
 *
 * `partial` (critic R2-4): every Result made here says whether THIS call had already written to the
 * book before it threw. A verb that commits in steps (the send recorded before and after its email,
 * the draft settled after the verb it approved) can fail at a later step, and the sentences these
 * codes carry ("the book was not changed", the Studio's "nothing was changed") are then false. The
 * connection's change count is read before the verb and again here, so the rule holds for every verb,
 * including one written next year, with no census to keep true.
 *
 * `checkAfter` (critic R3-2): the marker is read again AFTER the verb, for every call the registry
 * also checks BEFORE it (every workspace verb, reads included, and every pre-workspace write). The
 * check before holds no snapshot, so a read verb whose statements straddle a newer TILL's migration
 * read some rows at the old meaning and some at the new one, and answered ok. The connection's write
 * chokepoint keeps every WRITE out of a newer book, but a read has nothing to refuse it mid-verb. So
 * a book that is newer once the verb is done turns ANY answer (ok, a rejection, or an error the newer
 * schema caused) into `schema_newer_than_runtime`, with `partial` measured as above: a read reports
 * `partial: false`, and a write that had already committed says so.
 */
/**
 * K6-M1: the answer to a move the status door refused because the row moved (`status_changed`; K6R2-L1: never `edge_not_allowed`),
 * with `partial: false`: `moveStatus` throws only inside the writer's own write transaction, which the throw rolled
 * back, so nothing of the act was saved (the connection's change count still rises for the rolled-back statements,
 * which is why it is not consulted here).
 */
function statusRefusal(e: StatusMoveRefused): Result {
  const r = e.result;
  return r.ok ? r : ({ ...r, partial: false } as Result);
}

function guarded<T extends OkFields>(name: string, run: () => Result<T>, deps?: ApiDeps, checkAfter = false): Result<T> {
  const changesBefore = changeCountOf(deps);
  const refusalsBefore = refusalCountOf(deps);
  const partialSince = (): boolean => {
    const changesAfter = changeCountOf(deps);
    return changesBefore !== undefined && changesAfter !== undefined && changesAfter > changesBefore;
  };
  let outcome: Result<T>;
  try {
    outcome = run();
  } catch (e) {
    // A24 US-A24.84 (SR-B): a posting rule's refusal that reached a dispatcher or a read (the write dispatch's own
    // catch in `ctxAction` answers it for a write). It is the rule's Result, not a fault.
    if (e instanceof PostingRuleAbort) return e.result as Result<T>;
    // K6-M1 (R28, R35): the status door refused a move (another writer moved the row since it was judged). The
    // writer's transaction rolled back, so this is the `status_changed` refusal, never a fault. `statusRefusal`.
    // K6R2-L1: only the race (`status_changed`); a writer that walked an edge its table does not admit is a defect
    // and falls through to `unexpected_error`, so G08's diagnostics hear it.
    if (e instanceof StatusMoveRefused && e.outcome.why === 'status_changed') return statusRefusal(e) as Result<T>;
    const partial = partialSince();
    // The book moved on under this process: a newer TILL migrated it after this store opened it, and
    // the store refused the write before it ran (critic finding M3). That is a condition the caller
    // must act on (update TILL), not a fault, so it keeps its code and its version pair. An error of
    // another kind thrown on a book that has moved on (a statement meeting the newer schema) is the
    // same condition, and is named as such.
    // The upgrade hold (D263 unit 3, `core/store/hold.ts`): the store refused the write and rolled its
    // transaction back, so nothing of it landed, whatever `total_changes` says (it never goes down).
    // A condition to wait out, not a fault.
    if (e instanceof BookHeldError) {
      return err(BOOK_HELD, { action: name, retryable: true, partial: false });
    }
    const moved = e instanceof SchemaNewerThanRuntimeError ? e : checkAfter ? bookMovedOn(deps) : undefined;
    if (moved !== undefined) {
      return err(SCHEMA_NEWER_THAN_RUNTIME, { action: name, ...refusalFields(moved, partial) });
    }
    // Lock contention is NOT an unexpected error, and flattening it into one loses the only fact the
    // caller can act on. D12 put a second writer on the file (the Studio and an agent subprocess hold
    // the same SQLite database), so a write can legitimately lose a race after waiting out its busy
    // timeout. `store_busy` says "nothing is broken, try again in a moment"; `unexpected_error` says
    // "something is broken, stop". A Studio must be able to tell those apart before it decides
    // whether to retry a post.
    deps?.diagnostics?.record({
      kind: 'verb_error',
      at: new Date().toISOString(),
      code: isBusyError(e) ? 'store_busy' : 'unexpected_error',
      action: name,
      error: e,
    });
    const message = e instanceof Error ? e.message : String(e);
    if (isBusyError(e)) {
      return err('store_busy', { action: name, retryable: true, partial, message });
    }
    return err('unexpected_error', { action: name, partial, message });
  }
  if (checkAfter) {
    // Read BEFORE the check below, which raises (and counts) a refusal of its own.
    const refusalsAfter = refusalCountOf(deps);
    const moved = bookMovedOn(deps);
    if (moved !== undefined) {
      // SAVED WHOLE (`completed`) only when the verb answered ok AND no refusal was raised while it
      // ran (critic R4-2). The chokepoint refuses every write after the move, so such a verb wrote
      // nothing after it. A verb that swallowed a refusal (a tick answering ok with per-item
      // failures) did not finish its work, and says part of it was saved. Unknown counts (a store
      // stub) are never taken as proof.
      const refusedDuring = refusalsBefore === undefined || refusalsAfter === undefined || refusalsAfter > refusalsBefore;
      return err(SCHEMA_NEWER_THAN_RUNTIME, { action: name, ...refusalFields(moved, partialSince(), outcome.ok && !refusedDuring) });
    }
  }
  return outcome;
}

/** The verb store's refusal count (`SqliteStore.refusalCount`, critic R4-2), or undefined. Never throws. */
function refusalCountOf(deps?: ApiDeps): number | undefined {
  try {
    const store: unknown = deps?.store;
    if (typeof store !== 'object' || store === null) return undefined;
    const count = (store as { refusalCount?: unknown }).refusalCount;
    return typeof count === 'function' ? (count.call(store) as number) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The typed refusal when the verb store's book has moved on to a generation newer than this build,
 * else undefined. Never throws: a unit suite's store stub has no marker to read, and a failed read is
 * not evidence that the book moved on.
 */
function bookMovedOn(deps?: ApiDeps): SchemaNewerThanRuntimeError | undefined {
  try {
    const store: unknown = deps?.store;
    if (typeof store !== 'object' || store === null) return undefined;
    const check = (store as { assertGenerationKnown?: unknown }).assertGenerationKnown;
    if (typeof check === 'function') check.call(store);
    return undefined;
  } catch (e) {
    return e instanceof SchemaNewerThanRuntimeError ? e : undefined;
  }
}

/**
 * The verb store's change count (`SqliteStore.changeCount`), or undefined when there is none to read:
 * a unit suite's store stub, or a store whose connection is already gone. Never throws, because it is
 * read inside the catch above.
 */
function changeCountOf(deps?: ApiDeps): number | undefined {
  try {
    const store: unknown = deps?.store;
    if (typeof store !== 'object' || store === null) return undefined;
    const count = (store as { changeCount?: unknown }).changeCount;
    return typeof count === 'function' ? (count.call(store) as number) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Boundary type validation. The MCP specification puts "validate all tool inputs" on the SERVER, and
 * an `inputSchema` a client never has to honour is a suggestion, not a check: an MCP caller is free
 * to send `{ itemId: [] }` for a field the schema declares as a string.
 *
 * Without this, such a value travelled all the way into the SQLite driver, which threw
 * `Too few parameter values were provided`. The throw guard turned that into `unexpected_error` with
 * the driver's own message attached, which is wrong twice over: the input was invalid (the caller's
 * fault, a stable code they can act on), not an internal failure, and the response leaked an engine
 * internal to an untrusted client. The conformance gate found this on eight verbs.
 *
 * The check is deliberately narrow. `undefined` and `null` mean ABSENT and pass straight through, so
 * the verb's own required-field and domain rules keep owning that answer and no existing rejection
 * code changes. Only a value that is PRESENT and of the wrong declared primitive type is rejected,
 * with `invalid_input` naming the field. Living in the shared registry, it covers both faces and
 * every future verb for free.
 */
export function actionInputTypeMismatch(schema: JsonSchema, input: ActionInput): string | undefined {
  return typeMismatch(schema, input);
}

/**
 * D156 critic F1: the first schema-required field that is absent, null, or a blank string where the
 * schema declares a string; undefined when every required field is there. The transport seam refuses
 * a dial-governable call with such a gap (it can be neither drafted nor run past the dial), and the
 * registry face refuses the same call with the same answer, so every face agrees (conformance rule 7).
 *
 * D161: the empty string is missing whatever the declared shape, a union (`anyOf`) included:
 * `inventory_stocktake_approve_lines` takes `lineIds` as a list OR the string `all_review_required`,
 * and `lineIds: ''` was drafted as a Vorschlag the approval could only fail. An EMPTY LIST is left to
 * the verb on purpose: treating it as missing here would answer `invalid_input` before A24 for every
 * governed list verb (`post_entry` with `lines: []` from a viewer must stay `permission_denied`,
 * test/access/permission-boundary.test.mjs), and the verbs refuse an empty selection themselves.
 *
 * A field that says `minLength: 0` has a use for the empty string (a list setting with nothing in it): there it is a value.
 */
export function actionInputRequiredGap(schema: JsonSchema, input: ActionInput): string | undefined {
  for (const field of schema.required) {
    const value = input[field];
    if (value === undefined || value === null) return field;
    const spec = schema.properties[field] as { type?: unknown; minLength?: unknown } | undefined;
    if (value === '' && spec?.minLength !== 0) return field;
    const declared = spec?.type;
    if (declared === 'string' && typeof value !== 'string') return field;
  }
  return undefined;
}

function typeMismatch(schema: JsonSchema, input: ActionInput): string | undefined {
  for (const [field, spec] of Object.entries(schema.properties)) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    const declared = (spec as { type?: unknown }).type;
    const bad =
      (declared === 'string' && typeof value !== 'string') ||
      (declared === 'boolean' && typeof value !== 'boolean') ||
      (declared === 'integer' && !Number.isInteger(value)) ||
      (declared === 'array' && !Array.isArray(value)) ||
      (declared === 'object' && (typeof value !== 'object' || Array.isArray(value)));
    if (bad) return field;
    const group = groupMismatch(spec, value, field);
    if (group !== undefined) return group;
  }
  return undefined;
}

/**
 * Below the top level: the path of the first GROUP of declared fields (`patch.address`, `rows[1].address`) that came as
 * something else, one line of text say. A verb reading `address.street` off a text finds nothing, and one that sets a
 * group as a whole then stored nothing over what was there and answered ok. Absent and null stay the verb's, like above,
 * and so do lists, their items and objects the schema leaves open.
 */
function groupMismatch(spec: unknown, value: unknown, path: string): string | undefined {
  if (typeof value !== 'object' || value === null || typeof spec !== 'object' || spec === null) return undefined;
  const { items, properties } = spec as { items?: unknown; properties?: Record<string, unknown> };
  if (Array.isArray(value)) {
    for (let i = 0; items !== undefined && i < value.length; i += 1) {
      const found = groupMismatch(items, value[i], `${path}[${i}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [name, child] of Object.entries(properties ?? {})) {
    const held = Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
    if (held === undefined || held === null) continue;
    const at = `${path}.${name}`;
    const declared = child as { type?: unknown; properties?: unknown };
    if (declared.type === 'object' && declared.properties !== undefined && (typeof held !== 'object' || Array.isArray(held))) return at;
    const found = groupMismatch(child, held, at);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * A24's PRIMARY enforcement point, and the reason it is here rather than in sixty-two verbs.
 *
 * An agent has exactly two doors into this engine, MCP stdio (`mcp.ts`) and the REST twins
 * (`rest.ts`), and both resolve an `ActionDef` out of `ACTIONS` and call `action.run`. There is no
 * third. So a check placed in this shared dispatch cannot be routed around by choosing a different
 * face, and it covers every verb at once, including the fifty whose engine code has never contained
 * a capability check and every verb a later capability appends.
 *
 * It runs AFTER the tenant checks and BEFORE the verb, which is the only correct order: a denial on
 * a workspace that does not exist would leak whether it exists, and a denial after the verb would
 * be a denial after the write.
 *
 * The rule comes from `CAPABILITY_FOR_ACTION` (`core/access/actionCapabilities.ts`), where every
 * verb, read and write, declares a capability or an explicit `ungated(reason)`, and where a verb
 * that declares neither makes this module fail to load at all (see the check under `ACTIONS`).
 */

/**
 * The answer to a dynamic rule that asked outside its declared range (`MAY_NEED_FOR_DYNAMIC`): refused
 * `capability_out_of_range` before any gate or write, and reported as a defect through the G08 seam (the engine
 * notices; the host decides whether to write it down). Every door that resolves a rule's capabilities answers it.
 */
export function capabilityOutOfRangeAnswer(deps: ApiDeps, name: string, e: CapabilityOutOfRangeError): Result {
  deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: e.code, action: name, detail: { capability: e.capability } });
  return err('capability_out_of_range', { action: name, capability: e.capability });
}

function assertActionCapability(
  name: string,
  deps: ApiDeps,
  input: ActionInput,
  workspaceId: string,
): Result | undefined {
  // READS PASS THROUGH HERE TOO, as of D50. This function used to open with
  // `if (kind !== 'write') return undefined`, which left forty-nine read verbs ungated: a non-member
  // of a provisioned workspace could list the journal, read the audit trail and export the whole
  // ledger to CSV. There is no `kind` parameter any more, because the branch that used it was the
  // defect and a parameter nobody reads is an invitation to reinstate it.
  //
  // ALL OF, in declaration order, so the rejection names the FIRST capability the actor lacks and
  // two roles missing two different halves of the same rule are told two different things.
  const port = capabilityPort(deps.store, workspaceId, deps.actor, deps.identitySource);
  let required: readonly Capability[];
  try {
    required = requiredCapabilitiesFor(name, input);
  } catch (e) {
    // A dynamic rule asked outside its declared range (`MAY_NEED_FOR_DYNAMIC`): refused before the gate runs, and
    // reported as a defect through the G08 seam (the engine notices; the host decides whether to write it down).
    if (!(e instanceof CapabilityOutOfRangeError)) throw e;
    return capabilityOutOfRangeAnswer(deps, name, e);
  }
  for (const capability of required) {
    const allowed = port.assert(capability);
    if (allowed.ok) continue;
    // M01 US-M01.7: the scheduler's own step may ask for the due rules, and for nothing else (`timedRules.ts`).
    if (clockMayAsk(ctxOf(deps, input), name, capability)) continue;
    const delegated = delegatedDecision(name, deps, input, capability);
    if (delegated === 'granted') continue;
    if (delegated !== 'not_granted') return allowed;
    // D209: a call carrying the owner's word is told where the owner's-word setting is switched on.
    // Only an agent seat is told about the owner's word (critic LOW-5): a plugin call never rides it.
    const ownerWord = OWNER_WORD_VERBS.has(name) && carriesOwnerWord(input as { ownerWord?: unknown }) && isGrantableAgentSeat(ctxOf(deps, input), deps.actor);
    return { ...allowed, ownerCanGrant: ownerWord ? ownerWordHint() : ownerCanGrantHint(name) };
  }
  // D281 decision 2, layer 2 (Verwaltung V5): the gate said yes; with `access.action_rights` on, the caller's role
  // may still block this one action. A further NO, never a yes: off (today) it reads one setting and returns.
  return actionBlockRefusal(ctxOf(deps, input), deps.actor, name) ?? undefined;
}

/**
 * D196: the owner's grant for agent decisions (`core/agent/decisionGrant.ts`), at the one boundary. Only for
 * a decision verb (`DECISION_VERBS`), only for `manage_agent_dial`, only for a governed seat. With a live
 * grant covering the verb, the ONE resolver runs again with step 0 lifted (`governorDelegated`), so the
 * seat's role still decides; without one the refusal stays and names where the owner grants it.
 * D209: the owner's word is the second way in, for the approval verbs only: a call that carries `ownerWord`
 * while the owner's setting `agent.approve_on_owner_word` is live passes here the same way, and the engine
 * re-reads the setting inside the transaction that records the decision.
 */
function delegatedDecision(
  name: string,
  deps: ApiDeps,
  input: ActionInput,
  capability: string,
): 'granted' | 'not_granted' | 'not_applicable' {
  if (capability !== 'manage_agent_dial' || DECISION_VERBS[name] === undefined) return 'not_applicable';
  if (!isGovernedSeat(deps.store, deps.actor)) return 'not_applicable';
  const ctx = ctxOf(deps, input);
  const grant = decisionLiftFor(ctx, name, input as { ownerWord?: unknown });
  if (grant === null) return 'not_granted';
  return assertCapability(deps.store, String(input.workspaceId), deps.actor, capability, deps.identitySource, true).ok
    ? 'granted'
    : 'not_applicable';
}

/**
 * D159/D160: split a registration kind into the `ActionDef` fields. `read` passes through with no class;
 * `write:<class>:<tag>` becomes `kind: 'write'` plus `reversibility` and `consequenceTag`. Anything else
 * THROWS, naming the verb, at module load: a bare `write`, a class with no tag, an unknown class or tag.
 * The type already refuses each of those literals; this is the belt for a cast or a plain-JS caller.
 */
export function splitActionKind(
  name: string,
  declared: ActionKind,
): { kind: 'read' } | { kind: 'write'; reversibility: Reversibility; consequenceTag: ConsequenceTag } {
  const raw: unknown = declared;
  if (raw === 'read') return { kind: 'read' };
  if (typeof raw === 'string') {
    const parts = raw.split(':');
    if (parts.length === 3 && parts[0] === 'write') {
      const level = REVERSIBILITY_LEVELS.find((l) => l === parts[1]);
      const tag = CONSEQUENCE_TAGS.find((t) => t === parts[2]);
      if (level !== undefined && tag !== undefined) return { kind: 'write', reversibility: level, consequenceTag: tag };
    }
  }
  throw new Error(
    `Action '${name}' is registered with the malformed kind ${JSON.stringify(raw)}: expected 'read' or 'write:<class>:<tag>', ` +
      `the class one of ${REVERSIBILITY_LEVELS.join(', ')} and the tag one of ${CONSEQUENCE_TAGS.join(', ')} (D159/D160).`,
  );
}

/** The `ActionDef` fields a registration kind yields: a read carries neither a class nor a tag key. */
function kindFields(name: string, declared: ActionKind): Pick<ActionDef, 'kind' | 'reversibility' | 'consequenceTag'> {
  return splitActionKind(name, declared);
}

/**
 * A ctx-based action: validates the tenant, checks the capability, then builds the context and calls
 * the verb, all inside the throw guard. A missing/blank `workspaceId` is `invalid_input`; a
 * well-formed but nonexistent one is `workspace_not_found` (never a silent `ok` on a typo'd tenant,
 * and never the `''`-tenant FK crash).
 */
function ctxAction<N extends string, T extends OkFields = OkFields>(
  name: N,
  declaredKind: ActionKind,
  summary: string,
  inputSchema: JsonSchema,
  // The THIRD parameter exists for G01 and is ignored by every other call site. A verb that FIRES
  // another verb needs an `ActionInvoker`, and an invoker can only be built from `deps`. Widening
  // this callback by one optional argument was the smallest way to give two verbs what they need
  // without putting an api concern on `WorkspaceContext`, where seventy-six unrelated verbs would
  // then carry it. TypeScript lets a narrower function satisfy a wider signature, so nothing else
  // in this file, or in any of the six action-group modules, changed.
  verb: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result<T>,
): ActionDef<N, T> {
  // E07: the verb runs as the work of its workspace, so a request it starts on a connection a person
  // set up (settlement source, Shopify store, bank) is noted for that workspace and no other
  // (`core/egress/connections.ts`). Here, at the one door, it covers every verb and every nesting.
  const fields = kindFields(name, declaredKind);
  const kind = fields.kind;
  // D00 US-D00.25: a write is one act of the item history (who, through what, one change set), whichever writer it reaches.
  const namesRate = takesRate(inputSchema); // US-A11.25: whether a missing rate may be answered with `fxRate`
  const call = (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps): Result<T> => {
    const inScope = (): Result<T> => inWorkspaceScope(ctx.workspaceId, () => verb(ctx, input, deps));
    // A03 §3b: a write that booked into a VAT return that is ready says so on its answer, whichever verb posted.
    const answer = kind === 'write' ? withReadyReturnAct(ctx, () => withItemAct(ctx, name, inScope, { reason: input.reason })) : inScope();
    return namesRate ? withRateField(answer) : answer;
  };
  // N01 US-N01.1: whether this verb's schema marks an account reference at all, decided once.
  const takesAccounts = schemaHasAccountRefs(inputSchema);
  const def: ActionDef<N, T> = {
    name,
    ...fields,
    summary,
    inputSchema,
    run: (given, rawInput) => inBookAct(given.clock, (clock) => { const deps: ApiDeps = { ...given, clock }; // one act, one book day
      return guarded(name, () => {
        let input = rawInput;
        const mismatch = typeMismatch(inputSchema, input);
        if (mismatch !== undefined) return err('invalid_input', { field: mismatch });
        // One name per thing (`src/api/input-boundary.ts`): the transport door translated this input already; an
        // internal invoke (a rule's template, an embedder) meets the same translation here, before the claim.
        const common = translateCommonNames(inputSchema, input);
        if (!common.ok) return common.error;
        input = common.input;
        const workspaceId = input.workspaceId;
        if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
          return err('invalid_input', { field: 'workspaceId' });
        }
        const exists = deps.store.db
          .prepare('SELECT archived FROM workspace WHERE id = ?')
          .get(workspaceId) as { archived: number } | undefined;
        if (exists === undefined) return err('workspace_not_found', { workspaceId });
        // M3: a book a newer TILL migrated under this process is refused before the verb runs, reads
        // included (their numbers may mean something else now). Every write the verb then issues is
        // checked again under the write lock by the connection's chokepoint (`GuardedDatabase` in
        // `core/store/sqlite-store.ts`), and `guarded` reads the marker once more after the verb, so
        // a read that straddles a newer TILL's migration is refused as well (critic R3-2).
        deps.store.assertGenerationKnown();
        // D156 critic F1: a write the agent dial can govern refuses a schema-required gap HERE, on
        // every face and for every actor, before A24, exactly where the transport seam refuses it for a
        // governed seat. Its schema says the field is required; the verb behind it no longer gets to
        // treat it as optional (an unkeyed `contacts_anonymise` erased with no Vorschlag).
        const shadowWriteOfSeat = kind === 'write' && def.realm === 'shadow' && isGovernedSeat(deps.store, deps.actor);
        if (shadowWriteOfSeat || (kind === 'write' && dialCapabilitiesForVerb(name).length > 0)) {
          const gap = actionInputRequiredGap(inputSchema, input);
          if (gap !== undefined) return err('invalid_input', { field: gap }) as Result<T>;
        }
        // The `as Result<T>` is the same widening every rejection path here performs: an `Err` is a
        // `Result<T>` for every T, and this branch only ever returns one.
        const denied = assertActionCapability(name, deps, input, workspaceId);
        if (denied !== undefined) return denied as Result<T>;
        // Lohn L2 (Q00 "Shadow payroll" point 1): a governed seat never writes into the shadow payroll, on any face.
        // The right is asked first, as for every gated write, so a seat without it hears which one it lacks; the
        // transport seam (`planGoverned`) and `explain_permission` answer in the same order.
        if (shadowWriteOfSeat) return shadowPersonOnlyRefusal(name) as Result<T>;
        // A23: an ARCHIVED workspace is read-only (a retired mandate's books stay intact and
        // exportable, OR 958f, but nothing may move in them). Enforced HERE, at the one boundary
        // every write funnels through (humans, agents, and G01 firings alike), so a verb registered
        // next year is read-only-in-archive with no edit anywhere. `archive_workspace` itself is the
        // one exception, because unarchiving IS a write into an archived workspace. AFTER the A24
        // gate, so a non-member is told `permission_denied` and never learns a book's archive state.
        if (kind === 'write' && name !== 'archive_workspace' && exists.archived === 1) {
          return err('workspace_archived', { workspaceId });
        }
        // N01 US-N01.1: an account NUMBER becomes its id here, after the A24 gate (a non-member never
        // learns which numbers a chart holds) and before the argument claim (a number and its id are the
        // same arguments), so every guard behind this line still sees ids. `src/api/input-boundary.ts`.
        if (takesAccounts) {
          const normalized = normalizeAccountRefs(ctxOf(deps, input), inputSchema, input);
          if (!normalized.ok) return normalized.error;
          input = normalized.input;
        }
        if (kind !== 'write') return call(ctxOf(deps, input), input, deps);
        // N01 US-N01.5 (§H-IDEMPOTENT, one key, one meaning): a write runs under its argument claim, so
        // its key replays only the arguments it was first called with and refuses others
        // (`idempotency_key_conflict`, nothing written). Here, at the one door, it covers every verb.
        // The G01 emits run INSIDE the same dispatch, so a firing is a nested dispatch (it stamps, it
        // never refuses), exactly like an A12 tick or an approval replay.
        // N01 critic: a DISPATCHER (`dispatches`) holds no argument claim of its own: every item it runs
        // is a single call that claims its own key, and an outer hash over raw items (unresolved account
        // numbers, an item's agentReason) would be a second, weaker meaning of the same acts.
        // R1 (N02, `receiptGuard.ts`): the call's own confirmation of a second booking of a receipt
        // (`bookAgain` + `overrideReason`) is in force for every door this verb reaches, and only for it.
        // While an approval replays a Vorschlag, the approval's own confirmation is the one in force, never
        // the payload's. A refusal thrown from a write with no Result channel answers as itself, after the
        // act's transaction (and its argument claim) rolled back.
        if (def.dispatches === true) return call(ctxOf(deps, input), input, deps);
        // C00 US-C00.6: no write names an erased contact, except the few its register allows. A batch is asked per item.
        const erased = erasedContactInInput(ctxOf(deps, input), name, input);
        if (erased !== null) return erased as Result<T>;
        // Lohn L2 (D282 point 10): a shadow-realm write keeps its idempotency, its replays and its audit in the
        // workspace's shadow file (`realm.ts`), so the book gets no argument claim and no G01 or delegated event of
        // it; the payroll field map still applies to the answer.
        if (def.realm === 'shadow') {
          const outcome = call(ctxOf(deps, input), input, deps);
          return maskPayrollOutcome(name, outcome, (capability) => capabilityPort(deps.store, workspaceId, deps.actor, deps.identitySource).assert(capability as Capability).ok);
        }
        try {
          const claimed = input;
          return claimIdempotencyArgs(deps.store, claimSite(name, input, inputSchema), () => verbArgsIdentity(name, input), () => policyFor(deps, input), () => {
            const proceed = (): Result<T> =>
              approvingActionIds().length > 0
                ? call(ctxOf(deps, claimed), claimed, deps)
                : withReceiptOverride({ bookAgain: claimed.bookAgain, overrideReason: claimed.overrideReason, approvingActionId: null }, () =>
                    call(ctxOf(deps, claimed), claimed, deps),
                  );
            // D213 (R13): a write paired with a preview checks `expectPreviewSha256` around its own call.
            // K6 (G24 US-G24.27): the status door notes every legal-status move the verb wrote in this frame; they
            // are handed to G01 as `document.status_changed` beside the verb's own events, after it returned ok.
            // D01 §12: the one stock writer notes what the act moved, in a frame of its own.
            const stock = collectStockWrites(() =>
              collectStatusChanges(() =>
                def.aroundCommit === undefined ? proceed() : (def.aroundCommit(deps, claimed, proceed) as Result<T>),
              ),
            );
            const collected = stock.value;
            const outcome = collected.value;
            // D309: inside an approval that runs in one transaction this waits for that transaction's COMMIT.
            if (outcome.ok) {
              const done = outcome;
              const act = input;
              // Read here, not after the commit: the total this act left, before a rule or a later act moves it again.
              const crossings = stock.crossings(ctxOf(deps, act));
              afterCommit(() => {
                emitAutomationEvents(deps, name, act, done);
                emitDelegatedEvents(deps, name, act, done);
                emitStatusChanges(deps, name, act, done, collected.changes);
                emitLowStock(deps, name, act, done, crossings);
              });
            }
            // D296 (A24 US-A24.9, F6): the memo is keyed by book, verb and key, not by caller, so the payroll field
            // map is re-applied here for the CALLING caller, on fresh answers and replays alike (the stored answer
            // stays whole): a replay never returns a field this caller's own call would withhold.
            return maskPayrollOutcome(name, outcome, (capability) => capabilityPort(deps.store, workspaceId, deps.actor, deps.identitySource).assert(capability as Capability).ok);
          });
        } catch (e) {
          if (e instanceof ReceiptGuardAbort) return e.result as Result<T>;
          // A24 US-A24.84 (SR-B): a posting rule's refusal, thrown so that every memo and savepoint it crossed
          // (the composite's, the inner posting's, this act's argument claim) rolled back. Turned into the
          // Result here, and nowhere in the engine.
          if (e instanceof PostingRuleAbort) return e.result as Result<T>;
          // K6-M1 (R28, R35): the status door's refusal, thrown so the writer's transaction (and this act's argument
          // claim) rolled back. Answered here, at the one write door, for every writer that reaches `moveStatus`.
          // K6R2-L1: `edge_not_allowed` is a broken writer, not a race: rethrown, so it stays `unexpected_error`.
          if (e instanceof StatusMoveRefused && e.outcome.why === 'status_changed') return statusRefusal(e) as Result<T>;
          throw e;
        }
      }, deps, true); }),
  };
  AROUND_COMMIT_DISPATCH.add(def);
  return def;
}

/**
 * G01's BUILD-ONCE hook: one place, after any write verb has committed, covering every verb at once.
 *
 * WHY HERE AND NOT IN THE EMITTING VERBS. G01's spec had all 44 emitting verbs call the dispatcher
 * themselves. That is 44 edits across nine capability modules, 44 chances to forget one, and no
 * mechanism at all for noticing the 45th when it lands next week. It is the same argument
 * `actionCapabilities.ts` makes about A24's gate, and it buys the same three things.
 *
 * IT ALSO RUNS AFTER THE COMMIT RATHER THAN INSIDE IT, which the in-verb design could not do. A rule
 * firing inside `issueInvoice`'s transaction can roll back the invoice that triggered it, and an
 * automation must never be able to unwind the business event it is reacting to.
 *
 * A FAILURE HERE NEVER CHANGES THE VERB'S RESULT. The throw is recorded through G08's diagnostics
 * port and swallowed: an automation defect must not be able to turn a good post into a failed one.
 * Nothing is logged when no rule matches, which is the overwhelmingly common case.
 */
/**
 * A40 (critic M7): a verb that creates another capability's objects through that capability's own
 * engine function (not through its verb) publishes that capability's events for each object, so a rule
 * on `payment_batch.created` sees a run drafted from a payment proposal exactly as it sees one made on
 * the Zahlungslauf tab. The event is A18's own row (`emittedBy: 'create_payment_batch'`, resolved from
 * `result.batchId`), so no event is invented and nothing in G01 changes; the dispatch's UNIQUE occurrence
 * key makes an idempotent replay of the drafting call publish nothing twice.
 *
 * THE PAYLOAD IS A18's OWN SHAPE (critic R2-L1): the input `create_payment_batch` was called with
 * (`workspaceId`, `bankAccountId`, `itemIds`, `executionDate`, `idempotencyKey`, each batch entry of the
 * draft carries them) and A18's own result `{ batchId, batch }`, the batch echo read back through A18's
 * `getPaymentBatch` in the same synchronous call, so a rule on `input.executionDate` or on
 * `result.batch.*` fires for a drafted run exactly as for one made on the Zahlungslauf tab. One deliberate
 * difference: under `creditor_payments.date_per_bill = on` the draft calls A18 with `items` (each named with
 * the run's own date, so no bill moves to its due date), and the event still carries the equivalent `itemIds`,
 * so a rule on `input.itemIds` keeps firing for a drafted run; every item date equals `input.executionDate`,
 * and `result.batch.items[]` carries the dates as stored. A run that takes a Skonto calls A18 with `items` too: the
 * event carries its `itemIds`, and `result.batch.items[]` the reduced amounts and the Skonto.
 */
const DELEGATED_EMISSIONS: Readonly<
  Record<
    string,
    (deps: ApiDeps, input: ActionInput, outcome: OkFields) => readonly { name: string; input: ActionInput; outcome: OkFields }[]
  >
> = {
  liquidity_plan_draft_batches: (deps, input, outcome) => {
    const ctx = ctxOf(deps, input);
    const out: { name: string; input: ActionInput; outcome: OkFields }[] = [];
    const batches = Array.isArray(outcome.batches) ? (outcome.batches as Record<string, unknown>[]) : [];
    for (const b of batches) {
      if (typeof b.batchId !== 'string') continue;
      const read = getPaymentBatch(ctx, { batchId: b.batchId });
      if (!read.ok) continue;
      out.push({
        name: 'create_payment_batch',
        input: {
          workspaceId: input.workspaceId,
          bankAccountId: input.bankAccountId,
          itemIds: b.itemIds,
          executionDate: b.executionDate,
          idempotencyKey: b.batchIdempotencyKey,
        },
        outcome: { ok: true, batchId: b.batchId, batch: read.batch },
      });
    }
    return out;
  },
  // D241 an-api-events: a bill line taken over as an asset IS the asset's acquisition (it runs asset_acquire in
  // the engine, adopting the bill's entry), so it emits `asset.acquired` with the asset, its transaction and the
  // bill's entry, keyed on the new asset and the caller's key like a direct asset_acquire.
  asset_capitalise_from_bill: (_deps, input, outcome) => {
    const asset = outcome.asset as { id?: unknown } | undefined;
    if (typeof asset?.id !== 'string') return [];
    return [
      {
        name: 'asset_acquire',
        input: { workspaceId: input.workspaceId, assetId: asset.id, idempotencyKey: input.idempotencyKey },
        outcome: { ...outcome, journalEntry: { id: outcome.entryId } },
      },
    ];
  },
};

function emitDelegatedEvents(deps: ApiDeps, name: string, input: ActionInput, outcome: OkFields): void {
  const delegate = DELEGATED_EMISSIONS[name];
  if (delegate === undefined) return;
  let events: readonly { name: string; input: ActionInput; outcome: OkFields }[];
  try {
    events = delegate(deps, input, outcome);
  } catch (e) {
    // Like every automation defect, a failure to build the payload never changes the verb's result.
    deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'automation_dispatch_failed', action: name, error: e });
    return;
  }
  for (const e of events) emitAutomationEvents(deps, e.name, e.input, e.outcome);
}

function emitAutomationEvents(
  deps: ApiDeps,
  name: string,
  input: ActionInput,
  outcome: OkFields,
): void {
  if (eventsEmittedBy(name).length === 0) return;
  try {
    dispatchAutomationEvent(ctxOf(deps, input), automationInvokerFor(deps), name, input, outcome);
  } catch (e) {
    deps.diagnostics?.record({
      kind: 'verb_error',
      at: new Date().toISOString(),
      code: 'automation_dispatch_failed',
      action: name,
      error: e,
    });
  }
}

/**
 * K6 (G24 US-G24.27): hand the legal-status moves one successful write verb made to every rule on
 * `document.status_changed`. Only the moves that still hold after the verb are handed on (a move a rolled-back
 * savepoint undid is dropped). Like every emit here, a failure is recorded and never changes the verb's result.
 */
function emitStatusChanges(deps: ApiDeps, name: string, input: ActionInput, outcome: OkFields, changes: readonly StatusChange[]): void {
  if (changes.length === 0) return;
  try {
    const ctx = ctxOf(deps, input);
    const held = committedChanges(changes, (family, id) => currentStatus(ctx, family as StatusFamily, id));
    dispatchStatusChanges(ctx, automationInvokerFor(deps), input, outcome, held, (family) => FAMILY_DEFS[family as StatusFamily].entityKind ?? undefined, name);
  } catch (e) {
    deps.diagnostics?.record({
      kind: 'verb_error',
      at: new Date().toISOString(),
      code: 'automation_dispatch_failed',
      action: name,
      error: e,
    });
  }
}

/**
 * D01 §12: hand the items one successful write verb took to or below their reorder point to every rule on
 * `stock.low_stock_reached`. Like every emit here, a failure is recorded and never changes the verb's result.
 */
function emitLowStock(deps: ApiDeps, name: string, input: ActionInput, outcome: OkFields, crossings: readonly LowStockCrossing[]): void {
  if (crossings.length === 0) return;
  try {
    dispatchLowStock(ctxOf(deps, input), automationInvokerFor(deps), name, input, outcome, crossings);
  } catch (e) {
    deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'automation_dispatch_failed', action: name, error: e });
  }
}

/**
 * How G01 reaches the shared dispatch, and the reason its P3 guarantee is structural.
 *
 * A fired action goes through the SAME `action.run` the MCP stdio server and the REST twins call, so
 * it gets the tenant check, the boundary type check, the A24 capability gate and the throw guard for
 * free, because they are literally the same code. There is no second write path to audit.
 *
 * `asActor` OVERRIDES `deps.actor`, and that one line is the whole permission model: the firing runs
 * as the rule's author, so `assertActionCapability` resolves the target verb's capability against
 * THEM, live, on every firing. An author who is later revoked or demoted starts failing
 * `permission_denied` with nothing to invalidate and no cache to go stale. There is deliberately no
 * automation identity: one would need capabilities of its own, and granting them would be a hole
 * through the permission system that 74 specs depend on.
 */
function invokerFor(deps: ApiDeps): ActionInvoker {
  return (tool, actionInput, asActor, at, origin) => {
    const action = getAction(tool);
    if (action === undefined) return err('unknown_action_tool', { tool });
    // Belt and braces: `createAutomationRule` already refused a read verb at save time, but a rule
    // stored before a verb changed kind would otherwise reach a read through the write path.
    if (action.kind !== 'write') return err('action_not_writable', { tool });
    // A composite that names its instant runs the inner verb on it (critic r2 R2-2: one clock read per act).
    const clock = at === undefined ? deps.clock : { now: () => at };
    // G24 K6b: a firing or a replay names its own origin (rule, release); a composite keeps its caller's.
    return action.run({ ...deps, actor: asActor, clock, replay: true, ...(origin !== undefined ? { origin } : {}) }, actionInput);
  };
}

/** Thrown inside a firing's savepoint to roll it back; never escapes `automationInvokerFor`. */
class FiringRolledBack {
  constructor(readonly refusal: Result) {}
}

/**
 * The invoker a STORED RULE fires through (A39 critic A39R2-5, owner decision): `invokerFor` plus the
 * fire-time half of "a stored rule never moves a bank ledger". The firing runs inside a savepoint; when
 * it posted a leg onto a Bankkonto's ledger account (the count of posted bank-ledger legs grew, which also
 * catches a posted draft or a reversal), the savepoint rolls back and the firing answers
 * `action_not_automatable` with `reason: 'bank_ledger_leg'`, which G01 records on the run row. Every
 * other firing is untouched. Used for event dispatch, the G01 firing verbs and the camt review signal;
 * an agent-approval replay keeps the plain `invokerFor` (a human approved it).
 */
function automationInvokerFor(deps: ApiDeps): ActionInvoker {
  const plain = invokerFor(deps);
  return (tool, actionInput, asActor, at, origin) => {
    const workspaceId = typeof actionInput['workspaceId'] === 'string' ? (actionInput['workspaceId'] as string) : undefined;
    if (workspaceId === undefined) return plain(tool, actionInput, asActor, at, origin);
    // The generation marker is read BEFORE the savepoint opens, exactly where every verb path reads it
    // (the registry's pre-verb check): inside the transaction a newer TILL could not move the book, so
    // the check has to see the book as the firing meets it, and a refusal counts on the store.
    deps.store.assertGenerationKnown();
    try {
      return deps.store.tx(() => {
        const before = postedBankLedgerLegs(deps.store.db, workspaceId);
        const result = plain(tool, actionInput, asActor, at, origin);
        if (result.ok && firingPostedBankLeg(before, postedBankLedgerLegs(deps.store.db, workspaceId))) {
          throw new FiringRolledBack(
            err('action_not_automatable', {
              tool,
              reason: 'bank_ledger_leg',
              detail: 'a stored rule never posts onto a Bankkonto ledger account; book the bank line instead',
            }),
          );
        }
        return result;
      });
    } catch (e) {
      if (e instanceof FiringRolledBack) return e.refusal;
      throw e;
    }
  };
}

function firingPostedBankLeg(before: number, after: number): boolean {
  return after > before;
}

/** A deps-based action (pre-workspace setup): `run` calls the verb with the raw deps, throw-guarded. */
function depsAction<N extends string, T extends OkFields = OkFields>(
  name: N,
  declaredKind: ActionKind,
  summary: string,
  inputSchema: JsonSchema,
  call: (deps: ApiDeps, input: ActionInput) => Result<T>,
  options: { ownClaim?: boolean } = {},
): ActionDef<N, T> {
  const fields = kindFields(name, declaredKind);
  const kind = fields.kind;
  const def: ActionDef<N, T> = {
    name,
    ...fields,
    summary,
    inputSchema,
    run: (given, input) => inBookAct(given.clock, (clock) => { const deps: ApiDeps = { ...given, clock }; // one act, one book day
      return guarded(name, () => {
        const mismatch = typeMismatch(inputSchema, input);
        if (mismatch !== undefined) return err('invalid_input', { field: mismatch });
        // M3, as in `ctxAction`: a pre-workspace WRITE never lands in a book a newer TILL migrated.
        // Pre-workspace READS stay open on purpose (critic R1 F6 asked which): `delivery_status`
        // reports the book's generation, which is how the mismatch is diagnosed at all;
        // `list_workspaces` reads names and ids, never an amount; `verify_backup` (which applies its
        // own generation rule to the bundle), `list_restorable_backups`, `get_api_catalog`, the
        // `list_concepts`/`get_concept` guidance and the `migration_list_*`/extraction-guide
        // registries do not read the book at all. None interprets a number whose meaning a
        // generation can change.
        if (kind === 'write') deps.store.assertGenerationKnown();
        // N01 US-N01.5, as in `ctxAction`: a keyed pre-workspace write holds its key to one meaning.
        // A46 K1: a group verb holds its OWN argument claim, keyed on the calling seat (`seatClaim`), as the
        // top-level claim of the call. A dispatch mark here would make that claim a nested one under the
        // caller's key (`test/api/idempotency-reserved-keys.test.mjs`).
        if (kind === 'write' && options.ownClaim === true) return call(deps, input);
        return kind === 'write'
          ? // A pre-workspace verb has no authenticated workspace to key a claim on (security review): it is
            // marked as a dispatch and left to its engine's own memo.
            claimIdempotencyArgs(deps.store, { verb: name, workspaceId: null, input }, () => verbArgsIdentity(name, input), () => 'exclude', () => call(deps, input))
          : call(deps, input);
      }, deps, kind === 'write'); }),
  };
  return def;
}

// --- Schema fragments (kept minimal: field names and types) -----------------------------------

const STR = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const BOOL = { type: 'boolean' } as const;

/** A ctx-tool schema: `workspaceId` is always required, plus the verb's own fields. */
function ctxSchema(props: Record<string, unknown> = {}, required: string[] = []): JsonSchema {
  return {
    type: 'object',
    properties: { workspaceId: STR, ...props },
    required: ['workspaceId', ...required],
    additionalProperties: true,
  };
}

/** A deps-tool schema (no workspaceId in input: the verb mints or is pre-workspace). */
function depsSchema(props: Record<string, unknown>, required: string[]): JsonSchema {
  return { type: 'object', properties: props, required, additionalProperties: true };
}

const LINES = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      // N01 US-N01.1: an account id or its number, resolved at the input boundary.
      account: ACCOUNT_REF,
      debit: INT,
      credit: INT,
      costCenter: STR,
      taxCode: STR,
      taxBase: INT,
      taxAmount: INT,
      // A06 threads the Leistungsdatum (supply date) per line; values already pass through, and the
      // schema lists it so an agent can discover the field (a straddle leg is priced at its supply
      // date's rate, A06 §3/F2).
      supplyDate: STR,
      // A46 K2 (US-A46.85): the partner company of a line on a Konzernkonto.
      partner: STR,
      // D285 KR1 (US-A01.K28): the project of an income or expense line, under ledger.project_on_line.
      project: STR,
    },
    required: ['account'],
  },
} as const;

/**
 * A10 document positions: the shared line shape create_document / update_document accept. `quantityMilli`
 * is thousandths (10.5 units -> 10500), integer, never a float; `unitPriceMinor` is Rappen (P2).
 */
const DOC_LINES = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      ...LINE_STAMPS,
      itemId: STR,
      id: { type: ['string', 'null'], description: 'The line id the last read answered. D315: a line sent with it is rewritten under it, so the id stays and everything that hangs on the line (its order link, billed hours, rebilled expenses, texts, the fill stamps) follows it whatever else changes. G1 (items.units on): the id must name a line of this document, else line_id_unknown; on that line an omitted unit keeps its unit stamp and a left-out price keeps its price; a named unit other than the stock unit carries unitNum and unitDen (else unit_factor_required), which must be the live factor or the stored triple of the line with this id (else unit_factor_changed: re-stamp with document_item_changes_apply restamp). Without an id the line is priced as a new line: it keeps no unit stamp and no left-out price. Send the id of every line that stays, and id null for a new line. A line without an id is the stored line only when it says exactly the same (article, words, quantity, unit, price, day of service, VAT code) or names its soLineId; when a stored line that bills hours or an order, or carries a text of its own, is left over beside a line without an id, the save is refused line_ids_needed, names both and changes nothing. An order line the draft no longer bills answers the warning order_released, one it bills with less than before order_reduced (both in the unit of the order line), hours time_released. A line that bills an order line and stays keeps it: naming that order line on another line is refused. A price without a unit on an item sold in several units is refused unit_factor_required.' },
      description: STR,
      quantityMilli: INT,
      unitPriceMinor: INT,
      discount: LINE_DISCOUNT,
      priceOpen: { type: 'boolean', description: 'US-A10.28: the line has no price yet: leave unitPriceMinor out. It counts as 0 and the document is not issued while it stands (line_without_price). A later price settles it.' },
      taxCode: STR,
      supplyDate: STR,
      // C02 US-C02.11 (S5a): an optional QUOTE position; refused on every other type (invalid_input).
      optional: BOOL,
      // A10 US-A10.14 (D232 S3a): the last day of the line's service period ("bis"); the start is supplyDate.
      supplyPeriodEnd: STR,
      costCenterId: { type: ['string', 'null'], description: 'A11 US-A11.33: the cost centre this line is booked under (revenue leg only); it wins over the document\'s. Left out on a line sent with its id it stays, null clears it. Unknown or archived: invalid_reference.' },
      // D00 G1 (US-D00.37): the line's unit, under items.units = on.
      unit: { type: 'string', description: 'D00 G1 (US-D00.37): the unit this line is in (a unit of the item, items.units on); default the item sales unit, else its stock unit. A fill stamps unit, unitNum and unitDen and prices in that unit: a price row in the unit, else the stock-unit price converted exactly. Refused: setting_off (items.units off), unit_factor_invalid (a unit the item does not know), unit_conversion_inexact (a quantity or price that does not convert exactly).' },
      fillFromItem: {
        type: 'boolean',
        description:
          'D00 S1: fill this line from its item (needs itemId). Price at the line date (else the document date, else today) for the document contact, the item VAT code and text, per the setting items.line.fill; what the call states wins. Refused: item_archived, item_draft, item_not_sold, tax_code_required (while VAT-registered), price_required (items.line.fill name_only), tax_code_wrong_direction (a code that is not a sales code), archived_tax_code (an inactive code), currency_mismatch. Absent: the line is written as before.',
      },
      filledFromItemAt: {
        type: 'string',
        description: 'D00 S1: when the line was filled from its item (answered on every read). Send it back unchanged on a rewrite of the lines; a currency change of a draft holding a filled line is refused (currency_mismatch).',
      },
      ...LINE_BLOCK_OVERRIDE,
    },
    // `unitPriceMinor` is required on every line WITHOUT fillFromItem; the engine refuses its absence
    // (invalid_input, field unitPriceMinor) exactly as before, so the schema no longer lists it as required.
  },
} as const;

/**
 * A13 partial-credit selection: which invoice positions to credit, quantity at most the original.
 * NOT the DOC_LINES shape: a credit note's lines are DERIVED (§4b.1), so the input names positions,
 * never prices.
 */
const CREDIT_NOTE_LINES = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      position: INT,
      quantityMilli: INT,
      // D235 W0 (US-D03.9), US-D03.54: the one order line this credit frees to be billed again; `orderEffect` says it for all of them.
      soLineId: STR,
    },
    required: ['position'],
  },
} as const;

/**
 * D164: the document-level Leistungsdatum (the Studio's "Datum"), an ISO day. A line's own
 * `supplyDate` wins; absent or null means the issue date (`lineSupplyDate`, the one rule).
 */
const DOC_SUPPLY_DATE = {
  type: 'string',
  description: "Document-level Leistungsdatum (ISO YYYY-MM-DD). A line's own supplyDate wins; absent (or null on update) means the issue date.",
} as const;

const DOC_COST_CENTRE = {
  type: ['string', 'null'],
  description: "A11 US-A11.33: the cost centre of the sale, booked on the revenue leg of every line without one of its own. Unknown or archived: invalid_reference.",
} as const;

/** The draft-only patch update_document accepts (a posted document is immutable, §H-AUDIT). */
const DOC_PATCH = {
  type: 'object',
  properties: { contactId: STR, lines: DOC_LINES, currency: STR, supplyDate: DOC_SUPPLY_DATE, dueDate: STR, notes: STR, intro: STR, outro: STR, title: STR, reference: STR, costCenterId: DOC_COST_CENTRE },
} as const;

const CREATE_DOCUMENT_INPUT = ctxSchema(
      { type: STR, contactId: STR, lines: DOC_LINES, currency: STR, supplyDate: DOC_SUPPLY_DATE, dueDate: STR, notes: STR, intro: STR, outro: STR, title: STR, reference: STR, costCenterId: DOC_COST_CENTRE, customFields: CUSTOM_FIELDS, idempotencyKey: STR, overrideReason: CUSTOMER_REASON },
      ['type'],
    );
const UPDATE_DOCUMENT_INPUT = ctxSchema({ documentId: STR, patch: DOC_PATCH, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['documentId', 'patch']);

const CREATE_CREDIT_NOTE_INPUT = ctxSchema(
  { fromInvoiceId: STR, mode: STR, lines: CREDIT_NOTE_LINES, amountMinor: INT, orderEffect: { type: 'string', enum: ['none', 'bill_again', 'goods_back'], description: 'US-D03.54: what became of the goods, on an invoice made from an order. See the setting sales_orders.credit_effect.' }, reason: STR, vatReported: STR, vatReportedSaldoRateBp: INT, revenueAccountId: STR, idempotencyKey: STR },
  ['fromInvoiceId', 'idempotencyKey'],
);

const CREDITOR_ADDRESS = {
  type: 'object',
  properties: { street: STR, ...CREDITOR_ADDRESS_NAMES, zip: STR, country: STR },
  required: ['street', 'zip', 'country'],
} as const;

const CONTACT_ADDRESS = {
  type: 'object',
  properties: { street: STR, houseNo: STR, zip: STR, city: STR, country: STR },
} as const;

const CONTACT_FIELDS = {
  partyRole: STR,
  name: STR,
  address: CONTACT_ADDRESS,
  vatNumber: STR,
  email: STR,
  defaultCurrency: STR,
  paymentTermsDays: INT,
  paymentTermsRule: PAYMENT_TERMS_RULE,
} as const;

const ITEM_FIELDS = {
  name: STR,
  defaultUnitPriceMinor: INT,
  currency: STR,
  defaultTaxCode: STR,
  revenueAccountId: STR,
  unit: STR,
  // N01 US-N01.4 (the schema survey): the D00 master-data fields the engine reads (`CreateItemInput`,
  // `ItemPatch`) and the Studio sends, so an agent can discover them and the unknown-field check is quiet.
  sku: STR,
  kind: STR,
  categoryId: STR,
  costPriceMinor: INT,
  trackStock: BOOL,
  reorderPointQty: INT,
  // D00 US-D00.10 (Artikel U1): the sales text, the internal note (never printed), the draft state.
  description: STR,
  note: STR,
  status: STR,
  // D00 slice G3 (US-D00.41, .46): sold, purchased, the stock type and the sale block.
  isSold: BOOL,
  isPurchased: BOOL,
  stockType: STR,
  saleBlock: STR,
  saleBlockReason: { type: ['string', 'null'] },
  // D00 US-D00.14a (A13): what a purchase line of the item starts with; null clears.
  expenseAccountId: { type: ['string', 'null'] },
  purchaseTaxCode: { type: ['string', 'null'] },
} as const;

/**
 * D00 G1 (US-D00.37, .48): the patch-only fields of `update_item` (create takes none of them). The four unit
 * pointers need `items.units` = `on` (setting_off otherwise); the price group and the two tags are short codes.
 */
const ITEM_G1_PATCH_FIELDS = {
  unitPurchase: STR,
  unitSales: STR,
  unitPrice: STR,
  unitShip: STR,
  priceGroup: STR,
  creditPriceMinor: INT,
  discountGroup: STR,
  commissionGroup: STR,
  kitDiscountBp: INT,
} as const;

/**
 * The business sources a caller may post through `post_entry`. The internal `reversal` and `close`
 * sources (data model §D0) are DELIBERATELY absent: reversal is the `reverse_entry` tool and year-end
 * sealing is `close_year`. Keeping them off the agent-facing post boundary is a money-path guardrail
 * (see the guard in `post_entry.run` below and postEntry's own note).
 *
 * A22 narrows `fx` off this list for the same reason `purchase`/`dunning`/`credit_note`/`camt` are
 * absent: an FX revaluation entry is written ONLY by `post_fx_revaluation`, which pairs it with the
 * next-period reversal and the `fx_revaluation` run row (§7 tripwire 3). A caller who could post
 * `source='fx'` through `post_entry` could forge a revaluation entry with no run behind it and no
 * auto-reversal, so the source stays engine-only.
 */
export const POST_ENTRY_SOURCES: readonly string[] = CALLER_SOURCES;
const POST_ENTRY_SOURCE_SET = new Set(POST_ENTRY_SOURCES);

/**
 * A14's settlement verbs, built ONCE here so G02 can single-source the reserved money-path tool NAMES
 * (P3) from the registry's OWN A14 write set rather than a hand-copied literal. This is a throwaway
 * sibling of the live objects `ACTIONS` spreads inline below: same verbs, same names, so filtering it
 * to the write names is identical to filtering the live ones, while the inline call in `ACTIONS` stays
 * the form the orientation/contract source parsers understand. Handed to the plugin engine at load
 * (see `registerMoneyPathTools` under the list).
 */
const a14PaymentActions = paymentActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT });

// --- The declared actions ----------------------------------------------------------------------

/**
 * `post_entry`, the pilot, defined HERE as a named const and merely referenced from the list below.
 *
 * WHY IT IS NOT INLINE LIKE THE OTHER 107. Its type has to survive, and inside the array literal it
 * does not. TypeScript applies SUBTYPE REDUCTION when it infers an array literal's element type, and
 * the list spreads in five action groups (`fxActions`, `paymentActions`, `debtorActions`,
 * `bankActions`, `reportActions`) that are each declared `ActionDef[]`, the open one. Every declared
 * entry is a SUBTYPE of that, so the union collapses and the whole list infers as plain `ActionDef`.
 * Measured, not assumed: with the spreads present the derivation below produced a map with zero keys;
 * with them removed it produced `ActionDef<'post_entry', PostEntryOk>`. Naming the const is what keeps
 * the array's own annotation (`readonly ActionDef[]`, unchanged) from being the thing that erases it.
 *
 * The definition itself is byte-for-byte what stood in the list, guardrail and all. Nothing about the
 * behaviour of this action moved; only where the value is bound.
 */
/**
 * The agent post boundary's guardrail, shared by the verb and its pre-draft screen (N01, D158): only the
 * business sources, and never a reversal slot. Undefined when the input passes it.
 */
function postEntryGuardrail(input: ActionInput): Result | undefined {
  if (input.reversesEntryId !== undefined) {
    return err('forbidden_field', {
      field: 'reversesEntryId',
      reason: 'reversal is the reverse_entry tool, not post_entry',
    });
  }
  const source = input.source;
  if (typeof source !== 'string' || !POST_ENTRY_SOURCE_SET.has(source)) {
    return err('invalid_source', { source, allowed: [...POST_ENTRY_SOURCES] });
  }
  return undefined;
}

// N01 US-N01.3 (D158): a governed seat's entry is screened like a direct call BEFORE it is drafted, through
// the verb's own pure preview (`prevalidatePostEntry`, `prevalidatePostEntryFromTemplate`), so an entry the
// verb would refuse (an unknown account, unbalanced, a locked period, a Vorlage that no longer fits) is
// refused at once and never queued as a Vorschlag the approval could only fail.
const postEntryAction = withPrevalidate(ctxAction(
  'post_entry',
  'write:correctable:books',
  'Post a balanced double-entry journal entry (business sources only; reversal/close are separate tools). With entryId it books a stored draft: send the draftVersion get_entry named, else draft_changed refuses where somebody else wrote it last. A line names its account by id or by number (6500). currency (ISO 4217, default the base currency) and fxRate (a decimal string, the price of one unit in base currency; absent, the rate is read from the rate store for the date, else needs_fx_rate) post a foreign-currency entry. An agent seat whose entry is drafted is refused at draft time with exactly the refusals a direct call gets. Instead of lines, template { standardId, asks } books a Vorlage (a Buchungsregel of scope manual, list_bank_standards): asks { legIndex: amountMinor } fills its asked legs (gross on a taxed leg), a same leg copies the asked leg it names, the rest leg balances the entry on its own side, and the lines are composed and judged exactly as compose_entry with that template answers them (the entry text defaults to the Vorlage name). Template refusals: rule_not_found, rule_invalid (an account or code the Vorlage names is no longer valid: archived, now a Bankkonto ledger, a code gone; invalidReason says which), wrong_scope (a bank rule), ask_missing, rest_is_zero, rest_changes_side; lines and template together are invalid_input.',
  ctxSchema(
    // D176 (A39 §15.2): `lines` OR `template`; the engine refuses a call with neither (or both).
    // N01 US-N01.4 (the schema survey): `currency` and `fxRate` are read by the engine (§H-FX) and were
    // missing here, so an agent could not discover them and the unknown-field check would warn on them.
    { entryId: STR, draftVersion: STR, date: STR, ref: STR, description: STR, lines: LINES, template: ENTRY_TEMPLATE, source: STR, currency: STR, fxRate: STR, idempotencyKey: STR, attach: ATTACH, bookAgain: BOOL, activityMove: { type: 'string', enum: ['untaxed'], description: 'Flat-rate VAT with several activities: turnover moved from the revenue account of one activity to another without a VAT code is refused (activity_move_needs_code, with the coded entry in the answer; setting vat.activity_move_without_code). untaxed books it anyway, on the record; overrideReason says why, if you want.' }, overrideReason: STR, correctionSide: { type: 'string', enum: ['intended'], description: "A person's word for this posting that a correction code (Ziffer 410, 415, 420) on the opposite side is meant; lifts the refusal correction_on_opposite_side under vat.correction_code_side = refuse, kept in the audit log. Never from an agent or an automation." } },
    ['date', 'source', 'idempotencyKey'],
  ),
  // Money-path guardrail: the agent post boundary carries only the business sources, and never a
  // reversal slot. `source='reversal'`/`'close'` and any `reversesEntryId` are rejected HERE, before
  // the verb, so neither MCP nor REST can occupy a reversal slot or forge a sealing entry.
  (ctx, input, deps) => {
    const refused = postEntryGuardrail(input);
    if (refused !== undefined) return refused as Result<never>;
    // N02 (D183): `attach` links each Beleg to the posted entry inside the posting's own transaction.
    return withAttach(
      ctx,
      deps.localFiles,
      'post_entry',
      input,
      // Critic D176-R2-2: a null template is absent, as the engine reads a null `lines`.
      // A46 K2 (US-A46.86): this handler is the manual door; it alone passes MANUAL_DOOR (with its pre-draft screen).
      () => (input.template !== undefined && input.template !== null ? postEntryFromTemplate(ctx, as(input), MANUAL_DOOR) : postEntry(ctx, as(input), MANUAL_DOOR)),
      (r) => (r.ok && typeof r.entryId === 'string' ? r.entryId : null),
    ) as ReturnType<typeof postEntry>;
  },
), (ctx, input) => {
  const refused = postEntryGuardrail(input);
  if (refused !== undefined) return refused;
  if (input.template !== undefined && input.template !== null) return prevalidatePostEntryFromTemplate(ctx, as(input), MANUAL_DOOR);
  return prevalidatePostEntry(ctx, as(input), MANUAL_DOOR);
});
// N02 (D183): a drafted post_entry stores its `sourcePath` receipts pending, before the Vorschlag queues.
attachable(postEntryAction, 'post_entry');

/**
 * The rest of the A02 front door, hoisted for the same reason `postEntryAction` is: a declared
 * payload does not survive the action list's element inference.
 *
 * These are byte-for-byte the definitions that stood inline in `ACTIONS`, moved and not edited.
 * `delete_draft` is deliberately NOT here: `deleteDraft` answers `ok()` with no fields, and an empty
 * payload cannot be pinned by `PinnedAction` below (`OkFields extends {}` is true, so the filter
 * reads it as the open default and drops it). Declaring it would raise the census while leaving the
 * wire map unchanged, which is the kind of half-landing this whole chain exists to stop.
 */
const reverseEntryAction = ctxAction(
  'reverse_entry',
  'write:correctable:books',
  'Reverse a posted entry by posting its faithful mirror (OR 957a). date: without one, the later of today and the entry\'s own day; a date before the entry is refused reversal_before_entry with its entryDate (settings key ledger.reverse_before_entry). Refuses `owned_by` on an entry a capability minted with a row of its own (an MWST-Saldierung, an Abgrenzung, a Rückstellung, a payment, a bank-line booking, a vendor bill, an issued invoice or credit note, a depreciation run, an inventory valuation run, and their mirrors): reverse those through the owning verb the refusal names (`vat_settlement_reverse`, `accrual_reverse`, `provision_reverse`, `provision_release_reverse`, `reverse_payment`, `reopen_bank_line`, `void_vendor_bill`, `transition_document` to cancelled, `asset_depreciation_run_reverse`, `inventory_valuation_reverse`) so the row moves with the entry. A set-off or refund of a supplier prepayment and a refund of a supplier credit are reversed here, but the reversal itself is not: that refuses `owned_by` with the verb that does the act again (`apply_supplier_prepayment`, `refund_supplier_prepayment`, `refund_vendor_credit`). While the bill of such a set-off is in a live payment run, reversing the set-off is refused `in_payment_run` with its `batchId`: take the bill out of the run or discard the run first. An entry a bank line holds (booked or matched on it) always refuses `owned_by reopen_bank_line` with that line\'s `bankTxnId`. An entry of a year close refuses `closing_entry_final` for every caller: correct a sealed year with a booking of its own in the new year. An entry a data migration step tied its stock or asset register out against refuses `owned_by migration_rollback_step` with its `stepIds`: roll the step back, or, as a person only, pass `overrideReason` (audited; it releases the hold, and the reconciliation then shows the difference). An agent seat or the system passing it is refused `human_only`, and a stored automation rule may not carry it (`template_not_automatable`).',
  ctxSchema({ entryId: STR, date: STR, description: STR, idempotencyKey: STR, overrideReason: STR }, ['entryId', 'idempotencyKey']),
  (ctx, input) => reverseEntry(ctx, as(input)),
);
// fix-reverse-early: a day that could never be approved is refused when an agent files the reversal.
withPrevalidate(reverseEntryAction, (ctx, input) => prevalidateReverseEntry(ctx, as(input)));

const saveDraftAction = ctxAction(
  'save_draft',
  'write:reversible:internal',
  'Create or update a draft journal entry (no money effect until posted). An update replaces the draft whole: send the draftVersion get_entry or the last save_draft named. Refuses draft_changed when the draft holds something else by now, and without a draftVersion when somebody else wrote it last (settings key ledger.draft_check): read it again, then save.',
  ctxSchema(
    { entryId: STR, draftVersion: STR, date: STR, ref: STR, description: STR, lines: LINES, idempotencyKey: STR },
    ['date', 'lines', 'idempotencyKey'],
  ),
  (ctx, input) => saveDraft(ctx, as(input)),
);

const getEntryAction = ctxAction(
  'get_entry',
  'read',
  // Both money pairs are named, because both are sent. A caller handed `baseDebit` as a bare
  // integer has to guess its unit, and guessing is how a EUR-base entry got read as francs.
  'Read a journal entry and its lines. The entry reports its Belegnummer (number, null on a draft). draftVersion names what a draft holds now: send it with save_draft, post_entry or delete_draft (null once posted). notes lists the comments people and agents left on it (comment_entry, or a flag with its reason), oldest first: text, kind, by, source and at; withdrawnNotes those their author took back (withdraw_note). reversalOwner names the verb that takes the entry back when reverse_entry refuses it as owned (with bankTxnId for a bank line, or recordId for the payment, supplier invoice, document or dunning run that owns it), null when reverse_entry may. receiptRecords are where its files hang (files_list_linked). Each line reports the transaction amounts (debit, credit) under its currency, and the amounts the books hold (baseDebit, baseCredit) under baseCurrency, which is the workspace base currency. An agent gets no description for a settlement booking or its storno, because the text can name the payer: the entry then says descriptionHidden: true (settings key settlement.agent_sees_email = shown lifts it).',
  ctxSchema({ entryId: STR }, ['entryId']),
  (ctx, input) => getEntry(ctx, as(input)),
);

/** What A02 §4c added to the journal reads: search, the heads' filters, an order, and the page. */
const JOURNAL_QUERY = {
  q: STR,
  columns: {
    type: 'object',
    properties: { number: STR, date: STR, text: STR, debit: STR, credit: STR, amount: STR, receipt: STR },
    additionalProperties: false,
  },
  sort: {
    type: 'object',
    properties: {
      by: { type: 'string', enum: ['number', 'date', 'text', 'debit', 'credit', 'amount', 'receipt'] },
      dir: { type: 'string', enum: ['asc', 'desc'] },
    },
    required: ['by'],
    additionalProperties: false,
  },
  hideReversed: BOOL,
  fold: STR,
  limit: INT,
  cursor: STR,
};

const listJournalAction = ctxAction(
  'list_journal',
  'read',
  // The currency is named because `total` is the TRANSACTION amount: a caller handed a bare
  // integer for a EUR entry has no way to know it is not Rappen, and guessing is how money gets
  // reported wrong. `baseTotal` is stated as derived so no caller tries to recompute it.
  'List journal entries, filtered by date range, account (its id or its number, 1020), source, status, or Belegnummer (number: an exact match on the number as shown, or for a plain integer every series\' entry with that number). Each entry reports its Belegnummer (number, null on a draft), the currency its total is in (null when the entry has no lines), plus the base-currency total, rate and base currency for a foreign-currency entry, and its main account per side (debitAccount, creditAccount: accountId, number, name, and more = further accounts there, MWST legs not counted; null without a line there), all derived from its rows. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here. An agent gets no description for a settlement booking or its storno, because the text can name the payer: the entry then says descriptionHidden: true (settings key settlement.agent_sees_email = shown lifts it). With facts: true, a limit, or a search, column filter, sort, hideReversed: true or fold in force, each entry also reports its kind, partner, sourceLink (the record it was booked from, with its Studio route), receipt (state attached, source, missing or none, and the file count), noteCount, reversedBy and reverses. Optional: q searches number, text, partner, accounts, amounts and dates (every word must match); columns filters per column with the signs of the Studio heads (x, !x, >x, a..b, a, b; text also takes kind:invoice); sort; hideReversed; fold (a key of journal_summary); limit (1 to 1000) with cursor, and then count is every match and nextCursor the next page. Without them the answer is every matching entry, newest first, without those facts.',
  ctxSchema({ from: STR, to: STR, account: STR, source: STR, status: STR, number: STR, savedViewId: STR, ...JOURNAL_QUERY, facts: BOOL }),
  (ctx, input) => listJournal(ctx, as(input)),
);

const journalSummaryAction = ctxAction(
  'journal_summary',
  'read',
  'Count, sum and fold the journal for the same filters as list_journal, always over every matching entry and never only a page. Reports count (matches) and total (before q, columns, hideReversed and fold), the count per day, each head\'s values with their counts (kind, debit and credit account, receipt state, amount band), and items: equal bookings (same kind, main debit and main credit account) folded into one line with count, sum in the base currency, first and last day and missing receipts, from foldFrom of them (default 3, 0 never folds), the rest as single entries. items are paged (limit, default 200, and cursor). Open a fold with list_journal { fold: key } and the same filters. A fold names a kind and accounts, never a text, so it names no payer.',
  ctxSchema({ from: STR, to: STR, account: STR, source: STR, status: STR, number: STR, savedViewId: STR, ...JOURNAL_QUERY, foldFrom: INT }),
  (ctx, input) => journalSummary(ctx, as(input)),
);

/**
 * A03's period-lock read, hoisted for the same reason the four above are.
 *
 * Its payload is declared so that the Studio's two phantom permission reads become compile errors.
 * `Periods.tsx` gated the soft-close control on `body.canManage !== false` and the hard-lock UNLOCK
 * control on `body.canUnlock !== false`; this verb answers `ok({ locks })` and has never sent either
 * field, so both gates read `undefined !== false` and stood open. The definition is byte-for-byte the
 * one that stood inline in the list; only where the value is bound has moved.
 */
const listPeriodLocksAction = ctxAction(
  'list_period_locks',
  'read',
  'List all period locks for the workspace. ownLock on a month with a filed VAT return: the lock a person holds on it as well; null means the month takes bookings that touch no VAT (periods.vat_filed_lock = closing_entries).',
  ctxSchema(),
  (ctx) => listPeriodLocks(ctx),
);

/**
 * Every action whose success payload is DECLARED, as the definitions themselves rather than as a
 * list of names. `ActionResults` below is read off this, so there is no second place where a wire
 * name is written next to a payload and no second place for the two to drift apart.
 *
 * A tuple (`as const`), so the entries keep their individual types: an ordinary array literal would
 * reduce them exactly the way the action list does, and the reduction is silent.
 *
 * ADDING A VERB. Declare the payload on the verb (see `src/core/result.ts`), hoist its action out of
 * the list to a const beside `postEntryAction`, and add it here. `test/api/wire-payload-binding.test.mjs`
 * then checks the rest: that the const is the very object the list dispatches under that name, and
 * that the count never falls.
 */
export const DECLARED_ACTIONS = [
  postEntryAction,
  reverseEntryAction,
  saveDraftAction,
  getEntryAction,
  listJournalAction,
  journalSummaryAction,
  listPeriodLocksAction,
] as const;

/** The success payload a definition's `run` promises, read off the definition instead of restated. */
type PayloadOfDef<A extends ActionDef> = Omit<Extract<ReturnType<A['run']>, { ok: true }>, 'ok'>;

/**
 * The entries of `DECLARED_ACTIONS` that actually pin something: a LITERAL tool name and a payload
 * narrower than the open default.
 *
 * The filter is not ceremony. An entry that lost its declaration (its verb widened back to the open
 * `Result`, or its action came to be typed `ActionDef` somewhere along the way) would otherwise map
 * its name to `{ [x: string]: unknown }`, which answers for every field name, and the map would look
 * full while promising nothing. Filtered out instead, it makes the key count fall, and the count is
 * what the ratchet in `test/api/wire-payload-binding.test.mjs` watches.
 */
type PinnedAction<A> = A extends ActionDef
  ? string extends A['name']
    ? never
    : OkFields extends PayloadOfDef<A>
      ? never
      : A
  : never;

type Pinned = PinnedAction<(typeof DECLARED_ACTIONS)[number]>;

/**
 * WIRE ACTION NAME to the success payload that action answers with, derived from the dispatcher.
 *
 * This is the link the chain was missing. `app/src/lib/payloads.ts` had to hand-write
 * `post_entry: PayloadOf<typeof postEntry>` and said so in its own comment: the value side was
 * derived from the verb, but the NAME was bound by hand, because nothing here connected the two. A
 * verb re-pointed to a different action name, or an action re-pointed to a different verb, was
 * therefore invisible to every consumer of the wire. The Studio would have kept type-checking
 * against a payload the wire no longer sends, which is the defect family's shape exactly.
 *
 * Both halves now come off the same object. `run`'s return type carries the payload, `name` carries
 * the wire identity, and neither can be edited without the other following.
 */
export type ActionResults = {
  [N in Pinned['name']]: PayloadOfDef<Extract<Pinned, { name: N }>>;
};

// --- The append-only action list --------------------------------------------------------------

/**
 * The single source of truth for the tool surface (§H-ENUM). Append only; never reorder or rename an
 * existing entry (a name is a stable external contract). The registry test asserts names are unique
 * and that the list stays sorted-stable.
 */
export const ACTIONS: readonly ActionDef[] = [
  // A00, company & fiscal setup.
  depsAction(
    'create_workspace',
    'write:correctable:pre-workspace',
    'Mint a new workspace (tenant) with its KMU chart of accounts. A new workspace starts with a 30-day default Zahlungsfrist (defaultPaymentTermsDays, 0 to 365; null for none; defaultPaymentTermsRule counts it from the month end).',
    depsSchema(
      { name: STR, baseCurrency: STR, fiscalYearStart: STR, legalForm: STR, defaultPaymentTermsDays: INT, defaultPaymentTermsRule: PAYMENT_TERMS_RULE, idempotencyKey: STR },
      ['name'],
    ),
    (deps, input) => createWorkspace(deps, as(input)),
  ),
  depsAction(
    'bootstrap_workspace',
    'write:correctable:pre-workspace',
    'One-call agent setup: parse a short description into a workspace and VAT config.',
    depsSchema({ description: STR, name: STR, idempotencyKey: STR }, ['description', 'idempotencyKey']),
    (deps, input) => bootstrapWorkspace(deps, as(input)),
  ),
  ctxAction(
    'set_fiscal_config',
    'write:reversible:internal',
    'Set legal form, base currency, or fiscal year start (currency/year lock once the ledger is non-empty).',
    ctxSchema({ legalForm: STR, baseCurrency: STR, fiscalYearStart: STR }),
    (ctx, input) => setFiscalConfig(ctx, as(input)),
  ),
  ctxAction(
    'set_vat_method',
    'write:reversible:statutory',
    'Set the VAT method (effektiv/saldo) and accounting timing (soll/ist), freely until VAT is booked. After that a change needs its day or a reason (vat_method_change_needs_day), which vat_configure takes. It does not say whether the company is registered: registrationOpen: true in the answer means nobody has, so ask the person and pass it to vat_configure.',
    ctxSchema({ vatMethod: STR, vatAccounting: STR }, ['vatMethod', 'vatAccounting']),
    (ctx, input) => setVatMethod(ctx, as(input)),
  ),
  withPrevalidate(ctxAction(
    'set_creditor_profile',
    'write:reversible:books',
    'Set the QR-bill creditor: IBAN (a QR-IBAN gives a QRR reference, a plain IBAN gives SCOR), optional name (defaults to the company name) and optional structured address. The IBAN saves without the address; the address is needed before the first QR-bill renders (buildQrBill answers needs_creditor_address until then). A partial address is refused (needs_structured_address); only the house number may be missing. The zip has four digits when the country is CH or LI (invalid_postcode). Send seen, the addressVersion get_company_profile named, with every address: when somebody entered another one since, nothing is stored and address_changed_since carries the current address and version. The address that is stored already answers unchanged.',
    ctxSchema({ creditorName: STR, address: CREDITOR_ADDRESS, seen: STR, qrIban: STR, iban: STR, removeIban: BOOL }, []),
    (ctx, input) => setCreditorProfile(ctx, as(input)),
  ), (ctx, input) => prevalidateCreditorProfile(ctx, as(input))),
  ctxAction(
    'get_company_profile',
    'read',
    'Read the workspace company & fiscal profile, the workspace\'s own custom fields included (customFields). changes (1 to 200) adds the newest changes, field by field: before, after, who, when; the fields of one write share act.',
    ctxSchema({ changes: INT }),
    (ctx, input) => getCompanyProfile(ctx, as(input)),
  ),
  withPrevalidate(ctxAction(
    'update_company_profile',
    'write:reversible:internal',
    'Update company identity fields (name, legal form, UID, MWST number) and the workspace default Zahlungsfrist (defaultPaymentTermsDays, 0 to 365 days; null clears it; defaultPaymentTermsRule says how the days are counted, e.g. from the end of the month). null clears uid and mwstNo too. mwstNo is the UID with MWST, TVA or IVA and is stored with MWST; its check digit is held to the setting company.uid_check like the UID. invoiceName says for this call what the name on invoices does: go along with a new name while the two are the same (follow), stay (keep), or become the company name whatever it was (same, needs no new name); without it the setting company.invoice_name_follows decides. vatNumber does the same for the VAT number and the UID: follow (goes along with a new UID while it is that UID, or while a registered company has none) or same (becomes the UID with its suffix); never together with mwstNo. The answer names the write (act), the same one its rows carry in get_company_profile changes. A document whose customer or supplier has no terms of its own falls due that many days after its date.',
    ctxSchema({ name: STR, legalForm: STR, uid: { type: ['string', 'null'] }, mwstNo: { type: ['string', 'null'] }, defaultPaymentTermsDays: { type: ['integer', 'null'] }, invoiceName: { type: 'string', enum: ['follow', 'keep', 'same'] }, vatNumber: { type: 'string', enum: ['follow', 'same'] }, defaultPaymentTermsRule: PAYMENT_TERMS_RULE }),
    (ctx, input) => updateCompanyProfile(ctx, as(input)),
  ), (ctx, input) => prevalidateCompanyProfile(ctx, as(input))),

  // A01, chart of accounts & cost centres.
  ctxAction(
    'create_account',
    'write:reversible:internal',
    'Create a ledger account.',
    ctxSchema(
      { number: STR, name: STR, type: STR, vatCodeDefault: STR, costCenterAllowed: BOOL, idempotencyKey: STR },
      ['number', 'name', 'type'],
    ),
    (ctx, input) => createAccount(ctx, as(input)),
  ),
  ctxAction(
    'update_account',
    'write:reversible:internal',
    'Rename an account or change its VAT default, its cost-centre flag, or statementIsVoucher ("Beleg = Kontoauszug": the bank statement is the voucher, so a bank line booked to such accounts alone is not counted as missing a Beleg; on by default for 6900 Finanzaufwand). relatedParty marks a balance-sheet account that holds receivables or payables toward shareholders and organs (\'owners\') or toward companies the business holds a participation in (\'participations\'), null clears it; the Bilanz then shows each group separately (OR Art. 959a Abs. 4, setting reports.related_party_positions). Number and type are frozen. icAccount marks a Konzernkonto (A46: a booking on it names its partner company, group.ic_partner_on_line; needs the company\'s group at group.depth intercompany or deeper, else invalid_input reason group_depth); icPartnerCompany names the one partner of an account under group.ic_account_style per_partner (a member of the group, else unknown_partner; null clears it). On a flagged asset or liability account with no relatedParty yet, the answer proposes the OR 959a kind from the group\'s holder chain (relatedPartyProposal owners or participations), or says why not (relatedPartyHint sister_partner, or mixed_partners with partnerKinds counts and no names); the proposal writes nothing. fxRevaluation says whether fx_revaluation values the account at the closing rate: auto (default: customers, suppliers, foreign bank and cash accounts, loans), always (also an account the rules leave out or cannot be sure of) or never; asset and liability accounts only, never the VAT accounts; an agent\'s change of it is a proposal a person decides (dial post).',
    ctxSchema(
      { accountId: STR, name: STR, vatCodeDefault: STR, costCenterAllowed: BOOL, statementIsVoucher: BOOL, relatedParty: { type: ['string', 'null'] }, fxRevaluation: STR, icAccount: BOOL, icPartnerCompany: { type: ['string', 'null'] } },
      ['accountId'],
    ),
    (ctx, input) => updateAccount(ctx, as(input)),
  ),
  ctxAction(
    'archive_account',
    'write:reversible:internal',
    'Archive an account (soft; the account keeps its postings).',
    ctxSchema({ accountId: STR }, ['accountId']),
    (ctx, input) => archiveAccount(ctx, as(input)),
  ),
  ctxAction(
    'unarchive_account',
    'write:reversible:internal',
    'Reactivate a soft-archived account (idempotent).',
    ctxSchema({ accountId: STR }, ['accountId']),
    (ctx, input) => unarchiveAccount(ctx, as(input)),
  ),
  ctxAction(
    'delete_account',
    'write:final:erase',
    'Hard-delete an account that never carried a posting. Deletable is only an account a person added that nothing in the book has ever named. Otherwise account_in_use with usedBy: journal (a posting), till (an account of TILL\'s own chart), or record (the table that names it by its id or its number, a setting and its history included; when in doubt it is refused). Archive it instead: archive_account always works. not_found for an unknown id. list_accounts says inUse for journal and till; what else names an account is searched only when it is deleted.',
    ctxSchema({ accountId: STR, idempotencyKey: STR }, ['accountId']),
    (ctx, input) => deleteAccount(ctx, as(input)),
  ),
  ctxAction(
    'list_accounts',
    'read',
    'List accounts, optionally filtered by search text. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
    ctxSchema({ search: STR, includeArchived: BOOL, savedViewId: STR }),
    (ctx, input) => listAccounts(ctx, as(input)),
  ),
  ctxAction(
    'create_cost_center',
    'write:reversible:internal',
    'Create a cost centre (Kostenstelle).',
    ctxSchema({ code: STR, name: STR, idempotencyKey: STR }, ['code', 'name']),
    (ctx, input) => createCostCenter(ctx, as(input)),
  ),
  ctxAction(
    'archive_cost_center',
    'write:reversible:internal',
    'Archive a cost centre (soft). The answer lists stillNamedBy: the master data that still names it (customer and bill series, saved lines, people, assets, asset categories, Kassen, projects) with a cost_center_still_named warning. replaceWithCostCenterId (a live cost centre) moves those references to it in the same step; booked documents keep theirs. The way back is unarchive_cost_center (moved references stay moved).',
    ctxSchema({ costCenterId: STR, replaceWithCostCenterId: STR }, ['costCenterId']),
    (ctx, input) => archiveCostCenter(ctx, as(input)),
  ),
  ctxAction(
    'unarchive_cost_center',
    'write:reversible:internal',
    'Reactivate a soft-archived cost centre (idempotent).',
    ctxSchema({ costCenterId: STR }, ['costCenterId']),
    (ctx, input) => unarchiveCostCenter(ctx, as(input)),
  ),
  ctxAction(
    'delete_cost_center',
    'write:final:erase',
    'Hard-delete a cost centre that nothing in this company names: no journal line, document, bill line or split, series, person, asset, Kasse, project or correction. Otherwise refused cost_center_in_use with the uses per table; archive it instead. Another company\'s cost centre is not_found.',
    ctxSchema({ costCenterId: STR }, ['costCenterId']),
    (ctx, input) => deleteCostCenter(ctx, as(input)),
  ),
  ctxAction(
    'list_cost_centers',
    'read',
    'List cost centres. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
    ctxSchema({ includeArchived: BOOL, savedViewId: STR }),
    (ctx, input) => listCostCenters(ctx, as(input)),
  ),
  // D285 KR2 (US-A01.K31, K32): the cost-centre rule per account, and the booked lines «ohne Kostenstelle».
  ctxAction(
    'account_axis_rule_set',
    'write:reversible:internal',
    'Set an account\'s cost-centre rule (Kostenrechnung, Kostenstelle je Konto): free (a line may name a cost centre), required (a line on it should name one: under costing.missing_axis warn it books and lists under «ohne Kostenstelle», under refuse the posting is refused missing_cost_centre), never (the account takes none, as costCenterAllowed false) or fixed with costCenterId (a live cost centre of this company; the account always books on it). The rule derives costCenterAllowed (never false, the others true). required and fixed need costing.account_rules on (else feature_off) and, under costing.rule_on_balance_accounts refuse (the default), an income or expense account (else rule_not_on_balance_account); free and never are always settable on any account. No booked line changes: lines already posted without a cost centre list under «ohne Kostenstelle». Answers the rule and the previous rule, so setting the previous one back undoes it. An account or cost centre of another company is not_found.',
    ctxSchema({ accountId: STR, rule: STR, costCenterId: STR }, ['accountId', 'rule']),
    (ctx, input) => accountAxisRuleSet(ctx, as(input)),
  ),
  ctxAction(
    'axis_missing_list',
    'read',
    'List the booked lines «ohne Kostenstelle» (Kostenrechnung): posted lines without a cost centre on an account whose rule is required or fixed (account_axis_rule_set), oldest first. Never listed: the year close, FX revaluation, the VAT settlement, reversals, depreciation and disposal, a difference line TILL composed itself (a payment write-off under costing.writeoff_axis exempt, the default, or an FX difference, the Kasse count difference) and an entry whose reversal chain nets to zero for the range: its reversal, the reversal of that reversal and so on, counted only where dated from from to to and in the line\'s fiscal year (a later reversal leaves the line listed for the earlier range; a Storno of a Storno lists it again). Optional from and to (dates), accountId, limit (1 to 1000, default 200). Answers count (all matching lines), lines (entryId, lineId, date, description, source, account, rule, amounts) and missingAxis (the current costing.missing_axis). Writes nothing; another company\'s account is not_found.',
    ctxSchema({ from: STR, to: STR, accountId: STR, limit: INT }),
    (ctx, input) => axisMissingList(ctx, as(input)),
  ),
  // D285 KR1 (US-A01.K28, pt-line): the project of a line booked before journal_line.project_id existed, linked
  // from the five side tables into the insert-only journal_line_project. The dry run first, then the run.
  ctxAction(
    'project_line_link_preview',
    'read',
    'Dry run of project_line_link (Kostenrechnung, Projekt auf der Buchungszeile): which booked income and expense lines the five side tables that name a project would link to it. Sources: vendor_bill (the bill, its lines and splits: the split\'s project, else the line\'s, else the head\'s, on the line\'s account and cost centre), expense_line (a posted Spesen claim), wage_line (the project the wage journal keeps per line: the wage line at its position when account and amounts agree), time_entry (through its invoice line, the invoice\'s revenue line), po_line (books no journal line: 0, with a note) and reversal (a posted reversal of a linked line follows it). Answers linkCount, per source lines, listed and unmatched (side rows naming a project that matched no booked line), listed (lines whose side tables name two projects, or a project and none: never linked, for a person to settle) and alreadyCarried (lines that already carry a project). Writes nothing; a line of another company is never read.',
    ctxSchema({}),
    (ctx) => previewProjectLinks(ctx),
  ),
  ctxAction(
    'project_line_link',
    'write:final:books',
    'Link booked lines to their project (Kostenrechnung, Projekt auf der Buchungszeile): inserts exactly the rows project_line_link_preview names into the insert-only table journal_line_project, in one transaction, and answers inserted with the same per-source counts and listed lines. A booked journal line is never changed: its project is read through the link (the column, else the link, else none). A link row is never updated or deleted, so there is no undo; a line already carrying a project is skipped, so a second run over the same books inserts 0, and a later run links only what was booked since. Idempotent on idempotencyKey (a replay answers the first result). Needs post. Works whatever ledger.project_on_line says: it only reads side tables that already name a project.',
    ctxSchema({ idempotencyKey: STR }, ['idempotencyKey']),
    (ctx, input) => runProjectLinks(ctx, as(input)),
  ),

  // A02, the double-entry journal. Every action here whose verb DECLARES a success payload is
  // defined above rather than inline, so that the declaration survives the array's element
  // inference; see `postEntryAction` for the measurement. `delete_draft` is the one that stays
  // inline, because its verb answers `ok()` with no fields at all: see `deleteDraftAction`'s
  // absence and the note on `DECLARED_ACTIONS`.
  postEntryAction,
  reverseEntryAction,
  saveDraftAction,
  withPrevalidate(ctxAction(
    'delete_draft',
    'write:final:erase',
    'Delete a draft journal entry (never a posted one). draftVersion (from get_entry) as on save_draft: refuses draft_changed when the draft holds something else by now, and without a draftVersion when somebody else wrote it last.',
    ctxSchema({ entryId: STR, draftVersion: STR, idempotencyKey: STR }, ['entryId', 'idempotencyKey']),
    (ctx, input) => deleteDraft(ctx, as(input)),
  ), (ctx, input) => prevalidateDeleteDraft(ctx, as(input))),
  getEntryAction,
  listJournalAction,
  journalSummaryAction,
  // D152 amendment: `compose_entry`, the composer's one read. It expands intent into the exact post_entry
  // lines through the same pre-write steps postEntry runs, and decomposes stored lines back into intent,
  // so no surface does VAT math of its own. Defined in `./compose-actions.ts`, spread in as one line.
  ...composeActions({ ctxAction, ctxSchema, STR, INT, BOOL, LINES }),
  // D178 point 2: `journal_numbering_plan`, the Belegnummer inspection read (A02 §4b.6). It writes nothing;
  // a number is assigned only inside postEntry's own transaction. Defined in `./journal-numbering-actions.ts`.
  ...journalNumberingActions({ ctxAction, ctxSchema }),
  // G24, K6b: `posting_events_list`, the one door's declared events (generated from POSTING_EVENTS). It writes
  // nothing. Defined in `./posting-door-actions.ts`, spread in as one line.
  ...postingDoorActions({ ctxAction, ctxSchema }),

  // A03, period locks, close, and the audit trail.
  withPrevalidate(ctxAction(
    'close_month',
    'write:reversible:statutory',
    "Soft-close a month (reversible guardrail). Refuses own_steps_open, naming each, while a step the company added to its month close waits and is set to hold the close (checklist_step_save holdsClose): do it, mark it not applicable, or let a person take the hold off.",
    ctxSchema({ period: STR, idempotencyKey: STR }, ['period', 'idempotencyKey']),
    (ctx, input) => closeMonthGuarded(ctx, as(input)),
  ), (ctx, input) => prevalidateCloseMonth(ctx, as(input))),
  ctxAction(
    'reopen_month',
    'write:reversible:statutory',
    'Reopen a month a person closed (a soft lock). A hard lock set with lock_period refuses hard_lock_sealed: unlock_period lifts it. On a month with a filed return only the close comes off and the filing stays (stillLocked names it); a filed month nobody had closed refuses hard_lock_sealed.',
    ctxSchema({ period: STR, idempotencyKey: STR }, ['period', 'idempotencyKey']),
    (ctx, input) => reopenMonth(ctx, as(input)),
  ),
  withPrevalidate(ctxAction(
    'close_year',
    'write:final:statutory',
    'Hard-close a fiscal year: sweep the P&L into equity and seal the year. Refuses year_already_closed on a sealed year, period_not_ended (with periodEnd) while the year is still running or has not begun, and earlier_year_open (naming openYear) while an earlier open year still holds a result on its income and expense accounts, and year_has_drafts while something still waits to be booked on a day of the year, because it could never be booked afterwards: kinds names each kind (journal_entry, accrual, provision, vendor_bill, vendor_credit, expense_claim, inventory_valuation_run, stocktake_session, cycle_count_session, goods_receipt_doc, goods_receipt_doc_line, supplier_return, landed_cost_voucher, reconciliation_match, settlement_reading_row, settlement_feed_event) with its count, its oldest day of the year and the day that record is dated; book each or drop it (delete_draft, accrual_discard, provision_discard, void_vendor_bill, void_vendor_credit, expense_claim_cancel or expense_claim_reject, inventory_valuation_discard, stock_stocktake_cancel, inventory_stocktake_cancel, goods_receipt_cancel, goods_receipt_reject_lines, supplier_return_cancel, landed_cost_voucher_cancel, override_qr_match with action dismiss, state_settlement_reading or answer_settlement_rows for a row of a second reading, answer_settlement_sale or set_settlement_event_ignored for a sale or fee a source showed) (settings key closing.year_open_drafts = allow closes over them). Refuses year_sales_wait_for_payout while something of the year waits only for its payout, with events and amountMinor (sales and refunds) and others and othersAmountMinor (fees, transfers, payments of another source): the payout books them in their own year, so one that comes after the seal is refused. Book the payout first, or show the person the figures and send all four as payoutSalesSeen; other figures since are asked again. closing_get names them before (payoutSales); allow asks nothing. While an open year_close checklist run exists for the year, a call WITHOUT runId refuses year_close_in_progress (naming yearRunId): the run seals the year from its seal row, which calls close_year WITH its runId. A call with runId runs only for an open year_close run of this workspace for exactly this year whose year_sealed row is unblocked (not_found, run_abandoned, run_not_year_close, run_year_mismatch, prerequisite_open otherwise). Refuses year_rates_missing while a foreign-currency balance at the year end has no closing rate, naming the currencies (setting closing.year_missing_rates): under warn send missingRatesSeen with the currencies the person was shown, under refuse only a person can close the year with overrideMissingRates naming them and an optional overrideReason. A currency that went missing since is asked again. Both are recorded with the seal.',
    ctxSchema({ year: STR, idempotencyKey: STR, runId: STR, payoutSalesSeen: { type: 'object', properties: { events: { type: 'integer' }, amountMinor: { type: 'integer' }, others: { type: 'integer' }, othersAmountMinor: { type: 'integer' } }, required: ['events', 'amountMinor', 'others', 'othersAmountMinor'] }, missingRatesSeen: { type: 'array', items: STR }, overrideMissingRates: { type: 'array', items: STR }, overrideReason: STR }, ['year', 'idempotencyKey']),
    // The G22 §10.12 guard, then exactly the A03 close (`closeYearGuarded` in the checklist engine).
    (ctx, input) => closeYearGuarded(ctx, as(input)),
  ), (ctx, input) => prevalidateCloseYear(ctx, as(input))),
  withPrevalidate(ctxAction(
    'lock_period',
    'write:reversible:statutory',
    'Lock a month or year, soft or hard, with an optional reason. The seal reasons (vat_filed, year_close) are reserved and refused with reserved_lock_reason: a filed MWST period is sealed by vat_mark_filed and a fiscal year by close_year, never by a lock. On a month with a filed return the lock is kept beside the filing (ownLock) and closes the month to bookings without VAT as well. Refuses own_steps_open like close_month while a step of the company that holds a month it locks is open; the steps of the year itself hold only its seal (close_year).',
    ctxSchema({ period: STR, kind: STR, reason: STR, idempotencyKey: STR }, ['period', 'kind', 'idempotencyKey']),
    (ctx, input) => lockPeriodGuarded(ctx, as(input)),
  ), (ctx, input) => prevalidateCloseMonth(ctx, as(input))),
  ctxAction(
    'unlock_period',
    'write:reversible:statutory',
    'Unlock a period (a filing/year seal refuses). On a month with a filed return only the lock a person set on it comes off (stillLocked names the filing).',
    ctxSchema({ period: STR, idempotencyKey: STR }, ['period', 'idempotencyKey']),
    (ctx, input) => unlockPeriod(ctx, as(input)),
  ),
  ctxAction(
    'get_audit_log',
    'read',
    'Read the tamper-evident audit trail and its chain-verification status. An owner-word row about a Vorschlag with personnel data (A24 US-A24.15) the caller may not read carries ownerWordWithheld: <right> in place of the quoted sentence.',
    ctxSchema({ entityKind: STR, from: STR, to: STR }),
    // D209: an approval on the owner's word carries the owner's words beside its chain row.
    (ctx, input) => withOwnerWords(ctx, getAuditLog(ctx, as(input))),
  ),
  listPeriodLocksAction,

  // A05, MWST configuration and tax codes.
  ctxAction(
    'vat_seed_defaults',
    'write:correctable:internal',
    'Seed the default Swiss tax-code set (idempotent).',
    ctxSchema(),
    (ctx) => seedTaxCodes(ctx),
  ),
  withPrevalidate(ctxAction(
    'vat_configure',
    'write:correctable:statutory',
    'Configure VAT: method, timing, registration, VAT number, and the ESTV Bewilligung (asOf picks the statutory rate era). Once VAT is booked, a change of method or timing, or method none, answers vat_method_change_needs_day until it says its day (methodChange) or that the entry on record was wrong (methodCorrection: { reason, validFrom }, validFrom one of correctionStarts, kept with what it replaced): ask the person which. A filer holding several Saldosteuersätze maps each Tätigkeit to its Ertragskonten with saldoActivities, which is how MWSTV Art. 84 Abs. 3 books the Erträge separately per rate. Changing an approval that already governs posted turnover must say which it is: saldoGrant for a new ESTV Bewilligung from a given day, saldoCorrection to rewrite the open one. A change of method or timing is dated with methodChange: { validFrom }, a 01.01, the start of a Steuerperiode (MWSTG Art. 37 Abs. 4, Art. 39 Abs. 3). The one mid-year exception is MWSTV Art. 81 Abs. 2: Saldo to effektiv (timing may change too, Abs. 5) on the day the ESTV adjusted a Saldosteuersatz of this book, stated with basis: mwstv_81_2 on a day a saldoGrant took effect. Any other mid-year day refuses vat_method_change_not_period_start, naming what is unmet. A company that is not registered has method none: a method with registered: false refuses vat_method_without_registration (setting vat.method_without_registration).',
    ctxSchema(
      {
        method: STR,
        timing: STR,
        registered: BOOL,
        vatNumber: STR,
        saldoRates: { type: 'array', items: { type: 'object', properties: { rateBp: INT }, required: ['rateBp'] } },
        // A Tätigkeit points at a rate it must ALSO appear in `saldoRates`, and owns its Ertragskonten
        // by account NUMBER (the chart is what a person and an agent both name). Several Tätigkeiten
        // may share one Saldosteuersatz: MWSTV Art. 86 Abs. 3 says so, so `rateBp` is not unique here.
        saldoActivities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              activityId: STR,
              name: STR,
              rateBp: INT,
              activityCode: { type: ['string', 'null'], description: 'The five-character Tätigkeitscode of the ESTV, which the eCH-0217 file needs. Left out, the code on record stays; null removes it.' },
              accounts: { type: 'array', items: STR },
            },
            required: ['activityId', 'name', 'rateBp'],
          },
        },
        saldoGrant: { type: 'object', properties: { validFrom: STR }, required: ['validFrom'] },
        saldoCorrection: BOOL,
        methodChange: { type: 'object', properties: { validFrom: STR, basis: STR }, required: ['validFrom'] },
        methodCorrection: { type: 'object', properties: { reason: STR, validFrom: STR }, required: ['reason'] },
        asOf: STR,
        idempotencyKey: STR,
      },
      ['method', 'timing', 'registered', 'idempotencyKey'],
    ),
    (ctx, input) => configureVat(ctx, as(input)),
  ), (ctx, input) => prevalidateConfigureVat(ctx, as(input))),
  ctxAction(
    'vat_config',
    'read',
    'Read the current VAT configuration, including the Saldosteuersätze in force today, each Tätigkeit with the Ertragskonten mapped to it, the elected MWSTV Art. 88 Abs. 6 declaration basis, and how often the book files: filingRhythm { rhythm, validFrom } today, comingFilingRhythms [{ validFrom, rhythm }] for the changes recorded for later, and filingRhythmStarts, per rhythm the days it can start on from last year to next year (with replaces naming the next change). methodValidFrom: the day the method counts from when its change was dated, which can lie ahead. saldoLastApproved: the last Saldo approval, given while none is in force, to start a return to Saldo from. methodCorrections: every method that replaced another on its days, with its reason (null: it was taken back freely, before VAT was booked on them) and what it replaced. registrationOpen: true: the book has a method but nobody said that the company is registered; ask the person, then vat_configure.',
    ctxSchema(),
    (ctx) => getVatConfig(ctx),
  ),
  ctxAction(
    'vat_saldo_generations',
    'read',
    'The Bewilligungsverlauf: every ESTV Saldosteuersatz approval this workspace has recorded, oldest first, with the days each governed and the Tätigkeiten and Ertragskonten it carried. Under Saldo no rate is stamped on a journal line, so this history is the only evidence of what a filed period was computed with.',
    ctxSchema(),
    (ctx) => listSaldoGenerations(ctx),
  ),
  ctxAction(
    'vat_saldo_eligibility',
    'read',
    'The MWSTG Art. 37 Abs. 1 Saldo eligibility limits in force today (both halves of the cumulative test, era-scoped, boundary 1.1.2024) beside the measured steuerbarer Umsatz of one calendar year (Ziffer 299, computed by the same path as the Abrechnung). Never a verdict: eligibility turns on EXPECTED turnover (ESTV practice, MWST-Info 12) and on a tax-due half that needs a rate the ESTV has not granted yet, so this read compares and stops.',
    ctxSchema({ year: STR }),
    (ctx, input) => saldoEligibility(ctx, as(input)),
  ),
  ctxAction(
    'vat_saldo_declaration_basis',
    'write:reversible:statutory',
    'Elect, or withdraw, the MWSTV Art. 88 Abs. 6 simplification for one Steuerperiode: `highest_rate` declares the whole taxable turnover at the highest approved Saldosteuersatz on one Ziffer, `per_activity` restores the Abs. 1 split per Tätigkeit. It is voluntary and usually raises the tax due, so the engine never applies it on its own.',
    ctxSchema({ taxPeriod: STR, basis: STR, idempotencyKey: STR }, ['taxPeriod', 'basis', 'idempotencyKey']),
    (ctx, input) => setSaldoDeclarationBasis(ctx, as(input)),
  ),
  ctxAction(
    'vat_codes',
    'read',
    'List tax codes (active only by default). A code without tax carries paperWords { de, fr, it, en }, what TILL prints for it, and your own sentences as paperText when there are any.',
    ctxSchema({ includeArchived: BOOL }),
    (ctx, input) => listTaxCodesWithWords(ctx, as(input)),
  ),
  ctxAction(
    'vat_code_upsert',
    'write:correctable:internal',
    'Add or edit a tax code at the single tax enumeration point. A code of that name that stands with another kind, rate or box (a seeded one too) is only changed with ifExists: replace; without it the answer is tax_code_exists with what stands (setting vat.code_overwrite: refuse by default, replace changes without a question). The same code sent again goes through. label: absent keeps the name that stands, null or empty clears it. A box or a rate the official VAT form does not have for the kind answers tax_code_not_on_form with the ones it has (setting vat.code_check). validFrom (YYYY-MM-DD) is the first day the code counts: an earlier supply is not booked with it (vat.code_start_day); absent keeps what stands, null clears it. paperText { de, fr, it, en } is your own sentence on the paper for a code without tax (kind zero or exempt), one per language, at most 160 characters; it stands where TILL\'s own words stand, on every draft, offer and order document as it is drawn and on an invoice or Gutschrift issued from now on; an issued invoice or Gutschrift keeps what it said. A language without a sentence keeps TILL\'s words. Absent keeps what stands, an empty sentence clears that language, null clears all.',
    ctxSchema(
      { code: STR, kind: STR, rateBp: INT, formLine: STR, label: { type: ['string', 'null'] }, ifExists: { type: 'string', enum: ['refuse', 'replace'] }, validFrom: { type: ['string', 'null'] }, paperText: { type: ['object', 'null'], properties: { de: STR, fr: STR, it: STR, en: STR }, additionalProperties: false }, idempotencyKey: STR },
      ['code', 'kind', 'rateBp', 'formLine'],
    ),
    (ctx, input) => upsertTaxCode(ctx, as(input)),
  ),
  // A46 K2 (US-A46.91): the receiver's own map from a partner's VAT code to its input-tax code, in its own seat.
  ctxAction(
    'ic_vat_map_set',
    'write:correctable:internal',
    'Konzern-MWST-Zuordnung setzen (A46): in your own company, which of your input-tax codes applies to a VAT code of a partner company of your group: partnerCompanyId (another member), senderCode and senderRateBp (the partner\'s code and its rate in basis points, as its documents carry them; the map is keyed by both, never by the rate alone) and receiverCode (your tax code of kind input at the same rate; null goes back to the proposal by equal rate). A code you do not have refuses not_found, a code that is not input tax invalid_input (reason not_input_tax), another rate invalid_input (reason rate_differs, naming both rates), a company outside the group unknown_partner. Needs your group at group.depth intercompany or deeper. Every change is a new version; the same content writes nothing and answers unchanged: true. Idempotent on idempotencyKey.',
    ctxSchema(
      { partnerCompanyId: STR, senderCode: STR, senderRateBp: INT, receiverCode: { type: ['string', 'null'] }, idempotencyKey: STR },
      ['partnerCompanyId', 'senderCode', 'senderRateBp', 'idempotencyKey'],
    ),
    (ctx, input) => icVatMapSet(ctx, as(input), bookToday(ctx)),
  ),
  // A46 K3 (US-A46.3, .4, .98): the hand-over to a partner company, the sender's side and what either side reads of it.
  ctxAction(
    'ic_document_send',
    'write:correctable:internal',
    'Beleg der Partnerfirma übergeben (A46): put an issued invoice or credit note of your company into the inbox of the partner company it is addressed to. Issuing does this by itself while group.ic_mirror is draft; this verb is for a document issued before that, or before its contact was linked with ic_partner_set. The partner finds the item with its lines, VAT, payment reference and PDF; nothing is written or booked in its book. A document is there once: a second call answers the first item with alreadySent: true. Refuses unknown_partner when the contact is no linked member of your group on the issue day, invalid_state for a draft, a cancelled document, a credit note whose invoice was not handed over, a document issued before TILL froze its papers, or one whose VAT does not agree with its booking (reason vat_not_as_booked), contact_erased for the invoice of an erased customer, and permission_denied for the credit note of one unless a person who may export sends it. A rule cannot send. Way back: cancel the document (transition_document), which withdraws the item while the partner has not taken it.',
    ctxSchema({ documentId: STR, idempotencyKey: STR }, ['documentId', 'idempotencyKey']),
    (ctx, input) => icDocumentSend(ctx, as(input)),
  ),
  ctxAction(
    'ic_document_take',
    'write:correctable:internal',
    'Rechnung einer Partnerfirma übernehmen (A46): take an invoice that lies in your own inbox (ic_mirror_status direction received, state sent) into your Belegeingang. It becomes a draft with its PDF, amount, dates, payment reference, your contact for the partner and your default account and input VAT code where they are set; nothing is booked. Review it with get_capture and make the bill with capture_commit: amount, currency, dates and VAT are the sender\'s and refuse fixed_by_sender (does your book take the bill no more on the invoice day, a later billDate stands), account, cost centre and VAT code are yours. When the same PDF is already in your Belegeingang that draft is linked (linkedExisting: true). Did you enter the invoice by hand already, name that bill as vendorBillId (also needs the right to book): it stands for the item, nothing new is made, and the partner reads booked; its figures must be the sender\'s, and a bill with the number of another invoice of the partner asks first (possible_duplicate, confirmDuplicate: true). possibleDuplicateOf names bills that look like it (same number and sum): TILL never decides that by itself. billDiffers says which figure of a bill made earlier from the same PDF is not the sender\'s: correct the draft (it does not post until then), or void it, enter the right bill with create_vendor_bill and name it here as vendorBillId. A second call answers the first draft (alreadyTaken: true); after you discarded that draft a new one is made. From now on the sender can no longer cancel it by itself. Refuses already_booked, already_closed (sent back or cancelled) and invalid_state for a credit note (enter it with create_vendor_credit), or an item without its PDF. A PDF already filed on another record (filedOn: a bank line, an entry, an expense claim, a bill) leaves no draft: name its bill, or send it back; both ask possible_duplicate first when the paper lies elsewhere. Way back: ic_document_reject.',
    ctxSchema({ itemId: STR, vendorBillId: STR, confirmDuplicate: BOOL, idempotencyKey: STR }, ['itemId', 'idempotencyKey']),
    (ctx, input) => icDocumentTake(ctx, as(input)),
  ),
  ctxAction(
    'ic_document_reject',
    'write:final:internal',
    'Beleg einer Partnerfirma zurückweisen (A46): send an invoice or credit note of a partner company back, before or after you took it. Your own draft of it is discarded (never deleted) and the sender reads that it was sent back, with your reason: write nothing there that the partner company should not read. Refuses already_booked once the partner reads it as booked (ask it for a credit note) or while a wrong bill made from it lives (void that first), possible_duplicate when a bill with its number and sum is there that nobody named for it, or when its paper lies on another record of the book (filedOn) (confirmDuplicate: true sends it back all the same), already_closed when the sender cancelled it. It cannot be taken back: the sender issues a new document, which arrives as a new item.',
    ctxSchema({ itemId: STR, reason: STR, confirmDuplicate: BOOL, idempotencyKey: STR }, ['itemId', 'idempotencyKey']),
    (ctx, input) => icDocumentReject(ctx, as(input)),
  ),
  ctxAction(
    'ic_mirror_status',
    'read',
    'Belege zwischen Partnerfirmen (A46): the invoices and credit notes your company handed to partner companies of its group (direction sent) or that lie in its own inbox (direction received), newest first, each with its number, amount, partner company id and state: sent (waiting), taken, booked, rejected or cancelled. The state says how far the other side is, never its accounts or amounts; an item you took names your own draft (captureId). Filter by state; limit up to 200 (default 50); nextBefore goes into before for the next page.',
    ctxSchema({ direction: { type: 'string', enum: ['sent', 'received'] }, state: { type: 'string', enum: ['sent', 'taken', 'booked', 'rejected', 'cancelled'] }, limit: INT, before: STR }, ['direction']),
    (ctx, input) => icItems(ctx, as(input)),
  ),
  ctxAction(
    'ic_document_get',
    'read',
    'Beleg einer Partnerfirma lesen (A46): one item of ic_mirror_status by itemId and direction, with the document as it was sent (lines, VAT per code, sender, payment reference unchanged; a credit note names the item of its invoice) and its history (sent, receipt_taken, receipt_booked, reject with the reason, cancel). includePdf: true adds the PDF as pdfBase64. An item of other companies answers not_found.',
    ctxSchema({ itemId: STR, direction: { type: 'string', enum: ['sent', 'received'] }, includePdf: BOOL }, ['itemId', 'direction']),
    (ctx, input) => icDocumentGet(ctx, as(input)),
  ),
  ctxAction(
    'ic_vat_map_list',
    'read',
    'Konzern-MWST-Zuordnung lesen (A46): the rows in force of your own company\'s map from partner VAT codes to your input-tax codes, one per partner, sender code and rate. Reads only your own company. While your company is a member of a group at group.depth view or deeper, the answer also carries seat: the other members with their relation to you (holds, held, neither) and your own partner rows (ids only, never a name or a figure of another company), partnerOnLine (true when a booking may name a partner company on a Konzernkonto line, i.e. the group is at intercompany or deeper), plus the group id and its depth when you hold group.view in it; outside a group there is no seat key. While the group is switched off (group.depth off) there is no seat key either; a holder of group.view then reads groupOff: the group id and canSwitchOn (true for a person who holds group.managers and may set group.depth with group_setting_set).',
    ctxSchema({}, []),
    (ctx) => {
      // §4.1d: member ids, relations and the seat's own partner rows for any reader; the group id and depth only for
      // a holder of group.view (the right group_get needs), never beyond.
      const port = bindGroupPort(ctx.store);
      const today = bookToday(ctx);
      const seesGroup = (groupId: string) => grantHonoured(port, groupId, ctx.actor, 'group.view', false);
      const seat = seatGroupAnswer(ctx, today, seesGroup);
      // `group.depth` is a human-only key: a governed seat never may switch, whatever it holds.
      const mayManage = (groupId: string) => !isGovernedSeat(ctx.store, ctx.actor) && grantHonoured(port, groupId, ctx.actor, 'group.managers', false);
      const groupOff = seat === null ? seatGroupOffAnswer(ctx, today, seesGroup, mayManage) : null;
      return ok({ rows: icVatMapList(ctx), ...(seat === null ? {} : { seat }), ...(groupOff === null ? {} : { groupOff }) });
    },
  ),
  ctxAction(
    'vat_code_deactivate',
    'write:reversible:internal',
    'Archive a tax code (never deletes; a posted line always resolves its code). stillProposedBy names the accounts that still propose it: give each another code, a booking with the archived one is refused.',
    ctxSchema({ code: STR }, ['code']),
    (ctx, input) => deactivateTaxCode(ctx, as(input)),
  ),
  ctxAction(
    'vat_code_reactivate',
    'write:reversible:internal',
    'Reactivate an archived tax code, so it appears again on new documents. The exact mirror of vat_code_deactivate; posted lines never depended on the flag.',
    ctxSchema({ code: STR }, ['code']),
    (ctx, input) => reactivateTaxCode(ctx, as(input)),
  ),
  ctxAction(
    'account_set_tax_default',
    'write:reversible:internal',
    "Set (or clear) an account's default tax code.",
    ctxSchema({ accountId: STR, taxCode: STR }, ['accountId']),
    (ctx, input) => setAccountTaxDefault(ctx, as(input)),
  ),

  // A06, VAT on transactions. The ONLY new tool is this read-only preview; the write surface is the
  // per-line `tax` field on post_entry/issue_invoice/record_expense, which all call buildVatLines.
  // vat_preview runs the SAME computeLineTax the GUI readout uses: agent preview and human figure are
  // one code path, never two. Read-only, so it needs a parity case (test/api/parity.test.mjs), not a
  // conformance write scenario. The spec's `GET /api/vat/preview` is conceptual: the REST twin is the
  // generic action-name dispatcher (rest.ts handleRest), not a path router, covered by parity.
  ctxAction(
    'vat_preview',
    'read',
    'Preview a line VAT (net/tax/gross, ESTV form line, kind, deductibility) without posting.',
    ctxSchema(
      {
        amountMinor: INT,
        amountIsGross: BOOL,
        taxCode: STR,
        // D340 point 3 (bills-vat): the VAT a supplier's paper states, to see the figures a bill with it would book.
        statedTaxMinor: INT,
        // The Leistungsdatum, an ISO day (a full ISO timestamp names its day). The format is ALSO
        // enforced by the engine: a malformed date is a structured `invalid_date`, never silently
        // treated as absent (which would book the CURRENT rate for a mistyped historical date).
        supplyDate: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}(T.*)?$',
          description: 'Supply date (Leistungsdatum), ISO YYYY-MM-DD; picks the statutory rate era.',
        },
      },
      ['amountMinor'],
    ),
    (ctx, input) => computeLineTax(ctx, as(input)),
  ),

  // A07, the MWST-Abrechnung. Two reads and one write, and the write TRANSMITS NOTHING: there is no
  // ESTV submission API anywhere in public ESTV, eCH or vendor documentation. eCH-0217 is a file
  // FORMAT, not a transport, so the ceiling on this whole capability is a valid file handed to a
  // human who uploads it to the ePortal himself. `vat_mark_filed` records that he did, by applying
  // A03's hard lock; it is deliberately not nameable as an automation action, because the act it
  // records is irreversible with the tax authority.
  ctxAction(
    'vat_return',
    'read',
    'Compute the MWST-Abrechnung for a period: ESTV form lines with base/tax, the payable or credit, and the drill-down entry ids. Under effektiv, reconciled is true only when both comparisons with the books agree: Ziffer 399 with the movement on 2200 (reconciliation, bridge) and the input tax of the tax codes with the movement on 1170 and 1171 (inputTaxCheck: returnMinor, bookedMinor, driftMinor, kind match or open; roundingMinor is conversion rounding of coded bookings in another currency and no difference). Input tax booked without a tax code is in no Ziffer and opens inputTaxCheck; bridge speaks for 2200 alone. For exactly the days of a period that was marked as filed the form figures are the ones kept at filing (basis kept; kept names the row, its origin and day), whatever TILL would compute today: computed is the return of today, keptDifference the places where the two differ, and reconciled, reconciliation, bridge, settlement and inputTaxCheck hold the kept form against the books of today. Every other span is computed (basis computed), overSealed names the filed periods its days touch, and keptState says why a sealed span has no kept figures.',
    ctxSchema(
      {
        periodStart: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'First day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
        periodEnd: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Last day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
      },
      ['periodStart', 'periodEnd'],
    ),
    (ctx, input) => vatReturnFor(ctx, 'vat_return', { periodStart: (input as { periodStart: string }).periodStart, periodEnd: (input as { periodEnd: string }).periodEnd }),
  ),
  // The export, and the reason A07 has a primary action at all. It PRODUCES A FILE and transmits
  // nothing: `computeVatReturn`'s figures serialised as eCH-0217 v2.0.0 for a person to upload to
  // the ESTV ePortal himself. A read, because it writes nothing and must answer the same twice,
  // which is why `generationTime` comes off the injected clock rather than the wall clock.
  ctxAction(
    'vat_export_ech0217',
    'read',
    'Export the MWST-Abrechnung for a period as an eCH-0217 v2.0.0 XML file for upload to the ESTV ePortal. Produces a file and transmits nothing: there is no ESTV submission API.',
    ctxSchema(
      {
        periodStart: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'First day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
        periodEnd: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Last day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
        typeOfSubmission: {
          type: 'integer',
          enum: [1, 2, 3],
          description: 'eCH-0217 typeOfSubmission: 1 Ersteinreichung (default), 2 Korrekturabrechnung (the whole figures again, replacing the return sent before). 3 Jahresabstimmung is refused with annual_reconciliation_not_produced: it declares only the differences, which TILL does not produce yet.',
        },
        periodDeviationApproved: {
          type: 'boolean',
          description: 'true states that the ESTV sanctioned a period that is no whole quarter, half-year, month or year: the first or last period of the Steuerpflicht, a Schlussabrechnung, or the part of a switch year. Without it such a period answers period_length_not_statutory. Ask the person, never assume it.',
        },
      },
      ['periodStart', 'periodEnd'],
    ),
    (ctx, input) => exportVatReturnEch0217(ctx, as(input)),
  ),
  ctxAction(
    'vat_periods',
    'read',
    'List the statutory reporting periods of a year (quarterly under effektiv, semi-annual under Saldo, monthly YYYY-Mnn or annual YYYY-Y where vat_filing_rhythm_set recorded the grant of the ESTV) and whether each is filed. In a year the method switched under MWSTV Art. 81 Abs. 2 each method lists its periods inside its own era, and the part of a period the switch cut is listed under stubs (computed by dates, not sealed). Each period carries statutoryDueDate (the filing AND payment date by the workspace setting vat.due_rule), filingDueDate (the filing date in force: a later recorded ESTV extension, else the statutory date; the payment is never extended), interestFrom (default interest runs from the statutory date, Art. 87 MWSTG), extension and dueState; all derived when read, so a change of vat.due_rule applies to every open period at once. filedOn is the day a filed period was marked as filed (null while it is not; TILL never learns when the ESTV received it). recordId names the period as a record: attach the receipt of the ESTV with files_link { entityKind: vat_period, entityId: recordId }, read it back with files_list_linked; fileCount says how many files hang there. boxes, only while vat.entered_boxes is on and the period is not filed, lists the Ziffern vat_box_add takes for it. withPaid: true adds payment to every period: marked (somebody said it is paid, see vat_mark_paid; TILL never finds that out by itself), statement (its own mark: statementId, entryId, the sum the return had then, who and when), saidFor (the same with their period) instead of it when marks of other periods speak for its months (after another rhythm or method), restMinor when they speak for some of them only (the net sum less what was marked as paid; null when nobody can say it), asks (filed, ended and nobody said it), canMark (the period has ended) and olderUnmarked (the older filed periods nobody marked). registrationOpen: true: nobody said that this company is registered for VAT, so these due dates may not apply; ask the person, then vat_configure. Optional filters: filed, and a savedViewId.',
    ctxSchema({ year: { type: 'string', pattern: '^\\d{4}$', description: 'Calendar year, YYYY, from 1995 (the MWST era).' }, filed: BOOL, savedViewId: STR, withPaid: { type: 'boolean', description: 'true adds payment to every period: whether somebody marked it as paid, who and when.' } }),
    (ctx, input) => vatPeriodsWithPaid(ctx, as(input)),
  ),
  Object.assign(withPrevalidate(ctxAction(
    'vat_mark_filed',
    'write:final:statutory',
    'Record that a VAT period was filed with the ESTV, applying the A03 hard lock (reason vat_filed) to its months in one transaction: a month under a soft or an ordinary hard lock is upgraded to the seal, every month is read back, and the filing refuses filing_seal_not_held (and rolls back) unless each month holds the seal. Refuses period_not_ended (with periodEnd) until the last day of the period has passed. From then on the months refuse (period_locked, touchesVat names the line) every booking that touches VAT: a tax code, a VAT account, a turnover account and, for a company that settles on payments received (ist), a line on open customer or supplier items. The VAT settlement (vat_settlement_post) and close_year still book there. A booking without them, such as depreciation or an accrual, still passes, and so does the allowance for doubtful receivables (1109 against 3805, no other account, no tax code), until the year is closed; periods.vat_filed_lock = all locks those too. The period keeps the way its return showed reductions (reductionsLine, answered as kept; reductionsBaseMinor is their amount, 0 without any) whatever the setting says later; a period already filed keeps its own. Refuses reductions_line_needed, writing nothing, when reductionsLine is left out, the period holds a reduction, and its last recorded export and the setting vat.reductions_line name different ways: recorded and setting name each way with its ziffer200Minor and ziffer235Minor, compare them with the file that was sent. Only a filing period as vat_periods lists it for that year can be marked: any other label refuses not_a_filing_period, and a label touching a switch-year stub refuses switch_year_stub_not_modelled, sealing nothing. Transmits nothing.',
    ctxSchema(
      {
        period: {
          type: 'string',
          pattern: VAT_PERIOD_LABEL_PATTERN,
          description: 'Period label as vat_periods lists it, from 1995: YYYY-Qn (effektiv) or YYYY-Hn (Saldo); YYYY-Mnn or YYYY-Y where the ESTV granted it.',
        },
        reductionsLine: {
          type: 'string',
          enum: [...VAT_REDUCTIONS_LINES],
          description: 'How the return that was sent showed credit notes, cash discounts and losses: in_200 (deducted in Ziffer 200) or own_line (on Ziffer 235). Left out: the setting vat.reductions_line, unless the last recorded export of this period went out the other way; then the call is refused until you state it.',
        },
        idempotencyKey: STR,
      },
      ['period', 'idempotencyKey'],
    ),
    (ctx, input) => markVatPeriodFiled(ctx, as(input), 'filed'),
  ), (ctx, input) => prevalidateMarkVatPeriodFiled(ctx, as(input))), {
    completeDraft: {
      fields: ['reductionsLine'],
      settle: (ctx: WorkspaceContext, input: ActionInput) => settleReductionsLine(ctx, as(input)) as { input: ActionInput } | Result,
    },
  }),
  // r-due-extend (owner's pick, 12.12.2026): the ESTV grants an extension of the filing date; this RECORDS it
  // per period with an optional reason (D204), append-only and audited. It moves no filed
  // figure and no statutory date: `vat_periods` keeps the statutory date beside it, and default interest
  // runs from that date. Denied to automation rules (NOT_AUTOMATABLE leg b), dial family vat-file.
  ctxAction(
    'vat_due_extend',
    'write:reversible:statutory',
    'Record, change or remove an ESTV extension of one MWST period\'s filing date, with an optional reason (D204: never required; the ESTV decision, its date or reference). Append-only: every set, change and removal is a new row and an audit entry, nothing is edited. The extension covers the FILING only: the payment stays due on the statutory date (vatStatutoryDueDate under the workspace setting vat.due_rule, default earliest: the earlier of period end + 60 days and the month end of the second month) and default interest runs from it (Art. 87 MWSTG); vat_periods answers both. Refuses a date not after the statutory date (extension_not_later), a date that is not a real calendar day (invalid_input), a filed period (period_filed), removing when none is set (no_extension), and a key reused for a different request (idempotency_key_conflict). Answers statutoryDueDate, filingDueDate, interestFrom, extension and history. Transmits nothing: the extension itself is requested in the ESTV-Portal.',
    ctxSchema(
      {
        period: {
          type: 'string',
          pattern: VAT_PERIOD_LABEL_PATTERN,
          description: 'Period label as vat_periods lists it: YYYY-Qn (effektiv) or YYYY-Hn (Saldo); YYYY-Mnn or YYYY-Y where the ESTV granted it.',
        },
        extendedUntil: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'The extended filing date the ESTV granted, ISO YYYY-MM-DD, after the statutory date. Omit with remove.',
        },
        remove: { type: 'boolean', description: 'true takes the current extension away.' },
        reason: { type: 'string', description: 'Optional (D204, never required): why, e.g. the ESTV decision, its date or reference. At most 200 characters.' },
        idempotencyKey: STR,
      },
      ['period', 'idempotencyKey'],
    ),
    (ctx, input) => extendVatDueDate(ctx, as(input)),
  ),
  // A07 §3.1b: a reversal whose Leistung lies under another MWST method. Named by vat_period_checks, stated by a person.
  ctxAction(
    'state_reversal_method',
    'write:reversible:statutory',
    'State on which day a reversal reports when the Leistung it takes back lies under another MWST method than the reversal (named by vat_period_checks under reversalMethods, and by the refusal saldo_turnover_spans_rate_eras). answer supply_day: the rate and the Ziffer of that rate of the day of the Leistung, always on the form of the period the reversal is booked in, never taxed as under the method of then; reversal_day: those of the day of the reversal. A Saldo return taxes its turnover as one sum and cannot compute supply_day for it (supply_day_not_computable). No published rule of the ESTV was found for this case, so nothing is preselected and without a statement no figure changes: settle it with the Treuhänder and give the reason. withdraw true takes the statement back. Append-only; refused once the period is filed (period_filed). Answers the entry and the statement, never the text of the booking.',
    ctxSchema(
      // With what a story of `core/vat/across/` asks beside these (A05 §2b.4); nothing today.
      withAcrossInputs({
        entryId: { type: 'string', description: 'The reversal, as reversalMethods names it.' },
        answer: { type: 'string', enum: statementAnswers(), description: 'The day it reports on. Omit with withdraw.' },
        withdraw: { type: 'boolean', description: 'true takes the current statement back.' },
        reason: { type: 'string', description: 'Optional: why, e.g. what the Treuhänder or the ESTV said. At most 200 characters.' },
        idempotencyKey: STR,
      }),
      ['entryId', 'idempotencyKey'],
    ),
    (ctx, input) => stateReversalMethod(ctx, as(input)),
  ),
  // Owner, 23.12.2026: «Yes, one click». A person or an agent says it; TILL finds nothing out by itself.
  ctxAction(
    'vat_mark_paid',
    'write:reversible:statutory',
    'Mark a MWST period as paid because somebody says it is. Any period that has ended, filed in TILL or not, also one with nothing to pay or a credit. It books nothing and changes no filed figure; the period leaves the mwst_due tile. entryId may name the booking that paid it: the mark then ends when that booking is reversed. A mark speaks for its months: after another rhythm or method the periods of today that lie in it, or that its marks fill, are marked too. Without one it stands until it is taken back; TILL never matches a payment and does not notice when money comes back, so take the mark back then. older says the same for older periods in one statement, with the same booking. paid: false takes back every mark that speaks for this period, a longer one around it too (older names them); takeBack withdraws a whole statement by its statementId. Append-only: every statement and every withdrawal is an audited row. Refuses already_marked, not_marked, period_not_ended, not_a_filing_period, entry_not_found, entry_not_standing, statement_not_found, already_taken_back. An agent drafts it, a person approves; say it only after you looked at the bank or the books.',
    ctxSchema(
      {
        period: {
          type: 'string',
          pattern: VAT_PERIOD_LABEL_PATTERN,
          description: 'Period label as vat_periods lists it: YYYY-Qn, YYYY-Hn, YYYY-Mnn or YYYY-Y.',
        },
        paid: { type: 'boolean', description: 'Default true. false takes the mark of this period back.' },
        entryId: { type: 'string', description: 'Optional: the journal entry that paid it (or refunded a credit). Only with paid.' },
        older: { type: 'array', items: { type: 'string', pattern: VAT_PERIOD_LABEL_PATTERN }, description: 'Older periods that are paid too, for example olderUnmarked of this period. One that is marked already keeps its mark. Only with paid.' },
        takeBack: { type: 'string', description: 'The statementId to withdraw, with period, idempotencyKey and an optional reason only.' },
        reason: { type: 'string', description: 'Optional, never required. At most 200 characters.' },
        idempotencyKey: STR,
      },
      ['period', 'idempotencyKey'],
    ),
    (ctx, input) => markVatPaid(ctx, as(input)),
  ),
  // Gap chk-no-code: a person or an agent says it. TILL never concludes it from earlier bookings.
  withPrevalidate(ctxAction(
    'vat_no_code_state',
    'write:reversible:statutory',
    "Say that a cost booked without a MWST code has no MWST, so that the closing step, detect_anomalies and the review reason no_code stop asking. It books nothing, changes no entry and moves no figure of the return. scope entry (the default) answers for the costs of this one booking; scope supplier for one cost account of every booking, earlier and later, that the bank paid to the same printed name as this one (accountId when the booking has several costs without a code). Only say it when you know it: a cost that has MWST loses its input tax, a service from abroad owes Bezugsteuer; then correct the booking. Income is refused (income_needs_a_code): give it a code, one without tax if it has none. Refuses nothing_to_answer when the booking does not ask, already_stated with the statementIds, no_supplier when the bank printed no single name, not_a_cost when money came back. takeBack withdraws a statement and TILL asks again. The answer never names the supplier; vat_no_code_list does, for whoever may read the bank.",
    ctxSchema(
      {
        entryId: { type: 'string', description: 'The booking it is said on.' },
        scope: { type: 'string', enum: [...NO_CODE_SCOPES], description: 'entry (default): this booking. supplier: whom the bank paid, on one cost account.' },
        accountId: { type: 'string', description: 'Only with scope supplier: the cost account. Needed when the booking has several without a code.' },
        takeBack: { type: 'string', description: 'The statementId to withdraw, with idempotencyKey and an optional reason only.' },
        reason: { type: 'string', description: 'Optional, never required. At most 200 characters.' },
        idempotencyKey: STR,
      },
      ['idempotencyKey'],
    ),
    (ctx, input) => stateVatNoCode(ctx, as(input)),
  ), (ctx, input) => prevalidateVatNoCode(ctx, as(input))),
  ctxAction(
    'vat_no_code_list',
    'read',
    'Who said that a cost has no MWST (vat_no_code_state), the newest first: scope (entry, or supplier with its account and the name the bank printed; without read_sales, or where its text is withheld, supplier is null and supplierHidden true), the booking it was said on and whether it was reversed since, reason, by, who, at. Only what stands; takenBack: true also lists what was taken back, by whom and when. The bookings that still ask are in review_checks with the reason no_code.',
    ctxSchema({ takenBack: { type: 'boolean', description: 'Default false.' } }, []),
    (ctx, input) => listVatNoCode(ctx, as(input)),
  ),
  // r-check-belege, r-check-bank, r-all-rows (12.12.2026): the period's open work before filing, and one page of
  // a Ziffer's bookings with each booking's receipt count. A pure read over the return's own drill-down ids.
  ctxAction(
    'vat_period_checks',
    'read',
    'The open work of an MWST period before filing: the bookings the return draws on that have no receipt (count and entry ids; a file counts on the entry or on the record it was booked from: bill, invoice, bank line, payment, claim, asset; no file is needed where the bank statement is the voucher, nor, by the setting ledger.receipt_without_file, for an invoice or credit note issued in TILL, nor for a booking and its reversal inside the period; a reversal of a booking from another period needs what that booking needs, so one file on the first booking settles both), and the bank lines dated inside the period with no decision yet. With code (a Ziffer of vat_return) it also returns one page of that Ziffer\'s bookings (date, reference, text, receipt count), offset and limit (default 50, at most 200), optionally only those without a receipt. When the period\'s Abstimmung is open (effektiv, Ziffer 399 differs from the 2200 movement) difference lists the bookings behind it (date, reference, text, amountMinor, their sum is differenceMinor less unattributedMinor), at most 200 of total; null otherwise. inputDifference is the same list for the input tax: the bookings whose movement on 1170 or 1171 no Ziffer carries (input tax booked without a tax code); null when the tax codes and the two accounts agree. turnoverWithoutCode names turnover that is in no Ziffer: the bookings of the period on income accounts without a tax code that ask for one (the income part of what the checklist and detect_anomalies name as missing code; not before the liability, not when taken back up to the end of the period), each with amountMinor (its lines on income accounts without a code, credit positive, in the currency of the books); sumMinor and total count all of them, rows holds at most 200; null when there is none. Ziffer 200 is short by that sum until each is taken back and booked again with a code (reverse_entry dated inside the period, then the booking with its code; turnover without tax takes a code without tax, a statement that no code is needed does not answer income); it is a warning and blocks nothing. correctionsOnOppositeSide is one row for the period: the lines with a code on Ziffer 415 or 420 booked on the debit side, or with a code on Ziffer 410 on the credit side where the sum of the code in the booking is on that side too (count, sumMinor of the tagged lines in the currency of the books, at most 200 rows with taxCode, formLine and side); not a reversal, not a booking taken back up to the end of the period, not the Skonto, credit note or VAT correction of a bill that takes back the code of the bill, only where the input tax is deducted; null when there is none. The return keeps the sign of the ledger, so no figure is wrong: the row asks whether the side is meant (vat.correction_code_side). acrossChange lists bookings whose Leistung lies before a change of the MWST method or rate and that need a statement, checks further findings, each with an id; both are empty in this version. reductions says what Ziffer 235 would show (baseMinor) and the way vat_mark_filed keeps when you state none (reductionsLine), null with recorded and setting beside it when the last recorded export and the setting differ and you have to state it; reductions is null when the period holds no reduction or a month of it is filed. Of a period kept as filed the bookings are the ones of today, while difference and inputDifference hold the kept form against the books; keptDifference names where the kept form differs from the return of today, keptDifferenceMinor the tax of it. keptNotices names filed periods whose figures were first kept after a repair of the computation: compare them with the return that was filed.',
    ctxSchema(
      {
        periodStart: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'First day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
        periodEnd: {
          type: 'string',
          format: 'date',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Last day of the reported period, ISO YYYY-MM-DD (inclusive).',
        },
        code: { type: 'string', description: 'A Ziffer of vat_return (e.g. 303, 400): returns one page of its bookings.' },
        offset: { type: 'integer', minimum: 0, description: 'The first booking of the page, from 0.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Bookings per page, default 50.' },
        withoutReceiptOnly: { type: 'boolean', description: 'true pages only the bookings without a receipt.' },
      },
      ['periodStart', 'periodEnd'],
    ),
    (ctx, input) => vatPeriodChecks(ctx, as(input)),
  ),
  ...vatReturnActions({ ctxAction, ctxSchema, STR }),

  // A09, contacts & items (invoicing-lite master data).
  withPrevalidate(ctxAction(
    'create_contact',
    'write:correctable:internal',
    'Create a customer/vendor contact. paymentTermsDays is its own Zahlungsfrist in days: omit it and its documents fall due after the workspace default (update_company_profile), 0 means due immediately. paymentTermsRule counts those days from the end of the month (Zahlbar per Monatsende). requiresReference true asks for the customer\'s reference on their invoices, false never does, left out the company decides (invoices.reference_required, refused setting_off while that is off). templateId copies the values of a template (contact_templates): what you state wins, null included, and days you state take no rule from it; the answer names the template and the fields it filled (template.applied), and template.skipped any value that can no longer be used. Without templateId a new customer takes the template contacts.default_template names, if any; templateId null says none this time.',
    ctxSchema({ ...CONTACT_FIELDS, paymentTermsDays: { type: ['integer', 'null'] }, kind: STR, companyContactId: STR, roles: { type: 'array', items: STR }, segments: { type: 'array', items: STR }, lang: STR, ledgerGroundingEnabled: BOOL, requiresReference: BOOL, description: STR, templateId: { type: ['string', 'null'] }, customFields: CUSTOM_FIELDS, idempotencyKey: STR }, ['partyRole']),
    (ctx, input) => creatingWithOwnFields(ctx, 'contact', 'create_contact', input, () => createContactVerb(ctx, as(input))),
  ), (ctx, input) => ownFieldsRefusal(ctx, 'contact', 'create_contact', input)),
  withPrevalidate(ctxAction(
    'update_contact',
    'write:reversible:internal',
    'Update a contact from a patch. patch.paymentTermsDays null clears its own Zahlungsfrist back to the workspace default; 0 means due immediately; patch.paymentTermsRule says how the days are counted. patch.requiresReference: true asks for the customer\'s reference on their invoices, false never does, null follows the company (invoices.reference_required). The address is one value: what you send replaces all of it, {} clears it. expected (optional) holds the values you saw, by the field names get_contact answers (null for none): when one of them holds another value now, and not the one this patch writes, the call is refused value_changed with changed [{ field, expected, now }] and writes nothing. Read the contact again, then decide. An erased contact is refused contact_erased. attempt (optional) numbers the sends under one idempotencyKey: once one of them is written, another number is refused idempotency_key_conflict, so a copy that arrives late writes nothing.',
    ctxSchema({ contactId: STR, patch: { type: 'object', properties: { ...CONTACT_FIELDS, ...CONTACT_PATCH_EXTRA } }, expected: CONTACT_EXPECTED, attempt: INT }, ['contactId', 'patch']),
    (ctx, input) => updateContact(ctx, as(input)),
  ), (ctx, input) => (keySpent(ctx, 'update_contact', input.idempotencyKey) ? undefined : updateContactProblem(ctx, as(input)) ?? undefined)),
  ctxAction(
    'archive_contact',
    'write:reversible:internal',
    'Archive a contact (soft).',
    ctxSchema({ contactId: STR }, ['contactId']),
    (ctx, input) => archiveContact(ctx, as(input)),
  ),
  ctxAction(
    'unarchive_contact',
    'write:reversible:internal',
    'Reactivate a soft-archived contact (idempotent).',
    ctxSchema({ contactId: STR }, ['contactId']),
    (ctx, input) => unarchiveContact(ctx, as(input)),
  ),
  ctxAction(
    'get_contact',
    'read',
    'Read a contact. mergedFrom names the id you asked for when it was merged into this one; erased is true for an anonymised contact.',
    ctxSchema({ contactId: STR }, ['contactId']),
    (ctx, input) => getContact(ctx, as(input)),
  ),
  ctxAction(
    'list_contacts',
    'read',
    'List contacts, filtered by query or party role. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
    // N01 (the schema survey): `kind`, `segment` and `role` are filters `listContacts` applies and the
    // Studio sends; they were missing here.
    ctxSchema({ query: STR, partyRole: STR, includeArchived: BOOL, kind: STR, segment: STR, role: STR, savedViewId: STR }),
    (ctx, input) => listContacts(ctx, as(input)),
  ),
  ctxAction(
    'create_item',
    'write:reversible:internal',
    'Create an invoicing item (a reusable line default). currency is what defaultUnitPriceMinor is in (default: the company\'s); costPriceMinor is always in the company\'s own currency. expenseAccountId (an account id) and purchaseTaxCode are what a PURCHASE line of the item starts with, on an order and on a bill (setting items.purchase_line.fill): the account must be an unarchived expense or asset account a bill may book to (invalid_purchase_account, account_archived; the stock valuation\'s own account on a stock item is purchase_account_is_inventory), the code an active input or reverse-charge code, never an import code, which belongs on the customs document (unknown_tax_code, tax_code_wrong_direction, tax_code_inactive). Empty: purchase lines are filled without them. Without a sku it takes the next number of its range while items.number.auto is on (item_number_ranges shows it); autoNumber: false leaves it without one.',
    // N01 (the schema survey): `variantOfId` is a create-only field (`ItemPatch` has none).
    ctxSchema({ ...ITEM_FIELDS, variantOfId: STR, autoNumber: BOOL, idempotencyKey: STR }, ['name', 'defaultUnitPriceMinor']),
    (ctx, input) => createItem(ctx, as(input)),
  ),
  withPrevalidate(ctxAction(
    'update_item',
    'write:reversible:internal',
    'Update an item from a patch. patch.costPriceMinor is always in the company\'s own currency, whatever the item is sold in. patch.expenseAccountId and patch.purchaseTaxCode set what a new purchase line of the item starts with (null clears), held to the same checks as on create_item; lines, orders and bills that exist keep what they say. The main unit (unit) of an item that has one cannot change while stock, stock movements, open documents, its own further units, a supplier price per purchase unit or a set count in it: main_unit_in_use, with heldBy naming each kind and its count. expected (optional) holds the values you saw, by the field names get_item answers (null for none), also of fields the patch leaves alone, such as the currency beside a price: when one of them holds another value now, and not the one this patch writes, the call is refused value_changed with changed [{ field, expected, now }] and writes nothing. Read the item again, then decide.',
    ctxSchema({ itemId: STR, patch: { type: 'object', properties: { ...ITEM_FIELDS, ...ITEM_G1_PATCH_FIELDS } }, expected: ITEM_EXPECTED }, ['itemId', 'patch']),
    (ctx, input) => updateItem(ctx, as(input)),
  ), (ctx, input) => (keySpent(ctx, 'update_item', input.idempotencyKey) ? undefined : updateItemExpectedProblem(ctx, as(input)) ?? undefined)),
  ctxAction(
    'archive_item',
    'write:reversible:internal',
    'Archive an item (soft).',
    ctxSchema({ itemId: STR }, ['itemId']),
    (ctx, input) => archiveItem(ctx, as(input)),
  ),
  ctxAction(
    'unarchive_item',
    'write:reversible:internal',
    'Reactivate a soft-archived item (idempotent).',
    ctxSchema({ itemId: STR }, ['itemId']),
    (ctx, input) => unarchiveItem(ctx, as(input)),
  ),
  ctxAction(
    'get_item',
    'read',
    'Read an item.',
    ctxSchema({ itemId: STR }, ['itemId']),
    (ctx, input) => getItem(ctx, as(input)),
  ),
  ctxAction(
    'list_items',
    'read',
    'List items, filtered by query (name or Artikelnummer). D00 US-D00.22: kind, categoryId, status (active | draft | archived; set, it decides archived rows and includeArchived is ignored), taxCode, revenueAccountId, missing (tax_code | revenue_account: the items that would invoice without VAT or without a revenue account), priceMinMinor and priceMaxMinor (inclusive, integer Rappen), sort (name default | sku | price | price_desc). savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
    ctxSchema({
      query: STR,
      includeArchived: BOOL,
      savedViewId: STR,
      kind: STR,
      categoryId: STR,
      status: STR,
      taxCode: STR,
      revenueAccountId: STR,
      missing: STR,
      priceMinMinor: INT,
      priceMaxMinor: INT,
      sort: STR,
    }),
    (ctx, input) => listItems(ctx, as(input)),
  ),

  // D12's `list_workspaces` sat inline here (appended after A09) until A23 took ownership of the
  // workspace roster and migrated it into `./workspace-actions.ts`, spread in with its three
  // siblings near the end of this list. A tool's position is part of its history, not its meaning.

  // A10, document lifecycle (the shared quote/order/invoice/credit_note state machine). Appended at
  // the end because the list is append-only. issue/send/cancel are all `transition_document`; posting
  // on issue is delegated to A11/A13 through the engine's poster seam.
  ctxAction(
    'create_document',
    'write:reversible:internal',
    "Create a document draft (quote, order, invoice, or credit note) with positions. Without currency the draft takes the contact's own currency (setting contacts.document_currency: contact, the default) or the base currency (base); a named currency always wins. A merged contact refuses contact_merged naming survivorId; an archived contact refuses contact_archived (warning: true) unless overrideReason is given, which is recorded on the contact's timeline and the audit trail and answered as warnings [contact_archived]. A quote, order or invoice for a customer who is blocked, paused or no longer active is refused the same way (customer_blocked, customer_inactive, customer_paused), and one who is late or over the credit limit when contacts.late_notice or contacts.limit_notice is reason (on warn it is told in warnings): reasons names every one that holds, contacts_standing answers it beforehand.",
    CREATE_DOCUMENT_INPUT,
    (ctx, input) => withNestedFieldSetting(ctx, 'create_document', CREATE_DOCUMENT_INPUT, input, () => creatingWithOwnFields(ctx, 'document', 'create_document', input, () => createDocument(ctx, as(input), { follows: true }))),
  ),
  ctxAction(
    'update_document',
    'write:reversible:internal',
    'Patch a draft document (draft-only; an issued document is immutable and corrected by reversal). A Mandat (B04) draft refuses a patch of lines, currency, contactId or supplyDate with mandate_invoice (its retainer draws and time entries point at its lines); notes and dueDate stay patchable. A calculated price is asked again when its quantity, unit, date, currency or customer changes (setting documents.reprice_lines; repriced names each line, priceKept one whose price could not be asked again): send the old price back with the line id and it follows, send another and it is yours. With another unit a price from a source is converted (priceConverted, warning price_rounded); a typed one stays (warning price_kept). Lines are sent whole: send the id of every line that stays and id null for a new one. A save that leaves open which line bills the hours, the order or the price agreed in a quote refuses line_ids_needed and names them (for the quote alone, setting documents.quote_line_without_id = allow stores new lines and answers warnings quote_line_left). To change one thing, document_edit is shorter and keeps what others changed.',
    UPDATE_DOCUMENT_INPUT,
    (ctx, input) =>
      // The top level stays fixed (US-A10.31); a field inside a line follows `mcp.unknown_nested_fields` (US-A11.39).
      lineFieldRefusal('update_document', UPDATE_DOCUMENT_INPUT, input) ??
      withNestedFieldSetting(ctx, 'update_document', UPDATE_DOCUMENT_INPUT, input, () => updateDocument(ctx, as(input))),
  ),
  ctxAction(
    'transition_document',
    'write:correctable:books',
    'Advance a document (issue, send, accept, decline, confirm, cancel); issuing an invoice posts via the delegate. Issuing an invoice asks what issue_invoice asks (overrideReason answers); issue_preview shows the booking first. Accepting a quote is quotes_accept: an expired quote refuses quote_expired, the acceptance is stamped, and the customer link is spent. A Mandat (B04) invoice, draft or issued, is neither deleted nor cancelled: it refuses mandate_invoice_locked with the correction path (issue it, then a credit note, plus a manual invoice when more is owed), before any write. A document another session moved since this call read it is refused status_changed (expected, current, to) and nothing is written: read it again and decide on its current status. Inside an automation rule firing, cancelling an issued invoice or credit note follows the person-only setting automation.cancel_posted: refuse (default) answers posted_cancel_not_automatable; propose cancels nothing and answers drafted:true with the actionId of a Vorschlag a person releases (approve_drafted_action), and only the release posts the reversal; allow cancels. A release replays the cancel with expectStatus and expectSettledMinor, the status and the amount settled that the rule saw: an invoice that moved since (a payment, a cancel) refuses status_changed, reverses nothing and stays in the inbox; any caller may state them.',
    ctxSchema({ documentId: STR, to: STR, idempotencyKey: STR, overrideReason: STR, overrideCustomer: OVERRIDE_CUSTOMER, expectStatus: STR, expectSettledMinor: INT, expectVersion: EXPECT_VERSION, draftAccount: DRAFT_ACCOUNT }, ['documentId', 'to']),
    // A quote's `accepted` edge is `acceptQuote` (expiry, accepted_by, token spend): critic B1.
    (ctx, input) => (input.to === 'issued' ? documentWaitsForFields(ctx, input.documentId) : undefined) ?? transitionDocumentVerb(ctx, as(input)),
  ),
  ctxAction(
    'convert_document',
    'write:correctable:internal',
    'Convert an accepted quote to an order or invoice (or a confirmed order to an invoice), linking the source. A quote converts its required lines plus the picked options, or only the listed positions (unknown_position, option_not_picked, no_lines). The same conversion again returns its target; any other conversion of a converted source, or of a quote that became a sales order, is refused (already_converted, naming the target and its status; the way out is duplicate_document).',
    ctxSchema({ documentId: STR, toType: STR, positions: { type: 'array', items: INT }, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['documentId', 'toType']),
    (ctx, input) => fieldAnswerForReader(ctx, 'convert_document', convertDocument(ctx, as(input))),
  ),
  ctxAction(
    'get_document',
    'read',
    "Read a document with its positions and status trail. An issued invoice also carries `snapshot`, what it was issued with (debtor, creditor, the account it is paid into, the language); null with legacyLive for one issued before the freeze. So does a quote from the day it is sent. A draft reads what document_edit edits: rows (every row of the table in order, lines and parts), parts, title, reference, intro, outro, and per line priceOpen, priceOrigin (calculated, typed, source) and source (what it bills: kind, id, number, openMilli). Include 'qr' and/or 'pdf' to attach the Swiss QR-bill payload and the PDF as issued (A11, D14). A cancelled invoice has no QR-bill any more (document_cancelled) and its PDF says Storniert, with the payment part struck through; 'pdf_as_issued' attaches the unmarked paper as it went out (pdfAsIssued).",
    ctxSchema(
      {
        documentId: STR,
        include: { type: 'array', items: STR, description: 'qr, pdf, pdf_current (an issued invoice or credit note drawn with the title and reference as changed after its issue, marked with that day; answers pdfCurrent)' },
      },
      ['documentId'],
    ),
    (ctx, input) => getDocumentWithIncludes(ctx, input),
  ),
  ctxAction(
    'list_documents',
    'read',
    'List documents, filtered by type, status, contact, credited invoice (A13: the credit notes of invoice X), or date range. An offer carries validUntil and expired: a sent one whose last day has passed is over even while its stored status, which the status filter compares, still says sent. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here, so an explicit one always wins.',
    ctxSchema({ type: STR, status: STR, contactId: STR, creditedDocumentId: STR, from: STR, to: STR, savedViewId: STR }),
    (ctx, input) => listDocuments(ctx, as(input)),
  ),

  // A11, invoice: the ONLY two invoice-named tools (D14). Create/edit/read/list ride A10's generic
  // document tools; there is no create_invoice. issue_invoice posts through A11's onIssue delegate;
  // send_invoice is the outbound channel, P8-gated (draft_by_default). Appended at the end because the
  // list is append-only.
  ctxAction(
    'issue_invoice',
    'write:correctable:books',
    'Issue a draft invoice: assign the gap-free number, post the balanced VAT entry (A10 onIssue delegate), and attach the QR-bill summary. An invoice made from a sales order refuses exceeds_order when a line bills more than its order line still allows, and order_line_differs when a line has another price or VAT code than its order line, or bills another item (its item_id differs from the order line item), unless overrideReason says why (audited). The price is compared in the unit of the invoice line: the order price rounded into it passes and is named in warnings (price_rounded), one that rounds to 0.00 asks. An invoice made from a quote asks the same for another price or currency than the quote (deviations with lineId and agreedOn; documents.agreed_price_differs: reason or warn). A shipping or packing part priced only by the Rappen rounding of its exact split is exempt from the price check and audited; its VAT code is still checked. An invoice that shows VAT without your own VAT number is issued with the warning vat_number_missing, or refused needs_vat_number when invoices.issue_without_vat_number is refuse; update_company_profile { mwstNo } fills it in. What the company asks before an invoice goes out is asked here too, each by its own setting: due_before_issue and supply_date_far (invoices.date_check), possible_duplicate (invoices.duplicate_check), reference_missing (invoices.reference_required), cost_centre_missing (invoices.cost_centre_required), price_change_unexplained (documents.price_change_reason). off asks nothing; warn issues and names it in warnings; reason, where the setting has it, refuses with every open question in questions until overrideReason answers them (one reason for all, audited and kept in document_history); refuse takes no reason. issue_preview shows them and the booking beforehand.',
    ctxSchema({ invoiceId: STR, idempotencyKey: STR, overrideReason: STR, overrideCustomer: OVERRIDE_CUSTOMER, expectVersion: EXPECT_VERSION, draftAccount: DRAFT_ACCOUNT }, ['invoiceId']),
    // The recurring tick issues under its own day (`ISSUE_DAY`, no outside input carries it): what TILL makes never waits.
    (ctx, input) => (ISSUE_DAY in input ? undefined : documentWaitsForFields(ctx, input.invoiceId)) ?? issueInvoice(ctx, as(input)),
  ),
  ctxAction(
    'issue_preview',
    'read',
    'Zeig die Buchung, bevor die Rechnung ausgestellt wird (A11 US-A11.35): what issuing this draft invoice or credit note would book, answered by the real issue in a transaction that is always rolled back. entry has date, description and per line account with accountNumber and accountName, debit, credit, cost centre, taxCode with its base and amount, currency, and baseDebit and baseCredit in the currency of the books; beside it the number it would get (the next one now), issueDate, dueDate, warnings as the issue would answer them, and refusals. issuable is false when a refusal stands: the questions a reason passes (due_before_issue, supply_date_far, possible_duplicate, reference_missing, cost_centre_missing, price_change_unexplained, order_line_differs, and customer_blocked or customer_over_limit with overrideCustomer) a compulsory own field that is empty (own_fields_missing) and containers left behind (containers_missing, container_fill adds them) still show the entry, any other refusal (period_locked, needs_fx_rate, needs_customer) leaves entry null. Send overrideReason to see it as it would go out with that reason. Takes no number, books and stores nothing. Refused: not_a_draft (get_entry reads the booked one), nothing_to_book for a quote or an order.',
    ctxSchema({ documentId: STR, overrideReason: STR, overrideCustomer: OVERRIDE_CUSTOMER, draftAccount: DRAFT_ACCOUNT }, ['documentId']),
    (ctx, input) => issuePreview(ctx, as(input)),
  ),
  ctxAction(
    'send_invoice',
    'write:final:outbound',
    'Send an issued invoice by email (attaches the PDF frozen at issue, transitions to sent). Outbound step is P8-gated: pass confirmed=true or enable the workspace dial. An invoice issued without a payment part is refused (needs_qr_bill) unless withoutPaymentPartReason says why it goes anyway (audited).',
    ctxSchema({ invoiceId: STR, email: STR, confirmed: BOOL, idempotencyKey: STR, withoutPaymentPartReason: STR }, ['invoiceId']),
    (ctx, input) => sendInvoice(ctx, as(input)),
  ),

  // A13, credit notes: the ONLY two credit-note-named tools (D14 parity with A11). Create derives a
  // DRAFT from an issued invoice (full, by positions, or by an apportioned net amount); issue posts
  // the mirror entry through A13's onIssue delegate. Read/list/PDF ride get_document
  // (include:['pdf']) and list_documents(type:'credit_note', creditedDocumentId?). Cancellation is
  // A10's shared transition_document. Placed beside its capability rather than at the bottom.
  ctxAction(
    'create_credit_note',
    'write:reversible:internal',
    'Draft a Gutschrift against an issued invoice: full, selected positions (reduced quantities), or a net amount apportioned over the remaining line nets. Always a draft; issuing is a separate, confirmed step (P8). On an invoice made from a sales order, orderEffect says what became of the goods: none (a price reduction, the order stays billed), bill_again (the invoice was wrong: once the Gutschrift is issued, what it credits is billable on the order again) or goods_back (the customer sent them back: nothing is billed or accrued again, the order line answers returnedQty; the stock is booked in on its own). Not named: the setting sales_orders.credit_effect decides (none by default; ask refuses order_effect_required). lines[n].soLineId frees that one order line, as bill_again does. More than was delivered cannot come back (exceeds_delivered). An invoice taken over from another program (origin migrated) can be credited in the base currency under agreed consideration. It asks vatReported: how its VAT was reported to the ESTV before TILL: as_invoiced (the VAT that stands on it), none (not reported), or saldo with vatReportedSaldoRateBp (620 is 6.2 %). Ask the person or read the old VAT return; never assume it, and never try answers until one fits. TILL posts a trial, compares the answer with what its own VAT return would give back, and drafts only when they agree (the trial needs the right to post). revenueAccountId names the account it was booked to there, else invoices.default_revenue_account; the answer takenOver says which was taken, how the VAT was reported, who said so and how much is given back. What it cannot do is refused invoice_not_creditable with reason and hint (the way on). A field it does not have is refused unknown_field, on a line too, and nothing is drafted.',
    CREATE_CREDIT_NOTE_INPUT,
    // A dropped field credits more than the caller meant: every unit of a line, or the whole invoice.
    (ctx, input) =>
      lineFieldRefusal('create_credit_note', CREATE_CREDIT_NOTE_INPUT, input, { sent: input.lines, schema: CREDIT_NOTE_LINES, readFields: [] }) ?? createCreditNote(ctx, as(input)),
  ),
  ctxAction(
    'issue_credit_note',
    'write:correctable:books',
    'Issue a drafted Gutschrift: assign the gap-free G-number and post the mirror entry (debit revenue and output VAT, credit 1100 Debitoren) dated today, closing against the invoice per rate class (D67/D71).',
    ctxSchema({ creditNoteId: STR, idempotencyKey: STR, expectVersion: EXPECT_VERSION }, ['creditNoteId', 'idempotencyKey']),
    (ctx, input) => issueCreditNote(ctx, as(input)),
  ),

  // A32, eBill issuing. The five verbs (config pair + prepare/transmit/status), defined in
  // `./ebill-actions.ts` and spread in as one line, the shape §H-FX established, so concurrent appends
  // to this append-only list collide over a line rather than a block. Packages an issued A11 invoice
  // as an outward-facing eBill payload (OP4, cloud-tier transmit); posts nothing (P3 by absence).
  ...ebillActions({ ctxAction, ctxSchema, STR, BOOL }),

  // A33, EBICS bank channel. The five verbs (connect/sync/transmit/disconnect + the status read),
  // defined in `./ebics-actions.ts` and spread in as one line, the same shape §H-FX established, so
  // concurrent appends to this append-only list collide over a line rather than a block. The local
  // EBICS client is OSS-core (D29): it uploads A18 pain.001 batches (P8-gated, WITHOUT the signature
  // flag, so the bank authorizes) and pulls camt.053/054 + pain.002 into A20. Posts nothing (P3 by
  // delegation): statements enter only through A20's import, and nothing here marks anything paid.
  ...ebicsActions({ ctxAction, ctxSchema, STR, BOOL, INT }),

  // A22 / §H-FX, the exchange-rate verbs. Defined in `./fx-actions.ts` and spread in as one line, so
  // several agents appending to this append-only list at once collide over a line rather than a
  // block. The helpers are passed in rather than imported there, which keeps the module graph acyclic.
  ...fxActions({ ctxAction, ctxSchema, withPrevalidate, STR }),

  // A38, Abgrenzungen und Rückstellungen. Defined in `./accrual-actions.ts` (N2's block on top, N3's
  // settlement block below its seam) and spread in as one line, the A22 shape. `accrual` and
  // `provision` as journal sources are deliberately NOT in POST_ENTRY_SOURCES: only the accrual pair
  // and the provision verbs write them.
  ...accrualActions({ ctxAction, ctxSchema, STR, INT }),
  // The MWST-Saldierung and the annual reconciliation (two writes on `post`, three reads on
  // `read_books`), the bottom block of the same file; `vat_settlement` as a journal source is likewise
  // NOT in POST_ENTRY_SOURCES: only `vat_settlement_post` may write one, under the §H-PERIOD carve-out
  // of A38 §4.6.
  ...vatSettlementActions({ ctxAction, ctxSchema, STR, INT }),

  // A14, payments and matching: the settlement half of the money path. Defined in
  // `./payment-actions.ts` and spread in as one line, the same shape §H-FX established, so
  // concurrent appends to this append-only list collide over a line rather than a block. (The
  // identical `a14PaymentActions` const above exists ONLY to derive the reserved money-path NAMES
  // for G02; it is a throwaway sibling, never the live objects, so this stays the inline call form
  // the orientation/contract generators parse.)
  ...paymentActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT }),

  // A16, Debitoren: the OP-Liste, its aging buckets, and the reconciliation to 1100. Defined in
  // `./debtor-actions.ts` and spread in as one line, the same shape §H-FX and A14 established.
  ...debtorActions({ ctxAction, ctxSchema, STR }),
  // D344 part 2: more time on an invoice (US-A16.22), one reminder changed before it goes out (US-A15.33),
  // an amount the customer held back (US-A16.23).
  ...receivableCaseActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),
  // A19, the bank-account register: the anchor A18/A20/A21/A22 hang their own tables off. Defined
  // in `./bank-actions.ts` and spread in as one line, the same shape §H-FX and A14 established.
  ...bankActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // A08, the financial statements: Saldenbilanz, Bilanz, Erfolgsrechnung, Kontoblatt and the local
  // export. Five READS and no write, so nothing here owes a conformance scenario. Defined in
  // `./report-actions.ts` and spread in as one line, the same shape §H-FX, A14, A16 and A19 use.
  ...reportActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // A04, opening balances: the position every statement above it is measured from. Defined in
  // `./opening-actions.ts` and spread in as one line, the same shape §H-FX and A14 established.
  ...openingActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),

  // G08, feedback and diagnostics. Same one-line spread the FX and payment verbs use, for the same
  // reason: this list is append-only and several agents append to it at once.
  ...supportActions({ ctxAction, ctxSchema, STR, BOOL }),

  // A24, access control. Same one-line spread, and `depsSchema`/`depsAction` ride along because
  // `accept_invite` is pre-workspace: the accepter is not a member yet.
  ...permissionActions({ ctxAction, depsAction, ctxSchema, depsSchema, withPrevalidate, STR, INT }),

  // G00, the customization framework. The four tools A09, A10, A11 and A14 have been naming in their
  // own §5 tables while `PENDING_TOOLS` held the place become real on this line.
  ...customizationActions({ ctxAction, ctxSchema, STR, BOOL, INT }),

  // G05, document templates: presentation only, around content the consuming capability computed.
  ...documentTemplateActions({ ctxAction, ctxSchema, STR, BOOL }),

  // G05, dispatch texts and the cross-document send log (the §10 / D29 amendment). The three tools
  // `PENDING_TOOLS` held the place for become real on this line; the send verbs themselves are
  // untouched and merely append log rows through the shared `recordDispatch` delegate.
  ...dispatchActions({ ctxAction, ctxSchema, STR }),

  // G01, automation rules. The one capability whose verbs can cause another verb to run, which is why
  // `invokerFor` rides along: it is the only route from an engine module back into this dispatch, and
  // it is the reason G01 needs no write path of its own.
  ...automationActions({ ctxAction, ctxSchema, invokerFor: automationInvokerFor, STR, BOOL, INT }),

  // D00, the products/items master's NEW verbs (delete_item, the category tree, the price lists and
  // the resolver). Defined in `./item-actions.ts` and spread in as one line; the item CRUD itself
  // stays on A09's create_item/update_item, extended through the additionalProperties boundary.
  ...itemActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),

  // C00, the contacts / CRM verbs (tag, activity log + timeline, merge, import, anonymise). A09's
  // contact CRUD is extended in place, so only C00's genuinely new surface is spread in here, the
  // same one-line shape §H-FX and G00 use.
  ...contactActions({ ctxAction, ctxSchema, withPrevalidate, STR }),

  // E03, tasks & reminders. The cross-entity to-do spine: five lifecycle writes, the queue read,
  // and tasks_reminders_due, the ONE reminder-trigger surface C01/A16/G06 poll. Defined in
  // `./task-actions.ts` and spread in as one line, the same shape C00 and E00 use.
  ...taskActions({ ctxAction, ctxSchema, STR, BOOL }),

  // G06, notifications & inbox. The ONE delivery surface: notifications_deliver is the OP8 action
  // a G01 rule targets (an OP8 CONSUMER, not a second engine), the queue around it is self-scoped
  // (an inbox is not a shared mailbox), and the digest is the OP4 outbound half that always stops
  // at a local artifact in the OSS core. Defined in `./notification-actions.ts`, spread as one line.
  ...notificationActions({ ctxAction, ctxSchema, STR, BOOL }),

  // G02, plugin architecture & extension registry. Ten verbs (five writes, five reads): the manifest
  // lifecycle (preview/install/enable/disable/uninstall/compat-refresh), the installed-list reads,
  // and the registry-discovery seam. Every write asserts `manage_plugins` (owner-only by default);
  // the reserved money-path names a plugin can never register (P3) are single-sourced from the
  // A02/A14 write set and handed to the engine below. Defined in `./plugin-actions.ts`, spread as one
  // line, the same shape every sibling uses.
  ...pluginActions({ ctxAction, ctxSchema, STR, INT }),

  // C01, leads & deals. The pre-financial pipeline between C00's contacts and A10's documents:
  // eight writes (lifecycle + the §6b pipeline configuration pair) and the one board read. Two
  // verbs hold an invoker (`deals_to_quote` reaches the quote verb, `deals_log_activity`'s
  // reminder half reaches `tasks_create`), which is why `invokerFor` rides along, exactly as it
  // does for G01, A12 and A26. Defined in `./deal-actions.ts` and spread in as one line.
  ...dealActions({ ctxAction, ctxSchema, invokerFor, STR, INT, BOOL }),

  // C02, quotes / proposals: the Offerte lifecycle riding A10's shared document machine. Eight
  // writes (create, update, send, accept, decline, expire-sweep, revise, convert) and two reads,
  // spread in as one line, the same shape every sibling uses. No verb holds an invoker: the quote
  // engine reaches A10 directly, never back through the dispatch, and it opens NO posting path
  // (convert delegates entirely to A10's convertDocument).
  ...quoteActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // C03, sales forecasting: four reads and not one write (P5), spread in as one line. The pure read
  // model over C01 deals + C02 quotes + A08 actuals; it owns no table and opens no posting path.
  ...forecastActions({ ctxAction, ctxSchema, STR, INT }),

  // A17, vendor bills and expenses: the CREDITOR half of the money path, and the first purchase verbs
  // this registry has ever carried. Five writes and two reads, spread in as one line. There is no pay
  // verb among them on purpose: a bill is settled by A14's `record_payment` with `vendorBillId` on the
  // allocation, exactly as an invoice is settled with `documentId`.
  ...purchaseActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),
  ...captureActions({ ctxAction, ctxSchema, STR }),
  // A34 payroll hand-off: the employee-master export (local artifact, OP4) and the ONE wage-journal
  // posting through A02 (P8 preview-then-confirm), spread in as one line. `wage_journal_post` is the
  // only path a wage journal reaches the ledger (P3); the migration harness routes `payroll` here.
  ...payrollActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),
  // Q05, payroll reports and import (D242): saved column mappings, the payroll year with headcount and the AHV
  // reconciliation, and the bexio employee import. Nothing posts; spread in as one line.
  ...payrollReportActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),
  // Q04 Lohnstammdaten (D242): the payroll profile, the absence detail and the holiday balance; posts nothing.
  ...payrollProfileActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // Q04, Lohn im eigenen Programm (D282, slice L2): the wage-type catalogue and the statutory table, in the payroll
  // realm of the book's mode (the workspace's shadow file under handoff); posts nothing, spread in as one line.
  ...payrollInhouseActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // Q02, Nettolöhne auszahlen: the payout profiles, the net-pay run (ONE pain.001 per run through A18's
  // renderer, ONE A02 entry), the salary advance and the slip store, all behind `hr.payroll`, spread in as one line.
  ...payrollPayoutActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),

  // E00, file management: the filing tree, the content-addressed store, the version chain, the OP3
  // entity link and the OR 958f retention lock. The prefix is `files_` and not `documents_` because
  // A10 owns that noun four verbs up this same array (see `./file-actions.ts`).
  ...fileActions({ ctxAction, ctxSchema, withPrevalidate, STR, BOOL }),

  // E01, e-signature: the sign-request lifecycle over E00 files (request, send via the OP4 seam,
  // track, complete back into E00 as a new version). Six writes and two reads, spread in as one
  // line, the same shape E00 and E03 use. It opens NO posting path: a sign request is a tracking
  // record, and completion delegates every byte to E00's files_new_version.
  ...signActions({ ctxAction, ctxSchema, STR, BOOL }),

  // F02, customer portal: scoped, expiring, tokened grants that let one customer self-serve their own
  // invoices, quotes and documents. Four operator verbs (create/send/revoke/list) gated by A24, and
  // TWO token-authenticated pre-workspace verbs (`portal_resolve`, `portal_quote_accept`), so
  // `depsAction`/`depsSchema` ride along the `accept_invite`/A23 shape. `portal_quote_accept` reaches
  // C02's accept engine directly (no invoker), opens NO posting path, and shares the `portal_grant`
  // table with F03. Spread in as one line, the same shape every sibling uses.
  ...portalActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR, BOOL }),

  // F03, vendor portal: the CREDITOR-side mirror of F02. Six workspace-scoped verbs (the token is a
  // second fence WITHIN the workspace, not a pre-workspace depsAction): three portal.manage writes
  // (grant/revoke/remittance-create), three read_master_data reads (grants list + two scoped reads).
  // Reuses F02's shared grant engine (kind=vendor) and adds the remittance_advice snapshot; opens NO
  // posting path. Spread in as one line, the same shape every sibling uses.
  ...vendorPortalActions({ ctxAction, ctxSchema, STR }),

  // A15, Mahnwesen: the escalating reminder loop over A16's open items. Four writes and four reads,
  // spread in as one line. `dunning` as a journal source is deliberately NOT in POST_ENTRY_SOURCES:
  // only issue_dunning_run may book a Mahngebühr, so a caller cannot forge one (the A17 precedent).
  ...dunningActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),
  // A12, recurring invoices (Serienrechnungen): schedules whose tick INVOKES create_document /
  // issue_invoice through this same dispatch as the schedule's author, which is why `invokerFor`
  // rides along exactly as it does for G01. Spread in as one line, the same shape every sibling uses.
  ...recurringActions({ ctxAction, ctxSchema, invokerFor, STR, INT, BOOL }),

  // A21, QR incoming matching: the Abgleich queue over A19's register, settling only through A14.
  // Four writes and two reads, spread in as one line. `set_qr_auto_apply` is on the G01 denylist
  // (D65 leg (e)).
  ...qrMatchActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // A20, camt reconciliation: import a camt.053/054 statement, propose matches, settle a debit or
  // link a manual entry, and the reconciled-to-balance read. Three writes and two reads, spread in
  // as one line. A CREDIT never settles here (`confirm_match` refuses `use_qr_queue`): it is decided
  // in A21's own queue, which `import_camt` routes it into.
  ...camtActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),

  // D185, the settlement socket: import a till-settlement/v1 file through the owner's booking template,
  // and that template's save and read. Two writes and one read, spread in as one line.
  ...settlementActions({ ctxAction, ctxSchema, STR, withPrevalidate }),
  // A43 section 5: validate_settlement, the contract's agent door (read, writes nothing). One line.
  ...settlementFormatActions({ ctxAction, ctxSchema, STR }),

  // A39, the bank inbox: one line, one proposal, confirm, undo by reversal. Three writes and one read,
  // spread in as one line; the A20 verbs above stay as wrappers over the same core.
  ...bankInboxActions({ ctxAction, ctxSchema, STR, INT, BOOL, withPrevalidate }),

  // A41, the Beleg-Abgleich (D184): the person's receipt verbs of the A41.3 re-cut, assign_beleg, release_beleg
  // and confirm_capture_figures. Three human-only writes, spread in as one line; the autobook receipt verdict
  // reads the assignment they write (`belegVerdict.ts`).
  ...belegActions({ ctxAction, ctxSchema, withPrevalidate, STR }),

  // N03, Buchungsregeln that learn: the rule miner (drafts Vorschläge, never a rule), the rules' track
  // record and the backtest. One write and two reads, spread in as one line.
  ...ruleLearningActions({ ctxAction, ctxSchema, STR, INT }),

  // N04, Autopilot: a Buchungsregel that earned it books its own lines, and a Vorlage books on a schedule.
  // Five writes and three reads, spread in as one line. The bookings themselves run on the scheduler tick,
  // as the person who granted or set them; no verb books on its own.
  ...autopilotActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT }),

  // A18, creditor payments: select A17's open items, generate a pain.001.001.09 credit-transfer
  // initiation, mark paid through A14's recordPayment. Eight verbs (five writes, three reads), spread
  // in as one line. `set_creditor_bank_profile`, `get_payment_batch`, `list_payment_batches` and
  // `discard_payment_batch` are additions beyond the spec's four named tools (see the reconciliation
  // note atop `core/banking/pain001.ts`).
  ...pain001Actions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // A40, payment timing: the liquidity forecast over the scheduled flows and the Skonto-versus-floor
  // pay-date proposal. Nine verbs (four writes, five reads), spread in as one line. Nothing posts or
  // pays; the draft step reaches A18's createPaymentBatch and nothing else.
  ...liquidityActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // G00, workspace settings (D172). The generic registry of user settings: every behaviour choice is a
  // setting with a sensible default. Four verbs (two reads, two writes), spread in as one line.
  ...settingsActions({ ctxAction, ctxSchema, STR, withPrevalidate }),

  // G00, per-person preferences (D178 point 7). The person's own looks and arrangements, keyed by the
  // calling seat: four verbs (two reads, two writes), spread in as one line.
  ...prefsActions({ ctxAction, ctxSchema, STR }),
  // D303 Insights: the person's board of charts, the figures and bookings behind a chart, the agent's cadence.
  ...insightsActions({ ctxAction, ctxSchema, STR, INT }),
  // turnover-2: the person's board on the Umsatz page, three reads and seven writes.
  ...turnoverActions({ ctxAction, ctxSchema, STR, INT }),

  // G23, form layouts and the configuration package (D227, D230). The workspace's form per record kind, and
  // its whole setup as one file: eleven verbs (three writes, eight reads), spread in as one line. config_apply
  // is person only; an agent sets a package up through the per-item calls config_diff lists.
  ...configActions({ ctxAction, ctxSchema, STR, withPrevalidate }),

  // O00, What's new after an update (D199). Two verbs (a read and a ui-state write), spread in as one line.
  ...releasesActions({ ctxAction, ctxSchema, STR }),

  // N00, the workspace brief and the Hausbuch. The one read an agent makes first, and the owner's house
  // notes it follows: four verbs (two reads, two writes), spread in as one line.
  ...hausbuchActions({ ctxAction, ctxSchema, STR }),

  // A23, multi-client workspaces (Treuhänder onboarding and archive). `list_workspaces` (D12) moved
  // here from its inline registration; `depsAction`/`depsSchema` ride along because listing and
  // onboarding are pre-workspace, the `accept_invite`/`create_workspace` shape. Spread in as one
  // line, the same shape every sibling uses.
  ...workspaceActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR, BOOL }),

  // A25, Treuhänder review & export: the entry_review sidecar over the immutable journal (comment,
  // flag, approve, the coverage read, the agent's prepare) and the three filing exports, which only
  // ever repackage what A02/A08/A07 already computed. Locking stays A03's lock_period. Defined in
  // `./review-actions.ts` and spread in as one line, the same shape §H-FX and A14 established.
  ...reviewActions({ ctxAction, ctxSchema, STR, BOOL }),

  // A26, agent bookkeeping. Three convenience reads, the dial pair, and the two inbox verbs. A26 adds
  // NO agent-only financial or customization write tool beyond the dial itself (§6b): the money and
  // customization stories reach the existing A00-A25 / G00-G02 verbs, routed through the dial.
  // `approve_drafted_action` holds an invoker (it replays a drafted verb as the approver), which is
  // why `invokerFor` rides along, exactly as it does for G01 and A12. A35 added the queue read
  // (`list_drafted_actions`), the composer verb (`agent_ask`, D90 D-1) and the prose delete
  // (`agent_prose_delete`, D90 D-5) to this block: the write mechanics over agent artifacts stay
  // A26's even when A35 is the face that renders them.
  ...agentActions({ ctxAction, ctxSchema, invokerFor, STR, BOOL }),

  // N01, agent ergonomics. The two batch writes (`book_bank_lines`, `post_entries`), the batch approval
  // (`approve_drafted_actions`) and the dispatcher (`call_tool`): every item is one single call through the
  // governed transport seam (`governedRun`, bound late by `agent-gate.ts`), never all or nothing. Defined
  // in `./batch-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...batchActions({ ctxAction, depsAction, ctxSchema, depsSchema, governedRun, getAction, STR }),
  // firmen-u-1: the figures of every company the caller may open, each asked in that company.
  ...companiesActions({ depsAction, depsSchema, getAction, STR }),

  // A35, agent conversation & oversight. The three READS over the trace the transport seam records
  // (`src/api/agent-gate.ts`): the Gespräche archive pair and the Vertrauen trust evidence. A35
  // registers ZERO write verbs. Defined in `./agent-oversight-actions.ts` and spread in as one line,
  // the same shape every sibling uses.
  ...agentOversightActions({ ctxAction, ctxSchema, STR, BOOL }),

  // D213 (R10 of the MCP-first audit): "may I, and if not, what would let me", one read that predicts the
  // governed dispatch without acting. Defined in `./explain-permission.ts` and spread in as one line.
  ...explainPermissionActions({ ctxAction, ctxSchema, getAction, STR } as never),

  // G10, migration maps and the locale seam. The persisted column/account/tax/currency maps a
  // Datenübernahme resolves through, the operator-scoped Zuordnungsvorlagen, and the two ungated
  // catalog reads (adapters with their cleanRoomSource, locale packs). Six ctx verbs on
  // `manage_import` plus two depsAction catalog reads; defined in `./migration-map-actions.ts` and
  // spread in as one line, the same shape every sibling uses.
  ...migrationMapActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR }),

  // G09, the migration harness. The plan and step machine G10's maps feed: discovery over pure byte
  // adapters, scope, the six-condition commit gate and the money path (a migrated document posts
  // nothing, a money-path class establishes opening balances through A04's single entry). Twelve
  // ctx verbs, seven writes and five reads; the writes gate on `manage_import`, a money-path commit
  // additionally on `commit_migration` inside the engine. Defined in `./migration-actions.ts` and
  // spread in as one line, the same shape every sibling uses.
  ...migrationActions({ ctxAction, ctxSchema, STR }),

  // G11, the Eröffnungsprüfung. The migration family's check: control totals declared from the old
  // system, the persisted append-only check whose hash a G09 approval binds to, the waiver with a
  // recorded reason, and the Prüfbericht export. Six ctx verbs, three writes and three reads, all
  // on `manage_import`; defined in `./migration-check-actions.ts` and spread in as one line, the
  // same shape every sibling uses.
  ...migrationCheckActions({ ctxAction, ctxSchema, STR }),

  // G21, open-items AR/AP migration. The two verbs that carry open Debitoren/Kreditoren across from an
  // old system as origin=migrated documents / vendor bills that post NOTHING (their only ledger effect
  // is A04's opening 1100/2000 line): preview_open_items (read, the control tie-out without a write)
  // and import_open_items (write, atomic + idempotent, rides commit_migration, denylisted from
  // automation). Defined in `./migration-openitems-actions.ts` and spread in as one line, the sibling
  // shape.
  ...migrationOpenItemsActions({ ctxAction, ctxSchema, STR }),

  // G12 Testmandant. The disposable trial workspace, its go-productive promotion and its discard.
  // Five ctx verbs: two reads (get, and the family's one two-workspace diff) plus three writes.
  // `migration_create_testmandant` gates on `manage_import`; `go_productive` on `promote_workspace`
  // AND `commit_migration` (minting real books is the G04 restore analogy, committing money-path data
  // the G09 one), with the type-to-confirm checked engine-side; `discard_testmandant` on
  // `manage_import`. Both `go_productive` and `discard_testmandant` are denylisted from automation.
  // Defined in `./migration-testmandant-actions.ts` and spread in as one line, the sibling shape.
  ...migrationTestmandantActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR }),

  // G03, onboarding & migration. The first-run on-ramp OVER the family above, never a second door:
  // the wizard resume pointer (two ctx verbs, bookkeeping and never a gate), the pre-workspace
  // `create_demo_workspace` (the `create_workspace`/`onboard_client` depsAction shape, seeds sample
  // books through the owning verbs, kind='demo' never promotes) and `discard_demo_workspace` (the
  // demo's one exit, hard delete fenced to kind='demo', denylisted from automation alongside
  // `discard_testmandant`). No import verb lives here: imports are G09-G13's. Defined in
  // `./onboarding-actions.ts` and spread in as one line, the sibling shape.
  ...onboardingActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR, BOOL }),

  // G13 GL archive. The read-only prior-system ledger beside the live one, hard-partitioned from it
  // (an archive row never reaches list_journal or a live statement; the labelled comparative is the
  // one meeting point, composed at the API layer). Six ctx verbs: four reads on `read_books` (the
  // archive IS the books, historical or not), `gl_archive_import` on `commit_migration`, and the
  // destructive, denylisted `gl_archive_purge` on the owner-only `purge_archive`. Defined in
  // `./gl-archive-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...glArchiveActions({ ctxAction, ctxSchema, STR }),

  // G19, the extraction companion core. The first mile of a migration as product data: the guide
  // registry (getting data OUT of the old system) and the export-completeness manifest. Two guide
  // reads are depsActions with NO workspaceId (they describe the software, ungated, the
  // `migration_list_source_adapters` shape); the three manifest verbs are ctx verbs (two writes, one
  // read) on `manage_import` like the rest of the import domain. The core stores no vendor
  // credential or session state; the browser companion is a separate optional package. Defined in
  // `./migration-extraction-actions.ts` and spread in as one line, the sibling shape.
  ...migrationExtractionActions({ ctxAction, depsAction, ctxSchema, depsSchema, STR }),

  // G20, implementation projects. The cutover as a first-class object above the migration plan(s):
  // the project, its runbook tasks, decisions, sign-offs and the parallel-run reconciliation, plus the
  // cross-client roster (composed over A23 client-side). Eleven ctx verbs, prefixed `implementation_`
  // because B00 owns the bare `project_*` names for its billing projects (spec §5 reconciled). Eight
  // writes gate on `manage_implementation`; `implementation_signoff_record` rides `commit_migration`;
  // the roster list gates on `read_master_data`. Defined in `./migration-project-actions.ts` and
  // spread in as one line, the sibling shape.
  ...migrationProjectActions({ ctxAction, ctxSchema, STR }),

  // G22, checklists. Recurring checklists as shipped product data (D127), the MWST-Periode first:
  // a template instantiates into a run whose items are derived live (system checks, hash-bound verb
  // evidence, append-only sign-offs). Three reads on `read_books`, five writes on the new
  // `manage_checklists`; no money moves and no table carries a Rappen. Defined in
  // `./checklist-actions.ts` and spread in as one line, the sibling shape.
  ...checklistActions({ ctxAction, ctxSchema, STR }),
  // G22 §11, the page «Abschluss»: two reads over the locks, the checklists, the MWST periods and the review.
  ...closingActions({ ctxAction, ctxSchema, STR }),

  // B00, the projects master (phases, milestones, budget vs actual, status): the cluster-B spine
  // every later B-capability keys against. Seven writes and three reads, all on the master-data
  // capability pair; B00 posts nothing (its one money read is the P5 budget-vs-actual query over
  // the read-only cost-source seam). Defined in `./project-actions.ts` and spread in as one line,
  // the same shape every sibling uses.
  ...projectActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // B01, time tracking (timers, timesheets, rate cards): the first leaf on B00's spine. Ten writes
  // (the entry lifecycle, the submit/approve/lock chain, the versioned rate-card pair) and three
  // reads; B01 posts nothing (time is pre-financial, the one money figure is derived round-once at
  // read from the OP1 snapshot). Defined in `./time-actions.ts` and spread in as one line, the
  // same shape every sibling uses.
  ...timeActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // B02, time -> billing: approved unbilled time (B01) becomes A11 invoice DRAFT lines, plus the WIP
  // read model. Two writes (`billing_generate_invoice`, `billing_release_time`) gated on
  // `billing.generate`, two reads (`billing_unbilled_preview`, `billing_wip_report`) on
  // `billing.read`. B02 posts nothing: generation delegates to A10 `createDocument` (P3), and A11 ->
  // A02 own the only journal entry, at issue. Defined in `./billing-actions.ts`, spread in as one line.
  ...billingActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // B04, retainers & mandates: a recurring fee that bills itself as an A11 draft, drawing approved
  // B01 time down against included hours and pricing the over-cap excess with B02's round-once
  // semantics on the SAME invoice. Five writes (create/update/close/generate_invoice/run_due) gate on
  // `retainer.manage`, two reads (burndown/list) on `billing.read`. B04 posts nothing (P3); generation
  // delegates to A10 createDocument. Defined in `./retainer-actions.ts`, spread in as one line.
  ...retainerActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // B03, job costing / project P&L: the pure P5 read model over B00/B01/B02/A11. Four reads and
  // not one write (the A08 shape): the card, the portfolio list, budget-vs-actual and the
  // drilldown, all gated on `costing.read` (the revDSG pay-data gate, see actionCapabilities.ts).
  // B03 owns no table, posts nothing and emits no events; the A17/D02 components degrade honestly
  // until their project references land. Defined in `./costing-actions.ts`, spread in as one line.
  ...costingActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // F00, dashboards & KPIs: the pure P5 tile wall over the read models above. Three reads and not
  // one write (the B03 shape; D178 point 13 added `dashboard_series`, the charts' monthly money in
  // and out and top expenses, gated `read_books`): the overview and the single tile, each composing
  // A08/A16/A17/A07/B01/B03/D01 (+ A19's account list and G00's saved views) in-process, RBAC
  // asserted PER TILE inside the engine (the boundary is ungated 'asserted_in_engine'). F00 owns
  // no table, posts nothing and emits no events. Defined in `./dashboard-actions.ts`, spread in
  // as one line.
  ...dashboardActions({ ctxAction, ctxSchema, STR, INT }),

  // G15, the attention hub: two READS that compose the module work queues into one answer. Owns no
  // table, posts nothing and emits no events (pure P5, the F00 posture). RBAC is the union of the
  // providers' read gates, asserted per queue in the engine, so both verbs are ungated at the
  // boundary. Defined in `./attention-actions.ts`, spread in as one line.
  ...attentionActions({ ctxAction, ctxSchema, STR, INT }),

  // F01, report builder: ten verbs (six writes, four reads) composing REPORT_SOURCES read models
  // into saved reports rendered to local CSV/PDF artifacts. Owns saved_reports + report_runs, posts
  // nothing (P3). Defined in `./report-builder-actions.ts`, spread in as one line.
  ...reportBuilderActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // D01, inventory / stock: the OP2 stock seam D03 later consumes. Ten verbs (six writes, four
  // reads). The operational writes gate on `manage_master_data`, the reads on `read_master_data`.
  // Since K68 `stock_run_valuation` is REPORT-ONLY (it computes and returns the valuation but mints
  // no journal entry), so it too gates on `read_master_data`; J06 `inventory_valuation_post` is the
  // sole ledger-reaching poster (see actionCapabilities.ts). Defined in `./stock-actions.ts` and
  // spread in as one line, the same shape every sibling uses.
  ...stockActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // D03, sales orders & delivery notes: the order -> delivery -> invoice fulfilment bridge. Eleven
  // verbs (eight writes, three reads). The writes gate on `issue` (the sales-document write capability
  // C02/A11 use), the reads on `read_sales`. Invoicing delegates to A10 createDocument (no posting
  // path, P3); issue movements are minted only through D01 stock.move (OP2). Defined in
  // `./sales-order-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...salesOrderActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // D02, purchasing: PO -> goods receipt -> 3-way match against the A17 vendor bill, plus supplier
  // prices. Twelve verbs (eight writes, four reads). The writes gate on `manage_master_data` (D02 posts
  // NOTHING, P3; a match override additionally asserts `post` inside the engine), the reads on
  // `read_master_data`. Receipts mint stock only through D01 stock.move (OP2); matching links the A17
  // bill and posts nothing. Defined in `./purchase-order-actions.ts` and spread in as one line, DISJOINT
  // from A17's own `purchase-actions.ts`.
  ...purchaseOrderActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),

  // I01, Advanced Purchase Order (OP14): ten versioning + amendment verbs (six writes, four reads) that
  // LAYER controlled versioning over the live D02 PO without touching D02's public surface. Writes gate
  // on `manage_master_data`, reads on `read_master_data`, exactly as the D02 purchasing verbs do.
  // `po_amendment_apply` re-renders the P8 outbound artifact (transmitted:false) and never posts (P3).
  // Defined in `./po-amendment-actions.ts` and spread in as one line, DISJOINT from D02's own file.
  ...poAmendmentActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // E02, HR-lite: employees, absences and expense claims (Spesen). Fourteen verbs (nine writes, five
  // reads). The money path is `expense_claim_approve` (posts the reimbursement liability via A02) and
  // `expense_claim_reimburse` (pays via A14), both P8 draft-gated; the reads self-scope to the
  // caller's own personnel/Spesen rows unless they hold `hr.manage`/`spesen.approve`. Defined in
  // `./hr-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...hrActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),

  // E04, local mail store. Seven verbs (three writes, four reads) over the mail store a client on
  // this machine already writes: connect (no credential exists to ask for), reindex (locators and
  // hashes, never a body: OP6), the thread queue and read, and the draft write-back into the
  // client's LOCAL Drafts folder. NO send verb exists and none may be added (P8 by construction);
  // erasure rides C00 contacts_anonymise, never a second entry point. Defined in
  // `./mail-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...mailActions({ ctxAction, ctxSchema, STR }),

  // E05, voice profile and the OP6 local runtime. Seven verbs (two writes, five reads): learn a
  // style card from the E04 outbound corpus (locators, vectors and hashes, never an excerpt:
  // Art. 321 index-never-copy), retrieve the nearest exemplars for E06's drafting, and the model
  // picker over the companion package's static manifest (a file, never a fetch; the RAM floor
  // enforced in the verb). `runtime.register` is deliberately NOT a tool (an agent must never swap
  // the model out from under a user); erasure rides C00 contacts_anonymise, never a second entry
  // point. Defined in `./voice-actions.ts` and spread in as one line, the same shape every sibling
  // uses.
  ...voiceActions({ ctxAction, ctxSchema, STR, INT }),

  // E06, ledger-grounded drafts. Three verbs (two writes, one read): generate a reply for an E04
  // thread through E05's OP6 adapter (the one inference door), grounded in the A16/A11/B00 READ
  // models ONLY for a contact whose own consent flag is on (the parameter can only force grounding
  // OFF, never on), and hand it to E04's Drafts write-back. NO send verb exists and none may be
  // added (P8 by construction); no prompt byte reaches the disk (draft_run stores prompt_sha256);
  // erasure rides C00 contacts_anonymise, never a second entry point. Defined in
  // `./draft-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...draftActions({ ctxAction, ctxSchema, STR, BOOL }),

  // E07, the offline proof & the honest threat model (the CAPSTONE of the local-first claim). Two
  // READS (no writes): `egress_self_test` installs a socket-level probe over every network vector and
  // runs the REAL E04/E05/E06 loop under it, reporting `passed:true, socketsOpened:0` only when it is
  // measured (never a simulation); `egress_status` is the standing indicator's observed-never-stored
  // read model. Both gate on `egress.read` and are deliberately readable by an agent auditing the
  // claim. No new screen, no new table, no money path. Defined in `./egress-actions.ts` and spread in
  // as one line, the same shape every sibling uses.
  ...egressActions({ ctxAction, ctxSchema }),

  // G04, data freedom (export / backup / restore / verify / delete + the API catalog). Four ctx
  // verbs gate on `manage_data_export`; `verify_backup` and `get_api_catalog` are pre-workspace
  // reads and `restore_backup` is the `create_workspace` shape (it MINTS the tenant), so all three
  // are deps verbs. `get_api_catalog` reads the whole surface lazily through `catalogActions`, which
  // resolves against `ACTIONS` at REQUEST time (fully built by then), so there is no init cycle.
  // Defined in `./data-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...dataActions({
    ctxAction,
    depsAction,
    ctxSchema,
    depsSchema,
    STR,
    BOOL,
    INT,
    catalogActions: buildCatalogActions,
    governedRun,
    ctxOf,
  }),

  // G07, global search. One READ over the declarative searchable-kind roster plus the G00
  // custom-field values, fenced per kind by that kind's own read capability in the engine (the F00
  // dashboards posture), so it owes no conformance write scenario and no idempotency key. Defined
  // in `./search-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...searchActions({ ctxAction, ctxSchema, STR, INT }),

  // H00, fixed-asset categories & defaults (Wave 12, plain master data, no money path): the six
  // asset_category_* verbs (create/update/archive/list/get/resolve_defaults) carrying the
  // depreciation and GL-account defaults H01 assets inherit. Defined in `./asset-actions.ts` and
  // spread in as one line, the same shape every sibling uses.
  ...assetActions({ ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL }),
  // H08, Simple Maintenance Log (Wave 12, NON-POSTING): the five asset_maintenance_log_* verbs
  // (create/update/cancel/get/list), an append-oriented per-asset log with descriptive cost capture and
  // no GL side-effect. Defined in `./maintenance-actions.ts` and spread in as one line, the same shape
  // every sibling uses; appended right after the asset cluster it extends.
  ...maintenanceActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // H09, Asset Reports & Agent Tools (Wave 12, READ-ONLY): the six pure report verbs
  // (asset_register_report, asset_depreciation_forecast, asset_disposal_summary,
  // asset_acquisition_summary, asset_nbv_summary, asset_end_of_life_list) over the H00-H08 cluster.
  // Reconciliation and per-asset transaction history already ship inside H07 and are re-used, not
  // re-minted. Defined in `./asset-reports-actions.ts` and spread in as one line; appended after the
  // maintenance log it reports over.
  ...assetReportsActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // D241 an-io-import: the one write of the area-11 report set (asset_import), defined in
  // `./asset-import-actions.ts` and spread in as one line right after the reports it feeds.
  ...assetImportActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // D241 an-run-auto and an-mnt-warranty: the run prepared as a draft (asset_depreciation_run_prepare) and
  // the warranties that end soon (asset_warranty_due_list), defined in `./asset-automation-actions.ts` and
  // spread in as one line right after the area-11 import.
  ...assetAutomationActions({ ctxAction, ctxSchema, STR }),

  // I00, requisitions (Wave 14, cluster I root, plain operational document, no money path): the eleven
  // requisition_* verbs (upsert/submit/approve/reject/return/convert_to_po/cancel/close + get/list/
  // my_pending_approvals) that open the procure-to-pay chain and convert approved demand into a D02 PO.
  // Defined in `./requisition-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...requisitionActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J00, warehouses & locations (Wave 13, inventory root, plain master data, no money path): the
  // fifteen warehouse_* / location_* / inventory_* verbs. Warehouses on the `warehouse` table,
  // locations on D01's extended `stock_location` table (spec §4 Reconciliation), on-hand always the
  // SUM over the OP2 movement ledger. Defined in `./inventory-actions.ts` and spread in as one line.
  ...inventoryActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J01, lot & serial tracking (Wave 13, inventory, plain master data, no money path): the eighteen
  // item_set_tracking_mode / lot_* / serial_* / inventory_on_hand_by_lot / inventory_available_serials
  // verbs. Lot and serial masters carry no quantity column; on-hand is the SUM over the OP2 movement
  // ledger (J02 fills the stock_movement.lot_id/serial_id extension points). Defined in
  // `./tracking-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...trackingActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J02, the inventory movement ledger (Wave 13, inventory, MONEY-PATH: append-only quantity truth,
  // the OR 958c Bestandesnachweis): inventory_move, inventory_transfer, inventory_balance,
  // inventory_movement_list, inventory_movement_get, inventory_get_config, inventory_set_config. The
  // one write path for on-hand; on-hand is always SUM(stock_movement.qty), never a stored column, and
  // a movement row is immutable (BEFORE UPDATE/DELETE triggers). Defined in `./movement-actions.ts`
  // and spread in as one line, the same shape every sibling uses.
  ...movementActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  ...containerActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // I02, the goods receipt (Wave 14, cluster I, MONEY-PATH by way of J02): the thirteen
  // goods_receipt_* verbs (create/upsert_lines/post/accept_lines/reject_lines/reverse/cancel/
  // set_config + preview/get/list/lines_for_match/get_config). The reversible, inspection-aware
  // document over a D02/I01 purchase order. It writes stock ONLY through J02's inventory_move, posts
  // no journal entry (P3), and maintains po_line.received_qty together with D02's shared
  // goods_receipt_line trail so the two can never disagree. Writes gate on manage_master_data and
  // reads on read_master_data (the D02 purchasing surface's own vocabulary). Defined in
  // `./receipt-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...receiptActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J03, advanced valuation methods (Wave 13, inventory, MONEY-PATH: this is the figure that reaches
  // the balance sheet): inventory_valuation_preview, inventory_valuation_methods,
  // inventory_valuation_layers, inventory_valuation_method_history, and the three policy writes
  // inventory_valuation_method_set_enabled, inventory_valuation_set_default,
  // inventory_valuation_set_item_method. Pure calculators over the J02 ledger (weighted average,
  // FIFO layers, standard cost, and the compulsory OR 960c clamp), plus an append-only DATED method
  // assignment: resolution at an as-of date returns the method in force THEN, and the period lock
  // answers to effectiveFrom rather than the call date, so a closed year cannot be restated. J03
  // posts nothing; J06 takes these numbers to A02. Defined in `./valuation-actions.ts` and spread in
  // as one line, the same shape every sibling uses.
  ...valuationActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J06, inventory valuation run & GL link (Wave 13, MONEY-PATH, OP11): the nine
  // inventory_valuation_* / inventory_reconciliation_* verbs (create / post / reverse / opening
  // writes, get / list / report / reconciliation_report / reconciliation_check reads). J06 is the ONLY
  // path an inventory valuation figure reaches the General Ledger: a run takes J03's computed valuation
  // (which already folds in I03 landed cost) and posts the delta against the live GL through ONE
  // balanced A02 entry (source `inventory_valuation`), and the reconciliation proves sub-ledger == GL.
  // Writes gate on `inventory.setup` (create) and `post` (post/reverse/opening), reads on
  // `read_master_data`. Defined in `./valuation-run-actions.ts` and spread in as one line.
  ...valuationRunActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // J04, cycle count / stocktake (Wave 13, inventory, MONEY-PATH): the nine inventory_stocktake_*
  // verbs (create / count / approve_lines / request_recount / commit / cancel writes, report / get /
  // list reads). A session freezes a J02 balance-as-of snapshot, accepts counts (blind or open),
  // surfaces variance against thresholds, and commits every non-zero variance EXCLUSIVELY as an OP13 /
  // J02 inventory_move (movement_type adjustment): J04 never writes a quantity, so on-hand stays the
  // SUM over the ledger. Writes gate on `manage_master_data` (the inventory_move register), reads on
  // `read_master_data`. Defined in `./stocktake-actions.ts` and spread in as one line.
  ...stocktakeActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  ...inventoryAdjustActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // I03, landed cost allocation (Wave 14, cluster I, MONEY-PATH): the six landed_cost_* verbs
  // (voucher_create / allocate_confirm / reverse writes, allocate_preview / list / get reads). A
  // voucher capitalises freight/duty/handling onto inventory by writing value-only J02 landed_cost
  // movements (qty 0, a signed cost_amount bound to the receipt movement) and ONE balanced A02 entry;
  // J03 folds the cost into the valuation and reverse nets it back out. Writes gate on
  // `procurement.landed_cost`, reads on `read_master_data`. Defined in `./landed-cost-actions.ts` and
  // spread in as one line, the same shape every sibling uses.
  ...landedCostActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // D236 Einkauf (slice C2): the margin flag, the Veranlagungsverfügung on a receipt or bill, the Bezugsteuer threshold.
  ...swissFormsActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // I04, the three-way match (Wave 14, cluster I): match_three_way_create / _override / _reverse
  // (the three writes) then _evaluate / _get / _list / _exceptions / match_status_for_bill (the five
  // reads). A first-class, pure, auditable elevation of D02's minimal match: it compares the A17 bill
  // aggregate against the I01 PO lines and I02 receipts, persists an immutable match (or an override
  // with a mandatory reason), gates payment, and reverses by restoring billed_qty. It POSTS NOTHING
  // (P3): it increments po_line.billed_qty and marks I02 receipt lines only; A17 -> A02 stays the sole
  // posting path. Writes gate on purchasing.match (override additionally on purchasing.match_override,
  // reverse on purchasing.match_override); reads on read_master_data. Defined in
  // `./three-way-match-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...threeWayMatchActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // I05, supplier performance (Wave 14, cluster I): five PURE READS deriving a supplier scorecard,
  // ranking, metric trend, metric explanation and threshold alerts from the live I02 goods receipts
  // and the D02 po_match trail (supplier_scorecard_get, supplier_performance_rank / _trend / _explain
  // / _alerts). Owns no table and writes nothing: every figure recomputes from source on each call, so
  // a scorecard is referentially transparent and never posts to the GL. Reads gate on read_master_data
  // (the D02/I01/I02 purchasing read domain). Defined in `./supplier-performance-actions.ts` and spread
  // in as one line, the same shape every sibling uses.
  ...supplierPerformanceActions({ ctxAction, ctxSchema, STR, INT }),
  // I06, procurement analytics & agent tools (Wave 14, cluster I): ten PURE READS over the live
  // I00-I05 + D02 documents (procurement_open_commitments, _match_status, _spend_summary,
  // _supplier_scorecard, _requisition_pipeline, _grir_clearing, _landed_cost_variance, _po_cycle,
  // _anomalies, _po_history). Owns no table and writes nothing: every figure is a pure projection of
  // the live po_line counters, the I04 three_way_match trail, the I00 requisitions, the I03 vouchers
  // and (for the scorecard) I05's own read, recomputed on each call. Reads gate on read_master_data
  // (the D02/I01/I02 purchasing read domain), the I05 posture. Defined in
  // `./procurement-analytics-actions.ts` and spread in as one line, the same shape every sibling uses.
  ...procurementAnalyticsActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // D236 Einkauf (supplier slice): supplier_price_rank_set, supplier_price_import / _export, po_export, po_import.
  ...supplierPriceActions({ ctxAction, ctxSchema, STR, INT }),
  // D02 §7f (D352), before you order: po_advice, po_last_prices, supplier_minimum_list (reads), supplier_minimum_set (write).
  ...orderAdviceActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // A55, supplier returns. D236 Einkauf (A55 supplier returns): supplier_return_create / _update / _send / _cancel /
  // _reverse / _link_credit / _close and supplier_bonus_agreement_set (writes), supplier_return_get / _list / _returnable
  // and supplier_bonus_agreement_list (reads). Stock leaves through J02 at the receipt cost, the order quantity through
  // I02's seam; nothing posts (P3). Defined in `./supplier-return-actions.ts` and spread in as one line.
  ...supplierReturnActions({ ctxAction, ctxSchema, STR, INT }),
  // J07, inventory agent tools & alerts (Wave 13, inventory, the TERMINAL leaf): ten PURE READS over
  // the whole J00-J06 cluster (inventory_stock_position, _low_stock, _valuation_status,
  // _movement_history, _anomalies, _cycle_count_status, _lot_trace, _slow_movers, _alerts,
  // _reorder_candidates). Owns no table and writes nothing (P5, §H-STOCK-AUDIT): on-hand is always
  // SUM(stock_movement.qty) and every figure is derived on the spot from the append-only J02 ledger
  // and the J03/J06 valuation reads, reusing inventoryValuationPreview / _Report / inventoryMovement
  // List / inventoryStocktakeList. Reads gate on read_master_data (the J00-J06 inventory read domain),
  // the I05/I06 posture. Defined in `./inventory-agent-actions.ts` and spread in as one line.
  ...inventoryAgentActions({ ctxAction, ctxSchema, STR, INT, BOOL }),

  // G17, in-product guidance. Two workspace-free READS over the authored Begriffe corpus (the
  // wording of record for GUI and agent alike), spread in as one line, the same shape every sibling
  // uses. `depsAction` rides along because the corpus is not tenant data: giving these verbs a
  // workspaceId would imply the explanation of a statutory election can differ per workspace, the
  // one property that must never exist (see ./guidance-actions.ts). G17 mints no write verb, no
  // table and no route, which is what keeps the product-tour genre unbuildable.
  ...guidanceActions({ depsAction, depsSchema, STR }),

  // M00, packaged local delivery. ONE workspace-free READ, `delivery_status`, describing the running
  // process (mode, version, schema generation, bound host/port, whether the Studio is served, the
  // scheduler tick), spread in as one line, the same shape every sibling uses. `depsAction` because
  // it precedes any workspace: it reports the process, not tenant data (see ./delivery-actions.ts).
  // M00 mints no write verb of its own: `till up` is a process launch, not a ledger action, and the
  // scheduler reuses G01's `run_due_automations` unchanged.
  ...deliveryActions({ depsAction, depsSchema }),
  // M02, the §I sync/publish contract (D106): two owner dials + four consumer reads. All six are ctx
  // verbs (workspace-scoped, §H-TENANT). The inbound lane is existing verbs, so nothing new here posts.
  ...syncActions({ ctxAction, ctxSchema, STR, INT }),
  // M03, deployment journeys: the Move record's resume-pointer pair (get_move_state /
  // advance_move_step), the G03 onboarding-pointer shape verbatim: workspace-scoped bookkeeping,
  // never a gate on any verb. Every other action on the M03 surfaces reuses an existing verb
  // (create_backup, archive_workspace, trial_balance), so nothing else registers here.
  ...moveActions({ ctxAction, ctxSchema, STR, BOOL, INT }),

  // N00, the environment landscape (D126, host-level).
  // The `env_*` family (Phase A): list/status/current reads and switch/create/reset/delete writes over
  // the tamper-evident, audited control file. Host-level, but ctx verbs so `landscape.manage` /
  // `landscape.read` resolve against the caller's workspace (managing the landscape is an owner act);
  // the ops work on the control file, not the ledger. Every write is P8-staged and host-idempotent.
  // policy=copy and copy-policy reset are Phase B. Defined in `./env-actions.ts` and spread in as one
  // line, the same shape every sibling uses.
  ...envActions({ ctxAction, ctxSchema, STR, BOOL, INT }),

  // N02, chat Belege: receipts from a chat land as Belege in one act (D183). `files_drop_link` mints the
  // one-time link a person redeems in the Studio (never through a tool), and `belegeingang_status` reads
  // the watched folder's last scan. The `sourcePath` and `attach` halves ride on existing verbs.
  ...chatBelegeActions({ ctxAction, ctxSchema, STR }),

  // P00, the shop module (D229, off by default): eleven verbs over the module's own tables and the shop channel
  // port. Defined in `./shop-actions.ts` and spread in as one line.
  ...shopActions({ ctxAction, ctxSchema, STR }),

  // R01, the Kasse and its Kassenbuch (D243). The register read, defined in `./cash-actions.ts`; the cash book verbs.
  ...cashActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  ...cashBookActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  // R02, Kassensturz und Tagesabschluss (D243).
  ...cashCountActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  // R03, the Tagesumsatz (D243).
  ...cashTakingsActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  // R04, the counter sale, receipts, returns and vouchers (D243, off by default).
  ...posActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  // R06, several Kassen, people and rights, and the R07 procedure (D243).
  ...cashAdminActions({ ctxAction, ctxSchema, STR, BOOL, INT }),
  // A10 US-A10.18 (slice S5a, D232): duplicate any document but a credit note as a new draft of the
  // same type, no number, built through createDocument. The price mode is the workspace setting
  // `documents.duplicate.prices`, read here so the engine module keeps its leaf imports.
  ctxAction(
    'duplicate_document',
    'write:reversible:internal',
    'Dupliziere einen Beleg: a new DRAFT of the same type (invoice, quote or order) with no number, built through create_document (a Mandat (B04) invoice refuses mandate_invoice_locked until an issued credit note relieves it, so its fee is never billed twice): the contact, currency, notes and every line (item, description, quantity, price, VAT code; on a quote also its optional flags, texts and a validity still ahead). Never copied: the number, the Leistungsdatum, payment state, PDF, accept token, picks or any link to the source. Prices as copied, or re-priced per item when documents.duplicate.prices is current. A credit note is refused (invalid_type, reason credit_note_is_derived: use create_credit_note); a merged contact is refused (contact_merged, naming the survivor). correctsDocumentId is refused (not_available) until the correction lands. Idempotent per source and key: a replay returns the first duplicate.',
    ctxSchema({ documentId: STR, correctsDocumentId: STR, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['documentId']),
    (ctx, input) =>
      fieldAnswerForReader(ctx, 'duplicate_document', duplicateDocument(ctx, as(input), {
        prices: getSetting<'as_copied' | 'current'>(ctx, DUPLICATE_PRICES_KEY),
      })),
  ),
  // A10, continuing number ranges (US-A10.15, owner 02.12.2026). `list_number_ranges` reads every series, its
  // start (the setting documents.number_start.<type>) and its next number; it writes nothing.
  ...numberRangesActions({ ctxAction, ctxSchema }),
  // Invoice build 22.12.2026: the pages of a document's sheet as drawing ops (A11 US-A11.7).
  ...documentSheetActions({ ctxAction, ctxSchema }),
  // A44, the approval engine (D284, D290), step 1: the three reads over the rules, the route and the check.
  // Defined in `./approval-actions.ts` and spread in as one line.
  ...approvalActions({ ctxAction, ctxSchema }),
  // A46 K1, the Konzern trunk (D292): the group registry and the group report, judged against
  // `group_grant` by `groupAction` (never `assertActionCapability`), reading companies only through
  // `groupReadGate`. Defined in `./group-actions.ts` and spread in as one line.
  ...groupActions({
    depsAction: (name, kind, summary, schema, call) => depsAction(name, kind, summary, schema, call, { ownClaim: true }),
    depsSchema,
    claim: seatClaim,
    personSeat: (deps) => !isGovernedSeat(deps.store, deps.actor),
    companyExists: (deps, id) => deps.store.db.prepare('SELECT 1 AS p FROM workspace WHERE id = ?').get(id) !== undefined,
    bookTodayOf: (deps, companyId) => bookToday(ctxOf(deps, { workspaceId: companyId })),
    governedSeat: (deps, seat) => isGovernedSeat(deps.store, seat),
  }),
  // M01, the instance table (D278.7): the instance settings, judged by the instance admin check
  // (`src/core/instance/admin.ts`), never by A24; no workspace. Defined in `./instance-actions.ts`.
  ...instanceActions({
    depsAction: (name, kind, summary, schema, call) => depsAction(name, kind, summary, schema, call, { ownClaim: true }),
    depsSchema,
    claim: seatClaim,
    governedSeat: (deps, actor) => isGovernedSeat(deps.store, actor),
  }),
  // A10 D315 (US-A10.26 to US-A10.30): a draft stored entry by entry, its history, and the units of a line.
  ...documentEditActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // A10 US-A10.33: saved sets of lines.
  ...lineSetActions({ ctxAction, ctxSchema, STR, INT, BOOL }),
  // A10 US-A10.34: the reference, the title and the note of an issued document.
  ...issuedDocumentActions({ ctxAction, ctxSchema, STR }),
];

/**
 * A35/G16: stamp the consequence sentence onto the money-path verbs, once, at load. The map lives in
 * `src/core/agent/dialMap.ts` beside the dial map it annotates; a name that resolves to no action
 * THROWS here, so the map cannot rot into decoration when a verb is renamed.
 */
for (const [name, consequence] of Object.entries(CONSEQUENCE_FOR_ACTION)) {
  const action = ACTIONS.find((a) => a.name === name);
  if (action === undefined) {
    throw new Error(`CONSEQUENCE_FOR_ACTION names '${name}', which is not a registered verb.`);
  }
  action.consequence = consequence;
}

/**
 * N01 US-N01.8: every write the agent dial can govern declares `agentReason`, the agent's one sentence on
 * why it proposes the act, stored on the Vorschlag and shown quoted in Pendenzen. Transport-only: never an
 * argument of the act (`TRANSPORT_ONLY_FIELDS`, the idempotency hash skips it) and never read by a verb.
 * Declared here once, from the dial map, so a verb the dial starts to govern declares it with no edit; the
 * transport checks the length (`agent-gate.ts`, at most 500 characters).
 */
for (const action of ACTIONS) {
  if (action.kind !== 'write' || dialCapabilitiesForVerb(action.name).length === 0) continue;
  if ('agentReason' in action.inputSchema.properties) continue;
  action.inputSchema.properties = { ...action.inputSchema.properties, agentReason: { type: 'string', maxLength: 500 } };
}

/**
 * D213 (R13): every preview paired with a commit answers `previewSha256`, and the commit takes
 * `expectPreviewSha256` and refuses `preview_stale` when what it would do now differs from that preview. The
 * pairing table, the exclusions with their reasons and the check live in `./preview-digest.ts`; this line
 * wires them once, at load, the `agentReason` shape above.
 */
installPreviewDigests(ACTIONS, { contextFor: wiredContext, runsAroundCommit: dispatchRunsAroundCommit });


/**
 * The whole tool surface as catalog rows for `get_api_catalog` (G04.4). Resolved lazily (called per
 * request, never at module load) so `ACTIONS` is fully constructed before it is read, and it reads
 * the SAME registry the P4 parity check reads, so the catalog can never drift from the live surface.
 */
function buildCatalogActions(): CatalogAction[] {
  return ACTIONS.map((a) => ({
    name: a.name,
    kind: a.kind,
    summary: a.summary,
    // A35 (critic F11): the catalog is the second machine consumer of the consequence sentence.
    ...(a.consequence === undefined ? {} : { consequence: a.consequence }),
    // D213 (R12): the schema as an agent is held to it (the key required wherever the verb takes one), the
    // same one tools/list advertises; the essentials profile reads its schemas here (critic, 20.11.2026).
    inputSchema: keyIsOptional(a) ? { ...a.inputSchema, required: [...advertisedRequired(a)] } : a.inputSchema,
    capabilities: requiredCapabilitiesFor(a.name, {}),
  }));
}

/**
 * D159/D160: the writes that do not carry both a reversibility class and a consequence tag. Every write
 * registered through `ctxAction` / `depsAction` has both by construction (the kind type requires them and
 * `splitActionKind` throws otherwise); this catches an `ActionDef` assembled any other way.
 */
export function listUnclassifiedWrites(actions: readonly ActionDef[] = ACTIONS): string[] {
  return actions
    .filter((a) => a.kind === 'write' && (a.reversibility === undefined || a.consequenceTag === undefined))
    .map((a) => a.name);
}

/**
 * D159.3: no write without a class and a tag, asserted once at load over `actions`; it throws, naming every
 * offender. A read must carry neither. Exported so the suite can prove it bites on a hand-built action.
 */
export function assertEveryWriteIsClassified(actions: readonly ActionDef[]): void {
  const unclassified = listUnclassifiedWrites(actions);
  const taggedReads = actions
    .filter((a) => a.kind === 'read' && (a.reversibility !== undefined || a.consequenceTag !== undefined))
    .map((a) => a.name);
  const problems = [
    ...unclassified.map((n) => `${n}: a write without its reversibility class and consequence tag ('write:<class>:<tag>')`),
    ...taggedReads.map((n) => `${n}: a read carries no reversibility class or consequence tag`),
  ];
  if (problems.length > 0) throw new Error(`Unclassified actions (D159/D160):\n  ${problems.join('\n  ')}`);
}

assertEveryWriteIsClassified(ACTIONS);

/**
 * D159: the way-back map (`src/core/agent/wayBack.ts`) names only registered writes, at load, the
 * `CONSEQUENCE_FOR_ACTION` shape above: a renamed verb throws here rather than leaving a dead entry.
 */
{
  const problems = wayBackProblems(ACTIONS);
  if (problems.length > 0) throw new Error(`WAY_BACK is inconsistent with the registry (D159):\n  ${problems.join('\n  ')}`);
}

/**
 * A24's fail-closed check, run once at module load, over EVERY verb rather than only the writes.
 *
 * This is the line that makes "you cannot un-gate posting" structural rather than a convention. A
 * capability that appends a verb to `ACTIONS` and does not declare its gate in
 * `CAPABILITY_FOR_ACTION` cannot import this module at all: the MCP server, the REST twins, the
 * Studio bridge and every root suite fail here, at start-up, with the verb named.
 *
 * IT COVERS READS AS OF D50, and that is the whole point of touching it. The old call filtered to
 * `kind === 'write'`, so the guard could not see the forty-nine ungated reads and was silent about
 * the exact defect the wave critic reproduced. A24 is referenced by 74 of 90 specs: a read appended
 * by a capability that never opens this file has to fail loudly here rather than quietly serve the
 * ledger to a non-member.
 *
 * `reachesTheGate` is a ctx verb, identified the way every caller identifies one: a `depsAction` is
 * pre-workspace and carries no `workspaceId`, so a capability declared on it could never be
 * enforced, and the guard refuses that as its third check.
 */
assertEveryActionIsGated(
  ACTIONS.map((a) => ({
    name: a.name,
    kind: a.kind,
    reachesTheGate: a.inputSchema.required.includes('workspaceId'),
  })),
);

/**
 * G01's load-time handshake, the same shape as the line above it.
 *
 * The set of verbs a rule may name as its action IS the write half of this array, so G01 keeps no
 * allow-list of its own and a verb registered next year is a legal action the day it lands. The
 * dependency has to run api -> core to stay acyclic (`core/automation/` must never import this file),
 * which is why the set is handed over rather than imported. Until this line runs, G01 answers
 * `automation_unavailable` rather than pretending no verb is a write.
 */
registerWriteActions(ACTIONS.filter((a) => a.kind === 'write').map((a) => a.name));
/** What each verb requires and knows, so a rule that can never work is refused when it is saved (`neverWorks.ts`). */
registerVerbInputs(new Map(ACTIONS.map((a) => [a.name, { required: dialCapabilitiesForVerb(a.name).length > 0 ? (a.inputSchema.required ?? []) : [], properties: Object.keys(a.inputSchema.properties ?? {}) }])));
/** And what each list reads, so a view that would narrow nothing is refused when it is saved (`viewFilters.ts`). */
registerViewFilters(new Map(ACTIONS.map((a) => [a.name, Object.keys(a.inputSchema.properties ?? {})])));

/**
 * G02's load-time handshake, the same shape as the two lines above it, and the backbone of P3's
 * no-second-posting-path guarantee.
 *
 * The reserved money-path names a plugin manifest may never register or shadow ARE the A02 journal
 * front door plus the A14 settlement half's write verbs, single-sourced from the registry's OWN
 * action definitions (the A02 named consts and the captured `a14PaymentActions` group) rather than a
 * hand-copied literal that could drift. The full core tool-name set (for `capability_name_conflict`)
 * is every `ACTIONS` name. Both are handed to `core/plugins` here, api -> core, so the engine never
 * imports this file (acyclic), exactly like G01's `registerWriteActions` above.
 */
const MONEY_PATH_WRITE_TOOLS: readonly string[] = [
  postEntryAction.name,
  reverseEntryAction.name,
  saveDraftAction.name,
  // `delete_draft` is the one A02 write still defined inline in the list (its verb declares no
  // payload, so it is not hoisted to a const); named as a literal and drift-guarded just below.
  'delete_draft',
  ...a14PaymentActions.filter((a) => a.kind === 'write').map((a) => a.name),
];
// Drift guard: every reserved name MUST be a registered WRITE. If A02 or A14 renames a verb, this
// throws at load with the name, so the single source cannot silently lose a money-path tool.
for (const name of MONEY_PATH_WRITE_TOOLS) {
  const action = ACTIONS.find((a) => a.name === name);
  if (action === undefined || action.kind !== 'write') {
    throw new Error(
      `G02 reserved money-path tool '${name}' is not a registered write action: the P3 single source has drifted.`,
    );
  }
}
registerMoneyPathTools(MONEY_PATH_WRITE_TOOLS);
registerCoreToolNames(ACTIONS.map((a) => a.name));
registerDispatcherTools(ACTIONS.filter((a) => a.dispatches === true).map((a) => a.name));

/**
 * `get_document` with the A11 `include` extension. Reads the base document (A10), then attaches the
 * QR-bill payload (`qr`) and/or the rendered PDF (`pdf`) for an invoice when requested. Unknown include
 * keys are ignored; a QR/PDF resolution error rides as `{ qr|pdf: { error } }` so a partial read never
 * fails the whole document read.
 */
function getDocumentWithIncludes(ctx: WorkspaceContext, input: ActionInput): Result {
  const base = getDocumentNow(ctx, as(input));
  if (!base.ok) return base;
  const include = Array.isArray(input.include) ? (input.include as string[]) : [];
  const extra: Record<string, unknown> = {};
  const documentId = typeof input.documentId === 'string' ? input.documentId : '';
  // Verkauf S1a (D232, A10 US-A10.6): what an issued invoice was issued with, beside today's data. Never in
  // `documentView` (and so never in a memoised issue result): only this read carries it.
  const doc = (base as unknown as { document: { type?: string; status?: string } }).document;
  if ((doc.type === 'invoice' && doc.status !== 'draft') || quoteWasSent(ctx, { id: documentId, type: doc.type ?? '', status: doc.status ?? '' })) {
    Object.assign(extra, issuedSnapshotView(ctx, documentId));
  }
  if (include.length === 0) return { ...base, ...extra };
  if (include.includes('qr')) {
    const qr = buildQrBill(ctx, documentId);
    extra.qr = qr.ok ? qr.qr : qr;
  }
  if (include.includes('pdf_current')) {
    // US-A10.34: drawn with the title and the reference as they stand now. `pdf` is the paper that went out.
    const current = currentPaperPdf(ctx, documentId);
    extra.pdfCurrent = current.ok ? current.pdf : current;
  }
  if (include.includes('pdf')) {
    // A13: a Gutschrift renders its own artifact (no QR-bill payment part); everything else keeps
    // the invoice renderer, whose own type guard answers for quotes and orders.
    const type = (base.document as { type?: string }).type;
    const pdf = type === 'credit_note' ? renderCreditNotePdf(ctx, documentId) : renderInvoicePdf(ctx, documentId);
    extra.pdf = pdf.ok ? pdf.pdf : pdf;
  }
  if (include.includes('pdf_as_issued')) {
    // US-A11.23: `pdf` of a cancelled document is marked; this is the paper as it went out.
    const type = (base.document as { type?: string }).type;
    const pdf = type === 'credit_note' ? renderCreditNotePdf(ctx, documentId, { asIssued: true }) : renderInvoicePdf(ctx, documentId, { asIssued: true });
    extra.pdfAsIssued = pdf.ok ? pdf.pdf : pdf;
  }
  return { ...base, ...extra };
}

/** Look up an action by its tool name, or `undefined`. */
// N01 US-N01.5: every verb declares its free-text fields from its own schema (a plain-string `reason`;
// one with an `enum` is a closed code), once, at load.
for (const action of ACTIONS) declareVerbFreeText(action.name, action.inputSchema.properties);
// G24 K6b (US-G24.46, ruling R33): every verb `ORIGIN_RULES` names is gated at its own `run`/`runAsync`, whatever
// route reaches it (`getAction`, an `ACTIONS` lookup, `runGoverned`, `registryWrite`, an invoker, `handleRest`,
// `callTool`, `call_tool`, a Vorschlag replay). `gateOrigins` is the only reader of a gated def's unwrapped run.
bindOriginContext(wiredContext);
for (const action of ACTIONS) gateOrigins(action);
// Lohn L2: the trace keeps no value of a call to a verb nobody registered (`carriesUnknownCall`).
markKnownVerbs(ACTIONS.map((a) => a.name));
// C00 §2d: an agent's call keeps no text of a field its act does not declare (`keptArgs`).
for (const action of ACTIONS) declareInputSchema(action.name, action.inputSchema);

export function getAction(name: string): ActionDef | undefined {
  return ACTIONS.find((a) => a.name === name);
}
