// @ts-check
/**
 * The RENAME GUARD for the engine's success payload, and the ratchet over how many verbs have one.
 *
 * THE DEFECT THIS EXISTS FOR. `src/core/result.ts` declared `Ok` as one open shape for every verb:
 * `{ ok: true }` plus `[key: string]: unknown`. So `postEntry(...).entryId` was `unknown` to the
 * suites, to the MCP layer and to the Studio alike, and renaming that field to `journalEntryId` kept
 * `tsc` green across all three while the drawer rendered `undefined` at runtime. That is the
 * structural root of this repo's longest-running defect family, "the Studio assumed a shape the
 * engine never sends", whose members include a picker rendering "1000 undefined" in a live browser
 * with its unit test green.
 *
 * `Ok<T>` / `Result<T>` close it per verb: a DECLARED payload is a closed object type, so reading a
 * field it does not carry is TS2339 at the call site. `postEntry` is the first verb converted.
 *
 * WHY THIS IS A COMPILER TEST AND NOT AN ASSERTION ABOUT SOURCE TEXT. A guard that greps
 * `postEntry.ts` for the string `Result<PostEntryOk>` proves someone typed it, which is the failure
 * mode this repo has already collected: a compile-time pin that was inert because its file sat
 * outside `tsc` AND its casts erased the types it claimed to hold. So this compiles real consumer
 * code against the REAL emitted `dist/**\/*.d.ts` through the REAL resolved options of
 * `tsconfig.test.json`, and asserts the diagnostics. The technique is taken from
 * `root-tests-are-type-checked.test.mjs`, which proves its own mechanism the same way.
 *
 * WHAT IT DELIBERATELY ALSO ASSERTS: that the same read off an UNDECLARED verb is still silent. That
 * is not a gap being hidden, it is the size of the hole stated as a number. 104 of the 110 verb
 * signatures still return the open `Result`, and for those the runtime narrowers in
 * `test/support/narrow.mjs` are the only thing pinning a payload at all.
 *
 * THE 110 IS RE-MEASURED, NOT INHERITED. The prose in this repo has carried 103, then 108, then 107,
 * each written down as fact and each wrong, because the container signature was miscounted and
 * because nobody re-ran the census after `dist/` changed shape. Run `signatureCensus()` before
 * quoting a number from here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CONFIG = join(ROOT, 'tsconfig.test.json');

/**
 * The pilot verb, and the field the defect family is named after. The string-keyed narrower probe
 * below stays pointed at this one, because `test/support/narrow.mjs` is where the 48 string-named
 * reads live and `entryId` is the field they name.
 */
const PILOT = {
  module: './dist/core/ledger/postEntry.js',
  verb: 'postEntry',
  field: 'entryId',
  absent: 'journalEntryId',
};

/**
 * EVERY verb that has declared its payload, each with a field it carries and a field it does not.
 *
 * A LIST rather than a single pilot, because a floor that only counts is a floor that can be met by
 * a declaration nobody checks. Each entry is compiled twice below: once reading the field it does
 * carry (which must be silent) and once reading a field it does not (which must be TS2339). So
 * adding a row here is the act that puts a conversion under guard, and the count of rows is asserted
 * against the census, so a verb declared and not listed makes this suite red rather than slack.
 *
 * `resolveFxRate` is the ONE rate surface: `postEntry`, `recordPayment`, `issueInvoice` and
 * `getExchangeRate` all price money through it. All four wrote `resolution.resolved as ResolvedRate`
 * to get at the answer, because an open `Result` made the field `unknown`. Those four casts are gone
 * with this declaration, which is the point: an assertion is a promise the compiler stops checking.
 */
