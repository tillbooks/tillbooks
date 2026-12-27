/**
 * A46 K1 (§4.1): `groupAction`, the third builder beside `ctxAction` and `depsAction`, and the K1 group
 * verbs. Spread into `ACTIONS` as one line (the `deliveryActions` precedent).
 *
 * A group verb is judged against `group_grant`, never by `assertActionCapability` or `capabilityFor`
 * (US-A46.44, .46): on a file whose companies are unprovisioned, `capabilityFor` answers yes to every
 * local actor, so a group answer judged that way would open to the local agent by accident. A group
 * verb reads a company only through `gctx.read` (`groupReadGate`) and writes only `GROUP_TABLES` through
 * `gctx.port`; it holds no store.
 *
 * The run, for MCP and REST alike:
 *  0. `group_set` without a `groupId` is the bootstrap: a person seat holding `manage_members` in every
 *     company it names (`admitCompanies`), `company_in_group` and the key looked up inside the transaction.
 *  1. a missing `groupId` is `invalid_input`; a `workspaceId` is never read;
 *  2. the generation marker (by the deps door this builder rides on);
 *  3. a person-only verb refuses a governed seat (`human_only`, reason `person_only`); an unknown group, or
 *     no `group_grant` row for the caller and the verb's right, is `permission_denied`, one answer for both;
 *  4. the `GroupCtx`: group id, actor, identity source, clock, ids, `port` and `read`;
 *  5. ONE `BEGIN IMMEDIATE` transaction: for a write, the `group_idempotency` lookup inside it (an equal
 *     arguments hash replays the stored answer and writes nothing, another refuses
 *     `idempotency_key_conflict`), then the verb, its `group_audit` row and, for a write, its key row
 *     (the key scoped to the caller). A call refused at the door (step 3) writes nothing, as A24's door
 *     writes nothing for a refusal; a call the verb refuses writes its `group_audit` row with the outcome.
 *
 * A WRITE runs under its argument claim first (N01 US-N01.5, §H-IDEMPOTENT, the one path every keyed write
 * takes, `claimIdempotencyArgs`), keyed on the calling seat (`seatClaimScope`): a key this seat spent with
 * other arguments answers `idempotency_key_conflict` naming the fields, before the door and before the
 * verb, and the key is spent by the act's committed write. A refusal is never memoised (A24 US-A24.84,
 * SR-B): the verb's refusal is thrown out of the transaction (`GroupRefusal`), so nothing of it commits and
 * the key stays unspent, and its `group_audit` row is written after the claim, in a transaction of its own.
 *
 * The door (steps 1 and 3) is ONE function per verb, `ActionDef.door`: the run asks it, and so does
 * `explain_permission`, so the prediction is the rule the call applies, never a copy of it.
 *
 * The helpers come from `registry.ts` as arguments, so this file imports no registry function.
 */
import type { ActionDef, ApiDeps } from './registry.js';
import type { Result } from '../core/result.js';
import { ok, err } from '../core/result.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../core/store/idempotencyArgs.js';
import { bindPort } from '../core/group/port.js';
import type { GroupPort } from '../core/group/port.js';
import { bindGate, admitCompanies } from '../core/group/gate.js';
import type { GroupCtx } from '../core/group/groupCtx.js';
import type { GroupRight } from '../core/group/schema.js';
import { idRefusal, resolveCompanyIds, resolveGroup } from '../core/group/resolve.js';
import type { IdFields, ResolverFacts } from '../core/group/resolve.js';
import { GROUP_START } from '../core/group/schema.js';
import { groupHistory, groupMemberSet, isDate } from '../core/group/structure.js';
import { groupReport } from '../core/group/view.js';
import { groupOpenItems, icDiffReport } from '../core/group/reconcile.js';
import { groupSearch } from '../core/group/search.js';
import { groupOverview } from '../core/group/overview.js';
import { grantHonoured, groupGrantSet, groupSettingSet } from '../core/group/settings.js';
import { accountMappingSet, groupAccountSet, groupChartSet, groupCheck } from '../core/group/chart.js';
import { groupRateSet } from '../core/group/fx.js';
import { icPartnerSet } from '../core/group/partner.js';

type Input = Parameters<ActionDef['run']>[1];
type Schema = ActionDef['inputSchema'];
type GroupKind = 'read' | 'write:correctable:human-only' | 'write:correctable:pre-workspace';

export interface GroupActionHelpers {
  depsAction(name: string, kind: GroupKind, summary: string, inputSchema: Schema, call: (deps: ApiDeps, input: Input) => Result): ActionDef;
  depsSchema(props: Record<string, unknown>, required: string[]): Schema;
  /** Run a group write under its argument claim, keyed on the calling seat (`seatClaim` in `registry.ts`). */
  claim(deps: ApiDeps, verb: string, input: Input, run: () => Result): Result;
  /** Is the caller a person's own seat (not the agent, a token or a plugin)? `isGovernedSeat`, negated. */
  personSeat(deps: ApiDeps): boolean;
  /** Does `id` name a company (a `workspace` row) of this instance? */
  companyExists(deps: ApiDeps, id: string): boolean;
  /** Today's book day of a company, in its own `time.zone` (`bookToday` in `src/core/time/day.ts`). */
  bookTodayOf(deps: ApiDeps, companyId: string): string;
  /** A46 K2 (§3.4): is `seat` a governed seat (the agent, a token, a plugin)? `isGovernedSeat`. */
  governedSeat(deps: ApiDeps, seat: string): boolean;
}

