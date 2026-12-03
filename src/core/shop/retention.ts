/**
 * P00 (D229) §3b T5, THE RETENTION SWEEP, and the orphan-credential sweep (critic F7, F8).
 *
 *  - The remote cache of a channel disconnected `shop.retention.after_disconnect_days` ago is purged (remote ids
 *    and digests); push runs stay.
 *  - A credential pasted through a link that never became a channel (the link expired, or the connect was
 *    abandoned) is deleted from the secret store, but only for a locator THIS book minted (the restore guard's
 *    ownership check) and that no channel row names.
 *
 * It runs at the top of every write verb of the module and ONCE for every workspace when the engine starts
 * (`till up`, `till mcp`), so a book whose module was switched off after a disconnect is purged too. No
 * scheduler; read verbs never write.
 */

import type { WorkspaceContext } from '../context.js';
import { makeContext } from '../context.js';
import type { ShopChannelPort } from '../context.js';
import type { Clock } from '../clock.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { retentionDays } from './settings.js';
import { purgeExpiredChannelCaches } from './store.js';

/** Delete the credentials of expired, never-connected paste links this book minted. Returns how many. */
export function sweepOrphanCredentials(ctx: WorkspaceContext, now: string): number {
  const port = ctx.shopChannel;
  if (port === undefined) return 0;
  const orphans = ctx.store.db
    .prepare(
      `SELECT s.id, s.locator FROM shop_paste_session s
        WHERE s.workspace_id = ? AND s.used_at IS NOT NULL AND s.claimed_at IS NULL AND s.expires_at <= ?
          AND s.token_hash NOT LIKE 'restored-copy:%'
          AND NOT EXISTS (SELECT 1 FROM shop_channel c WHERE c.workspace_id = s.workspace_id AND c.locator = s.locator)`,
    )
    .all(ctx.workspaceId, now) as { id: string; locator: string }[];
  let deleted = 0;
  for (const o of orphans) {
    if (!port.deleteCredential(o.locator).ok) continue;
    ctx.store.db.prepare('UPDATE shop_paste_session SET claimed_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, o.id);
    deleted += 1;
  }
  return deleted;
}

/** Both sweeps for one workspace. */
export function sweepShop(ctx: WorkspaceContext): void {
  const now = ctx.clock.now();
  purgeExpiredChannelCaches(ctx, now, retentionDays(ctx));
  sweepOrphanCredentials(ctx, now);
}

/**
 * The start sweep: every workspace of the book, once, whatever `shop.enabled` says. A failure in one workspace is
 * written to `log` and never stops the start.
 */
export function sweepShopAtStart(store: SqliteStore, opts: { clock: Clock; shopChannel?: ShopChannelPort | undefined; log?: (line: string) => void }): number {
  const workspaces = store.db.prepare('SELECT id FROM workspace ORDER BY id').all() as { id: string }[];
  let swept = 0;
  for (const { id } of workspaces) {
    try {
      sweepShop(makeContext(store, { workspaceId: id, actor: 'system', clock: opts.clock, ...(opts.shopChannel !== undefined ? { shopChannel: opts.shopChannel } : {}) }));
      swept += 1;
    } catch (e) {
      opts.log?.(`shop sweep: workspace ${id}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
  }
  return swept;
}

/** How often a running server sweeps again (critic R2 m2): once a day. */
export const SHOP_SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Critic R2 m2: a server that stays up for weeks still purges the cache of a disconnected channel when its retention
 * period ends. The start sweep runs again every `everyMs` (a day by default); the timer never keeps the process
 * alive, and a failure is logged, never thrown. Returns the stop the server calls on close.
 */
export function startShopDailySweep(
  store: SqliteStore,
  opts: { clock: Clock; shopChannel?: ShopChannelPort | undefined; log?: (line: string) => void },
  everyMs: number = SHOP_SWEEP_EVERY_MS,
): () => void {
  const timer = setInterval(() => {
    try {
      sweepShopAtStart(store, opts);
    } catch (e) {
      opts.log?.(`shop sweep: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
