/**
 * H01, Fixed Assets -> Register (`/assets`): the controlled list of every capitalised fixed asset,
 * created FROM an H00 category so the accounting defaults are inherited and only what is special is
 * overridden.
 *
 * A dense table (number, name, category, status, acquisition, cost, net book value) with a search box
 * and category/status filters, plus a right-hand drawer for create and edit. On create the category
 * picker comes first; selecting one calls `asset_category_resolve_defaults` and the inherited
 * depreciation trio + three GL accounts appear, editable only here (the spec's "overrides allowed at
 * creation"). Cost is entered in major units and converted to Rappen.
 *
 * THE FINANCIAL-FIELD LOCK IS SURFACED, NOT INVENTED HERE: once an asset leaves `draft` (a posted
 * acquisition, H02), its financial inputs render disabled and a note explains why; the engine is the
 * real gate and still answers `financial_fields_locked` for anything that slips through. Status is
 * glyph + label, never colour alone (WCAG 2.2 AA). No new colour token (design-canon).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): `whoami` is the one source,
 * it fails open, and the engine is the real gate. Write controls disable behind `manage_master_data`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { Status, type StatusKind } from '../../components/Status';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Link } from 'react-router-dom';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { ActionFeedback } from '../../components/ActionFeedback';
import { HeaderFilterButton } from '../../components/HeaderFilter';
import { LockGlyph } from '../../components/states/glyphs';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useTableList, useTablePick, type TableColumn, type TableList } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { TaxCodeCombobox, type TaxCodeLike } from '../../components/TaxCodeCombobox';
import { displayRateBp } from '../../lib/vatRates';
import { EmptyState, ErrorBanner, NoWorkspaceState, isRightRefusal, Skeleton } from '../../components/states';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { ASSET_LIST_COLUMNS, ASSET_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/assets.js';
import { DateField } from '../../components/DateField';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import {
  AssetFormGroups,
  EMPTY_FORM,
  createInputOf,
  decliningRateMissing,
  totalUnitsMissing,
  formFromAsset,
  patchOf,
  useAssetFormLayout,
  privateShareDefaultPct,
  type AssetFormDraft,
  type AssetMasterFields,
  type PickOption,
} from './AssetForm';
import { AssetRecordView, AssetRowDetail } from './AssetRowDetail';
import { AssetCostCentersPart, useCostCenterShares } from './AssetCostCenters';
import { useUndoToast } from '../../components/UndoToast';
import { ExportMenu, ScheduleReport } from './AssetReports';
import { usePhone } from './usePhone';
import { useColumnRoom } from './useColumnRoom';
import { AssetPlans, PlanEndedChoice, type PlanView } from './AssetPlans';
import { usePlannedPurchases, usePlanVoice } from './usePlanDesk';
import type { AssetRowPart } from './AssetRowParts';
import { ExtraDepreciationDrawer, MethodChangeDrawer, SplitDrawer } from './AssetCorrections';
import { AssetBillDrafts } from './AssetBillDrafts';
import { bookThisMonth, bookToday } from '../../lib/bookDay';
import { entryHref } from '../../lib/addresses';
import { ANLAGEN_VIEWS, AnlagenMenu, AnlagenSwitch, AssetsRefused, KEY_HREF, PLAN_HREF, PLAN_PARAM, RUN_PARAM, keyAsked as keyViewAsked, SETUP_ROUTES, WaitMark, viewWasChosen } from './AnlagenPage';
import { AssetCostCenterKey, parseKey } from './AssetCostCenterKey';
import { percentLabel, type Share } from './costCenterShares';
import { useLandingTab } from '../../lib/page-access';
import { AssetRun, parsePreview, savedArgs, type BookedRun } from './AssetRun';
import { PrivateShareDrawer } from './AssetPrivateShare';
import { useRunPeriodLabel } from './runPeriod';
import { PageExplain } from '../../components/PageExplain';

const AddGlyph = VOCABULARY.add.glyph;

const ASSET_STATUSES = ['draft', 'active', 'fully_depreciated', 'disposed', 'archived'] as const;

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

/** The archive confirm is a consequential question: the role travels to the shared Modal as a prop,
 * never as a literal attribute the modal-role guard would read on a component. */
const ALERT_DIALOG = 'alertdialog' as const;
/** The engine verbs the money-path drawers post through. C4 ConsequenceLine resolves its dial sentence
 * from these; they carry NO dialCapability in command-source today, so it renders nothing
 * (NEEDS-ENGINE-DATA), lighting up only when the engine dials the verb, with no UI change here. */
const DISPOSE_VERB = 'asset_dispose';
/** While a company divides assets over cost centres, that column is the last optional one to wait for room. */
const KEEP_COST_CENTER = ['costCenter'] as const;

export interface Asset extends AssetMasterFields {
  id: string;
  number: string;
  status: string;
  glAssetAccountId: string;
  glAccumDeprAccountId: string;
  glDeprExpenseAccountId: string;
  accumulatedDeprRappen: number;
  netBookValueRappen: number;
  /** D241 (an-meth-change): the last month a run charged, `YYYY-MM`, or null; a change starts after it. */
  lastDepreciationPeriod?: string | null;
}

/** D241 (an-list-columns): the optional columns a stored list names, known ones only, in the fixed order. */
export function assetListColumns(stored: unknown): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...ASSET_LIST_COLUMNS_DEFAULT];
  return ASSET_LIST_COLUMNS.filter((c) => list.includes(c));
}

/** D241 (an-list-filters): the acquisition years the register holds, newest first. */
export function acquisitionYears(assets: readonly { acquisitionDate: string }[]): string[] {
  return [...new Set(assets.map((a) => a.acquisitionDate.slice(0, 4)).filter((y) => /^\d{4}$/.test(y)))].sort().reverse();
}

/** D241 (an-loc-responsible): one person of the workspace, a pick option for the responsible person. */
export function peopleOf(body: unknown): PickOption[] {
  const rows = (body as { members?: unknown })?.members;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .filter((r) => r.kind !== 'agent' && typeof r.userId === 'string' && r.userId !== '')
    .map((r) => ({ value: String(r.userId), label: String(r.displayName ?? '') || String(r.email ?? r.userId) }));
}

interface Category {
  id: string;
  code: string;
  name: string;
  /** D241 (an-cat-rate): the category's degressive rate in bp, the prefill when the defaults read has none. */
  decliningRateBp: number | null;
}

interface CostCenter {
  id: string;
  code: string;
  name: string;
  archived: boolean;
}

function parseCostCenters(body: unknown): CostCenter[] {
  const rows = (body as { costCenters?: unknown })?.costCenters;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: String(r.id ?? ''), code: String(r.code ?? ''), name: String(r.name ?? ''), archived: r.archived === true }))
    .filter((c) => c.id !== '');
}

/** The vendor contacts (A17's rule: `vendor` or `both`) a supplier may be picked from. */
function suppliersOf(body: unknown): PickOption[] {
  const rows = (body as { contacts?: unknown })?.contacts;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .filter((r) => (r.partyRole === 'vendor' || r.partyRole === 'both') && r.archived !== true && typeof r.id === 'string')
    .map((r) => ({ value: String(r.id), label: String(r.name ?? r.id) }));
}

interface StoredName {
  label: string;
  archived: boolean;
}

/** Every contact's name, the archived ones included: an asset keeps naming its supplier. */
function contactNamesOf(body: unknown): Map<string, StoredName> {
  const rows = (body as { contacts?: unknown })?.contacts;
  if (!Array.isArray(rows)) return new Map();
  return new Map(
    rows
      .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string')
      .map((r) => [String(r.id), { label: String(r.name ?? r.id), archived: r.archived === true }]),
  );
}

/** One posted vendor bill a purchase invoice may be picked from, with its vendor. */
interface BillOption extends PickOption {
  vendorId: string;
}

function billsOf(body: unknown, money: (minor: number) => string): BillOption[] {
  const rows = (body as { bills?: unknown })?.bills;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.id === 'string')
    .filter((r) => r.status !== 'draft' && r.status !== 'void')
    .map((r) => ({
      value: String(r.id),
      vendorId: String(r.vendorId ?? ''),
      label: [formatDate(String(r.billDate ?? '')), str(r.vendorReference), money(num(r.grossMinor))].filter((x) => x !== null && x !== '').join(' · '),
    }));
}

interface Account {
  id: string;
  number: string;
  name: string;
  type: string;
}

/** H07: one ledger EVENT, an asset_transaction row with the running balances AFTER it. The authoritative
 * per-asset ledger the Transactions drawer renders (asset_ledger_get, US-H07.1). */
export interface LedgerEvent {
  id: string;
  type: string;
  date: string;
  deltaCostRappen: number;
  deltaAccumDeprRappen: number;
  journalEntryId: string;
  description: string | null;
  costAfterRappen: number;
  accumulatedDeprAfterRappen: number;
  netBookValueAfterRappen: number;
  /** D170: the compensating row that took this event back, or null while it stands. */
  reversedByTransactionId: string | null;
  /** D191: a disposal's linked proceeds document still stands (true), no longer does (false), or none (null). */
  proceedsDocumentStands: boolean | null;
}

/** D170: the events `asset_transaction_reverse` takes back (depreciation goes with its run); D241 an-ch-extra adds
 * the Zusatzabschreibung and the Wertberichtigung. */
const REVERSIBLE_TYPES = new Set(['acquisition', 'additional_capitalisation', 'opening', 'disposal', 'extra_depreciation', 'impairment', 'split_out', 'cost_reduction']);

/** D241 an-stamm-split: the reverse refusals that have their own sentence in the confirm. */
const REVERSE_REFUSALS = ['depreciation_posted', 'split_asset_has_events', 'private_share_posted'] as const;

/** The sentence key of a reverse refusal for the event's type, or null for the shared banner. */
export function reverseRefusalKey(error: Err | null, type: string): string | null {
  const code = String(error?.error ?? '');
  if (!(REVERSE_REFUSALS as readonly string[]).includes(code)) return null;
  return type === 'split_out' ? `assets.split.reverseRefusal.${code}` : null;
}
const REVERSE_VERB = 'asset_transaction_reverse';

/** The migration classes a tie-out hold can name; anything else reads as the generic label. */
const MIGRATION_HOLD_CLASSES: ReadonlySet<string> = new Set(['inventory', 'fixed_assets']);

/**
 * Critic round 3, M1: a reverse refused because the data migration holds it, in words, with the way to
 * /migration. `owned_by migration_rollback_step` (the entry is one a migrated register tied out against)
 * names the holding step; `migrated_opening` (the event itself came with the migration) says so. Null for
 * any other refusal, which the shared banner or its own sentence words.
 */
export function migrationReverseRefusal(error: Err | null, t: (key: string, vars?: Record<string, string>) => string): string | null {
  if (error === null) return null;
  const facts = error as unknown as { error: string; verb?: unknown; dataClasses?: unknown };
  if (facts.error === 'migrated_opening') return t('assets.ledger.migratedOpening');
  if (facts.error !== 'owned_by' || facts.verb !== 'migration_rollback_step') return null;
  const classes = Array.isArray(facts.dataClasses)
    ? facts.dataClasses.filter((c): c is string => typeof c === 'string' && MIGRATION_HOLD_CLASSES.has(c))
    : [];
  const step = classes.length === 0 ? t('assets.ledger.migrationHoldClass.other') : classes.map((c) => t(`assets.ledger.migrationHoldClass.${c}`)).join(' / ');
  return t('assets.ledger.migrationHold', { step });
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const boolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : typeof v === 'number' ? v === 1 : null);

/** The account types A01 permits on the CREDIT side of a capitalisation (bank, creditor, equity). */
const CREDIT_TYPES = new Set(['asset', 'liability', 'equity']);

/** H06: the money-side accounts disposal proceeds may land on (bank / receivable / occasional
 * liability), and the income/expense accounts the book gain or loss may land on. Mirrors the engine's
 * PROCEEDS_ACCOUNT_TYPES / GAIN_LOSS_ACCOUNT_TYPES; the engine is the real gate. */
const PROCEEDS_TYPES = new Set(['asset', 'liability']);
const GAIN_LOSS_TYPES = new Set(['income', 'expense']);

function parseAccounts(body: unknown): Account[] {
  const rows = (body as { accounts?: unknown })?.accounts;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: String(r.id ?? ''), number: String(r.number ?? ''), name: String(r.name ?? ''), type: String(r.type ?? '') }))
    .filter((a) => a.id !== '');
}

function parseLedger(body: unknown): LedgerEvent[] {
  const rows = (body as { events?: unknown })?.events;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      type: String(r.type ?? ''),
      date: String(r.date ?? ''),
      deltaCostRappen: num(r.deltaCostRappen),
      deltaAccumDeprRappen: num(r.deltaAccumDeprRappen),
      journalEntryId: String(r.journalEntryId ?? ''),
      description: str(r.description),
      costAfterRappen: num(r.costAfterRappen),
      accumulatedDeprAfterRappen: num(r.accumulatedDeprAfterRappen),
      netBookValueAfterRappen: num(r.netBookValueAfterRappen),
      reversedByTransactionId: str(r.reversedByTransactionId),
      proceedsDocumentStands: typeof r.proceedsDocumentStands === 'boolean' ? r.proceedsDocumentStands : null,
    }))
    .filter((tr) => tr.id !== '');
}

/** D191: the engine's `invalid_proceeds_document` reasons, each with its own sentence (never the raw code). */
const PROCEEDS_REASONS = [
  'not_found',
  'not_an_invoice',
  'not_issued',
  'not_incoming',
  'not_standing',
  'payment_not_for_invoice',
  'no_proceeds',
  // D192
  'no_sale_line',
  'sale_not_single_line',
  'proceeds_needs_invoice',
  'invoice_already_cleared',
] as const;

/** D191: the message key for a refused link's reason; an unknown reason gets the generic sentence. */
export function proceedsReasonKey(reason: string): string {
  return (PROCEEDS_REASONS as readonly string[]).includes(reason) ? `assets.disposal.proceedsDocReason.${reason}` : 'assets.disposal.proceedsDocInvalid';
}

/** D192: the dispose refusals that concern the DATE, each with its own sentence on the date field. */
const DATE_REFUSALS = ['sale_in_other_financial_year', 'years_not_adjacent', 'disposal_date_in_future', 'disposal_date_before_reversal', 'period_locked'] as const;

/**
 * D192: where a dispose refusal is shown and in which words (never the raw code). `doc` is the proceeds
 * document field, `date` the disposal date; null for a refusal the generic banner handles.
 */
export function disposalRefusal(body: unknown): { field: 'doc' | 'date'; key: string; suggestedDate: string | null } | null {
  const b = (body ?? {}) as { error?: unknown; reason?: unknown; suggestedDisposalDate?: unknown };
  const error = String(b.error ?? '');
  const reason = String(b.reason ?? '');
  const suggestedDate = typeof b.suggestedDisposalDate === 'string' ? b.suggestedDisposalDate : null;
  if (error === 'invalid_proceeds_document') return { field: 'doc', key: proceedsReasonKey(reason), suggestedDate };
  if (error === 'invalid_input' && reason === 'proceeds_from_document') return { field: 'doc', key: 'assets.disposal.refusal.proceeds_from_document', suggestedDate };
  if ((DATE_REFUSALS as readonly string[]).includes(error)) return { field: 'date', key: `assets.disposal.refusal.${error}`, suggestedDate };
  return null;
}

/** A boolean workspace setting as `settings_get` answers it; anything but `true` (a refusal included) is off. */
export function settingOn(body: unknown): boolean {
  const b = (body ?? {}) as { ok?: unknown; setting?: { value?: unknown } };
  return b.ok !== false && b.setting?.value === true;
}

/** D192: how a linked disposal books its proceeds (the `assets.proceeds_booking` setting). */
export type ProceedsBookingMode = 'clear_via_document' | 'book_proceeds';

export function parseProceedsBooking(body: unknown): ProceedsBookingMode {
  const v = (body as { setting?: { value?: unknown } })?.setting?.value;
  return v === 'book_proceeds' ? 'book_proceeds' : 'clear_via_document';
}

/** D191: how the reverse treats a standing proceeds document (the `assets.proceeds_check` setting). */
export type ProceedsCheckMode = 'refuse' | 'warn' | 'off';

/** D191: the mode asset_ledger_get reports; anything unknown reads as the default, `refuse`. */
export function parseProceedsCheck(body: unknown): ProceedsCheckMode {
  const v = (body as { proceedsCheck?: unknown })?.proceedsCheck;
  return v === 'warn' || v === 'off' ? v : 'refuse';
}

/** H05: a fixed-asset location, the transfer target and the register's location dimension. */
export interface AssetLocation {
  id: string;
  code: string;
  name: string;
  active: boolean;
}

/** H05: one immutable transfer-history row on an asset. Non-financial by construction. */
export interface AssetTransferRow {
  id: string;
  date: string;
  fromLocationId: string | null;
  toLocationId: string | null;
  fromResponsibleUserId: string | null;
  toResponsibleUserId: string | null;
  description: string | null;
}

function parseLocations(body: unknown): AssetLocation[] {
  const rows = (body as { locations?: unknown })?.locations;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ id: String(r.id ?? ''), code: String(r.code ?? ''), name: String(r.name ?? ''), active: r.active === true }))
    .filter((l) => l.id !== '');
}

function parseTransfers(body: unknown): AssetTransferRow[] {
  const rows = (body as { transfers?: unknown })?.transfers;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      date: String(r.date ?? ''),
      fromLocationId: str(r.fromLocationId),
      toLocationId: str(r.toLocationId),
      fromResponsibleUserId: str(r.fromResponsibleUserId),
      toResponsibleUserId: str(r.toResponsibleUserId),
      description: str(r.description),
    }))
    .filter((tr) => tr.id !== '');
}