const CONVERTED = [
  PILOT,
  // Pick u3 (23.12.2026): one read of what the agent booked; its count is `count`, never `total`.
  { module: './dist/core/agent/agentBooked.js', verb: 'agentBooked', field: 'lookCount', absent: 'total' },
  // M01 US-M01.10 (D278.7): an instance setting write answers `changed` (false when the value already stood, no log
  // row); `updated` is the near-miss a consumer reaches for.
  { module: './dist/core/instance/settings.js', verb: 'instanceSettingsSet', field: 'changed', absent: 'updated' },
  { module: './dist/core/instance/settings.js', verb: 'instanceSettingsReset', field: 'changeId', absent: 'entryId' },
  // M01 R1 (US-M01.47 to .49): a role answers `roleId`, an entry `assignmentId`; `id` and `entryId` are the near-misses.
  { module: './dist/core/instance/roles.js', verb: 'instanceRoleDefine', field: 'roleId', absent: 'id' },
  { module: './dist/core/instance/roles.js', verb: 'instanceRoleRetire', field: 'retired', absent: 'archived' },
  { module: './dist/core/instance/roles.js', verb: 'instanceRoleAssign', field: 'assignmentId', absent: 'entryId' },
  { module: './dist/core/instance/roles.js', verb: 'instanceRoleUnassign', field: 'removed', absent: 'deleted' },
  { module: './dist/core/instance/rights.js', verb: 'instanceWhoami', field: 'fullAdmin', absent: 'isAdmin' },
  // The year close's internal door (A03, D153): the same `PostEntryOk` as the pilot, so the same
  // field the close reads back (`entryId`) and the same near-miss a consumer would reach for.
  { module: './dist/core/ledger/postEntry.js', verb: 'postEntryInternal', field: 'entryId', absent: 'journalEntryId' },
  // A38. The accrual post answers BOTH ids of the pair, and the Studio reads `reversalEntryId` for
  // the "Rückbuchung am" line; `reversalId` is the name `reverseEntry` uses one call down, which is
  // exactly the neighbour a consumer would reach for. The Storno answers the MIRROR pair's ids, so
  // `stornoEntryId` and never `entryId` (that is A, which the Storno does not mint). The release's
  // `openBalanceMinor` is the figure the provisions list renders; `openBalance` is the francs read.
  { module: './dist/core/accruals/accrual.js', verb: 'accrualPost', field: 'reversalEntryId', absent: 'reversalId' },
  // D234 W3 (US-A12.37): the year-end proposal answers `proposals`; `accruals` is the A38 list's name a consumer reaches for.
  { module: './dist/core/recurring/yearEnd.js', verb: 'recurringYearEndAccruals', field: 'proposals', absent: 'accruals' },
  // The Auftrag year-end proposal answers `proposals` like the Serie one; `accruals` is the A38 list's name a consumer reaches for.
  { module: './dist/core/sales/yearEndAccrual.js', verb: 'salesOrderYearEndAccruals', field: 'proposals', absent: 'accruals' },
  // D234 W3 (US-A12.36): the summary answers `totalMinor`; `total` is the francs read a consumer reaches for.
  { module: './dist/core/recurring/summary.js', verb: 'recurringSummary', field: 'totalMinor', absent: 'total' },
  // B00/B03 (D239): the budget standing answers `usedBp`; `usedPct` is the percent read a consumer reaches for.
  { module: './dist/core/costing/budget.js', verb: 'budgetFigures', field: 'usedBp', absent: 'usedPct' },
  // Q05 (D242): the payroll year answers `months`; `monthly` is the near-miss a consumer reaches for.
  { module: './dist/core/payroll/reports.js', verb: 'payrollYear', field: 'months', absent: 'monthly' },
  { module: './dist/core/accruals/accrual.js', verb: 'accrualReverse', field: 'stornoEntryId', absent: 'entryId' },
  // D192: the Abgrenzung H06 posts through A38's own post body answers the same pair as accrualPost.
  { module: './dist/core/accruals/accrual.js', verb: 'postDisposalAbgrenzungWithin', field: 'reversalEntryId', absent: 'reversalId' },
  { module: './dist/core/accruals/provision.js', verb: 'provisionRelease', field: 'openBalanceMinor', absent: 'openBalance' },
  // The release undo answers the MIRROR's id as `reversalEntryId` (the Studio's name for the pair's
  // other half); `reversalId` is what `reverseOwnedEntry` answers one call down.
  { module: './dist/core/accruals/provision.js', verb: 'provisionReleaseReverse', field: 'reversalEntryId', absent: 'reversalId' },
  {
    module: './dist/core/fx/rates.js',
    verb: 'resolveFxRate',
    field: 'resolved',
    absent: 'resolvedRate',
  },
  // The A02/A03 front door. `reverseEntry` answers `reversalId` and not `entryId`, which is the
  // pairing the Studio was previously free to get wrong: its two neighbours in the action list both
  // answer `entryId`, and the open `Result` had no opinion about which name arrived.
  {
    module: './dist/core/ledger/reverseEntry.js',
    verb: 'reverseEntry',
    field: 'reversalId',
    absent: 'entryId',
  },
  // The OWNED reversal (A38, critic finding 2026-09-09): the entry point `vat_settlement_reverse`
  // reaches the mirror through, answering the same `reversalId` as `reverseEntry` and never `entryId`.
  { module: './dist/core/ledger/reverseEntry.js', verb: 'reverseOwnedEntry', field: 'reversalId', absent: 'entryId' },
  // The mirror booked with its entry (27.12.2026), and the new limit of a booking rule: `ceilingMinor` stands on `grant`.
  { module: './dist/core/ledger/reverseEntry.js', verb: 'bookMirrorWithEntry', field: 'reversalId', absent: 'entryId' },
  { module: './dist/core/banking/autobook.js', verb: 'setRuleAutobookCeiling', field: 'grant', absent: 'ceilingMinor' },
  // K1 (04.10.2026): the checked posting door and the internal reversal door composites use for their
  // sub-entries (`postEntryInternal` itself is listed above). Same payloads as the public doors they
  // mirror, so a composite reads `entryId` / `reversalId` and never the other door's name.
  { module: './dist/core/ledger/innerPosting.js', verb: 'postEntryInternalChecked', field: 'entryId', absent: 'reversalId' },
  // G24 K6b: the one door's three twins hand over to the primitives above and answer exactly their payload, so an event
  // poster reads `entryId` and never the reversal door's name.
  { module: './dist/core/ledger/postingRules/door.js', verb: 'postEvent', field: 'entryId', absent: 'reversalId' },
  { module: './dist/core/ledger/postingRules/door.js', verb: 'postEventInternal', field: 'entryId', absent: 'reversalId' },
  { module: './dist/core/ledger/postingRules/door.js', verb: 'postEventInternalChecked', field: 'entryId', absent: 'reversalId' },
  { module: './dist/core/ledger/reverseEntry.js', verb: 'reverseEntryInternal', field: 'reversalId', absent: 'entryId' },
  { module: './dist/core/ledger/draft.js', verb: 'saveDraft', field: 'entryId', absent: 'draftId' },
  // G22's engine-side prompt renderer answers `text` (and the open item ids), never a `runId` the
  // way `checklist_get` does: the MCP handler reads `text`, and a rename there is exactly the
  // prompt-versus-verb drift the parity test exists to stop.
  { module: './dist/core/checklists/prompt.js', verb: 'renderChecklistPrompt', field: 'text', absent: 'prompt' },
  // G22 leg 2's period resolution answers the run's bounds as `periodStart` / `periodEnd` (the
  // names the run row, the prompt and the A07 period read all share), never `start`: the templates
  // and the seeded auto-start rule read these names, and a rename here would silently re-date a run.
  { module: './dist/core/checklists/periods.js', verb: 'resolveChecklistPeriod', field: 'periodStart', absent: 'start' },
  { module: './dist/core/ledger/reads.js', verb: 'getEntry', field: 'entry', absent: 'journalEntry' },
  { module: './dist/core/ledger/reads.js', verb: 'listJournal', field: 'entries', absent: 'rows' },
  // What the engine's own acts read back: the entry and its lines, without what only a reader wants to know.
  { module: './dist/core/ledger/reads.js', verb: 'readEntry', field: 'lines', absent: 'notes' },
  // A02 §4c: the Journal page reads folds and single entries from `items`; `folds` is the name one would guess.
  { module: './dist/core/ledger/reads.js', verb: 'journalSummary', field: 'items', absent: 'folds' },
  // D178 point 2, `journal_numbering_plan`: the Belegnummer inspection. `wouldAssign` is what an owner reads
  // before trusting an upgrade; `assignments` is the planner's internal name a consumer would reach for.
  { module: './dist/core/ledger/entryNumberPlan.js', verb: 'journalNumberingPlan', field: 'wouldAssign', absent: 'assignments' },
  // A10 US-A10.15: the Nummernkreise read answers `ranges`; `series` is the neighbour a consumer would reach for.
  { module: './dist/core/sales/documentNumbering.js', verb: 'listNumberRanges', field: 'ranges', absent: 'series' },
  // D00 US-D00.71: the item form reads `nextNumber` at the top; `next` is the near name a consumer would reach for.
  { module: './dist/core/sales/itemNumbers.js', verb: 'listItemNumberRanges', field: 'nextNumber', absent: 'next' },
  // The Einrichten hub (02.12.2026): `setup_status` answers `openCount`, what the Übersicht row and the menu count;
  // `open` is the per-area count's name one level down, the neighbour a consumer would reach for at the top.
  { module: './dist/core/onboarding/setupStatus.js', verb: 'setupStatus', field: 'openCount', absent: 'open' },
  // D152 amendment, `compose_entry`: the composer posts `lines` verbatim and gates Buchen on `verdict`, and
  // reopens a draft by `roundTrips`; `result` and `roundTrip` are the near names a consumer would reach for.
  { module: './dist/core/ledger/compose.js', verb: 'composeEntry', field: 'mode', absent: 'kind' },
  { module: './dist/core/ledger/compose.js', verb: 'expandEntry', field: 'verdict', absent: 'result' },
  { module: './dist/core/ledger/compose.js', verb: 'decomposeEntry', field: 'roundTrips', absent: 'roundTrip' },
  // D175 (A39 §14.2), `compose_entry`'s bank form: the Studio previews a Buchungsregel from `target` (the
  // accounts target the rule expands to on the line); `expandedTarget` is the near name a consumer would try.
  { module: './dist/core/banking/bankBooking.js', verb: 'composeBankLine', field: 'target', absent: 'expandedTarget' },
  // D176 (A39 §15.2), `compose_entry`'s template form and `post_entry { template }`: the composer reads the
  // Vorlage's amounts from `template` (`expanded` is the near name), and the post answers `entryId` like
  // `postEntry` (`id` is the near name a consumer would reach for).
  { module: './dist/core/banking/bankTemplates.js', verb: 'composeTemplate', field: 'template', absent: 'expanded' },
  { module: './dist/core/banking/bankTemplates.js', verb: 'postEntryFromTemplate', field: 'entryId', absent: 'id' },
  // N03 (D183): the rule card reads `stats` (each rule's record), the editor's Testen reads `identical`, and
  // the miner's run is read by its `groups`; `rules`, `same` and `proposals` are the near names.
  { module: './dist/core/banking/ruleStats.js', verb: 'ruleStats', field: 'stats', absent: 'rules' },
  { module: './dist/core/banking/ruleMiner.js', verb: 'backtestRule', field: 'identical', absent: 'same' },
  { module: './dist/core/banking/ruleMiner.js', verb: 'mineRules', field: 'groups', absent: 'proposals' },
  // A38's MWST-Saldierung model (D129 leg 2): the ONE function the preview returns and the post writes,
  // so its shape is the contract between the two faces. `lines` is what the poster books; `entries` is
  // the read a caller writes when it mistakes the model for a journal listing.
  { module: './dist/core/accruals/vatSettlement.js', verb: 'settlementModelOf', field: 'lines', absent: 'entries' },
  // A03's lock read. `canManage` is not an arbitrary absent name: it is one of the two fields
  // `Periods.tsx` actually gated its controls on, off a verb that answers `ok({ locks })` and never
  // sent either. Probing the real phantom keeps this row tied to the defect instead of to a
  // plausible-looking stand-in.
  {
    module: './dist/core/ledger/periods.js',
    verb: 'listPeriodLocks',
    field: 'locks',
    absent: 'canManage',
  },
  // A19's opening-balance preview, whose whole reason for existing is that the figure it shows an
  // operator is the figure the posting then writes. `baseAmountMinor` is that figure. The absent name
  // is `baseAmount` rather than something invented: dropping the `Minor` suffix is exactly the read a
  // caller writes when it forgets the amount is integer Rappen and starts treating it as francs, and
  // an open Result would have handed that caller `undefined` at runtime instead of a compile error.
  {
    module: './dist/core/banking/bankAccounts.js',
    verb: 'previewBankOpeningBalance',
    field: 'baseAmountMinor',
    absent: 'baseAmount',
  },
  // A21's scorer, the read both faces and the P8 gate consume. `match` is the payload; the absent
  // name is `score`, which is exactly what the Studio's own view model calls the same shape, so it
  // is the rename a surface author would reach for first and the one that must be a compile error.
  {
    module: './dist/core/banking/qrMatch.js',
    verb: 'matchIncomingByQrr',
    field: 'match',
    absent: 'score',
  },
  // A20's four declared verbs. Each absent name is the plausible rename a surface author would
  // reach for, the same discipline `matchIncomingByQrr` sets: `statementId` (never `id`, which every
  // other row-echoing verb on this surface would shadow), `bankTxnId` (never `txnId`, the shorter
  // form a Studio author copying A21's `creditId` naming would reach for), `entryId` (never
  // `journalEntryId`, the `postEntry`/`reverseEntry` pairing this file's own header warns about), and
  // `matched` (never `matchedTxns`, the plural a caller expecting a bare array elsewhere would guess).
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'importCamt',
    field: 'statementId',
    absent: 'id',
  },
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'confirmCamtMatch',
    field: 'bankTxnId',
    absent: 'txnId',
  },
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'createEntryForTxn',
    field: 'entryId',
    absent: 'journalEntryId',
  },
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'listReconciliation',
    field: 'matched',
    absent: 'matchedTxns',
  },
  // F-03 (J3.3): the statement list the Studio's /reconciliation opens a board through. `statements`
  // is the field the surface reads; `items` is the name a caller guesses from the sibling lists.
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'listBankStatements',
    field: 'statements',
    absent: 'items',
  },
  // A36's per-txn review emitter. `needsReviewTxnId` is the LOAD-BEARING field: the G01 registry
  // resolves `bank_txn.needs_review` off `result.needsReviewTxnId`, so a rename to the plausible
  // `needsReviewId` would silently null-collapse every occurrence and the event would never fire.
  {
    module: './dist/core/banking/camtReconcile.js',
    verb: 'reviewBankTxn',
    field: 'needsReviewTxnId',
    absent: 'needsReviewId',
  },
  // A39, the bank inbox (lean, spec §4.6): every verb the /bank Studio inbox builds on declares its
  // payload. Each absent name is the plausible rename a surface author would reach for: `lines` (never
  // `items`, the sibling lists' word), `state` (never `status`, A20's lane word), `linkId` (never `id`),
  // `alreadyIgnored` (never `ignored`), and for reopen `supersededLinkId` (never `linkId`, which names
  // the ACTIVE link everywhere else). The cut verbs (bank rules, the balance status and the switch,
  // unignore, the linked-file count) left with their probes.
  { module: './dist/core/banking/bankInbox.js', verb: 'listBankInbox', field: 'lines', absent: 'items' },
  { module: './dist/core/banking/bankBooking.js', verb: 'bookBankLine', field: 'state', absent: 'status' },
  { module: './dist/core/banking/bankBooking.js', verb: 'performBooking', field: 'linkId', absent: 'id' },
  { module: './dist/core/banking/bankBooking.js', verb: 'ignoreBankLine', field: 'alreadyIgnored', absent: 'ignored' },
  { module: './dist/core/banking/bankBooking.js', verb: 'reopenBankLine', field: 'supersededLinkId', absent: 'linkId' },
  // A42 section 19: «Keine Auszahlung». `changed` (never `written`): false where the line already stood so.
  { module: './dist/core/banking/bankBooking.js', verb: 'answerBankLinePayout', field: 'changed', absent: 'written' },
  // D178 (A20 §11): the statement door for every format and the CSV mapping verbs. `statements` (never
  // `outcomes`, import_camt_files' Studio word), `headers` (never `columns`, which is the mapping's own
  // key), and `mapping` (never `csvMapping`, the table's name).
  { module: './dist/core/banking/statementImport.js', verb: 'importBankStatement', field: 'statements', absent: 'outcomes' },
  { module: './dist/core/banking/statementImport.js', verb: 'bankCsvPreview', field: 'headers', absent: 'columns' },
  { module: './dist/core/banking/csvMapping.js', verb: 'getBankCsvMapping', field: 'mapping', absent: 'csvMapping' },
  { module: './dist/core/banking/csvMapping.js', verb: 'setBankCsvMapping', field: 'mapping', absent: 'csvMapping' },
  // A20 §13.4 (D205): a till-import-profile/v1 file read. `profile` (never `envelope`, the tabular layer's word).
  { module: './dist/core/banking/csvMapping.js', verb: 'readBankStatementProfile', field: 'profile', absent: 'envelope' },
  // D178 point 19: the person's answer to a possible duplicate. `decision` (never `outcome`, the import's word).
  { module: './dist/core/banking/duplicateDecision.js', verb: 'resolvePossibleDuplicate', field: 'decision', absent: 'outcome' },
  // G03. `workspaceKind` is what the shell demo banner keys on, and `kind` is exactly the read a
  // caller writes after seeing the workspace row's own column name: the open Result would have
  // handed that caller `undefined` and a banner that never renders.
  {
    module: './dist/core/onboarding/progress.js',
    verb: 'getOnboardingProgress',
    field: 'workspaceKind',
    absent: 'kind',
  },
  // The advance echoes the row it wrote. `completed` is the INPUT flag's name; the payload carries
  // the stamped `completedAt`, and confusing the two is the plausible wrong read.
  {
    module: './dist/core/onboarding/progress.js',
    verb: 'advanceOnboardingStep',
    field: 'completedAt',
    absent: 'completed',
  },
  // The demo mint answers `workspaceId` like its create_workspace parent; `demoWorkspaceId` is the
  // near-miss a caller invents from the verb's own name.
  {
    module: './dist/core/onboarding/demo.js',
    verb: 'createDemoWorkspace',
    field: 'workspaceId',
    absent: 'demoWorkspaceId',
  },
  // The discard answers `discardedWorkspaceId` (the discard_testmandant pairing); `workspaceId` is
  // the INPUT field's name and is deliberately not echoed, so reading it back is the wrong read.
  {
    module: './dist/core/onboarding/demo.js',
    verb: 'discardDemoWorkspace',
    field: 'discardedWorkspaceId',
    absent: 'workspaceId',
  },
  // G06's eight verbs, declared at birth. Each absent name is the plausible rename a surface
  // author would reach for: the deliver echoes `notificationId` (never `inboxItemId`, the table's
  // own name), the list answers `items` + `unreadCount` (never `notifications`, the verb's own
  // noun), the mutations echo `notificationId` (never `id`), `markAllRead` answers `markedCount`
  // (never `count`), the preference verbs answer `preference`/`preferences` (never `pref`/`prefs`,
  // the table's abbreviated name), and the digest answers `digestRunId` (never `runId`, the G01
  // automation-run naming one door over).
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'deliverNotification',
    field: 'notificationId',
    absent: 'inboxItemId',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'listInbox',
    field: 'unreadCount',
    absent: 'notifications',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'markRead',
    field: 'notificationId',
    absent: 'id',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'markAllRead',
    field: 'markedCount',
    absent: 'count',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'archiveNotification',
    field: 'notificationId',
    absent: 'id',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'setPreference',
    field: 'preference',
    absent: 'pref',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'listPreferences',
    field: 'preferences',
    absent: 'prefs',
  },
  {
    module: './dist/core/notifications/notifications.js',
    verb: 'runDigest',
    field: 'digestRunId',
    absent: 'runId',
  },
  // M03's move pointer pair. Both answer `ok({ move })` (a `MoveState | null`); `moveState` is the
  // read a caller writes after seeing the type name, and an open Result would have handed it
  // `undefined` instead of a compile error.
  { module: './dist/core/move/state.js', verb: 'getMoveState', field: 'move', absent: 'moveState' },
  {
    module: './dist/core/move/state.js',
    verb: 'advanceMoveStep',
    field: 'move',
    absent: 'moveState',
  },
  // D144. `decide` answers the pinned `modelSha256` (never `sha256`, the manifest row's own field
  // name one type over); `suggestBankLines` answers `belowFloor` beside `suggested`, and `rejected` is
  // the word a reader of "below the floor" reaches for.
  { module: './dist/core/voice/decide.js', verb: 'decide', field: 'modelSha256', absent: 'sha256' },
  { module: './dist/core/banking/bankModelSuggest.js', verb: 'suggestBankLines', field: 'belowFloor', absent: 'rejected' },
  // D167 (A39 §13.1): the standard verbs. The Studio reads `standard` (not the row's own name) after a
  // set, and `standardId` after a clear on both of its answers (`cleared` and `alreadyCleared`).
  { module: './dist/core/banking/bankStandards.js', verb: 'setBankStandard', field: 'standard', absent: 'bankStandard' },
  { module: './dist/core/banking/bankStandards.js', verb: 'clearBankStandard', field: 'standardId', absent: 'id' },
  { module: './dist/core/banking/bankStandards.js', verb: 'listBankStandards', field: 'standards', absent: 'items' },
  // D172 (the workspace settings registry): the Studio's Einstellungen section reads `settings` from the
  // list, `setting` from a get, and `previousValue` / `changed` after a set or a reset.
  { module: './dist/core/settings/settings.js', verb: 'settingsList', field: 'settings', absent: 'items' },
  { module: './dist/core/settings/settings.js', verb: 'settingsGet', field: 'setting', absent: 'value' },
  { module: './dist/core/settings/settings.js', verb: 'settingsSet', field: 'previousValue', absent: 'oldValue' },
  { module: './dist/core/settings/settings.js', verb: 'settingsReset', field: 'changed', absent: 'reset' },
  // D202: the Einstellungen read the history's `changes`; `history` is the near-miss a consumer would reach for.
  { module: './dist/core/settings/settings.js', verb: 'settingsHistory', field: 'changes', absent: 'history' },
  // D178 point 7 (the per-person preferences): the Studio's prefs store reads `prefs` from the list,
  // `pref` from a get, `previousValue` after a set and `reset` (the keys it cleared) after a reset.
  { module: './dist/core/customization/prefs.js', verb: 'prefsList', field: 'prefs', absent: 'items' },
  { module: './dist/core/customization/prefs.js', verb: 'prefsGet', field: 'pref', absent: 'preference' },
  { module: './dist/core/customization/prefs.js', verb: 'prefsSet', field: 'previousValue', absent: 'oldValue' },
  // D303 point 5: the board's own write path answers what `prefsSet` answers.
  { module: './dist/core/customization/prefs.js', verb: 'prefsSetThrough', field: 'previousValue', absent: 'oldValue' },
  // D00 US-D00.9 (Artikel U1): the per-item figures answer `items`, never `figures` (the page block's word).
  { module: './dist/core/sales/itemStats.js', verb: 'itemSalesSummary', field: 'lineCostTracked', absent: 'figures' },
  // D00 S4a: the set writer answers `check` (the Art. 19 test's answer) and `isSet`; `basis` sits inside check.
  { module: './dist/core/sales/itemComponents.js', verb: 'setItemComponents', field: 'check', absent: 'basis' },
  // D00 US-D00.54: the take answers `applied` and `restamped`, each line named by `lineId`; `changes` is the read's word.
  { module: './dist/core/sales/draftHint.js', verb: 'applyDocumentItemChanges', field: 'applied', absent: 'changes' },
  // D00 S5a: the bulk act answers `digest` (the commit's check) and `actId` (the way back), never `selectionDigest`.
  { module: './dist/core/sales/itemBulk.js', verb: 'itemsBulkUpdate', field: 'digest', absent: 'selectionDigest' },
  // D00 US-D00.25: the item history answers `entries` (a settings history answers `changes`); the way back answers the
  // value that stands now as `value`, never `newValue`.
  { module: './dist/core/sales/itemHistory.js', verb: 'itemHistory', field: 'withheld', absent: 'changes' },
  { module: './dist/core/sales/itemHistoryRestore.js', verb: 'itemHistoryRestore', field: 'previousValue', absent: 'newValue' },
  // D00 S4a: the Art. 19 line check answers only the basis.
  { module: './dist/core/sales/itemComponents.js', verb: 'checkSetLine', field: 'basis', absent: 'check' },
  // D00 S6: the import preview answers previewId and the counts; the upsert and the import commit answer the row results.
  { module: './dist/core/sales/itemImport.js', verb: 'itemsImportPreview', field: 'previewId', absent: 'actId' },
  { module: './dist/core/sales/itemImport.js', verb: 'itemsImportCommit', field: 'results', absent: 'previewId' },
  { module: './dist/core/sales/itemUpsert.js', verb: 'itemsUpsert', field: 'actId', absent: 'digest' },
  { module: './dist/core/sales/itemUpsert.js', verb: 'runItemWriteAct', field: 'refused', absent: 'previewId' },
  // G23 (D230): form layouts and the configuration package.
  { module: './dist/core/customization/forms/layouts.js', verb: 'formsList', field: 'forms', absent: 'kinds' },
  { module: './dist/core/customization/forms/layouts.js', verb: 'formsGet', field: 'form', absent: 'layout' },
  { module: './dist/core/customization/forms/layouts.js', verb: 'formsSet', field: 'previous', absent: 'previousLayout' },
  { module: './dist/core/customization/forms/layouts.js', verb: 'formsReset', field: 'customized', absent: 'overridden' },
  // G24 K1: the configuration ledger, the way back and the resolver. `changes` is the settings_history word too
  // (`history` the near miss); the revert answers `notRestored` (never `failed`); the resolver answers `source`.
  { module: './dist/core/customization/package/ledger.js', verb: 'configHistory', field: 'changes', absent: 'history' },
  { module: './dist/core/customization/package/revert.js', verb: 'configRevert', field: 'notRestored', absent: 'failed' },
  { module: './dist/core/customization/process/resolve.js', verb: 'configResolve', field: 'source', absent: 'layer' },
  { module: './dist/core/customization/forms/layouts.js', verb: 'formsHistory', field: 'changes', absent: 'history' },
  { module: './dist/core/customization/package/package.js', verb: 'configExport', field: 'packageSha256', absent: 'sha256' },
  { module: './dist/core/customization/package/package.js', verb: 'configDiff', field: 'previewSha256', absent: 'digest' },
  { module: './dist/core/customization/package/package.js', verb: 'configApply', field: 'applied', absent: 'appliedCount' },
  { module: './dist/core/customization/package/standards.js', verb: 'configStandards', field: 'standards', absent: 'packages' },
  { module: './dist/core/customization/package/manifest.js', verb: 'configManifest', field: 'manifest', absent: 'seams' },
  { module: './dist/core/customization/package/manifest.js', verb: 'configUpgradeCheck', field: 'findings', absent: 'issues' },
  { module: './dist/core/customization/prefs.js', verb: 'prefsReset', field: 'reset', absent: 'keys' },
  // N00 (the workspace brief and the Hausbuch): the Studio reads `omitted` beside the brief's sections,
  // `notes` from the list and `changeId`/`changed` after a set or an archive.
  { module: './dist/core/hausbuch/brief.js', verb: 'workspaceBrief', field: 'omitted', absent: 'denied' },
  { module: './dist/core/hausbuch/notes.js', verb: 'listNotes', field: 'notes', absent: 'items' },
  { module: './dist/core/hausbuch/notes.js', verb: 'setNote', field: 'changeId', absent: 'historyId' },
  { module: './dist/core/hausbuch/notes.js', verb: 'archiveNote', field: 'changed', absent: 'archived' },
  // N04 (D183): the autopilot. A grant answers `alreadyGranted` (a person's second click is not a new grant),
  // never `granted`; a revoke the ids it revoked, never one `grantId`; the candidates `rules`, never the
  // `standards` of list_bank_standards; a digest day `notBooked`, never `skipped` (a schedule run's word);
  // a schedule set names what it replaced; the list `schedules`, never `items`.
  { module: './dist/core/banking/autobook.js', verb: 'grantRuleAutobook', field: 'alreadyGranted', absent: 'granted' },
  { module: './dist/core/banking/autobook.js', verb: 'revokeRuleAutobook', field: 'revokedGrantIds', absent: 'grantId' },
  { module: './dist/core/banking/autobook.js', verb: 'autobookCandidates', field: 'rules', absent: 'standards' },
  { module: './dist/core/banking/autobook.js', verb: 'autobookDigest', field: 'notBooked', absent: 'skipped' },
  { module: './dist/core/ledger/vorlageSchedule.js', verb: 'setVorlageSchedule', field: 'replacedScheduleId', absent: 'previousId' },
  { module: './dist/core/ledger/vorlageSchedule.js', verb: 'listVorlageSchedules', field: 'schedules', absent: 'items' },
  // D185, the settlement socket: the import answers `alreadyImported` (never `duplicates`, the statement
  // import's word for a line in the books), the template save `changed` (never `updated`), its read
  // `templates` (never `items`).
  { module: './dist/core/settlement/importSettlement.js', verb: 'importSettlement', field: 'alreadyImported', absent: 'duplicates' },
  { module: './dist/core/settlement/template.js', verb: 'setSettlementTemplate', field: 'changed', absent: 'updated' },
  { module: './dist/core/settlement/template.js', verb: 'getSettlementTemplate', field: 'templates', absent: 'items' },
  // A41.3 re-cut v2: the person's receipt verbs answer `assignmentId` / `releasedAssignmentId` / `confirmed`.
  { module: './dist/core/banking/belegAssignment.js', verb: 'assignBeleg', field: 'assignmentId', absent: 'assigned' },
  { module: './dist/core/banking/belegAssignment.js', verb: 'releaseBeleg', field: 'releasedAssignmentId', absent: 'released' },
  { module: './dist/core/banking/belegAssignment.js', verb: 'confirmCaptureFigures', field: 'confirmed', absent: 'captures' },
  // A41.3 follow-ups: assign_beleg_file answers `amountFrom` (where the assigned amount came from).
  { module: './dist/core/banking/belegAssignment.js', verb: 'assignBelegFile', field: 'amountFrom', absent: 'assigned' },
  // D198, the settlement feed: the source save says `tokenDroppedUrlMoved` (never a `token`), the pull
  // `eventsNew` (the import's own counts sit under `import`), the payout link `matches` (never `payouts`).
  { module: './dist/core/settlement/source.js', verb: 'setSettlementSource', field: 'tokenDroppedUrlMoved', absent: 'token' },
  { module: './dist/core/settlement/source.js', verb: 'pullSettlement', field: 'eventsNew', absent: 'booked' },
  { module: './dist/core/settlement/payoutLink.js', verb: 'settlementPayoutForBankLine', field: 'matches', absent: 'payouts' },
  // D198 stateless check S5: a test answer lists the `events` it clears or returns to their flags, never a
  // `booked` flag (no answer marks an event booked).
  { module: './dist/core/settlement/resolution.js', verb: 'resolveSettlementEvent', field: 'events', absent: 'booked' },
  // A42: the Umsatz review answers its `rows` (never an `events` list of the import), the answer verb its `state`
  // (never a `resolution`).
  { module: './dist/core/settlement/review.js', verb: 'settlementReview', field: 'rows', absent: 'events' },
  { module: './dist/core/settlement/inclusion.js', verb: 'setSettlementEventIgnored', field: 'state', absent: 'resolution' },
  // A43 §2a: each act on a reading answers what it moved, never the import's `events` list.
  { module: './dist/core/settlement/readingAnswer.js', verb: 'stateSettlementReading', field: 'takenIn', absent: 'imported' },
  { module: './dist/core/settlement/readingAnswer.js', verb: 'answerSettlementRows', field: 'rows', absent: 'events' },
  { module: './dist/core/settlement/readingAnswer.js', verb: 'settlementReadings', field: 'sources', absent: 'events' },
  // A43 §2b and §2c: an answer counts what it booked (`booked`), it never answers the events themselves.
  { module: './dist/core/settlement/saleAnswer.js', verb: 'answerSettlementSale', field: 'payments', absent: 'events' },
  { module: './dist/core/settlement/saleAnswer.js', verb: 'stateSettlementNumbers', field: 'waiting', absent: 'events' },
  { module: './dist/core/settlement/saleAnswer.js', verb: 'settlementSaleQuestions', field: 'sources', absent: 'events' },
  { module: './dist/core/settlement/pairAnswer.js', verb: 'stateSettlementPair', field: 'bookedOtherwise', absent: 'events' },
  { module: './dist/core/settlement/saleBooking.js', verb: 'bookSettlementSales', field: 'sales', absent: 'events' },
  // A42 §18: the list as it would read is `then`; `proposal` is the near name.
  { module: './dist/core/settlement/clearingQuestion.js', verb: 'settlementClearingQuestion', field: 'then', absent: 'proposal' },
  { module: './dist/core/settlement/clearingQuestion.js', verb: 'settlementClearingOffers', field: 'where', absent: 'left' },
  { module: './dist/core/settlement/pairAnswer.js', verb: 'settlementPairQuestions', field: 'pairs', absent: 'sources' },
  // A43 §2, the table door: the read answers the generated `settlement` (never an `events` list of its own), the
  // mapping verbs their `mappingId` / `mappings` (never a `templateId` / `templates`).
  { module: './dist/core/settlement/tableMapping.js', verb: 'settlementFromTable', field: 'settlement', absent: 'events' },
  { module: './dist/core/settlement/tableMapping.js', verb: 'setSettlementTableMapping', field: 'mappingId', absent: 'templateId' },
  { module: './dist/core/settlement/tableMapping.js', verb: 'getSettlementTableMapping', field: 'mappings', absent: 'templates' },
  // D203: the figures from the books answer their `totals` (never `rows` of a review), the periods their `periods`
  // (never `rows`).
  { module: './dist/core/settlement/turnover.js', verb: 'turnoverSummary', field: 'totals', absent: 'rows' },
  { module: './dist/core/settlement/turnover.js', verb: 'turnoverEntries', field: 'rows', absent: 'totals' },
  { module: './dist/core/settlement/turnoverChart.js', verb: 'chartEntries', field: 'rows', absent: 'totals' },
  { module: './dist/core/settlement/turnover.js', verb: 'settlementPeriods', field: 'periods', absent: 'rows' },
  // D216 W3: the payout plan answers `planSha256` (never `digest`), and its booking answers `entryIds` (plural: one
  // entry per MWST period, never one `entryId`).
  { module: './dist/core/settlement/payoutBreakdown.js', verb: 'planPayout', field: 'planSha256', absent: 'digest' },
  { module: './dist/core/settlement/payoutBreakdown.js', verb: 'planOpenEvents', field: 'planSha256', absent: 'digest' },
  { module: './dist/core/settlement/payoutBreakdown.js', verb: 'bookSettlementPayout', field: 'entryIds', absent: 'entryId' },
  { module: './dist/core/settlement/payoutRule.js', verb: 'setPayoutRule', field: 'supersededId', absent: 'replacedId' },
  // D243 R04: the counter sale, its refund and its void answer the sale and its receipt; `saleId` is the input's
  // name, the neighbour a consumer would reach for.
  { module: './dist/core/cash/pos/sale.js', verb: 'posSalePost', field: 'sale', absent: 'saleId' },
  { module: './dist/core/cash/pos/sale.js', verb: 'posRefundPost', field: 'receipt', absent: 'receiptId' },
  { module: './dist/core/cash/pos/sale.js', verb: 'posSaleVoid', field: 'recipientOffer', absent: 'voidId' },
  // H04 (money finding b, 26.11.2026): the run read answers whether a draft is stale (`stale`); `isStale` is the
  // near name a consumer would reach for.
  { module: './dist/core/assets/depreciationRun.js', verb: 'assetDepreciationRunGet', field: 'stale', absent: 'isStale' },
  // assets-3: the hash the create repeats is `selectionHash`; `expectedSelectionHash` is the name it is sent back under.
  { module: './dist/core/assets/depreciationRun.js', verb: 'assetDepreciationRunPreview', field: 'selectionHash', absent: 'expectedSelectionHash' },
  { module: './dist/core/assets/depreciationRunInput.js', verb: 'assetDepreciationRunInputSave', field: 'input', absent: 'runInput' },
  // D248: the year's differences carry the damage check `overlaps`; `doubleBookings` is the near name.
  { module: './dist/core/cash/count/reports.js', verb: 'cashDifferences', field: 'overlaps', absent: 'doubleBookings' },
  // D248 round 3: the count's reversal answers its row as `reversal`; `reversalId` is what `reverseEntry` answers one
  // call down, the near name a consumer would reach for.
  { module: './dist/core/cash/count/count.js', verb: 'reverseCashCount', field: 'reversal', absent: 'reversalId' },
  // D285 KR1 (US-A01.K28): the dry run answers `linkCount` (the run's `inserted` is the near name), the run answers
  // `inserted` (the dry run's `linkCount` is the near name a consumer would reach for).
  { module: './dist/core/ledger/projectLine.js', verb: 'previewProjectLinks', field: 'linkCount', absent: 'inserted' },
  { module: './dist/core/ledger/projectLine.js', verb: 'runProjectLinks', field: 'inserted', absent: 'linkCount' },
  // D285 KR2 (US-A01.K31, K32): the rule set answers `rule` (list_accounts' `costCenterRule` is the near name), the list
  // answers `count` (KR1's `linkCount` is the near name a consumer would reach for).
  { module: './dist/core/accounts/axisRules.js', verb: 'accountAxisRuleSet', field: 'rule', absent: 'costCenterRule' },
  { module: './dist/core/accounts/axisRules.js', verb: 'axisMissingList', field: 'count', absent: 'linkCount' },
  // US-A11.16: the stored mailbox answers its `state`; a dispatch says `status`, the near name.
  { module: './dist/core/mail/outgoing/connection.js', verb: 'readMailConnection', field: 'state', absent: 'status' },
];

