/**
 * G01's ten verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` precedent).
 *
 * Six writes and four reads. As with `fx-actions.ts`, `support-actions.ts`, `permission-actions.ts`
 * and `customization-actions.ts`, the helpers arrive as a parameter rather than an import, so the
 * module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 *
 * TWO VERBS TAKE `deps` AS A THIRD ARGUMENT, and they are the only two in the product that do. A
 * G01 verb that FIRES an action needs the `ActionInvoker`, and an invoker can only be built from
 * `deps` (it has to hand the target verb a store, a clock, ids, and the rule author's actor). Rather
 * than thread an api concern through `WorkspaceContext`, where seventy-six unrelated verbs would then
 * carry it, `ctxAction`'s callback signature widened by one optional parameter that every existing
 * call site ignores.
 *
 * `run_due_automations` IS A WRITE AND ADVERTISES NO `readOnlyHint`, even though a tick with nothing
 * due writes nothing at all. It can invoke any action any rule names, so calling it read-only would
 * be a lie to every MCP client that decides on that flag whether to ask a human first.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionInvoker } from '../core/automation/index.js';
import { assertActionInvokersAreGated } from '../core/access/index.js';
import {
  archiveAutomationRule,
  createAutomationRule,
  disableAutomationRule,
  enableAutomationRule,
  getAutomationRule,
  getAutomationRun,
  listAutomationRules,
  listAutomationRuns,
  retryAutomationRun,
  runDueAutomations,
  updateAutomationRule,
} from '../core/automation/index.js';
import type { ActionKind, ClassifiedWriteKind } from './actionKind.js';
import { RULE_ACTION, RULE_PATCH, RULE_TRIGGER } from './nested-schemas.js';

export interface AutomationActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** Builds the invoker that reaches the shared dispatch. Supplied by `registry.ts`, which owns it. */
  invokerFor(deps: ApiDeps): ActionInvoker;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
  INT: { readonly type: 'integer' };
}

