#!/usr/bin/env node
// build-payload.mjs: the server payload the desktop app runs on Electron's own Node.
//
// It does for Windows and Linux what step 3 of packaging/macos/build-release.sh does for the Mac:
//   1. `npm pack` of this repository (its prepack builds dist/ and vendors the Studio into dist/studio);
//   2. the tarball unpacked into packaging/desktop/payload/ (electron-builder copies it to resources/app);
//   3. its production dependencies installed from the root package-lock.json, with no install scripts;
//   4. better-sqlite3's prebuilds for every other platform pruned, and its C sources removed.
// With `--smoke <runtime>` it then runs that runtime (Electron, with ELECTRON_RUN_AS_NODE=1, or a plain
// node) against the payload: it opens SQLite in memory and prints `till version`.
//
// Cross-platform on purpose: plain node, no bash. The root `npm ci` (and `cd app && npm ci`, for the
// Studio build) must have run first.
//
// Usage: node packaging/desktop/build-payload.mjs [--out <dir>] [--smoke <runtime>] [--skip-pack <tgz>]

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const isWindows = process.platform === 'win32';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] ?? null;
}

const out = resolve(arg('--out') ?? join(here, 'payload'));
const smokeRuntime = arg('--smoke');
const prepacked = arg('--skip-pack');
const target = `${process.platform}-${process.arch}`;

const say = (line) => console.log(`payload: ${line}`);
function die(line) {
  console.error(`payload: ${line}`);
  process.exit(1);
}

/** Run a command, inheriting stderr; npm is a .cmd on Windows, so it goes through the shell there. */
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', shell: isWindows && cmd === 'npm', ...opts });
  if (r.status !== 0) die(`${cmd} ${args.join(' ')} failed (${r.status ?? r.error?.message})`);
  return r.stdout ?? '';
}

const work = mkdtempSync(join(tmpdir(), 'till-desktop-payload-'));
try {
  // 1. the package
  let tgz;
  if (prepacked) {
    tgz = resolve(prepacked);
  } else {
    say('npm pack (prepack builds dist/ and vendors the Studio)');
    const printed = sh('npm', ['pack', '--silent', '--pack-destination', work], { cwd: repoRoot }).trim().split(/\r?\n/).pop();
    tgz = join(work, printed);
  }
  if (!existsSync(tgz)) die(`npm pack did not produce a tarball (${tgz})`);

  // 2. unpack: relative paths only, so neither GNU tar nor bsdtar reads a Windows drive letter as a host
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const unpack = join(work, 'unpack');
  mkdirSync(unpack);
  copyFileSync(tgz, join(work, 'package.tgz'));
  sh('tar', ['-xzf', 'package.tgz', '-C', 'unpack'], { cwd: work });
  const pkgDir = join(unpack, 'package');
  if (!existsSync(join(pkgDir, 'dist', 'studio', 'index.html'))) die('the packed tarball carries no Studio (dist/studio/index.html)');
  cpSync(pkgDir, out, { recursive: true });

  // 3. production dependencies from the root lockfile, no install scripts (better-sqlite3 ships prebuilds)
  say('installing production dependencies');
  copyFileSync(join(repoRoot, 'package-lock.json'), join(out, 'package-lock.json'));
  sh('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: out });
  rmSync(join(out, 'package-lock.json'), { force: true });

  // 4. prune what this platform never loads
  const bsq = join(out, 'node_modules', 'better-sqlite3');
  const prebuilds = join(bsq, 'prebuilds');
  if (!existsSync(join(prebuilds, `${target}.node`))) {
    const have = existsSync(prebuilds) ? readdirSync(prebuilds).join(', ') : 'none';
    die(`better-sqlite3 carries no ${target} prebuild (has: ${have}); the app could not open a book`);
  }
  for (const f of readdirSync(prebuilds)) if (f !== `${target}.node`) rmSync(join(prebuilds, f), { recursive: true, force: true });
  for (const d of ['deps', 'src', 'build']) rmSync(join(bsq, d), { recursive: true, force: true });
  say(`kept better-sqlite3 prebuild ${target}.node`);
  say(`done: ${out} (from ${basename(tgz)})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

// 5. optional smoke: the runtime the app ships opens SQLite and runs the CLI from the payload
if (smokeRuntime) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const sqlite = 'const D=require("better-sqlite3");const d=new D(":memory:");console.log(process.platform, process.arch, process.version, "sqlite", d.prepare("select sqlite_version() v").get().v)';
  const a = spawnSync(smokeRuntime, ['-e', sqlite], { cwd: out, env, encoding: 'utf8' });
  if (a.status !== 0) die(`smoke: the runtime does not open SQLite from the payload:\n${a.error?.message ?? a.stderr}`);
  say(`smoke: ${a.stdout.trim()}`);
  const b = spawnSync(smokeRuntime, [join(out, 'bin', 'till.mjs'), 'version'], { cwd: out, env, encoding: 'utf8' });
  if (b.status !== 0) die(`smoke: till version failed:\n${b.error?.message ?? b.stderr}`);
  say(`smoke till version: ${b.stdout.trim().split(/\r?\n/)[0]}`);
}
