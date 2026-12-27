/**
 * A46 K1 (§3.1 item 3, §4.1a): `groupReadGate`, the ONLY reader across companies.
 *
 * The caller's `group.view` was already judged by `groupAction` against `group_grant`. Here each asked
 * company is admitted on its own:
 *  - a PROVISIONED company only where its own door would answer the same read: `capabilityFor` holds
 *    every capability of the reader's per-company verb and `actionBlockRefusal` finds no block, so a
 *    pending, suspended or expired membership, or a role without the read, gets nothing through the group
 *    that the company would refuse it (never `memberFor` alone, which judges neither);
 *  - an UNPROVISIONED company is judged by the same door: `capabilityFor` answers yes to every LOCAL
 *    actor there (M01: the file is the boundary, §3.1) and no to a served subject or the served stranger,
 *    so the `group_grant` row decides only for the local caller, never for a served one.
 * A company with no admitted reader is dropped and never named; the answer says how many.
 *
 * Each admitted company is opened with today's `makeContext` (an ordinary seat: the caller, with the caller's own rights there) and
 * wrapped in a `MemberReader` of read functions. The context never leaves this file. Each admitted
 * company gets one `audit_log` row per call, in its own chain, through today's `appendAuditLog`: the
 * only row a group verb puts into a company table. A failed audit write refuses the read.
 *
 * `sees` answers which of a list of companies a group answer may NAME, by the same door as the report
 * (`admittedReaders`), without opening any of them.
 *
 * Exports exactly `bindGate` and `admitCompanies` (§3.3, pinned by the guard). It holds no SQL and
 * touches no property of a context or a store: it passes the store on to today's functions only.
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { makeContext } from '../context.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { capabilityFor, capabilityPort } from '../access/capability.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { computeTrialBalance } from '../reports/statements.js';
import { listAccounts } from '../accounts/accounts.js';
import { listOpenItems } from '../debtors/openItems.js';
import { vendorOpenItems } from '../purchase/kreditorenReports.js';
import { listPeriodLocks } from '../ledger/periods.js';
import { getContact } from '../sales/contact.js';
import { searchGlobal } from '../search/index.js';
import { searchFiles } from '../files/index.js';
import type { GroupGate, GroupReader, GroupReadRequest, GroupSees, GroupSeesRequest, MemberReader, ReaderName } from './reader.js';

type IdentitySource = NonNullable<Parameters<typeof capabilityFor>[4]>;

/**
 * The per-company verbs whose doors judge each reader (§4.1a): every one must admit. The company search has no door of its
 * own (`search_global` fences each kind inside), so both searches also ask the report's, which decides who may be NAMED.
 */
const READER_VERBS: Readonly<Record<ReaderName, readonly string[]>> = {
  balances: ['trial_balance'],
  accounts: ['list_accounts'],
  openItems: ['list_open_items'],
  // The items of the supplier statement, for every supplier at once: the same door, the same figures.
  payables: ['vendor_statement'],
  periodLocks: ['list_period_locks'],
  contact: ['get_contact'],
  search: ['trial_balance', 'search_global'],
  files: ['trial_balance', 'files_search'],
};

function asSource(identitySource: string | undefined): IdentitySource | undefined {
  return identitySource === 'local_client' || identitySource === 'served_subject' ? identitySource : undefined;
}

/** Would `company`'s own door answer `verb` for `actor`? Exactly `capabilityFor` plus `actionBlockRefusal`. */
function doorAdmits(store: SqliteStore, company: string, actor: string, source: IdentitySource | undefined, verb: string): boolean {
  for (const capability of requiredCapabilitiesFor(verb, {})) {
    if (!capabilityFor(store, company, actor, capability, source)) return false;
  }
  const seat = makeContext(store, source === undefined ? { workspaceId: company, actor } : { workspaceId: company, actor, identitySource: source });
  return actionBlockRefusal(seat, actor, verb) === null;
}

/**
 * The bootstrap admission (§4.1 step 0): does `actor` hold `capability` in every one of `companies`?
 * The one place outside a company's door that asks `capabilityFor` for a group verb.
 */
export function admitCompanies(
  store: SqliteStore,
  actor: string,
  identitySource: string | undefined,
  companies: readonly string[],
  capability: string,
): boolean {
  const source = asSource(identitySource);
  return companies.every((company) => capabilityFor(store, company, actor, capability, source));
}