/** The G01 verbs, in append order. */
export function automationActions(h: AutomationActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, invokerFor, STR, BOOL, INT } = h;

  /**
   * THE ONLY WAY A VERB IN THIS FILE OBTAINS AN `ActionInvoker`, and the reason it is a helper rather
   * than an inline `invokerFor(deps)` at each site.
   *
   * A verb holding an invoker can cause any other verb to run as the rule's author, so its own gate
   * is the only thing between a caller and every capability every rule author holds. A24 refuses to
   * let such a verb be `ungated` (`assertActionInvokersAreGated`), but that rule is only as good as
   * the list of verbs it is told about, and a hand-kept list is a list that drifts the first time
   * somebody adds a third firing verb. Routing every one of them through here makes the list a
   * BYPRODUCT of construction: a verb cannot fire anything without appearing in `firingVerbs`.
   */
  const firingVerbs: string[] = [];
  const firingAction = (
    name: string,
    kind: ClassifiedWriteKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, invoke: ActionInvoker, input: ActionInput) => Result,
  ): ActionDef => {
    firingVerbs.push(name);
    return ctxAction(name, kind, summary, inputSchema, (ctx, input, deps) =>
      call(ctx, invokerFor(deps), input),
    );
  };
  // A condition is `null` (meaning "always") or an object, and a schema that declared `object` would
  // make the boundary type check in `registry.ts` reject the null before the engine could read it as
  // the deliberate value it is. `validateCondition` is the single validator, exactly as `fields.ts`
  // is for a custom value: the schema catches shape, the engine catches meaning.
  const CONDITION = { anyOf: [{ type: 'object' }, { type: 'null' }] } as const;

  const actions: readonly ActionDef[] = [
    ctxAction(
      'create_automation_rule',
      'write:reversible:outbound',
      'Define an automation: when this event happens, and this condition holds, call this write verb with this input. trigger may say when (all on the book\'s clock): weekdays ([1] is Monday, 7 Sunday) and time (\'07:00\') with schedule.weekly, monthDay (31 is the last day of a shorter month) and time with schedule.monthly, time with schedule.daily, and with any other event afterDays (1 to 366: the condition is answered at the event, the action runs that many days later, at the hour of the event or at time). A time that does not fit its trigger is refused invalid_rule_time. The action must name a registered write verb, the trigger must name a registered event, and a rule whose action is the very verb that emits its own trigger is refused outright. A rule created by the agent actor lands DISABLED and a human must enable it. A rule the book holds already (same trigger, condition, action and inputs) is refused same_rule_exists with its ruleId (automation.same_rule). A rule that can never work is refused too: action_input_missing names the required inputs inputTemplate leaves out, empties or takes from a place the event does not have (workspaceId and idempotencyKey are filled by the run), invalid_condition with reason no_such_field or no_own_field names a field the event, or the record (custom.<key>), does not have, when the condition can therefore never hold (ne and empty do hold). A template (under automation.personnel_flow = never: a condition too) that copies personnel or expense claim data from its event is refused personnel_sink_refused, naming the right the data needs (D321), with one exception: the id of the record (absenceId, claimId, claimIds, lineId, employeeId, the entityId of set_field_value) may go into an HR or Spesen action that uses it to select that record, when the author may read the event. No other field takes a copy (a name, note, title, reason, date, amount, file name, custom field value), because other people read it. A file (a field such as xmlBase64 or contentBase64), an access token or an access link is copied by no rule, whatever the author may read: a placeholder that names one is refused personnel_sink_refused here, one that only holds one (a whole object, the answer of a Vorschlag) at the firing. The refusal names automation.personnel_flow only when another value of it would let the rule through. A rule runs with its author\'s rights, so it may only read event data its author may read: a condition or placeholder on data another right shows (an invoice, a bill, a bank line, wherever it is copied to) is refused template_withheld, with the missing right in needs. A rule that reads nothing of its event needs no such right.',
      ctxSchema(
        {
          name: STR,
          trigger: RULE_TRIGGER,
          condition: CONDITION,
          action: RULE_ACTION,
          enabled: BOOL,
          idempotencyKey: STR,
        },
        ['name', 'trigger', 'action'],
      ),
      (ctx, input) => createAutomationRule(ctx, input as unknown as Parameters<typeof createAutomationRule>[1]),
    ),
    ctxAction(
      'update_automation_rule',
      'write:reversible:outbound',
      'Patch a rule: its name, trigger, condition or action. A patch that names a trigger without weekdays, monthDay, time or afterDays keeps them while the event stays the same; naming one replaces them all. Runs that waited for their day are cancelled when what the rule does changes (cancelledRuns). The patched shape is validated exactly as a new rule is, so an edit can never leave a rule the engine would have refused to create. The change takes effect on the next event; an archived rule refuses. An edit of the trigger, condition, tool or template makes the caller the author of the rule (createdBy), whose rights it runs with from then on (automation.edit_keeps_author keeps the first author); a rule the agent actor becomes the author of lands DISABLED. The sink rule of create_automation_rule applies (personnel_sink_refused), so do same_rule_exists and, when what the rule does changes, action_input_missing and invalid_condition, and so does template_withheld: whoever is the author after the edit must be allowed to read what the rule reads.',
      ctxSchema({ ruleId: STR, patch: RULE_PATCH, idempotencyKey: STR }, ['ruleId', 'patch']),
      (ctx, input) => updateAutomationRule(ctx, input as unknown as Parameters<typeof updateAutomationRule>[1]),
    ),
    ctxAction(
      'enable_automation_rule',
      'write:reversible:outbound',
      'Let a rule fire again. Requires manage_automations, which is the asymmetry that makes disabling safe to leave open: anyone may stop a rule, only an administrator may start one. An archived rule refuses, so does one whose same rule is on (same_rule_exists, automation.same_rule) or that can never work (action_input_missing, invalid_condition), and so does one whose author may not read what the rule reads (template_withheld, the right in needs): give the author that right, or let somebody who has it change what the rule does.',
      ctxSchema({ ruleId: STR }, ['ruleId']),
      (ctx, input) => enableAutomationRule(ctx, input as unknown as { ruleId: string }),
    ),
    ctxAction(
      'disable_automation_rule',
      'write:reversible:stop',
      'Stop a rule firing, immediately. Deliberately requires NO capability at all: a stop button that needs a permission is not a stop button, and disabling only ever prevents a write, never causes one.',
      ctxSchema({ ruleId: STR }, ['ruleId']),
      (ctx, input) => disableAutomationRule(ctx, input as unknown as { ruleId: string }),
    ),
    ctxAction(
      'archive_automation_rule',
      'write:correctable:stop',
      'Retire a rule: it stops matching, disappears from the default list, and stops being enable-able. Never a delete, and its run history is untouched, because a firing that happened stays true after the rule that caused it is gone.',
      ctxSchema({ ruleId: STR }, ['ruleId']),
      (ctx, input) => archiveAutomationRule(ctx, input as unknown as { ruleId: string }),
    ),
    firingAction(
      'run_due_automations',
      'write:final:outbound',
      'The tick for schedule triggers: fire every enabled rule whose cadence has come due at asOf, at most ONCE each however far behind it had fallen. Requires manage_automations, because the tick is what makes a schedule rule write unattended. asOf may name a past instant but never a future one: the injected clock decides what is due, not the caller. Safe to call as often as you like: a repeated tick for the same asOf computes the same occurrence key and does nothing. A rule with chosen days or an hour fires at the latest such moment that has come, never for one from before the rule was switched on. Runs that wait (trigger.afterDays) and whose day has come act here too, judged again with the rights of that moment; one whose rule is off is cancelled.',
      ctxSchema({ asOf: STR }),
      (ctx, invoke, input) => runDueAutomations(ctx, invoke, input as unknown as { asOf?: string }),
    ),
    firingAction(
      'retry_automation_run',
      'write:final:outbound',
      'Finish a run that is stuck in `running`, which is what a process death between the claim and the settle leaves behind. Re-sends the SAME stored input, including the derived idempotency key, so a lost invocation that had in fact committed cannot happen twice. Runs as the actor the firing ran as, so a since-demoted author is refused now exactly as it would be on a fresh firing. The personnel judgement is made again as things stand (D321): a run whose stored actor may no longer read what it copied settles template_withheld, one that would copy it anywhere but as a record id into an HR or Spesen action settles personnel_sink_refused, and nothing is sent. A run from before the update that forbids copying files is never sent again: it settles run_from_before; check first whether the action was already done, else do it by hand. Requires manage_automations. A settled run refuses with run_not_stuck.',
      ctxSchema({ runId: STR, idempotencyKey: STR }, ['runId']),
      (ctx, invoke, input) =>
        retryAutomationRun(ctx, invoke, input as unknown as { runId: string; idempotencyKey?: string }),
    ),
    ctxAction(
      'list_automation_rules',
      'read',
      'List this workspace automation rules, newest first, archived ones excluded unless asked for. Also returns the CATALOGUE a rule can be built from: every registered trigger event, every write verb that is a legal action, and every condition operator, all read off the live registries so a picker cannot offer something the engine would refuse. stopped on a rule says since when, how often and with which error it fails; it is null while the rule works or is off. missingRight names the right its author (createdBy) lacks for the data the rule reads (every_right: something no page shows, or the whole answer): such a rule does not run until the author has the right, or somebody who has it changes what the rule does (a new name does not make them its author). timedRules says whether the clock may start the rules on a schedule: on, off (with the setting that stops them) or refused (with the error and since when), and how many enabled rules wait for it. nextRun on a rule is the next moment its chosen days or hour name (on a rule that is off: the first one if it were switched on now), null for an event and for a schedule without them; waiting counts its runs that wait for their day (list_automation_runs with status waiting names them). newRuleTime is the hour a new rule on a schedule starts with on the screen (setting automation.new_rule_time). savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ event: STR, enabled: BOOL, includeArchived: BOOL, savedViewId: STR }),
      (ctx, input) =>
        listAutomationRules(
          ctx,
          input as unknown as {
            event?: string;
            enabled?: boolean;
            includeArchived?: boolean;
            savedViewId?: string;
          },
        ),
    ),
    ctxAction(
      'get_automation_rule',
      'read',
      'Read one automation rule: its trigger, its condition, the verb it calls and the input template it calls it with, who authored it (and therefore whose capabilities its firings carry), and when it last fired. missingRight as in list_automation_rules.',
      ctxSchema({ ruleId: STR }, ['ruleId']),
      (ctx, input) => getAutomationRule(ctx, input as unknown as { ruleId: string }),
    ),
    ctxAction(
      'list_automation_runs',
      'read',
      "The run log, newest first: what fired, when, why, what it actually sent, and what came back. A run that waits for its day has status waiting and dueAt; cancelled says why in errorCode (rule_changed, rule_off, contact_erased, restored_copy). A failed run carries the target verb's own rejection code verbatim, so the reason reads the same way it would on that verb's own screen. A run whose action input the caller may not read (the fired verb, or personnel data (A24 US-A24.15) the template copied from its event) has actionInput null and withheld: <right>. A rule whose condition or template reads event data its author may not read does not run: the run is failed with template_withheld, and refusedRight names the missing right. Personnel data (and an expense claim) is copied only as the id of its record, into an HR or Spesen action that selects that record (D321, automation.personnel_flow): a notification, task, mail or comment never carries it, and no text field of any action does; such a run is failed with personnel_sink_refused, stores no input, and names the right in refusedRight. The same holds for a file, an access token or an access link; a run from before that rule (fromBefore: true) shows its input only to who holds every right, whatever it copied. limit is at most 200 (50 when left out); offset skips that many newer runs and more says whether older ones follow, so every run of the history can be read. emptyPlaceholders names the places of the rule's template that the event did not carry when the run was made: they were sent as nothing (setting automation.empty_placeholder = send), or the run failed with placeholder_empty and sent nothing (= fail).",
      ctxSchema({ ruleId: STR, status: STR, limit: INT, offset: INT }),
      (ctx, input) =>
        listAutomationRuns(ctx, input as unknown as { ruleId?: string; status?: string; limit?: number; offset?: number }),
    ),
    ctxAction(
      'get_automation_run',
      'read',
      'Read one firing in full, including the resolved action input that was really sent rather than the template it came from. actionInput is null with withheld: <right> when the caller may not read the fired verb or what the template copied from its event.',
      ctxSchema({ runId: STR }, ['runId']),
      (ctx, input) => getAutomationRun(ctx, input as unknown as { runId: string }),
    ),
  ];

  // The load-time handshake: A24 owns the RULE that an invoking verb may never be exempt, this file
  // supplies the FACT of which verbs invoke. Runs before the actions escape, so a firing verb left
  // ungated is a crash on import rather than an open door nobody audits.
  assertActionInvokersAreGated(firingVerbs);
  return actions;
}
