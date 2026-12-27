/**
 * D239 (area 09), pj-bud-alert: the `project.budget_reached` tick source, one row in G01's `TICK_SOURCES`
 * (`src/core/automation/tick.ts`), the `task.due` shape. A budget is reached by work being recorded, not by one
 * verb, so the event fires from `run_due_automations` over the SAME predicate `costing_budget_alerts` answers with
 * (`budgetAlertsReached`), and "in the list" and "fires the rule" cannot drift apart.
 *
 * THE OCCURRENCE KEY (pj-agent-event-keys): `project.budget_reached:<project>:<threshold>:<budget>:<period>`. Each
 * threshold of each project fires ONCE per budget and period however many ticks see it (`automation_run_once`
 * refuses the second claim); two projects, or the 80 % and the 100 % threshold, are two occurrences; a raised
 * budget or a new month of a monthly budget arms it again. The payload carries the project's `managerUserId`, so
 * the default rule the gap map names (e14: tell the person responsible at 80 %) is one `notifications_deliver`
 * action with `userId` read from `result.project.managerUserId`.
 *
 * A read: the source only SELECTs. All imports from the automation module are TYPE-ONLY, so the runtime graph stays
 * acyclic (the tasks precedent).
 */

import type { WorkspaceContext } from '../context.js';
import type { TickSource } from '../automation/tick.js';
import type { AutomationEvent, RuleRow } from '../automation/fire.js';
import { budgetAlertsReached } from './budget.js';
import { workDayOf } from '../time/day.js';

export const projectBudgetTickSource: TickSource = {
  events: ['project.budget_reached'],

  due(ctx: WorkspaceContext, _rule: RuleRow, _lastFiredAt: string | null, asOf: string): AutomationEvent[] {
    const day = workDayOf(ctx, asOf);
    return budgetAlertsReached(ctx, { asOf: day }).map((alert) => {
      const result = {
        project: { id: alert.projectId, code: alert.code, name: alert.name, managerUserId: alert.managerUserId },
        thresholdBp: alert.thresholdBp,
        usedBp: alert.usedBp,
        period: alert.period,
        standing: alert.standing,
      };
      return {
        event: 'project.budget_reached',
        entityKind: 'project',
        entityId: alert.projectId,
        payload: { input: {}, result, budget: result },
        eventRef: alert.occurrenceKey,
        emittedBy: '',
      };
    });
  },
};
