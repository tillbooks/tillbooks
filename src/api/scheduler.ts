/**
 * M00's local scheduler tick (US-M00.4): the process that supplies G01 with a clock while `till up`
 * runs.
 *
 * WHAT THIS OWNS, AND THE LINE IT DOES NOT CROSS. It owns the TICK, nothing else. Every cadence
 * semantic, every occurrence key, every retry record belongs to G01. A tick enumerates the live
 * workspaces and calls the EXISTING `run_due_automations` verb for each, through the SAME shared
 * dispatch every other caller uses (`getAction(...).run`), so it inherits G01's denylist, the P8
 * approval dial, the A24 capability gate and G01's once-per-occurrence idempotency for free. There is
 * deliberately no second cadence store and no M00-private retry loop: a second one would fork
 * ownership of "what is due" away from G01, which is exactly the bug this design refuses to write.
 *
 * THE ACTOR IS `system`, AND IT HOLDS ONE RIGHT (M01 US-M01.7). A tick is unattended, so it runs as `system` rather
 * than as a human or the agent seat, and `system` is no member of any book. The step mints an origin of its own
 * (`scheduledOrigin('timed_rules')`), and under that origin the A24 gate lets `system` ask for the due rules and nothing
 * else (`clockMayAsk`, `core/automation/timedRules.ts`); each firing then runs as its rule's author, their rights read
 * live. `automations.scheduler_role` = `none` keeps the clock out. A tick that is refused all the same is written down
 * (`noteTick`) and shown on the Automations page and in the Pendenzen: never a silent skip.
 *
 * THE ONE SECOND BRANCH: THE DAILY BANK FETCH (D142, A36 §12). Beside `run_due_automations` the tick
 * runs the automatic statement fetch, and it is a branch of its own on purpose, NOT a G01 rule:
 * `bank_sync` stays on the G01 denylist, so no stored rule can fire it at a cadence or from an event.
 * The rules for WHEN live in `core/banking/ebics/autoSync.ts` (daily at the connection's Swiss time,
 * the first tick after `till up` starts is the catch-up, three attempts a day, an hourly retry only for
 * a bank that did not answer or was busy); this file only walks the workspaces and calls the registry's
 * own `bank_sync` as a real seated actor whose `pay` right is checked live (critic F1: the schedule's
 * setter, else the owner seat, never a governed seat; see `autoSyncActor`), awaited through `runAsync` so the fetch runs in the sync worker and the
 * tick never blocks the process. Each attempt is appended to `bank_auto_sync_run`. A fetch another
 * caller is running (`sync_in_progress`) is not an attempt: the next tick decides again.
 *
 * THE ACTIVATION CHECK (D143, A36 §12.1). The same branch also checks, once a Swiss day, each connection
 * whose activation is in progress (`ini_sent`, `pending_bank_activation`): an HPB-only probe through the
 * engine's `checkBankActivation`, NOT a verb and NOT a G01 rule, so `bank_channel_connect` stays human
 * only and on the denylist. The probe never pins, confirms, resends a leg or changes trust; it runs as
 * the same live-checked seated actor as the fetch. The rules for when live in `activationCheck.ts`.
 *
 * THE THIRD BRANCH: THE DAILY RULE MINER (N03, D183). Once a Swiss day per live workspace (the first tick
 * after `till up` starts is the catch-up), the tick runs N03's miner (`mineRules`), which groups the
 * lookback's bank bookings and drafts a `set_bank_standard` Vorschlag per pattern. Like the activation
 * check it is an ENGINE call, not a registry verb, and it runs as `system`: A24 would refuse `system` in a
 * provisioned workspace, and the miner writes no rule, posts nothing and only drafts Vorschläge a person
 * approves (drafted as `system` whoever runs it). Its own setting (`rules.miner` = `off`) turns it off;
 * a failure is a diagnostics entry and the next day decides again. Which day ran is held per process: a
 * restart mines once more, which drafts nothing twice (each Vorschlag is keyed by its pattern).
 *
 * THE AUTOPILOT STEPS (N04, D183). After the miner, three engine steps per live workspace, each item in its
 * own transaction, none of them a G01 rule (their verbs are on the denylist) and none of them inside an import:
 *  - `autobook`: a Buchungsregel a PERSON granted books its new lines through the registry's own
 *    `book_bank_line`, AS THAT PERSON, whose `post` right is checked live (a governed or demoted granter
 *    suspends the grant); the offers of "künftig automatisch" are drafted here as `system`;
 *  - `dauerbuchungen`: a Vorlage schedule proposes (as `system`) or posts (through `post_entry`, as the person
 *    who set it, `post` checked live, else proposed) the periods that are due;
 *  - `recurring_invoices`: A12's due run as the owner seat (`studio`, its `issue` right checked live, never a
 *    governed seat), drafts only under `recurring.auto_generate` = `draft` (the default);
 *  - `rate_load` (US-A22.9): the published exchange rates once a Swiss day under `fx.rates_load` = `daily` (off), as the
 *    same owner seat (its `post` right checked live); it stands before the steps that convert;
 *  - `retainer_invoices` (D234 W1, B04 US-B04.13): B04's `retainer_run_due` as the same owner seat (its
 *    `retainer.manage` right checked live), drafts only under `retainers.auto_generate` = `draft`;
 *  - `asset_auto_run` (D241 an-run-auto): H04's `asset_depreciation_run_prepare` as the same owner seat (its
 *    `post` right checked live), drafts the last ended period's run only under `assets.auto_run` (off), never posts.
 * A failure is a diagnostics entry and never stops the next workspace; the next tick decides again.
 *
 * THE BACKUP BY ITSELF (G04 item 18). Last in the tick: under `backup.schedule` (off by default) a company is backed up once per
 * due day through the registry's own `create_backup`, as the person who set the schedule or the owner seat, never an agent. When
 * it is due, what is cleared and what a person is told live in `core/data/backupSchedule.ts`.
 *
 * `run_due_automations` NEVER THROWS PAST HERE. It always RETURNS a Result (P9), and the shared
 * dispatch's throw guard converts any escape into one, so a bad result on one workspace cannot stop
 * the tick reaching the next. A firing's outcome is read in G01's own run log; the tick's answer is read for one
 * thing, whether the book let the clock in at all (`noteTick`).
 */

