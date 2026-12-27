// @ts-nocheck
/**
 * A VERB THAT LEADS TO A BOOKING LATER ASKS A PERSON TOO.
 *
 * `dial-covers-entry-minting` finds the verbs that book in their own call. It cannot see the other half: a row an agent
 * writes today that the scheduler books from tomorrow, in the owner's name, with nobody at the screen. `create_bill_series`
 * was that hole (25.12.2026): it books nothing itself, so no guard named it, and the bill it leads to was posted.
 *
 * Two rules, both read from the code:
 *   1. every step of the scheduler that can book names its STANDING ORDERS here: the tables whose rows decide what it books;
 *   2. every write verb that can INSERT into or UPDATE such a table stands in a dial family, or says here why not.
 *
 * What it cannot see: a table name put together at run time (`contacts_merge` moves its references that way, so its rules are
 * asserted by name below), and which column a verb writes (an input-keyed rule counts as governed).
 *
 * HOW IT BITES: take `create_bill_series` out of `DIAL_CAPABILITY_FOR_ACTION`, or give the scheduler a new step that books.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { ACTIONS } from '../../dist/api/registry.js';
import { DIAL_CAPABILITY_FOR_ACTION, INPUT_KEYED_DIAL_RULES } from '../../dist/core/agent/index.js';
import { STANDING_ORDERS_WITH_A_CODE } from '../../dist/core/agent/dialMap.js';
import { analysePostingGraph } from '../../scripts/lib/posting-graph.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const VERBS = analysePostingGraph(ROOT);
const KIND = new Map(ACTIONS.map((a) => [a.name, a.kind]));
const INPUT_KEYED = new Set(INPUT_KEYED_DIAL_RULES.map((r) => r.action));
const governed = (name) => DIAL_CAPABILITY_FOR_ACTION[name] !== undefined || INPUT_KEYED.has(name);

/** What each unattended step books from. A step is a verb the scheduler dispatches, or a step function it runs. */
const STANDING_ORDERS = {
  book_bank_line: ['rule_autobook_grant'],
  post_entry: ['vorlage_schedule'],
  pull_settlement: ['settlement_source'],
  run_due_bill_series: ['bill_series'],
  runDueRecurring: ['recurring_schedule'],
  TIMED_RULES_VERB: ['automation_rule'],
};

/** The scheduler's steps that book nothing, each with what it makes instead. */
const BOOKS_NOTHING = {
  retainer_run_due: 'drafts of a Mandat\'s due periods',
  asset_depreciation_run_prepare: 'a prepared run; posting it is its own verb',
  procurement_run_due: 'requisitions and order drafts',
  po_overdue_scan: 'one event per overdue order',
  capture_document: 'a paper in the inbox of receipts, and a draft at most',
  bank_sync: 'bank lines in the inbox; what books them is book_bank_line',
};

/** What the scheduler calls in the core directly, each with the step it belongs to. A new call here is a new step until somebody says what it is. */
const CALLED_DIRECTLY = {
  runAutobookStep: 'books through its port, book_bank_line',
  runDauerbuchungenStep: 'books through its port, post_entry',
  runSettlementPullStep: 'books through its port, pull_settlement',
  runDueRecurring: 'a step of its own, in STANDING_ORDERS',
  mineRules: 'drafts rule proposals only',
  billSeriesDue: 'reads whether run_due_bill_series has work',
  runBackupStep: 'makes and keeps backups through its port; it books nothing',
  ...Object.fromEntries(['belegeingangFolder', 'existingFolder', 'scanBelegeingang', 'sweepPendingFiles'].map((n) => [n, 'the folder of receipts: files and captures, drafts at most'])),
  ...Object.fromEntries(['loadExchangeRates', 'rateLoadDecision', 'recordRateLoadWithoutActor'].map((n) => [n, 'published exchange rates into the rate list, when and as whom, and the log of it; a rate books nothing'])),
  pruneDropLinks: 'ends links whose time is over',
  ...Object.fromEntries(
    ['activationCheckConnections', 'activationCheckDecision', 'autoSyncActor', 'autoSyncConnections', 'autoSyncNoActorReason', 'autoSyncSetterKind', 'autoSyncTried', 'autoSyncDecision', 'checkBankActivation', 'isRetryableAutoOutcome', 'recordAutoSyncAttempt', 'recordUnknownActivationAttempt'].map((n) => [n, 'when the bank is asked, as whom, and the log of it; what comes in is bank_sync']),
  ),
  zurichParts: 'reads the day',
  schedulerRunsIn: 'reads the switch', timedRulesRunIn: 'reads the switch', noteTick: 'writes the log of the timed rules', getSetting: 'reads',
  capabilityFor: 'reads', isGovernedSeat: 'reads', makeContext: 'wiring', scheduledOrigin: 'wiring', withOrigin: 'wiring', inWorkspaceScope: 'wiring', err: 'wiring',
};

