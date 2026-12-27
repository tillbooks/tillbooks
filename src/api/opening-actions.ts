/**
 * A04, the opening-balance verb surface: nine verbs, of which FIVE are read-only.
 *
 * The read/write split is the point rather than the count. An agent can establish the whole opening
 * position (which accounts, which sides, which rows the chart does not know) through
 * `preview_opening_import` before it commits to anything, and a human sees the identical figures
 * because both faces render the same read model. `preview_opening_import` is the read half of
 * `import_opening_balances` and nothing about it can write.
 *
 * ONE NAMING RULE binds both faces, the way "Ausstellen" binds them for issuing. The product's word
 * for this position is **Eröffnungsbilanz** and these descriptions say "opening position"; the word
 * for fixing one is **stornieren**, so the descriptions say a correction is a reversing entry and
 * never "edit" or "delete". A tool description is the only thing an agent has to choose a verb with,
 * so it uses the product's own vocabulary and states the refusals it will actually meet.
 *
 * WHAT THESE DESCRIPTIONS DELIBERATELY DO NOT PROMISE: that a successful import is a reconciled one.
 * The balance check compares Sigma debit against Sigma credit and cannot see a transposed pair, a
 * position missing from both sides, or the wrong file entirely. Saying "reconciled" here would be
 * the same overclaim A07 shipped, so the preview hands back its per-account lines and its unmapped
 * rows and lets the caller compare them against the Beleg.
 *
 * Defined here rather than inline in `registry.ts` for the reason §H-FX established: the registry is
 * the one append-only tool list and several agents append to it at once, so the smaller the hunk the
 * cheaper the merge. The helpers arrive as a parameter to keep the module graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  setOpeningBalances,
  prevalidateOpeningBalances,
  saveOpeningDraft,
  deleteOpeningDraft,
  prevalidateDeleteOpeningDraft,
  getOpeningDraft,
  previewOpeningBalances,
  getOpeningBalances,
  importMigration,
  prevalidateImportMigration,
  readOpeningImportFile,
  OPENING_CONTRA_ACCOUNT_NUMBER,
} from '../core/ledger/index.js';
import type { ImportMigrationInput, PreviewOpeningBalancesInput, ReadOpeningImportFileInput } from '../core/ledger/index.js';
import type { ActionKind } from './actionKind.js';

export interface OpeningActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** D158: attach the verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

export function openingActions(h: OpeningActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;

  /** One account's opening position: the account by id or number, and exactly one side in Rappen. */
  const OPENING_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: { account: STR, debitMinor: INT, creditMinor: INT },
      required: ['account'],
    },
  } as const;

  /** The column roles an import maps. `balance` is the single-signed-column alternative. */
  const MAPPING = {
    type: 'object',
    properties: { account: STR, name: STR, debit: STR, credit: STR, balance: STR },
  } as const;

  const ROWS = { type: 'array', items: { type: 'object' } } as const;

  const IMPORT_FIELDS = {
    format: STR,
    mapping: MAPPING,
    rows: ROWS,
    asOf: STR,
    differenceAccount: STR,
    reference: STR,
  } as const;

  return [
    // D158: dial-governed under `post`. The seam runs the verb's own checks before it drafts, so an
    // agent's unbalanced set is refused `unbalanced` with the same Result a direct call gets (A04's
    // REST/MCP parity), and only a set the verb would post becomes a Vorschlag.
    withPrevalidate(ctxAction(
      'set_opening_balances',
      'write:correctable:books',
      `Seed the workspace's opening position as ONE balanced, posted, immutable opening entry (Eröffnungsbilanz), each account carrying exactly one side in integer Rappen. Accounts are named by id or by chart number. If the set does not tie out it is REFUSED with the signed Rappen difference and nothing is written: pass differenceAccount (KMU ${OPENING_CONTRA_ACCOUNT_NUMBER} Eröffnungsbilanz is the usual one) to book the delta explicitly, because a difference is never plugged silently. asOf defaults to the fiscal-year start. Once the prior year is closed the position is carried from that close and this verb answers carried_forward. An account that already carries a balance on that date is refused with account_already_has_balance, naming what it holds: seeding on top of it would double-count, and a bank opening balance from set_bank_opening_balance is the usual reason. An account that already has a live opening of any other day, earlier or LATER (this verb, a migration or set_bank_opening_balance booked it; a fixed asset taken over or a first stock valuation only adds to an account and does not count), is refused with account_already_opened: an account starts once, so an opening for 2025 entered after the one for 2026 would count the money twice. Both refusals carry openings [{ number, entryId, date, balanceMinor, openedBy }], the entries that stand. A reversed opening does not count. Income and expense accounts in a set dated on the first day of a business year are refused with opening_carries_result: they are the year before's result (resultMinor) and would count as the new year's, so date the opening on the day the list was made for (lastDayBefore for a year end, the day of the switch in mid-year) or send the balances after the closing entry with the result on equity. differenceAccount is checked for a standing opening when it is an asset or liability account, a clearing account such as 1099 included, but not for an equity account or KMU 9100. A posted position has no edit path: correct it with a reversing entry (reverse_entry) and a fresh call under a new key, which this verb accepts once the storno has unwound the old position. reference records the Inventar or Beleg the position is traced to, and get_opening_balances reads it back.`,
      ctxSchema(
        {
          asOf: STR,
          lines: OPENING_LINES,
          differenceAccount: STR,
          reference: STR,
          description: STR,
          idempotencyKey: STR,
        },
        ['lines', 'idempotencyKey'],
      ),
      (ctx, input) => setOpeningBalances(ctx, input as never),
    ), (ctx, input) => prevalidateOpeningBalances(ctx, input as never)),
    // The opening-balance step (owner, 02.12.2026): the post's own plan with nothing written, so the page
    // shows the one entry before the click that makes it immutable. Paired with set_opening_balances by
    // the D213 preview digest (`src/api/preview-digest.ts`).
    ctxAction(
      'preview_opening_balances',
      'read',
      `Show what set_opening_balances WOULD post for this set, without posting anything: the same checks in the same order, answering the same refusals (unbalanced with the signed Rappen difference, opening_balance_already_set, account_already_has_balance, account_already_opened, opening_carries_result, carried_forward, unknown_account, duplicate_account, invalid_line), and on success every line of the one opening entry with its account number, name, type and side in Rappen, the clarification line marked role=difference (resultMinor: income less expense among the positions, the result so far of a mid-year opening) when differenceAccount books a difference (KMU ${OPENING_CONTRA_ACCOUNT_NUMBER} Eröffnungsbilanz is the usual one), and the totals. It takes no idempotency key and can never post. A clean preview does not promise the post: the period lock and the post capability are asserted when it posts.`,
      ctxSchema(
        {
          asOf: STR,
          lines: OPENING_LINES,
          differenceAccount: STR,
          reference: STR,
          description: STR,
        },
        ['lines'],
      ),
      (ctx, input) => previewOpeningBalances(ctx, input as unknown as PreviewOpeningBalancesInput),
    ),
    ctxAction(
      'read_opening_import_file',
      'read',
      'Read a balance list (a CSV, or an XLSX workbook sent as contentBase64) into the rows preview_opening_import and import_opening_balances take, with a proposed column mapping: an account column and either one signed balance column (a Saldenliste) or a debit/credit pair, matched by header name. Every cell comes back as the text the file holds; nothing is converted to Rappen, resolved against the chart or stored, and the mapping is only a proposal to check before the preview. Refuses unreadable_file naming the reader\'s own reason (a legacy .xls, a missing sheet, too many rows), file_too_large, and no_header. XLSX answers its worksheet names; pass sheet to read another one.',
      ctxSchema({ contentBase64: STR, content: STR, sheet: STR }),
      (ctx, input) => readOpeningImportFile(ctx, input as unknown as ReadOpeningImportFileInput),
    ),
    ctxAction(
      'preview_opening_import',
      'read',
      'Dry-run already-parsed migration rows into an opening position without writing anything: normalises a signed balance column or a debit/credit pair into integer Rappen, resolves each account number against the chart, and reports the rows the chart does not know (unmapped) alongside the balance check. Takes rows as an array of column-value objects, NOT a CSV string: parsing the export into rows is the caller\'s step. It refuses the same things import_opening_balances refuses, including an account named twice and, once every row is mapped and the sides agree (or differenceAccount is given), an opening that already stands, so a clean preview is not followed by that rejection. A differenceAccount the chart does not know and a locked period are answered only by the import. This reports what the FILE says and whether its own two sides agree; it cannot tell you the file is the right one, so compare the per-account lines against the Beleg. It takes no idempotency key and can never post.',
      ctxSchema(IMPORT_FIELDS, ['rows']),
      (ctx, input) => importMigration(ctx, { ...(input as unknown as ImportMigrationInput), dryRun: true }),
    ),
    // D158: governed under `post` like the position it books; the seam runs the import's own checks
    // before it drafts, so an unbalanced or unmapped file is refused with the direct call's Result.
    withPrevalidate(ctxAction(
      'import_opening_balances',
      'write:correctable:books',
      'Import already-parsed migration rows as the opening position, posting exactly what preview_opening_import showed. Takes rows as an array of column-value objects, NOT a CSV string: this verb parses no file, and turning an export into rows is the caller\'s step. Refuses with unmapped_account when any row names an account the chart does not have, because importing the rest would post a position that balances only because a row was dropped. A row with no account at all (what a subtotal or Total line looks like) is refused as invalid_row naming that row, rather than blamed on the mapping. format accepts csv or bexio, which select default column names; mapping overrides them field by field for an export with different headers. Retrying the same idempotencyKey returns the existing entry and never a second opening position.',
      ctxSchema({ ...IMPORT_FIELDS, dryRun: BOOL, idempotencyKey: STR }, ['rows', 'idempotencyKey']),
      // `dryRun` is pinned false rather than passed through: a WRITE verb that a flag could turn into
      // a read is a verb whose annotation lies, and `preview_opening_import` already IS that read.
      (ctx, input) => importMigration(ctx, { ...(input as unknown as ImportMigrationInput), dryRun: false }),
    ), (ctx, input) => prevalidateImportMigration(ctx, { ...(input as unknown as ImportMigrationInput), dryRun: false })),
    ctxAction(
      'get_opening_balances',
      'read',
      "Read the opening position for a fiscal year: the seeded entry when there is one, or the balance sheet carried from the prior year's close (source=carried_forward, editable=false), or none. Returns each account with its number, name, type and side in Rappen, plus the totals and the reference (the Inventar or Beleg the position is traced to, null when none was given). A position that was reversed reads as source=none, because the ledger no longer holds it. A carried position is derived from the close and is not re-keyable: A03 owns the year-end result posting. If a carried position does not tie out it is REFUSED with carried_position_unbalanced rather than handed on, naming the signed difference and unclosedYears: an unclosed prior year leaves its result on Erfolgsrechnung accounts that a balance sheet does not carry, and every report above this one would be built on the gap. Also answers origin (migration for an entry a G09 commit wrote, else direct), openingYears (the fiscal years holding a standing opening entry) and reversible (a direct entry whose opening date no lock covers, so a storno dated there can post).",
      ctxSchema({ year: STR }),
      (ctx, input) => getOpeningBalances(ctx, input as never),
    ),
    // US-A04.9 and US-A04.10: the half-typed position, kept until it is booked.
    ctxAction(
      'get_opening_draft',
      'read',
      "Read the opening position somebody is still typing, and the accounts to type it on. draft is null when there is none; else its lines, totals, the signed differenceMinor, resultMinor (income less expense, the result of the year so far) and draftVersion. check says whether set_opening_balances would book it now: bookable, or the very refusal it would answer (unbalanced, opening_carries_result, opening_balance_already_set and the others); like the preview it does not ask whether the period is locked (period_locked), the post does. accounts follows the setting ledger.opening_accounts_listed: by_day offers the balance sheet on the first day of a business year and income and expense as well on any other day; accountsListed says which it was. An account that holds a figure in the draft is always listed. asOf asks the list for another day than the draft's.",
      ctxSchema({ asOf: STR }),
      (ctx, input) => getOpeningDraft(ctx, input as { asOf?: string }),
    ),
    ctxAction(
      'save_opening_draft',
      'write:reversible:internal',
      'Keep a half-typed opening position. Nothing is booked and no report reads it, so it need not tie out. A workspace has one such draft and a save replaces it whole, asOf aside (without asOf it keeps its day; a new one starts on the first day of the business year): send the draftVersion get_opening_draft or the last save named. Refuses draft_changed when somebody saved another version since, and without a draftVersion when somebody else saved it last (setting ledger.draft_check). Refuses unknown_account, duplicate_account and invalid_line; everything else the booking would refuse is answered in check and still saved. Book it with set_opening_balances and the same lines: the draft then goes by itself, and stays when it says something else.',
      ctxSchema(
        { asOf: STR, lines: OPENING_LINES, differenceAccount: STR, reference: STR, description: STR, draftVersion: STR, idempotencyKey: STR },
        ['lines', 'idempotencyKey'],
      ),
      (ctx, input) => saveOpeningDraft(ctx, input as never),
    ),
    withPrevalidate(ctxAction(
      'delete_opening_draft',
      'write:final:erase',
      'Delete the half-typed opening position for good. Nothing was booked, and a booked opening is never touched. Needs the draftVersion from get_opening_draft and refuses draft_changed when somebody saved another version since.',
      ctxSchema({ draftVersion: STR, idempotencyKey: STR }, ['draftVersion', 'idempotencyKey']),
      (ctx, input) => deleteOpeningDraft(ctx, input as never),
    ), (ctx, input) => prevalidateDeleteOpeningDraft(ctx, input as never)),
  ];
}
