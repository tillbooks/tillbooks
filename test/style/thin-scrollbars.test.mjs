// One thin scrollbar on EVERY scroll frame (owner, 24.12.2026: "the thickness of the scrollbar across our platform is
// also way too thick, please reduce it drastically"). It replaces the native thin bar of D118 B1 (11px in Chromium).
//
// `::-webkit-scrollbar` in global.css draws 4px inside a 10px box that can be caught. A `scrollbar-width` or a
// `scrollbar-color` on an element switches it off in Chrome 121+ and Safari 18.2+, so this guard holds that no page sets
// either, that only a strip without a bar says `none`, and that Firefox and forced colours keep a bar of their own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const SRC = join(ROOT, 'app/src');
const GLOBAL_PATH = join(SRC, 'styles/global.css');

/** Comments name what they refuse, so they are stripped before every scan. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '');
const GLOBAL = code(readFileSync(GLOBAL_PATH, 'utf8'));

function files(dir, ending) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p, ending);
    return ending.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

const rule = (selector, text = GLOBAL) => {
  const at = text.indexOf(`${selector} {`);
  assert.notEqual(at, -1, `global.css must carry ${selector}`);
  return text.slice(at + selector.length + 2, text.indexOf('}', at));
};

/** A block with its own rules inside (`@media`, `@supports`), by its braces. */
function block(head) {
  const at = GLOBAL.indexOf(head);
  assert.notEqual(at, -1, `global.css must carry ${head}`);
  let depth = 0;
  for (let i = GLOBAL.indexOf('{', at); i < GLOBAL.length; i += 1) {
    if (GLOBAL[i] === '{') depth += 1;
    if (GLOBAL[i] === '}' && (depth -= 1) === 0) return GLOBAL.slice(at, i + 1);
  }
  return assert.fail(`${head} is not closed`);
}

const FIREFOX = '@supports not selector(::-webkit-scrollbar)';
const FORCED = '@media (forced-colors: active) {\n  :where(html, html *)';

/** What a page may not say: every scrollbar declaration but `scrollbar-width: none` and `scrollbar-gutter`. */
const overrides = (text) => [...code(text).matchAll(/::-webkit-scrollbar[\w-]*|scrollbar-color\s*:[^;}]*|scrollbar-width\s*:(?!\s*none\b)[^;}]*|scrollbar(?:Width|Color)\b/g)].map((m) => m[0].trim());

test('the bar paints 4 to 5 px and its box stays wide enough to catch', () => {
  const bar = rule('::-webkit-scrollbar');
  const box = Number(/width:\s*(\d+)px/.exec(bar)?.[1]);
  assert.equal(Number(/height:\s*(\d+)px/.exec(bar)?.[1]), box, 'one size upright and lying');
  const thumb = rule('::-webkit-scrollbar-thumb');
  const edge = Number(/border:\s*(\d+)px solid transparent/.exec(thumb)?.[1]);
  assert.match(thumb, /background-clip:\s*padding-box/, 'without it the edge is painted and the bar is 10px');
  const painted = box - 2 * edge;
  assert.ok(painted >= 4 && painted <= 5, `painted ${painted}px`);
  assert.ok(box >= 8, `a box of ${box}px is hard to catch`);
});

test('no track, tokens for the thumb, darker under the pointer', () => {
  assert.match(GLOBAL, /::-webkit-scrollbar-track,\s*::-webkit-scrollbar-corner\s*\{\s*background:\s*transparent;/);
  assert.match(rule('::-webkit-scrollbar-thumb'), /background-color:\s*var\(--t-border-strong\)/);
  assert.match(GLOBAL, /::-webkit-scrollbar-thumb:hover,\s*::-webkit-scrollbar-thumb:active\s*\{\s*background-color:\s*var\(--t-text-dim\);/);
});

test('Firefox has its own thin bar on every element, forced colours the one of the system', () => {
  // The width does not inherit (CSS Scrollbars 1): on the root alone it thinned the root and nothing else.
  assert.match(block(FIREFOX), /:where\(html, html \*\)\s*\{\s*scrollbar-width:\s*thin;/);
  assert.match(block(FIREFOX), /scrollbar-color:\s*var\(--t-border-strong\) transparent/);
  assert.match(block(FORCED), /scrollbar-width:\s*thin;\s*scrollbar-color:\s*auto;/);
});

test('no page has a bar of its own', () => {
  const rest = GLOBAL.replace(block(FIREFOX), '').replace(block(FORCED), '').replace(/::-webkit-scrollbar[\w-]*/g, '');
  assert.deepEqual(overrides(rest), [], 'global.css outside of the one rule');
  const offenders = files(SRC, /\.(css|tsx?)$/)
    .filter((f) => f !== GLOBAL_PATH)
    .flatMap((f) => overrides(readFileSync(f, 'utf8')).map((what) => `${relative(ROOT, f)}: ${what}`));
  assert.deepEqual(offenders, []);
});

test('the scan bites, and lets a strip without a bar pass', () => {
  assert.equal(overrides('.a { scrollbar-width: thin; }').length, 1);
  assert.equal(overrides('.a { scrollbar-color: red blue }').length, 1);
  assert.equal(overrides('.a::-webkit-scrollbar { width: 14px; }').length, 1);
  assert.equal(overrides("<div style={{ scrollbarWidth: 'thin' }} />").length, 1);
  assert.deepEqual(overrides('/* scrollbar-width: thin */ .a { scrollbar-width: none; scrollbar-gutter: stable; }'), []);
});
