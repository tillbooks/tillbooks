/**
 * What a restored company is called, and how a person tells the backups in the list apart (spec G04 item 19).
 *
 * A restore never writes over a company, it makes another one beside it. So the two need names a person can tell apart:
 * the proposed name is the company's own, with the day and the time the backup was made, in the company's time zone, and
 * a number behind it when a company of that name is already there. It is offered, never forced: a name the caller gives
 * stands, also one that is taken, and the answer says that it is.
 *
 * SECURITY. The backups of a computer name every company on it. A company's name, who made the backup and whether a name is
 * taken are told only about companies the caller may open (`listWorkspaces`, the same rule as the switcher), and who made a
 * backup only to who may ask `list_backups` in that company (the right, and no block on that action). A company that is not on this
 * install has no member list to ask: its name comes from the backup itself, for a person only, never for an agent.
 */

import type Database from 'better-sqlite3';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import { makeContext } from '../context.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { capabilityFor, isGovernedSeat } from '../access/capability.js';
import type { IdentitySource } from '../access/index.js';
import { listWorkspaces } from '../setup/workspace.js';
import type { WorkspaceSummary } from '../setup/workspace.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { momentIn, momentShown } from '../time/day.js';

export interface RestoreNameDeps {
  store: SqliteStore;
  actor: string;
  clock: Clock;
  ids: IdGen;
  identitySource?: IdentitySource | undefined;
}

export interface RestoreNames {
  /** The company as this caller may know it: its name today, or the one in the backup when it is not here; else null. */
  companyName(workspaceId: string, nameInBackup: unknown): string | null;
  /** The name a restore of this backup would get, null when the caller may not know the company. */
  proposed(workspaceId: string, nameInBackup: unknown, createdAt: string): string | null;
  taken(name: string): boolean;
  /** Who made it, and whether the schedule did; null for a caller who may not list that company's backups. */
  madeBy(workspaceId: string, source: string): { actor: string | null; bySchedule: boolean } | null;
}

const same = (a: string, b: string): boolean => a.trim().toLocaleLowerCase('de-CH') === b.trim().toLocaleLowerCase('de-CH');

export function restoreNames(deps: RestoreNameDeps): RestoreNames {
  const db: Database.Database = deps.store.db;
  const open = (listWorkspaces(deps, { includeArchived: true }) as unknown as { workspaces: WorkspaceSummary[] }).workspaces;
  const here = (id: string): boolean => db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(id) !== undefined;
  const taken = (name: string): boolean => open.some((w) => same(w.name, name));

  const companyName = (workspaceId: string, nameInBackup: unknown): string | null => {
    const mine = open.find((w) => w.workspaceId === workspaceId);
    if (mine !== undefined) return mine.name;
    if (here(workspaceId) || isGovernedSeat(deps.store, deps.actor)) return null;
    return typeof nameInBackup === 'string' && nameInBackup.trim().length > 0 ? nameInBackup : null;
  };

  return {
    companyName,
    taken,
    proposed(workspaceId, nameInBackup, createdAt) {
      const company = companyName(workspaceId, nameInBackup);
      if (company === null || Number.isNaN(Date.parse(createdAt))) return null;
      const known = open.some((w) => w.workspaceId === workspaceId);
      const when = known
        ? momentShown(makeContext(deps.store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids }), createdAt)
        : momentIn('Europe/Zurich', createdAt);
      const name = `${company}, ${when}`;
      for (let n = 1; ; n += 1) {
        const tried = n === 1 ? name : `${name} (${n})`;
        if (!taken(tried)) return tried;
      }
    },
    madeBy(workspaceId, source) {
      if (!open.some((w) => w.workspaceId === workspaceId)) return null;
      if (!capabilityFor(deps.store, workspaceId, deps.actor, 'manage_data_export', deps.identitySource)) return null;
      const ctx = makeContext(deps.store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids });
      if (actionBlockRefusal(ctx, deps.actor, 'list_backups') !== null) return null;
      const row = db
        .prepare(
          'SELECT created_by AS actor, due_on IS NOT NULL AS own FROM backups WHERE workspace_id = ? AND storage_ref = ?',
        )
        .get(workspaceId, source) as { actor: string | null; own: number } | undefined;
      return row === undefined ? null : { actor: row.actor, bySchedule: row.own === 1 };
    },
  };
}
