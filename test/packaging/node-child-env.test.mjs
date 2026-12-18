// A Node child of TILL's own binary must start as Node inside the desktop app too (packaging/desktop):
// there process.execPath is Electron, which acts as Node only while ELECTRON_RUN_AS_NODE is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { nodeChildEnv, RUNTIME_ENV_KEYS } from '../../dist/api/node-child-env.js';

test('nodeChildEnv carries ELECTRON_RUN_AS_NODE over a scrubbed env, and nothing else', () => {
  const out = nodeChildEnv({ PATH: '/usr/bin' }, { ELECTRON_RUN_AS_NODE: '1', SECRET: 'x', HOME: '/h' });
  assert.deepEqual(out, { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' });
});

test('on a plain Node runtime it adds nothing', () => {
  assert.deepEqual(nodeChildEnv({ PATH: '/usr/bin' }, { HOME: '/h' }), { PATH: '/usr/bin' });
  assert.deepEqual([...RUNTIME_ENV_KEYS], ['ELECTRON_RUN_AS_NODE']);
});

// The ratchet: every src/ file that spawns process.execPath with its own `env:` goes through
// nodeChildEnv, names ELECTRON_RUN_AS_NODE in its own key list (a module that may import only node:
// modules), or passes the whole process env on (`...process.env`). A new scrubbed spawner that
// forgets it would start the desktop app instead of its script.
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('ratchet: every scrubbed spawn of process.execPath in src/ uses nodeChildEnv', () => {
  const offenders = [];
  for (const file of walk('src')) {
    if (file.endsWith('node-child-env.ts')) continue;
    const s = readFileSync(file, 'utf8');
    if (!/\bspawn(Sync)?\(\s*process\.execPath|execFileSync\(\s*process\.execPath|nodePath\s*=\s*config\.nodePath\s*\?\?\s*process\.execPath/.test(s)) continue;
    if (!/\benv\s*:/.test(s) && !/scrubbedEnv/.test(s)) continue;
    if (/nodeChildEnv\(/.test(s) || /'ELECTRON_RUN_AS_NODE'/.test(s) || /\.\.\.process\.env/.test(s)) continue;
    offenders.push(file);
  }
  assert.deepEqual(offenders, [], `spawns of process.execPath with a scrubbed env that drop ELECTRON_RUN_AS_NODE: ${offenders.join(', ')}`);
});
