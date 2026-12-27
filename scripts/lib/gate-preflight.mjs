// The gate's PREFLIGHT: the quick guards run FIRST, so a red one fails a full gate in minutes (owner decision,
// 21.12.2026).
//
// WHY. A full gate takes 45 to 95 minutes on this 8-core, 8 GB Mac. The two real reds of 20/21.12.2026 were caught by
// quick convention and seam suites and by a Studio test, and both were reported only after 60+ minutes, because the
// quick suites sat in alphabetical order inside the long node run and the Studio suite runs after it.
//
// THE ORDER of a full gate (`npm run gate` = `npm run check && npm run gate:studio`):
//   1. typecheck                                   (first, as before)
//   2. check:style                                 (as before)
//   3. the node PREFLIGHT files below              (`scripts/run-node-tests.mjs`, whole-suite run)
//   4. the Studio PREFLIGHT, inside a gate only    (vitest `related` to the files changed against the merge base with
//                                                   origin/develop when the change touches app/, plus the Studio
//                                                   audit and vocabulary tests below)
//   5. the REST of the node suite                  (the preflight files are NOT run again)
//   6. the Studio suite                            (`gate:studio`, as before)
// A red preflight stops the run there. Setting: TILL_GATE_PREFLIGHT (default 1 = on, 0 = off: one run in the old order).
//
// THE SET is one list here, pinned by `test/scripts/gate-preflight.test.mjs` (it cannot silently shrink). Measured
// 21.12.2026 on the loaded 8-core Mac at two files at a time: see PREFLIGHT_EXCLUDE below. Keep it under ~8 minutes
// at concurrency 2 on a loaded box: a slow file belongs in the main run, not here.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** @param {Record<string, string | undefined>} env */
export function preflightEnabled(env) {
  return (env.TILL_GATE_PREFLIGHT ?? '1').trim() !== '0';
}

/**
 * The node preflight: whole folders (a trailing `/`) and single files, repository-relative. The convention and seam
 * guards: house style, the spec and planning drift guards, the gate tooling's own tests, the registry, parity,
 * preview-pairing (preview digest), help and verb-label guards.
 */
export const PREFLIGHT_NODE = [
  'test/style/',
  'test/specs/',
  'test/planning/',
  'test/scripts/',
  'test/api/registry.test.mjs',
  'test/api/parity.test.mjs',
  'test/api/preview-digest.test.mjs',
  'test/attention/verb-labels.test.mjs',
  'test/customization/entity-registry.test.mjs',
  'test/guidance/help-entries.test.mjs',
  'test/guidance/registry-shape.test.mjs',
  'test/guidance/studio-catalogue-completeness.test.mjs',
  'test/guidance/studio-corpus-drift.test.mjs',
];

/**
 * Files of a preflight folder that are too slow for it: they run in the main run instead.
 * PREFLIGHT_MEASURED (21.12.2026, load 11 to 15 on the 8-core Mac, two files at a time, 63 candidate files): all of
 * them together 322 s wall and 606 s of file time; these two alone were 194 s and 187 s of it. Without them the
 * preflight is about 225 s of file time, roughly two to three minutes wall at two at a time. The next slowest are
 * test/style/studio-sees-payloads (76 s) and test/scripts/test-tmp (22 s); everything else ran in 12 s or less.
 * @type {string[]}
 */
export const PREFLIGHT_EXCLUDE = ['test/style/result-payload-is-declared.test.mjs', 'test/style/studio-call-is-overloaded.test.mjs'];

/** @param {string} file */
function inPreflight(file) {
  const name = file.split('\\').join('/').replace(/^\.\//, '');
  if (PREFLIGHT_EXCLUDE.includes(name)) return false;
  return PREFLIGHT_NODE.some((entry) => (entry.endsWith('/') ? name.startsWith(entry) && !name.slice(entry.length).includes('/') : name === entry));
}

/**
 * Split a whole-suite file list into the preflight and the rest, each in its given order.
 * @param {string[]} files repository-relative, as `scripts/run-node-tests.mjs` collects them
 */
export function splitPreflight(files) {
  /** @type {string[]} */ const preflight = [];
  /** @type {string[]} */ const rest = [];
  for (const file of files) (inPreflight(file) ? preflight : rest).push(file);
  return { preflight, rest };
}

/**
 * The Studio audit and vocabulary tests (relative to `app/`): conventions over every surface, the copy and icon
 * vocabularies, the locale tables. They read many files and run in seconds.
 * @type {RegExp[]}
 */
export const STUDIO_AUDIT_PATTERNS = [
  /^src\/[^/]+-convention\.test\.tsx?$/,
  /\.lint\.test\.tsx?$/,
  /(^|\/)[^/]*-vocabulary\.test\.tsx?$/,
  /^src\/lib\/book-zone-guard\.test\.ts$/,
  /^src\/app\/nav-icons-unique\.test\.ts$/,
  /^src\/i18n\/i18n\.test\.tsx$/,
];

/**
 * Every Studio test file under `app/src` that matches STUDIO_AUDIT_PATTERNS, sorted, relative to `app/`.
 * @param {string} appDir
 */
export function studioAuditFiles(appDir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} rel */
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(appDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(child);
      } else if (STUDIO_AUDIT_PATTERNS.some((re) => re.test(child))) out.push(child);
    }
  };
  walk('src');
  return out.sort();
}

