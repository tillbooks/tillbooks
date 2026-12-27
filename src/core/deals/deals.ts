/**
 * C01, leads & deals: the pre-financial pipeline spine between C00's contacts and the documents
 * A10/C02 turn money into.
 *
 * A DEAL NEVER TOUCHES THE JOURNAL. Its value is an estimate, not a ledger row: this module imports
 * neither `postEntry` nor `recordPayment` (asserted by test), and the only money math it performs
 * is the read-time weighting over an integer base that §H-FX froze at capture. Revenue exists when
 * A11 issues an invoice, not when a card changes column (P3 satisfied by having nothing to post).
 *
 * THE §H-FX TRIO IS FROZEN AT CAPTURE. `value_minor` (txn), `value_base_minor` (workspace base) and
 * `fx_rate` are derived ONCE, through `resolveFxRate` and `convertMinor` (the same resolver every
 * money verb prices through), when the deal is created or its value/currency is patched. A later
 * rate change never rewrites a row, so C03's cross-currency roll-up sums figures that were all
 * computed the same way (spec §4).
 *
 * STATUS HAS ONE DOOR. `moveDeal` moves freely between OPEN stages and refuses an outcome-flagged
 * one; `markDeal` is the only writer of `status` and performs the terminal move itself (and the
 * reopen, `open` being a legal target so a misclick is corrected by writing the row again). That
 * split is what keeps the automation registry honest: `deal.stage_changed` rides `deals_move`,
 * `deal.won`/`deal.lost` ride `deals_mark` through the result-path null-collapse.
 *
 * EVERY DEAL EVENT LANDS ON THE CONTACT TIMELINE through C00's `logActivity` (OP5): create, stage
 * move, win/lose, reopen, conversion. One seam, one stream, no parallel history (spec §2).
 */

import { holdsTyped } from '../search/sqlFold.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readContact, resolveMergeChain } from '../sales/contact.js';
import { logActivity } from '../sales/contactActivity.js';
import { applySavedView } from '../customization/views.js';
import { resolveFxRate } from '../fx/rates.js';
import { convertMinor, formatRate, RATE_ONE, isCurrencyCode } from '../fx/rateMath.js';
import { isDealStatus } from './enums.js';
import {
  ensureDefaultPipeline,
  firstOpenStage,
  listStages,
  mapPipeline,
  mapStage,
  outcomeStage,
  readPipeline,
  readStage,
} from './pipelines.js';
import type { PipelineRow, StageRow } from './pipelines.js';
import { buildQuoteInput, QUOTE_CREATE_TOOL, quoteIdOf } from './quoteSeam.js';
import { getSetting } from '../settings/index.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { refuseWrongVatDirection } from '../sales/lineGuards.js';
import { chargedPrice } from '../sales/chargedPrice.js';

/**
 * D235 W0 (US-C01.6): the VAT code a deal's seed line carries in a VAT-registered book: the default of the
 * account `invoices.default_revenue_account` names (the account a line without an item books). None when the
 * book is not registered (it seeds as before) or the account has no default; then the quote stays a draft and
 * its send answers `needs_tax_code`, so nothing leaves at 0 %.
 */
function seedTaxCode(ctx: WorkspaceContext, now: string): string | null {
  // The book's day (critic r1 F5 on sales-book-day): the day `quotes_send` judges registration on, never the UTC day,
  // of the act's own instant (critic r2 R2-2): the quote it seeds is created on the same instant.
  if (!vatRegisteredOn(ctx, bookToday(ctx, now))) return null;
  const number = getSetting<string>(ctx, 'invoices.default_revenue_account');
  const row = ctx.store.db
    .prepare('SELECT vat_code_default FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { vat_code_default: string | null } | undefined;
  return row?.vat_code_default ?? null;
}
import { idempotentWrite } from './memo.js';
import {
  validateDealMore,
  writeDealMore,
  moreOf,
  dealSourceList,
  activityTypes,
  resolveActivityType,
  leadsOn,
  ensureLeadInbox,
  crossPipelineTarget,
  idleOf,
  isUnweighted,
  rotDaysByStage,
} from './dealsW5.js';
import type { DealMoreInput } from './dealsW5.js';
import { recordDealHistory, refuseLostReason, lostReasonList, contactLifecycle, normaliseLabels, labelsOf, nextTaskOf, timelineOf, chainOf, dealsCsv } from './dealsW3.js';
import { bookDayOf, bookToday } from '../time/day.js';
import { lineGross } from '../sales/lineAmount.js';

/** The dispatch hand the api layer passes in, so a delegated verb's own gate is re-checked live. */
export type DealInvoker = (
  tool: string,
  input: Record<string, unknown>,
  asActor: string,
  /** The composite's own instant: the delegated verb runs on it (critic r2 R2-2, one clock read per act). */
  at?: string,
) => Result;

export interface DealRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  pipeline_id: string;
  stage_id: string;
  title: string;
  status: string;
  probability: number;
  probability_overridden: number;
  value_minor: number;
  currency: string;
  value_base_minor: number;
  fx_rate: string;
  expected_close_on: string | null;
  lost_reason: string | null;
  quote_id: string | null;
  created_at: string;
  updated_at: string;
  /** D235 W3 (US-C01.9): the won or lost moment `deals_mark` wrote; NULL while open (a reopen clears it). */
  closed_at: string | null;
  /** D235 W3 (US-C01.11): when the deal was archived; NULL when it is not. */
  archived_at: string | null;
  /** D235 W3 (US-C01.10): the labels as a JSON array; NULL is none. */
  labels?: string | null;
  /** D235 W5 (US-C01.10): the owning member, the company's persons (JSON ids), the source. */
  owner_id?: string | null;
  participant_ids?: string | null;
  source?: string | null;
  /** D235 W5 (US-C01.19): the survivor this deal was merged into. */
  merged_into?: string | null;
}

/** `round-once(valueBaseMinor * probability / 100)`, half away from zero, in integer Rappen (P2). */
export function weightedMinor(valueBaseMinor: number, probability: number): number {
  const scaled = valueBaseMinor * probability;
  const quotient = Math.trunc(scaled / 100);
  const remainder = Math.abs(scaled % 100);
  const bump = remainder * 2 >= 100 ? Math.sign(scaled) || 1 : 0;
  return quotient + bump;
}

function mapDeal(row: DealRow) {
  return {
    id: row.id,
    contactId: row.contact_id,
    pipelineId: row.pipeline_id,
    stageId: row.stage_id,
    title: row.title,
    status: row.status,
    probability: row.probability,
    probabilityOverridden: row.probability_overridden === 1,
    valueMinor: row.value_minor,
    currency: row.currency,
    valueBaseMinor: row.value_base_minor,
    fxRate: row.fx_rate,
    weightedMinor: weightedMinor(row.value_base_minor, row.probability),
    expectedCloseOn: row.expected_close_on,
    lostReason: row.lost_reason,
    quoteId: row.quote_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
    archivedAt: row.archived_at ?? null,
    labels: labelsOf(row.labels),
    ...moreOf(row),
  };
}

