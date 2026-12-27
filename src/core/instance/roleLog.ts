/**
 * M01 US-M01.47, .48: who writes at the instance level, and the one row of the role log every change leaves. A leaf
 * beside `./write.ts` (the transaction) and `./adminsList.ts` (the writer of `instance.admins`), which both log.
 */
import type { InstanceAdminRight } from './admin.js';
import type { InstanceEntry, UserRow } from './match.js';
import type { InstanceAdminBy, InstanceCaller } from './rights.js';
import { appendRoleChange, type RoleChangeRow } from './store.js';

/** Who writes, as every change row records it. */
export interface InstanceWriter {
  readonly fullAdmin: boolean;
  readonly adminBy: InstanceAdminBy;
  /** The two words `instance_setting_change.admin_by` stores; `rolesJson` carries the rest (US-M01.46). */
  readonly settingAdminBy: InstanceAdminRight;
  /** The roles the writer held, as a JSON list of ids; null for the file holder. */
  readonly rolesJson: string | null;
  /** `assignedBy` of an entry this writer gives. */
  readonly grantor: string;
  /** The writer's own identity; undefined for the file holder, whom no entry can name. */
  readonly user: UserRow | undefined;
}

/** One row of the role log, stamped with its writer. */
export function logRoleChange(
  c: InstanceCaller,
  w: InstanceWriter,
  change: { kind: RoleChangeRow['kind']; roleId: string; before: object | null; after: object | null; reason: string | null; at: string },
): string {
  const id = c.ids.next('irchg');
  appendRoleChange(c.store, {
    id,
    kind: change.kind,
    role_id: change.roleId,
    before_json: change.before === null ? null : JSON.stringify(change.before),
    after_json: change.after === null ? null : JSON.stringify(change.after),
    actor: c.actor,
    admin_by: w.adminBy,
    roles_json: w.rolesJson,
    reason: change.reason,
    at: change.at,
  });
  return id;
}

/** How the role log keeps an entry. */
export function entrySnapshot(e: InstanceEntry, assignedBy: string | null): object {
  return { id: e.id, home: e.home, by: e.by, value: e.value, kind: e.kind, until: e.until, assignedBy };
}
