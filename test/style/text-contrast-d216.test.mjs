// @ts-check
/**
 * D216 X6 (owner, 20.11.2026): TEXT CONTRAST AT LEAST 4.5:1 IN BOTH THEMES.
 *
 * The owner read the quiet ink as too weak in dark. Every text ink the Studio sets on its grounds is measured here
 * from `brand/tokens/tokens.css`, the way the preview page measured it: the ink and the support ink on the page,
 * the card (`--t-bg-elev`) and the open line (`--t-bg-soft`); the minus on a card; a warning on the page. Only a
 * disabled control (35% opacity) sits under the floor on purpose, and `--t-text-faint` is for decorative glyphs only
 * (K-36), never for words, so neither is measured as text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TOKENS = readFileSync(join(ROOT, 'brand/tokens/tokens.css'), 'utf8');

/**
 * The declarations of the first block whose selector contains `marker`.
 * @param {string} css
 * @param {string} marker
 * @returns {Map<string, string>}
 */
function block(css, marker) {
  const start = css.indexOf(marker);
  assert.ok(start !== -1, `tokens.css has no block for ${marker}`);
  const open = css.indexOf('{', start);
  let depth = 0;
  let end = open;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = css.slice(open + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map();
  for (const m of body.matchAll(/(--t-[a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(m[1] ?? '', (m[2] ?? '').trim());
  return out;
}

/** @param {string} value @returns {{rgb: number[], a: number}} */
function parseColour(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex !== null) {
    const h = hex[1] ?? '';
    return { rgb: [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)), a: 1 };
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/i.exec(value);
  assert.ok(rgba !== null, `not a literal colour: ${value}`);
  return {
    rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])],
    a: rgba[4] === undefined ? 1 : Number(rgba[4]),
  };
}

/** @param {number[]} rgb */
function luminance(rgb) {
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/** @param {number[]} a @param {number[]} b */
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

const THEMES = /** @type {const} */ (['light', 'dark']);

/** @param {Map<string, string>} tokens @param {string} name */
function rgb(tokens, name) {
  const value = tokens.get(name);
  assert.ok(value !== undefined, `${name} is not defined in this theme`);
  return parseColour(value).rgb;
}

const PAIRS = [
  ['--t-text', '--t-bg'],
  ['--t-text-dim', '--t-bg'],
  ['--t-text-dim', '--t-bg-elev'],
  ['--t-text-dim', '--t-bg-soft'],
  ['--t-danger', '--t-bg-elev'],
  ['--t-warn', '--t-bg'],
];

test('D216 X6: every text ink clears 4.5:1 on the page, the card and the open line, in light and in dark', () => {
  const misses = [];
  for (const theme of THEMES) {
    const tokens = block(TOKENS, `[data-theme='${theme}']`);
    for (const [ink = '', ground = ''] of PAIRS) {
      const r = ratio(rgb(tokens, ink), rgb(tokens, ground));
      if (r < 4.5) misses.push(`${theme}: ${ink} on ${ground} ${r.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(misses, [], misses.join('; '));
});

test('D216 X6: the quiet ink stays quiet: the support ink is lighter than the ink in both themes', () => {
  for (const theme of THEMES) {
    const tokens = block(TOKENS, `[data-theme='${theme}']`);
    const bg = rgb(tokens, '--t-bg');
    assert.ok(ratio(rgb(tokens, '--t-text-dim'), bg) < ratio(rgb(tokens, '--t-text'), bg), `${theme}: dim reads under the ink`);
  }
});