/** The engine's sums over the assets in use (`asset_list`), or null: no sum is ever taken in the browser. */
export function parseTotals(body: unknown): { cost: number; nbv: number } | null {
  const totals = (body as { totals?: { acquisitionCostRappen?: unknown; netBookValueRappen?: unknown } } | null)?.totals;
  return typeof totals?.acquisitionCostRappen === 'number' && typeof totals.netBookValueRappen === 'number'
    ? { cost: totals.acquisitionCostRappen, nbv: totals.netBookValueRappen }
    : null;
}

/** The register's folded groups (assets-3): what is in use leads; drafts, disposed and archived assets fold below. */
export function assetGroups(rows: readonly Asset[]): { key: 'use' | 'draft' | 'disposed' | 'archived'; rows: Asset[] }[] {
  const of = (key: 'use' | 'draft' | 'disposed' | 'archived', keep: (a: Asset) => boolean) => ({ key, rows: rows.filter(keep) });
  return [
    of('use', (a) => a.status !== 'draft' && a.status !== 'disposed' && a.status !== 'archived'),
    of('draft', (a) => a.status === 'draft'),
    of('disposed', (a) => a.status === 'disposed'),
    of('archived', (a) => a.status === 'archived'),
  ].filter((g) => g.rows.length > 0);
}

function parseAssets(body: unknown): Asset[] | null {
  const rows = (body as { assets?: unknown })?.assets;
  if (!Array.isArray(rows)) return null;
  const out: Asset[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const a = raw as Record<string, unknown>;
    if (typeof a.id !== 'string' || typeof a.number !== 'string' || typeof a.name !== 'string') return null;
    out.push({
      id: a.id,
      number: a.number,
      name: a.name,
      categoryId: str(a.categoryId) ?? '',
      status: str(a.status) ?? 'draft',
      acquisitionDate: str(a.acquisitionDate) ?? '',
      acquisitionCostRappen: num(a.acquisitionCostRappen),
      residualValueRappen: num(a.residualValueRappen),
      usefulLifeMonths: typeof a.usefulLifeMonths === 'number' ? a.usefulLifeMonths : null,
      depreciationMethod: str(a.depreciationMethod) ?? 'straight_line',
      glAssetAccountId: str(a.glAssetAccountId) ?? '',
      glAccumDeprAccountId: str(a.glAccumDeprAccountId) ?? '',
      glDeprExpenseAccountId: str(a.glDeprExpenseAccountId) ?? '',
      serialNumber: str(a.serialNumber),
      barcode: str(a.barcode),
      manufacturer: str(a.manufacturer),
      model: str(a.model),
      warrantyUntil: str(a.warrantyUntil),
      notes: str(a.notes),
      accumulatedDeprRappen: num(a.accumulatedDeprRappen),
      netBookValueRappen: num(a.netBookValueRappen),
      lastDepreciationPeriod: str(a.lastDepreciationPeriod),
      // D241: the master fields the area 11 rows add; each null where the engine has none.
      decliningRateBp: numOrNull(a.decliningRateBp),
      totalEstimatedUnits: numOrNull(a.totalEstimatedUnits),
      depreciationStartDate: str(a.depreciationStartDate),
      costCenterId: str(a.costCenterId),
      locationId: str(a.locationId),
      responsibleUserId: str(a.responsibleUserId),
      supplierContactId: str(a.supplierContactId),
      purchaseDocumentType: str(a.purchaseDocumentType),
      purchaseDocumentId: str(a.purchaseDocumentId),
      purchaseCurrency: str(a.purchaseCurrency),
      purchaseAmountMinor: numOrNull(a.purchaseAmountMinor),
      purchaseFxRate: str(a.purchaseFxRate),
      insuranceValueRappen: numOrNull(a.insuranceValueRappen),
      inputTaxRappen: numOrNull(a.inputTaxRappen),
      unitName: str(a.unitName),
      vatPropertyKind: str(a.vatPropertyKind),
      privateShareBp: numOrNull(a.privateShareBp),
      ownership: str(a.ownership),
      leaseRemainingRappen: numOrNull(a.leaseRemainingRappen),
      leaseEndDate: str(a.leaseEndDate),
      pledged: boolOrNull(a.pledged),
      retentionOfTitle: boolOrNull(a.retentionOfTitle),
    });
  }
  return out;
}

function parseCategories(body: unknown): Category[] {
  const rows = (body as { categories?: unknown })?.categories;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: String(r.id ?? ''),
      code: String(r.code ?? ''),
      name: String(r.name ?? ''),
      decliningRateBp: typeof r.decliningRateBp === 'number' ? r.decliningRateBp : null,
    }))
    .filter((c) => c.id !== '');
}

// K-71: format through the shared `formatMoney` so de-CH thousands grouping is applied once, in one
// place. The asset register is kept in the workspace base currency and carries no per-row currency,
// so the base (CHF) is passed explicitly rather than assumed inside the formatter.
const money = (rappen: number): string => formatMoney(rappen, 'CHF');
/** The figure alone, in a list whose every row is in the book's own currency. */
const figure = (rappen: number): string => money(rappen).slice('CHF '.length);

/** An asset's lifecycle on the shared Status vocabulary (K-22): glyph plus word, one weight. */
export function assetStatusKind(status: string): StatusKind {
  switch (status) {
    case 'active':
      return 'success';
    case 'draft':
      return 'neutral';
    default:
      // fully_depreciated, disposed, archived: the asset is out of use, which is a quiet state.
      return 'inactive';
  }
}

interface AcqDraft {
  date: string;
  amountMajor: string; // CHF major units, converted to Rappen on submit
  creditAccountId: string;
  residualMajor: string; // primary acquisition only
  description: string;
  /** D241 an-acq-vat (primary acquisition only): the input-tax code, '' for none. */
  taxCode: string;
  /** The Vorsteuer in CHF major units; prefilled from the code's rate until the person types it. */
  inputTaxMajor: string;
  inputTaxTouched: boolean;
  /** The Vorsteuer account; '' lets the engine take `assets.input_tax_account` (1171, else 1170). */
  vatAccountId: string;
  /** D241 an-ch-capitalise-min: capitalise below `assets.capitalise_min_rappen` in this one case, with its reason. */
  capitaliseAnyway: boolean;
  capitaliseReason: string;
}

const EMPTY_ACQ: AcqDraft = {
  date: '',
  amountMajor: '',
  creditAccountId: '',
  residualMajor: '',
  description: '',
  taxCode: '',
  inputTaxMajor: '',
  inputTaxTouched: false,
  vatAccountId: '',
  capitaliseAnyway: false,
  capitaliseReason: '',
};

/** D241 (an-ch-leasing, an-ch-capitalise-min, an-meth-picker): the acquire and master refusals with a sentence of their own. */
const ACQUIRE_REFUSALS = ['asset_leased_not_capitalised', 'below_capitalisation_threshold', 'method_disabled'] as const;

/** The sentence key of an acquire or master-form refusal, or null for the shared banner text. */
export function acquireRefusalKey(error: Err | null): string | null {
  if (error === null) return null;
  const code = String(error.error ?? '');
  if (code === 'invalid_input' && (error as { field?: unknown }).field === 'capitaliseBelowThresholdReason') {
    return 'assets.acquisition.refusal.capitaliseBelowThresholdReason';
  }
  return (ACQUIRE_REFUSALS as readonly string[]).includes(code) ? `assets.acquisition.refusal.${code}` : null;
}

/** an-ch-capitalise-min: the per-call override, sent only while the person chose it. */
export function capitaliseFields(d: Pick<AcqDraft, 'capitaliseAnyway' | 'capitaliseReason'>): { capitaliseBelowThreshold?: true; capitaliseBelowThresholdReason?: string } {
  return d.capitaliseAnyway ? { capitaliseBelowThreshold: true, capitaliseBelowThresholdReason: d.capitaliseReason.trim() } : {};
}

/** D241 an-acq-vat: one workspace VAT code as `vat_codes` answers it. */
function parseTaxCodes(body: unknown): TaxCodeLike[] {
  const rows = (body as { taxCodes?: unknown })?.taxCodes;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.code === 'string')
    .filter((r) => r.active !== false)
    .map((r) => ({
      code: String(r.code),
      kind: String(r.kind ?? ''),
      rateBp: num(r.rateBp),
      label: String(r.label ?? r.code),
      ...(typeof r.formLine === 'string' ? { formLine: r.formLine } : {}),
    }));
}

/** D241 an-acq-vat: the Vorsteuer a net cost carries at the code's rate on the purchase date, in Rappen. */
export function inputTaxOf(costRappen: number, code: TaxCodeLike | undefined, date: string): number {
  if (code === undefined || !Number.isFinite(costRappen) || costRappen <= 0) return 0;
  return Math.round((costRappen * displayRateBp(code.kind, code.rateBp, date)) / 10000);
}

/** D241 an-acq-vat: the acquire fields of the input tax, only when a code is chosen. */
export function inputTaxFields(d: Pick<AcqDraft, 'taxCode' | 'inputTaxMajor' | 'vatAccountId'>): { taxCode?: string; inputTaxRappen?: number; vatAccountId?: string } {
  if (d.taxCode === '') return {};
  return {
    taxCode: d.taxCode,
    inputTaxRappen: Math.round(Number(d.inputTaxMajor.trim() || '0') * 100),
    ...(d.vatAccountId === '' ? {} : { vatAccountId: d.vatAccountId }),
  };
}

/** H07: the opening-balance drawer inputs. Cost and accumulated are entered in major units and converted
 * to Rappen; the offset (equity/opening) account carries the net book value. */
interface OpeningDraft {
  date: string;
  costMajor: string;
  accumulatedMajor: string;
  offsetAccountId: string;
  description: string;
}

const EMPTY_OPENING: OpeningDraft = { date: '', costMajor: '', accumulatedMajor: '', offsetAccountId: '', description: '' };

interface TransferDraft {
  toLocationId: string;
  toResponsibleUserId: string;
  effectiveDate: string;
  reason: string;
}

/** H06: the dispose drawer's inputs. Proceeds are entered in major units and converted to Rappen. */
interface DisposeDraft {
  disposalDate: string;
  proceedsMajor: string;
  proceedsAccountId: string;
  gainLossAccountId: string;
  reason: string;
  counterparty: string;
  /** D191: the optional proceeds document, `invoice:<id>` or `payment:<id>`; '' links none. */
  proceedsDoc: string;
  /** D241 an-disp-trade-in: the asset goes to the supplier against a new purchase, at its market value. */
  tradeIn: boolean;
}

/** D191: one pickable proceeds document (an issued invoice or a standing incoming payment). */
export interface ProceedsOption {
  key: string;
  label: string;
}

/** D191: the open invoices and standing incoming payments a disposal may name as its proceeds. */
export function proceedsOptions(docs: unknown, payments: unknown, money: (minor: number) => string, invoiceWord: string, paymentWord: string): ProceedsOption[] {
  const rows = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object') : [];
  const invoices = rows(docs)
    .filter((d) => d.type === 'invoice' && d.status !== 'draft' && d.status !== 'cancelled' && typeof d.id === 'string')
    .map((d) => ({ key: `invoice:${String(d.id)}`, label: `${invoiceWord} ${String(d.number ?? d.id)} · ${money(num(d.totalMinor))}` }));
  const pays = rows(payments)
    .filter((p) => p.direction === 'incoming' && p.status === 'posted' && typeof p.id === 'string')
    .map((p) => ({ key: `payment:${String(p.id)}`, label: `${paymentWord} ${String(p.date ?? '')} · ${money(num(p.baseAmountMinor ?? p.amountMinor))}` }));
  return [...invoices, ...pays];
}

/** D191: the engine fields for a picked proceeds document. */
function proceedsFields(key: string): { proceedsInvoiceId?: string; proceedsPaymentId?: string } {
  if (key.startsWith('invoice:')) return { proceedsInvoiceId: key.slice('invoice:'.length) };
  if (key.startsWith('payment:')) return { proceedsPaymentId: key.slice('payment:'.length) };
  return {};
}

/** D241 an-disp-trade-in: the trade-in flag, and the proceeds as the market value the engine checks them against
 * (only while the person enters the amount; a linked invoice brings its own). */
export function tradeInFields(tradeIn: boolean, derived: boolean, proceedsRappen: number): { tradeIn?: true; marketValueRappen?: number } {
  if (!tradeIn) return {};
  return derived ? { tradeIn: true } : { tradeIn: true, marketValueRappen: proceedsRappen };
}

/** H06: the previewed disposal journal (asset_disposal_preview), the exact entry a dispose will post. */
interface DisposalPreviewLine {
  accountNumber: string;
  accountName: string;
  debitRappen: number;
  creditRappen: number;
}
interface DisposalPreview {
  acquisitionCostRappen: number;
  accumulatedDeprRappen: number;
  netBookValueRappen: number;
  proceedsRappen: number;
  gainLossRappen: number;
  lines: DisposalPreviewLine[];
  /** D191: amount / currency / counterparty differences between the proceeds and the linked document; D241 adds
   * the trade-in, the related-party and the VAT notes. Each keeps the figure it names. */
  warnings: DisposalWarning[];
  /** D192: the proceeds come from the linked invoice's sale line (the engine derived them). */
  proceedsFromDocument: boolean;
  /** D192: the account the proceeds (or the clearing) land on, as `number name`. */
  proceedsAccountLabel: string | null;
  /** D192: the Abgrenzung a sale across a year end posts with the disposal, or null. */
  abgrenzung: { kind: string; periodEnd: string; reversalDate: string; lines: DisposalPreviewLine[] } | null;
}

/** One engine warning on a disposal: its code and the amount it names (proceeds, or the value it compares to). */
export interface DisposalWarning {
  code: string;
  proceedsRappen: number | null;
  valueRappen: number | null;
  saldoRateBp: number | null;
}

export function parseDisposalWarnings(raw: unknown): DisposalWarning[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((w): w is Record<string, unknown> => w !== null && typeof w === 'object' && typeof w.code === 'string' && w.code !== '')
    .map((w) => ({ code: String(w.code), proceedsRappen: numOrNull(w.proceedsRappen), valueRappen: numOrNull(w.valueRappen), saldoRateBp: numOrNull(w.saldoRateBp) }));
}

/** The disposal warnings that have their own sentence (`assets.disposal.warning.<code>`). */
const DISPOSAL_WARNINGS = [
  'proceeds_amount_differs',
  'proceeds_currency_differs',
  'counterparty_differs',
  'proceeds_payment_spans_invoices',
  'proceeds_double_counted',
  'proceeds_payment_partly_unallocated',
  'proceeds_exceed_sale_line',
  'sale_reduced',
  'sale_in_other_month',
  'sale_in_other_financial_year',
  'abgrenzung_period_locked',
  'abgrenzung_vat_return_ready',
  // D241
  'trade_in',
  'related_party_below_value',
  'sale_without_vat_document',
  'saldo_rate_of_activity',
  'depreciated_past_disposal',
] as const;

/** D241: the sentence key of a disposal warning; a code without its own sentence gets the neutral one (D204). */
export function disposalWarningKey(code: string): string {
  return (DISPOSAL_WARNINGS as readonly string[]).includes(code) ? `assets.disposal.warning.${code}` : 'assets.disposal.warning.other';
}

function previewLinesOf(raw: unknown): DisposalPreviewLine[] {
  const rows = Array.isArray(raw) ? raw : [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      accountNumber: String(r.account_number ?? ''),
      accountName: String(r.account_name ?? ''),
      debitRappen: num(r.debit_rappen),
      creditRappen: num(r.credit_rappen),
    }));
}

function parseDisposalPreview(body: unknown): DisposalPreview | null {
  const p = (body as { preview?: unknown })?.preview;
  if (p === null || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  const rawLines = Array.isArray(o.journal_lines) ? o.journal_lines : [];
  const lines: DisposalPreviewLine[] = rawLines
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      accountNumber: String(r.account_number ?? ''),
      accountName: String(r.account_name ?? ''),
      debitRappen: num(r.debit_rappen),
      creditRappen: num(r.credit_rappen),
    }));
  return {
    acquisitionCostRappen: num(o.acquisition_cost_rappen),
    accumulatedDeprRappen: num(o.accumulated_depr_rappen),
    netBookValueRappen: num(o.net_book_value_rappen),
    proceedsRappen: num(o.proceeds_rappen),
    gainLossRappen: num(o.gain_loss_rappen),
    lines,
    warnings: parseDisposalWarnings(o.warnings),
    proceedsFromDocument: o.proceeds_from_document === true,
    proceedsAccountLabel:
      o.proceeds_account !== null && typeof o.proceeds_account === 'object'
        ? `${String((o.proceeds_account as { number?: unknown }).number ?? '')} ${String((o.proceeds_account as { name?: unknown }).name ?? '')}`.trim()
        : null,
    abgrenzung:
      o.abgrenzung !== null && typeof o.abgrenzung === 'object'
        ? {
            kind: String((o.abgrenzung as { kind?: unknown }).kind ?? ''),
            periodEnd: String((o.abgrenzung as { period_end?: unknown }).period_end ?? ''),
            reversalDate: String((o.abgrenzung as { reversal_date?: unknown }).reversal_date ?? ''),
            lines: previewLinesOf((o.abgrenzung as { lines?: unknown }).lines),
          }
        : null,
  };
}

/** D241: the corrections (method change, extra depreciation) apply to an asset in use only. */
const correctable = (a: { status: string }): boolean => a.status === 'active' || a.status === 'fully_depreciated';

/** Today as YYYY-MM-DD, the transfer default (a physical move is normally recorded on the day). */
const today = (): string => bookToday();

const EMPTY_TRANSFER: TransferDraft = { toLocationId: '', toResponsibleUserId: '', effectiveDate: '', reason: '' };

