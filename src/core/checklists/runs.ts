/**
 * G22 checklist runs: start, read (checks live), list, complete, skip, reopen, abandon (spec §4, §10).
 *
 * THE STATE IS DERIVED ON EVERY READ. A system check item is done while its check passes and open
 * again the moment it does not; a verb item is done while the hash the engine bound equals the live
 * hash and reads `stale` (open again) when the figures moved; a sign-off item is done while a live,
 * non-voided sign-off of its kind exists and, where it is hash-bound, its hash still matches the
 * anchor. The run is `done` when every item is done, skipped or excluded, never stored: a stored
 * `done` would be a claim a later posting could falsify without anyone noticing.
 *
 * THE FOUR LEG 2 KINDS (spec §10.1) are derivations of the same discipline. A `choice` is done while
 * a human answer is stored or the books derive one (re-derived on every read until overruled); an
 * item whose governing choice carries another answer reads `excluded` (never stored, settled for
 * prerequisites, outside `openCount`). A `preview` is done while its bound hash equals the read's
 * live canonical hash, done ("gebucht") once its paired posting is done, and excluded when its
 * `emptyWhen` pointer is empty and the paired posting's probe finds nothing. A `posting` is done
 * while its PROBE finds a live, unreversed artefact, whatever the preview reads: the domain verb is
 * the act, the checklist engine never posts, and completing the row by hand refuses `check_item_live`
 * exactly like item 8's lock. A `validation` is done on pass, on `warn` only with a live acknowledgement
 * bound to the figures' hash, and open on `fail` or `unavailable`.
 *
 * EVIDENCE IS WHAT THE ENGINE COMPUTED, NEVER WHAT A CALLER TYPED. Completing a `verb_result` or
 * `preview` item re-runs the read through `VERB_EVIDENCE` and binds its hash; a caller may pass the
 * ref it saw, and it must agree or the completion refuses `evidence_mismatch`. `vat_export_ech0217`
 * itself stays a read (the conformance gate forbids a read verb from writing), so the recording lives
 * here, in the write, and a GUI click without a successful export cannot flip the item.
 *
 * SIGN-OFFS ARE APPEND-ONLY (G20's discipline): a second attestation while one is live is refused
 * `already_attested`; a reopen voids (never deletes) the live sign-off; a re-signed hash-bound
 * sign-off voids the stale one with `hash_changed`. The actor is RECORDED: the owner closes alone
 * (D127) and the row and the audit log name who acted. A HUMAN-owned item refuses a governed seat
 * `needs_a_person` (critic N3 on claude/rmap-land): the agent proposes it, a person records it.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { applySavedView } from '../customization/views.js';
import { isGovernedSeat } from '../access/capability.js';
import { computeFxRevaluation } from '../fx/index.js';
import { methodsGoverning, currentExtensions, endsBeforeVatDueFrom, listedPeriodOf, vatFilingDueDate } from '../vat/index.js';
import { checklistTemplate, CHECKLIST_TEMPLATE_IDS } from './canon/index.js';
import { YEAR_CLOSE_TEMPLATE_ID } from './canon/yearClose.js';
import { MONTH_CLOSE_TEMPLATE_ID } from './canon/monthClose.js';
import { accountsTermOf, ASSOCIATION_SETTING, FOUNDATION_SETTING, type AccountsTermAnswers } from './accountsTerm.js';
import { addDays, addMonths, deadlineRuleOf, resolveDueDates } from './deadlines.js';
import { getSetting } from '../settings/settings.js';
import { vatDueDateFor, vatDueRuleOf } from '../vat/dueRule.js';
import { evaluateCheck, type CheckResult } from './checks.js';
import { readMemoOf, verbEvidenceOf, verbInputValueOf, pointerIsEmpty, type ReadMemo, type VerbEvidence } from './anchor.js';
import { evaluateProbe, type ProbeResult } from './probes.js';
import { describeActor, type ChecklistActorKind } from './actor.js';
import { BANK_BALANCE_ITEM_ID, BANK_BALANCE_TYPED_ITEM_ID, LINES_EMPTIED, LINE_UPDATED, sayBankFigures, typedRowAsks } from './bankCheck.js';
import { evaluateValidation, NO_SHARE_CERTIFICATES, storeSealedBankAnswer, type ValidationResult } from './validations.js';
import { yearDraftKinds } from './yearDrafts.js';
import { waitingForPayout, type PayoutWaits } from '../settlement/yearSales.js';
import { fiscalYearOf, hardCloseYear } from '../ledger/index.js';
import { yearNotClosable } from '../ledger/yearClose.js';
import { automationRuleIdOfKey } from '../automation/fire.js';
// Q04 (D242): the Lohn checklists' derived answers (a leaf read over E02 and the payroll profile).
import { payrollDeriveAnswer } from '../payroll/checklistDerive.js';
import { filesOfRun, holdingStepIds, insertOwnItem, notesBefore, notesOfRun, openForBookings, ownItemsOfRun, ownStepsFor, withOwnSteps, type ItemNote, type OwnItem } from './ownStepRows.js';
import { bookMonthsBetween, booksStartOf, fiscalYearBounds, monthBounds, periodPredatesBooks, fiscalYearStartOf, resolveChecklistPeriod, yearSealedOf, type ChecklistPeriod } from './periods.js';
import {
  prerequisitesOf,
  type ChecklistChoiceOption,
  type ChecklistDeriveKey,
  type ChecklistTemplate,
  type ChecklistTemplateItem,
  type ChecklistSignoffKind,
} from './types.js';
import { bookDayOf, bookToday } from '../time/day.js';

// --- §H-ENUM single sources ----------------------------------------------------------------------

/** A run's derived status. `done` is never stored. */
export const CHECKLIST_RUN_STATUSES = ['open', 'done', 'abandoned'] as const;
export type ChecklistRunStatus = (typeof CHECKLIST_RUN_STATUSES)[number];

/** An item's STORED status (the derivation may read `open` over a stored `done`). */
export const CHECKLIST_ITEM_STATUSES = ['open', 'done', 'skipped'] as const;
export type ChecklistItemStatus = (typeof CHECKLIST_ITEM_STATUSES)[number];

/**
 * An item's DERIVED status: the stored triple plus `excluded` (spec §10.1), which is never written.
 * The Studio mirrors THIS list (`studio-mirrors-engine-enums`).
 */
export const CHECKLIST_DERIVED_ITEM_STATUSES = ['open', 'done', 'skipped', 'excluded'] as const;
export type ChecklistDerivedItemStatus = (typeof CHECKLIST_DERIVED_ITEM_STATUSES)[number];

export { describeActor, type ChecklistActorKind } from './actor.js';

/** The prefix a stored choice answer carries in `evidence_ref`. */
const CHOICE_REF_PREFIX = 'choice:';

// --- Rows ----------------------------------------------------------------------------------------

interface RunRow {
  id: string;
  workspace_id: string;
  template_id: string;
  period_label: string;
  period_start: string;
  period_end: string;
  status: string;
  created_by: string;
  created_key: string;
  created_at: string;
  abandoned_at: string | null;
  abandoned_by: string | null;
  abandon_reason: string | null;
}

interface ItemRow {
  id: string;
  workspace_id: string;
  run_id: string;
  item_id: string;
  position: number;
  owner_kind: string;
  due_at: string | null;
  status: string;
  completed_by: string | null;
  completed_at: string | null;
  completed_key: string | null;
  evidence_kind: string | null;
  evidence_ref: string | null;
  evidence_hash: string | null;
  skip_reason: string | null;
  skipped_by: string | null;
  skipped_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SignoffRow {
  id: string;
  workspace_id: string;
  run_id: string;
  run_item_id: string;
  kind: string;
  actor: string;
  evidence_ref: string;
  hash: string | null;
  voided_at: string | null;
  void_reason: string | null;
  created_at: string;
}

// --- Views ---------------------------------------------------------------------------------------

export interface ChecklistSignoffView {
  readonly signoffId: string;
  readonly kind: string;
  readonly actor: string;
  readonly actorKind: ChecklistActorKind;
  readonly actorName: string | null;
  readonly evidenceRef: string;
  readonly hash: string | null;
  readonly createdAt: string;
  /** True when the bound hash no longer equals the live anchor or figures (Freigabe hinfällig). */
  readonly stale: boolean;
}

/** What a `preview` row shows: the live read, its canonical hash, and whether `emptyWhen` holds. */
export interface ChecklistPreviewView {
  readonly ok: boolean;
  readonly hash: string | null;
  readonly error: string | null;
  readonly payload: Record<string, unknown> | null;
  /** The `emptyWhen` pointer is empty on the live read ("nichts zu tun"). */
  readonly empty: boolean;
  /** The paired posting is done, so the preview reads "gebucht, siehe unten". */
  readonly postedBelow: boolean;
}

export interface ChecklistItemView {
  readonly runItemId: string;
  readonly itemId: string;
  readonly position: number;
  readonly title: string;
  readonly ownerKind: string;
  readonly evidenceKind: string;
  readonly check: string | null;
  readonly precondition: string | null;
  readonly verb: string | null;
  readonly deepLink: string | null;
  readonly signoffKind: string | null;
  readonly requiresEvidenceRef: boolean;
  readonly prerequisiteItemIds: readonly string[];
  readonly dueAt: string | null;
  /**
   * The last day to SUBMIT the accounts to the organ in charge (Art. 958 Abs. 3 OR), on `accounts_approved` only. It is no
   * due date of the item, which records the approval: the law sets no day for that, so `dueAt` stays null and nothing
   * reads as overdue. `onlyIfRegistered`: it holds only for a Verein that must be in the Handelsregister.
   */
  readonly submitBy: { readonly date: string; readonly onlyIfRegistered: boolean } | null;
  readonly undeletable: boolean;
  /** The LIVE status the read derives. */
  readonly status: ChecklistDerivedItemStatus;
  /** The status the row stores (a stored `done` may read `open` when its evidence went stale). */
  readonly storedStatus: string;
  /** A stored completion whose bound hash no longer matches the live anchor or read. */
  readonly stale: boolean;
  /** The first prerequisite that is neither done, skipped nor excluded, or null. */
  readonly blockedBy: string | null;
  readonly checkResult: CheckResult | null;
  readonly preconditionResult: CheckResult | null;
  readonly completedBy: string | null;
  readonly completedByKind: ChecklistActorKind | null;
  readonly completedByName: string | null;
  readonly completedAt: string | null;
  readonly evidence: { kind: string; ref: string | null } | null;
  readonly signoff: ChecklistSignoffView | null;
  readonly skipReason: string | null;
  readonly skippedBy: string | null;
  readonly skippedAt: string | null;
  // --- Leg 2 (spec §10.1) ---
  /** `choice`: the bounded answers. */
  readonly options: readonly ChecklistChoiceOption[] | null;
  readonly derive: string | null;
  readonly defaultOptionId: string | null;
  /** `choice`: the live answer and where it came from; null while the row is open. */
  readonly choice: { readonly optionId: string; readonly source: 'human' | 'derived' } | null;
  /** `preview` / `posting`: the verb input key and the value the run's period maps it onto. */
  readonly verbInput: string | null;
  readonly verbInputValue: string | null;
  readonly emptyWhen: string | null;
  readonly reverseVerb: string | null;
  readonly probe: string | null;
  readonly previewOf: string | null;
  readonly validation: string | null;
  readonly severity: string | null;
  readonly fixLink: string | null;
  readonly includedWhen: { readonly itemId: string; readonly optionId: string | readonly string[] } | null;
  /** When `excluded`: the governing choice and the answer it carries. */
  readonly excludedBy: { readonly itemId: string; readonly optionId: string | null } | null;
  readonly previewResult: ChecklistPreviewView | null;
  readonly probeResult: ProbeResult | null;
  readonly validationResult: ValidationResult | null;
  // --- §13 ---
  /** A step the company added; null on every shipped item. */
  readonly ownStep: { readonly stepId: string; readonly instruction: string | null; readonly userId: string | null; readonly holdsClose: boolean } | null;
  /** The note at this step in this list, and what the last period before it said there. */
  readonly note: ItemNote | null;
  readonly noteBefore: (ItemNote & { readonly period: string }) | null;
  /** The papers at this step (`files_link`, entity kind `checklist_run_item`, the `runItemId`). */
  readonly fileCount: number;
}

export interface ChecklistRunView {
  readonly runId: string;
  readonly templateId: string;
  readonly templateLabel: string;
  readonly kind: string;
  readonly periodKind: string;
  readonly periodLabel: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly status: ChecklistRunStatus;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly abandonedAt: string | null;
  readonly abandonedBy: string | null;
  readonly abandonReason: string | null;
  /** The book files no return for this period any more (US-A07.18): it reads as abandoned, and lives again if the period comes back. */
  readonly superseded: boolean;
  /** The first open item whose prerequisites are all settled, or null. */
  readonly nextItemId: string | null;
  readonly openCount: number;
  readonly doneCount: number;
  readonly skippedCount: number;
  readonly excludedCount: number;
  readonly itemCount: number;
  /** The live anchor hash every hash-bound item is measured against (the return hash on `vat_period`). */
  readonly returnHash: string | null;
  readonly anchorKind: string;
  readonly anchorHash: string | null;
  readonly anchorError: string | null;
  readonly items: readonly ChecklistItemView[];
}

// --- Helpers -------------------------------------------------------------------------------------

function reqStr(v: unknown, field: string): Result | undefined {
  return typeof v === 'string' && v.length > 0 ? undefined : err('invalid_input', { field });
}

function loadRun(ctx: WorkspaceContext, runId: unknown): RunRow | undefined {
  if (typeof runId !== 'string') return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM checklist_run WHERE id = ? AND workspace_id = ?')
    .get(runId, ctx.workspaceId) as RunRow | undefined;
}

function loadItems(ctx: WorkspaceContext, runId: string): ItemRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM checklist_run_item WHERE run_id = ? AND workspace_id = ? ORDER BY position ASC, rowid ASC')
    .all(runId, ctx.workspaceId) as ItemRow[];
}