interface GroupVerbOptions {
  personOnly?: boolean;
}

const STR = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
/**
 * A company id and a group id say so in their description, for the agent reading the schema. Which fields
 * the resolver resolves is NOT read from these: `GROUP_VERB_IDS` below declares it.
 */
const COMPANY_ID = { type: 'string', description: 'A company id of this instance.' } as const;
const GROUP_ID = { type: 'string', description: 'A group id.' } as const;

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function argsOf(input: Input): Record<string, unknown> {
  const { idempotencyKey: _key, workspaceId: _ws, ...rest } = input;
  return rest;
}

/**
 * The stored key of a group write: the caller's key in the caller's scope (the house pattern, `sendGrant`'s
 * `[grantId, key]`), so two seats that send the same key never share an answer (critic K1 LOW-4, 19.12.2026).
 */
function callerKey(deps: ApiDeps, input: Input): string | undefined {
  const key = input.idempotencyKey;
  return typeof key === 'string' && key.length > 0 ? JSON.stringify([deps.actor, key]) : undefined;
}

function answerOf(result: Result): Record<string, unknown> {
  return JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
}

function outcomeOf(result: Result): string {
  return result.ok ? 'ok' : result.error;
}

function companiesReadOf(result: Result): number {
  return result.ok && typeof result.companiesRead === 'number' ? result.companiesRead : 0;
}

/** The resolver's facts for this caller (`resolve.ts`): booleans only, nothing that opens a company. */
function resolverFacts(deps: ApiDeps, h: GroupActionHelpers, port: GroupPort): ResolverFacts {
  const gate = bindGate(deps.store, deps.ids, deps.clock);
  return {
    groupById: (groupId) => port.groupById(groupId),
    // §3.4 (D300, r7): a governed seat's `group.managers` row is honoured only under `group.agent_managers` `allow`
    // and only when granted after the key last became `allow`; the door and `explain_permission` both ask here.
    hasGrant: (groupId, right) => grantHonoured(port, groupId, deps.actor, right, !h.personSeat(deps)),
    companyExists: (company) => h.companyExists(deps, company),
    named: (company) => gate.sees({ actor: deps.actor, identitySource: deps.identitySource, companies: [company] }).shown.includes(company),
    admits: (company, capability) => admitCompanies(deps.store, deps.actor, deps.identitySource, [company], capability),
  };
}

function makeGctx(h: GroupActionHelpers, deps: ApiDeps, port: GroupPort, groupId: string, reservedAuditSeq = 0): GroupCtx {
  const gate = bindGate(deps.store, deps.ids, deps.clock);
  return {
    groupId,
    // A group has no book of its own: its "today" is the book day of its parent company, in that company's zone.
    today: () => {
      const group = port.groupById(groupId);
      return group === undefined ? '' : h.bookTodayOf(deps, group.parentCompanyId);
    },
    actor: deps.actor,
    identitySource: deps.identitySource,
    clock: deps.clock,
    ids: deps.ids,
    port,
    read: gate.read,
    sees: gate.sees,
    person: h.personSeat(deps),
    governed: (seat) => h.governedSeat(deps, seat),
    auditSeq: () => reservedAuditSeq,
  };
}

/**
 * THE declaration of every group verb's id fields (critic K1 r3 LOW 3, 19.12.2026), read by the one resolver
 * (`resolve.ts`) and by nothing else. A group verb without an entry, or a `groupAction` verb whose entry does
 * not declare `groupId`, throws when the registry is built. `test/konzern/group-id-resolver.test.mjs` holds
 * this list and the schemas to each other both ways.
 * - `group_set` (the bootstrap, §4.1 step 0): `manage_members` in the parent and in every listed member.
 * - `group_member_set`: `manage_members` in the company changed; the holder (default the parent) named.
 */
export const GROUP_VERB_IDS: Readonly<Record<string, IdFields>> = {
  group_set: { parentCompanyId: { kind: 'company', capability: 'manage_members' }, members: { kind: 'company', capability: 'manage_members' } },
  group_member_set: {
    groupId: { kind: 'group' },
    companyWorkspaceId: { kind: 'company', capability: 'manage_members' },
    holderCompanyId: { kind: 'company', fallback: 'parent' },
  },
  group_get: { groupId: { kind: 'group' } },
  group_history: { groupId: { kind: 'group' } },
  group_report: { groupId: { kind: 'group' } },
  group_open_items: { groupId: { kind: 'group' } },
  group_search: { groupId: { kind: 'group' } },
  ic_diff_report: { groupId: { kind: 'group' } },
  // A46 K2.
  group_setting_set: { groupId: { kind: 'group' } },
  group_grant_set: { groupId: { kind: 'group' } },
  group_chart_set: { groupId: { kind: 'group' }, fromCompanyId: { kind: 'company', capability: 'read_books', fallback: 'parent' } },
  group_account_set: { groupId: { kind: 'group' } },
  account_mapping_set: { groupId: { kind: 'group' }, companyWorkspaceId: { kind: 'company', capability: 'manage_chart' } },
  group_check: { groupId: { kind: 'group' } },
  group_rate_set: { groupId: { kind: 'group' } },
  ic_partner_set: {
    groupId: { kind: 'group' },
    companyWorkspaceId: { kind: 'company', capability: 'manage_master_data' },
    partnerCompanyId: { kind: 'company' },
  },
};