/**
 * The ONE admission rule (§4.1a): the readers of `readers` that `company`'s own door admits for `actor`. A
 * company is shown only when every one is admitted. `read` (the report) and `sees` (the names in
 * `group_get` and `group_history`) both ask here, so a group answer never names a company the report hides
 * (critic K1 LOW-3, 19.12.2026).
 */
function admittedReaders(
  store: SqliteStore,
  company: string,
  actor: string,
  source: IdentitySource | undefined,
  readers: readonly ReaderName[],
): Set<ReaderName> | undefined {
  // Every company is judged by its own door, provisioned or not (security review, 18.12.2026): on an
  // unprovisioned company `capabilityFor` itself grants the LOCAL actor everything (M01, today's
  // behaviour) and refuses a served subject and the served stranger, which a shortcut here would not.
  const allowed = new Set<ReaderName>();
  for (const reader of readers) {
    if (READER_VERBS[reader].every((verb) => doorAdmits(store, company, actor, source, verb))) allowed.add(reader);
  }
  return allowed.size === readers.length && readers.length > 0 ? allowed : undefined;
}

/** The reader whose door decides which companies a group answer may NAME: the report's own (`balances`). */
const NAMING_READERS: readonly ReaderName[] = ['balances'];

/** Bind the gate to one store. Called by `src/api/group-actions.ts` and nowhere else; the result is `GroupCtx.read` and `.sees`. */
export function bindGate(store: SqliteStore, ids: IdGen, clock: Clock): GroupGate {
  const read: GroupReader = (request: GroupReadRequest) => {
    const source = asSource(request.identitySource);
    const admitted: MemberReader[] = [];
    let hidden = 0;
    for (const company of request.companies) {
      const allowed = admittedReaders(store, company, request.actor, source, request.readers);
      if (allowed === undefined) {
        hidden += 1;
        continue;
      }
      // grp-audit: one row per company read, per call, in that company's own chain. A failure throws and
      // refuses the read (the log is the price of the right, US-A46.48).
      appendAuditLog(
        { store, workspaceId: company, ids },
        { entityKind: 'group', entityId: request.groupId, action: 'group_read', actor: request.actor, at: clock.now() },
      );
      // The caller's own rights in this company, as at its own door (`ctxOf`): without the port `makeContext` allows
      // everything, and a reader that fences inside itself (the search, kind by kind) would show what the company hides.
      const seat = makeContext(store, {
        workspaceId: company,
        actor: request.actor,
        clock,
        ids,
        capabilities: capabilityPort(store, company, request.actor, source),
        ...(source === undefined ? {} : { identitySource: source }),
      });
      const refuse = (reader: ReaderName): Result | undefined => (allowed.has(reader) ? undefined : err('permission_denied', {}));
      admitted.push({
        company,
        balances: (input) => refuse('balances') ?? computeTrialBalance(seat, { periodStart: input.periodStart, periodEnd: input.periodEnd }, { ledger: true }),
        accounts: () => refuse('accounts') ?? listAccounts(seat, {}),
        openItems: (input) => refuse('openItems') ?? listOpenItems(seat, input.asOf === undefined ? {} : { asOf: input.asOf }),
        payables: (input) => refuse('payables') ?? vendorOpenItems(seat, { asOf: input.asOf }),
        periodLocks: () => refuse('periodLocks') ?? listPeriodLocks(seat),
        contact: (contactId) => refuse('contact') ?? getContact(seat, { contactId }),
        search: (input) => refuse('search') ?? searchGlobal(seat, input as Parameters<typeof searchGlobal>[1]),
        files: (input) => refuse('files') ?? searchFiles(seat, { q: input.q }),
      });
    }
    return ok({ answer: { admitted, hidden } });
  };
  // Names only: reads no book, so it opens no company and writes no audit row.
  const sees: GroupSees = (request: GroupSeesRequest) => {
    const source = asSource(request.identitySource);
    const shown = request.companies.filter((company) => admittedReaders(store, company, request.actor, source, NAMING_READERS) !== undefined);
    return { shown, hidden: request.companies.length - shown.length };
  };
  return { read, sees };
}
