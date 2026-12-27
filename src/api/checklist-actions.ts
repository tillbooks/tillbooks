/**
 * G22's eight verbs (3 reads + 5 writes), defined here and spread into `ACTIONS` as one line (the
 * `migrationProjectActions` precedent), so several agents appending to the append-only registry at
 * once collide over a line rather than a block.
 *
 * ALL EIGHT ARE ctx verbs (every one takes `workspaceId`, §H-TENANT). The five writes gate on
 * `manage_checklists` (A24, new, granted to the built-in bundles that hold `post`: a checklist moves
 * no money); the three reads ride `read_books`. Item 8 of the MWST template acts through
 * `vat_mark_filed`, which keeps its own `vat_file` gate: this module never wraps it. The gate rows live
 * in `actionCapabilities.ts`. Leg 2 (spec §10.10) moves no signature but two shapes: `period` on
 * `checklist_start` is optional (the last ended period of the template's kind), and
 * `checklist_item_complete` admits `evidence.kind = choice`. The posting rows of the close templates
 * act through the domain verbs under their own gates, never through this module.
 *
 * As with the migration action modules, the helpers arrive as a parameter rather than an import, so
 * the module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { ok } from '../core/result.js';
import {
  listChecklistTemplates,
  checklistStart,
  checklistGet,
  checklistList,
  checklistItemComplete,
  checklistItemSkip,
  checklistItemReopen,
  checklistAbandon,
  checklistSteps,
  checklistStepSave,
  checklistStepRemove,
  checklistNoteSave,
} from '../core/checklists/index.js';
import type { ActionKind } from './actionKind.js';

export interface ChecklistActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

/** The registry's documented cast: the JSON input is handed to the verb as its typed input. */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The G22 verbs, in append order (the spec §5 table order). */
export function checklistActions(h: ChecklistActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  const EVIDENCE = {
    type: 'object',
    properties: { kind: STR, ref: STR, reason: STR },
  } as const;

  return [
    ctxAction(
      'checklist_templates',
      'read',
      'List the shipped checklist templates (vat_period, the MWST-Periode from open books to a filed, locked, paid return; the close templates month_close and year_close as they land): id, kind, label, description, period kind (vat_period | month | year), anchor (vat_return | statements) and item count. Describes the software, not the workspace. Gates on read_books.',
      ctxSchema({}, []),
      () => ok({ templates: listChecklistTemplates() }),
    ),
    ctxAction(
      'checklist_start',
      'write:correctable:internal',
      'Start a checklist run for a template and a period. period is OPTIONAL: omitted, the engine picks the last ENDED period of the template\'s kind (an A07 label such as 2026-Q2 for vat_period, YYYY-MM for month, the fiscal year YYYY for year), which is what the seeded daily auto-start rule relies on. Creates every item with its owner, prerequisites and due date (the ESTV filing and payment items on the statutory date by the workspace setting vat.due_rule, default earliest: the earlier of period end + 60 days and the last day of the second month after it, Art. 71 Abs. 1 and Art. 86 Abs. 1 MWSTG, never moved off a weekend; on a year the Umsatzabstimmung at + 180 days, the Berichtigung at + 240 days and the GV six months on, Art. 699 Abs. 2 OR). Idempotent on workspace + template + period: a second start returns the existing run with created:false. An abandoned run is returned the same way unless restart is true, which opens a fresh run beside it (the abandoned one keeps its answers); a rule\'s own start never restarts. Refuses needs_vat_config without an A05 configuration and period_not_filable for a vat_period label that is not one of the year\'s filing periods (naming them); period_not_ended while a month or year has not ended; year_already_closed on a sealed fiscal year; year_close_in_progress for the last fiscal month while a year_close run for that year exists (the year run covers it; an existing December run is still returned); period_filed (period, runId) while a return over the same days was handed in under another period (reopen eportal_filed on that run first; a rule\'s own start answers skipped: handed_in, and skipped: no_vat_method in a book without a VAT method). Gates on manage_checklists.',
      ctxSchema({ templateId: STR, period: STR, restart: { type: 'boolean' }, idempotencyKey: STR }, ['templateId', 'idempotencyKey']),
      (ctx, input) => checklistStart(ctx, as(input)),
    ),
    ctxAction(
      'checklist_get',
      'read',
      'Read one checklist run with every item derived LIVE: a system check item is done while its check passes (drafts, bank reconciliation, tax codes, the vat_filed lock, the month or year lock), a verb or preview item is done while the hash the engine bound still equals the live read (stale otherwise), a posting item is done while its probe finds a live, unreversed artefact in the ledger, a validation item is done on pass (a warn needs a live acknowledgement), a choice item is done while a human answered or the books derive the answer, a sign-off item is done while a live sign-off stands, and an item whose governing choice carries another answer reads excluded. Returns the items in journey order, the next actionable item (nextItemId), the counts, the anchor hash and the derived run status (open | done | abandoned). submitBy on accounts_approved is the last day to submit the accounts to the organ (Art. 958 Abs. 3 OR), not a day for its approval; onlyIfRegistered: only for a Verein that must be in the Handelsregister. status, or savedViewId over checklist_run_item, keeps only those items; the counts stay the whole list. Gates on read_books.',
      ctxSchema({ runId: STR, status: STR, savedViewId: STR }, ['runId']),
      (ctx, input) => checklistGet(ctx, as(input)),
    ),
    ctxAction(
      'checklist_list',
      'read',
      'List this workspace\'s checklist runs as metadata rows (template, period, derived status, next item, counts), open first, then done, then abandoned, newest period first. Optional templateId and status (open | done | abandoned) filters. Abandoned runs are listed, never deleted. Gates on read_books.',
      ctxSchema({ templateId: STR, status: STR }, []),
      (ctx, input) => checklistList(ctx, as(input)),
    ),
    ctxAction(
      'checklist_item_complete',
      'write:correctable:statutory',
      'Complete one checklist item. A verb or preview item is completed by the ENGINE re-running the read and binding its hash as evidence; a caller-supplied evidence.ref must agree (evidence_mismatch otherwise); a preview whose read refuses answers read_refused. A choice item stores the answer given as evidence {kind: choice, ref: <optionId>} (invalid_choice names the options; choice_locked when a governed posting or sign-off is already done). A warn validation records the acknowledgement as evidence {kind: signoff, ref?: <note>} bound to the figures (D204: the note is optional); a block validation refuses check_not_passed. A sign-off item records an append-only sign-off: abstimmung_reviewed needs the live bridge check to pass (check_not_passed) and binds the return hash, statements_signoff binds the statements hash, settlement_booked needs evidence.ref naming the bank transaction or entry (evidence_required), eportal_filed needs evidence {kind: filed_attestation, ref: YYYY-MM-DD} not before the export (attestation_before_export), no step with a filed_attestation takes a day after today (attestation_in_future), and a gv_attestation needs evidence {kind: gv_attestation, ref: YYYY-MM-DD} (a date before the statements sign-off needs evidence.reason); both refuse a second live attestation (already_attested). bank_balance_typed takes the year-end balances of the bank line by line in evidence.ref: account, currency, amount with its decimals (1025 EUR 1000.00; several with ;), "1025 EUR ok <note>" confirms an unclear line that has a bank figure, open takes that back, empty clears the line, an amount alone only in a book with one line. The other lines stay. Refusals: invalid_bank_figure (reason, lines, expected), currency_mismatch, bank_line_not_confirmable, year_already_closed. A system check or a posting item cannot be completed by hand (check_item_live: the domain verb is the act); an excluded item refuses item_excluded. Refuses prerequisite_open naming the blocking item and run_abandoned on an abandoned run. Gates on manage_checklists.',
      ctxSchema({ runId: STR, itemId: STR, evidence: EVIDENCE, idempotencyKey: STR }, ['runId', 'itemId', 'idempotencyKey']),
      (ctx, input) => checklistItemComplete(ctx, as(input)),
    ),
    ctxAction(
      'checklist_item_skip',
      'write:correctable:statutory',
      'Mark one checklist item as not applicable; reason is optional (D204), kept when given, and who and when are always recorded. The undeletable items (the computed return, the period lock, the payment, the statements sign-off, the seal) refuse (undeletable): the canon is waived consciously, never dropped. An excluded item refuses item_excluded. A live sign-off on the item is voided, never deleted. Gates on manage_checklists.',
      ctxSchema({ runId: STR, itemId: STR, reason: STR, idempotencyKey: STR }, ['runId', 'itemId', 'idempotencyKey']),
      (ctx, input) => checklistItemSkip(ctx, as(input)),
    ),
    ctxAction(
      'checklist_item_reopen',
      'write:correctable:statutory',
      'Return a done or skipped checklist item to open. A live sign-off on it (the bridge review, the ePortal attestation, the payment, an acknowledgement) is voided with reason reopened and kept as history; a bound verb or preview evidence is cleared; a human choice answer is cleared back to the derived one (choice_locked while a governed posting or sign-off is done). A system check or posting item cannot be reopened by hand (check_item_live): it flips with its check or probe. Gates on manage_checklists.',
      ctxSchema({ runId: STR, itemId: STR, idempotencyKey: STR }, ['runId', 'itemId', 'idempotencyKey']),
      (ctx, input) => checklistItemReopen(ctx, as(input)),
    ),
    ctxAction(
      'checklist_abandon',
      'write:final:statutory',
      'Abandon a checklist run (a wrong period was started); reason is optional (D204). The run stays listed under the abandoned filter and contributes nothing to the attention hub; it is never deleted, and every write on it afterwards refuses run_abandoned. checklist_start returns the abandoned run for its period; with restart true it opens a fresh one for that period, with no answer taken over. Gates on manage_checklists.',
      ctxSchema({ runId: STR, reason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => checklistAbandon(ctx, as(input)),
    ),
    ctxAction(
      'checklist_steps',
      'read',
      "List the steps the company added to its checklists: title, instruction, place (afterItemId; null stands before the step that closes), who it is for, dueDays after the end of the period, months (null: every month), holdsClose and the first day it counts from. templateId keeps one list's, removed: true shows the ones taken away too. Gates on read_books.",
      ctxSchema({ templateId: STR, removed: { type: 'boolean' } }, []),
      (ctx, input) => checklistSteps(ctx, as(input)),
    ),
    ctxAction(
      'checklist_step_save',
      'write:reversible:internal',
      "Add a step of the company's own to a checklist (templateId and title), or change one (stepId; a field left out stays, null takes it away; a step taken away comes back). It stands in every period from the last ended one on (from names another first day), or only in months, and is done, skipped and reopened with the verbs of every item; a paper goes there with files_link, entityKind checklist_run_item and the item's runItemId. Lists that are still open follow (lists says added, changed, removed or kept); a step somebody answered and a finished list stay as they are. holdsClose, off by default and only on month_close and year_close, makes close_month or close_year wait for it (own_steps_open; a year waits for its open months too, and lock_period waits like close_month); only a person turns that on or off or changes a step that holds (human_only). Gates on manage_checklists.",
      ctxSchema(
        {
          stepId: STR, templateId: STR, title: STR, instruction: { type: ['string', 'null'] }, afterItemId: { type: ['string', 'null'] }, ownerKind: STR, userId: { type: ['string', 'null'] },
          dueDays: { type: ['integer', 'null'] }, months: { type: ['array', 'null'], items: { type: 'integer' } }, holdsClose: { type: 'boolean' }, from: STR, idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => checklistStepSave(ctx, as(input)),
    ),
    ctxAction(
      'checklist_step_remove',
      'write:reversible:internal',
      "Take a step of the company's own out of its checklist from now on. It leaves the open lists where nobody touched it; where somebody answered it, wrote a note or put a paper there it stays (kept). checklist_step_save with its stepId brings it back. Only a person takes away a step that holds the close (human_only). Gates on manage_checklists.",
      ctxSchema({ stepId: STR, idempotencyKey: STR }, ['stepId', 'idempotencyKey']),
      (ctx, input) => checklistStepRemove(ctx, as(input)),
    ),
    ctxAction(
      'checklist_note_save',
      'write:reversible:internal',
      "Write a note at any step of a started checklist, shipped or the company's own. It replaces the note there (the earlier ones are kept as history) and an empty text takes it away. checklist_get shows it as note, and the next period's list shows it as noteBefore. Not a sign-off: no step is done by it. Gates on manage_checklists.",
      ctxSchema({ runId: STR, itemId: STR, text: STR, idempotencyKey: STR }, ['runId', 'itemId', 'text', 'idempotencyKey']),
      (ctx, input) => checklistNoteSave(ctx, as(input)),
    ),
  ];
}
