/**
 * B00's projects verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `contactActions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block.
 *
 * Seven writes (create, update, set_status, delete, phase_add, phase_update, phase_done) and three
 * reads (list, get, budget_actual). Every write carries `workspaceId` + an idempotency key and gates
 * on A24 `manage_master_data` (a project is master data; the spec's `project.manage` has no A24
 * name, see the spec's §0); reads gate on `read_master_data`. B00 POSTS NOTHING: the one money-ish
 * read (`project_budget_actual`) is a pure P5 query whose actual side is drawn from the registered
 * cost sources, all of which are read-only by contract.
 *
 * As with `fx-actions.ts` and `contact-actions.ts`, the helpers arrive as a parameter rather than an
 * import, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createProject,
  updateProject,
  setProjectStatus,
  deleteProject,
  listProjects,
  getProject,
  addPhase,
  updatePhase,
  phaseDone,
  projectBudgetActual,
  reopenProject,
  deletePhase,
  reorderPhases,
} from '../core/projects/index.js';
import { addAddition, withdrawAddition } from '../core/projects/additions.js';
import { setEstimate } from '../core/projects/estimates.js';
import { otherCostNow } from '../core/costing/forecast.js';
import { duplicateProject, projectFromQuote, setProjectMembers, setProjectActivities } from '../core/projects/team.js';
import { projectExport, projectImportCommit, projectImportPreview } from '../core/projects/io.js';
import type { ActionKind } from './actionKind.js';
import { PHASE_PATCH, PROJECT_ACTIVITIES, PROJECT_PATCH } from './nested-schemas.js';
import { fieldAnswerForReader } from '../core/customization/fields.js';
import { CUSTOM_FIELDS, creatingWithOwnFields } from './own-fields.js';

export interface ProjectActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The B00 verbs, in append order. */
export function projectActions(h: ProjectActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const NUM = { type: 'number' } as const;
  // D239 (B00): the record fields every create-like verb takes.
  const RECORD = {
    billingMethod: STR,
    fixedFeeMinor: INT,
    ceilingMinor: INT,
    kind: STR,
    managerUserId: STR,
    description: STR,
    customerReference: STR,
    contactPersonId: STR,
    isTemplate: BOOL,
    costCenterId: STR,
  };

  return [
    ctxAction(
      'project_create',
      'write:reversible:internal',
      'Lege ein Projekt an (create a project master): name, client contact (C00), an editable auto-suggested code (projects.number_mask, P-0001 upward by default, unique per workspace; two writers racing answer code_taken with the next free code), an integer-Rappen budget with budget hours (decimals, 7.5), dates and an optional parent for a sub-project tree. D239: billingMethod hourly, fixed or none (default projects.default_billing_method) with fixedFeeMinor for a fixed fee, or ceilingMinor, the Kostendach of a project by the hour (net, US-B00.15); kind client or internal (an internal project is never billed); managerUserId, description, customerReference, contactPersonId, costCenterId, isTemplate (projects.templates). A non-base currency snapshots the base-Rappen budget at the H-FX rate of the creation day (pass fxRate to assert one). Starts in status draft.',
      ctxSchema(
        {
          ...RECORD,
          name: STR,
          contactId: STR,
          code: STR,
          currency: STR,
          budgetMinor: INT,
          budgetHours: NUM,
          startsOn: STR,
          endsOn: STR,
          parentId: STR,
          fxRate: STR,
          customFields: CUSTOM_FIELDS,
          idempotencyKey: STR,
        },
        ['name', 'contactId'],
      ),
      (ctx, input) => creatingWithOwnFields(ctx, 'project', 'project_create', input, () => createProject(ctx, as(input))),
    ),
    ctxAction(
      'project_update',
      'write:reversible:internal',
      'Patch a project master (name, contact, code, dates, parent, budget with decimal budgetHours, and the D239 record fields billingMethod, fixedFeeMinor, kind, managerUserId, description, customerReference, contactPersonId, costCenterId, isTemplate). Editable while draft, active or on_hold; a closed project refuses with project_closed. Once an hour is billed the currency stays (currency_locked_billed) and a client change needs confirmClientChange true (projects.billed_client_change: confirm, refuse, allow). The H-FX base snapshot is re-taken only when currency or budgetMinor change, never silently re-rated.',
      ctxSchema({ projectId: STR, patch: PROJECT_PATCH, confirmClientChange: BOOL, idempotencyKey: STR }, ['projectId', 'patch']),
      (ctx, input) => updateProject(ctx, as(input)),
    ),
    ctxAction(
      'project_set_status',
      'write:correctable:internal',
      'Move a project through its lifecycle: draft to active, active to on_hold and back (Pausieren), active or on_hold to closed (Abschliessen). The reopen closed to active is its own verb, project_reopen (projects.reopen, with a reason): here it refuses reopen_is_its_own_verb. An illegal pair refuses with invalid_transition; closing runs the registered close guards. Closing over approved hours nobody billed is allowed and answers stillToBill { entryCount, minutes, openExpenses, totals per currency (with billing.read) }.',
      ctxSchema({ projectId: STR, status: STR, idempotencyKey: STR }, ['projectId', 'status']),
      (ctx, input) => setProjectStatus(ctx, as(input)),
    ),
    ctxAction(
      'project_delete',
      'write:final:erase',
      'Hard-delete a DRAFT project that nothing references; its own draft phases, members and activities go with it. A draft that time, a bill, an expense, an order, a Mandat, a rate, a sub-project, a custom-field value or a file names refuses project_referenced, each reason counted (D239 pj-proj-delete). Anything past draft has history and refuses with not_draft: real projects are closed, never erased (OR 957a spirit).',
      ctxSchema({ projectId: STR, idempotencyKey: STR }, ['projectId']),
      (ctx, input) => deleteProject(ctx, as(input)),
    ),
    ctxAction(
      'project_phase_add',
      'write:correctable:internal',
      'Add a phase to a project (name, sort, integer-Rappen budget, budget hours with decimals, optional milestoneOn date, optional feeMinor billed at the milestone, D239). Refused on a closed project. A phase-budget sum exceeding the project budget answers ok with a phase_budgets_exceed_project warning, never a block: phase budgets are the plan, the project budget is the envelope.',
      ctxSchema(
        { projectId: STR, name: STR, sort: INT, budgetMinor: INT, budgetHours: NUM, milestoneOn: STR, feeMinor: INT, idempotencyKey: STR },
        ['projectId', 'name'],
      ),
      (ctx, input) => addPhase(ctx, as(input)),
    ),
    ctxAction(
      'project_phase_update',
      'write:reversible:internal',
      'Patch a phase (name, sort, budget, budget hours with decimals, milestoneOn, feeMinor). Refused on a closed project; carries the same phase-budget warning as project_phase_add.',
      ctxSchema({ phaseId: STR, patch: PHASE_PATCH, idempotencyKey: STR }, ['phaseId', 'patch']),
      (ctx, input) => updatePhase(ctx, as(input)),
    ),
    ctxAction(
      'project_phase_done',
      'write:final:internal',
      'Mark a phase milestone reached (Erledigt): stamps doneAt (default today). A state assertion, so an already-done phase answers ok with alreadyDone true and the recorded date untouched, never a second stamp.',
      ctxSchema({ phaseId: STR, doneAt: STR, idempotencyKey: STR }, ['phaseId']),
      (ctx, input) => phaseDone(ctx, as(input)),
    ),
    ctxAction(
      'project_addition_add',
      'write:correctable:internal',
      'Extra work agreed with the customer after the first budget (US-B00.14): title, the day it was agreed (default today), an amount in the project currency, net of VAT, and or hours; a minus takes scope out. The first budget stays as it was; project_get answers additions and agreement (first, additions, together), and every budget reader compares with the two together. raisesCeiling (default projects.addition_raises_ceiling) also raises the Kostendach. phaseId puts it on one phase, documentId names the quote or order of the project customer. Posts nothing. Refuses project_closed, phase_not_found, invalid_reference, addition_below_zero.',
      ctxSchema(
        { projectId: STR, phaseId: STR, title: STR, reason: STR, agreedOn: STR, amountMinor: INT, hours: NUM, raisesCeiling: BOOL, documentId: STR, idempotencyKey: STR },
        ['projectId', 'title', 'idempotencyKey'],
      ),
      (ctx, input) => addAddition(ctx, as(input)),
    ),
    ctxAction(
      'project_addition_withdraw',
      'write:correctable:internal',
      'Take an addition of a project back with a reason: it stays readable with who, when and why, and no longer counts in the budget or the Kostendach. An addition is never edited; a wrong one is taken back and entered again. Refuses addition_not_found, addition_withdrawn, project_closed, addition_below_zero.',
      ctxSchema({ additionId: STR, reason: STR, idempotencyKey: STR }, ['additionId', 'reason', 'idempotencyKey']),
      (ctx, input) => withdrawAddition(ctx, as(input)),
    ),
    ctxAction(
      'project_estimate_set',
      'write:correctable:internal',
      'Say what is still to come on a project (US-B00.16), such as «12 hours more»: hours from the end of estimatedOn (default today), costMinor for other cost still to come (bills, material, expenses; net, base currency), or both; 0 says nothing more. project_budget_actual and costing_budget_vs_actual then answer forecast: the hours and the cost in the end against the budget. An hour is worth hourlyMinor (base currency), else the average of the hours booked so far. Hours dated later are taken off by themselves; for the other cost the estimate fixes the figure in the end (what stood when it was typed, also for an earlier estimatedOn, plus costMinor), and what is missing to it is still to come (projects.estimate_follows_work). otherSinceMinor says how far that cost moved since; a minus means it fell and a new estimate is due. phaseId estimates one phase, in hours only; without an estimate for the whole project the phases are added up. Hours and cost are two statements: the newest about each counts, none is edited, and project_get lists them all as estimates; clear: true ends the estimate. Posts nothing. Refuses project_closed, phase_not_found, phase_done, estimate_not_found, estimate_out_of_order (a day before the newest estimate).',
      ctxSchema(
        { projectId: STR, phaseId: STR, hours: NUM, hourlyMinor: INT, costMinor: INT, estimatedOn: STR, note: STR, clear: BOOL, idempotencyKey: STR },
        ['projectId', 'idempotencyKey'],
      ),
      (ctx, input) => setEstimate(ctx, as(input), (projectId) => otherCostNow(ctx, projectId)),
    ),
    ctxAction(
      'project_list',
      'read',
      'List the projects with code, status, budget and parent, filtered by status, contact, parent, responsible person (managerUserId), billing method, kind or a text query over code and name (D239 pj-list-facets). Templates are left out unless includeTemplates is true. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ status: STR, contactId: STR, parentId: STR, managerUserId: STR, billingMethod: STR, kind: STR, includeTemplates: BOOL, query: STR, savedViewId: STR }),
      (ctx, input) => listProjects(ctx, as(input)),
    ),
    ctxAction(
      'project_get',
      'read',
      'Read one project in full, its phases embedded in sort order, with its members and allowed activities (D239), additions and agreement when more was agreed later (US-B00.14), and budgetChanges, every change of its budget with who, when, old and new (left out while nothing changed). phaseDone filters the phases to done (true) or open (false); savedViewId applies a saved view over the phase list (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ projectId: STR, phaseDone: BOOL, savedViewId: STR }, ['projectId']),
      (ctx, input) => getProject(ctx, as(input)),
    ),
    ctxAction(
      'project_budget_actual',
      'read',
      'Budget vs. Ist for one project, per project and per phase: budget, actual cost and hours, remaining, and the over-budget flag. COST ONLY, a pure read (P5) over the registered cost sources (B01 time, A17 bills, D02 purchases as they land; all zero until then): no revenue, no margin (that is B03), and nothing is ever written. forecast (US-B00.16) is there once project_estimate_set said what is still to come: remaining hours and cost, finalHours, finalCostMinor (null while nobody knows what an hour is worth), budgetLeftMinor and budgetLeftMinutes (a minus is too much), overBudget, overHours, for the project (without its subprojects) and per phase; unsaid names hours or cost nobody estimated, which the figure leaves out. otherSinceMinor (null with asOf and where projects.budget_includes_costs is off): how far the cost beside the time moved since it was estimated; a minus means it fell and a new estimate is due. includeSubprojects adds the base-currency rollup over the parent tree.',
      ctxSchema({ projectId: STR, includeSubprojects: BOOL, asOf: STR }, ['projectId']),
      (ctx, input) => projectBudgetActual(ctx, as(input)),
    ),
    // --- D239 (area 09, B00) ---------------------------------------------------------------------------------
    ctxAction(
      'project_reopen',
      'write:correctable:internal',
      'Reopen a closed project (Wieder öffnen, D239 pj-perm-reopen): closed to active, with a required reason, gated on its own right projects.reopen and never run by an automation rule. The reason and the actor land on the reopen log and the audit trail. A project that is not closed refuses not_closed.',
      ctxSchema({ projectId: STR, reason: STR, idempotencyKey: STR }, ['projectId', 'reason']),
      (ctx, input) => reopenProject(ctx, as(input)),
    ),
    ctxAction(
      'project_duplicate',
      'write:reversible:internal',
      'Kopiere ein Projekt (D239 pj-proj-duplicate, pj-proj-template): a new draft with the record, budget, phases (never their done stamp), members, activities and the per-project rate basis, under a new code. name, code and contactId override; asTemplate keeps the copy as a template (projects.templates). Rate cards are not copied: they are versioned, so a differing project rate is added on the copy.',
      ctxSchema({ projectId: STR, name: STR, code: STR, contactId: STR, asTemplate: BOOL, idempotencyKey: STR }, ['projectId']),
      (ctx, input) => fieldAnswerForReader(ctx, 'project_duplicate', duplicateProject(ctx, as(input))),
    ),
    ctxAction(
      'project_from_quote',
      'write:reversible:internal',
      'Mach aus einer angenommenen Offerte ein Projekt (D239 pj-proj-from-quote, projects.from_quote, off by default): a draft with the quote client, currency and the net the customer accepted, picked options included, as the budget (and as the fee when billingMethod is fixed). A quote that is not accepted refuses quote_not_accepted; a quote that already has a project refuses quote_has_project.',
      ctxSchema({ documentId: STR, name: STR, billingMethod: STR, idempotencyKey: STR }, ['documentId']),
      (ctx, input) => fieldAnswerForReader(ctx, 'project_from_quote', projectFromQuote(ctx, as(input))),
    ),
    ctxAction(
      'project_phase_delete',
      'write:reversible:internal',
      'Lösche eine Phase (D239 pj-proj-phase-edit). A phase that time, a fee line or a bill names refuses phase_referenced, counted; a closed project refuses project_closed.',
      ctxSchema({ phaseId: STR, idempotencyKey: STR }, ['phaseId']),
      (ctx, input) => deletePhase(ctx, as(input)),
    ),
    ctxAction(
      'project_phase_reorder',
      'write:reversible:internal',
      'Ordne die Phasen eines Projekts neu (D239 pj-proj-phase-edit): phaseIds names every phase of the project once, in the new order (phase_order_mismatch otherwise).',
      ctxSchema({ projectId: STR, phaseIds: { type: 'array', items: STR }, idempotencyKey: STR }, ['projectId', 'phaseIds']),
      (ctx, input) => reorderPhases(ctx, as(input)),
    ),
    ctxAction(
      'project_member_set',
      'write:reversible:internal',
      'Setze die Mitglieder eines Projekts (D239 pj-task-team): replaces the member list with userIds, each a seated member of this book. With projects.members_only_time on, only members log time on a project that has members.',
      ctxSchema({ projectId: STR, userIds: { type: 'array', items: STR }, idempotencyKey: STR }, ['projectId', 'userIds']),
      (ctx, input) => setProjectMembers(ctx, as(input)),
    ),
    ctxAction(
      'project_activity_set',
      'write:reversible:internal',
      'Setze die erlaubten Tätigkeiten eines Projekts (D239 pj-task-assign): replaces the list with activities [{ itemId, billable }], service items of this book. With projects.activity_list on, time on another activity refuses activity_not_allowed and time on a not-billable activity is not billable.',
      ctxSchema({ projectId: STR, activities: PROJECT_ACTIVITIES, idempotencyKey: STR }, ['projectId', 'activities']),
      (ctx, input) => setProjectActivities(ctx, as(input)),
    ),
    ctxAction(
      'project_import_preview',
      'read',
      'Preview a CSV import of projects or activities (D239 pj-io-import-projects): kind projects (number, name, client, start, end, budget, hours, billing; German or English headers) or activities (name, number, price as service items). Answers each line as importable or refused with its reason, and the previewSha256 project_import_commit needs. Writes nothing.',
      ctxSchema({ csv: STR, kind: STR }, ['csv']),
      (ctx, input) => projectImportPreview(ctx, as(input)),
    ),
    ctxAction(
      'project_import_commit',
      'write:reversible:internal',
      'Import the previewed CSV (D239 pj-io-import-projects): every importable line in one transaction, through the same project_create or create_item a person uses; a line refused at commit rolls the whole import back. expectPreviewSha256 must be the preview hash of this exact CSV (preview_stale otherwise). A project number that exists is refused, never overwritten.',
      ctxSchema({ csv: STR, kind: STR, expectPreviewSha256: STR, idempotencyKey: STR }, ['csv', 'expectPreviewSha256']),
      (ctx, input) => projectImportCommit(ctx, as(input)),
    ),
    ctxAction(
      'project_export',
      'read',
      'Export the projects as CSV (D239 pj-io-export): the list project_list answers for the same filters, one line per project with number, name, client, status, billing method, currency, budget, budget hours, fee and dates.',
      ctxSchema({ status: STR, contactId: STR, managerUserId: STR, billingMethod: STR, kind: STR, includeTemplates: BOOL, query: STR }),
      (ctx, input) => projectExport(ctx, as(input)),
    ),
  ];
}