/**
 * A verb that has NOT declared one, used to state the limit of this guard honestly.
 *
 * `deleteDraft` rather than `saveDraft` since 2026-07-26. It is not merely the next open verb to
 * hand: it is the one that CANNOT be converted the way the others were. It answers `ok()` with no
 * fields, and an empty payload is not narrower than the open default as far as `PinnedAction` in
 * `src/api/registry.ts` can tell (`OkFields extends {}` is true), so declaring it would raise this
 * census while leaving the wire map unchanged.
 */
const UNDECLARED = { module: './dist/core/ledger/draft.js', verb: 'deleteDraft' };

/** The floor for declared payloads. Raise it, deliberately, with each verb converted. */
// 49 until A39 went lean (2026-09-26): seven declared verbs were CUT from the registry with the spec
// (§4.6), not converted back to an open Result, so the floor follows the verbs that still exist.
// 44 since D144 (2026-09-30): `decide` and `suggestBankLines` declare their payloads.
// 48 since D153 (cl-periods): the year close's internal door `postEntryInternal`.
// 50 since K1 (2026-10-04): `postEntryInternalChecked` and `reverseEntryInternal` declare their payloads.
// 53 since D167 (2026-10-14): `setBankStandard`, `clearBankStandard` and `listBankStandards`.
// 57 since D172 (2026-10-15): the four workspace settings verbs.
// 60 since D176 (2026-10-15): `composeTemplate` and `postEntryFromTemplate`.
// 65 since D178 (2026-10-21): the four per-person preference verbs (point 7) and `journalNumberingPlan` (point 2).
// 69 since D178 point 4 (2026-10-21): `importBankStatement`, `bankCsvPreview`, `getBankCsvMapping`, `setBankCsvMapping`.
// 70 since D178 point 19 (2026-10-21): `resolvePossibleDuplicate`.
// 74 since N00 (2026-11-02): `workspaceBrief`, `listNotes`, `setNote`, `archiveNote`.
// 77 since N03 (2026-11-02): `ruleStats`, `backtestRule`, `mineRules`.
// 83 since N04 (2026-11-03): `grantRuleAutobook`, `revokeRuleAutobook`, `autobookCandidates`, `autobookDigest`,
// `setVorlageSchedule`, `listVorlageSchedules`.
// 86 since D185 (2026-11-07): `importSettlement`, `setSettlementTemplate`, `getSettlementTemplate`.
// 89 since A41.3 (2026-11-07): `assignBeleg`, `releaseBeleg`, `confirmCaptureFigures`.
// 90 since the A41.3 follow-ups (2026-11-09): `assignBelegFile`.
// 94 since D198 (2026-11-12): `setSettlementSource`, `pullSettlement`, `settlementPayoutForBankLine`.
// 97 since A42 (2026-11-13): `settlementReview`, `setSettlementEventIgnored`.
// 98 since A20 §13.4 (D205, 2026-11-15): `readBankStatementProfile`.
// 101 since A43 (2026-11-15): `settlementFromTable`, `setSettlementTableMapping`, `getSettlementTableMapping`.
// 102 since D202 (2026-11-16): `settingsHistory`.
// 104 since D203 (2026-11-16): `turnoverSummary`, `settlementPeriods`.
// 107 since D216 W3 (2026-11-20): `planPayout`, `planOpenEvents`, `bookSettlementPayout`.
// 108 since D221 (2026-11-22): `setPayoutRule`.
// 119 since G23 (D230, 2026-11-22): `formsList`, `formsGet`, `formsSet`, `formsReset`, `formsHistory`, `configExport`,
// `configDiff`, `configApply`, `configStandards`, `configManifest`, `configUpgradeCheck`.
// 127 since D00 (S4a, S5a, S6, 23.11.2026): `setItemComponents`, `checkSetLine`, `itemsBulkUpdate`, `itemsUpsert`,
// `runItemWriteAct`, `itemsImportPreview`, `itemsImportCommit` (and `itemSalesSummary`, U1).
// 129 since D234 W3 (24.11.2026): `recurringYearEndAccruals`, `recurringSummary`.
// 131 since D235 and Q05 (D242, 24.11.2026): `salesOrderYearEndAccruals`, `payrollYear`.
// 134 since D243 R04 (25.11.2026): `posSalePost`, `posRefundPost`, `posSaleVoid`.
// 135 since the integration of 25.11.2026: `budgetFigures` (B00/B03).
// 136 since money finding b (26.11.2026): `assetDepreciationRunGet` (its draft `stale` read).
// 137 since D248 (26.11.2026): `cashDifferences` (the damage check `overlaps`).
// 138 since D248 round 3 (26.11.2026): `reverseCashCount`.
// 139 since A10 US-A10.15 (02.12.2026): `listNumberRanges`.
// 140 since the Einrichten hub (02.12.2026): `setupStatus`.
// 142 since D285 KR1 (20.12.2026): `previewProjectLinks`, `runProjectLinks`.
// 144 since D285 KR2 (20.12.2026): `accountAxisRuleSet`, `axisMissingList`.
// 147 since G24 K1 (20.12.2026): `configHistory`, `configRevert`, `configResolve`.
// 149 since M01 US-M01.10 (D278.7, 20.12.2026): `instanceSettingsSet`, `instanceSettingsReset`.
// 152 since G24 K6b (21.12.2026): `postEvent`, `postEventInternal`, `postEventInternalChecked` (the one door).
// 153 since turnover-2 (22.12.2026): `turnoverEntries`.
// 154 since D303 Insights (22.12.2026): `prefsSetThrough`.
// 155 since turnover-2 (22.12.2026): `chartEntries`.
// 157 since assets-3 (22.12.2026): `assetDepreciationRunPreview`, `assetDepreciationRunInputSave`.
// 162 since M01 R1 (22.12.2026): the four instance role writes and `instanceWhoami`.
// 164 since the new Journal (22.12.2026): `journalSummary`, `readEntry`.
// 165 with D00 US-D00.54 (22.12.2026): `applyDocumentItemChanges` (a take names its lines by `lineId`).
// 168 since D00 US-D00.25 (`itemHistory`, `itemHistoryRestore`) and US-D00.71 (`listItemNumberRanges`), 23.12.2026.
// 172 since A43 §2a (23.12.2026): the three acts on a reading and `settlementReadings`.
// 178 since A43 §2b to §2d (23.12.2026): the acts and reads on a sale with an invoice number and on two sources.
// 177 since 24.12.2026: `take_back_settlement_reading` was taken out with its verb.
// 178 with train 15 (24.12.2026): one verb of the train, at the integration.
// 182 since 27.12.2026: `bookMirrorWithEntry`, `setRuleAutobookCeiling`; 183 with `settlementClearingOffers`; 184 with the stored mailbox.
const DECLARED_FLOOR = 184;

