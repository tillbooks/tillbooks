// P00 §7, THE MODULE'S INVARIANTS, asserted: the module imports no poster (§H-LEDGER); nothing in it imports
// telemetry, crash reporting or the update check, and it makes no network call but through the port (§3b T9);
// it ships no client id or secret (T2); every SQL statement names workspace_id (§H-TENANT); an agent seat never
// runs shop_push; a push never sends a partial variant or file list. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertFullSet } from '../../dist/core/shop/channels/shopify/adapter.js';
import { world, connect } from './world.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const MODULE = [...filesUnder(join(ROOT, 'src/core/shop')), join(ROOT, 'src/api/shop-actions.ts')];
const source = (p) => readFileSync(p, 'utf8');
const importsOf = (text) => [...text.matchAll(/(?:import|export)[^'"]*?from\s+'([^']+)'/g)].map((m) => m[1]);

/**
 * Critic m1: an ALLOWLIST, not a list of forbidden paths. Every import of the module names its file and, for a file
 * outside the module, exactly which names it takes. Nothing from the ledger, the contacts, the payments or the
 * settlement posting, and from the sales barrel only the item and price READS.
 */
const ALLOWED_IMPORTS = {
  'src/core/context.js': '*',
  'src/core/result.js': '*',
  'src/core/clock.js': ['Clock'],
  'src/core/access/index.js': ['isGovernedSeat'],
  'src/core/sales/index.js': ['getItem', 'itemPriceOn', 'priceListPriceAt', 'listItems'],
  'src/core/files/index.js': ['getFileContent'],
  'src/core/settings/index.js': ['getSetting'],
  'src/core/settlement/dayMode.js': ['swissTodayOf'],
  'src/core/store/sqlite-store.js': ['SqliteStore'],
  'src/core/vat/index.js': ['computeLineTax'],
  'src/core/vat/rateEras.js': ['vatRatesOn'],
  'src/api/registry.js': ['ActionDef', 'ActionInput', 'JsonSchema'],
  'src/api/actionKind.js': ['ActionKind'],
  // Plain schema fragments, a leaf: which fields a collection and an item patch have.
  'src/api/nested-schemas.js': ['SHOP_COLLECTION', 'SHOP_ITEM_PATCH'],
  // A leaf without a store: text brought into one written form, whatever it holds.
  'src/core/text/normalize.js': ['normalizeText'],
  'node:crypto': ['createHash', 'randomBytes'],
};

test('every import of the module is on the allowlist (m1), names included', () => {
  const problems = [];
  for (const f of MODULE) {
    const text = source(f);
    for (const m of text.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\{([^}]*)\}|\*\s+as\s+\w+|\w+)?\s*from\s+'([^']+)'/g)) {
      const spec = m[2];
      const names = (m[1] ?? '*')
        .split(',')
        .map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
        .filter((n) => n.length > 0);
      let key = spec;
      if (spec.startsWith('.')) {
        const abs = join(f, '..', spec);
        key = abs.slice(ROOT.length).replace(/\\/g, '/');
      }
      if (key.startsWith('src/core/shop/')) continue; // the module itself
      const allowed = ALLOWED_IMPORTS[key];
      if (allowed === undefined) problems.push(`${f.slice(ROOT.length)} imports ${key}`);
      else if (allowed !== '*') for (const n of names) if (n === '*' || !allowed.includes(n)) problems.push(`${f.slice(ROOT.length)} takes ${n} from ${key}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the module imports no ledger poster', () => {
  const posting = /(ledger\/post|postEntry|reverseEntry|buildVatLines|payments\/|settlement\/book|banking\/book)/;
  for (const f of MODULE) {
    for (const spec of importsOf(source(f))) assert.ok(!posting.test(spec), `${f} imports ${spec}`);
    assert.ok(!/\b(postEntry|postEntryInternal|reverseEntry)\s*\(/.test(source(f)), `${f} calls a poster`);
  }
});

test('no telemetry, crash reporting, update check or network call but through the port (T9)', () => {
  const forbidden = /(telemetry|diagnostics|feedback|crash|releases|update|sentry|node:http|node:https|node:net|node:dgram|node:child_process|undici)/i;
  for (const f of MODULE) {
    for (const spec of importsOf(source(f))) assert.ok(!forbidden.test(spec), `${f} imports ${spec}`);
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(source(f)), `${f} opens a connection of its own`);
  }
});

test('the module ships no client id, secret or token (T2)', () => {
  for (const f of MODULE) assert.ok(!/(client_secret|clientSecret\s*[:=]\s*'[^']+'|shpat_|shpss_)/.test(source(f)), f);
});

test('every SQL statement of the module names workspace_id (§H-TENANT)', () => {
  for (const f of MODULE) {
    const text = source(f);
    for (const m of text.matchAll(/\.prepare\(\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/g)) {
      const sql = m[1] ?? m[2] ?? m[3] ?? '';
      if (/^\s*SELECT base_currency FROM workspace WHERE id = \?/.test(sql)) continue; // the workspace row itself, by its id
      if (/^\s*SELECT id FROM workspace ORDER BY id/.test(sql)) continue; // the start sweep lists the workspaces, then scopes each
      assert.match(sql, /workspace_id/, `${f}: ${sql.slice(0, 80)}`);
    }
  }
});

test('an agent seat never runs shop_push or shop_connect_shopify', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.deps.actor = 'agent';
  assert.ok(w.call('shop_push_preview', { channelId }).ok, 'the preview is open to an agent');
  assert.equal(w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'pa' }).error, 'human_only');
  assert.equal(w.call('shop_connect_shopify', { storeDomain: 'demo-laden.myshopify.com', idempotencyKey: 'ca' }).error, 'human_only');
  w.deps.actor = 'system';
  assert.equal(w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'x', idempotencyKey: 'ps' }).error, 'human_only');
  assert.equal(w.double.productSets.length, 0);
});

test('a push never sends a partial variant or file list', () => {
  const full = { remoteProductId: null, title: 't', handle: 'h', bodyHtml: '', status: 'ACTIVE', seo: { title: null, description: null }, category: null, optionName: 'Title', variants: [{ key: 'a', remoteId: null, optionValue: 'Default Title', price: '1.00', sku: null, taxable: true }], files: [], keepVariants: [], keepFiles: [] };
  assert.equal(assertFullSet(full, { variants: 1, files: 0 }), null);
  assert.match(assertFullSet(full, { variants: 2, files: 0 }), /variants 1 of 2/);
  assert.match(assertFullSet(full, { variants: 1, files: 1 }), /files 0 of 1/);
  assert.match(assertFullSet({ ...full, variants: [] }, { variants: 0, files: 0 }), /no variant/);

  // End to end: a parent with two variant items and an image sends both variants and the file on every push.
  const w = world();
  const { channelId } = connect(w);
  const parent = w.call('create_item', { name: 'Kaffee Probierset', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST26', idempotencyKey: 'v0' }).item.id;
  const hell = w.call('create_item', { name: 'Kaffee Probierset hell', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST26', variantOfId: parent, sku: 'PS-H', idempotencyKey: 'v1' }).item.id;
  w.call('create_item', { name: 'Kaffee Probierset dunkel', defaultUnitPriceMinor: 1100, defaultTaxCode: 'UST26', variantOfId: parent, sku: 'PS-D', idempotencyKey: 'v2' });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a2cc0000000049454e44ae426082', 'hex');
  const file = w.call('files_upload', { title: 'Probierset', filename: 'probierset.png', mime: 'image/png', contentBase64: png.toString('base64'), idempotencyKey: 'f1' });
  assert.ok(file.ok, JSON.stringify(file));
  const fileId = file.file?.id ?? file.fileId;
  assert.ok(w.call('files_link', { fileId, entityKind: 'item', entityId: parent, idempotencyKey: 'fl' }).ok);
  assert.ok(w.call('shop_item_set', { itemId: parent, patch: { media: [{ storedFileId: fileId, role: 'gallery', alt: { de: 'Probierset' } }] }, idempotencyKey: 's1' }).ok);
  for (const [i, price] of [1200, 1300].entries()) {
    w.call('update_item', { itemId: hell, patch: { defaultUnitPriceMinor: price } });
    const pv = w.call('shop_push_preview', { channelId, itemIds: [parent] });
    assert.ok(w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: `Runde ${i}`, idempotencyKey: `p${i}` }).ok);
  }
  assert.equal(w.double.productSets.length, 2);
  for (const sent of w.double.productSets) {
    assert.equal(sent.input.variants.length, 2, 'both variants on every productSet');
    assert.equal(sent.input.files.length, 1, 'the file on every productSet');
  }
  assert.equal(w.double.uploads.length, 1, 'an unchanged file is kept by its id, not uploaded again');
});