const EMPTY_DISPOSE: DisposeDraft = {
  disposalDate: '',
  proceedsMajor: '',
  proceedsAccountId: '',
  gainLossAccountId: '',
  reason: '',
  counterparty: '',
  proceedsDoc: '',
  tradeIn: false,
};

/** The phone list row's cells besides number and name (the pick's two lines). */
const PHONE_LIST_COLUMNS = ['category', 'status', 'nbv'] as const;


const assetKey = (a: Asset): string => a.id;
const eventKey = (tr: LedgerEvent): string => tr.id;

/** The movements of one asset (H07), verbatim. The book value after each is a running figure: it stands in date order only. */
function LedgerList({ events, entryNumbers, rowActions }: { events: readonly LedgerEvent[]; entryNumbers: ReadonlyMap<string, string>; rowActions: (tr: LedgerEvent) => OverflowMenuItem[] }) {
  const t = useT();
  const cal = useCalendarFormat();
  const columns: TableColumn<LedgerEvent>[] = [
    { key: 'date', header: t('assets.ledger.col.date'), kind: 'date', name: true, value: (tr) => tr.date, render: (tr) => cal.date(tr.date) },
    // The event TYPE is a word, not a status: plain text, no badge (K-22 keeps Status for states).
    {
      key: 'type',
      header: t('assets.ledger.col.type'),
      kind: 'category',
      fill: true,
      value: (tr) => t(`assets.acquisition.txnType.${tr.type}`),
      render: (tr) => (
        <>
          {t(`assets.acquisition.txnType.${tr.type}`)}
          {tr.reversedByTransactionId !== null && <> <Status kind="inactive" label={t('assets.ledger.reversed')} /></>}
        </>
      ),
    },
    { key: 'deltaCost', header: t('assets.ledger.col.deltaCost'), kind: 'amount', value: (tr) => (tr.deltaCostRappen === 0 ? null : { minor: tr.deltaCostRappen, currency: 'CHF' }), render: (tr) => (tr.deltaCostRappen === 0 ? '-' : figure(tr.deltaCostRappen)) },
    { key: 'deltaAccum', header: t('assets.ledger.col.deltaAccum'), kind: 'amount', value: (tr) => (tr.deltaAccumDeprRappen === 0 ? null : { minor: tr.deltaAccumDeprRappen, currency: 'CHF' }), render: (tr) => (tr.deltaAccumDeprRappen === 0 ? '-' : figure(tr.deltaAccumDeprRappen)) },
    { key: 'nbv', header: t('assets.ledger.col.nbv'), kind: 'amount', ownOrder: true, value: (tr) => ({ minor: tr.netBookValueAfterRappen, currency: 'CHF' }), render: (tr) => figure(tr.netBookValueAfterRappen) },
    {
      key: 'journal',
      header: t('assets.ledger.col.journal'),
      value: (tr) => entryNumbers.get(tr.journalEntryId) || null,
      render: (tr) =>
        tr.journalEntryId === '' ? (
          '-'
        ) : (
          <Link className="fa-ref fa-code" to={entryHref(tr.journalEntryId)}>
            {entryNumbers.get(tr.journalEntryId) || t('assets.ledger.openEntry')}
          </Link>
        ),
    },
  ];
  const list = useTableList<LedgerEvent>({ id: 'asset-movements', name: t('assets.acquisition.transactions'), columns, rows: events, rowKey: eventKey, loads: 'all' });
  return <DataTable list={list} caption={t('assets.acquisition.transactions')} rowActions={rowActions} rowActionsLabel={(tr) => t('assets.ledger.reverseActionsLabel', { date: cal.date(tr.date) })} />;
}