/**
 * The resolved compiler options of `tsconfig.test.json`, read through TypeScript's own JSONC parser
 * because that file carries comments.
 */
function testOptions() {
  const read = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(read.error, undefined, 'tsconfig.test.json does not parse: nothing below can be trusted');
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  assert.deepEqual(
    parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')),
    [],
    'tsconfig.test.json resolved with errors',
  );
  return parsed.options;
}

/**
 * Diagnostics for synthetic sources compiled through the real options.
 *
 * A local copy of the helper in `root-tests-are-type-checked.test.mjs` rather than an import: that
 * file is a guard, not a library, and giving it an export surface for this one would couple two
 * independent gates. The duplication is 20 lines and both copies are exercised every run.
 *
 * The sources never touch disk, but they are named UNDER the repo root so `rootDir` accepts them,
 * and everything they import (`dist/`, lib files, `@types/node`) is read normally. That is the whole
 * point: the verdict comes from the emitted declarations, not from a stand-in.
 *
 * @param {Record<string, string>} sources repo-relative name to contents
 * @returns {{ code: number, text: string, file: string }[]}
 */
function diagnosticsFor(sources) {
  const options = testOptions();
  /** @type {Map<string, string>} */
  const synthetic = new Map(Object.entries(sources).map(([name, text]) => [join(ROOT, name), text]));
  const host = ts.createCompilerHost(options, true);
  const readReal = host.readFile.bind(host);
  const getReal = host.getSourceFile.bind(host);
  const existsReal = host.fileExists.bind(host);

  host.readFile = (name) => synthetic.get(name) ?? readReal(name);
  host.fileExists = (name) => synthetic.has(name) || existsReal(name);
  host.writeFile = () => {};
  host.getSourceFile = (name, languageVersion, onError, shouldCreate) => {
    const text = synthetic.get(name);
    return text === undefined
      ? getReal(name, languageVersion, onError, shouldCreate)
      : ts.createSourceFile(name, text, languageVersion, true);
  };

  const program = ts.createProgram([...synthetic.keys()], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file !== undefined && synthetic.has(d.file.fileName))
    .map((d) => ({
      code: d.code,
      text: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      file: d.file === undefined ? '' : relative(ROOT, d.file.fileName),
    }));
}

