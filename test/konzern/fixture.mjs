// A46 K1: the Konzern fixtures. Every company, person and amount is invented (Muster Holding AG as the
// parent, Muster Handel AG, Muster Service GmbH, Muster Immobilien AG, Muster Vertrieb GmbH).
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

export const call = (deps, name, input) => getAction(name).run(deps, input);

export const COMPANIES = ['Muster Holding AG', 'Muster Handel AG', 'Muster Service GmbH', 'Muster Immobilien AG', 'Muster Vertrieb GmbH'];

/** A file with `n` companies, each with one posted entry, as the local person (`studio`). */
export function groupFile(n = 5) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const companies = [];
  for (let i = 0; i < n; i += 1) {
    const ws = mintWorkspace(deps, COMPANIES[i], `kz-ws-${i}`);
    const posted = call(deps, 'post_entry', {
      workspaceId: ws.workspaceId,
      date: '2026-03-01',
      description: 'Büromaterial bar bezahlt',
      source: 'manual',
      idempotencyKey: `kz-post-${i}`,
      lines: [
        { account: ws.accId('6500'), debit: 1000 * (i + 1) },
        { account: ws.accId('1000'), credit: 1000 * (i + 1) },
      ],
    });
    if (!posted.ok) throw new Error(`fixture post failed: ${JSON.stringify(posted)}`);
    companies.push(ws.workspaceId);
  }
  return { deps, companies };
}

/** The local person creates the group over all `companies` (parent the first). */
export function makeGroup(deps, companies, key = 'kz-group') {
  const r = call({ ...deps, actor: 'studio' }, 'group_set', {
    name: 'Muster Gruppe',
    parentCompanyId: companies[0],
    members: companies.slice(1),
    idempotencyKey: key,
  });
  if (!r.ok) throw new Error(`group_set failed: ${JSON.stringify(r)}`);
  return r.groupId;
}

/**
 * Seat `actor` (a person, email `email`) as an active member of `company` with `role`, through today's
 * `invite_member` (which provisions the company), then accept it behind the access gate the way a redeemed
 * token does. `state` may be `suspended` or `expired`.
 */
export function seatPerson(deps, company, actor, email, role, state = 'active', key = `${company}-${actor}`) {
  const inv = call({ ...deps, actor: 'studio' }, 'invite_member', { workspaceId: company, email, role, idempotencyKey: `kz-inv-${key}` });
  if (!inv.ok) throw new Error(`invite failed: ${JSON.stringify(inv)}`);
  const db = fixtureDb(deps.store);
  db.prepare('UPDATE user SET actor_id = ? WHERE email = ?').run(actor, email);
  const user = deps.store.db.prepare('SELECT id FROM user WHERE email = ?').get(email);
  db.prepare("UPDATE workspace_member SET accepted_at = '2026-07-01T00:00:00.000Z' WHERE workspace_id = ? AND user_id = ?").run(company, user.id);
  if (state === 'suspended') {
    db.prepare("UPDATE workspace_member SET suspended_at = '2026-07-02T00:00:00.000Z' WHERE workspace_id = ? AND user_id = ?").run(company, user.id);
  }
  if (state === 'expired') {
    db.prepare("UPDATE workspace_member SET expires_on = '2026-07-02' WHERE workspace_id = ? AND user_id = ?").run(company, user.id);
  }
}

/** Grant a group right to a seat directly (the `group_grant_set` verb is owed; K1 tests seed the row). */
export function grant(deps, groupId, seat, right = 'group.view') {
  deps.store.db
    .prepare("INSERT INTO group_grant (group_id, seat, right_name, granted_by, at) VALUES (?, ?, ?, 'studio', '2026-07-16T00:00:00.000Z')")
    .run(groupId, seat, right);
}

export function auditRows(deps, company, entityKind = 'group') {
  return deps.store.db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? AND entity_kind = ?').all(company, entityKind);
}

export function groupAuditRows(deps, groupId) {
  return deps.store.db.prepare('SELECT * FROM group_audit WHERE group_id = ? ORDER BY seq').all(groupId);
}

export function journalCounts(deps, companies) {
  return companies.map((c) => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(c).n);
}
