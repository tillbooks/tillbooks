// @ts-check
/**
 * D257 ITEM 7 (owner, 30.11.2026): BRASS ONLY WHERE SOMETHING POSTS OR ISSUES. The sibling of
 * `accent-money-commit-only.test.mjs`, which holds the tinted `.btn--accent` to a posting verb.
 *
 * The beta audit (C14, C22) found the SOLID brass of `.btn--primary` on header actions that move no money:
 * Neuer Kontakt, Neuer Artikel, Neue Bestellung, Als PDF exportieren, eCH-0217 exportieren. The accent test did
 * not see them, because it only reads `btn--accent`. The fix is one rule, not a change per button: a header action
 * never posts (DESIGN.md: the accent is "never a header action and never an export"), so every `.btn--primary` in
 * `.surface-header-actions` is outlined (`SurfaceHeader.css`).
 *
 * WHAT THIS HOLDS, from the CSS itself:
 *  1. The header rule exists for the resting, hover, active and focus states, and none of them names an accent
 *     token. Deleting or re-brassing it reds the suite. It is keyed off the person preference
 *     `appearance.header_primary` (`outline` default; `filled` brings the fill back, D172).
 *  2. No stylesheet re-brasses a header primary: a rule whose selector names the header slot and a button may not
 *     paint with an accent token.
 *  3. Solid brass on a button belongs to `.btn--primary` alone. A new class that fills a button with the accent
 *     (a `.contacts-new { background: var(--t-accent) }`) is brass the two guards cannot attribute, and fails here.
 * Each check is proven to bite on a synthetic stylesheet below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HEADER_CSS = 'app/src/components/SurfaceHeader.css';
const ACCENT = /var\(--t-accent(?:-dim)?\)/;
const SOLID_ACCENT_FILL = /(?:^|;)\s*background(?:-color)?\s*:\s*var\(--t-accent(?:-dim)?\)\s*(?:;|$)/;

/** The header primary's states the rule must cover, each outlined. */
export const HEADER_PRIMARY_STATES = [
  ":root:not([data-header-primary='filled']) .surface-header-actions .btn--primary:not(:disabled)",
  ":root:not([data-header-primary='filled']) .surface-header-actions .btn--primary:hover:not(:disabled)",
  ":root:not([data-header-primary='filled']) .surface-header-actions .btn--primary:active:not(:disabled)",
  ":root:not([data-header-primary='filled']) .surface-header-actions .btn--primary:focus-visible",
];

/**
 * The flat rules of a stylesheet (comments stripped, at-rule wrappers such as `@media` opened), as
 * `{ selectors, body }`. Enough for these checks: no nesting is used in the Studio's CSS.
 * @param {string} css
 * @returns {{ selectors: string[], body: string }[]}
 */
export function rulesOf(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  /** @type {{ selectors: string[], body: string }[]} */
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    // A statement before the selector (`@import ...;`, a stray `;`) is not part of it.
    const head = (m[1] ?? '').split(';').pop()?.trim() ?? '';
    const selectors = head.split(',').map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s !== '' && !s.startsWith('@'));
    if (selectors.length > 0) out.push({ selectors, body: (m[2] ?? '').replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** @param {string} css @returns {string[]} the header states missing, or painting with an accent token */
export function headerRuleMisses(css) {
  const rules = rulesOf(css);
  const misses = [];
  for (const state of HEADER_PRIMARY_STATES) {
    const rule = rules.find((r) => r.selectors.includes(state));
    if (rule === undefined) misses.push(`${state}: no rule (D257 item 7: a header primary is outlined)`);
    else if (ACCENT.test(rule.body)) misses.push(`${state}: paints with an accent token (${rule.body})`);
  }
  const rest = rules.find((r) => r.selectors.includes(HEADER_PRIMARY_STATES[0] ?? ''));
  if (rest !== undefined && !/background\s*:/.test(rest.body)) misses.push(`${HEADER_PRIMARY_STATES[0]}: sets no background, so the brass fill shows through`);
  return misses;
}

/**
 * @param {{ file: string, css: string }[]} sheets
 * @returns {string[]} a rule that re-brasses a header button, or fills a button other than `.btn--primary` with the accent
 */
export function brassMisses(sheets) {
  const misses = [];
  for (const { file, css } of sheets) {
    for (const rule of rulesOf(css)) {
      for (const sel of rule.selectors) {
        const button = /\bbtn\b|btn--|button/.test(sel);
        if (!button) continue;
        // The `filled` preference (D172) brings the fill back by NOT matching the header rule, never by a rule of its own.
        if (/surface-header/.test(sel) && ACCENT.test(rule.body)) misses.push(`${file}: ${sel} paints a header button with an accent token`);
        if (SOLID_ACCENT_FILL.test(rule.body) && !/^\.btn--primary(?::[\w-]+(?:\([^)]*\))?)*$/.test(sel)) {
          misses.push(`${file}: ${sel} fills a button with solid brass; only .btn--primary may, and only outside a header`);
        }
      }
    }
  }
  return misses;
}

/** @param {string} dir @returns {string[]} */
function cssFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...cssFiles(p));
    else if (name.endsWith('.css')) out.push(p);
  }
  return out;
}

