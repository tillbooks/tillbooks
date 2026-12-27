/**
 * G01 US-G01.8: WHAT THE NAMES IN AN ANSWER SAY ABOUT WHOSE DATA THEY HOLD.
 *
 * A field of a rule asks the right of the page that shows its record (`eventReads.ts`), plus the area named here where the
 * field belongs to another one. The question is asked of the NAME, not of a list per verb: three checks showed that a
 * list per verb is never complete, because a status change, a stock change and a decided Vorschlag carry the answer of
 * any verb there is (docs/planning/lane-rulings/rules-reading-right-design.md).
 *
 * - `GUARDED`: a name that says something of another area in at least one verb. Each verb that answers it is judged once:
 *   the reads that show the foreign part, or `own`, which is the record's own. A verb that stands in neither: every right.
 * - `KNOWN`: every other name an action of TILL answers at the top. The page's right is enough, in any verb.
 * - A name in neither, and an answer copied as a whole: every right.
 *
 * `test/automation/answer-names.test.mjs` reads the source for names nobody placed and verbs nobody judged, and
 * `test/api/rule-reads-its-page-1.test.mjs` looks for the values. A name is a word an action answers, never a value.
 */
import { ITEM_COSTS_CAPABILITY } from '../access/itemCosts.js';

/** Reads that show a foreign part, by the part: '' is the name itself, anything else a part below it. */
type Verdict = readonly string[] | Readonly<Record<string, readonly string[]>>;
interface Guarded {
  /** The verbs (one word each) that say another area's part under this name, and the reads that show it. */
  readonly foreign: Readonly<Record<string, Verdict>>;
  /** The verbs that say their own record's part under this name. */
  readonly own?: string;
}

/** The register says what an asset is, the books say what was posted for it, and the sale that paid for it is a sale. */
export const POSTED: readonly string[] = ['get_entry', 'asset_transaction_get'];
export const SOLD: readonly string[] = [...POSTED, 'get_document'];
const ASSETS = 'asset_acquire asset_dispose asset_add_capitalisation asset_opening_balance asset_capitalise_from_bill asset_extra_depreciation';
/** Drafting, sending, receiving and closing an order: its notices name accounts and cost prices. */
const ORDERS =
  'po_upsert po_send receipt_record po_close_short po_cancel po_draft_from_sales_order po_mail goods_receipt_post goods_receipt_accept_lines ' +
  'po_overdue_scan po_draft_from_candidates procurement_run_due requisition_convert_to_po po_alternative_create po_import po_approve po_reopen ' +
  'po_amendment_update_lines po_amendment_apply';
const CAPTURES = 'capture_document capture_extract capture_commit capture_discard';
const BILLS =
  'create_vendor_bill record_expense post_vendor_bill update_vendor_bill_draft update_vendor_bill_reference approve_vendor_bill reject_vendor_bill';
/** A file says which bills, bank lines and captures hold it too. */
const HOLDERS = ['get_vendor_bill', 'list_bank_inbox'];
const EVERYTHING: readonly string[] = ['every_right'];

/**
 * Names the verbs of develop answered when the reading right joined it (26.12.2026, the settlement names of the same day included), by the verbs that answer them. Nobody
 * has yet said whose data each one holds, so a rule reads them with every right. To open one: say its page in `GUARDED`,
 * or move it to `KNOWN` when it is the record's own in every verb, and take it out here.
 */
