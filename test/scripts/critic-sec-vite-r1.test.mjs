// Critic probes, security fix vite-dev (audit S5), round 1, 22.12.2026. Report:
// docs/planning/critics/sec-camt-vite-critic-r1.md. Starts the real Studio dev server (app/vite.config.ts) and
// tries the known ways past Vite's file-serving checks, from another loopback origin and from a foreign Host.
// SYNTHETIC: every probed file is an invented canary in a folder this test creates and removes (one beside app/,
// one inside it); no real private folder is read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import http from 'node:http';

const REPO = resolve(import.meta.dirname, '../..');
const APP = join(REPO, 'app');
const require = createRequire(join(APP, 'package.json'));
const LEAK = /CANARY-CRITIC-(OUTSIDE|DEVDATA|LEDGER|BACKUP|EXPORT|ENV)/;

/** A raw GET: `fetch` would normalise `..` and percent escapes away before they reach the server. */
function get(port, path, headers = {}) {
  return new Promise((done) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => done({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] ?? null, body }));
    });
    req.on('error', (e) => done({ status: 0, acao: null, body: String(e) }));
    req.end();
  });
}

test('the dev server serves no canary outside its folders or behind its deny list, by any route, and the Studio still loads', { timeout: 180_000 }, async () => {
  // Vite resolved first, so a checkout without the Studio's modules fails before any folder is made (none left behind).
  const { createServer } = await import(require.resolve('vite'));
  const home = mkdtempSync(join(tmpdir(), 'till-vite-critic-'));
  process.env.TILL_DB_PATH = join(home, 'till.db');
  const tag = `zz-vite-critic-${process.pid}`;
  const outside = join(REPO, tag);
  const inside = join(APP, tag);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'CANARY-CRITIC-OUTSIDE\n');
  mkdirSync(join(inside, '.dev-data'), { recursive: true });
  const EXPORTS_DIR = 'sample-exports'; // an invented name that the deny list's `*-exports` meets, like any export folder
  mkdirSync(join(inside, EXPORTS_DIR));
  writeFileSync(join(inside, '.dev-data', 'x.txt'), 'CANARY-CRITIC-DEVDATA\n');
  writeFileSync(join(inside, 'ledger.db'), 'CANARY-CRITIC-LEDGER\n');
  writeFileSync(join(inside, 'b.tillbackup'), 'CANARY-CRITIC-BACKUP\n');
  writeFileSync(join(inside, EXPORTS_DIR, 'e.csv'), 'CANARY-CRITIC-EXPORT\n');
  writeFileSync(join(inside, '.env.local'), 'CANARY-CRITIC-ENV\n');
  writeFileSync(join(inside, 'plain.txt'), 'CANARY-CRITIC-PLAIN\n');

  // Created inside the try: a config that fails to load still removes the canary folders.
  let server;
  try {
    server = await createServer({ configFile: join(APP, 'vite.config.ts'), root: APP, logLevel: 'silent', server: { port: 0, strictPort: false } });
    await server.listen();
    const port = server.httpServer.address().port;
    const o = `${outside}/secret.txt`;
    const r = `/${tag}`;
    const routes = [
      `/@fs${o}`, `/@fs${o}?raw`, `/@fs${o}?import`, `/@fs${o}?raw&import`, `/@fs${o}?import&raw`, `/@fs${o}?url`, `/@fs${o}?inline`,
      `/@fs${o}?raw??`, `/@fs${o}?import&?raw`, `/@fs${o}?.wasm?init`, `/@fs${o}?worker_file&type=module`, `/@fs${o}?html-proxy&index=0.js`,
      `/@fs${APP}/../${tag}/secret.txt`, `/@fs${APP}/..%2F${tag}/secret.txt`, `/@fs${APP}/%2e%2e/${tag}/secret.txt`,
      `/@fs${REPO}/src/../${tag}/secret.txt?raw`, `/@fs${REPO}/node_modules/../${tag}/secret.txt?raw`, `/@fs${o.replace(/\//g, '%2F')}`, `//@fs${o}`,
      `/../${tag}/secret.txt`, `/%2e%2e/${tag}/secret.txt`, `/..%2F${tag}/secret.txt`, `/node_modules/../../${tag}/secret.txt`,
      `/@id/${o}?raw`, `/@id/__x00__${o}`, `/@id/@fs${o}?raw`, `/@fs${o}#x`,
      `${r}/.dev-data/x.txt?raw`, `${r}/./.dev-data/x.txt?raw`, `${r}//.dev-data/x.txt?raw`, `${r}/%2edev-data/x.txt?raw`, `/@fs${inside}/.dev-data/x.txt?import`,
      `${r}/ledger.db`, `${r}/ledger.db?raw`, `${r}/ledger.db?url`, `${r}/ledger.db/`, `${r}/ledger.%64b?raw`, `${r}/LEDGER.DB?raw`, `/@fs${inside}/ledger.db?inline`,
      `${r}/b.tillbackup?raw`, `${r}/${EXPORTS_DIR}/e.csv?raw`, `${r}/.env.local?raw`,
    ];
    for (const path of routes) {
      const res = await get(port, path, { Origin: 'http://localhost:3000' });
      assert.equal(LEAK.test(res.body), false, `served a canary: ${path.replace(REPO, '<repo>')} (${res.status})`);
      assert.equal(res.acao, null, `CORS answered another origin: ${path.replace(REPO, '<repo>')}`);
    }
    // The control: an allowed file is still served to the Studio's own origin.
    assert.match((await get(port, `${r}/plain.txt?raw`)).body, /CANARY-CRITIC-PLAIN/);

    // DNS rebinding: a page whose name resolves to 127.0.0.1 sends its own Host. Vite's and the bridge's routes refuse it.
    for (const path of ['/', `${r}/plain.txt?raw`, '/src/main.tsx', '/api/list_workspaces', '/mcp', '/@vite/client']) {
      const res = await get(port, path, { Host: `rebind.example:${port}` });
      assert.equal(res.status, 403, `a foreign Host was answered: ${path}`);
    }

    // The Studio: the page, its entry, the stylesheet that imports ../brand (inlined), a module importing ../src.
    assert.equal((await get(port, '/')).status, 200);
    assert.equal((await get(port, '/src/main.tsx')).status, 200);
    const css = await get(port, '/src/styles/global.css?direct');
    assert.equal(css.status, 200);
    assert.equal(/@import\s+['"][./]*brand\//.test(css.body), false, 'the brand import is resolved, not left behind');
    assert.match(css.body, /--t-bg:/, 'the brand tokens are inlined');
    const menu = await get(port, '/src/components/PageViewMenu.tsx');
    assert.equal(menu.status, 200);
    const engine = [...menu.body.matchAll(/from\s*["'](\/@fs\/[^"']+)["']/g)].map((m) => m[1]);
    assert.ok(engine.length > 0, 'the module imports the engine sources through /@fs');
    for (const u of engine) assert.equal((await get(port, u)).status, 200, `an engine import is refused: ${u.replace(REPO, '<repo>')}`);
  } finally {
    await server?.close();
    rmSync(outside, { recursive: true, force: true });
    rmSync(inside, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