/**
 * The verb's refusal, thrown out of its transaction so that nothing of the refused call commits and its key is
 * not spent (A24 US-A24.84, SR-B). Caught only in this file, outside the argument claim.
 */
class GroupRefusal extends Error {
  constructor(readonly result: Result) {
    super('group_refusal');
    this.name = 'GroupRefusal';
  }
}

/**
 * Run `act` inside one transaction under the write's argument claim. A `GroupRefusal` rolls the transaction
 * back and leaves the claim unspent; `afterRefusal` then writes what a refusal keeps (its `group_audit` row) in
 * a transaction of its own, outside the claim, and the refusal is the answer.
 */
function claimedWrite(h: GroupActionHelpers, deps: ApiDeps, name: string, input: Input, act: () => Result, afterRefusal: (refusal: Result) => void): Result {
  const seen: { refusal?: Result } = {};
  const outcome = h.claim(deps, name, input, () => {
    try {
      return deps.store.tx(act);
    } catch (e) {
      if (!(e instanceof GroupRefusal)) throw e;
      seen.refusal = e.result;
      return e.result;
    }
  });
  const refusal = seen.refusal;
  if (refusal !== undefined && outcome === refusal) deps.store.tx(() => afterRefusal(refusal));
  return outcome;
}

/** The declared id fields of `verb`; a group verb without a declaration is a build error, never a silent gap. */
function verbIds(verb: string): IdFields {
  const ids = GROUP_VERB_IDS[verb];
  if (ids === undefined) throw new Error(`group verb ${verb} declares no id fields in GROUP_VERB_IDS`);
  return ids;
}

/**
 * The builder. `right` is the group right the caller must hold; `verb` runs inside the transaction with
 * the `GroupCtx` and never sees the store.
 */
export function groupAction(
  name: string,
  h: GroupActionHelpers,
  kind: GroupKind,
  summary: string,
  schema: Schema,
  right: GroupRight,
  verb: (gctx: GroupCtx, input: Input) => Result,
  options: GroupVerbOptions = {},
): ActionDef {
  const isWrite = kind !== 'read';
  const ids = verbIds(name);
  if (ids.groupId?.kind !== 'group') throw new Error(`group verb ${name} does not declare groupId in GROUP_VERB_IDS`);
  // THE door (steps 1 and 3), asked by the run below and by `explain_permission` (`ActionDef.door`). It reads
  // only. A refusal here writes nothing, no `group_audit` row either, so a caller without a grant cannot grow
  // the group's hash chain by calling it in a loop (A24's rule, `assertActionCapability`). An unknown group and
  // a group the caller holds no right in answer the same `permission_denied`, so the answer never says whether
  // a group id exists (critic K1 LOW-5, 19.12.2026). Every id the verb takes goes through the ONE resolver,
  // before any validation that could reveal existence: the group (exists and the caller holds the right),
  // then each declared company id (exists, named by the report's door, and the capability the field asks).
  const door = (deps: ApiDeps, input: Input): Result | undefined => {
    const groupId = input.groupId;
    if (typeof groupId !== 'string' || groupId.length === 0) return err('invalid_input', { field: 'groupId' });
    if (options.personOnly === true && !h.personSeat(deps)) return err('human_only', { reason: 'person_only' });
    const facts = resolverFacts(deps, h, bindPort(deps.store));
    const group = resolveGroup(facts, groupId, right);
    if (group === undefined) return idRefusal();
    return resolveCompanyIds(facts, ids, input, group);
  };
  const def = h.depsAction(name, kind, summary, schema, (deps, input) => {
    const port = bindPort(deps.store);
    const key = callerKey(deps, input);
    // A read keeps no digest of the words searched: whoever guesses a word could prove it by hashing the guess.
    const { q: _words, ...asked } = argsOf(input);
    const argsHash = digest(isWrite ? argsOf(input) : asked);
    const audit = (groupId: string, result: Result): number =>
      port.appendAudit(groupId, {
        id: deps.ids.next('gaud'),
        at: deps.clock.now(),
        actor: deps.actor,
        verb: name,
        argsDigest: argsHash,
        companiesRead: companiesReadOf(result),
        outcome: outcomeOf(result),
      });
    if (!isWrite) {
      return deps.store.tx(() => {
        const refused = door(deps, input);
        if (refused !== undefined) return refused;
        const result = verb(makeGctx(h, deps, port, input.groupId as string), input);
        audit(input.groupId as string, result);
        return result;
      });
    }
    return claimedWrite(
      h,
      deps,
      name,
      input,
      () => {
        const refused = door(deps, input);
        if (refused !== undefined) return refused;
        const groupId = input.groupId as string;
        if (key !== undefined) {
          const hit = port.idempotencyHit(groupId, name, key);
          if (hit !== undefined) {
            if (hit.argsHash !== argsHash) return err('idempotency_key_conflict', { field: 'idempotencyKey' });
            return JSON.parse(hit.answerJson) as Result;
          }
        }
        // §3.4 (N5): the seq this call's audit row will take, reserved inside the write lock before the verb runs, so a
        // row the verb writes can carry it (`audit_seq`); the appended row must take exactly it, or the call rolls back.
        const reserved = port.nextAuditSeq(groupId);
        const result = verb(makeGctx(h, deps, port, groupId, reserved), input);
        if (!result.ok) throw new GroupRefusal(result);
        const appended = audit(groupId, result);
        if (appended !== reserved) throw new Error(`group_audit seq ${appended} is not the reserved ${reserved}`);
        if (key !== undefined) port.insertIdempotency(groupId, name, key, argsHash, JSON.stringify(answerOf(result)), deps.clock.now());
        return result;
      },
      (refusal) => {
        audit(input.groupId as string, refusal);
      },
    );
  });
  def.door = door;
  return def;
}

