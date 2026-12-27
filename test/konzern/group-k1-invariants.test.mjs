// @ts-nocheck
// A46 K1, critic r4 MEDIUM (19.12.2026): ONE judge of the group history. `validateGroupHistory` runs on the
// group's FULL history with the change applied, inside the write transaction and before anything is written,
// by the port's only history write (`appendHistory`), which every group write takes. Five invariants, each
// proved through two ways in: `group_set` and `group_member_set` where the bootstrap can express the
// violation (invariant 3), otherwise `group_member_set` on the registry (MCP) and on its REST twin
// (`handleRest`): the bootstrap's fixed shape (every member held by the parent from one day, open-ended, no
// shares) cannot break invariants 1, 2, 4 or 5. A refusal writes no history, member or group row.
//
// Mutants measured red: the validator skipped on `group_member_set`'s write; invariant 2 dropped; invariant 1
// turned from `.every` to `.some`. Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { ACTIONS } from '../../dist/api/registry.js';
import { GROUP_VERB_IDS } from '../../dist/api/group-actions.js';
import { handleRest } from '../../dist/api/rest.js';
import { bindPort } from '../../dist/core/group/port.js';
import { call, groupFile, makeGroup } from './fixture.mjs';

const HOLDER = { ok: false, error: 'invalid_input', field: 'holderCompanyId' };
const SHARE = { ok: false, error: 'share_out_of_range', field: 'capitalShareBp' };
const IN_GROUP = { ok: false, error: 'company_in_group' };

/** The two ways into `group_member_set`: the registry (what MCP runs) and the REST twin. */
const WAYS = {
  mcp: (deps, input) => call({ ...deps, actor: 'studio' }, 'group_member_set', input),
  rest: (deps, input) => {
    // REST adds its `retryable` hint to a refusal; the verb's answer is the rest of the body.
    const { retryable: _hint, ...body } = handleRest('group_member_set', input, { ...deps, actor: 'studio' }).body;
    return body;
  },
};
const mset = (deps, input) => {
  const r = WAYS.mcp(deps, input);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const found = (deps, input) => call({ ...deps, actor: 'studio' }, 'group_set', { name: 'Muster Gruppe Zwei', ...input });

/** The rows the judge guards: history, members and group heads (a refusal still logs its `group_audit` row). */
function written(deps) {
  const all = (t) => deps.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  return { history: all('group_history'), member: all('group_member'), def: all('group_def') };
}

/** Assert `run()` answers `expected` and writes nothing the judge guards. */
function refuses(deps, run, expected, why) {
  const before = written(deps);
  assert.deepEqual(run(), expected, why);
  assert.deepEqual(written(deps), before, `${why}: nothing written`);
}

// --- 1. the holder is a member on every day its held row is in force ---------------------------------------
for (const [way, send] of Object.entries(WAYS)) {
  test(`invariant 1 (${way}): ending a holder's own row while a row it holds runs on is refused`, () => {
    const { deps, companies } = groupFile(3);
    const [P, A, S] = companies;
    const g = makeGroup(deps, [P, A, S], 'kz-g');
    mset(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-01-01', idempotencyKey: 's-a' });
    // A leaves at the end of 2025; its 20 percent in S runs on: refused, the judge sees the held row.
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: A, validTo: '2025-12-31', idempotencyKey: 'a-end' }), HOLDER, 'holder narrowed');
    // The parent ends its own row while it holds A and S: refused the same way (the critic's P/M case).
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: P, validTo: '2025-12-31', idempotencyKey: 'p-end' }), HOLDER, 'parent narrowed');
    // A held row written for days its holder is out: refused from the held side as well.
    mset(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-01-01', validTo: '2025-12-31', idempotencyKey: 's-a-end' });
    mset(deps, { groupId: g, companyWorkspaceId: A, validTo: '2025-12-31', idempotencyKey: 'a-end-ok' });
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2026-01-01', idempotencyKey: 's-a-26' }), HOLDER, 'holder out');
  });
}

// --- 2. on every day any company is a member, the parent is one ---------------------------------------------
for (const [way, send] of Object.entries(WAYS)) {
  test(`invariant 2 (${way}): two companies holding each other never keep a group without its parent`, () => {
    const { deps, companies } = groupFile(3);
    const [P, A, B] = companies;
    const g = makeGroup(deps, [P, A, B], 'kz-g');
    mset(deps, { groupId: g, companyWorkspaceId: A, holderCompanyId: B, capitalShareBp: 3000, validFrom: '2025-01-01', idempotencyKey: 'a-b' });
    mset(deps, { groupId: g, companyWorkspaceId: B, holderCompanyId: A, capitalShareBp: 3000, validFrom: '2025-01-01', idempotencyKey: 'b-a' });
    mset(deps, { groupId: g, companyWorkspaceId: A, validTo: '2025-06-30', idempotencyKey: 'a-p-end' });
    mset(deps, { groupId: g, companyWorkspaceId: B, validTo: '2025-06-30', idempotencyKey: 'b-p-end' });
    // Every held row's holder stays a member (A and B hold each other); only the parent rule refuses this.
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: P, validTo: '2025-06-30', idempotencyKey: 'p-end' }), HOLDER, 'parent ends under a cycle');
  });
}

