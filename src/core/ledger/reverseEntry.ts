/**
 * A02, `reverseEntry`: the one legal correction (OR 957a).
 *
 * A posted entry is never edited or deleted. It is corrected by posting its faithful mirror: debits
 * and credits swapped, cost centers and the VAT trace carried (the tax base/amount negated), so the
 * target and its reversal net to zero on every account AND cost center AND tax line. Reversal
 * delegates to `postEntry`, so it is the same single posting path, balanced and immutable by
 * construction. An entry is reversed once; a retry with the same key replays the original reversal.
 */

import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { bankActToBookAgain } from '../banking/bankAccountUse.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { projectsOfEntry } from './projectLine.js';
import { postEntry, VAT_SETTLEMENT_SOURCE, FX_SOURCE } from './postEntry.js';
import type { LineInput } from './postEntry.js';
import { requireString, optionalDate, optionalText } from './inputGuards.js';
import { ACCRUAL_SOURCE, PROVISION_SOURCE } from '../accruals/lines.js';
import { liveRunHoldingBill, LIVE_RUN_HINT } from '../payments/batchSettlement.js';
import { tieoutHoldRefusal, releaseTieoutHoldFor } from '../migration/tieoutEntries.js';
import { resendHoldRefusal } from '../payroll/resendChain.js';
import { isGovernedSeat } from '../access/capability.js';
import { bookToday } from '../time/day.js';
import { getSetting } from '../settings/settings.js';
import { cancelRefused } from '../access/secondPerson.js';
import { MAX_MIRROR_HOPS, undoRightMissing } from './undoRights.js';
import { fiscalYearOf, fiscalYearStartOf } from './periods.js';

export interface ReverseEntryInput {
  entryId: string;
  date?: string;
  description?: string;
  idempotencyKey: string;
  /**
   * D172, a person's per-call override: reverse an entry a data migration step tied its stock or asset
   * register out against (otherwise `owned_by migration_rollback_step`). Required, audited, and written
   * onto the released hold rows; an agent seat is refused `human_only`. Ignored on an entry nothing holds.
   */
  overrideReason?: string;
}

interface OriginalRow {
  id: string;
  status: string;
  source: string;
  date: string;
  description: string | null;
  reverses_entry_id: string | null;
}

/**
 * The sources whose reversal belongs to ONE verb, by name. A `vat_settlement` entry (A38) has a row
 * beside it in `vat_settlement` that must move to `reversed` in the same transaction as the mirror
 * posts; the raw `reverse_entry` tool knows nothing of that row, so reversing the entry through it
 * leaves the row `posted` with no reversal id, after which `vat_settlement_reverse` says
 * `already_reversed` and `vat_settlement_post` says `already_posted`, and the period can never be
 * settled again (critic finding, 2026-09-09). So the raw tool refuses `owned_by {verb}` and only the
 * owning verb, through `reverseOwnedEntry`, reaches the mirror: the same discipline that keeps the
 * source itself off `POST_ENTRY_SOURCES`.
 *
 * A38's other two sources joined the map at the N2 integration, on the same critic's second finding
 * (HIGH, 2026-09-09): reversing B (an accrual's automatic Rückbuchung) through the raw tool returned
 * ok while the `accrual` row stayed `posted`, after which `accrual_reverse` minted a FIFTH entry and
 * 2300 sat at -180'000 across five; reversing a provision's formation returned ok while
 * `provision_get` kept the full balance and `provision_release` stayed admitted. So `accrual` belongs
 * to `accrual_reverse` (the pair's own Rückbuchung is minted under that owner too) and `provision`
 * resolves by ROW: the formation to `provision_reverse`, a release entry (one with a
 * `provision_release` row behind it) to `provision_release_reverse`. A value is either the verb or a
 * resolver over the entry, because one source can carry two shapes.
 *
 * The MIRRORS are owned too. A `source='reversal'` entry inherits the owner of the entry it reverses
 * (walked to the root of the chain), so the raw tool refuses B, D and a release-undo exactly as it
 * refuses A, C, the formation and the release: an owned pair stays a pair.
 *
 * A22's `fx` joined on the same critic's third finding (BLOCKING, 2026-09-10): the revaluation run
 * mints A and its next-period reversal B, and the revert mints the Storno C and its reversal D, all
 * with a run row (`fx_revaluation`) beside them that the raw tool knows nothing of. Reversing B raw
 * returned ok while the row still read `storno_entry_id null`, after which `fx_revaluation_reverse`
 * answered ok too and the open period carried 6949 = +8'000 and 1000 = 952'000 instead of 0 and
 * 960'000. So `fx` belongs to `fx_revaluation_reverse`, and the run mints B and D under that owner.
 *
 * A39 L3 (the lean bank inbox, lean critic C1) added the two money-path sources, each by ROW, and a
 * resolver may now answer `null` (no owner: anyone may reverse it):
 *   - `camt` (an entry booked from a bank line) belongs to `reopen_bank_line` while a live bank-line
 *     decision names it, or once it has a posted reversal (so its Storno cannot be reversed raw); a
 *     legacy camt entry no live decision names and nothing reversed stays reversible (C16a).
 *   - `payment` belongs to `reverse_payment` when a `payment` row names the entry: the raw journal
 *     "Stornieren" of a payment used to leave the payment `posted` and its invoice `settled` beside a
 *     Storno (C1). A `post_entry` with source `payment` and no payment row stays reversible.
 * And for EVERY caller, the owners included, an entry a LIVE bank-line claim holds refuses `owned_by
 * reopen_bank_line` naming the line (`claimHolderOf` below): `reopen_bank_line` supersedes its decision
 * (releasing the claims) before it reverses, so a transfer whose other leg the other account's line
 * still holds refuses there too, naming that line (C5).
 *
 * The governance check of 28.09.2026 added the three document sources, each by ROW, on the same defect
 * the accrual and payment cases had (`test/ledger/document-entry-ownership.test.mjs`):
 *   - `purchase` belongs to `void_vendor_bill` when a `vendor_bill` row names the entry. Measured: the
 *     raw Storno of a posted bill returned ok, the bill still read `posted` with its full amount open,
 *     `list_vendor_bills` answered `reconciled: false`, and `void_vendor_bill` then refused
 *     `already_reversed` for good.
 *   - `invoice` and `credit_note` belong to `transition_document` (its `to: 'cancelled'` edge) when a
 *     `document` row names the entry as its `posted_entry_id`. The raw Storno left the invoice `issued`
 *     with its open item on a 1100 that had netted to zero, and the cancel refused `already_reversed`.
 *     `invoice` stays on `POST_ENTRY_SOURCES`, so an entry no document names stays reversible (C16a's
 *     reasoning for `payment`).
 *   - `asset_depreciation` belongs to `asset_depreciation_run_reverse` and `inventory_valuation` to
 *     `inventory_valuation_reverse`, each when its run row names the entry as `journal_entry_id`
 *     (owner decision, 28.09.2026: the sources with an undo verb join now). Measured: the raw Storno
 *     left the run `posted`, and the run's own reverse then refused `already_reversed` for good, so
 *     the asset kept a depreciation the journal no longer carried and the next valuation measured
 *     against a baseline that was gone.
 *   - `landed_cost` belongs to `landed_cost_reverse` when a voucher names the entry as
 *     `journal_entry_id` (D141 follow-up 2: J04's undo verb existed all along).
 *   - `expense_claim` belongs to `expense_claim_reverse` when a claim names the entry as its
 *     `posted_entry_id` (D168, 14.10.2026, the D141.3 follow-up: E02 gained its undo verb). Measured
 *     before: the raw Storno of an approved claim's posting returned ok, the claim still read
 *     `approved`, and `expense_claim_reimburse` would then have paid a liability 2260 no longer carried.
 *   - `dunning` belongs to `dunning_fee_reverse` when a dunning run names the entry as its
 *     `fee_entry_id` (D169, 14.10.2026, the D141.3 follow-up: A15 gained its fee undo verb). Measured
 *     before: the raw Storno of a run's fee returned ok and nothing knew; an unsent letter still
 *     mailed the fee as demanded.
 *   - `asset_acquisition` and `asset_disposal` belong to `asset_transaction_reverse` when an
 *     acquisition, additional-capitalisation, opening or disposal `asset_transaction` row names the
 *     entry (D170, 14.10.2026, the D141.3 follow-up: the asset register gained its undo verb). Measured
 *     before: the raw Storno of an acquisition returned ok, the asset stayed `active` at full cost, the
 *     OP11 reconciliation drifted by the cost, and depreciation kept charging an asset the GL no longer
 *     carried.
 *   - `import` belongs to `wage_journal_reverse` when a `wage_journal_posts` row names the entry as
 *     its `posted_entry_id` (D171, 14.10.2026, the D141.3 follow-up: A34 gained its undo verb). The
 *     source is shared with the import-sourced openings, which stay raw: ownership is by row only.
 *     Measured before: the raw Storno of a wage journal returned ok and the hand-off history still
 *     listed the posting as standing.
 * And for EVERY caller, of ANY source, an entry a committed G09 sub-ledger step (inventory, fixed_assets)
 * tied out against refuses `owned_by migration_rollback_step` naming the step, until that step is rolled
 * back (G09 critic B1, 02.12.2026; the recorded set in `migration/tieoutEntries.ts`).
 * The row-backed sources with NO undo verb (the import-sourced openings) are still reversible raw and
 * still strand their row: owning them would leave no way back at all, which is a design call recorded
 * in `docs/critique/governance-dial-and-owned-reversals.md` and D141.3.
 */
