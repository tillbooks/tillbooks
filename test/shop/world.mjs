// The shop suites' world: a fresh in-memory book with a person's seat, the module switched on, two invented
// items (a coffee at the reduced rate, a mug at the normal rate) and the synthetic Shopify double behind the
// real host port. SYNTHETIC DATA ONLY.

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { makeContext } from '../../dist/core/context.js';
import { shopifyDouble, STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';

export const AT = '2026-11-23T10:00:00.000Z';

export function world({ enable = true, allowPush = true, port = true, double: doubleOpts = {}, clock = fixedClock(AT) } = {}) {
  const double = shopifyDouble(doubleOpts);
  const store = new SqliteStore({ clock: clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio', ...(port ? { shopChannel: double.port } : {}) };
  const ws = getAction('create_workspace').run(deps, { name: 'Demo Laden GmbH', idempotencyKey: 'ws' });
  const workspaceId = ws.workspaceId;
  let k = 0;
  // settings_set takes an idempotency key: each call gets a fresh one unless the test names it.
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...(name === 'settings_set' && input.idempotencyKey === undefined ? { idempotencyKey: `set-${++k}` } : {}), ...input });
  call('vat_seed_defaults', {});
  if (enable) call('settings_set', { key: 'shop.enabled', value: 'on' });
  if (allowPush) call('settings_set', { key: 'shop.push.allowed', value: 'on' });
  const coffee = call('create_item', { name: 'Hausmischung Kaffee 500 g', defaultUnitPriceMinor: 1462, defaultTaxCode: 'UST26', sku: 'KAF-500', idempotencyKey: 'i1' });
  const mug = call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', sku: 'TAS-01', idempotencyKey: 'i2' });
  const ctx = () => makeContext(store, { workspaceId, actor: deps.actor, clock: deps.clock, ids: deps.ids, ...(port ? { shopChannel: double.port } : {}) });
  return { deps, store, workspaceId, call, double, coffeeId: coffee.item.id, mugId: mug.item.id, ctx };
}

/** Connect the double's store the way a person does: mint the link, paste on the page, connect with the token. */
export function connect(w) {
  const minted = w.call('shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
  if (!minted.ok) throw new Error(`mint: ${JSON.stringify(minted)}`);
  const pasted = redeemShopPaste(w.ctx(), minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  if (!pasted.ok) throw new Error(`paste: ${JSON.stringify(pasted)}`);
  const connected = w.call('shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' });
  if (!connected.ok) throw new Error(`connect: ${JSON.stringify(connected)}`);
  return { minted, connected, channelId: connected.channel.id };
}