/**
 * A consumer that reads `field` off whatever `verb` returns, with no engine call at all: the return
 * type is reached through `ReturnType`, so the probe tests the DECLARATION and needs no workspace,
 * no store and no fixture. A parameter rather than an uninitialised `let`, so definite assignment
 * does not add a diagnostic of its own and muddy the verdict.
 *
 * @param {{ module: string, verb: string }} target
 * @param {string} field
 */
function consumerReading(target, field) {
  return (
    '// @ts-check\n' +
    `import { ${target.verb} } from '${target.module}';\n` +
    '\n' +
    `/** @param {ReturnType<typeof ${target.verb}>} result */\n` +
    'export function read(result) {\n' +
    `  return result.${field};\n` +
    '}\n'
  );
}

/**
 * A consumer that reads a field through the shared narrower instead of by property access:
 * `id(result, 'entryId', 'postEntry')`.
 *
 * This is the OTHER half, and it is the half a property-access probe would miss entirely. 48 reads
 * across the root suites name their field as a STRING, where TS2339 has nothing to fire on. `id` is
 * keyed to `keyof T`, so a declared payload makes a wrong name a TS2345 argument error there too.
 *
 * @param {string} field
 */
function narrowerReading(field) {
  return (
    '// @ts-check\n' +
    `import { ${PILOT.verb} } from '${PILOT.module}';\n` +
    "import { id } from './test/support/narrow.mjs';\n" +
    '\n' +
    `/** @param {ReturnType<typeof ${PILOT.verb}>} result */\n` +
    'export function read(result) {\n' +
    `  return id(result, '${field}', '${PILOT.verb}');\n` +
    '}\n'
  );
}

