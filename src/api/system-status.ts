/**
 * `system_status` (betrieb-5, spec G04 item 20): is everything well with this TILL, for one company, in one answer.
 *
 * It states nothing of its own. Every part is read from where its own page reads it: the version from the update check,
 * the backups from the history and the schedule's one judgement (`backupTrouble`), the bank from the channel read and the
 * bank's own to-do queues, the mail from the letters sent and the connected mail folders. So this answer and those pages
 * can never disagree.
 *
 * STATES. `well`: looked at and nothing to do. `attention`: a person has something to do, `code` says what. `off`: not in
 * use here, or nobody asked TILL to look; `code` says which. `off` is never counted as well by a silent default: it stands
 * in the answer by name, and `allWell` only says that nothing needs attention among the parts shown.
 *
 * SECURITY. A part is shown only to a caller who may ask the verb it is a summary of, blocked actions included; the others are
 * named in `notShown`, with `allWell` null when something hidden could be wrong. A folder path stays off a served answer.
 */

import { existsSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';

import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { ok } from '../core/result.js';
import { actionBlockRefusal } from '../core/access/accessRules.js';
import { requiredCapabilitiesFor } from '../core/access/actionCapabilities.js';
import { capabilityFor } from '../core/access/capability.js';
import { bankFetchFailedProvider } from '../core/banking/attentionProviders.js';
import { getBankChannelStatus } from '../core/banking/ebics/channel.js';
import { bankActivationProvider, bankKeysReviewProvider } from '../core/banking/ebics/attentionProvider.js';
import { backupScheduleState, backupTrouble, newestWayBack } from '../core/data/backupSchedule.js';
import { getSetting } from '../core/settings/index.js';
import type { UpdateStatus } from '../core/releases/updateCheck.js';
import { getDeliveryRuntime } from './runtime-state.js';

export type PartState = 'well' | 'attention' | 'off';

export interface StatusPart {
  part: 'version' | 'backup' | 'disk' | 'bank' | 'mail';
  state: PartState;
  /** What there is to say, a stable word; null when all is well. */
  code: string | null;
  facts: Record<string, unknown>;
}

/** The verb each part is a summary of: who may ask it may see the part. */
const SUMMARY_OF: Readonly<Record<StatusPart['part'], readonly string[]>> = {
  version: ['get_update_status'],
  backup: ['list_backups'],
  disk: ['list_backups'],
  bank: ['bank_channel_status'],
  mail: ['list_dispatches'],
};

const GB = 1024 ** 3;
const DAY_MS = 86_400_000;
const MAIL_DAYS = 30;

export interface StatusDeps {
  backupDir: string;
  update: UpdateStatus & { skipped: boolean };
  served: boolean;
  /** Free and whole bytes of the disk a folder is on; replaced in tests. */
  disk?: (folder: string) => { free: number; size: number } | null;
}

export function freeOn(folder: string): { free: number; size: number } | null {
  let at = folder;
  // The backup folder is made with the first backup: until then its disk is that of the folder above.
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const s = statfsSync(at);
    return { free: s.bavail * s.bsize, size: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

export function mayAsk(ctx: WorkspaceContext, verb: string, identitySource: Parameters<typeof capabilityFor>[4]): boolean {
  return (
    actionBlockRefusal(ctx, ctx.actor, verb) === null &&
    requiredCapabilitiesFor(verb, {}).every((c) => capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, c, identitySource))
  );
}

function version(u: StatusDeps['update']): StatusPart {
  const facts = { installed: u.installed, latest: u.latest, checkedAt: u.checkedAt, lastCheckFailed: u.lastCheckFailed, skipped: u.skipped };
  if (u.setting !== 'on') return { part: 'version', state: 'off', code: 'not_checked', facts };
  if (u.newer && !u.skipped) return { part: 'version', state: 'attention', code: 'newer_version', facts };
  if (u.checkedAt === null) return { part: 'version', state: 'off', code: 'not_checked_yet', facts };
  return { part: 'version', state: 'well', code: null, facts };
}

function backup(ctx: WorkspaceContext): StatusPart {
  const at = Date.parse(ctx.clock.now());
  const newest = newestWayBack(ctx);
  const days = newest === undefined ? null : Math.max(0, Math.floor((at - Date.parse(newest.created_at)) / DAY_MS));
  const first = ctx.store.db
    .prepare("SELECT MIN(created_at) AS at, COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status <> 'draft' AND created_at > ?")
    .get(ctx.workspaceId, newest?.created_at ?? '') as { at: string | null; n: number };
  const schedule = backupScheduleState(ctx);
  const facts = { lastAt: newest?.created_at ?? null, days, unsavedEntries: first.n, bySelf: schedule.mode, nextOn: schedule.nextOn, clockRuns: getDeliveryRuntime().scheduler.enabled };
  const say = (state: PartState, code: string | null): StatusPart => ({ part: 'backup', state, code, facts });
  const trouble = backupTrouble(ctx);
  if (trouble !== null) return say('attention', { stopped: 'schedule_stopped', failed: 'backup_failed', missing: 'backup_missing', late: 'backup_old' }[trouble.what]);
  // Old only counts while there is something in the book that no backup holds.
  const limit = getSetting<number>(ctx, 'status.backup_days') ?? 7;
  if (limit > 0 && first.at !== null && at - Date.parse(first.at) >= limit * DAY_MS) return say('attention', newest === undefined ? 'no_backup' : 'backup_old');
  if (newest === undefined) return say('off', first.n === 0 ? 'nothing_to_back_up' : 'no_backup_yet');
  return say('well', null);
}

function disk(ctx: WorkspaceContext, deps: StatusDeps): StatusPart {
  const book = (ctx.store.db as unknown as { name?: unknown }).name;
  const folders: { what: 'book' | 'backups'; folder: string }[] = [
    ...(typeof book === 'string' && book !== '' && book !== ':memory:' ? [{ what: 'book' as const, folder: dirname(book) }] : []),
    { what: 'backups', folder: deps.backupDir },
  ];
  const asked = deps.disk ?? freeOn;
  const read = folders.map((f) => ({ ...f, room: asked(f.folder) }));
  const limitGb = getSetting<number>(ctx, 'status.disk_free_gb') ?? 2;
  const facts = {
    limitGb,
    disks: read.map((r) => ({ what: r.what, freeBytes: r.room?.free ?? null, sizeBytes: r.room?.size ?? null, ...(deps.served ? {} : { folder: r.folder }) })),
  };
  const say = (state: PartState, code: string | null): StatusPart => ({ part: 'disk', state, code, facts });
  // A disk that cannot be asked is one a backup may fail on.
  if (read.some((r) => r.room === null)) return say('attention', 'disk_unreadable');
  if (limitGb === 0) return say('off', 'not_watched');
  if (read.some((r) => r.room !== null && r.room.free < limitGb * GB)) return say('attention', 'disk_nearly_full');
  return say('well', null);
}

function bank(ctx: WorkspaceContext): StatusPart {
  const answer = getBankChannelStatus(ctx, {});
  const channels = answer.ok ? (answer.channels as { state: string; bankName?: string | null; lastSyncAt?: string | null }[]) : [];
  const live = channels.filter((c) => c.state !== 'retired');
  const facts = { connections: live.map((c) => ({ bank: c.bankName ?? null, state: c.state, lastFetchAt: c.lastSyncAt ?? null })) };
  const say = (state: PartState, code: string | null): StatusPart => ({ part: 'bank', state, code, facts });
  if (!answer.ok) return say('attention', 'bank_unreadable');
  if (live.length === 0) return say('off', 'not_connected');
  if (bankFetchFailedProvider.count(ctx) > 0) return say('attention', 'fetch_failed');
  if (bankKeysReviewProvider.count(ctx) > 0) return say('attention', 'keys_to_check');
  if (bankActivationProvider.count(ctx) > 0) return say('attention', 'activation_open');
  if (live.some((c) => c.state === 'blocked')) return say('attention', 'connection_blocked');
  return say('well', null);
}

function mail(ctx: WorkspaceContext, mayReadFolders: boolean, served: boolean): StatusPart {
  const since = new Date(Date.parse(ctx.clock.now()) - MAIL_DAYS * DAY_MS).toISOString();
  // A letter that failed and went out later is done; the newest try of each letter counts.
  const failed = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(sent_at) AS at FROM dispatches d
        WHERE d.workspace_id = ? AND d.outcome = 'failed' AND d.sent_at >= ?
          AND NOT EXISTS (SELECT 1 FROM dispatches later
                           WHERE later.workspace_id = d.workspace_id AND later.document_kind = d.document_kind AND later.document_id IS d.document_id
                             AND later.dunning_run_id IS d.dunning_run_id AND later.contact_id IS d.contact_id AND later.rowid > d.rowid)`,
    )
    .get(ctx.workspaceId, since) as { n: number; at: string | null };
  const accounts = mayReadFolders
    ? (ctx.store.db.prepare('SELECT address, store_path, last_indexed_at FROM mail_account WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at').all(ctx.workspaceId) as { address: string; store_path: string; last_indexed_at: string | null }[])
    : [];
  const folders = accounts.map((a) => ({ address: a.address, lastReadAt: a.last_indexed_at, there: a.store_path !== '' && existsSync(a.store_path), ...(served ? {} : { folder: a.store_path }) }));
  const facts = { sendsItself: ctx.emailRelay !== undefined, notSent: failed.n, lastNotSentAt: failed.at, days: MAIL_DAYS, ...(mayReadFolders ? { mailFolders: folders } : {}) };
  const say = (state: PartState, code: string | null): StatusPart => ({ part: 'mail', state, code, facts });
  if (failed.n > 0) return say('attention', 'letters_not_sent');
  if (folders.some((f) => !f.there)) return say('attention', 'mail_folder_missing');
  if (ctx.emailRelay === undefined && folders.length === 0) return say('off', 'not_connected');
  return say('well', null);
}

export function systemStatus(ctx: WorkspaceContext, deps: StatusDeps, identitySource: Parameters<typeof capabilityFor>[4]): Result {
  const make: Record<StatusPart['part'], () => StatusPart> = {
    version: () => version(deps.update),
    backup: () => backup(ctx),
    disk: () => disk(ctx, deps),
    bank: () => bank(ctx),
    mail: () => mail(ctx, mayAsk(ctx, 'mail_accounts_list', identitySource), deps.served),
  };
  const parts: StatusPart[] = [];
  const notShown: StatusPart['part'][] = [];
  for (const part of Object.keys(make) as StatusPart['part'][]) {
    if (SUMMARY_OF[part].every((verb) => mayAsk(ctx, verb, identitySource))) parts.push(make[part]());
    else notShown.push(part);
  }
  const wrong = parts.filter((p) => p.state === 'attention').map((p) => p.part);
  return ok({ at: ctx.clock.now(), allWell: wrong.length > 0 ? false : notShown.length > 0 ? null : true, attention: wrong, parts, notShown });
}