export type OwnerResolver = (ctx: WorkspaceContext, entryId: string) => string | null;

/**
 * The bank line whose LIVE claim holds a leg of `entryId`, or null (A39 L3). Exported for the reads that
 * must say so BEFORE a raw Storno is offered (`list_payments`, critic M3 lean).
 */
export function claimHolderOf(ctx: WorkspaceContext, entryId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT bank_txn_id AS t FROM bank_line_claim WHERE workspace_id = ? AND entry_id = ? AND released_at IS NULL ORDER BY rowid LIMIT 1')
    .get(ctx.workspaceId, entryId) as { t: string } | undefined;
  return row?.t ?? null;
}

/** An invoice's or credit note's entry belongs to the document's own cancel while the document names it. */
function documentOwner(ctx: WorkspaceContext, entryId: string): string | null {
  const doc = ctx.store.db
    .prepare('SELECT 1 AS p FROM document WHERE workspace_id = ? AND posted_entry_id = ? LIMIT 1')
    .get(ctx.workspaceId, entryId);
  return doc !== undefined ? DOCUMENT_REVERSAL_OWNER : null;
}

/** The owner token of a document's entry: the verb whose `to: 'cancelled'` edge reverses it. */
export const DOCUMENT_REVERSAL_OWNER = 'transition_document';

/** The owner token of a vendor bill's purchase entry. */
export const VENDOR_BILL_REVERSAL_OWNER = 'void_vendor_bill';

/** D237 / A47: the owner token of a supplier Anzahlung's own posting (its set-offs and refunds stay raw). */
export const SUPPLIER_PREPAYMENT_REVERSAL_OWNER = 'void_supplier_prepayment';

/** US-A47.5: the verb that takes a set-off of an Anzahlung back with every entry it booked. */
export const SUPPLIER_PREPAYMENT_APPLICATION_REVERSAL_OWNER = 'release_supplier_prepayment_application';

/** US-A47.7: the same for its refunds and write-offs. */
export const SUPPLIER_PREPAYMENT_USE_REVERSAL_OWNER = 'release_supplier_prepayment_use';

/** D237 / A49: the owner token of a supplier credit note's posting. */
export const VENDOR_CREDIT_REVERSAL_OWNER = 'void_vendor_credit';

/** The owner token of an H04 depreciation run's journal. */
export const DEPRECIATION_RUN_REVERSAL_OWNER = 'asset_depreciation_run_reverse';

/** The owner token of a J06 inventory valuation run's journal (an opening run included). */
export const INVENTORY_VALUATION_REVERSAL_OWNER = 'inventory_valuation_reverse';

/** The owner token of a J04 landed-cost voucher's allocation journal (D141 follow-up 2). */
export const LANDED_COST_REVERSAL_OWNER = 'landed_cost_reverse';

/** The owner token of an E02 expense claim's approve posting (D168). */
export const EXPENSE_CLAIM_REVERSAL_OWNER = 'expense_claim_reverse';

/** The owner token of an A15 dunning run's fee entry (D169). */
export const DUNNING_FEE_REVERSAL_OWNER = 'dunning_fee_reverse';

/** The owner token of an H02/H06/H07 asset event's entry (acquisition, capitalisation, opening, disposal; D170). */
export const ASSET_TRANSACTION_REVERSAL_OWNER = 'asset_transaction_reverse';

/** D170: an asset event's entry belongs to the register's undo verb while an ORIGINAL event row names it
 * (a compensating `*_reversal` row names a mirror, which is owned through the walk anyway). */