import type { ActionDef, ApiDeps } from './registry.js';
import { getAction, wiredContext } from './registry.js';
import { runAutobookStep } from '../core/banking/autobook.js';
import { runDauerbuchungenStep } from '../core/ledger/vorlageSchedule.js';
import { schedulerRunsIn } from '../core/automation/schedulerSwitch.js';
import { runDueRecurring } from '../core/recurring/index.js';
import { CLOCK_ACTOR, TIMED_RULES_VERB, noteTick, timedRulesRunIn } from '../core/automation/index.js';
import type { ActionInvoker } from '../core/automation/index.js';
import { setSchedulerStatus } from './runtime-state.js';
import { makeContext } from '../core/context.js';
import { scheduledOrigin, withOrigin } from '../core/origin.js';
import type { DispatchOrigin } from '../core/origin.js';
import { inWorkspaceScope } from '../core/egress/connections.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import type { ActivationCheckReport } from '../core/banking/ebics/index.js';
import { capabilityFor, isGovernedSeat } from '../core/access/index.js';
import {
  belegeingangFolder,
  existingFolder,
  scanBelegeingang,
  sweepPendingFiles,
  pruneDropLinks,
  type BelegeingangCapture,
  type BelegeingangReport,
} from '../core/files/index.js';
import { getSetting } from '../core/settings/index.js';
import { runBackupStep } from '../core/data/backupSchedule.js';
import { mineRules } from '../core/banking/index.js';
import { runSettlementPullStep } from '../core/settlement/dailyPull.js';
import { billSeriesDue } from '../core/purchase/billSeries.js';
import { loadExchangeRates, publishedRateFeed, rateLoadDecision, recordRateLoadWithoutActor } from '../core/fx/index.js';
import {
  activationCheckConnections,
  activationCheckDecision,
  autoSyncActor,
  autoSyncConnections,
  autoSyncNoActorReason,
  autoSyncSetterKind,
  autoSyncTried,
  checkBankActivation,
  recordUnknownActivationAttempt,
  autoSyncDecision,
  isRetryableAutoOutcome,
  recordAutoSyncAttempt,
  zurichParts,
} from '../core/banking/ebics/index.js';

/** The default tick interval: one minute. */
export const DEFAULT_TICK_MS = 60_000;
/** The tightest tick the scheduler will run: 30 seconds. Faster buys nothing and only churns the WAL. */
export const MIN_TICK_MS = 30_000;
/** The slowest: 15 minutes. Beyond this a "daily" rule can slip a whole day past its due instant. */
export const MAX_TICK_MS = 15 * 60_000;

/** Clamp a requested interval into the supported band, falling back to the default for a bad value. */
export function clampTickMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_TICK_MS;
  return Math.min(MAX_TICK_MS, Math.max(MIN_TICK_MS, Math.trunc(requested)));
}

/** Read `TILL_TICK_MS` into a clamped interval; blank or unparseable falls back to the default. */
export function resolveTickMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TILL_TICK_MS?.trim();
  if (raw === undefined || raw === '' || !/^\d+$/.test(raw)) return DEFAULT_TICK_MS;
  return clampTickMs(Number(raw));
}

/** What one automatic fetch attempt did (D142), for the tick's caller and the suites. */
export type BankAutoSyncReport =
  | { workspaceId: string; connectionId: string; attempt: number; idempotencyKey: string; ok: boolean; code: string; retryable: boolean }
  | { workspaceId: string; connectionId: string; skipped: 'sync_in_progress' }
  | { workspaceId: string; connectionId: string; activationCheck: ActivationCheckReport };

/**
 * N02 (D183): the seat the Belegeingang captures as: the owner seat (D13's `studio`, the D142 fallback),
 * with `manage_files` checked LIVE on this tick, never a governed seat. Null when it does not hold it.
 */
export const BELEGEINGANG_SEAT = 'studio';

