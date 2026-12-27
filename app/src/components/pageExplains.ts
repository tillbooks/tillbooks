/**
 * THE CLOSED LIST OF SENTENCES THAT LEAVE A PAGE FOR THE AGENT (lane file `agent-every-page.md`, step 4, his pick «All in the
 * agent»). Each entry is ONE fixed explanation of the page, looked up by its key, with the question it answers written by hand.
 *
 * What may stand here: a sentence that is true for every reader of the page at every moment. What may not: why a button is off,
 * a warning, a fact of a record or of a figure, the full text of something cut. Those stay at the spot (three checks failed
 * while a page could hand over a text of its own; `test/style/agent-door-guard.test.mjs` keeps the door closed).
 *
 * The question of an entry is `agentPanel.explain.<key>`. `body` and `articles` are message keys of the page's own catalogue:
 * the sentence at the spot and the sentence in the agent are the same one.
 */
export interface PageExplainEntry {
  body: readonly string[];
  /** Statutory citations. */
  articles?: readonly string[];
  /** Words of the catalogue a sentence is built with: placeholder → message key. */
  words?: Readonly<Record<string, string>>;
  /** Values a sentence is built with (a number of days, a name): the only thing a page may add, and only where named here. */
  values?: readonly string[];
  /** The question, when several entries answer the same one. */
  ask?: string;
  /** An example in fixed type under the text. */
  example?: string;
}

const entries = <K extends string>(list: Record<K, PageExplainEntry>): Record<K, PageExplainEntry> => list;

