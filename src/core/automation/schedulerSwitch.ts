/**
 * THE ONE SWITCH FOR WHAT RUNS BY ITSELF IN A BOOK (ruling S15, D172): `automation.scheduler`, on by default. The
 * scheduler (`src/api/scheduler.ts`) asks it once per book and tick, before any step, so a step added later is covered
 * without being named here. Off stops the steps and nothing else: a person, or an agent under its own rights, still runs
 * each one by hand. An agent restore lands it off (`AgentRestoreRows`), because a copy must not work beside its original.
 */

import type { WorkspaceContext } from '../context.js';
import { settingInForce } from '../settings/settings.js';

export const AUTOMATION_SCHEDULER_SETTING = 'automation.scheduler';

/**
 * May the scheduler work in this book on its own? A stored value that cannot be read THROWS: everywhere else it counts as
 * the default, but here the default is «on», and a book somebody switched off must not start because its row is damaged.
 */
export function schedulerRunsIn(ctx: WorkspaceContext): boolean {
  const { value, stale } = settingInForce<string>(ctx, AUTOMATION_SCHEDULER_SETTING);
  if (stale) throw new Error(`${AUTOMATION_SCHEDULER_SETTING}: the stored value cannot be read`);
  return value !== 'off';
}