/** The two rows of the bank point: in a sealed year neither takes a word any more. */
const isBankRow = (itemId: string): boolean => itemId === BANK_BALANCE_ITEM_ID || itemId === BANK_BALANCE_TYPED_ITEM_ID;

/** The live (non-voided) sign-off per run item, the latest one when several exist. */
function loadLiveSignoffs(ctx: WorkspaceContext, runId: string): Map<string, SignoffRow> {
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM checklist_signoff WHERE run_id = ? AND workspace_id = ? AND voided_at IS NULL
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(runId, ctx.workspaceId) as SignoffRow[];
  const out = new Map<string, SignoffRow>();
  for (const r of rows) out.set(r.run_item_id, r);
  return out;
}

function periodOf(run: RunRow): ChecklistPeriod {
  return { label: run.period_label, periodStart: run.period_start, periodEnd: run.period_end };
}

/**
 * THE ONE READER OF A MWST ITEM'S DUE DATE (critic of 12.12.2026, round 2: a stored copy of a date drifted from
 * its source). A run stores every item's date at start (`checklistStart`, append-only habits: never updated), but
 * for the two statutory MWST rules the stored date is never the answer. Every view of a run goes through
 * `deriveRun`, so this derivation is what `checklist_get`, `checklist_list`, the attention provider (urgency,
 * sorting, `oneVatRowPerPeriod`), the MCP prompt and the Studio all read:
 *  - `vat_payment_60` (own or inherited through `dueLikeItemId`): the statutory date under the CURRENT
 *    `vat.due_rule` (`vatDueDateFor`), never an extension (the payment is not extended; interest runs from it);
 *  - `vat_filing_60`: the filing date in force, `vatFilingDueDate(statutory, extension)`, the same function
 *    `vat_periods.filingDueDate` uses.
 * The paced items of `month_close` follow `closing.due_days` the same way. Every other item keeps its stored date. Matched by RULE, never by date.
 */
function liveDueDates(ctx: WorkspaceContext, template: ChecklistTemplate, run: RunRow): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (template.templateId === MONTH_CLOSE_TEMPLATE_ID) {
    // `closing.due_days` (G22 §11.4): the month's pacing is the book's choice, so it is derived like the MWST dates.
    const due = addDays(run.period_end, getSetting<number>(ctx, 'closing.due_days'));
    for (const item of template.items) if (item.dueOffsetDays !== undefined) out.set(item.itemId, due);
    return out;
  }
  if (template.periodKind !== 'vat_period') return out;
  const statutory = vatDueDateFor(ctx, run.period_end);
  const filing = vatFilingDueDate(statutory, currentExtensions(ctx).get(run.period_label)?.extendedUntil ?? null);
  for (const item of template.items) {
    const rule = deadlineRuleOf(template.items, item.itemId);
    if (rule === 'vat_payment_60') out.set(item.itemId, statutory);
    else if (rule === 'vat_filing_60') out.set(item.itemId, filing);
  }
  return out;
}

/** What this list asks: the shipped template and the company's own steps in it (§13). */
function templateOf(ctx: WorkspaceContext, run: RunRow, own: readonly OwnItem[] = ownItemsOfRun(ctx, run.id)): ChecklistTemplate {
  const template = checklistTemplate(run.template_id);
  if (template === undefined) throw new Error(`checklist run ${run.id} names unknown template ${run.template_id}`);
  return withOwnSteps(template, own);
}

/** The stored human answer of a choice row, or null. */
function storedChoiceOf(row: ItemRow): string | null {
  if (row.status !== 'done' || row.evidence_ref === null || !row.evidence_ref.startsWith(CHOICE_REF_PREFIX)) return null;
  return row.evidence_ref.slice(CHOICE_REF_PREFIX.length);
}

/**
 * Derive a choice answer from the books (spec §10.1): the legal form and the VAT method off the
 * workspace row, the FC positions off A22's read, the assets off the register. Null when the books
 * carry no answer (an unset legal form): the row stays open and a human answers.
 */
function deriveChoice(ctx: WorkspaceContext, key: ChecklistDeriveKey, period: ChecklistPeriod, options: readonly ChecklistChoiceOption[]): string | null {
  const admits = (id: string | null): string | null => (id !== null && options.some((o) => o.id === id) ? id : null);
  try {
    switch (key) {
      case 'legal_form': {
        const row = ctx.store.db.prepare('SELECT legal_form FROM workspace WHERE id = ?').get(ctx.workspaceId) as { legal_form: string | null } | undefined;
        return admits(row?.legal_form ?? null);
      }
      case 'vat_method': {
        // The method that GOVERNED the run's period, not the workspace's current one: closed eras
        // live in `vat_method_era` (A07), so a year_close over FY2025 after a 1.1.2026 switch still
        // reads effektiv. Two eras over one period carry no single answer: the human chooses.
        const eras = methodsGoverning(ctx, period.periodStart, period.periodEnd);
        return eras.length === 1 ? admits(eras[0]?.method ?? null) : null;
      }
      case 'has_fc_positions': {
        const res = computeFxRevaluation(ctx, { periodEnd: period.periodEnd });
        if (!res.ok) return null;
        // Valued, emptied with francs left, or named and not valued: each of them is something to look at (D330).
        // Counted here and not by `openCount`, which leaves out a gain the company does not book: the money is there.
        return admits([res.positions, res.residuals, res.unvaluedPositions].some((list) => (list as unknown[]).length > 0) ? 'yes' : 'no');
      }
      case 'has_assets': {
        // Active only: a fully depreciated asset has nothing left to charge, and counting it would
        // open the depreciation pair (8a has no emptyWhen, the probe answers found:false) on a
        // register with nothing eligible, leaving 8b open unless skipped.
        const row = ctx.store.db
          .prepare(`SELECT COUNT(*) AS n FROM asset WHERE workspace_id = ? AND status = 'active'`)
          .get(ctx.workspaceId) as { n: number };
        return admits(row.n > 0 ? 'yes' : 'no');
      }
      case 'payroll_new_person':
      case 'payroll_exit':
      case 'payroll_source_tax':
      case 'payroll_elm_manual':
      case 'payroll_check_2270':
        return admits(payrollDeriveAnswer(ctx, key, period));
    }
  } catch {
    return null;
  }
}

// --- The derivation ------------------------------------------------------------------------------

interface PartialItem {
  row: ItemRow;
  item: ChecklistTemplateItem;
  status: ChecklistDerivedItemStatus;
  stale: boolean;
  checkResult: CheckResult | null;
  preconditionResult: CheckResult | null;
  signoff: SignoffRow | null;
  choice: ChecklistItemView['choice'];
  excludedBy: ChecklistItemView['excludedBy'];
  previewResult: ChecklistPreviewView | null;
  probeResult: ProbeResult | null;
  validationResult: ValidationResult | null;
}

/** A link to the MWST page from a run over ONE MWST period names that period (`?period=2026-Q3`). */
function vatLink(run: Pick<RunRow, 'template_id' | 'period_label'>, link: string | null): string | null {
  if (link !== '/mwst' || checklistTemplate(run.template_id)?.periodKind !== 'vat_period') return link;
  return `${link}?period=${encodeURIComponent(run.period_label)}`;
}

/**
 * The live view of one run: every item derived against the anchor, the checks, the probes and the
 * validations, the next item, the counts and the run status. Exported for the prompt and the G15
 * provider, so the three faces (verb, prompt, hub) read one derivation.
 */
export function deriveRun(ctx: WorkspaceContext, run: RunRow): ChecklistRunView {
  return deriveRows(ctx, run, ownItemsOfRun(ctx, run.id), withLateItem(ctx, run, loadItems(ctx, run.id)), loadLiveSignoffs(ctx, run.id));
}

/**
 * The one step that joined `year_close` after runs had been started: a Genossenschaft, a Verein or a Stiftung had no row
 * for the approval of its accounts, so an open run would have sealed the year without a word about it.
 */
const LATE_ITEM = 'accounts_approved';
const LATE_ITEM_AFTER = 'gv_approved';
const lateItemId = (runId: string): string => `${runId}:${LATE_ITEM}`;

/** A run that knows no such row reads as if it had it, while its year is not sealed. The first write on it stores it. */
function withLateItem(ctx: WorkspaceContext, run: RunRow, rows: ItemRow[]): ItemRow[] {
  if (run.template_id !== YEAR_CLOSE_TEMPLATE_ID || run.status !== 'open' || rows.some((r) => r.item_id === LATE_ITEM)) return rows;
  const at = rows.findIndex((r) => r.item_id === LATE_ITEM_AFTER);
  const item = templateOf(ctx, run).items.find((i) => i.itemId === LATE_ITEM);
  if (at < 0 || item === undefined || evaluateProbe(ctx, 'seal_on_year', periodOf(run)).found !== false) return rows;
  const late: ItemRow = {
    id: lateItemId(run.id), workspace_id: ctx.workspaceId, run_id: run.id, item_id: LATE_ITEM, position: (rows[at] as ItemRow).position, owner_kind: item.ownerKind,
    due_at: null, status: 'open', completed_by: null, completed_at: null, completed_key: null, evidence_kind: null, evidence_ref: null,
    evidence_hash: null, skip_reason: null, skipped_by: null, skipped_at: null, created_at: run.created_at, updated_at: run.created_at,
  };
  return [...rows.slice(0, at + 1), late, ...rows.slice(at + 1)];
}