function assetEventOwner(types: readonly string[]): OwnerResolver {
  return (ctx, entryId) => {
    const row = ctx.store.db
      .prepare(`SELECT 1 AS p FROM asset_transaction WHERE workspace_id = ? AND journal_entry_id = ? AND type IN (${types.map(() => '?').join(', ')}) LIMIT 1`)
      .get(ctx.workspaceId, entryId, ...types);
    return row !== undefined ? ASSET_TRANSACTION_REVERSAL_OWNER : null;
  };
}

/** D241 an-ch-private-use: a private-share posting's entry belongs to `asset_private_share_reverse`. */
export const PRIVATE_SHARE_REVERSAL_OWNER = 'asset_private_share_reverse';

/** The owner token of an A34 wage journal posting's entry (D171). */
export const WAGE_JOURNAL_REVERSAL_OWNER = 'wage_journal_reverse';

/**
 * A47: the verb of a use of an Anzahlung that only it may take back, or null. One that booked more than one entry: a single
 * mirror would leave the rest of it standing. And a set-off something else can rest on: it pays an Anzahlungsrechnung, or an
 * input VAT was kept on the same bill (M6, O4). The other uses are taken back here too.
 */
function verbOfPrepaymentUse(ctx: WorkspaceContext, entryId: string): string | null {
  const own = ctx.store.db
    .prepare(
      `SELECT @setOff AS verb FROM supplier_prepayment_application WHERE workspace_id = @ws AND (difference_entry_id IS NOT NULL OR rounding_entry_id IS NOT NULL) AND @entry IN (entry_id, difference_entry_id, rounding_entry_id)
       UNION ALL SELECT @setOff FROM supplier_prepayment_application u WHERE u.workspace_id = @ws AND u.entry_id = @entry AND (
         EXISTS (SELECT 1 FROM vendor_bill_prepayment mark WHERE mark.workspace_id = @ws AND mark.vendor_bill_id = u.vendor_bill_id)
         OR EXISTS (SELECT 1 FROM supplier_prepayment_application k WHERE k.workspace_id = @ws AND k.vendor_bill_id = u.vendor_bill_id AND k.vat_choice = 'keep'))
       UNION ALL SELECT @use FROM supplier_prepayment_refund WHERE workspace_id = @ws AND (difference_entry_id IS NOT NULL OR rounding_entry_id IS NOT NULL) AND @entry IN (entry_id, difference_entry_id, rounding_entry_id)
       UNION ALL SELECT @use FROM supplier_prepayment_write_off WHERE workspace_id = @ws AND rounding_entry_id IS NOT NULL AND @entry IN (entry_id, rounding_entry_id)
       LIMIT 1`,
    )
    .get({ ws: ctx.workspaceId, entry: entryId, setOff: SUPPLIER_PREPAYMENT_APPLICATION_REVERSAL_OWNER, use: SUPPLIER_PREPAYMENT_USE_REVERSAL_OWNER }) as { verb: string } | undefined;
  return own?.verb ?? null;
}

