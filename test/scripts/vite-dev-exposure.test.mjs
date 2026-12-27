// Security audit 12.2026 (finding vite-dev, S5, docs/security/2026-12-audit.md): `npm run dev` served the whole
// repository (`fs.allow: ['..']`) with Vite's default CORS, which answers every loopback origin, so a script on any other
// localhost page read private exports, backups and dev ledgers through `/@fs`. This starts the real dev server with
// app/vite.config.ts and probes it from another loopback origin.
// SYNTHETIC: every probed file is an invented canary written into a temporary folder inside the repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const REPO = resolve(import.meta.dirname, '../..');
const APP = join(REPO, 'app');
const require = createRequire(join(APP, 'package.json'));

test('the Studio dev server answers no other loopback origin and serves no private folder', { timeout: 120_000 }, async () => {
  // Vite resolved first: a checkout without the Studio's modules fails here, before any folder is made.
  const { createServer } = await import(require.resolve('vite'));
  const home = mkdtempSync(join(tmpdir(), 'till-vite-probe-'));
  process.env.TILL_DB_PATH = join(home, 'till.db');
  // A throwaway folder at the repository root, never the real private-data folder (critic r1 I-B3: that one is a
  // fingerprint source of the publish scan). Its inner `sample-exports` name is invented and meets the deny list's `*-exports` as the real one would.
  const probeRoot = mkdtempSync(join(REPO, '.vite-probe-'));
  const canaryDir = join(probeRoot, 'sample-exports');
  mkdirSync(canaryDir, { recursive: true });
  writeFileSync(join(canaryDir, 'invented.csv'), 'CANARY-EXPORT-INVENTED\n');
  // Created inside the try: a config that fails to load still removes the probe folder.
  let server;
  try {
    server = await createServer({ configFile: join(APP, 'vite.config.ts'), root: APP, logLevel: 'silent', server: { port: 0, strictPort: false } });
    await server.listen();
    const port = server.httpServer.address().port;
    const base = `http://localhost:${port}`;
    const probe = (path, origin = 'http://localhost:3000') => fetch(base + path, { headers: { Origin: origin } });

    const exported = await probe(`/@fs${canaryDir}/invented.csv`);
    assert.equal(exported.headers.get('access-control-allow-origin'), null, 'no CORS for another loopback origin');
    assert.notEqual(exported.status, 200, 'a private export is not served');
    assert.equal((await exported.text()).includes('CANARY-EXPORT-INVENTED'), false);

    const spec = await probe(`/@fs${join(REPO, 'docs', 'planning', 'private-data-policy.md')}`);
    assert.notEqual(spec.status, 200, 'a private doc outside the served folders is not served');

    const sub = await probe('/', 'http://sub.localhost:41000');
    assert.equal(sub.headers.get('access-control-allow-origin'), null, 'no CORS for a *.localhost origin either');

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200, 'the Studio page itself still loads');
  } finally {
    await server?.close();
    rmSync(probeRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
