import { readFileSync } from 'node:fs';

import { defineConfig } from 'vite';

/**
 * The engine version, baked in at build time.
 *
 * G08's crash path composes its report in the browser precisely because the engine may be
 * unreachable, so it cannot ask the engine what version it is. Without this the one report written
 * when everything else is broken was the one report that could not say which build produced it.
 */
const TILL_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import react from '@vitejs/plugin-react';

import { devApiPlugin } from './dev-api';

/** `TILL_DEV_FS_ALLOW`: extra folders the dev server may serve (comma separated, relative to app/). Default none. */
function extraAllow(): string[] {
  const raw = process.env['TILL_DEV_FS_ALLOW'] ?? '';
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

export default defineConfig({
  define: { __TILL_VERSION__: JSON.stringify(TILL_VERSION) },
  plugins: [react(), devApiPlugin()],
  server: {
    port: 5173,
    // Security audit 12.2026 (finding vite-dev, S5): the Studio is served from this origin and needs no CORS. Vite's
    // default answers EVERY loopback origin (any localhost page, any port), which let another local page read the
    // repository through `/@fs`, private exports and backups included.
    cors: false,
    // Only what the Studio imports: the app itself, the canonical design tokens (../brand), the engine sources it shares
    // (../src) and their packages. TILL_DEV_FS_ALLOW (comma separated, default empty) adds a folder for a developer
    // who needs one (D172), never the repository root by default.
    fs: {
      allow: ['.', '../brand', '../src', '../node_modules', ...extraAllow()],
      deny: [
        // Vite's own defaults, kept.
        '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
        // The private-data homes (docs/planning/private-data-policy.md), ledgers, backups and agent settings.
        '**/.dev-data/**', '**/*.db', '**/*.db-wal', '**/*.db-shm', '**/*.tillbackup',
        '**/.tmp-support/**', '**/*-exports/**', '**/.claude/**',
      ],
    },
    // The ledger now lives at TILL_DB_PATH (default `~/.till/till.db`), OUTSIDE the Vite root, so the
    // watcher no longer sees ledger writes at all. The ignore stays for the case where someone points
    // TILL_DB_PATH back inside the project: without it, every write touches `till.db-wal`, the watcher
    // fires, and the page full-reloads mid-flow.
    watch: { ignored: ['**/.dev-data/**', '**/*.db', '**/*.db-wal', '**/*.db-shm'] },
  },
});
