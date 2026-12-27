// @ts-nocheck
// A46 K1, critic r2 finding 2 and r3 LOW 3 (19.12.2026), the existence-oracle CLASS: every company or group
// id a group verb takes goes through one resolver (`src/core/group/resolve.ts`), which reads ONE declaration,
// `GROUP_VERB_IDS` (`src/api/group-actions.ts`). This test proves the resolver for every declared field (an
// unknown id and a hidden id give byte-identical answers and write no row), and holds the declaration and
// the registry schemas to each other both ways: every schema field that looks like an id (by name,
// `*WorkspaceId`, `*CompanyId`, `groupId`, or by a "company id" / "group id" description on the field or its
// items) must be declared, and every declared field must be in the schema. A new id field fails one way or
// the other, never silently. Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { GROUP_VERB_IDS } from '../../dist/api/group-actions.js';
import { GROUP_TABLES } from '../../dist/core/group/schema.js';
import { call, groupFile, makeGroup, seatPerson, grant } from './fixture.mjs';

const ID_NAME = /(WorkspaceId|CompanyId)$|^groupId$/;
const ID_TEXT = /\b(company|group) id\b/i;
const GROUP_VERB_NAME = /^(group|ic)_/;
/**
 * A46 K2: verbs named `ic_` that are COMPANY verbs (a `ctxAction` in the company's own seat, its tenant the
 * house's `workspaceId`), not group verbs: the receiver's own VAT map (US-A46.91). They take no group door.
 */
const COMPANY_IC_VERBS = new Set(['ic_vat_map_set', 'ic_vat_map_list', 'ic_document_send', 'ic_document_take', 'ic_document_reject', 'ic_mirror_status', 'ic_document_get']);
const GROUP_VERB = { test: (name) => GROUP_VERB_NAME.test(name) && !COMPANY_IC_VERBS.has(name) };

/** Every schema field of every group verb that LOOKS like an id (the old walk, now only the cross-check). */
function idLookingFields(actions = ACTIONS) {
  const out = [];
  for (const a of actions) {
    if (!GROUP_VERB.test(a.name)) continue;
    for (const [field, schema] of Object.entries(a.inputSchema?.properties ?? {})) {
      const text = `${schema?.description ?? ''} ${schema?.items?.description ?? ''}`;
      if (ID_NAME.test(field) || ID_TEXT.test(text)) out.push(`${a.name}.${field}`);
    }
  }
  return out;
}

/** Every group verb and its id fields, read from the ONE declaration the resolver reads. */
export function groupIdFields(actions = ACTIONS) {
  const out = [];
  for (const a of actions) {
    if (!GROUP_VERB.test(a.name)) continue;
    const props = a.inputSchema?.properties ?? {};
    for (const [field, spec] of Object.entries(GROUP_VERB_IDS[a.name] ?? {})) {
      out.push({ verb: a.name, field, kind: spec.kind, array: props[field]?.type === 'array' });
    }
  }
  return out;
}

test('LOW 3: the declaration and the schemas agree both ways, for every group verb', () => {
  const verbs = ACTIONS.filter((a) => GROUP_VERB.test(a.name)).map((a) => a.name);
  for (const v of ['group_set', 'group_member_set', 'group_get', 'group_history', 'group_report']) assert.ok(verbs.includes(v), `${v} not in the registry`);
  for (const v of verbs) assert.ok(GROUP_VERB_IDS[v] !== undefined, `group verb ${v} has no entry in GROUP_VERB_IDS`);
  const declared = groupIdFields().map((f) => `${f.verb}.${f.field}`);
  for (const f of idLookingFields()) assert.ok(declared.includes(f), `${f} looks like an id but is not declared in GROUP_VERB_IDS`);
  for (const a of ACTIONS.filter((x) => GROUP_VERB.test(x.name))) {
    for (const field of Object.keys(GROUP_VERB_IDS[a.name] ?? {})) {
      assert.ok(field in (a.inputSchema?.properties ?? {}), `${a.name}.${field} is declared but not in the schema`);
    }
  }
  for (const n of ['group_set.parentCompanyId', 'group_set.members', 'group_member_set.groupId', 'group_member_set.companyWorkspaceId', 'group_member_set.holderCompanyId']) {
    assert.ok(declared.includes(n), `${n} not declared`);
  }
  // The house's own workspaceId, which a group verb never reads, is neither declared nor id-looking here.
  assert.equal([...declared, ...idLookingFields()].some((n) => n.endsWith('.workspaceId')), false);
  // The cross-check bites: a field named like an id, or described as one, that nobody declared.
  const fake = [{ name: 'group_member_set', inputSchema: { properties: { ownerCompanyId: { type: 'string' }, other: { type: 'string', description: 'A company id of this instance.' } } } }];
  assert.deepEqual(idLookingFields(fake), ['group_member_set.ownerCompanyId', 'group_member_set.other']);
});

const membersOnlyRole = (deps, company) => {
  const role = call({ ...deps, actor: 'studio' }, 'define_role', { workspaceId: company, name: 'Nur Mitglieder', capabilities: ['manage_members'], idempotencyKey: `kz-role-${company}` });
  assert.equal(role.ok, true, JSON.stringify(role));
  return role.roleId;
};