// --- Deal lines (D235 W1, US-C01.7, row prod-line) -------------------------------------------------

/** A line a deal sells: the quote line whitelist. */
export interface DealLineInput {
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor?: number;
  taxCode?: string | null;
}

interface DealLineRow {
  id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  tax_code: string | null;
}

/** A deal's lines in order (§H-TENANT). */
export function readDealLines(ctx: WorkspaceContext, dealId: string): DealLineRow[] {
  return ctx.store.db
    .prepare('SELECT id, position, item_id, description, quantity_milli, unit_price_minor, tax_code FROM deal_line WHERE workspace_id = ? AND deal_id = ? ORDER BY position')
    .all(ctx.workspaceId, dealId) as DealLineRow[];
}

const mapDealLine = (l: DealLineRow) => ({
  id: l.id,
  position: l.position,
  itemId: l.item_id,
  description: l.description,
  quantityMilli: l.quantity_milli,
  unitPriceMinor: l.unit_price_minor,
  taxCode: l.tax_code,
  netMinor: lineGross(l.quantity_milli, l.unit_price_minor),
});

/**
 * Validate a deal's lines against the quote line whitelist, a pure read: an item of this workspace (its default
 * price and VAT code fill what the line leaves out), else a text; a positive integer quantity in thousandths
 * (default one unit); a non-negative integer price; a VAT code that is an active sales code of this book. A
 * refusal answers `invalid_input` naming `lines[n].<field>`.
 */
function validateDealLines(
  ctx: WorkspaceContext,
  lines: unknown,
  scope: { contactId: string | null; currency: string },
): Result | { lines: { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null }[] } {
  if (!Array.isArray(lines)) return err('invalid_input', { field: 'lines', reason: 'a list' });
  if (lines.length > 200) return err('invalid_input', { field: 'lines', maxItems: 200 });
  // `SELECT *`: `status` (US-D00.10) is read where the column exists, as the line filler reads it.
  const item = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?');
  // D00 US-D00.55 (c), decision 5 of round 2: a deal line in a VAT-registered book with no code is refused
  // `tax_code_required`, never carried at 0 %. A repair (no setting); typing `none` is the per-call override.
  const registered = vatRegisteredOn(ctx, bookToday(ctx));
  const code = ctx.store.db.prepare('SELECT code, kind, active FROM tax_code WHERE workspace_id = ? AND code = ?');
  const out: { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null }[] = [];
  for (const [i, raw] of lines.entries()) {
    const l = (raw ?? {}) as DealLineInput;
    const field = (f: string) => `lines[${i}].${f}`;
    let found: { id: string; name: string; default_unit_price_minor: number | null; default_tax_code: string | null; archived: number; status?: string | null } | undefined;
    if (l.itemId !== undefined && l.itemId !== null) {
      found = typeof l.itemId === 'string' ? (item.get(ctx.workspaceId, l.itemId) as typeof found) : undefined;
      if (found === undefined) return err('invalid_input', { field: field('itemId'), itemId: l.itemId });
      // D00 US-D00.55 (b): a deal never sells an archived item or one still in draft (the invoice filler's refusals).
      if (found.archived === 1) return err('item_archived', { field: field('itemId'), itemId: found.id });
      if (found.status === 'draft') return err('item_draft', { field: field('itemId'), itemId: found.id });
    }
    const description = typeof l.description === 'string' && l.description.trim() !== '' ? l.description.trim() : null;
    if (found === undefined && description === null) return err('invalid_input', { field: field('description'), reason: 'an item or a text' });
    if (description !== null && description.length > 500) return err('invalid_input', { field: field('description'), maxLength: 500 });
    const quantityMilli = l.quantityMilli ?? 1000;
    if (!Number.isInteger(quantityMilli) || quantityMilli <= 0) return err('invalid_input', { field: field('quantityMilli') });
    // D00 US-D00.55 (a): an item line the person leaves unpriced prices through the one resolver (the contact's
    // list, its segment, else the item's own price), as an invoice line does. A typed price stays the override.
    let unitPriceMinor: number | undefined = l.unitPriceMinor ?? undefined;
    if (unitPriceMinor === undefined && found !== undefined) {
      const priced = chargedPrice(ctx, { itemId: found.id, contactId: scope.contactId });
      if (!priced.ok) return { ...priced, field: field('itemId') } as Result;
      const p = priced as unknown as { priceMinor: number; currency: string };
      // G0 code critic (report item 5): a price in another currency than the deal's is refused, as the invoice
      // filler refuses it (`currency_mismatch`): never converted implicitly, never taken as the same number.
      if (p.currency !== scope.currency) {
        return err('currency_mismatch', {
          field: field('itemId'),
          itemId: found.id,
          priceCurrency: p.currency,
          dealCurrency: scope.currency,
          reason: 'the resolved price is in another currency than the deal; it is never converted implicitly, state the price',
        });
      }
      unitPriceMinor = p.priceMinor;
    }
    if (unitPriceMinor === undefined || !Number.isInteger(unitPriceMinor) || unitPriceMinor < 0) return err('invalid_input', { field: field('unitPriceMinor') });
    const taxCode = l.taxCode !== undefined && l.taxCode !== null && l.taxCode !== '' ? l.taxCode : (found?.default_tax_code ?? null);
    if (taxCode === null && registered) {
      return err('tax_code_required', { field: field('taxCode'), reason: 'a VAT-registered book: state the code on the line, or none' });
    }
    if (taxCode !== null && taxCode !== 'none') {
      const row = typeof taxCode === 'string' ? (code.get(ctx.workspaceId, taxCode) as { kind: string; active: number } | undefined) : undefined;
      if (row === undefined || row.active !== 1) return err('invalid_input', { field: field('taxCode'), taxCode });
      // The quote's own direction guard (a purchase code never seeds a sales line), one chokepoint.
      if (refuseWrongVatDirection(ctx, [{ taxCode }]) !== null) return err('invalid_input', { field: field('taxCode'), taxCode, reason: 'tax_code_wrong_direction' });
    }
    out.push({ itemId: found?.id ?? null, description, quantityMilli, unitPriceMinor, taxCode });
  }
  return { lines: out };
}