export const OWNED_REVERSAL_SOURCES: Readonly<Record<string, string | OwnerResolver>> = {
  [VAT_SETTLEMENT_SOURCE]: 'vat_settlement_reverse',
  [ACCRUAL_SOURCE]: 'accrual_reverse',
  [FX_SOURCE]: 'fx_revaluation_reverse',
  [PROVISION_SOURCE]: (ctx, entryId) => {
    const release = ctx.store.db
      .prepare('SELECT id FROM provision_release WHERE workspace_id = ? AND entry_id = ?')
      .get(ctx.workspaceId, entryId) as { id: string } | undefined;
    return release === undefined ? 'provision_reverse' : 'provision_release_reverse';
  },
  camt: (ctx, entryId) => {
    const live = ctx.store.db
      .prepare('SELECT 1 AS p FROM bank_line_decision WHERE workspace_id = ? AND entry_id = ? AND superseded_at IS NULL LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (live !== undefined) return 'reopen_bank_line';
    // D216 W3: an entry of a payout breakdown that carries no bank leg (an earlier MWST period's, or a member's
    // under `members_via_clearing`) belongs to its line's booking while that booking is live: reversed alone it
    // would hand its members back to the import while the line's entry still books the rest.
    const side = ctx.store.db
      .prepare(
        `SELECT 1 AS p FROM journal_entry e JOIN bank_line_decision d ON d.workspace_id = e.workspace_id AND d.superseded_at IS NULL
          WHERE e.workspace_id = ? AND e.id = ? AND e.idempotency_key LIKE 'payout-side-%'
            AND substr(e.idempotency_key, 1, length('payout-side-' || d.bank_txn_id || '-')) = 'payout-side-' || d.bank_txn_id || '-'
          LIMIT 1`,
      )
      .get(ctx.workspaceId, entryId);
    if (side !== undefined) return 'reopen_bank_line';
    // D178 E3 (critic E3-R2-1, D141.3): a VAT clearing of a received Anzahlung (applied to an invoice, or
    // corrected for a refund) is owned by the bank line while the Guthaben's payment stands: reversed alone
    // it would put the tax on 2200 twice. `reopen_bank_line` reverses it with the payment (the payment is
    // reversed first, so this clause no longer holds when the reopen gets to the clearing).
    const clearing = ctx.store.db
      .prepare(
        `SELECT 1 AS p FROM bank_anzahlung_vat_clearing c JOIN payment pay ON pay.workspace_id = c.workspace_id AND pay.id = c.payment_id
          WHERE c.workspace_id = ? AND c.entry_id = ? AND pay.status = 'posted' LIMIT 1`,
      )
      .get(ctx.workspaceId, entryId);
    if (clearing !== undefined) return 'reopen_bank_line';
    const reversed = ctx.store.db
      .prepare("SELECT 1 AS p FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' LIMIT 1")
      .get(ctx.workspaceId, entryId);
    return reversed !== undefined ? 'reopen_bank_line' : null;
  },
  purchase: (ctx, entryId) => {
    const bill = ctx.store.db
      .prepare('SELECT 1 AS p FROM vendor_bill WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (bill !== undefined) return VENDOR_BILL_REVERSAL_OWNER;
    // D237: a correction of a posted bill (reclass, VAT code) is reversed with the bill's void, never alone:
    // reversed alone it would put the bill back on its old account while the bill reads the new one.
    const correction = ctx.store.db
      .prepare('SELECT 1 AS p FROM vendor_bill_correction WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (correction !== undefined) return VENDOR_BILL_REVERSAL_OWNER;
    // D237 / A49: a credit note's posting is reversed by its own void, which releases its applications.
    const credit = ctx.store.db
      .prepare('SELECT 1 AS p FROM vendor_credit WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (credit !== undefined) return VENDOR_CREDIT_REVERSAL_OWNER;
    // D341: the exchange difference of a set-off belongs to the set-off: its release or the credit's void takes it back.
    const applied = ctx.store.db
      .prepare('SELECT 1 AS p FROM vendor_credit_application WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (applied !== undefined) return VENDOR_CREDIT_REVERSAL_OWNER;
    // A47: so does the last Rappen of a credit note that emptied a foreign Anzahlung.
    const rounding = ctx.store.db.prepare('SELECT 1 AS p FROM supplier_prepayment_credit_rounding WHERE workspace_id = ? AND entry_id = ? LIMIT 1').get(ctx.workspaceId, entryId);
    if (rounding !== undefined) return VENDOR_CREDIT_REVERSAL_OWNER;
    // D237 / A47: an Anzahlung's own posting is reversed by its void; a set-off or a refund reverses raw and the
    // record follows the ledger (it stops counting).
    const prepayment = ctx.store.db
      .prepare('SELECT 1 AS p FROM supplier_prepayment WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (prepayment !== undefined) return SUPPLIER_PREPAYMENT_REVERSAL_OWNER;
    return verbOfPrepaymentUse(ctx, entryId);
  },
  invoice: documentOwner,
  credit_note: documentOwner,
  asset_depreciation: (ctx, entryId) => {
    const run = ctx.store.db
      .prepare('SELECT 1 AS p FROM asset_depreciation_run WHERE workspace_id = ? AND journal_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (run !== undefined) return DEPRECIATION_RUN_REVERSAL_OWNER;
    // D241 an-ch-extra: an extra depreciation or impairment entry belongs to the register's undo verb.
    return assetEventOwner(['extra_depreciation', 'impairment', 'cost_reduction_depreciation'])(ctx, entryId);
  },
  inventory_valuation: (ctx, entryId) => {
    const run = ctx.store.db
      .prepare('SELECT 1 AS p FROM inventory_valuation_run WHERE workspace_id = ? AND journal_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return run !== undefined ? INVENTORY_VALUATION_REVERSAL_OWNER : null;
  },
  // D243 R04: by ROW. A counter sale names its posting as `pos_sale.entry_id`; reversed alone its record
  // would still read as sold (and refundable). `pos_sale_void` is its one door. A refund's entry is owned the
  // same way: it is corrected by a new sale, never by a raw Storno.
  pos: (ctx, entryId) => {
    const sale = ctx.store.db
      .prepare('SELECT 1 AS p FROM pos_sale WHERE workspace_id = ? AND entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return sale !== undefined ? 'pos_sale_void' : null;
  },
  // D141 follow-up 2: the row-backed source that had an undo verb all along. A raw Storno left the voucher
  // `allocated` and its receipt layers carrying a capitalised cost the GL no longer did.
  landed_cost: (ctx, entryId) => {
    const voucher = ctx.store.db
      .prepare('SELECT 1 AS p FROM landed_cost_voucher WHERE workspace_id = ? AND journal_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return voucher !== undefined ? LANDED_COST_REVERSAL_OWNER : null;
  },
  // D168: by ROW. A claim names its approve posting as `posted_entry_id` (and, D240, an owner-account
  // settlement as `settlement_entry_id`); an `expense_claim` entry no
  // claim names stays reversible raw (C16a's reasoning for `payment`).
  expense_claim: (ctx, entryId) => {
    const claim = ctx.store.db
      .prepare('SELECT 1 AS p FROM expense_claim WHERE workspace_id = ? AND (posted_entry_id = ? OR settlement_entry_id = ?) LIMIT 1')
      .get(ctx.workspaceId, entryId, entryId);
    return claim !== undefined ? EXPENSE_CLAIM_REVERSAL_OWNER : null;
  },
  // D169: by ROW. A run names its fee posting as `fee_entry_id`; a `dunning` entry no run names stays
  // reversible raw (C16a's reasoning for `payment`). The key is A15's `DUNNING_SOURCE`, spelled out
  // because importing it from the dunning module would close an import cycle through A02.
  dunning: (ctx, entryId) => {
    const run = ctx.store.db
      .prepare('SELECT 1 AS p FROM dunning_run WHERE workspace_id = ? AND fee_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return run !== undefined ? DUNNING_FEE_REVERSAL_OWNER : null;
  },
  // D170: by ROW. An `asset_acquisition` entry (acquisition, capitalisation or opening) or an
  // `asset_disposal` entry no event row names stays reversible raw (C16a's reasoning for `payment`).
  // D241 an-stamm-split: the split's self-cancelling entry belongs to the register's undo as well.
  asset_acquisition: assetEventOwner(['acquisition', 'additional_capitalisation', 'opening', 'split_out', 'expensed', 'cost_reduction']),
  asset_disposal: assetEventOwner(['disposal']),
  // D241 an-ch-private-use: by ROW, like the run's entries.
  asset_private_share: (ctx, entryId) => {
    const post = ctx.store.db
      .prepare('SELECT 1 AS p FROM asset_private_share_post WHERE workspace_id = ? AND journal_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return post !== undefined ? PRIVATE_SHARE_REVERSAL_OWNER : null;
  },
  // D171: by ROW, never by source. `import` is shared: A04's opening balances and the migration openings
  // post it too, and those stay reversible raw (their own undo is `migration_rollback_step`). Only an
  // entry a `wage_journal_posts` row names belongs to `wage_journal_reverse`; the key is A34's
  // `WAGE_JOURNAL_SOURCE`, spelled out because importing it from the payroll module would close an
  // import cycle through A02.
  // (G09 critic B1: an entry a committed sub-ledger step tied out against is held for EVERY caller, whatever
  // its source, by `migrationTieoutHold` in `reverse` below; it is not a per-source rule.)
  import: (ctx, entryId) => {
    const posting = ctx.store.db
      .prepare('SELECT 1 AS p FROM wage_journal_posts WHERE workspace_id = ? AND posted_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return posting !== undefined ? WAGE_JOURNAL_REVERSAL_OWNER : null;
  },
  // D248 round 3, by ROW: a Kassensturz names its difference entry as `cash_count.difference_entry_id`. A count stands
  // iff it has no `cash_count_reversal` row, so its money moves only through the count verbs: reversed raw, the
  // difference left the books while the count still stood (or, reversing the verb's own storno, came back while the
  // count read reversed). The mirrors resolve through the walk, so every storno of it is owned too. A `manual` entry
  // no count names stays reversible raw. The token is `CASH_COUNT_REVERSAL_OWNER`, spelled out because importing it
  // from the cash module would close an import cycle through A02.
  manual: (ctx, entryId) => {
    const count = ctx.store.db
      .prepare('SELECT 1 AS p FROM cash_count WHERE workspace_id = ? AND difference_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    if (count !== undefined) return 'reverse_cash_count';
    // J02 US-J02.10: a kept deposit goes back with `container_keep` takeBack, or the containers would stay counted as kept.
    const keep = ctx.store.db.prepare('SELECT 1 AS p FROM container_keep WHERE workspace_id = ? AND entry_id = ? LIMIT 1').get(ctx.workspaceId, entryId);
    return keep !== undefined ? 'container_keep' : null;
  },
  payment: (ctx, entryId) => {
    const payment = ctx.store.db
      .prepare('SELECT 1 AS p FROM payment WHERE workspace_id = ? AND journal_entry_id = ? LIMIT 1')
      .get(ctx.workspaceId, entryId);
    return payment !== undefined ? 'reverse_payment' : null;
  },
};

const ORIGINAL_SQL = 'SELECT id, status, source, date, description, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?';

/**
 * The rows that follow the ledger instead of a verb of their own (A47, A49): a set-off or a refund counts until its entry
 * is reversed. They read the reversal, not what became of it: a reversal of that reversal would move the ledger back
 * while the row stays undone, and 2000 or 1190 would no longer equal its list. So the act is done again by its verb.
 */
const UNDONE_FOR_GOOD: readonly { readonly table: string; readonly verb: string }[] = [
  { table: 'supplier_prepayment_application', verb: 'apply_supplier_prepayment' },
  { table: 'supplier_prepayment_refund', verb: 'refund_supplier_prepayment' },
  { table: 'supplier_prepayment_write_off', verb: 'write_off_supplier_prepayment' },
  { table: 'vendor_credit_refund', verb: 'refund_vendor_credit' },
  // US-E02.14: money a person paid back; taken back once, it is recorded anew, never revived under a changed debt.
  { table: 'expense_debt_settlement', verb: 'expense_debt_settle' },
];

function verbToDoAgain(ctx: WorkspaceContext, entryId: string): string | null {
  const row = UNDONE_FOR_GOOD.find(({ table }) => ctx.store.db.prepare(`SELECT 1 AS p FROM ${table} WHERE workspace_id = ? AND entry_id = ? LIMIT 1`).get(ctx.workspaceId, entryId) !== undefined);
  // B1: a first balance, a net-pay run or an advance follows the link of its Bankkonto, which its storno set free.
  return row?.verb ?? bankActToBookAgain(ctx, entryId);
}

/**
 * US-A49.6, the fourth door: a prepayment set off against a bill in a live payment run. The run was made from what is
 * open on the bill now; with the set-off taken away the paid run could no longer be booked.
 */
function inRunRefusal(ctx: WorkspaceContext, entryId: string, vendorBillId: string): Err | null {
  const batchId = liveRunHoldingBill(ctx, vendorBillId);
  return batchId === null ? null : (err('in_payment_run', { entryId, vendorBillId, batchId, hint: LIVE_RUN_HINT }) as Err);
}

/** The bill a prepayment's set-off entry settles, or null when the entry is none. */
function billOfSetOff(ctx: WorkspaceContext, entryId: string): string | null {
  const row = ctx.store.db.prepare('SELECT vendor_bill_id AS bill FROM supplier_prepayment_application WHERE workspace_id = ? AND entry_id = ?').get(ctx.workspaceId, entryId) as { bill: string } | undefined;
  return row?.bill ?? null;
}

/** D328: whose act a closing entry is. No verb takes one back. */
const YEAR_CLOSE_OWNER = 'close_year';

/** The entry a chain of mirrors began with, and how many mirrors lie between. */
function rootOf(ctx: WorkspaceContext, original: OriginalRow): { row: OriginalRow; hops: number } {
  let row = original;
  let hops = 0;
  for (; row.source === 'reversal' && row.reverses_entry_id !== null && hops < MAX_MIRROR_HOPS; hops += 1) {
    const parent = ctx.store.db.prepare(ORIGINAL_SQL).get(ctx.workspaceId, row.reverses_entry_id) as OriginalRow | undefined;
    if (parent === undefined) break;
    row = parent;
  }
  return { row, hops };
}

/**
 * Who owns the reversal of `original`, or null when anyone may reverse it. A mirror is resolved
 * through what it mirrors: a `reversal` of an owned entry is owned by the same verb.
 */
function ownerOf(ctx: WorkspaceContext, original: OriginalRow): { verb: string; ownedEntryId: string; source: string } | null {
  const { row, hops } = rootOf(ctx, original);
  // D328: an entry a year close wrote. The year behind it is sealed, so its mirror could only land in a later year and
  // would put the closed result there a second time. Nothing reverses it (D129 Q1); `close_year` is named as the act it
  // belongs to and `reverse` answers `closing_entry_final`. A mirror of one, booked before this rule, may be taken back:
  // that is the repair, and it puts the close back in force.
  if (row.source === 'close') return hops % 2 === 0 ? { verb: YEAR_CLOSE_OWNER, ownedEntryId: row.id, source: row.source } : null;
  // Only the taking back of a reversal: a third one, on a book that holds such a pair from before this rule, repairs it.
  const again = hops % 2 === 1 ? verbToDoAgain(ctx, row.id) : null;
  if (again !== null) return { verb: again, ownedEntryId: row.id, source: row.source };
  const rule = OWNED_REVERSAL_SOURCES[row.source];
  if (rule === undefined) return null;
  const verb = typeof rule === 'string' ? rule : rule(ctx, row.id);
  return verb === null ? null : { verb, ownedEntryId: row.id, source: row.source };
}

interface ReversalRow {
  id: string;
  idempotency_key: string | null;
}

interface OriginalLineRow {
  account_id: string;
  cost_center_id: string | null;
  debit_minor: number;
  credit_minor: number;
  base_debit_minor: number;
  base_credit_minor: number;
  currency: string;
  fx_rate: string | null;
  tax_code: string | null;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  supply_date: string | null;
  ic_partner_company: string | null;
  id: string;
}

/**
 * What a successful reversal sends back: the id of the MIRROR entry, never the target's.
 *
 * The name matters more here than almost anywhere else in A02, which is why it is declared. Both
 * success paths answer with `reversalId` (a fresh reversal, and an idempotent replay of one), and so
 * does the `already_reversed` rejection. A consumer that read `entryId` here, the name the two
 * neighbouring verbs use, would have got `unknown` from the open `Result` and `undefined` on screen.
 */
export type ReverseEntryOk = {
  /** The id of the reversing entry now posted. Stable across an idempotent retry of the same key. */
  readonly reversalId: string;
};

/** The reversal every caller reaches, the `reverse_entry` tool included: an owned source is refused. */
/** Who takes a posted entry back, when `reverse_entry` itself refuses it. */
export type ReversalOwner = { readonly verb: string; readonly bankTxnId?: string; readonly dataClasses?: readonly string[]; readonly recordId?: string };

/**
 * The record that owns an entry, where a reader can open it on its own: the payment, the supplier invoice (also for a
 * correction of it), the document, the dunning run. With the right that reads that record; the id only, never a name.
 */
const OWNER_RECORD: Readonly<Record<string, { readonly right: string; readonly sql: string }>> = {
  reverse_payment: { right: 'read_sales', sql: 'SELECT id FROM payment WHERE workspace_id = @ws AND journal_entry_id = @entry' },
  void_vendor_bill: {
    right: 'read_books',
    sql: `SELECT id FROM vendor_bill WHERE workspace_id = @ws AND entry_id = @entry
          UNION SELECT vendor_bill_id FROM vendor_bill_correction WHERE workspace_id = @ws AND entry_id = @entry`,
  },
  transition_document: { right: 'read_sales', sql: 'SELECT id FROM document WHERE workspace_id = @ws AND posted_entry_id = @entry' },
  dunning_fee_reverse: { right: 'read_sales', sql: 'SELECT id FROM dunning_run WHERE workspace_id = @ws AND fee_entry_id = @entry' },
};

/** `{recordId}` when exactly one record owns the entry and the caller may read it, else nothing. */
function ownerRecordOf(ctx: WorkspaceContext, verb: string, ownedEntryId: string): { recordId?: string } {
  const rule = OWNER_RECORD[verb];
  if (rule === undefined || !ctx.capabilities.assert(rule.right).ok) return {};
  const rows = ctx.store.db.prepare(rule.sql).all({ ws: ctx.workspaceId, entry: ownedEntryId }) as { id: string }[];
  return rows.length === 1 ? { recordId: (rows[0] as { id: string }).id } : {};
}

/**
 * The owner `reverse_entry` would name for this entry, or null when it may be reversed here: the same three checks in
 * the same order as `reverse` below, read only. `get_entry` reports it, so a page says where before anyone tries.
 */
export function reversalOwnerOf(ctx: WorkspaceContext, entryId: string): ReversalOwner | null {
  const original = ctx.store.db.prepare(ORIGINAL_SQL).get(ctx.workspaceId, entryId) as OriginalRow | undefined;
  if (original === undefined || original.status !== 'posted') return null;
  const holder = claimHolderOf(ctx, entryId);
  // The line itself only to who may read the bank; the verb says enough to everyone else.
  if (holder !== null) return { verb: 'reopen_bank_line', ...(ctx.capabilities.assert('read_sales').ok ? { bankTxnId: holder } : {}) };
  const held = tieoutHoldRefusal(ctx, entryId, original.source) as { verb?: unknown; dataClasses?: unknown } | undefined;
  if (held !== undefined && typeof held.verb === 'string') {
    return { verb: held.verb, ...(Array.isArray(held.dataClasses) ? { dataClasses: held.dataClasses as string[] } : {}) };
  }
  const owned = ownerOf(ctx, original);
  return owned === null ? null : { verb: owned.verb, ...ownerRecordOf(ctx, owned.verb, owned.ownedEntryId) };
}

export function reverseEntry(ctx: WorkspaceContext, input: ReverseEntryInput): Result<ReverseEntryOk> {
  return reverse(ctx, input, null);
}

/**
 * The reversal an OWNING verb performs on its own source. Not registered as a tool, not reachable
 * through one, and not on the ledger index (the P3 guard pins that list): an owning verb imports it
 * by module path. `owner` is a code-level argument, never an input field, so it cannot be forged over
 * the MCP or REST boundary.
 */
export function reverseOwnedEntry(ctx: WorkspaceContext, input: ReverseEntryInput, owner: string): Result<ReverseEntryOk> {
  return reverse(ctx, input, owner);
}

/**
 * The mirror an owning verb books TOGETHER with its entry (an accrual and its Rückbuchung, a revaluation and its Storno of the
 * next day). Nobody takes anything back, so the right to cancel is not asked for.
 */
export function bookMirrorWithEntry(ctx: WorkspaceContext, input: ReverseEntryInput, owner: string): Result<ReverseEntryOk> {
  return reverse(ctx, input, owner, null, true);
}

/**
 * The scopes an ENGINE-INTERNAL composite reverses an entry under (K1, 04.10.2026), the reversal twin of
 * `postEntryInternal`. A reversal's identity is `(target, key)`, so a composite that reverses an entry
 * the public `reverse_entry` can also reach, under a key DERIVED from its own (`migrollback:<step>:<key>`),
 * could be pre-empted: a caller reversed the same entry first under that key (at a date of its own
 * choosing) and the composite replayed it as its own reversal. Under an internal scope the identity is
 * `(scope, target, key)`, a shape no public call can produce. A closed literal union, never an input field.
 */
export const K1_INTERNAL_REVERSE_SCOPES = ['migration_rollback_step_internal'] as const;
export type InternalReverseScope = (typeof K1_INTERNAL_REVERSE_SCOPES)[number];

/** `reverseEntry` under an engine-internal scope. Not on any wire and not on the ledger index. */
export function reverseEntryInternal(ctx: WorkspaceContext, input: ReverseEntryInput, scope: InternalReverseScope): Result<ReverseEntryOk> {
  return reverse(ctx, input, null, scope);
}

/** Whether a reversal may carry a typed day before the entry it takes back. */
export const REVERSE_BEFORE_ENTRY_KEY = 'ledger.reverse_before_entry';

/**
 * fix-reverse-early (23.12.2026): until its own day the books do not hold an entry, so a typed day before it would take
 * back what is not there yet, and a closed look at the days between would show the money the wrong way round. Asked of the
 * public verb only: an owning verb dates its mirror by its own record's rules.
 */
function earlyReversalRefusal(ctx: WorkspaceContext, original: Pick<OriginalRow, 'id' | 'date'>, date: string | undefined): Err | null {
  if (date === undefined || date >= original.date) return null;
  // A47: a use of an Anzahlung is never taken back before its own day, or it would be undone on days it was not yet made.
  const settled = verbToDoAgain(ctx, original.id);
  if (settled?.endsWith('_supplier_prepayment')) return err('invalid_input', { field: 'date', reason: 'before the use', earliestDate: original.date });
  if (getSetting<string>(ctx, REVERSE_BEFORE_ENTRY_KEY) === 'allow') return null;
  return err('reversal_before_entry', { field: 'date', entryId: original.id, entryDate: original.date, setting: REVERSE_BEFORE_ENTRY_KEY });
}

/**
 * The early day, asked when an agent files a reversal, so a Vorschlag nobody could approve is never queued. An entry the
 * verb answers differently (gone, a draft, reversed already, owned elsewhere) is left to the verb.
 */
export function prevalidateReverseEntry(ctx: WorkspaceContext, input: ReverseEntryInput): Result | undefined {
  if (typeof input.entryId !== 'string' || optionalDate(input.date, 'date') !== null) return undefined;
  const original = ctx.store.db.prepare(ORIGINAL_SQL).get(ctx.workspaceId, input.entryId) as OriginalRow | undefined;
  if (original === undefined || original.status !== 'posted' || reversalOwnerOf(ctx, original.id) !== null) return undefined;
  const reversed = ctx.store.db.prepare('SELECT 1 AS p FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?').get(ctx.workspaceId, original.id);
  return reversed === undefined ? (earlyReversalRefusal(ctx, original, input.date) ?? resendHoldRefusal(ctx, original.id)) : undefined;
}

function reverse(ctx: WorkspaceContext, input: ReverseEntryInput, owner: string | null, scope: InternalReverseScope | null = null, withItsEntry = false): Result<ReverseEntryOk> {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const mayNotCancel = scope !== null || withItsEntry ? null : cancelRefused(ctx, owner === null);
  if (mayNotCancel !== null) return mayNotCancel;

  const guard =
    requireString(input.entryId, 'entryId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.description, 'description');
  if (guard) return guard;

  const original = ctx.store.db.prepare(ORIGINAL_SQL).get(ctx.workspaceId, input.entryId) as OriginalRow | undefined;
  if (original === undefined) {
    return err('not_found', { entryId: input.entryId });
  }
  if (original.status !== 'posted') {
    return err('not_posted', { entryId: input.entryId });
  }
  // A39 L3: a leg a live bank-line decision holds is released only by that line's own undo, for EVERY
  // caller (the owning verbs too): the Storno would otherwise leave the line reading booked or matched
  // on money that is gone.
  const holder = claimHolderOf(ctx, input.entryId);
  if (holder !== null) {
    return err('owned_by', {
      verb: 'reopen_bank_line',
      bankTxnId: holder,
      entryId: input.entryId,
      source: original.source,
      ownedEntryId: input.entryId,
      ownedSource: original.source,
    });
  }
  // G09 critic B1 (02.12.2026): a migrated stock or asset register posts nothing and was tied out, at commit,
  // against the exact entries recorded here. Reversing one of them would leave the register at its value
  // while the GL moved, so every caller (the owning verbs and the migration's own internal reversals too) is
  // refused until the step that recorded it is rolled back.
  // The refusal itself lives in `postEntry`'s reversesEntryId check, the chokepoint every reversal passes;
  // it is read here first only so the person's override (D172) can release the hold in the same transaction
  // as the mirror. The override is the public verb's alone: an owning verb or an internal scope never
  // carries one, and an agent seat or the system is refused (a stored rule never reaches here: the automation input denylist refuses it).
  const held = tieoutHoldRefusal(ctx, input.entryId, original.source);
  let overrideReason: string | null = null;
  if (held !== undefined) {
    const given = input.overrideReason;
    if (given !== undefined && given !== null && typeof given !== 'string') {
      return err('invalid_input', { field: 'overrideReason', reason: 'overrideReason must be text' });
    }
    const trimmed = typeof given === 'string' ? given.trim() : '';
    if (trimmed.length === 0 || owner !== null || scope !== null) return held;
    if (trimmed.length > 500) return err('invalid_input', { field: 'overrideReason', reason: 'overrideReason is at most 500 characters' });
    if (isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system') {
      return err('human_only', {
        verb: 'reverse_entry',
        entryId: input.entryId,
        reason: 'reversing an entry a data migration step tied out against is a person\'s act; an agent rolls the step back under migration_rollback_step or asks a person',
      });
    }
    overrideReason = trimmed;
  }
  const owned = ownerOf(ctx, original);
  if (owned !== null && owned.verb === YEAR_CLOSE_OWNER) {
    const closed = ctx.store.db.prepare(ORIGINAL_SQL).get(ctx.workspaceId, owned.ownedEntryId) as OriginalRow;
    return err('closing_entry_final', {
      entryId: input.entryId,
      year: fiscalYearOf(closed.date, fiscalYearStartOf(ctx)),
      reason: 'a closing entry is never reversed: the year it closed is sealed, and its mirror would count that result again in a later year',
      hint: 'Correct a sealed year with a booking of its own in the new year (post_entry), dated in the open year.',
    });
  }
  if (owned !== null && owner !== owned.verb) {
    return err('owned_by', { verb: owned.verb, entryId: input.entryId, source: original.source, ownedEntryId: owned.ownedEntryId, ownedSource: owned.source, ...ownerRecordOf(ctx, owned.verb, owned.ownedEntryId) });
  }

  // An owning verb asked for its own rights; an internal reversal belongs to the act that runs it.
  if (owner === null && scope === null) {
    const missing = undoRightMissing(ctx, rootOf(ctx, original).row.id);
    if (missing !== null) return missing;
  }

  // The reversal's idempotency identity is (this target, this key). Folding the target into the key
  // keeps two reversals of DIFFERENT entries that happen to share a client key from colliding in the
  // shared reverse_entry namespace (which would make the second a silent no-op returning the wrong
  // reversal). JSON-encoding the pair is an injective, delimiter-safe encoding of (target, key).
  const scopedKey = JSON.stringify(scope === null ? [input.entryId, input.idempotencyKey] : [scope, input.entryId, input.idempotencyKey]);

  // An entry is reversed at most once. If a reversal already exists and it carries this same scoped
  // key, the caller is retrying, so replay it; otherwise the entry is genuinely already reversed.
  const existing = ctx.store.db
    .prepare('SELECT id, idempotency_key FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?')
    .get(ctx.workspaceId, input.entryId) as ReversalRow | undefined;
  if (existing !== undefined) {
    if (existing.idempotency_key === scopedKey) {
      return ok({ reversalId: existing.id });
    }
    return err('already_reversed', { reversalId: existing.id });
  }

  // After the replay: a retry answers what it answered, whatever the setting says now.
  const early = owner === null && scope === null ? earlyReversalRefusal(ctx, original, input.date) : null;
  if (early !== null) return early;
  // A rule that reverses a booking follows `automation.cancel_posted`; an owning verb has asked already.
  if (owner === null && scope === null) {
    const judged = judgePostedCancel(ctx, 'reverse_entry', { ...input }, { entryId: input.entryId });
    // Inside a firing under `propose` the answer is the Vorschlag, not a reversal: only the verb's own door meets it.
    if (judged !== null) return judged as Result<ReverseEntryOk>;
  }

  const originalLines = ctx.store.db
    .prepare(
      'SELECT id, account_id, cost_center_id, debit_minor, credit_minor, base_debit_minor, base_credit_minor, currency, fx_rate, tax_code, tax_base_minor, tax_amount_minor, supply_date, ic_partner_company FROM journal_line WHERE entry_id = ?',
    )
    .all(input.entryId) as OriginalLineRow[];
  // D285 KR1 (US-A01.K28): the project each line carries, through THE reader (the column, else the link).
  const lineProjects = projectsOfEntry(ctx, input.entryId);

  const mirror: LineInput[] = originalLines.map((line) => {
    const m: LineInput =
      line.debit_minor > 0
        ? { account: line.account_id, credit: line.debit_minor }
        : { account: line.account_id, debit: line.credit_minor };
    // §H-FX (A13 §4b.2, shape S7): a FOREIGN entry's mirror RESTATES the stored base amounts
    // verbatim, on the other side, through the stated-base seam. For every entry whose bases came
    // from the side-total allocation this is bit-identical to re-allocating (the mirror's side
    // totals and line order match, so `allocateBase` reproduces the same figures); for an entry
    // that STATED its bases (a partial credit note's released-base slices) it is the only correct
    // answer: a cancelled partial must give back exactly the base slice it took, and a fresh
    // allocation would give back a different one. A base-currency entry states nothing, exactly as
    // before, so the pre-A13 write path is untouched byte for byte.
    if (line.fx_rate !== null) {
      m.baseAmountMinor = line.debit_minor > 0 ? line.base_debit_minor : line.base_credit_minor;
    }
    if (line.cost_center_id !== null) m.costCenter = line.cost_center_id;
    // A46 K2 (US-A46.85): the reversing line carries the partner of the line it mirrors.
    if (line.ic_partner_company !== null) m.partner = line.ic_partner_company;
    // D285 KR1 (US-A01.K28): the reversing line carries the project of the line it mirrors (the mirror check in
    // `postEntry` compares it), so the reversal nets the project to zero, whatever `ledger.project_on_line` says now.
    const project = lineProjects.get(line.id);
    if (project !== undefined) m.project = project;
    if (line.tax_code !== null) {
      m.taxCode = line.tax_code;
      if (line.tax_base_minor !== null) m.taxBase = -line.tax_base_minor;
      if (line.tax_amount_minor !== null) m.taxAmount = -line.tax_amount_minor;
      // The Leistungsdatum is carried EXPLICITLY, for the same reason the original's FX rate is
      // (see below) and not merely for tidiness: it selects the ESTV Ziffer VINTAGE. A December
      // 2023 supply reversed in 2026 must credit back the Ziffer it was declared on (302), not
      // today's (303). Reversed without it, the target and its mirror land on DIFFERENT form lines
      // and neither cancels, while every account and the 2200 reconciliation still net to zero.
      if (line.supply_date !== null) m.supplyDate = line.supply_date;
    }
    return m;
  });

  // A reversal is dated today (OR 957a: correct in the open period), not the original date, unless the
  // caller chooses a date, and never before the entry it takes back: one dated ahead is reversed on its own
  // day, for every caller that names none (a cancelled invoice or credit note, a private share taken back, a rolled back migration step).
  // Description carries the original's, locale-neutral (P11); the GUI renders the localized "Storno"
  // treatment from the reversal glyph and cross-link.
  const description = input.description ?? original.description ?? undefined;

  // §H-FX: the mirror carries the ORIGINAL's currency and rate, passed EXPLICITLY rather than looked
  // up. Two reasons, both load-bearing. A reversal must undo the CHF the books actually carry, and
  // today's rate would undo a different number. And a correction must never be blocked by a rate
  // that has gone stale or was never recorded for the correction's date: an entry you cannot reverse
  // is an entry you can only fix by editing, which §H-AUDIT forbids.
  const first = originalLines[0];
  const currency = first?.currency ?? undefined;
  const fxRate = first?.fx_rate ?? undefined;

  const today = bookToday(ctx);
  const setOffBill = billOfSetOff(ctx, input.entryId);
  const post = (): ReturnType<typeof postEntry> =>
    (setOffBill === null ? null : inRunRefusal(ctx, input.entryId, setOffBill)) ??
    postEntry(ctx, {
      date: input.date ?? (original.date > today ? original.date : today),
      source: 'reversal',
      reversesEntryId: input.entryId,
      idempotencyKey: scopedKey,
      lines: mirror,
      ...(description !== undefined ? { description } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(fxRate !== undefined && fxRate !== null ? { fxRate } : {}),
    });

  if (overrideReason === null) {
    // A set-off asks for a live run under the write lock, so a run another process just made is seen too.
    const posted = setOffBill === null ? post() : ctx.store.tx(post);
    if (!posted.ok) return posted;
    return ok({ reversalId: posted.entryId });
  }

  // D172 override: release the hold, audit the act, post the mirror, all or nothing. A refused post rolls the
  // release back, so the hold never lifts without the reversal it was lifted for.
  const reason = overrideReason;
  try {
    return ctx.store.tx(() => {
      releaseTieoutHoldFor(ctx, input.entryId, reason);
      const posted = post();
      if (!posted.ok) throw new OverrideAbort(posted);
      ctx.audit.record({ entityKind: 'journal_entry', entityId: input.entryId, action: 'override_migration_tieout_hold', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ reversalId: posted.entryId });
    });
  } catch (e) {
    if (e instanceof OverrideAbort) return e.refusal;
    throw e;
  }
}

/** Thrown inside the override's transaction so a refused post rolls the hold release back. */
class OverrideAbort extends Error {
  constructor(readonly refusal: Extract<ReturnType<typeof postEntry>, { ok: false }>) {
    super('override_post_refused');
  }
}