/** Store the late row under the id the view already gave it, before something is written on it. */
function storeLateItem(ctx: WorkspaceContext, run: RunRow, item: ChecklistItemView, now: string): void {
  if (item.runItemId !== lateItemId(run.id)) return;
  ctx.store.db
    .prepare(
      `INSERT INTO checklist_run_item (id, workspace_id, run_id, item_id, position, owner_kind, due_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(item.runItemId, ctx.workspaceId, run.id, item.itemId, item.position, item.ownerKind, now, now);
}

/**
 * Spec G22 §11.2: the same derivation over a period that has NO stored run, so a page can show a month as the books
 * have it without starting anything by looking. Every row reads as freshly started; `answersFrom` (the open
 * `year_close` run over the month) lends its stored answers, acknowledgements and skips for the items both
 * templates carry, because no month run may start beside it (§10.6). The view's `runId` is empty: it names no row.
 */
export function deriveUnstored(ctx: WorkspaceContext, templateId: string, period: ChecklistPeriod, answersFrom?: RunRow): ChecklistRunView {
  const shipped = checklistTemplate(templateId);
  if (shipped === undefined) throw new Error(`unknown checklist template ${templateId}`);
  const own = ownStepsFor(ctx, templateId, period);
  const template = withOwnSteps(shipped, own);
  const ownDue = new Map(own.map((o) => [o.stepId, o.dueDays === null ? null : addDays(period.periodEnd, o.dueDays)]));
  const now = ctx.clock.now();
  const run: RunRow = {
    id: '', workspace_id: ctx.workspaceId, template_id: templateId, period_label: period.label, period_start: period.periodStart,
    period_end: period.periodEnd, status: 'open', created_by: '', created_key: '', created_at: now, abandoned_at: null, abandoned_by: null, abandon_reason: null,
  };
  const lent = new Map((answersFrom === undefined ? [] : loadItems(ctx, answersFrom.id)).map((row) => [row.item_id, row]));
  const due = resolveDueDates(template.items, period.periodEnd, template.periodKind, vatDueRuleOf(ctx));
  const rows = template.items.map((item, i): ItemRow => {
    const from = lent.get(item.itemId);
    const base: ItemRow = {
      id: `unstored:${item.itemId}`, workspace_id: ctx.workspaceId, run_id: '', item_id: item.itemId, position: i + 1, owner_kind: item.ownerKind,
      due_at: due.get(item.itemId) ?? ownDue.get(item.itemId) ?? null, status: 'open', completed_by: null, completed_at: null, completed_key: null, evidence_kind: null,
      evidence_ref: null, evidence_hash: null, skip_reason: null, skipped_by: null, skipped_at: null, created_at: now, updated_at: now,
    };
    return from === undefined ? base : { ...from, position: i + 1, due_at: base.due_at };
  });
  return deriveRows(ctx, run, own, rows, answersFrom === undefined ? new Map() : loadLiveSignoffs(ctx, answersFrom.id), answersFrom?.id);
}

function deriveRows(ctx: WorkspaceContext, run: RunRow, own: readonly OwnItem[], stored: readonly ItemRow[], signoffs: ReadonlyMap<string, SignoffRow>, answersFromId?: string): ChecklistRunView {
  const template = templateOf(ctx, run, own);
  const place = new Map(template.items.map((i, index) => [i.itemId, index]));
  // An own step is stored behind the shipped rows and stands where the company put it.
  const rows = own.length === 0 ? stored : [...stored].sort((a, b) => (place.get(a.item_id) ?? 0) - (place.get(b.item_id) ?? 0)).map((row, i) => ({ ...row, position: i + 1 }));
  const ownById = new Map(own.map((o) => [o.stepId, o]));
  const notesFrom = answersFromId ?? run.id;
  const notes = notesOfRun(ctx, notesFrom);
  const earlier = notesBefore(ctx, run.template_id, { periodStart: run.period_start });
  const files = filesOfRun(ctx, notesFrom);
  const period = periodOf(run);
  const liveDue = liveDueDates(ctx, template, run);
  const memo: ReadMemo = readMemoOf(ctx, template, period);
  const anchor = memo.anchor;
  const byItemId = new Map(template.items.map((i) => [i.itemId, i]));
  const rowByItemId = new Map(rows.map((r) => [r.item_id, r]));

  // Pass 1: the choice answers (human first, then derived), which every exclusion hangs on.
  const answers = new Map<string, ChecklistItemView['choice']>();
  for (const row of rows) {
    const item = byItemId.get(row.item_id);
    if (item === undefined || item.evidenceKind !== 'choice') continue;
    const stored = storedChoiceOf(row);
    if (stored !== null) {
      answers.set(item.itemId, { optionId: stored, source: 'human' });
      continue;
    }
    const derived = item.derive === undefined ? null : deriveChoice(ctx, item.derive, period, item.options ?? []);
    answers.set(item.itemId, derived === null ? null : { optionId: derived, source: 'derived' });
  }

  // Art. 958 Abs. 3 OR: whether the six months hold depends on the form this run stands on, so the day is derived when read.
  const legalForm = answers.get('legal_form')?.optionId ?? null;
  const accountsTerm = accountsTermOf(legalForm, {
    associationMustRegister: getSetting<AccountsTermAnswers['associationMustRegister']>(ctx, ASSOCIATION_SETTING),
    foundationWithoutAuditor: getSetting<AccountsTermAnswers['foundationWithoutAuditor']>(ctx, FOUNDATION_SETTING),
  });
  const submitBy = accountsTerm === 'none' ? null : { date: addMonths(run.period_end, 6), onlyIfRegistered: accountsTerm === 'if_registered' };

  // Pass 2: exclusion by the governing choice (spec §10.1 `includedWhen`).
  const excludedBy = new Map<string, ChecklistItemView['excludedBy']>();
  for (const item of template.items) {
    if (item.includedWhen === undefined) continue;
    const answer = answers.get(item.includedWhen.itemId) ?? null;
    const admitted = item.includedWhen.optionId;
    const included = answer === null ? true : typeof admitted === 'string' ? answer.optionId === admitted : admitted.includes(answer.optionId);
    if (answer !== null && !included) {
      excludedBy.set(item.itemId, { itemId: item.includedWhen.itemId, optionId: answer.optionId });
    }
  }

  // Pass 3: the probes (a posting's own state, and the partner of a preview's `excluded`).
  const probes = new Map<string, ProbeResult>();
  for (const item of template.items) {
    if (item.evidenceKind === 'posting' && item.probe !== undefined && rowByItemId.has(item.itemId)) {
      probes.set(item.itemId, evaluateProbe(ctx, item.probe, period));
    }
  }
  const postingFor = new Map<string, ChecklistTemplateItem>();
  for (const item of template.items) if (item.evidenceKind === 'posting' && item.previewOf !== undefined) postingFor.set(item.previewOf, item);

  // Pass 4: status per item (without prerequisites, which need every sibling's status).
  const statuses = new Map<string, ChecklistDerivedItemStatus>();
  const partial: PartialItem[] = [];
  const previewEmpty = new Map<string, boolean>();
  let bankFigures: Record<string, unknown> = {};
  for (const row of rows) {
    const item = byItemId.get(row.item_id);
    if (item === undefined) continue;
    const checkResult = item.check === undefined ? null : evaluateCheck(ctx, item.check, period, memo);
    const preconditionResult = item.precondition === undefined ? null : evaluateCheck(ctx, item.precondition, period, memo);
    const signoff = signoffs.get(row.id) ?? null;
    const choice = answers.get(item.itemId) ?? null;
    let exclusion = excludedBy.get(item.itemId) ?? null;
    let status: ChecklistDerivedItemStatus = 'open';
    let stale = false;
    let previewResult: ChecklistPreviewView | null = null;
    let probeResult: ProbeResult | null = null;
    let validationResult: ValidationResult | null = null;

    if (item.evidenceKind === 'preview') {
      const live: VerbEvidence = verbEvidenceOf(ctx, item.verb, period, memo);
      const payload = live.ok ? live.payload : null;
      const empty = item.emptyWhen !== undefined && live.ok && pointerIsEmpty(payload, item.emptyWhen);
      previewEmpty.set(item.itemId, empty);
      const pairedPosting = postingFor.get(item.itemId);
      const pairedProbe = pairedPosting === undefined ? undefined : probes.get(pairedPosting.itemId);
      const postedBelow = pairedProbe?.found === true;
      previewResult = { ok: live.ok, hash: live.ok ? live.hash : null, error: live.ok ? null : live.error, payload, empty, postedBelow };
      // The probe wins (spec §10.1): a posting on the books makes the pair `done` whatever the
      // governing choice says, so an answer of "no" never hides an artefact that stands.
      if (postedBelow) {
        status = 'done';
      } else if (exclusion !== null) {
        status = 'excluded';
      } else if (row.status === 'skipped') {
        status = 'skipped';
      } else if (empty && (pairedProbe === undefined || pairedProbe.found === false)) {
        status = 'excluded';
      } else if (row.status === 'done') {
        stale = !live.ok || row.evidence_hash !== live.hash;
        status = stale ? 'open' : 'done';
      }
    } else if (item.evidenceKind === 'posting') {
      probeResult = probes.get(item.itemId) ?? null;
      const pairedPreviewEmpty = item.previewOf === undefined ? false : previewEmpty.get(item.previewOf) === true;
      const pairedPreviewExcluded = item.previewOf === undefined ? false : excludedBy.has(item.previewOf) || (pairedPreviewEmpty && probeResult?.found === false);
      // The probe wins (spec §10.1): `excluded` only when the governing choice or the paired preview
      // excludes the row AND the probe finds nothing.
      // Booked, with accounts the booking named and did not value (D330): the row waits for a person's word on them, or
      // for a skip with a reason. The other probes name none.
      const unvalued = probeResult?.found === true && Number(probeResult.detail.notValued ?? 0) > 0;
      if (unvalued) status = row.status === 'skipped' ? 'skipped' : 'open';
      else if (probeResult?.found === true) status = 'done';
      else if (exclusion !== null) status = 'excluded';
      else if (row.status === 'skipped') status = 'skipped';
      else if (pairedPreviewExcluded && probeResult?.found === false) status = 'excluded';
      else status = 'open';
    } else if (exclusion !== null) {
      status = 'excluded';
    } else if (row.status === 'skipped') {
      status = 'skipped';
    } else if (item.evidenceKind === 'check') {
      status = checkResult?.passed === true ? 'done' : 'open';
    } else if (item.evidenceKind === 'choice') {
      status = choice === null ? 'open' : 'done';
    } else if (item.evidenceKind === 'validation') {
      validationResult = item.validation === undefined ? null : evaluateValidation(ctx, item.validation, period, legalForm);
      if (validationResult?.reason === NO_SHARE_CERTIFICATES) {
        status = 'excluded';
      } else if (validationResult?.result === 'pass') {
        status = 'done';
      } else if (validationResult?.result === 'fail' && item.severity === 'warn') {
        if (signoff !== null && signoff.kind === 'validation_acknowledged') {
          stale = signoff.hash !== validationResult.hash;
          status = stale ? 'open' : 'done';
        }
      }
    } else if (item.evidenceKind === 'verb_result') {
      if (row.status === 'done') {
        const live = verbEvidenceOf(ctx, item.verb, period, memo);
        stale = !live.ok || row.evidence_hash !== live.hash;
        status = stale ? 'open' : 'done';
      }
    } else {
      // signoff | filed_attestation: hash-bound kinds measure against the anchor.
      if (row.status === 'done' && signoff !== null) {
        stale = signoff.hash !== null && (anchor.hash === null || signoff.hash !== anchor.hash);
        status = stale ? 'open' : 'done';
      }
      // §12.3: the row takes figures and confirmations line by line, so it is open while a line waits for one, whatever was
      // said before. While none does it asks for nothing, and is no step of its own.
      if (item.itemId === BANK_BALANCE_TYPED_ITEM_ID) {
        const point = statuses.get(BANK_BALANCE_ITEM_ID);
        if (point === 'open' && typedRowAsks(bankFigures)) status = 'open';
        else if (row.status !== 'done' || point === 'skipped') {
          status = 'excluded';
          exclusion = { itemId: BANK_BALANCE_ITEM_ID, optionId: null };
        }
      }
    }
    if (item.itemId === BANK_BALANCE_ITEM_ID) bankFigures = validationResult?.figures ?? {};
    statuses.set(row.item_id, status);
    partial.push({ row, item, status, stale, checkResult, preconditionResult, signoff, choice, excludedBy: exclusion, previewResult, probeResult, validationResult });
  }

  const settled = (id: string): boolean => {
    // A year sealed before the late step existed has no row for it, and nobody could ever settle it.
    if (id === LATE_ITEM && !rowByItemId.has(id)) return true;
    const s = statuses.get(id);
    return s === 'done' || s === 'skipped' || s === 'excluded';
  };

  const items: ChecklistItemView[] = partial.map((p) => {
    const { row, item, status, stale, checkResult, preconditionResult, signoff } = p;
    const prerequisites = prerequisitesOf(item);
    const blockedBy = status === 'excluded' ? null : (prerequisites.find((id) => !settled(id)) ?? null);
    const who = describeActor(ctx, row.completed_by);
    const signer = signoff === null ? null : describeActor(ctx, signoff.actor);
    const signoffStale = signoff === null ? false : item.evidenceKind === 'validation' ? stale : signoff.hash !== null && (anchor.hash === null || signoff.hash !== anchor.hash);
    return {
      runItemId: row.id,
      itemId: row.item_id,
      position: row.position,
      title: item.title,
      ownerKind: row.owner_kind,
      evidenceKind: item.evidenceKind,
      check: item.check ?? null,
      precondition: item.precondition ?? null,
      verb: item.verb ?? null,
      deepLink: vatLink(run, item.deepLink ?? null),
      signoffKind: item.signoffKind ?? null,
      requiresEvidenceRef: item.requiresEvidenceRef === true,
      prerequisiteItemIds: prerequisites,
      dueAt: liveDue.get(row.item_id) ?? row.due_at,
      submitBy: item.itemId === LATE_ITEM ? submitBy : null,
      undeletable: item.undeletable === true,
      status,
      storedStatus: row.status,
      stale,
      blockedBy,
      checkResult,
      preconditionResult,
      completedBy: row.completed_by,
      completedByKind: row.completed_by === null ? null : who.kind,
      completedByName: row.completed_by === null ? null : who.name,
      completedAt: row.completed_at,
      evidence: row.evidence_kind === null ? null : { kind: row.evidence_kind, ref: row.evidence_ref },
      signoff:
        signoff === null || signer === null
          ? null
          : {
              signoffId: signoff.id,
              kind: signoff.kind,
              actor: signoff.actor,
              actorKind: signer.kind,
              actorName: signer.name,
              evidenceRef: signoff.evidence_ref,
              hash: signoff.hash,
              createdAt: signoff.created_at,
              stale: signoffStale,
            },
      skipReason: row.skip_reason,
      skippedBy: row.skipped_by,
      skippedAt: row.skipped_at,
      options: item.options ?? null,
      derive: item.derive ?? null,
      defaultOptionId: item.defaultOptionId ?? null,
      choice: p.choice,
      verbInput: item.verbInput ?? null,
      verbInputValue: item.evidenceKind === 'preview' || item.evidenceKind === 'posting' ? verbInputValueOf(item.verbInput, period) : null,
      emptyWhen: item.emptyWhen ?? null,
      reverseVerb: item.reverseVerb ?? null,
      probe: item.probe ?? null,
      previewOf: item.previewOf ?? null,
      validation: item.validation ?? null,
      severity: item.severity ?? null,
      fixLink: vatLink(run, item.fixLink ?? null),
      includedWhen: item.includedWhen ?? null,
      excludedBy: p.excludedBy,
      previewResult: p.previewResult,
      probeResult: p.probeResult,
      validationResult: p.validationResult,
      ownStep: ownStepView(ownById.get(row.item_id)),
      note: notes.get(row.item_id) ?? null,
      noteBefore: earlier.get(row.item_id) ?? null,
      fileCount: files.get(row.id) ?? 0,
    };
  });

  const openCount = items.filter((i) => i.status === 'open').length;
  const doneCount = items.filter((i) => i.status === 'done').length;
  const skippedCount = items.filter((i) => i.status === 'skipped').length;
  const excludedCount = items.filter((i) => i.status === 'excluded').length;
  const nextItemId = items.find((i) => i.status === 'open' && i.blockedBy === null)?.itemId ?? null;
  const superseded = isSuperseded(ctx, run) && (run.status === 'abandoned' || openCount > 0);
  const status: ChecklistRunStatus = run.status === 'abandoned' || superseded ? 'abandoned' : openCount === 0 ? 'done' : 'open';

  return {
    runId: run.id,
    templateId: run.template_id,
    templateLabel: template.label,
    kind: template.kind,
    periodKind: template.periodKind,
    periodLabel: run.period_label,
    periodStart: run.period_start,
    periodEnd: run.period_end,
    status,
    createdBy: run.created_by,
    createdAt: run.created_at,
    abandonedAt: run.abandoned_at,
    abandonedBy: run.abandoned_by,
    abandonReason: superseded ? null : run.abandon_reason,
    superseded,
    nextItemId,
    openCount,
    doneCount,
    skippedCount,
    excludedCount,
    itemCount: items.length,
    returnHash: anchor.hash,
    anchorKind: anchor.kind,
    anchorHash: anchor.hash,
    anchorError: anchor.error ?? null,
    items,
  };
}

const ownStepView = (own: OwnItem | undefined): ChecklistItemView['ownStep'] =>
  own === undefined ? null : { stepId: own.stepId, instruction: own.instruction, userId: own.userId, holdsClose: own.holdsClose };

/** The open runs of a workspace, oldest period first: what the G15 provider and the prompt scan. */
export function openRunRows(ctx: WorkspaceContext): RunRow[] {
  return ctx.store.db
    .prepare(`SELECT * FROM checklist_run WHERE workspace_id = ? AND status = 'open' ORDER BY period_start ASC, created_at ASC`)
    .all(ctx.workspaceId) as RunRow[];
}

/** The run of a template and period: the live one, else the newest abandoned one. */
export function runRowFor(ctx: WorkspaceContext, templateId: string, period: Pick<ChecklistPeriod, 'periodStart' | 'label'>): RunRow | undefined {
  // A month, a quarter and a year can start on the same day, so a MWST run is found by its label too (US-A07.18).
  return ctx.store.db
    .prepare(
      `SELECT * FROM checklist_run WHERE workspace_id = ? AND template_id = ? AND period_start = ? AND (template_id <> 'vat_period' OR period_label = ?)
        ORDER BY CASE WHEN status = 'abandoned' THEN 1 ELSE 0 END, abandoned_at DESC, created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, templateId, period.periodStart, period.label) as RunRow | undefined;
}