export interface Scheduler {
  /** Run exactly one tick now. Returns how many workspaces it drove `run_due_automations` for. */
  tickOnce(asOf?: string): number;
  /** N04 (D183): the three autopilot steps once, for one workspace (the tick runs them for every one). */
  autopilotTickOnce(workspaceId: string): void;
  /**
   * N02 (D183): the Belegeingang step and the pending-file sweep, once, for every live workspace (the
   * tick runs it after G01). Only on a host holding the local-file grant (`till up` in local mode);
   * elsewhere the sweep runs alone.
   */
  belegeingangTickOnce(): BelegeingangReport[];
  /**
   * D142: run the daily bank fetch branch once, awaited (the tick starts it without waiting; one runs
   * at a time). Resolves with what each due connection's attempt did.
   */
  bankTickOnce(): Promise<BankAutoSyncReport[]>;
  /** Arm the interval timer (unref'd, so it never keeps the process alive on its own). */
  start(): void;
  /** Disarm the timer and mark the scheduler off. Idempotent. */
  stop(): void;
}

export interface SchedulerOptions {
  /** The tick interval in milliseconds, already resolved. Defaults to `DEFAULT_TICK_MS`. */
  intervalMs?: number;
  /**
   * Enumerate the workspaces to tick. Defaults to every non-archived workspace in the store. Injected
   * for tests. A tick never touches an archived workspace: its books are read-only (A23).
   */
  listWorkspaceIds?: (deps: ApiDeps) => string[];
  /**
   * Drive one workspace's due cadences. Defaults to the shared-dispatch call as actor `system`.
   * Injected for tests so a suite can assert the tick reached the verb without a full G01 fixture.
   * What it answers is written down when it is a refusal (`noteTick`); nothing returned says nothing.
   */
  runDue?: (workspaceId: string, asOf?: string) => Result | void;
  /** The clock, injected so a test controls `lastTickAt`/`nextTickAt`. Defaults to the wall clock. */
  now?: () => Date;
  /** D142: turn the daily bank fetch branch off (a suite that only drives G01). Defaults to on. */
  bankAutoSync?: boolean;
  /** N02: turn the Belegeingang step and the pending sweep off (a suite that only drives G01). Defaults to on. */
  belegeingang?: boolean;
  /** N03: turn the daily rule miner off (a suite that only drives G01). Defaults to on. */
  ruleMiner?: boolean;
  /** N04: turn the autobook step off (a suite that only drives G01). Defaults to on. */
  autobook?: boolean;
  /** N04: turn the Dauerbuchungen step off. Defaults to on. */
  dauerbuchungen?: boolean;
  /** N04: turn the recurring-invoices step off. Defaults to on. */
  recurringInvoices?: boolean;
  /** D234 W1 (B04 US-B04.13): turn the Mandat step off. Defaults to on (it drafts only under retainers.auto_generate = draft). */
  retainerInvoices?: boolean;
  /** kr-rec-series: turn the recurring supplier bills off. Defaults to on (it runs only under bills.recurring_auto = on). */
  billSeries?: boolean;
  /** D241 an-run-auto: turn the prepared depreciation run off. Defaults to on (it drafts only under assets.auto_run). */
  assetAutoRun?: boolean;
  /** D198: turn the daily settlement feed pull off. Defaults to on (it runs only under settlement.pull_mode daily). */
  settlementPull?: boolean;
  /** US-A22.9: turn the daily rate load off. Defaults to on (it asks only under fx.rates_load daily). */
  rateLoad?: boolean;
  /** G04 item 18: turn the backup by itself off. Defaults to on (it runs only under backup.schedule). */
  backups?: boolean;
  /** D236 Einkauf (REQ): turn the Einkauf step off. Defaults to on (it runs only when one of its keys is on). */
  procurement?: boolean;
}

/** N04 (D183): the seat the recurring-invoices step runs as: the owner seat, the D142 fallback. */
export const RECURRING_SEAT = 'studio';

/** D236 Einkauf (slice C2): at most this many overdue orders are reported per workspace and tick. */
export const OVERDUE_SCAN_PER_TICK = 50;