/** Write verbs that reach a standing order's table and stand in no dial family, each with a reason a reader can check. */
const NOT_GOVERNED = {
  archive_cost_center: 'moves the cost centre of what is stored to its replacement, never the supplier, the customer, the amount, the account or the day',
  clear_vorlage_schedule: 'the stop direction: ends a Dauerbuchung',
  disable_automation_rule: 'the stop direction',
  archive_automation_rule: 'the stop direction',
  config_apply: 'person only: the engine refuses every governed seat; an agent sets a package up through the calls config_diff names, each governed by itself',
  grant_rule_autobook: 'human-only: the engine refuses every governed seat',
  set_rule_autobook_ceiling: 'human-only: the engine refuses every governed seat',
  revoke_rule_autobook: 'the stop direction',
  switch_on_restored_autobook: 'human-only: the engine refuses every governed seat',
  undo_bookings: 'dispatches: each item is its own governed reverse_entry or reopen_bank_line call, which only suspend a grant',
  liquidity_plan_propose: 'reads the schedules through the forecast; it writes a payment proposal only',
  migration_create_testmandant: 'seeds the two shipped rules, which only start a checklist, into the company it makes',
  create_demo_workspace: 'seeds the two shipped rules, which only start a checklist, into the demo it makes',
  env_create: 'a new environment beside the company: the two shipped rules, or with policy copy the company\'s own standing orders as they stand; no new one is written and the company itself is untouched',
  onboard_client: 'seeds the two shipped rules, which only start a checklist, into the company it makes',
  create_workspace: 'seeds the two shipped rules, which only start a checklist, into the company it makes',
  bootstrap_workspace: 'seeds the two shipped rules, which only start a checklist, into the company it makes',
  try_backup: 'loads the copy into a book of its own that is removed right after; the company itself gets one line in its audit',
  restore_backup: 'an agent restores only when the owner says so (access.agent_restore), and what books by itself comes back off',
};

test('every step of the scheduler says what it books from, or that it books nothing', () => {
  const source = readFileSync(join(ROOT, 'src/api/scheduler.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const dispatched = [...source.matchAll(/(?:registryWrite|getAction)\(\s*(?:'([a-z0-9_]+)'|([A-Z_]+))/g)].map((m) => m[1] ?? m[2]);
  const functions = [...source.matchAll(/\b(runDueRecurring)\(/g)].map((m) => m[1]);
  const steps = [...new Set([...dispatched, ...functions])];
  assert.ok(steps.length >= 10, `the scheduler's steps are found: ${steps.join(' ')}`);
  assert.deepEqual(steps.filter((s) => STANDING_ORDERS[s] === undefined && BOOKS_NOTHING[s] === undefined), [], 'a new step: name the tables it books from in STANDING_ORDERS, or in BOOKS_NOTHING what it makes');
  assert.deepEqual([...Object.keys(STANDING_ORDERS), ...Object.keys(BOOKS_NOTHING)].filter((s) => !steps.includes(s)), [], 'a step that is gone');
  assert.deepEqual(Object.keys(BOOKS_NOTHING).filter((s) => VERBS.get(s)?.mints !== false), [], 'said to book nothing, and it reaches postEntry');
});

test('every core function the scheduler calls by itself is named here', () => {
  const source = readFileSync(join(ROOT, 'src/api/scheduler.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const imported = [...source.matchAll(/^import \{([^}]+)\} from '(\.\.\/core\/|\.\/)[^']*'/gm)].filter((m) => m[2] === '../core/').flatMap((m) => m[1].split(',').map((n) => n.trim().split(/\s+as\s+/).at(-1))).filter((n) => n !== '');
  const called = imported.filter((n) => new RegExp(`\\b${n}(?:<[^>]*>)?\\(`).test(source.replace(/^import .*$/gm, '')));
  assert.ok(called.length > 10, called.join(' '));
  assert.deepEqual(called.filter((n) => CALLED_DIRECTLY[n] === undefined), [], 'the scheduler does something new: say in CALLED_DIRECTLY what, and in STANDING_ORDERS what it books from');
  assert.deepEqual(Object.keys(CALLED_DIRECTLY).filter((n) => !called.includes(n)), [], 'gone');
});

test('every write verb that can write a standing order stands in a dial family, or NOT_GOVERNED says why', () => {
  const tables = [...new Set(Object.values(STANDING_ORDERS).flat())];
  const writers = new Map(tables.map((t) => [t, [...VERBS].filter(([name, v]) => KIND.get(name) !== 'read' && v.writes.includes(t)).map(([name]) => name)]));
  for (const [table, names] of writers) assert.ok(names.length > 0, `${table}: no verb writes it, so the graph lost it or the table is gone`);
  const open = [...writers].flatMap(([table, names]) => names.filter((n) => !governed(n) && NOT_GOVERNED[n] === undefined).map((n) => `${n} (${table})`));
  assert.deepEqual(open, [], 'the scheduler books from what these verbs write, and an agent at the default ask runs them with no Vorschlag: map them in src/core/agent/dialMap.ts');
  const all = new Set([...writers.values()].flat());
  assert.deepEqual(Object.keys(NOT_GOVERNED).filter((n) => !all.has(n) || governed(n)), [], 'stale reasons');
});

test('the VAT code rule looks at every standing order, and at the Mandate that are drafted by themselves', () => {
  assert.deepEqual(Object.keys(STANDING_ORDERS_WITH_A_CODE).sort(), [...new Set(Object.values(STANDING_ORDERS).flat()), 'retainer'].sort());
});

test('a merge names the standing orders it moves, since its table names are put together at run time', () => {
  const rules = INPUT_KEYED_DIAL_RULES.filter((r) => r.action === 'contacts_merge').map((r) => String(r.whenBook));
  for (const table of ['recurring_schedule', 'bill_series']) assert.ok(rules.some((r) => r.includes(`FROM ${table}`)), `contacts_merge moves ${table} with no rule of its own`);
});