const NOT_YET_PLACED: Readonly<Record<string, string>> = {
  // The opening draft and the steps a company adds to its lists (join of 27.12.2026).
  resultMinor: 'import_opening_balances save_opening_draft',
  description: 'save_opening_draft',
  savedBy: 'save_opening_draft',
  savedAt: 'save_opening_draft',
  deletedDraftVersion: 'delete_opening_draft',
  lists: 'checklist_step_save checklist_step_remove',
  alreadyRemoved: 'checklist_step_remove',
  buyIns: 'payroll_run_create payroll_run_calculate payroll_run_correct',
  bookedOn: 'correct_vendor_bill',
  booksOn: 'correct_vendor_bill',
  forJobShare: 'payroll_profile_set',
  jobShare: 'hr_employee_upsert',
  jobShares: 'hr_employee_upsert',
  danglingReferences: 'export_workspace create_backup',
  aboveTerms: 'create_payment_batch',
  act: 'set_ebill_config set_fiscal_config update_company_profile set_creditor_profile',
  addition: 'project_addition_add project_addition_withdraw',
  addressVersion: 'set_creditor_profile',
  adoptedCreditEntry: 'asset_reduce_cost',
  agentPowerChoices: 'restore_backup',
  agentPowersOff: 'restore_backup',
  agreementLines: 'sales_agreement_call_off',
  allocationId: 'release_payment_allocation',
  asOfTo: 'record_exchange_rate',
  assigneeName: 'record_held_back settle_held_back',
  assigneeUserId: 'record_held_back settle_held_back',
  atOnce: 'asset_reduce_cost',
  baseMinor: 'create_payment_batch apply_supplier_prepayment refund_supplier_prepayment write_off_supplier_prepayment',
  branches: 'contacts_set_head_office',
  ceiling_minor: 'project_create project_update',
  ceilingMinor: 'switch_on_restored_autobook',
  changedDays: 'sales_order_set_dates',
  changedDocumentIds: 'dunning_run_exclude',
  chosenFor: 'archive_bank_account',
  closedReason: 'record_held_back settle_held_back',
  companyProfileNamesOld: 'set_invoice_account',
  correctedRappen: 'asset_reduce_cost',
  correctionDate: 'asset_reduce_cost',
  correctionEntryId: 'asset_reduce_cost',
  correctionTransactionId: 'asset_reduce_cost',
  costAfterRappen: 'asset_reduce_cost',
  costBeforeRappen: 'asset_reduce_cost',
  countedOn: 'stock_stocktake_count',
  creditLimitMinor: 'contacts_set_credit_limit contacts_decide_credit_limit contacts_set_standing',
  creditNotes: 'container_return',
  customerName: 'record_held_back settle_held_back',
  customers: 'set_invoice_account',
  days: 'record_exchange_rate stock_repeat_save stock_repeat_book stock_repeat_skip stock_repeat_close sales_order_create sales_order_from_quote sales_order_update sales_order_set_dates customer_days_left_set sales_order_duplicate lot_item_days_set',
  debt: 'expense_claim_approve expense_debt_settle',
  debtOffsetMinor: 'expense_claim_reimburse',
  defaults: 'set_invoice_account',
  defs: 'project_create create_vendor_bill record_expense create_contact create_document',
  dueDate: 'change_vendor_bill_due_date extend_invoice_due_date',
  end: 'asset_depreciation_run_input_save asset_private_share_post',
  estimate: 'project_estimate_set',
  extensionId: 'extend_invoice_due_date',
  fieldDefId: 'define_field confirm_field archive_field restore_field update_field quotes_revise quotes_convert project_create project_duplicate project_from_quote create_vendor_bill record_expense correct_vendor_bill create_contact create_document convert_document duplicate_document',
  filedBefore: 'delivery_note_set_shipping',
  followUpOn: 'record_held_back settle_held_back',
  fromCeilingMinor: 'set_rule_autobook_ceiling',
  hasInputTax: 'post_vendor_bill approve_vendor_bill',
  headOffice: 'contacts_set_head_office',
  heldBack: 'record_held_back settle_held_back',
  heldBackId: 'record_held_back settle_held_back',
  heldEntryIds: 'billing_generate_invoice',
  heldForMoreTime: 'send_dunning_run',
  ibanChange: 'update_bank_account',
  importedAnyway: 'contacts_import',
  inputTaxRappen: 'asset_reduce_cost',
  issuedWithoutAccount: 'set_invoice_account',
  keep: 'container_keep',
  leftInPayroll: 'contacts_anonymise',
  leftOff: 'leave_restored_agent_powers_off',
  limitMinor: 'contacts_set_credit_limit',
  lowestBalanceCleared: 'update_bank_account',
  maxMinor: 'post_vendor_bill approve_vendor_bill',
  minor: 'project_estimate_set',
  movedQty: 'stock_stocktake_count',
  nameLeft: 'contacts_anonymise',
  netBookValueBeforeRappen: 'asset_reduce_cost',
  noRateToday: 'load_exchange_rates',
  notMoved: 'set_invoice_account',
  notPublished: 'load_exchange_rates',
  notReminded: 'propose_dunning_run',
  ofTill: 'requisition_upsert',
  on: 'stock_repeat_book apply_supplier_prepayment',
  open: 'apply_restored_agent_powers reopen_restored_agent_powers',
  openCredits: 'liquidity_plan_propose',
  orderEffect: 'document_edit document_undo document_restore create_credit_note issued_document_edit',
  otherRates: 'record_exchange_rate',
  ownFieldsMissing: 'project_create create_vendor_bill create_contact project_import_commit',
  paper: 'set_vendor_paper',
  paperId: 'drop_vendor_paper set_vendor_paper',
  reasonCode: 'record_held_back settle_held_back',
  recordedAt: 'record_held_back settle_held_back',
  recordedBy: 'record_held_back settle_held_back',
  refundOf: 'asset_reduce_cost',
  refundRappen: 'asset_reduce_cost',
  refusal: 'record_payment',
  releasedMinor: 'release_payment_allocation',
  releasedSetOffs: 'discard_payment_batch remove_payment_batch_item',
  repeat: 'stock_repeat_save stock_repeat_book stock_repeat_skip stock_repeat_close',
  replacedBankAccountId: 'set_invoice_account',
  request: 'stock_request_save stock_request_send stock_request_close',
  requestId: 'contacts_set_credit_limit contacts_decide_credit_limit',
  row: 'release_payment_allocation sales_agreement_save',
  setOffsStanding: 'import_pain002',
  settleNote: 'record_held_back settle_held_back',
  skontoNotTaken: 'create_payment_batch',
  spread: 'asset_reduce_cost',
  standing: 'sales_order_create sales_order_from_quote sales_order_update sales_order_duplicate update_document',
  standingMinor: 'record_held_back settle_held_back',
  stillProposedBy: 'vat_code_deactivate',
  substitutes: 'item_substitute_set',
  table: 'sales_order_from_quote sales_order_update',
  takenBack: 'send_dunning_run',
  takenOver: 'document_edit document_undo document_restore create_credit_note issue_credit_note issued_document_edit',
  transfers: 'stock_request_send create_payment_batch',
  treatment: 'asset_reduce_cost',
  typedWordsLeft: 'contacts_anonymise',
  values: 'project_create create_vendor_bill record_expense create_contact create_document',
  waitingLetters: 'propose_dunning_run',
  wayOut: 'send_dunning_run',
  withheld: 'define_field confirm_field archive_field restore_field update_field quotes_revise quotes_convert project_create project_duplicate project_from_quote create_vendor_bill record_expense correct_vendor_bill approve_drafted_action create_contact create_document convert_document duplicate_document',
  withoutTerms: 'create_payment_batch',
  clearing: 'import_settlement set_settlement_template pull_settlement',
  unusable: 'import_settlement pull_settlement',
  clearingDays: 'set_settlement_template',
  clearingConfirmed: 'set_settlement_template',
  withPayout: 'state_settlement_reading answer_settlement_rows answer_settlement_sale state_settlement_numbers state_settlement_pair book_settlement_sales',
  set: 'asset_cost_center_shares_set',
  toBook: 'state_settlement_reading answer_settlement_rows answer_settlement_sale state_settlement_numbers state_settlement_pair',
  originalDueDate: 'extend_invoice_due_date',
  extended: 'extend_invoice_due_date',
  extensions: 'extend_invoice_due_date',
  edits: 'dunning_run_edit dunning_run_exclude propose_dunning_run issue_dunning_run send_dunning_run',
  takenOut: 'dunning_run_edit dunning_run_exclude propose_dunning_run issue_dunning_run send_dunning_run',
  block: 'contacts_set_standing',
  activeUntil: 'contacts_set_standing',
  pausedFrom: 'contacts_set_standing',
  pausedTo: 'contacts_set_standing',
  remark: 'contacts_set_standing',
  replacesBillId: 'correct_vendor_bill',
  reversedOn: 'correct_vendor_bill',
  choices: 'payroll_year_choices_set',
  droppedMoreTime: 'issue_dunning_run',
  droppedHeldBack: 'issue_dunning_run',
  droppedLetterWaits: 'issue_dunning_run',
  droppedLetterTakenBack: 'issue_dunning_run',
  employments: 'hr_employments_set payroll_ytd_import',
  question: 'hr_employments_set',
  list: 'receipts_export',
  bookings: 'receipts_export',
  withoutReceipt: 'receipts_export',
  nameTaken: 'restore_backup',
  workFrom: 'payroll_run_create payroll_run_calculate payroll_run_correct',
  workTo: 'payroll_run_create payroll_run_calculate payroll_run_correct',
  workYear: 'payroll_run_create payroll_run_calculate payroll_run_correct',
  askedMissing: 'payroll_ytd_import',
  waiverMissing: 'payroll_ytd_import',
  skontoMovedMinor: 'reclassify_vendor_bill',
  skontoEntryIds: 'reclassify_vendor_bill correct_vendor_bill_vat',
  recordId: 'answer_bank_line_payout',
  lineSetId: 'line_set_save line_set_delete sales_order_add_line_set',
  lineSet: 'line_set_save',
  left: 'line_set_save sales_order_add_line_set',
  addedLineIds: 'sales_order_add_line_set',
  afterIssue: 'issued_document_edit',
  skontoLeft: 'reclassify_vendor_bill',
  creditNotesLeft: 'reclassify_vendor_bill',
  correctionOnOppositeSide: 'post_entry',
  lineSetsDeleted: 'contacts_anonymise',
  issuedChangesBlanked: 'contacts_anonymise',
  storedWordsEmptied: 'contacts_anonymise',
  // The supplier prepayments of A47, joined 27.12.2026.
  choice: 'apply_supplier_prepayment write_off_supplier_prepayment',
  cost: 'apply_supplier_prepayment',
  costCenter: 'apply_supplier_prepayment',
  differenceReversalEntryIds: 'release_supplier_prepayment_application release_supplier_prepayment_use',
  givenBackMinor: 'apply_supplier_prepayment',
  inputVat: 'create_supplier_prepayment_invoice write_off_supplier_prepayment',
  inputVatGivenBackMinor: 'refund_supplier_prepayment write_off_supplier_prepayment',
  keptMinor: 'apply_supplier_prepayment write_off_supplier_prepayment',
  lossMinor: 'write_off_supplier_prepayment',
  printedInputVatMinor: 'create_supplier_prepayment_invoice',
  rest: 'apply_supplier_prepayment',
  statedTaxMinor: 'create_vendor_credit post_vendor_credit',
  surplusMinor: 'apply_supplier_prepayment',
  takes: 'apply_supplier_prepayment write_off_supplier_prepayment',
  unclaimedInputVatMinor: 'write_off_supplier_prepayment',
  useId: 'release_supplier_prepayment_use',
  useKind: 'release_supplier_prepayment_application release_supplier_prepayment_use',
  vatMinor: 'create_supplier_prepayment_invoice',
  writeOffId: 'write_off_supplier_prepayment',
};
/**
 * The own fields of a record (US-G00.10) are said to who reads its kind (ruling R27, `ownValues.ts`), which is the page of
 * the record these verbs create.
 */