test('D257 item 7: every state of a header primary is outlined, never the accent', () => {
  assert.deepEqual(headerRuleMisses(readFileSync(join(ROOT, HEADER_CSS), 'utf8')), []);
});

test('D257 item 7: no stylesheet re-brasses a header button, and solid brass on a button is .btn--primary alone', () => {
  const sheets = cssFiles(join(ROOT, 'app/src')).map((p) => ({ file: relative(ROOT, p), css: readFileSync(p, 'utf8') }));
  assert.ok(sheets.length > 50, 'the Studio stylesheets were read');
  assert.deepEqual(brassMisses(sheets), []);
});

test('the header check bites: a missing state, a brass state and a rest without a ground all fail', () => {
  const good = HEADER_PRIMARY_STATES.map((s) => `${s} { background: var(--t-bg-elev); color: var(--t-text); }`).join('\n');
  assert.deepEqual(headerRuleMisses(good), []);
  assert.match(headerRuleMisses(good.split('\n').slice(1).join('\n')).join('\n'), /:not\(:disabled\): no rule/);
  assert.match(
    headerRuleMisses(good.replace(`${HEADER_PRIMARY_STATES[1]} { background: var(--t-bg-elev)`, `${HEADER_PRIMARY_STATES[1]} { background: var(--t-accent-dim)`)).join('\n'),
    /hover:not\(:disabled\): paints with an accent token/,
  );
  assert.match(
    headerRuleMisses(good.replace(`${HEADER_PRIMARY_STATES[0]} { background: var(--t-bg-elev); color: var(--t-text); }`, `${HEADER_PRIMARY_STATES[0]} { color: var(--t-text); }`)).join('\n'),
    /sets no background/,
  );
  // A comment that names the accent is not a declaration.
  assert.deepEqual(headerRuleMisses(`/* never var(--t-accent) */\n${good}`), []);
});

test('the brass check bites: a new brass button class and a re-brassed header button fail; the base primary and the tint pass', () => {
  const base = '.btn--primary { background: var(--t-accent); }\n.btn--primary:hover:not(:disabled) { background: var(--t-accent-dim); }\n.btn--accent { background: var(--t-accent-soft); color: var(--t-accent); }';
  assert.deepEqual(brassMisses([{ file: 'x.css', css: base }]), []);
  assert.match(brassMisses([{ file: 'x.css', css: '.contacts-new.btn { background: var(--t-accent); }' }]).join('\n'), /fills a button with solid brass/);
  assert.match(brassMisses([{ file: 'x.css', css: '.surface-header-actions .btn--primary { border-color: var(--t-accent); }' }]).join('\n'), /paints a header button/);
  assert.match(brassMisses([{ file: 'x.css', css: '@media (max-width: 30rem) { .toolbar button { background-color: var(--t-accent); } }' }]).join('\n'), /fills a button with solid brass/);
  // Not a button: a selected state or a focus grip may use the accent (Accent discipline: focus, selection).
  assert.deepEqual(brassMisses([{ file: 'x.css', css: '.rail-resizer:focus-visible .rail-resizer-grip { background: var(--t-accent); }' }]), []);
});