// --- 3. a company is in at most one group on any day -------------------------------------------------------
test('invariant 3 (group_set and group_member_set): a company is in one group per day, both sides judged', () => {
  const { deps, companies } = groupFile(4);
  const [P1, M, P2, P3] = companies;
  const g1 = makeGroup(deps, [P1, M], 'kz-g1');
  mset(deps, { groupId: g1, companyWorkspaceId: M, validTo: '2025-06-30', idempotencyKey: 'm-end' });
  // group_set: M founds or joins a group on its last day in group 1.
  refuses(deps, () => found(deps, { parentCompanyId: P2, members: [M], validFrom: '2025-06-30', idempotencyKey: 'early' }), IN_GROUP, 'bootstrap overlap');
  refuses(deps, () => found(deps, { parentCompanyId: M, validFrom: '2025-06-30', idempotencyKey: 'early-own' }), IN_GROUP, 'bootstrap own group overlap');
  const g2 = found(deps, { parentCompanyId: P2, members: [M], validFrom: '2025-07-01', idempotencyKey: 'g2' });
  assert.equal(g2.ok, true, JSON.stringify(g2));
  // group_member_set from group 1's side: stretching M back into group 1 over its group-2 days.
  refuses(deps, () => WAYS.mcp(deps, { groupId: g1, companyWorkspaceId: M, validTo: '2025-07-01', idempotencyKey: 'stretch' }), IN_GROUP, 'stretch into group 2');
  // group_member_set from a third group's side.
  const g3 = makeGroup(deps, [P3], 'kz-g3');
  refuses(deps, () => WAYS.rest(deps, { groupId: g3, companyWorkspaceId: M, validFrom: '2026-01-01', idempotencyKey: 'j' }), IN_GROUP, 'join while in group 2');
});

// --- 4. the capital shares in one company sum to at most 100 percent per day ----------------------------------
for (const [way, send] of Object.entries(WAYS)) {
  test(`invariant 4 (${way}): the capital shares in force in one company never pass 100 percent on any day`, () => {
    const { deps, companies } = groupFile(3);
    const [P, A, S] = companies;
    const g = makeGroup(deps, [P, A, S], 'kz-g');
    mset(deps, { groupId: g, companyWorkspaceId: S, capitalShareBp: 6000, validFrom: '2025-01-01', validTo: '2025-12-31', idempotencyKey: 'p25' });
    mset(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 5000, validFrom: '2026-01-01', idempotencyKey: 'a26' });
    // Extending the parent's 60 percent into 2026 meets A's 50 percent there.
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: S, capitalShareBp: 6000, validFrom: '2025-01-01', validTo: '2026-01-01', idempotencyKey: 'p-long' }), SHARE, 'extension over 100');
    // A's row moved back into 2025 meets the parent's 60 percent.
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 5000, validFrom: '2025-12-31', idempotencyKey: 'a-early' }), SHARE, 'start over 100');
    assert.equal(send(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 4000, validFrom: '2025-12-31', idempotencyKey: 'a-early-ok' }).ok, true, 'exactly 100 is fine');
  });
}

// --- 5. a company holds itself only as the parent's own membership row ---------------------------------------
for (const [way, send] of Object.entries(WAYS)) {
  test(`invariant 5 (${way}): no company holds itself; the parent keeps its own membership row`, () => {
    const { deps, companies } = groupFile(2);
    const [P, S] = companies;
    const g = makeGroup(deps, [P, S], 'kz-g');
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: S, capitalShareBp: 1000, validFrom: '2025-01-01', idempotencyKey: 'self' }), HOLDER, 'self-holding');
    refuses(deps, () => send(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: S, validFrom: '2025-01-01', idempotencyKey: 'self-no-share' }), HOLDER, 'self-holding without a share');
    assert.equal(send(deps, { groupId: g, companyWorkspaceId: P, holderCompanyId: P, validFrom: '2025-01-01', idempotencyKey: 'p' }).ok, true, "the parent's own row");
  });
}

// --- every group write verb is judged ---------------------------------------------------------------------------
/**
 * One violating call per group write verb, each refused by the judge with nothing written. The list is
 * held to the registry: a new group write verb fails here until it has a case, and its case only passes
 * when its write goes through `appendHistory` (the judge).
 */
const WRITE_CASES = {
  group_set: () => {
    const { deps, companies } = groupFile(3);
    const [P1, M, P2] = companies;
    makeGroup(deps, [P1, M], 'kz-g1');
    return { deps, run: () => found(deps, { parentCompanyId: P2, members: [M], idempotencyKey: 'g2' }), expected: IN_GROUP };
  },
  group_member_set: () => {
    const { deps, companies } = groupFile(2);
    const [P, M] = companies;
    const g = makeGroup(deps, [P, M], 'kz-g');
    return { deps, run: () => WAYS.mcp(deps, { groupId: g, companyWorkspaceId: P, validTo: '2025-06-30', idempotencyKey: 'p-end' }), expected: HOLDER };
  },
};

