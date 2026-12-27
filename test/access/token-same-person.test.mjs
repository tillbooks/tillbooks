// D264 critic (re-check MAJOR 1): a personal API token is the SAME PERSON as its minter for every
// "another person must" rule. Before `samePerson`, a member raised a requisition through their token
// and approved it in person, past `requisitions.self_approve = forbidden`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor, resolveServedRequest } from '../../dist/api/session.js';
import { memberFor, principalOf, samePerson } from '../../dist/core/access/capability.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

// Verwaltung unit 2: the local agent seat is governed and never writes access on a provisioned book (person_only); the
// local owner here is the studio seat, the file holder in person.
const localOwnerDeps = () => ({ ...freshDeps(), actor: 'studio' });

const SERVED = { enabled: true, headerName: 'till-authenticated-subject' };
const call = (deps, name, input) => getAction(name).run(deps, input);

function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** alice, an owner seated through the served door, and her token's own seat. */
function world() {
  const deps = localOwnerDeps();
  const ws = mintWorkspace(deps);
  const inv = call(deps, 'invite_member', { workspaceId: ws.workspaceId, email: 'alice@muster.ch', role: 'owner', idempotencyKey: 'i' });
  assert.equal(call(served(deps, 'alice@muster.ch'), 'accept_invite', { token: inv.token }).ok, true);
  const alice = served(deps, 'alice@muster.ch');
  const minted = call(alice, 'mint_api_token', { workspaceId: ws.workspaceId, label: 'Agent', idempotencyKey: 'm' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const door = resolveServedRequest(deps.store, { authorization: `Bearer ${minted.token}` }, SERVED);
  assert.equal(door.refused, undefined, JSON.stringify(door));
  const token = { ...deps, actor: door.actor, subject: door.subject, identitySource: door.identitySource };
  return { deps, ...ws, alice, token, tokenId: minted.id };
}

test('principalOf: a token is its minter (revoked too); everyone else is themselves', () => {
  const { deps, workspaceId, alice, token, tokenId } = world();
  assert.equal(principalOf(deps.store, workspaceId, token.actor), principalOf(deps.store, workspaceId, alice.actor));
  assert.match(principalOf(deps.store, workspaceId, token.actor), /^user:/);
  assert.equal(samePerson(deps.store, workspaceId, token.actor, alice.actor), true);
  assert.equal(samePerson(deps.store, workspaceId, 'studio', alice.actor), false);
  assert.equal(samePerson(deps.store, workspaceId, null, null), false);
  assert.equal(call(alice, 'revoke_api_token', { workspaceId, tokenId }).ok, true);
  assert.equal(samePerson(deps.store, workspaceId, token.actor, alice.actor), true, 'who it was does not lapse');
});

test('requisitions: raised through her token, alice cannot approve it in person', () => {
  const { workspaceId, alice, token } = world();
  assert.equal(call(alice, 'settings_set', { workspaceId, key: 'requisitions.self_approve', value: 'forbidden', idempotencyKey: 's' }).ok, true);
  const lines = [{ description: 'Laptop', qtyMilli: 1000, estimatedUnitCostRappen: 500000 }];
  const up = call(token, 'requisition_upsert', { workspaceId, neededBy: '2026-12-31', lines, idempotencyKey: 'u1' });
  assert.equal(up.ok, true, JSON.stringify(up));
  const id = up.requisition?.id ?? up.requisitionId;
  assert.equal(call(token, 'requisition_submit', { workspaceId, requisitionId: id, idempotencyKey: 's1' }).ok, true);
  const approved = call(alice, 'requisition_approve', { workspaceId, requisitionId: id, idempotencyKey: 'a1' });
  assert.equal(approved.ok, false, JSON.stringify(approved));
  assert.equal(approved.error, 'self_approval');
});

test('vendor bills: drafted through her token, alice is the drafter and cannot approve it', () => {
  const { deps, workspaceId, alice, token } = world();
  const ctl = { ...deps, actor: alice.actor, subject: alice.subject, identitySource: alice.identitySource };
  call(ctl, 'vat_seed_defaults', { workspaceId });
  const vendor = call(ctl, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'v' });
  assert.equal(vendor.ok, true, JSON.stringify(vendor));
  const acc = deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(workspaceId).id;
  const bill = call(token, 'create_vendor_bill', {
    workspaceId, taxCode: 'none', vendorId: vendor.contact.id, billDate: '2026-07-10', amountMinor: 100000, amountIsGross: false, expenseAccountId: acc, idempotencyKey: 'b',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const approved = call(alice, 'approve_vendor_bill', { workspaceId, vendorBillId: bill.vendorBillId, idempotencyKey: 'ap' });
  assert.equal(approved.ok, false, JSON.stringify(approved));
  assert.equal(approved.error, 'approval_by_drafter');
});

test('a token runs none of the member and role verbs, and sees only its own workspace', () => {
  const { deps, workspaceId, alice, token } = world();
  const bob = call(deps, 'invite_member', { workspaceId, email: 'bob@muster.ch', role: 'bookkeeper', idempotencyKey: 'ib' });
  assert.equal(call(served(deps, 'bob@muster.ch'), 'accept_invite', { token: bob.token }).ok, true);
  const bobId = deps.store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?").get(workspaceId, served(deps, 'bob@muster.ch').actor).id;
  for (const [verb, input] of [
    ['set_role', { memberId: bobId, role: 'viewer' }],
    ['revoke_member', { memberId: bobId }],
    ['archive_role', { roleId: 'bookkeeper', idempotencyKey: 'ar' }],
  ]) {
    const r = call(token, verb, { workspaceId, ...input });
    assert.equal(r.ok, false, `${verb}: ${JSON.stringify(r)}`);
  }
  assert.equal(deps.store.db.prepare('SELECT role FROM workspace_member WHERE id = ?').get(bobId).role, 'bookkeeper');

  const other = mintWorkspace(deps, 'Zweite AG', 'ws-2').workspaceId;
  const inv2 = call(deps, 'invite_member', { workspaceId: other, email: 'alice@muster.ch', role: 'owner', idempotencyKey: 'i2' });
  assert.equal(call(alice, 'accept_invite', { token: inv2.token }).ok, true);
  const seen = call(token, 'list_workspaces', {});
  assert.equal(seen.ok, true, JSON.stringify(seen));
  assert.deepEqual(seen.workspaces.map((w) => w.workspaceId), [workspaceId], 'a token sees its own workspace and no other');
});

test('a backup and its restore never carry a token (identity table)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'till-tokbk-'));
  try {
    const w = world();
    const deps = { ...w.deps, backupDir: join(dir, 'b') };
    const bk = call(deps, 'create_backup', { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.equal(bk.ok, true, JSON.stringify(bk));
    const rs = call({ ...deps, actor: 'studio' }, 'restore_backup', { source: bk.artifactRef, confirmed: true, idempotencyKey: 'rs', newWorkspaceName: 'Kopie' });
    assert.equal(rs.ok, true, JSON.stringify(rs));
    assert.deepEqual(
      deps.store.db.prepare('SELECT workspace_id FROM api_token').all().map((r) => r.workspace_id),
      [w.workspaceId],
      'the restore copied a token into the new workspace',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// D264 critic r2, MAJOR 1: the first owner is seated LOCALLY (actor `studio`, not `member:<uid>`). Her
// token is still her: the person is resolved through user.actor_id, as memberFor does.
test('a locally seated owner (studio) and her token are one person: she cannot approve what it drafted', () => {
  const deps = localOwnerDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps);
  const inv = call(deps, 'invite_member', { workspaceId, email: 'owner@muster.ch', role: 'owner', idempotencyKey: 'i' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const minted = call(deps, 'mint_api_token', { workspaceId, label: 'Agent', idempotencyKey: 'm' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const door = resolveServedRequest(deps.store, { authorization: `Bearer ${minted.token}` }, SERVED);
  assert.equal(door.refused, undefined, JSON.stringify(door));
  const token = { ...deps, actor: door.actor, subject: door.subject, identitySource: door.identitySource };
  assert.equal(samePerson(deps.store, workspaceId, token.actor, 'studio'), true);
  call(deps, 'vat_seed_defaults', { workspaceId });
  const vendor = call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'v' });
  const acc = deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(workspaceId).id;
  const bill = call(token, 'create_vendor_bill', {
    workspaceId, taxCode: 'none', vendorId: vendor.contact.id, billDate: '2026-07-10', amountMinor: 100000, amountIsGross: false, expenseAccountId: acc, idempotencyKey: 'b',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const approved = call(deps, 'approve_vendor_bill', { workspaceId, vendorBillId: bill.vendorBillId, idempotencyKey: 'ap' });
  assert.equal(approved.error, 'approval_by_drafter', JSON.stringify(approved));
});

// D264 critic r2, MAJOR 2: time.four_eyes. Neither way round may alice approve her own hours.
test('time four eyes: alice and her token cannot approve each other\'s hours', () => {
  const { deps, workspaceId, alice, token } = world();
  deps.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(workspaceId, 'time.four_eyes', JSON.stringify('on'), '2026-07-16T09:00:00.000Z', 'owner');
  const contact = call(alice, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde AG', idempotencyKey: 'c' });
  const project = call(alice, 'project_create', { workspaceId, name: 'Umbau', code: 'P-1', contactId: contact.contact.id, idempotencyKey: 'p' });
  assert.equal(project.ok, true, JSON.stringify(project));
  assert.equal(call(alice, 'rate_card_upsert', { workspaceId, scope: 'default', rateMinor: 10000, validFrom: '2026-01-01', idempotencyKey: 'r' }).ok, true);
  const logAs = (seat, userId, key, day) => {
    const r = call(seat, 'time_log', { workspaceId, userId, projectId: project.project.id, startedAt: `2026-07-${day}T09:00:00.000Z`, minutes: 60, idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.entry.id;
  };
  const byToken = logAs(token, token.actor, 't1', '10');
  const byAlice = logAs(alice, alice.actor, 'a1', '11');
  assert.equal(call(token, 'time_submit', { workspaceId, period: '2026-07', idempotencyKey: 'ts' }).ok, true);
  assert.equal(call(alice, 'time_submit', { workspaceId, period: '2026-07', idempotencyKey: 'as' }).ok, true);
  assert.equal(call(alice, 'time_approve', { workspaceId, entryIds: [byToken], idempotencyKey: 'x1' }).error, 'self_approval');
  assert.equal(call(token, 'time_approve', { workspaceId, entryIds: [byAlice], idempotencyKey: 'x2' }).error, 'self_approval');
});

// Critic r3 MINOR: a restore copies a bill's `created_by = token:<id>` but never the token row. The
// token's minter is still the drafter in the restored copy.
test('restored copy: the owner still cannot approve the bill her token drafted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-tok-restore-'));
  try {
    const deps = localOwnerDeps();
    deps.actor = 'studio';
    deps.backupDir = join(dir, 'b');
    const { workspaceId } = mintWorkspace(deps);
    call(deps, 'invite_member', { workspaceId, email: 'o@muster.ch', role: 'owner', idempotencyKey: 'i' });
    const minted = call(deps, 'mint_api_token', { workspaceId, label: 'A', idempotencyKey: 'm' });
    const door = resolveServedRequest(deps.store, { authorization: `Bearer ${minted.token}` }, SERVED);
    const token = { ...deps, actor: door.actor, subject: door.subject, identitySource: door.identitySource };
    call(deps, 'vat_seed_defaults', { workspaceId });
    const vendor = call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'L GmbH', idempotencyKey: 'v' });
    const acc = deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(workspaceId).id;
    const bill = call(token, 'create_vendor_bill', {
      workspaceId, taxCode: 'none', vendorId: vendor.contact.id, billDate: '2026-07-10', amountMinor: 100000, amountIsGross: false, expenseAccountId: acc, idempotencyKey: 'b',
    });
    assert.equal(bill.ok, true, JSON.stringify(bill));
    const bk = call(deps, 'create_backup', { workspaceId, idempotencyKey: 'bk' });
    assert.equal(bk.ok, true, JSON.stringify(bk));
    const rs = call(deps, 'restore_backup', { source: bk.artifactRef, confirmed: true, idempotencyKey: 'rs', newWorkspaceName: 'Kopie' });
    assert.equal(rs.ok, true, JSON.stringify(rs));
    const ws2 = rs.workspaceId ?? rs.workspace?.workspaceId ?? rs.newWorkspaceId;
    const copy = deps.store.db.prepare('SELECT id FROM vendor_bill WHERE workspace_id = ?').get(ws2);
    const approved = call(deps, 'approve_vendor_bill', { workspaceId: ws2, vendorBillId: copy.id, idempotencyKey: 'ap' });
    assert.equal(approved.error, 'approval_by_drafter', JSON.stringify(approved).slice(0, 200));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Critic r4 MINOR: a time entry stores the person's USER id; in a restored copy (no member rows yet)
// that id must still be the approver's own person.
test('restored copy: time four eyes still knows the owner by her user id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-time-restore-'));
  try {
    const deps = localOwnerDeps();
    deps.actor = 'studio';
    deps.backupDir = join(dir, 'b');
    const { workspaceId } = mintWorkspace(deps);
    call(deps, 'invite_member', { workspaceId, email: 'o@muster.ch', role: 'owner', idempotencyKey: 'i' });
    const me = memberFor(deps.store, workspaceId, 'studio');
    deps.store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, 'time.four_eyes', JSON.stringify('on'), '2026-07-16T09:00:00.000Z', 'owner');
    const contact = call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde AG', idempotencyKey: 'c' });
    const project = call(deps, 'project_create', { workspaceId, name: 'Umbau', code: 'P-1', contactId: contact.contact.id, idempotencyKey: 'p' });
    assert.equal(call(deps, 'rate_card_upsert', { workspaceId, scope: 'default', rateMinor: 10000, validFrom: '2026-01-01', idempotencyKey: 'r' }).ok, true);
    const e = call(deps, 'time_log', { workspaceId, userId: me.userId, projectId: project.project.id, startedAt: '2026-07-10T09:00:00.000Z', minutes: 60, idempotencyKey: 'l' });
    assert.equal(e.ok, true, JSON.stringify(e));
    assert.equal(call(deps, 'time_submit', { workspaceId, period: '2026-07', idempotencyKey: 's' }).ok, true);
    assert.equal(call(deps, 'time_approve', { workspaceId, entryIds: [e.entry.id], idempotencyKey: 'x0' }).error, 'self_approval');
    const bk = call(deps, 'create_backup', { workspaceId, idempotencyKey: 'bk' });
    const rs = call(deps, 'restore_backup', { source: bk.artifactRef, confirmed: true, idempotencyKey: 'rs', newWorkspaceName: 'Kopie' });
    assert.equal(rs.ok, true, JSON.stringify(rs));
    const ws2 = rs.workspaceId ?? rs.workspace?.workspaceId ?? rs.newWorkspaceId;
    const copy = deps.store.db.prepare('SELECT id FROM time_entry WHERE workspace_id = ?').get(ws2);
    const approved = call(deps, 'time_approve', { workspaceId: ws2, entryIds: [copy.id], idempotencyKey: 'x1' });
    assert.equal(approved.error, 'self_approval', JSON.stringify(approved).slice(0, 200));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