export const PAGE_EXPLAINS = entries({
  // The agent itself
  agentRecord: { body: ['agent.trust.statutoryNote'] },
  agentConnect: { body: ['agent.connect.intro'] },
  agentConfig: { body: ['agent.connect.config.hint', 'agent.connect.config.approve'] },
  // Inbox and approvals
  looseMoney: { body: ['attention.group.info'] },
  noticeChannels: { body: ['notifications.prefs.hint'] },
  noticeCloud: { body: ['notifications.prefs.cloudTier'] },
  // Bank
  bankAuto: { body: ['channel.auto.upOnly'] },
  bankByHand: { body: ['channel.filePathNote'] },
  bankConsent: { body: ['channel.managed.formIntro'] },
  settlementFeed: { body: ['settlementFeed.hint'] },
  // Mail and texts
  draftSend: { body: ['draft.review.note'] },
  mailApps: { body: ['mail.connect.supported'] },
  mailPassword: { body: ['mail.connect.no_password'] },
  textVariables: { body: ['dispatch.texts.variablesHint'] },
  textPreview: { body: ['dispatch.texts.previewHint'] },
  writingStyle: { body: ['voice.corpus.note'] },
  writingModel: { body: ['runtime.download.once', 'runtime.picker.updates'] },
  templateLogo: { body: ['docTemplate.logoNote'] },
  templateColumns: { body: ['docTemplate.columnsNote'] },
  // Dunning
  dunningPurpose: { body: ['dunning.subtitle'] },
  dunningLevels: { body: ['dunning.config.hint'] },
  dunningInterval: { body: ['dunning.config.intervalHint'] },
  dunningDeadline: { body: ['dunning.config.deadlineHint'] },
  // Invoices and open items
  termsContact: { ask: 'terms', body: ['invoice.terms.fromTerms'], values: ['name', 'days'] },
  termsContactNow: { ask: 'terms', body: ['invoice.terms.fromTermsImmediate'], values: ['name'] },
  termsCompany: { ask: 'terms', body: ['invoice.terms.fromDefault'], values: ['name', 'days'] },
  termsNone: { ask: 'terms', body: ['invoice.terms.fromNone'], values: ['name'] },
  termsContactRule: { ask: 'terms', body: ['invoice.terms.fromTermsRule'], values: ['name', 'terms'] },
  termsCompanyRule: { ask: 'terms', body: ['invoice.terms.fromDefaultRule'], values: ['name', 'terms'] },
  termsOrder: { ask: 'terms', body: ['invoice.terms.fromOrder'], values: ['terms'] },
  termsFixed: { ask: 'terms', body: ['agentPanel.say.terms'] },
  payReference: { body: ['invoice.terms.referencePending'] },
  qrPart: { body: ['invoice.qr.pendingIssue'] },
  qrrReference: { ask: 'reference', body: ['invoice.qr.referenceHelp.qrr.body'] },
  scorReference: { ask: 'reference', body: ['invoice.qr.referenceHelp.scor.body'] },
  openMeans: { body: ['agentPanel.say.open'] },
  expectedMeans: { body: ['agentPanel.say.expected'] },
  vatRate: { body: ['agentPanel.say.vatRate'] },
  lateInterest: { body: ['agentPanel.say.lateInterest'] },
  ageing: { body: ['openItems.tiles.help.body'] },
  recurring: { body: ['recurring.lede'] },
  paymentMatch: { body: ['payment.prompt.start'] },
  paymentReference: { body: ['payment.reference.hint'] },
  bankBalance: { body: ['dashboard.tileTip.bank_balance'] },
  // Purchasing, stock and items
  receiptDate: { body: ['goodsReceipt.dateIsFixed'] },
  newLot: { body: ['goodsReceipt.form.newLotHint'] },
  returnedSerial: { body: ['goodsReceipt.form.serialReturnHint'] },
  newSerial: { body: ['goodsReceipt.form.serialHint'] },
  supplierMinimum: { body: ['sup.minimum.info'] },
  importVat: { body: ['landedCosts.form.deductibleInfo'] },
  varianceAccount: { body: ['landedCosts.form.varianceInfo'] },
  netRealisable: { body: ['invValuation.nrvHint'] },
  methodReason: { body: ['invValuation.reasonHint'] },
  movementSign: { body: ['invMovements.form.qtyHint'] },
  manySerials: { body: ['lotSerial.serials.field.numbersHint'] },
  reasonCode: { body: ['reasonCodes.addInfo'] },
  qrText: { body: ['capture.qr.hint'] },
  projectRate: { body: ['project.editor.fxRateHint'] },
  triggerValue: { body: ['automation.form.templateHint'] },
  // Fixed assets
  depreciationPreview: { body: ['assets.depreciation.subtitle'] },
  depreciationMethods: { body: ['assets.depreciation.methods.hint'] },
  assetReports: { body: ['assets.reports.explainer'] },
  // Wages
  wagePayment: { body: ['netpay.oss'] },
  wageFile: { body: ['payroll.help.body'], example: 'payroll.help.example' },
  // Reports
  trialTotals: { body: ['reports.trialBalance.totalsNetToZero'] },
  balanceOrder: { body: ['reports.balanceSheet.structure'] },
  incomeOrder: { body: ['reports.incomeStatement.structure'] },
  outsideChart: { body: ['reports.kmuClass.unclassifiedHint'] },
  // VAT
  vatMethodChange: { body: ['vat.binding.method'], words: { steuerperiode: 'vat.term.steuerperiode' }, articles: ['vat.binding.methodCite'] },
  vatEffective: { body: ['vat.consequence.effektiv'], words: { vorsteuer: 'vat.term.vorsteuer' } },
  vatNetRate: { body: ['vat.consequence.saldo'] },
  vatTimingChange: { body: ['vat.binding.timing'], articles: ['vat.binding.timingCite'] },
  vatAgreed: { body: ['vat.consequence.soll'] },
  vatReceived: { body: ['vat.consequence.ist'] },
  vatRhythm: { body: ['vat.binding.rhythm'], articles: ['vat.binding.rhythmCite'] },
  // The company, backups, running TILL
  legalForm: { body: ['setup.legalFormHint'] },
  newCompany: { body: ['setup.newHint'] },
  companyTerms: { ask: 'terms', body: ['company.terms.info'] },
  companyIban: { body: ['company.ibanHint'] },
  ebillSignUp: { body: ['ebillConfig.enrollmentExplainer'] },
  backNumbers: { body: ['backups.back.numbersWhy'] },
  shopNumbers: { body: ['umsatz.open.rule.numbersHint'] },
  leaveHosting: { body: ['sync.exit.body'] },
  managedOffer: { body: ['sync.tier.note'] },
  managedWhen: { body: ['journey.hosting.rung.managed.moreBody'] },
  hostingLocal: { body: ['journey.hosting.rung.local.hint'] },
  hostingSelf: { body: ['journey.hosting.rung.selfhost.hint'] },
  hostingManaged: { body: ['journey.hosting.rung.managed.hint'] },
  epoch: { body: ['sync.epoch.reset_hint'] },
  oneLedger: { body: ['journey.hosting.model'] },
  otherMachine: { body: ['journey.step.manual_note'] },
  diagnostics: { body: ['diagnostics.scope', 'diagnostics.captured.list', 'diagnostics.captured.never', 'diagnostics.at_rest'] },
  diagnosticsCap: { body: ['diagnostics.cap'] },
  sentReports: { body: ['feedback.log.cannot_confirm'] },
  ownSetting: { body: ['mySettings.json.hint'] },
  // Moved after the comparison of 26.12.2026: what stood at the spot although it only explains
  invoicePage: { ask: 'page', body: ['agentPanel.say.invoicePage'] },
  documentPage: { ask: 'page', body: ['agentPanel.say.documentPage'] },
  filterSigns: { ask: 'filterSigns', body: ['agentPanel.say.filterSigns'], example: 'agentPanel.say.filterSignsList' },
  filterSignsSigned: { ask: 'filterSigns', body: ['agentPanel.say.filterSignsSigned'], example: 'agentPanel.say.filterSignsList' },
  openItemsDifference: { body: ['openItems.mismatch.body', 'agentPanel.say.openItemsDifference'], values: ['list', 'ledger'] },
  billsDifference: { body: ['bills.reconciliation.mismatch', 'bills.reconciliation.hint'], values: ['difference', 'list', 'ledger'] },
  vatStep1: { ask: 'vatStep', body: ['vat.return.steps.why.1'] },
  vatStep3: { ask: 'vatStep', body: ['vat.return.steps.why.3'] },
  vatStep4: { ask: 'vatStep', body: ['vat.return.steps.why.4'] },
  vatStep5: { ask: 'vatStep', body: ['vat.return.steps.why.5'] },
  vatStep6: { ask: 'vatStep', body: ['vat.return.steps.why.6'] },
  vatDone5: { ask: 'vatStep', body: ['vat.return.steps.why.done5'] },
  vatDone6: { ask: 'vatStep', body: ['vat.return.steps.why.done6'] },
  vatRunning: { body: ['vat.return.periodNotEnded'] },
  vatReconMatch: { ask: 'vatRecon', body: ['vat.return.recon.matchNote'] },
  vatReconOpen: { ask: 'vatRecon', body: ['vat.return.recon.noCauses'] },
  vatReconNoAccount: { ask: 'vatRecon', body: ['vat.return.recon.noAccount'] },
  vatReconNotApplicable: { ask: 'vatRecon', body: ['vat.return.recon.notApplicable'] },
  vatFiled: { body: ['vat.return.filedRecomputed', 'vat.return.filedCorrection'] },
  balanceTies: { ask: 'reportTies', body: ['reports.reconciled.balance'] },
  ledgerTies: { ask: 'reportTies', body: ['reports.reconciled.ledger'] },
  reportTies: { ask: 'reportTies', body: ['reports.reconciled.trial'] },
  closeLeftOut: { ask: 'closingEntry', body: ['reports.generalLedger.closeLeftOut'], values: ['date'] },
  ledgerClosedYear: { ask: 'closingEntry', body: ['reports.generalLedger.closedYearNote'] },
  ledgerDebit: { ask: 'ledgerSide', body: ['reports.generalLedger.naturalSide.debit', 'reports.generalLedger.signFromStatement'] },
  ledgerCredit: { ask: 'ledgerSide', body: ['reports.generalLedger.naturalSide.credit', 'reports.generalLedger.signFromStatement'] },
  ledgerPriorYears: { body: ['reports.generalLedger.priorYears'], values: ['amount'] },
  expenseRing: { ask: 'expenseRing', body: ['dashboard.widget.expenses.info'], values: ['gross'] },
  expenseReductions: { ask: 'expenseRing', body: ['dashboard.widget.expenses.infoReductions'], values: ['reductions', 'net'] },
  moreTiles: { ask: 'moreTiles', body: ['dashboard.more_tiles'] },
  deniedTiles: { ask: 'moreTiles', body: ['dashboard.omitted_note'] },
  schedulerArmed: { ask: 'scheduler', body: ['runtime.scheduler.armed'] },
  schedulerTick: { ask: 'scheduler', body: ['runtime.scheduler.last_tick'], values: ['at'] },
  schedulerOff: { ask: 'scheduler', body: ['runtime.scheduler.off'] },
  syncOn: { ask: 'syncDial', body: ['sync.state.on.body'] },
  syncOff: { ask: 'syncDial', body: ['sync.state.off.body'] },
  offlineProof: { body: ['egress.scope.note', 'egress.setup.prompt', 'egress.limits.os', 'egress.limits.machine', 'egress.limits.disk', 'egress.limits.sockets', 'egress.limits.connections', 'egress.limits.lsof', 'egress.limits.trust_us', 'egress.model_download.note'] },
  agentSeat: { body: ['members.kindHint.agent'] },
  goodsWithoutCost: { body: ['costing.hint.goodsWithoutCost'], values: ['goods'] },
  costUnattributed: { body: ['costing.hint.unattributable'] },
  costRateMissing: { body: ['costing.hint.costRateMissing'] },
  feedPath: { body: ['settlementFeed.field.feedPathHint'], values: ['path'] },
  tradeIn: { body: ['assets.disposal.tradeInInfo'] },
  assetInputTax: { body: ['assets.acquisition.taxCodeInfo'] },
  overReceipt: { body: ['goodsReceipt.overReceiptHint'] },
  runBeforeSkonto: { body: ['pay.skonto.beforeSkonto'] },
  turnoverDays: { body: ['umsatz.open.days.hint'] },
  turnoverPair: { body: ['umsatz.open.pair.hint'], values: ['other'] },
  turnoverInvoice: { body: ['umsatz.open.sale.hint'] },
  turnoverWaits: { body: ['umsatz.open.pair.waitsHint'], values: ['other'] },
  // The one sentence under a page's title
  houseBook: { ask: 'page', body: ['hausbuch.subtitle'] },
  extensions: { ask: 'page', body: ['plugin.lede'] },
  procurement: { ask: 'page', body: ['procurement.analytics.subtitle'] },
});

export type PageExplainKey = keyof typeof PAGE_EXPLAINS;

/** The message key of an entry's question. */
export function questionKey(of: PageExplainKey): string {
  const { ask } = PAGE_EXPLAINS[of] as PageExplainEntry;
  return ask === 'page' ? 'agentPanel.q.page' : `agentPanel.explain.${ask ?? of}`;
}