/**
 * The one `): Result<...>;` in `dist/` that is NOT a verb making a promise: `ActionDef.run` in
 * `src/api/registry.ts`, whose payload is the interface's own type PARAMETER.
 *
 * It has to be named and subtracted, or the ratchet stops meaning what it says. When `ActionDef`
 * became generic on 2026-07-26 this signature flipped from `): Result;` to `): Result<T>;`, and the
 * census read 2 declared where exactly one VERB had been converted. `DECLARED_FLOOR` is 1, so from
 * that moment `postEntry` could have lost its payload entirely and this suite would still have gone
 * green: a container's parameter would have been standing in for the conversion it is meant to
 * count. Nothing about the dispatcher's change was wrong; the census was measuring the wrong thing,
 * and had been all along (the same line was previously counted among the OPEN signatures, which is
 * why the total has always been one higher than the number of verbs).
 */
const CONTAINER_SIGNATURE = '): Result<T>;';

/**
 * Every `): Result...;` the emitted declarations carry, split by whether a payload is named.
 *
 * Walks `dist/` from disk rather than asking git for it: `dist/` is gitignored, so every `git
 * ls-files` spelling of this returns an empty list and a census of nothing, passing.
 */
function signatureCensus() {
  const declarations = readdirSync(join(ROOT, 'dist'), { recursive: true, encoding: 'utf8' }).filter((f) =>
    f.endsWith('.d.ts'),
  );

  let open = 0;
  let declared = 0;
  let containers = 0;
  /** @type {string[]} */
  const containerFiles = [];
  for (const file of declarations) {
    const text = readFileSync(join(ROOT, 'dist', file), 'utf8');
    // Only a RETURN position counts. `=> Result` inside a parameter type (the registry's `call`
    // helpers) is not a verb's own promise about what it sends back.
    for (const match of text.matchAll(/\): Result(<[^;]*>)?;/g)) {
      if (match[0] === CONTAINER_SIGNATURE) {
        containers += 1;
        containerFiles.push(file.split('\\').join('/'));
      }
      else if (match[1] === undefined) open += 1;
      else declared += 1;
    }
  }
  return { open, declared, containers, containerFiles: containerFiles.sort(), total: open + declared };
}