/** Stored where a run gave its place to the run of the period that is filed now. Never a person's words. */
const NO_FILING_PERIOD = 'not_a_filing_period';

/** The book files another period over these days now (its method or its rhythm changed): there is no return left to work on. */
function isSuperseded(ctx: WorkspaceContext, run: RunRow): boolean {
  if (run.template_id !== 'vat_period') return false;
  if (run.status === 'abandoned') return run.abandon_reason === NO_FILING_PERIOD;
  // Days no period is listed for (a stub a mid-year switch cut) keep the run they have: they still have to be declared.
  return ![null, run.period_label].includes(listedPeriodOf(ctx, run.period_start));
}

/** Why nothing can be answered on `run` any more, or null. */
function endedRefusal(ctx: WorkspaceContext, run: RunRow): Result | null {
  if (isSuperseded(ctx, run)) return err('not_a_filing_period', { runId: run.id, period: run.period_label });
  return run.status === 'abandoned' ? err('run_abandoned', { runId: run.id, reason: run.abandon_reason }) : null;
}

// --- checklist_start -----------------------------------------------------------------------------

export interface ChecklistStartInput {
  templateId: unknown;
  /** Optional since leg 2 (spec §10.3): the last ENDED period of the template's kind when omitted. */
  period?: unknown;
  /**
   * Open a fresh run where the period's run was abandoned. The abandoned run stays as it is and its answers stay with
   * it. Without this the abandoned run is returned, and a rule's own start never restarts what somebody abandoned.
   */
  restart?: unknown;
  idempotencyKey: unknown;
}

/**
 * Start a run for a template and a period. Idempotent on the natural key `(workspace, template,
 * periodStart)` whatever the idempotency key: a second start returns the existing run with
 * `created:false` (row 1.3), while a replay of the SAME key returns its stored answer unchanged.
 */

/**
 * The non-abandoned `year_close` run over the fiscal year a month ENDS, when that month is the
 * year's last (spec §10.6); undefined for every other month and when no such run exists.
 */
