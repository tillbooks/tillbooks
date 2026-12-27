// @ts-nocheck
/**
 * D00 G1 (US-D00.48, row preis-approve; A24): `approve_price` is the second person's right on `price_change_decide`.
 *
 * The decision declares the ALL-OF ['manage_master_data', 'approve_price'], so the master-data right alone no longer
 * decides a waiting price. Owner-only by default: no built-in bundle holds it, the agent bundle above all (US-D00.61:
 * an agent never accepts a price). It is a registry member, so `define_role` can grant it deliberately.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { CAPABILITY_IDS, BUILTIN_ROLE_DEFAULTS } from '../../dist/core/access/capabilities.js';

test('price_change_decide needs manage_master_data AND approve_price', () => {
  assert.deepEqual([...CAPABILITY_FOR_ACTION.price_change_decide].sort(), ['approve_price', 'manage_master_data']);
  assert.ok(CAPABILITY_IDS.includes('approve_price'), 'a registry member, grantable through define_role');
});

test('no built-in bundle holds approve_price; the owner does through the registry', () => {
  for (const [role, caps] of BUILTIN_ROLE_DEFAULTS) assert.equal(caps.includes('approve_price'), false, role);
});