const OWN_FIELD_NAMES = ['defs', 'values', 'ownFieldsMissing', 'fieldDefId', 'withheld'];
const CREATES_WITH_OWN_FIELDS = ['create_contact', 'create_document', 'create_vendor_bill', 'record_expense', 'project_create'];
const words = (list: string): string[] => list.split(' ').filter((word) => word !== '');

/** Verbs whose `warnings` nobody has read yet: every right, as above. */
const WARNINGS_NOT_YET_READ = 'record_exchange_rate exchange_rate_correct set_bank_opening_balance lot_create lot_update quotes_create quotes_send asset_create asset_update asset_reduce_cost stock_request_send stock_repeat_book supplier_price_import supplier_price_upsert time_stop time_log time_update sales_order_create sales_order_from_quote delivery_note_issue sales_agreement_call_off sales_order_duplicate pull_settlement state_settlement_reading answer_settlement_rows answer_settlement_sale state_settlement_numbers state_settlement_pair book_settlement_sales';

const GUARDED: Readonly<Record<string, Guarded>> = {
  ...Object.fromEntries(Object.entries(NOT_YET_PLACED).map(([name, verbs]) => {
    const own = OWN_FIELD_NAMES.includes(name) ? words(verbs).filter((verb) => CREATES_WITH_OWN_FIELDS.includes(verb)) : [];
    const rest = words(verbs).filter((verb) => !own.includes(verb));
    return [name, { foreign: rest.length > 0 ? { [rest.join(' ')]: EVERYTHING } : {}, own: own.join(' ') }];
  })),
  // The free stock behind a confirmed or enlarged order is the stock page's; other warnings are codes about the act itself.
  warnings: {
    foreign: { [WARNINGS_NOT_YET_READ]: EVERYTHING, 'sales_order_confirm sales_order_update sales_order_reserve_lots': ['item_stock'], [ORDERS]: ['get_entry'], 'asset_acquire asset_dispose asset_transaction_reverse': SOLD },
    own:
      'archive_cost_center asset_depreciation_run_create asset_depreciation_run_prepare asset_private_share_post ' +
      'billing_generate_fixed_fee billing_generate_invoice billing_generate_milestone book_bank_line book_cash_entry confirm_match create_backup create_credit_note create_document ' +
      'create_vendor_bill draft_generate draft_regenerate mail_draft_write sales_order_close_remainder ' +
      'delivery_note_reverse create_demo_workspace discard_demo_workspace discard_orphan_testmandant discard_testmandant ' +
      'restore_backup document_edit document_item_changes_apply document_restore document_undo duplicate_document env_copy env_create env_delete env_reset ' +
      'expense_claim_submit expense_line_upsert export_workspace generate_pain001 hr_absence_record import_bank_statement import_camt ' +
      'import_settlement inventory_move inventory_transfer issue_credit_note issue_invoice landed_cost_allocate_confirm landed_cost_reverse ' +
      'migration_abandon_plan payment_batch_transmit payroll_accrual_post payroll_claim_settle payroll_net_pay payroll_person_pay_set ' +
      'payroll_ytd_import po_bill_draft pos_refund_post pos_sale_post pos_sale_void post_cash_takings post_vendor_bill project_phase_add ' +
      'project_phase_update quotes_revise quotes_update record_expense record_payment reopen_bank_line retainer_generate_invoice ' +
      'sales_order_invoice stock_move stock_stocktake_open transfer_cash transition_document update_document ' +
      'update_vendor_bill_draft wage_journal_post',
  },
  possibleDuplicateOf: { foreign: { [`${CAPTURES} ic_document_take ic_document_reject`]: ['get_vendor_bill'] }, own: BILLS },
  // A46 K3: the partner's paper in the inbox, the bill that stands for it, and the records its PDF is filed on.
  icItem: { foreign: { [`capture_commit ${BILLS}`]: ['ic_document_get'] } },
  filedOn: { foreign: { [`ic_document_take ic_document_reject capture_commit ${BILLS}`]: HOLDERS } },
  otherItemId: { foreign: {}, own: 'ic_document_take ic_document_reject' },
  billVoid: { foreign: { ic_document_take: ['get_vendor_bill'] } },
  billDiffers: { foreign: { ic_document_take: ['get_vendor_bill'] } },
  alreadyTaken: { foreign: {}, own: 'ic_document_take' },
  linkedExisting: { foreign: {}, own: 'ic_document_take' },
  // Whether the partner company got the sender's own document, and why not.
  icMirror: { foreign: {}, own: 'issue_invoice issue_credit_note transition_document' },
  withoutPdf: { foreign: {}, own: 'ic_document_send' },
  // Said only to a seat that may read both directions.
  partnerItemsLeftOut: { foreign: { 'create_backup export_workspace': ['read_sales', 'read_master_data'] } },
  previousName: { foreign: {}, own: 'env_rename' },
  copiesThatFollow: { foreign: {}, own: 'env_rename' },
  possibleDuplicates: { foreign: { [CAPTURES]: ['get_vendor_bill'] }, own: BILLS },
  approvalFingerprint: { foreign: { [CAPTURES]: ['get_vendor_bill'] } },
  alreadyBooked: { foreign: { [CAPTURES]: HOLDERS } },
  holders: { foreign: { [`${CAPTURES} files_new_version files_link expense_line_upsert`]: HOLDERS } },
  // The files a bill or an entry took along name other files they equal, which the file list shows.
  attached: { foreign: { [`post_entry book_bank_line ${BILLS}`]: ['files_search'] } },
  itemCosts: { foreign: { [ORDERS]: [ITEM_COSTS_CAPABILITY] } },
  itemCostsChanged: { foreign: { [ORDERS]: [ITEM_COSTS_CAPABILITY] } },
  salesOrderNumber: { foreign: { [ORDERS]: ['sales_order_get'] } },
  // How an order is billed, and its number, on the bill drafted from it.
  poNumber: { foreign: { po_bill_draft: ['po_get'] } },
  billControl: { foreign: { po_bill_draft: ['po_get'] } },
  stillToBill: { foreign: { project_set_status: ['billing_unbilled_preview'] } },
  advice: { foreign: { vendor_portal_remittance_create: ['get_payment'] } },
  vendorBills: { foreign: { 'record_payment reverse_payment allocate_payment': ['get_vendor_bill'] }, own: 'apply_vendor_credit' },
  journalEntry: { foreign: { [ASSETS]: POSTED } },
  transaction: { foreign: { [ASSETS]: POSTED } },
  gainLossRappen: { foreign: { asset_dispose: POSTED } },
  abgrenzung: { foreign: { asset_dispose: POSTED } },
  adoptedBillEntry: { foreign: { [ASSETS]: POSTED } },
  overridden: {
    foreign: { asset_dispose: POSTED },
    own:
      'dunning_fee_reverse env_copy env_create env_reset goods_receipt_set_config instance_settings_reset instance_settings_set ' +
      'issue_dunning_run onboard_client settings_reset settings_set',
  },
  proceedsBooking: { foreign: { asset_dispose: SOLD } },
  proceedsDocument: { foreign: { asset_dispose: SOLD } },
  proceedsFromDocument: { foreign: { asset_dispose: SOLD } },
  packet: {
    foreign: {
      prepare_period: {
        vatPreview: ['vat_return'],
        openDebtors: ['list_open_items'],
        unmatchedIncoming: ['list_unmatched_incoming'],
        unmatchedBankTxns: ['list_bank_inbox'],
      },
    },
  },
  // The names and row counts of every table of the company, and how many secrets each holds.
  manifest: { foreign: { 'create_backup export_workspace': EVERYTHING } },
  summary: { foreign: { 'env_copy env_create env_reset': EVERYTHING }, own: 'asset_transfer' },
};