export function yearCloseRunOverLastMonth(ctx: WorkspaceContext, month: ChecklistPeriod): RunRow | undefined {
  const fys = fiscalYearStartOf(ctx);
  const fy = fiscalYearBounds(fiscalYearOf(month.periodEnd, fys), fys);
  if (month.periodEnd !== fy.periodEnd) return undefined;
  return ctx.store.db
    .prepare(
      `SELECT * FROM checklist_run
        WHERE workspace_id = ? AND template_id = ? AND period_label = ? AND status <> 'abandoned'
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, YEAR_CLOSE_TEMPLATE_ID, fy.label) as RunRow | undefined;
}

/**
 * The rule that fired this start, when the call came through the G01 fire path: read off the derived
 * idempotency key (`auto:<ruleId>:<digest>`) and verified against THIS workspace's rules, so a key
 * naming a rule the workspace does not carry is neither provenance nor an auto-start.
 */
function firingRuleOf(ctx: WorkspaceContext, key: string): string | undefined {
  const ruleId = automationRuleIdOfKey(key);
  if (ruleId === undefined) return undefined;
  const held = ctx.store.db.prepare('SELECT 1 AS one FROM automation_rule WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ruleId);
  return held !== undefined ? ruleId : undefined;
}

/** The year run's seal row (canon `year_sealed`, verb `close_year`). */
const SEAL_ITEM_ID = 'year_sealed';

/** `close_year`'s wire input: the A03 pair, plus the run whose seal row this call is (G22 §10.12). */
export interface CloseYearInput {
  year?: unknown;
  idempotencyKey?: unknown;
  runId?: unknown;
  /** `closing.year_missing_rates` = warn: the currencies the person saw named as missing their closing rate. */
  missingRatesSeen?: unknown;
  /** `closing.year_missing_rates` = refuse: the currencies a person closes this one year without all the same (D287, recorded). */
  overrideMissingRates?: unknown;
  overrideReason?: unknown;
  /** The sales the person saw named as waiting for their payout: number and sum (`year_sales_wait_for_payout`). */
  payoutSalesSeen?: unknown;
}

const MISSING_RATES_SETTING = 'closing.year_missing_rates';

export type YearPayoutSales = PayoutWaits;
const PAYOUT_FIGURES = ['events', 'amountMinor', 'others', 'othersAmountMinor'] as const;

/** What only a payout books, on a day of the year, and has not (D358); null when none is, or the company closes over what is open. */
export function yearPayoutSales(ctx: WorkspaceContext, year: string): YearPayoutSales | null {
  if (getSetting<string>(ctx, OPEN_DRAFTS_SETTING) === 'allow') return null;
  const waits = waitingForPayout(ctx, fiscalYearBounds(year, fiscalYearStartOf(ctx)));
  return waits.events + waits.others === 0 ? null : waits;
}

export interface YearMissingRates {
  readonly mode: 'warn' | 'refuse';
  readonly periodEnd: string;
  readonly currencies: readonly string[];
}

/** The foreign currencies the book still holds at the year end without a closing rate; null when none is, or nobody asks. */
export function yearMissingRates(ctx: WorkspaceContext, year: string): YearMissingRates | null {
  const mode = getSetting<string>(ctx, MISSING_RATES_SETTING);
  if (mode !== 'warn' && mode !== 'refuse') return null;
  const { periodEnd } = fiscalYearBounds(year, fiscalYearStartOf(ctx));
  const res = computeFxRevaluation(ctx, { periodEnd });
  const needs = res.ok && Array.isArray(res.needsRate) ? (res.needsRate as { currency: string }[]) : [];
  const currencies = [...new Set(needs.map((n) => n.currency))].sort();
  return currencies.length === 0 ? null : { mode, periodEnd, currencies };
}

/**
 * THE `close_year` VERB (A03 US-A03.3 behind the G22 §10.12 guard; D152, owner decision "Engine guard
 * + fail-closed UI", 04.10.2026; rebuilt after critic round 3).
 *
 * The seal stays on `close_year`, which is NOT_AUTOMATABLE and dialed `close-period` BY NAME, so no
 * input shape can move it to a looser dial or past the automation denylist. This function only decides
 * WHETHER the A03 close may run, and then runs exactly `hardCloseYear`:
 *
 *  - Without `runId`: refused `year_close_in_progress` (`yearRunId`, `fiscalYear`, the shape
 *    `checklist_start` uses) while an OPEN `year_close` run exists for the year in this workspace. The
 *    guided run owns its year: its seal row is where the year is sealed, behind the sign-off, the soft
 *    lock, the GV and the blocking validations.
 *  - With `runId`: the call IS that run's seal row, and it runs only when the run exists in this
 *    workspace (`not_found` otherwise, §H-TENANT: another workspace's run is not found), is not
 *    abandoned (`run_abandoned`), is a `year_close` run (`run_not_year_close`) for exactly this year
 *    (`run_year_mismatch`), and its `year_sealed` row is unblocked (`prerequisite_open`, naming the
 *    blocking row).
 *
 * Then, on both paths, what still waits to be booked inside the year (`year_has_drafts`, `closing.year_open_drafts`):
 * sealed over, it could never be booked. Then the sales that wait only for their payout (`year_sales_wait_for_payout`): their number
 * and sum are said, and `payoutSalesSeen` with the same four figures closes over them. Last the closing rates (§11.6): a foreign-currency balance nobody could value at the year end is named
 * (`year_rates_missing`) before the seal, because the seal cannot be taken back. `warn` asks for `missingRatesSeen`,
 * `refuse` for `overrideMissingRates`, a person's word only (a governed seat hears `human_only`). Either names the
 * currencies that were seen: one that went missing since is asked again. It is recorded with the seal in one transaction.
 *
 * The order keeps every earlier guarantee: the `manage_periods` gate first (nothing about a run is
 * revealed to a caller who may not seal), then the input shape, then the replay of a key that already
 * sealed (it returns its stored result whatever has happened since), then a sealed year answers
 * `year_already_closed` (through `hardCloseYear`'s own check), and only then the run rules. All of it is
 * read in the transaction that seals, so nothing can start a run between this check and the close.
 */
export function closeYearGuarded(ctx: WorkspaceContext, input: CloseYearInput): Result {
  const capable = ctx.capabilities.assert('manage_periods');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (input.runId !== undefined && (typeof input.runId !== 'string' || input.runId.length === 0)) {
    return err('invalid_input', { field: 'runId' });
  }
  const yearNum = Number(input.year);
  if (!Number.isInteger(yearNum) || yearNum < 1000 || yearNum > 9998) {
    return err('invalid_year', { year: input.year });
  }
  const year = String(yearNum);
  const key = input.idempotencyKey;
  for (const field of ['missingRatesSeen', 'overrideMissingRates'] as const) {
    const said = input[field];
    if (said !== undefined && !(Array.isArray(said) && said.every((c) => typeof c === 'string'))) return err('invalid_input', { field, reason: 'the list of currencies you saw named' });
  }
  const sales = input.payoutSalesSeen as Partial<Record<string, unknown>> | null | undefined;
  if (sales !== undefined && !(typeof sales === 'object' && sales !== null && PAYOUT_FIGURES.every((f) => Number.isSafeInteger(sales[f])))) {
    return err('invalid_input', { field: 'payoutSalesSeen', reason: 'what you saw named: { events, amountMinor, others, othersAmountMinor }' });
  }
  if (input.overrideReason !== undefined && typeof input.overrideReason !== 'string') return err('invalid_input', { field: 'overrideReason' });
  // The run, its steps and the rates are read under the same lock as the seal they are the condition of.
  return ctx.store.tx(() => closeYearLocked(ctx, input, year, key));
}

const OPEN_DRAFTS_SETTING = 'closing.year_open_drafts';

/**
 * A record that waits on a day of a sealed year can never be booked again, so the year waits until each is booked or
 * dropped (`year_has_drafts`, naming each kind with its number and its oldest day), unless the company lets it close over
 * them (`closing.year_open_drafts` = allow). Which kinds count, and why the others do not: `yearDrafts.ts`.
 * Read at the seal, on both doors: the guided run's own point «Keine Entwürfe» can be set to not applicable.
 */
function draftsRefusal(ctx: WorkspaceContext, year: string): Result | null {
  if (getSetting<string>(ctx, OPEN_DRAFTS_SETTING) === 'allow') return null;
  const kinds = yearDraftKinds(ctx, fiscalYearBounds(year, fiscalYearStartOf(ctx)));
  if (kinds.length === 0) return null;
  return err('year_has_drafts', { year, period: year, count: kinds.reduce((n, k) => n + k.count, 0), kinds, setting: OPEN_DRAFTS_SETTING });
}

/** What waits for its payout does not hold the year: whoever closes says having seen number and sum. */
function payoutSalesRefusal(ctx: WorkspaceContext, input: CloseYearInput, year: string): Result | null {
  const now = yearPayoutSales(ctx, year);
  if (now === null) return null;
  const seen = input.payoutSalesSeen as Partial<YearPayoutSales> | undefined;
  if (seen !== undefined && PAYOUT_FIGURES.every((f) => seen[f] === now[f])) return null;
  return err('year_sales_wait_for_payout', {
    year, ...now, confirm: 'payoutSalesSeen', setting: OPEN_DRAFTS_SETTING,
    reason: 'their payout books them, in their own year: if it comes after the seal it is refused (period_locked). Book the payout first, or close with payoutSalesSeen',
  });
}

/** What stands against the seal while closing rates are missing, or null: the confirmation names every currency missing now. */
function ratesRefusal(ctx: WorkspaceContext, input: CloseYearInput, year: string, missing: YearMissingRates | null): Result | null {
  if (missing === null) return null;
  const field = missing.mode === 'warn' ? 'missingRatesSeen' : 'overrideMissingRates';
  const seen = Array.isArray(input[field]) ? (input[field] as unknown[]) : [];
  if (missing.mode === 'refuse' && input[field] !== undefined && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('human_only', { field, reason: 'only a person closes a year against the refusal' });
  }
  if (missing.currencies.every((c) => seen.includes(c))) return null;
  return err('year_rates_missing', { year, ...missing, confirm: field, setting: MISSING_RATES_SETTING });
}

/**
 * Before an agent's seal waits for a person: a proposal that names no missing currency, or that would override the
 * refusal, is refused now, so an approval never confirms what its card did not say.
 */
export function prevalidateCloseYear(ctx: WorkspaceContext, input: CloseYearInput): Result | undefined {
  if (input.overrideMissingRates !== undefined && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('human_only', { field: 'overrideMissingRates', reason: 'only a person closes a year against the refusal' });
  }
  const year = Number(input.year);
  if (!Number.isInteger(year) || year < 1000 || year > 9998 || yearSealedOf(ctx, String(year))) return undefined;
  return yearNotClosable(ctx, String(year)) ?? yearStepsHolding(ctx, String(year)) ?? draftsRefusal(ctx, String(year)) ?? payoutSalesRefusal(ctx, input, String(year)) ?? ratesRefusal(ctx, input, String(year), yearMissingRates(ctx, String(year))) ?? undefined;
}

function closeYearLocked(ctx: WorkspaceContext, input: CloseYearInput, year: string, key: string): Result {
  const seal = (): Result => hardCloseYear(ctx, { year, idempotencyKey: key });
  const close = (): Result => {
    const drafts = draftsRefusal(ctx, year);
    if (drafts !== null) return drafts;
    const waiting = payoutSalesRefusal(ctx, input, year);
    if (waiting !== null) return waiting;
    const missing = yearMissingRates(ctx, year);
    const refused = ratesRefusal(ctx, input, year, missing);
    if (refused !== null) return refused;
    const bank = evaluateValidation(ctx, BANK_BALANCE_ITEM_ID, fiscalYearBounds(year, fiscalYearStartOf(ctx)));
    const closed = seal();
    if (closed.ok) storeSealedBankAnswer(ctx, year, bank);
    if (!closed.ok || missing === null) return closed;
    const [id, at] = [ctx.ids.next('yearexc'), ctx.clock.now()];
    const reason = typeof input.overrideReason === 'string' && input.overrideReason.trim() !== '' ? input.overrideReason.trim() : null;
    ctx.store.db
      .prepare('INSERT INTO year_close_exception (id, workspace_id, year, mode, currencies, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, year, missing.mode, JSON.stringify(missing.currencies), reason, at, ctx.actor);
    ctx.audit.record({ entityKind: 'year_close_exception', entityId: id, action: missing.mode === 'refuse' ? 'override' : 'confirm', actor: ctx.actor, at });
    return closed;
  };

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'close_year');
  if (replayed !== undefined) return replayed;
  if (yearSealedOf(ctx, year)) return seal();
  // Before the run and the rates are asked: a year that cannot be sealed yet needs no other answer.
  const notYet = yearNotClosable(ctx, year);
  if (notYet !== null) return notYet;

  if (input.runId === undefined) {
    const open = ctx.store.db
      .prepare(
        `SELECT id FROM checklist_run
          WHERE workspace_id = ? AND template_id = ? AND period_label = ? AND status = 'open'
          ORDER BY created_at ASC LIMIT 1`,
      )
      .get(ctx.workspaceId, YEAR_CLOSE_TEMPLATE_ID, year) as { id: string } | undefined;
    if (open !== undefined) return err('year_close_in_progress', { year, fiscalYear: year, yearRunId: open.id });
    return yearStepsHolding(ctx, year) ?? close();
  }

  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.status === 'abandoned') return err('run_abandoned', { runId: run.id, reason: run.abandon_reason });
  if (run.template_id !== YEAR_CLOSE_TEMPLATE_ID) return err('run_not_year_close', { runId: run.id, templateId: run.template_id });
  const runYear = verbInputValueOf('year', periodOf(run));
  if (runYear !== year) return err('run_year_mismatch', { runId: run.id, runYear, year });
  const sealRow = deriveRun(ctx, run).items.find((i) => i.itemId === SEAL_ITEM_ID);
  if (sealRow === undefined) return err('not_found', { runId: run.id, itemId: SEAL_ITEM_ID });
  if (sealRow.blockedBy !== null) return err('prerequisite_open', { runId: run.id, itemId: SEAL_ITEM_ID, prerequisiteItemId: sealRow.blockedBy });
  return yearStepsHolding(ctx, year) ?? close();
}

/** An own step a close still waits for, with the period and the list it is answered in (null: no list started yet). */
interface HoldingStep {
  readonly itemId: string;
  readonly title: string;
  readonly period: string;
  readonly runId: string | null;
}

/**
 * §13: the company's own steps that still hold one period. A period without a list of its own is asked as the books have
 * it, so a step holds whether or not somebody started the list.
 */
function stepsHolding(ctx: WorkspaceContext, templateId: string, period: ChecklistPeriod): HoldingStep[] {
  // Most books have no such step: then nothing is derived.
  const holding = holdingStepIds(ctx, templateId, period);
  if (holding.size === 0) return [];
  const found = runRowFor(ctx, templateId, period);
  const run = found?.status === 'abandoned' ? undefined : found;
  const year = run !== undefined || templateId !== MONTH_CLOSE_TEMPLATE_ID ? undefined : yearCloseRunOverLastMonth(ctx, period);
  const view = run === undefined ? deriveUnstored(ctx, templateId, period, year) : deriveRun(ctx, run);
  return view.items.filter((i) => holding.has(i.itemId) && i.status === 'open').map((i) => ({ itemId: i.itemId, title: i.title, period: period.label, runId: run?.id ?? year?.id ?? null }));
}

const holdingRefusal = (period: string, steps: readonly HoldingStep[]): Err | null => (steps.length === 0 ? null : err('own_steps_open', { period, steps }));

export function monthStepsHolding(ctx: WorkspaceContext, label: string): Err | null {
  const month = monthBounds(label);
  return openForBookings(ctx, month) ? holdingRefusal(label, stepsHolding(ctx, MONTH_CLOSE_TEMPLATE_ID, month)) : null;
}

/** The month steps every month of a year still waits for, the closed months left out. */
function monthsHolding(ctx: WorkspaceContext, bounds: ChecklistPeriod): HoldingStep[] {
  const months = bookMonthsBetween(ctx, bounds).map(monthBounds).filter((month) => openForBookings(ctx, month));
  return months.flatMap((month) => stepsHolding(ctx, MONTH_CLOSE_TEMPLATE_ID, month));
}

/** A year closes its months with it: its seal waits for its own steps and for those of every month nobody closed. */
export function yearStepsHolding(ctx: WorkspaceContext, year: string): Err | null {
  const bounds = fiscalYearBounds(year, fiscalYearStartOf(ctx));
  return holdingRefusal(year, [...monthsHolding(ctx, bounds), ...stepsHolding(ctx, YEAR_CLOSE_TEMPLATE_ID, bounds)]);
}

/** A lock on a year shuts its months too, but it is no seal: it comes before the steps of the year (the general meeting) in the list itself. */
export function yearLockHolding(ctx: WorkspaceContext, year: string): Err | null {
  return holdingRefusal(year, monthsHolding(ctx, fiscalYearBounds(year, fiscalYearStartOf(ctx))));
}

export function checklistStart(ctx: WorkspaceContext, input: ChecklistStartInput): Result {
  const guard = reqStr(input.templateId, 'templateId') ?? reqStr(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.period !== undefined && input.period !== null && typeof input.period !== 'string') return err('invalid_input', { field: 'period' });
  if (input.restart !== undefined && typeof input.restart !== 'boolean') return err('invalid_input', { field: 'restart' });
  const key = input.idempotencyKey as string;
  const template = checklistTemplate(input.templateId);
  if (template === undefined) return err('unknown_template', { templateId: input.templateId, known: CHECKLIST_TEMPLATE_IDS });

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'checklist_start');
  if (replayed !== undefined) return replayed;

  const resolved = resolveChecklistPeriod(ctx, template.periodKind, input.period);
  // A book that filed no VAT this year nor the last (not registered, or not answered yet) has no VAT period: a rule's own
  // start has nothing to do, as before the books start, and is no daily failure.
  if (!resolved.ok && resolved.error === 'needs_vat_config' && !input.period && firingRuleOf(ctx, key) !== undefined) {
    return ok({ created: false, started: false, skipped: 'no_vat_method', templateId: template.templateId });
  }
  if (!resolved.ok) return resolved;
  const match = resolved;

  const existing = runRowFor(ctx, template.templateId, match);
  const restarts = existing?.status === 'abandoned' && ((input.restart === true && firingRuleOf(ctx, key) === undefined) || existing.abandon_reason === NO_FILING_PERIOD);
  if (existing !== undefined && !restarts) {
    return ok({ created: false, ...deriveRun(ctx, existing) });
  }

  // Beta launch P0.4a (spec §10.8 amendment): an AUTO-start, a rule firing with no period named, never
  // opens a period that predates these books (`booksStartOf`: the Stichtag or the day the workspace was
  // created, pulled earlier by the first posted entry, so hand back-posting keeps its reminder). Without it a company created on 30.09 met four overdue August
  // close items on day 0. The answer is `ok` with `started:false`, not a refusal: the rule did its job
  // (there is nothing to start yet), so the Verlauf keeps an ok row rather than a daily failure. A hand
  // start names its period and is never bounded.
  const periodNamed = typeof input.period === 'string' && input.period.length > 0;
  const firingRule = periodNamed ? undefined : firingRuleOf(ctx, key);
  if (firingRule !== undefined) {
    const booksStart = booksStartOf(ctx);
    // `vat.due_from`: a MWST period before it is not due in TILL, so no rule opens its run either.
    if (template.periodKind === 'vat_period' && endsBeforeVatDueFrom(ctx, match.periodEnd)) {
      return ok({ created: false, started: false, skipped: 'before_vat_due_from', templateId: template.templateId, period: match.label, periodEnd: match.periodEnd });
    }
    if (periodPredatesBooks(match.periodEnd, booksStart)) {
      return ok({
        created: false,
        started: false,
        skipped: 'before_books_start',
        templateId: template.templateId,
        period: match.label,
        periodEnd: match.periodEnd,
        booksStart: booksStart.date,
        booksStartSource: booksStart.source,
      });
    }
  }

  // Spec §10.6: the last fiscal month of a year that carries a live `year_close` run is not started
  // (the year's item 4 covers the months and item 19 is the December lock). The auto-start rule
  // makes this same call, so its silence and this refusal are one mechanism; a December run that
  // already exists is returned above, never refused.
  if (template.periodKind === 'month') {
    const yearRun = yearCloseRunOverLastMonth(ctx, match);
    if (yearRun !== undefined) {
      return err('year_close_in_progress', { period: match.label, fiscalYear: yearRun.period_label, yearRunId: yearRun.id });
    }
  }

  // One live run per first day: the run of a period that is not filed any more gives its place up. Not while a person's word stands on
  // it that its return was handed in: that word keeps the period (`recordFilingRhythm`) until it is taken back on that run.
  const old = ctx.store.db
    .prepare(
      `SELECT r.id, r.period_label AS label, i.status AS handedIn FROM checklist_run r
         LEFT JOIN checklist_run_item i ON i.run_id = r.id AND i.workspace_id = r.workspace_id AND i.item_id = 'eportal_filed'
        WHERE r.workspace_id = ? AND r.template_id = 'vat_period' AND r.template_id = ? AND r.period_start = ? AND r.period_label <> ? AND r.status <> 'abandoned'`,
    )
    .get(ctx.workspaceId, template.templateId, match.periodStart, match.label) as { id: string; label: string; handedIn: string | null } | undefined;
  if (old?.handedIn === 'done') {
    // A rule's own start does its job by waiting, as before the books start.
    if (firingRule !== undefined) return ok({ created: false, started: false, skipped: 'handed_in', templateId: template.templateId, period: match.label, handedInPeriod: old.label, runId: old.id });
    return err('period_filed', { period: old.label, runId: old.id });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_start', () => {
    const now = ctx.clock.now();
    const runId = ctx.ids.next('chkrun');
    // Spec §10.8: a run the seeded daily rule started records the RULE ID as its creator, so nobody
    // reads that they started a run they did not. The fire path derives its idempotency key from the
    // rule id (`auto:<ruleId>:<digest>`), and that key is the smallest seam there is: no column, no
    // change to the fire path. A key naming a rule this workspace does not carry is not provenance.
    const createdBy = firingRuleOf(ctx, key) ?? ctx.actor;
    if (old !== undefined) {
      ctx.store.db
        .prepare(`UPDATE checklist_run SET status = 'abandoned', abandoned_at = ?, abandoned_by = ?, abandon_reason = ? WHERE id = ? AND workspace_id = ?`)
        .run(now, ctx.actor, NO_FILING_PERIOD, old.id, ctx.workspaceId);
      ctx.audit.record({ entityKind: 'checklist_run', entityId: old.id, action: 'cancel', actor: ctx.actor, at: now });
    }
    ctx.store.db
      .prepare(
        `INSERT INTO checklist_run (id, workspace_id, template_id, period_label, period_start, period_end, status, created_by, created_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(runId, ctx.workspaceId, template.templateId, match.label, match.periodStart, match.periodEnd, createdBy, key, now);
    const due = resolveDueDates(template.items, match.periodEnd, template.periodKind, vatDueRuleOf(ctx));
    const insert = ctx.store.db.prepare(
      `INSERT INTO checklist_run_item (id, workspace_id, run_id, item_id, position, owner_kind, due_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    );
    template.items.forEach((item, i) => {
      insert.run(ctx.ids.next('chkitem'), ctx.workspaceId, runId, item.itemId, i + 1, item.ownerKind, due.get(item.itemId) ?? null, now, now);
    });
    for (const own of ownStepsFor(ctx, template.templateId, match)) insertOwnItem(ctx, { id: runId, period_end: match.periodEnd }, own, now);
    ctx.audit.record({ entityKind: 'checklist_run', entityId: runId, action: 'create', actor: ctx.actor, at: now });
    const row = loadRun(ctx, runId) as RunRow;
    return ok({ created: true, ...deriveRun(ctx, row) });
  });
}

// --- checklist_get / checklist_list -------------------------------------------------------------

export function checklistGet(ctx: WorkspaceContext, input: { runId: unknown; status?: unknown; savedViewId?: string }): Result {
  const guard = reqStr(input.runId, 'runId');
  if (guard) return guard;
  const viewed = applySavedView(ctx, 'checklist_run_item', input);
  if (!viewed.ok) return viewed;
  const { status } = viewed.filter;
  if (status !== undefined && !(CHECKLIST_DERIVED_ITEM_STATUSES as readonly unknown[]).includes(status)) return err('invalid_input', { field: 'status', expected: CHECKLIST_DERIVED_ITEM_STATUSES });
  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  const view = deriveRun(ctx, run);
  return ok({ ...view, items: status === undefined ? view.items : view.items.filter((i) => i.status === status) });
}

export interface ChecklistListInput {
  templateId?: unknown;
  status?: unknown;
}

export function checklistList(ctx: WorkspaceContext, input: ChecklistListInput = {}): Result {
  if (input.templateId !== undefined && typeof input.templateId !== 'string') return err('invalid_input', { field: 'templateId' });
  if (input.status !== undefined && !(CHECKLIST_RUN_STATUSES as readonly string[]).includes(input.status as string)) {
    return err('invalid_input', { field: 'status', expected: CHECKLIST_RUN_STATUSES });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM checklist_run WHERE workspace_id = ? ${input.templateId === undefined ? '' : 'AND template_id = ?'}
        ORDER BY period_start DESC, created_at DESC`,
    )
    .all(...(input.templateId === undefined ? [ctx.workspaceId] : [ctx.workspaceId, input.templateId])) as RunRow[];
  const runs = rows
    .map((row) => {
      const view = deriveRun(ctx, row);
      return {
        runId: view.runId,
        templateId: view.templateId,
        templateLabel: view.templateLabel,
        kind: view.kind,
        periodKind: view.periodKind,
        periodLabel: view.periodLabel,
        periodStart: view.periodStart,
        periodEnd: view.periodEnd,
        status: view.status,
        nextItemId: view.nextItemId,
        openCount: view.openCount,
        doneCount: view.doneCount,
        skippedCount: view.skippedCount,
        excludedCount: view.excludedCount,
        itemCount: view.itemCount,
        createdBy: view.createdBy,
        createdAt: view.createdAt,
        abandonedAt: view.abandonedAt,
      };
    })
    .filter((r) => input.status === undefined || r.status === input.status);
  // Open first, then done, then abandoned; newest period first within a group (row 10.1).
  const order: Record<string, number> = { open: 0, done: 1, abandoned: 2 };
  runs.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.periodStart.localeCompare(a.periodStart));
  return ok({ runs });
}

// --- checklist_item_complete ---------------------------------------------------------------------

export interface ChecklistItemCompleteInput {
  runId: unknown;
  itemId: unknown;
  evidence?: unknown;
  idempotencyKey: unknown;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function itemOf(view: ChecklistRunView, itemId: string): ChecklistItemView | undefined {
  return view.items.find((i) => i.itemId === itemId);
}

function liveSignoffFor(ctx: WorkspaceContext, runItemId: string): SignoffRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT * FROM checklist_signoff WHERE workspace_id = ? AND run_item_id = ? AND voided_at IS NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, runItemId) as SignoffRow | undefined;
}

