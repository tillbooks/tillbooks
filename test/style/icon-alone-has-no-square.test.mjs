/**
 * Owner, 24.12.2026: "No need for the square shaded hover effects that look bad behind the gear icon. You can have the
 * icon itself have a very, very light up effect on hover, but that's it."
 *
 * A control that is an icon alone never gets a fill, a frame or a shadow from the pointer or from its open menu. A
 * control with words keeps its hover, and the open page keeps its pill in the folded menu.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

const root = new URL('../../app/src/', import.meta.url).pathname;
const ICON_ALONE = /\.(?:btn--icon|icon-button|wsp-corner__grip|rail-icon-btn|rail-env-btn|rail-fav-btn|rail-fav-icon|beleg-ib|beleg-grip|jl-clip)(?![\w-])/;
const STATE = /:hover|\[aria-expanded='true'\]/;
/** Words beside the icon (the menu's strip with words), the pill of the open page, or a mark drawn in CSS: the icon itself. */
const NOT_ALONE = /rail-icons--words|--active|::(?:before|after)/;

/** The rules whose hover or open state paints something behind an icon that stands alone. */
export function squares(css) {
  const found = [];
  for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const paint = [...body.matchAll(/(?:^|;)\s*(background(?:-color)?|border(?:-color)?|box-shadow|outline)\s*:\s*([^;]+)/g)].filter(([, , value]) => !/^(?:none|transparent|0)\s*$/.test(value));
    if (paint.length === 0) continue;
    // A comma inside `:is()` does not part two selectors.
    for (const selector of selectors.split(/,(?![^()]*\))/)) {
      const last = selector.replace(/:not\([^()]*\)/g, '').trim();
      if (ICON_ALONE.test(last) && STATE.test(last.slice(last.search(ICON_ALONE))) && !NOT_ALONE.test(last)) found.push(selector.trim());
    }
  }
  return found;
}

test('the check finds a square, and only there', () => {
  assert.deepEqual(squares(".btn--icon:hover { background: var(--t-bg-soft); }"), ['.btn--icon:hover']);
  assert.deepEqual(squares(".x .icon-button[aria-expanded='true'] { box-shadow: 0 0 0 1px red; }"), [".x .icon-button[aria-expanded='true']"]);
  assert.deepEqual(squares('.btn--icon:hover { background: transparent; color: red; }'), []);
  assert.deepEqual(squares('.btn--ghost:hover { background: red; }'), []);
  assert.deepEqual(squares('.rail-icon-btn--active:hover { background: red; }'), []);
});

test('no icon that stands alone gets a square under the pointer or while its menu is open', () => {
  const files = globSync('**/*.css', { cwd: root });
  assert.ok(files.length > 50, `the stylesheets are read (${files.length})`);
  const found = files.flatMap((file) => squares(readFileSync(root + file, 'utf8')).map((selector) => `${file}: ${selector}`));
  assert.deepEqual(found, []);
});

test('the shared icon button rests dim and lights up to the text colour', () => {
  const css = readFileSync(root + 'styles/global.css', 'utf8');
  assert.match(css, /:where\(\.btn--ghost\)\.btn--icon \{\s*color: var\(--t-text-dim\);\s*\}/);
  assert.match(css, /:where\(\.btn--ghost\)\.btn--icon:is\(:hover, \[aria-expanded='true'\]\):not\(:disabled\) \{\s*background: transparent;\s*color: var\(--t-text\);\s*\}/);
});