/** Every non-archived workspace id, the default population a tick drives. */
function liveWorkspaceIds(deps: ApiDeps): string[] {
  const rows = deps.store.db
    .prepare('SELECT id FROM workspace WHERE archived = 0')
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Build a scheduler over `deps`. Nothing ticks until `start()` (or a manual `tickOnce()`), so
 * constructing one is free and a caller that only wants `tickOnce` in a test pays for no timer.
 */
export function createScheduler(deps: ApiDeps, opts: SchedulerOptions = {}): Scheduler {
  const intervalMs = clampTickMs(opts.intervalMs);
  const listWorkspaceIds = opts.listWorkspaceIds ?? liveWorkspaceIds;
  const now = opts.now ?? (() => new Date());
  const runDue =
    opts.runDue ??
    ((workspaceId: string, asOf?: string) => {
      const action = getAction(TIMED_RULES_VERB);
      if (action === undefined) return;
      // As `system`, through the shared dispatch: same gate, same denylist, same idempotency. The origin is minted for
      // this one call and retired when it ends (one mint row); it opens the gate of this verb and no other.
      return withOrigin(scheduledOrigin('timed_rules'), (origin) =>
        action.run({ ...deps, actor: CLOCK_ACTOR, origin }, { workspaceId, ...(asOf === undefined ? {} : { asOf }) }),
      );
    });

  /** The due rules of one book, and what became of the tick. One book's failure never keeps the next from its turn. */
  function runTimedRules(workspaceId: string, asOf?: string): void {
    try {
      const ctx = makeContext(deps.store, { workspaceId, actor: CLOCK_ACTOR, clock: deps.clock, ids: deps.ids });
      if (!timedRulesRunIn(ctx)) return;
      const result = runDue(workspaceId, asOf);
      if (result === undefined) return;
      if (noteTick(ctx, result) && !result.ok) stepFailed('timed_rules_refused', TIMED_RULES_VERB, new Error(result.error));
    } catch (e) {
      // Once a day, not once a minute, like the broken bank round (critic J5): the log is one for the install.
      const day = zurichParts(now().toISOString()).date;
      if (timedRulesFailedOn.get(workspaceId) === day) return;
      // With no log kept nothing was recorded: who turns it on sees the next failure (critic C6).
      if (stepFailed('timed_rules_failed', TIMED_RULES_VERB, e)) timedRulesFailedOn.set(workspaceId, day);
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let bankTick: Promise<BankAutoSyncReport[]> | undefined;
  /** The Swiss day each workspace's broken rules step was last recorded. */
  const timedRulesFailedOn = new Map<string, string>();
  /** N03: the Swiss day each workspace's rule miner last ran, in this process. */
  const minedOn = new Map<string, string>();
  /** The Swiss day each workspace's broken bank round was last recorded: the log is one for the install and keeps few entries. */
  const bankRoundFailedOn = new Map<string, string>();

  /** N03: run the rule miner for one workspace, once a Swiss day, as `system` (see the header). */
  function mineDaily(workspaceId: string): void {
    if (opts.ruleMiner === false) return;
    const day = zurichParts(now().toISOString()).date;
    if (minedOn.get(workspaceId) === day) return;
    minedOn.set(workspaceId, day);
    try {
      const ctx = makeContext(deps.store, { workspaceId, actor: 'system', clock: deps.clock, ids: deps.ids });
      ctx.store.tx(() => mineRules(ctx));
    } catch (e) {
      // The miner only drafts proposals: a failure is a diagnostics entry, and tomorrow decides again.
      deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'rule_miner_failed', action: 'mine_rules', error: e });
    }
  }

  /** N04: a registry write, through the shared dispatch, as `actor` (A24 resolved against them, live). */
  function registryWrite(name: string, origin?: DispatchOrigin): (actor: string, input: Record<string, unknown>, backupDueOn?: string) => Result {
    return (actor, input, backupDueOn) => {
      const action = getAction(name);
      if (action === undefined || action.kind !== 'write') return err('unknown_action_tool', { tool: name });
      // G24 K6b: a step that minted its own origin dispatches under it; every other step keeps the scheduler's
      // (the host's), which no gated verb admits.
      return action.run({ ...deps, actor, replay: true, ...(origin !== undefined ? { origin } : {}), ...(backupDueOn !== undefined ? { backupDueOn } : {}) }, input);
    };
  }

  /** N04: does `actor` hold `post` in `workspaceId` now, and is it a person (never a governed seat)? */
  function holdsPost(workspaceId: string): (actor: string) => boolean {
    return (actor) => !isGovernedSeat(deps.store, actor) && capabilityFor(deps.store, workspaceId, actor, 'post');
  }

  /** The day a company's backup step was last recorded as broken. */
  const backupBrokenOn = new Map<string, string>();

  /** G04 item 18: the backup by itself, last in the tick, so it holds what the other steps just did. */
  function backupStep(workspaceId: string): void {
    if (opts.backups === false) return;
    try {
      const ctx = makeContext(deps.store, { workspaceId, actor: 'system', clock: deps.clock, ids: deps.ids });
      const done = runBackupStep(ctx, (verb, actor, input, dueOn) => registryWrite(verb)(actor, input, dueOn));
      if (done !== null && 'failed' in done) stepFailed('scheduled_backup_failed', 'create_backup', new Error(done.failed));
    } catch (e) {
      const day = zurichParts(now().toISOString()).date;
      if (backupBrokenOn.get(workspaceId) === day) return;
      if (stepFailed('scheduled_backup_failed', 'create_backup', e)) backupBrokenOn.set(workspaceId, day);
    }
  }

  /** Ruling S15: the one switch per book, asked before any step; a book whose switch cannot be read runs nothing. */
  function runsByItself(workspaceId: string): boolean {
    try {
      return schedulerRunsIn(makeContext(deps.store, { workspaceId, actor: 'system', clock: deps.clock, ids: deps.ids }));
    } catch (e) {
      stepFailed('scheduler_switch_unreadable', 'scheduler', e);
      return false;
    }
  }

  /** Put a failed step in the log; false when the log is off and kept nothing. */
  function stepFailed(code: string, action: string, e: unknown): boolean {
    return deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code, action, error: e }) !== false;
  }

  /** N04 (D183): the three autopilot steps for one workspace (see the header). */
  function autopilotSteps(workspaceId: string): void {
    if (!runsByItself(workspaceId)) return;
    const system = (): ReturnType<typeof wiredContext> => wiredContext({ ...deps, actor: 'system' }, workspaceId);
    if (opts.rateLoad !== false) {
      try {
        // US-A22.9: the published rates, once a Swiss day under fx.rates_load daily, before the steps below convert with
        // them. As the owner seat, its `post` right checked live, never a governed seat; three attempts, an hour apart.
        if (rateLoadDecision(system()).due) {
          const key = `rates-daily:${deps.ids.next('rld')}`;
          if (holdsPost(workspaceId)(RECURRING_SEAT)) {
            const ctx = wiredContext({ ...deps, actor: RECURRING_SEAT }, workspaceId);
            inWorkspaceScope(workspaceId, () => loadExchangeRates(ctx, { idempotencyKey: key }, deps.rateFeed ?? publishedRateFeed, true));
          } else recordRateLoadWithoutActor(system(), key);
        }
      } catch (e) {
        stepFailed('rate_load_step_failed', 'load_exchange_rates', e);
      }
    }
    if (opts.autobook !== false) {
      try {
        // G24 K6b (US-G24.46): the autobook step's origin, minted for this step run and retired when it ends (one
        // mint row); its context and its port carry it, so a port kept past the step posts nothing.
        withOrigin(scheduledOrigin('autobook'), (origin) =>
          runAutobookStep(wiredContext({ ...deps, actor: 'system', origin }, workspaceId), { book: registryWrite('book_bank_line', origin), holdsPost: holdsPost(workspaceId) }),
        );
      } catch (e) {
        stepFailed('autobook_step_failed', 'autobook', e);
      }
    }
    if (opts.dauerbuchungen !== false) {
      try {
        // G24 K6b (US-G24.46): the Dauerbuchungen step's origin, minted for this step run and retired when it ends
        // (one mint row): its filings (`proposeRun`, `reproposeStale`) and its direct posts carry it.
        withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
          runDauerbuchungenStep(wiredContext({ ...deps, actor: 'system', origin }, workspaceId), { post: registryWrite('post_entry', origin), holdsPost: holdsPost(workspaceId) }, (_scheduleId, e) =>
            stepFailed('dauerbuchung_failed', 'dauerbuchungen', e),
          ),
        );
      } catch (e) {
        stepFailed('dauerbuchungen_step_failed', 'dauerbuchungen', e);
      }
    }
    if (opts.settlementPull !== false) {
      try {
        // D198: the daily feed pull, as the person who saved each source (live `post`, never a governed seat).
        runSettlementPullStep(system(), { pull: registryWrite('pull_settlement'), holdsPost: holdsPost(workspaceId) });
      } catch (e) {
        stepFailed('settlement_pull_step_failed', 'pull_settlement', e);
      }
    }
    if (opts.recurringInvoices !== false) {
      try {
        const mode = getSetting<string>(system(), 'recurring.auto_generate');
        // The owner seat, its right to run the due invoices checked live; never a governed seat.
        if (mode !== 'off' && !isGovernedSeat(deps.store, RECURRING_SEAT) && capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'issue')) {
          const invoke: ActionInvoker = (tool, input, asActor) => registryWrite(tool)(asActor, input);
          runDueRecurring(wiredContext({ ...deps, actor: RECURRING_SEAT }, workspaceId), invoke, { issue: mode === 'honour_auto_issue' ? 'asked' : 'never' });
        }
      } catch (e) {
        stepFailed('recurring_step_failed', 'run_due_recurring', e);
      }
    }
    if (opts.retainerInvoices !== false) {
      try {
        // D234 W1 (B04 US-B04.13): due Mandat periods drafted as the owner seat, its `retainer.manage` right
        // checked live, never a governed seat; through the registry's own `retainer_run_due` (drafts only,
        // at most 24 periods per Mandat per tick, failures on the run log and retried next tick).
        const mode = getSetting<string>(system(), 'retainers.auto_generate');
        if (mode === 'draft' && !isGovernedSeat(deps.store, RECURRING_SEAT) && capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'retainer.manage')) {
          registryWrite('retainer_run_due')(RECURRING_SEAT, { workspaceId });
        }
      } catch (e) {
        stepFailed('retainer_step_failed', 'retainer_run_due', e);
      }
    }
    if (opts.billSeries !== false) {
      try {
        // kr-rec-series (wied-5), `bills.recurring_auto` (off by default): the due recurring supplier bills as the owner seat,
        // its `post` right checked live, never a governed seat. A minted key (K1): the period row keeps each written once.
        if (getSetting<string>(system(), 'bills.recurring_auto') === 'on' && !isGovernedSeat(deps.store, RECURRING_SEAT) && capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'post') && billSeriesDue(system())) {
          registryWrite('run_due_bill_series')(RECURRING_SEAT, { workspaceId, idempotencyKey: `bill-series-auto:${deps.ids.next('bsa')}` });
        }
      } catch (e) {
        stepFailed('bill_series_step_failed', 'run_due_bill_series', e);
      }
    }
    if (opts.assetAutoRun !== false) {
      try {
        // D241 an-run-auto (US-H04.12, a14): the last ended period's depreciation run, PREPARED as a draft under
        // `assets.auto_run` as the owner seat, its `post` right checked live, never a governed seat; through the
        // registry's own `asset_depreciation_run_prepare`, which never posts and stacks no second draft.
        if (getSetting<boolean>(system(), 'assets.auto_run') === true && !isGovernedSeat(deps.store, RECURRING_SEAT) && capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'post')) {
          // A minted key (K1): the verb is idempotent on STATE (a live run for the period answers run_exists), so
          // each tick needs no replay of the last, and no caller can spend the tick's key first.
          registryWrite('asset_depreciation_run_prepare')(RECURRING_SEAT, { workspaceId, idempotencyKey: `assets-auto-run:${deps.ids.next('aar')}` });
        }
      } catch (e) {
        stepFailed('asset_auto_run_step_failed', 'asset_depreciation_run_prepare', e);
      }
    }
    if (opts.procurement !== false) {
      try {
        // D236 Einkauf (REQ): reorder drafts (purchasing.reorder_auto = draft) and backorder requisitions
        // (purchasing.backorder_requisition, purchasing.buy_on_order), all off by default, so nothing is called
        // until a key is on. The owner seat, its `manage_master_data` right checked live, never a governed seat.
        const sys = system();
        const on =
          getSetting<string>(sys, 'purchasing.reorder_auto') === 'draft' ||
          getSetting<boolean>(sys, 'purchasing.backorder_requisition') === true ||
          getSetting<boolean>(sys, 'purchasing.buy_on_order') === true;
        if (on && !isGovernedSeat(deps.store, RECURRING_SEAT) && capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'manage_master_data')) {
          registryWrite('procurement_run_due')(RECURRING_SEAT, { workspaceId });
        }
      } catch (e) {
        stepFailed('procurement_step_failed', 'procurement_run_due', e);
      }
      try {
        // D236 Einkauf (slice C2, ek-send-reminder): the overdue deliveries under purchasing.overdue_event (off by
        // default). `po_overdue_scan` reports ONE order per call (one `po.overdue` occurrence each, the Pendenz
        // `po_overdue` follows), and marks it for its expected date, so a second tick the same day reports nothing
        // again: idempotent per order and date. Bounded per tick; what is left waits for the next tick.
        const sys = system();
        if (
          getSetting<boolean>(sys, 'purchasing.overdue_event') === true &&
          !isGovernedSeat(deps.store, RECURRING_SEAT) &&
          capabilityFor(deps.store, workspaceId, RECURRING_SEAT, 'manage_master_data')
        ) {
          const scan = registryWrite('po_overdue_scan');
          for (let i = 0; i < OVERDUE_SCAN_PER_TICK; i += 1) {
            const r = scan(RECURRING_SEAT, { workspaceId });
            if (!r.ok || (r as unknown as { overduePoId: string | null }).overduePoId === null) break;
          }
        }
      } catch (e) {
        stepFailed('procurement_step_failed', 'po_overdue_scan', e);
      }
    }
  }

  async function bankTickOnce(): Promise<BankAutoSyncReport[]> {
    const reports: BankAutoSyncReport[] = [];
    // D143 critic F1: yield a macrotask first, so nothing below ever runs inside the caller's stack
    // (`start()`, `tickOnce()`): the tick is armed, the caller returns, then the branch runs.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The upgrade hold (D263 unit 3): no bank download while the book is held. The bank would hand the
    // lines over and take its receipt, and the booking would then be refused at the store: lines lost.
    // `start()`'s catch-up runs through here too, so a held start fetches nothing.
    if (deps.store.isHeld?.() === true) return reports;
    const action = getAction('bank_sync');
    if (action === undefined) return reports;
    for (const workspaceId of listWorkspaceIds(deps).filter(runsByItself)) {
      try {
        await bankRoundOf(workspaceId, action, reports);
      } catch (e) {
        // One company's unreadable bank row (a restored date that is none) never keeps the others from being asked.
        // Recorded once a day, not once a minute, or it would push the others' errors out of the log (critic J5).
        const day = zurichParts(now().toISOString()).date;
        if (bankRoundFailedOn.get(workspaceId) === day) continue;
        // With no log kept nothing was recorded: who turns it on sees the next round fail (critic C6).
        const kept = deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'bank_round_failed', action: 'bank_sync', error: e });
        if (kept !== false) bankRoundFailedOn.set(workspaceId, day);
      }
    }
    return reports;
  }

  /** The daily bank fetch and the daily activation check of one company; its reports are added to `reports`. */
  async function bankRoundOf(workspaceId: string, action: ActionDef, reports: BankAutoSyncReport[]): Promise<void> {
    const ctx = makeContext(deps.store, { workspaceId, actor: 'system', clock: deps.clock, ids: deps.ids });
    for (const conn of autoSyncConnections(ctx)) {
      const startedAt = now().toISOString();
      const decision = autoSyncDecision(ctx, conn, startedAt);
      if (!decision.due) continue;
      const input = { workspaceId, connectionId: conn.id, idempotencyKey: decision.idempotencyKey };
      // Critic F1: a real seated actor, its `pay` right checked live now; never an automation identity.
      const runAs = autoSyncActor(ctx, conn);
      let result: Result;
      if (runAs === null) {
        result = err('auto_sync_no_actor', {
          connectionId: conn.id,
          // Critic R2-2: say what was tried, the schedule's setter and the owner seat, nothing more.
          // Critic R3-2 (D142): a schedule nobody ever set has no setter, so only the owner seat was tried.
          // Critic LB-1 (D143): nor was an agent setter (a governed seat is skipped), so say who WAS tried.
          tried: autoSyncTried(ctx, conn),
          reason: autoSyncNoActorReason(autoSyncSetterKind(ctx, conn)),
        });
      } else {
        const seated: ApiDeps = { ...deps, actor: runAs };
        try {
          result = action.runAsync !== undefined ? await action.runAsync(seated, input) : action.run(seated, input);
        } catch (e) {
          result = err('unexpected_error', { action: 'bank_sync', message: e instanceof Error ? e.message : String(e) });
        }
      }
      if (!result.ok && result.error === 'sync_in_progress') {
        reports.push({ workspaceId, connectionId: conn.id, skipped: 'sync_in_progress' });
        continue;
      }
      const retryable = isRetryableAutoOutcome(result);
      try {
        recordAutoSyncAttempt(ctx, {
          connectionId: conn.id,
          localDate: decision.localDate,
          attempt: decision.attempt,
          idempotencyKey: decision.idempotencyKey,
          startedAt,
          finishedAt: now().toISOString(),
          result,
          retryable,
          runAs,
        });
      } catch (e) {
        // The attempt row is bookkeeping about the fetch, never the fetch: a failure to append it is a
        // diagnostics entry, and the next tick decides again (the idempotency key keeps it to one fetch).
        deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'bank_auto_sync_record_failed', action: 'bank_sync', error: e });
      }
      reports.push({
        workspaceId,
        connectionId: conn.id,
        attempt: decision.attempt,
        idempotencyKey: decision.idempotencyKey,
        ok: result.ok,
        code: result.ok ? String((result.download as { outcome?: unknown } | undefined)?.outcome ?? result.reason ?? 'ok') : String(result.error),
        retryable,
      });
    }
    // D143: the daily activation check. Its own context carries the host's wire and keystore (the
    // probe is an engine call, not a registry verb, so nothing else would hand them over).
    const probeCtx = makeContext(deps.store, {
      workspaceId,
      actor: 'system',
      clock: deps.clock,
      ids: deps.ids,
      ...(deps.ebicsTransport !== undefined ? { ebicsTransport: deps.ebicsTransport } : {}),
      ...(deps.ebicsKeystore !== undefined ? { ebicsKeystore: deps.ebicsKeystore } : {}),
    });
    for (const conn of activationCheckConnections(probeCtx)) {
      const at = now().toISOString();
      const decision = activationCheckDecision(probeCtx, conn, at);
      if (!decision.due) continue;
      try {
        // D143 critic F1: under `till up` the probe runs in the worker (its HPB may park a thread for up
        // to 60 s); only a host without a runner (the suites, an in-memory book) runs it in process.
        let checked: ActivationCheckReport | null;
        if (deps.bankActivationRunner !== undefined) {
          const answer = await deps.bankActivationRunner({ ...deps, actor: 'system' }, { workspaceId, connectionId: conn.id, now: at });
          checked = answer.ok ? ((answer.report as ActivationCheckReport | null | undefined) ?? null) : null;
          if (!answer.ok) {
            deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'bank_activation_check_failed', action: 'bank_activation_check', error: new Error(String(answer.error)) });
          }
          // Critic R2-1: a worker that failed, or answered nothing, while the attempt is STILL due here, left
          // no count; the main thread records the attempt itself, so the hourly retry and the daily cap hold
          // for worker runs as they do for HPBs. A worker that did its attempt made it not due any more.
          if (checked === null && activationCheckDecision(probeCtx, conn, at).due) {
            const reason = answer.ok ? 'worker_no_report' : String(answer.error);
            recordUnknownActivationAttempt(probeCtx, { connectionId: conn.id, localDate: decision.localDate, attempt: decision.attempt, checkedAt: at, reason });
          }
          if (!answer.ok) continue;
        } else {
          // E07: an engine call, not a verb, so it names its workspace for the connection note itself.
          checked = inWorkspaceScope(workspaceId, () => checkBankActivation(probeCtx, { connectionId: conn.id, now: at }));
        }
        if (checked !== null) reports.push({ workspaceId, connectionId: conn.id, activationCheck: checked });
      } catch (e) {
        // A check is bookkeeping about the bank, never the books: a failure is a diagnostics entry, and
        // the next tick decides again.
        deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'bank_activation_check_failed', action: 'bank_activation_check', error: e });
      }
    }
  }

  function startBankTick(): void {
    if (opts.bankAutoSync === false || bankTick !== undefined) return;
    bankTick = bankTickOnce()
      .catch(() => [] as BankAutoSyncReport[])
      .finally(() => {
        bankTick = undefined;
      });
  }

  /**
   * N02 (D183): sweep the pending files of decided Vorschläge, then scan each workspace's Belegeingang as
   * the seated owner. A folder two live workspaces name is skipped for both. A failure in one workspace is
   * a diagnostics entry and never stops the next.
   */
  function belegeingangTickOnce(): BelegeingangReport[] {
    const reports: BelegeingangReport[] = [];
    const ids = listWorkspaceIds(deps);
    const ctxOf = (workspaceId: string, actor: string) => makeContext(deps.store, { workspaceId, actor, clock: deps.clock, ids: deps.ids });
    for (const workspaceId of ids) {
      try {
        const swept = sweepPendingFiles(ctxOf(workspaceId, 'system'));
        for (const skipped of swept.skipped) {
          deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'pending_file_sweep_skipped', action: 'pending_file_sweep', error: new Error(`${skipped.fileId}: ${skipped.reason}`) });
        }
        // Critic F3/F7: expired drop links lose their clear token, and old link rows are pruned.
        pruneDropLinks(ctxOf(workspaceId, 'system'));
      } catch (e) {
        deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'pending_file_sweep_failed', action: 'pending_file_sweep', error: e });
      }
    }
    if (deps.localFiles === undefined) return reports;
    const awake = ids.filter(runsByItself);
    // Which real folder each workspace scans, so a folder two books name is never fed into either.
    const named = new Map<string, number>();
    for (const workspaceId of awake) {
      const ctx = ctxOf(workspaceId, 'system');
      if (getSetting<string>(ctx, 'files.belegeingang_scan') !== 'on') continue;
      const real = existingFolder(belegeingangFolder(ctx, deps.localFiles));
      if (real !== null) named.set(real, (named.get(real) ?? 0) + 1);
    }
    const shared = new Set([...named].filter(([, n]) => n > 1).map(([folder]) => folder));
    const action = getAction('capture_document');
    for (const workspaceId of awake) {
      try {
        const seated = capabilityFor(deps.store, workspaceId, BELEGEINGANG_SEAT, 'manage_files') && !isGovernedSeat(deps.store, BELEGEINGANG_SEAT);
        const capture: BelegeingangCapture | null =
          seated && action !== undefined
            ? (input) => action.run({ ...deps, actor: BELEGEINGANG_SEAT }, { workspaceId, ...input })
            : null;
        reports.push(scanBelegeingang(ctxOf(workspaceId, BELEGEINGANG_SEAT), { grant: deps.localFiles, capture, sharedFolders: shared }));
      } catch (e) {
        deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'belegeingang_scan_failed', action: 'belegeingang', error: e });
      }
    }
    return reports;
  }

  function tickOnce(asOf?: string): number {
    // The upgrade hold: a held book runs no cadence; the first tick after the release catches up.
    if (deps.store.isHeld?.() === true) return 0;
    const ids = listWorkspaceIds(deps).filter(runsByItself);
    for (const id of ids) runTimedRules(id, asOf);
    if (opts.belegeingang !== false) belegeingangTickOnce();
    // N03: the daily rule miner, after the G01 cadences of the tick.
    for (const id of ids) mineDaily(id);
    // N04: the autopilot steps (autobook, Dauerbuchungen, recurring invoices), after the miner.
    for (const id of ids) autopilotSteps(id);
    for (const id of ids) backupStep(id);
    // D142: the daily bank fetch, started and not awaited: it runs in the sync worker while the tick
    // returns, and a fetch still running when the next tick fires is not started twice.
    startBankTick();
    const at = now();
    setSchedulerStatus({
      enabled: timer !== undefined,
      lastTickAt: at.toISOString(),
      nextTickAt: new Date(at.getTime() + intervalMs).toISOString(),
    });
    return ids.length;
  }

  return {
    tickOnce,
    autopilotTickOnce: autopilotSteps,
    belegeingangTickOnce,
    bankTickOnce,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => tickOnce(), intervalMs);
      // Do not let the tick timer, on its own, hold the event loop open: the HTTP listener is what
      // keeps `till up` alive, and a lone timer should never turn a finished process into a zombie.
      timer.unref?.();
      // D142: the catch-up. The daily bank fetch is decided once at start, so TILL closed at 07:00
      // fetches as soon as `till up` runs, not a tick later. G01's cadences keep their first tick.
      startBankTick();
      const at = now();
      setSchedulerStatus({
        enabled: true,
        lastTickAt: null,
        nextTickAt: new Date(at.getTime() + intervalMs).toISOString(),
      });
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      setSchedulerStatus({ enabled: false, lastTickAt: null, nextTickAt: null });
    },
  };
}