// -------------------------------------------------------------------------------------------
// The corpus is real
// -------------------------------------------------------------------------------------------

test('the corpus is real: dist carries emitted declarations and the pilot is among them', () => {
  const pilot = join(ROOT, 'dist/core/ledger/postEntry.d.ts');
  assert.ok(
    existsSync(pilot),
    `${relative(ROOT, pilot)} does not exist. \`npm test\` builds dist first (pretest); if this ` +
      'fails, the build did not run and every verdict below would be about nothing.',
  );

  const census = signatureCensus();
  assert.ok(
    census.total >= 100,
    `only ${census.total} \`): Result\` signatures found across dist: the census regex is not ` +
      'matching the emitted declarations, so the ratchet below is scenery',
  );

  // The subtraction is asserted, not trusted. If a second generic container appears the count below
  // is quietly wrong again, and if the dispatcher's `run` stops matching, `declared` silently gains
  // one and the ratchet goes slack by exactly the amount it is meant to measure.
  // The containers are NAMED, not counted: `ActionDef.run` (the dispatcher) and N01's
  // `claimIdempotencyArgs` (D183, the registry-level idempotency claim that wraps every verb's run and
  // hands its result back unchanged), and M01 R1's `instanceWrite`, the one transaction every instance write runs in
  // (the verbs it wraps declare their own payloads above), and A03 §3b's `withReadyReturnAct` (US-A07.15), which runs a verb and
  // puts the notice about a ready VAT return beside its answer. A further generic container must be added here by name, so it can
  // never stand in silently for a verb's conversion.
  assert.deepEqual(
    census.containerFiles,
    ['api/registry.d.ts', 'core/instance/write.d.ts', 'core/ledger/readyReturn.d.ts', 'core/store/idempotencyArgs.d.ts'],
    `generic \`${CONTAINER_SIGNATURE}\` signatures in dist sit in ${census.containerFiles.join(', ')}, expected ` +
      'exactly `ActionDef.run`, `instanceWrite`, `withReadyReturnAct` and `claimIdempotencyArgs`. A container parameterised over its payload is not ' +
      'a verb declaring one, and counting it as such is how this ratchet would pass with the pilot reverted.',
  );
});