export const STUDIO_RELATED_SETTING = 'TILL_GATE_PREFLIGHT_STUDIO_RELATED';

/**
 * TILL_GATE_PREFLIGHT_STUDIO_RELATED (22.12.2026): whether the Studio preflight runs `vitest related` to the changed
 * Studio files. `1` (default) runs it; `0` or `off` skips it, and the audit tests still run (the Studio stage of the
 * gate runs every Studio test either way, so skipping moves no test out of the gate, only the early red). Anything
 * else reads as `1`, the stricter value. `npm run gate:cloud` sets `0` unless the caller set it: in the cloud nobody
 * waits for the early red, and the related set was 462 of 546 files, about 716 s of a 74 minute run on 4 cores.
 * @param {Record<string, string | undefined>} env
 */
export function studioRelatedEnabled(env) {
  return studioRelatedSetting(env).value;
}

/**
 * The same setting with its warning: an unknown value reads as `1` and says so.
 * @param {Record<string, string | undefined>} env
 * @returns {{ value: boolean, raw: string, warning: string | null }}
 */
export function studioRelatedSetting(env) {
  const raw = (env[STUDIO_RELATED_SETTING] ?? '').trim();
  const v = raw.toLowerCase();
  if (v === '0' || v === 'off') return { value: false, raw, warning: null };
  if (v === '' || v === '1' || v === 'on') return { value: true, raw, warning: null };
  return { value: true, raw, warning: `${STUDIO_RELATED_SETTING}=${JSON.stringify(raw)} is not 1, on, 0 or off: read as 1, the related tests run` };
}

/** A Studio source file under app/src that vitest can follow (a config file change waits for the full Studio suite). */
const APP_SOURCE = /^app\/src\/.+\.(?:ts|tsx|js|jsx|mjs|css)$/;

/**
 * What the Studio preflight runs for a set of changed paths (repository-relative).
 * `related`: the changed Studio source files (relative to `app/`) for `vitest related`; empty when nothing in app/src
 * changed. `audit`: the audit tests, always.
 * @param {string[]} changed
 * @param {string[]} audit from studioAuditFiles
 * @param {{ related?: boolean }} [options] `related: false` (TILL_GATE_PREFLIGHT_STUDIO_RELATED=0) leaves `related` empty
 */
export function studioPreflightPlan(changed, audit, { related: withRelated = true } = {}) {
  const related = withRelated ? [...new Set(changed.filter((p) => APP_SOURCE.test(p)).map((p) => p.slice('app/'.length)))].sort() : [];
  return { related, audit };
}

/**
 * The base the Studio preflight compares against: TILL_GATE_PREFLIGHT_BASE when set, else the merge base of HEAD and
 * origin/develop. Null when there is none, or when it is HEAD itself (a gate of the develop tip: nothing is "changed",
 * and the full Studio suite runs at the end anyway).
 * @param {(args: string[]) => string | null} git
 * @param {Record<string, string | undefined>} env
 */
export function preflightBase(git, env) {
  const head = git(['rev-parse', 'HEAD']);
  const set = env.TILL_GATE_PREFLIGHT_BASE?.trim();
  const base = set ? git(['rev-parse', '--verify', '-q', `${set}^{commit}`]) : git(['merge-base', 'HEAD', 'origin/develop']);
  if (!base || !head || base === head) return null;
  return base;
}

/**
 * Paths changed against `base`: committed since it, uncommitted, and untracked.
 * @param {(args: string[]) => string | null} git
 * @param {string} base
 */
export function changedSince(git, base) {
  const lines = (/** @type {string | null} */ out) => (out ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return [...new Set([...lines(git(['diff', '--name-only', '--no-renames', base])), ...lines(git(['ls-files', '--others', '--exclude-standard']))])].sort();
}
