/**
 * The two macOS host ports that can dial out (D198 the settlement feed, P00 S1 the shop channel), wired
 * in ONE place for every process that serves the engine (`till up`, the stdio server), so that each
 * comes with its note to the standing egress indicator (E07, `core/egress/connections.ts`).
 *
 * The settlement host notes its own request (`childFetch`). The shop host imports nothing but Node and
 * types (P00 S1, asserted by a static import scan), so its note is handed in here. A caller that asked
 * `resolveShopChannelPort()` directly would get a port the indicator cannot hear, which is why
 * `test/egress/connections.test.mjs` allows that call in this file only.
 *
 * The third connection, the bank, is noted where its wire is built (`host-runtime.ts`).
 */

import type { SettlementFeedPort, ShopChannelPort } from '../core/context.js';
import { noteConnectionUse } from '../core/egress/connections.js';
import { resolveSettlementFeedPort } from './settlement-feed-host.js';
import { resolveShopChannelPort } from './shop-channel-host.js';

/** What the shop host calls right before each request it starts: the note for the standing indicator. */
export function noteShopRequest(address: string): void {
  noteConnectionUse('shop', address);
}

export function resolveOutboundHostPorts(): { settlementFeed: SettlementFeedPort | undefined; shopChannel: ShopChannelPort | undefined } {
  return {
    settlementFeed: resolveSettlementFeedPort(),
    shopChannel: resolveShopChannelPort(noteShopRequest),
  };
}