/** Every row count a refused call must leave alone: the group tables and the company tables a verb may touch. */
function counts(deps) {
  const tables = [...GROUP_TABLES, 'audit_log', 'journal_entry', 'workspace'];
  return Object.fromEntries(tables.map((t) => [t, deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
}

function world() {
  const { deps, companies } = groupFile(5);
  const [P, S, X, Y, Z] = companies;
  const g = makeGroup(deps, [P, S, X], 'kz-g');
  const other = makeGroup(deps, [Y], 'kz-other');
  // p-ute manages S's members but may not read its books: the report's door hides S from it. It holds both
  // group rights in g and none in `other`. X and Z are unprovisioned (a local seat manages and reads them).
  seatPerson(deps, S, 'p-ute', 'ute@muster-holding.ch', membersOnlyRole(deps, S));
  grant(deps, g, 'p-ute', 'group.view');
  grant(deps, g, 'p-ute', 'group.managers');
  return { deps, P, S, X, Z, g, other };
}

/** A valid input per group verb, for p-ute. A new group verb needs one here, or this test fails by name. */
function baseInput(verb, w, n) {
  const key = `res-${verb}-${n}`;
  switch (verb) {
    case 'group_set':
      return { name: 'Muster Gruppe Zwei', parentCompanyId: w.Z, members: [], idempotencyKey: key };
    case 'group_member_set':
      return { groupId: w.g, companyWorkspaceId: w.X, holderCompanyId: w.P, capitalShareBp: 100, validFrom: '2025-01-01', idempotencyKey: key };
    case 'group_get':
      return { groupId: w.g, asOf: '2026-03-31' };
    case 'group_history':
      return { groupId: w.g };
    case 'group_search':
      return { groupId: w.g, q: 'Muster' };
    case 'group_open_items':
    case 'ic_diff_report':
      return { groupId: w.g, asOf: '2026-03-31' };
    case 'group_report':
      return { groupId: w.g, periodStart: '2026-01-01', periodEnd: '2026-12-31' };
    // A46 K2.
    case 'group_setting_set':
      return { groupId: w.g, key: 'group.depth', value: 'view', idempotencyKey: key };
    case 'group_grant_set':
      return { groupId: w.g, seat: 'p-xaver', right: 'group.managers', idempotencyKey: key };
    case 'group_chart_set':
      return { groupId: w.g, source: 'member', fromCompanyId: w.X, idempotencyKey: key };
    case 'group_account_set':
      return { groupId: w.g, number: '1140', nameDe: 'Forderungen Konzern', type: 'asset', idempotencyKey: key };
    case 'account_mapping_set':
      return { groupId: w.g, companyWorkspaceId: w.X, accountNumber: '1020', excluded: true, idempotencyKey: key };
    case 'group_check':
      return { groupId: w.g };
    case 'group_rate_set':
      return { groupId: w.g, baseCurrency: 'EUR', asOf: '2026-03-01', rate: '0.94', idempotencyKey: key };
    case 'ic_partner_set':
      return { groupId: w.g, companyWorkspaceId: w.X, partnerCompanyId: w.P, idempotencyKey: key };
    default:
      return undefined;
  }
}

test('every id field of every group verb: an unknown id and a hidden id answer byte-identically and write nothing', () => {
  const w = world();
  const ute = { ...w.deps, actor: 'p-ute' };
  const fields = groupIdFields();
  let n = 0;
  for (const { verb, field, kind, array } of fields) {
    const base = baseInput(verb, w, n);
    assert.ok(base !== undefined, `group verb ${verb} has an id field (${field}) but no base input in this test: add one`);
    const hiddenId = kind === 'group' ? w.other : w.S;
    const unknownId = kind === 'group' ? 'grp-does-not-exist' : 'ws-does-not-exist';
    const asField = (id) => (array ? [id] : id);
    n += 1;
    const before = counts(w.deps);
    const unknown = call(ute, verb, { ...baseInput(verb, w, n), [field]: asField(unknownId) });
    n += 1;
    const hidden = call(ute, verb, { ...baseInput(verb, w, n), [field]: asField(hiddenId) });
    const where = `${verb}.${field}`;
    assert.equal(JSON.stringify(unknown), JSON.stringify(hidden), `${where}: an unknown and a hidden id answer differently`);
    assert.deepEqual(unknown, { ok: false, error: 'permission_denied' }, `${where}: not the one refusal: ${JSON.stringify(unknown)}`);
    assert.deepEqual(counts(w.deps), before, `${where}: a refused id wrote a row`);
  }
  assert.ok(n >= 2 * 6, 'the walk covered the id fields');
  // Sanity: the base inputs themselves pass the door, so each refusal above came from the field under test.
  for (const verb of new Set(fields.map((f) => f.verb))) {
    const r = call(ute, verb, baseInput(verb, w, 'ok'));
    assert.notEqual(r.error, 'permission_denied', `${verb}: the base input is refused at the door: ${JSON.stringify(r)}`);
  }
});

test('the holder check runs only after the resolver: a holder outside the group the caller cannot see is permission_denied', () => {
  const w = world();
  const ute = { ...w.deps, actor: 'p-ute' };
  // A holder outside g that p-ute cannot see (here: no such company) gets the one refusal, never invalid_input.
  const outside = call(ute, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, holderCompanyId: 'ws-does-not-exist', capitalShareBp: 100, idempotencyKey: 'h1' });
  assert.deepEqual(outside, { ok: false, error: 'permission_denied' });
  // A holder p-ute may see but which is not in g answers invalid_input, which reveals nothing it could not read.
  const visible = call(ute, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, holderCompanyId: w.Z, capitalShareBp: 100, idempotencyKey: 'h2' });
  assert.equal(visible.error, 'invalid_input');
  assert.equal(visible.field, 'holderCompanyId');
});