/**
 * The bootstrap (§4.1 step 0): the first `group_set` creates the group and the caller's two grants, so no
 * grant can judge it. A person seat only; `manage_members` in every company it names.
 */
/**
 * The bootstrap's door (`ActionDef.door` of `group_set`, asked by the run and by `explain_permission`): a person
 * seat, a well-formed input, and every company id through the ONE resolver. Reads only; undefined when it passes.
 */
function bootstrapDoor(h: GroupActionHelpers, deps: ApiDeps, input: Input): Result | undefined {
  if (input.groupId !== undefined) return err('invalid_input', { field: 'groupId', reason: 'use group_member_set' });
  if (!h.personSeat(deps)) return err('human_only', { reason: 'person_only' });
  const name = input.name;
  if (typeof name !== 'string' || name.trim().length === 0) return err('invalid_input', { field: 'name' });
  const parent = input.parentCompanyId;
  if (typeof parent !== 'string' || parent.length === 0) return err('invalid_input', { field: 'parentCompanyId' });
  const listed = input.members ?? [];
  if (!Array.isArray(listed) || !listed.every((m): m is string => typeof m === 'string' && m.length > 0)) {
    return err('invalid_input', { field: 'members' });
  }
  const currency = input.currency ?? 'CHF';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency' });
  // The members' first day (critic K1 r3 LOW 1, 19.12.2026). Empty is "from the start of the group's books"
  // (US-A46.28 Empty), today's behaviour (D278); a date lets a company that left another group found or join
  // this one from the day after it left.
  const validFrom = input.validFrom ?? GROUP_START;
  if (!isDate(validFrom)) return err('invalid_input', { field: 'validFrom' });
  // Every company id through the ONE resolver (`resolve.ts`): an unknown id, one the caller may not see and
  // one it may not manage get the same `permission_denied`, naming nothing (critic K1 sweep and r2, 19.12.2026).
  // Nothing is written on any refusal.
  return resolveCompanyIds(resolverFacts(deps, h, bindPort(deps.store)), verbIds('group_set'), { parentCompanyId: parent, members: listed });
}

/** The bootstrap's act, behind its door, in one transaction under the write's argument claim (`claimedWrite`). */
function groupBootstrap(h: GroupActionHelpers, deps: ApiDeps, input: Input): Result {
  const port = bindPort(deps.store);
  const key = callerKey(deps, input);
  const argsHash = digest(argsOf(input));
  return claimedWrite(
    h,
    deps,
    'group_set',
    input,
    () => {
      const refused = bootstrapDoor(h, deps, input);
      if (refused !== undefined) return refused;
      if (key !== undefined) {
        const hit = port.idempotencyHit(null, 'group_set', key);
        if (hit !== undefined) {
          if (hit.argsHash !== argsHash) return err('idempotency_key_conflict', { field: 'idempotencyKey' });
          return JSON.parse(hit.answerJson) as Result;
        }
      }
      const name = (input.name as string).trim();
      const parent = input.parentCompanyId as string;
      const members = [...new Set([parent, ...((input.members ?? []) as string[])])];
      const currency = (input.currency ?? 'CHF') as string;
      const validFrom = (input.validFrom ?? GROUP_START) as string;
      // Every member joins on `validFrom`, open-ended, held by the parent. The ONE judge (`validateGroupHistory`,
      // inside `appendHistory`) refuses a member of another group on any day from then on (`company_in_group`),
      // before anything is written, so a company that left a group founds or joins one from the next day.
      const groupId = deps.ids.next('grp');
      const at = deps.clock.now();
      const rows = members.map((company) => ({
        companyWorkspaceId: company,
        holderCompanyId: parent,
        validFrom,
        validTo: null,
        capitalShareBp: null,
        votingShareBp: null,
        method: 'full',
        taxRateBp: null,
        setBy: deps.actor,
        at,
      }));
      const appended = port.appendHistory(groupId, parent, rows);
      // A refusal of the judge is thrown, so nothing commits and the key stays unspent (SR-B). The bootstrap has
      // no group yet to log it in, so a refused bootstrap leaves no row anywhere, as before.
      if (!appended.ok) throw new GroupRefusal(appended);
      port.insertGroup({ groupId, name, currency, parentCompanyId: parent, createdBy: deps.actor, createdAt: at });
      for (const company of members) port.insertMember(groupId, company, 'instance', deps.actor, at);
      port.insertGrant(groupId, deps.actor, 'group.view', deps.actor, at);
      port.insertGrant(groupId, deps.actor, 'group.managers', deps.actor, at);
      const result = ok({ groupId, name, currency, parentCompanyId: parent, members });
      port.appendAudit(groupId, {
        id: deps.ids.next('gaud'),
        at,
        actor: deps.actor,
        verb: 'group_set',
        argsDigest: argsHash,
        companiesRead: 0,
        outcome: 'ok',
      });
      if (key !== undefined) port.insertIdempotency(groupId, 'group_set', key, argsHash, JSON.stringify(answerOf(result)), at);
      return result;
    },
    () => undefined,
  );
}

