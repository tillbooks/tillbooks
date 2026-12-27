// P00, THE RESTORE GUARD (the pasteItemOwnedHere precedent): a restored book's shop disconnect marks its channel
// disconnected but never deletes the source book's Keychain item, and says so; the source book's own disconnect
// still deletes it. A file-backed store, a real backup and restore, the synthetic double. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { shopifyDouble, STORE, CLIENT_ID, CLIENT_SECRET } from './shopify-double.mjs';

test('a restored book never deletes the source book\'s Keychain item; the source book still does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-shop-restore-'));
  try {
    const clock = fixedClock('2026-11-23T10:00:00.000Z');
    const store = new SqliteStore({ location: join(dir, 'book.sqlite'), clock });
    const ids = sequenceIdGen();
    const double = shopifyDouble();
    const deps = { store, clock, ids, actor: 'studio', shopChannel: double.port, backupDir: join(dir, 'backups'), supportDir: join(dir, 'support') };
    const workspaceId = getAction('create_workspace').run(deps, { name: 'Demo Laden GmbH', idempotencyKey: 'ws' }).workspaceId;
    const call = (ws, name, input = {}) => getAction(name).run(deps, { workspaceId: ws, ...input });
    call(workspaceId, 'settings_set', { key: 'shop.enabled', value: 'on', idempotencyKey: 'on' });
    const minted = call(workspaceId, 'shop_connect_shopify', { storeDomain: STORE, idempotencyKey: 'c1' });
    const ctx = makeContext(store, { workspaceId, actor: 'studio', clock, ids, shopChannel: double.port });
    assert.ok(redeemShopPaste(ctx, minted.pasteToken, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }).ok);
    const channelId = call(workspaceId, 'shop_connect_shopify', { storeDomain: STORE, pasteToken: minted.pasteToken, idempotencyKey: 'c2' }).channel.id;
    assert.equal(double.secrets.map.size, 1);

    const bkp = call(workspaceId, 'create_backup', { idempotencyKey: 'bk' });
    assert.ok(bkp.ok, JSON.stringify(bkp).slice(0, 300));
    const restored = getAction('restore_backup').run({ ...deps, embedder: /** @type {true} */ (true) }, { source: bkp.artifactRef, newWorkspaceName: 'Kopie GmbH', confirmed: true });
    assert.equal(restored.ok, true, JSON.stringify(restored).slice(0, 300));
    const copy = restored.workspaceId;
    const copiedChannel = store.db.prepare('SELECT id, locator FROM shop_channel WHERE workspace_id = ?').get(copy);
    assert.ok(copiedChannel !== undefined, 'the restore carried the channel');
    const sessions = store.db.prepare('SELECT token_hash, locator FROM shop_paste_session WHERE workspace_id = ?').all(copy);
    for (const s of sessions) assert.match(s.token_hash, /^restored-copy:/);

    // Critic R2 m6: the copy's channel needs a person before it pushes to the live store.
    const copiedStatus = store.db.prepare('SELECT status, status_reason FROM shop_channel WHERE workspace_id = ?').get(copy);
    assert.deepEqual([copiedStatus.status, copiedStatus.status_reason], ['needs_attention', 'restored_copy']);
    call(copy, 'settings_set', { key: 'shop.push.allowed', value: 'on', idempotencyKey: 'allow-copy' });
    const pvCopy = call(copy, 'shop_push_preview', { channelId: copiedChannel.id });
    assert.equal(pvCopy.error, 'channel_needs_attention', JSON.stringify(pvCopy).slice(0, 300));
    assert.equal(pvCopy.reason, 'restored_copy');
    const pushCopy = call(copy, 'shop_push', { channelId: copiedChannel.id, expectPreviewSha256: 'x'.repeat(64), reason: 'Kopie', idempotencyKey: 'p-copy' });
    assert.equal(pushCopy.ok, false);
    assert.equal(double.productSets.length, 0, 'the copy sent nothing to the store');
    assert.equal(store.db.prepare('SELECT status FROM shop_channel WHERE workspace_id = ?').get(workspaceId).status, 'connected', 'the source book is untouched');

    const inCopy = call(copy, 'shop_disconnect', { channelId: copiedChannel.id, idempotencyKey: 'd-copy' });
    assert.ok(inCopy.ok, JSON.stringify(inCopy));
    assert.equal(inCopy.channel.status, 'disconnected');
    assert.equal(inCopy.credentialDeleted, false);
    assert.equal(inCopy.notices[0].messageKey, 'shop.notice.credential_not_owned');
    assert.equal(double.secrets.map.size, 1, 'the source book\'s Keychain item is intact');

    const inSource = call(workspaceId, 'shop_disconnect', { channelId, idempotencyKey: 'd-src' });
    assert.equal(inSource.credentialDeleted, true);
    assert.equal(double.secrets.map.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
