/**
 * The fixed-asset verb surface, spread into `ACTIONS` as ONE line (the `fxActions` / `itemActions`
 * precedent), so several agents appending to the append-only registry at once collide over a line
 * rather than a block. H00's six `asset_category_*` verbs come first; H01's six `asset_*` master
 * verbs (create/update/get/list/search/archive) come after them, in that append order.
 *
 * As with `item-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back. Every
 * field is camelCase and maps straight through to the engine verb (the boundary is
 * `additionalProperties: true`, validated in the engine). Three writes (create/update/archive) carry
 * `idempotencyKey` (§H-IDEMPOTENT); the three reads advertise `readOnlyHint`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createAssetCategory,
  updateAssetCategory,
  archiveAssetCategory,
  listAssetCategories,
  getAssetCategory,
  resolveAssetCategoryDefaults,
  createAsset,
  updateAsset,
  getAsset,
  listAsset,
  searchAsset,
  archiveAsset,
  previewDepreciation,
  scheduleDepreciation,
  listDepreciationMethods,
  setMethodEnabled,
  assetAcquire,
  assetAddCapitalisation,
  assetTransactionList,
  assetTransactionGet,
  createAssetLocation,
  updateAssetLocation,
  archiveAssetLocation,
  listAssetLocation,
  getAssetLocation,
  assetTransfer,
  assetTransferHistory,
  assetDepreciationRunCreate,
  assetDepreciationRunPreview,
  assetDepreciationRunInputSave,
  assetDepreciationRunPost,
  assetDepreciationRunReverse,
  assetDepreciationRunGet,
  assetDepreciationRunList,
  assetDispose,
  assetDisposalPreview,
  assetDisposalGet,
  assetLedgerGet,
  assetLedgerList,
  assetOpeningBalance,
  assetReconciliationReport,
  assetReconciliationCheck,
  assetTransactionReverse,
  assetCapitaliseFromBill,
  assetBillCandidates,
  assetDraftsFromBills,
  assetExtraDepreciation,
  assetReduceCost,
  assetReduceCostPreview,
  assetCostCenterSharesSet,
  assetPlanList,
  assetPlanSet,
  assetCostCenterSharesList,
  assetCostCenterKey,
  prevalidateAssetReduceCost,
  assetMethodChange,
  assetMethodChangeList,
  assetPrivateSharePreview,
  assetSplit,
  assetInputTaxZeitwert,
  assetPrivateSharePost,
  assetPrivateShareReverse,
  assetPrivateShareList,
} from '../core/assets/index.js';
import type { ActionKind } from './actionKind.js';

export interface AssetActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The H00 verbs, in append order. */
export function assetActions(h: AssetActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;

  /** One value or several, for a list filter whose verb accepts both. Declared with `anyOf` rather
   * than a bare `STR`, because the dispatcher's declared-type gate rejects an array against a string
   * before the verb runs: the engine has always taken an array, and only the schema said otherwise. */
  const STR_OR_LIST = { anyOf: [{ type: 'string' }, { type: 'array', items: STR }] } as const;

/** What both the preview and the booking of a refund take (US-H02.13). */
const REDUCE_COST = {
  assetId: STR,
  date: STR,
  amountRappen: INT,
  debitAccountId: STR,
  vendorCreditId: STR,
  refundOf: STR,
  taxCode: STR,
  inputTaxRappen: INT,
  vatAccountId: STR,
  treatment: STR,
  correctionAccountId: STR,
  depreciationStartDate: STR,
};

  // D241 (area 11 picks): the category's degressive rate (an-cat-rate), VAT property kind
  // (an-cat-property-kind), Saldo rate (an-ch-saldo) and ESTV class with its Merkblatt rate.
  const CATEGORY_D241 = { decliningRateBp: INT, vatPropertyKind: STR, saldoRateBp: INT, estvClass: STR, taxMaxRateBp: INT } as const;
  // D241: the asset's own depreciation start and its descriptive fields (master.ts ASSET_EXTRA_FIELDS).
  const ASSET_D241 = {
    depreciationStartDate: STR,
    purchaseCurrency: STR,
    purchaseAmountMinor: INT,
    purchaseFxRate: STR,
    costCenterId: STR,
    supplierContactId: STR,
    purchaseDocumentType: STR,
    purchaseDocumentId: STR,
    insuranceValueRappen: INT,
    inputTaxRappen: INT,
    vatPropertyKind: STR,
    privateShareBp: INT,
    ownership: STR,
    leaseRemainingRappen: INT,
    leaseEndDate: STR,
    pledged: BOOL,
    retentionOfTitle: BOOL,
    unitName: STR,
  } as const;

  const CATEGORY_PATCH = {
    type: 'object',
    properties: {
      ...CATEGORY_D241,
      name: STR,
      description: STR,
      depreciationMethod: STR,
      usefulLifeMonths: INT,
      residualValuePct: INT,
      residualValueRappen: INT,
      glAssetAccountId: STR,
      glAccumDeprAccountId: STR,
      glDeprExpenseAccountId: STR,
      defaultCostCenterId: STR,
    },
  } as const;

  // The H01 update patch. Descriptive fields plus the financial baseline: the engine allows the
  // baseline only while the asset is draft (financial_fields_locked otherwise), the schema stays open
  // so a draft edit and a locked-field-rejection are both expressible on one verb.
  const ASSET_PATCH = {
    type: 'object',
    properties: {
      ...ASSET_D241,
      decliningRateBp: INT,
      totalEstimatedUnits: INT,
      name: STR,
      description: STR,
      acquisitionDate: STR,
      acquisitionCostRappen: INT,
      depreciationMethod: STR,
      usefulLifeMonths: INT,
      residualValuePct: INT,
      residualValueRappen: INT,
      glAssetAccountId: STR,
      glAccumDeprAccountId: STR,
      glDeprExpenseAccountId: STR,
      locationId: STR,
      responsibleUserId: STR,
      serialNumber: STR,
      barcode: STR,
      manufacturer: STR,
      model: STR,
      warrantyUntil: STR,
      notes: STR,
    },
  } as const;

  return [
    ctxAction(
      'asset_category_create',
      'write:correctable:internal',
      'Create a fixed-asset category carrying the defaults every asset created under it inherits (H01): a depreciation method (straight_line | declining_balance | units_of_production | none), a useful life in months, a residual value (basis points or absolute Rappen), the three GL accounts (cost=asset, accumulated depreciation=asset/liability contra, depreciation expense=expense), and an optional default cost centre. code is 1-20 chars, unique per workspace case-insensitively (duplicate_code). Wrong account types are refused with invalid_account_type before any write.',
      ctxSchema(
        {
          code: STR,
          name: STR,
          description: STR,
          depreciationMethod: STR,
          usefulLifeMonths: INT,
          residualValuePct: INT,
          residualValueRappen: INT,
          glAssetAccountId: STR,
          glAccumDeprAccountId: STR,
          glDeprExpenseAccountId: STR,
          defaultCostCenterId: STR,
          ...CATEGORY_D241,
          idempotencyKey: STR,
        },
        ['code', 'name', 'glAssetAccountId', 'glAccumDeprAccountId', 'glDeprExpenseAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => createAssetCategory(ctx, as(input)),
    ),
    ctxAction(
      'asset_category_update',
      'write:reversible:internal',
      'Edit a fixed-asset category through a patch object. The same validation as create applies (account types, useful life, residual bounds); code is immutable through this verb. Only the fields present in patch change.',
      ctxSchema({ categoryId: STR, patch: CATEGORY_PATCH, idempotencyKey: STR }, ['categoryId', 'idempotencyKey']),
      (ctx, input) => updateAssetCategory(ctx, as(input)),
    ),
    ctxAction(
      'asset_category_archive',
      'write:correctable:internal',
      'Soft-archive a category (active=false): it leaves the default picker but stays resolvable for historical assets. Refused with category_in_use while any asset (even disposed) still references it. Deletion is never offered (a category must stay resolvable for its assets whole depreciable life).',
      ctxSchema({ categoryId: STR, idempotencyKey: STR }, ['categoryId', 'idempotencyKey']),
      (ctx, input) => archiveAssetCategory(ctx, as(input)),
    ),
    ctxAction(
      'asset_category_list',
      'read',
      'List the workspace fixed-asset categories, ordered by code. Optional active filter (true = only live, false = only archived) and a case-insensitive search over code and name. Accepts a savedViewId (G00 saved-view seam).',
      ctxSchema({ active: BOOL, search: STR, savedViewId: STR }),
      (ctx, input) => listAssetCategories(ctx, as(input)),
    ),
    ctxAction(
      'asset_category_get',
      'read',
      'Read one fixed-asset category by id, archived or not.',
      ctxSchema({ categoryId: STR }, ['categoryId']),
      (ctx, input) => getAssetCategory(ctx, as(input)),
    ),
    ctxAction(
      'asset_category_resolve_defaults',
      'read',
      'Resolve the FULL default set for a category so an agent can create an asset (H01) with no further questions: the depreciation trio, the three GL accounts as id+number+name, and the optional cost centre. An archived category is refused with category_archived (choose another or un-archive first).',
      ctxSchema({ categoryId: STR }, ['categoryId']),
      (ctx, input) => resolveAssetCategoryDefaults(ctx, as(input)),
    ),

    // --- H01, the Asset Master ------------------------------------------------------------------
    ctxAction(
      'asset_create',
      'write:correctable:internal',
      'Create a capitalised fixed asset FROM a category (H00), inheriting its depreciation method, useful life, residual rule and three GL accounts; only name, acquisitionDate and acquisitionCostRappen (Rappen, >0) are required. Any of depreciationMethod/usefulLifeMonths/residualValuePct/residualValueRappen/the three GL account ids may OVERRIDE the inherited default at creation. number is optional (a unique FA-#### is generated if omitted; a manual one is unique per workspace case-insensitively, else duplicate_number). An archived category is refused with category_archived. The asset is created in status=draft; its financial baseline is immutable once a posted acquisition (H02) moves it out of draft. A serial number and maker another asset has warn same_serial_number with that asset (assets.same_serial).',
      ctxSchema(
        {
          categoryId: STR,
          number: STR,
          name: STR,
          description: STR,
          acquisitionDate: STR,
          acquisitionCostRappen: INT,
          depreciationMethod: STR,
          usefulLifeMonths: INT,
          decliningRateBp: INT,
          totalEstimatedUnits: INT,
          residualValuePct: INT,
          residualValueRappen: INT,
          glAssetAccountId: STR,
          glAccumDeprAccountId: STR,
          glDeprExpenseAccountId: STR,
          locationId: STR,
          responsibleUserId: STR,
          serialNumber: STR,
          barcode: STR,
          manufacturer: STR,
          model: STR,
          warrantyUntil: STR,
          notes: STR,
          ...ASSET_D241,
          idempotencyKey: STR,
        },
        ['categoryId', 'name', 'acquisitionDate', 'acquisitionCostRappen', 'idempotencyKey'],
      ),
      (ctx, input) => createAsset(ctx, as(input)),
    ),
    ctxAction(
      'asset_update',
      'write:reversible:internal',
      'Edit an asset through a patch object. Descriptive fields (name, description, location, responsible, serial, barcode, manufacturer, model, warranty, notes) change freely while the asset is non-terminal. The financial baseline (acquisitionDate, acquisitionCostRappen, the depreciation trio, decliningRateBp, totalEstimatedUnits, the three GL accounts) may change ONLY while the asset is still draft: once a posted acquisition or depreciation exists, any such field in the patch is refused with financial_fields_locked and nothing is written (use a correction flow instead). A disposed or archived asset is refused with asset_terminal. A changed serial number or maker that another asset has warns same_serial_number.',
      ctxSchema({ assetId: STR, patch: ASSET_PATCH, idempotencyKey: STR }, ['assetId', 'idempotencyKey']),
      (ctx, input) => updateAsset(ctx, as(input)),
    ),
    ctxAction(
      'asset_get',
      'read',
      'Read one fixed asset by id, including its resolved financial baseline, the three GL accounts it will post against, status and the convenience columns (accumulated depreciation, net book value) later specs maintain.',
      ctxSchema({ assetId: STR }, ['assetId']),
      (ctx, input) => getAsset(ctx, as(input)),
    ),
    ctxAction(
      'asset_list',
      'read',
      'List the workspace fixed-asset register, ordered by number. Structured filters: categoryId, status, locationId, responsibleUserId, acquisitionYear (YYYY). Archived assets are hidden unless includeArchived=true or status is given explicitly. totals sums acquisition cost and net book value of the listed assets that are in use (active or fully_depreciated). Accepts a savedViewId (G00 saved-view seam).',
      ctxSchema({
        categoryId: STR,
        status: STR,
        locationId: STR,
        responsibleUserId: STR,
        acquisitionYear: STR,
        includeArchived: BOOL,
        savedViewId: STR,
      }),
      (ctx, input) => listAsset(ctx, as(input)),
    ),
    ctxAction(
      'asset_search',
      'read',
      'Full-text search the register over number, name, serial number, barcode and notes (case-insensitive substring). An empty query returns no rows.',
      ctxSchema({ query: STR }, ['query']),
      (ctx, input) => searchAsset(ctx, as(input)),
    ),
    ctxAction(
      'asset_archive',
      'write:correctable:internal',
      'Soft-archive an asset (status=archived): it leaves the active register but stays readable. Refused with asset_in_use while the asset is active or fully_depreciated (an asset the ledger still depends on cannot be hidden; dispose it via H06 instead). Only a draft or already-terminal asset may be archived.',
      ctxSchema({ assetId: STR, idempotencyKey: STR }, ['assetId', 'idempotencyKey']),
      (ctx, input) => archiveAsset(ctx, as(input)),
    ),

    // --- H03, depreciation methods & engine -----------------------------------------------------
    // Pure, side-effect-free calculators (OP12): amounts are computed FROM the H01 asset master and
    // posted by NOBODY here (H04 posts). The three reads advertise readOnlyHint; the one write is the
    // per-workspace method-enablement flag.
    ctxAction(
      'asset_depreciation_preview',
      'read',
      'Preview what a depreciation run of this period would book, to the Rappen, for a list of assetIds, or for every asset on the books when assetIds is omitted. It reads the SAME sources as asset_depreciation_run_create: the asset (method, useful life, decliningRateBp, totalEstimatedUnits), the workspace run settings (assets.pro_rata, assets.declining_base, the Sofortabschreibung share, assets.period_gap) and the period inputs below, so months never booked are caught up here too. period is YYYY-MM, YYYY-Qn or a year. A year is the business year, named YYYY where it is the calendar year and YYYY/YY where it is not (2026/27 from July 2026); another name is refused invalid_period with meant[], the names and months it could mean. A quarter the closing date falls into, and quarters and years of a business year that begins in the middle of a month, are refused invalid_period (reason crosses_closing_date, months_only): run the months. Returns one result per asset: amountRappen (integer Rappen), isFinal (this period lands NBV on residual), projectedNbvAfterRappen (never below residual), fromPeriod and months when it charges several months, gapMonths when it catches some up, unitsProduced or daysInService when the amount follows them, and a reason when zero (the reasons of the run\'s skipped[]: already_at_residual | period_already_processed | non_depreciable | not_yet_in_service | asset_draft (no purchase posted yet) | asset_terminal | asset_posting_reversed | missing_production_data | missing_units_estimate | missing_declining_rate | already_charged_this_year | immediate_rest_without_rate | starts_later (its first charged month comes later) | zero_amount, and period_gap where assets.period_gap = reject refuses the run). Writes NOTHING. The period inputs, the same as the run\'s: proRata full_period | actual_days | next_month (default: the setting); unitsByAsset maps assetId to the whole units produced; daysByAsset maps assetId to the days in service in that month (1 to its length, in the start month at most the days from the start on), only for a month, only for an asset the call selects, only under actual_days and only for a straight_line or declining_balance asset, else invalid_input with the reason. A rate or total units are values of the asset: paramsByAsset is refused (invalid_input, reason stored_on_asset); store them with asset_update on a draft or asset_method_change after. A foreign or unknown assetId is rejected with not_found before any calculation (§H-TENANT).',
      ctxSchema(
        {
          period: STR,
          assetIds: { type: 'array', items: STR },
          proRata: STR,
          unitsByAsset: { type: 'object' },
          daysByAsset: { type: 'object' },
        },
        ['period'],
      ),
      (ctx, input) => previewDepreciation(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_schedule',
      'read',
      'Project the full remaining depreciation schedule for ONE asset from fromPeriod (YYYY-MM, inclusive) to an optional toPeriod, charged with the workspace run settings as the runs charge (proRata overrides the rule), never before the asset\'s next due month. The rate and the total units are the asset\'s own: params is refused (invalid_input, reason stored_on_asset), a missing rate answers the warning missing_declining_rate. Returns ordered ScheduleLine rows (period, amountRappen, projectedAccumRappen, projectedNbvRappen, isFinal); the final line residual-adjusts so the lines sum to exactly cost minus residual. A units_of_production asset needs a unitsForecast map (period to units) or the projection returns incomplete with a units_forecast_required warning rather than inventing usage. catchUp: true returns the plan of the runs to come instead: it starts at the asset\'s next due month, marks months never booked skipped, and follows the workspace\'s run settings (under assets.period_gap = reject a gap keeps the plain projection). Writes nothing; a foreign assetId is not_found (§H-TENANT).',
      ctxSchema(
        {
          assetId: STR,
          fromPeriod: STR,
          toPeriod: STR,
          proRata: STR,
          unitsForecast: { type: 'object' },
          catchUp: BOOL,
        },
        ['assetId', 'fromPeriod'],
      ),
      (ctx, input) => scheduleDepreciation(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_methods',
      'read',
      'List the registered depreciation methods (straight_line | declining_balance | units_of_production | none) with this workspace enablement flags. Each descriptor carries labelKey, descriptionKey, requiresUnits, requiresRate and enabled. A disabled method is hidden from the H00 category / H01 asset method pickers. Read-only.',
      ctxSchema({}),
      (ctx) => listDepreciationMethods(ctx),
    ),
    ctxAction(
      'asset_depreciation_method_set_enabled',
      'write:reversible:internal',
      'Enable or disable a depreciation method for this workspace (a setup action). Absence means enabled, so this only records a method switched off. The none method can never be disabled (a non-depreciating asset must always be expressible), refused with method_locked. An unknown methodKey is unknown_method. Idempotent on the (workspace, method) row.',
      ctxSchema({ methodKey: STR, enabled: BOOL, idempotencyKey: STR }, ['methodKey', 'enabled', 'idempotencyKey']),
      (ctx, input) => setMethodEnabled(ctx, as(input)),
    ),
    // --- H02, Asset Acquisition (MONEY PATH: posts the capitalisation journal) -------------------
    ctxAction(
      'asset_acquire',
      'write:correctable:books',
      'Record the PRIMARY acquisition of a draft fixed asset (H02): the first financial event, which capitalises the asset. In ONE atomic transaction it writes a sub-ledger asset_transaction (type=acquisition) AND posts the balanced GL journal via A02 (Dr the asset GL account inherited from the category, Cr the chosen creditAccountId, for acquisitionCostRappen), then moves the asset draft -> active and confirms its cost base. creditAccountId must be a real asset/liability/equity account (credit_account_wrong_type otherwise; invalid_credit_account when missing or foreign). An optional residualValueRappen (0..cost) overrides the residual; optional costCenterId stamps both legs; optional source (manual|vendor_bill|project|opening) + sourceDocumentId link the event (source_document_not_found if the id does not resolve). Refused with invalid_cost (cost <= 0), asset_not_acquirable (disposed/archived), already_acquired (a primary acquisition already exists), invalid_residual, or period_locked (date in a hard-locked A03 period). After success the H01 financial-field lock is active. Idempotent on idempotencyKey: a replay returns the original {asset, transaction, journalEntry} and posts no second entry. D241: an-acq-vat takes taxCode and inputTaxRappen (an effektiv book only, else input_tax_not_claimable; the Vorsteuer goes to vatAccountId or assets.input_tax_account, 1171); an-ch-leasing refuses a leased asset (asset_leased_not_capitalised) unless assets.leased_capitalise allows it; an-ch-capitalise-min: below assets.capitalise_min_rappen the purchase is booked as an expense on the asset expense account with an expensed event row and the draft archived (expensedBelowLimit, warning expensed_below_limit; undone by asset_transaction_reverse) under assets.below_threshold_booking = expense (default), or refused below_capitalisation_threshold under refuse; capitaliseBelowThreshold with its capitaliseBelowThresholdReason capitalises anyway, audited.',
      ctxSchema(
        {
          assetId: STR,
          date: STR,
          acquisitionCostRappen: INT,
          creditAccountId: STR,
          // D241 an-acq-vat, an-ch-capitalise-min.
          taxCode: STR,
          inputTaxRappen: INT,
          vatAccountId: STR,
          capitaliseBelowThreshold: BOOL,
          capitaliseBelowThresholdReason: STR,
          residualValueRappen: INT,
          costCenterId: STR,
          source: STR,
          sourceDocumentId: STR,
          description: STR,
          idempotencyKey: STR,
        },
        ['assetId', 'date', 'acquisitionCostRappen', 'idempotencyKey'],
      ),
      (ctx, input) => assetAcquire(ctx, as(input)),
    ),
    ctxAction(
      'asset_add_capitalisation',
      'write:correctable:books',
      'Capitalise ADDITIONAL cost onto an already-acquired asset (H02): an improvement or major overhaul. In ONE atomic transaction it writes a sub-ledger asset_transaction (type=additional_capitalisation) AND posts the same balanced Dr asset / Cr creditAccountId pattern via A02 for amountRappen, then raises the asset acquisition_cost_rappen and net_book_value_rappen by that amount (accumulated depreciation is left unchanged; residual and useful life are untouched). It never lowers a cost: a negative amount answers invalid_cost with reason negative_amount and a hint naming the way for a price cut after the purchase. Requires a live asset carrying a primary acquisition (not_acquired otherwise; asset_not_acquirable when disposed/archived). Same credit-account, source-document and period rules as asset_acquire. Idempotent on idempotencyKey.',
      ctxSchema(
        {
          assetId: STR,
          date: STR,
          amountRappen: INT,
          creditAccountId: STR,
          costCenterId: STR,
          source: STR,
          sourceDocumentId: STR,
          description: STR,
          idempotencyKey: STR,
        },
        ['assetId', 'date', 'amountRappen', 'creditAccountId', 'idempotencyKey'],
      ),
      (ctx, input) => assetAddCapitalisation(ctx, as(input)),
    ),
    ctxAction(
      'asset_transaction_list',
      'read',
      'List the financial-event history of one asset (H02), ordered oldest first: every asset_transaction row with its type, date, capitalised amount (deltaCostRappen), the GL journal entry it posted (journalEntryId) and any source-document link. Optional type filter (acquisition | additional_capitalisation).',
      ctxSchema({ assetId: STR, type: STR }, ['assetId']),
      (ctx, input) => assetTransactionList(ctx, as(input)),
    ),
    ctxAction(
      'asset_transaction_get',
      'read',
      'Read one fixed-asset sub-ledger transaction by id (H02), including the GL journal entry it posted and its source-document link.',
      ctxSchema({ id: STR }, ['id']),
      (ctx, input) => assetTransactionGet(ctx, as(input)),
    ),

    // --- H05, Asset Transfer & Location (NON-POSTING: no journal entry is ever created) ----------
    ctxAction(
      'asset_location_create',
      'write:correctable:internal',
      'Create a workspace fixed-asset location (a physical place assets live: a hall, a floor, a branch). code is 1-30 chars, unique per workspace case-insensitively (duplicate_code); an optional parentId nests it under another location for a light hierarchy (a foreign or missing parent is not_found). Locations are the primary filter dimension of the register and the target of asset_transfer.',
      ctxSchema(
        { code: STR, name: STR, description: STR, parentId: STR, idempotencyKey: STR },
        ['code', 'name', 'idempotencyKey'],
      ),
      (ctx, input) => createAssetLocation(ctx, as(input)),
    ),
    ctxAction(
      'asset_location_update',
      'write:reversible:internal',
      'Edit a fixed-asset location through a patch object (name, description, parentId). code is immutable through this verb. Setting a parentId that would close a hierarchy loop is refused with location_cycle; parentId null or "" clears it back to a root location. Only the fields present in patch change.',
      ctxSchema(
        { locationId: STR, patch: { type: 'object', properties: { name: STR, description: STR, parentId: STR } }, idempotencyKey: STR },
        ['locationId', 'idempotencyKey'],
      ),
      (ctx, input) => updateAssetLocation(ctx, as(input)),
    ),
    ctxAction(
      'asset_location_archive',
      'write:correctable:internal',
      'Soft-archive a location (active=false): it leaves the transfer/asset pickers but stays resolvable for historical assets. Refused with location_in_use while any non-disposed asset still references it (move those assets away first). Deletion is never offered (a location must stay resolvable for the transfer history that names it). Idempotent: archiving an already-archived location succeeds and writes nothing.',
      ctxSchema({ locationId: STR, idempotencyKey: STR }, ['locationId', 'idempotencyKey']),
      (ctx, input) => archiveAssetLocation(ctx, as(input)),
    ),
    ctxAction(
      'asset_location_list',
      'read',
      'List the workspace fixed-asset locations, ordered by code. Optional filters: active (true = only live, false = only archived), parentId (a location id, or null for the roots), and a case-insensitive search over code and name. Accepts a savedViewId (G00 saved-view seam).',
      ctxSchema({ active: BOOL, parentId: STR, search: STR, savedViewId: STR }),
      (ctx, input) => listAssetLocation(ctx, as(input)),
    ),
    ctxAction(
      'asset_location_get',
      'read',
      'Read one fixed-asset location by id, archived or not.',
      ctxSchema({ locationId: STR }, ['locationId']),
      (ctx, input) => getAssetLocation(ctx, as(input)),
    ),
    ctxAction(
      'asset_transfer',
      'write:correctable:internal',
      'Transfer one or many active fixed assets to a new location and/or a new responsible person (custodian). NON-POSTING by design: it writes one immutable asset_transfer history row per asset (capturing the old and new location/responsible, the effective date and an optional reason) and updates each asset location_id / responsible_user_id, but changes NO financial field and creates NO journal entry. assetIds is 1..N (bulk supported, all-or-nothing); at least one of toLocationId / toResponsibleUserId must be supplied (nothing_to_transfer otherwise). Refused with location_inactive (target location archived), asset_not_transferable (any selected asset is disposed or archived, listing the offenders), or not_found (a foreign asset or location, §H-TENANT). Idempotent on idempotencyKey: a replay returns the original {transactions, assets, summary} and writes no second history row.',
      ctxSchema(
        {
          assetIds: { type: 'array', items: STR },
          toLocationId: STR,
          toResponsibleUserId: STR,
          effectiveDate: STR,
          reason: STR,
          idempotencyKey: STR,
        },
        ['assetIds', 'effectiveDate', 'idempotencyKey'],
      ),
      (ctx, input) => assetTransfer(ctx, as(input)),
    ),
    ctxAction(
      'asset_transfer_history',
      'read',
      'List the complete transfer history of one asset (H05), ordered oldest first: every asset_transfer row with its effective date, from/to location, from/to responsible person and reason. Read-only; no financial figure is ever part of a transfer.',
      ctxSchema({ assetId: STR }, ['assetId']),
      (ctx, input) => assetTransferHistory(ctx, as(input)),
    ),

    // --- H04, Depreciation Run & Posting (MONEY PATH: posts the period-end depreciation journal) ----
    ctxAction(
      'asset_depreciation_run_preview',
      'read',
      'What a depreciation run would book, without writing anything (H04): the same calculation asset_depreciation_run_create persists, refusing the same input in the same words, for the same input (period YYYY-MM, YYYY-Qn or the business year YYYY or YYYY/YY, assetIds, excludeAssetIds, categoryId, costCenterId, unitsByAsset, proRata, daysByAsset, postingGranularity). lines[] has one row per asset charged: assetId, assetNumber, assetName, nbvBeforeRappen (what the books say today), amountRappen and nbvAfterRappen (what the run would book), isFinal, unitsProduced, proRata and daysInService (the rule and the stated days the amount follows), fromPeriod, months, monthAmounts (each month with its amount), the two GL account ids and costCenterId; the totals are the sums. byCostCenter[] is the same lines by cost centre: costCenterId (null: none), code, name, assets, amountRappen and lines[] (assetId, amountRappen), a line divided among cost centres under each of them. notIncluded[] names EVERY other asset that is not disposed or archived with its reason (non_depreciable | asset_draft | already_at_residual | asset_posting_reversed | period_already_processed | not_yet_in_service | starts_later | filtered_out | left_out | missing_production_data | missing_units_estimate | missing_declining_rate | already_charged_this_year | immediate_rest_without_rate | zero_amount), so lines and notIncluded together are the register. warnings[] names the months a line catches up (period_gap), an earlier run that holds months of the year before in this business year (earlier_year_in_year: runId, months, amountRappen, and unitsAssetNumbers, the assets by units whose share is not known; that run stays, reverse it or accept it), the months whose units are still asked for where a run already covers part of the period (units_open_months: from, to; give the units of those months alone) and figures saved under the calendar year (input_under_old_name). blocked is the refusal the create would give (period_locked, or period_gap while assets.period_gap is reject) or null. selectionHash goes into expectedSelectionHash of the create, so nobody books a figure they did not see; draftRunId is the draft that already holds exactly these lines, or null. bookedThrough is the latest month any asset in use is written off to and behindAssetIds the assets in use that are due for a month not after it. input is what was typed for this period through asset_depreciation_run_input_save. §H-TENANT: a foreign id is not_found.',
      ctxSchema(
        {
          period: STR,
          assetIds: { type: 'array', items: STR },
          excludeAssetIds: { type: 'array', items: STR },
          costCenterId: STR,
          categoryId: STR,
          postingGranularity: STR,
          unitsByAsset: { type: 'object' },
          proRata: STR,
          daysByAsset: { type: 'object' },
        },
        ['period'],
      ),
      (ctx, input) => assetDepreciationRunPreview(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_input_save',
      'write:reversible:internal',
      'Keep what was typed for a depreciation run that is not booked yet (H04): excludeAssetIds, unitsByAsset (whole units), description (the booking text, at most 500 characters), categoryId, costCenterId and postingGranularity (detailed | summarised), one state per period, replaced as a whole on each call (a field left out is empty). asset_depreciation_run_preview hands it back as input. It books nothing and no run reads it by itself: pass the values to the create and the post. It is cleared when a run of the period posts. §H-TENANT: a foreign asset, category or cost centre is not_found.',
      ctxSchema(
        {
          period: STR,
          excludeAssetIds: { type: 'array', items: STR },
          unitsByAsset: { type: 'object' },
          description: STR,
          categoryId: STR,
          costCenterId: STR,
          postingGranularity: STR,
          idempotencyKey: STR,
        },
        ['period', 'idempotencyKey'],
      ),
      (ctx, input) => assetDepreciationRunInputSave(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_create',
      'write:correctable:internal',
      'Create a DRAFT depreciation run for a period (H04): calculate the depreciation for every eligible asset via the H03 engine and persist a run header (status=draft) plus one line per asset that returned amount > 0, so a bookkeeper can review the proposed expense before anything hits the books. Eligible = status active/fully_depreciated, method != none, accumulated depreciation below cost minus residual, last_depreciation_period null or before the target period, not disposed. Optional filters narrow the set: assetIds (an explicit subset), categoryId, costCenterId, and excludeAssetIds (assets that stay out of this run: they stay due, are answered left_out in skipped[], and a later run of the same period without them left out charges exactly them, never twice). expectedSelectionHash (from asset_depreciation_run_preview) refuses run_changed and writes nothing when the register or the terms of an asset moved since the preview. unitsByAsset maps assetId to the WHOLE units produced this period and is what makes a units_of_production asset depreciable at all (TILL captures no production data of its own, so the run carries it; same shape as asset_depreciation_preview, and values must be non-negative safe integers up to 1e12 or the create is invalid_input). skipped[] reports assets that produced NO line, as {assetId, assetNumber, reason}: on an EXPLICIT assetIds list every named asset that produced no line is reported (non_depreciable | asset_draft | asset_terminal | already_at_residual | period_already_processed | filtered_out | missing_production_data | missing_units_estimate | missing_declining_rate | zero_amount), because naming an asset is an instruction about that asset; on a SWEEP the eligible register IS the selection, so only assets that reached the calculation are reported (missing_production_data | missing_units_estimate | missing_declining_rate | zero_amount). A units_of_production asset named EXPLICITLY in assetIds is refused, not merely reported, when the input can be corrected: missing_production_data (no figure supplied) or missing_units_estimate (the asset carries no totalEstimatedUnits, so there is no denominator to allocate over); a declining asset named explicitly without a stored rate is refused missing_declining_rate. Nothing is written in any of these cases. proRata (full_period | actual_days | next_month) replaces the setting assets.pro_rata for this run, is audited (override_pro_rata) and stored on every line; daysByAsset maps assetId to the days in service in the run month (a month run under actual_days, an asset the run selects, straight_line or declining_balance, at most the days from its start on, else invalid_input with the reason) and is stored on the line. paramsByAsset is refused (reason stored_on_asset): asset_depreciation_preview and asset_depreciation_run_preview with the same inputs name exactly what this run books. postingGranularity is detailed (one expense + one accum line per asset, the default) or summarised (grouped by account + cost centre); the per-asset lines exist either way for the sub-ledger audit. period is YYYY-MM, YYYY-Qn or a year. A year is the business year, named YYYY where it is the calendar year and YYYY/YY where it is not (2026/27 from July 2026); another name is refused invalid_period with meant[], the names and months it could mean. A quarter the closing date falls into, and quarters and years of a business year that begins in the middle of a month, are refused invalid_period (reason crosses_closing_date, months_only): run the months. warnings[] is the one of asset_depreciation_run_preview: tell the person before posting. Refused with invalid_period, period_locked (the period is hard-locked in A03) or run_already_exists (a draft for the same period and selection already exists, and the response names it). Writes NO journal (the post verb does). Idempotent on idempotencyKey and on the (period, selection) signature, where the signature is built from the LINES the run would write (asset, amount, production figure, stated days and pro-rata rule, the value and month each starts from, accounts and cost centre), so two creates over the same eligible set yield ONE draft however the filters or the units map were spelled. When there is nothing to charge, NO run is persisted at all: the answer is {ok:true, run:null, lines:[], empty:true, skipped:[...]}, computed fresh, so it is identical on every call however many times it is repeated and whatever key each call carries. A run header exists only where at least one asset is charged, which is why a finished period never leaves an outstanding draft in run_list for a period-close checklist to trip over. Once a period is POSTED its assets carry it as their last depreciation period, so nothing is eligible and a later create for that period returns exactly that empty answer, carrying alreadyPostedRunId: the id of the most recently posted run for the period (two disjoint selections can both post for one period). A foreign assetId is not_found (§H-TENANT).',
      ctxSchema(
        {
          period: STR,
          assetIds: { type: 'array', items: STR },
          excludeAssetIds: { type: 'array', items: STR },
          expectedSelectionHash: STR,
          costCenterId: STR,
          categoryId: STR,
          postingGranularity: STR,
          unitsByAsset: { type: 'object' },
          proRata: STR,
          daysByAsset: { type: 'object' },
          idempotencyKey: STR,
        },
        ['period', 'idempotencyKey'],
      ),
      (ctx, input) => assetDepreciationRunCreate(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_post',
      'write:correctable:books',
      'Post a reviewed DRAFT depreciation run (H04): in ONE atomic transaction it re-validates eligibility and the period-open state, posts one balanced GL journal via A02 (Dr the depreciation-expense account / Cr the accumulated-depreciation account for each line, source=asset_depreciation), writes one append-only asset_transaction (type=depreciation) per asset, advances every asset accumulated_depr_rappen / net_book_value_rappen / last_depreciation_period, sets a final asset to status=fully_depreciated, and marks the run posted with its journal_entry_id. postingDate defaults to the last day of the period; it may land later than the period (a late close) but never earlier than the first day of the run period, and an explicitly supplied date may not predate the acquisition date of any asset in the run (invalid_input names the field and a reason of before_period or before_acquisition). Refused with period_locked (the RUN period or the posting date is hard-locked: a posting date in an open year can never slip a charge past a sealed one), stale_draft with the reason that applies (accumulated_moved: its accumulated depreciation moved since the draft was calculated; valuation_moved: its net book value moved, for instance an asset_add_capitalisation landed while the draft was under review; period_moved: the month it is written off to moved, for instance a month was reversed and another booked; terms_changed: its method, life, rate or total changed and the charge comes to another amount or to other months; asset_terminal: it was disposed or archived; asset_missing), run_reversed. A stale draft is never recomputed, because that would silently change a figure the reviewer already approved: recreate the run. The optional description is the booking text of the journal entry and of each asset movement (at most 500 characters; default Abschreibung <period>). Idempotent on idempotencyKey AND on run status: a re-post of an already-posted run posts NO second journal and writes NO second asset_transaction, returning the original result (a double-post never double-counts). §H-TENANT: a foreign runId is not_found.',
      ctxSchema({ runId: STR, postingDate: STR, description: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => assetDepreciationRunPost(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_reverse',
      'write:correctable:books',
      'Reverse a POSTED depreciation run (H04) when a material error is found, without rewriting history: it calls A02 reverseEntry on the original journal (producing a new reversing entry), writes a compensating asset_transaction (type=depreciation_reversal) per line, restores every asset accumulated_depr_rappen / net_book_value_rappen / status / last_depreciation_period to its pre-run value (by delta), and marks the original run reversed with the reversing journal link. The original journal and the original run amounts are never mutated (§H-AUDIT). reverseDate defaults to the last day of the period and may not predate the first day of the run period (a reversal is booked forward, never before the charge it reverses: invalid_input names the field). The optional reason is recorded on the reversing entry description and on the compensating asset_transaction. Refused with run_not_posted (a draft), already_reversed, period_locked, later_split_exists while a split made after the run stands (undo the split first: the part took its share of what the run booked), and later_run_exists when a LATER run has already posted for one of the assets (the response names the blocking period): runs are reversed newest first, because the asset last_depreciation_period stays on the later run and the earlier period would otherwise be silently unrecoverable. A reversed run cannot be re-posted; a new run for the same period may be created afterwards. Idempotent on idempotencyKey. §H-TENANT: a foreign runId is not_found.',
      ctxSchema({ runId: STR, reason: STR, reverseDate: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => assetDepreciationRunReverse(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_get',
      'read',
      'Read one depreciation run by id (H04): the run header (period, status, granularity, total, asset count, the journal_entry_id it posted and the reversing link if reversed) plus every line, in register order (asset id, assetNumber, amount, accumulated-before/after, nbv-after, is_final, costCenterId, the two GL account ids the line posts against, and unitsProduced: the production figure a units_of_production amount was computed from, null for every other method, proRata and daysInService: the pro-rata rule and the stated days the amount follows, null on a line from before they were stored). It also answers stale (true when any DRAFT line is stale by the very condition asset_depreciation_run_post refuses with stale_draft: asset_missing, asset_terminal (disposed or archived), accumulated_moved, valuation_moved, period_moved or terms_changed; a posted or reversed run is never stale), staleReason (the reason of the first stale line in register order, which is the reason the post would refuse with, or null) and staleAssetIds (every asset whose line is stale). §H-TENANT: a foreign runId is not_found.',
      ctxSchema({ runId: STR }, ['runId']),
      (ctx, input) => assetDepreciationRunGet(ctx, as(input)),
    ),
    ctxAction(
      'asset_depreciation_run_list',
      'read',
      'List the workspace depreciation runs (H04), newest period first. Optional filters: period (exact, as the run is named), status (draft | posted | reversed, one or an array), and a from/to period window. Each run carries description (the booking text of its entry, null for a draft) and stale (true for a draft the post would refuse because its assets or their terms moved since). Read-only.',
      ctxSchema({
        period: STR,
        status: STR_OR_LIST,
        from: STR,
        to: STR,
      }),
      (ctx, input) => assetDepreciationRunList(ctx, as(input)),
    ),

    // --- H06, Asset Disposal (MONEY PATH: posts the terminal disposal journal) --------------------
    ctxAction(
      'asset_disposal_preview',
      'read',
      'Preview the exact disposal journal for an active or fully_depreciated fixed asset (H06) WITHOUT posting anything. Given the asset, a disposalDate, proceedsRappen (>= 0), a gainLossAccountId (an income or expense account) and, when proceeds > 0, a proceedsAccountId (a bank/receivable asset or a liability account), it returns the current cost / accumulated depreciation / net book value, the signed gainLossRappen (proceeds minus NBV: positive is a gain, negative a loss), and the full balanced journal_lines it WOULD post: Dr accumulated depreciation, Dr proceeds account, the book loss (Dr) or gain (Cr) on the gainLossAccountId, and Cr the asset cost account. The lines are the SAME lines asset_dispose posts, so the preview never disagrees with the posting. Pure read: it writes nothing, creates no journal and does NOT check the period lock, so it is exactly the tool for seeing what a disposal would book before finding out the period is sealed. Refused before any calculation with not_found (foreign asset, §H-TENANT), asset_already_disposed / asset_archived / asset_not_acquired (a draft has no cost basis), invalid_proceeds (negative or non-integer), invalid_gain_loss_account or invalid_proceeds_account (missing, foreign, or wrong type). Optional (D191): proceedsInvoiceId (an issued A10 sales invoice) and/or proceedsPaymentId (a standing A14 incoming payment; with both, the payment must settle that invoice) name the document the proceeds came with; it is stored on the disposal row (sourceDocumentType invoice or payment, the invoice when both) and asset_transaction_reverse then refuses proceeds_settled while it stands. Refused invalid_proceeds_document (reason not_found for a foreign or unknown id, not_an_invoice, not_issued, not_incoming, not_standing, payment_not_for_invoice, no_proceeds for a scrap). A payment given alone that lies wholly on one invoice (every allocation on it, nothing left on account) links that invoice (invoiceFromPayment true); otherwise the payment stays the link, warned proceeds_payment_spans_invoices (several invoices) or proceeds_payment_partly_unallocated (one invoice plus a remainder or another target). D192 (setting assets.proceeds_booking): under clear_via_document (default) a disposal linked to an invoice takes its proceeds FROM the invoice: the proceeds line debits the account of the invoice\'s ONE sale line (its credit outside 2200) for that line\'s booked CHF (never re-converted), with its cost centre and no tax code, so the sale and its VAT count once, on the invoice; proceedsRappen and proceedsAccountId are then optional and, when given, must equal the derived values (else invalid_input reason proceeds_from_document). Refused invalid_proceeds_document reason no_sale_line (no posted sale line, e.g. a migrated open item), sale_not_single_line (two or more sale lines: invoice the asset alone), proceeds_needs_invoice (a payment that does not lie wholly on one invoice: issue the invoice, allocate_payment, then dispose against it), invoice_already_cleared (another standing disposal resolves to this invoice, in both modes; also a trigger). A disposal and an invoice in different financial years (setting assets.cross_year_sale): post_abgrenzung (default) also posts ONE A38 Abgrenzung in the same transaction (accrued_income when handed over in the earlier year, deferred_income when invoiced in it; dated the earlier year\'s last day, its Rückbuchung the next day; returned as abgrenzung and in the preview), refuse answers sale_in_other_financial_year with suggestedDisposalDate; years further apart refuse years_not_adjacent; a locked Abgrenzung leg refuses period_locked with leg abgrenzung (reopen with unlock_period, or for a sealed period dispose unlinked onto a transit account and clear it by hand). A disposalDate after today refuses disposal_date_in_future; one before the day an earlier disposal of the asset was reversed refuses disposal_date_before_reversal (the asset is back on the books only from then). Warnings: sale_reduced (a credit note, Skonto or write-off on the invoice; the gain is stated before it), sale_in_other_month, abgrenzung_period_locked and abgrenzung_vat_return_ready (preview). Under book_proceeds the caller\'s proceeds are booked as before: proceeds_double_counted when the account is not a non-tax credit line of the invoice (2200 warns) or, for a payment link, any account the payment\'s entry moved; an invoice\'s own sale account is accepted (the manual clearing), warned proceeds_exceed_sale_line above its largest sale line, and refused sale_in_other_financial_year across a year end. Per call, proceedsBooking or crossYearSale may differ from the setting, stamped on the description and audited, with an optional proceedsBookingReason or crossYearSaleReason (D204: never required) (override_proceeds_booking, override_cross_year_sale). Without a link the disposal behaves as before and its reverse checks no proceeds.',
      ctxSchema(
        {
          assetId: STR,
          disposalDate: STR,
          proceedsRappen: INT,
          proceedsAccountId: STR,
          gainLossAccountId: STR,
          // D241 an-disp-related, an-disp-trade-in.
          relatedParty: BOOL,
          marketValueRappen: INT,
          tradeIn: BOOL,
          reason: STR,
          counterpartyName: STR,
          notes: STR,
          proceedsInvoiceId: STR,
          proceedsPaymentId: STR,
          proceedsBooking: STR,
          proceedsBookingReason: STR,
          crossYearSale: STR,
          crossYearSaleReason: STR,
        },
        ['assetId', 'disposalDate'],
      ),
      (ctx, input) => assetDisposalPreview(ctx, as(input)),
    ),
    ctxAction(
      'asset_dispose',
      'write:correctable:books',
      'Dispose an active or fully_depreciated fixed asset (H06): the TERMINAL financial event (sale, scrap, donation, write-off, retirement). In ONE atomic transaction it (a) posts ONE balanced GL journal via A02 (source=asset_disposal) clearing the asset cost (Cr) and its accumulated depreciation (Dr), recognising the proceeds (Dr the proceedsAccountId) and the resulting book gain (Cr) or loss (Dr) on the gainLossAccountId; (b) writes ONE append-only asset_transaction (type=disposal, deltaCostRappen = -cost, deltaAccumDeprRappen = -accumulated, proceedsRappen, gainLossRappen) naming that journal; and (c) moves the asset to status=disposed, forces net_book_value_rappen to 0 and stamps disposed_at / disposal_proceeds_rappen (cost and accumulated stay for historical reporting). The gain/loss SIGN is proceedsRappen minus net book value: proceeds above NBV credit the gain account, below NBV debit the loss account, exactly equal writes no gain/loss line. A scrap (proceedsRappen = 0) writes no proceeds line and needs no proceedsAccountId. After success the asset is permanently excluded from every future depreciation run (H03/H04 status filter) and asset_update refuses it with asset_terminal. Refused with not_found (foreign asset, §H-TENANT), asset_already_disposed (a second dispose: first wins, second is refused), asset_archived, asset_not_acquired (a draft has no cost basis), invalid_proceeds, invalid_gain_loss_account, invalid_proceeds_account, or period_locked (disposalDate in a hard-locked A03 period). A wrong disposal is corrected by reversing the journal (A02) plus a compensating asset_transaction, never an un-dispose. Idempotent on idempotencyKey: a replay returns the original {asset, transaction, journalEntry, gainLossRappen} and posts no second journal, appends no second transaction and re-flips no status. Optional (D191): proceedsInvoiceId (an issued A10 sales invoice) and/or proceedsPaymentId (a standing A14 incoming payment; with both, the payment must settle that invoice) name the document the proceeds came with; it is stored on the disposal row (sourceDocumentType invoice or payment, the invoice when both) and asset_transaction_reverse then refuses proceeds_settled while it stands. Refused invalid_proceeds_document (reason not_found for a foreign or unknown id, not_an_invoice, not_issued, not_incoming, not_standing, payment_not_for_invoice, no_proceeds for a scrap). A payment given alone that lies wholly on one invoice (every allocation on it, nothing left on account) links that invoice (invoiceFromPayment true); otherwise the payment stays the link, warned proceeds_payment_spans_invoices (several invoices) or proceeds_payment_partly_unallocated (one invoice plus a remainder or another target). D192 (setting assets.proceeds_booking): under clear_via_document (default) a disposal linked to an invoice takes its proceeds FROM the invoice: the proceeds line debits the account of the invoice\'s ONE sale line (its credit outside 2200) for that line\'s booked CHF (never re-converted), with its cost centre and no tax code, so the sale and its VAT count once, on the invoice; proceedsRappen and proceedsAccountId are then optional and, when given, must equal the derived values (else invalid_input reason proceeds_from_document). Refused invalid_proceeds_document reason no_sale_line (no posted sale line, e.g. a migrated open item), sale_not_single_line (two or more sale lines: invoice the asset alone), proceeds_needs_invoice (a payment that does not lie wholly on one invoice: issue the invoice, allocate_payment, then dispose against it), invoice_already_cleared (another standing disposal resolves to this invoice, in both modes; also a trigger). A disposal and an invoice in different financial years (setting assets.cross_year_sale): post_abgrenzung (default) also posts ONE A38 Abgrenzung in the same transaction (accrued_income when handed over in the earlier year, deferred_income when invoiced in it; dated the earlier year\'s last day, its Rückbuchung the next day; returned as abgrenzung and in the preview), refuse answers sale_in_other_financial_year with suggestedDisposalDate; years further apart refuse years_not_adjacent; a locked Abgrenzung leg refuses period_locked with leg abgrenzung (reopen with unlock_period, or for a sealed period dispose unlinked onto a transit account and clear it by hand). A disposalDate after today refuses disposal_date_in_future; one before the day an earlier disposal of the asset was reversed refuses disposal_date_before_reversal (the asset is back on the books only from then). Warnings: sale_reduced (a credit note, Skonto or write-off on the invoice; the gain is stated before it), sale_in_other_month, abgrenzung_period_locked and abgrenzung_vat_return_ready (preview). Under book_proceeds the caller\'s proceeds are booked as before: proceeds_double_counted when the account is not a non-tax credit line of the invoice (2200 warns) or, for a payment link, any account the payment\'s entry moved; an invoice\'s own sale account is accepted (the manual clearing), warned proceeds_exceed_sale_line above its largest sale line, and refused sale_in_other_financial_year across a year end. Per call, proceedsBooking or crossYearSale may differ from the setting, stamped on the description and audited, with an optional proceedsBookingReason or crossYearSaleReason (D204: never required) (override_proceeds_booking, override_cross_year_sale). Without a link the disposal behaves as before and its reverse checks no proceeds.',
      ctxSchema(
        {
          assetId: STR,
          disposalDate: STR,
          proceedsRappen: INT,
          proceedsAccountId: STR,
          gainLossAccountId: STR,
          // D241 an-disp-related, an-disp-trade-in.
          relatedParty: BOOL,
          marketValueRappen: INT,
          tradeIn: BOOL,
          reason: STR,
          counterpartyName: STR,
          notes: STR,
          proceedsInvoiceId: STR,
          proceedsPaymentId: STR,
          proceedsBooking: STR,
          proceedsBookingReason: STR,
          crossYearSale: STR,
          crossYearSaleReason: STR,
          idempotencyKey: STR,
        },
        ['assetId', 'disposalDate', 'idempotencyKey'],
      ),
      (ctx, input) => assetDispose(ctx, as(input)),
    ),
    ctxAction(
      'asset_disposal_get',
      'read',
      'Read one fixed-asset DISPOSAL sub-ledger transaction by id (H06), with the balanced GL journal entry it posted. transactionId must name a disposal-type asset_transaction in this workspace: a foreign id, or an id naming an acquisition / depreciation event, is not_found rather than a leak of the wrong event through the disposal verb (§H-TENANT).',
      ctxSchema({ transactionId: STR }, ['transactionId']),
      (ctx, input) => assetDisposalGet(ctx, as(input)),
    ),

    // --- H07, Asset Ledger & Reconciliation ------------------------------------------------------
    // The READ half derives everything from the append-only asset_transaction sub-ledger; the one write
    // (asset_opening_balance) posts a balanced opening journal through A02, exactly as H02 acquisition does.
    ctxAction(
      'asset_ledger_get',
      'read',
      'The complete chronological ledger for ONE fixed asset (H07, US-H07.1): every asset_transaction event (acquisition, additional_capitalisation, opening, depreciation, disposal) in effective-date order, each with its type, delta cost, delta accumulated depreciation, proceeds/gain-loss (disposal), the GL journal_entry_id it posted, and the RUNNING cost / accumulated depreciation / net book value AFTER that event. A disposed asset keeps its full history (its disposal row returns the running totals to zero; nothing is purged). Read-only. §H-TENANT: a foreign assetId is not_found.',
      ctxSchema({ assetId: STR }, ['assetId']),
      (ctx, input) => assetLedgerGet(ctx, as(input)),
    ),
    ctxAction(
      'asset_ledger_list',
      'read',
      'List fixed-asset sub-ledger events ACROSS assets (H07, US-H07.4), newest first, with journal links. Optional filters: assetId, type (one or an array of acquisition | additional_capitalisation | opening | depreciation | disposal | revaluation | adjustment), a fromDate/toDate window (YYYY-MM-DD, inclusive), and journalEntryId. Simple limit (default 100, max 500) / offset pagination; returns { items, total }. This is a flat list, so no running balance is attached (the running NBV is only meaningful within one asset: use asset_ledger_get for that). Read-only, §H-TENANT.',
      ctxSchema({
        assetId: STR,
        type: STR_OR_LIST,
        fromDate: STR,
        toDate: STR,
        journalEntryId: STR,
        limit: INT,
        offset: INT,
      }),
      (ctx, input) => assetLedgerList(ctx, as(input)),
    ),
    ctxAction(
      'asset_reconciliation_report',
      'read',
      'The OP11 reconciliation report for fixed assets (H07, US-H07.2): one row per control account (cost and accumulated depreciation), each with the sub-ledger total (summed from asset_transaction), the posted GL balance of the same account, the delta (0 when balanced), a balanced | drift status, and the contributing-asset drill-down. Cut-off: as_of (an ISO date) takes precedence over period (YYYY-MM, whose month-end is the cut-off); with neither it is as-of today. Optional accountIds filter. A disposed asset drops out of the open totals because its disposal cleared both sides; a journal posted directly against a control account with no asset_transaction shows as drift (the detection mechanism, never auto-corrected). Read-only, §H-TENANT.',
      ctxSchema({ period: STR, asOf: STR, accountIds: { type: 'array', items: STR } }),
      (ctx, input) => assetReconciliationReport(ctx, as(input)),
    ),
    ctxAction(
      'asset_reconciliation_check',
      'read',
      'The HARD fixed-asset reconciliation check for a period (H07, US-H07.3), the one period-close and agents invoke. It reconciles the whole workspace at the period end (YYYY-MM) and returns { status: "balanced", accounts } when every control account nets to 0 difference, or the structured reconciliation_drift error naming the offending accounts and their sub-ledger / GL / delta amounts when any does not. Period close may hard-lock only on the balanced answer; a drift blocks it until the difference is explained or corrected through the ordinary reversing + correcting flow (the reconciliation itself posts nothing). Read-only, §H-TENANT.',
      ctxSchema({ period: STR }, ['period']),
      (ctx, input) => assetReconciliationCheck(ctx, as(input)),
    ),
    ctxAction(
      'asset_opening_balance',
      'write:correctable:books',
      'Seed the opening cost and accumulated depreciation of a fixed asset (H07, US-H07.5): for an asset that already exists in the real world at migration, it records the historical figures so the identity invariants and the recon report hold from the opening period. In ONE atomic transaction it posts ONE balanced GL journal via A02 (Dr the asset cost account for costRappen, Cr the accumulated-depreciation account for accumulatedDeprRappen when > 0, and Cr the offsetAccountId equity/opening account for the net book value cost minus accumulated) and writes ONE append-only asset_transaction of type=opening naming that journal, then moves the asset from draft to active with that baseline (which trips the H01 financial-field lock). offsetAccountId is required only when costRappen > accumulatedDeprRappen. Refused with not_found (foreign asset, §H-TENANT), already_acquired / already_opened (the asset already carries a financial event), invalid_input (bad date, non-positive cost, accumulated outside 0..cost), invalid_offset_account, and period_locked. Idempotent on idempotencyKey: a replay returns the original objects (asset, transaction, journalEntry) and posts no second journal and appends no second row.',
      ctxSchema(
        {
          assetId: STR,
          date: STR,
          costRappen: INT,
          accumulatedDeprRappen: INT,
          offsetAccountId: STR,
          description: STR,
          idempotencyKey: STR,
        },
        ['assetId', 'date', 'costRappen', 'idempotencyKey'],
      ),
      (ctx, input) => assetOpeningBalance(ctx, as(input)),
    ),

    // --- D170, the register's undo verb (MONEY PATH: posts the owned A02 mirror) -------------------
    ctxAction(
      'asset_transaction_reverse',
      'write:correctable:books',
      'Storniere one financial event on a fixed asset (D170): an acquisition, an additional capitalisation, an opening balance or a disposal, named by assetId and transactionId (from asset_ledger_get). In ONE transaction it posts the faithful A02 reversing entry of the event (OR 957a, dated today) and appends a compensating asset_transaction (type <event>_reversal, the negated deltas) naming that mirror, so the register and the GL stay reconciled; nothing is edited or deleted. A reversed acquisition or opening closes the asset (archived, book value 0): the corrected purchase is a fresh asset. A reversed capitalisation lowers cost and book value. A reversed disposal returns the asset to active (or fully_depreciated at its residual) and clears the disposal date and proceeds. Refused, writing nothing: asset_disposed (reverse the disposal first), capitalisation_stands (reverse the capitalisations before the baseline), later_split_exists (a part split off later took its share: reverse the split first), depreciation_posted naming the runs (asset_depreciation_run_reverse first, newest first; for a capitalisation only runs of its period or later count), not_reversible (a depreciation row goes with its run; a correcting row is not reversed), already_reversed naming the compensating row, invalid_transition, period_locked when today is sealed, not_found (foreign or mismatched ids, §H-TENANT). An event whose entry a raw reverse_entry already took out (a book from before this verb) adopts that reversal and posts nothing (adopted:true). The raw reverse_entry refuses these entries (owned_by asset_transaction_reverse). An opening a Datenübernahme seated (it posted nothing and names the A04 opening entry) is refused migrated_opening: undo it with migration_rollback_step. Idempotent on idempotencyKey; one mirror per event whatever the key. D191: a disposal that names a proceeds document (invoice or incoming payment) is refused proceeds_settled while that document stands (an invoice: not cancelled and not credited in full, or a payment on it stands that was not paid back by a refund on its credit notes; a payment: not reversed), naming the document and the payments, with a hint in undo order (credit note plus refund for a real receipt, reverse_payment only for one booked in error). A single differing case passes overrideProceedsCheck:true (audited; D204: an optional overrideReason, written onto the correcting row and the mirror text when given), recorded as override_proceeds_check. An unlinked disposal is never checked. The workspace setting assets.proceeds_check decides the rule: refuse (default), warn (reverse and name the standing document in warnings, code proceeds_document_stands) or off (no check); asset_ledger_get reports it as proceedsCheck. D192: a disposal that posted an Abgrenzung (a sale across a year end) takes it back in the same transaction through A38\'s own reverse, both Storno legs dated with this reverse (the disposal stays booked in the earlier year, so a Storno on the Abgrenzung\'s periodEnd would misstate both years); the result names it as abgrenzungReversed.',
      ctxSchema({ assetId: STR, transactionId: STR, reason: STR, overrideProceedsCheck: BOOL, overrideReason: STR, idempotencyKey: STR }, ['assetId', 'transactionId', 'idempotencyKey']),
      (ctx, input) => assetTransactionReverse(ctx, as(input)),
    ),
    // --- D241, area 11 Anlagen (the owner's picks of 24.11.2026) --------------------------------------
    ctxAction(
      'asset_capitalise_from_bill',
      'write:correctable:books',
      'D241 an-acq-from-bill: turn a posted supplier bill line that booked onto an asset account (15xx) into an active asset in ONE step, WITHOUT a second posting. Creates the asset under categoryId (whose cost account must be the account the bill debited) with the bill date as purchase date, the open amount of the bill line as cost (or amountRappen for a part), the bill vendor as supplier, the bill as purchase document and the Vorsteuer of its own bill line (a share of it for a part) as inputTaxRappen, then acquires it by ADOPTING the bill entry: the asset_transaction names the bill journal entry, so the cost account stays debited once (an-use-bill-double). Refused: not_found (bill or category), bill_not_on_asset_account, bill_already_capitalised, amount_exceeds_bill_line, and every asset_create refusal. Undo through Kreditoren (void or credit the bill), never asset_transaction_reverse (adopted_from_bill). Idempotent on idempotencyKey.',
      ctxSchema({ billId: STR, categoryId: STR, name: STR, amountRappen: INT, ...ASSET_D241, idempotencyKey: STR }, ['billId', 'categoryId', 'idempotencyKey']),
      (ctx, input) => assetCapitaliseFromBill(ctx, as(input)),
    ),
    ctxAction(
      'asset_bill_candidates',
      'read',
      'D241 an-acq-auto-draft: the posted supplier bill lines on an asset account (the cost account of some category) that no asset has taken up yet, each with its open amount and the input tax that goes with it (inputTaxRappen). Pure read.',
      ctxSchema({}),
      (ctx) => assetBillCandidates(ctx),
    ),
    ctxAction(
      'asset_drafts_from_bills',
      'write:correctable:internal',
      'D241 an-acq-auto-draft (setting assets.draft_from_bill, off by default; refused setting_off unless override:true): lay a DRAFT asset for every posted bill line on an asset account no asset has taken up yet, in the first active category with that cost account. Posts nothing; acquiring a draft from its bill (asset_acquire with sourceDocumentId) adopts the bill entry and records the input tax of the cost it takes, unless the asset already names one. Returns drafts and skipped (no_active_category or the create refusal). Idempotent on idempotencyKey; a second sweep drafts nothing new.',
      ctxSchema({ override: BOOL, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => assetDraftsFromBills(ctx, as(input)),
    ),
    ctxAction(
      'asset_extra_depreciation',
      'write:correctable:books',
      'D241 an-ch-extra (setting assets.extra_depreciation, off by default; one case may pass override:true, audited): book an extra depreciation (kind extra, stille Reserven, OR 960a Abs. 4) or an impairment (kind impairment, Wertberichtigung, OR 960a Abs. 3), or an Ersatzbeschaffung (kind replacement with replacementOfAssetId, an-ch-ersatz: the hidden reserves a disposed asset of this workspace realised move onto this one, DBG 64; at most its disposal gain less earlier replacements, else exceeds_replacement_reserve; a foreign or undisposed id is invalid_reference) on an active or fully depreciated asset: one balanced entry Dr the asset expense account (or expenseAccountId, an expense account) / Cr its accumulated account, and one immutable asset_transaction (type extra_depreciation or impairment) naming it, both carrying the required reason. Never below the residual (below_residual). Refused setting_off, invalid_input (reason, kind, date, amountRappen), not_found, invalid_transition, period_locked. Undone with asset_transaction_reverse. Idempotent on idempotencyKey.',
      ctxSchema({ assetId: STR, date: STR, amountRappen: INT, kind: STR, reason: STR, expenseAccountId: STR, replacementOfAssetId: STR, override: BOOL, idempotencyKey: STR }, ['assetId', 'date', 'amountRappen', 'reason', 'idempotencyKey']),
      (ctx, input) => assetExtraDepreciation(ctx, as(input)),
    ),
    ctxAction(
      'asset_reduce_cost_preview',
      'read',
      'The supplier gives money back later (H02, US-H02.13): what a refund of amountRappen (net) does to the asset, both ways, booking nothing. spread leaves what is booked and gives the lower rest to the months left; atOnce takes back the depreciation the refunded part caused so far. Each with accumulatedDeprRappen, netBookValueRappen, correctedRappen, nextMonthRappen and lastPeriod. setting is assets.refund_depreciation (ask, spread or at_once); treatment is what the booking would do, or null with question true when a person has to choose. Same refusals as asset_reduce_cost.',
      ctxSchema(REDUCE_COST, ['assetId']),
      (ctx, input) => assetReduceCostPreview(ctx, as(input)),
    ),
    withPrevalidate(ctxAction(
      'asset_reduce_cost',
      'write:correctable:books',
      'The supplier gives money back after the asset was bought (H02, US-H02.13 to US-H02.15): lowers the cost of an active or fully depreciated asset by amountRappen (net) in ONE transaction. Either TILL books it (debitAccountId, an asset or liability account, against the asset account; with taxCode, inputTaxRappen and vatAccountId the input tax goes down too), or vendorCreditId names a posted supplier credit note that credited the asset account already: then its entry is adopted and never booked twice. refundOf names the cost event (default the purchase). What happens to the depreciation booked so far is assets.refund_depreciation: spread (the coming months cost less) or at_once (a second entry takes back what was too much, correctionAccountId overrides the expense account). Under ask, the default, a call without treatment is refused with refund_treatment_needed and both results, and an agent gets person_only before anything is proposed: a person chooses. Where both give the same, nobody is asked. Under a settled setting another treatment for one case is allowed and audited, reason optional. What the refund takes below the floor of the book value is always taken back at once. Refused, writing nothing: not_found, asset_disposed, invalid_transition, not_acquired, exceeds_cost, below_residual, credit_not_on_asset_account, credit_already_used, amount_exceeds_credit_line, invalid_debit_account, life_start_required (pass depreciationStartDate), period_locked. Undo with asset_transaction_reverse on transactionId, before any later run.',
      ctxSchema({ ...REDUCE_COST, description: STR, reason: STR, idempotencyKey: STR }, ['assetId', 'idempotencyKey']),
      (ctx, input) => assetReduceCost(ctx, as(input)),
    ), (ctx, input) => prevalidateAssetReduceCost(ctx, as(input))),
    ctxAction(
      'asset_method_change',
      'write:reversible:internal',
      'D241 an-meth-change (setting assets.method_change, off by default; override:true for one case): change the depreciation method, useful life, degressive rate or estimated total units of an active asset from effectivePeriod (YYYY-MM, after the last charged month) on, with the required reason. Writes one append-only asset_method_change row and the new values on the asset; posted months stay as posted, the next run reads the new values. Returns anhangNote:true (a change of valuation principle belongs in the Anhang, OR 959c). A corrected total spreads what is left of the base over the units left (the new total minus the units already made); a corrected life or a change to straight_line spreads it over the months left of the life, counted by date from the month its depreciation began: the first month charged here, or for an asset taken over with an opening balance its depreciation start or the purchase date kept with the opening. Taken over with depreciation and neither known, a change that needs it is refused life_start_required: send depreciationStartDate (the day its depreciation began, not after the takeover; stored on the asset, for an asset taken over only). Refused setting_off, period_already_processed (naming the earliest period), earlier_months_open (months before effectivePeriod are not booked yet: post their run first; months that charge nothing at the old terms, as under none, need no run and stay without a charge), invalid_total_units reason already_made (the new total is not above the units already made, returned as unitsMade), invalid_method, method_disabled, invalid_useful_life, missing_declining_rate, missing_units_estimate, invalid_input nothing_changes. A value not named stays, the rate of a Sofortabschreibung (immediate) included. Idempotent on idempotencyKey.',
      ctxSchema({ assetId: STR, effectivePeriod: STR, depreciationMethod: STR, usefulLifeMonths: INT, decliningRateBp: INT, totalEstimatedUnits: INT, depreciationStartDate: STR, reason: STR, override: BOOL, idempotencyKey: STR }, ['assetId', 'effectivePeriod', 'reason', 'idempotencyKey']),
      (ctx, input) => assetMethodChange(ctx, as(input)),
    ),
    ctxAction(
      'asset_cost_center_shares_set',
      'write:reversible:internal',
      "One asset, several cost centres (US-H01.27; setting assets.cost_center_shares, off by default): from validFrom (YYYY-MM-DD) on the asset serves the cost centres in shares, one to twenty rows of costCenterId and percent (two decimals at most) that sum to 100, each cost centre once. An empty shares list gives the shares up from that day (the asset's own cost centre again). A depreciation run charges each cost centre its share to the Rappen and keeps the parts with its line; a month in which the shares change is divided by days or goes by its last day (assets.cost_center_share_month). Nothing stored is changed: a new set replaces the one before from its day. Refused period_already_charged for a day in a month a posted run already charged (reverse that run first), setting_off while the setting is off. Books nothing.",
      ctxSchema({ assetId: STR, validFrom: STR, shares: { type: 'array', items: { type: 'object', properties: { costCenterId: STR, percent: { type: 'number' } }, required: ['costCenterId', 'percent'] } }, reason: STR, idempotencyKey: STR }, ['assetId', 'validFrom', 'shares', 'idempotencyKey']),
      (ctx, input) => assetCostCenterSharesSet(ctx, as(input)),
    ),
    ctxAction(
      'asset_cost_center_shares_list',
      'read',
      'The cost centre shares of an asset (US-H01.28): ownCostCenterId (the one cost centre it serves without a set: its own, else its category default) and every set with validFrom, validUntil, its cost centres and percents, who set it and when, newest day first, inForce on the one that counts today, replaced on one another set of the same day took the place of. used says whether assets.cost_center_shares is on; monthRule is assets.cost_center_share_month.',
      ctxSchema({ assetId: STR }, ['assetId']),
      (ctx, input) => assetCostCenterSharesList(ctx, as(input)),
    ),
    ctxAction(
      'asset_cost_center_key',
      'read',
      'The Verteilschlüssel of one day (US-H01.28): every asset that is not disposed or archived beside every cost centre. on is the day (YYYY-MM-DD, today when left out); assetId answers that one asset alone, with its own sums. Per asset: the shares in force on that day (costCenterId, percent), validFrom and validUntil of that set (null without one: the asset serves its one cost centre whole), monthAmountRappen (ONE month of depreciation in the month of that day, as if every month before it were charged: a run that catches up earlier months or covers a quarter or a year books more; null when that month charges nothing, also for an asset depreciated by units), parts (that amount per cost centre, a whole month under these shares) and lastDepreciationPeriod (a set of a day in or before it is refused). Per cost centre: monthAmountRappen, the sum of those parts; monthAmountRappen at the top is the sum of all. used says whether the runs divide by shares (setting assets.cost_center_shares). Reads only.',
      ctxSchema({ on: STR, assetId: STR }, []),
      (ctx, input) => assetCostCenterKey(ctx, as(input)),
    ),
    ctxAction(
      'asset_plan_set',
      'write:reversible:internal',
      "Plan a purchase (US-H01.29; setting assets.planned_purchases, off by default: setting_off), «new van, June, CHF 45'000»: name, categoryId (its method, useful life and residual count unless usefulLifeMonths or residualValueRappen say otherwise), plannedOn (YYYY-MM-DD, the day it is taken into use), costRappen (the cost without deductible VAT), optional payOn (the day the money goes, else plannedOn), taxCode (its input VAT is added to the payment), note. With planId it changes that plan: what is left out stays, null empties an optional field. status 'bought' (with assetId, the asset it became) or 'dropped' ends it, 'planned' takes that back; a plan is never deleted. The depreciation forecast and the liquidity forecast count a plan that is still planned until its day; a late one counts nowhere and is named. Books nothing, pays nothing and is no asset. Refused not_found, category_archived, invalid_input, invalid_useful_life, invalid_residual.",
      ctxSchema(
        { planId: STR, name: STR, categoryId: STR, plannedOn: STR, payOn: { type: ['string', 'null'] }, costRappen: INT, taxCode: { type: ['string', 'null'] }, usefulLifeMonths: { type: ['integer', 'null'] }, residualValueRappen: { type: ['integer', 'null'] }, note: { type: ['string', 'null'] }, status: STR, assetId: { type: ['string', 'null'] }, idempotencyKey: STR },
        ['idempotencyKey'],
      ),
      (ctx, input) => assetPlanSet(ctx, as(input)),
    ),
    ctxAction(
      'asset_plan_list',
      'read',
      'The planned purchases (US-H01.29), the next day first: per plan name, category, plannedOn, payOn, costRappen, payRappen (the cost and its input VAT; null when the tax code cannot be read any more), the method, useful life and residual that count, depreciation (firstRappen of its first month, years: the first two calendar years with months and amountRappen, endsOn the month it is written off, null when its rate never gets there; null when nothing can be forecast), status, late (still planned and its day has passed) and assetId and assetNumber of a bought one. Ended plans (bought, dropped) only with includeEnded. plannedCostRappen is the cost of all that is still planned; today is the day late was judged on; used says whether the forecasts count them (setting assets.planned_purchases).',
      ctxSchema({ includeEnded: BOOL }),
      (ctx, input) => assetPlanList(ctx, as(input)),
    ),
    ctxAction(
      'asset_method_change_list',
      'read',
      'D241: the method and useful-life changes of one asset (assetId) or of the workspace, oldest first, each with its period and reason.',
      ctxSchema({ assetId: STR }),
      (ctx, input) => assetMethodChangeList(ctx, as(input)),
    ),
    ctxAction(
      'asset_input_tax_zeitwert',
      'read',
      'D241 an-ch-vat-zeitwert (setting assets.input_tax_tracking, off by default: setting_off): per active or fully depreciated asset that claimed input tax (or one assetId), the input tax still in its Zeitwert at asOfDate (default today): MWSTG 31 and 32 take one fifth per year of use for a movable good and one twentieth for an immovable one (the asset\'s or its category\'s vatPropertyKind), the years counted by assets.zeitwert_years (tax_periods per MWSTV Art. 70 Abs. 2, default; full_years; started_years). A read beside the books; the correction itself waits for A52.',
      ctxSchema({ asOfDate: STR, assetId: STR }),
      (ctx, input) => assetInputTaxZeitwert(ctx, as(input)),
    ),
    ctxAction(
      'asset_split',
      'write:correctable:books',
      'D241 an-stamm-split (setting assets.split, off by default; override:true for one case, audited): split an active or fully depreciated asset on date into two: a NEW asset takes costRappen (above 0, below the cost) with its pro-rata share of the accumulated depreciation and the residual (one rounding each), copying the original\'s accounts, method, life and start (both parts go on alike: the same first month, the same months behind); one balanced, self-cancelling entry (source asset_acquisition) and two immutable rows (split_out on the original, split_in on the new one) name it. The register stays reconciled. Undo is asset_transaction_reverse on the split_out row: the part returns and the new asset is closed, refused while a posted run charged either part since the split (depreciation_posted) or the new asset carries other events (split_asset_has_events) or the private share was booked on either part since (private_share_posted, naming postIds). Refused setting_off, not_found, invalid_transition, invalid_input (date, costRappen), period_locked. Idempotent on idempotencyKey.',
      ctxSchema({ assetId: STR, date: STR, costRappen: INT, name: STR, reason: STR, override: BOOL, idempotencyKey: STR }, ['assetId', 'date', 'costRappen', 'idempotencyKey']),
      (ctx, input) => assetSplit(ctx, as(input)),
    ),
    ctxAction(
      'asset_private_share_preview',
      'read',
      'D241 an-ch-private-use (setting assets.private_use, off by default: setting_off): what asset_private_share_post would book for period (YYYY-MM, YYYY-Qn or the business year, YYYY or YYYY/YY): one line per flagged asset (privateShareBp above 0, active or fully depreciated, or disposed: up to the disposal month) and month from its start, the month share = max(net cost x privateShareBp, assets.private_share_min_rappen), VAT included; in an effektiv book the contained VAT under assets.private_share_tax_code; months a standing posting already booked are left out. excludeAssetIds leaves assets out (needs excludeReason). Pure read.',
      ctxSchema({ period: STR, excludeAssetIds: { type: 'array', items: STR }, excludeReason: STR }, ['period']),
      (ctx, input) => assetPrivateSharePreview(ctx, as(input)),
    ),
    ctxAction(
      'asset_private_share_post',
      'write:correctable:books',
      'D241 an-ch-private-use (setting assets.private_use, off by default): book the private shares of period in ONE entry, source asset_private_share, dated the last day of the period: Dr assets.private_share_debit_account (2850) / Cr assets.private_share_credit_account (6200) per asset and month, net of the contained VAT, and Cr 2200 with the VAT in an effektiv book (Ziffer 200); a Saldo or unregistered book books it gross and warns private_share_vat_by_hand. One append-only posting row with a line per asset and month; a month already booked by a standing posting is never booked again (idempotent on rows); nothing to book returns post:null. excludeAssetIds needs excludeReason (audited). Refused setting_off, invalid_period, invalid_account, period_locked. Undone with asset_private_share_reverse. Idempotent on idempotencyKey.',
      ctxSchema({ period: STR, excludeAssetIds: { type: 'array', items: STR }, excludeReason: STR, idempotencyKey: STR }, ['period', 'idempotencyKey']),
      (ctx, input) => assetPrivateSharePost(ctx, as(input)),
    ),
    ctxAction(
      'asset_private_share_list',
      'read',
      'D241 an-ch-private-use: the private-share postings of the workspace, newest first (or of one period), each with its entry, total, VAT and lines per asset and month; standing postings only unless includeReversed. Pure read; the postId it names is what asset_private_share_reverse takes.',
      ctxSchema({ period: STR, includeReversed: BOOL }),
      (ctx, input) => assetPrivateShareList(ctx, as(input)),
    ),
    ctxAction(
      'asset_private_share_reverse',
      'write:correctable:books',
      'D241 an-ch-private-use: undo a private-share posting (postId) with the required reason: a reversing entry (dated date, else the later of today and the day of the posting) and an append-only reversal row; the original stays, and its months may be booked again. Refused not_found, already_reversed, invalid_input (reason), period_locked. Idempotent on idempotencyKey.',
      ctxSchema({ postId: STR, date: STR, reason: STR, idempotencyKey: STR }, ['postId', 'reason', 'idempotencyKey']),
      (ctx, input) => assetPrivateShareReverse(ctx, as(input)),
    ),
  ];
}
