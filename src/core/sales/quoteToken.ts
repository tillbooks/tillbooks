/**
 * The accept token of a quote (C02): the token itself is returned once and never persisted, only its hash. A leaf, so the
 * two verbs that take a token and the approval pin (`../agent/vorschlagPin.ts`, D309) resolve it by the same read.
 */
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';

export function hashQuoteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The quote of this workspace a live accept token names, or undefined. §H-TENANT. */
export function quoteIdForToken(ctx: WorkspaceContext, token: string): string | undefined {
  const row = ctx.store.db
    .prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'quote' AND accept_token_hash = ?")
    .get(ctx.workspaceId, hashQuoteToken(token)) as { id: string } | undefined;
  return row?.id;
}