function voidSignoff(ctx: WorkspaceContext, signoffId: string, reason: string, now: string): void {
  ctx.store.db
    .prepare('UPDATE checklist_signoff SET voided_at = ?, void_reason = ? WHERE id = ? AND workspace_id = ? AND voided_at IS NULL')
    .run(now, reason, signoffId, ctx.workspaceId);
}

function insertSignoff(
  ctx: WorkspaceContext,
  run: RunRow,
  runItemId: string,
  kind: ChecklistSignoffKind,
  evidenceRef: string,
  hash: string | null,
  now: string,
): string {
  const id = ctx.ids.next('chksign');
  ctx.store.db
    .prepare(
      `INSERT INTO checklist_signoff (id, workspace_id, run_id, run_item_id, kind, actor, evidence_ref, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, run.id, runItemId, kind, ctx.actor, evidenceRef, hash, now);
  return id;
}

function markDone(
  ctx: WorkspaceContext,
  runItemId: string,
  key: string,
  evidence: { kind: string; ref: string; hash: string | null },
  now: string,
): void {
  ctx.store.db
    .prepare(
      `UPDATE checklist_run_item
          SET status = 'done', completed_by = ?, completed_at = ?, completed_key = ?,
              evidence_kind = ?, evidence_ref = ?, evidence_hash = ?,
              skip_reason = NULL, skipped_by = NULL, skipped_at = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(ctx.actor, now, key, evidence.kind, evidence.ref, evidence.hash, now, runItemId, ctx.workspaceId);
}

/** The row as it was before anybody did anything on it. */
function openAgain(ctx: WorkspaceContext, runItemId: string, now: string): void {
  ctx.store.db
    .prepare(
      `UPDATE checklist_run_item
          SET status = 'open', completed_by = NULL, completed_at = NULL, completed_key = NULL,
              evidence_kind = NULL, evidence_ref = NULL, evidence_hash = NULL,
              skip_reason = NULL, skipped_by = NULL, skipped_at = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(now, runItemId, ctx.workspaceId);
}

/**
 * The items a choice governs that are already done and are a posting or a sign-off: re-answering
 * would exclude a row whose artefact or attestation stands (spec §10.1 `choice_locked`).
 */
function governedDoneItems(view: ChecklistRunView, template: ChecklistTemplate, choiceItemId: string): string[] {
  const governed = new Set(template.items.filter((i) => i.includedWhen?.itemId === choiceItemId).map((i) => i.itemId));
  return view.items
    .filter((i) => governed.has(i.itemId) && i.status === 'done')
    .filter((i) => i.evidenceKind === 'posting' || i.evidenceKind === 'signoff' || i.evidenceKind === 'filed_attestation')
    .map((i) => i.itemId);
}

/**
 * Complete one item. The evidence a verb or preview item carries is what the engine computed by
 * re-running the read; a sign-off item records an append-only sign-off; a choice stores its answer;
 * a check or posting item cannot be completed by hand.
 */
export function checklistItemComplete(ctx: WorkspaceContext, input: ChecklistItemCompleteInput): Result {
  const guard = reqStr(input.runId, 'runId') ?? reqStr(input.itemId, 'itemId') ?? reqStr(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'checklist_item_complete');
  if (replayed !== undefined) return replayed;

  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  const ended = endedRefusal(ctx, run);
  if (ended !== null) return ended;
  const view = deriveRun(ctx, run);
  const item = itemOf(view, input.itemId as string);
  if (item === undefined) return err('not_found', { runId: run.id, itemId: input.itemId });
  // Critic N3 (claude/rmap-land, coordinator ruling): an item the template gives to a HUMAN owner (the
  // G22 sign-offs `abstimmung_reviewed`, `settlement_booked`, a `validation_acknowledged`, every other
  // human step) is recorded by a person. A governed seat (the agent, a plugin call, an agent member) is
  // refused `needs_a_person` before anything is read or written; it may still PROPOSE the step through a
  // dial-governed Vorschlag, which a person approves and which replays as that person. Agent- and
  // system-owned items stay free.
  if (item.ownerKind === 'human' && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('capability_forbidden', { reason: 'needs_a_person', runId: run.id, itemId: item.itemId, ownerKind: item.ownerKind });
  }
  const fullTemplate = templateOf(ctx, run);
  const template = fullTemplate.items.find((i) => i.itemId === item.itemId) as ChecklistTemplateItem;
  const evidence = (input.evidence ?? {}) as { kind?: unknown; ref?: unknown; reason?: unknown };
  const suppliedRef = typeof evidence.ref === 'string' && evidence.ref.length > 0 ? evidence.ref : null;

  if (item.itemId === BANK_BALANCE_TYPED_ITEM_ID) return bankFiguresSaid(ctx, run, item, key, suppliedRef);
  if (item.status === 'excluded') {
    return err('item_excluded', { itemId: item.itemId, excludedBy: item.excludedBy });
  }
  if (template.evidenceKind === 'check') {
    return err('check_item_live', { itemId: item.itemId, check: template.check, passed: item.checkResult?.passed ?? null });
  }
  if (template.evidenceKind === 'posting') {
    return err('check_item_live', { itemId: item.itemId, probe: template.probe, verb: template.verb, found: item.probeResult?.found ?? null, reason: item.probeResult?.reason ?? null });
  }

  // A choice may be re-answered while nothing it governs stands; it is not gated by prerequisites
  // or by its own done state (a derived answer is exactly what a human overrules).
  if (template.evidenceKind === 'choice') {
    const options = template.options ?? [];
    if (evidence.kind !== 'choice' || suppliedRef === null || !options.some((o) => o.id === suppliedRef)) {
      return err('invalid_choice', { itemId: item.itemId, supplied: suppliedRef, options: options.map((o) => o.id) });
    }
    if (item.choice?.source === 'human' && item.choice.optionId === suppliedRef) {
      return ok({ runId: run.id, itemId: item.itemId, alreadyDone: true, item });
    }
    if (item.choice !== null && item.choice.optionId !== suppliedRef) {
      const locked = governedDoneItems(view, fullTemplate, item.itemId);
      if (locked.length > 0) return err('choice_locked', { itemId: item.itemId, current: item.choice.optionId, supplied: suppliedRef, lockedBy: locked });
    }
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_item_complete', () => {
      const now = ctx.clock.now();
      markDone(ctx, item.runItemId, key, { kind: 'choice', ref: `${CHOICE_REF_PREFIX}${suppliedRef}`, hash: null }, now);
      const fresh = deriveRun(ctx, loadRun(ctx, run.id) as RunRow);
      ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'complete', actor: ctx.actor, at: now });
      return ok({ runId: run.id, itemId: item.itemId, alreadyDone: false, item: itemOf(fresh, item.itemId) as ChecklistItemView });
    });
  }

  if (item.blockedBy !== null) {
    return err('prerequisite_open', { itemId: item.itemId, prerequisiteItemId: item.blockedBy });
  }
  if (item.status === 'done') {
    // A live attestation is refused, never overwritten (plan finding 7): a second date or a second
    // actor on the ePortal step must reopen first. The same date by the same actor is a replay.
    if ((template.evidenceKind === 'filed_attestation' || template.signoffKind === 'gv_attestation') && item.signoff !== null) {
      const same = suppliedRef === item.signoff.evidenceRef && item.signoff.actor === ctx.actor;
      if (!same) {
        return err('already_attested', { itemId: item.itemId, attestedOn: item.signoff.evidenceRef, actor: item.signoff.actor, signoffId: item.signoff.signoffId });
      }
    }
    return ok({ runId: run.id, itemId: item.itemId, alreadyDone: true, item });
  }
  // V7 (23.12.2026): nobody has filed on a day that has not come, by the book's own calendar. Asked before the key is
  // taken: the answer changes with the day, so a proposal refused too early can be approved once its day is there.
  if (template.evidenceKind === 'filed_attestation' && evidence.kind === 'filed_attestation' && suppliedRef !== null && ISO_DAY.test(suppliedRef)) {
    const today = bookToday(ctx);
    if (suppliedRef > today) return err('attestation_in_future', { itemId: item.itemId, attestedOn: suppliedRef, today });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_item_complete', () => {
    const now = ctx.clock.now();
    const period = periodOf(run);
    const memo = readMemoOf(ctx, fullTemplate, period);
    const finish = (): Result => {
      const fresh = deriveRun(ctx, loadRun(ctx, run.id) as RunRow);
      ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'complete', actor: ctx.actor, at: now });
      return ok({ runId: run.id, itemId: item.itemId, alreadyDone: false, item: itemOf(fresh, item.itemId) as ChecklistItemView });
    };

    if (template.evidenceKind === 'verb_result' || template.evidenceKind === 'preview') {
      const live = verbEvidenceOf(ctx, template.verb, period, memo);
      if (!live.ok) {
        // A refused read on a preview is `read_refused` (the row shows the refusal); on the D127 verb
        // items the return's own code is passed through unchanged.
        return template.evidenceKind === 'preview'
          ? err('read_refused', { itemId: item.itemId, verb: template.verb, refusal: live.error, ...(live.details ?? {}) })
          : err(live.error, { itemId: item.itemId, verb: template.verb });
      }
      const ref = live.ref;
      if (suppliedRef !== null && suppliedRef !== ref && !(template.evidenceKind === 'verb_result' && suppliedRef === `vat_return:${live.hash}`)) {
        return err('evidence_mismatch', { itemId: item.itemId, supplied: suppliedRef, expected: ref });
      }
      markDone(ctx, item.runItemId, key, { kind: template.evidenceKind, ref, hash: live.hash }, now);
      return finish();
    }

    if (template.evidenceKind === 'validation') {
      const result = item.validationResult;
      if (template.severity !== 'warn' || result === null || result.result !== 'fail') {
        return err('check_not_passed', { itemId: item.itemId, validation: template.validation, severity: template.severity ?? null, result });
      }
      // D204: the acknowledgement is the person's act (actor and time on the sign-off row); a reason is
      // optional and is stored as the sign-off's ref when given, an empty ref otherwise.
      const reason = suppliedRef ?? (typeof evidence.reason === 'string' && evidence.reason.trim().length > 0 ? evidence.reason.trim() : '');
      if (evidence.kind !== 'signoff') {
        return err('evidence_required', { itemId: item.itemId, validation: template.validation, expected: 'evidence {kind: "signoff", ref?: <note>}' });
      }
      const existing = liveSignoffFor(ctx, item.runItemId);
      if (existing !== undefined && existing.hash !== result.hash) voidSignoff(ctx, existing.id, 'hash_changed', now);
      const signoffId = insertSignoff(ctx, run, item.runItemId, 'validation_acknowledged', reason, result.hash, now);
      markDone(ctx, item.runItemId, key, { kind: 'signoff', ref: reason, hash: result.hash }, now);
      return ok({ ...(finish() as Record<string, unknown>), signoffId });
    }

    if (template.evidenceKind === 'filed_attestation' || template.signoffKind === 'gv_attestation') {
      const kind: ChecklistSignoffKind = template.signoffKind === 'gv_attestation' ? 'gv_attestation' : 'filed_attestation';
      const date = suppliedRef;
      if (evidence.kind !== kind || date === null || !ISO_DAY.test(date)) {
        return err('evidence_required', { itemId: item.itemId, evidenceKind: kind, expected: 'YYYY-MM-DD' });
      }
      const existing = liveSignoffFor(ctx, item.runItemId);
      if (existing !== undefined) {
        // The stored ref is the date, or `date:reason` on a GV attestation that predates the sign-off.
        const sameDate = existing.evidence_ref === date || existing.evidence_ref.startsWith(`${date}:`);
        if (!sameDate || existing.actor !== ctx.actor) {
          return err('already_attested', { itemId: item.itemId, attestedOn: existing.evidence_ref, actor: existing.actor, signoffId: existing.id });
        }
        // The same date by the same actor: a replay while the attestation stands, or a REFRESH of a
        // hash-bound one the anchor has moved away from (the row reads stale, so this branch is
        // reached): the stale row is voided `hash_changed` and re-inserted, as `statements_signoff` does.
        if (kind === 'filed_attestation' || existing.hash === memo.anchor.hash) {
          return ok({ runId: run.id, itemId: item.itemId, alreadyDone: true, item });
        }
        voidSignoff(ctx, existing.id, 'hash_changed', now);
      }
      if (kind === 'filed_attestation') {
        const exportItem = view.items.find((i) => i.itemId === template.prerequisiteItemId);
        const exportedAtInstant = exportItem?.completedAt ?? null;
        const exportedAt = exportedAtInstant !== null ? bookDayOf(ctx, exportedAtInstant) : null;
        if (exportedAt !== null && date < exportedAt) {
          return err('attestation_before_export', { itemId: item.itemId, attestedOn: date, exportedAt });
        }
        const signoffId = insertSignoff(ctx, run, item.runItemId, kind, date, null, now);
        markDone(ctx, item.runItemId, key, { kind, ref: date, hash: null }, now);
        return ok({ ...(finish() as Record<string, unknown>), signoffId });
      }
      // gv_attestation (spec §10.1): a date before the statements sign-off is a WARN, never a refusal (a
      // cutover workspace closes a year whose GV already happened); D204: its reason is optional. Bound
      // to the anchor like every acknowledgement.
      const statementsItem = view.items.find((i) => i.signoffKind === 'statements_signoff');
      const signedAtInstant = statementsItem?.signoff?.createdAt;
      const signedAt = signedAtInstant !== undefined ? bookDayOf(ctx, signedAtInstant) : null;
      const reason = typeof evidence.reason === 'string' && evidence.reason.trim().length > 0 ? evidence.reason.trim() : null;
      const ref = reason === null ? date : `${date}:${reason}`;
      storeLateItem(ctx, run, item, now);
      const signoffId = insertSignoff(ctx, run, item.runItemId, kind, ref, memo.anchor.hash, now);
      markDone(ctx, item.runItemId, key, { kind, ref, hash: memo.anchor.hash }, now);
      return ok({ ...(finish() as Record<string, unknown>), signoffId, warnedBeforeStatements: signedAt !== null && date < signedAt });
    }

    // signoff: the bridge review (hash-bound, precondition-gated), the statements sign-off
    // (anchor-bound) or the settlement (reference required).
    const kind = template.signoffKind ?? 'settlement_booked';
    if (template.precondition !== undefined && item.preconditionResult?.passed !== true) {
      return err('check_not_passed', { itemId: item.itemId, check: template.precondition, result: item.preconditionResult });
    }
    if (template.requiresEvidenceRef === true && suppliedRef === null) {
      return err('evidence_required', { itemId: item.itemId, evidenceKind: 'signoff', expected: 'a reference the sign-off names (a bank transaction, a journal entry)' });
    }
    // The statements sign-off is the input the post-tier dial rule keys on (spec §10.1): the engine
    // refuses the other spelling, so a governed sign-off cannot be recorded under an ungoverned name.
    if (kind === 'statements_signoff' && evidence.kind !== 'statements_signoff') {
      return err('evidence_required', { itemId: item.itemId, evidenceKind: 'statements_signoff', expected: 'evidence {kind: "statements_signoff"}' });
    }
    let hash: string | null = null;
    if (kind === 'abstimmung_reviewed' || kind === 'statements_signoff') {
      if (!memo.anchor.ok || memo.anchor.hash === null) return err(memo.anchor.error ?? 'needs_vat_config', { itemId: item.itemId, anchor: memo.anchor.kind });
      hash = memo.anchor.hash;
      const existing = liveSignoffFor(ctx, item.runItemId);
      if (existing !== undefined && existing.hash !== hash) voidSignoff(ctx, existing.id, 'hash_changed', now);
    }
    const ref = suppliedRef ?? (hash === null ? `signoff:${kind}` : `${memo.anchor.kind}:${hash}`);
    const signoffId = insertSignoff(ctx, run, item.runItemId, kind, ref, hash, now);
    markDone(ctx, item.runItemId, key, { kind: 'signoff', ref, hash }, now);
    return ok({ ...(finish() as Record<string, unknown>), signoffId });
  });
}

/**
 * The figures of the bank, line by line (§12.3). What stands is read, merged and written in one transaction, so two people on
 * two lines both survive. A refusal writes nothing and binds no key.
 */
function bankFiguresSaid(ctx: WorkspaceContext, run: RunRow, item: ChecklistItemView, key: string, ref: string | null): Result {
  if (ref === null) return err('evidence_required', { itemId: item.itemId, evidenceKind: 'signoff', expected: 'one line or several, like 1020 CHF 5000.00' });
  return ctx.store.tx(() => {
    if (yearSealedOf(ctx, run.period_label)) return err('year_already_closed', { runId: run.id, itemId: item.itemId, period: run.period_label });
    const said = sayBankFigures(ctx, periodOf(run), ref);
    if (!said.ok) return said;
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_item_complete', () => {
      // Remembered too: a late retry of this key must not write over what somebody typed since.
      if (said.unchanged === true) return ok({ runId: run.id, itemId: item.itemId, alreadyDone: true, item: itemOf(deriveRun(ctx, run), item.itemId) });
      const now = ctx.clock.now();
      const text = said.text as string;
      const live = liveSignoffFor(ctx, item.runItemId);
      if (live !== undefined) voidSignoff(ctx, live.id, text === '' ? LINES_EMPTIED : LINE_UPDATED, now);
      const signoffId = text === '' ? null : insertSignoff(ctx, run, item.runItemId, 'validation_acknowledged', text, null, now);
      if (text === '') openAgain(ctx, item.runItemId, now);
      else markDone(ctx, item.runItemId, key, { kind: 'signoff', ref: text, hash: null }, now);
      ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'complete', actor: ctx.actor, at: now });
      const fresh = deriveRun(ctx, run);
      return ok({ runId: run.id, itemId: item.itemId, alreadyDone: false, item: itemOf(fresh, item.itemId) as ChecklistItemView, signoffId });
    });
  });
}

// --- checklist_item_skip / checklist_item_reopen ------------------------------------------------

export interface ChecklistItemSkipInput {
  runId: unknown;
  itemId: unknown;
  reason: unknown;
  idempotencyKey: unknown;
}

export function checklistItemSkip(ctx: WorkspaceContext, input: ChecklistItemSkipInput): Result {
  const guard = reqStr(input.runId, 'runId') ?? reqStr(input.itemId, 'itemId') ?? reqStr(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'checklist_item_skip');
  if (replayed !== undefined) return replayed;
  // D204: "Nicht zutreffend" needs no reason; who and when are kept on the item and in the audit row.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  const ended = endedRefusal(ctx, run);
  if (ended !== null) return ended;
  const view = deriveRun(ctx, run);
  const item = itemOf(view, input.itemId as string);
  if (item === undefined) return err('not_found', { runId: run.id, itemId: input.itemId });
  if (item.status === 'excluded') return err('item_excluded', { itemId: item.itemId, excludedBy: item.excludedBy });
  if (item.undeletable) return err('undeletable', { itemId: item.itemId });
  if (isBankRow(item.itemId) && item.status !== 'open' && yearSealedOf(ctx, run.period_label)) {
    return err('year_already_closed', { runId: run.id, itemId: item.itemId, period: run.period_label });
  }
  if (item.status === 'skipped' && item.skipReason === reason) {
    return ok({ runId: run.id, itemId: item.itemId, alreadySkipped: true, item });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_item_skip', () => {
    const now = ctx.clock.now();
    storeLateItem(ctx, run, item, now);
    const existing = liveSignoffFor(ctx, item.runItemId);
    if (existing !== undefined) voidSignoff(ctx, existing.id, 'skipped', now);
    ctx.store.db
      .prepare(
        `UPDATE checklist_run_item
            SET status = 'skipped', skip_reason = ?, skipped_by = ?, skipped_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(reason, ctx.actor, now, now, item.runItemId, ctx.workspaceId);
    ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'skip', actor: ctx.actor, at: now });
    const fresh = deriveRun(ctx, loadRun(ctx, run.id) as RunRow);
    return ok({ runId: run.id, itemId: item.itemId, alreadySkipped: false, item: itemOf(fresh, item.itemId) as ChecklistItemView });
  });
}