const KNOWN: ReadonlySet<string> = new Set(
  `
  supersedes priceGroup unpricedLines qrPayload relatedPartyHint relatedPartyProposal partnerKinds valueBp whoAll who whatAll except scale net alsoOnNet
  startedBy startedAt stoppedBy stoppedAt stopReason closeRequestedBy closeRequestedAt closeLastDay closeWithdraw
  abandonReason abandonedAt abandonedBy abgrenzungReversed absence absenceId acceptToken acceptUrl acceptedGrossMinor acceptedTotalMinor
  account accountCreated accountId accountNumber accounts accrual accrualId accumAcc accumulatedDeprRappen ackId actId actionBlocked actionId
  actions activatedConnectionId active activities activity activityId actor added adjustment adjustments adopted advance advanceId
  advanceOffsetMinor adviceId affected after agent agentRestore agreedPriceDiffers agreement ahvExcludedReason ahvIncluded allocatedVoucherId
  allocation allowNegativeStock allowOverReceipt alreadyAbandoned alreadyAccounted alreadyAssigned alreadyCarried alreadyCleared alreadyClosed
  alreadyCommitted alreadyConfirmed alreadyDiscarded alreadyDone alreadyEnded alreadyGone alreadyGranted alreadyIgnored alreadyImported
  alreadyLive alreadyOpen alreadyPostedRunId alreadyReimbursed alreadyRejected alreadyReleased alreadyRestored alreadyReversed alreadyRevoked
  alreadySeen alreadySent alreadySkipped alsoChanged alsoRestored alternativePoId amendedSeen amendment amendmentId amountFrom amountMinor
  amountRappen amountSign amountUnit anchorError anchorHash anchorKind anhangNote anonymisedContactIds answer answers anzahlungOverride ap
  applicationId applicationIds applied appliedToPending approvalId approvalRef approveAt approved approvedCount approvedEntryIds approvedPoId
  approvedRequisitionId ar archived archivedAt archivedDealId archivedOverride archivedWorkspaceId areas article artifact artifactDocumentId
  artifactRef asOf asset assetAcc assetId assets assignment assignmentId at attachments auditChain autoApply autoSync automationRunsRedacted
  awaited awaitingConfirmation awaitingConsent awaitingRelease backupId balance balanceOk bankAccountId bankAccountIds bankBlock bankKeyHashes
  bankKeyLines bankProfile bankTxnId base baseBucketTotals baseCurrency baseTotalOpenMinor baselineValueMinor basis batch batchId batches
  before beforeVerbChecks belegFileIds belegeRetained belowFloor beside bestandesnachweis billId billSeries billSeriesId billable
  billedEntryIds billedExpenses bills blanket blocked blockedTaskId blocking board body bookFee booked bookedCount bookedEventIds
  bookedOtherwise bookingLines booksStart booksStartSource boundToEvidence boundariesDays branch bridge broughtBack bucketKeys bucketTotals
  bundle businessDay byCurrency byLine bytes calibration calledTool cancelled cancelledOrderId cancelledPoId cancelledPoIds cancelledRuns
  cancelledVoucherId capabilities capability capitalisableMinor capped captions capture captureId carriedOverMinutes carryEntryId category
  categoryId change changeCount changeId changeSet changed changedFields changedFrom changedItems changes channel channelId channelKind chart
  charts check checkHash checkId checkedAt chunkMaxBytes claim claimId claimKind claimMonth claimRunId claims clamped clause clean
  cleanCheckId cleared clearedEstimateId clearingAccountId closeId closeRequested closedAt closedLines closedPoId closedPredecessorId
  closedReturnId closingEntryId code collection collectionId column columnMap columns commit committed committedValueDeltaRappen companiesRead
  compatible competing complete completedAt completedManifestId completedMapId completeness components composed config confirmEdgeDays
  confirmWith confirmed confirmedOrderId confirmedPoId conflicts connection connectionId consentRef consentUrl consequenceTag conservative
  considered contact contactId container contentBase64 continuedPayPct contra contractId contractVersion control controlId controlled controls
  conversion conversionId copied copiedFrom copyClaimId copyNo correctionCsv correctionId corrects correctsCountId costCenterAllowed
  costCenterId costCentres couldNotUndo count counted countedQty countedSinceIssue counter counts create created createdAt createdBy
  createdIds createdItemIds createdTestmandantId credentialDeleted credit creditAccountId creditMinor creditNoteId creditedMinor
  creditedReturnId creditorBankProfileId credits ctrlSumMinor currencies currency current currentTotalMinor customerId customized date
  dateFormat dates day dayTo daysOverdue deadlineDays deal dealId debitAccountId debitMinor debtorId debtors decided decidedAt decidedBy
  decidedOnOwnerWord decimalSeparator decision decisionId decisions declarationId declared declaredOn declinedSignRequestId deductible
  deductibleShareBp defaulted defaultsApplied delayQuantile deleted deletedDealId deletedPoId delimiter delivered deliveredOrderId delivery
  deliveryNote deliveryNoteIssuedId deliveryNoteReversedId deliveryNotes deltaMinor denominations detail detailId determinedOn determinedTime
  deviations diagnosticsIncluded dialCapability differenceMinor differences digest digestRunId direction discarded discardedBatchId
  discardedWorkspaceId discountBp discountKept dispatch dispatchText dispatchesRedacted diverged divergedControls doc document documentId
  documentKind documentNumbers documentRevisionsDeleted documents doneCount download draft draftId draftRunId draftRunsPurged draftVersion
  drafted draftedActionId draftedCount draftedPoId draftedPoIds drafts dropped droppedCredit droppedSettled droppedStale droppedTooSoon
  dropship dryRun dunningFees duplicate duplicatedFrom duplicatedFromId duplicatedFromPoId duplicates earlier eigenbeleg elicitation email
  employee employeeCount employeeId employeeIds employment empty enabled enabledMethods encoding ended endpoint endsOn entered entityId
  entityKind entries entry entryCount entryDate entryId entryIds environment epoch erased errorCode errors evaluation eventId eventIds events
  eventsNew eventsSeen evvId evvNumber exceptAssignmentIds excluded excludedCount executionDateMoved existing expectedPayBasis expenseAcc
  expenseAccount expensedBelowLimit expired expiredSignRequestId expiresAt expiresOn explicitRate exportId extension extra factor factorMoved
  factsCount failed failedCheckId failedRef feeEntryId feeIncomeAccountId feeMinor feeRappen feeRecovered feeReversalEntryId feeSign
  feeSkippedReason feed feedbackId field fieldDef fieldKey fields fieldsDropped figures figuresCheck file fileAccount fileDays fileId fileIds
  fileName fileRef fileRefused fileSha256 filed filedAt filedBy filename files filingDueDate fill filled filter filtered filters finding
  fingerprint fired first fiscalReceiptId fiscalSignature fixedFlows fixes flag flags floatMinor flow folder folderId followUp follows footer
  forceAsk formLine format from fromClaimId fromCompanyId fromOnHand fromRegisterId fromUnit fromWarehouseId frozenPeriods full fx fxRate
  fxRateAsOf gapId generated given givenValues goodsReceipt grant grantId grantSkipped granted grossMinor grounded group groupId groupPrice
  groupStatus groups gwgFilesLeft handedInPeriod hash head headAccountId headSeq headTaxCode headerRow headers held heldOrderId heldPoId
  history home horizonDays horizonEnd hosted iban ibanExcluded icWarnings id idChange idDayPrecision idScheme idempotencyKey ids ignorable
  implicit import importId importable imported importedCount in incapacityPct inclusionId index indexed info iniLetterDocumentId input
  inputMinor inserted instead insurerRowId insurers intact interestBp interestFrom inventarDocumentId inventarWarning invoiceId invoiceIds
  invoicedOrderId invoicedTotalMinor invoices isDefault isImportVat isQrIban isSet issueTruncated issueUrl issued issuedAt item itemCount
  itemDatesMoved itemId itemIds itemOnHand itemPriceKept itemPriceRedecided items itemsDiscarded journalEntryId journalLineId keeps kept
  keptPoIds key kind kindDefault kindMap kinds kit label labels languages last lastRunAt lastSyncAt laterStatements latestEntryId layout
  learnedPrices learnedPricesSkipped leaveOut ledgerAccountId ledgerAccountName ledgerAccountNumber leftOut legacyLive letterDate
  lettersReissuedItemIds lettersSent level levels limit line lineCount lineId lineIds lines linesMoved linkId listed localArtifactRef
  localLink locale location locationId lockKind lockRef lockedCount locks log lostDealId lot lowStockReachedItemId made mailPurged mailedPoId
  mailto mailtoBody manifestId mapId mapping mappingId mappingSaved marginScheme markedCount marks match matched matches maxChoices
  maxGrossMinor member memberId members merged mergedDealId mergedFrom mergedId message messageKey method methodChanged mime minIntervalDays
  minQtyMilli minimum missed missedWaiting missing missingCostCentre mode modelRef modelSha256 moneyAtHand month monthGuard months more move
  moveId moved movedActivities movedDocuments movedFiles movedFromPipelineId movedMinor movedTasks movement movementIds movements
  movementsMinted mutationCount name nbOfTxs nearDuplicates needs needsAttention needsConfirmation needsRate needsReview needsReviewCreditId
  needsReviewTxnId needsSecret negative netBookValueRappen netCreditsApplied netCreditsOverride netMinor new newVersion nextItemId
  nextOnlyKept nextOnlyRemoved noWayBack notApplied notAssigned notConfirmed notDrafted notReached notRestored notValued note noteChanged
  notes nothingToSettle notice notices notificationId notifiedDeliveryNoteId nowBinds number occurrences okCount older onAccountMinor onHand
  onHandAfter op openAfterMinor openBalanceMinor openClaims openCount openMinor openWriteDowns openingBalanceMinor openingEntryId
  orderAddressesBlanked orderDate orderId orderRef orderedPoId orders origin originOrder originPoId original other otherBankTxnId others out
  outcome outcomeCode outcomeUnknown outcomes outputMinor outside overCap overCapMinutes overCapRef overReceiptGrId overReceiptMode
  overReceiptPct overageValueRappen overdue overduePoId overlap overrideId overrideReason overwrite owedAfterMinor owedMinor own ownLock
  packageSha256 paid painFileId params parentCompanyId partial partialLines partiallyDeliveredOrderId partner partnerCompanyId parts party
  pasteAt pastePath pasteToken path payableAccountId payableAccountNumber payableMinor payables payerConfirmed payment paymentId paymentIds
  netPayRunId late nothingToPay settledElsewhere paymentSnapshotsCleared paymentStatus payments payoutEventId payoutEventsLeftOpen payoutMode payoutOverrides payrollAccrualId payrollSettlementId pdf
  pendingChange pendingConfirmation pendingStatements people period periodEnd periodKey periodKind periodLabel periodStart periods
  periodsLeftOpen persisted personPayId personnelNumberAssigned phase phaseChangedTo phaseId phases pipeline pipelineId plan planId planLink plannedAt
  planSha256 plugin pluginId po poId poStatus policy portalLinksAwaitingHandover position positions post postId posted postedAt
  postedEntryId postedGrId postedOn postedRunId posting pref preference prepared preparedBy preview previewId previewSha256 previous
  previousBasis previousCharts previousExportId previousIban previousMethod previousRate previousState previousValue price priceConverted
  priceKept priceList priceListId priceListItem priceMinor priceRowId priced prices pricesWaiting probability problems proceedsCheckOverridden
  processor profile profileId project projectId promotedAt promotedWorkspaceId proposed proposedIban proposedOpenMinor provenance providerRef
  provision provisionAccount provisionId publishing pullId purchaseOrderId purchaseOrders purgedEntries purgedFiles purpose qr qrUnavailable
  quote quoteId quoteMoved quotes raisedRequisitionIds ran ranking rate rateBp rateCard rateId raw rawEvents read readOnly reader reading
  realm reason receipt receiptId receiptIds receiptRecords receiptRef receipts receivablesBalanceMinor receivedBytes receivedPoId receiverCode
  recipientOffer recon reconciled reconciliation reconciliationDifferenceMinor record recordedEarlier records redactedCalls reductionsBaseMinor reductionsLine
  ref reference referencingViews refreeze refs refundId refundOverCredit refusals refused refusedCount refusedLines register registerId
  registrationOpen rejectReason rejected rejectedReason rejectedRequisitionId release releaseBill releaseBillId releaseId releaseRequestId
  released releasedAssignmentId releasedBy releasedCount releasedEntryIds releasedExpenseIds releasedOn releasedOrderId releasedPoId releases
  remainder remainderClosedOrderId remaining remedy remoteId removed removedDispatchTextId removedPrices removedVendorBillId renames rendered
  reopenId reopenedPoId reopenedReturnId reopens reopensCorrections reopensZNumber reorderDraftedPoId replaced replacedBy replacedExpired
  replacedScheduleId replacedWith replaces replayed report reportId repriced requisition rescuedFromCaptureId reset residualEntryId
  residualStornoEntryId residuals resolution resolutionId resolved restClosedPoId restamped restored result resultWithheld results retained
  retainer retainerId retentionDerived retentionErased retentionUntil retired retiresOptions returnHash returnedForApproval
  returnedRequisitionId reused revaluationMinor reversal reversalDate reversalEntryId reversalId reversalLines reversalOwner
  reversalTransactionId reversals reverseJournalEntryId reversed reversedAt reversedEntryId reversedEntryIds reversedGrId reversedLate
  reversedPaymentId reversedPaymentIds reversedReturnId reversedVoucherId reversibility reversing reversingJournalEntryId reverted review
  reviewId reviewSha256 reviewThreshold revision revisionId revivedActionIds revoked revokedAt revokedGrantIds rfReference rhythm right rights
  role roleId roundedParts routed routedAccounts rowCount rows rule run runDate runId runKind runMonth runStatus runtimeId said saldo
  saldoActivities saldoCorrectionMinor saldoDeclarationBasis sale saleId saleReason sales salesOrder salesOrderId same sanitize savedView say
  schedule scheduleId scheduled schemaFingerprint schemaVersion scope scopedKey screened seat secrets seed seeded seen seenThrough segment
  segmentRule selection senderCode senderRateBp sensitiveExcluded sent sentAt sentOrderId sentPoId sentReturnId sentTo sentToEmail seq serial
  serials series seriesEnded session sessionId setting settings settingsFromSource settledCaptureId settledMinor settledPeriods settlement
  settlementDifferenceMinor settlementEntryId settlementId settlementLagDays settlementReversalEntryId sha256 shadowCarried sheet sheets shop
  restorable showInterest shown side sign signRequest signRequestId signedFileId signoffId since site sizeBytes skip skipped skippedAssigned skippedCount
  skippedItems skippedReasons skippedSettled skips skontoRemainders slipId snapshot snapshotSha256 soLineId soLineIds source sourceDocumentId
  sourceFileId sourceId sourceQuoteId sources sourcesToCheck spanDays spawnedTaskId split splits stage stageId staged stamp stamped standard
  standardId standingWriteDowns start started starter state stated statement statementId statementIds statements status statutory
  statutoryDueDate step stepId steps stillCounts stillLocked stillNamedBy stillOpen storeDomain stored storedResultsRedacted stornoEntryId
  stornoFileId stornoReversalDate stornoReversalEntryId stornoReversalId stornoToSupplier stubs subject submitRef submittedCount submittedPoId
  submittedRequisitionId suggested suggestion sum sums superseded supersededActionIds supersededBasis supersededId supersededLinkId
  supersedesSlipId supplierContactId supplierPrepayment supplierPrepaymentId supplierReturn supplyDate suppressed survivorId suspended
  suspendedAt switchedOff syncRuleId system tablesFromSource taken takenIn takings target targetCopyBeforeUpgrade targetId targetKind targets
  task taskId tasks tax taxAmountMinor taxCode taxMinor taxPeriod taxRappen template templateId templateKey templateLabel tenders term
  testmandant testmandantDiscarded text textsRedacted throughDay throughMonth tillVersion timing to toOnHand toRegisterId toUnit token
  tokenChanged tokenDroppedUrlMoved tokenId tokenOnce total totalBaseMinor totalCreditMinor totalDebitMinor totalInputTaxMinor totalMinor
  totalOpenMinor totalRappen totalResidualMinor totalTaxDueMinor totalUnrealisedMinor totalValueMinor totalWriteDownMinor totals trace
  tracePurged trail transactionId transactions transferGroupId transferId transmitted transmittedBatchId transmittedDeliveryId triedAt trigger
  truncated turnId txnCount type unarchivedWorkspaceId unavailable unbalancedCount unblocked unchanged unconfirmedOrderId undo undoesMoveId
  uninstalled unit unitPrice unlinkedOnly unmappedCount unmatched unmatchedAttachments until unvaluedPositions updated updatedLines updatedOrderId upgraded
  uploadId url userId valid validFor validFrom validTo value valueBaseMinor valueByLocation valueDateWindowDays valueMinor valueRappen vat
  vatAccountId vatCode vatMethod vatRole vendorBill vendorBillId vendorCredit vendorCreditId vendorId verb verdict version versionId versions
  viaGroup viewId viewedSignRequestId views vintage voicePurged voided voidedAt voidedDraftNotes voidedSignoffId vorsteuerDeductible
  vorsteuerDeltaMinor vorsteuerReason voucher wageFileId wageJournalPostId wageMonth wagetype waiting waiversCarried warehouse
  warnedBeforeStatements warning wayBack weeklyHours weeklyMinutes what wholeDaysOn withdrawn withdrawnNotes withdraws wonDealId words
  wordsBeside worklist workspaceBaseTotalOpenMinor workspaceId writeDown writeDownHints writeDownRappen writeOffThresholdMinor
  writtenOffBaseMinor writtenOffMinutes xmlBase64 year yearId zNumber zSeries
`
    .trim()
    .split(/\s+/),
);