/** The K1 verbs, in append order. */
export function groupActions(h: GroupActionHelpers): readonly ActionDef[] {
  const { depsAction, depsSchema } = h;
  verbIds('group_set'); // the bootstrap's declaration, checked when the registry is built
  const groupSet = depsAction(
    'group_set',
    'write:correctable:human-only',
    'Gruppe anlegen (A46, Konzern): create a group of companies of this instance. name, parentCompanyId (the parent company id) and members (company ids; the parent is always a member) and currency (default CHF). PERSON ONLY: an agent seat is refused human_only. The caller needs manage_members in every company named (on a file nobody was invited to, the local person has it); a company in another group on validFrom or later refuses company_in_group. validFrom (YYYY-MM-DD, the members\' first day; empty means from the start) lets a company that left another group found or join this one from the day after. Writes the group, its members dated from validFrom, and the caller\'s own two group rights group.view and group.managers, nothing in any company. A new company never joins a group by itself. Idempotent on idempotencyKey.',
    depsSchema({ name: STR, parentCompanyId: COMPANY_ID, members: { type: 'array', items: COMPANY_ID }, currency: STR, validFrom: STR, idempotencyKey: STR }, ['name', 'parentCompanyId']),
    (deps, input) => groupBootstrap(h, deps, input),
  );
  groupSet.door = (deps, input) => bootstrapDoor(h, deps, input);
  return [
    groupSet,
    groupAction(
      'group_member_set',
      h,
      'write:correctable:pre-workspace',
      'Firma der Gruppe setzen (A46): add a company to a group or record a dated change: companyWorkspaceId, holderCompanyId (default the parent), validFrom and validTo (YYYY-MM-DD, both inclusive; empty validFrom means from the start), capitalShareBp and votingShareBp (basis points, 0 to 10000, so 7000 is 70 percent), method (full or excluded; proportional and equity need the statutory depth) and taxRateBp. Needs group.managers, and manage_members in the company changed (by its own rights there, for every change, not only a join); a company you may not manage, or that group_report would not show you, refuses permission_denied, the same answer as an unknown company. Every change is a new dated row; nothing is overwritten (group_history). End any membership, the parent\'s own row too, with validTo. Refuses member_dates_invalid (end before start), invalid_input on holderCompanyId (the holder rule, judged on the whole history with the change applied: a holder that is not a member on every day a row it holds runs, so a company, the parent too, ends only after the rows it holds; members left without the parent; or a company holding itself), share_out_of_range (a share outside 0 to 100 percent, or the group\'s capital shares in one company above 100 percent), company_in_group (a member of another group). Writes no row in any company. Idempotent on idempotencyKey; the same facts for the same company, holder and date write no second row.',
      depsSchema(
        {
          groupId: GROUP_ID,
          companyWorkspaceId: COMPANY_ID,
          holderCompanyId: COMPANY_ID,
          validFrom: STR,
          validTo: STR,
          capitalShareBp: INT,
          votingShareBp: INT,
          method: STR,
          taxRateBp: INT,
          idempotencyKey: STR,
        },
        ['groupId', 'companyWorkspaceId'],
      ),
      'group.managers',
      (gctx, input) => groupMemberSet(gctx, input),
    ),
    groupAction(
      'group_get',
      h,
      'read',
      'Gruppe anzeigen (A46): the group (name, currency, parent) and its members with the facts in force on asOf (default today): member or not, dates, shares, method. Also its depth (group.depth: off, view, intercompany, consolidation), its group keys (settings), the Konzern chart in force (accounts; only to a caller who sees every company of the group, anyone else gets chartHidden: true and no account), the account mappings, the partner rows and the group rates. Needs group.view. Names only the companies group_report would show you (your own rights there answer trial_balance); the others are left out without their id, hidden says how many, and a hidden parent reads null; a mapping or partner row of a hidden company is left out. Reads only group tables; each call is logged in the group log.',
      depsSchema({ groupId: GROUP_ID, asOf: STR }, ['groupId']),
      'group.view',
      (gctx, input) => groupOverview(gctx, input),
    ),
    groupAction(
      'group_history',
      h,
      'read',
      'Gruppengeschichte (A46): every dated change of the group, in order, never overwritten. Needs group.view. Names only the companies group_report would show you: a change of another company is left out (hidden says how many companies), a holder you may not see reads null. Each call is logged in the group log.',
      depsSchema({ groupId: GROUP_ID }, ['groupId']),
      'group.view',
      (gctx) => groupHistory(gctx),
    ),
    groupAction(
      'group_report',
      h,
      'read',
      'Gruppenbericht (A46): the closing balance of every account per company for periodStart to periodEnd, the companies being the group\'s members in that period, combined by account number with every differing name shown. A company that left the group in that period counts up to its last day there: per column, belonged names the days it was a member and asOf the day its balances stand at. Needs group.view. Each company is shown only where your own rights there answer trial_balance (on a company with invited people) and otherwise dropped without its name: hidden says how many. Every company read gets one row in its own audit log per call. A total per account is given only when all companies book in one currency (totalsWithheld: mixed_currency otherwise). Reads only; writes nothing in any company but its audit rows.',
      depsSchema({ groupId: GROUP_ID, periodStart: STR, periodEnd: STR }, ['groupId', 'periodStart', 'periodEnd']),
      'group.view',
      (gctx, input) => groupReport(gctx, input),
    ),
    groupAction(
      'group_search',
      h,
      'read',
      'Suche in allen Firmen der Gruppe (A46): one search over every company that is a member today. in: records (default) asks each company\'s search_global (contacts, items, invoices, bills, orders, bank lines, entries and more, found by words, amounts and days; entityKinds narrows it), in: files its files_search (title, file name, tags). companies lists every company searched, each with its own hits, best first as that company ranks them (files newest first), total, hasMore and, for records, truncatedKinds and failedKinds; companies are not ranked against each other. limit is per company (default 20, at most 50); for more, search in the company itself. A word with one wrong letter is forgiven only when no company holds it as typed (typos: true; typos: off never, else the person\'s search.typo_tolerance). Off until a person who manages the group sets group.search to on (invalid_input, reason group_search_off). Needs group.view and group.depth view or deeper (reason group_depth). Each company is searched only where your own rights there answer trial_balance and search_global (for files trial_balance and files_search), and there you find only the kinds you may read; the others are neither searched nor named: hidden says how many, so no hit says nothing about them. One row in the audit log of every company read, per call; neither log keeps the words searched. Reads only.',
      depsSchema({ groupId: GROUP_ID, q: STR, in: { type: 'string', enum: ['records', 'files'] }, entityKinds: { type: 'array', items: STR }, limit: { type: 'integer' }, typos: { type: 'string', enum: ['one', 'off'] } }, ['groupId', 'q']),
      'group.view',
      (gctx, input) => groupSearch(gctx, input),
    ),
    groupAction(
      'group_open_items',
      h,
      'read',
      'Offene Posten der Gruppe (A46): every open item of every company of the group on asOf (default today), debtors and creditors in one list sorted by due date, each with its company, side (receivable or payable), contact, reference, own currency and the amount in its book\'s currency. partnerCompanyId names the other company when the company linked its contact to it (ic_partner_set). The link in force today decides, for a past asOf too, else the last one that named the contact. withinGroup: true keeps only those, in the items, the sums per company and the total. pairs says per claimant and debtor company, and per document currency, what the one claims (claimMinor) against what the other owes (debtMinor); currencies are never set off, and linked says whether each side ever linked the other. notLinked names each company without a link in force to one that links it (set it with ic_partner_set), unclear each contact with open items that a merge made out of the contacts of several partner companies: its items count for nobody, whatever is linked later, so create a new contact per company for what comes next (of partners you may not see nothing is said). All three are null below group.depth intercompany. notTied proves the list: per company and side what its items do not explain of account 1100 or 2000 (a hand booking on the account, for example), differenceMinor being the items less the account, empty when every list ties; two hand bookings that cancel out on one account do not show. Needs group.view and group.depth view or deeper (invalid_input, reason group_depth). Each company is shown only where your own rights there answer list_open_items and vendor_statement (from intercompany get_contact too), otherwise dropped without its name: hidden says how many. One row in the audit log of every company read, per call. Reads only.',
      depsSchema({ groupId: GROUP_ID, asOf: STR, withinGroup: { type: 'boolean' } }, ['groupId']),
      'group.view',
      (gctx, input) => groupOpenItems(gctx, input),
    ),
    groupAction(
      'ic_diff_report',
      h,
      'read',
      'Differenzen der Konzernposten (A46): per pair of companies and document currency, what the claimant claims against what the debtor owes on the cut-off day asOf (default today), judged: status agreed, difference or not_linked (one side never linked the other with ic_partner_set, so its items cannot be told apart; linked says which). A difference within group.ic_tolerance_minor counts as agreed; it is translated into the group\'s currency first, at the group rate of the day (group_rate_set), unless group.ic_tolerance_currency is document. Without a rate the hint missing_fx_rate stands and the difference stays. The items of a line that does not agree come with it. notLinked and unclear are as in group_open_items; agreed at the top is true only when nothing of that is left and every company\'s list ties to its accounts 1100 and 2000; reasons says what is not: difference, not_linked, unclear or not_tied (notTied names the company, the side and the amount). Needs group.view and group.depth intercompany or deeper (invalid_input, reason group_depth). Each company is shown only where your own rights there answer list_open_items, vendor_statement and get_contact, otherwise dropped without its name: hidden says how many, so agreed: true speaks only for the companies read. One row in the audit log of every company read, per call. Reads only, books nothing.',
      depsSchema({ groupId: GROUP_ID, asOf: STR }, ['groupId']),
      'group.view',
      (gctx, input) => icDiffReport(gctx, input),
    ),
    groupAction(
      'group_setting_set',
      h,
      'write:correctable:pre-workspace',
      'Gruppeneinstellung setzen (A46): set one group key of a group: key and value. The group keys: group.depth (off, view, intercompany, consolidation; default off: what the Konzern opens, cumulative), group.chart_source (parent, member, own), group.fx_rate_types (comma separated from closing, average, historical, budget), group.fx_shared_rates (off, on), group.ic_tolerance_minor (0 to 100000, in the smallest unit of the group\'s currency, the difference between two companies that still counts as agreed), group.ic_tolerance_currency (group, document) and group.agent_managers (refuse, allow). Needs group.managers. Every group key is human only: an agent, token or plugin seat is refused human_only naming the key. A company key refuses invalid_input (field key; set it with settings_set in the company), an unknown key unknown_setting, a value outside the key\'s list invalid_input (field value). The value in force again writes nothing and answers unchanged: true. Switching group.agent_managers to allow answers dormantGrants: the agent seats whose earlier grant stays unused until a person grants it again. Writes no row in any company. Idempotent on idempotencyKey.',
      depsSchema({ groupId: GROUP_ID, key: STR, value: { type: ['string', 'number', 'boolean'] }, idempotencyKey: STR }, ['groupId', 'key', 'value']),
      'group.managers',
      (gctx, input) => groupSettingSet(gctx, input),
    ),
    groupAction(
      'group_grant_set',
      h,
      'write:correctable:human-only',
      'Gruppenrecht geben oder nehmen (A46): grant a seat a group right, or take it back with revoke: true. seat (the actor id of a person or an agent seat) and right (group.view, read only; group.managers, structure, mapping, runs and group keys). PERSON ONLY: an agent seat is refused human_only. Needs group.managers; granting group.view also needs your own group.view. Under group.agent_managers refuse (the default) a group.managers grant to an agent, token or plugin seat refuses human_only (reason group_managers_person_only), and no such stored grant is honoured. Writes no row in any company. Idempotent on idempotencyKey.',
      depsSchema({ groupId: GROUP_ID, seat: STR, right: STR, revoke: { type: 'boolean' }, idempotencyKey: STR }, ['groupId', 'seat', 'right']),
      'group.managers',
      (gctx, input) => groupGrantSet(gctx, input),
      { personOnly: true },
    ),
    groupAction(
      'group_chart_set',
      h,
      'write:correctable:pre-workspace',
      'Konzernkontenplan anlegen (A46): create the Konzern chart of a group, once. source: parent (default from group.chart_source: a copy of the parent company\'s non-archived accounts with number, name and type), member (a copy of fromCompanyId\'s chart) or own (empty). A copy is a copy: an account the company creates later is not added (group_check lists it once it carries a balance). A second call while the group has a chart refuses invalid_input (field source, reason chart_exists); after it, edit account by account with group_account_set. Needs group.managers and the source company\'s accounts readable by your own rights there (read_books), else permission_denied naming nothing; needs group.depth view or deeper (invalid_input, reason group_depth). Writes no row in any company but one audit row in the source. Idempotent on idempotencyKey.',
      depsSchema({ groupId: GROUP_ID, source: STR, fromCompanyId: COMPANY_ID, idempotencyKey: STR }, ['groupId']),
      'group.managers',
      (gctx, input) => groupChartSet(gctx, input),
    ),
    groupAction(
      'group_account_set',
      h,
      'write:correctable:pre-workspace',
      'Konzernkonto setzen (A46): create or change one Konzern account by number (up to 10 characters: digits, letters and .). nameDe (required for a new account), nameFr, nameIt, nameEn (up to 120 characters; a missing language falls back to German), type (asset, liability, equity, income, expense), icRole (receivable or payable on an asset or liability account, income on income, expense on expense, or null: what the eliminations cancel), translationType (closing, average, historical or budget, within group.fx_rate_types; default by type: closing for asset and liability, average for income and expense, historical for equity), role (retained_earnings, annual_result and cta need type equity; fx_rounding, ic_difference, ic_fx_difference, elim_difference; one account per role) and archived. A field you leave out keeps its value. The OR 959a position (section) is derived from number and type. Every change is a new version, nothing is overwritten; the same content writes nothing and answers unchanged: true. Needs group.managers and group.depth view or deeper. Writes no row in any company. Idempotent on idempotencyKey.',
      depsSchema(
        {
          groupId: GROUP_ID,
          number: STR,
          nameDe: STR,
          nameFr: { type: ['string', 'null'] },
          nameIt: { type: ['string', 'null'] },
          nameEn: { type: ['string', 'null'] },
          type: STR,
          icRole: { type: ['string', 'null'] },
          translationType: STR,
          role: { type: ['string', 'null'] },
          archived: { type: 'boolean' },
          idempotencyKey: STR,
        },
        ['groupId', 'number'],
      ),
      'group.managers',
      (gctx, input) => groupAccountSet(gctx, input),
    ),
    groupAction(
      'account_mapping_set',
      h,
      'write:correctable:pre-workspace',
      'Konto zuordnen (A46): map a company account (accountNumber in companyWorkspaceId) to a Konzern account (groupAccountNumber; null or absent means the same number), from validFrom (YYYY-MM-DD; empty means from the start), or exclude it from the consolidation (excluded: true; its balance is listed by group_check, never dropped). A Konzern account not in force refuses not_found (field groupAccountNumber), an account the company does not have not_found (field accountNumber), a company never in the group invalid_input (reason not_a_member), excluding a Konzernkonto or an account whose Konzern account has an intercompany role invalid_input (field excluded, reason ic_account). The rule: the row with the latest validFrom not after the day, then the latest correction. Needs group.managers and manage_chart in the company by its own rights there (else permission_denied, the same answer as an unknown company), and group.depth view or deeper. A group row: the company\'s chart is not changed, it gets one audit row for the read. Idempotent on idempotencyKey.',
      depsSchema(
        {
          groupId: GROUP_ID,
          companyWorkspaceId: COMPANY_ID,
          accountNumber: STR,
          groupAccountNumber: { type: ['string', 'null'] },
          excluded: { type: 'boolean' },
          validFrom: STR,
          idempotencyKey: STR,
        },
        ['groupId', 'companyWorkspaceId', 'accountNumber'],
      ),
      'group.managers',
      (gctx, input) => accountMappingSet(gctx, input),
    ),
    groupAction(
      'group_check',
      h,
      'read',
      'Konsolidierung prüfen (A46): the findings before a run, per company, for periodStart to periodEnd (default the year of periodEnd, default today): unmapped_balance (a nonzero closing balance of a Bilanz account, or a nonzero movement of an Erfolg account, whose Konzern account is not in force; with no Konzern chart every such account), excluded_balance (the amount of an excluded account) and ic_role_mismatch (a Konzernkonto whose Konzern account has no intercompany role, or a role account booked without the flag). A company that left in that period is judged on its last day in the group. A zero balance is not listed. Never refuses on a finding. Needs group.managers. A company you may not read is left out and counted (hidden), never named. Each company read gets one row in its own audit log. Writes nothing else.',
      depsSchema({ groupId: GROUP_ID, periodStart: STR, periodEnd: STR }, ['groupId']),
      'group.managers',
      (gctx, input) => groupCheck(gctx, input),
    ),
    groupAction(
      'group_rate_set',
      h,
      'write:correctable:pre-workspace',
      'Konzernkurs setzen (A46): the group\'s own conversion rate for VAT (MWSTV Art. 45 Abs. 4), maintained once: baseCurrency (the foreign currency), quoteCurrency (default the group currency), asOf (YYYY-MM-DD), period (day: prices up to 7 days forward (or as far as the setting fx.rate_max_age_days of the company allows); month: stored on the first of its month and prices that month only) and rate (a decimal string, the price of one unit). A company reads it only when its own method is group and group.fx_shared_rates is on, and its own rate for the day wins. Every change is a new version; the same content writes nothing and answers unchanged: true. Needs group.managers and group.depth view or deeper. Writes no row in any company. Idempotent on idempotencyKey.',
      depsSchema({ groupId: GROUP_ID, baseCurrency: STR, quoteCurrency: STR, asOf: STR, period: STR, rate: STR, idempotencyKey: STR }, ['groupId', 'baseCurrency', 'asOf', 'rate']),
      'group.managers',
      (gctx, input) => groupRateSet(gctx, input),
    ),
    groupAction(
      'ic_partner_set',
      h,
      'write:correctable:pre-workspace',
      'Partnerfirma setzen (A46): a company\'s row for one partner company of its group: companyWorkspaceId (the company whose row it is), partnerCompanyId (another member) and defaultExpenseAccount (that company\'s account number its mirrored drafts from the partner arrive coded to; null clears it, absent keeps it) and contactId (that company\'s own contact that stands for the partner, so its invoices to that contact are known as invoices to a group company; null clears it, absent keeps it; needs the right to read contacts there; a contact that stands for another partner refuses invalid_input). A partner outside the group, or the company itself, refuses unknown_partner; an account the company does not have not_found (field defaultExpenseAccount), and so does an unknown, merged or archived contact (field contactId); an erased one is contact_erased unless it stood for this partner before. The same content writes nothing and answers unchanged: true. Needs group.managers and manage_master_data in the company by its own rights there, and group.depth intercompany or deeper. A group row: no contact and no row of any company is written. Idempotent on idempotencyKey.',
      depsSchema(
        { groupId: GROUP_ID, companyWorkspaceId: COMPANY_ID, partnerCompanyId: COMPANY_ID, defaultExpenseAccount: { type: ['string', 'null'] }, contactId: { type: ['string', 'null'] }, idempotencyKey: STR },
        ['groupId', 'companyWorkspaceId', 'partnerCompanyId'],
      ),
      'group.managers',
      (gctx, input) => icPartnerSet(gctx, input),
    ),
  ];
}