/** Replace a deal's lines (within the caller's transaction); answers their net sum. */
function writeDealLines(ctx: WorkspaceContext, dealId: string, lines: readonly { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null }[]): number {
  ctx.store.db.prepare('DELETE FROM deal_line WHERE workspace_id = ? AND deal_id = ?').run(ctx.workspaceId, dealId);
  const insert = ctx.store.db.prepare(
    `INSERT INTO deal_line (id, workspace_id, deal_id, position, item_id, description, quantity_milli, unit_price_minor, tax_code, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let sum = 0;
  lines.forEach((l, i) => {
    insert.run(ctx.ids.next('dline'), ctx.workspaceId, dealId, i + 1, l.itemId, l.description, l.quantityMilli, l.unitPriceMinor, l.taxCode, ctx.clock.now());
    sum += lineGross(l.quantityMilli, l.unitPriceMinor);
  });
  return sum;
}

/** The deal with its lines (the create and update answer). */
function dealWithLines(ctx: WorkspaceContext, id: string) {
  return { ...mapDeal(readDeal(ctx, id) as DealRow), lines: readDealLines(ctx, id).map(mapDealLine) };
}

export function readDeal(ctx: WorkspaceContext, dealId: string): DealRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM deal WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, dealId) as DealRow | undefined;
}

/** The §H-FX capture: value + currency in, the frozen trio out. Never a client input (spec §5). */
function captureValue(
  ctx: WorkspaceContext,
  valueMinor: number,
  currency: string,
): Result<{ valueBaseMinor: number; fxRate: string }> {
  const resolution = resolveFxRate(ctx, { currency, date: bookToday(ctx) });
  if (!resolution.ok) return resolution;
  const { rateScaled, rate } = resolution.resolved;
  if (rateScaled === RATE_ONE) return ok({ valueBaseMinor: valueMinor, fxRate: formatRate(RATE_ONE) });
  return ok({ valueBaseMinor: convertMinor(valueMinor, rateScaled), fxRate: rate });
}

/**
 * D235 W5 (US-C01.19): re-freeze a deal's value from its lines (a merge moved lines onto it), the §H-FX capture
 * exactly as a lines patch runs it. Within the caller's transaction.
 */
export function revalueDealFromLines(ctx: WorkspaceContext, dealId: string): Result {
  const deal = readDeal(ctx, dealId);
  if (deal === undefined) return err('not_found', { dealId });
  const sum = readDealLines(ctx, dealId).reduce((n, l) => n + lineGross(l.quantity_milli, l.unit_price_minor), 0);
  const captured = captureValue(ctx, sum, deal.currency);
  if (!captured.ok) return captured;
  recordDealHistory(ctx, deal.id, 'deals_merge', [{ field: 'valueMinor', from: deal.value_minor, to: sum }]);
  ctx.store.db
    .prepare('UPDATE deal SET value_minor = ?, value_base_minor = ?, fx_rate = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(sum, captured.valueBaseMinor, captured.fxRate, ctx.clock.now(), ctx.workspaceId, deal.id);
  return ok({ dealId: deal.id, valueMinor: sum });
}

// --- createDeal ---------------------------------------------------------------------------------

export interface CreateDealInput {
  contactId: string;
  title: string;
  valueMinor: number;
  currency?: string;
  pipelineId?: string;
  stageId?: string;
  expectedCloseOn?: string;
  idempotencyKey?: string;
  /** D235 W1 (US-C01.7): what the deal sells; when given, the value is their net sum. */
  lines?: DealLineInput[];
  /** D235 W3 (US-C01.10): the deal's labels. */
  labels?: string[];
  /** D235 W5 (US-C01.10): the owning member, the company's persons, the source (`deals.sources`). */
  ownerId?: string | null;
  participantIds?: string[] | null;
  source?: string | null;
  /** D235 W5 (US-C01.16): true creates the deal in the lead inbox (under `deals.leads = on`, seeding it once). */
  lead?: boolean;
}

export function createDeal(ctx: WorkspaceContext, input: CreateDealInput): Result {
  const contact = readContact(ctx, input.contactId);
  if (contact === undefined) return err('contact_not_found', { contactId: input.contactId });
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    return err('invalid_input', { field: 'title' });
  }
  // D235 W1 (US-C01.7): lines make the value (their net sum); without lines the typed value is required.
  const validLines = input.lines === undefined ? undefined : validateDealLines(ctx, input.lines, { contactId: input.contactId, currency: input.currency ?? baseCurrency(ctx) });
  if (validLines !== undefined && 'ok' in validLines) return validLines;
  const lineSum = validLines === undefined || validLines.lines.length === 0 ? undefined : validLines.lines.reduce((n, l) => n + lineGross(l.quantityMilli, l.unitPriceMinor), 0);
  if (lineSum !== undefined) input = { ...input, valueMinor: lineSum };
  if (!Number.isInteger(input.valueMinor) || input.valueMinor < 0) {
    return err('invalid_input', { field: 'valueMinor' });
  }
  if (input.currency !== undefined && !isCurrencyCode(input.currency)) {
    return err('invalid_input', { field: 'currency' });
  }
  const createLabels = input.labels === undefined ? undefined : normaliseLabels(input.labels);
  if (createLabels !== undefined && 'ok' in createLabels) return createLabels;
  // D235 W5 (US-C01.10): owner, participants (persons of the company the deal lands on), source.
  const createMore = validateDealMore(ctx, input as DealMoreInput, resolveMergeChain(ctx, contact).id);
  if ('ok' in createMore) return createMore;
  if (input.lead !== undefined && typeof input.lead !== 'boolean') return err('invalid_input', { field: 'lead' });
  if (input.lead === true && !leadsOn(ctx)) return err('invalid_state', { reason: 'deals.leads is off', setting: 'deals.leads' });
  if (input.lead === true && (input.pipelineId !== undefined || input.stageId !== undefined)) {
    return err('invalid_input', { field: 'lead', reason: 'a lead lands in the lead inbox; leave pipelineId and stageId out' });
  }

  const run = (): Result => {
    // Seeding is a write-side act: the first deal write mints the default funnel (spec §2 Empty).
    const pipeline: PipelineRow | undefined =
      input.lead === true ? ensureLeadInbox(ctx) : input.pipelineId !== undefined ? readPipeline(ctx, input.pipelineId) : ensureDefaultPipeline(ctx);
    if (pipeline === undefined) return err('not_found', { pipelineId: input.pipelineId });

    let stage: StageRow | undefined;
    if (input.stageId !== undefined) {
      stage = readStage(ctx, input.stageId);
      if (stage === undefined || stage.pipeline_id !== pipeline.id) {
        return err('stage_not_in_pipeline', { stageId: input.stageId, pipelineId: pipeline.id });
      }
      // A deal is born open: entering a terminal stage is markDeal's move, never a birth state.
      if (stage.outcome !== null) return err('terminal_stage_use_mark', { stageId: stage.id });
    } else {
      stage = firstOpenStage(ctx, pipeline.id);
      if (stage === undefined) return err('pipeline_has_no_open_stage', { pipelineId: pipeline.id });
    }

    const workspaceCurrency = input.currency ?? baseCurrency(ctx);
    const captured = captureValue(ctx, input.valueMinor, workspaceCurrency);
    if (!captured.ok) return captured;

    // A merge tombstone is not a place to hang a funnel: land on the survivor (the OP5 rule).
    const owner = resolveMergeChain(ctx, contact);
    const now = ctx.clock.now();
    const id = ctx.ids.next('deal');
    ctx.store.db
      .prepare(
        `INSERT INTO deal (
           id, workspace_id, contact_id, pipeline_id, stage_id, title, status,
           probability, probability_overridden, value_minor, currency, value_base_minor, fx_rate,
           expected_close_on, lost_reason, quote_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        owner.id,
        pipeline.id,
        stage.id,
        input.title.trim(),
        stage.probability,
        input.valueMinor,
        workspaceCurrency,
        captured.valueBaseMinor,
        captured.fxRate,
        input.expectedCloseOn ?? null,
        now,
        now,
      );
    logActivity(ctx, {
      contactId: owner.id,
      dealId: id,
      kind: 'note',
      body: `Deal angelegt: ${input.title.trim()}`,
    });
    if (validLines !== undefined && validLines.lines.length > 0) writeDealLines(ctx, id, validLines.lines);
    if (createLabels !== undefined && createLabels.labels.length > 0) {
      ctx.store.db.prepare('UPDATE deal SET labels = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(createLabels.labels), ctx.workspaceId, id);
    }
    writeDealMore(ctx, id, 'deals_create', createMore.more, {});
    return ok({ dealId: id, deal: dealWithLines(ctx, id) });
  };

  return idempotentWrite(ctx, 'deals_create', input.idempotencyKey, run);
}

function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db
    .prepare('SELECT base_currency FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { base_currency: string };
  return row.base_currency;
}

// --- updateDeal ---------------------------------------------------------------------------------

export interface DealPatch {
  title?: string;
  contactId?: string;
  valueMinor?: number;
  currency?: string;
  expectedCloseOn?: string | null;
  /** A manual probability pins the deal (stage moves then keep it); `null` unpins it back to its stage's (D235 W3, US-C01.8). */
  probability?: number | null;
  /** D235 W1 (US-C01.7): replaces the deal's lines; the value becomes their net sum ([] removes them, the value stays). */
  lines?: DealLineInput[];
  /** D235 W3 (US-C01.10): replaces the deal's labels ([] removes them). */
  labels?: string[];
  /** D235 W5 (US-C01.10): the owning member, the company's persons, the source; null clears each. */
  ownerId?: string | null;
  participantIds?: string[] | null;
  source?: string | null;
}

/**
 * G0 code critic r2 (item 4): a currency patch never relabels an amount. The invoice refuses a currency patch while
 * a price resolved in the old currency remains (`filledCurrencyPatchRefusal`, `currency_mismatch`) and never
 * converts implicitly; a deal does the same. Deal lines store no fill stamp, so every amount the deal holds counts:
 * stored lines the patch keeps, else a non-zero value the patch does not restate. The way through is to state the
 * amount in the new currency in the same patch (new `lines`, or `valueMinor` on a deal without lines). A deal at
 * zero with no lines holds no amount and changes currency freely.
 */
function dealCurrencyPatchRefusal(
  ctx: WorkspaceContext,
  deal: DealRow,
  patch: DealPatch,
  newLineCount: number | undefined,
): Result | null {
  if (patch.currency === undefined || patch.currency === deal.currency) return null;
  if (newLineCount !== undefined && newLineCount > 0) return null;
  const storedLines = newLineCount === 0 ? 0 : readDealLines(ctx, deal.id).length;
  if (storedLines > 0) {
    return err('currency_mismatch', {
      dealId: deal.id,
      from: deal.currency,
      to: patch.currency,
      field: 'lines',
      reason: 'the deal lines are priced in the old currency; send the lines with their prices in the new currency',
    });
  }
  if (patch.valueMinor === undefined && deal.value_minor !== 0) {
    return err('currency_mismatch', {
      dealId: deal.id,
      from: deal.currency,
      to: patch.currency,
      field: 'valueMinor',
      reason: 'the deal value is in the old currency and is never converted implicitly; send the value in the new currency',
    });
  }
  return null;
}

export function updateDeal(
  ctx: WorkspaceContext,
  input: { dealId: string; patch: DealPatch; idempotencyKey?: string },
): Result {
  const deal = readDeal(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  if (deal.status !== 'open') return err('deal_closed', { dealId: deal.id, status: deal.status });
  const patch = input.patch ?? {};

  if (patch.title !== undefined && (typeof patch.title !== 'string' || patch.title.trim().length === 0)) {
    return err('invalid_input', { field: 'title' });
  }
  if (patch.valueMinor !== undefined && (!Number.isInteger(patch.valueMinor) || patch.valueMinor < 0)) {
    return err('invalid_input', { field: 'valueMinor' });
  }
  if (patch.currency !== undefined && !isCurrencyCode(patch.currency)) {
    return err('invalid_input', { field: 'currency' });
  }
  if (patch.probability !== undefined && patch.probability !== null) {
    if (!Number.isInteger(patch.probability) || patch.probability < 0 || patch.probability > 100) {
      return err('invalid_input', { field: 'probability' });
    }
  }
  const patchLabels = patch.labels === undefined ? undefined : normaliseLabels(patch.labels);
  if (patchLabels !== undefined && 'ok' in patchLabels) return patchLabels;
  const validLines = patch.lines === undefined ? undefined : validateDealLines(ctx, patch.lines, { contactId: patch.contactId ?? deal.contact_id, currency: patch.currency ?? deal.currency });
  if (validLines !== undefined && 'ok' in validLines) return validLines;
  if (validLines !== undefined && validLines.lines.length > 0 && patch.valueMinor !== undefined) {
    return err('invalid_input', { field: 'valueMinor', reason: 'the lines make the value' });
  }
  const currencyErr = dealCurrencyPatchRefusal(ctx, deal, patch, validLines?.lines.length);
  if (currencyErr !== null) return currencyErr;
  let contactId = deal.contact_id;
  if (patch.contactId !== undefined) {
    const contact = readContact(ctx, patch.contactId);
    if (contact === undefined) return err('contact_not_found', { contactId: patch.contactId });
    contactId = resolveMergeChain(ctx, contact).id;
  }
  // D235 W5 (US-C01.10): participants are persons of the company the deal is on after this patch; a re-pointed
  // contact with participants left as they are refuses unless the patch names them again.
  const patchMore = validateDealMore(
    ctx,
    contactId !== deal.contact_id && patch.participantIds === undefined && moreOf(deal).participantIds.length > 0
      ? { ...(patch as DealMoreInput), participantIds: moreOf(deal).participantIds }
      : (patch as DealMoreInput),
    contactId,
  );
  if ('ok' in patchMore) return patchMore;

  const run = (): Result => {
    writeDealMore(ctx, deal.id, 'deals_update', patchMore.more, deal);
    // The §H-FX freeze: only a patch naming value or currency re-derives the trio (spec §4).
    let valueMinor = deal.value_minor;
    let currency = deal.currency;
    let valueBaseMinor = deal.value_base_minor;
    let fxRate = deal.fx_rate;
    // D235 W1 (US-C01.7): new lines write first and their net sum is the value; the FX trio re-freezes with it.
    const lineSum = validLines === undefined ? undefined : writeDealLines(ctx, deal.id, validLines.lines);
    const linesValue = validLines !== undefined && validLines.lines.length > 0 ? lineSum : undefined;
    if (patch.valueMinor !== undefined || patch.currency !== undefined || (linesValue !== undefined && linesValue !== deal.value_minor)) {
      valueMinor = linesValue ?? patch.valueMinor ?? deal.value_minor;
      currency = patch.currency ?? deal.currency;
      const captured = captureValue(ctx, valueMinor, currency);
      if (!captured.ok) return captured;
      valueBaseMinor = captured.valueBaseMinor;
      fxRate = captured.fxRate;
    }
    // D235 W3 (US-C01.8): a number pins the probability; null unpins it to the current stage's default.
    let probability = deal.probability;
    let overridden = deal.probability_overridden;
    if (patch.probability === null) {
      probability = readStage(ctx, deal.stage_id)?.probability ?? deal.probability;
      overridden = 0;
    } else if (patch.probability !== undefined) {
      probability = patch.probability;
      overridden = 1;
    }
    const title = patch.title !== undefined ? patch.title.trim() : deal.title;
    const expectedCloseOn = patch.expectedCloseOn === undefined ? deal.expected_close_on : patch.expectedCloseOn;
    recordDealHistory(ctx, deal.id, 'deals_update', [
      { field: 'title', from: deal.title, to: title },
      { field: 'contactId', from: deal.contact_id, to: contactId },
      { field: 'valueMinor', from: deal.value_minor, to: valueMinor },
      { field: 'currency', from: deal.currency, to: currency },
      { field: 'expectedCloseOn', from: deal.expected_close_on, to: expectedCloseOn },
      { field: 'probability', from: deal.probability, to: probability },
      { field: 'probabilityPinned', from: deal.probability_overridden === 1 ? 'yes' : 'no', to: overridden === 1 ? 'yes' : 'no' },
      ...(patchLabels !== undefined ? [{ field: 'labels', from: labelsOf(deal.labels).join(', ') || null, to: patchLabels.labels.join(', ') || null }] : []),
    ]);
    if (patchLabels !== undefined) {
      ctx.store.db
        .prepare('UPDATE deal SET labels = ? WHERE workspace_id = ? AND id = ?')
        .run(patchLabels.labels.length === 0 ? null : JSON.stringify(patchLabels.labels), ctx.workspaceId, deal.id);
    }
    ctx.store.db
      .prepare(
        `UPDATE deal SET
           title = ?, contact_id = ?, value_minor = ?, currency = ?, value_base_minor = ?, fx_rate = ?,
           expected_close_on = ?, probability = ?, probability_overridden = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        title,
        contactId,
        valueMinor,
        currency,
        valueBaseMinor,
        fxRate,
        expectedCloseOn,
        probability,
        overridden,
        ctx.clock.now(),
        ctx.workspaceId,
        deal.id,
      );
    return ok({ dealId: deal.id, deal: dealWithLines(ctx, deal.id) });
  };

  return idempotentWrite(ctx, 'deals_update', input.idempotencyKey, run);
}

// --- moveDeal -----------------------------------------------------------------------------------

export function moveDeal(
  ctx: WorkspaceContext,
  input: { dealId: string; stageId?: string; pipelineId?: string; idempotencyKey?: string },
): Result {
  const deal = readDeal(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  if (deal.status !== 'open') return err('deal_closed', { dealId: deal.id, status: deal.status });
  // D235 W5 (US-C01.16, lead-convert): a pipelineId other than the deal's moves it across pipelines.
  if (input.pipelineId !== undefined && input.pipelineId !== deal.pipeline_id) return moveDealAcross(ctx, deal, input.pipelineId, input);
  if (typeof input.stageId !== 'string') return err('invalid_input', { field: 'stageId' });
  const stage = readStage(ctx, input.stageId);
  if (stage === undefined || stage.pipeline_id !== deal.pipeline_id) {
    return err('stage_not_in_pipeline', { stageId: input.stageId, pipelineId: deal.pipeline_id });
  }
  if (stage.outcome !== null) {
    return err('terminal_stage_use_mark', { stageId: stage.id, outcome: stage.outcome });
  }
  // D235 W3 (US-C01.15): an archived stage takes no deal.
  if (stage.archived_at != null) return err('invalid_input', { field: 'stageId', reason: 'an archived stage', stageId: stage.id });

  const run = (): Result => {
    if (stage.id === deal.stage_id) {
      return ok({ dealId: deal.id, deal: mapDeal(deal) });
    }
    const from = readStage(ctx, deal.stage_id);
    const nextProbability = deal.probability_overridden === 1 ? deal.probability : stage.probability;
    recordDealHistory(ctx, deal.id, 'deals_move', [
      { field: 'stageId', from: deal.stage_id, to: stage.id },
      { field: 'probability', from: deal.probability, to: nextProbability },
    ]);
    // A stage move re-defaults the probability unless a hand pinned it (US-C01.2).
    ctx.store.db
      .prepare('UPDATE deal SET stage_id = ?, probability = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(
        stage.id,
        nextProbability,
        ctx.clock.now(),
        ctx.workspaceId,
        deal.id,
      );
    logActivity(ctx, {
      contactId: deal.contact_id,
      dealId: deal.id,
      kind: 'note',
      body: `Phase gewechselt: ${from?.name ?? '?'} zu ${stage.name} (${deal.title})`,
    });
    return ok({ dealId: deal.id, deal: mapDeal(readDeal(ctx, deal.id) as DealRow) });
  };

  return idempotentWrite(ctx, 'deals_move', input.idempotencyKey, run);
}

/**
 * D235 W5 (US-C01.16): move a deal into another pipeline, into the named stage of it or its first open stage. The
 * deal keeps its id, so its timeline, history and quote stay with it; the probability re-defaults unless pinned.
 */
function moveDealAcross(ctx: WorkspaceContext, deal: DealRow, pipelineId: string, input: { stageId?: string; idempotencyKey?: string }): Result {
  const target = crossPipelineTarget(ctx, pipelineId, input.stageId);
  if ('ok' in target) return target;
  const run = (): Result => {
    const fromPipeline = readPipeline(ctx, deal.pipeline_id);
    const toPipeline = readPipeline(ctx, pipelineId) as PipelineRow;
    const nextProbability = deal.probability_overridden === 1 ? deal.probability : target.probability;
    recordDealHistory(ctx, deal.id, 'deals_move', [
      { field: 'pipelineId', from: deal.pipeline_id, to: pipelineId },
      { field: 'stageId', from: deal.stage_id, to: target.stageId },
      { field: 'probability', from: deal.probability, to: nextProbability },
    ]);
    ctx.store.db
      .prepare('UPDATE deal SET pipeline_id = ?, stage_id = ?, probability = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(pipelineId, target.stageId, nextProbability, ctx.clock.now(), ctx.workspaceId, deal.id);
    logActivity(ctx, {
      contactId: deal.contact_id,
      dealId: deal.id,
      kind: 'note',
      body: `Pipeline gewechselt: ${fromPipeline?.name ?? '?'} zu ${toPipeline.name}, ${target.name} (${deal.title})`,
    });
    return ok({ dealId: deal.id, deal: mapDeal(readDeal(ctx, deal.id) as DealRow), movedFromPipelineId: deal.pipeline_id });
  };
  return idempotentWrite(ctx, 'deals_move', input.idempotencyKey, run);
}

// --- markDeal -----------------------------------------------------------------------------------

export interface MarkDealInput {
  dealId: string;
  status: string;
  lostReason?: string;
  idempotencyKey?: string;
}

/**
 * The ONE door to `status`. Won and lost move the deal into the pipeline's outcome stage (when the
 * workspace configured one) and pin the probability at 100/0; `open` reopens into the first open
 * stage with its default. The result carries `wonDealId`/`lostDealId` ONLY when this call actually
 * closed the deal, which is what the automation registry's null-collapse keys on: a re-mark of an
 * already-won deal is a state assertion, not a second victory.
 */
export function markDeal(ctx: WorkspaceContext, input: MarkDealInput): Result {
  const deal = readDeal(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  if (!isDealStatus(input.status)) {
    return err('invalid_input', { field: 'status', allowed: ['open', 'won', 'lost'] });
  }
  // D204: a lost deal needs no typed reason. A given one is kept on the deal and in its activity; the
  // activity row keeps who and when, and the lost stage itself says what happened.
  const givenLostReason =
    typeof input.lostReason === 'string' && input.lostReason.trim().length > 0 ? input.lostReason.trim() : null;
  // D235 W3 (US-C01.17): under deals.lost_reason_mode = list a given reason must be an entry of the list.
  if (input.status === 'lost' && deal.status !== 'lost') {
    const refused = refuseLostReason(ctx, givenLostReason);
    if (refused !== null) return refused;
  }

  const run = (): Result => {
    if (deal.status === input.status) {
      return ok({ dealId: deal.id, deal: mapDeal(deal), wonDealId: null, lostDealId: null });
    }
    const now = ctx.clock.now();
    let stageId = deal.stage_id;
    let probability = deal.probability;
    let lostReason: string | null = deal.lost_reason;
    if (input.status === 'open') {
      const stage = firstOpenStage(ctx, deal.pipeline_id);
      if (stage === undefined) return err('pipeline_has_no_open_stage', { pipelineId: deal.pipeline_id });
      stageId = stage.id;
      probability = deal.probability_overridden === 1 ? deal.probability : stage.probability;
      lostReason = null;
    } else {
      const stage = outcomeStage(ctx, deal.pipeline_id, input.status);
      if (stage !== undefined) stageId = stage.id;
      probability = input.status === 'won' ? 100 : 0;
      lostReason = input.status === 'lost' ? givenLostReason : null;
    }
    // D235 W3 (US-C01.9): the won or lost moment is stored once here, the one door; a reopen clears it.
    const closedAt = input.status === 'open' ? null : now;
    recordDealHistory(ctx, deal.id, 'deals_mark', [
      { field: 'status', from: deal.status, to: input.status },
      { field: 'stageId', from: deal.stage_id, to: stageId },
      { field: 'probability', from: deal.probability, to: probability },
      { field: 'closedAt', from: deal.closed_at ?? null, to: closedAt },
    ]);
    ctx.store.db
      .prepare(
        `UPDATE deal SET status = ?, stage_id = ?, probability = ?, lost_reason = ?, closed_at = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(input.status, stageId, probability, lostReason, closedAt, now, ctx.workspaceId, deal.id);
    const bodies: Record<string, string> = {
      won: `Deal gewonnen: ${deal.title}`,
      lost: lostReason === null ? `Deal verloren: ${deal.title}` : `Deal verloren: ${deal.title} (${lostReason})`,
      open: `Deal wieder geöffnet: ${deal.title}`,
    };
    logActivity(ctx, {
      contactId: deal.contact_id,
      dealId: deal.id,
      kind: 'note',
      body: bodies[input.status] as string,
    });
    return ok({
      dealId: deal.id,
      deal: mapDeal(readDeal(ctx, deal.id) as DealRow),
      wonDealId: input.status === 'won' ? deal.id : null,
      lostDealId: input.status === 'lost' ? deal.id : null,
    });
  };

  return idempotentWrite(ctx, 'deals_mark', input.idempotencyKey, run);
}

// --- logDealActivity ----------------------------------------------------------------------------

export interface LogDealActivityInput {
  dealId: string;
  /** The OP5 kind; may be left out when `type` names an own activity type (D235 W5, US-C01.20). */
  kind: string;
  /** D235 W5 (US-C01.20, act-types): an entry of `deals.activity_types`; its kind is stored, its label beside it. */
  type?: string;
  body: string;
  occurredAt?: string;
  reminderAt?: string;
  idempotencyKey?: string;
}

/**
 * OP5 with a follow-up: the note lands on the contact timeline through C00's `logActivity` (the
 * single stream), and a `reminderAt` becomes an E03 task INVOKED THROUGH THE DISPATCH, so E03's own
 * `tasks.write` gate and its reminder validation (`reminder_in_past`) apply to this caller exactly
 * as they would to a direct `tasks_create`. One idempotency key covers note + task together.
 */
export function logDealActivity(
  ctx: WorkspaceContext,
  invoke: DealInvoker | undefined,
  input: LogDealActivityInput,
): Result {
  const deal = readDeal(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });
  let typeLabel: string | null = null;
  let kind = input.kind;
  if (input.type !== undefined) {
    const resolved = resolveActivityType(ctx, input.type, input.kind);
    if ('ok' in resolved) return resolved;
    typeLabel = resolved.label;
    kind = resolved.kind;
  }

  const run = (): Result => {
    const logged = logActivity(ctx, {
      contactId: deal.contact_id,
      dealId: deal.id,
      kind,
      body: input.body,
      ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
    });
    if (!logged.ok) return logged;
    const activityRow = (logged as Record<string, unknown>)['activity'] as { id?: string } | undefined;
    if (typeLabel !== null && typeof activityRow?.id === 'string') {
      ctx.store.db.prepare('UPDATE contact_activity SET type_label = ? WHERE workspace_id = ? AND id = ?').run(typeLabel, ctx.workspaceId, activityRow.id);
    }

    let taskId: string | null = null;
    if (input.reminderAt !== undefined) {
      if (invoke === undefined) return err('needs_tasks_module', { reminderAt: input.reminderAt });
      const task = invoke(
        'tasks_create',
        {
          workspaceId: ctx.workspaceId,
          title: `Nachfassen: ${deal.title}`,
          assigneeUserId: ctx.actor,
          reminderAt: input.reminderAt,
          // The OP3 task link, stated id-first: this is E03 input, NOT an audit emission, and the
          // Periods audit-vocabulary scraper keys on the `entityKind:` then `entityId:` shape.
          entityId: deal.id,
          entityKind: 'deal',
        },
        ctx.actor,
      );
      if (!task.ok) return task;
      taskId = typeof task['taskId'] === 'string' ? (task['taskId'] as string) : null;
    }
    return ok({ activity: typeLabel === null ? activityRow : { ...activityRow, typeLabel }, taskId });
  };

  return idempotentWrite(ctx, 'deals_log_activity', input.idempotencyKey, run);
}

// --- listDeals ----------------------------------------------------------------------------------

export interface ListDealsFilter {
  pipelineId?: string;
  status?: string;
  contactId?: string;
  includeClosed?: boolean;
  savedViewId?: string;
  /** D235 W3 (US-C01.13): a search over the title and the contact's name (case-insensitive). */
  q?: string;
  /** D235 W3 (US-C01.11): true lists the archived deals only; absent or false hides them. */
  archived?: boolean;
  /** D235 W3 (US-C01.12): each row gains its own timeline (newest first). */
  includeTimeline?: boolean;
  /** D235 W3 (US-C01.13): `csv` adds the deal CSV (the shared formula guard). */
  format?: string;
  /** D235 W3 (US-C01.10): only deals carrying this label (case-insensitive). */
  label?: string;
  /** D235 W5 (US-C01.10): only deals this member owns. */
  ownerId?: string;
}

/**
 * The board in one read (P5): every pipeline for the picker, the selected pipeline's stages in sort
 * order, its deals, and the weighted total over OPEN deals only (a closed deal's weight is
 * informational, never summed). Writes NOTHING: an unseeded workspace answers empty lists and the
 * first write seeds. Rides the G00 saved-view seam like every other list verb.
 */
export function listDeals(ctx: WorkspaceContext, filter: ListDealsFilter = {}): Result {
  const viewed = applySavedView(ctx, 'deal', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;

  if (filter.status !== undefined && !isDealStatus(filter.status)) {
    return err('invalid_input', { field: 'status', allowed: ['open', 'won', 'lost'] });
  }
  if (filter.format !== undefined && filter.format !== 'csv') return err('invalid_input', { field: 'format', reason: 'csv or absent' });
  if (filter.q !== undefined && (typeof filter.q !== 'string' || filter.q.length > 200)) return err('invalid_input', { field: 'q', maxLength: 200 });

  const allPipelines = ctx.store.db
    .prepare('SELECT * FROM pipeline WHERE workspace_id = ? ORDER BY created_at')
    .all(ctx.workspaceId) as PipelineRow[];
  // D235 W3 (US-C01.15): an archived pipeline leaves the picker; named by id it still reads.
  // D235 W5 (US-C01.16): the lead inbox is in the picker only under deals.leads = on, and never the default.
  const leads = leadsOn(ctx);
  const pipelines = allPipelines.filter((p) => p.archived_at == null && (leads || p.is_lead_inbox !== 1));

  let pipeline: PipelineRow | undefined;
  if (filter.pipelineId !== undefined) {
    pipeline = allPipelines.find((p) => p.id === filter.pipelineId);
    if (pipeline === undefined) return err('not_found', { pipelineId: filter.pipelineId });
  } else {
    pipeline = pipelines.find((p) => p.is_lead_inbox !== 1) ?? pipelines[0];
  }

  if (pipeline === undefined) {
    return ok({
      pipelines: [],
      pipeline: null,
      stages: [],
      deals: [],
      weightedTotalMinor: 0,
      total: 0,
      baseCurrency: baseCurrency(ctx),
      ...(filter.contactId !== undefined ? { contactLifecycle: contactLifecycle(ctx, filter.contactId) } : {}),
    });
  }

  const clauses = ['workspace_id = ?', 'pipeline_id = ?'];
  const params: string[] = [ctx.workspaceId, pipeline.id];
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  } else if (filter.includeClosed !== true) {
    clauses.push(`status = 'open'`);
  }
  if (filter.contactId !== undefined) {
    clauses.push('contact_id = ?');
    params.push(filter.contactId);
  }
  if (typeof filter.ownerId === 'string' && filter.ownerId !== '') {
    clauses.push('owner_id = ?');
    params.push(filter.ownerId);
  }
  clauses.push(filter.archived === true ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
  const q = filter.q?.trim() ?? '';
  if (q !== '') {
    clauses.push(`(${holdsTyped(['title'])} OR contact_id IN (SELECT c.id FROM contact c WHERE c.workspace_id = deal.workspace_id AND ${holdsTyped(['c.name'])}))`);
    params.push(q, q);
  }
  const labelWanted = typeof filter.label === 'string' && filter.label.trim() !== '' ? filter.label.trim().toLowerCase() : null;
  const rows = (ctx.store.db
    .prepare(`SELECT * FROM deal WHERE ${clauses.join(' AND ')} ORDER BY created_at`)
    .all(...params) as DealRow[]).filter((row) => labelWanted === null || labelsOf(row.labels).some((l) => l.toLowerCase() === labelWanted));

  // D235 W3 (US-C01.12, .14): the next open task (the Studio shows it on the card under the person pref
  // deals.card_next_activity), the chain, the timeline on request. Reads only.
  const rot = rotDaysByStage(ctx, pipeline.id);
  const deals = rows.map((row) => ({
    ...mapDeal(row),
    // D235 W5 (US-C01.15, pipe-rot): days in the stage, and whether that is past the stage's rotDays.
    ...(idleOf(ctx, row, rot.get(row.stage_id) ?? null) ?? { idleDays: null, rotting: false }),
    nextTask: nextTaskOf(ctx, row.id),
    chain: chainOf(ctx, row.quote_id),
    ...(filter.includeTimeline === true ? { timeline: timelineOf(ctx, row.id) } : {}),
  }));
  // D235 W5 (US-C01.15, pipe-weighted): an unweighted pipeline sums the full base values.
  const unweighted = isUnweighted(pipeline);
  const weightedTotalMinor = rows
    .filter((row) => row.status === 'open')
    .reduce((sum, row) => sum + (unweighted ? row.value_base_minor : weightedMinor(row.value_base_minor, row.probability)), 0);

  const stages = listStages(ctx, pipeline.id).map(mapStage);
  let csv: Record<string, string> = {};
  if (filter.format === 'csv') {
    const contactName = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
    const stageName = new Map(stages.map((st) => [st.id, st.name]));
    csv = {
      csv: dealsCsv(
        deals.map((d) => ({
          title: d.title,
          contactName: (contactName.get(ctx.workspaceId, d.contactId) as { name: string } | undefined)?.name ?? '',
          stageName: stageName.get(d.stageId) ?? '',
          status: d.status,
          valueMinor: d.valueMinor,
          currency: d.currency,
          weightedMinor: d.weightedMinor,
          expectedCloseOn: d.expectedCloseOn,
          // The close instant on the book's day (engine-book-day), the day the CSV column shows.
          closedOn: d.closedAt !== null && d.closedAt !== undefined ? bookDayOf(ctx, d.closedAt) : null,
        })),
        baseCurrency(ctx),
      ),
      mime: 'text/csv',
      filename: 'deals.csv',
    };
  }

  return ok({
    ...csv,
    pipelines: pipelines.map(mapPipeline),
    archivedPipelines: allPipelines.filter((p) => p.archived_at != null).map(mapPipeline),
    pipeline: mapPipeline(pipeline),
    stages,
    deals,
    weightedTotalMinor,
    total: deals.length,
    // The one figure the board's weighted pill is denominated in (§H-FX: the total sums base
    // amounts, so the label must say whose base).
    baseCurrency: baseCurrency(ctx),
    // D235 W3 (US-C01.17): what the lost dialog offers, from deals.lost_reasons and deals.lost_reason_mode.
    lostReasons: lostReasonList(ctx),
    lostReasonMode: getSetting<string>(ctx, 'deals.lost_reason_mode'),
    // D235 W5: what the Studio shows, each off by default (D172).
    lostReasonRequired: getSetting<string>(ctx, 'deals.lost_reason_required') === 'on',
    sources: dealSourceList(ctx),
    activityTypes: activityTypes(ctx).types,
    options: {
      moreFields: getSetting<string>(ctx, 'deals.more_fields') === 'shown',
      allowDelete: getSetting<string>(ctx, 'deals.allow_delete') === 'on',
      allowMerge: getSetting<string>(ctx, 'deals.allow_merge') === 'on',
      leads,
    },
    // D235 W3 (US-C01.14, id-lifecycle): the contact's derived sales state, on a contact's own list only.
    ...(filter.contactId !== undefined ? { contactLifecycle: contactLifecycle(ctx, filter.contactId) } : {}),
  });
}

// --- dealToQuote --------------------------------------------------------------------------------

/**
 * The C02 hand-off (US-C01.5): delegation ONLY, through the shared dispatch, as the caller. See
 * `quoteSeam.ts` for the seam contract and the C02 rebinding point. Idempotent on the deal: a deal
 * already carrying a quote answers that quote and spawns nothing.
 */
export function dealToQuote(
  ctx: WorkspaceContext,
  invoke: DealInvoker | undefined,
  input: { dealId: string; idempotencyKey?: string },
): Result {
  const deal = readDeal(ctx, input.dealId);
  if (deal === undefined) return err('not_found', { dealId: input.dealId });

  const run = (): Result => {
    if (deal.quote_id !== null) {
      return ok({ dealId: deal.id, quoteId: deal.quote_id, created: false });
    }
    if (invoke === undefined) return err('needs_quotes_module', { dealId: deal.id });
    // ONE instant for the composite and the quote verb it delegates to (critic r2 R2-2): the seeded VAT code and the
    // quote's own day (its validity, its price day) are judged on one book day, even across local midnight.
    const now = ctx.clock.now();
    // K1: the key is derivable from the deal id, so the delegated quote verb runs in this composite's own
    // idempotency scope (the invoker shares this store): a quote created first under `deal-quote-<id>`
    // (any contact, any amount) used to be replayed here and linked to the deal as its quote.
    const seeded = ctx.store.innerWrite('deals_to_quote', () =>
      invoke(
        QUOTE_CREATE_TOOL,
        buildQuoteInput({
          workspaceId: ctx.workspaceId,
          contactId: deal.contact_id,
          title: deal.title,
          valueMinor: deal.value_minor,
          currency: deal.currency,
          idempotencyKey: `deal-quote-${deal.id}`,
          taxCode: seedTaxCode(ctx, now),
          // D235 W1 (US-C01.7): a deal with lines seeds the quote with them, each with its own VAT code.
          lines: readDealLines(ctx, deal.id).map((l) => ({
            itemId: l.item_id,
            description: l.description,
            quantityMilli: l.quantity_milli,
            unitPriceMinor: l.unit_price_minor,
            taxCode: l.tax_code,
          })),
        }),
        ctx.actor,
        now,
      ),
    );
    if (!seeded.ok) return seeded;
    const quoteId = quoteIdOf(seeded as Record<string, unknown>);
    if (quoteId === undefined) {
      return err('needs_quotes_module', { dealId: deal.id, reason: 'the seam verb answered no document id' });
    }
    // ...and the quote is READ BACK as this deal's own: a quote for the deal's contact.
    const quote = ctx.store.db
      .prepare('SELECT type, contact_id FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, quoteId) as { type: string; contact_id: string | null } | undefined;
    if (quote === undefined || quote.type !== 'quote' || quote.contact_id !== deal.contact_id) {
      return err('inner_write_not_own', { composite: 'deals_to_quote', inner: QUOTE_CREATE_TOOL, dealId: deal.id, quoteId });
    }
    ctx.store.db
      .prepare('UPDATE deal SET quote_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(quoteId, now, ctx.workspaceId, deal.id);
    logActivity(ctx, {
      contactId: deal.contact_id,
      dealId: deal.id,
      kind: 'note',
      body: `In Offerte umgewandelt: ${deal.title}`,
    });
    return ok({ dealId: deal.id, quoteId, created: true });
  };

  return idempotentWrite(ctx, 'deals_to_quote', input.idempotencyKey, run);
}