/**
 * A46 K2: the group writes that write no `group_history` row (each its own append-only group table, written only by
 * the port). Named here so a new structural verb still fails above until it has a case; the structure test below
 * holds the port as the only `group_history` writer, so none of these can write it unjudged.
 */
const NO_HISTORY_WRITE = {
  group_setting_set: 'group_setting (a group key)',
  group_grant_set: 'group_grant (a right)',
  group_chart_set: 'group_account (the first Konzern chart)',
  group_account_set: 'group_account (one Konzern account)',
  account_mapping_set: 'account_mapping (one mapping version)',
  group_rate_set: 'group_rate (one group rate version)',
  ic_partner_set: 'ic_partner (one partner row version)',
};

test('every group write verb in the registry is judged by validateGroupHistory (a new one fails here until it is)', () => {
  const writes = ACTIONS.filter((a) => a.kind === 'write' && GROUP_VERB_IDS[a.name] !== undefined && !(a.name in NO_HISTORY_WRITE)).map((a) => a.name).sort();
  assert.ok(writes.length >= 2, 'the registry lists the group writes');
  assert.deepEqual(writes, Object.keys(WRITE_CASES).sort(), 'every group write verb has a violating case here');
  for (const verb of writes) {
    const { deps, run, expected } = WRITE_CASES[verb]();
    refuses(deps, run, expected, verb);
  }
});

/** Every `.ts` file under `dir`. */
function tsFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? tsFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

test('structure: the port holds the only group_history write, and it asks validateGroupHistory before it', () => {
  const root = new URL('../../src/', import.meta.url).pathname;
  const writers = tsFiles(root).filter((f) => /INSERT\s+INTO\s+group_history\b/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(writers.map((f) => f.slice(root.length)), ['core/group/port.ts'], 'one file writes group_history');
  const port = readFileSync(join(root, 'core/group/port.ts'), 'utf8');
  assert.equal(port.match(/INSERT\s+INTO\s+group_history\b/gi).length, 1, 'one statement writes group_history');
  const body = port.slice(port.indexOf('    appendHistory(groupId, parentCompanyId, rows) {'));
  const judged = body.indexOf('validateGroupHistory(');
  const refused = body.indexOf('if (refused !== undefined) return refused;');
  const insert = body.search(/INSERT\s+INTO\s+group_history/i);
  assert.ok(judged > 0 && refused > judged && insert > refused, 'appendHistory judges, returns a refusal, then inserts');
  // No other port function writes history: the port's keys name history only as the read and the judged append.
  const { deps } = groupFile(1);
  assert.deepEqual(Object.keys(bindPort(deps.store)).filter((k) => /history/i.test(k)).sort(), ['appendHistory', 'companyHistoryOutside', 'history']);
});

// --- the critic's case, end to end ------------------------------------------------------------------------------
test('critic r4: P cannot end while M stays held by P, so group 1 is never M alone without its parent', () => {
  const { deps, companies } = groupFile(3);
  const [P, M, N] = companies;
  const g1 = makeGroup(deps, [P, M], 'kz-g1');
  refuses(deps, () => WAYS.mcp(deps, { groupId: g1, companyWorkspaceId: P, validTo: '2025-06-30', idempotencyKey: 'p-end' }), HOLDER, 'P ends first');
  // So P cannot found group 2 from 01.07.2025 while M stays in group 1 under it.
  refuses(deps, () => found(deps, { parentCompanyId: P, members: [N], validFrom: '2025-07-01', idempotencyKey: 'g2' }), IN_GROUP, 'P still in group 1');
  const cols = call(deps, 'group_report', { groupId: g1, periodStart: '2025-07-01', periodEnd: '2025-12-31' }).columns.map((c) => c.company);
  assert.ok(cols.includes(P) && cols.includes(M), 'group 1 keeps its parent beside M');
});

// --- r4 LOW: a real calendar day ----------------------------------------------------------------------------------
test('r4 LOW: group_set refuses a validFrom that is no calendar day, as group_member_set does', () => {
  const { deps, companies } = groupFile(2);
  refuses(deps, () => found(deps, { parentCompanyId: companies[0], validFrom: '2026-02-31', idempotencyKey: 'feb31' }), { ok: false, error: 'invalid_input', field: 'validFrom' }, 'bootstrap 31 February');
  const g = makeGroup(deps, companies, 'kz-g');
  refuses(deps, () => WAYS.mcp(deps, { groupId: g, companyWorkspaceId: companies[1], validFrom: '2025-02-29', idempotencyKey: 'feb29' }), { ok: false, error: 'invalid_input', field: 'validFrom' }, 'member 29 February 2025');
  const leap = groupFile(1);
  assert.equal(found(leap.deps, { parentCompanyId: leap.companies[0], validFrom: '2024-02-29', idempotencyKey: 'leap' }).ok, true, 'a leap day is a day');
});