/** By name, by verb: the parts another area shows ([path below the name, reads]); an empty list is the record's own. */
const VERDICTS: ReadonlyMap<string, ReadonlyMap<string, readonly (readonly [string, readonly string[]])[]>> = new Map(
  Object.entries(GUARDED).map(([name, { foreign, own }]) => [
    name,
    new Map([
      ...words(own ?? '').map((verb) => [verb, []] as const),
      ...Object.entries(foreign).flatMap(([verbs, verdict]) => {
        const parts: readonly (readonly [string, readonly string[]])[] = Array.isArray(verdict) ? [['', verdict as readonly string[]]] : Object.entries(verdict as Record<string, readonly string[]>);
        return words(verbs).map((verb) => [verb, parts] as const);
      }),
    ]),
  ]),
);

/** Every name somebody placed. For the guards. */
export const isPlacedName = (name: string): boolean => name === 'ok' || KNOWN.has(name) || VERDICTS.has(name);
/** Was this verb judged for this guarded name (or is the name no guarded one)? For the guards. */
export const isJudged = (verb: string, name: string): boolean => VERDICTS.get(name)?.has(verb) ?? true;

/**
 * The reads another area adds to `path` (`result.` of a call of `verb`): none for the record's own part, or null where
 * nobody placed it (every right).
 */
export function foreignReads(verb: string, path: string): readonly string[] | null {
  const [, name, ...below] = path.split('.');
  if (name === 'ok') return [];
  if (name === undefined) return null;
  const verbs = VERDICTS.get(name);
  if (verbs === undefined) return KNOWN.has(name) ? [] : null;
  const parts = verbs.get(verb);
  if (parts === undefined) return null;
  const read = below.join('.');
  const touches = (part: string): boolean => part === '' || read === '' || read === part || read.startsWith(`${part}.`) || part.startsWith(`${read}.`);
  return parts.flatMap(([part, reads]) => (touches(part) ? reads : []));
}

/** Every read of another area an answer of `verb` can ask. */
export const foreignNamesOf = (verb: string): readonly string[] => [...VERDICTS.values()].flatMap((verbs) => (verbs.get(verb) ?? []).flatMap(([, reads]) => reads));