export interface ChecklistItemReopenInput {
  runId: unknown;
  itemId: unknown;
  idempotencyKey: unknown;
}

export function checklistItemReopen(ctx: WorkspaceContext, input: ChecklistItemReopenInput): Result {
  const guard = reqStr(input.runId, 'runId') ?? reqStr(input.itemId, 'itemId') ?? reqStr(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'checklist_item_reopen');
  if (replayed !== undefined) return replayed;
  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  // An answer given can be taken back on the run of a period that is not filed any more too, a word that it was handed in above all.
  if (run.status === 'abandoned') return endedRefusal(ctx, run) as Result;
  const view = deriveRun(ctx, run);
  const item = itemOf(view, input.itemId as string);
  if (item === undefined) return err('not_found', { runId: run.id, itemId: input.itemId });
  if ((item.evidenceKind === 'check' || item.evidenceKind === 'posting') && item.storedStatus !== 'skipped') {
    return err('check_item_live', { itemId: item.itemId, check: item.check, probe: item.probe, passed: item.checkResult?.passed ?? item.probeResult?.found ?? null });
  }
  if (item.evidenceKind === 'choice' && item.choice?.source === 'human') {
    // Clearing a human answer falls back to the derived one (or to open), which may exclude rows
    // whose artefact stands: the same lock as re-answering (spec §10.1 `choice_locked`).
    const locked = governedDoneItems(view, templateOf(ctx, run), item.itemId);
    if (locked.length > 0) return err('choice_locked', { itemId: item.itemId, current: item.choice.optionId, lockedBy: locked });
  }
  if (isBankRow(item.itemId) && yearSealedOf(ctx, run.period_label)) {
    return err('year_already_closed', { runId: run.id, itemId: item.itemId, period: run.period_label });
  }
  if (item.storedStatus === 'open' && item.signoff === null) {
    return ok({ runId: run.id, itemId: item.itemId, alreadyOpen: true, item });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_item_reopen', () => {
    const now = ctx.clock.now();
    const existing = liveSignoffFor(ctx, item.runItemId);
    let voidedSignoffId: string | null = null;
    if (existing !== undefined) {
      voidSignoff(ctx, existing.id, 'reopened', now);
      voidedSignoffId = existing.id;
    }
    openAgain(ctx, item.runItemId, now);
    ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'reopen', actor: ctx.actor, at: now });
    const fresh = deriveRun(ctx, loadRun(ctx, run.id) as RunRow);
    return ok({ runId: run.id, itemId: item.itemId, alreadyOpen: false, voidedSignoffId, item: itemOf(fresh, item.itemId) as ChecklistItemView });
  });
}