// -------------------------------------------------------------------------------------------
// The mechanism proves itself, every run
// -------------------------------------------------------------------------------------------

/**
 * The two codes TypeScript uses for "this property does not exist on that type".
 *
 * TS2339 is the plain refusal. TS2551 is the SAME refusal with a spelling suggestion attached, and
 * the checker picks it whenever the absent name is close enough to a real one. Measured here on
 * 2026-07-26: `journalEntryId` against `PostEntryOk` reports 2339, while `resolvedRate` against
 * `ResolveFxRateOk` reports 2551, "Did you mean 'resolved'?". A probe that accepts only 2339 fails
 * on the more realistic rename, which is the wrong way round, and it fails by accusing the code
 * rather than itself. Both codes are the guard firing.
 */
const PROPERTY_DOES_NOT_EXIST = [2339, 2551];

for (const target of CONVERTED) {
  test(`a DECLARED payload makes a renamed field a compile error at the call site: ${target.verb}`, () => {
    // The exact scenario the defect family is named for: someone renames a field in the engine, and
    // every consumer that still reads the old name must stop compiling. `absent` stands in for the
    // new name; what is asserted is that a field the payload does not carry is refused.
    const found = diagnosticsFor({ 'probe-renamed-field.mjs': consumerReading(target, target.absent) });
    assert.ok(
      found.some((d) => PROPERTY_DOES_NOT_EXIST.includes(d.code) && d.text.includes(target.absent)),
      `reading a field \`${target.verb}\`'s payload does not declare was NOT a compile error. The ` +
        'payload declaration is gone, inert, or widened back to an index signature, and with it the ' +
        'only thing standing between a renamed engine field and an `undefined` in the Studio. Got: ' +
        JSON.stringify(found),
    );
  });

  test(`and the field it DOES declare still reads clean, so the guard is not just refusing everything: ${target.verb}`, () => {
    const found = diagnosticsFor({ 'probe-declared-field.mjs': consumerReading(target, target.field) });
    assert.deepEqual(
      found,
      [],
      `reading \`${target.field}\`, which \`${target.verb}\`'s payload declares, produced ` +
        'diagnostics. Either the field was renamed without this guard being updated, or the probe is ' +
        'broken and the test above is passing for the wrong reason.',
    );
  });
}

test('the string-keyed narrower is keyed too, so the 48 `id(result, "field")` reads are covered', () => {
  const found = diagnosticsFor({ 'probe-narrower-wrong-key.mjs': narrowerReading('journalEntryId') });
  assert.ok(
    found.some((d) => d.code === 2345 && d.text.includes('journalEntryId')),
    'naming a field the declared payload does not carry was accepted by `id`. That is the escape ' +
      'hatch a property-access guard cannot see: a field name passed as a string. `id` must stay ' +
      `keyed to \`keyof T\`. Got: ${JSON.stringify(found)}`,
  );

  const clean = diagnosticsFor({ 'probe-narrower-right-key.mjs': narrowerReading(PILOT.field) });
  assert.deepEqual(clean, [], `\`id(result, '${PILOT.field}')\` errored, so the test above proves nothing`);
});

test('the same read off an UNDECLARED verb is still silent: this is the size of the remaining hole', () => {
  // Not a wish, a measurement. `saveDraft` still returns the open `Result`, whose index signature
  // answers for every field name, so the identical mistake against it is invisible. This test fails
  // the day `saveDraft` declares a payload, which is the day to raise DECLARED_FLOOR and delete it.
  const found = diagnosticsFor({ 'probe-open-payload.mjs': consumerReading(UNDECLARED, 'fieldThatDoesNotExist') });
  assert.deepEqual(
    found,
    [],
    `${UNDECLARED.verb} appears to have declared its payload. Good: move it into the declared set, ` +
      `raise DECLARED_FLOOR, and point this probe at a verb that still returns the open Result.`,
  );
});

test('mechanism: the probe is judged at all, so a silent verdict means silence and not blindness', () => {
  // Everything above reads a deepEqual of [] as proof. That reading is only safe if this compiler
  // configuration actually reports errors in a synthetic .mjs, which is what a wrong probe path or a
  // dropped `// @ts-check` would quietly take away.
  const found = diagnosticsFor({
    'probe-obviously-wrong.mjs': '// @ts-check\nexport const bad = (1).toFixed(\'not a number\');\n',
  });
  assert.ok(
    found.some((d) => d.code === 2345),
    `a source with an unambiguous type error reported nothing: the probe is not being checked, and ` +
      `every empty result above proves nothing. Got: ${JSON.stringify(found)}`,
  );

  const unpragmad = diagnosticsFor({ 'probe-no-pragma.mjs': 'export const bad = (1).toFixed(\'not a number\');\n' });
  assert.deepEqual(unpragmad, [], 'a .mjs without `// @ts-check` was judged: the probes must carry the pragma');
});

// -------------------------------------------------------------------------------------------
// The ratchet
// -------------------------------------------------------------------------------------------

test('the count of verbs with a declared payload never falls', () => {
  const { declared, open, total } = signatureCensus();
  assert.ok(
    declared >= DECLARED_FLOOR,
    `${declared} of ${total} verb signatures declare a success payload, and the recorded floor is ` +
      `${DECLARED_FLOOR}. Conversion is per verb and lands one slice at a time; it does not go ` +
      'backwards. If a verb genuinely lost its payload, that is the finding.',
  );
  // Stated, not asserted upward: this is a starting position, and pretending otherwise in a green
  // test is how a partial capability gets reported as a complete one.
  assert.ok(
    open > 0,
    `every one of the ${total} signatures now declares a payload. If that is real, delete this ` +
      'assertion and the undeclared probe above with it.',
  );
});

test('every declared payload is under a rename probe, so the floor counts guards and not annotations', () => {
  // The floor above counts SIGNATURES. On its own that is satisfied by a `Result<FooOk>` nothing
  // reads, which is a type annotation and not a guard: the brief for this work says so in as many
  // words, and this repo has already shipped a compile-time pin that was inert twice over. Tying the
  // census to `CONVERTED` means a verb can only be counted once a probe above compiles a real read
  // against it, in both directions.
  const { declared } = signatureCensus();
  assert.equal(
    declared,
    CONVERTED.length,
    `${declared} verb signatures declare a payload but ${CONVERTED.length} are listed in ` +
      '`CONVERTED`. A declared payload nobody probes is an annotation. Add the verb to `CONVERTED` ' +
      'with a field it carries and a field it does not, and raise `DECLARED_FLOOR` to match.',
  );
  assert.equal(
    CONVERTED.length,
    DECLARED_FLOOR,
    `\`DECLARED_FLOOR\` is ${DECLARED_FLOOR} and ${CONVERTED.length} verbs are probed. The floor is ` +
      'the recorded number: raise it in the same commit as the conversion.',
  );
});
