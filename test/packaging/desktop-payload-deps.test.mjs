// The desktop app must ship the server payload WITH its production dependencies. electron-builder
// drops `node_modules` from an extraResources copy, so the afterPack hook carries them over; without
// it the packaged server cannot load better-sqlite3 (desktop release of 1.0.0-beta.11 and 11.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const hook = require('../../packaging/desktop/after-pack.cjs');
const config = require('../../packaging/desktop/electron-builder.config.cjs');

test('the builder configuration runs the afterPack hook that carries the dependencies', () => {
  assert.equal(config.afterPack, hook);
  assert.deepEqual(config.extraResources, [{ from: 'payload', to: 'app', filter: ['**/*'] }]);
});

test('afterPack copies the payload node_modules to resources/app/node_modules', async () => {
  const work = mkdtempSync(join(tmpdir(), 'till-afterpack-'));
  try {
    const payload = join(work, 'payload');
    const appOut = join(work, 'out');
    mkdirSync(join(payload, 'node_modules', 'better-sqlite3', 'prebuilds'), { recursive: true });
    writeFileSync(join(payload, 'node_modules', 'better-sqlite3', 'package.json'), '{"name":"better-sqlite3"}');
    writeFileSync(join(payload, 'node_modules', 'better-sqlite3', 'prebuilds', 'invented.node'), 'binary');
    mkdirSync(join(appOut, 'resources', 'app'), { recursive: true });
    const to = hook.copyPayloadDependencies(appOut, payload);
    assert.equal(to, join(appOut, 'resources', 'app', 'node_modules'));
    assert.equal(readFileSync(join(to, 'better-sqlite3', 'package.json'), 'utf8'), '{"name":"better-sqlite3"}');
    assert.ok(existsSync(join(to, 'better-sqlite3', 'prebuilds', 'invented.node')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('afterPack refuses a payload without node_modules instead of shipping an empty app', () => {
  const work = mkdtempSync(join(tmpdir(), 'till-afterpack-'));
  try {
    mkdirSync(join(work, 'payload'), { recursive: true });
    assert.throws(() => hook.copyPayloadDependencies(join(work, 'out'), join(work, 'payload')), /no node_modules/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