export function AssetRegister() {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [assets, setAssets] = useState<Asset[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  // D241 (an-list-filters): location, acquisition year and responsible person.
  const [locationFilter, setLocationFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [responsibleFilter, setResponsibleFilter] = useState('');
  // D241 (an-use-journal-link, layout A): the open row is the URL's `?asset=`, so a journal entry links to it.
  const [params, setParams] = usePageParams();
  // Without a word in the address the page opens on the first view the person may read (ui87, A5a).
  const location = useLocation();
  const landing = useLandingTab('assets', ANLAGEN_VIEWS, location.search !== '' || viewWasChosen(location.state) ? 'register' : null);
  const openId = params.get('asset');
  const setOpenId = useCallback(
    (id: string | null) => {
      setParams(
        (cur) => {
          const next = new URLSearchParams(cur);
          if (id === null) next.delete('asset');
          else next.set('asset', id);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  // assets-3 (pick A): the run lives in this list; the address says so, so «back» leaves it and a link opens it.
  const runAsked = params.get(RUN_PARAM);
  // 26.12.2026: so does the Verteilschlüssel, for a person who changes the cost centres there.
  const setRun = useCallback(
    (period: string | null) => {
      setParams(
        (cur) => {
          const next = new URLSearchParams(cur);
          if (period === null) next.delete(RUN_PARAM);
          else next.set(RUN_PARAM, period);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  const [booked, setBooked] = useState<BookedRun | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<Err | null>(null);
  const [privateOpen, setPrivateOpen] = useState(false);
  // How far the books are written off, and the assets that are not there yet (`asset_depreciation_run_preview`, a read).
  const [through, setThrough] = useState<{ month: string | null; behind: string[] }>({ month: null, behind: [] });
  const [totals, setTotals] = useState<{ cost: number; nbv: number } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const periodLabel = useRunPeriodLabel();
  // UI pass 25.11.2026 (pick A): the step the opened asset shows on its right.
  const [part, setPart] = useState<AssetRowPart>('plan');
  // The page's layout (`assets.page_layout`): A `list` (default) or the kept C `split`; a phone shows C as the list.
  const [storedLayout] = usePref<string>('assets.page_layout');
  const splitLayout = storedLayout === 'split';
  // Kostenstellen einer Anlage (26.12.2026): on while the company switched it on; the view is the person's own.
  const ccShares = useCostCenterShares(workspaceId);
  const [ccView] = usePref<string>('assets.cost_center_view');
  const ccToast = useUndoToast();
  // Only a company that gives an asset several cost centres has the table; the address alone opens nothing.
  const keyAsked = keyViewAsked(params, ccShares);
  // The shares that count today, for the column «Kostenstelle»: one read for the whole register.
  const [sharesToday, setSharesToday] = useState<Map<string, Share[]>>(new Map());
  const loadShares = useCallback(async () => {
    if (workspaceId === null || !ccShares) return;
    const res = await client.call('asset_cost_center_key', { workspaceId });
    const key = isErr(res.body) ? null : parseKey(res.body);
    if (key !== null) setSharesToday(new Map(key.assets.map((k) => [k.assetId, k.shares])));
  }, [client, workspaceId, ccShares]);
  useEffect(() => {
    void loadShares();
  }, [loadShares]);
  // Geplante Anschaffungen (26.12.2026): in a company that plans them, drawn as the person chose.
  const planned = usePlannedPurchases(workspaceId);
  usePlanVoice(planned ? workspaceId : null, ccToast);
  const [storedPlanView] = usePref<string>('assets.plan_view');
  const [openOn] = usePref<string>('assets.open_on');
  const planView: PlanView = storedPlanView === 'register' || storedPlanView === 'year' ? storedPlanView : 'outlook';
  // A link into the register and a click on «Register» are the register; else the page opens where the person said.
  const planAsked = planned && planView !== 'register' && !keyAsked && (params.get(PLAN_PARAM) !== null || (openOn === 'plans' && location.search === '' && !viewWasChosen(location.state)));
  const navigate = useNavigate();
  const planViewWas = useRef(planView);
  useEffect(() => {
    const was = planViewWas.current;
    planViewWas.current = planView;
    // Chosen in the gear over the register's own list: the person sees what they chose.
    if (planned && was === 'register' && planView !== 'register') void navigate(PLAN_HREF, { replace: true });
  }, [planned, planView, navigate]);
  const phone = usePhone();
  // D241 (an-list-columns): the person's columns.
  const [storedColumns] = usePref<string[]>('assets.columns');
  const shownColumns = assetListColumns(storedColumns);
  // D241 (an-loc-bulk-studio, an-list-bulk): the selection, and whether archive and dispose run over it.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkActions, setBulkActions] = useState(false);
  const [bulkArchiving, setBulkArchiving] = useState(false);
  const [bulkOutcome, setBulkOutcome] = useState<{ id: string; number: string; ok: boolean; error: Err | null }[] | null>(null);
  const [disposeQueue, setDisposeQueue] = useState<string[]>([]);
  /** How many assets the running disposal of a selection walks through; 0 for a single one. */
  const [disposeTotal, setDisposeTotal] = useState(0);
  // D241 (an-meth-change, an-ch-extra, an-acq-auto-draft): which corrections the workspace has switched on, and
  // the asset a correction drawer is open for.
  const [corrections, setCorrections] = useState({ methodChange: false, extra: false, draftFromBill: false, split: false });
  // D241 an-ch-private-use: whether the form draws the private share, and the share it suggests.
  const [privateUse, setPrivateUse] = useState({ on: false, defaultPct: '0.9' });
  const [methodChanging, setMethodChanging] = useState<Asset | null>(null);
  // D241 an-stamm-split: the asset the split drawer is open for.
  const [splitting, setSplitting] = useState<Asset | null>(null);
  const [extraDepreciating, setExtraDepreciating] = useState<Asset | null>(null);
  const [billDraftsOpen, setBillDraftsOpen] = useState(false);
  // D241: the pick lists of the master form.
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [people, setPeople] = useState<PickOption[]>([]);
  const [suppliers, setSuppliers] = useState<PickOption[]>([]);
  const [bills, setBills] = useState<BillOption[]>([]);
  const [contactNames, setContactNames] = useState<ReadonlyMap<string, StoredName>>(new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  // The asset just saved carries the serial number of this one (`same_serial_number`), until the next write.
  const [sameSerial, setSameSerial] = useState<{ number: string; name: string } | null>(null);
  const [drawer, setDrawer] = useState<'closed' | 'create' | string>('closed');
  const kept = useKeptForm(workspaceId, 'assets.asset.new', { onAct: () => setWriteError(null) });
  const [newDraft, setNewDraft] = useKept<AssetFormDraft>(kept, 'draft', EMPTY_FORM);
  const [editDraft, setEditDraft] = useState<AssetFormDraft>(EMPTY_FORM);
  const creating = drawer === 'create';
  const draft = creating ? newDraft : editDraft;
  const setDraft = creating ? setNewDraft : setEditDraft;
  const [draftBefore, setDraftBefore] = useState<AssetFormDraft>(EMPTY_FORM);
  const [editing, setEditing] = useState<Asset | null>(null);
  const [archiving, setArchiving] = useState<Asset | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [acquiring, setAcquiring] = useState<Asset | null>(null);
  const [acqDraft, setAcqDraft] = useState<AcqDraft>(EMPTY_ACQ);
  // D241 an-acq-vat: the workspace's VAT codes, read when the acquire drawer opens.
  const [taxCodes, setTaxCodes] = useState<TaxCodeLike[]>([]);
  // D241 an-ch-capitalise-min: the threshold the engine named when it refused, kept while the drawer is open.
  const [acqThreshold, setAcqThreshold] = useState<number | null>(null);
  const [viewing, setViewing] = useState<Asset | null>(null);
  const [txns, setTxns] = useState<LedgerEvent[] | null>(null);
  // STOP 3 (4, 39): the Belegnummer of each event's journal entry (`get_entry`), never the engine's id.
  const [entryNumbers, setEntryNumbers] = useState<ReadonlyMap<string, string>>(new Map());
  // STOP 3 (11): how many movements and maintenance entries the open asset has, shown after the part's word.
  const [partCounts, setPartCounts] = useState<{ id: string; mov: number; mnt: number } | null>(null);
  // H07, opening balance: the draft asset being seeded and its input draft.
  const [opening, setOpening] = useState<Asset | null>(null);
  const [openDraft, setOpenDraft] = useState<OpeningDraft>(EMPTY_OPENING);
  // H05, transfer & location: the location list (transfer target + label dimension), the asset being
  // transferred, its draft, and its loaded history.
  const [locations, setLocations] = useState<AssetLocation[]>([]);
  // D241 (an-loc-bulk-studio): one asset, or the selection, moves in one `asset_transfer`.
  const [transferring, setTransferring] = useState<Asset[] | null>(null);
  const [transferDraft, setTransferDraft] = useState<TransferDraft>(EMPTY_TRANSFER);
  const [history, setHistory] = useState<AssetTransferRow[] | null>(null);
  // H06, disposal: the asset being disposed, its draft, and the live journal preview.
  const [disposing, setDisposing] = useState<Asset | null>(null);
  const [dispDraft, setDispDraft] = useState<DisposeDraft>(EMPTY_DISPOSE);
  const [dispPreview, setDispPreview] = useState<DisposalPreview | null>(null);
  // D170: the ledger event a person is about to take back. The reverse runs only from the confirm
  // dialog, never straight from the row's menu. D204: no reason; an optional note only when the
  // workspace asks for one (`audit.ask_reason`).
  const askReason = useAskReason();
  const [reversingTxn, setReversingTxn] = useState<LedgerEvent | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  // D191: the single-case override of the proceeds check (audited; D204: no reason needed).
  const [overrideProceeds, setOverrideProceeds] = useState(false);
  // D191: the workspace setting `assets.proceeds_check` as asset_ledger_get reports it.
  const [proceedsCheck, setProceedsCheck] = useState<ProceedsCheckMode>('refuse');
  const [overrideReason, setOverrideReason] = useState('');
  const [proceedsChoices, setProceedsChoices] = useState<ProceedsOption[]>([]);
  const [dispPreviewError, setDispPreviewError] = useState<{ field: 'doc' | 'date'; key: string } | null>(null);
  // D192: how a linked disposal books its proceeds; with an invoice under `clear_via_document` the
  // engine derives them and the amount and account fields give way to the preview's figures.
  const [proceedsBooking, setProceedsBooking] = useState<ProceedsBookingMode>('clear_via_document');
  // D192: the date is pre-filled from a refusal's suggestion only while the person has not touched it.
  const [dispDateTouched, setDispDateTouched] = useState(false);

  const canWrite = can(CAP.manageMasterData);
  // A capitalisation posts a journal, so the honest gate is the posting capability; the register CRUD
  // stays on manage_master_data. `whoami` fails open and the engine is the real gate (the standing rule).
  const canPost = can(CAP.post);
  const canCancel = canPost && can(CAP.cancelBookings);
  const creditAccounts = useMemo(() => accounts.filter((a) => CREDIT_TYPES.has(a.type)), [accounts]);
  // H06: the proceeds picker offers money-side accounts, the gain/loss picker income/expense accounts.
  const proceedsAccounts = useMemo(() => accounts.filter((a) => PROCEEDS_TYPES.has(a.type)), [accounts]);
  const gainLossAccounts = useMemo(() => accounts.filter((a) => GAIN_LOSS_TYPES.has(a.type)), [accounts]);
  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(null);
    const trimmed = search.trim();
    const listCall = trimmed
      ? client.call('asset_search', { workspaceId, query: trimmed })
      : client.call('asset_list', { workspaceId, includeArchived: true });
    const [listed, cats, accts, locs, centers, members, contacts, bulk, methodChange, extra, draftFromBill, split, privUse, privBp, runNow] = await Promise.all([
      listCall,
      client.call('asset_category_list', { workspaceId }),
      client.call('list_accounts', { workspaceId }),
      client.call('asset_location_list', { workspaceId, active: true }),
      client.call('list_cost_centers', { workspaceId, includeArchived: true }),
      client.call('list_members', { workspaceId }),
      client.call('list_contacts', { workspaceId, includeArchived: true }),
      client.call('settings_get', { workspaceId, key: 'assets.bulk_actions' }),
      // D241 (an-meth-change, an-ch-extra, an-acq-auto-draft): each correction shows only while its setting is on.
      client.call('settings_get', { workspaceId, key: 'assets.method_change' }),
      client.call('settings_get', { workspaceId, key: 'assets.extra_depreciation' }),
      client.call('settings_get', { workspaceId, key: 'assets.draft_from_bill' }),
      // D241 an-stamm-split.
      client.call('settings_get', { workspaceId, key: 'assets.split' }),
      // D241 an-ch-private-use.
      client.call('settings_get', { workspaceId, key: 'assets.private_use' }),
      client.call('settings_get', { workspaceId, key: 'assets.private_share_bp' }),
      client.call('asset_depreciation_run_preview', { workspaceId, period: bookThisMonth() }),
    ]);
    if (isErr(listed.body)) {
      setFailed(listed.body);
      setLoading(false);
      return;
    }
    const parsed = parseAssets(listed.body);
    if (parsed === null) {
      setFailed(UNREADABLE_ANSWER);
      setLoading(false);
      return;
    }
    setAssets(parsed);
    setTotals(parseTotals(listed.body));
    const now = isErr(runNow.body) ? null : parsePreview(runNow.body);
    setThrough({ month: now?.bookedThrough ?? null, behind: now?.behindAssetIds ?? [] });
    if (!isErr(cats.body)) setCategories(parseCategories(cats.body));
    // Render the credit-account picker from the RECORDED payload, never a literal chart.
    if (!isErr(accts.body)) setAccounts(parseAccounts(accts.body));
    if (!isErr(locs.body)) setLocations(parseLocations(locs.body));
    if (!isErr(centers.body)) setCostCenters(parseCostCenters(centers.body));
    if (!isErr(members.body)) setPeople(peopleOf(members.body));
    if (!isErr(contacts.body)) {
      setSuppliers(suppliersOf(contacts.body));
      setContactNames(contactNamesOf(contacts.body));
    }
    setBulkActions(settingOn(bulk.body));
    setCorrections({
      methodChange: settingOn(methodChange.body),
      extra: settingOn(extra.body),
      draftFromBill: settingOn(draftFromBill.body),
      split: settingOn(split.body),
    });
    setPrivateUse({ on: settingOn(privUse.body), defaultPct: isErr(privBp.body) ? '0.9' : privateShareDefaultPct(privBp.body) });
    setLoading(false);
  }, [client, workspaceId, search]);

  useEffect(() => {
    void load();
  }, [load]);

  const keep = useCallback(
    (a: Asset) =>
      (categoryFilter === '' || a.categoryId === categoryFilter) &&
      (statusFilter === '' || a.status === statusFilter) &&
      (locationFilter === '' || a.locationId === locationFilter) &&
      (yearFilter === '' || a.acquisitionDate.startsWith(yearFilter)) &&
      (responsibleFilter === '' || a.responsibleUserId === responsibleFilter),
    [categoryFilter, statusFilter, locationFilter, yearFilter, responsibleFilter],
  );

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      setSameSerial(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return false;
      }
      const said = (response.body as { warnings?: { code: string; assetNumber?: string; assetName?: string }[] }).warnings?.find((w) => w.code === 'same_serial_number');
      if (said !== undefined) setSameSerial({ number: said.assetNumber ?? '', name: said.assetName ?? '' });
      await load();
      return true;
    },
    [client, workspaceId, load],
  );

  // The purchase invoices a supplier may be linked to, read when the form opens (an-stamm-supplier).
  const loadBills = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('list_vendor_bills', { workspaceId });
    setBills(isErr(res.body) ? [] : billsOf(res.body, money));
  }, [client, workspaceId]);
  const openCreate = () => {
    setWriteError(null);
    setEditing(null);
    setDraftBefore(EMPTY_FORM);
    setDrawer('create');
    void loadBills();
  };
  const openEdit = (a: Asset) => {
    setWriteError(null);
    setEditing(a);
    setEditDraft(formFromAsset(a));
    setDraftBefore(formFromAsset(a));
    setDrawer(a.id);
    void loadBills();
  };
  const closeDrawer = () => {
    setDrawer('closed');
    setEditing(null);
  };

  // When a category is chosen while creating, pull its resolved defaults and prefill the trio.
  const onCategoryChange = useCallback(
    async (categoryId: string) => {
      setNewDraft((d) => ({ ...d, categoryId }));
      if (categoryId === '' || workspaceId === null) return;
      const resolved = await client.call('asset_category_resolve_defaults', { workspaceId, categoryId });
      if (isErr(resolved.body)) return;
      const defaults = (resolved.body as { defaults?: Record<string, unknown> }).defaults;
      // The defaults read names no rate yet; the category list carries it (the engine inherits the same one).
      const fromList = catById.get(categoryId)?.decliningRateBp ?? null;
      if (!defaults) return;
      setNewDraft((d) => {
        // The entry may have been let go, stored or moved to another category while this was read.
        if (d.categoryId !== categoryId) return d;
        const method = String(defaults.depreciationMethod ?? '');
        return {
          ...d,
          depreciationMethod: method === '' ? d.depreciationMethod : method,
          usefulLifeMonths: typeof defaults.usefulLifeMonths === 'number' ? String(defaults.usefulLifeMonths) : '',
          // an-cat-rate / an-meth-declining-rate: the category's degressive rate, the asset's until changed here.
          decliningRatePct:
            typeof defaults.decliningRateBp === 'number'
              ? String(defaults.decliningRateBp / 100)
              : fromList !== null
                ? String(fromList / 100)
                : '',
          residualMajor:
            typeof defaults.residualValueRappen === 'number' && defaults.residualValueRappen > 0
              ? (defaults.residualValueRappen / 100).toFixed(2)
              : '',
          costCenterId: d.costCenterId,
        };
      });
    },
    [client, workspaceId, catById, setNewDraft],
  );

  const financialLocked = editing !== null && editing.status !== 'draft';
  const terminal = editing !== null && (editing.status === 'archived' || editing.status === 'disposed');

  const submit = useCallback(async () => {
    let ok = false;
    if (drawer === 'create') {
      ok = await write('asset_create', { idempotencyKey: kept.key(), ...createInputOf(draft) });
    } else {
      // Only what changed; the financial baseline only while still draft (the engine is the gate).
      const patch = patchOf(draft, draftBefore, financialLocked);
      ok = Object.keys(patch).length === 0 || (await write('asset_update', { assetId: drawer, patch, idempotencyKey: newKey() }));
    }
    if (ok) closeDrawer();
  }, [write, draft, draftBefore, drawer, financialLocked, kept]);

  const confirmArchive = useCallback(async () => {
    if (archiving === null) return;
    const ok = await write('asset_archive', { assetId: archiving.id, idempotencyKey: newKey() });
    if (ok) setArchiving(null);
  }, [write, archiving]);

  // A draft asset acquires (primary), an active one adds capitalisation: one drawer, chosen by status.
  const openAcquire = (a: Asset) => {
    setWriteError(null);
    // D241 an-acq-vat: the Vorsteuer account the engine would take (`assets.input_tax_account`, 1171 for
    // investments, else 1170), shown as the visible default.
    const vst = accounts.find((x) => x.number === '1171') ?? accounts.find((x) => x.number === '1170');
    setAcqDraft({
      ...EMPTY_ACQ,
      date: a.acquisitionDate,
      amountMajor: a.status === 'draft' ? (a.acquisitionCostRappen / 100).toFixed(2) : '',
      vatAccountId: vst?.id ?? '',
    });
    setAcquiring(a);
    setAcqThreshold(null);
    if (workspaceId !== null && a.status === 'draft') {
      void client.call('vat_codes', { workspaceId }).then((res) => setTaxCodes(isErr(res.body) ? [] : parseTaxCodes(res.body)));
    }
  };
  const closeAcquire = () => {
    setAcquiring(null);
    setAcqDraft(EMPTY_ACQ);
  };

  const acqIsPrimary = acquiring !== null && acquiring.status === 'draft';

  // D241 an-ch-capitalise-min: a refusal below the threshold opens the one-case override under the amount.
  useEffect(() => {
    if (writeError?.error === 'below_capitalisation_threshold') {
      const min = (writeError as { thresholdRappen?: unknown }).thresholdRappen;
      setAcqThreshold(typeof min === 'number' ? min : 0);
    }
  }, [writeError]);

  const submitAcquire = useCallback(async () => {
    if (acquiring === null) return;
    const amountRappen = Math.round(Number(acqDraft.amountMajor.trim()) * 100);
    const residual = acqDraft.residualMajor.trim();
    let ok = false;
    if (acqIsPrimary) {
      ok = await write('asset_acquire', {
        assetId: acquiring.id,
        date: acqDraft.date,
        acquisitionCostRappen: amountRappen,
        creditAccountId: acqDraft.creditAccountId,
        residualValueRappen: residual === '' ? undefined : Math.round(Number(residual) * 100),
        description: acqDraft.description.trim() === '' ? undefined : acqDraft.description.trim(),
        ...inputTaxFields(acqDraft),
        ...(acqThreshold !== null && amountRappen < acqThreshold ? capitaliseFields(acqDraft) : {}),
        idempotencyKey: newKey(),
      });
    } else {
      ok = await write('asset_add_capitalisation', {
        assetId: acquiring.id,
        date: acqDraft.date,
        amountRappen,
        creditAccountId: acqDraft.creditAccountId,
        description: acqDraft.description.trim() === '' ? undefined : acqDraft.description.trim(),
        idempotencyKey: newKey(),
      });
    }
    if (ok) closeAcquire();
  }, [write, acquiring, acqDraft, acqIsPrimary, acqThreshold]);

  const openTxns = useCallback(
    async (a: Asset) => {
      setOpenId(a.id);
      setPart('mov');
      setViewing(a);
      setTxns(null);
      if (workspaceId === null) return;
      // The authoritative per-asset ledger (H07): every event with the running cost / accumulated / NBV
      // and its journal link, from asset_ledger_get.
      const res = await client.call('asset_ledger_get', { workspaceId, assetId: a.id });
      setTxns(isErr(res.body) ? [] : parseLedger(res.body));
      setProceedsCheck(isErr(res.body) ? 'refuse' : parseProceedsCheck(res.body));
    },
    [client, workspaceId, setOpenId],
  );

  useEffect(() => {
    if (workspaceId === null || txns === null) return undefined;
    let live = true;
    const ids = [...new Set(txns.map((tr) => tr.journalEntryId).filter((id) => id !== '' && !entryNumbers.has(id)))];
    if (ids.length === 0) return undefined;
    void Promise.all(
      ids.map(async (id) => {
        const res = await client.call('get_entry', { workspaceId, entryId: id });
        const entry = isErr(res.body) ? undefined : (res.body as { entry?: { number?: unknown; ref?: unknown } }).entry;
        const label = typeof entry?.number === 'string' && entry.number !== '' ? entry.number : typeof entry?.ref === 'string' && entry.ref !== '' ? entry.ref : '';
        return [id, label] as const;
      }),
    ).then((pairs) => {
      if (!live) return;
      setEntryNumbers((cur) => {
        const next = new Map(cur);
        for (const [id, label] of pairs) next.set(id, label);
        return next;
      });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, txns]);

  useEffect(() => {
    if (workspaceId === null || openId === null) return undefined;
    let live = true;
    void Promise.all([
      client.call('asset_ledger_get', { workspaceId, assetId: openId }),
      client.call('asset_maintenance_log_list', { workspaceId, assetId: openId, status: 'completed' }),
    ]).then(([ledger, log]) => {
      if (!live) return;
      const items = isErr(log.body) ? [] : (log.body as { items?: unknown }).items;
      setPartCounts({ id: openId, mov: isErr(ledger.body) ? 0 : parseLedger(ledger.body).length, mnt: Array.isArray(items) ? items.length : 0 });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, openId]);

  // D170: take one event back. On success the ledger is re-read so the new correcting row and the
  // moved status show at once (write() already reloads the register list).
  const confirmReverse = useCallback(async () => {
    if (viewing === null || reversingTxn === null) return;
    const reason = optionalReason(reverseReason);
    const why = optionalReason(overrideReason);
    const ok = await write(REVERSE_VERB, {
      assetId: viewing.id,
      transactionId: reversingTxn.id,
      ...(reason === undefined ? {} : { reason }),
      ...(overrideProceeds ? { overrideProceedsCheck: true, ...(why === undefined ? {} : { overrideReason: why }) } : {}),
      idempotencyKey: newKey(),
    });
    if (!ok) return;
    setReversingTxn(null);
    setReverseReason('');
    setOverrideProceeds(false);
    setOverrideReason('');
    await openTxns(viewing);
  }, [write, viewing, reversingTxn, reverseReason, overrideProceeds, overrideReason, openTxns]);

  // D170: an event that still stands offers Stornieren, destructive, behind its confirm dialog.
  // Stornieren is destructive, so it stays under Mehr (brand/DESIGN.md, Icon vocabulary).
  const ledgerActions = (tr: LedgerEvent): OverflowMenuItem[] =>
    REVERSIBLE_TYPES.has(tr.type) && tr.reversedByTransactionId === null
      ? [{
          key: 'reverse',
          label: t('assets.ledger.reverse'),
          danger: true,
          disabled: !canCancel,
          onSelect: () => {
            setWriteError(null);
            setReverseReason('');
            setOverrideProceeds(false);
            setOverrideReason('');
            setReversingTxn(tr);
          },
        }]
      : [];

  // H07, opening balance: seed a DRAFT asset's historical cost + accumulated depreciation. The offset
  // picker offers equity accounts (the net book value is carried against the opening/equity account).
  const equityAccounts = useMemo(() => accounts.filter((a) => a.type === 'equity'), [accounts]);
  const openOpening = (a: Asset) => {
    setWriteError(null);
    setOpenDraft({ ...EMPTY_OPENING, date: a.acquisitionDate || today() });
    setOpening(a);
  };
  const closeOpening = () => {
    setOpening(null);
    setOpenDraft(EMPTY_OPENING);
  };
  const openCostRappen = Math.round(Number(openDraft.costMajor.trim() || '0') * 100);
  const openAccumRappen = Math.round(Number(openDraft.accumulatedMajor.trim() || '0') * 100);
  const openNbvRappen = openCostRappen - openAccumRappen;
  const openingValid =
    opening !== null &&
    openDraft.date !== '' &&
    openCostRappen > 0 &&
    openAccumRappen >= 0 &&
    openAccumRappen <= openCostRappen &&
    (openNbvRappen === 0 || openDraft.offsetAccountId !== '');
  const submitOpening = useCallback(async () => {
    if (opening === null) return;
    const cost = Math.round(Number(openDraft.costMajor.trim() || '0') * 100);
    const accum = Math.round(Number(openDraft.accumulatedMajor.trim() || '0') * 100);
    const ok = await write('asset_opening_balance', {
      assetId: opening.id,
      date: openDraft.date,
      costRappen: cost,
      accumulatedDeprRappen: accum,
      offsetAccountId: cost - accum > 0 ? openDraft.offsetAccountId : undefined,
      description: openDraft.description.trim() === '' ? undefined : openDraft.description.trim(),
      idempotencyKey: newKey(),
    });
    if (ok) closeOpening();
  }, [write, opening, openDraft]);

  const locById = useMemo(() => new Map(locations.map((l) => [l.id, l])), [locations]);
  const locLabel = useCallback(
    (id: string | null): string => {
      if (id === null) return t('assets.transfer.none');
      const l = locById.get(id);
      return l ? `${l.code} ${l.name}` : id;
    },
    [locById, t],
  );

  // The transfer drawer is per-asset (the AssetDetail flow). It loads the asset's history alongside so
  // the timeline refreshes in place after a successful move.
  const openTransfer = useCallback(
    async (list: Asset[]) => {
      setWriteError(null);
      setTransferDraft({ ...EMPTY_TRANSFER, effectiveDate: today() });
      setTransferring(list);
      setHistory(null);
      const only = list.length === 1 ? list[0] : undefined;
      // Pick A: one asset moves in its own row (step Umbuchungen); a selection moves under the bulk bar.
      if (only !== undefined) {
        setOpenId(only.id);
        setPart('trf');
      }
      if (workspaceId === null || only === undefined) return;
      const res = await client.call('asset_transfer_history', { workspaceId, assetId: only.id });
      setHistory(isErr(res.body) ? [] : parseTransfers(res.body));
    },
    [client, workspaceId, setOpenId],
  );
  const closeTransfer = () => {
    setTransferring(null);
    setTransferDraft(EMPTY_TRANSFER);
    setHistory(null);
  };

  const submitTransfer = useCallback(async () => {
    if (transferring === null || transferring.length === 0) return;
    const loc = transferDraft.toLocationId.trim();
    const resp = transferDraft.toResponsibleUserId.trim();
    const ok = await write('asset_transfer', {
      assetIds: transferring.map((a) => a.id),
      toLocationId: loc === '' ? undefined : loc,
      toResponsibleUserId: resp === '' ? undefined : resp,
      effectiveDate: transferDraft.effectiveDate,
      reason: transferDraft.reason.trim() === '' ? undefined : transferDraft.reason.trim(),
      idempotencyKey: newKey(),
    });
    if (ok) {
      // Reload the history in place; keep the drawer open so the move is visibly recorded.
      const only = transferring.length === 1 ? transferring[0] : undefined;
      if (workspaceId !== null && only !== undefined) {
        const res = await client.call('asset_transfer_history', { workspaceId, assetId: only.id });
        setHistory(isErr(res.body) ? [] : parseTransfers(res.body));
      }
      setTransferDraft({ ...EMPTY_TRANSFER, effectiveDate: today() });
      // A move of the selection is done once it is recorded: the drawer closes and the selection clears.
      if (only === undefined) {
        setSelected(new Set());
        closeTransfer();
      }
    }
  }, [write, transferring, transferDraft, client, workspaceId]);

  const transferValid =
    transferDraft.effectiveDate !== '' &&
    (transferDraft.toLocationId.trim() !== '' || transferDraft.toResponsibleUserId.trim() !== '');

  // --- H06, disposal -----------------------------------------------------------------------------
  const openDispose = (a: Asset) => {
    // Pick A: the disposal is the asset's last step, in its own row (a selection walks the rows one by one).
    setOpenId(a.id);
    setPart('disp');
    setWriteError(null);
    setDispPreview(null);
    setDispDraft({ ...EMPTY_DISPOSE, disposalDate: today() });
    setDisposing(a);
    setProceedsChoices([]);
    setDispPreviewError(null);
    setDispDateTouched(false);
    if (workspaceId === null) return;
    // D191: the optional proceeds picker offers issued invoices and standing incoming payments.
    void (async () => {
      const [docs, pays, booking] = await Promise.all([
        client.call('list_documents', { workspaceId, type: 'invoice' }),
        client.call('list_payments', { workspaceId, direction: 'incoming' }),
        client.call('settings_get', { workspaceId, key: 'assets.proceeds_booking' }),
      ]);
      setProceedsBooking(isErr(booking.body) ? 'clear_via_document' : parseProceedsBooking(booking.body));
      setProceedsChoices(
        proceedsOptions(
          isErr(docs.body) ? [] : (docs.body as { documents?: unknown }).documents,
          isErr(pays.body) ? [] : (pays.body as { payments?: unknown }).payments,
          money,
          t('assets.disposal.proceedsDocInvoice'),
          t('assets.disposal.proceedsDocPayment'),
        ),
      );
    })();
  };
  const closeDispose = () => {
    setDisposeTotal(0);
    setDisposing(null);
    setDispDraft(EMPTY_DISPOSE);
    setDispPreview(null);
    setDisposeQueue([]);
  };
  // D241 (an-list-bulk): a selection disposes one asset after the other, each with its own preview and its own
  // `asset_dispose`. A posted one opens the next; closing the drawer ends the run.
  const startDisposeQueue = (list: Asset[]) => {
    const [first, ...rest] = list;
    if (first === undefined) return;
    openDispose(first);
    setDisposeQueue(rest.map((a) => a.id));
    setDisposeTotal(list.length);
  };
  const nextDispose = () => {
    const [nextId, ...rest] = disposeQueue;
    const next = assets.find((a) => a.id === nextId);
    if (next === undefined) {
      closeDispose();
      setSelected(new Set());
      return;
    }
    openDispose(next);
    setDisposeQueue(rest);
  };

  // Pick A: a step belongs to its row. Another row opening (or this one closing) drops the steps of the old one.
  useEffect(() => {
    if (viewing !== null && viewing.id !== openId) setViewing(null);
    if (transferring !== null && transferring.length === 1 && transferring[0]?.id !== openId) {
      setTransferring(null);
      setHistory(null);
    }
    if (disposing !== null && disposing.id !== openId) {
      setDisposing(null);
      setDispPreview(null);
      setDisposeQueue([]);
      setDisposeTotal(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);
  // C shows every part at once, so the chosen asset's movements and transfers load with it.
  useEffect(() => {
    if (!splitLayout || openId === null) return;
    const a = assets.find((x) => x.id === openId);
    if (a === undefined) return;
    if (viewing?.id !== a.id) void openTxns(a);
    if (a.status !== 'disposed' && a.status !== 'archived' && !(transferring?.length === 1 && transferring[0]?.id === a.id)) void openTransfer([a]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitLayout, openId, assets]);
  const choosePart = (a: Asset, p: AssetRowPart) => {
    if (p === 'mov') void openTxns(a);
    else if (p === 'trf') void openTransfer([a]);
    else if (p === 'disp') openDispose(a);
    else {
      if (disposing !== null) closeDispose();
      setPart(p);
    }
  };

  const dispProceedsRappen = Math.round(Number(dispDraft.proceedsMajor.trim() || '0') * 100);
  // D192: a document linked under `clear_via_document` brings its own proceeds (an invoice's sale line);
  // the engine derives them, so the call names none and the amount fields step aside.
  const dispDerived = proceedsBooking === 'clear_via_document' && dispDraft.proceedsDoc !== '';
  // A preview is requestable once the engine has what it needs: a valid date, a gain/loss account, a
  // non-negative integer proceeds, and (only when proceeds are received) a proceeds account.
  const dispPreviewable =
    disposing !== null &&
    dispDraft.disposalDate !== '' &&
    dispDraft.gainLossAccountId !== '' &&
    (dispDerived ||
      (Number.isFinite(dispProceedsRappen) &&
        dispProceedsRappen >= 0 &&
        (dispProceedsRappen === 0 || dispDraft.proceedsAccountId !== '')));

  // Live journal preview: recompute whenever the inputs change, so the exact entry the disposal will
  // post (and the gain/loss) is visible BEFORE the irreversible click. The preview is a pure read.
  useEffect(() => {
    if (!dispPreviewable || disposing === null || workspaceId === null) {
      setDispPreview(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await client.call('asset_disposal_preview', {
        workspaceId,
        assetId: disposing.id,
        disposalDate: dispDraft.disposalDate,
        ...(dispDerived
          ? {}
          : { proceedsRappen: dispProceedsRappen, proceedsAccountId: dispProceedsRappen > 0 ? dispDraft.proceedsAccountId : undefined }),
        gainLossAccountId: dispDraft.gainLossAccountId,
        ...proceedsFields(dispDraft.proceedsDoc),
        ...tradeInFields(dispDraft.tradeIn, dispDerived, dispProceedsRappen),
      });
      if (cancelled) return;
      setDispPreview(isErr(res.body) ? null : parseDisposalPreview(res.body));
      const refusal = isErr(res.body) ? disposalRefusal(res.body) : null;
      setDispPreviewError(refusal === null ? null : { field: refusal.field, key: refusal.key });
      // D192: a refusal that names the invoice's date fills it in while the person has not chosen one.
      if (refusal?.suggestedDate != null && !dispDateTouched) {
        setDispDraft((dr) => ({ ...dr, disposalDate: refusal.suggestedDate as string }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    client,
    workspaceId,
    disposing,
    dispPreviewable,
    dispProceedsRappen,
    dispDerived,
    dispDateTouched,
    dispDraft.disposalDate,
    dispDraft.proceedsAccountId,
    dispDraft.gainLossAccountId,
    dispDraft.proceedsDoc,
    dispDraft.tradeIn,
  ]);

  const submitDispose = useCallback(async () => {
    if (disposing === null) return;
    const proceeds = Math.round(Number(dispDraft.proceedsMajor.trim() || '0') * 100);
    const ok = await write('asset_dispose', {
      assetId: disposing.id,
      disposalDate: dispDraft.disposalDate,
      // D192: under clear_via_document an invoice brings its own proceeds; the call names none.
      ...(dispDerived ? {} : { proceedsRappen: proceeds, proceedsAccountId: proceeds > 0 ? dispDraft.proceedsAccountId : undefined }),
      gainLossAccountId: dispDraft.gainLossAccountId,
      reason: dispDraft.reason.trim() === '' ? undefined : dispDraft.reason.trim(),
      counterpartyName: dispDraft.counterparty.trim() === '' ? undefined : dispDraft.counterparty.trim(),
      ...(dispDerived || proceeds > 0 ? proceedsFields(dispDraft.proceedsDoc) : {}),
      ...tradeInFields(dispDraft.tradeIn, dispDerived, proceeds),
      idempotencyKey: newKey(),
    });
    if (!ok) return;
    if (disposeQueue.length > 0) nextDispose();
    else closeDispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [write, disposing, dispDraft, dispDerived, disposeQueue]);

  const disposeValid =
    disposing !== null &&
    dispDraft.disposalDate !== '' &&
    dispDraft.gainLossAccountId !== '' &&
    (dispDerived
      ? dispPreview !== null && dispPreviewError === null
      : dispProceedsRappen >= 0 && (dispProceedsRappen === 0 || dispDraft.proceedsAccountId !== ''));

  const assetGlAccount = useMemo(() => {
    if (acquiring === null) return null;
    return accounts.find((a) => a.id === acquiring.glAssetAccountId) ?? null;
  }, [accounts, acquiring]);
  const acqCreditAccount = useMemo(
    () => creditAccounts.find((a) => a.id === acqDraft.creditAccountId) ?? null,
    [creditAccounts, acqDraft.creditAccountId],
  );
  const acqAmountRappen = Math.round(Number(acqDraft.amountMajor.trim() || '0') * 100);
  // D241 an-acq-vat: the Vorsteuer follows the code's rate on the cost until the person types it (D152 rule 1).
  const withTax = (d: AcqDraft): AcqDraft => {
    if (d.inputTaxTouched || d.taxCode === '') return d;
    const cost = Math.round(Number(d.amountMajor.trim() || '0') * 100);
    const tax = inputTaxOf(cost, taxCodes.find((c) => c.code === d.taxCode), d.date);
    return { ...d, inputTaxMajor: tax > 0 ? (tax / 100).toFixed(2) : '' };
  };
  const acqTax = acqIsPrimary ? inputTaxFields(acqDraft) : {};
  const acqTaxRappen = acqTax.inputTaxRappen ?? 0;
  const acqVatAccount = accounts.find((a) => a.id === acqDraft.vatAccountId) ?? null;
  // The refusals that belong to the MWST field, each in its own words.
  const acqTaxRefusal =
    writeError?.error === 'input_tax_not_claimable'
      ? 'assets.acquisition.refusal.input_tax_not_claimable'
      : writeError?.error === 'invalid_input' && ['taxCode', 'inputTaxRappen', 'vatAccountId'].includes(String((writeError as { field?: unknown }).field))
        ? `assets.acquisition.refusal.${String((writeError as { field?: unknown }).field)}`
        : null;

  const acqRefusal = acquireRefusalKey(writeError);
  const acqBelowShown = acqIsPrimary && acqThreshold !== null && acqAmountRappen < acqThreshold;

  const noCategories = categories.length === 0;

  // Every figure renders VERBATIM from the read models: acquisition cost and net book value from
  // asset_list/asset_search; the UI computes no depreciation or NBV.
  const ccById = useMemo(() => new Map(costCenters.map((c) => [c.id, c])), [costCenters]);
  // What a stored record of the form is called once its list no longer offers it.
  const storedName = (id: string): StoredName | undefined => {
    const cc = ccById.get(id);
    if (cc !== undefined) return { label: `${cc.code} ${cc.name}`, archived: cc.archived };
    const bill = bills.find((b) => b.value === id);
    return bill === undefined ? contactNames.get(id) : { label: bill.label, archived: false };
  };
  const personLabel = useCallback((id: string | null): string => (id === null ? '' : people.find((p) => p.value === id)?.label ?? id), [people]);
  // Only what is in use, or a filter at work: one plain list. Else drafts and what is gone fold below it. The folds are of the
  // rows shown, so this says only whether the page folds; which state the name cell names follows it.
  const filtering =
    search.trim() !== '' || categoryFilter !== '' || statusFilter !== '' || locationFilter !== '' || yearFilter !== '' || responsibleFilter !== '';
  // Set once the list has filtered its rows; the cells read it when they are drawn, which is after that.
  let grouped = false;
  // In use is the usual case, and in the folded list each fold names its state.
  const usualState = (a: Asset): boolean => a.status === 'active' || (grouped && a.status !== 'fully_depreciated');
  const optional: Record<string, TableColumn<Asset>> = {
    category: { key: 'category', header: t('assets.register.col.category'), kind: 'category', value: (a) => {
      // The name is what the list says; the code still finds it.
      const c = catById.get(a.categoryId);
      return c === undefined ? null : [c.name, c.code];
    }, render: (a) => {
      const c = catById.get(a.categoryId);
      return c === undefined ? '-' : <span className="fa-place" title={`${c.code} ${c.name}`}>{c.name}</span>;
    } },
    status: {
      key: 'status',
      header: t('assets.register.col.status'),
      kind: 'category',
      value: (a) => t(`assets.status.${a.status}`),
      // On a phone the word stands only where the fold above does not say it. A person who chose the column gets it whole.
      render: (a) => (phone && usualState(a) ? null : <Status kind={assetStatusKind(a.status)} label={t(`assets.status.${a.status}`)} />),
    },
    acquired: { key: 'acquired', header: t('assets.register.col.acquired'), kind: 'date', value: (a) => a.acquisitionDate, render: (a) => cal.date(a.acquisitionDate) },
    cost: { key: 'cost', header: t('assets.register.col.cost'), kind: 'amount', value: (a) => ({ minor: a.acquisitionCostRappen, currency: 'CHF' }), render: (a) => figure(a.acquisitionCostRappen) },
    nbv: { key: 'nbv', header: t('assets.register.col.nbv'), kind: 'amount', value: (a) => ({ minor: a.netBookValueRappen, currency: 'CHF' }), render: (a) => figure(a.netBookValueRappen) },
    location: {
      key: 'location',
      header: t('assets.register.col.location'),
      kind: 'category',
      value: (a) => (a.locationId === null ? null : locations.find((l) => l.id === a.locationId)?.name ?? locLabel(a.locationId)),
      // Class j: the asset's Name is the one fill column; a place stops at its own short cut (12ch, its full words on
      // hover), so a long place never takes the Name's width at 1512.
      render: (a) =>
        a.locationId === null ? (
          ''
        ) : (
          <span className="fa-place" title={locLabel(a.locationId)}>
            {locations.find((l) => l.id === a.locationId)?.name ?? locLabel(a.locationId)}
          </span>
        ),
    },
    responsible: { key: 'responsible', header: t('assets.register.col.responsible'), kind: 'category', value: (a) => personLabel(a.responsibleUserId) || null, render: (a) => personLabel(a.responsibleUserId) },
    costCenter: {
      key: 'costCenter',
      header: t('assets.register.col.costCenter'),
      kind: 'category',
      value: (a) => (a.costCenterId === null ? null : ccById.get(a.costCenterId)?.code ?? a.costCenterId),
      render: (a) => {
        // The pick (26.12.2026): the name, as a person says it; the number stands in the opened row and on hover.
        const name = (id: string | null) => (id === null ? '' : (ccById.get(id)?.name ?? id));
        const full = (id: string | null) => {
          const c = id === null ? undefined : ccById.get(id);
          return c === undefined ? (id ?? '') : `${c.code} ${c.name}`;
        };
        const shares = sharesToday.get(a.id);
        if (shares === undefined || shares.length < 2) {
          const id = shares?.[0]?.costCenterId ?? a.costCenterId;
          return <span className="fa-place fa-place--cc" title={full(id)}>{name(id)}</span>;
        }
        // Several cost centres: the largest with its share, and how many more; all of them on hover.
        const first = [...shares].sort((x, y) => y.bp - x.bp)[0] as Share;
        return (
          <span className="fa-place fa-place--cc" title={shares.map((s) => `${full(s.costCenterId)} ${percentLabel(s.bp)}`).join(' · ')}>
            {t('assets.cc.more', { first: `${name(first.costCenterId)} ${percentLabel(first.bp)}`, count: shares.length - 1 })}
          </span>
        );
      },
    },
    serial: { key: 'serial', header: t('assets.register.col.serial'), value: (a) => a.serialNumber, render: (a) => a.serialNumber ?? '' },
    warranty: { key: 'warranty', header: t('assets.register.col.warranty'), kind: 'date', value: (a) => a.warrantyUntil, render: (a) => (a.warrantyUntil === null ? '' : cal.date(a.warrantyUntil)) },
  };
  // Every figure renders VERBATIM from the read models: acquisition cost and net book value from
  // asset_list/asset_search; the UI computes no depreciation or NBV.
  const assetColumns: TableColumn<Asset>[] = [
    {
      key: 'number',
      header: t('assets.register.col.number'),
      name: true,
      value: (a) => a.number,
      render: (a) => <span className="fa-code">{a.number}</span>,
    },
    {
      key: 'name',
      header: t('assets.register.col.name'),
      name: true,
      fill: '10rem',
      value: (a) => a.name,
      render: (a) => (
        <>
          <span className="fa-lead" title={a.name}>
            {a.name}
          </span>
          {/* A state no fold says (written off in full, or any while a filter takes the folds away) stands beside the name. */}
          {!phone && !shownColumns.includes('status') && !usualState(a) && <span className={grouped ? 'fa-state fa-state--icon' : 'fa-state'} title={t(`assets.status.${a.status}`)}> <Status kind={grouped ? 'success' : assetStatusKind(a.status)} label={t(`assets.status.${a.status}`)} /></span>}
        </>
      ),
    },
    // Round 3 (new 7): a phone row is the pick's two lines: the name and its Buchwert, then number, category, status.
    ...((phone ? PHONE_LIST_COLUMNS : ASSET_LIST_COLUMNS) as readonly string[]).map((c) => optional[c]).filter((c): c is TableColumn<Asset> => c !== undefined),
  ];

  // K-21: the row itself opens the asset (the edit drawer, or the read-only transactions for a
  // viewer), and every other verb sits behind ONE quiet overflow, destructive last. The row used to
  // carry up to six ghost buttons and measured 108.5px.
  const assetActions = (a: Asset): OverflowMenuItem[] => {
    const items: OverflowMenuItem[] = [];
    if (a.status === 'draft') {
      items.push({ key: 'acquire', label: t('assets.acquisition.record'), onSelect: () => openAcquire(a), disabled: !canPost });
      items.push({ key: 'opening', label: t('assets.ledger.openingBalance'), onSelect: () => openOpening(a), disabled: !canPost });
    }
    if (a.status === 'active' || a.status === 'fully_depreciated') {
      items.push({
        key: 'capitalise',
        label: t('assets.acquisition.addCapitalisation'),
        onSelect: () => openAcquire(a),
        disabled: !canPost || a.status === 'fully_depreciated',
      });
    }
    items.push({ key: 'transactions', label: t('assets.acquisition.transactions'), onSelect: () => void openTxns(a) });
    if (canWrite) items.push({ key: 'edit', label: t('assets.register.edit'), onSelect: () => openEdit(a) });
    if (a.status !== 'disposed' && a.status !== 'archived') {
      items.push({ key: 'transfer', label: t('assets.transfer.action'), onSelect: () => void openTransfer([a]), disabled: !canWrite });
    }
    if (a.status === 'active' || a.status === 'fully_depreciated') {
      items.push({ key: 'dispose', label: t('assets.disposal.action'), onSelect: () => openDispose(a), disabled: !canPost });
    }
    if (a.status === 'draft' || a.status === 'fully_depreciated') {
      items.push({
        key: 'archive',
        label: t('assets.register.archive'),
        onSelect: () => {
          setWriteError(null);
          setArchiving(a);
        },
        disabled: !canWrite,
        danger: true,
      });
    }
    return items;
  };

  const transferHistoryColumns: DataTableColumn<AssetTransferRow>[] = [
    { key: 'date', header: t('assets.transfer.col.date'), render: (h) => cal.date(h.date) },
    { key: 'from', header: t('assets.transfer.col.from'), render: (h) => locLabel(h.fromLocationId) },
    { key: 'to', header: t('assets.transfer.col.to'), render: (h) => locLabel(h.toLocationId) },
    { key: 'reason', header: t('assets.transfer.col.reason'), fill: true, render: (h) => <span title={h.description ?? ''}>{h.description ?? '-'}</span> },
  ];

  const formLayout = useAssetFormLayout(workspaceId);

  // D311: the register is the shared list. `assets.columns` stays the store of its optional columns (the gear acts on it);
  // a phone shows its own three, which nobody chooses there.
  const list = useTableList<Asset>({
    id: phone ? 'assets.register.phone' : 'assets.register',
    headId: `assets.register.${workspaceId ?? ''}`,
    columns: assetColumns,
    rows: assets,
    rowKey: assetKey,
    loads: 'all',
    keep,
    // Over the planned purchases the gear speaks of those only.
    configurable: !phone && !(planAsked && runAsked === null),
    ...(phone ? {} : { choice: { pref: 'assets.columns', of: ASSET_LIST_COLUMNS } }),
  });
  // Where the chosen columns run past the card, the least telling ones wait (never one that filters or sorts).
  const { ref: listRef, noRoom } = useColumnRoom(list.columns.map((c) => c.key).filter((k) => ASSET_LIST_COLUMNS.includes(k)), ccShares ? KEEP_COST_CENTER : []);
  const waits = noRoom.filter((k) => (list.view.state.filters[k] ?? '') === '' && list.view.state.sort?.key !== k);
  const pick = useTablePick(list, {
    label: (a: Asset) => t('assets.bulk.select', { number: a.number }),
    allLabel: t('assets.bulk.selectAll'),
    ticked: [...selected],
    onTicked: (keys) => setSelected(new Set(keys)),
  });
  const groups = assetGroups(list.rows);
  grouped = !filtering && list.view.activeCount === 0 && groups.some((g) => g.key !== 'use');

  // D241 (an-list-bulk): archive the ticked assets one after the other, each its own `asset_archive`; the outcome names
  // every asset with done or the refusal its own call answered.
  const confirmBulkArchive = async () => {
    if (workspaceId === null) return;
    const outcome: { id: string; number: string; ok: boolean; error: Err | null }[] = [];
    for (const a of pick.rows) {
      const res = await client.call('asset_archive', { workspaceId, assetId: a.id, idempotencyKey: newKey() });
      outcome.push({ id: a.id, number: a.number, ok: !isErr(res.body), error: isErr(res.body) ? res.body : null });
    }
    setBulkOutcome(outcome);
    setBulkArchiving(false);
    setSelected(new Set());
    await load();
  };

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.register.noWorkspace')} />;
  if (landing === 'runs') return <Navigate to="/depreciation-runs" replace />;
  if (failed !== null && isRightRefusal(failed)) return <AssetsRefused title={t('assets.page.title')} aside={<AnlagenSwitch view="register" />} actions={<AnlagenMenu />} error={failed} />;


  // The way back right after booking: the run is reversed (a booked run is never changed). A company that asks for a
  // reason gets the run's own page, where the reason is a field.
  const undoRun = async ({ runId, period, input }: BookedRun) => {
    setUndoing(true);
    setUndoError(null);
    const res = await client.call('asset_depreciation_run_reverse', { workspaceId, runId, idempotencyKey: `undo-${runId}` });
    if (!isErr(res.body) && Object.keys(savedArgs(input)).length > 0) {
      // Booking cleared what was typed; the run comes back with it.
      await client.call('asset_depreciation_run_input_save', { workspaceId, period, ...savedArgs(input), idempotencyKey: `undo-input-${runId}` });
    }
    setUndoing(false);
    if (isErr(res.body)) {
      setUndoError(res.body);
      return;
    }
    setBooked(null);
    await load();
  };

  // The search and the filters fold behind one icon; while one is on they stay in sight, so a short list says why.
  const filterRow = filtersOpen || filtering;
  // The engine sums the assets in use, so the row stands only under the whole list.
  // Where the company divides assets, «Kostenstelle» stands beside the category, before the amounts (26.12.2026), unless the
  // person has put the columns in an order of their own.
  const drawnColumns = list.columns.filter((c) => !waits.includes(c.key));
  const shownKeys = list.layout.shown.filter((k) => ASSET_LIST_COLUMNS.includes(k));
  const inPrefOrder = shownKeys.join(' ') === shownColumns.filter((k) => shownKeys.includes(k)).join(' ');
  const costCenter = drawnColumns.find((c) => c.key === 'costCenter');
  const beside = ccShares && inPrefOrder && costCenter !== undefined && drawnColumns.some((c) => c.key === 'category')
    ? drawnColumns.flatMap((c) => (c.key === 'costCenter' ? [] : c.key === 'category' ? [c, costCenter] : [c]))
    : drawnColumns;
  const shownList: TableList<Asset> = {
    ...list,
    columns: beside,
    groups: grouped ? groups.map((g) => ({ key: g.key, header: `${t(`assets.register.group.${g.key}`)} ${g.rows.length}`, rows: g.rows })) : undefined,
  };
  const footer =
    totals === null || filtering || list.view.activeCount > 0 || !groups.some((g) => g.key === 'use')
      ? undefined
      : [
          { key: 'name', content: t('assets.register.totalInUse') },
          { key: 'cost', content: figure(totals.cost) },
          { key: 'nbv', content: figure(totals.nbv) },
        ].filter((c) => beside.some((col) => col.key === c.key));
  const supplierBills = bills.filter((b) => draft.supplierContactId === '' || b.vendorId === draft.supplierContactId);
  const disposeStep =
    disposing !== null && disposeTotal > 1
      ? t('assets.bulk.step', { n: String(disposeTotal - disposeQueue.length), of: String(disposeTotal) })
      : null;

  // The props an opened asset shares in both layouts (A: below its row; C: beside the list).
  const shared = (a: Asset) => ({
    asset: a,
    workspaceId,
    statusKind: assetStatusKind(a.status),
    categoryLabel: (() => {
      const c = catById.get(a.categoryId);
      return c === undefined ? '' : `${c.code} ${c.name}`;
    })(),
    locationLabel: a.locationId === null ? '' : locLabel(a.locationId),
    responsibleLabel: personLabel(a.responsibleUserId),
    costCenterLabel: (() => {
      const label = (id: string | null) => {
        const c = id === null ? undefined : ccById.get(id);
        return c === undefined ? '' : ccShares ? c.name : `${c.code} ${c.name}`;
      };
      // Several cost centres today: the fact says them all, never the one of the form beside other shares.
      const shares = ccShares ? sharesToday.get(a.id) : undefined;
      if (shares !== undefined && shares.length > 1) return shares.map((s) => `${label(s.costCenterId)} ${percentLabel(s.bp)}`).join(' · ');
      return label(shares?.[0]?.costCenterId ?? a.costCenterId);
    })(),
    supplierLabel: a.supplierContactId === null ? '' : contactNames.get(a.supplierContactId)?.label ?? '',
    canWrite,
    onEdit: () => openEdit(a),
    ...(ccShares
      ? {
          costCentersNode: (
            <AssetCostCentersPart
              workspaceId={workspaceId ?? ''}
              asset={a}
              costCenters={costCenters.map((c) => ({ value: c.id, label: c.name, archived: c.archived }))}
              canWrite={canPost}
              view={ccView === 'timeline' ? 'timeline' : ccView === 'key' ? 'key' : 'in_row'}
              keyHref={KEY_HREF}
              toast={ccToast}
              onStored={() => void loadShares()}
              personLabel={personLabel}
            />
          ),
        }
      : {}),
    // Round 3 (new 6): Mehr carries every verb of the row's own menu but the two the head shows as icons.
    ...(canWrite && a.status !== 'disposed' && a.status !== 'archived' ? { onTransfer: () => void openTransfer([a]) } : {}),
    more: [
      ...assetActions(a).filter((m) => m.key !== 'edit' && m.key !== 'transfer'),
      ...(corrections.methodChange && canPost && correctable(a)
        ? [{ key: 'methodChange', label: t('assets.correction.methodChange'), onSelect: () => setMethodChanging(a) }]
        : []),
      ...(corrections.extra && canPost && correctable(a)
        ? [{ key: 'extra', label: t('assets.correction.extra'), onSelect: () => setExtraDepreciating(a) }]
        : []),
    ],
    ...(a.status === 'draft'
      ? {
          draftActs: (
            <div className="fa-part-acts">
              <button type="button" className="btn btn--secondary" disabled={!canPost} onClick={() => openOpening(a)}>
                {t('assets.ledger.openingBalance')}
              </button>
              <button type="button" className="btn btn--primary" disabled={!canPost} onClick={() => openAcquire(a)}>
                {t('assets.acquisition.record')}
              </button>
            </div>
          ),
        }
      : {}),
    ...(corrections.split && canPost && correctable(a) ? { onSplit: () => setSplitting(a) } : {}),
  });
  const openAsset = openId === null ? undefined : assets.find((a) => a.id === openId);
  // C (`split`): the whole asset beside the list, every part at once; on a phone it is its own view with a back arrow.
  const recordView = (a: Asset) => (
    <AssetRecordView
      {...shared(a)}
      movNode={viewing?.id === a.id ? txnsNode : <Skeleton rows={2} />}
      trfNode={transferring?.length === 1 && transferring[0]?.id === a.id ? transferNode : <Skeleton rows={2} />}
      dispNode={disposing?.id === a.id ? disposeNode : null}
      {...(canPost ? { onPrepareDispose: () => openDispose(a) } : {})}
      {...(phone ? { onBack: () => setOpenId(null) } : {})}
    />
  );
  const splitList = (
    <ul className="fa-split-list" aria-label={t('assets.register.title')}>
      {list.rows.map((a) => (
        <li key={a.id}>
          <button type="button" className="fa-split-item" aria-pressed={a.id === openId} onClick={() => setOpenId(a.id === openId ? null : a.id)}>
            <span className="fa-split-name">
              <span className="fa-code">{a.number}</span> {a.name}
            </span>
            <span className="fa-num t-money">{a.status === 'draft' || a.status === 'disposed' ? '' : money(a.netBookValueRappen)}</span>
            <span className="fa-split-sub">
              {[catById.get(a.categoryId)?.code ?? '', a.locationId === null ? '' : locLabel(a.locationId), t(`assets.status.${a.status}`)]
                .filter((x) => x !== '')
                .join(' \u00b7 ')}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );

  // Pick A: the asset's movements (H07 ledger, verbatim) are its step Bewegungen; Stornieren stays under each
  // movement's Mehr.
  const txnsNode = (
    <section className="fa-part-stack" aria-label={t('assets.acquisition.transactions')}>
      {txns === null ? (
        <Skeleton rows={3} />
      ) : txns.length === 0 ? (
        <p className="fa-mute">{t('assets.row.mov.empty')}</p>
      ) : (
        <LedgerList events={txns} entryNumbers={entryNumbers} rowActions={ledgerActions} />
      )}
    </section>
  );
  // Pick A: moving one asset is its step Umbuchungen (the history, then the move); moving a selection opens the same
  // fields under the bulk bar. A move posts nothing.
  const cancelTransfer = () => {
    closeTransfer();
    setPart('plan');
  };
  const transferForm =
    transferring === null ? null : (
      <div className="fa-part-stack">
        {transferring.length > 1 && <p className="fa-mute">{t('assets.bulk.count', { n: String(transferring.length) })}</p>}
        <div className="fa-part-fields">
          {writeError && <ErrorBanner error={writeError} />}

          <Field label={t('assets.transfer.toLocation')} id="fa-trf-loc">
            <Select
              id="fa-trf-loc"
              value={transferDraft.toLocationId}
              onChange={(value) => setTransferDraft({ ...transferDraft, toLocationId: value })}
              options={[
                { value: '', label: t('assets.transfer.keepLocation') },
                ...locations.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` })),
              ]}
              ariaLabel={t('assets.transfer.toLocation')}
            />
          </Field>
          <Field label={t('assets.transfer.toResponsible')} id="fa-trf-resp">
            <Select
              id="fa-trf-resp"
              value={transferDraft.toResponsibleUserId}
              onChange={(value) => setTransferDraft({ ...transferDraft, toResponsibleUserId: value })}
              options={[{ value: '', label: t('assets.transfer.keepResponsible') }, ...people]}
              ariaLabel={t('assets.transfer.toResponsible')}
            />
          </Field>
          <Field label={t('assets.transfer.effectiveDate')} id="fa-trf-date">
            <DateField draft id="fa-trf-date" value={transferDraft.effectiveDate || null} onChange={(v) => setTransferDraft({ ...transferDraft, effectiveDate: (v ?? '') })} />
          </Field>
          <Field label={t('assets.transfer.reason')} id="fa-trf-reason">
            <input className="field"
              id="fa-trf-reason"
              value={transferDraft.reason}
              onChange={(e) => setTransferDraft({ ...transferDraft, reason: e.target.value })}
            />
          </Field>
        </div>
        <div className="fa-part-acts">
          <button type="button" className="btn btn--ghost" onClick={cancelTransfer}>
            {t('assets.register.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => void submitTransfer()}
            disabled={!canWrite || !transferValid}
          >
            {t('assets.transfer.confirm')}
          </button>
        </div>
      </div>
    );
  const transferNode =
    transferring === null || transferring.length !== 1 ? null : (
      <section className="fa-part-stack" aria-label={t('assets.transfer.title')}>
        {history === null ? (
          <Skeleton rows={2} />
        ) : history.length === 0 ? (
          <p className="fa-mute">{t('assets.row.trf.empty')}</p>
        ) : (
          <DataTable columns={transferHistoryColumns} rows={history} rowKey={(h) => h.id} caption={t('assets.transfer.history')} />
        )}
        {transferForm}
      </section>
    );
  // Pick A: the disposal, in its own row as the asset's step Abgang: the fields, the engine's live preview, then
  // Abgang buchen (brass: it posts). A selection walks the rows one by one and names the step.
  const cancelDispose = () => {
    closeDispose();
    setPart('plan');
  };
  const disposeNode =
    disposing === null ? null : (
      <section className="fa-part-stack" aria-label={t('assets.disposal.title')}>
        {disposeStep !== null && <p className="fa-mute">{disposeStep}</p>}
        {writeError && <ErrorBanner error={writeError} />}

        <Field
          label={t('assets.disposal.date')}
          id="fa-disp-date"
          error={dispPreviewError?.field === 'date' ? t(dispPreviewError.key) : undefined}
        >
          <DateField draft id="fa-disp-date" value={dispDraft.disposalDate || null} onChange={(v) => {
              setDispDateTouched(true);
              setDispDraft({ ...dispDraft, disposalDate: (v ?? '') });
            }} />
        </Field>
        <Field
          label={t('assets.disposal.proceedsDoc')}
          id="fa-disp-proceeds-doc"
          info={
            dispDraft.proceedsDoc === ''
              ? t('assets.disposal.proceedsDocNone')
              : dispDerived
                ? t('assets.disposal.proceedsDocClears')
                : t('assets.disposal.proceedsDocLinked')
          }
          error={dispPreviewError?.field === 'doc' ? t(dispPreviewError.key) : undefined}
        >
          <Select
            id="fa-disp-proceeds-doc"
            value={dispDraft.proceedsDoc}
            onChange={(value) => setDispDraft({ ...dispDraft, proceedsDoc: value })}
            options={[{ value: '', label: t('assets.disposal.proceedsDocNoneOption') }, ...proceedsChoices.map((o) => ({ value: o.key, label: o.label }))]}
            ariaLabel={t('assets.disposal.proceedsDoc')}
          />
        </Field>
        <span className="field-label-row">
          <label className="fa-check">
            <input
              type="checkbox"
              checked={dispDraft.tradeIn}
              onChange={(e) => setDispDraft({ ...dispDraft, tradeIn: e.target.checked })}
            />
            <span>{t('assets.disposal.tradeIn')}</span>
          </label>
          <PageExplain of="tradeIn" />
        </span>
        {!dispDerived && (
        <Field label={dispDraft.tradeIn ? t('assets.disposal.marketValue') : t('assets.disposal.proceeds')} id="fa-disp-proceeds">
          <input className="field"
            id="fa-disp-proceeds"
            type="number"
            min={0}
            step="0.01"
            value={dispDraft.proceedsMajor}
            onChange={(e) => setDispDraft({ ...dispDraft, proceedsMajor: e.target.value })}
          />
        </Field>
        )}
        {!dispDerived && dispProceedsRappen > 0 && (
          <Field label={dispDraft.tradeIn ? t('assets.disposal.tradeInAccount') : t('assets.disposal.proceedsAccount')} id="fa-disp-proceeds-acc">
            <Select
              id="fa-disp-proceeds-acc"
              value={dispDraft.proceedsAccountId}
              onChange={(value) => setDispDraft({ ...dispDraft, proceedsAccountId: value })}
              options={[
                { value: '', label: t('assets.disposal.chooseAccount') },
                ...proceedsAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ]}
              ariaLabel={dispDraft.tradeIn ? t('assets.disposal.tradeInAccount') : t('assets.disposal.proceedsAccount')}
            />
          </Field>
        )}
        <Field label={t('assets.disposal.gainLossAccount')} id="fa-disp-gl-acc">
          <Select
            id="fa-disp-gl-acc"
            value={dispDraft.gainLossAccountId}
            onChange={(value) => setDispDraft({ ...dispDraft, gainLossAccountId: value })}
            options={[
              { value: '', label: t('assets.disposal.chooseAccount') },
              ...gainLossAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
            ]}
            ariaLabel={t('assets.disposal.gainLossAccount')}
          />
        </Field>
        <Field label={t('assets.disposal.reason')} id="fa-disp-reason">
          <input className="field"
            id="fa-disp-reason"
            value={dispDraft.reason}
            onChange={(e) => setDispDraft({ ...dispDraft, reason: e.target.value })}
          />
        </Field>
        <Field label={t('assets.disposal.counterparty')} id="fa-disp-counterparty">
          <input className="field"
            id="fa-disp-counterparty"
            value={dispDraft.counterparty}
            onChange={(e) => setDispDraft({ ...dispDraft, counterparty: e.target.value })}
          />
        </Field>

        {dispPreview !== null && (
          <div className="fa-preview" aria-label={t('assets.disposal.preview')}>
            <span className="fa-preview-title">{t('assets.disposal.preview')}</span>
            <div className="fa-preview-line">
              <span>{t('assets.disposal.cost')}</span>
              <span />
              <span className="fa-num t-money">{money(dispPreview.acquisitionCostRappen)}</span>
            </div>
            <div className="fa-preview-line">
              <span>{t('assets.disposal.accumulated')}</span>
              <span />
              <span className="fa-num t-money">{money(dispPreview.accumulatedDeprRappen)}</span>
            </div>
            <div className="fa-preview-line">
              <span>{t('assets.disposal.nbv')}</span>
              <span />
              <span className="fa-num t-money">{money(dispPreview.netBookValueRappen)}</span>
            </div>
            {dispPreview.proceedsFromDocument && (
              <div className="fa-preview-line" data-testid="fa-disp-derived">
                <span>{t('assets.disposal.proceedsFromInvoice')}</span>
                <span>{dispPreview.proceedsAccountLabel}</span>
                <span className="fa-num t-money">{money(dispPreview.proceedsRappen)}</span>
              </div>
            )}
            <div className="fa-preview-line">
              <span>{dispPreview.gainLossRappen >= 0 ? t('assets.disposal.gain') : t('assets.disposal.loss')}</span>
              <span />
              <span className={`fa-num t-money ${dispPreview.gainLossRappen >= 0 ? 'fa-gain' : 'fa-loss'}`}>
                {money(Math.abs(dispPreview.gainLossRappen))}
              </span>
            </div>
            {dispPreview.warnings.map((w, i) => (
              <p className="fa-hint" role="status" key={`${w.code}-${i}`} data-warning={w.code}>
                {t(disposalWarningKey(w.code), {
                  amount: money(w.proceedsRappen ?? 0),
                  value: money(w.valueRappen ?? 0),
                  rate: w.saldoRateBp === null ? '' : String(w.saldoRateBp / 100),
                })}
              </p>
            ))}
            <span className="fa-preview-title">{t('assets.disposal.journalPreview')}</span>
            {dispPreview.lines.map((l, i) => (
              <div className="fa-preview-line" key={`${l.accountNumber}-${i}`}>
                <span>{l.debitRappen > 0 ? t('assets.acquisition.debit') : t('assets.acquisition.credit')}</span>
                <span>
                  {l.accountNumber} {l.accountName}
                </span>
                <span className="fa-num t-money">{money(l.debitRappen > 0 ? l.debitRappen : l.creditRappen)}</span>
              </div>
            ))}
            {dispPreview.abgrenzung !== null && (
              <>
                <span className="fa-preview-title" data-testid="fa-disp-abgrenzung">
                  {t('assets.disposal.abgrenzung', { date: formatDate(dispPreview.abgrenzung.periodEnd), reversal: formatDate(dispPreview.abgrenzung.reversalDate) })}
                </span>
                {dispPreview.abgrenzung.lines.map((l, i) => (
                  <div className="fa-preview-line" key={`abg-${l.accountNumber}-${i}`}>
                    <span>{l.debitRappen > 0 ? t('assets.acquisition.debit') : t('assets.acquisition.credit')}</span>
                    <span>
                      {l.accountNumber} {l.accountName}
                    </span>
                    <span className="fa-num t-money">{money(l.debitRappen > 0 ? l.debitRappen : l.creditRappen)}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
        {/* C4: the shared consequence sentence for the disposal post. It renders nothing today, the
            verb carries no dial capability in command-source (NEEDS-ENGINE-DATA). The journal preview
            above is the operator's review; dialing the verb lights this sentence up too. */}
        <ConsequenceLine verb={DISPOSE_VERB} />
        <div className="fa-part-acts">
          <button type="button" className="btn btn--ghost" onClick={cancelDispose}>
            {t('assets.register.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--accent"
            data-money-commit="asset_dispose"
            onClick={() => void submitDispose()}
            disabled={!canPost || !disposeValid}
          >
            {t('assets.disposal.post')}
          </button>
        </div>
      </section>
    );

  // The run takes the page; the Verteilschlüssel keeps what works on it (the month and «Abschreiben»), and leaves
  // out what acts on the list alone (search, download, a new asset).
  const running = runAsked !== null || keyAsked || planAsked;
  const onRun = runAsked !== null;
  const onPlan = planAsked && !onRun;
  const header = (
    <SurfaceHeader
      title={t('assets.page.title')}
      help={<SurfaceHelp surface="FixedAssets" />}
      titleAside={
        <span className="fa-page-aside">
          <AnlagenSwitch view={onRun ? 'register' : keyAsked ? 'key' : onPlan ? 'plans' : 'register'} />
          {!onRun && !onPlan && through.month !== null && (
            <span className="fa-through">
              {t('assets.page.through', { month: periodLabel(through.month) })}
              {through.behind.length > 0 && (
                <WaitMark
                  words={t('assets.page.behind', {
                    assets: through.behind.map((id) => assets.find((a) => a.id === id)?.number ?? '').filter((n) => n !== '').join(', '),
                    month: periodLabel(through.month),
                  })}
                />
              )}
            </span>
          )}
        </span>
      }
      actions={
        <>
          {!running && <IconButton icon="search" context={t('assets.page.search')} aria-expanded={filterRow} onClick={() => setFiltersOpen((o) => !o)} />}
          {/* The list beside an open asset has no heads: this opens them, so a filter it follows can be seen and cleared. */}
          {splitLayout && !running && <HeaderFilterButton view={list.view} />}
          {!running && <ExportMenu report="register" params={{}} />}
          <AnlagenMenu
            extra={
              // D241 an-acq-auto-draft: the bill lines on asset accounts become drafts, while assets.draft_from_bill is on.
              corrections.draftFromBill ? [{ key: 'bill-drafts', label: t('assets.billDrafts.open'), onSelect: () => setBillDraftsOpen(true) }] : []
            }
          />
          <PageViewMenu
            keys={[
              ...(planned ? ['assets.plan_view', ...(planView === 'register' ? [] : ['assets.open_on'])] : []),
              ...(onPlan ? [] : ['assets.page_layout', ...(ccShares ? ['assets.cost_center_view'] : [])]),
            ]}
            resetAlso={planned ? ['assets.plan_ended'] : []}
            allHref="/my-settings?area=assets"
            name={t('assets.register.view')}
            extra={(close) => (
              <>
                <Link className="btn btn--ghost btn--sm page-view__all" to={SETUP_ROUTES.categories} onClick={close}>
                  {t('assets.page.setup')}
                </Link>
                <Link className="btn btn--ghost btn--sm page-view__all" to={ASSET_SETTINGS_HREF} onClick={close}>
                  {t('assets.settings.context')}
                </Link>
              </>
            )}
            lead={planned && (onPlan || planView === 'register') ? <PlanEndedChoice /> : undefined}
          />
          {/* D241 an-ch-private-use: the private share of the business vehicles, while its setting is on. */}
          {privateUse.on && !onPlan && (
            <button type="button" className="btn btn--secondary" onClick={() => setPrivateOpen(true)}>
              {t('assets.privateShare.open')}
            </button>
          )}
          {!onRun && !onPlan && (
            <button type="button" className="btn btn--secondary" onClick={() => setRun('neu')} disabled={!canPost || !assets.some(correctable)} title={canPost ? undefined : t('assets.run.noRight')}>
              {!canPost && <LockGlyph size={16} />}
              {t('assets.run.open')}
            </button>
          )}
          {/* STOP 3 (a): creating an asset posts nothing, so it is the neutral button with the plus, never brass. */}
          {!running && (phone ? (
            <IconButton icon="add" name={t('assets.register.new')} context={t('assets.page.title')} onClick={openCreate} disabled={!canWrite || noCategories} />
          ) : (
            <button type="button" className="btn btn--secondary fa-new" onClick={openCreate} disabled={!canWrite || noCategories}>
              <AddGlyph size={16} aria-hidden="true" />
              {t('assets.register.new')}
            </button>
          ))}
        </>
      }
    />
  );

  if (keyAsked && runAsked === null) {
    return (
      <div className="fa">
        {header}
        <AssetCostCenterKey workspaceId={workspaceId} assets={assets} canWrite={canPost} toast={ccToast} />
        {ccToast.toast}
      </div>
    );
  }

  const plans = planned && workspaceId !== null && (onPlan || planView === 'register') && <AssetPlans key={workspaceId} workspaceId={workspaceId} view={planView} assets={assets} canWrite={can(CAP.manageSettings)} toast={ccToast} />;
  if (onPlan) {
    return (
      <div className="fa">
        {header}
        {plans}
        {ccToast.toast}
      </div>
    );
  }

  // assets-3 (pick A): the page stays, its list becomes the run.
  if (runAsked !== null) {
    return (
      <div className="fa">
        {header}
        {privateOpen && <PrivateShareDrawer key={workspaceId} workspaceId={workspaceId} canPost={canPost} canCancel={canCancel} onClose={() => setPrivateOpen(false)} />}
        <AssetRun
          workspaceId={workspaceId}
          period={runAsked}
          onPeriod={setRun}
          onClose={() => setRun(null)}
          onBooked={(b) => {
            setBooked(b);
            setUndoError(null);
            setRun(null);
            void load();
          }}
          assets={assets}
          categories={categories}
          costCenters={costCenters.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` }))}
          accounts={accounts}
        />
      </div>
    );
  }

  return (
    <div className="fa">
      {header}

      {privateOpen && <PrivateShareDrawer key={workspaceId} workspaceId={workspaceId} canPost={canPost} canCancel={canCancel} onClose={() => setPrivateOpen(false)} />}
      {booked !== null && (
        <ActionFeedback
          tone="success"
          landed
          message={t('assets.run.booked', { period: periodLabel(booked.period), amount: money(booked.amountRappen) })}
          onDismiss={() => setBooked(null)}
          dismissLabel={t('assets.common.close')}
        >
          <span className="fa-booked-acts">
            {askReason ? (
              <Link className="btn btn--ghost btn--sm" to={`/depreciation-runs?run=${encodeURIComponent(booked.runId)}`}>
                {t('assets.depreciationRun.reverse')}
              </Link>
            ) : (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => void undoRun(booked)} disabled={undoing}>
                {t('assets.run.undoBooking')}
              </button>
            )}
            <Link className="btn btn--ghost btn--sm" to={`/depreciation-runs?run=${encodeURIComponent(booked.runId)}`}>
              {t('assets.run.show')}
            </Link>
          </span>
          {undoError !== null && <ErrorBanner error={undoError} />}
        </ActionFeedback>
      )}

      {plans}

      {filterRow && <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('assets.register.searchPlaceholder')}
        searchPlaceholder={t('assets.register.searchPlaceholder')}
        active={filtering}
        onClear={() => {
          setSearch('');
          setCategoryFilter('');
          setStatusFilter('');
          setLocationFilter('');
          setYearFilter('');
          setResponsibleFilter('');
        }}
        clearLabel={t('assets.register.filter.clear')}
        facets={[
          {
            key: 'category',
            label: t('assets.register.filter.category'),
            options: categories.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` })),
            value: categoryFilter === '' ? null : categoryFilter,
            onChange: (value) => setCategoryFilter(value ?? ''),
          },
          {
            key: 'status',
            label: t('assets.register.filter.status'),
            options: ASSET_STATUSES.map((st) => ({ value: st, label: t(`assets.status.${st}`) })),
            value: statusFilter === '' ? null : statusFilter,
            onChange: (value) => setStatusFilter(value ?? ''),
          },
          // D241 (an-list-filters): where it is, the year it came, who answers for it.
          {
            key: 'location',
            label: t('assets.register.filter.location'),
            options: locations.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` })),
            value: locationFilter === '' ? null : locationFilter,
            onChange: (value) => setLocationFilter(value ?? ''),
          },
          {
            key: 'year',
            label: t('assets.register.filter.year'),
            options: acquisitionYears(assets).map((y) => ({ value: y, label: y })),
            value: yearFilter === '' ? null : yearFilter,
            onChange: (value) => setYearFilter(value ?? ''),
          },
          {
            key: 'responsible',
            label: t('assets.register.filter.responsible'),
            options: people,
            value: responsibleFilter === '' ? null : responsibleFilter,
            onChange: (value) => setResponsibleFilter(value ?? ''),
          },
        ]}
      />}

      {/* D241 (an-loc-bulk-studio, an-list-bulk): what the selection can do. Moving several needs no setting;
          archive and dispose show under assets.bulk_actions, each still its own call. */}
      {canWrite && pick.rows.length > 0 && (
        <div className="fa-bulk" role="toolbar" aria-label={t('assets.bulk.label')}>
          <span className="fa-num">{t('assets.bulk.count', { n: String(pick.rows.length) })}</span>
          <button type="button" className="btn btn--secondary" onClick={() => void openTransfer([...pick.rows])}>
            {t('assets.transfer.action')}
          </button>
          {bulkActions && (
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setBulkArchiving(true)}>
                {t('assets.register.archive')}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!canPost}
                onClick={() => startDisposeQueue(pick.rows.filter((a) => a.status === 'active' || a.status === 'fully_depreciated'))}
              >
                {t('assets.disposal.action')}
              </button>
            </>
          )}
          <IconButton icon="close" small name={t('assets.bulk.clear')} context={t('assets.bulk.label')} onClick={pick.clear} />
        </div>
      )}
      {transferring !== null && transferring.length > 1 && <section className="fa-bulk-panel" aria-label={t('assets.transfer.title')}>{transferForm}</section>}
      {bulkOutcome !== null && (
        <ul className="fa-bulk-outcome" aria-label={t('assets.bulk.outcome')}>
          {bulkOutcome.map((r) => (
            <li key={r.id}>
              <span className="fa-code">{r.number}</span>{' '}
              {r.ok ? <Status kind="success" label={t('assets.bulk.done')} /> : <ErrorBanner error={r.error ?? undefined} />}
            </li>
          ))}
        </ul>
      )}

      {sameSerial !== null && <Status kind="warn" label={t('assets.register.sameSerial', sameSerial)} />}

      {failed !== null ? (
        <ErrorBanner error={failed} context="read" message={t('assets.register.error.transport')} onRetry={() => void load()} />
      ) : splitLayout && list.rows.length > 0 ? (
        phone ? (
          openAsset !== undefined ? recordView(openAsset) : splitList
        ) : (
          <div className="fa-split">
            <div className="fa-split-side">{splitList}</div>
            <div className="fa-split-main">
              {openAsset !== undefined ? (
                recordView(openAsset)
              ) : (
                <ScheduleReport compact />
              )}
            </div>
          </div>
        )
      ) : (
        <div className="fa-register fa-card" ref={listRef}>
        <DataTable
          list={shownList}
          // The folds are seeded when the table mounts, so it mounts anew once the assets are there.
          key={assets.length === 0 ? 'empty' : 'assets'}
          {...(grouped
            ? {
                collapsibleGroups: true,
                // An asset opened by its address is never hidden in a fold.
                defaultCollapsedGroups: groups.some((g) => g.key === 'use') ? groups.filter((g) => g.key !== 'use' && !g.rows.some((a) => a.id === openId)).map((g) => g.key) : [],
              }
            : {})}
          {...(footer === undefined ? {} : { footer })}
          caption={t('assets.page.title')}
          loading={loading}
          rowClassName={(a) => (a.status === 'archived' ? 'fa-row-archived' : undefined)}
          {...(canWrite ? { pick } : {})}
          expand={{
            render: (a) => (
              <AssetRowDetail
                {...shared(a)}
                part={part}
                onPart={(p) => choosePart(a, p)}
                {...(partCounts !== null && partCounts.id === a.id ? { counts: { mov: partCounts.mov, mnt: partCounts.mnt } } : {})}
                partNode={
                  part === 'mov' && viewing?.id === a.id
                    ? txnsNode
                    : part === 'trf' && transferring?.length === 1 && transferring[0]?.id === a.id
                      ? transferNode
                      : part === 'disp' && disposing?.id === a.id
                        ? disposeNode
                        : null
                }
              />
            ),
            label: (a) => t('assets.register.rowOpen', { number: a.number, name: a.name }),
            openKey: openId,
            onOpenChange: (id) => {
              setPart('plan');
              setOpenId(id);
            },
          }}
          // On a phone the opened asset's «Mehr» holds the same verbs, so the list keeps one line of them less.
          {...(phone ? {} : { rowActions: assetActions, rowActionsLabel: (a: Asset) => t('assets.register.rowActionsFor', { number: a.number }) })}
          emptyState={
            <EmptyState
              title={noCategories ? t('assets.register.empty.noCatTitle') : t('assets.register.empty.title')}
              hint={noCategories ? t('assets.register.empty.noCatHint') : t('assets.register.empty.hint')}
              action={canWrite && !noCategories ? { label: t('assets.register.empty.cta'), onClick: openCreate } : undefined}
            />
          }
        />
        </div>
      )}

      {ccToast.toast}

      <DetailDrawer
        open={drawer !== 'closed'}
        onClose={closeDrawer}
        title={drawer === 'create' ? t('assets.register.form.createTitle') : t('assets.register.form.editTitle')}
        closeLabel={t('assets.common.close')}
        {...(formLayout.gear === null ? {} : { headerExtra: formLayout.gear })}
        {...(creating ? { kept } : {})}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={closeDrawer}>
              {t('assets.register.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => void submit()}
              disabled={!canWrite || terminal || (drawer === 'create' && draft.categoryId === '') || (!financialLocked && (decliningRateMissing(draft) || totalUnitsMissing(draft)))}
            >
              {t('assets.register.save')}
            </button>
          </>
        }
      >
        {editing !== null && (
          <p className="fa-hint">
            {t('assets.register.form.numberLabel')}: <strong>{editing.number}</strong> ·{' '}
            {t(`assets.status.${editing.status}`)}
          </p>
        )}
        {financialLocked && <div className="fa-locked-note">{t('assets.register.form.locked')}</div>}
        {writeError && (
          <ErrorBanner error={writeError} {...(writeError.error === 'method_disabled' ? { message: t('assets.acquisition.refusal.method_disabled') } : {})} />
        )}
        <AssetFormGroups
          draft={draft}
          before={draftBefore}
          workspaceId={workspaceId}
          nameOf={storedName}
          onChange={setDraft}
          mode={drawer === 'create' ? 'create' : 'edit'}
          {...(drawer === 'create' ? { kept } : {})}
          locked={financialLocked}
          order={formLayout.order}
          isHidden={formLayout.isHidden}
          categories={categories.map((c) => ({ value: c.id, label: `${c.code} ${c.name}` }))}
          onCategoryChange={(id) => void onCategoryChange(id)}
          costCenters={costCenters.filter((c) => !c.archived).map((c) => ({ value: c.id, label: `${c.code} ${c.name}` }))}
          locations={locations.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` }))}
          people={people}
          suppliers={suppliers}
          bills={supplierBills}
          privateUse={privateUse.on}
          privateShareDefaultPct={privateUse.defaultPct}
        />
      </DetailDrawer>

      <Modal
        open={archiving !== null}
        role={ALERT_DIALOG}
        onClose={() => setArchiving(null)}
        title={t('assets.register.archive')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setArchiving(null)}>
              {t('assets.register.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => void confirmArchive()}>
              {t('assets.register.archive')}
            </button>
          </>
        }
      >
        {archiving !== null && <p>{t('assets.register.confirmArchive', { number: archiving.number })}</p>}
        {writeError && <ErrorBanner error={writeError} />}
      </Modal>

      <Modal
        open={bulkArchiving}
        role={ALERT_DIALOG}
        onClose={() => setBulkArchiving(false)}
        title={t('assets.register.archive')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setBulkArchiving(false)}>
              {t('assets.register.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => void confirmBulkArchive()}>
              {t('assets.register.archive')}
            </button>
          </>
        }
      >
        <p>{t('assets.bulk.confirmArchive', { n: String(pick.rows.length) })}</p>
      </Modal>

      <DetailDrawer
        open={acquiring !== null}
        onClose={closeAcquire}
        title={acqIsPrimary ? t('assets.acquisition.recordTitle') : t('assets.acquisition.addTitle')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={closeAcquire}>
              {t('assets.register.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--accent"
              data-money-commit="asset_acquire asset_add_capitalisation"
              onClick={() => void submitAcquire()}
              disabled={
                !canPost ||
                acqDraft.date === '' ||
                acqAmountRappen <= 0 ||
                acqDraft.creditAccountId === '' ||
                (acqTax.taxCode !== undefined && acqTaxRappen <= 0) ||
                (acqBelowShown && acqDraft.capitaliseAnyway && acqDraft.capitaliseReason.trim() === '')
              }
            >
              {t('assets.acquisition.post')}
            </button>
          </>
        }
      >
        {acquiring !== null && (
          <p className="fa-hint">
            {t('assets.register.form.numberLabel')}: <strong>{acquiring.number}</strong> · {acquiring.name}
          </p>
        )}
        {writeError && acqTaxRefusal === null && writeError.error !== 'below_capitalisation_threshold' && acqRefusal !== 'assets.acquisition.refusal.capitaliseBelowThresholdReason' && (
          <ErrorBanner error={writeError} {...(acqRefusal === null ? {} : { message: t(acqRefusal) })} />
        )}

          <Field label={t('assets.acquisition.date')} id="fa-acq-date">
            <DateField draft id="fa-acq-date" value={acqDraft.date || null} onChange={(v) => setAcqDraft(withTax({ ...acqDraft, date: (v ?? '') }))} />
          </Field>
          <Field label={acqIsPrimary ? t('assets.acquisition.cost') : t('assets.acquisition.amount')} id="fa-acq-amount">
            <input className="field"
              id="fa-acq-amount"
              type="number"
              min={0}
              step="0.01"
              value={acqDraft.amountMajor}
              onChange={(e) => setAcqDraft(withTax({ ...acqDraft, amountMajor: e.target.value }))}
            />
          </Field>
          {!acqIsPrimary && acqAmountRappen < 0 && (
            <p role="alert" className="fa-hint" data-testid="fa-acq-negative">
              {t('assets.acquisition.refusal.negative_amount')}
            </p>
          )}
          {/* D241 an-ch-capitalise-min: below the threshold the engine refuses and says to book an expense; one case
              may be capitalised anyway, with the reason the engine requires and audits. */}
          {acqBelowShown && (
            <div role="alert" className="fa-hint" data-testid="fa-acq-below">
              <p>{t('assets.acquisition.refusal.below_capitalisation_threshold', { min: money(acqThreshold) })}</p>
              <label className="fa-check">
                <input
                  type="checkbox"
                  checked={acqDraft.capitaliseAnyway}
                  onChange={(e) => setAcqDraft({ ...acqDraft, capitaliseAnyway: e.target.checked })}
                />
                <span>{t('assets.acquisition.capitaliseAnyway')}</span>
              </label>
              {acqDraft.capitaliseAnyway && (
                <Field
                  label={t('assets.acquisition.capitaliseReason')}
                  id="fa-acq-capitalise-reason"
                  size="full"
                  error={acqRefusal === 'assets.acquisition.refusal.capitaliseBelowThresholdReason' ? t(acqRefusal) : undefined}
                >
                  <input
                    className="field"
                    id="fa-acq-capitalise-reason"
                    value={acqDraft.capitaliseReason}
                    maxLength={200}
                    onChange={(e) => setAcqDraft({ ...acqDraft, capitaliseReason: e.target.value })}
                  />
                </Field>
              )}
            </div>
          )}
          {/* D241 an-acq-vat: the input tax of a purchase, only on the primary acquisition and only where the
              workspace has VAT codes (D152 rule 2). */}
          {acqIsPrimary && taxCodes.length > 0 && (
            <div className="form-row">
              <span className="field-label-row">
                <span>{t('assets.acquisition.taxCode')}</span>
                <PageExplain of="assetInputTax" />
              </span>
              <TaxCodeCombobox
                label={t('assets.acquisition.taxCode')}
                codes={taxCodes}
                value={acqDraft.taxCode}
                direction="out"
                humanLabels={{ date: acqDraft.date }}
                onChange={(code) => setAcqDraft(withTax({ ...acqDraft, taxCode: code, inputTaxTouched: code === '' ? false : acqDraft.inputTaxTouched }))}
              />
              {acqTaxRefusal !== null && (
                <p className="field-error" role="alert">
                  {t(acqTaxRefusal)}
                </p>
              )}
            </div>
          )}
          {acqIsPrimary && acqDraft.taxCode !== '' && (
            <>
              <Field label={t('assets.acquisition.inputTax')} id="fa-acq-input-tax" size="amount">
                <input className="field"
                  id="fa-acq-input-tax"
                  type="number"
                  min={0}
                  step="0.01"
                  value={acqDraft.inputTaxMajor}
                  onChange={(e) => setAcqDraft({ ...acqDraft, inputTaxMajor: e.target.value, inputTaxTouched: true })}
                />
              </Field>
              <Field label={t('assets.acquisition.vatAccount')} id="fa-acq-vat-account">
                <Select
                  id="fa-acq-vat-account"
                  value={acqDraft.vatAccountId}
                  onChange={(value) => setAcqDraft({ ...acqDraft, vatAccountId: value })}
                  options={[
                    { value: '', label: t('assets.acquisition.vatAccountDefault') },
                    ...accounts.filter((a) => a.type === 'asset').map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
                  ]}
                  ariaLabel={t('assets.acquisition.vatAccount')}
                />
              </Field>
            </>
          )}
          <Field label={t('assets.acquisition.creditAccount')} id="fa-acq-credit">
            <Select
              id="fa-acq-credit"
              value={acqDraft.creditAccountId}
              onChange={(value) => setAcqDraft({ ...acqDraft, creditAccountId: value })}
              options={[
                { value: '', label: t('assets.acquisition.chooseAccount') },
                ...creditAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
              ]}
              ariaLabel={t('assets.acquisition.creditAccount')}
            />
          </Field>
          {acqIsPrimary && (
            <Field label={t('assets.acquisition.residual')} id="fa-acq-residual">
              <input className="field"
                id="fa-acq-residual"
                type="number"
                min={0}
                step="0.01"
                value={acqDraft.residualMajor}
                onChange={(e) => setAcqDraft({ ...acqDraft, residualMajor: e.target.value })}
              />
            </Field>
          )}
          <Field label={t('assets.acquisition.description')} id="fa-acq-desc">
            <input className="field"
              id="fa-acq-desc"
              value={acqDraft.description}
              onChange={(e) => setAcqDraft({ ...acqDraft, description: e.target.value })}
            />
          </Field>

          <div className="fa-preview" aria-label={t('assets.acquisition.preview')}>
            <span className="fa-preview-title">{t('assets.acquisition.preview')}</span>
            <div className="fa-preview-line">
              <span>{t('assets.acquisition.debit')}</span>
              <span>{assetGlAccount ? `${assetGlAccount.number} ${assetGlAccount.name}` : '-'}</span>
              <span className="fa-num t-money">{money(acqAmountRappen)}</span>
            </div>
            {acqTaxRappen > 0 && (
              <div className="fa-preview-line" data-testid="fa-acq-vat-line">
                <span>{t('assets.acquisition.debit')}</span>
                <span>{acqVatAccount ? `${acqVatAccount.number} ${acqVatAccount.name}` : t('assets.acquisition.vatAccountDefault')}</span>
                <span className="fa-num t-money">{money(acqTaxRappen)}</span>
              </div>
            )}
            <div className="fa-preview-line">
              <span>{t('assets.acquisition.credit')}</span>
              <span>{acqCreditAccount ? `${acqCreditAccount.number} ${acqCreditAccount.name}` : '-'}</span>
              <span className="fa-num t-money">{money(acqAmountRappen + acqTaxRappen)}</span>
            </div>
          </div>
          {/* C4: the shared consequence sentence for the acquisition post. It renders nothing today,
              the verb carries no dial capability in command-source (NEEDS-ENGINE-DATA). */}
          <ConsequenceLine verb={acqIsPrimary ? 'asset_acquire' : 'asset_add_capitalisation'} />
      </DetailDrawer>

      {/* D170: taking an event back is a money-path correction, so it asks WHY first, in an alertdialog. */}
      <Modal
        open={reversingTxn !== null}
        role={ALERT_DIALOG}
        onClose={() => setReversingTxn(null)}
        title={reversingTxn === null ? '' : t('assets.ledger.reverseTitle', { type: t(`assets.acquisition.txnType.${reversingTxn.type}`), date: cal.date(reversingTxn.date) })}
        closeLabel={t('assets.common.close')}
        describedById="fa-reverse-body"
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setReversingTxn(null)}>
              {t('assets.ledger.reverseCancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={!canCancel}
              onClick={() => void confirmReverse()}
            >
              {t('assets.ledger.reverseConfirm')}
            </button>
          </>
        }
      >
        <div id="fa-reverse-body">
          <p>{t('assets.ledger.reverseBody')}</p>
          <ConsequenceLine verb={REVERSE_VERB} />
          {/* D191: the linked proceeds document still stands: name the order (undo the money act first). */}
          {reversingTxn?.type === 'disposal' && proceedsCheck === 'warn' && reversingTxn.proceedsDocumentStands === true && (
            <p role="status" className="fa-hint">{t('assets.ledger.proceedsStandsWarn')}</p>
          )}
          {reversingTxn?.type === 'disposal' &&
            ((proceedsCheck === 'refuse' && reversingTxn.proceedsDocumentStands === true) || writeError?.error === 'proceeds_settled') && (
            <div role="alert" className="fa-hint">
              <p>{t('assets.ledger.proceedsSettled')}</p>
              <label>
                <input type="checkbox" checked={overrideProceeds} onChange={(e) => setOverrideProceeds(e.target.checked)} />{' '}
                {t('assets.ledger.proceedsOverride')}
              </label>
              {overrideProceeds && askReason && (
                <Field label={t('assets.ledger.proceedsOverrideReason')} id="fa-reverse-override-reason">
                  <input className="field" id="fa-reverse-override-reason" value={overrideReason} maxLength={200} onChange={(e) => setOverrideReason(e.target.value)} />
                </Field>
              )}
            </div>
          )}
          {writeError && writeError.error !== 'proceeds_settled' && (() => {
            const held = migrationReverseRefusal(writeError, t);
            if (held !== null) {
              return (
                <>
                  <ErrorBanner error={writeError} message={held} />
                  <Link className="link-inline" to="/migration">
                    {t('assets.ledger.goToMigration')}
                  </Link>
                </>
              );
            }
            const key = reverseRefusalKey(writeError, reversingTxn?.type ?? '');
            return key === null ? <ErrorBanner error={writeError} /> : <ErrorBanner error={writeError} message={t(key)} />;
          })()}
          {askReason && (
            <Field label={t('assets.ledger.reverseReason')} id="fa-reverse-reason">
              <input className="field"
                id="fa-reverse-reason"
                type="text"
                value={reverseReason}
                maxLength={200}
                onChange={(e) => setReverseReason(e.target.value)}
              />
            </Field>
          )}
        </div>
      </Modal>

      {billDraftsOpen && (
        <AssetBillDrafts
          workspaceId={workspaceId}
          canWrite={canWrite}
          supplierName={(id) => contactNames.get(id)?.label ?? ''}
          accountName={(id) => {
            const acc = accounts.find((x) => x.id === id);
            return acc === undefined ? '' : `${acc.number} ${acc.name}`;
          }}
          onClose={() => setBillDraftsOpen(false)}
          onDrafted={load}
        />
      )}
      {methodChanging !== null && (
        <MethodChangeDrawer
          asset={methodChanging}
          workspaceId={workspaceId}
          canPost={canPost}
          onClose={() => setMethodChanging(null)}
          onDone={async () => {
            setMethodChanging(null);
            await load();
          }}
        />
      )}
      {splitting !== null && (
        <SplitDrawer
          asset={splitting}
          workspaceId={workspaceId}
          canPost={canPost}
          onClose={() => setSplitting(null)}
          onDone={load}
        />
      )}
      {extraDepreciating !== null && (
        <ExtraDepreciationDrawer
          asset={extraDepreciating}
          workspaceId={workspaceId}
          canPost={canPost}
          accounts={accounts}
          onClose={() => setExtraDepreciating(null)}
          onDone={async () => {
            setExtraDepreciating(null);
            await load();
          }}
        />
      )}

      {opening !== null && (
        <DetailDrawer
          open
          onClose={closeOpening}
          title={t('assets.ledger.openingTitle')}
          closeLabel={t('assets.common.close')}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={closeOpening}>
                {t('assets.register.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--accent"
                data-money-commit="asset_opening_balance"
                onClick={() => void submitOpening()}
                disabled={!canPost || !openingValid}
              >
                {t('assets.ledger.post')}
              </button>
            </>
          }
        >
          <p className="fa-hint">
            {t('assets.register.form.numberLabel')}: <strong>{opening.number}</strong> · {opening.name}
          </p>
          <p className="fa-hint">{t('assets.ledger.openingHint')}</p>
          {writeError && <ErrorBanner error={writeError} />}

          <Field label={t('assets.ledger.date')} id="fa-open-date">
            <DateField draft id="fa-open-date" value={openDraft.date || null} onChange={(v) => setOpenDraft({ ...openDraft, date: (v ?? '') })} />
          </Field>
          <Field label={t('assets.ledger.cost')} id="fa-open-cost">
            <input className="field"
              id="fa-open-cost"
              type="number"
              min={0}
              step="0.01"
              value={openDraft.costMajor}
              onChange={(e) => setOpenDraft({ ...openDraft, costMajor: e.target.value })}
            />
          </Field>
          <Field label={t('assets.ledger.accumulated')} id="fa-open-accum">
            <input className="field"
              id="fa-open-accum"
              type="number"
              min={0}
              step="0.01"
              value={openDraft.accumulatedMajor}
              onChange={(e) => setOpenDraft({ ...openDraft, accumulatedMajor: e.target.value })}
            />
          </Field>
          {openNbvRappen > 0 && (
            <Field label={t('assets.ledger.offsetAccount')} id="fa-open-offset">
              <Select
                id="fa-open-offset"
                value={openDraft.offsetAccountId}
                onChange={(value) => setOpenDraft({ ...openDraft, offsetAccountId: value })}
                options={[
                  { value: '', label: t('assets.ledger.chooseAccount') },
                  ...equityAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })),
                ]}
                ariaLabel={t('assets.ledger.offsetAccount')}
              />
            </Field>
          )}
          <Field label={t('assets.ledger.description')} id="fa-open-desc">
            <input className="field"
              id="fa-open-desc"
              value={openDraft.description}
              onChange={(e) => setOpenDraft({ ...openDraft, description: e.target.value })}
            />
          </Field>

          <div className="fa-preview" aria-label={t('assets.acquisition.preview')}>
            <div className="fa-preview-line">
              <span>{t('assets.ledger.nbv')}</span>
              <span />
              <span className="fa-num t-money">{money(openNbvRappen)}</span>
            </div>
          </div>
          {/* C4: the shared consequence sentence for the opening-balance post. It renders nothing
              today, the verb carries no dial capability in command-source (NEEDS-ENGINE-DATA). */}
          <ConsequenceLine verb="asset_opening_balance" />
        </DetailDrawer>
      )}
    </div>
  );
}

// A default export too, so `router.tsx` imports it with the same plain `import X from '...'` shape
// the orientation generator recognises as a routed surface component.
export default AssetRegister;