// --- checklist_abandon ---------------------------------------------------------------------------

export interface ChecklistAbandonInput {
  runId: unknown;
  reason: unknown;
  idempotencyKey: unknown;
}

/** The last month of a year whose closing runs gets no second list (§10.6): what the abandoned one asked, the year's list asks now. */
function carryLastMonthIntoYear(ctx: WorkspaceContext, month: RunRow, now: string): void {
  const year = yearCloseRunOverLastMonth(ctx, periodOf(month));
  if (year === undefined) return;
  const view = deriveRun(ctx, year);
  if (view.status !== 'open') return;
  for (const own of ownStepsFor(ctx, YEAR_CLOSE_TEMPLATE_ID, periodOf(year))) {
    if (!view.items.some((i) => i.itemId === own.stepId)) insertOwnItem(ctx, year, own, now);
  }
}

export function checklistAbandon(ctx: WorkspaceContext, input: ChecklistAbandonInput): Result {
  const guard = reqStr(input.runId, 'runId') ?? reqStr(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'checklist_abandon');
  if (replayed !== undefined) return replayed;
  // D204: abandoning needs no reason; a given one is kept on the run.
  const abandonReason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  if (abandonReason === NO_FILING_PERIOD) return err('invalid_input', { field: 'reason', reserved: NO_FILING_PERIOD });
  const run = loadRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.status === 'abandoned') return ok({ alreadyAbandoned: true, ...deriveRun(ctx, run) });

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'checklist_abandon', () => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(`UPDATE checklist_run SET status = 'abandoned', abandoned_at = ?, abandoned_by = ?, abandon_reason = ? WHERE id = ? AND workspace_id = ?`)
      .run(now, ctx.actor, abandonReason, run.id, ctx.workspaceId);
    ctx.audit.record({ entityKind: 'checklist_run', entityId: run.id, action: 'cancel', actor: ctx.actor, at: now });
    if (run.template_id === MONTH_CLOSE_TEMPLATE_ID) carryLastMonthIntoYear(ctx, run, now);
    return ok({ alreadyAbandoned: false, ...deriveRun(ctx, loadRun(ctx, run.id) as RunRow) });
  });
}
