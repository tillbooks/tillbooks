/**
 * M00 US-M00.5: the .mcpb desktop-extension manifest is schema-valid and its entry resolves.
 *
 * This is the CI gate the spec §8 names. It runs the SAME `stampAndValidate` the build script's CLI
 * runs, so a manifest that would not load into Claude Desktop reddens here rather than at install time.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { stampAndValidate, keptPrebuilds } from '../../scripts/build-mcpb.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

test('the mcpb manifest is schema-valid and its entry resolves', () => {
  const manifest = stampAndValidate(repoRoot);
  assert.equal(manifest.manifest_version, '0.3');
  assert.equal(manifest.server.type, 'node');
  assert.equal(manifest.server.entry_point, 'server.mjs');
  assert.equal(manifest.server.mcp_config.command, 'node');
  assert.ok(manifest.server.mcp_config.args.some((a) => a.includes('server.mjs')));
});

test('the manifest version is stamped from package.json (lockstep with npm)', () => {
  assert.equal(stampAndValidate(repoRoot).version, pkg.version);
  assert.equal(stampAndValidate(repoRoot).name, pkg.name);
});

test('the manifest declares TILL_DB_PATH and TILL_SUPPORT_DIR as user-config env, and no secret', () => {
  const manifest = stampAndValidate(repoRoot);
  assert.equal(manifest.server.mcp_config.env.TILL_DB_PATH, '${user_config.db_path}');
  assert.equal(manifest.server.mcp_config.env.TILL_SUPPORT_DIR, '${user_config.support_dir}');
  assert.ok('db_path' in manifest.user_config);
  assert.ok('support_dir' in manifest.user_config);
  // D213 (R7): the tool profile is a user-config field whose default is essentials.
  assert.equal(manifest.server.mcp_config.env.TILL_MCP_PROFILE, '${user_config.tool_profile}');
  assert.equal(manifest.user_config.tool_profile.default, 'essentials');
  // No secrets in the manifest (spec §4): nothing is marked sensitive.
  for (const cfg of Object.values(manifest.user_config)) {
    assert.notEqual(cfg.sensitive, true);
  }
});

test('Windows is excluded from the platform list (D104)', () => {
  const manifest = stampAndValidate(repoRoot);
  assert.ok(manifest.compatibility.platforms.includes('darwin'));
  assert.ok(!manifest.compatibility.platforms.includes('win32'));
});

test('the Node floor is one number everywhere, and it is the one better-sqlite3 needs (critic phase0-installable r1)', () => {
  // better-sqlite3 13 declares `engines.node >= 22`, so a TILL that advertises Node 20 installs on a
  // runtime whose native module refuses to build or load. The npm `engines` field and the desktop
  // extension's runtime compatibility must both say 22, and must not drift below the dependency.
  const manifest = stampAndValidate(repoRoot);
  const major = (range) => Number(/(\d+)/.exec(range)?.[1]);
  assert.equal(pkg.engines.node, '>=22');
  assert.equal(manifest.compatibility.runtimes.node, '>=22.0.0');
  const sqlite = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('better-sqlite3/package.json'), 'utf8'));
  assert.ok(
    major(pkg.engines.node) >= major(sqlite.engines.node),
    `package.json engines.node ${pkg.engines.node} is below better-sqlite3's ${sqlite.engines.node}`,
  );
  assert.equal(major(manifest.compatibility.runtimes.node), major(pkg.engines.node), 'the manifest and package.json disagree');
});

test('--pack keeps the better-sqlite3 prebuilds of the manifest platforms only, musl with linux', () => {
  const all = [
    'darwin-arm64.node', 'darwin-x64.node', 'linux-arm64.node', 'linux-x64.node',
    'linuxmusl-arm64.node', 'linuxmusl-x64.node', 'win32-arm64.node', 'win32-x64.node',
  ];
  assert.deepEqual(keptPrebuilds(['darwin', 'linux'], all), all.slice(0, 6));
  assert.deepEqual(keptPrebuilds(['darwin'], all), ['darwin-arm64.node', 'darwin-x64.node']);
  // The shipped manifest's own platforms never keep a Windows build (D104).
  const kept = keptPrebuilds(stampAndValidate(repoRoot).compatibility.platforms, all);
  assert.ok(kept.includes('darwin-arm64.node'));
  assert.ok(!kept.some((name) => name.startsWith('win32-')));
});
